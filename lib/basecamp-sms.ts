/**
 * @module lib/basecamp-sms
 * @description Motor centralizado de alertas SMS (Twilio Toll-Free dedicado) y puente hacia la Campana Global
 *              con sonido de SM TEG (`public.notifications`) para comentarios, asignaciones, menciones (`@Nombre`)
 *              y publicaciones del Message Board de Basecamp en Tacos Gavilan.
 *
 * @businessRules
 * - Marca oficial exclusiva: **Tacos Gavilan** (jamás "Tacos El Gavilan").
 * - Solo notifica a los **usuarios involucrados** resueltos por Basecamp (asignados, creador, participantes del hilo,
 *   `@mencionados` o seleccionados en Message Board), excluyendo al actor para evitar auto-spam.
 * - **Puente Campana Global (`public.notifications`)**: opera 100% gratis e inmediato ($0) para que cualquier usuario
 *   conectado en SM TEG escuche la campana (`NotificationBell.tsx`) y abra el caso directo en `/basecamp`.
 * - **Envío SMS vía Twilio Toll-Free**:
 *   * Respeta `bc_system_config.sms_enabled` y preferencias individuales (`basecamp_sms_preferences`: `sms_enabled`,
 *     `sms_opted_out` por `STOP`).
 *   * Aplica enfriamiento anti-spam (`sms_cooldown_minutes`, por defecto 3 min) por `(recipient_user_id, recording_id)`
 *     para evitar múltiples SMS si alguien escribe varios comentarios seguidos en el mismo caso.
 *   * Formatea mensajes breves, claros y con `Reply STOP to opt out` cumpliendo normas CTIA/Twilio Toll-Free.
 *   * Ejecuta envíos a Twilio con concurrencia acotada (secuencial) y `AbortSignal.timeout(12_000)` sin `Promise.all` masivo.
 *
 * @dataFlow
 * - `lib/basecamp-todo-email.ts` (`createBasecampInAppNotifications`) -> `dispatchBasecampGlobalBellAndSms()`
 *   -> Supabase (`bc_projects`, `users`, `basecamp_sms_preferences`, `notifications`, `basecamp_sms_logs`, `bc_system_config`)
 *   -> Twilio REST API (`POST /2010-04-01/Accounts/{SID}/Messages.json`).
 *
 * @notes
 * - Operación no bloqueante (best-effort): ningún fallo de red/Twilio interrumpe jamás el guardado en Basecamp.
 * - Protección de servidor (`server-db-protection.md`): proyección explícita de columnas escalares, límites estrictos,
 *   zero `SELECT *`, y reutilización de `supabaseAdmin`.
 */

import { supabaseAdmin } from '@/lib/supabase'
import {
  canonicalizeBasecampEmail,
  isMaskedOrEmptyEmail,
  normalizePersonName,
} from '@/lib/basecamp-person-resolver'
import { sendWebPushToUsers } from '@/lib/web-push'

export type BasecampSmsEventType = 'mention' | 'assigned' | 'comment' | 'completed' | 'message'

export interface BasecampSmsConfigRow {
  id: number
  sms_enabled: boolean
  sms_from_number: string | null
  sms_phone_sid: string | null
  sms_tollfree_verification_sid: string | null
  sms_tollfree_status: string
  sms_cooldown_minutes: number
  sms_notify_on_todo_comment: boolean
  sms_notify_on_todo_assigned: boolean
  sms_notify_on_message_published: boolean
  sms_notify_on_message_comment: boolean
  sms_notify_on_mentions: boolean
  sms_notify_on_completed: boolean
}

export interface BasecampSmsPersonRef {
  id: string
  name?: string | null
  email?: string | null
  is_active?: boolean | null
}

export interface DispatchBasecampBellAndSmsParams {
  projectUuid: string
  recordingType: 'todo' | 'message' | 'document'
  recordingUuid: string
  actorName: string
  title: string
  snippet: string
  recipientEntries: Array<[string, BasecampSmsEventType]>
  allPeople: BasecampSmsPersonRef[]
}

export interface DispatchBasecampBellAndSmsResult {
  bellInserted: number
  pushSent: number
  smsSent: number
  smsSkipped: number
  smsFailed: number
}

interface ActiveUserLite {
  id: number
  full_name: string | null
  email: string | null
  phone: string | null
  role: string | null
  is_active: boolean | null
}

interface SmsPrefRow {
  user_id: number
  sms_enabled: boolean
  sms_opted_out: boolean
}

const CONFIG_CACHE_TTL_MS = 20_000
let cachedSmsConfig: { at: number; data: BasecampSmsConfigRow } | null = null

export function invalidateBasecampSmsConfigCache(): void {
  cachedSmsConfig = null
}

export function normalizeUsSmsPhoneE164(raw: string | null | undefined): string | null {
  const digits = String(raw || '').replace(/\D/g, '')
  let ten = ''
  if (digits.length === 10) {
    ten = digits
  } else if (digits.length === 11 && digits.startsWith('1')) {
    ten = digits.slice(1)
  } else {
    return null
  }
  // Reject invalid NANP area code / exchange (must be 2-9) or obviously fake repeated numbers
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(ten)) return null
  if (/^(\d)\1{9}$/.test(ten)) return null
  if (ten.slice(3, 6) === '555' && Number(ten.slice(6)) >= 100 && Number(ten.slice(6)) <= 199) {
    return null
  }
  return `+1${ten}`
}

export function formatUsPhoneDisplay(e164OrRaw: string | null | undefined): string {
  const e164 = normalizeUsSmsPhoneE164(e164OrRaw)
  if (!e164) return String(e164OrRaw || '').trim()
  const ten = e164.slice(2)
  return `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`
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

export async function loadBasecampSmsConfig(forceFresh = false): Promise<BasecampSmsConfigRow> {
  const now = Date.now()
  if (!forceFresh && cachedSmsConfig && now - cachedSmsConfig.at < CONFIG_CACHE_TTL_MS) {
    return cachedSmsConfig.data
  }
  const { data } = await supabaseAdmin
    .from('bc_system_config')
    .select(
      'id, sms_enabled, sms_from_number, sms_phone_sid, sms_tollfree_verification_sid, sms_tollfree_status, sms_cooldown_minutes, sms_notify_on_todo_comment, sms_notify_on_todo_assigned, sms_notify_on_message_published, sms_notify_on_message_comment, sms_notify_on_mentions, sms_notify_on_completed'
    )
    .eq('id', 1)
    .maybeSingle()

  const fallbackFrom = String(process.env.TWILIO_BASECAMP_SMS_FROM || '').trim() || '+18887753129'
  const row: BasecampSmsConfigRow = {
    id: 1,
    sms_enabled: Boolean(data?.sms_enabled),
    sms_from_number: (data?.sms_from_number || fallbackFrom).trim() || null,
    sms_phone_sid: data?.sms_phone_sid ? String(data.sms_phone_sid).trim() : null,
    sms_tollfree_verification_sid: data?.sms_tollfree_verification_sid
      ? String(data.sms_tollfree_verification_sid).trim()
      : null,
    sms_tollfree_status: String(data?.sms_tollfree_status || 'NOT_SUBMITTED').trim(),
    sms_cooldown_minutes:
      typeof data?.sms_cooldown_minutes === 'number' && Number.isFinite(data.sms_cooldown_minutes)
        ? Math.max(0, Math.min(60, Math.round(data.sms_cooldown_minutes)))
        : 3,
    sms_notify_on_todo_comment: data?.sms_notify_on_todo_comment !== false,
    sms_notify_on_todo_assigned: data?.sms_notify_on_todo_assigned !== false,
    sms_notify_on_message_published: data?.sms_notify_on_message_published !== false,
    sms_notify_on_message_comment: data?.sms_notify_on_message_comment !== false,
    sms_notify_on_mentions: data?.sms_notify_on_mentions !== false,
    sms_notify_on_completed: Boolean(data?.sms_notify_on_completed),
  }

  cachedSmsConfig = { at: now, data: row }
  return row
}

function shouldSendSmsForEvent(
  cfg: BasecampSmsConfigRow,
  recordingType: 'todo' | 'message' | 'document',
  notifType: BasecampSmsEventType
): boolean {
  if (notifType === 'mention') return cfg.sms_notify_on_mentions
  if (notifType === 'completed') return cfg.sms_notify_on_completed
  if (notifType === 'assigned') return cfg.sms_notify_on_todo_assigned
  if (notifType === 'message') return cfg.sms_notify_on_message_published
  if (notifType === 'comment') {
    return recordingType === 'message'
      ? cfg.sms_notify_on_message_comment
      : cfg.sms_notify_on_todo_comment
  }
  return false
}

function stripUrlsAndExcessSpaces(raw: string): string {
  return String(raw || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function truncateText(raw: string, maxLen: number): string {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, Math.max(8, maxLen - 1)).trim()}…`
}

export function buildBasecampDeepLink(params: {
  projectBcId?: number | string | null
  projectUuid: string
  recordingType: 'todo' | 'message' | 'document'
  recordingUuid: string
  absolute?: boolean
}): string {
  const projParam = params.projectBcId ? String(params.projectBcId) : params.projectUuid
  let rel = `/basecamp?project=${encodeURIComponent(projParam)}`
  if (params.recordingType === 'todo') {
    rel += `&tool=todos&todoId=${encodeURIComponent(params.recordingUuid)}`
  } else if (params.recordingType === 'message') {
    rel += `&tool=messages&messageId=${encodeURIComponent(params.recordingUuid)}`
  } else {
    rel += `&tool=docs&docId=${encodeURIComponent(params.recordingUuid)}`
  }
  return params.absolute ? `${getPublicAppBaseUrl()}${rel}` : rel
}

export function buildBasecampSmsBody(params: {
  actorName: string
  notifType: BasecampSmsEventType
  recordingType: 'todo' | 'message' | 'document'
  title: string
  snippet: string
  directUrl: string
}): string {
  const actor = truncateText(params.actorName || 'Equipo', 28)
  const itemTitle = truncateText(params.title || 'Basecamp', 48)
  const cleanSnippet = truncateText(stripUrlsAndExcessSpaces(params.snippet || ''), 85)

  let actionLabel = 'comento en'
  if (params.notifType === 'mention') actionLabel = 'te menciono en'
  else if (params.notifType === 'assigned') actionLabel = 'te asigno'
  else if (params.notifType === 'message') actionLabel = 'publico en Board:'
  else if (params.notifType === 'completed') actionLabel = 'completo'

  const snippetPart =
    cleanSnippet && cleanSnippet.toLowerCase() !== itemTitle.toLowerCase()
      ? ` "${cleanSnippet}"`
      : ''

  return `Tacos Gavilan (Basecamp): ${actor} ${actionLabel} "${itemTitle}".${snippetPart} Responde: ${params.directUrl} (STOP para salir)`
}

export async function sendTwilioSmsRaw(params: {
  toE164: string
  fromE164: string
  body: string
  statusCallbackUrl?: string
}): Promise<{
  ok: boolean
  sid: string | null
  status: string
  errorCode: string | null
  errorMessage: string | null
}> {
  const accountSid = String(process.env.TWILIO_ACCOUNT_SID || '').trim()
  const authToken = String(process.env.TWILIO_AUTH_TOKEN || '').trim()
  if (!accountSid || !authToken) {
    return {
      ok: false,
      sid: null,
      status: 'failed',
      errorCode: 'MISSING_TWILIO_CREDS',
      errorMessage: 'TWILIO_ACCOUNT_SID o TWILIO_AUTH_TOKEN no configurados.',
    }
  }

  const form = new URLSearchParams({
    To: params.toE164,
    From: params.fromE164,
    Body: params.body,
  })
  if (params.statusCallbackUrl) {
    form.set('StatusCallback', params.statusCallbackUrl)
  }

  const authHeader = 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64')
  try {
    const res = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
      {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(12_000),
      }
    )
    const json = await res.json().catch(() => null)
    if (!res.ok) {
      return {
        ok: false,
        sid: json?.sid || null,
        status: 'failed',
        errorCode: json?.code ? String(json.code) : String(res.status),
        errorMessage: String(json?.message || `Twilio HTTP ${res.status}`).slice(0, 280),
      }
    }
    return {
      ok: true,
      sid: json?.sid ? String(json.sid) : null,
      status: String(json?.status || 'queued'),
      errorCode: json?.error_code ? String(json.error_code) : null,
      errorMessage: json?.error_message ? String(json.error_message) : null,
    }
  } catch (err: any) {
    return {
      ok: false,
      sid: null,
      status: 'failed',
      errorCode: 'NETWORK_TIMEOUT',
      errorMessage: String(err?.message || err).slice(0, 280),
    }
  }
}

function matchPersonToActiveUser(
  person: BasecampSmsPersonRef,
  usersByEmail: Map<string, ActiveUserLite>,
  usersByNormName: Map<string, ActiveUserLite>
): ActiveUserLite | null {
  const rawEmail = !isMaskedOrEmptyEmail(person.email)
    ? canonicalizeBasecampEmail(person.email)
    : ''
  if (rawEmail && usersByEmail.has(rawEmail)) {
    return usersByEmail.get(rawEmail) || null
  }
  const nk = normalizePersonName(person.name)
  if (nk && usersByNormName.has(nk)) {
    return usersByNormName.get(nk) || null
  }
  return null
}

/**
 * 1) Espeja notificaciones de Basecamp a la Campana Global (`public.notifications`) para que suene
 *    inmediatamente en SM TEG (PC y móvil) a $0.
 * 2) Envía SMS vía Twilio Toll-Free a los usuarios involucrados con teléfono válido, consentimiento
 *    activo y respetando enfriamiento anti-spam.
 */
export async function dispatchBasecampGlobalBellAndSms(
  params: DispatchBasecampBellAndSmsParams
): Promise<DispatchBasecampBellAndSmsResult> {
  const result: DispatchBasecampBellAndSmsResult = {
    bellInserted: 0,
    pushSent: 0,
    smsSent: 0,
    smsSkipped: 0,
    smsFailed: 0,
  }

  if (!params.recipientEntries.length || !params.recordingUuid) {
    return result
  }

  try {
    const personById = new Map<string, BasecampSmsPersonRef>()
    for (const p of params.allPeople) {
      if (p?.id) personById.set(p.id, p)
    }

    const [projRes, usersRes, smsConfig] = await Promise.all([
      supabaseAdmin
        .from('bc_projects')
        .select('id, bc_id, name')
        .eq('id', params.projectUuid)
        .maybeSingle(),
      supabaseAdmin
        .from('users')
        .select('id, full_name, email, phone, role, is_active')
        .eq('is_active', true)
        .limit(200),
      loadBasecampSmsConfig(),
    ])

    const activeUsers: ActiveUserLite[] = (usersRes.data || []) as ActiveUserLite[]
    const usersByEmail = new Map<string, ActiveUserLite>()
    const usersByNormName = new Map<string, ActiveUserLite>()

    for (const u of activeUsers) {
      const em = canonicalizeBasecampEmail(u.email)
      if (em) {
        usersByEmail.set(em, u)
        if (em === 'roque@tacosgavilan.com') usersByEmail.set('carlos@tacosgavilan.com', u)
        if (em === 'carlos@tacosgavilan.com') usersByEmail.set('roque@tacosgavilan.com', u)
        if (em === 'alex@tacosgavilan.com') usersByEmail.set('alejandro@tacosgavilan.com', u)
        if (em === 'alejandro@tacosgavilan.com') usersByEmail.set('alex@tacosgavilan.com', u)
        if (em === 'yasmin@tacosgavilan.com') usersByEmail.set('ap@tacosgavilan.com', u)
      }
      const nk = normalizePersonName(u.full_name)
      if (nk) usersByNormName.set(nk, u)
      if (nk === 'roque') {
        usersByNormName.set('carlos roque velasquez', u)
        usersByNormName.set('carlos roque', u)
      }
      if (nk === 'alejandro velazquez') {
        usersByNormName.set('alex velasquez', u)
      }
    }

    // Deduplicate matched recipients by user.id keeping highest-priority event type
    const eventRank: Record<BasecampSmsEventType, number> = {
      completed: 1,
      message: 2,
      comment: 3,
      assigned: 4,
      mention: 5,
    }
    const matchedByUserId = new Map<number, { user: ActiveUserLite; eventType: BasecampSmsEventType }>()

    for (const [personId, evType] of params.recipientEntries) {
      const person = personById.get(personId)
      if (!person) continue
      const user = matchPersonToActiveUser(person, usersByEmail, usersByNormName)
      if (!user) continue
      const existing = matchedByUserId.get(user.id)
      if (!existing || eventRank[evType] > eventRank[existing.eventType]) {
        matchedByUserId.set(user.id, { user, eventType: evType })
      }
    }

    if (matchedByUserId.size === 0) {
      return result
    }

    const projectBcId = projRes.data?.bc_id ?? null
    const relativeLink = buildBasecampDeepLink({
      projectBcId,
      projectUuid: params.projectUuid,
      recordingType: params.recordingType,
      recordingUuid: params.recordingUuid,
      absolute: false,
    })
    const absoluteLink = buildBasecampDeepLink({
      projectBcId,
      projectUuid: params.projectUuid,
      recordingType: params.recordingType,
      recordingUuid: params.recordingUuid,
      absolute: true,
    })

    const nowIso = new Date().toISOString()

    // 1. GLOBAL BELL MIRROR (`public.notifications`) — $0, instant sound on SM TEG PC & Mobile
    const bellRows = Array.from(matchedByUserId.values()).map(({ user, eventType }) => {
      const bellType: 'alert' | 'info' | 'success' | 'warning' =
        eventType === 'mention' || eventType === 'comment'
          ? 'alert'
          : eventType === 'completed'
            ? 'success'
            : eventType === 'assigned'
              ? 'warning'
              : 'info'

      let prefix = '💬'
      if (eventType === 'mention') prefix = '🔔 @Mención'
      else if (eventType === 'assigned') prefix = '📋 Asignado'
      else if (eventType === 'message') prefix = '📢 Board'
      else if (eventType === 'completed') prefix = '✅ Completado'

      const bellTitle = truncateText(
        `${prefix} · ${params.actorName}: ${params.title}`,
        180
      )
      const bellMessage = truncateText(
        params.snippet || `${params.actorName} actualizó "${params.title}" en Basecamp.`,
        260
      )

      return {
        user_id: String(user.id),
        type: bellType,
        title: bellTitle,
        message: bellMessage,
        link: relativeLink,
        is_read: false,
        read: false,
        reference_type: `basecamp_${params.recordingType}`,
        reference_id: params.recordingUuid,
        created_at: nowIso,
      }
    })

    if (bellRows.length > 0) {
      const { error: bellErr } = await supabaseAdmin.from('notifications').insert(bellRows)
      if (!bellErr) {
        result.bellInserted = bellRows.length
      } else {
        console.warn('⚠️ [Basecamp Global Bell] Non-fatal insert warning:', bellErr.message)
      }
    }

    // 1.5. MOBILE & DESKTOP WEB PUSH ($0, instant lock-screen notification for involved users)
    // Group recipients by eventType so @mentions always get `🔔 @Mención` even when mixed with regular commenters,
    // and use a unique tag suffix so iOS Safari PWA / Android Chrome never silently suppress back-to-back replies.
    const pushUserIdsByEvent = new Map<BasecampSmsEventType, number[]>()
    for (const { user, eventType } of matchedByUserId.values()) {
      if (!shouldSendSmsForEvent(smsConfig, params.recordingType, eventType)) continue
      const list = pushUserIdsByEvent.get(eventType) || []
      list.push(user.id)
      pushUserIdsByEvent.set(eventType, list)
    }

    if (pushUserIdsByEvent.size > 0) {
      const pushTagNonce = Date.now().toString(36)
      for (const [evType, targetIds] of pushUserIdsByEvent.entries()) {
        if (targetIds.length === 0) continue
        const pushPrefix =
          evType === 'mention'
            ? '🔔 @Mención'
            : evType === 'assigned'
              ? '📋 Asignado'
              : evType === 'message'
                ? '📢 Board'
                : evType === 'completed'
                  ? '✅ Completado'
                  : '💬 Basecamp'
        const pushRes = await sendWebPushToUsers({
          userIds: targetIds,
          payload: {
            title: truncateText(`${pushPrefix} · ${params.actorName}: ${params.title}`, 110),
            body: truncateText(
              params.snippet || `${params.actorName} pidió tu atención en "${params.title}". Toca para responder.`,
              200
            ),
            url: relativeLink,
            tag: `teg-bc-${params.recordingUuid}-${pushTagNonce}`,
          },
        })
        result.pushSent += pushRes.sent
      }
    }

    // 2. TWILIO TOLL-FREE SMS DISPATCH (only when enabled + sender configured)
    const fromE164 = normalizeUsSmsPhoneE164(smsConfig.sms_from_number)
    if (!smsConfig.sms_enabled || !fromE164) {
      return result
    }

    const userIds = Array.from(matchedByUserId.keys())
    const cooldownCutoffIso =
      smsConfig.sms_cooldown_minutes > 0
        ? new Date(Date.now() - smsConfig.sms_cooldown_minutes * 60 * 1000).toISOString()
        : null

    const [prefsRes, recentCooldownRes] = await Promise.all([
      supabaseAdmin
        .from('basecamp_sms_preferences')
        .select('user_id, sms_enabled, sms_opted_out')
        .in('user_id', userIds.slice(0, 150)),
      cooldownCutoffIso
        ? supabaseAdmin
            .from('basecamp_sms_logs')
            .select('recipient_user_id')
            .eq('recording_id', params.recordingUuid)
            .in('recipient_user_id', userIds.slice(0, 150))
            .in('status', ['queued', 'sent', 'delivered'])
            .gte('created_at', cooldownCutoffIso)
            .limit(150)
        : Promise.resolve({ data: [] as Array<{ recipient_user_id: number }> }),
    ])

    const prefByUserId = new Map<number, SmsPrefRow>()
    for (const pr of (prefsRes.data || []) as SmsPrefRow[]) {
      prefByUserId.set(Number(pr.user_id), pr)
    }
    const recentlyNotifiedUserIds = new Set<number>(
      (recentCooldownRes.data || []).map((r: any) => Number(r.recipient_user_id))
    )

    const statusCallbackUrl = `${getPublicAppBaseUrl()}/api/sms/status`
    const sentPhonesSet = new Set<string>()

    // Sequential dispatch (respects server-db-protection.md concurrency cap, prevents burst throttling)
    for (const { user, eventType } of matchedByUserId.values()) {
      if (!shouldSendSmsForEvent(smsConfig, params.recordingType, eventType)) {
        result.smsSkipped++
        continue
      }

      const toE164 = normalizeUsSmsPhoneE164(user.phone)
      if (!toE164 || sentPhonesSet.has(toE164)) {
        result.smsSkipped++
        continue
      }

      const pref = prefByUserId.get(user.id)
      if (pref?.sms_opted_out || pref?.sms_enabled === false) {
        result.smsSkipped++
        continue
      }

      if (recentlyNotifiedUserIds.has(user.id)) {
        result.smsSkipped++
        continue
      }

      const smsBody = buildBasecampSmsBody({
        actorName: params.actorName,
        notifType: eventType,
        recordingType: params.recordingType,
        title: params.title,
        snippet: params.snippet,
        directUrl: absoluteLink,
      })

      sentPhonesSet.add(toE164)
      const sendRes = await sendTwilioSmsRaw({
        toE164,
        fromE164,
        body: smsBody,
        statusCallbackUrl,
      })

      if (sendRes.ok) {
        result.smsSent++
      } else {
        result.smsFailed++
      }

      await supabaseAdmin
        .from('basecamp_sms_logs')
        .insert({
          twilio_message_sid: sendRes.sid,
          event_type: eventType,
          recording_type: params.recordingType,
          recording_id: params.recordingUuid,
          project_id: params.projectUuid,
          actor_name: params.actorName,
          recipient_user_id: user.id,
          recipient_name: user.full_name || user.email || null,
          recipient_phone: toE164,
          body_preview: smsBody.slice(0, 320),
          status: sendRes.ok ? sendRes.status : 'failed',
          error_code: sendRes.errorCode,
          error_message: sendRes.errorMessage,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .then(({ error }) => {
          if (error) console.warn('⚠️ [Basecamp SMS Log] Insert warning:', error.message)
        })
    }

    return result
  } catch (err: any) {
    console.warn('⚠️ [Basecamp Bell & SMS] Unexpected non-fatal error:', err?.message || err)
    return result
  }
}

/**
 * Consulta en vivo el estatus de la Verificación Toll-Free en Twilio y sincroniza `bc_system_config`.
 * Si Twilio ya cambió a `TWILIO_APPROVED`, activa `sms_enabled = true` automáticamente.
 */
export async function syncTwilioTollFreeVerificationStatus(): Promise<{
  ok: boolean
  verificationSid: string | null
  status: string
  rejectionReason: string | null
  autoEnabledSms: boolean
  error?: string
}> {
  const accountSid = String(process.env.TWILIO_ACCOUNT_SID || '').trim()
  const authToken = String(process.env.TWILIO_AUTH_TOKEN || '').trim()
  if (!accountSid || !authToken) {
    return {
      ok: false,
      verificationSid: null,
      status: 'UNKNOWN',
      rejectionReason: null,
      autoEnabledSms: false,
      error: 'Faltan credenciales TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN',
    }
  }

  const cfg = await loadBasecampSmsConfig(true)
  const authHeader = 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64')

  try {
    let verObj: any = null
    if (cfg.sms_tollfree_verification_sid) {
      const r = await fetch(
        `https://messaging.twilio.com/v1/Tollfree/Verifications/${encodeURIComponent(cfg.sms_tollfree_verification_sid)}`,
        { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(12_000) }
      )
      if (r.ok) verObj = await r.json().catch(() => null)
    }
    if (!verObj && cfg.sms_phone_sid) {
      const r = await fetch(
        `https://messaging.twilio.com/v1/Tollfree/Verifications?TollfreePhoneNumberSid=${encodeURIComponent(cfg.sms_phone_sid)}&PageSize=5`,
        { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(12_000) }
      )
      if (r.ok) {
        const j = await r.json().catch(() => null)
        verObj = (j?.verifications || [])[0] || null
      }
    }

    if (!verObj) {
      return {
        ok: true,
        verificationSid: cfg.sms_tollfree_verification_sid,
        status: cfg.sms_tollfree_status || 'NOT_SUBMITTED',
        rejectionReason: null,
        autoEnabledSms: false,
      }
    }

    const nextStatus = String(verObj.status || 'PENDING_REVIEW').toUpperCase()
    const nextSid = String(verObj.sid || cfg.sms_tollfree_verification_sid || '').trim() || null
    const rejectionReason = verObj.rejection_reason ? String(verObj.rejection_reason) : null
    const shouldAutoEnable = nextStatus === 'TWILIO_APPROVED' && !cfg.sms_enabled

    await supabaseAdmin
      .from('bc_system_config')
      .update({
        sms_tollfree_verification_sid: nextSid,
        sms_tollfree_status: nextStatus,
        ...(shouldAutoEnable ? { sms_enabled: true } : {}),
        updated_at: new Date().toISOString(),
      })
      .eq('id', 1)

    invalidateBasecampSmsConfigCache()

    if (shouldAutoEnable) {
      // Aviso inmediato a Carlos/Admin en cuanto Twilio apruebe el Toll-Free
      const fromE164 = normalizeUsSmsPhoneE164(cfg.sms_from_number)
      if (fromE164) {
        await sendTwilioSmsRaw({
          toE164: '+14243195019',
          fromE164,
          body: 'Tacos Gavilan (Basecamp): Twilio ya aprobo tu numero Toll-Free (888) 775-3129 y los SMS automaticos de Basecamp quedaron ACTIVOS. (STOP para salir)',
        }).catch(() => null)
      }
      await sendWebPushToUsers({
        userIds: [47, 69],
        payload: {
          title: 'Tacos Gavilan — SMS Toll-Free Aprobado ✅',
          body: 'Twilio aprobó (888) 775-3129 y las alertas SMS de Basecamp se activaron automáticamente.',
          url: '/basecamp',
          tag: 'teg-twilio-tf-approved',
        },
      }).catch(() => null)
    }

    return {
      ok: true,
      verificationSid: nextSid,
      status: nextStatus,
      rejectionReason,
      autoEnabledSms: shouldAutoEnable,
    }
  } catch (err: any) {
    return {
      ok: false,
      verificationSid: cfg.sms_tollfree_verification_sid,
      status: cfg.sms_tollfree_status,
      rejectionReason: null,
      autoEnabledSms: false,
      error: String(err?.message || err),
    }
  }
}

/**
 * Guardia ultra-ligera para ejecutar dentro del cron `/api/basecamp/sync`:
 * solo consulta Twilio mientras el estatus sea PENDING_REVIEW o IN_REVIEW.
 */
export async function checkAndAutoEnableTollFreeSmsIfPending(): Promise<void> {
  try {
    const cfg = await loadBasecampSmsConfig(true)
    const st = String(cfg.sms_tollfree_status || '').toUpperCase()
    if (st === 'PENDING_REVIEW' || st === 'IN_REVIEW') {
      await syncTwilioTollFreeVerificationStatus()
    }
  } catch {
    // Non-fatal
  }
}
