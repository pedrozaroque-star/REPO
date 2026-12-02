/**
 * @module api/preparador/store-schedule
 * @description Endpoint ligero y autenticado para que la Tableta de Bodega (`/inventory/preparador/bodega`)
 *   obtenga el horario semanal real (`stores.weekly_hours`) y las excepciones de días festivos
 *   (`public.phone_special_hours`) de su sucursal, manteniendo la pantalla despierta en horario abierto
 *   y durmiéndola automáticamente al cerrar.
 *
 * @businessRules
 * - Protegido con `verifyStaffAuth` (sesión de personal Tacos Gavilan).
 * - Proyección escalar explícita sin `SELECT *`; acotado a una ventana corta `[hoy - 2d, hoy + 45d]`
 *   en `phone_special_hours` para impacto prácticamente nulo en Supabase `ci_small`.
 * - Respuesta cacheable de forma privada por 15 minutos (`max-age=900, stale-while-revalidate=1800`)
 *   con bypass opcional si se pasa `&_t=...`.
 *
 * @dataFlow
 * - `GET /api/preparador/store-schedule?storeId=<id>` -> `stores` + `phone_special_hours` -> Bodega UI.
 */

import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { verifyStaffAuth } from '@/lib/auth-server'
import { getCaliforniaBusinessDate } from '@/lib/business-date'

export const dynamic = 'force-dynamic'
export const maxDuration = 10

function shiftIsoDate(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

export async function GET(request: NextRequest) {
  try {
    const auth = await verifyStaffAuth(request)
    if (!auth.authorized) {
      return (
        auth.response ||
        NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
      )
    }

    const searchParams = request.nextUrl.searchParams
    const rawStoreId = searchParams.get('storeId')
    const hasCacheBust = searchParams.has('_t')
    const numericStoreId = Number.parseInt(String(rawStoreId || ''), 10)

    if (!Number.isInteger(numericStoreId) || numericStoreId <= 0) {
      return NextResponse.json({ error: 'Invalid storeId' }, { status: 400 })
    }

    const supabase = await getSupabaseAdminClient()
    const todayLA = getCaliforniaBusinessDate()
    const fromDate = shiftIsoDate(todayLA, -2)
    const toDate = shiftIsoDate(todayLA, 45)

    const [storeRes, specialRes] = await Promise.all([
      supabase
        .from('stores')
        .select('id, code, name, opening_time, closing_time, weekly_hours')
        .eq('id', numericStoreId)
        .maybeSingle(),
      supabase
        .from('phone_special_hours')
        .select('store_id, event_date, holiday_name, is_closed, open_time, close_time')
        .gte('event_date', fromDate)
        .lte('event_date', toDate)
        .or(`store_id.is.null,store_id.eq.${numericStoreId}`)
        .order('event_date', { ascending: true })
        .limit(100),
    ])

    if (storeRes.error) {
      return NextResponse.json({ error: storeRes.error.message }, { status: 500 })
    }

    const cacheControl = hasCacheBust
      ? 'no-store'
      : 'private, max-age=900, stale-while-revalidate=1800'

    return NextResponse.json(
      {
        store: storeRes.data || null,
        specialHours: specialRes.error ? [] : specialRes.data || [],
      },
      { headers: { 'Cache-Control': cacheControl } }
    )
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Internal error' }, { status: 500 })
  }
}
