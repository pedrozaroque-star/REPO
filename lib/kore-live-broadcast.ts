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
 */

import type { KoreOrderLine, KoreOrderState, KoreOrderTotals } from '@/lib/drive-thru-kore-order'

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

export type KoreLiveControlAction = 'start' | 'stop' | 'takeover' | 'release_takeover'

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
    return `${line.quantity}#${String(line.name || '').trim().toLowerCase()}#${line.lineTotalCents}#${mods}#${notes}`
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
        elapsedSec: Number.isFinite(params.elapsedSec) ? Math.max(0, Math.round(params.elapsedSec)) : 0,
        resetKey: params.resetKey,
        emittedAtMs: Date.now(),
    }
}
