/**
 * @module lib/remote-control-lan
 * @description Clasificador inteligente de dispositivos detectados en la red local (LAN) de cada sucursal
 *              de Tacos Gavilan a partir de tabla ARP (IP + MAC), OUI IEEE, puertos abiertos, títulos HTTP,
 *              API Samsung Tizen (`:8001/api/v2/`) y metadatos SSDP/UPnP.
 *
 * @businessRules
 * - Identifica y prioriza (`is_teg_device: true`) los dispositivos operativos usados con SM TEG:
 *   TVs de Menú Digital (Samsung/LG), Impresoras Térmicas/Oficina (Epson/Star/Zebra/Brother/HP),
 *   Gateways/Terminales Toast POS (Cisco Meraki / Elo / Sunmi), PCs Windows y Tabletas Android en la LAN.
 * - Separa limpiamente la infraestructura de red (`network_infra`: Spectrum, Zyxel, ASUS, Ubiquiti) y
 *   equipos ajenos (`other`: termostatos, cámaras/DVR) para no ensuciar la vista operativa por defecto.
 * - Detecta direcciones MAC administradas localmente (bit U/L = 1) típicas de Wi-Fi randomizado en Android.
 *
 * @dataFlow
 * - `teg-agent.ps1` (`v1.3.0`) -> POST `/api/remote-control/agent/lan-scan` -> `classifyLanDevice()` -> `remote_store_lan_devices`.
 */

import type { RemoteLanDeviceCategory } from '@/lib/remote-control'

// Prefijos OUI IEEE (primeros 3 octetos `XX:XX:XX`) de fabricantes reales en restaurantes y TI
const OUI_VENDOR_MAP: Record<string, string> = {
  // Routers / Infraestructura de red
  '78:29:ED': 'Spectrum / Charter',
  'BC:CF:4F': 'Zyxel',
  'A0:36:BC': 'ASUS',
  'F8:9E:28': 'Cisco Meraki',
  '0C:8D:DB': 'Cisco Meraki',
  'E0:55:3D': 'Cisco Meraki',
  '88:15:44': 'Cisco Meraki',
  'AC:17:C8': 'Cisco Meraki',
  '00:18:0A': 'Cisco Meraki',
  '34:56:FE': 'Cisco Meraki',
  'E4:55:A8': 'Cisco Meraki',
  '74:83:C2': 'Ubiquiti',
  'FC:EC:DA': 'Ubiquiti',
  'B4:FB:E4': 'Ubiquiti',
  '18:E8:29': 'Ubiquiti',
  '78:8A:20': 'Ubiquiti',
  'E0:63:DA': 'Ubiquiti',
  '50:C7:BF': 'TP-Link',
  'C0:25:E9': 'TP-Link',
  '98:DA:C4': 'TP-Link',
  'B0:BE:76': 'TP-Link',
  '28:C6:8E': 'Netgear',
  'A0:40:A0': 'Netgear',
  'C0:FF:D4': 'Netgear',
  // Impresoras térmicas POS y de oficina
  'DC:CD:2F': 'Seiko Epson',
  '00:00:48': 'Seiko Epson',
  '00:26:AB': 'Seiko Epson',
  '44:D2:44': 'Seiko Epson',
  '64:EB:8C': 'Seiko Epson',
  'A4:D7:3C': 'Seiko Epson',
  '38:1A:52': 'Seiko Epson',
  'F8:D0:27': 'Seiko Epson',
  '00:11:62': 'Star Micronics',
  '00:07:4D': 'Zebra Technologies',
  'AC:3F:A4': 'Zebra Technologies',
  '00:1B:A9': 'Brother',
  '30:05:5C': 'Brother',
  'B4:22:00': 'Brother',
  '00:1E:8F': 'Canon',
  '18:0C:AC': 'Canon',
  // PCs Windows (Lenovo, Dell, HP, Intel, Realtek)
  '1C:83:41': 'Lenovo',
  '98:FA:9B': 'Lenovo',
  '54:E1:AD': 'Lenovo',
  'F0:76:1C': 'Lenovo',
  'C8:5B:76': 'Lenovo',
  '6C:4B:90': 'Lenovo',
  '00:14:22': 'Dell',
  'F8:BC:12': 'Dell',
  'B8:2A:72': 'Dell',
  'D4:BE:D9': 'Dell',
  '3C:D9:2B': 'HP',
  '94:57:A5': 'HP',
  'D8:9D:67': 'HP',
  'FC:15:B4': 'HP',
  // Smart TVs (Samsung, LG, Sony, TCL, Vizio)
  '00:12:FB': 'Samsung',
  '00:16:32': 'Samsung',
  '28:CC:01': 'Samsung',
  '50:85:69': 'Samsung',
  '5C:A3:9D': 'Samsung',
  '64:1C:AE': 'Samsung',
  '78:BD:BC': 'Samsung',
  '84:25:19': 'Samsung',
  '8C:79:F5': 'Samsung',
  'A0:82:1F': 'Samsung',
  'B8:BB:AF': 'Samsung',
  'C4:73:1E': 'Samsung',
  'CC:6E:A4': 'Samsung',
  'D0:66:7B': 'Samsung',
  'E4:E0:C5': 'Samsung',
  'F4:7B:5E': 'Samsung',
  '00:E0:91': 'LG Electronics',
  '14:C9:13': 'LG Electronics',
  '20:3D:BD': 'LG Electronics',
  '38:8C:50': 'LG Electronics',
  '58:A2:B5': 'LG Electronics',
  '78:5D:C8': 'LG Electronics',
  'A8:23:FE': 'LG Electronics',
  'C4:36:6C': 'LG Electronics',
  // Tabletas Android / POS / Wi-Fi Modules
  '70:3E:97': 'Iton / Android Tablet',
  '00:0C:E7': 'MediaTek',
  '48:2C:A0': 'Xiaomi',
  '3C:22:FB': 'Apple',
  'F0:18:98': 'Apple',
  'B0:34:95': 'Apple',
  'F4:F5:D8': 'Google',
  '54:60:09': 'Google',
  '48:D6:D5': 'Google',
  '00:15:5D': 'Microsoft',
  // Edificio / IoT / Cámaras
  'B8:2C:A0': 'Resideo / Honeywell',
  '00:69:2D': 'Sunnovo',
  'C0:56:E3': 'Hikvision',
  '44:19:B6': 'Hikvision',
  'A0:BD:1D': 'Dahua',
  '3C:EF:8C': 'Dahua',
}

export function normalizeMacAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().toUpperCase().replace(/-/g, ':')
  if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(clean)) return null
  if (clean === '00:00:00:00:00:00' || clean === 'FF:FF:FF:FF:FF:FF') return null
  return clean
}

export function isLocallyAdministeredMac(mac: string): boolean {
  const firstOctet = parseInt(mac.slice(0, 2), 16)
  if (!Number.isFinite(firstOctet)) return false
  // Bit 1 (0x02) = Locally Administered Address (Android 10+ / iOS Wi-Fi MAC randomization)
  return (firstOctet & 0x02) !== 0
}

export function lookupMacVendor(mac: string): string | null {
  const prefix = mac.slice(0, 8).toUpperCase()
  return OUI_VENDOR_MAP[prefix] || null
}

export interface RawLanScanDevice {
  ip?: string | null
  mac?: string | null
  hostname?: string | null
  ports?: string | string[] | null
  httpTitle?: string | null
  samsungTv?: {
    name?: string | null
    modelName?: string | null
    os?: string | null
    resolution?: string | null
    powerState?: string | null
    id?: string | null
  } | null
  upnp?: {
    friendlyName?: string | null
    manufacturer?: string | null
    modelName?: string | null
    serialNumber?: string | null
    deviceType?: string | null
  } | null
}

export interface ClassifiedLanDevice {
  ip_address: string
  mac_address: string
  hostname: string | null
  vendor: string | null
  device_category: RemoteLanDeviceCategory
  is_teg_device: boolean
  brand: string | null
  model: string | null
  serial_number: string | null
  open_ports: string[]
  extra_meta: Record<string, any>
}

function cleanText(val: unknown, maxLen = 140): string | null {
  if (typeof val !== 'string') return null
  const s = val.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return s ? s.slice(0, maxLen) : null
}

export function classifyLanDevice(
  raw: RawLanScanDevice,
  options?: { scannerIp?: string | null; scannerHostname?: string | null }
): ClassifiedLanDevice | null {
  const ip = cleanText(raw.ip, 45)
  const mac = normalizeMacAddress(raw.mac)
  if (!ip || !mac) return null
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return null

  const hostname = cleanText(raw.hostname, 120)
  const httpTitle = cleanText(raw.httpTitle, 140)
  const openPorts: string[] = Array.isArray(raw.ports)
    ? raw.ports.map((p) => String(p).trim()).filter((p) => /^\d{1,5}$/.test(p)).slice(0, 12)
    : typeof raw.ports === 'string'
      ? raw.ports
          .split(',')
          .map((p) => p.trim())
          .filter((p) => /^\d{1,5}$/.test(p))
          .slice(0, 12)
      : []

  const portSet = new Set(openPorts)
  const ouiVendor = lookupMacVendor(mac)
  const isRandomizedMac = !ouiVendor && isLocallyAdministeredMac(mac)
  const vendor = ouiVendor || (isRandomizedMac ? 'Android / Wi-Fi Privado' : null)

  const upnpManuf = cleanText(raw.upnp?.manufacturer, 80)
  const upnpModel = cleanText(raw.upnp?.modelName, 120)
  const upnpName = cleanText(raw.upnp?.friendlyName, 120)
  const upnpSerial = cleanText(raw.upnp?.serialNumber, 80)

  const combinedText = [hostname, httpTitle, vendor, upnpManuf, upnpModel, upnpName]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()

  const extraMeta: Record<string, any> = {}
  if (httpTitle) extraMeta.httpTitle = httpTitle
  if (upnpName) extraMeta.upnpName = upnpName
  if (isRandomizedMac) extraMeta.randomizedMac = true

  // 1. Samsung Smart TV confirmada vía API :8001/api/v2/
  if (raw.samsungTv && (raw.samsungTv.modelName || raw.samsungTv.name)) {
    const tvModel = cleanText(raw.samsungTv.modelName, 100) || cleanText(raw.samsungTv.name, 100)
    const tvOs = cleanText(raw.samsungTv.os, 40)
    if (raw.samsungTv.resolution) extraMeta.resolution = cleanText(raw.samsungTv.resolution, 32)
    if (raw.samsungTv.powerState) extraMeta.powerState = cleanText(raw.samsungTv.powerState, 24)
    if (raw.samsungTv.name) extraMeta.tvFriendlyName = cleanText(raw.samsungTv.name, 100)
    return {
      ip_address: ip,
      mac_address: mac,
      hostname,
      vendor: 'Samsung',
      device_category: 'tv_display',
      is_teg_device: true,
      brand: 'Samsung',
      model: tvOs && tvModel && !tvModel.toLowerCase().includes(tvOs.toLowerCase()) ? `${tvModel} (${tvOs})` : tvModel,
      serial_number: cleanText(raw.samsungTv.id, 80),
      open_ports: openPorts,
      extra_meta: extraMeta,
    }
  }

  // 2. Smart TV detectada vía UPnP / SSDP (LG webOS, Samsung, TCL, Roku TV)
  if (/webos|smart tv|samsung tv|lg electronics.*tv|tizen|media renderer/i.test(combinedText) || portSet.has('8001')) {
    const tvBrand = /samsung/i.test(combinedText)
      ? 'Samsung'
      : /\blg\b/i.test(combinedText)
        ? 'LG'
        : upnpManuf || vendor || 'Smart TV'
    return {
      ip_address: ip,
      mac_address: mac,
      hostname,
      vendor: tvBrand,
      device_category: 'tv_display',
      is_teg_device: true,
      brand: tvBrand,
      model: upnpModel || upnpName || 'Smart TV',
      serial_number: upnpSerial,
      open_ports: openPorts,
      extra_meta: extraMeta,
    }
  }

  // 3. Impresora térmica / POS / Oficina (puerto 9100 o fabricante impresoras)
  if (
    portSet.has('9100') ||
    /epson|star micronics|zebra|brother|laserjet|officejet|deskjet|printer|tm-t88|tm-m30|tm-u220/i.test(combinedText)
  ) {
    const printerBrand = /epson/i.test(combinedText)
      ? 'Epson'
      : /star/i.test(combinedText)
        ? 'Star Micronics'
        : /zebra/i.test(combinedText)
          ? 'Zebra'
          : /brother/i.test(combinedText)
            ? 'Brother'
            : /canon/i.test(combinedText)
              ? 'Canon'
              : /\bhp\b|laserjet|officejet/i.test(combinedText)
                ? 'HP'
                : upnpManuf || vendor || 'Printer'
    const cleanPrinterModel =
      upnpModel ||
      (httpTitle && !/^(login|index|home|web|404|403|error)$/i.test(httpTitle) ? httpTitle : null) ||
      `${printerBrand} Network Printer`
    return {
      ip_address: ip,
      mac_address: mac,
      hostname,
      vendor: vendor || printerBrand,
      device_category: 'printer',
      is_teg_device: true,
      brand: printerBrand,
      model: cleanPrinterModel,
      serial_number: upnpSerial,
      open_ports: openPorts,
      extra_meta: extraMeta,
    }
  }

  // 4. Toast POS / Gateway Meraki de sucursal
  if (
    /meraki/i.test(vendor || '') ||
    /toast|tacos-el-gavilan|tacosgavilan/i.test(hostname || '') ||
    /\belo\b|sunmi/i.test(combinedText)
  ) {
    const isMeraki = /meraki/i.test(vendor || '') || /\.lan\d*$/i.test(hostname || '')
    return {
      ip_address: ip,
      mac_address: mac,
      hostname,
      vendor: vendor || 'Cisco Meraki',
      device_category: 'toast_pos',
      is_teg_device: true,
      brand: isMeraki ? 'Cisco Meraki (Toast POS)' : 'Toast POS',
      model: isMeraki ? 'Gateway Red Toast POS' : upnpModel || hostname || 'Terminal Toast POS',
      serial_number: upnpSerial,
      open_ports: openPorts,
      extra_meta: extraMeta,
    }
  }

  // 5. Infraestructura de red (Router Spectrum, Zyxel AP, ASUS Router, Ubiquiti, TP-Link, Netgear)
  if (
    ip.endsWith('.1') ||
    /spectrum|charter|zyxel|asus|ubiquiti|tp-link|netgear|arris|router|gateway|switch/i.test(combinedText)
  ) {
    const netBrand = vendor || upnpManuf || 'Network'
    return {
      ip_address: ip,
      mac_address: mac,
      hostname,
      vendor: netBrand,
      device_category: 'network_infra',
      is_teg_device: false,
      brand: netBrand,
      model:
        httpTitle && !/^(login|index|404|403|error)$/i.test(httpTitle)
          ? httpTitle
          : upnpModel || (ip.endsWith('.1') ? 'Router Principal Internet' : `${netBrand} Router / AP`),
      serial_number: upnpSerial,
      open_ports: openPorts,
      extra_meta: extraMeta,
    }
  }

  // 6. PC Windows de sucursal (puerto RDP 3389, Lenovo/Dell/HP o hostname TEG/DESKTOP/PC)
  if (
    portSet.has('3389') ||
    (options?.scannerIp && ip === options.scannerIp) ||
    /^(teg|desktop-|laptop-|win-|pos-pc)/i.test(hostname || '') ||
    /^(Lenovo|Dell|HP|Microsoft)$/i.test(vendor || '')
  ) {
    return {
      ip_address: ip,
      mac_address: mac,
      hostname: hostname || (options?.scannerIp === ip ? options.scannerHostname || null : null),
      vendor: vendor || 'Windows PC',
      device_category: 'windows_pc',
      is_teg_device: true,
      brand: vendor || 'Windows PC',
      model: upnpModel || hostname || 'Windows PC',
      serial_number: upnpSerial,
      open_ports: openPorts,
      extra_meta: extraMeta,
    }
  }

  // 7. Tabletas Android / Chromebooks en la LAN (Iton, MediaTek, MESWAO, KT1028, Google, ADB 5555, Wi-Fi MAC privado sin puerto 80)
  if (
    portSet.has('5555') ||
    /iton|mediatek|meswao|kt1028|android|chromebook|google/i.test(combinedText) ||
    (isRandomizedMac && !portSet.has('80') && !portSet.has('9100') && !portSet.has('3389'))
  ) {
    const isIton = /iton|mediatek/i.test(combinedText)
    return {
      ip_address: ip,
      mac_address: mac,
      hostname,
      vendor: vendor || 'Android',
      device_category: 'android_tablet',
      is_teg_device: true,
      brand: /google/i.test(combinedText) ? 'Google' : isIton ? 'Android Tablet' : 'Android / Wi-Fi',
      model: hostname || (isIton ? 'Tableta Android (Wi-Fi LAN)' : 'Dispositivo Móvil / Tableta LAN'),
      serial_number: upnpSerial,
      open_ports: openPorts,
      extra_meta: extraMeta,
    }
  }

  // 8. Otros dispositivos del local (Termostatos Resideo/Honeywell, Cámaras DVR Sunnovo/Hikvision/Dahua, etc.)
  const otherModel =
    /resideo|honeywell/i.test(combinedText)
      ? 'Termostato / Control Clima'
      : /sunnovo|hikvision|dahua/i.test(combinedText)
        ? 'Cámara / DVR Seguridad'
        : upnpModel || httpTitle || hostname || 'Dispositivo LAN'

  return {
    ip_address: ip,
    mac_address: mac,
    hostname,
    vendor,
    device_category: 'other',
    is_teg_device: false,
    brand: upnpManuf || vendor,
    model: otherModel,
    serial_number: upnpSerial,
    open_ports: openPorts,
    extra_meta: extraMeta,
  }
}
