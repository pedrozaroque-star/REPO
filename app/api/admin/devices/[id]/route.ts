/**
 * @module api/admin/devices/[id]
 * @description Endpoint administrativo por dispositivo individual (`GET` detalle forense + historial
 *              de ingresos, `PATCH` etiqueta/confianza/notas, `DELETE` purga de registro).
 *
 * @businessRules
 * - Acceso exclusivo para administradores activos (`requireActiveAdmin`).
 * - Valida formato UUID antes de tocar PostgreSQL.
 * - Cero `SELECT *`: proyección explícita de columnas.
 * - `PATCH` solo permite editar `custom_label`, `trust_status` (`trusted` | `unverified` | `flagged`)
 *   y `admin_notes`.
 *
 * @dataFlow
 * - `DeviceInspectorModal` -> GET/PATCH/DELETE `/api/admin/devices/[id]` -> `supabaseAdmin` ->
 *   `public.system_devices` + `public.device_access_logs`.
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  applyRevokedDeviceMutationToCache,
  refreshRevokedDevicesCacheNow,
} from '@/lib/auth-server'
import { requireActiveAdmin } from '@/lib/remote-control-server'
import {
  isTrackedDeviceOnline,
  sanitizeCleanString,
  type DeviceTrustStatus,
  type SystemDeviceRow,
} from '@/lib/device-telemetry'

export const dynamic = 'force-dynamic'
export const maxDuration = 20

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ALLOWED_TRUST = new Set<DeviceTrustStatus>(['trusted', 'unverified', 'flagged'])

function getErrorMessage(err: unknown): string | null {
  if (err instanceof Error && err.message) return err.message
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = (err as { message?: unknown }).message
    if (typeof msg === 'string' && msg.trim()) return msg
  }
  return null
}

const DEVICE_DETAIL_COLUMNS = [
  'id',
  'device_uid',
  'fingerprint_hash',
  'custom_label',
  'trust_status',
  'admin_notes',
  'device_category',
  'surface_type',
  'app_mode',
  'device_brand',
  'device_model',
  'os_name',
  'os_version',
  'browser_name',
  'browser_version',
  'cpu_architecture',
  'cpu_cores',
  'device_memory_gb',
  'gpu_renderer',
  'screen_resolution',
  'viewport_size',
  'pixel_ratio',
  'orientation',
  'color_depth',
  'color_scheme',
  'max_touch_points',
  'battery_pct',
  'battery_charging',
  'network_type',
  'network_downlink_mbps',
  'network_rtt_ms',
  'device_language',
  'app_language',
  'timezone',
  'user_agent',
  'last_ip',
  'geo_city',
  'geo_region',
  'geo_country',
  'geo_latitude',
  'geo_longitude',
  'last_user_id',
  'last_user_email',
  'last_user_name',
  'last_user_role',
  'last_user_type',
  'last_store_id',
  'last_store_code',
  'last_store_name',
  'last_path',
  'first_seen_at',
  'last_seen_at',
  'last_login_at',
  'total_sessions',
  'total_logins',
  'known_users',
  'extra_specs',
  'force_logout_after',
  'is_blocked',
  'blocked_reason',
  'revoked_by_email',
  'revoked_at',
  'created_at',
  'updated_at',
].join(', ')

const DEVICE_HISTORY_COLUMNS = [
  'id',
  'device_id',
  'device_uid',
  'session_key',
  'event_type',
  'connected_at',
  'last_active_at',
  'business_date',
  'shift_period',
  'user_id',
  'user_email',
  'user_name',
  'user_role',
  'user_type',
  'store_id',
  'store_code',
  'store_name',
  'surface_type',
  'app_mode',
  'entry_path',
  'last_path',
  'pages_visited',
  'recent_paths',
  'ip_address',
  'geo_city',
  'geo_region',
  'geo_country',
  'device_category',
  'device_brand',
  'device_model',
  'os_name',
  'os_version',
  'browser_name',
  'browser_version',
  'screen_resolution',
  'battery_pct',
  'network_type',
  'timezone',
  'device_language',
  'referrer',
  'user_agent',
  'created_at',
].join(', ')

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireActiveAdmin(request)
  if (!auth.authorized) return auth.response!

  const { id } = await context.params
  if (!id || !UUID_RE.test(id)) {
    return NextResponse.json(
      { success: false, error: 'ID de dispositivo inválido' },
      { status: 400, headers: NO_STORE_HEADERS }
    )
  }

  try {
    const { data: device, error: devErr } = await supabaseAdmin
      .from('system_devices')
      .select(DEVICE_DETAIL_COLUMNS)
      .eq('id', id)
      .maybeSingle()

    if (devErr) throw devErr
    if (!device) {
      return NextResponse.json(
        { success: false, error: 'Dispositivo no encontrado' },
        { status: 404, headers: NO_STORE_HEADERS }
      )
    }

    const { data: history, error: histErr } = await supabaseAdmin
      .from('device_access_logs')
      .select(DEVICE_HISTORY_COLUMNS)
      .eq('device_id', id)
      .order('connected_at', { ascending: false })
      .limit(100)

    if (histErr) throw histErr

    const typedDevice = device as unknown as SystemDeviceRow
    return NextResponse.json(
      {
        success: true,
        device: {
          ...typedDevice,
          is_online: isTrackedDeviceOnline(typedDevice.last_seen_at),
        },
        history: history || [],
      },
      { headers: NO_STORE_HEADERS }
    )
  } catch (err: unknown) {
    const errMsg = getErrorMessage(err)
    console.error('❌ [api/admin/devices/[id]] GET error:', errMsg || err)
    return NextResponse.json(
      { success: false, error: errMsg || 'Error consultando dispositivo' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireActiveAdmin(request)
  if (!auth.authorized) return auth.response!

  const { id } = await context.params
  if (!id || !UUID_RE.test(id)) {
    return NextResponse.json(
      { success: false, error: 'ID de dispositivo inválido' },
      { status: 400, headers: NO_STORE_HEADERS }
    )
  }

  try {
    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { success: false, error: 'Body JSON inválido' },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    const updates: {
      updated_at: string
      custom_label?: string | null
      admin_notes?: string | null
      trust_status?: DeviceTrustStatus
    } = {
      updated_at: new Date().toISOString(),
    }

    if ('custom_label' in body) {
      updates.custom_label = sanitizeCleanString(body.custom_label, 80)
    }
    if ('admin_notes' in body) {
      updates.admin_notes = sanitizeCleanString(body.admin_notes, 500)
    }
    if ('trust_status' in body) {
      const candidate = String(body.trust_status || '').trim().toLowerCase() as DeviceTrustStatus
      if (!ALLOWED_TRUST.has(candidate)) {
        return NextResponse.json(
          { success: false, error: 'trust_status inválido (trusted | unverified | flagged)' },
          { status: 400, headers: NO_STORE_HEADERS }
        )
      }
      updates.trust_status = candidate
    }

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('system_devices')
      .update(updates)
      .eq('id', id)
      .select(DEVICE_DETAIL_COLUMNS)
      .maybeSingle()

    if (updErr) throw updErr
    if (!updated) {
      return NextResponse.json(
        { success: false, error: 'Dispositivo no encontrado' },
        { status: 404, headers: NO_STORE_HEADERS }
      )
    }

    const typedUpdated = updated as unknown as SystemDeviceRow
    return NextResponse.json(
      {
        success: true,
        device: {
          ...typedUpdated,
          is_online: isTrackedDeviceOnline(typedUpdated.last_seen_at),
        },
      },
      { headers: NO_STORE_HEADERS }
    )
  } catch (err: unknown) {
    const errMsg = getErrorMessage(err)
    console.error('❌ [api/admin/devices/[id]] PATCH error:', errMsg || err)
    return NextResponse.json(
      { success: false, error: errMsg || 'Error actualizando dispositivo' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireActiveAdmin(request)
  if (!auth.authorized) return auth.response!

  const { id } = await context.params
  if (!id || !UUID_RE.test(id)) {
    return NextResponse.json(
      { success: false, error: 'ID de dispositivo inválido' },
      { status: 400, headers: NO_STORE_HEADERS }
    )
  }

  try {
    const { data: deleted, error: delErr } = await supabaseAdmin
      .from('system_devices')
      .delete()
      .eq('id', id)
      .select('id, device_uid')
      .maybeSingle()

    if (delErr) throw delErr
    if (!deleted) {
      return NextResponse.json(
        { success: false, error: 'Dispositivo no encontrado' },
        { status: 404, headers: NO_STORE_HEADERS }
      )
    }

    applyRevokedDeviceMutationToCache([{ deviceUid: deleted.device_uid, remove: true }])
    await refreshRevokedDevicesCacheNow()

    return NextResponse.json({ success: true, deletedId: deleted.id }, { headers: NO_STORE_HEADERS })
  } catch (err: unknown) {
    const errMsg = getErrorMessage(err)
    console.error('❌ [api/admin/devices/[id]] DELETE error:', errMsg || err)
    return NextResponse.json(
      { success: false, error: errMsg || 'Error eliminando dispositivo' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}
