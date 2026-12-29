/**
 * @module api/drive-thru/kore/audio-vault
 * @description Bóveda privada de grabaciones reales de Drive-Thru (`order-ready-tts/dt-training/...wav`)
 * y transcripciones emparejadas (Audio Real vs. Kore IA en vivo), restringida EXCLUSIVAMENTE a usuarios
 * con rol `admin` dentro del mismo módulo `/drive-thru`.
 *
 * @businessRules
 * - **Acceso estrictamente exclusivo a administradores (`role === 'admin'`)**: exige sesión JWT válida vía
 *   `authorizePhoneModuleRequest` y verifica `role === 'admin'`; cualquier otro usuario (managers, asistentes,
 *   supervisores, empleados) recibe `403 Forbidden`.
 * - **Día laboral oficial Tacos Gavilan (`America/Los_Angeles`)**: de `06:00:00 AM` del día `date` hasta
 *   `05:59:59 AM` del día siguiente (maneja PST/PDT automáticamente).
 * - **Protección `ci_small` (2 GB RAM)**:
 *   - Listado proyecta únicamente columnas escalares explícitas (cero `SELECT *`, cero `transcript` en el listado)
 *     con tope `<= 80` filas + a lo sumo 1 listado ligero de Supabase Storage (`.list()` del folder del día) para
 *     incluir también WAVs crudos no transcritos; jamás genera signed URLs en lote.
 *   - `mode=play` firma 1 sola URL bajo demanda (`3600 s`) tras validar `audioPath` con regex estricto anti-traversal,
 *     y devuelve la transcripción del audio real + la transcripción emparejada de Kore IA (si existe).
 *
 * @dataFlow
 * - `GET ?date=YYYY-MM-DD&storeId=6&lane=1|2|all` -> `dt_kore_sim_sessions` (escalares) + `Storage.list(dt-training/<CODE>/<date>)`
 *   -> `{ ok: true, items: [...], date, storeId, storeCode, lane }`.
 * - `GET ?mode=play&audioPath=...&sessionId=...&pairedKoreId=...` -> 1 signed URL (1h) + transcripciones reales.
 *
 * @notes
 * - Creado el 2026-12-17 por solicitud directa de Carlos para auditar los audios reales de Torre 1 (`#6 LA Central`)
 *   y otras sucursales con Drive-Thru directamente desde `/drive-thru?tab=audios`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { authorizePhoneModuleRequest, type PhoneAuthorizedUser } from '@/lib/phone-agent-access'
import { supabaseAdmin } from '@/lib/supabase'
import { getAuthToken } from '@/lib/toast-api'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }
const TOAST_API_HOST = process.env.TOAST_API_HOST || 'https://ws-api.toasttab.com'
const TOAST_TICKET_CACHE_TTL_MS = 10 * 60 * 1000
const TOAST_TICKET_CACHE_MAX = 150
const STORE_GUID_CACHE_TTL_MS = 30 * 60 * 1000

const storeGuidCache = new Map<number, { guid: string; cachedAt: number }>()
const toastTicketCache = new Map<string, { ticket: ToastTicketDetail | null; cachedAt: number }>()

interface ToastTicketSelection {
  name: string
  quantity: number
  priceDollars: number
  preDiscountDollars: number
  voided: boolean
  modifiers: string[]
}

interface ToastTicketDetail {
  orderGuid: string
  orderNumber: string | null
  openedAt: string | null
  closedAt: string | null
  cashierName: string | null
  diningOptionGuid: string | null
  voided: boolean
  items: ToastTicketSelection[]
  grossSalesDollars: number
  discountsDollars: number
  netSalesDollars: number
  taxDollars: number
  totalDollars: number
  tipsDollars: number
}

function normalizeCustomerGender(raw: unknown): 'male' | 'female' | 'mixed' | 'unknown' | null {
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'male' || s === 'hombre' || s === 'm') return 'male'
  if (s === 'female' || s === 'mujer' || s === 'f') return 'female'
  if (s === 'mixed' || s === 'mixto' || s === 'both') return 'mixed'
  if (s === 'unknown') return 'unknown'
  return null
}

function normalizeCustomerLang(raw: unknown): 'es' | 'en' | 'mixed' | null {
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'es' || s === 'spanish' || s === 'español') return 'es'
  if (s === 'en' || s === 'english' || s === 'inglés') return 'en'
  if (s === 'mixed' || s === 'bilingual' || s === 'bilingue' || s === 'es/en') return 'mixed'
  return null
}

async function resolveStoreExternalGuid(storeId: number): Promise<string | null> {
  const cached = storeGuidCache.get(storeId)
  if (cached && Date.now() - cached.cachedAt < STORE_GUID_CACHE_TTL_MS) return cached.guid
  const { data } = await supabaseAdmin
    .from('stores')
    .select('external_id')
    .eq('id', storeId)
    .maybeSingle()
  const guid = typeof data?.external_id === 'string' && data.external_id.trim() ? data.external_id.trim() : null
  if (guid) storeGuidCache.set(storeId, { guid, cachedAt: Date.now() })
  return guid
}

function sanitizeOrderLines(raw: unknown): Array<{
  name: string
  quantity: number
  lineTotalCents: number
  modifiers: string[]
  notes: string | null
}> {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 60).map((l: any) => ({
    name: String(l?.name || '').slice(0, 140),
    quantity: Math.max(1, Number(l?.quantity || 1)),
    lineTotalCents: Number.isFinite(Number(l?.lineTotalCents))
      ? Math.round(Number(l.lineTotalCents))
      : Math.round(Number(l?.lineTotal || 0) * 100),
    modifiers: Array.isArray(l?.modifiers)
      ? l.modifiers
          .slice(0, 20)
          .map((m: any) => {
            if (typeof m === 'string') return m
            const q = Number(m?.quantity || 1)
            const n = String(m?.name || '').trim()
            return n ? (q > 1 ? `${q}x ${n}` : n) : ''
          })
          .filter(Boolean)
      : [],
    notes: typeof l?.notes === 'string' && l.notes.trim() ? l.notes.trim().slice(0, 200) : null,
  }))
}

async function fetchLiveToastTicket(orderGuid: string, storeGuid: string): Promise<ToastTicketDetail | null> {
  const cacheKey = `${storeGuid}:${orderGuid}`
  const cached = toastTicketCache.get(cacheKey)
  if (cached && Date.now() - cached.cachedAt < TOAST_TICKET_CACHE_TTL_MS) return cached.ticket

  try {
    const token = await getAuthToken()
    if (!token) return null
    const res = await fetch(`${TOAST_API_HOST}/orders/v2/orders/${encodeURIComponent(orderGuid)}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Toast-Restaurant-External-ID': storeGuid,
      },
      signal: AbortSignal.timeout(8_000),
    })
    if (!res.ok) return null
    const ord = (await res.json()) as any
    const checks: any[] = Array.isArray(ord?.checks) ? ord.checks : []
    const items: ToastTicketSelection[] = []
    let grossSum = 0
    let itemNetSum = 0
    let itemRefundSum = 0
    let checkLevelDiscounts = 0
    let taxSum = 0
    let tipsSum = 0
    let paymentRefundSum = 0

    for (const check of checks) {
      if (check?.voided) continue
      const selections: any[] = Array.isArray(check?.selections) ? check.selections : []
      for (const sel of selections) {
        const isVoid = Boolean(sel?.voided)
        const qty = Number(sel?.quantity || 1)
        const price = Number(sel?.price || 0)
        const preDisc = Number(sel?.preDiscountPrice ?? sel?.price ?? 0)
        const modNames: string[] = Array.isArray(sel?.modifiers)
          ? sel.modifiers
              .filter((m: any) => !m?.voided)
              .map((m: any) => {
                const mq = Number(m?.quantity || 1)
                const mn = String(m?.displayName || '').trim()
                return mn ? (mq > 1 ? `${mq}x ${mn}` : mn) : ''
              })
              .filter(Boolean)
          : []
        items.push({
          name: String(sel?.displayName || 'Item').slice(0, 140),
          quantity: qty,
          priceDollars: Number(price.toFixed(2)),
          preDiscountDollars: Number(preDisc.toFixed(2)),
          voided: isVoid,
          modifiers: modNames,
        })
        if (!isVoid) {
          grossSum += preDisc
          itemNetSum += price
          if (sel?.refundDetails && Number(sel.refundDetails.refundAmount || 0) > 0) {
            itemRefundSum += Number(sel.refundDetails.refundAmount)
          }
        }
      }
      if (Array.isArray(check?.appliedDiscounts)) {
        for (const d of check.appliedDiscounts) {
          checkLevelDiscounts += Number(d?.discountAmount ?? d?.amount ?? 0)
        }
      }
      taxSum += Number(check?.taxAmount || 0)
      if (Array.isArray(check?.payments)) {
        for (const p of check.payments) {
          tipsSum += Number(p?.tipAmount || 0)
          paymentRefundSum += Number(p?.refundAmount || 0)
        }
      }
    }

    let netSum = itemNetSum - checkLevelDiscounts - itemRefundSum
    if (paymentRefundSum > itemRefundSum + 0.01) {
      netSum -= paymentRefundSum - itemRefundSum
    }
    const discountsDollars = Math.max(0, grossSum - itemNetSum) + checkLevelDiscounts
    const totalDollars = Math.max(0, netSum) + taxSum

    // Resolver nombre real de la cajera desde toast_employees (1 lookup indexado)
    let cashierName: string | null = null
    const serverGuid = typeof ord?.server?.guid === 'string' ? ord.server.guid.trim() : ''
    if (serverGuid) {
      const { data: emp } = await supabaseAdmin
        .from('toast_employees')
        .select('chosen_name, first_name, last_name')
        .eq('toast_guid', serverGuid)
        .maybeSingle()
      if (emp) {
        cashierName =
          (typeof emp.chosen_name === 'string' && emp.chosen_name.trim()) ||
          [emp.first_name, emp.last_name].filter(Boolean).join(' ').trim() ||
          null
      }
    }

    const detail: ToastTicketDetail = {
      orderGuid,
      orderNumber: checks[0]?.displayNumber ? String(checks[0].displayNumber) : ord?.displayNumber ? String(ord.displayNumber) : null,
      openedAt: typeof ord?.openedDate === 'string' ? ord.openedDate : null,
      closedAt: typeof ord?.closedDate === 'string' ? ord.closedDate : null,
      cashierName,
      diningOptionGuid: typeof ord?.diningOption?.guid === 'string' ? ord.diningOption.guid : null,
      voided: Boolean(ord?.voided),
      items,
      grossSalesDollars: Number(grossSum.toFixed(2)),
      discountsDollars: Number(discountsDollars.toFixed(2)),
      netSalesDollars: Number(Math.max(0, netSum).toFixed(2)),
      taxDollars: Number(taxSum.toFixed(2)),
      totalDollars: Number(totalDollars.toFixed(2)),
      tipsDollars: Number(tipsSum.toFixed(2)),
    }

    if (toastTicketCache.size >= TOAST_TICKET_CACHE_MAX) {
      const oldestKey = toastTicketCache.keys().next().value
      if (oldestKey) toastTicketCache.delete(oldestKey)
    }
    toastTicketCache.set(cacheKey, { ticket: detail, cachedAt: Date.now() })
    return detail
  } catch {
    return null
  }
}
const STORAGE_BUCKET = 'order-ready-tts'
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SAFE_AUDIO_PATH_RE = /^dt-training\/[A-Z0-9_-]{2,24}\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_.-]{3,120}\.wav$/
const DT_STORE_CODES: Readonly<Record<number, string>> = {
  3: 'WCOVINA',
  6: 'LACENTRAL',
  10: 'LAPUENTE',
  12: 'NORWALK',
  14: 'LYNWOOD',
  15: 'SOUTHGATE',
}

export function isAdminAudioVaultUser(user: Pick<PhoneAuthorizedUser, 'id' | 'email' | 'role'> | null | undefined): boolean {
  if (!user) return false
  return String(user.role || '').trim().toLowerCase() === 'admin'
}

function getPacificBusinessDateIso(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  const hour = Number(map.hour || '0')
  const baseUtc = new Date(Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day)))
  if (hour < 6) {
    baseUtc.setUTCDate(baseUtc.getUTCDate() - 1)
  }
  return baseUtc.toISOString().slice(0, 10)
}

/** Convierte una fecha-hora local `America/Los_Angeles` a instante UTC exacto (maneja PST/PDT sin librerías externas). */
function pacificLocalToUtcIso(dateStr: string, hour: number, minute: number, second: number): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  let guess = Date.UTC(y, m - 1, d, hour + 8, minute, second)
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  for (let i = 0; i < 3; i++) {
    const pts = fmt.formatToParts(new Date(guess))
    const p: Record<string, number> = {}
    for (const part of pts) {
      if (part.type !== 'literal') p[part.type] = Number(part.value)
    }
    const shownUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
    const wantedUtc = Date.UTC(y, m - 1, d, hour, minute, second)
    const diff = wantedUtc - shownUtc
    if (diff === 0) break
    guess += diff
  }
  return new Date(guess).toISOString()
}

function addDaysIso(dateStr: string, delta: number): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + delta))
  return dt.toISOString().slice(0, 10)
}

function parseLaneFromPathOrValue(rawLane: unknown, audioPath: string): 1 | 2 | null {
  if (rawLane === 1 || rawLane === '1') return 1
  if (rawLane === 2 || rawLane === '2') return 2
  const m = /lane([12])_/i.exec(audioPath)
  if (m) return m[1] === '2' ? 2 : 1
  return null
}

function parseWavFilenameMeta(name: string): {
  lane: 1 | 2 | null
  dateStr: string | null
  timeStr: string | null
  durationSec: number | null
  recordedAtUtc: string | null
} {
  // Ej: lane1_20261217_181911_30s.wav
  const m = /^lane([12])_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})_(\d+)s\.wav$/i.exec(name)
  if (!m) {
    return { lane: null, dateStr: null, timeStr: null, durationSec: null, recordedAtUtc: null }
  }
  const lane: 1 | 2 = m[1] === '2' ? 2 : 1
  const dateStr = `${m[2]}-${m[3]}-${m[4]}`
  const timeStr = `${m[5]}:${m[6]}:${m[7]}`
  const durationSec = Number(m[8]) || null
  const recordedAtUtc = pacificLocalToUtcIso(dateStr, Number(m[5]), Number(m[6]), Number(m[7]))
  return { lane, dateStr, timeStr, durationSec, recordedAtUtc }
}

function formatPtClock(isoUtc: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }).format(new Date(isoUtc))
  } catch {
    return isoUtc
  }
}

function sanitizeTranscript(raw: unknown): Array<{
  role: string
  speaker?: string
  text: string
  at: string | null
  startSec: number | null
  endSec: number | null
}> {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 160).map((entry: any) => ({
    role: String(entry?.role || entry?.speaker || 'system'),
    ...(typeof entry?.speaker === 'string' ? { speaker: entry.speaker } : {}),
    text: String(entry?.text || '').slice(0, 900),
    at: typeof entry?.at === 'string' ? entry.at : typeof entry?.ts === 'string' ? entry.ts : null,
    startSec: Number.isFinite(Number(entry?.startSec)) ? Number(entry.startSec) : null,
    endSec: Number.isFinite(Number(entry?.endSec)) ? Number(entry.endSec) : null,
  }))
}

export async function GET(request: NextRequest) {
  const auth = await authorizePhoneModuleRequest(request, { permission: 'simulate' })
  if (!auth.authorized || !auth.user) {
    return auth.response || NextResponse.json({ error: 'No autenticado.' }, { status: 401, headers: NO_STORE_HEADERS })
  }
  if (!isAdminAudioVaultUser(auth.user)) {
    return NextResponse.json(
      { error: 'Acceso restringido: esta bóveda de audios es privada.' },
      { status: 403, headers: NO_STORE_HEADERS }
    )
  }

  const sp = request.nextUrl.searchParams
  const mode = (sp.get('mode') || 'list').trim().toLowerCase()

  // ─── MODO 0: DESCARGA DIRECTA DE 1 AUDIO WAV BAJO DEMANDA (Content-Disposition: attachment) ───
  if (mode === 'download') {
    const rawPath = (sp.get('audioPath') || '').trim()
    if (!rawPath || !SAFE_AUDIO_PATH_RE.test(rawPath)) {
      return NextResponse.json({ error: 'Ruta de audio inválida.' }, { status: 400, headers: NO_STORE_HEADERS })
    }
    const fileName = rawPath.split('/').pop() || 'drive_thru_audio.wav'
    const dlRes = await supabaseAdmin.storage
      .from(STORAGE_BUCKET)
      .createSignedUrl(rawPath, 3600, { download: fileName })

    if (dlRes.error || !dlRes.data?.signedUrl) {
      return NextResponse.json(
        { error: dlRes.error?.message || 'No se pudo generar el enlace de descarga.' },
        { status: 404, headers: NO_STORE_HEADERS }
      )
    }

    return NextResponse.json(
      {
        ok: true,
        audioPath: rawPath,
        fileName,
        downloadUrl: dlRes.data.signedUrl,
      },
      { headers: NO_STORE_HEADERS }
    )
  }

  // ─── MODO 1: REPRODUCIR 1 AUDIO BAJO DEMANDA (+ TRANSCRIPCIÓN REAL, KORE Y TICKET REAL TOAST POS) ───
  if (mode === 'play') {
    const rawPath = (sp.get('audioPath') || '').trim()
    const sessionId = (sp.get('sessionId') || '').trim()
    const pairedKoreId = (sp.get('pairedKoreId') || '').trim()
    const toastOrderGuid = (sp.get('toastOrderGuid') || '').trim()
    const rawStoreIdPlay = Number(sp.get('storeId') || '6')
    const storeIdPlay = Number.isInteger(rawStoreIdPlay) && DT_STORE_CODES[rawStoreIdPlay] ? rawStoreIdPlay : 6

    let resolvedAudioPath = rawPath
    let recordingDetail: {
      id: string
      startedAt: string | null
      createdAt: string
      durationSec: number | null
      outcome: string | null
      lang: string | null
      customerGender: 'male' | 'female' | 'mixed' | 'unknown' | null
      customerLang: 'es' | 'en' | 'mixed' | null
      summary: string | null
      lines: ReturnType<typeof sanitizeOrderLines>
      transcript: ReturnType<typeof sanitizeTranscript>
    } | null = null

    if (sessionId && UUID_RE.test(sessionId)) {
      const { data: recRow } = await supabaseAdmin
        .from('dt_kore_sim_sessions')
        .select('id, started_at, created_at, duration_sec, outcome, lang, transcript, order_json')
        .eq('id', sessionId)
        .maybeSingle()
      if (recRow) {
        const oj = (recRow.order_json && typeof recRow.order_json === 'object' ? recRow.order_json : {}) as Record<string, any>
        if (!resolvedAudioPath && typeof oj.audioStoragePath === 'string') {
          resolvedAudioPath = oj.audioStoragePath.trim()
        }
        recordingDetail = {
          id: recRow.id,
          startedAt: recRow.started_at || null,
          createdAt: recRow.created_at,
          durationSec: recRow.duration_sec,
          outcome: recRow.outcome,
          lang: recRow.lang || null,
          customerGender: normalizeCustomerGender(oj.customerGender),
          customerLang: normalizeCustomerLang(oj.customerLang || recRow.lang),
          summary: typeof oj.summary === 'string' ? oj.summary.slice(0, 400) : null,
          lines: sanitizeOrderLines(oj.lines),
          transcript: sanitizeTranscript(recRow.transcript),
        }
      }
    }

    if (!resolvedAudioPath || !SAFE_AUDIO_PATH_RE.test(resolvedAudioPath)) {
      return NextResponse.json({ error: 'Ruta de audio inválida.' }, { status: 400, headers: NO_STORE_HEADERS })
    }

    const fileName = resolvedAudioPath.split('/').pop() || 'drive_thru_audio.wav'
    const storeGuid = toastOrderGuid && UUID_RE.test(toastOrderGuid) ? await resolveStoreExternalGuid(storeIdPlay) : null

    const [signedRes, downloadRes, koreRes, toastTicket] = await Promise.all([
      supabaseAdmin.storage.from(STORAGE_BUCKET).createSignedUrl(resolvedAudioPath, 3600),
      supabaseAdmin.storage.from(STORAGE_BUCKET).createSignedUrl(resolvedAudioPath, 3600, { download: fileName }),
      pairedKoreId && UUID_RE.test(pairedKoreId)
        ? supabaseAdmin
            .from('dt_kore_sim_sessions')
            .select('id, started_at, created_at, duration_sec, lang, outcome, item_count, subtotal_cents, tax_cents, total_cents, transcript, order_json')
            .eq('id', pairedKoreId)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      toastOrderGuid && UUID_RE.test(toastOrderGuid) && storeGuid
        ? fetchLiveToastTicket(toastOrderGuid, storeGuid)
        : Promise.resolve(null),
    ])

    if (signedRes.error || !signedRes.data?.signedUrl) {
      return NextResponse.json(
        { error: signedRes.error?.message || 'No se pudo generar el enlace de audio.' },
        { status: 404, headers: NO_STORE_HEADERS }
      )
    }

    const koreRow = koreRes.data as any
    const koreOj = (koreRow?.order_json && typeof koreRow.order_json === 'object' ? koreRow.order_json : {}) as Record<string, any>
    return NextResponse.json(
      {
        ok: true,
        audioPath: resolvedAudioPath,
        signedUrl: signedRes.data.signedUrl,
        downloadUrl: downloadRes.data?.signedUrl || signedRes.data.signedUrl,
        recording: recordingDetail,
        pairedKore: koreRow
          ? {
              id: koreRow.id,
              startedAt: koreRow.started_at || null,
              createdAt: koreRow.created_at,
              durationSec: koreRow.duration_sec,
              lang: koreRow.lang || null,
              outcome: koreRow.outcome,
              itemCount: koreRow.item_count,
              subtotalCents: koreRow.subtotal_cents ?? null,
              taxCents: koreRow.tax_cents ?? null,
              discountCents: Number.isFinite(Number(koreOj.discountCents)) ? Number(koreOj.discountCents) : 0,
              totalCents: koreRow.total_cents,
              lines: sanitizeOrderLines(koreOj.lines),
              transcript: sanitizeTranscript(koreRow.transcript),
            }
          : null,
        toastTicket,
      },
      { headers: NO_STORE_HEADERS }
    )
  }

  // ─── MODO 2: LISTADO LIGERO DEL DÍA LABORAL (06:00 AM - 05:59:59 AM PT) ───
  const rawDate = (sp.get('date') || '').trim()
  const dateStr = DATE_RE.test(rawDate) ? rawDate : getPacificBusinessDateIso()
  const nextDateStr = addDaysIso(dateStr, 1)
  const rawStoreId = Number(sp.get('storeId') || '6')
  const storeId = Number.isInteger(rawStoreId) && DT_STORE_CODES[rawStoreId] ? rawStoreId : 6
  const storeCode = DT_STORE_CODES[storeId]
  const rawLane = (sp.get('lane') || '1').trim().toLowerCase()
  const laneFilter: '1' | '2' | 'all' = rawLane === '2' ? '2' : rawLane === 'all' ? 'all' : '1'

  const windowStartUtc = pacificLocalToUtcIso(dateStr, 6, 0, 0)
  const windowEndUtc = pacificLocalToUtcIso(nextDateStr, 5, 59, 59)

  // Consulta escalar ligera (cero transcript, cero SELECT *) + listado ligero por carril en Storage + dt_orders del día
  const storageSearchPrefix = laneFilter === '1' ? 'lane1_' : laneFilter === '2' ? 'lane2_' : undefined
  const storeGuidForList = await resolveStoreExternalGuid(storeId)
  const [sessionsRes, storageDayRes, storageNextEarlyRes, dtOrdersRes] = await Promise.all([
    supabaseAdmin
      .from('dt_kore_sim_sessions')
      .select(
        'id, store_id, created_at, started_at, duration_sec, lang, outcome, item_count, subtotal_cents, total_cents, audio_path:order_json->>audioStoragePath, order_lane:order_json->>lane, shadow_mode:order_json->>shadowMode, customer_gender:order_json->>customerGender, customer_lang:order_json->>customerLang'
      )
      .eq('store_id', storeId)
      .gte('created_at', windowStartUtc)
      .lte('created_at', windowEndUtc)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(500),
    supabaseAdmin.storage.from(STORAGE_BUCKET).list(`dt-training/${storeCode}/${dateStr}`, {
      limit: 400,
      sortBy: { column: 'created_at', order: 'desc' },
      ...(storageSearchPrefix ? { search: storageSearchPrefix } : {}),
    }),
    supabaseAdmin.storage.from(STORAGE_BUCKET).list(`dt-training/${storeCode}/${nextDateStr}`, {
      limit: 200,
      sortBy: { column: 'created_at', order: 'desc' },
      ...(storageSearchPrefix ? { search: storageSearchPrefix } : {}),
    }),
    storeGuidForList
      ? supabaseAdmin
          .from('dt_orders')
          .select('order_guid, order_number, opened_at, closed_at, net_sales')
          .eq('store_id', storeGuidForList)
          .eq('business_date', dateStr)
          .order('opened_at', { ascending: true })
          .limit(500)
      : Promise.resolve({ data: [], error: null }),
  ])

  if (sessionsRes.error) {
    return NextResponse.json({ error: sessionsRes.error.message }, { status: 500, headers: NO_STORE_HEADERS })
  }

  const allRows = (sessionsRes.data || []) as Array<{
    id: string
    store_id: number
    created_at: string
    started_at: string | null
    duration_sec: number | null
    lang: string | null
    outcome: string | null
    item_count: number | null
    subtotal_cents: number | null
    total_cents: number | null
    audio_path: string | null
    order_lane: string | null
    shadow_mode: string | null
    customer_gender: string | null
    customer_lang: string | null
  }>

  const dtOrdersList = ((dtOrdersRes.data || []) as Array<{
    order_guid: string
    order_number: string | null
    opened_at: string | null
    closed_at: string | null
    net_sales: number | string | null
  }>).map((o) => ({
    orderGuid: String(o.order_guid),
    orderNumber: o.order_number ? String(o.order_number) : null,
    openedAt: o.opened_at,
    closedAt: o.closed_at,
    openedMs: o.opened_at ? new Date(o.opened_at).getTime() : 0,
    netSales: Number(o.net_sales || 0),
  }))

  const shadowByPath = new Map<string, (typeof allRows)[number]>()
  const liveKoreSessions: Array<(typeof allRows)[number] & { tsMs: number; laneNum: 1 | 2 | null }> = []

  for (const r of allRows) {
    const cleanPath = typeof r.audio_path === 'string' ? r.audio_path.trim() : ''
    if (cleanPath && SAFE_AUDIO_PATH_RE.test(cleanPath)) {
      shadowByPath.set(cleanPath, r)
    } else if (r.shadow_mode !== 'true') {
      liveKoreSessions.push({
        ...r,
        tsMs: new Date(r.started_at || r.created_at).getTime(),
        laneNum: parseLaneFromPathOrValue(r.order_lane, ''),
      })
    }
  }

  // Unir grabaciones en BD + WAVs crudos del folder en Storage (dentro de la ventana 06:00 AM..05:59 AM PT)
  const itemsByPath = new Map<
    string,
    {
      audioPath: string
      fileName: string
      sessionId: string | null
      lane: 1 | 2 | null
      recordedAtUtc: string
      timeLabelPt: string
      durationSec: number | null
      shadowOutcome: string | null
      shadowItems: number | null
      shadowTotalCents: number | null
      shadowSubtotalCents: number | null
      pairedKoreId: string | null
      pairedKoreOutcome: string | null
      pairedKoreItems: number | null
      pairedKoreTotalCents: number | null
      pairedKoreSubtotalCents: number | null
      customerLang: 'es' | 'en' | 'mixed' | null
      customerGender: 'male' | 'female' | 'mixed' | 'unknown' | null
      toastMatch: {
        orderGuid: string
        orderNumber: string | null
        openedAt: string | null
        closedAt: string | null
        netSales: number
        matchConfidence: 'exact' | 'probable' | 'time_only'
      } | null
      source: 'db+storage' | 'storage_only' | 'db_only'
    }
  >()

  const startMs = new Date(windowStartUtc).getTime()
  const endMs = new Date(windowEndUtc).getTime()

  const ingestStorageFolder = (folderDate: string, files: Array<{ name: string; created_at?: string; metadata?: any }> | null) => {
    for (const f of files || []) {
      if (!f?.name || !f.name.toLowerCase().endsWith('.wav')) continue
      const fullPath = `dt-training/${storeCode}/${folderDate}/${f.name}`
      if (!SAFE_AUDIO_PATH_RE.test(fullPath)) continue
      const meta = parseWavFilenameMeta(f.name)
      const tsUtc = meta.recordedAtUtc || f.created_at || ''
      if (!tsUtc) continue
      const tsMs = new Date(tsUtc).getTime()
      if (!Number.isFinite(tsMs) || tsMs < startMs || tsMs > endMs) continue
      const dbRow = shadowByPath.get(fullPath) || null
      itemsByPath.set(fullPath, {
        audioPath: fullPath,
        fileName: f.name,
        sessionId: dbRow?.id || null,
        lane: meta.lane ?? parseLaneFromPathOrValue(dbRow?.order_lane, fullPath),
        recordedAtUtc: tsUtc,
        timeLabelPt: formatPtClock(tsUtc),
        durationSec: meta.durationSec ?? dbRow?.duration_sec ?? null,
        shadowOutcome: dbRow?.outcome || null,
        shadowItems: dbRow?.item_count ?? null,
        shadowTotalCents: dbRow?.total_cents ?? null,
        shadowSubtotalCents: dbRow?.subtotal_cents ?? null,
        pairedKoreId: null,
        pairedKoreOutcome: null,
        pairedKoreItems: null,
        pairedKoreTotalCents: null,
        pairedKoreSubtotalCents: null,
        customerLang: normalizeCustomerLang(dbRow?.customer_lang || dbRow?.lang),
        customerGender: normalizeCustomerGender(dbRow?.customer_gender),
        toastMatch: null,
        source: dbRow ? 'db+storage' : 'storage_only',
      })
    }
  }

  ingestStorageFolder(dateStr, (storageDayRes.data as any) || null)
  ingestStorageFolder(nextDateStr, (storageNextEarlyRes.data as any) || null)

  for (const [ap, dbRow] of shadowByPath.entries()) {
    if (itemsByPath.has(ap)) continue
    const fname = ap.split('/').pop() || ap
    const meta = parseWavFilenameMeta(fname)
    const tsUtc = meta.recordedAtUtc || dbRow.started_at || dbRow.created_at
    itemsByPath.set(ap, {
      audioPath: ap,
      fileName: fname,
      sessionId: dbRow.id,
      lane: meta.lane ?? parseLaneFromPathOrValue(dbRow.order_lane, ap),
      recordedAtUtc: tsUtc,
      timeLabelPt: formatPtClock(tsUtc),
      durationSec: dbRow.duration_sec ?? meta.durationSec ?? null,
      shadowOutcome: dbRow.outcome,
      shadowItems: dbRow.item_count,
      shadowTotalCents: dbRow.total_cents,
      shadowSubtotalCents: dbRow.subtotal_cents,
      pairedKoreId: null,
      pairedKoreOutcome: null,
      pairedKoreItems: null,
      pairedKoreTotalCents: null,
      pairedKoreSubtotalCents: null,
      customerLang: normalizeCustomerLang(dbRow.customer_lang || dbRow.lang),
      customerGender: normalizeCustomerGender(dbRow.customer_gender),
      toastMatch: null,
      source: 'db_only',
    })
  }

  // Emparejar cada grabación WAV con su sesión Kore IA y su ticket real de Toast POS (`dt_orders`)
  const items = Array.from(itemsByPath.values())
    .map((item) => {
      const recStartMs = new Date(item.recordedAtUtc).getTime()
      const recEndMs = recStartMs + (item.durationSec ?? 0) * 1000
      let best: (typeof liveKoreSessions)[number] | null = null
      let bestDelta = 40_000
      for (const k of liveKoreSessions) {
        if (item.lane !== null && k.laneNum !== null && item.lane !== k.laneNum) continue
        const dEnd = Math.abs(k.tsMs - recEndMs)
        const dStart = Math.abs(k.tsMs - recStartMs)
        const delta = Math.min(dEnd, dStart)
        if (delta < bestDelta) {
          bestDelta = delta
          best = k
        }
      }
      if (best) {
        item.pairedKoreId = best.id
        item.pairedKoreOutcome = best.outcome
        item.pairedKoreItems = best.item_count
        item.pairedKoreTotalCents = best.total_cents
        item.pairedKoreSubtotalCents = best.subtotal_cents
        if (!item.customerLang) item.customerLang = normalizeCustomerLang(best.lang)
      }

      // Mejor ticket real de Toast POS (`dt_orders`): ventana [recStart - 20s .. recEnd + 180s] + afinidad de monto
      const refNet =
        typeof item.shadowSubtotalCents === 'number' && item.shadowSubtotalCents > 0
          ? item.shadowSubtotalCents / 100
          : typeof item.pairedKoreSubtotalCents === 'number' && item.pairedKoreSubtotalCents > 0
            ? item.pairedKoreSubtotalCents / 100
            : typeof item.shadowTotalCents === 'number' && item.shadowTotalCents > 0
              ? item.shadowTotalCents / 110.25
              : typeof item.pairedKoreTotalCents === 'number' && item.pairedKoreTotalCents > 0
                ? item.pairedKoreTotalCents / 110.25
                : null

      const candidates = dtOrdersList.filter(
        (o) => o.openedMs >= recStartMs - 20_000 && o.openedMs <= recEndMs + 180_000
      )
      if (candidates.length > 0) {
        let bestOrder: (typeof candidates)[number] | null = null
        let bestScore = Infinity
        let bestConf: 'exact' | 'probable' | 'time_only' = 'time_only'
        for (const o of candidates) {
          const timeDistSec = Math.max(0, o.openedMs - recStartMs) / 1000
          if (refNet !== null && refNet > 0) {
            const diffUsd = Math.abs(o.netSales - refNet)
            const conf: 'exact' | 'probable' | 'time_only' =
              diffUsd <= 0.15 ? 'exact' : diffUsd <= 1.25 ? 'probable' : 'time_only'
            const score = diffUsd * 60 + timeDistSec * 0.25
            if (score < bestScore) {
              bestScore = score
              bestOrder = o
              bestConf = conf
            }
          } else {
            const score = Math.abs(o.openedMs - recEndMs) / 1000
            if (score < bestScore) {
              bestScore = score
              bestOrder = o
              bestConf = 'time_only'
            }
          }
        }
        if (bestOrder && (bestConf !== 'time_only' || refNet === null || Math.abs(bestOrder.openedMs - recEndMs) <= 90_000)) {
          item.toastMatch = {
            orderGuid: bestOrder.orderGuid,
            orderNumber: bestOrder.orderNumber,
            openedAt: bestOrder.openedAt,
            closedAt: bestOrder.closedAt,
            netSales: bestOrder.netSales,
            matchConfidence: bestConf,
          }
        }
      }
      return item
    })
    .filter((it) => (laneFilter === 'all' ? true : String(it.lane || '') === laneFilter))
    .sort((a, b) => new Date(b.recordedAtUtc).getTime() - new Date(a.recordedAtUtc).getTime())
    .slice(0, 350)

  return NextResponse.json(
    {
      ok: true,
      date: dateStr,
      storeId,
      storeCode,
      lane: laneFilter,
      total: items.length,
      items,
    },
    { headers: NO_STORE_HEADERS }
  )
}
