/**
 * @module scripts/backfill-dt-orders-from-toast
 * @description Script seguro, reanudable y estrictamente secuencial (`concurrency = 1`) para recalcular
 *   `public.dt_orders.net_sales` y `public.dt_halfhour_stats.total_sales` directamente desde Toast API v2
 *   (`ordersBulk`), reutilizando el pipeline blindado `syncDriveThruData` de `lib/drive-thru-api.ts` (`UPSERT` atómico).
 *
 * @businessRules
 * - Corrige los 6.7 meses (`2026-06-01` → `2026-12-21`) donde `check.amount - check.taxAmount` restó doble el impuesto.
 * - **Modo seguro por defecto**: sin `--apply`, corre siempre en `--dry-run` (`0` escrituras en Supabase).
 * - **Protección `ci_small` (`2 GB RAM`)**:
 *   * `dns.setDefaultResultOrder('ipv4first')` en Windows.
 *   * Procesa **1 tienda y 1 día laboral a la vez** (`concurrency = 1`), con pausa `--delay-ms` (default `400 ms`).
 *   * Respeta ventana fuera de hora pico mediante `--stop-before-pt-hour` (default `11.5` = `11:30 AM PT`).
 *   * Ante **cualquier** `522`, `524`, `521`, `57014` (`statement_timeout`) o `429` persistente: **DETIENE** la ejecución
 *     de inmediato y guarda el checkpoint para reanudar sin *retry-piling*.
 * - Verifica invariante *lockstep* `dt_orders` vs `dt_halfhour_stats` (`Δ = $0.00`) tras cada tienda-día.
 *
 * @dataFlow
 * - Carga `.env.local` ANTES de importar `lib/supabase` / `lib/drive-thru-api`.
 * - Resuelve `--stores` (IDs numéricos `stores.id`) -> GUIDs externos de Toast.
 * - Por cada `(storeId, businessDate)`: `syncDriveThruData(date, { storeIdFilter, dryRun })` -> checkpoint JSON.
 *
 * @notes
 * - Uso:
 *   `npx tsx scripts/backfill-dt-orders-from-toast.ts --stores 6 --start 2026-12-21 --end 2026-12-21 --dry-run`
 *   `npx tsx scripts/backfill-dt-orders-from-toast.ts --stores 6,10,14,12,15,3 --start 2026-06-01 --end 2026-12-21 --apply --checkpoint backfill-dt.ckpt.json`
 * - Jamás usar `scripts/backfill-clean-dt.ts` (hace `DELETE` destructivo previo).
 */

import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'

dns.setDefaultResultOrder('ipv4first')

// Cargar .env.local ANTES de importar supabaseAdmin / toast-api / drive-thru-api (sin imprimir secretos)
const envPath = path.resolve(process.cwd(), '.env.local')
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    const eq = t.indexOf('=')
    if (eq <= 0) continue
    const k = t.slice(0, eq).trim()
    const v = t.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    if (!process.env[k]) process.env[k] = v
  }
}

interface CheckpointEntry {
  status: 'done'
  orderCount: number
  statsCount: number
  ordersNetSales: number
  statsTotalSales: number
  completedAt: string
}

interface CheckpointFile {
  mode: 'apply' | 'dry-run'
  updatedAt: string
  done: Record<string, CheckpointEntry>
}

interface CliArgs {
  apply: boolean
  stores: number[]
  start: string
  end: string
  stopBeforePtHour: number
  checkpointPath: string
  delayMs: number
  maxStoreDays: number
}

function parseCliArgs(argv: string[]): CliArgs {
  const getVal = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag)
    if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1]
    return undefined
  }
  const apply = argv.includes('--apply')
  const forceDry = argv.includes('--dry-run')
  const storesRaw = getVal('--stores') || '6,10,14,12,15,3'
  const stores = storesRaw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0)
  const start = getVal('--start') || '2026-06-01'
  const end = getVal('--end') || '2026-12-21'
  const stopBeforePtHour = Number(getVal('--stop-before-pt-hour') ?? '11.5')
  const checkpointPath = getVal('--checkpoint') || path.resolve(process.cwd(), 'scratch', 'backfill-dt-orders.checkpoint.json')
  const delayMs = Math.max(0, Number(getVal('--delay-ms') ?? '400'))
  const maxStoreDaysRaw = getVal('--max-store-days')
  const maxStoreDays = maxStoreDaysRaw ? Math.max(1, Number(maxStoreDaysRaw)) : Number.POSITIVE_INFINITY

  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end) {
    throw new Error(`Invalid date range: --start ${start} --end ${end}`)
  }
  if (stores.length === 0) {
    throw new Error('At least one valid numeric store id is required in --stores')
  }

  return {
    apply: apply && !forceDry,
    stores,
    start,
    end,
    stopBeforePtHour: Number.isFinite(stopBeforePtHour) ? stopBeforePtHour : 11.5,
    checkpointPath,
    delayMs: Number.isFinite(delayMs) ? delayMs : 400,
    maxStoreDays,
  }
}

function listDatesInclusive(start: string, end: string): string[] {
  const out: string[] = []
  const cur = new Date(`${start}T00:00:00Z`)
  const last = new Date(`${end}T00:00:00Z`)
  while (cur.getTime() <= last.getTime()) {
    out.push(cur.toISOString().slice(0, 10))
    cur.setUTCDate(cur.getUTCDate() + 1)
  }
  return out
}

function getCurrentPtHourDecimal(now = new Date()): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '0')
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
  return h + m / 60
}

function isFatalBackoffError(msg: string): boolean {
  return /\b(522|524|521|57014|statement timeout|rate limit|HTTP 429|429)\b/i.test(msg)
}

function loadCheckpoint(filePath: string, apply: boolean): CheckpointFile {
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as CheckpointFile
      if (parsed && parsed.done && typeof parsed.done === 'object') {
        return parsed
      }
    } catch {
      console.warn(`[DT-BACKFILL] Could not parse checkpoint at ${filePath}, starting fresh`)
    }
  }
  return { mode: apply ? 'apply' : 'dry-run', updatedAt: new Date().toISOString(), done: {} }
}

function saveCheckpoint(filePath: string, ckpt: CheckpointFile): void {
  ckpt.updatedAt = new Date().toISOString()
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(ckpt, null, 2), 'utf8')
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2))
  console.log(
    `[DT-BACKFILL] Mode=${args.apply ? 'APPLY (LIVE UPSERT)' : 'DRY-RUN (0 WRITES)'} | stores=[${args.stores.join(',')}] | range=${args.start}..${args.end} | stopBeforePtHour=${args.stopBeforePtHour} | delayMs=${args.delayMs} | maxStoreDays=${Number.isFinite(args.maxStoreDays) ? args.maxStoreDays : 'ALL'}`
  )

  // Importaciones dinámicas tras cargar .env.local
  const { supabaseAdmin } = await import('../lib/supabase')
  const { syncDriveThruData } = await import('../lib/drive-thru-api')

  // Resolver IDs numéricos -> Toast external GUIDs (proyección escalar estricta)
  const { data: storeRows, error: storeErr } = await supabaseAdmin
    .from('stores')
    .select('id, name, external_id, has_drive_thru, is_active')
    .in('id', args.stores)

  if (storeErr || !storeRows) {
    throw new Error(`Failed to resolve stores from Supabase: ${storeErr?.message || 'empty'}`)
  }
  const storeMap = new Map<number, { id: number; name: string; externalId: string }>()
  for (const r of storeRows as Array<{ id: number; name: string; external_id: string | null; has_drive_thru: boolean; is_active: boolean }>) {
    if (!r.is_active || !r.has_drive_thru || !r.external_id) {
      console.warn(`[DT-BACKFILL] Skipping store #${r.id} (${r.name}): inactive, no DT, or missing external_id`)
      continue
    }
    storeMap.set(r.id, { id: r.id, name: r.name, externalId: r.external_id })
  }

  const orderedStores = args.stores.map((id) => storeMap.get(id)).filter((s): s is { id: number; name: string; externalId: string } => Boolean(s))
  if (orderedStores.length === 0) {
    throw new Error('No valid active Drive-Thru stores matched --stores')
  }

  const dates = listDatesInclusive(args.start, args.end)
  const ckpt = loadCheckpoint(args.checkpointPath, args.apply)
  let processed = 0
  let skipped = 0
  let totalOrders = 0
  let totalNetSales = 0

  for (const businessDate of dates) {
    for (const store of orderedStores) {
      const key = `${store.id}:${businessDate}`
      if (args.apply && ckpt.done[key]?.status === 'done') {
        skipped++
        continue
      }
      if (processed >= args.maxStoreDays) {
        console.log(`[DT-BACKFILL] Reached --max-store-days=${args.maxStoreDays}. Stopping cleanly.`)
        if (args.apply) saveCheckpoint(args.checkpointPath, ckpt)
        return
      }
      if (args.apply) {
        const ptHour = getCurrentPtHourDecimal()
        if (ptHour >= args.stopBeforePtHour && ptHour < 21.0) {
          console.warn(`[DT-BACKFILL] Current PT hour ${ptHour.toFixed(2)} >= stop-before-pt-hour=${args.stopBeforePtHour} (peak protection). Stopping cleanly.`)
          saveCheckpoint(args.checkpointPath, ckpt)
          return
        }
      }

      console.log(`[DT-BACKFILL] (${processed + 1}) #${store.id} ${store.name} @ ${businessDate} ...`)
      const res = await syncDriveThruData(businessDate, {
        storeIdFilter: store.externalId,
        dryRun: !args.apply,
        deadlineMs: Date.now() + 120_000,
        delayBetweenStoresMs: 0,
      })

      if (res.errors.length > 0) {
        const joined = res.errors.join(' | ')
        console.error(`[DT-BACKFILL] ERROR on ${key}: ${joined}`)
        if (isFatalBackoffError(joined)) {
          console.error('[DT-BACKFILL] FATAL SERVER/RATE-LIMIT SIGNAL (522/524/521/57014/429). STOPPING IMMEDIATELY without retry.')
          if (args.apply) saveCheckpoint(args.checkpointPath, ckpt)
          process.exit(2)
        }
        continue
      }

      const summary = res.summaryByStore[0]
      if (!summary || summary.skippedEmptyDelete) {
        console.warn(`[DT-BACKFILL] No overwrite recorded for ${key} (errors=${res.errors.length}, skippedEmptyDelete=${Boolean(summary?.skippedEmptyDelete)})`)
        continue
      }

      // Verificar invariante lockstep (dt_orders vs dt_halfhour_stats) en memoria
      const diffMem = Math.round((summary.ordersNetSales - summary.statsTotalSales) * 100) / 100
      if (Math.abs(diffMem) > 0.01) {
        throw new Error(`LOCKSTEP MISMATCH in memory for ${key}: ordersNetSales=$${summary.ordersNetSales.toFixed(2)} vs statsTotalSales=$${summary.statsTotalSales.toFixed(2)} (diff=$${diffMem.toFixed(2)})`)
      }

      // En modo --apply, confirmar lockstep real en DB (paginado sin truncar si >1,000 órdenes, solo columnas escalares)
      if (args.apply && res.errors.length === 0) {
        const ordRows: Array<{ id: string; net_sales: number | string }> = []
        const PAGE_SZ = 1000
        let lastId: string | null = null
        let ordErrMsg = ''
        for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
          let q = supabaseAdmin
            .from('dt_orders')
            .select('id, net_sales')
            .eq('store_id', store.externalId)
            .eq('business_date', businessDate)
            .order('id', { ascending: true })
            .limit(PAGE_SZ)
          if (lastId) q = q.gt('id', lastId)
          const { data: batch, error: batchErr } = await q
          if (batchErr) {
            ordErrMsg = batchErr.message
            break
          }
          const rows = (batch || []) as Array<{ id: string; net_sales: number | string }>
          ordRows.push(...rows)
          if (rows.length < PAGE_SZ) break
          lastId = rows[rows.length - 1].id
        }
        const { data: stRows, error: stErr } = await supabaseAdmin
          .from('dt_halfhour_stats')
          .select('total_sales')
          .eq('store_id', store.externalId)
          .eq('business_date', businessDate)
          .limit(96)
        if (ordErrMsg || stErr) {
          const msg = `${ordErrMsg} ${stErr?.message || ''}`.trim()
          if (isFatalBackoffError(msg)) {
            console.error(`[DT-BACKFILL] FATAL DB VERIFY SIGNAL on ${key}: ${msg}`)
            saveCheckpoint(args.checkpointPath, ckpt)
            process.exit(2)
          }
          throw new Error(`DB verify failed for ${key}: ${msg}`)
        }
        const dbOrdersSum = Math.round(ordRows.reduce((s, r) => s + Number(r.net_sales || 0), 0) * 100) / 100
        const dbStatsSum = Math.round((stRows || []).reduce((s: number, r: { total_sales: number | string }) => s + Number(r.total_sales || 0), 0) * 100) / 100
        const dbDiff = Math.round((dbOrdersSum - dbStatsSum) * 100) / 100
        if (Math.abs(dbDiff) > 0.01) {
          throw new Error(`LOCKSTEP MISMATCH in DB for ${key}: dt_orders=$${dbOrdersSum.toFixed(2)} vs dt_halfhour_stats=$${dbStatsSum.toFixed(2)}`)
        }
        ckpt.done[key] = {
          status: 'done',
          orderCount: ordRows.length,
          statsCount: (stRows || []).length,
          ordersNetSales: dbOrdersSum,
          statsTotalSales: dbStatsSum,
          completedAt: new Date().toISOString(),
        }
        saveCheckpoint(args.checkpointPath, ckpt)
      }

      processed++
      totalOrders += summary.orderCount
      totalNetSales = Math.round((totalOrders > 0 ? totalNetSales + summary.ordersNetSales : 0) * 100) / 100
      console.log(
        `[DT-BACKFILL] OK ${key}: orders=${summary.orderCount} ($${summary.ordersNetSales.toFixed(2)}) | stats=${summary.statsCount} ($${summary.statsTotalSales.toFixed(2)}) | lockstepΔ=$${diffMem.toFixed(2)}`
      )

      if (args.delayMs > 0) {
        await new Promise((r) => setTimeout(r, args.delayMs))
      }
    }
  }

  console.log(
    `[DT-BACKFILL] COMPLETE (${args.apply ? 'APPLY' : 'DRY-RUN'}): processed=${processed} skipped=${skipped} totalOrders=${totalOrders} totalNetSales=$${totalNetSales.toFixed(2)}`
  )
}

main().catch((err) => {
  console.error('[DT-BACKFILL] FATAL:', err)
  process.exit(1)
})
