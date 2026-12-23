/**
 * @module lib/drive-thru-api
 * @description Central integration library for Drive-Thru (DT) data extraction, aggregation,
 * and synchronization from Toast API v2 Orders into Supabase DT-specific tables.
 * Provides functions for fetching DT orders, computing half-hour slot statistics,
 * building leaderboards, calculating ideal time percentiles, and a full sync pipeline.
 *
 * @businessRules
 * - **Detección Drive-Thru**: Una orden es Drive-Thru si el nombre de su dining option
 *   contiene la palabra "drive" (case-insensitive). Los GUIDs de dining options se resuelven
 *   dinámicamente usando el endpoint `/config/v2/diningOptions` porque cambian por tienda.
 * - **Umbrales de Velocidad (Speed of Service thresholds)**:
 *   🟢 Verde (Green)  = ≤210 segundos (3:30)
 *   🟡 Amarillo (Yellow) = 211–300 segundos (3:31–5:00)
 *   🔴 Rojo (Red)     = >300 segundos (>5:00)
 * - **Slots de Media Hora (Half-hour slots)**: El día laboral empieza a las 06:00 y termina
 *   a las 05:30 (48 slots). Cada slot se identifica como "HH:MM" (e.g., "06:00", "06:30").
 *   El slot_index empieza en 0 para "06:00" y termina en 47 para "05:30".
 * - **Día Laboral (Business Date)**: Empieza a las 6:00 AM y termina a las 5:59 AM del
 *   siguiente día calendario. Zona horaria: America/Los_Angeles.
 * - **Turno PM**: Inicia a las 5:00 PM (17:00).
 * - **Cálculo de Duración**: Primero intenta usar `order.duration` (en segundos, provisto
 *   por Toast). Si no existe, calcula `closedDate - openedDate` en segundos.
 * - **Net Sales DT (Protocolo Toast API Exacto — Fix 2026-12-22)**: Se calcula sobre los ítems
 *   (`selections`) igual que `toast-api.ts`: `Sum(sel.price) - Sum(tax si INCLUDED) - Sum(refunds) - Sum(checkDiscounts)`
 *   (respaldo `check.amount` solo si `selections` viene ausente). En Toast API v2 California (`NOT_INCLUDED`),
 *   `check.amount` YA es pre-tax — JAMÁS restar `check.taxAmount` de `check.amount` (antes subestimaba `-10.25%`).
 *
 * @dataFlow
 * - Toast API `/orders/v2/ordersBulk` → fetchDriveThruOrders() → DTOrder[]
 * - DTOrder[] → aggregateHalfHourStats() → DTHalfHourStats[]
 * - syncDriveThruData() → upsert dt_orders + dt_halfhour_stats en Supabase
 * - getLeaderboard() → consulta dt_orders/dt_halfhour_stats → LeaderboardEntry[]
 * - getIdealTime() → consulta dt_halfhour_stats (últimos 30 días) → percentiles
 *
 * @notes
 * - TOAST_GUID_MAP está replicado aquí (no importado de toast-api.ts) para evitar
 *   dependencias circulares y mantener este módulo autocontenido.
 * - Para operaciones server-side/cron se usa createClient con SUPABASE_SERVICE_ROLE_KEY
 *   (mismo patrón que sync-sales-today/route.ts), NO getSupabaseClient().
 * - El sync procesa tiendas secuencialmente con 1s de espera entre cada una para
 *   respetar los rate limits de Toast API.
 * - Logging usa el prefijo [DT-SYNC] para facilitar búsqueda en logs.
 * - **Cálculo KDS Prep Time (SOS)**: Las métricas de Speed of Service se calculan basándose en
 *   el tiempo de preparación de la KDS (desde que se manda el ticket a cocina con createdDate
 *   hasta que se le hace bump en pantalla con modifiedDate para selections listas).
 * - **Protección de Servidores (`server-db-protection.md`)**:
 *   * Reutiliza el singleton `supabaseAdmin` (cero `createClient()` por petición).
 *   * Cero `SELECT *` en `dt_orders`, `dt_halfhour_stats` y `sales_daily_cache`; paginación con `.order('id')` + `MAX_PAGES`.
 *   * `AbortSignal.timeout(20_000..25_000)` + tope `MAX_429_RETRIES = 4` en Toast API y presupuesto de tiempo (`deadlineMs`).
 *   * `UPSERT` atómico primero seguido de poda selectiva de huérfanos (cero `DELETE` + `INSERT` destructivo ante fallos de red).
 * - **Blindaje Backfill / Descuentos / Reembolsos (2026-12-23)**:
 *   * `orders.length === 0` NUNCA borra filas ya existentes en `dt_orders` o `dt_halfhour_stats` (log warning + fail-closed).
 *   * `appliedDiscounts` lee `d.discountAmount ?? d.amount`, omite `processingState === 'VOID'`, y **SOLO** resta si
 *     `checkItemNetSum - check.amount > 0.01` (jamás doble-resta descuentos prorrateados por Toast como Employee 50%,
 *     ej. `-$133.63/día` detectado en canary `#6 LA Central` `2026-12-21`).
 *   * Replica ajuste de `unlinkedRefunds` (`payments.refundAmount` > `checkItemRefunds + 0.01`, igual a `lib/toast-api.ts`)
 *     y alinea `if (check.voided || check.deleted) continue` en el cálculo de duración KDS.
 *   * `syncDriveThruData` soporta `storeIdFilter`, `dryRun` y retorna `summaryByStore` para backfill seguro 1 tienda-día/vez.
 *   * *(Nota pendiente: `lib/toast-api.ts:919` también lee `d.amount` sin guardia `discountAmount`; no modificado aquí).*
 */

import { getAuthToken } from '@/lib/toast-api'
import { supabaseAdmin } from '@/lib/supabase'

// ============================================================================
// CONFIGURATION & CONSTANTS
// ============================================================================

const TOAST_API_HOST = process.env.TOAST_API_HOST || 'https://ws-api.toasttab.com'

/**
 * Speed of Service thresholds in seconds.
 * 🟢 green: ≤210s (3:30)  |  🟡 yellow: 211–300s (5:00)  |  🔴 red: >300s
 */
export const DT_THRESHOLDS = { green: 210, yellow: 300 } as const

/**
 * TOAST_GUID_MAP — Replicated from toast-api.ts to avoid circular dependencies.
 * Maps Toast restaurant GUID → clean store name.
 */
const TOAST_GUID_MAP: Record<string, string> = {
    'acf15327-54c8-4da4-8d0d-3ac0544dc422': 'Rialto',
    'e0345b1f-d6d6-40b2-bd06-5f9f4fd944e8': 'Azusa',
    '42ed15a6-106b-466a-9076-1e8f72451f6b': 'Norwalk',
    'b7f63b01-f089-4ad7-a346-afdb1803dc1a': 'Downey',
    '475bc112-187d-4b9c-884d-1f6a041698ce': 'LA Broadway',
    'a83901db-2431-4283-834e-9502a2ba4b3b': 'Bell',
    '5fbb58f5-283c-4ea4-9415-04100ee6978b': 'Hollywood',
    '47256ade-2cd4-4073-9632-84567ad9e2c8': 'Huntington Park',
    '8685e942-3f07-403a-afb6-faec697cd2cb': 'LA Central',
    '3a803939-eb13-4def-a1a4-462df8e90623': 'La Puente',
    '80a1ec95-bc73-402e-8884-e5abbe9343e6': 'Lynwood',
    '3c2d8251-c43c-43b8-8306-387e0a4ed7c2': 'Santa Ana',
    '9625621e-1b5e-48d7-87ae-7094fab5a4fd': 'Slauson',
    '95866cfc-eeb8-4af9-9586-f78931e1ea04': 'South Gate',
    '5f4a006e-9a6e-4bcf-b5bd-7f5e9d801a02': 'West Covina'
}

/**
 * HALF_HOUR_SLOTS — All 48 half-hour slots in a 24h business day starting at 06:00.
 * Index 0 = "06:00", index 1 = "06:30", ..., index 47 = "05:30".
 */
export const HALF_HOUR_SLOTS: string[] = (() => {
    const slots: string[] = []
    // Start at 06:00, go through 24 hours (48 half-hour slots)
    for (let i = 0; i < 48; i++) {
        // Raw hour offset from 06:00
        const totalMinutes = (6 * 60) + (i * 30)
        const hour = Math.floor(totalMinutes / 60) % 24
        const minute = totalMinutes % 60
        slots.push(
            `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
        )
    }
    return slots
})()

// ============================================================================
// INTERFACES
// ============================================================================

/** Represents a single Drive-Thru order extracted from Toast */
export interface DTOrder {
    id?: string
    store_id: string
    store_name: string
    business_date: string
    order_guid: string
    order_number: string | null
    opened_at: string
    closed_at: string | null
    duration_seconds: number | null
    half_hour_slot: string
    hour: number
    net_sales: number
}

/** Aggregated stats for a single half-hour slot at a specific store/date */
export interface DTHalfHourStats {
    store_id: string
    store_name: string
    business_date: string
    slot: string
    slot_index: number
    order_count: number
    avg_duration_sec: number
    min_duration_sec: number | null
    max_duration_sec: number | null
    min_order_number: string | null
    max_order_number: string | null
    cars_per_hour_rate: number
    total_sales: number
}

/** A single entry in the store leaderboard ranked by average DT speed */
export interface LeaderboardEntry {
    store_id: string
    store_name: string
    avg_duration_sec: number
    order_count: number
    fastest_order: { number: string | null; duration: number } | null
    slowest_order: { number: string | null; duration: number } | null
    color: 'green' | 'yellow' | 'red'
    rank: number
    trend?: 'up' | 'down' | 'same'
}

// ============================================================================
// HELPER: Server-side Supabase Client
// ============================================================================

/**
 * Returns the shared server-side Supabase singleton client (`service_role`).
 * Avoids instantiating a new `createClient()` per request (`server-db-protection.md`).
 */
function getServerSupabase() {
    return supabaseAdmin
}

// ============================================================================
// BUSINESS DAY, SHIFT & DATE GUARDRAIL HELPERS (America/Los_Angeles)
// ============================================================================

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export const DT_MAX_RANGE_DAYS = {
    stats: 95,
    reports: 95,
    leaderboard: 95,
    lookup: 65,
} as const

/** Validates strict YYYY-MM-DD format and real calendar existence. */
export function isValidIsoDate(value: unknown): value is string {
    if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false
    const [y, m, d] = value.split('-').map(Number)
    const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0))
    return (
        dt.getUTCFullYear() === y &&
        dt.getUTCMonth() === m - 1 &&
        dt.getUTCDate() === d
    )
}

/** Shifts a YYYY-MM-DD calendar date by `deltaDays` using DST-immune UTC noon math. */
export function shiftIsoDateDays(isoDate: string, deltaDays: number): string {
    const [y, m, d] = isoDate.split('-').map(Number)
    const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0))
    dt.setUTCDate(dt.getUTCDate() + deltaDays)
    return dt.toISOString().slice(0, 10)
}

function extractLaDateParts(input: Date | string | number = new Date()): {
    valid: boolean
    year: number
    month: number
    day: number
    hour: number
    minute: number
} {
    const d = input instanceof Date ? input : new Date(input)
    if (!Number.isFinite(d.getTime())) {
        return { valid: false, year: 1970, month: 1, day: 1, hour: 6, minute: 0 }
    }
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    }).formatToParts(d)
    const get = (type: string) => parts.find(p => p.type === type)?.value || '0'
    const rawHour = parseInt(get('hour'), 10)
    return {
        valid: true,
        year: parseInt(get('year'), 10),
        month: parseInt(get('month'), 10),
        day: parseInt(get('day'), 10),
        hour: rawHour === 24 ? 0 : rawHour,
        minute: parseInt(get('minute'), 10),
    }
}

/**
 * Computes the Tacos Gavilan business date (`YYYY-MM-DD`) in `America/Los_Angeles`.
 * Business day runs from `06:00 AM` to `05:59 AM` of the next calendar day.
 */
export function getLABusinessDateForTimestamp(input: Date | string | number = new Date()): string {
    const p = extractLaDateParts(input)
    if (!p.valid) return new Date().toISOString().slice(0, 10)
    const utcNoon = new Date(Date.UTC(p.year, p.month - 1, p.day, 12, 0, 0))
    if (p.hour < 6) {
        utcNoon.setUTCDate(utcNoon.getUTCDate() - 1)
    }
    return utcNoon.toISOString().slice(0, 10)
}

/**
 * Computes the Tacos Gavilan shift (`AM` vs `PM`) in `America/Los_Angeles`.
 * - `AM`: `06:00 AM` – `04:59 PM` (`06:00..16:59`)
 * - `PM`: `05:00 PM` – `05:59 AM` (`17:00..23:59` and `00:00..05:59`)
 */
export function getLAShiftPeriodForTimestamp(input: Date | string | number = new Date()): 'AM' | 'PM' {
    const p = extractLaDateParts(input)
    if (!p.valid) return 'AM'
    return p.hour >= 6 && p.hour < 17 ? 'AM' : 'PM'
}

/**
 * Validates `startDate..endDate` inclusive range against `maxDays` (`server-db-protection.md` Law 3).
 */
export function validateDateRangeMaxDays(
    startDate: string,
    endDate: string,
    maxDays: number
): { ok: true; days: number } | { ok: false; error: string } {
    if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate)) {
        return { ok: false, error: 'Invalid date format. Expected valid YYYY-MM-DD for startDate and endDate.' }
    }
    if (startDate > endDate) {
        return { ok: false, error: 'Invalid date range: startDate must be less than or equal to endDate.' }
    }
    const [sy, sm, sd] = startDate.split('-').map(Number)
    const [ey, em, ed] = endDate.split('-').map(Number)
    const startUtc = Date.UTC(sy, sm - 1, sd, 12, 0, 0)
    const endUtc = Date.UTC(ey, em - 1, ed, 12, 0, 0)
    const days = Math.round((endUtc - startUtc) / 86_400_000) + 1
    if (days > maxDays) {
        return {
            ok: false,
            error: `Date range of ${days} days exceeds maximum allowed limit of ${maxDays} days.`,
        }
    }
    return { ok: true, days }
}

/**
 * Blocks `skipCache=true` abuse over multi-day ranges or all-store scans (`server-db-protection.md` Law 3).
 */
export function isMassSkipCacheRequested(
    searchParams: Pick<URLSearchParams, 'get'>,
    context: { isMultiDay?: boolean; isAllStores?: boolean } = {}
): boolean {
    const raw = (searchParams.get('skipCache') || '').trim().toLowerCase()
    const requested = raw === 'true' || raw === '1'
    if (!requested) return false
    return Boolean(context.isMultiDay || context.isAllStores)
}

// ============================================================================
// HELPER: getDiningOptionsMap (local copy)
// ============================================================================

/**
 * Fetches the dining options configuration for a specific Toast restaurant.
 * Maps dining option GUID → name (e.g., "Drive Thru", "Dine In", etc.)
 * Needed because Toast GUIDs change per store/instance.
 *
 * @param token - Toast API Bearer token
 * @param storeId - Toast restaurant external GUID
 * @returns Record<guid, name>
 */
async function getDiningOptionsMap(token: string, storeId: string): Promise<Record<string, string>> {
    const url = new URL(`${TOAST_API_HOST}/config/v2/diningOptions`)
    for (let attempt = 0; attempt <= 2; attempt++) {
        try {
            const res = await fetch(url.toString(), {
                signal: AbortSignal.timeout(20_000),
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Toast-Restaurant-External-ID': storeId
                }
            })
            if (res.status === 429 && attempt < 2) {
                await new Promise(r => setTimeout(r, 2500 * (attempt + 1)))
                continue
            }
            if (!res.ok) return {}
            const data = await res.json()
            const map: Record<string, string> = {}
            if (Array.isArray(data)) {
                data.forEach((opt: any) => {
                    if (opt.guid && opt.name) map[opt.guid] = opt.name
                })
            }
            return map
        } catch {
            return {}
        }
    }
    return {}
}

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

/**
 * Returns the color code for a given duration based on DT speed thresholds.
 * 🟢 ≤210s  |  🟡 211-300s  |  🔴 >300s
 *
 * @param seconds - Duration in seconds
 * @returns 'green' | 'yellow' | 'red'
 */
export function getColorForDuration(seconds: number): 'green' | 'yellow' | 'red' {
    if (!Number.isFinite(seconds)) return 'red'
    if (seconds <= DT_THRESHOLDS.green) return 'green'
    if (seconds <= DT_THRESHOLDS.yellow) return 'yellow'
    return 'red'
}

/**
 * Formats a duration in seconds to "M:SS" format.
 * Example: 210 → "3:30", 65 → "1:05", 300 → "5:00"
 *
 * @param seconds - Duration in seconds (must be >= 0)
 * @returns Formatted string "M:SS"
 */
export function formatDuration(seconds: number): string {
    const safeSeconds = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0
    const mins = Math.floor(safeSeconds / 60)
    const secs = safeSeconds % 60
    return `${mins}:${String(secs).padStart(2, '0')}`
}

/**
 * Converts an ISO timestamp to its half-hour slot, hour, and slot index
 * using the America/Los_Angeles timezone.
 *
 * The slot_index starts at 0 for "06:00" and ends at 47 for "05:30".
 * Hours before 06:00 belong to the previous business day but still get a
 * valid slot (indices 36–47 for 00:00–05:30).
 *
 * @param timestamp - ISO 8601 date-time string
 * @returns { slot: "HH:MM", hour: number (0-23), slotIndex: number (0-47) }
 */
export function calculateHalfHourSlot(timestamp: string): { slot: string; hour: number; slotIndex: number } {
    const p = extractLaDateParts(timestamp)
    if (!p.valid) {
        return { slot: '06:00', hour: 6, slotIndex: 0 }
    }

    const hour = p.hour
    const halfHour = p.minute < 30 ? 0 : 30
    const slot = `${String(hour).padStart(2, '0')}:${String(halfHour).padStart(2, '0')}`

    // Calculate slot_index relative to 06:00 start
    // 06:00 = index 0, 06:30 = index 1, ..., 05:30 = index 47
    const totalMinutesSince6 = ((hour - 6 + 24) % 24) * 60 + halfHour
    const slotIndex = Math.floor(totalMinutesSince6 / 30)

    return { slot, hour, slotIndex }
}

// ============================================================================
// DATA FETCHING
// ============================================================================

/**
 * Calcula Net Sales exactos (USD pre-tax) de una orden Toast Drive-Thru siguiendo la fórmula oficial de
 * `lib/toast-api.ts` sobre `selections`: `Sum(sel.price) - Sum(tax si INCLUDED) - Sum(itemRefunds) - Sum(checkDiscounts)`.
 * Si el payload no trajera precios en `selections`, cae de respaldo a `check.amount` (que en California Toast API v2
 * YA es pre-tax — jamás restar `check.taxAmount` porque subestimaría `-10.25%`).
 */
export function computeDriveThruOrderNetSales(order: any): number {
    if (!order?.checks || !Array.isArray(order.checks)) return 0
    let netSales = 0
    for (const check of order.checks) {
        if (check?.voided || check?.deleted) continue
        const sels = Array.isArray(check.selections) ? check.selections : []
        const hasPricedSelections = sels.some((s: any) => !s?.voided && typeof s?.price === 'number')
        if (hasPricedSelections) {
            let checkItemNetSum = 0
            let checkItemRefunds = 0
            for (const sel of sels) {
                if (sel?.voided) continue
                const isGiftCard = Boolean(sel?.toastGiftCard) || String(sel?.displayName || '').toLowerCase().includes('gift card')
                if (sel?.deferred && !isGiftCard) continue
                if (isGiftCard) continue
                let itemPrice = Number(sel?.price ?? 0)
                if (!Number.isFinite(itemPrice)) continue
                if (sel?.taxInclusion === 'INCLUDED') {
                    const selTax = Number(sel?.tax ?? 0)
                    if (Number.isFinite(selTax)) itemPrice -= selTax
                }
                checkItemNetSum += itemPrice
                const itemRefund = Number(sel?.refundDetails?.refundAmount ?? 0)
                if (Number.isFinite(itemRefund) && itemRefund > 0) checkItemRefunds += itemRefund
            }
            let checkNet = checkItemNetSum - checkItemRefunds

            // Candado 2 (2026-12-23): Toast CA ya prorratea `appliedDiscounts` dentro de `sel.price`.
            // Leer `discountAmount ?? amount`, ignorar VOID, y SOLO restar si `checkItemNetSum - check.amount > 0.01`.
            const checkAmountNum = Number(check?.amount)
            if (Number.isFinite(checkAmountNum) && checkItemNetSum - checkAmountNum > 0.01 && Array.isArray(check.appliedDiscounts)) {
                let checkLevelDisc = 0
                for (const d of check.appliedDiscounts) {
                    if (String(d?.processingState || '').toUpperCase() === 'VOID') continue
                    const dAmt = Number(d?.discountAmount ?? d?.amount ?? 0)
                    if (Number.isFinite(dAmt) && dAmt > 0) checkLevelDisc += dAmt
                }
                if (checkLevelDisc > 0) {
                    checkNet -= Math.min(checkLevelDisc, checkItemNetSum - checkAmountNum)
                }
            }

            // Candado 3 (2026-12-23): Reembolsos de pago no ligados a ítems (unlinkedRefunds, igual que lib/toast-api.ts).
            let paymentRefunds = 0
            if (Array.isArray(check.payments)) {
                for (const p of check.payments) {
                    if (p?.voided || String(p?.paymentStatus || '').toUpperCase() === 'VOIDED') continue
                    const pr = Number(p?.refundAmount ?? 0)
                    if (Number.isFinite(pr) && pr > 0) paymentRefunds += pr
                }
            }
            if (paymentRefunds > checkItemRefunds + 0.01) {
                checkNet -= paymentRefunds - checkItemRefunds
            }

            netSales += checkNet
        } else {
            const amount = Number(check?.amount ?? 0)
            if (Number.isFinite(amount)) netSales += amount
        }
    }
    return Math.round(netSales * 100) / 100
}

/**
 * Fetches all Drive-Thru orders from Toast API for a specific store and business date.
 *
 * Process:
 * 1. Authenticates via getAuthToken()
 * 2. Fetches dining options map to identify DT dining option by name containing "drive"
 * 3. Paginates through /orders/v2/ordersBulk with pageSize=100
 * 4. Filters for non-voided orders with DT dining option
 * 5. Calculates duration (order.duration or closedDate - openedDate fallback)
 * 6. Calculates net_sales using Toast selections formula (Sum(sel.price) - tax if INCLUDED - refunds - checkDiscounts; fallback check.amount, NEVER amount - taxAmount)
 *
 * @param storeId - Toast restaurant external GUID
 * @param storeName - Clean store name for display
 * @param businessDate - Date in YYYY-MM-DD format
 * @returns Array of DTOrder objects
 */
async function fetchDriveThruOrdersInternal(
    storeId: string,
    storeName: string,
    businessDate: string
): Promise<{ orders: DTOrder[]; fetchFailed: boolean; failureReason?: string }> {
    const token = await getAuthToken()
    if (!token) {
        console.error('[DT-SYNC] Failed to obtain auth token')
        return { orders: [], fetchFailed: true, failureReason: 'Failed to obtain Toast auth token' }
    }

    // Fetch dining options map to resolve DT dining option name dynamically
    const diningOptionsMap = await getDiningOptionsMap(token, storeId)

    const orders: DTOrder[] = []
    let page = 1
    const pageSize = 100
    const MAX_TOAST_PAGES = 50
    const MAX_429_RETRIES = 4
    let rateLimitRetries = 0
    let hasMore = true
    let fetchFailed = false
    let failureReason: string | undefined

    // Format date YYYY-MM-DD → YYYYMMDD for Toast API
    const formattedDate = businessDate.replace(/-/g, '')

    const fields = [
        'openedDate',
        'closedDate',
        'duration',
        'voided',
        'diningOption',
        'displayNumber',
        'checks.voided',
        'checks.deleted',
        'checks.diningOption',
        'checks.amount',
        'checks.taxAmount',
        'checks.appliedDiscounts.amount',
        'checks.appliedDiscounts.discountAmount',
        'checks.appliedDiscounts.processingState',
        'checks.payments.refundAmount',
        'checks.payments.voided',
        'checks.payments.paymentStatus',
        'checks.selections.createdDate',
        'checks.selections.modifiedDate',
        'checks.selections.voided',
        'checks.selections.deferred',
        'checks.selections.price',
        'checks.selections.tax',
        'checks.selections.taxInclusion',
        'checks.selections.refundDetails',
        'checks.selections.toastGiftCard',
        'checks.selections.displayName'
    ].join(',')

    while (hasMore && page <= MAX_TOAST_PAGES) {
        const url = new URL(`${TOAST_API_HOST}/orders/v2/ordersBulk`)
        url.searchParams.append('businessDate', formattedDate)
        url.searchParams.append('pageSize', String(pageSize))
        url.searchParams.append('page', String(page))
        url.searchParams.append('fields', fields)

        try {
            const res = await fetch(url.toString(), {
                signal: AbortSignal.timeout(25_000),
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Toast-Restaurant-External-ID': storeId
                }
            })

            if (!res.ok) {
                if (res.status === 429) {
                    if (rateLimitRetries < MAX_429_RETRIES) {
                        rateLimitRetries++
                        console.warn(`[DT-SYNC] Rate limited (${rateLimitRetries}/${MAX_429_RETRIES}) on page ${page} for ${storeName}, waiting 5s...`)
                        await new Promise(r => setTimeout(r, 5000))
                        continue
                    }
                    fetchFailed = true
                    failureReason = `Toast API 429 rate limit exceeded after ${MAX_429_RETRIES} retries on page ${page}`
                    console.error(`[DT-SYNC] ${storeName}: ${failureReason}`)
                    break
                }
                const errTxt = await res.text().catch(() => 'No body')
                fetchFailed = true
                failureReason = `Toast API HTTP ${res.status}: ${errTxt.slice(0, 180)}`
                console.error(`[DT-SYNC] Toast API error ${res.status} for ${storeName}: ${errTxt}`)
                break
            }

            rateLimitRetries = 0
            const data = await res.json()
            const rawOrders = Array.isArray(data) ? data : []

            for (const order of rawOrders) {
                // Skip voided orders
                if (order.voided) continue

                // Resolve dining option name dynamically via getDiningOptionsMap (never hardcode GUIDs)
                const checkOpt = Array.isArray(order.checks) ? order.checks[0]?.diningOption : undefined
                const diningOptionName =
                    order.diningOption?.name ||
                    (order.diningOption?.guid ? diningOptionsMap[order.diningOption.guid] : '') ||
                    checkOpt?.name ||
                    (checkOpt?.guid ? diningOptionsMap[checkOpt.guid] : '') ||
                    ''

                // Only keep Drive-Thru orders
                if (!diningOptionName.toLowerCase().includes('drive')) continue

                // --- Calculate duration_seconds using KDS kitchen screen timestamps ---
                const selections: any[] = []
                if (order.checks && Array.isArray(order.checks)) {
                    for (const check of order.checks) {
                        if (check.voided || check.deleted) continue
                        if (check.selections && Array.isArray(check.selections)) {
                            for (const sel of check.selections) {
                                if (sel.voided) continue
                                selections.push(sel)
                            }
                        }
                    }
                }

                let durationSeconds: number | null = null
                let kdsOpenedAt: string | null = null
                let kdsClosedAt: string | null = null

                if (selections.length > 0) {
                    const createdTimes = selections
                        .map(s => s.createdDate ? new Date(s.createdDate).getTime() : NaN)
                        .filter(t => !isNaN(t))
                    const modifiedTimes = selections
                        .map(s => s.modifiedDate ? new Date(s.modifiedDate).getTime() : NaN)
                        .filter(t => !isNaN(t))

                    if (createdTimes.length > 0 && modifiedTimes.length > 0) {
                        const minCreated = Math.min(...createdTimes)
                        const maxModified = Math.max(...modifiedTimes)

                        if (maxModified >= minCreated) {
                            durationSeconds = Math.floor((maxModified - minCreated) / 1000)
                            kdsOpenedAt = new Date(minCreated).toISOString()
                            kdsClosedAt = new Date(maxModified).toISOString()
                        }
                    }
                }

                // Fallback to POS timestamps if KDS data is missing or invalid
                if (durationSeconds === null) {
                    if (typeof order.duration === 'number' && order.duration > 0) {
                        durationSeconds = order.duration
                    } else if (order.openedDate && order.closedDate) {
                        const diffMs = new Date(order.closedDate).getTime() - new Date(order.openedDate).getTime()
                        if (diffMs > 0) {
                            durationSeconds = Math.floor(diffMs / 1000)
                        }
                    }
                    kdsOpenedAt = order.openedDate || null
                    kdsClosedAt = order.closedDate || null
                }

                // Skip order if duration is null, or if it is an outlier (under 15s or over 15 min / 900s)
                if (durationSeconds === null) continue
                if (durationSeconds < 15 || durationSeconds > 900) {
                    continue
                }

                // --- Calculate net_sales using official Toast selections formula (exact match with toast-api.ts; ZERO double-tax subtraction!) ---
                const netSales = computeDriveThruOrderNetSales(order)

                // --- Determine half_hour_slot based on KDS kitchen start time ---
                const openedAt = kdsOpenedAt || order.openedDate || ''
                const { slot, hour } = openedAt
                    ? calculateHalfHourSlot(openedAt)
                    : { slot: '06:00', hour: 6 }

                // --- Build DTOrder ---
                orders.push({
                    store_id: storeId,
                    store_name: storeName,
                    business_date: businessDate,
                    order_guid: order.guid || `${storeId}-${page}-${orders.length}`,
                    order_number: order.displayNumber ? String(order.displayNumber) : null,
                    opened_at: openedAt,
                    closed_at: kdsClosedAt || order.closedDate || null,
                    duration_seconds: durationSeconds,
                    half_hour_slot: slot,
                    hour,
                    net_sales: Math.round(netSales * 100) / 100
                })
            }

            // Pagination control
            if (rawOrders.length < pageSize) {
                hasMore = false
            } else {
                page++
            }
        } catch (err: any) {
            fetchFailed = true
            if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
                failureReason = `Timeout fetching Toast page ${page}`
                console.error(`[DT-SYNC] Timeout fetching page ${page} for ${storeName}`)
                break
            }
            failureReason = err?.message || 'Toast fetch network error'
            console.error(`[DT-SYNC] Fetch error for ${storeName} page ${page}:`, err?.message)
            break
        }
    }

    console.log(`[DT-SYNC] ${storeName}: fetched ${orders.length} DT orders for ${businessDate}${fetchFailed ? ` (partial/failed: ${failureReason})` : ''}`)
    return { orders, fetchFailed, failureReason }
}

export async function fetchDriveThruOrders(
    storeId: string,
    storeName: string,
    businessDate: string
): Promise<DTOrder[]> {
    const res = await fetchDriveThruOrdersInternal(storeId, storeName, businessDate)
    return res.orders
}

// ============================================================================
// AGGREGATION
// ============================================================================

/**
 * Aggregates DTOrder[] into half-hour slot statistics.
 *
 * For each slot that has at least 1 order, calculates:
 * - order_count, avg_duration_sec, min/max_duration_sec
 * - min/max_order_number (for ticket range display)
 * - cars_per_hour_rate (count × 2, since each slot is 30 minutes)
 * - total_sales
 *
 * @param orders - Array of DTOrder for a single store/date
 * @param storeId - Toast restaurant GUID
 * @param storeName - Clean store name
 * @param businessDate - YYYY-MM-DD
 * @returns Array of DTHalfHourStats (only slots with ≥1 order)
 */
export function aggregateHalfHourStats(
    orders: DTOrder[],
    storeId: string,
    storeName: string,
    businessDate: string
): DTHalfHourStats[] {
    // Group orders by half_hour_slot
    const slotGroups: Record<string, DTOrder[]> = {}
    for (const order of orders) {
        if (!slotGroups[order.half_hour_slot]) {
            slotGroups[order.half_hour_slot] = []
        }
        slotGroups[order.half_hour_slot].push(order)
    }

    const stats: DTHalfHourStats[] = []

    for (const [slot, slotOrders] of Object.entries(slotGroups)) {
        if (slotOrders.length === 0) continue

        // Collect durations (only non-null finite positives)
        const durations = slotOrders
            .map(o => o.duration_seconds)
            .filter((d): d is number => typeof d === 'number' && Number.isFinite(d) && d > 0)

        const avgDuration = durations.length > 0
            ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
            : 0

        const minDuration = durations.length > 0 ? Math.min(...durations) : null
        const maxDuration = durations.length > 0 ? Math.max(...durations) : null

        // Order numbers for min/max display (numeric-aware sort so "100" > "20")
        const orderNumbers = slotOrders
            .map(o => o.order_number)
            .filter((n): n is string => typeof n === 'string' && n.length > 0)
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))

        const minOrderNumber = orderNumbers.length > 0 ? orderNumbers[0] : null
        const maxOrderNumber = orderNumbers.length > 0 ? orderNumbers[orderNumbers.length - 1] : null

        // Total sales (guard against NaN)
        const totalSales = Math.round(
            slotOrders.reduce((sum, o) => sum + (Number.isFinite(o.net_sales) ? o.net_sales : 0), 0) * 100
        ) / 100

        // Slot index (0-based from 06:00)
        const slotIndex = HALF_HOUR_SLOTS.indexOf(slot)

        stats.push({
            store_id: storeId,
            store_name: storeName,
            business_date: businessDate,
            slot,
            slot_index: slotIndex >= 0 ? slotIndex : 0,
            order_count: slotOrders.length,
            avg_duration_sec: avgDuration,
            min_duration_sec: minDuration,
            max_duration_sec: maxDuration,
            min_order_number: minOrderNumber,
            max_order_number: maxOrderNumber,
            cars_per_hour_rate: slotOrders.length * 2, // 30min slot → ×2 for hourly rate
            total_sales: totalSales
        })
    }

    // Sort by slot_index for chronological order
    stats.sort((a, b) => a.slot_index - b.slot_index)
    return stats
}

// ============================================================================
// STORE DISCOVERY
// ============================================================================

/**
 * Gets the list of stores that have Drive-Thru capability.
 *
 * Strategy:
 * 1. Query Supabase `stores` table for rows where has_drive_thru = true
 * 2. Fallback: if has_drive_thru column doesn't exist or returns empty,
 *    uses the full TOAST_GUID_MAP as fallback (all 15 stores)
 *
 * @returns Array of { store_id (Toast GUID), store_name }
 */
export async function getDTStores(): Promise<{ store_id: string; store_name: string }[]> {
    try {
        const supabase = getServerSupabase()

        // Try to fetch stores with has_drive_thru = true
        const { data: stores, error } = await supabase
            .from('stores')
            .select('external_id, name, has_drive_thru')
            .eq('has_drive_thru', true)
            .eq('is_active', true)
            .not('external_id', 'is', null)

        if (!error && stores && stores.length > 0) {
            console.log(`[DT-SYNC] Found ${stores.length} DT stores from database`)
            return stores.map((s: any) => ({
                store_id: s.external_id,
                store_name: s.name
            }))
        }

        // Fallback: if has_drive_thru column doesn't exist or no results,
        // use the full TOAST_GUID_MAP
        console.log('[DT-SYNC] Fallback: using TOAST_GUID_MAP (has_drive_thru not available or empty)')
    } catch (err: any) {
        console.warn('[DT-SYNC] Error querying stores for DT, using fallback:', err.message)
    }

    // Fallback: return all stores from TOAST_GUID_MAP
    return Object.entries(TOAST_GUID_MAP).map(([guid, name]) => ({
        store_id: guid,
        store_name: name
    }))
}

// ============================================================================
// SYNC PIPELINE
// ============================================================================

/**
 * Full sync pipeline: fetches DT orders from Toast for all DT stores,
 * upserts into dt_orders and dt_halfhour_stats tables in Supabase.
 *
 * Processes stores sequentially (1s delay between each) to respect
 * Toast API rate limits.
 *
 * @param businessDate - Date in YYYY-MM-DD format
 * @returns Summary: { stored: orders upserted, stats: stats rows upserted, errors: error messages }
 */
export interface SyncDriveThruStoreSummary {
    store_id: string
    store_name: string
    orderCount: number
    statsCount: number
    ordersNetSales: number
    statsTotalSales: number
    skippedEmptyDelete?: boolean
    dryRun?: boolean
}

export async function syncDriveThruData(
    businessDate: string,
    options?: {
        deadlineMs?: number
        /** Filtro opcional por GUID externo de Toast para sincronizar 1 sola tienda (ej. backfill secuencial). */
        storeIdFilter?: string
        /** Si `true`, consulta Toast y calcula totales/franjas sin escribir ni borrar nada en Supabase. */
        dryRun?: boolean
        /** Pausa opcional entre tiendas en ms (default 1000). */
        delayBetweenStoresMs?: number
    }
): Promise<{ stored: number; stats: number; errors: string[]; summaryByStore: SyncDriveThruStoreSummary[] }> {
    const supabase = getServerSupabase()
    const allDtStores = await getDTStores()
    const dtStores = options?.storeIdFilter
        ? allDtStores.filter(s => s.store_id === options.storeIdFilter)
        : allDtStores
    const deadlineMs = options?.deadlineMs ?? (Date.now() + 250_000)
    const dryRun = Boolean(options?.dryRun)
    const delayMs = options?.delayBetweenStoresMs ?? 1000

    let totalStored = 0
    let totalStats = 0
    const errors: string[] = []
    const summaryByStore: SyncDriveThruStoreSummary[] = []

    if (options?.storeIdFilter && dtStores.length === 0) {
        const msg = `storeIdFilter=${options.storeIdFilter} did not match any active DT store`
        console.warn(`[DT-SYNC] ${msg}`)
        errors.push(msg)
        return { stored: 0, stats: 0, errors, summaryByStore }
    }

    console.log(`[DT-SYNC] Starting ${dryRun ? 'DRY-RUN ' : ''}sync for ${businessDate} across ${dtStores.length} stores`)

    for (let i = 0; i < dtStores.length; i++) {
        if (Date.now() >= deadlineMs) {
            const msg = `Time budget exhausted before store ${i + 1}/${dtStores.length} (${dtStores[i].store_name})`
            console.warn(`[DT-SYNC] ${msg}`)
            errors.push(msg)
            break
        }

        const { store_id, store_name } = dtStores[i]

        try {
            // --- 1. Fetch DT orders from Toast ---
            const { orders, fetchFailed, failureReason } = await fetchDriveThruOrdersInternal(store_id, store_name, businessDate)

            // Never destroy existing DB data when Toast API failed or timed out (Law 4 & Law 6)
            if (fetchFailed) {
                const msg = `${store_name}: skipped DB overwrite due to Toast fetch error — ${failureReason || 'unknown'}`
                console.warn(`[DT-SYNC] ${msg}`)
                errors.push(msg)
                if (i < dtStores.length - 1) {
                    await new Promise(r => setTimeout(r, delayMs))
                }
                continue
            }

            if (orders.length === 0) {
                // Candado 1 (2026-12-23): JAMÁS borrar filas ya existentes ante un `200 []` sospechoso de Toast.
                const { data: hasOrders, error: ordChkErr } = await supabase
                    .from('dt_orders')
                    .select('id')
                    .eq('store_id', store_id)
                    .eq('business_date', businessDate)
                    .limit(1)
                const { data: hasStats, error: stChkErr } = await supabase
                    .from('dt_halfhour_stats')
                    .select('id')
                    .eq('store_id', store_id)
                    .eq('business_date', businessDate)
                    .limit(1)
                const existingFound = Boolean(ordChkErr || stChkErr || (hasOrders && hasOrders.length > 0) || (hasStats && hasStats.length > 0))
                if (existingFound) {
                    const msg = `${store_name}: Toast returned 0 DT orders for ${businessDate}, preserving existing DB rows (skipEmptyDelete guard)`
                    console.warn(`[DT-SYNC] ${msg}`)
                    errors.push(msg)
                    summaryByStore.push({
                        store_id,
                        store_name,
                        orderCount: 0,
                        statsCount: 0,
                        ordersNetSales: 0,
                        statsTotalSales: 0,
                        skippedEmptyDelete: true,
                        dryRun
                    })
                } else {
                    console.log(`[DT-SYNC] ${store_name}: 0 valid DT orders on clean fetch (no existing DB rows)`)
                    summaryByStore.push({
                        store_id,
                        store_name,
                        orderCount: 0,
                        statsCount: 0,
                        ordersNetSales: 0,
                        statsTotalSales: 0,
                        dryRun
                    })
                }
                if (i < dtStores.length - 1) {
                    await new Promise(r => setTimeout(r, delayMs))
                }
                continue
            }

            // --- 2. Deduplicate & compute summary ---
            const dedupMap = new Map<string, DTOrder>()
            for (const o of orders) dedupMap.set(o.order_guid, o)
            const dedupOrders = Array.from(dedupMap.values())
            const halfHourStats = aggregateHalfHourStats(dedupOrders, store_id, store_name, businessDate)
            const ordersNetSales = Math.round(dedupOrders.reduce((s, o) => s + Number(o.net_sales || 0), 0) * 100) / 100
            const statsTotalSales = Math.round(halfHourStats.reduce((s, st) => s + Number(st.total_sales || 0), 0) * 100) / 100

            if (dryRun) {
                totalStored += dedupOrders.length
                totalStats += halfHourStats.length
                summaryByStore.push({
                    store_id,
                    store_name,
                    orderCount: dedupOrders.length,
                    statsCount: halfHourStats.length,
                    ordersNetSales,
                    statsTotalSales,
                    dryRun: true
                })
                console.log(`[DT-SYNC] [DRY-RUN] ${store_name}: ${dedupOrders.length} orders ($${ordersNetSales.toFixed(2)}), ${halfHourStats.length} stats ($${statsTotalSales.toFixed(2)})`)
                if (i < dtStores.length - 1) {
                    await new Promise(r => setTimeout(r, delayMs))
                }
                continue
            }

            // --- 3. Atomic UPSERT FIRST into dt_orders (chunked <= 250) ---
            const orderRows = dedupOrders.map(o => ({
                store_id: o.store_id,
                store_name: o.store_name,
                business_date: o.business_date,
                order_guid: o.order_guid,
                order_number: o.order_number,
                opened_at: o.opened_at,
                closed_at: o.closed_at,
                duration_seconds: o.duration_seconds,
                half_hour_slot: o.half_hour_slot,
                hour: o.hour,
                net_sales: o.net_sales
            }))

            let ordersUpsertFailed = false
            for (let c = 0; c < orderRows.length; c += 250) {
                const chunk = orderRows.slice(c, c + 250)
                const { error: ordersError } = await supabase
                    .from('dt_orders')
                    .upsert(chunk, { onConflict: 'store_id,order_guid' })
                if (ordersError) {
                    ordersUpsertFailed = true
                    const msg = `${store_name}: dt_orders upsert error — ${ordersError.message}`
                    console.error(`[DT-SYNC] ${msg}`)
                    errors.push(msg)
                    break
                }
            }

            if (!ordersUpsertFailed) {
                totalStored += orderRows.length
                console.log(`[DT-SYNC] ${store_name}: upserted ${orderRows.length} orders`)

                // Selective post-upsert prune of stale order_guids (zero data-loss window)
                const freshGuids = new Set(orderRows.map(r => r.order_guid))
                const { data: existingOrders } = await supabase
                    .from('dt_orders')
                    .select('id, order_guid')
                    .eq('store_id', store_id)
                    .eq('business_date', businessDate)
                    .order('id', { ascending: true })
                    .limit(1000)
                const staleOrderIds = (existingOrders || [])
                    .filter((r: any) => r.id && !freshGuids.has(r.order_guid))
                    .map((r: any) => r.id)
                for (let c = 0; c < staleOrderIds.length; c += 150) {
                    await supabase.from('dt_orders').delete().in('id', staleOrderIds.slice(c, c + 150))
                }
            }

            // --- 4. Atomic UPSERT FIRST into dt_halfhour_stats ---
            if (halfHourStats.length > 0) {
                const statsRows = halfHourStats.map(s => ({
                    store_id: s.store_id,
                    store_name: s.store_name,
                    business_date: s.business_date,
                    slot: s.slot,
                    slot_index: s.slot_index,
                    order_count: s.order_count,
                    avg_duration_sec: s.avg_duration_sec,
                    min_duration_sec: s.min_duration_sec,
                    max_duration_sec: s.max_duration_sec,
                    min_order_number: s.min_order_number,
                    max_order_number: s.max_order_number,
                    cars_per_hour_rate: s.cars_per_hour_rate,
                    total_sales: s.total_sales,
                    updated_at: new Date().toISOString()
                }))

                const { error: statsError } = await supabase
                    .from('dt_halfhour_stats')
                    .upsert(statsRows, { onConflict: 'store_id,business_date,slot' })

                if (statsError) {
                    const msg = `${store_name}: dt_halfhour_stats upsert error — ${statsError.message}`
                    console.error(`[DT-SYNC] ${msg}`)
                    errors.push(msg)
                } else {
                    totalStats += statsRows.length
                    console.log(`[DT-SYNC] ${store_name}: upserted ${statsRows.length} half-hour stats`)

                    const freshSlots = new Set(statsRows.map(r => r.slot))
                    const { data: existingSlots } = await supabase
                        .from('dt_halfhour_stats')
                        .select('id, slot')
                        .eq('store_id', store_id)
                        .eq('business_date', businessDate)
                        .order('id', { ascending: true })
                        .limit(96)
                    const staleSlotIds = (existingSlots || [])
                        .filter((r: any) => r.id && !freshSlots.has(r.slot))
                        .map((r: any) => r.id)
                    if (staleSlotIds.length > 0) {
                        await supabase.from('dt_halfhour_stats').delete().in('id', staleSlotIds)
                    }
                }
            }

            summaryByStore.push({
                store_id,
                store_name,
                orderCount: dedupOrders.length,
                statsCount: halfHourStats.length,
                ordersNetSales,
                statsTotalSales,
                dryRun: false
            })
        } catch (err: any) {
            const msg = `${store_name}: unexpected error — ${err.message}`
            console.error(`[DT-SYNC] ${msg}`)
            errors.push(msg)
        }

        // Wait between stores to avoid rate limiting
        if (i < dtStores.length - 1) {
            await new Promise(r => setTimeout(r, delayMs))
        }
    }

    console.log(`[DT-SYNC] ${dryRun ? 'DRY-RUN ' : ''}Sync complete for ${businessDate}: ${totalStored} orders, ${totalStats} stats, ${errors.length} errors`)
    return { stored: totalStored, stats: totalStats, errors, summaryByStore }
}

// ============================================================================
// AUTO-DETECTION OF DT STORES
// ============================================================================

/**
 * Automatically detects which stores have Drive-Thru based on real order data.
 *
 * Strategy:
 * 1. Query `sales_daily_cache` for the last 7 days — the `guest_count` column
 *    is actually repurposed as Drive-Thru ticket count (see toast-api.ts L661).
 *    If a store has guest_count > 0 in any recent day, it has Drive-Thru.
 * 2. Also check `dt_orders` table for any orders in the last 14 days as a
 *    secondary source of truth.
 * 3. For stores detected as having DT → SET has_drive_thru = true
 * 4. For stores that had has_drive_thru = true but have ZERO DT activity
 *    for 30+ consecutive days → SET has_drive_thru = false (closed their DT window)
 *
 * This function is called by the cron job once a day (typically at 7 AM)
 * so that new stores with DT are automatically onboarded without manual config.
 *
 * @returns Summary of changes: { activated: string[], deactivated: string[], unchanged: number }
 */
export async function autoDetectDTStores(): Promise<{
    activated: string[]
    deactivated: string[]
    unchanged: number
}> {
    const supabase = getServerSupabase()
    const activated: string[] = []
    const deactivated: string[] = []
    let unchanged = 0

    try {
        // ── Step 1: Get all stores ──
        const { data: allStores, error: storesErr } = await supabase
            .from('stores')
            .select('id, name, external_id, has_drive_thru, is_active')
            .eq('is_active', true)
            .not('external_id', 'is', null)

        if (storesErr || !allStores || allStores.length === 0) {
            console.warn('[DT-AUTO] Could not fetch stores:', storesErr?.message)
            return { activated, deactivated, unchanged: 0 }
        }

        // ── Step 2: Check sales_daily_cache for DT activity (last 7 and 30 LA business days in 1 scalar query) ──
        // guest_count is repurposed as DT ticket count in toast-api.ts
        const todayLa = getLABusinessDateForTimestamp()
        const sevenDaysStr = shiftIsoDateDays(todayLa, -7)
        const fourteenDaysStr = shiftIsoDateDays(todayLa, -14)
        const thirtyDaysStr = shiftIsoDateDays(todayLa, -30)

        const { data: cacheRows, error: cacheErr } = await supabase
            .from('sales_daily_cache')
            .select('store_id, business_date, guest_count')
            .gte('business_date', thirtyDaysStr)
            .gt('guest_count', 0)
            .order('business_date', { ascending: false })
            .limit(600)

        const storesWithDTFromCache = new Set<string>()
        const storesWithDTLast30Days = new Set<string>()
        if (!cacheErr && cacheRows) {
            for (const row of cacheRows) {
                if (row.store_id && row.guest_count > 0) {
                    storesWithDTLast30Days.add(row.store_id)
                    if (row.business_date >= sevenDaysStr) {
                        storesWithDTFromCache.add(row.store_id)
                    }
                }
            }
        }

        // ── Step 3: Also check dt_halfhour_stats table (last 14 LA business days — 48x lighter than dt_orders) ──
        const { data: dtStatRows, error: dtErr } = await supabase
            .from('dt_halfhour_stats')
            .select('store_id')
            .gte('business_date', fourteenDaysStr)
            .gt('order_count', 0)
            .order('id', { ascending: true })
            .limit(1000)

        const storesWithDTFromOrders = new Set<string>()
        if (!dtErr && dtStatRows) {
            for (const row of dtStatRows) {
                if (row.store_id) {
                    storesWithDTFromOrders.add(row.store_id)
                    storesWithDTLast30Days.add(row.store_id)
                }
            }
        }

        // ── Step 4: Merge both sources ──
        const storesWithDT = new Set([...storesWithDTFromCache, ...storesWithDTFromOrders])

        console.log(`[DT-AUTO] Detected ${storesWithDT.size} stores with DT activity (last 7-14 days)`)

        // ── Step 5: Check for stores to deactivate (30+ days no DT, guard if cache query errored) ──
        const currentDTStores = allStores.filter((s: any) => s.has_drive_thru === true)
        const storesNoRecentDT = new Set<string>()

        if (!cacheErr) {
            for (const store of currentDTStores) {
                const extId = store.external_id
                if (!storesWithDT.has(extId) && !storesWithDTLast30Days.has(extId)) {
                    storesNoRecentDT.add(extId)
                }
            }
        }

        // ── Step 6: Apply changes ──
        for (const store of allStores) {
            const extId = store.external_id
            const currentlyDT = store.has_drive_thru === true

            if (storesWithDT.has(extId) && !currentlyDT) {
                // NEW DT STORE DETECTED! → activate
                const { error: updateErr } = await supabase
                    .from('stores')
                    .update({ has_drive_thru: true })
                    .eq('id', store.id)

                if (!updateErr) {
                    activated.push(store.name)
                    console.log(`[DT-AUTO] 🟢 ACTIVATED: ${store.name} — Drive-Thru detected!`)
                } else {
                    console.error(`[DT-AUTO] Failed to activate ${store.name}:`, updateErr.message)
                }
            } else if (storesNoRecentDT.has(extId) && currentlyDT) {
                // DT STORE GONE SILENT for 30+ days → deactivate
                const { error: updateErr } = await supabase
                    .from('stores')
                    .update({ has_drive_thru: false })
                    .eq('id', store.id)

                if (!updateErr) {
                    deactivated.push(store.name)
                    console.log(`[DT-AUTO] 🔴 DEACTIVATED: ${store.name} — No DT activity for 30+ days`)
                } else {
                    console.error(`[DT-AUTO] Failed to deactivate ${store.name}:`, updateErr.message)
                }
            } else {
                unchanged++
            }
        }

        console.log(`[DT-AUTO] Summary: ${activated.length} activated, ${deactivated.length} deactivated, ${unchanged} unchanged`)

    } catch (err: any) {
        console.error('[DT-AUTO] Unexpected error in auto-detection:', err.message)
    }

    return { activated, deactivated, unchanged }
}

// ============================================================================
// LEADERBOARD
// ============================================================================

/**
 * Builds a ranked leaderboard of stores by average DT speed of service.
 *
 * - If `slot` is provided: queries dt_halfhour_stats for that specific slot
 * - If no slot: queries dt_orders for the full day and calculates averages
 * - Sorted by avg_duration_sec ascending (fastest = rank 1)
 * - Each entry gets a color based on DT_THRESHOLDS
 *
 * @param businessDate - YYYY-MM-DD
 * @param businessDate - YYYY-MM-DD (or start date when endDate is provided)
 * @param slot - Optional half-hour slot (e.g., "12:00")
 * @param endDate - Optional YYYY-MM-DD end date for multi-day range aggregation
 * @returns Ranked array of LeaderboardEntry
 */
export async function getLeaderboard(
    businessDate: string,
    slot?: string,
    endDate?: string
): Promise<LeaderboardEntry[]> {
    const supabase = getServerSupabase()
    const entries: LeaderboardEntry[] = []
    const effectiveEnd = endDate || businessDate
    const rangeCheck = validateDateRangeMaxDays(businessDate, effectiveEnd, DT_MAX_RANGE_DAYS.leaderboard)
    if (!rangeCheck.ok) {
        throw new Error(rangeCheck.error)
    }
    const isMultiDay = Boolean(!slot && endDate && endDate !== businessDate)

    if (slot) {
        // --- Query specific slot from dt_halfhour_stats (scalar columns only, 0 SELECT *) ---
        const targetDate = endDate || businessDate
        const { data: statsRows, error } = await supabase
            .from('dt_halfhour_stats')
            .select('id, store_id, store_name, order_count, avg_duration_sec, min_duration_sec, max_duration_sec, min_order_number, max_order_number')
            .eq('business_date', targetDate)
            .eq('slot', slot)
            .order('id', { ascending: true })
            .limit(100)

        if (error) {
            console.error(`[DT-SYNC] Leaderboard query error (slot=${slot}):`, error.message)
            throw new Error(error.message)
        }

        if (!statsRows || statsRows.length === 0) return []

        for (const row of statsRows) {
            const avgSec = Number(row.avg_duration_sec) || 0
            entries.push({
                store_id: row.store_id,
                store_name: row.store_name,
                avg_duration_sec: avgSec,
                order_count: Number(row.order_count) || 0,
                fastest_order: row.min_duration_sec !== null
                    ? { number: row.min_order_number, duration: row.min_duration_sec }
                    : null,
                slowest_order: row.max_duration_sec !== null
                    ? { number: row.max_order_number, duration: row.max_duration_sec }
                    : null,
                color: getColorForDuration(avgSec),
                rank: 0 // Will be assigned after sorting
            })
        }
    } else if (isMultiDay && endDate) {
        // --- Multi-day range: aggregate pre-computed dt_halfhour_stats with deterministic order(id) + MAX_PAGES ---
        let allStats: any[] = []
        let page = 0
        const pageSize = 1000
        const MAX_PAGES = 35
        let hasMore = true

        while (hasMore && page < MAX_PAGES) {
            const { data, error } = await supabase
                .from('dt_halfhour_stats')
                .select('id, store_id, store_name, order_count, avg_duration_sec, min_duration_sec, max_duration_sec, min_order_number, max_order_number')
                .gte('business_date', businessDate)
                .lte('business_date', endDate)
                .order('id', { ascending: true })
                .range(page * pageSize, (page + 1) * pageSize - 1)

            if (error) {
                console.error(`[DT-SYNC] Leaderboard multi-day stats query error:`, error.message)
                throw new Error(error.message)
            }
            if (data && data.length > 0) {
                allStats = allStats.concat(data)
                if (data.length < pageSize) hasMore = false
                else page++
            } else {
                hasMore = false
            }
        }

        if (allStats.length > 0) {
            const storeAgg: Record<string, {
                store_name: string
                total_orders: number
                weighted_duration_sum: number
                min_dur: number | null
                min_order: string
                max_dur: number | null
                max_order: string
            }> = {}

            for (const row of allStats) {
                const count = Number(row.order_count) || 0
                const avgDur = Number(row.avg_duration_sec) || 0
                if (count <= 0 || avgDur <= 0) continue

                if (!storeAgg[row.store_id]) {
                    storeAgg[row.store_id] = {
                        store_name: row.store_name,
                        total_orders: 0,
                        weighted_duration_sum: 0,
                        min_dur: null,
                        min_order: '',
                        max_dur: null,
                        max_order: ''
                    }
                }
                const agg = storeAgg[row.store_id]
                agg.total_orders += count
                agg.weighted_duration_sum += avgDur * count

                if (row.min_duration_sec !== null && row.min_duration_sec > 0) {
                    if (agg.min_dur === null || row.min_duration_sec < agg.min_dur) {
                        agg.min_dur = row.min_duration_sec
                        agg.min_order = row.min_order_number || ''
                    }
                }
                if (row.max_duration_sec !== null && row.max_duration_sec > 0) {
                    if (agg.max_dur === null || row.max_duration_sec > agg.max_dur) {
                        agg.max_dur = row.max_duration_sec
                        agg.max_order = row.max_order_number || ''
                    }
                }
            }

            for (const [storeId, agg] of Object.entries(storeAgg)) {
                if (agg.total_orders === 0) continue
                const avg = Math.round(agg.weighted_duration_sum / agg.total_orders)
                entries.push({
                    store_id: storeId,
                    store_name: agg.store_name,
                    avg_duration_sec: avg,
                    order_count: agg.total_orders,
                    fastest_order: agg.min_dur !== null ? { number: agg.min_order, duration: agg.min_dur } : null,
                    slowest_order: agg.max_dur !== null ? { number: agg.max_order, duration: agg.max_dur } : null,
                    color: getColorForDuration(avg),
                    rank: 0
                })
            }
        }
    } else {
        // --- Query full day from dt_orders with deterministic order + MAX_PAGES ---
        let allOrders: any[] = []
        let page = 0
        const pageSize = 1000
        const MAX_PAGES = 15
        let hasMore = true
        let queryError = null

        while (hasMore && page < MAX_PAGES) {
            const { data, error } = await supabase
                .from('dt_orders')
                .select('id, store_id, store_name, order_number, duration_seconds')
                .eq('business_date', businessDate)
                .not('duration_seconds', 'is', null)
                .order('opened_at', { ascending: true })
                .order('id', { ascending: true })
                .range(page * pageSize, (page + 1) * pageSize - 1)

            if (error) {
                queryError = error
                break
            }

            if (data && data.length > 0) {
                allOrders = allOrders.concat(data)
                if (data.length < pageSize) {
                    hasMore = false
                } else {
                    page++
                }
            } else {
                hasMore = false
            }
        }

        if (queryError) {
            console.error(`[DT-SYNC] Leaderboard query error (full day):`, queryError.message)
            return []
        }

        if (allOrders.length === 0) return []

        // Group by store_id
        const storeGroups: Record<string, typeof allOrders> = {}
        for (const order of allOrders) {
            if (!storeGroups[order.store_id]) storeGroups[order.store_id] = []
            storeGroups[order.store_id].push(order)
        }

        for (const [storeId, storeOrders] of Object.entries(storeGroups)) {
            const durations = storeOrders
                .map((o: any) => o.duration_seconds as number)
                .filter((d: number) => d > 0)

            if (durations.length === 0) continue

            const avg = Math.round(durations.reduce((a: number, b: number) => a + b, 0) / durations.length)
            const minDur = Math.min(...durations)
            const maxDur = Math.max(...durations)

            // Find fastest and slowest orders for detail display
            const fastestOrder = storeOrders.find((o: any) => o.duration_seconds === minDur)
            const slowestOrder = storeOrders.find((o: any) => o.duration_seconds === maxDur)

            entries.push({
                store_id: storeId,
                store_name: storeOrders[0].store_name,
                avg_duration_sec: avg,
                order_count: storeOrders.length,
                fastest_order: fastestOrder
                    ? { number: fastestOrder.order_number, duration: minDur }
                    : null,
                slowest_order: slowestOrder
                    ? { number: slowestOrder.order_number, duration: maxDur }
                    : null,
                color: getColorForDuration(avg),
                rank: 0
            })
        }
    }

    // Sort by average duration ascending (fastest first = rank 1)
    entries.sort((a, b) => a.avg_duration_sec - b.avg_duration_sec)

    // Assign ranks
    entries.forEach((entry, index) => {
        entry.rank = index + 1
    })

    return entries
}

// ============================================================================
// IDEAL TIME (PERCENTILES) — Single-Flight + Bounded 30s TTL Cache
// ============================================================================

export interface IdealTimeResult {
    p25: number
    p50: number
    p75: number
    p90: number
    byDaypart: Record<string, { p25: number; p50: number }>
}

const IDEAL_TIME_CACHE_TTL_MS = 30_000
const MAX_IDEAL_CACHE_KEYS = 40
const idealTimeCache = new Map<string, { expiresAt: number; value: IdealTimeResult }>()
const idealTimeInFlight = new Map<string, Promise<IdealTimeResult>>()

async function computeIdealTimeUncached(storeId?: string): Promise<IdealTimeResult> {
    const supabase = getServerSupabase()

    // Calculate date range: last 30 LA business days (6:00 AM America/Los_Angeles rule)
    const endDate = getLABusinessDateForTimestamp()
    const startDate = shiftIsoDateDays(endDate, -30)

    // Build query with deterministic order(id) + MAX_PAGES pagination loop
    let allRows: any[] = []
    let page = 0
    const pageSize = 1000
    const MAX_PAGES = 30
    let hasMore = true
    let queryError = null

    while (hasMore && page < MAX_PAGES) {
        let query = supabase
            .from('dt_halfhour_stats')
            .select('id, avg_duration_sec, slot, slot_index')
            .gte('business_date', startDate)
            .lte('business_date', endDate)
            .gt('avg_duration_sec', 0)

        if (storeId) {
            query = query.eq('store_id', storeId)
        }

        const { data, error } = await query
            .order('business_date', { ascending: true })
            .order('slot_index', { ascending: true })
            .order('id', { ascending: true })
            .range(page * pageSize, (page + 1) * pageSize - 1)

        if (error) {
            queryError = error
            break
        }

        if (data && data.length > 0) {
            allRows = allRows.concat(data)
            if (data.length < pageSize) {
                hasMore = false
            } else {
                page++
            }
        } else {
            hasMore = false
        }
    }

    if (queryError) {
        console.error('[DT-SYNC] getIdealTime DB error:', queryError.message)
        throw new Error(queryError.message)
    }

    if (allRows.length === 0) {
        return {
            p25: 0,
            p50: 0,
            p75: 0,
            p90: 0,
            byDaypart: {
                breakfast: { p25: 0, p50: 0 },
                lunch: { p25: 0, p50: 0 },
                afternoon: { p25: 0, p50: 0 },
                dinner: { p25: 0, p50: 0 },
                late: { p25: 0, p50: 0 }
            }
        }
    }

    const rows = allRows

    // --- Overall percentiles ---
    const allDurations = rows
        .map((r: any) => Number(r.avg_duration_sec))
        .filter((n: number) => Number.isFinite(n) && n > 0)
        .sort((a: number, b: number) => a - b)

    const calcPercentile = (arr: number[], p: number): number => {
        if (arr.length === 0) return 0
        const idx = Math.ceil((p / 100) * arr.length) - 1
        return arr[Math.max(0, Math.min(arr.length - 1, idx))]
    }

    // --- Daypart classification based on slot hour ("HH:MM") ---
    const daypartMap: Record<string, number[]> = {
        breakfast: [],  // 06:00–09:59
        lunch: [],      // 10:00–13:59
        afternoon: [],  // 14:00–16:59
        dinner: [],     // 17:00–21:59
        late: []        // 22:00–05:59
    }

    for (const row of rows) {
        const slotStr = typeof row.slot === 'string' ? row.slot : '06:00'
        const slotHour = parseInt(slotStr.split(':')[0], 10)
        const dur = Number(row.avg_duration_sec)
        if (!Number.isFinite(dur) || dur <= 0 || !Number.isFinite(slotHour)) continue

        if (slotHour >= 6 && slotHour <= 9) {
            daypartMap.breakfast.push(dur)
        } else if (slotHour >= 10 && slotHour <= 13) {
            daypartMap.lunch.push(dur)
        } else if (slotHour >= 14 && slotHour <= 16) {
            daypartMap.afternoon.push(dur)
        } else if (slotHour >= 17 && slotHour <= 21) {
            daypartMap.dinner.push(dur)
        } else {
            daypartMap.late.push(dur)
        }
    }

    for (const key of Object.keys(daypartMap)) {
        daypartMap[key].sort((a, b) => a - b)
    }

    const byDaypart: Record<string, { p25: number; p50: number }> = {}
    for (const [daypart, durations] of Object.entries(daypartMap)) {
        byDaypart[daypart] = {
            p25: calcPercentile(durations, 25),
            p50: calcPercentile(durations, 50)
        }
    }

    return {
        p25: calcPercentile(allDurations, 25),
        p50: calcPercentile(allDurations, 50),
        p75: calcPercentile(allDurations, 75),
        p90: calcPercentile(allDurations, 90),
        byDaypart
    }
}

/**
 * Calculates ideal DT time percentiles from the last 30 LA business days of half-hour stats.
 * Deduplicated with Single-Flight + bounded 30s TTL cache (`MAX_IDEAL_CACHE_KEYS = 40`).
 */
export async function getIdealTime(storeId?: string): Promise<IdealTimeResult> {
    const cacheKey = storeId ? `store:${storeId}` : 'all'
    const nowMs = Date.now()
    const cached = idealTimeCache.get(cacheKey)
    if (cached && cached.expiresAt > nowMs) {
        return cached.value
    }

    const existingFlight = idealTimeInFlight.get(cacheKey)
    if (existingFlight) {
        return existingFlight
    }

    const flight = computeIdealTimeUncached(storeId)
        .then((res) => {
            if (idealTimeCache.size >= MAX_IDEAL_CACHE_KEYS) {
                const oldestKey = idealTimeCache.keys().next().value
                if (oldestKey !== undefined) idealTimeCache.delete(oldestKey)
            }
            idealTimeCache.set(cacheKey, { expiresAt: Date.now() + IDEAL_TIME_CACHE_TTL_MS, value: res })
            return res
        })
        .finally(() => {
            idealTimeInFlight.delete(cacheKey)
        })

    idealTimeInFlight.set(cacheKey, flight)
    return flight
}
