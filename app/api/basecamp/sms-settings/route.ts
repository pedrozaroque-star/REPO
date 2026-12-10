/**
 * @module api/basecamp/sms-settings
 * @description API autenticada para consultar y administrar las Alertas SMS de Basecamp (Twilio Toll-Free),
 *              consentimiento individual de empleados (`opt-in` / `opt-out`), teléfonos del directorio y
 *              verificación en vivo del estatus Toll-Free en Twilio.
 *
 * @businessRules
 * - Todo usuario autenticado puede consultar/actualizar su propio consentimiento SMS (`sms_enabled`, su teléfono
 *   si aún no lo tiene, o reactivar si respondió `STOP`).
 * - Únicamente `admin` puede modificar la configuración global en `bc_system_config`, actualizar teléfonos de otros
 *   miembros del equipo, consultar el historial `basecamp_sms_logs`, sincronizar el estado Toll-Free con Twilio
 *   (`?syncTwilio=1`) y enviar SMS de prueba (`POST action='test_sms'`).
 *
 * @dataFlow
 * - `BasecampSmsSettingsModal.tsx` -> `/api/basecamp/sms-settings` -> Supabase (`bc_system_config`, `users`,
 *   `basecamp_sms_preferences`, `basecamp_sms_logs`) + Twilio REST API.
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { getServerUser } from '@/lib/auth-server'
import {
  invalidateBasecampSmsConfigCache,
  loadBasecampSmsConfig,
  normalizeUsSmsPhoneE164,
  sendTwilioSmsRaw,
  syncTwilioTollFreeVerificationStatus,
} from '@/lib/basecamp-sms'

export const dynamic = 'force-dynamic'
export const maxDuration = 20

function isAdminRole(role: string | null | undefined): boolean {
  const r = String(role || '').trim().toLowerCase()
  return r === 'admin' || r === 'superadmin' || r === 'owner'
}

export async function GET(req: NextRequest) {
  const user = await getServerUser(req)
  if (!user) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  const isAdmin = isAdminRole(user.role)
  const syncTwilio = req.nextUrl.searchParams.get('syncTwilio') === '1'
  let syncInfo: any = null

  if (isAdmin && syncTwilio) {
    syncInfo = await syncTwilioTollFreeVerificationStatus()
  }

  const config = await loadBasecampSmsConfig(true)
  const numericUserId = Number(user.id)

  const [myUserRes, myPrefRes] = await Promise.all([
    Number.isFinite(numericUserId)
      ? supabaseAdmin
          .from('users')
          .select('id, full_name, email, phone, role')
          .eq('id', numericUserId)
          .maybeSingle()
      : Promise.resolve({ data: null }),
    Number.isFinite(numericUserId)
      ? supabaseAdmin
          .from('basecamp_sms_preferences')
          .select('user_id, sms_enabled, sms_opted_out, opted_in_at, opted_out_at, opt_in_source, updated_at')
          .eq('user_id', numericUserId)
          .maybeSingle()
      : Promise.resolve({ data: null }),
  ])

  const myPreference = {
    user_id: numericUserId,
    full_name: myUserRes.data?.full_name || user.name || user.email,
    email: myUserRes.data?.email || user.email,
    phone: myUserRes.data?.phone || '',
    phone_valid: Boolean(normalizeUsSmsPhoneE164(myUserRes.data?.phone)),
    sms_enabled: myPrefRes.data ? Boolean(myPrefRes.data.sms_enabled) : true,
    sms_opted_out: myPrefRes.data ? Boolean(myPrefRes.data.sms_opted_out) : false,
    opted_in_at: myPrefRes.data?.opted_in_at || null,
    opted_out_at: myPrefRes.data?.opted_out_at || null,
  }

  if (!isAdmin) {
    return NextResponse.json({
      isAdmin: false,
      config: {
        sms_enabled: config.sms_enabled,
        sms_from_number: config.sms_from_number,
        sms_tollfree_status: config.sms_tollfree_status,
        sms_cooldown_minutes: config.sms_cooldown_minutes,
      },
      myPreference,
    })
  }

  const [teamUsersRes, teamPrefsRes, logsRes] = await Promise.all([
    supabaseAdmin
      .from('users')
      .select('id, full_name, email, phone, role, store_id, is_active')
      .eq('is_active', true)
      .order('role', { ascending: true })
      .order('full_name', { ascending: true })
      .limit(150),
    supabaseAdmin
      .from('basecamp_sms_preferences')
      .select('user_id, sms_enabled, sms_opted_out, opted_in_at, opted_out_at, updated_at')
      .limit(200),
    supabaseAdmin
      .from('basecamp_sms_logs')
      .select(
        'id, twilio_message_sid, event_type, recording_type, actor_name, recipient_name, recipient_phone, body_preview, status, error_code, error_message, created_at'
      )
      .order('created_at', { ascending: false })
      .limit(30),
  ])

  const prefMap = new Map<number, any>()
  for (const p of teamPrefsRes.data || []) {
    prefMap.set(Number(p.user_id), p)
  }

  const team = (teamUsersRes.data || []).map((u: any) => {
    const pr = prefMap.get(Number(u.id))
    return {
      id: Number(u.id),
      full_name: u.full_name || '',
      email: u.email || '',
      role: u.role || '',
      store_id: u.store_id ?? null,
      phone: u.phone || '',
      phone_valid: Boolean(normalizeUsSmsPhoneE164(u.phone)),
      sms_enabled: pr ? Boolean(pr.sms_enabled) : true,
      sms_opted_out: pr ? Boolean(pr.sms_opted_out) : false,
      opted_in_at: pr?.opted_in_at || null,
      opted_out_at: pr?.opted_out_at || null,
    }
  })

  return NextResponse.json({
    isAdmin: true,
    config,
    syncInfo,
    myPreference,
    team,
    logs: logsRes.data || [],
  })
}

export async function PATCH(req: NextRequest) {
  const user = await getServerUser(req)
  if (!user) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  const isAdmin = isAdminRole(user.role)
  const body = await req.json().catch(() => ({}))
  const scope = String(body?.scope || 'self').trim()
  const nowIso = new Date().toISOString()

  if (scope === 'self') {
    const uid = Number(user.id)
    if (!Number.isFinite(uid)) {
      return NextResponse.json({ error: 'Usuario inválido' }, { status: 400 })
    }

    const nextEnabled = typeof body?.sms_enabled === 'boolean' ? body.sms_enabled : true
    const rawPhone = typeof body?.phone === 'string' ? body.phone.trim() : null

    if (rawPhone !== null) {
      if (rawPhone !== '') {
        const e164 = normalizeUsSmsPhoneE164(rawPhone)
        if (!e164) {
          return NextResponse.json(
            { error: 'Teléfono inválido. Ingresa un número móvil válido de EE. UU. de 10 dígitos.' },
            { status: 400 }
          )
        }
      }
      await supabaseAdmin
        .from('users')
        .update({ phone: rawPhone || null, updated_at: nowIso })
        .eq('id', uid)
    }

    await supabaseAdmin.from('basecamp_sms_preferences').upsert(
      {
        user_id: uid,
        sms_enabled: nextEnabled,
        sms_opted_out: !nextEnabled,
        ...(nextEnabled ? { opted_in_at: nowIso, opted_out_at: null } : { opted_out_at: nowIso }),
        opt_in_source: 'sm_teg_web_form',
        updated_at: nowIso,
      },
      { onConflict: 'user_id' }
    )

    return NextResponse.json({ ok: true })
  }

  if (!isAdmin) {
    return NextResponse.json({ error: 'Solo administradores pueden editar ajustes globales' }, { status: 403 })
  }

  if (scope === 'config') {
    const patch: Record<string, unknown> = { updated_at: nowIso }
    if (typeof body?.sms_enabled === 'boolean') patch.sms_enabled = body.sms_enabled
    if (typeof body?.sms_cooldown_minutes === 'number' && Number.isFinite(body.sms_cooldown_minutes)) {
      patch.sms_cooldown_minutes = Math.max(0, Math.min(60, Math.round(body.sms_cooldown_minutes)))
    }
    if (typeof body?.sms_notify_on_todo_comment === 'boolean') {
      patch.sms_notify_on_todo_comment = body.sms_notify_on_todo_comment
    }
    if (typeof body?.sms_notify_on_todo_assigned === 'boolean') {
      patch.sms_notify_on_todo_assigned = body.sms_notify_on_todo_assigned
    }
    if (typeof body?.sms_notify_on_message_published === 'boolean') {
      patch.sms_notify_on_message_published = body.sms_notify_on_message_published
    }
    if (typeof body?.sms_notify_on_message_comment === 'boolean') {
      patch.sms_notify_on_message_comment = body.sms_notify_on_message_comment
    }
    if (typeof body?.sms_notify_on_mentions === 'boolean') {
      patch.sms_notify_on_mentions = body.sms_notify_on_mentions
    }
    if (typeof body?.sms_notify_on_completed === 'boolean') {
      patch.sms_notify_on_completed = body.sms_notify_on_completed
    }

    const { error } = await supabaseAdmin.from('bc_system_config').update(patch).eq('id', 1)
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }
    invalidateBasecampSmsConfigCache()
    return NextResponse.json({ ok: true, config: await loadBasecampSmsConfig(true) })
  }

  if (scope === 'member') {
    const targetUserId = Number(body?.user_id)
    if (!Number.isFinite(targetUserId) || targetUserId <= 0) {
      return NextResponse.json({ error: 'user_id inválido' }, { status: 400 })
    }

    if (typeof body?.phone === 'string') {
      const cleanPhone = body.phone.trim()
      if (cleanPhone !== '' && !normalizeUsSmsPhoneE164(cleanPhone)) {
        return NextResponse.json(
          { error: 'Teléfono inválido. Debe ser un número de EE. UU. de 10 dígitos.' },
          { status: 400 }
        )
      }
      const { error: uErr } = await supabaseAdmin
        .from('users')
        .update({ phone: cleanPhone || null, updated_at: nowIso })
        .eq('id', targetUserId)
      if (uErr) return NextResponse.json({ error: uErr.message }, { status: 500 })
    }

    if (typeof body?.sms_enabled === 'boolean') {
      const enabled = body.sms_enabled
      const { error: pErr } = await supabaseAdmin.from('basecamp_sms_preferences').upsert(
        {
          user_id: targetUserId,
          sms_enabled: enabled,
          sms_opted_out: !enabled,
          ...(enabled ? { opted_in_at: nowIso, opted_out_at: null } : { opted_out_at: nowIso }),
          opt_in_source: 'admin_directory_update',
          updated_at: nowIso,
        },
        { onConflict: 'user_id' }
      )
      if (pErr) return NextResponse.json({ error: pErr.message }, { status: 500 })
    }

    return NextResponse.json({ ok: true })
  }

  return NextResponse.json({ error: 'scope no soportado' }, { status: 400 })
}

export async function POST(req: NextRequest) {
  const user = await getServerUser(req)
  if (!user || !isAdminRole(user.role)) {
    return NextResponse.json({ error: 'Solo administradores pueden enviar SMS de prueba' }, { status: 403 })
  }

  const body = await req.json().catch(() => ({}))
  const action = String(body?.action || '').trim()

  if (action === 'test_sms') {
    const cfg = await loadBasecampSmsConfig(true)
    const fromE164 = normalizeUsSmsPhoneE164(cfg.sms_from_number)
    const toE164 = normalizeUsSmsPhoneE164(body?.to_phone)
    if (!fromE164) {
      return NextResponse.json({ error: 'No hay número Toll-Free remitente configurado' }, { status: 400 })
    }
    if (!toE164) {
      return NextResponse.json(
        { error: 'Número destino inválido. Ingresa un número móvil de EE. UU. de 10 dígitos.' },
        { status: 400 }
      )
    }

    const testBody =
      'Tacos Gavilan (Basecamp): Prueba oficial de alertas SMS operativas internas. Responde STOP para cancelar o HELP para ayuda.'
    const sendRes = await sendTwilioSmsRaw({
      toE164,
      fromE164,
      body: testBody,
      statusCallbackUrl: 'https://tacosgavilan.vercel.app/api/sms/status',
    })

    await supabaseAdmin.from('basecamp_sms_logs').insert({
      twilio_message_sid: sendRes.sid,
      event_type: 'test',
      recording_type: 'test',
      recording_id: null,
      project_id: null,
      actor_name: user.name || user.email || 'Admin',
      recipient_user_id: Number.isFinite(Number(user.id)) ? Number(user.id) : null,
      recipient_name: 'Prueba Manual SMS',
      recipient_phone: toE164,
      body_preview: testBody,
      status: sendRes.ok ? sendRes.status : 'failed',
      error_code: sendRes.errorCode,
      error_message: sendRes.errorMessage,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })

    return NextResponse.json({ ok: sendRes.ok, result: sendRes }, { status: sendRes.ok ? 200 : 502 })
  }

  return NextResponse.json({ error: 'Acción no soportada' }, { status: 400 })
}
