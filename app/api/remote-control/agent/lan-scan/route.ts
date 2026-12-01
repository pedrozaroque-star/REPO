/**
 * @module api/remote-control/agent/lan-scan
 * @description Recibe el escaneo automático de red local (LAN) y periféricos USB/Audio enviado por
 *              `TEG Store Agent v1.3.0+` desde la PC Windows de cada sucursal.
 *
 * @businessRules
 * - Autenticado exclusivamente por token criptográfico SHA-256 del agente Windows (`authenticateWindowsAgent`).
 * - Acepta hasta 80 hosts por escaneo; clasifica cada equipo con OUI IEEE + puertos + API Samsung TV + UPnP (`classifyLanDevice`).
 * - Usa `UPSERT` atómico sobre `(store_code, mac_address)` en `remote_store_lan_devices` (nunca `DELETE+INSERT`)
 *   y marca como `is_online = false` los equipos previos no vistos en este escaneo.
 * - Auto-resuelve fotos oficiales de internet (caché permanente en `remote-device-photos/models/`) para equipos TEG
 *   con concurrencia acotada (`<= 2`) para proteger Vercel y Supabase.
 * - Si detecta una Smart TV Samsung (`:8001/api/v2/`) o LG webOS en la LAN que aún no estaba registrada en
 *   `remote_fleet_devices`, la registra/enriquece automáticamente con su modelo exacto, MAC, IP local y foto real.
 *
 * @dataFlow
 * - PC Windows (`teg-agent.ps1 v1.3.0`) -> POST `/api/remote-control/agent/lan-scan` -> Supabase (`remote_store_lan_devices`, `remote_fleet_devices`).
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { buildDeviceKey, getRemoteStoreDisplayName } from '@/lib/remote-control'
import { resolveAutoInternetDevicePhoto } from '@/lib/remote-control-auto-photo'
import { classifyLanDevice, type RawLanScanDevice } from '@/lib/remote-control-lan'
import { authenticateWindowsAgent } from '@/lib/remote-control-server'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const MAX_SCAN_DEVICES = 80

export async function POST(request: Request) {
  const auth = await authenticateWindowsAgent(request)
  if (!auth.authenticated || !auth.device) return auth.response!

  try {
    const body = await request.json().catch(() => ({}))
    const rawDevices: RawLanScanDevice[] = Array.isArray(body?.devices)
      ? body.devices.slice(0, MAX_SCAN_DEVICES)
      : []

    const storeCode = auth.device.store_code
    const storeName = getRemoteStoreDisplayName(storeCode)
    const scannerIp = typeof body?.scannerIp === 'string' ? body.scannerIp.trim().slice(0, 45) : null
    const subnet = typeof body?.subnet === 'string' ? body.subnet.trim().slice(0, 32) : null
    const nowIso = new Date().toISOString()

    // Clasificar todos los hosts reportados en la LAN de la sucursal
    const classifiedByMac = new Map<string, ReturnType<typeof classifyLanDevice>>()
    for (const raw of rawDevices) {
      const c = classifyLanDevice(raw, {
        scannerIp,
        scannerHostname: auth.device.telemetry?.hostname || null,
      })
      if (!c) continue
      classifiedByMac.set(c.mac_address, c)
    }

    const classifiedList = Array.from(classifiedByMac.values()).filter(
      (x): x is NonNullable<typeof x> => Boolean(x)
    )

    // Resolver fotos reales de internet para equipos TEG (concurrencia <= 2, deduplicado por modelo)
    const photoKeyMap = new Map<string, string | null>()
    const photoJobs: Array<{ key: string; deviceType: any; brand: string | null; model: string | null }> = []
    for (const item of classifiedList) {
      if (!item.is_teg_device) continue
      const k = `${item.device_category}|${item.brand || ''}|${item.model || ''}`
      if (!photoKeyMap.has(k)) {
        photoKeyMap.set(k, null)
        photoJobs.push({
          key: k,
          deviceType: item.device_category,
          brand: item.brand,
          model: item.model,
        })
      }
    }

    // Procesar en lotes de 2 para respetar concurrencia segura
    for (let i = 0; i < photoJobs.length; i += 2) {
      const batch = photoJobs.slice(i, i + 2)
      await Promise.all(
        batch.map(async (job) => {
          try {
            const url = await resolveAutoInternetDevicePhoto({
              deviceType: job.deviceType,
              brand: job.brand,
              model: job.model,
            })
            photoKeyMap.set(job.key, url)
          } catch {
            // non-fatal
          }
        })
      )
    }

    // UPSERT atómico en remote_store_lan_devices
    const upsertRows = classifiedList.map((item) => {
      const k = `${item.device_category}|${item.brand || ''}|${item.model || ''}`
      return {
        store_code: storeCode,
        scanner_device_id: auth.device!.id,
        ip_address: item.ip_address,
        mac_address: item.mac_address,
        hostname: item.hostname,
        vendor: item.vendor,
        device_category: item.device_category,
        is_teg_device: item.is_teg_device,
        brand: item.brand,
        model: item.model,
        serial_number: item.serial_number,
        open_ports: item.open_ports,
        photo_url: item.is_teg_device ? photoKeyMap.get(k) || null : null,
        extra_meta: {
          ...item.extra_meta,
          ...(subnet ? { subnet } : {}),
        },
        is_online: true,
        last_seen_at: nowIso,
        updated_at: nowIso,
      }
    })

    if (upsertRows.length > 0) {
      const { error: upErr } = await supabaseAdmin
        .from('remote_store_lan_devices')
        .upsert(upsertRows, { onConflict: 'store_code,mac_address' })
      if (upErr) throw upErr
    }

    // Marcar como desconectados (sin borrar) los equipos previos de esta sucursal no vistos en este escaneo
    const seenMacs = new Set(upsertRows.map((r) => r.mac_address))
    const { data: existingLan } = await supabaseAdmin
      .from('remote_store_lan_devices')
      .select('id, mac_address')
      .eq('store_code', storeCode)
      .eq('is_online', true)
      .limit(200)

    const offlineIds = (existingLan || [])
      .filter((r) => !seenMacs.has(r.mac_address))
      .map((r) => r.id)
    if (offlineIds.length > 0) {
      await supabaseAdmin
        .from('remote_store_lan_devices')
        .update({ is_online: false, updated_at: nowIso })
        .in('id', offlineIds.slice(0, 150))
    }

    // Auto-registrar o enriquecer Smart TVs confirmadas (Samsung :8001 / LG webOS) en remote_fleet_devices
    const confirmedTvs = classifiedList.filter(
      (d) =>
        d.device_category === 'tv_display' &&
        (d.open_ports.includes('8001') || Boolean(d.extra_meta?.tvFriendlyName))
    )
    let tvsAutoSynced = 0
    if (confirmedTvs.length > 0) {
      const { data: storeTvs } = await supabaseAdmin
        .from('remote_fleet_devices')
        .select('id, device_key, mac_address, hardware_brand, hardware_model, photo_url, telemetry')
        .eq('store_code', storeCode)
        .eq('device_type', 'tv_display')
        .limit(25)

      const existingByMac = new Map<string, any>()
      for (const tv of storeTvs || []) {
        if (tv.mac_address) existingByMac.set(tv.mac_address.toUpperCase(), tv)
      }

      for (const lanTv of confirmedTvs) {
        const photoKey = `${lanTv.device_category}|${lanTv.brand || ''}|${lanTv.model || ''}`
        const tvPhoto = photoKeyMap.get(photoKey) || null
        const matched = existingByMac.get(lanTv.mac_address)
        if (matched) {
          await supabaseAdmin
            .from('remote_fleet_devices')
            .update({
              hardware_brand: lanTv.brand || matched.hardware_brand,
              hardware_model: lanTv.model || matched.hardware_model,
              serial_number: lanTv.serial_number || undefined,
              photo_url: tvPhoto || matched.photo_url,
              telemetry: {
                ...(matched.telemetry || {}),
                localIp: lanTv.ip_address,
                screenResolution: lanTv.extra_meta?.resolution || matched.telemetry?.screenResolution || null,
                tvPowerState: lanTv.extra_meta?.powerState || null,
              },
              updated_at: nowIso,
            })
            .eq('id', matched.id)
          tvsAutoSynced++
        } else {
          const macTail = lanTv.mac_address.replace(/:/g, '').slice(-6).toLowerCase()
          const role = `lan_tv_${macTail}`
          const deviceKey = buildDeviceKey(storeCode, 'tv_display', role)
          const friendly = lanTv.extra_meta?.tvFriendlyName || lanTv.model || 'Smart TV'
          await supabaseAdmin
            .from('remote_fleet_devices')
            .upsert(
              {
                store_code: storeCode,
                device_type: 'tv_display',
                device_role: role,
                device_key: deviceKey,
                display_name: `${storeName} — ${friendly} (LAN)`,
                enrollment_status: 'enrolled',
                remote_tool_provider: 'none',
                hardware_brand: lanTv.brand || 'Samsung',
                hardware_model: lanTv.model || 'Smart TV',
                serial_number: lanTv.serial_number,
                mac_address: lanTv.mac_address,
                photo_url: tvPhoto,
                telemetry: {
                  localIp: lanTv.ip_address,
                  screenResolution: lanTv.extra_meta?.resolution || null,
                  tvPowerState: lanTv.extra_meta?.powerState || null,
                  discoveredViaLan: true,
                },
                last_heartbeat_at: nowIso,
                updated_at: nowIso,
              },
              { onConflict: 'device_key' }
            )
          tvsAutoSynced++
        }
      }
    }

    // Guardar periféricos locales de la PC (impresoras USB y bocinas de audio) en la telemetría de la PC
    const usbPrinters: string[] = Array.isArray(body?.localPeripherals?.printers)
      ? body.localPeripherals.printers
          .map((p: unknown) => (typeof p === 'string' ? p.trim().slice(0, 100) : ''))
          .filter(Boolean)
          .slice(0, 15)
      : []
    const audioDevices: string[] = Array.isArray(body?.localPeripherals?.audioDevices)
      ? body.localPeripherals.audioDevices
          .map((a: unknown) => (typeof a === 'string' ? a.trim().slice(0, 100) : ''))
          .filter(Boolean)
          .slice(0, 10)
      : []

    await supabaseAdmin
      .from('remote_fleet_devices')
      .update({
        telemetry: {
          ...(auth.device.telemetry || {}),
          usbPrinters,
          audioDevices,
          lastLanScanAt: nowIso,
          lastLanScanCount: upsertRows.length,
          lastLanTegCount: upsertRows.filter((r) => r.is_teg_device).length,
        },
        updated_at: nowIso,
      })
      .eq('id', auth.device.id)

    return NextResponse.json({
      success: true,
      storeCode,
      scannedTotal: upsertRows.length,
      tegDevicesCount: upsertRows.filter((r) => r.is_teg_device).length,
      tvsAutoSynced,
      usbPrintersCount: usbPrinters.length,
      audioDevicesCount: audioDevices.length,
    })
  } catch (err: any) {
    console.error('❌ [api/remote-control/agent/lan-scan] Error:', err)
    return NextResponse.json(
      { error: err?.message || 'Error guardando escaneo LAN de sucursal' },
      { status: 500 }
    )
  }
}
