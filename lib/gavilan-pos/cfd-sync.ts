/**
 * @module lib/gavilan-pos/cfd-sync
 * @description Protocolo ligero y determinista de sincronización bidireccional en vivo entre la Caja Registradora
 *              (`/gavilan-pos/terminal`) y la Pantalla Cliente CFD (`/gavilan-pos/cfd`) usando `BroadcastChannel`,
 *              instantánea en `localStorage` (para recuperación inmediata) y puente opcional HTTP `/api/gavilan-pos/cfd-state`
 *              para operación en tabletas separadas sobre LAN.
 *
 * @businessRules
 * - Marca estricta `Tacos Gavilan`, moneda `USD`, sin pasteles de cumpleaños (upsells: Horchata, Jamaica,
 *   Guacamole & Chips, Flan, Cheesecake).
 * - Nombres públicos de sucursales LA (#5, #6, #7) siempre formateados vía `lib/customer-store-names.ts`.
 * - Cero polling agresivo ni `SELECT *`; toda lectura de red respeta `AbortController` y `visibilityState`.
 *
 * @dataFlow
 * - Caja (`terminal/page.tsx`) -> `publishCfdSnapshot()` -> `BroadcastChannel('gavilan_pos_cfd_v1')` + Supabase Realtime Broadcast (`gavilan_pos_cfd_store_<n>`) + `localStorage` + `POST /api/gavilan-pos/cfd-state`.
 * - CFD (`cfd/page.tsx`) -> `sendCfdGuestMessage()` -> `BroadcastChannel` + Supabase Realtime Broadcast + HTTP bridge -> Caja aplica Loyalty, Propina, Firma, Recibo o Upsell (deduplicado por `eventId`).
 */

import { getSupabaseClient } from '@/lib/supabase'

export const CFD_CHANNEL_NAME = 'gavilan_pos_cfd_v1'
export const CFD_STORAGE_KEY_PREFIX = 'gavilan_pos_cfd_snapshot_v1_'

export function getCfdRealtimeTopic(storeNumber: number): string {
    const clean = Math.max(1, Math.min(99, Math.floor(Number(storeNumber) || 14)))
    return `gavilan_pos_cfd_store_${clean}`
}

export type CfdStage = 'STANDBY' | 'ORDERING' | 'TIP_SIGN' | 'RECEIPT' | 'THANK_YOU'
export type CfdReceiptChoice = 'PRINT' | 'SMS' | 'EMAIL' | 'NONE'

export interface CfdCartLineSnapshot {
    id: string
    name: string
    qty: number
    unitPrice: number
    lineTotal: number
    modifiers: string[]
    plate: number
}

export interface CfdUpsellItem {
    id: string
    guid: string
    nameEs: string
    nameEn: string
    price: number
    prepStation: 'PARRILLA' | 'LINEA' | 'TORTILLAS' | 'BEBIDAS' | 'NONE'
    tagEs: string
    tagEn: string
}

export const CFD_DEFAULT_UPSELLS: CfdUpsellItem[] = [
    {
        id: 'upsell-horchata',
        guid: 'upsell-large-horchata',
        nameEs: 'Agua de Horchata Grande (32oz)',
        nameEn: 'Large Horchata (32oz)',
        price: 4.49,
        prepStation: 'BEBIDAS',
        tagEs: 'Favorita',
        tagEn: 'Best Seller',
    },
    {
        id: 'upsell-guac-chips',
        guid: 'upsell-guac-chips',
        nameEs: 'Guacamole Fresco con Chips',
        nameEn: 'Fresh Guacamole & Chips',
        price: 5.25,
        prepStation: 'LINEA',
        tagEs: 'Hecho hoy',
        tagEn: 'Made Fresh',
    },
    {
        id: 'upsell-flan',
        guid: 'upsell-flan',
        nameEs: 'Flan Napolitano Individual',
        nameEn: 'Individual Flan',
        price: 4.99,
        prepStation: 'LINEA',
        tagEs: 'Postre',
        tagEn: 'Dessert',
    },
    {
        id: 'upsell-cheesecake',
        guid: 'upsell-cheesecake',
        nameEs: 'Cheesecake Individual',
        nameEn: 'Individual Cheesecake',
        price: 5.25,
        prepStation: 'LINEA',
        tagEs: 'Postre',
        tagEn: 'Dessert',
    },
]

export interface CfdSnapshot {
    storeNumber: number
    storeName: string
    terminalId: string
    terminalLabel: string
    orderNumber: number
    diningOption: 'FOR HERE' | 'TO GO' | 'DRIVE-THRU'
    stage: CfdStage
    lines: CfdCartLineSnapshot[]
    rawSubtotal: number
    totalDiscount: number
    discountLabel: string | null
    subtotal: number
    taxRatePct: number
    taxAmount: number
    tipAmount: number
    totalAmount: number
    isEbtEligible: boolean
    isEbtOrder: boolean
    ebtTaxSaved: number
    requiresSignature: boolean
    signatureCaptured: boolean
    loyaltyPhone: string
    loyaltyCustomerName: string
    loyaltyPoints: number
    receiptChoice: CfdReceiptChoice | null
    updatedAt: string
}

export type CfdGuestMessage =
    | { type: 'CFD_LOYALTY_CHECKIN'; storeNumber: number; terminalId: string; phone: string; eventId?: string }
    | { type: 'CFD_TIP_SELECTED'; storeNumber: number; terminalId: string; tipAmount: number; tipLabel: string; eventId?: string }
    | { type: 'CFD_SIGNATURE_CAPTURED'; storeNumber: number; terminalId: string; signed: boolean; eventId?: string }
    | { type: 'CFD_RECEIPT_CHOICE'; storeNumber: number; terminalId: string; choice: CfdReceiptChoice; contact?: string; eventId?: string }
    | { type: 'CFD_UPSELL_ADDED'; storeNumber: number; terminalId: string; item: CfdUpsellItem; eventId?: string }

export type CfdRegisterMessage = {
    type: 'CFD_STATE_UPDATE'
    snapshot: CfdSnapshot
}

export function getCfdStorageKey(storeNumber: number, terminalId = 'caja_1'): string {
    return `${CFD_STORAGE_KEY_PREFIX}${storeNumber}_${normalizeTerminalKey(terminalId)}`
}

interface ActiveRealtimeSlot {
    channel: any
    client: any
    subscribed: boolean
    pendingSnapshots: Map<string, CfdSnapshot>
    listeners: Set<{
        terminalId: string
        onSnapshot?: (snap: CfdSnapshot) => void
        onGuestMessage?: (msg: CfdGuestMessage) => void
        onSyncRequest?: (terminalId: string) => void
        onStatusChange?: (subscribed: boolean) => void
    }>
}

const realtimeSlots = new Map<string, ActiveRealtimeSlot>()

function normalizeTerminalKey(raw: string): string {
    return String(raw || 'caja_1').trim().toLowerCase()
}

/**
 * Subscribes a Register or physical CFD tablet to Supabase Realtime Broadcast
 * (`gavilan_pos_cfd_store_<storeNumber>`) so two separate physical tablets stay synced
 * across multi-instance Vercel Serverless deployments with zero Postgres queries.
 */
export function subscribeCfdRealtime(
    storeNumber: number,
    terminalId: string,
    handlers: {
        onSnapshot?: (snap: CfdSnapshot) => void
        onGuestMessage?: (msg: CfdGuestMessage) => void
        onSyncRequest?: (terminalId: string) => void
        onStatusChange?: (subscribed: boolean) => void
    }
): () => void {
    if (typeof window === 'undefined') return () => {}
    const topic = getCfdRealtimeTopic(storeNumber)
    const normTerm = normalizeTerminalKey(terminalId)
    const listener = { terminalId: normTerm, ...handlers }
    let cancelled = false

    const existing = realtimeSlots.get(topic)
    if (existing) {
        existing.listeners.add(listener)
        handlers.onStatusChange?.(existing.subscribed)
    } else {
        const slot: ActiveRealtimeSlot = {
            channel: null,
            client: null,
            subscribed: false,
            pendingSnapshots: new Map(),
            listeners: new Set([listener]),
        }
        realtimeSlots.set(topic, slot)
        void (async () => {
            try {
                const client = await getSupabaseClient()
                if (cancelled || realtimeSlots.get(topic) !== slot) return
                slot.client = client
                const channel = client
                    .channel(topic, { config: { broadcast: { self: false } } })
                    .on('broadcast', { event: 'cfd_snapshot' }, (payload: any) => {
                        const snap = payload?.payload?.snapshot as CfdSnapshot | undefined
                        if (!snap || snap.storeNumber !== storeNumber) return
                        const snapTerm = normalizeTerminalKey(snap.terminalId)
                        for (const l of slot.listeners) {
                            if (l.terminalId === snapTerm) {
                                l.onSnapshot?.(snap)
                            }
                        }
                    })
                    .on('broadcast', { event: 'cfd_guest_action' }, (payload: any) => {
                        const msg = payload?.payload?.message as CfdGuestMessage | undefined
                        if (!msg || msg.storeNumber !== storeNumber) return
                        const msgTerm = normalizeTerminalKey(msg.terminalId)
                        for (const l of slot.listeners) {
                            if (l.terminalId === msgTerm) {
                                l.onGuestMessage?.(msg)
                            }
                        }
                    })
                    .on('broadcast', { event: 'cfd_sync_request' }, (payload: any) => {
                        const reqStore = Number(payload?.payload?.storeNumber || 0)
                        const reqTerm = normalizeTerminalKey(String(payload?.payload?.terminalId || 'caja_1'))
                        if (reqStore !== storeNumber) return
                        for (const l of slot.listeners) {
                            if (l.terminalId === reqTerm) {
                                l.onSyncRequest?.(reqTerm)
                            }
                        }
                    })
                    .subscribe((status: string) => {
                        if (realtimeSlots.get(topic) !== slot) return
                        slot.subscribed = status === 'SUBSCRIBED'
                        if (slot.subscribed && slot.pendingSnapshots.size > 0) {
                            for (const pendingSnap of slot.pendingSnapshots.values()) {
                                void channel.send({
                                    type: 'broadcast',
                                    event: 'cfd_snapshot',
                                    payload: { snapshot: pendingSnap },
                                })
                            }
                            slot.pendingSnapshots.clear()
                        }
                        for (const l of slot.listeners) {
                            l.onStatusChange?.(slot.subscribed)
                        }
                    })
                slot.channel = channel
            } catch {
                slot.subscribed = false
                for (const l of slot.listeners) {
                    l.onStatusChange?.(false)
                }
            }
        })()
    }

    return () => {
        cancelled = true
        const slot = realtimeSlots.get(topic)
        if (!slot) return
        slot.listeners.delete(listener)
        if (slot.listeners.size === 0) {
            realtimeSlots.delete(topic)
            if (slot.client && slot.channel) {
                try {
                    void slot.client.removeChannel(slot.channel)
                } catch {
                    // ignore cleanup error
                }
            }
        }
    }
}

/**
 * Broadcasts a lightweight sync request when a physical CFD tablet joins mid-order
 * so the paired Register immediately re-emits its latest snapshot over Supabase Realtime.
 */
export function requestCfdSync(storeNumber: number, terminalId: string): void {
    if (typeof window === 'undefined') return
    try {
        const slot = realtimeSlots.get(getCfdRealtimeTopic(storeNumber))
        if (slot?.channel && slot.subscribed) {
            void slot.channel.send({
                type: 'broadcast',
                event: 'cfd_sync_request',
                payload: { storeNumber, terminalId: normalizeTerminalKey(terminalId) },
            })
        }
    } catch {
        // ignore realtime request errors
    }
}

export function publishCfdSnapshot(snapshot: CfdSnapshot): void {
    if (typeof window === 'undefined') return
    try {
        window.localStorage.setItem(getCfdStorageKey(snapshot.storeNumber, snapshot.terminalId), JSON.stringify(snapshot))
    } catch {
        // ignore storage quota errors
    }
    try {
        if (typeof BroadcastChannel !== 'undefined') {
            const bc = new BroadcastChannel(CFD_CHANNEL_NAME)
            const msg: CfdRegisterMessage = { type: 'CFD_STATE_UPDATE', snapshot }
            bc.postMessage(msg)
            bc.close()
        }
    } catch {
        // ignore unsupported BroadcastChannel environments
    }
    try {
        const slot = realtimeSlots.get(getCfdRealtimeTopic(snapshot.storeNumber))
        if (slot) {
            if (slot.channel && slot.subscribed) {
                void slot.channel.send({
                    type: 'broadcast',
                    event: 'cfd_snapshot',
                    payload: { snapshot },
                })
            } else {
                slot.pendingSnapshots.set(normalizeTerminalKey(snapshot.terminalId), snapshot)
            }
        }
    } catch {
        // ignore realtime send errors
    }
}

export function readCfdSnapshotFromStorage(storeNumber: number, terminalId = 'caja_1'): CfdSnapshot | null {
    if (typeof window === 'undefined') return null
    try {
        const raw = window.localStorage.getItem(getCfdStorageKey(storeNumber, terminalId))
        if (!raw) return null
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object') return null
        return parsed as CfdSnapshot
    } catch {
        return null
    }
}

function getClientAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (typeof window !== 'undefined') {
        try {
            const tok = window.localStorage.getItem('teg_token')
            if (tok && tok !== 'null' && tok !== 'undefined') {
                headers.Authorization = `Bearer ${tok}`
            }
        } catch {
            // ignore storage errors
        }
    }
    return headers
}

/**
 * Publishes snapshot to the zero-DB HTTP bridge (`/api/gavilan-pos/cfd-state`) for separate-tablet CFD sync
 * and returns any queued guest actions (Loyalty, Tip, Signature, Receipt, Upsell).
 */
export async function syncCfdSnapshotToBridge(
    snapshot: CfdSnapshot,
    authHeaders?: Record<string, string>,
    signal?: AbortSignal
): Promise<CfdGuestMessage[]> {
    if (typeof window === 'undefined') return []
    try {
        const res = await fetch('/api/gavilan-pos/cfd-state', {
            method: 'POST',
            credentials: 'include',
            headers: { ...getClientAuthHeaders(), ...(authHeaders || {}) },
            signal: signal || AbortSignal.timeout(6_000),
            body: JSON.stringify({ snapshot }),
        })
        if (!res.ok) return []
        const data = await res.json().catch(() => null)
        return Array.isArray(data?.guestMessages) ? (data.guestMessages as CfdGuestMessage[]) : []
    } catch {
        return []
    }
}

export function sendCfdGuestMessage(msg: CfdGuestMessage): void {
    if (typeof window === 'undefined') return
    const enriched: CfdGuestMessage = {
        ...msg,
        eventId: msg.eventId || `cfd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    }
    try {
        if (typeof BroadcastChannel !== 'undefined') {
            const bc = new BroadcastChannel(CFD_CHANNEL_NAME)
            bc.postMessage(enriched)
            bc.close()
        }
    } catch {
        // ignore
    }
    try {
        const slot = realtimeSlots.get(getCfdRealtimeTopic(enriched.storeNumber))
        if (slot?.channel && slot.subscribed) {
            void slot.channel.send({
                type: 'broadcast',
                event: 'cfd_guest_action',
                payload: { message: enriched },
            })
        }
    } catch {
        // ignore realtime send errors
    }
    // Also forward to zero-DB LAN HTTP bridge as redundant fallback
    void fetch('/api/gavilan-pos/cfd-state', {
        method: 'PUT',
        credentials: 'include',
        headers: getClientAuthHeaders(),
        signal: AbortSignal.timeout(6_000),
        body: JSON.stringify({ message: enriched }),
    }).catch(() => {})
}
