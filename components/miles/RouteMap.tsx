'use client'

/**
 * @module components/miles/RouteMap
 * @description Componente de mapa interactivo que muestra la ruta real de manejo (calles/freeways)
 *              entre origen y destino en el módulo MilesIQ usando Google Maps JS API + geometría OSRM.
 * @businessRules
 * - Muestra marcador verde (A: origen) y rojo (B: destino) con etiquetas limpias sin prefijos redundantes.
 * - Preserva estrictamente las 3 protecciones anti-pines duplicados (`renderIdRef`, `clearOverlays()`,
 *   y limpieza en `useEffect`) para evitar marcadores fantasma al cambiar selección rápidamente.
 * - Utiliza coincidencia exacta o normalizada (`normalizeStoreName`) — jamás `.includes()` parcial que
 *   provoque coincidencias falsas al teclear ubicaciones personalizadas.
 * - Aplica debounce (`450ms`) y `AbortController` en llamadas de montaje y OSRM para evitar spam de red.
 * - Si alguna ubicación no corresponde a coordenadas conocidas o es la misma tienda, el mapa se oculta.
 * @dataFlow Props -> fetch `/api/admin/stores/map-key` & `/api/miles/store-coordinates` (merge con canónicas) -> OSRM route -> Google Maps render
 * @notes
 * - [2026-12-03] Mobile UX: barra resumen A → Distancia → B acoplada limpiamente debajo del lienzo del mapa
 *   (cero superposición sobre controles de zoom/atribución de Google Maps en 180px), `w-full overflow-hidden rounded-xl`,
 *   etiqueta compacta `Bodega Central (Vernon)` en UI y `shrink-0 whitespace-nowrap` en la píldora de distancia.
 * - [2026-12-03] Eliminado `.includes()` parcial en `findCoords`, añadido debounce 450ms + `AbortController`,
 *   limpieza de `timeoutId` al desmontar y etiquetas limpias con `formatStoreDisplayName`.
 */

import { useEffect, useRef, useState, useCallback } from 'react'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'
import { CANONICAL_STORE_COORDINATES, normalizeStoreName } from '@/lib/store-coordinates'
import { formatStoreDisplayName } from '@/lib/store-display'

function formatMilesLocationDisplay(name: string): string {
  const trimmed = (name || '').trim()
  if (!trimmed) return ''
  const lower = trimmed.toLowerCase()
  if (lower.includes('bodega central') || lower.includes('5182 malabar') || (lower.includes('bodega') && lower.includes('vernon'))) {
    return 'Bodega Central (Vernon)'
  }
  return formatStoreDisplayName(trimmed) || trimmed
}

interface RouteMapProps {
  originName: string
  destinationName: string
  distanceMiles: number
}

interface StoreCoord {
  lat: number
  lng: number
  address: string
}

const INITIAL_COORDS: Record<string, StoreCoord> = (() => {
  const map: Record<string, StoreCoord> = {}
  Object.entries(CANONICAL_STORE_COORDINATES).forEach(([k, v]) => {
    map[k] = { lat: v.lat, lng: v.lng, address: `${v.address}, ${v.city}, ${v.state} ${v.zip_code}`.trim() }
    if (v.shortName && v.shortName !== k) {
      map[v.shortName] = map[k]
    }
  })
  return map
})()

function buildAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {}
  if (typeof window !== 'undefined') {
    const token = window.localStorage.getItem('teg_token')
    if (token && token !== 'null' && token !== 'undefined') {
      headers['Authorization'] = `Bearer ${token}`
    }
  }
  return headers
}

export default function RouteMap({ originName, destinationName, distanceMiles }: RouteMapProps) {
  const mapRef = useRef<HTMLDivElement>(null)
  const { t } = useLanguage()
  const [apiKey, setApiKey] = useState<string>('')
  const [coordinates, setCoordinates] = useState<Record<string, StoreCoord>>(INITIAL_COORDS)
  const [loadingKey, setLoadingKey] = useState(true)
  const [hasError, setHasError] = useState(false)
  const mapInstanceRef = useRef<any>(null)
  const markersRef = useRef<any[]>([])
  const polylineRef = useRef<any>(null)

  // Fetch API key and store coordinates on mount with AbortController & merge
  useEffect(() => {
    const controller = new AbortController()
    let active = true

    const safeJson = async (url: string) => {
      const timeoutId = setTimeout(() => controller.abort(), 15_000)
      try {
        const res = await fetch(url, {
          credentials: 'include',
          headers: buildAuthHeaders(),
          signal: controller.signal,
        })
        if (!res.ok) return null
        const ct = res.headers.get('content-type') || ''
        if (!ct.includes('application/json')) return null
        return await res.json()
      } finally {
        clearTimeout(timeoutId)
      }
    }

    Promise.all([
      safeJson('/api/admin/stores/map-key'),
      safeJson('/api/miles/store-coordinates'),
    ])
      .then(([keyData, coordData]) => {
        if (!active) return
        if (keyData?.apiKey) {
          setApiKey(keyData.apiKey)
        } else {
          setHasError(true)
        }
        if (coordData?.success && coordData.coordinates && Object.keys(coordData.coordinates).length > 0) {
          setCoordinates((prev) => ({ ...prev, ...coordData.coordinates }))
        }
        setLoadingKey(false)
      })
      .catch((err) => {
        if (!active || err?.name === 'AbortError') return
        console.error('Error loading map data:', err)
        setHasError(true)
        setLoadingKey(false)
      })

    return () => {
      active = false
      controller.abort()
    }
  }, [])

  // Strict exact or canonical normalized lookup — NEVER substring `.includes()`
  const findCoords = useCallback(
    (name: string): StoreCoord | null => {
      const trimmed = (name || '').trim()
      if (!trimmed) return null

      if (coordinates[trimmed]) return coordinates[trimmed]

      const canonical = normalizeStoreName(trimmed)
      if (canonical && coordinates[canonical]) return coordinates[canonical]

      const lowerTrimmed = trimmed.toLowerCase()
      const lowerCanonical = canonical.toLowerCase()

      for (const [key, val] of Object.entries(coordinates)) {
        const lowerKey = key.toLowerCase().trim()
        if (lowerKey === lowerTrimmed || (lowerCanonical && lowerKey === lowerCanonical)) {
          return val
        }
      }
      return null
    },
    [coordinates]
  )

  // Load Google Maps script once
  useEffect(() => {
    if (!apiKey || hasError) return
    const existingScript = document.getElementById('google-maps-script-miles')
    if (!existingScript && !(window as any).google) {
      const script = document.createElement('script')
      script.id = 'google-maps-script-miles'
      script.src = `https://maps.googleapis.com/maps/api/js?key=${apiKey}`
      script.async = true
      script.defer = true
      script.onerror = () => setHasError(true)
      document.head.appendChild(script)
    }
  }, [apiKey, hasError])

  // Fetch OSRM driving route with external AbortController + 10s timeout
  async function fetchOSRMRoute(
    orig: { lat: number; lng: number },
    dest: { lat: number; lng: number },
    outerSignal: AbortSignal
  ): Promise<{ lat: number; lng: number }[]> {
    const reqController = new AbortController()
    const onOuterAbort = () => reqController.abort()
    if (outerSignal.aborted) return []
    outerSignal.addEventListener('abort', onOuterAbort, { once: true })
    const timeoutId = setTimeout(() => reqController.abort(), 10_000)

    try {
      const url = `https://router.project-osrm.org/route/v1/driving/${orig.lng},${orig.lat};${dest.lng},${dest.lat}?overview=full&geometries=geojson`
      const res = await fetch(url, { signal: reqController.signal })
      if (!res.ok) return []
      const data = await res.json()
      if (data.code !== 'Ok' || !data.routes?.[0]?.geometry?.coordinates) return []
      return data.routes[0].geometry.coordinates.map((c: number[]) => ({
        lat: c[1],
        lng: c[0],
      }))
    } catch {
      return []
    } finally {
      clearTimeout(timeoutId)
      outerSignal.removeEventListener('abort', onOuterAbort)
    }
  }

  // Guard #2: Clear all map overlays before redrawing
  function clearOverlays() {
    markersRef.current.forEach((m) => m.setMap(null))
    markersRef.current = []
    if (polylineRef.current) {
      polylineRef.current.setMap(null)
      polylineRef.current = null
    }
  }

  // Guard #1: Track render version to cancel stale async renders
  const renderIdRef = useRef(0)

  // Render the route whenever origin/destination/coordinates change (debounced 450ms)
  useEffect(() => {
    if (!apiKey || hasError || !mapRef.current || Object.keys(coordinates).length === 0) return

    const origTrimmed = (originName || '').trim()
    const destTrimmed = (destinationName || '').trim()
    const origCoord = findCoords(origTrimmed)
    const destCoord = findCoords(destTrimmed)
    if (!origCoord || !destCoord) return
    if (normalizeStoreName(origTrimmed).toLowerCase() === normalizeStoreName(destTrimmed).toLowerCase()) return

    const currentRenderId = ++renderIdRef.current
    const routeController = new AbortController()
    let intervalId: ReturnType<typeof setInterval> | null = null
    let scriptWaitTimeoutId: ReturnType<typeof setTimeout> | null = null

    const tryRender = async () => {
      if (!(window as any).google || routeController.signal.aborted) return
      if (renderIdRef.current !== currentRenderId || !mapRef.current) return

      const google = (window as any).google
      const origLatLng = new google.maps.LatLng(origCoord.lat, origCoord.lng)
      const destLatLng = new google.maps.LatLng(destCoord.lat, destCoord.lng)

      if (!mapInstanceRef.current) {
        mapInstanceRef.current = new google.maps.Map(mapRef.current, {
          center: origLatLng,
          zoom: 12,
          mapTypeControl: false,
          streetViewControl: false,
          fullscreenControl: true,
          zoomControl: true,
          styles: [
            { featureType: 'poi', stylers: [{ visibility: 'off' }] },
            { featureType: 'transit', stylers: [{ visibility: 'simplified' }] },
          ],
        })
      }

      const map = mapInstanceRef.current
      clearOverlays()

      // Real driving street/freeway route from OSRM
      const routePoints = await fetchOSRMRoute(origCoord, destCoord, routeController.signal)

      if (routeController.signal.aborted || renderIdRef.current !== currentRenderId) return

      if (routePoints.length > 0) {
        polylineRef.current = new google.maps.Polyline({
          path: routePoints.map((p) => new google.maps.LatLng(p.lat, p.lng)),
          geodesic: false,
          strokeColor: '#2563eb',
          strokeOpacity: 0.9,
          strokeWeight: 5,
        })
        polylineRef.current.setMap(map)

        const bounds = new google.maps.LatLngBounds()
        routePoints.forEach((p) => bounds.extend(new google.maps.LatLng(p.lat, p.lng)))
        map.fitBounds(bounds, { top: 50, bottom: 50, left: 50, right: 50 })
      } else {
        const bounds = new google.maps.LatLngBounds()
        bounds.extend(origLatLng)
        bounds.extend(destLatLng)
        map.fitBounds(bounds, { top: 50, bottom: 50, left: 50, right: 50 })
      }

      if (routeController.signal.aborted || renderIdRef.current !== currentRenderId) return

      // Ensure no duplicate markers exist before placing A/B pins (preserving polyline)
      markersRef.current.forEach((m) => m.setMap(null))
      markersRef.current = []

      const originMarker = new google.maps.Marker({
        position: origLatLng,
        map,
        title: formatMilesLocationDisplay(origTrimmed),
        icon: {
          path: google.maps.SymbolPath.CIRCLE,
          scale: 10,
          fillColor: '#16a34a',
          fillOpacity: 1,
          strokeColor: '#ffffff',
          strokeWeight: 3,
        },
        label: { text: 'A', color: '#ffffff', fontSize: '11px', fontWeight: 'bold' },
      })

      const destMarker = new google.maps.Marker({
        position: destLatLng,
        map,
        title: formatMilesLocationDisplay(destTrimmed),
        icon: {
          path: google.maps.SymbolPath.CIRCLE,
          scale: 10,
          fillColor: '#dc2626',
          fillOpacity: 1,
          strokeColor: '#ffffff',
          strokeWeight: 3,
        },
        label: { text: 'B', color: '#ffffff', fontSize: '11px', fontWeight: 'bold' },
      })

      markersRef.current = [originMarker, destMarker]
    }

    const startRender = () => {
      if ((window as any).google) {
        void tryRender()
      } else {
        intervalId = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
          if ((window as any).google) {
            if (intervalId) {
              clearInterval(intervalId)
              intervalId = null
            }
            if (scriptWaitTimeoutId) {
              clearTimeout(scriptWaitTimeoutId)
              scriptWaitTimeoutId = null
            }
            void tryRender()
          }
        }, 200)
        scriptWaitTimeoutId = setTimeout(() => {
          if (intervalId) {
            clearInterval(intervalId)
            intervalId = null
          }
        }, 10_000)
      }
    }

    // 450ms debounce so typing/switching rapidly never spams OSRM
    const debounceId = setTimeout(startRender, 450)

    // Guard #3: Full cleanup on dependency change or unmount
    return () => {
      clearTimeout(debounceId)
      if (intervalId) clearInterval(intervalId)
      if (scriptWaitTimeoutId) clearTimeout(scriptWaitTimeoutId)
      routeController.abort()
    }
  }, [apiKey, hasError, coordinates, originName, destinationName, findCoords])

  const origTrimmed = (originName || '').trim()
  const destTrimmed = (destinationName || '').trim()
  const origCoord = findCoords(origTrimmed)
  const destCoord = findCoords(destTrimmed)
  const canShowMap = Boolean(
    origCoord &&
      destCoord &&
      normalizeStoreName(origTrimmed).toLowerCase() !== normalizeStoreName(destTrimmed).toLowerCase()
  )

  if (loadingKey) {
    return (
      <div className="h-[180px] sm:h-[220px] w-full bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-xl flex items-center justify-center">
        <SurpriseLoader size="sm" message={t('miles.loading_map')} className="min-h-0 py-2" />
      </div>
    )
  }

  if (hasError || !canShowMap) {
    if (!canShowMap && !hasError) return null
    return (
      <div className="h-[120px] w-full bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800/50 rounded-xl flex flex-col items-center justify-center gap-1.5 text-center px-4">
        <span className="text-xs text-amber-700 dark:text-amber-400 font-semibold">
          {t('miles.map_unavailable')}
        </span>
      </div>
    )
  }

  const originLabel = formatMilesLocationDisplay(origTrimmed)
  const destLabel = formatMilesLocationDisplay(destTrimmed)

  return (
    <div className="w-full overflow-hidden rounded-xl border border-slate-200 dark:border-slate-700 shadow-2xs bg-white dark:bg-slate-900">
      <div ref={mapRef} className="h-[180px] sm:h-[220px] w-full" />
      {/* Compact light footer bar attached below the map canvas — zero overlap with Google Maps zoom/attribution */}
      <div className="border-t border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 px-2.5 sm:px-3 py-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1.5 sm:gap-2 text-xs">
        <div className="flex items-center justify-between gap-2 min-w-0 sm:contents">
          <div className="flex items-center gap-1.5 min-w-0 flex-1 sm:flex-initial sm:max-w-[40%] sm:order-1">
            <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-emerald-600 text-white text-[10px] font-bold shrink-0">
              A
            </span>
            <span className="font-semibold text-slate-800 dark:text-slate-200 truncate">
              {originLabel}
            </span>
          </div>
          <span className="sm:order-2 bg-red-600 text-white text-[11px] font-bold px-2.5 py-0.5 rounded-full shadow-2xs tabular-nums shrink-0 whitespace-nowrap">
            {Number(distanceMiles || 0).toFixed(1)} mi
          </span>
        </div>
        <div className="flex items-center gap-1.5 min-w-0 sm:max-w-[40%] sm:order-3">
          <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-red-600 text-white text-[10px] font-bold shrink-0">
            B
          </span>
          <span className="font-semibold text-slate-800 dark:text-slate-200 truncate">
            {destLabel}
          </span>
        </div>
      </div>
    </div>
  )
}
