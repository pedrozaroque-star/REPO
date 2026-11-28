/**
 * @module lib/system-health-sentinel
 * @description Guardián automatizado v2 de salud para Supabase, Storage y Vercel (Automated System Health Sentinel).
 * Monitorea en tiempo real el tamaño exacto de PostgreSQL (`pg_database_size`), Supabase Storage (`100 GB`),
 * detección automática de reinicios inesperados (`pg_postmaster_start_time`), Top 6 tablas más pesadas en MB,
 * tendencia y proyección de crecimiento de disco a 30 días, conexiones activas, consultas lentas (>15s),
 * Cache Hit Ratio, frescura de Toast POS por sucursal (15 tiendas), disponibilidad de Vercel Producción,
 * sitio público `tacosgavilan.com` y salud de integraciones clave.
 *
 * @businessRules
 * - Horario laboral del negocio: 6:00 AM a 5:59 AM del siguiente día (Turno PM inicia a las 5:00 PM, `America/Los_Angeles`).
 * - Base de Datos PostgreSQL (Spend Cap 8.0 GB): Preventivo `6.0 GB` (75%), Crítico `7.2 GB` (90%).
 * - Supabase Storage (Cuota Pro 100.0 GB): Preventivo `75.0 GB` (75%), Crítico `90.0 GB` (90%). Caché de 6 h para no escanear `storage.objects` en cada corrida del cron.
 * - Reinicio inesperado (OOM / Crash): si `pg_postmaster_start_time()` cambia frente al último chequeo persistido, alerta de inmediato.
 * - Cooldown Anti-Spam + Recuperación (`All Clear`): alertas preventivas cada 24 h si el estado no cambia, críticas cada 6 h, cambios de estado y reinicios de inmediato, y correo automático `✅ SISTEMA RECUPERADO` cuando un incidente vuelve a `HEALTHY`.
 *
 * @dataFlow
 * - Vercel Cron (`44 *\/2 * * *`, cada 2 horas sin colisiones) o `/admin/salud-sistema` -> `/api/cron/monitor-system-health` -> `lib/system-health-sentinel.ts`
 * - RPC `public.get_system_health_metrics()` (O(1)) + RPC `public.get_storage_health_metrics()` (caché 6 h) + `sales_daily_cache` + `integrations` + Pings HTTP con `AbortSignal.timeout` -> Persistencia de estado + historial 35 días en `integrations` -> Correo HTML compatible con Gmail.
 *
 * @notes
 * - 2026-11-28 (v1): Eliminado el escaneo paralelo 6× `count: 'exact'` (causante de falsas alarmas de 5,706 ms) y la fórmula `BASELINE_MEAT_ROWS`; reemplazados por RPC O(1) con `pg_database_size` y filtrado `backend_type = 'client backend'` (excluyendo `walsender`).
 * - 2026-11-28 (v2): Agregado monitoreo de Supabase Storage (`100 GB`), detección de reinicios OOM, Top 6 tablas por MB reales, tendencia/runway de 30 días, frescura Toast por tienda (`external_id`), ping a `tacosgavilan.com`, integraciones clave, correo automático `All Clear`, botón CTA al panel en Gmail y cron escalonado cada 2 horas.
 */

import { getSupabaseAdminClient } from '@/lib/supabase'
import { sendSystemEmail } from '@/lib/system-mailer'
import { getLANowParts } from '@/lib/inventory/food-cost-sales-resolver'
import { formatStoreDisplayName } from '@/lib/store-display'

export type HealthStatusLevel = 'HEALTHY' | 'WARNING' | 'CRITICAL'

export interface DatabaseHealthMetrics {
    totalConnections: number
    maxConnections: number
    connectionUsagePct: number
    activeQueries: number
    idleInTx: number
    lockWaits: number
    longRunningQueries15s: number
    cacheHitRatioPct: number
    uptimeHours: number
    postmasterStartTime?: string | null
    deadlocks?: number
    restartedSinceLastCheck?: boolean
    previousStartTime?: string | null
}

export interface TopTableMetric {
    tableName: string
    totalMb: number
    approxRows: number
    pctOfDb: number
    deadTuples: number
}

export interface StorageBucketMetric {
    bucketId: string
    files: number
    sizeGb: number
}

export interface StorageBucketsReport {
    totalGb: number
    maxStorageGb: number
    usagePercent: number
    headroomGb: number
    totalFiles: number
    buckets: StorageBucketMetric[]
    cachedAt: string
    fromCache: boolean
}

export interface StorageTrendPoint {
    date: string // YYYY-MM-DD (America/Los_Angeles business date)
    dbGb: number
    storageGb: number | null
}

export interface StorageTrendReport {
    sampleDays: number
    delta7dMb: number | null
    delta30dMb: number | null
    estimatedMonthsToWarning: number | null
    statusLabel: 'insufficient' | 'stable' | 'growing'
}

export interface PublicWebsiteHealth {
    url: string
    status: number
    latencyMs: number
    isHealthy: boolean
}

export interface IntegrationSyncHealth {
    serviceName: string
    label: string
    updatedAt: string | null
    staleHours: number | null
    isStale: boolean
}

export interface HealthReport {
    timestamp: string
    overallStatus: HealthStatusLevel
    storage: {
        estimatedTotalGb: number
        maxDiskGb: number
        usagePercent: number
        headroomGb: number
        meatRows: number
        salesRows: number
        schedulesRows: number
        pmixRows: number
        foodCostCacheRows?: number
        portionAlertsRows?: number
        dbSizeBytes?: number
        isExactDbSize?: boolean
    }
    databaseLatencyMs: number
    databaseMetrics?: DatabaseHealthMetrics
    topTables?: TopTableMetric[]
    storageBuckets?: StorageBucketsReport
    storageTrend?: StorageTrendReport
    toastSync: {
        activeStoresToday: number
        expectedActiveStores?: number
        missingStoreNames?: string[]
        latestSyncTime: string | null
        staleMinutes?: number | null
        isSyncFresh: boolean
    }
    vercelProduction: {
        status: number
        latencyMs: number
        isHealthy: boolean
    }
    publicWebsite?: PublicWebsiteHealth
    integrationsHealth?: IntegrationSyncHealth[]
    alerts: string[]
    recommendedAction: string | null
}

export interface SentinelPersistedState {
    lastStatus: HealthStatusLevel | null
    lastNotifiedAt: number
    lastPostmasterStartTime: string | null
    lastStorageBuckets: StorageBucketsReport | null
    history: StorageTrendPoint[]
}

const SPEND_CAP_LIMIT_GB = 8.0
const WARNING_THRESHOLD_GB = 6.0
const CRITICAL_THRESHOLD_GB = 7.2

const STORAGE_LIMIT_GB = 100.0
const STORAGE_WARNING_GB = 75.0
const STORAGE_CRITICAL_GB = 90.0
const STORAGE_CACHE_TTL_MS = 6 * 60 * 60 * 1000 // 6 horas para proteger RAM ci_small
const STORAGE_MANUAL_MIN_AGE_MS = 15 * 60 * 1000 // Máximo 1 escaneo cada 15 min por clics repetidos

const BYTES_PER_GIB = 1024 ** 3
const BYTES_PER_MIB = 1024 ** 2
const MAX_HISTORY_POINTS = 35

const DASHBOARD_URL = 'https://tacosgavilan.vercel.app/admin/salud-sistema'
const PUBLIC_SITE_URL = 'https://tacosgavilan.com'

interface SystemHealthMetricsRpcRow {
    db_size_bytes: number | string | null
    meat_rows: number | string | null
    sales_rows: number | string | null
    schedules_rows: number | string | null
    pmix_rows: number | string | null
    food_cost_cache_rows: number | string | null
    portion_alerts_rows: number | string | null
    total_connections: number | string | null
    max_connections: number | string | null
    active_queries: number | string | null
    idle_in_tx: number | string | null
    lock_waits: number | string | null
    long_running_queries_15s: number | string | null
    cache_hit_ratio_pct: number | string | null
    uptime_hours: number | string | null
    postmaster_start_time?: string | null
    deadlocks?: number | string | null
    top_tables?: Array<{
        table_name?: string
        total_bytes?: number | string
        approx_rows?: number | string
        dead_tuples?: number | string
    }> | null
}

interface StorageHealthMetricsRpcRow {
    total_files: number | string | null
    total_bytes: number | string | null
    buckets?: Array<{
        bucket_id?: string
        files?: number | string
        bytes?: number | string
    }> | null
}

function escapeHtml(value: string): string {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
}

/**
 * Determina de forma pura si el timestamp de arranque de PostgreSQL cambió frente al último chequeo.
 */
export function detectUnexpectedRestart(
    currentStartIso: string | null | undefined,
    previousStartIso: string | null | undefined
): boolean {
    if (!currentStartIso || !previousStartIso) return false
    const currMs = Date.parse(currentStartIso)
    const prevMs = Date.parse(previousStartIso)
    if (!Number.isFinite(currMs) || !Number.isFinite(prevMs)) return false
    return Math.abs(currMs - prevMs) > 60_000
}

/**
 * Actualiza el historial diario compacto (máximo 35 días) y calcula variación 7d/30d + proyección a 6.0 GB.
 */
export function computeStorageTrend(
    prevHistory: StorageTrendPoint[],
    todayBusinessDate: string,
    currentDbGb: number,
    isExactDbSize: boolean,
    currentStorageGb: number | null
): { history: StorageTrendPoint[]; trend: StorageTrendReport } {
    const map = new Map<string, StorageTrendPoint>()
    for (const pt of prevHistory || []) {
        if (pt && typeof pt.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(pt.date) && Number.isFinite(pt.dbGb) && pt.dbGb > 0) {
            map.set(pt.date, {
                date: pt.date,
                dbGb: Number(pt.dbGb.toFixed(3)),
                storageGb: pt.storageGb !== null && Number.isFinite(pt.storageGb) ? Number(pt.storageGb.toFixed(2)) : null
            })
        }
    }

    if (isExactDbSize && Number.isFinite(currentDbGb) && currentDbGb > 0) {
        map.set(todayBusinessDate, {
            date: todayBusinessDate,
            dbGb: Number(currentDbGb.toFixed(3)),
            storageGb: currentStorageGb !== null && Number.isFinite(currentStorageGb)
                ? Number(currentStorageGb.toFixed(2))
                : (map.get(todayBusinessDate)?.storageGb ?? null)
        })
    }

    const sorted = Array.from(map.values())
        .sort((a, b) => a.date.localeCompare(b.date))
        .slice(-MAX_HISTORY_POINTS)

    if (sorted.length < 2) {
        return {
            history: sorted,
            trend: {
                sampleDays: sorted.length,
                delta7dMb: null,
                delta30dMb: null,
                estimatedMonthsToWarning: null,
                statusLabel: 'insufficient'
            }
        }
    }

    const latest = sorted[sorted.length - 1]
    const latestMs = Date.parse(`${latest.date}T12:00:00Z`)
    const dayDiff = (d: string) => Math.round((latestMs - Date.parse(`${d}T12:00:00Z`)) / (24 * 60 * 60 * 1000))

    // Punto base más cercano a 7 días atrás (dentro de 1..8 días)
    let base7: StorageTrendPoint | null = null
    for (const pt of sorted) {
        const diff = dayDiff(pt.date)
        if (diff >= 1 && diff <= 8) {
            base7 = pt
            break
        }
    }
    const delta7dMb = base7 ? Math.round((latest.dbGb - base7.dbGb) * 1024) : null

    const earliest = sorted[0]
    const totalSpanDays = dayDiff(earliest.date)
    const delta30dMb = totalSpanDays >= 7 ? Math.round((latest.dbGb - earliest.dbGb) * 1024) : null

    let estimatedMonthsToWarning: number | null = null
    let statusLabel: StorageTrendReport['statusLabel'] = totalSpanDays < 2 ? 'insufficient' : 'stable'

    if (totalSpanDays >= 3 && latest.dbGb < WARNING_THRESHOLD_GB) {
        const dailyGbGrowth = (latest.dbGb - earliest.dbGb) / totalSpanDays
        if (dailyGbGrowth > 0.005) {
            // Crecimiento sostenido > ~5 MB/día
            const remainingGb = WARNING_THRESHOLD_GB - latest.dbGb
            const months = remainingGb / (dailyGbGrowth * 30.4375)
            if (Number.isFinite(months) && months > 0) {
                estimatedMonthsToWarning = Number(Math.min(months, 99.9).toFixed(1))
                statusLabel = 'growing'
            }
        }
    }

    return {
        history: sorted,
        trend: {
            sampleDays: sorted.length,
            delta7dMb,
            delta30dMb,
            estimatedMonthsToWarning,
            statusLabel
        }
    }
}

/**
 * Determina si corresponde enviar un correo automático de recuperación (`All Clear`).
 */
export function shouldSendRecoveryEmail(
    currentStatus: HealthStatusLevel,
    lastStatus: HealthStatusLevel | null,
    lastNotifiedAt: number
): boolean {
    return (
        currentStatus === 'HEALTHY' &&
        (lastStatus === 'WARNING' || lastStatus === 'CRITICAL') &&
        lastNotifiedAt > 0
    )
}

/**
 * Realiza un diagnóstico exhaustivo de Supabase (BD + Storage), Toast POS, Vercel, sitio público e integraciones.
 */
export async function runSystemHealthCheck(options?: {
    prevState?: SentinelPersistedState
    forceRefreshStorage?: boolean
}): Promise<HealthReport> {
    const supabase = await getSupabaseAdminClient()
    const prevState = options?.prevState ?? await getLastSentinelState()
    const alerts: string[] = []
    let overallStatus: HealthStatusLevel = 'HEALTHY'

    // 1. Telemetría Real de PostgreSQL + Latencia en 1 sola consulta O(1) (cero count('exact') masivo)
    const t0 = performance.now()
    const { data: rpcData, error: rpcError } = await supabase.rpc('get_system_health_metrics')
    const rpcLatencyMs = Math.round(performance.now() - t0)

    const metricsRow: SystemHealthMetricsRpcRow | null = Array.isArray(rpcData)
        ? (rpcData[0] as SystemHealthMetricsRpcRow | undefined) ?? null
        : (rpcData as SystemHealthMetricsRpcRow | null)

    let databaseLatencyMs = rpcLatencyMs
    let dbSizeBytes = 0
    let isExactDbSize = false
    let estimatedTotalGb = 0
    let meatRows = 0
    let salesRows = 0
    let schedulesRows = 0
    let pmixRows = 0
    let foodCostCacheRows = 0
    let portionAlertsRows = 0
    let databaseMetrics: DatabaseHealthMetrics | undefined
    let topTables: TopTableMetric[] = []

    if (!rpcError && metricsRow) {
        // Guard contra falsas alarmas por cold-start TCP/TLS de Vercel serverless
        if (rpcLatencyMs > 1500) {
            const tPing = performance.now()
            const { error: pingError } = await supabase.from('stores').select('id').limit(1)
            const warmPingMs = Math.round(performance.now() - tPing)
            if (!pingError) {
                databaseLatencyMs = Math.min(rpcLatencyMs, warmPingMs)
            }
        }

        dbSizeBytes = Math.max(0, Number(metricsRow.db_size_bytes) || 0)
        isExactDbSize = dbSizeBytes > 0
        estimatedTotalGb = Number((dbSizeBytes / BYTES_PER_GIB).toFixed(2))

        meatRows = Math.max(0, Math.round(Number(metricsRow.meat_rows) || 0))
        salesRows = Math.max(0, Math.round(Number(metricsRow.sales_rows) || 0))
        schedulesRows = Math.max(0, Math.round(Number(metricsRow.schedules_rows) || 0))
        pmixRows = Math.max(0, Math.round(Number(metricsRow.pmix_rows) || 0))
        foodCostCacheRows = Math.max(0, Math.round(Number(metricsRow.food_cost_cache_rows) || 0))
        portionAlertsRows = Math.max(0, Math.round(Number(metricsRow.portion_alerts_rows) || 0))

        const totalConnections = Math.max(0, Math.round(Number(metricsRow.total_connections) || 0))
        const maxConnections = Math.max(0, Math.round(Number(metricsRow.max_connections) || 0))
        const connectionUsagePct = maxConnections > 0
            ? Number(((totalConnections / maxConnections) * 100).toFixed(1))
            : 0
        const activeQueries = Math.max(0, Math.round(Number(metricsRow.active_queries) || 0))
        const idleInTx = Math.max(0, Math.round(Number(metricsRow.idle_in_tx) || 0))
        const lockWaits = Math.max(0, Math.round(Number(metricsRow.lock_waits) || 0))
        const longRunningQueries15s = Math.max(0, Math.round(Number(metricsRow.long_running_queries_15s) || 0))
        const cacheHitRatioPct = Number((Number(metricsRow.cache_hit_ratio_pct) || 0).toFixed(2))
        const uptimeHours = Number((Number(metricsRow.uptime_hours) || 0).toFixed(2))
        const postmasterStartTime = metricsRow.postmaster_start_time || null
        const deadlocks = Math.max(0, Math.round(Number(metricsRow.deadlocks) || 0))

        const restartedSinceLastCheck = detectUnexpectedRestart(
            postmasterStartTime,
            prevState.lastPostmasterStartTime
        )

        databaseMetrics = {
            totalConnections,
            maxConnections,
            connectionUsagePct,
            activeQueries,
            idleInTx,
            lockWaits,
            longRunningQueries15s,
            cacheHitRatioPct,
            uptimeHours,
            postmasterStartTime,
            deadlocks,
            restartedSinceLastCheck,
            previousStartTime: restartedSinceLastCheck ? prevState.lastPostmasterStartTime : null
        }

        if (Array.isArray(metricsRow.top_tables)) {
            topTables = metricsRow.top_tables
                .filter((row) => row && typeof row.table_name === 'string')
                .map((row) => {
                    const bytes = Math.max(0, Number(row.total_bytes) || 0)
                    return {
                        tableName: String(row.table_name),
                        totalMb: Number((bytes / BYTES_PER_MIB).toFixed(1)),
                        approxRows: Math.max(0, Math.round(Number(row.approx_rows) || 0)),
                        pctOfDb: dbSizeBytes > 0 ? Number(((bytes / dbSizeBytes) * 100).toFixed(1)) : 0,
                        deadTuples: Math.max(0, Math.round(Number(row.dead_tuples) || 0))
                    }
                })
        }

        if (restartedSinceLastCheck && postmasterStartTime) {
            const restartLA = new Date(postmasterStartTime).toLocaleString('es-US', {
                timeZone: 'America/Los_Angeles',
                timeZoneName: 'short'
            })
            if (uptimeHours < 4) overallStatus = 'CRITICAL'
            else if (overallStatus === 'HEALTHY') overallStatus = 'WARNING'
            alerts.push(
                `Reinicio inesperado de PostgreSQL detectado (${restartLA}; uptime actual: ${uptimeHours} h). Revisar si hubo evento OOM o mantenimiento de Supabase.`
            )
        }

        if (connectionUsagePct >= 90) {
            overallStatus = 'CRITICAL'
            alerts.push(`Saturación crítica de conexiones en Supabase: ${totalConnections} / ${maxConnections} (${connectionUsagePct}%).`)
        } else if (connectionUsagePct >= 75) {
            if (overallStatus === 'HEALTHY') overallStatus = 'WARNING'
            alerts.push(`Uso elevado de conexiones en Supabase: ${totalConnections} / ${maxConnections} (${connectionUsagePct}%).`)
        }

        if (longRunningQueries15s >= 2) {
            if (overallStatus === 'HEALTHY') overallStatus = 'WARNING'
            alerts.push(`${longRunningQueries15s} consultas activas en PostgreSQL llevan más de 15 segundos ejecutándose.`)
        }

        if (lockWaits >= 3) {
            if (overallStatus === 'HEALTHY') overallStatus = 'WARNING'
            alerts.push(`Contención de bloqueos (Lock Waits) en PostgreSQL: ${lockWaits} sesiones en espera.`)
        }

        if (idleInTx >= 5) {
            if (overallStatus === 'HEALTHY') overallStatus = 'WARNING'
            alerts.push(`${idleInTx} transacciones abiertas en estado "idle in transaction" en PostgreSQL.`)
        }

        if (cacheHitRatioPct > 0 && cacheHitRatioPct < 95) {
            if (overallStatus === 'HEALTHY') overallStatus = 'WARNING'
            alerts.push(`Cache Hit Ratio de PostgreSQL bajo (${cacheHitRatioPct}%, óptimo >98%): presión de RAM detectada.`)
        }
    } else {
        console.warn('[Sentinel] RPC get_system_health_metrics no disponible:', rpcError?.message || 'sin datos')
        const tPing = performance.now()
        const { error: pingError } = await supabase.from('stores').select('id').limit(1)
        databaseLatencyMs = Math.round(performance.now() - tPing)
        alerts.push(`No se pudieron leer las métricas exactas de PostgreSQL (${rpcError?.message || pingError?.message || 'sin respuesta'}).`)
        if (overallStatus === 'HEALTHY') overallStatus = 'WARNING'
    }

    if (databaseLatencyMs > 3000) {
        alerts.push(`Elevada latencia en Supabase: ${databaseLatencyMs}ms (Umbral normal: <1000ms).`)
        if (overallStatus === 'HEALTHY') overallStatus = 'WARNING'
    }

    const usagePercent = Number(((estimatedTotalGb / SPEND_CAP_LIMIT_GB) * 100).toFixed(1))
    const headroomGb = Number(Math.max(0, SPEND_CAP_LIMIT_GB - estimatedTotalGb).toFixed(2))

    let recommendedAction: string | null = null

    if (isExactDbSize && estimatedTotalGb >= CRITICAL_THRESHOLD_GB) {
        overallStatus = 'CRITICAL'
        alerts.push(
            `RIESGO INMINENTE: El almacenamiento real de la base de datos alcanzó ${estimatedTotalGb} GB (${usagePercent}% de los 8 GB del Spend Cap). ` +
            `Si no se amplía, PostgreSQL entrará en Read-Only Mode (Modo Solo Lectura) bloqueando ventas y pedidos.`
        )
        recommendedAction = 'Desactivar de inmediato el Spend Cap en Supabase Dashboard (Settings -> Infrastructure) y habilitar ampliación de disco.'
    } else if (isExactDbSize && estimatedTotalGb >= WARNING_THRESHOLD_GB) {
        if (overallStatus === 'HEALTHY') overallStatus = 'WARNING'
        alerts.push(
            `ALERTA PREVENTIVA: La base de datos superó los ${WARNING_THRESHOLD_GB} GB (${estimatedTotalGb} GB ocupados, ${usagePercent}% del límite de 8 GB). ` +
            `Quedan ${headroomGb} GB libres antes del bloqueo de Spend Cap.`
        )
        recommendedAction = 'Planificar en los próximos días la desactivación del Spend Cap o compra de disco adicional (Compute / Storage Add-on).'
    }

    // 2. Monitoreo de Supabase Storage (100 GB cuota Pro — con caché de 6 h para proteger ci_small RAM)
    let storageBuckets: StorageBucketsReport | undefined
    const prevStorage = prevState.lastStorageBuckets
    const prevStorageAgeMs = prevStorage?.cachedAt ? Date.now() - Date.parse(prevStorage.cachedAt) : Number.POSITIVE_INFINITY
    const shouldQueryStorage =
        !prevStorage ||
        !Number.isFinite(prevStorageAgeMs) ||
        prevStorageAgeMs >= STORAGE_CACHE_TTL_MS ||
        (Boolean(options?.forceRefreshStorage) && prevStorageAgeMs >= STORAGE_MANUAL_MIN_AGE_MS)

    if (shouldQueryStorage) {
        const { data: stData, error: stErr } = await supabase.rpc('get_storage_health_metrics')
        const stRow: StorageHealthMetricsRpcRow | null = Array.isArray(stData)
            ? (stData[0] as StorageHealthMetricsRpcRow | undefined) ?? null
            : (stData as StorageHealthMetricsRpcRow | null)

        if (!stErr && stRow) {
            const totalBytes = Math.max(0, Number(stRow.total_bytes) || 0)
            const totalFiles = Math.max(0, Math.round(Number(stRow.total_files) || 0))
            const totalGb = Number((totalBytes / BYTES_PER_GIB).toFixed(2))
            const stUsagePercent = Number(((totalGb / STORAGE_LIMIT_GB) * 100).toFixed(1))
            const stHeadroomGb = Number(Math.max(0, STORAGE_LIMIT_GB - totalGb).toFixed(2))
            const buckets: StorageBucketMetric[] = Array.isArray(stRow.buckets)
                ? stRow.buckets
                    .filter((b) => b && typeof b.bucket_id === 'string')
                    .map((b) => ({
                        bucketId: String(b.bucket_id),
                        files: Math.max(0, Math.round(Number(b.files) || 0)),
                        sizeGb: Number((Math.max(0, Number(b.bytes) || 0) / BYTES_PER_GIB).toFixed(2))
                    }))
                : []

            storageBuckets = {
                totalGb,
                maxStorageGb: STORAGE_LIMIT_GB,
                usagePercent: stUsagePercent,
                headroomGb: stHeadroomGb,
                totalFiles,
                buckets,
                cachedAt: new Date().toISOString(),
                fromCache: false
            }
        } else if (prevStorage) {
            storageBuckets = { ...prevStorage, fromCache: true }
        }
    } else if (prevStorage) {
        storageBuckets = { ...prevStorage, fromCache: true }
    }

    if (storageBuckets) {
        if (storageBuckets.totalGb >= STORAGE_CRITICAL_GB) {
            overallStatus = 'CRITICAL'
            alerts.push(
                `RIESGO EN SUPABASE STORAGE: Los archivos/fotos alcanzaron ${storageBuckets.totalGb} GB de ${STORAGE_LIMIT_GB} GB (${storageBuckets.usagePercent}%).`
            )
            if (!recommendedAction) {
                recommendedAction = 'Depurar fotos históricas antiguas en los buckets más pesados (ej. checklist-photos) o ampliar cuota de Storage en Supabase.'
            }
        } else if (storageBuckets.totalGb >= STORAGE_WARNING_GB) {
            if (overallStatus === 'HEALTHY') overallStatus = 'WARNING'
            alerts.push(
                `ALERTA PREVENTIVA STORAGE: Supabase Storage superó ${STORAGE_WARNING_GB} GB (${storageBuckets.totalGb} GB / ${STORAGE_LIMIT_GB} GB, ${storageBuckets.usagePercent}%).`
            )
            if (!recommendedAction) {
                recommendedAction = 'Programar política de retención para fotos antiguas en checklist-photos antes de alcanzar los 100 GB.'
            }
        }
    }

    // 3. Verificación de Frescura Real de Toast POS por Sucursal (Regla 6:00 AM America/Los_Angeles)
    const laNow = getLANowParts()
    const todayStr = laNow.businessDate
    const currentHour = laNow.hour

    const [storesRes, todaySalesRes] = await Promise.all([
        supabase.from('stores').select('id, name, external_id').eq('is_active', true),
        supabase
            .from('sales_daily_cache')
            .select('store_id, updated_at')
            .eq('business_date', todayStr)
            .order('updated_at', { ascending: false })
    ])

    const todaySalesErr = todaySalesRes.error
    const todaySales = todaySalesRes.data || []

    if (todaySalesErr) {
        alerts.push(`Error consultando sales_daily_cache para hoy (${todayStr}): ${todaySalesErr.message}`)
        if (overallStatus === 'HEALTHY') overallStatus = 'WARNING'
    }

    const activeToastStores = (storesRes.data || []).filter((s: any) => Boolean(s.external_id))
    const expectedActiveStores = activeToastStores.length > 0 ? activeToastStores.length : 15
    const syncedStoreKeys = new Set<string>(todaySales.map((r: any) => String(r.store_id)))

    const missingStoreNames = activeToastStores
        .filter((s: any) => !syncedStoreKeys.has(String(s.external_id)) && !syncedStoreKeys.has(String(s.id)))
        .map((s: any) => formatStoreDisplayName(s.name || ''))
        .filter(Boolean)
        .sort((a: string, b: string) => a.localeCompare(b, 'es'))

    const activeStoresToday = activeToastStores.length > 0
        ? Math.max(0, expectedActiveStores - missingStoreNames.length)
        : todaySales.length
    const latestSyncTime = todaySales.length > 0 ? todaySales[0].updated_at : null
    const latestSyncMs = latestSyncTime ? Date.parse(latestSyncTime) : NaN
    const staleMinutes = Number.isFinite(latestSyncMs)
        ? Math.max(0, Math.round((Date.now() - latestSyncMs) / 60_000))
        : null

    // Ventanas operativas reales de Tacos Gavilan (tiendas abren 8–10 AM y cierran 12 AM–3 AM)
    const isOperatingHours = currentHour >= 9 || currentHour < 3
    const isAllStoresOpenWindow = currentHour >= 11 && currentHour < 23
    const isStaleSyncWindow = currentHour >= 10 || currentHour < 2

    let isSyncFresh = !todaySalesErr
    if (!todaySalesErr && isOperatingHours && activeStoresToday === 0) {
        isSyncFresh = false
        alerts.push(`Pipeline de Toast inactivo: No se han registrado ventas hoy (${todayStr}) en horario operativo.`)
        if (overallStatus !== 'CRITICAL') overallStatus = 'WARNING'
    } else if (!todaySalesErr && isAllStoresOpenWindow && missingStoreNames.length > 0) {
        isSyncFresh = false
        alerts.push(
            `Sincronización Toast incompleta: faltan ${missingStoreNames.length} de ${expectedActiveStores} sucursales hoy (${missingStoreNames.join(', ')}).`
        )
        if (overallStatus === 'HEALTHY') overallStatus = 'WARNING'
    } else if (!todaySalesErr && isStaleSyncWindow && staleMinutes !== null && staleMinutes > 60) {
        isSyncFresh = false
        alerts.push(
            `Sincronización de ventas Toast atrasada: última actualización hace ${staleMinutes} min (frecuencia esperada: cada 10 min).`
        )
        if (overallStatus === 'HEALTHY') overallStatus = 'WARNING'
    }

    // 4. Verificación en paralelo (concurrencia = 2) de Vercel Producción y Sitio Público tacosgavilan.com
    const [vercelResult, publicSiteResult] = await Promise.all([
        (async () => {
            try {
                const vt0 = performance.now()
                const vRes = await fetch('https://tacosgavilan.vercel.app/login', {
                    method: 'GET',
                    headers: { 'User-Agent': 'TEG-System-Sentinel/2.0' },
                    cache: 'no-store',
                    signal: AbortSignal.timeout(10_000)
                })
                return {
                    status: vRes.status,
                    latencyMs: Math.round(performance.now() - vt0),
                    isHealthy: vRes.status === 200,
                    errorMsg: vRes.status !== 200 ? `HTTP ${vRes.status}` : null
                }
            } catch (err: any) {
                return { status: 0, latencyMs: 0, isHealthy: false, errorMsg: err?.message || 'Timeout' }
            }
        })(),
        (async () => {
            try {
                const pt0 = performance.now()
                const pRes = await fetch(PUBLIC_SITE_URL, {
                    method: 'GET',
                    headers: { 'User-Agent': 'TEG-System-Sentinel/2.0' },
                    cache: 'no-store',
                    signal: AbortSignal.timeout(8_000)
                })
                const ok = pRes.status >= 200 && pRes.status < 400
                return {
                    url: PUBLIC_SITE_URL,
                    status: pRes.status,
                    latencyMs: Math.round(performance.now() - pt0),
                    isHealthy: ok,
                    errorMsg: !ok ? `HTTP ${pRes.status}` : null
                }
            } catch (err: any) {
                return { url: PUBLIC_SITE_URL, status: 0, latencyMs: 0, isHealthy: false, errorMsg: err?.message || 'Timeout' }
            }
        })()
    ])

    if (!vercelResult.isHealthy) {
        alerts.push(
            vercelResult.status > 0
                ? `Vercel Producción respondió con código HTTP ${vercelResult.status} (esperado: 200).`
                : `Error de conexión hacia Vercel Producción: ${vercelResult.errorMsg}`
        )
        overallStatus = 'CRITICAL'
    }

    if (!publicSiteResult.isHealthy) {
        alerts.push(
            publicSiteResult.status > 0
                ? `Sitio público tacosgavilan.com respondió con código HTTP ${publicSiteResult.status}.`
                : `Error de conexión hacia sitio público tacosgavilan.com: ${publicSiteResult.errorMsg}`
        )
        if (overallStatus === 'HEALTHY') overallStatus = 'WARNING'
    }

    // 5. Salud de integraciones críticas registradas en `public.integrations`
    const TRACKED_INTEGRATIONS: Array<{ serviceName: string; label: string; maxStaleHours: number | null }> = [
        { serviceName: 'delivery_sync_status', label: 'Conciliación Delivery', maxStaleHours: 36 },
        { serviceName: 'quickbooks', label: 'QuickBooks Online', maxStaleHours: null },
        { serviceName: 'crear_bills_last_sync', label: 'Sincronización Bills', maxStaleHours: 36 },
        { serviceName: 'viele_store_invoices_cache', label: 'Viele & Sons (Facturas)', maxStaleHours: null }
    ]

    const { data: integRows } = await supabase
        .from('integrations')
        .select('service_name, updated_at')
        .in('service_name', TRACKED_INTEGRATIONS.map((i) => i.serviceName))

    const integByName = new Map<string, string | null>()
    for (const row of integRows || []) {
        integByName.set(String((row as any).service_name), (row as any).updated_at || null)
    }

    const integrationsHealth: IntegrationSyncHealth[] = TRACKED_INTEGRATIONS.map((item) => {
        const updatedAt = integByName.get(item.serviceName) ?? null
        const ms = updatedAt ? Date.parse(updatedAt) : NaN
        const staleHours = Number.isFinite(ms)
            ? Number(Math.max(0, (Date.now() - ms) / (60 * 60 * 1000)).toFixed(1))
            : null
        const isStale = Boolean(item.maxStaleHours && staleHours !== null && staleHours > item.maxStaleHours)
        if (isStale) {
            alerts.push(`Sincronización ${item.label} lleva ${staleHours} h sin actualizarse (umbral: ${item.maxStaleHours} h).`)
            if (overallStatus === 'HEALTHY') overallStatus = 'WARNING'
        }
        return {
            serviceName: item.serviceName,
            label: item.label,
            updatedAt,
            staleHours,
            isStale
        }
    })

    // 6. Tendencia de crecimiento y proyección (Runway) a 6.0 GB
    const { trend: storageTrend } = computeStorageTrend(
        prevState.history,
        todayStr,
        estimatedTotalGb,
        isExactDbSize,
        storageBuckets?.totalGb ?? null
    )

    if (!recommendedAction && overallStatus !== 'HEALTHY') {
        if (!vercelResult.isHealthy) {
            recommendedAction = 'Revisar de inmediato los despliegues y logs de Vercel Producción.'
        } else if (databaseMetrics?.restartedSinceLastCheck) {
            recommendedAction = 'Revisar los logs de PostgreSQL en Supabase Dashboard para confirmar la causa del reinicio (OOM o mantenimiento).'
        } else if (
            databaseMetrics &&
            (databaseMetrics.connectionUsagePct >= 75 ||
                databaseMetrics.longRunningQueries15s >= 2 ||
                databaseMetrics.lockWaits >= 3 ||
                databaseMetrics.idleInTx >= 5)
        ) {
            recommendedAction = 'Inspeccionar conexiones y consultas activas en Supabase (pg_stat_activity) y verificar los crons o APIs en ejecución.'
        } else if (databaseLatencyMs > 3000) {
            recommendedAction = 'Verificar el uso de CPU/RAM en Supabase Dashboard y revisar el registro de consultas lentas.'
        } else if (!isSyncFresh) {
            recommendedAction = 'Verificar la ejecución del cron /api/cron/sync-sales-today y la conectividad con Toast POS.'
        } else if (!publicSiteResult.isHealthy) {
            recommendedAction = 'Verificar el estado DNS/hosting del sitio público https://tacosgavilan.com.'
        } else {
            recommendedAction = 'Revisar el panel /admin/salud-sistema y los logs de Supabase para confirmar la estabilidad del servicio.'
        }
    }

    return {
        timestamp: new Date().toISOString(),
        overallStatus,
        storage: {
            estimatedTotalGb,
            maxDiskGb: SPEND_CAP_LIMIT_GB,
            usagePercent,
            headroomGb,
            meatRows,
            salesRows,
            schedulesRows,
            pmixRows,
            foodCostCacheRows,
            portionAlertsRows,
            dbSizeBytes,
            isExactDbSize
        },
        databaseLatencyMs,
        databaseMetrics,
        topTables,
        storageBuckets,
        storageTrend,
        toastSync: {
            activeStoresToday,
            expectedActiveStores,
            missingStoreNames,
            latestSyncTime,
            staleMinutes,
            isSyncFresh
        },
        vercelProduction: {
            status: vercelResult.status,
            latencyMs: vercelResult.latencyMs,
            isHealthy: vercelResult.isHealthy
        },
        publicWebsite: {
            url: publicSiteResult.url,
            status: publicSiteResult.status,
            latencyMs: publicSiteResult.latencyMs,
            isHealthy: publicSiteResult.isHealthy
        },
        integrationsHealth,
        alerts,
        recommendedAction
    }
}

/**
 * Consulta el estado previo guardado en integrations para cooldown, detección de reinicios, caché de Storage e historial.
 */
async function getLastSentinelState(): Promise<SentinelPersistedState> {
    try {
        const supabase = await getSupabaseAdminClient()
        const { data, error } = await supabase
            .from('integrations')
            .select('access_token, updated_at')
            .eq('service_name', 'system_health_sentinel')
            .maybeSingle()

        if (error || !data) {
            return {
                lastStatus: null,
                lastNotifiedAt: 0,
                lastPostmasterStartTime: null,
                lastStorageBuckets: null,
                history: []
            }
        }

        const payload = JSON.parse(data.access_token || '{}')
        return {
            lastStatus: payload.lastStatus || null,
            lastNotifiedAt: Number(payload.lastNotifiedAt) || 0,
            lastPostmasterStartTime: payload.lastPostmasterStartTime || payload.lastReport?.databaseMetrics?.postmasterStartTime || null,
            lastStorageBuckets: payload.lastStorageBuckets || payload.lastReport?.storageBuckets || null,
            history: Array.isArray(payload.history) ? payload.history : []
        }
    } catch {
        return {
            lastStatus: null,
            lastNotifiedAt: 0,
            lastPostmasterStartTime: null,
            lastStorageBuckets: null,
            history: []
        }
    }
}

/**
 * Actualiza el estado del centinela en la base de datos preservando lastNotifiedAt, caché de Storage e historial 35 días.
 */
async function saveSentinelState(
    report: HealthReport,
    notified: boolean,
    prevState: SentinelPersistedState
) {
    try {
        const supabase = await getSupabaseAdminClient()
        const laNow = getLANowParts()
        const { history } = computeStorageTrend(
            prevState.history,
            laNow.businessDate,
            report.storage.estimatedTotalGb,
            Boolean(report.storage.isExactDbSize),
            report.storageBuckets?.totalGb ?? null
        )

        const payload = {
            lastStatus: report.overallStatus,
            lastReport: report,
            lastNotifiedAt: notified ? Date.now() : prevState.lastNotifiedAt,
            lastPostmasterStartTime: report.databaseMetrics?.postmasterStartTime ?? prevState.lastPostmasterStartTime,
            lastStorageBuckets: report.storageBuckets ?? prevState.lastStorageBuckets,
            history
        }

        const { data: existing } = await supabase
            .from('integrations')
            .select('id')
            .eq('service_name', 'system_health_sentinel')
            .maybeSingle()

        if (existing?.id) {
            await supabase
                .from('integrations')
                .update({
                    access_token: JSON.stringify(payload),
                    updated_at: new Date().toISOString()
                })
                .eq('id', existing.id)
        } else {
            await supabase
                .from('integrations')
                .insert({
                    service_name: 'system_health_sentinel',
                    access_token: JSON.stringify(payload),
                    refresh_token: 'sentinel_state',
                    expires_at: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString()
                })
        }
    } catch (e: any) {
        console.error('[Sentinel] Error guardando estado:', e.message)
    }
}

/**
 * Construye el asunto y el HTML compatible con Gmail (100% tablas HTML, cero flex/grid) del reporte ejecutivo.
 */
export function buildHealthAlertEmail(
    report: HealthReport,
    isRecovery: boolean = false
): { subject: string; html: string } {
    const statusBadge = report.overallStatus === 'CRITICAL'
        ? '<span style="background:#ef4444;color:#fff;font-weight:bold;padding:4px 10px;border-radius:4px;font-size:12px;">EMERGENCIA CRÍTICA / CRITICAL EMERGENCY</span>'
        : report.overallStatus === 'WARNING'
            ? '<span style="background:#f59e0b;color:#000;font-weight:bold;padding:4px 10px;border-radius:4px;font-size:12px;">ADVERTENCIA PREVENTIVA / WARNING ALERT</span>'
            : isRecovery
                ? '<span style="background:#10b981;color:#fff;font-weight:bold;padding:4px 10px;border-radius:4px;font-size:12px;">SISTEMA RECUPERADO / ALL CLEAR</span>'
                : '<span style="background:#10b981;color:#fff;font-weight:bold;padding:4px 10px;border-radius:4px;font-size:12px;">SISTEMA ÓPTIMO / ALL SYSTEMS HEALTHY</span>'

    const subjectPrefix = report.overallStatus === 'CRITICAL'
        ? '🚨 [EMERGENCIA SISTEMA]'
        : report.overallStatus === 'WARNING'
            ? '⚠️ [ALERTA PREVENTIVA]'
            : isRecovery
                ? '✅ [SISTEMA RECUPERADO]'
                : '🛡️ [REPORTE DE SALUD]'

    const subject = `${subjectPrefix} Supabase & Vercel - Tacos Gavilan (${report.storage.estimatedTotalGb} GB / ${report.storage.maxDiskGb} GB)`

    const trendText = (() => {
        const tr = report.storageTrend
        if (!tr || tr.statusLabel === 'insufficient') {
            return 'Acumulando histórico diario para proyección automática (30 días).'
        }
        const parts: string[] = []
        if (tr.delta7dMb !== null) {
            const sign = tr.delta7dMb > 0 ? '+' : ''
            parts.push(`Últimos 7d: <strong>${sign}${tr.delta7dMb} MB</strong>`)
        }
        if (tr.delta30dMb !== null) {
            const sign = tr.delta30dMb > 0 ? '+' : ''
            parts.push(`30d: <strong>${sign}${tr.delta30dMb} MB</strong>`)
        }
        if (tr.estimatedMonthsToWarning !== null) {
            parts.push(`Proyección a ${WARNING_THRESHOLD_GB.toFixed(1)} GB: <strong>~${tr.estimatedMonthsToWarning} meses</strong>`)
        } else {
            parts.push('Proyección: <strong>Estable (sin crecimiento acelerado)</strong>')
        }
        return parts.join(' &nbsp;•&nbsp; ')
    })()

    const topTablesHtml = report.topTables && report.topTables.length > 0
        ? `
        <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top: 14px; border-collapse: collapse; font-size: 12px; background: #ffffff; border: 1px solid #cbd5e1; border-radius: 6px;">
            <tr style="background: #f1f5f9;">
                <th align="left" style="padding: 8px 10px; color: #475569; font-size: 11px; text-transform: uppercase; border-bottom: 1px solid #cbd5e1;">Tabla (Top 6 por Peso)</th>
                <th align="right" style="padding: 8px 10px; color: #475569; font-size: 11px; text-transform: uppercase; border-bottom: 1px solid #cbd5e1;">Peso Real</th>
                <th align="right" style="padding: 8px 10px; color: #475569; font-size: 11px; text-transform: uppercase; border-bottom: 1px solid #cbd5e1;">Filas</th>
                <th align="right" style="padding: 8px 10px; color: #475569; font-size: 11px; text-transform: uppercase; border-bottom: 1px solid #cbd5e1;">% BD</th>
            </tr>
            ${report.topTables.map((t, idx) => `
                <tr style="background: ${idx % 2 === 0 ? '#ffffff' : '#f8fafc'};">
                    <td align="left" style="padding: 7px 10px; color: #0f172a; font-family: monospace; border-bottom: 1px solid #e2e8f0;">${escapeHtml(t.tableName)}</td>
                    <td align="right" style="padding: 7px 10px; color: #0f172a; font-weight: 700; border-bottom: 1px solid #e2e8f0;">${t.totalMb} MB</td>
                    <td align="right" style="padding: 7px 10px; color: #475569; border-bottom: 1px solid #e2e8f0;">${t.approxRows.toLocaleString()}</td>
                    <td align="right" style="padding: 7px 10px; color: #475569; border-bottom: 1px solid #e2e8f0;">${t.pctOfDb}%</td>
                </tr>
            `).join('')}
        </table>`
        : ''

    const storageBucketsHtml = report.storageBuckets
        ? `
        <div class="card">
            <div class="card-title">🗂️ Supabase Storage • Archivos y Fotos (Cuota Pro 100 GB)</div>
            <div style="font-size: 13px; color: #475569; margin-bottom: 8px;">
                Ocupado: <strong>${report.storageBuckets.totalGb} GB</strong> de <strong>${report.storageBuckets.maxStorageGb} GB</strong> (${report.storageBuckets.usagePercent}%) &nbsp;•&nbsp; ${report.storageBuckets.totalFiles.toLocaleString()} archivos
            </div>
            <div class="progress-bar-bg">
                <div style="background: ${report.storageBuckets.usagePercent > 85 ? '#ef4444' : report.storageBuckets.usagePercent > 70 ? '#f59e0b' : '#0ea5e9'}; height: 100%; width: ${Math.min(report.storageBuckets.usagePercent, 100)}%;"></div>
            </div>
            <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top: 8px; border-collapse: collapse;">
                <tr>
                    <td align="left" style="font-size: 11.5px; color: #64748b; padding: 0;">
                        Espacio Disponible: <strong style="color: #0f172a;">${report.storageBuckets.headroomGb} GB</strong>
                    </td>
                    <td align="right" style="font-size: 11.5px; color: #64748b; padding: 0;">
                        Umbral Preventivo: <strong style="color: #b45309;">${STORAGE_WARNING_GB.toFixed(0)} GB</strong>
                    </td>
                </tr>
            </table>
            ${report.storageBuckets.buckets.length > 0 ? `
                <div style="font-size: 12px; color: #475569; margin-top: 10px; line-height: 1.6;">
                    ${report.storageBuckets.buckets.slice(0, 4).map((b) => `• <code>${escapeHtml(b.bucketId)}</code>: <strong>${b.sizeGb} GB</strong> (${b.files.toLocaleString()} archivos)`).join('<br>')}
                </div>
            ` : ''}
        </div>`
        : ''

    const integrationsHtml = report.integrationsHealth && report.integrationsHealth.length > 0
        ? `<br>• <strong>Integraciones:</strong> ${report.integrationsHealth.map((i) => `${escapeHtml(i.label)} (${i.staleHours !== null ? `hace ${i.staleHours}h` : 'sin registro'})`).join(' &nbsp;|&nbsp; ')}`
        : ''

    const toastDetail = `${report.toastSync.activeStoresToday} / ${report.toastSync.expectedActiveStores ?? 15} sucursales activas` +
        (report.toastSync.staleMinutes !== null && report.toastSync.staleMinutes !== undefined
            ? ` (actualizado hace ${report.toastSync.staleMinutes} min)`
            : '')

    const html = `
    <!DOCTYPE html>
    <html>
    <head>
        <meta charset="utf-8">
        <style>
            body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; line-height: 1.6; color: #1e293b; background-color: #f1f5f9; margin: 0; padding: 24px; }
            .container { max-width: 680px; margin: 0 auto; background: #ffffff; border-radius: 12px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); }
            .header { background: #0f172a; color: #ffffff; padding: 24px 32px; border-bottom: 3px solid ${report.overallStatus === 'CRITICAL' ? '#ef4444' : report.overallStatus === 'WARNING' ? '#f59e0b' : '#10b981'}; }
            .title { font-size: 20px; font-weight: 800; margin: 10px 0 4px 0; color: #ffffff; }
            .subtitle { font-size: 13px; color: #94a3b8; margin: 0; }
            .content { padding: 28px 32px; }
            .card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 18px; margin-bottom: 18px; }
            .card-title { font-size: 13.5px; font-weight: 700; color: #334155; margin-top: 0; margin-bottom: 12px; text-transform: uppercase; letter-spacing: 0.5px; }
            .metric-val { font-size: 19px; font-weight: 800; color: #0f172a; margin-top: 4px; }
            .metric-lbl { font-size: 11px; color: #64748b; text-transform: uppercase; font-weight: 700; }
            .alert-box { background: #fff1f2; border-left: 4px solid #ef4444; border-radius: 6px; padding: 14px; margin-bottom: 18px; font-size: 13.5px; color: #991b1b; }
            .warning-box { background: #fffbeb; border-left: 4px solid #f59e0b; border-radius: 6px; padding: 14px; margin-bottom: 18px; font-size: 13.5px; color: #92400e; }
            .recovery-box { background: #ecfdf5; border-left: 4px solid #10b981; border-radius: 6px; padding: 14px; margin-bottom: 18px; font-size: 13.5px; color: #065f46; }
            .action-box { background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 8px; padding: 16px; margin: 18px 0; font-size: 13.5px; color: #1e40af; }
            .progress-bar-bg { background: #e2e8f0; border-radius: 999px; height: 12px; width: 100%; overflow: hidden; margin-top: 8px; }
            .progress-bar-fill { background: ${report.storage.usagePercent > 80 ? '#ef4444' : report.storage.usagePercent > 65 ? '#f59e0b' : '#3b82f6'}; height: 100%; width: ${Math.min(report.storage.usagePercent, 100)}%; }
            .footer { background: #f8fafc; padding: 20px 32px; text-align: center; font-size: 11.5px; color: #64748b; border-top: 1px solid #e2e8f0; }
        </style>
    </head>
    <body>
        <div class="container">
            <div class="header">
                <div>${statusBadge}</div>
                <div class="title">Tacos Gavilan • Guardián de Infraestructura</div>
                <div class="subtitle">Monitoreo Automatizado de Supabase, Storage & Vercel en Tiempo Real</div>
            </div>

            <div class="content">
                ${report.alerts.length > 0 ? `
                    <div class="${report.overallStatus === 'CRITICAL' ? 'alert-box' : 'warning-box'}">
                        <strong>⚠️ Notificación del Sistema:</strong>
                        <ul style="margin: 8px 0 0 0; padding-left: 20px;">
                            ${report.alerts.map((a) => `<li>${escapeHtml(a)}</li>`).join('')}
                        </ul>
                    </div>
                ` : isRecovery ? `
                    <div class="recovery-box">
                        <strong>✅ Incidente Resuelto (All Clear):</strong> Los servidores de Tacos Gavilan regresaron a estado <strong>ÓPTIMO (HEALTHY)</strong> con 0 alertas activas.
                    </div>
                ` : ''}

                <!-- Base de Datos PostgreSQL y Spend Cap -->
                <div class="card">
                    <div class="card-title">🗄️ Supabase PostgreSQL • Base de Datos y Spend Cap (8 GB)</div>
                    <div style="font-size: 13px; color: #475569; margin-bottom: 8px;">
                        Capacidad Utilizada (${report.storage.isExactDbSize ? 'Tamaño real PostgreSQL' : 'Estimación'}): <strong>${report.storage.estimatedTotalGb} GB</strong> de <strong>${report.storage.maxDiskGb} GB</strong> (${report.storage.usagePercent}%)
                    </div>
                    <div class="progress-bar-bg">
                        <div class="progress-bar-fill"></div>
                    </div>
                    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top: 8px; border-collapse: collapse;">
                        <tr>
                            <td align="left" style="font-size: 11.5px; color: #64748b; padding: 0;">
                                Espacio Disponible: <strong style="color: #0f172a;">${report.storage.headroomGb} GB</strong>
                            </td>
                            <td align="right" style="font-size: 11.5px; color: #64748b; padding: 0;">
                                Umbral Preventivo: <strong style="color: #b45309;">${WARNING_THRESHOLD_GB.toFixed(1)} GB</strong>
                            </td>
                        </tr>
                    </table>
                    <div style="font-size: 11.5px; color: #475569; margin-top: 10px; padding: 8px 10px; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 6px;">
                        📈 ${trendText}
                    </div>
                    ${topTablesHtml}
                </div>

                <!-- Supabase Storage (Archivos y Fotos) -->
                ${storageBucketsHtml}

                <!-- Rendimiento, Motor PostgreSQL y Disponibilidad -->
                <div class="card">
                    <div class="card-title">⚡ Rendimiento, Motor PostgreSQL & Disponibilidad</div>
                    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse: separate; border-spacing: 8px;">
                        <tr>
                            <td width="33%" style="background: #ffffff; border: 1px solid #cbd5e1; border-radius: 6px; padding: 10px; text-align: center;">
                                <div class="metric-lbl">Latencia DB Ping</div>
                                <div class="metric-val" style="color: ${report.databaseLatencyMs > 2000 ? '#ef4444' : '#059669'};">
                                    ${report.databaseLatencyMs} ms
                                </div>
                            </td>
                            <td width="33%" style="background: #ffffff; border: 1px solid #cbd5e1; border-radius: 6px; padding: 10px; text-align: center;">
                                <div class="metric-lbl">Vercel Sistema</div>
                                <div class="metric-val" style="color: ${report.vercelProduction.isHealthy ? '#059669' : '#ef4444'};">
                                    ${report.vercelProduction.status === 200 ? '200 OK' : 'ERROR'}
                                </div>
                            </td>
                            <td width="33%" style="background: #ffffff; border: 1px solid #cbd5e1; border-radius: 6px; padding: 10px; text-align: center;">
                                <div class="metric-lbl">tacosgavilan.com</div>
                                <div class="metric-val" style="color: ${report.publicWebsite?.isHealthy ? '#059669' : '#ef4444'};">
                                    ${report.publicWebsite?.isHealthy ? `${report.publicWebsite.status} OK` : 'ERROR'}
                                </div>
                            </td>
                        </tr>
                    </table>
                    <div style="font-size: 12.5px; color: #475569; margin-top: 12px; line-height: 1.7;">
                        • <strong>Ventas Hoy (Toast POS):</strong> ${toastDetail}.<br>
                        • <strong>Latencia Web:</strong> Sistema ${report.vercelProduction.latencyMs} ms${report.publicWebsite ? ` | Web pública ${report.publicWebsite.latencyMs} ms` : ''}.${report.databaseMetrics ? `<br>
                        • <strong>Conexiones PostgreSQL:</strong> ${report.databaseMetrics.totalConnections} / ${report.databaseMetrics.maxConnections} (${report.databaseMetrics.connectionUsagePct}%) | Activas: ${report.databaseMetrics.activeQueries} | Lentas (&gt;15s): ${report.databaseMetrics.longRunningQueries15s} | Lock Waits: ${report.databaseMetrics.lockWaits}<br>
                        • <strong>Cache Hit Ratio (RAM):</strong> ${report.databaseMetrics.cacheHitRatioPct}% | <strong>Uptime continuo:</strong> ${report.databaseMetrics.uptimeHours} h | <strong>Deadlocks:</strong> ${report.databaseMetrics.deadlocks ?? 0}` : ''}${integrationsHtml}
                    </div>
                </div>

                <!-- Acción Recomendada -->
                ${report.recommendedAction ? `
                    <div class="action-box">
                        <strong style="display: block; font-size: 14px; margin-bottom: 4px;">🛠️ Acción Recomendada:</strong>
                        ${escapeHtml(report.recommendedAction)}
                    </div>
                ` : report.overallStatus === 'HEALTHY' ? `
                    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:14px;font-size:13px;color:#166534;">
                        ✅ <strong>Todo en orden:</strong> Los servidores cuentan con suficiente holgura de memoria, CPU, base de datos y almacenamiento. No se requiere comprar recursos adicionales ni ejecutar acciones en este momento.
                    </div>
                ` : ''}

                <!-- Botón CTA directo al panel en vivo -->
                <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top: 20px;">
                    <tr>
                        <td align="center">
                            <a href="${DASHBOARD_URL}" style="display: inline-block; background: #2563eb; color: #ffffff; text-decoration: none; font-weight: 700; font-size: 13.5px; padding: 11px 22px; border-radius: 8px;">
                                Abrir Panel de Salud en Vivo →
                            </a>
                        </td>
                    </tr>
                </table>
            </div>

            <div class="footer">
                Tacos Gavilan • Notificación Automática Generada el ${new Date(report.timestamp).toLocaleString('es-US', { timeZone: 'America/Los_Angeles', timeZoneName: 'short' })}<br>
                Emitido por <strong>Sistema de Monitoreo</strong>
            </div>
        </div>
    </body>
    </html>
    `

    return { subject, html }
}

/**
 * Genera y envía el correo ejecutivo compatible con Gmail a carlos@tacosgavilan.com.
 */
export async function sendHealthAlertEmail(
    report: HealthReport,
    _isTestOrReport: boolean = false,
    isRecovery: boolean = false
): Promise<boolean> {
    const { subject, html } = buildHealthAlertEmail(report, isRecovery)

    try {
        await sendSystemEmail({
            fromName: 'Sistema de Monitoreo',
            to: 'carlos@tacosgavilan.com',
            subject,
            html
        })
        console.log(`[Sentinel] Correo enviado exitosamente desde Sistema de Monitoreo con asunto: ${subject}`)
        return true
    } catch (e: any) {
        console.error('[Sentinel] Error enviando correo:', e.message)
        return false
    }
}

/**
 * Función principal del Centinela: ejecuta el chequeo, aplica reglas de notificación/recuperación y actualiza la BD.
 */
export async function checkAndNotifySystemHealth(
    forceEmail: boolean = false,
    options?: { forceRefreshStorage?: boolean }
): Promise<HealthReport> {
    const prevState = await getLastSentinelState()
    const report = await runSystemHealthCheck({
        prevState,
        forceRefreshStorage: options?.forceRefreshStorage
    })

    const now = Date.now()
    const hoursSinceLastEmail = (now - prevState.lastNotifiedAt) / (1000 * 60 * 60)
    const restarted = Boolean(report.databaseMetrics?.restartedSinceLastCheck)

    let shouldEmail = forceEmail
    let isRecovery = false

    if (!shouldEmail) {
        if (report.overallStatus === 'CRITICAL') {
            if (prevState.lastStatus !== 'CRITICAL' || restarted || hoursSinceLastEmail >= 6) {
                shouldEmail = true
            }
        } else if (report.overallStatus === 'WARNING') {
            if (prevState.lastStatus !== 'WARNING' || restarted || hoursSinceLastEmail >= 24) {
                shouldEmail = true
            }
        } else if (shouldSendRecoveryEmail(report.overallStatus, prevState.lastStatus, prevState.lastNotifiedAt)) {
            shouldEmail = true
            isRecovery = true
        }
    }

    if (shouldEmail) {
        const sent = await sendHealthAlertEmail(report, forceEmail, isRecovery)
        await saveSentinelState(report, sent, prevState)
    } else {
        await saveSentinelState(report, false, prevState)
    }

    return report
}
