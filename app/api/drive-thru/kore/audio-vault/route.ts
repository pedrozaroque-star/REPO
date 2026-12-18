/**
 * @module api/drive-thru/kore/audio-vault
 * @description Bóveda privada de grabaciones reales de Drive-Thru (`order-ready-tts/dt-training/...wav`)
 * y transcripciones emparejadas (Audio Real vs. Kore IA en vivo), restringida EXCLUSIVAMENTE a Roque (admin)
 * (`roque@tacosgavilan.com`, `user_id = 47`) dentro del mismo módulo `/drive-thru`.
 *
 * @businessRules
 * - **Acceso estrictamente exclusivo a Roque (admin)**: exige sesión JWT válida vía `authorizePhoneModuleRequest`
 *   y verifica `email === 'roque@tacosgavilan.com'` o `id === '47'`; cualquier otro usuario (incluidos otros
 *   admins/managers) recibe `403 Forbidden`.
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

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }
const STORAGE_BUCKET = 'order-ready-tts'
const ROQUE_EXCLUSIVE_EMAIL = 'roque@tacosgavilan.com'
const ROQUE_EXCLUSIVE_USER_ID = '47'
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

export function isRoqueExclusiveAudioVaultUser(user: Pick<PhoneAuthorizedUser, 'id' | 'email'> | null | undefined): boolean {
  if (!user) return false
  const email = String(user.email || '').trim().toLowerCase()
  const id = String(user.id || '').trim()
  return email === ROQUE_EXCLUSIVE_EMAIL || id === ROQUE_EXCLUSIVE_USER_ID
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

function sanitizeTranscript(raw: unknown): Array<{ role: string; text: string; at: string | null }> {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 140).map((entry: any) => ({
    role: String(entry?.role || entry?.speaker || 'system'),
    text: String(entry?.text || '').slice(0, 900),
    at: typeof entry?.at === 'string' ? entry.at : typeof entry?.ts === 'string' ? entry.ts : null,
  }))
}

export async function GET(request: NextRequest) {
  const auth = await authorizePhoneModuleRequest(request, { permission: 'simulate' })
  if (!auth.authorized || !auth.user) {
    return auth.response || NextResponse.json({ error: 'No autenticado.' }, { status: 401, headers: NO_STORE_HEADERS })
  }
  if (!isRoqueExclusiveAudioVaultUser(auth.user)) {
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

  // ─── MODO 1: REPRODUCIR 1 AUDIO BAJO DEMANDA (+ TRANSCRIPCIÓN REAL Y DE KORE) ───
  if (mode === 'play') {
    const rawPath = (sp.get('audioPath') || '').trim()
    const sessionId = (sp.get('sessionId') || '').trim()
    const pairedKoreId = (sp.get('pairedKoreId') || '').trim()

    let resolvedAudioPath = rawPath
    let recordingDetail: {
      id: string
      createdAt: string
      durationSec: number | null
      outcome: string | null
      transcript: Array<{ role: string; text: string; at: string | null }>
    } | null = null

    if (sessionId && UUID_RE.test(sessionId)) {
      const { data: recRow } = await supabaseAdmin
        .from('dt_kore_sim_sessions')
        .select('id, created_at, duration_sec, outcome, transcript, order_json')
        .eq('id', sessionId)
        .maybeSingle()
      if (recRow) {
        const oj = (recRow.order_json && typeof recRow.order_json === 'object' ? recRow.order_json : {}) as Record<string, any>
        if (!resolvedAudioPath && typeof oj.audioStoragePath === 'string') {
          resolvedAudioPath = oj.audioStoragePath.trim()
        }
        recordingDetail = {
          id: recRow.id,
          createdAt: recRow.created_at,
          durationSec: recRow.duration_sec,
          outcome: recRow.outcome,
          transcript: sanitizeTranscript(recRow.transcript),
        }
      }
    }

    if (!resolvedAudioPath || !SAFE_AUDIO_PATH_RE.test(resolvedAudioPath)) {
      return NextResponse.json({ error: 'Ruta de audio inválida.' }, { status: 400, headers: NO_STORE_HEADERS })
    }

    const fileName = resolvedAudioPath.split('/').pop() || 'drive_thru_audio.wav'
    const [signedRes, downloadRes, koreRes] = await Promise.all([
      supabaseAdmin.storage.from(STORAGE_BUCKET).createSignedUrl(resolvedAudioPath, 3600),
      supabaseAdmin.storage.from(STORAGE_BUCKET).createSignedUrl(resolvedAudioPath, 3600, { download: fileName }),
      pairedKoreId && UUID_RE.test(pairedKoreId)
        ? supabaseAdmin
            .from('dt_kore_sim_sessions')
            .select('id, created_at, duration_sec, outcome, item_count, total_cents, transcript')
            .eq('id', pairedKoreId)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ])

    if (signedRes.error || !signedRes.data?.signedUrl) {
      return NextResponse.json(
        { error: signedRes.error?.message || 'No se pudo generar el enlace de audio.' },
        { status: 404, headers: NO_STORE_HEADERS }
      )
    }

    const koreRow = koreRes.data as any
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
              createdAt: koreRow.created_at,
              durationSec: koreRow.duration_sec,
              outcome: koreRow.outcome,
              itemCount: koreRow.item_count,
              totalCents: koreRow.total_cents,
              transcript: sanitizeTranscript(koreRow.transcript),
            }
          : null,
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

  // Consulta escalar ligera (cero transcript, cero SELECT *) + listado ligero por carril en Storage
  const storageSearchPrefix = laneFilter === '1' ? 'lane1_' : laneFilter === '2' ? 'lane2_' : undefined
  const [sessionsRes, storageDayRes, storageNextEarlyRes] = await Promise.all([
    supabaseAdmin
      .from('dt_kore_sim_sessions')
      .select(
        'id, store_id, created_at, duration_sec, outcome, item_count, total_cents, audio_path:order_json->>audioStoragePath, order_lane:order_json->>lane, shadow_mode:order_json->>shadowMode'
      )
      .eq('store_id', storeId)
      .gte('created_at', windowStartUtc)
      .lte('created_at', windowEndUtc)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(400),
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
  ])

  if (sessionsRes.error) {
    return NextResponse.json({ error: sessionsRes.error.message }, { status: 500, headers: NO_STORE_HEADERS })
  }

  const allRows = (sessionsRes.data || []) as Array<{
    id: string
    store_id: number
    created_at: string
    duration_sec: number | null
    outcome: string | null
    item_count: number | null
    total_cents: number | null
    audio_path: string | null
    order_lane: string | null
    shadow_mode: string | null
  }>

  const shadowByPath = new Map<string, (typeof allRows)[number]>()
  const liveKoreSessions: Array<(typeof allRows)[number] & { tsMs: number; laneNum: 1 | 2 | null }> = []

  for (const r of allRows) {
    const cleanPath = typeof r.audio_path === 'string' ? r.audio_path.trim() : ''
    if (cleanPath && SAFE_AUDIO_PATH_RE.test(cleanPath)) {
      shadowByPath.set(cleanPath, r)
    } else if (r.shadow_mode !== 'true') {
      liveKoreSessions.push({
        ...r,
        tsMs: new Date(r.created_at).getTime(),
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
      pairedKoreId: string | null
      pairedKoreOutcome: string | null
      pairedKoreItems: number | null
      pairedKoreTotalCents: number | null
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
        pairedKoreId: null,
        pairedKoreOutcome: null,
        pairedKoreItems: null,
        pairedKoreTotalCents: null,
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
    const tsUtc = meta.recordedAtUtc || dbRow.created_at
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
      pairedKoreId: null,
      pairedKoreOutcome: null,
      pairedKoreItems: null,
      pairedKoreTotalCents: null,
      source: 'db_only',
    })
  }

  // Emparejar cada grabación WAV con su sesión Kore IA en vivo más cercana (mismo carril, +/- 35s desde fin del audio)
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
