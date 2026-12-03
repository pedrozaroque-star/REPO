/**
 * @module api/miles/settings/route
 * @description API endpoint to fetch and update mileage rates and the canonical 16-location store distance matrix.
 * @businessRules
 * - Acceso `GET`: `admin`, `administrador`, `supervisor`, `regional_manager` (`allowCron: false`).
 * - Acceso `POST` / `DELETE`: exclusivo `admin` / `administrador` (`allowCron: false`).
 * - Catálogo oficial estricto: las 15 sucursales activas + `Bodega Central (Warehouse - 5182 Malabar St, Vernon)` (16 ubicaciones).
 *   Rechaza estrictamente `"Oficina Corporativa"` y ubicaciones fuera de catálogo.
 * - `upsert_distance`: deduplicación direccional (`(A,B)` y `(B,A)` nunca coexisten con valores conflictivos).
 * - `auto_populate_matrix`: orden alfabético determinista y **SOLO inserta pares faltantes** (JAMÁS sobrescribe rutas
 *   de carretera ya calibradas); respaldo Haversine `1.10x` (nunca `1.33x`) y default `4.5 mi`.
 * - `delete_distance` (y `DELETE /api/miles/settings?id=<uuid>`): elimina una ruta por UUID.
 * - Propaga errores DB explícitamente (cero fallbacks silenciosos) y cero `SELECT *`.
 * @dataFlow Client GET/POST/DELETE -> `verifyStaffAuth` -> Supabase (`supervisor_mileage_settings`, `store_distances`) -> JSON.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  CANONICAL_STORE_COORDINATES,
  haversineDistanceMiles,
  isCanonicalStoreLocation,
  normalizeStoreName,
} from '@/lib/store-coordinates'
import {
  DEFAULT_RATE_PER_MILE,
  FALLBACK_DEFAULT_MILES,
  HAVERSINE_HIGHWAY_MULTIPLIER,
  MILES_ADMIN_ROLES,
  MILES_ALLOWED_ROLES,
  OFFICIAL_WAREHOUSE_NAME,
  isOfficialCatalogLocationName,
  isValidUuid,
  normalizeMilesMailbox,
} from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const DISTANCE_COLUMNS = 'id, origin_name, destination_name, distance_miles, notes'

function calculateDirectDistance(
  orig: string,
  dest: string,
  storeMap: Record<string, { lat: number; lng: number }>
): { distance: number; notes: string } {
  const normOrig = normalizeStoreName(orig)
  const normDest = normalizeStoreName(dest)
  if (normOrig.toLowerCase() === normDest.toLowerCase()) {
    return { distance: 0, notes: 'Misma ubicación' }
  }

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

  if (o && d && Number.isFinite(o.lat) && Number.isFinite(o.lng) && Number.isFinite(d.lat) && Number.isFinite(d.lng)) {
    const direct = haversineDistanceMiles(o.lat, o.lng, d.lat, d.lng)
    const miles = parseFloat((direct * HAVERSINE_HIGHWAY_MULTIPLIER).toFixed(2))
    return {
      distance: miles > 0 ? miles : FALLBACK_DEFAULT_MILES,
      notes: 'Calculado por coordenadas calibradas (1.10x carretera)',
    }
  }

  return { distance: FALLBACK_DEFAULT_MILES, notes: 'Estimación estándar entre sucursales' }
}

function makeUndirectedPairKey(a: string, b: string): string {
  const na = normalizeStoreName(a).toLowerCase()
  const nb = normalizeStoreName(b).toLowerCase()
  return na < nb ? `${na}|||${nb}` : `${nb}|||${na}`
}

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ALLOWED_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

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
        .order('destination_name')
        .limit(1000),
    ])

    if (settingsRes.error) {
      return NextResponse.json({ error: settingsRes.error.message }, { status: 500 })
    }
    if (distancesRes.error) {
      return NextResponse.json({ error: distancesRes.error.message }, { status: 500 })
    }

    const currentRate =
      settingsRes.data && settingsRes.data.length > 0
        ? Number(settingsRes.data[0].current_rate_per_mile) || DEFAULT_RATE_PER_MILE
        : DEFAULT_RATE_PER_MILE

    const filteredDistances = (distancesRes.data || []).filter(
      (d: any) =>
        isOfficialCatalogLocationName(d.origin_name) &&
        isOfficialCatalogLocationName(d.destination_name) &&
        isCanonicalStoreLocation(d.origin_name) &&
        isCanonicalStoreLocation(d.destination_name)
    )

    return NextResponse.json({
      success: true,
      rate_per_mile: currentRate,
      distances: filteredDistances,
    })
  } catch (err: any) {
    console.error('Error in GET /api/miles/settings:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ADMIN_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

  try {
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload JSON inválido.' }, { status: 400 })
    }

    const { action, id, rate_per_mile, origin_name, destination_name, distance_miles, notes } = body
    const supabase = supabaseAdmin
    const actorUpdatedBy = normalizeMilesMailbox(auth.user.email) || String(auth.user.id || 'admin')

    if (action === 'update_rate') {
      const parsedRate = Number(rate_per_mile)
      if (rate_per_mile === undefined || !Number.isFinite(parsedRate) || parsedRate <= 0 || parsedRate > 5) {
        return NextResponse.json(
          { error: 'rate_per_mile inválido (debe ser mayor a 0 y menor o igual a 5.00 USD).' },
          { status: 400 }
        )
      }

      const cleanRate = parseFloat(parsedRate.toFixed(3))
      const { data: settings, error: findErr } = await supabase
        .from('supervisor_mileage_settings')
        .select('id')
        .limit(1)

      if (findErr) {
        return NextResponse.json({ error: findErr.message }, { status: 500 })
      }

      if (settings && settings.length > 0) {
        const { error: updErr } = await supabase
          .from('supervisor_mileage_settings')
          .update({
            current_rate_per_mile: cleanRate,
            updated_at: new Date().toISOString(),
            updated_by: actorUpdatedBy,
          })
          .eq('id', settings[0].id)

        if (updErr) {
          return NextResponse.json({ error: updErr.message }, { status: 500 })
        }
      } else {
        const { error: insErr } = await supabase.from('supervisor_mileage_settings').insert({
          current_rate_per_mile: cleanRate,
          updated_by: actorUpdatedBy,
        })
        if (insErr) {
          return NextResponse.json({ error: insErr.message }, { status: 500 })
        }
      }

      return NextResponse.json({ success: true, rate_per_mile: cleanRate })
    }

    if (action === 'upsert_distance') {
      const rawOrig = String(origin_name || '').trim()
      const rawDest = String(destination_name || '').trim()
      const parsedMiles = Number(distance_miles)

      if (!rawOrig || !rawDest || distance_miles === undefined) {
        return NextResponse.json(
          { error: 'Campos requeridos: origin_name, destination_name, distance_miles' },
          { status: 400 }
        )
      }
      if (!Number.isFinite(parsedMiles) || parsedMiles <= 0 || parsedMiles > 500) {
        return NextResponse.json(
          { error: 'distance_miles inválido (debe ser > 0 y <= 500 millas).' },
          { status: 400 }
        )
      }
      if (
        !isOfficialCatalogLocationName(rawOrig) ||
        !isOfficialCatalogLocationName(rawDest) ||
        !isCanonicalStoreLocation(rawOrig) ||
        !isCanonicalStoreLocation(rawDest)
      ) {
        return NextResponse.json(
          {
            error:
              'Solo se permiten las 16 ubicaciones oficiales (15 sucursales activas + Bodega Central Vernon).',
          },
          { status: 400 }
        )
      }

      const normOrig = normalizeStoreName(rawOrig)
      const normDest = normalizeStoreName(rawDest)
      if (normOrig.toLowerCase() === normDest.toLowerCase()) {
        return NextResponse.json(
          { error: 'El origen y destino no pueden ser la misma ubicación.' },
          { status: 400 }
        )
      }

      const cleanMiles = parseFloat(parsedMiles.toFixed(2))
      const cleanNotes = String(notes || '').trim().slice(0, 300)

      // Deduplicación direccional: si ya existe el par (normOrig, normDest) o su inverso (normDest, normOrig),
      // actualizar el registro existente para evitar distancias conflictivas entre A->B y B->A.
      const { data: existingPairs, error: pairErr } = await supabase
        .from('store_distances')
        .select(DISTANCE_COLUMNS)
        .in('origin_name', [normOrig, normDest])
        .in('destination_name', [normOrig, normDest])
        .limit(10)

      if (pairErr) {
        return NextResponse.json({ error: pairErr.message }, { status: 500 })
      }

      const exactMatch = (existingPairs || []).find(
        (r: any) =>
          normalizeStoreName(r.origin_name).toLowerCase() === normOrig.toLowerCase() &&
          normalizeStoreName(r.destination_name).toLowerCase() === normDest.toLowerCase()
      )
      const reverseMatch = (existingPairs || []).find(
        (r: any) =>
          normalizeStoreName(r.origin_name).toLowerCase() === normDest.toLowerCase() &&
          normalizeStoreName(r.destination_name).toLowerCase() === normOrig.toLowerCase()
      )

      const targetRow = exactMatch || reverseMatch
      if (targetRow) {
        const { data: updated, error: updErr } = await supabase
          .from('store_distances')
          .update({
            distance_miles: cleanMiles,
            notes: cleanNotes || targetRow.notes || '',
          })
          .eq('id', targetRow.id)
          .select(DISTANCE_COLUMNS)
          .single()

        if (updErr) {
          return NextResponse.json({ error: updErr.message }, { status: 500 })
        }

        // Si existían ambos sentidos (exacto + reverso), eliminar el reverso duplicado para mantener 1 única fila por par
        if (exactMatch && reverseMatch && reverseMatch.id !== exactMatch.id) {
          await supabase.from('store_distances').delete().eq('id', reverseMatch.id)
        }

        return NextResponse.json({ success: true, distance: updated })
      }

      const [canonOrig, canonDest] = normOrig.localeCompare(normDest, 'es') <= 0 ? [normOrig, normDest] : [normDest, normOrig]

      const { data: upserted, error } = await supabase
        .from('store_distances')
        .upsert(
          {
            origin_name: canonOrig,
            destination_name: canonDest,
            distance_miles: cleanMiles,
            notes: cleanNotes,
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

    if (action === 'delete_distance') {
      const targetId = String(id || '').trim()
      if (!isValidUuid(targetId)) {
        return NextResponse.json({ error: 'ID de ruta inválido (se requiere UUID).' }, { status: 400 })
      }

      const { data: deletedRows, error: delErr } = await supabase
        .from('store_distances')
        .delete()
        .eq('id', targetId)
        .select('id')

      if (delErr) {
        return NextResponse.json({ error: delErr.message }, { status: 500 })
      }
      if (!deletedRows || deletedRows.length === 0) {
        return NextResponse.json({ error: 'Ruta no encontrada en la matriz.' }, { status: 404 })
      }

      return NextResponse.json({ success: true, deleted_id: targetId })
    }

    if (action === 'auto_populate_matrix') {
      const [storesRes, existingMatrixRes] = await Promise.all([
        supabase
          .from('stores')
          .select('id, name, latitude, longitude')
          .eq('is_active', true),
        supabase
          .from('store_distances')
          .select(DISTANCE_COLUMNS)
          .limit(1000),
      ])

      if (storesRes.error) {
        return NextResponse.json({ error: storesRes.error.message }, { status: 500 })
      }
      if (existingMatrixRes.error) {
        return NextResponse.json({ error: existingMatrixRes.error.message }, { status: 500 })
      }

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

      const storeNamesSet = new Set<string>()
      for (const s of storesRes.data || []) {
        if (Number(s.id) === 99 || !isOfficialCatalogLocationName(s.name || '')) continue
        const fullName = normalizeStoreName(String(s.name || ''))
        if (!fullName || fullName === OFFICIAL_WAREHOUSE_NAME || !isCanonicalStoreLocation(fullName)) continue
        storeNamesSet.add(fullName)

        const lat = Number(s.latitude)
        const lng = Number(s.longitude)
        if (Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
          storeMap[fullName] = { lat, lng }
        }
      }

      // Catálogo estricto de 16 ubicaciones ordenado alfabéticamente de forma determinista
      storeNamesSet.add(OFFICIAL_WAREHOUSE_NAME)
      const storeNames = Array.from(storeNamesSet).sort((a, b) => a.localeCompare(b, 'es'))

      // Registrar todos los pares bidireccionales YA existentes para NUNCA sobrescribir rutas calibradas!
      const existingPairKeys = new Set<string>()
      for (const row of existingMatrixRes.data || []) {
        if (
          isOfficialCatalogLocationName(row.origin_name) &&
          isOfficialCatalogLocationName(row.destination_name) &&
          Number(row.distance_miles) > 0
        ) {
          existingPairKeys.add(makeUndirectedPairKey(row.origin_name, row.destination_name))
        }
      }

      const missingRows: {
        origin_name: string
        destination_name: string
        distance_miles: number
        notes: string
      }[] = []

      for (let i = 0; i < storeNames.length; i++) {
        for (let j = i + 1; j < storeNames.length; j++) {
          const orig = storeNames[i]
          const dest = storeNames[j]
          const pairKey = makeUndirectedPairKey(orig, dest)
          if (existingPairKeys.has(pairKey)) continue

          const calc = calculateDirectDistance(orig, dest, storeMap)
          if (calc.distance > 0) {
            missingRows.push({
              origin_name: orig,
              destination_name: dest,
              distance_miles: calc.distance,
              notes: calc.notes,
            })
            existingPairKeys.add(pairKey)
          }
        }
      }

      if (missingRows.length > 0) {
        const { error: insertErr } = await supabase
          .from('store_distances')
          .upsert(missingRows, { onConflict: 'origin_name,destination_name', ignoreDuplicates: true })

        if (insertErr) {
          console.error('Error inserting missing store_distances:', insertErr.message)
          return NextResponse.json({ error: insertErr.message }, { status: 500 })
        }
      }

      const { data: updatedMatrix, error: reloadErr } = await supabase
        .from('store_distances')
        .select(DISTANCE_COLUMNS)
        .order('origin_name')
        .order('destination_name')
        .limit(1000)

      if (reloadErr) {
        return NextResponse.json({ error: reloadErr.message }, { status: 500 })
      }

      const cleanMatrix = (updatedMatrix || []).filter(
        (d: any) =>
          isOfficialCatalogLocationName(d.origin_name) &&
          isOfficialCatalogLocationName(d.destination_name) &&
          isCanonicalStoreLocation(d.origin_name) &&
          isCanonicalStoreLocation(d.destination_name)
      )

      return NextResponse.json({
        success: true,
        inserted_count: missingRows.length,
        preserved_count: cleanMatrix.length - missingRows.length,
        message:
          missingRows.length > 0
            ? `Se completaron ${missingRows.length} par(es) faltante(s) calibrados (1.10x) preservando todas las rutas existentes.`
            : `La matriz de ${storeNames.length} ubicaciones ya está completa (0 pares faltantes; rutas calibradas preservadas).`,
        distances: cleanMatrix,
      })
    }

    return NextResponse.json({ error: 'Acción no válida' }, { status: 400 })
  } catch (err: any) {
    console.error('Error in POST /api/miles/settings:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ADMIN_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

  try {
    const { searchParams } = new URL(req.url)
    const targetId = searchParams.get('id')?.trim() || ''
    if (!isValidUuid(targetId)) {
      return NextResponse.json({ error: 'ID de ruta inválido (se requiere UUID).' }, { status: 400 })
    }

    const { data: deletedRows, error: delErr } = await supabaseAdmin
      .from('store_distances')
      .delete()
      .eq('id', targetId)
      .select('id')

    if (delErr) {
      return NextResponse.json({ error: delErr.message }, { status: 500 })
    }
    if (!deletedRows || deletedRows.length === 0) {
      return NextResponse.json({ error: 'Ruta no encontrada en la matriz.' }, { status: 404 })
    }

    return NextResponse.json({ success: true, deleted_id: targetId })
  } catch (err: any) {
    console.error('Error in DELETE /api/miles/settings:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
