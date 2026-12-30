/**
 * @module sync-planner-to-schedules
 * @description Sincroniza y reconcilia los turnos publicados de Managers y Asistentes desde el Planificador (`shifts`)
 * hacia la matriz quincenal de Supervisores (`schedules`), garantizando cero doble captura y trazabilidad real.
 *
 * @businessRules
 * 1. Solo se sincronizan turnos en estado `'published'` (nunca borradores `'draft'`).
 * 2. Solo se sincronizan colaboradores de liderazgo de tienda (Managers y Asistentes). Los turnos de cocina/cajas
 *    permanecen exclusivamente en `/planificador`.
 * 3. Los turnos de los Supervisores nunca se sobreescriben ni se eliminan.
 * 4. Protección de Semana 2 (semanas no publicadas): al sincronizar un rango multi-semana (ej. 14 días),
 *    cada semana Lun–Dom se evalúa por separado. Si una semana tiene 0 turnos publicados en `/planificador`,
 *    NO se borran los turnos preliminares ya capturados en `/horarios` (salvo `allowClearEmptyWeek: true`
 *    cuando el usuario borró explícitamente turnos publicados desde `/planificador`).
 * 5. Protección de Ausencias Oficiales (RONOS / Enfermedad / Vacaciones / Permiso):
 *    si existe una ausencia registrada en `schedules` para ese `(user_id, date)`, NUNCA se borra ni se
 *    sobrescribe al sincronizar `/planificador`; se reporta como conflicto en `absenceConflicts`.
 * 6. Reemplazo seguro (UPSERT primero, DELETE obsoletos después) para evitar pérdida de datos ante fallos.
 * 7. Vinculación resiliente sin truncamiento a 1,000 filas (`toast_employees` tiene >2,200 registros):
 *    primero busca por `toast_guid` en lotes <=150 y, para usuarios sin GUID, consulta solo los empleados
 *    de esa sucursal vía `contains('store_ids', [store.external_id])`.
 * 8. Conversión estricta de huso horario `America/Los_Angeles` (soporta cierres post-medianoche `< 6:00 AM`).
 *
 * @dataFlow
 * - Lee de: `stores`, `users`, `toast_employees`, `shifts` (solo columnas escalares).
 * - Escribe en: `schedules` (`source = 'planner'`, `source_updated_at = now`).
 * - Reporta reconciliación de solo lectura vía `getPlannerSyncStatus`.
 *
 * @notes
 * - [2026-12-29] Fix crítico: eliminado `.limit(1000)` en `toast_employees`, eliminado `SELECT *` en `shifts`,
 *   eliminado `DELETE` previo al `UPSERT`, agregada protección de Semana 2 y ausencias RONOS, y agregado
 *   soporte explícito para `assistant_manager` / `general_manager` y `allowClearEmptyWeek`.
 */

import { SupabaseClient } from '@supabase/supabase-js'
import { getSupabaseAdminClient } from './supabase'
import {
  HORARIOS_TZ,
  REGULAR_PRESETS,
  getAbsenceType,
  isStoreLeadershipRole,
  isValidDateISO,
  diffDaysISO,
  normalizeHHMM,
  normalizeLabel,
  splitRangeIntoWeeks,
} from './horarios-logic'

/** Convierte un timestamp ISO UTC o cadena de hora al formato local `'HH:mm'` en `America/Los_Angeles`. */
export function formatToLATime(timeInput: string | null | undefined): string {
  if (!timeInput) return '00:00'
  const s = String(timeInput)
  if (!s.includes('T')) {
    return normalizeHHMM(s) || '00:00'
  }
  try {
    const d = new Date(s)
    if (Number.isNaN(d.getTime())) return '00:00'
    const formatted = new Intl.DateTimeFormat('en-GB', {
      timeZone: HORARIOS_TZ,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d)
    return formatted.startsWith('24:') ? `00:${formatted.slice(3)}` : formatted
  } catch {
    return '00:00'
  }
}

/** Convierte un timestamp ISO UTC a la fecha local `'YYYY-MM-DD'` en `America/Los_Angeles`. */
export function formatToLADate(dateOrIso: string | null | undefined): string {
  if (!dateOrIso) return ''
  const s = String(dateOrIso)
  if (!s.includes('T')) {
    return s.slice(0, 10)
  }
  try {
    const d = new Date(s)
    if (Number.isNaN(d.getTime())) return ''
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: HORARIOS_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d)
  } catch {
    return ''
  }
}

function normalizeMatchText(text: string | null | undefined): string {
  return normalizeLabel(text).replace(/[^a-z0-9]/g, '')
}

function matchPresetLabel(start: string, end: string): string {
  const s = normalizeHHMM(start)
  const e = normalizeHHMM(end)
  const preset = REGULAR_PRESETS.find(p => p.id !== 'visita' && p.start === s && p.end === e)
  if (preset) return preset.label

  const [sh] = s.split(':').map(Number)
  if (Number.isFinite(sh) && sh >= 6 && sh <= 9) return 'Apertura'
  if (Number.isFinite(sh) && sh >= 16) return 'Cierre'
  return 'Custom'
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

/** Agrupa turnos de `shifts` por `(user_id, date)` resolviendo dobles turnos por timestamp real. */
function aggregateShiftsByUserDate(
  shifts: any[],
  employeeToUserMap: Map<string, any>
): Map<string, { user: any; dateStr: string; startTime: string; endTime: string; label: string; count: number; latestCreatedAt: string | null }> {
  const rawGroups = new Map<string, Array<{ shift: any; user: any; dateStr: string }>>()

  for (const shift of shifts) {
    const user = employeeToUserMap.get(String(shift.employee_id))
    if (!user) continue
    const dateStr = (shift.shift_date ? String(shift.shift_date).slice(0, 10) : formatToLADate(shift.start_time))
    if (!isValidDateISO(dateStr)) continue

    const key = `${user.id}_${dateStr}`
    const list = rawGroups.get(key) || []
    list.push({ shift, user, dateStr })
    rawGroups.set(key, list)
  }

  const aggregated = new Map<
    string,
    { user: any; dateStr: string; startTime: string; endTime: string; label: string; count: number; latestCreatedAt: string | null }
  >()

  for (const [key, items] of rawGroups.entries()) {
    const first = items[0]
    let earliestShift = first.shift
    let latestShift = first.shift
    let minStartMs = new Date(first.shift.start_time).getTime()
    let maxEndMs = new Date(first.shift.end_time).getTime()
    let latestCreatedAt: string | null = first.shift.created_at || null

    for (let i = 1; i < items.length; i++) {
      const cur = items[i].shift
      const sMs = new Date(cur.start_time).getTime()
      const eMs = new Date(cur.end_time).getTime()
      if (Number.isFinite(sMs) && (!Number.isFinite(minStartMs) || sMs < minStartMs)) {
        minStartMs = sMs
        earliestShift = cur
      }
      if (Number.isFinite(eMs) && (!Number.isFinite(maxEndMs) || eMs > maxEndMs)) {
        maxEndMs = eMs
        latestShift = cur
      }
      if (cur.created_at && (!latestCreatedAt || cur.created_at > latestCreatedAt)) {
        latestCreatedAt = cur.created_at
      }
    }

    const startTime = formatToLATime(earliestShift.start_time)
    const endTime = formatToLATime(latestShift.end_time)
    const label = items.length > 1 ? 'Doble Turno' : matchPresetLabel(startTime, endTime)

    aggregated.set(key, {
      user: first.user,
      dateStr: first.dateStr,
      startTime,
      endTime,
      label,
      count: items.length,
      latestCreatedAt,
    })
  }

  return aggregated
}

/** Resuelve el mapeo `toast_employees.id -> users` sin truncar nunca a 1,000 filas. */
async function resolveStoreLeadershipMapping(
  supabase: SupabaseClient,
  storeExternalId: string,
  leadershipUsers: any[]
): Promise<{ employeeToUserMap: Map<string, any>; unlinkedLeaders: Array<{ id: number; name: string; role: string }> }> {
  const employeeToUserMap = new Map<string, any>()
  const toastEmployees: any[] = []
  const seenToastIds = new Set<string>()

  const userGuids = Array.from(new Set(leadershipUsers.map(u => u.toast_guid).filter(Boolean) as string[]))
  for (const batch of chunkArray(userGuids, 150)) {
    const { data: byGuid, error } = await supabase
      .from('toast_employees')
      .select('id, toast_guid, first_name, last_name, email')
      .in('toast_guid', batch)
    if (error) throw new Error(`Error consultando toast_employees por GUID: ${error.message}`)
    for (const emp of byGuid || []) {
      if (!seenToastIds.has(String(emp.id))) {
        seenToastIds.add(String(emp.id))
        toastEmployees.push(emp)
      }
    }
  }

  const missingGuidUsers = leadershipUsers.filter(u => !u.toast_guid)
  if (missingGuidUsers.length > 0 && storeExternalId) {
    const { data: storeEmps, error } = await supabase
      .from('toast_employees')
      .select('id, toast_guid, first_name, last_name, email')
      .contains('store_ids', [storeExternalId])
      .limit(500)
    if (!error && storeEmps) {
      for (const emp of storeEmps) {
        if (!seenToastIds.has(String(emp.id))) {
          seenToastIds.add(String(emp.id))
          toastEmployees.push(emp)
        }
      }
    }
  }

  const unlinkedLeaders: Array<{ id: number; name: string; role: string }> = []

  for (const u of leadershipUsers) {
    const uEmail = (u.email || '').trim().toLowerCase()
    const uNormName = normalizeMatchText(u.full_name)

    const matchedEmp =
      (u.toast_guid ? toastEmployees.find(e => e.toast_guid === u.toast_guid) : undefined) ||
      (uEmail ? toastEmployees.find(e => e.email && e.email.trim().toLowerCase() === uEmail) : undefined) ||
      (uNormName.length > 3
        ? toastEmployees.find(e => normalizeMatchText(`${e.first_name || ''} ${e.last_name || ''}`) === uNormName)
        : undefined)

    if (matchedEmp) {
      employeeToUserMap.set(String(matchedEmp.id), u)
    } else {
      unlinkedLeaders.push({ id: Number(u.id), name: u.full_name || `#${u.id}`, role: u.role || '' })
    }
  }

  return { employeeToUserMap, unlinkedLeaders }
}

export interface SyncPlannerParams {
  storeExternalId?: string
  storeNumericId?: number
  startDate: string // 'YYYY-MM-DD'
  endDate: string // 'YYYY-MM-DD'
  /** Permitir limpiar turnos de liderazgo en semanas donde ya no quedan turnos publicados (ej. clear-week / borrado explícito). */
  allowClearEmptyWeek?: boolean
  customClient?: SupabaseClient
}

export interface SyncPlannerResult {
  success: boolean
  storeId: number
  storeName: string
  syncedShiftsCount: number
  leadershipUsersCount: number
  preservedAbsencesCount: number
  skippedUnpublishedWeeks: number
  unlinkedLeaders: string[]
  details: string
}

const SHIFT_SCALAR_COLS = 'id, employee_id, store_id, shift_date, start_time, end_time, status, created_at'

/**
 * Sincroniza los turnos de liderazgo publicados de una tienda y rango desde `shifts` hacia `schedules`.
 * Evalúa cada semana Lun–Dom de manera independiente para no borrar nunca la Semana 2 no publicada
 * ni las ausencias oficiales de RONOS.
 */
export async function syncPlannerToSchedules(params: SyncPlannerParams): Promise<SyncPlannerResult> {
  const supabase = params.customClient || (await getSupabaseAdminClient())
  const { storeExternalId, storeNumericId, startDate, endDate, allowClearEmptyWeek = false } = params

  if (!isValidDateISO(startDate) || !isValidDateISO(endDate) || startDate > endDate) {
    throw new Error('Rango de fechas inválido (requiere YYYY-MM-DD con startDate <= endDate).')
  }
  if (diffDaysISO(startDate, endDate) > 35) {
    throw new Error('El rango máximo de sincronización con Planificador es de 35 días.')
  }

  // 1. Resolver tienda
  let storeQuery = supabase.from('stores').select('id, name, external_id')
  if (storeNumericId) {
    storeQuery = storeQuery.eq('id', storeNumericId)
  } else if (storeExternalId) {
    storeQuery = storeQuery.eq('external_id', storeExternalId)
  } else {
    throw new Error('Debe proveer storeExternalId o storeNumericId para sincronizar.')
  }

  const { data: store, error: storeErr } = await storeQuery.single()
  if (storeErr || !store) {
    throw new Error(`Tienda no encontrada: ${storeErr?.message || 'ID inválido'}`)
  }

  // 2. Obtener usuarios encargados activos de la sucursal (Managers y Asistentes; nunca Supervisores)
  const { data: storeUsers, error: usersErr } = await supabase
    .from('users')
    .select('id, full_name, email, role, store_id, toast_guid')
    .eq('store_id', store.id)
    .eq('is_active', true)

  if (usersErr) {
    throw new Error(`Error consultando usuarios de la tienda: ${usersErr.message}`)
  }

  const leadershipUsers = (storeUsers || []).filter(u => isStoreLeadershipRole(u.role))
  if (leadershipUsers.length === 0) {
    return {
      success: true,
      storeId: store.id,
      storeName: store.name,
      syncedShiftsCount: 0,
      leadershipUsersCount: 0,
      preservedAbsencesCount: 0,
      skippedUnpublishedWeeks: 0,
      unlinkedLeaders: [],
      details: 'No se encontraron managers o asistentes activos en users para esta tienda.',
    }
  }

  // 3. Vincular usuarios con toast_employees sin truncamiento
  const { employeeToUserMap, unlinkedLeaders } = await resolveStoreLeadershipMapping(
    supabase,
    store.external_id,
    leadershipUsers
  )
  const matchedToastIds = Array.from(employeeToUserMap.keys())
  const leadershipUserIds = Array.from(new Set(Array.from(employeeToUserMap.values()).map(u => u.id)))

  if (matchedToastIds.length === 0) {
    return {
      success: true,
      storeId: store.id,
      storeName: store.name,
      syncedShiftsCount: 0,
      leadershipUsersCount: leadershipUsers.length,
      preservedAbsencesCount: 0,
      skippedUnpublishedWeeks: 0,
      unlinkedLeaders: unlinkedLeaders.map(l => l.name),
      details: 'Ningún manager o asistente pudo vincularse con toast_employees.',
    }
  }

  // 4. Leer turnos publicados en shifts (solo columnas escalares) para el rango completo
  const publishedShifts: any[] = []
  for (const idBatch of chunkArray(matchedToastIds, 150)) {
    const { data, error: shiftsErr } = await supabase
      .from('shifts')
      .select(SHIFT_SCALAR_COLS)
      .eq('store_id', store.external_id)
      .eq('status', 'published')
      .gte('shift_date', startDate)
      .lte('shift_date', endDate)
      .in('employee_id', idBatch)
    if (shiftsErr) {
      throw new Error(`Error consultando turnos publicados en shifts: ${shiftsErr.message}`)
    }
    if (data) publishedShifts.push(...data)
  }

  // 5. Leer filas existentes de `schedules` de esos líderes para proteger ausencias oficiales
  const existingSchedules: any[] = []
  for (const uidBatch of chunkArray(leadershipUserIds, 150)) {
    const { data, error: schedErr } = await supabase
      .from('schedules')
      .select('id, user_id, store_id, date, shift_label, start_time, end_time, source')
      .eq('store_id', store.id)
      .in('user_id', uidBatch)
      .gte('date', startDate)
      .lte('date', endDate)
    if (schedErr) {
      throw new Error(`Error consultando horarios existentes en schedules: ${schedErr.message}`)
    }
    if (data) existingSchedules.push(...data)
  }

  const existingByKey = new Map<string, any>()
  for (const row of existingSchedules) {
    existingByKey.set(`${row.user_id}_${String(row.date).slice(0, 10)}`, row)
  }

  const weeks = splitRangeIntoWeeks(startDate, endDate)
  const nowIso = new Date().toISOString()
  let totalSynced = 0
  let totalPreservedAbsences = 0
  let skippedUnpublishedWeeks = 0

  for (const wk of weeks) {
    const weekShifts = publishedShifts.filter(s => {
      const d = String(s.shift_date || '').slice(0, 10)
      return d >= wk.start && d <= wk.end
    })

    // Protección crítica de Semana 2: no borrar horarios preliminares si esta semana aún no tiene turnos publicados
    if (weekShifts.length === 0 && !allowClearEmptyWeek) {
      skippedUnpublishedWeeks++
      continue
    }

    const aggregated = aggregateShiftsByUserDate(weekShifts, employeeToUserMap)
    const desiredKeys = new Set<string>(aggregated.keys())
    const rowsToUpsert: any[] = []

    for (const [key, item] of aggregated.entries()) {
      const existing = existingByKey.get(key)
      // Preservar ausencias oficiales (RONOS o ausencia explícita ya marcada) y reportarlas como conflicto
      if (existing && (existing.source === 'ronos' || getAbsenceType(existing) !== null)) {
        totalPreservedAbsences++
        continue
      }

      rowsToUpsert.push({
        user_id: item.user.id,
        store_id: store.id,
        date: item.dateStr,
        start_time: `${item.startTime}:00`,
        end_time: `${item.endTime}:00`,
        shift_label: item.label,
        role: item.user.role || 'manager',
        source: 'planner',
        source_updated_at: nowIso,
      })
    }

    // A. UPSERT primero (nunca borrar antes de asegurar el guardado exitoso)
    if (rowsToUpsert.length > 0) {
      const { error: upsertErr } = await supabase
        .from('schedules')
        .upsert(rowsToUpsert, { onConflict: 'user_id,date' })
      if (upsertErr) {
        throw new Error(`Error insertando turnos en schedules (${wk.start}–${wk.end}): ${upsertErr.message}`)
      }
      totalSynced += rowsToUpsert.length
    }

    // B. Eliminar únicamente filas obsoletas de esa semana publicada (NUNCA ausencias ni turnos RONOS ni supervisores)
    const staleIdsToDelete: string[] = []
    for (const row of existingSchedules) {
      const d = String(row.date).slice(0, 10)
      if (d < wk.start || d > wk.end) continue
      const key = `${row.user_id}_${d}`
      if (desiredKeys.has(key)) continue
      if (row.source === 'ronos' || getAbsenceType(row) !== null) {
        totalPreservedAbsences++
        continue
      }
      if (row.id) staleIdsToDelete.push(String(row.id))
    }

    for (const delBatch of chunkArray(staleIdsToDelete, 150)) {
      const { error: delErr } = await supabase.from('schedules').delete().in('id', delBatch)
      if (delErr) {
        throw new Error(`Error limpiando turnos obsoletos en schedules (${wk.start}–${wk.end}): ${delErr.message}`)
      }
    }
  }

  return {
    success: true,
    storeId: store.id,
    storeName: store.name,
    syncedShiftsCount: totalSynced,
    leadershipUsersCount: leadershipUsers.length,
    preservedAbsencesCount: totalPreservedAbsences,
    skippedUnpublishedWeeks,
    unlinkedLeaders: unlinkedLeaders.map(l => l.name),
    details:
      totalSynced > 0
        ? `Sincronizados ${totalSynced} turnos de liderazgo.`
        : skippedUnpublishedWeeks > 0
          ? 'Semana sin turnos publicados en Planificador; turnos preliminares conservados.'
          : 'Sin cambios pendientes de sincronizar.',
  }
}

export interface PlannerSyncIssueItem {
  storeId: number
  storeName: string
  userId: number
  userName: string
  role: string
  date: string
  type: 'missing_in_horarios' | 'time_mismatch' | 'absence_conflict' | 'draft_pending'
  plannerTime?: string
  horariosTime?: string
  horariosLabel?: string
}

export interface StorePlannerSyncStatus {
  storeId: number
  storeName: string
  storeExternalId: string
  publishedDays: number
  draftDays: number
  exactMatches: number
  missingInHorarios: number
  timeMismatches: number
  absenceConflicts: number
  unlinkedLeaders: Array<{ id: number; name: string; role: string }>
  lastPublishedAt: string | null
  status: 'synced' | 'needs_sync' | 'warning' | 'no_published'
}

export interface PlannerSyncReport {
  startDate: string
  endDate: string
  checkedAt: string
  totalStores: number
  syncedStores: number
  needsSyncStores: number
  warningStores: number
  noPublishedStores: number
  totalPublishedDays: number
  totalDraftDays: number
  totalExactMatches: number
  totalMissing: number
  totalMismatches: number
  totalAbsenceConflicts: number
  totalUnlinkedLeaders: number
  stores: StorePlannerSyncStatus[]
  issues: PlannerSyncIssueItem[]
}

/**
 * Auditoría de solo lectura: valida en vivo si `/horarios` coincide con los turnos publicados en `/planificador`.
 * Utiliza un número mínimo de consultas escalares agrupadas (seguro para `ci_small`).
 */
export async function getPlannerSyncStatus(params: {
  startDate: string
  endDate: string
  storeId?: number | null
  customClient?: SupabaseClient
}): Promise<PlannerSyncReport> {
  const supabase = params.customClient || (await getSupabaseAdminClient())
  const { startDate, endDate, storeId } = params

  if (!isValidDateISO(startDate) || !isValidDateISO(endDate) || startDate > endDate) {
    throw new Error('Rango de fechas inválido (requiere YYYY-MM-DD con startDate <= endDate).')
  }
  if (diffDaysISO(startDate, endDate) > 35) {
    throw new Error('El rango máximo de validación es de 35 días.')
  }

  let storesQuery = supabase
    .from('stores')
    .select('id, name, external_id')
    .eq('is_active', true)
    .order('name')
  if (storeId && Number.isFinite(storeId)) {
    storesQuery = storesQuery.eq('id', storeId)
  }
  const { data: stores, error: storesErr } = await storesQuery
  if (storesErr) throw new Error(`Error consultando tiendas: ${storesErr.message}`)
  const activeStores = stores || []
  const storeIds = activeStores.map(s => s.id)
  const storeExtIds = activeStores.map(s => s.external_id).filter(Boolean)

  if (activeStores.length === 0) {
    return {
      startDate,
      endDate,
      checkedAt: new Date().toISOString(),
      totalStores: 0,
      syncedStores: 0,
      needsSyncStores: 0,
      warningStores: 0,
      noPublishedStores: 0,
      totalPublishedDays: 0,
      totalDraftDays: 0,
      totalExactMatches: 0,
      totalMissing: 0,
      totalMismatches: 0,
      totalAbsenceConflicts: 0,
      totalUnlinkedLeaders: 0,
      stores: [],
      issues: [],
    }
  }

  // Cargar usuarios de liderazgo de las tiendas solicitadas
  const { data: allStoreUsers, error: usersErr } = await supabase
    .from('users')
    .select('id, full_name, email, role, store_id, toast_guid')
    .in('store_id', storeIds)
    .eq('is_active', true)
  if (usersErr) throw new Error(`Error consultando usuarios: ${usersErr.message}`)

  const leadersByStore = new Map<number, any[]>()
  for (const u of allStoreUsers || []) {
    if (!isStoreLeadershipRole(u.role)) continue
    const list = leadersByStore.get(Number(u.store_id)) || []
    list.push(u)
    leadersByStore.set(Number(u.store_id), list)
  }

  // Cargar toast_employees por GUID en lotes <=150 (sin truncar)
  const allGuids = Array.from(
    new Set(
      (allStoreUsers || [])
        .filter(u => isStoreLeadershipRole(u.role) && u.toast_guid)
        .map(u => String(u.toast_guid))
    )
  )
  const teByGuid = new Map<string, any>()
  for (const batch of chunkArray(allGuids, 150)) {
    const { data: emps, error } = await supabase
      .from('toast_employees')
      .select('id, toast_guid, first_name, last_name, email')
      .in('toast_guid', batch)
    if (error) throw new Error(`Error consultando toast_employees: ${error.message}`)
    for (const e of emps || []) {
      if (e.toast_guid) teByGuid.set(String(e.toast_guid), e)
    }
  }

  // Fallback por tienda únicamente para tiendas que tengan líderes sin toast_guid
  const storeFallbackEmps = new Map<string, any[]>()
  for (const st of activeStores) {
    const leaders = leadersByStore.get(Number(st.id)) || []
    if (leaders.some(l => !l.toast_guid || !teByGuid.has(String(l.toast_guid)))) {
      const { data: emps } = await supabase
        .from('toast_employees')
        .select('id, toast_guid, first_name, last_name, email')
        .contains('store_ids', [st.external_id])
        .limit(500)
      storeFallbackEmps.set(st.external_id, emps || [])
    }
  }

  // Armar mapa global de toast_employee_id -> user por tienda
  const empMapByStore = new Map<number, Map<string, any>>()
  const unlinkedByStore = new Map<number, Array<{ id: number; name: string; role: string }>>()
  const allToastEmpIds: string[] = []
  const allLeaderUserIds: number[] = []

  for (const st of activeStores) {
    const leaders = leadersByStore.get(Number(st.id)) || []
    const eMap = new Map<string, any>()
    const unlinked: Array<{ id: number; name: string; role: string }> = []
    const fallback = storeFallbackEmps.get(st.external_id) || []

    for (const u of leaders) {
      allLeaderUserIds.push(Number(u.id))
      const uEmail = (u.email || '').trim().toLowerCase()
      const uNorm = normalizeMatchText(u.full_name)
      const matched =
        (u.toast_guid ? teByGuid.get(String(u.toast_guid)) : undefined) ||
        (uEmail ? fallback.find(e => e.email && e.email.trim().toLowerCase() === uEmail) : undefined) ||
        (uNorm.length > 3
          ? fallback.find(e => normalizeMatchText(`${e.first_name || ''} ${e.last_name || ''}`) === uNorm)
          : undefined)

      if (matched) {
        eMap.set(String(matched.id), u)
        allToastEmpIds.push(String(matched.id))
      } else {
        unlinked.push({ id: Number(u.id), name: u.full_name || `#${u.id}`, role: u.role || '' })
      }
    }
    empMapByStore.set(Number(st.id), eMap)
    unlinkedByStore.set(Number(st.id), unlinked)
  }

  // Consultar shifts (published y draft) de esos líderes en lotes <=150
  const allShifts: any[] = []
  const uniqueToastIds = Array.from(new Set(allToastEmpIds))
  for (const batch of chunkArray(uniqueToastIds, 150)) {
    const { data, error } = await supabase
      .from('shifts')
      .select(SHIFT_SCALAR_COLS)
      .in('store_id', storeExtIds)
      .in('employee_id', batch)
      .in('status', ['published', 'draft'])
      .gte('shift_date', startDate)
      .lte('shift_date', endDate)
    if (error) throw new Error(`Error consultando shifts: ${error.message}`)
    if (data) allShifts.push(...data)
  }

  // Consultar schedules de esos líderes en lotes <=150
  const allSchedules: any[] = []
  const uniqueUserIds = Array.from(new Set(allLeaderUserIds))
  for (const batch of chunkArray(uniqueUserIds, 150)) {
    const { data, error } = await supabase
      .from('schedules')
      .select('user_id, store_id, date, start_time, end_time, shift_label, source')
      .in('user_id', batch)
      .gte('date', startDate)
      .lte('date', endDate)
    if (error) throw new Error(`Error consultando schedules: ${error.message}`)
    if (data) allSchedules.push(...data)
  }

  const schedByKey = new Map<string, any>()
  for (const sc of allSchedules) {
    schedByKey.set(`${sc.user_id}_${String(sc.date).slice(0, 10)}`, sc)
  }

  const storeStatuses: StorePlannerSyncStatus[] = []
  const issues: PlannerSyncIssueItem[] = []

  for (const st of activeStores) {
    const sid = Number(st.id)
    const eMap = empMapByStore.get(sid) || new Map<string, any>()
    const unlinked = unlinkedByStore.get(sid) || []
    const storeShifts = allShifts.filter(s => s.store_id === st.external_id && eMap.has(String(s.employee_id)))
    const pubShifts = storeShifts.filter(s => s.status === 'published')
    const draftShifts = storeShifts.filter(s => s.status === 'draft')

    const pubAgg = aggregateShiftsByUserDate(pubShifts, eMap)
    const draftAgg = aggregateShiftsByUserDate(draftShifts, eMap)

    let exactMatches = 0
    let missingInHorarios = 0
    let timeMismatches = 0
    let absenceConflicts = 0
    let lastPublishedAt: string | null = null

    for (const [key, item] of pubAgg.entries()) {
      if (item.latestCreatedAt && (!lastPublishedAt || item.latestCreatedAt > lastPublishedAt)) {
        lastPublishedAt = item.latestCreatedAt
      }
      const sc = schedByKey.get(key)
      const plannerTime = `${item.startTime}–${item.endTime}`

      if (!sc) {
        missingInHorarios++
        if (issues.length < 80) {
          issues.push({
            storeId: sid,
            storeName: st.name,
            userId: Number(item.user.id),
            userName: item.user.full_name,
            role: item.user.role,
            date: item.dateStr,
            type: 'missing_in_horarios',
            plannerTime,
          })
        }
        continue
      }

      if (sc.source === 'ronos' || getAbsenceType(sc) !== null) {
        absenceConflicts++
        if (issues.length < 80) {
          issues.push({
            storeId: sid,
            storeName: st.name,
            userId: Number(item.user.id),
            userName: item.user.full_name,
            role: item.user.role,
            date: item.dateStr,
            type: 'absence_conflict',
            plannerTime,
            horariosLabel: sc.shift_label || 'Ausencia',
          })
        }
        continue
      }

      const scStart = normalizeHHMM(sc.start_time)
      const scEnd = normalizeHHMM(sc.end_time)
      if (scStart === item.startTime && scEnd === item.endTime && Number(sc.store_id) === sid) {
        exactMatches++
      } else {
        timeMismatches++
        if (issues.length < 80) {
          issues.push({
            storeId: sid,
            storeName: st.name,
            userId: Number(item.user.id),
            userName: item.user.full_name,
            role: item.user.role,
            date: item.dateStr,
            type: 'time_mismatch',
            plannerTime,
            horariosTime: `${scStart || '--'}–${scEnd || '--'}`,
            horariosLabel: sc.shift_label || undefined,
          })
        }
      }
    }

    for (const [, item] of draftAgg.entries()) {
      if (issues.length < 80) {
        issues.push({
          storeId: sid,
          storeName: st.name,
          userId: Number(item.user.id),
          userName: item.user.full_name,
          role: item.user.role,
          date: item.dateStr,
          type: 'draft_pending',
          plannerTime: `${item.startTime}–${item.endTime}`,
        })
      }
    }

    const publishedDays = pubAgg.size
    const draftDays = draftAgg.size

    const status: StorePlannerSyncStatus['status'] =
      missingInHorarios > 0 || timeMismatches > 0
        ? 'needs_sync'
        : absenceConflicts > 0 || unlinked.length > 0 || draftDays > 0
          ? 'warning'
          : publishedDays === 0
            ? 'no_published'
            : 'synced'

    storeStatuses.push({
      storeId: sid,
      storeName: st.name,
      storeExternalId: st.external_id,
      publishedDays,
      draftDays,
      exactMatches,
      missingInHorarios,
      timeMismatches,
      absenceConflicts,
      unlinkedLeaders: unlinked,
      lastPublishedAt,
      status,
    })
  }

  return {
    startDate,
    endDate,
    checkedAt: new Date().toISOString(),
    totalStores: storeStatuses.length,
    syncedStores: storeStatuses.filter(s => s.status === 'synced').length,
    needsSyncStores: storeStatuses.filter(s => s.status === 'needs_sync').length,
    warningStores: storeStatuses.filter(s => s.status === 'warning').length,
    noPublishedStores: storeStatuses.filter(s => s.status === 'no_published').length,
    totalPublishedDays: storeStatuses.reduce((a, b) => a + b.publishedDays, 0),
    totalDraftDays: storeStatuses.reduce((a, b) => a + b.draftDays, 0),
    totalExactMatches: storeStatuses.reduce((a, b) => a + b.exactMatches, 0),
    totalMissing: storeStatuses.reduce((a, b) => a + b.missingInHorarios, 0),
    totalMismatches: storeStatuses.reduce((a, b) => a + b.timeMismatches, 0),
    totalAbsenceConflicts: storeStatuses.reduce((a, b) => a + b.absenceConflicts, 0),
    totalUnlinkedLeaders: storeStatuses.reduce((a, b) => a + b.unlinkedLeaders.length, 0),
    stores: storeStatuses,
    issues,
  }
}
