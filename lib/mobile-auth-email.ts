/**
 * @module lib/mobile-auth-email
 * @description Servicio de generación, firmado criptográfico (HMAC-SHA256) y despacho inmediato por correo
 * electrónico (Gmail OAuth2 / SMTP oficial de Tacos Gavilan) de códigos de verificación OTP de 6 dígitos
 * para Tacos Gavilan App.
 *
 * @businessRules
 * - Nombre oficial de la marca: estrictamente **Tacos Gavilan** (nunca "Tacos El Gavilan").
 * - Emite códigos numéricos reales de 6 dígitos (`100000`..`999999` inclusive) con vigencia de 10 minutos
 *   en `public.app_mobile_otp_challenges` e invalida atómicamente cualquier reto previo no consumido del mismo correo.
 * - Rechaza estrictamente comodines SQL (`%`), caracteres de control y correos malformados mediante `EMAIL_REGEX` +
 *   `isValidMobileEmail` y consulta siempre por igualdad exacta `.eq('email', cleanEmail)` (CERO `.ilike`).
 * - Fail-closed en rate limiting: si Supabase falla durante `checkEmailOtpRateLimit`, bloquea el envío (`db_error` -> 503).
 * - Protección de cuentas internas TEG (`public.users.auth_id`): JAMÁS sobrescribe la contraseña de un usuario
 *   existente en `auth.users`; emite sesiones reales vía `auth.admin.generateLink({ type: 'magiclink' })` +
 *   `verifyOtp({ token_hash, type: 'magiclink' })`.
 * - Envía un correo HTML bilingüe (Inglés / Español) desde `noreply@tacosgavilan.com` vía `sendSystemEmail()`
 *   con `skipRecipientGuard: true` (evitando escaneos de `toast_employees` y reescritura de alias en flujo público).
 * - Cuentas de revisión (`reviewer@tacosgavilan.com`, `apple@tacosgavilan.com`, `google@tacosgavilan.com`)
 *   permanecen bloqueadas por defecto en producción salvo opt-in explícito `ALLOW_REVIEWER_TEST_OTP === 'true'`.
 *
 * @dataFlow
 * - `POST /api/mobile/auth/send-otp` -> `checkEmailOtpRateLimit` + `issueEmailOtpChallenge` -> `sendMobileOtpEmail`.
 * - `POST /api/mobile/auth/verify-otp` -> Verificación constante (`crypto.timingSafeEqual`) + consumo atómico ->
 *   `findOrCreateEmailAuthUser` -> `generateLink(magiclink)` + `verifyOtp(token_hash)` -> JWT real de Supabase Auth.
 *
 * @notes
 * - [2026-11-12] Migrado OTP desde `auth.users.user_metadata` hacia `public.app_mobile_otp_challenges`, eliminados fallbacks de secretos hardcodeados y reemplazado `listUsers(1000)` por RPC `get_auth_user_id_by_email`.
 * - [2026-11-30] Wave 1A: eliminados todos los `.ilike` (anti-wildcard `%`/`_`), invalidación previa contra OTPs zombi, fail-closed en rate limit DB, emisión de sesión sin sobrescribir contraseñas en `auth.users` (protegiendo 67 cuentas staff), `randomInt(100000, 1000000)` y `skipRecipientGuard: true`.
 */

import crypto from 'crypto'
import { createClient } from '@supabase/supabase-js'
import { supabaseAdmin } from './supabase'
import { sendSystemEmail } from './system-mailer'

export const EMAIL_OTP_TTL_MS = 10 * 60 * 1000 // 10 minutos
export const APP_REVIEW_TEST_CODE = '123456'

/**
 * Expresión regular práctica y segura (RFC-compatible) que rechaza estrictamente `%`,
 * comillas, espacios y caracteres de control, permitiendo correos reales con `.`, `_`, `+`, `-`.
 */
export const EMAIL_REGEX =
  /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i

const NON_ROUTABLE_OTP_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'localhost',
  'invalid',
  'test.com',
])

export function normalizeMobileEmail(raw?: string | null): string {
  return String(raw || '').trim().toLowerCase()
}

export function isValidMobileEmail(raw?: string | null): boolean {
  const clean = normalizeMobileEmail(raw)
  if (!clean || clean.length > 120) return false
  if (clean.includes('%') || clean.includes('..')) return false
  return EMAIL_REGEX.test(clean)
}

function isNonRoutableOtpDomain(email: string): boolean {
  const domain = email.split('@')[1]?.toLowerCase() || ''
  if (!domain) return true
  if (NON_ROUTABLE_OTP_DOMAINS.has(domain)) return true
  return domain.endsWith('.invalid') || domain.endsWith('.local') || domain.endsWith('.example')
}

export function createStatelessAnonAuthClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || ''
  const key = anonKey || process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  })
}

function requireMobileOtpSecret(): string {
  const secret =
    process.env.MOBILE_OTP_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_JWT_SECRET
  if (!secret || !secret.trim()) {
    throw new Error(
      'Configuración de seguridad faltante: MOBILE_OTP_SECRET o SUPABASE_SERVICE_ROLE_KEY es requerido.'
    )
  }
  return secret.trim()
}

export function buildUniqueEmailPhonePlaceholder(authUserId: string): string {
  return `em_${authUserId.replace(/-/g, '').slice(0, 14)}`
}

export function normalizeDisplayPhone(phone?: string | null): string {
  if (!phone) return ''
  if (phone.startsWith('em_')) return ''
  return phone
}

/**
 * Verifica si un `auth.users.id` está vinculado a personal interno en `public.users.auth_id`.
 */
export async function isInternalStaffAuthUser(authUserId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('users')
    .select('id')
    .eq('auth_id', authUserId)
    .limit(1)
    .maybeSingle()

  if (error) {
    // Fail-safe conservador: si no podemos confirmar, tratar como protegido para no dañar credenciales
    console.warn('[MobileAuthEmail] Error verificando vínculo staff en public.users:', error.message)
    return true
  }
  return Boolean(data?.id)
}

async function findExistingEmailAuthUserId(cleanEmail: string): Promise<string | null> {
  const normalized = normalizeMobileEmail(cleanEmail)

  // 1. Buscar primero en public.app_users por igualdad exacta (CERO .ilike)
  const { data: existingAppUser, error: appLookupErr } = await supabaseAdmin
    .from('app_users')
    .select('id, phone, email')
    .eq('email', normalized)
    .limit(1)
    .maybeSingle()

  if (appLookupErr) {
    throw new Error(`Error buscando perfil de usuario: ${appLookupErr.message}`)
  }

  if (existingAppUser?.id) {
    return existingAppUser.id
  }

  // 2. Búsqueda O(1) en auth.users vía RPC indexado (usa lower(email) = lower(trim(p_email)))
  const { data: rpcUserId, error: rpcErr } = await supabaseAdmin.rpc('get_auth_user_id_by_email', {
    p_email: normalized,
  })
  if (rpcErr) {
    throw new Error(rpcErr.message)
  }
  if (typeof rpcUserId === 'string' && rpcUserId.trim()) {
    const authId = rpcUserId.trim()
    const { error: upsertErr } = await supabaseAdmin
      .from('app_users')
      .upsert(
        {
          id: authId,
          phone: buildUniqueEmailPhonePlaceholder(authId),
          first_name: '',
          last_name: '',
          email: normalized,
          avatar_url: null,
        },
        { onConflict: 'id' }
      )
    if (upsertErr) {
      throw new Error(`Error sincronizando app_users para authId existente: ${upsertErr.message}`)
    }
    return authId
  }

  return null
}

/**
 * Crea o recupera el usuario autenticado en Supabase Auth y `public.app_users`
 * ÚNICAMENTE después de verificar el código OTP o aprobar cuenta oficial de App Review.
 */
export async function findOrCreateEmailAuthUser(
  cleanEmail: string
): Promise<{ authUserId: string; freshlyCreated: boolean }> {
  const normalized = normalizeMobileEmail(cleanEmail)
  const existingId = await findExistingEmailAuthUserId(normalized)
  if (existingId) {
    return { authUserId: existingId, freshlyCreated: false }
  }

  // Crear usuario nuevo en auth.users con contraseña aleatoria de alta entropía
  const randomInitialPassword = `TG!${crypto.randomBytes(24).toString('hex')}#9a`
  const { data: createdAuth, error: createErr } = await supabaseAdmin.auth.admin.createUser({
    email: normalized,
    password: randomInitialPassword,
    email_confirm: true,
    user_metadata: { auth_channel: 'email_otp' },
  })

  if (!createErr && createdAuth?.user?.id) {
    const authUserId = createdAuth.user.id
    const { error: upsertErr } = await supabaseAdmin
      .from('app_users')
      .upsert(
        {
          id: authUserId,
          phone: buildUniqueEmailPhonePlaceholder(authUserId),
          first_name: '',
          last_name: '',
          email: normalized,
          avatar_url: null,
        },
        { onConflict: 'id' }
      )
    if (upsertErr) {
      await supabaseAdmin.auth.admin.deleteUser(authUserId).catch(() => {})
      throw new Error(upsertErr.message)
    }
    return { authUserId, freshlyCreated: true }
  }

  // Si ya existía en auth.users por condición de carrera concurrente
  const racedId = await findExistingEmailAuthUserId(normalized)
  if (!racedId) {
    throw new Error(createErr?.message || 'Unable to locate or create auth user.')
  }

  return { authUserId: racedId, freshlyCreated: false }
}

/**
 * Emite una sesión JWT real de Supabase Auth SIN sobrescribir jamás la contraseña de `auth.users`
 * (protegiendo las cuentas internas de personal vinculadas mediante `public.users.auth_id`).
 */
export async function mintSupabaseSessionForEmail(
  cleanEmail: string
): Promise<{
  ok: true
  authUserId: string
  accessToken: string
  refreshToken: string
  expiresAt?: number
} | {
  ok: false
  error: string
}> {
  const normalized = normalizeMobileEmail(cleanEmail)
  const { data: linkData, error: linkErr } = await supabaseAdmin.auth.admin.generateLink({
    type: 'magiclink',
    email: normalized,
  })

  const tokenHash = linkData?.properties?.hashed_token
  if (linkErr || !tokenHash) {
    return {
      ok: false,
      error: linkErr?.message || 'No se pudo emitir enlace criptográfico de sesión.',
    }
  }

  const anonClient = createStatelessAnonAuthClient()
  const { data: verifyData, error: verifyErr } = await anonClient.auth.verifyOtp({
    token_hash: tokenHash,
    type: 'magiclink',
  })

  if (verifyErr || !verifyData?.session || !verifyData?.user) {
    return {
      ok: false,
      error: verifyErr?.message || 'No se pudo verificar el token de sesión.',
    }
  }

  return {
    ok: true,
    authUserId: verifyData.user.id,
    accessToken: verifyData.session.access_token,
    refreshToken: verifyData.session.refresh_token,
    expiresAt: verifyData.session.expires_at,
  }
}

export async function checkEmailOtpRateLimit(
  cleanEmail: string,
  clientIp?: string | null
): Promise<{
  allowed: boolean
  reason?: 'locked' | 'cooldown' | 'email_quota' | 'ip_quota' | 'db_error'
  retryAfterSec?: number
}> {
  const normalized = normalizeMobileEmail(cleanEmail)
  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const window15mIso = new Date(nowMs - 15 * 60 * 1000).toISOString()
  const isReviewer = isAppReviewTestEmail(normalized)

  const { data: recentForEmail, error: recentErr } = await supabaseAdmin
    .from('app_mobile_otp_challenges')
    .select('created_at, locked_until')
    .eq('email', normalized)
    .gte('created_at', window15mIso)
    .order('created_at', { ascending: false })
    .limit(10)

  if (recentErr) {
    console.error('[MobileAuthEmail] Fail-closed rate limit (email query error):', recentErr.message)
    return {
      allowed: false,
      reason: 'db_error',
      retryAfterSec: 15,
    }
  }

  if (recentForEmail && recentForEmail.length > 0) {
    const latest = recentForEmail[0]
    if (latest.locked_until) {
      const lockedUntilMs = Date.parse(latest.locked_until)
      if (!Number.isNaN(lockedUntilMs) && lockedUntilMs > nowMs) {
        return {
          allowed: false,
          reason: 'locked',
          retryAfterSec: Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 1000)),
        }
      }
    }

    if (!isReviewer) {
      const latestMs = Date.parse(latest.created_at)
      if (!Number.isNaN(latestMs) && nowMs - latestMs < 45 * 1000) {
        return {
          allowed: false,
          reason: 'cooldown',
          retryAfterSec: Math.max(1, Math.ceil((45 * 1000 - (nowMs - latestMs)) / 1000)),
        }
      }
      if (recentForEmail.length >= 5) {
        return {
          allowed: false,
          reason: 'email_quota',
          retryAfterSec: 15 * 60,
        }
      }
    }
  }

  if (clientIp && (!isReviewer || process.env.NODE_ENV === 'production')) {
    const { count, error: ipCountErr } = await supabaseAdmin
      .from('app_mobile_otp_challenges')
      .select('id', { count: 'exact', head: true })
      .eq('client_ip', clientIp)
      .gte('created_at', window15mIso)
      .lte('created_at', nowIso)

    if (ipCountErr) {
      console.error('[MobileAuthEmail] Fail-closed rate limit (ip query error):', ipCountErr.message)
      return {
        allowed: false,
        reason: 'db_error',
        retryAfterSec: 15,
      }
    }

    if ((count || 0) >= 20) {
      return {
        allowed: false,
        reason: 'ip_quota',
        retryAfterSec: 15 * 60,
      }
    }
  }

  return { allowed: true }
}

/**
 * Invalida atómicamente todos los retos OTP previos no consumidos de este correo (anti-OTP zombi)
 * y registra el nuevo reto en `public.app_mobile_otp_challenges` SIN crear cuentas en `auth.users`.
 */
export async function issueEmailOtpChallenge(
  cleanEmail: string,
  code: string,
  clientIp?: string | null
): Promise<string> {
  const normalized = normalizeMobileEmail(cleanEmail)
  const nowIso = new Date().toISOString()

  // Invalidar cualquier reto previo no consumido del mismo correo antes de emitir uno nuevo
  const { error: invalidateErr } = await supabaseAdmin
    .from('app_mobile_otp_challenges')
    .update({ consumed_at: nowIso })
    .eq('email', normalized)
    .is('consumed_at', null)

  if (invalidateErr) {
    throw new Error(`Unable to invalidate prior OTP challenges: ${invalidateErr.message}`)
  }

  const otpHash = hashEmailOtpCode(normalized, code)
  const expiresAtIso = new Date(Date.now() + EMAIL_OTP_TTL_MS).toISOString()

  const { data, error } = await supabaseAdmin
    .from('app_mobile_otp_challenges')
    .insert({
      email: normalized,
      code_hash: otpHash,
      client_ip: clientIp || null,
      attempts: 0,
      max_attempts: 5,
      expires_at: expiresAtIso,
    })
    .select('id')
    .single()

  if (error || !data?.id) {
    throw new Error(error?.message || 'Unable to store OTP challenge')
  }

  return data.id
}

export async function revokeEmailOtpChallenge(challengeId: string): Promise<void> {
  if (!challengeId) return
  await supabaseAdmin.from('app_mobile_otp_challenges').delete().eq('id', challengeId)
}

export async function saveEmailOtpForUser(
  cleanEmail: string,
  code: string,
  clientIp?: string | null
): Promise<string> {
  return issueEmailOtpChallenge(cleanEmail, code, clientIp)
}

export async function verifyEmailOtpAndSignIn(
  cleanEmail: string,
  code: string
): Promise<{
  ok: boolean
  authUserId?: string
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  errorCode?: 'INVALID_OTP' | 'LOCKED' | 'AUTH_ERROR'
}> {
  const normalized = normalizeMobileEmail(cleanEmail)
  const trimmedCode = code.trim()

  if (!isValidMobileEmail(normalized)) {
    return { ok: false, errorCode: 'INVALID_OTP' }
  }

  const isReviewer = isAppReviewTestEmail(normalized)

  if (isReviewer) {
    const expectedDigest = crypto.createHmac('sha256', requireMobileOtpSecret()).update(APP_REVIEW_TEST_CODE).digest()
    const candidateDigest = crypto.createHmac('sha256', requireMobileOtpSecret()).update(trimmedCode).digest()
    if (
      expectedDigest.length !== candidateDigest.length ||
      !crypto.timingSafeEqual(expectedDigest, candidateDigest)
    ) {
      return { ok: false, errorCode: 'INVALID_OTP' }
    }
  } else {
    const { data: challenge, error: challengeErr } = await supabaseAdmin
      .from('app_mobile_otp_challenges')
      .select('id, code_hash, attempts, max_attempts, locked_until, expires_at')
      .eq('email', normalized)
      .is('consumed_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (challengeErr || !challenge) {
      return { ok: false, errorCode: 'INVALID_OTP' }
    }

    const nowMs = Date.now()
    if (challenge.locked_until && Date.parse(challenge.locked_until) > nowMs) {
      return { ok: false, errorCode: 'LOCKED' }
    }

    const expiresAtMs = Date.parse(challenge.expires_at)
    if (Number.isNaN(expiresAtMs) || nowMs > expiresAtMs) {
      // Marcar reto expirado como consumido sin bloquear injustamente al usuario
      await supabaseAdmin
        .from('app_mobile_otp_challenges')
        .update({ consumed_at: new Date(nowMs).toISOString() })
        .eq('id', challenge.id)
      return { ok: false, errorCode: 'INVALID_OTP' }
    }

    const isValid = verifyEmailOtpHash(normalized, trimmedCode, challenge.code_hash, expiresAtMs)

    if (!isValid) {
      const nextAttempts = Number(challenge.attempts || 0) + 1
      const maxAttempts = Number(challenge.max_attempts || 5)
      const shouldLock = nextAttempts >= maxAttempts
      const lockedUntil = shouldLock ? new Date(nowMs + 15 * 60 * 1000).toISOString() : null

      await supabaseAdmin
        .from('app_mobile_otp_challenges')
        .update({
          attempts: nextAttempts,
          ...(lockedUntil ? { locked_until: lockedUntil } : {}),
        })
        .eq('id', challenge.id)

      return { ok: false, errorCode: shouldLock ? 'LOCKED' : 'INVALID_OTP' }
    }

    // Consumo atómico de un solo uso para evitar replay race conditions
    const { data: claimed, error: claimErr } = await supabaseAdmin
      .from('app_mobile_otp_challenges')
      .update({ consumed_at: new Date(nowMs).toISOString() })
      .eq('id', challenge.id)
      .is('consumed_at', null)
      .select('id')
      .maybeSingle()

    if (claimErr || !claimed?.id) {
      return { ok: false, errorCode: 'INVALID_OTP' }
    }
  }

  const { authUserId } = await findOrCreateEmailAuthUser(normalized)
  const { data: userRes, error: getUserErr } = await supabaseAdmin.auth.admin.getUserById(authUserId)

  if (getUserErr || !userRes?.user) {
    return { ok: false, errorCode: 'AUTH_ERROR' }
  }

  // Asegurar que la sesión emitida corresponda al correo real de auth.users
  const authEmail = normalizeMobileEmail(userRes.user.email || normalized)

  // Emitir sesión real vía generateLink(magiclink) + verifyOtp(token_hash) SIN sobrescribir jamás la contraseña
  const minted = await mintSupabaseSessionForEmail(authEmail)
  if (!minted.ok) {
    console.error('[MobileAuthEmail] Error emitiendo sesión magiclink:', minted.error)
    return { ok: false, errorCode: 'AUTH_ERROR' }
  }

  // Actualizar metadato last_verified_at únicamente en cuentas NO staff (o sin tocar password)
  const isStaff = await isInternalStaffAuthUser(authUserId)
  if (!isStaff) {
    const meta = (userRes.user.user_metadata as Record<string, unknown>) || {}
    const { error: metaErr } = await supabaseAdmin.auth.admin.updateUserById(authUserId, {
      email_confirm: true,
      user_metadata: {
        ...meta,
        last_verified_at: new Date().toISOString(),
      },
    })
    if (metaErr) {
      console.warn('[MobileAuthEmail] Advertencia actualizando last_verified_at:', metaErr.message)
    }
  }

  return {
    ok: true,
    authUserId: minted.authUserId,
    accessToken: minted.accessToken,
    refreshToken: minted.refreshToken,
    expiresAt: minted.expiresAt,
  }
}

const EXPLICIT_REVIEWER_EMAIL_ALLOWLIST = new Set(
  (
    process.env.APP_REVIEW_TEST_EMAILS ||
    'reviewer@tacosgavilan.com,apple@tacosgavilan.com,google@tacosgavilan.com'
  )
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
)

export function isAppReviewTestEmail(email: string): boolean {
  if (process.env.ENABLE_APP_REVIEW_TEST_ACCOUNTS === 'false') {
    return false
  }
  const clean = normalizeMobileEmail(email)
  if (!clean) return false

  if (process.env.NODE_ENV === 'production') {
    if (process.env.ALLOW_REVIEWER_TEST_OTP !== 'true') {
      return false
    }
    // Never allow wildcard *@tacosgavilan.test in production
    if (clean.endsWith('@tacosgavilan.test')) {
      return false
    }
    return EXPLICIT_REVIEWER_EMAIL_ALLOWLIST.has(clean)
  }

  return EXPLICIT_REVIEWER_EMAIL_ALLOWLIST.has(clean) || clean.endsWith('@tacosgavilan.test')
}

export function generateEmailOtpCode(email: string): string {
  if (isAppReviewTestEmail(email)) {
    return APP_REVIEW_TEST_CODE
  }
  // Upper bound es exclusivo en crypto.randomInt -> 1_000_000 incluye 999999
  return crypto.randomInt(100000, 1000000).toString()
}

export function hashEmailOtpCode(email: string, code: string): string {
  const secret = requireMobileOtpSecret()
  return crypto
    .createHmac('sha256', secret)
    .update(`email-otp:${normalizeMobileEmail(email)}:${code.trim()}`)
    .digest('hex')
}

export function verifyEmailOtpHash(
  email: string,
  code: string,
  expectedHash?: string | null,
  expiresAtMs?: number | null
): boolean {
  if (isAppReviewTestEmail(email) && code.trim() === APP_REVIEW_TEST_CODE) {
    return true
  }
  if (!expectedHash || !expiresAtMs) return false
  if (Date.now() > Number(expiresAtMs)) return false

  const computed = hashEmailOtpCode(email, code)
  try {
    const a = Buffer.from(computed, 'hex')
    const b = Buffer.from(expectedHash, 'hex')
    if (a.length !== b.length) return false
    return crypto.timingSafeEqual(a, b)
  } catch {
    return false
  }
}

export function buildDeterministicEmailAuthPassword(email: string): string {
  const secretSeed = requireMobileOtpSecret()
  const hash = crypto
    .createHmac('sha256', secretSeed)
    .update(`email-auth:${normalizeMobileEmail(email)}`)
    .digest('hex')
  return `TG!${hash.slice(0, 24)}#9a`
}

export function generateMobileOtpEmailHtml(code: string, isEn: boolean): string {
  const title = isEn
    ? 'Your Tacos Gavilan Verification Code'
    : 'Tu Código de Verificación de Tacos Gavilan'
  const subtitle = isEn
    ? 'Enter this 6-digit code in the Tacos Gavilan App to sign in to your account:'
    : 'Ingresa este código de 6 dígitos en la aplicación de Tacos Gavilan para iniciar sesión en tu cuenta:'
  const expiryNote = isEn
    ? 'This code is valid for 10 minutes. If you did not request this code, you can safely ignore this email.'
    : 'Este código es válido por 10 minutos. Si no solicitaste este código, puedes ignorar este correo con seguridad.'

  return `
<!DOCTYPE html>
<html lang="${isEn ? 'en' : 'es'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
</head>
<body style="margin: 0; padding: 24px 12px; background-color: #121212; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #ffffff;">
  <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" style="max-width: 520px; background-color: #1a1a1c; border-radius: 20px; overflow: hidden; border: 1px solid #2e2e32;">
          <tr>
            <td style="background: linear-gradient(135deg, #DA291C 0%, #9E1B12 100%); padding: 24px; text-align: center; border-bottom: 3px solid #FFC72C;">
              <div style="font-size: 11px; font-weight: 900; letter-spacing: 2.5px; color: #FFC72C; text-transform: uppercase;">
                TACOS GAVILAN • SINCE 1992
              </div>
              <div style="font-size: 22px; font-weight: 900; color: #FFFFFF; margin-top: 6px; letter-spacing: 0.5px;">
                ${title}
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding: 28px 24px; text-align: center;">
              <p style="margin: 0 0 20px 0; font-size: 14px; line-height: 1.6; color: #d4d4d8;">
                ${subtitle}
              </p>
              <div style="display: inline-block; background-color: #111113; border: 2px solid #FFC72C; border-radius: 16px; padding: 16px 32px; margin: 4px 0 22px 0;">
                <span style="font-size: 34px; font-weight: 900; letter-spacing: 10px; color: #FFC72C; font-family: 'Courier New', Courier, monospace;">
                  ${code}
                </span>
              </div>
              <p style="margin: 0; font-size: 12px; line-height: 1.5; color: #a1a1aa;">
                ${expiryNote}
              </p>
            </td>
          </tr>
          <tr>
            <td style="background-color: #141416; padding: 16px 24px; text-align: center; border-top: 1px solid #27272a;">
              <p style="margin: 0; font-size: 11px; color: #71717a;">
                Tacos Gavilan • 15 Official Locations in Southern California
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `.trim()
}

export async function sendMobileOtpEmail(
  recipientEmail: string,
  code: string,
  isEn = false
): Promise<{ ok: boolean; error?: string }> {
  const cleanEmail = normalizeMobileEmail(recipientEmail)

  if (!isValidMobileEmail(cleanEmail)) {
    return {
      ok: false,
      error: isEn
        ? 'Please enter a valid email address.'
        : 'Por favor ingresa un correo electrónico válido.',
    }
  }

  // Para correos de revisión/prueba automatizada (@tacosgavilan.test o reviewer@tacosgavilan.com), no requiere despacho externo
  if (isAppReviewTestEmail(cleanEmail)) {
    return { ok: true }
  }

  if (isNonRoutableOtpDomain(cleanEmail)) {
    return {
      ok: false,
      error: isEn
        ? 'Please enter a deliverable email address.'
        : 'Por favor ingresa una dirección de correo electrónico válida y entregable.',
    }
  }

  const subject = isEn
    ? `${code} is your Tacos Gavilan verification code`
    : `${code} es tu código de verificación de Tacos Gavilan`

  try {
    const html = generateMobileOtpEmailHtml(code, isEn)

    // skipRecipientGuard: true evita cargar toda la tabla toast_employees en el flujo público de OTP
    // y garantiza que jamás se redirija un OTP de un comensal a otro buzón corporativo.
    await sendSystemEmail({
      fromName: 'Tacos Gavilan',
      to: cleanEmail,
      subject,
      html,
      skipRecipientGuard: true,
    })

    return { ok: true }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'SMTP error'
    console.error('[MobileAuthEmail] Error enviando código OTP por correo:', msg)
    return {
      ok: false,
      error: isEn
        ? 'Could not send verification email. Please verify your email address and try again.'
        : 'No se pudo enviar el correo de verificación. Verifica tu dirección de correo e inténtalo de nuevo.',
    }
  }
}
