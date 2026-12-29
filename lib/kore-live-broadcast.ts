/**
 * @module lib/kore-live-broadcast
 * @description Contrato compartido y utilidades puras para la transmisión en tiempo real
 *   (Supabase Realtime Broadcast, cero escrituras en PostgreSQL) de la orden viva que Kore está
 *   tomando en Torre 1 / Torre 2 hacia la Pantalla Completa de Captura para Cajeras
 *   (`KoreCashierFullscreenBoard`).
 *
 * @businessRules
 * - **Cero carga a PostgreSQL (`ci_small`)**: usa exclusivamente Supabase Realtime Broadcast efímero
 *   por canal `kore-dt-live:store-{storeId}:lane-{1|2}`; jamás escribe filas por cada palabra hablada.
 * - **Captura ágil en Toast POS**: clasifica modificadores en 3 niveles visuales de alto contraste
 *   (`exclusion` rojo para `No ...`/`Sin ...`, `prep` ámbar para `Tortilla No Grasa`, `1 Tortilla`,
 *   `En Aluminio`, `Partido en Dos`, `Carne Dorada`, etc., y `addon` esmeralda/neutro para condimentos
 *   y extras) y detecta modificaciones o eliminaciones de líneas ya palomeadas por la cajera para
 *   desmarcarlas automáticamente y alertar cambio.
 * - **Silencio total en Mini PC**: la pantalla espejo nunca reproduce audio ni toca `COM3` para no
 *   interferir con Behringer UFO202 ni con Kore en Edge.
 *
 * @dataFlow
 * - Host (`KoreDriveThruSimulator` en Mini PC o navegador activo) -> `buildKoreLiveBroadcastSnapshot`
 *   -> Supabase Broadcast `state_snapshot` -> Mirror (`KoreCashierFullscreenBoard` en cualquier pantalla
 *   de caja/tableta) -> renderizado en pantalla completa.
 * - Al conectar una pantalla espejo, emite `request_snapshot` y el Host responde de inmediato con el
 *   estado vigente para hidratar órdenes ya en curso en `< 150 ms`.
 *
 * @notes
 * - `transcript` en el payload se recorta a las últimas `24` entradas útiles (`customer`/`kore`/`cashier`)
 *   para mantener cada mensaje Broadcast pequeño (`< 8 KB`) y ultrarrápido.
 * - [2026-12-15] Incluye utilidades puras e isomórficas de reconexión exponencial con jitter (`1.5s..15s`),
 *   watchdog pasivo de latido (`22s`), token de sesión inmune a reconexiones (preservación 100% de
 *   `checkedLineIds`), archivado de carro anterior (`90s` Bumper-to-Bumper), pulso de llegada (`6s`),
 *   detección de override de condimentos de café (`>7` Toast POS) / empaque separado y chips detallados
 *   de líneas eliminadas.
 * - [2026-12-23] TEG-KoreNative v1.6.0: añade `#so=${subOrder}` a `buildCashierOrderLineSignature`, exporta
 *   `groupOrderLinesBySubOrder(order, taxRatePct, opts?)` con soporte `applyTacoTuesday: true`, y suprime el
 *   falso badge `Empaque separado` cuando `line.notes` es únicamente `"Orden N"` y `subOrder` ya existe.
 */

import { computeKoreTotals, type KoreOrderLine, type KoreOrderState, type KoreOrderTotals } from '@/lib/drive-thru-kore-order'

export type KoreLiveLaneNumber = 1 | 2

export type KoreLiveBroadcastPhase = 'idle' | 'requesting' | 'connecting' | 'live' | 'ending' | 'ended' | 'error'

export interface KoreLiveTranscriptItem {
    id: string
    role: 'customer' | 'kore' | 'cashier' | 'system'
    text: string
    final: boolean
    at?: string
}

export interface KoreLiveBroadcastSnapshot {
    v: 1
    storeId: number
    storeName: string
    customerStoreName: string | null
    laneNum: KoreLiveLaneNumber
    phase: KoreLiveBroadcastPhase
    order: KoreOrderState
    totals: KoreOrderTotals
    taxRatePct: number | null
    taxIsEstimate: boolean
    transcript: KoreLiveTranscriptItem[]
    interimText: string
    vehiclePresent: boolean | null
    koreSpeaking: boolean
    cashierTakeoverActive?: boolean
    nativeMode?: 'live' | 'shadow-only'
    elapsedSec: number
    resetKey: number
    emittedAtMs: number
}

export type CashierModifierTone = 'exclusion' | 'prep' | 'addon'

export interface CashierLineDiffResult {
    addedLineIds: string[]
    modifiedLineIds: string[]
    removedLines: KoreOrderLine[]
    nextSignatures: Record<string, string>
}

export const KORE_LIVE_BROADCAST_EVENT_SNAPSHOT = 'state_snapshot'
export const KORE_LIVE_BROADCAST_EVENT_REQUEST = 'request_snapshot'
export const KORE_LIVE_BROADCAST_EVENT_CONTROL = 'remote_control'
export const KORE_LIVE_BROADCAST_EVENT_DRIVER_ARRIVAL = 'driver_pickup_arrival'
export const KORE_LIVE_BROADCAST_EVENT_DRIVER_ACK = 'driver_pickup_ack'

export interface KoreDriverArrivalOrderItem {
    customerName: string
    orderCode?: string
    lookupStatus?: string
    matchedDisplayNumber?: string | null
    matchedShortKey?: string | null
    itemsCount?: number | null
    packedAndSealed?: boolean
}

export interface KoreDriverArrivalBroadcastPayload {
    v: 1
    alertId: string
    storeId: number
    laneNum: KoreLiveLaneNumber
    platform: string
    orders: KoreDriverArrivalOrderItem[]
    windowNumber: 2
    confirmed: boolean
    emittedAtMs: number
}

export interface KoreDriverArrivalAckPayload {
    alertId: string
    storeId: number
    laneNum?: KoreLiveLaneNumber
    acknowledgedBy?: string
    acknowledgedAtMs: number
}

export type KoreLiveControlAction = 'start' | 'stop' | 'takeover' | 'release_takeover' | 'set_live' | 'set_shadow'

export interface KoreLiveControlPayload {
    action: KoreLiveControlAction
    storeId: number
    laneNum: KoreLiveLaneNumber
    requestedAtMs: number
}

/** Construye el nombre canónico del canal Broadcast de Supabase para una tienda y torre (`1` o `2`). */
export function buildKoreLiveLaneChannelName(storeId: number, laneNum: KoreLiveLaneNumber): string {
    const safeStore = Number.isInteger(storeId) && storeId > 0 ? storeId : 0
    const safeLane: KoreLiveLaneNumber = laneNum === 2 ? 2 : 1
    return `kore-dt-live:store-${safeStore}:lane-${safeLane}`
}

/** Traduce el selector interno de canal de audio (`left` / `right` / `both`) al número de torre (`1` o `2`). */
export function resolveKoreLaneNumberFromAudioChannel(laneAudioChannel: 'both' | 'left' | 'right'): KoreLiveLaneNumber {
    return laneAudioChannel === 'right' ? 2 : 1
}

/** Firma determinista de una línea para detectar ediciones (cantidad, modificadores, notas o nombre). */
export function buildCashierOrderLineSignature(line: KoreOrderLine): string {
    const mods = Array.isArray(line.modifiers)
        ? line.modifiers
              .map(m => `${m.quantity ?? 1}x${String(m.guid || m.name || '').trim().toLowerCase()}`)
              .sort()
              .join('|')
        : ''
    const notes = String(line.notes || '').trim().toLowerCase()
    const rawSub = (line as { subOrder?: unknown }).subOrder
    const subOrder = typeof rawSub === 'number' && Number.isFinite(rawSub) && rawSub >= 1 ? Math.floor(rawSub) : 1
    return `${line.quantity}#${String(line.name || '').trim().toLowerCase()}#${line.lineTotalCents}#${mods}#${notes}#so=${subOrder}`
}

export interface KoreSubOrderGroup {
    subOrder: number
    lines: KoreOrderLine[]
    totals: KoreOrderTotals
    isActive: boolean
}

export interface GroupOrderLinesBySubOrderOptions {
    applyTacoTuesday?: boolean
    now?: Date
}

function normalizePositiveSubOrderInt(value: unknown): number {
    const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0
    return n >= 1 ? Math.min(4, n) : 1
}

/**
 * Agrupa las líneas de una orden por `subOrder` (`1..4`) con subtotal/impuesto/total independientes.
 * Si solo existe 1 orden normal (`expectedSubOrders <= 1`, `activeSubOrder <= 1` y líneas sin `subOrder >= 2`),
 * devuelve un único grupo plano (`subOrder: 1`) sin alterar la vista clásica.
 */
export function groupOrderLinesBySubOrder(
    order: KoreOrderState,
    taxRatePct: number | null | undefined,
    opts?: GroupOrderLinesBySubOrderOptions
): KoreSubOrderGroup[] {
    const lines = Array.isArray(order?.lines) ? order.lines : []
    const orderMeta = order as { expectedSubOrders?: unknown; activeSubOrder?: unknown }
    const expected = normalizePositiveSubOrderInt(orderMeta?.expectedSubOrders)
    const active = normalizePositiveSubOrderInt(orderMeta?.activeSubOrder)

    const bySubOrder = new Map<number, KoreOrderLine[]>()
    let maxSubOrder = Math.max(1, expected, active)

    for (const line of lines) {
        const rawSub = (line as { subOrder?: unknown }).subOrder
        const sub = normalizePositiveSubOrderInt(rawSub)
        if (sub > maxSubOrder) maxSubOrder = sub
        const bucket = bySubOrder.get(sub)
        if (bucket) bucket.push(line)
        else bySubOrder.set(sub, [line])
    }

    const totalOpts = opts?.applyTacoTuesday
        ? { applyTacoTuesday: true, ...(opts.now ? { now: opts.now } : {}) }
        : undefined

    const groups: KoreSubOrderGroup[] = []
    for (let sub = 1; sub <= maxSubOrder; sub++) {
        const subLines = bySubOrder.get(sub) || []
        if (subLines.length === 0 && sub > expected && sub !== active) continue
        groups.push({
            subOrder: sub,
            lines: subLines,
            totals: computeKoreTotals({ ...order, lines: subLines }, taxRatePct, totalOpts),
            isActive: order.status === 'building' && sub === active && maxSubOrder >= 2,
        })
    }

    if (groups.length === 0) {
        groups.push({
            subOrder: 1,
            lines: [],
            totals: computeKoreTotals({ ...order, lines: [] }, taxRatePct, totalOpts),
            isActive: false,
        })
    }

    return groups
}

/**
 * Compara las firmas previas de la comanda contra las líneas actuales para:
 * - Resaltar líneas nuevas (`addedLineIds`)
 * - Desmarcar y alertar líneas modificadas por el cliente (`modifiedLineIds`)
 * - Mostrar aviso temporal de líneas eliminadas (`removedLines`)
 */
export function computeCashierLineChanges(
    prevLines: readonly KoreOrderLine[],
    prevSignatures: Readonly<Record<string, string>>,
    nextLines: readonly KoreOrderLine[]
): CashierLineDiffResult {
    const nextSignatures: Record<string, string> = {}
    const addedLineIds: string[] = []
    const modifiedLineIds: string[] = []
    const nextIds = new Set<string>()

    for (const line of nextLines) {
        const sig = buildCashierOrderLineSignature(line)
        nextSignatures[line.lineId] = sig
        nextIds.add(line.lineId)
        const prevSig = prevSignatures[line.lineId]
        if (prevSig === undefined) {
            addedLineIds.push(line.lineId)
        } else if (prevSig !== sig) {
            modifiedLineIds.push(line.lineId)
        }
    }

    const removedLines: KoreOrderLine[] = []
    for (const oldLine of prevLines) {
        if (!nextIds.has(oldLine.lineId)) {
            removedLines.push(oldLine)
        }
    }

    return { addedLineIds, modifiedLineIds, removedLines, nextSignatures }
}

const EXCLUSION_MOD_RE = /^(?:no|sin|without)\b|\b(?:sin\s+(?:cebolla|cilantro|frijol|arroz|crema|queso|salsa|chile|lechuga|tomate|mayonesa|hielo|grasa|aceite|plato|partir))\b/i
const PREP_MOD_RE =
    /\b(?:tortilla\s+no\s+grasa|carne\s+no\s+grasa|1\s+tortilla|carne\s+picada|en\s+aluminio|no\s+plato|protein\s+style|no\s+partir|partido\s+en\s+dos|partido\s+4|dorad[ao]|tostad[ao]|half\s+|mitad|aparte|on\s+the\s+side|on\s+the\s+chips|poco\s+hielo|sin\s+hielo|extra\s+hielo|separad[oa]s?|flour|maiz|corn)\b/i

/** Clasifica cada modificador para colorearlo de forma instantánea en la pantalla de captura de caja. */
export function classifyCashierModifierTone(modifierName: string): CashierModifierTone {
    const clean = String(modifierName ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
    if (!clean) return 'addon'
    // Tortilla No Grasa / Carne No Grasa / No Plato / No Partir son instrucciones de preparación (ámbar)
    if (PREP_MOD_RE.test(clean)) return 'prep'
    if (EXCLUSION_MOD_RE.test(clean)) return 'exclusion'
    return 'addon'
}

/** Construye un snapshot compacto y seguro para emitir por Supabase Realtime Broadcast (`< 8 KB`). */
export function buildKoreLiveBroadcastSnapshot(params: {
    storeId: number
    storeName: string
    customerStoreName: string | null
    laneNum: KoreLiveLaneNumber
    phase: KoreLiveBroadcastPhase
    order: KoreOrderState
    totals: KoreOrderTotals
    taxRatePct: number | null
    taxIsEstimate: boolean
    transcript: readonly KoreLiveTranscriptItem[]
    interimText: string
    vehiclePresent: boolean | null
    koreSpeaking: boolean
    cashierTakeoverActive?: boolean
    nativeMode?: 'live' | 'shadow-only'
    elapsedSec: number
    resetKey: number
}): KoreLiveBroadcastSnapshot {
    const compactTranscript = params.transcript
        .filter(e => e.role !== 'system')
        .slice(-24)
        .map(e => ({
            id: e.id,
            role: e.role,
            text: String(e.text || '').slice(0, 400),
            final: Boolean(e.final),
            ...(e.at ? { at: e.at } : {}),
        }))

    return {
        v: 1,
        storeId: params.storeId,
        storeName: params.storeName,
        customerStoreName: params.customerStoreName,
        laneNum: params.laneNum,
        phase: params.phase,
        order: params.order,
        totals: params.totals,
        taxRatePct: params.taxRatePct,
        taxIsEstimate: params.taxIsEstimate,
        transcript: compactTranscript,
        interimText: String(params.interimText || '').slice(0, 320),
        vehiclePresent: params.vehiclePresent,
        koreSpeaking: params.koreSpeaking,
        cashierTakeoverActive: Boolean(params.cashierTakeoverActive),
        ...(params.nativeMode ? { nativeMode: params.nativeMode } : {}),
        elapsedSec: Number.isFinite(params.elapsedSec) ? Math.max(0, Math.round(params.elapsedSec)) : 0,
        resetKey: params.resetKey,
        emittedAtMs: Date.now(),
    }
}

export const KORE_LIVE_RECONNECT_BASE_MS = 1_500
export const KORE_LIVE_RECONNECT_MAX_MS = 15_000
export const KORE_LIVE_HOST_HEARTBEAT_WATCHDOG_MS = 22_000
export const KORE_PREVIOUS_CAR_TTL_MS = 90_000
export const KORE_NEW_CAR_PULSE_MS = 6_000

/**
 * Calcula el retraso de re-suscripción con backoff exponencial (`1.5s -> 3s -> 6s -> 12s -> máx 15s`)
 * y jitter acotado (`±10%`, nunca superior a `15_000 ms`).
 */
export function computeKoreBroadcastReconnectDelayMs(attempt: number, jitterSeed?: number): number {
    const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.min(10, Math.floor(attempt)) : 0
    const rawBase = KORE_LIVE_RECONNECT_BASE_MS * Math.pow(2, safeAttempt)
    const cappedBase = Math.min(KORE_LIVE_RECONNECT_MAX_MS, rawBase)
    const seed =
        typeof jitterSeed === 'number' && Number.isFinite(jitterSeed)
            ? Math.min(1, Math.max(0, jitterSeed))
            : Math.random()
    const jitterFactor = 0.9 + seed * 0.2
    return Math.min(KORE_LIVE_RECONNECT_MAX_MS, Math.max(1_200, Math.round(cappedBase * jitterFactor)))
}

/**
 * Resuelve el token único de orden activa sin caer jamás a `:0` cuando el espejo aún espera señal
 * o está reconectándose sobre la misma tienda y torre, evitando borrar `checkedLineIds`.
 */
export function resolveCashierResetToken(params: {
    useLocalFeed: boolean
    storeId: number
    watchLane: KoreLiveLaneNumber
    localResetKey: number
    remoteSnapshot: Pick<KoreLiveBroadcastSnapshot, 'storeId' | 'laneNum' | 'resetKey'> | null
}): string | null {
    if (params.useLocalFeed) {
        return `local:${params.storeId}:${params.watchLane}:${params.localResetKey}`
    }
    const snap = params.remoteSnapshot
    if (!snap || snap.storeId !== params.storeId || snap.laneNum !== params.watchLane) {
        return null
    }
    return `remote:${params.storeId}:${params.watchLane}:${snap.resetKey}`
}

export interface CashierArchivedCarOrder {
    resetToken: string
    laneNum: KoreLiveLaneNumber
    order: KoreOrderState
    totals: KoreOrderTotals
    checkedLineIds: Record<string, boolean>
    autoExpanded: boolean
    archivedAtMs: number
    expiresAtMs: number
}

/**
 * Construye el respaldo temporal (`90 s`) de la orden saliente cuando entra un carro nuevo pegado atrás
 * (`Bumper-to-Bumper`). Se auto-expande si quedaron líneas sin capturar en Toast POS y nace colapsado
 * si todas las líneas ya estaban palomeadas.
 */
export function buildArchivedPreviousCarOrder(params: {
    outgoingResetToken: string | null
    incomingResetToken: string | null
    laneNum: KoreLiveLaneNumber
    outgoingLaneNum: KoreLiveLaneNumber | null
    outgoingOrder: KoreOrderState | null
    outgoingTotals: KoreOrderTotals | null
    outgoingCheckedLineIds: Readonly<Record<string, boolean>>
    nowMs?: number
}): CashierArchivedCarOrder | null {
    const {
        outgoingResetToken,
        incomingResetToken,
        laneNum,
        outgoingLaneNum,
        outgoingOrder,
        outgoingTotals,
        outgoingCheckedLineIds,
    } = params
    if (!outgoingResetToken || !incomingResetToken || outgoingResetToken === incomingResetToken) {
        return null
    }
    if (outgoingLaneNum !== laneNum || !outgoingOrder || !outgoingTotals) {
        return null
    }
    const lines = Array.isArray(outgoingOrder.lines) ? outgoingOrder.lines : []
    const driverOrders = Array.isArray(outgoingOrder.driverPickup?.orders)
        ? outgoingOrder.driverPickup.orders
        : []
    if (lines.length === 0 && driverOrders.length === 0) {
        return null
    }
    const checkedCopy: Record<string, boolean> = {}
    let checkedCount = 0
    for (const line of lines) {
        if (outgoingCheckedLineIds[line.lineId]) {
            checkedCopy[line.lineId] = true
            checkedCount += 1
        }
    }
    const autoExpanded = lines.length > 0 ? checkedCount < lines.length : false
    const now = typeof params.nowMs === 'number' && Number.isFinite(params.nowMs) ? params.nowMs : Date.now()

    return {
        resetToken: outgoingResetToken,
        laneNum,
        order: {
            ...outgoingOrder,
            lines: lines.map(l => ({
                ...l,
                modifiers: Array.isArray(l.modifiers) ? l.modifiers.map(m => ({ ...m })) : [],
            })),
            ...(outgoingOrder.driverPickup
                ? {
                      driverPickup: {
                          ...outgoingOrder.driverPickup,
                          orders: driverOrders.map(o => ({ ...o })),
                      },
                  }
                : {}),
        },
        totals: { ...outgoingTotals },
        checkedLineIds: checkedCopy,
        autoExpanded,
        archivedAtMs: now,
        expiresAtMs: now + KORE_PREVIOUS_CAR_TTL_MS,
    }
}

function isLiveActiveBroadcastPhase(phase: KoreLiveBroadcastPhase): boolean {
    return phase === 'live' || phase === 'connecting' || phase === 'requesting'
}

/**
 * Detecta flanco de subida de llegada de vehículo en Torre (`J1` o inicio de nueva sesión viva)
 * para encender el indicador pulsante de `6 s`.
 */
export function shouldTriggerNewCarArrivalPulse(params: {
    prevVehiclePresent: boolean | null
    nextVehiclePresent: boolean | null
    prevPhase: KoreLiveBroadcastPhase
    nextPhase: KoreLiveBroadcastPhase
    prevResetToken: string | null
    nextResetToken: string | null
}): boolean {
    if (params.prevVehiclePresent !== true && params.nextVehiclePresent === true) {
        return true
    }
    if (!isLiveActiveBroadcastPhase(params.prevPhase) && isLiveActiveBroadcastPhase(params.nextPhase)) {
        return true
    }
    if (
        params.prevResetToken !== null &&
        params.nextResetToken !== null &&
        params.prevResetToken !== params.nextResetToken &&
        (isLiveActiveBroadcastPhase(params.nextPhase) || params.nextVehiclePresent === true)
    ) {
        return true
    }
    return false
}

export const COFFEE_CONDIMENT_OVERFLOW_NOTE_RE =
    /\b(\d+)x\s+(?:Sugar(?:\s+in\s+the\s+Raw)?|Liquid\s+Creamer|Coffee\s*Mate|Splenda|Stevia|Equal|Sweet'?N\s*Low|Half\s*(?:&|and)\s*Half)\b/i

export const SEPARATE_PACKAGING_NOTE_RE =
    /(?:separad|\bbolsas?\b|\bsplit\b|plato\s+aparte|charola\s+aparte|empacar\s+aparte|\borden\s*#?\s*\d+\b)/i

export const PURE_SUBORDER_NOTE_RE = /^\[?\s*orden\s*#?\s*\d+\s*\]?$/i

export interface CashierLineNoteAlerts {
    hasCondimentExactQtyOverride: boolean
    hasSeparatePackaging: boolean
}

/**
 * Analiza `line.notes` para detectar:
 * 1) Cantidades reales de azúcar/crema que superaron el tope `maxSelections = 7` de Toast POS.
 * 2) Instrucciones de empaque separado (`Separados 3 y 5`, `En otra bolsa`, `Split`, `Plato aparte`),
 *    evitando falsos positivos con `"crema aparte"`, `"salsa aparte"` o una etiqueta pura `"Orden N"`
 *    cuando la línea ya trae `subOrder`.
 */
export function analyzeCashierLineNotes(
    notes: string | null | undefined,
    subOrder?: number | null
): CashierLineNoteAlerts {
    const raw = String(notes ?? '').trim()
    if (!raw) {
        return { hasCondimentExactQtyOverride: false, hasSeparatePackaging: false }
    }
    const accentFree = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    const hasSubOrder = typeof subOrder === 'number' && Number.isInteger(subOrder) && subOrder >= 1
    const isPureSubOrderLabel = hasSubOrder && PURE_SUBORDER_NOTE_RE.test(accentFree.trim())
    return {
        hasCondimentExactQtyOverride: COFFEE_CONDIMENT_OVERFLOW_NOTE_RE.test(raw),
        hasSeparatePackaging: isPureSubOrderLabel ? false : SEPARATE_PACKAGING_NOTE_RE.test(accentFree),
    }
}

/**
 * Formatea un chip de línea eliminada incluyendo sus modificadores y notas entre paréntesis
 * (`2× Taco Asada (Sin Cebolla)`) para desambiguar líneas homónimas en Toast POS.
 */
export function formatCashierRemovedLineChip(
    line: Pick<KoreOrderLine, 'quantity' | 'name' | 'modifiers' | 'notes'>
): string {
    const base = `${line.quantity}× ${String(line.name || '').trim()}`
    const details: string[] = []
    if (Array.isArray(line.modifiers)) {
        for (const m of line.modifiers) {
            const mName = String(m?.name || '').trim()
            if (!mName) continue
            const qty = Number.isInteger(m.quantity) && m.quantity > 1 ? `${m.quantity}× ` : ''
            details.push(`${qty}${mName}`)
        }
    }
    const cleanNote = String(line.notes || '').trim()
    if (cleanNote) {
        details.push(cleanNote.length > 48 ? `${cleanNote.slice(0, 45).trimEnd()}…` : cleanNote)
    }
    if (details.length === 0) return base
    return `${base} (${details.join(', ')})`
}
