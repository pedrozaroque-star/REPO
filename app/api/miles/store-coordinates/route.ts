/**
 * @module api/miles/store-coordinates/route
 * @description API endpoint que retorna las coordenadas geográficas de las 15 tiendas activas
 *              y la Bodega Central (16 ubicaciones oficiales) para pintar marcadores en el mapa de MilesIQ.
 * @businessRules
 * - Acceso autorizado: `admin`, `administrador`, `supervisor`, `regional_manager` (`allowCron: false`).
 * - Las coordenadas provienen primero del diccionario canónico `CANONICAL_STORE_COORDINATES` y se actualizan
 *   con coordenadas vivas de `public.stores` normalizadas estrictamente con `normalizeStoreName`.
 * - Catálogo estricto de 16 ubicaciones: 15 sucursales + Bodega Central (5182 Malabar St, Vernon).
 *   Rechaza `"Oficina Corporativa"`, números `#` y ubicaciones fuera de catálogo.
 * @dataFlow Client GET -> `verifyStaffAuth` -> Supabase `stores` -> merge canónico -> JSON response.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  CANONICAL_STORE_COORDINATES,
  isCanonicalStoreLocation,
  normalizeStoreName,
} from '@/lib/store-coordinates'
import {
  MILES_ALLOWED_ROLES,
  isOfficialCatalogLocationName,
} from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ALLOWED_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

  try {
    const supabase = supabaseAdmin

    const { data: dbStores, error: dbErr } = await supabase
      .from('stores')
      .select('id, name, address, city, state, zip_code, latitude, longitude')
      .eq('is_active', true)

    if (dbErr) {
      console.error('Error querying stores in GET /api/miles/store-coordinates:', dbErr.message)
      return NextResponse.json({ error: dbErr.message }, { status: 500 })
    }

    // Base canonical coordinates (estrictamente las 16 ubicaciones oficiales)
    const coordinates: Record<string, { lat: number; lng: number; address: string }> = {}

    Object.entries(CANONICAL_STORE_COORDINATES).forEach(([key, loc]) => {
      if (!isOfficialCatalogLocationName(key)) return
      const fullAddr = `${loc.address}, ${loc.city}, ${loc.state} ${loc.zip_code}`.trim()
      coordinates[key] = { lat: loc.lat, lng: loc.lng, address: fullAddr }
      if (loc.shortName && loc.shortName !== key) {
        coordinates[loc.shortName] = coordinates[key]
      }
    })

    // Merge/Override con datos vivos de `stores` filtrados y normalizados al catálogo oficial de 16 ubicaciones
    for (const s of dbStores || []) {
      const rawName = String(s.name || '').trim()
      if (!rawName || !isOfficialCatalogLocationName(rawName) || !isCanonicalStoreLocation(rawName)) {
        continue
      }
      const lat = Number(s.latitude)
      const lng = Number(s.longitude)
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) continue

      const canonicalKey = normalizeStoreName(rawName)
      const canonEntry = CANONICAL_STORE_COORDINATES[canonicalKey]
      const fullAddr =
        s.address
          ? `${s.address}, ${s.city || canonEntry?.city || ''}, ${s.state || 'CA'} ${s.zip_code || ''}`.trim()
          : canonEntry
            ? `${canonEntry.address}, ${canonEntry.city}, ${canonEntry.state} ${canonEntry.zip_code}`.trim()
            : canonicalKey

      coordinates[canonicalKey] = { lat, lng, address: fullAddr }
      if (canonEntry?.shortName && canonEntry.shortName !== canonicalKey) {
        coordinates[canonEntry.shortName] = coordinates[canonicalKey]
      }
    }

    return NextResponse.json({ success: true, coordinates })
  } catch (err: any) {
    console.error('Error in GET /api/miles/store-coordinates:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
