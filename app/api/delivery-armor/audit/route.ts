/**
 * @module app/api/delivery-armor/audit/route
 * @description Endpoint de mutación para registrar cuatro controles rápidos, evidencia según riesgo y la liberación validada al chofer.
 *
 * @businessRules
 *   - Prohíbe columnas generadas en payloads de mutación.
 *   - Valida que el colaborador tenga un registro de RONOS válido.
 *   - Bloqueo por sesión: `POST`, `PUT` y `PATCH` exigen `authorizeDeliveryArmorStoreRequest` para garantizar que un manager/asistente solo pueda mutar órdenes de su sucursal asignada.
 *   - POST: Guarda progreso de empaque y fotos.
 *   - PUT: Registra la entrega final al chofer con PIN de RONOS del colaborador.
 *
 * @dataFlow
 *   Client Tablet -> POST / PUT / PATCH -> authorizeDeliveryArmorStoreRequest() -> saveAuditProgress() / confirmHandoffToDriver() -> delivery_packing_audits -> Response JSON.
 */

import { NextRequest, NextResponse } from 'next/server'
import { saveAuditProgress, confirmHandoffToDriver, reopenDeliveredAudit, undoPackingAudit } from '@/lib/delivery-armor'
import { authorizeDeliveryArmorStoreRequest } from '@/lib/delivery-armor-auth'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

/**
 * Clasifica errores esperados de negocio/validación en 400/401/409 para que nunca se reporten como HTTP 500 en Vercel.
 */
function resolveAuditErrorStatus(rawMsg: string): number {
  const msg = String(rawMsg || '')
  if (
    msg.startsWith('SESSION_REPLACED:') ||
    msg === 'SESSION_EXPIRED' ||
    msg.startsWith('DELIVERY_CONFLICT:') ||
    /ya fue liberada|ya fue entregada|duplicate key|unique constraint/i.test(msg)
  ) {
    return 409
  }
  if (
    /pin incorrecto|pin no válido|pin inválido|no fue posible validar al colaborador en ronos|no se encontró ningún colaborador|no está activo en ronos|no pertenece a la sucursal|acceso denegado/i.test(msg)
  ) {
    return 401
  }
  if (
    /faltan campos|es inválida|no coincide|debe concluirse|debe observarse|primero debes concluir|no está confirmada|se requiere el pin/i.test(msg)
  ) {
    return 400
  }
  return 500
}

function cleanAuditErrorMessage(rawMsg: string, fallback: string): string {
  const msg = String(rawMsg || '').trim()
  if (!msg) return fallback
  return msg.replace(/^DELIVERY_CONFLICT:\s*/i, '')
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json()
    const {
      storeId,
      store_id,
      toastOrderGuid,
      order_guid,
      toastDisplayNumber,
      ticket_number,
      platform,
      diningOptionGuid,
      diningOptionName,
      dining_option_name,
      customerName,
      customer_name,
      orderOpenedAt,
      opened_at,
      itemsJson,
      items_ordered,
      matchedItems,
      matchCompleted,
      photoOpenUrl,
      photo_open_content_url,
      photoSealedUrl,
      photo_sealed_bag_url,
      packerRonosUserId,
      packer_employee_id,
      packerRonosName,
      packer_name,
      packerPin,
      packer_pin,
      sessionToken,
      session_token,
      quickChecks,
      quick_checks,
      expectedBagCount,
      expected_bag_count,
      confirmedBagCount,
      confirmed_bag_count,
      cateringBoxCount,
      catering_box_count,
      riskLevel,
      risk_level,
      riskReasons,
      risk_reasons,
      evidencePolicy,
      evidence_policy
    } = body

    const targetStoreId = Number(storeId || store_id)
    const targetOrderGuid = toastOrderGuid || order_guid
    const targetItems = itemsJson || items_ordered

    if (!targetStoreId || !targetOrderGuid || !targetItems) {
      return NextResponse.json({
        ok: false,
        error: 'Faltan campos obligatorios (storeId, toastOrderGuid, itemsJson).'
      }, { status: 400 })
    }

    const scopeAuth = await authorizeDeliveryArmorStoreRequest(req, targetStoreId)
    if (!scopeAuth.ok) {
      return scopeAuth.response
    }

    const rawExpectedBags = expectedBagCount ?? expected_bag_count
    const rawConfirmedBags = confirmedBagCount ?? confirmed_bag_count
    const rawCateringBoxes = cateringBoxCount ?? catering_box_count
    const parsedCateringBoxes = rawCateringBoxes !== undefined && rawCateringBoxes !== null ? Number(rawCateringBoxes) : 0
    const parsedExpectedBags =
      rawExpectedBags !== undefined && rawExpectedBags !== null ? Number(rawExpectedBags) : parsedCateringBoxes > 0 ? 0 : 1
    const parsedConfirmedBags =
      rawConfirmedBags !== undefined && rawConfirmedBags !== null ? Number(rawConfirmedBags) : parsedExpectedBags

    const audit = await saveAuditProgress({
      storeId: targetStoreId,
      toastOrderGuid: targetOrderGuid,
      toastDisplayNumber: String(toastDisplayNumber || ticket_number || 'S/N'),
      platform: platform || 'OTHER',
      diningOptionGuid,
      diningOptionName: diningOptionName || dining_option_name,
      customerName: customerName || customer_name,
      orderOpenedAt: orderOpenedAt || opened_at,
      itemsJson: targetItems,
      matchedItems: Array.isArray(matchedItems) ? matchedItems : [],
      matchCompleted: matchCompleted !== undefined ? !!matchCompleted : (!!photoOpenUrl && !!photoSealedUrl),
      photoOpenUrl: photoOpenUrl || photo_open_content_url,
      photoSealedUrl: photoSealedUrl || photo_sealed_bag_url,
      packerRonosUserId: packerRonosUserId || packer_employee_id ? Number(packerRonosUserId || packer_employee_id) : undefined,
      packerRonosName: packerRonosName || packer_name,
      packerPin: packerPin || packer_pin,
      sessionToken: sessionToken || session_token || undefined,
      quickChecks: quickChecks || quick_checks || {},
      expectedBagCount: parsedExpectedBags,
      confirmedBagCount: parsedConfirmedBags,
      cateringBoxCount: parsedCateringBoxes,
      riskLevel: riskLevel || risk_level || 'NORMAL',
      riskReasons: Array.isArray(riskReasons || risk_reasons) ? (riskReasons || risk_reasons) : [],
      evidencePolicy: evidencePolicy || evidence_policy || 'NONE'
    })

    return NextResponse.json({
      ok: true,
      audit
    })
  } catch (err: any) {
    const msg = String(err?.message || '')
    const status = resolveAuditErrorStatus(msg)
    if (status >= 500) console.error('Error en POST /api/delivery-armor/audit:', err)
    return NextResponse.json({
      ok: false,
      error: cleanAuditErrorMessage(msg, 'Error al guardar progreso de auditoría')
    }, { status })
  }
}

export async function PUT(req: NextRequest) {
  try {
    const body = await req.json()
    const {
      toastOrderGuid,
      order_guid,
      storeId,
      store_id,
      handedByRonosUserId,
      handedByRonosName,
      handedPin,
      handoff_pin,
      sessionToken,
      session_token,
      driverName,
      courier_name,
      driverConfirmed,
      courier_verified,
      verificationMethod,
      verification_method,
      courierOrderReference,
      courier_order_reference,
      livePickupConfirmed,
      live_pickup_confirmed
    } = body

    const targetOrderGuid = toastOrderGuid || order_guid
    const targetPin = String(handedPin || handoff_pin || '').trim()
    const targetStoreId = Number(storeId || store_id)

    if (!targetOrderGuid || !targetPin || !targetStoreId) {
      return NextResponse.json({
        ok: false,
        error: 'Faltan campos obligatorios para entrega al chofer (orderGuid, PIN).'
      }, { status: 400 })
    }

    const scopeAuth = await authorizeDeliveryArmorStoreRequest(req, targetStoreId)
    if (!scopeAuth.ok) {
      return scopeAuth.response
    }

    const targetMethod = verificationMethod || verification_method
    if (!['DOORDASH_QR', 'PLATFORM_ORDER_ID', 'APP_ORDER_SCREEN'].includes(targetMethod)) {
      return NextResponse.json({ ok: false, error: 'Método de verificación del chofer inválido.' }, { status: 400 })
    }

    const audit = await confirmHandoffToDriver({
      toastOrderGuid: targetOrderGuid,
      storeId: targetStoreId,
      handedByRonosUserId: Number(handedByRonosUserId || 0),
      handedByRonosName: handedByRonosName || 'Colaborador',
      handedPin: targetPin,
      sessionToken: sessionToken || session_token || undefined,
      driverName: driverName || courier_name,
      driverConfirmed: driverConfirmed !== undefined ? !!driverConfirmed : !!courier_verified,
      verificationMethod: targetMethod as 'DOORDASH_QR' | 'PLATFORM_ORDER_ID' | 'APP_ORDER_SCREEN',
      courierOrderReference: String(courierOrderReference || courier_order_reference || ''),
      livePickupConfirmed: livePickupConfirmed !== undefined ? !!livePickupConfirmed : !!live_pickup_confirmed
    })

    return NextResponse.json({
      ok: true,
      audit
    })
  } catch (err: any) {
    const msg = String(err?.message || '')
    const status = resolveAuditErrorStatus(msg)
    if (status >= 500) console.error('Error en PUT /api/delivery-armor/audit:', err)
    return NextResponse.json({
      ok: false,
      error: cleanAuditErrorMessage(msg, 'Error al registrar entrega al chofer')
    }, { status })
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const body = await req.json()
    const targetOrderGuid = body?.toastOrderGuid || body?.order_guid
    const targetStoreId = Number(body?.storeId || body?.store_id)
    const targetPin = String(body?.pin || body?.packer_pin || body?.handoff_pin || '').trim()
    const targetToken = body?.sessionToken || body?.session_token || undefined
    const action = String(body?.action || 'REOPEN_DELIVERED').toUpperCase()

    if (!targetOrderGuid || !targetStoreId || !targetPin) {
      return NextResponse.json({
        ok: false,
        error: 'Faltan campos obligatorios para actualizar la orden (orderGuid, storeId, PIN).'
      }, { status: 400 })
    }

    const scopeAuth = await authorizeDeliveryArmorStoreRequest(req, targetStoreId)
    if (!scopeAuth.ok) {
      return scopeAuth.response
    }

    if (action === 'UNDO_PACKING') {
      await undoPackingAudit({
        toastOrderGuid: targetOrderGuid,
        storeId: targetStoreId,
        pin: targetPin,
        sessionToken: targetToken
      })
      return NextResponse.json({
        ok: true,
        undone: true
      })
    }

    const audit = await reopenDeliveredAudit({
      toastOrderGuid: targetOrderGuid,
      storeId: targetStoreId,
      pin: targetPin,
      sessionToken: targetToken
    })

    return NextResponse.json({
      ok: true,
      audit
    })
  } catch (err: any) {
    const msg = String(err?.message || '')
    const status = resolveAuditErrorStatus(msg)
    if (status >= 500) console.error('Error en PATCH /api/delivery-armor/audit:', err)
    return NextResponse.json({
      ok: false,
      error: cleanAuditErrorMessage(msg, 'Error al reabrir la orden')
    }, { status })
  }
}
