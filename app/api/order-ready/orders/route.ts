/**
 * @module api/order-ready/orders
 * @description API endpoint for querying, creating, updating, and syncing active orders for the Order Ready Board and Voice Announcer.
 * 
 * @businessRules
 * - **Dining Options Filtering**: Clasifica las órdenes en 'FOR_HERE', 'TOGO', 'DELIVERY', y 'DRIVE_THRU'. Solo For Here y To Go activan anuncios por altavoz de forma predeterminada para evitar saturar el comedor con órdenes de delivery.
 * - **Persistencia y Estado**: Las órdenes en preparación se registran como 'IN_PROGRESS'. Al completarse en KDS o recibir evento de 'READY_FOR_PICKUP', pasan a 'READY' con `ready_at = now()` y `announced = false`.
 * - **Control de Anuncios**: El campo `announced` evita repetición de voz en las bocinas del restaurante.
 * - **Asignación de Tienda**: Soporta filtro por código de tienda (ej. 'LYNWOOD') o UUID externo de Toast.
 * 
 * @dataFlow
 * - Client / TV / Tablet (Realtime / Visual Poll) -> GET /api/order-ready/orders?storeCode=LYNWOOD&syncToast=false -> Solo lectura en Supabase (order_ready_announcements) -> Client Display
 * - Client / TV / Tablet (Sync Explícito KDS) -> GET /api/order-ready/orders?storeCode=LYNWOOD&syncToast=true -> syncStoreFromToast() + lectura en Supabase -> Client Display
 * - Client / POS / Webhook -> POST /api/order-ready/orders -> Inserta o actualiza orden -> Supabase Realtime -> Audio Announcer
 * 
 * @notes
 * - Soporta sincronización explícita con Toast API (/orders/v2/ordersBulk) únicamente cuando se solicita `syncToast=true` (o `forceToast=true`).
 * - FIX (2026-10-22):
 *   1. Separación estricta entre lectura de BD (`syncToast=false`) y sincronización Toast (`syncToast=true`) para romper el ciclo infinito Realtime -> fetch -> syncToast -> UPDATE -> Realtime.
 *   2. Manejo idempotente de actualizaciones no-op suprimidas por el trigger `trg_suppress_noop_order_ready_update` en `POST` y `PATCH` usando `.maybeSingle()` y recuperando la fila completa existente de BD sin devolver jamás errores 500/PGRST116 ni objetos sintéticos incompletos.
 * - FIX (2026-10-06): el doble tap del expediter NO genera webhook en Toast. El flujo explícito `syncToast=true` dispara `syncStoreFromToast()`
 *   (lib/order-ready-sync.ts, con lease distribuido y throttle 5 s por tienda) que lee `selections[].fulfillmentStatus` y marca READY con la hora real del bump.
 * - ACCESO POR TIENDA (2026-10-06): GET/POST/PATCH exigen sesión y validan la tienda con lib/order-ready-access.ts
 *   (admin = todas, supervisor = su alcance, manager/asistente = solo su tienda). 401 sin sesión, 403 fuera de alcance.
 * - FIX (2026-11-09, Paridad 1:1 con Toast KDS): `inProgressOrders` se devuelve ordenado con `compareOrdersKdsFifo` (`created_at` ascendente + desempate por número de orden) para coincidir exactamente con la fila FIFO de pantallas KDS.
 * - OPTIMIZACIÓN PAYLOAD & DB (2026-11-19):
 *   1. Eliminada clave redundante `allOrders` de la respuesta JSON (cero consumidores en el repositorio; reduce ~50% de transferencia).
 *   2. Reemplazado `.select('*')` por lista explícita de las 15 columnas requeridas (`ORDER_READY_SELECT_COLUMNS`).
 *   3. Nuevo parámetro opcional `?view=prep` (usado por `/inventory/preparador`): omite la consulta secundaria `beverageCalls` y excluye `readyOrders`/`beverageCalls` de la respuesta, manteniendo 100% intacta la respuesta por defecto para `/order-ready-board`.
 * - BLINDAJE TV PÚBLICO & TOAST API (2026-11-21): Cuando `!access` (modo TV público sin cookie `teg_token`), se ignora `forceToast=true` para proteger Toast API contra ráfagas, se enmascara `customer_name` a nombre + inicial (`"Carlos R."`) y se omiten `items_summary`/`order_guid` internos.
 * - DISMISS SILENCIOSO DE ÓRDENES FANTASMA (2026-12-02, Slauson #147): `PATCH` soporta `silentDismiss: true` con `status: 'READY'`, asignando `ready_at = now()` y `announced = true` SIN tocar `announced_at` (cero anuncio por bocina), usando columnas escalares explícitas (`ORDER_READY_SELECT_COLUMNS`).
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { syncStoreFromToast, STORE_GUID_BY_CODE, isDrinkOrDessertOnlyOrder, areOrderItemsSummariesEqual, compareOrdersKdsFifo } from '@/lib/order-ready-sync'
import { getOrderReadyAccess, canAccessStore } from '@/lib/order-ready-access'
import { getCaliforniaBusinessDate, getBusinessDayStartMs, getCaliforniaShift } from '@/lib/business-date'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const ORDER_READY_SELECT_COLUMNS =
  'id, created_at, business_date, store_id, store_code, store_name, order_number, order_guid, dining_option, customer_name, status, ready_at, announced, announced_at, items_summary'

function maskPublicCustomerName(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  // Remover teléfonos o correos accidentales del nombre público en pantalla TV
  const stripped = raw
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '')
    .replace(/\+?\d[\d\s().-]{6,}\d/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!stripped) return null
  const parts = stripped.split(' ').filter(Boolean)
  if (parts.length === 1) return parts[0].slice(0, 24)
  const firstName = parts[0].slice(0, 24)
  const secondClean = parts[1].replace(/^[^A-Za-zÀ-ÿ0-9]+/, '')
  const initial = secondClean ? secondClean.charAt(0).toUpperCase() : ''
  return initial ? `${firstName} ${initial}.` : firstName
}

function sanitizeOrderForPublicTv(order: any) {
  return {
    ...order,
    customer_name: maskPublicCustomerName(order.customer_name),
    items_summary: null,
    order_guid: null,
  }
}

interface OrderPayload {
  storeCode?: string
  storeId?: string
  storeName?: string
  orderNumber: string
  orderGuid?: string
  diningOption?: 'FOR_HERE' | 'TOGO' | 'DELIVERY' | 'DRIVE_THRU' | string
  customerName?: string
  status?: 'IN_PROGRESS' | 'READY' | 'COMPLETED'
  itemsSummary?: string
}

// GET: Consultar órdenes activas (en preparación y listas)
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const storeCode = (searchParams.get('storeCode') || searchParams.get('store') || 'LYNWOOD').toUpperCase()
    const isIsolatedTestStore =
      process.env.ALLOW_ORDER_READY_TEST_DB === 'true' && storeCode.startsWith('CODEX_ORDER_READY_TEST')

    const access = await getOrderReadyAccess(request)
    if (access) {
      if (!canAccessStore(access, storeCode) && !isIsolatedTestStore) {
        return NextResponse.json({ error: 'Sin acceso a esta tienda' }, { status: 403 })
      }
    } else if (!STORE_GUID_BY_CODE[storeCode] && !isIsolatedTestStore) {
      return NextResponse.json({ error: 'No autenticado' }, { status: 401 })
    }

    const syncToast = searchParams.get('syncToast') === 'true'
    // Nunca permitir forceToast=true sin sesión autenticada (impide saturar Toast API desde modo TV público)
    const forceToast = Boolean(access) && searchParams.get('forceToast') === 'true'
    const parsedMinutes = parseInt(searchParams.get('minutes') || '45', 10)
    const minutes = Number.isFinite(parsedMinutes) && parsedMinutes > 0 ? Math.min(parsedMinutes, 240) : 45
    const view = (searchParams.get('view') || '').trim().toLowerCase()
    const isPrepView = view === 'prep'

    // FASE 8: Separar lectura pura de BD (syncToast=false) del flujo explícito de sincronización Toast (syncToast=true).
    // Los callbacks de Realtime y reconexiones usan syncToast=false y NUNCA disparan llamadas a Toast.
    if (syncToast || forceToast) {
      await syncStoreFromToast(storeCode, forceToast)
    }

    const currentBusinessDate = getCaliforniaBusinessDate()
    const currentShift = getCaliforniaShift()
    const bDayStartMs = getBusinessDayStartMs()

    // El cutoff no debe retroceder antes del inicio de la jornada laboral de hoy (6:00 AM)
    const effectiveCutoff = new Date(Math.max(Date.now() - minutes * 60 * 1000, bDayStartMs)).toISOString()

    const fetchRows = () =>
      supabaseAdmin
        .from('order_ready_announcements')
        .select(ORDER_READY_SELECT_COLUMNS)
        .eq('store_code', storeCode)
        .eq('business_date', currentBusinessDate)
        .gte('created_at', effectiveCutoff)
        .in('status', ['IN_PROGRESS', 'READY'])
        .order('created_at', { ascending: false })

    const { data: orders, error } = await fetchRows()

    if (error) {
      console.error(`[GET /api/order-ready/orders] Error DB store=${storeCode}:`, error.message)
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    // Regla de Negocio Tacos Gavilan: El Order Ready Board es exclusivo para comedor (FOR_HERE) y para llevar (TOGO).
    // Se descartan por completo órdenes de Drive-Thru y Delivery de plataformas, así como registros centinela (CAFE/CHAMPURRADO/ORDEN_PENDIENTE).
    const isAllowedDining = (o: any) =>
      (o.dining_option === 'FOR_HERE' || o.dining_option === 'TOGO') &&
      o.order_number !== 'CAFE' &&
      o.order_number !== 'CHAMPURRADO' &&
      o.order_number !== 'ORDEN_PENDIENTE'
    const filteredOrders = (orders || []).filter(isAllowedDining)

    // Consultar TODOS los impulsos recientes (órdenes o Café/Champurrado de los últimos 45s) para Capa 4 de Redundancia (Polling Fallback),
    // garantizando que incluso si una orden tiene >45 min de creada o si syncStoreFromToast tardó >10s en la noche, el llamado nunca se pierda.
    // En vista `?view=prep` (/inventory/preparador) se omite esta consulta porque la tableta solo muestra órdenes en preparación.
    let beverageCalls: Array<{
      id: string
      store_code: string | null
      store_name: string | null
      order_number: string | null
      dining_option: string | null
      announced_at: string | null
    }> = []
    if (!isPrepView) {
      const recentBeverageCutoff = new Date(Date.now() - 45000).toISOString()
      const { data: bevData } = await supabaseAdmin
        .from('order_ready_announcements')
        .select('id, store_code, store_name, order_number, dining_option, announced_at')
        .eq('store_code', storeCode)
        .gte('announced_at', recentBeverageCutoff)
        .order('announced_at', { ascending: false })
        .limit(30)
      beverageCalls = bevData || []
    }

    // Regla de Negocio Tacos Gavilan: Las órdenes listas se retiran tras 20 minutos para mantener limpia la pantalla
    const nowMs = Date.now()
    const MAX_READY_AGE_MS = 20 * 60 * 1000 // 20 minutos
    const rawReady = (filteredOrders.filter(o => {
      if (o.status !== 'READY') return false
      const readyTime = o.ready_at ? Date.parse(o.ready_at) : Date.parse(o.created_at)
      return (nowMs - readyTime) <= MAX_READY_AGE_MS
    }) || []).sort(
      (a, b) => Date.parse(b.ready_at || b.created_at) - Date.parse(a.ready_at || a.created_at)
    )
    const rawInProgress = filteredOrders.filter(o => o.status === 'IN_PROGRESS') || []

    // Función de desduplicación por GUID y número de orden
    const dedupe = (list: any[]) => {
      const seenGuids = new Set<string>()
      const seenNums = new Set<string>()
      const res: any[] = []
      for (const item of list) {
        const guidKey = item.order_guid ? String(item.order_guid).trim() : null
        const numKey = `${item.store_code}_${item.business_date}_${item.order_number}`
        if (guidKey && seenGuids.has(guidKey)) continue
        if (seenNums.has(numKey)) continue
        if (guidKey) seenGuids.add(guidKey)
        seenNums.add(numKey)
        res.push(item)
      }
      return res
    }

    const readyOrders = dedupe(rawReady)
    const readyNums = new Set(readyOrders.map(o => `${o.store_code}_${o.business_date}_${o.order_number}`))
    // Orden FIFO estricto 1:1 con Toast KDS (las comandas disparadas primero a cocina van primero)
    const inProgressOrders = dedupe(rawInProgress)
      .filter(
        o => !readyNums.has(`${o.store_code}_${o.business_date}_${o.order_number}`) && !isDrinkOrDessertOnlyOrder(o.items_summary)
      )
      .sort(compareOrdersKdsFifo)

    const outputReadyOrders = access ? readyOrders : readyOrders.map(sanitizeOrderForPublicTv)
    const outputInProgressOrders = access ? inProgressOrders : inProgressOrders.map(sanitizeOrderForPublicTv)

    if (isPrepView) {
      return NextResponse.json({
        success: true,
        authenticated: Boolean(access),
        businessDate: currentBusinessDate,
        shift: currentShift,
        inProgressOrders: outputInProgressOrders
      })
    }

    return NextResponse.json({
      success: true,
      authenticated: Boolean(access),
      storeCode,
      businessDate: currentBusinessDate,
      shift: currentShift,
      counts: {
        total: filteredOrders.length,
        ready: outputReadyOrders.length,
        inProgress: outputInProgressOrders.length
      },
      readyOrders: outputReadyOrders,
      inProgressOrders: outputInProgressOrders,
      beverageCalls
    })
  } catch (err: any) {
    console.error('[GET /api/order-ready/orders] Excepción no controlada:', err?.message || err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}

// POST: Crear o actualizar una orden (ej. desde el KDS bridge, simulación o webhook)
export async function POST(request: Request) {
  try {
    const access = await getOrderReadyAccess(request)
    if (!access) return NextResponse.json({ error: 'No autenticado' }, { status: 401 })

    const body: OrderPayload = await request.json()

    if (!body.orderNumber) {
      return NextResponse.json({ error: 'orderNumber es obligatorio' }, { status: 400 })
    }

    const storeCode = (body.storeCode || 'LYNWOOD').toUpperCase()
    const isIsolatedTestStore =
      process.env.ALLOW_ORDER_READY_TEST_DB === 'true' && storeCode.startsWith('CODEX_ORDER_READY_TEST')
    if (!canAccessStore(access, storeCode) && !isIsolatedTestStore) {
      return NextResponse.json({ error: 'Sin acceso a esta tienda' }, { status: 403 })
    }
    const status = body.status || 'READY'
    const diningOption = (body.diningOption || 'TOGO').toUpperCase()
    // Regla de Negocio Tacos Gavilan: El Order Ready Board es exclusivo para FOR_HERE y TOGO
    if (diningOption !== 'FOR_HERE' && diningOption !== 'TOGO') {
      return NextResponse.json({
        success: true,
        action: 'ignored',
        reason: `Canal excluido del Order Ready Board (${diningOption})`
      })
    }
    const currentBusinessDate = getCaliforniaBusinessDate()

    // 1. Buscar si ya existe por order_guid (si viene) o por (store_code, business_date, order_number)
    let existing: any = null
    if (body.orderGuid) {
      const { data: byGuid } = await supabaseAdmin
        .from('order_ready_announcements')
        .select(ORDER_READY_SELECT_COLUMNS)
        .eq('order_guid', body.orderGuid)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      existing = byGuid
    }

    if (!existing) {
      const { data: byNum } = await supabaseAdmin
        .from('order_ready_announcements')
        .select(ORDER_READY_SELECT_COLUMNS)
        .eq('store_code', storeCode)
        .eq('business_date', currentBusinessDate)
        .eq('order_number', String(body.orderNumber))
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      existing = byNum
    }

    const now = new Date().toISOString()

    if (existing) {
      const updateData: any = {}
      if (existing.status !== status) {
        updateData.status = status
      }
      if (existing.dining_option !== diningOption) {
        updateData.dining_option = diningOption
      }
      const nextCustomerName = body.customerName !== undefined ? (body.customerName || null) : existing.customer_name
      if (existing.customer_name !== nextCustomerName) {
        updateData.customer_name = nextCustomerName
      }
      if (body.itemsSummary !== undefined) {
        const nextItems = body.itemsSummary || null
        if (!areOrderItemsSummariesEqual(existing.items_summary, nextItems)) {
          updateData.items_summary = nextItems
        }
      }
      if (body.orderGuid && !existing.order_guid) {
        updateData.order_guid = body.orderGuid
      }

      if (status === 'READY' && existing.status !== 'READY') {
        updateData.ready_at = now
        updateData.announced = false // Requiere nuevo anuncio por voz
      }

      if (Object.keys(updateData).length === 0) {
        return NextResponse.json({ success: true, order: existing, action: 'noop' })
      }

      const { data: updated, error: updateErr } = await supabaseAdmin
        .from('order_ready_announcements')
        .update(updateData)
        .eq('id', existing.id)
        .select(ORDER_READY_SELECT_COLUMNS)
        .maybeSingle()

      if (updateErr) {
        console.error(`[POST /api/order-ready/orders] Error update id=${existing.id}:`, updateErr.message)
        return NextResponse.json({ error: updateErr.message }, { status: 500 })
      }

      if (!updated) {
        const { data: currentRow } = await supabaseAdmin
          .from('order_ready_announcements')
          .select(ORDER_READY_SELECT_COLUMNS)
          .eq('id', existing.id)
          .limit(1)
          .maybeSingle()
        return NextResponse.json({ success: true, order: currentRow || existing, action: 'noop' })
      }

      return NextResponse.json({ success: true, order: updated, action: 'updated' })
    }

    // Insertar nueva orden
    const newRecord: any = {
      store_code: storeCode,
      store_id: body.storeId || STORE_GUID_BY_CODE[storeCode] || storeCode,
      store_name: body.storeName || storeCode,
      order_number: String(body.orderNumber),
      order_guid: body.orderGuid || null,
      dining_option: diningOption,
      customer_name: body.customerName || null,
      status,
      business_date: currentBusinessDate,
      items_summary: body.itemsSummary || null,
      announced: false
    }

    if (status === 'READY') {
      newRecord.ready_at = now
    }

    const query = newRecord.order_guid
      ? supabaseAdmin.from('order_ready_announcements').upsert(newRecord, { onConflict: 'order_guid' }).select(ORDER_READY_SELECT_COLUMNS).maybeSingle()
      : supabaseAdmin.from('order_ready_announcements').insert(newRecord).select(ORDER_READY_SELECT_COLUMNS).maybeSingle()

    const { data: inserted, error: insertErr } = await query

    if (insertErr) {
      console.error(`[POST /api/order-ready/orders] Error insert store=${storeCode}:`, insertErr.message)
      return NextResponse.json({ error: insertErr.message }, { status: 500 })
    }

    let finalOrder = inserted
    if (!finalOrder && newRecord.order_guid) {
      const { data: byGuidRow } = await supabaseAdmin
        .from('order_ready_announcements')
        .select(ORDER_READY_SELECT_COLUMNS)
        .eq('order_guid', newRecord.order_guid)
        .limit(1)
        .maybeSingle()
      finalOrder = byGuidRow
    }

    return NextResponse.json({
      success: true,
      order: finalOrder,
      action: inserted ? 'created' : 'noop'
    })
  } catch (err: any) {
    console.error('[POST /api/order-ready/orders] Excepción no controlada:', err?.message || err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}

// PATCH: Marcar orden como anunciada, completada o quitada manualmente en silencio (órdenes fantasma Toast Cloud)
export async function PATCH(request: Request) {
  try {
    const access = await getOrderReadyAccess(request)
    if (!access) return NextResponse.json({ error: 'No autenticado' }, { status: 401 })

    const { id, announced, status, silentDismiss } = await request.json()

    if (!id) {
      return NextResponse.json({ error: 'id es obligatorio' }, { status: 400 })
    }

    const validStatuses = new Set(['IN_PROGRESS', 'READY', 'COMPLETED'])
    if (status && !validStatuses.has(String(status))) {
      return NextResponse.json({ error: 'status inválido' }, { status: 400 })
    }

    // Recuperar fila con columnas escalares explícitas y validar que pertenezca a una tienda permitida
    const { data: target } = await supabaseAdmin
      .from('order_ready_announcements')
      .select(ORDER_READY_SELECT_COLUMNS)
      .eq('id', id)
      .limit(1)
      .maybeSingle()

    const isIsolatedTestStore =
      process.env.ALLOW_ORDER_READY_TEST_DB === 'true' &&
      String(target?.store_code || '').startsWith('CODEX_ORDER_READY_TEST')

    if (!target || (!canAccessStore(access, target.store_code) && !isIsolatedTestStore)) {
      return NextResponse.json({ error: 'Sin acceso a esta tienda' }, { status: 403 })
    }

    const nowIso = new Date().toISOString()
    const updatePayload: any = {}

    if (silentDismiss === true && status === 'READY') {
      // Quitar orden fantasma en silencio desde tableta Preparador:
      // - Marca READY + ready_at = nowIso + announced = true para que desaparezca de la tableta y no sea revivida por Toast Cloud viejo.
      // - NO toca `announced_at` para que Capa 4 de Polling Fallback en /order-ready-board JAMÁS anuncie la orden por bocina.
      if (target.status !== 'READY') updatePayload.status = 'READY'
      updatePayload.ready_at = nowIso
      if (target.announced !== true) updatePayload.announced = true
    } else {
      if (typeof announced === 'boolean') {
        if (target.announced !== announced) {
          updatePayload.announced = announced
        }
        if (announced) {
          updatePayload.announced_at = nowIso
        }
      }
      if (status && target.status !== status) {
        updatePayload.status = status
        if (status === 'READY' && !target.ready_at) {
          updatePayload.ready_at = nowIso
        }
      }
    }

    if (Object.keys(updatePayload).length === 0) {
      return NextResponse.json({ success: true, order: target, action: 'noop' })
    }

    const { data, error } = await supabaseAdmin
      .from('order_ready_announcements')
      .update(updatePayload)
      .eq('id', id)
      .select(ORDER_READY_SELECT_COLUMNS)
      .maybeSingle()

    if (error) {
      console.error(`[PATCH /api/order-ready/orders] Error DB id=${id}:`, error.message)
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    if (!data) {
      const { data: refreshed } = await supabaseAdmin
        .from('order_ready_announcements')
        .select(ORDER_READY_SELECT_COLUMNS)
        .eq('id', id)
        .limit(1)
        .maybeSingle()
      return NextResponse.json({ success: true, order: refreshed || target, action: 'noop' })
    }

    return NextResponse.json({ success: true, order: data, action: 'updated' })
  } catch (err: any) {
    console.error('[PATCH /api/order-ready/orders] Excepción no controlada:', err?.message || err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
