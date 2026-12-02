/**
 * @module api/integrity/verify-day/route
 * @description Verifies sales and labor integrity between live Toast API data and Supabase sales_daily_cache, auto-healing any data drift silently.
 * @businessRules
 * - Only checks strictly CLOSED past business dates (`date < getBusinessDateLA()`, 6:00 AM rule in `America/Los_Angeles`). Never touches Today, Future, or unclosed Yesterday before 6:00 AM LA.
 * - Auto-heals discrepancies exceeding $5.00 in Net Sales or Labor.
 * - Preserves complete granular hourly sales, tickets, labor curves, and EBT amounts during healing.
 * - Never overwrites valid cached sales with `$0` or failed Toast rows (`hasError`), and never wipes valid cached `labor_cost` to `$0` if Toast Labor API times out.
 * - Requires authenticated user with `admin`/`supervisor` role (verified live via `getServerUser`) or `CRON_SECRET`.
 * @dataFlow
 * - Client -> POST /api/integrity/verify-day -> Validate Closed Date -> Read Supabase `sales_daily_cache` -> Toast API (`skipCache: true, readOnly: true`) -> Compare -> Guarded Upsert -> Response.
 * @notes
 * - [2026-11-23] FIX CRÍTICO (5 bugs): (1) Corregido orden invertido pasando `readOnly: true` a `fetchToastData` y leyendo `sales_daily_cache` antes de curar; (2) Bloqueo estricto de hoy, fechas futuras y ayer <6:00 AM LA; (3) Filtro `hasError` + `shouldAllowSalesCacheUpsert` para nunca sobrescribir ventas reales con `$0`; (4) Preservación de `labor_cost`/`labor_hours`/`hourly_labor` válidos ante fallo/timeout de Toast Labor API y de `hourly_tickets` si llega vacío; (5) Validación estricta de `healError`, y auth fail-closed `admin`/`supervisor`/`CRON_SECRET`.
 * - [2026-12-02] FIX CRÍTICO (Oleada 1 + Protección DB): (1) Reemplazado `SELECT *` en `sales_daily_cache` por proyección escalar estricta (`hourly_tickets`/`hourly_labor` JSONB solo se consultan puntualmente si alguna sucursal a curar requiere preservar curvas cacheadas); (2) Eliminado el `DELETE` destructivo sobre `food_cost_daily_cache` que dejaba 0 filas huérfanas (incluyendo curaciones exclusivas de labor): ahora solo actúa cuando `net_sales` cambió realmente (`> $0.50` o faltaba), actualizando `net_sales`/`cost_percentage`/`packaging_percentage` atómicamente in-place primero y disparando recálculo no destructivo vía `foodCostGet` (UPSERT).
 */

import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { fetchToastData } from '@/lib/toast-api'
import { buildInternalCronAuthHeaders, getServerUser, getCronSecret, safeTimingEqual } from '@/lib/auth-server'
import {
    calculateSafeFoodCostPct,
    calculateSafePackagingCostPct,
    getBusinessDateLA,
    isValidIsoDate,
    resolveCachedFoodCostDollars,
    shouldAllowSalesCacheUpsert,
} from '@/lib/inventory/food-cost-sales-resolver'
import { GET as foodCostGet } from '@/app/api/inventory/food-cost/route'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

const VERIFY_ALLOWED_ROLES = ['admin', 'administrador', 'supervisor']

export async function POST(req: NextRequest) {
    try {
        // 1. Fail-closed Auth: allow CRON_SECRET OR live-verified active admin/supervisor
        const cronSecret = getCronSecret()
        const cronHeader = req.headers.get('x-cron-auth') || req.headers.get('authorization') || ''
        const isCronAuthorized = Boolean(
            cronSecret &&
            cronHeader &&
            (safeTimingEqual(cronHeader, `Bearer ${cronSecret}`) || safeTimingEqual(cronHeader, cronSecret))
        )
        if (!isCronAuthorized) {
            const user = await getServerUser(req)
            if (!user) {
                return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
            }
            const role = (user.role || '').trim().toLowerCase()
            if (!VERIFY_ALLOWED_ROLES.includes(role)) {
                return NextResponse.json({ error: 'Forbidden: Admins & Supervisors Only' }, { status: 403 })
            }
        }

        let body: any
        try {
            body = await req.json()
        } catch {
            return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
        }

        const date = typeof body?.date === 'string' ? body.date.trim() : ''
        const storeIds = typeof body?.storeIds === 'string' && body.storeIds.trim() ? body.storeIds.trim() : 'all'

        if (!isValidIsoDate(date)) {
            return NextResponse.json({ error: 'Valid ISO date (YYYY-MM-DD) required' }, { status: 400 })
        }

        // Strict Business Day Guard (6:00 AM LA rule): only allow strictly CLOSED past days
        const activeBusinessDateLA = getBusinessDateLA()
        if (date >= activeBusinessDateLA) {
            return NextResponse.json(
                {
                    status: 'skipped',
                    error: `Only closed past business dates (< ${activeBusinessDateLA}) can be integrity-healed`,
                },
                { status: 400 }
            )
        }

        console.log(`🕵️ [INTEGRITY] Verifying integrity for closed date ${date} (Stores: ${storeIds})...`)

        // 2. Fetch CACHED Data FIRST using scalar projection ONLY (no JSONB hourly_data/hourly_tickets/hourly_labor)
        const supabase = await getSupabaseAdminClient()
        let cacheQuery = supabase
            .from('sales_daily_cache')
            .select('store_id, store_name, net_sales, gross_sales, labor_cost, labor_hours, order_count')
            .eq('business_date', date)

        if (storeIds !== 'all') {
            const requestedIds = storeIds.split(',').map((s: string) => s.trim()).filter(Boolean)
            if (requestedIds.length > 0) {
                cacheQuery = cacheQuery.in('store_id', requestedIds)
            }
        }

        const { data: cachedRows, error: cacheReadError } = await cacheQuery
        if (cacheReadError) {
            console.error('[INTEGRITY] Failed to read sales_daily_cache:', cacheReadError.message)
            return NextResponse.json({ status: 'error', message: 'Cache read failed' }, { status: 500 })
        }

        const cacheMap = new Map<string, any>()
        cachedRows?.forEach((r: any) => cacheMap.set(r.store_id, r))

        // 3. Fetch CURRENT Toast Data (Live) ignoring cache, in READ-ONLY mode so verify-day controls all upserts
        const toastData = await fetchToastData({
            startDate: date,
            endDate: date,
            storeIds,
            groupBy: 'day',
            skipCache: true,
            fastMode: false,
            readOnly: true,
        })

        const allLiveRows = toastData.rows || []
        const healthyLiveRows = allLiveRows.filter((r) => !r.hasError)

        if (healthyLiveRows.length === 0) {
            return NextResponse.json(
                { status: 'error', message: toastData.connectionError || 'No healthy data received from Toast' },
                { status: 502 }
            )
        }

        // 4. Compare & Build Guarded Heal Payloads
        const fixedStores: string[] = []
        const salesChangedByStore = new Map<string, number>()
        const pendingHeals: Array<{
            liveRow: any
            cached: any
            preserveCachedLabor: boolean
            effectiveLaborCost: number
            effectiveLaborHours: number
            needsJsonbFallback: boolean
        }> = []

        for (const liveRow of healthyLiveRows) {
            const cached = cacheMap.get(liveRow.storeId)

            // Guardrail: never overwrite existing positive sales with $0 / 0 orders
            if (!shouldAllowSalesCacheUpsert(liveRow, cached?.net_sales)) {
                console.warn(`🛡️ [INTEGRITY] Skipped potential $0 clobber for ${liveRow.storeName} (${liveRow.storeId})`)
                continue
            }

            // Guardrail: if Toast Labor API failed/timed out and returned $0 while sales > 0 and cache had valid labor, preserve cached labor
            const cachedLaborCost = Number(cached?.labor_cost || 0)
            const preserveCachedLabor =
                Boolean(cached) &&
                cachedLaborCost > 0 &&
                (Boolean(liveRow.laborHasError) || (Number(liveRow.laborCost || 0) <= 0 && Number(liveRow.netSales || 0) > 0))

            const effectiveLaborCost = preserveCachedLabor ? cachedLaborCost : Number(liveRow.laborCost || 0)
            const effectiveLaborHours = preserveCachedLabor ? Number(cached?.labor_hours || 0) : Number(liveRow.totalHours || 0)

            const salesDiff = Math.abs((liveRow.netSales || 0) - Number(cached?.net_sales || 0))
            const laborDiff = Math.abs(effectiveLaborCost - cachedLaborCost)

            if (!cached || salesDiff > 5.00 || laborDiff > 5.00) {
                console.warn(`⚠️ [INTEGRITY] Discrepancy found for ${liveRow.storeName}: Sales diff $${salesDiff.toFixed(2)}, Labor diff $${laborDiff.toFixed(2)}`)
                const hasLiveHourlyLabor = Boolean(liveRow.hourlyLabor && Object.keys(liveRow.hourlyLabor).length > 0)
                const hasLiveHourlyTickets = Boolean(liveRow.hourlyTickets && Object.keys(liveRow.hourlyTickets).length > 0)
                const needsJsonbFallback = Boolean(cached) && (preserveCachedLabor || !hasLiveHourlyLabor || !hasLiveHourlyTickets)

                pendingHeals.push({
                    liveRow,
                    cached,
                    preserveCachedLabor,
                    effectiveLaborCost,
                    effectiveLaborHours,
                    needsJsonbFallback,
                })
                fixedStores.push(liveRow.storeName)

                // Track ONLY stores where net_sales genuinely changed (> $0.50) or was missing
                if (!cached || salesDiff > 0.50) {
                    salesChangedByStore.set(liveRow.storeId, Number(liveRow.netSales || 0))
                }
            }
        }

        // Targeted JSONB fallback ONLY for healed stores missing live hourly curves (never on healthy path)
        const jsonbFallbackMap = new Map<string, { hourly_tickets?: any; hourly_labor?: any }>()
        const storesNeedingJsonbFallback = pendingHeals
            .filter((item) => item.needsJsonbFallback)
            .map((item) => item.liveRow.storeId)

        if (storesNeedingJsonbFallback.length > 0) {
            const { data: fallbackRows, error: fallbackErr } = await supabase
                .from('sales_daily_cache')
                .select('store_id, hourly_tickets, hourly_labor')
                .eq('business_date', date)
                .in('store_id', storesNeedingJsonbFallback)

            if (fallbackErr) {
                console.warn('[INTEGRITY] Failed to load fallback hourly curves:', fallbackErr.message)
            } else {
                for (const r of fallbackRows || []) {
                    jsonbFallbackMap.set(r.store_id, {
                        hourly_tickets: r.hourly_tickets,
                        hourly_labor: r.hourly_labor,
                    })
                }
            }
        }

        const nowIso = new Date().toISOString()
        const toHealPayloads = pendingHeals.map(({ liveRow, preserveCachedLabor, effectiveLaborCost, effectiveLaborHours }) => {
            const cachedJsonb = jsonbFallbackMap.get(liveRow.storeId)
            const effectiveHourlyLabor = preserveCachedLabor
                ? (cachedJsonb?.hourly_labor || {})
                : (liveRow.hourlyLabor && Object.keys(liveRow.hourlyLabor).length > 0 ? liveRow.hourlyLabor : (cachedJsonb?.hourly_labor || {}))
            const effectiveHourlyTickets =
                liveRow.hourlyTickets && Object.keys(liveRow.hourlyTickets).length > 0
                    ? liveRow.hourlyTickets
                    : (cachedJsonb?.hourly_tickets || {})

            return {
                business_date: date,
                store_id: liveRow.storeId,
                store_name: liveRow.storeName,
                net_sales: liveRow.netSales,
                gross_sales: liveRow.grossSales,
                discounts: liveRow.discounts,
                tips: liveRow.tips,
                taxes: liveRow.taxes,
                service_charges: liveRow.serviceCharges,
                order_count: liveRow.orderCount,
                guest_count: liveRow.guestCount,
                labor_hours: effectiveLaborHours,
                labor_cost: effectiveLaborCost,
                uber_sales: liveRow.uberSales || 0,
                doordash_sales: liveRow.doordashSales || 0,
                grubhub_sales: liveRow.grubhubSales || 0,
                ebt_count: liveRow.ebtCount || 0,
                ebt_amount: liveRow.ebtAmount || 0,
                hourly_data: liveRow.hourlySales || {},
                hourly_tickets: effectiveHourlyTickets,
                hourly_labor: effectiveHourlyLabor,
                updated_at: nowIso,
            }
        })

        if (toHealPayloads.length > 0) {
            const { error: healError } = await supabase
                .from('sales_daily_cache')
                .upsert(toHealPayloads, { onConflict: 'store_id,business_date' })

            if (healError) {
                console.error('Failed to heal cache batch:', healError)
                return NextResponse.json(
                    { status: 'error', message: 'Failed to persist cache correction' },
                    { status: 500 }
                )
            }

            // NEVER wipe food_cost_daily_cache to 0 orphan rows!
            // Only act if net_sales actually changed (> $0.50); labor-only heals leave food_cost_daily_cache untouched.
            if (salesChangedByStore.size > 0) {
                const changedStoreIds = Array.from(salesChangedByStore.keys())
                try {
                    // Phase 1: Atomic in-place net_sales / % update so food_cost_daily_cache is never left empty
                    const { data: existingFcRows, error: fcReadErr } = await supabase
                        .from('food_cost_daily_cache')
                        .select('store_id, total_cost, food_cost, packaging_cost, net_sales')
                        .eq('business_date', date)
                        .in('store_id', changedStoreIds)

                    if (fcReadErr) {
                        console.warn(`⚠️ [INTEGRITY] Failed to read food_cost_daily_cache for ${date}:`, fcReadErr.message)
                    } else if (existingFcRows && existingFcRows.length > 0) {
                        for (const fcRow of existingFcRows) {
                            const healedSales = salesChangedByStore.get(fcRow.store_id)
                            if (healedSales === undefined || healedSales <= 0) continue
                            const effectiveFoodCost = resolveCachedFoodCostDollars(fcRow)
                            const packagingCost = Number(fcRow.packaging_cost || 0)
                            const { error: fcUpdErr } = await supabase
                                .from('food_cost_daily_cache')
                                .update({
                                    net_sales: Number(healedSales.toFixed(2)),
                                    cost_percentage: calculateSafeFoodCostPct(effectiveFoodCost, healedSales),
                                    packaging_percentage: calculateSafePackagingCostPct(packagingCost, healedSales),
                                    updated_at: nowIso,
                                })
                                .eq('business_date', date)
                                .eq('store_id', fcRow.store_id)
                            if (fcUpdErr) {
                                console.warn(`⚠️ [INTEGRITY] Atomic net_sales update failed for ${fcRow.store_id} (${date}):`, fcUpdErr.message)
                            }
                        }
                        console.log(`🔄 [INTEGRITY] Updated food_cost_daily_cache net_sales in-place for ${existingFcRows.length} store(s) on ${date}`)
                    }

                    // Phase 2: Trigger non-destructive in-process recalculation (UPSERT) so food_cost & packaging_cost also refresh cleanly
                    const recalcReq = new NextRequest(
                        `http://localhost:3000/api/inventory/food-cost?storeId=all&startDate=${date}&endDate=${date}&bypassCache=1`,
                        { headers: buildInternalCronAuthHeaders(req) }
                    )
                    const recalcRes = await foodCostGet(recalcReq)
                    if (!recalcRes.ok) {
                        const errSnippet = await recalcRes.text().catch(() => '')
                        console.warn(`⚠️ [INTEGRITY] In-process food-cost refresh returned ${recalcRes.status} for ${date}: ${errSnippet.slice(0, 160)}`)
                    } else {
                        console.log(`✅ [INTEGRITY] Recalculated and upserted food_cost_daily_cache for ${date} after net_sales heal`)
                    }
                } catch (fcSyncErr: any) {
                    console.warn(`⚠️ [INTEGRITY] Non-fatal food_cost_daily_cache refresh error for ${date}:`, fcSyncErr?.message || fcSyncErr)
                }
            } else {
                console.log(`ℹ️ [INTEGRITY] Labor-only heal for ${date} (net_sales delta <= $0.50); food_cost_daily_cache preserved untouched.`)
            }
        }

        // 5. Construct Fresh Data Payload (only from healthy rows)
        const summary = {
            netSales: 0,
            grossSales: 0,
            discounts: 0,
            tips: 0,
            laborCost: 0,
            laborHours: 0,
            orders: 0,
            guests: 0,
        }

        const hourlyData: Record<number, number> = {}
        const hourlyTickets: Record<number, number> = {}

        healthyLiveRows.forEach((r) => {
            summary.netSales += r.netSales || 0
            summary.grossSales += r.grossSales || 0
            summary.discounts += r.discounts || 0
            summary.tips += r.tips || 0
            summary.laborCost += r.laborCost || 0
            summary.laborHours += r.totalHours || 0
            summary.orders += r.orderCount || 0
            summary.guests += r.guestCount || 0

            if (r.hourlySales) {
                Object.entries(r.hourlySales).forEach(([h, val]) => {
                    const hour = Number(h)
                    hourlyData[hour] = (hourlyData[hour] || 0) + Number(val)
                })
            }
            if (r.hourlyTickets) {
                Object.entries(r.hourlyTickets).forEach(([h, val]) => {
                    const hour = Number(h)
                    hourlyTickets[hour] = (hourlyTickets[hour] || 0) + Number(val)
                })
            }
        })

        const freshDataPayload = {
            summary,
            data: healthyLiveRows.map((r) => ({
                ...r,
                labor_cost: r.laborCost,
                labor_hours: r.totalHours,
                net_sales: r.netSales,
            })),
            hourlyData,
            hourlyTickets,
        }

        if (toHealPayloads.length > 0) {
            console.log(`✅ [INTEGRITY] Healed ${toHealPayloads.length} stores: ${fixedStores.join(', ')}`)
            return NextResponse.json({
                status: 'corrected',
                fixed: fixedStores,
                skippedErrored: allLiveRows.length - healthyLiveRows.length,
                message: `Corregidas discrepancias en: ${fixedStores.join(', ')}`,
                freshData: freshDataPayload,
            })
        }

        console.log(`✅ [INTEGRITY] Integrity Verified. No drift detected.`)
        return NextResponse.json({
            status: 'ok',
            skippedErrored: allLiveRows.length - healthyLiveRows.length,
            message: 'Datos verificados (Sincronizados)',
        })
    } catch (e: any) {
        console.error('Integrity Check Failed:', e)
        return NextResponse.json({ status: 'error', error: 'Internal Server Error' }, { status: 500 })
    }
}
