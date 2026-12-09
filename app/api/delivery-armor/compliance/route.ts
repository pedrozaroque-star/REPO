/**
 * @module app/api/delivery-armor/compliance/route
 * @description Endpoint de Reporte de Adopción y Calidad del Flujo de Blindaje Delivery.
 *              Cruza el 100% de las órdenes reales de plataformas (`delivery_platform_orders`: DoorDash,
 *              Uber Eats, Grubhub) contra `delivery_packing_audits` y `delivery_armor_phone_notes` vía
 *              la función SQL `get_delivery_armor_compliance_report`, más un corte opcional en vivo de HOY
 *              contra Toast POS (`fetchOffPremiseOrders`).
 *
 * @businessRules
 * - Día laboral de Tacos Gavilan: 6:00 AM a 5:59 AM (`America/Los_Angeles`). Turno AM: 6:00 AM–4:59 PM; Turno PM: 5:00 PM–5:59 AM.
 * - **Aislamiento estricto por sucursal (RBAC)**:
 *   * `admin`, `administrador`, `supervisor`, `accounting`, `contador`, `auditor`: alcance global multitienda (`storeId` opcional o específico).
 *   * `manager`, `gerente`, `asistente`, `shift_leader`: bloqueados estrictamente a su `store_id` asignada (`HTTP 403` si intentan consultar otra tienda o `storeId=all`).
 *   * `employee`, `basecamp`, `planificador`: acceso denegado (`HTTP 403`).
 * - **Protección de servidores (`ci_small` 2 GB RAM)**:
 *   * Rango acotado máximo a `62` días (`maxDays = 62`).
 *   * Agregación 100% en PostgreSQL vía RPC (cero lecturas masivas ni `SELECT *`).
 *   * Corte en vivo de HOY (`includeLiveToday=1`) con caché RAM de 60s por tienda, concurrencia acotada (`<= 2`) y presupuesto de tiempo interno (`18s`).
 *
 * @dataFlow
 * - Client (`/admin/blindaje-delivery` Tab Reporte) -> `GET /api/delivery-armor/compliance?startDate=...&endDate=...&storeId=...&includeLiveToday=1`
 *   -> Auth + RBAC -> Supabase RPC `get_delivery_armor_compliance_report` (+ Toast live opcional para hoy) -> JSON.
 *
 * @notes
 * - 2026-12-09: Creación del módulo de reportes de adopción y disciplina del flujo de 2 pasos (Paso 1 empaque -> Paso 2 entrega al chofer, detección de doble toque <=15s, empaque en IN_KITCHEN y cierres tardíos en lote).
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { authorizeStoreScope, getServerUser } from '@/lib/auth-server'
import { isGlobalDeliveryArmorRole } from '@/lib/delivery-armor-store-scope'
import { fetchOffPremiseOrders, getBusinessDateYmdLA } from '@/lib/delivery-armor'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const MAX_RANGE_DAYS = 62
const LIVE_TODAY_CACHE_TTL_MS = 60_000
const LIVE_TODAY_CONCURRENCY = 2
const LIVE_TODAY_BUDGET_MS = 18_000
const BLOCKED_ROLES = new Set(['employee', 'basecamp', 'planificador'])

export interface LiveTodayStoreCompliance {
  store_id: number
  store_name: string
  business_date: string
  total_toast_orders: number
  doordash_total: number
  ubereats_total: number
  grubhub_total: number
  toast_online_total: number
  audited_orders: number
  delivered_orders: number
  packed_ready_orders: number
  unclaimed_2h_orders: number
  unpacked_active_orders: number
  double_tap_15s: number
  packed_in_kitchen: number
  coverage_pct: number | null
  fetched_at: string
  error?: string
}

const liveTodayCache = new Map<string, { at: number; value: LiveTodayStoreCompliance }>()

function shiftYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  dt.setUTCDate(dt.getUTCDate() + deltaDays)
  return dt.toISOString().slice(0, 10)
}

function diffDaysInclusive(startYmd: string, endYmd: string): number {
  const s = Date.parse(`${startYmd}T00:00:00Z`)
  const e = Date.parse(`${endYmd}T00:00:00Z`)
  if (!Number.isFinite(s) || !Number.isFinite(e)) return 999
  return Math.floor(Math.abs(e - s) / 86_400_000) + 1
}

async function computeLiveTodayForStore(
  storeId: number,
  todayYmd: string
): Promise<LiveTodayStoreCompliance> {
  const cacheKey = `${storeId}:${todayYmd}`
  const cached = liveTodayCache.get(cacheKey)
  if (cached && Date.now() - cached.at < LIVE_TODAY_CACHE_TTL_MS) {
    return cached.value
  }

  const compactDate = todayYmd.replace(/-/g, '')
  const res = await fetchOffPremiseOrders(storeId, compactDate)
  const activeOrders = (res.orders || []).filter(o => !o.isVoided && !o.isScheduledFuture)

  let doordash = 0
  let ubereats = 0
  let grubhub = 0
  let toastOnline = 0
  let audited = 0
  let delivered = 0
  let packedReady = 0
  let unclaimed2h = 0
  let unpackedActive = 0
  let doubleTap15s = 0
  let packedInKitchen = 0

  for (const o of activeOrders) {
    if (o.platform === 'DOORDASH') doordash++
    else if (o.platform === 'UBER_EATS') ubereats++
    else if (o.platform === 'GRUBHUB') grubhub++
    else if (o.platform === 'TOAST_ONLINE') toastOnline++

    if (o.audit) {
      if (o.audit.status === 'DELIVERED') {
        audited++
        delivered++
        if (o.audit.packedAt && o.audit.handedAt) {
          const sec = (Date.parse(o.audit.handedAt) - Date.parse(o.audit.packedAt)) / 1000
          if (Number.isFinite(sec) && sec <= 15) doubleTap15s++
        }
      } else if (o.audit.status === 'PACKED_AND_SEALED') {
        audited++
        packedReady++
      } else if (o.audit.status === 'UNCLAIMED_2H') {
        unclaimed2h++
        // Solo contar como auditada si tuvo empacador real (no las vencidas sin tocar)
        if (o.audit.packerName) audited++
      } else {
        audited++
      }
      if (o.audit.quickChecks?.kdsStatus === 'IN_KITCHEN') {
        packedInKitchen++
      }
    } else {
      unpackedActive++
    }
  }

  // Excluir órdenes recién llegadas sin empacar (en preparación/acaban de salir) del denominador si ya cerraron
  const matureTotal = activeOrders.length - unpackedActive
  const coveragePct =
    matureTotal > 0 ? Number(((audited / matureTotal) * 100).toFixed(1)) : activeOrders.length === 0 ? null : 100

  const snapshot: LiveTodayStoreCompliance = {
    store_id: storeId,
    store_name: res.storeName || `Store ${storeId}`,
    business_date: todayYmd,
    total_toast_orders: activeOrders.length,
    doordash_total: doordash,
    ubereats_total: ubereats,
    grubhub_total: grubhub,
    toast_online_total: toastOnline,
    audited_orders: audited,
    delivered_orders: delivered,
    packed_ready_orders: packedReady,
    unclaimed_2h_orders: unclaimed2h,
    unpacked_active_orders: unpackedActive,
    double_tap_15s: doubleTap15s,
    packed_in_kitchen: packedInKitchen,
    coverage_pct: coveragePct,
    fetched_at: new Date().toISOString()
  }

  liveTodayCache.set(cacheKey, { at: Date.now(), value: snapshot })
  return snapshot
}

export async function GET(req: NextRequest) {
  try {
    const serverUser = await getServerUser(req)
    if (!serverUser) {
      return NextResponse.json(
        { ok: false, error: 'No autenticado: inicia sesión para consultar el reporte.' },
        { status: 401 }
      )
    }

    const roleLower = String(serverUser.role || '').trim().toLowerCase()
    const userType = String((serverUser as { user_type?: string | null }).user_type || '').trim().toLowerCase()
    if (userType === 'employee' || BLOCKED_ROLES.has(roleLower)) {
      return NextResponse.json(
        { ok: false, error: 'Acceso denegado: tu rol no tiene permiso para ver este reporte.' },
        { status: 403 }
      )
    }

    const { searchParams } = new URL(req.url)
    const todayYmd = getBusinessDateYmdLA(new Date())
    const isoRe = /^\d{4}-\d{2}-\d{2}$/

    const rawStart = (searchParams.get('startDate') || '').trim()
    const rawEnd = (searchParams.get('endDate') || '').trim()
    const startDate = isoRe.test(rawStart) ? rawStart : shiftYmd(todayYmd, -6)
    const endDate = isoRe.test(rawEnd) ? rawEnd : todayYmd

    if (startDate > endDate) {
      return NextResponse.json(
        { ok: false, error: 'startDate no puede ser mayor que endDate.' },
        { status: 400 }
      )
    }

    if (diffDaysInclusive(startDate, endDate) > MAX_RANGE_DAYS) {
      return NextResponse.json(
        { ok: false, error: `El rango máximo permitido para el reporte es de ${MAX_RANGE_DAYS} días.` },
        { status: 400 }
      )
    }

    const storeIdParam = (searchParams.get('storeId') || '').trim()
    const isGlobal = isGlobalDeliveryArmorRole(roleLower)
    let effectiveStoreId: number | null = null

    if (isGlobal) {
      if (storeIdParam && storeIdParam.toLowerCase() !== 'all' && storeIdParam !== '0') {
        const parsed = parseInt(storeIdParam, 10)
        if (!Number.isInteger(parsed) || parsed <= 0) {
          return NextResponse.json({ ok: false, error: 'Parámetro storeId inválido.' }, { status: 400 })
        }
        effectiveStoreId = parsed
      }
    } else {
      if (storeIdParam.toLowerCase() === 'all') {
        return NextResponse.json(
          { ok: false, error: 'Acceso denegado: tu sesión solo está autorizada para su sucursal asignada.' },
          { status: 403 }
        )
      }
      if (serverUser.store_id === undefined || serverUser.store_id === null) {
        const numId = Number(serverUser.id)
        if (Number.isFinite(numId) && numId > 0) {
          const { data: dbUser } = await supabaseAdmin
            .from('users')
            .select('store_id, store_scope')
            .eq('id', numId)
            .maybeSingle()
          if (dbUser) {
            serverUser.store_id = dbUser.store_id ?? serverUser.store_id
            serverUser.store_scope = dbUser.store_scope ?? serverUser.store_scope
          }
        }
      }
      const ownScope = await authorizeStoreScope(serverUser, serverUser.store_id, supabaseAdmin, {
        action: 'view'
      })
      if (!ownScope.authorized || !ownScope.resolvedStoreId) {
        return NextResponse.json(
          { ok: false, error: ownScope.error || 'Tu cuenta no tiene una sucursal asignada.' },
          { status: ownScope.status || 403 }
        )
      }
      if (storeIdParam && storeIdParam !== '0') {
        const reqNum = parseInt(storeIdParam, 10)
        if (Number.isInteger(reqNum) && reqNum > 0 && reqNum !== ownScope.resolvedStoreId) {
          return NextResponse.json(
            { ok: false, error: 'Acceso denegado: no puedes consultar el reporte de otra sucursal.' },
            { status: 403 }
          )
        }
      }
      effectiveStoreId = ownScope.resolvedStoreId
    }

    const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc(
      'get_delivery_armor_compliance_report',
      {
        p_start_date: startDate,
        p_end_date: endDate,
        p_store_id: effectiveStoreId
      }
    )

    if (rpcError || !rpcData) {
      console.error('[api/delivery-armor/compliance] RPC error:', rpcError)
      return NextResponse.json(
        { ok: false, error: rpcError?.message || 'Error calculando el reporte de cumplimiento.' },
        { status: 500 }
      )
    }

    const includeLiveToday =
      searchParams.get('includeLiveToday') !== '0' && endDate >= todayYmd && startDate <= todayYmd
    const liveToday: LiveTodayStoreCompliance[] = []
    let liveTodayPartial = false

    if (includeLiveToday) {
      const activeIds: number[] =
        effectiveStoreId !== null
          ? [effectiveStoreId]
          : Array.isArray(rpcData?.meta?.active_store_ids)
          ? (rpcData.meta.active_store_ids as number[]).filter(id => Number.isInteger(Number(id)) && Number(id) > 0)
          : []

      const startedAt = Date.now()
      const queue = [...activeIds].slice(0, 15)

      const worker = async () => {
        while (queue.length > 0) {
          if (Date.now() - startedAt > LIVE_TODAY_BUDGET_MS) {
            liveTodayPartial = true
            return
          }
          const stId = queue.shift()
          if (!stId) return
          try {
            const snap = await computeLiveTodayForStore(stId, todayYmd)
            liveToday.push(snap)
          } catch (err: any) {
            liveTodayPartial = true
            liveToday.push({
              store_id: stId,
              store_name: `Store ${stId}`,
              business_date: todayYmd,
              total_toast_orders: 0,
              doordash_total: 0,
              ubereats_total: 0,
              grubhub_total: 0,
              toast_online_total: 0,
              audited_orders: 0,
              delivered_orders: 0,
              packed_ready_orders: 0,
              unclaimed_2h_orders: 0,
              unpacked_active_orders: 0,
              double_tap_15s: 0,
              packed_in_kitchen: 0,
              coverage_pct: null,
              fetched_at: new Date().toISOString(),
              error: err?.message || 'Toast temporalmente no disponible'
            })
          }
          if (queue.length > 0) {
            await new Promise(r => setTimeout(r, 200))
          }
        }
      }

      const workers = Array.from(
        { length: Math.min(LIVE_TODAY_CONCURRENCY, Math.max(1, queue.length)) },
        () => worker()
      )
      await Promise.all(workers)
      liveToday.sort((a, b) => a.store_name.localeCompare(b.store_name, 'es'))
    }

    return NextResponse.json({
      ok: true,
      todayBusinessDate: todayYmd,
      isGlobalRole: isGlobal,
      lockedStoreId: isGlobal ? null : effectiveStoreId,
      meta: rpcData.meta,
      stores: rpcData.stores || [],
      platforms: rpcData.platforms || [],
      daily: rpcData.daily || [],
      cashiers: rpcData.cashiers || [],
      liveToday,
      liveTodayPartial
    })
  } catch (err: any) {
    console.error('[api/delivery-armor/compliance] Unexpected error:', err)
    return NextResponse.json(
      { ok: false, error: err?.message || 'Error generando el reporte de adopción y flujo.' },
      { status: 500 }
    )
  }
}
