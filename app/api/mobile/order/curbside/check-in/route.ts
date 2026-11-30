/**
 * @module app/api/mobile/order/curbside/check-in/route
 * @description Endpoint legacy de confirmación de arribo en cajón ('Curbside') para órdenes nativas.
 * Retirado / bloqueado por defecto (`HTTP 410 GONE` / `HOLD_AND_FIRE_DISABLED`) mientras
 * `ENABLE_MOBILE_HOLD_AND_FIRE !== 'true'`.
 *
 * @businessRules
 * - Retiro seguro: Mientras `ENABLE_MOBILE_HOLD_AND_FIRE !== 'true'`, responde `410 CURBSIDE_CHECKIN_RETIRED`
 *   sin realizar ninguna mutación en `public.app_orders`.
 * - Si llegara a reactivarse con `ENABLE_MOBILE_HOLD_AND_FIRE=true`:
 *   * Exige Bearer JWT válido (`getAuthUser`), UUID válido, titularidad de la orden, modalidad `curbside`
 *     y rechaza órdenes en estado terminal (`COMPLETED` / `CANCELLED`).
 *   * Preserva arreglos en `items_json` mediante `normalizeItemsJsonRecord` (cero corrupción Array->Objeto).
 *   * Reclama atómicamente el disparo a Toast KDS vía CAS (`status = 'HOLDING' AND fired_at IS NULL`)
 *     para impedir disparos duplicados en doble toque concurrente.
 *
 * @dataFlow
 * - App Móvil POST `/api/mobile/order/curbside/check-in` -> Feature Flag Gate (`410`) -> CAS + Toast KDS (si activo).
 *
 * @notes
 * - [2026-11-30] Wave 1A: `maxDuration = 30`, gate `ENABLE_MOBILE_HOLD_AND_FIRE` (`410 GONE` por defecto),
 *   validación UUID, bloqueo de estados terminales, `normalizeItemsJsonRecord`, CAS atómico anti-doble-disparo,
 *   límite de longitudes (`stallNumber <= 30`, `vehicleDescription <= 120`) y cero fugas de `err.message`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  corsResponse,
  extractTrustedClientIp,
  getAuthUser,
  isAuthSuccess,
  jsonOk,
  jsonError,
  MOBILE_UUID_REGEX,
  normalizeItemsJsonRecord,
  readBoundedJsonBody,
} from '@/app/api/mobile/_helpers'
import { checkRateLimit } from '@/lib/storefront/rate-limit'
import { injectOrderToToast } from '@/lib/toast-orders'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

interface CurbsideCheckInBody {
  orderId: string
  stallNumber: string
  vehicleDescription?: string
}

const TERMINAL_ORDER_STATUSES = new Set(['COMPLETED', 'CANCELLED'])

export async function OPTIONS(): Promise<NextResponse> {
  return corsResponse()
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    // 1. Rate limit por IP confiable
    const ip = extractTrustedClientIp(request.headers)
    const rl = checkRateLimit(`curbside-checkin:ip:${ip}`, 15, 60_000)
    if (!rl.allowed) {
      return jsonError(
        `Demasiadas solicitudes. Espera ${rl.retryAfterSeconds}s.`,
        429,
        'RATE_LIMITED'
      )
    }

    // 2. Autenticación con Supabase Auth
    const authResult = await getAuthUser(request)
    if (!isAuthSuccess(authResult)) {
      return jsonError(authResult.error, 401)
    }

    // 3. Candado de retiro / feature flag (impide mutaciones no autorizadas sobre endpoint legacy)
    const holdAndFireEnabled = process.env.ENABLE_MOBILE_HOLD_AND_FIRE === 'true'
    if (!holdAndFireEnabled) {
      return jsonError(
        'El check-in de cajón (Curbside) nativo se encuentra retirado/deshabilitado en este entorno.',
        410,
        'CURBSIDE_CHECKIN_RETIRED'
      )
    }

    // 4. Parsear y validar body acotado
    const parsed = await readBoundedJsonBody<CurbsideCheckInBody>(request, 8 * 1024)
    if (!parsed.ok) {
      return jsonError(parsed.message, parsed.status, parsed.code)
    }
    const body = parsed.body
    if (!body || typeof body !== 'object') {
      return jsonError('JSON inválido en el cuerpo de la petición.', 400, 'VALIDATION_ERROR')
    }

    const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : ''
    const rawStall = typeof body.stallNumber === 'string' ? body.stallNumber.trim() : ''
    const rawVehicle =
      typeof body.vehicleDescription === 'string'
        ? body.vehicleDescription.trim().slice(0, 120)
        : ''

    if (!orderId || !MOBILE_UUID_REGEX.test(orderId)) {
      return jsonError('Se requiere un orderId UUID válido.', 400, 'VALIDATION_ERROR')
    }

    if (!rawStall || rawStall.length > 30) {
      return jsonError('stallNumber válido (1..30 caracteres) es requerido.', 400, 'VALIDATION_ERROR')
    }

    // 5. Consultar la orden existente
    const { data: order, error: orderErr } = await supabaseAdmin
      .from('app_orders')
      .select('id, user_id, store_id, status, payment_status, pickup_method, items_json, fired_at')
      .eq('id', orderId)
      .single()

    if (orderErr || !order) {
      return jsonError('Orden no encontrada.', 404)
    }

    if (order.user_id !== authResult.userId) {
      return jsonError('No autorizado para gestionar esta orden.', 403)
    }

    if (TERMINAL_ORDER_STATUSES.has(String(order.status || '').toUpperCase())) {
      return jsonError(
        `No se puede registrar arribo en una orden en estado ${order.status}.`,
        409,
        'ORDER_TERMINAL_STATE'
      )
    }

    if (order.pickup_method !== 'curbside') {
      return jsonError('El check-in de cajón solo aplica para órdenes con modalidad Curbside (Auto).', 400)
    }

    // 6. Preparar payload seguro sin corromper items_json tipo Array
    const now = new Date().toISOString()
    const safeStallColumn = rawStall.slice(0, 20)
    const currentItemsJson = normalizeItemsJsonRecord(order.items_json)

    const updatedCurbsideArrival = {
      arrivedAt: now,
      stallNumber: rawStall,
      vehicleDescription: rawVehicle || currentItemsJson.curbsideDetails || null,
    }

    const mergedItemsJson: Record<string, unknown> = {
      ...currentItemsJson,
      curbsideArrival: updatedCurbsideArrival,
    }

    const { error: arrivalUpdateErr } = await supabaseAdmin
      .from('app_orders')
      .update({
        curbside_stall: safeStallColumn,
        items_json: mergedItemsJson,
        updated_at: now,
      })
      .eq('id', orderId)

    if (arrivalUpdateErr) {
      console.error('[CURBSIDE CHECK-IN] Error actualizando llegada en app_orders:', arrivalUpdateErr.message)
      return jsonError('Error al registrar arribo en base de datos.', 500)
    }

    // 7. Disparo atómico a Toast KDS usando CAS (`status = 'HOLDING' AND fired_at IS NULL`)
    let triggeredFire = false
    let toastInjected = false
    let toastOrderGuid: string | null = null
    let toastError: string | null = null
    let finalStatus = String(order.status || 'HOLDING')

    if (order.status === 'HOLDING' && order.payment_status === 'PAID') {
      const { data: claimed } = await supabaseAdmin
        .from('app_orders')
        .update({ fired_at: now, updated_at: now })
        .eq('id', orderId)
        .eq('status', 'HOLDING')
        .is('fired_at', null)
        .select('id')
        .maybeSingle()

      if (claimed?.id) {
        try {
          const toastRes = await injectOrderToToast(orderId)
          if (toastRes.ok && toastRes.toastOrderGuid) {
            toastInjected = true
            toastOrderGuid = toastRes.toastOrderGuid
            triggeredFire = true
            finalStatus = 'FIRED'
          } else {
            toastError = toastRes.error || 'Toast POS no aceptó la orden'
            // Liberar claim de fired_at para permitir reintento posterior
            await supabaseAdmin
              .from('app_orders')
              .update({
                status: 'HOLDING',
                fired_at: null,
                updated_at: new Date().toISOString(),
              })
              .eq('id', orderId)
              .eq('status', 'HOLDING')
          }
        } catch (toastErr: unknown) {
          toastError = toastErr instanceof Error ? toastErr.message : 'Error al conectar con Toast'
          await supabaseAdmin
            .from('app_orders')
            .update({
              status: 'HOLDING',
              fired_at: null,
              updated_at: new Date().toISOString(),
            })
            .eq('id', orderId)
            .eq('status', 'HOLDING')
        }
      }
    }

    return jsonOk({
      ok: true,
      arrived: true,
      stallNumber: rawStall,
      vehicleDescription: rawVehicle || null,
      triggeredFire,
      status: finalStatus,
      toastInjected,
      toastOrderGuid,
      toastError,
      message: triggeredFire
        ? '¡Arribo registrado! Tu orden ha sido enviada a cocina.'
        : '¡Arribo registrado! Nuestro equipo llevará tu orden hasta tu vehículo en breve.',
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'unknown'
    console.error('[CURBSIDE CHECK-IN] Excepción crítica:', msg)
    return jsonError('Error interno al registrar el check-in.', 500)
  }
}
