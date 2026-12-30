/**
 * @module api/discounts/audit
 * @description Endpoint server-side seguro, agregado y paginado para el módulo de Auditoría de Descuentos
 * (`/admin/auditoria-descuentos`). Reemplaza las consultas directas `SELECT *` desde el navegador sobre
 * `sales_discounts_log` (~616k filas / 176 MB) evitando errores `57014 statement timeout` y garantizando
 * aislamiento RBAC por sucursal/zona.
 *
 * @businessRules
 * - **RBAC Fail-Closed**: Exige `verifyStaffAuth` (`allowCron: false`) + `resolveFoodCostAccess` con roles
 *   `admin`, `administrador`, `accounting`, `contador`, `supervisor`, `regional_manager`, `manager`, `gerente`
 *   y `general_manager`. `employee` y `basecamp` reciben `HTTP 403`.
 *   * `admin`/`accounting`: alcance `'chain'` (15 sucursales).
 *   * `supervisor`/`regional_manager`: alcance `'zone'` (solo sucursales asignadas).
 *   * `manager`/`gerente`/`general_manager`: alcance `'store'` (solo su sucursal asignada).
 * - **Identificador Canónico de Tienda**: `sales_discounts_log.store_id` y `sales_daily_cache.store_id`
 *   almacenan el Toast External GUID (`stores.external_id`). Todos los nombres devueltos pasan por
 *   `formatStoreDisplayName()` (sin `#`) y `scope.allowedStores` se ordena estrictamente A–Z.
 * - **Modos Soportados (`mode`)**:
 *   * `summary` (máx. 95 días): KPIs, desglose por motivo, sucursal (+ `% of Net Sales` vs `sales_daily_cache`),
 *     top 50 cajeros, tendencia diaria y catálogo `availableReasons` vía RPC `get_discount_audit_summary`.
 *   * `double` (máx. 95 días): Tickets con 2+ tipos distintos de descuento vía RPC `get_discount_double_tickets`
 *     con severidad (`HIGH`/`MEDIUM`/`LOW`), `verificationStatus` (`VERIFIED_DB`/`LEGACY_AUDIT`) y `sameAmountWarning`.
 *   * `radar` (ventana exacta `7..31` días, default `15`): Perfiles de riesgo vía RPC `get_discount_risk_radar`.
 *   * `transactions` (máx. 31 días): Paginación *keyset* determinista por `(business_date, id)` con columnas
 *     escalares explícitas (cero `SELECT *`).
 *   * `export` (máx. 31 días, máx. 5,000 filas): CSV UTF-8 BOM con neutralización de *formula injection*
 *     (`=`, `+`, `-`, `@`, `\t`, `\r` prefijados con `'`).
 * - **Protección Supabase (`ci_small` 2 GB RAM)**: Caché RAM *single-flight* con TTL `60s` y tope estricto
 *   `MAX_CACHE_KEYS = 50` (segmentada por `cacheScopeKey`), cero silenciado de errores DB (propaga `500`),
 *   `dynamic = 'force-dynamic'`, `maxDuration = 30`, singleton `supabaseAdmin`.
 *
 * @dataFlow Client `/admin/auditoria-descuentos` -> `GET /api/discounts/audit` -> `verifyStaffAuth` +
 * `resolveFoodCostAccess` -> PostgreSQL RPCs / Keyset Query -> JSON (`Cache-Control: no-store`) o CSV.
 *
 * @notes
 * - [2026-12-29] Creado en Fase 2 de modernización de Auditoría de Descuentos para eliminar barridos browser-side.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import { ALLOWED_FOOD_COST_ROLES, resolveFoodCostAccess } from '@/lib/inventory/tvf-access-scope'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import { supabaseAdmin } from '@/lib/supabase'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, no-cache, must-revalidate' }
const DISCOUNT_AUDIT_ALLOWED_ROLES: readonly string[] = [...ALLOWED_FOOD_COST_ROLES, 'regional_manager']

const STRICT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const STRICT_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

const MAX_SUMMARY_DAYS = 95
const MAX_TRANSACTIONS_DAYS = 31
const MAX_TX_LIMIT = 100
const DEFAULT_TX_LIMIT = 50
const MAX_EXPORT_ROWS = 5_000
const EXPORT_PAGE_SIZE = 1_000
const EXPORT_MAX_PAGES = 5

const CACHE_TTL_MS = 60_000
const MAX_CACHE_KEYS = 50

const TX_SCALAR_COLUMNS =
  'id, store_id, store_name, business_date, opened_date, discount_name, discount_amount, approver_name, server_name, order_id, check_id, check_guid, discount_scope, check_real_discount'

type AuditMode = 'summary' | 'double' | 'radar' | 'transactions' | 'export'
type ExportType = 'transactions' | 'double' | 'reasons' | 'cashiers'

const responseCache = new Map<string, { expiresAt: number; payload: any }>()
const inFlightRequests = new Map<string, Promise<any>>()

function getFromCacheBounded(key: string): any | null {
  const entry = responseCache.get(key)
  if (!entry) return null
  if (entry.expiresAt <= Date.now()) {
    responseCache.delete(key)
    return null
  }
  return entry.payload
}

function setCacheBounded(key: string, payload: any): void {
  const now = Date.now()
  if (!responseCache.has(key) && responseCache.size >= MAX_CACHE_KEYS) {
    for (const [k, v] of responseCache) {
      if (v.expiresAt <= now) responseCache.delete(k)
      if (responseCache.size < MAX_CACHE_KEYS) break
    }
    if (responseCache.size >= MAX_CACHE_KEYS) {
      const oldest = responseCache.keys().next().value
      if (oldest !== undefined) responseCache.delete(oldest)
    }
  }
  responseCache.set(key, { expiresAt: now + CACHE_TTL_MS, payload })
}

async function runSingleFlight<T>(cacheKey: string, loader: () => Promise<T>): Promise<{ data: T; cacheHit: boolean }> {
  const cached = getFromCacheBounded(cacheKey)
  if (cached !== null) {
    return { data: cached as T, cacheHit: true }
  }
  const existing = inFlightRequests.get(cacheKey)
  if (existing) {
    const data = await existing
    return { data: data as T, cacheHit: true }
  }
  const promise = loader().then((result) => {
    setCacheBounded(cacheKey, result)
    return result
  })
  inFlightRequests.set(cacheKey, promise)
  try {
    const data = await promise
    return { data, cacheHit: false }
  } finally {
    if (inFlightRequests.get(cacheKey) === promise) {
      inFlightRequests.delete(cacheKey)
    }
  }
}

function parseYmdUtcMs(ymd: string): number | null {
  if (!STRICT_DATE_RE.test(ymd)) return null
  const [y, m, d] = ymd.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null
  }
  return dt.getTime()
}

function diffDaysInclusive(startYmd: string, endYmd: string): number | null {
  const s = parseYmdUtcMs(startYmd)
  const e = parseYmdUtcMs(endYmd)
  if (s === null || e === null || e < s) return null
  return Math.floor((e - s) / 86_400_000) + 1
}

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

function sanitizeSearch(raw: string | null): string | null {
  const clean = String(raw || '').trim().slice(0, 80)
  return clean ? clean : null
}

function sanitizePostgrestOrTerm(raw: string): string {
  // Neutralizar delimitadores de gramática PostgREST (.or()) y escapar comodines ILIKE
  const stripped = raw.replace(/[,()";]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!stripped) return ''
  return escapeIlikeTerm(stripped)
}

function sanitizeFocus(raw: string | null): string {
  const clean = String(raw || 'all').trim().slice(0, 100)
  return clean || 'all'
}

function escapeIlikeTerm(term: string): string {
  return term.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  let str = String(value)
  // Neutralizar formula injection en Excel / Google Sheets
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

function buildCsvDocument(headers: string[], rows: unknown[][]): string {
  const lines = [headers.map(escapeCsvCell).join(',')]
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(','))
  }
  return `\uFEFF${lines.join('\r\n')}`
}

function normalizeSummaryPayload(raw: any): any {
  const byStore = Array.isArray(raw?.byStore)
    ? raw.byStore.map((s: any) => ({
        storeId: String(s?.storeId || ''),
        storeName: formatStoreDisplayName(s?.storeName || s?.storeId || ''),
        count: Number(s?.count || 0),
        amount: Number(s?.amount || 0),
        netSales: s?.netSales !== null && s?.netSales !== undefined ? Number(s.netSales) : null,
        cacheDiscounts: s?.cacheDiscounts !== null && s?.cacheDiscounts !== undefined ? Number(s.cacheDiscounts) : null,
        pctOfNetSales: s?.pctOfNetSales !== null && s?.pctOfNetSales !== undefined ? Number(s.pctOfNetSales) : null,
        varianceVsCache: s?.varianceVsCache !== null && s?.varianceVsCache !== undefined ? Number(s.varianceVsCache) : null,
      }))
    : []

  const byCashier = Array.isArray(raw?.byCashier)
    ? raw.byCashier.map((c: any) => ({
        name: String(c?.name || 'Autoservicio / Sistema'),
        stores: sortStoresAlphabetically(
          Array.isArray(c?.stores) ? c.stores.map((st: string) => formatStoreDisplayName(st)).filter(Boolean) : []
        ),
        totalCount: Number(c?.totalCount || 0),
        totalAmount: Number(c?.totalAmount || 0),
        focusCount: Number(c?.focusCount || 0),
        focusAmount: Number(c?.focusAmount || 0),
        topDiscount: String(c?.topDiscount || ''),
        breakdowns: Array.isArray(c?.breakdowns)
          ? c.breakdowns.map((b: any) => ({
              name: String(b?.name || ''),
              count: Number(b?.count || 0),
              amount: Number(b?.amount || 0),
              avgAmount: Number(b?.avgAmount || 0),
            }))
          : [],
      }))
    : []

  const k = raw?.kpis || {}
  return {
    kpis: {
      totalAmount: Number(k.totalAmount || 0),
      totalCount: Number(k.totalCount || 0),
      focusAmount: Number(k.focusAmount || 0),
      focusCount: Number(k.focusCount || 0),
      otherAmount: Number(k.otherAmount || 0),
      otherCount: Number(k.otherCount || 0),
      avgDiscount: Number(k.avgDiscount || 0),
      distinctTickets: Number(k.distinctTickets || 0),
      netSales: k.netSales !== null && k.netSales !== undefined ? Number(k.netSales) : null,
      cacheDiscountsTotal: k.cacheDiscountsTotal !== null && k.cacheDiscountsTotal !== undefined ? Number(k.cacheDiscountsTotal) : null,
      pctOfNetSales: k.pctOfNetSales !== null && k.pctOfNetSales !== undefined ? Number(k.pctOfNetSales) : null,
      varianceVsCache: k.varianceVsCache !== null && k.varianceVsCache !== undefined ? Number(k.varianceVsCache) : null,
    },
    byReason: Array.isArray(raw?.byReason)
      ? raw.byReason.map((r: any) => ({
          name: String(r?.name || ''),
          count: Number(r?.count || 0),
          amount: Number(r?.amount || 0),
          avgAmount: Number(r?.avgAmount || 0),
          pctShare: Number(r?.pctShare || 0),
        }))
      : [],
    byStore,
    byCashier,
    dailyTrend: Array.isArray(raw?.dailyTrend)
      ? raw.dailyTrend.map((d: any) => ({
          date: String(d?.date || ''),
          amount: Number(d?.amount || 0),
          count: Number(d?.count || 0),
          netSales: d?.netSales !== null && d?.netSales !== undefined ? Number(d.netSales) : null,
        }))
      : [],
    availableReasons: Array.isArray(raw?.availableReasons)
      ? raw.availableReasons.map((r: any) => ({
          name: String(r?.name || ''),
          count: Number(r?.count || 0),
        }))
      : [],
  }
}

function normalizeDoublePayload(raw: any): { totalCount: number; tickets: any[] } {
  return {
    totalCount: Number(raw?.totalCount || 0),
    tickets: Array.isArray(raw?.tickets)
      ? raw.tickets.map((t: any) => ({
          ticketKey: String(t?.ticketKey || ''),
          orderId: String(t?.orderId || 'N/A'),
          checkId: String(t?.checkId || 'N/A'),
          checkGuid: t?.checkGuid ? String(t.checkGuid) : null,
          storeId: String(t?.storeId || ''),
          storeName: formatStoreDisplayName(t?.storeName || t?.storeId || ''),
          businessDate: String(t?.businessDate || ''),
          openedDate: t?.openedDate ? String(t.openedDate) : null,
          cashier: String(t?.cashier || 'Autoservicio / Sistema'),
          discountTypes: Array.isArray(t?.discountTypes) ? t.discountTypes.map(String) : [],
          discounts: Array.isArray(t?.discounts)
            ? t.discounts.map((d: any) => ({
                name: String(d?.name || ''),
                amount: Number(d?.amount || 0),
                approverName: d?.approverName ? String(d.approverName) : null,
                scope: d?.scope ? String(d.scope) : null,
              }))
            : [],
          totalAmount: Number(t?.totalAmount || 0),
          checkRealDiscount:
            t?.checkRealDiscount !== null && t?.checkRealDiscount !== undefined ? Number(t.checkRealDiscount) : null,
          checkGrossSubtotal:
            t?.checkGrossSubtotal !== null && t?.checkGrossSubtotal !== undefined ? Number(t.checkGrossSubtotal) : null,
          verificationStatus: t?.verificationStatus === 'VERIFIED_DB' ? 'VERIFIED_DB' : 'LEGACY_AUDIT',
          sameAmountWarning: Boolean(t?.sameAmountWarning),
          severity: t?.severity === 'HIGH' || t?.severity === 'MEDIUM' ? t.severity : 'LOW',
        }))
      : [],
  }
}

function normalizeRadarPayload(raw: any): { entries: any[] } {
  return {
    entries: Array.isArray(raw?.entries)
      ? raw.entries.map((e: any) => ({
          cashier: String(e?.cashier || 'Autoservicio / Sistema'),
          highestStoreId: String(e?.highestStoreId || ''),
          highestStore: formatStoreDisplayName(e?.highestStore || ''),
          stores: sortStoresAlphabetically(
            Array.isArray(e?.stores) ? e.stores.map((st: string) => formatStoreDisplayName(st)).filter(Boolean) : []
          ),
          totalCount: Number(e?.totalCount || 0),
          totalAmount: Number(e?.totalAmount || 0),
          riskScore: Number(e?.riskScore || 0),
          riskLevel: e?.riskLevel === 'HIGH' || e?.riskLevel === 'MEDIUM' ? e.riskLevel : 'WATCH',
          breakdown: {
            firstResponder: Number(e?.breakdown?.firstResponder || 0),
            employee: Number(e?.breakdown?.employee || 0),
            senior: Number(e?.breakdown?.senior || 0),
            compManual: Number(e?.breakdown?.compManual || 0),
          },
          breakdownAmounts: {
            firstResponder: Number(e?.breakdownAmounts?.firstResponder || 0),
            employee: Number(e?.breakdownAmounts?.employee || 0),
            senior: Number(e?.breakdownAmounts?.senior || 0),
            compManual: Number(e?.breakdownAmounts?.compManual || 0),
          },
        }))
      : [],
  }
}

function applyFocusFilterToQuery(query: any, focus: string): any {
  const f = focus.trim().toLowerCase()
  if (!f || f === 'all') return query
  if (f === 'senior') return query.ilike('discount_name', '%senior%')
  if (f === 'employee') {
    return query.or(
      'discount_name.ilike.%employee%,discount_name.ilike.%empleado%,discount_name.ilike.%staff%,discount_name.ilike.%team member%'
    )
  }
  if (f === 'first_responder') {
    return query.or(
      'discount_name.ilike.%first responder%,discount_name.ilike.%police%,discount_name.ilike.%fire%'
    )
  }
  return query.ilike('discount_name', escapeIlikeTerm(focus.trim()))
}

function applySearchFilterToQuery(query: any, search: string | null): any {
  if (!search) return query
  const escaped = sanitizePostgrestOrTerm(search)
  if (!escaped) return query
  return query.or(
    `discount_name.ilike.%${escaped}%,approver_name.ilike.%${escaped}%,server_name.ilike.%${escaped}%,check_id.ilike.%${escaped}%,order_id.ilike.%${escaped}%`
  )
}

function mapTransactionRow(row: any) {
  return {
    id: String(row.id),
    storeId: String(row.store_id || ''),
    storeName: formatStoreDisplayName(row.store_name || row.store_id || ''),
    businessDate: String(row.business_date || ''),
    openedDate: row.opened_date ? String(row.opened_date) : null,
    discountName: String(row.discount_name || ''),
    discountAmount: Number(row.discount_amount || 0),
    approverName: row.approver_name ? String(row.approver_name) : null,
    serverName: row.server_name ? String(row.server_name) : null,
    orderId: row.order_id ? String(row.order_id) : null,
    checkId: row.check_id ? String(row.check_id) : null,
    checkGuid: row.check_guid ? String(row.check_guid) : null,
    discountScope: row.discount_scope ? String(row.discount_scope) : null,
    checkRealDiscount:
      row.check_real_discount !== null && row.check_real_discount !== undefined ? Number(row.check_real_discount) : null,
  }
}

export async function GET(request: NextRequest) {
  const auth = await verifyStaffAuth(request, {
    allowedRoles: [...DISCOUNT_AUDIT_ALLOWED_ROLES],
    allowCron: false,
  })
  if (!auth.authorized) {
    return auth.response || NextResponse.json({ error: auth.error || 'No autorizado' }, { status: auth.status || 401, headers: NO_STORE_HEADERS })
  }

  try {
    const sp = request.nextUrl.searchParams
    const rawMode = (sp.get('mode') || 'summary').trim().toLowerCase()
    const validModes: AuditMode[] = ['summary', 'double', 'radar', 'transactions', 'export']
    if (!validModes.includes(rawMode as AuditMode)) {
      return NextResponse.json({ error: `Modo inválido: ${rawMode}` }, { status: 400, headers: NO_STORE_HEADERS })
    }
    const mode = rawMode as AuditMode

    const todayLa = getCaliforniaBusinessDate()
    const startDate = (sp.get('startDate') || todayLa).trim()
    const endDate = (sp.get('endDate') || startDate).trim()
    const rawStoreId = (sp.get('storeId') || 'all').trim()
    const focus = sanitizeFocus(sp.get('focus'))
    const search = sanitizeSearch(sp.get('search'))

    const access = await resolveFoodCostAccess({
      supabase: supabaseAdmin,
      authUser: auth.user ?? null,
      rawStoreId,
      allowedRoles: DISCOUNT_AUDIT_ALLOWED_ROLES,
      resourceLabel: 'la Auditoría de Descuentos',
    })
    if (!access.ok) {
      return NextResponse.json({ error: access.error }, { status: access.status, headers: NO_STORE_HEADERS })
    }

    const allowedStoresClean = sortStoresAlphabetically(
      access.scopedStores.map((s) => ({ id: s.external_id, name: formatStoreDisplayName(s.name) })),
      (s) => s.name
    )

    // Determinar arreglo de Toast GUIDs (`p_store_ids`) para SQL RPC / consultas
    let targetStoreIds: string[] | null = null
    if (access.resolvedStore) {
      targetStoreIds = [access.resolvedStore.external_id]
    } else if (access.accessScope !== 'chain') {
      targetStoreIds = access.allowedExternalIds || []
    }

    // Si es alcance zona/tienda y quedó sin external_ids válidos, retornar vacío seguro
    if (Array.isArray(targetStoreIds) && targetStoreIds.length === 0) {
      return NextResponse.json(
        { error: 'Sin sucursales Toast asignadas para tu perfil.' },
        { status: 403, headers: NO_STORE_HEADERS }
      )
    }

    const storeScopeKey = targetStoreIds ? targetStoreIds.slice().sort().join(',') : 'all'

    // ─── MODE: RADAR (ventana exacta 7..31 días) ─────────────────────────────
    if (mode === 'radar') {
      if (parseYmdUtcMs(endDate) === null) {
        return NextResponse.json({ error: 'Formato de endDate inválido (YYYY-MM-DD)' }, { status: 400, headers: NO_STORE_HEADERS })
      }
      const days = clampInt(sp.get('days'), 15, 7, 31)
      const minRisk = Math.max(0, Number(sp.get('minRisk') ?? 30) || 30)
      const limit = clampInt(sp.get('limit'), 25, 1, 100)
      const cacheKey = `radar|${access.cacheScopeKey}|${storeScopeKey}|${endDate}|${days}|${minRisk}|${limit}`

      const { data: rawRadar } = await runSingleFlight(cacheKey, async () => {
        const { data, error } = await supabaseAdmin.rpc('get_discount_risk_radar', {
          p_end_date: endDate,
          p_days: days,
          p_store_ids: targetStoreIds,
          p_min_risk: minRisk,
          p_limit: limit,
        })
        if (error) {
          throw new Error(`Error consultando Radar de Riesgo: ${error.message}`)
        }
        return data
      })

      const normalized = normalizeRadarPayload(rawRadar)
      return NextResponse.json(
        { ok: true, endDate, days, entries: normalized.entries },
        { headers: NO_STORE_HEADERS }
      )
    }

    // Validar rango de fechas para summary / double / transactions / export
    const days = diffDaysInclusive(startDate, endDate)
    if (days === null) {
      return NextResponse.json(
        { error: 'Rango de fechas inválido. Usa YYYY-MM-DD y verifica que startDate <= endDate.' },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    const maxAllowedDays = mode === 'transactions' || mode === 'export' ? MAX_TRANSACTIONS_DAYS : MAX_SUMMARY_DAYS
    if (days > maxAllowedDays) {
      return NextResponse.json(
        { error: `Rango máximo permitido para modo "${mode}": ${maxAllowedDays} días (solicitados: ${days}).` },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    // ─── MODE: SUMMARY ───────────────────────────────────────────────────────
    if (mode === 'summary') {
      const cacheKey = `summary|${access.cacheScopeKey}|${storeScopeKey}|${startDate}|${endDate}|${focus.toLowerCase()}|${(search || '').toLowerCase()}`
      const { data: rawSummary, cacheHit } = await runSingleFlight(cacheKey, async () => {
        const { data, error } = await supabaseAdmin.rpc('get_discount_audit_summary', {
          p_start: startDate,
          p_end: endDate,
          p_store_ids: targetStoreIds,
          p_focus: focus,
          p_search: search,
        })
        if (error) {
          throw new Error(`Error consultando resumen de descuentos: ${error.message}`)
        }
        return data
      })

      const normalized = normalizeSummaryPayload(rawSummary)
      return NextResponse.json(
        {
          ok: true,
          range: { startDate, endDate, days },
          scope: { mode: access.accessScope, allowedStores: allowedStoresClean },
          ...normalized,
          meta: {
            cacheHit,
            generatedAt: new Date().toISOString(),
            truncated: false,
          },
        },
        { headers: NO_STORE_HEADERS }
      )
    }

    // ─── MODE: DOUBLE DISCOUNTS ──────────────────────────────────────────────
    if (mode === 'double') {
      const limit = clampInt(sp.get('limit'), DEFAULT_TX_LIMIT, 1, MAX_TX_LIMIT)
      const offset = clampInt(sp.get('offset'), 0, 0, 10_000)
      const cacheKey = `double|${access.cacheScopeKey}|${storeScopeKey}|${startDate}|${endDate}|${focus.toLowerCase()}|${(search || '').toLowerCase()}|${limit}|${offset}`

      const { data: rawDouble } = await runSingleFlight(cacheKey, async () => {
        const { data, error } = await supabaseAdmin.rpc('get_discount_double_tickets', {
          p_start: startDate,
          p_end: endDate,
          p_store_ids: targetStoreIds,
          p_focus: focus,
          p_search: search,
          p_limit: limit,
          p_offset: offset,
        })
        if (error) {
          throw new Error(`Error consultando dobles descuentos: ${error.message}`)
        }
        return data
      })

      const normalized = normalizeDoublePayload(rawDouble)
      return NextResponse.json(
        {
          ok: true,
          range: { startDate, endDate, days },
          totalCount: normalized.totalCount,
          tickets: normalized.tickets,
        },
        { headers: NO_STORE_HEADERS }
      )
    }

    // ─── MODE: TRANSACTIONS (Keyset pagination determinista) ─────────────────
    if (mode === 'transactions') {
      const limit = clampInt(sp.get('limit'), DEFAULT_TX_LIMIT, 1, MAX_TX_LIMIT)
      const cursorDate = (sp.get('cursorDate') || '').trim()
      const cursorId = (sp.get('cursorId') || '').trim()
      const sortByRaw = (sp.get('sortBy') || 'date').trim().toLowerCase()
      const sortDirAsc = (sp.get('sortDir') || 'desc').trim().toLowerCase() === 'asc'

      if (cursorDate && parseYmdUtcMs(cursorDate) === null) {
        return NextResponse.json({ error: 'cursorDate inválido' }, { status: 400, headers: NO_STORE_HEADERS })
      }
      if (cursorId && !STRICT_UUID_RE.test(cursorId)) {
        return NextResponse.json({ error: 'cursorId inválido' }, { status: 400, headers: NO_STORE_HEADERS })
      }

      // Allow-list estricto de ordenamiento
      const orderColumn =
        sortByRaw === 'amount'
          ? 'discount_amount'
          : sortByRaw === 'store'
            ? 'store_name'
            : sortByRaw === 'reason'
              ? 'discount_name'
              : sortByRaw === 'cashier'
                ? 'approver_name'
                : 'business_date'

      let query = supabaseAdmin
        .from('sales_discounts_log')
        .select(TX_SCALAR_COLUMNS)
        .gte('business_date', startDate)
        .lte('business_date', endDate)

      if (targetStoreIds) {
        query = query.in('store_id', targetStoreIds)
      }
      query = applyFocusFilterToQuery(query, focus)
      query = applySearchFilterToQuery(query, search)

      // Keyset cursor sobre el índice (business_date DESC, id DESC) cuando ordena por fecha;
      // para otros ordenamientos, offset acotado (<= 1,000) evita dead-ends de paginación.
      const MAX_NON_DATE_OFFSET = 1_000
      const nonDateOffset = orderColumn !== 'business_date'
        ? clampInt(sp.get('offset'), 0, 0, MAX_NON_DATE_OFFSET)
        : 0

      if (orderColumn === 'business_date' && cursorDate && cursorId) {
        if (sortDirAsc) {
          query = query.or(`business_date.gt.${cursorDate},and(business_date.eq.${cursorDate},id.gt.${cursorId})`)
        } else {
          query = query.or(`business_date.lt.${cursorDate},and(business_date.eq.${cursorDate},id.lt.${cursorId})`)
        }
      }

      const orderedQuery = query
        .order(orderColumn, { ascending: sortDirAsc })
        .order('id', { ascending: sortDirAsc })

      const { data, error } = orderColumn === 'business_date'
        ? await orderedQuery.limit(limit + 1)
        : await orderedQuery.range(nonDateOffset, nonDateOffset + limit)

      if (error) {
        throw new Error(`Error consultando transacciones de descuentos: ${error.message}`)
      }

      const rows = Array.isArray(data) ? data : []
      const rawHasMore = rows.length > limit
      const pageRows = rawHasMore ? rows.slice(0, limit) : rows
      const items = pageRows.map(mapTransactionRow)
      const last = items[items.length - 1]
      const nextCursor = rawHasMore && last && orderColumn === 'business_date'
        ? { date: last.businessDate, id: last.id }
        : null
      const candidateNextOffset = nonDateOffset + pageRows.length
      const nextOffset =
        rawHasMore && orderColumn !== 'business_date' && candidateNextOffset < MAX_NON_DATE_OFFSET
          ? candidateNextOffset
          : null
      const hasMore = orderColumn === 'business_date' ? Boolean(nextCursor) : nextOffset !== null

      return NextResponse.json(
        {
          ok: true,
          range: { startDate, endDate, days },
          items,
          nextCursor,
          nextOffset,
          hasMore,
        },
        { headers: NO_STORE_HEADERS }
      )
    }

    // ─── MODE: EXPORT (CSV UTF-8 BOM, formula-injection safe, max 5,000 rows) ─
    const exportTypeRaw = (sp.get('exportType') || 'transactions').trim().toLowerCase()
    const validExports: ExportType[] = ['transactions', 'double', 'reasons', 'cashiers']
    const exportType: ExportType = validExports.includes(exportTypeRaw as ExportType)
      ? (exportTypeRaw as ExportType)
      : 'transactions'

    let csv = ''
    let fileSuffix: string = exportType

    if (exportType === 'transactions') {
      const collected: any[] = []
      let cursorDate: string | null = null
      let cursorId: string | null = null
      for (let page = 0; page < EXPORT_MAX_PAGES && collected.length < MAX_EXPORT_ROWS; page++) {
        let query = supabaseAdmin
          .from('sales_discounts_log')
          .select(TX_SCALAR_COLUMNS)
          .gte('business_date', startDate)
          .lte('business_date', endDate)

        if (targetStoreIds) {
          query = query.in('store_id', targetStoreIds)
        }
        query = applyFocusFilterToQuery(query, focus)
        query = applySearchFilterToQuery(query, search)

        if (cursorDate && cursorId) {
          query = query.or(`business_date.lt.${cursorDate},and(business_date.eq.${cursorDate},id.lt.${cursorId})`)
        }

        const take = Math.min(EXPORT_PAGE_SIZE, MAX_EXPORT_ROWS - collected.length)
        const { data, error } = await query
          .order('business_date', { ascending: false })
          .order('id', { ascending: false })
          .limit(take)

        if (error) throw new Error(`Error exportando transacciones: ${error.message}`)
        if (!data || data.length === 0) break

        collected.push(...data)
        const tail = data[data.length - 1]
        cursorDate = String(tail.business_date || '')
        cursorId = String(tail.id || '')
        if (data.length < take || !cursorDate || !cursorId) break
      }

      csv = buildCsvDocument(
        [
          'Business Date',
          'Opened At (ISO)',
          'Store',
          'Discount Name',
          'Amount (USD)',
          'Scope',
          'Approver',
          'Server',
          'Check #',
          'Order GUID',
          'Check Real Discount (USD)',
        ],
        collected.map((r) => [
          r.business_date,
          r.opened_date || '',
          formatStoreDisplayName(r.store_name || r.store_id || ''),
          r.discount_name || '',
          Number(r.discount_amount || 0).toFixed(2),
          r.discount_scope || '',
          r.approver_name || '',
          r.server_name || '',
          r.check_id || '',
          r.order_id || '',
          r.check_real_discount !== null && r.check_real_discount !== undefined
            ? Number(r.check_real_discount).toFixed(2)
            : '',
        ])
      )
    } else if (exportType === 'double') {
      const { data, error } = await supabaseAdmin.rpc('get_discount_double_tickets', {
        p_start: startDate,
        p_end: endDate,
        p_store_ids: targetStoreIds,
        p_focus: focus,
        p_search: search,
        p_limit: 200,
        p_offset: 0,
      })
      if (error) throw new Error(`Error exportando dobles descuentos: ${error.message}`)
      const normalized = normalizeDoublePayload(data)
      fileSuffix = 'double-discounts'
      csv = buildCsvDocument(
        [
          'Business Date',
          'Store',
          'Check #',
          'Order GUID',
          'Cashier',
          'Severity',
          'Verification Status',
          'Same Amount Warning',
          'Discount Types',
          'Total Discounts (USD)',
          'Check Real Discount (USD)',
        ],
        normalized.tickets.map((t) => [
          t.businessDate,
          t.storeName,
          t.checkId,
          t.orderId,
          t.cashier,
          t.severity,
          t.verificationStatus,
          t.sameAmountWarning ? 'YES' : 'NO',
          t.discounts.map((d: any) => `${d.name}: $${Number(d.amount).toFixed(2)}`).join(' | '),
          Number(t.totalAmount || 0).toFixed(2),
          t.checkRealDiscount !== null ? Number(t.checkRealDiscount).toFixed(2) : '',
        ])
      )
    } else {
      const { data, error } = await supabaseAdmin.rpc('get_discount_audit_summary', {
        p_start: startDate,
        p_end: endDate,
        p_store_ids: targetStoreIds,
        p_focus: focus,
        p_search: search,
      })
      if (error) throw new Error(`Error exportando resumen: ${error.message}`)
      const normalized = normalizeSummaryPayload(data)
      if (exportType === 'reasons') {
        csv = buildCsvDocument(
          ['Discount Reason', 'Count', 'Total Amount (USD)', 'Average (USD)', 'Share (%)'],
          normalized.byReason.map((r: any) => [
            r.name,
            r.count,
            Number(r.amount || 0).toFixed(2),
            Number(r.avgAmount || 0).toFixed(2),
            Number(r.pctShare || 0).toFixed(2),
          ])
        )
      } else {
        csv = buildCsvDocument(
          ['Cashier / Approver', 'Stores', 'Total Count', 'Total Amount (USD)', 'Focus Count', 'Focus Amount (USD)', 'Top Discount'],
          normalized.byCashier.map((c: any) => [
            c.name,
            c.stores.join(' / '),
            c.totalCount,
            Number(c.totalAmount || 0).toFixed(2),
            c.focusCount,
            Number(c.focusAmount || 0).toFixed(2),
            c.topDiscount,
          ])
        )
      }
    }

    const filename = `tacos-gavilan-discounts-${fileSuffix}-${startDate}_to_${endDate}.csv`
    return new NextResponse(csv, {
      status: 200,
      headers: {
        ...NO_STORE_HEADERS,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    })
  } catch (err: any) {
    const message = err instanceof Error ? err.message : 'Error consultando auditoría de descuentos'
    console.error('[api/discounts/audit] Error:', message.slice(0, 300))
    return NextResponse.json({ error: message }, { status: 500, headers: NO_STORE_HEADERS })
  }
}
