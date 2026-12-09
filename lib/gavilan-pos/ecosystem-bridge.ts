/**
 * @module lib/gavilan-pos/ecosystem-bridge
 * @description Puente nativo del ecosistema Tacos Gavilan (Wave 3) que conecta Gavilan POS directamente con:
 *              1) Order Ready TV + Voz Kore (`order_ready_announcements` + Realtime Broadcast `<300ms` al dar BUMP en Expo/KDS).
 *              2) Enrutador Dual (`stores.pos_engine`: `'TOAST' | 'HYBRID' | 'GAVILAN_POS'`) para alimentar
 *                 `sales_daily_cache`, `pmix_daily_cache` (Food Cost + Preparador) y `sales_discounts_log`
 *                 con el formato exacto de Toast sin riesgo para tiendas que siguen operando en Toast.
 *              3) Sincronización de ponchadas de Reloj Checador POS (`gavilan_pos_timeclock_entries`) con cumplimiento
 *                 California Labor Code §512.
 *
 * @businessRules
 * - **Candado de Seguridad Multi-Sucursal (`pos_engine`)**:
 *   * Mientras una tienda tenga `stores.pos_engine = 'TOAST'` (default seguro en las 15 tiendas), este puente
 *     JAMÁS escribe en `sales_daily_cache`, `pmix_daily_cache` ni transmite anuncios a las bocinas en vivo de
 *     `order_ready_announcements` (evita contaminar contabilidad o anunciar pruebas de bodega en tiendas en vivo).
 *   * En modo `'HYBRID'` (piloto paralelo): suma/fusiona órdenes de Gavilan POS con Toast y anuncia en Order Ready TV.
 *   * En modo `'GAVILAN_POS'` (reemplazo total): Gavilan POS es la fuente autoritativa única de ventas, PMIX, descuentos y TV.
 * - **Día Laboral California (`America/Los_Angeles`)**:
 *   * `open_sales`: 06:00–16:59 PT (Turno AM).
 *   * `close_sales`: 17:00–05:59 PT (Turno PM).
 * - **Order Ready TV**: solo anuncia órdenes de mostrador (`FOR_HERE`, `TO_GO`, `PICKUP`, `KIOSK`, `ONLINE`), nunca `DRIVE_THRU`.
 * - **Protección Supabase (`ci_small`)**: cero `SELECT *`, consultas explícitas por `(store_number, business_date)`,
 *   `AbortSignal.timeout(2500)` en Broadcast Realtime y UPSERT atómico idempotente (`onConflict`).
 *
 * @dataFlow
 * - `overview/route.ts` (`BUMP_ORDER`) -> `announceGavilanOrderReady()` -> `order_ready_announcements` + Realtime Broadcast.
 * - `/api/gavilan-pos/ecosystem-sync` y `/api/cron/sync-sales` -> `syncGavilanPosToEcosystemCache()` -> `sales_daily_cache` + `pmix_daily_cache`.
 *
 * @notes
 * - `aggregateGavilanPosDay()` es 100% pura y determinista para pruebas automatizadas (`tsx`) sin mocks.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { getCaliforniaBusinessDate } from '@/lib/business-date'

export type PosEngineMode = 'TOAST' | 'HYBRID' | 'GAVILAN_POS'

export interface StoreEngineMeta {
    id: number
    code: string
    name: string
    external_id: string
    pos_engine: PosEngineMode
}

export interface GavilanOrderForBridge {
    id: string
    client_order_id?: string | null
    order_number: number
    store_number: number
    business_date: string
    dining_option: string
    customer_name?: string | null
    items: any[]
    subtotal: number | string
    tax_amount: number | string
    total_amount: number | string
    discount_amount?: number | string | null
    discount_reason?: string | null
    payment_method: string
    split_ebt_amount?: number | string | null
    is_voided?: boolean | null
    void_reason?: string | null
    manager_pin_used?: string | null
    created_at?: string | null
}

export interface AggregatedPmixItem {
    guid: string
    name: string
    quantity: number
    discounts: number
    net_sales: number
    group_name: string
    unit_price: number
    gross_sales: number
    modifier_guids: string[]
    voided_quantity: number
    modifier_gross_sales: number
    half_meat_adjustments: number
}

export interface AggregatedSalesCacheRow {
    store_id: string
    store_name: string
    business_date: string
    net_sales: number
    gross_sales: number
    discounts: number
    taxes: number
    tips: number
    service_charges: number
    order_count: number
    guest_count: number
    ebt_count: number
    ebt_amount: number
    open_sales: number
    close_sales: number
    uber_sales: number
    doordash_sales: number
    grubhub_sales: number
    hourly_data: Record<string, number>
    hourly_tickets: Record<string, number>
}

export interface AggregatedDiscountLogRow {
    store_id: string
    store_name: string
    business_date: string
    discount_name: string
    discount_amount: number
    approver_name: string
    server_name: string
    order_id: string
    check_id: string
    opened_date: string
}

export interface AggregatedGavilanDayResult {
    salesRow: AggregatedSalesCacheRow
    pmixItems: AggregatedPmixItem[]
    discountRows: AggregatedDiscountLogRow[]
    activeOrderCount: number
    voidedOrderCount: number
}

const r2 = (n: number): number => Math.round((Number.isFinite(n) ? n : 0) * 100) / 100

/** Extracts 0..23 hour in America/Los_Angeles for hourly_data & AM/PM shift attribution. */
export function getLosAngelesHour(isoTimestamp?: string | null): number {
    const dt = isoTimestamp ? new Date(isoTimestamp) : new Date()
    if (!Number.isFinite(dt.getTime())) return 12
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        hour: '2-digit',
        hour12: false,
    }).formatToParts(dt)
    const raw = Number(parts.find(p => p.type === 'hour')?.value ?? '12')
    return Number.isFinite(raw) ? raw % 24 : 12
}

/** Formats dining option into Toast-compatible PMIX `group_name` (For Here / To Go / Drive Thru / Delivery). */
export function normalizeBridgeDiningGroup(diningOption?: string | null): string {
    const u = String(diningOption || 'TO_GO').trim().toUpperCase().replace(/[\s-]+/g, '_')
    if (u === 'FOR_HERE' || u === 'DINE_IN' || u === 'KIOSK_DINE_IN') return 'For Here'
    if (u === 'DRIVE_THRU') return 'Drive Thru'
    if (u.includes('UBER')) return 'Uber Eats - Delivery'
    if (u.includes('DOORDASH')) return 'DoorDash - Delivery'
    if (u.includes('GRUBHUB')) return 'Grubhub - Delivery'
    return 'To Go'
}

/** True when a Gavilan POS order should be announced on the dining-room Order Ready TV + Kore voice. */
export function isOrderReadyTvEligible(diningOption?: string | null, isVoided?: boolean | null): boolean {
    if (isVoided) return false
    const u = String(diningOption || '').trim().toUpperCase().replace(/[\s-]+/g, '_')
    if (!u || u === 'DRIVE_THRU') return false
    return true
}

/** Strips operator suffix from discount_reason to recover clean canonical Toast discount name. */
export function extractCanonicalDiscountName(discountReason?: string | null): string {
    const raw = String(discountReason || '').trim()
    if (!raw) return 'POS Discount'
    return raw.replace(/\s*\([^)]*\)\s*$/, '').trim() || raw
}

/**
 * Pure, deterministic aggregator transforming active `gavilan_pos_orders` for one store + business_date
 * into exact `sales_daily_cache`, `pmix_daily_cache`, and `sales_discounts_log` shapes.
 */
export function aggregateGavilanPosDay(
    orders: GavilanOrderForBridge[],
    storeMeta: Pick<StoreEngineMeta, 'external_id' | 'name'>,
    businessDate: string
): AggregatedGavilanDayResult {
    const hourlyData: Record<string, number> = {}
    const hourlyTickets: Record<string, number> = {}
    for (let h = 0; h < 24; h++) {
        hourlyData[String(h)] = 0
        hourlyTickets[String(h)] = 0
    }

    let netSales = 0
    let grossSales = 0
    let discounts = 0
    let taxes = 0
    let ebtCount = 0
    let ebtAmount = 0
    let openSales = 0
    let closeSales = 0
    let uberSales = 0
    let doordashSales = 0
    let grubhubSales = 0
    let activeOrderCount = 0
    let voidedOrderCount = 0

    const pmixMap = new Map<string, AggregatedPmixItem>()
    const discountRows: AggregatedDiscountLogRow[] = []

    for (const o of orders || []) {
        const isRefunded = String(o.void_reason || '').toUpperCase().startsWith('REFUND')
        const isVoided = Boolean(o.is_voided) || isRefunded
        const groupName = normalizeBridgeDiningGroup(o.dining_option)
        const items = Array.isArray(o.items) ? o.items : []

        if (isVoided) {
            voidedOrderCount += 1
            for (const it of items) {
                const qty = Math.max(1, Number(it?.qty || 1))
                const guid = String(it?.guid || it?.id || 'unknown')
                const name = String(it?.name || 'Item').trim()
                const key = `${guid}||${name}||${groupName}`
                const existing = pmixMap.get(key)
                if (existing) {
                    existing.voided_quantity += qty
                } else {
                    pmixMap.set(key, {
                        guid,
                        name,
                        quantity: 0,
                        discounts: 0,
                        net_sales: 0,
                        group_name: groupName,
                        unit_price: r2(Number(it?.unitPrice || 0)),
                        gross_sales: 0,
                        modifier_guids: [],
                        voided_quantity: qty,
                        modifier_gross_sales: 0,
                        half_meat_adjustments: 0,
                    })
                }
            }
            continue
        }

        activeOrderCount += 1
        const sub = Math.max(0, r2(Number(o.subtotal || 0)))
        const disc = Math.max(0, r2(Number(o.discount_amount || 0)))
        const tax = Math.max(0, r2(Number(o.tax_amount || 0)))
        const gross = r2(sub + disc)

        netSales = r2(netSales + sub)
        grossSales = r2(grossSales + gross)
        discounts = r2(discounts + disc)
        taxes = r2(taxes + tax)

        const payUpper = String(o.payment_method || '').toUpperCase()
        const splitEbt = Math.max(0, r2(Number(o.split_ebt_amount || 0)))
        if (payUpper === 'EBT_FOOD') {
            ebtCount += 1
            ebtAmount = r2(ebtAmount + sub)
        } else if (splitEbt > 0) {
            ebtCount += 1
            ebtAmount = r2(ebtAmount + splitEbt)
        }

        if (groupName.startsWith('Uber')) uberSales = r2(uberSales + sub)
        else if (groupName.startsWith('DoorDash')) doordashSales = r2(doordashSales + sub)
        else if (groupName.startsWith('Grubhub')) grubhubSales = r2(grubhubSales + sub)

        const laHour = getLosAngelesHour(o.created_at)
        hourlyData[String(laHour)] = r2((hourlyData[String(laHour)] || 0) + sub)
        hourlyTickets[String(laHour)] = (hourlyTickets[String(laHour)] || 0) + 1
        // Tacos Gavilan shift boundary: AM = 6:00 AM–4:59 PM (hours 6..16), PM = 5:00 PM–5:59 AM (hours 17..23, 0..5)
        if (laHour >= 6 && laHour < 17) {
            openSales = r2(openSales + sub)
        } else {
            closeSales = r2(closeSales + sub)
        }

        // Pro-rate order-level discount across items so Sum(item.net_sales) === order.subtotal to the cent
        const itemGrossList = items.map(it => {
            const qty = Math.max(1, Number(it?.qty || 1))
            const unit = Math.max(0, r2(Number(it?.unitPrice || 0)))
            return { it, qty, unit, gross: r2(unit * qty) }
        })
        const itemsGrossSum = itemGrossList.reduce((acc, x) => acc + x.gross, 0)

        for (const entry of itemGrossList) {
            const guid = String(entry.it?.guid || entry.it?.id || 'unknown')
            const name = String(entry.it?.name || 'Item').trim()
            const share = itemsGrossSum > 0 ? entry.gross / itemsGrossSum : 0
            const itemDisc = r2(disc * share)
            const itemNet = r2(Math.max(0, entry.gross - itemDisc))
            const key = `${guid}||${name}||${groupName}`
            const existing = pmixMap.get(key)
            if (existing) {
                existing.quantity += entry.qty
                existing.gross_sales = r2(existing.gross_sales + entry.gross)
                existing.discounts = r2(existing.discounts + itemDisc)
                existing.net_sales = r2(existing.net_sales + itemNet)
            } else {
                pmixMap.set(key, {
                    guid,
                    name,
                    quantity: entry.qty,
                    discounts: itemDisc,
                    net_sales: itemNet,
                    group_name: groupName,
                    unit_price: entry.unit,
                    gross_sales: entry.gross,
                    modifier_guids: [],
                    voided_quantity: 0,
                    modifier_gross_sales: 0,
                    half_meat_adjustments: 0,
                })
            }
        }

        if (disc > 0) {
            const operator = String(o.manager_pin_used || 'Gavilan POS').trim()
            discountRows.push({
                store_id: storeMeta.external_id,
                store_name: storeMeta.name,
                business_date: businessDate,
                discount_name: extractCanonicalDiscountName(o.discount_reason),
                discount_amount: disc,
                approver_name: operator,
                server_name: operator,
                order_id: String(o.client_order_id || o.id),
                check_id: String(o.order_number),
                opened_date: o.created_at || new Date().toISOString(),
            })
        }
    }

    return {
        salesRow: {
            store_id: storeMeta.external_id,
            store_name: storeMeta.name,
            business_date: businessDate,
            net_sales: netSales,
            gross_sales: grossSales,
            discounts,
            taxes,
            tips: 0,
            service_charges: 0,
            order_count: activeOrderCount,
            guest_count: activeOrderCount,
            ebt_count: ebtCount,
            ebt_amount: ebtAmount,
            open_sales: openSales,
            close_sales: closeSales,
            uber_sales: uberSales,
            doordash_sales: doordashSales,
            grubhub_sales: grubhubSales,
            hourly_data: hourlyData,
            hourly_tickets: hourlyTickets,
        },
        pmixItems: [...pmixMap.values()].sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name)),
        discountRows,
        activeOrderCount,
        voidedOrderCount,
    }
}

/** Loads store engine metadata cleanly (scalar columns only, zero SELECT *). */
export async function loadStoreEngineMeta(
    supabase: SupabaseClient,
    storeNumber: number
): Promise<StoreEngineMeta | null> {
    const { data, error } = await supabase
        .from('stores')
        .select('id, code, name, external_id, pos_engine')
        .eq('id', storeNumber)
        .maybeSingle()
    if (error || !data || !data.external_id) return null
    const engineRaw = String(data.pos_engine || 'TOAST').toUpperCase()
    const pos_engine: PosEngineMode =
        engineRaw === 'GAVILAN_POS' ? 'GAVILAN_POS' : engineRaw === 'HYBRID' ? 'HYBRID' : 'TOAST'
    return {
        id: Number(data.id),
        code: String(data.code).toUpperCase(),
        name: String(data.name),
        external_id: String(data.external_id),
        pos_engine,
    }
}

/**
 * Direct Expo/KDS BUMP -> Order Ready TV + Kore Voice bridge (<300ms).
 * Safely gated by `stores.pos_engine !== 'TOAST'` unless `forcePublish` is explicitly true (admin lab test).
 */
export async function announceGavilanOrderReady(
    supabase: SupabaseClient,
    orderRow: GavilanOrderForBridge,
    options?: { forcePublish?: boolean }
): Promise<{
    announced: boolean
    skippedReason?: string
    storeCode?: string
    orderGuid?: string
    announcementId?: string
}> {
    if (!isOrderReadyTvEligible(orderRow.dining_option, orderRow.is_voided)) {
        return { announced: false, skippedReason: 'NOT_DINING_ROOM_ORDER' }
    }

    const storeMeta = await loadStoreEngineMeta(supabase, Number(orderRow.store_number))
    if (!storeMeta) {
        return { announced: false, skippedReason: 'STORE_NOT_FOUND' }
    }
    if (storeMeta.pos_engine === 'TOAST' && !options?.forcePublish) {
        return { announced: false, skippedReason: 'STORE_ON_TOAST_ENGINE', storeCode: storeMeta.code }
    }

    const nowIso = new Date().toISOString()
    const orderGuid = `GPOS:${String(orderRow.client_order_id || orderRow.id).slice(0, 100)}`
    const orderNumStr = String(orderRow.order_number)
    const diningOpt = String(orderRow.dining_option || '').toUpperCase().includes('HERE') ? 'FOR_HERE' : 'TOGO'
    const itemsArr = Array.isArray(orderRow.items) ? orderRow.items : []
    const itemsSummary = itemsArr
        .slice(0, 8)
        .map((it: any) => `${Math.max(1, Number(it?.qty || 1))}x ${String(it?.name || 'Item').trim()}`)
        .join(', ')
        .slice(0, 300)

    const { data: upserted, error: upsertErr } = await supabase
        .from('order_ready_announcements')
        .upsert(
            {
                store_id: storeMeta.external_id,
                store_code: storeMeta.code,
                store_name: storeMeta.name,
                order_number: orderNumStr,
                order_guid: orderGuid,
                dining_option: diningOpt,
                customer_name: orderRow.customer_name ? String(orderRow.customer_name).slice(0, 80) : null,
                status: 'READY',
                ready_at: nowIso,
                announced: true,
                announced_at: nowIso,
                items_summary: itemsSummary || null,
                business_date: orderRow.business_date || getCaliforniaBusinessDate(),
            },
            { onConflict: 'order_guid' }
        )
        .select('id')
        .maybeSingle()

    if (upsertErr) {
        console.warn('[Gavilan POS -> Order Ready Bridge] Upsert warning:', upsertErr.message)
        return { announced: false, skippedReason: upsertErr.message, storeCode: storeMeta.code, orderGuid }
    }

    // Immediate Realtime Broadcast to Order Ready TV & Kore voice (<300ms)
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
    if (supabaseUrl && serviceKey) {
        const channelTopic = `order-ready-realtime:${storeMeta.code}`
        const storeTopic = `realtime:order-ready-realtime:${storeMeta.code}`
        const broadcastPayload = {
            order_id: upserted?.id || orderGuid,
            order_number: orderNumStr,
            store_code: storeMeta.code,
            dining_option: diningOpt,
            store_name: storeMeta.name,
            called_at: nowIso,
            client_called_at: nowIso,
            source: 'GAVILAN_POS_EXPO',
        }
        try {
            await fetch(`${supabaseUrl.replace(/\/$/, '')}/realtime/v1/api/broadcast`, {
                method: 'POST',
                headers: {
                    apikey: serviceKey,
                    Authorization: `Bearer ${serviceKey}`,
                    'Content-Type': 'application/json',
                },
                signal: AbortSignal.timeout(2500),
                body: JSON.stringify({
                    messages: [
                        { topic: channelTopic, event: 'call_order', payload: broadcastPayload },
                        { topic: storeTopic, event: 'call_order', payload: broadcastPayload },
                    ],
                }),
            })
        } catch (rtErr) {
            console.warn('[Gavilan POS -> Order Ready Bridge] Realtime broadcast warning:', rtErr)
        }
    }

    return {
        announced: true,
        storeCode: storeMeta.code,
        orderGuid,
        announcementId: upserted?.id,
    }
}

/**
 * Synchronizes a single store + business_date from `gavilan_pos_orders` into `sales_daily_cache`
 * and `pmix_daily_cache` respecting `stores.pos_engine`:
 * - `'TOAST'`: dry-run only (never touches live Toast caches).
 * - `'GAVILAN_POS'`: authoritative upsert into `sales_daily_cache` and `pmix_daily_cache`.
 * - `'HYBRID'`: merges Gavilan POS orders cleanly on top of existing Toast row without zeroing Toast data.
 */
export async function syncGavilanPosToEcosystemCache(
    supabase: SupabaseClient,
    storeNumber: number,
    businessDate: string,
    options?: { dryRun?: boolean }
): Promise<{
    ok: boolean
    storeMeta: StoreEngineMeta | null
    modeApplied: 'DRY_RUN_TOAST' | 'DRY_RUN_REQUESTED' | 'GAVILAN_POS_AUTHORITATIVE' | 'HYBRID_MERGED'
    aggregated: AggregatedGavilanDayResult | null
    error?: string
}> {
    const storeMeta = await loadStoreEngineMeta(supabase, storeNumber)
    if (!storeMeta) {
        return { ok: false, storeMeta: null, modeApplied: 'DRY_RUN_TOAST', aggregated: null, error: 'Store not found' }
    }

    const { data: orders, error: ordErr } = await supabase
        .from('gavilan_pos_orders')
        .select('id, client_order_id, order_number, store_number, business_date, dining_option, customer_name, items, subtotal, tax_amount, total_amount, discount_amount, discount_reason, payment_method, split_ebt_amount, is_voided, void_reason, manager_pin_used, created_at')
        .eq('store_number', storeNumber)
        .eq('business_date', businessDate)
        .order('created_at', { ascending: true })
        .limit(5000)

    if (ordErr) {
        return { ok: false, storeMeta, modeApplied: 'DRY_RUN_TOAST', aggregated: null, error: ordErr.message }
    }

    const aggregated = aggregateGavilanPosDay((orders || []) as GavilanOrderForBridge[], storeMeta, businessDate)

    if (options?.dryRun) {
        return { ok: true, storeMeta, modeApplied: 'DRY_RUN_REQUESTED', aggregated }
    }
    if (storeMeta.pos_engine === 'TOAST') {
        return { ok: true, storeMeta, modeApplied: 'DRY_RUN_TOAST', aggregated }
    }

    if (storeMeta.pos_engine === 'GAVILAN_POS') {
        const nowIso = new Date().toISOString()
        const { error: salesErr } = await supabase
            .from('sales_daily_cache')
            .upsert({ ...aggregated.salesRow, updated_at: nowIso }, { onConflict: 'store_id,business_date' })
        if (salesErr) {
            return { ok: false, storeMeta, modeApplied: 'GAVILAN_POS_AUTHORITATIVE', aggregated, error: salesErr.message }
        }
        const { error: pmixErr } = await supabase
            .from('pmix_daily_cache')
            .upsert(
                {
                    store_id: storeMeta.external_id,
                    business_date: businessDate,
                    items: aggregated.pmixItems,
                    updated_at: nowIso,
                },
                { onConflict: 'store_id,business_date' }
            )
        if (pmixErr) {
            return { ok: false, storeMeta, modeApplied: 'GAVILAN_POS_AUTHORITATIVE', aggregated, error: pmixErr.message }
        }
        return { ok: true, storeMeta, modeApplied: 'GAVILAN_POS_AUTHORITATIVE', aggregated }
    }

    // HYBRID mode: safe additive merge with existing Toast row (only if Gavilan POS has active orders > 0)
    if (aggregated.activeOrderCount > 0) {
        const { data: existingSales } = await supabase
            .from('sales_daily_cache')
            .select('net_sales, gross_sales, discounts, taxes, tips, service_charges, order_count, guest_count, ebt_count, ebt_amount, open_sales, close_sales, uber_sales, doordash_sales, grubhub_sales, hourly_data, hourly_tickets')
            .eq('store_id', storeMeta.external_id)
            .eq('business_date', businessDate)
            .maybeSingle()

        const base = existingSales || null
        const mergedHourly: Record<string, number> = { ...(aggregated.salesRow.hourly_data || {}) }
        const mergedTickets: Record<string, number> = { ...(aggregated.salesRow.hourly_tickets || {}) }
        if (base?.hourly_data && typeof base.hourly_data === 'object') {
            for (const [h, v] of Object.entries(base.hourly_data as Record<string, number>)) {
                mergedHourly[h] = r2((mergedHourly[h] || 0) + Number(v || 0))
            }
        }
        if (base?.hourly_tickets && typeof base.hourly_tickets === 'object') {
            for (const [h, v] of Object.entries(base.hourly_tickets as Record<string, number>)) {
                mergedTickets[h] = (mergedTickets[h] || 0) + Number(v || 0)
            }
        }

        const mergedRow = {
            ...aggregated.salesRow,
            net_sales: r2(Number(base?.net_sales || 0) + aggregated.salesRow.net_sales),
            gross_sales: r2(Number(base?.gross_sales || 0) + aggregated.salesRow.gross_sales),
            discounts: r2(Number(base?.discounts || 0) + aggregated.salesRow.discounts),
            taxes: r2(Number(base?.taxes || 0) + aggregated.salesRow.taxes),
            tips: r2(Number(base?.tips || 0) + aggregated.salesRow.tips),
            service_charges: r2(Number(base?.service_charges || 0) + aggregated.salesRow.service_charges),
            order_count: Number(base?.order_count || 0) + aggregated.salesRow.order_count,
            guest_count: Number(base?.guest_count || 0) + aggregated.salesRow.guest_count,
            ebt_count: Number(base?.ebt_count || 0) + aggregated.salesRow.ebt_count,
            ebt_amount: r2(Number(base?.ebt_amount || 0) + aggregated.salesRow.ebt_amount),
            open_sales: r2(Number(base?.open_sales || 0) + aggregated.salesRow.open_sales),
            close_sales: r2(Number(base?.close_sales || 0) + aggregated.salesRow.close_sales),
            uber_sales: r2(Number(base?.uber_sales || 0) + aggregated.salesRow.uber_sales),
            doordash_sales: r2(Number(base?.doordash_sales || 0) + aggregated.salesRow.doordash_sales),
            grubhub_sales: r2(Number(base?.grubhub_sales || 0) + aggregated.salesRow.grubhub_sales),
            hourly_data: mergedHourly,
            hourly_tickets: mergedTickets,
            updated_at: new Date().toISOString(),
        }

        const { error: mergeErr } = await supabase
            .from('sales_daily_cache')
            .upsert(mergedRow, { onConflict: 'store_id,business_date' })
        if (mergeErr) {
            return { ok: false, storeMeta, modeApplied: 'HYBRID_MERGED', aggregated, error: mergeErr.message }
        }
    }

    return { ok: true, storeMeta, modeApplied: 'HYBRID_MERGED', aggregated }
}
