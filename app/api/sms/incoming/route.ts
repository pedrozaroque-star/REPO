/**
 * @module api/sms/incoming
 * @description Webhook oficial de Twilio para respuestas SMS entrantes (`STOP`, `START`, `HELP`) y llamadas
 *              accidentales (`?voice=1`) hacia la línea Toll-Free dedicada de alertas Basecamp de Tacos Gavilan.
 *
 * @businessRules
 * - Valida criptográficamente `X-Twilio-Signature` (HMAC-SHA1) antes de procesar cualquier petición.
 * - Cumplimiento CTIA / Twilio Toll-Free obligatorio:
 *   * `STOP` / `UNSUBSCRIBE` / `CANCEL` / `END` / `QUIT` / `PARAR` / `BAJA` -> desactiva SMS (`sms_opted_out = true`)
 *     en `basecamp_sms_preferences` para todos los usuarios activos con ese número y confirma vía TwiML.
 *   * `START` / `UNSTOP` / `YES` / `ACTIVAR` -> reactiva `sms_opted_out = false, sms_enabled = true`.
 *   * `HELP` / `INFO` / `AYUDA` -> devuelve instrucciones claras en inglés/español con soporte `carlos@tacosgavilan.com`.
 * - Si `?voice=1` (alguien marca por voz al Toll-Free): responde con aviso bilingüe cortés y cuelga limpiamente.
 *
 * @dataFlow
 * - Twilio Webhook POST -> `/api/sms/incoming` -> `verifyTwilioWebhookSignature()` -> Supabase (`users`, `basecamp_sms_preferences`) -> TwiML XML.
 *
 * @notes
 * - Ruta protegida por firma HMAC de Twilio (sin sesión de navegador).
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { escapeXml, verifyTwilioWebhookSignature } from '@/lib/phone-agent'
import { normalizeUsSmsPhoneE164 } from '@/lib/basecamp-sms'

export const dynamic = 'force-dynamic'
export const maxDuration = 15

const STOP_KEYWORDS = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'PARAR', 'BAJA'])
const START_KEYWORDS = new Set(['START', 'UNSTOP', 'YES', 'ACTIVAR', 'REANUDAR'])
const HELP_KEYWORDS = new Set(['HELP', 'INFO', 'AYUDA'])

function xmlResponse(twiml: string, status = 200): NextResponse {
  return new NextResponse(twiml, {
    status,
    headers: { 'Content-Type': 'text/xml; charset=utf-8' },
  })
}

async function parseFormParams(req: NextRequest): Promise<Record<string, string>> {
  const params: Record<string, string> = {}
  try {
    const fd = await req.formData()
    fd.forEach((v, k) => {
      params[k] = String(v)
    })
  } catch {
    // fallback empty
  }
  return params
}

async function updateOptStatusForPhone(fromE164: string, optedOut: boolean): Promise<number> {
  const targetTen = fromE164.slice(2)
  const { data: users } = await supabaseAdmin
    .from('users')
    .select('id, phone')
    .eq('is_active', true)
    .not('phone', 'is', null)
    .limit(200)

  const matchingIds: number[] = []
  for (const u of users || []) {
    const norm = normalizeUsSmsPhoneE164(u.phone)
    if (norm && norm.slice(2) === targetTen) {
      matchingIds.push(Number(u.id))
    }
  }
  if (matchingIds.length === 0) return 0

  const nowIso = new Date().toISOString()
  const rows = matchingIds.map((uid) => ({
    user_id: uid,
    sms_enabled: !optedOut,
    sms_opted_out: optedOut,
    ...(optedOut ? { opted_out_at: nowIso } : { opted_in_at: nowIso, opted_out_at: null }),
    opt_in_source: optedOut ? 'sms_stop_keyword' : 'sms_start_keyword',
    updated_at: nowIso,
  }))

  await supabaseAdmin.from('basecamp_sms_preferences').upsert(rows, { onConflict: 'user_id' })
  return matchingIds.length
}

export async function POST(req: NextRequest) {
  const params = await parseFormParams(req)
  const sigCheck = verifyTwilioWebhookSignature(req, params)
  if (!sigCheck.valid) {
    return new NextResponse('Forbidden: Invalid X-Twilio-Signature', { status: 403 })
  }

  const isVoice = req.nextUrl.searchParams.get('voice') === '1' || Boolean(params.CallSid)
  if (isVoice) {
    return xmlResponse(
      `<?xml version="1.0" encoding="UTF-8"?><Response>` +
        `<Say language="es-MX">Esta es la línea automática de alertas internas de Basecamp de Tacos Gavilan. Por favor responde directamente en el sistema SM TEG o en Basecamp. Gracias.</Say>` +
        `<Say language="en-US">This is the automated Tacos Gavilan internal Basecamp notifications line. Please reply directly in SM TEG or Basecamp. Goodbye.</Say>` +
        `<Hangup/></Response>`
    )
  }

  const fromE164 = normalizeUsSmsPhoneE164(params.From)
  const firstToken = String(params.Body || '')
    .trim()
    .split(/\s+/)[0]
    ?.replace(/[^a-zA-Z]/g, '')
    .toUpperCase() || ''

  let replyText =
    'Tacos Gavilan (Basecamp): Esta línea es solo para alertas automáticas. Responde en https://tacosgavilan.vercel.app/basecamp — Responde STOP para cancelar o HELP para ayuda.'

  if (STOP_KEYWORDS.has(firstToken)) {
    if (fromE164) {
      await updateOptStatusForPhone(fromE164, true).catch(() => 0)
    }
    replyText =
      'Tacos Gavilan: Has cancelado las alertas SMS internas de Basecamp. No recibirás más mensajes. Responde START para reactivar. / You have unsubscribed from Tacos Gavilan Basecamp SMS alerts. Reply START to resubscribe.'
  } else if (START_KEYWORDS.has(firstToken)) {
    if (fromE164) {
      await updateOptStatusForPhone(fromE164, false).catch(() => 0)
    }
    replyText =
      'Tacos Gavilan: Alertas SMS internas de Basecamp reactivadas. Responde STOP para cancelar o HELP para ayuda. / Tacos Gavilan Basecamp SMS alerts reactivated. Reply STOP to opt out.'
  } else if (HELP_KEYWORDS.has(firstToken)) {
    replyText =
      'Tacos Gavilan Internal Basecamp Alerts: Operational notifications for assigned staff. Msg & data rates may apply. Help: carlos@tacosgavilan.com | Reply STOP to opt out.'
  }

  return xmlResponse(
    `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeXml(replyText)}</Message></Response>`
  )
}
