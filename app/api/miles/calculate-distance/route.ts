/**
 * @module api/miles/calculate-distance/route
 * @description API route to automatically calculate realistic driving distances between store pairs using map coordinates and traffic-evasion median routing logic.
 * @businessRules
 * - Uses store coordinates (latitude, longitude) and addresses from the 'stores' table.
 * - Applies a balanced route model ("ni la más larga ni la más corta") to reflect real supervisor driving detours to evade LA traffic.
 * - Queries `store_distances` first, then OSRM real driving route (`router.project-osrm.org`, 4s timeout), falling back to Haversine `1.10x` highway calibration (zero restricted Google Distance Matrix calls).
 * @dataFlow Client GET request -> Stores DB / OSRM Driving Route / Haversine -> Calculated distance JSON.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { CANONICAL_STORE_COORDINATES, haversineDistanceMiles, normalizeStoreName } from '@/lib/store-coordinates'

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
  if (!auth.authorized) return auth.response!

  try {
    const { searchParams } = new URL(req.url)
    const origin = searchParams.get('origin')
    const destination = searchParams.get('destination')

    if (!origin || !destination) {
      return NextResponse.json(
        { error: 'Origen y destino son requeridos (origin, destination)' },
        { status: 400 }
      )
    }

    if (origin.trim().toLowerCase() === destination.trim().toLowerCase()) {
      return NextResponse.json({
        success: true,
        origin,
        destination,
        distance_miles: 0,
        route_type: 'same_location',
        notes: 'Misma ubicación'
      })
    }

    const supabase = await getSupabaseAdminClient()

    const { data: dbStores } = await supabase
      .from('stores')
      .select('name, address, city, state, zip_code, latitude, longitude')
      .eq('is_active', true)

    const storeMap: Record<string, { lat: number; lng: number; address: string }> = {}

    // Populate from CANONICAL_STORE_COORDINATES
    Object.entries(CANONICAL_STORE_COORDINATES).forEach(([key, loc]) => {
      const fullAddr = `${loc.address}, ${loc.city}, ${loc.state} ${loc.zip_code}`.trim()
      storeMap[key] = { lat: loc.lat, lng: loc.lng, address: fullAddr }
      if (loc.shortName && loc.shortName !== key) {
        storeMap[loc.shortName] = storeMap[key]
      }
    })

    if (dbStores && dbStores.length > 0) {
      dbStores.forEach(s => {
        const fullName = s.name.startsWith('Tacos Gavilan') ? s.name : `Tacos Gavilan ${s.name}`
        if (s.latitude && s.longitude) {
          const fullAddr = `${s.address || ''}, ${s.city || ''}, ${s.state || 'CA'} ${s.zip_code || ''}`.trim()
          storeMap[fullName] = {
            lat: Number(s.latitude),
            lng: Number(s.longitude),
            address: fullAddr
          }
          const shortName = s.name.replace(/^Tacos Gavilan\s+/i, '').trim()
          if (shortName && shortName !== fullName) {
            storeMap[shortName] = storeMap[fullName]
          }
        }
      })
    }

    const normOrig = normalizeStoreName(origin)
    const normDest = normalizeStoreName(destination)

    const findInfo = (name: string) => {
      if (storeMap[name]) return storeMap[name]
      const lower = name.toLowerCase().trim()
      for (const [k, v] of Object.entries(storeMap)) {
        if (k.toLowerCase().trim() === lower) return v
      }
      const c = CANONICAL_STORE_COORDINATES[name] || CANONICAL_STORE_COORDINATES[normalizeStoreName(name)]
      if (c) {
        return {
          lat: c.lat,
          lng: c.lng,
          address: `${c.address}, ${c.city}, ${c.state} ${c.zip_code}`
        }
      }
      return null
    }

    const origInfo = findInfo(normOrig) || findInfo(origin)
    const destInfo = findInfo(normDest) || findInfo(destination)

    // 1. Consultar primero store_distances para devolver la distancia oficial calibrada de carretera
    const candidateOrigins = Array.from(new Set([normOrig, origin].map(s => s.trim()).filter(Boolean)))
    const candidateDests = Array.from(new Set([normDest, destination].map(s => s.trim()).filter(Boolean)))
    const { data: dbDist } = await supabase
      .from('store_distances')
      .select('distance_miles, notes')
      .in('origin_name', candidateOrigins)
      .in('destination_name', candidateDests)
      .limit(1)

    if (dbDist && dbDist.length > 0 && Number(dbDist[0].distance_miles) > 0) {
      return NextResponse.json({
        success: true,
        origin,
        destination,
        distance_miles: Number(dbDist[0].distance_miles),
        route_type: 'store_distances_matrix',
        notes: dbDist[0].notes || 'Matriz oficial de distancias de carretera calibradas'
      })
    }

    let distanceMiles = 0
    let routeMethod = 'median_traffic_evasion'
    let notes = 'Ruta intermedia balanceada (evasión de tráfico)'

    if (origInfo?.lat && origInfo?.lng && destInfo?.lat && destInfo?.lng) {
      try {
        const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${origInfo.lng},${origInfo.lat};${destInfo.lng},${destInfo.lat}?overview=false`
        const osrmRes = await fetch(osrmUrl, { signal: AbortSignal.timeout(4000) })
        if (osrmRes.ok) {
          const osrmData = await osrmRes.json()
          const meters = Number(osrmData?.routes?.[0]?.distance)
          if (osrmData?.code === 'Ok' && Number.isFinite(meters) && meters > 0) {
            const baseMiles = meters / 1609.34
            distanceMiles = parseFloat((baseMiles * 1.05).toFixed(2))
            routeMethod = 'osrm_driving_route'
            notes = `Calculado via ruta real OSRM (${baseMiles.toFixed(2)} mi directas)`
          }
        }
      } catch (errOsrm) {
        console.warn('OSRM driving route call failed, falling back to Haversine median formula:', errOsrm)
      }
    }

    if (distanceMiles <= 0) {
      if (origInfo?.lat && destInfo?.lat) {
        const directMiles = haversineDistanceMiles(origInfo.lat, origInfo.lng, destInfo.lat, destInfo.lng)
        distanceMiles = parseFloat((directMiles * 1.10).toFixed(2))
        routeMethod = 'haversine_highway_calibrated'
        notes = `Calculado por Mapa IA (Calibración Carretera 1.10x)`
      } else {
        distanceMiles = 4.5
        routeMethod = 'estimated_default'
        notes = 'Estimación estándar de recorrido entre sucursales'
      }
    }

    return NextResponse.json({
      success: true,
      origin,
      destination,
      distance_miles: distanceMiles,
      route_type: routeMethod,
      notes
    })
  } catch (err: any) {
    console.error('Error in GET /api/miles/calculate-distance:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
