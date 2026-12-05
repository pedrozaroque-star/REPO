/**
 * @module app/api/planner/employee-health/route
 * @description API de diagnóstico de entregabilidad de correo electrónico y cumplimiento vs SimplifyHR
 * (puesto y salario) para el equipo de una sucursal en `/planificador`.
 *
 * @businessRules
 * - `GET`: 100% solo lectura (cero escrituras en DB, cero llamadas en vivo a Toast/SimplifyHR). Consulta
 *   proyecciones escalares de Supabase + estado persistido de auditorías con caché en memoria de 30 s.
 * - `POST`: Acción explícita del gerente ("Re-verificar") para sincronizar empleados de esa única sucursal
 *   desde Toast POS y actualizar en vivo su instantánea de salarios vs SimplifyHR (`seedStateOnly: true`,
 *   cero correos enviados) con enfriamiento (*cooldown*) de 20 s por sucursal.
 * - Exige sesión autenticada (`verifyStaffAuth`) y validación de alcance por tienda (`authorizeStoreScope`).
 *
 * @dataFlow
 *   `/planificador` -> `GET /api/planner/employee-health?storeId=<guid>` -> `evaluateStoreEmployeeHealth`
 *   `/planificador` (botón Re-verificar) -> `POST /api/planner/employee-health` -> `syncToastEmployees`
 *   + `runEmployeeWageAudit({ storeId, seedStateOnly: true })` -> `evaluateStoreEmployeeHealth({ bypassCache: true })`.
 *
 * @notes
 * - [2026-11-30] Creado cumpliendo estrictamente `.agents/rules/server-db-protection.md` (`dynamic = 'force-dynamic'`,
 *   `maxDuration = 60`, cero escrituras en `GET`, concurrencia acotada y límite de `employeeIds <= 150`).
 * - [2026-11-30] Endurecimiento pre-release: fail-closed si `getServerUser` rechaza cuenta inactiva (sin fallback a JWT
 *   caducado/stale), roles explícitos separados lectura (`GET`) vs escritura (`POST`), resolución y validación canónica de
 *   `storeExternalId` (400 en `ALL`, 404 en sucursal inexistente), verificación de `syncToastEmployees().error`,
 *   deduplicación in-flight + cooldown acotado por tienda canónica y aislamiento anti-IDOR en `extraEmployeeIds`.
 */

import { NextRequest, NextResponse } from 'next/server'
import {
  verifyStaffAuth,
  getServerUser,
  authorizeStoreScope,
  resolveCachedStore,
} from '@/lib/auth-server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import {
  evaluateStoreEmployeeHealth,
  invalidateStoreEmployeeHealthCache,
} from '@/lib/planner-employee-health'
import { syncToastEmployees, syncToastJobs } from '@/lib/toast-labor'
import { runEmployeeWageAudit } from '@/lib/employee-wage-auditor'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const ALLOWED_READ_ROLES = [
  'admin',
  'administrador',
  'supervisor',
  'manager',
  'gerente',
  'asistente',
  'assistant',
  'general_manager',
  'planificador',
  'shift_leader',
  'shift leader',
  'shiftleader',
]

const ALLOWED_WRITE_ROLES = [
  'admin',
  'administrador',
  'supervisor',
  'manager',
  'gerente',
  'asistente',
  'assistant',
  'general_manager',
  'planificador',
]

const REFRESH_COOLDOWN_MS = 5_000
const MAX_COOLDOWN_ENTRIES = 50
const lastRefreshByStore = new Map<string, number>()
const inFlightRefreshByStore = new Map<
  string,
  Promise<{ toastSynced: boolean; liveWageRefreshed: boolean; warnings: string[] }>
>()

function recordStoreRefreshTimestamp(storeExternalId: string, nowMs: number): void {
  if (!lastRefreshByStore.has(storeExternalId) && lastRefreshByStore.size >= MAX_COOLDOWN_ENTRIES) {
    for (const [k, ts] of lastRefreshByStore) {
      if (nowMs - ts >= REFRESH_COOLDOWN_MS) lastRefreshByStore.delete(k)
      if (lastRefreshByStore.size < MAX_COOLDOWN_ENTRIES) break
    }
    if (lastRefreshByStore.size >= MAX_COOLDOWN_ENTRIES) {
      const oldest = lastRefreshByStore.keys().next().value
      if (oldest !== undefined) lastRefreshByStore.delete(oldest)
    }
  }
  lastRefreshByStore.set(storeExternalId, nowMs)
}

function hasRestrictedStoreAssignment(serverUser: {
  store_id?: string | number
  store_ids?: string[]
  store_scope?: any
}): boolean {
  if (serverUser.store_id !== null && serverUser.store_id !== undefined && String(serverUser.store_id).trim() !== '') {
    return true
  }
  if (Array.isArray(serverUser.store_ids) && serverUser.store_ids.length > 0) {
    return true
  }
  if (serverUser.store_scope !== null && serverUser.store_scope !== undefined) {
    if (typeof serverUser.store_scope === 'string') {
      const norm = serverUser.store_scope.trim().toLowerCase()
      return Boolean(norm && norm !== 'all' && norm !== '*')
    }
    if (Array.isArray(serverUser.store_scope)) {
      return serverUser.store_scope.length > 0
    }
    return true
  }
  return false
}

async function checkAuthorizedStore(
  req: NextRequest,
  storeId: string,
  requireWrite: boolean
): Promise<
  | { ok: true; canonicalStoreExternalId: string; isGlobalRole: boolean }
  | { ok: false; response: NextResponse }
> {
  if (storeId.toUpperCase() === 'ALL') {
    return {
      ok: false,
      response: NextResponse.json({ error: 'A specific storeId is required' }, { status: 400 }),
    }
  }

  // Fail-closed: validar estado activo y rol autoritativo en DB (`public.users`) sin caer a claims stale del JWT
  const serverUser = await getServerUser(req)
  if (!serverUser) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'No autenticado: sesión inválida o cuenta inactiva' },
        { status: 401 }
      ),
    }
  }

  const userRole = String(serverUser.role || '').trim().toLowerCase()
  const allowedForMethod = requireWrite ? ALLOWED_WRITE_ROLES : ALLOWED_READ_ROLES
  if (!allowedForMethod.includes(userRole)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Acceso denegado: tu rol no tiene permiso para ejecutar esta operación.' },
        { status: 403 }
      ),
    }
  }

  const supabase = await getSupabaseAdminClient()
  const isUnrestrictedPlanner = userRole === 'planificador' && !hasRestrictedStoreAssignment(serverUser)
  let canonicalStoreExternalId: string | undefined
  let isGlobalRole = userRole === 'admin' || userRole === 'administrador' || userRole === 'supervisor' || isUnrestrictedPlanner

  if (!isUnrestrictedPlanner) {
    const scopeCheck = await authorizeStoreScope(serverUser, storeId, supabase, {
      requireWrite,
      action: requireWrite ? 'publish_schedule' : 'view',
    })
    if (!scopeCheck.authorized) {
      return {
        ok: false,
        response: NextResponse.json({ error: scopeCheck.error }, { status: scopeCheck.status }),
      }
    }
    canonicalStoreExternalId = scopeCheck.canonicalExternalId || scopeCheck.resolvedStoreGuid
    isGlobalRole = Boolean(scopeCheck.isGlobalRole)
  }

  if (!canonicalStoreExternalId) {
    const resolvedStore = await resolveCachedStore(storeId, supabase)
    canonicalStoreExternalId = resolvedStore?.external_id || undefined
  }

  if (!canonicalStoreExternalId) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Store not found' }, { status: 404 }),
    }
  }

  return { ok: true, canonicalStoreExternalId, isGlobalRole }
}

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: ALLOWED_READ_ROLES, allowCron: false })
  if (!auth.authorized) return auth.response!

  try {
    const storeId = (req.nextUrl.searchParams.get('storeId') || '').trim()
    if (!storeId) {
      return NextResponse.json({ error: 'storeId is required' }, { status: 400 })
    }

    const scope = await checkAuthorizedStore(req, storeId, false)
    if (!scope.ok) return scope.response

    const rawEmpIds = req.nextUrl.searchParams.get('employeeIds') || ''
    const extraEmployeeIds = rawEmpIds
      ? rawEmpIds
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 150)
      : []

    const report = await evaluateStoreEmployeeHealth({
      storeExternalId: scope.canonicalStoreExternalId,
      extraEmployeeIds,
      bypassCache: false,
      restrictExtrasToStoreHistory: !scope.isGlobalRole,
    })

    return NextResponse.json(report)
  } catch (err: any) {
    console.error('[API /api/planner/employee-health GET] Error:', err)
    return NextResponse.json(
      { error: err?.message || 'Error evaluating employee health' },
      { status: 500 }
    )
  }
}

export async function POST(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: ALLOWED_WRITE_ROLES, allowCron: false })
  if (!auth.authorized) return auth.response!

  try {
    const rawBody = await req.json().catch(() => ({}))
    const body =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, any>)
        : {}
    const storeId = String(body?.storeId || '').trim()
    if (!storeId) {
      return NextResponse.json({ error: 'storeId is required' }, { status: 400 })
    }

    const scope = await checkAuthorizedStore(req, storeId, true)
    if (!scope.ok) return scope.response

    const canonicalStoreId = scope.canonicalStoreExternalId
    const extraEmployeeIds = Array.isArray(body?.employeeIds)
      ? body.employeeIds.map((s: any) => String(s || '').trim()).filter(Boolean).slice(0, 150)
      : []

    const shouldSyncToast = body?.syncToast !== false
    const shouldRefreshWages = body?.refreshLiveWages !== false

    let liveWageRefreshed = false
    let toastSynced = false
    let cooldownSkipped = false
    const warnings: string[] = []

    if (shouldSyncToast || shouldRefreshWages) {
      const existingInFlight = inFlightRefreshByStore.get(canonicalStoreId)
      if (existingInFlight) {
        const shared = await existingInFlight
        toastSynced = shared.toastSynced
        liveWageRefreshed = shared.liveWageRefreshed
        warnings.push(...shared.warnings)
      } else {
        const lastAt = lastRefreshByStore.get(canonicalStoreId) || 0
        const nowMs = Date.now()
        if (nowMs - lastAt >= REFRESH_COOLDOWN_MS) {
          recordStoreRefreshTimestamp(canonicalStoreId, nowMs)

          const refreshPromise = (async () => {
            let localToastSynced = false
            let localLiveWageRefreshed = false
            const localWarnings: string[] = []

            // 1. Sincronizar puestos y padrón de Toast POS para esta sucursal si se solicitó
            if (shouldSyncToast) {
              try {
                const jobsSyncRes = await syncToastJobs(canonicalStoreId)
                if (jobsSyncRes?.error) {
                  console.warn(
                    '[API /api/planner/employee-health POST] syncToastJobs warning:',
                    jobsSyncRes.error
                  )
                }
                const syncRes = await syncToastEmployees(canonicalStoreId)
                if (syncRes?.error) {
                  console.warn(
                    '[API /api/planner/employee-health POST] syncToastEmployees error result:',
                    syncRes.error
                  )
                  localWarnings.push(`Toast sync: ${syncRes.error}`)
                } else {
                  localToastSynced = true
                }
              } catch (syncErr: any) {
                console.warn(
                  '[API /api/planner/employee-health POST] syncToastEmployees warning:',
                  syncErr?.message
                )
                localWarnings.push(`Toast sync: ${syncErr?.message || 'error'}`)
              }
            }

            // 2. Actualizar instantánea en vivo de salarios Toast vs SimplifyHR SOLO para esta tienda (0 correos)
            if (shouldRefreshWages) {
              try {
                await runEmployeeWageAudit({
                  storeId: canonicalStoreId,
                  seedStateOnly: true,
                  force: true,
                })
                localLiveWageRefreshed = true
              } catch (wageErr: any) {
                console.warn(
                  '[API /api/planner/employee-health POST] live wage refresh warning:',
                  wageErr?.message
                )
                localWarnings.push(`Wage audit: ${wageErr?.message || 'error'}`)
              }
            }

            return {
              toastSynced: localToastSynced,
              liveWageRefreshed: localLiveWageRefreshed,
              warnings: localWarnings,
            }
          })().finally(() => {
            inFlightRefreshByStore.delete(canonicalStoreId)
          })

          inFlightRefreshByStore.set(canonicalStoreId, refreshPromise)
          const outcome = await refreshPromise
          toastSynced = outcome.toastSynced
          liveWageRefreshed = outcome.liveWageRefreshed
          warnings.push(...outcome.warnings)
        } else {
          cooldownSkipped = true
        }
      }
    }

    invalidateStoreEmployeeHealthCache(canonicalStoreId)
    const report = await evaluateStoreEmployeeHealth({
      storeExternalId: canonicalStoreId,
      extraEmployeeIds,
      bypassCache: true,
      restrictExtrasToStoreHistory: !scope.isGlobalRole,
    })

    return NextResponse.json({
      ...report,
      refreshed: toastSynced || liveWageRefreshed,
      cooldownSkipped,
      toastSynced,
      liveWageRefreshed,
      warnings,
    })
  } catch (err: any) {
    console.error('[API /api/planner/employee-health POST] Error:', err)
    return NextResponse.json(
      { error: err?.message || 'Error refreshing employee health' },
      { status: 500 }
    )
  }
}
