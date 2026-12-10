/**
 * @module api/sms/status
 * @description Callback de estado de entrega (Delivery Status Callback) de Twilio para mensajes SMS
 *              de alertas Basecamp. Actualiza `basecamp_sms_logs` con el resultado real (`sent`,
 *              `delivered`, `undelivered`, `failed`) y códigos de error de operador (`30032`, etc.).
 *
 * @businessRules
 * - Valida criptográficamente `X-Twilio-Signature` (HMAC-SHA1).
 * - Actualiza únicamente la fila correspondiente al `MessageSid` sin crear duplicados.
 *
 * @dataFlow
 * - Twilio Status Callback POST -> `/api/sms/status` -> `supabaseAdmin.from('basecamp_sms_logs').update(...)`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { verifyTwilioWebhookSignature } from '@/lib/phone-agent'

export const dynamic = 'force-dynamic'
export const maxDuration = 15

export async function POST(req: NextRequest) {
  const params: Record<string, string> = {}
  try {
    const fd = await req.formData()
    fd.forEach((v, k) => {
      params[k] = String(v)
    })
  } catch {
    return NextResponse.json({ error: 'Invalid form payload' }, { status: 400 })
  }

  const sigCheck = verifyTwilioWebhookSignature(req, params)
  if (!sigCheck.valid) {
    return new NextResponse('Forbidden: Invalid X-Twilio-Signature', { status: 403 })
  }

  const messageSid = String(params.MessageSid || params.SmsSid || '').trim()
  const status = String(params.MessageStatus || params.SmsStatus || '').trim().toLowerCase()
  const errorCode = params.ErrorCode ? String(params.ErrorCode).trim() : null
  const errorMessage = params.ErrorMessage ? String(params.ErrorMessage).trim().slice(0, 280) : null

  if (messageSid && status) {
    await supabaseAdmin
      .from('basecamp_sms_logs')
      .update({
        status,
        ...(errorCode ? { error_code: errorCode } : {}),
        ...(errorMessage ? { error_message: errorMessage } : {}),
        updated_at: new Date().toISOString(),
      })
      .eq('twilio_message_sid', messageSid)
  }

  return NextResponse.json({ ok: true })
}
