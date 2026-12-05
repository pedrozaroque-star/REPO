/**
 * @module components/miles/QuickDriveModal
 * @description Modal rápido de 1 toque "Ir a Tienda / Iniciar Navegación" para supervisores en Tacos Gavilan
 *              bajo el estándar visual nativo SM TEG (claro limpio + Dark Mode real).
 * @businessRules
 * - Autodetecta la tienda de origen mediante GPS o `localStorage` del mismo día laboral (sin asumir Lynwood por defecto).
 * - Muestra exclusivamente las 16 ubicaciones oficiales de Tacos Gavilan (15 sucursales + Bodega Central Vernon)
 *   usando primero la matriz oficial `store_distances` (bidireccional normalizada) y respaldo `Haversine × 1.10`,
 *   calculando montos con la tarifa dinámica `currentRate` (sin hardcodear `$0.76`).
 * - Al tocar cualquier destino, guarda primero el viaje en MilesIQ (`POST /api/miles/checkin`) con verificación
 *   explícita de `res.ok`, registra marca anti-rebote (`teg_quickdrive_departure_ts` + `teg_quickdrive_origin`),
 *   emite `teg:active-store-updated` y luego abre navegación en vivo (Google Maps `dir_action=navigate`,
 *   `https://maps.apple.com`, o Waze).
 * - Ante `already_logged: true` muestra `t('miles.already_logged_notice')` sin montos rotos/vacíos.
 * @dataFlow
 * - Conecta con `POST /api/miles/checkin` (Bearer + cookie + `AbortController` + timeout 15s).
 * - Utiliza `CANONICAL_STORE_COORDINATES`, `findClosestStore`, `normalizeStoreName` y `haversineDistanceMiles`.
 * @notes
 * - [2026-12-04] Fix crítico: `detectCurrentLocation` ya no sobreescribe `teg_supervisor_active_store` solo al abrir
 *   el modal (evita suprimir detecciones pasivas A→B antes de confirmar), y `handleStartDrive` exige estrictamente
 *   `data.trip_created || data.already_logged` (jamás `data.success` genérico).
 * - [2026-12-03] Mobile UX: render vía `createPortal(..., document.body)` con bloqueo de scroll en `document.body`,
 *   paddings compactos `p-3 sm:p-4`, eliminación de `🚗` duplicado junto a `<Car>`, subtítulo envolvente limpio,
 *   etiqueta UI compacta `Bodega Central (Vernon)` (preservando `value` canónico), grid 3-col para apps GPS y `min-w-0`.
 * - [2026-12-03] Rediseño SM TEG nativo (cabecera clara con acento rojo corporativo, cero gradientes oscuros),
 *   props dinámicas `currentRate` + `distances` + `initialDestinationStoreId`, `https://maps.apple.com`,
 *   marca anti-bounce-back GPS en `localStorage`, i18n 100% bilingüe y targets táctiles `>= 44px`.
 */

'use client'

import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { motion, AnimatePresence } from 'framer-motion'
import {
  AlertTriangle,
  Navigation,
  MapPin,
  Car,
  X,
  Search,
  CheckCircle2,
  ExternalLink,
  Compass,
  ArrowRight,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import {
  CANONICAL_STORE_COORDINATES,
  findClosestStore,
  normalizeStoreName,
  haversineDistanceMiles,
} from '@/lib/store-coordinates'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'

export interface QuickDriveDistancePair {
  origin_name: string
  destination_name: string
  distance_miles: number
  notes?: string
}

interface QuickDriveModalProps {
  isOpen: boolean
  onClose: () => void
  currentUser: {
    id: string
    name: string
    email?: string
    role?: string
  }
  currentRate?: number
  distances?: QuickDriveDistancePair[]
  initialDestinationStoreId?: number | string | null
  initialDestinationName?: string | null
  onTripLogged?: () => void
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

// Strictly the 16 authorized locations (15 official stores + Bodega Central Vernon; excluding alias 'Bodega Central')
const OFFICIAL_LOCATIONS = Object.keys(CANONICAL_STORE_COORDINATES).filter(
  (key) => key !== 'Bodega Central' && !key.toLowerCase().includes('corporativa')
)

function formatMilesLocationDisplay(name: string): string {
  const trimmed = (name || '').trim()
  if (!trimmed) return ''
  const lower = trimmed.toLowerCase()
  if (lower.includes('bodega central') || lower.includes('5182 malabar') || (lower.includes('bodega') && lower.includes('vernon'))) {
    return 'Bodega Central (Vernon)'
  }
  return formatStoreDisplayName(trimmed) || trimmed
}

function stripInlineEmoji(text: string): string {
  return (text || '').replace(/[\u{1F697}\u{1F4CD}]/gu, '').replace(/\s{2,}/g, ' ').trim()
}

function resolveCanonicalByStoreIdOrName(
  storeId?: number | string | null,
  storeName?: string | null
): string | null {
  if (storeId !== null && storeId !== undefined && String(storeId).trim() !== '') {
    const numericId = Number(storeId)
    if (Number.isFinite(numericId) && numericId > 0) {
      for (const key of OFFICIAL_LOCATIONS) {
        if (CANONICAL_STORE_COORDINATES[key]?.id === numericId) {
          return key
        }
      }
    }
  }
  if (storeName && storeName.trim()) {
    const norm = normalizeStoreName(storeName)
    if (OFFICIAL_LOCATIONS.includes(norm)) return norm
  }
  return null
}

function readTodayActiveStoreFromStorage(): string {
  if (typeof window === 'undefined') return ''
  try {
    const storedDate = window.localStorage.getItem('teg_supervisor_active_store_date')
    const stored = window.localStorage.getItem('teg_supervisor_active_store')
    if (stored && storedDate === getCaliforniaBusinessDate()) {
      const normalized = normalizeStoreName(stored)
      if (OFFICIAL_LOCATIONS.includes(normalized)) {
        return normalized
      }
    }
  } catch {
    // ignore storage errors
  }
  return ''
}

export default function QuickDriveModal({
  isOpen,
  onClose,
  currentUser,
  currentRate = 0.76,
  distances = [],
  initialDestinationStoreId = null,
  initialDestinationName = null,
  onTripLogged,
}: QuickDriveModalProps) {
  const { t } = useLanguage()
  const effectiveRate = Number.isFinite(Number(currentRate)) && Number(currentRate) > 0 ? Number(currentRate) : 0.76

  const [searchTerm, setSearchTerm] = useState('')
  const [originStore, setOriginStore] = useState<string>('')
  const [isLocating, setIsLocating] = useState(false)
  const [gpsNotice, setGpsNotice] = useState<string | null>(null)
  const [preferredApp, setPreferredApp] = useState<'google' | 'apple' | 'waze'>('google')
  const [isSaving, setIsSaving] = useState<string | null>(null)
  const [successMessage, setSuccessMessage] = useState<string | null>(null)
  const [errorState, setErrorState] = useState<{ message: string; destinationName: string } | null>(null)
  const [portalReady, setPortalReady] = useState(false)

  const abortControllerRef = useRef<AbortController | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const isMountedRef = useRef(true)

  useEffect(() => {
    setPortalReady(true)
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      abortControllerRef.current?.abort()
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
    }
  }, [])

  // Lock body scroll while modal is open so background page never scrolls on iOS/mobile
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prevOverflow
    }
  }, [isOpen])

  // Load preferred map app from localStorage
  useEffect(() => {
    try {
      const saved = localStorage.getItem('teg_preferred_nav_app')
      if (saved === 'apple' || saved === 'waze' || saved === 'google') {
        setPreferredApp(saved)
      }
    } catch {
      // ignore storage errors
    }
  }, [])

  // Escape key closes modal when idle
  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSaving) {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, isSaving, onClose])

  const highlightedDest = useMemo(
    () => resolveCanonicalByStoreIdOrName(initialDestinationStoreId, initialDestinationName),
    [initialDestinationStoreId, initialDestinationName]
  )

  const detectCurrentLocation = useCallback((showFeedbackOnError = false) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      if (showFeedbackOnError) setGpsNotice(t('miles.gps_not_supported'))
      return
    }
    setIsLocating(true)
    setGpsNotice(null)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (!isMountedRef.current) return
        const closest = findClosestStore(pos.coords.latitude, pos.coords.longitude)
        if (closest && closest.name && closest.distanceMiles <= 1.0) {
          const normalized = normalizeStoreName(closest.name)
          if (OFFICIAL_LOCATIONS.includes(normalized)) {
            setOriginStore(normalized)
          }
        } else if (showFeedbackOnError) {
          setGpsNotice(t('miles.today_no_location'))
        }
        setIsLocating(false)
      },
      () => {
        if (!isMountedRef.current) return
        setIsLocating(false)
        const cachedToday = readTodayActiveStoreFromStorage()
        if (cachedToday) {
          setOriginStore(cachedToday)
        } else if (showFeedbackOnError) {
          setGpsNotice(t('miles.gps_permission_denied'))
        }
      },
      { timeout: 6000, enableHighAccuracy: true }
    )
  }, [t])

  // Reset modal state & detect origin on open
  useEffect(() => {
    if (!isOpen) {
      abortControllerRef.current?.abort()
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
      return
    }

    setSuccessMessage(null)
    setErrorState(null)
    setGpsNotice(null)
    setIsSaving(null)
    setSearchTerm(highlightedDest ? formatMilesLocationDisplay(highlightedDest) : '')
    const cachedToday = readTodayActiveStoreFromStorage()
    setOriginStore(cachedToday)
    detectCurrentLocation(false)
  }, [isOpen, highlightedDest, detectCurrentLocation])

  const openExternalMaps = (destinationName: string) => {
    const destCoords = CANONICAL_STORE_COORDINATES[destinationName]
    if (!destCoords) return

    let navUrl = ''
    if (preferredApp === 'apple') {
      navUrl = `https://maps.apple.com/?daddr=${destCoords.lat},${destCoords.lng}&dirflg=d`
    } else if (preferredApp === 'waze') {
      navUrl = `https://waze.com/ul?ll=${destCoords.lat},${destCoords.lng}&navigate=yes`
    } else {
      navUrl = `https://www.google.com/maps/dir/?api=1&destination=${destCoords.lat},${destCoords.lng}&travelmode=driving&dir_action=navigate`
    }

    const isIOS = typeof navigator !== 'undefined' && /iPad|iPhone|iPod/.test(navigator.userAgent)
    if (isIOS) {
      window.location.href = navUrl
    } else {
      window.open(navUrl, '_blank', 'noopener,noreferrer')
    }
  }

  const handleSetPreferredApp = (app: 'google' | 'apple' | 'waze') => {
    setPreferredApp(app)
    try {
      localStorage.setItem('teg_preferred_nav_app', app)
    } catch {
      // ignore storage errors
    }
  }

  const handleStartDrive = async (destinationName: string) => {
    if (!originStore) {
      setGpsNotice(t('miles.origin_start'))
      return
    }
    if (destinationName === originStore) return

    abortControllerRef.current?.abort()
    const controller = new AbortController()
    abortControllerRef.current = controller
    const timeoutId = setTimeout(() => controller.abort(), 15_000)

    setIsSaving(destinationName)
    setErrorState(null)
    setSuccessMessage(null)

    try {
      const today = getCaliforniaBusinessDate()
      const normalizedOrigin = normalizeStoreName(originStore)
      const normalizedDest = normalizeStoreName(destinationName)

      const res = await fetch('/api/miles/checkin', {
        method: 'POST',
        credentials: 'include',
        headers: buildAuthHeaders(),
        signal: controller.signal,
        body: JSON.stringify({
          supervisor_id: currentUser.id,
          supervisor_name: currentUser.name,
          supervisor_email: currentUser.email,
          previous_store_name: normalizedOrigin,
          previous_store_date: today,
          store_name: normalizedDest,
          auto_create_trip: true,
          source: 'quick_drive_modal',
        }),
      })

      const data = await res.json().catch(() => null)
      if (!isMountedRef.current) return

      if (!res.ok || !data || (!data.trip_created && !data.already_logged)) {
        const errMsg = data?.error || data?.message || t('miles.error_save')
        setErrorState({ message: errMsg, destinationName })
        setIsSaving(null)
        return
      }

      // Persist active destination + anti-bounce-back departure timestamp/origin
      try {
        localStorage.setItem('teg_supervisor_active_store', normalizedDest)
        localStorage.setItem('teg_supervisor_active_store_date', today)
        localStorage.setItem('teg_quickdrive_departure_ts', String(Date.now()))
        localStorage.setItem('teg_quickdrive_origin', normalizedOrigin)
        window.dispatchEvent(
          new CustomEvent('teg:active-store-updated', {
            detail: { store: normalizedDest, date: today },
          })
        )
      } catch {
        // non-fatal
      }

      const milesNum = Number(data.distance_miles)
      const totalNum = Number(data.total_reimbursement)
      const hasValidNumbers = Number.isFinite(milesNum) && milesNum > 0 && Number.isFinite(totalNum) && totalNum >= 0

      if (data.already_logged && !data.trip_created) {
        setSuccessMessage(
          hasValidNumbers
            ? `${t('miles.already_logged_notice')} (${milesNum.toFixed(2)} mi • $${totalNum.toFixed(2)} USD)`
            : t('miles.already_logged_notice')
        )
      } else {
        setSuccessMessage(
          hasValidNumbers
            ? `${t('miles.trip_saved')} (${milesNum.toFixed(2)} mi • $${totalNum.toFixed(2)} USD)`
            : t('miles.trip_saved')
        )
      }

      if (onTripLogged) onTripLogged()

      // Launch live turn-by-turn navigation ONLY after confirmed save
      openExternalMaps(destinationName)

      closeTimerRef.current = setTimeout(() => {
        if (!isMountedRef.current) return
        setIsSaving(null)
        onClose()
      }, 800)
    } catch (err: any) {
      if (!isMountedRef.current || err?.name === 'AbortError') return
      console.error('Error in handleStartDrive:', err)
      setErrorState({
        message: t('miles.error_connection'),
        destinationName,
      })
      setIsSaving(null)
    } finally {
      clearTimeout(timeoutId)
    }
  }

  const sortedOriginOptions = useMemo(() => sortStoresAlphabetically(OFFICIAL_LOCATIONS), [])

  // Build fast bidirectional lookup map from official store_distances matrix
  const matrixDistanceLookup = useMemo(() => {
    const map = new Map<string, number>()
    for (const d of distances) {
      const dist = Number(d.distance_miles)
      if (!Number.isFinite(dist) || dist <= 0) continue
      const o = normalizeStoreName(d.origin_name).toLowerCase()
      const dst = normalizeStoreName(d.destination_name).toLowerCase()
      if (!o || !dst) continue
      map.set(`${o}|||${dst}`, dist)
      if (!map.has(`${dst}|||${o}`)) {
        map.set(`${dst}|||${o}`, dist)
      }
    }
    return map
  }, [distances])

  // List of 16 official locations (excluding origin) using store_distances FIRST, fallback Haversine x 1.10
  const originCoords = originStore ? CANONICAL_STORE_COORDINATES[originStore] : undefined
  const allDestinations = useMemo(() => {
    const normOrigin = originStore ? normalizeStoreName(originStore).toLowerCase() : ''

    return OFFICIAL_LOCATIONS.filter((name) => name !== originStore)
      .map((name) => {
        const coords = CANONICAL_STORE_COORDINATES[name]
        const normDest = normalizeStoreName(name).toLowerCase()
        let dist = 0
        let fromMatrix = false

        if (normOrigin) {
          const matrixHit = matrixDistanceLookup.get(`${normOrigin}|||${normDest}`)
          if (matrixHit && matrixHit > 0) {
            dist = parseFloat(matrixHit.toFixed(2))
            fromMatrix = true
          } else if (originCoords && coords) {
            dist = parseFloat(
              (haversineDistanceMiles(originCoords.lat, originCoords.lng, coords.lat, coords.lng) * 1.1).toFixed(2)
            )
          }
        }
        return { name, dist, fromMatrix, coords }
      })
      .sort((a, b) => {
        if (highlightedDest) {
          if (a.name === highlightedDest) return -1
          if (b.name === highlightedDest) return 1
        }
        if (originStore && a.dist !== b.dist) return a.dist - b.dist
        return formatStoreDisplayName(a.name).localeCompare(formatStoreDisplayName(b.name), 'es', {
          sensitivity: 'base',
        })
      })
  }, [originStore, originCoords, matrixDistanceLookup, highlightedDest])

  const filteredDestinations = allDestinations.filter(
    (d) =>
      formatMilesLocationDisplay(d.name).toLowerCase().includes(searchTerm.toLowerCase()) ||
      formatStoreDisplayName(d.name).toLowerCase().includes(searchTerm.toLowerCase()) ||
      d.name.toLowerCase().includes(searchTerm.toLowerCase())
  )

  if (!isOpen || !portalReady || typeof document === 'undefined') return null

  return createPortal(
    <AnimatePresence>
      <div
        className="fixed inset-0 z-[9999] flex items-end sm:items-center justify-center p-0 sm:p-4 bg-slate-900/60 backdrop-blur-xs"
        onClick={(e) => {
          if (e.target === e.currentTarget && !isSaving) onClose()
        }}
      >
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 20 }}
          transition={{ duration: 0.18 }}
          className="relative w-full max-w-lg bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-2xl shadow-2xl border-t sm:border border-slate-200 dark:border-slate-800 overflow-hidden flex flex-col max-h-[92dvh] sm:max-h-[88vh]"
        >
          {/* Fixed Compact Header */}
          <div className="p-3 sm:px-5 sm:py-3.5 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2.5 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <div className="p-2 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/60 rounded-xl shrink-0">
                <Car className="w-5 h-5" />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white tracking-tight leading-snug">
                  {stripInlineEmoji(t('miles.quick_drive'))}
                </h3>
                <p className="text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 leading-snug">
                  {t('miles.quick_drive_subtitle')}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={isSaving !== null}
              aria-label={t('common.close')}
              className="min-w-[44px] min-h-[44px] flex items-center justify-center text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl transition-colors cursor-pointer shrink-0"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* Fixed Compact Search Bar — keeps store list visible even with mobile keyboard open */}
          <div className="px-3 py-2 sm:px-4 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 shrink-0">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder={t('miles.search_dest_placeholder')}
                className="w-full min-h-[44px] pl-9 pr-11 py-2 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-medium rounded-xl border border-slate-300 dark:border-slate-700 focus:outline-none focus:ring-2 focus:ring-red-500"
              />
              {searchTerm && (
                <button
                  type="button"
                  onClick={() => setSearchTerm('')}
                  aria-label={t('common.close')}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>

          {/* Unified Scrollable Area: Banners + Origin Bar + Nav App Selector + Destinations Grid + Rate Note */}
          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            {/* Success Banner */}
            {successMessage && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                className="bg-emerald-50 dark:bg-emerald-950/50 border-b border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 px-4 py-2.5 text-xs font-bold flex items-center justify-center gap-2"
              >
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span>{successMessage}</span>
              </motion.div>
            )}

            {/* Inline Error Banner (never swallow failed saves!) */}
            {errorState && (
              <div className="bg-red-50 dark:bg-red-950/50 border-b border-red-200 dark:border-red-800 px-4 py-3 space-y-2">
                <div className="flex items-start gap-2 text-xs font-semibold text-red-700 dark:text-red-300">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{errorState.message}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleStartDrive(errorState.destinationName)}
                    className="min-h-[44px] px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold transition-colors cursor-pointer"
                  >
                    {t('miles.retry_load')}
                  </button>
                  <button
                    type="button"
                    onClick={() => openExternalMaps(errorState.destinationName)}
                    className="min-h-[44px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>{t('miles.start_nav_and_log')}</span>
                  </button>
                </div>
              </div>
            )}

            {/* Origin Selector + GPS (scrolls smoothly with content) */}
            <div className="p-3 sm:p-4 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 space-y-2.5">
              <div className="flex items-end justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5 mb-1">
                    <MapPin className="w-3.5 h-3.5 text-red-600 dark:text-red-400 shrink-0" />
                    <span className="truncate">{t('miles.origin_detected')}</span>
                  </span>
                  <select
                    value={originStore}
                    onChange={(e) => {
                      setOriginStore(e.target.value)
                      setGpsNotice(null)
                    }}
                    className={`w-full min-w-0 max-w-full min-h-[44px] px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500 cursor-pointer ${
                      !originStore
                        ? 'border-amber-400 dark:border-amber-600'
                        : 'border-slate-300 dark:border-slate-700'
                    }`}
                  >
                    <option value="">{t('miles.today_no_location')}</option>
                    {sortedOriginOptions.map((s) => (
                      <option key={s} value={s}>
                        {formatMilesLocationDisplay(s)}
                      </option>
                    ))}
                  </select>
                </div>

                <button
                  type="button"
                  onClick={() => detectCurrentLocation(true)}
                  disabled={isLocating}
                  className="shrink-0 whitespace-nowrap min-h-[44px] px-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200 flex items-center gap-1.5 cursor-pointer transition-colors"
                >
                  <Compass className={`w-4 h-4 text-red-600 dark:text-red-400 shrink-0 ${isLocating ? 'animate-spin' : ''}`} />
                  {isLocating ? (
                    <>
                      <span className="sm:hidden">GPS...</span>
                      <span className="hidden sm:inline">{t('miles.gps_detecting')}</span>
                    </>
                  ) : (
                    <span>GPS</span>
                  )}
                </button>
              </div>

              {gpsNotice && (
                <p className="text-xs font-medium text-amber-700 dark:text-amber-300 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>{gpsNotice}</span>
                </p>
              )}

              {/* Nav App Selector — full-width 3-col grid on mobile, inline flex on sm+ */}
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1.5 pt-0.5">
                <span className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 shrink-0">
                  {t('miles.nav_app_label')}
                </span>
                <div className="grid grid-cols-3 sm:flex gap-1.5 w-full sm:w-auto">
                  {(['google', 'apple', 'waze'] as const).map((app) => (
                    <button
                      key={app}
                      type="button"
                      onClick={() => handleSetPreferredApp(app)}
                      className={`min-h-[44px] sm:min-h-[36px] px-1.5 sm:px-3 py-2 sm:py-1.5 rounded-xl text-[11px] sm:text-xs font-bold transition-colors cursor-pointer border flex items-center justify-center text-center whitespace-nowrap ${
                        preferredApp === app
                          ? 'bg-red-600 text-white border-red-600 shadow-2xs'
                          : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                      }`}
                    >
                      {app === 'google' ? 'Google Maps' : app === 'apple' ? 'Apple Maps' : 'Waze'}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Destinations Grid */}
            <div className="p-3 sm:p-4">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
                {t('miles.destination_select')}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {filteredDestinations.map((dest) => {
                  const isCurrentSaving = isSaving === dest.name
                  const isHighlighted = highlightedDest === dest.name
                  return (
                    <button
                      key={dest.name}
                      type="button"
                      disabled={isSaving !== null || !originStore}
                      onClick={() => handleStartDrive(dest.name)}
                      className={`w-full min-w-0 min-h-[56px] flex items-center justify-between gap-2 p-3 rounded-xl border text-left transition-all group active:scale-[0.98] cursor-pointer disabled:opacity-60 ${
                        isHighlighted
                          ? 'bg-red-50/70 dark:bg-red-950/30 border-red-400 dark:border-red-700 ring-1 ring-red-500/20'
                          : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-red-400 dark:hover:border-red-700 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                      }`}
                    >
                      <div className="flex-1 min-w-0 pr-1">
                        <h4 className="text-sm sm:text-xs font-bold text-slate-900 dark:text-slate-100 group-hover:text-red-600 dark:group-hover:text-red-400 truncate">
                          {formatMilesLocationDisplay(dest.name)}
                        </h4>
                        <span className="block text-xs sm:text-[11px] text-slate-500 dark:text-slate-400 font-medium tabular-nums truncate">
                          {dest.dist > 0
                            ? `${dest.fromMatrix ? '' : '~'}${dest.dist.toFixed(2)} mi • $${(dest.dist * effectiveRate).toFixed(2)}`
                            : t('miles.standard_matrix')}
                        </span>
                      </div>

                      <div className="shrink-0 min-h-[36px] flex items-center gap-1 px-3 py-1.5 rounded-xl bg-red-600 group-hover:bg-red-700 text-white font-bold text-xs transition-colors shadow-2xs">
                        {isCurrentSaving ? (
                          <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                        ) : (
                          <>
                            <span>{t('miles.go_btn')}</span>
                            <ArrowRight className="w-3.5 h-3.5 shrink-0" />
                          </>
                        )}
                      </div>
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Footer Rate Note (inside scroll so it never steals keyboard viewport) */}
            <div className="p-3 sm:px-4 sm:py-3 bg-slate-50 dark:bg-slate-800/80 border-t border-slate-200 dark:border-slate-800 text-center">
              <p className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center justify-center gap-1.5 tabular-nums">
                <Navigation className="w-3.5 h-3.5 text-red-600 dark:text-red-400 shrink-0" />
                <span>
                  {t('miles.rate_note_prefix')} ${effectiveRate.toFixed(3)} {t('miles.rate_note_suffix')}
                </span>
              </p>
            </div>
          </div>
        </motion.div>
      </div>
    </AnimatePresence>,
    document.body
  )
}
