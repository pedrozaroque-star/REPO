/**
 * @module app/api/audit/route
 * @description Endpoint administrativo de diagnóstico que devuelve conteos globales de tablas principales
 *              (`users`, `stores`, `supervisor_inspections`, `sales_daily_cache` por año dinámico hasta el año actual).
 *
 * @businessRules
 * - Acceso exclusivo para `admin`, `supervisor` o invocación interna autorizada (`CRON_SECRET`).
 * - Usa exclusivamente `supabaseAdmin` (singleton) y conteos ligeros `head: true` proyectando `id` (cero `SELECT *`).
 *
 * @dataFlow
 * - Admin / Cron -> `GET /api/audit` -> `verifyStaffAuth` -> conteos HEAD en Supabase -> respuesta JSON.
 *
 * @notes
 * - Protegido con `verifyStaffAuth` Fail-Closed.
 * - [2026-12-03] Corregida tabla inexistente `inspections` -> `supervisor_inspections`, agregado año `2026` dinámico,
 *   migrado a singleton `supabaseAdmin` y añadidos `dynamic = 'force-dynamic'` + `maxDuration = 30`.
 */
import { supabaseAdmin } from '@/lib/supabase'
import { NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export async function GET(request: Request) {
  try {
    const auth = await verifyStaffAuth(request, {
      allowedRoles: ['admin', 'administrador', 'supervisor'],
      allowCron: true,
    })
    if (!auth.authorized) {
      return (
        auth.response ||
        NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
      )
    }

    const [usersRes, storesRes, inspRes] = await Promise.all([
      supabaseAdmin.from('users').select('id', { count: 'exact', head: true }),
      supabaseAdmin.from('stores').select('id', { count: 'exact', head: true }),
      supabaseAdmin.from('supervisor_inspections').select('id', { count: 'exact', head: true }),
    ])

    const { count: salesCount } = await supabaseAdmin
      .from('sales_daily_cache')
      .select('id', { count: 'exact', head: true })

    const currentYearLa = parseInt(
      new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric' }).format(new Date()),
      10
    )
    const maxYear = Number.isFinite(currentYearLa) && currentYearLa >= 2026 ? currentYearLa : 2026
    const years: number[] = []
    for (let y = 2020; y <= maxYear; y++) years.push(y)

    const salesByYear: Record<string, number> = {}
    for (const y of years) {
      const { count } = await supabaseAdmin
        .from('sales_daily_cache')
        .select('id', { count: 'exact', head: true })
        .gte('business_date', `${y}-01-01`)
        .lte('business_date', `${y}-12-31`)
      salesByYear[String(y)] = count || 0
    }

    return NextResponse.json({
      users: usersRes.count ?? 0,
      stores: storesRes.count ?? 0,
      inspections: inspRes.count ?? 0,
      total_sales_records: salesCount ?? 0,
      sales_progress: salesByYear,
    })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || 'Error interno' }, { status: 500 })
  }
}
