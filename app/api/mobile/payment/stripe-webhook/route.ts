/**
 * @module app/api/mobile/payment/stripe-webhook/route
 * @description Webhook autoritativo de recepción de eventos de cobro de Stripe para Tacos Gavilan Mobile.
 * Valida firmas criptográficas HMAC-SHA256 y reconcilia idempotentemente los pagos contra app_orders y app_payment_events.
 *
 * @businessRules
 * - Integridad Financiera y Cero Falso Éxito: Solo se marca una orden como 'PAID' tras verificar la firma HMAC
 *   oficial de Stripe, timestamp numérico válido (`<= 300s`) y coincidencia exacta de `amountCents` y divisa
 *   contra `app_quotes` O contra `app_orders.total_amount` cuando `metadata.quote_id` no esté presente.
 * - Bloqueo Externo Honesto: Si `STRIPE_WEBHOOK_SECRET` no está configurado, responde HTTP 503 `BLOCKED_EXTERNALLY`.
 * - Idempotencia Estricta: Cada `event_id` de Stripe se registra en `public.app_payment_events`.
 *
 * @dataFlow
 * - Stripe Servers POST /api/mobile/payment/stripe-webhook -> HMAC Verification -> app_payment_events + app_orders (PAID) -> Toast KDS outbox.
 *
 * @notes
 * - [2026-11-30] Wave 1A: `maxDuration = 30`, rechazo estricto de timestamps `NaN`/no numéricos en `verifyStripeSignature`,
 *   verificación obligatoria de `amountCents` contra `app_orders.total_amount` cuando falta `quote_id`, guardia de
 *   `paymentIntentId` vacío en `charge.refunded`, verificación de errores DB y cero fugas de `err.message` en HTTP 500.
 */

import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { supabaseAdmin } from '@/lib/supabase'
import { MOBILE_UUID_REGEX } from '@/app/api/mobile/_helpers'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const TIMESTAMP_TOLERANCE_SECONDS = 300
const SAFE_STRIPE_ID_REGEX = /^[a-zA-Z0-9_-]{3,128}$/

interface StripeEvent {
  id: string
  type: string
  created: number
  data: {
    object: Record<string, any>
  }
}

/**
 * Valida la firma del webhook de Stripe (v1) usando HMAC-SHA256 con protección contra ataques de tiempo.
 */
export function verifyStripeSignature(
  rawBody: string,
  sigHeader: string,
  secret: string
): { valid: boolean; error?: string } {
  try {
    const parts = sigHeader.split(',')
    let timestamp: string | undefined
    const signatures: string[] = []

    for (const part of parts) {
      const [key, val] = part.trim().split('=')
      if (key === 't') timestamp = val
      if (key === 'v1' && val) signatures.push(val)
    }

    if (!timestamp || signatures.length === 0) {
      return { valid: false, error: 'Cabecera stripe-signature malformada' }
    }

    // Validar estrictamente que timestamp sea entero positivo (rechazar NaN / no numérico)
    if (!/^\d{9,13}$/.test(timestamp)) {
      return { valid: false, error: 'Timestamp numérico inválido en stripe-signature' }
    }
    const eventTime = Number(timestamp)
    const currentTime = Math.floor(Date.now() / 1000)
    if (!Number.isFinite(eventTime) || Math.abs(currentTime - eventTime) > TIMESTAMP_TOLERANCE_SECONDS) {
      return { valid: false, error: `Timestamp fuera de tolerancia (${currentTime - eventTime}s)` }
    }

    const signedPayload = `${timestamp}.${rawBody}`
    const expectedSignature = crypto
      .createHmac('sha256', secret)
      .update(signedPayload, 'utf8')
      .digest('hex')

    const expectedBuffer = Buffer.from(expectedSignature, 'utf8')

    const match = signatures.some((sig) => {
      const sigBuffer = Buffer.from(sig, 'utf8')
      return sigBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(sigBuffer, expectedBuffer)
    })

    if (!match) {
      return { valid: false, error: 'Firma HMAC-SHA256 no coincide' }
    }

    return { valid: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Error inesperado verificando firma'
    return { valid: false, error: msg }
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET

  // 1. Guardia de disponibilidad externa honesta
  if (!webhookSecret) {
    console.warn('⚠️ [STRIPE WEBHOOK] Inactivo: STRIPE_WEBHOOK_SECRET no está configurado.')
    return NextResponse.json(
      {
        ok: false,
        error: 'El webhook de Stripe está deshabilitado en este entorno (STRIPE_WEBHOOK_SECRET ausente).',
        code: 'BLOCKED_EXTERNALLY',
      },
      { status: 503 }
    )
  }

  // 2. Extraer firma y cuerpo crudo
  const sigHeader = request.headers.get('stripe-signature')
  if (!sigHeader) {
    return NextResponse.json(
      { ok: false, error: 'Cabecera stripe-signature faltante.' },
      { status: 400 }
    )
  }

  const rawBody = await request.text()
  const verification = verifyStripeSignature(rawBody, sigHeader, webhookSecret)

  if (!verification.valid) {
    console.warn('❌ [STRIPE WEBHOOK] Firma rechazada:', verification.error)
    return NextResponse.json(
      { ok: false, error: 'Firma de webhook inválida.' },
      { status: 401 }
    )
  }

  // 3. Parsear el evento verificado
  let event: StripeEvent
  try {
    event = JSON.parse(rawBody) as StripeEvent
  } catch {
    return NextResponse.json({ ok: false, error: 'JSON malformado en webhook.' }, { status: 400 })
  }

  if (!event?.id || !event?.type || !event?.data || typeof event.data.object !== 'object' || !event.data.object) {
    return NextResponse.json({ ok: false, error: 'Estructura de evento Stripe inválida.' }, { status: 400 })
  }

  const eventId = event.id
  const eventType = event.type
  const eventObject = event.data.object

  // 4. Verificación de Idempotencia en public.app_payment_events
  const { data: existingEvent, error: existingErr } = await supabaseAdmin
    .from('app_payment_events')
    .select('id, processed')
    .eq('event_id', eventId)
    .maybeSingle()

  if (existingErr) {
    console.error('❌ [STRIPE WEBHOOK] Error verificando idempotencia:', existingErr.message)
    return NextResponse.json({ ok: false, error: 'Error verificando evento de pago.' }, { status: 500 })
  }

  if (existingEvent?.processed) {
    return NextResponse.json({ ok: true, duplicate: true, received: true, eventId })
  }

  const now = new Date().toISOString()

  // 5. Procesamiento por tipo de evento
  try {
    if (eventType === 'payment_intent.succeeded') {
      const paymentIntentId = typeof eventObject.id === 'string' ? eventObject.id.trim() : ''
      const amountCents = Number(eventObject.amount)
      const currency = String(eventObject.currency || 'usd').toLowerCase()
      const rawQuoteId = typeof eventObject.metadata?.quote_id === 'string' ? eventObject.metadata.quote_id.trim() : null
      const customerId = typeof eventObject.metadata?.customer_id === 'string' ? eventObject.metadata.customer_id.trim() : null
      const metaCartHash = typeof eventObject.metadata?.cart_hash === 'string' ? eventObject.metadata.cart_hash.trim() : null

      if (!paymentIntentId || !Number.isFinite(amountCents) || amountCents <= 0) {
        return NextResponse.json({ ok: false, error: 'Payload de PaymentIntent inválido.' }, { status: 400 })
      }

      // Reconciliación financiera estricta contra cotización autoritativa
      let validQuoteId: string | null = null
      let financialMismatch: string | null = null

      if (rawQuoteId) {
        if (!MOBILE_UUID_REGEX.test(rawQuoteId)) {
          financialMismatch = `quote_id con formato inválido: ${rawQuoteId.slice(0, 40)}`
        } else {
          const { data: qCheck } = await supabaseAdmin
            .from('app_quotes')
            .select('id, total_amount, currency, user_id, cart_hash')
            .eq('id', rawQuoteId)
            .maybeSingle()

          if (qCheck) {
            validQuoteId = qCheck.id
            const expectedCents = Math.round(Number(qCheck.total_amount) * 100)
            const expectedCurrency = (qCheck.currency || 'usd').toLowerCase()

            if (amountCents !== expectedCents) {
              financialMismatch = `Discrepancia de monto: recibido ${amountCents}¢, cotizado ${expectedCents}¢`
            } else if (currency !== expectedCurrency) {
              financialMismatch = `Discrepancia de divisa: recibida ${currency}, cotizada ${expectedCurrency}`
            } else if (qCheck.user_id && customerId && qCheck.user_id !== customerId) {
              financialMismatch = `Discrepancia de comensal: cotizado ${qCheck.user_id}, metadata ${customerId}`
            } else if (metaCartHash && qCheck.cart_hash !== metaCartHash) {
              financialMismatch = `Discrepancia de hash de carrito: cotizado ${qCheck.cart_hash}, metadata ${metaCartHash}`
            }
          } else {
            financialMismatch = `Cotización ${rawQuoteId} no encontrada en app_quotes`
          }
        }
      }

      // Buscar orden asociada por payment_intent_id o quote_id con filtros sanitizados
      const safePiId = SAFE_STRIPE_ID_REGEX.test(paymentIntentId) ? paymentIntentId : null
      const orClauses: string[] = []
      if (safePiId) orClauses.push(`payment_intent_id.eq.${safePiId}`)
      if (validQuoteId) orClauses.push(`quote_id.eq.${validQuoteId}`)

      let orderId: string | null = null
      let matchedOrder: {
        id: string
        payment_status: string
        status: string
        store_id: number
        total_amount: number
        items_json: Record<string, any> | null
        pickup_method: string | null
      } | null = null

      if (!financialMismatch && orClauses.length > 0) {
        const { data: orderRow, error: matchErr } = await supabaseAdmin
          .from('app_orders')
          .select('id, payment_status, status, store_id, total_amount, items_json, pickup_method')
          .or(orClauses.join(','))
          .limit(1)
          .maybeSingle()

        if (matchErr) {
          console.error('❌ [STRIPE WEBHOOK] Error buscando orden en app_orders:', matchErr.message)
          return NextResponse.json({ ok: false, error: 'Database lookup failed' }, { status: 500 })
        }
        matchedOrder = orderRow

        // Si no venía quote_id en metadata, SIEMPRE verificar monto y divisa contra matchedOrder.total_amount
        if (matchedOrder && !validQuoteId) {
          const expectedOrderCents = Math.round(Number(matchedOrder.total_amount) * 100)
          if (amountCents !== expectedOrderCents) {
            financialMismatch = `Discrepancia de monto contra orden ${matchedOrder.id}: recibido ${amountCents}¢, orden ${expectedOrderCents}¢`
          } else if (currency !== 'usd') {
            financialMismatch = `Discrepancia de divisa contra orden ${matchedOrder.id}: recibida ${currency}, esperada usd`
          }
        }
      }

      if (financialMismatch) {
        console.error(`🚨 [STRIPE WEBHOOK] ALERTA DE SEGURIDAD EN PI ${paymentIntentId}: ${financialMismatch}`)
        await supabaseAdmin.from('app_payment_events').upsert(
          {
            event_id: eventId,
            event_type: eventType,
            provider: 'stripe',
            payment_intent_id: paymentIntentId,
            quote_id: validQuoteId,
            order_id: matchedOrder?.id || null,
            amount_cents: amountCents,
            currency,
            status: 'mismatch_flagged',
            error_message: financialMismatch,
            payload: eventObject,
            processed: true,
            created_at: now,
          },
          { onConflict: 'event_id' }
        )

        return NextResponse.json({ ok: false, error: 'Discrepancia financiera detectada.', flagged: true }, { status: 422 })
      }

      if (matchedOrder) {
        orderId = matchedOrder.id
        if (matchedOrder.payment_status !== 'PAID') {
          const { error: orderUpdateErr } = await supabaseAdmin
            .from('app_orders')
            .update({
              payment_status: 'PAID',
              payment_intent_id: paymentIntentId,
              updated_at: now,
            })
            .eq('id', matchedOrder.id)

          if (orderUpdateErr) {
            console.error('❌ [STRIPE WEBHOOK] Error actualizando app_orders a PAID:', orderUpdateErr.message)
            return NextResponse.json({ ok: false, error: 'Order update failed' }, { status: 500 })
          }

          const { error: outboxErr } = await supabaseAdmin.from('app_order_outbox').upsert(
            {
              order_id: matchedOrder.id,
              integration: 'toast_kds',
              idempotency_key: `toast:${matchedOrder.id}`,
              status: 'PENDING',
              request_payload: {
                orderId: matchedOrder.id,
                storeId: matchedOrder.store_id,
                items: Array.isArray(matchedOrder.items_json)
                  ? matchedOrder.items_json
                  : matchedOrder.items_json?.items || [],
              },
            },
            { onConflict: 'idempotency_key' }
          )

          if (outboxErr) {
            console.error('❌ [STRIPE WEBHOOK] Error encolando orden en app_order_outbox:', outboxErr.message)
            return NextResponse.json({ ok: false, error: 'Outbox enqueue failed' }, { status: 500 })
          }
        }
      }

      const { error: upsertErr } = await supabaseAdmin.from('app_payment_events').upsert(
        {
          event_id: eventId,
          event_type: eventType,
          provider: 'stripe',
          payment_intent_id: paymentIntentId,
          quote_id: validQuoteId,
          order_id: orderId,
          amount_cents: amountCents,
          currency,
          status: 'succeeded',
          payload: eventObject,
          processed: true,
          created_at: now,
        },
        { onConflict: 'event_id' }
      )

      if (upsertErr) {
        console.error('❌ [STRIPE WEBHOOK] Error guardando app_payment_events:', upsertErr.message)
        return NextResponse.json({ ok: false, error: 'Payment event persistence failed' }, { status: 500 })
      }
    } else if (eventType === 'payment_intent.payment_failed') {
      const paymentIntentId = typeof eventObject.id === 'string' ? eventObject.id.trim() : ''
      const amountCents = Number(eventObject.amount || 0)
      const rawQuoteId = typeof eventObject.metadata?.quote_id === 'string' ? eventObject.metadata.quote_id.trim() : null
      const failureMessage = eventObject.last_payment_error?.message || 'Fallo desconocido en el cargo'

      let validQuoteId: string | null = null
      if (rawQuoteId && MOBILE_UUID_REGEX.test(rawQuoteId)) {
        const { data: qCheck } = await supabaseAdmin.from('app_quotes').select('id').eq('id', rawQuoteId).maybeSingle()
        if (qCheck) validQuoteId = qCheck.id
      }

      const safeFailPiId = paymentIntentId && SAFE_STRIPE_ID_REGEX.test(paymentIntentId) ? paymentIntentId : null
      const failClauses: string[] = []
      if (safeFailPiId) failClauses.push(`payment_intent_id.eq.${safeFailPiId}`)
      if (validQuoteId) failClauses.push(`quote_id.eq.${validQuoteId}`)

      let orderId: string | null = null
      if (failClauses.length > 0) {
        const { data: matchedOrder, error: matchErr } = await supabaseAdmin
          .from('app_orders')
          .select('id')
          .or(failClauses.join(','))
          .limit(1)
          .maybeSingle()

        if (matchErr) {
          console.error('❌ [STRIPE WEBHOOK] Error buscando orden en payment_failed:', matchErr.message)
          return NextResponse.json({ ok: false, error: 'Database lookup failed' }, { status: 500 })
        }

        if (matchedOrder) {
          orderId = matchedOrder.id
          const { error: failUpdErr } = await supabaseAdmin
            .from('app_orders')
            .update({
              payment_status: 'PAYMENT_FAILED',
              updated_at: now,
            })
            .eq('id', matchedOrder.id)

          if (failUpdErr) {
            console.error('❌ [STRIPE WEBHOOK] Error actualizando PAYMENT_FAILED:', failUpdErr.message)
            return NextResponse.json({ ok: false, error: 'Order update failed' }, { status: 500 })
          }
        }
      }

      const { error: failEvErr } = await supabaseAdmin.from('app_payment_events').upsert(
        {
          event_id: eventId,
          event_type: eventType,
          provider: 'stripe',
          payment_intent_id: paymentIntentId || `failed_${eventId}`,
          quote_id: validQuoteId,
          order_id: orderId,
          amount_cents: Number.isFinite(amountCents) ? amountCents : 0,
          currency: String(eventObject.currency || 'usd').toLowerCase(),
          status: 'failed',
          error_message: failureMessage,
          payload: eventObject,
          processed: true,
          created_at: now,
        },
        { onConflict: 'event_id' }
      )

      if (failEvErr) {
        console.error('❌ [STRIPE WEBHOOK] Error persistiendo payment_failed:', failEvErr.message)
        return NextResponse.json({ ok: false, error: 'Payment event persistence failed' }, { status: 500 })
      }
    } else if (eventType === 'charge.refunded') {
      const paymentIntentId =
        typeof eventObject.payment_intent === 'string' && SAFE_STRIPE_ID_REGEX.test(eventObject.payment_intent.trim())
          ? eventObject.payment_intent.trim()
          : null
      const amountRefundedCents = Number(eventObject.amount_refunded || 0)

      let orderId: string | null = null
      if (paymentIntentId) {
        const { data: matchedOrder, error: refLookupErr } = await supabaseAdmin
          .from('app_orders')
          .select('id')
          .eq('payment_intent_id', paymentIntentId)
          .limit(1)
          .maybeSingle()

        if (refLookupErr) {
          console.error('❌ [STRIPE WEBHOOK] Error buscando orden en charge.refunded:', refLookupErr.message)
          return NextResponse.json({ ok: false, error: 'Database lookup failed' }, { status: 500 })
        }

        if (matchedOrder) {
          orderId = matchedOrder.id
          const { error: refUpdErr } = await supabaseAdmin
            .from('app_orders')
            .update({
              payment_status: 'REFUNDED',
              updated_at: now,
            })
            .eq('id', matchedOrder.id)

          if (refUpdErr) {
            console.error('❌ [STRIPE WEBHOOK] Error actualizando REFUNDED:', refUpdErr.message)
            return NextResponse.json({ ok: false, error: 'Order update failed' }, { status: 500 })
          }
        }
      }

      const { error: refEvErr } = await supabaseAdmin.from('app_payment_events').upsert(
        {
          event_id: eventId,
          event_type: eventType,
          provider: 'stripe',
          payment_intent_id: paymentIntentId || `ref_${eventId}`,
          order_id: orderId,
          amount_cents: Number.isFinite(amountRefundedCents) ? amountRefundedCents : 0,
          currency: String(eventObject.currency || 'usd').toLowerCase(),
          status: 'refunded',
          payload: eventObject,
          processed: true,
          created_at: now,
        },
        { onConflict: 'event_id' }
      )

      if (refEvErr) {
        console.error('❌ [STRIPE WEBHOOK] Error persistiendo charge.refunded:', refEvErr.message)
        return NextResponse.json({ ok: false, error: 'Payment event persistence failed' }, { status: 500 })
      }
    }

    return NextResponse.json({
      ok: true,
      received: true,
      eventId,
      eventType,
    })
  } catch (procErr: unknown) {
    const msg = procErr instanceof Error ? procErr.message : 'unknown'
    console.error('❌ [STRIPE WEBHOOK] Error interno:', msg)
    return NextResponse.json({ ok: false, error: 'Error interno procesando webhook.' }, { status: 500 })
  }
}
