/**
 * @module api/admin/devices
 * @description API administrativa de consulta para el módulo Dispositivos (`/admin/dispositivos`).
 *              Devuelve KPIs agregados vía RPC PostgreSQL (`get_device_telemetry_summary`), directorio
 *              paginado de dispositivos registrados (`system_devices`), bitácora cronológica de
 *              ingresos (`device_access_logs`) y resumen agrupado por usuario.
 *
 * @businessRules
 * - Acceso exclusivo para administradores activos (`requireActiveAdmin`).
 * - Cero `SELECT *`: proyección estricta de columnas escalares y JSONB acotados.
 * - Rango de fechas acotado (`maxDays <= 366`), paginación acotada (`limit <= 100`, `page <= 200`)
 *   y sanitización estricta de búsqueda contra inyección de filtros PostgREST.
 * - Ventana en línea configurable (`1..60` min, por defecto `10` min).
 *
 * @dataFlow
 * - UI `/admin/dispositivos` -> GET `/api/admin/devices` -> `requireActiveAdmin` ->
 *   RPC `get_device_telemetry_summary` + queries paginadas `system_devices` / `device_access_logs`.
 *
 * @notes
 * - [2026-12-01] Corregidos `clampInt` (guard para `null`/`undefined`/vacío antes de `Number()`) y
 *   el corte `status=today` usando `getBusinessDayStartMs` (DST-safe para PST/PDT en California).
 * - [2026-12-02] Agregados campos de revocación/bloqueo (`force_logout_after`, `is_blocked`,
 *   `blocked_reason`, `revoked_by_email`, `revoked_at`) y filtro `accessFilter`
 *   (`staff_auth` | `public_kiosk` | `blocked_revoked`).
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { requireActiveAdmin } from '@/lib/remote-control-server'
import {
  getBusinessDayStartMs,
  getCaliforniaBusinessDate,
  getCaliforniaShift,
} from '@/lib/business-date'
import {
  DEVICE_ONLINE_WINDOW_MS,
  isDeviceRevocationPending,
  isTrackedDeviceOnline,
  type DeviceAccessLogRow,
  type DeviceTelemetrySummary,
  type DeviceTrustStatus,
  type KnownDeviceUser,
  type SystemDeviceRow,
} from '@/lib/device-telemetry'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }

const SYSTEM_DEVICES_SELECT = [
  'id',
  'device_uid',
  'fingerprint_hash',
  'custom_label',
  'trust_status',
  'admin_notes',
  'device_category',
  'surface_type',
  'app_mode',
  'device_brand',
  'device_model',
  'os_name',
  'os_version',
  'browser_name',
  'browser_version',
  'cpu_architecture',
  'cpu_cores',
  'device_memory_gb',
  'gpu_renderer',
  'screen_resolution',
  'viewport_size',
  'pixel_ratio',
  'orientation',
  'color_depth',
  'color_scheme',
  'max_touch_points',
  'battery_pct',
  'battery_charging',
  'network_type',
  'network_downlink_mbps',
  'network_rtt_ms',
  'device_language',
  'app_language',
  'timezone',
  'user_agent',
  'last_ip',
  'geo_city',
  'geo_region',
  'geo_country',
  'geo_latitude',
  'geo_longitude',
  'last_user_id',
  'last_user_email',
  'last_user_name',
  'last_user_role',
  'last_user_type',
  'last_store_id',
  'last_store_code',
  'last_store_name',
  'last_path',
  'first_seen_at',
  'last_seen_at',
  'last_login_at',
  'total_sessions',
  'total_logins',
  'known_users',
  'extra_specs',
  'force_logout_after',
  'is_blocked',
  'blocked_reason',
  'revoked_by_email',
  'revoked_at',
  'created_at',
  'updated_at',
].join(', ')

const ACCESS_LOGS_SELECT = [
  'id',
  'device_id',
  'device_uid',
  'session_key',
  'event_type',
  'connected_at',
  'last_active_at',
  'business_date',
  'shift_period',
  'user_id',
  'user_email',
  'user_name',
  'user_role',
  'user_type',
  'store_id',
  'store_code',
  'store_name',
  'surface_type',
  'app_mode',
  'entry_path',
  'last_path',
  'pages_visited',
  'recent_paths',
  'ip_address',
  'geo_city',
  'geo_region',
  'geo_country',
  'device_category',
  'device_brand',
  'device_model',
  'os_name',
  'os_version',
  'browser_name',
  'browser_version',
  'screen_resolution',
  'battery_pct',
  'network_type',
  'timezone',
  'device_language',
  'referrer',
  'user_agent',
  'created_at',
].join(', ')

const DATE_ISO_RE = /^\d{4}-\d{2}-\d{2}$/

function sanitizeSearchTerm(raw: string | null): string {
  if (!raw) return ''
  return raw
    .replace(/[,()*%\\'"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
}

function clampInt(
  raw: string | null | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (raw === null || raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function addDaysToIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays))
  return dt.toISOString().slice(0, 10)
}

function daysBetweenIso(startIso: string, endIso: string): number {
  const a = Date.parse(`${startIso}T00:00:00Z`)
  const b = Date.parse(`${endIso}T00:00:00Z`)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 999
  return Math.round((b - a) / 86_400_000) + 1
}

function getErrorMessage(err: unknown): string | null {
  if (err instanceof Error && err.message) return err.message
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = (err as { message?: unknown }).message
    if (typeof msg === 'string' && msg.trim()) return msg
  }
  return null
}

interface UserViewDeviceRow {
  id: string
  device_uid: string
  custom_label: string | null
  trust_status: string | null
  device_category: string | null
  surface_type: string | null
  last_path: string | null
  device_brand: string | null
  device_model: string | null
  os_name: string | null
  os_version: string | null
  browser_name: string | null
  last_ip: string | null
  geo_city: string | null
  last_user_id: string | null
  last_user_email: string | null
  last_user_name: string | null
  last_user_role: string | null
  last_user_type: string | null
  last_store_code: string | null
  last_store_name: string | null
  last_seen_at: string
  last_login_at: string | null
  total_sessions: number | null
  total_logins: number | null
  known_users: KnownDeviceUser[] | null
  force_logout_after: string | null
  is_blocked: boolean | null
  blocked_reason: string | null
  revoked_by_email: string | null
  revoked_at: string | null
}

export interface UserDevicesSummaryItem {
  userKey: string
  userId: string | null
  email: string | null
  name: string
  role: string | null
  userType: string
  storeName: string | null
  storeCode: string | null
  deviceCount: number
  onlineDeviceCount: number
  totalLogins: number
  totalSessions: number
  lastSeenAt: string
  lastLoginAt: string | null
  cities: string[]
  ips: string[]
  devices: Array<{
    id: string
    device_uid: string
    custom_label: string | null
    trust_status: string
    device_category: string
    device_brand: string | null
    device_model: string | null
    os_name: string | null
    os_version: string | null
    browser_name: string | null
    last_seen_at: string
    last_ip: string | null
    geo_city: string | null
    is_online: boolean
    is_blocked: boolean
    force_logout_after: string | null
    last_login_at: string | null
    surface_type: string | null
    last_path: string | null
  }>
}

export async function GET(request: Request) {
  const auth = await requireActiveAdmin(request)
  if (!auth.authorized) {
    return auth.response!
  }

  try {
    const { searchParams } = new URL(request.url)
    const view = (searchParams.get('view') || 'devices').trim().toLowerCase()
    const days = clampInt(searchParams.get('days'), 30, 1, 366)
    const page = clampInt(searchParams.get('page'), 1, 1, 200)
    const limit = clampInt(searchParams.get('limit'), 50, 1, 100)
    const search = sanitizeSearchTerm(searchParams.get('search'))
    const statusFilter = (searchParams.get('status') || 'all').trim().toLowerCase()
    const categoryFilter = (searchParams.get('category') || 'all').trim().toLowerCase()
    const surfaceFilter = (searchParams.get('surface') || 'all').trim().toLowerCase()
    const storeFilter = (searchParams.get('store') || 'all').trim().toUpperCase()
    const trustFilter = (searchParams.get('trust') || 'all').trim().toLowerCase()
    const accessFilter = (searchParams.get('accessFilter') || 'all').trim().toLowerCase()
    const eventFilter = (searchParams.get('eventType') || 'all').trim().toLowerCase()
    const shiftFilter = (searchParams.get('shift') || 'all').trim().toUpperCase()
    const includeSummary = searchParams.get('includeSummary') !== '0'

    const nowMs = Date.now()
    const todayBDate = getCaliforniaBusinessDate(new Date(nowMs))
    const currentShift = getCaliforniaShift(new Date(nowMs))
    const onlineCutoffIso = new Date(nowMs - DEVICE_ONLINE_WINDOW_MS).toISOString()

    // Date range validation (maxDays <= 366)
    const rawStart = (searchParams.get('startDate') || '').trim()
    const rawEnd = (searchParams.get('endDate') || '').trim()
    const endDate = DATE_ISO_RE.test(rawEnd) ? rawEnd : todayBDate
    let startDate = DATE_ISO_RE.test(rawStart)
      ? rawStart
      : addDaysToIsoDate(endDate, -(days - 1))

    if (startDate > endDate) {
      startDate = endDate
    }
    if (daysBetweenIso(startDate, endDate) > 366) {
      startDate = addDaysToIsoDate(endDate, -365)
    }

    // 1. Summary RPC (fast SQL aggregation)
    let summary: DeviceTelemetrySummary | null = null
    if (includeSummary || view === 'summary') {
      const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc(
        'get_device_telemetry_summary',
        { p_days: days, p_online_minutes: 10 }
      )
      if (rpcErr) throw rpcErr
      summary = (rpcData as DeviceTelemetrySummary | null) ?? null
    }

    if (view === 'summary') {
      return NextResponse.json(
        {
          success: true,
          businessDate: todayBDate,
          shiftPeriod: currentShift,
          serverTimeIso: new Date(nowMs).toISOString(),
          summary,
        },
        { headers: NO_STORE_HEADERS }
      )
    }

    // 2. View: Devices Registry
    if (view === 'devices') {
      let query = supabaseAdmin
        .from('system_devices')
        .select(SYSTEM_DEVICES_SELECT, { count: 'exact' })

      if (statusFilter === 'online') {
        query = query.gte('last_seen_at', onlineCutoffIso)
      } else if (statusFilter === 'offline') {
        query = query.lt('last_seen_at', onlineCutoffIso)
      } else if (statusFilter === 'today') {
        const businessDayStartIso = new Date(getBusinessDayStartMs(new Date(nowMs))).toISOString()
        query = query.gte('last_seen_at', businessDayStartIso)
      }

      if (categoryFilter && categoryFilter !== 'all') {
        query = query.eq('device_category', categoryFilter)
      }
      if (surfaceFilter && surfaceFilter !== 'all') {
        query = query.eq('surface_type', surfaceFilter)
      }
      if (trustFilter && trustFilter !== 'all') {
        query = query.eq('trust_status', trustFilter)
      }
      if (accessFilter === 'staff_auth') {
        query = query
          .not('last_user_email', 'is', null)
          .neq('last_user_email', '')
          .neq('last_user_type', 'customer')
      } else if (accessFilter === 'public_kiosk') {
        query = query.or('last_user_email.is.null,last_user_email.eq.,last_user_type.eq.customer')
      } else if (accessFilter === 'blocked_revoked') {
        query = query.or('is_blocked.eq.true,force_logout_after.not.is.null')
      }
      if (storeFilter && storeFilter !== 'ALL') {
        if (storeFilter === 'UNASSIGNED') {
          query = query.is('last_store_code', null)
        } else {
          query = query.eq('last_store_code', storeFilter)
        }
      }
      if (days < 366 && statusFilter !== 'online' && statusFilter !== 'today' && searchParams.get('rangeMode') !== 'all') {
        const rangeCutoff = new Date(nowMs - days * 86_400_000).toISOString()
        query = query.gte('last_seen_at', rangeCutoff)
      }

      if (search) {
        const pat = `%${search}%`
        query = query.or(
          [
            `custom_label.ilike.${pat}`,
            `last_user_name.ilike.${pat}`,
            `last_user_email.ilike.${pat}`,
            `device_brand.ilike.${pat}`,
            `device_model.ilike.${pat}`,
            `os_name.ilike.${pat}`,
            `browser_name.ilike.${pat}`,
            `last_ip.ilike.${pat}`,
            `geo_city.ilike.${pat}`,
            `last_store_name.ilike.${pat}`,
            `last_path.ilike.${pat}`,
            `device_uid.ilike.${pat}`,
          ].join(',')
        )
      }

      const fromIdx = (page - 1) * limit
      const toIdx = fromIdx + limit - 1

      let enriched: SystemDeviceRow[] = []
      let totalCount = 0

      if (accessFilter === 'blocked_revoked') {
        // Filtrar en JS `is_blocked || isDeviceRevocationPending(row)` para que los equipos que ya
        // re-iniciaron sesión después de `force_logout_after` no queden atrapados para siempre.
        const { data: candidateRows, error: devErr } = await query
          .order('last_seen_at', { ascending: false })
          .limit(500)

        if (devErr) throw devErr

        const activeRestricted = ((candidateRows || []) as unknown as SystemDeviceRow[]).filter(
          (row) => row.is_blocked === true || isDeviceRevocationPending(row)
        )
        totalCount = activeRestricted.length
        enriched = activeRestricted.slice(fromIdx, toIdx + 1).map((row) => ({
          ...row,
          is_online: isTrackedDeviceOnline(row.last_seen_at, nowMs),
        }))
      } else {
        const { data: rows, error: devErr, count } = await query
          .order('last_seen_at', { ascending: false })
          .range(fromIdx, toIdx)

        if (devErr) throw devErr

        enriched = ((rows || []) as unknown as SystemDeviceRow[]).map((row) => ({
          ...row,
          is_online: isTrackedDeviceOnline(row.last_seen_at, nowMs),
        }))
        totalCount = count ?? enriched.length
      }

      return NextResponse.json(
        {
          success: true,
          businessDate: todayBDate,
          shiftPeriod: currentShift,
          serverTimeIso: new Date(nowMs).toISOString(),
          summary,
          devices: enriched,
          pagination: {
            page,
            limit,
            total: totalCount,
            totalPages: Math.max(1, Math.ceil(totalCount / limit)),
          },
        },
        { headers: NO_STORE_HEADERS }
      )
    }

    // 3. View: Access Logs (Chronological History)
    if (view === 'logs') {
      let query = supabaseAdmin
        .from('device_access_logs')
        .select(ACCESS_LOGS_SELECT, { count: 'exact' })
        .gte('business_date', startDate)
        .lte('business_date', endDate)

      if (eventFilter && eventFilter !== 'all') {
        if (eventFilter === 'logins_only') {
          query = query.in('event_type', [
            'login_password',
            'login_google_sso',
            'login_employee',
            'login_mobile_otp',
          ])
        } else {
          query = query.eq('event_type', eventFilter)
        }
      }
      if (shiftFilter === 'AM' || shiftFilter === 'PM') {
        query = query.eq('shift_period', shiftFilter)
      }
      if (categoryFilter && categoryFilter !== 'all') {
        query = query.eq('device_category', categoryFilter)
      }
      if (surfaceFilter && surfaceFilter !== 'all') {
        query = query.eq('surface_type', surfaceFilter)
      }
      if (storeFilter && storeFilter !== 'ALL') {
        if (storeFilter === 'UNASSIGNED') {
          query = query.is('store_code', null)
        } else {
          query = query.eq('store_code', storeFilter)
        }
      }

      if (search) {
        const pat = `%${search}%`
        query = query.or(
          [
            `user_name.ilike.${pat}`,
            `user_email.ilike.${pat}`,
            `device_brand.ilike.${pat}`,
            `device_model.ilike.${pat}`,
            `os_name.ilike.${pat}`,
            `browser_name.ilike.${pat}`,
            `ip_address.ilike.${pat}`,
            `geo_city.ilike.${pat}`,
            `store_name.ilike.${pat}`,
            `entry_path.ilike.${pat}`,
            `last_path.ilike.${pat}`,
            `device_uid.ilike.${pat}`,
          ].join(',')
        )
      }

      const fromIdx = (page - 1) * limit
      const toIdx = fromIdx + limit - 1

      const { data: logRows, error: logErr, count } = await query
        .order('connected_at', { ascending: false })
        .range(fromIdx, toIdx)

      if (logErr) throw logErr

      const logs = (logRows || []) as unknown as DeviceAccessLogRow[]

      // Enrich with device custom_label & trust_status (batched <= 100 IDs)
      const uniqueDeviceIds = Array.from(new Set(logs.map((l) => l.device_id).filter(Boolean)))
      const devMetaMap = new Map<
        string,
        { custom_label: string | null; trust_status: DeviceTrustStatus }
      >()
      if (uniqueDeviceIds.length > 0) {
        const { data: metaRows } = await supabaseAdmin
          .from('system_devices')
          .select('id, custom_label, trust_status')
          .in('id', uniqueDeviceIds.slice(0, 150))
        for (const m of metaRows || []) {
          devMetaMap.set(m.id, {
            custom_label: m.custom_label ?? null,
            trust_status: (m.trust_status as DeviceTrustStatus | null) ?? 'unverified',
          })
        }
      }

      const enrichedLogs = logs.map((l) => {
        const m = devMetaMap.get(l.device_id)
        return {
          ...l,
          custom_label: m?.custom_label ?? null,
          trust_status: m?.trust_status ?? null,
        }
      })

      return NextResponse.json(
        {
          success: true,
          businessDate: todayBDate,
          shiftPeriod: currentShift,
          serverTimeIso: new Date(nowMs).toISOString(),
          range: { startDate, endDate },
          summary,
          logs: enrichedLogs,
          pagination: {
            page,
            limit,
            total: count ?? enrichedLogs.length,
            totalPages: Math.max(1, Math.ceil((count ?? enrichedLogs.length) / limit)),
          },
        },
        { headers: NO_STORE_HEADERS }
      )
    }

    // 4. View: Grouped By User (who is connecting from which devices)
    if (view === 'users') {
      const USERS_PAGE_SIZE = 500
      const USERS_MAX_PAGES = 6
      const devRows: UserViewDeviceRow[] = []
      for (let pageIdx = 0; pageIdx < USERS_MAX_PAGES; pageIdx++) {
        const fromIdx = pageIdx * USERS_PAGE_SIZE
        const toIdx = fromIdx + USERS_PAGE_SIZE - 1
        const { data: pageRows, error: uDevErr } = await supabaseAdmin
          .from('system_devices')
          .select(
            'id, device_uid, custom_label, trust_status, device_category, surface_type, last_path, device_brand, device_model, os_name, os_version, browser_name, last_ip, geo_city, last_user_id, last_user_email, last_user_name, last_user_role, last_user_type, last_store_code, last_store_name, last_seen_at, last_login_at, total_sessions, total_logins, known_users, force_logout_after, is_blocked, blocked_reason, revoked_by_email, revoked_at'
          )
          .order('last_seen_at', { ascending: false })
          .order('id', { ascending: true })
          .range(fromIdx, toIdx)

        if (uDevErr) throw uDevErr
        if (!pageRows || pageRows.length === 0) break
        devRows.push(...(pageRows as unknown as UserViewDeviceRow[]))
        if (pageRows.length < USERS_PAGE_SIZE) break
      }

      const userMap = new Map<string, UserDevicesSummaryItem>()
      const addDeviceToUser = (
        key: string,
        u: {
          id: string | null
          email: string | null
          name: string
          role: string | null
          userType: string
          lastSeenAt: string
          loginsCount: number
        },
        dev: UserViewDeviceRow
      ) => {
        const online = isTrackedDeviceOnline(dev.last_seen_at, nowMs)
        let agg = userMap.get(key)
        if (!agg) {
          agg = {
            userKey: key,
            userId: u.id,
            email: u.email,
            name: u.name,
            role: u.role,
            userType: u.userType,
            storeName: dev.last_store_name || null,
            storeCode: dev.last_store_code || null,
            deviceCount: 0,
            onlineDeviceCount: 0,
            totalLogins: 0,
            totalSessions: 0,
            lastSeenAt: u.lastSeenAt || dev.last_seen_at,
            lastLoginAt: dev.last_login_at || null,
            cities: [],
            ips: [],
            devices: [],
          }
          userMap.set(key, agg)
        }

        if (!agg.devices.some((d) => d.id === dev.id)) {
          agg.devices.push({
            id: dev.id,
            device_uid: dev.device_uid,
            custom_label: dev.custom_label ?? null,
            trust_status: dev.trust_status ?? 'unverified',
            device_category: dev.device_category ?? 'unknown',
            device_brand: dev.device_brand ?? null,
            device_model: dev.device_model ?? null,
            os_name: dev.os_name ?? null,
            os_version: dev.os_version ?? null,
            browser_name: dev.browser_name ?? null,
            last_seen_at: dev.last_seen_at,
            last_ip: dev.last_ip ?? null,
            geo_city: dev.geo_city ?? null,
            is_online: online,
            is_blocked: dev.is_blocked === true,
            force_logout_after: dev.force_logout_after ?? null,
            last_login_at: dev.last_login_at ?? null,
            surface_type: dev.surface_type ?? null,
            last_path: dev.last_path ?? null,
          })
          agg.deviceCount = agg.devices.length
          if (online) agg.onlineDeviceCount += 1
          agg.totalSessions += Number(dev.total_sessions) || 0
        }
        agg.totalLogins += Math.max(0, Number(u.loginsCount) || 0)
        if (dev.geo_city && !agg.cities.includes(dev.geo_city) && agg.cities.length < 8) {
          agg.cities.push(dev.geo_city)
        }
        if (dev.last_ip && !agg.ips.includes(dev.last_ip) && agg.ips.length < 8) {
          agg.ips.push(dev.last_ip)
        }
        if (Date.parse(dev.last_seen_at || '') > Date.parse(agg.lastSeenAt || '')) {
          agg.lastSeenAt = dev.last_seen_at
          if (dev.last_store_name) agg.storeName = dev.last_store_name
          if (dev.last_store_code) agg.storeCode = dev.last_store_code
        }
        if (
          dev.last_login_at &&
          (!agg.lastLoginAt || Date.parse(dev.last_login_at) > Date.parse(agg.lastLoginAt))
        ) {
          agg.lastLoginAt = dev.last_login_at
        }
      }

      for (const dev of devRows || []) {
        const knownList = Array.isArray(dev.known_users) ? dev.known_users : []
        if (knownList.length > 0) {
          for (const ku of knownList) {
            if (!ku || (!ku.email && !ku.id)) continue
            const key = ku.email
              ? `email:${String(ku.email).toLowerCase()}`
              : `id:${String(ku.user_type || 'staff')}:${String(ku.id)}`
            addDeviceToUser(
              key,
              {
                id: ku.id ? String(ku.id) : null,
                email: ku.email ? String(ku.email).toLowerCase() : null,
                name: String(ku.name || ku.email || 'Usuario'),
                role: ku.role ? String(ku.role) : null,
                userType: String(ku.user_type || 'staff'),
                lastSeenAt: ku.last_seen_at || dev.last_seen_at,
                loginsCount: Number(ku.logins_count) || 0,
              },
              dev
            )
          }
        } else if (dev.last_user_email || dev.last_user_id) {
          const key = dev.last_user_email
            ? `email:${String(dev.last_user_email).toLowerCase()}`
            : `id:${String(dev.last_user_type || 'staff')}:${String(dev.last_user_id)}`
          addDeviceToUser(
            key,
            {
              id: dev.last_user_id ? String(dev.last_user_id) : null,
              email: dev.last_user_email ? String(dev.last_user_email).toLowerCase() : null,
              name: String(dev.last_user_name || dev.last_user_email || 'Usuario'),
              role: dev.last_user_role ? String(dev.last_user_role) : null,
              userType: String(dev.last_user_type || 'staff'),
              lastSeenAt: dev.last_seen_at,
              loginsCount: Number(dev.total_logins) || 0,
            },
            dev
          )
        }
      }

      let users = Array.from(userMap.values())
      if (storeFilter && storeFilter !== 'ALL') {
        users = users.filter((u) =>
          storeFilter === 'UNASSIGNED' ? !u.storeCode : u.storeCode === storeFilter
        )
      }
      if (search) {
        const needle = search.toLowerCase()
        users = users.filter((u) =>
          [
            u.name,
            u.email || '',
            u.role || '',
            u.storeName || '',
            ...u.cities,
            ...u.ips,
            ...u.devices.map((d) => `${d.custom_label || ''} ${d.device_brand || ''} ${d.device_model || ''}`),
          ]
            .join(' ')
            .toLowerCase()
            .includes(needle)
        )
      }

      users.sort((a, b) => Date.parse(b.lastSeenAt || '') - Date.parse(a.lastSeenAt || ''))

      return NextResponse.json(
        {
          success: true,
          businessDate: todayBDate,
          shiftPeriod: currentShift,
          serverTimeIso: new Date(nowMs).toISOString(),
          summary,
          users,
          totalUsers: users.length,
        },
        { headers: NO_STORE_HEADERS }
      )
    }

    return NextResponse.json(
      { success: false, error: 'Parámetro view inválido (devices | logs | users | summary)' },
      { status: 400, headers: NO_STORE_HEADERS }
    )
  } catch (err: unknown) {
    const errMsg = getErrorMessage(err)
    console.error('❌ [api/admin/devices] GET error:', errMsg || err)
    return NextResponse.json(
      { success: false, error: errMsg || 'Error consultando dispositivos' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}
