/**
 * @module api/cron/sync-sales
 * @description Daily Vercel cron handler that synchronizes sales metrics from Toast API to the Supabase cache for the last 3 business days.
 * 
 * @businessRules
 * - **Ventana de Sincronización (Last 3 Days)**: Sincroniza los últimos 3 días de ventas para capturar ajustes tardíos de gerentes (Manager Edits), actualizaciones de reembolsos (Refunds) o transacciones anuladas (Voids).
 * - **Regla de las 6:00 AM**: Si se ejecuta antes de las 6:00 AM, el día de negocio actual aún no ha cerrado.
 * - **Upsert Atómico**: Inserta o actualiza directamente en `sales_daily_cache` con `{ onConflict: 'store_id,business_date' }` para garantizar cero pérdida de datos ante interrupciones de red.
 * 
 * @dataFlow
 * - Vercel Cron -> GET /api/cron/sync-sales -> Llama a `fetchToastData` (con `skipCache: true`) -> Upsert en `sales_daily_cache`.
 *
 * @notes
 * - Blindaje Fail-Closed (`verifyStaffAuth`): exige `CRON_SECRET` o sesión `admin`/`supervisor`.
 * - [2026-11-23] Filtra filas con `hasError` y protege ventas positivas previas contra sobrescrituras `$0` ante fallos parciales de Toast API.
 * - [2026-12-28] Fail-closed al leer `existingRows` de `sales_daily_cache`: si el `SELECT` falla, aborta ese día y responde HTTP 500 para jamás desactivar el guard anti-cero con un mapa vacío.
 */
import { NextResponse } from 'next/server'
import { fetchToastData } from '@/lib/toast-api'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { verifyStaffAuth } from '@/lib/auth-server'
import { shouldAllowSalesCacheUpsert } from '@/lib/inventory/food-cost-sales-resolver'
import { syncGavilanPosToEcosystemCache } from '@/lib/gavilan-pos/ecosystem-bridge'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

export async function GET(request: Request) {
    try {
        const auth = await verifyStaffAuth(request, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
        if (!auth.authorized) {
            return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
        }

        // 1. Obtener fecha actual en Los Ángeles
        const now = new Date()
        const laNow = new Date(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }))

        // Si es antes de las 6 AM, el día en curso es el de ayer
        if (laNow.getHours() < 6) {
            laNow.setDate(laNow.getDate() - 1)
        }

        const results = []
        const datesToSync: string[] = []
        for (let i = 1; i <= 3; i++) {
            const d = new Date(laNow)
            d.setDate(d.getDate() - i)
            const y = d.getFullYear()
            const m = String(d.getMonth() + 1).padStart(2, '0')
            const day = String(d.getDate()).padStart(2, '0')
            datesToSync.push(`${y}-${m}-${day}`)
        }
        console.log(`⏰ [CRON] Iniciando sincronización de ventas para: ${datesToSync.join(', ')}`)

        const supabase = await getSupabaseAdminClient()

        // Dual-Engine POS Router: respect stores.pos_engine ('TOAST' | 'HYBRID' | 'GAVILAN_POS')
        const { data: engineStores } = await supabase
            .from('stores')
            .select('id, external_id, pos_engine')
            .eq('is_active', true)
        const gavilanOnlyGuids = new Set<string>()
        const gavilanSyncStoreIds: number[] = []
        for (const s of engineStores || []) {
            const eng = String((s as any).pos_engine || 'TOAST').toUpperCase()
            if (eng === 'GAVILAN_POS') {
                if ((s as any).external_id) gavilanOnlyGuids.add(String((s as any).external_id))
                gavilanSyncStoreIds.push(Number((s as any).id))
            } else if (eng === 'HYBRID') {
                gavilanSyncStoreIds.push(Number((s as any).id))
            }
        }

        let hadExistingReadError = false

        for (const dateStr of datesToSync) {
            try {
                // Ejecutar sincronización para cada día
                const { rows, connectionError } = await fetchToastData({
                    storeIds: 'all',
                    startDate: dateStr,
                    endDate: dateStr,
                    groupBy: 'day',
                    skipCache: true
                })

                const existingSalesMap = new Map<string, number>()
                if (rows.length > 0) {
                    const { data: existingRows, error: existingErr } = await supabase
                        .from('sales_daily_cache')
                        .select('store_id, net_sales')
                        .eq('business_date', dateStr)
                    if (existingErr) {
                        hadExistingReadError = true
                        console.error(`❌ [CRON] Error leyendo ventas previas en sales_daily_cache para ${dateStr} (fail-closed, abortando upsert):`, existingErr.message)
                        results.push({ date: dateStr, success: false, error: `existing_sales_read_failed: ${existingErr.message}` })
                        continue
                    }
                    existingRows?.forEach((er: any) => {
                        existingSalesMap.set(er.store_id, Number(er.net_sales) || 0)
                    })
                }

                const safeRows = rows.filter(r =>
                    !gavilanOnlyGuids.has(String(r.storeId)) &&
                    shouldAllowSalesCacheUpsert(r, existingSalesMap.get(r.storeId))
                )

                if (connectionError && safeRows.length === 0) {
                    console.error(`❌ [CRON] Error conectando a Toast para ${dateStr}: ${connectionError}`)
                    results.push({ date: dateStr, success: false, error: connectionError })
                    continue
                }

                // --- SAVE TO SUPABASE ---
                if (safeRows.length > 0) {
                    const dbRows = safeRows.map(r => ({
                        store_id: r.storeId,
                        store_name: r.storeName || 'Unknown Store',
                        business_date: dateStr,
                        net_sales: r.netSales,
                        gross_sales: r.grossSales,
                        discounts: r.discounts,
                        tips: r.tips,
                        taxes: r.taxes,
                        service_charges: r.serviceCharges,
                        order_count: r.orderCount,
                        guest_count: r.guestCount,
                        labor_cost: r.laborCost,
                        labor_hours: r.totalHours,
                        hourly_data: r.hourlySales || {},
                        hourly_tickets: r.hourlyTickets || {},
                        hourly_labor: r.hourlyLabor || {},
                        uber_sales: r.uberSales || 0,
                        doordash_sales: r.doordashSales || 0,
                        grubhub_sales: r.grubhubSales || 0,
                        ebt_count: r.ebtCount || 0,
                        ebt_amount: r.ebtAmount || 0,
                        updated_at: new Date().toISOString()
                    }))

                    const { error: upsertError } = await supabase
                        .from('sales_daily_cache')
                        .upsert(dbRows, { onConflict: 'store_id,business_date' })

                    if (upsertError) {
                        console.error(`❌ [CRON] DB Save Error para ${dateStr}:`, upsertError)
                        results.push({ date: dateStr, success: false, error: upsertError.message })
                        continue
                    }
                    const skippedCount = rows.length - safeRows.length
                    console.log(`💾 [CRON] Guardado en DB para ${dateStr}: ${dbRows.length} filas${skippedCount > 0 ? ` (${skippedCount} omitidas por error/anti-cero)` : ''}.`)
                    results.push({ date: dateStr, success: true, count: dbRows.length, skipped: skippedCount })
                } else {
                    results.push({ date: dateStr, success: true, count: 0 })
                }

                // Dual-Engine sync for any store running on GAVILAN_POS or HYBRID
                for (const storeNum of gavilanSyncStoreIds) {
                    const gRes = await syncGavilanPosToEcosystemCache(supabase, storeNum, dateStr)
                    results.push({ date: dateStr, gavilanStore: storeNum, mode: gRes.modeApplied, ok: gRes.ok, orders: gRes.aggregated?.activeOrderCount ?? 0 })
                }
            } catch (err: any) {
                console.error(`💥 [CRON] Error en día ${dateStr}:`, err)
                results.push({ date: dateStr, success: false, error: err.message })
            }
        }

        console.log(`✅ [CRON] Sincronización masiva completada${hadExistingReadError ? ' (con errores fail-closed al leer ventas previas)' : ''}.`)

        return NextResponse.json(
            {
                success: !hadExistingReadError,
                results,
                processed_at: new Date().toISOString()
            },
            { status: hadExistingReadError ? 500 : 200 }
        )

    } catch (error: any) {
        console.error(`💥 [CRON] Error crítico total:`, error)
        return NextResponse.json({ error: error.message }, { status: 500 })
    }
}
