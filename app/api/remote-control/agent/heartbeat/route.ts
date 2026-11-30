/**
 * @module api/remote-control/agent/heartbeat
 * @description Endpoint de latido y telemetría de hardware/audio para el agente Windows (`teg-agent.ps1`).
 *
 * @businessRules
 * - Autenticado exclusivamente mediante token único por PC (`authenticateWindowsAgent`).
 * - Actualiza `last_heartbeat_at`, `last_ip`, `agent_version` y `telemetry` (CPU, RAM, Disco, Volumen, Mute, Chrome).
 * - Devuelve `desiredConfig` vigente para que la PC mantenga su Watchdog sincronizado automáticamente.
 *
 * @dataFlow
 * - PC Windows (`teg-agent.ps1`, cada 60s) -> POST `/api/remote-control/agent/heartbeat` -> Supabase (`remote_fleet_devices`).
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { REMOTE_AGENT_LATEST_VERSION, sanitizePcWatchdogConfig } from '@/lib/remote-control'
import { resolveAutoInternetDevicePhoto } from '@/lib/remote-control-auto-photo'
import { authenticateWindowsAgent, extractClientIp } from '@/lib/remote-control-server'

export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  const auth = await authenticateWindowsAgent(request)
  if (!auth.authenticated || !auth.device) return auth.response!

  try {
    const body = await request.json().catch(() => ({}))
    const agentVersion =
      typeof body?.agentVersion === 'string' ? body.agentVersion.trim().slice(0, 32) : auth.device.agent_version

    const incomingTelemetry =
      body?.telemetry && typeof body.telemetry === 'object' ? body.telemetry : {}

    const mergedTelemetry = {
      ...(auth.device.telemetry || {}),
      ...incomingTelemetry,
    }

    const nowIso = new Date().toISOString()
    const clientIp = extractClientIp(request)

    const cleanHwField = (val: unknown, maxLen = 120): string | null => {
      if (typeof val !== 'string') return null
      const s = val.trim().slice(0, maxLen)
      return s || null
    }

    const hwBrand = cleanHwField(incomingTelemetry.hardwareBrand, 80)
    const hwModel = cleanHwField(incomingTelemetry.hardwareModel, 140)
    const hwSerial = cleanHwField(incomingTelemetry.serialNumber, 100)
    const hwCpu = cleanHwField(incomingTelemetry.cpuModel, 140)
    const hwMac = cleanHwField(incomingTelemetry.macAddress, 48)

    const updatePayload: Record<string, any> = {
      last_heartbeat_at: nowIso,
      last_ip: clientIp,
      agent_version: agentVersion || '1.2.0',
      telemetry: mergedTelemetry,
      enrollment_status: 'enrolled',
      updated_at: nowIso,
    }
    if (hwBrand) updatePayload.hardware_brand = hwBrand
    if (hwModel) updatePayload.hardware_model = hwModel
    if (hwSerial) updatePayload.serial_number = hwSerial
    if (hwCpu) updatePayload.cpu_model = hwCpu
    if (hwMac) updatePayload.mac_address = hwMac

    // Foto real automática desde internet por modelo (caché permanente en Supabase Storage)
    const effectiveBrand = hwBrand || auth.device.hardware_brand
    const effectiveModel = hwModel || auth.device.hardware_model
    const modelChanged =
      (hwBrand && hwBrand !== auth.device.hardware_brand) ||
      (hwModel && hwModel !== auth.device.hardware_model)
    if (!auth.device.photo_url || modelChanged) {
      const autoPhoto = await resolveAutoInternetDevicePhoto({
        deviceType: 'windows_pc',
        brand: effectiveBrand,
        model: effectiveModel,
      })
      if (auth.device.photo_url !== autoPhoto) {
        updatePayload.photo_url = autoPhoto
      }
    }

    const { error } = await supabaseAdmin
      .from('remote_fleet_devices')
      .update(updatePayload)
      .eq('id', auth.device.id)

    if (error) throw error

    // Auto-actualización sin intervención humana: si la PC corre una versión anterior del agente,
    // encolar `update_agent` automáticamente con cooldown de 30 minutos para nunca ciclar.
    const reportedVersion = typeof body?.agentVersion === 'string' ? body.agentVersion.trim() : ''
    if (reportedVersion && reportedVersion !== REMOTE_AGENT_LATEST_VERSION) {
      try {
        const cutoffIso = new Date(Date.now() - 30 * 60_000).toISOString()
        const { data: recentUpd } = await supabaseAdmin
          .from('remote_fleet_commands')
          .select('id')
          .eq('device_id', auth.device.id)
          .eq('command_type', 'update_agent')
          .gte('created_at', cutoffIso)
          .limit(1)

        if (!recentUpd || recentUpd.length === 0) {
          await supabaseAdmin.from('remote_fleet_commands').insert({
            device_id: auth.device.id,
            store_code: auth.device.store_code,
            device_type: 'windows_pc',
            command_type: 'update_agent',
            payload: { targetVersion: REMOTE_AGENT_LATEST_VERSION, autoTriggered: true },
            status: 'pending',
            requested_by_name: 'Auto-Update',
            expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
          })
        }
      } catch (autoUpdErr) {
        console.warn('⚠️ [heartbeat] Auto-update enqueue warning:', autoUpdErr)
      }
    }

    return NextResponse.json({
      success: true,
      serverTime: nowIso,
      desiredConfig: sanitizePcWatchdogConfig(auth.device.desired_config),
    })
  } catch (err: any) {
    console.error('❌ [api/remote-control/agent/heartbeat] Error:', err)
    return NextResponse.json({ error: err?.message || 'Error registrando heartbeat' }, { status: 500 })
  }
}
