/**
 * @module app/api/food-cost/teorico-vs-fisico
 * @description Endpoint API protegido del Tablero y Reporte Ejecutivo
 *   "Platillos Vendidos & Consumo Teórico (POS) vs. Consumo Físico Real (Sobrantes + Bodega)"
 *   de Tacos Gavilan.
 *
 * @businessRules
 *   - Protegido mediante `verifyStaffAuth` (`ALLOWED_TVF_ROLES = ['admin', 'administrador', 'accounting', 'contador', 'supervisor', 'manager', 'gerente']`).
 *   - Control estricto de alcance por sucursal vía `lib/inventory/tvf-access-scope.ts`:
 *     * `admin` / `accounting` / `cron`: alcance `'chain'` (las 15 sucursales activas).
 *     * `supervisor`: alcance `'zone'` estrictamente acotado a sus sucursales asignadas (`stores.supervisor_id = user.id` ∪ `users.store_scope`);
 *       `storeId=all` consolida únicamente sus sucursales y cualquier tienda ajena retorna `HTTP 403`.
 *     * `manager`: alcance `'store'` estrictamente acotado a su sucursal (`users.store_id` ∪ `users.store_scope`);
 *       `storeId=all` redirige a su sucursal y cualquier tienda ajena retorna `HTTP 403`.
 *     * `asistente`, `basecamp`, `planificador` o cuentas inactivas reciben `HTTP 403`.
 *   - Aplica deduplicación `single-flight`, caché en memoria aislada por `cacheScopeKey`, semáforo global de concurrencia
 *     (`MAX_CONCURRENT_COMPUTES = 2`) y rango máximo (`35` días multi-tienda / `65` días tienda individual).
 *
 * @dataFlow
 *   `GET /api/food-cost/teorico-vs-fisico?storeId=all&startDate=YYYY-MM-DD&endDate=YYYY-MM-DD`
 *   -> `loadTvfUserAccessFromDb()` -> `computeExecutiveTheoreticalVsPhysicalReport({ allowedStoreIds })` -> JSON.
 *
 * @notes
 *   - [2026-12-01] Aislamiento estricto por zona para Supervisores y por tienda para Gerentes (`lib/inventory/tvf-access-scope.ts`),
 *     remoción de `asistente` de `ALLOWED_TVF_ROLES` y aislamiento de `cacheKey` por `cacheScopeKey` para impedir fugas entre usuarios.
 *   - [2026-11-30] Ventana por defecto ajustada a 1 día laboral cerrado (omitiendo sábado aislado cuando hoy es domingo)
 *     para agilidad operativa y menor carga de consulta por petición.
 *   - [2026-12-05] Soporte explícito de `forceRefresh=1` / `force_refresh=true` (bypassa caché RAM y devuelve `no-store`),
 *     prohibición de cachear reportes degradados (`meta.warnings.length > 0`), rechazo HTTP 400 para fechas futuras
 *     (`startDate > todayLA` o `endDate > todayLA`) e inclusión de `todayLA` en `cacheKey`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import {
  addDaysIso,
  diffCalendarDays,
  getBusinessDateLA,
  isValidIsoDate,
} from '@/lib/inventory/food-cost-sales-resolver'
import {
  computeExecutiveTheoreticalVsPhysicalReport,
  type ExecutiveTheoreticalVsPhysicalReport,
} from '@/lib/inventory/executive-theoretical-vs-physical'
import {
  ALLOWED_TVF_ROLES,
  loadTvfUserAccessFromDb,
  resolveRequestedTvfStoreParam,
} from '@/lib/inventory/tvf-access-scope'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

const inFlightRequests = new Map<string, Promise<ExecutiveTheoreticalVsPhysicalReport>>()
const responseWindowCache = new Map<string, { expiresAt: number; data: ExecutiveTheoreticalVsPhysicalReport }>()
const CLOSED_CACHE_TTL_MS = 3 * 60 * 1000
const OPEN_CACHE_TTL_MS = 15 * 1000
const MAX_CACHE_ENTRIES = 24

// Semáforo global para proteger Supabase `ci_small` (2 GB RAM) ante ráfagas de rangos distintos en paralelo
const MAX_CONCURRENT_COMPUTES = 2
const MAX_QUEUED_COMPUTES = 8
let activeComputes = 0
const waitQueue: Array<() => void> = []

async function withComputeSemaphore<T>(fn: () => Promise<T>): Promise<T> {
  if (activeComputes >= MAX_CONCURRENT_COMPUTES) {
    if (waitQueue.length >= MAX_QUEUED_COMPUTES) {
      throw new Error('Server busy processing heavy Food Cost reports. Please retry in a few seconds.')
    }
    await new Promise<void>((resolve) => waitQueue.push(resolve))
  }
  activeComputes++
  try {
    return await fn()
  } finally {
    activeComputes--
    const next = waitQueue.shift()
    if (next) next()
  }
}

function setBoundedCache(key: string, data: ExecutiveTheoreticalVsPhysicalReport, ttlMs: number) {
  if (responseWindowCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = responseWindowCache.keys().next().value
    if (oldestKey !== undefined) responseWindowCache.delete(oldestKey)
  }
  responseWindowCache.set(key, { expiresAt: Date.now() + ttlMs, data })
}

export async function GET(request: NextRequest) {
  try {
    const auth = await verifyStaffAuth(request, { allowedRoles: [...ALLOWED_TVF_ROLES], allowCron: true })
    if (!auth.authorized) {
      return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
    }

    const sp = request.nextUrl.searchParams
    const todayLA = getBusinessDateLA()
    const rawYesterday = addDaysIso(todayLA, -1)
    const isYesterdaySaturday = new Date(`${rawYesterday}T12:00:00Z`).getUTCDay() === 6
    const defaultEnd = isYesterdaySaturday ? addDaysIso(rawYesterday, -1) : rawYesterday
    const defaultStart = defaultEnd

    const supabase = await getSupabaseAdminClient()
    const { access, activeStores } = await loadTvfUserAccessFromDb(supabase, auth.user ?? null)
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status })
    }

    const requestedStoreParam = (sp.get('storeId') || sp.get('store') || 'all').trim()
    const storeCheck = resolveRequestedTvfStoreParam({
      rawStoreId: requestedStoreParam,
      accessScope: access.accessScope,
      allowedStoreIds: access.allowedStoreIds,
      activeStores,
    })
    if (!storeCheck.ok) {
      return NextResponse.json({ error: storeCheck.error }, { status: storeCheck.status })
    }
    const rawStoreId = storeCheck.resolvedRawStoreId

    const startDate = (sp.get('startDate') || defaultStart).trim()
    const endDate = (sp.get('endDate') || defaultEnd).trim()
    const reconcileQb = sp.get('reconcileQb') !== '0'
    const forceRefresh =
      sp.get('forceRefresh') === '1' ||
      sp.get('forceRefresh') === 'true' ||
      sp.get('force_refresh') === '1' ||
      sp.get('force_refresh') === 'true'

    if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate) || startDate > endDate) {
      return NextResponse.json({ error: 'Invalid date range (YYYY-MM-DD)' }, { status: 400 })
    }

    if (startDate > todayLA || endDate > todayLA) {
      return NextResponse.json(
        { error: `No se pueden consultar fechas futuras posteriores al día laboral actual (${todayLA}).` },
        { status: 400 }
      )
    }

    const spanDays = diffCalendarDays(startDate, endDate) + 1
    const maxDays = rawStoreId.toLowerCase() === 'all' ? 35 : 65
    if (spanDays > maxDays) {
      return NextResponse.json(
        { error: `El rango máximo permitido es de ${maxDays} días (${spanDays} solicitados).` },
        { status: 400 }
      )
    }

    // Para `chain` (admin) y `zone` (supervisor) se incluye comparativa dentro de SU alcance autorizado;
    // para `store` (manager de 1 tienda) se omite benchmark externo para máxima velocidad y aislamiento.
    const includeChainBenchmark = access.accessScope !== 'store'
    const cacheKey = `${todayLA}|${access.cacheScopeKey}|${rawStoreId.toLowerCase()}|${startDate}|${endDate}|${includeChainBenchmark ? 'bench' : 'local'}|qb${reconcileQb ? '1' : '0'}`
    const isClosedWindow = endDate < todayLA

    if (!forceRefresh) {
      const hit = responseWindowCache.get(cacheKey)
      if (hit && hit.expiresAt > Date.now()) {
        return NextResponse.json(hit.data, {
          headers: {
            'Cache-Control': isClosedWindow ? 'private, max-age=180' : 'no-store, no-cache, must-revalidate',
          },
        })
      }
    }

    let report: ExecutiveTheoreticalVsPhysicalReport
    if (forceRefresh) {
      report = await withComputeSemaphore(() =>
        computeExecutiveTheoreticalVsPhysicalReport({
          rawStoreId,
          startDate,
          endDate,
          reconcileQb,
          includeChainBenchmark,
          allowedStoreIds: access.allowedStoreIds,
          forceRefresh: true,
        })
      )
    } else {
      let pending = inFlightRequests.get(cacheKey)
      if (!pending) {
        pending = withComputeSemaphore(() =>
          computeExecutiveTheoreticalVsPhysicalReport({
            rawStoreId,
            startDate,
            endDate,
            reconcileQb,
            includeChainBenchmark,
            allowedStoreIds: access.allowedStoreIds,
            forceRefresh: false,
          })
        ).finally(() => {
          inFlightRequests.delete(cacheKey)
        })
        inFlightRequests.set(cacheKey, pending)
      }
      report = await pending
    }

    const hasWarnings = (report.meta.warnings?.length ?? 0) > 0
    if (!hasWarnings) {
      setBoundedCache(cacheKey, report, isClosedWindow ? CLOSED_CACHE_TTL_MS : OPEN_CACHE_TTL_MS)
    } else {
      responseWindowCache.delete(cacheKey)
    }

    const allowBrowserCache = isClosedWindow && !forceRefresh && !hasWarnings
    return NextResponse.json(report, {
      headers: {
        'Cache-Control': allowBrowserCache ? 'private, max-age=180' : 'no-store, no-cache, must-revalidate',
      },
    })
  } catch (error: any) {
    console.error('[GET /api/food-cost/teorico-vs-fisico]', error)
    const msg = String(error?.message || 'Internal Server Error')
    const status = /Acceso denegado/i.test(msg)
      ? 403
      : /Store not found/i.test(msg)
        ? 404
        : /Server busy/i.test(msg)
          ? 503
          : 500
    return NextResponse.json({ error: msg }, { status })
  }
}
