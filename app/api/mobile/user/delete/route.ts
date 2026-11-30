/**
 * @module app/api/mobile/user/delete/route
 * @description Endpoint de eliminación permanente de cuenta y datos personales de comensales móviles.
 * Cumple estrictamente con el mandato de Apple App Store Guideline 5.1.1(v) y Google Play Policy,
 * protegiendo simultáneamente las identidades de personal interno TEG compartidas en `auth.users`.
 *
 * @businessRules
 * - Eliminación Definitiva de Datos del Comensal:
 *   * Anonimiza pedidos históricos (`app_orders`) desvinculando `user_id` y limpiando PII tanto en
 *     estructuras Objeto como Arreglo (`Array.isArray(items_json)`), preservando integridad contable.
 *   * Anonimiza cotizaciones históricas (`app_quotes`) y purga retos OTP exactos (`.eq('email', userEmail)`, CERO `.ilike`).
 *   * Elimina el perfil del comensal en `app_users` (propagando `ON DELETE CASCADE` a `app_devices`, `app_carts`,
 *     `app_favorite_orders`, `app_rewards_balances` y `app_rewards_transactions`).
 * - Protección de Cuentas Internas TEG (`public.users.auth_id` y FKs `NO ACTION`):
 *   * Verifica si `userId` está vinculado a personal interno en `public.users` o referenciado por tablas administrativas
 *     (`weekly_operations_reports`, `system_feedback`, `customer_feedback`).
 *   * Si es personal interno, purga únicamente los datos de la App de Clientes (`app_*`) y retorna
 *     `200 { ok: true, deleted: true, preservedStaffAuth: true }` SIN eliminar `auth.users` ni `bc_oauth_tokens`.
 *   * Para comensales puros, elimina definitivamente la cuenta en `auth.users` (`supabaseAdmin.auth.admin.deleteUser`).
 *
 * @dataFlow
 * - App Móvil `DELETE /api/mobile/user/delete` (Bearer JWT) -> Verificación vínculo staff -> Purga PII `app_orders`/`app_quotes`/`app_mobile_otp_challenges` -> Elimina `app_users` (y `auth.users` si no es staff).
 *
 * @notes
 * - [2026-11-30] Wave 1A: `maxDuration = 30`, eliminación de `.ilike`, limpieza PII en `items_json` tipo Array,
 *   protección contra destrucción de cuentas internas TEG (`preservedStaffAuth`) y cero fugas de `err.message` en HTTP 500.
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  corsResponse,
  getAuthUser,
  isAuthSuccess,
  jsonOk,
  jsonError,
} from '@/app/api/mobile/_helpers'
import { normalizeMobileEmail } from '@/lib/mobile-auth-email'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const PII_OBJECT_KEYS = [
  'deliveryAddress',
  'deliveryLogistics',
  'curbsideArrival',
  'curbsideDetails',
  'geofenceTelemetrics',
  'customerPhone',
  'customerEmail',
  'customerName',
  'recipientName',
] as const

function scrubOrderItemEntry(entry: unknown): unknown {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return entry
  }
  const copy = { ...(entry as Record<string, unknown>) }
  for (const key of PII_OBJECT_KEYS) {
    delete copy[key]
  }
  return copy
}

export function scrubOrderItemsJsonPii(rawItemsJson: unknown): unknown {
  if (Array.isArray(rawItemsJson)) {
    return rawItemsJson.map(scrubOrderItemEntry)
  }
  if (typeof rawItemsJson === 'object' && rawItemsJson !== null) {
    const copy = { ...(rawItemsJson as Record<string, unknown>) }
    for (const key of PII_OBJECT_KEYS) {
      delete copy[key]
    }
    if (Array.isArray(copy.items)) {
      copy.items = copy.items.map(scrubOrderItemEntry)
    }
    return copy
  }
  return rawItemsJson
}

async function shouldPreserveAuthUserForInternalStaff(userId: string): Promise<boolean> {
  // 1. Verificar vínculo con personal interno en public.users.auth_id
  const { data: staffUser, error: staffErr } = await supabaseAdmin
    .from('users')
    .select('id')
    .eq('auth_id', userId)
    .limit(1)
    .maybeSingle()

  if (staffErr) {
    console.warn('[ACCOUNT DELETION] Error consultando public.users.auth_id (fail-safe preserve):', staffErr.message)
    return true
  }
  if (staffUser?.id) {
    return true
  }

  // 2. Verificar referencias FK NO ACTION contra auth.users en tablas administrativas
  const [reportsRes, sysFbRes, custFbRes] = await Promise.all([
    supabaseAdmin
      .from('weekly_operations_reports')
      .select('id')
      .eq('created_by', userId)
      .limit(1)
      .maybeSingle(),
    supabaseAdmin
      .from('system_feedback')
      .select('id')
      .eq('user_id', userId)
      .limit(1)
      .maybeSingle(),
    supabaseAdmin
      .from('customer_feedback')
      .select('id')
      .eq('admin_reviewer_id', userId)
      .limit(1)
      .maybeSingle(),
  ])

  if (
    reportsRes.error ||
    sysFbRes.error ||
    custFbRes.error ||
    reportsRes.data?.id ||
    sysFbRes.data?.id ||
    custFbRes.data?.id
  ) {
    return true
  }

  return false
}

export async function OPTIONS(): Promise<NextResponse> {
  return corsResponse()
}

export async function DELETE(request: NextRequest): Promise<NextResponse> {
  const isEn = (request.headers.get('Accept-Language') || '').toLowerCase().startsWith('en')
  try {
    // 1. Autenticación con Supabase Auth
    const authResult = await getAuthUser(request)
    if (!isAuthSuccess(authResult)) {
      return jsonError(authResult.error, 401)
    }

    const userId = authResult.userId

    console.log(`🗑️ [ACCOUNT DELETION] Iniciando purga de datos para comensal ${userId}`)

    // 1b. Determinar ANTES de cualquier mutación si auth.users pertenece a personal interno TEG
    const preserveStaffAuth = await shouldPreserveAuthUserForInternalStaff(userId)

    const { data: userProfile } = await supabaseAdmin
      .from('app_users')
      .select('email')
      .eq('id', userId)
      .maybeSingle()

    // 2. Anonimizar y desvincular pedidos históricos (soporta items_json Objeto y Arreglo)
    const { data: userOrders, error: ordersFetchErr } = await supabaseAdmin
      .from('app_orders')
      .select('id, items_json')
      .eq('user_id', userId)
      .limit(500)

    if (ordersFetchErr) {
      console.error('[ACCOUNT DELETION] Error consultando pedidos del usuario:', ordersFetchErr.message)
      return jsonError(
        isEn
          ? 'Could not anonymize order history.'
          : 'No fue posible anonimizar el historial de pedidos.',
        500
      )
    }

    if (userOrders && userOrders.length > 0) {
      const nowIso = new Date().toISOString()
      for (const ord of userOrders) {
        const sanitizedItemsJson = scrubOrderItemsJsonPii(ord.items_json)

        const { error: ordUpdateErr } = await supabaseAdmin
          .from('app_orders')
          .update({
            user_id: null,
            user_latitude: null,
            user_longitude: null,
            curbside_stall: null,
            items_json: sanitizedItemsJson,
            updated_at: nowIso,
          })
          .eq('id', ord.id)

        if (ordUpdateErr) {
          console.error('[ACCOUNT DELETION] Error anonimizando orden:', ord.id, ordUpdateErr.message)
          return jsonError(
            isEn
              ? 'Could not complete order anonymization.'
              : 'No fue posible completar la anonimización de pedidos.',
            500
          )
        }
      }
    }

    // 3. Anonimizar y desvincular cotizaciones históricas
    const { error: quotesErr } = await supabaseAdmin
      .from('app_quotes')
      .update({
        user_id: null,
        delivery_address: null,
      })
      .eq('user_id', userId)

    if (quotesErr) {
      console.error('[ACCOUNT DELETION] Error anonimizando cotizaciones:', quotesErr.message)
      return jsonError(
        isEn
          ? 'Could not anonymize historical quotes.'
          : 'No fue posible anonimizar cotizaciones históricas.',
        500
      )
    }

    // 4. Purgar retos OTP exactos por correo (CERO .ilike para no borrar retos de terceros)
    const userEmail = normalizeMobileEmail(userProfile?.email || authResult.email)
    if (userEmail) {
      const { error: otpDelErr } = await supabaseAdmin
        .from('app_mobile_otp_challenges')
        .delete()
        .eq('email', userEmail)
      if (otpDelErr) {
        console.warn('[ACCOUNT DELETION] Advertencia purgando retos OTP:', otpDelErr.message)
      }
    }

    // 5. Si la cuenta pertenece a personal interno TEG, eliminar únicamente el perfil de la App de Clientes
    //    (`app_users` propaga ON DELETE CASCADE a `app_devices`, `app_carts`, `app_favorite_orders`,
    //    `app_rewards_balances` y `app_rewards_transactions`) sin destruir `auth.users` ni `bc_oauth_tokens`.
    if (preserveStaffAuth) {
      const { error: appUserDelErr } = await supabaseAdmin
        .from('app_users')
        .delete()
        .eq('id', userId)

      if (appUserDelErr) {
        console.error('[ACCOUNT DELETION] Error eliminando app_users para cuenta staff:', appUserDelErr.message)
        return jsonError(
          isEn
            ? 'Could not delete customer app profile.'
            : 'No fue posible eliminar tu perfil de la app de clientes.',
          500
        )
      }

      console.log(`✅ [ACCOUNT DELETION] Datos de App Clientes purgados para cuenta interna ${userId} (preservedStaffAuth=true)`)

      return jsonOk({
        ok: true,
        deleted: true,
        preservedStaffAuth: true,
        message: isEn
          ? 'Your Tacos Gavilan Customer App profile and personal data have been permanently deleted.'
          : 'Tu perfil de Tacos Gavilan App y todos tus datos de comensal han sido eliminados permanentemente.',
      })
    }

    // 6. Comensal puro: eliminar definitivamente en Supabase Auth (propaga ON DELETE CASCADE a app_users y tablas hijas)
    const { error: authDeleteErr } = await supabaseAdmin.auth.admin.deleteUser(userId)

    if (authDeleteErr) {
      console.error('[ACCOUNT DELETION] Error eliminando usuario de Supabase Auth:', authDeleteErr.message)
      return jsonError(
        isEn
          ? 'Could not delete authentication credentials.'
          : 'No fue posible eliminar las credenciales de autenticación.',
        500
      )
    }

    // Limpieza defensiva en app_users
    await supabaseAdmin.from('app_users').delete().eq('id', userId)

    console.log(`✅ [ACCOUNT DELETION] Comensal ${userId} eliminado permanentemente (Apple Guideline 5.1.1(v) Compliant)`)

    return jsonOk({
      ok: true,
      deleted: true,
      preservedStaffAuth: false,
      message: isEn
        ? 'Your account and all personal data have been permanently deleted from Tacos Gavilan.'
        : 'Tu cuenta y todos tus datos personales han sido eliminados permanentemente del sistema de Tacos Gavilan.',
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'unknown'
    console.error('[ACCOUNT DELETION] Excepción crítica:', msg)
    return jsonError(
      isEn
        ? 'Internal error while deleting account. Please try again.'
        : 'Error interno al eliminar la cuenta. Intenta de nuevo.',
      500
    )
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  return DELETE(request)
}
