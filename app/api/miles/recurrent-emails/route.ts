/**
 * @module api/miles/recurrent-emails/route
 * @description API endpoint to fetch and manage recurrent recipient email addresses for HR payroll dispatches.
 * @businessRules
 * - `GET`: autorizado para `admin`, `administrador`, `supervisor`, `regional_manager`; solo admins reciben la lista de buzones RRHH.
 * - `POST`: exclusivo para `admin`/`administrador` (`allowCron: false`), valida formato de correo y deriva `created_by` desde `auth.user.id`.
 * - Resuelve alias `roque@tacosgavilan.com` -> `carlos@tacosgavilan.com` y oculta buzones ejecutivos protegidos de chips públicos.
 * - Propaga errores DB explícitamente (cero fallback silencioso) y proyecta columnas escalares (cero `SELECT *`).
 * @dataFlow Client GET/POST -> `verifyStaffAuth` -> Supabase (`mileage_recurrent_emails`) -> JSON.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  MILES_ADMIN_ROLES,
  MILES_ALLOWED_ROLES,
  isMilesAdminRole,
  isValidEmail,
  normalizeMilesMailbox,
} from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const RECURRENT_EMAIL_COLUMNS = 'id, email, label, use_count, last_used_at, created_by, created_at'

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ALLOWED_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

  if (!isMilesAdminRole(auth.user)) {
    return NextResponse.json({ success: true, emails: [] })
  }

  try {
    const supabase = supabaseAdmin

    const { data: emails, error } = await supabase
      .from('mileage_recurrent_emails')
      .select(RECURRENT_EMAIL_COLUMNS)
      .order('use_count', { ascending: false })
      .order('last_used_at', { ascending: false })
      .limit(100)

    if (error) {
      console.error('Error querying mileage_recurrent_emails:', error.message)
      return NextResponse.json({ success: false, error: error.message, emails: [] }, { status: 500 })
    }

    const dedupMap = new Map<string, any>()
    for (const item of emails || []) {
      const normalized = normalizeMilesMailbox(item.email || '')
      if (!normalized) continue
      // No exponer buzones personales o protegidos como chips públicos
      if (normalized === 'carlos@tacosgavilan.com' || normalized === 'pedrozaroque@gmail.com') {
        continue
      }
      const existing = dedupMap.get(normalized)
      if (existing) {
        existing.use_count = (existing.use_count || 0) + (item.use_count || 0)
        if ((item.last_used_at || '') > (existing.last_used_at || '')) {
          existing.last_used_at = item.last_used_at
        }
      } else {
        dedupMap.set(normalized, {
          ...item,
          email: normalized,
          label: /carlos/i.test(String(item.label || ''))
            ? 'Sistema de Monitoreo (Administración)'
            : item.label,
        })
      }
    }

    const normalizedList = Array.from(dedupMap.values()).sort(
      (a, b) => (b.use_count || 0) - (a.use_count || 0)
    )

    return NextResponse.json({ success: true, emails: normalizedList })
  } catch (err: any) {
    console.error('Error in GET /api/miles/recurrent-emails:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ADMIN_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

  try {
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload JSON inválido.' }, { status: 400 })
    }

    const { email, label = 'Recursos Humanos / Nómina' } = body

    if (!email || !isValidEmail(String(email))) {
      return NextResponse.json({ error: 'El correo electrónico es requerido y debe tener formato válido.' }, { status: 400 })
    }

    const cleanEmail = normalizeMilesMailbox(String(email))
    if (cleanEmail === 'carlos@tacosgavilan.com' || cleanEmail === 'pedrozaroque@gmail.com') {
      return NextResponse.json({
        success: true,
        item: { id: 'system', email: 'noreply@tacosgavilan.com', label: 'Sistema de Monitoreo', use_count: 1 },
      })
    }

    const cleanLabel = String(label || 'Recursos Humanos / Nómina').trim().slice(0, 120)
    const createdBy = String(auth.user.id || '').trim() || null
    const supabase = supabaseAdmin

    const { data: existing, error: findErr } = await supabase
      .from('mileage_recurrent_emails')
      .select(RECURRENT_EMAIL_COLUMNS)
      .eq('email', cleanEmail)
      .maybeSingle()

    if (findErr) {
      return NextResponse.json({ error: findErr.message }, { status: 500 })
    }

    if (existing) {
      const { data: updated, error: updateError } = await supabase
        .from('mileage_recurrent_emails')
        .update({
          label: cleanLabel || existing.label,
          use_count: (existing.use_count || 1) + 1,
          last_used_at: new Date().toISOString(),
        })
        .eq('id', existing.id)
        .select(RECURRENT_EMAIL_COLUMNS)
        .single()

      if (updateError) {
        return NextResponse.json({ error: updateError.message }, { status: 500 })
      }

      return NextResponse.json({ success: true, item: updated })
    }

    const { data: inserted, error: insErr } = await supabase
      .from('mileage_recurrent_emails')
      .insert({
        email: cleanEmail,
        label: cleanLabel,
        use_count: 1,
        created_by: createdBy,
      })
      .select(RECURRENT_EMAIL_COLUMNS)
      .single()

    if (insErr) {
      return NextResponse.json({ error: insErr.message }, { status: 500 })
    }

    return NextResponse.json({ success: true, item: inserted })
  } catch (err: any) {
    console.error('Error in POST /api/miles/recurrent-emails:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
