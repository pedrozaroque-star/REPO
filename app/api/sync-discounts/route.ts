/**
 * @module api/sync-discounts
 * @description Sincronizador automatizado y manual de descuentos desde Toast POS API v2 hacia Supabase
 * (`sales_discounts_log`) usando el motor compartido `lib/discounts/toast-discount-engine.ts` y la RPC
 * atómica transaccional `replace_store_date_discounts`.
 *
 * @businessRules
 * - **Día laboral California (`America/Los_Angeles`)**: 6:00 AM a 5:59 AM del día siguiente. Calculado
 *   estrictamente vía `getCaliforniaBusinessDate()` (`lib/business-date.ts`).
 * - **Fuente Única de Verdad**: Reutiliza `reconcileOrderDiscounts()` + `buildDiscountRowsFromAudit()`
 *   para garantizar paridad al centavo entre `sales_discounts_log` y el modal `/api/toast-order-detail`.
 * - **Seguridad Fail-Closed y Alcance por Rol**:
 *   * `GET` (Vercel Cron): exige `CRON_SECRET` o rol `admin`/`supervisor`; soporta `?batch=1&batches=2`.
 *   * `POST` (Manual): `admin`/`supervisor` pueden sincronizar todas las sucursales o una tienda específica;
 *     `manager`/`gerente`/`general_manager` quedan acotados estrictamente a su propia sucursal vía `resolveFoodCostAccess`.
 *   * Fechas validadas (`YYYY-MM-DD`), sin fechas futuras y máximo 7 días consecutivos secuenciales.
 * - **Protección Anti-Pérdida de Datos**:
 *   * Rechaza respuestas HTTP 200 no-array y hits en `MAX_PAGES = 100` marcando `storeFetchComplete = false`
 *     (jamás borra datos previos ante una descarga parcial o malformada).
 *   * Reemplazo **atómico** en PostgreSQL vía `replace_store_date_discounts(store_id, business_date, rows)`
 *     (cero `DELETE` + `INSERT` fuera de transacción).
 * - **Directorio Dinámico**: Carga sucursales activas desde `public.stores` (`external_id`, `name`) ordenadas A–Z,
 *   con respaldo canónico `TOAST_STORES_SORTED` (`lib/toast-stores.ts`).
 * - **Resiliencia Toast Auth**: Reutiliza `getAuthToken()` (single-flight + claim `exp`), `invalidateAuthToken()`
 *   con 1 reintento automático tras `401`, `AbortSignal.timeout(25_000)`, tope `429 <= 4` y `TIME_BUDGET_MS = 240_000`.
 *
 * @dataFlow Vercel Cron (`43 15 * * *` batch 1/2 y `53 15 * * *` batch 2/2) o POST manual ->
 * Toast POS `/orders/v2/ordersBulk` -> `reconcileOrderDiscounts` -> `replace_store_date_discounts` RPC.
 *
 * @notes
 * - [2026-12-29] Fase 2 Auditoría de Descuentos: migrado al motor compartido en centavos, RPC atómica,
 *   `v2_toast_guid` en `toast_employees`, `getAuthToken()`, validación estricta de fechas y batching 2×.
 */

import { NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import {
  buildDiscountRowsFromAudit,
  createEmployeeNameResolver,
  reconcileOrderDiscounts,
  resolveToastEmployeeDisplayName,
  type NormalizedDiscountRow,
} from '@/lib/discounts/toast-discount-engine'
import { ALLOWED_FOOD_COST_ROLES, resolveFoodCostAccess } from '@/lib/inventory/tvf-access-scope'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import { supabaseAdmin } from '@/lib/supabase'
import { getAuthToken, invalidateAuthToken } from '@/lib/toast-api'
import { TOAST_STORES_SORTED } from '@/lib/toast-stores'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const TOAST_API_HOST = process.env.TOAST_API_HOST || 'https://ws-api.toasttab.com'
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, no-cache, must-revalidate' }

const MAX_PAGES = 100
const MAX_429_RETRIES = 4
const TOAST_FETCH_TIMEOUT_MS = 25_000
const TIME_BUDGET_MS = 240_000
const MAX_EMP_PAGES = 20
const MAX_MANUAL_SYNC_DAYS = 7
const STRICT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

const SYNC_MANUAL_ALLOWED_ROLES: readonly string[] = [...ALLOWED_FOOD_COST_ROLES, 'regional_manager']
const CRON_OR_ADMIN_ROLES: readonly string[] = ['admin', 'administrador', 'supervisor', 'regional_manager']

interface SyncStoreTarget {
  externalId: string
  name: string
}

interface FailedStoreItem {
  storeId: string
  storeName: string
  error: string
}

function parseYmdUtcMs(ymd: string): number | null {
  if (!STRICT_DATE_RE.test(ymd)) return null
  const [y, m, d] = ymd.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return null
  }
  return dt.getTime()
}

function buildDateList(startYmd: string, endYmd: string): string[] {
  const s = parseYmdUtcMs(startYmd)
  const e = parseYmdUtcMs(endYmd)
  if (s === null || e === null || e < s) return []
  const out: string[] = []
  for (let ms = s; ms <= e; ms += 86_400_000) {
    out.push(new Date(ms).toISOString().slice(0, 10))
  }
  return out
}

function shiftYmd(ymd: string, deltaDays: number): string {
  const ms = parseYmdUtcMs(ymd)
  if (ms === null) return ymd
  return new Date(ms + deltaDays * 86_400_000).toISOString().slice(0, 10)
}

async function loadActiveToastStores(): Promise<SyncStoreTarget[]> {
  try {
    const { data, error } = await supabaseAdmin
      .from('stores')
      .select('external_id, name, is_active')
      .eq('is_active', true)
      .order('name', { ascending: true })

    if (!error && Array.isArray(data) && data.length > 0) {
      const targets = data
        .filter((s: any) => Boolean(s?.external_id))
        .map((s: any) => ({
          externalId: String(s.external_id).trim(),
          name: formatStoreDisplayName(String(s.name || '')),
        }))
        .filter((s) => s.externalId && s.name)
      if (targets.length > 0) {
        return sortStoresAlphabetically(targets, (s) => s.name)
      }
    }
  } catch (err) {
    console.warn('[SYNC DISCOUNTS] Fallback a TOAST_STORES_SORTED:', err)
  }
  return TOAST_STORES_SORTED.map((s) => ({
    externalId: s.guid,
    name: formatStoreDisplayName(s.name),
  }))
}

async function loadEmployeeMap(): Promise<Map<string, string>> {
  const employeeMap = new Map<string, string>()
  let empPage = 0
  while (empPage < MAX_EMP_PAGES) {
    const { data, error } = await supabaseAdmin
      .from('toast_employees')
      .select('id, toast_guid, v2_toast_guid, first_name, last_name, chosen_name')
      .order('id', { ascending: true })
      .range(empPage * 1000, (empPage + 1) * 1000 - 1)

    if (error) {
      throw new Error(`Error consultando toast_employees: ${error.message}`)
    }
    if (!data || data.length === 0) break

    for (const emp of data as any[]) {
      const name = resolveToastEmployeeDisplayName(emp)
      if (!name) continue
      if (emp.toast_guid) employeeMap.set(String(emp.toast_guid).trim(), name)
      if (emp.v2_toast_guid) employeeMap.set(String(emp.v2_toast_guid).trim(), name)
    }

    if (data.length < 1000) break
    empPage++
  }
  return employeeMap
}

async function toastFetchWithAuthRetry(
  url: string,
  storeId: string,
  tokenRef: { current: string },
  deadlineMs: number
): Promise<Response> {
  let retries429 = 0
  let retried401 = false

  while (true) {
    if (Date.now() >= deadlineMs) {
      throw new Error('TIME_BUDGET_EXCEEDED')
    }

    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${tokenRef.current}`,
        'Toast-Restaurant-External-ID': storeId,
      },
      signal: AbortSignal.timeout(TOAST_FETCH_TIMEOUT_MS),
    })

    if (res.status === 401 && !retried401) {
      retried401 = true
      invalidateAuthToken(tokenRef.current)
      const fresh = await getAuthToken(true)
      if (!fresh) {
        throw new Error('No se pudo renovar el token Toast tras HTTP 401')
      }
      tokenRef.current = fresh
      continue
    }

    if (res.status === 429) {
      retries429++
      if (retries429 > MAX_429_RETRIES) {
        throw new Error(`Exceeded MAX_429_RETRIES (${MAX_429_RETRIES})`)
      }
      const backoffMs = Math.min(4000 * retries429, 15000)
      if (Date.now() + backoffMs >= deadlineMs) {
        throw new Error('TIME_BUDGET_EXCEEDED')
      }
      await new Promise((r) => setTimeout(r, backoffMs))
      continue
    }

    return res
  }
}

async function getDiningOptionsMap(
  tokenRef: { current: string },
  storeId: string,
  deadlineMs: number
): Promise<Record<string, string>> {
  try {
    const res = await toastFetchWithAuthRetry(
      `${TOAST_API_HOST}/config/v2/diningOptions`,
      storeId,
      tokenRef,
      deadlineMs
    )
    if (!res.ok) return {}
    const data = await res.json()
    const map: Record<string, string> = {}
    if (Array.isArray(data)) {
      for (const opt of data) {
        if (opt?.guid && opt?.name) map[opt.guid] = String(opt.name)
      }
    }
    return map
  } catch {
    return {}
  }
}

function selectBatchSlice<T>(items: T[], batch: number | null, batches: number | null): T[] {
  if (!batch || !batches || batches < 2 || batch < 1 || batch > batches) {
    return items
  }
  const chunkSize = Math.ceil(items.length / batches)
  const start = (batch - 1) * chunkSize
  return items.slice(start, start + chunkSize)
}

async function syncDiscountsForDates(params: {
  dates: string[]
  targets: SyncStoreTarget[]
}) {
  const startTime = Date.now()
  const deadlineMs = startTime + TIME_BUDGET_MS

  const initialToken = await getAuthToken()
  if (!initialToken) {
    throw new Error('Fallo al autenticar con Toast POS API')
  }
  const tokenRef = { current: initialToken }

  const employeeMap = await loadEmployeeMap()
  const resolveEmployeeName = createEmployeeNameResolver(employeeMap)

  let totalInserted = 0
  let storesSynced = 0
  let timedOut = false
  const storesFailed: FailedStoreItem[] = []
  const syncedDates: string[] = []

  for (const dateStr of params.dates) {
    const formattedDate = dateStr.replace(/-/g, '')
    let dateHadSuccess = false

    for (const target of params.targets) {
      if (Date.now() >= deadlineMs) {
        timedOut = true
        storesFailed.push({
          storeId: target.externalId,
          storeName: target.name,
          error: `TIME_BUDGET_EXCEEDED (${dateStr})`,
        })
        continue
      }

      const diningOptionsMap = await getDiningOptionsMap(tokenRef, target.externalId, deadlineMs)
      const storeDiscountsToInsert: NormalizedDiscountRow[] = []
      let page = 1
      let hasMore = true
      let storeFetchComplete = true
      let failureReason = ''

      while (hasMore && page <= MAX_PAGES) {
        if (Date.now() >= deadlineMs) {
          timedOut = true
          storeFetchComplete = false
          failureReason = `TIME_BUDGET_EXCEEDED (${dateStr} p.${page})`
          break
        }

        const url = new URL(`${TOAST_API_HOST}/orders/v2/ordersBulk`)
        url.searchParams.append('businessDate', formattedDate)
        url.searchParams.append('pageSize', '100')
        url.searchParams.append('page', String(page))

        let res: Response
        try {
          res = await toastFetchWithAuthRetry(url.toString(), target.externalId, tokenRef, deadlineMs)
        } catch (fetchErr: any) {
          const msg = fetchErr?.message || 'timeout/network'
          if (msg === 'TIME_BUDGET_EXCEEDED') timedOut = true
          storeFetchComplete = false
          failureReason = `Fetch error (${dateStr} p.${page}): ${msg}`
          console.error(`[SYNC DISCOUNTS] ${target.name}: ${failureReason}`)
          break
        }

        if (!res.ok) {
          storeFetchComplete = false
          failureReason = `Toast HTTP ${res.status} (${dateStr} p.${page})`
          console.error(`[SYNC DISCOUNTS] ${target.name}: ${failureReason}`)
          break
        }

        let orders: unknown
        try {
          orders = await res.json()
        } catch {
          storeFetchComplete = false
          failureReason = `Invalid JSON response (${dateStr} p.${page})`
          break
        }

        // FAIL-CLOSED: Un payload HTTP 200 no-array JAMÁS debe borrar descuentos existentes del día
        if (!Array.isArray(orders)) {
          storeFetchComplete = false
          failureReason = `Non-array ordersBulk payload (${dateStr} p.${page})`
          console.error(`[SYNC DISCOUNTS] ${target.name}: ${failureReason}`)
          break
        }

        if (orders.length === 0) {
          hasMore = false
          break
        }

        for (const order of orders as any[]) {
          if (!order || order.voided || order.deleted || order.createdInTestMode) continue

          const audit = reconcileOrderDiscounts(order, {
            storeId: target.externalId,
            storeName: target.name,
            businessDate: dateStr,
            diningOptionsMap,
            employeeMap,
            resolveEmployeeName,
          })

          const rows = buildDiscountRowsFromAudit(audit, {
            orderId: String(order.guid || order.id || 'N/A'),
            openedDate: order.openedDate || null,
            businessDate: dateStr,
            storeId: target.externalId,
            storeName: target.name,
          })
          if (rows.length > 0) {
            storeDiscountsToInsert.push(...rows)
          }
        }

        if (orders.length < 100) {
          hasMore = false
        } else if (page >= MAX_PAGES) {
          // FAIL-CLOSED: Evitar truncar y borrar silenciosamente descuentos más allá de la página 100
          storeFetchComplete = false
          failureReason = `Reached MAX_PAGES (${MAX_PAGES}) on ${dateStr}; refusing partial replace`
          console.warn(`[SYNC DISCOUNTS] ${target.name}: ${failureReason}`)
          break
        } else {
          page++
        }
      }

      if (!storeFetchComplete) {
        storesFailed.push({
          storeId: target.externalId,
          storeName: target.name,
          error: failureReason || 'Incomplete fetch',
        })
        continue
      }

      if (Date.now() >= deadlineMs) {
        timedOut = true
        storesFailed.push({
          storeId: target.externalId,
          storeName: target.name,
          error: `TIME_BUDGET_EXCEEDED before atomic replace (${dateStr})`,
        })
        continue
      }

      // Reemplazo ATÓMICO en una sola transacción Postgres (DELETE + INSERT)
      const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc('replace_store_date_discounts', {
        p_store_id: target.externalId,
        p_business_date: dateStr,
        p_rows: storeDiscountsToInsert,
      })

      if (rpcErr) {
        console.error(`[SYNC DISCOUNTS] ${target.name} (${dateStr}): RPC replace error:`, rpcErr.message)
        storesFailed.push({
          storeId: target.externalId,
          storeName: target.name,
          error: `DB atomic replace error (${dateStr}): ${rpcErr.message}`,
        })
        continue
      }

      const inserted = Number((rpcResult as any)?.inserted ?? storeDiscountsToInsert.length)
      totalInserted += inserted
      storesSynced++
      dateHadSuccess = true
    }

    if (dateHadSuccess) {
      syncedDates.push(dateStr)
    }
  }

  return {
    syncedDates,
    totalInserted,
    storesSynced,
    storesFailed,
    partial: timedOut || storesFailed.length > 0,
    durationMs: Date.now() - startTime,
  }
}

// ═══════════════════════════════════════════════════════════════════
// GET — Vercel Cron Handler
// Schedule in vercel.json:
//   - "43 15 * * *" -> /api/sync-discounts?batch=1&batches=2
//   - "53 15 * * *" -> /api/sync-discounts?batch=2&batches=2
//   (7:43 AM / 7:53 AM PST | 8:43 AM / 8:53 AM PDT — fuera de colisiones pesadas)
// ═══════════════════════════════════════════════════════════════════
export async function GET(request: Request) {
  try {
    const auth = await verifyStaffAuth(request, {
      allowedRoles: [...CRON_OR_ADMIN_ROLES],
      allowCron: true,
    })
    if (!auth.authorized) {
      return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401, headers: NO_STORE_HEADERS })
    }

    const { searchParams } = new URL(request.url)
    const batchRaw = Number(searchParams.get('batch'))
    const batchesRaw = Number(searchParams.get('batches'))
    const batch = Number.isInteger(batchRaw) && batchRaw >= 1 ? batchRaw : null
    const batches = Number.isInteger(batchesRaw) && batchesRaw >= 2 ? batchesRaw : null

    const todayLa = getCaliforniaBusinessDate()
    const yesterdayLa = shiftYmd(todayLa, -1)

    const allTargets = await loadActiveToastStores()
    const targets = selectBatchSlice(allTargets, batch, batches)

    console.log(
      `🕐 [CRON DISCOUNTS] Auto-sync ${yesterdayLa} | batch=${batch ?? 'all'}/${batches ?? 1} | tiendas=${targets.length}`
    )

    const result = await syncDiscountsForDates({ dates: [yesterdayLa], targets })
    const ok = result.storesFailed.length === 0 || result.storesSynced > 0

    console.log(
      `✅ [CRON DISCOUNTS] ${yesterdayLa}: inserted=${result.totalInserted}, synced=${result.storesSynced}, failed=${result.storesFailed.length}`
    )

    return NextResponse.json(
      { ok, success: ok, source: 'cron', date: yesterdayLa, ...result },
      { status: ok ? 200 : 500, headers: NO_STORE_HEADERS }
    )
  } catch (e: any) {
    console.error('💥 [CRON DISCOUNTS] Error:', e)
    return NextResponse.json(
      { ok: false, success: false, error: e?.message || 'Error en sincronización automática' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}

// ═══════════════════════════════════════════════════════════════════
// POST — Manual trigger ({ date?, startDate?, endDate?, storeId? })
// Managers are strictly scoped to their assigned store(s).
// ═══════════════════════════════════════════════════════════════════
export async function POST(request: Request) {
  try {
    const auth = await verifyStaffAuth(request, {
      allowedRoles: [...SYNC_MANUAL_ALLOWED_ROLES],
      allowCron: true,
    })
    if (!auth.authorized) {
      return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401, headers: NO_STORE_HEADERS })
    }

    let body: any = {}
    try {
      body = await request.json()
    } catch {
      return NextResponse.json(
        { ok: false, success: false, error: 'JSON inválido en la solicitud.' },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    const rawSingleDate = typeof body?.date === 'string' ? body.date.trim() : ''
    const startDate = (typeof body?.startDate === 'string' ? body.startDate.trim() : '') || rawSingleDate
    const endDate = (typeof body?.endDate === 'string' ? body.endDate.trim() : '') || startDate
    const rawStoreId = typeof body?.storeId === 'string' ? body.storeId.trim() : 'all'

    if (!startDate || !endDate) {
      return NextResponse.json(
        { ok: false, success: false, error: 'Debes indicar date o startDate/endDate en formato YYYY-MM-DD.' },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    const dates = buildDateList(startDate, endDate)
    if (dates.length === 0) {
      return NextResponse.json(
        { ok: false, success: false, error: 'Rango de fechas inválido (usa YYYY-MM-DD y startDate <= endDate).' },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    if (dates.length > MAX_MANUAL_SYNC_DAYS) {
      return NextResponse.json(
        {
          ok: false,
          success: false,
          error: `La sincronización manual permite máximo ${MAX_MANUAL_SYNC_DAYS} días por ejecución (solicitados: ${dates.length}).`,
        },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    const todayLa = getCaliforniaBusinessDate()
    if (endDate > todayLa) {
      return NextResponse.json(
        { ok: false, success: false, error: `No se pueden sincronizar fechas futuras (hoy laboral PT: ${todayLa}).` },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    // RBAC y alcance estricto por tienda/zona
    const access = await resolveFoodCostAccess({
      supabase: supabaseAdmin,
      authUser: auth.user ?? null,
      rawStoreId: rawStoreId || 'all',
      allowedRoles: SYNC_MANUAL_ALLOWED_ROLES,
      resourceLabel: 'la sincronización de descuentos',
    })
    if (!access.ok) {
      return NextResponse.json(
        { ok: false, success: false, error: access.error },
        { status: access.status, headers: NO_STORE_HEADERS }
      )
    }

    const scopedTargets: SyncStoreTarget[] = access.resolvedStore
      ? [{ externalId: access.resolvedStore.external_id, name: formatStoreDisplayName(access.resolvedStore.name) }]
      : sortStoresAlphabetically(
          access.scopedStores.map((s) => ({
            externalId: s.external_id,
            name: formatStoreDisplayName(s.name),
          })),
          (s) => s.name
        )

    if (scopedTargets.length === 0) {
      return NextResponse.json(
        { ok: false, success: false, error: 'No hay sucursales autorizadas disponibles para sincronizar.' },
        { status: 403, headers: NO_STORE_HEADERS }
      )
    }

    const result = await syncDiscountsForDates({ dates, targets: scopedTargets })
    const ok = result.storesFailed.length === 0 || result.storesSynced > 0

    return NextResponse.json(
      { ok, success: ok, source: 'manual', ...result },
      { status: ok ? 200 : 500, headers: NO_STORE_HEADERS }
    )
  } catch (e: any) {
    console.error('💥 [POST SYNC DISCOUNTS] Error:', e)
    return NextResponse.json(
      { ok: false, success: false, error: e?.message || 'Error sincronizando descuentos' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}
