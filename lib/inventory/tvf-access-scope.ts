/**
 * @module lib/inventory/tvf-access-scope
 * @description Control centralizado de acceso por rol (RBAC) y aislamiento estricto de sucursales
 *   (*store scoping*) para todo el ecosistema **Food Cost** (Visión General, Carnes, Varianza AvT,
 *   Reporte Teórico vs. Físico, Anomalías, Tickets POS y herramientas del Asistente IA).
 *
 * @businessRules
 * - Roles autorizados (`ALLOWED_TVF_ROLES` / `ALLOWED_FOOD_COST_ROLES`):
 *   * `admin` / `administrador` / `accounting` / `contador`: alcance `'chain'` (las 15 sucursales activas).
 *   * `supervisor`: alcance `'zone'` estrictamente acotado a sus sucursales asignadas
 *     (`public.stores.supervisor_id = user.id` ∪ `public.users.store_scope`). Nunca puede consultar ni ver
 *     sucursales de otros supervisores en el catálogo, KPIs, desglose por producto ni tabla comparativa.
 *   * `manager` / `gerente` / `general_manager`: alcance `'store'` (o `'zone'` si posee múltiples tiendas en `store_scope`)
 *     estrictamente acotado a sus sucursales asignadas (`public.users.store_id` ∪ `public.users.store_scope`).
 *     Si solicita `'all'` con 1 tienda se redirige a su sucursal; si solicita cualquier otra sucursal se rechaza con `HTTP 403`.
 *   * Cualquier otro rol (`asistente`, `assistant`, `employee`, `basecamp`, `planificador`) o cuenta inactiva
 *     (`is_active = false`) recibe `HTTP 403` salvo que el endpoint pase `allowedRoles` explícitos (ej. `ALLOWED_FOOD_COST_OPERATIONAL_ROLES`).
 * - Normalización de tokens de tienda (`normalizeTvfStoreToken`): soporta ID numérico, `code`, `external_id`
 *   de Toast, nombre corto (`"Bell"`, `"LA Broadway"`) y nombres con prefijo corporativo (`"Tacos Gavilan Bell"`,
 *   `"#13 Bell"`).
 *
 * @dataFlow
 * - Endpoints Food Cost (`/api/food-cost/teorico-vs-fisico`, `/api/inventory/food-cost`, `/api/inventory/meat-analysis`,
 *   `/api/food-cost/variance-avt`, `/api/inventory/anomalies`, `/api/inventory/item-tickets`, `/api/toast-order-detail`,
 *   `/api/pnl/consolidated`) y `lib/chat-tools.ts` -> `resolveFoodCostAccess()` / `loadTvfUserAccessFromDb()` + `resolveRequestedTvfStoreParam()`.
 *
 * @notes
 * - [2026-12-01] Creado para abrir el módulo TVF a Gerentes y Supervisores garantizando aislamiento total por tienda/zona
 *   y evitando fugas por caché compartida (`cacheScopeKey`).
 * - [2026-12-02] Agregado soporte del alias `'general_manager'` en `ALLOWED_TVF_ROLES`, exportado `ALLOWED_FOOD_COST_ROLES`,
 *   `ALLOWED_FOOD_COST_OPERATIONAL_ROLES`, `resolveFoodCostAccess()` e `isStoreAllowedForFoodCostAccess()` para unificar RBAC
 *   y aislamiento multi-sucursal en todos los endpoints de Food Cost.
 * - [2026-12-05] Endurecimiento fail-closed en `loadTvfUserAccessFromDb` y `resolveTvfUserStoreAccess`:
 *   propaga errores de DB (nunca cae a claims JWT obsoletos ante error transitorio), rechaza cuentas borradas de `public.users`,
 *   y cuando `userDbRow` existe nunca hereda `role`/`store_id`/`store_scope` viejos del JWT si la columna en DB fue limpiada a `NULL`.
 */

export type TvfAccessScope = 'chain' | 'zone' | 'store'

export const ALLOWED_TVF_ROLES: readonly string[] = [
  'admin',
  'administrador',
  'accounting',
  'contador',
  'supervisor',
  'manager',
  'gerente',
  'general_manager',
]

/** Alias canónico para reutilizar los mismos roles Food Cost en todos los endpoints del módulo. */
export const ALLOWED_FOOD_COST_ROLES: readonly string[] = ALLOWED_TVF_ROLES

/** Roles operativos adicionales (siempre acotados estrictamente a su tienda/zona) para visores de tickets en tienda. */
export const ALLOWED_FOOD_COST_OPERATIONAL_ROLES: readonly string[] = [
  ...ALLOWED_TVF_ROLES,
  'regional_manager',
  'asistente',
  'assistant',
  'shift_leader',
]

export interface FoodCostAccessOptions {
  /** Roles permitidos (por defecto `ALLOWED_TVF_ROLES`). */
  allowedRoles?: readonly string[]
  /** Nombre descriptivo del recurso para mensajes HTTP 403 (opcional). */
  resourceLabel?: string
}

export interface TvfDirectoryStoreRow {
  id: number
  name: string
  code: string
  external_id: string
  supervisor_id: number | null
}

export interface TvfUserDbRow {
  id?: number | string | null
  role?: string | null
  store_id?: number | string | null
  store_scope?: unknown
  is_active?: boolean | null
}

export type TvfUserAccessResolution =
  | {
      authorized: false
      status: 401 | 403
      error: string
    }
  | {
      authorized: true
      role: string
      accessScope: TvfAccessScope
      /** `undefined` únicamente para alcance `'chain'` (admin / accounting / cron). */
      allowedStoreIds?: number[]
      /** Llave determinista para aislar caché en memoria e `inFlightRequests` por alcance. */
      cacheScopeKey: string
    }

export type TvfRequestedStoreResolution =
  | {
      ok: true
      resolvedRawStoreId: string
    }
  | {
      ok: false
      status: 403 | 404
      error: string
    }

export function normalizeTvfStoreToken(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/^#\d+\s+/, '')
    .replace(/^tacos\s+(?:el\s+)?gavilan\s+/, '')
    .replace(/^teg\s+/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function buildTvfStoreLookupMap(activeStores: TvfDirectoryStoreRow[]): Map<string, number> {
  const map = new Map<string, number>()
  for (const s of activeStores) {
    const idNum = Number(s.id)
    if (!Number.isFinite(idNum) || idNum <= 0) continue

    const rawKeys = [
      String(idNum),
      String(s.external_id || '').trim().toLowerCase(),
      String(s.code || '').trim().toLowerCase(),
      String(s.name || '').trim().toLowerCase(),
    ]
    for (const k of rawKeys) {
      if (k) map.set(k, idNum)
    }

    const normKeys = [
      normalizeTvfStoreToken(s.code),
      normalizeTvfStoreToken(s.name),
      normalizeTvfStoreToken(`Tacos Gavilan ${s.name}`),
    ]
    for (const nk of normKeys) {
      if (nk) map.set(nk, idNum)
    }
  }
  return map
}

export function lookupStoreIdInDirectory(
  rawToken: unknown,
  storeLookup: Map<string, number>
): number | null {
  const clean = String(rawToken ?? '').trim().toLowerCase()
  if (!clean) return null
  const exact = storeLookup.get(clean)
  if (exact) return exact
  const norm = normalizeTvfStoreToken(clean)
  if (!norm) return null
  return storeLookup.get(norm) ?? null
}

function parseStoreScopeArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v ?? '').trim()).filter(Boolean)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) {
          return parsed.map((v) => String(v ?? '').trim()).filter(Boolean)
        }
      } catch {
        // Fallback to comma-separated tokens
      }
    }
    return trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  return []
}

/**
 * Resuelve de forma pura y determinista el rol efectivo, el tipo de alcance (`chain` | `zone` | `store`)
 * y los IDs de sucursales autorizadas (`allowedStoreIds`) para un usuario autenticado.
 */
export function resolveTvfUserStoreAccess(params: {
  user: any | null
  activeStores: TvfDirectoryStoreRow[]
  userDbRow?: TvfUserDbRow | null
  allowedRoles?: readonly string[]
  resourceLabel?: string
}): TvfUserAccessResolution {
  const { user, activeStores, userDbRow, allowedRoles, resourceLabel } = params

  // Cron interno autenticado con CRON_SECRET (`auth.user === null`)
  if (!user) {
    return {
      authorized: true,
      role: 'cron',
      accessScope: 'chain',
      allowedStoreIds: undefined,
      cacheScopeKey: 'chain',
    }
  }

  if (userDbRow && userDbRow.is_active === false) {
    return {
      authorized: false,
      status: 403,
      error: 'Acceso denegado: Tu cuenta de usuario se encuentra inactiva.',
    }
  }

  const hasDbRow = Boolean(userDbRow)
  const effectiveRole = String(
    hasDbRow
      ? (userDbRow!.role ?? '')
      : (user?.role ?? user?.user_role ?? user?.user_metadata?.role ?? '')
  )
    .trim()
    .toLowerCase()

  const normalizedAllowedRoles = (allowedRoles ?? ALLOWED_TVF_ROLES).map((r) =>
    String(r || '').trim().toLowerCase()
  )

  if (!effectiveRole || !normalizedAllowedRoles.includes(effectiveRole)) {
    const targetResource = resourceLabel || 'el Reporte Teórico vs. Físico'
    return {
      authorized: false,
      status: 403,
      error: `Acceso denegado: Tu rol no tiene permisos para consultar ${targetResource}.`,
    }
  }

  const isChainRole =
    effectiveRole === 'admin' ||
    effectiveRole === 'administrador' ||
    effectiveRole === 'accounting' ||
    effectiveRole === 'contador'

  if (isChainRole) {
    return {
      authorized: true,
      role: effectiveRole,
      accessScope: 'chain',
      allowedStoreIds: undefined,
      cacheScopeKey: 'chain',
    }
  }

  const storeLookup = buildTvfStoreLookupMap(activeStores)
  const parsedUid = Number(userDbRow?.id ?? user?.id ?? user?.sub)
  const uid = Number.isFinite(parsedUid) && parsedUid > 0 ? parsedUid : null

  const allowed = new Set<number>()

  // 1. Para supervisores / regional managers: relación canónica `public.stores.supervisor_id = user.id`
  if ((effectiveRole === 'supervisor' || effectiveRole === 'regional_manager') && uid !== null) {
    for (const s of activeStores) {
      if (s.supervisor_id !== null && Number(s.supervisor_id) === uid) {
        allowed.add(Number(s.id))
      }
    }
  }

  // 2. `store_id` directo del usuario (cuando existe fila en DB, es la única fuente autoritativa; nunca heredar JWT viejo si fue limpiado a NULL)
  const rawStoreId = hasDbRow
    ? (userDbRow!.store_id ?? null)
    : (user?.storeId ?? user?.store_id ?? user?.user_metadata?.store_id ?? null)
  if (rawStoreId !== null && rawStoreId !== undefined && String(rawStoreId).trim() !== '') {
    const mapped = lookupStoreIdInDirectory(rawStoreId, storeLookup)
    if (mapped) allowed.add(mapped)
  }

  // 3. `store_scope` del usuario (arreglos de códigos, nombres o `"Tacos Gavilan ..."`)
  const rawScope = hasDbRow
    ? (userDbRow!.store_scope ?? null)
    : (user?.storeScope ?? user?.store_scope ?? user?.user_metadata?.store_scope ?? null)
  for (const token of parseStoreScopeArray(rawScope)) {
    const mapped = lookupStoreIdInDirectory(token, storeLookup)
    if (mapped) allowed.add(mapped)
  }

  const allowedStoreIds = Array.from(allowed).sort((a, b) => a - b)

  if (allowedStoreIds.length === 0) {
    return {
      authorized: false,
      status: 403,
      error:
        effectiveRole === 'supervisor'
          ? 'Acceso denegado: Supervisor sin sucursales activas asignadas.'
          : 'Acceso denegado: Usuario sin sucursal activa asignada.',
    }
  }

  const accessScope: TvfAccessScope = allowedStoreIds.length === 1 ? 'store' : 'zone'

  return {
    authorized: true,
    role: effectiveRole,
    accessScope,
    allowedStoreIds,
    cacheScopeKey: `${accessScope}:${allowedStoreIds.join(',')}`,
  }
}

/**
 * Valida y normaliza el parámetro `storeId` solicitado contra el alcance autorizado del usuario.
 * - `chain`: permite `'all'` o cualquier tienda activa.
 * - `zone` (Supervisor / multi-tienda): permite `'all'` (consolidado SOLO de su zona) o una tienda de `allowedStoreIds`;
 *   rechaza con `403` cualquier tienda fuera de su zona.
 * - `store` (Manager de 1 tienda): redirige `'all'` o vacío a su única tienda; rechaza con `403` cualquier otra tienda.
 */
export function resolveRequestedTvfStoreParam(params: {
  rawStoreId: string
  accessScope: TvfAccessScope
  allowedStoreIds?: number[]
  activeStores: TvfDirectoryStoreRow[]
}): TvfRequestedStoreResolution {
  const { accessScope, allowedStoreIds, activeStores } = params
  const clean = String(params.rawStoreId || '').trim()
  const storeLookup = buildTvfStoreLookupMap(activeStores)

  if (accessScope === 'chain' || !allowedStoreIds) {
    if (!clean || clean.toLowerCase() === 'all') {
      return { ok: true, resolvedRawStoreId: 'all' }
    }
    const matchedId = lookupStoreIdInDirectory(clean, storeLookup)
    if (!matchedId) {
      return { ok: false, status: 404, error: `Store not found: ${clean}` }
    }
    return { ok: true, resolvedRawStoreId: String(matchedId) }
  }

  if (accessScope === 'store') {
    if (!clean || clean.toLowerCase() === 'all') {
      return { ok: true, resolvedRawStoreId: String(allowedStoreIds[0]) }
    }
    const matchedId = lookupStoreIdInDirectory(clean, storeLookup)
    if (!matchedId) {
      return { ok: false, status: 404, error: `Store not found: ${clean}` }
    }
    if (!allowedStoreIds.includes(matchedId)) {
      return {
        ok: false,
        status: 403,
        error: 'Acceso denegado: No tienes permisos sobre la sucursal solicitada.',
      }
    }
    return { ok: true, resolvedRawStoreId: String(matchedId) }
  }

  // `zone` (Supervisor con múltiples tiendas asignadas)
  if (!clean || clean.toLowerCase() === 'all') {
    return { ok: true, resolvedRawStoreId: 'all' }
  }
  const matchedId = lookupStoreIdInDirectory(clean, storeLookup)
  if (!matchedId) {
    return { ok: false, status: 404, error: `Store not found: ${clean}` }
  }
  if (!allowedStoreIds.includes(matchedId)) {
    return {
      ok: false,
      status: 403,
      error: 'Acceso denegado: Esta sucursal no pertenece a tu zona asignada.',
    }
  }
  return { ok: true, resolvedRawStoreId: String(matchedId) }
}

// Caché en memoria (5 min TTL) + deduplicación in-flight para el directorio escalar de tiendas activas
let cachedDirectoryStores: {
  expiresAt: number
  stores: TvfDirectoryStoreRow[]
} | null = null
let directoryStoresInFlight: Promise<TvfDirectoryStoreRow[]> | null = null

export function clearTvfDirectoryStoresCache(): void {
  cachedDirectoryStores = null
}

export async function getActiveTvfDirectoryStores(supabase: any): Promise<TvfDirectoryStoreRow[]> {
  if (cachedDirectoryStores && cachedDirectoryStores.expiresAt > Date.now()) {
    return cachedDirectoryStores.stores
  }
  if (directoryStoresInFlight) {
    return directoryStoresInFlight
  }
  const loader = (async () => {
    const { data, error } = await supabase
      .from('stores')
      .select('id, name, code, external_id, supervisor_id, is_active')
      .eq('is_active', true)
      .order('id', { ascending: true })
    if (error) throw new Error(error.message)

    const stores: TvfDirectoryStoreRow[] = (data || [])
      .filter((s: any) => Boolean(s.external_id))
      .map((s: any) => ({
        id: Number(s.id),
        name: String(s.name || ''),
        code: String(s.code || ''),
        external_id: String(s.external_id || ''),
        supervisor_id:
          s.supervisor_id !== null && s.supervisor_id !== undefined && Number.isFinite(Number(s.supervisor_id))
            ? Number(s.supervisor_id)
            : null,
      }))

    cachedDirectoryStores = { expiresAt: Date.now() + 5 * 60 * 1000, stores }
    return stores
  })()

  directoryStoresInFlight = loader
  try {
    return await loader
  } finally {
    if (directoryStoresInFlight === loader) {
      directoryStoresInFlight = null
    }
  }
}

export async function loadTvfUserAccessFromDb(
  supabase: any,
  authUser: any | null,
  options?: FoodCostAccessOptions
): Promise<{
  access: TvfUserAccessResolution
  activeStores: TvfDirectoryStoreRow[]
}> {
  const activeStores = await getActiveTvfDirectoryStores(supabase)
  if (!authUser) {
    return {
      access: resolveTvfUserStoreAccess({
        user: null,
        activeStores,
        allowedRoles: options?.allowedRoles,
        resourceLabel: options?.resourceLabel,
      }),
      activeStores,
    }
  }

  const parsedUid = Number(authUser?.id ?? authUser?.sub)
  const uid = Number.isFinite(parsedUid) && parsedUid > 0 ? parsedUid : null
  const email = String(authUser?.email || '').trim().toLowerCase()

  let userDbRow: TvfUserDbRow | null = null
  let dbLookupAttempted = false
  if (uid !== null) {
    dbLookupAttempted = true
    const { data, error } = await supabase
      .from('users')
      .select('id, role, store_id, store_scope, is_active')
      .eq('id', uid)
      .maybeSingle()
    if (error) {
      throw new Error(`Error verificando permisos de usuario en base de datos: ${error.message}`)
    }
    if (data) userDbRow = data
  }
  if (!userDbRow && email && !/[%*\0\\\s]/.test(email)) {
    dbLookupAttempted = true
    const escapedEmail = email.replace(/_/g, '\\_')
    const { data, error } = await supabase
      .from('users')
      .select('id, role, store_id, store_scope, is_active')
      .ilike('email', escapedEmail)
      .maybeSingle()
    if (error) {
      throw new Error(`Error verificando permisos de usuario en base de datos: ${error.message}`)
    }
    if (data) userDbRow = data
  }

  // Fail-closed: si se identificó por ID/email pero ya no existe en `public.users`, denegar acceso
  if (dbLookupAttempted && !userDbRow) {
    return {
      access: {
        authorized: false,
        status: 403,
        error: 'Acceso denegado: Cuenta de usuario no encontrada o desactivada en el sistema.',
      },
      activeStores,
    }
  }

  const access = resolveTvfUserStoreAccess({
    user: authUser,
    activeStores,
    userDbRow,
    allowedRoles: options?.allowedRoles,
    resourceLabel: options?.resourceLabel,
  })
  return { access, activeStores }
}

/**
 * Verifica si un token de sucursal (`id`, `external_id`, `code`, `name`) pertenece al alcance autorizado.
 * Fail-closed: si no es `'chain'` y el token no coincide con ninguna tienda permitida, devuelve `false`.
 */
export function isStoreAllowedForFoodCostAccess(
  access: Pick<Extract<TvfUserAccessResolution, { authorized: true }>, 'accessScope' | 'allowedStoreIds'>,
  rawStoreToken: unknown,
  storeLookup: Map<string, number>
): boolean {
  if (access.accessScope === 'chain' || !access.allowedStoreIds) {
    return true
  }
  const matchedId = lookupStoreIdInDirectory(rawStoreToken, storeLookup)
  if (!matchedId) return false
  return access.allowedStoreIds.includes(matchedId)
}

export type FoodCostStoreAccessResult =
  | {
      ok: false
      status: 400 | 401 | 403 | 404
      error: string
    }
  | {
      ok: true
      role: string
      accessScope: TvfAccessScope
      /** `undefined` únicamente para alcance `'chain'` (`admin`/`administrador`/`accounting`/`contador`/`cron`). */
      allowedStoreIds?: number[]
      /** `external_id`s Toast autorizados (`undefined` únicamente para alcance `'chain'`). */
      allowedExternalIds?: string[]
      /** Llave determinista para aislar cachés en memoria e `inFlight` maps por alcance. */
      cacheScopeKey: string
      /** Directorio completo de tiendas activas con `external_id`. */
      activeStores: TvfDirectoryStoreRow[]
      /** Tiendas activas dentro del alcance autorizado del usuario. */
      scopedStores: TvfDirectoryStoreRow[]
      /** Si se pasó `rawStoreId`: `'all'` o ID numérico en string (`"14"`). */
      resolvedRawStoreId?: string
      /** Si se resolvió una sucursal concreta, su fila completa (`id`, `name`, `code`, `external_id`, `supervisor_id`). */
      resolvedStore?: TvfDirectoryStoreRow | null
    }

/**
 * Helper unificado de 1 sola llamada para todos los endpoints de Food Cost y visores POS:
 * 1. Valida rol efectivo + estado activo + alcance real (`chain` | `zone` | `store`) desde DB (`public.users` y `public.stores`).
 * 2. Si se proporciona `rawStoreId`, valida pertenencia de tienda/zona (devolviendo `403` ante acceso ajeno o `404` si no existe).
 * 3. Expone `allowedStoreIds`, `allowedExternalIds`, `scopedStores`, `resolvedStore` y `cacheScopeKey` listos para filtrar consultas y cachés.
 */
export async function resolveFoodCostAccess(params: {
  supabase: any
  authUser: any | null
  rawStoreId?: string | null
  /** Si es `true`, exige una sucursal concreta (rechaza `'all'` con `400`; para alcance `'store'` resuelve automáticamente a la única tienda del usuario). */
  requireSingleStore?: boolean
  allowedRoles?: readonly string[]
  resourceLabel?: string
}): Promise<FoodCostStoreAccessResult> {
  const { supabase, authUser, rawStoreId, requireSingleStore, allowedRoles, resourceLabel } = params
  const { access, activeStores } = await loadTvfUserAccessFromDb(supabase, authUser, {
    allowedRoles,
    resourceLabel,
  })

  if (!access.authorized) {
    return {
      ok: false,
      status: access.status,
      error: access.error,
    }
  }

  const scopedStores =
    access.accessScope === 'chain' || !access.allowedStoreIds
      ? activeStores
      : activeStores.filter((s) => access.allowedStoreIds!.includes(s.id))

  const allowedExternalIds =
    access.accessScope === 'chain' || !access.allowedStoreIds
      ? undefined
      : scopedStores.map((s) => s.external_id).filter(Boolean)

  if (rawStoreId === undefined && !requireSingleStore) {
    return {
      ok: true,
      role: access.role,
      accessScope: access.accessScope,
      allowedStoreIds: access.allowedStoreIds,
      allowedExternalIds,
      cacheScopeKey: access.cacheScopeKey,
      activeStores,
      scopedStores,
    }
  }

  const storeCheck = resolveRequestedTvfStoreParam({
    rawStoreId: rawStoreId ?? '',
    accessScope: access.accessScope,
    allowedStoreIds: access.allowedStoreIds,
    activeStores,
  })

  if (!storeCheck.ok) {
    return {
      ok: false,
      status: storeCheck.status,
      error: storeCheck.error,
    }
  }

  if (requireSingleStore && storeCheck.resolvedRawStoreId === 'all') {
    return {
      ok: false,
      status: 400,
      error: 'Se requiere especificar una sucursal válida (storeId).',
    }
  }

  const resolvedStore =
    storeCheck.resolvedRawStoreId !== 'all'
      ? activeStores.find((s) => String(s.id) === storeCheck.resolvedRawStoreId) ?? null
      : null

  return {
    ok: true,
    role: access.role,
    accessScope: access.accessScope,
    allowedStoreIds: access.allowedStoreIds,
    allowedExternalIds,
    cacheScopeKey: access.cacheScopeKey,
    activeStores,
    scopedStores,
    resolvedRawStoreId: storeCheck.resolvedRawStoreId,
    resolvedStore,
  }
}
