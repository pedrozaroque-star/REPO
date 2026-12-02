/**
 * @module api/admin/devices/revoke
 * @description Endpoint administrativo para revocación criptográfica de sesiones (cierre forzado por
 *              dispositivo, por usuario o masivo seguro de staff) y bloqueo/desbloqueo de dispositivos
 *              en el módulo Dispositivos (`/admin/dispositivos`) de Tacos Gavilan.
 *
 * @businessRules
 * - Acceso estrictamente exclusivo para administradores activos (`requireActiveAdmin`).
 * - Soporta 5 modos controlados en `POST`:
 *   1. `device`: Marca `system_devices.force_logout_after = now` en un dispositivo específico.
 *   2. `block_device`: Bloquea el dispositivo (`is_blocked = true`, `trust_status = 'flagged'`,
 *      `force_logout_after = now`). Prohíbe auto-bloquear el dispositivo activo del admin (`400`).
 *   3. `unblock_device`: Restablece acceso (`is_blocked = false`, `blocked_reason = null`).
 *   4. `user`: Revoca todas las sesiones de un usuario (`public.users.sessions_revoked_after = now`
 *      y `force_logout_after = now` en sus dispositivos registrados). Prohíbe auto-revocación (`400`)
 *      y evita filtros `ilike` vulnerables.
 *   5. `bulk_staff`: Cierre forzado masivo seguro con exclusiones permanentes hardcodeadas:
 *      - Dispositivo activo del admin (`callerDeviceUid`) y su propia cuenta (`auth.email`/`userId`).
 *      - Superficies públicas/kiosko (`kiosk`, `tv_menu`, `public_web`, `customer_app`).
 *      - Agentes nativos (`app_mode === 'native_app'`, ej. Watchdog PCs).
 *      - Incluye `staff_panel` por defecto; `store_tablet` solo con `includePrepTablets === true`;
 *        `order_ready_board` solo con `includeOrderReady === true`; filtra `trust_status !== 'trusted'`
 *        cuando `onlyUnverified === true`.
 * - Invalida de inmediato `revokedDevicesCache` y `activeUserStatusCache` para efecto instantáneo.
 * - Protección de servidor: cero `SELECT *`, actualizaciones fragmentadas secuenciales (`<= 150` IDs).
 *
 * @dataFlow
 * - `DeviceInspectorModal` / `/admin/dispositivos` -> POST `/api/admin/devices/revoke` ->
 *   `requireActiveAdmin` -> `supabaseAdmin` (`system_devices`, `users`) -> cache invalidation.
 *
 * @notes
 * - [2026-12-02] Creado junto con migración `20261202150000_device_session_revocation.sql`.
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  applyRevokedDeviceMutationToCache,
  applyUserSessionRevocationToCache,
  extractDeviceUidFromRequest,
  refreshRevokedDevicesCacheNow,
} from '@/lib/auth-server'
import { requireActiveAdmin } from '@/lib/remote-control-server'
import {
  classifyDeviceAccessKind,
  isNonSessionProtectedAccessKind,
  isTrackedDeviceOnline,
  sanitizeCleanString,
  type DeviceAccessKindCandidate,
  type SystemDeviceRow,
} from '@/lib/device-telemetry'

export const dynamic = 'force-dynamic'
export const maxDuration = 20

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UPDATE_CHUNK_SIZE = 150

// Superficies permanentemente blindadas en cierre masivo (JAMÁS se cierran ni se tocan)
const PROTECTED_BULK_SURFACES = new Set([
  'kiosk',
  'tv_menu',
  'public_web',
  'customer_app',
])

const DEVICE_RESPONSE_COLUMNS = [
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

interface BulkRevokeCandidateRow {
  id: string
  device_uid: string | null
  surface_type: string | null
  app_mode: string | null
  browser_name: string | null
  trust_status: string | null
  last_path: string | null
  last_user_id: string | null
  last_user_email: string | null
  last_user_type: string | null
  total_logins: number | null
  known_users: Array<{ id?: string | number | null; email?: string | null }> | null
}

function getErrorMessage(err: unknown): string | null {
  if (err instanceof Error && err.message) return err.message
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = (err as { message?: unknown }).message
    if (typeof msg === 'string' && msg.trim()) return msg
  }
  return null
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size))
  }
  return out
}

function isDeliveryPinTabletDevice(dev: {
  surface_type?: string | null
  last_path?: string | null
}): boolean {
  const surface = String(dev?.surface_type || '').trim().toLowerCase()
  const pathOnly = String(dev?.last_path || '').split(/[?#]/)[0].trim().toLowerCase()
  return (
    surface === 'store_tablet' &&
    (pathOnly.includes('blindaje-delivery') || pathOnly.startsWith('/tablet/blindaje-delivery'))
  )
}

export async function POST(request: Request) {
  const auth = await requireActiveAdmin(request)
  if (!auth.authorized) {
    return auth.response!
  }

  try {
    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json(
        { success: false, error: 'Payload JSON inválido' },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    const mode = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : ''
    const callerDeviceUid = extractDeviceUidFromRequest(request)
    const callerEmail = String(auth.email || '').trim().toLowerCase()
    const callerUserId = String(auth.userId || '').trim()
    const revokedByEmail = callerEmail || auth.email || 'admin@tacosgavilan.com'
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const cleanReason = sanitizeCleanString(body.reason, 240)

    // =========================================================================
    // 1. MODE: 'device' — Force logout on a single device (refuses self & exempt surfaces)
    // =========================================================================
    if (mode === 'device') {
      const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
      if (!UUID_RE.test(deviceId)) {
        return NextResponse.json(
          { success: false, error: 'ID de dispositivo inválido' },
          { status: 400, headers: NO_STORE_HEADERS }
        )
      }

      const { data: target, error: findErr } = await supabaseAdmin
        .from('system_devices')
        .select(
          'id, device_uid, surface_type, app_mode, browser_name, last_path, last_user_email, last_user_type, total_logins'
        )
        .eq('id', deviceId)
        .maybeSingle()

      if (findErr) throw findErr
      if (!target) {
        return NextResponse.json(
          { success: false, error: 'Dispositivo no encontrado' },
          { status: 404, headers: NO_STORE_HEADERS }
        )
      }

      if (callerDeviceUid && target.device_uid === callerDeviceUid) {
        return NextResponse.json(
          {
            success: false,
            error: 'No puedes forzar el cierre de sesión de tu propio dispositivo activo.',
          },
          { status: 400, headers: NO_STORE_HEADERS }
        )
      }

      const targetKind = classifyDeviceAccessKind(target as DeviceAccessKindCandidate)
      if (isNonSessionProtectedAccessKind(targetKind)) {
        return NextResponse.json(
          {
            success: false,
            error:
              'Este dispositivo corresponde a una pantalla pública, kiosko exento, tableta PIN, app cliente o agente Watchdog sin sesión de personal.',
          },
          { status: 400, headers: NO_STORE_HEADERS }
        )
      }

      const { data: updated, error: updErr } = await supabaseAdmin
        .from('system_devices')
        .update({
          force_logout_after: nowIso,
          revoked_by_email: revokedByEmail,
          revoked_at: nowIso,
          updated_at: nowIso,
        })
        .eq('id', deviceId)
        .select(DEVICE_RESPONSE_COLUMNS)
        .maybeSingle()

      if (updErr) throw updErr
      if (!updated) {
        return NextResponse.json(
          { success: false, error: 'Dispositivo no encontrado' },
          { status: 404, headers: NO_STORE_HEADERS }
        )
      }

      applyRevokedDeviceMutationToCache([{ deviceUid: target.device_uid, forceLogoutAfterMs: nowMs }])
      await refreshRevokedDevicesCacheNow()

      const typedDev = updated as unknown as SystemDeviceRow
      return NextResponse.json(
        {
          success: true,
          mode: 'device',
          deviceId,
          revokedAt: nowIso,
          device: {
            ...typedDev,
            is_online: isTrackedDeviceOnline(typedDev.last_seen_at),
          },
        },
        { headers: NO_STORE_HEADERS }
      )
    }

    // =========================================================================
    // 2. MODE: 'block_device' — Block a single device (refuses self & exempt surfaces)
    // =========================================================================
    if (mode === 'block_device') {
      const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
      if (!UUID_RE.test(deviceId)) {
        return NextResponse.json(
          { success: false, error: 'ID de dispositivo inválido' },
          { status: 400, headers: NO_STORE_HEADERS }
        )
      }

      const { data: target, error: findErr } = await supabaseAdmin
        .from('system_devices')
        .select(
          'id, device_uid, surface_type, app_mode, browser_name, last_path, last_user_email, last_user_type, total_logins'
        )
        .eq('id', deviceId)
        .maybeSingle()

      if (findErr) throw findErr
      if (!target) {
        return NextResponse.json(
          { success: false, error: 'Dispositivo no encontrado' },
          { status: 404, headers: NO_STORE_HEADERS }
        )
      }

      if (callerDeviceUid && target.device_uid === callerDeviceUid) {
        return NextResponse.json(
          {
            success: false,
            error: 'No puedes bloquear tu propio dispositivo activo.',
          },
          { status: 400, headers: NO_STORE_HEADERS }
        )
      }

      const targetKind = classifyDeviceAccessKind(target as DeviceAccessKindCandidate)
      if (isNonSessionProtectedAccessKind(targetKind)) {
        return NextResponse.json(
          {
            success: false,
            error:
              'No se puede bloquear una pantalla pública, kiosko exento, tableta PIN, app cliente o agente Watchdog desde este control.',
          },
          { status: 400, headers: NO_STORE_HEADERS }
        )
      }

      const { data: updated, error: updErr } = await supabaseAdmin
        .from('system_devices')
        .update({
          is_blocked: true,
          blocked_reason: cleanReason,
          trust_status: 'flagged',
          force_logout_after: nowIso,
          revoked_by_email: revokedByEmail,
          revoked_at: nowIso,
          updated_at: nowIso,
        })
        .eq('id', deviceId)
        .select(DEVICE_RESPONSE_COLUMNS)
        .maybeSingle()

      if (updErr) throw updErr

      applyRevokedDeviceMutationToCache([
        { deviceUid: target.device_uid, isBlocked: true, forceLogoutAfterMs: nowMs },
      ])
      await refreshRevokedDevicesCacheNow()

      const typedDev = updated as unknown as SystemDeviceRow | null
      return NextResponse.json(
        {
          success: true,
          mode: 'block_device',
          deviceId,
          revokedAt: nowIso,
          device: typedDev
            ? {
                ...typedDev,
                is_online: isTrackedDeviceOnline(typedDev.last_seen_at),
              }
            : null,
        },
        { headers: NO_STORE_HEADERS }
      )
    }

    // =========================================================================
    // 3. MODE: 'unblock_device' — Unblock a previously blocked device
    // =========================================================================
    if (mode === 'unblock_device') {
      const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
      if (!UUID_RE.test(deviceId)) {
        return NextResponse.json(
          { success: false, error: 'ID de dispositivo inválido' },
          { status: 400, headers: NO_STORE_HEADERS }
        )
      }

      const { data: updated, error: updErr } = await supabaseAdmin
        .from('system_devices')
        .update({
          is_blocked: false,
          blocked_reason: null,
          updated_at: nowIso,
        })
        .eq('id', deviceId)
        .select(DEVICE_RESPONSE_COLUMNS)
        .maybeSingle()

      if (updErr) throw updErr
      if (!updated) {
        return NextResponse.json(
          { success: false, error: 'Dispositivo no encontrado' },
          { status: 404, headers: NO_STORE_HEADERS }
        )
      }

      const typedDev = updated as unknown as SystemDeviceRow
      applyRevokedDeviceMutationToCache([
        { deviceUid: String(typedDev.device_uid || ''), isBlocked: false },
      ])
      await refreshRevokedDevicesCacheNow()

      return NextResponse.json(
        {
          success: true,
          mode: 'unblock_device',
          deviceId,
          device: {
            ...typedDev,
            is_online: isTrackedDeviceOnline(typedDev.last_seen_at),
          },
        },
        { headers: NO_STORE_HEADERS }
      )
    }

    // =========================================================================
    // 4. MODE: 'user' — Revoke all sessions for a specific user across devices
    // =========================================================================
    if (mode === 'user') {
      const rawUserId =
        body.userId !== undefined && body.userId !== null
          ? sanitizeCleanString(String(body.userId), 80)
          : null
      const rawUserEmail = sanitizeCleanString(body.userEmail, 160)?.toLowerCase() || null

      if (!rawUserId && !rawUserEmail) {
        return NextResponse.json(
          { success: false, error: 'Se requiere userId o userEmail para revocar sesiones del usuario.' },
          { status: 400, headers: NO_STORE_HEADERS }
        )
      }

      if (
        (rawUserEmail && callerEmail && rawUserEmail === callerEmail) ||
        (rawUserId && callerUserId && rawUserId === callerUserId)
      ) {
        return NextResponse.json(
          { success: false, error: 'No puedes revocar tu propia cuenta activa.' },
          { status: 400, headers: NO_STORE_HEADERS }
        )
      }

      // Resolver registro en public.users sin usar ilike vulnerable; si vienen ID y email, exigir paridad exacta
      let resolvedDbUser: { id: number; email: string } | null = null
      if (rawUserId && /^\d+$/.test(rawUserId)) {
        const { data, error } = await supabaseAdmin
          .from('users')
          .select('id, email')
          .eq('id', Number(rawUserId))
          .maybeSingle()
        if (error) throw error
        if (data) {
          const dbEmailLower = String(data.email || '').trim().toLowerCase()
          if (!rawUserEmail || dbEmailLower === rawUserEmail) {
            resolvedDbUser = { id: Number(data.id), email: dbEmailLower }
          }
        }
      }

      if (!resolvedDbUser && rawUserEmail) {
        const { data: exactRow, error: exactErr } = await supabaseAdmin
          .from('users')
          .select('id, email')
          .eq('email', rawUserEmail)
          .maybeSingle()
        if (exactErr) throw exactErr
        if (exactRow) {
          resolvedDbUser = {
            id: Number(exactRow.id),
            email: String(exactRow.email || '').trim().toLowerCase(),
          }
        } else {
          // Fallback exacto case-insensitive en JS (cero comodines ilike)
          const { data: allUsers, error: listErr } = await supabaseAdmin
            .from('users')
            .select('id, email')
            .order('id', { ascending: true })
            .limit(1000)
          if (listErr) throw listErr
          const match = (allUsers || []).find(
            (u) => String(u.email || '').trim().toLowerCase() === rawUserEmail
          )
          if (match) {
            resolvedDbUser = {
              id: Number(match.id),
              email: String(match.email || '').trim().toLowerCase(),
            }
          }
        }
      }

      const effectiveEmail = resolvedDbUser?.email || rawUserEmail
      const effectiveUserId = resolvedDbUser ? String(resolvedDbUser.id) : rawUserId

      if (
        (effectiveEmail && callerEmail && effectiveEmail === callerEmail) ||
        (effectiveUserId && callerUserId && effectiveUserId === callerUserId)
      ) {
        return NextResponse.json(
          { success: false, error: 'No puedes revocar tu propia cuenta activa.' },
          { status: 400, headers: NO_STORE_HEADERS }
        )
      }

      let affectedUsers = 0
      if (resolvedDbUser) {
        const { error: userUpdErr } = await supabaseAdmin
          .from('users')
          .update({ sessions_revoked_after: nowIso })
          .eq('id', resolvedDbUser.id)
        if (userUpdErr) throw userUpdErr
        affectedUsers = 1
      }

      // Buscar dispositivos asociados usando coincidencia exacta (cero ilike)
      const matchedDeviceUidById = new Map<string, string>()
      if (effectiveEmail) {
        const { data: devsByEmail, error: devEmailErr } = await supabaseAdmin
          .from('system_devices')
          .select('id, device_uid, surface_type, app_mode, last_path')
          .eq('last_user_email', effectiveEmail)
          .limit(500)
        if (devEmailErr) throw devEmailErr
        for (const d of devsByEmail || []) {
          if (callerDeviceUid && d.device_uid === callerDeviceUid) continue
          if (d.app_mode === 'native_app' || isDeliveryPinTabletDevice(d)) continue
          matchedDeviceUidById.set(d.id, d.device_uid)
        }
      }

      if (effectiveUserId) {
        const { data: devsById, error: devIdErr } = await supabaseAdmin
          .from('system_devices')
          .select('id, device_uid, surface_type, app_mode, last_path')
          .eq('last_user_id', effectiveUserId)
          .limit(500)
        if (devIdErr) throw devIdErr
        for (const d of devsById || []) {
          if (callerDeviceUid && d.device_uid === callerDeviceUid) continue
          if (d.app_mode === 'native_app' || isDeliveryPinTabletDevice(d)) continue
          matchedDeviceUidById.set(d.id, d.device_uid)
        }
      }

      const matchedDeviceIds = Array.from(matchedDeviceUidById.keys())
      for (const idChunk of chunkArray(matchedDeviceIds, UPDATE_CHUNK_SIZE)) {
        const { error: devUpdErr } = await supabaseAdmin
          .from('system_devices')
          .update({
            force_logout_after: nowIso,
            revoked_by_email: revokedByEmail,
            revoked_at: nowIso,
            updated_at: nowIso,
          })
          .in('id', idChunk)
        if (devUpdErr) throw devUpdErr
      }

      applyUserSessionRevocationToCache(effectiveUserId, effectiveEmail, nowMs)
      applyRevokedDeviceMutationToCache(
        Array.from(matchedDeviceUidById.values()).map((uid) => ({
          deviceUid: uid,
          forceLogoutAfterMs: nowMs,
        }))
      )
      await refreshRevokedDevicesCacheNow()

      return NextResponse.json(
        {
          success: true,
          mode: 'user',
          userId: effectiveUserId,
          userEmail: effectiveEmail,
          affectedUsers,
          affectedDevices: matchedDeviceIds.length,
          revokedAt: nowIso,
        },
        { headers: NO_STORE_HEADERS }
      )
    }

    // =========================================================================
    // 5. MODE: 'bulk_staff' — Safe bulk logout with strict protected exclusions
    // =========================================================================
    if (mode === 'bulk_staff') {
      const includeStaff = body.includeStaff !== false
      const includePrepTablets = body.includePrepTablets === true
      const includeOrderReady = body.includeOrderReady === true
      const onlyUnverified = body.onlyUnverified === true

      // Paginación determinista acotada por `id` (evita truncamiento silencioso a 1,000 filas)
      const PAGE_SIZE = 500
      const MAX_PAGES = 10
      const candidates: BulkRevokeCandidateRow[] = []
      for (let pageIdx = 0; pageIdx < MAX_PAGES; pageIdx++) {
        const fromIdx = pageIdx * PAGE_SIZE
        const toIdx = fromIdx + PAGE_SIZE - 1
        const { data: pageRows, error: candErr } = await supabaseAdmin
          .from('system_devices')
          .select(
            'id, device_uid, surface_type, app_mode, browser_name, trust_status, last_path, last_user_id, last_user_email, last_user_type, total_logins, known_users'
          )
          .order('id', { ascending: true })
          .range(fromIdx, toIdx)

        if (candErr) throw candErr
        if (!pageRows || pageRows.length === 0) break
        candidates.push(...(pageRows as unknown as BulkRevokeCandidateRow[]))
        if (pageRows.length < PAGE_SIZE) break
      }

      const matchedDeviceIds: string[] = []
      const matchedDeviceUids: string[] = []
      const affectedEmailSet = new Set<string>()
      // Cuentas activas en tabletas de cocina / Order Ready / dispositivos excluidos NO deben recibir
      // `users.sessions_revoked_after` global para jamás tumbar una tableta 24/7 excluida.
      const protectedEmailsOnExcludedDevices = new Set<string>()
      const protectedUserIdsOnExcludedDevices = new Set<string>()
      let skippedProtected = 0

      const markDeviceAccountsProtectedFromGlobalRevoke = (dev: BulkRevokeCandidateRow) => {
        const email = String(dev.last_user_email || '').trim().toLowerCase()
        const uid =
          dev.last_user_id !== null && dev.last_user_id !== undefined
            ? String(dev.last_user_id).trim()
            : ''
        if (email) protectedEmailsOnExcludedDevices.add(email)
        if (uid) protectedUserIdsOnExcludedDevices.add(uid)
        if (Array.isArray(dev.known_users)) {
          for (const ku of dev.known_users) {
            if (!ku || typeof ku !== 'object') continue
            const kuEmail = String(ku.email || '').trim().toLowerCase()
            const kuId =
              ku.id !== null && ku.id !== undefined ? String(ku.id).trim() : ''
            if (kuEmail) protectedEmailsOnExcludedDevices.add(kuEmail)
            if (kuId) protectedUserIdsOnExcludedDevices.add(kuId)
          }
        }
      }

      for (const dev of candidates) {
        const devUid = String(dev.device_uid || '').trim()
        const devSurface = String(dev.surface_type || '').trim().toLowerCase()
        const devAppMode = String(dev.app_mode || '').trim().toLowerCase()
        const devTrust = String(dev.trust_status || 'unverified').trim().toLowerCase()
        const devEmail = String(dev.last_user_email || '').trim().toLowerCase()
        const devUserId =
          dev.last_user_id !== null && dev.last_user_id !== undefined
            ? String(dev.last_user_id).trim()
            : ''
        const devUserType = String(dev.last_user_type || '').trim().toLowerCase()
        const isDeliveryPin = isDeliveryPinTabletDevice(dev)

        // HARD-CODED PROTECTED EXCLUSIONS (NEVER touched)
        const isProtected =
          Boolean(callerDeviceUid && devUid === callerDeviceUid) ||
          PROTECTED_BULK_SURFACES.has(devSurface) ||
          devAppMode === 'native_app' ||
          isDeliveryPin ||
          devUserType === 'customer' ||
          Boolean(callerEmail && devEmail && devEmail === callerEmail) ||
          Boolean(callerUserId && devUserId && devUserId === callerUserId)

        if (isProtected) {
          skippedProtected += 1
          markDeviceAccountsProtectedFromGlobalRevoke(dev)
          continue
        }

        let includedBySurface = false
        if (devSurface === 'staff_panel' && includeStaff) {
          includedBySurface = true
        } else if (devSurface === 'store_tablet' && includePrepTablets) {
          includedBySurface = true
        } else if (devSurface === 'order_ready_board' && includeOrderReady) {
          includedBySurface = true
        }

        if (!includedBySurface) {
          // Proteger las cuentas usadas en tabletas 24/7 / Order Ready excluidas de revocación global por cuenta
          markDeviceAccountsProtectedFromGlobalRevoke(dev)
          continue
        }

        if (onlyUnverified && devTrust === 'trusted') {
          markDeviceAccountsProtectedFromGlobalRevoke(dev)
          continue
        }

        matchedDeviceIds.push(dev.id)
        if (devUid) matchedDeviceUids.push(devUid)
        if (devEmail && devEmail !== callerEmail) {
          affectedEmailSet.add(devEmail)
        }
      }

      for (const idChunk of chunkArray(matchedDeviceIds, UPDATE_CHUNK_SIZE)) {
        const { error: bulkDevErr } = await supabaseAdmin
          .from('system_devices')
          .update({
            force_logout_after: nowIso,
            revoked_by_email: revokedByEmail,
            revoked_at: nowIso,
            updated_at: nowIso,
          })
          .in('id', idChunk)
        if (bulkDevErr) throw bulkDevErr
      }

      let affectedUsers = 0
      let skippedUsersOnProtectedTablets = 0
      if (!onlyUnverified && includeStaff && affectedEmailSet.size > 0) {
        const { data: userRows, error: usersErr } = await supabaseAdmin
          .from('users')
          .select('id, email')
          .order('id', { ascending: true })
          .limit(1000)
        if (usersErr) throw usersErr

        const targetUsers: Array<{ id: number; email: string }> = []
        for (const u of userRows || []) {
          const uEmail = String(u.email || '').trim().toLowerCase()
          const uIdStr = String(u.id)
          if (!uEmail || uEmail === callerEmail || uIdStr === callerUserId) continue
          if (!affectedEmailSet.has(uEmail)) continue

          if (
            protectedEmailsOnExcludedDevices.has(uEmail) ||
            protectedUserIdsOnExcludedDevices.has(uIdStr)
          ) {
            skippedUsersOnProtectedTablets += 1
            continue
          }

          targetUsers.push({ id: Number(u.id), email: uEmail })
        }

        const targetUserIds = targetUsers.map((u) => u.id)
        for (const userIdChunk of chunkArray(targetUserIds, UPDATE_CHUNK_SIZE)) {
          const { error: bulkUsersErr } = await supabaseAdmin
            .from('users')
            .update({ sessions_revoked_after: nowIso })
            .in('id', userIdChunk)
          if (bulkUsersErr) throw bulkUsersErr
        }

        for (const u of targetUsers) {
          applyUserSessionRevocationToCache(u.id, u.email, nowMs)
        }

        affectedUsers = targetUsers.length
      }

      applyRevokedDeviceMutationToCache(
        matchedDeviceUids.map((uid) => ({ deviceUid: uid, forceLogoutAfterMs: nowMs }))
      )
      await refreshRevokedDevicesCacheNow()

      return NextResponse.json(
        {
          success: true,
          mode: 'bulk_staff',
          affectedDevices: matchedDeviceIds.length,
          affectedUsers,
          skippedProtected,
          skippedUsersOnProtectedTablets,
          revokedAt: nowIso,
        },
        { headers: NO_STORE_HEADERS }
      )
    }

    return NextResponse.json(
      {
        success: false,
        error: 'Modo inválido (device | block_device | unblock_device | user | bulk_staff)',
      },
      { status: 400, headers: NO_STORE_HEADERS }
    )
  } catch (err: unknown) {
    const errMsg = getErrorMessage(err)
    console.error('❌ [api/admin/devices/revoke] POST error:', errMsg || err)
    return NextResponse.json(
      { success: false, error: errMsg || 'Error ejecutando revocación de sesiones' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}
