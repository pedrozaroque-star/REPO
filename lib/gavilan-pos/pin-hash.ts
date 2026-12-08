/**
 * @module lib/gavilan-pos/pin-hash
 * @description Helper determinista y sin dependencias de SHA-256 con sal en JavaScript puro
 *              para caché segura de verificación offline de PINs de empleados en Gavilan POS.
 *              Funciona de forma idéntica tanto en HTTPS (nube Vercel) como en LAN HTTP
 *              (`http://192.168.x.x:3000`) donde `window.crypto.subtle` no está disponible.
 *
 * @businessRules
 * - **Cero PINs en texto plano**: `localStorage` (`gavilan_pos_offline_pin_cache_v1`) almacena
 *   únicamente `{ pinHash, employeeName, jobCode, isManager, storeNumber, cachedAt }`.
 * - **Aislamiento por sucursal**: La sal incluye `storeNumber`, por lo que un hash de tienda #14
 *   jamás coincide en otra sucursal.
 * - **Expiración automática (30 días)**: Registros mayores a 30 días se purgan y rechazan.
 * - **Rotación limpia**: Al guardar un nuevo registro para el mismo `(storeNumber, employeeName)`,
 *   se reemplaza el hash previo del empleado para invalidar PINs anteriores en caché offline.
 *
 * @dataFlow
 * - `TimeClockModal.tsx` (`RESOLVE_PIN` online OK) -> `saveOfflinePinRecord()` -> `localStorage`.
 * - `TimeClockModal.tsx` (solo ante fallo de red real / timeout) -> `matchOfflinePinRecord()`.
 *
 * @notes
 * - Implementación FIPS 180-4 SHA-256 pura compatible con Node.js y Android WebView (API 26–34).
 */

import type { PosJobCode } from '@/lib/gavilan-pos/pos-engine'

export const OFFLINE_PIN_CACHE_STORAGE_KEY = 'gavilan_pos_offline_pin_cache_v1'
export const OFFLINE_PIN_TTL_MS = 30 * 24 * 60 * 60 * 1000
const OFFLINE_PIN_SALT_PREFIX = 'gavilan-pos-offline-pin-v1'
const MAX_CACHED_PIN_RECORDS = 200

export interface OfflinePinRecord {
    pinHash: string
    employeeName: string
    jobCode: PosJobCode
    isManager: boolean
    storeNumber: number
    cachedAt: number
}

export interface MinimalStorageLike {
    getItem: (key: string) => string | null
    setItem: (key: string, value: string) => void
}

const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function encodeUtf8Bytes(str: string): Uint8Array {
    if (typeof TextEncoder !== 'undefined') {
        return new TextEncoder().encode(str)
    }
    const bytes: number[] = []
    for (let i = 0; i < str.length; i++) {
        let code = str.charCodeAt(i)
        if (code < 0x80) {
            bytes.push(code)
        } else if (code < 0x800) {
            bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
            const next = str.charCodeAt(++i)
            code = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00))
            bytes.push(
                0xf0 | (code >> 18),
                0x80 | ((code >> 12) & 0x3f),
                0x80 | ((code >> 6) & 0x3f),
                0x80 | (code & 0x3f)
            )
        } else {
            bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
        }
    }
    return new Uint8Array(bytes)
}

/** Pure-JS FIPS 180-4 SHA-256 returning 64-char lowercase hex (works on HTTP LAN without WebCrypto). */
export function sha256Hex(message: string): string {
    const msgBytes = encodeUtf8Bytes(message)
    const bitLen = msgBytes.length * 8
    const paddedLen = Math.ceil((msgBytes.length + 9) / 64) * 64
    const padded = new Uint8Array(paddedLen)
    padded.set(msgBytes)
    padded[msgBytes.length] = 0x80

    const view = new DataView(padded.buffer)
    const highBits = Math.floor(bitLen / 0x100000000)
    const lowBits = bitLen >>> 0
    view.setUint32(paddedLen - 8, highBits, false)
    view.setUint32(paddedLen - 4, lowBits, false)

    let h0 = 0x6a09e667
    let h1 = 0xbb67ae85
    let h2 = 0x3c6ef372
    let h3 = 0xa54ff53a
    let h4 = 0x510e527f
    let h5 = 0x9b05688c
    let h6 = 0x1f83d9ab
    let h7 = 0x5be0cd19

    const w = new Uint32Array(64)

    for (let offset = 0; offset < paddedLen; offset += 64) {
        for (let i = 0; i < 16; i++) {
            w[i] = view.getUint32(offset + i * 4, false)
        }
        for (let i = 16; i < 64; i++) {
            const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3)
            const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10)
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
        }

        let a = h0
        let b = h1
        let c = h2
        let d = h3
        let e = h4
        let f = h5
        let g = h6
        let h = h7

        for (let i = 0; i < 64; i++) {
            const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
            const ch = (e & f) ^ (~e & g)
            const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0
            const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
            const maj = (a & b) ^ (a & c) ^ (b & c)
            const temp2 = (S0 + maj) >>> 0

            h = g
            g = f
            f = e
            e = (d + temp1) >>> 0
            d = c
            c = b
            b = a
            a = (temp1 + temp2) >>> 0
        }

        h0 = (h0 + a) >>> 0
        h1 = (h1 + b) >>> 0
        h2 = (h2 + c) >>> 0
        h3 = (h3 + d) >>> 0
        h4 = (h4 + e) >>> 0
        h5 = (h5 + f) >>> 0
        h6 = (h6 + g) >>> 0
        h7 = (h7 + h) >>> 0
    }

    return [h0, h1, h2, h3, h4, h5, h6, h7]
        .map(n => n.toString(16).padStart(8, '0'))
        .join('')
}

function normalizeStoreNum(storeNumber: number): number {
    const n = Math.floor(Number(storeNumber))
    return Number.isFinite(n) && n > 0 ? n : 0
}

/** Salted SHA-256 digest for offline employee PIN verification (store-scoped). */
export function hashOfflineEmployeePin(storeNumber: number, pin: string): string {
    const cleanStore = normalizeStoreNum(storeNumber)
    const cleanPin = String(pin || '').trim()
    return sha256Hex(`${OFFLINE_PIN_SALT_PREFIX}:${cleanStore}:${cleanPin}`)
}

function resolveStorage(override?: MinimalStorageLike): MinimalStorageLike | null {
    if (override) return override
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
    return null
}

function readCachedRecords(storage: MinimalStorageLike | null, nowMs: number): OfflinePinRecord[] {
    if (!storage) return []
    try {
        const raw = storage.getItem(OFFLINE_PIN_CACHE_STORAGE_KEY)
        if (!raw) return []
        const parsed = JSON.parse(raw)
        if (!Array.isArray(parsed)) return []
        return parsed.filter((rec: any): rec is OfflinePinRecord => {
            if (!rec || typeof rec !== 'object') return false
            if (typeof rec.pinHash !== 'string' || rec.pinHash.length !== 64) return false
            if (typeof rec.employeeName !== 'string' || !rec.employeeName.trim()) return false
            if (typeof rec.storeNumber !== 'number' || !Number.isFinite(rec.storeNumber)) return false
            if (typeof rec.cachedAt !== 'number' || !Number.isFinite(rec.cachedAt)) return false
            if (nowMs - rec.cachedAt > OFFLINE_PIN_TTL_MS) return false
            return true
        })
    } catch {
        return []
    }
}

/**
 * Persists a salted SHA-256 PIN verification record after a live server-verified sign-in.
 * NEVER stores plaintext PINs.
 */
export function saveOfflinePinRecord(params: {
    storeNumber: number
    pin: string
    employeeName: string
    jobCode: PosJobCode
    isManager?: boolean
    nowMs?: number
    storage?: MinimalStorageLike
}): OfflinePinRecord | null {
    const cleanStore = normalizeStoreNum(params.storeNumber)
    const cleanPin = String(params.pin || '').trim()
    const cleanName = String(params.employeeName || '').trim()
    if (!cleanStore || cleanPin.length < 4 || !cleanName) return null

    const nowMs = typeof params.nowMs === 'number' ? params.nowMs : Date.now()
    const storage = resolveStorage(params.storage)
    const pinHash = hashOfflineEmployeePin(cleanStore, cleanPin)
    const record: OfflinePinRecord = {
        pinHash,
        employeeName: cleanName,
        jobCode: params.jobCode || 'CASHIER',
        isManager: Boolean(params.isManager),
        storeNumber: cleanStore,
        cachedAt: nowMs,
    }

    if (storage) {
        try {
            const existing = readCachedRecords(storage, nowMs)
            const normName = cleanName.toLowerCase()
            const filtered = existing.filter(
                r =>
                    r.pinHash !== pinHash &&
                    !(r.storeNumber === cleanStore && r.employeeName.trim().toLowerCase() === normName)
            )
            const next = [record, ...filtered].slice(0, MAX_CACHED_PIN_RECORDS)
            storage.setItem(OFFLINE_PIN_CACHE_STORAGE_KEY, JSON.stringify(next))
        } catch {
            // ignore storage quota errors
        }
    }
    return record
}

/**
 * Verifies an employee PIN strictly against the local salted SHA-256 cache (30-day TTL, store-scoped).
 * Intended ONLY as fallback on true network failure when the live server is unreachable.
 */
export function matchOfflinePinRecord(
    storeNumber: number,
    pin: string,
    opts?: { nowMs?: number; storage?: MinimalStorageLike }
): OfflinePinRecord | null {
    const cleanStore = normalizeStoreNum(storeNumber)
    const cleanPin = String(pin || '').trim()
    if (!cleanStore || cleanPin.length < 4) return null

    const nowMs = typeof opts?.nowMs === 'number' ? opts.nowMs : Date.now()
    const storage = resolveStorage(opts?.storage)
    if (!storage) return null

    const targetHash = hashOfflineEmployeePin(cleanStore, cleanPin)
    const records = readCachedRecords(storage, nowMs)
    const match = records.find(
        r =>
            r.storeNumber === cleanStore &&
            r.pinHash === targetHash &&
            nowMs - r.cachedAt <= OFFLINE_PIN_TTL_MS &&
            nowMs - r.cachedAt >= -60_000
    )
    return match || null
}
