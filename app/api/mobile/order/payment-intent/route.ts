/**
 * @module api/mobile/order/payment-intent
 * @description Servidor de inicialización de cobros bancarios (Stripe PaymentIntents) para Tacos Gavilan Mobile.
 * Vincula el monto del cobro al total exacto emitido por el motor de cotización financiera autoritativa.
 *
 * @businessRules
 * - Principio de Integridad Financiera: El monto a cobrar NUNCA lo fija la app del cliente; se valida estrictamente
 *   contra la cotización autorizada de Toast POS (`price_source = 'toast_prices'`) en `public.app_quotes`.
 * - Cero intents simulados: Si la pasarela bancaria no está habilitada o carece de `STRIPE_SECRET_KEY`,
 *   el endpoint rechaza con HTTP 503.
 * - Toda llamada externa a Stripe REST API usa `AbortSignal.timeout(15_000)` y cabecera `Idempotency-Key`
 *   determinista por `quoteId` para evitar cargos duplicados por doble toque.
 *
 * @dataFlow
 * - App Móvil POST /api/mobile/order/payment-intent -> Valida cotización (`toast_prices`) -> Crea PaymentIntent en Stripe -> Retorna clientSecret.
 *
 * @notes
 * - [2026-11-30] Wave 1A: `maxDuration = 30`, validación UUID de `quoteId`, verificación `price_source === 'toast_prices'`,
 *   proyección explícita (cero `SELECT *`), `AbortSignal.timeout(15_000)` + `Idempotency-Key` en Stripe y parsing defensivo de error JSON.
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  corsResponse,
  jsonOk,
  jsonError,
  getAuthUser,
  isAuthSuccess,
  MOBILE_UUID_REGEX,
  readBoundedJsonBody,
} from '../../_helpers'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

interface PaymentIntentBody {
  quoteId: string
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    // 1. Validar autenticación
    const authResult = await getAuthUser(request)
    if (!isAuthSuccess(authResult)) {
      return jsonError(authResult.error, 401)
    }

    // 2. Parsear cuerpo de la petición (solo quoteId)
    const parsed = await readBoundedJsonBody<PaymentIntentBody>(request, 8 * 1024)
    if (!parsed.ok) {
      return jsonError(parsed.message, parsed.status, parsed.code)
    }

    const quoteId = typeof parsed.body?.quoteId === 'string' ? parsed.body.quoteId.trim() : ''
    if (!quoteId || !MOBILE_UUID_REGEX.test(quoteId)) {
      return jsonError('Se requiere un quoteId UUID válido para generar la intención de pago.', 400, 'VALIDATION_ERROR')
    }

    // 3. Cargar la cotización autoritativa desde public.app_quotes (proyección explícita)
    const { data: quote, error: quoteErr } = await supabaseAdmin
      .from('app_quotes')
      .select('id, user_id, store_id, channel, price_source, status, expires_at, cart_hash, total_amount')
      .eq('id', quoteId)
      .single()

    if (quoteErr || !quote) {
      return jsonError('Cotización no encontrada o inválida.', 404)
    }

    if (quote.status !== 'OPEN') {
      return jsonError(
        `La cotización ya no está disponible (estado: ${quote.status}). Por favor genere una nueva cotización.`,
        400
      )
    }

    if (quote.price_source !== 'toast_prices') {
      return jsonError(
        'La cotización no proviene de Toast POS (/orders/v2/prices). No se permite cobrar cálculos locales.',
        409,
        'NON_AUTHORITATIVE_QUOTE'
      )
    }

    if (new Date(quote.expires_at) < new Date()) {
      await supabaseAdmin.from('app_quotes').update({ status: 'EXPIRED' }).eq('id', quoteId)
      return jsonError(
        'La cotización ha expirado. Por favor actualice su carrito para obtener precios y disponibilidad vigentes.',
        400
      )
    }

    // Validar propiedad de la cotización si fue creada con usuario
    if (quote.user_id && quote.user_id !== authResult.userId) {
      return jsonError('La cotización pertenece a otro usuario.', 403)
    }

    // 4. Monto financiero autoritativo derivado exclusivamente del servidor
    const authoritativeAmountCents = Math.round(Number(quote.total_amount) * 100)
    if (!Number.isFinite(authoritativeAmountCents) || authoritativeAmountCents <= 0) {
      return jsonError('El total de la cotización es inválido.', 400)
    }

    // 5. Verificar proveedor de pagos activo (desacoplado)
    const { getActivePaymentProvider } = await import('@/lib/mobile/payment-provider')
    const provider = getActivePaymentProvider()

    if (!provider.isEnabled) {
      return jsonError(
        'La captura de pago permanece deshabilitada hasta recibir el mecanismo autorizado por Toast y completar la evaluación de cumplimiento correspondiente.',
        503,
        'PAYMENT_PROVIDER_DISABLED'
      )
    }

    const stripeSecretKey = process.env.STRIPE_SECRET_KEY
    const stripePublishableKey = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY

    if (!stripeSecretKey) {
      return jsonError(
        'La pasarela de pago bancario no está configurada actualmente en el servidor.',
        503,
        'PAYMENT_PROVIDER_DISABLED'
      )
    }

    // 6. Crear PaymentIntent directamente en Stripe REST API v1 con timeout e idempotencia
    const stripeParams = new URLSearchParams()
    stripeParams.append('amount', String(authoritativeAmountCents))
    stripeParams.append('currency', 'usd')
    stripeParams.append('payment_method_types[]', 'card')
    stripeParams.append('metadata[quote_id]', quote.id)
    stripeParams.append('metadata[store_id]', String(quote.store_id))
    stripeParams.append('metadata[brand]', 'Tacos Gavilan')
    stripeParams.append('metadata[customer_id]', authResult.userId)
    stripeParams.append('metadata[cart_hash]', quote.cart_hash)
    stripeParams.append('metadata[channel]', quote.channel)

    const stripeRes = await fetch('https://api.stripe.com/v1/payment_intents', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${stripeSecretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': `teg-mobile-pi-${quote.id}`,
      },
      body: stripeParams.toString(),
      signal: AbortSignal.timeout(15_000),
    })

    if (!stripeRes.ok) {
      const stripeErr = (await stripeRes.json().catch(() => ({}))) as { error?: { message?: string } }
      console.error('❌ [STRIPE ERROR]', stripeRes.status, stripeErr?.error?.message || 'unknown')
      return jsonError(
        'No fue posible inicializar el cobro con el procesador de pagos.',
        stripeRes.status >= 500 ? 502 : 400
      )
    }

    const paymentIntent = (await stripeRes.json()) as { id?: string; client_secret?: string }
    if (!paymentIntent?.id || !paymentIntent?.client_secret) {
      return jsonError('Respuesta incompleta del procesador de pagos.', 502)
    }

    return jsonOk({
      paymentIntentId: paymentIntent.id,
      clientSecret: paymentIntent.client_secret,
      publishableKey: stripePublishableKey || '',
      amount: authoritativeAmountCents / 100,
      currency: 'usd',
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error inesperado'
    console.error('❌ [PAYMENT INTENT] Excepción:', msg)
    return jsonError('Error interno del servidor al procesar la intención de pago.', 500)
  }
}

export async function OPTIONS(): Promise<NextResponse> {
  return corsResponse()
}
