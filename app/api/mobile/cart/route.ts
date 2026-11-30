/**
 * @module app/api/mobile/cart/route
 * @description Endpoint protegido de sincronización de carrito persistente por comensal en Supabase (`public.app_carts`).
 *
 * @businessRules
 * - Cada comensal autenticado posee un único registro de carrito activo (`UNIQUE(user_id)`).
 * - Los precios almacenados en el carrito son informativos de catálogo y NUNCA se usan como fuente financiera de cobro;
 *   el cobro exige cotización autoritativa de Toast `/orders/v2/prices` en `/api/mobile/order/quote`.
 * - Aplica tope estricto de cuerpo (64 KB), máximo 50 líneas por carrito, cantidad entera `1..99`,
 *   sucursal activa verificada en `public.stores` y whitelist estricta de campos en `items` y `modifiers`.
 *
 * @dataFlow
 * - App Móvil GET/PUT/DELETE `/api/mobile/cart` -> `getAuthUser` -> `public.app_carts`.
 *
 * @notes
 * - Se purga automáticamente al confirmar una orden o eliminar la cuenta del usuario.
 * - [2026-11-30] Wave 1A: `dynamic = 'force-dynamic'`, `maxDuration = 30`, tope 64 KB / 50 ítems, validación de tienda activa y whitelist estricta contra bloat JSONB.
 */

import { type NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  corsResponse,
  jsonOk,
  jsonError,
  getAuthUser,
  isAuthSuccess,
  readBoundedJsonBody,
} from '../_helpers'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const MAX_CART_ITEMS = 50
const MAX_MODIFIERS_PER_ITEM = 30

interface CartModifier {
  guid: string
  name: string
  price: number
}

interface CartItem {
  itemGuid: string
  name: string
  price: number
  quantity: number
  modifiers: CartModifier[]
}

interface CartRow {
  id: string
  store_id: number
  items_json: CartItem[]
  updated_at: string
}

function sanitizeCartItems(
  rawItems: unknown
): { ok: true; items: CartItem[] } | { ok: false; error: string } {
  if (!Array.isArray(rawItems)) {
    return { ok: false, error: 'El campo "items" es requerido y debe ser un arreglo' }
  }
  if (rawItems.length > MAX_CART_ITEMS) {
    return { ok: false, error: `El carrito permite un máximo de ${MAX_CART_ITEMS} líneas` }
  }

  const sanitized: CartItem[] = []
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'Cada ítem del carrito debe ser un objeto válido' }
    }
    const item = raw as Record<string, unknown>
    const itemGuid = typeof item.itemGuid === 'string' ? item.itemGuid.trim().slice(0, 80) : ''
    if (!itemGuid) {
      return { ok: false, error: 'Cada ítem requiere un "itemGuid" válido' }
    }
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 120) : ''
    if (
      typeof item.quantity !== 'number' ||
      !Number.isInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > 99
    ) {
      return { ok: false, error: `Cantidad inválida para el ítem "${name || itemGuid}" (entero 1..99)` }
    }
    const price =
      typeof item.price === 'number' && Number.isFinite(item.price) && item.price >= 0 && item.price <= 10000
        ? Number(item.price.toFixed(2))
        : 0

    const modifiers: CartModifier[] = []
    if (item.modifiers !== undefined && item.modifiers !== null) {
      if (!Array.isArray(item.modifiers) || item.modifiers.length > MAX_MODIFIERS_PER_ITEM) {
        return { ok: false, error: `Modificadores inválidos para el ítem "${name || itemGuid}"` }
      }
      for (const rawMod of item.modifiers) {
        if (!rawMod || typeof rawMod !== 'object' || Array.isArray(rawMod)) {
          return { ok: false, error: `Modificador malformado en el ítem "${name || itemGuid}"` }
        }
        const m = rawMod as Record<string, unknown>
        const guid = typeof m.guid === 'string' ? m.guid.trim().slice(0, 80) : ''
        if (!guid) {
          return { ok: false, error: `Cada modificador requiere "guid" válido en "${name || itemGuid}"` }
        }
        const modName = typeof m.name === 'string' ? m.name.trim().slice(0, 120) : ''
        const modPrice =
          typeof m.price === 'number' && Number.isFinite(m.price) && m.price >= 0 && m.price <= 10000
            ? Number(m.price.toFixed(2))
            : 0
        modifiers.push({ guid, name: modName, price: modPrice })
      }
    }

    sanitized.push({
      itemGuid,
      name,
      price,
      quantity: item.quantity,
      modifiers,
    })
  }

  return { ok: true, items: sanitized }
}

// ============================================================================
// GET — Obtener carrito del usuario autenticado
// ============================================================================
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const auth = await getAuthUser(request)
    if (!isAuthSuccess(auth)) {
      return jsonError(auth.error, 401)
    }

    const { data, error } = await supabaseAdmin
      .from('app_carts')
      .select('id, store_id, items_json, updated_at')
      .eq('user_id', auth.userId)
      .maybeSingle()

    if (error) {
      console.error('❌ [mobile/cart] Error al obtener carrito:', error.message)
      return jsonError('Error al obtener el carrito', 500)
    }

    if (!data) {
      return jsonOk({
        cart: {
          items: [] as CartItem[],
          storeId: null as number | null,
          updatedAt: null as string | null,
        },
      })
    }

    const row = data as CartRow

    return jsonOk({
      cart: {
        items: Array.isArray(row.items_json) ? row.items_json : [],
        storeId: row.store_id,
        updatedAt: row.updated_at,
      },
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Error desconocido'
    console.error('❌ [mobile/cart] GET Error inesperado:', message)
    return jsonError('Error interno del servidor', 500)
  }
}

// ============================================================================
// PUT — Crear o actualizar el carrito (upsert)
// ============================================================================
export async function PUT(request: NextRequest): Promise<NextResponse> {
  try {
    const auth = await getAuthUser(request)
    if (!isAuthSuccess(auth)) {
      return jsonError(auth.error, 401)
    }

    const parsed = await readBoundedJsonBody<{
      items?: unknown
      storeId?: unknown
    }>(request, 64 * 1024)

    if (!parsed.ok) {
      return jsonError(parsed.message, parsed.status, parsed.code)
    }

    const body = parsed.body && typeof parsed.body === 'object' ? parsed.body : {}

    const sanitizedRes = sanitizeCartItems(body.items)
    if (!sanitizedRes.ok) {
      return jsonError(sanitizedRes.error, 400, 'VALIDATION_ERROR')
    }

    if (
      typeof body.storeId !== 'number' ||
      !Number.isInteger(body.storeId) ||
      body.storeId <= 0
    ) {
      return jsonError('El campo "storeId" es requerido y debe ser un entero positivo', 400, 'VALIDATION_ERROR')
    }

    const { data: activeStore, error: storeErr } = await supabaseAdmin
      .from('stores')
      .select('id')
      .eq('id', body.storeId)
      .eq('is_active', true)
      .maybeSingle()

    if (storeErr || !activeStore) {
      return jsonError(`Sucursal #${body.storeId} no válida o inactiva`, 400, 'VALIDATION_ERROR')
    }

    const now = new Date().toISOString()

    const { data, error } = await supabaseAdmin
      .from('app_carts')
      .upsert(
        {
          user_id: auth.userId,
          store_id: body.storeId,
          items_json: sanitizedRes.items,
          updated_at: now,
        },
        { onConflict: 'user_id' }
      )
      .select('id, store_id, items_json, updated_at')
      .single()

    if (error || !data) {
      console.error('❌ [mobile/cart] Error al guardar carrito:', error?.message)
      return jsonError('Error al guardar el carrito', 500)
    }

    const row = data as CartRow

    return jsonOk({
      cart: {
        items: Array.isArray(row.items_json) ? row.items_json : [],
        storeId: row.store_id,
        updatedAt: row.updated_at,
      },
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Error desconocido'
    console.error('❌ [mobile/cart] PUT Error inesperado:', message)
    return jsonError('Error interno del servidor', 500)
  }
}

// ============================================================================
// DELETE — Eliminar el carrito del usuario
// ============================================================================
export async function DELETE(request: NextRequest): Promise<NextResponse> {
  try {
    const auth = await getAuthUser(request)
    if (!isAuthSuccess(auth)) {
      return jsonError(auth.error, 401)
    }

    const { error } = await supabaseAdmin
      .from('app_carts')
      .delete()
      .eq('user_id', auth.userId)

    if (error) {
      console.error('❌ [mobile/cart] Error al eliminar carrito:', error.message)
      return jsonError('Error al eliminar el carrito', 500)
    }

    return jsonOk({
      cart: {
        items: [] as CartItem[],
        storeId: null as number | null,
        updatedAt: null as string | null,
      },
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Error desconocido'
    console.error('❌ [mobile/cart] DELETE Error inesperado:', message)
    return jsonError('Error interno del servidor', 500)
  }
}

// ============================================================================
// OPTIONS — Preflight CORS
// ============================================================================
export async function OPTIONS(): Promise<NextResponse> {
  return corsResponse()
}
