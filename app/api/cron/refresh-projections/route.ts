/**
 * @module Cron/RefreshProjections
 * @description Cron diario escalonado (fuera de hora pico, 2 lotes) que mantiene fresca la tabla
 *              `sales_projections_cache` con Intelligence v3.2 sin depender de que un usuario abra la pantalla.
 * @businessRules
 * - Respeta SIEMPRE `meta.manual_override === true` (jamás sobrescribe bloqueos manuales).
 * - Respeta el *Sunday Anchor* real (los horarios semanales se publican el domingo en la mañana):
 *   * **Domingo (`dayOfWeek === 0` en LA, día laboral 6:00 AM–5:59 AM)**: refresca los próximos 14 días
 *     futuros completos (2 semanas `Lun–Dom`, `HORIZON_DAYS = 15`) si tienen más de `11 h` de antigüedad;
 *     el domingo mismo se mantiene estable si ya tiene fila `v3.2` válida.
 *   * **Lunes a sábado**:
 *     - Hoy: únicamente si falta, es de un modelo anterior (`!== 'Intelligence v3.2'`) o es `$0` corrupto
 *       (sin `closed: true`), para no mover la meta en pleno turno.
 *     - Resto de la semana actual (`mañana` a `domingo`): solo si tiene más de `47 h` (mantiene estable
 *       el lunes/martes lo recién publicado el domingo y permite ajustar clima/eventos a mitad de semana).
 *     - Próxima semana en adelante (`>= próximo lunes`): refresca si tiene más de `23 h`.
 * - Concurrencia máxima = 2, presupuesto interno de `140 s` (`maxDuration = 180`), reutilización de caché
 *   en RAM de 60 s (`reuseQueryCache: true`) y guardado incremental por bloque para proteger Supabase `ci_small`.
 * - Auth fail-closed vía `verifyStaffAuth` (`admin`/`supervisor` o `CRON_SECRET`).
 * @dataFlow Vercel Cron (`14:25 UTC` y `14:45 UTC`) -> stores activas -> `generateSmartForecast(..., true, { reuseQueryCache: true })` -> upsert incremental en `sales_projections_cache`.
 * @notes
 * - [2026-12-23] Creado en V3.2 tras detectar que `sales_projections_cache` no tenía cron ni TTL y
 *   congelaba proyecciones de diciembre 2026 con 18–40 días de retraso (`-6.09%` / `-$378K` en 30 días).
 * - [2026-12-23] Ajustado a *Sunday Anchor* real (`isSunday`, `HORIZON_DAYS = 15`), día laboral 6:00 AM LA,
 *   `maxDuration = 180` / `TIME_BUDGET_MS = 140_000`, `reuseQueryCache: true` y rechazo de `$0` no cerrados.
 */

import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { verifyStaffAuth } from '@/lib/auth-server'
import { generateSmartForecast, INTELLIGENCE_MODEL_VERSION, INTELLIGENCE_V32_START_DATE } from '@/lib/intelligence'

export const dynamic = 'force-dynamic'
export const maxDuration = 180

const TIME_BUDGET_MS = 140_000
const CONCURRENCY = 2
const HORIZON_DAYS = 15 // Hoy + 14 días futuros (2 semanas completas Lun–Dom el domingo)
const STALE_SUNDAY_HOURS = 11
const STALE_FUTURE_HOURS = 23
const STALE_THIS_WEEK_HOURS = 47
const UPSERT_FLUSH_SIZE = 10

function getBusinessTodayLa(now: Date = new Date()): string {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(now)
    const get = (type: string) => parts.find(p => p.type === type)?.value || ''
    const calDate = `${get('year')}-${get('month')}-${get('day')}`
    const hourLa = Number(get('hour'))
    // Día laboral Tacos Gavilan: 06:00 AM – 05:59 AM del día siguiente
    return hourLa < 6 ? addDaysIso(calDate, -1) : calDate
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

        const todayLa = getBusinessTodayLa()
        const todayDow = new Date(`${todayLa}T12:00:00Z`).getUTCDay() // 0 = Sunday
        const isSunday = todayDow === 0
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
        const sundayStaleMs = STALE_SUNDAY_HOURS * 60 * 60 * 1000
        const futureStaleMs = STALE_FUTURE_HOURS * 60 * 60 * 1000
        const thisWeekStaleMs = STALE_THIS_WEEK_HOURS * 60 * 60 * 1000
        let refreshed = 0
        let skipped = 0
        let skippedManual = 0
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
                    skippedManual++
                    continue
                }

                const isCurrentModel = meta.model === INTELLIGENCE_MODEL_VERSION
                const updatedMs = row?.updated_at ? Date.parse(String(row.updated_at)) : 0
                const ageMs = updatedMs > 0 ? nowMs - updatedMs : Number.POSITIVE_INFINITY
                const isCorruptZero = row && Number(row.total_sales) <= 0 && meta.closed !== true

                let shouldRefresh = false
                if (!row || !isCurrentModel || isCorruptZero || forceAll) {
                    shouldRefresh = true
                } else if (isSunday && dateStr > todayLa) {
                    // Sunday Anchor (schedules are published Sunday morning): refresh next 2 full Mon-Sun weeks
                    shouldRefresh = ageMs > sundayStaleMs
                } else if (dateStr >= nextMonday) {
                    // Mon-Sat: keep upcoming week(s) warm leading up to Sunday morning
                    shouldRefresh = ageMs > futureStaleMs
                } else if (dateStr > todayLa && ageMs > thisWeekStaleMs) {
                    // Mon-Sat safety net: keep published week stable on Mon/Tue; refresh mid-week only if >47h stale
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
        const flushUpserts = async () => {
            if (upsertBatch.length === 0) return
            const toWrite = upsertBatch.splice(0, upsertBatch.length)
            for (let j = 0; j < toWrite.length; j += 50) {
                const { error: upErr } = await supabase
                    .from('sales_projections_cache')
                    .upsert(toWrite.slice(j, j + 50), { onConflict: 'store_id,business_date' })
                if (upErr) throw upErr
            }
        }

        for (let i = 0; i < tasks.length; i += CONCURRENCY) {
            if (Date.now() - startedAt > TIME_BUDGET_MS) {
                timedOut = true
                break
            }
            const chunk = tasks.slice(i, i + CONCURRENCY)
            await Promise.all(
                chunk.map(async (task) => {
                    try {
                        const forecast = await generateSmartForecast(task.storeExtId, task.dateStr, true, { reuseQueryCache: true })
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
                        if (totalSales <= 0 && !isClosed) {
                            errors.push(`${task.storeName} ${task.dateStr}: refused $0 non-closed projection`)
                            return
                        }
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
            if (upsertBatch.length >= UPSERT_FLUSH_SIZE) {
                await flushUpserts()
            }
        }

        await flushUpserts()

        return NextResponse.json({
            success: true,
            model: INTELLIGENCE_MODEL_VERSION,
            batch,
            batches,
            todayLa,
            isSunday,
            horizonDays: HORIZON_DAYS,
            nextMonday,
            storesInBatch: batchStores.length,
            planned: tasks.length,
            refreshed,
            skipped,
            skippedManual,
            timedOut,
            durationMs: Date.now() - startedAt,
            errors: errors.length > 0 ? errors.slice(0, 15) : undefined,
        })
    } catch (error: any) {
        console.error('[refresh-projections] Fatal error:', error)
        return NextResponse.json({ error: error?.message || 'Internal Server Error' }, { status: 500 })
    }
}
