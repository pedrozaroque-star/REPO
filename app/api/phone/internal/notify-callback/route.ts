/**
 * @module app/api/phone/internal/notify-callback/route
 * @description Endpoint interno servidor-a-servidor para disparar alertas multi-canal inmediatas (`t = 0s`:
 *              Realtime Broadcast sin PII + Campana Global `public.notifications` + Web Push móvil/PC + SMS
 *              Toll-Free en emergencias `critical`) cuando Supabase Edge Function (`phone-live-bridge`) o un
 *              servicio interno inserta un recado en `public.phone_callback_requests`.
 *
 * @businessRules
 * - **Autenticación Fail-Closed**: exige `Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>` (o `<CRON_SECRET>`)
 *   o header `x-internal-secret` válido comparado en tiempo constante (`safeTimingEqual`).
 * - **Idempotencia Atómica y Aislamiento de Simulador**: delega en `notifyPhoneCallbackCreated`, que reclama
 *   atómicamente `notified_at` una sola vez y omite registros `source === 'simulator'` o no pendientes.
 *
 * @dataFlow
 * - `supabase/functions/phone-live-bridge` -> `POST /api/phone/internal/notify-callback` (`{ callbackId }`)
 *   -> `notifyPhoneCallbackCreated()` (`lib/phone-callback-notifications.ts`) -> JSON `{ ok, bellInserted, pushSent, smsSent }`.
 *
 * @notes
 * - `dynamic = 'force-dynamic'` y `maxDuration = 15` conforme a `.agents/rules/server-db-protection.md`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { getCronSecret, safeTimingEqual } from '@/lib/auth-server'
import {
  notifyDeliveryArmorPhoneNoteCreated,
  notifyPhoneCallbackCreated,
} from '@/lib/phone-callback-notifications'

export const dynamic = 'force-dynamic'
export const maxDuration = 15

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }

function isAuthorizedInternalRequest(request: NextRequest): boolean {
  const serviceRoleKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()
  const ttsSigningSecret = String(process.env.PHONE_TTS_SIGNING_SECRET || '').trim()
  const cronSecret = getCronSecret()
  const internalWebhookSecret = String(process.env.INTERNAL_WEBHOOK_SECRET || '').trim()

  const validSecrets = [serviceRoleKey, ttsSigningSecret, cronSecret, internalWebhookSecret].filter(
    (s): s is string => Boolean(s && s.length >= 12 && s !== 'placeholder')
  )
  if (validSecrets.length === 0) {
    return false
  }

  const authHeader = request.headers.get('authorization') || request.headers.get('Authorization') || ''
  if (authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim()
    if (bearer && validSecrets.some((secret) => safeTimingEqual(bearer, secret))) {
      return true
    }
  }

  const headerSecret = (request.headers.get('x-internal-secret') || '').trim()
  if (headerSecret && validSecrets.some((secret) => safeTimingEqual(headerSecret, secret))) {
    return true
  }

  return false
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!isAuthorizedInternalRequest(request)) {
    return NextResponse.json(
      { ok: false, error: 'No autorizado' },
      { status: 401, headers: NO_STORE_HEADERS }
    )
  }

  try {
    const body = await request.json().catch(() => null)
    const callbackId = typeof body?.callbackId === 'string' ? body.callbackId.trim() : ''
    const noteId = typeof body?.noteId === 'string' ? body.noteId.trim() : ''
    const source = typeof body?.source === 'string' ? body.source.trim() : null

    if (!callbackId && !noteId) {
      return NextResponse.json(
        { ok: false, error: 'callbackId o noteId es obligatorio' },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    if (callbackId) {
      const result = await notifyPhoneCallbackCreated({ callbackId, source })
      return NextResponse.json(
        {
          callbackId,
          ...result,
        },
        { status: 200, headers: NO_STORE_HEADERS }
      )
    }

    const noteResult = await notifyDeliveryArmorPhoneNoteCreated({ noteId, source })
    return NextResponse.json(
      {
        noteId,
        ...noteResult,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    )
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[api/phone/internal/notify-callback] Error:', msg.slice(0, 240))
    return NextResponse.json(
      { ok: false, error: 'Error interno al procesar notificación de recado' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}
