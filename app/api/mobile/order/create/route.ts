/**
 * @module api/mobile/order/create
 * @description Endpoint transaccional para creación de órdenes nativas en Tacos Gavilan App.
 * Exige una cotización vigente en `public.app_quotes` con `price_source = 'toast_prices'`,
 * verifica integridad criptográfica (`cart_hash`) y exige autorización de pago verificada
 * mediante el adaptador `PaymentProvider` antes de invocar el RPC atómico `app_order_create_transaction`.
 *
 * @businessRules
 * - Prohibido crear órdenes sin `quoteId` autoritativo de Toast `/orders/v2/prices` (`price_source = 'toast_prices'`).
 * - Prohibido confiar en precios o modificadores enviados por el teléfono: el snapshot de artículos
 *   y montos se toma exclusivamente de la fila verificada en `public.app_quotes`.
 * - Prohibido crear órdenes o consumir quotes con `PENDING_PAYMENT` sin autorización real del proveedor de pago.
 * - Puntos de lealtad deshabilitados por feature flag (`ENABLE_MOBILE_LOYALTY === 'true'`).
 * - Delivery deshabilitado por feature flag (`ENABLE_MOBILE_DELIVERY === 'true'`).
 *
 * @dataFlow
 * - POST /api/mobile/order/create -> `app_quotes` (`OPEN`, `toast_prices`) -> `getActivePaymentProvider()`
 *   -> RPC `app_order_create_transaction` -> `app_orders` + `app_order_outbox`.
 *
 * @notes
 * - [2026-11-30] Wave 1A: `dynamic = 'force-dynamic'`, `maxDuration = 30`, lectura JSON acotada (`400` en JSON inválido),
 *   cabeceras CORS en respuesta `503 PAYMENT_PROVIDER_DISABLED`, proyección explícita en `app_quotes` (cero `SELECT *`),
 *   tope `items.length <= 50` y `pickupMethod` alineado en `computeCartHash`.
 */

import { type NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  getAuthUser,
  isAuthSuccess,
  corsResponse,
  jsonOk,
  jsonError,
  MOBILE_UUID_REGEX,
  readBoundedJsonBody,
} from '../../_helpers'
import { computeCartHash } from '../quote/route'
import {
  getActivePaymentProvider,
  type NativePaymentFinancialStatus,
} from '@/lib/mobile/payment-provider'
import { formatCustomerStoreName } from '@/lib/customer-store-names'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import {
  evaluateStoreSleepWakeStatus,
  type SpecialHourOverrideRow,
} from '@/lib/store-hours-schedule'

function pickCreateLang(request: NextRequest): 'es' | 'en' {
  const header = (request.headers.get('accept-language') || '').toLowerCase()
  return header.startsWith('es') ? 'es' : 'en'
}

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const VALID_PICKUP_METHODS = ['curbside', 'in_store', 'drive_thru'] as const
type PickupMethod = (typeof VALID_PICKUP_METHODS)[number]

const VALID_CHANNELS = ['PICKUP', 'DELIVERY'] as const
type OrderChannel = (typeof VALID_CHANNELS)[number]

const DELIVERY_ENABLED = process.env.ENABLE_MOBILE_DELIVERY === 'true'
const LOYALTY_ENABLED = process.env.ENABLE_MOBILE_LOYALTY === 'true'
const POINTS_PER_DOLLAR = 1
const MAX_ORDER_ITEMS = 50
const MAX_TIP_USD = 500

const QUOTE_SELECT_COLUMNS =
  'id, user_id, store_id, channel, pickup_method, price_source, status, expires_at, cart_hash, items_json, delivery_address, subtotal, tax_amount, delivery_fee, tip_amount, discount_amount, total_amount' as const

interface OrderItemInput {
  guid: string
  name?: string
  qty: number
  price?: number
  modifiers?: Array<{
    guid: string
    optionGroupGuid?: string
    name?: string
    price?: number
  }>
  recipientName?: string
  specialInstructions?: string
}

interface DeliveryAddressInput {
  street: string
  aptSuite?: string
  city: string
  state: string
  zipCode: string
  latitude: number
  longitude: number
  deliveryInstructions?: string
}

interface CreateOrderBody {
  storeId: number
  quoteId: string
  channel?: OrderChannel
  pickupMethod: PickupMethod
  curbsideStall?: string
  deliveryAddress?: DeliveryAddressInput
  items: OrderItemInput[]
  tipAmount?: number
  scheduledFor?: string | null
  paymentIntentId?: string
  idempotencyKey?: string
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const lang = pickCreateLang(request)
  try {
    const authUser = await getAuthUser(request)
    if (!isAuthSuccess(authUser)) {
      return jsonError(authUser.error || 'No autorizado — inicia sesión para continuar', 401)
    }

    // Verificar que el perfil exista en app_users sin inventar teléfonos falsos
    const { data: existingProfile } = await supabaseAdmin
      .from('app_users')
      .select('id')
      .eq('id', authUser.userId)
      .maybeSingle()

    if (!existingProfile) {
      return jsonError(
        'Perfil de usuario no encontrado. Por favor inicia sesión nuevamente.',
        403
      )
    }

    const parsedBody = await readBoundedJsonBody<CreateOrderBody>(request, 64 * 1024)
    if (!parsedBody.ok) {
      return jsonError(parsedBody.message, parsedBody.status, parsedBody.code)
    }
    const body = parsedBody.body
    if (!body || typeof body !== 'object') {
      return jsonError('Cuerpo JSON inválido', 400, 'VALIDATION_ERROR')
    }

    const {
      storeId,
      quoteId,
      channel = 'PICKUP',
      pickupMethod,
      curbsideStall,
      deliveryAddress,
      items,
      tipAmount = 0,
      scheduledFor,
      paymentIntentId,
      idempotencyKey,
    } = body

    if (typeof storeId !== 'number' || !Number.isInteger(storeId) || storeId <= 0) {
      return jsonError('storeId entero positivo es requerido', 400, 'VALIDATION_ERROR')
    }

    if (!quoteId || typeof quoteId !== 'string' || !MOBILE_UUID_REGEX.test(quoteId)) {
      return jsonError(
        'quoteId válido es obligatorio para crear una orden',
        400,
        'VALIDATION_ERROR'
      )
    }

    if (!VALID_CHANNELS.includes(channel)) {
      return jsonError(
        `channel inválido. Opciones válidas: ${VALID_CHANNELS.join(', ')}`,
        400,
        'VALIDATION_ERROR'
      )
    }

    if (channel === 'DELIVERY' && !DELIVERY_ENABLED) {
      return jsonError(
        'El servicio de Delivery nativo se encuentra temporalmente deshabilitado hasta confirmar la configuración contractual oficial con Toast / DoorDash.',
        409,
        'DELIVERY_DISABLED'
      )
    }

    if (!pickupMethod || !VALID_PICKUP_METHODS.includes(pickupMethod)) {
      return jsonError(
        `pickupMethod inválido. Opciones válidas: ${VALID_PICKUP_METHODS.join(', ')}`,
        400,
        'VALIDATION_ERROR'
      )
    }

    if (
      channel === 'PICKUP' &&
      pickupMethod === 'curbside' &&
      (!curbsideStall || curbsideStall.trim() === '')
    ) {
      return jsonError(
        'curbsideStall es requerido cuando pickupMethod es "curbside"',
        400,
        'VALIDATION_ERROR'
      )
    }

    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ORDER_ITEMS) {
      return jsonError(
        `La orden debe contener entre 1 y ${MAX_ORDER_ITEMS} artículos`,
        400,
        'VALIDATION_ERROR'
      )
    }

    const parsedTipNum = Number(tipAmount ?? 0)
    if (!Number.isFinite(parsedTipNum) || parsedTipNum < 0 || parsedTipNum > MAX_TIP_USD) {
      return jsonError('Propina inválida.', 400, 'VALIDATION_ERROR')
    }

    // 0. Validar horario abierto/cerrado de la sucursal (weekly_hours + phone_special_hours + 7 festivos)
    //    ANTES de autorizar cualquier pago. Permite órdenes explícitamente programadas dentro de horario abierto.
    let scheduleEvalNow = new Date()
    if (scheduledFor !== undefined && scheduledFor !== null && String(scheduledFor).trim() !== '') {
      const parsedScheduled = new Date(String(scheduledFor))
      if (Number.isNaN(parsedScheduled.getTime()) || parsedScheduled.getTime() < Date.now() - 60_000) {
        return jsonError(
          lang === 'es'
            ? 'La hora programada de entrega/recolección no es válida o ya pasó.'
            : 'The requested scheduled order time is invalid or in the past.',
          400,
          'VALIDATION_ERROR'
        )
      }
      scheduleEvalNow = parsedScheduled
    }

    const evalDateLA = getCaliforniaBusinessDate(scheduleEvalNow)
    const specialFrom = new Date(`${evalDateLA}T12:00:00Z`)
    specialFrom.setUTCDate(specialFrom.getUTCDate() - 1)
    const specialTo = new Date(`${evalDateLA}T12:00:00Z`)
    specialTo.setUTCDate(specialTo.getUTCDate() + 10)

    const [{ data: storeScheduleRow }, { data: specialHoursRows }] = await Promise.all([
      supabaseAdmin
        .from('stores')
        .select('id, name, opening_time, closing_time, weekly_hours')
        .eq('id', storeId)
        .eq('is_active', true)
        .maybeSingle(),
      supabaseAdmin
        .from('phone_special_hours')
        .select('store_id, event_date, holiday_name, is_closed, open_time, close_time')
        .gte('event_date', specialFrom.toISOString().slice(0, 10))
        .lte('event_date', specialTo.toISOString().slice(0, 10))
        .or(`store_id.is.null,store_id.eq.${storeId}`)
        .limit(40),
    ])

    if (!storeScheduleRow) {
      return jsonError(
        lang === 'es' ? `Sucursal #${storeId} no encontrada.` : `Store #${storeId} not found.`,
        404,
        'VALIDATION_ERROR'
      )
    }

    const storeOpenStatus = evaluateStoreSleepWakeStatus({
      storeId: storeScheduleRow.id,
      weeklyHours: storeScheduleRow.weekly_hours,
      openingTime: storeScheduleRow.opening_time,
      closingTime: storeScheduleRow.closing_time,
      specialHours: (specialHoursRows || []) as SpecialHourOverrideRow[],
      now: scheduleEvalNow,
    })

    if (!storeOpenStatus.isOpenNow) {
      const storeLabel = formatCustomerStoreName(storeScheduleRow, lang) || storeScheduleRow.name
      const nextOpenEs = [storeOpenStatus.nextOpenDayEs, storeOpenStatus.nextOpenFormattedEs]
        .filter(Boolean)
        .join(' ')
      const nextOpenEn = [storeOpenStatus.nextOpenDayEn, storeOpenStatus.nextOpenFormattedEn]
        .filter(Boolean)
        .join(' ')
      const closedMsg =
        lang === 'es'
          ? storeOpenStatus.isClosedAllDayHoliday
            ? `La sucursal ${storeLabel} está cerrada todo el día por ${storeOpenStatus.holidayNameEs || 'día festivo'}.${nextOpenEs ? ` Reabrimos ${nextOpenEs}.` : ''}`
            : storeOpenStatus.isHoliday
            ? `La sucursal ${storeLabel} está cerrada en este horario por ${storeOpenStatus.holidayNameEs || 'horario especial'} (${storeOpenStatus.todayOpenFormattedEs} – ${storeOpenStatus.todayCloseFormattedEs}).${nextOpenEs ? ` Reabrimos ${nextOpenEs}.` : ''}`
            : `La sucursal ${storeLabel} se encuentra cerrada en este momento.${nextOpenEs ? ` Reabrimos ${nextOpenEs}.` : ''}`
          : storeOpenStatus.isClosedAllDayHoliday
          ? `${storeLabel} is closed all day for ${storeOpenStatus.holidayNameEn || 'the holiday'}.${nextOpenEn ? ` We reopen ${nextOpenEn}.` : ''}`
          : storeOpenStatus.isHoliday
          ? `${storeLabel} is closed at this time for ${storeOpenStatus.holidayNameEn || 'special holiday hours'} (${storeOpenStatus.todayOpenFormattedEn} – ${storeOpenStatus.todayCloseFormattedEn}).${nextOpenEn ? ` We reopen ${nextOpenEn}.` : ''}`
          : `${storeLabel} is currently closed.${nextOpenEn ? ` We reopen ${nextOpenEn}.` : ''}`

      return jsonError(
        closedMsg,
        409,
        storeOpenStatus.isHoliday ? 'STORE_CLOSED_HOLIDAY' : 'STORE_CLOSED',
        { retryable: false }
      )
    }

    // 1. Verificar proveedor de pago activo (con cabeceras CORS completas)
    const paymentProvider = getActivePaymentProvider()
    if (!paymentProvider.isEnabled) {
      return jsonError(
        'El procesamiento de pagos nativo aún no está habilitado hasta completar la certificación del mecanismo oficial de cobro con Toast POS.',
        503,
        'PAYMENT_PROVIDER_DISABLED',
        { retryable: false }
      )
    }

    if (!paymentIntentId || typeof paymentIntentId !== 'string') {
      return jsonError(
        'paymentIntentId autorizado es obligatorio para crear una orden',
        402
      )
    }

    // 2. Cargar y validar la cotización autoritativa (app_quotes, proyección explícita)
    const { data: quote, error: quoteErr } = await supabaseAdmin
      .from('app_quotes')
      .select(QUOTE_SELECT_COLUMNS)
      .eq('id', quoteId)
      .eq('store_id', storeId)
      .single()

    if (quoteErr || !quote) {
      return jsonError('La cotización indicada no existe o no es válida', 404)
    }

    if (quote.status !== 'OPEN') {
      return jsonError(
        `La cotización ya fue utilizada o expiró (status: ${quote.status})`,
        409
      )
    }

    if (quote.price_source !== 'toast_prices') {
      return jsonError(
        'La cotización no proviene de una fuente autoritativa de Toast POS (/prices). No se permite crear órdenes con cálculos locales.',
        409
      )
    }

    if (quote.user_id && quote.user_id !== authUser.userId) {
      return jsonError('Esta cotización pertenece a otro usuario', 403)
    }

    if (quote.channel !== channel) {
      return jsonError(
        'El canal solicitado no coincide con la cotización autoritativa.',
        409
      )
    }

    if (new Date(quote.expires_at).getTime() <= Date.now()) {
      await supabaseAdmin
        .from('app_quotes')
        .update({ status: 'EXPIRED' })
        .eq('id', quoteId)
      return jsonError(
        'La cotización ha expirado. Por favor actualiza tu carrito.',
        409
      )
    }

    // 3. Verificar integridad criptográfica (cart_hash incluyendo pickupMethod)
    const sanitizedTip = Math.round(parsedTipNum * 100) / 100
    const resolvedPickupMethod = channel === 'DELIVERY' ? 'delivery' : pickupMethod
    const calculatedCartHash = computeCartHash({
      storeId,
      channel,
      pickupMethod: resolvedPickupMethod,
      items: items.map((i) => ({
        guid: i.guid,
        qty: i.qty,
        modifiers: (i.modifiers || []).map((m) => ({
          guid: m.guid,
          optionGroupGuid: m.optionGroupGuid,
        })),
      })),
      tipAmount: sanitizedTip,
      zipCode:
        channel === 'DELIVERY'
          ? deliveryAddress?.zipCode || (quote.delivery_address as DeliveryAddressInput | null)?.zipCode
          : null,
    })

    if (calculatedCartHash !== quote.cart_hash) {
      return jsonError(
        'El carrito o propina cambió desde que se emitió la cotización. Solicita una nueva cotización.',
        409
      )
    }

    // 4. Confirmar autorización del pago con el proveedor activo
    const paymentVerification = await paymentProvider.authorize({
      quoteId,
      expectedAmountCents: Math.round(Number(quote.total_amount) * 100),
      currency: 'USD',
      orderExternalId: `order-quote-${quoteId}`,
      userId: authUser.userId,
      paymentToken: paymentIntentId,
    })

    if (
      !paymentVerification.success ||
      (paymentVerification.status !== 'PAID' &&
        paymentVerification.status !== 'AUTHORIZED')
    ) {
      return jsonError(
        paymentVerification.errorMessage ||
          'El pago no se encuentra autorizado ni confirmado.',
        402
      )
    }

    const paymentStatus: NativePaymentFinancialStatus =
      paymentVerification.status

    // 5. Construir snapshot de artículos EXCLUSIVAMENTE desde quote.items_json (nunca de body.items)
    const quotedItems = Array.isArray(quote.items_json) ? quote.items_json : []
    const itemsJson = quotedItems.map(
      (qItem: {
        guid: string
        name: string
        qty: number
        basePrice?: number
        unitPrice: number
        lineTotal: number
        modifiers?: Array<{
          guid: string
          optionGroupGuid?: string
          name: string
          price: number
        }>
        specialInstructions?: string
      }) => ({
        guid: qItem.guid,
        name: qItem.name,
        qty: Number(qItem.qty),
        unitPrice: Number(qItem.unitPrice),
        totalPrice: Number(qItem.lineTotal),
        modifiers: Array.isArray(qItem.modifiers) ? qItem.modifiers : [],
        specialInstructions: qItem.specialInstructions,
      })
    )

    const netAmount = Number(quote.subtotal)
    const taxAmount = Number(quote.tax_amount)
    const deliveryFee = Number(quote.delivery_fee || 0)
    const finalTipAmount = Number(quote.tip_amount)
    const discountAmount = Number(quote.discount_amount || 0)
    const totalAmount = Number(quote.total_amount)

    const orderExternalId = idempotencyKey || `order:${quoteId}`
    const snapshotPayload = {
      items: itemsJson,
      channel,
      quoteId,
      deliveryFee,
      deliveryAddress:
        channel === 'DELIVERY'
          ? deliveryAddress || quote.delivery_address
          : null,
      toastExternalIds: {
        orderExternalId,
        checkExternalId: `${orderExternalId}:check:0`,
      },
    }

    // 6. Ejecutar RPC atómico en PostgreSQL (17 parámetros canónicos de app_order_create_transaction)
    const { data: rpcResult, error: rpcError } = await supabaseAdmin.rpc(
      'app_order_create_transaction',
      {
        p_user_id: authUser.userId,
        p_store_id: storeId,
        p_quote_id: quoteId,
        p_cart_hash: calculatedCartHash,
        p_channel: channel,
        p_pickup_method: resolvedPickupMethod,
        p_curbside_stall:
          pickupMethod === 'curbside'
            ? (curbsideStall?.trim() || '').slice(0, 20) || null
            : null,
        p_items_json: snapshotPayload,
        p_total_amount: totalAmount,
        p_net_amount: netAmount,
        p_tax_amount: taxAmount,
        p_discount_amount: discountAmount,
        p_payment_status: paymentStatus,
        p_payment_intent_id: paymentIntentId,
        p_user_latitude: deliveryAddress?.latitude ?? null,
        p_user_longitude: deliveryAddress?.longitude ?? null,
        p_eta_minutes: 15,
      }
    )

    if (rpcError || !rpcResult) {
      console.error('❌ [mobile/order/create] Error en RPC atómico:', rpcError?.message)
      return jsonError('Error transaccional al procesar la orden', 409)
    }

    const createdOrderId = (rpcResult.order_id || rpcResult.orderId) as string
    const finalStatus = rpcResult.status as string

    // 7. Puntos de lealtad (solo si el feature flag ENABLE_MOBILE_LOYALTY === 'true' está activo)
    let pointsEarned = 0
    if (LOYALTY_ENABLED && paymentStatus === 'PAID') {
      pointsEarned = Math.floor(netAmount * POINTS_PER_DOLLAR)
    }

    return jsonOk(
      {
        orderId: createdOrderId,
        quoteId,
        channel,
        status: finalStatus,
        paymentStatus,
        idempotentReplay: false,
        financials: {
          subtotal: netAmount,
          taxAmount,
          deliveryFee,
          tipAmount: finalTipAmount,
          discountAmount,
          totalAmount,
        },
        pointsEarned,
      },
      201
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Error desconocido'
    console.error('❌ [mobile/order/create] Error inesperado:', message)
    return jsonError('Error interno del servidor', 500)
  }
}

export async function OPTIONS(): Promise<NextResponse> {
  return corsResponse()
}
