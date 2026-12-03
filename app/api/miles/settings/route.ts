/**
 * @module api/miles/settings/route
 * @description API endpoint to fetch and update mileage rates and standard store distance matrix.
 * @businessRules
 * - Default rate per mile is $0.760 (IRS standard reimbursement rate).
 * - Admins can update current rate per mile and manage standard distance estimates between store pairs.
 * - Catálogo oficial estricto: las 15 sucursales activas + `Bodega Central (Warehouse - 5182 Malabar St, Vernon)` (16 ubicaciones).
 * - 'auto_populate_matrix' calcula distancias calibradas con Haversine `1.10x` (*highway calibrated*).
 * @dataFlow Client GET/POST request -> Supabase ('supervisor_mileage_settings', 'store_distances') -> Response JSON.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  CANONICAL_STORE_COORDINATES,
  haversineDistanceMiles,
  normalizeStoreName,
} from '@/lib/store-coordinates'
import {
  DEFAULT_RATE_PER_MILE,
  FALLBACK_DEFAULT_MILES,
  HAVERSINE_HIGHWAY_MULTIPLIER,
  OFFICIAL_WAREHOUSE_NAME,
  isOfficialCatalogLocationName,
} from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const DISTANCE_COLUMNS = 'id, origin_name, destination_name, distance_miles, notes'

function calculateDirectDistance(
  orig: string,
  dest: string,
  storeMap: Record<string, { lat: number; lng: number }>
): { distance: number; notes: string } {
  if (normalizeStoreName(orig).toLowerCase() === normalizeStoreName(dest).toLowerCase()) {
    return { distance: 0, notes: 'Misma ubicación' }
  }

  const normOrig = normalizeStoreName(orig)
  const normDest = normalizeStoreName(dest)
  const o =
    storeMap[normOrig] ||
    storeMap[orig] ||
    (CANONICAL_STORE_COORDINATES[normOrig]
      ? { lat: CANONICAL_STORE_COORDINATES[normOrig].lat, lng: CANONICAL_STORE_COORDINATES[normOrig].lng }
      : null)
  const d =
    storeMap[normDest] ||
    storeMap[dest] ||
    (CANONICAL_STORE_COORDINATES[normDest]
      ? { lat: CANONICAL_STORE_COORDINATES[normDest].lat, lng: CANONICAL_STORE_COORDINATES[normDest].lng }
      : null)

  if (o?.lat && d?.lat) {
    const direct = haversineDistanceMiles(o.lat, o.lng, d.lat, d.lng)
    const miles = parseFloat((direct * HAVERSINE_HIGHWAY_MULTIPLIER).toFixed(2))
    return {
      distance: miles > 0 ? miles : 2.5,
      notes: 'Calculado por Mapa IA (Calibración Carretera 1.10x)',
    }
  }

  return { distance: FALLBACK_DEFAULT_MILES, notes: 'Estimación mapa por defecto' }
}

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
  if (!auth.authorized) return auth.response!

  try {
    const supabase = supabaseAdmin

    const [settingsRes, distancesRes] = await Promise.all([
      supabase
        .from('supervisor_mileage_settings')
        .select('id, current_rate_per_mile, updated_at, updated_by')
        .limit(1),
      supabase
        .from('store_distances')
        .select(DISTANCE_COLUMNS)
        .order('origin_name')
        .limit(1000),
    ])

    const currentRate =
      settingsRes.data && settingsRes.data.length > 0
        ? Number(settingsRes.data[0].current_rate_per_mile) || DEFAULT_RATE_PER_MILE
        : DEFAULT_RATE_PER_MILE

    const filteredDistances = (distancesRes.data || []).filter(
      (d: any) =>
        isOfficialCatalogLocationName(d.origin_name) &&
        isOfficialCatalogLocationName(d.destination_name)
    )

    const defaultDistances = [
      { id: '1', origin_name: 'Tacos Gavilan LA Central', destination_name: 'Tacos Gavilan LA Broadway', distance_miles: 2.9, notes: 'Ruta directa vía Broadway' },
      { id: '2', origin_name: 'Tacos Gavilan LA Central', destination_name: 'Tacos Gavilan Slauson', distance_miles: 6.2, notes: 'Vía Slauson Ave' },
      { id: '3', origin_name: 'Tacos Gavilan Slauson', destination_name: 'Tacos Gavilan Hollywood', distance_miles: 12.5, notes: 'Vía Freeway 101' },
      { id: '4', origin_name: 'Tacos Gavilan LA Broadway', destination_name: 'Tacos Gavilan Slauson', distance_miles: 3.2, notes: 'Vía Broadway y Slauson' },
      { id: '5', origin_name: OFFICIAL_WAREHOUSE_NAME, destination_name: 'Tacos Gavilan LA Central', distance_miles: 4.5, notes: 'Surtido de almacén' },
    ]

    return NextResponse.json({
      success: true,
      rate_per_mile: currentRate,
      distances: filteredDistances.length > 0 ? filteredDistances : defaultDistances,
    })
  } catch (err: any) {
    console.error('Error in GET /api/miles/settings:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: ['admin'], allowCron: false })
  if (!auth.authorized) return auth.response!

  try {
    const body = await req.json()
    const { action, rate_per_mile, origin_name, destination_name, distance_miles, notes, updated_by } = body
    const supabase = supabaseAdmin

    if (action === 'update_rate') {
      if (rate_per_mile === undefined) {
        return NextResponse.json({ error: 'rate_per_mile requerido' }, { status: 400 })
      }

      const { data: settings } = await supabase
        .from('supervisor_mileage_settings')
        .select('id')
        .limit(1)

      if (settings && settings.length > 0) {
        await supabase
          .from('supervisor_mileage_settings')
          .update({
            current_rate_per_mile: Number(rate_per_mile),
            updated_at: new Date().toISOString(),
            updated_by: updated_by || null,
          })
          .eq('id', settings[0].id)
      } else {
        await supabase.from('supervisor_mileage_settings').insert({
          current_rate_per_mile: Number(rate_per_mile),
          updated_by: updated_by || null,
        })
      }

      return NextResponse.json({ success: true, rate_per_mile: Number(rate_per_mile) })
    }

    if (action === 'upsert_distance') {
      if (!origin_name || !destination_name || distance_miles === undefined) {
        return NextResponse.json(
          { error: 'Campos requeridos: origin_name, destination_name, distance_miles' },
          { status: 400 }
        )
      }

      const { data: upserted, error } = await supabase
        .from('store_distances')
        .upsert(
          {
            origin_name: normalizeStoreName(origin_name),
            destination_name: normalizeStoreName(destination_name),
            distance_miles: Number(distance_miles),
            notes: notes || '',
          },
          { onConflict: 'origin_name,destination_name' }
        )
        .select(DISTANCE_COLUMNS)
        .single()

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 })
      }

      return NextResponse.json({ success: true, distance: upserted })
    }

    if (action === 'auto_populate_matrix') {
      const { data: dbStores } = await supabase
        .from('stores')
        .select('id, name, latitude, longitude')
        .eq('is_active', true)

      const storeMap: Record<string, { lat: number; lng: number }> = {}

      Object.entries(CANONICAL_STORE_COORDINATES).forEach(([k, loc]) => {
        if (!isOfficialCatalogLocationName(k)) return
        const norm = normalizeStoreName(k)
        storeMap[norm] = { lat: loc.lat, lng: loc.lng }
        storeMap[k] = storeMap[norm]
        if (loc.shortName && loc.shortName !== k) {
          storeMap[loc.shortName] = storeMap[norm]
        }
      })

      const storeNames: string[] = []

      if (dbStores && dbStores.length > 0) {
        dbStores.forEach((s) => {
          if (Number(s.id) === 99 || !isOfficialCatalogLocationName(s.name || '')) return
          const fullName = normalizeStoreName(String(s.name || ''))
          if (!fullName || fullName === OFFICIAL_WAREHOUSE_NAME) return
          if (!storeNames.includes(fullName)) storeNames.push(fullName)

          if (s.latitude && s.longitude) {
            storeMap[fullName] = { lat: Number(s.latitude), lng: Number(s.longitude) }
            const shortName = String(s.name || '').replace(/^Tacos Gavilan\s+/i, '').trim()
            if (shortName) storeMap[shortName] = storeMap[fullName]
          }
        })
      }

      // Catálogo estricto de 16 ubicaciones: 15 tiendas activas + Bodega Central únicamente
      if (!storeNames.includes(OFFICIAL_WAREHOUSE_NAME)) {
        storeNames.push(OFFICIAL_WAREHOUSE_NAME)
      }

      const upsertRows: {
        origin_name: string
        destination_name: string
        distance_miles: number
        notes: string
      }[] = []

      for (let i = 0; i < storeNames.length; i++) {
        for (let j = i + 1; j < storeNames.length; j++) {
          const orig = storeNames[i]
          const dest = storeNames[j]
          const calc = calculateDirectDistance(orig, dest, storeMap)
          if (calc.distance > 0) {
            upsertRows.push({
              origin_name: orig,
              destination_name: dest,
              distance_miles: calc.distance,
              notes: calc.notes,
            })
          }
        }
      }

      if (upsertRows.length > 0) {
        const { error: upsertErr } = await supabase
          .from('store_distances')
          .upsert(upsertRows, { onConflict: 'origin_name,destination_name' })

        if (upsertErr) {
          console.error('Error upserting store_distances:', upsertErr.message)
          return NextResponse.json({ error: upsertErr.message }, { status: 500 })
        }
      }

      const { data: updatedMatrix } = await supabase
        .from('store_distances')
        .select(DISTANCE_COLUMNS)
        .order('origin_name')
        .limit(1000)

      const cleanMatrix = (updatedMatrix || []).filter(
        (d: any) =>
          isOfficialCatalogLocationName(d.origin_name) &&
          isOfficialCatalogLocationName(d.destination_name)
      )

      return NextResponse.json({
        success: true,
        message: `¡Matriz generada con éxito para ${storeNames.length} ubicaciones y ${upsertRows.length} rutas calibradas (1.10x)!`,
        distances: cleanMatrix.length > 0 ? cleanMatrix : upsertRows,
      })
    }

    return NextResponse.json({ error: 'Acción no válida' }, { status: 400 })
  } catch (err: any) {
    console.error('Error in POST /api/miles/settings:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
