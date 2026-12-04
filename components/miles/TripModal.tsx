'use client'

/**
 * @module components/miles/TripModal
 * @description Modal SM TEG nativo para crear o editar viajes de millas de supervisores en MilesIQ.
 * @businessRules
 * - Calcula automáticamente el reembolso estimado usando `distance_miles`, `rate_per_mile`, `parking_amount` y `tolls_amount`
 *   sin enviar jamás columnas autocalculadas de PostgreSQL (`mileage_value`, `total_reimbursement`).
 * - Usa exclusivamente las 16 ubicaciones oficiales (15 sucursales + `Bodega Central (Warehouse - 5182 Malabar St, Vernon)`),
 *   prohibiendo estrictamente `Oficina Corporativa`.
 * - En ubicaciones personalizadas (`custom`), la navegación externa dirige al texto real escrito por el usuario
 *   (jamás hace fallback a Bodega Central Vernon).
 * - `onSave` devuelve `Promise<boolean>`: solo actualiza `localStorage`, cierra el modal y lanza navegación externa
 *   cuando el guardado en servidor se confirma (`true`).
 * - Modo Edición (`editingTrip !== null`): muestra ÚNICAMENTE `Cancelar` + `Actualizar Viaje` (cero `Save & Start Navigation`).
 * - Aplica debounce `450ms` + `AbortController` en el cálculo remoto de distancia y usa `<UsDateInput />` (`MM/DD/YYYY`).
 * - Incluye escáner de recibos/peajes (`POST /api/ai/scan-receipt`) que autocompleta `parking_amount`, `tolls_amount`,
 *   `trip_date` y `purpose_notes`.
 * @dataFlow Component state -> `onSave(payload)` -> API `POST/PUT /api/miles` -> Parent callback.
 * @notes
 * - [2026-12-03] Mobile UX: render vía `createPortal(..., document.body)` + bloqueo de scroll en `document.body`,
 *   cabecera compacta `p-3.5 sm:p-5` sin truncado, `min-w-0` en todos los grids/flex y `min-w-0 max-w-full` en `<select>`,
 *   etiqueta UI compacta `Bodega Central (Vernon)` (preservando `value` canónico), limpieza de emojis duplicados
 *   (`📍`, `🚗`), botones 3-col `flex-col sm:flex-row` sin truncar y pie sticky compacto de 2 filas en móvil.
 * - [2026-12-03] Rediseño SM TEG nativo (cabecera/bloques claros, cero `from-slate-900`, cero `<Sparkles />`,
 *   `<UsDateInput />`, `text-base sm:text-sm`, targets >= 44px, `https://maps.apple.com`, GPS auto <= 0.5 mi, i18n 100%).
 */

import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { motion, AnimatePresence } from 'framer-motion'
import {
  X,
  Car,
  MapPin,
  RotateCw,
  DollarSign,
  CheckCircle,
  User,
  Navigation,
  LocateFixed,
  Clock,
  Loader2,
  UploadCloud,
  Receipt,
  AlertTriangle,
  RefreshCw,
} from 'lucide-react'
import imageCompression from 'browser-image-compression'
import dynamic from 'next/dynamic'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'
import UsDateInput from '@/components/ui/UsDateInput'
import { getCaliforniaBusinessDate, getCaliforniaTime } from '@/lib/business-date'
import {
  CANONICAL_STORE_COORDINATES,
  haversineDistanceMiles,
  normalizeStoreName,
} from '@/lib/store-coordinates'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'

// Dynamic import to prevent SSR issues with Google Maps
const RouteMap = dynamic(() => import('@/components/miles/RouteMap'), {
  ssr: false,
  loading: () => (
    <div className="h-[180px] sm:h-[220px] w-full bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-xl flex items-center justify-center">
      <SurpriseLoader size="sm" className="min-h-0 py-2" />
    </div>
  ),
})

interface StoreOption {
  id: string
  name: string
}

interface DistanceOption {
  origin_name: string
  destination_name: string
  distance_miles: number
  notes?: string
}

interface SupervisorOption {
  id: string
  name: string
  email: string
}

interface TripModalProps {
  isOpen: boolean
  onClose: () => void
  onSave: (tripData: any) => Promise<boolean>
  stores: StoreOption[]
  distances: DistanceOption[]
  supervisors?: SupervisorOption[]
  currentRate: number
  currentUser: {
    id: string
    name: string
    email: string
  }
  isAdmin?: boolean
  editingTrip?: any | null
}

const WAREHOUSE_NAME = 'Bodega Central (Warehouse - 5182 Malabar St, Vernon)'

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

const INITIAL_STORE_COORDS: Record<string, { lat: number; lng: number; address: string }> = (() => {
  const map: Record<string, { lat: number; lng: number; address: string }> = {}
  Object.entries(CANONICAL_STORE_COORDINATES).forEach(([k, v]) => {
    map[k] = {
      lat: v.lat,
      lng: v.lng,
      address: `${v.address}, ${v.city}, ${v.state} ${v.zip_code}`.trim(),
    }
    if (v.shortName && v.shortName !== k) {
      map[v.shortName] = map[k]
    }
  })
  return map
})()

const OFFICIAL_STORE_PRESETS = Object.keys(CANONICAL_STORE_COORDINATES).filter(
  (k) => k !== 'Bodega Central' && !k.toLowerCase().includes('corporativa')
)

function buildMilesAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {}
  if (typeof window !== 'undefined') {
    const token = window.localStorage.getItem('teg_token')
    if (token && token !== 'null' && token !== 'undefined') {
      headers['Authorization'] = `Bearer ${token}`
    }
  }
  return headers
}

export default function TripModal({
  isOpen,
  onClose,
  onSave,
  stores = [],
  distances = [],
  supervisors = [],
  currentRate = 0.76,
  currentUser,
  isAdmin = false,
  editingTrip = null,
}: TripModalProps) {
  const { t, language } = useLanguage()
  const effectiveRate =
    Number.isFinite(Number(currentRate)) && Number(currentRate) > 0 ? Number(currentRate) : 0.76

  const [selectedSupervisorId, setSelectedSupervisorId] = useState<string>(currentUser.id)
  const [tripDate, setTripDate] = useState<string>(getCaliforniaBusinessDate())
  const [startTime, setStartTime] = useState<string>(getCaliforniaTime())
  const [originType, setOriginType] = useState<'store' | 'bodega' | 'office' | 'home' | 'custom'>('store')
  const [originName, setOriginName] = useState<string>('Tacos Gavilan LA Central')
  const [originMode, setOriginMode] = useState<'store' | 'custom'>('store')
  const [destinationType, setDestinationType] = useState<'store' | 'bodega' | 'office' | 'home' | 'custom'>('store')
  const [destinationName, setDestinationName] = useState<string>('Tacos Gavilan LA Broadway')
  const [destMode, setDestMode] = useState<'store' | 'custom'>('store')
  const [isRoundTrip, setIsRoundTrip] = useState<boolean>(false)
  const [purpose, setPurpose] = useState<'Business' | 'Personal' | 'Commute'>('Business')
  const [purposeNotes, setPurposeNotes] = useState<string>('')
  const [odometerStart, setOdometerStart] = useState<string>('')
  const [odometerEnd, setOdometerEnd] = useState<string>('')
  const [distanceMiles, setDistanceMiles] = useState<number>(2.9)
  const [parkingAmount, setParkingAmount] = useState<number>(0)
  const [tollsAmount, setTollsAmount] = useState<number>(0)
  const [saving, setSaving] = useState<boolean>(false)
  const [scanningReceipt, setScanningReceipt] = useState<boolean>(false)
  const [receiptFeedback, setReceiptFeedback] = useState<{
    ok: boolean
    title: string
    detail?: string
  } | null>(null)
  const [detectingGps, setDetectingGps] = useState<'origin' | 'dest' | null>(null)
  const [gpsFeedback, setGpsFeedback] = useState<string>('')
  const [gpsError, setGpsError] = useState<string>('')
  const [storeCoordsMap, setStoreCoordsMap] =
    useState<Record<string, { lat: number; lng: number; address: string }>>(INITIAL_STORE_COORDS)
  const [isCalculatingMap, setIsCalculatingMap] = useState<boolean>(false)
  const [mapRouteNote, setMapRouteNote] = useState<string>('')
  const [portalReady, setPortalReady] = useState<boolean>(false)

  const receiptInputRef = useRef<HTMLInputElement | null>(null)
  const scanReqIdRef = useRef<number>(0)
  const calcAbortRef = useRef<AbortController | null>(null)
  const gpsFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const initialEditPairKeyRef = useRef<string | null>(null)
  const isMountedRef = useRef<boolean>(true)

  useEffect(() => {
    setPortalReady(true)
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      calcAbortRef.current?.abort()
      if (gpsFeedbackTimerRef.current) clearTimeout(gpsFeedbackTimerRef.current)
    }
  }, [])

  // Lock background page scroll while modal is open so iOS/mobile never scrolls behind overlay
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prevOverflow
    }
  }, [isOpen])

  // Escape key closes modal when not saving
  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving && !scanningReceipt) {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, saving, scanningReceipt, onClose])

  // Fetch live store coordinates on mount with AbortController
  useEffect(() => {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 15_000)

    fetch('/api/miles/store-coordinates', {
      credentials: 'include',
      headers: buildMilesAuthHeaders(),
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!isMountedRef.current) return
        if (data?.coordinates && Object.keys(data.coordinates).length > 0) {
          setStoreCoordsMap((prev) => ({ ...prev, ...data.coordinates }))
        }
      })
      .catch(() => {
        // fallback to canonical coordinates silently
      })
      .finally(() => {
        clearTimeout(timeoutId)
      })

    return () => {
      clearTimeout(timeoutId)
      controller.abort()
    }
  }, [])

  // Strictly the 16 authorized locations (15 stores + Bodega Central Vernon, sorted A-Z)
  const availableLocations = useMemo(() => {
    const rawList = stores.length > 0 ? stores.map((s) => s.name) : OFFICIAL_STORE_PRESETS
    const set = new Set<string>()

    rawList.forEach((name) => {
      const lower = (name || '').toLowerCase()
      if (lower.includes('bodega') || lower.includes('warehouse') || lower.includes('malabar')) {
        set.add(WAREHOUSE_NAME)
      } else if (!lower.includes('corporativa') && !lower.includes('corporate') && !lower.includes('office')) {
        const norm = normalizeStoreName(name)
        if (norm) set.add(norm)
      }
    })

    set.add(WAREHOUSE_NAME)
    return sortStoresAlphabetically(Array.from(set))
  }, [stores])

  // GPS Auto-detection Handler (auto-open strictly limited to <= 0.5 mi radius)
  const detectClosestStore = useCallback(
    (target: 'origin' | 'dest', silent = false) => {
      if (typeof window === 'undefined' || !navigator.geolocation) {
        if (!silent) setGpsError(t('miles.gps_not_supported'))
        return
      }

      setDetectingGps(target)
      if (!silent) setGpsError('')

      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (!isMountedRef.current) return
          const { latitude, longitude } = pos.coords
          let closestCanonical = ''
          let minDistance = Infinity

          for (const locName of availableLocations) {
            const c =
              storeCoordsMap[locName] ||
              storeCoordsMap[normalizeStoreName(locName)] ||
              CANONICAL_STORE_COORDINATES[locName]
            if (c?.lat && c?.lng) {
              const d = haversineDistanceMiles(latitude, longitude, c.lat, c.lng)
              if (d < minDistance) {
                minDistance = d
                closestCanonical = locName
              }
            }
          }

          if (closestCanonical && (!silent || minDistance <= 0.5)) {
            if (target === 'origin') {
              setOriginMode('store')
              setOriginType('store')
              setOriginName(closestCanonical)
            } else {
              setDestMode('store')
              setDestinationType('store')
              setDestinationName(closestCanonical)
            }
            setGpsError('')
            setGpsFeedback(`${formatMilesLocationDisplay(closestCanonical)} (${minDistance.toFixed(2)} mi)`)
            if (gpsFeedbackTimerRef.current) clearTimeout(gpsFeedbackTimerRef.current)
            gpsFeedbackTimerRef.current = setTimeout(() => {
              if (isMountedRef.current) setGpsFeedback('')
            }, 6000)
          }
          setDetectingGps(null)
        },
        () => {
          if (!isMountedRef.current) return
          if (!silent) setGpsError(t('miles.gps_permission_denied'))
          setDetectingGps(null)
        },
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 }
      )
    },
    [availableLocations, storeCoordsMap, t]
  )

  // Synchronize state when modal opens or editingTrip changes
  useEffect(() => {
    scanReqIdRef.current += 1
    setScanningReceipt(false)
    setReceiptFeedback(null)
    setGpsError('')
    setGpsFeedback('')
    setMapRouteNote('')
    calcAbortRef.current?.abort()

    if (!isOpen) return

    if (editingTrip) {
      const origName = editingTrip.origin_name || 'Tacos Gavilan LA Central'
      const dstName = editingTrip.destination_name || 'Tacos Gavilan LA Broadway'

      const isWarehouse = (n: string) => {
        const l = (n || '').toLowerCase()
        return l.includes('bodega') || l.includes('warehouse') || l.includes('malabar')
      }

      const normOrig = isWarehouse(origName) ? WAREHOUSE_NAME : normalizeStoreName(origName)
      const normDest = isWarehouse(dstName) ? WAREHOUSE_NAME : normalizeStoreName(dstName)

      const isOrigKnown = availableLocations.includes(normOrig)
      const isDestKnown = availableLocations.includes(normDest)

      const isOrigCustom = editingTrip.origin_type === 'custom' || !isOrigKnown
      const isDestCustom = editingTrip.destination_type === 'custom' || !isDestKnown

      const finalOrig = isOrigCustom ? origName : normOrig
      const finalDest = isDestCustom ? dstName : normDest

      initialEditPairKeyRef.current = `${finalOrig}|||${finalDest}`

      setSelectedSupervisorId(String(editingTrip.supervisor_id || currentUser.id))
      setTripDate(editingTrip.trip_date || getCaliforniaBusinessDate())
      setStartTime(editingTrip.start_time || '')
      setOriginType(isOrigCustom ? 'custom' : editingTrip.origin_type || 'store')
      setOriginName(finalOrig)
      setOriginMode(isOrigCustom ? 'custom' : 'store')
      setDestinationType(isDestCustom ? 'custom' : editingTrip.destination_type || 'store')
      setDestinationName(finalDest)
      setDestMode(isDestCustom ? 'custom' : 'store')
      setIsRoundTrip(Boolean(editingTrip.is_round_trip))
      setPurpose(editingTrip.purpose || 'Business')
      setPurposeNotes(editingTrip.purpose_notes || '')
      setOdometerStart(
        editingTrip.odometer_start !== null && editingTrip.odometer_start !== undefined
          ? String(editingTrip.odometer_start)
          : ''
      )
      setOdometerEnd(
        editingTrip.odometer_end !== null && editingTrip.odometer_end !== undefined
          ? String(editingTrip.odometer_end)
          : ''
      )
      const baseMiles = Number(editingTrip.distance_miles) || 0
      setDistanceMiles(editingTrip.is_round_trip ? parseFloat((baseMiles / 2).toFixed(2)) : baseMiles)
      setParkingAmount(Number(editingTrip.parking_amount) || 0)
      setTollsAmount(Number(editingTrip.tolls_amount) || 0)
    } else {
      initialEditPairKeyRef.current = null
      const todayBiz = getCaliforniaBusinessDate()
      let defaultOrigin = availableLocations.find((l) => l !== WAREHOUSE_NAME) || 'Tacos Gavilan LA Central'
      try {
        const activeDate = localStorage.getItem('teg_supervisor_active_store_date')
        const activeStore = localStorage.getItem('teg_supervisor_active_store')
        if (activeStore && activeDate === todayBiz) {
          const normActive = normalizeStoreName(activeStore)
          if (availableLocations.includes(normActive)) {
            defaultOrigin = normActive
          }
        }
      } catch {
        // ignore storage errors
      }
      const defaultDest =
        availableLocations.find((l) => l !== defaultOrigin && l !== WAREHOUSE_NAME) ||
        'Tacos Gavilan LA Broadway'

      setSelectedSupervisorId(String(currentUser.id))
      setTripDate(todayBiz)
      setStartTime(getCaliforniaTime())
      setOriginType('store')
      setOriginName(defaultOrigin)
      setOriginMode('store')
      setDestinationType('store')
      setDestinationName(defaultDest)
      setDestMode('store')
      setIsRoundTrip(false)
      setPurpose('Business')
      setPurposeNotes('')
      setOdometerStart('')
      setOdometerEnd('')
      setDistanceMiles(3.0)
      setParkingAmount(0)
      setTollsAmount(0)

      // Auto-detect physical location ONLY within 0.5 mi radius
      if (typeof window !== 'undefined' && navigator.geolocation) {
        setTimeout(() => {
          if (isMountedRef.current) detectClosestStore('origin', true)
        }, 150)
      }
    }
  }, [isOpen, editingTrip, currentUser, availableLocations, detectClosestStore])

  const autoCalculateFromMap = useCallback(
    async (orig: string, dest: string) => {
      const cleanOrig = (orig || '').trim()
      const cleanDest = (dest || '').trim()
      if (!cleanOrig || !cleanDest || cleanOrig.toLowerCase() === cleanDest.toLowerCase()) {
        setMapRouteNote('')
        return
      }

      calcAbortRef.current?.abort()
      const controller = new AbortController()
      calcAbortRef.current = controller
      const timeoutId = setTimeout(() => controller.abort(), 15_000)

      try {
        setIsCalculatingMap(true)
        const res = await fetch(
          `/api/miles/calculate-distance?origin=${encodeURIComponent(cleanOrig)}&destination=${encodeURIComponent(cleanDest)}`,
          {
            credentials: 'include',
            headers: buildMilesAuthHeaders(),
            signal: controller.signal,
          }
        )
        const json = await res.json().catch(() => null)
        if (!isMountedRef.current || controller.signal.aborted) return
        if (res.ok && json?.success && Number(json.distance_miles) > 0) {
          setDistanceMiles(Number(json.distance_miles))
          setMapRouteNote(json.notes || t('miles.traffic_route'))
        }
      } catch (err: any) {
        if (err?.name !== 'AbortError') {
          console.warn('Error auto-calculating map distance:', err)
        }
      } finally {
        clearTimeout(timeoutId)
        if (isMountedRef.current && calcAbortRef.current === controller) {
          setIsCalculatingMap(false)
        }
      }
    },
    [t]
  )

  // Auto-calculate distance when origin/destination/odometer change (450ms debounce + AbortController)
  useEffect(() => {
    if (!isOpen || !originName.trim() || !destinationName.trim()) return

    // Skip ONLY while editing trip's initial origin/dest pair has not been changed by user
    const currentPairKey = `${originName}|||${destinationName}`
    if (initialEditPairKeyRef.current !== null && currentPairKey === initialEditPairKeyRef.current) {
      // Allow odometer override if user types odometer values while editing
      if (odometerStart && odometerEnd) {
        const oStart = parseFloat(odometerStart)
        const oEnd = parseFloat(odometerEnd)
        if (!isNaN(oStart) && !isNaN(oEnd) && oEnd >= oStart) {
          setDistanceMiles(parseFloat((oEnd - oStart).toFixed(2)))
          setMapRouteNote('')
        }
      }
      return
    }
    // User modified origin or destination -> clear initial edit guard
    initialEditPairKeyRef.current = null

    if (odometerStart && odometerEnd) {
      const oStart = parseFloat(odometerStart)
      const oEnd = parseFloat(odometerEnd)
      if (!isNaN(oStart) && !isNaN(oEnd) && oEnd >= oStart) {
        setDistanceMiles(parseFloat((oEnd - oStart).toFixed(2)))
        setMapRouteNote('')
        return
      }
    }

    const normOrig = normalizeStoreName(originName).toLowerCase()
    const normDest = normalizeStoreName(destinationName).toLowerCase()
    if (normOrig === normDest) {
      setMapRouteNote('')
      return
    }

    const match = distances.find((d) => {
      const dOrig = normalizeStoreName(d.origin_name).toLowerCase()
      const dDest = normalizeStoreName(d.destination_name).toLowerCase()
      return (dOrig === normOrig && dDest === normDest) || (dOrig === normDest && dDest === normOrig)
    })

    if (match && Number(match.distance_miles) > 0) {
      setDistanceMiles(Number(match.distance_miles))
      setMapRouteNote(match.notes || t('miles.standard_matrix'))
      return
    }

    // Debounce remote route calculation by 450ms (prevents per-keystroke spam on custom locations)
    const debounceId = setTimeout(() => {
      void autoCalculateFromMap(originName, destinationName)
    }, 450)

    return () => {
      clearTimeout(debounceId)
    }
  }, [isOpen, originName, destinationName, odometerStart, odometerEnd, distances, autoCalculateFromMap, t])

  const handleScanReceiptFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const rawFile = e.target.files?.[0]
    e.target.value = ''
    if (!rawFile) return

    const lowerName = (rawFile.name || '').toLowerCase()
    const isPdf = rawFile.type === 'application/pdf' || lowerName.endsWith('.pdf')
    const isHeic =
      /\.(heic|heif)$/i.test(lowerName) || rawFile.type === 'image/heic' || rawFile.type === 'image/heif'
    const isImage = rawFile.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|heic|heif)$/i.test(lowerName)

    if (isPdf && rawFile.size > 3 * 1024 * 1024) {
      setReceiptFeedback({ ok: false, title: t('miles.ai_scan_pdf_too_large') })
      return
    }

    const reqId = ++scanReqIdRef.current
    setScanningReceipt(true)
    setReceiptFeedback(null)
    try {
      let uploadFile: File | Blob = rawFile
      let uploadName = rawFile.name || 'receipt.webp'
      if (isImage) {
        try {
          uploadFile = await imageCompression(rawFile, {
            maxSizeMB: 0.45,
            maxWidthOrHeight: 1600,
            useWebWorker: true,
            fileType: 'image/webp',
            initialQuality: 0.82,
          })
          uploadName = rawFile.name ? rawFile.name.replace(/\.[^.]+$/, '.webp') : 'receipt.webp'
        } catch {
          try {
            uploadFile = await imageCompression(rawFile, {
              maxSizeMB: 0.45,
              maxWidthOrHeight: 1600,
              useWebWorker: false,
              fileType: 'image/webp',
              initialQuality: 0.82,
            })
            uploadName = rawFile.name ? rawFile.name.replace(/\.[^.]+$/, '.webp') : 'receipt.webp'
          } catch {
            if (!rawFile.type && isHeic) {
              const heicMime = lowerName.endsWith('.heif') ? 'image/heif' : 'image/heic'
              uploadFile = new File([rawFile], rawFile.name || 'receipt.heic', { type: heicMime })
            } else {
              uploadFile = rawFile
            }
          }
        }
      }
      if (reqId !== scanReqIdRef.current) return
      if (uploadFile.size > 4 * 1024 * 1024) {
        setReceiptFeedback({ ok: false, title: t('miles.ai_scan_pdf_too_large') })
        return
      }
      const fd = new FormData()
      fd.append('file', uploadFile, uploadName)
      fd.append('contextHint', 'mileage')
      const res = await fetch('/api/ai/scan-receipt', {
        method: 'POST',
        credentials: 'include',
        headers: buildMilesAuthHeaders(),
        signal: AbortSignal.timeout(30_000),
        body: fd,
      })
      if (reqId !== scanReqIdRef.current) return
      if (res.status === 413) {
        throw new Error(t('miles.ai_scan_pdf_too_large'))
      }
      const ct = res.headers.get('content-type') || ''
      const json = ct.includes('application/json') ? await res.json().catch(() => ({})) : {}
      if (!res.ok || !json?.success || !json?.receipt) {
        throw new Error(json?.error || t('miles.ai_scan_error'))
      }
      const rec = json.receipt
      if (!rec.is_valid_document) {
        setReceiptFeedback({
          ok: false,
          title: t('miles.ai_scan_not_receipt'),
          detail: language === 'en' ? rec.quality_warning_en : rec.quality_warning_es,
        })
        return
      }
      if (typeof rec.total_usd === 'number' && rec.total_usd > 0) {
        if (rec.expense_category === 'toll') {
          setTollsAmount(rec.total_usd)
        } else if (rec.expense_category === 'parking') {
          setParkingAmount(rec.total_usd)
        }
      }
      if (!editingTrip) {
        if (rec.date_yyyy_mm_dd) setTripDate(rec.date_yyyy_mm_dd)
        if (rec.time_12h) setStartTime(rec.time_12h)
      }
      const vendorTag = [rec.vendor_name, rec.invoice_number ? `#${rec.invoice_number}` : '']
        .filter(Boolean)
        .join(' ')
      const amountTag =
        typeof rec.total_usd === 'number' && rec.total_usd > 0 ? `$${rec.total_usd.toFixed(2)} USD` : ''
      const auditStamp = [t('miles.ai_note_prefix') + ':', vendorTag, amountTag].filter(Boolean).join(' ')
      if (auditStamp) {
        setPurposeNotes((prev) => {
          const trimmed = prev.trim()
          if (trimmed.includes(auditStamp)) return trimmed
          return trimmed ? `${trimmed} • ${auditStamp}` : auditStamp
        })
      }
      const summaryText = language === 'en' ? rec.summary_en : rec.summary_es
      const warnText = language === 'en' ? rec.quality_warning_en : rec.quality_warning_es
      const isReimbursableMileageAddon = rec.expense_category === 'toll' || rec.expense_category === 'parking'
      if (!isReimbursableMileageAddon) {
        const nonParkingTitle =
          rec.expense_category === 'fuel'
            ? t('miles.ai_scan_fuel_skipped')
            : t('miles.ai_scan_non_parking_skipped')
        setReceiptFeedback({
          ok: false,
          title: nonParkingTitle,
          detail: [summaryText, warnText].filter(Boolean).join(' • '),
        })
        return
      }
      const catLabel =
        rec.expense_category === 'toll' ? t('miles.ai_scan_applied_toll') : t('miles.ai_scan_applied_parking')
      setReceiptFeedback({
        ok: true,
        title: `${catLabel}${amountTag ? ` — ${amountTag}` : ''}`,
        detail: [summaryText, warnText].filter(Boolean).join(' • '),
      })
    } catch (err: any) {
      if (reqId === scanReqIdRef.current) {
        setReceiptFeedback({ ok: false, title: err?.message || t('miles.ai_scan_error') })
      }
    } finally {
      if (reqId === scanReqIdRef.current) {
        setScanningReceipt(false)
      }
    }
  }

  // External Navigation Address Resolution — NEVER falls back to Bodega Central for custom locations!
  const getOrigAddress = () => {
    const trimmed = (originName || '').trim()
    if (!trimmed) return ''
    if (originMode === 'custom') return trimmed
    return (
      storeCoordsMap[trimmed]?.address ||
      storeCoordsMap[normalizeStoreName(trimmed)]?.address ||
      trimmed
    )
  }

  const getDestAddress = () => {
    const trimmed = (destinationName || '').trim()
    if (!trimmed) return ''
    if (destMode === 'custom') return trimmed
    return (
      storeCoordsMap[trimmed]?.address ||
      storeCoordsMap[normalizeStoreName(trimmed)]?.address ||
      trimmed
    )
  }

  const executeSaveTrip = async (): Promise<boolean> => {
    if (!distanceMiles || distanceMiles <= 0) return false
    if (!originName.trim() || !destinationName.trim()) return false

    const targetSupervisor = supervisors.find((s) => String(s.id) === String(selectedSupervisorId)) || {
      id: currentUser.id,
      name: currentUser.name,
      email: currentUser.email,
    }

    try {
      setSaving(true)
      const payload: any = {
        supervisor_id: targetSupervisor.id,
        supervisor_name: targetSupervisor.name,
        supervisor_email: targetSupervisor.email,
        trip_date: tripDate,
        start_time: startTime && startTime.trim() !== '' ? startTime.trim() : getCaliforniaTime(),
        origin_type: originMode === 'custom' ? 'custom' : originType,
        origin_name: originName.trim(),
        destination_type: destMode === 'custom' ? 'custom' : destinationType,
        destination_name: destinationName.trim(),
        is_round_trip: isRoundTrip,
        purpose,
        purpose_notes: purposeNotes,
        odometer_start: odometerStart ? parseFloat(odometerStart) : null,
        odometer_end: odometerEnd ? parseFloat(odometerEnd) : null,
        distance_miles: distanceMiles,
        rate_per_mile: effectiveRate,
        parking_amount: parkingAmount,
        tolls_amount: tollsAmount,
      }

      if (editingTrip?.id) {
        payload.id = editingTrip.id
      }

      // Strictly require confirmed save === true BEFORE closing, updating localStorage, or launching Maps
      const savedOk = await onSave(payload)
      if (!savedOk) {
        return false
      }

      if (
        String(selectedSupervisorId) === String(currentUser.id) &&
        tripDate === getCaliforniaBusinessDate()
      ) {
        const finalActiveStore = isRoundTrip ? originName.trim() : destinationName.trim()
        const finalMode = isRoundTrip ? originMode : destMode
        if (finalActiveStore && finalMode === 'store') {
          const normFinal = normalizeStoreName(finalActiveStore)
          try {
            localStorage.setItem('teg_supervisor_active_store', normFinal)
            localStorage.setItem('teg_supervisor_active_store_date', getCaliforniaBusinessDate())
            window.dispatchEvent(
              new CustomEvent('teg:active-store-updated', {
                detail: { store: normFinal, date: getCaliforniaBusinessDate() },
              })
            )
          } catch {
            // non-fatal
          }
        }
      }

      onClose()
      return true
    } catch (err) {
      console.error('Error saving trip modal:', err)
      return false
    } finally {
      if (isMountedRef.current) setSaving(false)
    }
  }

  const handleLaunchGoogleMaps = async () => {
    const destAddr = getDestAddress()
    if (!destAddr) return
    const dest = encodeURIComponent(destAddr)
    // Omit static origin and add dir_action=navigate for live turn-by-turn GPS navigation
    const url = `https://www.google.com/maps/dir/?api=1&destination=${dest}&travelmode=driving&dir_action=navigate`
    const saved = await executeSaveTrip()
    if (saved) {
      window.location.href = url
    }
  }

  const handleLaunchAppleMaps = async () => {
    const destAddr = getDestAddress()
    if (!destAddr) return
    const dest = encodeURIComponent(destAddr)
    const url = `https://maps.apple.com/?daddr=${dest}&dirflg=d`
    const saved = await executeSaveTrip()
    if (saved) {
      window.location.href = url
    }
  }

  const handleLaunchWaze = async () => {
    const destAddr = getDestAddress()
    if (!destAddr) return
    const normDest = normalizeStoreName(destinationName)
    const destCoord =
      destMode === 'store' ? storeCoordsMap[destinationName] || storeCoordsMap[normDest] : undefined
    const url =
      destCoord?.lat && destCoord?.lng
        ? `https://waze.com/ul?ll=${destCoord.lat},${destCoord.lng}&navigate=yes`
        : `https://waze.com/ul?q=${encodeURIComponent(destAddr)}&navigate=yes`
    const saved = await executeSaveTrip()
    if (saved) {
      window.location.href = url
    }
  }

  const totalMilesCalculated = isRoundTrip ? distanceMiles * 2 : distanceMiles
  const mileageValue = totalMilesCalculated * effectiveRate
  const totalReimbursement =
    mileageValue + (Number(parkingAmount) || 0) + (Number(tollsAmount) || 0)

  const handleSaveAndNavigate = async (e: React.FormEvent) => {
    e.preventDefault()
    const isIOS = typeof navigator !== 'undefined' && /iPad|iPhone|iPod/.test(navigator.userAgent)
    if (isIOS) {
      await handleLaunchAppleMaps()
    } else {
      await handleLaunchGoogleMaps()
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    await executeSaveTrip()
  }

  // Bilingual custom location presets wired directly to lib/i18n.tsx miles.preset_*
  const customPresets = useMemo(
    () => [
      { label: t('miles.preset_home_depot'), note: t('miles.tag_maintenance') },
      { label: t('miles.preset_costco'), note: t('miles.tag_supplies') },
      { label: t('miles.preset_bank'), note: t('miles.tag_bank') },
      { label: t('miles.preset_clinic'), note: t('miles.tag_health') },
      { label: t('miles.preset_government'), note: t('miles.preset_government') },
    ],
    [t]
  )

  const quickPurposeTags = useMemo(
    () => [
      t('miles.tag_maintenance'),
      t('miles.tag_supplies'),
      t('miles.tag_bank'),
      t('miles.tag_health'),
      t('miles.tag_inspection'),
    ],
    [t]
  )

  const inputBaseClass =
    'w-full px-3 py-2.5 sm:py-2 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-xl text-base sm:text-sm font-medium focus:outline-none focus:ring-2 focus:ring-red-500'

  if (!isOpen || !portalReady || typeof document === 'undefined') return null

  return createPortal(
    <AnimatePresence>
      <div
        className="fixed inset-0 z-[9999] flex items-end sm:items-center justify-center bg-slate-900/60 backdrop-blur-xs p-0 sm:p-4 overflow-hidden"
        onClick={(e) => {
          if (e.target === e.currentTarget && !saving && !scanningReceipt) onClose()
        }}
      >
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 20 }}
          transition={{ duration: 0.18 }}
          className="bg-white dark:bg-slate-900 border-t sm:border border-slate-200 dark:border-slate-800 rounded-t-2xl sm:rounded-2xl shadow-2xl w-full max-w-xl max-h-[92dvh] sm:max-h-[88vh] flex flex-col overflow-hidden"
        >
          {/* SM TEG Clean Light Compact Header */}
          <div className="bg-white dark:bg-slate-900 p-3.5 sm:p-5 flex items-center justify-between gap-2.5 sm:gap-3 border-b border-slate-200 dark:border-slate-800 shrink-0">
            <div className="flex items-center gap-2.5 sm:gap-3 min-w-0 flex-1">
              <div className="p-2 sm:p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-xl text-red-600 dark:text-red-400 shrink-0">
                <Car size={18} className="sm:w-5 sm:h-5" />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white leading-snug">
                  {editingTrip ? t('miles.modal_edit_title') : t('miles.modal_title')}
                </h3>
                <p className="hidden sm:block text-xs text-slate-500 dark:text-slate-400 leading-snug">
                  {editingTrip ? t('miles.modal_edit_subtitle') : t('miles.modal_subtitle')}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              aria-label={t('common.close')}
              className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
            >
              <X size={20} />
            </button>
          </div>

          {/* Form */}
          <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0 overflow-hidden">
            {/* Scrollable Body */}
            <div className="flex-1 min-h-0 overflow-y-auto p-3.5 sm:p-6 space-y-3.5 sm:space-y-5 overscroll-contain">
              {/* Supervisor Selector */}
              {isAdmin && supervisors.length > 0 ? (
                <div className="min-w-0">
                  <label className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5 flex items-center gap-1.5">
                    <User size={13} className="text-red-600 dark:text-red-400 shrink-0" />
                    {t('miles.supervisor_driver')}
                  </label>
                  <select
                    value={selectedSupervisorId}
                    onChange={(e) => setSelectedSupervisorId(e.target.value)}
                    className={`${inputBaseClass} min-w-0 max-w-full font-semibold cursor-pointer`}
                  >
                    {supervisors.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} ({s.email || t('miles.no_email')})
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-xl border border-slate-200 dark:border-slate-700/60 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="p-2 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 rounded-lg border border-red-200 dark:border-red-900/50 shrink-0">
                      <User size={15} />
                    </div>
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                        {currentUser.name}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        {currentUser.email}
                      </div>
                    </div>
                  </div>
                  <span className="px-2.5 py-1 rounded-full text-[10px] font-bold bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 shrink-0">
                    {t('miles.supervisor_driver')}
                  </span>
                </div>
              )}

              {/* GPS Feedback / Error Alerts */}
              {gpsFeedback && (
                <div className="text-xs font-semibold text-emerald-800 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/40 p-3 rounded-xl border border-emerald-200 dark:border-emerald-800 flex items-center gap-2">
                  <LocateFixed size={15} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>
                    {t('miles.gps_detected')} <strong>{gpsFeedback}</strong>
                  </span>
                </div>
              )}

              {gpsError && (
                <div className="text-xs font-semibold text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/40 p-3 rounded-xl border border-amber-200 dark:border-amber-800 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <AlertTriangle size={15} className="text-amber-600 dark:text-amber-400 shrink-0" />
                    <span>{gpsError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setGpsError('')}
                    aria-label={t('common.close')}
                    className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer shrink-0"
                  >
                    <X size={16} />
                  </button>
                </div>
              )}

              {/* Date (UsDateInput MM/DD/YYYY) & Time */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 sm:gap-4">
                <div className="min-w-0">
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                    {t('miles.date')}
                  </label>
                  <UsDateInput
                    value={tripDate}
                    onChange={setTripDate}
                    required
                    ariaLabel={t('miles.date')}
                    inputClassName="w-full min-w-0 pl-3 pr-9 py-2.5 sm:py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500"
                  />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      {t('miles.time_label')}
                    </label>
                    <button
                      type="button"
                      onClick={() => setStartTime(getCaliforniaTime())}
                      className="min-h-[36px] px-2.5 py-1 -my-1 rounded-lg text-xs font-bold text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 flex items-center gap-1 cursor-pointer transition-colors"
                    >
                      <Clock size={12} />
                      {t('miles.time_now')}
                    </button>
                  </div>
                  <div className="relative">
                    <input
                      type="text"
                      placeholder="02:30 PM"
                      value={startTime}
                      onChange={(e) => setStartTime(e.target.value)}
                      className={`${inputBaseClass} pl-9 font-semibold`}
                    />
                    <Clock
                      size={15}
                      className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
                    />
                  </div>
                </div>
              </div>

              {/* Origin & Destination */}
              <div className="bg-slate-50 dark:bg-slate-800/50 p-3.5 sm:p-4 rounded-xl border border-slate-200 dark:border-slate-700 space-y-3.5 sm:space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                  <span className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
                    <MapPin size={14} className="text-red-600 dark:text-red-400 shrink-0" />
                    {t('miles.route_info')}
                  </span>
                  <label className="min-h-[36px] flex items-center gap-2 cursor-pointer text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 px-3 py-1.5 rounded-xl border border-slate-300 dark:border-slate-700 select-none">
                    <input
                      type="checkbox"
                      checked={isRoundTrip}
                      onChange={(e) => setIsRoundTrip(e.target.checked)}
                      className="w-4 h-4 rounded text-red-600 focus:ring-red-500"
                    />
                    <RotateCw size={13} className="text-red-600 dark:text-red-400 shrink-0" />
                    {t('miles.round_trip')}
                  </label>
                </div>

                {mapRouteNote && (
                  <div className="text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-2 rounded-xl border border-emerald-200 dark:border-emerald-800/60 flex items-center gap-2">
                    <MapPin size={14} className="shrink-0" />
                    <span>{mapRouteNote}</span>
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 min-w-0">
                  {/* Origin */}
                  <div className="space-y-2 min-w-0">
                    <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                      <label className="block text-xs font-bold text-slate-700 dark:text-slate-300">
                        {t('miles.origin_start')}
                      </label>
                      <div className="inline-flex items-center gap-1 bg-slate-200/80 dark:bg-slate-800 p-0.5 rounded-lg text-[11px] font-bold shrink-0 max-w-full">
                        <button
                          type="button"
                          onClick={() => {
                            setOriginMode('store')
                            setOriginType('store')
                            if (!availableLocations.includes(originName)) {
                              setOriginName(availableLocations[0] || 'Tacos Gavilan LA Central')
                            }
                          }}
                          className={`min-h-[38px] whitespace-nowrap px-2.5 py-1.5 rounded-md transition-colors cursor-pointer ${
                            originMode === 'store'
                              ? 'bg-white dark:bg-slate-900 text-red-600 dark:text-red-400 shadow-2xs'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                          }`}
                        >
                          {t('miles.store_location')}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setOriginMode('custom')
                            setOriginType('custom')
                            if (availableLocations.includes(originName)) {
                              setOriginName('')
                            }
                          }}
                          className={`min-h-[38px] whitespace-nowrap px-2.5 py-1.5 rounded-md transition-colors cursor-pointer ${
                            originMode === 'custom'
                              ? 'bg-white dark:bg-slate-900 text-red-600 dark:text-red-400 shadow-2xs'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                          }`}
                        >
                          {t('miles.custom_location')}
                        </button>
                      </div>
                    </div>

                    {originMode === 'store' ? (
                      <div className="space-y-2 min-w-0">
                        <select
                          value={originName}
                          onChange={(e) => setOriginName(e.target.value)}
                          className={`${inputBaseClass} min-w-0 max-w-full cursor-pointer`}
                        >
                          {availableLocations.map((loc) => (
                            <option key={`orig-${loc}`} value={loc}>
                              {formatMilesLocationDisplay(loc)}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={() => detectClosestStore('origin')}
                          disabled={detectingGps !== null}
                          className="min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                        >
                          {detectingGps === 'origin' ? (
                            <RotateCw size={12} className="animate-spin text-red-600 shrink-0" />
                          ) : (
                            <LocateFixed size={12} className="text-red-600 dark:text-red-400 shrink-0" />
                          )}
                          <span>{stripInlineEmoji(t('miles.detect_gps_origin'))}</span>
                        </button>
                      </div>
                    ) : (
                      <div className="space-y-2 min-w-0">
                        <input
                          type="text"
                          placeholder={t('miles.custom_place_placeholder')}
                          value={originName}
                          onChange={(e) => setOriginName(e.target.value)}
                          className={`${inputBaseClass} min-w-0`}
                          required
                        />
                        <div className="flex flex-wrap gap-1.5">
                          {customPresets.map((p) => (
                            <button
                              key={`orig-chip-${p.label}`}
                              type="button"
                              onClick={() => {
                                setOriginName(p.label)
                                if (!purposeNotes) setPurposeNotes(p.note)
                              }}
                              className="min-h-[36px] text-xs font-semibold bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 transition-colors cursor-pointer"
                            >
                              {p.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Destination */}
                  <div className="space-y-2 min-w-0">
                    <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                      <label className="block text-xs font-bold text-slate-700 dark:text-slate-300">
                        {t('miles.destination_end')}
                      </label>
                      <div className="inline-flex items-center gap-1 bg-slate-200/80 dark:bg-slate-800 p-0.5 rounded-lg text-[11px] font-bold shrink-0 max-w-full">
                        <button
                          type="button"
                          onClick={() => {
                            setDestMode('store')
                            setDestinationType('store')
                            if (!availableLocations.includes(destinationName)) {
                              const fallbackDest =
                                availableLocations.find((l) => l !== originName) ||
                                'Tacos Gavilan LA Broadway'
                              setDestinationName(fallbackDest)
                            }
                          }}
                          className={`min-h-[38px] whitespace-nowrap px-2.5 py-1.5 rounded-md transition-colors cursor-pointer ${
                            destMode === 'store'
                              ? 'bg-white dark:bg-slate-900 text-red-600 dark:text-red-400 shadow-2xs'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                          }`}
                        >
                          {t('miles.store_location')}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setDestMode('custom')
                            setDestinationType('custom')
                            if (availableLocations.includes(destinationName)) {
                              setDestinationName('')
                            }
                          }}
                          className={`min-h-[38px] whitespace-nowrap px-2.5 py-1.5 rounded-md transition-colors cursor-pointer ${
                            destMode === 'custom'
                              ? 'bg-white dark:bg-slate-900 text-red-600 dark:text-red-400 shadow-2xs'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                          }`}
                        >
                          {t('miles.custom_location')}
                        </button>
                      </div>
                    </div>

                    {destMode === 'store' ? (
                      <div className="space-y-2 min-w-0">
                        <select
                          value={destinationName}
                          onChange={(e) => setDestinationName(e.target.value)}
                          className={`${inputBaseClass} min-w-0 max-w-full cursor-pointer`}
                        >
                          {availableLocations.map((loc) => (
                            <option key={`dest-${loc}`} value={loc}>
                              {formatMilesLocationDisplay(loc)}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={() => detectClosestStore('dest')}
                          disabled={detectingGps !== null}
                          className="min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                        >
                          {detectingGps === 'dest' ? (
                            <RotateCw size={12} className="animate-spin text-emerald-600 shrink-0" />
                          ) : (
                            <LocateFixed size={12} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                          )}
                          <span>{stripInlineEmoji(t('miles.detect_gps_dest'))}</span>
                        </button>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        <input
                          type="text"
                          placeholder={t('miles.custom_place_placeholder')}
                          value={destinationName}
                          onChange={(e) => setDestinationName(e.target.value)}
                          className={inputBaseClass}
                          required
                        />
                        <div className="flex flex-wrap gap-1.5">
                          {customPresets.map((p) => (
                            <button
                              key={`dest-chip-${p.label}`}
                              type="button"
                              onClick={() => {
                                setDestinationName(p.label)
                                if (!purposeNotes) setPurposeNotes(p.note)
                              }}
                              className="min-h-[36px] text-xs font-semibold bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 transition-colors cursor-pointer"
                            >
                              {p.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Route Map Preview */}
              <RouteMap
                originName={originName}
                destinationName={destinationName}
                distanceMiles={isRoundTrip ? distanceMiles * 2 : distanceMiles}
              />

              {/* External Navigation Shortcuts — Create Mode ONLY (Rule #3) */}
              {!editingTrip && (
                <div className="bg-slate-50 dark:bg-slate-800/60 p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-white">
                      <Navigation size={14} className="text-red-600 dark:text-red-400" />
                      <span>{t('miles.launch_navigation')}</span>
                    </div>
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      {t('miles.navigation_desc')}
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-2">
                    <button
                      type="button"
                      disabled={saving}
                      onClick={handleLaunchGoogleMaps}
                      title={t('miles.open_google_maps')}
                      className="min-h-[44px] flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-1.5 py-2 px-1.5 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 rounded-xl text-[11px] sm:text-xs font-bold leading-tight text-center border border-slate-300 dark:border-slate-700 transition-colors active:scale-95 shadow-2xs disabled:opacity-50 cursor-pointer"
                    >
                      {saving ? (
                        <RotateCw size={13} className="animate-spin text-red-600 shrink-0" />
                      ) : (
                        <Navigation size={13} className="text-red-600 dark:text-red-400 shrink-0" />
                      )}
                      <span className="whitespace-nowrap">Google Maps</span>
                    </button>

                    <button
                      type="button"
                      disabled={saving}
                      onClick={handleLaunchAppleMaps}
                      title={t('miles.open_apple_maps')}
                      className="min-h-[44px] flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-1.5 py-2 px-1.5 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 rounded-xl text-[11px] sm:text-xs font-bold leading-tight text-center border border-slate-300 dark:border-slate-700 transition-colors active:scale-95 shadow-2xs disabled:opacity-50 cursor-pointer"
                    >
                      {saving ? (
                        <RotateCw size={13} className="animate-spin text-red-600 shrink-0" />
                      ) : (
                        <MapPin size={13} className="text-slate-600 dark:text-slate-300 shrink-0" />
                      )}
                      <span className="whitespace-nowrap">Apple Maps</span>
                    </button>

                    <button
                      type="button"
                      disabled={saving}
                      onClick={handleLaunchWaze}
                      title={t('miles.open_waze')}
                      className="min-h-[44px] flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-1.5 py-2 px-1.5 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 rounded-xl text-[11px] sm:text-xs font-bold leading-tight text-center border border-slate-300 dark:border-slate-700 transition-colors active:scale-95 shadow-2xs disabled:opacity-50 cursor-pointer"
                    >
                      {saving ? (
                        <RotateCw size={13} className="animate-spin text-red-600 shrink-0" />
                      ) : (
                        <Car size={13} className="text-blue-600 dark:text-blue-400 shrink-0" />
                      )}
                      <span className="whitespace-nowrap">Waze</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Distance & Odometer */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="min-w-0">
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                    {t('miles.distance_miles_label')}
                  </label>
                  <input
                    type="number"
                    inputMode="decimal"
                    step="0.01"
                    min="0.01"
                    value={distanceMiles}
                    onChange={(e) => setDistanceMiles(parseFloat(e.target.value) || 0)}
                    className={`${inputBaseClass} font-bold tabular-nums`}
                    required
                  />
                  <button
                    type="button"
                    onClick={() => void autoCalculateFromMap(originName, destinationName)}
                    disabled={isCalculatingMap}
                    className="mt-1.5 min-h-[36px] px-2 py-1 -ml-2 rounded-lg text-xs font-semibold text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                  >
                    <RefreshCw size={12} className={isCalculatingMap ? 'animate-spin' : ''} />
                    <span>{t('miles.recalculate_map')}</span>
                  </button>
                </div>

                <div className="min-w-0">
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                    {t('miles.odometer_start')}
                  </label>
                  <input
                    type="number"
                    inputMode="decimal"
                    placeholder="45200"
                    value={odometerStart}
                    onChange={(e) => setOdometerStart(e.target.value)}
                    className={`${inputBaseClass} tabular-nums`}
                  />
                </div>

                <div className="min-w-0">
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                    {t('miles.odometer_end')}
                  </label>
                  <input
                    type="number"
                    inputMode="decimal"
                    placeholder="45206"
                    value={odometerEnd}
                    onChange={(e) => setOdometerEnd(e.target.value)}
                    className={`${inputBaseClass} tabular-nums`}
                  />
                </div>
              </div>

              {/* Receipt Scanner (SM TEG Clean Light Card — ZERO Sparkles) */}
              <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-2">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
                  <div className="min-w-0">
                    <p className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                      <Receipt size={14} className="text-red-600 dark:text-red-400 shrink-0" />
                      <span>{t('miles.ai_scan_receipt_btn')}</span>
                    </p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      {t('miles.ai_scan_hint')}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={scanningReceipt}
                    onClick={() => receiptInputRef.current?.click()}
                    className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 disabled:opacity-60 text-slate-800 dark:text-slate-100 text-xs font-bold shadow-2xs transition-colors shrink-0 cursor-pointer"
                  >
                    {scanningReceipt ? (
                      <Loader2 size={14} className="animate-spin text-red-600" />
                    ) : (
                      <UploadCloud size={14} className="text-red-600 dark:text-red-400" />
                    )}
                    <span>
                      {scanningReceipt ? t('miles.ai_scanning_receipt') : t('miles.ai_scan_receipt_btn')}
                    </span>
                  </button>
                  <input
                    ref={receiptInputRef}
                    type="file"
                    accept="image/*,application/pdf"
                    onChange={handleScanReceiptFile}
                    className="hidden"
                  />
                </div>
                {receiptFeedback && (
                  <div
                    className={`px-3 py-2 rounded-xl text-xs font-medium border ${
                      receiptFeedback.ok
                        ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                        : 'bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200'
                    }`}
                  >
                    <div className="font-bold">{receiptFeedback.title}</div>
                    {receiptFeedback.detail && <div className="opacity-90 mt-0.5">{receiptFeedback.detail}</div>}
                  </div>
                )}
              </div>

              {/* Parking & Tolls */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 sm:gap-4">
                <div className="min-w-0">
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                    {t('miles.parking_usd')}
                  </label>
                  <input
                    type="number"
                    inputMode="decimal"
                    step="0.01"
                    min="0"
                    value={parkingAmount}
                    onChange={(e) => setParkingAmount(parseFloat(e.target.value) || 0)}
                    className={`${inputBaseClass} tabular-nums`}
                  />
                </div>
                <div className="min-w-0">
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                    {t('miles.tolls_usd')}
                  </label>
                  <input
                    type="number"
                    inputMode="decimal"
                    step="0.01"
                    min="0"
                    value={tollsAmount}
                    onChange={(e) => setTollsAmount(parseFloat(e.target.value) || 0)}
                    className={`${inputBaseClass} tabular-nums`}
                  />
                </div>
              </div>

              {/* Classification & Purpose Notes */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="min-w-0">
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                    {t('miles.classification')}
                  </label>
                  <select
                    value={purpose}
                    onChange={(e) => setPurpose(e.target.value as 'Business' | 'Personal' | 'Commute')}
                    className={`${inputBaseClass} min-w-0 max-w-full cursor-pointer`}
                  >
                    <option value="Business">{t('miles.purpose_business')}</option>
                    <option value="Personal">{t('miles.purpose_personal')}</option>
                    <option value="Commute">{t('miles.purpose_commute')}</option>
                  </select>
                </div>

                <div className="sm:col-span-2 min-w-0">
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                    {t('miles.notes_details')}
                  </label>
                  <input
                    type="text"
                    placeholder={t('miles.notes_placeholder')}
                    value={purposeNotes}
                    onChange={(e) => setPurposeNotes(e.target.value)}
                    className={inputBaseClass}
                  />
                  <div className="flex flex-wrap items-center gap-1.5 pt-2">
                    <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400">
                      {t('miles.quick_purposes')}
                    </span>
                    {quickPurposeTags.map((tagLabel, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() =>
                          setPurposeNotes((prev) => (prev.trim() ? `${prev.trim()} - ${tagLabel}` : tagLabel))
                        }
                        className="min-h-[36px] text-xs font-semibold bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 transition-colors cursor-pointer"
                      >
                        {tagLabel}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* SM TEG Clean Light Reimbursement Summary Card */}
              <div className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 border-l-4 border-l-emerald-600 rounded-xl p-3.5 sm:p-4 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <span className="text-[11px] uppercase tracking-wider font-bold text-slate-500 dark:text-slate-400">
                    {t('miles.calculated_reimbursement')}
                  </span>
                  <div className="text-2xl font-black text-emerald-700 dark:text-emerald-400 mt-0.5 tabular-nums">
                    ${totalReimbursement.toFixed(2)} USD
                  </div>
                  <div className="text-xs text-slate-600 dark:text-slate-400 tabular-nums mt-0.5">
                    {totalMilesCalculated.toFixed(2)} mi × ${effectiveRate.toFixed(3)}/mi
                    {parkingAmount > 0 ? ` + $${parkingAmount.toFixed(2)} ${t('miles.th_parking')}` : ''}
                    {tollsAmount > 0 ? ` + $${tollsAmount.toFixed(2)} ${t('miles.th_tolls')}` : ''}
                  </div>
                </div>
                <div className="p-2.5 sm:p-3 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 rounded-xl text-emerald-600 dark:text-emerald-400 shrink-0">
                  <DollarSign size={22} className="sm:w-6 sm:h-6" />
                </div>
              </div>
            </div>

            {/* Compact 2-Row Mobile Sticky Footer / Single Flex Row on sm+ — Edit Mode STRICTLY Cancel + Update Trip */}
            {!editingTrip ? (
              <div className="px-3.5 sm:px-5 pt-2.5 sm:pt-3.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:pb-4 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-end gap-2 sm:gap-2.5">
                <button
                  type="submit"
                  disabled={saving}
                  className="w-full sm:w-auto sm:order-3 min-h-[44px] px-5 py-2.5 bg-red-600 hover:bg-red-700 text-white rounded-xl text-sm font-bold shadow-sm flex items-center justify-center gap-2 transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {saving ? <RotateCw size={15} className="animate-spin shrink-0" /> : <CheckCircle size={15} className="shrink-0" />}
                  <span>{t('miles.save_trip')}</span>
                </button>

                <div className="grid grid-cols-2 gap-2 sm:contents">
                  <button
                    type="button"
                    onClick={onClose}
                    disabled={saving}
                    className="sm:order-1 min-w-0 min-h-[44px] px-3 sm:px-4 py-2.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 text-xs sm:text-sm font-semibold text-slate-700 dark:text-slate-200 transition-colors text-center cursor-pointer"
                  >
                    {t('common.cancel')}
                  </button>

                  <button
                    type="button"
                    disabled={saving}
                    onClick={handleSaveAndNavigate}
                    className="sm:order-2 min-w-0 min-h-[44px] px-2.5 sm:px-4 py-2.5 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-900 dark:text-white border border-slate-300 dark:border-slate-700 rounded-xl text-xs sm:text-sm font-bold shadow-2xs flex items-center justify-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    {saving ? (
                      <RotateCw size={14} className="animate-spin text-red-600 shrink-0" />
                    ) : (
                      <Navigation size={14} className="text-red-600 dark:text-red-400 shrink-0" />
                    )}
                    <span className="sm:hidden truncate">{t('miles.start_nav_and_log')}</span>
                    <span className="hidden sm:inline">{stripInlineEmoji(t('miles.save_and_navigate'))}</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="px-3.5 sm:px-5 pt-2.5 sm:pt-3.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:pb-4 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 shrink-0 grid grid-cols-2 sm:flex sm:items-center sm:justify-end gap-2 sm:gap-2.5">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={saving}
                  className="min-w-0 min-h-[44px] px-4 py-2.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 text-sm font-semibold text-slate-700 dark:text-slate-200 transition-colors text-center cursor-pointer"
                >
                  {t('common.cancel')}
                </button>

                <button
                  type="submit"
                  disabled={saving}
                  className="min-w-0 min-h-[44px] px-4 sm:px-5 py-2.5 bg-red-600 hover:bg-red-700 text-white rounded-xl text-sm font-bold shadow-sm flex items-center justify-center gap-1.5 sm:gap-2 transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {saving ? <RotateCw size={15} className="animate-spin shrink-0" /> : <CheckCircle size={15} className="shrink-0" />}
                  <span className="truncate">{t('miles.btn_update_trip')}</span>
                </button>
              </div>
            )}
          </form>
        </motion.div>
      </div>
    </AnimatePresence>,
    document.body
  )
}
