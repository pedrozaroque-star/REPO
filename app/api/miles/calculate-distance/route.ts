/**
 * @module api/miles/calculate-distance/route
 * @description API route para calcular distancias calibradas entre sucursales de Tacos Gavilan
 *              delegando al motor unificado `lib/miles-sync-engine.ts` (`resolveCanonicalDistance`).
 * @businessRules
 * - Acceso autorizado: `admin`, `administrador`, `supervisor`, `regional_manager`.
 * - Rechaza estrictamente ubicaciones prohibidas ("Oficina Corporativa").
 * - Prioridad estricta:
 *   1. `store_distances` bidireccional (`A→B` y `B→A`, coincidencia exacta y normalizada insensible a mayúsculas).
 *   2. Ruta real de carretera OSRM (`router.project-osrm.org`, `AbortSignal.timeout(4_000)`).
 *   3. Respaldo Haversine calibrado a carretera `× 1.10`.
 *   4. Respaldo estándar `4.5 mi`.
 * @dataFlow Client GET request -> `verifyStaffAuth` -> `resolveCanonicalDistance` -> JSON response.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  MILES_ALLOWED_ROLES,
  isOfficialCatalogLocationName,
  resolveCanonicalDistance,
} from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ALLOWED_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

  try {
    const { searchParams } = new URL(req.url)
    const origin = searchParams.get('origin')?.trim() || ''
    const destination = searchParams.get('destination')?.trim() || ''

    if (!origin || !destination) {
      return NextResponse.json(
        { error: 'Origen y destino son requeridos (origin, destination)' },
        { status: 400 }
      )
    }

    if (!isOfficialCatalogLocationName(origin) || !isOfficialCatalogLocationName(destination)) {
      return NextResponse.json(
        { error: 'Ubicación no autorizada para cálculo de distancia.' },
        { status: 400 }
      )
    }

    const result = await resolveCanonicalDistance(supabaseAdmin, origin, destination)

    return NextResponse.json({
      success: true,
      origin,
      destination,
      distance_miles: result.distanceMiles,
      route_type: result.routeType,
      notes: result.notes,
    })
  } catch (err: any) {
    console.error('Error in GET /api/miles/calculate-distance:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
