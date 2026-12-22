/**
 * @module lib/ubereats-holiday-watchdog
 * @description Escudo y monitor forense automático (*watchdog*) que vigila las 15 sucursales de Tacos Gavilan
 * en Uber Eats (`Holiday Hours`) cada hora para detectar, registrar con evidencia exacta y auto-reparar
 * inmediatamente cualquier cierre no autorizado (`00:00–00:00` en fechas fuera de los 7 festivos oficiales)
 * o cualquier borrado/alteración de los días festivos oficiales.
 *
 * @businessRules
 * - Fuente única de verdad de festivos oficiales: `getUpcomingOfficialStoreHolidays` (`lib/holidays.ts`) +
 *   `public.stores.weekly_hours` + `buildUberEatsExpectedHolidayMap` (`lib/holiday-platform-sync.ts`).
 * - Cierre no autorizado (*unauthorized closure*): cualquier fecha `>= todayLA` en Uber Eats que NO pertenezca
 *   al mapa oficial de festivos y tenga horario `00:00–00:00` (`Closed all day`) o `hourRecords` vacío.
 * - Respeto a horarios especiales abiertos: si un administrador agrega manualmente una fecha futura con horario
 *   abierto personalizado (ej. `10:00–18:00`), el watchdog NO la borra; solo elimina cierres totales no autorizados
 *   y restaura los 7 festivos oficiales faltantes o alterados.
 * - Captura forense automática: únicamente cuando detecta una anomalía en una tienda, consulta `getOrderability`
 *   de esa tienda para capturar `updatedAt`, `updateDetails.caller`, `updateDetails.userUUID` y `rawReason`
 *   como evidencia exacta para escalamiento a Uber Eats Partner Support Tier 2 / Engineering.
 * - Auto-reparación verificada: cuando `autoRepair = true` y `!dryRun`, reescribe el mapa limpio vía
 *   `setHoursOverrides` y re-consulta inmediatamente `getHolidayHours` para certificar `repairVerified = true`.
 * - Deduplicación anti-spam: ante sesión expirada o bloqueo Cloudflare (`401/403`), envía como máximo 1 correo
 *   cada 24 horas y detiene el ciclo de inmediato sin acumular reintentos.
 * - Protección de servidores (Supabase `ci_small` + Vercel): cero `SELECT *`, `AbortSignal.timeout(15_000)` en
 *   todo `fetch()`, ejecución estrictamente secuencial por tienda (`150ms` entre llamadas) y cero escrituras en DB
 *   cuando las 15 tiendas están limpias.
 *
 * @dataFlow
 * - Vercel Cron (`58 * * * *`) -> GET `/api/cron/ubereats-holiday-watchdog` -> `runUberEatsHolidayWatchdog()`
 *   -> Supabase (`stores`, `delivery_platform_store_mappings`, `integrations`) -> Uber Eats `getHolidayHours`
 *   -> [si anomalía: `getOrderability` + `setHoursOverrides` + re-verificación + INSERT `ubereats_holiday_watchdog_events` + email `carlos@tacosgavilan.com`].
 *
 * @notes
 * - Creado 2026-12-03 tras el incidente recurrente de Lynwood (#14) donde Uber Eats inyectaba cierres alternados
 *   cada 2 días (`00:00–00:00`) y borraba los festivos restantes de 2026 mientras Toast POS y las otras 14 tiendas
 *   permanecían intactos.
 * - Fix 2026-12-22:
 *   1) Pasa `nowMinutesLA` y `allowedElapsedOvernightByDate` a `buildUberEatsExpectedHolidayMap` y
 *      `analyzeUberEatsHolidayMap` para evitar cierre prematuro a las `00:58 AM PT` en Nochebuena/Fin de Año
 *      (ej. #6 LA Central cierra 2:00 AM; #3/#5/#7/#12/#14 cierran 1:00 AM) y evitar falsas alertas después de esa hora.
 *   2) Distingue el asunto/cuerpo del correo entre `unauthorized_closure` (cierre ilegal) y `official_holiday_drift`
 *      (re-sincronización tras sobrescritura nocturna de Toast) y actualiza `email_sent` solo tras envío exitoso.
 */

import { getSupabaseAdminClient } from '@/lib/supabase'
import { getUpcomingOfficialStoreHolidays } from '@/lib/holidays'
import { normalizeWeeklyHours } from '@/lib/phone-agent'
import { decryptIntegrationSecret } from '@/lib/delivery-reconciliation'
import { sendSystemEmail } from '@/lib/system-mailer'
import {
    buildUberEatsExpectedHolidayMap,
    getAllowedElapsedOvernightRecord,
    getCurrentMinutesLA,
    isUberEatsHolidayRecordsEquivalent,
    type StoreWeeklyWindow,
    type UberHolidayMap,
    type UberHourRecord,
} from '@/lib/holiday-platform-sync'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const FETCH_TIMEOUT_MS = 15_000
const STORE_DELAY_MS = 150

function sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

export function getTodayDateLA(now: Date = new Date()): string {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(now)
}

export function formatLaTimestamp(now: Date = new Date()): string {
    return new Intl.DateTimeFormat('es-MX', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true,
    }).format(now)
}

function normalizeHHMM(val?: string | null): string {
    const m = String(val || '').trim().match(/^(\d{1,2}):(\d{2})/)
    if (!m) return '00:00'
    return `${m[1].padStart(2, '0')}:${m[2]}`
}

export function isClosedAllDayRecords(records?: UberHourRecord[] | null): boolean {
    if (!Array.isArray(records) || records.length === 0) return true
    return records.every((r) => {
        const start = normalizeHHMM(r?.startTime)
        const end = normalizeHHMM(r?.endTime)
        return start === '00:00' && end === '00:00'
    })
}

function canonicalRecords(records?: UberHourRecord[] | null): string {
    if (!Array.isArray(records)) return '[]'
    const normalized = records.map((r) => ({
        startTime: normalizeHHMM(r?.startTime),
        endTime: normalizeHHMM(r?.endTime),
    }))
    return JSON.stringify(normalized)
}

export interface HolidayMapAnalysis {
    unauthorizedClosures: string[]
    missingOrAlteredOfficialDates: string[]
    preservedCustomFutureDates: string[]
    needsRepair: boolean
    cleanMap: UberHolidayMap
}

/**
 * Función pura y determinista para auditar el mapa vivo de Uber Eats contra el calendario oficial.
 * - Marca como `unauthorizedClosures` cualquier fecha >= todayLA fuera del calendario oficial con `00:00-00:00` o vacío.
 * - Marca como `missingOrAlteredOfficialDates` cualquier fecha oficial >= todayLA faltante o con horario distinto.
 * - Construye `cleanMap` preservando fechas futuras personalizadas que NO sean cierres totales y restaurando el 100% de los festivos oficiales.
 */
export function analyzeUberEatsHolidayMap(
    actualMap: UberHolidayMap,
    expectedMap: UberHolidayMap,
    todayLA: string,
    options?: {
        nowMinutesLA?: number
        allowedElapsedOvernightByDate?: Record<string, UberHourRecord | null>
    }
): HolidayMapAnalysis {
    const unauthorizedClosures: string[] = []
    const missingOrAlteredOfficialDates: string[] = []
    const preservedCustomFutureDates: string[] = []
    const cleanMap: UberHolidayMap = {}

    const officialFutureKeys = new Set(
        Object.keys(expectedMap).filter((d) => d >= todayLA)
    )

    for (const date of Object.keys(actualMap || {}).sort()) {
        if (date < todayLA) continue
        const val = actualMap[date]
        if (!officialFutureKeys.has(date)) {
            if (isClosedAllDayRecords(val?.hourRecords)) {
                unauthorizedClosures.push(date)
            } else {
                preservedCustomFutureDates.push(date)
                cleanMap[date] = val
            }
        }
    }

    for (const date of Array.from(officialFutureKeys).sort()) {
        const expVal = expectedMap[date]
        const actVal = actualMap?.[date]
        cleanMap[date] = expVal
        const allowedElapsed = options?.allowedElapsedOvernightByDate?.[date] ?? null
        if (!isUberEatsHolidayRecordsEquivalent(date, actVal?.hourRecords, expVal.hourRecords, todayLA, options?.nowMinutesLA, allowedElapsed)) {
            missingOrAlteredOfficialDates.push(date)
        }
    }

    return {
        unauthorizedClosures,
        missingOrAlteredOfficialDates,
        preservedCustomFutureDates,
        needsRepair: unauthorizedClosures.length > 0 || missingOrAlteredOfficialDates.length > 0,
        cleanMap,
    }
}

export interface WatchdogStoreResult {
    storeId: number
    storeName: string
    ubereatsStoreUuid: string
    status: 'clean' | 'anomaly_detected' | 'repaired' | 'repair_failed' | 'error'
    unauthorizedClosures: string[]
    missingOrAlteredOfficialDates: string[]
    autoRepaired: boolean
    repairVerified: boolean
    forensics?: {
        orderabilityState: string | null
        updatedAt: string | null
        caller: string | null
        userUUID: string | null
        rawReason: string | null
        isPOSOnline: boolean | null
    }
    error?: string
}

export interface WatchdogRunReport {
    executedAt: string
    executedAtLA: string
    todayLA: string
    dryRun: boolean
    autoRepair: boolean
    status: 'ok' | 'anomalies_repaired' | 'anomalies_detected' | 'auth_expired' | 'error'
    storesChecked: number
    storesClean: number
    storesWithAnomalies: number
    storesRepaired: number
    storesFailed: number
    emailAlertSent: boolean
    dbLogErrors: string[]
    error?: string
    results: WatchdogStoreResult[]
}

export interface WatchdogRunOptions {
    dryRun?: boolean
    autoRepair?: boolean
    storeId?: number | null
    skipEmail?: boolean
    horizonDays?: number
    nowDate?: Date
}

function buildUeHeaders(cleanCookie: string, uuid: string) {
    return {
        'Content-Type': 'application/json',
        'x-csrf-token': 'x',
        'User-Agent': UA,
        Origin: 'https://merchants.ubereats.com',
        Referer: `https://merchants.ubereats.com/manager/holiday-hours?restaurantUUID=${uuid}`,
        Cookie: `${cleanCookie}; selectedRestaurant=${uuid}`,
    }
}

async function fetchUberJson(
    endpoint: string,
    cleanCookie: string,
    uuid: string,
    body: Record<string, any>
): Promise<{ status: number; isAuthOrCf: boolean; isCfChallenge: boolean; json: any; snippet: string }> {
    const url = `https://merchants.ubereats.com/manager/api/${endpoint}?localeCode=en`
    let lastStatus = 500
    let lastSnippet = ''

    for (let attempt = 1; attempt <= 2; attempt++) {
        const res = await fetch(url, {
            method: 'POST',
            headers: buildUeHeaders(cleanCookie, uuid),
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
        lastStatus = res.status

        if (res.status === 401 || res.status === 403) {
            const snippet = (await res.text().catch(() => '')).slice(0, 300)
            const isCfChallenge = /just a moment|cf-browser-verification|cloudflare/i.test(snippet)
            return { status: res.status, isAuthOrCf: true, isCfChallenge, json: null, snippet }
        }

        if (res.status === 429 && attempt < 2) {
            const retryAfter = Number(res.headers.get('retry-after') || 0)
            const waitMs = Math.min(5_000, Math.max(1_500, retryAfter * 1000))
            await sleep(waitMs)
            continue
        }

        const text = await res.text().catch(() => '')
        lastSnippet = text.slice(0, 300)
        let json: any = null
        try {
            json = JSON.parse(text)
        } catch {
            json = null
        }
        return { status: res.status, isAuthOrCf: false, isCfChallenge: false, json, snippet: lastSnippet }
    }

    return { status: lastStatus, isAuthOrCf: false, isCfChallenge: false, json: null, snippet: lastSnippet }
}

export async function runUberEatsHolidayWatchdog(
    options?: WatchdogRunOptions
): Promise<WatchdogRunReport> {
    const dryRun = Boolean(options?.dryRun)
    const autoRepair = options?.autoRepair !== false
    const skipEmail = Boolean(options?.skipEmail)
    const horizonDays = Math.min(360, Math.max(30, Math.trunc(options?.horizonDays ?? 330)))
    const now = options?.nowDate || new Date()
    const todayLA = getTodayDateLA(now)
    const nowMinutesLA = getCurrentMinutesLA(now)
    const executedAtLA = formatLaTimestamp(now)

    const report: WatchdogRunReport = {
        executedAt: now.toISOString(),
        executedAtLA,
        todayLA,
        dryRun,
        autoRepair,
        status: 'ok',
        storesChecked: 0,
        storesClean: 0,
        storesWithAnomalies: 0,
        storesRepaired: 0,
        storesFailed: 0,
        emailAlertSent: false,
        dbLogErrors: [],
        results: [],
    }

    const supabase = await getSupabaseAdminClient()

    const [storesRes, mapRes, intRes] = await Promise.all([
        supabase
            .from('stores')
            .select('id, code, name, weekly_hours')
            .eq('is_active', true)
            .order('id', { ascending: true }),
        supabase
            .from('delivery_platform_store_mappings')
            .select('store_id, ubereats_store_uuid')
            .order('store_id', { ascending: true }),
        supabase
            .from('integrations')
            .select('service_name, access_token')
            .eq('service_name', 'ubereats_merchant')
            .maybeSingle(),
    ])

    if (storesRes.error || !storesRes.data) {
        throw new Error(`Watchdog failed loading stores: ${storesRes.error?.message || 'empty'}`)
    }
    if (mapRes.error || !mapRes.data) {
        throw new Error(`Watchdog failed loading delivery mappings: ${mapRes.error?.message || 'empty'}`)
    }
    if (intRes.error) {
        throw new Error(`Watchdog failed loading ubereats_merchant integration: ${intRes.error.message}`)
    }

    const rawCookie = intRes.data?.access_token
        ? decryptIntegrationSecret(intRes.data.access_token)
        : null

    const handleAuthExpired = async (reason: string) => {
        report.status = 'auth_expired'
        report.error = reason

        if (dryRun) return

        // Deduplicate auth-expired notifications (max 1 per 24h)
        const cutoffIso = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString()
        const { data: recentAuthEvents, error: recentErr } = await supabase
            .from('ubereats_holiday_watchdog_events')
            .select('id, detected_at')
            .eq('event_type', 'auth_expired')
            .gte('detected_at', cutoffIso)
            .order('detected_at', { ascending: false })
            .limit(1)

        if (recentErr) {
            report.dbLogErrors.push(`auth_expired dedupe read failed: ${recentErr.message}`)
        }

        const alreadyAlerted24h = Array.isArray(recentAuthEvents) && recentAuthEvents.length > 0
        let emailSent = false

        if (!skipEmail && !alreadyAlerted24h) {
            try {
                await sendSystemEmail({
                    to: 'carlos@tacosgavilan.com',
                    subject: `[Tacos Gavilan] Monitor Uber Eats: Sesión vencida o bloqueada (${todayLA})`,
                    html: `
                        <h2>Aviso del Monitor Automático de Horarios en Uber Eats</h2>
                        <p>El monitor automático que protege las 15 sucursales contra cierres no autorizados no pudo conectarse a Uber Eats Manager.</p>
                        <p><strong>Hora de revisión (LA):</strong> ${executedAtLA}</p>
                        <p><strong>Detalle:</strong> ${reason}</p>
                        <p><strong>Qué hacer:</strong> Inicia sesión nuevamente en Uber Eats Manager para refrescar la conexión de monitoreo.</p>
                    `,
                })
                emailSent = true
                report.emailAlertSent = true
            } catch (e: any) {
                report.dbLogErrors.push(`auth_expired email failed: ${e?.message || e}`)
            }
        }

        if (!alreadyAlerted24h) {
            const { error: insErr } = await supabase
                .from('ubereats_holiday_watchdog_events')
                .insert({
                    business_date_la: todayLA,
                    event_type: 'auth_expired',
                    email_sent: emailSent,
                    notes: reason,
                })
            if (insErr) {
                report.dbLogErrors.push(`auth_expired insert failed: ${insErr.message}`)
            }
        }
    }

    if (!rawCookie) {
        await handleAuthExpired('Falta o no se pudo descifrar la sesión ubereats_merchant en Supabase.')
        return report
    }

    const cleanCookie = rawCookie
        .split(';')
        .map((c) => c.trim())
        .filter((c) => c && !c.toLowerCase().startsWith('selectedrestaurant='))
        .join('; ')

    const ueUuidByStoreId = new Map<number, string>()
    for (const m of mapRes.data) {
        if (m.ubereats_store_uuid) {
            ueUuidByStoreId.set(Number(m.store_id), String(m.ubereats_store_uuid))
        }
    }

    const holidays = getUpcomingOfficialStoreHolidays(todayLA, horizonDays)
    const targetStores = options?.storeId
        ? storesRes.data.filter((s: any) => Number(s.id) === Number(options.storeId))
        : storesRes.data

    const anomaliesForEmail: Array<{
        storeName: string
        storeId: number
        uuid: string
        analysis: HolidayMapAnalysis
        repaired: boolean
        verified: boolean
        repairError?: string
        forensics?: WatchdogStoreResult['forensics']
    }> = []
    const insertedEventIds: number[] = []

    for (const s of targetStores) {
        const storeId = Number(s.id)
        const storeName = String(s.name)
        const uuid = ueUuidByStoreId.get(storeId)
        if (!uuid) continue

        report.storesChecked++

        const norm = normalizeWeeklyHours(s.weekly_hours)
        const weekly: Record<number, StoreWeeklyWindow> = {}
        for (let d = 0; d <= 6; d++) {
            weekly[d] = {
                open: normalizeHHMM(norm[d]?.open || '10:00'),
                close: normalizeHHMM(norm[d]?.close || '00:00'),
            }
        }
        const expectedMap = buildUberEatsExpectedHolidayMap(weekly, holidays, todayLA, nowMinutesLA)
        const allowedElapsedOvernightByDate: Record<string, UberHourRecord | null> = {
            [todayLA]: getAllowedElapsedOvernightRecord(todayLA, weekly, holidays, todayLA, nowMinutesLA),
        }

        const getRes = await fetchUberJson('getHolidayHours', cleanCookie, uuid, { uuid })
        if (getRes.isAuthOrCf) {
            const msg = getRes.isCfChallenge
                ? `Bloqueo anti-bot de Cloudflare en Uber Eats Manager (HTTP ${getRes.status})`
                : `Sesión de Uber Eats Manager expirada (HTTP ${getRes.status})`
            await handleAuthExpired(msg)
            return report
        }

        if (getRes.status !== 200 || getRes.json?.status !== 'success') {
            report.storesFailed++
            report.results.push({
                storeId,
                storeName,
                ubereatsStoreUuid: uuid,
                status: 'error',
                unauthorizedClosures: [],
                missingOrAlteredOfficialDates: [],
                autoRepaired: false,
                repairVerified: false,
                error: `getHolidayHours HTTP ${getRes.status}`,
            })
            await sleep(STORE_DELAY_MS)
            continue
        }

        const actualMap: UberHolidayMap = getRes.json?.data?.holidayHoursMap || {}
        const analysis = analyzeUberEatsHolidayMap(actualMap, expectedMap, todayLA, {
            nowMinutesLA,
            allowedElapsedOvernightByDate,
        })

        if (!analysis.needsRepair) {
            report.storesClean++
            report.results.push({
                storeId,
                storeName,
                ubereatsStoreUuid: uuid,
                status: 'clean',
                unauthorizedClosures: [],
                missingOrAlteredOfficialDates: [],
                autoRepaired: false,
                repairVerified: false,
            })
            await sleep(STORE_DELAY_MS)
            continue
        }

        // ANOMALY DETECTED — capture forensic metadata from getOrderability
        report.storesWithAnomalies++
        let forensics: WatchdogStoreResult['forensics'] = undefined
        try {
            const ordRes = await fetchUberJson('getOrderability', cleanCookie, uuid, { storeUuid: uuid, uuid })
            const f = ordRes.json?.data?.orderabilityFeatures
            if (f) {
                forensics = {
                    orderabilityState: ordRes.json?.data?.orderabilityState || null,
                    updatedAt: f.updatedAt || f.orderabilityStateUpdatedAt || null,
                    caller: f.updateDetails?.caller || null,
                    userUUID: f.updateDetails?.userUUID || null,
                    rawReason: f.updateDetails?.rawReason || null,
                    isPOSOnline: typeof f.isPOSOnline === 'boolean' ? f.isPOSOnline : null,
                }
            }
        } catch {
            // Non-fatal: continue repair even if orderability metadata call fails
        }

        let repaired = false
        let verified = false
        let repairError: string | undefined = undefined
        let afterMap: UberHolidayMap | null = null

        if (!dryRun && autoRepair) {
            const setRes = await fetchUberJson('setHoursOverrides', cleanCookie, uuid, {
                restaurantUUID: uuid,
                hoursOverridesMap: analysis.cleanMap,
            })
            if (setRes.status === 200 && setRes.json?.status === 'success') {
                repaired = true
                await sleep(300)
                const verifyRes = await fetchUberJson('getHolidayHours', cleanCookie, uuid, { uuid })
                if (verifyRes.status === 200 && verifyRes.json?.status === 'success') {
                    afterMap = verifyRes.json?.data?.holidayHoursMap || {}
                    const postAnalysis = analyzeUberEatsHolidayMap(afterMap || {}, expectedMap, todayLA, {
                        nowMinutesLA,
                        allowedElapsedOvernightByDate,
                    })
                    verified = !postAnalysis.needsRepair
                    if (!verified) {
                        repairError = `Post-repair check still has diffs (unauth=${postAnalysis.unauthorizedClosures.join(',')}, missing=${postAnalysis.missingOrAlteredOfficialDates.join(',')})`
                    }
                } else {
                    repairError = `Post-repair verify HTTP ${verifyRes.status}`
                }
            } else {
                repairError = `setHoursOverrides HTTP ${setRes.status}: ${setRes.snippet}`
            }
        }

        if (repaired && verified) {
            report.storesRepaired++
        } else if (!dryRun && autoRepair) {
            report.storesFailed++
        }

        const eventType = analysis.unauthorizedClosures.length > 0
            ? 'unauthorized_closure'
            : 'official_holiday_drift'

        if (!dryRun) {
            const { data: insRow, error: insErr } = await supabase
                .from('ubereats_holiday_watchdog_events')
                .insert({
                    business_date_la: todayLA,
                    event_type: eventType,
                    store_id: storeId,
                    store_name: storeName,
                    ubereats_store_uuid: uuid,
                    unauthorized_dates: analysis.unauthorizedClosures,
                    missing_or_altered_dates: analysis.missingOrAlteredOfficialDates,
                    auto_repaired: repaired,
                    repair_verified: verified,
                    repair_error: repairError || null,
                    uber_orderability_updated_at: forensics?.updatedAt || null,
                    uber_update_caller: forensics?.caller || null,
                    uber_update_user_uuid: forensics?.userUUID || null,
                    uber_update_raw_reason: forensics?.rawReason || null,
                    before_map: actualMap,
                    after_map: afterMap || analysis.cleanMap,
                    email_sent: false,
                    notes: repaired && verified
                        ? 'Auto-reparado y verificado en vivo por el watchdog.'
                        : repairError || 'Solo detección (autoRepair=false).',
                })
                .select('id')
                .maybeSingle()
            if (insErr) {
                report.dbLogErrors.push(`Insert event failed for ${storeName}: ${insErr.message}`)
            } else if (insRow?.id) {
                insertedEventIds.push(Number(insRow.id))
            }
        }

        anomaliesForEmail.push({
            storeName,
            storeId,
            uuid,
            analysis,
            repaired,
            verified,
            repairError,
            forensics,
        })

        report.results.push({
            storeId,
            storeName,
            ubereatsStoreUuid: uuid,
            status: dryRun || !autoRepair
                ? 'anomaly_detected'
                : repaired && verified
                    ? 'repaired'
                    : 'repair_failed',
            unauthorizedClosures: analysis.unauthorizedClosures,
            missingOrAlteredOfficialDates: analysis.missingOrAlteredOfficialDates,
            autoRepaired: repaired,
            repairVerified: verified,
            forensics,
            error: repairError,
        })

        await sleep(STORE_DELAY_MS)
    }

    if (anomaliesForEmail.length > 0) {
        report.status = report.storesRepaired === report.storesWithAnomalies && !dryRun
            ? 'anomalies_repaired'
            : 'anomalies_detected'

        if (!dryRun && !skipEmail) {
            const sortedAnomalies = [...anomaliesForEmail].sort((a, b) =>
                a.storeName.localeCompare(b.storeName, 'es', { sensitivity: 'base' })
            )
            const rowsHtml = sortedAnomalies
                .map((a) => `
                    <li style="margin-bottom:12px;">
                        <strong>${a.storeName}</strong> (Uber UUID: <code>${a.uuid}</code>)<br/>
                        <strong>Cierres NO autorizados detectados:</strong> ${a.analysis.unauthorizedClosures.length > 0 ? a.analysis.unauthorizedClosures.join(', ') : 'Ninguno'}<br/>
                        <strong>Festivos oficiales faltantes o alterados:</strong> ${a.analysis.missingOrAlteredOfficialDates.length > 0 ? a.analysis.missingOrAlteredOfficialDates.join(', ') : 'Ninguno'}<br/>
                        <strong>Acción automática:</strong> ${a.repaired && a.verified ? '✅ Eliminados y restaurados automáticamente (verificado en vivo)' : a.repairError ? `⚠️ Error al reparar: ${a.repairError}` : 'Solo detección'}<br/>
                        <small style="color:#555;">Evidencia para Soporte Uber Tier 2 — Estado: ${a.forensics?.orderabilityState || 'N/A'} | Último cambio Uber: ${a.forensics?.updatedAt || 'N/A'} | Caller: ${a.forensics?.caller || 'N/A'} | UserUUID: ${a.forensics?.userUUID || 'N/A'}</small>
                    </li>
                `)
                .join('')

            const storeNames = sortedAnomalies.map((a) => a.storeName).join(', ')
            const hasUnauthorizedClosures = sortedAnomalies.some((a) => a.analysis.unauthorizedClosures.length > 0)
            const emailSubject = hasUnauthorizedClosures
                ? `[Tacos Gavilan] 🛡️ Alerta Uber Eats (${storeNames}): Cierre no autorizado ${report.status === 'anomalies_repaired' ? 'BLOQUEADO y REPARADO' : 'DETECTADO'}`
                : `[Tacos Gavilan] 📅 Aviso Uber Eats (${storeNames}): Horario festivo ${report.status === 'anomalies_repaired' ? 'RESTAURADO automáticamente' : 'con diferencia'}`
            const emailIntro = hasUnauthorizedClosures
                ? 'El monitor detectó cierres no autorizados en los horarios especiales de Uber Eats y registró la hora exacta como evidencia.'
                : 'El monitor detectó diferencias en horarios festivos oficiales de Uber Eats (ej. tras sincronización nocturna de Toast) y restauró el calendario oficial.'
            try {
                await sendSystemEmail({
                    to: 'carlos@tacosgavilan.com',
                    subject: emailSubject,
                    html: `
                        <h2>Escudo Automático de Horarios en Uber Eats — Tacos Gavilan</h2>
                        <p>${emailIntro}</p>
                        <p><strong>Hora exacta de detección (Los Ángeles):</strong> ${executedAtLA}</p>
                        <ul>${rowsHtml}</ul>
                        <p style="font-size:12px;color:#666;">Este evento quedó guardado permanentemente en Supabase (<code>ubereats_holiday_watchdog_events</code>) para auditoría e historial operativo.</p>
                    `,
                })
                report.emailAlertSent = true
                if (insertedEventIds.length > 0) {
                    const { error: updErr } = await supabase
                        .from('ubereats_holiday_watchdog_events')
                        .update({ email_sent: true })
                        .in('id', insertedEventIds)
                    if (updErr) {
                        report.dbLogErrors.push(`Update email_sent failed: ${updErr.message}`)
                    }
                }
            } catch (e: any) {
                report.dbLogErrors.push(`Anomaly alert email failed: ${e?.message || e}`)
            }
        }
    } else if (report.storesFailed > 0) {
        report.status = 'error'
    }

    return report
}
