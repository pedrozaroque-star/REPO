/**
 * @module api/devices/track
 * @description Endpoint ligero de ingesta de telemetría de dispositivos para el registro total de
 *              equipos que se conectan a la app y sistema de Tacos Gavilan.
 *
 * @businessRules
 * - Acepta beacons tanto de sesiones autenticadas (Staff/Empleados) como de pantallas públicas
 *   (Kioskos, TVs Menú, Order Ready Board, Tabletas Delivery, Portal `/ordenar`, `/login`).
 * - **Seguridad anti-suplantación**: JAMÁS confía en identidad de usuario enviada en el body JSON;
 *   resuelve el usuario exclusivamente verificando la firma HS256 del JWT vía `getServerUser(request)`.
 *   Asimismo, restringe `eventType` de clientes únicamente a `'session_start' | 'kiosk_boot'` (jamás
 *   permite forjar `login_*` ni `token_refresh`).
 * - Aplica rate limiting estricto en memoria por IP (`30 req/min`) y por `deviceUid` (`10 req/min`)
 *   para proteger Supabase `ci_small` (2 GB RAM) contra bucles o tráfico anómalo.
 * - Sincroniza la cookie de primera parte `teg_device_id` (1 año) para unificar visitas y logins
 *   del mismo equipo físico.
 *
 * @dataFlow
 * - `components/DeviceTelemetryTracker.tsx` -> POST `/api/devices/track` -> `getServerUser()` +
 *   `upsertDeviceAndAccessLog()` -> `public.system_devices` + `public.device_access_logs`.
 *
 * @notes
 * - [2026-12-01] Blindaje anti-spoofing en `eventType`: solo `'session_start' | 'kiosk_boot'` se aceptan
 *   desde cliente; cualquier otro valor (incluyendo `login_*` y `token_refresh`) se omite (`undefined`)
 *   para que el servidor derive el tipo desde `surfaceType`.
 */

import { NextResponse } from 'next/server'
import { checkRateLimit, getServerUser } from '@/lib/auth-server'
import {
  ALLOWED_CLIENT_TRACK_EVENT_TYPES,
  DEVICE_UID_COOKIE_NAME,
  sanitizeDeviceUid,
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
    const cleanUid = sanitizeDeviceUid(body.deviceUid) || net.cookieDeviceUid
    if (cleanUid) {
      const uidRl = checkRateLimit(`dev_track:uid:${cleanUid}`, 10, 60_000)
      if (uidRl.limited) {
        return NextResponse.json(
          { ok: false, error: 'Device rate limit exceeded', retryAfterSec: uidRl.retryAfterSec },
          { status: 429, headers: NO_STORE_HEADERS }
        )
      }
    }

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

    const res = NextResponse.json(
      {
        ok: true,
        deviceUid: saved.deviceUid,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    )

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
  } catch (err: any) {
    console.error('❌ [api/devices/track] Error:', err?.message || err)
    return NextResponse.json(
      { ok: false, error: 'Error registrando telemetría de dispositivo' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}
