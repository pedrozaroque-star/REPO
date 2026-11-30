/**
 * @module app/api/mobile/delivery/webhook/route
 * @description Receptor seguro de webhooks de DoorDash Drive para actualización en tiempo real de entregas a domicilio.
 * Actualiza el estado logístico del repartidor (Dasher), la comanda y el tracker del comensal en app_orders.
 *
 * @businessRules
 * - Seguridad y Protección Criptográfica: Valida la firma HMAC-SHA256 (header 'x-doordash-signature')
 *   contra DOORDASH_WEBHOOK_SECRET con `crypto.timingSafeEqual`. Si no está configurado, responde HTTP 503.
 * - Transiciones Monotónicas de Estado: Un evento tardío o reenviado (ej. `DASHER_PICKED_UP`) JAMÁS
 *   puede regresar una orden `COMPLETED` o `CANCELLED` a `READY`.
 * - Integridad de `items_json`: Usa `normalizeItemsJsonRecord` para jamás corromper `items_json` tipo Array.
 * - Validación UUID estricta en `external_delivery_id`.
 *
 * @dataFlow
 * - DoorDash Drive Webhook -> POST /api/mobile/delivery/webhook -> HMAC -> app_orders + app_order_outbox.
 *
 * @notes
 * - [2026-11-30] Wave 1A: `maxDuration = 30`, validación UUID de `external_delivery_id`, guardia monotónica de estado,
 *   `normalizeItemsJsonRecord` anti-corrupción Array->Objeto y cero fugas de `err.message` en HTTP 500.
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import crypto from 'crypto'
import { MOBILE_UUID_REGEX, normalizeItemsJsonRecord } from '@/app/api/mobile/_helpers'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

interface DoorDashWebhookPayload {
  event_type: string
  external_delivery_id: string
  delivery_id?: string
  delivery_status?: string
  dasher_name?: string
  dasher_phone_number?: string
  estimated_pickup_time?: string
  estimated_delivery_time?: string
  actual_pickup_time?: string
  actual_delivery_time?: string
  dropoff_photo_url?: string
}

const ORDER_STATUS_RANK: Readonly<Record<string, number>> = {
  HOLDING: 0,
  FIRED: 1,
  PREPARING: 2,
  READY: 3,
  COMPLETED: 4,
  CANCELLED: 5,
}

function shouldTransitionOrderStatus(currentStatus: string, nextStatus: string): boolean {
  const curUpper = String(currentStatus || '').toUpperCase()
  const nextUpper = String(nextStatus || '').toUpperCase()
  if (curUpper === 'COMPLETED' || curUpper === 'CANCELLED') {
    return false
  }
  const curRank = ORDER_STATUS_RANK[curUpper] ?? -1
  const nextRank = ORDER_STATUS_RANK[nextUpper] ?? -1
  return nextRank > curRank
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    // 1. Verificar si la integración de DoorDash Drive está autorizada y configurada
    const webhookSecret = process.env.DOORDASH_WEBHOOK_SECRET
    if (!webhookSecret) {
      console.warn('⚠️ [DoorDash Webhook] Inactivo: DOORDASH_WEBHOOK_SECRET no está configurado en el entorno.')
      return NextResponse.json(
        {
          ok: false,
          error: 'DoorDash Drive webhook integration is inactive. Delivery service is externally blocked pending contractual credentials.',
          status: 'BLOCKED_EXTERNALLY',
        },
        { status: 503 }
      )
    }

    // 2. Leer raw body para validación de firma
    const rawBody = await request.text()
    const signature = request.headers.get('x-doordash-signature') || request.headers.get('x-drive-signature')

    if (!signature) {
      return NextResponse.json(
        { ok: false, error: 'Firma de webhook requerida (x-doordash-signature faltante).' },
        { status: 401 }
      )
    }

    // 3. Validación de firma criptográfica HMAC-SHA256
    const normalizedSignature = signature.trim().replace(/^sha256=/i, '').toLowerCase()
    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex')

    const signatureBuffer = Buffer.from(normalizedSignature)
    const expectedBuffer = Buffer.from(expectedSignature)

    if (
      signatureBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)
    ) {
      console.warn('❌ [DoorDash Webhook] Firma HMAC inválida recibida.')
      return NextResponse.json({ ok: false, error: 'Firma de webhook inválida.' }, { status: 401 })
    }

    // 4. Parsear payload validado
    let payload: DoorDashWebhookPayload
    try {
      payload = JSON.parse(rawBody) as DoorDashWebhookPayload
    } catch {
      return NextResponse.json({ ok: false, error: 'JSON inválido en cuerpo de la petición.' }, { status: 400 })
    }

    const {
      event_type,
      external_delivery_id,
      delivery_id,
      delivery_status,
      dasher_name,
      dasher_phone_number,
      estimated_delivery_time,
      dropoff_photo_url,
    } = payload

    const cleanOrderId = typeof external_delivery_id === 'string' ? external_delivery_id.trim() : ''
    if (!cleanOrderId || !MOBILE_UUID_REGEX.test(cleanOrderId)) {
      return NextResponse.json(
        { ok: false, error: 'external_delivery_id UUID válido es requerido.' },
        { status: 400 }
      )
    }

    console.log(`🚚 [DoorDash Webhook] Evento verificado '${event_type}' recibido para orden ${cleanOrderId}`)

    // 5. Consultar orden existente
    const { data: order, error: orderErr } = await supabaseAdmin
      .from('app_orders')
      .select('id, status, items_json')
      .eq('id', cleanOrderId)
      .maybeSingle()

    if (orderErr) {
      console.error('[DoorDash Webhook] Error consultando app_orders:', orderErr.message)
      return NextResponse.json({ ok: false, error: 'Error consultando base de datos.' }, { status: 500 })
    }

    if (!order) {
      console.warn(`[DoorDash Webhook] Orden ${cleanOrderId} no encontrada en DB`)
      return NextResponse.json({ ok: false, error: 'Orden no encontrada.' }, { status: 404 })
    }

    // 6. Normalizar items_json sin corromper arreglos y mapear estado logístico monotónico
    const currentItemsJson = normalizeItemsJsonRecord(order.items_json)
    const prevLogistics =
      typeof currentItemsJson.deliveryLogistics === 'object' && currentItemsJson.deliveryLogistics !== null
        ? (currentItemsJson.deliveryLogistics as Record<string, unknown>)
        : {}

    const mapEventToDeliveryStatus = (): string => {
      switch (event_type) {
        case 'DASHER_CONFIRMED':
        case 'DASHER_EN_ROUTE_TO_PICKUP':
          return 'DRIVER_ASSIGNED'
        case 'DASHER_PICKED_UP':
          return 'OUT_FOR_DELIVERY'
        case 'DELIVERY_COMPLETED':
          return 'DELIVERED'
        case 'DELIVERY_CANCELLED':
          return 'CANCELLED'
        default:
          return String(delivery_status || prevLogistics.deliveryStatus || event_type || 'UNKNOWN')
      }
    }

    const normalizedDeliveryStatus = mapEventToDeliveryStatus()
    const isOrderTerminal =
      String(order.status || '').toUpperCase() === 'COMPLETED' ||
      String(order.status || '').toUpperCase() === 'CANCELLED'

    const updatedLogistics = {
      ...prevLogistics,
      doordashDeliveryId: delivery_id || prevLogistics.doordashDeliveryId,
      lastEvent: event_type,
      deliveryStatus: isOrderTerminal ? prevLogistics.deliveryStatus || normalizedDeliveryStatus : normalizedDeliveryStatus,
      rawDeliveryStatus: delivery_status || prevLogistics.rawDeliveryStatus || null,
      dasherName: dasher_name || prevLogistics.dasherName,
      dasherPhone: dasher_phone_number || prevLogistics.dasherPhone,
      estimatedDeliveryTime: estimated_delivery_time || prevLogistics.estimatedDeliveryTime,
      dropoffPhotoUrl: dropoff_photo_url || prevLogistics.dropoffPhotoUrl,
      updatedAt: new Date().toISOString(),
    }

    const updatePayload: Record<string, unknown> = {
      items_json: {
        ...currentItemsJson,
        deliveryLogistics: updatedLogistics,
      },
      updated_at: new Date().toISOString(),
    }

    // Transición estrictamente monotónica (nunca regresar COMPLETED/CANCELLED -> READY)
    let proposedNextStatus: string | null = null
    if (event_type === 'DASHER_PICKED_UP') {
      proposedNextStatus = 'READY'
    } else if (event_type === 'DELIVERY_COMPLETED') {
      proposedNextStatus = 'COMPLETED'
    } else if (event_type === 'DELIVERY_CANCELLED') {
      proposedNextStatus = 'CANCELLED'
    }

    if (proposedNextStatus && shouldTransitionOrderStatus(order.status, proposedNextStatus)) {
      updatePayload.status = proposedNextStatus
    }

    const { error: updateErr } = await supabaseAdmin
      .from('app_orders')
      .update(updatePayload)
      .eq('id', cleanOrderId)

    if (updateErr) {
      console.error('[DoorDash Webhook] Error actualizando app_orders:', updateErr.message)
      return NextResponse.json({ ok: false, error: 'Error actualizando base de datos.' }, { status: 500 })
    }

    // 7. Sincronizar app_order_outbox si existe tarea de entrega
    const { error: outboxErr } = await supabaseAdmin
      .from('app_order_outbox')
      .update({
        status:
          event_type === 'DELIVERY_COMPLETED'
            ? 'SUCCEEDED'
            : event_type === 'DELIVERY_CANCELLED'
            ? 'FAILED'
            : 'PROCESSING',
        external_reference: delivery_id,
        response_payload: payload,
        updated_at: new Date().toISOString(),
      })
      .eq('order_id', cleanOrderId)
      .eq('integration', 'doordash_drive')

    if (outboxErr) {
      console.error('[DoorDash Webhook] Error actualizando app_order_outbox:', outboxErr.message)
    }

    return NextResponse.json({
      ok: true,
      received: true,
      eventType: event_type,
      deliveryStatus: updatedLogistics.deliveryStatus,
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'unknown'
    console.error('[DoorDash Webhook] Excepción:', msg)
    return NextResponse.json({ ok: false, error: 'Error interno procesando webhook.' }, { status: 500 })
  }
}
