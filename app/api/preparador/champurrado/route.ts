/**
 * @module app/api/preparador/champurrado/route.ts
 * @description Endpoint autenticado y ultraligero para el Control Visual e Inventario Vivo en Olla
 *   de Champurrado v2 (`Champurrado Maestro` con Cola FIFO de Vida Útil Máxima de `6 Horas`,
 *   Rush Intradía de Tickets y Ancla Estacional de 5 Años) en Cocina Trasera (`/inventory/preparador/bodega`)
 *   y Tableta Frontal (`/inventory/preparador`).
 *
 * @businessRules
 * - **`GET` 100% de Solo Lectura** (`server-db-protection.md` Ley #2):
 *   Consulta únicamente las 24 columnas escalares explícitas de `public.champurrado_live_state`
 *   (incluyendo la cola FIFO de 2 lotes de 6h), los bloques escalares reales de HOY (`todayActualBuckets`,
 *   `<= 48` filas en `< 2 ms`) para detectar Rush Intradía sin el bloqueo de `$500`, y el pronóstico estacional
 *   de 5 años (`get_seasonal_avg_gallons` con `p_target_date = businessDate` cacheado `6h` en RAM).
 * - **`POST` Transaccional Atómico (`< 5 ms`, CERO Medias Bolsas)**:
 *   Las bolsas vienen selladas de `1 galón`, por lo que `START_COOKING` y `COMPLETE_COOKING` validan estrictamente
 *   `bags ∈ {1, 2, 3}` (enteros). Soporta `DISCARD_EXPIRED_POT` cuando una tanda cumple `6 horas` en olla.
 * - **Autorización Fail-Closed por Sucursal (`authorizeStoreScope`)**:
 *   Restringe cuentas de tienda (`manager`, `asistente`, `shift_leader`) estrictamente a su sucursal asignada,
 *   permitiendo alcance global a `admin` y `supervisor`.
 * - **Jornada Laboral Tacos Gavilan (`America/Los_Angeles`)**:
 *   Corte exacto a las `06:00 AM` (`06:00 AM` a `05:59:59 AM` del día siguiente).
 *
 * @dataFlow
 * - Tableta Trasera / Tableta Frontal / PC Manager <-> `/api/preparador/champurrado`
 *   <-> `public.champurrado_live_state` + `meat_consumption_history` (hoy) + `get_seasonal_avg_gallons` + Realtime.
 *
 * @notes
 * - Normaliza todas las columnas `numeric` de PostgREST a `number` nativo de JavaScript.
 * - Caché en RAM acotada (`TTL 6h`, máx `60` llaves) para `seasonalDailyBags`, evitando lecturas repetidas en `ci_small`.
 * - [2026-12-29] Correcciones P0/P1:
 *   1) `numOr` ahora respeta `null`/`undefined`/`''` antes de evaluar `Number(val)` (antes `Number(null)` devolvía `0`).
 *   2) `buildVirtualDefaultLiveState` deja `calibrated_at`/`active_batch_prepared_at`/`active_batch_expires_at` en `null`
 *      para reflejar honestamente que no existe verificación física en DB todavía (y jamás silenciar `MORNING_OPEN`).
 *   3) Deduplica `actorLabel` evitando `"Aaron Chay:Aaron Chay"` cuando `body.actor` coincide con `staffIdentity`.
 *   4) Registra `todayBucketsRes.error` con `console.warn` y expone `todayBucketsDegraded`.
 * - [2026-12-30] Soporte `2 OLLAS` persistente exclusivo Drive-Thru (`stores.champurrado_two_pots` + `has_drive_thru`):
 *   `SET_POT_CAPACITY` con `3` (1 olla) o `6` (2 ollas) permitido para cuentas de tableta autenticadas de la sucursal
 *   (capacidades intermedias `1, 2, 4, 5` siguen restringidas a gerencia), bloqueando `>3` fuera de tiendas Drive-Thru.
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { getServerUser, authorizeStoreScope } from '@/lib/auth-server'
import { resolveBeanBusinessContext } from '@/lib/bean-timer'
import {
  DEFAULT_OPENING_BASE_BAGS,
  DEFAULT_POT_CAPACITY_BAGS,
  type ChampurradoCalibratableLevel,
} from '@/lib/champurrado-control'

export const dynamic = 'force-dynamic'
export const maxDuration = 15

const CHAMPURRADO_STATE_SELECT_COLUMNS =
  'store_id, business_date, pot_capacity_bags, current_bags, calibrated_at, calibrated_by, cooking_bags, cooking_started_at, cooking_ends_at, last_completed_cooking_at, produced_bags_today, sold_bags_today, last_bulk_alert_at, last_bulk_boxes, last_bulk_order_label, last_bulk_acknowledged_at, active_batch_prepared_at, active_batch_expires_at, active_batch_remaining_bags, queued_batch_prepared_at, queued_batch_expires_at, queued_batch_bags, discarded_expired_bags_today, updated_at'

const ALLOWED_POST_ACTIONS = new Set([
  'ENSURE_INIT',
  'CALIBRATE_LEVEL',
  'CALIBRATE_POT',
  'START_COOKING',
  'CANCEL_COOKING',
  'COMPLETE_COOKING',
  'DISCARD_EXPIRED_POT',
  'ACK_BULK_ALERT',
  'SET_POT_CAPACITY',
])

const VALID_CALIBRATION_LEVELS = new Set<ChampurradoCalibratableLevel>([
  'FULL',
  'THREE_QUARTERS',
  'HALF',
  'LOW',
  'EMPTY',
])

const MANAGER_CAPACITY_EDIT_ROLES = new Set([
  'admin',
  'supervisor',
  'manager',
  'general_manager',
  'gerente',
  'asistente',
  'assistant',
])

const SEASONAL_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const MAX_SEASONAL_CACHE_KEYS = 60
const seasonalBagsRamCache = new Map<string, { at: number; bags: number | null }>()

async function getSeasonalChampurradoBagsCached(
  storeId: number,
  businessDate: string
): Promise<number | null> {
  const key = `${storeId}:${businessDate}`
  const now = Date.now()
  const hit = seasonalBagsRamCache.get(key)
  if (hit && now - hit.at < SEASONAL_CACHE_TTL_MS) {
    return hit.bags
  }

  try {
    // Pasar explícitamente p_target_date en hora laboral de California y p_match_dow: true para mediana estacional del mismo DOW
    // (evita mezclar fines de semana altos en lunes–jueves o incluir ventas parciales del día en curso)
    const { data, error } = await supabaseAdmin.rpc('get_seasonal_avg_gallons', {
      p_store_id: storeId,
      p_meat_type: 'CHAMPURRADO',
      p_target_date: businessDate,
      p_match_dow: true,
    })
    if (error || !data) {
      return hit ? hit.bags : null
    }
    const row = Array.isArray(data) ? data[0] : data
    const val = Number(row?.suggested_daily_gallons)
    const bags = Number.isFinite(val) && val > 0 ? Math.round(val * 100) / 100 : null

    if (seasonalBagsRamCache.size >= MAX_SEASONAL_CACHE_KEYS) {
      const oldestKey = seasonalBagsRamCache.keys().next().value
      if (oldestKey !== undefined) seasonalBagsRamCache.delete(oldestKey)
    }
    seasonalBagsRamCache.set(key, { at: now, bags })
    return bags
  } catch {
    return hit ? hit.bags : null
  }
}

function parsePositiveIntegerStoreId(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null
  const trimmed = String(raw).trim()
  if (!/^\d+$/.test(trimmed)) return null
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(num) || num <= 0) return null
  return num
}

function buildVirtualDefaultLiveState(
  storeId: number,
  businessDate: string,
  defaultPotCapacityBags: number = DEFAULT_POT_CAPACITY_BAGS
) {
  const nowIso = new Date().toISOString()
  return {
    store_id: storeId,
    business_date: businessDate,
    pot_capacity_bags: defaultPotCapacityBags,
    current_bags: DEFAULT_OPENING_BASE_BAGS,
    calibrated_at: null,
    calibrated_by: 'AUTO_INIT',
    cooking_bags: 0,
    cooking_started_at: null,
    cooking_ends_at: null,
    last_completed_cooking_at: null,
    produced_bags_today: 0,
    sold_bags_today: 0,
    last_bulk_alert_at: null,
    last_bulk_boxes: 0,
    last_bulk_order_label: null,
    last_bulk_acknowledged_at: null,
    active_batch_prepared_at: null,
    active_batch_expires_at: null,
    active_batch_remaining_bags: DEFAULT_OPENING_BASE_BAGS,
    queued_batch_prepared_at: null,
    queued_batch_expires_at: null,
    queued_batch_bags: 0,
    discarded_expired_bags_today: 0,
    updated_at: nowIso,
  }
}

function serializeLiveStateRow(row: any, fallbackStoreId: number, fallbackBusinessDate: string) {
  if (!row || typeof row !== 'object') {
    return buildVirtualDefaultLiveState(fallbackStoreId, fallbackBusinessDate)
  }

  const numOr = (val: unknown, fallback: number): number => {
    if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) {
      return fallback
    }
    const n = Number(val)
    return Number.isFinite(n) ? n : fallback
  }

  const numOrNull = (val: unknown): number | null => {
    if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) {
      return null
    }
    const n = Number(val)
    return Number.isFinite(n) ? n : null
  }

  const currentBags = numOr(row.current_bags, DEFAULT_OPENING_BASE_BAGS)

  return {
    store_id: numOr(row.store_id, fallbackStoreId),
    business_date: String(row.business_date || fallbackBusinessDate),
    pot_capacity_bags: numOr(row.pot_capacity_bags, DEFAULT_POT_CAPACITY_BAGS),
    current_bags: currentBags,
    calibrated_at: row.calibrated_at ? String(row.calibrated_at) : null,
    calibrated_by: row.calibrated_by ? String(row.calibrated_by) : 'AUTO_INIT',
    cooking_bags: numOr(row.cooking_bags, 0),
    cooking_started_at: row.cooking_started_at ? String(row.cooking_started_at) : null,
    cooking_ends_at: row.cooking_ends_at ? String(row.cooking_ends_at) : null,
    last_completed_cooking_at: row.last_completed_cooking_at ? String(row.last_completed_cooking_at) : null,
    produced_bags_today: numOr(row.produced_bags_today, 0),
    sold_bags_today: numOr(row.sold_bags_today, 0),
    last_bulk_alert_at: row.last_bulk_alert_at ? String(row.last_bulk_alert_at) : null,
    last_bulk_boxes: Math.max(0, Math.round(numOr(row.last_bulk_boxes, 0))),
    last_bulk_order_label: row.last_bulk_order_label ? String(row.last_bulk_order_label) : null,
    last_bulk_acknowledged_at: row.last_bulk_acknowledged_at ? String(row.last_bulk_acknowledged_at) : null,
    active_batch_prepared_at: row.active_batch_prepared_at ? String(row.active_batch_prepared_at) : null,
    active_batch_expires_at: row.active_batch_expires_at ? String(row.active_batch_expires_at) : null,
    active_batch_remaining_bags: numOrNull(row.active_batch_remaining_bags) ?? currentBags,
    queued_batch_prepared_at: row.queued_batch_prepared_at ? String(row.queued_batch_prepared_at) : null,
    queued_batch_expires_at: row.queued_batch_expires_at ? String(row.queued_batch_expires_at) : null,
    queued_batch_bags: numOr(row.queued_batch_bags, 0),
    discarded_expired_bags_today: numOr(row.discarded_expired_bags_today, 0),
    updated_at: row.updated_at ? String(row.updated_at) : new Date().toISOString(),
  }
}

export async function GET(request: NextRequest) {
  try {
    const rawStoreParam =
      request.nextUrl.searchParams.get('store_id') ?? request.nextUrl.searchParams.get('storeId')
    const storeId = parsePositiveIntegerStoreId(rawStoreParam)

    if (!storeId) {
      return NextResponse.json(
        { ok: false, error: 'Parámetro store_id inválido (debe ser entero positivo).' },
        { status: 400 }
      )
    }

    const user = await getServerUser(request)
    const auth = await authorizeStoreScope(user, String(storeId), supabaseAdmin, {
      action: 'view',
      allowEmployeeRead: true,
    })

    if (!auth.authorized) {
      return NextResponse.json(
        { ok: false, error: auth.error || 'No autorizado' },
        { status: auth.status }
      )
    }

    const numericStoreId = auth.canonicalNumericId ?? storeId
    const { businessDate } = resolveBeanBusinessContext(Date.now())

    // Lectura escalar ligera de flags de la sucursal (Drive-Thru + persistencia 2 Ollas)
    const storeFlagsRes = await supabaseAdmin
      .from('stores')
      .select('has_drive_thru, champurrado_two_pots')
      .eq('id', numericStoreId)
      .maybeSingle()

    const storeHasDriveThru = Boolean(storeFlagsRes.data?.has_drive_thru)
    const storeTwoPots = storeHasDriveThru && Boolean(storeFlagsRes.data?.champurrado_two_pots)
    const defaultPotCap = storeTwoPots ? 6 : DEFAULT_POT_CAPACITY_BAGS

    // GET 100% de solo lectura (concurrencia acotada <= 3 lecturas escalares, 0 escrituras — Ley #1 y #2)
    const [stateRes, todayBucketsRes, seasonalDailyBags] = await Promise.all([
      supabaseAdmin
        .from('champurrado_live_state')
        .select(CHAMPURRADO_STATE_SELECT_COLUMNS)
        .eq('store_id', numericStoreId)
        .eq('business_date', businessDate)
        .maybeSingle(),
      supabaseAdmin
        .from('meat_consumption_history')
        .select('interval_start, raw_lbs')
        .eq('store_id', numericStoreId)
        .eq('business_date', businessDate)
        .eq('meat_type', 'CHAMPURRADO')
        .order('interval_start', { ascending: true })
        .limit(48),
      getSeasonalChampurradoBagsCached(numericStoreId, businessDate),
    ])

    if (stateRes.error) {
      console.error('[api/preparador/champurrado] Error en GET:', stateRes.error)
      return NextResponse.json({ ok: false, error: stateRes.error.message }, { status: 500 })
    }

    const row = stateRes.data
    const initialized = Boolean(row)
    const liveState = initialized
      ? serializeLiveStateRow(row, numericStoreId, businessDate)
      : buildVirtualDefaultLiveState(numericStoreId, businessDate, defaultPotCap)

    const todayBucketsDegraded = Boolean(todayBucketsRes.error)
    if (todayBucketsRes.error) {
      console.warn(
        '[api/preparador/champurrado] Error leyendo todayActualBuckets:',
        todayBucketsRes.error.message
      )
    }

    const todayActualBuckets = !todayBucketsDegraded && Array.isArray(todayBucketsRes.data)
      ? todayBucketsRes.data.map((b) => ({
          interval_start: String(b.interval_start || ''),
          raw_lbs: Number(b.raw_lbs) || 0,
        }))
      : []

    return NextResponse.json({
      ok: true,
      businessDate,
      initialized,
      hasDriveThru: storeHasDriveThru,
      twoPotsEnabled: storeTwoPots,
      liveState,
      todayActualBuckets,
      todayBucketsDegraded,
      seasonalDailyBags,
    })
  } catch (err: any) {
    console.error('[api/preparador/champurrado] GET exception:', err)
    return NextResponse.json(
      { ok: false, error: err?.message || 'Error interno del servidor' },
      { status: 500 }
    )
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ ok: false, error: 'Cuerpo JSON inválido.' }, { status: 400 })
    }

    const rawStoreParam = body.store_id ?? body.storeId
    const storeId = parsePositiveIntegerStoreId(rawStoreParam)
    if (!storeId) {
      return NextResponse.json(
        { ok: false, error: 'Campo store_id inválido (debe ser entero positivo).' },
        { status: 400 }
      )
    }

    const action = String(body.action || '')
      .trim()
      .toUpperCase()
    if (!ALLOWED_POST_ACTIONS.has(action)) {
      return NextResponse.json(
        { ok: false, error: `Acción no soportada: ${action || '(vacía)'}` },
        { status: 400 }
      )
    }

    let normalizedLevel: string | null = null
    if (body.level !== undefined && body.level !== null && String(body.level).trim() !== '') {
      const candidate = String(body.level).trim().toUpperCase() as ChampurradoCalibratableLevel
      if (!VALID_CALIBRATION_LEVELS.has(candidate)) {
        return NextResponse.json(
          { ok: false, error: `Nivel de calibración inválido: ${body.level}` },
          { status: 400 }
        )
      }
      normalizedLevel = candidate
    }

    let parsedBags: number | null = null
    if (body.bags !== undefined && body.bags !== null && body.bags !== '') {
      const n = Number(body.bags)
      if (action === 'SET_POT_CAPACITY') {
        if (!Number.isInteger(n) || n < 1 || n > 6) {
          return NextResponse.json(
            { ok: false, error: 'Capacidad de olla inválida (debe ser entero entre 1 y 6 Bolsas).' },
            { status: 400 }
          )
        }
        parsedBags = n
      } else if (action === 'CALIBRATE_POT') {
        if (!Number.isInteger(n) || (n !== 0 && n !== 1 && n !== 2)) {
          return NextResponse.json(
            { ok: false, error: 'Olla destino inválida (0=Ambas, 1=Olla 1, 2=Olla 2).' },
            { status: 400 }
          )
        }
        parsedBags = n
      } else {
        if (!Number.isInteger(n) || (n !== 1 && n !== 2 && n !== 3)) {
          return NextResponse.json(
            {
              ok: false,
              error: 'Las bolsas vienen de 1 galón: solo se permiten cantidades enteras de 1, 2 o 3 Bolsas.',
            },
            { status: 400 }
          )
        }
        parsedBags = n
      }
    }

    if ((action === 'CALIBRATE_LEVEL' && !normalizedLevel && parsedBags === null) || (action === 'CALIBRATE_POT' && (!normalizedLevel || parsedBags === null))) {
      return NextResponse.json(
        { ok: false, error: 'La calibración requiere level (FULL/THREE_QUARTERS/HALF/LOW/EMPTY) y olla destino válida.' },
        { status: 400 }
      )
    }

    if (action === 'SET_POT_CAPACITY' && parsedBags === null) {
      return NextResponse.json(
        { ok: false, error: 'SET_POT_CAPACITY requiere bags (entero entre 1 y 6).' },
        { status: 400 }
      )
    }

    const user = await getServerUser(request)
    const auth = await authorizeStoreScope(user, String(storeId), supabaseAdmin, {
      action: 'complete_checklist',
    })

    if (!auth.authorized) {
      return NextResponse.json(
        { ok: false, error: auth.error || 'No autorizado' },
        { status: auth.status }
      )
    }

    const numericStoreId = auth.canonicalNumericId ?? storeId

    if (action === 'SET_POT_CAPACITY') {
      const isStandardOneOrTwoPotsToggle = parsedBags === 3 || parsedBags === 6
      const roleLower = String(user?.role || '')
        .trim()
        .toLowerCase()
      if (!isStandardOneOrTwoPotsToggle && !MANAGER_CAPACITY_EDIT_ROLES.has(roleLower)) {
        return NextResponse.json(
          { ok: false, error: 'Solo Manager, Asistente, Supervisor o Admin puede ajustar capacidades personalizadas de olla.' },
          { status: 403 }
        )
      }
      if (parsedBags !== null && parsedBags > 3) {
        const { data: storeRow, error: storeErr } = await supabaseAdmin
          .from('stores')
          .select('has_drive_thru')
          .eq('id', numericStoreId)
          .maybeSingle()
        if (storeErr || !storeRow?.has_drive_thru) {
          return NextResponse.json(
            { ok: false, error: 'La opción de 2 Ollas solo está disponible en sucursales con Drive-Thru.' },
            { status: 400 }
          )
        }
      }
    }

    if (action === 'CALIBRATE_POT' && (parsedBags === 0 || parsedBags === 2)) {
      const { data: storeRow, error: storeErr } = await supabaseAdmin
        .from('stores')
        .select('has_drive_thru')
        .eq('id', numericStoreId)
        .maybeSingle()
      if (storeErr || !storeRow?.has_drive_thru) {
        return NextResponse.json(
          { ok: false, error: 'La calibración de Olla 2 / Ambas solo está disponible en sucursales con Drive-Thru.' },
          { status: 400 }
        )
      }
    }

    const { businessDate } = resolveBeanBusinessContext(Date.now())

    let durationSec = 900
    if (body.duration_sec !== undefined && body.duration_sec !== null) {
      const d = Number(body.duration_sec)
      if (Number.isFinite(d) && d >= 60 && d <= 7200) {
        durationSec = Math.round(d)
      }
    }

    const staffIdentity = String(user?.name || user?.email || 'cocina').trim()
    const customActorTag =
      typeof body.actor === 'string' && body.actor.trim()
        ? String(body.actor).trim().slice(0, 32)
        : null
    const actorLabel =
      customActorTag && customActorTag.toLowerCase() !== staffIdentity.toLowerCase()
        ? `${customActorTag}:${staffIdentity}`
        : staffIdentity

    const { data, error } = await supabaseAdmin.rpc('apply_champurrado_live_event', {
      p_store_id: numericStoreId,
      p_business_date: businessDate,
      p_event_type: action,
      p_bags: parsedBags,
      p_level: normalizedLevel,
      p_duration_sec: durationSec,
      p_order_guid: null,
      p_bulk_boxes: 0,
      p_order_label: null,
      p_actor: actorLabel,
    })

    if (error) {
      console.error(`[api/preparador/champurrado] Error ejecutando RPC (${action}):`, error)
      return NextResponse.json({ ok: false, error: error.message }, { status: 500 })
    }

    const rpcRow = Array.isArray(data) ? data[0] : data
    const liveState = serializeLiveStateRow(rpcRow, numericStoreId, businessDate)

    return NextResponse.json({
      ok: true,
      businessDate,
      liveState,
    })
  } catch (err: any) {
    console.error('[api/preparador/champurrado] POST exception:', err)
    return NextResponse.json(
      { ok: false, error: err?.message || 'Error interno del servidor' },
      { status: 500 }
    )
  }
}
