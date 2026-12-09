/**
 * @module lib/gavilan-pos/edge-hub-client
 * @description Cliente isomórfico LAN para el Store Edge Hub local de Tacos Gavilan (`:8765`).
 *              Permite comunicación `<3 ms` entre Caja POS, KDS Cocina/Expo/Drive-Thru, Pantalla Cliente (CFD)
 *              e Impresoras Térmicas ESC/POS (con sonda `DLE EOT` y failover automático) aun con caída total
 *              de internet en la sucursal.
 *
 * @businessRules
 * - Anti-SSRF estricto: solo acepta URLs `http://` apuntando a IPs privadas RFC1918 (`192.168.x.x`, `10.x.x.x`,
 *   `172.16-31.x.x`) o `localhost`/`127.0.0.1`.
 * - Timeouts estrictos (`AbortSignal.timeout(2500..5000)`) para jamás bloquear la caja si el Edge Hub está apagado.
 * - WebSocket LAN con reconexión exponencial suave y pausa limpia al desmontar.
 *
 * @dataFlow
 * - `terminal/page.tsx`, `kds/page.tsx`, `cfd-sync.ts`, `escpos-builder.ts` ↔ `services/gavilan-edge-hub/server.mjs`.
 */

export const EDGE_HUB_URL_STORAGE_KEY = 'gavilan_pos_edge_hub_url_v1'

const LAN_HUB_URL_RE = /^https?:\/\/(localhost|127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})(:\d{2,5})?$/i

export function normalizeEdgeHubUrl(raw?: string | null): string {
    const clean = String(raw || '').trim().replace(/\/+$/, '')
    if (!clean) return ''
    return LAN_HUB_URL_RE.test(clean) ? clean : ''
}

export function getSavedEdgeHubUrl(): string {
    if (typeof window === 'undefined') return ''
    try {
        return normalizeEdgeHubUrl(window.localStorage.getItem(EDGE_HUB_URL_STORAGE_KEY))
    } catch {
        return ''
    }
}

export function saveEdgeHubUrl(raw: string): string {
    const clean = normalizeEdgeHubUrl(raw)
    if (typeof window !== 'undefined') {
        try {
            if (clean) window.localStorage.setItem(EDGE_HUB_URL_STORAGE_KEY, clean)
            else window.localStorage.removeItem(EDGE_HUB_URL_STORAGE_KEY)
        } catch {
            // ignore storage quota errors
        }
    }
    return clean
}

export interface EdgeHubHealthResult {
    ok: boolean
    latencyMs: number
    storeNumber?: number
    wsClients?: number
    pendingSyncCount?: number
    activeOrdersCount?: number
    sqliteWal?: boolean
    localIps?: { iface: string; ip: string }[]
    error?: string
}

export async function checkEdgeHubHealth(rawUrl: string): Promise<EdgeHubHealthResult> {
    const base = normalizeEdgeHubUrl(rawUrl)
    if (!base) {
        return { ok: false, latencyMs: 0, error: 'URL inválida (usa http://192.168.x.x:8765 o http://127.0.0.1:8765).' }
    }
    const t0 = Date.now()
    try {
        const res = await fetch(`${base}/health`, {
            cache: 'no-store',
            signal: AbortSignal.timeout(2500),
        })
        const data = await res.json().catch(() => ({}))
        const latencyMs = Date.now() - t0
        if (!res.ok || !data?.ok) {
            return { ok: false, latencyMs, error: data?.error || `HTTP ${res.status}` }
        }
        return {
            ok: true,
            latencyMs,
            storeNumber: data.storeNumber,
            wsClients: data.wsClients,
            pendingSyncCount: data.pendingSyncCount,
            activeOrdersCount: data.activeOrdersCount,
            sqliteWal: Boolean(data.sqliteWal),
            localIps: Array.isArray(data.localIps) ? data.localIps : [],
        }
    } catch (err: any) {
        return { ok: false, latencyMs: Date.now() - t0, error: err?.message || 'Store Edge Hub no alcanzable en LAN.' }
    }
}

export async function pushOrderToEdgeHub(
    rawUrl: string,
    orderPayload: Record<string, any>
): Promise<{ ok: boolean; order?: any; error?: string }> {
    const base = normalizeEdgeHubUrl(rawUrl)
    if (!base) return { ok: false, error: 'EDGE_HUB_NOT_CONFIGURED' }
    try {
        const res = await fetch(`${base}/api/orders`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(2500),
            body: JSON.stringify(orderPayload),
        })
        const data = await res.json().catch(() => ({}))
        return { ok: Boolean(res.ok && data?.ok), order: data?.order, error: data?.error }
    } catch (err: any) {
        return { ok: false, error: err?.message || 'Edge Hub unreachable' }
    }
}

export async function dispatchActionToEdgeHub(
    rawUrl: string,
    action: string,
    payload: Record<string, any>
): Promise<{ ok: boolean; order?: any; error?: string }> {
    const base = normalizeEdgeHubUrl(rawUrl)
    if (!base) return { ok: false, error: 'EDGE_HUB_NOT_CONFIGURED' }
    try {
        const res = await fetch(`${base}/api/orders/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(2500),
            body: JSON.stringify({ action, payload }),
        })
        const data = await res.json().catch(() => ({}))
        return { ok: Boolean(res.ok && data?.ok), order: data?.order, error: data?.error }
    } catch (err: any) {
        return { ok: false, error: err?.message || 'Edge Hub unreachable' }
    }
}

export async function fetchKdsOrdersFromEdgeHub(
    rawUrl: string,
    storeNumber: number,
    businessDate?: string
): Promise<{ ok: boolean; orders: any[]; error?: string }> {
    const base = normalizeEdgeHubUrl(rawUrl)
    if (!base) return { ok: false, orders: [], error: 'EDGE_HUB_NOT_CONFIGURED' }
    try {
        const qs = new URLSearchParams({ store: String(storeNumber) })
        if (businessDate) qs.set('businessDate', businessDate)
        const res = await fetch(`${base}/api/kds?${qs.toString()}`, {
            cache: 'no-store',
            signal: AbortSignal.timeout(2500),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || !data?.ok) return { ok: false, orders: [], error: data?.error || `HTTP ${res.status}` }
        return { ok: true, orders: Array.isArray(data.orders) ? data.orders : [] }
    } catch (err: any) {
        return { ok: false, orders: [], error: err?.message || 'Edge Hub unreachable' }
    }
}

export async function pushCfdSnapshotToEdgeHub(
    rawUrl: string,
    snapshot: Record<string, any>
): Promise<{ ok: boolean; guestMessages: any[] }> {
    const base = normalizeEdgeHubUrl(rawUrl)
    if (!base) return { ok: false, guestMessages: [] }
    try {
        const res = await fetch(`${base}/api/cfd`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(2000),
            body: JSON.stringify(snapshot),
        })
        const data = await res.json().catch(() => ({}))
        return {
            ok: Boolean(res.ok && data?.ok),
            guestMessages: Array.isArray(data?.guestMessages) ? data.guestMessages : [],
        }
    } catch {
        return { ok: false, guestMessages: [] }
    }
}

export async function printViaEdgeHubWithFailover(
    rawUrl: string,
    params: {
        host: string
        port: number
        backupHost?: string
        backupPort?: number
        rawEscPosBase64: string
        checkStatus?: boolean
    }
): Promise<{ ok: boolean; usedBackup?: boolean; printedOn?: string; message: string }> {
    const base = normalizeEdgeHubUrl(rawUrl)
    if (!base) return { ok: false, message: 'Store Edge Hub no configurado.' }
    try {
        const res = await fetch(`${base}/api/print/raw`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(6000),
            body: JSON.stringify(params),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || !data?.ok) {
            return { ok: false, message: String(data?.error || `Edge Hub Print HTTP ${res.status}`) }
        }
        return {
            ok: true,
            usedBackup: Boolean(data.usedBackup),
            printedOn: String(data.printedOn || `${params.host}:${params.port}`),
            message: data.usedBackup
                ? `Impresora primaria sin papel/offline — impreso en respaldo ${data.printedOn} vía Store Edge Hub.`
                : `Impresión ESC/POS exitosa en ${data.printedOn} vía Store Edge Hub (DLE EOT OK).`,
        }
    } catch (err: any) {
        return { ok: false, message: err?.message || 'Error contactando Store Edge Hub para imprimir.' }
    }
}

export interface EdgeHubWsEvent {
    type: 'HUB_CONNECTED' | 'ORDER_UPSERT' | 'ORDER_UPDATED' | 'CFD_SNAPSHOT' | 'CFD_GUEST_MSG'
    storeNumber?: number
    action?: string
    order?: any
    snapshot?: any
    message?: any
    hubTs?: number
}

/**
 * Opens a resilient LAN WebSocket to Store Edge Hub (`ws://192.168.x.x:8765`) for `<3 ms` KDS & CFD sync.
 * Returns an unsubscribe cleanup callback.
 */
export function subscribeEdgeHubWebSocket(
    rawUrl: string,
    options: {
        storeNumber: number
        role: string
        onEvent: (ev: EdgeHubWsEvent) => void
        onStatusChange?: (connected: boolean) => void
    }
): () => void {
    const base = normalizeEdgeHubUrl(rawUrl)
    if (!base || typeof window === 'undefined' || typeof WebSocket === 'undefined') {
        options.onStatusChange?.(false)
        return () => {}
    }

    let closed = false
    let ws: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let attempt = 0

    const wsUrl = base.replace(/^http/i, 'ws') + `/?store=${encodeURIComponent(String(options.storeNumber))}&role=${encodeURIComponent(options.role)}`

    const connect = () => {
        if (closed) return
        try {
            ws = new WebSocket(wsUrl)
            ws.onopen = () => {
                attempt = 0
                options.onStatusChange?.(true)
            }
            ws.onmessage = (msgEv) => {
                try {
                    const parsed = JSON.parse(String(msgEv.data || '{}')) as EdgeHubWsEvent
                    if (parsed && parsed.type) options.onEvent(parsed)
                } catch {
                    // ignore malformed WS frames
                }
            }
            ws.onclose = () => {
                options.onStatusChange?.(false)
                if (!closed) {
                    const delay = Math.min(15_000, 1500 * Math.pow(1.6, Math.min(attempt, 5)))
                    attempt += 1
                    reconnectTimer = setTimeout(connect, delay)
                }
            }
            ws.onerror = () => {
                try { ws?.close() } catch { /* ignore */ }
            }
        } catch {
            options.onStatusChange?.(false)
        }
    }

    connect()

    return () => {
        closed = true
        if (reconnectTimer) clearTimeout(reconnectTimer)
        try { ws?.close() } catch { /* ignore */ }
        options.onStatusChange?.(false)
    }
}
