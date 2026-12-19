/**
 * @module api/drive-thru/kore/out-of-stock
 * @description Gestión en tiempo real de productos/carnes agotados (`86'd`) para Kore Drive-Thru por sucursal
 * y día laboral oficial de Tacos Gavilan (`06:00 AM` a `05:59 AM`, `America/Los_Angeles`).
 *
 * @businessRules
 * - Cada registro vive ligado a `(store_id, business_date, item_key)`.
 * - Al iniciar el nuevo día laboral a las `06:00 AM PT`, todo regresa automáticamente a Disponible sin intervención manual.
 * - Protegido con `authorizePhoneModuleRequest` (`permission: 'simulate'`).
 * - Protección `ci_small`: consultas acotadas por `(store_id, business_date)` con límite `<= 50` filas escalares.
 *
 * @dataFlow
 * - `GET ?storeId=6` -> `{ ok: true, storeId, businessDate, items: [{ itemKey, labelEs, labelEn, updatedBy, updatedAt }] }`.
 * - `POST { storeId, itemKey, labelEs, labelEn, outOfStock }` -> UPSERT o DELETE en `dt_kore_out_of_stock`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { authorizePhoneModuleRequest } from '@/lib/phone-agent-access'
import { supabaseAdmin } from '@/lib/supabase'

export const dynamic = 'force-dynamic'
export const maxDuration = 15

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }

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
  const auth = await authorizePhoneModuleRequest(request, { permission: 'simulate' })
  if (!auth.authorized || !auth.user) {
    return auth.response || NextResponse.json({ error: 'No autenticado.' }, { status: 401, headers: NO_STORE_HEADERS })
  }

  const rawStoreId = Number(request.nextUrl.searchParams.get('storeId') || '6')
  const storeId = Number.isInteger(rawStoreId) && rawStoreId > 0 ? rawStoreId : 6
  const businessDate = getKorePacificBusinessDate()

  const { data, error } = await supabaseAdmin
    .from('dt_kore_out_of_stock')
    .select('item_key, label_es, label_en, updated_by, updated_at')
    .eq('store_id', storeId)
    .eq('business_date', businessDate)
    .order('updated_at', { ascending: false })
    .limit(50)

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500, headers: NO_STORE_HEADERS })
  }

  return NextResponse.json(
    {
      ok: true,
      storeId,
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
  const auth = await authorizePhoneModuleRequest(request, { permission: 'simulate' })
  if (!auth.authorized || !auth.user) {
    return auth.response || NextResponse.json({ error: 'No autenticado.' }, { status: 401, headers: NO_STORE_HEADERS })
  }

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
  const storeId = Number(body.storeId || 6)
  const itemKey = String(body.itemKey || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 48)
  const labelEs = String(body.labelEs || '').trim().slice(0, 80)
  const labelEn = String(body.labelEn || labelEs).trim().slice(0, 80)
  const outOfStock = Boolean(body.outOfStock)

  if (!Number.isInteger(storeId) || storeId <= 0 || !itemKey) {
    return NextResponse.json({ error: 'storeId e itemKey son requeridos.' }, { status: 400, headers: NO_STORE_HEADERS })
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
      return NextResponse.json({ error: error.message }, { status: 500, headers: NO_STORE_HEADERS })
    }
  } else {
    const { error } = await supabaseAdmin
      .from('dt_kore_out_of_stock')
      .delete()
      .eq('store_id', storeId)
      .eq('business_date', businessDate)
      .eq('item_key', itemKey)
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500, headers: NO_STORE_HEADERS })
    }
  }

  return NextResponse.json(
    { ok: true, storeId, businessDate, itemKey, outOfStock },
    { headers: NO_STORE_HEADERS }
  )
}
