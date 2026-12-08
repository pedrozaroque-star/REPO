/**
 * @module app/api/mobile/user/profile/route
 * @description Endpoint autenticado de lectura y actualización del perfil del comensal móvil
 * (nombre, apellido, correo electrónico y teléfono) en `public.app_users` para Tacos Gavilan App.
 *
 * @businessRules
 * - Requiere autenticación válida mediante Bearer JWT de Supabase Auth (`getAuthUser`).
 * - Permite consultar (`GET`) y actualizar (`PUT` / `POST`) `first_name`, `last_name` y `phone` del propio comensal.
 * - Impide modificar `app_users.email` hacia un correo no verificado en cuentas autenticadas por correo
 *   (`400 EMAIL_CHANGE_REQUIRES_VERIFICATION`); en cuentas creadas por teléfono sin correo, permite registrar
 *   un correo válido validado contra `isValidMobileEmail` y colisiones exactas `.eq('email', rawEmail)` (CERO `.ilike`).
 * - Valida colisiones de teléfono abarcando formatos legacy y normalizados (`.in('phone', [p10, '+1'+p10, '1'+p10])`).
 * - Oculta en la respuesta el placeholder técnico `em_...` de la columna `phone` cuando el usuario aún no registra teléfono.
 *
 * @dataFlow
 * - App Móvil (`GET` / `PUT` `/api/mobile/user/profile`) -> `getAuthUser` -> `supabaseAdmin.from('app_users')` -> JSON `{ ok: true, user }`.
 *
 * @notes
 * - Sincronizado con `AuthContext.updateProfile`, `app/(tabs)/account.tsx` (V1) y `components/customer-app-v2/*` (V2).
 * - [2026-11-30] Wave 1A: `maxDuration = 30`, eliminación de `.ilike`, validación de colisión telefónica multi-formato (`+1`/`1`/10 dígitos), bloqueo de cambio de correo sin verificación OTP y remoción de fugas `err.message` en HTTP 500.
 * - [2026-12-08] UX Batch 4: Permite limpiar explícitamente el teléfono opcional (`phone: null` o `""`) en cuentas autenticadas por correo restableciendo el placeholder único `em_...` (oculto en respuesta vía `normalizeDisplayPhone`), preservando el teléfono en cuentas telefónicas o cuando `phone` no viene en el payload.
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  corsResponse,
  getAuthUser,
  isAuthSuccess,
  jsonOk,
  jsonError,
  readBoundedJsonBody,
} from '@/app/api/mobile/_helpers'
import {
  buildUniqueEmailPhonePlaceholder,
  isValidMobileEmail,
  normalizeDisplayPhone,
  normalizeMobileEmail,
} from '@/lib/mobile-auth-email'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const PROFILE_SELECT_COLUMNS =
  'id, phone, first_name, last_name, email, avatar_url, created_at, updated_at' as const

export async function OPTIONS(): Promise<NextResponse> {
  return corsResponse()
}

function normalizePhone10Optional(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const digits = raw.replace(/\D/g, '')
  if (digits.length === 11 && digits.startsWith('1')) {
    return digits.slice(1, 11)
  }
  return digits.slice(0, 10)
}

async function checkPhoneConflict(
  rawPhone10: string,
  excludeUserId: string
): Promise<{ conflict: boolean; error?: string }> {
  const candidates = [rawPhone10, `+1${rawPhone10}`, `1${rawPhone10}`]
  const { data, error } = await supabaseAdmin
    .from('app_users')
    .select('id')
    .in('phone', candidates)
    .neq('id', excludeUserId)
    .limit(1)
    .maybeSingle()

  if (error) {
    return { conflict: false, error: error.message }
  }
  return { conflict: Boolean(data?.id) }
}

async function checkEmailConflict(
  normalizedEmail: string,
  excludeUserId: string
): Promise<{ conflict: boolean; error?: string }> {
  const { data, error } = await supabaseAdmin
    .from('app_users')
    .select('id')
    .eq('email', normalizedEmail)
    .neq('id', excludeUserId)
    .limit(1)
    .maybeSingle()

  if (error) {
    return { conflict: false, error: error.message }
  }
  return { conflict: Boolean(data?.id) }
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const isEn = (request.headers.get('Accept-Language') || '').toLowerCase().startsWith('en')
  try {
    const authResult = await getAuthUser(request)
    if (!isAuthSuccess(authResult)) {
      return jsonError(authResult.error, 401)
    }

    const { data: userRecord, error } = await supabaseAdmin
      .from('app_users')
      .select(PROFILE_SELECT_COLUMNS)
      .eq('id', authResult.userId)
      .maybeSingle()

    if (error) {
      console.error('[MOBILE PROFILE] Error consultando app_users:', error.message)
      return jsonError(
        isEn ? 'Could not load profile.' : 'No fue posible consultar tu perfil.',
        500,
        'DATABASE_ERROR'
      )
    }

    return jsonOk({
      user: userRecord
        ? {
            ...userRecord,
            phone: normalizeDisplayPhone(userRecord.phone),
          }
        : null,
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'unknown'
    console.error('[MOBILE PROFILE] GET Excepción:', msg)
    return jsonError(
      isEn ? 'Error loading profile.' : 'Error al consultar el perfil.',
      500,
      'INTERNAL_ERROR'
    )
  }
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
  const isEn = (request.headers.get('Accept-Language') || '').toLowerCase().startsWith('en')
  try {
    const authResult = await getAuthUser(request)
    if (!isAuthSuccess(authResult)) {
      return jsonError(authResult.error, 401)
    }

    const parsed = await readBoundedJsonBody<{
      first_name?: unknown
      firstName?: unknown
      last_name?: unknown
      lastName?: unknown
      email?: unknown
      phone?: unknown
    }>(request, 16 * 1024)

    if (!parsed.ok) {
      return jsonError(parsed.message, parsed.status, parsed.code)
    }
    const body = parsed.body && typeof parsed.body === 'object' ? parsed.body : {}

    const hasFirstField =
      typeof body.first_name === 'string' || typeof body.firstName === 'string'
    const hasLastField =
      typeof body.last_name === 'string' || typeof body.lastName === 'string'
    const rawFirst =
      typeof body.first_name === 'string'
        ? body.first_name
        : typeof body.firstName === 'string'
        ? body.firstName
        : ''
    const rawLast =
      typeof body.last_name === 'string'
        ? body.last_name
        : typeof body.lastName === 'string'
        ? body.lastName
        : ''
    const firstName = rawFirst.trim().slice(0, 60)
    const lastName = rawLast.trim().slice(0, 60)
    const hasEmailField =
      'email' in body && (typeof body.email === 'string' || body.email === null)
    const rawEmail =
      typeof body.email === 'string'
        ? normalizeMobileEmail(body.email).slice(0, 120)
        : ''
    const hasPhoneProperty = 'phone' in body && body.phone !== undefined
    const isClearingPhone =
      hasPhoneProperty &&
      (body.phone === null ||
        (typeof body.phone === 'string' && body.phone.trim().length === 0))
    const hasPhoneField = hasPhoneProperty && !isClearingPhone
    const rawPhone10 = normalizePhone10Optional(body.phone)

    if (rawEmail.length > 0 && !isValidMobileEmail(rawEmail)) {
      return jsonError(
        isEn
          ? 'Please enter a valid email address.'
          : 'Por favor ingresa un correo electrónico válido.',
        400,
        'VALIDATION_ERROR'
      )
    }

    if (hasPhoneField && rawPhone10.length !== 10) {
      return jsonError(
        isEn
          ? 'Please enter a valid 10-digit phone number.'
          : 'Por favor ingresa un número telefónico válido de 10 dígitos.',
        400,
        'VALIDATION_ERROR'
      )
    }

    // Proteger identidad verificada: cuentas iniciadas con correo real no pueden mutar email sin OTP
    const verifiedAuthEmail = normalizeMobileEmail(authResult.email)
    const isSyntheticPhoneReviewerEmail = /^app\.reviewer\.\d{10}@tacosgavilan\.test$/.test(
      verifiedAuthEmail
    )
    const isEmailAuthenticatedAccount = Boolean(
      verifiedAuthEmail && !isSyntheticPhoneReviewerEmail
    )
    if (isEmailAuthenticatedAccount && hasEmailField && rawEmail !== verifiedAuthEmail) {
      return jsonError(
        isEn
          ? 'Your email address is tied to your verified sign-in identity and cannot be changed here.'
          : 'Tu correo electrónico está vinculado a tu inicio de sesión verificado y no puede modificarse desde aquí.',
        400,
        'EMAIL_CHANGE_REQUIRES_VERIFICATION'
      )
    }

    const nowIso = new Date().toISOString()

    const { data: existingUser, error: existingErr } = await supabaseAdmin
      .from('app_users')
      .select('id, phone, first_name, last_name, email, avatar_url, created_at')
      .eq('id', authResult.userId)
      .maybeSingle()

    if (existingErr) {
      console.error('[MOBILE PROFILE] Error leyendo app_users:', existingErr.message)
      return jsonError(
        isEn ? 'Could not update profile.' : 'No fue posible actualizar el perfil.',
        500,
        'DATABASE_ERROR'
      )
    }

    if (rawPhone10.length === 10) {
      const phoneCheck = await checkPhoneConflict(rawPhone10, authResult.userId)
      if (phoneCheck.error) {
        console.error('[MOBILE PROFILE] Error verificando conflicto de teléfono:', phoneCheck.error)
        return jsonError(
          isEn ? 'Could not verify phone number.' : 'No fue posible verificar el número telefónico.',
          500,
          'DATABASE_ERROR'
        )
      }
      if (phoneCheck.conflict) {
        return jsonError(
          isEn
            ? 'This phone number is already registered to another account.'
            : 'Este número telefónico ya está registrado en otra cuenta.',
          409,
          'PHONE_CONFLICT'
        )
      }
    }

    if (rawEmail.length > 0 && !isEmailAuthenticatedAccount) {
      const emailCheck = await checkEmailConflict(rawEmail, authResult.userId)
      if (emailCheck.error) {
        console.error('[MOBILE PROFILE] Error verificando conflicto de correo:', emailCheck.error)
        return jsonError(
          isEn ? 'Could not verify email address.' : 'No fue posible verificar el correo electrónico.',
          500,
          'DATABASE_ERROR'
        )
      }
      if (emailCheck.conflict) {
        return jsonError(
          isEn
            ? 'This email address is already linked to another account.'
            : 'Este correo electrónico ya está asociado a otra cuenta.',
          409,
          'EMAIL_CONFLICT'
        )
      }
    }

    if (existingUser) {
      const nextPhoneDb =
        rawPhone10.length === 10
          ? rawPhone10
          : isClearingPhone && isEmailAuthenticatedAccount
          ? buildUniqueEmailPhonePlaceholder(authResult.userId)
          : existingUser.phone || buildUniqueEmailPhonePlaceholder(authResult.userId)

      const nextEmail = isEmailAuthenticatedAccount
        ? verifiedAuthEmail
        : hasEmailField
        ? rawEmail || null
        : existingUser.email || null

      const { data: updatedUser, error: updateError } = await supabaseAdmin
        .from('app_users')
        .update({
          first_name: hasFirstField ? firstName : existingUser.first_name || '',
          last_name: hasLastField ? lastName : existingUser.last_name || '',
          email: nextEmail,
          phone: nextPhoneDb,
          updated_at: nowIso,
        })
        .eq('id', authResult.userId)
        .select(PROFILE_SELECT_COLUMNS)
        .single()

      if (updateError || !updatedUser) {
        const isUniqueViolation =
          updateError?.code === '23505' ||
          Boolean(updateError?.message.toLowerCase().includes('duplicate key'))
        if (!isUniqueViolation) {
          console.error('[MOBILE PROFILE] Error actualizando app_users:', updateError?.message)
        }
        return jsonError(
          isUniqueViolation
            ? isEn
              ? 'This phone or email is already associated with another account.'
              : 'El teléfono o correo electrónico ya está asociado a otra cuenta.'
            : isEn
            ? 'Could not update profile.'
            : 'No fue posible actualizar tu perfil.',
          isUniqueViolation ? 409 : 500,
          isUniqueViolation ? 'PROFILE_CONFLICT' : 'DATABASE_ERROR'
        )
      }

      return jsonOk({
        user: {
          ...updatedUser,
          phone: normalizeDisplayPhone(updatedUser.phone),
        },
      })
    }

    const fallbackPhoneDb =
      rawPhone10.length === 10
        ? rawPhone10
        : buildUniqueEmailPhonePlaceholder(authResult.userId)

    const initialEmail = isEmailAuthenticatedAccount
      ? verifiedAuthEmail
      : rawEmail.length > 0
      ? rawEmail
      : null

    const { data: insertedUser, error: insertError } = await supabaseAdmin
      .from('app_users')
      .insert({
        id: authResult.userId,
        phone: fallbackPhoneDb,
        first_name: firstName,
        last_name: lastName,
        email: initialEmail,
        avatar_url: null,
      })
      .select(PROFILE_SELECT_COLUMNS)
      .single()

    if (insertError || !insertedUser) {
      const isUniqueViolation =
        insertError?.code === '23505' ||
        Boolean(insertError?.message.toLowerCase().includes('duplicate key'))
      if (!isUniqueViolation) {
        console.error('[MOBILE PROFILE] Error insertando app_users:', insertError?.message)
      }
      return jsonError(
        isUniqueViolation
          ? isEn
            ? 'This phone or email is already associated with another account.'
            : 'El teléfono o correo electrónico ya está asociado a otra cuenta.'
          : isEn
          ? 'Could not create profile.'
          : 'No fue posible crear tu perfil.',
        isUniqueViolation ? 409 : 500,
        isUniqueViolation ? 'PROFILE_CONFLICT' : 'DATABASE_ERROR'
      )
    }

    return jsonOk({
      user: {
        ...insertedUser,
        phone: normalizeDisplayPhone(insertedUser.phone),
      },
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'unknown'
    console.error('[MOBILE PROFILE] PUT Excepción:', msg)
    return jsonError(
      isEn ? 'Error updating profile.' : 'Error al actualizar el perfil.',
      500,
      'INTERNAL_ERROR'
    )
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  return PUT(request)
}
