/**
 * @module lib/delivery-armor-auth
 * @description Guardián autoritativo en servidor para endpoints de Blindaje Delivery (`/api/delivery-armor/*`).
 *              Valida la sesión del personal (`teg_token` en `Authorization: Bearer` o cookie, incluyendo
 *              ventana de gracia 24/7 acotada a `MAX_EXPIRED_GRACE_MS` y verificación de revocación)
 *              y bloquea el alcance estrictamente a la sucursal asignada al manager/asistente.
 *
 * @businessRules
 * - **Roles globales multitienda** (`admin`, `administrador`, `supervisor`, `accounting`, `contador`, `auditor`):
 *   pueden consultar y operar cualquiera de las 15 sucursales activas.
 * - **Roles de tienda** (`manager`, `gerente`, `general_manager`, `asistente`, `assistant`, `shift_leader`):
 *   quedan bloqueados estrictamente a su `store_id` asignada en `public.users`. Cualquier intento de consultar
 *   o mutar otra sucursal (vía `?storeId=` o body `storeId` / `store_id`) responde `HTTP 403`.
 * - **Roles excluidos**: `employee`, `basecamp` y `planificador` reciben `HTTP 403`.
 * - **Fail-closed**: sin sesión válida responde `HTTP 401`; usuario de tienda sin `store_id` responde `HTTP 403`.
 *
 * @dataFlow
 * - Request (`Authorization: Bearer` / cookie `teg_token`) -> `getServerUser()` -> `authorizeStoreScope()`
 *   -> `{ ok: true, effectiveStoreId, isGlobalRole, user }` o `{ ok: false, status, error, response }`.
 *
 * @notes
 * - Reutiliza `getServerUser` (caché RAM 60s de `public.users` + caché 30s de revocación de dispositivos)
 *   y `authorizeStoreScope` (caché RAM 15 min de `stores`) para cero presión adicional sobre Supabase `ci_small`.
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  authorizeStoreScope,
  getServerUser,
  type ServerUser
} from '@/lib/auth-server'
import { isGlobalDeliveryArmorRole } from '@/lib/delivery-armor-store-scope'

const BLOCKED_DELIVERY_ARMOR_ROLES = new Set(['employee', 'basecamp', 'planificador'])

export type DeliveryArmorAuthResult =
  | {
      ok: true
      user: ServerUser
      isGlobalRole: boolean
      effectiveStoreId: number
    }
  | {
      ok: false
      status: 400 | 401 | 403
      error: string
      response: NextResponse
    }

function failAuth(status: 400 | 401 | 403, error: string): DeliveryArmorAuthResult {
  return {
    ok: false,
    status,
    error,
    response: NextResponse.json({ ok: false, error }, { status })
  }
}

/**
 * Autentica la petición de una tableta/panel de Blindaje Delivery y valida que la sucursal solicitada
 * corresponda al alcance de la sesión autenticada.
 */
export async function authorizeDeliveryArmorStoreRequest(
  req: Request,
  requestedStoreId?: number | string | null
): Promise<DeliveryArmorAuthResult> {
  const serverUser = await getServerUser(req)
  if (!serverUser) {
    return failAuth(
      401,
      'No autenticado: inicia sesión con la cuenta del manager de la sucursal.'
    )
  }

  const roleLower = String(serverUser.role || '').trim().toLowerCase()
  const userType = String((serverUser as { user_type?: string | null }).user_type || '').trim().toLowerCase()
  if (userType === 'employee' || BLOCKED_DELIVERY_ARMOR_ROLES.has(roleLower)) {
    return failAuth(
      403,
      'Acceso denegado: tu rol no tiene permiso para operar Blindaje Delivery.'
    )
  }

  const parsedRequested =
    requestedStoreId !== undefined && requestedStoreId !== null && String(requestedStoreId).trim() !== ''
      ? Number(requestedStoreId)
      : NaN
  const hasValidRequested = Number.isInteger(parsedRequested) && parsedRequested > 0

  if (isGlobalDeliveryArmorRole(roleLower)) {
    if (!hasValidRequested) {
      return failAuth(400, 'Parámetro storeId inválido.')
    }
    return {
      ok: true,
      user: serverUser,
      isGlobalRole: true,
      effectiveStoreId: parsedRequested
    }
  }

  // Rol de tienda (manager / asistente / shift_leader): resolver autoritativamente desde public.users
  if (serverUser.store_id === undefined || serverUser.store_id === null) {
    const numId = Number(serverUser.id)
    if (Number.isFinite(numId) && numId > 0) {
      const { data: dbUser } = await supabaseAdmin
        .from('users')
        .select('store_id, store_scope')
        .eq('id', numId)
        .maybeSingle()
      if (dbUser) {
        serverUser.store_id = dbUser.store_id ?? serverUser.store_id
        serverUser.store_scope = dbUser.store_scope ?? serverUser.store_scope
      }
    }
  }

  const ownScope = await authorizeStoreScope(serverUser, serverUser.store_id, supabaseAdmin, {
    action: 'view'
  })

  if (!ownScope.authorized || !ownScope.resolvedStoreId) {
    return failAuth(
      (ownScope.status === 401 ? 401 : 403),
      ownScope.error || 'Tu cuenta no tiene una sucursal asignada.'
    )
  }

  if (hasValidRequested && parsedRequested !== ownScope.resolvedStoreId) {
    return failAuth(
      403,
      'Acceso denegado: la selección de sucursal está bloqueada a la sucursal de tu sesión.'
    )
  }

  return {
    ok: true,
    user: serverUser,
    isGlobalRole: false,
    effectiveStoreId: ownScope.resolvedStoreId
  }
}
