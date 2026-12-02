/**
 * @module api/cron/sync-menu
 * @description Endpoint administrativo que sincroniza el catálogo de menú y modificadores desde Toast POS hacia Supabase (`toast_menu_items`).
 *
 * @businessRules
 * - Solo ejecutable por Vercel Cron (`CRON_SECRET`) o personal directivo/gerencial autenticado
 *   (`admin`, `supervisor`, `regional_manager`, `manager`, `gerente`, `general_manager`).
 * - Preserva `recipe_na`, precios válidos existentes en DB cuando Toast omite precio, y estado `active` global.
 *
 * @dataFlow
 * - Admin / Gerencia -> `GET /api/cron/sync-menu` -> `syncMenuFromToast()` -> `toast_menu_items` (Supabase).
 *
 * @notes
 * - [2026-11-30] Agregado `maxDuration = 60`, sincronizada lista de roles con JSDoc y reparado `lib/inventory/toast-sync.ts`.
 */
import { NextResponse } from 'next/server'
import { syncMenuFromToast } from '@/lib/inventory/toast-sync'
import { verifyStaffAuth } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const MENU_SYNC_ROLES = [
    'admin',
    'supervisor',
    'regional_manager',
    'manager',
    'gerente',
    'general_manager',
]

export async function GET(request: Request) {
    try {
        const auth = await verifyStaffAuth(request, { allowedRoles: MENU_SYNC_ROLES, allowCron: true })
        if (!auth.authorized) {
            return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
        }

        const result = await syncMenuFromToast()

        if (result.success) {
            return NextResponse.json({ message: 'Menu Synced Successfully', count: result.count })
        } else {
            return NextResponse.json({ error: result.error }, { status: 500 })
        }
    } catch (e: any) {
        return NextResponse.json({ error: e?.message || 'Unknown error syncing menu' }, { status: 500 })
    }
}
