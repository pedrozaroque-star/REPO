/**
 * @module app/api/delivery-armor/orders/route
 * @description Endpoint para consultar órdenes de entrega y para llevar (Off-Premise) de Toast en tiempo real.
 *   - Integra Toast API v2 con mapeo dinámico de Dining Options (DoorDash, Uber Eats, Grubhub, Toast Online, Curbside, Takeout).
 *   - Devuelve el desglose completo de productos, modificadores y bebidas de alto riesgo.
 *   - Cruza el estado actual de cada pedido con la tabla delivery_packing_audits en Supabase.
 *
 * @businessRules
 *   - Solo procesa órdenes off-premise (excluye comedor Dine-In tradicional).
 *   - Respeta el día laboral de 6:00 AM a 5:59 AM del día siguiente.
 *   - Habilitado para las 15 sucursales de Tacos Gavilan.
 *   - Bloqueo por sesión: valida sesión staff (`authorizeDeliveryArmorStoreRequest`) y restringe a `manager`/`asistente` estrictamente a su sucursal asignada (`HTTP 403` si solicitan otra tienda).
 *
 * @dataFlow
 *   Client Tablet/Admin -> GET /api/delivery-armor/orders?storeId=6 -> authorizeDeliveryArmorStoreRequest() -> fetchOffPremiseOrders() -> Toast API + Supabase -> Response JSON.
 * @notes
 *   - 2026-11-19 (Paquete 2A): Eliminada llamada de fondo `syncStoreRonosRoster` del polling de `/orders`; la sincronización viva de RONOS permanece exclusiva de `verifyRonosPin()`.
 *   - 2026-12-09: Blindaje de alcance por sucursal en servidor; `includeSimulator=1` restringido a roles globales.
 */

import { NextRequest, NextResponse } from 'next/server'
import { fetchOffPremiseOrders, getActiveStorePinSession } from '@/lib/delivery-armor'
import { listDeliveryArmorPhoneNotes } from '@/lib/delivery-armor-phone-notes'
import { authorizeDeliveryArmorStoreRequest } from '@/lib/delivery-armor-auth'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url)
    const rawStoreIdParam = searchParams.get('storeId')
    const parsedStoreId = rawStoreIdParam ? parseInt(rawStoreIdParam, 10) : NaN
    if (rawStoreIdParam !== null && (isNaN(parsedStoreId) || parsedStoreId <= 0)) {
      return NextResponse.json({ ok: false, error: 'Parámetro storeId inválido.' }, { status: 400 })
    }

    const auth = await authorizeDeliveryArmorStoreRequest(
      req,
      Number.isInteger(parsedStoreId) && parsedStoreId > 0 ? parsedStoreId : undefined
    )
    if (!auth.ok) {
      return auth.response
    }

    const storeId = auth.effectiveStoreId
    const businessDate = searchParams.get('businessDate') || undefined
    const includeSimulator = auth.isGlobalRole && searchParams.get('includeSimulator') === '1'

    const [result, activeSession, phoneNotes] = await Promise.all([
      fetchOffPremiseOrders(storeId, businessDate),
      getActiveStorePinSession(storeId),
      listDeliveryArmorPhoneNotes(storeId, { businessDate, includeSimulator })
    ])

    return NextResponse.json({
      ok: true,
      storeId,
      storeName: result.storeName,
      businessDate: result.businessDate,
      orders: result.orders,
      totalOrders: result.orders.length,
      activeSession,
      phoneNotes
    })
  } catch (err: any) {
    console.error('Error en /api/delivery-armor/orders:', err)
    return NextResponse.json({
      ok: false,
      error: err?.message || 'Error al obtener órdenes de Toast'
    }, { status: 500 })
  }
}
