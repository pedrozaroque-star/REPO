/**
 * @module app/api/inspections/_shared
 * @description Helpers centralizados de servidor para el ecosistema `/api/inspections/*`
 *              (normalización RBAC, alcance territorial, día laboral California 6:00 AM,
 *              motor de calificación bilingüe de 8 secciones con soporte `N/A`, validación
 *              GPS <= 100 m contra `lib/store-coordinates.ts`, resolución de gerentes activos,
 *              correo por Gmail del supervisor vía `lib/system-mailer.ts` y auto-sync MilesIQ).
 *
 * @businessRules
 * - Día laboral en `America/Los_Angeles`: 06:00 AM a 05:59:59 AM del día siguiente.
 * - Turno AM: 06:00–16:59 LA; Turno PM: 17:00–05:59 LA.
 * - Semáforo oficial Tacos Gavilan: Verde >= 87%, Ámbar 70–86%, Rojo < 70%.
 * - Regla GPS estricta en creación (`POST`): `<= 100 m` sin bypass usando Haversine.
 * - Regla correo (`preferredUserId`): sale del Gmail del supervisor con respaldo `noreply@tacosgavilan.com`
 *   y `replyTo` del supervisor, bloqueando siempre remitentes ejecutivos (`carlos@`/`roque@`).
 * - Regla de destinatarios: solo managers activos (`is_active = true`) con match exacto por `store_id`,
 *   código de sucursal o nombre normalizado (nunca `.includes(String(storeId))`).
 * - Marca comercial estricta: `Tacos Gavilan` (sin `#` en nombres de sucursal).
 *
 * @dataFlow
 * - Consumido por `/api/inspections`, `/api/inspections/[id]`, `/api/inspections/submit`,
 *   `/api/inspections/last-findings` y `/api/notifications/inspection-comments`.
 * - Usa exclusivamente singleton `supabaseAdmin` y proyecciones escalares explícitas.
 *
 * @notes
 * - Vive bajo `app/api/inspections/_shared.ts` (privado a rutas API) para mantener aislamiento
 *   de `lib/inspection-helpers.ts` (cliente/isomórfico).
 * - [2026-12-03] `autoSyncInspectionMileage` propaga `referenceCreatedAt`, `latitude` y `longitude`
 *   al motor `lib/miles-sync-engine.ts` para registrar check-ins verificados y cronología exacta.
 */

import { supabaseAdmin } from '@/lib/supabase'
import { type DecodedToken } from '@/lib/auth-server'
import { sendSystemEmail } from '@/lib/system-mailer'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import {
  CANONICAL_STORE_COORDINATES,
  haversineDistanceMiles,
  normalizeStoreName,
} from '@/lib/store-coordinates'
import {
  syncInspectionToMileageRealtime,
  type RealtimeSyncResult,
} from '@/lib/miles-sync-engine'
import {
  ROTATING_PHOTO_COUNT_PER_VISIT,
  getEffectivePhotoRequirement,
  isDriveThruQuestionAutoNA,
  normalizePhotoPolicy,
  selectDailyRotatingPhotoQuestionIds,
  type PhotoPolicy,
  type PhotoPolicyQuestionLike,
} from '@/lib/inspection-photo-rotation'
import type { SupabaseClient } from '@supabase/supabase-js'

export const INSPECTION_ALLOWED_VIEW_ROLES = [
  'admin',
  'administrador',
  'supervisor',
  'regional_manager',
  'manager',
  'gerente',
  'general_manager',
  'auditor',
]

export const INSPECTION_ALLOWED_SUBMIT_ROLES = [
  'admin',
  'administrador',
  'supervisor',
  'regional_manager',
]

export const INSPECTION_MAX_GPS_METERS = 100
export const METERS_PER_MILE = 1609.344

export type NormalizedInspectionRole =
  | 'admin'
  | 'regional_manager'
  | 'supervisor'
  | 'manager'
  | 'auditor'
  | 'other'

export interface ActiveStoreRow {
  id: number
  code: string | null
  name: string
  displayName: string
  latitude: number | null
  longitude: number | null
  supervisor_id: number | null
  has_drive_thru: boolean
}

export interface ActiveSupervisorRow {
  id: number
  full_name: string
  email: string | null
  role: string
}

export interface UserInspectionScope {
  userId: number | null
  normalizedRole: NormalizedInspectionRole
  isAdmin: boolean
  isRegionalManager: boolean
  isSupervisor: boolean
  isManager: boolean
  isAuditor: boolean
  canCreate: boolean
  canReview: boolean
  canDelete: boolean
  assignedStoreIds: number[]
  allowedStoreIdsForMine: number[]
  allowedStoreIdsForAll: number[]
}

export interface ExtractedFindingItem {
  section: string
  sectionKey: string | null
  label: string
  score: number | string | null
  severity: 'fail' | 'partial' | 'note'
  comment: string
  photos: string[]
}

export interface ExtractedCommentItem {
  section: string
  question: string
  comment: string
  score: number | string | null
}

export interface AnalyzedAnswersResult {
  sectionScoresByColumn: {
    service_score: number | null
    meat_score: number | null
    food_score: number | null
    tortilla_score: number | null
    cleaning_score: number | null
    log_score: number | null
    grooming_score: number | null
    equipment_score: number | null
  }
  overall_score: number | null
  failed_items_count: number
  partial_items_count: number
  inline_comments_count: number
  findings_count: number
  scored_items_count: number
  na_items_count: number
  findings: ExtractedFindingItem[]
  comments: ExtractedCommentItem[]
}

export function normalizeInspectionRole(raw: unknown): NormalizedInspectionRole {
  const r = String(raw || '').trim().toLowerCase()
  if (r === 'admin' || r === 'administrador') return 'admin'
  if (r === 'regional_manager') return 'regional_manager'
  if (r === 'supervisor') return 'supervisor'
  if (r === 'manager' || r === 'gerente' || r === 'general_manager') return 'manager'
  if (r === 'auditor') return 'auditor'
  return 'other'
}

export function normalizeTextKey(raw: unknown): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[`´’']/g, "'")
    .replace(/°/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

export function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Obtiene la fecha de negocio California (corte 6:00 AM), turno (AM 06:00-16:59 / PM 17:00-05:59)
 * y hora HH:mm en `America/Los_Angeles` usando exclusivamente `Intl.DateTimeFormat` (inmune a DST/Safari).
 */
export function getLaBusinessContext(date: Date = new Date()): {
  businessDate: string
  calendarDate: string
  shift: 'AM' | 'PM'
  hhmm: string
  laHour: number
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)

  const getNum = (t: Intl.DateTimeFormatPartTypes): number => {
    const val = parts.find((p) => p.type === t)?.value
    return val ? parseInt(val, 10) : 0
  }

  const y = getNum('year')
  const m = getNum('month')
  const d = getNum('day')
  const h = getNum('hour') % 24
  const min = getNum('minute')

  const calendarDate = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  const anchorUtc = new Date(Date.UTC(y, m - 1, d, 12, 0, 0, 0))
  if (h < 6) {
    anchorUtc.setUTCDate(anchorUtc.getUTCDate() - 1)
  }
  const businessDate = anchorUtc.toISOString().slice(0, 10)
  const shift: 'AM' | 'PM' = h >= 6 && h < 17 ? 'AM' : 'PM'
  const hhmm = `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`

  return { businessDate, calendarDate, shift, hhmm, laHour: h }
}

export function addDaysIso(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number)
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1, 12, 0, 0, 0))
  dt.setUTCDate(dt.getUTCDate() + deltaDays)
  return dt.toISOString().slice(0, 10)
}

export function daysBetweenIso(earlierYmd: string, laterYmd: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(earlierYmd) || !/^\d{4}-\d{2}-\d{2}$/.test(laterYmd)) return 0
  const [y1, m1, d1] = earlierYmd.split('-').map(Number)
  const [y2, m2, d2] = laterYmd.split('-').map(Number)
  const t1 = Date.UTC(y1, m1 - 1, d1, 12, 0, 0, 0)
  const t2 = Date.UTC(y2, m2 - 1, d2, 12, 0, 0, 0)
  return Math.round((t2 - t1) / 86_400_000)
}

export function isValidIsoDate(val: string | null | undefined): val is string {
  if (!val || !/^\d{4}-\d{2}-\d{2}$/.test(val)) return false
  const [y, m, d] = val.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0, 0))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

/**
 * Formatea una fecha `YYYY-MM-DD` o timestamp ISO en español respetando estrictamente
 * `America/Los_Angeles` sin desfase `-1 día` por medianoche UTC.
 */
export function formatDateEsMxLA(rawDate: string | null | undefined): string {
  if (!rawDate) return ''
  const trimmed = String(rawDate).trim()
  const dt = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? new Date(`${trimmed}T12:00:00.000Z`)
    : new Date(trimmed)
  if (Number.isNaN(dt.getTime())) return trimmed
  return dt.toLocaleDateString('es-MX', {
    timeZone: 'America/Los_Angeles',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  })
}

export function calculateDurationFromHHMM(startTime?: string | null, endTime?: string | null): string {
  if (!startTime || !endTime) return '0 min'
  const sParts = String(startTime).trim().split(':').map(Number)
  const eParts = String(endTime).trim().split(':').map(Number)
  if (sParts.length < 2 || eParts.length < 2 || !Number.isFinite(sParts[0]) || !Number.isFinite(eParts[0])) {
    return '0 min'
  }
  const startMin = sParts[0] * 60 + (sParts[1] || 0)
  const endMin = eParts[0] * 60 + (eParts[1] || 0)
  let diff = endMin - startMin
  if (diff < 0) diff += 24 * 60
  const hours = Math.floor(diff / 60)
  const mins = diff % 60
  return hours > 0 ? `${hours}h ${mins}m` : `${mins} min`
}

export function parseDurationMinutes(raw?: string | null): number | null {
  if (!raw) return null
  const s = String(raw).trim().toLowerCase()
  const hm = s.match(/^(\d+)\s*h(?:\s*(\d+)\s*m(?:in)?)?$/)
  if (hm) {
    return parseInt(hm[1], 10) * 60 + (hm[2] ? parseInt(hm[2], 10) : 0)
  }
  const mOnly = s.match(/^(\d+)\s*min$/)
  if (mOnly) return parseInt(mOnly[1], 10)
  return null
}

/**
 * Carga las 15 sucursales activas (excluyendo Bodega Central `id = 99`, ordenadas A-Z)
 * y la lista de supervisores activos desde Supabase.
 */
export async function loadActiveStoresAndSupervisors(): Promise<{
  stores: ActiveStoreRow[]
  supervisors: ActiveSupervisorRow[]
  storeById: Map<number, ActiveStoreRow>
  supervisorById: Map<number, ActiveSupervisorRow>
}> {
  const [storesRes, supsRes] = await Promise.all([
    supabaseAdmin
      .from('stores')
      .select('id, code, name, is_active, latitude, longitude, supervisor_id, has_drive_thru')
      .eq('is_active', true)
      .neq('id', 99),
    supabaseAdmin
      .from('users')
      .select('id, full_name, email, role, is_active')
      .in('role', ['supervisor', 'regional_manager'])
      .eq('is_active', true),
  ])

  if (storesRes.error) throw new Error(`Error cargando sucursales: ${storesRes.error.message}`)
  if (supsRes.error) throw new Error(`Error cargando supervisores: ${supsRes.error.message}`)

  const rawStores: ActiveStoreRow[] = (storesRes.data || [])
    .filter((s: any) => Number(s.id) !== 99)
    .map((s: any) => {
      const displayName = formatStoreDisplayName({ id: s.id, name: s.name, code: s.code }) || String(s.name || '').trim()
      return {
        id: Number(s.id),
        code: s.code ? String(s.code).trim().toUpperCase() : null,
        name: String(s.name || displayName).trim(),
        displayName,
        latitude: s.latitude !== null && s.latitude !== undefined ? Number(s.latitude) : null,
        longitude: s.longitude !== null && s.longitude !== undefined ? Number(s.longitude) : null,
        supervisor_id: s.supervisor_id !== null && s.supervisor_id !== undefined ? Number(s.supervisor_id) : null,
        has_drive_thru: Boolean(s.has_drive_thru),
      }
    })

  const stores = sortStoresAlphabetically(rawStores, (s) => s.displayName, { pinSpecialFirst: false })
  const supervisors: ActiveSupervisorRow[] = (supsRes.data || [])
    .map((u: any) => ({
      id: Number(u.id),
      full_name: String(u.full_name || u.email || `Supervisor ${u.id}`).trim(),
      email: u.email ? String(u.email).trim().toLowerCase() : null,
      role: String(u.role || 'supervisor').trim().toLowerCase(),
    }))
    .sort((a, b) => a.full_name.localeCompare(b.full_name, 'es'))

  return {
    stores,
    supervisors,
    storeById: new Map(stores.map((s) => [s.id, s])),
    supervisorById: new Map(supervisors.map((s) => [s.id, s])),
  }
}

function extractScopeTokens(rawScope: unknown, rawStoreId: unknown): string[] {
  const tokens: string[] = []
  const push = (v: unknown) => {
    if (v === null || v === undefined) return
    const s = String(v).trim()
    if (s && s.toUpperCase() !== 'ALL' && s !== '*') {
      tokens.push(s)
    }
  }
  push(rawStoreId)
  if (Array.isArray(rawScope)) {
    for (const item of rawScope) push(item)
  } else if (typeof rawScope === 'string') {
    for (const part of rawScope.split(',')) push(part)
  }
  return tokens
}

function matchTokensToStoreIds(tokens: string[], activeStores: ActiveStoreRow[]): number[] {
  const matched = new Set<number>()
  for (const tok of tokens) {
    const cleanTok = tok.trim()
    if (!cleanTok) continue
    const upperTok = cleanTok.toUpperCase()
    const normTok = normalizeTextKey(formatStoreDisplayName(cleanTok) || cleanTok)
    const isNumeric = /^\d+$/.test(cleanTok)

    for (const st of activeStores) {
      const stNormDisplay = normalizeTextKey(st.displayName)
      const stNormRaw = normalizeTextKey(st.name)
      if (
        (isNumeric && st.id === Number(cleanTok)) ||
        (st.code && st.code === upperTok) ||
        (normTok && (normTok === stNormDisplay || normTok === stNormRaw))
      ) {
        matched.add(st.id)
      }
    }
  }
  return Array.from(matched)
}

/**
 * Resuelve el alcance territorial del usuario autenticado con política fail-closed para managers.
 */
export async function resolveUserInspectionScope(
  user: DecodedToken,
  activeStores: ActiveStoreRow[]
): Promise<UserInspectionScope> {
  const normalizedRole = normalizeInspectionRole(user.role || user.user_role)
  const numericUid = Number(user.id)
  const userId = Number.isFinite(numericUid) && numericUid > 0 ? numericUid : null

  const allStoreIds = activeStores.map((s) => s.id)
  const isAdmin = normalizedRole === 'admin'
  const isRegionalManager = normalizedRole === 'regional_manager'
  const isSupervisor = normalizedRole === 'supervisor'
  const isManager = normalizedRole === 'manager'
  const isAuditor = normalizedRole === 'auditor'

  if (isManager) {
    let dbStoreId: number | null = null
    let dbStoreScope: unknown = null

    if (userId) {
      const { data: dbUser } = await supabaseAdmin
        .from('users')
        .select('id, store_id, store_scope')
        .eq('id', userId)
        .maybeSingle()
      if (dbUser) {
        dbStoreId = dbUser.store_id !== null && dbUser.store_id !== undefined ? Number(dbUser.store_id) : null
        dbStoreScope = dbUser.store_scope
      }
    }

    const meta = (user.user_metadata || {}) as Record<string, unknown>
    const tokens = [
      ...extractScopeTokens(dbStoreScope, dbStoreId),
      ...extractScopeTokens(meta.store_scope, meta.store_id),
    ]
    const managerStoreIds = matchTokensToStoreIds(tokens, activeStores)

    // Fail-closed estricto: un manager sin tienda válida jamás ve tiendas ajenas
    return {
      userId,
      normalizedRole,
      isAdmin: false,
      isRegionalManager: false,
      isSupervisor: false,
      isManager: true,
      isAuditor: false,
      canCreate: false,
      canReview: false,
      canDelete: false,
      assignedStoreIds: managerStoreIds,
      allowedStoreIdsForMine: managerStoreIds,
      allowedStoreIdsForAll: managerStoreIds,
    }
  }

  if (isSupervisor) {
    const ownedIds = userId
      ? activeStores.filter((s) => s.supervisor_id === userId).map((s) => s.id)
      : []

    return {
      userId,
      normalizedRole,
      isAdmin: false,
      isRegionalManager: false,
      isSupervisor: true,
      isManager: false,
      isAuditor: false,
      canCreate: true,
      canReview: true,
      canDelete: false,
      assignedStoreIds: ownedIds,
      allowedStoreIdsForMine: ownedIds,
      allowedStoreIdsForAll: allStoreIds,
    }
  }

  return {
    userId,
    normalizedRole,
    isAdmin,
    isRegionalManager,
    isSupervisor: false,
    isManager: false,
    isAuditor,
    canCreate: isAdmin || isRegionalManager,
    canReview: isAdmin || isRegionalManager,
    canDelete: isAdmin,
    assignedStoreIds: allStoreIds,
    allowedStoreIdsForMine: allStoreIds,
    allowedStoreIdsForAll: allStoreIds,
  }
}

const SECTION_COLUMN_MAP: Record<string, keyof AnalyzedAnswersResult['sectionScoresByColumn']> = {
  // Español + slugs legacy
  'servicio': 'service_score',
  'servicio al cliente': 'service_score',
  'customer service': 'service_score',
  'carnes': 'meat_score',
  'procedimiento de carnes': 'meat_score',
  'meat procedures': 'meat_score',
  'alimentos': 'food_score',
  'preparacion de alimentos': 'food_score',
  'food preparation': 'food_score',
  'tortillas': 'tortilla_score',
  'seguimiento a tortillas': 'tortilla_score',
  'tortilla monitoring': 'tortilla_score',
  'limpieza': 'cleaning_score',
  'limpieza general y banos': 'cleaning_score',
  'general cleaning & bathrooms': 'cleaning_score',
  'general cleaning and bathrooms': 'cleaning_score',
  'bitacoras': 'log_score',
  'checklists y bitacoras': 'log_score',
  'checklists & logs': 'log_score',
  'checklists and logs': 'log_score',
  'aseo': 'grooming_score',
  'aseo personal': 'grooming_score',
  'personal grooming': 'grooming_score',
  'equipo/estaciones': 'equipment_score',
  'equipo / estaciones': 'equipment_score',
  'equipment/stations': 'equipment_score',
  'equipment / stations': 'equipment_score',
  'equipo': 'equipment_score',
  'estaciones': 'equipment_score',
}

export function resolveSectionColumnKey(
  rawSectionTitle: string
): keyof AnalyzedAnswersResult['sectionScoresByColumn'] | null {
  const norm = normalizeTextKey(rawSectionTitle)
  if (!norm) return null
  if (SECTION_COLUMN_MAP[norm]) return SECTION_COLUMN_MAP[norm]
  if (norm.includes('servicio') || norm.includes('customer service')) return 'service_score'
  if (norm.includes('carne') || norm.includes('meat')) return 'meat_score'
  if (norm.includes('alimento') || norm.includes('food')) return 'food_score'
  if (norm.includes('tortilla')) return 'tortilla_score'
  if (norm.includes('limpieza') || norm.includes('cleaning') || norm.includes('bano')) return 'cleaning_score'
  if (norm.includes('bitacora') || norm.includes('checklist') || norm.includes('log')) return 'log_score'
  if (norm.includes('aseo') || norm.includes('grooming')) return 'grooming_score'
  if (norm.includes('equipo') || norm.includes('estacion') || norm.includes('equipment') || norm.includes('station')) {
    return 'equipment_score'
  }
  return null
}

/**
 * Convierte cualquier valor de respuesta (`100`, `60`, `0`, `'SI'`, `'YES'`, `'NO'`, `'NA'`, `'N/A'`, `null`)
 * a puntaje numérico `0..100` o `null` cuando es `N/A` / vacío (excluido del denominador).
 */
export function parseItemNumericScore(raw: unknown): {
  numeric: number | null
  isNA: boolean
} {
  if (raw === null || raw === undefined) return { numeric: null, isNA: false }
  if (typeof raw === 'boolean') return { numeric: raw ? 100 : 0, isNA: false }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0 || raw > 100) return { numeric: null, isNA: false }
    return { numeric: raw, isNA: false }
  }
  if (typeof raw === 'object' && raw !== null && 'score' in (raw as Record<string, unknown>)) {
    return parseItemNumericScore((raw as Record<string, unknown>).score)
  }

  const s = normalizeTextKey(raw)
  if (!s) return { numeric: null, isNA: false }
  if (s === 'na' || s === 'n/a' || s === 'n.a.' || s === 'no aplica' || s === 'not applicable') {
    return { numeric: null, isNA: true }
  }
  if (s === 'si' || s === 'yes' || s === 'true' || s === 'cumple' || s === 'pass' || s === 'ok') {
    return { numeric: 100, isNA: false }
  }
  if (s === 'no' || s === 'false' || s === 'no cumple' || s === 'fail') {
    return { numeric: 0, isNA: false }
  }
  if (s === 'parcial' || s === 'partial') {
    return { numeric: 60, isNA: false }
  }

  const num = Number(s)
  if (Number.isFinite(num) && num >= 0 && num <= 100) {
    return { numeric: num, isNA: false }
  }
  return { numeric: null, isNA: false }
}

/**
 * Recalcula de forma autoritativa en servidor las 8 secciones, `overall_score`,
 * conteos de hallazgos/fallas/parciales y comentarios inline sobre cualquier formato
 * histórico o bilingüe de `answers` JSONB (v1 legacy, v2-ES, v2-EN).
 */
export function analyzeInspectionAnswers(rawAnswers: unknown): AnalyzedAnswersResult {
  const sectionScoresByColumn: AnalyzedAnswersResult['sectionScoresByColumn'] = {
    service_score: null,
    meat_score: null,
    food_score: null,
    tortilla_score: null,
    cleaning_score: null,
    log_score: null,
    grooming_score: null,
    equipment_score: null,
  }

  const result: AnalyzedAnswersResult = {
    sectionScoresByColumn,
    overall_score: null,
    failed_items_count: 0,
    partial_items_count: 0,
    inline_comments_count: 0,
    findings_count: 0,
    scored_items_count: 0,
    na_items_count: 0,
    findings: [],
    comments: [],
  }

  if (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers)) {
    return result
  }

  const answersObj = rawAnswers as Record<string, any>
  const textPhotosRaw =
    answersObj.__text_photos && typeof answersObj.__text_photos === 'object'
      ? (answersObj.__text_photos as Record<string, unknown>)
      : {}
  const questionPhotosRaw =
    answersObj.__question_photos && typeof answersObj.__question_photos === 'object'
      ? (answersObj.__question_photos as Record<string, unknown>)
      : {}

  const textPhotosNormalized = new Map<string, string[]>()
  for (const [k, v] of Object.entries(textPhotosRaw)) {
    if (Array.isArray(v)) {
      const urls = v.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
      if (urls.length > 0) textPhotosNormalized.set(normalizeTextKey(k), urls)
    }
  }

  const columnAgg = new Map<
    keyof AnalyzedAnswersResult['sectionScoresByColumn'],
    { sum: number; count: number }
  >()
  let totalSum = 0
  let totalCount = 0

  for (const [sectionTitle, sectionData] of Object.entries(answersObj)) {
    if (sectionTitle.startsWith('__')) continue
    if (!sectionData || typeof sectionData !== 'object' || !sectionData.items || typeof sectionData.items !== 'object') {
      continue
    }

    const colKey = resolveSectionColumnKey(sectionTitle)
    let secSum = 0
    let secCount = 0

    for (const [itemKey, itemRaw] of Object.entries(sectionData.items as Record<string, any>)) {
      if (!itemRaw || typeof itemRaw !== 'object') continue
      const label = String(itemRaw.label || itemKey || 'Pregunta').trim()
      const comment = typeof itemRaw.comment === 'string' ? itemRaw.comment.trim() : ''
      const rawScore = itemRaw.score
      const { numeric, isNA } = parseItemNumericScore(rawScore)

      if (isNA) {
        result.na_items_count += 1
      } else if (numeric !== null) {
        secSum += numeric
        secCount += 1
        totalSum += numeric
        totalCount += 1
      }

      const isFail = numeric === 0
      const isPartial = numeric !== null && numeric > 0 && numeric < 100
      const hasComment = comment.length > 0

      if (isFail) result.failed_items_count += 1
      if (isPartial) result.partial_items_count += 1
      if (hasComment) {
        result.inline_comments_count += 1
        result.comments.push({
          section: sectionTitle,
          question: label,
          comment,
          score: numeric !== null ? numeric : (rawScore ?? null),
        })
      }

      if (isFail || isPartial) {
        result.findings_count += 1
      }

      if (isFail || isPartial || hasComment) {
        const itemPhotos = new Set<string>()
        if (Array.isArray(itemRaw.photos)) {
          for (const u of itemRaw.photos) {
            if (typeof u === 'string' && u.trim()) itemPhotos.add(u.trim())
          }
        }
        const qId = itemRaw.question_id ?? itemRaw.questionId ?? null
        if (qId !== null && qId !== undefined && Array.isArray(questionPhotosRaw[String(qId)])) {
          for (const u of questionPhotosRaw[String(qId)] as unknown[]) {
            if (typeof u === 'string' && u.trim()) itemPhotos.add(u.trim())
          }
        }
        const byText = textPhotosNormalized.get(normalizeTextKey(label))
        if (byText) {
          for (const u of byText) itemPhotos.add(u)
        }

        result.findings.push({
          section: sectionTitle,
          sectionKey: colKey,
          label,
          score: numeric !== null ? numeric : (rawScore ?? null),
          severity: isFail ? 'fail' : isPartial ? 'partial' : 'note',
          comment,
          photos: Array.from(itemPhotos),
        })
      }
    }

    if (colKey && secCount > 0) {
      const prev = columnAgg.get(colKey) || { sum: 0, count: 0 }
      columnAgg.set(colKey, { sum: prev.sum + secSum, count: prev.count + secCount })
    }
  }

  for (const [colKey, agg] of columnAgg.entries()) {
    if (agg.count > 0) {
      sectionScoresByColumn[colKey] = Math.round(agg.sum / agg.count)
    }
  }

  result.scored_items_count = totalCount
  result.overall_score = totalCount > 0 ? Math.round(totalSum / totalCount) : null
  return result
}

/**
 * Valida proximidad GPS estricta (`<= 100 m`) usando `haversineDistanceMiles` de `lib/store-coordinates.ts`
 * contra el pin canónico de `CANONICAL_STORE_COORDINATES` y las coordenadas de `public.stores`.
 */
export function validateStoreGpsProximity(
  store: Pick<ActiveStoreRow, 'id' | 'name' | 'displayName' | 'latitude' | 'longitude'>,
  userLat: unknown,
  userLng: unknown,
  maxMeters: number = INSPECTION_MAX_GPS_METERS
): {
  ok: boolean
  distanceMeters: number | null
  maxMeters: number
  error?: string
} {
  const lat = typeof userLat === 'number' ? userLat : Number(userLat)
  const lng = typeof userLng === 'number' ? userLng : Number(userLng)

  if (
    userLat === null ||
    userLat === undefined ||
    userLng === null ||
    userLng === undefined ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180 ||
    (lat === 0 && lng === 0)
  ) {
    return {
      ok: false,
      distanceMeters: null,
      maxMeters,
      error: 'Se requieren coordenadas GPS válidas (latitud/longitud) para registrar la inspección.',
    }
  }

  const candidatePins: Array<{ lat: number; lng: number }> = []
  if (
    store.latitude !== null &&
    store.longitude !== null &&
    Number.isFinite(store.latitude) &&
    Number.isFinite(store.longitude)
  ) {
    candidatePins.push({ lat: store.latitude, lng: store.longitude })
  }

  const canonicalKey = normalizeStoreName(store.displayName || store.name)
  const canonicalByName = CANONICAL_STORE_COORDINATES[canonicalKey]
  const canonicalById = Object.values(CANONICAL_STORE_COORDINATES).find((c) => c.id === store.id)
  const canonical = canonicalById || canonicalByName
  if (canonical && Number.isFinite(canonical.lat) && Number.isFinite(canonical.lng)) {
    candidatePins.push({ lat: canonical.lat, lng: canonical.lng })
  }

  if (candidatePins.length === 0) {
    return {
      ok: false,
      distanceMeters: null,
      maxMeters,
      error: `La sucursal ${store.displayName} no tiene coordenadas GPS configuradas en el sistema.`,
    }
  }

  let bestMeters = Infinity
  for (const pin of candidatePins) {
    const miles = haversineDistanceMiles(lat, lng, pin.lat, pin.lng)
    const meters = miles * METERS_PER_MILE
    if (meters < bestMeters) bestMeters = meters
  }

  const rounded = Math.round(bestMeters)
  if (bestMeters > maxMeters) {
    return {
      ok: false,
      distanceMeters: rounded,
      maxMeters,
      error: `Ubicación GPS fuera de rango para ${store.displayName}: ${rounded}m detectados (máximo permitido: ${maxMeters}m). Debes estar físicamente en la sucursal.`,
    }
  }

  return { ok: true, distanceMeters: rounded, maxMeters }
}

export interface ActiveStoreManagerRow {
  id: number
  email: string | null
  full_name: string | null
  role: string
}

/**
 * Encuentra únicamente managers ACTIVOS (`is_active = true`) asignados exactamente a la sucursal
 * (por `store_id` numérico o match exacto de código/nombre en `store_scope`; jamás `.includes` numérico).
 */
export async function findActiveStoreManagers(
  storeId: number,
  storeCode?: string | null,
  storeName?: string | null
): Promise<ActiveStoreManagerRow[]> {
  const { data: users, error } = await supabaseAdmin
    .from('users')
    .select('id, email, full_name, role, store_id, store_scope, is_active')
    .in('role', ['manager', 'gerente', 'general_manager'])
    .eq('is_active', true)

  if (error || !users) {
    console.error('❌ [Inspections] Error fetching active managers:', error)
    return []
  }

  const normCode = storeCode ? String(storeCode).trim().toUpperCase() : ''
  const normDisplay = normalizeTextKey(formatStoreDisplayName({ id: storeId, name: storeName, code: storeCode }))
  const normRaw = normalizeTextKey(storeName || '')

  return users
    .filter((u: any) => {
      if (u.store_id !== null && u.store_id !== undefined && Number(u.store_id) === Number(storeId)) {
        return true
      }
      const scopeTokens = extractScopeTokens(u.store_scope, null)
      for (const tok of scopeTokens) {
        if (/^\d+$/.test(tok) && Number(tok) === Number(storeId)) return true
        if (normCode && tok.toUpperCase() === normCode) return true
        const normTok = normalizeTextKey(formatStoreDisplayName(tok) || tok)
        if (normTok && (normTok === normDisplay || normTok === normRaw)) return true
      }
      return false
    })
    .map((u: any) => ({
      id: Number(u.id),
      email: u.email ? String(u.email).trim() : null,
      full_name: u.full_name ? String(u.full_name).trim() : null,
      role: String(u.role || 'manager'),
    }))
}

export async function findActiveAdminUserIds(): Promise<number[]> {
  const { data } = await supabaseAdmin
    .from('users')
    .select('id')
    .in('role', ['admin', 'administrador'])
    .eq('is_active', true)
  return (data || []).map((u: any) => Number(u.id)).filter((id) => Number.isFinite(id) && id > 0)
}

/**
 * Envía el correo HTML de observaciones/hallazgos al gerente activo de la sucursal usando
 * `preferredUserId: inspectorId` (Gmail OAuth del supervisor) con respaldo automático
 * `noreply@tacosgavilan.com` + `replyTo` del supervisor, e inserta campanas internas.
 */
export async function dispatchInspectionCommentsNotification(params: {
  inspectionId: number
  storeId: number
  storeCode?: string | null
  storeName?: string | null
  inspectorId: number
  inspectorName: string
  inspectorEmail?: string | null
  inspectionDate: string
  overallScore: number | null
  comments: ExtractedCommentItem[]
  findings?: ExtractedFindingItem[]
  observaciones?: string | null
}): Promise<{
  sentTo: number
  delivered: number
  bellNotifications: number
  providerUsed?: string
  errors: string[]
}> {
  const managers = await findActiveStoreManagers(params.storeId, params.storeCode, params.storeName)
  const cleanStoreName =
    formatStoreDisplayName({ id: params.storeId, name: params.storeName, code: params.storeCode }) ||
    'Tacos Gavilan'

  const detailItems: Array<{ question: string; comment: string; badge?: string }> = []
  const seenKeys = new Set<string>()

  for (const c of params.comments) {
    const k = `${normalizeTextKey(c.question)}::${normalizeTextKey(c.comment)}`
    seenKeys.add(k)
    detailItems.push({
      question: c.question,
      comment: c.comment,
      badge: c.score === 0 ? 'NO CUMPLE' : typeof c.score === 'number' && c.score < 100 ? `PARCIAL (${c.score}%)` : undefined,
    })
  }

  for (const f of params.findings || []) {
    if (f.severity === 'fail' || f.severity === 'partial') {
      const note = f.comment || (f.severity === 'fail' ? 'Punto marcado como No Cumple (0%).' : `Punto marcado como Parcial (${f.score}%).`)
      const k = `${normalizeTextKey(f.label)}::${normalizeTextKey(note)}`
      if (!seenKeys.has(k)) {
        seenKeys.add(k)
        detailItems.push({
          question: f.label,
          comment: note,
          badge: f.severity === 'fail' ? 'NO CUMPLE' : `PARCIAL (${f.score}%)`,
        })
      }
    }
  }

  if (detailItems.length === 0 && params.observaciones && params.observaciones.trim()) {
    detailItems.push({
      question: 'Observaciones Generales',
      comment: params.observaciones.trim(),
    })
  }

  if (detailItems.length === 0 || managers.length === 0) {
    return { sentTo: 0, delivered: 0, bellNotifications: 0, errors: [] }
  }

  const managerEmails = Array.from(
    new Set(managers.map((m) => m.email).filter((e): e is string => Boolean(e && e.trim())))
  )

  const inspectionDateLabel = formatDateEsMxLA(params.inspectionDate)
  const safeStoreName = escapeHtml(cleanStoreName)
  const safeInspectorName = escapeHtml(params.inspectorName || 'Supervisor')
  const safeInspectionDate = escapeHtml(inspectionDateLabel)
  const scoreVal = params.overallScore ?? 0
  const scoreBg = scoreVal >= 87 ? '#dcfce7' : scoreVal >= 70 ? '#fef3c7' : '#fee2e2'
  const scoreColor = scoreVal >= 87 ? '#166534' : scoreVal >= 70 ? '#92400e' : '#991b1b'
  const appBaseUrl = (process.env.NEXT_PUBLIC_APP_URL || 'https://tacosgavilan.com').replace(/\/+$/, '')
  const safeInspectionLink = `${appBaseUrl}/inspecciones?openId=${encodeURIComponent(String(params.inspectionId))}`

  const rowsHtml = detailItems
    .map(
      (c) => `
        <tr>
          <td style="padding: 12px; border-bottom: 1px solid #e5e7eb; font-size: 14px; color: #374151; font-weight: bold;">
            ${escapeHtml(c.question)}
            ${
              c.badge
                ? `<div style="margin-top: 4px; display: inline-block; font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 99px; background: ${
                    c.badge === 'NO CUMPLE' ? '#fee2e2' : '#fef3c7'
                  }; color: ${c.badge === 'NO CUMPLE' ? '#991b1b' : '#92400e'};">${escapeHtml(c.badge)}</div>`
                : ''
            }
          </td>
          <td style="padding: 12px; border-bottom: 1px solid #e5e7eb; font-size: 14px; color: #1f2937; background: #fdf2f2; border-left: 4px solid #dc2626;">
            &quot;${escapeHtml(c.comment)}&quot;
          </td>
        </tr>
      `
    )
    .join('')

  const fullHtml = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <title>Hallazgos y Comentarios de Inspección — Tacos Gavilan</title>
    </head>
    <body style="margin: 0; padding: 24px 16px; font-family: -apple-system, BlinkMacSystemFont, Arial, sans-serif; background: #f3f4f6;">
      <table role="presentation" style="max-width: 620px; width: 100%; margin: 0 auto; background: #ffffff; border-radius: 14px; border: 1px solid #e2e8f0; overflow: hidden;">
        <tr>
          <td style="background: #dc2626; padding: 24px; text-align: center;">
            <h1 style="margin: 0; color: #ffffff; font-size: 22px; font-weight: 800;">Observaciones de Supervisión</h1>
            <p style="margin: 6px 0 0 0; color: #fee2e2; font-size: 14px; font-weight: 600; letter-spacing: 0.04em;">${safeStoreName} · Tacos Gavilan</p>
          </td>
        </tr>
        <tr>
          <td style="padding: 24px;">
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px; margin-bottom: 20px;">
              <table style="width: 100%;">
                <tr>
                  <td style="font-size: 12px; color: #64748b; font-weight: bold;">SUPERVISOR</td>
                  <td style="font-size: 12px; color: #64748b; font-weight: bold; text-align: right;">FECHA</td>
                </tr>
                <tr>
                  <td style="font-size: 15px; color: #0f172a; font-weight: 800;">${safeInspectorName}</td>
                  <td style="font-size: 15px; color: #0f172a; font-weight: 800; text-align: right;">${safeInspectionDate}</td>
                </tr>
                <tr>
                  <td colspan="2" style="padding-top: 12px;">
                    <span style="display: inline-block; background: ${scoreBg}; color: ${scoreColor}; padding: 4px 12px; border-radius: 99px; font-weight: 800; font-size: 13px;">
                      Puntaje: ${params.overallScore !== null ? `${scoreVal}%` : 'N/A'} · ${detailItems.length} observación(es)
                    </span>
                  </td>
                </tr>
              </table>
            </div>

            <h3 style="margin: 0 0 12px 0; color: #0f172a; font-size: 16px; font-weight: 800;">Detalle para Atención y Corrección:</h3>
            <table role="presentation" style="width: 100%; border-collapse: collapse;">
              <thead style="background: #f1f5f9;">
                <tr>
                  <th style="padding: 10px; text-align: left; font-size: 12px; color: #475569; text-transform: uppercase;">Punto Evaluado</th>
                  <th style="padding: 10px; text-align: left; font-size: 12px; color: #475569; text-transform: uppercase;">Observación</th>
                </tr>
              </thead>
              <tbody>
                ${rowsHtml}
              </tbody>
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding: 20px 24px; background: #f8fafc; border-top: 1px solid #e2e8f0; text-align: center;">
            <p style="margin: 0; color: #64748b; font-size: 12px;">Mensaje generado por el Sistema de Monitoreo de Tacos Gavilan. Revisa el detalle completo y las fotos de la inspección en el sistema.</p>
            <div style="margin-top: 14px;">
              <a href="${safeInspectionLink}" style="display: inline-block; background: #dc2626; color: #ffffff; padding: 10px 20px; border-radius: 8px; text-decoration: none; font-weight: bold; font-size: 14px;">Ver Inspección</a>
            </div>
          </td>
        </tr>
      </table>
    </body>
    </html>
  `

  let delivered = 0
  let providerUsed: string | undefined
  const errors: string[] = []

  // Regla #1 confirmada por Carlos: el correo sale del Gmail del supervisor (`preferredUserId`),
  // con respaldo automático `noreply@tacosgavilan.com` y `replyTo` del supervisor.
  for (const toEmail of managerEmails) {
    try {
      const mailRes = await sendSystemEmail({
        fromName: `${params.inspectorName || 'Supervisor'} — Tacos Gavilan`,
        to: toEmail,
        replyTo: params.inspectorEmail || undefined,
        preferredUserId: params.inspectorId,
        subject: `Observaciones de Inspección: ${cleanStoreName} (${inspectionDateLabel})`,
        html: fullHtml,
      })
      delivered += 1
      providerUsed = mailRes.providerUsed
    } catch (err: any) {
      const msg = err?.message || String(err)
      console.error(`❌ [Inspections] Email failed for ${toEmail}:`, msg)
      errors.push(`${toEmail}: ${msg}`)
    }
  }

  // Campana interna para managers activos de la sucursal
  let bellCount = 0
  if (managers.length > 0) {
    const bellNotifs = managers.map((m) => ({
      user_id: String(m.id),
      title: `Observaciones en Inspección: ${cleanStoreName}`,
      message: `${params.inspectorName} registró ${detailItems.length} hallazgo(s)/comentario(s) en ${cleanStoreName}.`,
      type: 'alert',
      link: `/inspecciones?openId=${params.inspectionId}`,
      reference_id: String(params.inspectionId),
      reference_type: 'supervisor_inspection',
    }))
    const { error: bellErr } = await supabaseAdmin.from('notifications').insert(bellNotifs)
    if (bellErr) {
      console.error('❌ [Inspections] Error inserting manager bell notifications:', bellErr.message)
      errors.push(`bell: ${bellErr.message}`)
    } else {
      bellCount = bellNotifs.length
    }
  }

  if (delivered > 0 || bellCount > 0) {
    await supabaseAdmin
      .from('supervisor_inspections')
      .update({ notificaciones_enviadas: true })
      .eq('id', params.inspectionId)
  }

  return {
    sentTo: managerEmails.length,
    delivered,
    bellNotifications: bellCount,
    providerUsed,
    errors,
  }
}

export interface MissingPhotoQuestionItem {
  questionId: number
  section: string
  sectionEn: string
  label: string
  labelEn: string
  reason: PhotoPolicy
  isSurpriseToday: boolean
}

export interface MissingFindingCommentItem {
  questionId: number
  section: string
  sectionEn: string
  label: string
  labelEn: string
  reason: PhotoPolicy
}

export interface InspectionPhotoPolicyValidationResult {
  ok: boolean
  missingPhotoQuestions: MissingPhotoQuestionItem[]
  missingFindingComments: MissingFindingCommentItem[]
  photoPolicySummary: {
    fixedCount: number
    rotatingSelectedIds: number[]
    findingPhotosRequired: number
  }
}

function collectNonEmptyStrings(arr: unknown): string[] {
  if (!Array.isArray(arr)) return []
  return arr.filter((u): u is string => typeof u === 'string' && u.trim().length > 0).map((u) => u.trim())
}

/**
 * Valida autoritativamente en servidor la política híbrida de fotos en 3 capas (`always`,
 * `rotating` determinista por sucursal + día laboral LA, `on_finding` al marcar PARCIAL/NO CUMPLE)
 * y la exigencia de comentario explicativo ante hallazgos (`commentRequiredOnFinding`), usando
 * la misma consulta escalar de `supervisor_inspection_v1` y el mismo motor `lib/inspection-photo-rotation.ts`.
 */
export async function validateInspectionPhotoPolicy(
  supabase: SupabaseClient,
  params: {
    storeId: number | string
    hasDriveThru: boolean
    businessDateLA: string
    answers: unknown
    templateCode?: string
  }
): Promise<InspectionPhotoPolicyValidationResult> {
  const templateCode = params.templateCode || 'supervisor_inspection_v1'

  const { data: templateData, error: tplErr } = await supabase
    .from('templates')
    .select('id, code')
    .eq('code', templateCode)
    .eq('active', true)
    .order('id', { ascending: true })
    .limit(1)
    .maybeSingle()

  if (tplErr) {
    throw new Error(`Error cargando plantilla ${templateCode}: ${tplErr.message}`)
  }

  if (!templateData?.id) {
    return {
      ok: true,
      missingPhotoQuestions: [],
      missingFindingComments: [],
      photoPolicySummary: { fixedCount: 0, rotatingSelectedIds: [], findingPhotosRequired: 0 },
    }
  }

  const { data: sectionsData, error: secErr } = await supabase
    .from('template_sections')
    .select('id, title, title_en, order_index')
    .eq('template_id', templateData.id)
    .order('order_index', { ascending: true })
    .order('id', { ascending: true })

  if (secErr) {
    throw new Error(`Error cargando secciones de plantilla: ${secErr.message}`)
  }

  const sections = sectionsData || []
  if (sections.length === 0) {
    return {
      ok: true,
      missingPhotoQuestions: [],
      missingFindingComments: [],
      photoPolicySummary: { fixedCount: 0, rotatingSelectedIds: [], findingPhotosRequired: 0 },
    }
  }

  const sectionById = new Map<number, { title: string; titleEn: string }>()
  const sectionIds: number[] = []
  for (const s of sections) {
    const sid = Number(s.id)
    if (!Number.isFinite(sid)) continue
    sectionIds.push(sid)
    const titleEs = String(s.title || '').trim()
    sectionById.set(sid, {
      title: titleEs,
      titleEn: String(s.title_en || '').trim() || titleEs,
    })
  }

  const { data: questionsData, error: qErr } = await supabase
    .from('template_questions')
    .select(
      'id, section_id, text, text_en, type, required_photo, required_comment, photo_policy, applies_only_drivethru, active, order_index'
    )
    .in('section_id', sectionIds)
    .or('active.is.null,active.eq.true')
    .order('order_index', { ascending: true })
    .order('id', { ascending: true })

  if (qErr) {
    throw new Error(`Error cargando preguntas de plantilla: ${qErr.message}`)
  }

  const questions = (questionsData || []) as Array<
    PhotoPolicyQuestionLike & {
      id: number
      section_id: number
      text: string
      text_en?: string | null
    }
  >

  const rotatingIds = selectDailyRotatingPhotoQuestionIds(
    questions,
    params.storeId,
    params.businessDateLA,
    {
      count: ROTATING_PHOTO_COUNT_PER_VISIT,
      hasDriveThru: params.hasDriveThru,
    }
  )

  // Indexar respuestas, comentarios y fotos desde `answers` (soporta formato rico ES/EN, plano por ID y __question_photos / __text_photos)
  const answersObj =
    params.answers && typeof params.answers === 'object' && !Array.isArray(params.answers)
      ? (params.answers as Record<string, any>)
      : {}

  const questionPhotosRaw =
    answersObj.__question_photos && typeof answersObj.__question_photos === 'object'
      ? (answersObj.__question_photos as Record<string, unknown>)
      : {}
  const questionCommentsRaw =
    answersObj.__question_comments && typeof answersObj.__question_comments === 'object'
      ? (answersObj.__question_comments as Record<string, unknown>)
      : {}
  const textPhotosRaw =
    answersObj.__text_photos && typeof answersObj.__text_photos === 'object'
      ? (answersObj.__text_photos as Record<string, unknown>)
      : {}

  const textPhotosMap = new Map<string, string[]>()
  for (const [k, v] of Object.entries(textPhotosRaw)) {
    const urls = collectNonEmptyStrings(v)
    if (urls.length > 0) {
      textPhotosMap.set(normalizeTextKey(k), urls)
    }
  }

  type ExtractedEntry = { value: unknown; comment: string; photos: string[] }
  const byQuestionId = new Map<number, ExtractedEntry>()
  const byNormalizedText = new Map<string, ExtractedEntry>()

  const registerTextKeys = (entry: ExtractedEntry, candidates: unknown[]) => {
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim()) {
        const nk = normalizeTextKey(c)
        if (nk && !byNormalizedText.has(nk)) {
          byNormalizedText.set(nk, entry)
        }
      }
    }
  }

  for (const [key, val] of Object.entries(answersObj)) {
    if (key.startsWith('__')) continue
    if (val && typeof val === 'object' && !Array.isArray(val) && val.items && typeof val.items === 'object') {
      for (const [itemKey, itemRaw] of Object.entries(val.items as Record<string, any>)) {
        if (!itemRaw || typeof itemRaw !== 'object') continue
        const entry: ExtractedEntry = {
          value: itemRaw.score !== undefined ? itemRaw.score : itemRaw.value !== undefined ? itemRaw.value : itemRaw.response,
          comment: typeof itemRaw.comment === 'string' ? itemRaw.comment.trim() : '',
          photos: collectNonEmptyStrings(itemRaw.photos),
        }
        const rawId = itemRaw.question_id ?? itemRaw.questionId ?? itemRaw.id ?? (/^\d+$/.test(itemKey) ? itemKey : null)
        const numId = rawId !== null && rawId !== undefined ? Number(rawId) : NaN
        if (Number.isFinite(numId) && numId > 0) {
          byQuestionId.set(numId, entry)
        }
        registerTextKeys(entry, [itemRaw.original_text, itemRaw.label, itemRaw.display_label])
      }
    } else if (/^\d+$/.test(key)) {
      const numId = Number(key)
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const obj = val as Record<string, any>
        byQuestionId.set(numId, {
          value: obj.score !== undefined ? obj.score : obj.value !== undefined ? obj.value : obj.response,
          comment: typeof obj.comment === 'string' ? obj.comment.trim() : '',
          photos: collectNonEmptyStrings(obj.photos),
        })
      } else {
        byQuestionId.set(numId, {
          value: val,
          comment: '',
          photos: [],
        })
      }
    }
  }

  const missingPhotoQuestions: MissingPhotoQuestionItem[] = []
  const missingFindingComments: MissingFindingCommentItem[] = []
  let fixedCount = 0
  let findingPhotosRequired = 0

  for (const q of questions) {
    const qId = Number(q.id)
    if (!Number.isFinite(qId)) continue

    const secInfo = sectionById.get(Number(q.section_id)) || { title: 'General', titleEn: 'General' }
    const textEs = String(q.text || '').trim()
    const textEn = String(q.text_en || '').trim() || textEs
    const policy = normalizePhotoPolicy(q)

    if (!isDriveThruQuestionAutoNA(q, params.hasDriveThru) && (policy === 'always' || q.type === 'photo')) {
      fixedCount += 1
    }

    const matched =
      byQuestionId.get(qId) ||
      byNormalizedText.get(normalizeTextKey(textEs)) ||
      (q.text_en ? byNormalizedText.get(normalizeTextKey(q.text_en)) : undefined)

    const answerValue = matched?.value
    const rawFallbackComment = questionCommentsRaw[String(qId)]
    const comment =
      (matched?.comment || '').trim() ||
      (typeof rawFallbackComment === 'string' ? rawFallbackComment.trim() : '')

    const photoSet = new Set<string>()
    for (const u of matched?.photos || []) photoSet.add(u)
    for (const u of collectNonEmptyStrings(questionPhotosRaw[String(qId)])) photoSet.add(u)
    for (const u of textPhotosMap.get(normalizeTextKey(textEs)) || []) photoSet.add(u)
    if (q.text_en) {
      for (const u of textPhotosMap.get(normalizeTextKey(q.text_en)) || []) photoSet.add(u)
    }

    const req = getEffectivePhotoRequirement(q, {
      rotatingIds,
      answerValue,
      hasDriveThru: params.hasDriveThru,
    })

    if (req.required && req.reason === 'on_finding') {
      findingPhotosRequired += 1
    }

    if (req.required && photoSet.size === 0) {
      missingPhotoQuestions.push({
        questionId: qId,
        section: secInfo.title,
        sectionEn: secInfo.titleEn,
        label: textEs,
        labelEn: textEn,
        reason: req.reason,
        isSurpriseToday: req.isSurpriseToday,
      })
    }

    if (req.commentRequiredOnFinding && comment.length === 0) {
      missingFindingComments.push({
        questionId: qId,
        section: secInfo.title,
        sectionEn: secInfo.titleEn,
        label: textEs,
        labelEn: textEn,
        reason: req.reason,
      })
    }
  }

  return {
    ok: missingPhotoQuestions.length === 0 && missingFindingComments.length === 0,
    missingPhotoQuestions,
    missingFindingComments,
    photoPolicySummary: {
      fixedCount,
      rotatingSelectedIds: Array.from(rotatingIds).sort((a, b) => a - b),
      findingPhotosRequired,
    },
  }
}

/**
 * Sincroniza automáticamente el traslado inter-tienda del supervisor en `supervisor_mileage_trips`
 * delegando al motor autoritativo unificado `lib/miles-sync-engine.ts` (`syncInspectionToMileageRealtime`):
 * - Cero duplicados (incluso 3h+ después de GPS / QuickDrive) y cero viajes fantasma en multi-tramo `A→X→B`.
 * - Soporta re-visitas reales el mismo día (`A→B→A`), `is_round_trip` y regla IRS Commute.
 * - Inserción atómica vía `public.insert_mileage_trip_atomic` sin columnas generadas y distancia calibrada `1.10x`.
 */
export async function autoSyncInspectionMileage(params: {
  supervisorId: number
  supervisorName: string
  supervisorEmail?: string | null
  targetStoreId: number
  businessDate: string
  currentInspectionId?: number
  referenceCreatedAt?: string | null
  latitude?: number | null
  longitude?: number | null
}): Promise<RealtimeSyncResult> {
  return syncInspectionToMileageRealtime(supabaseAdmin, {
    supervisorId: params.supervisorId,
    supervisorName: params.supervisorName,
    supervisorEmail: params.supervisorEmail,
    targetStoreId: params.targetStoreId,
    businessDate: params.businessDate,
    currentInspectionId: params.currentInspectionId,
    referenceCreatedAt: params.referenceCreatedAt ?? null,
    latitude: params.latitude ?? null,
    longitude: params.longitude ?? null,
  })
}

/**
 * Ventana máxima (10 min) para considerar un reintento de red con la misma `idempotency_key`
 * como duplicado legítimo incluso si el selfie hubiera sido reemplazado.
 */
export const IDEMPOTENCY_RETRY_WINDOW_MS = 10 * 60 * 1000

/**
 * Evalúa si una fila existente en `supervisor_inspections` que coincide por `idempotency_key`
 * es realmente un reintento legítimo (doble toque / reconexión LTE) de la MISMA inspección,
 * o si se trata de una llave vieja/reutilizada de otra tienda u otra visita (ej. borrador
 * huérfano en `localStorage` o `bfcache` de Safari) que JAMÁS debe tragarse una inspección nueva.
 */
export function isGenuineIdempotentInspectionMatch(
  existing: {
    store_id?: number | string | null
    inspector_id?: number | string | null
    inspection_date?: string | null
    inspector_photo_url?: string | null
    created_at?: string | null
  },
  incoming: {
    storeId: number
    inspectorId: number
    businessDate: string
    inspectorPhotoUrl: string
    nowMs?: number
  }
): { isMatch: boolean; reason: string } {
  if (Number(existing.store_id) !== Number(incoming.storeId)) {
    return { isMatch: false, reason: 'store_mismatch' }
  }
  if (Number(existing.inspector_id) !== Number(incoming.inspectorId)) {
    return { isMatch: false, reason: 'inspector_mismatch' }
  }
  const existingDate = String(existing.inspection_date || '').slice(0, 10)
  if (existingDate && existingDate !== incoming.businessDate) {
    return { isMatch: false, reason: 'business_date_mismatch' }
  }

  const existingSelfie = String(existing.inspector_photo_url || '').trim()
  const incomingSelfie = String(incoming.inspectorPhotoUrl || '').trim()
  if (existingSelfie && incomingSelfie && existingSelfie === incomingSelfie) {
    return { isMatch: true, reason: 'same_store_inspector_and_selfie' }
  }

  const createdMs = existing.created_at ? Date.parse(existing.created_at) : NaN
  const nowMs = incoming.nowMs ?? Date.now()
  if (Number.isFinite(createdMs) && Math.abs(nowMs - createdMs) <= IDEMPOTENCY_RETRY_WINDOW_MS) {
    return { isMatch: true, reason: 'same_store_within_retry_window' }
  }

  return { isMatch: false, reason: 'stale_key_new_visit' }
}
