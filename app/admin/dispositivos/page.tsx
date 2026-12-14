/**
 * @module app/admin/dispositivos/page
 * @description Módulo ejecutivo de administración **Dispositivos** (`/admin/dispositivos`) para
 *              Tacos Gavilan. Ofrece visibilidad completa en tiempo real sobre todo equipo que se
 *              conecta al sistema web, kioskos, TVs de menú, tabletas de tienda y app móvil:
 *              1) 6 KPIs ejecutivos + 3 barras interactivas de desglose (Categoría, Sistema Operativo y Superficie),
 *              2) Directorio de Dispositivos (`devices`) con hardware, red, geolocalización, usuarios y estado en línea,
 *              3) Bitácora Cronológica de Ingresos (`logs`) con fecha/hora exacta Pacific Time (`America/Los_Angeles`),
 *                 jornada comercial (6 AM–5:59 AM), turno AM/PM, duración, evento, rutas visitadas e IP,
 *              4) Vista Agrupada por Usuario (`users`) para auditar qué equipos usa cada persona,
 *              5) Inspector Forense (`DeviceInspectorModal`) para etiquetar, clasificar confianza o eliminar registros.
 *
 * @businessRules
 * - Acceso exclusivo para administradores (`<ProtectedRoute allowedRoles={['admin']}>`).
 * - 100% bilingüe (Español / Inglés) mediante `useLanguage()` usando exclusivamente el contrato `devices.*`.
 * - Nombres de sucursal SIEMPRE limpios sin números `#` y ordenados estrictamente alfabéticamente (A–Z)
 *   mediante `formatStoreDisplayName` y `sortStoresAlphabetically`.
 * - Protección de Servidores (Supabase `ci_small` 2 GB RAM):
 *   * Auto-refresco cada 60 s únicamente con `document.visibilityState === 'visible'` (y `120 s` en horas
 *     muertas `04:15–06:59 AM America/Los_Angeles`).
 *   * Cancelación estricta de peticiones previas con `AbortController`.
 *   * Cero reintentos en cascada ante errores HTTP (`522`/`524`/`500`): expone error real y botón manual de reintento.
 * - Exportación CSV con UTF-8 BOM (`\uFEFF`), escape RFC 4180 y protección anti-inyección de fórmulas.
 *
 * @dataFlow
 * - UI `/admin/dispositivos` -> GET `/api/admin/devices?view=devices|logs|users&...` ->
 *   RPC `get_device_telemetry_summary` + `public.system_devices` + `public.device_access_logs`.
 * - Click en dispositivo -> `<DeviceInspectorModal />` -> GET/PATCH/DELETE `/api/admin/devices/[id]` +
 *   POST `/api/admin/devices/revoke`.
 * - Cierre Masivo Seguro y Cierre por Usuario -> POST `/api/admin/devices/revoke` (`bulk_staff` / `user`).
 *
 * @notes
 * - Todas las fechas y horas se renderizan en `America/Los_Angeles` (Pacific Time) sin llamadas a `Date.now()`
 *   en el render inicial para garantizar cero errores de hidratación en React 19 / Next.js 16.
 * - [2026-12-02] Agregados badges de tipo de acceso (`DeviceAccessKindBadge`), filtro `accessFilter`,
 *   indicadores visuales de dispositivos bloqueados/revocados, modal nativo claro de Forzar Cierre Masivo
 *   y botón de revocación de todas las sesiones por usuario en Tab 3 (`Por Usuario`).
 * - [2026-12-14] Integrada barra ejecutiva y filtros en vivo de adopción **App Móvil (PWA) + Push** en Tab 3
 *   (`Por Usuario`) con cruce real de `public.users` + `public.user_push_subscriptions` + `pwa_standalone`
 *   personal vs compartido de tienda, y nuevas columnas Push en la exportación CSV de usuarios.
 */

'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import ProtectedRoute from '@/components/ProtectedRoute'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'
import { REMOTE_STORE_OPTIONS } from '@/lib/remote-control'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import {
  classifyDeviceAccessKind,
  computeSessionDurationSeconds,
  formatDeviceBrandModel,
  formatSessionDuration,
  isDeviceRevocationPending,
  isTrackedDeviceOnline,
  type BreakdownItem,
  type DeviceAccessEventType,
  type DeviceAccessLogRow,
  type DeviceCategory,
  type DeviceSurfaceType,
  type DeviceTelemetrySummary,
  type DeviceTrustStatus,
  type SystemDeviceRow,
} from '@/lib/device-telemetry'
import type {
  PushAdoptionStats,
  UserDevicesSummaryItem,
  UserPushAdoptionStatus,
} from '@/app/api/admin/devices/route'
import DeviceInspectorModal, {
  DeviceAccessKindBadge,
  DeviceBlockedBadge,
  DeviceCategoryIcon,
  DeviceRevokedBadge,
  EventTypeBadge,
  TrustStatusBadge,
  formatCountLabel,
  formatLaDateTime,
  formatLaTimeOnly,
  formatSafeDeviceTitle,
  getAppModeLabel,
  getCategoryLabel,
  getCategoryToneClasses,
  getDeviceApiAuthHeaders,
  getEventLabel,
  getSurfaceLabel,
  getTrustLabel,
  getUserTypeLabel,
} from '@/components/devices/DeviceInspectorModal'
import {
  Activity,
  AlertTriangle,
  Battery,
  BatteryCharging,
  Bell,
  BellOff,
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Cpu,
  Download,
  Eye,
  ExternalLink,
  FilterX,
  Globe,
  History,
  Laptop,
  LogOut,
  MapPin,
  Radio,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Store,
  Users,
  Wifi,
  X,
} from 'lucide-react'

// ---------------------------------------------------------------------------
// Types & Constants
// ---------------------------------------------------------------------------

function isAbortError(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  )
}

function getErrorMessage(err: unknown): string | null {
  if (err instanceof Error && err.message) return err.message
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = (err as { message?: unknown }).message
    if (typeof msg === 'string' && msg.trim()) return msg
  }
  return null
}

type ActiveTab = 'devices' | 'logs' | 'users'
type RangePreset = 'today' | '7d' | '30d' | '90d' | 'all'
type AccessFilter = 'all' | 'staff_auth' | 'public_kiosk' | 'blocked_revoked'
type PushFilter = 'all' | 'missing_phone_push' | 'ready' | 'pwa_no_push' | 'pc_only' | 'missing'
type RoleFilter = 'all' | 'manager' | 'supervisor' | 'admin' | 'asistente' | 'other'

function getPushStatusBadgeMeta(
  status: UserPushAdoptionStatus,
  t: (key: string) => string
): { label: string; className: string; kind: 'ready' | 'warn' | 'info' | 'missing' | 'na' } {
  if (status === 'ready') {
    return {
      label: t('devices.push.badgeReady'),
      className:
        'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800',
      kind: 'ready',
    }
  }
  if (status === 'pwa_no_push') {
    return {
      label: t('devices.push.badgePwaNoPush'),
      className:
        'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800',
      kind: 'warn',
    }
  }
  if (status === 'pc_only') {
    return {
      label: t('devices.push.badgePcOnly'),
      className:
        'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800',
      kind: 'info',
    }
  }
  if (status === 'missing') {
    return {
      label: t('devices.push.badgeMissing'),
      className:
        'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-800',
      kind: 'missing',
    }
  }
  return { label: '', className: '', kind: 'na' }
}

interface PaginationInfo {
  page: number
  limit: number
  total: number
  totalPages: number
}

const RANGE_PRESET_DAYS: Record<RangePreset, number> = {
  today: 1,
  '7d': 7,
  '30d': 30,
  '90d': 90,
  all: 366,
}

const DEVICE_CATEGORIES: ReadonlyArray<DeviceCategory> = [
  'desktop',
  'mobile',
  'tablet',
  'tv',
  'kiosk',
  'bot',
  'unknown',
]

const DEVICE_SURFACES: ReadonlyArray<DeviceSurfaceType> = [
  'staff_panel',
  'store_tablet',
  'tv_menu',
  'order_ready_board',
  'kiosk',
  'customer_app',
  'public_web',
]

const DEVICE_TRUST_STATUSES: ReadonlyArray<DeviceTrustStatus> = [
  'trusted',
  'unverified',
  'flagged',
]

const DEVICE_EVENTS: ReadonlyArray<DeviceAccessEventType> = [
  'login_password',
  'login_google_sso',
  'login_employee',
  'login_mobile_otp',
  'token_refresh',
  'session_start',
  'kiosk_boot',
]

// ---------------------------------------------------------------------------
// Pure Helpers
// ---------------------------------------------------------------------------

function isCaliforniaDeadHours(): boolean {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    }).formatToParts(new Date())
    const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '12')
    const m = Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
    const totalMin = h * 60 + m
    // 04:15 AM (255) to 06:59 AM (419) PT
    return totalMin >= 255 && totalMin <= 419
  } catch {
    return false
  }
}

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  let str = String(value).replace(/\r?\n/g, ' ').trim()
  if (/^[=+@\t]/.test(str)) {
    str = `'${str}`
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

function downloadCsvFile(filename: string, headers: string[], rows: Array<Array<unknown>>) {
  const lines = [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((r) => r.map(escapeCsvCell).join(',')),
  ]
  const csvContent = `\uFEFF${lines.join('\r\n')}`
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function formatShowingRange(
  t: (key: string, options?: Record<string, unknown>) => string,
  page: number,
  limit: number,
  currentCount: number,
  total: number
): string {
  const from = total === 0 || currentCount === 0 ? 0 : (page - 1) * limit + 1
  const to = total === 0 || currentCount === 0 ? 0 : Math.min(total, from + currentCount - 1)
  const raw = t('devices.table.showingOf', {
    from,
    to,
    start: from,
    end: to,
    count: currentCount,
    shown: currentCount,
    total,
  })
  if (!/\{[a-zA-Z0-9_]+\}/.test(raw) && raw.includes(String(total))) {
    return raw
  }
  const clean = raw
    .replace(/\{[a-zA-Z0-9_]+\}/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return `${clean} ${from}–${to} / ${total}`
}

function getUserInitials(name: string | null | undefined, email: string | null | undefined): string {
  const src = (name || email || '?').trim()
  const parts = src.split(/\s+/).filter(Boolean)
  if (parts.length >= 2) {
    return `${parts[0][0] || ''}${parts[1][0] || ''}`.toUpperCase()
  }
  return src.slice(0, 2).toUpperCase()
}

// ---------------------------------------------------------------------------
// Interactive Breakdown Panel Sub-Component
// ---------------------------------------------------------------------------

function BreakdownCard({
  title,
  items,
  activeKey,
  onSelect,
  onReset,
  renderLabel,
  emptyLabel,
  allFilterLabel,
  barColorClass,
}: {
  title: string
  items: BreakdownItem[]
  activeKey: string | null
  onSelect: (key: string) => void
  onReset: () => void
  renderLabel: (key: string) => string
  emptyLabel: string
  allFilterLabel: string
  barColorClass: string
}) {
  const topItems = useMemo(() => (Array.isArray(items) ? items.slice(0, 6) : []), [items])
  const maxVal = useMemo(
    () => Math.max(1, ...topItems.map((i) => Number(i.count) || 0)),
    [topItems]
  )

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm flex flex-col">
      <div className="flex items-center justify-between gap-2 mb-3">
        <h3 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
          {title}
        </h3>
        {activeKey && (
          <button
            type="button"
            onClick={onReset}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-sky-50 text-sky-700 hover:bg-sky-100 dark:bg-sky-950/60 dark:text-sky-300 dark:hover:bg-sky-900/60 transition-colors"
          >
            <X size={10} />
            <span>{allFilterLabel}</span>
          </button>
        )}
      </div>

      {topItems.length === 0 ? (
        <div className="flex-1 flex items-center justify-center py-4 text-xs text-slate-400 dark:text-slate-500">
          {emptyLabel}
        </div>
      ) : (
        <div className="space-y-2">
          {topItems.map((item) => {
            const count = Number(item.count) || 0
            const pct = Math.max(4, Math.min(100, Math.round((count / maxVal) * 100)))
            const isSelected = activeKey !== null && activeKey.toLowerCase() === item.key.toLowerCase()

            return (
              <button
                key={item.key}
                type="button"
                onClick={() => onSelect(item.key)}
                className={`w-full text-left group rounded-lg px-2 py-1.5 -mx-2 transition-colors ${
                  isSelected
                    ? 'bg-sky-50 dark:bg-sky-950/50 ring-1 ring-sky-300 dark:ring-sky-700'
                    : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-xs mb-1">
                  <span
                    className={`truncate font-medium ${
                      isSelected
                        ? 'text-sky-700 dark:text-sky-300 font-semibold'
                        : 'text-slate-700 dark:text-slate-200'
                    }`}
                  >
                    {renderLabel(item.key)}
                  </span>
                  <span className="font-bold text-slate-900 dark:text-white tabular-nums shrink-0">
                    {count.toLocaleString()}
                  </span>
                </div>
                <div className="w-full h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${
                      isSelected ? 'bg-sky-500 dark:bg-sky-400' : barColorClass
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Main Page Content
// ---------------------------------------------------------------------------

function DevicesRegistryContent() {
  const { t, language } = useLanguage()

  // Active tab & filters
  const [activeTab, setActiveTab] = useState<ActiveTab>('devices')
  const [searchInput, setSearchInput] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'online' | 'today' | 'offline'>('all')
  const [categoryFilter, setCategoryFilter] = useState<string>('all')
  const [surfaceFilter, setSurfaceFilter] = useState<string>('all')
  const [storeFilter, setStoreFilter] = useState<string>('ALL')
  const [trustFilter, setTrustFilter] = useState<string>('all')
  const [accessFilter, setAccessFilter] = useState<AccessFilter>('all')
  const [pushFilter, setPushFilter] = useState<PushFilter>('all')
  const [roleFilter, setRoleFilter] = useState<RoleFilter>('all')
  const [eventFilter, setEventFilter] = useState<string>('all')
  const [shiftFilter, setShiftFilter] = useState<'all' | 'AM' | 'PM'>('all')
  const [rangePreset, setRangePreset] = useState<RangePreset>('30d')
  const [customStartDate, setCustomStartDate] = useState('')
  const [customEndDate, setCustomEndDate] = useState('')
  const [page, setPage] = useState(1)

  // Server data states
  const [summary, setSummary] = useState<DeviceTelemetrySummary | null>(null)
  const [businessDate, setBusinessDate] = useState<string | null>(null)
  const [shiftPeriod, setShiftPeriod] = useState<'AM' | 'PM' | null>(null)
  const [lastUpdatedIso, setLastUpdatedIso] = useState<string | null>(null)
  const [resolvedLogRange, setResolvedLogRange] = useState<{
    startDate: string
    endDate: string
  } | null>(null)

  const [devices, setDevices] = useState<SystemDeviceRow[]>([])
  const [devicesPagination, setDevicesPagination] = useState<PaginationInfo>({
    page: 1,
    limit: 50,
    total: 0,
    totalPages: 1,
  })

  const [logs, setLogs] = useState<DeviceAccessLogRow[]>([])
  const [logsPagination, setLogsPagination] = useState<PaginationInfo>({
    page: 1,
    limit: 50,
    total: 0,
    totalPages: 1,
  })

  const [users, setUsers] = useState<UserDevicesSummaryItem[]>([])
  const [pushAdoptionStats, setPushAdoptionStats] = useState<PushAdoptionStats | null>(null)

  // UI states
  const [initialLoading, setInitialLoading] = useState(true)
  const [fetching, setFetching] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null)

  // Bulk & per-user revocation UI states
  const [bulkModalOpen, setBulkModalOpen] = useState(false)
  const [bulkOnlyUnverified, setBulkOnlyUnverified] = useState(false)
  const [bulkIncludePrepTablets, setBulkIncludePrepTablets] = useState(false)
  const [exportingCsv, setExportingCsv] = useState(false)
  const [bulkIncludeOrderReady, setBulkIncludeOrderReady] = useState(false)
  const [bulkWorking, setBulkWorking] = useState(false)
  const [bulkError, setBulkError] = useState<string | null>(null)
  const [confirmingUserKey, setConfirmingUserKey] = useState<string | null>(null)
  const [revokingUserKey, setRevokingUserKey] = useState<string | null>(null)
  const [actionToast, setActionToast] = useState<{
    type: 'success' | 'error'
    message: string
  } | null>(null)

  const abortControllerRef = useRef<AbortController | null>(null)
  const lastSuccessMsRef = useRef<number>(0)

  // Store selector options: clean names (ZERO `#` numbers) strictly sorted A-Z
  const sortedStoreOptions = useMemo(() => {
    const mapped = REMOTE_STORE_OPTIONS.map((opt) => ({
      code: opt.code,
      label: formatStoreDisplayName(opt.name),
      isWarehouse: opt.code === 'BODEGA',
    }))
    return sortStoresAlphabetically(mapped, (item) => item.label, { pinSpecialFirst: true })
  }, [])

  // Debounce search input (300ms)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim())
      setPage(1)
    }, 300)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  // Fetch active tab + summary
  const fetchData = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
      }
      const controller = new AbortController()
      abortControllerRef.current = controller

      if (!opts?.silent) {
        setFetching(true)
      }
      setErrorMsg(null)

      try {
        const params = new URLSearchParams()
        params.set('view', activeTab)
        params.set('days', String(RANGE_PRESET_DAYS[rangePreset]))
        params.set('includeSummary', '1')

        if (debouncedSearch) {
          params.set('search', debouncedSearch)
        }
        if (storeFilter && storeFilter !== 'ALL') {
          params.set('store', storeFilter)
        }

        if (activeTab === 'devices') {
          params.set('page', String(page))
          params.set('limit', '50')
          if (statusFilter !== 'all') params.set('status', statusFilter)
          if (categoryFilter !== 'all') params.set('category', categoryFilter)
          if (surfaceFilter !== 'all') params.set('surface', surfaceFilter)
          if (trustFilter !== 'all') params.set('trust', trustFilter)
          if (accessFilter !== 'all') params.set('accessFilter', accessFilter)
          if (rangePreset === 'all') params.set('rangeMode', 'all')
        } else if (activeTab === 'logs') {
          params.set('page', String(page))
          params.set('limit', '50')
          if (eventFilter !== 'all') params.set('eventType', eventFilter)
          if (shiftFilter !== 'all') params.set('shift', shiftFilter)
          if (categoryFilter !== 'all') params.set('category', categoryFilter)
          if (surfaceFilter !== 'all') params.set('surface', surfaceFilter)
          if (customStartDate) params.set('startDate', customStartDate)
          if (customEndDate) params.set('endDate', customEndDate)
        } else if (activeTab === 'users') {
          if (pushFilter !== 'all') params.set('pushFilter', pushFilter)
          if (roleFilter !== 'all') params.set('roleFilter', roleFilter)
        }

        const res = await fetch(`/api/admin/devices?${params.toString()}`, {
          method: 'GET',
          cache: 'no-store',
          credentials: 'include',
          headers: getDeviceApiAuthHeaders(false),
          signal: controller.signal,
        })

        const data = await res.json().catch(() => null)
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || `HTTP ${res.status}`)
        }

        if (data.summary) setSummary(data.summary as DeviceTelemetrySummary)
        if (data.businessDate) setBusinessDate(String(data.businessDate))
        if (data.shiftPeriod === 'AM' || data.shiftPeriod === 'PM') {
          setShiftPeriod(data.shiftPeriod)
        }
        if (data.serverTimeIso) setLastUpdatedIso(String(data.serverTimeIso))

        if (activeTab === 'devices') {
          setDevices(Array.isArray(data.devices) ? (data.devices as SystemDeviceRow[]) : [])
          if (data.pagination) {
            setDevicesPagination(data.pagination as PaginationInfo)
          }
        } else if (activeTab === 'logs') {
          setLogs(Array.isArray(data.logs) ? (data.logs as DeviceAccessLogRow[]) : [])
          if (data.pagination) {
            setLogsPagination(data.pagination as PaginationInfo)
          }
          if (data.range?.startDate && data.range?.endDate) {
            setResolvedLogRange({
              startDate: String(data.range.startDate),
              endDate: String(data.range.endDate),
            })
          }
        } else if (activeTab === 'users') {
          setUsers(Array.isArray(data.users) ? (data.users as UserDevicesSummaryItem[]) : [])
          setPushAdoptionStats(
            data.pushAdoptionStats ? (data.pushAdoptionStats as PushAdoptionStats) : null
          )
        }

        lastSuccessMsRef.current = Date.now()
      } catch (err: unknown) {
        if (isAbortError(err)) return
        setErrorMsg(getErrorMessage(err) || t('devices.table.errorLoad'))
      } finally {
        if (!controller.signal.aborted) {
          setInitialLoading(false)
          setFetching(false)
        }
      }
    },
    [
      accessFilter,
      activeTab,
      categoryFilter,
      customEndDate,
      customStartDate,
      debouncedSearch,
      eventFilter,
      page,
      pushFilter,
      rangePreset,
      roleFilter,
      shiftFilter,
      statusFilter,
      storeFilter,
      surfaceFilter,
      t,
      trustFilter,
    ]
  )

  // Fetch on filter/tab/page changes
  useEffect(() => {
    fetchData()
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
      }
    }
  }, [fetchData])

  // Visibility-aware Auto-Refresh (60s normal, 120s during California dead hours 04:15-06:59 AM PT)
  useEffect(() => {
    if (!autoRefresh) return

    let timeoutId: number | null = null
    let cancelled = false

    const scheduleNext = () => {
      if (cancelled) return
      const delayMs = isCaliforniaDeadHours() ? 120_000 : 60_000
      timeoutId = window.setTimeout(() => {
        if (cancelled) return
        if (document.visibilityState === 'visible' && !selectedDeviceId && !bulkModalOpen) {
          fetchData({ silent: true })
        }
        scheduleNext()
      }, delayMs)
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && !selectedDeviceId && !bulkModalOpen) {
        const elapsed = Date.now() - lastSuccessMsRef.current
        if (elapsed >= 60_000) {
          fetchData({ silent: true })
        }
      }
    }

    scheduleNext()
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      cancelled = true
      if (timeoutId !== null) window.clearTimeout(timeoutId)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [autoRefresh, bulkModalOpen, fetchData, selectedDeviceId])

  // Auto-dismiss feedback toast after 8s
  useEffect(() => {
    if (!actionToast) return
    const timer = window.setTimeout(() => setActionToast(null), 8000)
    return () => window.clearTimeout(timer)
  }, [actionToast])

  // Escape & body scroll lock for Bulk Logout modal
  useEffect(() => {
    if (!bulkModalOpen) return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !bulkWorking) {
        setBulkModalOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = prevOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [bulkModalOpen, bulkWorking])

  // Check if any filter is active
  const hasActiveFilters = useMemo(() => {
    return (
      searchInput.trim() !== '' ||
      statusFilter !== 'all' ||
      categoryFilter !== 'all' ||
      surfaceFilter !== 'all' ||
      storeFilter !== 'ALL' ||
      trustFilter !== 'all' ||
      accessFilter !== 'all' ||
      pushFilter !== 'all' ||
      roleFilter !== 'all' ||
      eventFilter !== 'all' ||
      shiftFilter !== 'all' ||
      rangePreset !== '30d' ||
      customStartDate !== '' ||
      customEndDate !== ''
    )
  }, [
    accessFilter,
    categoryFilter,
    customEndDate,
    customStartDate,
    eventFilter,
    pushFilter,
    rangePreset,
    roleFilter,
    searchInput,
    shiftFilter,
    statusFilter,
    storeFilter,
    surfaceFilter,
    trustFilter,
  ])

  const handleClearFilters = () => {
    setSearchInput('')
    setDebouncedSearch('')
    setStatusFilter('all')
    setCategoryFilter('all')
    setSurfaceFilter('all')
    setStoreFilter('ALL')
    setTrustFilter('all')
    setAccessFilter('all')
    setPushFilter('all')
    setRoleFilter('all')
    setEventFilter('all')
    setShiftFilter('all')
    setRangePreset('30d')
    setCustomStartDate('')
    setCustomEndDate('')
    setPage(1)
  }

  const handleTabChange = (nextTab: ActiveTab) => {
    setActiveTab(nextTab)
    setPage(1)
  }

  const handleSelectRangePreset = (preset: RangePreset) => {
    setRangePreset(preset)
    setCustomStartDate('')
    setCustomEndDate('')
    setPage(1)
  }

  // Interactive Breakdown click handlers
  const handleSelectCategoryBreakdown = (key: string) => {
    setCategoryFilter((prev) => (prev === key ? 'all' : key))
    if (activeTab === 'users') setActiveTab('devices')
    setPage(1)
  }

  const handleSelectSurfaceBreakdown = (key: string) => {
    setSurfaceFilter((prev) => (prev === key ? 'all' : key))
    if (activeTab === 'users') setActiveTab('devices')
    setPage(1)
  }

  const handleSelectOsBreakdown = (key: string) => {
    const cleanOs = key.trim()
    setSearchInput((prev) => (prev.trim().toLowerCase() === cleanOs.toLowerCase() ? '' : cleanOs))
    setPage(1)
  }

  // CSV Export for active tab (sequential bounded fetch of all filtered pages up to 1,000 rows)
  const handleExportCsv = async () => {
    if (exportingCsv) return
    const dateSlug = businessDate || 'export'
    setExportingCsv(true)
    try {
      if (activeTab === 'devices') {
        let exportDevices: SystemDeviceRow[] = devices
        if (devicesPagination.total > devices.length) {
          const collected: SystemDeviceRow[] = []
          const maxExportPages = Math.min(10, Math.ceil(devicesPagination.total / 100))
          for (let p = 1; p <= maxExportPages; p++) {
            const params = new URLSearchParams()
            params.set('view', 'devices')
            params.set('days', String(RANGE_PRESET_DAYS[rangePreset]))
            params.set('includeSummary', '0')
            params.set('page', String(p))
            params.set('limit', '100')
            if (debouncedSearch) params.set('search', debouncedSearch)
            if (storeFilter && storeFilter !== 'ALL') params.set('store', storeFilter)
            if (statusFilter !== 'all') params.set('status', statusFilter)
            if (categoryFilter !== 'all') params.set('category', categoryFilter)
            if (surfaceFilter !== 'all') params.set('surface', surfaceFilter)
            if (trustFilter !== 'all') params.set('trust', trustFilter)
            if (accessFilter !== 'all') params.set('accessFilter', accessFilter)
            if (rangePreset === 'all') params.set('rangeMode', 'all')

            const res = await fetch(`/api/admin/devices?${params.toString()}`, {
              method: 'GET',
              cache: 'no-store',
              credentials: 'include',
              headers: getDeviceApiAuthHeaders(false),
            })
            const data = await res.json().catch(() => null)
            if (!res.ok || !data?.success || !Array.isArray(data.devices)) break
            collected.push(...(data.devices as SystemDeviceRow[]))
            if (data.devices.length < 100) break
          }
          if (collected.length > 0) exportDevices = collected
        }

        const headers = [
          t('devices.table.device'),
          t('devices.inspector.customLabel'),
          t('devices.table.online'),
          t('devices.inspector.trustStatus'),
          t('devices.revocation.csvAccessKind'),
          t('devices.revocation.csvBlockStatus'),
          t('devices.revocation.blockedReasonLabel'),
          t('devices.revocation.csvRevocationStatus'),
          t('devices.revocation.lastRevokedAt'),
          t('devices.revocation.revokedBy'),
          t('devices.breakdown.byCategory'),
          t('devices.breakdown.bySurface'),
          t('devices.table.user'),
          t('devices.table.storeAndRoute'),
          t('devices.inspector.os'),
          t('devices.inspector.browser'),
          t('devices.inspector.screenRes'),
          t('devices.inspector.ipAddress'),
          t('devices.inspector.location'),
          t('devices.table.lastSeen'),
          t('devices.table.firstSeen'),
          t('devices.table.sessionsCount'),
          t('devices.table.loginsCount'),
          t('devices.inspector.deviceUid'),
        ]
        const rows = exportDevices.map((d) => {
          const online =
            typeof d.is_online === 'boolean' ? d.is_online : isTrackedDeviceOnline(d.last_seen_at)
          const storeClean = formatStoreDisplayName(d.last_store_name || d.last_store_code || '')
          const kind = classifyDeviceAccessKind(d)
          const pendingRev = isDeviceRevocationPending(d)
          const revStatusLabel = d.force_logout_after
            ? pendingRev
              ? t('devices.revocation.csvStatusPending')
              : t('devices.revocation.csvStatusResolved')
            : t('devices.revocation.csvStatusNone')
          return [
            formatSafeDeviceTitle(d, t('devices.categories.unknown')),
            d.custom_label || '',
            online ? t('devices.table.online') : t('devices.table.offline'),
            getTrustLabel(t, d.trust_status),
            t(`devices.accessKinds.${kind}`),
            d.is_blocked ? t('devices.revocation.blockedBadge') : t('devices.revocation.csvStatusActive'),
            d.blocked_reason || '',
            revStatusLabel,
            d.force_logout_after ? formatLaDateTime(d.force_logout_after, language, true) : '',
            d.revoked_by_email || '',
            getCategoryLabel(t, d.device_category),
            getSurfaceLabel(t, d.surface_type),
            [d.last_user_name, d.last_user_email].filter(Boolean).join(' · '),
            [storeClean, d.last_path].filter(Boolean).join(' · '),
            [d.os_name, d.os_version].filter(Boolean).join(' '),
            [d.browser_name, d.browser_version].filter(Boolean).join(' '),
            d.screen_resolution || '',
            d.last_ip || '',
            [d.geo_city, d.geo_region, d.geo_country].filter(Boolean).join(', '),
            formatLaDateTime(d.last_seen_at, language, true),
            formatLaDateTime(d.first_seen_at, language, false),
            d.total_sessions || 0,
            d.total_logins || 0,
            d.device_uid,
          ]
        })
        downloadCsvFile(`tacos-gavilan-devices-${dateSlug}.csv`, headers, rows)
        return
      }

      if (activeTab === 'logs') {
        let exportLogs: DeviceAccessLogRow[] = logs
        if (logsPagination.total > logs.length) {
          const collected: DeviceAccessLogRow[] = []
          const maxExportPages = Math.min(10, Math.ceil(logsPagination.total / 100))
          for (let p = 1; p <= maxExportPages; p++) {
            const params = new URLSearchParams()
            params.set('view', 'logs')
            params.set('days', String(RANGE_PRESET_DAYS[rangePreset]))
            params.set('includeSummary', '0')
            params.set('page', String(p))
            params.set('limit', '100')
            if (debouncedSearch) params.set('search', debouncedSearch)
            if (storeFilter && storeFilter !== 'ALL') params.set('store', storeFilter)
            if (eventFilter !== 'all') params.set('eventType', eventFilter)
            if (shiftFilter !== 'all') params.set('shift', shiftFilter)
            if (categoryFilter !== 'all') params.set('category', categoryFilter)
            if (surfaceFilter !== 'all') params.set('surface', surfaceFilter)
            if (customStartDate) params.set('startDate', customStartDate)
            if (customEndDate) params.set('endDate', customEndDate)

            const res = await fetch(`/api/admin/devices?${params.toString()}`, {
              method: 'GET',
              cache: 'no-store',
              credentials: 'include',
              headers: getDeviceApiAuthHeaders(false),
            })
            const data = await res.json().catch(() => null)
            if (!res.ok || !data?.success || !Array.isArray(data.logs)) break
            collected.push(...(data.logs as DeviceAccessLogRow[]))
            if (data.logs.length < 100) break
          }
          if (collected.length > 0) exportLogs = collected
        }

        const headers = [
          t('devices.table.entryDateTime'),
          t('devices.businessDayLabel'),
          t('devices.shiftLabel'),
          t('devices.table.duration'),
          t('devices.table.event'),
          t('devices.table.user'),
          t('devices.table.device'),
          t('devices.inspector.os'),
          t('devices.inspector.browser'),
          t('devices.table.storeAndRoute'),
          t('devices.inspector.entryPath'),
          t('devices.inspector.lastPath'),
          t('devices.table.pagesCount'),
          t('devices.inspector.ipAddress'),
          t('devices.inspector.location'),
        ]
        const rows = exportLogs.map((l) => {
          const durSec = computeSessionDurationSeconds(l.connected_at, l.last_active_at)
          const storeClean = formatStoreDisplayName(l.store_name || l.store_code || '')
          return [
            formatLaDateTime(l.connected_at, language, true),
            l.business_date,
            l.shift_period,
            formatSessionDuration(durSec),
            getEventLabel(t, l.event_type),
            [l.user_name, l.user_email, l.user_role].filter(Boolean).join(' · '),
            formatSafeDeviceTitle(l, t('devices.categories.unknown')),
            [l.os_name, l.os_version].filter(Boolean).join(' '),
            [l.browser_name, l.browser_version].filter(Boolean).join(' '),
            storeClean,
            l.entry_path || '',
            l.last_path || '',
            l.pages_visited || 0,
            l.ip_address || '',
            [l.geo_city, l.geo_region, l.geo_country].filter(Boolean).join(', '),
          ]
        })
        downloadCsvFile(`tacos-gavilan-device-logs-${dateSlug}.csv`, headers, rows)
        return
      }

    // Users CSV
    const headers = [
      t('devices.table.user'),
      t('devices.table.storeAndRoute'),
      t('devices.push.csvPushStatus'),
      t('devices.push.csvPhonePwa'),
      t('devices.push.csvPhonePushCount'),
      t('devices.push.csvPcPushCount'),
      t('devices.push.csvPushDevices'),
      t('devices.table.devicesCount'),
      t('devices.table.onlineCount'),
      t('devices.table.loginsCount'),
      t('devices.table.sessionsCount'),
      t('devices.table.lastSeen'),
      t('devices.table.lastLogin'),
      t('devices.table.citiesAndIps'),
    ]
    const rows = users.map((u) => [
      [u.name, u.email, u.role].filter(Boolean).join(' · '),
      formatStoreDisplayName(u.storeName || u.storeCode || ''),
      getPushStatusBadgeMeta(u.pushStatus, t).label || 'N/A',
      u.hasPersonalPhonePwa ? 'Sí' : u.hasSharedPhonePwa ? 'Compartido' : 'No',
      u.phonePushCount,
      u.desktopPushCount,
      u.pushLabels.join(' | '),
      u.deviceCount,
      u.onlineDeviceCount,
      u.totalLogins,
      u.totalSessions,
      u.lastSeenAt ? formatLaDateTime(u.lastSeenAt, language, true) : '',
      u.lastLoginAt ? formatLaDateTime(u.lastLoginAt, language, false) : '',
      [...u.cities, ...u.ips].join(' | '),
    ])
      downloadCsvFile(`tacos-gavilan-device-users-${dateSlug}.csv`, headers, rows)
    } finally {
      setExportingCsv(false)
    }
  }

  // Handle modal updates/deletes
  const handleDeviceUpdated = (updated: SystemDeviceRow) => {
    setDevices((prev) => prev.map((d) => (d.id === updated.id ? { ...d, ...updated } : d)))
    setLogs((prev) =>
      prev.map((l) =>
        l.device_id === updated.id
          ? { ...l, custom_label: updated.custom_label, trust_status: updated.trust_status }
          : l
      )
    )
    setUsers((prev) =>
      prev.map((u) => ({
        ...u,
        devices: u.devices.map((d) =>
          d.id === updated.id
            ? {
                ...d,
                custom_label: updated.custom_label,
                trust_status: updated.trust_status,
                is_blocked: updated.is_blocked,
                force_logout_after: updated.force_logout_after,
                last_login_at: updated.last_login_at,
              }
            : d
        ),
      }))
    )
    fetchData({ silent: true })
  }

  const handleDeviceDeleted = (deletedId: string) => {
    setDevices((prev) => prev.filter((d) => d.id !== deletedId))
    setLogs((prev) => prev.filter((l) => l.device_id !== deletedId))
    fetchData({ silent: true })
  }

  const handleBulkLogoutSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (bulkWorking) return
    setBulkWorking(true)
    setBulkError(null)

    try {
      const res = await fetch('/api/admin/devices/revoke', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'include',
        headers: getDeviceApiAuthHeaders(true),
        body: JSON.stringify({
          mode: 'bulk_staff',
          includeStaff: true,
          onlyUnverified: bulkOnlyUnverified,
          includePrepTablets: bulkIncludePrepTablets,
          includeOrderReady: bulkIncludeOrderReady,
        }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || t('devices.revocation.actionError'))
      }

      const affectedDevices = Number(data.affectedDevices ?? 0)
      const affectedUsers = Number(data.affectedUsers ?? 0)
      const summaryMessage = [
        t('devices.revocation.bulkSuccessPrefix'),
        formatCountLabel(t, 'devices.revocation.bulkDevicesAffected', affectedDevices),
        formatCountLabel(t, 'devices.revocation.bulkUsersAffected', affectedUsers),
      ].join(' · ')

      setBulkModalOpen(false)
      setBulkOnlyUnverified(false)
      setBulkIncludePrepTablets(false)
      setBulkIncludeOrderReady(false)
      setActionToast({ type: 'success', message: summaryMessage })
      fetchData()
    } catch (err: unknown) {
      setBulkError(getErrorMessage(err) || t('devices.revocation.actionError'))
    } finally {
      setBulkWorking(false)
    }
  }

  const handleUserForceLogout = async (u: UserDevicesSummaryItem) => {
    if (revokingUserKey || (!u.userId && !u.email)) return
    setRevokingUserKey(u.userKey)
    setActionToast(null)

    try {
      const res = await fetch('/api/admin/devices/revoke', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'include',
        headers: getDeviceApiAuthHeaders(true),
        body: JSON.stringify({
          mode: 'user',
          userId: u.userId,
          userEmail: u.email,
        }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || t('devices.revocation.actionError'))
      }

      const affectedDevices =
        typeof data.affectedDevices === 'number' ? data.affectedDevices : null
      const msg =
        affectedDevices !== null
          ? `${t('devices.revocation.userForceLogoutSuccess')} · ${formatCountLabel(
              t,
              'devices.revocation.bulkDevicesAffected',
              affectedDevices
            )}`
          : t('devices.revocation.userForceLogoutSuccess')

      setConfirmingUserKey(null)
      setActionToast({ type: 'success', message: msg })
      fetchData()
    } catch (err: unknown) {
      setActionToast({
        type: 'error',
        message: getErrorMessage(err) || t('devices.revocation.actionError'),
      })
      setConfirmingUserKey(null)
    } finally {
      setRevokingUserKey(null)
    }
  }

  const blockedDevicesCount = summary?.blocked_devices ?? 0
  const securityReviewTotal =
    (summary?.flagged_devices ?? 0) + (summary?.unverified_devices ?? 0)

  const activeSearchPlaceholder =
    activeTab === 'devices'
      ? t('devices.filters.searchDevicesPlaceholder')
      : activeTab === 'logs'
        ? t('devices.filters.searchLogsPlaceholder')
        : t('devices.filters.searchUsersPlaceholder')

  const activePagination = activeTab === 'devices' ? devicesPagination : logsPagination
  const activeRowsCount =
    activeTab === 'devices' ? devices.length : activeTab === 'logs' ? logs.length : users.length

  const rangePresetsList: Array<{ key: RangePreset; label: string }> = [
    { key: 'today', label: t('devices.filters.rangeToday') },
    { key: '7d', label: t('devices.filters.range7d') },
    { key: '30d', label: t('devices.filters.range30d') },
    { key: '90d', label: t('devices.filters.range90d') },
    { key: 'all', label: t('devices.filters.rangeAll') },
  ]

  const effectiveStartDate = customStartDate || resolvedLogRange?.startDate || ''
  const effectiveEndDate = customEndDate || resolvedLogRange?.endDate || ''

  return (
    <div className="p-4 sm:p-6 max-w-[1600px] mx-auto space-y-5">
      {/* Executive Header Bar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 sm:p-5 shadow-sm">
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4">
          <div className="flex items-start gap-3.5 min-w-0">
            <div className="p-3 rounded-xl bg-gradient-to-br from-sky-500/15 to-indigo-500/15 border border-sky-200 dark:border-sky-800/60 text-sky-600 dark:text-sky-400 shrink-0">
              <Laptop size={26} />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-white tracking-tight">
                  {t('devices.title')}
                </h1>
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wider bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  {t('devices.liveBadge')}
                </span>
              </div>
              <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-0.5">
                {t('devices.subtitle')}
              </p>

              {/* California Business Date, Shift & Last Updated */}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 mt-2.5 text-[11px] text-slate-500 dark:text-slate-400">
                {businessDate && (
                  <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-medium">
                    <Calendar size={12} className="text-sky-500" />
                    <span>{t('devices.businessDayLabel')}:</span>
                    <strong className="font-mono">{businessDate}</strong>
                  </span>
                )}
                {shiftPeriod && (
                  <span
                    className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md font-semibold ${
                      shiftPeriod === 'PM'
                        ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300'
                        : 'bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                    }`}
                  >
                    <span>{t('devices.shiftLabel')}:</span>
                    <strong>{shiftPeriod}</strong>
                  </span>
                )}
                {lastUpdatedIso && (
                  <span className="inline-flex items-center gap-1">
                    <Clock size={12} />
                    <span>{t('devices.lastUpdated')}:</span>
                    <strong className="text-slate-700 dark:text-slate-200 font-mono">
                      {formatLaTimeOnly(lastUpdatedIso, language, true)} PT
                    </strong>
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Header Action Buttons */}
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Link
              href="/admin/control-remoto"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 transition-colors"
            >
              <ExternalLink size={14} className="text-sky-600 dark:text-sky-400" />
              <span>{t('devices.remoteControlLink')}</span>
            </Link>

            <button
              type="button"
              onClick={() => setAutoRefresh((prev) => !prev)}
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border transition-colors ${
                autoRefresh
                  ? 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:hover:bg-emerald-950/80 dark:text-emerald-300 dark:border-emerald-800/70'
                  : 'bg-slate-100 hover:bg-slate-200 text-slate-600 border-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-300 dark:border-slate-700'
              }`}
            >
              <Radio size={14} className={autoRefresh ? 'animate-pulse' : ''} />
              <span>
                {autoRefresh ? t('devices.autoRefreshOn') : t('devices.autoRefreshOff')}
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setBulkError(null)
                setBulkModalOpen(true)
              }}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold bg-white hover:bg-red-50 dark:bg-slate-900 dark:hover:bg-red-950/40 text-red-700 dark:text-red-300 border border-slate-300 hover:border-red-300 dark:border-slate-700 dark:hover:border-red-800 transition-colors"
            >
              <LogOut size={14} className="text-red-600 dark:text-red-400" />
              <span>{t('devices.bulkLogoutButton')}</span>
            </button>

            <button
              type="button"
              onClick={() => void handleExportCsv()}
              disabled={activeRowsCount === 0 || exportingCsv}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold bg-white hover:bg-slate-50 dark:bg-slate-900 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Download size={14} className={exportingCsv ? 'animate-pulse' : ''} />
              <span>{exportingCsv ? t('devices.revocation.exportingCsv') : t('devices.exportCsv')}</span>
            </button>

            <button
              type="button"
              onClick={() => fetchData()}
              disabled={fetching}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-sky-600 hover:bg-sky-700 text-white shadow-sm transition-colors disabled:opacity-60"
            >
              <RefreshCw size={14} className={fetching ? 'animate-spin' : ''} />
              <span>{fetching ? t('devices.refreshing') : t('devices.refresh')}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Action Feedback Toast Banner */}
      {actionToast && (
        <div
          role="status"
          className={`flex items-center justify-between gap-3 px-4 py-3 rounded-xl border text-xs font-semibold shadow-sm ${
            actionToast.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-300'
              : 'bg-red-50 border-red-200 text-red-800 dark:bg-red-950/40 dark:border-red-800 dark:text-red-300'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {actionToast.type === 'success' ? (
              <CheckCircle2 size={16} className="shrink-0" />
            ) : (
              <AlertTriangle size={16} className="shrink-0" />
            )}
            <span className="break-words">{actionToast.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionToast(null)}
            aria-label={t('devices.inspector.close')}
            className="p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors shrink-0"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* 6 Executive KPI Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-3">
        {/* 1. Online Now */}
        <button
          type="button"
          onClick={() => {
            setActiveTab('devices')
            setSearchInput('')
            setDebouncedSearch('')
            setCategoryFilter('all')
            setSurfaceFilter('all')
            setStoreFilter('ALL')
            setTrustFilter('all')
            setAccessFilter('all')
            setStatusFilter('online')
            setPage(1)
          }}
          className="text-left bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-emerald-300 dark:hover:border-emerald-700 rounded-xl p-4 shadow-sm transition-all group"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 truncate">
              {t('devices.kpi.onlineNow')}
            </span>
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse shrink-0" />
          </div>
          <div className="text-2xl font-extrabold text-emerald-600 dark:text-emerald-400 tabular-nums mt-1.5">
            {(summary?.online_now ?? 0).toLocaleString()}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-1">
            {t('devices.kpi.onlineHint')}
          </div>
        </button>

        {/* 2. Active Today */}
        <button
          type="button"
          onClick={() => {
            setActiveTab('devices')
            setSearchInput('')
            setDebouncedSearch('')
            setCategoryFilter('all')
            setSurfaceFilter('all')
            setStoreFilter('ALL')
            setTrustFilter('all')
            setAccessFilter('all')
            setStatusFilter('today')
            setPage(1)
          }}
          className="text-left bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-sky-300 dark:hover:border-sky-700 rounded-xl p-4 shadow-sm transition-all"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 truncate">
              {t('devices.kpi.activeToday')}
            </span>
            <Activity size={15} className="text-sky-500 shrink-0" />
          </div>
          <div className="text-2xl font-extrabold text-slate-900 dark:text-white tabular-nums mt-1.5">
            {(summary?.active_today ?? 0).toLocaleString()}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-1">
            {t('devices.kpi.activeTodayHint')}
          </div>
        </button>

        {/* 3. Total Devices */}
        <button
          type="button"
          onClick={() => {
            setActiveTab('devices')
            setSearchInput('')
            setDebouncedSearch('')
            setCategoryFilter('all')
            setSurfaceFilter('all')
            setStoreFilter('ALL')
            setTrustFilter('all')
            setAccessFilter('all')
            setStatusFilter('all')
            setRangePreset('all')
            setCustomStartDate('')
            setCustomEndDate('')
            setPage(1)
          }}
          className="text-left bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-indigo-300 dark:hover:border-indigo-700 rounded-xl p-4 shadow-sm transition-all"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 truncate">
              {t('devices.kpi.totalDevices')}
            </span>
            <Laptop size={15} className="text-indigo-500 shrink-0" />
          </div>
          <div className="text-2xl font-extrabold text-slate-900 dark:text-white tabular-nums mt-1.5">
            {(summary?.total_devices ?? 0).toLocaleString()}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-1">
            {t('devices.kpi.totalDevicesHint')}
          </div>
        </button>

        {/* 4. Sessions & Logins */}
        <button
          type="button"
          onClick={() => {
            setActiveTab('logs')
            setSearchInput('')
            setDebouncedSearch('')
            setCategoryFilter('all')
            setSurfaceFilter('all')
            setStoreFilter('ALL')
            setEventFilter('all')
            setShiftFilter('all')
            setPage(1)
          }}
          className="text-left bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-blue-300 dark:hover:border-blue-700 rounded-xl p-4 shadow-sm transition-all"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 truncate">
              {t('devices.kpi.sessionsPeriod')}
            </span>
            <History size={15} className="text-blue-500 shrink-0" />
          </div>
          <div className="text-2xl font-extrabold text-slate-900 dark:text-white tabular-nums mt-1.5">
            {(summary?.sessions_period ?? 0).toLocaleString()}
          </div>
          <div className="text-[11px] font-medium text-blue-600 dark:text-blue-400 truncate mt-1">
            {formatCountLabel(t, 'devices.kpi.loginsInPeriod', summary?.logins_period ?? 0)}
          </div>
        </button>

        {/* 5. Unique Users */}
        <button
          type="button"
          onClick={() => {
            setActiveTab('users')
            setSearchInput('')
            setDebouncedSearch('')
            setStoreFilter('ALL')
            setPage(1)
          }}
          className="text-left bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-violet-300 dark:hover:border-violet-700 rounded-xl p-4 shadow-sm transition-all"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 truncate">
              {t('devices.kpi.uniqueUsers')}
            </span>
            <Users size={15} className="text-violet-500 shrink-0" />
          </div>
          <div className="text-2xl font-extrabold text-slate-900 dark:text-white tabular-nums mt-1.5">
            {(summary?.unique_users_period ?? 0).toLocaleString()}
          </div>
          <div className="text-[11px] font-medium text-violet-600 dark:text-violet-400 truncate mt-1">
            {formatCountLabel(t, 'devices.kpi.todayCount', summary?.unique_users_today ?? 0)}
          </div>
        </button>

        {/* 6. Security Review (Flagged + Unverified + Blocked) */}
        <button
          type="button"
          onClick={() => {
            setActiveTab('devices')
            setSearchInput('')
            setDebouncedSearch('')
            setCategoryFilter('all')
            setSurfaceFilter('all')
            setStoreFilter('ALL')
            setStatusFilter('all')
            setRangePreset('all')
            setCustomStartDate('')
            setCustomEndDate('')
            if (blockedDevicesCount > 0) {
              setAccessFilter('blocked_revoked')
              setTrustFilter('all')
            } else {
              setAccessFilter('all')
              setTrustFilter((summary?.flagged_devices ?? 0) > 0 ? 'flagged' : 'unverified')
            }
            setPage(1)
          }}
          className="text-left bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-amber-300 dark:hover:border-amber-700 rounded-xl p-4 shadow-sm transition-all"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 truncate">
              {t('devices.kpi.securityReview')}
            </span>
            <ShieldAlert
              size={15}
              className={
                blockedDevicesCount > 0 || (summary?.flagged_devices ?? 0) > 0
                  ? 'text-rose-500 shrink-0'
                  : 'text-amber-500 shrink-0'
              }
            />
          </div>
          <div
            className={`text-2xl font-extrabold tabular-nums mt-1.5 ${
              blockedDevicesCount > 0 || (summary?.flagged_devices ?? 0) > 0
                ? 'text-rose-600 dark:text-rose-400'
                : 'text-amber-600 dark:text-amber-400'
            }`}
          >
            {securityReviewTotal.toLocaleString()}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[10px] font-semibold">
            <span className="text-rose-600 dark:text-rose-400">
              {formatCountLabel(t, 'devices.kpi.flaggedCount', summary?.flagged_devices ?? 0)}
            </span>
            <span className="text-slate-300 dark:text-slate-700">·</span>
            <span className="text-amber-600 dark:text-amber-400">
              {formatCountLabel(t, 'devices.kpi.unverifiedCount', summary?.unverified_devices ?? 0)}
            </span>
            {blockedDevicesCount > 0 && (
              <>
                <span className="text-slate-300 dark:text-slate-700">·</span>
                <span className="text-red-700 dark:text-red-400 font-bold">
                  {formatCountLabel(t, 'devices.kpi.blockedCount', blockedDevicesCount)}
                </span>
              </>
            )}
          </div>
        </button>
      </div>

      {/* 3-Column Interactive Breakdown Bar Panel */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3.5">
        <BreakdownCard
          title={t('devices.breakdown.byCategory')}
          items={summary?.by_category || []}
          activeKey={categoryFilter !== 'all' ? categoryFilter : null}
          onSelect={handleSelectCategoryBreakdown}
          onReset={() => {
            setCategoryFilter('all')
            setPage(1)
          }}
          renderLabel={(key) => getCategoryLabel(t, key)}
          emptyLabel={t('devices.breakdown.empty')}
          allFilterLabel={t('devices.breakdown.allFilter')}
          barColorClass="bg-sky-500/80 dark:bg-sky-500/70"
        />

        <BreakdownCard
          title={t('devices.breakdown.byOs')}
          items={summary?.by_os || []}
          activeKey={
            debouncedSearch &&
            (summary?.by_os || []).some(
              (o) => o.key.toLowerCase() === debouncedSearch.toLowerCase()
            )
              ? debouncedSearch
              : null
          }
          onSelect={handleSelectOsBreakdown}
          onReset={() => {
            setSearchInput('')
            setDebouncedSearch('')
            setPage(1)
          }}
          renderLabel={(key) => key || t('devices.categories.unknown')}
          emptyLabel={t('devices.breakdown.empty')}
          allFilterLabel={t('devices.breakdown.allFilter')}
          barColorClass="bg-indigo-500/80 dark:bg-indigo-500/70"
        />

        <BreakdownCard
          title={t('devices.breakdown.bySurface')}
          items={summary?.by_surface || []}
          activeKey={surfaceFilter !== 'all' ? surfaceFilter : null}
          onSelect={handleSelectSurfaceBreakdown}
          onReset={() => {
            setSurfaceFilter('all')
            setPage(1)
          }}
          renderLabel={(key) => getSurfaceLabel(t, key)}
          emptyLabel={t('devices.breakdown.empty')}
          allFilterLabel={t('devices.breakdown.allFilter')}
          barColorClass="bg-emerald-500/80 dark:bg-emerald-500/70"
        />
      </div>

      {/* Tabs + Rich Filter Container */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm overflow-hidden">
        {/* Tabs Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 pt-3 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-1 overflow-x-auto">
            <button
              type="button"
              onClick={() => handleTabChange('devices')}
              className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs sm:text-sm font-semibold border-b-2 transition-colors whitespace-nowrap ${
                activeTab === 'devices'
                  ? 'border-sky-600 text-sky-600 dark:border-sky-400 dark:text-sky-400'
                  : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <Laptop size={15} />
              <span>{t('devices.tabs.devices')}</span>
              {summary && (
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                  {summary.total_devices}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => handleTabChange('logs')}
              className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs sm:text-sm font-semibold border-b-2 transition-colors whitespace-nowrap ${
                activeTab === 'logs'
                  ? 'border-sky-600 text-sky-600 dark:border-sky-400 dark:text-sky-400'
                  : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <History size={15} />
              <span>{t('devices.tabs.logs')}</span>
              {summary && (
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                  {summary.sessions_period}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => handleTabChange('users')}
              className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs sm:text-sm font-semibold border-b-2 transition-colors whitespace-nowrap ${
                activeTab === 'users'
                  ? 'border-sky-600 text-sky-600 dark:border-sky-400 dark:text-sky-400'
                  : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <Users size={15} />
              <span>{t('devices.tabs.users')}</span>
              {summary && (
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                  {summary.unique_users_period}
                </span>
              )}
            </button>
          </div>

          {/* Quick Range Pills */}
          <div className="flex items-center gap-1 pb-2.5 sm:pb-2 overflow-x-auto">
            {rangePresetsList.map((preset) => {
              const active = !customStartDate && !customEndDate && rangePreset === preset.key
              return (
                <button
                  key={preset.key}
                  type="button"
                  onClick={() => handleSelectRangePreset(preset.key)}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold whitespace-nowrap transition-colors ${
                    active
                      ? 'bg-sky-600 text-white shadow-sm'
                      : 'bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {preset.label}
                </button>
              )
            })}
          </div>
        </div>

        {/* Rich Filter Bar */}
        <div className="p-4 bg-slate-50/70 dark:bg-slate-950/40 border-b border-slate-200 dark:border-slate-800 space-y-3">
          <div className="flex flex-wrap items-center gap-2.5">
            {/* Search Input */}
            <div className="relative flex-1 min-w-[220px] max-w-md">
              <Search
                size={15}
                className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
              />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={activeSearchPlaceholder}
                className="w-full pl-9 pr-8 py-2 text-xs rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-500/30 focus:border-sky-500"
              />
              {searchInput && (
                <button
                  type="button"
                  onClick={() => setSearchInput('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                >
                  <X size={14} />
                </button>
              )}
            </div>

            {/* Store Filter (Clean A-Z, ZERO # numbers) */}
            <select
              value={storeFilter}
              onChange={(e) => {
                setStoreFilter(e.target.value)
                setPage(1)
              }}
              className="px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-sky-500/30"
            >
              <option value="ALL">{t('devices.filters.storeAll')}</option>
              <option value="UNASSIGNED">{t('devices.filters.storeUnassigned')}</option>
              {sortedStoreOptions.map((s) => (
                <option key={s.code} value={s.code}>
                  {s.label}
                </option>
              ))}
            </select>

            {/* Tab 1 (Devices) Specific Filters */}
            {activeTab === 'devices' && (
              <>
                <select
                  value={statusFilter}
                  onChange={(e) => {
                    setStatusFilter(e.target.value as 'all' | 'online' | 'today' | 'offline')
                    setPage(1)
                  }}
                  className="px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-sky-500/30"
                >
                  <option value="all">{t('devices.filters.statusAll')}</option>
                  <option value="online">{t('devices.filters.statusOnline')}</option>
                  <option value="today">{t('devices.filters.statusToday')}</option>
                  <option value="offline">{t('devices.filters.statusOffline')}</option>
                </select>

                <select
                  value={trustFilter}
                  onChange={(e) => {
                    setTrustFilter(e.target.value)
                    setPage(1)
                  }}
                  className="px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-sky-500/30"
                >
                  <option value="all">{t('devices.filters.trustAll')}</option>
                  {DEVICE_TRUST_STATUSES.map((tr) => (
                    <option key={tr} value={tr}>
                      {getTrustLabel(t, tr)}
                    </option>
                  ))}
                </select>

                <select
                  value={accessFilter}
                  onChange={(e) => {
                    setAccessFilter(e.target.value as AccessFilter)
                    setPage(1)
                  }}
                  className="px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-sky-500/30"
                >
                  <option value="all">{t('devices.filters.accessAll')}</option>
                  <option value="staff_auth">{t('devices.filters.accessStaffAuth')}</option>
                  <option value="public_kiosk">{t('devices.filters.accessPublicKiosk')}</option>
                  <option value="blocked_revoked">
                    {t('devices.filters.accessBlockedRevoked')}
                  </option>
                </select>
              </>
            )}

            {/* Tab 2 (Logs) Specific Filters */}
            {activeTab === 'logs' && (
              <>
                <select
                  value={eventFilter}
                  onChange={(e) => {
                    setEventFilter(e.target.value)
                    setPage(1)
                  }}
                  className="px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-sky-500/30"
                >
                  <option value="all">{t('devices.filters.eventAll')}</option>
                  <option value="logins_only">{t('devices.filters.eventLoginsOnly')}</option>
                  {DEVICE_EVENTS.map((ev) => (
                    <option key={ev} value={ev}>
                      {getEventLabel(t, ev)}
                    </option>
                  ))}
                </select>

                <select
                  value={shiftFilter}
                  onChange={(e) => {
                    setShiftFilter(e.target.value as 'all' | 'AM' | 'PM')
                    setPage(1)
                  }}
                  className="px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-sky-500/30"
                >
                  <option value="all">{t('devices.filters.shiftAll')}</option>
                  <option value="AM">{t('devices.filters.shiftAm')}</option>
                  <option value="PM">{t('devices.filters.shiftPm')}</option>
                </select>
              </>
            )}

            {/* Tab 3 (Users) Specific Filters: Role & App/Push Adoption */}
            {activeTab === 'users' && (
              <>
                <select
                  value={roleFilter}
                  onChange={(e) => {
                    setRoleFilter(e.target.value as RoleFilter)
                    setPage(1)
                  }}
                  className="px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-sky-500/30"
                >
                  <option value="all">{t('devices.filters.roleAll')}</option>
                  <option value="manager">{t('devices.filters.roleManager')}</option>
                  <option value="supervisor">{t('devices.filters.roleSupervisor')}</option>
                  <option value="admin">{t('devices.filters.roleAdmin')}</option>
                  <option value="asistente">{t('devices.filters.roleAsistente')}</option>
                  <option value="other">{t('devices.filters.roleOther')}</option>
                </select>

                <select
                  value={pushFilter}
                  onChange={(e) => {
                    setPushFilter(e.target.value as PushFilter)
                    setPage(1)
                  }}
                  className="px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-sky-500/30"
                >
                  <option value="all">{t('devices.filters.pushAll')}</option>
                  <option value="missing_phone_push">{t('devices.filters.pushMissingPhone')}</option>
                  <option value="pwa_no_push">{t('devices.filters.pushPwaNoPush')}</option>
                  <option value="missing">{t('devices.filters.pushMissing')}</option>
                  <option value="pc_only">{t('devices.filters.pushPcOnly')}</option>
                  <option value="ready">{t('devices.filters.pushReady')}</option>
                </select>
              </>
            )}

            {/* Shared Category & Surface filters for Devices & Logs */}
            {activeTab !== 'users' && (
              <>
                <select
                  value={categoryFilter}
                  onChange={(e) => {
                    setCategoryFilter(e.target.value)
                    setPage(1)
                  }}
                  className="px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-sky-500/30"
                >
                  <option value="all">{t('devices.filters.categoryAll')}</option>
                  {DEVICE_CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {getCategoryLabel(t, cat)}
                    </option>
                  ))}
                </select>

                <select
                  value={surfaceFilter}
                  onChange={(e) => {
                    setSurfaceFilter(e.target.value)
                    setPage(1)
                  }}
                  className="px-3 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-sky-500/30"
                >
                  <option value="all">{t('devices.filters.surfaceAll')}</option>
                  {DEVICE_SURFACES.map((sf) => (
                    <option key={sf} value={sf}>
                      {getSurfaceLabel(t, sf)}
                    </option>
                  ))}
                </select>
              </>
            )}

            {/* Custom Start / End Dates for Logs */}
            {activeTab === 'logs' && (
              <div className="flex flex-wrap items-center gap-2">
                <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                  <span>{t('devices.filters.startDate')}</span>
                  <input
                    type="date"
                    value={effectiveStartDate}
                    onChange={(e) => {
                      setCustomStartDate(e.target.value)
                      setPage(1)
                    }}
                    className="px-2.5 py-1.5 text-xs font-mono rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500/30"
                  />
                </label>

                <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                  <span>{t('devices.filters.endDate')}</span>
                  <input
                    type="date"
                    value={effectiveEndDate}
                    onChange={(e) => {
                      setCustomEndDate(e.target.value)
                      setPage(1)
                    }}
                    className="px-2.5 py-1.5 text-xs font-mono rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-500/30"
                  />
                </label>
              </div>
            )}

            {/* Clear Filters */}
            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleClearFilters}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold text-rose-600 dark:text-rose-400 bg-rose-50 hover:bg-rose-100 dark:bg-rose-950/40 dark:hover:bg-rose-950/70 border border-rose-200 dark:border-rose-900/60 transition-colors"
              >
                <FilterX size={14} />
                <span>{t('devices.filters.clearFilters')}</span>
              </button>
            )}
          </div>
        </div>

        {/* Error Banner */}
        {errorMsg && (
          <div className="m-4 p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 text-rose-700 dark:text-rose-300">
              <AlertTriangle size={18} className="shrink-0 mt-0.5" />
              <div>
                <div className="text-xs font-bold">{t('devices.table.errorLoad')}</div>
                <div className="text-xs font-mono mt-0.5 break-words opacity-90">{errorMsg}</div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => fetchData()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white shrink-0 self-end sm:self-auto transition-colors"
            >
              <RefreshCw size={13} />
              <span>{t('devices.table.retry')}</span>
            </button>
          </div>
        )}

        {/* Loading State */}
        {initialLoading ? (
          <SurpriseLoader size="md" message={t('devices.table.loading')} />
        ) : (
          <div className="relative">
            {fetching && <SurpriseLoader overlay message={t('devices.refreshing')} />}
            {/* ================================================================= */}
            {/* TAB 1: DEVICES DIRECTORY                                          */}
            {/* ================================================================= */}
            {activeTab === 'devices' && (
              <>
                {devices.length === 0 ? (
                  <div className="py-16 px-4 text-center space-y-2">
                    <div className="w-12 h-12 rounded-2xl mx-auto flex items-center justify-center bg-slate-100 dark:bg-slate-800 text-slate-400">
                      <Laptop size={22} />
                    </div>
                    <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">
                      {t('devices.table.emptyDevicesTitle')}
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                      {t('devices.table.emptyDevicesDesc')}
                    </p>
                  </div>
                ) : (
                  <>
                    {/* Desktop Table */}
                    <div className="hidden lg:block overflow-x-auto">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/60 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                            <th className="py-3 px-4">{t('devices.table.device')}</th>
                            <th className="py-3 px-3">{t('devices.table.user')}</th>
                            <th className="py-3 px-3">{t('devices.table.storeAndRoute')}</th>
                            <th className="py-3 px-3">{t('devices.table.systemHardware')}</th>
                            <th className="py-3 px-3">{t('devices.table.networkLocation')}</th>
                            <th className="py-3 px-3">{t('devices.table.activity')}</th>
                            <th className="py-3 px-4 text-right">{t('devices.table.actions')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs">
                          {devices.map((dev) => {
                            const online =
                              typeof dev.is_online === 'boolean'
                                ? dev.is_online
                                : isTrackedDeviceOnline(dev.last_seen_at)
                            const title = formatSafeDeviceTitle(
                              dev,
                              t('devices.categories.unknown')
                            )
                            const hwSub = dev.custom_label
                              ? formatDeviceBrandModel(dev.device_brand, dev.device_model) || null
                              : null
                            const extraUsersCount = Array.isArray(dev.known_users)
                              ? Math.max(0, dev.known_users.length - 1)
                              : 0
                            const cleanStore = formatStoreDisplayName(
                              dev.last_store_name || dev.last_store_code || ''
                            )
                            const geoText = [dev.geo_city, dev.geo_region]
                              .filter(Boolean)
                              .join(', ')

                            return (
                              <tr
                                key={dev.id}
                                onClick={() => setSelectedDeviceId(dev.id)}
                                className={`cursor-pointer transition-colors ${
                                  dev.is_blocked
                                    ? 'bg-red-50/40 dark:bg-red-950/15 hover:bg-red-50/70 dark:hover:bg-red-950/30'
                                    : 'hover:bg-sky-50/50 dark:hover:bg-slate-800/50'
                                }`}
                              >
                                {/* Device */}
                                <td className="py-3.5 px-4 align-top">
                                  <div className="flex items-start gap-2.5 min-w-[210px]">
                                    <div className="relative shrink-0 mt-0.5">
                                      <div
                                        className={`p-2 rounded-lg border ${getCategoryToneClasses(
                                          dev.device_category
                                        )}`}
                                      >
                                        <DeviceCategoryIcon
                                          category={dev.device_category}
                                          size={16}
                                        />
                                      </div>
                                      <span
                                        title={
                                          online
                                            ? t('devices.table.online')
                                            : t('devices.table.offline')
                                        }
                                        className={`absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full ring-2 ring-white dark:ring-slate-900 ${
                                          online ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'
                                        }`}
                                      />
                                    </div>
                                    <div className="min-w-0 space-y-1">
                                      <div className="font-bold text-slate-900 dark:text-white truncate max-w-[220px]">
                                        {title}
                                      </div>
                                      {hwSub && (
                                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[220px]">
                                          {hwSub}
                                        </div>
                                      )}
                                      <div className="flex flex-wrap items-center gap-1">
                                        <TrustStatusBadge status={dev.trust_status} compact />
                                        {dev.is_blocked && <DeviceBlockedBadge t={t} compact />}
                                        {!dev.is_blocked && isDeviceRevocationPending(dev) && (
                                          <DeviceRevokedBadge t={t} compact />
                                        )}
                                        <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                          {getAppModeLabel(t, dev.app_mode)}
                                        </span>
                                      </div>
                                    </div>
                                  </div>
                                </td>

                                {/* User / Access Kind */}
                                <td className="py-3.5 px-3 align-top">
                                  <div className="min-w-[160px] max-w-[230px] space-y-0.5">
                                    {dev.last_user_name || dev.last_user_email ? (
                                      <>
                                        <div className="font-semibold text-slate-800 dark:text-slate-100 truncate">
                                          {dev.last_user_name || dev.last_user_email}
                                        </div>
                                        {dev.last_user_email && dev.last_user_name && (
                                          <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                            {dev.last_user_email}
                                          </div>
                                        )}
                                        <div className="flex flex-wrap items-center gap-1 pt-0.5">
                                          {dev.last_user_role && (
                                            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300">
                                              {dev.last_user_role}
                                            </span>
                                          )}
                                          <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                            {getUserTypeLabel(t, dev.last_user_type)}
                                          </span>
                                          {extraUsersCount > 0 && (
                                            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">
                                              {formatCountLabel(
                                                t,
                                                'devices.table.moreUsers',
                                                extraUsersCount,
                                                { prefix: '+' }
                                              )}
                                            </span>
                                          )}
                                        </div>
                                      </>
                                    ) : (
                                      <div className="flex flex-wrap items-center gap-1 pt-0.5">
                                        <DeviceAccessKindBadge device={dev} t={t} compact />
                                        {extraUsersCount > 0 && (
                                          <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">
                                            {formatCountLabel(
                                              t,
                                              'devices.table.moreUsers',
                                              extraUsersCount,
                                              { prefix: '+' }
                                            )}
                                          </span>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                </td>

                                {/* Store & Route */}
                                <td className="py-3.5 px-3 align-top">
                                  <div className="min-w-[150px] max-w-[210px] space-y-1">
                                    <div className="flex items-center gap-1 font-semibold text-slate-800 dark:text-slate-200 truncate">
                                      <Store size={12} className="text-slate-400 shrink-0" />
                                      <span className="truncate">
                                        {cleanStore || t('devices.filters.storeUnassigned')}
                                      </span>
                                    </div>
                                    <div>
                                      <span className="inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                        {getSurfaceLabel(t, dev.surface_type)}
                                      </span>
                                    </div>
                                    {dev.last_path && (
                                      <code className="block text-[10px] font-mono text-sky-700 dark:text-sky-400 truncate">
                                        {dev.last_path}
                                      </code>
                                    )}
                                  </div>
                                </td>

                                {/* System & Hardware */}
                                <td className="py-3.5 px-3 align-top">
                                  <div className="min-w-[160px] space-y-1">
                                    <div className="font-semibold text-slate-800 dark:text-slate-200 truncate">
                                      {[dev.os_name, dev.os_version].filter(Boolean).join(' ') ||
                                        '—'}
                                    </div>
                                    <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                      {[dev.browser_name, dev.browser_version]
                                        .filter(Boolean)
                                        .join(' ') || '—'}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400 font-mono">
                                      {dev.screen_resolution && <span>{dev.screen_resolution}</span>}
                                      {dev.cpu_cores != null && (
                                        <span className="inline-flex items-center gap-0.5">
                                          <Cpu size={10} />
                                          {dev.cpu_cores}C
                                        </span>
                                      )}
                                      {dev.device_memory_gb != null && (
                                        <span>{dev.device_memory_gb}GB</span>
                                      )}
                                      {dev.battery_pct != null && (
                                        <span
                                          className={`inline-flex items-center gap-0.5 font-semibold ${
                                            dev.battery_charging
                                              ? 'text-emerald-600 dark:text-emerald-400'
                                              : dev.battery_pct <= 20
                                                ? 'text-rose-600 dark:text-rose-400'
                                                : ''
                                          }`}
                                        >
                                          {dev.battery_charging ? (
                                            <BatteryCharging size={11} />
                                          ) : (
                                            <Battery size={11} />
                                          )}
                                          {dev.battery_pct}%
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                </td>

                                {/* Network & Location */}
                                <td className="py-3.5 px-3 align-top">
                                  <div className="min-w-[140px] space-y-1">
                                    <div className="font-mono text-[11px] font-semibold text-slate-800 dark:text-slate-200">
                                      {dev.last_ip || '—'}
                                    </div>
                                    {geoText && (
                                      <div className="flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[170px]">
                                        <MapPin size={11} className="shrink-0" />
                                        <span className="truncate">{geoText}</span>
                                      </div>
                                    )}
                                    {(dev.network_type || dev.network_downlink_mbps != null) && (
                                      <div className="flex items-center gap-1 text-[10px] text-slate-500 dark:text-slate-400 font-mono">
                                        <Wifi size={10} className="shrink-0" />
                                        <span>
                                          {[
                                            dev.network_type?.toUpperCase(),
                                            dev.network_downlink_mbps != null
                                              ? `${dev.network_downlink_mbps}Mbps`
                                              : null,
                                          ]
                                            .filter(Boolean)
                                            .join(' · ')}
                                        </span>
                                      </div>
                                    )}
                                  </div>
                                </td>

                                {/* Activity */}
                                <td className="py-3.5 px-3 align-top">
                                  <div className="min-w-[175px] space-y-1">
                                    <div className="text-[11px] font-bold text-slate-900 dark:text-white">
                                      {formatLaDateTime(dev.last_seen_at, language, false)}
                                    </div>
                                    <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                      {t('devices.table.firstSeen')}:{' '}
                                      {formatLaDateTime(dev.first_seen_at, language, false)}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-1 pt-0.5">
                                      <span className="px-1.5 py-0.5 rounded bg-sky-50 dark:bg-sky-950/50 text-sky-700 dark:text-sky-300 text-[10px] font-semibold">
                                        {formatCountLabel(
                                          t,
                                          'devices.table.sessionsCount',
                                          dev.total_sessions || 0
                                        )}
                                      </span>
                                      <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 text-[10px] font-semibold">
                                        {formatCountLabel(
                                          t,
                                          'devices.table.loginsCount',
                                          dev.total_logins || 0
                                        )}
                                      </span>
                                    </div>
                                  </div>
                                </td>

                                {/* Actions */}
                                <td className="py-3.5 px-4 align-top text-right">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      setSelectedDeviceId(dev.id)
                                    }}
                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-sky-50 hover:bg-sky-100 text-sky-700 dark:bg-sky-950/50 dark:hover:bg-sky-900/70 dark:text-sky-300 border border-sky-200 dark:border-sky-800/70 transition-colors"
                                  >
                                    <Eye size={13} />
                                    <span>{t('devices.table.inspect')}</span>
                                  </button>
                                </td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>

                    {/* Mobile / Tablet Cards */}
                    <div className="lg:hidden divide-y divide-slate-200 dark:divide-slate-800">
                      {devices.map((dev) => {
                        const online =
                          typeof dev.is_online === 'boolean'
                            ? dev.is_online
                            : isTrackedDeviceOnline(dev.last_seen_at)
                        const title = formatSafeDeviceTitle(dev, t('devices.categories.unknown'))
                        const cleanStore = formatStoreDisplayName(
                          dev.last_store_name || dev.last_store_code || ''
                        )
                        const extraUsersCount = Array.isArray(dev.known_users)
                          ? Math.max(0, dev.known_users.length - 1)
                          : 0
                        const geoText = [dev.geo_city, dev.geo_region].filter(Boolean).join(', ')

                        return (
                          <div
                            key={dev.id}
                            onClick={() => setSelectedDeviceId(dev.id)}
                            className={`p-4 cursor-pointer space-y-3 ${
                              dev.is_blocked
                                ? 'bg-red-50/40 dark:bg-red-950/15 hover:bg-red-50/70 dark:hover:bg-red-950/30'
                                : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div className="flex items-start gap-2.5 min-w-0">
                                <div className="relative shrink-0">
                                  <div
                                    className={`p-2 rounded-xl border ${getCategoryToneClasses(
                                      dev.device_category
                                    )}`}
                                  >
                                    <DeviceCategoryIcon category={dev.device_category} size={18} />
                                  </div>
                                  <span
                                    className={`absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full ring-2 ring-white dark:ring-slate-900 ${
                                      online ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'
                                    }`}
                                  />
                                </div>
                                <div className="min-w-0">
                                  <div className="text-sm font-bold text-slate-900 dark:text-white truncate">
                                    {title}
                                  </div>
                                  <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                                    {[dev.os_name, dev.os_version].filter(Boolean).join(' ')} ·{' '}
                                    {[dev.browser_name, dev.browser_version]
                                      .filter(Boolean)
                                      .join(' ')}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-1.5 mt-1">
                                    <TrustStatusBadge status={dev.trust_status} compact />
                                    {dev.is_blocked && <DeviceBlockedBadge t={t} compact />}
                                    {!dev.is_blocked && isDeviceRevocationPending(dev) && (
                                      <DeviceRevokedBadge t={t} compact />
                                    )}
                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                      {getSurfaceLabel(t, dev.surface_type)}
                                    </span>
                                  </div>
                                </div>
                              </div>

                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setSelectedDeviceId(dev.id)
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-sky-50 text-sky-700 dark:bg-sky-950/50 dark:text-sky-300 border border-sky-200 dark:border-sky-800 shrink-0"
                              >
                                <Eye size={13} />
                                <span>{t('devices.table.inspect')}</span>
                              </button>
                            </div>

                            <div className="grid grid-cols-2 gap-2 text-xs">
                              <div className="min-w-0">
                                <span className="text-[10px] uppercase font-semibold text-slate-400 block">
                                  {t('devices.table.user')}
                                </span>
                                {dev.last_user_name || dev.last_user_email ? (
                                  <span className="font-semibold text-slate-800 dark:text-slate-100 truncate block">
                                    {dev.last_user_name || dev.last_user_email}
                                  </span>
                                ) : (
                                  <div className="mt-0.5">
                                    <DeviceAccessKindBadge device={dev} t={t} compact />
                                  </div>
                                )}
                                {extraUsersCount > 0 && (
                                  <span className="text-[10px] font-bold text-indigo-600 dark:text-indigo-400">
                                    {formatCountLabel(
                                      t,
                                      'devices.table.moreUsers',
                                      extraUsersCount,
                                      { prefix: '+' }
                                    )}
                                  </span>
                                )}
                              </div>

                              <div className="min-w-0">
                                <span className="text-[10px] uppercase font-semibold text-slate-400 block">
                                  {t('devices.table.storeAndRoute')}
                                </span>
                                <span className="font-semibold text-slate-800 dark:text-slate-100 truncate block">
                                  {cleanStore || t('devices.filters.storeUnassigned')}
                                </span>
                                {dev.last_path && (
                                  <code className="text-[10px] font-mono text-sky-600 dark:text-sky-400 truncate block">
                                    {dev.last_path}
                                  </code>
                                )}
                              </div>

                              <div className="min-w-0">
                                <span className="text-[10px] uppercase font-semibold text-slate-400 block">
                                  {t('devices.table.networkLocation')}
                                </span>
                                <span className="font-mono text-[11px] text-slate-700 dark:text-slate-200 block truncate">
                                  {dev.last_ip || '—'}
                                </span>
                                {geoText && (
                                  <span className="text-[11px] text-slate-500 dark:text-slate-400 block truncate">
                                    {geoText}
                                  </span>
                                )}
                              </div>

                              <div className="min-w-0">
                                <span className="text-[10px] uppercase font-semibold text-slate-400 block">
                                  {t('devices.table.lastSeen')}
                                </span>
                                <span className="text-[11px] font-semibold text-slate-800 dark:text-slate-100 block">
                                  {formatLaDateTime(dev.last_seen_at, language, false)}
                                </span>
                                <span className="text-[10px] text-slate-500 dark:text-slate-400">
                                  {formatCountLabel(
                                    t,
                                    'devices.table.sessionsCount',
                                    dev.total_sessions || 0
                                  )}{' '}
                                  ·{' '}
                                  {formatCountLabel(
                                    t,
                                    'devices.table.loginsCount',
                                    dev.total_logins || 0
                                  )}
                                </span>
                              </div>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </>
                )}
              </>
            )}

            {/* ================================================================= */}
            {/* TAB 2: CHRONOLOGICAL ACCESS LOGS                                  */}
            {/* ================================================================= */}
            {activeTab === 'logs' && (
              <>
                {logs.length === 0 ? (
                  <div className="py-16 px-4 text-center space-y-2">
                    <div className="w-12 h-12 rounded-2xl mx-auto flex items-center justify-center bg-slate-100 dark:bg-slate-800 text-slate-400">
                      <History size={22} />
                    </div>
                    <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">
                      {t('devices.table.emptyLogsTitle')}
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                      {t('devices.table.emptyLogsDesc')}
                    </p>
                  </div>
                ) : (
                  <>
                    {/* Desktop Logs Table */}
                    <div className="hidden lg:block overflow-x-auto">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/60 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                            <th className="py-3 px-4">{t('devices.table.entryDateTime')}</th>
                            <th className="py-3 px-3">{t('devices.table.duration')}</th>
                            <th className="py-3 px-3">{t('devices.table.event')}</th>
                            <th className="py-3 px-3">{t('devices.table.user')}</th>
                            <th className="py-3 px-3">{t('devices.table.device')}</th>
                            <th className="py-3 px-3">{t('devices.table.storeAndRoute')}</th>
                            <th className="py-3 px-4">{t('devices.table.networkLocation')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs">
                          {logs.map((log) => {
                            const durSec = computeSessionDurationSeconds(
                              log.connected_at,
                              log.last_active_at
                            )
                            const devTitle = formatSafeDeviceTitle(
                              log,
                              t('devices.categories.unknown')
                            )
                            const cleanStore = formatStoreDisplayName(
                              log.store_name || log.store_code || ''
                            )
                            const geoText = [log.geo_city, log.geo_region]
                              .filter(Boolean)
                              .join(', ')

                            return (
                              <tr
                                key={log.id}
                                className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors"
                              >
                                {/* Entry Date & Time PT */}
                                <td className="py-3 px-4 align-top whitespace-nowrap">
                                  <div className="font-bold text-slate-900 dark:text-white">
                                    {formatLaDateTime(log.connected_at, language, true)}
                                  </div>
                                  <div className="flex items-center gap-1.5 mt-1">
                                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                      {log.business_date}
                                    </span>
                                    <span
                                      className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                                        log.shift_period === 'PM'
                                          ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300'
                                          : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                                      }`}
                                    >
                                      {log.shift_period}
                                    </span>
                                  </div>
                                </td>

                                {/* Duration */}
                                <td className="py-3 px-3 align-top whitespace-nowrap">
                                  <div className="inline-flex items-center gap-1 font-bold text-slate-800 dark:text-slate-100">
                                    <Clock size={12} className="text-sky-500" />
                                    <span>{formatSessionDuration(durSec)}</span>
                                  </div>
                                  <div className="text-[10px] text-slate-500 dark:text-slate-400 font-mono mt-0.5">
                                    → {formatLaTimeOnly(log.last_active_at, language, false)}
                                  </div>
                                </td>

                                {/* Event */}
                                <td className="py-3 px-3 align-top">
                                  <EventTypeBadge eventType={log.event_type} />
                                </td>

                                {/* User */}
                                <td className="py-3 px-3 align-top">
                                  <div className="min-w-[140px] max-w-[200px]">
                                    <div className="font-semibold text-slate-800 dark:text-slate-100 truncate">
                                      {log.user_name ||
                                        log.user_email ||
                                        t('devices.table.noUser')}
                                    </div>
                                    {log.user_email && log.user_name && (
                                      <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                        {log.user_email}
                                      </div>
                                    )}
                                    <div className="flex flex-wrap items-center gap-1 mt-0.5">
                                      {log.user_role && (
                                        <span className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300">
                                          {log.user_role}
                                        </span>
                                      )}
                                      <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                        {getUserTypeLabel(t, log.user_type)}
                                      </span>
                                    </div>
                                  </div>
                                </td>

                                {/* Clickable Device */}
                                <td className="py-3 px-3 align-top">
                                  <button
                                    type="button"
                                    onClick={() => setSelectedDeviceId(log.device_id)}
                                    className="text-left group flex items-start gap-2 min-w-[170px] max-w-[230px] p-1.5 -m-1.5 rounded-lg hover:bg-sky-50 dark:hover:bg-sky-950/40 transition-colors"
                                  >
                                    <div
                                      className={`p-1.5 rounded-lg border shrink-0 mt-0.5 ${getCategoryToneClasses(
                                        log.device_category
                                      )}`}
                                    >
                                      <DeviceCategoryIcon
                                        category={log.device_category}
                                        size={14}
                                      />
                                    </div>
                                    <div className="min-w-0">
                                      <div className="font-bold text-sky-700 dark:text-sky-400 group-hover:underline truncate">
                                        {devTitle}
                                      </div>
                                      <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                        {[log.os_name, log.os_version].filter(Boolean).join(' ')} ·{' '}
                                        {log.browser_name || '—'}
                                      </div>
                                      {log.trust_status && (
                                        <div className="mt-1">
                                          <TrustStatusBadge status={log.trust_status} compact />
                                        </div>
                                      )}
                                    </div>
                                  </button>
                                </td>

                                {/* Store & Route */}
                                <td className="py-3 px-3 align-top">
                                  <div className="min-w-[160px] max-w-[240px] space-y-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="font-semibold text-slate-800 dark:text-slate-200 truncate">
                                        {cleanStore || t('devices.filters.storeUnassigned')}
                                      </span>
                                      {log.surface_type && (
                                        <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                          {getSurfaceLabel(t, log.surface_type)}
                                        </span>
                                      )}
                                    </div>
                                    <div className="text-[10px] font-mono text-slate-600 dark:text-slate-300 truncate">
                                      {log.entry_path || '/'}
                                      {log.last_path && log.last_path !== log.entry_path
                                        ? ` → ${log.last_path}`
                                        : ''}
                                    </div>
                                    <span className="inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                      {formatCountLabel(
                                        t,
                                        'devices.table.pagesCount',
                                        log.pages_visited || 0
                                      )}
                                    </span>
                                  </div>
                                </td>

                                {/* IP & Geo */}
                                <td className="py-3 px-4 align-top">
                                  <div className="font-mono text-[11px] font-semibold text-slate-800 dark:text-slate-200 whitespace-nowrap">
                                    {log.ip_address || '—'}
                                  </div>
                                  {geoText && (
                                    <div className="flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                                      <MapPin size={11} className="shrink-0" />
                                      <span className="truncate max-w-[150px]">{geoText}</span>
                                    </div>
                                  )}
                                </td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>

                    {/* Mobile Logs Cards */}
                    <div className="lg:hidden divide-y divide-slate-200 dark:divide-slate-800">
                      {logs.map((log) => {
                        const durSec = computeSessionDurationSeconds(
                          log.connected_at,
                          log.last_active_at
                        )
                        const devTitle = formatSafeDeviceTitle(
                          log,
                          t('devices.categories.unknown')
                        )
                        const cleanStore = formatStoreDisplayName(
                          log.store_name || log.store_code || ''
                        )
                        const geoText = [log.geo_city, log.geo_region].filter(Boolean).join(', ')

                        return (
                          <div key={log.id} className="p-4 space-y-2.5 text-xs">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-bold text-slate-900 dark:text-white">
                                  {formatLaDateTime(log.connected_at, language, true)}
                                </span>
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                  {log.business_date} · {log.shift_period}
                                </span>
                              </div>
                              <EventTypeBadge eventType={log.event_type} />
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <button
                                type="button"
                                onClick={() => setSelectedDeviceId(log.device_id)}
                                className="inline-flex items-center gap-1.5 font-bold text-sky-700 dark:text-sky-400 hover:underline"
                              >
                                <DeviceCategoryIcon category={log.device_category} size={14} />
                                <span>{devTitle}</span>
                              </button>
                              <span className="inline-flex items-center gap-1 font-semibold text-slate-700 dark:text-slate-300">
                                <Clock size={12} className="text-sky-500" />
                                {formatSessionDuration(durSec)}
                              </span>
                            </div>

                            <div className="grid grid-cols-2 gap-2 text-[11px] text-slate-600 dark:text-slate-300">
                              <div className="truncate">
                                <strong>{t('devices.table.user')}:</strong>{' '}
                                {log.user_name || log.user_email || t('devices.table.noUser')}
                              </div>
                              <div className="truncate">
                                <strong>{t('devices.table.storeAndRoute')}:</strong>{' '}
                                {cleanStore || t('devices.filters.storeUnassigned')}
                              </div>
                              <div className="font-mono truncate col-span-2 text-sky-700 dark:text-sky-400">
                                {log.entry_path || '/'}
                                {log.last_path && log.last_path !== log.entry_path
                                  ? ` → ${log.last_path}`
                                  : ''}{' '}
                                ({formatCountLabel(t, 'devices.table.pagesCount', log.pages_visited || 0)})
                              </div>
                              <div className="font-mono col-span-2 text-slate-500 dark:text-slate-400">
                                {log.ip_address || '—'}
                                {geoText ? ` · ${geoText}` : ''}
                              </div>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </>
                )}
              </>
            )}

            {/* ================================================================= */}
            {/* TAB 3: GROUPED BY USER                                            */}
            {/* ================================================================= */}
            {activeTab === 'users' && (
              <>
                {/* Live Mobile App (PWA) & Push Notifications Adoption Strip */}
                {pushAdoptionStats && (
                  <div className="px-4 pt-4">
                    <div className="bg-slate-50/90 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <div className="p-1.5 rounded-lg bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200/80 dark:border-red-900/60">
                            <Bell size={14} />
                          </div>
                          <div>
                            <h3 className="text-xs font-bold text-slate-900 dark:text-white">
                              {t('devices.push.barTitle')}
                            </h3>
                            <p className="text-[11px] text-slate-500 dark:text-slate-400">
                              {t('devices.push.managersRatio')}:{' '}
                              <span className="font-bold text-slate-800 dark:text-slate-100">
                                {pushAdoptionStats.managersReady} / {pushAdoptionStats.managersTotal}
                              </span>
                            </p>
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={() =>
                            setPushFilter((prev) =>
                              prev === 'missing_phone_push' ? 'all' : 'missing_phone_push'
                            )
                          }
                          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-semibold border transition-colors ${
                            pushFilter === 'missing_phone_push'
                              ? 'bg-red-600 text-white border-red-600 hover:bg-red-700'
                              : 'bg-white dark:bg-slate-900 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800 hover:bg-red-50 dark:hover:bg-red-950/40'
                          }`}
                        >
                          <BellOff size={13} />
                          <span>
                            {t('devices.push.missingAllBtn')} ({pushAdoptionStats.missingPhonePushCount})
                          </span>
                        </button>
                      </div>

                      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            setPushFilter((prev) => (prev === 'ready' ? 'all' : 'ready'))
                          }
                          className={`text-left px-3 py-2 rounded-lg border transition-colors ${
                            pushFilter === 'ready'
                              ? 'bg-emerald-50 border-emerald-400 dark:bg-emerald-950/50 dark:border-emerald-600'
                              : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-emerald-300'
                          }`}
                        >
                          <div className="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                            {t('devices.push.readyPhone')}
                          </div>
                          <div className="text-base font-extrabold text-slate-900 dark:text-white mt-0.5">
                            {pushAdoptionStats.readyCount}{' '}
                            <span className="text-xs font-medium text-slate-400">
                              / {pushAdoptionStats.totalStaff}
                            </span>
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={() =>
                            setPushFilter((prev) =>
                              prev === 'pwa_no_push' ? 'all' : 'pwa_no_push'
                            )
                          }
                          className={`text-left px-3 py-2 rounded-lg border transition-colors ${
                            pushFilter === 'pwa_no_push'
                              ? 'bg-amber-50 border-amber-400 dark:bg-amber-950/50 dark:border-amber-600'
                              : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-amber-300'
                          }`}
                        >
                          <div className="text-[10px] font-semibold text-amber-700 dark:text-amber-400">
                            {t('devices.push.pwaNoPush')}
                          </div>
                          <div className="text-base font-extrabold text-slate-900 dark:text-white mt-0.5">
                            {pushAdoptionStats.pwaNoPushCount}
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={() =>
                            setPushFilter((prev) => (prev === 'pc_only' ? 'all' : 'pc_only'))
                          }
                          className={`text-left px-3 py-2 rounded-lg border transition-colors ${
                            pushFilter === 'pc_only'
                              ? 'bg-sky-50 border-sky-400 dark:bg-sky-950/50 dark:border-sky-600'
                              : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-sky-300'
                          }`}
                        >
                          <div className="text-[10px] font-semibold text-sky-700 dark:text-sky-400">
                            {t('devices.push.pcOnly')}
                          </div>
                          <div className="text-base font-extrabold text-slate-900 dark:text-white mt-0.5">
                            {pushAdoptionStats.pcOnlyCount}
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={() =>
                            setPushFilter((prev) => (prev === 'missing' ? 'all' : 'missing'))
                          }
                          className={`text-left px-3 py-2 rounded-lg border transition-colors ${
                            pushFilter === 'missing'
                              ? 'bg-red-50 border-red-400 dark:bg-red-950/50 dark:border-red-600'
                              : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-red-300'
                          }`}
                        >
                          <div className="text-[10px] font-semibold text-red-700 dark:text-red-400">
                            {t('devices.push.missingBoth')}
                          </div>
                          <div className="text-base font-extrabold text-slate-900 dark:text-white mt-0.5">
                            {pushAdoptionStats.missingCount}
                          </div>
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {users.length === 0 ? (
                  <div className="py-16 px-4 text-center space-y-2">
                    <div className="w-12 h-12 rounded-2xl mx-auto flex items-center justify-center bg-slate-100 dark:bg-slate-800 text-slate-400">
                      <Users size={22} />
                    </div>
                    <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">
                      {t('devices.table.emptyUsersTitle')}
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                      {t('devices.table.emptyUsersDesc')}
                    </p>
                  </div>
                ) : (
                  <div className="p-4 grid grid-cols-1 xl:grid-cols-2 gap-4">
                    {users.map((u) => {
                      const cleanStore = formatStoreDisplayName(u.storeName || u.storeCode || '')
                      return (
                        <div
                          key={u.userKey}
                          className="bg-slate-50/70 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3.5 hover:border-sky-300 dark:hover:border-sky-800 transition-colors"
                        >
                          {/* User Header */}
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="flex items-start gap-3 min-w-0">
                              <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-indigo-500 to-sky-600 text-white font-bold text-xs flex items-center justify-center shrink-0 shadow-sm">
                                {getUserInitials(u.name, u.email)}
                              </div>
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <h3 className="text-sm font-bold text-slate-900 dark:text-white truncate">
                                    {u.name}
                                  </h3>
                                  {u.role && (
                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-sky-100 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300">
                                      {u.role}
                                    </span>
                                  )}
                                  <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-200/80 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                                    {getUserTypeLabel(t, u.userType)}
                                  </span>
                                </div>
                                {u.email && (
                                  <div className="text-xs text-slate-500 dark:text-slate-400 truncate mt-0.5">
                                    {u.email}
                                  </div>
                                )}
                                {cleanStore && (
                                  <div className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 mt-1">
                                    <Store size={11} className="text-slate-400" />
                                    <span>{cleanStore}</span>
                                  </div>
                                )}
                                {/* Live App (PWA) & Push Status Pill */}
                                {u.pushStatus && u.pushStatus !== 'na' && (() => {
                                  const badge = getPushStatusBadgeMeta(u.pushStatus, t)
                                  return (
                                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                      <span
                                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold border ${badge.className}`}
                                      >
                                        {badge.kind === 'ready' ? (
                                          <Bell size={10} />
                                        ) : badge.kind === 'warn' ? (
                                          <Smartphone size={10} />
                                        ) : (
                                          <BellOff size={10} />
                                        )}
                                        <span>{badge.label}</span>
                                      </span>
                                      {u.pushLabels && u.pushLabels.length > 0 && (
                                        <span className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">
                                          {u.pushLabels.join(' · ')}
                                        </span>
                                      )}
                                      {u.pushStatus === 'missing' && u.hasSharedPhonePwa && (
                                        <span className="text-[10px] text-amber-700 dark:text-amber-300 font-medium">
                                          ({t('devices.push.sharedStorePhoneHint')})
                                        </span>
                                      )}
                                    </div>
                                  )
                                })()}
                              </div>
                            </div>

                            {/* Counters */}
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="px-2 py-1 rounded-lg text-[11px] font-bold bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100">
                                {formatCountLabel(t, 'devices.table.devicesCount', u.deviceCount)}
                              </span>
                              <span
                                className={`px-2 py-1 rounded-lg text-[11px] font-bold border ${
                                  u.onlineDeviceCount > 0
                                    ? 'bg-emerald-50 border-emerald-200 text-emerald-700 dark:bg-emerald-950/50 dark:border-emerald-800 dark:text-emerald-300'
                                    : 'bg-slate-100 border-slate-200 text-slate-500 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-400'
                                }`}
                              >
                                {formatCountLabel(
                                  t,
                                  'devices.table.onlineCount',
                                  u.onlineDeviceCount
                                )}
                              </span>
                            </div>
                          </div>

                          {/* Activity & Network Meta */}
                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-lg p-2.5">
                            <div>
                              <span className="text-slate-400 block">
                                {t('devices.table.lastSeen')}
                              </span>
                              <span className="font-semibold text-slate-800 dark:text-slate-100">
                                {u.lastSeenAt
                                  ? formatLaDateTime(u.lastSeenAt, language, false)
                                  : t('devices.inspector.notAvailable')}
                              </span>
                            </div>
                            <div>
                              <span className="text-slate-400 block">
                                {t('devices.table.lastLogin')}
                              </span>
                              <span className="font-semibold text-slate-800 dark:text-slate-100">
                                {u.lastLoginAt
                                  ? formatLaDateTime(u.lastLoginAt, language, false)
                                  : t('devices.inspector.notAvailable')}
                              </span>
                            </div>
                            <div>
                              <span className="text-slate-400 block">
                                {t('devices.table.loginsCount')}
                              </span>
                              <span className="font-bold text-emerald-600 dark:text-emerald-400">
                                {u.totalLogins.toLocaleString()}
                              </span>
                            </div>
                            <div>
                              <span className="text-slate-400 block">
                                {t('devices.table.sessionsCount')}
                              </span>
                              <span className="font-bold text-sky-600 dark:text-sky-400">
                                {u.totalSessions.toLocaleString()}
                              </span>
                            </div>
                          </div>

                          {/* Cities & IPs */}
                          {(u.cities.length > 0 || u.ips.length > 0) && (
                            <div className="space-y-1">
                              <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1">
                                <Globe size={11} />
                                <span>{t('devices.table.citiesAndIps')}</span>
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                {u.cities.map((c) => (
                                  <span
                                    key={`city-${c}`}
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300"
                                  >
                                    <MapPin size={10} className="text-slate-400" />
                                    {c}
                                  </span>
                                ))}
                                {u.ips.map((ip) => (
                                  <span
                                    key={`ip-${ip}`}
                                    className="px-2 py-0.5 rounded-md text-[10px] font-mono bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                                  >
                                    {ip}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}

                          {/* Clickable Device Chips */}
                          <div className="flex flex-wrap gap-2 pt-1">
                            {u.devices.length === 0 && (
                              <span className="text-[11px] italic text-slate-400 dark:text-slate-500">
                                {t('devices.push.noDevicesYet')}
                              </span>
                            )}
                            {u.devices.map((dev) => {
                              const chipTitle = formatSafeDeviceTitle(
                                dev,
                                t('devices.categories.unknown')
                              )
                              return (
                                <button
                                  key={dev.id}
                                  type="button"
                                  onClick={() => setSelectedDeviceId(dev.id)}
                                  className={`inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-left transition-all group ${
                                    dev.is_blocked
                                      ? 'bg-red-50/60 hover:bg-red-50 dark:bg-red-950/30 dark:hover:bg-red-950/50 border-red-200 hover:border-red-300 dark:border-red-800/80'
                                      : 'bg-white hover:bg-sky-50 dark:bg-slate-900 dark:hover:bg-sky-950/50 border-slate-200 hover:border-sky-300 dark:border-slate-800 dark:hover:border-sky-700'
                                  }`}
                                >
                                  <span
                                    className={`w-2 h-2 rounded-full shrink-0 ${
                                      dev.is_online
                                        ? 'bg-emerald-500 animate-pulse'
                                        : 'bg-slate-400'
                                    }`}
                                  />
                                  <DeviceCategoryIcon
                                    category={dev.device_category}
                                    size={14}
                                    className="text-slate-500 group-hover:text-sky-600 dark:text-slate-400 dark:group-hover:text-sky-400 shrink-0"
                                  />
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-1.5">
                                      <span className="text-[11px] font-bold text-slate-800 dark:text-slate-100 group-hover:text-sky-700 dark:group-hover:text-sky-300 truncate max-w-[160px]">
                                        {chipTitle}
                                      </span>
                                      {dev.is_blocked && <DeviceBlockedBadge t={t} compact />}
                                      {!dev.is_blocked && isDeviceRevocationPending(dev) && (
                                        <DeviceRevokedBadge t={t} compact />
                                      )}
                                    </div>
                                    <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate max-w-[180px]">
                                      {[dev.os_name, dev.browser_name].filter(Boolean).join(' · ')}
                                    </div>
                                  </div>
                                </button>
                              )
                            })}
                          </div>

                          {/* Per-User Force Logout Bar */}
                          {(u.userId || u.email) && (
                            <div className="pt-2.5 border-t border-slate-200/80 dark:border-slate-800">
                              {confirmingUserKey === u.userKey ? (
                                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/80">
                                  <div className="space-y-1 text-[11px] font-medium text-amber-900 dark:text-amber-200">
                                    <div className="flex items-start gap-2">
                                      <AlertTriangle
                                        size={14}
                                        className="shrink-0 mt-0.5 text-amber-600 dark:text-amber-400"
                                      />
                                      <span>{t('devices.revocation.userForceLogoutConfirm')}</span>
                                    </div>
                                    {u.devices.some(
                                      (d) =>
                                        d.surface_type === 'order_ready_board' ||
                                        (d.surface_type === 'store_tablet' &&
                                          !String(d.last_path || '')
                                            .toLowerCase()
                                            .includes('blindaje-delivery'))
                                    ) && (
                                      <p className="pl-5 text-[11px] font-semibold text-red-700 dark:text-red-300">
                                        {t('devices.revocation.userTabletWarning')}
                                      </p>
                                    )}
                                  </div>
                                  <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-auto">
                                    <button
                                      type="button"
                                      onClick={() => setConfirmingUserKey(null)}
                                      disabled={revokingUserKey !== null}
                                      className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                                    >
                                      {t('common.cancel')}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleUserForceLogout(u)}
                                      disabled={revokingUserKey !== null}
                                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-red-600 hover:bg-red-700 text-white transition-colors disabled:opacity-50"
                                    >
                                      {revokingUserKey === u.userKey ? (
                                        <RefreshCw size={12} className="animate-spin" />
                                      ) : (
                                        <LogOut size={12} />
                                      )}
                                      <span>{t('devices.revocation.userForceLogoutBtn')}</span>
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <div className="flex justify-end">
                                  <button
                                    type="button"
                                    onClick={() => setConfirmingUserKey(u.userKey)}
                                    disabled={revokingUserKey !== null}
                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-semibold bg-white hover:bg-red-50 dark:bg-slate-900 dark:hover:bg-red-950/40 text-red-700 dark:text-red-300 border border-slate-300 hover:border-red-300 dark:border-slate-700 dark:hover:border-red-800 transition-colors disabled:opacity-50"
                                  >
                                    <LogOut size={13} />
                                    <span>{t('devices.revocation.userForceLogoutBtn')}</span>
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </>
            )}

            {/* Pagination Footer (Devices & Logs Tabs) */}
            {activeTab !== 'users' && activePagination.total > 0 && (
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 text-xs">
                <span className="text-slate-500 dark:text-slate-400 font-medium">
                  {formatShowingRange(
                    t,
                    activePagination.page,
                    activePagination.limit,
                    activeRowsCount,
                    activePagination.total
                  )}
                </span>

                <div className="flex items-center gap-2 self-end sm:self-auto">
                  <button
                    type="button"
                    disabled={activePagination.page <= 1 || fetching}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg font-semibold bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  >
                    <ChevronLeft size={14} />
                    <span>{t('devices.table.prev')}</span>
                  </button>

                  <span className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 font-semibold text-slate-700 dark:text-slate-200 tabular-nums">
                    {t('devices.table.page')} {activePagination.page} / {activePagination.totalPages}
                  </span>

                  <button
                    type="button"
                    disabled={activePagination.page >= activePagination.totalPages || fetching}
                    onClick={() =>
                      setPage((p) => Math.min(activePagination.totalPages, p + 1))
                    }
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg font-semibold bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  >
                    <span>{t('devices.table.next')}</span>
                    <ChevronRight size={14} />
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bulk Force Logout Modal (Light-Mode Native SM TEG) */}
      {bulkModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label={t('devices.revocation.bulkModalTitle')}
          onClick={(e) => {
            if (e.target === e.currentTarget && !bulkWorking) {
              setBulkModalOpen(false)
            }
          }}
        >
          <form
            onSubmit={handleBulkLogoutSubmit}
            className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden"
          >
            {/* Modal Header */}
            <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
              <div className="flex items-start gap-3 min-w-0">
                <div className="p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-800/70 shrink-0">
                  <LogOut size={18} />
                </div>
                <div className="min-w-0">
                  <h2 className="text-base font-bold text-slate-900 dark:text-white">
                    {t('devices.revocation.bulkModalTitle')}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    {t('devices.revocation.bulkModalSubtitle')}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setBulkModalOpen(false)}
                disabled={bulkWorking}
                aria-label={t('devices.inspector.close')}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:text-slate-200 dark:hover:bg-slate-800 transition-colors disabled:opacity-50 shrink-0"
              >
                <X size={18} />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 space-y-3.5">
              {/* Target Checkboxes */}
              <div className="space-y-2">
                <label className="flex items-start gap-3 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 cursor-not-allowed">
                  <input
                    type="checkbox"
                    checked={true}
                    readOnly
                    disabled
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 text-red-600 accent-red-600 shrink-0"
                  />
                  <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    {t('devices.revocation.bulkIncludeStaff')}
                  </span>
                </label>

                <label className="flex items-start gap-3 p-3 rounded-xl bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600 cursor-pointer transition-colors">
                  <input
                    type="checkbox"
                    checked={bulkOnlyUnverified}
                    onChange={(e) => setBulkOnlyUnverified(e.target.checked)}
                    disabled={bulkWorking}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 text-red-600 accent-red-600 shrink-0"
                  />
                  <span className="text-xs font-medium text-slate-800 dark:text-slate-200">
                    {t('devices.revocation.bulkOnlyUnverified')}
                  </span>
                </label>

                <label className="flex items-start gap-3 p-3 rounded-xl bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600 cursor-pointer transition-colors">
                  <input
                    type="checkbox"
                    checked={bulkIncludePrepTablets}
                    onChange={(e) => setBulkIncludePrepTablets(e.target.checked)}
                    disabled={bulkWorking}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 text-red-600 accent-red-600 shrink-0"
                  />
                  <span className="text-xs font-medium text-slate-800 dark:text-slate-200">
                    {t('devices.revocation.bulkIncludePrepTablets')}
                  </span>
                </label>

                <label className="flex items-start gap-3 p-3 rounded-xl bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600 cursor-pointer transition-colors">
                  <input
                    type="checkbox"
                    checked={bulkIncludeOrderReady}
                    onChange={(e) => setBulkIncludeOrderReady(e.target.checked)}
                    disabled={bulkWorking}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 text-red-600 accent-red-600 shrink-0"
                  />
                  <span className="text-xs font-medium text-slate-800 dark:text-slate-200">
                    {t('devices.revocation.bulkIncludeOrderReady')}
                  </span>
                </label>
              </div>

              {/* Automatically Protected Green Callout Box */}
              <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 p-3.5 space-y-1">
                <div className="flex items-center gap-2 text-xs font-bold text-emerald-800 dark:text-emerald-300">
                  <ShieldCheck size={15} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
                  <span>{t('devices.revocation.bulkProtectedTitle')}</span>
                </div>
                <p className="text-[11px] leading-relaxed text-emerald-700 dark:text-emerald-200/90 pl-5">
                  {t('devices.revocation.bulkProtectedList')}
                </p>
              </div>

              {bulkError && (
                <div className="flex items-start gap-2 p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-xs font-semibold text-red-700 dark:text-red-300">
                  <AlertTriangle size={15} className="shrink-0 mt-0.5" />
                  <span className="break-words">{bulkError}</span>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="flex items-center justify-end gap-2.5 px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/90">
              <button
                type="button"
                onClick={() => setBulkModalOpen(false)}
                disabled={bulkWorking}
                className="px-3.5 py-2 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors disabled:opacity-50"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={bulkWorking}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-red-600 hover:bg-red-700 text-white shadow-sm transition-colors disabled:opacity-60"
              >
                {bulkWorking ? (
                  <>
                    <RefreshCw size={14} className="animate-spin" />
                    <span>{t('devices.revocation.bulkWorking')}</span>
                  </>
                ) : (
                  <>
                    <LogOut size={14} />
                    <span>{t('devices.revocation.bulkConfirmBtn')}</span>
                  </>
                )}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Forensic Device Inspector Slide-Over Modal */}
      <DeviceInspectorModal
        deviceId={selectedDeviceId}
        onClose={() => setSelectedDeviceId(null)}
        onUpdated={handleDeviceUpdated}
        onDeleted={handleDeviceDeleted}
      />
    </div>
  )
}

export default function AdminDispositivosPage() {
  return (
    <ProtectedRoute allowedRoles={['admin']}>
      <DevicesRegistryContent />
    </ProtectedRoute>
  )
}
