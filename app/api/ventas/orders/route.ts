/**
 * @module api/ventas/orders
 * @description Endpoint autenticado que devuelve la lista ligera de **Órdenes del Día** de Toast POS
 *   para **una sola sucursal** y **un solo día laboral** (`America/Los_Angeles`, 06:00 AM–05:59 AM),
 *   con `diningOption` traducido dinámicamente y `total` alineado con `ReceiptDetailModal`.
 *
 * @businessRules
 * - **Aislamiento estricto por sucursal (`lib/ventas-store-scope.ts`)**:
 *   * `manager`, `gerente`, `general_manager`, `asistente`, `assistant` quedan bloqueados a su sucursal (`403` si solicitan otra tienda; `'all'`/vacío se ajusta a su sucursal).
 *   * `admin`, `administrador`, `supervisor` deben indicar una sola sucursal (rechaza `'all'` o listas separadas por coma con `400` para evitar *fan-out* de 15 tiendas contra Toast).
 * - **Protocolo Toast API**: nunca hardcodea GUIDs de `diningOptions`; SIEMPRE llama `getDiningOptionsMap(token, storeGuid)`.
 * - **Protección de servidores (`server-db-protection.md`)**:
 *   * `dynamic = 'force-dynamic'`, `maxDuration = 30`.
 *   * Caché RAM acotada (`MAX_CACHE_KEYS = 40`): `30s` para el día laboral en curso, `5 min` para días cerrados.
 *   * *Single-flight* (`inFlightRequests`) por `${storeGuid}|${date}` para evitar estampidas ante clics o recargas simultáneas.
 *   * `AbortSignal.timeout(15_000)` por llamada externa, `1` reintento en `401` (`invalidateAuthToken` + `getAuthToken(true)`), tope `429 <= 2`, máx `10` páginas (`1,000` órdenes) y presupuesto interno de tiempo (`22s`).
 *   * Proyección escalar `fields` sin `selections`/`modifiers` para mantener respuestas ligeras en memoria.
 *
 * @dataFlow
 * - `components/sales/DailyOrdersList.tsx` -> `GET /api/ventas/orders?storeId=...&date=YYYY-MM-DD`
 *   -> `verifyStaffAuth` + `resolveVentasStoreScope` -> Toast `/config/v2/diningOptions` + `/orders/v2/ordersBulk`
 *   -> `extractDailyOrdersFromToast()` -> JSON ordenado por `openedAt` DESC (más recientes arriba).
 * - Al hacer clic en una orden, el cliente consulta `GET /api/toast-order-detail?guid=...&storeId=...`
 *   y abre el modal oficial `ReceiptDetailModal`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { resolveCachedStore, verifyStaffAuth } from '@/lib/auth-server'
import {
  getBusinessDateLA,
  isValidIsoDate,
} from '@/lib/inventory/food-cost-sales-resolver'
import { formatStoreDisplayName } from '@/lib/store-display'
import { supabaseAdmin } from '@/lib/supabase'
import {
  getAuthToken,
  getDiningOptionsMap,
  invalidateAuthToken,
} from '@/lib/toast-api'
import {
  extractDailyOrdersFromToast,
  type ToastRawBulkOrder,
  type VentasDailyOrderItem,
} from '@/lib/ventas-orders-utils'
import { resolveVentasStoreScope } from '@/lib/ventas-store-scope'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const TOAST_API_HOST = process.env.TOAST_API_HOST || 'https://ws-api.toasttab.com'
const STRICT_TOAST_GUID_REGEX = /^[a-f0-9-]{8,64}$/i
const TOAST_FETCH_TIMEOUT_MS = 15_000
const SOFT_TIME_BUDGET_MS = 22_000
const MAX_PAGES = 10
const PAGE_SIZE = 100
const MAX_429_RETRIES = 2
const MAX_CACHE_KEYS = 40
const DINING_CACHE_TTL_MS = 60 * 60 * 1000 // 60 min
const TODAY_CACHE_TTL_MS = 30 * 1000 // 30s
const PAST_CACHE_TTL_MS = 5 * 60 * 1000 // 5 min
const FUTURE_CACHE_TTL_MS = 15 * 1000 // 15s
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, no-cache, must-revalidate' }

const VENTAS_ORDERS_ALLOWED_ROLES = [
  'admin',
  'administrador',
  'supervisor',
  'manager',
  'gerente',
  'general_manager',
  'asistente',
  'assistant',
]

const ORDERS_BULK_FIELDS = [
  'guid',
  'displayNumber',
  'openedDate',
  'createdDate',
  'voided',
  'deleted',
  'diningOption',
  'checks.guid',
  'checks.displayNumber',
  'checks.voided',
  'checks.deleted',
  'checks.amount',
  'checks.taxAmount',
  'checks.totalAmount',
  'checks.diningOption',
  'checks.payments.tipAmount',
  'checks.payments.refundStatus',
  'checks.payments.refund',
].join(',')

interface OrdersCachePayload {
  storeId: string
  storeName: string | null
  date: string
  count: number
  totalAmount: number
  truncated: boolean
  diningOptions: string[]
  orders: VentasDailyOrderItem[]
  fetchedAt: string
}

const ordersCache = new Map<string, { expiresAt: number; payload: OrdersCachePayload }>()
const diningOptionsCache = new Map<string, { expiresAt: number; map: Record<string, string> }>()
const inFlightRequests = new Map<string, Promise<{ status: number; body: OrdersCachePayload | { error: string } }>>()

function setBoundedMap<T>(map: Map<string, T>, key: string, value: T, maxKeys = MAX_CACHE_KEYS): void {
  if (!map.has(key) && map.size >= maxKeys) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

function normalizeStoreMatch(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/^#\d+\s+/, '')
    .replace(/^tacos\s+(?:el\s+)?gavilan\s+/, '')
}

async function resolveGlobalSingleStore(
  rawStoreId: string
): Promise<{ guid: string; name: string | null } | null> {
  const cached = await resolveCachedStore(rawStoreId, supabaseAdmin)
  if (cached?.external_id && STRICT_TOAST_GUID_REGEX.test(cached.external_id)) {
    const { data: nameRow } = await supabaseAdmin
      .from('stores')
      .select('name')
      .eq('id', cached.id)
      .maybeSingle()
    return {
      guid: String(cached.external_id).trim(),
      name: nameRow?.name ? formatStoreDisplayName(String(nameRow.name)) : null,
    }
  }

  // Fallback for exact/display store names (table holds ~15 active rows)
  const target = normalizeStoreMatch(rawStoreId)
  if (!target) return null
  const { data: rows } = await supabaseAdmin
    .from('stores')
    .select('id, name, code, external_id')
    .limit(40)

  if (!Array.isArray(rows)) return null
  for (const r of rows as Array<{ id: number; name?: string | null; code?: string | null; external_id?: string | null }>) {
    if (!r.external_id || !STRICT_TOAST_GUID_REGEX.test(r.external_id)) continue
    const display = r.name ? formatStoreDisplayName(String(r.name)) : ''
    if (
      normalizeStoreMatch(String(r.name || '')) === target ||
      normalizeStoreMatch(display) === target ||
      normalizeStoreMatch(String(r.code || '')) === target ||
      String(r.external_id).trim().toLowerCase() === rawStoreId.trim().toLowerCase()
    ) {
      return {
        guid: String(r.external_id).trim(),
        name: display || null,
      }
    }
  }
  return null
}

async function getCachedDiningOptions(
  tokenRef: { current: string },
  storeGuid: string
): Promise<Record<string, string>> {
  const now = Date.now()
  const cached = diningOptionsCache.get(storeGuid)
  if (cached && cached.expiresAt > now) {
    return cached.map
  }
  const map = await getDiningOptionsMap(tokenRef.current, storeGuid)
  if (Object.keys(map).length > 0) {
    setBoundedMap(diningOptionsCache, storeGuid, { expiresAt: now + DINING_CACHE_TTL_MS, map })
    return map
  }
  return cached?.map || {}
}

async function fetchToastBulkWithRetry(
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
      await new Promise((resolve) => setTimeout(resolve, 1200 * retries429))
      continue
    }

    return res
  }
}

export async function GET(request: NextRequest) {
  const auth = await verifyStaffAuth(request, {
    allowedRoles: VENTAS_ORDERS_ALLOWED_ROLES,
    allowCron: false,
  })
  if (!auth.authorized) {
    return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401, headers: NO_STORE_HEADERS })
  }

  try {
    const { searchParams } = request.nextUrl
    const dateParam = (searchParams.get('date') || '').trim()
    const rawStoreId = (searchParams.get('storeId') || '').trim()
    const skipCache = searchParams.get('skipCache') === '1' || searchParams.get('skipCache') === 'true'

    if (!isValidIsoDate(dateParam)) {
      return NextResponse.json(
        { error: 'Fecha inválida (esperado YYYY-MM-DD).' },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    // Run store scoping FIRST so managers attempting multi-store injection ("14,4") get 403
    const scope = await resolveVentasStoreScope(auth.user, rawStoreId, supabaseAdmin)
    if (!scope.ok) {
      return NextResponse.json(
        { error: scope.error },
        { status: scope.status, headers: NO_STORE_HEADERS }
      )
    }

    let storeGuid = ''
    let storeName: string | null = null

    if (scope.isGlobal) {
      if (!rawStoreId || rawStoreId.toLowerCase() === 'all' || rawStoreId.includes(',')) {
        return NextResponse.json(
          { error: 'Selecciona una sola sucursal para consultar las órdenes del día.' },
          { status: 400, headers: NO_STORE_HEADERS }
        )
      }
      const resolved = await resolveGlobalSingleStore(rawStoreId)
      if (!resolved) {
        return NextResponse.json(
          { error: 'Sucursal no encontrada o sin identificador Toast válido.' },
          { status: 404, headers: NO_STORE_HEADERS }
        )
      }
      storeGuid = resolved.guid
      storeName = resolved.name
    } else {
      storeGuid = String(scope.storeExternalId || scope.effectiveStoreIds || '').trim()
      if (!STRICT_TOAST_GUID_REGEX.test(storeGuid)) {
        return NextResponse.json(
          { error: 'Tu sucursal no tiene identificador Toast válido.' },
          { status: 403, headers: NO_STORE_HEADERS }
        )
      }
      if (scope.storeNumericId) {
        const { data: nameRow } = await supabaseAdmin
          .from('stores')
          .select('name')
          .eq('id', scope.storeNumericId)
          .maybeSingle()
        storeName = nameRow?.name ? formatStoreDisplayName(String(nameRow.name)) : null
      }
    }

    const todayLA = getBusinessDateLA()
    const cacheTtlMs =
      dateParam === todayLA
        ? TODAY_CACHE_TTL_MS
        : dateParam < todayLA
          ? PAST_CACHE_TTL_MS
          : FUTURE_CACHE_TTL_MS
    const maxAgeSec = Math.floor(cacheTtlMs / 1000)
    const cacheKey = `${storeGuid.toLowerCase()}|${dateParam}`

    if (skipCache) {
      ordersCache.delete(cacheKey)
    } else {
      const cached = ordersCache.get(cacheKey)
      if (cached && cached.expiresAt > Date.now()) {
        return NextResponse.json(
          { ...cached.payload, cached: true },
          {
            headers: {
              'Cache-Control': cached.payload.truncated
                ? 'no-store'
                : `private, max-age=${maxAgeSec}`,
            },
          }
        )
      }
    }

    const existingFlight = inFlightRequests.get(cacheKey)
    if (existingFlight) {
      const flightRes = await existingFlight
      if (flightRes.status !== 200) {
        return NextResponse.json(flightRes.body, { status: flightRes.status, headers: NO_STORE_HEADERS })
      }
      return NextResponse.json(
        { ...(flightRes.body as OrdersCachePayload), cached: true },
        {
          headers: {
            'Cache-Control': (flightRes.body as OrdersCachePayload).truncated
              ? 'no-store'
              : `private, max-age=${maxAgeSec}`,
          },
        }
      )
    }

    const loader = (async (): Promise<{ status: number; body: OrdersCachePayload | { error: string } }> => {
      const initialToken = await getAuthToken()
      if (!initialToken) {
        return { status: 502, body: { error: 'No se pudo autenticar con Toast POS.' } }
      }
      const tokenRef = { current: initialToken }
      let diningOptionsMap = await getCachedDiningOptions(tokenRef, storeGuid)

      const formattedDate = dateParam.replaceAll('-', '')
      const rawOrders: ToastRawBulkOrder[] = []
      const startedAt = Date.now()
      let truncated = false

      for (let page = 1; page <= MAX_PAGES; page++) {
        if (Date.now() - startedAt > SOFT_TIME_BUDGET_MS) {
          truncated = true
          break
        }

        const url = new URL(`${TOAST_API_HOST}/orders/v2/ordersBulk`)
        url.searchParams.set('businessDate', formattedDate)
        url.searchParams.set('pageSize', String(PAGE_SIZE))
        url.searchParams.set('page', String(page))
        url.searchParams.set('fields', ORDERS_BULK_FIELDS)

        const tokenBefore = tokenRef.current
        const res = await fetchToastBulkWithRetry(url.toString(), storeGuid, tokenRef)
        // If 401 forced a token refresh and dining map was empty, retry dining options lookup once
        if (tokenRef.current !== tokenBefore && Object.keys(diningOptionsMap).length === 0) {
          diningOptionsMap = await getCachedDiningOptions(tokenRef, storeGuid)
        }

        if (!res.ok) {
          console.error(`[ventas/orders] Toast HTTP ${res.status} for ${storeGuid} ${dateParam} p${page}`)
          return {
            status: res.status === 429 ? 429 : 502,
            body: {
              error:
                res.status === 429
                  ? 'Toast POS limitó temporalmente las consultas. Intenta en unos segundos.'
                  : 'No se pudieron consultar las órdenes de Toast POS en este momento.',
            },
          }
        }

        const data = await res.json()
        if (!Array.isArray(data)) {
          console.error(`[ventas/orders] Non-array payload from Toast for ${storeGuid} ${dateParam} p${page}`)
          return {
            status: 502,
            body: { error: 'Respuesta inesperada de Toast POS al consultar órdenes.' },
          }
        }

        if (data.length === 0) {
          break
        }

        rawOrders.push(...(data as ToastRawBulkOrder[]))

        if (data.length < PAGE_SIZE) {
          break
        }
        if (page === MAX_PAGES) {
          truncated = true
        }
      }

      const orders = extractDailyOrdersFromToast(rawOrders, diningOptionsMap)
      const totalCents = orders.reduce((acc, o) => acc + Math.round(o.total * 100), 0)
      const distinctDiningOptions = Array.from(
        new Set(orders.map((o) => o.diningOption).filter(Boolean))
      ).sort((a, b) => a.localeCompare(b, 'en-US', { sensitivity: 'base' }))

      const payload: OrdersCachePayload = {
        storeId: storeGuid,
        storeName,
        date: dateParam,
        count: orders.length,
        totalAmount: Number((totalCents / 100).toFixed(2)),
        truncated,
        diningOptions: distinctDiningOptions,
        orders,
        fetchedAt: new Date().toISOString(),
      }

      if (!truncated) {
        setBoundedMap(ordersCache, cacheKey, { expiresAt: Date.now() + cacheTtlMs, payload })
      }
      return { status: 200, body: payload }
    })()

    inFlightRequests.set(cacheKey, loader)
    let result: { status: number; body: OrdersCachePayload | { error: string } }
    try {
      result = await loader
    } finally {
      inFlightRequests.delete(cacheKey)
    }

    if (result.status !== 200) {
      return NextResponse.json(result.body, { status: result.status, headers: NO_STORE_HEADERS })
    }

    return NextResponse.json(
      { ...(result.body as OrdersCachePayload), cached: false },
      {
        headers: {
          'Cache-Control': (result.body as OrdersCachePayload).truncated
            ? 'no-store'
            : `private, max-age=${maxAgeSec}`,
        },
      }
    )
  } catch (err: any) {
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError'
    console.error('[ventas/orders] Error:', err?.message || err)
    return NextResponse.json(
      {
        error: isTimeout
          ? 'La consulta a Toast POS tardó demasiado. Intenta nuevamente.'
          : 'Error interno al consultar las órdenes del día.',
      },
      { status: isTimeout ? 504 : 500, headers: NO_STORE_HEADERS }
    )
  }
}
