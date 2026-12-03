/**
 * @module api/miles/supervisors/route
 * @description API endpoint to fetch list of active system supervisors, regional managers, and admins for MilesIQ filters.
 * @businessRules
 * - Acceso autorizado: `admin`, `administrador`, `supervisor`, `regional_manager` (`allowCron: false`).
 * - Incluye dinámicamente roles `supervisor`, `regional_manager`, `admin` y `administrador` activos en `public.users`.
 * - Fail-closed para no-admins: si no posee ID numérico válido, retorna lista vacía en lugar de exponer todo el catálogo.
 * - Normaliza correos con `normalizeMilesMailbox` (`roque@tacosgavilan.com` -> `carlos@tacosgavilan.com`).
 * - Propaga errores DB explícitamente (cero fallbacks silenciosos).
 * @dataFlow Client GET request -> `verifyStaffAuth` -> Supabase (`users`) -> Response JSON.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  MILES_ALLOWED_ROLES,
  isMilesAdminRole,
  normalizeMilesMailbox,
  parseNumericId,
} from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ALLOWED_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

  try {
    const supabase = supabaseAdmin
    const isAdmin = isMilesAdminRole(auth.user)

    let query = supabase
      .from('users')
      .select('id, full_name, email, google_email_connected, role, store_id, is_active')
      .or('role.ilike.supervisor,role.ilike.regional_manager,role.ilike.admin,role.ilike.administrador')
      .eq('is_active', true)
      .order('full_name')

    if (!isAdmin) {
      const numericUid = parseNumericId(auth.user.id)
      if (!numericUid) {
        return NextResponse.json({ success: true, supervisors: [] })
      }
      query = query.eq('id', numericUid)
    }

    const { data: users, error } = await query

    if (error) {
      console.error('Error fetching supervisors from users table:', error.message)
      return NextResponse.json({ success: false, error: error.message, supervisors: [] }, { status: 500 })
    }

    const supervisors = (users || []).map((u) => {
      const cleanEmail = normalizeMilesMailbox(u.google_email_connected || u.email)
      return {
        id: String(u.id),
        name: u.full_name || cleanEmail || 'Supervisor',
        email: cleanEmail,
        role: u.role,
      }
    })

    return NextResponse.json({ success: true, supervisors })
  } catch (err: any) {
    console.error('Error in GET /api/miles/supervisors:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
