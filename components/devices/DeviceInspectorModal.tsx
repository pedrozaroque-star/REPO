/**
 * @module components/devices/DeviceInspectorModal
 * @description Panel lateral ejecutivo (Forensic Slide-Over Inspector) para inspeccionar a detalle
 *              cualquier dispositivo registrado en el módulo Dispositivos (`/admin/dispositivos`)
 *              de Tacos Gavilan: controles administrativos (etiqueta personalizada, estado de confianza
 *              y notas), ficha técnica completa de Hardware/SO, Pantalla/Sensores y Red/Geolocalización,
 *              usuarios conocidos que han iniciado sesión en el equipo e historial cronológico de accesos.
 *
 * @businessRules
 * - Acceso exclusivo para administradores: adjunta `Authorization: Bearer <teg_token>` (vía
 *   `getValidBrowserTegToken`) y `credentials: 'include'` en GET/PATCH/DELETE `/api/admin/devices/[id]`
 *   y POST `/api/admin/devices/revoke`.
 * - 100% bilingüe (Español / Inglés) usando exclusivamente claves `devices.*` y `common.cancel` de `useLanguage()`.
 * - Confirmaciones de eliminación, cierre forzado de sesión y bloqueo integradas en la interfaz (sin `window.confirm`).
 * - Todos los nombres de sucursal se muestran limpios sin números `#` mediante `formatStoreDisplayName`.
 * - Todas las fechas y horas se renderizan estrictamente en zona horaria `America/Los_Angeles` (Pacific Time)
 *   con protección contra `NaN` o valores nulos.
 *
 * @dataFlow
 * - `app/admin/dispositivos/page.tsx` -> `<DeviceInspectorModal deviceId={...} />` ->
 *   GET/PATCH/DELETE `/api/admin/devices/[id]` + POST `/api/admin/devices/revoke` ->
 *   `public.system_devices` + `public.device_access_logs`.
 *
 * @notes
 * - Exporta también componentes visuales y formateadores puros compartidos (`DeviceCategoryIcon`,
 *   `TrustStatusBadge`, `DeviceAccessKindBadge`, `DeviceBlockedBadge`, `DeviceRevokedBadge`,
 *   `EventTypeBadge`, `formatLaDateTime`, `formatLaTimeOnly`, `formatSafeDeviceTitle`,
 *   `formatCountLabel`) para mantener coherencia visual absoluta entre el modal y la tabla principal.
 * - [2026-12-02] Agregados badges de tipo de acceso (`classifyDeviceAccessKind`), indicadores de
 *   dispositivo bloqueado / sesión revocada y barra de acciones de seguridad de sesión (Forzar Cierre
 *   de Sesión y Bloquear/Desbloquear Dispositivo con confirmación inline y motivo opcional).
 */

'use client'

import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Ban,
  Battery,
  BatteryCharging,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Cpu,
  Fingerprint,
  Globe,
  HelpCircle,
  History,
  LogIn,
  LogOut,
  MapPin,
  MessageSquare,
  Monitor,
  Navigation,
  RefreshCw,
  Save,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Smartphone,
  Store,
  Tablet,
  Trash2,
  Tv,
  Unlock,
  UserCheck,
  Users,
  X,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { getValidBrowserTegToken } from '@/lib/supabase'
import { formatStoreDisplayName } from '@/lib/store-display'
import {
  DEVICE_UID_STORAGE_KEY,
  classifyDeviceAccessKind,
  computeSessionDurationSeconds,
  formatDeviceBrandModel,
  formatDeviceDisplayTitle,
  formatSessionDuration,
  isDeviceRevocationPending,
  isNonSessionProtectedAccessKind,
  isTrackedDeviceOnline,
  type DeviceAccessEventType,
  type DeviceAccessKind,
  type DeviceAccessKindCandidate,
  type DeviceAccessLogRow,
  type DeviceAppMode,
  type DeviceCategory,
  type DeviceSurfaceType,
  type DeviceTrustStatus,
  type DeviceUserType,
  type KnownDeviceUser,
  type SystemDeviceRow,
} from '@/lib/device-telemetry'

// ---------------------------------------------------------------------------
// Shared Pure Helpers (exported for reuse by /admin/dispositivos/page.tsx)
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

export function getDeviceApiAuthHeaders(includeJson = false): Record<string, string> {
  const headers: Record<string, string> = {}
  if (includeJson) {
    headers['Content-Type'] = 'application/json'
  }
  if (typeof window !== 'undefined') {
    const valid = getValidBrowserTegToken()
    const raw = valid || window.localStorage.getItem('teg_token')
    if (raw && raw !== 'null' && raw !== 'undefined') {
      headers['Authorization'] = `Bearer ${raw}`
    }
    try {
      const devUid = window.localStorage.getItem(DEVICE_UID_STORAGE_KEY)
      if (devUid && devUid.trim()) {
        headers['x-teg-device-uid'] = devUid.trim()
      }
    } catch {
      // Ignore storage restrictions
    }
  }
  return headers
}

export function formatLaDateTime(
  iso: string | null | undefined,
  language: 'es' | 'en',
  withSeconds = false
): string {
  if (!iso) return '—'
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return '—'
  try {
    return new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'es-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      ...(withSeconds ? { second: '2-digit' } : {}),
      hour12: true,
    }).format(new Date(ts))
  } catch {
    return '—'
  }
}

export function formatLaTimeOnly(
  iso: string | null | undefined,
  language: 'es' | 'en',
  withSeconds = true
): string {
  if (!iso) return '—'
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return '—'
  try {
    return new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'es-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      minute: '2-digit',
      ...(withSeconds ? { second: '2-digit' } : {}),
      hour12: true,
    }).format(new Date(ts))
  } catch {
    return '—'
  }
}

export function formatSafeDeviceTitle(
  device: {
    custom_label?: string | null
    device_brand?: string | null
    device_model?: string | null
    os_name?: string | null
    browser_name?: string | null
  },
  unknownLabel: string
): string {
  const hasAny = Boolean(
    device.custom_label?.trim() ||
      device.device_brand?.trim() ||
      device.device_model?.trim() ||
      device.os_name?.trim() ||
      device.browser_name?.trim()
  )
  if (!hasAny) return unknownLabel
  return formatDeviceDisplayTitle(device)
}

/**
 * Formats a translated label with a numeric count whether the i18n dictionary
 * contains `{count}` interpolation or is a plain descriptive label.
 */
export function formatCountLabel(
  t: (key: string, options?: Record<string, unknown>) => string,
  key: string,
  count: number,
  options?: { prefix?: string }
): string {
  const safeCount = Number.isFinite(count) ? count : 0
  const raw = t(key, { count: safeCount, n: safeCount, value: safeCount })
  if (!/\{[a-zA-Z0-9_]+\}/.test(raw) && raw.includes(String(safeCount))) {
    return raw
  }
  const clean = raw
    .replace(/\{[a-zA-Z0-9_]+\}/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const prefix = options?.prefix ?? ''
  return `${prefix}${safeCount} ${clean}`.trim()
}

export function getCategoryLabel(
  t: (key: string) => string,
  category: DeviceCategory | string | null | undefined
): string {
  const valid: ReadonlySet<string> = new Set([
    'desktop',
    'mobile',
    'tablet',
    'tv',
    'kiosk',
    'bot',
    'unknown',
  ])
  const safe = category && valid.has(category) ? category : 'unknown'
  return t(`devices.categories.${safe}`)
}

export function getSurfaceLabel(
  t: (key: string) => string,
  surface: DeviceSurfaceType | string | null | undefined
): string {
  const valid: ReadonlySet<string> = new Set([
    'staff_panel',
    'store_tablet',
    'tv_menu',
    'order_ready_board',
    'kiosk',
    'customer_app',
    'public_web',
  ])
  const safe = surface && valid.has(surface) ? surface : 'staff_panel'
  return t(`devices.surfaces.${safe}`)
}

export function getAppModeLabel(
  t: (key: string) => string,
  mode: DeviceAppMode | string | null | undefined
): string {
  const valid: ReadonlySet<string> = new Set([
    'browser_tab',
    'pwa_standalone',
    'fullscreen_kiosk',
    'native_app',
    'webview',
  ])
  const safe = mode && valid.has(mode) ? mode : 'browser_tab'
  return t(`devices.appModes.${safe}`)
}

export function getTrustLabel(
  t: (key: string) => string,
  trust: DeviceTrustStatus | string | null | undefined
): string {
  const valid: ReadonlySet<string> = new Set(['trusted', 'unverified', 'flagged'])
  const safe = trust && valid.has(trust) ? trust : 'unverified'
  return t(`devices.trust.${safe}`)
}

export function getEventLabel(
  t: (key: string) => string,
  eventType: DeviceAccessEventType | string | null | undefined
): string {
  const valid: ReadonlySet<string> = new Set([
    'login_password',
    'login_google_sso',
    'login_employee',
    'login_mobile_otp',
    'token_refresh',
    'session_start',
    'kiosk_boot',
  ])
  const safe = eventType && valid.has(eventType) ? eventType : 'session_start'
  return t(`devices.events.${safe}`)
}

export function getUserTypeLabel(
  t: (key: string) => string,
  userType: DeviceUserType | string | null | undefined
): string {
  const valid: ReadonlySet<string> = new Set(['staff', 'employee', 'customer', 'guest'])
  const safe = userType && valid.has(userType) ? userType : 'guest'
  return t(`devices.userTypes.${safe}`)
}

export function DeviceCategoryIcon({
  category,
  size = 18,
  className = '',
}: {
  category: DeviceCategory | string | null | undefined
  size?: number
  className?: string
}) {
  switch (category) {
    case 'desktop':
      return <Monitor size={size} className={className} />
    case 'mobile':
      return <Smartphone size={size} className={className} />
    case 'tablet':
      return <Tablet size={size} className={className} />
    case 'tv':
      return <Tv size={size} className={className} />
    case 'kiosk':
      return <Store size={size} className={className} />
    case 'bot':
      return <Bot size={size} className={className} />
    default:
      return <HelpCircle size={size} className={className} />
  }
}

export function getCategoryToneClasses(category: DeviceCategory | string | null | undefined): string {
  switch (category) {
    case 'desktop':
      return 'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-200 dark:border-sky-800/60'
    case 'mobile':
      return 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border-indigo-200 dark:border-indigo-800/60'
    case 'tablet':
      return 'bg-violet-500/10 text-violet-600 dark:text-violet-400 border-violet-200 dark:border-violet-800/60'
    case 'tv':
      return 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-200 dark:border-amber-800/60'
    case 'kiosk':
      return 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800/60'
    case 'bot':
      return 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-200 dark:border-rose-800/60'
    default:
      return 'bg-slate-500/10 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700'
  }
}

export function TrustStatusBadge({
  status,
  compact = false,
}: {
  status: DeviceTrustStatus | string | null | undefined
  compact?: boolean
}) {
  const { t } = useLanguage()
  const safe: DeviceTrustStatus =
    status === 'trusted' || status === 'flagged' || status === 'unverified'
      ? status
      : 'unverified'

  const styles: Record<DeviceTrustStatus, string> = {
    trusted:
      'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/70',
    unverified:
      'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800/70',
    flagged:
      'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800/70',
  }

  const Icon =
    safe === 'trusted' ? ShieldCheck : safe === 'flagged' ? ShieldX : ShieldAlert

  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border font-semibold whitespace-nowrap ${
        compact ? 'px-2 py-0.5 text-[10px]' : 'px-2.5 py-0.5 text-[11px]'
      } ${styles[safe]}`}
    >
      <Icon size={compact ? 11 : 12} className="shrink-0" />
      <span>{getTrustLabel(t, safe)}</span>
    </span>
  )
}

export function DeviceAccessKindBadge({
  device,
  t: tProp,
  compact = false,
}: {
  device: DeviceAccessKindCandidate
  t?: (key: string) => string
  compact?: boolean
}) {
  const { t: ctxT } = useLanguage()
  const tr = tProp ?? ctxT
  const kind: DeviceAccessKind = classifyDeviceAccessKind(device)

  const styles: Record<DeviceAccessKind, string> = {
    staff_authenticated:
      'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800/70',
    customer_app_user:
      'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950/50 dark:text-violet-300 dark:border-violet-800/70',
    watchdog_agent:
      'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/70',
    tv_menu_public:
      'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/50 dark:text-indigo-300 dark:border-indigo-800/70',
    public_feedback_kiosk:
      'bg-cyan-50 text-cyan-700 border-cyan-200 dark:bg-cyan-950/50 dark:text-cyan-300 dark:border-cyan-800/70',
    delivery_pin_tablet:
      'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800/70',
    order_ready_kiosk:
      'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
    login_gate_visitor:
      'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800/80 dark:text-slate-300 dark:border-slate-700',
    guest_unknown:
      'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800/70 dark:text-slate-400 dark:border-slate-700',
  }

  const iconSize = compact ? 11 : 12
  const renderIcon = () => {
    switch (kind) {
      case 'staff_authenticated':
        return <UserCheck size={iconSize} className="shrink-0" />
      case 'customer_app_user':
        return <Smartphone size={iconSize} className="shrink-0" />
      case 'watchdog_agent':
        return <ShieldCheck size={iconSize} className="shrink-0" />
      case 'tv_menu_public':
        return <Tv size={iconSize} className="shrink-0" />
      case 'public_feedback_kiosk':
        return <MessageSquare size={iconSize} className="shrink-0" />
      case 'delivery_pin_tablet':
        return <Tablet size={iconSize} className="shrink-0" />
      case 'order_ready_kiosk':
        return <Monitor size={iconSize} className="shrink-0" />
      case 'login_gate_visitor':
        return <LogIn size={iconSize} className="shrink-0" />
      default:
        return <Globe size={iconSize} className="shrink-0" />
    }
  }

  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border font-semibold whitespace-nowrap max-w-full ${
        compact ? 'px-2 py-0.5 text-[10px]' : 'px-2.5 py-0.5 text-[11px]'
      } ${styles[kind]}`}
    >
      {renderIcon()}
      <span className="truncate">{tr(`devices.accessKinds.${kind}`)}</span>
    </span>
  )
}

export function DeviceBlockedBadge({
  t: tProp,
  compact = false,
}: {
  t?: (key: string) => string
  compact?: boolean
}) {
  const { t: ctxT } = useLanguage()
  const tr = tProp ?? ctxT
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border font-semibold whitespace-nowrap bg-red-50 text-red-700 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-800/70 ${
        compact ? 'px-2 py-0.5 text-[10px]' : 'px-2.5 py-0.5 text-[11px]'
      }`}
    >
      <Ban size={compact ? 10 : 11} className="shrink-0" />
      <span>{tr('devices.revocation.blockedBadge')}</span>
    </span>
  )
}

export function DeviceRevokedBadge({
  t: tProp,
  compact = false,
}: {
  t?: (key: string) => string
  compact?: boolean
}) {
  const { t: ctxT } = useLanguage()
  const tr = tProp ?? ctxT
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border font-semibold whitespace-nowrap bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800/70 ${
        compact ? 'px-2 py-0.5 text-[10px]' : 'px-2.5 py-0.5 text-[11px]'
      }`}
    >
      <LogOut size={compact ? 10 : 11} className="shrink-0" />
      <span>{tr('devices.revocation.revokedBadge')}</span>
    </span>
  )
}

export function EventTypeBadge({
  eventType,
}: {
  eventType: DeviceAccessEventType | string | null | undefined
}) {
  const { t } = useLanguage()
  let tone =
    'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'

  if (
    eventType === 'login_password' ||
    eventType === 'login_google_sso' ||
    eventType === 'login_employee' ||
    eventType === 'login_mobile_otp'
  ) {
    tone =
      'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/70'
  } else if (eventType === 'session_start') {
    tone =
      'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800/70'
  } else if (eventType === 'kiosk_boot') {
    tone =
      'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/50 dark:text-indigo-300 dark:border-indigo-800/70'
  } else if (eventType === 'token_refresh') {
    tone =
      'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800/80 dark:text-slate-300 dark:border-slate-700'
  }

  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 rounded-md border text-[11px] font-semibold whitespace-nowrap ${tone}`}
    >
      {getEventLabel(t, eventType)}
    </span>
  )
}

// ---------------------------------------------------------------------------
// Local Sub-Components
// ---------------------------------------------------------------------------

function SpecRow({
  label,
  value,
  mono = false,
  copyKey,
  copiedField,
  onCopy,
  copyLabel,
  copiedLabel,
  notAvailableLabel,
}: {
  label: string
  value: string | number | null | undefined
  mono?: boolean
  copyKey?: string
  copiedField?: string | null
  onCopy?: (key: string, val: string) => void
  copyLabel?: string
  copiedLabel?: string
  notAvailableLabel: string
}) {
  const hasVal = value !== null && value !== undefined && String(value).trim() !== ''
  const strVal = hasVal ? String(value) : notAvailableLabel

  return (
    <div className="flex items-start justify-between gap-3 py-1.5 border-b border-slate-100 dark:border-slate-800/80 last:border-b-0">
      <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 shrink-0">
        {label}
      </span>
      <div className="flex items-center justify-end gap-1.5 min-w-0 text-right">
        <span
          className={`text-xs break-all ${
            hasVal
              ? 'text-slate-900 dark:text-slate-100 font-medium'
              : 'text-slate-400 dark:text-slate-500 italic'
          } ${mono ? 'font-mono text-[11px]' : ''}`}
        >
          {strVal}
        </span>
        {hasVal && copyKey && onCopy && (
          <button
            type="button"
            onClick={() => onCopy(copyKey, strVal)}
            title={copiedField === copyKey ? copiedLabel : copyLabel}
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-400 hover:text-sky-600 dark:hover:text-sky-400 transition-colors shrink-0"
          >
            {copiedField === copyKey ? (
              <Check size={12} className="text-emerald-500" />
            ) : (
              <Copy size={12} />
            )}
          </button>
        )}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Main Forensic Inspector Modal
// ---------------------------------------------------------------------------

export interface DeviceInspectorModalProps {
  deviceId: string | null
  onClose: () => void
  onUpdated?: (updated: SystemDeviceRow) => void
  onDeleted?: (deletedId: string) => void
}

export default function DeviceInspectorModal({
  deviceId,
  onClose,
  onUpdated,
  onDeleted,
}: DeviceInspectorModalProps) {
  const { t, language } = useLanguage()

  const [loading, setLoading] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [device, setDevice] = useState<SystemDeviceRow | null>(null)
  const [history, setHistory] = useState<DeviceAccessLogRow[]>([])

  // Editable admin fields
  const [customLabel, setCustomLabel] = useState('')
  const [trustStatus, setTrustStatus] = useState<DeviceTrustStatus>('unverified')
  const [adminNotes, setAdminNotes] = useState('')

  // Action states
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [revokingAction, setRevokingAction] = useState<
    'device' | 'block_device' | 'unblock_device' | null
  >(null)
  const [confirmingForceLogout, setConfirmingForceLogout] = useState(false)
  const [confirmingBlock, setConfirmingBlock] = useState(false)
  const [blockReason, setBlockReason] = useState('')
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(
    null
  )
  const [copiedField, setCopiedField] = useState<string | null>(null)
  const [expandedLogIds, setExpandedLogIds] = useState<Record<number, boolean>>({})

  const isBusy = saving || deleting || revokingAction !== null

  const fetchDetail = useCallback(
    async (
      id: string,
      signal?: AbortSignal,
      opts?: { preserveFeedback?: boolean; silent?: boolean }
    ) => {
      if (!opts?.silent) {
        setLoading(true)
        setErrorMsg(null)
      }
      if (!opts?.preserveFeedback) {
        setFeedback(null)
      }
      setConfirmingDelete(false)
      setConfirmingForceLogout(false)
      setConfirmingBlock(false)

      try {
        const res = await fetch(`/api/admin/devices/${encodeURIComponent(id)}`, {
          method: 'GET',
          cache: 'no-store',
          credentials: 'include',
          headers: getDeviceApiAuthHeaders(false),
          signal,
        })
        const data = await res.json().catch(() => null)
        if (!res.ok || !data?.success || !data?.device) {
          throw new Error(data?.error || `HTTP ${res.status}`)
        }
        const loaded: SystemDeviceRow = data.device
        setDevice(loaded)
        setHistory(Array.isArray(data.history) ? data.history : [])
        if (!opts?.silent) {
          setCustomLabel(loaded.custom_label || '')
          setAdminNotes(loaded.admin_notes || '')
        }
        setTrustStatus(loaded.trust_status || 'unverified')
        if (opts?.silent) {
          onUpdated?.(loaded)
        }
      } catch (err: unknown) {
        if (isAbortError(err)) return
        if (!opts?.silent) {
          setErrorMsg(getErrorMessage(err) || t('devices.table.errorLoad'))
        }
      } finally {
        if (!signal?.aborted && !opts?.silent) {
          setLoading(false)
        }
      }
    },
    [onUpdated, t]
  )

  useEffect(() => {
    if (!deviceId) {
      setDevice(null)
      setHistory([])
      setErrorMsg(null)
      setFeedback(null)
      setConfirmingDelete(false)
      setConfirmingForceLogout(false)
      setConfirmingBlock(false)
      setBlockReason('')
      setExpandedLogIds({})
      return
    }
    const controller = new AbortController()
    fetchDetail(deviceId, controller.signal)
    return () => controller.abort()
  }, [deviceId, fetchDetail])

  // Escape key handler & body scroll lock
  useEffect(() => {
    if (!deviceId) return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isBusy) {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = prevOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [deviceId, isBusy, onClose])

  const handleCopy = useCallback((fieldKey: string, text: string) => {
    if (!text) return
    const markCopied = () => {
      setCopiedField(fieldKey)
      window.setTimeout(() => {
        setCopiedField((curr) => (curr === fieldKey ? null : curr))
      }, 2000)
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard
        .writeText(text)
        .then(markCopied)
        .catch(() => {
          try {
            const ta = document.createElement('textarea')
            ta.value = text
            ta.style.position = 'fixed'
            ta.style.opacity = '0'
            document.body.appendChild(ta)
            ta.select()
            document.execCommand('copy')
            document.body.removeChild(ta)
            markCopied()
          } catch {
            // Clipboard unavailable
          }
        })
    }
  }, [])

  const hasChanges = useMemo(() => {
    if (!device) return false
    return (
      customLabel.trim() !== (device.custom_label || '').trim() ||
      trustStatus !== (device.trust_status || 'unverified') ||
      adminNotes.trim() !== (device.admin_notes || '').trim()
    )
  }, [device, customLabel, trustStatus, adminNotes])

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!device || saving) return
    setSaving(true)
    setFeedback(null)

    try {
      const res = await fetch(`/api/admin/devices/${encodeURIComponent(device.id)}`, {
        method: 'PATCH',
        cache: 'no-store',
        credentials: 'include',
        headers: getDeviceApiAuthHeaders(true),
        body: JSON.stringify({
          custom_label: customLabel.trim() || null,
          trust_status: trustStatus,
          admin_notes: adminNotes.trim() || null,
        }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.success || !data?.device) {
        throw new Error(data?.error || t('devices.inspector.saveError'))
      }
      const updated: SystemDeviceRow = data.device
      setDevice((prev) => (prev ? { ...prev, ...updated } : updated))
      setCustomLabel(updated.custom_label || '')
      setTrustStatus(updated.trust_status || 'unverified')
      setAdminNotes(updated.admin_notes || '')
      setFeedback({ type: 'success', message: t('devices.inspector.savedSuccess') })
      onUpdated?.(device ? { ...device, ...updated } : updated)
    } catch (err: unknown) {
      setFeedback({
        type: 'error',
        message: getErrorMessage(err) || t('devices.inspector.saveError'),
      })
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!device || deleting) return
    setDeleting(true)
    setFeedback(null)

    try {
      const res = await fetch(`/api/admin/devices/${encodeURIComponent(device.id)}`, {
        method: 'DELETE',
        cache: 'no-store',
        credentials: 'include',
        headers: getDeviceApiAuthHeaders(false),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || t('devices.inspector.deleteError'))
      }
      setFeedback({ type: 'success', message: t('devices.inspector.deletedSuccess') })
      onDeleted?.(device.id)
      onClose()
    } catch (err: unknown) {
      setFeedback({
        type: 'error',
        message: getErrorMessage(err) || t('devices.inspector.deleteError'),
      })
      setConfirmingDelete(false)
    } finally {
      setDeleting(false)
    }
  }

  const handleRevocationAction = async (
    mode: 'device' | 'block_device' | 'unblock_device'
  ) => {
    if (!device || isBusy) return
    setRevokingAction(mode)
    setFeedback(null)

    try {
      const payload: Record<string, unknown> = {
        mode,
        deviceId: device.id,
      }
      if (mode === 'block_device' && blockReason.trim()) {
        payload.reason = blockReason.trim()
      }

      const res = await fetch('/api/admin/devices/revoke', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'include',
        headers: getDeviceApiAuthHeaders(true),
        body: JSON.stringify(payload),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || t('devices.revocation.actionError'))
      }

      const nowIso =
        typeof data.revokedAt === 'string' ? data.revokedAt : new Date().toISOString()
      const returnedDevice: SystemDeviceRow | null =
        data.device && typeof data.device === 'object' ? (data.device as SystemDeviceRow) : null

      const nextDevice: SystemDeviceRow = returnedDevice
        ? { ...device, ...returnedDevice }
        : {
            ...device,
            ...(mode === 'device'
              ? {
                  force_logout_after: nowIso,
                  revoked_at: nowIso,
                  revoked_by_email:
                    typeof data.revokedBy === 'string'
                      ? data.revokedBy
                      : device.revoked_by_email,
                }
              : mode === 'block_device'
                ? {
                    is_blocked: true,
                    blocked_reason: blockReason.trim() || null,
                    trust_status: 'flagged' as DeviceTrustStatus,
                    force_logout_after: nowIso,
                    revoked_at: nowIso,
                    revoked_by_email:
                      typeof data.revokedBy === 'string'
                        ? data.revokedBy
                        : device.revoked_by_email,
                  }
                : {
                    is_blocked: false,
                    blocked_reason: null,
                  }),
          }

      setDevice(nextDevice)
      setTrustStatus(nextDevice.trust_status || 'unverified')
      setConfirmingForceLogout(false)
      setConfirmingBlock(false)
      if (mode === 'block_device') {
        setBlockReason('')
      }

      const successMessage =
        mode === 'device'
          ? t('devices.revocation.forceLogoutSuccess')
          : mode === 'block_device'
            ? t('devices.revocation.blockSuccess')
            : t('devices.revocation.unblockSuccess')

      setFeedback({ type: 'success', message: successMessage })
      onUpdated?.(nextDevice)

      if (!returnedDevice) {
        fetchDetail(device.id, undefined, { preserveFeedback: true, silent: true })
      }
    } catch (err: unknown) {
      setFeedback({
        type: 'error',
        message: getErrorMessage(err) || t('devices.revocation.actionError'),
      })
    } finally {
      setRevokingAction(null)
    }
  }

  const knownUsersList = useMemo<KnownDeviceUser[]>(() => {
    if (!device) return []
    const raw = Array.isArray(device.known_users) ? device.known_users : []
    if (raw.length > 0) {
      return [...raw].sort(
        (a, b) => Date.parse(b.last_seen_at || '') - Date.parse(a.last_seen_at || '')
      )
    }
    if (device.last_user_name || device.last_user_email || device.last_user_id) {
      return [
        {
          id: device.last_user_id,
          email: device.last_user_email,
          name: device.last_user_name || device.last_user_email,
          role: device.last_user_role,
          user_type: device.last_user_type || 'guest',
          last_seen_at: device.last_seen_at,
          logins_count: device.total_logins || 0,
        },
      ]
    }
    return []
  }, [device])

  if (!deviceId) return null

  const isOnline = device
    ? typeof device.is_online === 'boolean'
      ? device.is_online
      : isTrackedDeviceOnline(device.last_seen_at)
    : false

  const displayTitle = device
    ? formatSafeDeviceTitle(device, t('devices.categories.unknown'))
    : t('devices.inspector.title')

  const notAvail = t('devices.inspector.notAvailable')
  const cleanStoreName = device
    ? formatStoreDisplayName(device.last_store_name || device.last_store_code || '')
    : ''

  const locationStr = device
    ? [device.geo_city, device.geo_region, device.geo_country].filter(Boolean).join(', ')
    : ''

  const coordsStr = (() => {
    if (!device) return null
    const rawLat: unknown = device.geo_latitude
    const rawLng: unknown = device.geo_longitude
    if (
      rawLat === null ||
      rawLat === undefined ||
      String(rawLat).trim() === '' ||
      rawLng === null ||
      rawLng === undefined ||
      String(rawLng).trim() === ''
    ) {
      return null
    }
    const lat = Number(rawLat)
    const lng = Number(rawLng)
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
    return `${lat.toFixed(4)}, ${lng.toFixed(4)}`
  })()

  const networkStr = device
    ? [
        device.network_type ? device.network_type.toUpperCase() : null,
        device.network_downlink_mbps != null ? `${device.network_downlink_mbps} Mbps` : null,
        device.network_rtt_ms != null ? `${device.network_rtt_ms} ms` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : ''

  const languageStr = device
    ? [
        device.device_language || null,
        device.app_language && device.app_language !== device.device_language
          ? `UI: ${device.app_language.toUpperCase()}`
          : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : ''

  const batteryStr =
    device && device.battery_pct !== null && device.battery_pct !== undefined
      ? `${device.battery_pct}%${
          device.battery_charging === true
            ? ` · ${t('devices.inspector.charging')}`
            : device.battery_charging === false
              ? ` · ${t('devices.inspector.discharging')}`
              : ''
        }`
      : null

  const latestReferrer =
    (device?.extra_specs &&
    typeof device.extra_specs.last_referrer === 'string' &&
    device.extra_specs.last_referrer.trim()
      ? device.extra_specs.last_referrer.trim()
      : null) ||
    (device?.extra_specs &&
    typeof device.extra_specs.referrer === 'string' &&
    device.extra_specs.referrer.trim()
      ? device.extra_specs.referrer.trim()
      : null) ||
    history.find((h) => h.referrer && h.referrer.trim())?.referrer?.trim() ||
    null

  const brandModelStr = device
    ? formatDeviceBrandModel(device.device_brand, device.device_model)
    : ''

  const osStr = device
    ? [device.os_name, device.os_version].filter(Boolean).join(' ')
    : ''

  const browserStr = device
    ? [device.browser_name, device.browser_version].filter(Boolean).join(' ')
    : ''

  const trustOptions: Array<{
    value: DeviceTrustStatus
    icon: React.ReactNode
    activeClass: string
  }> = [
    {
      value: 'trusted',
      icon: <ShieldCheck size={14} />,
      activeClass:
        'bg-emerald-600 text-white border-emerald-600 shadow-sm dark:bg-emerald-500 dark:border-emerald-500',
    },
    {
      value: 'unverified',
      icon: <ShieldAlert size={14} />,
      activeClass:
        'bg-amber-500 text-white border-amber-500 shadow-sm dark:bg-amber-500 dark:border-amber-500',
    },
    {
      value: 'flagged',
      icon: <ShieldX size={14} />,
      activeClass:
        'bg-rose-600 text-white border-rose-600 shadow-sm dark:bg-rose-500 dark:border-rose-500',
    },
  ]

  const accessKind: DeviceAccessKind = device
    ? classifyDeviceAccessKind(device)
    : 'guest_unknown'
  const isNonSessionPublicDevice = isNonSessionProtectedAccessKind(accessKind)
  const hasPendingRevocation = isDeviceRevocationPending(device)

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/60 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={t('devices.inspector.title')}
      onClick={(e) => {
        if (e.target === e.currentTarget && !isBusy) {
          onClose()
        }
      }}
    >
      <div className="relative flex flex-col w-full max-w-4xl h-full bg-slate-50 dark:bg-slate-950 border-l border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden">
        {/* Sticky Top Header */}
        <div className="shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 py-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3 min-w-0">
              <div
                className={`p-2.5 rounded-xl border shrink-0 ${getCategoryToneClasses(
                  device?.device_category
                )}`}
              >
                <DeviceCategoryIcon category={device?.device_category} size={22} />
              </div>

              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white truncate">
                    {displayTitle}
                  </h2>

                  {device && (
                    <span
                      className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${
                        isOnline
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/70'
                          : 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          isOnline ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'
                        }`}
                      />
                      {isOnline ? t('devices.table.online') : t('devices.table.offline')}
                    </span>
                  )}

                  {device && <TrustStatusBadge status={device.trust_status} />}
                  {device && <DeviceAccessKindBadge device={device} t={t} />}
                  {device?.is_blocked && <DeviceBlockedBadge t={t} />}
                  {!device?.is_blocked && hasPendingRevocation && <DeviceRevokedBadge t={t} />}
                </div>

                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 mt-1 text-xs text-slate-500 dark:text-slate-400">
                  <span className="font-medium text-slate-600 dark:text-slate-300">
                    {t('devices.inspector.title')}
                  </span>
                  {device && (
                    <>
                      <span>·</span>
                      <span>{getCategoryLabel(t, device.device_category)}</span>
                      <span>·</span>
                      <span>{getSurfaceLabel(t, device.surface_type)}</span>
                      <span>·</span>
                      <span>{getAppModeLabel(t, device.app_mode)}</span>
                    </>
                  )}
                </div>

                {device?.device_uid && (
                  <div className="flex items-center gap-1.5 mt-1.5">
                    <code className="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 truncate max-w-[260px] sm:max-w-[380px]">
                      {device.device_uid}
                    </code>
                    <button
                      type="button"
                      onClick={() => handleCopy('header_uid', device.device_uid)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors"
                    >
                      {copiedField === 'header_uid' ? (
                        <>
                          <Check size={11} className="text-emerald-500" />
                          <span>{t('devices.inspector.copied')}</span>
                        </>
                      ) : (
                        <>
                          <Copy size={11} />
                          <span>{t('devices.inspector.copy')}</span>
                        </>
                      )}
                    </button>
                  </div>
                )}
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {deviceId && (
                <button
                  type="button"
                  onClick={() => fetchDetail(deviceId)}
                  disabled={loading}
                  title={t('devices.refresh')}
                  className="p-2 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-white dark:hover:bg-slate-800 transition-colors disabled:opacity-50"
                >
                  <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                disabled={isBusy}
                aria-label={t('devices.inspector.close')}
                title={t('devices.inspector.close')}
                className="p-2 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-white dark:hover:bg-slate-800 transition-colors disabled:opacity-50"
              >
                <X size={18} />
              </button>
            </div>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 space-y-5">
          {loading && !device ? (
            <div className="flex flex-col items-center justify-center py-20 text-slate-500 dark:text-slate-400 gap-3">
              <RefreshCw size={28} className="animate-spin text-sky-600 dark:text-sky-400" />
              <p className="text-sm font-medium">{t('devices.table.loading')}</p>
            </div>
          ) : errorMsg && !device ? (
            <div className="bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 rounded-xl p-5 space-y-3">
              <div className="flex items-start gap-3 text-rose-700 dark:text-rose-300">
                <AlertTriangle size={20} className="shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-semibold">{t('devices.table.errorLoad')}</p>
                  <p className="text-xs font-mono mt-1 opacity-90 break-words">{errorMsg}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => deviceId && fetchDetail(deviceId)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white transition-colors"
              >
                <RefreshCw size={13} />
                <span>{t('devices.table.retry')}</span>
              </button>
            </div>
          ) : device ? (
            <>
              {/* Feedback Banner */}
              {feedback && (
                <div
                  className={`flex items-center gap-2.5 px-4 py-3 rounded-xl border text-xs font-semibold ${
                    feedback.type === 'success'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-300'
                      : 'bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/40 dark:border-rose-800 dark:text-rose-300'
                  }`}
                >
                  {feedback.type === 'success' ? (
                    <CheckCircle2 size={15} className="shrink-0" />
                  ) : (
                    <AlertTriangle size={15} className="shrink-0" />
                  )}
                  <span>{feedback.message}</span>
                </div>
              )}

              {/* Quick Activity Summary Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3">
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    {t('devices.table.lastSeen')}
                  </div>
                  <div className="text-xs font-bold text-slate-900 dark:text-white mt-1">
                    {formatLaDateTime(device.last_seen_at, language, true)}
                  </div>
                </div>
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3">
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    {t('devices.table.firstSeen')}
                  </div>
                  <div className="text-xs font-bold text-slate-900 dark:text-white mt-1">
                    {formatLaDateTime(device.first_seen_at, language, false)}
                  </div>
                </div>
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3">
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    {t('devices.table.lastLogin')}
                  </div>
                  <div className="text-xs font-bold text-slate-900 dark:text-white mt-1">
                    {device.last_login_at
                      ? formatLaDateTime(device.last_login_at, language, false)
                      : notAvail}
                  </div>
                </div>
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3">
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    {t('devices.table.activity')}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 mt-1">
                    <span className="inline-flex items-center px-2 py-0.5 rounded bg-sky-50 dark:bg-sky-950/50 text-sky-700 dark:text-sky-300 text-[11px] font-bold">
                      {formatCountLabel(t, 'devices.table.sessionsCount', device.total_sessions || 0)}
                    </span>
                    <span className="inline-flex items-center px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 text-[11px] font-bold">
                      {formatCountLabel(t, 'devices.table.loginsCount', device.total_logins || 0)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Admin Controls Card */}
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 sm:p-5 shadow-sm space-y-4">
              <form onSubmit={handleSave} className="space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Shield size={16} className="text-sky-600 dark:text-sky-400" />
                    <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                      {t('devices.inspector.sectionAdmin')}
                    </h3>
                  </div>
                  {cleanStoreName && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[11px] font-semibold">
                      <Store size={11} />
                      <span>{cleanStoreName}</span>
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label
                      htmlFor="device-custom-label"
                      className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5"
                    >
                      {t('devices.inspector.customLabel')}
                    </label>
                    <input
                      id="device-custom-label"
                      type="text"
                      maxLength={80}
                      value={customLabel}
                      onChange={(e) => setCustomLabel(e.target.value)}
                      placeholder={t('devices.inspector.customLabelPlaceholder')}
                      className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-500/40 focus:border-sky-500"
                    />
                  </div>

                  <div>
                    <span className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                      {t('devices.inspector.trustStatus')}
                    </span>
                    <div className="grid grid-cols-3 gap-1.5">
                      {trustOptions.map((opt) => {
                        const active = trustStatus === opt.value
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setTrustStatus(opt.value)}
                            className={`inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg border text-xs font-semibold transition-all ${
                              active
                                ? opt.activeClass
                                : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                            }`}
                          >
                            {opt.icon}
                            <span className="truncate">{getTrustLabel(t, opt.value)}</span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="device-admin-notes"
                    className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    {t('devices.inspector.adminNotes')}
                  </label>
                  <textarea
                    id="device-admin-notes"
                    rows={2}
                    maxLength={500}
                    value={adminNotes}
                    onChange={(e) => setAdminNotes(e.target.value)}
                    placeholder={t('devices.inspector.adminNotesPlaceholder')}
                    className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-500/40 focus:border-sky-500 resize-y"
                  />
                </div>

                {/* Action Footer + Inline Delete Confirmation */}
                {confirmingDelete ? (
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/80">
                    <div className="flex items-start gap-2 text-xs font-medium text-rose-800 dark:text-rose-200">
                      <AlertTriangle size={15} className="shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
                      <span>{t('devices.inspector.deleteConfirm')}</span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0 self-end sm:self-auto">
                      <button
                        type="button"
                        onClick={() => setConfirmingDelete(false)}
                        disabled={deleting}
                        className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        onClick={handleDelete}
                        disabled={deleting}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 hover:bg-rose-700 text-white transition-colors disabled:opacity-50"
                      >
                        {deleting ? (
                          <RefreshCw size={13} className="animate-spin" />
                        ) : (
                          <Trash2 size={13} />
                        )}
                        <span>{t('devices.inspector.deleteDevice')}</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmingDelete(true)
                        setConfirmingForceLogout(false)
                        setConfirmingBlock(false)
                      }}
                      disabled={isBusy}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/30 hover:bg-rose-100 dark:hover:bg-rose-950/60 border border-rose-200 dark:border-rose-900/60 transition-colors disabled:opacity-50"
                    >
                      <Trash2 size={14} />
                      <span>{t('devices.inspector.deleteDevice')}</span>
                    </button>

                    <button
                      type="submit"
                      disabled={isBusy || !hasChanges}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-sky-600 hover:bg-sky-700 text-white shadow-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {saving ? (
                        <>
                          <RefreshCw size={14} className="animate-spin" />
                          <span>{t('devices.inspector.saving')}</span>
                        </>
                      ) : (
                        <>
                          <Save size={14} />
                          <span>{t('devices.inspector.saveChanges')}</span>
                        </>
                      )}
                    </button>
                  </div>
                )}
              </form>

              {/* Session Security Actions Bar */}
              <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
                {/* Revocation & Block Audit Details */}
                {(device.is_blocked ||
                  device.force_logout_after ||
                  device.revoked_at ||
                  device.revoked_by_email ||
                  device.blocked_reason) && (
                  <div
                    className={`rounded-xl border px-3.5 py-2.5 text-[11px] space-y-1 ${
                      device.is_blocked
                        ? 'bg-red-50/70 dark:bg-red-950/30 border-red-200 dark:border-red-900/70 text-red-900 dark:text-red-200'
                        : hasPendingRevocation
                          ? 'bg-amber-50/60 dark:bg-amber-950/20 border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200'
                          : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                      {(device.revoked_at || device.force_logout_after) && (
                        <span>
                          <strong className="font-semibold">
                            {!device.is_blocked && !hasPendingRevocation && device.force_logout_after
                              ? t('devices.revocation.revokedResolvedHint')
                              : t('devices.revocation.lastRevokedAt')}
                            :
                          </strong>{' '}
                          {formatLaDateTime(
                            device.revoked_at || device.force_logout_after,
                            language,
                            true
                          )}
                        </span>
                      )}
                      {device.revoked_by_email && (
                        <span>
                          <strong className="font-semibold">
                            {t('devices.revocation.revokedBy')}:
                          </strong>{' '}
                          {device.revoked_by_email}
                        </span>
                      )}
                    </div>
                    {device.blocked_reason && (
                      <div>
                        <strong className="font-semibold">
                          {t('devices.revocation.blockedReasonLabel')}:
                        </strong>{' '}
                        {device.blocked_reason}
                      </div>
                    )}
                  </div>
                )}

                {/* Inline Confirm: Force Logout */}
                {confirmingForceLogout ? (
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/80">
                    <div className="flex items-start gap-2 text-xs font-medium text-amber-900 dark:text-amber-200">
                      <AlertTriangle
                        size={15}
                        className="shrink-0 mt-0.5 text-amber-600 dark:text-amber-400"
                      />
                      <span>{t('devices.revocation.forceLogoutConfirm')}</span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0 self-end sm:self-auto">
                      <button
                        type="button"
                        onClick={() => setConfirmingForceLogout(false)}
                        disabled={revokingAction !== null}
                        className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRevocationAction('device')}
                        disabled={revokingAction !== null}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-600 hover:bg-amber-700 text-white transition-colors disabled:opacity-50"
                      >
                        {revokingAction === 'device' ? (
                          <RefreshCw size={13} className="animate-spin" />
                        ) : (
                          <LogOut size={13} />
                        )}
                        <span>{t('devices.revocation.forceLogoutBtn')}</span>
                      </button>
                    </div>
                  </div>
                ) : confirmingBlock ? (
                  <div className="p-3 rounded-xl bg-red-50/80 dark:bg-red-950/40 border border-red-200 dark:border-red-800/80 space-y-2.5">
                    <input
                      type="text"
                      maxLength={240}
                      value={blockReason}
                      onChange={(e) => setBlockReason(e.target.value)}
                      placeholder={t('devices.revocation.blockReasonPlaceholder')}
                      className="w-full px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-500/30 focus:border-red-500"
                    />
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmingBlock(false)
                          setBlockReason('')
                        }}
                        disabled={revokingAction !== null}
                        className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRevocationAction('block_device')}
                        disabled={revokingAction !== null}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-600 hover:bg-red-700 text-white transition-colors disabled:opacity-50"
                      >
                        {revokingAction === 'block_device' ? (
                          <RefreshCw size={13} className="animate-spin" />
                        ) : (
                          <Ban size={13} />
                        )}
                        <span>{t('devices.revocation.blockConfirmBtn')}</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    {isNonSessionPublicDevice && !device.is_blocked ? (
                      <div className="flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-medium bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70">
                        <ShieldCheck size={14} className="shrink-0" />
                        <span>{t('devices.revocation.protectedSurfaceNotice')}</span>
                      </div>
                    ) : (
                      <>
                        {!isNonSessionPublicDevice && (
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmingForceLogout(true)
                              setConfirmingBlock(false)
                              setConfirmingDelete(false)
                            }}
                            disabled={isBusy}
                            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-white hover:bg-amber-50 dark:bg-slate-900 dark:hover:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800 transition-colors disabled:opacity-50"
                          >
                            <LogOut size={14} />
                            <span>{t('devices.revocation.forceLogoutBtn')}</span>
                          </button>
                        )}

                        {device.is_blocked ? (
                          <button
                            type="button"
                            onClick={() => handleRevocationAction('unblock_device')}
                            disabled={isBusy}
                            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:hover:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800 transition-colors disabled:opacity-50"
                          >
                            {revokingAction === 'unblock_device' ? (
                              <RefreshCw size={14} className="animate-spin" />
                            ) : (
                              <Unlock size={14} />
                            )}
                            <span>{t('devices.revocation.unblockBtn')}</span>
                          </button>
                        ) : (
                          !isNonSessionPublicDevice && (
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmingBlock(true)
                                setConfirmingForceLogout(false)
                                setConfirmingDelete(false)
                              }}
                              disabled={isBusy}
                              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-white hover:bg-red-50 dark:bg-slate-900 dark:hover:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-300 dark:border-red-800 transition-colors disabled:opacity-50"
                            >
                              <Ban size={14} />
                              <span>{t('devices.revocation.blockBtn')}</span>
                            </button>
                          )
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
              </div>

              {/* 3 Structured Spec Cards */}
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                {/* Card 1: Hardware & OS */}
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm flex flex-col">
                  <div className="flex items-center gap-2 pb-2.5 mb-1 border-b border-slate-100 dark:border-slate-800">
                    <Cpu size={15} className="text-sky-600 dark:text-sky-400 shrink-0" />
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                      {t('devices.inspector.sectionHardware')}
                    </h4>
                  </div>
                  <div className="flex-1">
                    <SpecRow
                      label={t('devices.inspector.brandModel')}
                      value={brandModelStr || null}
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.os')}
                      value={osStr || null}
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.browser')}
                      value={browserStr || null}
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.cpuArch')}
                      value={device.cpu_architecture}
                      mono
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.cpuCores')}
                      value={device.cpu_cores != null ? String(device.cpu_cores) : null}
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.memoryRam')}
                      value={
                        device.device_memory_gb != null ? `${device.device_memory_gb} GB` : null
                      }
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.gpu')}
                      value={device.gpu_renderer}
                      mono
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.deviceUid')}
                      value={device.device_uid}
                      mono
                      copyKey="spec_uid"
                      copiedField={copiedField}
                      onCopy={handleCopy}
                      copyLabel={t('devices.inspector.copy')}
                      copiedLabel={t('devices.inspector.copied')}
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.fingerprint')}
                      value={device.fingerprint_hash}
                      mono
                      copyKey="spec_fp"
                      copiedField={copiedField}
                      onCopy={handleCopy}
                      copyLabel={t('devices.inspector.copy')}
                      copiedLabel={t('devices.inspector.copied')}
                      notAvailableLabel={notAvail}
                    />
                  </div>
                </div>

                {/* Card 2: Screen & Sensors */}
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm flex flex-col">
                  <div className="flex items-center gap-2 pb-2.5 mb-1 border-b border-slate-100 dark:border-slate-800">
                    <Monitor size={15} className="text-indigo-600 dark:text-indigo-400 shrink-0" />
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                      {t('devices.inspector.sectionDisplay')}
                    </h4>
                  </div>
                  <div className="flex-1">
                    <SpecRow
                      label={t('devices.inspector.screenRes')}
                      value={device.screen_resolution}
                      mono
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.viewport')}
                      value={device.viewport_size}
                      mono
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.pixelRatio')}
                      value={device.pixel_ratio != null ? `${device.pixel_ratio}x` : null}
                      mono
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.orientation')}
                      value={device.orientation}
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.colorDepth')}
                      value={device.color_depth != null ? `${device.color_depth}-bit` : null}
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.colorScheme')}
                      value={device.color_scheme}
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.touchPoints')}
                      value={
                        device.max_touch_points != null ? String(device.max_touch_points) : null
                      }
                      notAvailableLabel={notAvail}
                    />
                    <div className="flex items-start justify-between gap-3 py-1.5">
                      <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 shrink-0">
                        {t('devices.inspector.battery')}
                      </span>
                      <div className="flex items-center gap-1.5 text-xs font-medium text-right">
                        {batteryStr ? (
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold ${
                              device.battery_charging
                                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                                : (device.battery_pct ?? 100) <= 20
                                  ? 'bg-rose-50 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300'
                                  : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200'
                            }`}
                          >
                            {device.battery_charging ? (
                              <BatteryCharging size={12} />
                            ) : (
                              <Battery size={12} />
                            )}
                            <span>{batteryStr}</span>
                          </span>
                        ) : (
                          <span className="text-slate-400 dark:text-slate-500 italic">
                            {notAvail}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Card 3: Network & Geo */}
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm flex flex-col">
                  <div className="flex items-center gap-2 pb-2.5 mb-1 border-b border-slate-100 dark:border-slate-800">
                    <Globe size={15} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                      {t('devices.inspector.sectionNetwork')}
                    </h4>
                  </div>
                  <div className="flex-1">
                    <SpecRow
                      label={t('devices.inspector.ipAddress')}
                      value={device.last_ip}
                      mono
                      copyKey="spec_ip"
                      copiedField={copiedField}
                      onCopy={handleCopy}
                      copyLabel={t('devices.inspector.copy')}
                      copiedLabel={t('devices.inspector.copied')}
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.location')}
                      value={locationStr || null}
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.coordinates')}
                      value={coordsStr}
                      mono
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.timezone')}
                      value={device.timezone}
                      mono
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.language')}
                      value={languageStr || null}
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.network')}
                      value={networkStr || null}
                      notAvailableLabel={notAvail}
                    />
                    <SpecRow
                      label={t('devices.inspector.referrer')}
                      value={latestReferrer}
                      mono
                      notAvailableLabel={notAvail}
                    />
                  </div>
                </div>
              </div>

              {/* Full User-Agent Box */}
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm">
                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="flex items-center gap-2">
                    <Fingerprint size={14} className="text-slate-500 dark:text-slate-400" />
                    <span className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                      {t('devices.inspector.userAgent')}
                    </span>
                  </div>
                  {device.user_agent && (
                    <button
                      type="button"
                      onClick={() => handleCopy('spec_ua', device.user_agent || '')}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors"
                    >
                      {copiedField === 'spec_ua' ? (
                        <>
                          <Check size={12} className="text-emerald-500" />
                          <span>{t('devices.inspector.copied')}</span>
                        </>
                      ) : (
                        <>
                          <Copy size={12} />
                          <span>{t('devices.inspector.copy')}</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
                <pre className="text-[11px] font-mono text-slate-700 dark:text-slate-300 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg p-3 whitespace-pre-wrap break-all">
                  {device.user_agent || notAvail}
                </pre>
              </div>

              {/* Known Users Strip */}
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 sm:p-5 shadow-sm space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Users size={16} className="text-indigo-600 dark:text-indigo-400" />
                    <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                      {t('devices.inspector.sectionUsers')}
                    </h3>
                  </div>
                  <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300">
                    {knownUsersList.length}
                  </span>
                </div>

                {knownUsersList.length === 0 ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <DeviceAccessKindBadge device={device} t={t} />
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {knownUsersList.map((u, idx) => (
                      <div
                        key={`${u.email || u.id || 'u'}-${idx}`}
                        className="flex items-start justify-between gap-3 p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
                              {u.name || u.email || t('devices.table.noUser')}
                            </span>
                            {u.role && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-sky-100 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300">
                                {u.role}
                              </span>
                            )}
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-200/80 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                              {getUserTypeLabel(t, u.user_type)}
                            </span>
                          </div>
                          {u.email && (
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                              {u.email}
                            </div>
                          )}
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 flex items-center gap-1">
                            <Clock size={11} className="shrink-0" />
                            <span>
                              {t('devices.table.lastSeen')}:{' '}
                              {formatLaDateTime(u.last_seen_at, language, false)}
                            </span>
                          </div>
                        </div>

                        <span className="shrink-0 px-2 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60 text-emerald-700 dark:text-emerald-300 text-[11px] font-bold whitespace-nowrap">
                          {formatCountLabel(t, 'devices.table.loginsCount', u.logins_count || 0)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Complete Chronological Access History */}
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 sm:p-5 shadow-sm space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <History size={16} className="text-sky-600 dark:text-sky-400" />
                    <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                      {t('devices.inspector.sectionHistory')}
                    </h3>
                  </div>
                  <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-sky-50 text-sky-700 dark:bg-sky-950/50 dark:text-sky-300">
                    {history.length}
                  </span>
                </div>

                {history.length === 0 ? (
                  <div className="text-center py-8 text-xs text-slate-500 dark:text-slate-400">
                    {t('devices.inspector.noHistory')}
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {history.map((log) => {
                      const durationSec = computeSessionDurationSeconds(
                        log.connected_at,
                        log.last_active_at
                      )
                      const logStore = formatStoreDisplayName(
                        log.store_name || log.store_code || ''
                      )
                      const logGeo = [log.geo_city, log.geo_region].filter(Boolean).join(', ')
                      const recentPaths = Array.isArray(log.recent_paths)
                        ? log.recent_paths.filter(Boolean)
                        : []
                      const isExpanded = Boolean(expandedLogIds[log.id])
                      const visiblePaths = isExpanded ? recentPaths : recentPaths.slice(0, 4)

                      return (
                        <div
                          key={log.id}
                          className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-xs font-bold text-slate-900 dark:text-white">
                                {formatLaDateTime(log.connected_at, language, true)}
                              </span>
                              <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-slate-200/70 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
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
                              <EventTypeBadge eventType={log.event_type} />
                            </div>

                            <div className="flex items-center gap-2 text-[11px]">
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 font-semibold text-slate-700 dark:text-slate-300">
                                <Clock size={11} />
                                <span>{formatSessionDuration(durationSec)}</span>
                              </span>
                              <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 font-semibold text-slate-600 dark:text-slate-300">
                                {formatCountLabel(
                                  t,
                                  'devices.table.pagesCount',
                                  log.pages_visited || 0
                                )}
                              </span>
                            </div>
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
                            {/* User */}
                            <div className="min-w-0">
                              <span className="font-semibold text-slate-800 dark:text-slate-200 truncate block">
                                {log.user_name || log.user_email || t('devices.table.noUser')}
                              </span>
                              {(log.user_email || log.user_role) && (
                                <span className="text-[11px] text-slate-500 dark:text-slate-400 truncate block">
                                  {[log.user_role, log.user_email].filter(Boolean).join(' · ')}
                                </span>
                              )}
                            </div>

                            {/* Store & Surface */}
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-slate-700 dark:text-slate-300 truncate">
                                  {logStore || t('devices.filters.storeUnassigned')}
                                </span>
                                {log.surface_type && (
                                  <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-200/70 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                    {getSurfaceLabel(t, log.surface_type)}
                                  </span>
                                )}
                              </div>
                            </div>

                            {/* IP & Geo */}
                            <div className="min-w-0 sm:text-right">
                              <div className="font-mono text-[11px] text-slate-700 dark:text-slate-300 truncate">
                                {log.ip_address || notAvail}
                              </div>
                              {logGeo && (
                                <div className="text-[11px] text-slate-500 dark:text-slate-400 inline-flex items-center gap-1">
                                  <MapPin size={10} />
                                  <span>{logGeo}</span>
                                </div>
                              )}
                            </div>
                          </div>

                          {/* Entry -> Last Path */}
                          {(log.entry_path || log.last_path) && (
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] pt-1 border-t border-slate-200/70 dark:border-slate-800/80">
                              <Navigation size={11} className="text-sky-500 shrink-0" />
                              <span className="text-slate-500 dark:text-slate-400">
                                {t('devices.inspector.entryPath')}:
                              </span>
                              <code className="px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 font-mono">
                                {log.entry_path || '/'}
                              </code>
                              {log.last_path && log.last_path !== log.entry_path && (
                                <>
                                  <span className="text-slate-400">→</span>
                                  <span className="text-slate-500 dark:text-slate-400">
                                    {t('devices.inspector.lastPath')}:
                                  </span>
                                  <code className="px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-sky-700 dark:text-sky-300 font-mono">
                                    {log.last_path}
                                  </code>
                                </>
                              )}
                            </div>
                          )}

                          {/* Recent Visited Routes */}
                          {recentPaths.length > 0 && (
                            <div className="pt-1 space-y-1.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                                  {t('devices.inspector.visitedRoutes')} ({recentPaths.length})
                                </span>
                                {recentPaths.length > 4 && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedLogIds((prev) => ({
                                        ...prev,
                                        [log.id]: !prev[log.id],
                                      }))
                                    }
                                    className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-sky-600 dark:text-sky-400 hover:underline"
                                  >
                                    {isExpanded ? (
                                      <ChevronUp size={12} />
                                    ) : (
                                      <ChevronDown size={12} />
                                    )}
                                    <span>
                                      {isExpanded
                                        ? `-${recentPaths.length - 4}`
                                        : `+${recentPaths.length - 4}`}
                                    </span>
                                  </button>
                                )}
                              </div>
                              <div className="flex flex-wrap gap-1">
                                {visiblePaths.map((p, idx) => (
                                  <span
                                    key={`${log.id}-path-${idx}`}
                                    className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300"
                                  >
                                    {p}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  )
}
