/**
 * @module api/remote-control/tv-bridge
 * @description Bridge remoto ligero para TVs de Menú Digital (`/tv` y `/t/[screen]/[store]`) de las
 *              15 sucursales de Tacos Gavilan. Auto-registra cada pantalla TV en `remote_fleet_devices`,
 *              reporta la imagen activa y entrega comandos remotos (`refresh_menu`, `reload_page`,
 *              `switch_screen`, `set_blackout`, `show_overlay`, `clear_overlay`).
 *
 * @businessRules
 * - Protegido con `checkRateLimit` por IP y validación estricta de `storeCode` (15 tiendas oficiales) y `screenNumber` (`1..20`).
 * - No interfiere con Vercel Edge CDN de `/api/tv-update` (`s-maxage=300`).
 * - Devuelve el estado persistido de `desired_config` (`blackoutMode`, `overlayMessage`) para que la TV
 *   conserve avisos o modo mantenimiento tras un reinicio.
 *
 * @dataFlow
 * - Pantalla TV (`/tv`) cada 60s -> POST `/api/remote-control/tv-bridge` -> Supabase (`remote_fleet_devices`, `remote_fleet_commands`)
 *   -> `mirrorPassiveStoreDevice()` (cooldown 5 min, omitido si existe cookie `teg_device_id`) -> `system_devices` + `device_access_logs`.
 *
 * @notes
 * - [2026-12-01] Espejo pasivo hacia `/admin/dispositivos` en `action === 'sync'` para Smart TVs 24/7 que aún
 *   no recargan `<DeviceTelemetryTracker />`, protegido por cooldown de 5 min y `skipIfBrowserCookiePresent: true`.
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { checkRateLimit } from '@/lib/auth-server'
import {
  buildDeviceKey,
  getRemoteStoreDisplayName,
  getTvScheduleWindow,
  isPublicRoutableIp,
  normalizeRemoteStoreCode,
  parseHardwareFromWebClient,
  sanitizePlainOverlayText,
  TV_COMMANDS,
  TV_VIEWER_VERSION,
} from '@/lib/remote-control'
import { resolveAutoInternetDevicePhoto } from '@/lib/remote-control-auto-photo'
import {
  extractClientIp,
  truncateCommandOutput,
} from '@/lib/remote-control-server'
import { mirrorPassiveStoreDevice } from '@/lib/device-telemetry-server'

export const dynamic = 'force-dynamic'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ALLOWED_TV_CMD_SET = new Set<string>(TV_COMMANDS)
const IP_STORE_CACHE_TTL_MS = 5 * 60_000
const ipToStoreCache = new Map<string, { storeCode: string | null; expiresAt: number }>()

/**
 * Infiere la sucursal de una TV abierta sin `?store=` (`ALL`) usando la IP pública única
 * reportada por las tabletas o PCs de esa tienda. Solo resuelve cuando la coincidencia es 100% unívoca.
 */
async function resolveStoreCodeByPublicIp(ip: string): Promise<string | null> {
  if (!isPublicRoutableIp(ip)) return null

  const nowMs = Date.now()
  const cached = ipToStoreCache.get(ip)
  if (cached && cached.expiresAt > nowMs) {
    return cached.storeCode
  }

  try {
    const { data, error } = await supabaseAdmin
      .from('remote_fleet_devices')
      .select('store_code')
      .eq('last_ip', ip)
      .not('last_heartbeat_at', 'is', null)
      .limit(10)

    if (error) throw error

    const uniqueStores = new Set<string>()
    for (const row of data || []) {
      const code = normalizeRemoteStoreCode(row?.store_code)
      if (code && code !== 'BODEGA') {
        uniqueStores.add(code)
      }
    }

    const resolved = uniqueStores.size === 1 ? Array.from(uniqueStores)[0] : null
    if (ipToStoreCache.size > 200) ipToStoreCache.clear()
    ipToStoreCache.set(ip, { storeCode: resolved, expiresAt: nowMs + IP_STORE_CACHE_TTL_MS })
    return resolved
  } catch {
    return null
  }
}

export async function POST(request: Request) {
  const ip = extractClientIp(request)
  const rl = checkRateLimit(`remote_tv_bridge:${ip}`, 150, 60_000)
  if (rl.limited) {
    return NextResponse.json(
      { error: 'Demasiadas peticiones TV bridge', retryAfterSec: rl.retryAfterSec },
      { status: 429 }
    )
  }

  try {
    const body = await request.json().catch(() => ({}))
    const action = String(body?.action || 'sync').trim().toLowerCase()
    const rawStoreInput = String(body?.storeCode || '').trim().toUpperCase()
    let storeCode = normalizeRemoteStoreCode(rawStoreInput)
    let resolvedViaIp = false

    // Si la TV se abrió sin sucursal (`/tv?screen=1` -> `ALL`), identificar tienda por IP pública unívoca
    if (!storeCode && (!rawStoreInput || rawStoreInput === 'ALL')) {
      storeCode = await resolveStoreCodeByPublicIp(ip)
      resolvedViaIp = Boolean(storeCode)
    }

    const parsedScreen = parseInt(String(body?.screenNumber ?? '1'), 10)
    const screenNumber = Number.isFinite(parsedScreen) ? Math.min(Math.max(parsedScreen, 1), 20) : 1

    if (!storeCode) {
      return NextResponse.json({ error: 'storeCode inválido para TV' }, { status: 400 })
    }

    const deviceRole = `tv_screen_${screenNumber}`
    const deviceKey = buildDeviceKey(storeCode, 'tv_display', deviceRole)
    const nowIso = new Date().toISOString()

    let { data: device, error: findErr } = await supabaseAdmin
      .from('remote_fleet_devices')
      .select('id, display_name, enrollment_status, telemetry, desired_config, last_heartbeat_at, hardware_brand, hardware_model, photo_url, photo_storage_path')
      .eq('device_key', deviceKey)
      .maybeSingle()

    if (findErr) throw findErr

    const rawTel = body?.telemetry && typeof body.telemetry === 'object' ? body.telemetry : {}
    const rawRoute =
      typeof rawTel.route === 'string' ? rawTel.route.trim().slice(0, 120) || null : null
    const viewerVersion =
      typeof rawTel.viewerVersion === 'string' ? rawTel.viewerVersion.trim().slice(0, 24) || null : null
    const safeTelemetry = {
      screenNumber,
      viewerVersion,
      activeImageUrl:
        typeof rawTel.activeImageUrl === 'string' ? rawTel.activeImageUrl.slice(0, 500) : null,
      isFullscreen: typeof rawTel.isFullscreen === 'boolean' ? rawTel.isFullscreen : null,
      screenResolution:
        typeof rawTel.screenResolution === 'string' ? rawTel.screenResolution.slice(0, 32) : null,
      userAgent: typeof rawTel.userAgent === 'string' ? rawTel.userAgent.slice(0, 220) : null,
    }

    const inferredHw = parseHardwareFromWebClient({ userAgent: safeTelemetry.userAgent })

    if (!device) {
      const storeName = getRemoteStoreDisplayName(storeCode)
      const autoPhoto = await resolveAutoInternetDevicePhoto({
        deviceType: 'tv_display',
        brand: inferredHw.brand,
        model: inferredHw.model,
      })
      const { data: created, error: insErr } = await supabaseAdmin
        .from('remote_fleet_devices')
        .insert({
          store_code: storeCode,
          device_type: 'tv_display',
          device_role: deviceRole,
          device_key: deviceKey,
          display_name: `${storeName} — TV Pantalla ${screenNumber}`,
          enrollment_status: 'enrolled',
          remote_tool_provider: 'none',
          hardware_brand: inferredHw.brand,
          hardware_model: inferredHw.model,
          agent_version: viewerVersion,
          photo_url: autoPhoto,
          desired_config: { screenNumber, blackoutMode: false, overlayMessage: null },
          telemetry: safeTelemetry,
          last_heartbeat_at: nowIso,
          last_ip: ip,
          updated_at: nowIso,
        })
        .select('id, display_name, enrollment_status, telemetry, desired_config, last_heartbeat_at, hardware_brand, hardware_model, photo_url, photo_storage_path')
        .single()

      if (insErr) throw insErr
      device = created
    } else if (device.enrollment_status === 'revoked') {
      return NextResponse.json({ success: true, commands: [], state: {} })
    } else if (action === 'sync') {
      const upd: Record<string, any> = {
        telemetry: { ...(device.telemetry || {}), ...safeTelemetry },
        last_heartbeat_at: nowIso,
        last_ip: ip,
        updated_at: nowIso,
      }
      if (viewerVersion) upd.agent_version = viewerVersion
      const modelChanged =
        (Boolean(inferredHw.brand) && inferredHw.brand !== device.hardware_brand) ||
        (Boolean(inferredHw.model) && inferredHw.model !== device.hardware_model)
      if (inferredHw.brand && inferredHw.brand !== device.hardware_brand) {
        upd.hardware_brand = inferredHw.brand
      }
      if (inferredHw.model && inferredHw.model !== device.hardware_model) {
        upd.hardware_model = inferredHw.model
      }
      if (!device.photo_url || modelChanged) {
        const autoPhoto = await resolveAutoInternetDevicePhoto({
          deviceType: 'tv_display',
          brand: inferredHw.brand || device.hardware_brand,
          model: inferredHw.model || device.hardware_model,
        })
        if (device.photo_url !== autoPhoto) upd.photo_url = autoPhoto
      }

      await supabaseAdmin
        .from('remote_fleet_devices')
        .update(upd)
        .eq('id', device.id)
    }

    if (action === 'sync') {
      const effectiveBrand = inferredHw.brand || device.hardware_brand
      const effectiveModel = inferredHw.model || device.hardware_model
      const displayName =
        device.display_name || `${getRemoteStoreDisplayName(storeCode)} — TV Pantalla ${screenNumber}`

      await mirrorPassiveStoreDevice(request, {
        dedupeKey: `tv:${deviceKey}`,
        deviceUid: `fleet_${deviceKey}`,
        path: rawRoute || '/tv',
        storeHint: storeCode,
        skipIfBrowserCookiePresent: true,
        telemetry: {
          userAgent: safeTelemetry.userAgent,
          screenResolution: safeTelemetry.screenResolution,
          isFullscreen: safeTelemetry.isFullscreen,
        },
        hardwareOverride: {
          deviceCategory: 'tv',
          surfaceType: 'tv_menu',
          appMode: 'fullscreen_kiosk',
          deviceBrand: effectiveBrand || 'Smart TV',
          deviceModel: effectiveModel || 'Digital Menu TV',
          screenResolution: safeTelemetry.screenResolution,
          customLabelIfNew: displayName,
        },
      })
    }

    if (action === 'ack') {
      const commandId = String(body?.commandId || '').trim()
      if (!UUID_REGEX.test(commandId)) {
        return NextResponse.json({ error: 'commandId inválido' }, { status: 400 })
      }
      const status = String(body?.status || 'succeeded').trim().toLowerCase()
      const finalStatus = status === 'failed' ? 'failed' : 'succeeded'

      await supabaseAdmin
        .from('remote_fleet_commands')
        .update({
          status: finalStatus,
          completed_at: nowIso,
          result_exit_code: finalStatus === 'succeeded' ? 0 : 1,
          result_output: truncateCommandOutput(body?.output, 2000),
          error_message: body?.errorMessage ? truncateCommandOutput(body.errorMessage, 1000) : null,
        })
        .eq('id', commandId)
        .eq('device_id', device.id)

      await supabaseAdmin
        .from('remote_fleet_devices')
        .update({
          last_heartbeat_at: nowIso,
          last_command_ack_at: nowIso,
          updated_at: nowIso,
        })
        .eq('id', device.id)

      return NextResponse.json({ success: true })
    }

    // `.gt('expires_at', nowIso)` ya filtra comandos expirados sin ejecutar UPDATE en cada latido
    const { data: pending, error: cmdErr } = await supabaseAdmin
      .from('remote_fleet_commands')
      .select('id, command_type, payload, created_at, expires_at')
      .eq('device_id', device.id)
      .eq('status', 'pending')
      .gt('expires_at', nowIso)
      .order('created_at', { ascending: true })
      .limit(5)

    if (cmdErr) throw cmdErr

    const safeCommands = (pending || []).filter((c) => ALLOWED_TV_CMD_SET.has(c.command_type))
    if (safeCommands.length > 0) {
      await supabaseAdmin
        .from('remote_fleet_commands')
        .update({ status: 'dispatched', dispatched_at: nowIso })
        .in('id', safeCommands.map((c) => c.id))
        .eq('status', 'pending')
    }

    const dc = (device.desired_config || {}) as Record<string, any>
    const schedule = getTvScheduleWindow()
    const resolvedStoreMenuName = getRemoteStoreDisplayName(storeCode).toUpperCase()
    return NextResponse.json({
      success: true,
      deviceId: device.id,
      resolvedStoreCode: storeCode,
      resolvedStoreMenuName,
      resolvedViaIp,
      tvViewerVersion: TV_VIEWER_VERSION,
      maintenanceWindow: schedule.maintenanceWindow,
      nextPollMs: schedule.nextPollMs,
      commands: safeCommands,
      state: {
        blackoutMode: Boolean(dc.blackoutMode),
        overlayMessage: sanitizePlainOverlayText(dc.overlayMessage, 280) || null,
      },
    })
  } catch (err: any) {
    console.error('❌ [api/remote-control/tv-bridge] Error:', err)
    return NextResponse.json({ error: err?.message || 'Error en tv-bridge' }, { status: 500 })
  }
}
