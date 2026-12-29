/**
 * @module lib/preparador-manager-pin
 * @description Motor autoritativo de verificación de PIN de Manager/Asistente/Supervisor/Admin
 *   para desbloquear el Modo Tableta (Pantalla Completa) en la Tableta Preparador (`/inventory/preparador`).
 *
 * @businessRules
 * - Cero PINs hardcodeados o simulados: valida contra credenciales reales de Tacos Gavilan en 2 capas:
 *   1) PIN dedicado con hash `scrypt` en `public.gavilan_pos_manager_pins` (cualquier Admin, Supervisor,
 *      Manager o Asistente puede registrar/cambiar el suyo desde `⚙ Gerente -> PIN de Manager`).
 *   2) PIN real de 4 dígitos de RONOS verificado en vivo (`verifyRonosPin`) cruzado contra TODAS las
 *      fuentes reales de liderazgo de Tacos Gavilan:
 *      - `job_title` en vivo o histórico no genérico en `ronos_employee_timecards_cache`.
 *      - `ronos_employee_mappings` (`ronos_job_title`, `toast_employee_id`, `toast_guid`).
 *      - `public.users` activos con rol `admin`, `supervisor`, `manager`, `gerente`, `general_manager`,
 *        `asistente`, `assistant` (normalizando acentos, segundo nombre/apellido y enlace `toast_guid`).
 *      - `public.toast_employees` + `public.toast_jobs` activos con puesto gerencial (`Manager`,
 *        `Asst Manager`, `Asst. Manager`, `Shift Leader`, `Willian Supervisor`, `Super User`).
 * - Rechaza estrictamente a personal operativo no gerencial (`Cook`, `Cashier`, `Prep`, `Taquero`,
 *   `Colaborador` sin rol gerencial) devolviendo código `NOT_MANAGER` (`HTTP 403`).
 * - Supervisores, Admins y Managers activos pueden desbloquear cualquiera de las 15 sucursales (soporta
 *   coberturas y visitas de supervisión sin quedar bloqueados por `store_id`).
 * - Protección de servidor (`ci_small` 2 GB RAM): proyecta únicamente columnas escalares explícitas
 *   (cero `SELECT *`) y mantiene caché RAM de 5 minutos con deduplicación *single-flight* para el
 *   catálogo gerencial (`users`, `toast_jobs`, `toast_employees`).
 *
 * @dataFlow
 * - `POST /api/preparador/verify-manager-pin` -> `verifyPreparadorManagerPin()` ->
 *   `gavilan_pos_manager_pins` + `verifyRonosPin()` + `resolveManagerialLeadershipInDb()`.
 *
 * @notes
 * - Creado el 2026-12-08 a solicitud de operación para evitar salidas accidentales de Fullscreen
 *   en las tabletas de llamado de órdenes de las 15 sucursales.
 * - NUNCA registrar ni devolver el PIN en claro en respuestas HTTP ni logs.
 */

import { supabaseAdmin } from '@/lib/supabase'
import { verifyRonosPin } from '@/lib/delivery-armor'
import { MANAGER_ROLES, verifyPin } from '@/lib/gavilan-pos/manager-pin'

export type ManagerPinVerifySource =
  | 'MANAGER_PIN'
  | 'RONOS_JOB_TITLE'
  | 'RONOS_MAPPING'
  | 'TEG_USERS'
  | 'TOAST_JOBS'

export type ManagerPinFailureCode =
  | 'INVALID_FORMAT'
  | 'INVALID_PIN'
  | 'NOT_MANAGER'
  | 'PIN_LOCKED'
  | 'SERVICE_ERROR'

export interface ManagerPinVerifyResult {
  ok: boolean
  approverName?: string
  approverRole?: string
  source?: ManagerPinVerifySource
  code?: ManagerPinFailureCode
  error?: string
}

const DIRECTORY_CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutos en RAM (protege Supabase ci_small)

interface CachedManagerUser {
  id: number
  fullName: string
  normalizedName: string
  role: string
  storeId: number | null
  toastGuid: string | null
  toastFullName: string | null
  toastNormalizedName: string | null
}

interface CachedToastManager {
  id: string
  toastGuid: string | null
  v2ToastGuid: string | null
  fullName: string
  normalizedName: string
  managerJobTitle: string
}

interface LeadershipDirectorySnapshot {
  fetchedAt: number
  managerUsers: CachedManagerUser[]
  toastManagers: CachedToastManager[]
}

let leadershipDirectoryCache: LeadershipDirectorySnapshot | null = null
let leadershipDirectoryInflight: Promise<LeadershipDirectorySnapshot> | null = null

/** Normaliza nombres propios eliminando acentos/diacríticos, signos y espacios redundantes. */
export function normalizePersonName(raw: string | null | undefined): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Empareja dos nombres de personas de forma determinista y segura:
 * - Coincidencia exacta tras normalizar acentos (`Benjamin Nuñez` === `Benjamin Nunez`).
 * - O ambos tienen al menos 2 tokens y todos los tokens del nombre más corto aparecen en orden
 *   dentro del nombre más largo compartiendo el primer nombre (ej. `Lucia Reyes` <-> `Lucia Reyes Rubi`,
 *   `Marco Salgado` <-> `Marco Antonio Salgado`, `Bernabe Ramirez` <-> `Bernabe Ramirez Garcia`).
 * - JAMÁS empareja nombres de 1 sola palabra genérica (ej. `"Bell"` o `"Ana"`).
 */
export function doPersonNamesMatch(
  nameA: string | null | undefined,
  nameB: string | null | undefined
): boolean {
  const normA = normalizePersonName(nameA)
  const normB = normalizePersonName(nameB)
  if (!normA || !normB) return false

  const tokensA = normA.split(' ').filter((tok) => tok.length >= 2)
  const tokensB = normB.split(' ').filter((tok) => tok.length >= 2)
  if (tokensA.length < 2 || tokensB.length < 2) return false

  if (normA === normB) return true

  // Primer nombre debe coincidir exactamente para evitar colisiones entre familiares con mismo apellido
  if (tokensA[0] !== tokensB[0]) return false

  const [shorter, longer] =
    tokensA.length <= tokensB.length ? [tokensA, tokensB] : [tokensB, tokensA]

  let cursor = 0
  for (const tok of shorter) {
    const idx = longer.indexOf(tok, cursor)
    if (idx === -1) return false
    cursor = idx + 1
  }
  return true
}

const MANAGERIAL_TITLE_REGEX =
  /(owner|admin|director|supervisor|super\s*user|general\s*manager|\bgm\b|gerente|manager|asst\.?\s*manager|assistant\s*manager|assistant|asistente|shift\s*lead(?:er)?|lider|encargad[oa]|\bpic\b)/i

const SENIOR_MANAGERIAL_TITLE_REGEX =
  /(owner|admin|director|supervisor|super\s*user|general\s*manager|\bgm\b|gerente|manager|asst\.?\s*manager|assistant\s*manager|assistant|asistente)/i

const SHIFT_LEADER_TITLE_REGEX = /(shift\s*lead(?:er)?|shiftleader|lider|encargad[oa]|\bpic\b)/i

const NON_MANAGERIAL_ONLY_REGEX =
  /^(colaborador(?:\s*\(.*\))?|cook|cociner[oa]|cashier|cajer[oa]|prep|preparador|taquer[oa]|bodega|kitchen|driver|delivery.*driver|accounting|kds.*)$/i

/** Detecta si un puesto/rol corresponde exclusivamente a Shift Leader (sin rango de Manager/Asistente/Supervisor/Admin). */
export function isShiftLeaderOnlyTitle(titleOrRole: string | null | undefined): boolean {
  const norm = normalizePersonName(titleOrRole)
  if (!norm) return false
  if (SENIOR_MANAGERIAL_TITLE_REGEX.test(norm)) return false
  return SHIFT_LEADER_TITLE_REGEX.test(norm)
}

/**
 * Determina si un puesto o rol corresponde a liderazgo autorizado para desbloquear la tableta.
 * Rechaza explícitamente puestos operativos (`Cook`, `Cashier`, `Prep`, `Taquero`, `Colaborador`).
 * Cuando `allowShiftLeader === false`, también excluye puestos exclusivamente de `Shift Leader`.
 */
export function isManagerialTitle(
  titleOrRole: string | null | undefined,
  allowShiftLeader = true
): boolean {
  const norm = normalizePersonName(titleOrRole)
  if (!norm) return false
  if (NON_MANAGERIAL_ONLY_REGEX.test(norm)) return false
  if (!allowShiftLeader && isShiftLeaderOnlyTitle(norm)) return false
  if (MANAGER_ROLES.includes(norm)) return true
  return MANAGERIAL_TITLE_REGEX.test(norm)
}

/** Formatea un rol/puesto legible para mostrar en la confirmación de desbloqueo. */
export function formatManagerRoleLabel(roleOrTitle: string | null | undefined): string {
  const norm = normalizePersonName(roleOrTitle)
  if (!norm) return 'Manager'
  if (/admin|owner|director|super\s*user/.test(norm)) return 'Admin'
  if (/supervisor/.test(norm)) return 'Supervisor'
  if (/general\s*manager|\bgm\b|gerente\s*general/.test(norm)) return 'General Manager'
  if (/asst|assistant|asistente/.test(norm)) return 'Assistant Manager'
  if (/shift\s*lead|lider|encargad/.test(norm)) return 'Shift Leader'
  if (/manager|gerente/.test(norm)) return 'Manager'
  return String(roleOrTitle || 'Manager').trim()
}

/**
 * Carga y cachea por 5 min el directorio de liderazgo real desde Supabase (`users`, `toast_jobs`,
 * `toast_employees`) proyectando solo columnas escalares mínimas.
 */
export async function getLeadershipDirectory(forceRefresh = false): Promise<LeadershipDirectorySnapshot> {
  const now = Date.now()
  if (
    !forceRefresh &&
    leadershipDirectoryCache &&
    now - leadershipDirectoryCache.fetchedAt < DIRECTORY_CACHE_TTL_MS
  ) {
    return leadershipDirectoryCache
  }
  if (leadershipDirectoryInflight) {
    return leadershipDirectoryInflight
  }

  leadershipDirectoryInflight = (async () => {
    const [usersRes, jobsRes, toastEmpRes] = await Promise.all([
      supabaseAdmin
        .from('users')
        .select('id, full_name, role, store_id, toast_guid')
        .eq('is_active', true)
        .in('role', MANAGER_ROLES)
        .limit(200),
      supabaseAdmin
        .from('toast_jobs')
        .select('guid, title')
        .eq('deleted', false)
        .limit(200),
      supabaseAdmin
        .from('toast_employees')
        .select('id, toast_guid, v2_toast_guid, first_name, last_name, job_references')
        .eq('deleted', false)
        .limit(1000),
    ])

    if (usersRes.error) {
      throw new Error(`users lookup failed: ${usersRes.error.message}`)
    }
    if (jobsRes.error) {
      throw new Error(`toast_jobs lookup failed: ${jobsRes.error.message}`)
    }
    if (toastEmpRes.error) {
      throw new Error(`toast_employees lookup failed: ${toastEmpRes.error.message}`)
    }

    // 1. Mapa de GUIDs de puestos gerenciales en Toast (`Manager`, `Asst Manager`, `Shift Leader`, `Supervisor`, `Super User`)
    const managerJobByGuid = new Map<string, string>()
    for (const j of jobsRes.data || []) {
      const guid = String(j.guid || '').trim()
      const title = String(j.title || '').trim()
      if (guid && isManagerialTitle(title)) {
        managerJobByGuid.set(guid, title)
      }
    }

    // 2. Empleados activos de Toast con puesto gerencial + índice por GUID para cruzar `users.toast_guid`
    const toastNameByGuid = new Map<string, string>()
    const toastManagers: CachedToastManager[] = []

    for (const te of toastEmpRes.data || []) {
      const fullName = `${String(te.first_name || '').trim()} ${String(te.last_name || '').trim()}`.trim()
      const normName = normalizePersonName(fullName)
      const g1 = te.toast_guid ? String(te.toast_guid).trim() : null
      const g2 = te.v2_toast_guid ? String(te.v2_toast_guid).trim() : null
      if (fullName) {
        if (g1) toastNameByGuid.set(g1, fullName)
        if (g2) toastNameByGuid.set(g2, fullName)
      }

      const refs = Array.isArray(te.job_references) ? te.job_references : []
      let bestManagerJob: string | null = null
      for (const ref of refs) {
        const refGuid = String((ref as { guid?: string })?.guid || '').trim()
        const jobTitle = managerJobByGuid.get(refGuid)
        if (jobTitle) {
          bestManagerJob = jobTitle
          // Priorizar Manager/Supervisor sobre Shift Leader si tiene múltiples puestos
          if (/(manager|supervisor|super\s*user)/i.test(jobTitle) && !/asst/i.test(jobTitle)) {
            break
          }
        }
      }

      if (bestManagerJob && normName) {
        toastManagers.push({
          id: String(te.id),
          toastGuid: g1,
          v2ToastGuid: g2,
          fullName,
          normalizedName: normName,
          managerJobTitle: bestManagerJob,
        })
      }
    }

    // 3. Usuarios gerenciales activos en SM TEG (`users`) enriquecidos con su nombre oficial de Toast si tienen `toast_guid`
    const managerUsers: CachedManagerUser[] = (usersRes.data || []).map((u) => {
      const fullName = String(u.full_name || '').trim()
      const toastGuid = u.toast_guid ? String(u.toast_guid).trim() : null
      const toastFullName = toastGuid ? toastNameByGuid.get(toastGuid) || null : null
      return {
        id: Number(u.id),
        fullName,
        normalizedName: normalizePersonName(fullName),
        role: String(u.role || 'manager').trim(),
        storeId: Number.isFinite(Number(u.store_id)) ? Number(u.store_id) : null,
        toastGuid,
        toastFullName,
        toastNormalizedName: toastFullName ? normalizePersonName(toastFullName) : null,
      }
    })

    const snapshot: LeadershipDirectorySnapshot = {
      fetchedAt: Date.now(),
      managerUsers,
      toastManagers,
    }
    leadershipDirectoryCache = snapshot
    return snapshot
  })().finally(() => {
    leadershipDirectoryInflight = null
  })

  return leadershipDirectoryInflight
}

/**
 * Resuelve si un colaborador ya autenticado en RONOS cuenta con autoridad gerencial real
 * en Tacos Gavilan (`Manager`, `Assistant Manager`, `Shift Leader`, `Supervisor`, `Admin`).
 */
export async function resolveRonosEmployeeManagerAuthority(params: {
  employeeUserId?: number
  fullName: string
  liveJobTitle?: string | null
  allowShiftLeader?: boolean
}): Promise<{
  isManager: boolean
  roleLabel: string
  source?: ManagerPinVerifySource
}> {
  const allowShiftLeader = params.allowShiftLeader !== false

  // 1. Puesto gerencial directo reportado en vivo por RONOS
  if (isManagerialTitle(params.liveJobTitle, allowShiftLeader)) {
    return {
      isManager: true,
      roleLabel: formatManagerRoleLabel(params.liveJobTitle),
      source: 'RONOS_JOB_TITLE',
    }
  }

  // 2. Consultas acotadas en paralelo (<= 3 queries): mapeo RONOS, puesto histórico RONOS y directorio gerencial cacheado
  const [mappingRes, histJobRes, directory] = await Promise.all([
    params.employeeUserId
      ? supabaseAdmin
          .from('ronos_employee_mappings')
          .select('ronos_job_title, toast_employee_id, toast_guid')
          .eq('ronos_employee_user_id', params.employeeUserId)
          .limit(3)
      : Promise.resolve({ data: null, error: null }),
    params.employeeUserId
      ? supabaseAdmin
          .from('ronos_employee_timecards_cache')
          .select('job_title, week_id')
          .eq('employee_user_id', params.employeeUserId)
          .not('job_title', 'is', null)
          .neq('job_title', 'Colaborador')
          .order('week_id', { ascending: false })
          .limit(5)
      : Promise.resolve({ data: null, error: null }),
    getLeadershipDirectory(),
  ])

  // 2a. Mapeo explícito RONOS <-> Toast
  const mappings = mappingRes.data || []
  for (const m of mappings) {
    if (isManagerialTitle(m.ronos_job_title, allowShiftLeader)) {
      return {
        isManager: true,
        roleLabel: formatManagerRoleLabel(m.ronos_job_title),
        source: 'RONOS_MAPPING',
      }
    }
    const mappedToastId = m.toast_employee_id ? String(m.toast_employee_id) : null
    const mappedToastGuid = m.toast_guid ? String(m.toast_guid) : null
    if (mappedToastId || mappedToastGuid) {
      const matchedToastMgr = directory.toastManagers.find(
        (tm) =>
          isManagerialTitle(tm.managerJobTitle, allowShiftLeader) &&
          ((mappedToastId && tm.id === mappedToastId) ||
            (mappedToastGuid && (tm.toastGuid === mappedToastGuid || tm.v2ToastGuid === mappedToastGuid)))
      )
      if (matchedToastMgr) {
        return {
          isManager: true,
          roleLabel: formatManagerRoleLabel(matchedToastMgr.managerJobTitle),
          source: 'TOAST_JOBS',
        }
      }
    }
  }

  // 2b. Puesto histórico no genérico en RONOS (`Manager`, `Asst Manager`, `Shift Leader`, `Super User`)
  for (const h of histJobRes.data || []) {
    if (isManagerialTitle(h.job_title, allowShiftLeader)) {
      return {
        isManager: true,
        roleLabel: formatManagerRoleLabel(h.job_title),
        source: 'RONOS_JOB_TITLE',
      }
    }
  }

  // 2c. Cruce contra usuarios activos con rol gerencial en SM TEG (`public.users`)
  const matchedUser = directory.managerUsers.find(
    (u) =>
      isManagerialTitle(u.role, allowShiftLeader) &&
      (doPersonNamesMatch(params.fullName, u.fullName) ||
        (u.toastFullName ? doPersonNamesMatch(params.fullName, u.toastFullName) : false))
  )
  if (matchedUser) {
    return {
      isManager: true,
      roleLabel: formatManagerRoleLabel(matchedUser.role),
      source: 'TEG_USERS',
    }
  }

  // 2d. Cruce contra `toast_employees` + `toast_jobs` con puesto gerencial activo
  const matchedToast = directory.toastManagers.find(
    (tm) =>
      isManagerialTitle(tm.managerJobTitle, allowShiftLeader) &&
      doPersonNamesMatch(params.fullName, tm.fullName)
  )
  if (matchedToast) {
    return {
      isManager: true,
      roleLabel: formatManagerRoleLabel(matchedToast.managerJobTitle),
      source: 'TOAST_JOBS',
    }
  }

  return {
    isManager: false,
    roleLabel: String(params.liveJobTitle || 'Colaborador').trim(),
  }
}

/**
 * Verifica el PIN ingresado en la Tableta Preparador contra:
 * 1) PINs dedicados de Manager (`gavilan_pos_manager_pins`, hash `scrypt`)
 * 2) PIN de 4 dígitos activo en RONOS + comprobación estricta de autoridad gerencial.
 */
export async function verifyPreparadorManagerPin(params: {
  pin: string
  storeId: number
  allowShiftLeader?: boolean
}): Promise<ManagerPinVerifyResult> {
  const allowShiftLeader = params.allowShiftLeader !== false
  const cleanPin = String(params.pin || '').trim()
  if (!/^\d{4,8}$/.test(cleanPin)) {
    return {
      ok: false,
      code: 'INVALID_FORMAT',
      error: 'El PIN debe contener entre 4 y 8 dígitos.',
    }
  }

  // 1) Capa 1: PIN dedicado de gerente en `gavilan_pos_manager_pins` (hash scrypt, aplica en todas las tiendas)
  const { data: dedicatedPins, error: pinsErr } = await supabaseAdmin
    .from('gavilan_pos_manager_pins')
    .select('id, approver_name, approver_role, pin_salt, pin_hash, locked_until')
    .eq('is_active', true)
    .limit(150)

  if (pinsErr) {
    throw new Error(`gavilan_pos_manager_pins query failed: ${pinsErr.message}`)
  }

  const nowMs = Date.now()
  for (const row of dedicatedPins || []) {
    if (!row.pin_salt || !row.pin_hash) continue
    if (!verifyPin(cleanPin, row.pin_salt, row.pin_hash)) continue

    if (!allowShiftLeader && isShiftLeaderOnlyTitle(row.approver_role)) {
      return {
        ok: false,
        code: 'NOT_MANAGER',
        error: `El PIN corresponde a ${String(row.approver_name || 'Shift Leader').trim()} (Shift Leader). Solo un Manager, Asistente, Supervisor o Admin puede autorizar esta acción.`,
      }
    }

    if (row.locked_until && new Date(row.locked_until).getTime() > nowMs) {
      return {
        ok: false,
        code: 'PIN_LOCKED',
        error: 'Este PIN de gerente está temporalmente bloqueado. Intenta más tarde.',
      }
    }

    const nowIso = new Date(nowMs).toISOString()
    try {
      await supabaseAdmin
        .from('gavilan_pos_manager_pins')
        .update({ last_used_at: nowIso, updated_at: nowIso })
        .eq('id', row.id)
    } catch {
      // No bloquear el desbloqueo si falla el sello de último uso
    }

    return {
      ok: true,
      approverName: String(row.approver_name || 'Manager').trim(),
      approverRole: formatManagerRoleLabel(row.approver_role || 'Manager'),
      source: 'MANAGER_PIN',
    }
  }

  // 2) Capa 2: PIN de 4 dígitos activo en RONOS + verificación real de rol gerencial
  if (/^\d{4}$/.test(cleanPin)) {
    const safeStoreId = Number.isFinite(params.storeId) && params.storeId > 0 ? params.storeId : 14
    const ronosRes = await verifyRonosPin(safeStoreId, cleanPin)

    if (ronosRes.valid && ronosRes.fullName) {
      const authority = await resolveRonosEmployeeManagerAuthority({
        employeeUserId: ronosRes.employeeUserId,
        fullName: ronosRes.fullName,
        liveJobTitle: ronosRes.jobTitle,
        allowShiftLeader,
      })

      if (authority.isManager) {
        return {
          ok: true,
          approverName: ronosRes.fullName,
          approverRole: authority.roleLabel,
          source: authority.source || 'RONOS_JOB_TITLE',
        }
      }

      return {
        ok: false,
        code: 'NOT_MANAGER',
        error: allowShiftLeader
          ? `El PIN corresponde a ${ronosRes.fullName} (sin permiso gerencial). Solo un Manager, Asistente o Supervisor puede salir de Pantalla Completa.`
          : `El PIN corresponde a ${ronosRes.fullName} (sin permiso gerencial para esta acción). Solo un Manager, Asistente, Supervisor o Admin puede autorizarlo.`,
      }
    }
  }

  return {
    ok: false,
    code: 'INVALID_PIN',
    error: 'PIN incorrecto o no autorizado. Ingresa el PIN de un Manager, Asistente o Supervisor.',
  }
}
