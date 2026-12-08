/**
 * @module lib/gavilan-pos/kds-drivethru
 * @description Motor isomórfico (Client + Server, sin dependencias de Node.js) para la arquitectura
 *              Drive-Thru 2-KDS (`DT_WINDOW` Ventanilla/Cola de Autos + `DT_PREP` Cocina Drive-Thru),
 *              estaciones de cocina KDS, semáforos SLA Speed of Service (SOS), ordenamiento estricto
 *              True FIFO por `sentDate || createdAt`, canales universales (0 comandas invisibles),
 *              detección de extras pagados 3PD, agregación `ALL DAY` (por platillo y por modificadores),
 *              prioridad `RUSH`, Hold & Fire y cálculo de Corte X / Caja de Turno de Tacos Gavilan.
 *
 * @businessRules
 * - **True FIFO Estricto (Cero Inversión de Kiosco)**: Toda comanda se ordena ascendentemente por
 *   `sent_at || sentDate || fired_at || created_at || createdDate`, ignorando explícitamente `opened_at` / `openedDate`.
 * - **Cero Comandas Invisibles**: Soporta todos los canales (`DRIVE_THRU`, `FOR_HERE`, `TO_GO`, `KIOSK`,
 *   `DOORDASH`, `UBER_EATS`, `GRUBHUB`, `APP`, y fallback `OTHER` para cualquier opción futura) y cualquier
 *   estatus activo no finalizado (`!BUMPED`, `!HELD`, `!SCHEDULED_HOLD`, `!is_voided`).
 * - **Extras Pagados 3PD**: Detecta modificadores con precio (`price > 0` o `+$X.XX` en texto) para resaltarlos
 *   en cocina y evitar omisiones de carne extra, aguacate o guacamole pagados.
 * - **Drive-Thru 2-KDS**:
 *   * `DT_WINDOW` (Pantalla 1): Muestra la cola ordenada de vehículos (`Auto #1`, `Auto #2`...) con
 *     semáforo SOS estricto (`< 90s` verde, `90-180s` ámbar, `> 180s` rojo), progreso de cocina en vivo
 *     (`readyItems / totalItems`), pago (`PAGADA` vs `COBRAR EN VENTANILLA`), y carril de autos estacionados
 *     (`PULLED_FORWARD`) para no bloquear la fila.
 *   * `DT_PREP` (Pantalla 2): Prioriza comandas Drive-Thru, permite marcar preparación por platillo
 *     (`ITEM_READY`) sincronizado a Pantalla 1 y despachar `LISTO PARA VENTANILLA` (`kds_status = 'DT_READY'`).
 * - **Semáforo SOS Drive-Thru Configurable**:
 *   * Predeterminado oficial **HME ZOOM Nitro**: `<= 210s` (`<= 3:30`) verde, `211-300s` (`3:31-5:00`) ámbar, `> 300s` (`> 5:00`) rojo.
 *   * Preset Rápido (`FAST_90_180`): `< 90s` verde, `90-180s` ámbar, `> 180s` rojo.
 * - **Semáforo SLA Cocina Estándar (`ALL_EXPO`, `PARRILLA`, `LINEA`, `TORTILLAS`, `BEBIDAS`)**:
 *   `< 3 min` verde esmeralda, `3 a 6 min` ámbar, `> 6 min` rojo alerta.
 * - **Filtrado de Sonido por Estación**: `isOrderRelevantForStation` y `resolveChimeKindForOrders` evitan
 *   colisión sonora entre Drive-Thru y Mostrador y diferencian `NEW_ORDER`, `RUSH` y `DRIVE_THRU`.
 * - **Protección Matemática**: Todas las divisiones (porcentajes de avance, ticket promedio) previenen `0/0` y `NaN`.
 * - **Marca Estricta**: `Tacos Gavilan`, moneda `USD`.
 *
 * @dataFlow
 * - Importado por `app/gavilan-pos/kds/page.tsx`, `app/gavilan-pos/terminal/page.tsx`,
 *   `components/gavilan-pos/CashDrawerShiftModal.tsx` y scripts de simulación automatizada.
 */

import {
    isContainerTagModifier,
    isSeparatorLineName,
    parseContainerModifier,
} from '@/lib/gavilan-pos/register-layout'
import { resolveToastKitchenName } from '@/lib/gavilan-pos/toast-kds-style'

export type KdsStationId =
    | 'ALL_EXPO'
    | 'PARRILLA'
    | 'LINEA'
    | 'TORTILLAS'
    | 'BEBIDAS'
    | 'DT_WINDOW'
    | 'DT_PREP'

export type DriveThruStage =
    | 'SPEAKER_PREFIRE'
    | 'IN_CAR_QUEUE'
    | 'AT_PAY_WINDOW'
    | 'READY_FOR_WINDOW'
    | 'PULLED_FORWARD'
    | 'COMPLETED'

export type KdsOrderStatus = 'IN_PREP' | 'DT_READY' | 'BUMPED' | 'HELD' | 'SCHEDULED_HOLD'

export type SlaSeverity = 'ok' | 'warn' | 'crit'

export type KdsChimeKind = 'NEW_ORDER' | 'RUSH' | 'DRIVE_THRU'

export type DriveThruSosPreset = 'HME_ZOOM_NITRO' | 'FAST_90_180' | 'CUSTOM'

export interface DriveThruSosThresholds {
    warnSec: number
    critSec: number
}

/** Official HME ZOOM Nitro Drive-Thru SOS thresholds: <=210s green, 211-300s amber, >300s red. */
export const DT_SOS_PRESET_HME: DriveThruSosThresholds = { warnSec: 211, critSec: 300 }

/** Fast QSR Drive-Thru SOS preset: <90s green, 90-180s amber, >180s red. */
export const DT_SOS_PRESET_FAST: DriveThruSosThresholds = { warnSec: 90, critSec: 180 }

export function resolveDriveThruSosThresholds(
    preset: DriveThruSosPreset | string | null | undefined,
    customWarnSec?: number | null,
    customCritSec?: number | null
): DriveThruSosThresholds {
    if (preset === 'FAST_90_180') return { ...DT_SOS_PRESET_FAST }
    if (preset === 'CUSTOM') {
        const w = Math.max(30, Math.min(600, Math.round(Number(customWarnSec || DT_SOS_PRESET_HME.warnSec))))
        const c = Math.max(w + 15, Math.min(900, Math.round(Number(customCritSec || DT_SOS_PRESET_HME.critSec))))
        return { warnSec: w, critSec: c }
    }
    return { ...DT_SOS_PRESET_HME }
}

export const ALL_KDS_STATIONS: KdsStationId[] = [
    'ALL_EXPO',
    'PARRILLA',
    'LINEA',
    'TORTILLAS',
    'BEBIDAS',
    'DT_WINDOW',
    'DT_PREP',
]

export const KITCHEN_STANDARD_STATIONS: KdsStationId[] = [
    'ALL_EXPO',
    'PARRILLA',
    'LINEA',
    'TORTILLAS',
    'BEBIDAS',
]

export const DRIVE_THRU_KDS_STATIONS: KdsStationId[] = ['DT_WINDOW', 'DT_PREP']

export function normalizeKdsStationParam(raw: string | null | undefined): KdsStationId | null {
    if (!raw) return null
    const clean = String(raw).trim().toUpperCase().replace(/[\s-]+/g, '_')
    if (
        clean === 'EXPO' ||
        clean === 'ALL' ||
        clean === 'ALL_EXPO' ||
        clean === 'KITCHEN' ||
        clean === 'COCINA' ||
        clean === 'MAIN_KITCHEN' ||
        clean === 'KITCHEN_EXPO'
    ) {
        return 'ALL_EXPO'
    }
    if (clean === 'PARRILLA' || clean === 'GRILL') return 'PARRILLA'
    if (clean === 'LINEA' || clean === 'LINE') return 'LINEA'
    if (clean === 'TORTILLAS') return 'TORTILLAS'
    if (clean === 'BEBIDAS' || clean === 'DRINKS') return 'BEBIDAS'
    if (
        clean === 'DT_WINDOW' ||
        clean === 'DRIVETHRU_WINDOW' ||
        clean === 'DRIVE_THRU_WINDOW' ||
        clean === 'DT_SCREEN_1' ||
        clean === 'VENTANILLA'
    ) {
        return 'DT_WINDOW'
    }
    if (
        clean === 'DT_PREP' ||
        clean === 'DRIVETHRU_PREP' ||
        clean === 'DRIVE_THRU_PREP' ||
        clean === 'DT_SCREEN_2' ||
        clean === 'COCINA_DT'
    ) {
        return 'DT_PREP'
    }
    return null
}

export function normalizeItemPrepStation(raw: unknown, fallbackStation?: unknown): KdsStationId {
    const direct = normalizeKdsStationParam(typeof raw === 'string' ? raw : '')
    if (direct && direct !== 'ALL_EXPO' && direct !== 'DT_WINDOW' && direct !== 'DT_PREP') {
        return direct
    }
    const fb = normalizeKdsStationParam(typeof fallbackStation === 'string' ? fallbackStation : '')
    if (fb && fb !== 'ALL_EXPO' && fb !== 'DT_WINDOW' && fb !== 'DT_PREP') {
        return fb
    }
    return 'PARRILLA'
}

export type KdsDiningChannel =
    | 'DRIVE_THRU'
    | 'FOR_HERE'
    | 'TO_GO'
    | 'KIOSK'
    | 'DOORDASH'
    | 'UBER_EATS'
    | 'GRUBHUB'
    | 'APP'
    | 'OTHER'

/**
 * Resolves ANY incoming dining option string into a canonical KDS channel with a safe fallback,
 * guaranteeing zero invisible tickets even when new 3PD, Kiosk, or App dining options are added.
 */
export function resolveDiningChannel(rawDining: string | null | undefined): {
    channel: KdsDiningChannel
    customLabel: string | null
} {
    const rawText = String(rawDining || '').trim()
    if (!rawText) return { channel: 'TO_GO', customLabel: null }

    const norm = rawText
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .replace(/[\s-]+/g, '_')

    if (norm === 'DRIVE_THRU' || norm === 'DRIVETHRU' || norm === 'DRIVE_THROUGH' || norm.includes('DRIVE_THRU') || norm.includes('DRIVETHRU')) {
        return { channel: 'DRIVE_THRU', customLabel: null }
    }
    if (norm.includes('DOORDASH') || norm.includes('DOOR_DASH')) {
        return { channel: 'DOORDASH', customLabel: null }
    }
    if (norm.includes('UBER_EATS') || norm.includes('UBEREATS') || norm === 'UBER') {
        return { channel: 'UBER_EATS', customLabel: null }
    }
    if (norm.includes('GRUBHUB') || norm.includes('GRUB_HUB')) {
        return { channel: 'GRUBHUB', customLabel: null }
    }
    if (norm.includes('KIOSK') || norm.includes('KIOSCO') || norm.includes('SELF_ORDER')) {
        return { channel: 'KIOSK', customLabel: null }
    }
    if (
        norm === 'APP' ||
        norm === 'MOBILE_APP' ||
        norm === 'GAVILAN_APP' ||
        norm === 'ONLINE' ||
        norm === 'ONLINE_ORDERING' ||
        norm === 'WEB' ||
        norm === 'MOBILE_PICKUP' ||
        norm.includes('MOBILE_APP') ||
        norm.includes('ONLINE_ORDER')
    ) {
        return { channel: 'APP', customLabel: null }
    }
    if (norm === 'FOR_HERE' || norm === 'DINE_IN' || norm === 'PARA_AQUI' || norm === 'COMEDOR') {
        return { channel: 'FOR_HERE', customLabel: null }
    }
    if (
        norm === 'TO_GO' ||
        norm === 'TOGO' ||
        norm === 'TAKEOUT' ||
        norm === 'TAKE_OUT' ||
        norm === 'PARA_LLEVAR' ||
        norm === 'CARRYOUT' ||
        norm === 'COUNTER' ||
        norm === 'PICKUP'
    ) {
        return { channel: 'TO_GO', customLabel: null }
    }
    return {
        channel: 'OTHER',
        customLabel: rawText.replace(/_/g, ' ').trim().toUpperCase(),
    }
}

export function isThirdPartyDeliveryChannel(channel: KdsDiningChannel): boolean {
    return channel === 'DOORDASH' || channel === 'UBER_EATS' || channel === 'GRUBHUB'
}

export type KdsChannelStripeColor =
    | 'red'
    | 'blue'
    | 'emerald'
    | 'orange'
    | 'green'
    | 'purple'
    | 'sky'
    | 'indigo'
    | 'slate'

/** Maps every KDS dining channel to a high-contrast 6px left-stripe color (Toast Dining Behavior Border). */
export function getDiningChannelStripeColor(channel: KdsDiningChannel): KdsChannelStripeColor {
    if (channel === 'DRIVE_THRU') return 'red'
    if (channel === 'TO_GO') return 'blue'
    if (channel === 'FOR_HERE') return 'emerald'
    if (channel === 'DOORDASH') return 'orange'
    if (channel === 'UBER_EATS') return 'green'
    if (channel === 'GRUBHUB') return 'purple'
    if (channel === 'KIOSK') return 'sky'
    if (channel === 'APP') return 'indigo'
    return 'slate'
}

export function isDriveThruChannel(rawDining: string | null | undefined): boolean {
    return resolveDiningChannel(rawDining).channel === 'DRIVE_THRU'
}

/**
 * Determines if an order should appear on active KDS screens.
 * Accepts all active statuses (`IN_PREP`, `DT_READY`, `OPEN`, `FIRED`, `NEW`, null) and only
 * excludes explicitly finished, held, or voided orders so zero valid tickets vanish silently.
 */
export function isActiveKdsStatus(kdsStatus: string | null | undefined, isVoided?: boolean | null): boolean {
    if (isVoided === true) return false
    const norm = String(kdsStatus || '').trim().toUpperCase()
    if (
        norm === 'BUMPED' ||
        norm === 'HELD' ||
        norm === 'SCHEDULED_HOLD' ||
        norm === 'VOIDED' ||
        norm === 'CANCELLED' ||
        norm === 'CANCELED'
    ) {
        return false
    }
    return true
}

export interface FifoTimestampInput {
    sent_at?: string | null
    sentDate?: string | null
    fired_at?: string | null
    firedDate?: string | null
    created_at?: string | null
    createdDate?: string | null
    opened_at?: string | null
    openedDate?: string | null
}

/**
 * Resolves the strict True FIFO timestamp (`sent_at || sentDate || fired_at || created_at || createdDate`).
 * Explicitly ignores `opened_at` / `openedDate` so slow Kiosk sessions never jump ahead of earlier paid orders.
 */
export function resolveOrderSentTimestampMs(order: FifoTimestampInput, fallbackMs: number): number {
    const candidates = [
        order?.sent_at,
        order?.sentDate,
        order?.fired_at,
        order?.firedDate,
        order?.created_at,
        order?.createdDate,
    ]
    for (const raw of candidates) {
        if (!raw) continue
        const parsed = Date.parse(String(raw))
        if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
    return fallbackMs
}

/**
 * Deterministic True FIFO ticket comparator:
 * 1) RUSH orders first
 * 2) In `DT_WINDOW`, car currently at `AT_PAY_WINDOW` first
 * 3) Optional manual car-queue order override in `DT_WINDOW` (Up/Down reorder)
 * 4) Strict ascending `sentAtMs` (True FIFO, never `openedDate`)
 * 5) Deterministic `orderNumber` tie-breaker
 */
export function compareKdsTicketsFifo(
    a: { key?: string; isRush: boolean; driveThruStage: DriveThruStage; sentAtMs: number; orderNumber: number },
    b: { key?: string; isRush: boolean; driveThruStage: DriveThruStage; sentAtMs: number; orderNumber: number },
    station: KdsStationId,
    dtManualOrderKeys?: string[]
): number {
    if (a.isRush !== b.isRush) return a.isRush ? -1 : 1
    if (station === 'DT_WINDOW') {
        const aWin = a.driveThruStage === 'AT_PAY_WINDOW' ? 0 : 1
        const bWin = b.driveThruStage === 'AT_PAY_WINDOW' ? 0 : 1
        if (aWin !== bWin) return aWin - bWin
        if (Array.isArray(dtManualOrderKeys) && dtManualOrderKeys.length > 0 && a.key && b.key) {
            const aIdx = dtManualOrderKeys.indexOf(a.key)
            const bIdx = dtManualOrderKeys.indexOf(b.key)
            if (aIdx !== -1 && bIdx !== -1 && aIdx !== bIdx) return aIdx - bIdx
            if (aIdx !== -1 && bIdx === -1) return -1
            if (aIdx === -1 && bIdx !== -1) return 1
        }
    }
    if (a.sentAtMs !== b.sentAtMs) return a.sentAtMs - b.sentAtMs
    return a.orderNumber - b.orderNumber
}

/** Moves a Drive-Thru car up or down by one slot in the visible `DT_WINDOW` car queue. */
export function moveDtCarInQueue(
    visibleKeys: string[],
    targetKey: string,
    direction: 'up' | 'down'
): string[] {
    const next = [...visibleKeys]
    const idx = next.indexOf(targetKey)
    if (idx === -1) return next
    const swapIdx = direction === 'up' ? idx - 1 : idx + 1
    if (swapIdx < 0 || swapIdx >= next.length) return next
    const tmp = next[idx]
    next[idx] = next[swapIdx]
    next[swapIdx] = tmp
    return next
}

export interface KdsStationFilterOrderInput {
    dining_option?: string | null
    kds_status?: string | null
    is_voided?: boolean | null
    drive_thru_stage?: string | null
    station_code?: string | null
    customer_name?: string | null
    is_rush?: boolean
    items?: Array<{ station?: string; prepStation?: string; done?: boolean; rush?: boolean; modifiers?: any[] }> | null
}

/**
 * Evaluates whether a raw active order belongs to a given KDS station (used for both ticket display
 * AND station-filtered audio chimes so Drive-Thru and Front Counter never collide acoustically).
 */
export function isOrderRelevantForStation(
    order: KdsStationFilterOrderInput,
    station: KdsStationId,
    excludeDriveThruOnExpo = false
): boolean {
    if (!isActiveKdsStatus(order.kds_status, order.is_voided)) return false
    const isDt = isDriveThruChannel(order.dining_option)
    const rawStage = String(order.drive_thru_stage || '').trim().toUpperCase()
    const stage: DriveThruStage =
        rawStage === 'SPEAKER_PREFIRE' ||
        rawStage === 'IN_CAR_QUEUE' ||
        rawStage === 'AT_PAY_WINDOW' ||
        rawStage === 'READY_FOR_WINDOW' ||
        rawStage === 'PULLED_FORWARD' ||
        rawStage === 'COMPLETED'
            ? (rawStage as DriveThruStage)
            : isDt
                ? 'IN_CAR_QUEUE'
                : 'COMPLETED'

    if (station === 'DT_WINDOW') {
        return isDt && stage !== 'COMPLETED'
    }
    if (station === 'DT_PREP') {
        const rd = computeItemReadiness(order.items, order.kds_status, stage)
        return (
            isDt &&
            stage !== 'READY_FOR_WINDOW' &&
            stage !== 'COMPLETED' &&
            order.kds_status !== 'DT_READY' &&
            !(rd.totalItems > 0 && rd.allReady)
        )
    }
    if (station === 'ALL_EXPO') {
        if (excludeDriveThruOnExpo && isDt) return false
        return true
    }

    const items = Array.isArray(order.items) ? order.items : []
    return items.some(it => {
        const itStation = normalizeItemPrepStation(it?.station || it?.prepStation, order.station_code)
        if (itStation !== station) return false
        if (isDt && Boolean(it?.done)) return false
        return true
    })
}

/** Resolves the highest-priority differentiated chime kind for newly arrived station-relevant orders. */
export function resolveChimeKindForOrders(
    newRelevantOrders: KdsStationFilterOrderInput[]
): KdsChimeKind | null {
    if (!Array.isArray(newRelevantOrders) || newRelevantOrders.length === 0) return null
    if (newRelevantOrders.some(o => detectOrderRushFlag(o))) return 'RUSH'
    if (newRelevantOrders.some(o => isDriveThruChannel(o.dining_option))) return 'DRIVE_THRU'
    return 'NEW_ORDER'
}

export function isDriveThruStation(station: KdsStationId): boolean {
    return station === 'DT_WINDOW' || station === 'DT_PREP'
}

/** Robustly parses Drive-Thru lane values (`1`, `'2'`, `'LANE_1'`) without ever returning `NaN`. */
export function parseDriveThruLane(raw: unknown): number | null {
    if (raw === null || raw === undefined || raw === '') return null
    if (typeof raw === 'number') {
        return Number.isInteger(raw) && raw > 0 ? raw : null
    }
    const match = String(raw).match(/(\d+)/)
    if (!match) return null
    const parsed = parseInt(match[1], 10)
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null
}

/**
 * Evaluates SLA severity tier:
 * - Drive-Thru SOS (`DT_WINDOW` / `DT_PREP`): defaults to official HME ZOOM Nitro
 *   (`<= 210s` ok/green, `211..300s` warn/amber, `> 300s` crit/red), or accepts custom/fast presets (`90s/180s`).
 * - Standard Kitchen: `< 180s` (<3m) ok (green), `180..360s` (3-6m) warn (amber), `> 360s` (>6m) crit (red).
 */
export function computeSlaSeverity(
    elapsedSeconds: number,
    driveThruSla: boolean,
    dtThresholds?: DriveThruSosThresholds
): SlaSeverity {
    const safeSec = Math.max(0, Number.isFinite(elapsedSeconds) ? elapsedSeconds : 0)
    if (driveThruSla) {
        const warnSec = dtThresholds?.warnSec ?? DT_SOS_PRESET_HME.warnSec
        const critSec = dtThresholds?.critSec ?? DT_SOS_PRESET_HME.critSec
        if (safeSec > critSec) return 'crit'
        if (safeSec >= warnSec) return 'warn'
        return 'ok'
    }
    if (safeSec > 360) return 'crit'
    if (safeSec >= 180) return 'warn'
    return 'ok'
}

export interface ItemReadinessSummary {
    totalItems: number
    readyItems: number
    allReady: boolean
    pct: number
}

/** Computes item-level kitchen completion progress synced between Screen 2 (`DT_PREP`) and Screen 1 (`DT_WINDOW`). */
export function computeItemReadiness(
    items: Array<{ done?: boolean }> | null | undefined,
    kdsStatus?: string | null,
    driveThruStage?: string | null
): ItemReadinessSummary {
    const list = Array.isArray(items) ? items : []
    const totalItems = list.length
    const statusForcedReady =
        kdsStatus === 'DT_READY' ||
        kdsStatus === 'BUMPED' ||
        driveThruStage === 'READY_FOR_WINDOW'
    if (totalItems === 0) {
        return { totalItems: 0, readyItems: 0, allReady: statusForcedReady, pct: statusForcedReady ? 100 : 0 }
    }
    const readyItems = statusForcedReady
        ? totalItems
        : list.filter(it => Boolean(it?.done)).length
    const pct = totalItems > 0 ? Math.round((readyItems / totalItems) * 100) : 0
    return {
        totalItems,
        readyItems,
        allReady: readyItems >= totalItems,
        pct,
    }
}

/** Official Oct 2026 CDTFA Sales Tax Matrix by store number (`docs/STORE_BRANCH_AND_TAX_MATRIX_2026-10-09.md`). */
export const CDTFA_STORE_TAX_RATE_BY_ID: Record<number, number> = {
    1: 7.75,   // Rialto
    3: 10.25,  // West Covina
    4: 11.25,  // Azusa
    5: 10.25,  // LA Broadway
    6: 10.25,  // LA Central
    7: 10.25,  // Slauson
    8: 10.25,  // Hollywood
    9: 9.25,   // Santa Ana
    10: 10.75, // La Puente
    11: 11.00, // Huntington Park
    12: 11.00, // Norwalk
    13: 10.25, // Bell
    14: 11.25, // Lynwood
    15: 11.25, // South Gate
    16: 11.00, // Downey
}

export function getStoreTaxRatePct(storeNumber: number): number {
    return CDTFA_STORE_TAX_RATE_BY_ID[storeNumber] ?? 10.25
}

/** Detects whether an order carries a priority RUSH flag (persisted inside items JSONB or customerName marker). */
export function detectOrderRushFlag(order: {
    is_rush?: boolean
    customer_name?: string | null
    items?: Array<{ rush?: boolean; modifiers?: any[] }> | null
}): boolean {
    if (order?.is_rush === true) return true
    if (String(order?.customer_name || '').toUpperCase().includes('[RUSH]')) return true
    if (Array.isArray(order?.items)) {
        return order.items.some(
            it =>
                Boolean(it?.rush) ||
                (Array.isArray(it?.modifiers) &&
                    it.modifiers.some((m: any) => String(typeof m === 'string' ? m : m?.name || '').toUpperCase().includes('RUSH')))
        )
    }
    return false
}

export function isOrderPendingWindowPayment(order: {
    payment_method?: string | null
    payment_capture_mode?: string | null
}): boolean {
    const method = String(order?.payment_method || '').trim().toUpperCase()
    const mode = String(order?.payment_capture_mode || '').trim().toUpperCase()
    return method === 'PENDING_WINDOW' || mode === 'PENDING_WINDOW'
}

export function isAlertKitchenModifier(raw: string): boolean {
    const text = String(raw || '').trim()
    if (!text) return false
    if (text.includes('***')) return true
    const normalized = text
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
    return (
        /^(sin|no|extra|poco|light|aparte|separado|on\s+side|solo|only|cambiar|sub)\b/.test(normalized) ||
        /\b(alerg|allerg|no\s+grasa|sin\s+cebolla|sin\s+frijol|sin\s+queso|sin\s+crema|sin\s+cilantro|sin\s+arroz|sin\s+salsa|sin\s+aguacate|extra|doble|double|bien\s+dorad|poco\s+hielo|no\s+ice|solo\s+carne|carne\s+sola|aparte|separado|on\s+side|rush)\b/.test(
            normalized
        )
    )
}

export function isSideNoteKitchenModifier(raw: string): boolean {
    const text = String(raw || '').trim()
    if (!text) return false
    const normalized = text
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
    return (
        /^(aparte|separado|on\s+(?:the\s+)?side|al\s+lado|por\s+separado|side)\b/.test(normalized) ||
        /\b(aparte|separado|on\s+(?:the\s+)?side|por\s+separado)\b/.test(normalized)
    )
}

export interface KdsNormalizedModifier {
    rawLabel: string
    cleanLabel: string
    baseLabel: string
    price: number
    isPaidExtra: boolean
    isSideNote: boolean
    isAlert: boolean
}

function parseInlineModifierPrice(text: string): number {
    const match = text.match(/(?:\+\s*\$?\s*|\(\s*\+?\s*\$\s*)(\d+(?:\.\d{1,2})?)/)
    if (!match) return 0
    const parsed = Number(match[1])
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 100) / 100 : 0
}

function stripTrailingInlinePrice(text: string): string {
    return text
        .replace(/\s*\(\s*\+?\s*\$\s*\d+(?:\.\d{1,2})?\s*\)\s*$/i, '')
        .replace(/\s*\+\s*\$?\s*\d+(?:\.\d{1,2})?\s*$/i, '')
        .trim()
}

/**
 * Normalizes both string modifiers (`"Extra Aguacate (+$2.00)"`) and structured object modifiers
 * (`{ name: "Extra Carne", price: 3.50 }`), detecting paid extras (`price > 0`) and kitchen alerts.
 */
export function normalizeKitchenModifier(raw: unknown): KdsNormalizedModifier | null {
    if (raw === null || raw === undefined) return null

    let rawLabel = ''
    let numericPrice = 0
    let explicitPaid = false
    let explicitAlert = false

    if (typeof raw === 'string') {
        rawLabel = raw.trim()
    } else if (typeof raw === 'object') {
        const obj = raw as Record<string, unknown>
        rawLabel = String(obj.name ?? obj.label ?? obj.title ?? obj.text ?? '').trim()
        const rawPriceCandidates = [
            obj.price,
            obj.unitPrice,
            obj.unit_price,
            obj.extraPrice,
            obj.extra_price,
            obj.amount,
            obj.deltaPrice,
            obj.upcharge,
        ]
        for (const p of rawPriceCandidates) {
            const val = Number(p)
            if (Number.isFinite(val) && val > 0) {
                numericPrice = Math.round(val * 100) / 100
                break
            }
        }
        explicitPaid = Boolean(obj.isPaidExtra || obj.is_paid_extra)
        explicitAlert = Boolean(obj.isAlert || obj.is_alert)
    }

    if (!rawLabel) return null
    const cleanLabel = rawLabel.replace(/\*{2,}/g, '').trim()
    if (!cleanLabel) return null

    if (numericPrice <= 0) {
        numericPrice = parseInlineModifierPrice(cleanLabel)
    }

    const baseLabel = numericPrice > 0 ? stripTrailingInlinePrice(cleanLabel) || cleanLabel : cleanLabel
    const isPaidExtra = numericPrice > 0 || explicitPaid
    const isSideNote = isSideNoteKitchenModifier(rawLabel)
    const isAlert = explicitAlert || isAlertKitchenModifier(rawLabel)

    return {
        rawLabel,
        cleanLabel,
        baseLabel,
        price: numericPrice,
        isPaidExtra,
        isSideNote,
        isAlert,
    }
}

export interface AllDayItemCount {
    name: string
    qty: number
    station: KdsStationId
}

export interface AllDayModifierSubgroup {
    signature: string
    label: string
    qty: number
    hasPaidExtra: boolean
    hasSideNote: boolean
    hasAlert: boolean
}

export interface AllDayGroupedEntry {
    name: string
    qty: number
    station: KdsStationId
    subgroups: AllDayModifierSubgroup[]
}

// -----------------------------------------------------------------------------
// Kitchen Bag / Plate & Separator Visual Grouping Engine
// -----------------------------------------------------------------------------

export interface KdsGroupableItem {
    name: string
    qty: number
    plate?: number
    separatorGroup?: number
    modifiers?: Array<string | KdsNormalizedModifier>
}

export interface KdsSeparatorSubgroup<T extends KdsGroupableItem> {
    separatorGroup: number
    label: string
    totalQty: number
    items: T[]
}

export interface KdsContainerGroup<T extends KdsGroupableItem> {
    plate: number
    kind: 'BAG' | 'PLATE'
    label: string
    totalQty: number
    hasSeparators: boolean
    subgroups: KdsSeparatorSubgroup<T>[]
}

export interface KdsGroupedTicketLayout<T extends KdsGroupableItem> {
    hasMultiContainers: boolean
    hasAnySeparators: boolean
    showGroupedUi: boolean
    containers: KdsContainerGroup<T>[]
}

function modifierTextOf(mod: string | KdsNormalizedModifier): string {
    return typeof mod === 'string' ? mod : mod.cleanLabel || mod.rawLabel || ''
}

/**
 * Strips redundant bag/plate/separator tags (`BOLSA 4`, `PLATO 2`, `SEPARADOR 2`) from an item's
 * modifiers list when the ticket is already rendering clear visual group headers and separators.
 */
export function filterNonContainerModifiers<M extends string | KdsNormalizedModifier>(
    modifiers: M[]
): M[] {
    return (modifiers || []).filter(m => !isContainerTagModifier(modifierTextOf(m)))
}

/**
 * Organizes KDS ticket items into crystal-clear Bag/Plate container groups (`BOLSA 1..N` / `PLATO 1..N`)
 * and inner Separator sub-groups (`GRUPO 1..N` / `SEPARADOR 1..N`), also converting legacy Toast
 * `------- Taco Separator-------` placeholder rows into clean visual breaks.
 */
export function buildKdsTicketGroups<T extends KdsGroupableItem>(
    items: T[],
    channel: KdsDiningChannel,
    isEs: boolean
): KdsGroupedTicketLayout<T> {
    const defaultKind: 'BAG' | 'PLATE' = channel === 'FOR_HERE' ? 'PLATE' : 'BAG'
    const containerMap = new Map<
        number,
        {
            plate: number
            kind: 'BAG' | 'PLATE'
            subMap: Map<number, T[]>
        }
    >()

    let lastPlate = 1
    const implicitSepOffsetByPlate = new Map<number, number>()

    for (const item of items || []) {
        if (isSeparatorLineName(item.name)) {
            const p =
                typeof item.plate === 'number' && item.plate >= 1 ? Math.floor(item.plate) : lastPlate
            implicitSepOffsetByPlate.set(p, (implicitSepOffsetByPlate.get(p) || 0) + 1)
            continue
        }

        let resolvedPlate =
            typeof item.plate === 'number' && Number.isFinite(item.plate) && item.plate >= 1
                ? Math.floor(item.plate)
                : 0
        let resolvedSep =
            typeof item.separatorGroup === 'number' &&
            Number.isFinite(item.separatorGroup) &&
            item.separatorGroup >= 1
                ? Math.floor(item.separatorGroup)
                : 0
        let resolvedKind: 'BAG' | 'PLATE' = defaultKind

        for (const m of item.modifiers || []) {
            const parsed = parseContainerModifier(modifierTextOf(m))
            if (!parsed) continue
            if (parsed.kind === 'BAG' || parsed.kind === 'PLATE') {
                if (!resolvedPlate) resolvedPlate = parsed.index
                resolvedKind = parsed.kind
            } else if (parsed.kind === 'SEPARATOR') {
                if (!resolvedSep) resolvedSep = parsed.index
            }
        }

        if (!resolvedPlate) resolvedPlate = 1
        lastPlate = resolvedPlate
        const implicitOffset = implicitSepOffsetByPlate.get(resolvedPlate) || 0
        if (!resolvedSep) resolvedSep = 1 + implicitOffset

        let container = containerMap.get(resolvedPlate)
        if (!container) {
            container = {
                plate: resolvedPlate,
                kind: resolvedKind,
                subMap: new Map<number, T[]>(),
            }
            containerMap.set(resolvedPlate, container)
        }
        if (!container.subMap.has(resolvedSep)) {
            container.subMap.set(resolvedSep, [])
        }
        container.subMap.get(resolvedSep)!.push(item)
    }

    const containers: KdsContainerGroup<T>[] = [...containerMap.values()]
        .sort((a, b) => a.plate - b.plate)
        .map(c => {
            const word =
                c.kind === 'PLATE'
                    ? isEs
                        ? 'PLATO'
                        : 'PLATE'
                    : isEs
                        ? 'BOLSA'
                        : 'BAG'
            const subgroups: KdsSeparatorSubgroup<T>[] = [...c.subMap.entries()]
                .sort((a, b) => a[0] - b[0])
                .map(([sepNum, subItems], idx) => ({
                    separatorGroup: sepNum,
                    label: isEs ? `GRUPO ${idx + 1}` : `GROUP ${idx + 1}`,
                    totalQty: subItems.reduce((sum, it) => sum + Math.max(1, Number(it.qty || 1)), 0),
                    items: subItems,
                }))

            return {
                plate: c.plate,
                kind: c.kind,
                label: `${word} ${c.plate}`,
                totalQty: subgroups.reduce((sum, s) => sum + s.totalQty, 0),
                hasSeparators: subgroups.length > 1,
                subgroups,
            }
        })

    const hasMultiContainers = containers.length > 1 || containers.some(c => c.plate > 1)
    const hasAnySeparators = containers.some(c => c.hasSeparators)

    return {
        hasMultiContainers,
        hasAnySeparators,
        showGroupedUi: hasMultiContainers || hasAnySeparators,
        containers,
    }
}

// -----------------------------------------------------------------------------
// Zero-Scroll Multi-Column KDS Packing & Next-Column Continuation Engine
// -----------------------------------------------------------------------------

export interface KdsLayoutTicketInput<TItem extends KdsGroupableItem> {
    key: string
    channel: KdsDiningChannel
    visibleItems: TItem[]
}

export interface KdsSliceSubgroup<TItem extends KdsGroupableItem> {
    separatorGroup: number
    subgroupIndex: number // 0-based index within the container
    label: string
    totalQty: number
    isContinuedFromPrev: boolean
    items: TItem[]
}

export interface KdsSliceContainer<TItem extends KdsGroupableItem> {
    plate: number
    kind: 'BAG' | 'PLATE'
    label: string
    totalQty: number
    hasSeparators: boolean
    isContinuedFromPrev: boolean
    subgroups: KdsSliceSubgroup<TItem>[]
}

export interface KdsTicketSlice<
    TTicket extends KdsLayoutTicketInput<TItem>,
    TItem extends KdsGroupableItem,
> {
    sliceKey: string
    ticket: TTicket
    ticketIndex: number
    partIndex: number // 1-based
    totalParts: number
    isContinuation: boolean
    continuesNext: boolean
    showGroupedUi: boolean
    hasMultiContainers: boolean
    hasAnySeparators: boolean
    containers: KdsSliceContainer<TItem>[]
    estimatedHeightPx: number
}

export interface KdsColumnLayoutResult<
    TTicket extends KdsLayoutTicketInput<TItem>,
    TItem extends KdsGroupableItem,
> {
    visibleColumns: number
    columns: Array<Array<KdsTicketSlice<TTicket, TItem>>>
    totalPages: number
}

export interface KdsColumnLayoutOptions {
    boardHeightPx: number
    boardWidthPx: number
    isTv: boolean
    isEs: boolean
    hasDtWindowFooter?: boolean
    isCompletedView?: boolean
    hasBulkAlarm?: (itemName: string) => boolean
    hasTicketExtraHeader?: (ticketKey: string) => number
}

interface FlatTicketEntry<TItem extends KdsGroupableItem> {
    container: KdsContainerGroup<TItem>
    subgroup: KdsSeparatorSubgroup<TItem>
    subgroupIndex: number
    item: TItem
    itemHeightPx: number
}

function estimateKdsItemHeightPx(
    item: KdsGroupableItem,
    showGroupedUi: boolean,
    isTv: boolean,
    hasBulkAlarm?: (itemName: string) => boolean
): number {
    let h = isTv ? 40 : 33
    const visibleMods = showGroupedUi
        ? filterNonContainerModifiers(item.modifiers || [])
        : item.modifiers || []
    if (visibleMods.length > 0) {
        // Each modifier renders cleanly on its own indented line (Toast KDS style)
        const lineH = isTv ? 22 : 18
        let rows = 0
        for (const m of visibleMods) {
            const len = modifierTextOf(m).length
            rows += Math.max(1, Math.ceil(len / (isTv ? 22 : 26)))
        }
        h += rows * lineH + 3
    }
    if (hasBulkAlarm && hasBulkAlarm(item.name)) {
        h += isTv ? 30 : 24
    }
    return h
}

/**
 * Packs KDS tickets strictly inside the measured viewport height (`Zero Vertical Scroll`),
 * flowing strictly **Left → Right, Row-First** (exact Toast KDS progression):
 * - Tickets #1..#N fill the top row Left → Right across all visible columns first (`Col 1 → Col 2 → ... → Col N`).
 * - Once the top row of the current page is filled, subsequent short tickets fill Row 2 Left → Right into
 *   columns with remaining vertical room (`Zero Vertical Scroll`).
 * - Tall tickets exceeding 1 full column automatically split across consecutive columns to the right with
 *   `CONT. (2/2)` headers — zero clipping, zero vertical scrolling.
 */
export function buildKdsColumnLayout<
    TTicket extends KdsLayoutTicketInput<TItem>,
    TItem extends KdsGroupableItem,
>(
    tickets: TTicket[],
    options: KdsColumnLayoutOptions
): KdsColumnLayoutResult<TTicket, TItem> {
    const colGapPx = 10
    const ticketGapPx = 10
    const minColWidth = options.isTv ? 280 : 240
    const safeBoardW = Math.max(minColWidth, Number(options.boardWidthPx) || 1080)
    const safeBoardH = Math.max(320, Number(options.boardHeightPx) || 680)
    const visibleColumns = Math.max(
        1,
        Math.min(5, Math.floor((safeBoardW + colGapPx) / (minColWidth + colGapPx)))
    )
    const maxColH = Math.max(260, safeBoardH - 44)

    // Calibrated heights for clean Toast-style cards (2-line header + centered dining option + crisp dashed separators / monochrome bag headers)
    const baseFirstHeaderH = options.isTv ? 88 : 76
    const contHeaderH = options.isTv ? 32 : 28
    const contFooterH = options.isTv ? 28 : 24
    const finalFooterH = options.hasDtWindowFooter ? 88 : 0
    const sepLineH = options.isTv ? 40 : 34
    const bagHeaderH = options.isTv ? 42 : 36

    const columns: Array<Array<KdsTicketSlice<TTicket, TItem>>> = []
    const colUsedH: number[] = []

    const ensurePage = (pageIdx: number) => {
        const needed = (pageIdx + 1) * visibleColumns
        while (columns.length < needed) {
            columns.push([])
            colUsedH.push(0)
        }
    }

    let curPage = 0
    ensurePage(0)

    for (let tIdx = 0; tIdx < tickets.length; tIdx++) {
        const ticket = tickets[tIdx]
        const grouped = buildKdsTicketGroups(ticket.visibleItems, ticket.channel, options.isEs)
        const extraHeaderPx = options.hasTicketExtraHeader ? options.hasTicketExtraHeader(ticket.key) : 0
        const firstHeaderH = baseFirstHeaderH + extraHeaderPx + (options.hasDtWindowFooter ? 36 : 0)

        // Flatten all items with their container/subgroup context and exact estimated heights
        const entries: FlatTicketEntry<TItem>[] = []
        for (const container of grouped.containers) {
            for (let sgIdx = 0; sgIdx < container.subgroups.length; sgIdx++) {
                const subgroup = container.subgroups[sgIdx]
                for (const item of subgroup.items) {
                    entries.push({
                        container,
                        subgroup,
                        subgroupIndex: sgIdx,
                        item,
                        itemHeightPx: estimateKdsItemHeightPx(
                            item,
                            grouped.showGroupedUi,
                            options.isTv,
                            options.hasBulkAlarm
                        ),
                    })
                }
            }
        }

        // Compute total height if rendered as a single unsplit ticket (flat white body + dashed separators + optional monochrome bag headers)
        const calcBlocksHeight = (sliceEntries: FlatTicketEntry<TItem>[], isFirstPart: boolean): number => {
            let h = (isFirstPart ? firstHeaderH : contHeaderH) + 12 // vertical body padding
            let prevPlate: number | null = null
            let prevGroupKey = ''
            for (let i = 0; i < sliceEntries.length; i++) {
                const ent = sliceEntries[i]
                const groupKey = `${ent.container.plate}:${ent.subgroup.separatorGroup}`
                if (grouped.hasMultiContainers && (prevPlate === null || ent.container.plate !== prevPlate)) {
                    h += bagHeaderH
                } else if (i > 0 && grouped.showGroupedUi && groupKey !== prevGroupKey) {
                    h += sepLineH
                }
                prevPlate = ent.container.plate
                prevGroupKey = groupKey
                h += ent.itemHeightPx
            }
            return h
        }

        const fullTicketH = calcBlocksHeight(entries, true) + finalFooterH

        const buildContainersForSlice = (
            sliceEntries: FlatTicketEntry<TItem>[],
            seenPlatesBefore: Set<number>,
            seenSubgroupsBefore: Set<string>
        ): KdsSliceContainer<TItem>[] => {
            const out: KdsSliceContainer<TItem>[] = []
            const byPlate = new Map<number, KdsSliceContainer<TItem>>()
            const bySubKey = new Map<string, KdsSliceSubgroup<TItem>>()

            for (const ent of sliceEntries) {
                let cObj = byPlate.get(ent.container.plate)
                if (!cObj) {
                    cObj = {
                        plate: ent.container.plate,
                        kind: ent.container.kind,
                        label: ent.container.label,
                        totalQty: ent.container.totalQty,
                        hasSeparators: ent.container.hasSeparators,
                        isContinuedFromPrev: seenPlatesBefore.has(ent.container.plate),
                        subgroups: [],
                    }
                    byPlate.set(ent.container.plate, cObj)
                    out.push(cObj)
                }
                const subKey = `${ent.container.plate}:${ent.subgroup.separatorGroup}`
                let sObj = bySubKey.get(subKey)
                if (!sObj) {
                    sObj = {
                        separatorGroup: ent.subgroup.separatorGroup,
                        subgroupIndex: ent.subgroupIndex,
                        label: ent.subgroup.label,
                        totalQty: ent.subgroup.totalQty,
                        isContinuedFromPrev: seenSubgroupsBefore.has(subKey),
                        items: [],
                    }
                    bySubKey.set(subKey, sObj)
                    cObj.subgroups.push(sObj)
                }
                sObj.items.push(ent.item)
            }
            return out
        }

        // Case 1 & 2: Fits completely inside a single column -> Row-First Left → Right placement
        if (entries.length === 0 || fullTicketH <= maxColH) {
            let chosenCol = -1
            let searchPage = curPage
            while (chosenCol === -1) {
                ensurePage(searchPage)
                const pageStart = searchPage * visibleColumns
                const pageEnd = pageStart + visibleColumns

                // Pass 1 (Top Row First, strictly Left → Right): find the first empty column on this page
                for (let c = pageStart; c < pageEnd; c++) {
                    if (columns[c].length === 0) {
                        chosenCol = c
                        break
                    }
                }

                // Pass 2 (Row 2, Row 3... strictly Left → Right): find the shallowest column with vertical room
                if (chosenCol === -1) {
                    let bestDepth = Number.POSITIVE_INFINITY
                    for (let c = pageStart; c < pageEnd; c++) {
                        const addGap = columns[c].length > 0 ? ticketGapPx : 0
                        if (colUsedH[c] + addGap + fullTicketH <= maxColH) {
                            const depth = columns[c].length
                            if (depth < bestDepth) {
                                bestDepth = depth
                                chosenCol = c
                            }
                        }
                    }
                }

                if (chosenCol === -1) {
                    searchPage += 1
                }
            }
            curPage = Math.max(curPage, Math.floor(chosenCol / visibleColumns))

            const slice: KdsTicketSlice<TTicket, TItem> = {
                sliceKey: `${ticket.key}::p1`,
                ticket,
                ticketIndex: tIdx,
                partIndex: 1,
                totalParts: 1,
                isContinuation: false,
                continuesNext: false,
                showGroupedUi: grouped.showGroupedUi,
                hasMultiContainers: grouped.hasMultiContainers,
                hasAnySeparators: grouped.hasAnySeparators,
                containers: buildContainersForSlice(entries, new Set(), new Set()),
                estimatedHeightPx: fullTicketH,
            }
            const addGap = columns[chosenCol].length > 0 ? ticketGapPx : 0
            columns[chosenCol].push(slice)
            colUsedH[chosenCol] += addGap + fullTicketH
            continue
        }

        // Case 3: Tall ticket exceeds 1 full column -> pre-slice cleanly, then place contiguously Left → Right
        const ticketSlices: Array<KdsTicketSlice<TTicket, TItem>> = []
        const seenPlates = new Set<number>()
        const seenSubgroups = new Set<string>()
        let cursor = 0

        while (cursor < entries.length) {
            const isFirstPart = ticketSlices.length === 0
            let usedH = (isFirstPart ? firstHeaderH : contHeaderH) + 12

            const sliceEntries: FlatTicketEntry<TItem>[] = []
            let openPlate: number | null = null
            let openGroupKey = ''

            while (cursor < entries.length) {
                const ent = entries[cursor]
                const isLastOverallItem = cursor === entries.length - 1
                const reserveBottom = isLastOverallItem ? finalFooterH : contFooterH

                const groupKey = `${ent.container.plate}:${ent.subgroup.separatorGroup}`
                let deltaH = ent.itemHeightPx
                if (grouped.hasMultiContainers && (openPlate === null || ent.container.plate !== openPlate)) {
                    deltaH += bagHeaderH
                } else if (sliceEntries.length > 0 && grouped.showGroupedUi && groupKey !== openGroupKey) {
                    deltaH += sepLineH
                }

                // Always guarantee >= 1 item per slice so we never loop forever on narrow heights
                if (sliceEntries.length > 0 && usedH + deltaH + reserveBottom > maxColH) {
                    break
                }

                sliceEntries.push(ent)
                usedH += deltaH
                openPlate = ent.container.plate
                openGroupKey = groupKey
                cursor += 1
            }

            const hasMore = cursor < entries.length
            const sliceHeight = usedH + (hasMore ? contFooterH : finalFooterH)
            const sliceContainers = buildContainersForSlice(sliceEntries, seenPlates, seenSubgroups)

            for (const ent of sliceEntries) {
                seenPlates.add(ent.container.plate)
                seenSubgroups.add(`${ent.container.plate}:${ent.subgroup.separatorGroup}`)
            }

            const partIndex = ticketSlices.length + 1
            ticketSlices.push({
                sliceKey: `${ticket.key}::p${partIndex}`,
                ticket,
                ticketIndex: tIdx,
                partIndex,
                totalParts: 1, // backfilled below
                isContinuation: partIndex > 1,
                continuesNext: hasMore,
                showGroupedUi: grouped.showGroupedUi,
                hasMultiContainers: grouped.hasMultiContainers,
                hasAnySeparators: grouped.hasAnySeparators,
                containers: sliceContainers,
                estimatedHeightPx: sliceHeight,
            })
        }

        const totalParts = ticketSlices.length
        for (const s of ticketSlices) {
            s.totalParts = totalParts
            s.continuesNext = s.partIndex < totalParts
        }

        // Find first contiguous run of empty columns for the multi-part ticket (preferring same page)
        let startCol = -1
        let searchPage = curPage
        while (startCol === -1) {
            ensurePage(searchPage)
            const pageStart = searchPage * visibleColumns
            const pageEnd = pageStart + visibleColumns
            const spanOnPage = Math.min(totalParts, visibleColumns)
            for (let c = pageStart; c <= pageEnd - spanOnPage; c++) {
                let allEmpty = true
                for (let k = 0; k < spanOnPage; k++) {
                    if (columns[c + k].length > 0) {
                        allEmpty = false
                        break
                    }
                }
                if (allEmpty) {
                    startCol = c
                    break
                }
            }
            if (startCol === -1) {
                searchPage += 1
            }
        }

        for (let i = 0; i < ticketSlices.length; i++) {
            const targetCol = startCol + i
            ensurePage(Math.floor(targetCol / visibleColumns))
            columns[targetCol].push(ticketSlices[i])
            colUsedH[targetCol] += ticketSlices[i].estimatedHeightPx
        }
        curPage = Math.max(curPage, Math.floor((startCol + ticketSlices.length - 1) / visibleColumns))
    }

    // Trim trailing completely empty pages while preserving column alignment inside used pages
    let lastNonEmptyCol = -1
    for (let i = columns.length - 1; i >= 0; i--) {
        if (columns[i].length > 0) {
            lastNonEmptyCol = i
            break
        }
    }
    const totalPages = lastNonEmptyCol < 0 ? 1 : Math.floor(lastNonEmptyCol / visibleColumns) + 1
    const totalColsToRender = lastNonEmptyCol < 0 ? 0 : Math.max(visibleColumns, lastNonEmptyCol + 1)
    const trimmedColumns = lastNonEmptyCol < 0 ? [] : columns.slice(0, totalColsToRender)

    return {
        visibleColumns,
        columns: trimmedColumns,
        totalPages,
    }
}

/** Aggregates open active ticket items into a real-time Toast-style ALL DAY production count list. */
export function aggregateAllDayCounts(
    tickets: Array<{ visibleItems: Array<{ name: string; qty: number; station: KdsStationId; done?: boolean }> }>,
    excludeDoneItems = true
): AllDayItemCount[] {
    const map = new Map<string, AllDayItemCount>()
    for (const tkt of tickets) {
        for (const it of tkt.visibleItems) {
            if (excludeDoneItems && it.done) continue
            const rawName = it.name.trim()
            if (!rawName || isSeparatorLineName(rawName)) continue
            const key = resolveToastKitchenName(rawName).trim().toLowerCase()
            if (!key) continue
            const prev = map.get(key)
            const q = Math.max(1, Number(it.qty || 1))
            if (prev) {
                prev.qty += q
            } else {
                map.set(key, { name: rawName, qty: q, station: it.station })
            }
        }
    }
    return [...map.values()].sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name, 'es'))
}

/**
 * Aggregates open active ticket items into grouped `ALL DAY` production counts with per-modifier
 * sub-groups (e.g. `18x Taco Asada` -> `12x Con Todo` / `6x Solo Carne`).
 */
export function aggregateAllDayWithModifiers(
    tickets: Array<{
        visibleItems: Array<{
            name: string
            qty: number
            station: KdsStationId
            done?: boolean
            modifiers?: Array<string | KdsNormalizedModifier>
        }>
    }>,
    excludeDoneItems = true,
    standardLabel = 'Estándar'
): AllDayGroupedEntry[] {
    const entryMap = new Map<
        string,
        {
            name: string
            qty: number
            station: KdsStationId
            subMap: Map<string, AllDayModifierSubgroup>
        }
    >()

    for (const tkt of tickets) {
        for (const it of tkt.visibleItems) {
            if (excludeDoneItems && it.done) continue
            const itemName = it.name.trim()
            if (!itemName || isSeparatorLineName(itemName)) continue
            const itemKey = resolveToastKitchenName(itemName).trim().toLowerCase()
            if (!itemKey) continue

            const q = Math.max(1, Number(it.qty || 1))
            let entry = entryMap.get(itemKey)
            if (!entry) {
                entry = {
                    name: itemName,
                    qty: 0,
                    station: it.station,
                    subMap: new Map<string, AllDayModifierSubgroup>(),
                }
                entryMap.set(itemKey, entry)
            }
            entry.qty += q

            const rawMods = Array.isArray(it.modifiers) ? it.modifiers : []
            const normalizedMods: KdsNormalizedModifier[] = []
            for (const m of rawMods) {
                if (typeof m === 'string') {
                    if (isContainerTagModifier(m)) continue
                    const parsed = normalizeKitchenModifier(m)
                    if (parsed) normalizedMods.push(parsed)
                } else if (m && typeof m === 'object' && typeof m.cleanLabel === 'string') {
                    if (isContainerTagModifier(m.cleanLabel)) continue
                    normalizedMods.push(m)
                }
            }

            const sortedModLabels = normalizedMods
                .map(m => (m.price > 0 ? `${m.baseLabel} (+$${m.price.toFixed(2)})` : m.cleanLabel))
                .filter(Boolean)
                .sort((a, b) => a.localeCompare(b, 'es'))

            const subLabel = sortedModLabels.length > 0 ? sortedModLabels.join(' · ') : standardLabel
            const subSig =
                sortedModLabels.length > 0
                    ? sortedModLabels
                        .map(s =>
                            s
                                .normalize('NFD')
                                .replace(/[\u0300-\u036f]/g, '')
                                .toLowerCase()
                                .replace(/\s+/g, ' ')
                                .trim()
                        )
                        .join('|')
                    : '__STANDARD__'

            const hasPaidExtra = normalizedMods.some(m => m.isPaidExtra)
            const hasSideNote = normalizedMods.some(m => m.isSideNote)
            const hasAlert = normalizedMods.some(m => m.isAlert)

            const prevSub = entry.subMap.get(subSig)
            if (prevSub) {
                prevSub.qty += q
                prevSub.hasPaidExtra = prevSub.hasPaidExtra || hasPaidExtra
                prevSub.hasSideNote = prevSub.hasSideNote || hasSideNote
                prevSub.hasAlert = prevSub.hasAlert || hasAlert
            } else {
                entry.subMap.set(subSig, {
                    signature: subSig,
                    label: subLabel,
                    qty: q,
                    hasPaidExtra,
                    hasSideNote,
                    hasAlert,
                })
            }
        }
    }

    return [...entryMap.values()]
        .map(entry => ({
            name: entry.name,
            qty: entry.qty,
            station: entry.station,
            subgroups: [...entry.subMap.values()].sort(
                (a, b) => b.qty - a.qty || a.label.localeCompare(b.label, 'es')
            ),
        }))
        .sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name, 'es'))
}

// -----------------------------------------------------------------------------
// Shift Review & Cash Drawer X-Report Deterministic Math (Zero-Division Safe)
// -----------------------------------------------------------------------------
export interface ShiftXReportOrderInput {
    store_number?: number
    business_date?: string | null
    dining_option?: string | null
    subtotal?: number | null
    tax_amount?: number | null
    total_amount?: number | null
    discount_amount?: number | null
    payment_method?: string | null
    payment_capture_mode?: string | null
    split_ebt_amount?: number | null
    split_secondary_amount?: number | null
    split_secondary_method?: string | null
    is_voided?: boolean | null
}

export interface ShiftXReportCashEventInput {
    store_number?: number
    business_date?: string | null
    event_type?: string | null
    amount?: number | null
}

export interface ShiftXReportSummary {
    orderCount: number
    paidOrderCount: number
    pendingWindowCount: number
    voidCount: number
    grossSales: number
    totalDiscounts: number
    netSales: number
    totalTax: number
    totalCollected: number
    avgTicket: number
    startingBank: number
    paidIns: number
    cashSales: number
    cardSales: number
    giftCardSales: number
    ebtFoodSales: number
    ebtCashSales: number
    deliverySales: number
    pendingWindowTotal: number
    safeDrops: number
    paidOuts: number
    cashRefunds: number
    noSaleCount: number
    expectedDrawerCash: number
    channels: {
        forHere: number
        toGo: number
        driveThru: number
        kiosk: number
        delivery: number
    }
}

const r2 = (n: number) => Math.round((Number.isFinite(n) ? n : 0) * 100) / 100

/**
 * Computes live Shift Review / X-Report cash drawer balance & channel breakdown for a store.
 * Guaranteed zero-division safe (`orderCount === 0 => avgTicket = 0`).
 */
export function computeShiftXReport(
    orders: ShiftXReportOrderInput[],
    cashEvents: ShiftXReportCashEventInput[],
    storeNumber: number,
    businessDate?: string | null
): ShiftXReportSummary {
    const storeOrders = (orders || []).filter(o => {
        if (Number(o.store_number || 0) !== storeNumber) return false
        if (businessDate && o.business_date && String(o.business_date) !== businessDate) return false
        return true
    })

    const storeEvents = (cashEvents || []).filter(ev => {
        if (Number(ev.store_number || 0) !== storeNumber) return false
        if (businessDate && ev.business_date && String(ev.business_date) !== businessDate) return false
        return true
    })

    let orderCount = 0
    let paidOrderCount = 0
    let pendingWindowCount = 0
    let voidCount = 0
    let grossSales = 0
    let totalDiscounts = 0
    let netSales = 0
    let totalTax = 0
    let totalCollected = 0
    let cashSales = 0
    let cardSales = 0
    let giftCardSales = 0
    let ebtFoodSales = 0
    let ebtCashSales = 0
    let deliverySales = 0
    let pendingWindowTotal = 0

    const channels = { forHere: 0, toGo: 0, driveThru: 0, kiosk: 0, delivery: 0 }

    for (const o of storeOrders) {
        if (o.is_voided) {
            voidCount += 1
            continue
        }
        const total = Math.max(0, Number(o.total_amount || 0))
        const tax = Math.max(0, Number(o.tax_amount || 0))
        const sub =
            o.subtotal !== null && o.subtotal !== undefined
                ? Math.max(0, Number(o.subtotal || 0))
                : Math.max(0, total - tax)
        const disc = Math.max(0, Number(o.discount_amount || 0))

        orderCount += 1
        grossSales += sub + disc
        totalDiscounts += disc
        netSales += sub
        totalTax += tax

        const method = String(o.payment_method || '').trim().toUpperCase()
        const capture = String(o.payment_capture_mode || '').trim().toUpperCase()
        if (method === 'PENDING_WINDOW' || capture === 'PENDING_WINDOW') {
            pendingWindowCount += 1
            pendingWindowTotal += total
            continue
        }

        // Channel breakdown uses pre-tax netSales (sub) on paid orders only (excludes PENDING_WINDOW from To Go!)
        const resolvedCh = resolveDiningChannel(o.dining_option).channel
        if (resolvedCh === 'FOR_HERE') channels.forHere += sub
        else if (resolvedCh === 'DRIVE_THRU') channels.driveThru += sub
        else if (resolvedCh === 'KIOSK') channels.kiosk += sub
        else if (isThirdPartyDeliveryChannel(resolvedCh)) channels.delivery += sub
        else channels.toGo += sub

        paidOrderCount += 1
        totalCollected += total

        if (method === 'CASH') {
            cashSales += total
        } else if (method === 'GIFT_CARD' || method === 'GIFTCARD' || method === 'GIFT_CARD_REDEEM') {
            giftCardSales += total
        } else if (method === 'EBT_CALFRESH' || method === 'EBT_FOOD') {
            ebtFoodSales += total
        } else if (method === 'EBT_CASH') {
            ebtCashSales += total
        } else if (method === 'UBER_EATS_API' || method === 'DOORDASH_API' || method === 'GRUBHUB_API') {
            deliverySales += total
        } else if (method === 'SPLIT_EBT_MIXED' || method === 'SPLIT_TENDER' || method === 'SPLIT') {
            const ebtPart = Math.max(0, Number(o.split_ebt_amount || 0))
            const secSummary = String(o.split_secondary_method || '').toUpperCase()
            ebtFoodSales += ebtPart
            if (secSummary.includes(':')) {
                for (const token of secSummary.split('+')) {
                    const [rawKey, amtStr] = token.split(':')
                    const mKey = String(rawKey || '').trim().toUpperCase()
                    const amt = Math.max(0, Number(amtStr || 0))
                    if (!amt) continue
                    if (mKey === 'CASH') cashSales += amt
                    else if (mKey === 'EBT_CASH') ebtCashSales += amt
                    else if (mKey === 'EBT_FOOD' || mKey === 'EBT_CALFRESH') ebtFoodSales += amt
                    else if (mKey === 'GIFT_CARD' || mKey === 'GIFTCARD' || mKey === 'GC') giftCardSales += amt
                    else cardSales += amt
                }
            } else {
                const secAmt = Math.max(0, Number(o.split_secondary_amount || Math.max(0, total - ebtPart)))
                if (secSummary.includes('GIFT')) giftCardSales += secAmt
                else if (secSummary.includes('EBT_CASH')) ebtCashSales += secAmt
                else if (secSummary.includes('CASH')) cashSales += secAmt
                else cardSales += secAmt
            }
        } else {
            cardSales += total
        }
    }

    let startingBank = 0
    let paidIns = 0
    let safeDrops = 0
    let paidOuts = 0
    let cashRefunds = 0
    let noSaleCount = 0

    for (const ev of storeEvents) {
        const kind = String(ev.event_type || '').trim().toUpperCase()
        const amt = Math.max(0, Number(ev.amount || 0))
        if (kind === 'STARTING_BANK') startingBank += amt
        else if (kind === 'PAID_IN' || kind === 'CASH_IN') paidIns += amt
        else if (kind === 'CASH_DROP' || kind === 'SAFE_DROP') safeDrops += amt
        else if (kind === 'PAY_OUT' || kind === 'PAID_OUT') paidOuts += amt
        else if (kind === 'CASH_REFUND') cashRefunds += amt
        else if (kind === 'NO_SALE') noSaleCount += 1
    }

    const expectedDrawerCash = r2(startingBank + paidIns + cashSales - safeDrops - paidOuts - cashRefunds)
    const avgTicket = paidOrderCount > 0 ? r2(totalCollected / paidOrderCount) : 0

    return {
        orderCount,
        paidOrderCount,
        pendingWindowCount,
        voidCount,
        grossSales: r2(grossSales),
        totalDiscounts: r2(totalDiscounts),
        netSales: r2(netSales),
        totalTax: r2(totalTax),
        totalCollected: r2(totalCollected),
        avgTicket,
        startingBank: r2(startingBank),
        paidIns: r2(paidIns),
        cashSales: r2(cashSales),
        cardSales: r2(cardSales),
        giftCardSales: r2(giftCardSales),
        ebtFoodSales: r2(ebtFoodSales),
        ebtCashSales: r2(ebtCashSales),
        deliverySales: r2(deliverySales),
        pendingWindowTotal: r2(pendingWindowTotal),
        safeDrops: r2(safeDrops),
        paidOuts: r2(paidOuts),
        cashRefunds: r2(cashRefunds),
        noSaleCount,
        expectedDrawerCash,
        channels: {
            forHere: r2(channels.forHere),
            toGo: r2(channels.toGo),
            driveThru: r2(channels.driveThru),
            kiosk: r2(channels.kiosk),
            delivery: r2(channels.delivery),
        },
    }
}

/** Canonical Tacos Gavilan KDS protein shorthand tags matching live Toast `kitchenName` conventions. */
export function compactKitchenProteinTag(itemName: string): string | null {
    const norm = String(itemName || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
    if (/\basada\b|\bsteak\b/.test(norm)) return 'A'
    if (/\bpastor\b|\bal pastor\b/.test(norm)) return 'PAS'
    if (/\bchorizo\b/.test(norm)) return 'CHO'
    if (/\bpollo\b|\bchicken\b/.test(norm)) return 'PO'
    if (/\bcabeza\b/.test(norm)) return 'CAB'
    if (/\blengua\b/.test(norm)) return 'LEN'
    if (/\bcarnitas\b/.test(norm)) return 'CAR'
    if (/\bbuche\b/.test(norm)) return 'BU'
    return null
}

export const VOID_REASON_KEYS = [
    'cancelled_order',
    'out_of_stock',
    'declined_no_funds',
    'refund',
    'training',
    'testing',
] as const

export const NO_SALE_REASON_KEYS = [
    'make_change',
    'verify_cash',
    'drawer_jam',
    'retrieve_receipt',
    'manager_audit',
] as const

export const PAID_OUT_REASON_KEYS = [
    'cogs_materials_supplies',
    'ice_purchase',
    'emergency_supplies',
    'customer_refund',
    'minor_maintenance',
    'other_expense',
] as const

export const SAFE_DROP_REASON_KEYS = [
    'scheduled_drop',
    'drawer_limit',
    'shift_close',
] as const
