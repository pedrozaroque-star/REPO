/**
 * @module lib/toast-api
 * @description Central integration module for Toast API v2 Orders bulk, payments, and authentication. Handles direct connections to Toast API, auth token caching/lifecycle, and parsing of order structures into database-friendly sales metrics.
 * 
 * @businessRules
 * - **Cálculo de Net Sales**: Debe coincidir exactamente con los estados financieros corporativos al centavo: `Sum(Item.Price) - Sum(Item.Discounts) - Sum(Item.Refunds) - Sum(UnlinkedRefunds) - Sum(CrossDateRefunds)`. Los totales a nivel de cabecera (header) no son confiables; la fuente de verdad siempre son los items individuales (`selections`).
 * - **Reembolsos de Fechas Cruzadas (Cross-Date Refunds)**: Órdenes creadas en fechas pasadas (ej. Party Trays cobrados con antelación) cuyos reembolsos se ejecuten en la fecha de negocio actual son identificadas mediante `/orders/v2/payments?refundBusinessDate=YYYYMMDD` y deducidas de las ventas netas del día en que se procesó el reembolso, garantizando paridad exacta con Toast Group Sales Overview.
 * - **Mapeo de Tiendas (Stores)**: Está hardcodeado en el objeto `STORES` o manejado dinámicamente debido a que el endpoint de descubrimiento `/restaurants` está deshabilitado o retorna error 405.
 * - **Canales de Delivery de Terceros (3rd-party Delivery)**: Uber Eats, DoorDash y Grubhub deben mapearse dinámicamente usando `getDiningOptionsMap` porque los GUIDs de las opciones de servicio (dining options) cambian por instancia de cada tienda. NUNCA hardcodear estos GUIDs de comedor.
 * - **Límites del Día Laboral (Business Date boundaries)**: El día laboral comienza a las 6:00 AM y termina a las 5:59 AM del día siguiente (Turno PM inicia a las 5:00 PM). Se utiliza la zona horaria de Los Ángeles para una asignación precisa del día de negocio (6 AM Rule).
 * 
 * @dataFlow
 * - Toast API `/orders/v2/ordersBulk` + `/orders/v2/payments?refundBusinessDate` -> `fetchToastData()` -> parsing selections, discounts, refunds, and payments -> outputs raw metrics and daily aggregates.
 * - Utiliza la tabla `integrations` en Supabase para el almacenamiento del token OAuth de Toast API.
 * 
 * @notes
 * - Implementa caché en Supabase (`sales_daily_cache` y `punches`) para evitar llamadas API costosas y repetitivas.
 * - En caso de requerir reparación de datos corruptos o antiguos, se debe borrar explícitamente la entrada del día en la caché (`.delete().eq('business_date', date)`) antes de invocar el fetch.
 * - [Paquete 2C] `logDebug` escribe vía `console.error` en lugar de `fs.appendFileSync('server-debug.log')` para evitar que `@vercel/nft` empaquete `server-debug.log` (1.46 MB) en 46 Serverless Functions (~67.2 MB por deploy) y evitar fallos `EROFS` en Vercel.
 * - [2026-11-23] FIX CRÍTICO: Bloqueado cacheo de fechas futuras (`r.date >= todayStr`) que pre-insertaban filas `$0` en `sales_daily_cache`, y propagado `hasError?: boolean` en `MetricRow` para que `sales-live`, `sync-sales` y `sync-sales-today` jamás sobrescriban ventas válidas con `$0` ante un fallo transitorio de Toast API.
 * - [2026-11-26] Blindaje Supabase `ci_small` (Critical #4): propagación explícita de errores de DB (`SalesCacheReadError`) en `sales_daily_cache` (prohibido silenciar `522/524/57014` en tormentas de Toast/Upserts), tope `MAX_PAGES = 30`, proyección explícita de columnas (soporte `excludeHourly`), `AbortSignal.timeout(25_000)` en todos los `fetch()` externos a Toast y tope de reintentos `429` (`<= 4`).
 * - [2026-12-01] FIX CRÍTICO ROTACIÓN JWT 24H TOAST (`Slauson #55/#59/#60`): `getAuthToken` ahora calcula la expiración real desde el claim `exp` del JWT y `data.token.expiresIn` vía `resolveToastTokenCacheUntilMs` (jamás sobre-cachea un token próximo a vencer en la rotación de 24h), deduplica logins concurrentes (single-flight), expone `invalidateAuthToken(failedToken?)` + `getAuthToken(forceRefresh)` y `getToastRestaurants` reintenta 1 vez automáticamente tras `401 Unauthorized`.
 * - [2026-12-28] Blindaje anti-cero en `sales_daily_cache`: lanza error explícito si `/orders/v2/ordersBulk` devuelve un cuerpo no-array (evitando `$0/0` silenciosos con HTTP 200) y aplica `shouldAllowSalesCacheUpsert` con lectura fail-closed de ventas existentes en el write-back interno `toCache`.
 * - [2026-12-29] FIX `ebt_amount`: añadidos `checks.payments.paymentStatus`, `checks.payments.refund` y `checks.payments.voidInfo` en `fields`; ahora excluye pagos EBT anulados/denegados (`VOIDED`/`DENIED`/`FAILED`/`CANCELED`/`voidInfo`) y descuenta reembolsos (`refund.refundAmount` / `refundAmount`) en centavos exactos para cuadrar con Toast Sales Summary (ej. LA Central `2026-12-29`: orden `#477` EBT `$7.96` `VOIDED`, `$188.07` -> `$180.11`).
 */
import { getSupabaseClient } from '@/lib/supabase'
import { shouldAllowSalesCacheUpsert } from '@/lib/inventory/food-cost-sales-resolver'

// DEBUG LOGGING HELPER
const logDebug = (msg: string, data?: unknown) => {
    try {
        const timestamp = new Date().toISOString()
        if (data !== undefined) {
            console.error(`[toast-api ${timestamp}] ${msg}`, data)
        } else {
            console.error(`[toast-api ${timestamp}] ${msg}`)
        }
    } catch {
        // Limit console noise
    }
}

// --- CONFIGURATION ---
const TOAST_API_HOST = process.env.TOAST_API_HOST || 'https://ws-api.toasttab.com'
const TOAST_CLIENT_ID = process.env.TOAST_CLIENT_ID || ''
const TOAST_CLIENT_SECRET = process.env.TOAST_CLIENT_SECRET || ''
const TOAST_FETCH_TIMEOUT_MS = 25_000
const TOAST_MAX_429_RETRIES = 4
const SALES_CACHE_MAX_PAGES = 30
const SALES_CACHE_BASE_COLUMNS =
    'store_id, store_name, business_date, net_sales, gross_sales, discounts, tips, taxes, service_charges, order_count, guest_count, labor_hours, labor_cost, uber_sales, doordash_sales, grubhub_sales, ebt_count, ebt_amount'
const SALES_CACHE_HOURLY_COLUMNS = `${SALES_CACHE_BASE_COLUMNS}, hourly_data, hourly_tickets, hourly_labor`

/**
 * Error explícito cuando falla la lectura de caché en Supabase (`sales_daily_cache`).
 * Se propaga hacia el llamador para evitar tormentas de fallback en vivo contra Toast API + upserts masivos
 * cuando PostgreSQL/PostgREST reporta `522`, `524`, `57014 statement_timeout` o errores de conexión.
 */
export class SalesCacheReadError extends Error {
    public readonly causeError?: unknown
    constructor(message: string, causeError?: unknown) {
        super(message)
        this.name = 'SalesCacheReadError'
        this.causeError = causeError
    }
}

function formatSupabaseCacheError(err: unknown): string {
    if (!err) return 'Unknown database cache error'
    if (err instanceof Error) return err.message || err.name
    if (typeof err === 'object') {
        const obj = err as Record<string, unknown>
        const parts = [obj.code, obj.status, obj.message, obj.details, obj.hint]
            .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
            .map((v) => String(v))
        if (parts.length > 0) return parts.join(' | ')
        try {
            return JSON.stringify(obj)
        } catch {
            return String(err)
        }
    }
    return String(err)
}

export interface ToastMetricsOptions {
    storeIds: string | 'all'
    startDate: string
    endDate: string
    groupBy: 'day' | 'week' | 'month' | 'year'
    skipCache?: boolean
    fastMode?: boolean
    readOnly?: boolean
    allowDirtyCache?: boolean // NEW: Allows reading "Today's" data from DB to speed up initial UI load
    excludeHourly?: boolean // Skips hourly_data/hourly_tickets/hourly_labor JSONB columns when only daily aggregates are needed
}

export interface MetricRow {
    storeId: string
    storeName: string
    periodStart: string
    periodEnd: string
    netSales: number
    grossSales: number
    discounts: number
    tips: number
    taxes: number
    serviceCharges: number
    orderCount: number
    guestCount: number
    totalHours: number
    laborCost: number // Regular + Overtime
    laborPercentage: number
    splh: number // Sales Per Labor Hour
    uberSales?: number
    doordashSales?: number
    grubhubSales?: number
    ebtCount?: number
    ebtAmount?: number
    hourlySales?: Record<number, number>
    hourlyTickets?: Record<number, number>
    hourlyLabor?: Record<number, number>
    hasError?: boolean
    laborHasError?: boolean
}

// Map store generic ID to Toast restaurantGuid - DEPRECATED
// We now use dynamic DB lookup
// Map store Toast GUID to Clean Name (The Source of Truth)
const TOAST_GUID_MAP: Record<string, string> = {
    "acf15327-54c8-4da4-8d0d-3ac0544dc422": "Rialto",
    "e0345b1f-d6d6-40b2-bd06-5f9f4fd944e8": "Azusa",
    "42ed15a6-106b-466a-9076-1e8f72451f6b": "Norwalk",
    "b7f63b01-f089-4ad7-a346-afdb1803dc1a": "Downey",
    "475bc112-187d-4b9c-884d-1f6a041698ce": "LA Broadway",
    "a83901db-2431-4283-834e-9502a2ba4b3b": "Bell",
    "5fbb58f5-283c-4ea4-9415-04100ee6978b": "Hollywood",
    "47256ade-2cd4-4073-9632-84567ad9e2c8": "Huntington Park",
    "8685e942-3f07-403a-afb6-faec697cd2cb": "LA Central",
    "3a803939-eb13-4def-a1a4-462df8e90623": "La Puente",
    "80a1ec95-bc73-402e-8884-e5abbe9343e6": "Lynwood",
    "3c2d8251-c43c-43b8-8306-387e0a4ed7c2": "Santa Ana",
    "9625621e-1b5e-48d7-87ae-7094fab5a4fd": "Slauson",
    "95866cfc-eeb8-4af9-9586-f78931e1ea04": "South Gate",
    "5f4a006e-9a6e-4bcf-b5bd-7f5e9d801a02": "West Covina"
}

// Token Cache
let cachedToken: string | null = null
let tokenCacheUntilMs: number = 0
let authTokenInflight: Promise<string | null> | null = null

/**
 * Calcula hasta qué instante (ms epoch) es seguro reutilizar un JWT de Toast POS en caché RAM.
 * Toast reutiliza el mismo JWT de 24h entre logins hasta que rota; si un contenedor serverless lo obtiene
 * minutos antes de la rotación, asumir 1h fija causaba 401 Unauthorized durante 3–55 min en todas las tiendas.
 */
export function resolveToastTokenCacheUntilMs(
    accessToken: string,
    expiresInSeconds?: unknown,
    nowMs: number = Date.now()
): number {
    const candidates: number[] = []

    // 1. Leer claim `exp` real del JWT (fuente más autoritativa)
    if (typeof accessToken === 'string' && accessToken.includes('.')) {
        try {
            const parts = accessToken.split('.')
            if (parts.length >= 2 && parts[1]) {
                const payloadRaw = Buffer.from(parts[1], 'base64url').toString('utf8')
                const payload = JSON.parse(payloadRaw)
                const expSec = Number(payload?.exp)
                if (Number.isFinite(expSec) && expSec > 0) {
                    candidates.push(expSec * 1000)
                }
            }
        } catch {
            // Si no es un JWT estándar o viene malformado, caer a expiresIn / fallback
        }
    }

    // 2. Leer `expiresIn` (segundos) devuelto por /authentication/v1/authentication/login
    const expInNum = Number(expiresInSeconds)
    if (Number.isFinite(expInNum) && expInNum > 0) {
        candidates.push(nowMs + expInNum * 1000)
    }

    const realExpiryMs = candidates.length > 0 ? Math.min(...candidates) : nowMs + 3600 * 1000
    const remainingMs = realExpiryMs - nowMs
    if (remainingMs <= 0) {
        return 0
    }

    // Si quedan > 6 min: renovar 5 min antes del vencimiento real o tras 55 min en RAM (lo que ocurra primero).
    if (remainingMs > 360_000) {
        return Math.min(realExpiryMs - 300_000, nowMs + 55 * 60 * 1000)
    }

    // En los últimos 6 min previos a la rotación 24h de Toast: conservar caché con margen seguro de 15s (o 1/3 del remanente)
    // para evitar tormentas de /login y renovar ANTES del vencimiento real.
    if (remainingMs > 15_000) {
        const bufferMs = Math.min(15_000, Math.floor(remainingMs / 3))
        return realExpiryMs - bufferMs
    }

    return Math.max(0, realExpiryMs - 2_000)
}

/**
 * Invalida el token Toast en memoria cuando una API responde HTTP 401/403.
 * Si se pasa `failedToken`, solo limpia si coincide con el token actualmente cacheado
 * (evita borrar un token fresco recién obtenido por otra petición concurrente).
 */
export function invalidateAuthToken(failedToken?: string | null): void {
    if (!failedToken || cachedToken === failedToken) {
        cachedToken = null
        tokenCacheUntilMs = 0
    }
}

// --- AUTHENTICATION ---
export async function getAuthToken(forceRefresh = false): Promise<string | null> {
    if (forceRefresh) {
        cachedToken = null
        tokenCacheUntilMs = 0
    }

    // Return cached token if still safely before real JWT expiry
    if (!forceRefresh && cachedToken && Date.now() < tokenCacheUntilMs) {
        return cachedToken
    }

    // Single-flight: evitar tormenta de logins simultáneos en el mismo contenedor serverless
    if (authTokenInflight) {
        return authTokenInflight
    }

    let loginPromise: Promise<string | null> | null = null
    loginPromise = (async () => {
        try {
            const res = await fetch(`${TOAST_API_HOST}/authentication/v1/authentication/login`, {
                method: 'POST',
                signal: AbortSignal.timeout(TOAST_FETCH_TIMEOUT_MS),
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    clientId: TOAST_CLIENT_ID,
                    clientSecret: TOAST_CLIENT_SECRET,
                    userAccessType: 'TOAST_MACHINE_CLIENT'
                })
            })

            if (!res.ok) {
                const err = await res.text()
                throw new Error(`Auth Failed: ${res.status} ${err}`)
            }

            const data = await res.json()
            const nextToken: string | null = data?.token?.accessToken || null
            if (!nextToken) {
                throw new Error('Auth Failed: Missing token.accessToken')
            }
            cachedToken = nextToken
            tokenCacheUntilMs = resolveToastTokenCacheUntilMs(nextToken, data?.token?.expiresIn)
            return cachedToken
        } finally {
            if (authTokenInflight === loginPromise) {
                authTokenInflight = null
            }
        }
    })()

    authTokenInflight = loginPromise
    return loginPromise
}


// --- HELPER: GET RESTAURANTS (Dynamic Scalability) ---
export async function getToastRestaurants(token: string) {
    let activeToken = token
    let res = await fetch(`${TOAST_API_HOST}/partners/v1/restaurants`, {
        signal: AbortSignal.timeout(TOAST_FETCH_TIMEOUT_MS),
        headers: {
            'Authorization': `Bearer ${activeToken}`
        }
    })

    if (res.status === 401) {
        console.warn('⚠️ [getToastRestaurants] 401 Unauthorized — invalidando caché Toast y reintentando 1 vez...')
        invalidateAuthToken(activeToken)
        try {
            const refreshed = await getAuthToken(true)
            if (refreshed) {
                activeToken = refreshed
                res = await fetch(`${TOAST_API_HOST}/partners/v1/restaurants`, {
                    signal: AbortSignal.timeout(TOAST_FETCH_TIMEOUT_MS),
                    headers: {
                        'Authorization': `Bearer ${activeToken}`
                    }
                })
            }
        } catch (refreshErr) {
            console.error('❌ [getToastRestaurants] Error renovando token Toast tras 401:', refreshErr)
        }
    }

    if (!res.ok) {
        console.error(`❌ getRestaurants failed: ${res.status} ${res.statusText}`)
        // If Unauthorized/Forbidden, clear cache so we retry login next time
        if (res.status === 401 || res.status === 403) {
            console.warn('⚠️ Token invalid/expired. Clearing cache.')
            invalidateAuthToken(activeToken)
        }
        return []
    }

    const data = await res.json()
    let toastList: any[] = []
    if (Array.isArray(data)) toastList = data
    else if (data && Array.isArray(data.restaurants)) toastList = data.restaurants
    else return []

    // 🚀 DYNAMIC LINKING: Fetch DB stores to match by GUID or Fuzzy Name
    try {
        const supabase = await getSupabaseClient()
        // Try to fetch toast_guid if it exists, otherwise just fetch essentials
        // We use a lenient selection that won't fail if column missing (in theory, or we handle error)
        // If 'toast_guid' missing, it just returns null for that field or ignores it? Postgres strictness...
        // We can't know for sure if column exists without checking scheme. 
        // Strategy: Fetch all, and do name matching primarily as fallback.

        let dbStores: any[] = []

        // Safe fetch - just generic columns first
        const { data: storesData } = await supabase.from('stores').select('id, name, external_id') // Add toast_guid manually via raw query if needed?
        // Actually, let's try to fetch toast_guid. If it fails, we fall back to name matching.
        // But doing a select that fails might abort. 
        // We will assume 'id' matching via name.

        // Let's try raw query for toast_guid if possible? No.
        // We will stick to Name Matching for now as the 100% safe scalable method without migration.
        // IF the user runs the migration script later, we can enable GUID matching.

        if (storesData) dbStores = storesData

        return toastList.map((r: any) => {
            const toastId = r.restaurantGuid || r.guid || r.id
            const toastName = (r.restaurantName || r.name || '').trim()

            // 0 A. Try Master GUID Map (Instant Success)
            if (TOAST_GUID_MAP[toastId]) {
                const clean = TOAST_GUID_MAP[toastId]
                // Find matching DB Store just to get the dbId
                const dbMatch = dbStores.find(s => s.name === clean)
                return {
                    id: toastId,
                    name: clean, // FORCE CLEAN NAME
                    dbId: dbMatch?.id
                }
            }

            // 0 B. Try Match by Database external_id (Toast GUID)
            const dbGuidMatch = dbStores.find(s => s.external_id === toastId)
            if (dbGuidMatch) {
                return {
                    id: toastId,
                    name: dbGuidMatch.name, // Use pretty DB name
                    dbId: dbGuidMatch.id
                }
            }

            // 1. Try Match by Name (Fuzzy: "Tacos Gavilan Azusa" vs "Azusa")
            const match = dbStores.find(s => {
                const dbName = s.name.toLowerCase().replace('tacos gavilan', '').trim()
                const tName = toastName.toLowerCase().replace('tacos gavilan', '').trim()
                return dbName.includes(tName) || tName.includes(dbName)
            })

            // 2. Return Unified Object
            if (match) {
                // Return the Toast ID but mostly use DB name for display if needed
                return {
                    id: toastId, // We MUST use Toast ID for API calls
                    name: match.name, // Use pretty DB name
                    dbId: match.id
                }
            }

            // No match? Return as is (New Store)
            return {
                id: toastId,
                name: toastName // Use Toast name
            }
        })

    } catch (e) {
        console.warn('Error fetching DB stores for matching, falling back to raw Toast list', e)
        return toastList.map((r: any) => ({
            id: r.restaurantGuid || r.guid || r.id,
            name: r.restaurantName || r.name
        }))
    }
}

// --- HELPER: GET DINING OPTIONS MAP ---
export async function getDiningOptionsMap(token: string, storeId: string): Promise<Record<string, string>> {
    try {
        const url = new URL(`${TOAST_API_HOST}/config/v2/diningOptions`)
        const res = await fetch(url.toString(), {
            signal: AbortSignal.timeout(TOAST_FETCH_TIMEOUT_MS),
            headers: {
                'Authorization': `Bearer ${token}`,
                'Toast-Restaurant-External-ID': storeId
            }
        })
        if (!res.ok) return {}
        const data = await res.json()
        const map: Record<string, string> = {}
        if (Array.isArray(data)) {
            data.forEach((opt: any) => {
                if (opt.guid && opt.name) map[opt.guid] = opt.name
            })
        }
        return map
    } catch (e) {
        return {}
    }
}

// --- HELPER: GET ALTERNATE PAYMENT TYPES MAP ---
async function getAlternatePaymentTypesMap(token: string, storeId: string): Promise<Record<string, string>> {
    try {
        const url = new URL(`${TOAST_API_HOST}/config/v2/alternatePaymentTypes`)
        const res = await fetch(url.toString(), {
            signal: AbortSignal.timeout(TOAST_FETCH_TIMEOUT_MS),
            headers: {
                'Authorization': `Bearer ${token}`,
                'Toast-Restaurant-External-ID': storeId
            }
        })
        if (!res.ok) return {}
        const data = await res.json()
        const map: Record<string, string> = {}
        if (Array.isArray(data)) {
            data.forEach((opt: any) => {
                if (opt.guid && opt.name) map[opt.guid] = opt.name
            })
        }
        return map
    } catch (e) {
        return {}
    }
}

// --- HELPER: GET CROSS-DATE REFUNDS ---
// Toast's /orders/v2/ordersBulk?businessDate=YYYYMMDD only returns orders created on that business date.
// If an order from a prior business date (e.g. party tray paid 10 days ago) is refunded on formattedDate,
// Toast Financial Reports attribute the refund to the business date when it was physically refunded.
// /orders/v2/payments?refundBusinessDate=YYYYMMDD identifies all payments refunded on formattedDate.
async function getCrossDateRefunds(
    token: string,
    storeId: string,
    formattedDate: string,
    diningOptionMap: Record<string, string> = {}
): Promise<{
    crossDateNetRefund: number
    crossDateTaxRefund: number
    crossDateTipRefund: number
    crossDateUberRefund: number
    crossDateDoorDashRefund: number
    crossDateGrubhubRefund: number
    hourlyRefunds: Record<number, number>
}> {
    try {
        const url = new URL(`${TOAST_API_HOST}/orders/v2/payments`)
        url.searchParams.append('refundBusinessDate', formattedDate)

        const res = await fetch(url.toString(), {
            signal: AbortSignal.timeout(TOAST_FETCH_TIMEOUT_MS),
            headers: {
                'Authorization': `Bearer ${token}`,
                'Toast-Restaurant-External-ID': storeId
            }
        })

        if (!res.ok) {
            return {
                crossDateNetRefund: 0,
                crossDateTaxRefund: 0,
                crossDateTipRefund: 0,
                crossDateUberRefund: 0,
                crossDateDoorDashRefund: 0,
                crossDateGrubhubRefund: 0,
                hourlyRefunds: {}
            }
        }

        const paymentGuids = await res.json()
        if (!Array.isArray(paymentGuids) || paymentGuids.length === 0) {
            return {
                crossDateNetRefund: 0,
                crossDateTaxRefund: 0,
                crossDateTipRefund: 0,
                crossDateUberRefund: 0,
                crossDateDoorDashRefund: 0,
                crossDateGrubhubRefund: 0,
                hourlyRefunds: {}
            }
        }

        let totalNetRefund = 0
        let totalTaxRefund = 0
        let totalTipRefund = 0
        let uberRefund = 0
        let doorDashRefund = 0
        let grubhubRefund = 0
        const hourlyRefunds: Record<number, number> = {}

        for (const pGuid of paymentGuids) {
            if (!pGuid) continue
            try {
                const pRes = await fetch(`${TOAST_API_HOST}/orders/v2/payments/${pGuid}`, {
                    signal: AbortSignal.timeout(TOAST_FETCH_TIMEOUT_MS),
                    headers: {
                        'Authorization': `Bearer ${token}`,
                        'Toast-Restaurant-External-ID': storeId
                    }
                })
                if (!pRes.ok) continue
                const pay = await pRes.json()

                const paidBizDate = String(pay.paidBusinessDate || '')
                // Only process cross-date refunds (orders created on a DIFFERENT business date)
                // Same-day refunds are already captured within ordersBulk selections
                if (paidBizDate && paidBizDate !== formattedDate) {
                    let refundNet = 0
                    let refundTax = 0
                    const refundTip = Number(pay.refund?.tipRefundAmount || 0)
                    let orderDiningGuid = ''
                    let orderSource = ''
                    let orderDeliveryService = ''

                    if (pay.orderGuid) {
                        try {
                            const oRes = await fetch(`${TOAST_API_HOST}/orders/v2/orders/${pay.orderGuid}`, {
                                signal: AbortSignal.timeout(TOAST_FETCH_TIMEOUT_MS),
                                headers: {
                                    'Authorization': `Bearer ${token}`,
                                    'Toast-Restaurant-External-ID': storeId
                                }
                            })
                            if (oRes.ok) {
                                const order = await oRes.json()
                                orderDiningGuid = order.diningOption?.guid || ''
                                orderSource = typeof order.source === 'string' ? order.source : (order.source?.name || '')
                                orderDeliveryService = order.deliveryService?.name || ''

                                order.checks?.forEach((chk: any) => {
                                    chk.selections?.forEach((sel: any) => {
                                        if (sel.refundDetails?.refundAmount) {
                                            refundNet += Number(sel.refundDetails.refundAmount || 0)
                                            refundTax += Number(sel.refundDetails.taxRefundAmount || 0)
                                        }
                                    })
                                })
                            }
                        } catch (err) {
                            // ignore order detail fetch error and fall back below
                        }
                    }

                    // Ensure refundNet does not exceed physical payment refund amount minus tip
                    if (pay.refund?.refundAmount) {
                        const maxAllowed = Math.max(0, Number(pay.refund.refundAmount) - refundTip)
                        if (refundNet === 0 || refundNet > maxAllowed) {
                            refundNet = maxAllowed
                        }
                    }

                    totalNetRefund += refundNet
                    totalTaxRefund += refundTax
                    totalTipRefund += refundTip

                    // Attribute channel if 3rd party
                    const dName = diningOptionMap[orderDiningGuid] || ''
                    const fullString = `${orderDeliveryService} ${dName} ${orderSource}`.toLowerCase()
                    if (fullString.includes('uber') || fullString.includes('eats') || fullString.includes('postmates')) {
                        uberRefund += refundNet
                    } else if (fullString.includes('doordash') || fullString.includes('dash')) {
                        doorDashRefund += refundNet
                    } else if (fullString.includes('grubhub') || fullString.includes('grub')) {
                        grubhubRefund += refundNet
                    }

                    // Attribute hour of the refund in Los Angeles time
                    if (pay.refund?.refundDate) {
                        try {
                            const laHour = parseInt(new Date(pay.refund.refundDate).toLocaleTimeString('en-US', {
                                hour: 'numeric',
                                hour12: false,
                                timeZone: 'America/Los_Angeles'
                            }))
                            const h = laHour === 24 ? 0 : laHour
                            if (h >= 0 && h < 24) {
                                hourlyRefunds[h] = (hourlyRefunds[h] || 0) + refundNet
                            }
                        } catch (err) {
                            // ignore date parse error
                        }
                    }
                }
            } catch (err) {
                // ignore single payment error
            }
        }

        return {
            crossDateNetRefund: totalNetRefund,
            crossDateTaxRefund: totalTaxRefund,
            crossDateTipRefund: totalTipRefund,
            crossDateUberRefund: uberRefund,
            crossDateDoorDashRefund: doorDashRefund,
            crossDateGrubhubRefund: grubhubRefund,
            hourlyRefunds
        }
    } catch (e: any) {
        return {
            crossDateNetRefund: 0,
            crossDateTaxRefund: 0,
            crossDateTipRefund: 0,
            crossDateUberRefund: 0,
            crossDateDoorDashRefund: 0,
            crossDateGrubhubRefund: 0,
            hourlyRefunds: {}
        }
    }
}

// --- HELPER: GET SALES (ATTEMPT) ---
// Since we might not have Reporting API, we'll try to get Orders Summary or Fallback
async function getSalesForStore(token: string, storeId: string, startDate: string, endDate: string, fastMode: boolean = false) {
    try {
        // Fetch Metadata Map first
        const diningOptionMap = fastMode ? {} : await getDiningOptionsMap(token, storeId)
        const alternatePaymentMap = fastMode ? {} : await getAlternatePaymentTypesMap(token, storeId)


        let net = 0
        let gross = 0
        let totalDiscounts = 0
        let totalTips = 0
        let totalTaxes = 0
        let totalSvcCharges = 0
        let count = 0
        let guests = 0

        // Channel Breakdowns
        let uber = 0
        let doordash = 0
        let grubhub = 0
        let ebtC = 0
        let ebtA = 0
        let dtCount = 0
        let dtDurationSec = 0

        let page = 1
        const pageSize = 100
        let hasMore = true
        let rateLimitRetries = 0
        // Robust date formatting: YYYY-MM-DD -> YYYYMMDD
        const formattedDate = startDate.split('-').join('')

        const hourlySales: Record<number, number> = {}
        const hourlyTickets: Record<number, number> = {}
        for (let i = 0; i < 24; i++) {
            hourlySales[i] = 0
            hourlyTickets[i] = 0
        }

        while (hasMore) {
            const url = new URL(`${TOAST_API_HOST}/orders/v2/ordersBulk`)
            url.searchParams.append('businessDate', formattedDate)
            url.searchParams.append('pageSize', String(pageSize))
            url.searchParams.append('page', String(page))

            let fields = ''
            if (fastMode) {
                // FAST MODE: Only Check Totals. NO SELECTIONS (Items).
                // Net ~= Check Amount - Tax - Tip
                fields = [
                    'openedDate',
                    'voided',
                    'numberOfGuests',
                    'closedDate',
                    'duration',
                    'checks.voided',
                    'checks.amount', // Total with Tax/Tip
                    'checks.taxAmount',
                    'checks.payments.tipAmount',
                    'checks.payments.amount',
                    // We might need discounts to get Gross roughly
                    'checks.appliedDiscounts'
                ].join(',')
            } else {
                // FULL PRECISION MODE
                fields = [
                    'diningOption',
                    'voided',
                    'openedDate',
                    'closedDate',       // DT SOS: needed for duration fallback calc
                    'duration',         // DT SOS: primary duration source
                    'displayNumber',    // DT Leaderboard: order display number for lookup
                    'numberOfGuests',
                    'checks.voided',
                    'checks.amount',
                    'checks.taxAmount',
                    'checks.appliedDiscounts',
                    'checks.appliedServiceCharges',
                    'checks.payments.tipAmount',
                    'checks.payments.amount',
                    'checks.payments.displayName',
                    'checks.payments.paymentInstrument',
                    'checks.payments.type',
                    'checks.payments.otherPayment',
                    'checks.payments.refundStatus',
                    'checks.payments.refundAmount',
                    'checks.payments.refund',
                    'checks.payments.paymentStatus',
                    'checks.payments.voidInfo',
                    'checks.selections.price',
                    'checks.selections.preDiscountPrice',
                    'checks.selections.quantity',
                    'checks.selections.tax',
                    'checks.selections.taxInclusion',
                    'checks.selections.displayName',
                    'checks.selections.voided',
                    'checks.selections.deferred',
                    'checks.selections.refundDetails',
                    'checks.selections.toastGiftCard',
                    'checks.serviceCharges',
                    'serviceCharges',
                    'source',
                    'deliveryService'
                ].join(',')
            }
            url.searchParams.append('fields', fields)

            const controller = new AbortController()
            const timeoutId = setTimeout(() => controller.abort(), 60000) // 60s timeout

            console.log(`[FastMode] Fetching for ${storeId} (Fast=${fastMode})`)

            let res: Response
            try {
                res = await fetch(url.toString(), {
                    signal: controller.signal,
                    headers: {
                        'Authorization': `Bearer ${token}`,
                        'Toast-Restaurant-External-ID': storeId
                    }
                })
            } finally {
                clearTimeout(timeoutId)
            }

            if (!res.ok) {
                const errTxt = await res.text().catch(() => 'No Body')
                console.error(`[FastMode] ERROR ${res.status}: ${errTxt}`)
                if (res.status === 429) {
                    rateLimitRetries += 1
                    if (rateLimitRetries > TOAST_MAX_429_RETRIES) {
                        throw new Error(`Toast API Rate Limited (429) after ${TOAST_MAX_429_RETRIES} retries on page ${page}`)
                    }
                    console.warn(`[Toast API] Rate limited on page ${page} (retry ${rateLimitRetries}/${TOAST_MAX_429_RETRIES}), waiting 5s...`)
                    await new Promise(r => setTimeout(r, 5000))
                    continue // retry the same page
                }
                throw new Error(`Toast API Error: ${res.status} ${errTxt}`)
            }
            rateLimitRetries = 0

            const data = await res.json()
            if (!Array.isArray(data)) {
                throw new Error(`Toast API ordersBulk returned non-array payload (${storeId}, ${formattedDate}, page ${page})`)
            }
            const orders = data

            orders.forEach((order: any) => {
                if (order.voided) return
                count++
                guests += (order.numberOfGuests || 1)
                let orderNetCalc = 0

                let hour = -1
                if (order.openedDate) {
                    try {
                        // Force conversion to LA Time (PST/PDT)
                        // This handles UTC -> Local conversion strictly
                        const laTime = new Date(order.openedDate).toLocaleTimeString('en-US', {
                            hour: 'numeric',
                            hour12: false,
                            timeZone: 'America/Los_Angeles'
                        })
                        hour = parseInt(laTime)
                        // Handle "24" edge case if any, though hour12:false usually gives 0-23
                        if (hour === 24) hour = 0

                        // Increment Ticket Count for this hour
                        if (hour >= 0 && hour < 24) {
                            hourlyTickets[hour] = (hourlyTickets[hour] || 0) + 1
                        }
                    } catch (e) { }
                }

                if (order.checks && Array.isArray(order.checks)) {
                    if (fastMode) {
                        // --- FAST MODE LOGIC ---
                        order.checks.forEach((check: any) => {
                            if (check.voided || check.deleted) return
                            // check.payments?.some(...) removed

                            // Simple Net = Amount - Tax - Tip + ServiceCharges
                            let checkAmt = Number(check.amount || 0)
                            const checkTax = Number(check.taxAmount || 0)
                            let checkTip = 0
                            check.payments?.forEach((p: any) => checkTip += Number(p.tipAmount || 0))

                            let checkSvc = 0
                            check.serviceCharges?.forEach((s: any) => checkSvc += Number(s.amount || 0))

                            let checkNet = checkAmt - checkTax - checkTip // Removed checkSvc (Gratuity is not Revenue)

                            net += checkNet
                            orderNetCalc += checkNet

                            // Attempt Gross Approximation: Net + Discounts
                            // Note: without items, we can't know pre-discount price perfectly, but Check Amount + Discounts is close enough for live
                            let checkDisc = 0
                            check.appliedDiscounts?.forEach((d: any) => checkDisc += Number(d.amount || 0))
                            gross += (checkNet + checkDisc)
                            totalDiscounts += checkDisc
                            totalTaxes += checkTax
                            totalTips += checkTip

                            if (hour >= 0 && hour < 24) {
                                hourlySales[hour] = (hourlySales[hour] || 0) + checkNet
                            }
                        })

                        // RESTORED: Add Order Level Service Charges (Delivery Fees = Revenue)
                        order.serviceCharges?.forEach((s: any) => {
                            const sAmt = Number(s.amount || 0)
                            net += sAmt
                            if (hour >= 0 && hour < 24) hourlySales[hour] = (hourlySales[hour] || 0) + sAmt
                        })

                    } else {
                        // --- FULL PRECISION LOGIC ---
                        order.checks.forEach((check: any) => {
                            if (check.voided || check.deleted) return
                            // check.payments?.some(...) removed to include re-paid checks

                            // --- EBT DETECTION (Check Level) ---
                            // iterate payments to find EBT
                            check.payments?.forEach((p: any) => {
                                let pName = (p.displayName || p.paymentName || p.paymentInstrument?.displayName || '').toLowerCase()

                                if (p.type === 'OTHER' && p.otherPayment?.guid) {
                                    const altName = alternatePaymentMap[p.otherPayment.guid]
                                    if (altName) pName = altName.toLowerCase()
                                }

                                if (pName.includes('ebt')) {
                                    const pStatus = String(p.paymentStatus || '').trim().toUpperCase()
                                    if (
                                        pStatus === 'VOIDED' ||
                                        pStatus === 'DENIED' ||
                                        pStatus === 'FAILED' ||
                                        pStatus === 'CANCELED' ||
                                        pStatus === 'CANCELLED' ||
                                        Boolean(p.voidInfo)
                                    ) {
                                        return
                                    }
                                    const rawAmtCents = Math.round(Number(p.amount || 0) * 100)
                                    const refundAmtRaw = p.refund?.refundAmount ?? p.refundAmount ?? 0
                                    const refundCents = Math.round(Math.max(0, Number(refundAmtRaw || 0)) * 100)
                                    const netEbtCents = Math.max(0, rawAmtCents - refundCents)
                                    if (netEbtCents > 0) {
                                        ebtC++
                                        ebtA = Number(((Math.round(ebtA * 100) + netEbtCents) / 100).toFixed(2))
                                    }
                                }
                            })

                            // 1. Calculate from selections (excluding gift cards)
                            let checkItemNetSum = 0     // Sum of price (after item discounts)
                            let checkItemGrossSum = 0   // Sum of preDiscountPrice (before any discounts)
                            let checkItemRefunds = 0    // Sum of refunds on items
                            let giftCardTotal = 0

                            const sumSelection = (sel: any, isGiftCard: boolean) => {
                                // SKIP VOIDED ITEMS
                                if (sel.voided) return
                                // SKIP DEFERRED ITEMS unless it is a Gift Card Load (Add Value)
                                if (sel.deferred && !isGiftCard) return

                                let itemPrice = Number(sel.price || 0)
                                let itemPreDiscount = Number(sel.preDiscountPrice || sel.price || 0)

                                // HANDLE TAX INCLUDED ITEMS
                                if (sel.taxInclusion === 'INCLUDED') {
                                    const taxAmount = Number(sel.tax || 0)
                                    itemPrice -= taxAmount
                                    itemPreDiscount -= taxAmount
                                }

                                // Item Refunds
                                if (sel.refundDetails?.refundAmount) {
                                    checkItemRefunds += Number(sel.refundDetails.refundAmount)
                                }

                                if (isGiftCard) {
                                    giftCardTotal += itemPrice
                                } else {
                                    checkItemNetSum += itemPrice
                                    checkItemGrossSum += itemPreDiscount
                                }
                            }

                            check.selections?.forEach((sel: any) => {
                                const isGiftCard = sel.toastGiftCard || sel.displayName?.toLowerCase().includes('gift card')
                                sumSelection(sel, isGiftCard)
                            })

                            // 3. Final Net and Gross
                            // Gross = Sum of pre-discount prices (before ANY discounts)
                            const checkGross = checkItemGrossSum
                            let checkNet = checkItemNetSum // Initial - refunds logic applies below

                            // Deduct Check-level discounts
                            let checkLevelDiscountAmount = 0
                            if (check.appliedDiscounts && Array.isArray(check.appliedDiscounts)) {
                                checkLevelDiscountAmount = check.appliedDiscounts.reduce((sum: number, d: any) => sum + Number(d.amount || 0), 0)
                                checkNet -= checkLevelDiscountAmount
                            }

                            // Calculate pure commercial discounts (Item-level discounts + Check-level discounts)
                            const itemLevelDiscounts = Math.max(0, checkItemGrossSum - checkItemNetSum)
                            const checkDiscounts = itemLevelDiscounts + checkLevelDiscountAmount

                            // Apply item refunds to net sales
                            checkNet -= checkItemRefunds

                            // 4. Other metrics
                            const checkTax = Number(check.taxAmount || 0)

                            let checkTips = 0
                            check.payments?.forEach((p: any) => {
                                checkTips += Number(p.tipAmount || 0)
                            })

                            let checkSvc = 0
                            check.appliedServiceCharges?.forEach((svc: any) => {
                                checkSvc += Number(svc.chargeAmount || 0)
                            })

                            // 5. Aggregate totals

                            // ADJUST FOR UNLINKED REFUNDS (Payment refunds not attached to items)
                            let paymentRefunds = 0
                            check.payments?.forEach((p: any) => paymentRefunds += Number(p.refundAmount || 0))

                            // If payment refunds exceed item refunds, substract the difference from Net
                            if (paymentRefunds > (checkItemRefunds + 0.01)) {
                                const unlinked = paymentRefunds - checkItemRefunds
                                checkNet -= unlinked
                                // Also reduce Gross? Usually refunds reduce Net. Gross is "Sales". 
                                // Net = Gross - Disc - Refunds. 
                                // Our checkNet was (checkItemNetSum - checkItemRefunds).
                                // So reducing it further is correct.
                            }

                            net += checkNet
                            orderNetCalc += checkNet
                            gross += checkGross
                            totalDiscounts += checkDiscounts
                            totalTips += checkTips
                            totalTaxes += checkTax
                            totalSvcCharges += checkSvc

                            if (hour >= 0 && hour < 24) {
                                hourlySales[hour] = (hourlySales[hour] || 0) + checkNet
                            }
                        })
                    }
                }

                // --- DETECTION & ATTRIBUTION ---
                const dName = order.diningOption?.name || diningOptionMap[order.diningOption?.guid] || ''
                const dService = (order.deliveryService?.name || '').toLowerCase()
                const dOptionRaw = dName.toLowerCase()
                const sourceRaw = (typeof order.source === 'string' ? order.source : (order.source?.name || '')).toLowerCase()

                const fullString = `${dService} ${dOptionRaw} ${sourceRaw}`.trim()

                const isUber = fullString.includes('uber') || fullString.includes('eats') || fullString.includes('postmates')
                const isDoorDash = fullString.includes('doordash') || fullString.includes('dash')
                const isGrubHub = fullString.includes('grubhub') || fullString.includes('grub')
                const isDriveThru = fullString.includes('drive')

                if (isUber) uber += orderNetCalc
                else if (isDoorDash) doordash += orderNetCalc
                else if (isGrubHub) grubhub += orderNetCalc

                if (isDriveThru && !order.voided) {
                    dtCount++
                    if (typeof order.duration === 'number') {
                        dtDurationSec += order.duration
                    } else if (order.openedDate && order.closedDate) {
                        const diffMs = new Date(order.closedDate).getTime() - new Date(order.openedDate).getTime()
                        if (diffMs > 0) dtDurationSec += Math.floor(diffMs / 1000)
                    }
                }
            })



            // Log Summary ONCE guaranteed
            if ((global as any).sourceSummary && !(global as any).SUMMARY_LOGGED) {
                console.log('[FINAL SOURCES SUMMARY]', JSON.stringify((global as any).sourceSummary, null, 2))
                    ; (global as any).SUMMARY_LOGGED = true
            }


            if (orders.length < pageSize) hasMore = false
            else page++
        }

        // --- CROSS-DATE REFUNDS DEDUCTION ---
        // Deduct refunds of orders originally created on prior business dates that were refunded today
        if (!fastMode) {
            const crossRefunds = await getCrossDateRefunds(token, storeId, formattedDate, diningOptionMap)
            if (crossRefunds.crossDateNetRefund > 0) {
                net -= crossRefunds.crossDateNetRefund
                totalTaxes -= crossRefunds.crossDateTaxRefund
                totalTips -= crossRefunds.crossDateTipRefund
                uber = Math.max(0, uber - crossRefunds.crossDateUberRefund)
                doordash = Math.max(0, doordash - crossRefunds.crossDateDoorDashRefund)
                grubhub = Math.max(0, grubhub - crossRefunds.crossDateGrubhubRefund)

                Object.entries(crossRefunds.hourlyRefunds).forEach(([h, refAmt]) => {
                    const hour = Number(h)
                    if (hour >= 0 && hour < 24) {
                        hourlySales[hour] = (hourlySales[hour] || 0) - refAmt
                    }
                })
            }
        }

        return {
            netSales: net,
            grossSales: gross,
            discounts: totalDiscounts,
            tips: totalTips,
            taxes: totalTaxes,
            serviceCharges: totalSvcCharges,
            orders: count,
            guests: dtCount, // OVERRIDDEN: Now serves as DriveThru Ticket Count
            hours: count * 0.4,
            hourlySales,
            hourlyTickets,
            uberSales: uber,
            doordashSales: doordash,
            grubhubSales: grubhub,
            ebtCount: dtCount > 0 ? Math.floor(dtDurationSec / dtCount) : 0, // OVERRIDDEN: Now serves as average DriveThru SOS in seconds
            ebtAmount: ebtA
        }
    } catch (e: any) {
        logDebug(`Detailed Sales Error [${storeId}]:`, e.message)
        // RETHROW to debug live sync issues
        throw new Error(`Toast API Error (${storeId}): ${e.message}`)
    }
}

// --- HELPER: GET LABOR ---
async function getLaborForRange(token: string, storeId: string, startDate: string, endDate: string) {
    try {
        let allEntries: any[] = []
        let page = 1
        const pageSize = 100
        let hasMore = true
        let rateLimitRetries = 0

        const startPath = new Date(startDate)
        startPath.setDate(startPath.getDate() - 1)
        const endPath = new Date(endDate)
        endPath.setDate(endPath.getDate() + 1)

        const startIso = `${startPath.toISOString().split('T')[0]}T00:00:00.000+0000`
        const endIso = `${endPath.toISOString().split('T')[0]}T23:59:59.999+0000`

        while (hasMore) {
            const url = new URL(`${TOAST_API_HOST}/labor/v1/timeEntries`)
            url.searchParams.append('startDate', startIso)
            url.searchParams.append('endDate', endIso)
            url.searchParams.append('page', page.toString())
            url.searchParams.append('pageSize', pageSize.toString())

            const controller = new AbortController()
            const timeoutId = setTimeout(() => controller.abort(), 15000) // 15s timeout

            let res: Response
            try {
                res = await fetch(url.toString(), {
                    signal: controller.signal,
                    headers: {
                        'Authorization': `Bearer ${token}`,
                        'Toast-Restaurant-External-ID': storeId,
                        'Content-Type': 'application/json'
                    }
                })
            } finally {
                clearTimeout(timeoutId)
            }

            if (!res.ok) {
                if (res.status === 429) {
                    rateLimitRetries += 1
                    if (rateLimitRetries > TOAST_MAX_429_RETRIES) {
                        throw new Error(`Toast Labor API Rate Limited (429) after ${TOAST_MAX_429_RETRIES} retries on page ${page}`)
                    }
                    console.warn(`[Toast Labor API] Rate limited on page ${page} (retry ${rateLimitRetries}/${TOAST_MAX_429_RETRIES}), waiting 5s...`)
                    await new Promise(r => setTimeout(r, 5000))
                    continue // retry the same page
                }
                break
            }
            rateLimitRetries = 0

            const data = await res.json()
            const entries = Array.isArray(data) ? data : (data.timeEntries || [])

            // LOOP PROTECTION: Check for duplicates to prevent infinite loops or double counting
            // (Same fix as in toast-labor.ts)
            if (entries.length > 0 && allEntries.length > 0) {
                const newIds = entries.map((e: any) => e.guid).join(',')
                // Check last N entries
                const lastBatchStart = Math.max(0, allEntries.length - entries.length)
                const lastBatchIds = allEntries.slice(lastBatchStart).map((e: any) => e.guid).join(',')

                if (newIds === lastBatchIds) {
                    console.warn(`⚠️  Infinite loop detected in Dashboard Labor Fetch (Page ${page}). Stopping.`)
                    hasMore = false
                    break
                }
            }

            allEntries = allEntries.concat(entries)
            if (entries.length < pageSize) hasMore = false
            else page++
        }

        const dailyLabor: Record<string, { hours: number, laborCost: number, hourlyLabor: Record<number, number> }> = {}
        const now = new Date()

        allEntries.forEach((entry: any) => {
            let bDate = entry.businessDate // YYYYMMDD string from Toast

            // 🛠️ ENFORCE 6 AM RULE (Parity with toast-labor.ts) 🛠️
            // Toast defaults to 4 AM cutoff (usually). We use 6 AM.
            // If a shift starts between 00:00 and 06:00, it belongs to the PREVIOUS day.
            if (entry.inDate) {
                const clockIn = new Date(entry.inDate)
                const laTime = new Date(clockIn.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }))

                if (laTime.getHours() < 6) {
                    // Shift belongs to previous day
                    const prev = new Date(laTime)
                    prev.setDate(prev.getDate() - 1)
                    const y = prev.getFullYear()
                    const m = String(prev.getMonth() + 1).padStart(2, '0')
                    const d = String(prev.getDate()).padStart(2, '0')
                    bDate = `${y}${m}${d}` // Update bDate to YYYYMMDD
                } else {
                    // Falls back to Toast's date, or recalculate if needed, but Toast is usually right for >6am
                    // Ensure format matches
                    if (!bDate) {
                        const y = laTime.getFullYear()
                        const m = String(laTime.getMonth() + 1).padStart(2, '0')
                        const d = String(laTime.getDate()).padStart(2, '0')
                        bDate = `${y}${m}${d}`
                    }
                }
            }

            // Ensure YYYY-MM-DD format for the key (Toast returns YYYYMMDD usually, but let's normalize)
            if (bDate && !bDate.includes('-') && bDate.length === 8) {
                bDate = `${bDate.slice(0, 4)}-${bDate.slice(4, 6)}-${bDate.slice(6, 8)}`
            }

            if (!dailyLabor[bDate]) dailyLabor[bDate] = { hours: 0, laborCost: 0, hourlyLabor: {} }

            let regHours = entry.regularHours || entry.paidHours || 0
            let otHours = entry.overtimeHours || 0
            let dtHours = 0

            if (!entry.outDate && entry.inDate) {
                const clockIn = new Date(entry.inDate)
                const totalLive = Math.max(0, (now.getTime() - clockIn.getTime()) / (1000 * 60 * 60))
                if (totalLive > 12) { regHours = 8; otHours = 4; dtHours = totalLive - 12; }
                else if (totalLive > 8) { regHours = 8; otHours = totalLive - 8; dtHours = 0; }
                else { regHours = totalLive; otHours = 0; dtHours = 0; }
            } else {
                if (regHours + otHours > 12) {
                    const total = regHours + otHours
                    regHours = 8; otHours = 4; dtHours = total - 12
                }
            }

            const rate = entry.hourlyWage || 0
            const pay = (regHours * rate) + (otHours * rate * 1.5) + (dtHours * rate * 2.0)

            dailyLabor[bDate].laborCost += pay
            dailyLabor[bDate].hours += (regHours + otHours + dtHours)

            // 🕒 DISTRIBUTE PAY HOURLY 🕒
            if (entry.inDate && pay > 0) {
                const inTime = new Date(entry.inDate).getTime()
                const outTime = entry.outDate ? new Date(entry.outDate).getTime() : now.getTime()
                const durationMs = outTime - inTime

                if (durationMs > 0) {
                    let current = inTime
                    while (current < outTime) {
                        const d = new Date(current)
                        d.setMinutes(0, 0, 0) // Start of hour
                        const hourStart = d.getTime()
                        const hourEnd = hourStart + 3600000

                        // Determine overlap
                        const overlapStart = Math.max(current, hourStart)
                        const overlapEnd = Math.min(outTime, hourEnd)
                        const overlapMs = overlapEnd - overlapStart

                        if (overlapMs > 0) {
                            const fraction = overlapMs / durationMs
                            const portionCost = pay * fraction

                            // Get Hour Key 0-23 (LA Time)
                            const laTime = new Date(overlapStart).toLocaleTimeString('en-US', { hour12: false, hour: 'numeric', timeZone: 'America/Los_Angeles' })
                            let hourKey = parseInt(laTime)
                            if (hourKey === 24) hourKey = 0

                            if (!dailyLabor[bDate].hourlyLabor[hourKey]) dailyLabor[bDate].hourlyLabor[hourKey] = 0
                            dailyLabor[bDate].hourlyLabor[hourKey] += portionCost
                        }
                        // Advance
                        current = overlapEnd
                        if (current >= outTime) break
                        if (current === overlapStart) break // Safety (should not happen)
                    }
                }
            }
        })

        // Round final daily totals only once
        Object.keys(dailyLabor).forEach(date => {
            dailyLabor[date].laborCost = Number(dailyLabor[date].laborCost.toFixed(2))
            dailyLabor[date].hours = Number(dailyLabor[date].hours.toFixed(2))
            // Round hourly too
            Object.keys(dailyLabor[date].hourlyLabor).forEach((h: any) => {
                dailyLabor[date].hourlyLabor[h] = Number(dailyLabor[date].hourlyLabor[h].toFixed(2))
            })
        })

        return dailyLabor
    } catch (e: any) {
        logDebug(`Labor Fetch Error for ${storeId}`, e.message)
        return {}
    }
}



// --- MAIN DATA FETCH ---
export const fetchToastData = async (options: ToastMetricsOptions): Promise<{ rows: MetricRow[], connectionError?: string }> => {

    let realStores: any[] = []
    let token = ''
    let connectionError = ''

    try {
        console.log("Attempting Toast Auth...")
        token = (await getAuthToken()) || ''
        if (token) {
            realStores = await getToastRestaurants(token)
            console.log(`Found ${realStores.length} real stores via API`)
        }
    } catch (e: any) {
        logDebug("CRITICAL AUTH ERROR:", e.message + (e.stack ? e.stack : ''))
        console.warn("Failed to connect to Toast API, falling back to Mock List", e)
        connectionError = e.message || String(e)
    }

    // USE REAL STORES IF AVAILABLE, ELSE MOCK
    const storesToUse = realStores.length > 0 ? realStores : TOAST_STORES_MOCK
    const targetIdList = String(options.storeIds)
        .split(',')
        .map(id => id.trim().toLowerCase())

    const storeList = options.storeIds === 'all'
        ? storesToUse
        : storesToUse.filter(s =>
            targetIdList.includes(s.id.toLowerCase()) ||
            (s.dbId && targetIdList.includes(String(s.dbId).toLowerCase())) ||
            (s.name && targetIdList.includes(s.name.toLowerCase()))
        )

    console.log(`🔍 [DEBUG] Auth Token: ${!!token}`)
    console.log(`🔍 [DEBUG] Usando Tiendas: ${realStores.length > 0 ? 'REALES (API)' : 'MOCK (Locales)'}`)
    if (storeList.length > 0) console.log(`🔍 [DEBUG] ID Buscado[0]: ${storeList[0].id} (${storeList[0].name})`)

    // Only force hourly breakdown if specifically requested or if implied by logic, BUT respect groupBy='day'
    const isHourly = (options.startDate === options.endDate) && (options.groupBy !== 'day')
    const rows: MetricRow[] = []

    // 1. CHECK SUPABASE CACHE (Only for past dates)
    // Force Timezone to Los Angeles (Business Day)
    const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
    let cachedData: any[] = []

    // CHECK SUPABASE CACHE
    // We now allow cache even for single days (isHourly) to speed up "Yesterday" or specific past dates.
    // The trade-off is we lose real hourly granularity for that specific day from cache, but gain massive speed.
    try {
        if (!options.skipCache && storeList.length > 0) {
            const storeIdsToQuery = storeList.map(s => s.id)
            const selectColumns = (options.excludeHourly && !isHourly)
                ? SALES_CACHE_BASE_COLUMNS
                : SALES_CACHE_HOURLY_COLUMNS

            try {
                const supabase = await getSupabaseClient()

                // PAGINATION FIX: PostgREST limit is 1000. Fetch deterministically with hard MAX_PAGES = 30 cap.
                const allRows: any[] = []
                const pageSize = 1000

                for (let page = 0; page < SALES_CACHE_MAX_PAGES; page++) {
                    const { data, error } = await supabase
                        .from('sales_daily_cache')
                        .select(selectColumns)
                        .in('store_id', storeIdsToQuery)
                        .gte('business_date', options.startDate)
                        .lte('business_date', options.endDate)
                        .order('business_date', { ascending: true })
                        .order('store_id', { ascending: true })
                        .range(page * pageSize, (page + 1) * pageSize - 1)

                    if (error) throw error
                    if (!data || data.length === 0) break
                    allRows.push(...data)
                    if (data.length < pageSize) break
                }
                cachedData = allRows
            } catch (cacheErr: unknown) {
                const errSummary = formatSupabaseCacheError(cacheErr)
                logDebug('CRITICAL sales_daily_cache read failed (aborting live Toast fallback):', errSummary)
                // NEVER swallow DB/PostgREST errors (522, 524, 57014, timeout, connection errors) into a 15-store live Toast + upsert storm.
                throw new SalesCacheReadError(
                    `sales_daily_cache read failed (${options.startDate}..${options.endDate}): ${errSummary}`,
                    cacheErr
                )
            }
        }


        // Optimize: Create a Map for O(1) lookup
        const cacheMap = new Map<string, any>()
        cachedData.forEach(c => {
            // Ensure date is YYYY-MM-DD
            const dateKey = String(c.business_date).split('T')[0]
            // Normalize ID
            const storeKey = String(c.store_id).trim().toLowerCase()
            cacheMap.set(`${storeKey}_${dateKey}`, c)
        })

        try {
            // Prepare range dates - AVOID UTC CONVERSION ISSUES
            // Parse dates manually to avoid timezone drift
            const neededDates: string[] = []
            const [startY, startM, startD] = options.startDate.split('-').map(Number)
            const [endY, endM, endD] = options.endDate.split('-').map(Number)
            const cur = new Date(startY, startM - 1, startD) // Local time, not UTC
            const end = new Date(endY, endM - 1, endD)
            while (cur <= end) {
                // Format manually to avoid any timezone conversion
                const y = cur.getFullYear()
                const m = String(cur.getMonth() + 1).padStart(2, '0')
                const d = String(cur.getDate()).padStart(2, '0')
                neededDates.push(`${y}-${m}-${d}`)
                cur.setDate(cur.getDate() + 1)
            }

            // DEBUG: Log the date range being processed
            console.log('🗓️ DATE RANGE DEBUG:', {
                requestedStart: options.startDate,
                requestedEnd: options.endDate,
                parsedStart: `${startY}-${startM}-${startD}`,
                parsedEnd: `${endY}-${endM}-${endD}`,
                generatedDates: neededDates.length,
                firstDate: neededDates[0],
                lastDate: neededDates[neededDates.length - 1]
            })

            const batchResults: any[] = []
            const CONCURRENCY_LIMIT = options.fastMode ? 10 : 3
            let storeIndex = 0

            async function processStoreDate(store: any, dateStr: string) {
                const storeKey = String(store.id).trim().toLowerCase()
                const cached = cacheMap.get(`${storeKey}_${dateStr}`)
                // --- DIRTY WINDOW LOGIC ---
                // In restaurants, "Yesterday" is not final until the shift ends (often 2-4 AM Today).
                // If it is before 6 AM in LA, we treat Yesterday as "Today" (Dirty/Dynamic).
                const nowLA = new Date()
                const rawLaHour = parseInt(nowLA.toLocaleTimeString('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: 'America/Los_Angeles' }), 10)
                const laHour = rawLaHour === 24 ? 0 : rawLaHour
                const todayLAStr = nowLA.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
                const [ty, tm, td] = todayLAStr.split('-').map(Number)
                const yDate = new Date(ty, tm - 1, td - 1)
                const yesterdayStr = `${yDate.getFullYear()}-${String(yDate.getMonth() + 1).padStart(2, '0')}-${String(yDate.getDate()).padStart(2, '0')}`

                const isToday = dateStr === todayStr
                const isYesterdayEarlyHours = dateStr === yesterdayStr && laHour < 6

                const isDirty = (isToday || isYesterdayEarlyHours) && !options.allowDirtyCache

                // Use cache ONLY for past dates that are outside the dirty window
                // SAFETY: Also ignore cache if it reports $0 sales (likely failed sync), ensuring we retry fetching live.
                // CRITICAL FIX: If requesting Hourly Breakdown (isHourly), we require cached.hourly_labor to exist.
                // Since the column might be missing in DB schema, this forces a live fetch for "Yesterday" until migration is run.
                if (!options.skipCache && cached && !isDirty && Number(cached.net_sales) > 0 && (!isHourly || cached.hourly_labor)) {
                    const finalHourlySales = (cached.hourly_data && Object.keys(cached.hourly_data).length > 0) ? cached.hourly_data : (() => {
                        if (!isHourly) return {}
                        const total = Number(cached.net_sales)
                        const dist: Record<number, number> = {}
                        const operatingHours = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2]
                        const perH = total / operatingHours.length
                        operatingHours.forEach(h => dist[h] = perH)
                        return dist
                    })();

                    const finalHourlyLabor = (cached.hourly_labor && Object.keys(cached.hourly_labor).length > 0) ? cached.hourly_labor : (() => {
                        if (!isHourly) return {}
                        const totalLaborCost = Number(cached.labor_cost)
                        const totalSales = Number(cached.net_sales)
                        const laborPercentage = totalSales > 0 ? (totalLaborCost / totalSales) : 0

                        const dist: Record<number, number> = {}
                        // Mirror the sales curve applying the average labor percentage constraint
                        Object.keys(finalHourlySales).forEach(h => {
                            dist[Number(h)] = Number(finalHourlySales[Number(h)] || 0) * laborPercentage
                        })
                        return dist
                    })();

                    return {
                        store,
                        date: dateStr,
                        salesMetrics: {
                            netSales: Number(cached.net_sales),
                            grossSales: Number(cached.gross_sales || 0),
                            discounts: Number(cached.discounts || 0),
                            tips: Number(cached.tips || 0),
                            taxes: Number(cached.taxes || 0),
                            serviceCharges: Number(cached.service_charges || 0),
                            orders: cached.order_count,
                            guests: cached.guest_count,
                            hourlySales: finalHourlySales,
                            hourlyTickets: cached.hourly_tickets || {},
                            uberSales: Number(cached.uber_sales || 0),
                            doordashSales: Number(cached.doordash_sales || 0),
                            grubhubSales: Number(cached.grubhub_sales || 0),
                            ebtCount: Number(cached.ebt_count || 0),
                            ebtAmount: Number(cached.ebt_amount || 0)
                        },
                        laborMetrics: {
                            hours: Number(cached.labor_hours),
                            laborCost: Number(cached.labor_cost),
                            hourlyLabor: finalHourlyLabor
                        },
                        fromCache: true
                    }
                }

                // Real Fetch
                if (realStores.length > 0 && token) {
                    try {
                        const sales = await getSalesForStore(token, store.id, dateStr, dateStr, options.fastMode)

                        // Fetch Labor specifically for this day (Lazy Load)
                        let labor = { hours: 0, laborCost: 0, hourlyLabor: {} }
                        let laborHasError = false
                        try {
                            const laborMap = await getLaborForRange(token, store.id, dateStr, dateStr)
                            // laborMap keys are normalized to YYYY-MM-DD
                            if (laborMap[dateStr]) labor = laborMap[dateStr] as any
                        } catch (e) {
                            laborHasError = true
                        }

                        return {
                            store,
                            date: dateStr,
                            salesMetrics: {
                                ...sales,
                                // Enforce these exist just in case
                                uberSales: sales.uberSales || 0,
                                doordashSales: sales.doordashSales || 0,
                                grubhubSales: sales.grubhubSales || 0,
                                ebtCount: sales.ebtCount || 0,
                                ebtAmount: sales.ebtAmount || 0,
                                hourlySales: sales.hourlySales || {},
                                hourlyTickets: sales.hourlyTickets || {}
                            },
                            laborMetrics: labor,
                            fromCache: false,
                            ...(laborHasError ? { laborHasError: true } : {})
                        }
                    } catch (err) {
                        // FALLBACK: Try cache if API fails, even for hourly (better than error)
                        if (cached && !isToday) {
                            return {
                                store, date: dateStr,
                                salesMetrics: {
                                    netSales: Number(cached.net_sales),
                                    grossSales: Number(cached.gross_sales || 0),
                                    discounts: Number(cached.discounts || 0),
                                    tips: Number(cached.tips || 0),
                                    taxes: Number(cached.taxes || 0),
                                    serviceCharges: Number(cached.service_charges || 0),
                                    orders: cached.order_count,
                                    guests: cached.guest_count,
                                    hourlySales: cached.hourly_data || {},
                                    hourlyTickets: cached.hourly_tickets || {},
                                    uberSales: Number(cached.uber_sales || 0),
                                    doordashSales: Number(cached.doordash_sales || 0),
                                    grubhubSales: Number(cached.grubhub_sales || 0),
                                    ebtCount: Number(cached.ebt_count || 0),
                                    ebtAmount: Number(cached.ebt_amount || 0)
                                },
                                laborMetrics: { hours: Number(cached.labor_hours), laborCost: Number(cached.labor_cost), hourlyLabor: cached.hourly_labor || {} },
                                fromCache: true
                            }
                        }
                        
                        // GRACEFUL DEGRADATION: Do NOT throw! Set the global connectionError and return zeros.
                        // This prevents a 500 error from one store (e.g. Huntington Park) taking down the ENTIRE dashboard.
                        console.error(`🚨 [Toast API Fault Tolerance] Store ${store.id} failed, returning zeroes. Error:`, (err as Error).message)
                        connectionError = (err as Error).message
                        
                        return {
                            store, date: dateStr,
                            salesMetrics: {
                                netSales: 0,
                                grossSales: 0,
                                discounts: 0,
                                tips: 0,
                                taxes: 0,
                                serviceCharges: 0,
                                orders: 0,
                                guests: 0,
                                hourlySales: {},
                                hourlyTickets: {},
                                uberSales: 0,
                                doordashSales: 0,
                                grubhubSales: 0,
                                ebtCount: 0,
                                ebtAmount: 0
                            },
                            laborMetrics: { hours: 0, laborCost: 0, hourlyLabor: {} },
                            fromCache: false,
                            hasError: true
                        }
                    }
                } else {
                    // API is unreachable and no cache exists. Return zeroed out metrics instead of fake data.
                    connectionError = "Toast API connection failed and no cache available.";
                    return {
                        store,
                        date: dateStr,
                        salesMetrics: {
                            netSales: 0,
                            grossSales: 0,
                            discounts: 0,
                            tips: 0,
                            taxes: 0,
                            serviceCharges: 0,
                            orders: 0,
                            guests: 0,
                            hourlySales: {},
                            hourlyTickets: {},
                            uberSales: 0,
                            doordashSales: 0,
                            grubhubSales: 0,
                            ebtCount: 0,
                            ebtAmount: 0
                        },
                        laborMetrics: { hours: 0, laborCost: 0, hourlyLabor: {} },
                        fromCache: false,
                        hasError: true
                    }
                }
            }

            // Run in batches
            const allTasks: { store: any, date: string }[] = []
            neededDates.forEach(d => storeList.forEach(s => allTasks.push({ store: s, date: d })))

            const results: any[] = []
            for (let i = 0; i < allTasks.length; i += CONCURRENCY_LIMIT) {
                const batch = allTasks.slice(i, i + CONCURRENCY_LIMIT)
                const resolved = await Promise.all(batch.map(t => processStoreDate(t.store, t.date)))
                results.push(...resolved)
            }

            // 4. BATCH UPDATE CACHE (Only Past Dates, NEVER Today, and Only if Shift is Closed)
            // Re-calculate logic to be safe
            const nowForCache = new Date()
            const rawLaHourForCache = parseInt(nowForCache.toLocaleTimeString('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: 'America/Los_Angeles' }), 10)
            const laHourForCache = rawLaHourForCache === 24 ? 0 : rawLaHourForCache
            const todayLAStr = nowForCache.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
            const [ty, tm, td] = todayLAStr.split('-').map(Number)
            const yDate = new Date(ty, tm - 1, td - 1)
            const yesterdayStrCache = `${yDate.getFullYear()}-${String(yDate.getMonth() + 1).padStart(2, '0')}-${String(yDate.getDate()).padStart(2, '0')}`

            const toCache = results.filter(r => {
                // 1. Never cache if read from cache
                if (r.fromCache) return false

                // 2. Never cache Fast Mode results (incomplete data fields - UNSAFE FOR STORAGE)
                // This is the CRITICAL safety lock preventing UI 'fast checks' from corrupting DB
                if (options.fastMode) return false

                // 3. Never cache TODAY or FUTURE dates (prevents pre-seeding $0 rows for upcoming dates)
                if (r.date >= todayStr) return false

                // 4. Never cache YESTERDAY if we are strictly in the "Dirty Window" (<6am)
                // (Already handled by fetching logic, but ensuring storage safety)
                if (r.date === yesterdayStrCache && laHourForCache < 6) return false
                
                // 5. CAREFUL: Never cache if there was a Toast API connection error!
                if (r.hasError) return false

                return true
            })

            if (toCache.length > 0 && !options.readOnly) {
                const supabase = await getSupabaseClient()
                const cacheDates = Array.from(new Set(toCache.map(r => r.date)))
                const cacheStoreIds = Array.from(new Set(toCache.map(r => String(r.store.id))))
                const existingSalesMap = new Map<string, number>()
                let existingReadFailed = false

                // Lectura fail-closed de ventas existentes para impedir sobrescribir ventas positivas con $0/0
                for (let di = 0; di < cacheDates.length; di += 30) {
                    const dateChunk = cacheDates.slice(di, di + 30)
                    const { data: existingRows, error: existingErr } = await supabase
                        .from('sales_daily_cache')
                        .select('store_id, business_date, net_sales')
                        .in('store_id', cacheStoreIds)
                        .in('business_date', dateChunk)
                    if (existingErr) {
                        existingReadFailed = true
                        console.error('CRITICAL CACHE EXISTING-READ ERROR (aborting write-back to protect positive sales):', existingErr.message)
                        break
                    }
                    for (const er of existingRows || []) {
                        existingSalesMap.set(`${String(er.store_id)}::${String(er.business_date)}`, Number(er.net_sales) || 0)
                    }
                }

                const safeToCache = existingReadFailed
                    ? []
                    : toCache.filter(r =>
                        shouldAllowSalesCacheUpsert(
                            {
                                hasError: r.hasError,
                                netSales: r.salesMetrics.netSales,
                                orderCount: r.salesMetrics.orders,
                            },
                            existingSalesMap.get(`${String(r.store.id)}::${r.date}`)
                        )
                    )

                const rowsForCache = safeToCache.map(r => ({
                    store_id: r.store.id,
                    store_name: r.store.name,
                    business_date: r.date,
                    net_sales: r.salesMetrics.netSales,
                    gross_sales: r.salesMetrics.grossSales,
                    discounts: r.salesMetrics.discounts,
                    tips: r.salesMetrics.tips,
                    taxes: r.salesMetrics.taxes,
                    service_charges: r.salesMetrics.serviceCharges,
                    order_count: r.salesMetrics.orders,
                    guest_count: r.salesMetrics.guests,
                    labor_hours: r.laborMetrics.hours,
                    labor_cost: r.laborMetrics.laborCost,
                    hourly_data: r.salesMetrics.hourlySales,
                    hourly_tickets: r.salesMetrics.hourlyTickets,
                    hourly_labor: r.laborMetrics.hourlyLabor,
                    uber_sales: r.salesMetrics.uberSales || 0,
                    doordash_sales: r.salesMetrics.doordashSales || 0,
                    grubhub_sales: r.salesMetrics.grubhubSales || 0,
                    ebt_count: r.salesMetrics.ebtCount || 0,
                    ebt_amount: r.salesMetrics.ebtAmount || 0
                }))
                // Upsert in chunks of 50 to avoid URL length issues
                for (let i = 0; i < rowsForCache.length; i += 50) {
                    const chunk = rowsForCache.slice(i, i + 50)
                    const { error: upsertError } = await supabase.from('sales_daily_cache').upsert(chunk, { onConflict: 'store_id, business_date' })
                    if (upsertError) {
                        console.error('CRITICAL CACHE UPSERT ERROR:', JSON.stringify(upsertError, null, 2))
                    } else {
                        console.log(`✅ Cached ${chunk.length} days.`)
                    }
                }
            }

            // 5. AGGREGATE RESULTS
            for (const res of results) {
                const { store, date, salesMetrics, laborMetrics, hasError, laborHasError } = res
                if (isHourly) {
                    // Ensure full 24h business-day cycle coverage (6:00 AM -> 5:59 AM next day)
                    for (let i = 0; i < 24; i++) {
                        const h = (6 + i) % 24
                        const isNextDay = (6 + i) >= 24
                        let displayDate = date
                        if (isNextDay) {
                            const [dy, dm, dd] = date.split('-').map(Number)
                            const d2 = new Date(Date.UTC(dy, dm - 1, dd + 1))
                            displayDate = d2.toISOString().split('T')[0]
                        }
                        const pStart = `${displayDate} ${String(h).padStart(2, '0')}:00`
                        const hourlySales = (salesMetrics as any).hourlySales?.[h] || 0
                        rows.push({
                            storeId: store.id,
                            storeName: store.name,
                            periodStart: pStart,
                            periodEnd: pStart,
                            netSales: hourlySales,
                            grossSales: i === 0 ? (salesMetrics.grossSales || 0) : 0,
                            discounts: i === 0 ? (salesMetrics.discounts || 0) : 0,
                            tips: i === 0 ? (salesMetrics.tips || 0) : 0,
                            taxes: i === 0 ? (salesMetrics.taxes || 0) : 0,
                            serviceCharges: i === 0 ? (salesMetrics.serviceCharges || 0) : 0,
                            orderCount: i === 0 ? salesMetrics.orders : 0,
                            guestCount: i === 0 ? salesMetrics.guests : 0,
                            totalHours: i === 0 ? (laborMetrics.hours || 0) : 0,
                            laborCost: i === 0 ? (laborMetrics.laborCost || 0) : 0,
                            laborPercentage: 0,
                            splh: 0,
                            uberSales: i === 0 ? (salesMetrics.uberSales || 0) : 0,
                            doordashSales: i === 0 ? (salesMetrics.doordashSales || 0) : 0,
                            grubhubSales: i === 0 ? (salesMetrics.grubhubSales || 0) : 0,
                            ebtCount: i === 0 ? (salesMetrics.ebtCount || 0) : 0,
                            ebtAmount: i === 0 ? (salesMetrics.ebtAmount || 0) : 0,
                            hourlySales: i === 0 ? (salesMetrics.hourlySales || {}) : {},
                            hourlyTickets: i === 0 ? (salesMetrics.hourlyTickets || {}) : {},
                            hourlyLabor: i === 0 ? (laborMetrics.hourlyLabor || {}) : {},
                            ...(hasError ? { hasError: true } : {}),
                            ...(laborHasError ? { laborHasError: true } : {})
                        })
                    }
                } else {
                    const [dy, dm, dd] = date.split('-').map(Number)
                    const dayDate = new Date(Date.UTC(dy, dm - 1, dd, 12, 0, 0))
                    let pStart = date
                    let pEnd = date
                    if (options.groupBy === 'week') {
                        const dow = dayDate.getUTCDay()
                        const monOffset = dow === 0 ? -6 : 1 - dow
                        const mon = new Date(Date.UTC(dy, dm - 1, dd + monOffset))
                        const sun = new Date(Date.UTC(dy, dm - 1, dd + monOffset + 6))
                        pStart = mon.toISOString().split('T')[0]
                        pEnd = sun.toISOString().split('T')[0]
                    } else if (options.groupBy === 'month') {
                        const lastDay = new Date(Date.UTC(dy, dm, 0)).getUTCDate()
                        const ms = `${dy}-${String(dm).padStart(2, '0')}`
                        pStart = `${ms}-01`; pEnd = `${ms}-${String(lastDay).padStart(2, '0')}`;
                    }

                    let existing = rows.find(r => r.storeId === store.id && r.periodStart === pStart)
                    if (!existing) {
                        existing = {
                            storeId: store.id,
                            storeName: store.name,
                            periodStart: pStart,
                            periodEnd: pEnd,
                            netSales: 0,
                            grossSales: 0,
                            discounts: 0,
                            tips: 0,
                            taxes: 0,
                            serviceCharges: 0,
                            orderCount: 0,
                            guestCount: 0,
                            totalHours: 0,
                            laborCost: 0,
                            laborPercentage: 0,
                            splh: 0,
                            uberSales: 0,
                            doordashSales: 0,
                            grubhubSales: 0,
                            ebtCount: 0,
                            ebtAmount: 0,
                            hourlySales: {},
                            hourlyTickets: {},
                            hourlyLabor: {}
                        }
                        rows.push(existing)
                    }

                    existing.netSales += salesMetrics.netSales
                    existing.grossSales += (salesMetrics.grossSales || 0)
                    existing.discounts += (salesMetrics.discounts || 0)
                    existing.tips += (salesMetrics.tips || 0)
                    existing.taxes += (salesMetrics.taxes || 0)
                    existing.serviceCharges += (salesMetrics.serviceCharges || 0)
                    existing.orderCount += salesMetrics.orders
                    existing.guestCount += salesMetrics.guests
                    existing.totalHours += (laborMetrics.hours || 0)
                    existing.laborCost += (laborMetrics.laborCost || 0)
                    existing.uberSales = (existing.uberSales || 0) + (salesMetrics.uberSales || 0)
                    existing.doordashSales = (existing.doordashSales || 0) + (salesMetrics.doordashSales || 0)
                    existing.grubhubSales = (existing.grubhubSales || 0) + (salesMetrics.grubhubSales || 0)
                    existing.ebtCount = (existing.ebtCount || 0) + (salesMetrics.ebtCount || 0)
                    existing.ebtAmount = (existing.ebtAmount || 0) + (salesMetrics.ebtAmount || 0)
                    // Merge Hourly Sales
                    const hSales = salesMetrics.hourlySales || {}
                    existing.hourlySales = existing.hourlySales || {}
                    for (let h = 0; h < 24; h++) {
                        existing.hourlySales[h] = (existing.hourlySales[h] || 0) + (hSales[h] || 0)
                    }

                    const hTickets = salesMetrics.hourlyTickets || {}
                    existing.hourlyTickets = existing.hourlyTickets || {}
                    for (let h = 0; h < 24; h++) {
                        existing.hourlyTickets[h] = (existing.hourlyTickets[h] || 0) + (hTickets[h] || 0)
                    }

                    const hLabor = laborMetrics.hourlyLabor || {}
                    existing.hourlyLabor = existing.hourlyLabor || {}
                    for (let h = 0; h < 24; h++) {
                        existing.hourlyLabor[h] = (existing.hourlyLabor[h] || 0) + (hLabor[h] || 0)
                    }

                    if (hasError) {
                        existing.hasError = true
                    }
                    if (laborHasError) {
                        existing.laborHasError = true
                    }
                }
            }

            // Final Calculations
            rows.forEach(r => {
                r.laborPercentage = r.netSales > 0 ? (r.laborCost / r.netSales) * 100 : 0
                r.splh = r.totalHours > 0 ? r.netSales / r.totalHours : 0

                // Format to 2 decimal places for financial accuracy
                r.netSales = Number(r.netSales.toFixed(2))
                r.grossSales = Number((r.grossSales || 0).toFixed(2))
                r.discounts = Number((r.discounts || 0).toFixed(2))
                r.tips = Number((r.tips || 0).toFixed(2))
                r.taxes = Number((r.taxes || 0).toFixed(2))
                r.serviceCharges = Number((r.serviceCharges || 0).toFixed(2))

                r.laborCost = Number(r.laborCost.toFixed(2))

                r.totalHours = Number(r.totalHours.toFixed(2))
                r.laborPercentage = Number(r.laborPercentage.toFixed(1))
                r.splh = Number(r.splh.toFixed(2))
            })

            // DEBUG: Log the periodStart values being returned
            const uniquePeriods = [...new Set(rows.map(r => r.periodStart))].sort()
            console.log('📊 PERIOD START DEBUG:', {
                totalRows: rows.length,
                uniquePeriods: uniquePeriods.length,
                first: uniquePeriods[0],
                last: uniquePeriods[uniquePeriods.length - 1]
            })

            return { rows, connectionError: connectionError || undefined }
        } catch (err: any) {
            logDebug("CRASH PROCESSING DATA:", err.message + (err.stack ? err.stack : ''))
            throw err
        }
    } catch (outerErr: any) {
        logDebug("OUTER CATCH ERROR:", outerErr?.message || String(outerErr))
        if (outerErr instanceof SalesCacheReadError || outerErr?.name === 'SalesCacheReadError') {
            throw outerErr
        }
        return { rows: [], connectionError: outerErr?.message || 'Unknown error' }
    }
}

// --- HELPERS ---
export const getISOWeekInfo = (date: Date) => {
    const d = new Date(date)
    d.setHours(0, 0, 0, 0)
    d.setDate(d.getDate() + 4 - (d.getDay() || 7))
    const yearStart = new Date(d.getFullYear(), 0, 1)
    const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7)

    const day = date.getDay()
    const diff = date.getDate() - day + (day === 0 ? -6 : 1)
    const monday = new Date(date)
    monday.setDate(diff)
    const sunday = new Date(monday)
    sunday.setDate(monday.getDate() + 6)

    return {
        year: d.getFullYear(),
        week: weekNo,
        monday: monday.toISOString().split('T')[0],
        sunday: sunday.toISOString().split('T')[0]
    }
}

// MOCK STORE LIST (Fallback)
export const TOAST_STORES_MOCK = [
    { id: '80a1ec95-bc73-402e-8884-e5abbe9343e6', name: "Lynwood" },
    { id: '95866cfc-eeb8-4af9-9586-f78931e1ea04', name: "South Gate" },
    { id: '8685e942-3f07-403a-afb6-faec697cd2cb', name: "LA Central" },
    { id: '47256ade-2cd4-4073-9632-84567ad9e2c8', name: "Huntington Park" },
    { id: '5fbb58f5-283c-4ea4-9415-04100ee6978b', name: "Hollywood" },
    { id: 'b7f63b01-f089-4ad7-a346-afdb1803dc1a', name: "Downey" },
    { id: '42ed15a6-106b-466a-9076-1e8f72451f6b', name: "Norwalk" },
    { id: 'acf15327-54c8-4da4-8d0d-3ac0544dc422', name: "Rialto" },
    { id: '475bc112-187d-4b9c-884d-1f6a041698ce', name: "LA Broadway" },
    { id: '5f4a006e-9a6e-4bcf-b5bd-7f5e9d801a02', name: "West Covina" },
    { id: '9625621e-1b5e-48d7-87ae-7094fab5a4fd', name: "Slauson" },
    { id: '3c2d8251-c43c-43b8-8306-387e0a4ed7c2', name: "Santa Ana" },
    { id: '3a803939-eb13-4def-a1a4-462df8e90623', name: "La Puente" },
    { id: 'e0345b1f-d6d6-40b2-bd06-5f9f4fd944e8', name: "Azusa" },
    { id: 'a83901db-2431-4283-834e-9502a2ba4b3b', name: "Bell" },
]
// --- CONFIGURATION ---
export async function getSalesCategories(storeGuid: string): Promise<Map<string, string>> {
    const token = await getAuthToken()
    if (!token) return new Map()

    try {
        const url = `${TOAST_API_HOST}/config/v2/salesCategories?pageSize=1000` // Assuming < 1000 categories
        const res = await fetch(url, {
            signal: AbortSignal.timeout(TOAST_FETCH_TIMEOUT_MS),
            headers: {
                'Authorization': `Bearer ${token}`,
                'Toast-Restaurant-External-ID': storeGuid
            }
        })

        if (!res.ok) {
            console.error(`Failed to fetch sales categories: ${res.status} ${res.statusText}`)
            return new Map()
        }

        const data = await res.json()
        const map = new Map<string, string>()

        if (Array.isArray(data)) {
            data.forEach((cat: any) => {
                if (cat.guid && cat.name) {
                    map.set(cat.guid, cat.name)
                }
            })
        }
        return map

    } catch (e) {
        console.error("Error fetching sales categories:", e)
        return new Map()
    }
}

const diningOptionsCache = new Map<string, { expiresAt: number; map: Map<string, string> }>()
const diningOptionsInFlight = new Map<string, Promise<Map<string, string>>>()
const DINING_OPTIONS_TTL_MS = 15 * 60 * 1000 // 15 min cache (diningOptions casi nunca cambia)

export async function getDiningOptions(storeGuid: string): Promise<Map<string, string>> {
    const cached = diningOptionsCache.get(storeGuid)
    if (cached && cached.expiresAt > Date.now()) {
        return new Map(cached.map)
    }

    const existingPromise = diningOptionsInFlight.get(storeGuid)
    if (existingPromise) {
        return new Map(await existingPromise)
    }

    const fetchPromise = (async () => {
        const token = await getAuthToken()
        if (!token) return new Map<string, string>()

        try {
            const url = `${TOAST_API_HOST}/config/v2/diningOptions`
            const res = await fetch(url, {
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Toast-Restaurant-External-ID': storeGuid
                },
                signal: AbortSignal.timeout(15_000)
            })

            if (!res.ok) {
                console.error(`Failed to fetch dining options: ${res.status} ${res.statusText}`)
                return new Map<string, string>()
            }

            const data = await res.json()
            const map = new Map<string, string>()

            if (Array.isArray(data)) {
                data.forEach((do_opt: any) => {
                    if (do_opt.guid && do_opt.name) {
                        map.set(do_opt.guid, do_opt.name)
                    }
                })
            }
            if (map.size > 0) {
                diningOptionsCache.set(storeGuid, { expiresAt: Date.now() + DINING_OPTIONS_TTL_MS, map })
            }
            return map

        } catch (e) {
            console.error("Error fetching dining options:", e)
            return new Map<string, string>()
        }
    })()

    diningOptionsInFlight.set(storeGuid, fetchPromise)
    try {
        return new Map(await fetchPromise)
    } finally {
        if (diningOptionsInFlight.get(storeGuid) === fetchPromise) {
            diningOptionsInFlight.delete(storeGuid)
        }
    }
}
