/**
 * @module api/remote-control/web-bridge
 * @description Bridge remoto ligero para tabletas Android de sucursal (`/inventory/preparador` y
 *              `/tablet/blindaje-delivery`) que auto-registra el equipo en `remote_fleet_devices`,
 *              reporta telemetría (batería, ruta, fullscreen, resolución) y ejecuta comandos seguros
 *              enviados desde `/admin/control-remoto` sin requerir visitar la tienda.
 *
 * @businessRules
 * - Soporta roles `'prep_tablet'`, `'delivery_tablet'`, `'pos_terminal'`, `'kds_display'`, `'cfd_display'` y `'self_kiosk'`.
 * - Para `'prep_tablet'`, `'pos_terminal'`, `'kds_display'`, `'cfd_display'` y `'self_kiosk'` exige sesión staff o empleado (`allowEmployee: true`) con acceso a la sucursal (`authorizeStoreScope` con `allowEmployeeRead: true`).
 * - Para `'delivery_tablet'` (kiosco público con PIN RONOS) aplica rate limiting estricto y valida `storeCode`
 *   contra el catálogo oficial de sucursales.
 * - Nunca sobrescribe configuraciones guardadas por Admin (`remote_tool_url`, `remote_tool_provider`, `notes`, `display_name`).
 * - Solo entrega comandos de la lista blanca segura de navegador (`TABLET_COMMANDS`); jamás ejecuta código arbitrario.
 *
 * @dataFlow
 * - `components/RemoteDeviceBridge.tsx` (cada 45s) -> POST `/api/remote-control/web-bridge` -> Supabase (`remote_fleet_devices`, `remote_fleet_commands`)
 *   -> `mirrorPassiveStoreDevice()` (cooldown 5 min, omitido si existe cookie `teg_device_id`) -> `system_devices` + `device_access_logs`.
 *
 * @notes
 * - [2026-12-01] Espejo pasivo hacia `/admin/dispositivos` en `action === 'sync'` para tabletas Delivery/Preparador
 *   que aún corren bundle JS pre-deploy, protegido por cooldown de 5 min y `skipIfBrowserCookiePresent: true`.
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { authorizeStoreScope, checkRateLimit, getServerUser, verifyStaffAuth } from '@/lib/auth-server'
import { STORE_GUID_BY_CODE } from '@/lib/toast-stores'
import {
  buildDeviceKey,
  getRemoteStoreDisplayName,
  normalizeRemoteStoreCode,
  parseHardwareFromWebClient,
  TABLET_COMMANDS,
} from '@/lib/remote-control'
import { resolveAutoInternetDevicePhoto } from '@/lib/remote-control-auto-photo'
import {
  extractClientIp,
  truncateCommandOutput,
} from '@/lib/remote-control-server'
import {
  mirrorPassiveStoreDevice,
  type AuthenticatedActorSnapshot,
} from '@/lib/device-telemetry-server'

export const dynamic = 'force-dynamic'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ALLOWED_ROLES = new Set(['prep_tablet', 'delivery_tablet', 'pos_terminal', 'kds_display', 'cfd_display', 'self_kiosk'])
const STAFF_AUTH_ROLES = new Set(['prep_tablet', 'pos_terminal', 'kds_display', 'cfd_display', 'self_kiosk'])
const ALLOWED_TABLET_CMD_SET = new Set<string>(TABLET_COMMANDS)

export async function POST(request: Request) {
  const ip = extractClientIp(request)
  const rl = checkRateLimit(`remote_web_bridge:${ip}`, 120, 60_000)
  if (rl.limited) {
    return NextResponse.json(
      { error: 'Demasiadas peticiones de bridge', retryAfterSec: rl.retryAfterSec },
      { status: 429 }
    )
  }

  try {
    const body = await request.json().catch(() => ({}))
    const action = String(body?.action || 'sync').trim().toLowerCase()
    const deviceRole = String(body?.deviceRole || '').trim().toLowerCase()
    const storeCode = normalizeRemoteStoreCode(body?.storeCode)

    if (!ALLOWED_ROLES.has(deviceRole)) {
      return NextResponse.json({ error: 'deviceRole inválido' }, { status: 400 })
    }
    if (!storeCode) {
      return NextResponse.json({ error: 'storeCode inválido' }, { status: 400 })
    }

    // Seguridad por rol: tabletas POS/KDS/CFD/Kiosco/Preparador exigen JWT válido (incluye empleados de sucursal) con alcance a esa sucursal
    let authenticatedActor: AuthenticatedActorSnapshot | null = null
    if (STAFF_AUTH_ROLES.has(deviceRole)) {
      const staff = await verifyStaffAuth(request, { allowCron: false, allowEmployee: true })
      if (!staff.authorized) {
        return staff.response || NextResponse.json({ error: 'No autorizado' }, { status: 401 })
      }
      const baseUser = await getServerUser(request)
      const tokenAny = staff.user as any
      const rawEmpStores: string[] = Array.isArray(baseUser?.store_ids) && baseUser.store_ids.length > 0
        ? baseUser.store_ids.map(String)
        : Array.isArray(tokenAny?.user_metadata?.store_ids) && tokenAny.user_metadata.store_ids.length > 0
          ? tokenAny.user_metadata.store_ids.map(String)
          : Array.isArray(tokenAny?.store_ids) && tokenAny.store_ids.length > 0
            ? tokenAny.store_ids.map(String)
            : baseUser?.store_id !== undefined && baseUser?.store_id !== null
              ? [String(baseUser.store_id)]
              : []
      const hydratedEmpStores = Array.from(
        new Set(
          rawEmpStores.flatMap((entry) => {
            const normCode = normalizeRemoteStoreCode(entry)
            const guid = normCode ? STORE_GUID_BY_CODE[normCode] : null
            return guid ? [entry, guid] : [entry]
          })
        )
      )
      const user = baseUser
        ? {
            ...baseUser,
            store_ids: hydratedEmpStores.length > 0 ? hydratedEmpStores : undefined,
          }
        : null
      const targetStoreRef = STORE_GUID_BY_CODE[storeCode] || storeCode
      const scope = await authorizeStoreScope(user, targetStoreRef, supabaseAdmin, {
        action: 'view',
        allowEmployeeRead: true,
      })
      if (!scope.authorized) {
        return NextResponse.json(
          { error: scope.error || 'Sucursal fuera de alcance' },
          { status: scope.status || 403 }
        )
      }
      if (user) {
        authenticatedActor = {
          userId: user.id,
          userEmail: user.email,
          userName: user.name,
          userRole: user.role,
          userType: String(user.role || '').toLowerCase() === 'employee' ? 'employee' : 'staff',
          storeCode,
        }
      }
    }

    const rawStationId = typeof body?.stationId === 'string' ? body.stationId : ''
    const cleanStationId = rawStationId.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)
    const baseDeviceKey = buildDeviceKey(storeCode, 'android_tablet', deviceRole)
    const deviceKey = cleanStationId ? `${baseDeviceKey}:${cleanStationId}` : baseDeviceKey
    const nowIso = new Date().toISOString()

    // Buscar o crear el registro preservando configuraciones administrativas existentes (proyección explícita, cero SELECT *)
    let { data: device, error: findErr } = await supabaseAdmin
      .from('remote_fleet_devices')
      .select('id, display_name, enrollment_status, telemetry, last_heartbeat_at, hardware_brand, hardware_model, photo_url, photo_storage_path')
      .eq('device_key', deviceKey)
      .maybeSingle()

    if (findErr) throw findErr

    const incomingTelemetry =
      body?.telemetry && typeof body.telemetry === 'object' ? body.telemetry : {}

    const safeTelemetry = {
      route: typeof incomingTelemetry.route === 'string' ? incomingTelemetry.route.slice(0, 120) : null,
      batteryPct: Number.isFinite(Number(incomingTelemetry.batteryPct))
        ? Math.max(0, Math.min(100, Math.round(Number(incomingTelemetry.batteryPct))))
        : null,
      isCharging: typeof incomingTelemetry.isCharging === 'boolean' ? incomingTelemetry.isCharging : null,
      isFullscreen: typeof incomingTelemetry.isFullscreen === 'boolean' ? incomingTelemetry.isFullscreen : null,
      screenResolution:
        typeof incomingTelemetry.screenResolution === 'string'
          ? incomingTelemetry.screenResolution.slice(0, 32)
          : null,
      userAgent:
        typeof incomingTelemetry.userAgent === 'string'
          ? incomingTelemetry.userAgent.slice(0, 220)
          : null,
      clientHintsModel:
        typeof incomingTelemetry.clientHintsModel === 'string'
          ? incomingTelemetry.clientHintsModel.slice(0, 80)
          : null,
      clientHintsPlatform:
        typeof incomingTelemetry.clientHintsPlatform === 'string'
          ? incomingTelemetry.clientHintsPlatform.slice(0, 60)
          : null,
      clientHintsPlatformVersion:
        typeof incomingTelemetry.clientHintsPlatformVersion === 'string'
          ? incomingTelemetry.clientHintsPlatformVersion.slice(0, 40)
          : null,
      wakeLockActive:
        typeof incomingTelemetry.wakeLockActive === 'boolean' ? incomingTelemetry.wakeLockActive : null,
    }

    const inferredHw = parseHardwareFromWebClient({
      userAgent: safeTelemetry.userAgent,
      clientHintsModel: safeTelemetry.clientHintsModel,
      clientHintsPlatform: safeTelemetry.clientHintsPlatform,
      clientHintsPlatformVersion: safeTelemetry.clientHintsPlatformVersion,
    })

    if (!device) {
      const storeName = getRemoteStoreDisplayName(storeCode)
      const roleLabel =
        deviceRole === 'pos_terminal'
          ? 'Terminal Caja POS'
          : deviceRole === 'kds_display'
            ? 'Pantalla Cocina KDS'
            : deviceRole === 'cfd_display'
              ? 'Pantalla Cliente CFD'
              : deviceRole === 'self_kiosk'
                ? 'Kiosco Auto-Servicio'
                : deviceRole === 'prep_tablet'
                  ? 'Tableta Preparador Cocina'
                  : 'Tableta Blindaje Delivery'
      const autoPhoto = await resolveAutoInternetDevicePhoto({
        deviceType: 'android_tablet',
        brand: inferredHw.brand,
        model: inferredHw.model,
      })

      const stationSuffix = cleanStationId ? ` (${cleanStationId})` : ''
      const { data: created, error: insErr } = await supabaseAdmin
        .from('remote_fleet_devices')
        .insert({
          store_code: storeCode,
          device_type: 'android_tablet',
          device_role: deviceRole,
          device_key: deviceKey,
          display_name: `${storeName} — ${roleLabel}${stationSuffix}`,
          enrollment_status: 'enrolled',
          remote_tool_provider: 'rustdesk',
          hardware_brand: inferredHw.brand,
          hardware_model: inferredHw.model,
          photo_url: autoPhoto,
          telemetry: safeTelemetry,
          last_heartbeat_at: nowIso,
          last_ip: ip,
          updated_at: nowIso,
        })
        .select('id, display_name, enrollment_status, telemetry, last_heartbeat_at, hardware_brand, hardware_model, photo_url, photo_storage_path')
        .single()

      if (insErr) throw insErr
      device = created
    } else if (device.enrollment_status === 'revoked') {
      return NextResponse.json({ success: true, commands: [], revoked: true })
    } else if (action === 'sync') {
      const prevHbMs = device.last_heartbeat_at ? Date.parse(device.last_heartbeat_at) : 0
      const prevTel = (device.telemetry && typeof device.telemetry === 'object' ? device.telemetry : {}) as Record<string, any>
      const telemetryChanged =
        prevTel.route !== safeTelemetry.route ||
        prevTel.batteryPct !== safeTelemetry.batteryPct ||
        prevTel.isCharging !== safeTelemetry.isCharging ||
        prevTel.isFullscreen !== safeTelemetry.isFullscreen ||
        prevTel.clientHintsModel !== safeTelemetry.clientHintsModel
      const effectiveBrand = inferredHw.brand || device.hardware_brand
      const effectiveModel = inferredHw.model || device.hardware_model
      const modelChanged =
        (Boolean(inferredHw.brand) && inferredHw.brand !== device.hardware_brand) ||
        (Boolean(inferredHw.model) && inferredHw.model !== device.hardware_model)
      let autoPhoto: string | null = null
      if (!device.photo_url || modelChanged) {
        autoPhoto = await resolveAutoInternetDevicePhoto({
          deviceType: 'android_tablet',
          brand: effectiveBrand,
          model: effectiveModel,
        })
      }
      const needsPhotoFill = Boolean(autoPhoto && device.photo_url !== autoPhoto)
      const needsHwFill = modelChanged || needsPhotoFill
      const heartbeatStale = !Number.isFinite(prevHbMs) || Date.now() - prevHbMs >= 110_000

      if (heartbeatStale || telemetryChanged || needsHwFill) {
        const upd: Record<string, any> = {
          telemetry: { ...prevTel, ...safeTelemetry },
          last_heartbeat_at: nowIso,
          last_ip: ip,
          updated_at: nowIso,
        }
        if (inferredHw.brand && inferredHw.brand !== device.hardware_brand) {
          upd.hardware_brand = inferredHw.brand
        }
        if (inferredHw.model && inferredHw.model !== device.hardware_model) {
          upd.hardware_model = inferredHw.model
        }
        if (needsPhotoFill && autoPhoto) upd.photo_url = autoPhoto

        await supabaseAdmin
          .from('remote_fleet_devices')
          .update(upd)
          .eq('id', device.id)
      }
    }

    if (action === 'sync') {
      const storeName = getRemoteStoreDisplayName(storeCode)
      const isPrepTablet = deviceRole === 'prep_tablet'
      const isPosTerminal = deviceRole === 'pos_terminal'
      const isKdsDisplay = deviceRole === 'kds_display'
      const isCfdDisplay = deviceRole === 'cfd_display'
      const isSelfKiosk = deviceRole === 'self_kiosk'
      const roleLabel = isPosTerminal
        ? 'Terminal Caja POS'
        : isKdsDisplay
          ? 'Pantalla Cocina KDS'
          : isCfdDisplay
            ? 'Pantalla Cliente CFD'
            : isSelfKiosk
              ? 'Kiosco Auto-Servicio'
              : isPrepTablet
                ? 'Tableta Preparador Cocina'
                : 'Tableta Blindaje Delivery'
      const stationSuffix = cleanStationId ? ` (${cleanStationId})` : ''
      const displayName = device.display_name || `${storeName} — ${roleLabel}${stationSuffix}`
      const effectivePath =
        safeTelemetry.route ||
        (isPosTerminal
          ? '/gavilan-pos/terminal'
          : isKdsDisplay
            ? '/gavilan-pos/kds'
            : isCfdDisplay
              ? '/gavilan-pos/cfd'
              : isSelfKiosk
                ? '/gavilan-pos/kiosk'
                : isPrepTablet
                  ? '/inventory/preparador'
                  : '/tablet/blindaje-delivery')
      // Align pre-deploy prep_tablet UID & cooldown key with /api/order-ready/telemetry so
      // both endpoints enrich the exact same device row and share the 5-minute cooldown.
      const passiveDedupeKey = isPrepTablet
        ? `orb:${storeCode}:prep_tablet`
        : `webbridge:${deviceKey}`
      const passiveDeviceUid = isPrepTablet
        ? `orb_${storeCode}_prep_tablet`
        : `fleet_${deviceKey}`

      await mirrorPassiveStoreDevice(request, {
        dedupeKey: passiveDedupeKey,
        deviceUid: passiveDeviceUid,
        path: effectivePath,
        storeHint: storeCode,
        skipIfBrowserCookiePresent: true,
        telemetry: {
          path: effectivePath,
          userAgent: safeTelemetry.userAgent,
          screenResolution: safeTelemetry.screenResolution,
          batteryPct: safeTelemetry.batteryPct,
          batteryCharging: safeTelemetry.isCharging,
          isFullscreen: safeTelemetry.isFullscreen,
          clientHints:
            safeTelemetry.clientHintsModel ||
            safeTelemetry.clientHintsPlatform ||
            safeTelemetry.clientHintsPlatformVersion
              ? {
                  model: safeTelemetry.clientHintsModel,
                  platform: safeTelemetry.clientHintsPlatform,
                  platformVersion: safeTelemetry.clientHintsPlatformVersion,
                }
              : null,
        },
        actor: authenticatedActor,
        hardwareOverride: {
          surfaceType: 'store_tablet',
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

    // action === 'sync': entregar comandos pendientes vigentes (`.gt('expires_at', nowIso)` ya excluye vencidos sin requerir UPDATE por latido)
    const { data: pending, error: cmdErr } = await supabaseAdmin
      .from('remote_fleet_commands')
      .select('id, command_type, payload, created_at, expires_at')
      .eq('device_id', device.id)
      .eq('status', 'pending')
      .gt('expires_at', nowIso)
      .order('created_at', { ascending: true })
      .limit(5)

    if (cmdErr) throw cmdErr

    const safeCommands = (pending || []).filter((c) => ALLOWED_TABLET_CMD_SET.has(c.command_type))
    if (safeCommands.length > 0) {
      await supabaseAdmin
        .from('remote_fleet_commands')
        .update({ status: 'dispatched', dispatched_at: nowIso })
        .in('id', safeCommands.map((c) => c.id))
        .eq('status', 'pending')
    }

    return NextResponse.json({
      success: true,
      deviceId: device.id,
      commands: safeCommands,
    })
  } catch (err: any) {
    console.error('❌ [api/remote-control/web-bridge] Error:', err)
    return NextResponse.json({ error: err?.message || 'Error en web-bridge' }, { status: 500 })
  }
}
