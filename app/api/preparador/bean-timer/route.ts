/**
 * @module app/api/preparador/bean-timer/route.ts
 * @description Endpoint autenticado de los 3 Cronómetros Dedicados de Bodega / Cocina Trasera (orden físico):
 *   - `T1`: `FRIJOLES_OLLA` (Frijoles de la Olla)
 *   - `T2`: `FRIJOLES_MOLIDOS` (Frijoles Molidos)
 *   - `T3`: `CHAMPURRADO` (Champurrado)
 *
 * @businessRules
 * - Tiempos autoritativos en servidor por sucursal (`bean_timer_store_presets` con respaldo en `bean_timer_presets`):
 *   `POST START` ignora cualquier duración enviada por el cliente y aplica estrictamente los segundos configurados
 *   para esa sucursal.
 * - Autorización Fail-Closed por sucursal (`authorizeStoreScope`):
 *   - `GET`: sesión válida con lectura sobre `storeId` (admite ID numérico o código de sucursal, ej. `SLAUSON`).
 *   - `POST` (`START`, `ALARM_TRIGGERED`, `COMPLETE`, `CANCEL`): sesión de tienda restringida a su sucursal.
 *   - `PUT`: permitido para `admin`, `supervisor`, `manager`, `general_manager`, `gerente`, `asistente`, `assistant`
 *     restringido estrictamente a su sucursal (`authorizeStoreScope`), guardando en `bean_timer_store_presets`
 *     (y propagando vía Supabase Realtime a la pantalla de Bodega en `< 1s`).
 * - Jornada laboral Tacos Gavilan (`America/Los_Angeles`): 6:00 AM a 5:59 AM (`AM`: 6:00 AM–4:59 PM, `PM`: 5:00 PM–5:59 AM).
 *
 * @dataFlow
 * - PC del Manager (`/order-ready-board`, `/inventory/preparador`, `/inventory/preparador/bodega`) & Tableta Bodega
 *   <-> `/api/preparador/bean-timer` <-> `bean_timer_store_presets` + `bean_timer_presets` + `bean_cooking_logs`.
 *
 * @notes
 * - `GET` es 100% de solo lectura (Regla Protección de Servidores Ley #2).
 * - Caché en RAM acotada por `storeId` (TTL 5 min, máx 30 llaves) con invalidación inmediata en `PUT`.
 * - FIX (2026-12-29, P1.5d): `START` maneja colisión `23505` como respuesta idempotente/`409 CHANNEL_BUSY`,
 *   y `COMPLETE`/`CANCEL` cierran condicionalmente con `.in('status', ['RUNNING', 'ALARMING'])` usando orden
 *   determinista `started_at DESC` cuando `logId` es nulo (sin errores `PGRST116` ni sobrescritura de `COMPLETED`).
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { getServerUser, authorizeStoreScope } from '@/lib/auth-server'
import {
  DEFAULT_BEAN_TIMER_PRESETS,
  MAX_ACTIVE_BEAN_TIMER_AGE_MS,
  MIN_BEAN_PRESET_SECONDS,
  MAX_BEAN_PRESET_SECONDS,
  MIN_CHAMPURRADO_TABLET_MINUTES,
  MAX_CHAMPURRADO_TABLET_MINUTES,
  BeanTimerPresetMap,
  createEmptyBeanChannelsMap,
  dbLogRowToActiveSession,
  getChampurradoPresetSecondsForBags,
  getChannelForProduct,
  getProductForChannel,
  isValidBeanChannelId,
  isValidBeanProductKey,
  normalizeChampurradoBagCount,
  resolveBeanBusinessContext,
  sanitizeBeanPresetMap,
} from '@/lib/bean-timer'

export const dynamic = 'force-dynamic'
export const maxDuration = 15

const BEAN_LOG_COLUMNS =
  'id, store_id, business_date, shift_period, channel_id, product_key, target_seconds, started_at, expected_end_at, alarm_triggered_at, completed_at, status, overtime_seconds, started_by, completed_by, created_at, updated_at'

const MANAGER_TIMER_EDIT_ROLES = new Set([
  'admin',
  'supervisor',
  'manager',
  'general_manager',
  'gerente',
  'asistente',
  'assistant',
])

const PRESETS_CACHE_TTL_MS = 5 * 60 * 1000
const MAX_STORE_CACHE_ENTRIES = 30

let globalPresetsRamCache: { at: number; presets: BeanTimerPresetMap } | null = null
const storePresetsRamCache = new Map<number, { at: number; presets: BeanTimerPresetMap }>()

function canRoleEditTimerPresets(role?: string | null): boolean {
  const normalized = String(role || '').trim().toLowerCase()
  return MANAGER_TIMER_EDIT_ROLES.has(normalized)
}

async function loadGlobalPresets(forceRefresh = false): Promise<BeanTimerPresetMap> {
  const now = Date.now()
  if (!forceRefresh && globalPresetsRamCache && now - globalPresetsRamCache.at < PRESETS_CACHE_TTL_MS) {
    return { ...globalPresetsRamCache.presets }
  }

  const { data, error } = await supabaseAdmin
    .from('bean_timer_presets')
    .select('product_key, duration_seconds, is_active')
    .eq('is_active', true)

  if (error || !data) {
    return globalPresetsRamCache ? { ...globalPresetsRamCache.presets } : { ...DEFAULT_BEAN_TIMER_PRESETS }
  }

  const rawMap: Record<string, unknown> = {}
  for (const row of data) {
    if (row?.product_key) {
      rawMap[String(row.product_key)] = row.duration_seconds
    }
  }
  const sanitized = sanitizeBeanPresetMap(rawMap)
  globalPresetsRamCache = { at: now, presets: sanitized }
  return { ...sanitized }
}

async function loadAuthoritativePresetsForStore(
  storeId: number,
  forceRefresh = false
): Promise<BeanTimerPresetMap> {
  const now = Date.now()
  const cached = storePresetsRamCache.get(storeId)
  if (!forceRefresh && cached && now - cached.at < PRESETS_CACHE_TTL_MS) {
    return { ...cached.presets }
  }

  const [globalPresets, storeRes] = await Promise.all([
    loadGlobalPresets(forceRefresh),
    supabaseAdmin
      .from('bean_timer_store_presets')
      .select('product_key, duration_seconds')
      .eq('store_id', storeId),
  ])

  const mergedRaw: Record<string, unknown> = { ...globalPresets }
  if (!storeRes.error && Array.isArray(storeRes.data)) {
    for (const row of storeRes.data) {
      if (row?.product_key) {
        mergedRaw[String(row.product_key)] = row.duration_seconds
      }
    }
  }

  const sanitized = sanitizeBeanPresetMap(mergedRaw)
  if (storePresetsRamCache.size >= MAX_STORE_CACHE_ENTRIES) {
    const oldestKey = storePresetsRamCache.keys().next().value
    if (oldestKey !== undefined) storePresetsRamCache.delete(oldestKey)
  }
  storePresetsRamCache.set(storeId, { at: now, presets: sanitized })
  return { ...sanitized }
}

async function purgeStaleActiveChannels(storeId: number, nowMs: number) {
  const staleCutoffIso = new Date(nowMs - MAX_ACTIVE_BEAN_TIMER_AGE_MS).toISOString()
  await supabaseAdmin
    .from('bean_cooking_logs')
    .update({
      status: 'CANCELLED',
      completed_at: new Date(nowMs).toISOString(),
      completed_by: 'system_stale_cleanup',
      updated_at: new Date(nowMs).toISOString(),
    })
    .eq('store_id', storeId)
    .in('status', ['RUNNING', 'ALARMING'])
    .lt('started_at', staleCutoffIso)
}

export async function GET(request: NextRequest) {
  try {
    const rawStoreId = request.nextUrl.searchParams.get('storeId')
    if (!rawStoreId) {
      return NextResponse.json({ error: 'Parámetro storeId requerido' }, { status: 400 })
    }

    const user = await getServerUser(request)
    const auth = await authorizeStoreScope(user, rawStoreId, supabaseAdmin, {
      action: 'view',
      allowEmployeeRead: true,
    })

    if (!auth.authorized) {
      return NextResponse.json({ error: auth.error || 'No autorizado' }, { status: auth.status })
    }

    const numericStoreId = auth.canonicalNumericId ?? Number(rawStoreId)
    if (!Number.isFinite(numericStoreId) || numericStoreId <= 0) {
      return NextResponse.json({ error: 'Sucursal inválida' }, { status: 400 })
    }

    const nowMs = Date.now()
    const staleCutoffIso = new Date(nowMs - MAX_ACTIVE_BEAN_TIMER_AGE_MS).toISOString()
    const { businessDate, shiftPeriod } = resolveBeanBusinessContext(nowMs)
    const forceRefresh = request.nextUrl.searchParams.has('_t')

    // GET es 100% de solo lectura (Regla Protección de Servidores Ley #2)
    const [presets, activeRes, historyRes] = await Promise.all([
      loadAuthoritativePresetsForStore(numericStoreId, forceRefresh),
      supabaseAdmin
        .from('bean_cooking_logs')
        .select(BEAN_LOG_COLUMNS)
        .eq('store_id', numericStoreId)
        .in('status', ['RUNNING', 'ALARMING'])
        .gte('started_at', staleCutoffIso)
        .order('started_at', { ascending: true }),
      supabaseAdmin
        .from('bean_cooking_logs')
        .select(BEAN_LOG_COLUMNS)
        .eq('store_id', numericStoreId)
        .eq('business_date', businessDate)
        .in('status', ['COMPLETED', 'CANCELLED'])
        .order('started_at', { ascending: false })
        .limit(50),
    ])

    if (activeRes.error) {
      console.error('[bean-timer] Error consultando canales activos:', activeRes.error)
      return NextResponse.json({ error: activeRes.error.message }, { status: 500 })
    }

    if (historyRes.error) {
      console.error('[bean-timer] Error consultando historial diario:', historyRes.error)
      return NextResponse.json({ error: historyRes.error.message }, { status: 500 })
    }

    const activeChannels = createEmptyBeanChannelsMap()
    for (const row of activeRes.data || []) {
      const parsed = dbLogRowToActiveSession(row, nowMs)
      if (parsed) {
        activeChannels[parsed.channelId] = parsed
      }
    }

    const roleLower = (user?.role || '').trim().toLowerCase()
    const isAdmin = roleLower === 'admin'
    const canEditPresets = canRoleEditTimerPresets(user?.role)

    return NextResponse.json({
      success: true,
      storeId: numericStoreId,
      businessDate,
      shiftPeriod,
      isAdmin,
      canEditPresets,
      presets,
      activeChannels,
      todayHistory: historyRes.data || [],
    })
  } catch (err: any) {
    console.error('[bean-timer] GET exception:', err)
    return NextResponse.json(
      { error: err?.message || 'Error interno del servidor' },
      { status: 500 }
    )
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const rawStoreId = body?.storeId
    const action = String(body?.action || '').trim().toUpperCase()

    if (!rawStoreId || !action) {
      return NextResponse.json(
        { error: 'Campos obligatorios faltantes (storeId, action)' },
        { status: 400 }
      )
    }

    const user = await getServerUser(request)
    const auth = await authorizeStoreScope(user, rawStoreId, supabaseAdmin, {
      action: 'complete_checklist',
    })

    if (!auth.authorized) {
      return NextResponse.json({ error: auth.error || 'No autorizado' }, { status: auth.status })
    }

    const numericStoreId = auth.canonicalNumericId ?? Number(rawStoreId)
    if (!Number.isFinite(numericStoreId) || numericStoreId <= 0) {
      return NextResponse.json({ error: 'Sucursal inválida' }, { status: 400 })
    }

    const actorLabel = user?.name || user?.email || 'cocina'
    const nowMs = Date.now()

    if (action === 'START') {
      const productKey = body?.productKey
      if (!isValidBeanProductKey(productKey)) {
        return NextResponse.json(
          { error: 'Producto inválido. Solo se permiten FRIJOLES_MOLIDOS, FRIJOLES_OLLA o CHAMPURRADO.' },
          { status: 400 }
        )
      }

      // Asignación canónica 1-a-1 por producto (T1 = Frijoles de la Olla, T2 = Frijoles Molidos, T3 = Champurrado)
      const channelId = getChannelForProduct(productKey)

      await purgeStaleActiveChannels(numericStoreId, nowMs)

      // Consultar el tiempo oficial configurado para esta sucursal (jamás confiar en segundos del cliente).
      // Para CHAMPURRADO aplica automáticamente el tiempo guardado de 1, 2 o 3 bolsas.
      const presets = await loadAuthoritativePresetsForStore(numericStoreId, true)
      const targetSeconds =
        productKey === 'CHAMPURRADO'
          ? getChampurradoPresetSecondsForBags(presets, body?.champurradoBags ?? 1)
          : presets[productKey]

      let startedAtMs = nowMs
      if (body?.clientStartedAtMs !== undefined) {
        const candidateMs = Number(body.clientStartedAtMs)
        if (Number.isFinite(candidateMs) && Math.abs(nowMs - candidateMs) <= 60_000) {
          startedAtMs = candidateMs
        }
      }

      const expectedEndAtMs = startedAtMs + targetSeconds * 1000
      const { businessDate, shiftPeriod } = resolveBeanBusinessContext(startedAtMs)

      const { data: existingActiveRows } = await supabaseAdmin
        .from('bean_cooking_logs')
        .select(BEAN_LOG_COLUMNS)
        .eq('store_id', numericStoreId)
        .eq('product_key', productKey)
        .in('status', ['RUNNING', 'ALARMING'])
        .order('started_at', { ascending: false })
        .limit(1)
      const existingActive = Array.isArray(existingActiveRows) ? existingActiveRows[0] || null : null

      if (existingActive) {
        const existingStartMs = new Date(existingActive.started_at).getTime()
        if (
          existingActive.product_key === productKey &&
          Math.abs(existingStartMs - startedAtMs) <= 5000
        ) {
          return NextResponse.json({
            success: true,
            idempotent: true,
            log: existingActive,
            session: dbLogRowToActiveSession(existingActive, nowMs),
          })
        }

        return NextResponse.json(
          {
            error: `El cronómetro ${channelId} ya tiene una cocción activa en esta sucursal.`,
            code: 'CHANNEL_BUSY',
            existingSession: dbLogRowToActiveSession(existingActive, nowMs),
          },
          { status: 409 }
        )
      }

      const { data: inserted, error: insertErr } = await supabaseAdmin
        .from('bean_cooking_logs')
        .insert({
          store_id: numericStoreId,
          business_date: businessDate,
          shift_period: shiftPeriod,
          channel_id: channelId,
          product_key: productKey,
          target_seconds: targetSeconds,
          started_at: new Date(startedAtMs).toISOString(),
          expected_end_at: new Date(expectedEndAtMs).toISOString(),
          status: 'RUNNING',
          overtime_seconds: 0,
          started_by: actorLabel,
          updated_at: new Date(nowMs).toISOString(),
        })
        .select(BEAN_LOG_COLUMNS)
        .single()

      if (insertErr) {
        const isUniqueViolation =
          insertErr.code === '23505' || /duplicate key/i.test(String(insertErr.message || ''))
        if (isUniqueViolation) {
          const { data: raceRows } = await supabaseAdmin
            .from('bean_cooking_logs')
            .select(BEAN_LOG_COLUMNS)
            .eq('store_id', numericStoreId)
            .eq('product_key', productKey)
            .in('status', ['RUNNING', 'ALARMING'])
            .order('started_at', { ascending: false })
            .limit(1)
          const raceRow = Array.isArray(raceRows) ? raceRows[0] || null : null
          if (raceRow) {
            const raceStartMs = new Date(raceRow.started_at).getTime()
            if (Math.abs(raceStartMs - startedAtMs) <= 5000) {
              return NextResponse.json({
                success: true,
                idempotent: true,
                log: raceRow,
                session: dbLogRowToActiveSession(raceRow, nowMs),
              })
            }
            return NextResponse.json(
              {
                error: `El cronómetro ${channelId} ya tiene una cocción activa en esta sucursal.`,
                code: 'CHANNEL_BUSY',
                existingSession: dbLogRowToActiveSession(raceRow, nowMs),
              },
              { status: 409 }
            )
          }
          return NextResponse.json(
            {
              error: `El cronómetro ${channelId} ya tiene una cocción activa en esta sucursal.`,
              code: 'CHANNEL_BUSY',
            },
            { status: 409 }
          )
        }
        console.error('[bean-timer] Error iniciando cronómetro:', insertErr)
        return NextResponse.json({ error: insertErr.message }, { status: 500 })
      }

      return NextResponse.json({
        success: true,
        log: inserted,
        session: dbLogRowToActiveSession(inserted, nowMs),
      })
    }

    if (action === 'ALARM_TRIGGERED') {
      const channelId = body?.channelId
      const logId = body?.logId ? String(body.logId) : null

      if (!logId && !isValidBeanChannelId(channelId)) {
        return NextResponse.json({ error: 'Se requiere logId o channelId válido' }, { status: 400 })
      }

      let query = supabaseAdmin
        .from('bean_cooking_logs')
        .select(BEAN_LOG_COLUMNS)
        .eq('store_id', numericStoreId)
        .in('status', ['RUNNING', 'ALARMING'])

      query = logId
        ? query.eq('id', logId)
        : query.eq('product_key', getProductForChannel(channelId))
      const { data: activeRow } = await query.maybeSingle()

      if (!activeRow) {
        return NextResponse.json({ success: true, skipped: true })
      }

      if (activeRow.status === 'ALARMING' && activeRow.alarm_triggered_at) {
        return NextResponse.json({
          success: true,
          log: activeRow,
          session: dbLogRowToActiveSession(activeRow, nowMs),
        })
      }

      const expectedEndMs = new Date(activeRow.expected_end_at).getTime()
      const triggerIso = new Date(
        Number.isFinite(expectedEndMs) ? Math.max(expectedEndMs, nowMs) : nowMs
      ).toISOString()

      const { data: updated, error: updErr } = await supabaseAdmin
        .from('bean_cooking_logs')
        .update({
          status: 'ALARMING',
          alarm_triggered_at: activeRow.alarm_triggered_at || triggerIso,
          updated_at: new Date(nowMs).toISOString(),
        })
        .eq('id', activeRow.id)
        .eq('store_id', numericStoreId)
        .select(BEAN_LOG_COLUMNS)
        .single()

      if (updErr) {
        return NextResponse.json({ error: updErr.message }, { status: 500 })
      }

      return NextResponse.json({
        success: true,
        log: updated,
        session: dbLogRowToActiveSession(updated, nowMs),
      })
    }

    if (action === 'COMPLETE' || action === 'CANCEL') {
      const channelId = body?.channelId
      const logId = body?.logId ? String(body.logId) : null

      if (!logId && !isValidBeanChannelId(channelId)) {
        return NextResponse.json({ error: 'Se requiere logId o channelId válido' }, { status: 400 })
      }

      let query = supabaseAdmin
        .from('bean_cooking_logs')
        .select(BEAN_LOG_COLUMNS)
        .eq('store_id', numericStoreId)
        .in('status', ['RUNNING', 'ALARMING'])

      query = logId
        ? query.eq('id', logId)
        : query.eq('product_key', getProductForChannel(channelId))
      const { data: activeRows } = await query.order('started_at', { ascending: false }).limit(1)
      const activeRow = Array.isArray(activeRows) ? activeRows[0] || null : null

      if (!activeRow) {
        return NextResponse.json({ success: true, alreadyClosed: true })
      }

      const expectedEndMs = new Date(activeRow.expected_end_at).getTime()
      const isComplete = action === 'COMPLETE'
      const overtimeSeconds =
        isComplete && Number.isFinite(expectedEndMs) && nowMs > expectedEndMs
          ? Math.max(0, Math.floor((nowMs - expectedEndMs) / 1000))
          : 0

      const alarmTriggeredIso =
        activeRow.alarm_triggered_at ||
        (isComplete && Number.isFinite(expectedEndMs) && nowMs >= expectedEndMs
          ? activeRow.expected_end_at
          : null)

      const { data: closedRows, error: closeErr } = await supabaseAdmin
        .from('bean_cooking_logs')
        .update({
          status: isComplete ? 'COMPLETED' : 'CANCELLED',
          alarm_triggered_at: alarmTriggeredIso,
          completed_at: new Date(nowMs).toISOString(),
          overtime_seconds: overtimeSeconds,
          completed_by: actorLabel,
          updated_at: new Date(nowMs).toISOString(),
        })
        .eq('id', activeRow.id)
        .eq('store_id', numericStoreId)
        .in('status', ['RUNNING', 'ALARMING'])
        .select(BEAN_LOG_COLUMNS)

      if (closeErr) {
        console.error('[bean-timer] Error cerrando cocción:', closeErr)
        return NextResponse.json({ error: closeErr.message }, { status: 500 })
      }
      const closedRow = Array.isArray(closedRows) ? closedRows[0] || null : null
      if (!closedRow) {
        return NextResponse.json({ success: true, alreadyClosed: true })
      }

      return NextResponse.json({
        success: true,
        log: closedRow,
      })
    }

    return NextResponse.json({ error: `Acción no soportada: ${action}` }, { status: 400 })
  } catch (err: any) {
    console.error('[bean-timer] POST exception:', err)
    return NextResponse.json(
      { error: err?.message || 'Error interno del servidor' },
      { status: 500 }
    )
  }
}

export async function PUT(request: NextRequest) {
  try {
    const user = await getServerUser(request)
    if (!user) {
      return NextResponse.json({ error: 'Sesión requerida' }, { status: 401 })
    }

    const body = await request.json()
    const mode = String(body?.mode || '').trim().toUpperCase()
    const isChampBatchTabletMode = mode === 'CHAMPURRADO_BATCH_TIMES'

    if (!isChampBatchTabletMode && !canRoleEditTimerPresets(user.role)) {
      return NextResponse.json(
        { error: 'Solo Manager, Asistente, Supervisor o Admin puede editar los tiempos.' },
        { status: 403 }
      )
    }

    const rawStoreId = body?.storeId ?? body?.storeCode ?? user.store_id
    if (!rawStoreId) {
      return NextResponse.json({ error: 'Parámetro storeId requerido' }, { status: 400 })
    }

    const auth = await authorizeStoreScope(user, String(rawStoreId), supabaseAdmin, {
      action: 'complete_checklist',
    })
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.error || 'Sin acceso a esta sucursal' }, { status: auth.status })
    }

    const numericStoreId = auth.canonicalNumericId ?? Number(rawStoreId)
    if (!Number.isFinite(numericStoreId) || numericStoreId <= 0) {
      return NextResponse.json({ error: 'Sucursal inválida' }, { status: 400 })
    }

    const existingPresets = await loadAuthoritativePresetsForStore(numericStoreId, true)
    const updatedBy = user.email || user.name || 'cocina'
    const nowIso = new Date().toISOString()

    if (isChampBatchTabletMode) {
      const minSec = MIN_CHAMPURRADO_TABLET_MINUTES * 60
      const maxSec = MAX_CHAMPURRADO_TABLET_MINUTES * 60
      const c1 = Number(body?.CHAMPURRADO ?? body?.bag1Seconds ?? (body?.bag1Minutes !== undefined ? Number(body.bag1Minutes) * 60 : NaN))
      const c2 = Number(body?.CHAMPURRADO_2 ?? body?.bag2Seconds ?? (body?.bag2Minutes !== undefined ? Number(body.bag2Minutes) * 60 : NaN))
      const c3 = Number(body?.CHAMPURRADO_3 ?? body?.bag3Seconds ?? (body?.bag3Minutes !== undefined ? Number(body.bag3Minutes) * 60 : NaN))

      const champValues = [c1, c2, c3]
      const invalidChamp = champValues.some(
        (v) => !Number.isFinite(v) || Math.round(v) < minSec || Math.round(v) > maxSec
      )
      if (invalidChamp) {
        return NextResponse.json(
          {
            error: `Los tiempos de Champurrado deben estar entre ${MIN_CHAMPURRADO_TABLET_MINUTES} y ${MAX_CHAMPURRADO_TABLET_MINUTES} minutos.`,
          },
          { status: 400 }
        )
      }

      const sec1 = Math.round(c1)
      const sec2 = Math.round(c2)
      const sec3 = Math.round(c3)

      const { error: storeErr } = await supabaseAdmin.from('bean_timer_store_presets').upsert(
        [
          {
            store_id: numericStoreId,
            product_key: 'CHAMPURRADO',
            duration_seconds: sec1,
            updated_by: updatedBy,
            updated_at: nowIso,
          },
          {
            store_id: numericStoreId,
            product_key: 'CHAMPURRADO_2',
            duration_seconds: sec2,
            updated_by: updatedBy,
            updated_at: nowIso,
          },
          {
            store_id: numericStoreId,
            product_key: 'CHAMPURRADO_3',
            duration_seconds: sec3,
            updated_by: updatedBy,
            updated_at: nowIso,
          },
        ],
        { onConflict: 'store_id,product_key' }
      )

      if (storeErr) {
        console.error('[bean-timer] Error guardando tiempos 1/2/3 bolsas de Champurrado:', storeErr)
        return NextResponse.json({ error: storeErr.message }, { status: 500 })
      }

      const updatedPresets: BeanTimerPresetMap = {
        ...existingPresets,
        CHAMPURRADO: sec1,
        CHAMPURRADO_2: sec2,
        CHAMPURRADO_3: sec3,
      }
      storePresetsRamCache.set(numericStoreId, { at: Date.now(), presets: updatedPresets })

      return NextResponse.json({
        success: true,
        storeId: numericStoreId,
        presets: updatedPresets,
      })
    }

    const rawMolidos = Number(body?.FRIJOLES_MOLIDOS ?? body?.frijolesMolidosSeconds)
    const rawOlla = Number(body?.FRIJOLES_OLLA ?? body?.frijolesOllaSeconds)
    const rawChampurrado = Number(body?.CHAMPURRADO ?? body?.champurradoSeconds)
    const rawChampurrado2 =
      body?.CHAMPURRADO_2 !== undefined || body?.champurrado2Seconds !== undefined
        ? Number(body?.CHAMPURRADO_2 ?? body?.champurrado2Seconds)
        : existingPresets.CHAMPURRADO_2
    const rawChampurrado3 =
      body?.CHAMPURRADO_3 !== undefined || body?.champurrado3Seconds !== undefined
        ? Number(body?.CHAMPURRADO_3 ?? body?.champurrado3Seconds)
        : existingPresets.CHAMPURRADO_3

    const valuesToValidate = [rawMolidos, rawOlla, rawChampurrado, rawChampurrado2, rawChampurrado3]
    const anyInvalid = valuesToValidate.some(
      (v) => !Number.isFinite(v) || Math.round(v) < MIN_BEAN_PRESET_SECONDS || Math.round(v) > MAX_BEAN_PRESET_SECONDS
    )

    if (anyInvalid) {
      return NextResponse.json(
        {
          error: `Los tiempos deben estar entre ${MIN_BEAN_PRESET_SECONDS} segundos y ${MAX_BEAN_PRESET_SECONDS} segundos.`,
        },
        { status: 400 }
      )
    }

    const molidosSeconds = Math.round(rawMolidos)
    const ollaSeconds = Math.round(rawOlla)
    const champurradoSeconds = Math.round(rawChampurrado)
    const champurrado2Seconds = Math.round(rawChampurrado2)
    const champurrado3Seconds = Math.round(rawChampurrado3)

    const { error: storeErr } = await supabaseAdmin.from('bean_timer_store_presets').upsert(
      [
        {
          store_id: numericStoreId,
          product_key: 'FRIJOLES_MOLIDOS',
          duration_seconds: molidosSeconds,
          updated_by: updatedBy,
          updated_at: nowIso,
        },
        {
          store_id: numericStoreId,
          product_key: 'FRIJOLES_OLLA',
          duration_seconds: ollaSeconds,
          updated_by: updatedBy,
          updated_at: nowIso,
        },
        {
          store_id: numericStoreId,
          product_key: 'CHAMPURRADO',
          duration_seconds: champurradoSeconds,
          updated_by: updatedBy,
          updated_at: nowIso,
        },
        {
          store_id: numericStoreId,
          product_key: 'CHAMPURRADO_2',
          duration_seconds: champurrado2Seconds,
          updated_by: updatedBy,
          updated_at: nowIso,
        },
        {
          store_id: numericStoreId,
          product_key: 'CHAMPURRADO_3',
          duration_seconds: champurrado3Seconds,
          updated_by: updatedBy,
          updated_at: nowIso,
        },
      ],
      { onConflict: 'store_id,product_key' }
    )

    if (storeErr) {
      console.error('[bean-timer] Error actualizando presets por tienda:', storeErr)
      return NextResponse.json({ error: storeErr.message }, { status: 500 })
    }

    const updatedPresets: BeanTimerPresetMap = {
      FRIJOLES_MOLIDOS: molidosSeconds,
      FRIJOLES_OLLA: ollaSeconds,
      CHAMPURRADO: champurradoSeconds,
      CHAMPURRADO_2: champurrado2Seconds,
      CHAMPURRADO_3: champurrado3Seconds,
    }
    storePresetsRamCache.set(numericStoreId, { at: Date.now(), presets: updatedPresets })

    return NextResponse.json({
      success: true,
      storeId: numericStoreId,
      presets: updatedPresets,
    })
  } catch (err: any) {
    console.error('[bean-timer] PUT exception:', err)
    return NextResponse.json(
      { error: err?.message || 'Error interno del servidor' },
      { status: 500 }
    )
  }
}
