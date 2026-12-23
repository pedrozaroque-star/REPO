/**
 * @module api/mobile/order/quote
 * @description Endpoint autoritativo de cotización financiera nativa para Tacos Gavilan App.
 * Valida platillos y modificadores mediante el validador unificado `validateCartLineAgainstMenuV3`,
 * consulta Toast Orders API (`/orders/v2/prices`) y persiste cotizaciones únicamente cuando
 * Toast devuelve precios autoritativos (`price_source = 'toast_prices'`).
 *
 * @businessRules
 * - Cero tasas estáticas de impuestos (`STORE_TAX_RATES` eliminado del flujo productivo).
 * - Todo cálculo de impuestos, service charges, tarifas y total comprable proviene exclusivamente
 *   de Toast POS (`POST /orders/v2/prices`).
 * - Si Toast devuelve `HTTP 403 / code 10010`, responde `TOAST_SCOPE_BLOCKED` con `quoteId: null`
 *   y expone únicamente `catalogSubtotal` como referencia no pagable (`nonPayableEstimate: true`).
 * - Delivery permanece deshabilitado por feature flag (`ENABLE_MOBILE_DELIVERY === 'true'`).
 * - Aplica límites estrictos: tope de cuerpo 64 KB, máximo 50 líneas (`<= 50` UUIDs en `.in(...)`),
 *   `storeId` entero positivo, `tipAmount` finito (`0..500`), `pickupMethod` incluido en `cart_hash`
 *   y rate limit doble (IP confiable `x-vercel-forwarded-for` + usuario).
 *
 * @dataFlow
 * - POST /api/mobile/order/quote -> `app_menu_cache` -> `validateCartLineAgainstMenuV3`
 *   -> `calculateToastPrices` (`/orders/v2/prices`) -> `app_quotes` (solo si `toast_prices`).
 *
 * @notes
 * - [2026-11-30] Wave 1A: `dynamic = 'force-dynamic'`, `maxDuration = 30`, tope `MAX_QUOTE_ITEMS = 50`,
 *   validación entera de `storeId` y finita de `tipAmount`, `pickupMethod` en `computeCartHash` y IP confiable.
 */

import { type NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { supabaseAdmin } from '@/lib/supabase'
import {
  corsResponse,
  jsonOk,
  getAuthUser,
  isAuthSuccess,
  corsHeaders,
  readBoundedJsonBody,
} from '../../_helpers'
import { checkRateLimit, getClientIp } from '@/lib/storefront/rate-limit'
import { calculateToastPrices } from '@/lib/toast/prices-client'
import { formatCustomerStoreName, getCustomerStoreCrossStreets } from '@/lib/customer-store-names'
import { evaluateBulkPrepTimePolicy } from '@/lib/gavilan-pos/pos-engine'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import {
  evaluateStoreSleepWakeStatus,
  type SpecialHourOverrideRow,
} from '@/lib/store-hours-schedule'
import {
  UUID_REGEX,
  validateCartLineAgainstMenuV3,
  type FulfillmentChannel,
  type ToastMenuItemV3,
  type ToastModifierGroupV3,
} from '@/lib/toast/menus-v3-contract'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const DELIVERY_ENABLED = process.env.ENABLE_MOBILE_DELIVERY === 'true'
const MAX_QUOTE_ITEMS = 50
const MAX_TIP_USD = 500

function pickQuoteLang(request: NextRequest): 'en' | 'es' {
  const header = (request.headers.get('accept-language') || '').toLowerCase()
  return header.startsWith('es') ? 'es' : 'en'
}

function quoteError(
  message: string,
  status: number,
  code: string,
  extra?: { requestId?: string | null; retryable?: boolean }
): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      error: message,
      code,
      requestId: extra?.requestId ?? null,
      retryable: extra?.retryable ?? status >= 500,
    },
    { status, headers: corsHeaders() }
  )
}

export function computeCartHash(params: {
  storeId: number
  channel: 'PICKUP' | 'DELIVERY'
  pickupMethod?: string | null
  items: Array<{
    guid?: string
    itemGuid?: string
    qty?: number
    quantity?: number
    modifiers?: Array<{ guid: string; optionGroupGuid?: string }>
  }>
  tipAmount?: number
  zipCode?: string | null
}): string {
  const normalizedItems = [...params.items]
    .map((item) => ({
      guid: String(item.guid || item.itemGuid || '').trim().toLowerCase(),
      qty: Number(item.qty ?? item.quantity ?? 1),
      modifiers: [...(item.modifiers || [])]
        .map(
          (m) =>
            `${(m.optionGroupGuid || '').trim().toLowerCase()}:${m.guid.trim().toLowerCase()}`
        )
        .sort(),
    }))
    .sort((a, b) => a.guid.localeCompare(b.guid))

  const normalizedTip = Number.isFinite(Number(params.tipAmount ?? 0))
    ? Number(Number(params.tipAmount ?? 0).toFixed(2))
    : 0
  const normalizedPickupMethod = String(
    params.pickupMethod || (params.channel === 'DELIVERY' ? 'delivery' : 'in_store')
  )
    .trim()
    .toLowerCase()

  const payload = JSON.stringify({
    storeId: Number(params.storeId),
    channel: params.channel,
    pickupMethod: normalizedPickupMethod,
    items: normalizedItems,
    tipAmount: normalizedTip,
    zipCode: (params.zipCode || '').trim(),
  })

  return crypto.createHash('sha256').update(payload).digest('hex')
}

interface QuoteItemInput {
  guid?: string
  itemGuid?: string
  qty?: number
  quantity?: number
  modifiers?: Array<{
    guid: string
    optionGroupGuid?: string
    name?: string
  }>
  specialInstructions?: string
}

interface QuoteRequestBody {
  storeId: number
  channel: FulfillmentChannel
  pickupSubType?: 'IN_STORE' | 'CURBSIDE'
  items: QuoteItemInput[]
  tipAmount?: number
  scheduledFor?: string | null
  deliveryAddress?: {
    street: string
    aptSuite?: string
    city: string
    state: string
    zipCode: string
    latitude: number
    longitude: number
    deliveryInstructions?: string
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const lang = pickQuoteLang(request)
  try {
    const clientIp = getClientIp(request.headers)
    const ipRl = checkRateLimit(`quote:ip:${clientIp}`, 30, 60_000)
    if (!ipRl.allowed) {
      return quoteError(
        `Demasiadas solicitudes de cotización. Intenta en ${ipRl.retryAfterSeconds}s.`,
        429,
        'RATE_LIMITED',
        { retryable: true }
      )
    }

    const authUser = await getAuthUser(request)
    if (isAuthSuccess(authUser)) {
      const userRl = checkRateLimit(`quote:user:${authUser.userId}`, 30, 60_000)
      if (!userRl.allowed) {
        return quoteError(
          `Demasiadas solicitudes de cotización. Intenta en ${userRl.retryAfterSeconds}s.`,
          429,
          'RATE_LIMITED',
          { retryable: true }
        )
      }
    }

    const parsedBody = await readBoundedJsonBody<QuoteRequestBody>(request, 64 * 1024)
    if (!parsedBody.ok) {
      return quoteError(parsedBody.message, parsedBody.status, parsedBody.code, {
        retryable: false,
      })
    }
    const body = parsedBody.body

    if (!body || typeof body !== 'object') {
      return quoteError('Cuerpo JSON inválido', 400, 'VALIDATION_ERROR', { retryable: false })
    }

    const {
      storeId,
      channel = 'PICKUP',
      pickupSubType = 'IN_STORE',
      items,
      tipAmount = 0,
      scheduledFor,
      deliveryAddress,
    } = body

    if (typeof storeId !== 'number' || !Number.isInteger(storeId) || storeId <= 0) {
      return quoteError('storeId entero positivo es requerido', 400, 'VALIDATION_ERROR', {
        retryable: false,
      })
    }

    if (channel !== 'PICKUP' && channel !== 'DELIVERY') {
      return quoteError(
        'channel debe ser PICKUP o DELIVERY',
        400,
        'VALIDATION_ERROR',
        { retryable: false }
      )
    }

    if (channel === 'DELIVERY' && !DELIVERY_ENABLED) {
      return quoteError(
        lang === 'es'
          ? 'Los pedidos de Delivery se completan directamente en el portal oficial de tu sucursal Tacos Gavilan.'
          : 'Delivery orders are completed directly at your selected Tacos Gavilan branch ordering portal.',
        409,
        'DELIVERY_DISABLED',
        { retryable: false }
      )
    }

    if (!Array.isArray(items) || items.length === 0) {
      return quoteError(
        'El carrito debe contener al menos un artículo',
        400,
        'VALIDATION_ERROR',
        { retryable: false }
      )
    }

    if (items.length > MAX_QUOTE_ITEMS) {
      return quoteError(
        `El carrito permite máximo ${MAX_QUOTE_ITEMS} artículos por cotización`,
        400,
        'VALIDATION_ERROR',
        { retryable: false }
      )
    }

    const parsedTipNum = Number(tipAmount ?? 0)
    if (!Number.isFinite(parsedTipNum) || parsedTipNum < 0 || parsedTipNum > MAX_TIP_USD) {
      return quoteError(
        `Propina inválida. Debe ser un número entre $0 y $${MAX_TIP_USD}.`,
        400,
        'VALIDATION_ERROR',
        { retryable: false }
      )
    }

    // Validar fecha programada futura si se proporcionó scheduledFor
    let scheduleEvalNow = new Date()
    if (scheduledFor !== undefined && scheduledFor !== null && String(scheduledFor).trim() !== '') {
      const parsedScheduled = new Date(String(scheduledFor))
      if (Number.isNaN(parsedScheduled.getTime()) || parsedScheduled.getTime() < Date.now() - 60_000) {
        return quoteError(
          lang === 'es'
            ? 'La hora programada de entrega/recolección no es válida o ya pasó.'
            : 'The requested scheduled order time is invalid or in the past.',
          400,
          'VALIDATION_ERROR',
          { retryable: false }
        )
      }
      scheduleEvalNow = parsedScheduled
    }

    const evalDateLA = getCaliforniaBusinessDate(scheduleEvalNow)
    const specialFrom = new Date(`${evalDateLA}T12:00:00Z`)
    specialFrom.setUTCDate(specialFrom.getUTCDate() - 1)
    const specialTo = new Date(`${evalDateLA}T12:00:00Z`)
    specialTo.setUTCDate(specialTo.getUTCDate() + 10)

    const [{ data: store, error: storeErr }, { data: specialHoursRows }] = await Promise.all([
      supabaseAdmin
        .from('stores')
        .select('id, name, address, phone, external_id, opening_time, closing_time, weekly_hours')
        .eq('id', storeId)
        .eq('is_active', true)
        .single(),
      supabaseAdmin
        .from('phone_special_hours')
        .select('store_id, event_date, holiday_name, is_closed, open_time, close_time')
        .gte('event_date', specialFrom.toISOString().slice(0, 10))
        .lte('event_date', specialTo.toISOString().slice(0, 10))
        .or(`store_id.is.null,store_id.eq.${storeId}`)
        .limit(40),
    ])

    if (storeErr || !store) {
      return quoteError(
        `Sucursal #${storeId} no encontrada`,
        404,
        'VALIDATION_ERROR',
        { retryable: false }
      )
    }

    // Validar horario de operación real (stores.weekly_hours + phone_special_hours + 7 festivos oficiales)
    const storeOpenStatus = evaluateStoreSleepWakeStatus({
      storeId: store.id,
      weeklyHours: store.weekly_hours,
      openingTime: store.opening_time,
      closingTime: store.closing_time,
      specialHours: (specialHoursRows || []) as SpecialHourOverrideRow[],
      now: scheduleEvalNow,
    })

    if (!storeOpenStatus.isOpenNow) {
      const storeLabel = formatCustomerStoreName(store, lang) || store.name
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

      return quoteError(
        closedMsg,
        409,
        storeOpenStatus.isHoliday ? 'STORE_CLOSED_HOLIDAY' : 'STORE_CLOSED',
        { retryable: false }
      )
    }

    const normalizedInputItems = items.map((reqItem) => ({
      guid: String(reqItem?.guid || reqItem?.itemGuid || '').trim(),
      qty: Number(reqItem?.qty ?? reqItem?.quantity ?? 0),
      modifiers: Array.isArray(reqItem?.modifiers) ? reqItem.modifiers : [],
      specialInstructions:
        typeof reqItem?.specialInstructions === 'string'
          ? reqItem.specialInstructions.trim().slice(0, 200)
          : undefined,
    }))

    for (const reqItem of normalizedInputItems) {
      if (!reqItem.guid || !UUID_REGEX.test(String(reqItem.guid))) {
        return quoteError(
          `GUID de artículo inválido: "${String(reqItem.guid).slice(0, 60)}"`,
          400,
          'VALIDATION_ERROR',
          { retryable: false }
        )
      }
      if (!Number.isInteger(reqItem.qty) || reqItem.qty <= 0 || reqItem.qty > 99) {
        return quoteError(
          `Cantidad inválida para el artículo ${reqItem.guid}. Debe ser un entero entre 1 y 99.`,
          400,
          'VALIDATION_ERROR',
          { retryable: false }
        )
      }
    }

    const itemGuids = Array.from(new Set(normalizedInputItems.map((i) => i.guid)))

    const { data: menuRows, error: menuErr } = await supabaseAdmin
      .from('app_menu_cache')
      .select('toast_item_guid, name, price, is_available, modifier_groups_json')
      .eq('store_id', storeId)
      .in('toast_item_guid', itemGuids)

    if (menuErr) {
      return quoteError(
        'Error consultando catálogo de menú de la sucursal',
        500,
        'BACKEND_UNAVAILABLE',
        { retryable: true }
      )
    }

    const menuItemMap = new Map<
      string,
      {
        menuItemV3: ToastMenuItemV3
        groupsMap: Record<string, ToastModifierGroupV3>
      }
    >()

    for (const row of menuRows || []) {
      const rawGroups = Array.isArray(row.modifier_groups_json)
        ? row.modifier_groups_json
        : []
      const groupsMap: Record<string, ToastModifierGroupV3> = {}
      const groupGuids: string[] = []

      for (const grp of rawGroups) {
        if (!grp || !grp.guid || !grp.name) continue
        const minSel = Number(grp.minSelections ?? 0)
        const maxSel = Number(grp.maxSelections ?? 10)
        groupsMap[grp.guid] = {
          guid: String(grp.guid),
          name: String(grp.name),
          minSelections: minSel,
          maxSelections: maxSel,
          required: minSel > 0 || Boolean(grp.required),
          isMultiSelect: maxSel > 1,
          options: (Array.isArray(grp.options) ? grp.options : []).map(
            (opt: { guid?: string; name?: string; price?: number }) => ({
              guid: String(opt.guid || ''),
              name: String(opt.name || ''),
              price: Number(opt.price || 0),
              isAvailable: true,
              isDefault: false,
            })
          ),
        }
        groupGuids.push(String(grp.guid))
      }

      menuItemMap.set(row.toast_item_guid, {
        menuItemV3: {
          guid: row.toast_item_guid,
          name: row.name,
          description: null,
          basePrice: Number(row.price),
          imageUrl: null,
          isAvailable: Boolean(row.is_available),
          visibility: ['PICKUP', 'DELIVERY'],
          modifierGroupGuids: groupGuids,
        },
        groupsMap,
      })
    }

    let catalogSubtotal = 0
    const validatedItems: Array<{
      guid: string
      name: string
      qty: number
      basePrice: number
      modifiers: Array<{
        guid: string
        optionGroupGuid: string
        name: string
        price: number
      }>
      unitPrice: number
      lineTotal: number
      specialInstructions?: string
    }> = []

    for (const reqItem of normalizedInputItems) {
      const entry = menuItemMap.get(reqItem.guid)
      if (!entry) {
        return quoteError(
          `El artículo ${reqItem.guid} no existe en el menú de ${formatCustomerStoreName(store, 'es')}`,
          400,
          'VALIDATION_ERROR',
          { retryable: false }
        )
      }

      const validation = validateCartLineAgainstMenuV3(
        entry.menuItemV3,
        entry.groupsMap,
        (reqItem.modifiers || []).map((m) => ({
          optionGuid: m.guid,
          groupGuid: m.optionGroupGuid,
        })),
        channel,
        reqItem.qty
      )

      if (!validation.valid || !validation.resolvedItem) {
        return quoteError(
          validation.errors[0] || 'Selección de modificadores inválida',
          400,
          validation.code || 'VALIDATION_ERROR',
          { retryable: false }
        )
      }

      catalogSubtotal += validation.resolvedItem.lineTotal
      validatedItems.push({
        guid: validation.resolvedItem.guid,
        name: validation.resolvedItem.name,
        qty: reqItem.qty,
        basePrice: validation.resolvedItem.basePrice,
        modifiers: validation.resolvedItem.modifiers,
        unitPrice: validation.resolvedItem.unitPrice,
        lineTotal: validation.resolvedItem.lineTotal,
        specialInstructions: reqItem.specialInstructions || undefined,
      })
    }

    catalogSubtotal = Math.round(catalogSubtotal * 100) / 100
    const requestedTip = Math.round(parsedTipNum * 100) / 100
    const resolvedPickupMethod =
      channel === 'DELIVERY'
        ? 'delivery'
        : pickupSubType === 'CURBSIDE'
        ? 'curbside'
        : 'in_store'

    const cartHash = computeCartHash({
      storeId,
      channel,
      pickupMethod: resolvedPickupMethod,
      items: validatedItems.map((i) => ({
        guid: i.guid,
        qty: i.qty,
        modifiers: i.modifiers.map((m) => ({
          guid: m.guid,
          optionGroupGuid: m.optionGroupGuid,
        })),
      })),
      tipAmount: requestedTip,
      zipCode: channel === 'DELIVERY' ? deliveryAddress?.zipCode : null,
    })

    const toastSelections = validatedItems.map((i, idx) => ({
      itemGuid: i.guid,
      quantity: i.qty,
      externalId: `quote:${cartHash.slice(0, 12)}:line:${idx}`,
      modifiers: i.modifiers.map((m, modIdx) => ({
        guid: m.guid,
        optionGroupGuid: m.optionGroupGuid,
        quantity: 1,
        externalId: `quote:${cartHash.slice(0, 12)}:line:${idx}:mod:${modIdx}`,
      })),
    }))

    const toastPricesResp = await calculateToastPrices(store.external_id, {
      channel,
      selections: toastSelections,
      tipAmount: requestedTip,
      orderExternalId: `quote:${cartHash.slice(0, 16)}`,
      deliveryAddress:
        channel === 'DELIVERY' && deliveryAddress ? deliveryAddress : undefined,
    })

    // Caso 1: Toast POS devuelve HTTP 403 / code 10010 (TOAST_SCOPE_BLOCKED)
    if (!toastPricesResp.ok && toastPricesResp.status === 'BLOCKED_EXTERNALLY') {
      return jsonOk({
        ok: false,
        code: 'TOAST_SCOPE_BLOCKED',
        quoteId: null,
        priceSource: 'blocked_external',
        requestId: toastPricesResp.requestId,
        retryable: false,
        toastStatus: toastPricesResp.blocked,
        store: {
          id: store.id,
          name: formatCustomerStoreName(store, 'en'),
          crossStreets: getCustomerStoreCrossStreets(store, 'en'),
          address: store.address,
          phone: store.phone,
        },
        channel,
        pickupSubType: channel === 'PICKUP' ? pickupSubType : null,
        items: validatedItems,
        estimatedReference: {
          catalogSubtotal,
          tipAmount: requestedTip,
          currency: 'USD',
          nonPayableEstimate: true,
          disclaimer:
            lang === 'es'
              ? 'Subtotal estimado según el menú de la sucursal. Los impuestos y el total final se confirman al completar tu pedido en el portal oficial.'
              : 'Estimated branch menu subtotal. Final taxes and order total are confirmed before authorizing payment at the official branch portal.',
        },
      })
    }

    // Caso 2: Error técnico / timeout en Toast API
    if (!toastPricesResp.ok) {
      return quoteError(
        toastPricesResp.error ||
          'No se pudo obtener el cálculo de precios desde Toast POS.',
        toastPricesResp.httpStatus >= 500 ? 502 : 422,
        toastPricesResp.code || 'TOAST_API_ERROR',
        {
          requestId: toastPricesResp.requestId,
          retryable: toastPricesResp.retryable,
        }
      )
    }

    // Caso 3: Toast /orders/v2/prices respondió con cálculo autoritativo
    // Para persistir una cotización pagable en app_quotes exigimos sesión autenticada
    const authResult = toastPricesResp.result
    const authenticatedUserId = isAuthSuccess(authUser) ? authUser.userId : null
    if (!authenticatedUserId) {
      return quoteError(
        lang === 'es'
          ? 'Inicia sesión para generar una cotización oficial de compra.'
          : 'Please sign in to create an authoritative order quote.',
        401,
        'AUTH_REQUIRED',
        { retryable: false }
      )
    }

    try {
      await supabaseAdmin
        .from('app_quotes')
        .update({ status: 'EXPIRED' })
        .eq('user_id', authenticatedUserId)
        .eq('store_id', storeId)
        .eq('status', 'OPEN')
    } catch (expireErr) {
      console.warn('[mobile/order/quote] Error expirando quotes previas:', expireErr)
    }

    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString()

    // Verificar si el usuario autenticado ya tiene fila en app_users (sin inventar datos falsos)
    const { data: existingProfile } = await supabaseAdmin
      .from('app_users')
      .select('id')
      .eq('id', authenticatedUserId)
      .maybeSingle()

    const validAppUserId = existingProfile?.id || null

    const { data: savedQuote, error: quoteInsertErr } = await supabaseAdmin
      .from('app_quotes')
      .insert({
        user_id: validAppUserId,
        store_id: storeId,
        channel,
        pickup_method: resolvedPickupMethod,
        delivery_address:
          channel === 'DELIVERY' && deliveryAddress ? deliveryAddress : null,
        items_json: validatedItems,
        subtotal: authResult.subtotal,
        tax_rate: 0,
        tax_amount: authResult.taxTotal,
        delivery_fee: authResult.deliveryFee,
        tip_amount: authResult.tipTotal,
        discount_amount: authResult.discountTotal,
        total_amount: authResult.totalAmount,
        currency: 'USD',
        price_version: 'v2',
        cart_hash: cartHash,
        price_source: 'toast_prices',
        status: 'OPEN',
        expires_at: expiresAt,
      })
      .select('id, expires_at')
      .single()

    if (quoteInsertErr || !savedQuote) {
      console.error('❌ [mobile/order/quote] Error guardando quote:', quoteInsertErr)
      return quoteError(
        'No se pudo registrar la cotización autoritativa en base de datos.',
        500,
        'BACKEND_UNAVAILABLE',
        { retryable: true }
      )
    }

    const prepTimePolicy = evaluateBulkPrepTimePolicy(
      validatedItems.map((it) => ({ name: it.name, qty: it.qty })),
      channel === 'DELIVERY' ? 'DELIVERY' : 'PICKUP',
      { subtotalUsd: authResult.subtotal }
    )

    return jsonOk({
      ok: true,
      quoteId: savedQuote.id,
      priceSource: 'toast_prices',
      requestId: toastPricesResp.requestId,
      retryable: false,
      store: {
        id: store.id,
        name: formatCustomerStoreName(store, 'en'),
        crossStreets: getCustomerStoreCrossStreets(store, 'en'),
        address: store.address,
        phone: store.phone,
      },
      channel,
      pickupSubType: channel === 'PICKUP' ? pickupSubType : null,
      items: validatedItems,
      prepTimePolicy: {
        estimatedPrepMinutes: prepTimePolicy.estimatedPrepMinutes,
        driverDispatchHoldMinutes: prepTimePolicy.driverDispatchHoldMinutes,
        requiresExtendedPrep: prepTimePolicy.requiresExtendedPrep,
        bulkOllasQty: prepTimePolicy.bulkOllasQty,
        bulkOllasTotalOz: prepTimePolicy.bulkOllasTotalOz,
        reasonCode: prepTimePolicy.reasonCode,
        message: lang === 'es' ? prepTimePolicy.warningEs : prepTimePolicy.warningEn,
      },
      financials: {
        subtotal: authResult.subtotal,
        taxAmount: authResult.taxTotal,
        serviceChargeTotal: authResult.serviceChargeTotal,
        deliveryFee: authResult.deliveryFee,
        tipAmount: authResult.tipTotal,
        discountAmount: authResult.discountTotal,
        totalAmount: authResult.totalAmount,
        currency: 'USD',
      },
      cartHash,
      expiresAt: savedQuote.expires_at,
    })
  } catch (err) {
    console.error('❌ [mobile/order/quote] Error:', err)
    return quoteError(
      'Error interno al calcular cotización',
      500,
      'BACKEND_UNAVAILABLE',
      { retryable: true }
    )
  }
}

export async function OPTIONS(): Promise<NextResponse> {
  return corsResponse()
}
