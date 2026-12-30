/**
 * @module lib/sync-ronos-absences
 * @description Motor universal de sincronización de ausencias oficiales (Enfermedad / Vacaciones / Permisos) desde RONOS (Cingular HR)
 *   hacia la matriz operativa de Horarios (tabla `'schedules'` en Supabase).
 *   - Rastrea automáticamente los 15 restaurantes de Tacos Gavilan.
 *   - Extrae solicitudes aprobadas y no canceladas/denegadas de PTO (Vacaciones / Vacation), Enfermedad (Sick Leave)
 *     y Permisos/Licencias (Leave / Unpaid / Bereavement) de RONOS.
 *   - Vincula con colaboradores de liderazgo (Managers, Asistentes y Supervisores).
 *   - Realiza upsert en lotes seguros en `'schedules'` con `source = 'ronos'`, `source_updated_at = now`,
 *     `shift_label = 'Enfermedad' | 'Vacaciones' | 'Permiso'` y horario `'00:00:00' - '00:00:00'`.
 *
 * @businessRules
 *   - El día laboral inicia a las 6:00 AM y termina a las 5:59 AM del siguiente día (`America/Los_Angeles`). Turno PM inicia 5:00 PM.
 *   - Las ausencias (Enfermedad, Vacaciones o Permiso) NUNCA cubren bloques operativos (`coversBlock = false`).
 *   - Solicitudes canceladas (`cancel === true`), denegadas (`deny === true`) o no aprobadas (`approval === false`) son ignoradas.
 *   - Cuando se envía `startDate`/`endDate`, solo se escanean semanas que intersecten ese rango (nunca altera fechas fuera de vista).
 *
 * @dataFlow
 *   RONOS API (`WorkWeek/AdminGetWeekByWeekId` + `ManagerGetUserWeekByWeekId`) -> Detección PTO/Sick/Vacation/Unpaid ->
 *   Cruce exacto con `'users'` -> Upsert por lotes en Supabase `'schedules'` -> UI `/horarios`.
 *
 * @notes
 *   - [2026-12-29] Hardening: eliminado comentario duplicado, presupuesto de tiempo `deadlineMs`, exclusión de PTO
 *     cancelado/denegado, coincidencia exacta normalizada (sin substring riesgoso), `source = 'ronos'`, batch upsert,
 *     y sin fallback a 4 semanas cuando el rango solicitado no intersecta ninguna semana RONOS.
 */

import { supabaseAdmin } from './supabase'
import { callRonosApi, getRonosWeeks, RONOS_STORES_MAP } from './ronos-api'
import { isValidDateISO, normalizeLabel } from './horarios-logic'

export interface SyncedAbsenceRecord {
  userId: number
  userName: string
  userRole: string
  storeId: number
  storeName: string
  date: string
  type: 'Enfermedad' | 'Vacaciones' | 'Permiso'
  hours: number
  ronosEmployeeUserId: number
}

export interface SyncRonosAbsencesResult {
  success: boolean
  totalScannedStores: number
  totalAbsencesFound: number
  totalAbsencesUpserted: number
  records: SyncedAbsenceRecord[]
  errors?: string[]
  durationMs: number
  timedOut?: boolean
}

export interface SyncRonosAbsencesOptions {
  storeId?: number
  weeksToScan?: number // Default: 4 (cubre hasta 4 semanas recientes / ~1 mes)
  startDate?: string // Filtro opcional por rango de fechas (YYYY-MM-DD)
  endDate?: string // Filtro opcional por rango de fechas (YYYY-MM-DD)
  forceRefresh?: boolean
  maxDurationMs?: number // Presupuesto interno (default 240s para crons de 300s)
}

/** Normaliza nombres eliminando acentos, signos y espacios redundantes. */
function normalizePersonName(str: string): string {
  return normalizeLabel(str)
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Coincidencia segura de nombres: igualdad exacta o primer nombre + apellido exacto (sin substring libre). */
function isExactPersonMatch(normDbUser: string, normRonosEmp: string): boolean {
  if (!normDbUser || !normRonosEmp) return false
  if (normDbUser === normRonosEmp) return true
  const uTokens = normDbUser.split(' ').filter(Boolean)
  const rTokens = normRonosEmp.split(' ').filter(Boolean)
  if (uTokens.length >= 2 && rTokens.length >= 2) {
    // Coincidencia de primer nombre + último apellido exacto (ej. "Oscar Noa Rodriguez" vs "Oscar Luis Noa Rodriguez")
    return uTokens[0] === rTokens[0] && uTokens[uTokens.length - 1] === rTokens[rTokens.length - 1]
  }
  return false
}

function isApprovedActivePto(p: any): boolean {
  if (!p) return false
  if (p.cancel === true || p.deny === true) return false
  if (p.approval === false) return false
  return true
}

/**
 * Sincroniza días aprobados de enfermedad, vacaciones y permisos desde RONOS hacia `'schedules'`.
 */
export async function syncRonosAbsencesToSchedules(
  options?: SyncRonosAbsencesOptions
): Promise<SyncRonosAbsencesResult> {
  const startTime = Date.now()
  const maxDurationMs = options?.maxDurationMs ?? 240_000
  const deadlineMs = startTime + maxDurationMs
  const weeksToScan = Math.min(Math.max(1, options?.weeksToScan || 4), 12)
  const hasExplicitRange =
    Boolean(options?.startDate && options?.endDate) &&
    isValidDateISO(options?.startDate) &&
    isValidDateISO(options?.endDate)
  const reqStart = hasExplicitRange ? String(options!.startDate).slice(0, 10) : null
  const reqEnd = hasExplicitRange ? String(options!.endDate).slice(0, 10) : null

  const errors: string[] = []
  const syncedRecords: SyncedAbsenceRecord[] = []
  let timedOut = false
  let scannedStores = 0

  try {
    // 1. Cargar usuarios activos de liderazgo (Managers, Asistentes, Supervisores)
    const { data: dbUsers, error: errUsers } = await supabaseAdmin
      .from('users')
      .select('id, full_name, role, store_id, toast_guid')
      .in('role', ['manager', 'gerente', 'general_manager', 'asistente', 'assistant', 'assistant_manager', 'supervisor', 'regional_manager'])
      .eq('is_active', true)

    if (errUsers || !dbUsers) {
      throw new Error(`Error al consultar usuarios en Supabase: ${errUsers?.message || 'Sin datos'}`)
    }

    const preparedUsers = dbUsers.map(u => ({
      ...u,
      normName: normalizePersonName(u.full_name || ''),
      isSupervisor: u.role === 'supervisor' || u.role === 'regional_manager',
    }))

    // 2. Filtrar tiendas a escanear
    const targetStores = options?.storeId
      ? RONOS_STORES_MAP.filter(s => s.tegStoreId === options.storeId && !s.isBodega)
      : RONOS_STORES_MAP.filter(s => !s.isBodega)

    // 3. Procesar tiendas secuencialmente (protege API de RONOS y Supabase ci_small)
    for (const store of targetStores) {
      if (Date.now() >= deadlineMs) {
        timedOut = true
        errors.push(`Presupuesto de tiempo alcanzado (${Math.round(maxDurationMs / 1000)}s); escaneo detenido tras ${scannedStores} tiendas.`)
        break
      }

      scannedStores++
      try {
        const weeks = await getRonosWeeks(store.ronosCompanyId, options?.forceRefresh)
        if (!weeks || weeks.length === 0) continue

        let weeksToProcess: typeof weeks = []
        if (reqStart && reqEnd) {
          weeksToProcess = weeks.filter(w => {
            const wStart = (w.startDate || '').slice(0, 10)
            const wEnd = (w.endDate || '').slice(0, 10)
            if (!wStart || !wEnd) return false
            return wStart <= reqEnd && wEnd >= reqStart
          })
          // No hacer fallback a semanas ajenas cuando el usuario pidió un rango explícito
          if (weeksToProcess.length === 0) continue
        } else {
          weeksToProcess = weeks.slice(0, weeksToScan)
        }

        const candidateUsers = preparedUsers.filter(
          u => Number(u.store_id) === Number(store.tegStoreId) || u.isSupervisor
        )
        if (candidateUsers.length === 0) continue

        for (const week of weeksToProcess) {
          if (Date.now() >= deadlineMs) {
            timedOut = true
            break
          }

          const rawWeek = await callRonosApi<any>('WorkWeek/AdminGetWeekByWeekId', {
            searchTerm: null,
            companyId: store.ronosCompanyId,
            weekId: week.weekId,
            departmentId: 0,
            pageNumber: 0,
            pageSize: 200,
            sort: 'FirstName',
            showInactive: 0,
            payType: 0,
            internalSalariedRules: false,
          })

          const employees: any[] = Array.isArray(rawWeek)
            ? rawWeek
            : rawWeek?.results || rawWeek?.employees || []

          for (const emp of employees) {
            if (Date.now() >= deadlineMs) {
              timedOut = true
              break
            }

            const empName = `${emp.firstName || ''} ${emp.lastName || ''}`.trim()
            const normEmpName = normalizePersonName(empName)
            const empUserId = Number(emp.employeeUserId || emp.userId)
            if (!Number.isFinite(empUserId) || empUserId <= 0) continue

            // Priorizar exact match sobre coincidencia first+last
            const matchedUser =
              candidateUsers.find(u => u.normName === normEmpName) ||
              candidateUsers.find(u => isExactPersonMatch(u.normName, normEmpName))

            if (!matchedUser) continue

            try {
              const userWeek = await callRonosApi<any>('WorkWeek/ManagerGetUserWeekByWeekId', {
                userId: empUserId,
                weekId: week.weekId,
              })

              const workDays: any[] = Array.isArray(userWeek?.workDays) ? userWeek.workDays : []

              for (const wd of workDays) {
                const ptos: any[] = Array.isArray(wd?.workDayPTO) ? wd.workDayPTO : []
                const activePtos = ptos.filter(isApprovedActivePto)

                // Si existen registros PTO pero TODOS están cancelados/denegados y no hay horas netas, ignorar
                const hasOnlyRejectedPtos = ptos.length > 0 && activePtos.length === 0

                const isSick = Boolean(
                  (!hasOnlyRejectedPtos && wd.sick) ||
                    (wd.sickHours && Number(wd.sickHours) > 0) ||
                    activePtos.some(p => p.type === 2)
                )
                const isVacation = Boolean(
                  (!hasOnlyRejectedPtos && wd.vacation) ||
                    (wd.vacationHours && Number(wd.vacationHours) > 0) ||
                    activePtos.some(p => p.type === 1)
                )
                const isPermission = Boolean(
                  (!hasOnlyRejectedPtos && (wd.unpaidLeave || wd.bereavement)) ||
                    (wd.unpaidtimeHours && Number(wd.unpaidtimeHours) > 0) ||
                    (wd.bereavementHours && Number(wd.bereavementHours) > 0) ||
                    activePtos.some(p => p.type && p.type !== 1 && p.type !== 2)
                )

                if (!isSick && !isVacation && !isPermission) continue

                const rawDate = wd.startTime || wd.date || activePtos[0]?.dateStart || ''
                const dateStr = String(rawDate).slice(0, 10)
                if (!isValidDateISO(dateStr)) continue
                if (reqStart && reqEnd && (dateStr < reqStart || dateStr > reqEnd)) continue

                const absenceType: 'Enfermedad' | 'Vacaciones' | 'Permiso' = isSick
                  ? 'Enfermedad'
                  : isVacation
                    ? 'Vacaciones'
                    : 'Permiso'
                const absenceHours = isSick
                  ? Number(wd.sickHours || 8)
                  : isVacation
                    ? Number(wd.vacationHours || 8)
                    : Number(wd.unpaidtimeHours || wd.bereavementHours || 8)

                const targetStoreId = matchedUser.store_id || store.tegStoreId

                syncedRecords.push({
                  userId: matchedUser.id,
                  userName: matchedUser.full_name,
                  userRole: matchedUser.role,
                  storeId: targetStoreId,
                  storeName: store.tegName,
                  date: dateStr,
                  type: absenceType,
                  hours: absenceHours,
                  ronosEmployeeUserId: empUserId,
                })
              }
            } catch (userErr: any) {
              console.warn(`[RONOS Absences] Error leyendo días de ${empName}:`, userErr?.message)
            }
          }
        }
      } catch (storeErr: any) {
        const msg = `Error escaneando tienda ${store.tegName} (ID ${store.tegStoreId}): ${storeErr?.message || storeErr}`
        console.error(`[RONOS Absences] ${msg}`)
        errors.push(msg)
      }
    }

    // 4. Deduplicar y hacer upsert en lotes seguros (<= 100 filas por petición)
    let upsertCount = 0
    if (syncedRecords.length > 0) {
      const uniqueMap = new Map<string, SyncedAbsenceRecord>()
      for (const rec of syncedRecords) {
        const key = `${rec.userId}_${rec.date}`
        const prev = uniqueMap.get(key)
        // Priorizar Enfermedad > Vacaciones > Permiso ante colisión el mismo día
        if (!prev || (prev.type !== 'Enfermedad' && rec.type === 'Enfermedad')) {
          uniqueMap.set(key, rec)
        }
      }

      const nowIso = new Date().toISOString()
      const payloads = Array.from(uniqueMap.values()).map(item => ({
        user_id: item.userId,
        store_id: item.storeId,
        date: item.date,
        start_time: '00:00:00',
        end_time: '00:00:00',
        shift_label: item.type,
        role: item.userRole,
        source: 'ronos',
        source_updated_at: nowIso,
      }))

      for (let i = 0; i < payloads.length; i += 100) {
        const batch = payloads.slice(i, i + 100)
        const { error: upsertErr } = await supabaseAdmin
          .from('schedules')
          .upsert(batch, { onConflict: 'user_id,date' })

        if (upsertErr) {
          console.error('[RONOS Absences] Error en upsert por lotes:', upsertErr)
          errors.push(`Upsert batch error: ${upsertErr.message}`)
        } else {
          upsertCount += batch.length
        }
      }
    }

    return {
      success: errors.length === 0,
      totalScannedStores: scannedStores,
      totalAbsencesFound: syncedRecords.length,
      totalAbsencesUpserted: upsertCount,
      records: syncedRecords,
      errors: errors.length > 0 ? errors : undefined,
      durationMs: Date.now() - startTime,
      timedOut,
    }
  } catch (err: any) {
    console.error('[RONOS Absences] Error crítico en sincronización:', err)
    return {
      success: false,
      totalScannedStores: scannedStores,
      totalAbsencesFound: 0,
      totalAbsencesUpserted: 0,
      records: [],
      errors: [err?.message || 'Error desconocido'],
      durationMs: Date.now() - startTime,
      timedOut,
    }
  }
}
