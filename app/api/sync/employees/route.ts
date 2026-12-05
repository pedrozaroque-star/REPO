/**
 * @module app/api/sync/employees/route
 * @description API endpoint to sync jobs (roles) and employees from Toast POS into Supabase.
 * Supports targeting a specific single store or all active stores in Tacos Gavilan.
 * 
 * @businessRules
 * - Workday in Tacos Gavilan runs 6:00 AM to 5:59 AM next day.
 * - Jobs and employees are synced per Toast restaurant (`external_id`) so store-specific job roles,
 *   emails, active status, and `wageOverrides` stay 100% current in `/planificador`.
 * - When `targetStoreId` is provided, ONLY that store is synced (both `toast_jobs` and `toast_employees`),
 *   preventing multi-store API spam and keeping roles aligned with employee `job_references`.
 * - Invalidates `/api/planner/employee-health` in-memory cache immediately after syncing.
 * 
 * @dataFlow
 * Toast POS API (`/labor/v1/jobs`, `/labor/v1/employees`) -> `lib/toast-labor.ts` -> Supabase (`toast_jobs`, `toast_employees`)
 * -> `invalidateStoreEmployeeHealthCache`
 * 
 * @notes
 * - Fixed critical bug where missing Content-Type caused silent fallback to all 15 stores.
 * - Added support for target store via searchParams (?storeId=...) and body ({ storeId }).
 * - Blindaje Fail-Closed (`verifyStaffAuth` + `authorizeStoreScope` cuando no es cron).
 * - [2026-12-04] Propagación real de errores (`success: false` HTTP 502 si Toast/DB falla), sincronización de `toast_jobs`
 *   para la sucursal objetivo, resolución canónica de `storeId` e invalidación inmediata del caché de salud del planificador.
 */

import { NextResponse } from 'next/server'
import { syncToastJobs, syncToastEmployees } from '@/lib/toast-labor'
import { supabaseAdmin } from '@/lib/supabase'
import { verifyStaffAuth, getServerUser, authorizeStoreScope, resolveCachedStore } from '@/lib/auth-server'
import { invalidateStoreEmployeeHealthCache } from '@/lib/planner-employee-health'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const SYNC_ALLOWED_ROLES = [
    'admin',
    'administrador',
    'supervisor',
    'manager',
    'gerente',
    'general_manager',
    'planificador',
    'asistente',
    'assistant',
]

export async function POST(req: Request) {
    try {
        const auth = await verifyStaffAuth(req, { allowedRoles: SYNC_ALLOWED_ROLES, allowCron: true })
        if (!auth.authorized) {
            return auth.response || NextResponse.json({ success: false, error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
        }

        const { searchParams } = new URL(req.url)
        const urlStoreId = searchParams.get('storeId')
        const urlType = searchParams.get('type')

        // Check for specific store target in body or searchParams
        let rawTargetStoreId: string | null = urlStoreId ? urlStoreId.trim() : null
        try {
            const clone = req.clone()
            const body = await clone.json()
            if (body && typeof body.storeId === 'string' && body.storeId.trim()) {
                rawTargetStoreId = body.storeId.trim()
            } else if (body && typeof body.storeId === 'number') {
                rawTargetStoreId = String(body.storeId)
            }
        } catch {
            // Non-JSON body or empty body, fall back to urlStoreId
        }

        // When a single store is targeted, sync BOTH that store's jobs & employees unless explicitly 'jobs' only
        const type = urlType || (rawTargetStoreId ? 'employees' : 'all')

        // Fetch active stores from database dynamically
        const { data: dbStores, error: dbError } = await supabaseAdmin
            .from('stores')
            .select('external_id')
            .eq('is_active', true)

        if (dbError) throw dbError

        const STORE_IDS = (dbStores || [])
            .map(s => s.external_id)
            .filter(Boolean) as string[]

        if (STORE_IDS.length === 0) {
            return NextResponse.json({ success: true, message: 'No active stores found to sync.' })
        }

        // Resolve canonical external_id & validate store scope for non-cron staff calls
        let targetStoreId: string | null = rawTargetStoreId
        if (rawTargetStoreId) {
            const resolved = await resolveCachedStore(rawTargetStoreId, supabaseAdmin)
            if (!resolved?.external_id) {
                return NextResponse.json({
                    success: false,
                    error: `Store ID '${rawTargetStoreId}' is not recognized as a valid active store.`
                }, { status: 400 })
            }
            targetStoreId = resolved.external_id

            const isCronCall = !auth.user || auth.user.id === 'internal-cron'
            if (!isCronCall) {
                const serverUser = await getServerUser(req)
                if (!serverUser) {
                    return NextResponse.json({ success: false, error: 'Sesión inválida o cuenta inactiva' }, { status: 401 })
                }
                const userRole = String(serverUser.role || '').trim().toLowerCase()
                const isUnrestrictedPlanner = userRole === 'planificador' && !serverUser.store_id && !(Array.isArray(serverUser.store_ids) && serverUser.store_ids.length > 0) && (!serverUser.store_scope || String(serverUser.store_scope).toLowerCase() === 'all' || String(serverUser.store_scope) === '*')
                if (!isUnrestrictedPlanner) {
                    const scopeCheck = await authorizeStoreScope(serverUser, targetStoreId, supabaseAdmin, {
                        requireWrite: true,
                        action: 'publish_schedule',
                    })
                    if (!scopeCheck.authorized) {
                        return NextResponse.json({ success: false, error: scopeCheck.error }, { status: scopeCheck.status })
                    }
                }
            }
        }

        const jobStats = { count: 0, errors: [] as string[] }
        const empStats = { count: 0, errors: [] as string[] }

        // 1. Sync Jobs (Roles) — always sync target store's jobs when syncing a single store so job titles stay fresh
        if (type === 'jobs' || type === 'all' || Boolean(targetStoreId)) {
            const jobStores = targetStoreId ? [targetStoreId] : [STORE_IDS[0]]
            for (const storeId of jobStores) {
                const res = await syncToastJobs(storeId)
                jobStats.count += res.count
                if (res.error) jobStats.errors.push(`${storeId}: ${res.error}`)
            }
        }

        // 2. Sync Employees (and their live Toast wageOverrides & jobReferences)
        if (type === 'employees' || type === 'all') {
            const storesToSync = targetStoreId ? [targetStoreId] : STORE_IDS
            console.log(`Syncing employees for ${storesToSync.length} store(s) (Target: ${targetStoreId || 'ALL'})`)

            for (const storeId of storesToSync) {
                const res = await syncToastEmployees(storeId)
                empStats.count += res.count
                if (res.error) empStats.errors.push(`${storeId}: ${res.error}`)
            }
        }

        // Invalidate planner health cache immediately so UI picks up fresh emails/jobs/wages
        invalidateStoreEmployeeHealthCache(targetStoreId || undefined)

        const hasFatalErrors =
            (type === 'jobs' && jobStats.errors.length > 0) ||
            ((type === 'employees' || type === 'all') && empStats.errors.length > 0)

        if (hasFatalErrors) {
            const errMsg = [...empStats.errors, ...jobStats.errors].join('; ')
            return NextResponse.json({
                success: false,
                error: errMsg,
                targetStore: targetStoreId || 'ALL',
                jobs: jobStats,
                employees: empStats
            }, { status: 502 })
        }

        return NextResponse.json({
            success: true,
            targetStore: targetStoreId || 'ALL',
            jobs: jobStats,
            employees: empStats
        })

    } catch (e: any) {
        console.error('Error in /api/sync/employees:', e)
        return NextResponse.json({ success: false, error: e.message }, { status: 500 })
    }
}
