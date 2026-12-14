/**
 * @module api/devices/track
 * @description Endpoint ligero de ingesta de telemetría de dispositivos para el registro total de
 *              equipos que se conectan a la app y sistema de Tacos Gavilan, además de canal de
 *              control de cierre de sesión forzado para pestañas revocadas o dispositivos bloqueados.
 *
 * @businessRules
 * - Acepta beacons tanto de sesiones autenticadas (Staff/Empleados) como de pantallas públicas
 *   (Kioskos, TVs Menú, Order Ready Board, Tabletas Delivery, Portal `/ordenar`, `/login`).
 * - **Seguridad anti-suplantación**: JAMÁS confía en identidad de usuario enviada en el body JSON;
 *   resuelve el usuario exclusivamente verificando la firma HS256 del JWT vía `getServerUser(request)`.
 *   Asimismo, restringe `eventType` de clientes únicamente a `'session_start' | 'kiosk_boot'` (jamás
 *   permite forjar `login_*` ni `token_refresh`).
 * - **Cierre de Sesión Forzado Seguro**: Inspecciona la firma HS256 y el `iat` del JWT entrante incluso
 *   cuando `getServerUser` devuelve `null` por revocación. Si la ruta NO pertenece a
 *   `isExemptPublicTrackingPath` y el dispositivo está bloqueado (`is_blocked`) o el token precede a
 *   `device.force_logout_after` / `user.sessions_revoked_after`, responde `{ action: 'force_logout', reason }`.
 * - **Blindaje de Pantallas Públicas**: JAMÁS retorna `action: 'force_logout'` en rutas exentas
 *   (`/clientes`, `/feedback-publico`, `/evaluacion/kiosk`, `/tv`, `/t/`, `/mantenimiento/registro`,
 *   `/ordenar`, `/training/portal`, `/admin/blindaje-delivery/empaque`, `/tablet/blindaje-delivery`,
 *   `/login`, `/auth`).
 * - Aplica rate limiting estricto en memoria por IP (`30 req/min`) y por `deviceUid` (`10 req/min`)
 *   para proteger Supabase `ci_small` (2 GB RAM) contra bucles o tráfico anómalo.
 * - Sincroniza la cookie de primera parte `teg_device_id` (1 año) para unificar visitas y logins
 *   del mismo equipo físico.
 *
 * @dataFlow
 * - `components/DeviceTelemetryTracker.tsx` -> POST `/api/devices/track` -> `inspectIncomingToken()` +
 *   `getServerUser()` + `upsertDeviceAndAccessLog()` + `checkDeviceRevocationStatus()` ->
 *   `public.system_devices` + `public.device_access_logs`.
 *
 * @notes
 * - [2026-12-01] Blindaje anti-spoofing en `eventType`: solo `'session_start' | 'kiosk_boot'` se aceptan
 *   desde cliente; cualquier otro valor (incluyendo `login_*` y `token_refresh`) se omite (`undefined`)
 *   para que el servidor derive el tipo desde `surfaceType`.
 * - [2026-12-02] Integrado canal `action: 'force_logout'` con exención estricta de pantallas públicas.
 */

import { NextResponse } from 'next/server'
import jwt from 'jsonwebtoken'
import {
  checkDeviceRevocationStatus,
  checkRateLimit,
  checkUserSessionRevoked,
  extractDeviceUidFromRequest,
  extractTokenIssuedAtInfo,
  getJwtSecret,
  getServerUser,
} from '@/lib/auth-server'
import {
  ALLOWED_CLIENT_TRACK_EVENT_TYPES,
  DEVICE_UID_COOKIE_NAME,
  isDeviceRevocationPending,
  isExemptPublicTrackingPath,
  sanitizeDeviceUid,
  sanitizeRoutePath,
  type DeviceAccessEventType,
  type DeviceClientTelemetryInput,
} from '@/lib/device-telemetry'
import {
  extractRequestNetworkMeta,
  upsertDeviceAndAccessLog,
  type AuthenticatedActorSnapshot,
} from '@/lib/device-telemetry-server'

export const dynamic = 'force-dynamic'
export const maxDuration = 15

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }

interface DecodedTrackJwtPayload {
  sub?: string | number
  email?: string
  role?: string
  user_role?: string
  user_type?: string
  iat?: number
  iat_ms?: number
}

function getErrorMessage(err: unknown): string | null {
  if (err instanceof Error && err.message) return err.message
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = (err as { message?: unknown }).message
    if (typeof msg === 'string' && msg.trim()) return msg
  }
  return null
}

interface InspectedIncomingToken {
  hasStaffOrEmployeeToken: boolean
  tokenIatMs: number | null
  tokenHasMs: boolean
  tokenUserId: string | null
  tokenEmail: string | null
  tokenUserType: 'staff' | 'employee' | null
}

function inspectIncomingToken(request: Request): InspectedIncomingToken {
  const empty: InspectedIncomingToken = {
    hasStaffOrEmployeeToken: false,
    tokenIatMs: null,
    tokenHasMs: false,
    tokenUserId: null,
    tokenEmail: null,
    tokenUserType: null,
  }

  const secret = getJwtSecret()
  if (!secret) return empty

  const candidates: string[] = []
  const authHeader = request.headers.get('authorization') || request.headers.get('Authorization')
  if (authHeader?.startsWith('Bearer ')) {
    const bearer = authHeader.substring(7).trim()
    if (bearer && bearer !== 'null' && bearer !== 'undefined') {
      candidates.push(bearer)
    }
  }

  const cookieHeader = request.headers.get('cookie') || request.headers.get('Cookie') || ''
  if (cookieHeader) {
    const match = cookieHeader.match(/(?:^|;\s*)teg_token=([^;]+)/)
    if (match?.[1]) {
      let val = match[1].trim()
      try {
        val = decodeURIComponent(val)
      } catch {
        // use raw cookie value
      }
      if (val && !candidates.includes(val)) {
        candidates.push(val)
      }
    }
  }

  for (const candidate of candidates) {
    try {
      const verified = jwt.verify(candidate, secret, {
        algorithms: ['HS256'],
        ignoreExpiration: true,
      })
      if (!verified || typeof verified !== 'object') continue
      const decoded = verified as DecodedTrackJwtPayload
      if (!decoded.sub || !decoded.email) continue
      if (String(decoded.sub) === 'internal-cron') continue
      if (decoded.role === 'authenticated' && !decoded.user_role && !decoded.user_type) continue

      const { iatMs, hasMs } = extractTokenIssuedAtInfo(decoded)
      return {
        hasStaffOrEmployeeToken: true,
        tokenIatMs: iatMs,
        tokenHasMs: hasMs,
        tokenUserId: String(decoded.sub),
        tokenEmail: String(decoded.email).trim().toLowerCase(),
        tokenUserType: decoded.user_type === 'employee' ? 'employee' : 'staff',
      }
    } catch {
      // Ignorar tokens con firma inválida
    }
  }

  return empty
}

export async function POST(request: Request) {
  try {
    const net = extractRequestNetworkMeta(request)
    const ipKey = `dev_track:ip:${net.ipAddress || 'unknown'}`
    const ipRl = checkRateLimit(ipKey, 30, 60_000)
    if (ipRl.limited) {
      return NextResponse.json(
        { ok: false, error: 'Rate limit exceeded', retryAfterSec: ipRl.retryAfterSec },
        { status: 429, headers: NO_STORE_HEADERS }
      )
    }

    let rawBody: unknown = null
    const contentType = (request.headers.get('content-type') || '').toLowerCase()
    try {
      if (contentType.includes('application/json') || contentType.includes('text/plain')) {
        const text = await request.text()
        if (text && text.length <= 16_000) {
          rawBody = JSON.parse(text)
        }
      } else {
        rawBody = await request.json()
      }
    } catch {
      return NextResponse.json(
        { ok: false, error: 'Payload inválido' },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    const body = (
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {}
    ) as DeviceClientTelemetryInput
    const reqDeviceUid = extractDeviceUidFromRequest(request)
    const cleanUid = sanitizeDeviceUid(body.deviceUid) || reqDeviceUid || net.cookieDeviceUid
    if (cleanUid) {
      const uidRl = checkRateLimit(`dev_track:uid:${cleanUid}`, 10, 60_000)
      if (uidRl.limited) {
        return NextResponse.json(
          { ok: false, error: 'Device rate limit exceeded', retryAfterSec: uidRl.retryAfterSec },
          { status: 429, headers: NO_STORE_HEADERS }
        )
      }
    }

    // Inspeccionar JWT entrante incluso si ya fue revocado para poder notificar force_logout al cliente
    const tokenInfo = inspectIncomingToken(request)

    // Seguridad estricta: jamás confiar en identidad de usuario enviada por el cliente
    const serverUser = await getServerUser(request)
    let actor: AuthenticatedActorSnapshot | null = null
    if (serverUser) {
      const roleLower = String(serverUser.role || '').trim().toLowerCase()
      const userType = roleLower === 'employee' ? 'employee' : 'staff'
      const firstStoreFromIds =
        Array.isArray(serverUser.store_ids) && serverUser.store_ids.length > 0
          ? serverUser.store_ids[0]
          : null
      const firstStoreFromScope =
        Array.isArray(serverUser.store_scope) && serverUser.store_scope.length === 1
          ? serverUser.store_scope[0]
          : null

      actor = {
        userId: serverUser.id,
        userEmail: serverUser.email,
        userName: serverUser.name,
        userRole: roleLower,
        userType,
        storeId: serverUser.store_id ?? firstStoreFromIds ?? firstStoreFromScope ?? null,
      }
    }

    // Anti-spoofing: nunca permitir que el cliente forje `login_*` ni `token_refresh`.
    // Solo se aceptan `'session_start' | 'kiosk_boot'`; cualquier otro valor se omite (`undefined`)
    // para que el servidor lo derive desde `surfaceType`.
    const normalizedClientEvent =
      typeof body.eventType === 'string' ? body.eventType.trim().toLowerCase() : ''
    const safeClientEventType: DeviceAccessEventType | undefined =
      ALLOWED_CLIENT_TRACK_EVENT_TYPES.has(normalizedClientEvent as DeviceAccessEventType)
        ? (normalizedClientEvent as DeviceAccessEventType)
        : undefined

    const saved = await upsertDeviceAndAccessLog({
      request,
      telemetry: {
        ...body,
        deviceUid: cleanUid || undefined,
        eventType: safeClientEventType,
      },
      actor,
    })

    if (saved.ignored) {
      return NextResponse.json(
        { ok: true, ignored: true },
        { status: 200, headers: NO_STORE_HEADERS }
      )
    }

    const effectivePath = sanitizeRoutePath(body.path) || '/'
    const isExemptPath =
      isExemptPublicTrackingPath(body.path) || isExemptPublicTrackingPath(effectivePath)

    let forceLogoutReason: 'device_blocked' | 'session_revoked' | null = null
    if (!isExemptPath) {
      const effectiveUid = saved.deviceUid || cleanUid
      const iatForCheck = tokenInfo.hasStaffOrEmployeeToken ? tokenInfo.tokenIatMs : null
      const iatHasMs = tokenInfo.hasStaffOrEmployeeToken ? tokenInfo.tokenHasMs : false

      const checkPendingUnauthRevocation = (devRev: {
        hasForceLogout?: boolean
        forceLogoutAfterMs?: number | null
      }): boolean => {
        if (!devRev.hasForceLogout || !devRev.forceLogoutAfterMs) return false
        if (effectivePath === '/') return false
        return isDeviceRevocationPending({
          force_logout_after: new Date(devRev.forceLogoutAfterMs).toISOString(),
          last_login_at: saved.lastLoginAt ?? null,
        })
      }

      const primaryDevRev = await checkDeviceRevocationStatus(effectiveUid, iatForCheck, iatHasMs)
      if (primaryDevRev.blocked) {
        forceLogoutReason = 'device_blocked'
      } else if (tokenInfo.hasStaffOrEmployeeToken && primaryDevRev.revoked) {
        forceLogoutReason = 'session_revoked'
      } else if (!tokenInfo.hasStaffOrEmployeeToken && checkPendingUnauthRevocation(primaryDevRev)) {
        forceLogoutReason = 'session_revoked'
      }

      if (!forceLogoutReason && reqDeviceUid && reqDeviceUid !== effectiveUid) {
        const reqDevRev = await checkDeviceRevocationStatus(reqDeviceUid, iatForCheck, iatHasMs)
        if (reqDevRev.blocked) {
          forceLogoutReason = 'device_blocked'
        } else if (tokenInfo.hasStaffOrEmployeeToken && reqDevRev.revoked) {
          forceLogoutReason = 'session_revoked'
        } else if (!tokenInfo.hasStaffOrEmployeeToken && checkPendingUnauthRevocation(reqDevRev)) {
          forceLogoutReason = 'session_revoked'
        }
      }

      if (
        !forceLogoutReason &&
        tokenInfo.hasStaffOrEmployeeToken &&
        tokenInfo.tokenUserType === 'staff' &&
        tokenInfo.tokenUserId &&
        tokenInfo.tokenEmail &&
        tokenInfo.tokenIatMs !== null
      ) {
        const userRevoked = await checkUserSessionRevoked(
          tokenInfo.tokenUserId,
          tokenInfo.tokenEmail,
          tokenInfo.tokenIatMs,
          tokenInfo.tokenHasMs
        )
        if (userRevoked) {
          forceLogoutReason = 'session_revoked'
        }
      }
    }

    const res = NextResponse.json(
      forceLogoutReason
        ? {
            ok: true,
            deviceUid: saved.deviceUid,
            action: 'force_logout' as const,
            reason: forceLogoutReason,
          }
        : {
            ok: true,
            deviceUid: saved.deviceUid,
          },
      { status: 200, headers: NO_STORE_HEADERS }
    )

    if (forceLogoutReason) {
      res.cookies.set('teg_token', '', {
        httpOnly: false,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/',
        maxAge: 0,
      })
    }

    if (saved.deviceUid && saved.deviceUid !== net.cookieDeviceUid && !saved.deviceUid.startsWith('srv_')) {
      res.cookies.set(DEVICE_UID_COOKIE_NAME, saved.deviceUid, {
        httpOnly: false,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/',
        maxAge: 365 * 24 * 60 * 60,
      })
    }

    return res
  } catch (err: unknown) {
    console.error('❌ [api/devices/track] Error:', getErrorMessage(err) || err)
    return NextResponse.json(
      { ok: false, error: 'Error registrando telemetría de dispositivo' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}
