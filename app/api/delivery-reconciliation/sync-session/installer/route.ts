/**
 * @module app/api/delivery-reconciliation/sync-session/installer/route
 * @description Generador 1-Clic de paquete `.zip` pre-configurado (`POST`) para instalar la Extensión
 *              Privada Chrome MV3 de Tacos Gavilan en PC de Yasmín (Solo Producción) o PC de Carlos
 *              (Producción + Localhost) sin copiar llaves ni escribir correos manualmente.
 *
 * @businessRules
 * - Acceso exclusivo de Administrador global (`authorizeDeliveryReconciliationRequest` con
 *   `permission: 'sync'` y `requireAllStores: true`).
 * - Genera automáticamente una nueva llave de ámbito restringido (`teg_dsync_...`) y la agrega al arreglo
 *   Multi-PC `tokens[]` (máx. 10 llaves activas) en `integrations.delivery_extension_token`, sin revocar
 *   las llaves de otras computadoras ya instaladas.
 * - Empaqueta los 9 archivos literales de `chrome-extension/tacos-gavilan-delivery-sync/` (cumpliendo
 *   estrictamente el Vercel NFT bundle guard < 4 MB, sin escaneo dinámico `readdirSync`) junto con:
 *   1. `tacos-gavilan-delivery-sync/preset-config.json` (llave, `ap@tacosgavilan.com`, `syncProduction: true`,
 *      `syncLocalhost: mode === 'carlos'`, `autoSyncEnabled: true`, `pcLabel`).
 *   2. `1_INSTALAR_AQUI.bat` (script Windows puro ASCII + CRLF que copia a `C:\TacosGavilan\DeliverySync`,
 *      copia la ruta al portapapeles, crea `Abrir_Portales_TacosGavilan.bat` en el Escritorio y abre
 *      Chrome en `chrome://extensions` con instrucciones de 3 pasos).
 * - Genera un archivo ZIP estándar válido (PKZIP Store método 0 + IEEE CRC-32) en TypeScript puro,
 *   compatible con Windows Explorer y PowerShell `Expand-Archive`, sin dependencias npm externas.
 *
 * @dataFlow
 * - Admin UI (`/admin/conciliar-delivery`) -> POST `/api/delivery-reconciliation/sync-session/installer`
 *   -> Mints token en `integrations.delivery_extension_token` -> Lee 9 archivos estáticos -> Devuelve `.zip`.
 *
 * @notes
 * - Cumple `.agents/rules/server-db-protection.md`: `dynamic = 'force-dynamic'`, `maxDuration = 30`,
 *   `Cache-Control: no-store` y cero escrituras masivas.
 * - La marca oficial es estrictamente **Tacos Gavilan** y el texto de `1_INSTALAR_AQUI.bat` usa ASCII
 *   puro + CRLF (`\r\n`) para evitar caracteres corruptos en `cmd.exe` de Windows.
 */

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { authorizeDeliveryReconciliationRequest } from '@/lib/auth-server'
import { getEmbeddedChromeExtensionBuffers } from '@/lib/chrome-extension-bundle'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const EXTENSION_TOKEN_SERVICE_NAME = 'delivery_extension_token'
const DEFAULT_ACCOUNT_EMAIL = 'ap@tacosgavilan.com'
const PRODUCTION_ORIGIN = 'https://tacosgavilan.vercel.app'
const EXTENSION_SCOPES = ['write:session_cookies', 'read:session_health'] as const
const MAX_ACTIVE_TOKENS = 10
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

type InstallerMode = 'yasmin' | 'carlos'

interface StoredExtensionTokenEntry {
  id: string
  hash: string
  prefix: string | null
  accountEmail: string
  label: string
  scopes: string[]
  createdAt: string | null
  createdBy: string | null
  lastUsedAt: string | null
  revoked: boolean
  revokedAt?: string | null
  revokedBy?: string | null
}

interface StoredExtensionTokenEnvelope {
  hash: string
  prefix: string | null
  accountEmail: string
  label: string
  scopes: string[]
  createdAt: string | null
  createdBy: string | null
  lastUsedAt: string | null
  revoked: boolean
  revokedAt?: string | null
  revokedBy?: string | null
  tokens: StoredExtensionTokenEntry[]
}

interface ZipEntryInput {
  name: string
  data: Buffer
}

// Tabla precalculada IEEE 802.3 CRC-32 (polinomio 0xEDB88320)
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function getDosDateTime(now: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, now.getUTCFullYear()))
  const month = now.getUTCMonth() + 1
  const day = now.getUTCDate()
  const hours = now.getUTCHours()
  const minutes = now.getUTCMinutes()
  const seconds = now.getUTCSeconds()

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | ((seconds >> 1) & 0x1f)
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f)
  return { dosTime, dosDate }
}

/**
 * Construye un archivo PKZIP estándar válido (método Store = 0, bandera UTF-8 0x0800, CRC-32 IEEE)
 * en memoria sin dependencias externas.
 */
function buildStandardZipArchive(entries: ZipEntryInput[], timestamp = new Date()): Buffer {
  const { dosTime, dosDate } = getDosDateTime(timestamp)
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let localOffset = 0

  for (const entry of entries) {
    const cleanName = entry.name.replace(/\\/g, '/').replace(/^\/+/, '')
    const nameBuf = Buffer.from(cleanName, 'utf8')
    const dataBuf = entry.data
    const crc = computeCrc32(dataBuf)
    const size = dataBuf.length

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0) // Local file header signature
    localHeader.writeUInt16LE(20, 4) // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6) // General purpose bit flag (UTF-8)
    localHeader.writeUInt16LE(0, 8) // Compression method (0 = Store)
    localHeader.writeUInt16LE(dosTime, 10)
    localHeader.writeUInt16LE(dosDate, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(size, 18) // Compressed size
    localHeader.writeUInt32LE(size, 22) // Uncompressed size
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28) // Extra field length

    localParts.push(localHeader, nameBuf, dataBuf)

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0) // Central file header signature
    centralHeader.writeUInt16LE(20, 4) // Version made by (2.0 MS-DOS)
    centralHeader.writeUInt16LE(20, 6) // Version needed to extract (2.0)
    centralHeader.writeUInt16LE(0x0800, 8) // General purpose bit flag (UTF-8)
    centralHeader.writeUInt16LE(0, 10) // Compression method (0 = Store)
    centralHeader.writeUInt16LE(dosTime, 12)
    centralHeader.writeUInt16LE(dosDate, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(size, 20)
    centralHeader.writeUInt32LE(size, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30) // Extra field length
    centralHeader.writeUInt16LE(0, 32) // File comment length
    centralHeader.writeUInt16LE(0, 34) // Disk number start
    centralHeader.writeUInt16LE(0, 36) // Internal file attributes
    centralHeader.writeUInt32LE(0, 38) // External file attributes
    centralHeader.writeUInt32LE(localOffset, 42) // Relative offset of local header

    centralParts.push(centralHeader, nameBuf)
    localOffset += localHeader.length + nameBuf.length + dataBuf.length
  }

  const centralDirBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0) // End of central directory signature
  eocd.writeUInt16LE(0, 4) // Number of this disk
  eocd.writeUInt16LE(0, 6) // Disk where central directory starts
  eocd.writeUInt16LE(entries.length, 8) // Total entries on this disk
  eocd.writeUInt16LE(entries.length, 10) // Total entries
  eocd.writeUInt32LE(centralDirBuf.length, 12) // Size of central directory
  eocd.writeUInt32LE(localOffset, 16) // Offset of start of central directory
  eocd.writeUInt16LE(0, 20) // ZIP file comment length

  return Buffer.concat([...localParts, centralDirBuf, eocd])
}

/**
 * Carga los 9 archivos estáticos literales de la extensión Chrome MV3 desde disco
 * (`outputFileTracingIncludes` en `next.config.ts`) con fallback automático 100% libre de `ENOENT`
 * al paquete estático embebido (`lib/chrome-extension-bundle.ts`) en entornos serverless.
 */
function loadExtensionStaticEntries(): { entries: ZipEntryInput[]; source: 'disk' | 'embedded' } {
  try {
    const entries: ZipEntryInput[] = [
      {
        name: 'tacos-gavilan-delivery-sync/manifest.json',
        data: fs.readFileSync(
          path.join(process.cwd(), 'chrome-extension', 'tacos-gavilan-delivery-sync', 'manifest.json')
        ),
      },
      {
        name: 'tacos-gavilan-delivery-sync/background.js',
        data: fs.readFileSync(
          path.join(process.cwd(), 'chrome-extension', 'tacos-gavilan-delivery-sync', 'background.js')
        ),
      },
      {
        name: 'tacos-gavilan-delivery-sync/popup.html',
        data: fs.readFileSync(
          path.join(process.cwd(), 'chrome-extension', 'tacos-gavilan-delivery-sync', 'popup.html')
        ),
      },
      {
        name: 'tacos-gavilan-delivery-sync/popup.css',
        data: fs.readFileSync(
          path.join(process.cwd(), 'chrome-extension', 'tacos-gavilan-delivery-sync', 'popup.css')
        ),
      },
      {
        name: 'tacos-gavilan-delivery-sync/popup.js',
        data: fs.readFileSync(
          path.join(process.cwd(), 'chrome-extension', 'tacos-gavilan-delivery-sync', 'popup.js')
        ),
      },
      {
        name: 'tacos-gavilan-delivery-sync/README.md',
        data: fs.readFileSync(
          path.join(process.cwd(), 'chrome-extension', 'tacos-gavilan-delivery-sync', 'README.md')
        ),
      },
      {
        name: 'tacos-gavilan-delivery-sync/icons/icon16.png',
        data: fs.readFileSync(
          path.join(process.cwd(), 'chrome-extension', 'tacos-gavilan-delivery-sync', 'icons', 'icon16.png')
        ),
      },
      {
        name: 'tacos-gavilan-delivery-sync/icons/icon48.png',
        data: fs.readFileSync(
          path.join(process.cwd(), 'chrome-extension', 'tacos-gavilan-delivery-sync', 'icons', 'icon48.png')
        ),
      },
      {
        name: 'tacos-gavilan-delivery-sync/icons/icon128.png',
        data: fs.readFileSync(
          path.join(process.cwd(), 'chrome-extension', 'tacos-gavilan-delivery-sync', 'icons', 'icon128.png')
        ),
      },
    ]
    return { entries, source: 'disk' }
  } catch (err: any) {
    console.warn(
      '[sync-session/installer] Disk extension files unavailable, using embedded TS bundle (zero ENOENT):',
      err?.code || err?.message || err
    )
    return {
      entries: getEmbeddedChromeExtensionBuffers(),
      source: 'embedded',
    }
  }
}

function buildWindowsInstallerBat(params: {
  pcLabel: string
  accountEmail: string
  mode: InstallerMode
}): Buffer {
  const safePcLabel = params.pcLabel.replace(/[^\x20-\x7E]/g, '').replace(/[&|<>^%]/g, '')
  const safeEmail = params.accountEmail.replace(/[^\x20-\x7E]/g, '').replace(/[&|<>^%]/g, '')
  const envLabel =
    params.mode === 'carlos'
      ? 'Produccion (tacosgavilan.vercel.app) + Localhost'
      : 'Solo Produccion (tacosgavilan.vercel.app)'

  const lines = [
    '@echo off',
    'title Tacos Gavilan - Instalador Extension Delivery Sync',
    'color 0A',
    'cls',
    'echo ========================================================================',
    'echo   TACOS GAVILAN - INSTALADOR AUTOMATICO DELIVERY SYNC BRIDGE',
    `echo   Perfil: ${safePcLabel} ^| ${envLabel}`,
    `echo   Cuenta: ${safeEmail}`,
    'echo ========================================================================',
    'echo.',
    'set "SRC_DIR=%~dp0tacos-gavilan-delivery-sync"',
    'set "DEST_DIR=C:\\TacosGavilan\\DeliverySync"',
    'set "DESKTOP_DIR=%USERPROFILE%\\Desktop"',
    'if not exist "%DESKTOP_DIR%" if exist "%USERPROFILE%\\OneDrive\\Desktop" set "DESKTOP_DIR=%USERPROFILE%\\OneDrive\\Desktop"',
    'if not exist "%DESKTOP_DIR%" if exist "C:\\Users\\%USERNAME%\\Desktop" set "DESKTOP_DIR=C:\\Users\\%USERNAME%\\Desktop"',
    'set "DESKTOP_BAT=%DESKTOP_DIR%\\Abrir_Portales_TacosGavilan.bat"',
    'if not exist "%SRC_DIR%\\manifest.json" (',
    '  color 0C',
    '  echo [ERROR] Primero debes descomprimir este archivo ZIP antes de ejecutarlo.',
    '  echo Haz clic derecho en el ZIP ^> "Extraer todo..." ^> abre la carpeta extraida',
    '  echo y haz doble clic en 1_INSTALAR_AQUI.bat.',
    '  echo.',
    '  pause',
    '  exit /b 1',
    ')',
    'echo [1/3] Copiando extension pre-configurada a %DEST_DIR% ...',
    'if not exist "%DEST_DIR%" mkdir "%DEST_DIR%"',
    'xcopy "%SRC_DIR%" "%DEST_DIR%\\" /E /I /Y /Q >nul',
    'if errorlevel 1 (',
    '  color 0C',
    '  echo [ERROR] No se pudo copiar la carpeta a %DEST_DIR%. Verifica permisos.',
    '  pause',
    '  exit /b 1',
    ')',
    'echo [2/3] Copiando ruta al portapapeles y creando acceso rapido en el Escritorio...',
    'echo|set /p=C:\\TacosGavilan\\DeliverySync| clip',
    'if exist "%DESKTOP_DIR%" (',
    '  echo @echo off',
    '  echo start chrome "https://merchant-portal.doordash.com" "https://merchants.ubereats.com" "https://restaurant.grubhub.com"',
    ') > "%DESKTOP_BAT%"',
    'echo [3/3] Abriendo Google Chrome en chrome://extensions ...',
    'start "" chrome "chrome://extensions" 2>nul',
    'if errorlevel 1 (',
    '  if exist "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe" (',
    '    start "" "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe" "chrome://extensions"',
    '  ) else if exist "%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe" (',
    '    start "" "%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe" "chrome://extensions"',
    '  ) else if exist "%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe" (',
    '    start "" "%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe" "chrome://extensions"',
    '  )',
    ')',
    'echo.',
    'echo ========================================================================',
    'echo   SOLO FALTAN 3 CLICS RAPIDOS EN LA VENTANA DE CHROME:',
    'echo ========================================================================',
    'echo.',
    'echo   1. Activa "Modo de desarrollador" (arriba a la derecha)',
    'echo   2. Haz clic en "Cargar descomprimida"',
    'echo   3. Presiona Ctrl+V y Enter (la ruta ya esta copiada!)',
    'echo.',
    `echo   LISTO! La llave y ${safeEmail} ya vienen pre-configurados adentro.`,
    'echo   Tambien creamos "Abrir_Portales_TacosGavilan.bat" en tu Escritorio.',
    'echo.',
    'echo   IMPORTANTE: No presiones "Cerrar Sesion / Log Out" en DoorDash,',
    'echo   Uber Eats o Grubhub dentro de este perfil de Chrome.',
    'echo ========================================================================',
    'echo.',
    'pause',
  ]

  // Strictly pure 7-bit ASCII + CRLF so Windows cmd.exe renders cleanly
  return Buffer.from(lines.join('\r\n') + '\r\n', 'ascii')
}

function parseExistingActiveTokens(
  raw: string | null | undefined,
  fallbackRealmEmail?: string | null
): StoredExtensionTokenEntry[] {
  const defaultEmail =
    typeof fallbackRealmEmail === 'string' && EMAIL_REGEX.test(fallbackRealmEmail.trim())
      ? fallbackRealmEmail.trim().toLowerCase()
      : DEFAULT_ACCOUNT_EMAIL

  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return []

    if (Array.isArray(parsed.tokens)) {
      const list: StoredExtensionTokenEntry[] = []
      for (const item of parsed.tokens) {
        if (!item || typeof item !== 'object') continue
        const hash = typeof item.hash === 'string' ? item.hash.trim() : ''
        if (item.revoked === true || hash.length !== 64) continue
        list.push({
          id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `tok_${crypto.randomBytes(6).toString('hex')}`,
          hash,
          prefix: typeof item.prefix === 'string' ? item.prefix : null,
          accountEmail:
            typeof item.accountEmail === 'string' && item.accountEmail.trim()
              ? item.accountEmail.trim().toLowerCase()
              : defaultEmail,
          label: typeof item.label === 'string' ? item.label : '',
          scopes: Array.isArray(item.scopes) ? item.scopes.map(String) : [...EXTENSION_SCOPES],
          createdAt: typeof item.createdAt === 'string' ? item.createdAt : null,
          createdBy: typeof item.createdBy === 'string' ? item.createdBy : null,
          lastUsedAt: typeof item.lastUsedAt === 'string' ? item.lastUsedAt : null,
          revoked: false,
        })
      }
      return list
    }

    if (typeof parsed.hash === 'string' && parsed.hash.trim().length === 64 && !parsed.revoked) {
      return [
        {
          id: 'legacy_primary',
          hash: parsed.hash.trim(),
          prefix: typeof parsed.prefix === 'string' ? parsed.prefix : null,
          accountEmail:
            typeof parsed.accountEmail === 'string' && parsed.accountEmail.trim()
              ? parsed.accountEmail.trim().toLowerCase()
              : defaultEmail,
          label: typeof parsed.label === 'string' ? parsed.label : `Chrome Extension (${defaultEmail})`,
          scopes: Array.isArray(parsed.scopes) ? parsed.scopes.map(String) : [...EXTENSION_SCOPES],
          createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : null,
          createdBy: typeof parsed.createdBy === 'string' ? parsed.createdBy : null,
          lastUsedAt: typeof parsed.lastUsedAt === 'string' ? parsed.lastUsedAt : null,
          revoked: false,
        },
      ]
    }
    return []
  } catch {
    return []
  }
}

export async function POST(request: NextRequest) {
  const auth = await authorizeDeliveryReconciliationRequest(request, supabaseAdmin, {
    permission: 'sync',
    requireAllStores: true,
  })
  if (!auth.authorized) {
    return NextResponse.json(
      { ok: false, error: auth.error, code: auth.code },
      { status: auth.status, headers: { 'Cache-Control': 'no-store' } }
    )
  }

  try {
    let body: { mode?: unknown; accountEmail?: unknown } = {}
    const contentLength = request.headers.get('content-length')
    if (contentLength !== '0') {
      try {
        const parsed = await request.json()
        if (parsed && typeof parsed === 'object') {
          body = parsed as { mode?: unknown; accountEmail?: unknown }
        }
      } catch {
        // Permitir POST sin body usando valores por defecto
      }
    }

    const rawMode = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : 'yasmin'
    if (rawMode !== 'yasmin' && rawMode !== 'carlos') {
      return NextResponse.json(
        { ok: false, error: "Modo de instalador inválido. Usa 'yasmin' o 'carlos'." },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      )
    }
    const mode: InstallerMode = rawMode

    const accountEmail =
      typeof body.accountEmail === 'string' && body.accountEmail.trim()
        ? body.accountEmail.trim().toLowerCase()
        : DEFAULT_ACCOUNT_EMAIL

    if (accountEmail.length > 160 || !EMAIL_REGEX.test(accountEmail)) {
      return NextResponse.json(
        { ok: false, error: 'Correo corporativo inválido (accountEmail). Ejemplo: ap@tacosgavilan.com' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      )
    }

    const pcLabel = mode === 'carlos' ? 'PC de Carlos' : 'PC de Yasmin'
    const tokenLabel =
      mode === 'carlos' ? 'PC de Carlos (Prod + Localhost)' : 'PC de Yasmin (Produccion)'
    const zipFileName =
      mode === 'carlos' ? 'TacosGavilan_Sync_PC_Carlos.zip' : 'TacosGavilan_Sync_PC_Yasmin.zip'

    // 1. Cargar los 9 archivos estáticos (disco + fallback embebido en TS sin ENOENT) antes de emitir la llave
    const { entries: staticEntries, source: extensionSource } = loadExtensionStaticEntries()

    // 2. Generar nueva llave Multi-PC y agregarla sin revocar otras computadoras activas
    const tokenId = `tok_${crypto.randomBytes(8).toString('hex')}`
    const rawToken = `teg_dsync_${crypto.randomBytes(32).toString('hex')}`
    const hash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex')
    const prefix = rawToken.slice(0, 18)
    const createdAt = new Date().toISOString()
    const createdBy = String(auth.user?.email || 'admin').trim().toLowerCase()

    const { data: existingRow, error: lookupErr } = await supabaseAdmin
      .from('integrations')
      .select('id, realm_id, access_token')
      .eq('service_name', EXTENSION_TOKEN_SERVICE_NAME)
      .maybeSingle()

    if (lookupErr) {
      return NextResponse.json(
        { ok: false, error: `Error leyendo llaves existentes: ${lookupErr.message}` },
        { status: 500, headers: { 'Cache-Control': 'no-store' } }
      )
    }

    const prevActive = parseExistingActiveTokens(existingRow?.access_token, existingRow?.realm_id)
    const newEntry: StoredExtensionTokenEntry = {
      id: tokenId,
      hash,
      prefix,
      accountEmail,
      label: tokenLabel,
      scopes: [...EXTENSION_SCOPES],
      createdAt,
      createdBy,
      lastUsedAt: null,
      revoked: false,
    }

    const nextActive = [...prevActive, newEntry].slice(-MAX_ACTIVE_TOKENS)
    const envelope: StoredExtensionTokenEnvelope = {
      hash: newEntry.hash,
      prefix: newEntry.prefix,
      accountEmail: newEntry.accountEmail,
      label: newEntry.label,
      scopes: newEntry.scopes,
      createdAt: newEntry.createdAt,
      createdBy: newEntry.createdBy,
      lastUsedAt: null,
      revoked: false,
      revokedAt: null,
      revokedBy: null,
      tokens: nextActive,
    }

    const serializedEnvelope = JSON.stringify(envelope)
    const expiresAt = new Date(Date.now() + 3650 * 86400000).toISOString()

    if (existingRow?.id) {
      const { error: updErr } = await supabaseAdmin
        .from('integrations')
        .update({
          realm_id: accountEmail,
          access_token: serializedEnvelope,
          refresh_token: 'scoped_extension_token',
          token_type: 'SHA256_TOKEN',
          expires_at: expiresAt,
          updated_at: createdAt,
        })
        .eq('id', existingRow.id)
      if (updErr) {
        return NextResponse.json(
          { ok: false, error: `Error guardando nueva llave de instalador: ${updErr.message}` },
          { status: 500, headers: { 'Cache-Control': 'no-store' } }
        )
      }
    } else {
      const { error: insErr } = await supabaseAdmin.from('integrations').insert({
        service_name: EXTENSION_TOKEN_SERVICE_NAME,
        realm_id: accountEmail,
        access_token: serializedEnvelope,
        refresh_token: 'scoped_extension_token',
        token_type: 'SHA256_TOKEN',
        expires_at: expiresAt,
        updated_at: createdAt,
      })
      if (insErr) {
        return NextResponse.json(
          { ok: false, error: `Error insertando nueva llave de instalador: ${insErr.message}` },
          { status: 500, headers: { 'Cache-Control': 'no-store' } }
        )
      }
    }

    // 3. Construir preset-config.json y 1_INSTALAR_AQUI.bat dinámicamente
    const presetConfigJson =
      JSON.stringify(
        {
          token: rawToken,
          accountEmail,
          productionOrigin: PRODUCTION_ORIGIN,
          syncProduction: true,
          syncLocalhost: mode === 'carlos',
          autoSyncEnabled: true,
          pcLabel,
        },
        null,
        2
      ) + '\n'

    const batBuf = buildWindowsInstallerBat({
      pcLabel,
      accountEmail,
      mode,
    })

    const zipEntries: ZipEntryInput[] = [
      { name: '1_INSTALAR_AQUI.bat', data: batBuf },
      ...staticEntries,
      {
        name: 'tacos-gavilan-delivery-sync/preset-config.json',
        data: Buffer.from(presetConfigJson, 'utf8'),
      },
    ]

    const zipBuffer = buildStandardZipArchive(zipEntries, new Date())

    return new NextResponse(new Uint8Array(zipBuffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${zipFileName}"`,
        'Content-Length': String(zipBuffer.length),
        'Cache-Control': 'no-store',
        'X-Extension-Source': extensionSource,
        'X-Extension-Token-Id': tokenId,
        'X-Extension-Token-Prefix': prefix,
      },
    })
  } catch (err: any) {
    console.error('[sync-session/installer POST] Error:', err)
    return NextResponse.json(
      { ok: false, error: err?.message || 'Error interno generando paquete instalador ZIP.' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    )
  }
}
