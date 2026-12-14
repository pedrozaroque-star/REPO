/**
 * @module api/push/subscribe
 * @description API autenticada para obtener la llave pública VAPID, registrar o eliminar suscripciones
 *              Web Push (celulares iOS PWA / Android / PC Chrome) y enviar una notificación push de prueba
 *              inmediata al dispositivo del usuario autenticado.
 *
 * @businessRules
 * - Requiere sesión válida (`getServerUser`).
 * - Cada usuario solo gestiona sus propias suscripciones (`user_id = Number(user.id)`).
 * - Los administradores también reciben el conteo de dispositivos activos por usuario en `GET`.
 *
 * @dataFlow
 * - `BasecampSmsSettingsModal.tsx` / `BasecampPushQuickBanner.tsx` -> `/api/push/subscribe`
 *   -> `lib/web-push.ts` + Supabase (`user_push_subscriptions`, `push_vapid_keys`).
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { getServerUser } from '@/lib/auth-server'
import { getPublicVapidKey, sendWebPushToUsers } from '@/lib/web-push'

export const dynamic = 'force-dynamic'
export const maxDuration = 15

function detectDeviceLabel(ua: string): string {
  const s = String(ua || '')
  if (/iPhone/i.test(s)) return 'iPhone (Safari PWA)'
  if (/iPad/i.test(s)) return 'iPad (Safari PWA)'
  if (/Android/i.test(s)) return /Chrome/i.test(s) ? 'Android (Chrome)' : 'Android'
  if (/Edg\//i.test(s)) return 'PC (Microsoft Edge)'
  if (/Chrome/i.test(s)) return /Mac/i.test(s) ? 'Mac (Chrome)' : 'PC (Chrome)'
  if (/Safari/i.test(s)) return 'Mac (Safari)'
  if (/Firefox/i.test(s)) return 'PC (Firefox)'
  return 'Navegador Web'
}

export async function GET(req: NextRequest) {
  const user = await getServerUser(req)
  if (!user) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  const uid = Number(user.id)
  const isAdmin = ['admin', 'superadmin', 'owner'].includes(String(user.role || '').toLowerCase())

  const [publicKey, mySubsRes, teamCountsRes] = await Promise.all([
    getPublicVapidKey(),
    Number.isFinite(uid)
      ? supabaseAdmin
          .from('user_push_subscriptions')
          .select('id, endpoint, device_label, is_active, last_success_at, created_at')
          .eq('user_id', uid)
          .eq('is_active', true)
          .order('updated_at', { ascending: false })
          .limit(20)
      : Promise.resolve({ data: [] }),
    isAdmin
      ? supabaseAdmin
          .from('user_push_subscriptions')
          .select('user_id')
          .eq('is_active', true)
          .limit(500)
      : Promise.resolve({ data: null }),
  ])

  const devicesByUserId: Record<number, number> = {}
  if (Array.isArray(teamCountsRes.data)) {
    for (const row of teamCountsRes.data as Array<{ user_id: number }>) {
      const k = Number(row.user_id)
      devicesByUserId[k] = (devicesByUserId[k] || 0) + 1
    }
  }

  return NextResponse.json({
    publicKey,
    subscriptions: mySubsRes.data || [],
    ...(isAdmin ? { devicesByUserId } : {}),
  })
}

export async function POST(req: NextRequest) {
  const user = await getServerUser(req)
  if (!user) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  const uid = Number(user.id)
  if (!Number.isFinite(uid) || uid <= 0) {
    return NextResponse.json({ error: 'Usuario inválido' }, { status: 400 })
  }

  const body = await req.json().catch(() => ({}))
  const sub = body?.subscription || body
  const endpoint = String(sub?.endpoint || '').trim()
  const p256dh = String(sub?.keys?.p256dh || '').trim()
  const auth = String(sub?.keys?.auth || '').trim()

  if (!endpoint.startsWith('https://') || !p256dh || !auth) {
    return NextResponse.json({ error: 'Suscripción Push inválida' }, { status: 400 })
  }

  const ua = String(req.headers.get('user-agent') || '').slice(0, 260)
  const deviceLabel = String(body?.device_label || '').trim().slice(0, 80) || detectDeviceLabel(ua)
  const nowIso = new Date().toISOString()

  const { data, error } = await supabaseAdmin
    .from('user_push_subscriptions')
    .upsert(
      {
        user_id: uid,
        endpoint,
        p256dh,
        auth,
        device_label: deviceLabel,
        user_agent: ua,
        is_active: true,
        last_error: null,
        updated_at: nowIso,
      },
      { onConflict: 'endpoint' }
    )
    .select('id, device_label, created_at')
    .single()

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({ ok: true, subscription: data })
}

export async function DELETE(req: NextRequest) {
  const user = await getServerUser(req)
  if (!user) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  const uid = Number(user.id)
  const body = await req.json().catch(() => ({}))
  const endpoint = String(body?.endpoint || '').trim()

  if (endpoint) {
    await supabaseAdmin
      .from('user_push_subscriptions')
      .delete()
      .eq('user_id', uid)
      .eq('endpoint', endpoint)
  } else {
    await supabaseAdmin
      .from('user_push_subscriptions')
      .delete()
      .eq('user_id', uid)
  }

  return NextResponse.json({ ok: true })
}

export async function PUT(req: NextRequest) {
  const user = await getServerUser(req)
  if (!user) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  const uid = Number(user.id)
  if (!Number.isFinite(uid) || uid <= 0) {
    return NextResponse.json({ error: 'Usuario inválido' }, { status: 400 })
  }

  const body = await req.json().catch(() => ({}))
  const context = String(body?.context || 'basecamp').trim().toLowerCase()
  const isPhoneOrBoard = context === 'phone' || context === 'order_ready_board'

  const result = await sendWebPushToUsers({
    userIds: [uid],
    payload: {
      title: isPhoneOrBoard
        ? 'Tacos Gavilan — Alertas Push Activas 📞🔔'
        : 'Tacos Gavilan — Push Móvil Activo 🔔',
      body: isPhoneOrBoard
        ? '¡Listo! En este dispositivo recibirás al instante los mensajes y recados de llamadas telefónicas de tu sucursal.'
        : '¡Listo! Así te llegarán en tiempo real los comentarios y menciones de Basecamp en tu celular o PC.',
      url:
        context === 'order_ready_board'
          ? '/order-ready-board'
          : context === 'phone'
            ? '/admin/llamadas?tab=calls'
            : '/basecamp',
      tag: `teg-push-test-${Date.now()}`,
    },
  })

  if (result.attempted === 0) {
    return NextResponse.json(
      { error: 'No tienes ningún dispositivo suscrito todavía. Primero activa el Push en este dispositivo.' },
      { status: 400 }
    )
  }

  return NextResponse.json({ ok: result.sent > 0, result })
}
