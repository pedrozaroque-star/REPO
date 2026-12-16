/**
 * @module lib/remote-control-server
 * @description Helpers exclusivos de servidor (Node.js) para el Centro de Control Remoto de Sucursales:
 *              generación y hash SHA-256 de tokens por PC (`teg_dev_...`), validación estricta de rol Admin activo,
 *              autenticación de agentes Windows, expiración automática de comandos vencidos y rate limiting.
 *
 * @businessRules
 * - **Cero Secretos de Supabase en Tiendas**: Las PCs jamás reciben `SUPABASE_SERVICE_ROLE_KEY`; cada PC utiliza
 *   un token revocable único almacenado únicamente como hash SHA-256 en `remote_fleet_devices.agent_token_hash`.
 * - **Acceso Exclusivo Admin**: Toda administración de flota, generación de instaladores y emisión de comandos
 *   exige JWT válido con rol `'admin'` Y usuario activo en `public.users` (`is_active !== false`).
 * - **Expiración Preventiva**: Los comandos `pending`/`dispatched` cuya fecha `expires_at` haya vencido pasan
 *   automáticamente a `expired` antes de ser entregados al agente para evitar reinicios inesperados en hora pico.
 *
 * @dataFlow
 * - API Routes (`/api/remote-control/*`) -> `requireActiveAdmin()` / `authenticateWindowsAgent()` -> `supabaseAdmin`.
 */

import crypto from 'crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { checkRateLimit, getServerUser, safeTimingEqual, verifyAdminAuthAsync } from '@/lib/auth-server'
import {
  getRemoteBroadcastTopic,
  getRemoteScreenBroadcastTopic,
  getRemoteStoreDisplayName,
  type RemoteFleetDevice,
} from '@/lib/remote-control'

export const AGENT_TOKEN_PREFIX_TAG = 'teg_dev_'
export const MAX_COMMAND_OUTPUT_CHARS = 16_000
const EXPIRE_SWEEP_THROTTLE_MS = 60_000
const lastExpireSweepByScope = new Map<string, number>()

export function generateDeviceAgentToken(): {
  plainToken: string
  tokenHash: string
  tokenPrefix: string
} {
  const randomHex = crypto.randomBytes(32).toString('hex')
  const plainToken = `${AGENT_TOKEN_PREFIX_TAG}${randomHex}`
  const tokenHash = hashAgentToken(plainToken)
  const tokenPrefix = plainToken.slice(0, 14)
  return { plainToken, tokenHash, tokenPrefix }
}

export function hashAgentToken(plainToken: string): string {
  return crypto.createHash('sha256').update(plainToken.trim(), 'utf8').digest('hex')
}

export function extractClientIp(request: Request): string {
  const xff = request.headers.get('x-forwarded-for')
  if (xff) {
    const first = xff.split(',')[0]?.trim()
    if (first) return first.slice(0, 64)
  }
  const realIp = request.headers.get('x-real-ip')?.trim()
  if (realIp) return realIp.slice(0, 64)
  return 'unknown'
}

export function truncateCommandOutput(raw: unknown, maxChars = MAX_COMMAND_OUTPUT_CHARS): string | null {
  if (raw === null || raw === undefined) return null
  const text = String(raw)
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`
}

export interface ActiveAdminAuthResult {
  authorized: boolean
  userId?: string
  userName?: string
  email?: string
  response?: NextResponse
}

/**
 * Exige rol `admin` mediante `verifyAdminAuth` + verificación de estado activo vía `getServerUser`.
 */
export async function requireActiveAdmin(request: Request): Promise<ActiveAdminAuthResult> {
  const baseCheck = await verifyAdminAuthAsync(request, { allowCron: false })
  if (!baseCheck.authorized) {
    return {
      authorized: false,
      response:
        baseCheck.response ||
        NextResponse.json({ error: baseCheck.error || 'No autorizado' }, { status: baseCheck.status || 401 }),
    }
  }

  const serverUser = await getServerUser(request)
  if (!serverUser || serverUser.role.toLowerCase() !== 'admin') {
    return {
      authorized: false,
      response: NextResponse.json(
        { error: 'Acceso denegado: Usuario administrador inactivo o sin permisos' },
        { status: 403 }
      ),
    }
  }

  return {
    authorized: true,
    userId: String(serverUser.id),
    userName: serverUser.name || serverUser.email || 'Admin',
    email: serverUser.email,
  }
}

export interface RemoteControlAccessResult {
  authorized: boolean
  mode: 'admin' | 'manager_install' | 'none'
  userId?: string
  userName?: string
  email?: string
  role?: string
  storeId?: number | null
  storeCode?: string | null
  storeName?: string | null
  targetDeviceId?: string | null
  targetDevice?: RemoteFleetDevice | null
  alreadyInstalled?: boolean
  response?: NextResponse
}

const MANAGER_INSTALL_ROLES = new Set(['manager', 'general_manager', 'gerente'])

/**
 * Sucursales sin manager titular cubiertas temporalmente por su supervisor asignado
 * para descargar e instalar la PC de oficina (auto-revocable al reportar primer heartbeat).
 */
const SUPERVISOR_VACANT_STORE_OVERRIDES: Record<string, string> = {
  'willian@tacosgavilan.com': 'BELL',
}

/**
 * Resuelve acceso al módulo Control Remoto PCs (`/admin/control-remoto`):
 * - `admin`: acceso completo a las 15 sucursales y todos los equipos.
 * - `manager` / `general_manager` / `gerente` (o supervisor cubriendo tienda sin manager como Bell):
 *   acceso TEMPORAL restringido ÚNICAMENTE a la PC de Oficina (`office_speaker_pc`) de esa sucursal
 *   mientras `last_heartbeat_at IS NULL`. En el instante en que la PC completa su instalación y envía
 *   su primer heartbeat, el acceso se revoca automáticamente (`alreadyInstalled: true`, HTTP 403).
 */
export async function resolveRemoteControlAccess(request: Request): Promise<RemoteControlAccessResult> {
  const serverUser = await getServerUser(request)
  if (!serverUser) {
    return {
      authorized: false,
      mode: 'none',
      response: NextResponse.json({ error: 'No autorizado' }, { status: 401 }),
    }
  }

  const normalizedRole = String(serverUser.role || '').trim().toLowerCase()
  if (normalizedRole === 'admin') {
    return {
      authorized: true,
      mode: 'admin',
      userId: String(serverUser.id),
      userName: serverUser.name || serverUser.email || 'Admin',
      email: serverUser.email,
      role: 'admin',
    }
  }

  const normalizedEmail = String(serverUser.email || '').trim().toLowerCase()
  const supervisorOverrideStoreCode =
    normalizedRole === 'supervisor' ? SUPERVISOR_VACANT_STORE_OVERRIDES[normalizedEmail] || null : null

  if (!MANAGER_INSTALL_ROLES.has(normalizedRole) && !supervisorOverrideStoreCode) {
    return {
      authorized: false,
      mode: 'none',
      role: normalizedRole,
      response: NextResponse.json(
        { error: 'Acceso denegado: este módulo está reservado para administración.' },
        { status: 403 }
      ),
    }
  }

  let storeRow: { id: number; code: string | null; name: string | null; is_active: boolean | null } | null = null
  let numericStoreId: number | null = null

  if (supervisorOverrideStoreCode) {
    const { data, error } = await supabaseAdmin
      .from('stores')
      .select('id, code, name, is_active')
      .eq('code', supervisorOverrideStoreCode)
      .maybeSingle()
    if (!error && data && data.is_active !== false) {
      storeRow = data as any
      numericStoreId = Number(data.id)
    }
  } else {
    numericStoreId = Number(serverUser.store_id)
    if (!Number.isInteger(numericStoreId) || numericStoreId <= 0) {
      return {
        authorized: false,
        mode: 'none',
        role: normalizedRole,
        response: NextResponse.json(
          { error: 'Tu usuario no tiene una sucursal asignada para instalar la PC.' },
          { status: 403 }
        ),
      }
    }

    const { data, error } = await supabaseAdmin
      .from('stores')
      .select('id, code, name, is_active')
      .eq('id', numericStoreId)
      .maybeSingle()
    if (!error && data && data.is_active !== false) {
      storeRow = data as any
    }
  }

  if (!storeRow || !storeRow.code) {
    return {
      authorized: false,
      mode: 'none',
      role: normalizedRole,
      storeId: numericStoreId,
      response: NextResponse.json(
        { error: 'No se encontró la sucursal activa asociada a tu usuario.' },
        { status: 403 }
      ),
    }
  }

  const storeCode = String(storeRow.code).trim().toUpperCase()
  const storeName = getRemoteStoreDisplayName(storeCode) || String(storeRow.name || storeCode)

  const { data: pcRow, error: pcErr } = await supabaseAdmin
    .from('remote_fleet_devices')
    .select(
      'id, store_code, device_type, device_role, device_key, display_name, agent_token_prefix, enrollment_status, remote_tool_provider, desired_config, telemetry, agent_version, last_heartbeat_at, last_command_ack_at, last_ip, notes, hardware_brand, hardware_model, serial_number, mac_address, cpu_model, photo_url, photo_storage_path, created_at, updated_at'
    )
    .eq('store_code', storeCode)
    .eq('device_type', 'windows_pc')
    .eq('device_role', 'office_speaker_pc')
    .maybeSingle()

  if (pcErr || !pcRow) {
    return {
      authorized: false,
      mode: 'none',
      role: normalizedRole,
      storeId: numericStoreId,
      storeCode,
      storeName,
      response: NextResponse.json(
        { error: `No existe una PC de Oficina registrada para ${storeName}.` },
        { status: 403 }
      ),
    }
  }

  const cleanPc = stripDeviceSecrets(pcRow) as RemoteFleetDevice
  if (cleanPc.last_heartbeat_at) {
    return {
      authorized: false,
      mode: 'none',
      userId: String(serverUser.id),
      userName: serverUser.name || serverUser.email || 'Manager',
      email: serverUser.email,
      role: normalizedRole,
      storeId: numericStoreId,
      storeCode,
      storeName,
      targetDeviceId: cleanPc.id,
      targetDevice: cleanPc,
      alreadyInstalled: true,
      response: NextResponse.json(
        {
          error: `La PC de ${storeName} ya está conectada. Tu acceso temporal a este módulo se cerró automáticamente.`,
          alreadyInstalled: true,
          storeCode,
          storeName,
        },
        { status: 403 }
      ),
    }
  }

  return {
    authorized: true,
    mode: 'manager_install',
    userId: String(serverUser.id),
    userName: serverUser.name || serverUser.email || 'Manager',
    email: serverUser.email,
    role: normalizedRole,
    storeId: numericStoreId,
    storeCode,
    storeName,
    targetDeviceId: cleanPc.id,
    targetDevice: cleanPc,
    alreadyInstalled: false,
  }
}

export interface AgentAuthResult {
  authenticated: boolean
  device?: RemoteFleetDevice
  response?: NextResponse
}

/**
 * Autentica un agente Windows por token `Authorization: Bearer teg_dev_...`
 * validando hash SHA-256 en tiempo constante y bloqueando equipos revocados.
 */
export async function authenticateWindowsAgent(request: Request): Promise<AgentAuthResult> {
  const ip = extractClientIp(request)
  const rl = checkRateLimit(`remote_agent_ip:${ip}`, 180, 60_000)
  if (rl.limited) {
    return {
      authenticated: false,
      response: NextResponse.json(
        { error: 'Demasiadas peticiones del agente', retryAfterSec: rl.retryAfterSec },
        { status: 429 }
      ),
    }
  }

  const authHeader = request.headers.get('authorization') || request.headers.get('Authorization') || ''
  const xAgentToken = request.headers.get('x-teg-agent-token') || ''
  const rawToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : xAgentToken.trim()

  if (!rawToken || !rawToken.startsWith(AGENT_TOKEN_PREFIX_TAG) || rawToken.length < 40) {
    return {
      authenticated: false,
      response: NextResponse.json({ error: 'Token de agente inválido o ausente' }, { status: 401 }),
    }
  }

  const candidateHash = hashAgentToken(rawToken)

  const { data: device, error } = await supabaseAdmin
    .from('remote_fleet_devices')
    .select(
      'id, store_code, device_type, device_role, device_key, display_name, agent_token_hash, enrollment_status, desired_config, telemetry, agent_version, hardware_brand, hardware_model, photo_url, photo_storage_path'
    )
    .eq('agent_token_hash', candidateHash)
    .maybeSingle()

  if (error || !device || !device.agent_token_hash) {
    return {
      authenticated: false,
      response: NextResponse.json({ error: 'Dispositivo no autorizado' }, { status: 401 }),
    }
  }

  if (!safeTimingEqual(device.agent_token_hash, candidateHash)) {
    return {
      authenticated: false,
      response: NextResponse.json({ error: 'Dispositivo no autorizado' }, { status: 401 }),
    }
  }

  if (device.enrollment_status === 'revoked') {
    return {
      authenticated: false,
      response: NextResponse.json({ error: 'Token revocado por administrador' }, { status: 403 }),
    }
  }

  return {
    authenticated: true,
    device: device as unknown as RemoteFleetDevice,
  }
}

/**
 * Marca como `expired` cualquier comando pendiente cuyo `expires_at` ya venció.
 * Incluye throttle en memoria (60s global / 5 min por dispositivo) para evitar UPDATEs
 * redundantes en tablas vacías desde heartbeats de dispositivos.
 */
export async function expireStaleCommands(
  deviceId?: string,
  options?: { force?: boolean }
): Promise<void> {
  const scopeKey = deviceId || '__all__'
  const nowMs = Date.now()
  const ttlMs = deviceId ? 300_000 : EXPIRE_SWEEP_THROTTLE_MS
  if (!options?.force) {
    const lastRun = lastExpireSweepByScope.get(scopeKey) || 0
    if (nowMs - lastRun < ttlMs) return
  }
  lastExpireSweepByScope.set(scopeKey, nowMs)
  if (lastExpireSweepByScope.size > 200) {
    lastExpireSweepByScope.clear()
    lastExpireSweepByScope.set(scopeKey, nowMs)
  }

  const nowIso = new Date(nowMs).toISOString()
  let query = supabaseAdmin
    .from('remote_fleet_commands')
    .update({
      status: 'expired',
      completed_at: nowIso,
      error_message: 'Comando expirado sin respuesta antes del tiempo límite.',
    })
    .in('status', ['pending', 'dispatched'])
    .lt('expires_at', nowIso)

  if (deviceId) {
    query = query.eq('device_id', deviceId)
  }

  await query
}

/**
 * Emite un ping ligero vía Supabase Realtime Broadcast hacia las tabletas/TVs destino
 * para que ejecuten comandos remotos en < 500 ms sin requerir polling agresivo.
 */
export async function broadcastRemoteControlWakeup(
  targets: Array<{ store_code: string; device_role: string; device_type: string; id: string }>,
  commandType: string
): Promise<void> {
  const baseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/+$/, '')
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()
  if (!baseUrl || !serviceKey) return

  const webTargets = targets.filter(
    (d) => d.device_type === 'android_tablet' || d.device_type === 'tv_display'
  )
  if (webTargets.length === 0) return

  const seenTopics = new Set<string>()
  const messages: Array<{ topic: string; event: string; payload: Record<string, unknown> }> = []
  const nowIso = new Date().toISOString()

  for (const d of webTargets) {
    const topic = getRemoteBroadcastTopic(d.store_code, d.device_role)
    if (seenTopics.has(topic)) continue
    seenTopics.add(topic)
    messages.push({
      topic,
      event: 'command_queued',
      payload: {
        storeCode: d.store_code,
        deviceRole: d.device_role,
        commandType,
        sentAt: nowIso,
      },
    })
  }

  if (messages.length === 0) return

  try {
    await fetch(`${baseUrl}/realtime/v1/api/broadcast`, {
      method: 'POST',
      signal: AbortSignal.timeout(2_000),
      headers: {
        'Content-Type': 'application/json',
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
      },
      body: JSON.stringify({ messages }),
    })
  } catch {
    // Non-blocking: fallback polling guarantees delivery even if broadcast fails
  }
}

/**
 * Reenvía un cuadro JPEG efímero en RAM vía Supabase Realtime Broadcast hacia el visor
 * del Administrador en `/admin/control-remoto` sin escribir blobs en PostgreSQL ni en Storage.
 */
export async function broadcastRemoteScreenFrame(params: {
  deviceId: string
  sessionId: string
  frameSeq: number
  imageBase64: string
  origWidth: number
  origHeight: number
  sentWidth: number
  sentHeight: number
  byteSize: number
  capturedAt: string
  monitorCount?: number
  activeMonitorIndex?: number
  monitors?: Array<{ index: number; width: number; height: number; primary: boolean }>
}): Promise<boolean> {
  const baseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim().replace(/\/+$/, '')
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()
  if (!baseUrl || !serviceKey) return false

  const topic = getRemoteScreenBroadcastTopic(params.deviceId, params.sessionId)
  try {
    const res = await fetch(`${baseUrl}/realtime/v1/api/broadcast`, {
      method: 'POST',
      signal: AbortSignal.timeout(4_000),
      headers: {
        'Content-Type': 'application/json',
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
      },
      body: JSON.stringify({
        messages: [
          {
            topic,
            event: 'screen_frame',
            payload: {
              sessionId: params.sessionId,
              frameSeq: params.frameSeq,
              imageBase64: params.imageBase64,
              origWidth: params.origWidth,
              origHeight: params.origHeight,
              sentWidth: params.sentWidth,
              sentHeight: params.sentHeight,
              byteSize: params.byteSize,
              capturedAt: params.capturedAt,
              monitorCount: params.monitorCount ?? 1,
              activeMonitorIndex: params.activeMonitorIndex ?? 0,
              monitors: params.monitors ?? [],
            },
          },
        ],
      }),
    })
    return res.ok
  } catch {
    return false
  }
}

/**
 * Sanitiza un registro de dispositivo para nunca devolver `agent_token_hash` a la UI.
 */
export function stripDeviceSecrets<T extends Record<string, any>>(row: T): Omit<T, 'agent_token_hash'> {
  const copy = { ...row }
  delete copy.agent_token_hash
  return copy
}

export function resolvePublicBaseUrl(request: Request): string {
  // Los endpoints /api/remote-control/agent/* viven en el despliegue de SM TEG (`tacosgavilan.vercel.app`),
  // NUNCA en `localhost` ni en el sitio público estático `tacosgavilan.com` (que devuelve 308 -> 404 en /api/).
  const isInvalidAgentHost = (hostOrUrl: string): boolean => {
    const clean = hostOrUrl.trim().toLowerCase()
    return (
      !clean ||
      /localhost|127\.0\.0\.1/.test(clean) ||
      /^https?:\/\/(www\.)?tacosgavilan\.com(\/|$)/.test(clean) ||
      /^(www\.)?tacosgavilan\.com(:\d+)?$/.test(clean)
    )
  }

  const host = (request.headers.get('x-forwarded-host') || request.headers.get('host') || '').trim()
  if (host && !isInvalidAgentHost(host)) {
    const proto = request.headers.get('x-forwarded-proto') || 'https'
    return `${proto}://${host}`.replace(/\/+$/, '')
  }

  const envUrl = process.env.NEXT_PUBLIC_APP_URL || ''
  if (envUrl && /^https?:\/\//i.test(envUrl.trim()) && !isInvalidAgentHost(envUrl)) {
    return envUrl.trim().replace(/\/+$/, '')
  }

  return 'https://tacosgavilan.vercel.app'
}
