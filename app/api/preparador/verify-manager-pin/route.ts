/**
 * @module app/api/preparador/verify-manager-pin/route
 * @description Endpoint seguro para:
 *   - `GET`: consultar si el usuario gerencial autenticado cuenta con PIN dedicado (`gavilan_pos_manager_pins`).
 *   - `POST` (`action: 'VERIFY_EXIT'`): validar el PIN de un Manager, Asistente, Shift Leader, Supervisor o Admin
 *     para desbloquear y salir del Modo Tableta (Pantalla Completa) en `/inventory/preparador`.
 *   - `POST` (`action: 'SET_PIN'`): registrar o actualizar el PIN personal (`scrypt` hash) de un usuario con
 *     rol gerencial autenticado (`admin`, `supervisor`, `manager`, `asistente`) desde `⚙ Gerente`.
 *
 * @businessRules
 * - Requiere sesión staff válida (`getServerUser`) y rechaza rol aislado `basecamp` (`403`).
 * - Anti fuerza bruta: 5 intentos fallidos en 5 minutos por solicitante/tienda/IP -> `HTTP 429`.
 * - Valida contra `gavilan_pos_manager_pins` (hash `scrypt`) y contra RONOS activo + verificación estricta
 *   de liderazgo (`lib/preparador-manager-pin.ts`), rechazando PINs de cocineros/cajeros con `HTTP 403`.
 * - Cero columnas generadas en mutaciones (`428C9`) y cero exposición del PIN en respuestas o logs.
 *
 * @dataFlow
 * - `ManagerExitPinModal` -> `GET/POST /api/preparador/verify-manager-pin` -> `lib/preparador-manager-pin.ts`
 *   -> `gavilan_pos_manager_pins` / `verifyRonosPin()` / `users` / `toast_employees` / `toast_jobs`.
 *
 * @notes
 * - `dynamic = 'force-dynamic'` + `maxDuration = 20` (regla `server-db-protection.md`).
 * - Reutiliza `gavilan_pos_manager_pins` y `lib/gavilan-pos/manager-pin.ts` para mantener un solo PIN
 *   gerencial unificado entre Gavilan POS y la Tableta Preparador.
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { getServerUser } from '@/lib/auth-server'
import {
  MANAGER_ROLES,
  clearAttempts,
  hashPin,
  isRateLimited,
  isValidPinFormat,
  isWeakPin,
  registerFailedAttempt,
  verifyPin,
} from '@/lib/gavilan-pos/manager-pin'
import { verifyPreparadorManagerPin } from '@/lib/preparador-manager-pin'

export const dynamic = 'force-dynamic'
export const maxDuration = 20

function getRequesterIp(req: Request): string {
  return (
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    req.headers.get('x-real-ip')?.trim() ||
    'tablet-lan'
  )
}

export async function GET(req: Request) {
  const user = await getServerUser(req)
  if (!user) {
    return NextResponse.json(
      { ok: false, error: 'Sesión expirada. Recarga e inicia sesión nuevamente.' },
      { status: 401 }
    )
  }

  const role = String(user.role || '').trim().toLowerCase()
  if (role === 'basecamp') {
    return NextResponse.json({ ok: false, error: 'Acceso denegado.' }, { status: 403 })
  }

  const canManagePin = MANAGER_ROLES.includes(role)
  const email = String(user.email || '').trim().toLowerCase()

  if (!canManagePin || !email) {
    return NextResponse.json({
      ok: true,
      canManagePin: false,
      hasDedicatedPin: false,
      approverName: user.name || email || '',
      role,
    })
  }

  try {
    const { data, error } = await supabaseAdmin
      .from('gavilan_pos_manager_pins')
      .select('id, approver_name, updated_at')
      .eq('approver_email', email)
      .eq('is_active', true)
      .maybeSingle()

    if (error) throw error

    return NextResponse.json({
      ok: true,
      canManagePin: true,
      hasDedicatedPin: Boolean(data?.id),
      approverName: data?.approver_name || user.name || email,
      updatedAt: data?.updated_at || null,
      role,
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[Preparador Manager PIN GET Error]:', msg)
    return NextResponse.json(
      { ok: false, error: 'No se pudo consultar el estado del PIN de gerente.' },
      { status: 500 }
    )
  }
}

export async function POST(req: Request) {
  const user = await getServerUser(req)
  if (!user) {
    return NextResponse.json(
      { ok: false, error: 'Sesión expirada. Recarga e inicia sesión nuevamente.' },
      { status: 401 }
    )
  }

  const userRole = String(user.role || '').trim().toLowerCase()
  if (userRole === 'basecamp') {
    return NextResponse.json({ ok: false, error: 'Acceso denegado.' }, { status: 403 })
  }

  let body: Record<string, unknown>
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ ok: false, error: 'JSON inválido.' }, { status: 400 })
  }

  const action = String(body?.action || 'VERIFY_EXIT').trim().toUpperCase()

  try {
    // 1. Registrar o actualizar PIN personal de gerente (`gavilan_pos_manager_pins`)
    if (action === 'SET_PIN') {
      if (!MANAGER_ROLES.includes(userRole)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Solo gerentes, asistentes, supervisores o administradores pueden configurar un PIN.',
          },
          { status: 403 }
        )
      }

      const pin = String(body?.pin || '').trim()
      if (!isValidPinFormat(pin)) {
        return NextResponse.json(
          { ok: false, error: 'El PIN debe tener entre 4 y 8 dígitos numéricos.' },
          { status: 400 }
        )
      }
      if (isWeakPin(pin)) {
        return NextResponse.json(
          { ok: false, error: 'PIN demasiado fácil (repetido o en secuencia). Elige otro.' },
          { status: 400 }
        )
      }

      const email = String(user.email || '').trim().toLowerCase()
      if (!email) {
        return NextResponse.json(
          { ok: false, error: 'Tu cuenta no tiene un correo registrado para asociar el PIN.' },
          { status: 400 }
        )
      }

      // Evitar colisiones con otro gerente activo para mantener auditoría inequívoca
      const { data: others, error: othersErr } = await supabaseAdmin
        .from('gavilan_pos_manager_pins')
        .select('approver_email, pin_salt, pin_hash')
        .eq('is_active', true)
        .limit(150)

      if (othersErr) throw othersErr

      const clash = (others || []).some(
        (o) =>
          String(o.approver_email || '').toLowerCase() !== email &&
          o.pin_salt &&
          o.pin_hash &&
          verifyPin(pin, o.pin_salt, o.pin_hash)
      )
      if (clash) {
        return NextResponse.json(
          { ok: false, error: 'Ese PIN ya está en uso por otro gerente. Elige otro.' },
          { status: 409 }
        )
      }

      const { salt, hash } = hashPin(pin)
      const parsedStore = Number(user.store_id)
      const storeNumber = Number.isFinite(parsedStore) && parsedStore > 0 ? parsedStore : null
      const nowIso = new Date().toISOString()

      const { error: upsertErr } = await supabaseAdmin
        .from('gavilan_pos_manager_pins')
        .upsert(
          {
            approver_email: email,
            approver_name: user.name || email,
            approver_role: userRole,
            store_number: storeNumber,
            pin_salt: salt,
            pin_hash: hash,
            is_active: true,
            failed_attempts: 0,
            locked_until: null,
            updated_at: nowIso,
          },
          { onConflict: 'approver_email' }
        )

      if (upsertErr) throw upsertErr

      return NextResponse.json({
        ok: true,
        approverName: user.name || email,
      })
    }

    // 2. Verificar PIN para desbloquear salida de Pantalla Completa en Tableta Preparador
    if (action === 'VERIFY_EXIT') {
      const requestedStore = Number(body?.storeId)
      const userStore = Number(user.store_id)
      const safeStoreId =
        Number.isFinite(requestedStore) && requestedStore > 0
          ? requestedStore
          : Number.isFinite(userStore) && userStore > 0
            ? userStore
            : 14

      const ip = getRequesterIp(req)
      const requesterEmail = String(user.email || '').trim().toLowerCase()
      const rateKey = `prep-exit:${safeStoreId}:${requesterEmail || ip}`

      if (isRateLimited(rateKey)) {
        return NextResponse.json(
          {
            ok: false,
            code: 'RATE_LIMITED',
            error: 'Demasiados intentos fallidos. Espera 5 minutos antes de volver a intentar.',
          },
          { status: 429 }
        )
      }

      const pin = String(body?.pin || '').trim()
      if (!isValidPinFormat(pin)) {
        registerFailedAttempt(rateKey)
        return NextResponse.json(
          {
            ok: false,
            code: 'INVALID_FORMAT',
            error: 'El PIN debe tener entre 4 y 8 dígitos.',
          },
          { status: 400 }
        )
      }

      const allowShiftLeader = body?.allowShiftLeader !== false
      const verification = await verifyPreparadorManagerPin({
        pin,
        storeId: safeStoreId,
        allowShiftLeader,
      })

      if (!verification.ok) {
        registerFailedAttempt(rateKey)
        const status =
          verification.code === 'NOT_MANAGER'
            ? 403
            : verification.code === 'PIN_LOCKED'
              ? 423
              : 401
        return NextResponse.json(
          {
            ok: false,
            code: verification.code || 'INVALID_PIN',
            error: verification.error || 'PIN incorrecto.',
          },
          { status }
        )
      }

      clearAttempts(rateKey)
      return NextResponse.json({
        ok: true,
        approverName: verification.approverName || 'Manager',
        approverRole: verification.approverRole || 'Manager',
        source: verification.source || 'MANAGER_PIN',
      })
    }

    return NextResponse.json({ ok: false, error: `Acción no soportada: ${action}` }, { status: 400 })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[Preparador Manager PIN POST Error]:', msg)
    return NextResponse.json(
      { ok: false, error: 'Error al validar el PIN de Manager. Intenta nuevamente.' },
      { status: 500 }
    )
  }
}
