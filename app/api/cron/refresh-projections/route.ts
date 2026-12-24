/**
 * @module Cron/RefreshProjections
 * @description Cron diario escalonado (fuera de hora pico, 2 lotes) que mantiene fresca la tabla
 *              `sales_projections_cache` con Intelligence v3.2 sin depender de que un usuario abra la pantalla.
 * @businessRules
 * - Respeta SIEMPRE `meta.manual_override === true` (jamás sobrescribe bloqueos manuales).
 * - Respeta el *Sunday Anchor* (sin blanco en movimiento): los lunes (`dayOfWeek === 1` en LA) refresca
 *   la semana en curso completa y la siguiente (+14 días). De martes a domingo solo refresca:
 *   (a) días futuros a partir de mañana cuya proyección sea de un modelo anterior (`!== 'Intelligence v3.2'`)
 *       o tenga más de 24 h de antigüedad; y
 *   (b) el día de hoy únicamente si aún no tiene fila v3.2 válida (evita cambiar la meta en pleno turno).
 * - Concurrencia máxima = 2 tiendas y presupuesto de tiempo interno de 45s para proteger Supabase `ci_small`.
 * - Auth fail-closed vía `verifyStaffAuth` (`admin`/`supervisor` o `CRON_SECRET`).
 * @dataFlow Vercel Cron (`14:25 UTC` y `14:45 UTC`) -> stores activas -> `generateSmartForecast(..., true)` -> `sales_projections_cache`.
 * @notes
 * - [2026-12-23] Creado en V3.2 tras detectar que `sales_projections_cache` no tenía cron ni TTL y
 *   congelaba proyecciones de diciembre 2026 con 18–40 días de retraso (`-6.09%` / `-$378K` en 30 días).
 */

import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { verifyStaffAuth } from '@/lib/auth-server'
import { generateSmartForecast, INTELLIGENCE_MODEL_VERSION, INTELLIGENCE_V32_START_DATE } from '@/lib/intelligence'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const TIME_BUDGET_MS = 45_000
const CONCURRENCY = 2
const HORIZON_DAYS = 14
const STALE_FUTURE_HOURS = 24

function getTodayLa(): string {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(new Date())
    const get = (type: string) => parts.find(p => p.type === type)?.value || ''
    return `${get('year')}-${get('month')}-${get('day')}`
}

function addDaysIso(dateStr: string, days: number): string {
    const d = new Date(`${dateStr}T12:00:00Z`)
    d.setUTCDate(d.getUTCDate() + days)
    return d.toISOString().slice(0, 10)
}

function getNextMondayIso(todayLa: string): string {
    const dow = new Date(`${todayLa}T12:00:00Z`).getUTCDay()
    const daysAhead = dow === 0 ? 1 : 8 - dow
    return addDaysIso(todayLa, daysAhead)
}

export async function GET(request: NextRequest) {
    const auth = await verifyStaffAuth(request, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
    if (!auth.authorized) {
        return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
    }

    const startedAt = Date.now()
    try {
        const url = new URL(request.url)
        const batch = Math.max(1, Number(url.searchParams.get('batch') || 1))
        const batches = Math.max(1, Math.min(5, Number(url.searchParams.get('batches') || 1)))
        const forceAll = url.searchParams.get('force') === 'true' && !request.headers.get('x-vercel-cron')

        const todayLa = getTodayLa()
        const todayDow = new Date(`${todayLa}T12:00:00Z`).getUTCDay() // 1 = Monday
        const isMonday = todayDow === 1
        const nextMonday = getNextMondayIso(todayLa)

        const targetDates = Array.from({ length: HORIZON_DAYS }, (_, i) => addDaysIso(todayLa, i))
            .filter(d => d >= INTELLIGENCE_V32_START_DATE)
        const supabase = await getSupabaseAdminClient()

        const { data: stores, error: storeErr } = await supabase
            .from('stores')
            .select('id, name, external_id')
            .eq('is_active', true)
            .order('id', { ascending: true })
        if (storeErr) throw storeErr

        const activeStores = (stores || []).filter(s => Boolean(s.external_id))
        const batchStores = activeStores.filter((_, idx) => (idx % batches) === (batch - 1))
        if (batchStores.length === 0) {
            return NextResponse.json({ success: true, batch, batches, refreshed: 0, skipped: 0, message: 'No stores in batch' })
        }

        const extIds = batchStores.map(s => String(s.external_id))
        const { data: existingRows, error: cacheErr } = await supabase
            .from('sales_projections_cache')
            .select('store_id, business_date, total_sales, updated_at, meta')
            .in('store_id', extIds)
            .in('business_date', targetDates)
        if (cacheErr) throw cacheErr

        const existingMap = new Map<string, any>()
        for (const r of existingRows || []) {
            existingMap.set(`${r.store_id}|${r.business_date}`, r)
        }

        const nowMs = Date.now()
        const staleMs = STALE_FUTURE_HOURS * 60 * 60 * 1000
        let refreshed = 0
        let skipped = 0
        let timedOut = false
        const errors: string[] = []

        const tasks: Array<{ storeExtId: string; storeName: string; dateStr: string }> = []
        for (const store of batchStores) {
            const sid = String(store.external_id)
            for (const dateStr of targetDates) {
                const row = existingMap.get(`${sid}|${dateStr}`)
                const meta = row?.meta || {}
                // Never overwrite explicit manual locks
                if (meta.manual_override === true) {
                    skipped++
                    continue
                }

                const isCurrentModel = meta.model === INTELLIGENCE_MODEL_VERSION
                const updatedMs = row?.updated_at ? Date.parse(String(row.updated_at)) : 0
                const ageMs = updatedMs > 0 ? nowMs - updatedMs : Number.POSITIVE_INFINITY
                const isCorruptZero = row && Number(row.total_sales) <= 0 && meta.closed !== true

                let shouldRefresh = false
                if (!row || !isCurrentModel || isCorruptZero || forceAll) {
                    shouldRefresh = true
                } else if (isMonday) {
                    // On Mondays (Sunday Anchor reset), refresh full 14-day window if older than 12h
                    shouldRefresh = ageMs > 12 * 60 * 60 * 1000
                } else if (dateStr >= nextMonday) {
                    // Tue-Sun: refresh next week+ if older than 24h (keeps current week stable!)
                    shouldRefresh = ageMs > staleMs
                } else if (dateStr > todayLa && ageMs > 48 * 60 * 60 * 1000) {
                    // Safety net: also refresh upcoming days within this week if older than 48h (e.g. weather/event updates)
                    shouldRefresh = true
                }

                if (shouldRefresh) {
                    tasks.push({ storeExtId: sid, storeName: store.name, dateStr })
                } else {
                    skipped++
                }
            }
        }

        const upsertBatch: any[] = []
        for (let i = 0; i < tasks.length; i += CONCURRENCY) {
            if (Date.now() - startedAt > TIME_BUDGET_MS) {
                timedOut = true
                break
            }
            const chunk = tasks.slice(i, i + CONCURRENCY)
            await Promise.all(
                chunk.map(async (task) => {
                    try {
                        const forecast = await generateSmartForecast(task.storeExtId, task.dateStr, true)
                        const totalSales = Number(forecast.total_sales || 0)
                        const hourlyMap: Record<string, number> = {}
                        const hourlyTicketsMap: Record<string, number> = {}
                        for (const h of forecast.hours || []) {
                            hourlyMap[String(h.hour)] = Number(h.projected_sales || 0)
                            hourlyTicketsMap[String(h.hour)] = Number(h.projected_tickets || 0)
                        }
                        const isClosed =
                            Boolean(forecast.methodology?.startsWith('closed')) ||
                            (totalSales === 0 && (!forecast.hours || forecast.hours.length === 0))
                        const nowIso = new Date().toISOString()

                        upsertBatch.push({
                            store_id: task.storeExtId,
                            business_date: task.dateStr,
                            total_sales: totalSales,
                            hourly_data: hourlyMap,
                            meta: {
                                model: INTELLIGENCE_MODEL_VERSION,
                                ai_base_sales: totalSales,
                                ai_hourly_data: hourlyMap,
                                ai_hourly_tickets: hourlyTicketsMap,
                                manual_override: false,
                                closed: isClosed,
                                growth_factor: forecast.growth_factor_applied,
                                base_sales: forecast.base_sales,
                                base_tickets: forecast.base_tickets,
                                avg_check_used: forecast.avg_check_used,
                                ticket_growth_factor: forecast.ticket_growth_factor,
                                holiday_multiplier: forecast.holiday_multiplier,
                                weather_adjusted: forecast.weather_adjustment || false,
                                weather_factor: forecast.weather_factor,
                                methodology: forecast.methodology,
                                confidence_low: forecast.confidence_low,
                                confidence_high: forecast.confidence_high,
                                sample_size: forecast.sample_size,
                                generated_at: nowIso,
                                refreshed_by: 'cron:refresh-projections',
                            },
                            updated_at: nowIso,
                        })
                        refreshed++
                    } catch (err: any) {
                        errors.push(`${task.storeName} ${task.dateStr}: ${err?.message || 'unknown'}`)
                    }
                })
            )
        }

        for (let i = 0; i < upsertBatch.length; i += 50) {
            const { error: upErr } = await supabase
                .from('sales_projections_cache')
                .upsert(upsertBatch.slice(i, i + 50), { onConflict: 'store_id,business_date' })
            if (upErr) throw upErr
        }

        return NextResponse.json({
            success: true,
            model: INTELLIGENCE_MODEL_VERSION,
            batch,
            batches,
            todayLa,
            isMonday,
            storesInBatch: batchStores.length,
            planned: tasks.length,
            refreshed,
            skipped,
            timedOut,
            durationMs: Date.now() - startedAt,
            errors: errors.length > 0 ? errors.slice(0, 15) : undefined,
        })
    } catch (error: any) {
        console.error('[refresh-projections] Fatal error:', error)
        return NextResponse.json({ error: error?.message || 'Internal Server Error' }, { status: 500 })
    }
}
