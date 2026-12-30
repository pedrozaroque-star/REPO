/**
 * @module lib/ventas-store-scope
 * @description Control centralizado de aislamiento estricto por sucursal (*store scoping*) para todo el módulo
 *   **Ventas** (`/api/ventas`, `/api/ventas/yearly`, `/api/ventas/autofill`, `/api/ventas/monthly`,
 *   `/api/reports/weekly-ops` y `/api/inventory/food-cost-cache`).
 *
 * @businessRules
 * - **Roles globales**: `admin`, `administrador` y `supervisor` pueden consultar las 15 sucursales (`'all'`) o cualquier tienda.
 *   (`accounting` / `contador` y `cron` solo cuando el endpoint lo habilita explícitamente vía `allowAccountingGlobal` / `allowCronGlobal`).
 *   (`planificador` conserva acceso en `/api/ventas` únicamente cuando `allowPlanificadorGlobal: true`).
 * - **Roles restringidos a su tienda** (`manager`, `gerente`, `general_manager`, `asistente`, `assistant`):
 *   * Se resuelve `user.store_id` usando la caché RAM de 15 min `resolveCachedStore()` de `lib/auth-server.ts`.
 *   * **Fail-closed**: si la cuenta no tiene `store_id` asignada o no existe en `public.stores`, rechaza con `HTTP 403`.
 *   * Si el parámetro solicitado es vacío o `'all'`, se fuerza automáticamente al `external_id` (Toast GUID) de su sucursal
 *     (cero fuga de otras tiendas y compatible con pestañas viejas abiertas en el teléfono durante despliegues).
 *   * Si solicita explícitamente otra sucursal (por ID numérico, `external_id`, `code` o nombre, incluso en listas separadas por coma),
 *     rechaza inmediatamente con `HTTP 403`.
 * - Cualquier otro rol no reconocido recibe `HTTP 403`.
 *
 * @dataFlow
 * - API Route -> `getServerUser()` / `verifyStaffAuth()` -> `resolveVentasStoreScope()` -> Query filtrada estrictamente a `external_id`.
 *
 * @notes
 * - [2026-12-29] Creado para impedir que sesiones `manager` visualicen o consulten ventas, labor, food cost, horarios,
 *   ponchadas, presupuestos o historial de otras sucursales tanto en APIs como en UI.
 * - [2026-12-29] FIX CRÍTICO (`DecodedToken`): `verifyStaffAuth()` devuelve `store_id` dentro de
 *   `user.user_metadata.store_id` (no en raíz `user.store_id` como `ServerUser` de `getServerUser()`),
 *   lo que causaba `HTTP 403: Tu cuenta no tiene una sucursal asignada` en `/api/ventas/orders` y
 *   `/api/inventory/food-cost-cache` mientras `/api/ventas` sí pintaba ventas. Ahora resuelve
 *   `user.store_id ?? user.user_metadata?.store_id ?? user.storeId` y respalda con `store_scope` único.
 */

import { resolveCachedStore } from '@/lib/auth-server'

export interface VentasScopeUserLike {
    id?: string | number
    role?: string | null
    store_id?: string | number | null
    storeId?: string | number | null
    store_scope?: unknown
    user_metadata?: {
        store_id?: string | number | null
        store_scope?: unknown
    } | null
}

export const VENTAS_GLOBAL_ROLES: readonly string[] = ['admin', 'administrador', 'supervisor']
export const VENTAS_MANAGER_SCOPED_ROLES: readonly string[] = [
    'manager',
    'gerente',
    'general_manager',
    'asistente',
    'assistant',
]

export function isManagerScopedVentasRole(role: string | null | undefined): boolean {
    const normalized = (role || '').trim().toLowerCase()
    return VENTAS_MANAGER_SCOPED_ROLES.includes(normalized)
}

export interface VentasStoreScopeOptions {
    /** Permite a `planificador` lectura global (solo para `/api/ventas`, preservando comportamiento previo). */
    allowPlanificadorGlobal?: boolean
    /** Permite a `accounting`/`contador` lectura global (ej. `/api/inventory/food-cost-cache`). */
    allowAccountingGlobal?: boolean
    /** Permite llamadas internas `cron` con alcance global (ej. `/api/inventory/food-cost-cache`). */
    allowCronGlobal?: boolean
}

export type VentasStoreScopeResult =
    | {
        ok: true
        isGlobal: boolean
        /** `'all'` o el valor solicitado para roles globales; estrictamente `external_id` de su sucursal para managers. */
        effectiveStoreIds: string
        storeNumericId?: number
        storeExternalId?: string
        storeName?: string
    }
    | {
        ok: false
        status: 401 | 403
        error: string
    }

function normalizeStoreToken(raw: string): string {
    return raw.trim().toLowerCase()
}

export async function resolveVentasStoreScope(
    user: VentasScopeUserLike | null | undefined,
    requestedStoreParam: string | null | undefined,
    supabaseClient: unknown,
    options?: VentasStoreScopeOptions
): Promise<VentasStoreScopeResult> {
    if (!user) {
        return {
            ok: false,
            status: 401,
            error: 'Unauthorized',
        }
    }

    const role = (user.role || '').trim().toLowerCase()
    const cleanRequested = (requestedStoreParam || '').trim() || 'all'

    const isGlobal =
        VENTAS_GLOBAL_ROLES.includes(role) ||
        (Boolean(options?.allowPlanificadorGlobal) && role === 'planificador') ||
        (Boolean(options?.allowAccountingGlobal) && (role === 'accounting' || role === 'contador')) ||
        (Boolean(options?.allowCronGlobal) && role === 'cron')

    if (isGlobal) {
        return {
            ok: true,
            isGlobal: true,
            effectiveStoreIds: cleanRequested,
        }
    }

    if (!VENTAS_MANAGER_SCOPED_ROLES.includes(role)) {
        return {
            ok: false,
            status: 403,
            error: 'Forbidden: Tu rol no tiene acceso a datos de Ventas.',
        }
    }

    const candidateStoreId =
        user.store_id ??
        user.user_metadata?.store_id ??
        user.storeId ??
        null

    let assignedRaw =
        candidateStoreId !== null && candidateStoreId !== undefined
            ? String(candidateStoreId).trim()
            : ''

    // Fallback when a legacy token only carries a single-store `store_scope` array
    if (!assignedRaw) {
        const rawScope = user.store_scope ?? user.user_metadata?.store_scope
        if (Array.isArray(rawScope)) {
            const cleaned = rawScope
                .map((item) => (item !== null && item !== undefined ? String(item).trim() : ''))
                .filter(Boolean)
            if (cleaned.length === 1) {
                assignedRaw = cleaned[0]
            }
        }
    }

    if (!assignedRaw) {
        return {
            ok: false,
            status: 403,
            error: 'Acceso denegado: Tu cuenta no tiene una sucursal asignada.',
        }
    }

    const storeRow = await resolveCachedStore(assignedRaw, supabaseClient)
    if (!storeRow || !storeRow.external_id) {
        return {
            ok: false,
            status: 403,
            error: 'Acceso denegado: No se pudo resolver tu sucursal asignada.',
        }
    }

    const ownGuid = String(storeRow.external_id).trim()
    const ownGuidNorm = normalizeStoreToken(ownGuid)
    const ownIdNorm = String(storeRow.id)
    const ownCodeNorm = storeRow.code ? normalizeStoreToken(storeRow.code) : ''

    // Graceful clamp for empty / 'all' (prevents leaks while keeping older open mobile tabs working cleanly)
    if (cleanRequested.toLowerCase() === 'all') {
        return {
            ok: true,
            isGlobal: false,
            effectiveStoreIds: ownGuid,
            storeNumericId: storeRow.id,
            storeExternalId: ownGuid,
        }
    }

    // Strict check: EVERY requested comma-separated store token must resolve to the manager's own store
    const tokens = cleanRequested.split(',').map((t) => t.trim()).filter(Boolean)
    if (tokens.length === 0) {
        return {
            ok: true,
            isGlobal: false,
            effectiveStoreIds: ownGuid,
            storeNumericId: storeRow.id,
            storeExternalId: ownGuid,
        }
    }

    let resolvedOwnNameNorm: string | null = null
    for (const token of tokens) {
        const norm = normalizeStoreToken(token)
        let matchesOwn =
            norm === ownGuidNorm ||
            norm === ownIdNorm ||
            (Boolean(ownCodeNorm) && norm === ownCodeNorm)

        // Rare fallback: allow exact store name match (e.g. "West Covina", "LA Broadway") without extra DB call on normal ID/GUID requests
        if (!matchesOwn && supabaseClient && typeof (supabaseClient as any).from === 'function') {
            if (resolvedOwnNameNorm === null) {
                const { data: nameRow } = await (supabaseClient as any)
                    .from('stores')
                    .select('name')
                    .eq('id', storeRow.id)
                    .maybeSingle()
                resolvedOwnNameNorm = nameRow?.name ? normalizeStoreToken(String(nameRow.name)) : ''
            }
            if (resolvedOwnNameNorm && norm === resolvedOwnNameNorm) {
                matchesOwn = true
            }
        }

        if (!matchesOwn) {
            return {
                ok: false,
                status: 403,
                error: 'Acceso denegado: Solo puedes consultar ventas de tu sucursal asignada.',
            }
        }
    }

    return {
        ok: true,
        isGlobal: false,
        effectiveStoreIds: ownGuid,
        storeNumericId: storeRow.id,
        storeExternalId: ownGuid,
    }
}
