/**
 * @module SyncPlannerAPI
 * @description Endpoint de API para validar (GET) y sincronizar (POST) turnos de liderazgo publicados
 * desde el Planificador (`shifts`) hacia la tabla de Horarios de Supervisores (`schedules`).
 *
 * @businessRules
 * 1. GET (solo lectura): retorna reporte de reconciliación por tienda (`getPlannerSyncStatus`) comparando
 *    turnos publicados y borradores de `/planificador` contra `/horarios` (rango máximo 35 días).
 * 2. POST: sincroniza únicamente turnos en estado `'published'` de Managers y Asistentes. Nunca toca
 *    turnos de Supervisores, nunca borra la Semana 2 no publicada ni ausencias oficiales de RONOS.
 * 3. Soporta `store_id` único, `store_ids` (arreglo para supervisores) o `'all'` (solo admin/supervisor global).
 *
 * @dataFlow
 * - GET: `/horarios` -> `PlannerSyncModal` / barra de estado -> `getPlannerSyncStatus`.
 * - POST: `/horarios` o `/api/notifications/publish-schedule` -> `syncPlannerToSchedules`.
 *
 * @notes
 * - Protegido con `verifyStaffAuth` (`admin`, `supervisor`, `manager`, `planificador` o `CRON_SECRET`) y `authorizeStoreScope`.
 * - [2026-12-29] Agregado GET de reconciliación, `force-dynamic`, `maxDuration = 60`, validación `maxDays <= 35`,
 *   soporte `store_ids` y reporte real de fallos parciales / líderes sin vínculo / ausencias preservadas.
 */

import { NextResponse } from 'next/server'
import {
  syncPlannerToSchedules,
  getPlannerSyncStatus,
  SyncPlannerResult,
} from '@/lib/sync-planner-to-schedules'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { verifyStaffAuth, getServerUser, authorizeStoreScope } from '@/lib/auth-server'
import { isValidDateISO, diffDaysISO } from '@/lib/horarios-logic'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const SYNC_PLANNER_ROLES = ['admin', 'supervisor', 'manager', 'gerente', 'general_manager', 'planificador']

async function resolveScopeContext(req: Request, supabase: any, auth: any) {
  if (!auth.user) {
    return { isGlobal: true, effectiveStoreId: null as number | null, serverUser: null as any }
  }
  const rawServerUser = await getServerUser(req)
  let effectiveRole = String(rawServerUser?.role || auth.user.role || auth.user.user_role || '').toLowerCase()
  let effectiveStoreId = rawServerUser?.store_id ?? auth.user.user_metadata?.store_id ?? (auth.user as any)?.store_id
  let effectiveScope = rawServerUser?.store_scope ?? auth.user.user_metadata?.store_scope

  if (!effectiveStoreId && auth.user.email && !['admin', 'administrador', 'supervisor'].includes(effectiveRole)) {
    const { data: userProfile } = await supabase
      .from('users')
      .select('role, store_id, store_scope')
      .ilike('email', auth.user.email)
      .maybeSingle()
    if (userProfile) {
      if (userProfile.role) effectiveRole = String(userProfile.role).trim().toLowerCase()
      if (userProfile.store_id !== null && userProfile.store_id !== undefined) effectiveStoreId = userProfile.store_id
      if (userProfile.store_scope) effectiveScope = userProfile.store_scope
    }
  }

  const isGlobal =
    ['admin', 'administrador', 'supervisor'].includes(effectiveRole) ||
    (effectiveRole === 'planificador' && !effectiveStoreId)

  const serverUser = {
    id: rawServerUser?.id || auth.user.id,
    email: rawServerUser?.email || auth.user.email,
    name: rawServerUser?.name || auth.user.user_metadata?.full_name || auth.user.email,
    role: effectiveRole,
    store_id: effectiveStoreId,
    store_ids: rawServerUser?.store_ids ?? auth.user.user_metadata?.store_ids,
    store_scope: effectiveScope,
  }

  return { isGlobal, effectiveStoreId, serverUser }
}

/** GET de solo lectura: valida estado de sincronización `/planificador` ↔ `/horarios`. */
export async function GET(req: Request) {
  try {
    const auth = await verifyStaffAuth(req, { allowedRoles: SYNC_PLANNER_ROLES, allowCron: true })
    if (!auth.authorized) {
      return (
        auth.response ||
        NextResponse.json({ success: false, error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
      )
    }

    const { searchParams } = new URL(req.url)
    const startDate = searchParams.get('start_date') || ''
    const endDate = searchParams.get('end_date') || ''
    const storeIdParam = searchParams.get('store_id')

    if (!isValidDateISO(startDate) || !isValidDateISO(endDate) || startDate > endDate) {
      return NextResponse.json(
        { success: false, error: 'Parámetros requeridos: start_date y end_date válidos (YYYY-MM-DD, start <= end).' },
        { status: 400 }
      )
    }
    if (diffDaysISO(startDate, endDate) > 35) {
      return NextResponse.json(
        { success: false, error: 'El rango máximo de validación es de 35 días.' },
        { status: 400 }
      )
    }

    const supabase = await getSupabaseAdminClient()
    const { isGlobal, effectiveStoreId, serverUser } = await resolveScopeContext(req, supabase, auth)

    let targetStoreId: number | null =
      storeIdParam && storeIdParam !== 'all' && Number.isFinite(Number(storeIdParam))
        ? Number(storeIdParam)
        : null

    if (!isGlobal) {
      const requested = targetStoreId ?? effectiveStoreId
      if (!requested) {
        return NextResponse.json(
          { success: false, error: 'Acceso denegado: Tu cuenta no tiene una sucursal asignada.' },
          { status: 403 }
        )
      }
      const scopeCheck = await authorizeStoreScope(serverUser, requested, supabase, {
        action: 'publish_schedule',
      })
      if (!scopeCheck.authorized) {
        return NextResponse.json({ success: false, error: scopeCheck.error }, { status: scopeCheck.status })
      }
      targetStoreId = scopeCheck.resolvedStoreId ?? Number(requested)
    }

    const report = await getPlannerSyncStatus({
      startDate,
      endDate,
      storeId: targetStoreId,
      customClient: supabase,
    })

    return NextResponse.json({ success: true, report })
  } catch (e: any) {
    console.error('❌ [API GET /api/schedule/sync-planner] Error:', e)
    return NextResponse.json(
      { success: false, error: e?.message || 'Error al validar sincronización con el Planificador' },
      { status: 500 }
    )
  }
}

export async function POST(req: Request) {
  try {
    const auth = await verifyStaffAuth(req, { allowedRoles: SYNC_PLANNER_ROLES, allowCron: true })
    if (!auth.authorized) {
      return (
        auth.response ||
        NextResponse.json({ success: false, error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
      )
    }

    const body = await req.json().catch(() => ({}))
    const { store_id, store_ids, start_date, end_date } = body || {}

    if (!isValidDateISO(start_date) || !isValidDateISO(end_date) || start_date > end_date) {
      return NextResponse.json(
        { success: false, error: 'Campos requeridos: start_date y end_date válidos (formato YYYY-MM-DD, start <= end).' },
        { status: 400 }
      )
    }
    if (diffDaysISO(start_date, end_date) > 35) {
      return NextResponse.json(
        { success: false, error: 'El rango máximo de sincronización es de 35 días.' },
        { status: 400 }
      )
    }

    const supabase = await getSupabaseAdminClient()
    const { isGlobal, effectiveStoreId, serverUser } = await resolveScopeContext(req, supabase, auth)

    let effectiveTargetStore = store_id
    const requestedStoreIds = Array.isArray(store_ids)
      ? Array.from(new Set(store_ids.map((id: any) => Number(id)).filter((n: number) => Number.isSafeInteger(n) && n > 0)))
      : []

    if (!isGlobal) {
      if (requestedStoreIds.length > 0) {
        return NextResponse.json(
          { success: false, error: 'Acceso denegado: no puedes sincronizar múltiples sucursales.' },
          { status: 403 }
        )
      }
      if (!effectiveTargetStore || String(effectiveTargetStore).toLowerCase() === 'all') {
        if (!effectiveStoreId) {
          return NextResponse.json(
            { success: false, error: 'Acceso denegado: Tu cuenta no tiene una sucursal asignada.' },
            { status: 403 }
          )
        }
        effectiveTargetStore = effectiveStoreId
      }

      const scopeCheck = await authorizeStoreScope(serverUser, effectiveTargetStore, supabase, {
        action: 'publish_schedule',
      })
      if (!scopeCheck.authorized) {
        return NextResponse.json({ success: false, error: scopeCheck.error }, { status: scopeCheck.status })
      }
    }

    // Sincronización multi-tienda ('all' o lista explícita de tiendas del supervisor)
    if (requestedStoreIds.length > 0 || effectiveTargetStore === 'all' || !effectiveTargetStore) {
      let storesQuery = supabase.from('stores').select('id, name, external_id').eq('is_active', true).order('name')
      if (requestedStoreIds.length > 0) {
        storesQuery = storesQuery.in('id', requestedStoreIds)
      }

      const { data: stores, error: storesErr } = await storesQuery
      if (storesErr) throw storesErr

      const results: SyncPlannerResult[] = []
      for (const st of stores || []) {
        try {
          const res = await syncPlannerToSchedules({
            storeExternalId: st.external_id,
            storeNumericId: st.id,
            startDate: start_date,
            endDate: end_date,
            customClient: supabase,
          })
          results.push(res)
        } catch (storeError: any) {
          results.push({
            success: false,
            storeId: st.id,
            storeName: st.name,
            syncedShiftsCount: 0,
            leadershipUsersCount: 0,
            preservedAbsencesCount: 0,
            skippedUnpublishedWeeks: 0,
            unlinkedLeaders: [],
            details: storeError?.message || 'Error sincronizando tienda',
          })
        }
      }

      const totalSynced = results.reduce((sum, r) => sum + (r.syncedShiftsCount || 0), 0)
      const totalPreservedAbsences = results.reduce((sum, r) => sum + (r.preservedAbsencesCount || 0), 0)
      const totalSkippedWeeks = results.reduce((sum, r) => sum + (r.skippedUnpublishedWeeks || 0), 0)
      const unlinkedLeaders = results.flatMap(r => r.unlinkedLeaders.map(name => `${r.storeName}: ${name}`))
      const failedCount = results.filter(r => !r.success).length

      return NextResponse.json({
        success: failedCount === 0,
        partial: failedCount > 0 && failedCount < results.length,
        failedCount,
        message: `Sincronizadas ${results.length - failedCount}/${results.length} tiendas. Turnos actualizados: ${totalSynced}.`,
        totalSynced,
        totalPreservedAbsences,
        totalSkippedWeeks,
        unlinkedLeaders,
        results,
      })
    }

    // Sincronización de tienda específica
    const isNumeric = !Number.isNaN(Number(effectiveTargetStore))
    const syncRes = await syncPlannerToSchedules({
      storeExternalId: isNumeric ? undefined : String(effectiveTargetStore),
      storeNumericId: isNumeric ? Number(effectiveTargetStore) : undefined,
      startDate: start_date,
      endDate: end_date,
      customClient: supabase,
    })

    return NextResponse.json({
      success: syncRes.success,
      totalSynced: syncRes.syncedShiftsCount,
      totalPreservedAbsences: syncRes.preservedAbsencesCount,
      totalSkippedWeeks: syncRes.skippedUnpublishedWeeks,
      unlinkedLeaders: syncRes.unlinkedLeaders.map(name => `${syncRes.storeName}: ${name}`),
      result: syncRes,
    })
  } catch (e: any) {
    console.error('❌ [API POST /api/schedule/sync-planner] Error:', e)
    return NextResponse.json(
      { success: false, error: e?.message || 'Error interno al sincronizar con el planificador' },
      { status: 500 }
    )
  }
}
