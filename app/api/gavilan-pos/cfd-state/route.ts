/**
 * @module app/api/gavilan-pos/cfd-state/route
 * @description Puente HTTP ligero en memoria para sincronizar el carrito y etapa de cobro entre una Caja
 *              (`/gavilan-pos/terminal`) y una Pantalla Cliente CFD física separada (`/gavilan-pos/cfd`)
 *              cuando corren en dos tabletas distintas dentro de la misma tienda.
 *
 * @businessRules
 * - Cero lecturas ni escrituras a PostgreSQL/Supabase (protección de `ci_small` 2 GB RAM).
 * - Mapa acotado en memoria (máximo 120 terminales con expiración 15 min) para evitar fugas de memoria.
 * - Autenticación fail-closed (`verifyStaffAuth`) para publicar o leer estado de terminal.
 * - En la misma tableta, `BroadcastChannel('gavilan_pos_cfd_v1')` ya sincroniza en <2 ms sin red.
 *
 * @dataFlow
 * - `POST` (desde Caja): publica `CfdSnapshot` para `(storeNumber, terminalId)` y devuelve acciones pendientes del cliente (Loyalty, Propina, Firma, Recibo, Upsell).
 * - `PUT` (desde CFD): encola acción del cliente (`CfdGuestMessage`) para que la Caja la consuma.
 * - `GET` (desde CFD): lee el último `CfdSnapshot` de `(store, terminal)`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import type { CfdGuestMessage, CfdSnapshot } from '@/lib/gavilan-pos/cfd-sync'

export const dynamic = 'force-dynamic'
export const maxDuration = 15

interface TerminalCfdSlot {
    snapshot: CfdSnapshot | null
    pendingGuestMessages: CfdGuestMessage[]
    touchedAtMs: number
}

const MAX_SLOTS = 120
const SLOT_TTL_MS = 15 * 60 * 1000
const cfdSlots = new Map<string, TerminalCfdSlot>()

function buildSlotKey(storeNumber: number, terminalId: string): string {
    const cleanStore = Math.max(1, Math.min(99, Math.floor(Number(storeNumber) || 14)))
    const cleanTerm = String(terminalId || 'caja_1').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'caja_1'
    return `${cleanStore}:${cleanTerm}`
}

function pruneStaleSlots(): void {
    const now = Date.now()
    for (const [k, slot] of cfdSlots.entries()) {
        if (now - slot.touchedAtMs > SLOT_TTL_MS) {
            cfdSlots.delete(k)
        }
    }
    while (cfdSlots.size > MAX_SLOTS) {
        const oldestKey = cfdSlots.keys().next().value
        if (!oldestKey) break
        cfdSlots.delete(oldestKey)
    }
}

export async function GET(req: NextRequest) {
    const auth = await verifyStaffAuth(req, { allowCron: false, allowEmployee: true })
    if (!auth.authorized) {
        return NextResponse.json({ ok: false, error: auth.error || 'No autenticado' }, { status: auth.status || 401 })
    }
    pruneStaleSlots()
    const storeNumber = Number(req.nextUrl.searchParams.get('store') || 14)
    const terminalId = req.nextUrl.searchParams.get('station') || req.nextUrl.searchParams.get('terminal') || 'caja_1'
    const key = buildSlotKey(storeNumber, terminalId)
    const slot = cfdSlots.get(key)
    return NextResponse.json({
        ok: true,
        snapshot: slot?.snapshot || null,
        updatedAt: slot?.snapshot?.updatedAt || null,
    })
}

export async function POST(req: NextRequest) {
    const auth = await verifyStaffAuth(req, { allowCron: false, allowEmployee: true })
    if (!auth.authorized) {
        return NextResponse.json({ ok: false, error: auth.error || 'No autenticado' }, { status: auth.status || 401 })
    }
    try {
        const body = await req.json()
        const snapshot = body?.snapshot as CfdSnapshot | undefined
        if (!snapshot || typeof snapshot !== 'object') {
            return NextResponse.json({ ok: false, error: 'Snapshot CFD requerido.' }, { status: 400 })
        }
        pruneStaleSlots()
        const key = buildSlotKey(snapshot.storeNumber, snapshot.terminalId)
        const existing = cfdSlots.get(key)
        const pending = existing?.pendingGuestMessages || []
        cfdSlots.set(key, {
            snapshot,
            pendingGuestMessages: [],
            touchedAtMs: Date.now(),
        })
        return NextResponse.json({ ok: true, guestMessages: pending })
    } catch {
        return NextResponse.json({ ok: false, error: 'JSON inválido' }, { status: 400 })
    }
}

export async function PUT(req: NextRequest) {
    const auth = await verifyStaffAuth(req, { allowCron: false, allowEmployee: true })
    if (!auth.authorized) {
        return NextResponse.json({ ok: false, error: auth.error || 'No autenticado' }, { status: auth.status || 401 })
    }
    try {
        const body = await req.json()
        const msg = body?.message as CfdGuestMessage | undefined
        if (!msg || typeof msg !== 'object' || !msg.type) {
            return NextResponse.json({ ok: false, error: 'Mensaje CFD inválido.' }, { status: 400 })
        }
        pruneStaleSlots()
        const key = buildSlotKey(msg.storeNumber, msg.terminalId)
        const existing = cfdSlots.get(key) || { snapshot: null, pendingGuestMessages: [], touchedAtMs: Date.now() }
        const queue = [...existing.pendingGuestMessages, msg].slice(-20)
        cfdSlots.set(key, {
            snapshot: existing.snapshot,
            pendingGuestMessages: queue,
            touchedAtMs: Date.now(),
        })
        return NextResponse.json({ ok: true })
    } catch {
        return NextResponse.json({ ok: false, error: 'JSON inválido' }, { status: 400 })
    }
}
