/**
 * @module api/inventory/anomalies
 * @description API para leer y resolver anomalías de Food Cost con RBAC estricto y aislamiento por sucursal/zona.
 *
 * @businessRules
 * - Roles permitidos (`ALLOWED_FOOD_COST_ROLES`): `admin`, `administrador`, `accounting`, `contador`, `supervisor`,
 *   `manager`, `gerente`, `general_manager` (más `CRON_SECRET` solo en `GET`).
 * - Aislamiento estricto multi-sucursal vía `resolveFoodCostAccess` (`lib/inventory/tvf-access-scope.ts`):
 *   * `admin`/`accounting`/`cron`: acceso a toda la cadena (`chain`) o filtro opcional `?storeId=`.
 *   * `supervisor`: solo lee y resuelve anomalías de las sucursales de su zona asignada (`zone`).
 *   * `manager`/`gerente`/`general_manager`: solo lee y resuelve anomalías de su sucursal asignada (`store`).
 * - Cualquier intento de leer (`GET ?storeId=...`) o resolver (`PATCH { id }`) una anomalía fuera del alcance devuelve `HTTP 403`.
 *
 * @dataFlow
 * - Lee de: `food_cost_anomalies` (columnas escalares explícitas, sin `SELECT *`)
 * - Escribe en: `food_cost_anomalies` (`resolved`, `resolved_at`, `resolved_by`)
 *
 * @notes
 * - [2026-07-27] Creado para complementar la Capa B (cron anomaly detection).
 * - [2026-12-02] Oleada 0 Seguridad RBAC: exigido `allowedRoles` y aislamiento estricto por tienda/zona en `GET` y `PATCH`,
 *   reemplazado `select('*')` por proyección escalar explícita, validado UUID en `PATCH`, y agregado `force-dynamic`, `maxDuration = 30` y `Cache-Control: no-store`.
 */
import { NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { verifyStaffAuth } from '@/lib/auth-server'
import {
    ALLOWED_FOOD_COST_ROLES,
    buildTvfStoreLookupMap,
    lookupStoreIdInDirectory,
    resolveFoodCostAccess,
} from '@/lib/inventory/tvf-access-scope'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const ANOMALY_ALLOWED_ROLES = [...ALLOWED_FOOD_COST_ROLES]
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, no-cache, must-revalidate' }

const ANOMALY_SELECT_COLUMNS =
    'id, business_date, store_id, store_number, store_name, item_name, toast_item_guid, food_cost_percent, total_cost, quantity, severity, resolved, resolved_at, resolved_by, detected_at, created_at'

function resolveAnomalyStoreId(
    row: { store_number?: unknown; store_id?: unknown; store_name?: unknown; item_name?: unknown },
    storeLookup: Map<string, number>
): number | null {
    if (row.store_number !== null && row.store_number !== undefined) {
        const byNum = lookupStoreIdInDirectory(row.store_number, storeLookup)
        if (byNum) return byNum
    }
    if (row.store_id) {
        const byGuid = lookupStoreIdInDirectory(row.store_id, storeLookup)
        if (byGuid) return byGuid
    }
    if (row.store_name) {
        const byName = lookupStoreIdInDirectory(row.store_name, storeLookup)
        if (byName) return byName
    }
    const labelMatch = String(row.item_name || '').match(/^\[([^\]]+)\]/)
    if (labelMatch?.[1]) {
        const byPrefix = lookupStoreIdInDirectory(labelMatch[1], storeLookup)
        if (byPrefix) return byPrefix
    }
    return null
}

export async function GET(request: Request) {
    const auth = await verifyStaffAuth(request, { allowedRoles: ANOMALY_ALLOWED_ROLES, allowCron: true })
    if (!auth.authorized) return auth.response!

    const supabase = await getSupabaseAdminClient()
    const rawStoreParam = new URL(request.url).searchParams.get('storeId')
    const rawStoreId = rawStoreParam !== null ? rawStoreParam.trim() : undefined

    const access = await resolveFoodCostAccess({
        supabase,
        authUser: auth.user ?? null,
        rawStoreId,
        allowedRoles: ANOMALY_ALLOWED_ROLES,
        resourceLabel: 'las Anomalías de Food Cost',
    })
    if (!access.ok) {
        return NextResponse.json({ error: access.error }, { status: access.status, headers: NO_STORE_HEADERS })
    }

    const targetStores = access.resolvedStore
        ? [access.resolvedStore]
        : access.accessScope !== 'chain'
            ? access.scopedStores
            : null

    let query = supabase
        .from('food_cost_anomalies')
        .select(ANOMALY_SELECT_COLUMNS)
        .eq('resolved', false)

    if (targetStores) {
        const extIds = targetStores
            .map((s) => String(s.external_id || '').trim())
            .filter((ext) => UUID_REGEX.test(ext))
        const numIds = targetStores
            .map((s) => Number(s.id))
            .filter((id) => Number.isFinite(id) && id > 0)

        const orFilters: string[] = []
        if (extIds.length > 0) orFilters.push(`store_id.in.(${extIds.join(',')})`)
        if (numIds.length > 0) orFilters.push(`store_number.in.(${numIds.join(',')})`)

        if (orFilters.length === 0) {
            return NextResponse.json({ data: [] }, { headers: NO_STORE_HEADERS })
        }
        query = query.or(orFilters.join(','))
    }

    const { data, error } = await query
        .order('severity', { ascending: true })  // critical first
        .order('business_date', { ascending: false })
        .order('id', { ascending: true })
        .limit(20)

    if (error) {
        return NextResponse.json({ error: error.message }, { status: 500, headers: NO_STORE_HEADERS })
    }

    let safeRows = data || []
    if (targetStores) {
        const allowedIdSet = new Set(targetStores.map((s) => s.id))
        const storeLookup = buildTvfStoreLookupMap(access.activeStores)
        safeRows = safeRows.filter((row: any) => {
            const matchedStoreId = resolveAnomalyStoreId(row, storeLookup)
            return matchedStoreId !== null && allowedIdSet.has(matchedStoreId)
        })
    }

    return NextResponse.json({ data: safeRows }, { headers: NO_STORE_HEADERS })
}

export async function PATCH(request: Request) {
    const auth = await verifyStaffAuth(request, { allowedRoles: ANOMALY_ALLOWED_ROLES, allowCron: false })
    if (!auth.authorized) return auth.response!

    let rawId: unknown
    try {
        const body = await request.json()
        rawId = body?.id
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400, headers: NO_STORE_HEADERS })
    }

    const id = typeof rawId === 'string' ? rawId.trim() : ''
    if (!id || !UUID_REGEX.test(id)) {
        return NextResponse.json({ error: 'Invalid or missing id' }, { status: 400, headers: NO_STORE_HEADERS })
    }

    const supabase = await getSupabaseAdminClient()
    const access = await resolveFoodCostAccess({
        supabase,
        authUser: auth.user ?? null,
        allowedRoles: ANOMALY_ALLOWED_ROLES,
        resourceLabel: 'las Anomalías de Food Cost',
    })
    if (!access.ok) {
        return NextResponse.json({ error: access.error }, { status: access.status, headers: NO_STORE_HEADERS })
    }

    const { data: existing, error: fetchError } = await supabase
        .from('food_cost_anomalies')
        .select('id, store_id, store_number, store_name, item_name, resolved')
        .eq('id', id)
        .maybeSingle()

    if (fetchError) {
        return NextResponse.json({ error: fetchError.message }, { status: 500, headers: NO_STORE_HEADERS })
    }
    if (!existing) {
        return NextResponse.json({ error: 'Anomaly not found' }, { status: 404, headers: NO_STORE_HEADERS })
    }

    if (access.accessScope !== 'chain') {
        const storeLookup = buildTvfStoreLookupMap(access.activeStores)
        const anomalyStoreId = resolveAnomalyStoreId(existing, storeLookup)
        if (!anomalyStoreId || !access.allowedStoreIds?.includes(anomalyStoreId)) {
            return NextResponse.json(
                { error: 'Acceso denegado: No tienes permisos para resolver anomalías fuera de tu sucursal o zona asignada.' },
                { status: 403, headers: NO_STORE_HEADERS }
            )
        }
    }

    const { error } = await supabase
        .from('food_cost_anomalies')
        .update({
            resolved: true,
            resolved_at: new Date().toISOString(),
            resolved_by: auth.user?.email || 'manual'
        })
        .eq('id', id)

    if (error) {
        return NextResponse.json({ error: error.message }, { status: 500, headers: NO_STORE_HEADERS })
    }

    return NextResponse.json({ success: true }, { headers: NO_STORE_HEADERS })
}
