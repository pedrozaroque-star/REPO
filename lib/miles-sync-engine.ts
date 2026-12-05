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
 * - Consumido por: `app/api/inspections/_shared.ts`, `app/api/inspections/submit/route.ts`,
 *   `app/api/inspections/[id]/route.ts`, `app/api/miles/*` y `lib/miles-pdf.ts`.
 * - Consulta tablas: `stores`, `users`, `store_distances`, `supervisor_mileage_settings`,
 *   `supervisor_mileage_trips`, `supervisor_inspections`, `supervisor_store_checkins` (solo proyecciones escalares explícitas).
 * - Escribe vía RPC: `public.insert_mileage_trip_atomic` (`pg_advisory_xact_lock`, solo `service_role`).
 *
 * @notes
 * - Diseñado bajo `.agents/rules/server-db-protection.md`: cero `SELECT *`, concurrencia acotada `<= 3`,
 *   `AbortSignal.timeout(4_000)` en OSRM, chunking `.in(...) <= 150`, propagación explícita de errores DB.
 * - [2026-12-04] Fix crítico check-in GPS: agrega `verifyServerRecordedStopToday` y difiere `recordSupervisorStoreCheckin`
 *   en `syncInspectionToMileageRealtime` hasta después de confirmar el resultado de `insertMileageTripAtomic` (evita envenenar
 *   `supervisor_store_checkins` ante errores transitorios de RPC).
 * - [2026-12-03] Fase 2: centraliza identidad RBAC (`regional_manager` + `administrador`), `supervisor_store_checkins`,
 *   `inspection_id` link + `reconcileInspectionMutationInMilesIQ`, corrige fallback `T20:00:00Z`,
 *   unifica escala de minutos en `reconcileInspectionsForDate`, soporta reconciliación desde 1ª inspección con check-in/viaje previo.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { DecodedToken } from '@/lib/auth-server'
import { getCaliforniaBusinessDate, getCaliforniaTime } from '@/lib/business-date'
import {
  CANONICAL_STORE_COORDINATES,
  haversineDistanceMiles,
  isCanonicalStoreLocation,
  isOfficialCatalogLocationName,
  normalizeStoreName,
} from '@/lib/store-coordinates'

export { isOfficialCatalogLocationName, isCanonicalStoreLocation }

export const DEFAULT_RATE_PER_MILE = 0.76
export const HAVERSINE_HIGHWAY_MULTIPLIER = 1.1
export const OSRM_TRAFFIC_MULTIPLIER = 1.05
export const FALLBACK_DEFAULT_MILES = 4.5
export const OFFICIAL_WAREHOUSE_NAME = 'Bodega Central (Warehouse - 5182 Malabar St, Vernon)'

export const MILES_ALLOWED_ROLES = ['admin', 'administrador', 'supervisor', 'regional_manager']
export const MILES_ADMIN_ROLES = ['admin', 'administrador']
export const MILES_TRIP_STATUSES = [
  'draft',
  'pending',
  'approved',
  'rejected',
  'submitted_hr',
  'paid',
] as const
export type MilesTripStatus = (typeof MILES_TRIP_STATUSES)[number]

export const MILES_TRIP_PURPOSES = ['Business', 'Personal', 'Commute'] as const
export type MilesTripPurpose = (typeof MILES_TRIP_PURPOSES)[number]

export const MILES_TRIP_SCALAR_COLUMNS = [
  'id',
  'supervisor_id',
  'supervisor_name',
  'supervisor_email',
  'trip_date',
  'start_time',
  'end_time',
  'origin_type',
  'origin_store_id',
  'origin_name',
  'destination_type',
  'destination_store_id',
  'destination_name',
  'is_round_trip',
  'purpose',
  'purpose_notes',
  'odometer_start',
  'odometer_end',
  'distance_miles',
  'rate_per_mile',
  'mileage_value',
  'parking_amount',
  'tolls_amount',
  'total_reimbursement',
  'status',
  'hr_submission_id',
  'hr_submitted_at',
  'approved_by',
  'approved_at',
  'rejection_reason',
  'created_at',
  'updated_at',
].join(', ')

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
  locationType?: string | null
  storeId: string | null
  source: 'trip' | 'inspection' | 'checkin'
  createdAt: string
  tripId?: string
  inspectionId?: number
  checkinId?: string
  checkinSource?: string
  isRoundTrip?: boolean
  originName?: string | null
  purposeNotes?: string | null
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
  inspectionId?: number | null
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

export function isMilesAdminRole(user?: DecodedToken | null): boolean {
  if (!user) return false
  const role = String(user.role || user.user_role || '').trim().toLowerCase()
  return role === 'admin' || role === 'administrador'
}

export function escapeIlikePattern(raw: string): string {
  return String(raw || '').replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

export function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function isValidIsoDate(val?: string | null): val is string {
  if (!val || !/^\d{4}-\d{2}-\d{2}$/.test(val)) return false
  const [y, m, d] = val.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0, 0))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

export function isValidUuid(val?: string | null): val is string {
  if (!val) return false
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(val).trim())
}

export function isValidEmail(val?: string | null): boolean {
  const clean = String(val || '').trim()
  if (!clean || clean.length > 254) return false
  return /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(clean)
}

export function computeDateDiffDays(start: string, end: string): number | null {
  if (!isValidIsoDate(start) || !isValidIsoDate(end)) return null
  const [y1, m1, d1] = start.split('-').map(Number)
  const [y2, m2, d2] = end.split('-').map(Number)
  const t1 = Date.UTC(y1, m1 - 1, d1, 12, 0, 0, 0)
  const t2 = Date.UTC(y2, m2 - 1, d2, 12, 0, 0, 0)
  return Math.round((t2 - t1) / 86_400_000) + 1
}

export function isMissingRelationOrColumnError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false
  const code = String(err.code || '').toUpperCase()
  const msg = String(err.message || '').toLowerCase()
  return (
    code === '42P01' ||
    code === '42703' ||
    code === '42883' ||
    code === 'PGRST202' ||
    code === 'PGRST204' ||
    code === 'PGRST205' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table') ||
    msg.includes('could not find the function') ||
    msg.includes('schema cache')
  )
}

export interface AuthorizedSupervisorIdentity {
  uid: string
  numericId: number | null
  email: string
  emailLower: string
  fullName: string
  nameLower: string
  role: string
  isAdmin: boolean
  isRegionalManager: boolean
}

export async function resolveAuthorizedSupervisorIdentity(
  supabase: SupabaseClient,
  user?: DecodedToken | null
): Promise<AuthorizedSupervisorIdentity> {
  if (!user) {
    return {
      uid: '',
      numericId: null,
      email: '',
      emailLower: '',
      fullName: '',
      nameLower: '',
      role: '',
      isAdmin: false,
      isRegionalManager: false,
    }
  }

  const uid = String(user.id || '').trim()
  const numericId = parseNumericId(uid)
  const role = String(user.role || user.user_role || '').trim().toLowerCase()
  const isAdmin = role === 'admin' || role === 'administrador'
  const isRegionalManager = role === 'regional_manager'

  let fullName = String(user.user_metadata?.full_name || '').trim()
  let email = normalizeMilesMailbox(user.email)

  if (numericId) {
    const { data: uRow, error: uErr } = await supabase
      .from('users')
      .select('full_name, email, google_email_connected, role')
      .eq('id', numericId)
      .maybeSingle()
    if (uErr) {
      throw new Error(`Error resolviendo identidad de usuario: ${uErr.message}`)
    }
    if (uRow) {
      if (uRow.full_name) fullName = String(uRow.full_name).trim()
      const dbEmail = normalizeMilesMailbox(uRow.google_email_connected || uRow.email)
      if (dbEmail) email = dbEmail
    }
  }

  return {
    uid,
    numericId,
    email,
    emailLower: email.toLowerCase(),
    fullName,
    nameLower: fullName.toLowerCase(),
    role,
    isAdmin,
    isRegionalManager,
  }
}

export function tripBelongsToSupervisor(
  trip: any,
  ident: Pick<AuthorizedSupervisorIdentity, 'uid' | 'emailLower' | 'nameLower'>
): boolean {
  const supId = String(trip?.supervisor_id || '').trim()
  const supEmail = normalizeMilesMailbox(trip?.supervisor_email)
  const supName = String(trip?.supervisor_name || '').trim().toLowerCase()
  if (ident.uid && supId === ident.uid) return true
  if (ident.emailLower && supEmail === ident.emailLower) return true
  if (ident.nameLower && (supName === ident.nameLower || supId.toLowerCase() === ident.nameLower)) return true
  return false
}

function quotePostgrestFilterVal(raw: string): string {
  return `"${String(raw).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * Construye filtro PostgREST `.or(...)` seguro para restringir consultas de supervisores en SQL
 * (evitando descargar hasta 5,000 filas de todos los supervisores en Node). Retorna `null` para fail-closed.
 */
export function buildSupervisorOwnershipOrFilter(
  ident: Pick<AuthorizedSupervisorIdentity, 'uid' | 'emailLower' | 'fullName'>
): string | null {
  const clauses: string[] = []
  if (ident.uid) {
    clauses.push(`supervisor_id.eq.${quotePostgrestFilterVal(ident.uid)}`)
  }
  if (ident.emailLower) {
    clauses.push(`supervisor_email.ilike.${quotePostgrestFilterVal(escapeIlikePattern(ident.emailLower))}`)
    if (ident.emailLower === 'carlos@tacosgavilan.com') {
      clauses.push(`supervisor_email.ilike.${quotePostgrestFilterVal('roque@tacosgavilan.com')}`)
    }
  }
  if (ident.fullName) {
    clauses.push(`supervisor_name.ilike.${quotePostgrestFilterVal(escapeIlikePattern(ident.fullName))}`)
  }
  return clauses.length > 0 ? clauses.join(',') : null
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
  return getCaliforniaTime(date)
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
 * Respeta `origin_type`/`destination_type` para jamás prefijar `"Tacos Gavilan "` a ubicaciones personalizadas (`custom`/`address`).
 */
export function getEffectiveTripEndLocation(trip: {
  origin_name?: string | null
  destination_name?: string | null
  origin_type?: string | null
  destination_type?: string | null
  is_round_trip?: boolean | null
}): string {
  const raw = trip.is_round_trip ? trip.origin_name : trip.destination_name
  const locType = trip.is_round_trip ? trip.origin_type : trip.destination_type
  if (!raw || !String(raw).trim()) return ''
  const clean = String(raw).trim()
  if (locType && locType !== 'store') return clean
  return normalizeStoreName(clean)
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
  const { data, error } = await supabase
    .from('supervisor_mileage_settings')
    .select('current_rate_per_mile')
    .limit(1)
  if (error) {
    throw new Error(`Error cargando tarifa vigente de millas: ${error.message}`)
  }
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
      if (!storeMap.has(loc.id)) storeMap.set(loc.id, normKey)
      storeNameToId.set(normKey.toLowerCase(), String(loc.id))
      storeNameToId.set(key.toLowerCase(), String(loc.id))
    }
  }

  const { data: dbStores, error: dbStoresErr } = await supabase
    .from('stores')
    .select('id, name, address, city, state, zip_code, latitude, longitude, is_active')
    .eq('is_active', true)

  if (dbStoresErr) {
    throw new Error(`Error cargando catálogo de sucursales: ${dbStoresErr.message}`)
  }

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

  const { data: rows, error } = await supabase
    .from('store_distances')
    .select('origin_name, destination_name, distance_miles, notes')
    .limit(1000)

  if (error) {
    throw new Error(`Error cargando matriz store_distances: ${error.message}`)
  }

  for (const row of rows || []) {
    const dist = Number(row.distance_miles)
    if (!Number.isFinite(dist) || dist <= 0) continue
    const origRaw = String(row.origin_name || '').trim()
    const destRaw = String(row.destination_name || '').trim()
    if (!origRaw || !destRaw) continue
    if (!isOfficialCatalogLocationName(origRaw) || !isOfficialCatalogLocationName(destRaw)) continue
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

  // 1. Buscar en `store_distances` BIDIRECCIONALMENTE (A->B y B->A, exacto + normalizado, insensible a mayúsculas/alias)
  //    Si `matrixCache` no vino precargado, cargamos la matriz (~120 filas) para evitar fallos case-sensitive con `.in(...)`
  //    y propagar errores de DB sin caer silenciosamente en tormentas OSRM.
  const matrixCache = opts?.matrixCache || (await loadDistanceMatrixCache(supabase))
  const hit =
    matrixCache.byExactPair.get(`${oRawLow}|||${dRawLow}`) ||
    matrixCache.byExactPair.get(`${oNormLow}|||${dNormLow}`) ||
    matrixCache.byNormPair.get(`${oNormLow}|||${dNormLow}`)
  if (hit && hit.distanceMiles > 0) {
    return {
      distanceMiles: hit.distanceMiles,
      routeType: 'store_distances_matrix',
      notes: hit.notes,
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
          const baseMiles = meters / 1609.344
          const distanceMiles = parseFloat((baseMiles * OSRM_TRAFFIC_MULTIPLIER).toFixed(2))
          if (distanceMiles > 0) {
            return {
              distanceMiles,
              routeType: 'osrm_driving_route',
              notes: `Calculado vía ruta real OSRM (${baseMiles.toFixed(2)} mi base)`,
            }
          }
        }
      }
    } catch {
      // Fallback a Haversine 1.10x ante indisponibilidad de OSRM externo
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
      notes: 'Calculado por coordenadas calibradas (1.10x carretera)',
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
 * Registra un evento liviano de presencia física del supervisor en `supervisor_store_checkins`
 * para que la 1ª parada del día laboral (incluyendo Bodega Central o visitas sin inspección)
 * persista en BD entre dispositivos/pestañas. Tolera `42P01`/`PGRST205` durante despliegue.
 */
export async function recordSupervisorStoreCheckin(
  supabase: SupabaseClient,
  params: {
    supervisorId: string
    supervisorName?: string | null
    supervisorEmail?: string | null
    businessDate: string
    storeId?: string | null
    storeName: string
    source?: string
    latitude?: number | null
    longitude?: number | null
    checkedInAt?: string | null
  }
): Promise<{ recorded: boolean; tableMissing?: boolean; id?: string }> {
  const supId = String(params.supervisorId || '').trim()
  const normStore = normalizeStoreName(params.storeName)
  if (!supId || !normStore || !isOfficialCatalogLocationName(normStore)) {
    return { recorded: false }
  }

  const source = String(params.source || 'gps_auto').trim() || 'gps_auto'
  const checkedAt = params.checkedInAt || new Date().toISOString()

  // Evitar escribir cada 90s si ya hay un check-in pasivo idéntico en los últimos 10 minutos
  if (source !== 'inspection' && source !== 'quick_drive_modal') {
    const tenMinsAgo = new Date(Date.now() - 10 * 60_000).toISOString()
    const { data: recent, error: recentErr } = await supabase
      .from('supervisor_store_checkins')
      .select('id, store_name, checked_in_at')
      .eq('supervisor_id', supId)
      .eq('business_date', params.businessDate)
      .order('checked_in_at', { ascending: false })
      .limit(1)

    if (recentErr) {
      if (isMissingRelationOrColumnError(recentErr)) {
        return { recorded: false, tableMissing: true }
      }
      throw new Error(`Error leyendo supervisor_store_checkins: ${recentErr.message}`)
    }

    const latest = recent?.[0]
    if (
      latest &&
      normalizeStoreName(String(latest.store_name || '')).toLowerCase() === normStore.toLowerCase() &&
      String(latest.checked_in_at || '') >= tenMinsAgo
    ) {
      return { recorded: false, id: String(latest.id) }
    }
  }

  const latNum = params.latitude !== null && params.latitude !== undefined ? Number(params.latitude) : null
  const lngNum = params.longitude !== null && params.longitude !== undefined ? Number(params.longitude) : null
  const validLat = latNum !== null && Number.isFinite(latNum) && latNum >= -90 && latNum <= 90 ? latNum : null
  const validLng = lngNum !== null && Number.isFinite(lngNum) && lngNum >= -180 && lngNum <= 180 ? lngNum : null

  const { data: inserted, error: insErr } = await supabase
    .from('supervisor_store_checkins')
    .insert({
      supervisor_id: supId,
      supervisor_name: String(params.supervisorName || 'Supervisor').trim(),
      supervisor_email: normalizeMilesMailbox(params.supervisorEmail) || null,
      business_date: params.businessDate,
      store_id: params.storeId ? String(params.storeId) : null,
      store_name: normStore,
      source,
      latitude: validLat,
      longitude: validLng,
      checked_in_at: checkedAt,
    })
    .select('id')
    .single()

  if (insErr) {
    if (isMissingRelationOrColumnError(insErr)) {
      return { recorded: false, tableMissing: true }
    }
    throw new Error(`Error registrando supervisor_store_checkins: ${insErr.message}`)
  }

  return { recorded: true, id: inserted?.id ? String(inserted.id) : undefined }
}

/**
 * Resuelve la ÚNICA última ubicación conocida del supervisor en el día laboral `businessDate`
 * comparando por timestamp su último viaje (`is_round_trip ? origin_name : destination_name`),
 * su última inspección válida no rechazada y su último check-in GPS en `supervisor_store_checkins`.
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
  const escapedName = escapeIlikePattern(supNameClean)

  let lastTripQuery = supabase
    .from('supervisor_mileage_trips')
    .select(
      'id, origin_type, origin_name, origin_store_id, destination_type, destination_name, destination_store_id, is_round_trip, purpose_notes, created_at'
    )
    .eq('trip_date', params.businessDate)
    .neq('status', 'rejected')
    .order('created_at', { ascending: false })
    .limit(1)

  if (supIdStr) {
    lastTripQuery = lastTripQuery.eq('supervisor_id', supIdStr)
  } else {
    lastTripQuery = lastTripQuery.ilike('supervisor_name', `%${escapedName}%`)
  }

  let lastInspQuery = supabase
    .from('supervisor_inspections')
    .select('id, store_id, inspector_id, inspection_date, estatus_admin, created_at')
    .gte('created_at', `${prevDay}T00:00:00.000Z`)
    .lt('created_at', `${nextDay}T00:00:00.000Z`)
    .order('created_at', { ascending: false })
    .limit(100)

  if (numericSupId) {
    lastInspQuery = lastInspQuery.eq('inspector_id', numericSupId)
  } else if (supNameClean) {
    lastInspQuery = lastInspQuery.ilike('supervisor_name', `%${escapedName}%`)
  }

  if (params.excludeInspectionId) {
    lastInspQuery = lastInspQuery.neq('id', params.excludeInspectionId)
  }

  let lastCheckinQuery = supabase
    .from('supervisor_store_checkins')
    .select('id, store_id, store_name, source, checked_in_at, created_at')
    .eq('business_date', params.businessDate)
    .order('checked_in_at', { ascending: false })
    .limit(1)

  if (supIdStr) {
    lastCheckinQuery = lastCheckinQuery.eq('supervisor_id', supIdStr)
  } else {
    lastCheckinQuery = lastCheckinQuery.ilike('supervisor_name', `%${escapedName}%`)
  }

  // Concurrencia estrictamente acotada = 3
  const [tripRes, inspRes, checkinRes] = await Promise.all([
    lastTripQuery,
    lastInspQuery,
    lastCheckinQuery,
  ])

  if (tripRes.error) {
    throw new Error(`Error leyendo último viaje del supervisor: ${tripRes.error.message}`)
  }
  if (inspRes.error) {
    throw new Error(`Error leyendo última inspección del supervisor: ${inspRes.error.message}`)
  }
  if (checkinRes.error && !isMissingRelationOrColumnError(checkinRes.error)) {
    throw new Error(`Error leyendo último check-in del supervisor: ${checkinRes.error.message}`)
  }

  const catalog = params.catalog || (await loadStoreCatalogContext(supabase))
  const candidates: LastKnownLocationResult[] = []

  const lastTrip = tripRes.data?.[0]
  if (lastTrip) {
    const endType = String(
      (lastTrip.is_round_trip ? lastTrip.origin_type : lastTrip.destination_type) || 'store'
    ).trim()
    const origType = String(lastTrip.origin_type || 'store').trim()
    const endLocation = getEffectiveTripEndLocation(lastTrip)
    if (endLocation && isOfficialCatalogLocationName(endLocation)) {
      const storeId =
        (lastTrip.is_round_trip ? lastTrip.origin_store_id : lastTrip.destination_store_id) ||
        (endType === 'store' ? resolveStoreIdFromLocation(endLocation, catalog.storeNameToId) : null)
      candidates.push({
        location: endLocation,
        locationType: endType,
        storeId: storeId ? String(storeId) : null,
        source: 'trip',
        createdAt: String(lastTrip.created_at || ''),
        tripId: String(lastTrip.id || ''),
        isRoundTrip: Boolean(lastTrip.is_round_trip),
        originName: lastTrip.origin_name
          ? origType === 'store'
            ? normalizeStoreName(String(lastTrip.origin_name))
            : String(lastTrip.origin_name).trim()
          : null,
        purposeNotes: lastTrip.purpose_notes ? String(lastTrip.purpose_notes) : null,
      })
    }
  }

  for (const insp of inspRes.data || []) {
    const adminStatus = String(insp.estatus_admin || '').trim().toLowerCase()
    if (adminStatus === 'rechazado') continue
    const bDate = insp.created_at
      ? getCaliforniaBusinessDate(insp.created_at)
      : String(insp.inspection_date || '').trim()
    if (bDate !== params.businessDate) continue
    const storeName = catalog.storeMap.get(Number(insp.store_id))
    if (!storeName || !isOfficialCatalogLocationName(storeName)) continue
    candidates.push({
      location: storeName,
      storeId: String(insp.store_id),
      source: 'inspection',
      createdAt: String(insp.created_at || `${insp.inspection_date}T20:00:00.000Z`),
      inspectionId: Number(insp.id),
    })
    break
  }

  const lastCheckin = !checkinRes.error ? checkinRes.data?.[0] : null
  if (lastCheckin && lastCheckin.store_name) {
    const normCheckinStore = normalizeStoreName(String(lastCheckin.store_name))
    if (normCheckinStore && isOfficialCatalogLocationName(normCheckinStore)) {
      candidates.push({
        location: normCheckinStore,
        storeId:
          lastCheckin.store_id
            ? String(lastCheckin.store_id)
            : resolveStoreIdFromLocation(normCheckinStore, catalog.storeNameToId),
        source: 'checkin',
        createdAt: String(lastCheckin.checked_in_at || lastCheckin.created_at || ''),
        checkinId: String(lastCheckin.id || ''),
        checkinSource: String(lastCheckin.source || 'gps_auto'),
      })
    }
  }

  if (candidates.length === 0) return null

  candidates.sort((a, b) => {
    const ta = Date.parse(a.createdAt)
    const tb = Date.parse(b.createdAt)
    const fa = Number.isFinite(ta) ? ta : 0
    const fb = Number.isFinite(tb) ? tb : 0
    if (fb !== fa) return fb - fa
    // Ante empate exacto de milisegundo, priorizar trip > inspection > checkin
    const rank = (src: LastKnownLocationResult['source']) =>
      src === 'trip' ? 3 : src === 'inspection' ? 2 : 1
    return rank(b.source) - rank(a.source)
  })

  return candidates[0]
}

/**
 * Verifica en servidor (BD autoritativa) si el supervisor realmente registró presencia hoy en `storeName`
 * (vía viaje no rechazado, inspección no rechazada o check-in en `supervisor_store_checkins`).
 * Evita falsificar el commute IRS al rescatar confirmaciones `arrival_toast_confirm` ante check-ins huérfanos.
 */
export async function verifyServerRecordedStopToday(
  supabase: SupabaseClient,
  params: {
    supervisorId?: string | number | null
    supervisorName?: string | null
    businessDate: string
    storeName: string
    catalog?: StoreCatalogContext
  }
): Promise<boolean> {
  const targetNorm = normalizeStoreName(params.storeName).toLowerCase()
  if (!targetNorm || !isOfficialCatalogLocationName(params.storeName)) return false

  const supIdStr =
    params.supervisorId !== undefined && params.supervisorId !== null
      ? String(params.supervisorId).trim()
      : ''
  const numericSupId = parseNumericId(params.supervisorId)
  const supNameClean = String(params.supervisorName || '').trim()
  if (!supIdStr && !supNameClean) return false

  const prevDay = addDaysIso(params.businessDate, -1)
  const nextDay = addDaysIso(params.businessDate, 2)
  const escapedName = escapeIlikePattern(supNameClean)

  let tripQuery = supabase
    .from('supervisor_mileage_trips')
    .select('origin_type, origin_name, destination_type, destination_name, is_round_trip')
    .eq('trip_date', params.businessDate)
    .neq('status', 'rejected')
    .order('created_at', { ascending: false })
    .limit(30)

  if (supIdStr) {
    tripQuery = tripQuery.eq('supervisor_id', supIdStr)
  } else {
    tripQuery = tripQuery.ilike('supervisor_name', `%${escapedName}%`)
  }

  let inspQuery = supabase
    .from('supervisor_inspections')
    .select('store_id, inspection_date, estatus_admin, created_at')
    .gte('created_at', `${prevDay}T00:00:00.000Z`)
    .lt('created_at', `${nextDay}T00:00:00.000Z`)
    .order('created_at', { ascending: false })
    .limit(30)

  if (numericSupId) {
    inspQuery = inspQuery.eq('inspector_id', numericSupId)
  } else if (supNameClean) {
    inspQuery = inspQuery.ilike('supervisor_name', `%${escapedName}%`)
  }

  let checkinQuery = supabase
    .from('supervisor_store_checkins')
    .select('store_name')
    .eq('business_date', params.businessDate)
    .order('checked_in_at', { ascending: false })
    .limit(30)

  if (supIdStr) {
    checkinQuery = checkinQuery.eq('supervisor_id', supIdStr)
  } else {
    checkinQuery = checkinQuery.ilike('supervisor_name', `%${escapedName}%`)
  }

  // Concurrencia acotada = 3
  const [tripRes, inspRes, checkinRes] = await Promise.all([tripQuery, inspQuery, checkinQuery])
  if (tripRes.error) {
    throw new Error(`Error verificando historial de viajes del supervisor: ${tripRes.error.message}`)
  }
  if (inspRes.error) {
    throw new Error(`Error verificando historial de inspecciones del supervisor: ${inspRes.error.message}`)
  }
  if (checkinRes.error && !isMissingRelationOrColumnError(checkinRes.error)) {
    throw new Error(`Error verificando historial de check-ins del supervisor: ${checkinRes.error.message}`)
  }

  for (const t of tripRes.data || []) {
    const endLoc = getEffectiveTripEndLocation(t).toLowerCase()
    const origLoc =
      String(t.origin_type || 'store') === 'store'
        ? normalizeStoreName(String(t.origin_name || '')).toLowerCase()
        : String(t.origin_name || '').trim().toLowerCase()
    if (endLoc === targetNorm || origLoc === targetNorm) return true
  }

  const catalog = params.catalog || (await loadStoreCatalogContext(supabase))
  for (const insp of inspRes.data || []) {
    if (String(insp.estatus_admin || '').trim().toLowerCase() === 'rechazado') continue
    const bDate = insp.created_at
      ? getCaliforniaBusinessDate(insp.created_at)
      : String(insp.inspection_date || '').trim()
    if (bDate !== params.businessDate) continue
    const storeName = catalog.storeMap.get(Number(insp.store_id))
    if (storeName && normalizeStoreName(storeName).toLowerCase() === targetNorm) return true
  }

  if (!checkinRes.error) {
    for (const c of checkinRes.data || []) {
      if (c.store_name && normalizeStoreName(String(c.store_name)).toLowerCase() === targetNorm) {
        return true
      }
    }
  }

  return false
}

/**
 * Inserta un viaje de millas de forma 100% atómica usando `public.insert_mileage_trip_atomic`
 * (`pg_advisory_xact_lock` por supervisor + fecha, omitiendo estrictamente columnas generadas).
 * Soporta rollback automático a la firma legada de 23 parámetros si `p_inspection_id` aún no desplegó.
 */
export async function insertMileageTripAtomic(
  supabase: SupabaseClient,
  input: AtomicTripInsertInput
): Promise<AtomicTripInsertResult> {
  const safeEmail = normalizeMilesMailbox(input.supervisorEmail) || 'supervisor@tacosgavilan.com'
  const originType = String(input.originType || 'store').trim() || 'store'
  const destinationType = String(input.destinationType || 'store').trim() || 'store'
  const safeOrigin =
    originType === 'store'
      ? normalizeStoreName(input.originName)
      : String(input.originName || '').trim()
  const safeDest =
    destinationType === 'store'
      ? normalizeStoreName(input.destinationName)
      : String(input.destinationName || '').trim()
  const safeMiles = parseFloat(Math.max(0, Number(input.distanceMiles) || 0).toFixed(2))
  const safeRate =
    Number.isFinite(Number(input.ratePerMile)) && Number(input.ratePerMile) > 0
      ? Number(input.ratePerMile)
      : DEFAULT_RATE_PER_MILE

  const basePayload = {
    p_supervisor_id: String(input.supervisorId).trim(),
    p_supervisor_name: String(input.supervisorName || 'Supervisor').trim(),
    p_supervisor_email: safeEmail,
    p_trip_date: input.tripDate,
    p_start_time: input.startTime,
    p_origin_name: safeOrigin,
    p_destination_name: safeDest,
    p_distance_miles: safeMiles,
    p_rate_per_mile: safeRate,
    p_origin_type: originType,
    p_origin_store_id: input.originStoreId ? String(input.originStoreId) : null,
    p_destination_type: destinationType,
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
  }

  let { data, error } = await supabase.rpc('insert_mileage_trip_atomic', {
    ...basePayload,
    p_inspection_id: input.inspectionId ?? null,
  })

  if (error && isMissingRelationOrColumnError(error)) {
    const fallback = await supabase.rpc('insert_mileage_trip_atomic', basePayload)
    data = fallback.data
    error = fallback.error
  }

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
    latitude?: number | null
    longitude?: number | null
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
      const { data: uRow, error: uErr } = await supabase
        .from('users')
        .select('full_name, email, google_email_connected')
        .eq('id', numericSupId)
        .maybeSingle()
      if (uErr) throw new Error(`Error consultando usuario: ${uErr.message}`)
      if (uRow?.full_name && !resolvedSupName) resolvedSupName = String(uRow.full_name).trim()
      if (!resolvedEmail) {
        resolvedEmail = normalizeMilesMailbox(uRow?.google_email_connected || uRow?.email)
      }
    } else if (!resolvedSupId && resolvedSupName) {
      const { data: uRows, error: uErr } = await supabase
        .from('users')
        .select('id, full_name, email, google_email_connected')
        .ilike('full_name', `%${escapeIlikePattern(resolvedSupName)}%`)
        .limit(1)
      if (uErr) throw new Error(`Error buscando usuario: ${uErr.message}`)
      if (uRows?.[0]?.id) {
        resolvedSupId = String(uRows[0].id)
        if (!resolvedEmail) {
          resolvedEmail = normalizeMilesMailbox(
            uRows[0].google_email_connected || uRows[0].email
          )
        }
      }
    }

    if (params.businessDate < '2026-09-01' && /estefani|ricardo/i.test(resolvedSupName)) {
      return {
        created: false,
        reason: 'pre_launch_window',
        message: `Supervisor ${resolvedSupName} inicia registro de millas el 1 de Septiembre 2026.`,
      }
    }

    const [ratePerMile, catalog, matrixCache] = await Promise.all([
      fetchCurrentMileageRate(supabase),
      loadStoreCatalogContext(supabase),
      loadDistanceMatrixCache(supabase),
    ])

    const targetStoreNum = parseNumericId(params.targetStoreId)
    const destinationName =
      (targetStoreNum ? catalog.storeMap.get(targetStoreNum) : undefined) || ''
    if (!destinationName || !isOfficialCatalogLocationName(destinationName)) {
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

    const destStoreId =
      (targetStoreNum ? String(targetStoreNum) : null) ||
      resolveStoreIdFromLocation(destinationName, catalog.storeNameToId)

    // Helper para persistir check-in verificado en `supervisor_store_checkins` ÚNICAMENTE tras confirmar
    // 1ª parada del día, llegada ya registrada o inserción exitosa (jamás ante `rpc_error` transitorio).
    const supIdForCheckin = resolvedSupId || (numericSupId ? String(numericSupId) : '')
    const persistInspectionCheckin = async () => {
      if (!supIdForCheckin) return
      try {
        await recordSupervisorStoreCheckin(supabase, {
          supervisorId: supIdForCheckin,
          supervisorName: resolvedSupName || 'Supervisor',
          supervisorEmail: resolvedEmail || null,
          businessDate: params.businessDate,
          storeId: destStoreId,
          storeName: destinationName,
          source: 'inspection',
          latitude: params.latitude ?? null,
          longitude: params.longitude ?? null,
          checkedInAt: params.referenceCreatedAt || new Date().toISOString(),
        })
      } catch (checkinErr: any) {
        console.warn('⚠️ [miles-sync-engine] Non-fatal checkin log error:', checkinErr?.message || checkinErr)
      }
    }

    // 1ª parada del día laboral (Casa → Tienda #1): commute personal IRS no reembolsable
    if (!lastKnown || !lastKnown.location) {
      await persistInspectionCheckin()
      return {
        created: false,
        reason: 'first_visit_commute',
        destinationName,
        message: `Primera parada del día en ${destinationName} (traslado desde casa no reembolsable).`,
      }
    }

    const originType = lastKnown.locationType || 'store'
    const originNorm =
      originType === 'store'
        ? normalizeStoreName(lastKnown.location)
        : String(lastKnown.location || '').trim()
    const destNorm = normalizeStoreName(destinationName)

    // El supervisor YA se encontraba en esta sucursal (GPS / QuickDrive / manual / inspección previa):
    // CERO fall-through a inspecciones antiguas!
    if (originNorm.toLowerCase() === destNorm.toLowerCase()) {
      await persistInspectionCheckin()
      return {
        created: false,
        reason: 'already_at_destination',
        existingId: lastKnown.tripId ?? null,
        originName: originNorm,
        destinationName: destNorm,
        message: `El supervisor ya registraba llegada en ${destNorm} (sin viaje duplicado).`,
      }
    }

    const distRes = await resolveCanonicalDistance(supabase, originNorm, destNorm, {
      catalog,
      matrixCache,
    })
    const startTime = formatLaTime12h(
      params.referenceCreatedAt ? new Date(params.referenceCreatedAt) : new Date()
    )

    const originStoreId =
      originType === 'store'
        ? lastKnown.storeId || resolveStoreIdFromLocation(originNorm, catalog.storeNameToId)
        : null

    const atomic = await insertMileageTripAtomic(supabase, {
      supervisorId: resolvedSupId || resolvedSupName || 'Supervisor',
      supervisorName: resolvedSupName || 'Supervisor',
      supervisorEmail: resolvedEmail || 'supervisor@tacosgavilan.com',
      tripDate: params.businessDate,
      startTime,
      originType,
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
      // Si `lastKnown` provino de una inspección/check-in intermedio más reciente que el último viaje,
      // evitar que el chequeo solo-viajes del RPC bloquee un regreso legítimo `C -> B` después de `A -> B`.
      checkLastLocation: lastKnown.source === 'trip',
      dedupWindowMinutes: 60,
      referenceCreatedAt: params.referenceCreatedAt ?? null,
      inspectionId: params.currentInspectionId ?? null,
    })

    if (!atomic.inserted) {
      if (atomic.reason === 'already_at_destination') {
        await persistInspectionCheckin()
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
        await persistInspectionCheckin()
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

    await persistInspectionCheckin()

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
 * Reconcilia de forma segura en MilesIQ cuando una inspección vinculada se elimina (`deleted`)
 * o cambia de sucursal (`store_changed`).
 * - Opera EXCLUSIVAMENTE sobre viajes auto-sincronizados en estado `pending`.
 * - JAMÁS toca viajes `approved`, `submitted_hr`, `paid`, `rejected` ni viajes manuales/GPS.
 * - Omitiendo estrictamente columnas generadas (`mileage_value`, `total_reimbursement`).
 */
export async function reconcileInspectionMutationInMilesIQ(
  supabase: SupabaseClient,
  params: {
    inspectionId: number
    action: 'deleted' | 'store_changed'
    supervisorId?: string | number | null
    businessDate?: string | null
    previousStoreName?: string | null
    newStoreId?: number | string | null
  }
): Promise<{ updated: number; deleted: number; warning?: string }> {
  const inspId = parseNumericId(params.inspectionId)
  if (!inspId) return { updated: 0, deleted: 0 }

  let linkedTrips: Array<{
    id: string
    origin_name: string
    destination_name: string
    status: string
    purpose_notes: string | null
  }> = []

  // 1. Buscar primero por columna FK directa `inspection_id` (con fallback si aún no desplegó)
  const { data: byFk, error: fkErr } = await supabase
    .from('supervisor_mileage_trips')
    .select('id, origin_name, destination_name, status, purpose_notes')
    .eq('inspection_id', inspId)
    .limit(10)

  if (fkErr && !isMissingRelationOrColumnError(fkErr)) {
    throw new Error(`Error buscando viajes vinculados a inspección ${inspId}: ${fkErr.message}`)
  }

  if (!fkErr && Array.isArray(byFk) && byFk.length > 0) {
    linkedTrips = byFk.map((r: any) => ({
      id: String(r.id),
      origin_name: String(r.origin_name || ''),
      destination_name: String(r.destination_name || ''),
      status: String(r.status || 'pending'),
      purpose_notes: r.purpose_notes ? String(r.purpose_notes) : null,
    }))
  } else if (params.supervisorId && params.businessDate && params.previousStoreName) {
    // Fallback estrictamente para viajes pre-migración sin `inspection_id`:
    // cuando la columna `inspection_id` existe (`!fkErr`), exigir `.is('inspection_id', null)`
    // para JAMÁS tocar un viaje perteneciente a OTRA inspección del mismo día en la misma tienda!
    const normPrev = normalizeStoreName(params.previousStoreName)
    let fallbackQuery = supabase
      .from('supervisor_mileage_trips')
      .select('id, origin_name, destination_name, status, purpose_notes')
      .eq('supervisor_id', String(params.supervisorId).trim())
      .eq('trip_date', params.businessDate)
      .eq('destination_name', normPrev)
      .eq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(5)

    if (!fkErr) {
      fallbackQuery = fallbackQuery.is('inspection_id', null)
    }

    const { data: fallbackRows, error: fbErr } = await fallbackQuery

    if (fbErr) {
      throw new Error(`Error buscando viajes auto-sync para reconciliar: ${fbErr.message}`)
    }

    const autoSyncMatch = (fallbackRows || []).find((r: any) => {
      const notes = String(r.purpose_notes || '')
      return (
        notes.includes('[inspection_realtime_autosync]') ||
        notes.includes('[inspection_bulk_sync]') ||
        notes.includes('Auto-Sync Inspecciones')
      )
    })

    if (autoSyncMatch) {
      linkedTrips = [
        {
          id: String(autoSyncMatch.id),
          origin_name: String(autoSyncMatch.origin_name || ''),
          destination_name: String(autoSyncMatch.destination_name || ''),
          status: String(autoSyncMatch.status || 'pending'),
          purpose_notes: autoSyncMatch.purpose_notes ? String(autoSyncMatch.purpose_notes) : null,
        },
      ]
    }
  }

  if (linkedTrips.length === 0) {
    return { updated: 0, deleted: 0 }
  }

  const protectedTrips = linkedTrips.filter((t) => t.status !== 'pending')
  const mutableTrips = linkedTrips.filter((t) => t.status === 'pending')

  if (mutableTrips.length === 0) {
    return {
      updated: 0,
      deleted: 0,
      warning:
        protectedTrips.length > 0
          ? 'El viaje vinculado ya fue aprobado, enviado a RRHH o pagado y se mantuvo intacto.'
          : undefined,
    }
  }

  if (params.action === 'deleted') {
    const ids = mutableTrips.map((t) => t.id)
    const { error: delErr } = await supabase
      .from('supervisor_mileage_trips')
      .delete()
      .in('id', ids)
      .eq('status', 'pending')

    if (delErr) {
      throw new Error(`Error eliminando viaje vinculado a inspección ${inspId}: ${delErr.message}`)
    }

    return {
      updated: 0,
      deleted: ids.length,
      warning:
        protectedTrips.length > 0
          ? 'Algunos viajes ya cerrados/aprobados vinculados se mantuvieron intactos.'
          : undefined,
    }
  }

  // action === 'store_changed'
  const newStoreNum = parseNumericId(params.newStoreId)
  if (!newStoreNum) {
    return { updated: 0, deleted: 0, warning: 'newStoreId inválido para reconciliar MilesIQ.' }
  }

  const [catalog, matrixCache] = await Promise.all([
    loadStoreCatalogContext(supabase),
    loadDistanceMatrixCache(supabase),
  ])

  const newStoreName = catalog.storeMap.get(newStoreNum)
  if (!newStoreName || !isOfficialCatalogLocationName(newStoreName)) {
    return { updated: 0, deleted: 0, warning: `Sucursal ${newStoreNum} no encontrada en catálogo activo.` }
  }

  let updated = 0
  let deleted = 0

  for (const trip of mutableTrips) {
    const origNorm = normalizeStoreName(trip.origin_name)
    if (origNorm.toLowerCase() === newStoreName.toLowerCase()) {
      const { error: delErr } = await supabase
        .from('supervisor_mileage_trips')
        .delete()
        .eq('id', trip.id)
        .eq('status', 'pending')
      if (delErr) throw new Error(delErr.message)
      deleted += 1
      continue
    }

    const distRes = await resolveCanonicalDistance(supabase, origNorm, newStoreName, {
      catalog,
      matrixCache,
    })

    // REGLA COLUMNAS GENERADAS: jamás enviar mileage_value ni total_reimbursement
    const { error: updErr } = await supabase
      .from('supervisor_mileage_trips')
      .update({
        destination_name: newStoreName,
        destination_store_id: String(newStoreNum),
        distance_miles: distRes.distanceMiles,
        updated_at: new Date().toISOString(),
      })
      .eq('id', trip.id)
      .eq('status', 'pending')

    if (updErr) throw new Error(updErr.message)
    updated += 1
  }

  return {
    updated,
    deleted,
    warning:
      protectedTrips.length > 0
        ? 'Algunos viajes ya aprobados/enviados a RRHH se mantuvieron intactos.'
        : undefined,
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
    .select('id, store_id, inspector_id, supervisor_name, inspection_date, estatus_admin, created_at')
    .gte('created_at', `${prevDay}T00:00:00.000Z`)
    .lt('created_at', `${nextDay}T00:00:00.000Z`)
    .order('created_at', { ascending: true })
    .limit(500)

  if (numericSupId) {
    inspQuery = inspQuery.eq('inspector_id', numericSupId)
  } else if (supNameClean) {
    inspQuery = inspQuery.ilike('supervisor_name', `%${escapeIlikePattern(supNameClean)}%`)
  }

  const { data: allInspections, error: inspErr } = await inspQuery
  if (inspErr) {
    throw new Error(inspErr.message)
  }

  const dayInspections = (allInspections || []).filter((i: any) => {
    const adminStatus = String(i.estatus_admin || '').trim().toLowerCase()
    if (adminStatus === 'rechazado') return false
    const bDate = i.created_at
      ? getCaliforniaBusinessDate(i.created_at)
      : String(i.inspection_date || '').trim()
    return bDate === targetDate
  })

  if (dayInspections.length === 0) {
    return {
      created: 0,
      skipped: 0,
      inspectionsCount: 0,
      trips: [],
      message: `No se encontraron inspecciones válidas en la fecha ${targetDate}.`,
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
    const { data: uRows, error: uErr } = await supabase
      .from('users')
      .select('id, full_name, email, google_email_connected')
      .in('id', chunk)
    if (uErr) {
      throw new Error(`Error cargando perfiles de supervisores: ${uErr.message}`)
    }
    for (const u of uRows || []) {
      userById.set(Number(u.id), {
        full_name: String(u.full_name || '').trim(),
        email: normalizeMilesMailbox(u.google_email_connected || u.email),
      })
    }
  }

  let existingTripsQuery = supabase
    .from('supervisor_mileage_trips')
    .select(
      'id, supervisor_id, supervisor_name, origin_type, origin_name, destination_type, destination_name, is_round_trip, start_time, created_at'
    )
    .eq('trip_date', targetDate)
    .neq('status', 'rejected')
    .limit(1000)

  if (numericSupId) {
    existingTripsQuery = existingTripsQuery.eq('supervisor_id', String(numericSupId))
  }

  let checkinsQuery = supabase
    .from('supervisor_store_checkins')
    .select('id, supervisor_id, supervisor_name, store_id, store_name, source, checked_in_at, created_at')
    .eq('business_date', targetDate)
    .order('checked_in_at', { ascending: true })
    .limit(500)

  if (numericSupId) {
    checkinsQuery = checkinsQuery.eq('supervisor_id', String(numericSupId))
  }

  const [tripsRes, checkinsRes] = await Promise.all([existingTripsQuery, checkinsQuery])

  if (tripsRes.error) {
    throw new Error(tripsRes.error.message)
  }
  if (checkinsRes.error && !isMissingRelationOrColumnError(checkinsRes.error)) {
    throw new Error(checkinsRes.error.message)
  }

  const existingTrips = tripsRes.data || []
  const existingCheckins = !checkinsRes.error ? checkinsRes.data || [] : []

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
    if (supInsps.length === 0) continue

    const sortedInsps = [...supInsps].sort((a, b) => {
      const ta = Date.parse(a.created_at || `${a.inspection_date}T20:00:00.000Z`)
      const tb = Date.parse(b.created_at || `${b.inspection_date}T20:00:00.000Z`)
      return ta - tb
    })

    const firstInspectorId = parseNumericId(sortedInsps[0].inspector_id)
    const uInfo = firstInspectorId ? userById.get(firstInspectorId) : undefined
    const supName = (uInfo?.full_name || sortedInsps[0].supervisor_name || 'Supervisor').trim()
    const supEmail = uInfo?.email || 'supervisor@tacosgavilan.com'
    const supIdStr = firstInspectorId ? String(firstInspectorId) : supName

    const knownTrips: Array<{
      origin_type: string
      origin_name: string
      destination_type: string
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
        origin_type: String(t.origin_type || 'store'),
        origin_name: String(t.origin_name || ''),
        destination_type: String(t.destination_type || 'store'),
        destination_name: String(t.destination_name || ''),
        is_round_trip: Boolean(t.is_round_trip),
        start_time: t.start_time ? String(t.start_time) : null,
        created_at: t.created_at ? String(t.created_at) : null,
      }))

    const supCheckins = existingCheckins
      .filter((c: any) => {
        if (firstInspectorId && String(c.supervisor_id || '').trim() === String(firstInspectorId)) {
          return true
        }
        return (
          supName.length > 0 &&
          String(c.supervisor_name || '').trim().toLowerCase() === supName.toLowerCase()
        )
      })
      .map((c: any) => ({
        store_name: normalizeStoreName(String(c.store_name || '')),
        checked_in_at: String(c.checked_in_at || c.created_at || ''),
      }))
      .filter((c) => c.store_name && isOfficialCatalogLocationName(c.store_name))

    // Helper interno para intentar reconciliar un tramo `(baseOrigin, tCurrentIso) -> (nextInsp)`
    const reconcileLeg = async (
      baseOrigin: string,
      baseOriginType: string,
      tCurrentIso: string,
      next: any
    ): Promise<void> => {
      const destName = catalog.storeMap.get(Number(next.store_id))
      if (!baseOrigin || !destName || baseOrigin.toLowerCase() === destName.toLowerCase()) {
        skipped++
        return
      }

      const tNextIso = String(next.created_at || `${next.inspection_date}T20:00:00.000Z`)
      const tCurrentMs = Date.parse(tCurrentIso)
      const tNextMs = Date.parse(tNextIso)
      const currentBizMin = normalizeBusinessMinutes(null, tCurrentIso)
      const nextStartTime = formatLaTime12h(new Date(Number.isFinite(tNextMs) ? tNextMs : Date.now()))
      const nextBizMin = normalizeBusinessMinutes(nextStartTime, tNextIso)

      const winStartMs = tCurrentMs - 10 * 60_000
      const winEndMs = tNextMs + 15 * 60_000

      // 1. Verificar si CUALQUIER viaje del supervisor ya arribó efectivamente a `destName` en [current - 10m, next + 15m]
      const arrivalCovered = knownTrips.some((t) => {
        const effectiveDest = getEffectiveTripEndLocation(t).toLowerCase()
        if (effectiveDest !== destName.toLowerCase()) return false

        const tripTs = t.created_at ? Date.parse(t.created_at) : NaN
        if (Number.isFinite(tripTs) && tripTs >= winStartMs && tripTs <= winEndMs) {
          return true
        }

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
        return
      }

      // 2. Verificar viaje intermedio A -> X (X !== destName) usando SIEMPRE escala unificada de minutos laborales LA
      //    (cero mezcla de epoch ms ~1.79e12 con minutos 360..1799!)
      let effectiveOrigin = baseOrigin
      let effectiveOriginType = baseOriginType || 'store'
      let latestIntermediateMin = -Infinity
      let latestIntermediateTs = -Infinity

      for (const t of knownTrips) {
        const effectiveEnd = getEffectiveTripEndLocation(t)
        if (!effectiveEnd || effectiveEnd.toLowerCase() === destName.toLowerCase()) continue
        const tripTs = t.created_at ? Date.parse(t.created_at) : NaN
        const tripBizMin = normalizeBusinessMinutes(t.start_time, t.created_at)

        const inTsWindow = Number.isFinite(tripTs) && tripTs >= winStartMs && tripTs <= tNextMs
        const inBizWindow =
          tripBizMin !== null &&
          currentBizMin !== null &&
          nextBizMin !== null &&
          tripBizMin >= currentBizMin &&
          tripBizMin <= nextBizMin

        if (!inTsWindow && !inBizWindow) continue

        const candidateMin = tripBizMin ?? (currentBizMin ?? 360)
        const candidateTs = Number.isFinite(tripTs) ? tripTs : 0
        if (
          candidateMin > latestIntermediateMin ||
          (candidateMin === latestIntermediateMin && candidateTs > latestIntermediateTs)
        ) {
          latestIntermediateMin = candidateMin
          latestIntermediateTs = candidateTs
          effectiveOrigin = effectiveEnd
          effectiveOriginType = t.is_round_trip ? t.origin_type : t.destination_type
        }
      }

      if (effectiveOrigin.toLowerCase() === destName.toLowerCase()) {
        skipped++
        return
      }

      // 3. Respaldo anti-duplicado de tramo exacto (±45 min en minutos de día laboral LA)
      const exactDupExists = knownTrips.some((t) => {
        const tOrig = (
          t.origin_type === 'store' ? normalizeStoreName(t.origin_name) : String(t.origin_name).trim()
        ).toLowerCase()
        const tDest = (
          t.destination_type === 'store'
            ? normalizeStoreName(t.destination_name)
            : String(t.destination_name).trim()
        ).toLowerCase()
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
        return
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
        originType: effectiveOriginType,
        originStoreId:
          effectiveOriginType === 'store'
            ? resolveStoreIdFromLocation(effectiveOrigin, catalog.storeNameToId)
            : null,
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
        inspectionId: parseNumericId(next.id),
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
          origin_type: effectiveOriginType,
          origin_name: effectiveOrigin,
          destination_type: 'store',
          destination_name: destName,
          is_round_trip: false,
          start_time: nextStartTime,
          created_at: tNextIso,
        })
      } else {
        skipped++
      }
    }

    // 0. Verificar si existió una parada previa (check-in en Bodega/tienda o viaje previo) ANTES de la 1ª inspección del día
    const firstInsp = sortedInsps[0]
    const firstInspIso = String(firstInsp.created_at || `${firstInsp.inspection_date}T20:00:00.000Z`)
    const firstInspMs = Date.parse(firstInspIso)
    const firstInspMin = normalizeBusinessMinutes(null, firstInspIso)
    const firstInspStore = catalog.storeMap.get(Number(firstInsp.store_id))

    if (firstInspStore) {
      let priorOrigin: string | null = null
      let priorOriginType = 'store'
      let priorIso = ''
      let bestPriorMin = -Infinity
      let bestPriorTs = -Infinity

      for (const t of knownTrips) {
        const endLoc = getEffectiveTripEndLocation(t)
        if (!endLoc || !isOfficialCatalogLocationName(endLoc)) continue
        const tTs = t.created_at ? Date.parse(t.created_at) : NaN
        const tMin = normalizeBusinessMinutes(t.start_time, t.created_at)
        const strictlyBefore =
          (Number.isFinite(tTs) && Number.isFinite(firstInspMs) && tTs < firstInspMs - 60_000) ||
          (tMin !== null && firstInspMin !== null && tMin < firstInspMin)
        if (!strictlyBefore) continue
        const scoreMin = tMin ?? 360
        const scoreTs = Number.isFinite(tTs) ? tTs : 0
        if (scoreMin > bestPriorMin || (scoreMin === bestPriorMin && scoreTs > bestPriorTs)) {
          bestPriorMin = scoreMin
          bestPriorTs = scoreTs
          priorOrigin = endLoc
          priorOriginType = t.is_round_trip ? t.origin_type : t.destination_type
          priorIso = t.created_at || `${targetDate}T20:00:00.000Z`
        }
      }

      for (const c of supCheckins) {
        const cTs = Date.parse(c.checked_in_at)
        const cMin = normalizeBusinessMinutes(null, c.checked_in_at)
        const strictlyBefore =
          (Number.isFinite(cTs) && Number.isFinite(firstInspMs) && cTs < firstInspMs - 60_000) ||
          (cMin !== null && firstInspMin !== null && cMin < firstInspMin)
        if (!strictlyBefore) continue
        const scoreMin = cMin ?? 360
        const scoreTs = Number.isFinite(cTs) ? cTs : 0
        if (scoreMin > bestPriorMin || (scoreMin === bestPriorMin && scoreTs > bestPriorTs)) {
          bestPriorMin = scoreMin
          bestPriorTs = scoreTs
          priorOrigin = c.store_name
          priorOriginType = 'store'
          priorIso = c.checked_in_at
        }
      }

      if (priorOrigin && priorOrigin.toLowerCase() !== firstInspStore.toLowerCase()) {
        await reconcileLeg(priorOrigin, priorOriginType, priorIso, firstInsp)
      }
    }

    // 1..N. Reconciliar pares consecutivos de inspecciones del día
    for (let i = 0; i < sortedInsps.length - 1; i++) {
      const current = sortedInsps[i]
      const next = sortedInsps[i + 1]
      const baseOrigin = catalog.storeMap.get(Number(current.store_id))
      if (!baseOrigin) {
        skipped++
        continue
      }
      const tCurrentIso = String(current.created_at || `${current.inspection_date}T20:00:00.000Z`)
      await reconcileLeg(baseOrigin, 'store', tCurrentIso, next)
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
