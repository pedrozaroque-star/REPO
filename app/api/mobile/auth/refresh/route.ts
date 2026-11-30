/**
 * @module app/api/mobile/auth/refresh/route
 * @description Endpoint de renovación segura de sesión JWT de Supabase Auth para la app móvil de clientes
 * de Tacos Gavilan (`AuthContext` auto-refresh en Wave 2).
 *
 * @businessRules
 * - Acepta `{ refresh_token: string }` (o alias `refreshToken`) en `POST` y renueva la sesión usando
 *   un cliente stateless de Supabase Auth con llave pública (`refreshSession({ refresh_token })`).
 * - Aplica límite de frecuencia acotado por IP confiable (`x-vercel-forwarded-for` / `x-real-ip`, 20 req/min).
 * - Carga el perfil del comensal desde `public.app_users` usando proyección explícita (CERO `SELECT *`)
 *   y oculta el placeholder interno `em_...` en `user.phone`.
 * - Retorna `HTTP 401` (`INVALID_REFRESH_TOKEN`) cuando el refresh token es inválido, revocado o expirado.
 *
 * @dataFlow
 * - App Móvil `POST /api/mobile/auth/refresh` -> Rate Limit IP -> Supabase Auth `refreshSession` ->
 *   `public.app_users` -> `{ ok: true, token, refreshToken, userId, session, user }`.
 *
 * @notes
 * - Creado en Wave 1A (2026-11-30) para renovar automáticamente JWTs de comensales antes de expirar sin
 *   pedir un nuevo código OTP en cada sesión.
 */

import { type NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  corsHeaders,
  corsResponse,
  extractTrustedClientIp,
  jsonError,
  jsonOk,
  readBoundedJsonBody,
} from '@/app/api/mobile/_helpers'
import {
  createStatelessAnonAuthClient,
  normalizeDisplayPhone,
} from '@/lib/mobile-auth-email'
import { checkRateLimit } from '@/lib/storefront/rate-limit'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const REFRESH_RATE_LIMIT_PER_MIN = 20
const APP_USER_COLUMNS =
  'id, phone, first_name, last_name, email, avatar_url, created_at, updated_at' as const

export async function OPTIONS(): Promise<NextResponse> {
  return corsResponse()
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const isEn = (request.headers.get('Accept-Language') || '').toLowerCase().startsWith('en')
  try {
    const ip = extractTrustedClientIp(request.headers)
    const rl = checkRateLimit(`mobile-auth-refresh:ip:${ip}`, REFRESH_RATE_LIMIT_PER_MIN, 60_000)
    if (!rl.allowed) {
      return NextResponse.json(
        {
          ok: false,
          code: 'RATE_LIMITED',
          error: isEn
            ? `Too many refresh attempts. Please wait ${rl.retryAfterSeconds}s.`
            : `Demasiados intentos de renovación. Espera ${rl.retryAfterSeconds}s.`,
        },
        {
          status: 429,
          headers: { ...corsHeaders(), 'Retry-After': String(rl.retryAfterSeconds) },
        }
      )
    }

    const parsedBody = await readBoundedJsonBody<{
      refresh_token?: unknown
      refreshToken?: unknown
    }>(request, 16 * 1024)

    if (!parsedBody.ok) {
      return jsonError(parsedBody.message, parsedBody.status, parsedBody.code)
    }

    const rawToken =
      typeof parsedBody.body?.refresh_token === 'string'
        ? parsedBody.body.refresh_token.trim()
        : typeof parsedBody.body?.refreshToken === 'string'
        ? parsedBody.body.refreshToken.trim()
        : ''

    if (!rawToken || rawToken.length < 10 || rawToken.length > 4096) {
      return jsonError(
        isEn ? 'Valid refresh_token is required.' : 'Se requiere un refresh_token válido.',
        400,
        'VALIDATION_ERROR'
      )
    }

    const authClient = createStatelessAnonAuthClient()
    const { data, error } = await authClient.auth.refreshSession({
      refresh_token: rawToken,
    })

    if (error || !data?.session || !data?.user) {
      return jsonError(
        isEn
          ? 'Session expired. Please sign in again.'
          : 'Tu sesión expiró. Por favor inicia sesión nuevamente.',
        401,
        'INVALID_REFRESH_TOKEN'
      )
    }

    const authUserId = data.user.id
    const { data: userRecord, error: profileErr } = await supabaseAdmin
      .from('app_users')
      .select(APP_USER_COLUMNS)
      .eq('id', authUserId)
      .maybeSingle()

    if (profileErr) {
      console.error('[MOBILE AUTH REFRESH] Error consultando app_users:', profileErr.message)
      return jsonError(
        isEn ? 'Could not load user profile.' : 'No fue posible cargar tu perfil.',
        500,
        'INTERNAL_ERROR'
      )
    }

    const normalizedUser = userRecord
      ? {
          ...userRecord,
          phone: normalizeDisplayPhone(userRecord.phone),
        }
      : {
          id: authUserId,
          phone: '',
          first_name: '',
          last_name: '',
          email: data.user.email || null,
          avatar_url: null,
          created_at: data.user.created_at || new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }

    return jsonOk({
      token: data.session.access_token,
      refreshToken: data.session.refresh_token,
      userId: authUserId,
      session: {
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        expires_at: data.session.expires_at,
      },
      user: normalizedUser,
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'unknown'
    console.error('[MOBILE AUTH REFRESH] Error inesperado:', msg)
    return jsonError(
      isEn ? 'Internal server error. Please try again.' : 'Error interno del servidor. Intenta de nuevo.',
      500,
      'INTERNAL_ERROR'
    )
  }
}
