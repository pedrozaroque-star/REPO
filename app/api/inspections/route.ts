/**
 * @module app/api/inspections/route
 * @description Endpoint consolidado autenticado (`GET /api/inspections`) para listar,
 *              filtrar, paginar y resumir las inspecciones de supervisores de Tacos Gavilan
 *              sin truncamiento de 1,000 filas y sin descargar blobs JSONB `answers` en listados.
 *
 * @businessRules
 * - Acceso exclusivo para personal autorizado: `admin`, `supervisor`, `regional_manager`,
 *   `manager`, `gerente`, `general_manager`, `auditor`.
 * - Alcance territorial estricto:
 *   * `manager`/`gerente`/`general_manager`: estrictamente limitado a su sucursal (`store_id` / `store_scope`
 *     exacto; política *fail-closed*, jamás muestra tiendas ajenas).
 *   * `supervisor`: `scope=mine` (predeterminado) filtra sus tiendas asignadas en `stores.supervisor_id`;
 *     `scope=all` muestra las 15 sucursales activas.
 *   * `admin`/`regional_manager`/`auditor`: todas las 15 sucursales activas (excluyendo Bodega Central `id=99`).
 * - Valida rango de fechas con tope `maxDays <= 366` (protección Supabase `ci_small`).
 * - Día laboral `America/Los_Angeles`: 6:00 AM a 5:59 AM del día siguiente.
 * - Semáforo oficial: Verde >= 87%, Ámbar 70–86%, Rojo < 70%.
 *
 * @dataFlow
 * - `GET /api/inspections` -> `verifyStaffAuth` -> `resolveUserInspectionScope` -> paginación escalar
 *   determinista sobre `supervisor_inspections` (cero `SELECT *`, cero `answers`) -> conteo de comentarios
 *   para la página actual + `stats` exactos + `coverage` (15 tiendas) + `summary` (tiendas/supervisores).
 *
 * @notes
 * - `photos` se devuelve truncado a un máximo de 3 URLs de vista previa en la lista para reducir payload.
 * - `estatus_admin` nulo o vacío se trata consistentemente como `'pendiente'`, y `'cerrado'` cuenta como aprobado/cerrado.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import {
  INSPECTION_ALLOWED_VIEW_ROLES,
  addDaysIso,
  daysBetweenIso,
  getLaBusinessContext,
  isValidIsoDate,
  loadActiveStoresAndSupervisors,
  normalizeTextKey,
  parseDurationMinutes,
  resolveUserInspectionScope,
} from './_shared'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const MAX_RANGE_DAYS = 366
const DB_PAGE_SIZE = 1000
const DB_MAX_PAGES = 12
const MAX_CLIENT_PAGE_SIZE = 50

const LIST_SCALAR_COLUMNS = [
  'id',
  'store_id',
  'inspector_id',
  'supervisor_name',
  'inspection_date',
  'inspection_time',
  'start_time',
  'end_time',
  'duration',
  'shift',
  'overall_score',
  'service_score',
  'meat_score',
  'food_score',
  'tortilla_score',
  'cleaning_score',
  'log_score',
  'grooming_score',
  'equipment_score',
  'findings_count',
  'failed_items_count',
  'partial_items_count',
  'correction_status',
  'correction_notes',
  'correction_photos',
  'corrected_by',
  'corrected_at',
  'estatus_admin',
  'reviso_admin',
  'comentarios_admin',
  'fecha_revision_admin',
  'observaciones',
  'photos_count',
  'inspector_photo_url',
  'notificaciones_enviadas',
  'created_at',
  'updated_at',
].join(', ')

async function fetchAllMatchingScalarRows(buildQuery: (from: number, to: number) => PromiseLike<{ data: any[] | null; error: any }>): Promise<any[]> {
  const rows: any[] = []
  for (let page = 0; page < DB_MAX_PAGES; page++) {
    const from = page * DB_PAGE_SIZE
    const to = from + DB_PAGE_SIZE - 1
    const { data, error } = await buildQuery(from, to)
    if (error) throw error
    if (!data || data.length === 0) break
    rows.push(...data)
    if (data.length < DB_PAGE_SIZE) break
  }
  return rows
}

function normalizeAdminStatus(raw: unknown): string {
  const s = String(raw || '').trim().toLowerCase()
  return s || 'pendiente'
}

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, {
    allowedRoles: INSPECTION_ALLOWED_VIEW_ROLES,
    allowCron: false,
  })
  if (!auth.authorized || !auth.user) {
    return auth.response || NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  try {
    const { searchParams } = new URL(req.url)
    const rawScope = (searchParams.get('scope') || '').trim().toLowerCase()
    const storeIdParam = searchParams.get('storeId')
    const supervisorIdParam = searchParams.get('supervisorId')
    const startDateParam = searchParams.get('startDate')?.trim() || null
    const endDateParam = searchParams.get('endDate')?.trim() || null
    const shiftParam = searchParams.get('shift')?.trim().toUpperCase() || null
    const statusParam = (searchParams.get('status') || 'all').trim().toLowerCase()
    const scoreBandParam = (searchParams.get('scoreBand') || 'all').trim().toLowerCase()
    const searchParam = (searchParams.get('search') || '').trim()
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1)
    const pageSize = Math.min(
      MAX_CLIENT_PAGE_SIZE,
      Math.max(1, parseInt(searchParams.get('pageSize') || '20', 10) || 20)
    )
    const includeSummary = searchParams.get('includeSummary') === '1' || searchParams.get('includeSummary') === 'true'
    const includeCoverage = searchParams.get('includeCoverage') === '1' || searchParams.get('includeCoverage') === 'true'

    // Validate date params and enforce maxDays <= 366
    if (startDateParam && !isValidIsoDate(startDateParam)) {
      return NextResponse.json({ error: 'Parámetro startDate inválido (use YYYY-MM-DD).' }, { status: 400 })
    }
    if (endDateParam && !isValidIsoDate(endDateParam)) {
      return NextResponse.json({ error: 'Parámetro endDate inválido (use YYYY-MM-DD).' }, { status: 400 })
    }
    if (startDateParam && endDateParam) {
      const span = daysBetweenIso(startDateParam, endDateParam) + 1
      if (span <= 0) {
        return NextResponse.json({ error: 'startDate no puede ser posterior a endDate.' }, { status: 400 })
      }
      if (span > MAX_RANGE_DAYS) {
        return NextResponse.json(
          { error: `El rango máximo permitido es de ${MAX_RANGE_DAYS} días (solicitado: ${span} días).` },
          { status: 400 }
        )
      }
    }

    const { businessDate: todayBusinessDate } = getLaBusinessContext()
    const { stores, supervisors, storeById, supervisorById } = await loadActiveStoresAndSupervisors()
    const userScope = await resolveUserInspectionScope(auth.user, stores)

    const effectiveScope: 'mine' | 'all' = userScope.isSupervisor
      ? rawScope === 'all'
        ? 'all'
        : 'mine'
      : 'all'

    const allowedStoreIds =
      effectiveScope === 'mine'
        ? userScope.allowedStoreIdsForMine
        : userScope.allowedStoreIdsForAll

    // Resolve requested storeId strictly inside allowedStoreIds
    let filterStoreIds: number[] | null = allowedStoreIds
    if (storeIdParam && storeIdParam !== 'all') {
      const parsedStoreId = Number(storeIdParam)
      if (!Number.isFinite(parsedStoreId) || parsedStoreId <= 0) {
        return NextResponse.json({ error: 'Parámetro storeId inválido.' }, { status: 400 })
      }
      if (!allowedStoreIds.includes(parsedStoreId)) {
        filterStoreIds = []
      } else {
        filterStoreIds = [parsedStoreId]
      }
    }

    const filterSupervisorId =
      supervisorIdParam && supervisorIdParam !== 'all' && /^\d+$/.test(supervisorIdParam)
        ? Number(supervisorIdParam)
        : null

    // Fetch all filtered scalar rows deterministically (without answers JSONB)
    let matchedRows: any[] = []
    if (filterStoreIds.length > 0) {
      matchedRows = await fetchAllMatchingScalarRows((from, to) => {
        let q = supabaseAdmin
          .from('supervisor_inspections')
          .select(LIST_SCALAR_COLUMNS)
          .in('store_id', filterStoreIds!)
          .order('id', { ascending: false })
          .range(from, to)

        if (filterSupervisorId) q = q.eq('inspector_id', filterSupervisorId)
        if (startDateParam) q = q.gte('inspection_date', startDateParam)
        if (endDateParam) q = q.lte('inspection_date', endDateParam)
        if (shiftParam === 'AM' || shiftParam === 'PM') q = q.eq('shift', shiftParam)

        return q
      })
    }

    // Apply in-memory status, scoreBand, and search filters cleanly (handles NULL estatus_admin & legacy rows)
    const normSearch = searchParam ? normalizeTextKey(searchParam) : ''

    const filteredRows = matchedRows.filter((row) => {
      const adminStatus = normalizeAdminStatus(row.estatus_admin)
      const corrStatus = String(row.correction_status || 'none').trim().toLowerCase()
      const findingsCount = Number(row.findings_count) || 0
      const score = row.overall_score !== null && row.overall_score !== undefined ? Number(row.overall_score) : null

      if (statusParam && statusParam !== 'all') {
        if (statusParam === 'action_required') {
          if (corrStatus !== 'action_required') return false
        } else if (statusParam === 'corrected') {
          if (corrStatus !== 'corrected') return false
        } else if (statusParam === 'verified') {
          if (corrStatus !== 'verified') return false
        } else if (statusParam === 'pendiente') {
          if (adminStatus !== 'pendiente') return false
        } else if (statusParam === 'aprobado') {
          if (adminStatus !== 'aprobado' && adminStatus !== 'cerrado') return false
        } else if (statusParam === 'rechazado') {
          if (adminStatus !== 'rechazado') return false
        } else if (statusParam === 'cerrado') {
          if (adminStatus !== 'cerrado') return false
        }
      }

      if (scoreBandParam === 'findings') {
        const hasFinding =
          findingsCount > 0 ||
          corrStatus === 'action_required' ||
          corrStatus === 'corrected' ||
          (score !== null && score < 100) ||
          Boolean(row.observaciones && String(row.observaciones).trim())
        if (!hasFinding) return false
      } else if (scoreBandParam === 'below87') {
        if (score === null || score >= 87) return false
      }

      if (normSearch) {
        const stName = storeById.get(Number(row.store_id))?.displayName || ''
        const supName = supervisorById.get(Number(row.inspector_id))?.full_name || row.supervisor_name || ''
        const haystack = normalizeTextKey(
          `${row.id} ${stName} ${supName} ${row.supervisor_name || ''} ${row.observaciones || ''} ${row.correction_notes || ''} ${row.inspection_date || ''}`
        )
        if (!haystack.includes(normSearch)) return false
      }

      return true
    })

    // Sort strictly newest first by inspection_date DESC, created_at DESC, id DESC
    filteredRows.sort((a, b) => {
      const dateCmp = String(b.inspection_date || '').localeCompare(String(a.inspection_date || ''))
      if (dateCmp !== 0) return dateCmp
      const createdCmp = String(b.created_at || '').localeCompare(String(a.created_at || ''))
      if (createdCmp !== 0) return createdCmp
      return Number(b.id) - Number(a.id)
    })

    // Compute EXACT stats over ALL filtered records (no 1,000-row cap!)
    let scoreSum = 0
    let scoreCount = 0
    let actionRequired = 0
    let corrected = 0
    let completed = 0
    let pending = 0
    let approved = 0
    let rejected = 0
    let below87 = 0
    let withFindings = 0

    for (const r of filteredRows) {
      const score = r.overall_score !== null && r.overall_score !== undefined ? Number(r.overall_score) : null
      if (score !== null && Number.isFinite(score)) {
        scoreSum += score
        scoreCount += 1
        if (score < 87) below87 += 1
      }
      if ((Number(r.findings_count) || 0) > 0 || Boolean(r.tiene_observaciones)) {
        withFindings += 1
      }
      const adminStatus = normalizeAdminStatus(r.estatus_admin)
      const corrStatus = String(r.correction_status || 'none').trim().toLowerCase()

      if (corrStatus === 'action_required') actionRequired += 1
      if (corrStatus === 'corrected') corrected += 1
      if (adminStatus === 'pendiente') pending += 1
      if (adminStatus === 'aprobado' || adminStatus === 'cerrado') {
        approved += 1
        completed += 1
      }
      if (adminStatus === 'rechazado') rejected += 1
    }

    const totalCount = filteredRows.length
    const totalPages = Math.max(1, Math.ceil(totalCount / pageSize))
    const safePage = Math.min(page, totalPages)
    const startIdx = (safePage - 1) * pageSize
    const pageRows = filteredRows.slice(startIdx, startIdx + pageSize)
    const pageIds = pageRows.map((r) => Number(r.id))

    // Fetch photo previews (max 3) & comment counts ONLY for current page rows (<= 50 IDs)
    const photoPreviewMap = new Map<number, string[]>()
    const commentsCountMap = new Map<number, number>()

    if (pageIds.length > 0) {
      const [photosRes, commentsRes] = await Promise.all([
        supabaseAdmin
          .from('supervisor_inspections')
          .select('id, photos')
          .in('id', pageIds),
        supabaseAdmin
          .from('inspection_comments')
          .select('inspection_id')
          .in('inspection_id', pageIds),
      ])

      for (const pRow of photosRes.data || []) {
        const arr = Array.isArray(pRow.photos)
          ? pRow.photos.filter((u: unknown): u is string => typeof u === 'string' && u.trim().length > 0)
          : []
        photoPreviewMap.set(Number(pRow.id), arr.slice(0, 3))
      }

      for (const cRow of commentsRes.data || []) {
        const iid = Number(cRow.inspection_id)
        commentsCountMap.set(iid, (commentsCountMap.get(iid) || 0) + 1)
      }
    }

    const items = pageRows.map((r) => {
      const id = Number(r.id)
      const st = storeById.get(Number(r.store_id))
      const sup = supervisorById.get(Number(r.inspector_id))
      const previewPhotos = photoPreviewMap.get(id) || []
      const realPhotosCount = Math.max(Number(r.photos_count) || 0, previewPhotos.length)

      return {
        id,
        store_id: Number(r.store_id),
        store_name: st?.displayName || `Sucursal`,
        store_code: st?.code || null,
        inspector_id: Number(r.inspector_id),
        supervisor_name: r.supervisor_name || sup?.full_name || 'Supervisor',
        supervisor_display_name: sup?.full_name || r.supervisor_name || 'Supervisor',
        inspection_date: r.inspection_date,
        inspection_time: r.inspection_time || null,
        start_time: r.start_time || null,
        end_time: r.end_time || null,
        duration: r.duration || null,
        shift: r.shift || null,
        overall_score: r.overall_score !== null && r.overall_score !== undefined ? Number(r.overall_score) : null,
        service_score: r.service_score !== null && r.service_score !== undefined ? Number(r.service_score) : null,
        meat_score: r.meat_score !== null && r.meat_score !== undefined ? Number(r.meat_score) : null,
        food_score: r.food_score !== null && r.food_score !== undefined ? Number(r.food_score) : null,
        tortilla_score: r.tortilla_score !== null && r.tortilla_score !== undefined ? Number(r.tortilla_score) : null,
        cleaning_score: r.cleaning_score !== null && r.cleaning_score !== undefined ? Number(r.cleaning_score) : null,
        log_score: r.log_score !== null && r.log_score !== undefined ? Number(r.log_score) : null,
        grooming_score: r.grooming_score !== null && r.grooming_score !== undefined ? Number(r.grooming_score) : null,
        equipment_score: r.equipment_score !== null && r.equipment_score !== undefined ? Number(r.equipment_score) : null,
        findings_count: Number(r.findings_count) || 0,
        failed_items_count: Number(r.failed_items_count) || 0,
        partial_items_count: Number(r.partial_items_count) || 0,
        correction_status: String(r.correction_status || 'none'),
        correction_notes: r.correction_notes || null,
        correction_photos: Array.isArray(r.correction_photos) ? r.correction_photos : [],
        corrected_by: r.corrected_by !== null && r.corrected_by !== undefined ? Number(r.corrected_by) : null,
        corrected_at: r.corrected_at || null,
        estatus_admin: normalizeAdminStatus(r.estatus_admin),
        reviso_admin: r.reviso_admin || null,
        comentarios_admin: r.comentarios_admin || null,
        fecha_revision_admin: r.fecha_revision_admin || null,
        observaciones: r.observaciones || null,
        photos: previewPhotos,
        photos_count: realPhotosCount,
        inspector_photo_url: r.inspector_photo_url || null,
        comments_count: commentsCountMap.get(id) || 0,
        notificaciones_enviadas: Boolean(r.notificaciones_enviadas),
        created_at: r.created_at,
        updated_at: r.updated_at || r.created_at,
      }
    })

    // Optional: Route Coverage across active stores in user's visible scope
    let coverage: any[] | undefined = undefined
    if (includeCoverage) {
      const coverageStores = stores.filter((s) => allowedStoreIds.includes(s.id))
      const coverageStoreIds = coverageStores.map((s) => s.id)
      const sevenDaysAgo = addDaysIso(todayBusinessDate, -6)
      const coverageLookbackStart = addDaysIso(todayBusinessDate, -120)

      let covRows: any[] = []
      if (coverageStoreIds.length > 0) {
        covRows = await fetchAllMatchingScalarRows((from, to) =>
          supabaseAdmin
            .from('supervisor_inspections')
            .select('id, store_id, inspector_id, inspection_date, overall_score, findings_count, correction_status, created_at')
            .in('store_id', coverageStoreIds)
            .gte('inspection_date', coverageLookbackStart)
            .order('id', { ascending: false })
            .range(from, to)
        )
      }

      const byStoreCov = new Map<
        number,
        {
          lastDate: string | null
          lastCreatedAt: string | null
          lastId: number | null
          lastScore: number | null
          lastFindingsCount: number
          visitedToday: boolean
          visitsLast7Days: number
          openActionCount: number
        }
      >()

      for (const r of covRows) {
        const sid = Number(r.store_id)
        const cur = byStoreCov.get(sid) || {
          lastDate: null,
          lastCreatedAt: null,
          lastId: null,
          lastScore: null,
          lastFindingsCount: 0,
          visitedToday: false,
          visitsLast7Days: 0,
          openActionCount: 0,
        }

        const rDate = String(r.inspection_date || '')
        const rCreated = String(r.created_at || '')
        const isNewer =
          !cur.lastDate ||
          rDate > cur.lastDate ||
          (rDate === cur.lastDate && rCreated > (cur.lastCreatedAt || ''))

        if (isNewer) {
          cur.lastDate = rDate || null
          cur.lastCreatedAt = rCreated || null
          cur.lastId = Number(r.id)
          cur.lastScore = r.overall_score !== null && r.overall_score !== undefined ? Number(r.overall_score) : null
          cur.lastFindingsCount = Number(r.findings_count) || 0
        }

        if (rDate === todayBusinessDate) cur.visitedToday = true
        if (rDate >= sevenDaysAgo && rDate <= todayBusinessDate) cur.visitsLast7Days += 1
        if (r.correction_status === 'action_required' || r.correction_status === 'corrected') {
          cur.openActionCount += 1
        }

        byStoreCov.set(sid, cur)
      }

      coverage = coverageStores.map((st) => {
        const info = byStoreCov.get(st.id)
        const sup = st.supervisor_id ? supervisorById.get(st.supervisor_id) : null
        const daysSinceLastVisit =
          info?.lastDate && isValidIsoDate(info.lastDate)
            ? Math.max(0, daysBetweenIso(info.lastDate, todayBusinessDate))
            : null

        return {
          storeId: st.id,
          storeCode: st.code,
          storeName: st.displayName,
          supervisorId: st.supervisor_id,
          supervisorName: sup?.full_name || null,
          lastInspectionId: info?.lastId ?? null,
          lastInspectionDate: info?.lastDate ?? null,
          lastScore: info?.lastScore ?? null,
          lastFindingsCount: info?.lastFindingsCount ?? 0,
          daysSinceLastVisit,
          visitedToday: info?.visitedToday ?? false,
          visitsLast7Days: info?.visitsLast7Days ?? 0,
          openActionCount: info?.openActionCount ?? 0,
        }
      })
    }

    // Optional: Summary by store and by supervisor over ALL filteredRows
    let summary:
      | {
          byStore: any[]
          bySupervisor: any[]
        }
      | undefined = undefined

    if (includeSummary) {
      type AggBucket = {
        key: number
        name: string
        visits: number
        scoreSum: number
        scoreCnt: number
        durationSum: number
        durationCnt: number
        openActions: number
        findingsTotal: number
        sections: Record<string, { sum: number; cnt: number }>
      }

      const sectionCols = [
        'service_score',
        'meat_score',
        'food_score',
        'tortilla_score',
        'cleaning_score',
        'log_score',
        'grooming_score',
        'equipment_score',
      ] as const

      const makeBucket = (key: number, name: string): AggBucket => ({
        key,
        name,
        visits: 0,
        scoreSum: 0,
        scoreCnt: 0,
        durationSum: 0,
        durationCnt: 0,
        openActions: 0,
        findingsTotal: 0,
        sections: Object.fromEntries(sectionCols.map((c) => [c, { sum: 0, cnt: 0 }])),
      })

      const accumulate = (bucket: AggBucket, r: any) => {
        bucket.visits += 1
        const ov = r.overall_score !== null && r.overall_score !== undefined ? Number(r.overall_score) : null
        if (ov !== null && Number.isFinite(ov)) {
          bucket.scoreSum += ov
          bucket.scoreCnt += 1
        }
        const mins = parseDurationMinutes(r.duration)
        if (mins !== null) {
          bucket.durationSum += mins
          bucket.durationCnt += 1
        }
        if (r.correction_status === 'action_required' || r.correction_status === 'corrected') {
          bucket.openActions += 1
        }
        bucket.findingsTotal += Number(r.findings_count) || 0

        for (const col of sectionCols) {
          const v = r[col] !== null && r[col] !== undefined ? Number(r[col]) : null
          if (v !== null && Number.isFinite(v)) {
            bucket.sections[col].sum += v
            bucket.sections[col].cnt += 1
          }
        }
      }

      const storeAgg = new Map<number, AggBucket>()
      const supAgg = new Map<number, AggBucket>()

      for (const r of filteredRows) {
        const sid = Number(r.store_id)
        const sName = storeById.get(sid)?.displayName || `Sucursal`
        if (!storeAgg.has(sid)) storeAgg.set(sid, makeBucket(sid, sName))
        accumulate(storeAgg.get(sid)!, r)

        const uid = Number(r.inspector_id)
        const uName = supervisorById.get(uid)?.full_name || r.supervisor_name || 'Supervisor'
        if (!supAgg.has(uid)) supAgg.set(uid, makeBucket(uid, uName))
        accumulate(supAgg.get(uid)!, r)
      }

      const finalize = (b: AggBucket) => ({
        id: b.key,
        name: b.name,
        visits: b.visits,
        avgScore: b.scoreCnt > 0 ? Math.round((b.scoreSum / b.scoreCnt) * 10) / 10 : null,
        avgDurationMin: b.durationCnt > 0 ? Math.round(b.durationSum / b.durationCnt) : null,
        openActions: b.openActions,
        findingsTotal: b.findingsTotal,
        sectionAverages: Object.fromEntries(
          sectionCols.map((c) => [
            c,
            b.sections[c].cnt > 0 ? Math.round((b.sections[c].sum / b.sections[c].cnt) * 10) / 10 : null,
          ])
        ),
      })

      summary = {
        byStore: Array.from(storeAgg.values())
          .map(finalize)
          .sort((a, b) => a.name.localeCompare(b.name, 'es')),
        bySupervisor: Array.from(supAgg.values())
          .map(finalize)
          .sort((a, b) => b.visits - a.visits),
      }
    }

    const visibleStoresMeta = stores
      .filter((s) => userScope.allowedStoreIdsForAll.includes(s.id))
      .map((s) => ({
        id: s.id,
        code: s.code,
        name: s.displayName,
        supervisor_id: s.supervisor_id,
        latitude: s.latitude,
        longitude: s.longitude,
        has_drive_thru: s.has_drive_thru,
      }))

    return NextResponse.json({
      items,
      pagination: {
        page: safePage,
        pageSize,
        totalCount,
        totalPages,
      },
      stats: {
        total: totalCount,
        avgScore: scoreCount > 0 ? Math.round((scoreSum / scoreCount) * 10) / 10 : 0,
        actionRequired,
        corrected,
        completed,
        pending,
        approved,
        rejected,
        below87,
        withFindings,
      },
      ...(coverage !== undefined ? { coverage } : {}),
      ...(summary !== undefined ? { summary } : {}),
      meta: {
        todayBusinessDate,
        scope: effectiveScope,
        stores: visibleStoresMeta,
        supervisors: supervisors.map((s) => ({ id: s.id, full_name: s.full_name, role: s.role })),
        userRole: userScope.normalizedRole,
        userId: userScope.userId,
        assignedStoreIds: userScope.assignedStoreIds,
        canCreate: userScope.canCreate,
        canReview: userScope.canReview,
        canDelete: userScope.canDelete,
      },
    })
  } catch (err: any) {
    console.error('❌ [GET /api/inspections] Error:', err?.message || err)
    return NextResponse.json(
      { error: err?.message || 'Error al consultar inspecciones de supervisor.' },
      { status: 500 }
    )
  }
}
