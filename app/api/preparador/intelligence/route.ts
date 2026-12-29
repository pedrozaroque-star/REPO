/**
 * @module preparador-intelligence
 * @description API endpoint que calcula el factor de aceleración inteligente intraday (Ritmo Intraday)
 *   y los multiplicadores por días festivos y clima para el módulo de Preparador.
 * @businessRules
 *   - Día laboral Gavilán: 6:00 AM a 5:59 AM del siguiente día (America/Los_Angeles).
 *   - Acelerador Intraday: Compara ventas reales de Toast de hoy vs curva proyectada de 4 semanas.
 *   - Límites de seguridad: El factor de aceleración se acota entre 0.60 (-40%) y 1.60 (+60%).
 *   - Umbral de activación: Requiere al menos $500 en ventas esperadas para evitar ruido matutino.
 * @dataFlow sales_daily_cache (fresco <= 20 min) / Toast API fallback -> forecast hours comparison -> final growth factor JSON response.
 * @notes
 *   - Horas de madrugada (0:00 a 5:59 AM) se mapean como horas 24 a 29 en la curva proyectada de 30h.
 *   - Optimización 2026-11-19 (Paquete 2B):
 *     1) `Cache-Control: private, max-age=300, stale-while-revalidate=300` en respuestas exitosas autenticadas.
 *     2) Caché en RAM de 15 minutos para `stores.external_id`.
 *     3) Salvaguarda Caveat D para Ritmo Intraday: valida `sales_daily_cache.updated_at` antes de llamar a Toast;
 *        si la fila de hoy existe, tiene `net_sales > 0` y su `updated_at` tiene `<= 20 min`, lee directamente
 *        del caché en DB (sin llamada a Toast ni doble auth/query vía `fetchToastData`, que omitiría hoy por dirty window);
 *        si falta o tiene `> 20 min`, cae automáticamente a `fetchToastData(..., { skipCache: true })`.
 *   - [2026-12-29] FIX CRÍTICO P0.1 (Días Cortos / Horarios Especiales v3.2):
 *     En `ticket-holiday-lift` (ej. Nochebuena `12/24` `0.4622`, Fin de Año `12/31` `0.4404`, Año Nuevo `01/01` `1.0186`),
 *     `growth_factor_applied` representa la proporción de **día completo** vs. un día regular, NO la intensidad por hora.
 *     Aquí se normaliza a intensidad horaria (`baseGrowthFactor / (activeSpanMin / regularSpanMin)`, acotado `[0.75, 1.35]`,
 *     respaldo `1.0` si el horario no es resoluble) sin tocar `sales_projections_cache` ni `lib/intelligence.ts`, protegiendo
 *     las 6 preparaciones de Cocina Trasera y evitando doble recorte junto con `closeShiftMin = 16:00`. También evita aplicar
 *     `-15%` legacy (`LOW`) en días con horario especial y expone `weather_factor`, `is_special_hours_day`, `raw_growth_factor`
 *     y `hourly_intensity_applied`.
 *   - [2026-12-29] Respaldo climático servidor (`temp_f`, `weather_code`): consulta Open-Meteo desde backend
 *     (caché RAM de 20 min por coordenadas redondeadas, `AbortSignal.timeout(4000)`) solo en `isToday && !isClosedDay`
 *     para que la tableta de Cocina Trasera mantenga elasticidad climática real aun si pierde salida externa a Open-Meteo.
 *   - Protegido con `verifyStaffAuth`.
 */
import { NextResponse } from 'next/server'
import { generateSmartForecast } from '@/lib/intelligence'
import { fetchToastData } from '@/lib/toast-api'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { verifyStaffAuth } from '@/lib/auth-server'
import { getHolidayEarlyClose, getHolidayLateOpen, getOfficialStoreHolidaySchedule } from '@/lib/holidays'
import {
    normalizeHhMmTime,
    normalizeStoreWeeklyHours,
    parseHhMmToMinutes,
} from '@/lib/store-hours-schedule'

export const dynamic = 'force-dynamic'

const STORE_EXT_ID_CACHE_TTL_MS = 15 * 60 * 1000
const SALES_CACHE_MAX_AGE_MS = 20 * 60 * 1000
const WEATHER_CACHE_TTL_MS = 20 * 60 * 1000
const WEATHER_STALE_FALLBACK_MS = 2 * 60 * 60 * 1000
const WEATHER_CACHE_MAX_ENTRIES = 40

interface CachedStoreMeta {
    numericId: number | null
    externalId: string
    openingTime: string | null
    closingTime: string | null
    weeklyHours: unknown
    latitude: number | null
    longitude: number | null
    cachedAt: number
}

interface CachedWeatherReading {
    tempF: number
    weatherCode: number | null
    cachedAt: number
}

const storeMetaCache = new Map<string, CachedStoreMeta>()
const serverWeatherCache = new Map<string, CachedWeatherReading>()

async function getServerWeatherCached(
    lat: number | null,
    lon: number | null
): Promise<{ tempF: number | null; weatherCode: number | null }> {
    if (
        lat === null ||
        lon === null ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        lat === 0 ||
        lon === 0
    ) {
        return { tempF: null, weatherCode: null }
    }

    const key = `${lat.toFixed(2)},${lon.toFixed(2)}`
    const now = Date.now()
    const hit = serverWeatherCache.get(key)
    if (hit && now - hit.cachedAt < WEATHER_CACHE_TTL_MS) {
        return { tempF: hit.tempF, weatherCode: hit.weatherCode }
    }

    try {
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code&temperature_unit=fahrenheit&timezone=America%2FLos_Angeles`
        const res = await fetch(url, {
            signal: AbortSignal.timeout(4000),
            cache: 'no-store',
        })
        if (res.ok) {
            const json = await res.json()
            const tempF = Number(json?.current?.temperature_2m)
            const rawCode = json?.current?.weather_code
            const weatherCode =
                rawCode !== null && rawCode !== undefined && Number.isFinite(Number(rawCode))
                    ? Math.round(Number(rawCode))
                    : null
            if (Number.isFinite(tempF)) {
                if (serverWeatherCache.size >= WEATHER_CACHE_MAX_ENTRIES) {
                    const oldestKey = serverWeatherCache.keys().next().value
                    if (oldestKey) serverWeatherCache.delete(oldestKey)
                }
                serverWeatherCache.set(key, { tempF, weatherCode, cachedAt: now })
                return { tempF, weatherCode }
            }
        }
    } catch {
        // Silencioso: si Open-Meteo tarda o falla, usar lectura reciente en caché (<= 2h) o null
    }

    if (hit && now - hit.cachedAt < WEATHER_STALE_FALLBACK_MS) {
        return { tempF: hit.tempF, weatherCode: hit.weatherCode }
    }
    return { tempF: null, weatherCode: null }
}

async function getStoreMetaCached(
    supabase: Awaited<ReturnType<typeof getSupabaseAdminClient>>,
    storeId: string
): Promise<CachedStoreMeta | null> {
    const key = String(storeId).trim()
    const now = Date.now()
    const hit = storeMetaCache.get(key)
    if (hit && now - hit.cachedAt < STORE_EXT_ID_CACHE_TTL_MS) {
        return hit
    }

    const { data: storeInfo, error: storeErr } = await supabase
        .from('stores')
        .select('id, external_id, opening_time, closing_time, weekly_hours, latitude, longitude')
        .eq('id', storeId)
        .single()

    if (storeErr || !storeInfo?.external_id) {
        return null
    }

    const latNum = storeInfo.latitude !== null && storeInfo.latitude !== undefined ? Number(storeInfo.latitude) : NaN
    const lonNum = storeInfo.longitude !== null && storeInfo.longitude !== undefined ? Number(storeInfo.longitude) : NaN

    const entry: CachedStoreMeta = {
        numericId: Number.isFinite(Number(storeInfo.id)) ? Number(storeInfo.id) : null,
        externalId: String(storeInfo.external_id),
        openingTime: storeInfo.opening_time ? String(storeInfo.opening_time) : null,
        closingTime: storeInfo.closing_time ? String(storeInfo.closing_time) : null,
        weeklyHours: storeInfo.weekly_hours ?? null,
        latitude: Number.isFinite(latNum) && latNum !== 0 ? latNum : null,
        longitude: Number.isFinite(lonNum) && lonNum !== 0 ? lonNum : null,
        cachedAt: now,
    }
    storeMetaCache.set(key, entry)
    return entry
}

function spanMinutes(openHhMm: string | null, closeHhMm: string | null): number {
    if (!openHhMm || !closeHhMm) return 0
    const openMin = parseHhMmToMinutes(openHhMm)
    const closeMin = parseHhMmToMinutes(closeHhMm)
    return closeMin <= openMin ? closeMin + 1440 - openMin : closeMin - openMin
}

export async function GET(request: Request) {
    const auth = await verifyStaffAuth(request)
    if (!auth.authorized) {
        return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
    }

    const { searchParams } = new URL(request.url)
    const storeId = searchParams.get('store_id')

    if (!storeId) {
        return NextResponse.json({ error: 'Missing store_id' }, { status: 400 })
    }

    try {
        const supabase = await getSupabaseAdminClient()

        // Necesitamos el external_id y horario regular para Toast/sales_daily_cache y normalización de días cortos (cacheado 15 min en RAM)
        const storeMeta = await getStoreMetaCached(supabase, storeId)
        const externalId = storeMeta?.externalId || null

        if (!externalId || !storeMeta) {
            return NextResponse.json({ error: 'Store external_id no encontrado' }, { status: 400 })
        }

        // Obtenemos la hora y fecha actual en hora del Pacífico (LA) respetando la regla de las 6:00 AM
        const now = new Date()
        const formatterTime = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Los_Angeles',
            hour: 'numeric',
            minute: 'numeric',
            hour12: false
        })
        const timeParts = formatterTime.format(now).split(':')
        let currentLAHour = parseInt(timeParts[0], 10)
        const currentLAMinutes = parseInt(timeParts[1], 10)
        if (currentLAHour === 24) currentLAHour = 0

        // Si la hora es antes de las 6:00 AM, el día laboral corresponde a la fecha de ayer
        const dateToFormat = new Date(now)
        if (currentLAHour < 6) {
            dateToFormat.setUTCDate(dateToFormat.getUTCDate() - 1)
        }
        const formatterDate = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Los_Angeles',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        })
        const realTodayStr = formatterDate.format(dateToFormat)

        const dateParam = searchParams.get('date')
        const todayStr = dateParam || realTodayStr
        const isToday = todayStr === realTodayStr

        // Invocamos a intelligence.ts con usePureAiBaseline: true para aislar la parrilla de ajustes manuales de presupuesto en Planificador
        const forecast = await generateSmartForecast(externalId, todayStr, false, { usePureAiBaseline: true })

        let intradayAccelerator = 1.0
        try {
            if (isToday) {
                // En la curva de 30 horas de generateSmartForecast, las horas 0:00 a 5:59 AM corresponden a 24 a 29
                let adjustedHour = currentLAHour
                if (adjustedHour < 6) adjustedHour += 24

                let expectedSalesUntilNow = 0
                forecast.hours.forEach(h => {
                    if (h.hour < adjustedHour) {
                        expectedSalesUntilNow += h.projected_sales
                    } else if (h.hour === adjustedHour) {
                        const fraction = currentLAMinutes / 60.0
                        expectedSalesUntilNow += (h.projected_sales * fraction)
                    }
                })

                // Aplicar el Ritmo Intraday solo si ya pasaron las horas tímidas de la mañana ($500 threshold)
                if (expectedSalesUntilNow > 500) {
                    // Caveat D: verificar frescura de sales_daily_cache (<= 20 min) antes de pegar en vivo a Toast.
                    // Evita llamar a Toast cuando sync-sales-today ya mantiene el caché al día; si falta o está
                    // obsoleto (> 20 min), cae al fallback en vivo `fetchToastData(..., { skipCache: true })`.
                    let liveSales = 0
                    let usedFreshCache = false

                    const { data: cacheRow } = await supabase
                        .from('sales_daily_cache')
                        .select('net_sales, updated_at')
                        .eq('store_id', externalId)
                        .eq('business_date', todayStr)
                        .maybeSingle()

                    const updatedAtMs = cacheRow?.updated_at ? Date.parse(String(cacheRow.updated_at)) : NaN
                    const cacheAgeMs = Number.isFinite(updatedAtMs) ? Date.now() - updatedAtMs : Number.POSITIVE_INFINITY
                    if (cacheRow && cacheAgeMs >= 0 && cacheAgeMs <= SALES_CACHE_MAX_AGE_MS && Number(cacheRow.net_sales) > 0) {
                        liveSales = Number(cacheRow.net_sales)
                        usedFreshCache = true
                    }

                    if (!usedFreshCache) {
                        const liveData = await fetchToastData({
                            storeIds: externalId,
                            startDate: todayStr,
                            endDate: todayStr,
                            groupBy: 'day',
                            skipCache: true
                        })
                        if (liveData.rows && liveData.rows.length > 0) {
                            liveSales = liveData.rows[0].netSales || 0
                        }
                    }

                    if (liveSales > 0) {
                        let rawFactor = liveSales / expectedSalesUntilNow
                        // Límites de seguridad: no dejar que el acelerador exija el doble de carne ni corte a la mitad de golpe
                        rawFactor = Math.max(0.60, Math.min(rawFactor, 1.60))
                        intradayAccelerator = rawFactor
                    }
                }
            }
        } catch (e) {
            console.error('No se pudo obtener Toast en vivo para Ritmo Intraday:', e)
            // Si falla Toast por rate limit, silenciosamente cae en el promedio de tendencia 4 semanas intacto
        }

        // Apply preparation-only holiday multipliers & normalize short/modified-hours holiday intensity
        const { getHolidayImpact } = await import('@/lib/holidays')
        const holidayImpact = getHolidayImpact(todayStr)
        const baseGrowthFactor =
            typeof forecast.growth_factor_applied === 'number' && Number.isFinite(forecast.growth_factor_applied)
                ? forecast.growth_factor_applied
                : 1.0
        const isClosedDay =
            String(forecast.methodology || '').startsWith('closed') ||
            (holidayImpact === 'CLOSED' && baseGrowthFactor === 0)

        // Detectar si hoy tiene horario modificado/corto (ej. 12/24, 12/31 cierre 16:00, o 01/01 apertura 11:00)
        const officialRule = getOfficialStoreHolidaySchedule(todayStr)
        const hasStaticShortOrLate =
            getHolidayEarlyClose(todayStr) !== null || getHolidayLateOpen(todayStr) !== null
        const weekly = normalizeStoreWeeklyHours(storeMeta.weeklyHours)
        const dow = new Date(`${todayStr}T12:00:00Z`).getUTCDay()
        const regSlot = weekly[String(dow)]
        const regOpen =
            regSlot && regSlot.open !== 'CLOSED'
                ? normalizeHhMmTime(regSlot.open)
                : normalizeHhMmTime(storeMeta.openingTime)
        const regClose =
            regSlot && regSlot.close !== 'CLOSED'
                ? normalizeHhMmTime(regSlot.close)
                : normalizeHhMmTime(storeMeta.closingTime)
        let effOpen = regOpen
        let effClose = regClose
        if (officialRule && !officialRule.is_closed) {
            if (officialRule.open_time && (!regOpen || parseHhMmToMinutes(officialRule.open_time) > parseHhMmToMinutes(regOpen))) {
                effOpen = normalizeHhMmTime(officialRule.open_time)
            }
            if (officialRule.close_time) {
                effClose = normalizeHhMmTime(officialRule.close_time)
            }
        }

        let hasSpecialHoursRow = false
        try {
            const { data: spRows } = await supabase
                .from('phone_special_hours')
                .select('store_id, is_closed, open_time, close_time')
                .eq('event_date', todayStr)
                .limit(20)
            if (Array.isArray(spRows) && spRows.length > 0) {
                const storeSpecific = storeMeta.numericId !== null
                    ? spRows.find((r: any) => Number(r.store_id) === storeMeta.numericId)
                    : null
                const globalOverride = spRows.find((r: any) => r.store_id === null || r.store_id === undefined)
                const matched = storeSpecific || globalOverride
                if (matched && matched.is_closed !== true) {
                    hasSpecialHoursRow = Boolean(matched.open_time || matched.close_time)
                    if (matched.open_time) {
                        const ovOpen = normalizeHhMmTime(String(matched.open_time))
                        if (ovOpen) effOpen = ovOpen
                    }
                    if (matched.close_time) {
                        const ovClose = normalizeHhMmTime(String(matched.close_time))
                        if (ovClose) effClose = ovClose
                    }
                }
            }
        } catch {
            // Continuar con reglas oficiales de lib/holidays.ts si falla la consulta de horarios especiales
        }

        const regularSpanMin = spanMinutes(regOpen, regClose)
        const activeSpanMin = spanMinutes(effOpen, effClose)
        const isSpecialHoursDay =
            !isClosedDay &&
            (hasStaticShortOrLate ||
                hasSpecialHoursRow ||
                Boolean(officialRule && !officialRule.is_closed) ||
                (regularSpanMin > 0 && activeSpanMin > 0 && activeSpanMin !== regularSpanMin))

        // V3.2: if generateSmartForecast already applied the empirical holiday/eve lift ratio,
        // do NOT apply the legacy static HIGH (+20%) / LOW (-15%) multiplier a second time.
        const hasV32HolidayLift = String(forecast.methodology || '').includes('holiday-lift')
        let holidayMultiplier = 1.0
        if (isClosedDay) {
            holidayMultiplier = 0
        } else if (hasV32HolidayLift) {
            holidayMultiplier = 1.0
        } else if (holidayImpact === 'HIGH') {
            holidayMultiplier = 1.20 // +20% boost (legacy fallback only)
        } else if (holidayImpact === 'LOW' && !isSpecialHoursDay) {
            holidayMultiplier = 0.85 // -15% drop (solo en días regulares de baja demanda; jamás en cierres tempranos)
        }

        // P0.1: En días cortos/modificados con `ticket-holiday-lift`, `baseGrowthFactor` es proporción de DÍA COMPLETO
        // (ej. `0.4622` en 12/24, `0.4404` en 12/31), NO intensidad horaria. Convertirlo a intensidad por hora abierta
        // acotada `[0.75, 1.35]` (o `1.0` si no se pueden resolver horas exactas).
        let normalizedBaseGrowth = baseGrowthFactor
        if (!isClosedDay && hasV32HolidayLift && isSpecialHoursDay) {
            if (regularSpanMin > 0 && activeSpanMin > 0 && activeSpanMin < regularSpanMin) {
                const scheduleRatio = activeSpanMin / regularSpanMin
                const intensity = baseGrowthFactor / scheduleRatio
                normalizedBaseGrowth = Number.isFinite(intensity)
                    ? Math.round(Math.min(1.35, Math.max(0.75, intensity)) * 1000) / 1000
                    : 1.0
            } else if (baseGrowthFactor < 0.70) {
                normalizedBaseGrowth = 1.0
            }
        }

        const finalGrowthFactor = isClosedDay
            ? 0
            : normalizedBaseGrowth * intradayAccelerator * holidayMultiplier

        // Respaldo climático real desde servidor (solo hoy y tienda abierta; caché RAM 20 min, timeout 4s)
        const serverWeather =
            isToday && !isClosedDay
                ? await getServerWeatherCached(storeMeta.latitude, storeMeta.longitude)
                : { tempF: null, weatherCode: null }

        // Devolvemos los parámetros vitales para el Front-End del preparador (sin romper consumidores existentes)
        return NextResponse.json(
            {
                store_id: storeId,
                target_date: todayStr,
                growth_factor: finalGrowthFactor,
                raw_growth_factor: baseGrowthFactor,
                hourly_intensity_applied: normalizedBaseGrowth,
                is_special_hours_day: isSpecialHoursDay,
                is_closed: isClosedDay,
                weather_adjustment: forecast.weather_adjustment || false,
                weather_factor:
                    typeof forecast.weather_factor === 'number' && Number.isFinite(forecast.weather_factor)
                        ? forecast.weather_factor
                        : 1.0,
                temp_f: serverWeather.tempF,
                weather_code: serverWeather.weatherCode,
                intraday_factor: intradayAccelerator // Debug info
            },
            {
                headers: {
                    'Cache-Control': 'private, max-age=300, stale-while-revalidate=300'
                }
            }
        )

    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        console.error('Error in /api/preparador/intelligence:', error)
        return NextResponse.json({
            error: 'Failed to generate intelligence',
            details: message
        }, { status: 500 })
    }
}
