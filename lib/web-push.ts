/**
 * @module lib/web-push
 * @description Motor oficial de Notificaciones Push Nativas (Web Push RFC 8291 / VAPID) para celulares
 *              (Android Chrome, iPhone iOS 16.4+ PWA) y PC (Chrome/Edge/Safari) de Tacos Gavilan ($0/mes).
 *
 * @businessRules
 * - Las llaves VAPID (pública y privada) se almacenan únicamente en la tabla `public.push_vapid_keys`
 *   bloqueada por RLS (`REVOKE ALL FROM anon, authenticated`, accesible solo por `service_role`), evitando
 *   exponer secretos en Git o requerir configuración manual en Vercel.
 * - Si la tabla está vacía en el primer uso, genera automáticamente el par VAPID oficial con `web-push`
 *   (`subject: 'mailto:carlos@tacosgavilan.com'`) y lo persiste de forma idempotente (`id = 1`).
 * - Envía notificaciones push con urgencia `high` (`TTL: 86400`), concurrencia acotada (secuencial / tope `<= 2`)
 *   y desactiva automáticamente suscripciones expiradas (`HTTP 404` / `410`) para mantener la tabla limpia.
 *
 * @dataFlow
 * - `lib/basecamp-sms.ts` (`dispatchBasecampGlobalBellAndSms`) & `/api/push/subscribe` -> `lib/web-push.ts`
 *   -> Supabase (`push_vapid_keys`, `user_push_subscriptions`) -> Apple APNs / Google FCM / Mozilla Autopush.
 *
 * @notes
 * - Operación 100% no bloqueante y protegida contra caídas de red (timeout 10s).
 */

import * as webpushNs from 'web-push'
import { supabaseAdmin } from '@/lib/supabase'

const webpush = ((webpushNs as unknown as { default?: typeof webpushNs }).default || webpushNs) as typeof webpushNs

export interface WebPushPayload {
  title: string
  body: string
  url: string
  tag?: string
}

export interface SendWebPushResult {
  attempted: number
  sent: number
  failed: number
  expiredCleaned: number
}

interface CachedVapid {
  at: number
  subject: string
  publicKey: string
  privateKey: string
}

const VAPID_CACHE_TTL_MS = 10 * 60 * 1000
let cachedVapid: CachedVapid | null = null

export async function getOrCreateVapidKeys(): Promise<{
  subject: string
  publicKey: string
  privateKey: string
}> {
  const now = Date.now()
  if (cachedVapid && now - cachedVapid.at < VAPID_CACHE_TTL_MS) {
    return {
      subject: cachedVapid.subject,
      publicKey: cachedVapid.publicKey,
      privateKey: cachedVapid.privateKey,
    }
  }

  const { data: existing } = await supabaseAdmin
    .from('push_vapid_keys')
    .select('subject, public_key, private_key')
    .eq('id', 1)
    .maybeSingle()

  if (existing?.public_key && existing?.private_key) {
    cachedVapid = {
      at: now,
      subject: existing.subject || 'mailto:carlos@tacosgavilan.com',
      publicKey: existing.public_key,
      privateKey: existing.private_key,
    }
    return {
      subject: cachedVapid.subject,
      publicKey: cachedVapid.publicKey,
      privateKey: cachedVapid.privateKey,
    }
  }

  const generated = webpush.generateVAPIDKeys()
  const subject = 'mailto:carlos@tacosgavilan.com'

  // Idempotent insert (ignore race if two cold starts generate simultaneously)
  await supabaseAdmin.from('push_vapid_keys').upsert(
    {
      id: 1,
      subject,
      public_key: generated.publicKey,
      private_key: generated.privateKey,
      created_at: new Date().toISOString(),
    },
    { onConflict: 'id', ignoreDuplicates: true }
  )

  const { data: persisted } = await supabaseAdmin
    .from('push_vapid_keys')
    .select('subject, public_key, private_key')
    .eq('id', 1)
    .single()

  const finalKeys = {
    subject: persisted?.subject || subject,
    publicKey: persisted?.public_key || generated.publicKey,
    privateKey: persisted?.private_key || generated.privateKey,
  }
  cachedVapid = { at: now, ...finalKeys }
  return finalKeys
}

export async function getPublicVapidKey(): Promise<string> {
  const keys = await getOrCreateVapidKeys()
  return keys.publicKey
}

export async function sendWebPushToUsers(params: {
  userIds: number[]
  payload: WebPushPayload
}): Promise<SendWebPushResult> {
  const res: SendWebPushResult = {
    attempted: 0,
    sent: 0,
    failed: 0,
    expiredCleaned: 0,
  }

  const uniqueUserIds = Array.from(
    new Set(params.userIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0))
  ).slice(0, 150)

  if (uniqueUserIds.length === 0) return res

  try {
    const [vapid, subsRes] = await Promise.all([
      getOrCreateVapidKeys(),
      supabaseAdmin
        .from('user_push_subscriptions')
        .select('id, user_id, endpoint, p256dh, auth')
        .in('user_id', uniqueUserIds)
        .eq('is_active', true)
        .limit(200),
    ])

    const subs = subsRes.data || []
    if (subs.length === 0) return res

    webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey)
    const serializedPayload = JSON.stringify({
      title: params.payload.title.slice(0, 140),
      body: params.payload.body.slice(0, 240),
      url: params.payload.url || '/basecamp',
      tag: params.payload.tag || 'teg-basecamp',
    })

    const expiredIds: number[] = []
    const succeededIds: number[] = []

    // Capped concurrency (2 at a time) per server-db-protection.md
    for (let i = 0; i < subs.length; i += 2) {
      const batch = subs.slice(i, i + 2)
      await Promise.all(
        batch.map(async (sub: any) => {
          res.attempted++
          try {
            await webpush.sendNotification(
              {
                endpoint: sub.endpoint,
                keys: {
                  p256dh: sub.p256dh,
                  auth: sub.auth,
                },
              },
              serializedPayload,
              {
                TTL: 86_400,
                urgency: 'high',
                timeout: 10_000,
              }
            )
            res.sent++
            succeededIds.push(Number(sub.id))
          } catch (err: any) {
            const statusCode = Number(err?.statusCode || 0)
            if (statusCode === 404 || statusCode === 410) {
              expiredIds.push(Number(sub.id))
              res.expiredCleaned++
            } else {
              res.failed++
              await supabaseAdmin
                .from('user_push_subscriptions')
                .update({
                  last_error: String(err?.message || `HTTP ${statusCode}`).slice(0, 240),
                  updated_at: new Date().toISOString(),
                })
                .eq('id', sub.id)
                .then(() => null)
            }
          }
        })
      )
    }

    const nowIso = new Date().toISOString()
    if (succeededIds.length > 0) {
      await supabaseAdmin
        .from('user_push_subscriptions')
        .update({ last_success_at: nowIso, last_error: null, updated_at: nowIso })
        .in('id', succeededIds.slice(0, 150))
    }
    if (expiredIds.length > 0) {
      await supabaseAdmin
        .from('user_push_subscriptions')
        .delete()
        .in('id', expiredIds.slice(0, 150))
    }

    return res
  } catch (err: any) {
    console.warn('⚠️ [WebPush] Non-fatal dispatch error:', err?.message || err)
    return res
  }
}
