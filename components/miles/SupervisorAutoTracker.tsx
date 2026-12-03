/**
 * @module components/miles/SupervisorAutoTracker
 * @description Hook y widget de detección pasiva por GPS para supervisores de campo en Tacos Gavilan.
 * @businessRules
 * - Se activa estrictamente para el rol `'supervisor'` (regla operativa corporativa).
 * - Usa cooldown (`90s`) y lock en vuelo (`15s`) compartidos en `localStorage` para impedir envíos
 *   duplicados simultáneos entre múltiples pestañas abiertas.
 * - Monitorea la presencia física del supervisor en sucursales (radio `0.35 mi`) únicamente con la pestaña visible.
 * - Jamás sobrescribe `teg_supervisor_active_store` al recibir `trip_suggested`; solo lo persiste cuando el viaje
 *   queda realmente confirmado/guardado (auto-log, `already_logged`, `already_at_destination`, `first_visit` o `handleConfirmTrip`).
 * - Cuando el destino corresponde a una de las 15 sucursales activas (excluyendo Bodega Central `id=99`),
 *   ofrece `Iniciar inspección` -> confirma/guarda primero el viaje pendiente y luego navega a `/inspecciones/nueva?storeId=<id>`.
 * @dataFlow
 * - `navigator.geolocation` -> `findClosestStore` -> `POST /api/miles/checkin` (Bearer + cookie + timeout 15s)
 *   -> tarjeta interactiva + navegación segura a `/inspecciones/nueva?storeId=<id>`.
 * @notes
 * - Respeta `document.visibilityState === 'visible'` antes de ejecutar sondeos periódicos (`server-db-protection.md`).
 */

'use client'

import React, { useState, useEffect, useCallback } from 'react'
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
const CHECKIN_COOLDOWN_MS = 90 * 1000
const CHECKIN_LOCK_TTL_MS = 15 * 1000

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
    if (token) headers['Authorization'] = `Bearer ${token}`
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

function tryAcquireCrossTabCheckinSlot(): boolean {
  if (typeof window === 'undefined') return false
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
  const { t, language } = useLanguage()

  const [detectedArrival, setDetectedArrival] = useState<DetectedArrival | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [isStartingInspection, setIsStartingInspection] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [justSaved, setJustSaved] = useState<string | null>(null)
  const [autoLogEnabled, setAutoLogEnabled] = useState(false)

  // Regla estricta: únicamente rol 'supervisor'
  const isFieldSupervisor = Boolean(user && (user.role || '').trim().toLowerCase() === 'supervisor')

  // Load autoLog preference
  useEffect(() => {
    if (!isFieldSupervisor) return
    const pref = localStorage.getItem('teg_miles_auto_log_enabled')
    if (pref === 'true') setAutoLogEnabled(true)
  }, [isFieldSupervisor])

  const handleToggleAutoLog = (enabled: boolean) => {
    setAutoLogEnabled(enabled)
    localStorage.setItem('teg_miles_auto_log_enabled', enabled ? 'true' : 'false')
  }

  const performLocationCheck = useCallback(async () => {
    if (!isFieldSupervisor || !user || typeof navigator === 'undefined' || !navigator.geolocation) return
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return

    // Cross-tab cooldown (90s) + in-flight lock (15s) in localStorage
    if (!tryAcquireCrossTabCheckinSlot()) return

    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          const closest = findClosestStore(pos.coords.latitude, pos.coords.longitude)
          if (!closest || !closest.name || closest.distanceMiles > 0.35) return

          const currentStore = normalizeStoreName(closest.name)
          const today = getCaliforniaBusinessDate()
          const storedDate = localStorage.getItem('teg_supervisor_active_store_date')
          const previousStore = localStorage.getItem('teg_supervisor_active_store')
          const isSameBusinessDay = storedDate === today

          // If at a new store different from last recorded store ON THE SAME BUSINESS DAY
          if (isSameBusinessDay && previousStore && previousStore !== currentStore) {
            const autoSavePref = localStorage.getItem('teg_miles_auto_log_enabled') === 'true'

            const res = await fetch('/api/miles/checkin', {
              method: 'POST',
              credentials: 'include',
              headers: buildAuthHeaders(),
              signal: AbortSignal.timeout(15_000),
              body: JSON.stringify({
                supervisor_id: user.id,
                supervisor_name: user.name || 'Supervisor',
                supervisor_email: user.email,
                previous_store_name: previousStore,
                previous_store_date: storedDate,
                store_name: currentStore,
                latitude: pos.coords.latitude,
                longitude: pos.coords.longitude,
                auto_create_trip: autoSavePref,
                source: 'passive_gps_tracker',
              }),
            })

            if (!res.ok) {
              console.warn('Auto tracker checkin rejected with HTTP status:', res.status)
              return
            }

            const data = await res.json().catch(() => null)
            if (!data) return

            if (data.trip_suggested) {
              // IMPORTANTE: NO sobrescribir teg_supervisor_active_store hasta que el supervisor confirme el viaje
              const destName = String(data.destination_name || currentStore)
              setActionError(null)
              setDetectedArrival({
                origin_name: String(data.origin_name || previousStore),
                destination_name: destName,
                destination_store_id: resolveInspectableStoreId(destName),
                distance_miles: Number(data.distance_miles) || 0,
                total_reimbursement: Number(data.total_reimbursement) || 0,
                start_time: data.start_time,
              })
            } else if (
              data.trip_created ||
              data.already_logged ||
              data.reason === 'already_at_destination' ||
              data.reason === 'first_visit_commute' ||
              data.reason === 'first_visit' ||
              data.success
            ) {
              localStorage.setItem('teg_supervisor_active_store', currentStore)
              localStorage.setItem('teg_supervisor_active_store_date', today)

              if (data.trip_created) {
                setJustSaved(
                  `${formatStoreDisplayName(previousStore)} → ${formatStoreDisplayName(currentStore)}`
                )
                setTimeout(() => setJustSaved(null), 5000)
              }
            }
          } else {
            // First store of the day or same store: record current store and business date
            localStorage.setItem('teg_supervisor_active_store', currentStore)
            localStorage.setItem('teg_supervisor_active_store_date', today)
          }
        } catch (e) {
          console.warn('Auto tracker checkin error:', e)
        } finally {
          releaseCrossTabCheckinLock()
        }
      },
      () => {
        releaseCrossTabCheckinLock()
      },
      { timeout: 8000, enableHighAccuracy: true }
    )
  }, [isFieldSupervisor, user])

  // Check on mount, visibilitychange, and periodic interval (only while visible)
  useEffect(() => {
    if (!isFieldSupervisor) return

    performLocationCheck()

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        performLocationCheck()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      performLocationCheck()
    }, 4 * 60 * 1000) // Every 4 mins

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      clearInterval(interval)
    }
  }, [isFieldSupervisor, performLocationCheck])

  if (!isFieldSupervisor) {
    return null
  }

  const persistPendingTrip = async (): Promise<boolean> => {
    if (!detectedArrival || !user) return false
    setIsSaving(true)
    setActionError(null)

    try {
      const today = getCaliforniaBusinessDate()
      const res = await fetch('/api/miles/checkin', {
        method: 'POST',
        credentials: 'include',
        headers: buildAuthHeaders(),
        signal: AbortSignal.timeout(15_000),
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
      if (!res.ok || !data) {
        const msg =
          data?.error ||
          (language === 'en'
            ? 'Could not save the detected drive. Please try again.'
            : 'No se pudo guardar el viaje detectado. Intenta nuevamente.')
        setActionError(msg)
        return false
      }

      if (data.success || data.trip_created || data.already_logged) {
        localStorage.setItem('teg_supervisor_active_store', normalizeStoreName(detectedArrival.destination_name))
        localStorage.setItem('teg_supervisor_active_store_date', today)
        setJustSaved(
          `${formatStoreDisplayName(detectedArrival.origin_name)} → ${formatStoreDisplayName(detectedArrival.destination_name)}`
        )
        setDetectedArrival(null)
        setTimeout(() => setJustSaved(null), 5000)
        return true
      }

      setActionError(
        data.error ||
          data.message ||
          (language === 'en'
            ? 'Could not confirm the drive. Please retry.'
            : 'No se pudo confirmar el viaje. Intenta de nuevo.')
      )
      return false
    } catch (e: any) {
      console.error('Error confirming trip:', e)
      setActionError(
        e?.name === 'TimeoutError'
          ? language === 'en'
            ? 'Connection timed out while saving drive.'
            : 'Tiempo de espera agotado al guardar el viaje.'
          : language === 'en'
            ? 'Connection error while saving drive.'
            : 'Error de conexión al guardar el viaje.'
      )
      return false
    } finally {
      setIsSaving(false)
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
      if (!saved) {
        return
      }
      router.push(`/inspecciones/nueva?storeId=${targetStoreId}`)
    } finally {
      setIsStartingInspection(false)
    }
  }

  return (
    <>
      {/* Toast de Guardado Automático */}
      <AnimatePresence>
        {justSaved && (
          <motion.div
            initial={{ opacity: 0, y: 50, scale: 0.9 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 50, scale: 0.9 }}
            className="fixed bottom-20 lg:bottom-6 right-4 z-50 max-w-sm bg-emerald-600 text-white p-4 rounded-2xl shadow-xl flex items-center gap-3 border border-emerald-500/40"
          >
            <div className="p-2 bg-white/20 rounded-xl shrink-0">
              <CheckCircle2 className="w-5 h-5 text-white" />
            </div>
            <div className="min-w-0">
              <h5 className="text-xs font-bold">{t('miles.trip_saved')}</h5>
              <p className="text-[11px] text-emerald-100 truncate">{justSaved}</p>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Floating Arrival Card for 1-Click Confirmation + Quick Inspection */}
      <AnimatePresence>
        {detectedArrival && (
          <motion.div
            initial={{ opacity: 0, y: 60, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 60, scale: 0.95 }}
            transition={{ type: 'spring', damping: 25, stiffness: 300 }}
            className="fixed bottom-20 lg:bottom-6 right-4 z-50 w-[calc(100vw-32px)] max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 border-l-4 border-l-red-600 rounded-2xl shadow-2xl p-5 overflow-hidden"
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
                    {formatStoreDisplayName(detectedArrival.destination_name)}
                  </h4>
                </div>
              </div>

              <button
                type="button"
                onClick={() => {
                  setActionError(null)
                  setDetectedArrival(null)
                }}
                aria-label={t('common.close')}
                className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-slate-600 dark:text-slate-300 mb-3 leading-relaxed">
              {t('miles.arrival_toast_desc')
                .replace('{store}', formatStoreDisplayName(detectedArrival.destination_name))
                .replace('{from}', formatStoreDisplayName(detectedArrival.origin_name))
                .replace('{miles}', String(detectedArrival.distance_miles))
                .replace('{amount}', String(detectedArrival.total_reimbursement))}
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
                  className="w-full py-2.5 px-4 bg-red-600 hover:bg-red-700 disabled:opacity-60 active:scale-[0.99] text-white text-xs font-bold rounded-xl shadow-sm flex items-center justify-center gap-1.5 transition-all cursor-pointer"
                >
                  {isStartingInspection ? (
                    <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  ) : (
                    <>
                      <ClipboardCheck className="w-4 h-4" />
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
                  className="flex-1 py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 active:scale-[0.99] disabled:opacity-60 text-white text-xs font-bold rounded-xl shadow-sm flex items-center justify-center gap-1.5 transition-all cursor-pointer"
                >
                  {isSaving && !isStartingInspection ? (
                    <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  ) : (
                    <>
                      <CheckCircle2 className="w-4 h-4" />
                      <span>{t('miles.log_detected_drive')}</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setActionError(null)
                    setDetectedArrival(null)
                  }}
                  className="py-2.5 px-3 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-xs font-semibold rounded-xl transition-colors cursor-pointer"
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
                className="w-3.5 h-3.5 text-emerald-600 rounded border-slate-300 dark:border-slate-600 focus:ring-emerald-500"
              />
              <span>{t('miles.auto_log_setting')}</span>
            </label>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  )
}
