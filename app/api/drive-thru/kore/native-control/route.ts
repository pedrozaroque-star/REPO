/**
 * @module api/drive-thru/kore/native-control
 * @description Control remoto 1-clic (En Vivo Torre 1 vs. Modo Shadow) para el servicio nativo Windows 11
 *   `TEG-KoreNative` instalado en el Mini PC de Drive-Thru (`remote_fleet_devices.device_role = 'drivethru_audio_pc'`).
 *
 * @businessRules
 * - Autenticación y autorización estricta vía `authorizePhoneModuleRequest(request, { permission: 'simulate', targetStoreId })`
 *   + `KORE_SIM_ALLOWED_ROLES` (Admin, Supervisor, Manager/General Manager acotado a su sucursal).
 * - Persistido en `remote_fleet_devices.desired_config.koreNativeMode` (`'live' | 'shadow-only'`) para que la Mini PC
 *   conserve el modo seleccionado incluso tras reinicios de Windows, sin tocar tablas ni columnas generadas.
 * - Al cambiar el modo vía `POST`, emite un Broadcast HTTP instantáneo (`< 300 ms`) al canal Supabase Realtime
 *   `kore-dt-live:store-{storeId}:lane-{1|2}` (`action: 'set_live' | 'set_shadow'`), para que `TEG-KoreNative`
 *   encienda o silencie la bocina de Torre 1 al instante sin reiniciar el proceso ni perder grabaciones `dt-shadow`.
 * - Protección `ci_small`: proyecciones escalares explícitas (cero `SELECT *`), rate-limit en `POST`,
 *   y `AbortSignal.timeout(3_000)` en el Broadcast HTTP.
 *
 * @dataFlow
 * - `GET ?storeId=6` -> lee `stores` + `remote_fleet_devices` (`drivethru_audio_pc`) -> estado en línea y modo actual.
 * - `POST { storeId, laneNum?, mode }` -> actualiza `remote_fleet_devices.desired_config` -> Broadcast Realtime -> `TEG-KoreNative`.
 *
 * @notes
 * - `online` se considera `true` cuando `last_heartbeat_at` tiene `<= 180 s` (3 minutos).
 * - Si `koreNativeMode` aún no existe en `desired_config`, el valor seguro por defecto es `'shadow-only'`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { authorizePhoneModuleRequest, type PhoneAuthorizedUser } from '@/lib/phone-agent-access'
import { supabaseAdmin } from '@/lib/supabase'
import { KORE_SIM_ALLOWED_ROLES } from '@/lib/drive-thru-kore'
import {
  buildKoreLiveLaneChannelName,
  KORE_LIVE_BROADCAST_EVENT_CONTROL,
  type KoreLiveControlPayload,
  type KoreLiveLaneNumber,
} from '@/lib/kore-live-broadcast'

export const dynamic = 'force-dynamic'
export const maxDuration = 15

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }
const ONLINE_THRESHOLD_MS = 180_000
const POST_RATE_LIMIT = 20
const POST_RATE_WINDOW_MS = 60_000
const postRateBuckets = new Map<string, number[]>()

type NativeMode = 'live' | 'shadow-only'

interface FleetDeviceRow {
  id: string
  store_code: string
  display_name: string | null
  enrollment_status: string | null
  last_heartbeat_at: string | null
  desired_config: Record<string, unknown> | null
}

interface StoreRow {
  id: number
  code: string
  name: string
}

function jsonError(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: NO_STORE_HEADERS })
}

function checkRateLimit(key: string): boolean {
  const now = Date.now()
  const hits = (postRateBuckets.get(key) || []).filter((ts) => now - ts < POST_RATE_WINDOW_MS)
  if (hits.length >= POST_RATE_LIMIT) {
    postRateBuckets.set(key, hits)
    return false
  }
  hits.push(now)
  postRateBuckets.set(key, hits)
  return true
}

function parseStoreId(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : /^\d+$/.test(String(raw ?? '').trim()) ? Number(raw) : NaN
  return Number.isInteger(n) && n > 0 ? n : null
}

function normalizeStoreCode(code: string | null | undefined): string {
  return String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
}

function extractNativeMode(desiredConfig: Record<string, unknown> | null | undefined): NativeMode {
  return desiredConfig?.koreNativeMode === 'live' ? 'live' : 'shadow-only'
}

function isHeartbeatOnline(lastHeartbeatAt: string | null | undefined): boolean {
  if (!lastHeartbeatAt) return false
  const ms = Date.parse(lastHeartbeatAt)
  return Number.isFinite(ms) && Date.now() - ms <= ONLINE_THRESHOLD_MS
}

function canAccessStore(user: PhoneAuthorizedUser, storeId: number): boolean {
  return user.isGlobalAdmin || user.allowedStoreIds.includes(storeId)
}

async function authorize(
  request: NextRequest,
  targetStoreId?: number | null
): Promise<{ user?: PhoneAuthorizedUser; response?: NextResponse }> {
  const auth = await authorizePhoneModuleRequest(request, { permission: 'simulate', targetStoreId })
  if (!auth.authorized || !auth.user) {
    return { response: auth.response || jsonError(auth.error || 'No autenticado.', auth.status || 401) }
  }
  if (!KORE_SIM_ALLOWED_ROLES.has(auth.user.role)) {
    return { response: jsonError('Acceso denegado para controlar Kore Drive-Thru.', 403) }
  }
  return { user: auth.user }
}

async function sendRealtimeNativeControlBroadcast(
  storeId: number,
  laneNum: KoreLiveLaneNumber,
  mode: NativeMode
): Promise<boolean> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (!supabaseUrl || !serviceKey) return false

  const channelTopic = buildKoreLiveLaneChannelName(storeId, laneNum)
  const payload: KoreLiveControlPayload = {
    action: mode === 'live' ? 'set_live' : 'set_shadow',
    storeId,
    laneNum,
    requestedAtMs: Date.now(),
  }

  try {
    const res = await fetch(`${supabaseUrl.replace(/\/$/, '')}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(3_000),
      body: JSON.stringify({
        messages: [
          { topic: channelTopic, event: KORE_LIVE_BROADCAST_EVENT_CONTROL, payload },
          { topic: `realtime:${channelTopic}`, event: KORE_LIVE_BROADCAST_EVENT_CONTROL, payload },
        ],
      }),
    })
    return res.ok
  } catch (err) {
    console.warn('[Kore Native Control] Realtime broadcast warning:', err)
    return false
  }
}

export async function GET(request: NextRequest) {
  const rawStoreId = request.nextUrl.searchParams.get('storeId')
  const storeId = rawStoreId ? parseStoreId(rawStoreId) : null
  if (rawStoreId && !storeId) {
    return jsonError('storeId inválido.', 400)
  }

  const { user, response } = await authorize(request, storeId)
  if (response || !user) return response!

  if (storeId && !canAccessStore(user, storeId)) {
    return jsonError('No tienes permiso para consultar esta sucursal.', 403)
  }

  const [{ data: devicesData, error: devErr }, { data: storesData, error: stErr }] = await Promise.all([
    supabaseAdmin
      .from('remote_fleet_devices')
      .select('id, store_code, display_name, enrollment_status, last_heartbeat_at, desired_config')
      .eq('device_role', 'drivethru_audio_pc')
      .eq('enrollment_status', 'enrolled')
      .limit(30),
    supabaseAdmin
      .from('stores')
      .select('id, code, name')
      .limit(30),
  ])

  if (devErr) {
    console.error('[Kore Native Control GET] remote_fleet_devices error:', devErr)
    return jsonError('Error consultando la Mini PC de Drive-Thru.', 500)
  }
  if (stErr) {
    console.error('[Kore Native Control GET] stores error:', stErr)
    return jsonError('Error consultando sucursales.', 500)
  }

  const storesByNormCode = new Map<string, StoreRow>()
  for (const s of (storesData || []) as StoreRow[]) {
    storesByNormCode.set(normalizeStoreCode(s.code), s)
  }

  const availableNativeStores: Array<{
    deviceId: string
    storeId: number
    storeCode: string
    storeName: string
    displayName: string
    online: boolean
    lastHeartbeatAt: string | null
    mode: NativeMode
    updatedAt: string | null
    updatedBy: string | null
  }> = []

  for (const d of (devicesData || []) as FleetDeviceRow[]) {
    const store = storesByNormCode.get(normalizeStoreCode(d.store_code))
    if (!store) continue
    if (!canAccessStore(user, store.id)) continue
    const cfg = (d.desired_config && typeof d.desired_config === 'object' ? d.desired_config : {}) as Record<string, unknown>
    availableNativeStores.push({
      deviceId: d.id,
      storeId: store.id,
      storeCode: store.code,
      storeName: store.name,
      displayName: d.display_name || `${store.name} — Mini PC Drive-Thru`,
      online: isHeartbeatOnline(d.last_heartbeat_at),
      lastHeartbeatAt: d.last_heartbeat_at,
      mode: extractNativeMode(cfg),
      updatedAt: typeof cfg.koreNativeUpdatedAt === 'string' ? cfg.koreNativeUpdatedAt : null,
      updatedBy: typeof cfg.koreNativeUpdatedBy === 'string' ? cfg.koreNativeUpdatedBy : null,
    })
  }

  const currentDevice = storeId
    ? availableNativeStores.find((item) => item.storeId === storeId) || null
    : availableNativeStores[0] || null

  return NextResponse.json(
    {
      device: currentDevice,
      availableNativeStores,
    },
    { headers: NO_STORE_HEADERS }
  )
}

export async function POST(request: NextRequest) {
  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return jsonError('Cuerpo JSON inválido.', 400)
  }

  const storeId = parseStoreId(body.storeId)
  if (!storeId) {
    return jsonError('storeId es obligatorio.', 400)
  }

  const rawMode = String(body.mode || '').trim()
  if (rawMode !== 'live' && rawMode !== 'shadow-only') {
    return jsonError("mode debe ser 'live' o 'shadow-only'.", 400)
  }
  const mode: NativeMode = rawMode
  const laneNum: KoreLiveLaneNumber = body.laneNum === 2 || body.laneNum === '2' ? 2 : 1

  const { user, response } = await authorize(request, storeId)
  if (response || !user) return response!

  if (!canAccessStore(user, storeId)) {
    return jsonError('No tienes permiso para controlar esta sucursal.', 403)
  }

  if (!checkRateLimit(`native-ctrl:${user.id}`)) {
    return jsonError('Demasiados cambios consecutivos. Espera unos segundos.', 429)
  }

  const { data: storeRow, error: stErr } = await supabaseAdmin
    .from('stores')
    .select('id, code, name')
    .eq('id', storeId)
    .maybeSingle()

  if (stErr || !storeRow) {
    return jsonError('Sucursal no encontrada.', 404)
  }

  const targetNormCode = normalizeStoreCode((storeRow as StoreRow).code)
  const { data: candidates, error: devErr } = await supabaseAdmin
    .from('remote_fleet_devices')
    .select('id, store_code, display_name, enrollment_status, last_heartbeat_at, desired_config')
    .eq('device_role', 'drivethru_audio_pc')
    .eq('enrollment_status', 'enrolled')
    .limit(30)

  if (devErr) {
    console.error('[Kore Native Control POST] device lookup error:', devErr)
    return jsonError('Error consultando la Mini PC de Drive-Thru.', 500)
  }

  const device = ((candidates || []) as FleetDeviceRow[]).find(
    (d) => normalizeStoreCode(d.store_code) === targetNormCode
  )
  if (!device) {
    return jsonError('Esta sucursal aún no tiene una Mini PC nativa de Drive-Thru enrolada.', 404)
  }

  const nowIso = new Date().toISOString()
  const actorName = String(user.name || user.email || `User #${user.id}`).trim().slice(0, 100)
  const prevCfg = (device.desired_config && typeof device.desired_config === 'object' ? device.desired_config : {}) as Record<string, unknown>
  const nextCfg: Record<string, unknown> = {
    ...prevCfg,
    koreNativeMode: mode,
    koreNativeUpdatedAt: nowIso,
    koreNativeUpdatedBy: actorName,
  }

  const { error: updErr } = await supabaseAdmin
    .from('remote_fleet_devices')
    .update({ desired_config: nextCfg, updated_at: nowIso })
    .eq('id', device.id)

  if (updErr) {
    console.error('[Kore Native Control POST] update desired_config error:', updErr)
    return jsonError('No se pudo guardar el nuevo modo en base de datos.', 500)
  }

  const broadcastSent = await sendRealtimeNativeControlBroadcast(storeId, laneNum, mode)

  return NextResponse.json(
    {
      ok: true,
      broadcastSent,
      device: {
        deviceId: device.id,
        storeId: (storeRow as StoreRow).id,
        storeCode: (storeRow as StoreRow).code,
        storeName: (storeRow as StoreRow).name,
        displayName: device.display_name || `${(storeRow as StoreRow).name} — Mini PC Drive-Thru`,
        online: isHeartbeatOnline(device.last_heartbeat_at),
        lastHeartbeatAt: device.last_heartbeat_at,
        mode,
        updatedAt: nowIso,
        updatedBy: actorName,
      },
    },
    { headers: NO_STORE_HEADERS }
  )
}
