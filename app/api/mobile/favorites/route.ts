/**
 * @module app/api/mobile/favorites/route
 * @description Endpoint protegido para listar, guardar y eliminar combinaciones favoritas (V1)
 * y sincronizar en la nube los platillos favoritos de Tacos Gavilan App V2 (`PUT /api/mobile/favorites`).
 *
 * @businessRules
 * - Requiere sesión autenticada vía Bearer JWT (`getAuthUser`).
 * - Combos favoritos (`POST`): máximo 20 por comensal (excluyendo el registro centinela de V2),
 *   máximo 50 ítems por combo, sucursal activa verificada, whitelist estricta de campos en `items`
 *   y `modifiers` y tope de 64 KB en el cuerpo para proteger Supabase `ci_small`.
 * - Sincronización en nube V2 (`PUT`): acepta `{ dishIds: string[], storeId?: number }` con hasta 30
 *   slugs validados (`/^[a-z0-9-]{2,64}$/`), persistiéndolos en un único registro centinela
 *   (`name = '__v2_dish_favorites__'`) dentro de `public.app_favorite_orders` (excluido de `favorites[]`
 *   y expuesto como `v2DishIds: string[]` en `GET` y `PUT`).
 * - Cubierto automáticamente por `ON DELETE CASCADE` al eliminar la cuenta en `/api/mobile/user/delete`.
 *
 * @dataFlow
 * - App Móvil/Web `GET/POST/PUT/DELETE /api/mobile/favorites` -> `getAuthUser` -> `public.app_favorite_orders`.
 *
 * @notes
 * - [2026-11-30] Wave 1A: `dynamic = 'force-dynamic'`, `maxDuration = 30`, soporte `PUT` para `v2DishIds`,
 *   sanitización estricta de `items`/`modifiers` (anti-bloat JSONB) y cero fugas de `err.message`.
 */

import { type NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  corsResponse,
  jsonOk,
  jsonError,
  getAuthUser,
  isAuthSuccess,
  MOBILE_UUID_REGEX,
  readBoundedJsonBody,
} from '../_helpers'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export const V2_DISH_FAVORITES_SENTINEL_NAME = '__v2_dish_favorites__'
const V2_DISH_SLUG_REGEX = /^[a-z0-9-]{2,64}$/
const MAX_V2_DISH_FAVORITES = 30
const DEFAULT_V2_STORE_ID = 6 // Los Angeles (Central & Washington)
const MAX_LEGACY_FAVORITES = 20
const MAX_ITEMS_PER_FAVORITE = 50
const MAX_MODIFIERS_PER_ITEM = 30

// --- Tipos ---

interface FavoriteModifier {
  guid: string
  name: string
  price: number
}

interface FavoriteItem {
  itemGuid: string
  name: string
  price: number
  quantity: number
  modifiers: FavoriteModifier[]
}

interface FavoriteRow {
  id: string
  store_id: number
  name: string
  items_json: unknown
  created_at: string
}

interface FavoriteResponse {
  id: string
  storeId: number
  name: string
  items: FavoriteItem[]
  createdAt: string
}

function extractV2DishIdsFromSentinel(rawItemsJson: unknown): string[] {
  const candidates: unknown[] = []
  if (rawItemsJson && typeof rawItemsJson === 'object' && !Array.isArray(rawItemsJson)) {
    const obj = rawItemsJson as Record<string, unknown>
    if (Array.isArray(obj.v2DishIds)) {
      candidates.push(...obj.v2DishIds)
    } else if (Array.isArray(obj.dishIds)) {
      candidates.push(...obj.dishIds)
    }
  } else if (Array.isArray(rawItemsJson)) {
    for (const entry of rawItemsJson) {
      if (typeof entry === 'string') {
        candidates.push(entry)
      } else if (entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).itemGuid === 'string') {
        candidates.push((entry as Record<string, unknown>).itemGuid)
      }
    }
  }

  const seen = new Set<string>()
  const out: string[] = []
  for (const c of candidates) {
    if (typeof c !== 'string') continue
    const slug = c.trim().toLowerCase()
    if (V2_DISH_SLUG_REGEX.test(slug) && !seen.has(slug)) {
      seen.add(slug)
      out.push(slug)
      if (out.length >= MAX_V2_DISH_FAVORITES) break
    }
  }
  return out
}

function sanitizeFavoriteItems(
  rawItems: unknown
): { ok: true; items: FavoriteItem[] } | { ok: false; error: string } {
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_ITEMS_PER_FAVORITE) {
    return {
      ok: false,
      error: `El campo "items" es requerido y debe contener entre 1 y ${MAX_ITEMS_PER_FAVORITE} ítems`,
    }
  }

  const sanitized: FavoriteItem[] = []
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'Cada ítem debe ser un objeto válido' }
    }
    const item = raw as Record<string, unknown>
    const itemGuid = typeof item.itemGuid === 'string' ? item.itemGuid.trim().slice(0, 80) : ''
    if (!itemGuid) {
      return { ok: false, error: 'Cada ítem requiere un "itemGuid" válido' }
    }
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 120) : ''
    if (typeof item.quantity !== 'number' || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 99) {
      return { ok: false, error: `Cantidad inválida para el ítem "${name || itemGuid}"` }
    }
    if (typeof item.price !== 'number' || !Number.isFinite(item.price) || item.price < 0 || item.price > 10000) {
      return { ok: false, error: `Precio inválido para el ítem "${name || itemGuid}"` }
    }

    const modifiers: FavoriteModifier[] = []
    if (item.modifiers !== undefined && item.modifiers !== null) {
      if (!Array.isArray(item.modifiers) || item.modifiers.length > MAX_MODIFIERS_PER_ITEM) {
        return { ok: false, error: `Modificadores inválidos para el ítem "${name || itemGuid}"` }
      }
      for (const rawMod of item.modifiers) {
        if (!rawMod || typeof rawMod !== 'object' || Array.isArray(rawMod)) {
          return { ok: false, error: `Formato de modificador inválido para "${name || itemGuid}"` }
        }
        const m = rawMod as Record<string, unknown>
        const guid = typeof m.guid === 'string' ? m.guid.trim().slice(0, 80) : ''
        const modName = typeof m.name === 'string' ? m.name.trim().slice(0, 120) : ''
        const modPrice = typeof m.price === 'number' && Number.isFinite(m.price) && m.price >= 0 && m.price <= 10000
          ? Number(m.price.toFixed(2))
          : 0
        if (!guid) {
          return { ok: false, error: `Cada modificador requiere un "guid" válido en "${name || itemGuid}"` }
        }
        modifiers.push({ guid, name: modName, price: modPrice })
      }
    }

    sanitized.push({
      itemGuid,
      name,
      price: Number(item.price.toFixed(2)),
      quantity: item.quantity,
      modifiers,
    })
  }

  return { ok: true, items: sanitized }
}

// ============================================================================
// GET — Listar favoritos del usuario autenticado (V1 combos + V2 dish slugs)
// ============================================================================
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const auth = await getAuthUser(request)
    if (!isAuthSuccess(auth)) {
      return jsonError(auth.error, 401)
    }

    const { data, error } = await supabaseAdmin
      .from('app_favorite_orders')
      .select('id, store_id, name, items_json, created_at')
      .eq('user_id', auth.userId)
      .order('created_at', { ascending: false })
      .limit(50)

    if (error) {
      console.error('❌ [mobile/favorites] Error al obtener favoritos:', error.message)
      return jsonError('Error al obtener los favoritos', 500)
    }

    const rows = (data ?? []) as FavoriteRow[]
    let v2DishIds: string[] = []
    const favorites: FavoriteResponse[] = []

    for (const row of rows) {
      if (row.name === V2_DISH_FAVORITES_SENTINEL_NAME) {
        if (v2DishIds.length === 0) {
          v2DishIds = extractV2DishIdsFromSentinel(row.items_json)
        }
        continue
      }
      favorites.push({
        id: row.id,
        storeId: row.store_id,
        name: row.name,
        items: Array.isArray(row.items_json) ? (row.items_json as FavoriteItem[]) : [],
        createdAt: row.created_at,
      })
    }

    return jsonOk({ favorites, v2DishIds })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Error desconocido'
    console.error('❌ [mobile/favorites] GET Error inesperado:', message)
    return jsonError('Error interno del servidor', 500)
  }
}

// ============================================================================
// PUT — Sincronizar en la nube los platillos favoritos de App V2 (slugs)
// ============================================================================
export async function PUT(request: NextRequest): Promise<NextResponse> {
  try {
    const auth = await getAuthUser(request)
    if (!isAuthSuccess(auth)) {
      return jsonError(auth.error, 401)
    }

    const parsed = await readBoundedJsonBody<{
      dishIds?: unknown
      storeId?: unknown
    }>(request, 16 * 1024)

    if (!parsed.ok) {
      return jsonError(parsed.message, parsed.status, parsed.code)
    }

    const body = parsed.body && typeof parsed.body === 'object' ? parsed.body : {}
    if (!Array.isArray(body.dishIds)) {
      return jsonError('El campo "dishIds" es requerido y debe ser un arreglo de slugs', 400, 'VALIDATION_ERROR')
    }
    if (body.dishIds.length > MAX_V2_DISH_FAVORITES) {
      return jsonError(
        `Se permiten máximo ${MAX_V2_DISH_FAVORITES} platillos favoritos`,
        400,
        'VALIDATION_ERROR'
      )
    }

    const seen = new Set<string>()
    const normalizedDishIds: string[] = []
    for (const entry of body.dishIds) {
      if (typeof entry !== 'string') {
        return jsonError('Cada elemento en "dishIds" debe ser texto válido', 400, 'VALIDATION_ERROR')
      }
      const slug = entry.trim().toLowerCase()
      if (!V2_DISH_SLUG_REGEX.test(slug)) {
        return jsonError(`Identificador de platillo inválido: "${slug.slice(0, 40)}"`, 400, 'VALIDATION_ERROR')
      }
      if (!seen.has(slug)) {
        seen.add(slug)
        normalizedDishIds.push(slug)
      }
    }

    let resolvedStoreId = DEFAULT_V2_STORE_ID
    if (body.storeId !== undefined && body.storeId !== null) {
      if (typeof body.storeId !== 'number' || !Number.isInteger(body.storeId) || body.storeId <= 0) {
        return jsonError('El campo opcional "storeId" debe ser un entero positivo', 400, 'VALIDATION_ERROR')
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
      resolvedStoreId = body.storeId
    }

    const { data: existingSentinels, error: findErr } = await supabaseAdmin
      .from('app_favorite_orders')
      .select('id')
      .eq('user_id', auth.userId)
      .eq('name', V2_DISH_FAVORITES_SENTINEL_NAME)
      .order('created_at', { ascending: false })
      .limit(10)

    if (findErr) {
      console.error('❌ [mobile/favorites] PUT Error consultando registro centinela:', findErr.message)
      return jsonError('Error al sincronizar los favoritos', 500)
    }

    const existingIds = (existingSentinels || []).map((r: { id: string }) => r.id)

    if (normalizedDishIds.length === 0) {
      if (existingIds.length > 0) {
        const { error: delErr } = await supabaseAdmin
          .from('app_favorite_orders')
          .delete()
          .eq('user_id', auth.userId)
          .eq('name', V2_DISH_FAVORITES_SENTINEL_NAME)
        if (delErr) {
          console.error('❌ [mobile/favorites] PUT Error limpiando favoritos vacíos:', delErr.message)
          return jsonError('Error al limpiar los favoritos', 500)
        }
      }
      return jsonOk({ v2DishIds: [], storeId: resolvedStoreId })
    }

    const sentinelPayload = {
      v2DishIds: normalizedDishIds,
      updatedAt: new Date().toISOString(),
    }

    if (existingIds.length > 0) {
      const [primaryId, ...duplicateIds] = existingIds
      const { error: updErr } = await supabaseAdmin
        .from('app_favorite_orders')
        .update({
          store_id: resolvedStoreId,
          items_json: sentinelPayload,
        })
        .eq('id', primaryId)
        .eq('user_id', auth.userId)

      if (updErr) {
        console.error('❌ [mobile/favorites] PUT Error actualizando favoritos V2:', updErr.message)
        return jsonError('Error al guardar los favoritos', 500)
      }

      if (duplicateIds.length > 0) {
        await supabaseAdmin
          .from('app_favorite_orders')
          .delete()
          .in('id', duplicateIds)
          .eq('user_id', auth.userId)
      }
    } else {
      const { error: insErr } = await supabaseAdmin
        .from('app_favorite_orders')
        .insert({
          user_id: auth.userId,
          store_id: resolvedStoreId,
          name: V2_DISH_FAVORITES_SENTINEL_NAME,
          items_json: sentinelPayload,
        })

      if (insErr) {
        console.error('❌ [mobile/favorites] PUT Error insertando favoritos V2:', insErr.message)
        return jsonError('Error al guardar los favoritos', 500)
      }
    }

    return jsonOk({ v2DishIds: normalizedDishIds, storeId: resolvedStoreId })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Error desconocido'
    console.error('❌ [mobile/favorites] PUT Error inesperado:', message)
    return jsonError('Error interno del servidor', 500)
  }
}

// ============================================================================
// POST — Guardar un nuevo favorito (combo estructurado V1)
// ============================================================================
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const auth = await getAuthUser(request)
    if (!isAuthSuccess(auth)) {
      return jsonError(auth.error, 401)
    }

    const parsed = await readBoundedJsonBody<{
      name?: unknown
      items?: unknown
      storeId?: unknown
    }>(request, 64 * 1024)

    if (!parsed.ok) {
      return jsonError(parsed.message, parsed.status, parsed.code)
    }

    const body = parsed.body && typeof parsed.body === 'object' ? parsed.body : {}

    if (!body.name || typeof body.name !== 'string' || body.name.trim().length === 0) {
      return jsonError('El campo "name" es requerido', 400)
    }

    const trimmedName = body.name.trim()
    if (trimmedName.length > 100) {
      return jsonError('El nombre no puede exceder 100 caracteres', 400)
    }
    if (trimmedName === V2_DISH_FAVORITES_SENTINEL_NAME) {
      return jsonError('Nombre reservado por el sistema', 400, 'VALIDATION_ERROR')
    }

    const sanitizedItemsRes = sanitizeFavoriteItems(body.items)
    if (!sanitizedItemsRes.ok) {
      return jsonError(sanitizedItemsRes.error, 400, 'VALIDATION_ERROR')
    }

    if (!body.storeId || typeof body.storeId !== 'number' || !Number.isInteger(body.storeId) || body.storeId <= 0) {
      return jsonError('El campo "storeId" es requerido y debe ser un entero positivo', 400)
    }

    const { data: activeStore, error: storeErr } = await supabaseAdmin
      .from('stores')
      .select('id')
      .eq('id', body.storeId)
      .eq('is_active', true)
      .maybeSingle()

    if (storeErr || !activeStore) {
      return jsonError(`Sucursal #${body.storeId} no válida o inactiva`, 400)
    }

    // Limitar la cantidad de combos favoritos por usuario (máximo 20, excluyendo centinela V2)
    const { count, error: countError } = await supabaseAdmin
      .from('app_favorite_orders')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', auth.userId)
      .neq('name', V2_DISH_FAVORITES_SENTINEL_NAME)

    if (countError) {
      console.error('❌ [mobile/favorites] Error al contar favoritos:', countError.message)
      return jsonError('Error al verificar límite de favoritos', 500)
    }

    if (count !== null && count >= MAX_LEGACY_FAVORITES) {
      return jsonError(
        `Has alcanzado el límite de ${MAX_LEGACY_FAVORITES} favoritos. Elimina uno antes de agregar más.`,
        400
      )
    }

    const { data, error } = await supabaseAdmin
      .from('app_favorite_orders')
      .insert({
        user_id: auth.userId,
        store_id: body.storeId,
        name: trimmedName,
        items_json: sanitizedItemsRes.items,
      })
      .select('id, store_id, name, items_json, created_at')
      .single()

    if (error || !data) {
      console.error('❌ [mobile/favorites] Error al guardar favorito:', error?.message)
      return jsonError('Error al guardar el favorito', 500)
    }

    const row = data as FavoriteRow
    const favorite: FavoriteResponse = {
      id: row.id,
      storeId: row.store_id,
      name: row.name,
      items: Array.isArray(row.items_json) ? (row.items_json as FavoriteItem[]) : [],
      createdAt: row.created_at,
    }

    return jsonOk({ favorite }, 201)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Error desconocido'
    console.error('❌ [mobile/favorites] POST Error inesperado:', message)
    return jsonError('Error interno del servidor', 500)
  }
}

// ============================================================================
// DELETE — Eliminar una combinación favorita propia del usuario autenticado
// ============================================================================
export async function DELETE(request: NextRequest): Promise<NextResponse> {
  try {
    const auth = await getAuthUser(request)
    if (!isAuthSuccess(auth)) {
      return jsonError(auth.error, 401)
    }

    const { searchParams } = new URL(request.url)
    let favoriteId = searchParams.get('id')?.trim() || ''

    if (!favoriteId) {
      const parsed = await readBoundedJsonBody<{ id?: unknown }>(request, 4096)
      if (parsed.ok && typeof parsed.body?.id === 'string') {
        favoriteId = parsed.body.id.trim()
      }
    }

    if (!favoriteId || !MOBILE_UUID_REGEX.test(favoriteId)) {
      return jsonError('Se requiere un "id" UUID válido para eliminar el favorito', 400)
    }

    const { data: deletedRow, error } = await supabaseAdmin
      .from('app_favorite_orders')
      .delete()
      .eq('id', favoriteId)
      .eq('user_id', auth.userId)
      .neq('name', V2_DISH_FAVORITES_SENTINEL_NAME)
      .select('id')
      .maybeSingle()

    if (error) {
      console.error('❌ [mobile/favorites] Error al eliminar favorito:', error.message)
      return jsonError('Error al eliminar el favorito', 500)
    }

    if (!deletedRow) {
      return jsonError('Favorito no encontrado o sin permisos para eliminarlo', 404)
    }

    return jsonOk({ deletedId: deletedRow.id })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Error desconocido'
    console.error('❌ [mobile/favorites] DELETE Error inesperado:', message)
    return jsonError('Error interno del servidor', 500)
  }
}

// ============================================================================
// OPTIONS — Preflight CORS
// ============================================================================
export async function OPTIONS(): Promise<NextResponse> {
  return corsResponse()
}
