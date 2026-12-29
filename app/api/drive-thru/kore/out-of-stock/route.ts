/**
 * @module api/drive-thru/kore/out-of-stock
 * @description Gestión en tiempo real de productos/carnes agotados (`86'd`) para Kore Drive-Thru por sucursal
 * y día laboral oficial de Tacos Gavilan (`06:00 AM` a `05:59 AM`, `America/Los_Angeles`).
 *
 * @businessRules
 * - Cada registro vive ligado a `(store_id, business_date, item_key)`.
 * - Al iniciar el nuevo día laboral a las `06:00 AM PT`, todo regresa automáticamente a Disponible sin intervención manual.
 * - **Seguridad P0 Anti-IDOR**: `authorizePhoneModuleRequest` con `targetStoreId` explícito + `KORE_SIM_ALLOWED_ROLES`
 *   + validación estricta `user.isGlobalAdmin || user.allowedStoreIds.includes(storeId)` + límite de tasa en `POST`.
 * - Protección `ci_small`: consultas acotadas por `(store_id, business_date)` con límite `<= 50` filas escalares.
 *
 * @dataFlow
 * - `GET ?storeId=6` -> `{ ok: true, storeId, businessDate, items: [{ itemKey, labelEs, labelEn, updatedBy, updatedAt }] }`.
 * - `POST { storeId, itemKey, labelEs, labelEn, outOfStock }` -> UPSERT o DELETE en `dt_kore_out_of_stock`.
 *
 * @notes
 * - Hardening 2026-12-29: cierre de IDOR *cross-store* (bloqueo de `storeId` ajeno y roles no autorizados,
 *   cero fallback silencioso a tienda 6, rate limit y errores sanitizados sin exponer internals SQL).
 */

import { NextRequest, NextResponse } from 'next/server'
import { authorizePhoneModuleRequest } from '@/lib/phone-agent-access'
import { KORE_SIM_ALLOWED_ROLES } from '@/lib/drive-thru-kore'
import { supabaseAdmin } from '@/lib/supabase'

export const dynamic = 'force-dynamic'
export const maxDuration = 15

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }
const MAX_RATE_BUCKETS = 500
const outOfStockRateBuckets = new Map<string, number[]>()

function checkOutOfStockRateLimit(key: string, limit = 30, windowMs = 60_000): boolean {
  const now = Date.now()
  if (outOfStockRateBuckets.size >= MAX_RATE_BUCKETS && !outOfStockRateBuckets.has(key)) {
    const oldest = outOfStockRateBuckets.keys().next().value
    if (oldest) outOfStockRateBuckets.delete(oldest)
  }
  const hits = (outOfStockRateBuckets.get(key) || []).filter((t) => now - t < windowMs)
  if (hits.length >= limit) {
    outOfStockRateBuckets.set(key, hits)
    return false
  }
  hits.push(now)
  outOfStockRateBuckets.set(key, hits)
  return true
}

function parseStrictStoreId(raw: unknown): { storeId: number | null; invalid: boolean } {
  if (raw === undefined || raw === null || raw === '') return { storeId: null, invalid: false }
  const n = typeof raw === 'number' ? raw : /^\d+$/.test(String(raw).trim()) ? Number(raw) : NaN
  if (!Number.isInteger(n) || n <= 0) return { storeId: null, invalid: true }
  return { storeId: n, invalid: false }
}

export function getKorePacificBusinessDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  const hour = Number(map.hour || '0')
  const baseUtc = new Date(Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day)))
  if (hour < 6) baseUtc.setUTCDate(baseUtc.getUTCDate() - 1)
  return baseUtc.toISOString().slice(0, 10)
}

export async function GET(request: NextRequest) {
  const parsed = parseStrictStoreId(request.nextUrl.searchParams.get('storeId'))
  if (parsed.invalid) {
    return NextResponse.json({ error: 'storeId inválido.' }, { status: 400, headers: NO_STORE_HEADERS })
  }

  const auth = await authorizePhoneModuleRequest(request, {
    permission: 'simulate',
    targetStoreId: parsed.storeId,
  })
  if (!auth.authorized || !auth.user) {
    return auth.response || NextResponse.json({ error: auth.error || 'No autenticado.' }, { status: auth.status || 401, headers: NO_STORE_HEADERS })
  }
  if (!KORE_SIM_ALLOWED_ROLES.has(auth.user.role)) {
    return NextResponse.json(
      { error: 'Acceso denegado: tu rol no tiene permiso en Kore Drive-Thru.' },
      { status: 403, headers: NO_STORE_HEADERS }
    )
  }

  const effectiveStoreId =
    parsed.storeId ??
    auth.user.assignedStoreId ??
    auth.user.allowedStoreIds[0] ??
    (auth.user.isGlobalAdmin ? 6 : null)

  if (!effectiveStoreId) {
    return NextResponse.json(
      { error: 'Acceso denegado: tu cuenta no tiene una sucursal autorizada.' },
      { status: 403, headers: NO_STORE_HEADERS }
    )
  }
  if (!auth.user.isGlobalAdmin && !auth.user.allowedStoreIds.includes(effectiveStoreId)) {
    return NextResponse.json(
      { error: 'Acceso denegado: no tienes autorización sobre esa sucursal.' },
      { status: 403, headers: NO_STORE_HEADERS }
    )
  }

  const businessDate = getKorePacificBusinessDate()

  const { data, error } = await supabaseAdmin
    .from('dt_kore_out_of_stock')
    .select('item_key, label_es, label_en, updated_by, updated_at')
    .eq('store_id', effectiveStoreId)
    .eq('business_date', businessDate)
    .order('updated_at', { ascending: false })
    .limit(50)

  if (error) {
    console.error('[Kore DT out-of-stock] GET error:', error.message)
    return NextResponse.json({ error: 'Error consultando productos agotados.' }, { status: 500, headers: NO_STORE_HEADERS })
  }

  return NextResponse.json(
    {
      ok: true,
      storeId: effectiveStoreId,
      businessDate,
      items: (data || []).map((r) => ({
        itemKey: r.item_key,
        labelEs: r.label_es,
        labelEn: r.label_en,
        updatedBy: r.updated_by,
        updatedAt: r.updated_at,
      })),
    },
    { headers: NO_STORE_HEADERS }
  )
}

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Cuerpo JSON inválido.' }, { status: 400, headers: NO_STORE_HEADERS })
  }

  const parsed = parseStrictStoreId(body.storeId)
  if (parsed.invalid || !parsed.storeId) {
    return NextResponse.json({ error: 'storeId válido es requerido.' }, { status: 400, headers: NO_STORE_HEADERS })
  }
  const storeId = parsed.storeId

  const auth = await authorizePhoneModuleRequest(request, {
    permission: 'simulate',
    targetStoreId: storeId,
  })
  if (!auth.authorized || !auth.user) {
    return auth.response || NextResponse.json({ error: auth.error || 'No autenticado.' }, { status: auth.status || 401, headers: NO_STORE_HEADERS })
  }
  if (!KORE_SIM_ALLOWED_ROLES.has(auth.user.role)) {
    return NextResponse.json(
      { error: 'Acceso denegado: tu rol no tiene permiso en Kore Drive-Thru.' },
      { status: 403, headers: NO_STORE_HEADERS }
    )
  }
  if (!auth.user.isGlobalAdmin && !auth.user.allowedStoreIds.includes(storeId)) {
    return NextResponse.json(
      { error: 'Acceso denegado: no tienes autorización sobre esa sucursal.' },
      { status: 403, headers: NO_STORE_HEADERS }
    )
  }
  if (!checkOutOfStockRateLimit(`oos:${auth.user.id}`, 30, 60_000)) {
    return NextResponse.json(
      { error: 'Demasiados cambios por minuto. Intenta en unos segundos.' },
      { status: 429, headers: NO_STORE_HEADERS }
    )
  }

  const itemKey = String(body.itemKey || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 48)
  const labelEs = String(body.labelEs || '').trim().slice(0, 80)
  const labelEn = String(body.labelEn || labelEs).trim().slice(0, 80)
  const outOfStock = Boolean(body.outOfStock)

  if (!itemKey) {
    return NextResponse.json({ error: 'itemKey válido es requerido.' }, { status: 400, headers: NO_STORE_HEADERS })
  }

  const businessDate = getKorePacificBusinessDate()
  const actor = String(auth.user.name || auth.user.email || auth.user.id || 'staff').slice(0, 80)

  if (outOfStock) {
    if (!labelEs) {
      return NextResponse.json({ error: 'labelEs es requerido.' }, { status: 400, headers: NO_STORE_HEADERS })
    }
    const { error } = await supabaseAdmin.from('dt_kore_out_of_stock').upsert(
      {
        store_id: storeId,
        business_date: businessDate,
        item_key: itemKey,
        label_es: labelEs,
        label_en: labelEn || labelEs,
        updated_by: actor,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'store_id,business_date,item_key' }
    )
    if (error) {
      console.error('[Kore DT out-of-stock] POST upsert error:', error.message)
      return NextResponse.json({ error: 'Error guardando producto agotado.' }, { status: 500, headers: NO_STORE_HEADERS })
    }
  } else {
    const { error } = await supabaseAdmin
      .from('dt_kore_out_of_stock')
      .delete()
      .eq('store_id', storeId)
      .eq('business_date', businessDate)
      .eq('item_key', itemKey)
    if (error) {
      console.error('[Kore DT out-of-stock] POST delete error:', error.message)
      return NextResponse.json({ error: 'Error restaurando disponibilidad del producto.' }, { status: 500, headers: NO_STORE_HEADERS })
    }
  }

  return NextResponse.json(
    { ok: true, storeId, businessDate, itemKey, outOfStock },
    { headers: NO_STORE_HEADERS }
  )
}
