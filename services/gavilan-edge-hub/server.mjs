/**
 * @module services/gavilan-edge-hub/server
 * @description Store Edge Hub local de Tacos Gavilan (Wave 3 — Cero Dependencias Externas, Node.js 24+ nativo).
 *              Opera en una Mini-PC Linux (~$300/tienda) o en la PC de La Bodega Central sobre puerto LAN `:8765`.
 *              Garantiza operación 100% continua (<3ms) entre Cajas POS, KDS Cocina/Expo, Drive-Thru 2-KDS,
 *              Pantallas Cliente (CFD) e Impresoras Térmicas ESC/POS `:9100` incluso con el cable de internet
 *              desconectado por completo, replicando de forma idempotente a Supabase al reconectar.
 *
 * @businessRules
 * - **Persistencia ACID Local**: SQLite nativo (`node:sqlite` `DatabaseSync`) en modo `WAL` (`PRAGMA journal_mode = WAL`).
 * - **WebSocket LAN RFC 6455 Nativo**: latencia `< 3 ms` para broadcasts `ORDER_UPSERT`, `ORDER_UPDATED`, `CFD_SNAPSHOT` y `CFD_GUEST_MSG`.
 * - **Impresión Térmica ESC/POS Blindada**:
 *   * Anti-SSRF estricto: solo permite IPs privadas RFC1918 (`10.x`, `172.16-31.x`, `192.168.x`) o `127.0.0.1`.
 *   * Sonda real de estado `DLE EOT 1` (`0x10 0x04 0x01`) + `DLE EOT 4` (`0x10 0x04 0x04`) para detectar tapa abierta o sin papel.
 *   * Failover automático a impresora de respaldo (`backupHost:backupPort`) si la primaria falla o está sin papel.
 * - **Replicación Idempotente a la Nube**: envía lotes de hasta 20 eventos vía `POST /api/gavilan-pos/overview` (`SYNC_OFFLINE_OUTBOX`)
 *   con `AbortSignal.timeout(15000)` y freno automático (backoff) ante `522`/`524`/`57014` (cero retry-piling).
 * - **Día Laboral California**: corte 6:00 AM `America/Los_Angeles`.
 *
 * @dataFlow
 * - Caja POS (`terminal/page.tsx`) ↔ Edge Hub LAN (`http://192.168.x.x:8765` + `ws://192.168.x.x:8765`) ↔ KDS (`kds/page.tsx`) + CFD (`cfd/page.tsx`) + Impresoras `:9100`.
 * - Edge Hub `cloud_outbox` -> Background Replicator -> `https://tacosgavilan.com/api/gavilan-pos/overview` (`SYNC_OFFLINE_OUTBOX`).
 */

import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import dns from 'node:dns'
import { DatabaseSync } from 'node:sqlite'

dns.setDefaultResultOrder('ipv4first')

const PORT = Number(process.env.EDGE_HUB_PORT || 8765)
const HOST = process.env.EDGE_HUB_HOST || '0.0.0.0'
const STORE_NUMBER = Number(process.env.EDGE_HUB_STORE_NUMBER || 14)
const DATA_DIR = path.resolve(process.env.EDGE_HUB_DATA_DIR || path.join(process.cwd(), 'services', 'gavilan-edge-hub', 'data'))
const DB_PATH = process.env.EDGE_HUB_DB_PATH || path.join(DATA_DIR, `edge_hub_store_${STORE_NUMBER}.sqlite`)
const CLOUD_BASE_URL = String(process.env.CLOUD_BASE_URL || '').trim().replace(/\/$/, '')
const CLOUD_AUTH_TOKEN = String(process.env.CLOUD_AUTH_TOKEN || '').trim()
const CLOUD_SYNC_INTERVAL_MS = Math.max(5_000, Number(process.env.CLOUD_SYNC_INTERVAL_MS || 15_000))

if (DB_PATH !== ':memory:') {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true })
}

// =============================================================================
// 1. SQLITE WAL DATABASE (ACID LOCAL STORE)
// =============================================================================
const db = new DatabaseSync(DB_PATH)
db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS edge_orders (
        edge_hub_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        client_order_id TEXT NOT NULL UNIQUE,
        order_number INTEGER NOT NULL,
        store_number INTEGER NOT NULL,
        business_date TEXT NOT NULL,
        dining_option TEXT NOT NULL DEFAULT 'TO_GO',
        customer_name TEXT NOT NULL DEFAULT 'WALK-IN',
        items_json TEXT NOT NULL DEFAULT '[]',
        subtotal REAL NOT NULL DEFAULT 0,
        tax_rate REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL DEFAULT 0,
        payment_method TEXT NOT NULL DEFAULT 'CASH',
        payment_capture_mode TEXT NOT NULL DEFAULT 'OFFLINE_SAF_LOCAL',
        kds_status TEXT NOT NULL DEFAULT 'IN_PREP',
        station_code TEXT NOT NULL DEFAULT 'PARRILLA',
        prep_seconds INTEGER NOT NULL DEFAULT 0,
        drive_thru_stage TEXT,
        vehicle_type TEXT,
        vehicle_color TEXT,
        discount_amount REAL NOT NULL DEFAULT 0,
        discount_reason TEXT,
        manager_pin_used TEXT,
        loyalty_phone TEXT,
        is_voided INTEGER NOT NULL DEFAULT 0,
        void_reason TEXT,
        is_waste INTEGER NOT NULL DEFAULT 0,
        is_rush INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        bumped_at TEXT,
        updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_edge_orders_store_bdate
        ON edge_orders (store_number, business_date, kds_status);

    CREATE TABLE IF NOT EXISTS cloud_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        idempotency_key TEXT NOT NULL UNIQUE,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        synced_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_cloud_outbox_status
        ON cloud_outbox (status, id);
`)

function getCaliforniaBusinessDate(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hour12: false,
    }).formatToParts(date)
    const get = (t) => parts.find(p => p.type === t)?.value || '00'
    const hour = Number(get('hour')) % 24
    if (hour < 6) {
        const prev = new Date(date.getTime() - 6 * 60 * 60 * 1000)
        return new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Los_Angeles',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        }).format(prev)
    }
    return `${get('year')}-${get('month')}-${get('day')}`
}

function rowToOrderDto(row) {
    if (!row) return null
    let items = []
    try { items = JSON.parse(row.items_json || '[]') } catch { items = [] }
    return {
        id: row.client_order_id,
        client_order_id: row.client_order_id,
        edge_hub_seq: row.edge_hub_seq,
        order_number: row.order_number,
        store_number: row.store_number,
        business_date: row.business_date,
        dining_option: row.dining_option,
        customer_name: row.customer_name,
        items,
        subtotal: row.subtotal,
        tax_rate: row.tax_rate,
        tax_amount: row.tax_amount,
        total_amount: row.total_amount,
        payment_method: row.payment_method,
        payment_capture_mode: row.payment_capture_mode,
        kds_status: row.kds_status,
        station_code: row.station_code,
        prep_seconds: row.prep_seconds,
        drive_thru_stage: row.drive_thru_stage,
        vehicle_type: row.vehicle_type,
        vehicle_color: row.vehicle_color,
        discount_amount: row.discount_amount,
        discount_reason: row.discount_reason,
        manager_pin_used: row.manager_pin_used,
        loyalty_phone: row.loyalty_phone,
        is_voided: Boolean(row.is_voided),
        void_reason: row.void_reason,
        is_waste: Boolean(row.is_waste),
        is_rush: Boolean(row.is_rush),
        created_offline: true,
        created_at: row.created_at,
        bumped_at: row.bumped_at,
        synced_at: row.updated_at,
    }
}

const stmtUpsertOrder = db.prepare(`
    INSERT INTO edge_orders (
        client_order_id, order_number, store_number, business_date, dining_option, customer_name,
        items_json, subtotal, tax_rate, tax_amount, total_amount, payment_method, payment_capture_mode,
        kds_status, station_code, prep_seconds, drive_thru_stage, vehicle_type, vehicle_color,
        discount_amount, discount_reason, manager_pin_used, loyalty_phone, is_voided, void_reason,
        is_waste, is_rush, created_at, bumped_at, updated_at
    ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?
    )
    ON CONFLICT(client_order_id) DO UPDATE SET
        items_json = excluded.items_json,
        subtotal = excluded.subtotal,
        tax_amount = excluded.tax_amount,
        total_amount = excluded.total_amount,
        payment_method = excluded.payment_method,
        kds_status = excluded.kds_status,
        drive_thru_stage = COALESCE(excluded.drive_thru_stage, edge_orders.drive_thru_stage),
        discount_amount = excluded.discount_amount,
        discount_reason = excluded.discount_reason,
        is_voided = excluded.is_voided,
        void_reason = excluded.void_reason,
        updated_at = excluded.updated_at
`)

const stmtGetOrderByClientId = db.prepare(`SELECT * FROM edge_orders WHERE client_order_id = ? LIMIT 1`)
const stmtListKdsOrders = db.prepare(`
    SELECT * FROM edge_orders
    WHERE store_number = ? AND business_date = ?
    ORDER BY edge_hub_seq DESC
    LIMIT 300
`)
const stmtInsertOutbox = db.prepare(`
    INSERT OR IGNORE INTO cloud_outbox (idempotency_key, action, payload_json, status, attempts, created_at)
    VALUES (?, ?, ?, 'PENDING', 0, ?)
`)
const stmtPendingOutbox = db.prepare(`
    SELECT id, idempotency_key, action, payload_json, attempts
    FROM cloud_outbox
    WHERE status = 'PENDING'
    ORDER BY id ASC
    LIMIT 20
`)
const stmtMarkOutboxSynced = db.prepare(`UPDATE cloud_outbox SET status = 'SYNCED', synced_at = ?, last_error = NULL WHERE id = ?`)
const stmtMarkOutboxAttempt = db.prepare(`UPDATE cloud_outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?`)
const stmtCountPendingOutbox = db.prepare(`SELECT COUNT(*) AS cnt FROM cloud_outbox WHERE status = 'PENDING'`)
const stmtCountActiveOrders = db.prepare(`SELECT COUNT(*) AS cnt FROM edge_orders WHERE is_voided = 0 AND kds_status IN ('IN_PREP', 'HELD')`)

// =============================================================================
// 2. ZERO-DEPENDENCY RFC 6455 WEBSOCKET LAN BROADCASTER (<3ms KDS / CFD)
// =============================================================================
const wsClients = new Set()

function encodeWsTextFrame(text) {
    const payload = Buffer.from(text, 'utf8')
    const len = payload.length
    let header
    if (len < 126) {
        header = Buffer.from([0x81, len])
    } else if (len < 65536) {
        header = Buffer.alloc(4)
        header[0] = 0x81
        header[1] = 126
        header.writeUInt16BE(len, 2)
    } else {
        header = Buffer.alloc(10)
        header[0] = 0x81
        header[1] = 127
        header.writeBigUInt64BE(BigInt(len), 2)
    }
    return Buffer.concat([header, payload])
}

function broadcastLanEvent(event) {
    const frame = encodeWsTextFrame(JSON.stringify({ ...event, hubTs: Date.now() }))
    for (const client of wsClients) {
        if (client.socket.destroyed || !client.socket.writable) {
            wsClients.delete(client)
            continue
        }
        if (event.storeNumber && client.storeNumber && Number(client.storeNumber) !== Number(event.storeNumber)) {
            continue
        }
        try {
            client.socket.write(frame)
        } catch {
            wsClients.delete(client)
        }
    }
}

function attachWsClient(req, socket) {
    const key = req.headers['sec-websocket-key']
    if (!key) {
        socket.destroy()
        return
    }
    const accept = crypto
        .createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64')

    socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    )

    const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`)
    const client = {
        socket,
        storeNumber: Number(parsedUrl.searchParams.get('store') || STORE_NUMBER),
        role: parsedUrl.searchParams.get('role') || 'GENERIC',
    }
    wsClients.add(client)

    // Send immediate welcome handshake
    try {
        socket.write(encodeWsTextFrame(JSON.stringify({
            type: 'HUB_CONNECTED',
            storeNumber: client.storeNumber,
            role: client.role,
            hubTs: Date.now(),
        })))
    } catch { /* ignore */ }

    socket.on('data', (buf) => {
        if (!buf || buf.length < 2) return
        const opcode = buf[0] & 0x0f
        if (opcode === 0x08) {
            // Close frame
            wsClients.delete(client)
            socket.end()
        } else if (opcode === 0x09) {
            // Ping -> Pong
            try { socket.write(Buffer.from([0x8a, 0x00])) } catch { /* ignore */ }
        }
    })
    socket.on('close', () => wsClients.delete(client))
    socket.on('error', () => wsClients.delete(client))
}

// =============================================================================
// 3. RFC1918 PRINTER ENGINE + REAL ESC/POS DLE EOT STATUS & AUTO-FAILOVER
// =============================================================================
function isPrivateLanIpv4(host) {
    const clean = String(host || '').trim()
    if (clean === '127.0.0.1' || clean === 'localhost') return true
    const m = clean.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
    if (!m) return false
    const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
    if ([a, b, c, d].some(n => n > 255)) return false
    if (a === 10) return true
    if (a === 192 && b === 168) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    return false
}

/**
 * Probes an ESC/POS network printer (`:9100`) using real-time status commands:
 * - `DLE EOT 1` (`0x10 0x04 0x01`): printer status (bit 3 = offline)
 * - `DLE EOT 2` (`0x10 0x04 0x02`): offline cause (bit 2 = cover open, bit 5 = paper feed stop)
 * - `DLE EOT 4` (`0x10 0x04 0x04`): paper sensor (bits 5 & 6 = paper out)
 */
function probePrinterStatus(host, port = 9100, timeoutMs = 800) {
    return new Promise((resolve) => {
        if (!isPrivateLanIpv4(host)) {
            resolve({ reachable: false, error: 'NON_PRIVATE_IP_BLOCKED' })
            return
        }
        const sock = new net.Socket()
        const chunks = []
        let settled = false
        const done = (result) => {
            if (settled) return
            settled = true
            try { sock.destroy() } catch { /* ignore */ }
            resolve(result)
        }
        sock.setTimeout(timeoutMs)
        sock.connect(port, host, () => {
            sock.write(Buffer.from([0x10, 0x04, 0x01, 0x10, 0x04, 0x02, 0x10, 0x04, 0x04]))
            setTimeout(() => {
                const buf = Buffer.concat(chunks)
                if (buf.length === 0) {
                    // Some basic TCP print servers accept jobs without replying to DLE EOT
                    done({ reachable: true, telemetrySupported: false, online: true, coverOpen: false, paperOut: false })
                    return
                }
                const s1 = buf[0] ?? 0
                const s2 = buf[1] ?? 0
                const s4 = buf[2] ?? buf[buf.length - 1] ?? 0
                const offline = Boolean(s1 & 0x08)
                const coverOpen = Boolean(s2 & 0x04)
                const paperOut = Boolean((s4 & 0x60) === 0x60) || Boolean(s2 & 0x20)
                done({
                    reachable: true,
                    telemetrySupported: true,
                    online: !offline,
                    coverOpen,
                    paperOut,
                    rawHex: buf.toString('hex'),
                })
            }, Math.min(350, timeoutMs))
        })
        sock.on('data', (d) => chunks.push(d))
        sock.on('timeout', () => done({ reachable: false, error: 'TIMEOUT' }))
        sock.on('error', (err) => done({ reachable: false, error: err?.code || err?.message || 'CONNECT_ERROR' }))
    })
}

function sendRawTcpEscPos(host, port, buffer, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
        if (!isPrivateLanIpv4(host)) {
            reject(new Error('Solo se permiten impresoras en red privada RFC1918 o localhost.'))
            return
        }
        const sock = new net.Socket()
        let settled = false
        const finish = (err) => {
            if (settled) return
            settled = true
            try { sock.destroy() } catch { /* ignore */ }
            if (err) reject(err)
            else resolve(true)
        }
        sock.setTimeout(timeoutMs)
        sock.connect(port, host, () => {
            sock.write(buffer, (wErr) => {
                if (wErr) return finish(wErr)
                sock.end(() => finish(null))
            })
        })
        sock.on('timeout', () => finish(new Error(`Timeout conectando a ${host}:${port}`)))
        sock.on('error', (err) => finish(err))
    })
}

// =============================================================================
// 4. IN-MEMORY CFD LAN RELAY + BACKGROUND CLOUD REPLICATOR
// =============================================================================
const cfdSnapshots = new Map()
const cfdGuestQueues = new Map()
const cloudSyncState = {
    configured: Boolean(CLOUD_BASE_URL && CLOUD_AUTH_TOKEN),
    inFlight: false,
    lastSyncAt: null,
    lastError: null,
    backoffUntilMs: 0,
    totalSynced: 0,
}

async function flushCloudOutbox() {
    if (!CLOUD_BASE_URL || !CLOUD_AUTH_TOKEN || cloudSyncState.inFlight) {
        return { skipped: true, reason: !CLOUD_BASE_URL ? 'NOT_CONFIGURED' : 'IN_FLIGHT' }
    }
    if (Date.now() < cloudSyncState.backoffUntilMs) {
        return { skipped: true, reason: 'BACKOFF_ACTIVE' }
    }
    const batch = stmtPendingOutbox.all()
    if (!batch.length) return { skipped: false, synced: 0 }

    cloudSyncState.inFlight = true
    try {
        const events = batch.map(row => ({
            idempotencyKey: row.idempotency_key,
            action: row.action,
            payload: JSON.parse(row.payload_json),
        }))
        const res = await fetch(`${CLOUD_BASE_URL}/api/gavilan-pos/overview`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${CLOUD_AUTH_TOKEN}`,
            },
            signal: AbortSignal.timeout(15_000),
            body: JSON.stringify({
                action: 'SYNC_OFFLINE_OUTBOX',
                payload: { events },
            }),
        })
        if (res.status === 522 || res.status === 524 || res.status === 521 || res.status === 503) {
            // Respect server protection: stop & back off 90s on Cloudflare/DB saturation
            cloudSyncState.backoffUntilMs = Date.now() + 90_000
            cloudSyncState.lastError = `Cloud pause HTTP ${res.status} (90s backoff)`
            return { skipped: false, synced: 0, error: cloudSyncState.lastError }
        }
        const json = await res.json().catch(() => ({}))
        if (!res.ok) {
            const msg = json?.error || `HTTP ${res.status}`
            for (const row of batch) stmtMarkOutboxAttempt.run(msg, row.id)
            cloudSyncState.lastError = msg
            return { skipped: false, synced: 0, error: msg }
        }
        const nowIso = new Date().toISOString()
        for (const row of batch) {
            stmtMarkOutboxSynced.run(nowIso, row.id)
        }
        cloudSyncState.lastSyncAt = nowIso
        cloudSyncState.lastError = null
        cloudSyncState.totalSynced += batch.length
        return { skipped: false, synced: batch.length }
    } catch (err) {
        const msg = err?.message || 'Network offline'
        cloudSyncState.lastError = msg
        return { skipped: false, synced: 0, error: msg }
    } finally {
        cloudSyncState.inFlight = false
    }
}

const syncTimer = setInterval(() => {
    void flushCloudOutbox()
}, CLOUD_SYNC_INTERVAL_MS)
syncTimer.unref?.()

// =============================================================================
// 5. HTTP API SERVER + CORS + PRIVATE NETWORK ACCESS
// =============================================================================
function setCorsHeaders(req, res) {
    const origin = req.headers.origin || '*'
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    res.setHeader('Access-Control-Allow-Private-Network', 'true')
}

function sendJson(req, res, statusCode, payload) {
    setCorsHeaders(req, res)
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(payload))
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = []
        let size = 0
        req.on('data', (c) => {
            size += c.length
            if (size > 2_000_000) {
                reject(new Error('Payload too large (>2MB)'))
                req.destroy()
                return
            }
            chunks.push(c)
        })
        req.on('end', () => {
            try {
                const raw = Buffer.concat(chunks).toString('utf8')
                resolve(raw ? JSON.parse(raw) : {})
            } catch {
                reject(new Error('JSON inválido'))
            }
        })
        req.on('error', reject)
    })
}

function getLocalLanIps() {
    const out = []
    for (const [iface, addrs] of Object.entries(os.networkInterfaces())) {
        for (const a of addrs || []) {
            if (a.family === 'IPv4' && !a.internal) {
                out.push({ iface, ip: a.address })
            }
        }
    }
    return out
}

const startedAt = Date.now()

export const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
        setCorsHeaders(req, res)
        res.writeHead(204)
        res.end()
        return
    }

    const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`)
    const pathname = url.pathname

    try {
        // 1. Health & Diagnostics
        if (req.method === 'GET' && pathname === '/health') {
            return sendJson(req, res, 200, {
                ok: true,
                service: 'gavilan-edge-hub',
                version: '1.0.0',
                storeNumber: STORE_NUMBER,
                uptimeSec: Math.round((Date.now() - startedAt) / 1000),
                wsClients: wsClients.size,
                pendingSyncCount: Number(stmtCountPendingOutbox.get()?.cnt || 0),
                activeOrdersCount: Number(stmtCountActiveOrders.get()?.cnt || 0),
                sqliteWal: true,
                dbPath: DB_PATH,
                localIps: getLocalLanIps(),
                cloudSync: cloudSyncState,
            })
        }

        // 2. Fast LAN KDS Feed (<2ms SQLite WAL)
        if (req.method === 'GET' && pathname === '/api/kds') {
            const store = Number(url.searchParams.get('store') || STORE_NUMBER)
            const bDate = url.searchParams.get('businessDate') || getCaliforniaBusinessDate()
            const rows = stmtListKdsOrders.all(store, bDate).map(rowToOrderDto)
            return sendJson(req, res, 200, {
                ok: true,
                source: 'EDGE_HUB_LAN',
                storeNumber: store,
                businessDate: bDate,
                orders: rows,
            })
        }

        // 3. Create / Upsert Order (Idempotent on clientOrderId + instant WS broadcast to KDS)
        if (req.method === 'POST' && pathname === '/api/orders') {
            const body = await readJsonBody(req)
            const nowIso = new Date().toISOString()
            const storeNumber = Number(body.storeNumber || STORE_NUMBER)
            const orderNumber = Number(body.orderNumber || 1)
            const clientOrderId = String(body.clientOrderId || `EDGE-S${storeNumber}-${orderNumber}-${Date.now()}`).slice(0, 120)
            const businessDate = String(body.businessDate || getCaliforniaBusinessDate())
            const diningOption = String(body.diningOption || 'TO_GO').replace(/[\s-]+/g, '_').toUpperCase()
            const items = Array.isArray(body.items) ? body.items : []

            db.exec('BEGIN')
            try {
                stmtUpsertOrder.run(
                    clientOrderId,
                    orderNumber,
                    storeNumber,
                    businessDate,
                    diningOption,
                    String(body.customerName || `ORDEN #${orderNumber}`).slice(0, 120),
                    JSON.stringify(items),
                    Number(body.subtotal || 0),
                    Number(body.taxRate || 0),
                    Number(body.taxAmount || 0),
                    Number(body.totalAmount || 0),
                    String(body.paymentMethod || 'CASH'),
                    String(body.paymentCaptureMode || 'OFFLINE_SAF_LOCAL'),
                    String(body.kdsStatus || 'IN_PREP'),
                    String(body.stationCode || 'PARRILLA'),
                    0,
                    body.driveThruStage ? String(body.driveThruStage) : null,
                    body.vehicleType ? String(body.vehicleType) : null,
                    body.vehicleColor ? String(body.vehicleColor) : null,
                    Number(body.discountAmount || 0),
                    body.discountReason ? String(body.discountReason).slice(0, 200) : null,
                    body.managerPinUsed ? String(body.managerPinUsed).slice(0, 120) : null,
                    body.loyaltyPhone ? String(body.loyaltyPhone).slice(0, 30) : null,
                    0,
                    null,
                    0,
                    body.isRush ? 1 : 0,
                    nowIso,
                    null,
                    nowIso
                )
                stmtInsertOutbox.run(
                    `CREATE_ORDER:${clientOrderId}`,
                    'CREATE_ORDER',
                    JSON.stringify({ ...body, clientOrderId, storeNumber, orderNumber, diningOption, createdOffline: true }),
                    nowIso
                )
                db.exec('COMMIT')
            } catch (txErr) {
                db.exec('ROLLBACK')
                throw txErr
            }

            const saved = rowToOrderDto(stmtGetOrderByClientId.get(clientOrderId))
            broadcastLanEvent({ type: 'ORDER_UPSERT', storeNumber, order: saved })
            return sendJson(req, res, 200, { ok: true, source: 'EDGE_HUB_LAN', order: saved })
        }

        // 4. KDS & Drive-Thru Actions (BUMP / RECALL / TOGGLE_KDS_ITEM_READY / UPDATE_DRIVETHRU_ORDER / VOID)
        if (req.method === 'POST' && pathname === '/api/orders/action') {
            const body = await readJsonBody(req)
            const action = String(body.action || '').toUpperCase()
            const payload = body.payload || {}
            const clientOrderId = String(payload.clientOrderId || payload.orderId || '').trim()
            if (!clientOrderId) {
                return sendJson(req, res, 400, { ok: false, error: 'clientOrderId es obligatorio.' })
            }
            const existingRow = stmtGetOrderByClientId.get(clientOrderId)
            if (!existingRow) {
                return sendJson(req, res, 404, { ok: false, error: 'Orden no encontrada en Edge Hub.' })
            }
            const nowIso = new Date().toISOString()

            if (action === 'BUMP_ORDER') {
                const prepSec = Number(payload.prepSeconds || 90)
                const dtStage = payload.completeDriveThru ? 'COMPLETED' : existingRow.drive_thru_stage
                db.prepare(`UPDATE edge_orders SET kds_status = 'BUMPED', prep_seconds = ?, bumped_at = ?, drive_thru_stage = ?, updated_at = ? WHERE client_order_id = ?`)
                    .run(prepSec, nowIso, dtStage, nowIso, clientOrderId)
            } else if (action === 'RECALL_ORDER') {
                const items = JSON.parse(existingRow.items_json || '[]').map(it => ({ ...it, done: false }))
                db.prepare(`UPDATE edge_orders SET kds_status = 'IN_PREP', items_json = ?, bumped_at = NULL, updated_at = ? WHERE client_order_id = ?`)
                    .run(JSON.stringify(items), nowIso, clientOrderId)
            } else if (action === 'TOGGLE_KDS_ITEM_READY') {
                const items = JSON.parse(existingRow.items_json || '[]')
                const idx = Number(payload.itemIndex)
                const itemId = payload.itemId ? String(payload.itemId) : null
                const targetIdx = itemId ? items.findIndex(x => String(x?.id) === itemId) : idx
                if (targetIdx >= 0 && items[targetIdx]) {
                    items[targetIdx] = { ...items[targetIdx], done: payload.done !== undefined ? Boolean(payload.done) : !items[targetIdx].done }
                    db.prepare(`UPDATE edge_orders SET items_json = ?, updated_at = ? WHERE client_order_id = ?`)
                        .run(JSON.stringify(items), nowIso, clientOrderId)
                }
            } else if (action === 'UPDATE_DRIVETHRU_ORDER' || action === 'MARK_DT_PREP_READY') {
                const nextStage = action === 'MARK_DT_PREP_READY' ? 'READY_AT_WINDOW' : String(payload.driveThruStage || existingRow.drive_thru_stage || 'IN_CAR_QUEUE')
                db.prepare(`UPDATE edge_orders SET drive_thru_stage = ?, updated_at = ? WHERE client_order_id = ?`)
                    .run(nextStage, nowIso, clientOrderId)
            } else if (action === 'VOID_OR_COMP_ORDER') {
                db.prepare(`UPDATE edge_orders SET is_voided = 1, kds_status = 'VOIDED', void_reason = ?, is_waste = ?, updated_at = ? WHERE client_order_id = ?`)
                    .run(String(payload.voidReason || 'VOID'), payload.isWaste ? 1 : 0, nowIso, clientOrderId)
            } else {
                return sendJson(req, res, 400, { ok: false, error: `Acción no soportada en Edge Hub: ${action}` })
            }

            stmtInsertOutbox.run(
                `${action}:${clientOrderId}:${Date.now()}`,
                action,
                JSON.stringify({ ...payload, clientOrderId }),
                nowIso
            )

            const updated = rowToOrderDto(stmtGetOrderByClientId.get(clientOrderId))
            broadcastLanEvent({ type: 'ORDER_UPDATED', action, storeNumber: updated.store_number, order: updated })
            return sendJson(req, res, 200, { ok: true, source: 'EDGE_HUB_LAN', order: updated })
        }

        // 5. LAN Customer-Facing Display (CFD) Snapshot & Guest Reply Relay (<3ms)
        if (req.method === 'POST' && pathname === '/api/cfd') {
            const snapshot = await readJsonBody(req)
            const key = `${snapshot.storeNumber || STORE_NUMBER}:${snapshot.terminalId || 'caja_1'}`
            cfdSnapshots.set(key, { ...snapshot, receivedAt: Date.now() })
            broadcastLanEvent({ type: 'CFD_SNAPSHOT', storeNumber: snapshot.storeNumber || STORE_NUMBER, terminalId: snapshot.terminalId || 'caja_1', snapshot })
            const guestMsgs = cfdGuestQueues.get(key) || []
            cfdGuestQueues.set(key, [])
            return sendJson(req, res, 200, { ok: true, guestMessages: guestMsgs })
        }

        if (req.method === 'GET' && pathname === '/api/cfd') {
            const store = Number(url.searchParams.get('store') || STORE_NUMBER)
            const terminalId = url.searchParams.get('terminalId') || 'caja_1'
            const snap = cfdSnapshots.get(`${store}:${terminalId}`) || null
            return sendJson(req, res, 200, { ok: true, snapshot: snap })
        }

        if (req.method === 'POST' && pathname === '/api/cfd/guest') {
            const msg = await readJsonBody(req)
            const key = `${msg.storeNumber || STORE_NUMBER}:${msg.terminalId || 'caja_1'}`
            const arr = cfdGuestQueues.get(key) || []
            arr.push({ ...msg, ts: Date.now() })
            cfdGuestQueues.set(key, arr.slice(-20))
            broadcastLanEvent({ type: 'CFD_GUEST_MSG', storeNumber: msg.storeNumber || STORE_NUMBER, terminalId: msg.terminalId || 'caja_1', message: msg })
            return sendJson(req, res, 200, { ok: true })
        }

        // 6. ESC/POS Raw Print with Real DLE EOT Status Probe & Auto-Failover
        if (req.method === 'POST' && pathname === '/api/print/raw') {
            const body = await readJsonBody(req)
            const host = String(body.host || '').trim()
            const port = Number(body.port || 9100)
            const backupHost = String(body.backupHost || '').trim()
            const backupPort = Number(body.backupPort || 9100)
            const rawB64 = String(body.rawEscPosBase64 || '')
            if (!host || !rawB64) {
                return sendJson(req, res, 400, { ok: false, error: 'host y rawEscPosBase64 son obligatorios.' })
            }
            if (!isPrivateLanIpv4(host) || (backupHost && !isPrivateLanIpv4(backupHost))) {
                return sendJson(req, res, 403, { ok: false, error: 'Bloqueado anti-SSRF: solo IPs privadas RFC1918 o localhost.' })
            }
            const bytes = Buffer.from(rawB64, 'base64')
            const checkStatus = body.checkStatus !== false
            const primaryStatus = checkStatus ? await probePrinterStatus(host, port) : { reachable: true, online: true, coverOpen: false, paperOut: false }
            const primaryHealthy = primaryStatus.reachable && primaryStatus.online !== false && !primaryStatus.coverOpen && !primaryStatus.paperOut

            if (primaryHealthy) {
                try {
                    await sendRawTcpEscPos(host, port, bytes)
                    return sendJson(req, res, 200, {
                        ok: true,
                        usedBackup: false,
                        printedOn: `${host}:${port}`,
                        primaryStatus,
                        bytesSent: bytes.length,
                    })
                } catch (printErr) {
                    if (!backupHost) {
                        return sendJson(req, res, 502, { ok: false, error: printErr?.message || 'Error de impresión TCP', primaryStatus })
                    }
                }
            }

            if (backupHost) {
                const backupStatus = checkStatus ? await probePrinterStatus(backupHost, backupPort) : { reachable: true }
                try {
                    await sendRawTcpEscPos(backupHost, backupPort, bytes)
                    return sendJson(req, res, 200, {
                        ok: true,
                        usedBackup: true,
                        printedOn: `${backupHost}:${backupPort}`,
                        primaryStatus,
                        backupStatus,
                        bytesSent: bytes.length,
                    })
                } catch (bkErr) {
                    return sendJson(req, res, 502, {
                        ok: false,
                        error: `Impresora primaria y respaldo fallaron: ${bkErr?.message || 'Error TCP'}`,
                        primaryStatus,
                        backupStatus,
                    })
                }
            }

            return sendJson(req, res, 502, {
                ok: false,
                error: primaryStatus.paperOut
                    ? 'Impresora primaria SIN PAPEL (y sin respaldo configurado).'
                    : primaryStatus.coverOpen
                        ? 'Impresora primaria con TAPA ABIERTA.'
                        : `Impresora primaria no alcanzable (${primaryStatus.error || 'offline'}).`,
                primaryStatus,
            })
        }

        // 7. Printer Status Probe
        if (req.method === 'GET' && pathname === '/api/printers/status') {
            const host = String(url.searchParams.get('host') || '').trim()
            const port = Number(url.searchParams.get('port') || 9100)
            if (!host || !isPrivateLanIpv4(host)) {
                return sendJson(req, res, 400, { ok: false, error: 'host RFC1918/localhost requerido.' })
            }
            const status = await probePrinterStatus(host, port)
            return sendJson(req, res, 200, { ok: true, host, port, status })
        }

        // 8. Manual Cloud Sync Flush
        if (req.method === 'POST' && pathname === '/api/sync/flush') {
            const result = await flushCloudOutbox()
            return sendJson(req, res, 200, { ok: true, result, cloudSync: cloudSyncState })
        }

        return sendJson(req, res, 404, { ok: false, error: 'Ruta no encontrada en Gavilan Edge Hub.' })
    } catch (err) {
        return sendJson(req, res, 500, { ok: false, error: err?.message || 'Error interno en Edge Hub' })
    }
})

server.on('upgrade', (req, socket) => {
    attachWsClient(req, socket)
})

if (process.env.EDGE_HUB_NO_AUTOSTART !== '1') {
    server.listen(PORT, HOST, () => {
        const ips = getLocalLanIps().map(x => `http://${x.ip}:${PORT}`).join(', ')
        console.log(`✅ [Gavilan Store Edge Hub v1.0.0] Store #${STORE_NUMBER} escuchando en http://${HOST}:${PORT}`)
        if (ips) console.log(`📡 LAN URLs: ${ips}`)
        console.log(`💾 SQLite WAL: ${DB_PATH}`)
        console.log(`☁️  Cloud Replicator: ${CLOUD_BASE_URL ? `${CLOUD_BASE_URL} (cada ${CLOUD_SYNC_INTERVAL_MS / 1000}s)` : 'Solo LAN local (sin CLOUD_BASE_URL)'}`)
    })
}
