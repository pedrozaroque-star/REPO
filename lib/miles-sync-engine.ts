/**
 * @module lib/miles-sync-engine
 * @description Motor unificado y autoritativo del ecosistema MilesIQ ↔ Inspecciones para Tacos Gavilan.
 *              Centraliza el cálculo calibrado de distancias entre sucursales, la resolución de la última
 *              ubicación conocida del supervisor en el día laboral de California (6:00 AM–5:59 AM),
 *              la inserción atómica libre de condiciones de carrera vía RPC PostgreSQL
 *              (`public.insert_mileage_trip_atomic`), y la sincronización en tiempo real (Case A) y
 *              reconciliación masiva diaria (Case B) de inspecciones hacia `supervisor_mileage_trips`.
 *
 * @businessRules
 * - **Día laboral California (`America/Los_Angeles`)**: inicia `06:00 AM` y termina `05:59 AM` del día siguiente.
 *   Las horas `12:00 AM–05:59 AM` se normalizan a minutos `1440..1799` (`m < 360 ? m + 1440 : m`) para
 *   ordenamiento cronológico y deduplicación sin fallos al cruzar medianoche.
 * - **Regla IRS Commute**: la 1ª visita del día laboral (Casa → Tienda #1) NO genera viaje reembolsable
 *   (`created: false, reason: 'first_visit_commute'`). Jamás arrastra paradas de días anteriores.
 * - **Cero duplicados y cero viajes fantasma (`A → X → B`) con soporte real de re-visitas (`A → B → A`)**:
 *   * En tiempo real (Case A) y check-in GPS: calcula una única última posición conocida hoy (`lastKnown`,
 *     máximo por `created_at` entre `lastTrips[0]` respetando `is_round_trip` y `prevInsps[0]` de hoy).
 *     Si `lastKnown.location === destinationName` aborta de inmediato (`already_at_destination`) sin caer
 *     (*fall-through*) a inspecciones previas viejas.
 *   * En reconciliación masiva (Case B): omite el par `current (A) → next (B)` si ya existe cualquier viaje
 *     con llegada efectiva en `B` dentro de `[current.created_at - 10m, next.created_at + 15m]`; si hubo un
 *     viaje intermedio `A → X` (`X !== B`), usa `X` como origen real (`X → B`).
 * - **Prioridad de distancia calibrada (`1.10x` highway calibrated)**:
 *   1. `store_distances` bidireccional (`A→B` y `B→A`, coincidencia exacta y normalizada).
 *   2. Ruta real de carretera OSRM (`router.project-osrm.org`, `AbortSignal.timeout(4_000)`).
 *   3. Respaldo Haversine calibrado a carretera **`× 1.10`** (*highway calibrated*).
 *   4. Respaldo estándar `4.5 mi` sin coordenadas.
 * - **Catálogo oficial estricto**: 15 sucursales activas + `Bodega Central (Warehouse - 5182 Malabar St, Vernon)`.
 * - **Columnas generadas PostgreSQL**: JAMÁS enviar `mileage_value` ni `total_reimbursement` en `INSERT`/`UPDATE`.
 * - **Contrato contable**: `rate_per_mile` desde `supervisor_mileage_settings` (respaldo `$0.760/mi`),
 *   `purpose = 'Business'`, `status = 'pending'`, `is_round_trip = false`, `supervisor_id` string numérico,
 *   alias `roque@tacosgavilan.com` -> `carlos@tacosgavilan.com`.
 *
 * @dataFlow
 * - Consumido por: `app/api/inspections/_shared.ts`, `app/api/miles/sync-inspections/route.ts`,
 *   `app/api/miles/checkin/route.ts`, `app/api/miles/calculate-distance/route.ts`,
 *   `app/api/miles/settings/route.ts` y `lib/miles-pdf.ts`.
 * - Consulta tablas: `stores`, `users`, `store_distances`, `supervisor_mileage_settings`,
 *   `supervisor_mileage_trips`, `supervisor_inspections` (solo proyecciones escalares explícitas).
 * - Escribe vía RPC: `public.insert_mileage_trip_atomic` (`pg_advisory_xact_lock`, solo `service_role`).
 *
 * @notes
 * - Diseñado bajo `.agents/rules/server-db-protection.md`: cero `SELECT *`, concurrencia acotada `<= 3`,
 *   `AbortSignal.timeout(4_000)` en OSRM, chunking `.in(...) <= 150`.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import {
  CANONICAL_STORE_COORDINATES,
  haversineDistanceMiles,
  normalizeStoreName,
} from '@/lib/store-coordinates'

export const DEFAULT_RATE_PER_MILE = 0.76
export const HAVERSINE_HIGHWAY_MULTIPLIER = 1.1
export const OSRM_TRAFFIC_MULTIPLIER = 1.05
export const FALLBACK_DEFAULT_MILES = 4.5
export const OFFICIAL_WAREHOUSE_NAME = 'Bodega Central (Warehouse - 5182 Malabar St, Vernon)'

export const REALTIME_INSPECTION_PURPOSE_NOTES =
  'Inspección de Calidad (Auto-Sync Inspecciones) [inspection_realtime_autosync]'
export const BULK_INSPECTION_PURPOSE_NOTES =
  'Inspección de Calidad (Auto-Sync Inspecciones) [inspection_bulk_sync]'

export interface StoreCatalogContext {
  storeMap: Map<number, string>
  storeNameToId: Map<string, string>
  coordMap: Map<string, { lat: number; lng: number; address: string }>
}

export interface DistanceMatrixCache {
  byExactPair: Map<string, { distanceMiles: number; notes: string }>
  byNormPair: Map<string, { distanceMiles: number; notes: string }>
}

export interface ResolvedDistance {
  distanceMiles: number
  routeType:
    | 'same_location'
    | 'store_distances_matrix'
    | 'osrm_driving_route'
    | 'haversine_highway_calibrated'
    | 'estimated_default'
  notes: string
}

export interface LastKnownLocationResult {
  location: string
  storeId: string | null
  source: 'trip' | 'inspection'
  createdAt: string
  tripId?: string
  inspectionId?: number
  isRoundTrip?: boolean
}

export interface AtomicTripInsertInput {
  supervisorId: string
  supervisorName: string
  supervisorEmail: string
  tripDate: string
  startTime: string
  originName: string
  destinationName: string
  distanceMiles: number
  ratePerMile?: number
  originType?: string
  originStoreId?: string | null
  destinationType?: string
  destinationStoreId?: string | null
  endTime?: string | null
  isRoundTrip?: boolean
  purpose?: 'Business' | 'Personal' | 'Commute'
  purposeNotes?: string | null
  parkingAmount?: number
  tollsAmount?: number
  status?: string
  checkLastLocation?: boolean
  dedupWindowMinutes?: number
  referenceCreatedAt?: string | null
}

export interface AtomicTripInsertResult {
  inserted: boolean
  reason: string
  tripId?: string
  existingId?: string | null
  mileageValue?: number
  totalReimbursement?: number
  error?: string
}

export interface RealtimeSyncResult {
  created: boolean
  reason:
    | 'created'
    | 'first_visit_commute'
    | 'already_at_destination'
    | 'recent_duplicate'
    | 'same_origin_and_destination'
    | 'pre_launch_window'
    | 'unknown_store'
    | 'error'
  message: string
  tripId?: string
  existingId?: string | null
  originName?: string
  destinationName?: string
  distanceMiles?: number
  origin_name?: string
  destination_name?: string
  distance_miles?: number
  ratePerMile?: number
  totalReimbursement?: number
}

export interface BulkReconcileResult {
  created: number
  skipped: number
  inspectionsCount: number
  trips: Array<{
    id: string
    supervisor_id: string
    supervisor_name: string
    trip_date: string
    start_time: string
    origin_name: string
    destination_name: string
    distance_miles: number
    rate_per_mile: number
    total_reimbursement?: number
    status: string
  }>
  message: string
}

export function normalizeMilesMailbox(raw?: string | null): string {
  const clean = String(raw || '').trim().toLowerCase()
  if (!clean) return ''
  return clean === 'roque@tacosgavilan.com' ? 'carlos@tacosgavilan.com' : clean
}

export function addDaysIso(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split('-').map(Number)
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1, 12, 0, 0, 0))
  dt.setUTCDate(dt.getUTCDate() + delta)
  return dt.toISOString().slice(0, 10)
}

export function parseNumericId(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null
  const num = Number(val)
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

export function formatLaTime12h(date: Date = new Date()): string {
  return date.toLocaleTimeString('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  })
}

/**
 * Convierte una hora ("hh:mm AM/PM" o "HH:mm") o timestamp ISO de respaldo en minutos
 * del día laboral de California (6:00 AM = 360 .. 11:59 PM = 1439 .. 12:32 AM = 1472 .. 05:59 AM = 1799).
 */
export function normalizeBusinessMinutes(
  timeStr?: string | null,
  fallbackIso?: string | null
): number | null {
  const parseClock = (raw: string): number | null => {
    const clean = raw.trim()
    if (!clean) return null
    const m = clean.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i)
    if (!m) return null
    let h = parseInt(m[1], 10)
    const min = parseInt(m[2], 10)
    if (!Number.isFinite(h) || !Number.isFinite(min) || min < 0 || min > 59) return null
    const ap = (m[3] || '').toUpperCase()
    if (ap === 'PM') {
      if (h < 1 || h > 12) return null
      if (h < 12) h += 12
    } else if (ap === 'AM') {
      if (h < 1 || h > 12) return null
      if (h === 12) h = 0
    } else {
      if (h < 0 || h > 23) return null
    }
    const total = h * 60 + min
    return total < 360 ? total + 1440 : total
  }

  if (timeStr) {
    const parsed = parseClock(String(timeStr))
    if (parsed !== null) return parsed
  }

  if (fallbackIso) {
    const dt = new Date(fallbackIso)
    if (!Number.isNaN(dt.getTime())) {
      const laClock = formatLaTime12h(dt)
      return parseClock(laClock)
    }
  }

  return null
}

/**
 * Devuelve la ubicación efectiva donde terminó el supervisor al concluir un viaje:
 * si `is_round_trip` es `true`, el supervisor regresó a `origin_name`; de lo contrario terminó en `destination_name`.
 */
export function getEffectiveTripEndLocation(trip: {
  origin_name?: string | null
  destination_name?: string | null
  is_round_trip?: boolean | null
}): string {
  const raw = trip.is_round_trip ? trip.origin_name : trip.destination_name
  if (!raw || !String(raw).trim()) return ''
  return normalizeStoreName(String(raw))
}

export function isOfficialCatalogLocationName(name: string): boolean {
  const lower = String(name || '').toLowerCase()
  return !lower.includes('corporativa') && !lower.includes('corporate office')
}

export function resolveStoreIdFromLocation(
  locationName: string,
  storeNameToId?: Map<string, string>
): string | null {
  if (!locationName) return null
  const norm = normalizeStoreName(locationName)
  const normLower = norm.toLowerCase().trim()

  if (storeNameToId) {
    const fromDb = storeNameToId.get(normLower) || storeNameToId.get(locationName.toLowerCase().trim())
    if (fromDb) return fromDb
  }

  const canon = CANONICAL_STORE_COORDINATES[norm] || CANONICAL_STORE_COORDINATES[locationName]
  if (canon && typeof canon.id === 'number' && canon.id > 0) {
    return String(canon.id)
  }

  if (normLower.includes('bodega') || normLower.includes('warehouse') || normLower.includes('malabar')) {
    return '99'
  }

  return null
}

export async function fetchCurrentMileageRate(supabase: SupabaseClient): Promise<number> {
  const { data } = await supabase
    .from('supervisor_mileage_settings')
    .select('current_rate_per_mile')
    .limit(1)
  const rate = Number(data?.[0]?.current_rate_per_mile)
  return Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_RATE_PER_MILE
}

export async function loadStoreCatalogContext(supabase: SupabaseClient): Promise<StoreCatalogContext> {
  const storeMap = new Map<number, string>()
  const storeNameToId = new Map<string, string>()
  const coordMap = new Map<string, { lat: number; lng: number; address: string }>()

  for (const [key, loc] of Object.entries(CANONICAL_STORE_COORDINATES)) {
    if (!isOfficialCatalogLocationName(key)) continue
    const normKey = normalizeStoreName(key)
    const entry = {
      lat: loc.lat,
      lng: loc.lng,
      address: `${loc.address}, ${loc.city}, ${loc.state} ${loc.zip_code}`.trim(),
    }
    coordMap.set(normKey.toLowerCase(), entry)
    coordMap.set(key.toLowerCase(), entry)
    if (loc.shortName) coordMap.set(loc.shortName.toLowerCase(), entry)
    if (typeof loc.id === 'number' && loc.id > 0) {
      storeNameToId.set(normKey.toLowerCase(), String(loc.id))
      storeNameToId.set(key.toLowerCase(), String(loc.id))
    }
  }

  const { data: dbStores } = await supabase
    .from('stores')
    .select('id, name, address, city, state, zip_code, latitude, longitude, is_active')
    .eq('is_active', true)

  for (const s of dbStores || []) {
    const rawName = String(s.name || '').trim()
    if (!rawName || !isOfficialCatalogLocationName(rawName)) continue
    const normName = normalizeStoreName(rawName)
    const numId = Number(s.id)
    if (Number.isFinite(numId) && numId > 0) {
      storeMap.set(numId, normName)
      storeNameToId.set(normName.toLowerCase(), String(numId))
      storeNameToId.set(rawName.toLowerCase(), String(numId))
    }
    if (s.latitude != null && s.longitude != null) {
      const lat = Number(s.latitude)
      const lng = Number(s.longitude)
      if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0) {
        const entry = {
          lat,
          lng,
          address: `${s.address || ''}, ${s.city || ''}, ${s.state || 'CA'} ${s.zip_code || ''}`.trim(),
        }
        coordMap.set(normName.toLowerCase(), entry)
        coordMap.set(rawName.toLowerCase(), entry)
        const shortName = rawName.replace(/^Tacos\s+Gavilan\s+/i, '').trim()
        if (shortName) coordMap.set(shortName.toLowerCase(), entry)
      }
    }
  }

  return { storeMap, storeNameToId, coordMap }
}

export async function loadDistanceMatrixCache(supabase: SupabaseClient): Promise<DistanceMatrixCache> {
  const byExactPair = new Map<string, { distanceMiles: number; notes: string }>()
  const byNormPair = new Map<string, { distanceMiles: number; notes: string }>()

  const { data: rows } = await supabase
    .from('store_distances')
    .select('origin_name, destination_name, distance_miles, notes')
    .limit(1000)

  for (const row of rows || []) {
    const dist = Number(row.distance_miles)
    if (!Number.isFinite(dist) || dist <= 0) continue
    const origRaw = String(row.origin_name || '').trim()
    const destRaw = String(row.destination_name || '').trim()
    if (!origRaw || !destRaw) continue
    const info = {
      distanceMiles: parseFloat(dist.toFixed(2)),
      notes: String(row.notes || '').trim() || 'Matriz oficial de distancias de carretera calibradas',
    }
    const oLow = origRaw.toLowerCase()
    const dLow = destRaw.toLowerCase()
    byExactPair.set(`${oLow}|||${dLow}`, info)
    if (!byExactPair.has(`${dLow}|||${oLow}`)) {
      byExactPair.set(`${dLow}|||${oLow}`, info)
    }
    const oNorm = normalizeStoreName(origRaw).toLowerCase()
    const dNorm = normalizeStoreName(destRaw).toLowerCase()
    byNormPair.set(`${oNorm}|||${dNorm}`, info)
    if (!byNormPair.has(`${dNorm}|||${oNorm}`)) {
      byNormPair.set(`${dNorm}|||${oNorm}`, info)
    }
  }

  return { byExactPair, byNormPair }
}

function findCoordsInCatalog(
  name: string,
  catalog?: StoreCatalogContext
): { lat: number; lng: number } | null {
  const clean = String(name || '').trim()
  if (!clean) return null
  const norm = normalizeStoreName(clean)
  const normLow = norm.toLowerCase()
  const rawLow = clean.toLowerCase()

  if (catalog) {
    const hit = catalog.coordMap.get(normLow) || catalog.coordMap.get(rawLow)
    if (hit) return { lat: hit.lat, lng: hit.lng }
  }

  const canon = CANONICAL_STORE_COORDINATES[norm] || CANONICAL_STORE_COORDINATES[clean]
  if (canon && Number.isFinite(canon.lat) && Number.isFinite(canon.lng)) {
    return { lat: canon.lat, lng: canon.lng }
  }

  return null
}

/**
 * Resuelve la distancia oficial de conducción entre dos ubicaciones:
 * 1) `store_distances` BIDIRECCIONAL (match exacto + normalizado en ambos sentidos A→B y B→A).
 * 2) OSRM carretera real (`router.project-osrm.org`, `AbortSignal.timeout(4_000)`).
 * 3) Respaldo Haversine `× 1.10` (*highway calibrated*).
 * 4) Default `4.5 mi`.
 */
export async function resolveCanonicalDistance(
  supabase: SupabaseClient,
  origin: string,
  destination: string,
  opts?: {
    catalog?: StoreCatalogContext
    matrixCache?: DistanceMatrixCache
    skipOsrm?: boolean
  }
): Promise<ResolvedDistance> {
  const rawOrig = String(origin || '').trim()
  const rawDest = String(destination || '').trim()
  const normOrig = normalizeStoreName(rawOrig)
  const normDest = normalizeStoreName(rawDest)

  if (!rawOrig || !rawDest || normOrig.toLowerCase() === normDest.toLowerCase()) {
    return {
      distanceMiles: 0,
      routeType: 'same_location',
      notes: 'Misma ubicación',
    }
  }

  const oRawLow = rawOrig.toLowerCase()
  const dRawLow = rawDest.toLowerCase()
  const oNormLow = normOrig.toLowerCase()
  const dNormLow = normDest.toLowerCase()

  // 1. Buscar en `store_distances` BIDIRECCIONALMENTE (A->B y B->A, exacto + normalizado)
  if (opts?.matrixCache) {
    const hit =
      opts.matrixCache.byExactPair.get(`${oRawLow}|||${dRawLow}`) ||
      opts.matrixCache.byExactPair.get(`${oNormLow}|||${dNormLow}`) ||
      opts.matrixCache.byNormPair.get(`${oNormLow}|||${dNormLow}`)
    if (hit && hit.distanceMiles > 0) {
      return {
        distanceMiles: hit.distanceMiles,
        routeType: 'store_distances_matrix',
        notes: hit.notes,
      }
    }
  } else {
    const candidateNames = Array.from(
      new Set([normOrig, rawOrig, normDest, rawDest].map((s) => s.trim()).filter(Boolean))
    )
    const { data: distRows } = await supabase
      .from('store_distances')
      .select('origin_name, destination_name, distance_miles, notes')
      .in('origin_name', candidateNames)
      .in('destination_name', candidateNames)
      .limit(20)

    const matched = (distRows || []).find((row: any) => {
      const distVal = Number(row?.distance_miles)
      if (!Number.isFinite(distVal) || distVal <= 0) return false
      const ro = String(row.origin_name || '').trim()
      const rd = String(row.destination_name || '').trim()
      const roLow = ro.toLowerCase()
      const rdLow = rd.toLowerCase()
      const roNorm = normalizeStoreName(ro).toLowerCase()
      const rdNorm = normalizeStoreName(rd).toLowerCase()
      return (
        (roLow === oRawLow && rdLow === dRawLow) ||
        (roLow === dRawLow && rdLow === oRawLow) ||
        (roNorm === oNormLow && rdNorm === dNormLow) ||
        (roNorm === dNormLow && rdNorm === oNormLow)
      )
    })

    if (matched) {
      return {
        distanceMiles: parseFloat(Number(matched.distance_miles).toFixed(2)),
        routeType: 'store_distances_matrix',
        notes: String(matched.notes || '').trim() || 'Matriz oficial de distancias de carretera calibradas',
      }
    }
  }

  // Resolver coordenadas (DB stores primero, luego CANONICAL_STORE_COORDINATES)
  const catalog = opts?.catalog || (await loadStoreCatalogContext(supabase))
  const origCoords = findCoordsInCatalog(normOrig, catalog) || findCoordsInCatalog(rawOrig, catalog)
  const destCoords = findCoordsInCatalog(normDest, catalog) || findCoordsInCatalog(rawDest, catalog)

  // 2. OSRM carretera real (con AbortSignal.timeout(4_000))
  if (!opts?.skipOsrm && origCoords && destCoords) {
    try {
      const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${origCoords.lng},${origCoords.lat};${destCoords.lng},${destCoords.lat}?overview=false`
      const osrmRes = await fetch(osrmUrl, { signal: AbortSignal.timeout(4_000) })
      if (osrmRes.ok) {
        const osrmData = await osrmRes.json().catch(() => null)
        const meters = Number(osrmData?.routes?.[0]?.distance)
        if (osrmData?.code === 'Ok' && Number.isFinite(meters) && meters > 0) {
          const baseMiles = meters / 1609.34
          const distanceMiles = parseFloat((baseMiles * OSRM_TRAFFIC_MULTIPLIER).toFixed(2))
          if (distanceMiles > 0) {
            return {
              distanceMiles,
              routeType: 'osrm_driving_route',
              notes: `Calculado vía ruta real OSRM (${baseMiles.toFixed(2)} mi directas)`,
            }
          }
        }
      }
    } catch {
      // Fallback silencioso a Haversine 1.10x
    }
  }

  // 3. Respaldo Haversine calibrado a carretera 1.10x (*highway calibrated*)
  if (origCoords && destCoords) {
    const directMiles = haversineDistanceMiles(
      origCoords.lat,
      origCoords.lng,
      destCoords.lat,
      destCoords.lng
    )
    const calibrated = parseFloat((directMiles * HAVERSINE_HIGHWAY_MULTIPLIER).toFixed(2))
    return {
      distanceMiles: calibrated > 0 ? calibrated : FALLBACK_DEFAULT_MILES,
      routeType: 'haversine_highway_calibrated',
      notes: 'Calculado por Mapa IA (Calibración Carretera 1.10x)',
    }
  }

  // 4. Respaldo estándar sin coordenadas
  return {
    distanceMiles: FALLBACK_DEFAULT_MILES,
    routeType: 'estimated_default',
    notes: 'Estimación estándar de recorrido entre sucursales',
  }
}

/**
 * Resuelve la ÚNICA última ubicación conocida del supervisor en el día laboral `businessDate`
 * comparando por `created_at` su último viaje (`is_round_trip ? origin_name : destination_name`)
 * contra su última inspección previa del mismo día laboral.
 */
export async function resolveLastKnownLocationToday(
  supabase: SupabaseClient,
  params: {
    supervisorId?: string | number | null
    supervisorName?: string | null
    businessDate: string
    excludeInspectionId?: number | null
    catalog?: StoreCatalogContext
  }
): Promise<LastKnownLocationResult | null> {
  const supIdStr =
    params.supervisorId !== undefined && params.supervisorId !== null
      ? String(params.supervisorId).trim()
      : ''
  const numericSupId = parseNumericId(params.supervisorId)
  const supNameClean = String(params.supervisorName || '').trim()

  if (!supIdStr && !supNameClean) return null

  const prevDay = addDaysIso(params.businessDate, -1)
  const nextDay = addDaysIso(params.businessDate, 2)

  let lastTripQuery = supabase
    .from('supervisor_mileage_trips')
    .select('id, origin_name, origin_store_id, destination_name, destination_store_id, is_round_trip, created_at')
    .eq('trip_date', params.businessDate)
    .order('created_at', { ascending: false })
    .limit(1)

  if (supIdStr) {
    lastTripQuery = lastTripQuery.eq('supervisor_id', supIdStr)
  } else {
    lastTripQuery = lastTripQuery.ilike('supervisor_name', `%${supNameClean}%`)
  }

  let lastInspQuery = supabase
    .from('supervisor_inspections')
    .select('id, store_id, inspector_id, inspection_date, created_at')
    .gte('created_at', `${prevDay}T00:00:00.000Z`)
    .lt('created_at', `${nextDay}T00:00:00.000Z`)
    .order('created_at', { ascending: false })
    .limit(10)

  if (numericSupId) {
    lastInspQuery = lastInspQuery.eq('inspector_id', numericSupId)
  } else if (supNameClean) {
    lastInspQuery = lastInspQuery.ilike('supervisor_name', `%${supNameClean}%`)
  }

  if (params.excludeInspectionId) {
    lastInspQuery = lastInspQuery.neq('id', params.excludeInspectionId)
  }

  const [tripRes, inspRes] = await Promise.all([lastTripQuery, lastInspQuery])

  const catalog = params.catalog || (await loadStoreCatalogContext(supabase))

  let tripCandidate: LastKnownLocationResult | null = null
  const lastTrip = tripRes.data?.[0]
  if (lastTrip) {
    const endLocation = getEffectiveTripEndLocation(lastTrip)
    if (endLocation) {
      const storeId =
        (lastTrip.is_round_trip ? lastTrip.origin_store_id : lastTrip.destination_store_id) ||
        resolveStoreIdFromLocation(endLocation, catalog.storeNameToId)
      tripCandidate = {
        location: endLocation,
        storeId: storeId ? String(storeId) : null,
        source: 'trip',
        createdAt: String(lastTrip.created_at || ''),
        tripId: String(lastTrip.id || ''),
        isRoundTrip: Boolean(lastTrip.is_round_trip),
      }
    }
  }

  let inspCandidate: LastKnownLocationResult | null = null
  for (const insp of inspRes.data || []) {
    const bDate = getCaliforniaBusinessDate(insp.created_at || `${insp.inspection_date}T12:00:00Z`)
    if (bDate !== params.businessDate) continue
    const storeName = catalog.storeMap.get(Number(insp.store_id))
    if (!storeName) continue
    inspCandidate = {
      location: storeName,
      storeId: String(insp.store_id),
      source: 'inspection',
      createdAt: String(insp.created_at || `${insp.inspection_date}T12:00:00Z`),
      inspectionId: Number(insp.id),
    }
    break
  }

  if (tripCandidate && inspCandidate) {
    const tripTs = Date.parse(tripCandidate.createdAt)
    const inspTs = Date.parse(inspCandidate.createdAt)
    if (Number.isFinite(inspTs) && (!Number.isFinite(tripTs) || inspTs > tripTs)) {
      return inspCandidate
    }
    return tripCandidate
  }

  return tripCandidate || inspCandidate || null
}

/**
 * Inserta un viaje de millas de forma 100% atómica usando `public.insert_mileage_trip_atomic`
 * (`pg_advisory_xact_lock` por supervisor + fecha, omitiendo estrictamente columnas generadas).
 */
export async function insertMileageTripAtomic(
  supabase: SupabaseClient,
  input: AtomicTripInsertInput
): Promise<AtomicTripInsertResult> {
  const safeEmail = normalizeMilesMailbox(input.supervisorEmail) || 'supervisor@tacosgavilan.com'
  const safeOrigin = normalizeStoreName(input.originName)
  const safeDest = normalizeStoreName(input.destinationName)
  const safeMiles = parseFloat(Math.max(0, Number(input.distanceMiles) || 0).toFixed(2))
  const safeRate =
    Number.isFinite(Number(input.ratePerMile)) && Number(input.ratePerMile) > 0
      ? Number(input.ratePerMile)
      : DEFAULT_RATE_PER_MILE

  const { data, error } = await supabase.rpc('insert_mileage_trip_atomic', {
    p_supervisor_id: String(input.supervisorId).trim(),
    p_supervisor_name: String(input.supervisorName || 'Supervisor').trim(),
    p_supervisor_email: safeEmail,
    p_trip_date: input.tripDate,
    p_start_time: input.startTime,
    p_origin_name: safeOrigin,
    p_destination_name: safeDest,
    p_distance_miles: safeMiles,
    p_rate_per_mile: safeRate,
    p_origin_type: input.originType || 'store',
    p_origin_store_id: input.originStoreId ? String(input.originStoreId) : null,
    p_destination_type: input.destinationType || 'store',
    p_destination_store_id: input.destinationStoreId ? String(input.destinationStoreId) : null,
    p_end_time: input.endTime ?? null,
    p_is_round_trip: Boolean(input.isRoundTrip ?? false),
    p_purpose: input.purpose || 'Business',
    p_purpose_notes: input.purposeNotes ?? null,
    p_parking_amount: Math.max(0, Number(input.parkingAmount) || 0),
    p_tolls_amount: Math.max(0, Number(input.tollsAmount) || 0),
    p_status: input.status || 'pending',
    p_check_last_location: input.checkLastLocation ?? true,
    p_dedup_window_minutes: input.dedupWindowMinutes ?? 60,
    p_reference_created_at: input.referenceCreatedAt ?? null,
  })

  if (error) {
    console.error('❌ [miles-sync-engine] insert_mileage_trip_atomic RPC error:', error.message)
    return {
      inserted: false,
      reason: 'rpc_error',
      error: error.message,
    }
  }

  const res = (data || {}) as Record<string, any>
  return {
    inserted: Boolean(res.inserted),
    reason: String(res.reason || (res.inserted ? 'created' : 'skipped')),
    tripId: res.trip_id ? String(res.trip_id) : undefined,
    existingId: res.existing_id ? String(res.existing_id) : null,
    mileageValue:
      res.mileage_value !== undefined && res.mileage_value !== null
        ? Number(res.mileage_value)
        : undefined,
    totalReimbursement:
      res.total_reimbursement !== undefined && res.total_reimbursement !== null
        ? Number(res.total_reimbursement)
        : undefined,
  }
}

/**
 * Case A — Sincronización en tiempo real al enviar una inspección.
 * - Cero duplicados (aun 3h 20m después de GPS / QuickDrive).
 * - Cero viaje fantasma `A → B` cuando ya existió `A → X → B`.
 * - Soporta re-visitas reales en el mismo día (`A → B → A`) y viajes redondos (`is_round_trip`).
 * - Respeta regla IRS Commute en 1ª visita del día.
 */
export async function syncInspectionToMileageRealtime(
  supabase: SupabaseClient,
  params: {
    supervisorId?: string | number | null
    supervisorName?: string | null
    supervisorEmail?: string | null
    targetStoreId: number | string
    businessDate: string
    currentInspectionId?: number | null
    referenceCreatedAt?: string | null
  }
): Promise<RealtimeSyncResult> {
  try {
    let resolvedSupId =
      params.supervisorId !== undefined && params.supervisorId !== null
        ? String(params.supervisorId).trim()
        : ''
    let resolvedSupName = String(params.supervisorName || '').trim()
    let resolvedEmail = normalizeMilesMailbox(params.supervisorEmail)

    const numericSupId = parseNumericId(resolvedSupId)
    if (numericSupId && (!resolvedEmail || !resolvedSupName)) {
      const { data: uRow } = await supabase
        .from('users')
        .select('full_name, email')
        .eq('id', numericSupId)
        .maybeSingle()
      if (uRow?.full_name && !resolvedSupName) resolvedSupName = String(uRow.full_name).trim()
      if (uRow?.email && !resolvedEmail) resolvedEmail = normalizeMilesMailbox(uRow.email)
    } else if (!resolvedSupId && resolvedSupName) {
      const { data: uRows } = await supabase
        .from('users')
        .select('id, full_name, email')
        .ilike('full_name', `%${resolvedSupName}%`)
        .limit(1)
      if (uRows?.[0]?.id) {
        resolvedSupId = String(uRows[0].id)
        if (!resolvedEmail && uRows[0].email) resolvedEmail = normalizeMilesMailbox(uRows[0].email)
      }
    }

    if (params.businessDate < '2026-09-01' && /estefani|ricardo/i.test(resolvedSupName)) {
      return {
        created: false,
        reason: 'pre_launch_window',
        message: `Supervisor ${resolvedSupName} inicia registro de millas el 1 de Septiembre 2026.`,
      }
    }

    const [ratePerMile, catalog] = await Promise.all([
      fetchCurrentMileageRate(supabase),
      loadStoreCatalogContext(supabase),
    ])

    const targetStoreNum = parseNumericId(params.targetStoreId)
    const destinationName =
      (targetStoreNum ? catalog.storeMap.get(targetStoreNum) : undefined) || ''
    if (!destinationName) {
      return {
        created: false,
        reason: 'unknown_store',
        message: `Sucursal ${params.targetStoreId} no encontrada en catálogo activo.`,
      }
    }

    const lastKnown = await resolveLastKnownLocationToday(supabase, {
      supervisorId: resolvedSupId || numericSupId,
      supervisorName: resolvedSupName,
      businessDate: params.businessDate,
      excludeInspectionId: params.currentInspectionId ?? null,
      catalog,
    })

    // 1ª parada del día laboral (Casa → Tienda #1): commute personal IRS no reembolsable
    if (!lastKnown || !lastKnown.location) {
      return {
        created: false,
        reason: 'first_visit_commute',
        destinationName,
        message: `Primera parada del día en ${destinationName} (traslado desde casa no reembolsable).`,
      }
    }

    const originNorm = normalizeStoreName(lastKnown.location)
    const destNorm = normalizeStoreName(destinationName)

    // El supervisor YA se encontraba en esta sucursal (GPS / QuickDrive / manual / inspección previa):
    // CERO fall-through a inspecciones antiguas!
    if (originNorm.toLowerCase() === destNorm.toLowerCase()) {
      return {
        created: false,
        reason: 'already_at_destination',
        existingId: lastKnown.tripId ?? null,
        originName: originNorm,
        destinationName: destNorm,
        message: `El supervisor ya registraba llegada en ${destNorm} (sin viaje duplicado).`,
      }
    }

    const distRes = await resolveCanonicalDistance(supabase, originNorm, destNorm, { catalog })
    const startTime = formatLaTime12h(
      params.referenceCreatedAt ? new Date(params.referenceCreatedAt) : new Date()
    )

    const originStoreId =
      lastKnown.storeId || resolveStoreIdFromLocation(originNorm, catalog.storeNameToId)
    const destStoreId =
      (targetStoreNum ? String(targetStoreNum) : null) ||
      resolveStoreIdFromLocation(destNorm, catalog.storeNameToId)

    const atomic = await insertMileageTripAtomic(supabase, {
      supervisorId: resolvedSupId || resolvedSupName || 'Supervisor',
      supervisorName: resolvedSupName || 'Supervisor',
      supervisorEmail: resolvedEmail || 'supervisor@tacosgavilan.com',
      tripDate: params.businessDate,
      startTime,
      originType: 'store',
      originStoreId,
      originName: originNorm,
      destinationType: 'store',
      destinationStoreId: destStoreId,
      destinationName: destNorm,
      isRoundTrip: false,
      purpose: 'Business',
      purposeNotes: REALTIME_INSPECTION_PURPOSE_NOTES,
      distanceMiles: distRes.distanceMiles,
      ratePerMile,
      parkingAmount: 0,
      tollsAmount: 0,
      status: 'pending',
      checkLastLocation: true,
      dedupWindowMinutes: 60,
      referenceCreatedAt: params.referenceCreatedAt ?? null,
    })

    if (!atomic.inserted) {
      if (atomic.reason === 'already_at_destination') {
        return {
          created: false,
          reason: 'already_at_destination',
          existingId: atomic.existingId,
          originName: originNorm,
          destinationName: destNorm,
          message: `Llegada a ${destNorm} ya registrada hoy (sin duplicado).`,
        }
      }
      if (atomic.reason === 'recent_duplicate') {
        return {
          created: false,
          reason: 'recent_duplicate',
          existingId: atomic.existingId,
          originName: originNorm,
          destinationName: destNorm,
          message: `Tramo ${originNorm} → ${destNorm} ya registrado en los últimos 60 minutos.`,
        }
      }
      return {
        created: false,
        reason: 'error',
        message: atomic.error || `No se insertó viaje (${atomic.reason}).`,
      }
    }

    const totalReimb =
      atomic.totalReimbursement ?? parseFloat((distRes.distanceMiles * ratePerMile).toFixed(2))

    return {
      created: true,
      reason: 'created',
      tripId: atomic.tripId,
      originName: originNorm,
      destinationName: destNorm,
      distanceMiles: distRes.distanceMiles,
      origin_name: originNorm,
      destination_name: destNorm,
      distance_miles: distRes.distanceMiles,
      ratePerMile,
      totalReimbursement: totalReimb,
      message: `Recorrido auto-guardado: ${originNorm} → ${destNorm} (${distRes.distanceMiles} mi • $${totalReimb.toFixed(2)} USD)`,
    }
  } catch (err: any) {
    console.error('❌ [miles-sync-engine] syncInspectionToMileageRealtime exception:', err?.message || err)
    return {
      created: false,
      reason: 'error',
      message: err?.message || 'Error en sincronización MilesIQ.',
    }
  }
}

/**
 * Case B — Reconciliación masiva diaria de inspecciones hacia MilesIQ.
 * - Protege contra viajes fantasma `A → B` cuando existieron tramos intermedios `A → X → B`.
 * - Si hubo `A → X` (`X !== B`), usa `X` como origen real (`X → B`).
 * - Soporta cruces de medianoche (`11:55 PM → 12:32 AM`) usando timestamps UTC y `normalizeBusinessMinutes`.
 * - Inserta cada viaje faltante vía `insertMileageTripAtomic` (`p_check_last_location: false`).
 */
export async function reconcileInspectionsForDate(
  supabase: SupabaseClient,
  params: {
    businessDate: string
    supervisorId?: string | number | null
    supervisorName?: string | null
  }
): Promise<BulkReconcileResult> {
  const targetDate = params.businessDate
  const prevDay = addDaysIso(targetDate, -1)
  const nextDay = addDaysIso(targetDate, 2)
  const numericSupId = parseNumericId(params.supervisorId)
  const supNameClean = String(params.supervisorName || '').trim()

  const [ratePerMile, catalog, matrixCache] = await Promise.all([
    fetchCurrentMileageRate(supabase),
    loadStoreCatalogContext(supabase),
    loadDistanceMatrixCache(supabase),
  ])

  let inspQuery = supabase
    .from('supervisor_inspections')
    .select('id, store_id, inspector_id, supervisor_name, inspection_date, created_at')
    .gte('created_at', `${prevDay}T00:00:00.000Z`)
    .lt('created_at', `${nextDay}T00:00:00.000Z`)
    .order('created_at', { ascending: true })
    .limit(500)

  if (numericSupId) {
    inspQuery = inspQuery.eq('inspector_id', numericSupId)
  } else if (supNameClean) {
    inspQuery = inspQuery.ilike('supervisor_name', `%${supNameClean}%`)
  }

  const { data: allInspections, error: inspErr } = await inspQuery
  if (inspErr) {
    throw new Error(inspErr.message)
  }

  const dayInspections = (allInspections || []).filter((i: any) => {
    const bDate = getCaliforniaBusinessDate(i.created_at || `${i.inspection_date}T12:00:00Z`)
    return bDate === targetDate
  })

  if (dayInspections.length < 2) {
    return {
      created: 0,
      skipped: 0,
      inspectionsCount: dayInspections.length,
      trips: [],
      message: `Se encontraron ${dayInspections.length} inspecciones en la fecha ${targetDate}. Se necesitan al menos 2 paradas para trazar una ruta entre tiendas.`,
    }
  }

  const inspectorIds = Array.from(
    new Set(
      dayInspections
        .map((i: any) => Number(i.inspector_id))
        .filter((id: number) => Number.isSafeInteger(id) && id > 0)
    )
  )

  const userById = new Map<number, { full_name: string; email: string }>()
  for (let i = 0; i < inspectorIds.length; i += 150) {
    const chunk = inspectorIds.slice(i, i + 150)
    const { data: uRows } = await supabase
      .from('users')
      .select('id, full_name, email')
      .in('id', chunk)
    for (const u of uRows || []) {
      userById.set(Number(u.id), {
        full_name: String(u.full_name || '').trim(),
        email: normalizeMilesMailbox(u.email),
      })
    }
  }

  const { data: existingTripsData, error: tripsErr } = await supabase
    .from('supervisor_mileage_trips')
    .select(
      'id, supervisor_id, supervisor_name, origin_name, destination_name, is_round_trip, start_time, created_at'
    )
    .eq('trip_date', targetDate)
    .limit(1000)

  if (tripsErr) {
    throw new Error(tripsErr.message)
  }

  const existingTrips = existingTripsData || []

  // Agrupar estrictamente por inspector_id (respaldo supervisor_name solo si no hay ID)
  const bySup: Record<string, any[]> = {}
  for (const insp of dayInspections) {
    const uInfo = userById.get(Number(insp.inspector_id))
    const sName = (uInfo?.full_name || insp.supervisor_name || '').trim()
    if (targetDate < '2026-09-01' && /estefani|ricardo/i.test(sName)) continue
    const key = insp.inspector_id ? `id:${insp.inspector_id}` : `name:${sName || 'Supervisor'}`
    if (!bySup[key]) bySup[key] = []
    bySup[key].push(insp)
  }

  const createdTrips: BulkReconcileResult['trips'] = []
  let skipped = 0

  for (const supInsps of Object.values(bySup)) {
    if (supInsps.length < 2) continue

    const sortedInsps = [...supInsps].sort((a, b) => {
      const ta = Date.parse(a.created_at || `${a.inspection_date}T12:00:00Z`)
      const tb = Date.parse(b.created_at || `${b.inspection_date}T12:00:00Z`)
      return ta - tb
    })

    const firstInspectorId = parseNumericId(sortedInsps[0].inspector_id)
    const uInfo = firstInspectorId ? userById.get(firstInspectorId) : undefined
    const supName = (uInfo?.full_name || sortedInsps[0].supervisor_name || 'Supervisor').trim()
    const supEmail = uInfo?.email || 'supervisor@tacosgavilan.com'
    const supIdStr = firstInspectorId ? String(firstInspectorId) : supName

    const knownTrips: Array<{
      origin_name: string
      destination_name: string
      is_round_trip: boolean
      start_time: string | null
      created_at: string | null
    }> = existingTrips
      .filter((t: any) => {
        if (firstInspectorId && String(t.supervisor_id || '').trim() === String(firstInspectorId)) {
          return true
        }
        return (
          supName.length > 0 &&
          String(t.supervisor_name || '').trim().toLowerCase() === supName.toLowerCase()
        )
      })
      .map((t: any) => ({
        origin_name: String(t.origin_name || ''),
        destination_name: String(t.destination_name || ''),
        is_round_trip: Boolean(t.is_round_trip),
        start_time: t.start_time ? String(t.start_time) : null,
        created_at: t.created_at ? String(t.created_at) : null,
      }))

    for (let i = 0; i < sortedInsps.length - 1; i++) {
      const current = sortedInsps[i]
      const next = sortedInsps[i + 1]

      const baseOrigin = catalog.storeMap.get(Number(current.store_id))
      const destName = catalog.storeMap.get(Number(next.store_id))
      if (!baseOrigin || !destName || baseOrigin.toLowerCase() === destName.toLowerCase()) {
        skipped++
        continue
      }

      const tCurrentIso = String(current.created_at || `${current.inspection_date}T12:00:00Z`)
      const tNextIso = String(next.created_at || `${next.inspection_date}T12:00:00Z`)
      const tCurrentMs = Date.parse(tCurrentIso)
      const tNextMs = Date.parse(tNextIso)
      const currentBizMin = normalizeBusinessMinutes(null, tCurrentIso)
      const nextStartTime = formatLaTime12h(new Date(tNextMs))
      const nextBizMin = normalizeBusinessMinutes(nextStartTime, tNextIso)

      const winStartMs = tCurrentMs - 10 * 60_000
      const winEndMs = tNextMs + 15 * 60_000

      // 1. Verificar si CUALQUIER viaje del supervisor ya arribó efectivamente a `destName` en la ventana [current - 10m, next + 15m]
      //    (cubre tanto A->B directo como multi-tramo A->X->B!)
      const arrivalCovered = knownTrips.some((t) => {
        const effectiveDest = getEffectiveTripEndLocation(t).toLowerCase()
        if (effectiveDest !== destName.toLowerCase()) return false

        const tripTs = t.created_at ? Date.parse(t.created_at) : NaN
        if (Number.isFinite(tripTs) && tripTs >= winStartMs && tripTs <= winEndMs) {
          return true
        }

        // Respaldo para viajes manuales retroactivos usando minutos de día laboral LA
        const tripBizMin = normalizeBusinessMinutes(t.start_time, t.created_at)
        if (
          tripBizMin !== null &&
          currentBizMin !== null &&
          nextBizMin !== null &&
          tripBizMin >= currentBizMin - 10 &&
          tripBizMin <= nextBizMin + 15
        ) {
          return true
        }

        return false
      })

      if (arrivalCovered) {
        skipped++
        continue
      }

      // 2. Verificar si existió un viaje intermedio A -> X (X !== destName) entre current y next
      //    para usar X como origen real del tramo faltante (X -> destName)
      let effectiveOrigin = baseOrigin
      let latestIntermediateScore = -Infinity
      for (const t of knownTrips) {
        const effectiveEnd = getEffectiveTripEndLocation(t)
        if (!effectiveEnd || effectiveEnd.toLowerCase() === destName.toLowerCase()) continue
        const tripTs = t.created_at ? Date.parse(t.created_at) : NaN
        if (Number.isFinite(tripTs) && tripTs >= winStartMs && tripTs <= tNextMs) {
          if (tripTs > latestIntermediateScore) {
            latestIntermediateScore = tripTs
            effectiveOrigin = effectiveEnd
          }
        } else {
          const tripBizMin = normalizeBusinessMinutes(t.start_time, t.created_at)
          if (
            tripBizMin !== null &&
            currentBizMin !== null &&
            nextBizMin !== null &&
            tripBizMin >= currentBizMin &&
            tripBizMin <= nextBizMin &&
            tripBizMin > latestIntermediateScore
          ) {
            latestIntermediateScore = tripBizMin
            effectiveOrigin = effectiveEnd
          }
        }
      }

      if (effectiveOrigin.toLowerCase() === destName.toLowerCase()) {
        skipped++
        continue
      }

      // 3. Respaldo anti-duplicado de tramo exacto (±45 min en minutos de día laboral LA)
      const exactDupExists = knownTrips.some((t) => {
        const tOrig = normalizeStoreName(t.origin_name).toLowerCase()
        const tDest = normalizeStoreName(t.destination_name).toLowerCase()
        if (tOrig !== effectiveOrigin.toLowerCase() || tDest !== destName.toLowerCase()) {
          return false
        }
        const existingBizMin = normalizeBusinessMinutes(t.start_time, t.created_at)
        if (nextBizMin !== null && existingBizMin !== null) {
          return Math.abs(nextBizMin - existingBizMin) <= 45
        }
        return true
      })

      if (exactDupExists) {
        skipped++
        continue
      }

      const distRes = await resolveCanonicalDistance(supabase, effectiveOrigin, destName, {
        catalog,
        matrixCache,
      })

      const atomic = await insertMileageTripAtomic(supabase, {
        supervisorId: supIdStr,
        supervisorName: supName,
        supervisorEmail: supEmail,
        tripDate: targetDate,
        startTime: nextStartTime,
        originType: 'store',
        originStoreId: resolveStoreIdFromLocation(effectiveOrigin, catalog.storeNameToId),
        originName: effectiveOrigin,
        destinationType: 'store',
        destinationStoreId: String(next.store_id),
        destinationName: destName,
        isRoundTrip: false,
        purpose: 'Business',
        purposeNotes: BULK_INSPECTION_PURPOSE_NOTES,
        distanceMiles: distRes.distanceMiles,
        ratePerMile,
        parkingAmount: 0,
        tollsAmount: 0,
        status: 'pending',
        checkLastLocation: false,
        dedupWindowMinutes: 60,
        referenceCreatedAt: tNextIso,
      })

      if (atomic.inserted && atomic.tripId) {
        createdTrips.push({
          id: atomic.tripId,
          supervisor_id: supIdStr,
          supervisor_name: supName,
          trip_date: targetDate,
          start_time: nextStartTime,
          origin_name: effectiveOrigin,
          destination_name: destName,
          distance_miles: distRes.distanceMiles,
          rate_per_mile: ratePerMile,
          total_reimbursement: atomic.totalReimbursement,
          status: 'pending',
        })
        knownTrips.push({
          origin_name: effectiveOrigin,
          destination_name: destName,
          is_round_trip: false,
          start_time: nextStartTime,
          created_at: tNextIso,
        })
      } else {
        skipped++
      }
    }
  }

  return {
    created: createdTrips.length,
    skipped,
    inspectionsCount: dayInspections.length,
    trips: createdTrips,
    message:
      createdTrips.length === 0
        ? 'Todas las rutas de las inspecciones de los supervisores activos ya se encuentran registradas en DriveLog.'
        : `Se sincronizaron con éxito ${createdTrips.length} viaje(s) de inspección para el día ${targetDate}.`,
  }
}
