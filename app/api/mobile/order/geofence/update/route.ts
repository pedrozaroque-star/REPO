/**
 * @module app/api/mobile/order/geofence/update/route
 * @description Endpoint legacy de actualización de telemetría GPS y disparo de cocción (Geofencing Just-in-Time)
 * para órdenes de retiro en sucursal (Pickup) de Tacos Gavilan. Permanece deshabilitado por feature flag
 * (`ENABLE_MOBILE_HOLD_AND_FIRE !== 'true'`).
 *
 * @businessRules
 * - Deshabilitado por defecto (`409 HOLD_AND_FIRE_DISABLED`) hasta confirmación contractual de Toast.
 * - Cuando está activo: exige Bearer JWT, UUID válido, titularidad de orden, `payment_status === 'PAID'`
 *   y rechaza órdenes en estado terminal (`COMPLETED` / `CANCELLED`).
 * - Reclama atómicamente el disparo a Toast KDS mediante CAS (`status = 'HOLDING' AND fired_at IS NULL`)
 *   y preserva `items_json` tipo Array mediante `normalizeItemsJsonRecord`.
 *
 * @dataFlow
 * - App Móvil POST /api/mobile/order/geofence/update (Bearer JWT) -> Feature flag gate -> Haversine -> CAS + `injectOrderToToast`.
 *
 * @notes
 * - [2026-11-30] Wave 1A: `maxDuration = 30`, validación UUID, rechazo de estados terminales, `normalizeItemsJsonRecord`,
 *   CAS atómico anti-doble-disparo y cero fugas de `err.message` en HTTP 500.
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  corsResponse,
  getAuthUser,
  isAuthSuccess,
  jsonOk,
  jsonError,
  MOBILE_UUID_REGEX,
  normalizeItemsJsonRecord,
  readBoundedJsonBody,
} from '@/app/api/mobile/_helpers'
import { injectOrderToToast } from '@/lib/toast-orders'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const EARTH_RADIUS_MILES = 3959
const AVG_DRIVING_SPEED_MPH = 25
const FIRE_ETA_THRESHOLD_MINUTES = 4
const TERMINAL_ORDER_STATUSES = new Set(['COMPLETED', 'CANCELLED'])

function toRadians(degrees: number): number {
  return degrees * (Math.PI / 180)
}

function haversineDistance(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const dLat = toRadians(lat2 - lat1)
  const dLng = toRadians(lng2 - lng1)
  const lat1Rad = toRadians(lat1)
  const lat2Rad = toRadians(lat2)

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1Rad) * Math.cos(lat2Rad) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2)

  const c = 2 * Math.asin(Math.sqrt(a))
  return EARTH_RADIUS_MILES * c
}

interface GeofenceUpdateBody {
  orderId: string
  latitude: number
  longitude: number
  deviceEtaMinutes?: number
}

export async function OPTIONS(): Promise<NextResponse> {
  return corsResponse()
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    // 1. Autenticación con Supabase Auth
    const authResult = await getAuthUser(request)
    if (!isAuthSuccess(authResult)) {
      return jsonError(authResult.error, 401)
    }

    // 2. Verificar feature flag de Hold-and-Fire ANTES de consultar DB
    const holdAndFireEnabled = process.env.ENABLE_MOBILE_HOLD_AND_FIRE === 'true'
    if (!holdAndFireEnabled) {
      return jsonError(
        'El disparo por geocerca (Hold-and-Fire) está deshabilitado hasta confirmar con Toast si se usará programación nativa o inyección diferida.',
        409,
        'HOLD_AND_FIRE_DISABLED'
      )
    }

    // 3. Parsear y validar body
    const parsed = await readBoundedJsonBody<GeofenceUpdateBody>(request, 8 * 1024)
    if (!parsed.ok) {
      return jsonError(parsed.message, parsed.status, parsed.code)
    }
    const body = parsed.body
    if (!body || typeof body !== 'object') {
      return jsonError('JSON inválido en el cuerpo de la petición.', 400, 'VALIDATION_ERROR')
    }

    const { orderId, latitude, longitude } = body

    if (!orderId || typeof orderId !== 'string' || !MOBILE_UUID_REGEX.test(orderId.trim())) {
      return jsonError('orderId UUID válido es requerido.', 400, 'VALIDATION_ERROR')
    }
    const cleanOrderId = orderId.trim()

    if (
      typeof latitude !== 'number' ||
      typeof longitude !== 'number' ||
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180
    ) {
      return jsonError('latitude y longitude válidos son requeridos.', 400, 'VALIDATION_ERROR')
    }

    // 4. Obtener la orden de la base de datos
    const { data: order, error: orderError } = await supabaseAdmin
      .from('app_orders')
      .select('id, store_id, status, payment_status, user_id, pickup_method, curbside_stall, items_json, fired_at')
      .eq('id', cleanOrderId)
      .single()

    if (orderError || !order) {
      return jsonError('Orden no encontrada.', 404)
    }

    if (order.user_id !== authResult.userId) {
      return jsonError('No autorizado para actualizar esta orden.', 403)
    }

    if (TERMINAL_ORDER_STATUSES.has(String(order.status || '').toUpperCase())) {
      return jsonError(
        `No se puede actualizar ubicación de una orden en estado ${order.status}.`,
        409,
        'ORDER_TERMINAL_STATE'
      )
    }

    if (order.payment_status !== 'PAID') {
      return jsonError(
        'No se puede disparar a cocina una orden cuyo pago no está confirmado (PAID).',
        409,
        'ORDER_NOT_PAID'
      )
    }

    // 5. Obtener coordenadas de la sucursal
    const { data: store, error: storeError } = await supabaseAdmin
      .from('stores')
      .select('id, name, latitude, longitude')
      .eq('id', order.store_id)
      .single()

    if (storeError || !store) {
      return jsonError('Tienda asociada a la orden no encontrada.', 404)
    }

    if (store.latitude == null || store.longitude == null) {
      return jsonError('La tienda no tiene coordenadas configuradas para geofencing.', 500)
    }

    // 6. Calcular Distancia y ETA autoritativamente en servidor
    const distanceMiles = haversineDistance(
      latitude,
      longitude,
      Number(store.latitude),
      Number(store.longitude)
    )
    const distanceRounded = Number(distanceMiles.toFixed(2))
    const calculatedEtaMinutes = (distanceMiles / AVG_DRIVING_SPEED_MPH) * 60
    const finalEtaExact = Number(calculatedEtaMinutes.toFixed(1))
    const finalEtaInteger = Math.max(0, Math.round(calculatedEtaMinutes))

    // 7. Guardar telemetría GPS primero
    const now = new Date().toISOString()
    const { error: geoUpdateErr } = await supabaseAdmin
      .from('app_orders')
      .update({
        user_latitude: latitude,
        user_longitude: longitude,
        eta_minutes: finalEtaInteger,
        updated_at: now,
      })
      .eq('id', cleanOrderId)

    if (geoUpdateErr) {
      console.error('[GEOFENCE UPDATE] Error actualizando ubicación en DB:', geoUpdateErr.message)
      return jsonError('Error al actualizar la ubicación de la orden.', 500)
    }

    // 8. Evaluar disparo atómico a cocina (CAS sobre status='HOLDING' AND fired_at IS NULL)
    let firedAt: string | null = null
    let toastInjected = false
    let toastOrderGuid: string | null = null
    let toastError: string | null = null
    let currentStatus = String(order.status || 'HOLDING')

    if (finalEtaExact <= FIRE_ETA_THRESHOLD_MINUTES && order.status === 'HOLDING') {
      const { data: claimed } = await supabaseAdmin
        .from('app_orders')
        .update({ fired_at: now, updated_at: now })
        .eq('id', cleanOrderId)
        .eq('status', 'HOLDING')
        .is('fired_at', null)
        .select('id')
        .maybeSingle()

      if (claimed?.id) {
        try {
          const toastResult = await injectOrderToToast(cleanOrderId)
          if (toastResult.ok && toastResult.toastOrderGuid) {
            toastInjected = true
            toastOrderGuid = toastResult.toastOrderGuid
            firedAt = now
            currentStatus = 'FIRED'
          } else {
            toastError = toastResult.error || 'Toast POS no aceptó el pedido'
            const safeItems = normalizeItemsJsonRecord(order.items_json)
            await supabaseAdmin
              .from('app_orders')
              .update({
                status: 'HOLDING',
                fired_at: null,
                items_json: {
                  ...safeItems,
                  toastInjectionError: toastError,
                  lastGeofenceAttemptAt: now,
                },
                updated_at: new Date().toISOString(),
              })
              .eq('id', cleanOrderId)
              .eq('status', 'HOLDING')
          }
        } catch (err: unknown) {
          toastError = err instanceof Error ? err.message : 'Error al conectar con Toast'
          await supabaseAdmin
            .from('app_orders')
            .update({
              status: 'HOLDING',
              fired_at: null,
              updated_at: new Date().toISOString(),
            })
            .eq('id', cleanOrderId)
            .eq('status', 'HOLDING')
        }
      }
    }

    return jsonOk({
      status: currentStatus,
      eta: finalEtaExact,
      etaMinutes: finalEtaInteger,
      distance: distanceRounded,
      firedAt,
      toastInjected,
      toastOrderGuid,
      toastError,
    })
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'unknown'
    console.error('[GEOFENCE UPDATE] Excepción crítica:', message)
    return jsonError('Error interno al procesar la ubicación de la orden.', 500)
  }
}
