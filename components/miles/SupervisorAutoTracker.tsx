/**
 * @module components/miles/SupervisorAutoTracker
 * @description Hook y widget de detección pasiva por GPS para supervisores de campo en Tacos Gavilan.
 * @businessRules
 * - Se activa ESTRICTAMENTE para los roles `'supervisor'` y `'regional_manager'` — JAMÁS para `'admin'` ni `'manager'`.
 * - Usa cooldown (`90s`) y lock en vuelo (`15s`) compartidos en `localStorage` para impedir envíos
 *   duplicados simultáneos entre múltiples pestañas abiertas.
 * - Respeta `document.visibilityState === 'visible'` y horario muerto (`04:15–06:59 AM America/Los_Angeles`)
 *   con `AbortController` en desmontaje/solapamiento (`server-db-protection.md` Sección 7).
 * - Protección anti-bounce-back GPS: ignora pings pasivos de regreso a `teg_quickdrive_origin` dentro de los
 *   20 minutos posteriores a `teg_quickdrive_departure_ts` (evita viajes fantasma al salir del estacionamiento).
 * - Cooldown de descarte por ruta (`30 min` en `sessionStorage`): al pulsar "Descartar" no reaparece el mismo popup.
 * - Escucha `storage` y `teg:active-store-updated` para descartar tarjetas obsoletas si otro módulo/pestaña ya guardó el tramo.
 * - Posicionamiento sin solapamientos con `BottomTabBar` (`env(safe-area-inset-bottom)`) ni `SupportChatWidget`.
 * - Para las 15 sucursales operativas (excluyendo Bodega Central `id=99`), ofrece `Iniciar inspección` -> confirma
 *   primero el viaje pendiente y navega a `/inspecciones/nueva?storeId=<id>`.
 * @dataFlow
 * - `navigator.geolocation` -> `findClosestStore` -> `POST /api/miles/checkin` (Bearer + cookie + AbortController + 15s)
 *   -> tarjeta interactiva SM TEG + navegación segura a `/inspecciones/nueva?storeId=<id>`.
 * @notes
 * - [2026-12-04] Fix crítico confirmación de llegada: `persistPendingTrip()` exige estrictamente
 *   `data.trip_created || data.already_logged` (jamás `data.success` genérico) para evitar toasts verdes falsos
 *   sin viaje guardado; además `performLocationCheck()` ignora `bounce_back_ignored` sin revertir `teg_supervisor_active_store`.
 * - [2026-12-03] Mobile UX: elevado despeje móvil/tablet a `bottom-[calc(116px+env(safe-area-inset-bottom))]` sobre
 *   `BottomTabBar` OS Glass (104px) con `sm:left-4 sm:right-20 sm:max-w-sm` libre de `SupportChatWidget`,
 *   `max-h-[calc(100dvh-220px)] overflow-y-auto` en tarjeta de llegada, eliminación de `✓ ` duplicado y etiqueta compacta `Bodega Central (Vernon)`.
 * - [2026-12-03] Añadido `regional_manager`, posición segura sin choque con `BottomTabBar`/`SupportChatWidget`,
 *   cooldown de descarte 30 min, guarda anti-bounce-back 20 min, horario muerto PT, `AbortController`, sync cross-tab e i18n 100%.
 */

'use client'

import React, { useState, useEffect, useCallback, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { motion, AnimatePresence } from 'framer-motion'
import { AlertTriangle, Car, CheckCircle2, ClipboardCheck, X } from 'lucide-react'
import { useAuth } from '@/components/ProtectedRoute'
import { useLanguage } from '@/lib/i18n'
import {
  CANONICAL_STORE_COORDINATES,
  findClosestStore,
  normalizeStoreName,
} from '@/lib/store-coordinates'
import { formatStoreDisplayName } from '@/lib/store-display'
import { getCaliforniaBusinessDate } from '@/lib/business-date'

const LAST_CHECKIN_AT_KEY = 'teg_miles_last_checkin_at'
const CHECKIN_LOCK_UNTIL_KEY = 'teg_miles_checkin_lock_until'
const DISMISSED_ROUTES_SESSION_KEY = 'teg_miles_dismissed_routes_v1'
const CHECKIN_COOLDOWN_MS = 90 * 1000
const CHECKIN_LOCK_TTL_MS = 15 * 1000
const DISMISS_COOLDOWN_MS = 30 * 60 * 1000
const QUICKDRIVE_BOUNCE_GUARD_MS = 20 * 60 * 1000

const ALLOWED_TRACKER_ROLES = new Set(['supervisor', 'regional_manager'])

function formatMilesLocationDisplay(name: string): string {
  const trimmed = (name || '').trim()
  if (!trimmed) return ''
  const lower = trimmed.toLowerCase()
  if (lower.includes('bodega central') || lower.includes('5182 malabar') || (lower.includes('bodega') && lower.includes('vernon'))) {
    return 'Bodega Central (Vernon)'
  }
  return formatStoreDisplayName(trimmed) || trimmed
}

interface DetectedArrival {
  origin_name: string
  destination_name: string
  destination_store_id: number | null
  distance_miles: number
  total_reimbursement: number
  start_time?: string
}

function buildAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (typeof window !== 'undefined') {
    const token = window.localStorage.getItem('teg_token')
    if (token && token !== 'null' && token !== 'undefined') {
      headers['Authorization'] = `Bearer ${token}`
    }
  }
  return headers
}

/**
 * Resuelve el ID numérico de sucursal únicamente para las 15 tiendas operativas de Tacos Gavilan,
 * excluyendo Bodega Central (`id=99`, `isWarehouse`).
 */
function resolveInspectableStoreId(storeName?: string | null): number | null {
  if (!storeName) return null
  const normalized = normalizeStoreName(storeName)
  const loc = CANONICAL_STORE_COORDINATES[normalized]
  if (!loc || loc.isWarehouse) return null
  if (typeof loc.id === 'number' && loc.id > 0 && loc.id !== 99) {
    return loc.id
  }
  return null
}

/**
 * Verifica si la hora actual en California (`America/Los_Angeles`) está en la ventana de horas muertas
 * `04:15–06:59 AM PT` (para reducir actividad de fondo por `server-db-protection.md` Sección 7).
 */
function isCaliforniaDeadHours(): boolean {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date())
    const hRaw = Number(parts.find((p) => p.type === 'hour')?.value ?? NaN)
    const mRaw = Number(parts.find((p) => p.type === 'minute')?.value ?? NaN)
    if (!Number.isFinite(hRaw) || !Number.isFinite(mRaw)) return false
    const h24 = hRaw === 24 ? 0 : hRaw
    const totalMinutes = h24 * 60 + mRaw
    return totalMinutes >= 255 && totalMinutes <= 419 // 04:15 - 06:59 AM PT
  } catch {
    return false
  }
}

function makeRouteDismissKey(origin: string, dest: string): string {
  return `${normalizeStoreName(origin).toLowerCase()}|||${normalizeStoreName(dest).toLowerCase()}`
}

function isRouteDismissedRecently(origin: string, dest: string): boolean {
  if (typeof window === 'undefined') return false
  try {
    const raw = window.sessionStorage.getItem(DISMISSED_ROUTES_SESSION_KEY)
    if (!raw) return false
    const map = JSON.parse(raw) as Record<string, number>
    const key = makeRouteDismissKey(origin, dest)
    const exp = Number(map?.[key] || 0)
    return Number.isFinite(exp) && Date.now() < exp
  } catch {
    return false
  }
}

function recordRouteDismissCooldown(origin: string, dest: string): void {
  if (typeof window === 'undefined') return
  try {
    const raw = window.sessionStorage.getItem(DISMISSED_ROUTES_SESSION_KEY)
    const map: Record<string, number> = raw ? JSON.parse(raw) : {}
    const now = Date.now()
    // Prune expired entries
    for (const k of Object.keys(map)) {
      if (!Number.isFinite(map[k]) || map[k] <= now) delete map[k]
    }
    map[makeRouteDismissKey(origin, dest)] = now + DISMISS_COOLDOWN_MS
    window.sessionStorage.setItem(DISMISSED_ROUTES_SESSION_KEY, JSON.stringify(map))
  } catch {
    // ignore storage errors
  }
}

function isQuickDriveBounceBack(currentStore: string): boolean {
  if (typeof window === 'undefined') return false
  try {
    const depTs = Number(window.localStorage.getItem('teg_quickdrive_departure_ts') || 0)
    const depOrigin = window.localStorage.getItem('teg_quickdrive_origin') || ''
    if (!Number.isFinite(depTs) || depTs <= 0 || !depOrigin) return false
    if (Date.now() - depTs > QUICKDRIVE_BOUNCE_GUARD_MS) return false
    return normalizeStoreName(depOrigin).toLowerCase() === normalizeStoreName(currentStore).toLowerCase()
  } catch {
    return false
  }
}

function tryAcquireCrossTabCheckinSlot(): boolean {
  if (typeof window === 'undefined') return false
  try {
    const now = Date.now()
    const lockUntil = Number(localStorage.getItem(CHECKIN_LOCK_UNTIL_KEY) || 0)
    if (Number.isFinite(lockUntil) && now < lockUntil) {
      return false
    }
    const lastAt = Number(localStorage.getItem(LAST_CHECKIN_AT_KEY) || 0)
    if (Number.isFinite(lastAt) && now - lastAt < CHECKIN_COOLDOWN_MS) {
      return false
    }
    localStorage.setItem(CHECKIN_LOCK_UNTIL_KEY, String(now + CHECKIN_LOCK_TTL_MS))
    localStorage.setItem(LAST_CHECKIN_AT_KEY, String(now))
    return true
  } catch {
    return false
  }
}

function releaseCrossTabCheckinLock(): void {
  if (typeof window === 'undefined') return
  try {
    localStorage.removeItem(CHECKIN_LOCK_UNTIL_KEY)
  } catch {
    // ignore storage errors
  }
}

export default function SupervisorAutoTracker() {
  const router = useRouter()
  const { user } = useAuth()
  const { t } = useLanguage()

  const [detectedArrival, setDetectedArrival] = useState<DetectedArrival | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [isStartingInspection, setIsStartingInspection] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [justSaved, setJustSaved] = useState<string | null>(null)
  const [autoLogEnabled, setAutoLogEnabled] = useState(false)

  const checkinAbortRef = useRef<AbortController | null>(null)
  const confirmAbortRef = useRef<AbortController | null>(null)
  const savedToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const isMountedRef = useRef(true)

  // Regla estricta: ÚNICAMENTE 'supervisor' y 'regional_manager' (NUNCA 'admin' ni 'manager')
  const normalizedRole = (user?.role || '').trim().toLowerCase()
  const isFieldSupervisor = Boolean(user && ALLOWED_TRACKER_ROLES.has(normalizedRole))

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      checkinAbortRef.current?.abort()
      confirmAbortRef.current?.abort()
      if (savedToastTimerRef.current) clearTimeout(savedToastTimerRef.current)
    }
  }, [])

  // Load autoLog preference
  useEffect(() => {
    if (!isFieldSupervisor) return
    try {
      const pref = localStorage.getItem('teg_miles_auto_log_enabled')
      if (pref === 'true') setAutoLogEnabled(true)
    } catch {
      // ignore
    }
  }, [isFieldSupervisor])

  // Sync cross-tab & same-tab store updates so stale arrival popups dismiss immediately
  useEffect(() => {
    if (!isFieldSupervisor) return

    const dismissIfDestinationAlreadyActive = (newStoreRaw?: string | null) => {
      if (!newStoreRaw) return
      const normNew = normalizeStoreName(newStoreRaw).toLowerCase()
      setDetectedArrival((prev) => {
        if (!prev) return null
        if (normalizeStoreName(prev.destination_name).toLowerCase() === normNew) {
          return null
        }
        return prev
      })
    }

    const handleStorage = (ev: StorageEvent) => {
      if (ev.key === 'teg_supervisor_active_store' && ev.newValue) {
        dismissIfDestinationAlreadyActive(ev.newValue)
      }
    }

    const handleActiveStoreCustom = (ev: Event) => {
      const detail = (ev as CustomEvent<{ store?: string; date?: string }>).detail
      if (detail?.store) {
        dismissIfDestinationAlreadyActive(detail.store)
      }
    }

    window.addEventListener('storage', handleStorage)
    window.addEventListener('teg:active-store-updated', handleActiveStoreCustom)
    return () => {
      window.removeEventListener('storage', handleStorage)
      window.removeEventListener('teg:active-store-updated', handleActiveStoreCustom)
    }
  }, [isFieldSupervisor])

  const showJustSavedToast = useCallback((routeLabel: string) => {
    setJustSaved(routeLabel)
    if (savedToastTimerRef.current) clearTimeout(savedToastTimerRef.current)
    savedToastTimerRef.current = setTimeout(() => {
      if (isMountedRef.current) setJustSaved(null)
    }, 5000)
  }, [])

  const handleToggleAutoLog = (enabled: boolean) => {
    setAutoLogEnabled(enabled)
    try {
      localStorage.setItem('teg_miles_auto_log_enabled', enabled ? 'true' : 'false')
    } catch {
      // ignore
    }
  }

  const performLocationCheck = useCallback(async () => {
    if (!isFieldSupervisor || !user || typeof navigator === 'undefined' || !navigator.geolocation) return
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    if (isCaliforniaDeadHours()) return

    // Cross-tab cooldown (90s) + in-flight lock (15s) in localStorage
    if (!tryAcquireCrossTabCheckinSlot()) return

    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        checkinAbortRef.current?.abort()
        const controller = new AbortController()
        checkinAbortRef.current = controller
        const timeoutId = setTimeout(() => controller.abort(), 15_000)

        try {
          const closest = findClosestStore(pos.coords.latitude, pos.coords.longitude)
          if (!closest || !closest.name || closest.distanceMiles > 0.35) return

          const currentStore = normalizeStoreName(closest.name)

          // Anti-bounce-back guard: ignore passive GPS back at QuickDrive origin within 20 min
          if (isQuickDriveBounceBack(currentStore)) {
            return
          }

          const today = getCaliforniaBusinessDate()
          const storedDate = localStorage.getItem('teg_supervisor_active_store_date')
          const rawPreviousStore = localStorage.getItem('teg_supervisor_active_store')
          const previousStore = rawPreviousStore ? normalizeStoreName(rawPreviousStore) : null
          const isSameBusinessDay = storedDate === today

          // Skip network call ONLY when already checked into the exact same store today
          if (isSameBusinessDay && previousStore === currentStore) {
            return
          }

          const hasSameDayPrevious = Boolean(
            isSameBusinessDay && previousStore && previousStore !== currentStore
          )
          const autoSavePref = localStorage.getItem('teg_miles_auto_log_enabled') === 'true'

          // Respect 30-min per-route dismiss cooldown when in prompt mode for a known same-day transition
          if (
            hasSameDayPrevious &&
            previousStore &&
            !autoSavePref &&
            isRouteDismissedRecently(previousStore, currentStore)
          ) {
            return
          }

          // Persist 1st-stop-of-day check-ins to `supervisor_store_checkins` (e.g. Bodega Central)
          // AND handle inter-store / cross-device transitions authoritatively via server DB state
          const res = await fetch('/api/miles/checkin', {
            method: 'POST',
            credentials: 'include',
            headers: buildAuthHeaders(),
            signal: controller.signal,
            body: JSON.stringify({
              supervisor_id: user.id,
              supervisor_name: user.name || 'Supervisor',
              supervisor_email: user.email,
              previous_store_name: hasSameDayPrevious ? previousStore : null,
              previous_store_date: hasSameDayPrevious ? storedDate : null,
              store_name: currentStore,
              latitude: pos.coords.latitude,
              longitude: pos.coords.longitude,
              auto_create_trip: autoSavePref,
              source: 'passive_gps_tracker',
            }),
          })

          if (!isMountedRef.current || !res.ok) {
            if (res && !res.ok) {
              console.warn('Auto tracker checkin rejected with HTTP status:', res.status)
            }
            return
          }

          const data = await res.json().catch(() => null)
          if (!isMountedRef.current || !data) return

          if (data.bounce_back_ignored) {
            return
          }

          if (data.trip_suggested) {
            const origName = String(data.origin_name || previousStore || '')
            const destName = String(data.destination_name || currentStore)
            if (origName && isRouteDismissedRecently(origName, destName)) return

            // IMPORTANTE: NO sobrescribir teg_supervisor_active_store hasta que el supervisor confirme el viaje
            setActionError(null)
            setDetectedArrival({
              origin_name: origName,
              destination_name: destName,
              destination_store_id: resolveInspectableStoreId(destName),
              distance_miles: Number(data.distance_miles) || 0,
              total_reimbursement: Number(data.total_reimbursement) || 0,
              start_time: data.start_time,
            })
          } else if (
            data.trip_created ||
            data.already_logged ||
            data.already_at_destination ||
            data.presence_confirmed ||
            data.first_visit ||
            data.first_visit_commute ||
            data.reason === 'already_at_destination' ||
            data.reason === 'first_visit_commute' ||
            data.reason === 'first_visit' ||
            data.success
          ) {
            localStorage.setItem('teg_supervisor_active_store', currentStore)
            localStorage.setItem('teg_supervisor_active_store_date', today)
            window.dispatchEvent(
              new CustomEvent('teg:active-store-updated', {
                detail: { store: currentStore, date: today },
              })
            )

            if (data.trip_created) {
              const savedOrigin = String(data.origin_name || previousStore || '')
              const savedDest = String(data.destination_name || currentStore)
              showJustSavedToast(
                `${formatMilesLocationDisplay(savedOrigin)} → ${formatMilesLocationDisplay(savedDest)}`
              )
            }
          }
        } catch (e: any) {
          if (e?.name !== 'AbortError') {
            console.warn('Auto tracker checkin error:', e)
          }
        } finally {
          clearTimeout(timeoutId)
          releaseCrossTabCheckinLock()
        }
      },
      () => {
        releaseCrossTabCheckinLock()
      },
      { timeout: 8000, enableHighAccuracy: true }
    )
  }, [isFieldSupervisor, user, showJustSavedToast])

  // Check on mount, visibilitychange, and periodic interval (only while visible & outside dead hours)
  useEffect(() => {
    if (!isFieldSupervisor) return

    void performLocationCheck()

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void performLocationCheck()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      if (isCaliforniaDeadHours()) return
      void performLocationCheck()
    }, 4 * 60 * 1000)

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      clearInterval(interval)
    }
  }, [isFieldSupervisor, performLocationCheck])

  if (!isFieldSupervisor) {
    return null
  }

  const handleDismissArrival = () => {
    if (detectedArrival) {
      recordRouteDismissCooldown(detectedArrival.origin_name, detectedArrival.destination_name)
    }
    setActionError(null)
    setDetectedArrival(null)
  }

  const persistPendingTrip = async (): Promise<boolean> => {
    if (!detectedArrival || !user) return false

    confirmAbortRef.current?.abort()
    const controller = new AbortController()
    confirmAbortRef.current = controller
    const timeoutId = setTimeout(() => controller.abort(), 15_000)

    setIsSaving(true)
    setActionError(null)

    try {
      const today = getCaliforniaBusinessDate()
      const res = await fetch('/api/miles/checkin', {
        method: 'POST',
        credentials: 'include',
        headers: buildAuthHeaders(),
        signal: controller.signal,
        body: JSON.stringify({
          supervisor_id: user.id,
          supervisor_name: user.name || 'Supervisor',
          supervisor_email: user.email,
          previous_store_name: detectedArrival.origin_name,
          previous_store_date: today,
          store_name: detectedArrival.destination_name,
          auto_create_trip: true,
          source: 'arrival_toast_confirm',
        }),
      })

      const data = await res.json().catch(() => null)
      if (!isMountedRef.current) return false

      if (!res.ok || !data) {
        setActionError(data?.error || t('miles.error_save'))
        return false
      }

      if (data.trip_created || data.already_logged) {
        const destNorm = normalizeStoreName(detectedArrival.destination_name)
        localStorage.setItem('teg_supervisor_active_store', destNorm)
        localStorage.setItem('teg_supervisor_active_store_date', today)
        window.dispatchEvent(
          new CustomEvent('teg:active-store-updated', {
            detail: { store: destNorm, date: today },
          })
        )
        showJustSavedToast(
          `${formatMilesLocationDisplay(detectedArrival.origin_name)} → ${formatMilesLocationDisplay(detectedArrival.destination_name)}`
        )
        setDetectedArrival(null)
        return true
      }

      setActionError(data.error || data.message || t('miles.error_save'))
      return false
    } catch (e: any) {
      if (!isMountedRef.current || e?.name === 'AbortError') return false
      console.error('Error confirming trip:', e)
      setActionError(t('miles.error_connection'))
      return false
    } finally {
      clearTimeout(timeoutId)
      if (isMountedRef.current) setIsSaving(false)
    }
  }

  const handleConfirmTrip = async () => {
    await persistPendingTrip()
  }

  const handleStartInspection = async () => {
    if (!detectedArrival?.destination_store_id || isSaving || isStartingInspection) return
    const targetStoreId = detectedArrival.destination_store_id
    setIsStartingInspection(true)
    try {
      // Confirmar y guardar primero el viaje pendiente para jamás perder un recorrido (ej. desde Bodega Central)
      const saved = await persistPendingTrip()
      if (!saved) return
      router.push(`/inspecciones/nueva?storeId=${targetStoreId}`)
    } finally {
      if (isMountedRef.current) setIsStartingInspection(false)
    }
  }

  return (
    <>
      {/* Toast de Guardado Automático (posicionamiento libre de BottomTabBar y SupportChatWidget) */}
      <AnimatePresence>
        {justSaved && (
          <motion.div
            initial={{ opacity: 0, y: 40, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 40, scale: 0.95 }}
            className="fixed bottom-[calc(116px+env(safe-area-inset-bottom))] left-3 right-3 sm:left-4 sm:right-20 sm:max-w-sm lg:bottom-6 lg:left-6 lg:right-auto z-[55] bg-emerald-600 text-white p-3.5 rounded-2xl shadow-xl flex items-center gap-3 border border-emerald-500/40"
          >
            <div className="p-2 bg-white/20 rounded-xl shrink-0">
              <CheckCircle2 className="w-5 h-5 text-white shrink-0" />
            </div>
            <div className="min-w-0">
              <h5 className="text-xs font-bold">{t('miles.trip_saved')}</h5>
              <p className="text-[11px] text-emerald-100 truncate">{justSaved}</p>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Floating Arrival Card — SM TEG Clean Light Card, zero BottomTabBar/SupportChatWidget overlap */}
      <AnimatePresence>
        {detectedArrival && (
          <motion.div
            initial={{ opacity: 0, y: 50, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 50, scale: 0.96 }}
            transition={{ type: 'spring', damping: 25, stiffness: 300 }}
            className="fixed bottom-[calc(116px+env(safe-area-inset-bottom))] left-3 right-3 sm:left-4 sm:right-20 sm:max-w-sm lg:bottom-6 lg:left-6 lg:right-auto z-[55] max-h-[calc(100dvh-220px)] overflow-y-auto overscroll-contain bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 border-l-4 border-l-red-600 rounded-2xl shadow-2xl p-4 sm:p-5"
          >
            <div className="flex items-start justify-between gap-3 mb-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-xl text-red-600 dark:text-red-400 shrink-0">
                  <Car className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">
                    {t('miles.arrival_toast_title')}
                  </span>
                  <h4 className="text-sm font-bold text-slate-900 dark:text-white truncate">
                    {formatMilesLocationDisplay(detectedArrival.destination_name)}
                  </h4>
                </div>
              </div>

              <button
                type="button"
                onClick={handleDismissArrival}
                aria-label={t('common.close')}
                title={t('miles.gps_dismiss_cooldown')}
                className="min-w-[36px] min-h-[36px] flex items-center justify-center text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-slate-600 dark:text-slate-300 mb-3 leading-relaxed tabular-nums">
              {t('miles.arrival_toast_desc')
                .replace('{store}', formatMilesLocationDisplay(detectedArrival.destination_name))
                .replace('{from}', formatMilesLocationDisplay(detectedArrival.origin_name))
                .replace('{miles}', Number(detectedArrival.distance_miles || 0).toFixed(2))
                .replace('{amount}', Number(detectedArrival.total_reimbursement || 0).toFixed(2))}
            </p>

            {actionError && (
              <div className="mb-3 px-3 py-2 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 text-red-700 dark:text-red-300 text-xs font-semibold flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{actionError}</span>
              </div>
            )}

            <div className="flex flex-col gap-2 mb-3">
              {detectedArrival.destination_store_id && (
                <button
                  type="button"
                  onClick={handleStartInspection}
                  disabled={isSaving || isStartingInspection}
                  className="w-full min-h-[44px] py-2.5 px-4 bg-red-600 hover:bg-red-700 disabled:opacity-60 active:scale-[0.99] text-white text-xs font-bold rounded-xl shadow-xs flex items-center justify-center gap-1.5 transition-all cursor-pointer"
                >
                  {isStartingInspection ? (
                    <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin shrink-0" />
                  ) : (
                    <>
                      <ClipboardCheck className="w-4 h-4 shrink-0" />
                      <span>{t('inspections.coverage.start_visit')}</span>
                    </>
                  )}
                </button>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleConfirmTrip}
                  disabled={isSaving || isStartingInspection}
                  className="flex-1 min-w-0 min-h-[44px] py-2.5 px-3 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 active:scale-[0.99] disabled:opacity-60 text-emerald-700 dark:text-emerald-400 border border-emerald-300 dark:border-emerald-700 text-xs font-bold rounded-xl shadow-2xs flex items-center justify-center gap-1.5 transition-all cursor-pointer"
                >
                  {isSaving && !isStartingInspection ? (
                    <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin shrink-0" />
                  ) : (
                    <>
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                      <span className="truncate">{t('miles.log_detected_drive').replace(/^[✓✔]\s*/u, '')}</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleDismissArrival}
                  title={t('miles.gps_dismiss_cooldown')}
                  className="shrink-0 min-h-[44px] py-2.5 px-3 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-xs font-semibold rounded-xl transition-colors cursor-pointer"
                >
                  {t('miles.dismiss')}
                </button>
              </div>
            </div>

            {/* Toggle auto-log preference */}
            <label className="flex items-center gap-2 cursor-pointer text-[11px] text-slate-500 dark:text-slate-400 select-none">
              <input
                type="checkbox"
                checked={autoLogEnabled}
                onChange={(e) => handleToggleAutoLog(e.target.checked)}
                className="w-4 h-4 text-red-600 rounded border-slate-300 dark:border-slate-600 focus:ring-red-500"
              />
              <span>{t('miles.auto_log_setting')}</span>
            </label>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  )
}
