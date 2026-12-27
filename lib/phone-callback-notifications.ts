/**
 * @module lib/phone-callback-notifications
 * @description Motor unificado e idempotente de alertas multi-canal en tiempo real (Tier 1 `t = 0s`),
 *              red de seguridad (`dispatchUnnotifiedPhoneAlertsSafetyNet`) y escalamiento determinista
 *              por SLA (Tier 2 `10m` / `20m`) para Recados Telefónicos Prioritarios
 *              (`public.phone_callback_requests`) y Notas Telefónicas de Órdenes en Vivo
 *              (`public.delivery_armor_phone_notes`) de la Contestadora IA (Kore) en Tacos Gavilan.
 *
 * @businessRules
 * - Marca comercial estricta: **Tacos Gavilan** (jamás "Tacos El Gavilan"); las sucursales de Los Ángeles
 *   (#5, #6 y #7) se formatean siempre con `Los Ángeles` y sus entrecalles vía `formatCustomerStoreName`.
 * - **Aislamiento de Simulador**: Toda fila con `source === 'simulator'` o estatus distinto de `'pending'`
 *   se omite de inmediato sin emitir alertas, campanas, Web Push ni SMS a personal real.
 * - **Tier 1 (`notifyPhoneCallbackCreated`, `t = 0s`)**:
 *   1. Reclamo atómico idempotente (`UPDATE phone_callback_requests SET notified_at = now() WHERE id = ... AND status = 'pending' AND notified_at IS NULL`)
 *      para garantizar cero alertas duplicadas aunque coexistan disparos desde `phone-live-bridge`, Next.js y `/api/phone/status`.
 *   2. Ping ligero vía Supabase Realtime Broadcast en `phone-callbacks-alert-${store_id}` (estrictamente sin PII en el payload).
 *   3. Inserción en la Campana Global (`public.notifications`) con deep-link directo `/admin/llamadas?tab=calls&storeId={storeId}&callbackId={id}`
 *      para el Gerente (`manager`) y Asistentes (`asistente`) activos de la sucursal, sumando de inmediato al Supervisor Regional
 *      (`stores.supervisor_id`) cuando `urgency IN ('critical', 'urgent')` o `reason_category IN ('safety_emergency', 'food_safety')`.
 *   4. Despacho de Web Push nativo (`sendWebPushToUsers`, $0/mes) a los mismos destinatarios.
 *   5. En emergencias `urgency === 'critical'` cuando `bc_system_config.sms_enabled === true`, envía 1 SMS Toll-Free conciso
 *      cumpliendo normas CTIA (`Reply STOP to opt out`), con `AbortSignal.timeout(10_000)`, respeto a `basecamp_sms_preferences`
 *      y enfriamiento anti-spam (`cooldown`) de 5 minutos por sucursal.
 * - **Tier 2 (`escalateOverduePhoneCallbacks`, sin cron nuevo — invocado desde `/api/cron/process-mobile-outbox`)**:
 *   1. Activo únicamente en ventana operativa `07:00 AM – 04:14 AM America/Los_Angeles` (silencio nocturno `04:15–06:59 AM PT`).
 *   2. Consulta escalar acotada (`LIMIT 30`) apoyada en el índice parcial `idx_phone_callbacks_pending_sla`.
 *   3. Escala una sola vez (`SET supervisor_escalated_at = now()`) recados `critical` con `>= 10 min` sin atender y recados
 *      `high`/`urgent` con `>= 20 min` sin atender hacia el Supervisor Regional (`stores.supervisor_id`) y Administradores
 *      Operativos vía `public.notifications` + `sendWebPushToUsers` (+ 1 SMS Toll-Free en `critical` si `sms_enabled === true`).
 *
 * @dataFlow
 * - `phone-live-bridge` -> `POST /api/phone/internal/notify-callback` -> `notifyPhoneCallbackCreated()`
 * - `lib/phone-agent.ts` / `lib/phone-live-kore.ts` / `lib/phone-kitchen-alerts.ts` / `app/api/phone/status/route.ts` -> `notifyPhoneCallbackCreated()`
 * - `GET/POST /api/cron/process-mobile-outbox` -> `escalateOverduePhoneCallbacks()`
 *   -> Supabase (`phone_callback_requests`, `stores`, `users`, `notifications`, `basecamp_sms_preferences`, `basecamp_sms_logs`)
 *   + Realtime Broadcast + `lib/web-push.ts` + Twilio REST API.
 *
 * @notes
 * - Cumple `.agents/rules/server-db-protection.md`: cero `SELECT *`, concurrencia `<= 2`, contexto compartido fuera de bucles,
 *   límites estrictos y `AbortSignal.timeout` en toda petición HTTP externa.
 */

import { supabaseAdmin } from '@/lib/supabase'
import { formatCustomerStoreName } from '@/lib/customer-store-names'
import {
  formatUsPhoneDisplay,
  loadBasecampSmsConfig,
  normalizeUsSmsPhoneE164,
  type BasecampSmsConfigRow,
} from '@/lib/basecamp-sms'
import { sendWebPushToUsers } from '@/lib/web-push'

export interface NotifyPhoneCallbackInput {
  callbackId: string
  source?: string | null
}

export interface NotifyPhoneNoteInput {
  noteId: string
  source?: string | null
}

interface DeliveryArmorPhoneNoteScalarRow {
  id: string
  store_id: number
  source: string | null
  callback_id: string | null
  toast_display_number: string | null
  platform: string | null
  short_order_key: string | null
  order_customer_name: string | null
  caller_name: string | null
  caller_phone: string | null
  request_type: string | null
  note_summary_es: string | null
  requested_pickup_time: string | null
  status: string
  notified_at: string | null
  created_at: string
}

interface CallbackScalarRow {
  id: string
  call_id: string | null
  store_id: number
  origin_store_id: number | null
  source: string | null
  caller_name: string
  caller_phone: string
  caller_type: string
  urgency: string
  reason_category: string
  reason_summary: string
  ticket_or_order_number: string | null
  status: string
  notified_at: string | null
  supervisor_escalated_at: string | null
  business_date: string
  created_at: string
}

interface StoreScalarRow {
  id: number
  name: string | null
  code: string | null
  supervisor_id: number | null
}

interface StaffUserRow {
  id: number
  full_name: string | null
  email: string | null
  phone: string | null
  role: string | null
  store_id: number | null
  is_active: boolean | null
}

const CALLBACK_SCALAR_COLUMNS =
  'id, call_id, store_id, origin_store_id, source, caller_name, caller_phone, caller_type, urgency, reason_category, reason_summary, ticket_or_order_number, status, notified_at, supervisor_escalated_at, business_date, created_at'

const PHONE_NOTE_SCALAR_COLUMNS =
  'id, store_id, source, callback_id, toast_display_number, platform, short_order_key, order_customer_name, caller_name, caller_phone, request_type, note_summary_es, requested_pickup_time, status, notified_at, created_at'

const STORE_RECIPIENT_ROLES = ['manager', 'general_manager', 'gerente', 'asistente', 'assistant']
const MANAGER_ROLE_SET = new Set(['manager', 'general_manager', 'gerente'])

function normalizeIdentityToken(raw: string | null | undefined): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/tacos\s*gavilan/g, '')
    .replace(/[^a-z0-9]/g, '')
}

function hasPersonalHumanStoreManager(managers: StaffUserRow[], storeRow: StoreScalarRow | null): boolean {
  if (managers.length === 0) return false
  const storeNameNorm = normalizeIdentityToken(storeRow?.name)
  const storeCodeNorm = normalizeIdentityToken(storeRow?.code)
  return managers.some((m) => {
    const nameNorm = normalizeIdentityToken(m.full_name)
    if (!nameNorm) return false
    if (storeNameNorm && nameNorm === storeNameNorm) return false
    if (storeCodeNorm && nameNorm === storeCodeNorm) return false
    return true
  })
}

function formatPhoneNotePrefix(requestTypeRaw: string | null | undefined): string {
  const rt = String(requestTypeRaw || 'condiments').trim().toLowerCase()
  if (rt === 'pickup_time_change') return '🕒 Cambio de Hora (Teléfono)'
  if (rt === 'fiesta_platter_custom') return '🍱 Fiesta Platter (Teléfono)'
  if (rt === 'wrong_store_stop') return '🛑 NO Preparar (Orden Movida)'
  if (rt === 'wrong_store_prepare') return '🍳 Preparar Aquí (Orden Movida)'
  if (rt === 'item_modification' || rt === 'both') return '📝 Ajuste de Orden (Teléfono)'
  return '🌶️ Nota de Orden (Teléfono)'
}

const CRITICAL_SLA_MS = 10 * 60 * 1000 // 10 minutos
const HIGH_SLA_MS = 20 * 60 * 1000 // 20 minutos
const STORE_SMS_COOLDOWN_MS = 5 * 60 * 1000 // 5 minutos por sucursal

// Exclusión de cuentas administrativas puramente contables/externas (RRHH externo / Contabilidad) en escalamientos operativos de tienda
const NON_OPERATIONAL_ADMIN_EMAILS = new Set([
  'yasmin@tacosgavilan.com',
  'ap@tacosgavilan.com',
  'raquel@tacosgavilan.com',
])

const localStoreSmsCooldownByStore = new Map<number, number>()

function truncateClean(raw: string | null | undefined, maxLen: number): string {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, Math.max(8, maxLen - 1)).trim()}…`
}

function getPublicAppBaseUrl(): string {
  const candidates = [
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.NEXT_PUBLIC_SITE_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL.replace(/^https?:\/\//i, '')}`
      : '',
  ]
  for (const raw of candidates) {
    const clean = String(raw || '').trim().replace(/\/+$/, '')
    if (/^https:\/\//i.test(clean) && !/localhost|127\.0\.0\.1/i.test(clean)) {
      return clean
    }
  }
  return 'https://tacosgavilan.vercel.app'
}

function buildCallbackDeepLink(storeId: number, callbackId: string): string {
  return `/admin/llamadas?tab=calls&storeId=${encodeURIComponent(String(storeId))}&callbackId=${encodeURIComponent(callbackId)}`
}

/**
 * Verifica si el reloj actual en `America/Los_Angeles` está dentro de la ventana operativa
 * `07:00 AM – 04:14 AM` (excluyendo la ventana muerta `04:15 AM – 06:59 AM`).
 */
export function isWithinPhoneEscalationWindowLA(now: Date = new Date()): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const rawHour = parseInt(parts.find((p) => p.type === 'hour')?.value || '12', 10)
  const hour = Number.isFinite(rawHour) ? rawHour % 24 : 12
  const rawMin = parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10)
  const minute = Number.isFinite(rawMin) ? rawMin : 0
  const totalMinutes = hour * 60 + minute
  const isDeadHours = totalMinutes >= 4 * 60 + 15 && totalMinutes < 7 * 60
  return !isDeadHours
}

function isOperationalAdminUser(u: StaffUserRow): boolean {
  if (u.is_active === false) return false
  const role = String(u.role || '').trim().toLowerCase()
  if (role !== 'admin') return false
  const email = String(u.email || '').trim().toLowerCase()
  if (!email.endsWith('@tacosgavilan.com')) return false
  if (NON_OPERATIONAL_ADMIN_EMAILS.has(email)) return false
  return true
}

function formatUrgencyPrefix(urgencyRaw: string, categoryRaw: string, escalated = false): string {
  const u = String(urgencyRaw || 'normal').trim().toLowerCase()
  const c = String(categoryRaw || 'other').trim().toLowerCase()
  if (escalated) {
    return u === 'critical' || c === 'safety_emergency' || c === 'food_safety'
      ? '🚨 SLA CRÍTICO VENCIDO'
      : '⏰ SLA VENCIDO'
  }
  if (c === 'safety_emergency') return '🚨 EMERGENCIA EN TIENDA'
  if (c === 'food_safety') return '🚨 SEGURIDAD ALIMENTARIA'
  if (u === 'critical' || u === 'urgent') return '🚨 ALERTA URGENTE'
  if (u === 'high') return '⚠️ Recado Prioritario'
  if (c === 'catering_lead') return '🎉 Prospecto VIP Catering'
  return '📞 Recado Telefónico'
}

/**
 * Emite un ping ligero vía Supabase Realtime Broadcast en `phone-callbacks-alert-${storeId}`
 * sin incluir datos personales (PII) en el payload.
 */
async function broadcastPhoneCallbackAlertPing(params: {
  storeId: number
  callbackId: string
  urgency: string
  reasonCategory: string
  escalated?: boolean
}): Promise<void> {
  try {
    const baseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/+$/, '')
    const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()
    if (!baseUrl || !serviceKey) return

    await fetch(`${baseUrl}/realtime/v1/api/broadcast`, {
      method: 'POST',
      signal: AbortSignal.timeout(2_500),
      headers: {
        'Content-Type': 'application/json',
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
      },
      body: JSON.stringify({
        messages: [
          {
            topic: `phone-callbacks-alert-${params.storeId}`,
            event: 'phone_callback_alert',
            payload: {
              storeId: params.storeId,
              callbackId: params.callbackId,
              urgency: params.urgency,
              reasonCategory: params.reasonCategory,
              escalated: Boolean(params.escalated),
              status: 'pending',
              ts: Date.now(),
            },
          },
        ],
      }),
    })
  } catch {
    // No bloqueante: el polling autenticado y Web Push actúan como respaldo
  }
}

/**
 * Envía 1 SMS vía Twilio REST API con `AbortSignal.timeout(10_000)` y enfriamiento de 5 min por sucursal.
 */
async function sendCriticalPhoneCallbackSmsOncePerStore(params: {
  cb: CallbackScalarRow
  storeLabel: string
  relativeLink: string
  candidates: StaffUserRow[]
  smsConfig: BasecampSmsConfigRow
  escalated: boolean
}): Promise<number> {
  const fromE164 = normalizeUsSmsPhoneE164(params.smsConfig.sms_from_number)
  if (!params.smsConfig.sms_enabled || !fromE164 || params.candidates.length === 0) {
    return 0
  }

  const accountSid = String(process.env.TWILIO_ACCOUNT_SID || '').trim()
  const authToken = String(process.env.TWILIO_AUTH_TOKEN || '').trim()
  if (!accountSid || !authToken) return 0

  const storeId = Number(params.cb.store_id)
  const nowMs = Date.now()
  const localLastSent = localStoreSmsCooldownByStore.get(storeId) || 0
  if (nowMs - localLastSent < STORE_SMS_COOLDOWN_MS) {
    return 0
  }

  const storeCooldownKey = `phone_store_${storeId}`
  const cooldownCutoffIso = new Date(nowMs - STORE_SMS_COOLDOWN_MS).toISOString()
  const candidateIds = Array.from(new Set(params.candidates.map((u) => Number(u.id)).filter((n) => n > 0))).slice(0, 30)
  if (candidateIds.length === 0) return 0

  const [cooldownRes, prefsRes] = await Promise.all([
    supabaseAdmin
      .from('basecamp_sms_logs')
      .select('id')
      .eq('project_id', storeCooldownKey)
      .in('status', ['queued', 'sent', 'delivered'])
      .gte('created_at', cooldownCutoffIso)
      .limit(1),
    supabaseAdmin
      .from('basecamp_sms_preferences')
      .select('user_id, sms_enabled, sms_opted_out')
      .in('user_id', candidateIds),
  ])

  if ((cooldownRes.data || []).length > 0) {
    localStoreSmsCooldownByStore.set(storeId, nowMs)
    return 0
  }

  const prefMap = new Map<number, { sms_enabled: boolean; sms_opted_out: boolean }>()
  for (const row of prefsRes.data || []) {
    prefMap.set(Number((row as any).user_id), {
      sms_enabled: (row as any).sms_enabled !== false,
      sms_opted_out: Boolean((row as any).sms_opted_out),
    })
  }

  let chosenUser: StaffUserRow | null = null
  let chosenPhoneE164: string | null = null
  for (const candidate of params.candidates) {
    const pref = prefMap.get(Number(candidate.id))
    if (pref?.sms_opted_out || pref?.sms_enabled === false) continue
    const toE164 = normalizeUsSmsPhoneE164(candidate.phone)
    if (!toE164) continue
    chosenUser = candidate
    chosenPhoneE164 = toE164
    break
  }

  if (!chosenUser || !chosenPhoneE164) return 0

  const absoluteUrl = `${getPublicAppBaseUrl()}${params.relativeLink}`
  const summaryClean = truncateClean(params.cb.reason_summary, 78)
  const callerClean = truncateClean(params.cb.caller_name || 'Cliente', 24)
  const prefixLabel = params.escalated ? 'URGENTE SIN ATENDER' : 'ALERTA CRITICA'
  const smsBody = `Tacos Gavilan (${params.storeLabel}): ${prefixLabel} - ${callerClean}: "${summaryClean}". Ver: ${absoluteUrl} (Reply STOP to opt out)`

  const form = new URLSearchParams({
    To: chosenPhoneE164,
    From: fromE164,
    Body: smsBody,
    StatusCallback: `${getPublicAppBaseUrl()}/api/sms/status`,
  })
  const authHeader = 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64')

  let ok = false
  let sid: string | null = null
  let status = 'failed'
  let errorCode: string | null = null
  let errorMessage: string | null = null

  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(10_000),
    })
    const json = await res.json().catch(() => null)
    if (res.ok) {
      ok = true
      sid = json?.sid ? String(json.sid) : null
      status = String(json?.status || 'queued')
      localStoreSmsCooldownByStore.set(storeId, Date.now())
    } else {
      errorCode = json?.code ? String(json.code) : String(res.status)
      errorMessage = String(json?.message || `Twilio HTTP ${res.status}`).slice(0, 260)
    }
  } catch (err: unknown) {
    errorCode = 'NETWORK_TIMEOUT'
    errorMessage = (err instanceof Error ? err.message : String(err)).slice(0, 260)
  }

  const logIso = new Date().toISOString()
  await supabaseAdmin
    .from('basecamp_sms_logs')
    .insert({
      twilio_message_sid: sid,
      event_type: params.escalated ? 'phone_callback_sla_critical' : 'phone_callback_critical',
      recording_type: 'phone_callback',
      recording_id: params.cb.id,
      project_id: storeCooldownKey,
      actor_name: 'Contestadora IA (Kore)',
      recipient_user_id: chosenUser.id,
      recipient_name: chosenUser.full_name || chosenUser.email || null,
      recipient_phone: chosenPhoneE164,
      body_preview: smsBody.slice(0, 320),
      status: ok ? status : 'failed',
      error_code: errorCode,
      error_message: errorMessage,
      created_at: logIso,
      updated_at: logIso,
    })
    .then(({ error }) => {
      if (error) console.warn('[phone-callback-notifications] SMS log insert warning:', error.message)
    })

  return ok ? 1 : 0
}

/**
 * Tier 1 (`t = 0s`): Notifica de forma idempotente la creación de un recado telefónico real (`source !== 'simulator'`).
 */
export async function notifyPhoneCallbackCreated(
  input: string | NotifyPhoneCallbackInput
): Promise<{ ok: boolean; bellInserted: number; pushSent: number; smsSent: number; skipped?: string }> {
  const callbackId =
    typeof input === 'string' ? input.trim() : String(input?.callbackId || '').trim()
  const sourceHint =
    typeof input === 'object' && input !== null && input.source ? String(input.source).trim().toLowerCase() : null

  if (!callbackId) {
    return { ok: false, bellInserted: 0, pushSent: 0, smsSent: 0, skipped: 'missing_callback_id' }
  }
  if (sourceHint === 'simulator') {
    return { ok: true, bellInserted: 0, pushSent: 0, smsSent: 0, skipped: 'simulator' }
  }

  try {
    const { data: rawCb, error: fetchErr } = await supabaseAdmin
      .from('phone_callback_requests')
      .select(CALLBACK_SCALAR_COLUMNS)
      .eq('id', callbackId)
      .maybeSingle()

    if (fetchErr || !rawCb) {
      return {
        ok: false,
        bellInserted: 0,
        pushSent: 0,
        smsSent: 0,
        skipped: fetchErr ? `db_error:${fetchErr.message}` : 'not_found',
      }
    }

    const cb = rawCb as unknown as CallbackScalarRow
    const rowSource = String(cb.source || 'twilio').trim().toLowerCase()
    if (rowSource === 'simulator') {
      return { ok: true, bellInserted: 0, pushSent: 0, smsSent: 0, skipped: 'simulator' }
    }
    if (String(cb.status || '').trim().toLowerCase() !== 'pending') {
      return { ok: true, bellInserted: 0, pushSent: 0, smsSent: 0, skipped: 'not_pending' }
    }
    if (cb.notified_at) {
      return { ok: true, bellInserted: 0, pushSent: 0, smsSent: 0, skipped: 'already_notified' }
    }

    // Reclamo atómico para impedir doble notificación ante triggers concurrentes
    const claimedIso = new Date().toISOString()
    const { data: claimed, error: claimErr } = await supabaseAdmin
      .from('phone_callback_requests')
      .update({ notified_at: claimedIso })
      .eq('id', cb.id)
      .eq('status', 'pending')
      .is('notified_at', null)
      .select('id')
      .maybeSingle()

    if (claimErr) {
      return { ok: false, bellInserted: 0, pushSent: 0, smsSent: 0, skipped: `claim_error:${claimErr.message}` }
    }
    if (!claimed) {
      return { ok: true, bellInserted: 0, pushSent: 0, smsSent: 0, skipped: 'already_notified' }
    }

    // Concurrencia acotada (2 consultas simultáneas)
    const [storeRes, storeUsersRes] = await Promise.all([
      supabaseAdmin
        .from('stores')
        .select('id, name, code, supervisor_id')
        .eq('id', cb.store_id)
        .maybeSingle(),
      supabaseAdmin
        .from('users')
        .select('id, full_name, email, phone, role, store_id, is_active')
        .eq('is_active', true)
        .eq('store_id', cb.store_id)
        .in('role', STORE_RECIPIENT_ROLES)
        .limit(30),
    ])

    const storeRow = (storeRes.data || null) as StoreScalarRow | null
    const storeStaff = ((storeUsersRes.data || []) as StaffUserRow[]).filter((u) => u.is_active !== false)
    const managers = storeStaff.filter((u) => MANAGER_ROLE_SET.has(String(u.role || '').toLowerCase()))
    const assistants = storeStaff.filter((u) => !MANAGER_ROLE_SET.has(String(u.role || '').toLowerCase()))
    const missingHumanManager = !hasPersonalHumanStoreManager(managers, storeRow)

    const urgencyNorm = String(cb.urgency || 'normal').trim().toLowerCase()
    const categoryNorm = String(cb.reason_category || 'other').trim().toLowerCase()
    const isUrgentOrCritical =
      urgencyNorm === 'critical' ||
      urgencyNorm === 'urgent' ||
      categoryNorm === 'safety_emergency' ||
      categoryNorm === 'food_safety'
    const includeSupervisorImmediately = isUrgentOrCritical || missingHumanManager

    let supervisorUser: StaffUserRow | null = null
    if (includeSupervisorImmediately && storeRow?.supervisor_id) {
      const { data: supData } = await supabaseAdmin
        .from('users')
        .select('id, full_name, email, phone, role, store_id, is_active')
        .eq('id', Number(storeRow.supervisor_id))
        .eq('is_active', true)
        .maybeSingle()
      if (supData) {
        supervisorUser = supData as StaffUserRow
      }
    }

    // Ping Realtime (< 500 ms, sin PII)
    await broadcastPhoneCallbackAlertPing({
      storeId: cb.store_id,
      callbackId: cb.id,
      urgency: urgencyNorm,
      reasonCategory: categoryNorm,
      escalated: false,
    })

    const recipientsById = new Map<number, StaffUserRow>()
    // Orden de prioridad: manager -> supervisor (si aplica o sucursal sin gerente humano como Bell) -> asistente
    for (const m of managers) recipientsById.set(Number(m.id), m)
    if (supervisorUser) recipientsById.set(Number(supervisorUser.id), supervisorUser)
    for (const a of assistants) recipientsById.set(Number(a.id), a)

    const recipients = Array.from(recipientsById.values())
    if (recipients.length === 0) {
      return { ok: true, bellInserted: 0, pushSent: 0, smsSent: 0, skipped: 'no_active_recipients' }
    }

    const storeLabel =
      formatCustomerStoreName(cb.store_id, 'es') ||
      formatCustomerStoreName({ id: cb.store_id, name: storeRow?.name, code: storeRow?.code }, 'es') ||
      'Sucursal'

    const prefix = formatUrgencyPrefix(urgencyNorm, categoryNorm, false)
    const callerLabel = truncateClean(cb.caller_name || 'Cliente en línea', 42)
    const phoneDisplay = formatUsPhoneDisplay(cb.caller_phone) || truncateClean(cb.caller_phone, 24)
    const ticketSuffix = cb.ticket_or_order_number ? ` · Ticket ${truncateClean(cb.ticket_or_order_number, 18)}` : ''
    const summaryClean = truncateClean(cb.reason_summary, 200)
    const relativeLink = buildCallbackDeepLink(cb.store_id, cb.id)

    const bellTitle = truncateClean(`${prefix} · ${storeLabel}: ${callerLabel}${ticketSuffix}`, 180)
    const bellMessage = truncateClean(
      `${summaryClean}${phoneDisplay ? ` (Tel: ${phoneDisplay})` : ''}`,
      260
    )
    const bellType: 'alert' | 'info' = urgencyNorm === 'normal' ? 'info' : 'alert'
    const nowIso = new Date().toISOString()

    const bellRows = recipients.map((u) => ({
      user_id: String(u.id),
      type: bellType,
      title: bellTitle,
      message: bellMessage,
      link: relativeLink,
      is_read: false,
      read: false,
      reference_type: 'phone_callback',
      reference_id: cb.id,
      created_at: nowIso,
    }))

    let bellInserted = 0
    const { error: bellErr } = await supabaseAdmin.from('notifications').insert(bellRows)
    if (!bellErr) {
      bellInserted = bellRows.length
    } else {
      console.warn('[phone-callback-notifications] Bell insert warning:', bellErr.message)
    }

    const pushRes = await sendWebPushToUsers({
      userIds: recipients.map((u) => Number(u.id)),
      payload: {
        title: truncateClean(`Tacos Gavilan ${storeLabel} · ${prefix}`, 115),
        body: truncateClean(`${callerLabel}${ticketSuffix}: ${summaryClean}`, 200),
        url: relativeLink,
        tag: `teg-phone-cb-${cb.id}`,
      },
    })

    let smsSent = 0
    if (
      urgencyNorm === 'critical' ||
      categoryNorm === 'safety_emergency' ||
      categoryNorm === 'food_safety'
    ) {
      const smsConfig = await loadBasecampSmsConfig()
      if (smsConfig.sms_enabled) {
        smsSent = await sendCriticalPhoneCallbackSmsOncePerStore({
          cb,
          storeLabel,
          relativeLink,
          candidates: recipients,
          smsConfig,
          escalated: false,
        })
      }
    }

    return {
      ok: true,
      bellInserted,
      pushSent: pushRes.sent,
      smsSent,
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[phone-callback-notifications] Unexpected Tier 1 error:', msg)
    return { ok: false, bellInserted: 0, pushSent: 0, smsSent: 0, skipped: `exception:${msg.slice(0, 120)}` }
  }
}

/**
 * Tier 2: Escala por SLA recados pendientes no atendidos (`critical >= 10 min`, `high`/`urgent >= 20 min`)
 * hacia el Supervisor Regional (`stores.supervisor_id`) y Administradores Operativos durante `07:00 AM – 04:14 AM PT`.
 */
export async function escalateOverduePhoneCallbacks(): Promise<{
  checked: number
  escalated: number
  pushSent: number
  smsSent: number
}> {
  if (!isWithinPhoneEscalationWindowLA()) {
    return { checked: 0, escalated: 0, pushSent: 0, smsSent: 0 }
  }

  const nowMs = Date.now()
  const tenMinAgoIso = new Date(nowMs - CRITICAL_SLA_MS).toISOString()

  const { data: rawPending, error: pendingErr } = await supabaseAdmin
    .from('phone_callback_requests')
    .select(CALLBACK_SCALAR_COLUMNS)
    .eq('status', 'pending')
    .is('supervisor_escalated_at', null)
    .or('source.is.null,source.neq.simulator')
    .in('urgency', ['critical', 'urgent', 'high'])
    .lte('created_at', tenMinAgoIso)
    .order('created_at', { ascending: true })
    .limit(30)

  if (pendingErr || !rawPending || rawPending.length === 0) {
    if (pendingErr) {
      console.warn('[phone-callback-notifications] SLA scan query error:', pendingErr.message)
    }
    return { checked: 0, escalated: 0, pushSent: 0, smsSent: 0 }
  }

  const candidates = rawPending as unknown as CallbackScalarRow[]
  const checked = candidates.length

  const overdueRows = candidates.filter((cb) => {
    if (String(cb.source || 'twilio').trim().toLowerCase() === 'simulator') return false
    const createdMs = Date.parse(String(cb.created_at || ''))
    if (!Number.isFinite(createdMs)) return false
    const ageMs = nowMs - createdMs
    const u = String(cb.urgency || '').trim().toLowerCase()
    const c = String(cb.reason_category || '').trim().toLowerCase()
    if (u === 'critical' || c === 'safety_emergency' || c === 'food_safety') {
      return ageMs >= CRITICAL_SLA_MS
    }
    if (u === 'urgent' || u === 'high') {
      return ageMs >= HIGH_SLA_MS
    }
    return false
  })

  if (overdueRows.length === 0) {
    return { checked, escalated: 0, pushSent: 0, smsSent: 0 }
  }

  // Contexto compartido fuera del bucle (Ley 5 de server-db-protection.md, concurrencia = 2)
  const storeIds = Array.from(new Set(overdueRows.map((r) => Number(r.store_id)).filter((n) => n > 0)))
  const [storesRes, leadershipRes] = await Promise.all([
    supabaseAdmin
      .from('stores')
      .select('id, name, code, supervisor_id')
      .in('id', storeIds),
    supabaseAdmin
      .from('users')
      .select('id, full_name, email, phone, role, store_id, is_active')
      .eq('is_active', true)
      .in('role', ['supervisor', 'admin'])
      .limit(50),
  ])

  const smsConfig = await loadBasecampSmsConfig()
  const storeById = new Map<number, StoreScalarRow>()
  for (const s of (storesRes.data || []) as StoreScalarRow[]) {
    storeById.set(Number(s.id), s)
  }

  const leadership = (leadershipRes.data || []) as StaffUserRow[]
  const supervisorById = new Map<number, StaffUserRow>()
  const operationalAdmins: StaffUserRow[] = []
  for (const u of leadership) {
    const role = String(u.role || '').trim().toLowerCase()
    if (role === 'supervisor' && u.is_active !== false) {
      supervisorById.set(Number(u.id), u)
    } else if (isOperationalAdminUser(u)) {
      operationalAdmins.push(u)
    }
  }

  let escalated = 0
  let pushSent = 0
  let smsSent = 0

  // Procesamiento secuencial determinista (cero fan-out paralelo)
  for (const cb of overdueRows) {
    const claimIso = new Date().toISOString()
    const { data: claimedEsc, error: escErr } = await supabaseAdmin
      .from('phone_callback_requests')
      .update({ supervisor_escalated_at: claimIso })
      .eq('id', cb.id)
      .eq('status', 'pending')
      .is('supervisor_escalated_at', null)
      .select('id')
      .maybeSingle()

    if (escErr || !claimedEsc) continue
    escalated += 1

    const storeRow = storeById.get(Number(cb.store_id)) || null
    const regionalSup =
      storeRow?.supervisor_id != null ? supervisorById.get(Number(storeRow.supervisor_id)) || null : null

    const recipientsMap = new Map<number, StaffUserRow>()
    if (regionalSup) {
      recipientsMap.set(Number(regionalSup.id), regionalSup)
    }
    for (const adminUser of operationalAdmins) {
      recipientsMap.set(Number(adminUser.id), adminUser)
    }

    const recipients = Array.from(recipientsMap.values())
    const urgencyNorm = String(cb.urgency || 'high').trim().toLowerCase()
    const categoryNorm = String(cb.reason_category || 'other').trim().toLowerCase()

    await broadcastPhoneCallbackAlertPing({
      storeId: cb.store_id,
      callbackId: cb.id,
      urgency: urgencyNorm,
      reasonCategory: categoryNorm,
      escalated: true,
    })

    if (recipients.length === 0) continue

    const storeLabel =
      formatCustomerStoreName(cb.store_id, 'es') ||
      formatCustomerStoreName({ id: cb.store_id, name: storeRow?.name, code: storeRow?.code }, 'es') ||
      'Sucursal'

    const ageMin = Math.max(
      10,
      Math.round((Date.now() - Date.parse(String(cb.created_at || claimIso))) / 60_000)
    )
    const prefix = formatUrgencyPrefix(urgencyNorm, categoryNorm, true)
    const callerLabel = truncateClean(cb.caller_name || 'Cliente en línea', 40)
    const phoneDisplay = formatUsPhoneDisplay(cb.caller_phone) || truncateClean(cb.caller_phone, 24)
    const summaryClean = truncateClean(cb.reason_summary, 185)
    const relativeLink = buildCallbackDeepLink(cb.store_id, cb.id)

    const bellTitle = truncateClean(
      `${prefix} (${ageMin}m) · ${storeLabel}: ${callerLabel}`,
      180
    )
    const bellMessage = truncateClean(
      `Sin atender tras ${ageMin} min: ${summaryClean}${phoneDisplay ? ` (Tel: ${phoneDisplay})` : ''}`,
      260
    )

    const bellRows = recipients.map((u) => ({
      user_id: String(u.id),
      type: 'alert' as const,
      title: bellTitle,
      message: bellMessage,
      link: relativeLink,
      is_read: false,
      read: false,
      reference_type: 'phone_callback_escalation',
      reference_id: cb.id,
      created_at: claimIso,
    }))

    await supabaseAdmin
      .from('notifications')
      .insert(bellRows)
      .then(({ error }) => {
        if (error) console.warn('[phone-callback-notifications] Escalation bell warning:', error.message)
      })

    const pushRes = await sendWebPushToUsers({
      userIds: recipients.map((u) => Number(u.id)),
      payload: {
        title: truncateClean(`Tacos Gavilan ${storeLabel} · ${prefix} (${ageMin}m)`, 115),
        body: truncateClean(`${callerLabel}: ${summaryClean}`, 200),
        url: relativeLink,
        tag: `teg-phone-cb-sla-${cb.id}`,
      },
    })
    pushSent += pushRes.sent

    if (
      (urgencyNorm === 'critical' ||
        categoryNorm === 'safety_emergency' ||
        categoryNorm === 'food_safety') &&
      smsConfig.sms_enabled
    ) {
      smsSent += await sendCriticalPhoneCallbackSmsOncePerStore({
        cb,
        storeLabel,
        relativeLink,
        candidates: recipients,
        smsConfig,
        escalated: true,
      })
    }
  }

  return {
    checked,
    escalated,
    pushSent,
    smsSent,
  }
}

/**
 * Tier 1 (`t = 0s`): Notifica de forma idempotente al Manager y Asistentes de la sucursal (y al Supervisor
 * Regional si la sucursal no tiene gerente personal asignado, ej. Bell) cuando un cliente deja por teléfono
 * una nota de orden activa en `public.delivery_armor_phone_notes` (condimentos, ajustes, cambio de horario
 * de recolección Toast o personalización de Fiesta Platter).
 *
 * Omite registros `source === 'simulator'` y registros con `callback_id != null` (ya cubiertos por
 * `notifyPhoneCallbackCreated` para evitar doble notificación).
 */
export async function notifyDeliveryArmorPhoneNoteCreated(
  input: string | NotifyPhoneNoteInput
): Promise<{ ok: boolean; bellInserted: number; pushSent: number; skipped?: string }> {
  const noteId = typeof input === 'string' ? input.trim() : String(input?.noteId || '').trim()
  const sourceHint =
    typeof input === 'object' && input !== null && input.source ? String(input.source).trim().toLowerCase() : null

  if (!noteId) {
    return { ok: false, bellInserted: 0, pushSent: 0, skipped: 'missing_note_id' }
  }
  if (sourceHint === 'simulator') {
    return { ok: true, bellInserted: 0, pushSent: 0, skipped: 'simulator' }
  }

  try {
    const { data: rawNote, error: fetchErr } = await supabaseAdmin
      .from('delivery_armor_phone_notes')
      .select(PHONE_NOTE_SCALAR_COLUMNS)
      .eq('id', noteId)
      .maybeSingle()

    if (fetchErr || !rawNote) {
      return {
        ok: false,
        bellInserted: 0,
        pushSent: 0,
        skipped: fetchErr ? `db_error:${fetchErr.message}` : 'not_found',
      }
    }

    const note = rawNote as unknown as DeliveryArmorPhoneNoteScalarRow
    const rowSource = String(note.source || 'twilio').trim().toLowerCase()
    if (rowSource === 'simulator') {
      return { ok: true, bellInserted: 0, pushSent: 0, skipped: 'simulator' }
    }
    if (String(note.status || '').trim().toLowerCase() !== 'pending') {
      return { ok: true, bellInserted: 0, pushSent: 0, skipped: 'not_pending' }
    }
    if (note.callback_id) {
      return { ok: true, bellInserted: 0, pushSent: 0, skipped: 'covered_by_callback' }
    }
    if (note.notified_at) {
      return { ok: true, bellInserted: 0, pushSent: 0, skipped: 'already_notified' }
    }

    const claimedIso = new Date().toISOString()
    const { data: claimed, error: claimErr } = await supabaseAdmin
      .from('delivery_armor_phone_notes')
      .update({ notified_at: claimedIso })
      .eq('id', note.id)
      .eq('status', 'pending')
      .is('notified_at', null)
      .select('id')
      .maybeSingle()

    if (claimErr) {
      return { ok: false, bellInserted: 0, pushSent: 0, skipped: `claim_error:${claimErr.message}` }
    }
    if (!claimed) {
      return { ok: true, bellInserted: 0, pushSent: 0, skipped: 'already_notified' }
    }

    const [storeRes, storeUsersRes] = await Promise.all([
      supabaseAdmin
        .from('stores')
        .select('id, name, code, supervisor_id')
        .eq('id', note.store_id)
        .maybeSingle(),
      supabaseAdmin
        .from('users')
        .select('id, full_name, email, phone, role, store_id, is_active')
        .eq('is_active', true)
        .eq('store_id', note.store_id)
        .in('role', STORE_RECIPIENT_ROLES)
        .limit(30),
    ])

    const storeRow = (storeRes.data || null) as StoreScalarRow | null
    const storeStaff = ((storeUsersRes.data || []) as StaffUserRow[]).filter((u) => u.is_active !== false)
    const managers = storeStaff.filter((u) => MANAGER_ROLE_SET.has(String(u.role || '').toLowerCase()))
    const assistants = storeStaff.filter((u) => !MANAGER_ROLE_SET.has(String(u.role || '').toLowerCase()))
    const missingHumanManager = !hasPersonalHumanStoreManager(managers, storeRow)

    let supervisorUser: StaffUserRow | null = null
    if (missingHumanManager && storeRow?.supervisor_id) {
      const { data: supData } = await supabaseAdmin
        .from('users')
        .select('id, full_name, email, phone, role, store_id, is_active')
        .eq('id', Number(storeRow.supervisor_id))
        .eq('is_active', true)
        .maybeSingle()
      if (supData) {
        supervisorUser = supData as StaffUserRow
      }
    }

    const recipientsById = new Map<number, StaffUserRow>()
    for (const m of managers) recipientsById.set(Number(m.id), m)
    if (supervisorUser) recipientsById.set(Number(supervisorUser.id), supervisorUser)
    for (const a of assistants) recipientsById.set(Number(a.id), a)

    const recipients = Array.from(recipientsById.values())
    if (recipients.length === 0) {
      return { ok: true, bellInserted: 0, pushSent: 0, skipped: 'no_active_recipients' }
    }

    const storeLabel =
      formatCustomerStoreName(note.store_id, 'es') ||
      formatCustomerStoreName({ id: note.store_id, name: storeRow?.name, code: storeRow?.code }, 'es') ||
      'Sucursal'

    const prefix = formatPhoneNotePrefix(note.request_type)
    const customerLabel = truncateClean(
      note.order_customer_name || note.caller_name || 'Cliente en línea',
      42
    )
    const orderKey = note.toast_display_number
      ? `#${String(note.toast_display_number).replace(/^#/, '')}`
      : note.short_order_key
        ? String(note.short_order_key)
        : ''
    const orderSuffix = orderKey ? ` · Orden ${truncateClean(orderKey, 18)}` : ''
    const summaryClean = truncateClean(
      note.note_summary_es ||
        (note.requested_pickup_time ? `Nuevo horario solicitado: ${note.requested_pickup_time}` : 'Mensaje telefónico de orden'),
      195
    )
    const relativeLink = '/order-ready-board'

    const bellTitle = truncateClean(`${prefix} · ${storeLabel}: ${customerLabel}${orderSuffix}`, 180)
    const noteBellType: 'alert' | 'info' =
      String(note.request_type || '').toLowerCase() === 'condiments' ? 'info' : 'alert'
    const bellRows = recipients.map((u) => ({
      user_id: String(u.id),
      type: noteBellType,
      title: bellTitle,
      message: summaryClean,
      link: relativeLink,
      is_read: false,
      read: false,
      reference_type: 'delivery_armor_phone_note',
      reference_id: note.id,
      created_at: claimedIso,
    }))

    let bellInserted = 0
    const { error: bellErr } = await supabaseAdmin.from('notifications').insert(bellRows)
    if (!bellErr) {
      bellInserted = bellRows.length
    } else {
      console.warn('[phone-callback-notifications] Phone note bell warning:', bellErr.message)
    }

    const pushRes = await sendWebPushToUsers({
      userIds: recipients.map((u) => Number(u.id)),
      payload: {
        title: truncateClean(`Tacos Gavilan ${storeLabel} · ${prefix}`, 115),
        body: truncateClean(`${customerLabel}${orderSuffix}: ${summaryClean}`, 200),
        url: relativeLink,
        tag: `teg-phone-note-${note.id}`,
      },
    })

    return {
      ok: true,
      bellInserted,
      pushSent: pushRes.sent,
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[phone-callback-notifications] Unexpected phone note notify error:', msg)
    return { ok: false, bellInserted: 0, pushSent: 0, skipped: `exception:${msg.slice(0, 120)}` }
  }
}

/**
 * Red de seguridad Tier 1 (invocada desde `/api/cron/process-mobile-outbox`):
 * Si una llamada real dejó un `phone_callback_requests` o `delivery_armor_phone_notes` pendiente con
 * `notified_at IS NULL` (por ejemplo, si un deploy o micro-corte interrumpió el webhook), lo despacha
 * de forma secuencial e idempotente para garantizar 0% pérdida de Web Push a gerentes.
 */
export async function dispatchUnnotifiedPhoneAlertsSafetyNet(): Promise<{
  callbacksDispatched: number
  notesDispatched: number
  pushSent: number
}> {
  if (!isWithinPhoneEscalationWindowLA()) {
    return { callbacksDispatched: 0, notesDispatched: 0, pushSent: 0 }
  }

  const cbCutoffIso = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString()
  const noteCutoffIso = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString()

  const [cbRes, noteRes] = await Promise.all([
    supabaseAdmin
      .from('phone_callback_requests')
      .select('id')
      .eq('status', 'pending')
      .is('notified_at', null)
      .or('source.is.null,source.neq.simulator')
      .gte('created_at', cbCutoffIso)
      .order('created_at', { ascending: true })
      .limit(15),
    supabaseAdmin
      .from('delivery_armor_phone_notes')
      .select('id')
      .eq('status', 'pending')
      .is('notified_at', null)
      .is('callback_id', null)
      .or('source.is.null,source.neq.simulator')
      .gte('created_at', noteCutoffIso)
      .order('created_at', { ascending: true })
      .limit(15),
  ])

  let callbacksDispatched = 0
  let notesDispatched = 0
  let pushSent = 0

  for (const row of (cbRes.data || []) as Array<{ id: string }>) {
    const r = await notifyPhoneCallbackCreated({ callbackId: String(row.id), source: 'twilio' })
    if (r.ok && !r.skipped) {
      callbacksDispatched += 1
      pushSent += r.pushSent
    }
  }

  for (const row of (noteRes.data || []) as Array<{ id: string }>) {
    const r = await notifyDeliveryArmorPhoneNoteCreated({ noteId: String(row.id), source: 'twilio' })
    if (r.ok && !r.skipped) {
      notesDispatched += 1
      pushSent += r.pushSent
    }
  }

  return { callbacksDispatched, notesDispatched, pushSent }
}
