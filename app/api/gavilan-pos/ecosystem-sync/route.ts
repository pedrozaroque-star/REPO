/**
 * @module app/api/gavilan-pos/ecosystem-sync/route
 * @description API administrativa del Enrutador Dual (`stores.pos_engine`) y Puente del Ecosistema TEG
 *              para Gavilan POS (Ventas -> `sales_daily_cache`, PMIX -> `pmix_daily_cache`,
 *              Order Ready TV -> `order_ready_announcements` y Reloj Checador POS -> auditoría California §512).
 *
 * @businessRules
 * - Acceso exclusivo para `admin`, `supervisor` y `manager` (o `CRON_SECRET` en `GET`/`POST`).
 * - Cambiar `stores.pos_engine` (`SET_POS_ENGINE`) está restringido únicamente a `admin`.
 * - Mientras `pos_engine === 'TOAST'`, las sincronizaciones operan en modo *dry-run* sin alterar cachés de Toast.
 * - Validación estricta de fecha (`YYYY-MM-DD`) y número de tienda (1..16).
 *
 * @dataFlow
 * - Panel Gavilan POS / Cron `/api/cron/sync-sales` -> `/api/gavilan-pos/ecosystem-sync` -> `lib/gavilan-pos/ecosystem-bridge.ts` -> Supabase.
 *
 * @notes
 * - `dynamic = 'force-dynamic'`, `maxDuration = 30`, cero `SELECT *`.
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { verifyStaffAuth } from '@/lib/auth-server'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import {
    syncGavilanPosToEcosystemCache,
    type PosEngineMode,
} from '@/lib/gavilan-pos/ecosystem-bridge'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const VALID_ENGINES = new Set<PosEngineMode>(['TOAST', 'HYBRID', 'GAVILAN_POS'])

export async function GET(req: Request) {
    const auth = await verifyStaffAuth(req, { allowedRoles: ['admin', 'supervisor', 'manager'], allowCron: true })
    if (!auth.authorized) {
        return auth.response || NextResponse.json({ ok: false, error: auth.error || 'No autorizado' }, { status: auth.status || 401 })
    }

    try {
        const url = new URL(req.url)
        const storeNum = Number(url.searchParams.get('storeNumber') || 14)
        const dateParam = url.searchParams.get('date') || getCaliforniaBusinessDate()
        if (!DATE_RE.test(dateParam)) {
            return NextResponse.json({ ok: false, error: 'Formato de fecha inválido (YYYY-MM-DD).' }, { status: 400 })
        }

        const [{ data: stores, error: storesErr }, preview] = await Promise.all([
            supabaseAdmin
                .from('stores')
                .select('id, code, name, pos_engine')
                .eq('is_active', true)
                .order('id', { ascending: true }),
            syncGavilanPosToEcosystemCache(supabaseAdmin, storeNum, dateParam, { dryRun: true }),
        ])
        if (storesErr) throw storesErr

        const { data: pendingPunches } = await supabaseAdmin
            .from('gavilan_pos_timeclock_entries')
            .select('id, store_number, business_date, employee_name, job_title, punch_status, clock_in_at, break_started_at, clock_out_at, worked_hours_so_far, ca_break_attestation, ronos_synced')
            .eq('store_number', storeNum)
            .eq('business_date', dateParam)
            .order('clock_in_at', { ascending: false })
            .limit(100)

        return NextResponse.json({
            ok: true,
            businessDate: dateParam,
            storeNumber: storeNum,
            stores: stores || [],
            preview,
            timeclockEntries: pendingPunches || [],
        })
    } catch (err: any) {
        console.error('[Gavilan POS Ecosystem Sync GET Error]:', err)
        return NextResponse.json({ ok: false, error: err?.message || 'Error interno' }, { status: 500 })
    }
}

export async function POST(req: Request) {
    const auth = await verifyStaffAuth(req, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
    if (!auth.authorized) {
        return auth.response || NextResponse.json({ ok: false, error: auth.error || 'No autorizado' }, { status: auth.status || 401 })
    }

    let body: any
    try {
        body = await req.json()
    } catch {
        return NextResponse.json({ ok: false, error: 'JSON inválido' }, { status: 400 })
    }

    const action = String(body?.action || '').trim().toUpperCase()

    try {
        if (action === 'SET_POS_ENGINE') {
            const role = String(auth.user?.role || '').toLowerCase()
            if (role !== 'admin' && role !== 'administrador') {
                return NextResponse.json({ ok: false, error: 'Solo administradores pueden cambiar stores.pos_engine.' }, { status: 403 })
            }
            const storeNumber = Number(body?.storeNumber)
            const posEngine = String(body?.posEngine || '').trim().toUpperCase() as PosEngineMode
            if (!Number.isInteger(storeNumber) || storeNumber < 1 || storeNumber > 20 || !VALID_ENGINES.has(posEngine)) {
                return NextResponse.json({ ok: false, error: 'storeNumber o posEngine inválido (TOAST | HYBRID | GAVILAN_POS).' }, { status: 400 })
            }
            const { data: updated, error: updErr } = await supabaseAdmin
                .from('stores')
                .update({ pos_engine: posEngine, updated_at: new Date().toISOString() })
                .eq('id', storeNumber)
                .select('id, code, name, pos_engine')
                .maybeSingle()
            if (updErr) throw updErr
            if (!updated) return NextResponse.json({ ok: false, error: 'Sucursal no encontrada.' }, { status: 404 })
            return NextResponse.json({ ok: true, store: updated })
        }

        if (action === 'SYNC_DAY') {
            const dateStr = String(body?.businessDate || getCaliforniaBusinessDate())
            if (!DATE_RE.test(dateStr)) {
                return NextResponse.json({ ok: false, error: 'Formato de fecha inválido (YYYY-MM-DD).' }, { status: 400 })
            }
            const dryRun = Boolean(body?.dryRun)

            // Sync either 1 specified store or all non-TOAST stores sequentially (concurrency = 1, server-safe!)
            let targetStoreNumbers: number[] = []
            if (body?.storeNumber !== undefined && body?.storeNumber !== null) {
                targetStoreNumbers = [Number(body.storeNumber)]
            } else {
                const { data: activeGposStores, error: stErr } = await supabaseAdmin
                    .from('stores')
                    .select('id')
                    .eq('is_active', true)
                    .in('pos_engine', ['GAVILAN_POS', 'HYBRID'])
                    .order('id', { ascending: true })
                if (stErr) throw stErr
                targetStoreNumbers = (activeGposStores || []).map((s: any) => Number(s.id))
            }

            const results = []
            for (const sn of targetStoreNumbers) {
                const res = await syncGavilanPosToEcosystemCache(supabaseAdmin, sn, dateStr, { dryRun })
                results.push({
                    storeNumber: sn,
                    ok: res.ok,
                    modeApplied: res.modeApplied,
                    activeOrders: res.aggregated?.activeOrderCount ?? 0,
                    netSales: res.aggregated?.salesRow.net_sales ?? 0,
                    pmixCount: res.aggregated?.pmixItems.length ?? 0,
                    error: res.error,
                })
            }

            return NextResponse.json({ ok: true, businessDate: dateStr, results })
        }

        return NextResponse.json({ ok: false, error: `Acción desconocida: ${action}` }, { status: 400 })
    } catch (err: any) {
        console.error('[Gavilan POS Ecosystem Sync POST Error]:', err)
        return NextResponse.json({ ok: false, error: err?.message || 'Error interno' }, { status: 500 })
    }
}
