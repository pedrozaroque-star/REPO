/**
 * @module api/miles/store-coordinates/route
 * @description API endpoint que retorna las coordenadas geográficas de las 15 tiendas activas
 *              y la Bodega Central (16 ubicaciones oficiales) para pintar marcadores en el mapa de MilesIQ.
 * @businessRules
 * - Las coordenadas provienen primero de la tabla 'stores' en Supabase.
 * - Si una tienda no tiene coordenadas en DB, se usa el diccionario canónico `CANONICAL_STORE_COORDINATES` como fallback.
 * - Catálogo estricto de 16 ubicaciones: 15 sucursales + Bodega Central (5182 Malabar St, Vernon).
 * @dataFlow Client GET → Supabase stores → merge con fallback → JSON response
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { CANONICAL_STORE_COORDINATES } from '@/lib/store-coordinates'
import { isOfficialCatalogLocationName } from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
  if (!auth.authorized) return auth.response!

  try {
    const supabase = supabaseAdmin

    const { data: dbStores } = await supabase
      .from('stores')
      .select('name, address, city, state, zip_code, latitude, longitude')
      .eq('is_active', true)

    // Base canonical coordinates (16 ubicaciones oficiales)
    const coordinates: Record<string, { lat: number; lng: number; address: string }> = {}

    Object.entries(CANONICAL_STORE_COORDINATES).forEach(([key, loc]) => {
      if (!isOfficialCatalogLocationName(key)) return
      const fullAddr = `${loc.address}, ${loc.city}, ${loc.state} ${loc.zip_code}`.trim()
      coordinates[key] = { lat: loc.lat, lng: loc.lng, address: fullAddr }
      if (loc.shortName && loc.shortName !== key) {
        coordinates[loc.shortName] = coordinates[key]
      }
    })

    // Merge/Override with live DB store data if present
    if (dbStores && dbStores.length > 0) {
      dbStores.forEach(s => {
        if (s.latitude && s.longitude) {
          const fullName = s.name.startsWith('Tacos Gavilan') ? s.name : `Tacos Gavilan ${s.name}`
          const fullAddr = `${s.address || ''}, ${s.city || ''}, ${s.state || 'CA'} ${s.zip_code || ''}`.trim()
          coordinates[fullName] = {
            lat: Number(s.latitude),
            lng: Number(s.longitude),
            address: fullAddr
          }
          const shortName = s.name.replace(/^Tacos Gavilan\s+/i, '').trim()
          if (shortName && shortName !== fullName) {
            coordinates[shortName] = coordinates[fullName]
          }
        }
      })
    }

    return NextResponse.json({ success: true, coordinates })
  } catch (err: any) {
    console.error('Error in GET /api/miles/store-coordinates:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
