/**
 * @module api/inventory/anomalies
 * @description API para leer y resolver anomalías de Food Cost.
 *
 * @businessRules
 * - GET: Retorna anomalías no resueltas ordenadas por severidad y fecha.
 * - PATCH: Marca una anomalía como resuelta (resolved=true).
 *
 * @dataFlow
 * - Lee de: food_cost_anomalies
 * - Escribe en: food_cost_anomalies (solo campo resolved/resolved_at)
 *
 * @notes
 * - [2026-07-27] Creado para complementar la Capa B (cron anomaly detection).
 *   El cron escribe anomalías y este endpoint las sirve al dashboard.
 */
import { NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { verifyStaffAuth } from '@/lib/auth-server'

const ANOMALY_WRITE_ROLES = [
    'admin',
    'supervisor',
    'manager',
    'asistente',
    'assistant',
    'general_manager',
    'accounting',
    'contador',
]

export async function GET(request: Request) {
    const auth = await verifyStaffAuth(request, { allowCron: true })
    if (!auth.authorized) return auth.response!

    const supabase = await getSupabaseAdminClient()

    const { data, error } = await supabase
        .from('food_cost_anomalies')
        .select('*')
        .eq('resolved', false)
        .order('severity', { ascending: true })  // critical first
        .order('business_date', { ascending: false })
        .order('id', { ascending: true })
        .limit(20)

    if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json({ data }, {
        headers: { 'Cache-Control': 'private, max-age=30' },
    })
}

export async function PATCH(request: Request) {
    const auth = await verifyStaffAuth(request, { allowedRoles: ANOMALY_WRITE_ROLES, allowCron: false })
    if (!auth.authorized) return auth.response!

    const supabase = await getSupabaseAdminClient()
    let id: string | undefined
    try {
        const body = await request.json()
        id = body?.id
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    if (!id) {
        return NextResponse.json({ error: 'Missing id' }, { status: 400 })
    }

    const { error } = await supabase
        .from('food_cost_anomalies')
        .update({
            resolved: true,
            resolved_at: new Date().toISOString(),
            resolved_by: auth.user?.email || 'manual'
        })
        .eq('id', id)

    if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json({ success: true })
}
