/**
 * @module api/toast-order-detail
 * @description Endpoint autenticado de consulta en tiempo real del detalle completo de una orden/ticket de
 * Toast POS para auditoría forense y visor de tickets. Devuelve `{ order, discountAudit }` manteniendo `order`
 * 100% retrocompatible para Dashboard, Order Ready Board, Drive-Thru y Food Cost.
 *
 * @businessRules
 * - Exige sesión activa con RBAC explícito (`ALLOWED_FOOD_COST_OPERATIONAL_ROLES`) mediante `verifyStaffAuth`
 *   y validación de pertenencia de tienda/zona vía `resolveFoodCostAccess` (`lib/inventory/tvf-access-scope.ts`).
 * - Valida estrictamente `orderGuid` (`/^[a-f0-9-]{8,64}$/i`) y `storeId` antes de construir URLs o filtros.
 * - Mapeo dinámico de Dining Options vía `/config/v2/diningOptions` (caché RAM acotada).
 * - Resolución unificada de nombres de cajero (`server`) y aprobadores (`disc.approver`) cruzando `toast_guid`
 *   y `v2_toast_guid` en `toast_employees` con respaldo en Toast Labor API y `resolveToastEmployeeDisplayName`.
 * - Fuente Única de Verdad: `discountAudit` se calcula con `reconcileOrderDiscounts()` del motor compartido
 *   `lib/discounts/toast-discount-engine.ts`, asegurando paridad exacta entre la tabla histórica y el modal.
 *
 * @dataFlow Client (AuditoriaDescuentos / Dashboard / OrderReadyBoard / DriveThru / FoodCost)
 * -> `GET /api/toast-order-detail?guid=...&storeId=...` -> `verifyStaffAuth` + `resolveFoodCostAccess`
 * -> Toast POS API `/orders/v2/orders/{guid}` (caché single-flight 90s para órdenes cerradas) + `toast_employees`
 * -> `{ order, discountAudit }`.
 *
 * @notes
 * - [2026-12-02] Oleada 0 Seguridad RBAC: `resolveFoodCostAccess`, `maxDuration = 30`, `AbortSignal.timeout(15_000)`.
 * - [2026-12-29] Fase 2 Auditoría de Descuentos: cachés RAM acotadas (`MAX_CACHE_KEYS = 100`), caché *single-flight*
 *   90s para órdenes cerradas, 1 reintento automático tras `401` (`invalidateAuthToken`), tope `429 <= 2`,
 *   resolución de `approverName` por descuento, errores Toast sanitizados y campo aditivo `discountAudit`.
 */

import { NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import {
  createEmployeeNameResolver,
  reconcileOrderDiscounts,
  resolveToastEmployeeDisplayName,
  stripInternalAuditFields,
} from '@/lib/discounts/toast-discount-engine'
import {
  ALLOWED_FOOD_COST_OPERATIONAL_ROLES,
  resolveFoodCostAccess,
  resolveRequestedTvfStoreParam,
  type TvfDirectoryStoreRow,
} from '@/lib/inventory/tvf-access-scope'
import { formatStoreDisplayName } from '@/lib/store-display'
import { supabaseAdmin } from '@/lib/supabase'
import { getAuthToken, invalidateAuthToken } from '@/lib/toast-api'

const TOAST_API_HOST = process.env.TOAST_API_HOST || 'https://ws-api.toasttab.com'
const STRICT_TOAST_GUID_REGEX = /^[a-f0-9-]{8,64}$/i
const STRICT_STORE_ID_REGEX = /^(?:[a-f0-9-]{8,64}|\d{1,6})$/i
const TOAST_FETCH_TIMEOUT_MS = 15_000
const TOAST_ORDER_DETAIL_ALLOWED_ROLES = [...ALLOWED_FOOD_COST_OPERATIONAL_ROLES]
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, no-cache, must-revalidate' }

const MAX_CACHE_KEYS = 100
const DINING_CACHE_TTL_MS = 60 * 60 * 1000 // 60 min
const EMPLOYEE_CACHE_TTL_MS = 60 * 60 * 1000 // 60 min
const ORDER_CACHE_TTL_MS = 90 * 1000 // 90s para órdenes cerradas
const MAX_429_RETRIES = 2

const diningOptionsCache = new Map<string, { at: number; map: Record<string, string> }>()
const employeeNameCache = new Map<string, { at: number; name: string }>()
const closedOrderCache = new Map<string, { expiresAt: number; payload: { order: any; discountAudit: any } }>()
const closedOrderInFlight = new Map<string, Promise<{ status: number; body: any }>>()

export const dynamic = 'force-dynamic'
export const maxDuration = 30

function setBoundedMap<T>(map: Map<string, T>, key: string, value: T, maxKeys = MAX_CACHE_KEYS): void {
  if (!map.has(key) && map.size >= maxKeys) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

async function fetchToastWithRetry(
  url: string,
  storeGuid: string,
  tokenRef: { current: string }
): Promise<Response> {
  let retried401 = false
  let retries429 = 0

  while (true) {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${tokenRef.current}`,
        'Toast-Restaurant-External-ID': storeGuid,
      },
      signal: AbortSignal.timeout(TOAST_FETCH_TIMEOUT_MS),
    })

    if (res.status === 401 && !retried401) {
      retried401 = true
      invalidateAuthToken(tokenRef.current)
      const fresh = await getAuthToken(true)
      if (!fresh) return res
      tokenRef.current = fresh
      continue
    }

    if (res.status === 429 && retries429 < MAX_429_RETRIES) {
      retries429++
      await new Promise((r) => setTimeout(r, 1500 * retries429))
      continue
    }

    return res
  }
}

async function getDiningOptionsMap(
  tokenRef: { current: string },
  storeId: string
): Promise<Record<string, string>> {
  const cached = diningOptionsCache.get(storeId)
  if (cached && Date.now() - cached.at < DINING_CACHE_TTL_MS) {
    return cached.map
  }
  try {
    const res = await fetchToastWithRetry(`${TOAST_API_HOST}/config/v2/diningOptions`, storeId, tokenRef)
    if (!res.ok) return cached?.map || {}
    const data = await res.json()
    const map: Record<string, string> = {}
    if (Array.isArray(data)) {
      for (const opt of data) {
        if (opt?.guid && opt?.name) map[opt.guid] = String(opt.name)
      }
    }
    setBoundedMap(diningOptionsCache, storeId, { at: Date.now(), map })
    return map
  } catch {
    return cached?.map || {}
  }
}

async function resolveEmployeeName(
  guid: string,
  tokenRef: { current: string },
  storeId: string
): Promise<string | null> {
  const cleanGuid = String(guid || '').trim()
  if (!cleanGuid || !STRICT_TOAST_GUID_REGEX.test(cleanGuid)) return null

  const cached = employeeNameCache.get(cleanGuid)
  if (cached && Date.now() - cached.at < EMPLOYEE_CACHE_TTL_MS) {
    return cached.name
  }

  // 1. Buscar en Supabase (toast_employees por toast_guid o v2_toast_guid)
  try {
    const { data: employees } = await supabaseAdmin
      .from('toast_employees')
      .select('toast_guid, v2_toast_guid, first_name, last_name, chosen_name')
      .or(`toast_guid.eq.${cleanGuid},v2_toast_guid.eq.${cleanGuid}`)
      .limit(1)

    if (employees && employees.length > 0) {
      const emp = employees[0]
      const fullName = resolveToastEmployeeDisplayName(emp)
      if (fullName) {
        const now = Date.now()
        if (emp.toast_guid) setBoundedMap(employeeNameCache, String(emp.toast_guid), { at: now, name: fullName })
        if (emp.v2_toast_guid) setBoundedMap(employeeNameCache, String(emp.v2_toast_guid), { at: now, name: fullName })
        setBoundedMap(employeeNameCache, cleanGuid, { at: now, name: fullName })
        return fullName
      }
    }
  } catch {
    // Continuar al respaldo en Toast Labor API
  }

  // 2. Respaldo en Toast Labor API (/labor/v1/employees/{guid})
  try {
    const empRes = await fetchToastWithRetry(
      `${TOAST_API_HOST}/labor/v1/employees/${encodeURIComponent(cleanGuid)}`,
      storeId,
      tokenRef
    )
    if (empRes.ok) {
      const emp = await empRes.json()
      const fullName = resolveToastEmployeeDisplayName(emp)
      if (fullName) {
        const now = Date.now()
        setBoundedMap(employeeNameCache, cleanGuid, { at: now, name: fullName })
        if (emp.guid) setBoundedMap(employeeNameCache, String(emp.guid), { at: now, name: fullName })
        if (emp.v2EmployeeGuid) setBoundedMap(employeeNameCache, String(emp.v2EmployeeGuid), { at: now, name: fullName })
        return fullName
      }
    }
  } catch {
    // Ignorar errores secundarios
  }

  return null
}

function collectEmployeeGuidsFromOrder(order: any): string[] {
  const guids = new Set<string>()
  const addGuid = (obj: any) => {
    if (!obj) return
    const candidates = typeof obj === 'string' ? [obj] : [obj.guid, obj.v2EmployeeGuid, obj.id]
    for (const c of candidates) {
      if (typeof c === 'string') {
        const clean = c.trim()
        if (clean && STRICT_TOAST_GUID_REGEX.test(clean)) guids.add(clean)
      }
    }
  }

  addGuid(order?.server)
  addGuid(order?.creator)

  if (Array.isArray(order?.checks)) {
    for (const check of order.checks) {
      addGuid(check?.server)
      if (Array.isArray(check?.payments)) {
        for (const p of check.payments) addGuid(p?.server)
      }
      if (Array.isArray(check?.appliedDiscounts)) {
        for (const d of check.appliedDiscounts) addGuid(d?.approver)
      }
      if (Array.isArray(check?.selections)) {
        for (const sel of check.selections) {
          if (Array.isArray(sel?.appliedDiscounts)) {
            for (const d of sel.appliedDiscounts) addGuid(d?.approver)
          }
        }
      }
    }
  }

  return Array.from(guids).slice(0, 20)
}

async function resolveEmployeeMapForOrder(
  order: any,
  tokenRef: { current: string },
  storeGuid: string
): Promise<Map<string, string>> {
  const guids = collectEmployeeGuidsFromOrder(order)
  const map = new Map<string, string>()
  if (guids.length === 0) return map

  // Consultar caché RAM primero
  const missing: string[] = []
  const now = Date.now()
  for (const g of guids) {
    const cached = employeeNameCache.get(g)
    if (cached && now - cached.at < EMPLOYEE_CACHE_TTL_MS) {
      map.set(g, cached.name)
    } else {
      missing.push(g)
    }
  }

  if (missing.length > 0) {
    // Una sola consulta por lote (<= 20 GUIDs) a toast_employees
    try {
      const orClauses = missing.flatMap((g) => [`toast_guid.eq.${g}`, `v2_toast_guid.eq.${g}`]).join(',')
      const { data: rows } = await supabaseAdmin
        .from('toast_employees')
        .select('toast_guid, v2_toast_guid, first_name, last_name, chosen_name')
        .or(orClauses)
        .limit(40)

      if (Array.isArray(rows)) {
        for (const emp of rows as any[]) {
          const fullName = resolveToastEmployeeDisplayName(emp)
          if (!fullName) continue
          if (emp.toast_guid) {
            const g1 = String(emp.toast_guid).trim()
            map.set(g1, fullName)
            setBoundedMap(employeeNameCache, g1, { at: now, name: fullName })
          }
          if (emp.v2_toast_guid) {
            const g2 = String(emp.v2_toast_guid).trim()
            map.set(g2, fullName)
            setBoundedMap(employeeNameCache, g2, { at: now, name: fullName })
          }
        }
      }
    } catch {
      // Continuar al fallback Labor API
    }

    // Respaldo individual acotado (máx 4 llamadas secuenciales) para GUIDs aún no resueltos
    const stillMissing = missing.filter((g) => !map.has(g)).slice(0, 4)
    for (const g of stillMissing) {
      const resolved = await resolveEmployeeName(g, tokenRef, storeGuid)
      if (resolved) map.set(g, resolved)
    }
  }

  return map
}

function isOrderFullyClosed(order: any): boolean {
  if (!order || !Array.isArray(order.checks) || order.checks.length === 0) return false
  return order.checks.every((c: any) => {
    const status = String(c?.paymentStatus || '').trim().toUpperCase()
    return c?.voided || c?.deleted || status === 'CLOSED' || status === 'PAID'
  })
}

export async function GET(request: Request) {
  const auth = await verifyStaffAuth(request, {
    allowedRoles: TOAST_ORDER_DETAIL_ALLOWED_ROLES,
    allowCron: false,
  })
  if (!auth.authorized) {
    return auth.response!
  }

  try {
    const { searchParams } = new URL(request.url)
    const orderGuid = (searchParams.get('guid') || '').trim()
    const explicitStoreId = (searchParams.get('storeId') || '').trim()

    if (!orderGuid) {
      return NextResponse.json({ error: 'Falta orderGuid' }, { status: 400, headers: NO_STORE_HEADERS })
    }
    if (!STRICT_TOAST_GUID_REGEX.test(orderGuid)) {
      return NextResponse.json({ error: 'Formato de orderGuid inválido' }, { status: 400, headers: NO_STORE_HEADERS })
    }
    if (explicitStoreId && !STRICT_STORE_ID_REGEX.test(explicitStoreId)) {
      return NextResponse.json({ error: 'Formato de storeId inválido' }, { status: 400, headers: NO_STORE_HEADERS })
    }

    let targetStore: TvfDirectoryStoreRow | null = null
    if (explicitStoreId) {
      const access = await resolveFoodCostAccess({
        supabase: supabaseAdmin,
        authUser: auth.user ?? null,
        rawStoreId: explicitStoreId,
        requireSingleStore: true,
        allowedRoles: TOAST_ORDER_DETAIL_ALLOWED_ROLES,
        resourceLabel: 'el Detalle de Orden Toast POS',
      })
      if (!access.ok || !access.resolvedStore) {
        return NextResponse.json(
          { error: !access.ok ? access.error : 'Sucursal no encontrada' },
          { status: !access.ok ? access.status : 404, headers: NO_STORE_HEADERS }
        )
      }
      targetStore = access.resolvedStore
    } else {
      const access = await resolveFoodCostAccess({
        supabase: supabaseAdmin,
        authUser: auth.user ?? null,
        allowedRoles: TOAST_ORDER_DETAIL_ALLOWED_ROLES,
        resourceLabel: 'el Detalle de Orden Toast POS',
      })
      if (!access.ok) {
        return NextResponse.json({ error: access.error }, { status: access.status, headers: NO_STORE_HEADERS })
      }
      if (access.accessScope === 'store' && access.scopedStores.length === 1) {
        targetStore = access.scopedStores[0]
      } else {
        const envStoreId = (process.env.TOAST_RESTAURANT_ID || '').trim()
        if (!envStoreId || !STRICT_STORE_ID_REGEX.test(envStoreId)) {
          return NextResponse.json({ error: 'Falta storeId' }, { status: 400, headers: NO_STORE_HEADERS })
        }
        const envCheck = resolveRequestedTvfStoreParam({
          rawStoreId: envStoreId,
          accessScope: access.accessScope,
          allowedStoreIds: access.allowedStoreIds,
          activeStores: access.activeStores,
        })
        if (!envCheck.ok || envCheck.resolvedRawStoreId === 'all') {
          return NextResponse.json(
            { error: !envCheck.ok ? envCheck.error : 'Falta storeId' },
            { status: !envCheck.ok ? envCheck.status : 400, headers: NO_STORE_HEADERS }
          )
        }
        targetStore = access.activeStores.find((s) => String(s.id) === envCheck.resolvedRawStoreId) ?? null
      }
    }

    if (!targetStore || !STRICT_TOAST_GUID_REGEX.test(targetStore.external_id)) {
      return NextResponse.json({ error: 'Sucursal sin identificador Toast válido' }, { status: 404, headers: NO_STORE_HEADERS })
    }
    const resolvedToastStoreGuid = targetStore.external_id
    const resolvedStoreName = formatStoreDisplayName(targetStore.name)

    const cacheKey = `${resolvedToastStoreGuid}:${orderGuid.toLowerCase()}`
    const cachedOrder = closedOrderCache.get(cacheKey)
    if (cachedOrder && cachedOrder.expiresAt > Date.now()) {
      return NextResponse.json(cachedOrder.payload, { headers: NO_STORE_HEADERS })
    }

    const existingFlight = closedOrderInFlight.get(cacheKey)
    if (existingFlight) {
      const flightRes = await existingFlight
      return NextResponse.json(flightRes.body, { status: flightRes.status, headers: NO_STORE_HEADERS })
    }

    const loader = (async (): Promise<{ status: number; body: any }> => {
      const initialToken = await getAuthToken()
      if (!initialToken) {
        return { status: 401, body: { error: 'No se pudo obtener el token de autenticación Toast' } }
      }
      const tokenRef = { current: initialToken }

      const orderUrl = `${TOAST_API_HOST}/orders/v2/orders/${encodeURIComponent(orderGuid)}`
      const [res, diningMap] = await Promise.all([
        fetchToastWithRetry(orderUrl, resolvedToastStoreGuid, tokenRef),
        getDiningOptionsMap(tokenRef, resolvedToastStoreGuid),
      ])

      if (!res.ok) {
        const rawErr = await res.text().catch(() => '')
        console.error(`[toast-order-detail] Toast HTTP ${res.status} (${orderGuid}):`, rawErr.slice(0, 300))
        return {
          status: res.status === 404 ? 404 : res.status >= 400 && res.status < 500 ? res.status : 502,
          body: { error: `No se pudo obtener la orden desde Toast POS (HTTP ${res.status})` },
        }
      }

      const data = await res.json()

      // Resolver dinámicamente el nombre del Dining Option
      if (data?.diningOption) {
        const optId = data.diningOption.guid || data.diningOption.id
        if (optId && diningMap[optId]) {
          data.diningOption.name = diningMap[optId]
        }
      }

      // Resolver cajero y todos los aprobadores de descuento con una sola lectura acotada
      const employeeMap = await resolveEmployeeMapForOrder(data, tokenRef, resolvedToastStoreGuid)
      const resolveEmp = createEmployeeNameResolver(employeeMap)

      const serverObj =
        data?.server ||
        data?.checks?.[0]?.server ||
        data?.checks?.[0]?.payments?.[0]?.server ||
        data?.creator
      const serverGuid =
        data?.server?.guid ||
        data?.server?.id ||
        (typeof data?.server === 'string' ? data.server : null) ||
        data?.checks?.[0]?.server?.guid ||
        data?.checks?.[0]?.server?.id ||
        data?.checks?.[0]?.payments?.[0]?.server?.guid ||
        data?.checks?.[0]?.payments?.[0]?.server?.id ||
        data?.creator?.guid ||
        data?.creator?.id ||
        null

      const rawResolvedServer = resolveEmp(serverObj, '')
      if (rawResolvedServer) {
        data.server = {
          ...(typeof data?.server === 'object' && data.server ? data.server : {}),
          guid: serverGuid || data?.server?.guid,
          name: rawResolvedServer,
        }
      }

      const discountAuditRaw = reconcileOrderDiscounts(data, {
        storeId: resolvedToastStoreGuid,
        storeName: resolvedStoreName,
        diningOptionsMap: diningMap,
        employeeMap,
        resolveEmployeeName: resolveEmp,
      })

      const payload = {
        order: data,
        discountAudit: stripInternalAuditFields(discountAuditRaw),
      }

      if (isOrderFullyClosed(data)) {
        setBoundedMap(closedOrderCache, cacheKey, {
          expiresAt: Date.now() + ORDER_CACHE_TTL_MS,
          payload,
        })
      }

      return { status: 200, body: payload }
    })()

    closedOrderInFlight.set(cacheKey, loader)
    try {
      const result = await loader
      return NextResponse.json(result.body, { status: result.status, headers: NO_STORE_HEADERS })
    } finally {
      if (closedOrderInFlight.get(cacheKey) === loader) {
        closedOrderInFlight.delete(cacheKey)
      }
    }
  } catch (error: any) {
    console.error('[toast-order-detail] Error:', error?.message || error)
    return NextResponse.json(
      { error: 'Error interno al consultar el detalle de orden Toast POS' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}
