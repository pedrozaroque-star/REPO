/**
 * @module api/inventory/recipe-automation-rules
 * @description Consulta y persiste reglas editables de consumo variable para recetas de Toast POS.
 * @businessRules
 * - Las cantidades fijas permanecen en `recipes`; las reglas automáticas se almacenan separadas y auditadas (`created_by`).
 * - Solo roles autorizados de gestión/inventario pueden escribir reglas; en Supabase RLS solo permite `SELECT` a staff autenticado.
 * @dataFlow `toast_menu_items` -> `recipe_automation_rules` -> motor de consumo teórico.
 * @notes
 * - [2026-11-30] Agregado `force-dynamic`, `maxDuration = 60`, `Cache-Control: no-store`, `'gerente'` y `'regional_manager'`
 *   en `RULE_WRITE_ROLES`, validación estricta contra arrays en `config`, `try/catch` en JSON y persistencia de `created_by`.
 */
import { NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { verifyStaffAuth } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const VALID_TYPES = new Set(['historical_allocation', 'special_request_protein_mix', 'channel_packaging'])
const RULE_WRITE_ROLES = [
  'admin',
  'supervisor',
  'regional_manager',
  'manager',
  'gerente',
  'general_manager',
  'asistente',
  'assistant',
  'accounting',
  'contador',
]

export async function GET(request: Request) {
  const auth = await verifyStaffAuth(request, { allowCron: true })
  if (!auth.authorized) return auth.response!

  const guid = new URL(request.url).searchParams.get('guid')?.trim()
  if (!guid) return NextResponse.json({ error: 'guid is required' }, { status: 400 })

  const supabase = await getSupabaseAdminClient()
  const { data, error } = await supabase
    .from('recipe_automation_rules')
    .select('id, rule_type, config, enabled, created_by, updated_at')
    .eq('toast_menu_item_guid', guid)
    .order('rule_type', { ascending: true })

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json(
    { rules: data || [] },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    }
  )
}

export async function PUT(request: Request) {
  const auth = await verifyStaffAuth(request, { allowedRoles: RULE_WRITE_ROLES, allowCron: true })
  if (!auth.authorized) return auth.response!

  let body: any
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
  }

  const toastGuid = typeof body?.toast_guid === 'string' ? body.toast_guid.trim() : ''
  const rules = body?.rules
  if (!toastGuid || !Array.isArray(rules)) {
    return NextResponse.json({ error: 'toast_guid and rules are required' }, { status: 400 })
  }
  if (rules.length === 0) {
    return NextResponse.json({ success: true, updated: 0 })
  }
  if (
    rules.some(
      (rule: any) =>
        !VALID_TYPES.has(rule?.rule_type) ||
        !rule?.config ||
        typeof rule.config !== 'object' ||
        Array.isArray(rule.config)
    )
  ) {
    return NextResponse.json({ error: 'Invalid automation rule payload' }, { status: 400 })
  }

  const supabase = await getSupabaseAdminClient()
  const actor = auth.user?.email || null
  const nowIso = new Date().toISOString()

  const payload = rules.map((rule: any) => ({
    toast_menu_item_guid: toastGuid,
    rule_type: rule.rule_type,
    config: rule.config,
    enabled: rule.enabled !== false,
    ...(actor ? { created_by: actor } : {}),
    updated_at: nowIso,
  }))

  const { error } = await supabase
    .from('recipe_automation_rules')
    .upsert(payload, { onConflict: 'toast_menu_item_guid,rule_type' })

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ success: true, updated: payload.length })
}
