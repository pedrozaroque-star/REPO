/**
 * @module services/kore-native/scripts/reconcile-kore-toast
 * @description Conciliación solo-lectura entre sesiones de `TEG-KoreNative` (`dt_kore_sim_sessions`)
 *   y órdenes Drive-Thru reales de Toast POS para `#6 LA Central` (`Los Ángeles (Central y Washington)`).
 *
 * @businessRules
 * - Día laboral `America/Los_Angeles` (`06:00 AM–05:59 AM PT`).
 * - Rango estrictamente acotado (`maxDays <= 2`) para proteger Supabase `ci_small` (`2 GB RAM`).
 * - Solo columnas escalares explícitas; cero escrituras en DB y cero reintentos ante `429/522/524/57014`.
 * - Clasifica cada sesión en: `confirmed_match`, `paid_without_verbal_close`, `abandoned_unpaid`, `amount_mismatch` o `empty_turn`.
 *
 * @dataFlow
 * - Supabase (`dt_kore_sim_sessions`, `stores`) + Toast POS (`ordersBulk`, `getDiningOptionsMap`) -> resumen en consola.
 *
 * @notes
 * - Uso: `npx tsx services/kore-native/scripts/reconcile-kore-toast.ts [YYYY-MM-DD] [storeId=6] [sinceIso]`.
 * - Sin `--since`, revisa el día laboral PT indicado completo.
 */
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { getAuthToken, getDiningOptionsMap } from '../../../lib/toast-api'
import { getPacificBusinessDate } from '../engine/spoken-formatter'

dns.setDefaultResultOrder('ipv4first')

const envPath = path.resolve(process.cwd(), '.env.local')
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const eq = line.indexOf('=')
    if (eq <= 0 || line.trim().startsWith('#')) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    if (!process.env[key]) process.env[key] = value
  }
}

interface KoreSessionRow {
  id: string
  started_at: string
  ended_at: string | null
  lang: string | null
  outcome: string | null
  subtotal_cents: number | null
  model: string | null
}

interface ToastOrderSlim {
  guid: string
  checkNumber: string
  openedAt: string
  closedAt: string
  diningOptionName: string
  subtotalCents: number
}

function parseBusinessDateArg(raw?: string): string {
  if (raw && /^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw
  return getPacificBusinessDate(new Date())
}

/** Convierte una fecha laboral PT `YYYY-MM-DD` a rango UTC `[06:00 AM PT, +24h)` respetando PST/PDT. */
function ptBusinessDayToUtcRange(businessDate: string): { startIso: string; endIso: string } {
  const [y, m, d] = businessDate.split('-').map(Number)
  const probeUtc = (hh: number) => new Date(Date.UTC(y, m - 1, d, hh, 0, 0))
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  })
  const ptHourAt = (dt: Date): number => {
    const parts = fmt.formatToParts(dt)
    return Number(parts.find((p) => p.type === 'hour')?.value || '0')
  }
  const ptDayAt = (dt: Date): string => {
    const parts = fmt.formatToParts(dt)
    const yy = parts.find((p) => p.type === 'year')?.value
    const mm = parts.find((p) => p.type === 'month')?.value
    const dd = parts.find((p) => p.type === 'day')?.value
    return `${yy}-${mm}-${dd}`
  }
  let startMs = probeUtc(14).getTime() // 14:00Z = 06:00 PST (13:00Z = 06:00 PDT)
  for (let utcHour = 12; utcHour <= 15; utcHour++) {
    const cand = probeUtc(utcHour)
    if (ptDayAt(cand) === businessDate && ptHourAt(cand) === 6) {
      startMs = cand.getTime()
      break
    }
  }
  const nextUtc = new Date(Date.UTC(y, m - 1, d + 1))
  const nextDate = nextUtc.toISOString().slice(0, 10)
  let endMs = startMs + 24 * 60 * 60_000
  for (let utcHour = 12; utcHour <= 15; utcHour++) {
    const cand = new Date(Date.UTC(nextUtc.getUTCFullYear(), nextUtc.getUTCMonth(), nextUtc.getUTCDate(), utcHour, 0, 0))
    if (ptDayAt(cand) === nextDate && ptHourAt(cand) === 6) {
      endMs = cand.getTime()
      break
    }
  }
  return { startIso: new Date(startMs).toISOString(), endIso: new Date(endMs).toISOString() }
}

async function main(): Promise<void> {
  const businessDate = parseBusinessDateArg(process.argv[2])
  const storeId = Number(process.argv[3] || '6')
  const sinceIso = process.argv[4] && !Number.isNaN(Date.parse(process.argv[4])) ? process.argv[4] : null

  if (!Number.isFinite(storeId) || storeId <= 0) {
    throw new Error(`Invalid storeId: ${process.argv[3]}`)
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (!supabaseUrl || !supabaseServiceKey) {
    throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY')
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(12_000) }) },
  })

  const { data: storeRow, error: storeErr } = await supabase
    .from('stores')
    .select('id, name, external_id')
    .eq('id', storeId)
    .single()
  if (storeErr || !storeRow?.external_id) {
    throw new Error(`Store ${storeId} missing external_id: ${storeErr?.message || 'not_found'}`)
  }

  const { startIso, endIso } = ptBusinessDayToUtcRange(businessDate)
  const effectiveStartIso = sinceIso && Date.parse(sinceIso) > Date.parse(startIso) ? sinceIso : startIso

  const { data: sessionsData, error: sessErr } = await supabase
    .from('dt_kore_sim_sessions')
    .select('id, started_at, ended_at, lang, outcome, subtotal_cents, model')
    .eq('store_id', storeId)
    .gte('started_at', effectiveStartIso)
    .lt('started_at', endIso)
    .ilike('model', 'kore-native%')
    .order('started_at', { ascending: true })
    .limit(200)
  if (sessErr) throw new Error(`Supabase session query failed: ${sessErr.message}`)
  const sessions = (sessionsData || []) as KoreSessionRow[]

  const token = await getAuthToken()
  if (!token) throw new Error('Toast getAuthToken returned null')
  const diningMap = await getDiningOptionsMap(token, storeRow.external_id)
  const toastYmd = businessDate.replace(/-/g, '')
  type ToastRawOrder = {
    guid?: string
    openedDate?: string
    closedDate?: string
    voided?: boolean
    diningOption?: { guid?: string }
    checks?: Array<{
      displayNumber?: string
      closedDate?: string
      voided?: boolean
      amount?: number
      selections?: Array<{
        voided?: boolean
        price?: number
        appliedDiscounts?: Array<{ discountAmount?: number }>
        refund?: { refundAmount?: number }
      }>
      appliedDiscounts?: Array<{ discountAmount?: number }>
    }>
  }
  const rawOrders: ToastRawOrder[] = []
  const MAX_PAGES = 12
  for (let page = 1; page <= MAX_PAGES; page++) {
    const toastRes = await fetch(
      `https://ws-api.toasttab.com/orders/v2/ordersBulk?businessDate=${toastYmd}&pageSize=100&page=${page}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'Toast-Restaurant-External-ID': storeRow.external_id,
        },
        signal: AbortSignal.timeout(20_000),
      }
    )
    if (!toastRes.ok) {
      throw new Error(`Toast ordersBulk HTTP ${toastRes.status} (page=${page})`)
    }
    const pageOrders = (await toastRes.json()) as ToastRawOrder[]
    if (!Array.isArray(pageOrders) || pageOrders.length === 0) break
    rawOrders.push(...pageOrders)
    if (pageOrders.length < 100) break
  }

  const dtOrders: ToastOrderSlim[] = []
  for (const ord of rawOrders) {
    if (ord.voided) continue
    const doGuid = ord.diningOption?.guid || ''
    const doName = diningMap[doGuid] || 'UNKNOWN'
    if (!/drive\s*thru/i.test(doName)) continue
    for (const chk of ord.checks || []) {
      if (chk.voided) continue
      // Protocolo Toast API: Net Sales exacto por selecciones (item.price - discounts - refunds)
      let netDollars = 0
      for (const sel of chk.selections || []) {
        if (sel.voided) continue
        const price = Number(sel.price || 0)
        const disc = (sel.appliedDiscounts || []).reduce((s, d) => s + Number(d.discountAmount || 0), 0)
        const ref = Number(sel.refund?.refundAmount || 0)
        netDollars += price - disc - ref
      }
      dtOrders.push({
        guid: String(ord.guid || ''),
        checkNumber: String(chk.displayNumber || '?'),
        openedAt: String(ord.openedDate || ''),
        closedAt: String(chk.closedDate || ord.closedDate || ord.openedDate || ''),
        diningOptionName: doName,
        subtotalCents: Math.round(netDollars * 100),
      })
    }
  }

  const usedChecks = new Set<number>()
  let confirmedMatch = 0
  let paidWithoutVerbalClose = 0
  let abandonedUnpaid = 0
  let amountMismatch = 0
  let emptyTurn = 0

  console.log(`RECONCILE store=${storeId} (${storeRow.name}) businessDate=${businessDate} sessions=${sessions.length} toastDT=${dtOrders.length}`)
  for (const s of sessions) {
    const subCents = Number(s.subtotal_cents || 0)
    if (subCents <= 0) {
      emptyTurn += 1
      console.log(`  [empty_turn] ${s.id.slice(0, 8)} ${s.outcome} $0.00`)
      continue
    }
    const sStartMs = Date.parse(s.started_at)
    const sEndMs = s.ended_at ? Date.parse(s.ended_at) : sStartMs
    let matchIdx = -1
    let bestDiffMs = Number.POSITIVE_INFINITY
    for (let i = 0; i < dtOrders.length; i++) {
      if (usedChecks.has(i)) continue
      const t = dtOrders[i]
      // Toast suele pre-abrir la cuenta en caja minutos antes; el cierre (closedAt) refleja la llegada a ventanilla.
      const closedMs = Date.parse(t.closedAt)
      const diffFromEndMs = closedMs - sEndMs
      if (diffFromEndMs < -120_000 || diffFromEndMs > 15 * 60_000) continue
      if (t.subtotalCents === subCents && Math.abs(diffFromEndMs) < bestDiffMs) {
        bestDiffMs = Math.abs(diffFromEndMs)
        matchIdx = i
      }
    }
    if (matchIdx >= 0) {
      usedChecks.add(matchIdx)
      const matched = dtOrders[matchIdx]
      if (s.outcome === 'confirmed') {
        confirmedMatch += 1
        console.log(`  [confirmed_match] ${s.id.slice(0, 8)} <-> #${matched.checkNumber} $${(subCents / 100).toFixed(2)}`)
      } else {
        paidWithoutVerbalClose += 1
        console.log(`  [paid_without_verbal_close] ${s.id.slice(0, 8)} (${s.outcome}) <-> #${matched.checkNumber} $${(subCents / 100).toFixed(2)}`)
      }
    } else if (s.outcome === 'confirmed') {
      amountMismatch += 1
      console.log(`  [amount_mismatch] ${s.id.slice(0, 8)} confirmed $${(subCents / 100).toFixed(2)} (no exact Toast DT check within 15 min)`)
    } else {
      abandonedUnpaid += 1
      console.log(`  [abandoned_unpaid] ${s.id.slice(0, 8)} ${s.outcome} $${(subCents / 100).toFixed(2)}`)
    }
  }

  console.log(
    `SUMMARY confirmed_match=${confirmedMatch} paid_without_verbal_close=${paidWithoutVerbalClose} abandoned_unpaid=${abandonedUnpaid} amount_mismatch=${amountMismatch} empty_turn=${emptyTurn}`
  )
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
