/**
 * @module app/api/checklists/supervision-report/route
 * @description Endpoint autenticado `GET /api/checklists/supervision-report` para el Reporte de Supervisión
 *              y Auditoría de los 6 checklists operativos de asistente de Tacos Gavilan
 *              (`apertura`, `daily`, `temperaturas`, `recorrido`, `sobrante`, `cierre`).
 * @businessRules
 * - **Seguridad / RBAC estricto anti-IDOR**:
 *   * Bloquea `employee`, `planificador`, `basecamp`, `cajero` con HTTP `403`.
 *   * `admin` / `administrador` / `regional_manager`: todas las sucursales activas (excluye Bodega `99`).
 *   * `supervisor`: estrictamente acotado a sus sucursales asignadas (`supervisor_id` o `store_scope` vía `doesStoreMatchScope`).
 *   * `manager` / `gerente` / `general_manager` / `asistente` / `assistant`: estrictamente acotado a su sucursal propia (`403` si solicita otra).
 * - **Protección Supabase `ci_small` (`server-db-protection.md`)**:
 *   * `dynamic = 'force-dynamic'`, `maxDuration = 30`.
 *   * Rango máximo `maxDays <= 31` (`400` si inválido o excede 31 días).
 *   * Proyección estrictamente escalar (cero `SELECT *`, cero `answers` salvo `includeDetails=1`).
 *   * `includeDetails=1` permitido únicamente con **1 sucursal** (`storeId !== 'all'`) y **`days <= 7`**, tope `150` filas.
 *   * Paginación *keyset* determinista por `id DESC` (`page <= 10`, `limit = 500`).
 * - **Calendario laboral `America/Los_Angeles`**: corte `6:00 AM`, turno PM desde `5:00 PM`.
 * - **Cobertura justa**: `expectedDaysElapsed` cuenta solo días en `[startDate..endDate]` `<= todayLA`,
 *   y `coveragePct` cuenta slots únicos `(store, date, type, shift)` (tope `100%`) para que duplicados no inflen la cobertura.
 * @dataFlow
 * - `GET /api/checklists/supervision-report` -> `verifyStaffAuth` -> verificación `users.is_active` y alcance de tiendas
 *   -> `assistant_checklists` (keyset escalar) -> KPIs, `byStore`, `byDay`, `rows` y opcionalmente `findings`
 *   vía `resolveEquipmentReading` (`temperaturas` v3) y `resolveAssistantAnswer` (5 restantes `v2`).
 * @notes
 * - [2026-12-29] Índice recomendado (NO ejecutado aquí sin autorización DDL):
 *   `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_assistant_checklists_date_store_type ON public.assistant_checklists (checklist_date DESC, store_id, checklist_type);`
 *   (ya existe `idx_assistant_checklists_type_date_store` para consultas por tipo).
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import {
    calculateInspectionDurationMinutes,
    getLABusinessDateISO,
    getLAShift,
    shiftIsoDateDays,
} from '@/lib/inspection-helpers'
import { getWeekStartMondayISO, resolveEquipmentNotesMap, resolveEquipmentReading } from '@/lib/temperature-helpers'
import {
    computeAssistantScore,
    doesStoreMatchScope,
    resolveAssistantAnswer,
    resolveAssistantItemComments,
    type AssistantChecklistKind,
} from '@/lib/assistant-checklist-helpers'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const ALLOWED_ROLES = [
    'admin',
    'administrador',
    'regional_manager',
    'supervisor',
    'manager',
    'gerente',
    'general_manager',
    'asistente',
    'assistant',
]

const ALL_TYPES = ['apertura', 'daily', 'temperaturas', 'recorrido', 'sobrante', 'cierre'] as const
type ReportChecklistType = (typeof ALL_TYPES)[number]

const VALID_TYPE_SET = new Set<string>(['all', ...ALL_TYPES])
const VALID_SHIFT_SET = new Set<string>(['all', 'AM', 'PM'])
const VALID_STATUS_SET = new Set<string>(['all', 'pendiente', 'aprobado', 'rechazado', 'cerrado'])

const MAX_RANGE_DAYS = 31
const MAX_DETAILS_DAYS = 7
const PAGE_SIZE = 500
const MAX_PAGES = 10
const MAX_DETAIL_ROWS = 150

const SCALAR_COLUMNS =
    'id, store_id, user_id, user_name, checklist_type, checklist_date, shift, start_time, end_time, score, comments, estatus_manager, estatus_supervisor, estatus_admin, created_at'

interface StoreRef {
    id: number
    name: string
    code: string
    supervisor_id: number | null
}

interface DaySlotSummary {
    id: number
    score: number | null
    status: string
    userName: string
    startTime: string | null
    endTime: string | null
    count: number
}

interface TemplateSectionLoaded {
    id: number
    template_id: number
    title: string
    title_en: string | null
    order_index: number
    questions: Array<{
        id: number
        section_id: number
        text: string
        text_en: string | null
        type: string
        order_index: number
    }>
}

function isValidCalendarIso(iso: string): boolean {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
    if (!m) return false
    const y = Number(m[1])
    const mo = Number(m[2])
    const d = Number(m[3])
    const dt = new Date(Date.UTC(y, mo - 1, d, 12, 0, 0))
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
}

function diffDaysInclusive(startIso: string, endIso: string): number {
    const s = Date.parse(`${startIso}T12:00:00Z`)
    const e = Date.parse(`${endIso}T12:00:00Z`)
    return Math.floor((e - s) / 86_400_000) + 1
}

function normalizeStatus(raw: unknown): string {
    const s = String(raw || '').trim().toLowerCase()
    return s || 'pendiente'
}

function effectiveRowShift(shift: string | null, startTime: string | null, endTime: string | null): 'AM' | 'PM' {
    const raw = String(shift || '').trim().toUpperCase()
    if (raw === 'AM' || raw === 'PM') return raw
    if (startTime || endTime) return getLAShift(startTime || endTime)
    return 'AM'
}

function parseUserScopeArray(raw: unknown): string[] {
    if (Array.isArray(raw)) return raw.map(v => String(v)).filter(Boolean)
    if (typeof raw === 'string' && raw.trim()) {
        try {
            const parsed = JSON.parse(raw)
            if (Array.isArray(parsed)) return parsed.map(v => String(v)).filter(Boolean)
        } catch {
            return raw.split(',').map(s => s.trim()).filter(Boolean)
        }
    }
    return []
}

async function loadTemplatesByCode(): Promise<Record<string, TemplateSectionLoaded[]>> {
    const { data: tplRows, error: tplErr } = await supabaseAdmin
        .from('templates')
        .select('id, code')
        .in('code', [
            'apertura_v1',
            'daily_checklist_v1',
            'temperaturas_v1',
            'recorrido_v1',
            'sobrante_v1',
            'cierre_v1',
        ])
        .eq('active', true)
    if (tplErr) throw tplErr

    const tplIds = (tplRows || []).map((t: any) => Number(t.id)).filter(Number.isFinite)
    if (tplIds.length === 0) return {}

    const { data: secRows, error: secErr } = await supabaseAdmin
        .from('template_sections')
        .select('id, template_id, title, title_en, order_index')
        .in('template_id', tplIds)
        .order('order_index', { ascending: true })
        .order('id', { ascending: true })
    if (secErr) throw secErr

    const secIds = (secRows || []).map((s: any) => Number(s.id)).filter(Number.isFinite)
    const qRows: any[] = []
    if (secIds.length > 0) {
        const { data: qs, error: qErr } = await supabaseAdmin
            .from('template_questions')
            .select('id, section_id, text, text_en, type, order_index')
            .in('section_id', secIds)
            .eq('active', true)
            .order('order_index', { ascending: true })
            .order('id', { ascending: true })
        if (qErr) throw qErr
        if (Array.isArray(qs)) qRows.push(...qs)
    }

    const qBySec = new Map<number, TemplateSectionLoaded['questions']>()
    for (const q of qRows) {
        const sid = Number(q.section_id)
        if (!qBySec.has(sid)) qBySec.set(sid, [])
        qBySec.get(sid)!.push({
            id: Number(q.id),
            section_id: sid,
            text: String(q.text || ''),
            text_en: q.text_en ? String(q.text_en) : null,
            type: String(q.type || 'yes_no'),
            order_index: Number(q.order_index || 0),
        })
    }

    const codeByTplId = new Map<number, string>()
    for (const t of tplRows || []) {
        codeByTplId.set(Number(t.id), String(t.code))
    }

    const map: Record<string, TemplateSectionLoaded[]> = {}
    for (const s of secRows || []) {
        const code = codeByTplId.get(Number(s.template_id))
        if (!code) continue
        const key =
            code === 'daily_checklist_v1'
                ? 'daily'
                : code.replace(/_v1$/, '')
        if (!map[key]) map[key] = []
        map[key].push({
            id: Number(s.id),
            template_id: Number(s.template_id),
            title: String(s.title || ''),
            title_en: s.title_en ? String(s.title_en) : null,
            order_index: Number(s.order_index || 0),
            questions: qBySec.get(Number(s.id)) || [],
        })
    }
    return map
}

export async function GET(req: NextRequest) {
    const auth = await verifyStaffAuth(req, {
        allowedRoles: ALLOWED_ROLES,
        allowCron: false,
    })
    if (!auth.authorized || !auth.user) {
        return auth.response || NextResponse.json({ error: 'No autorizado' }, { status: 401 })
    }

    try {
        const tokenUserId = Number((auth.user as any).userId ?? (auth.user as any).id ?? auth.user.sub)
        if (!Number.isFinite(tokenUserId) || tokenUserId <= 0) {
            return NextResponse.json({ error: 'Sesión inválida' }, { status: 401 })
        }

        // Verificar usuario activo + alcance autoritativo desde DB
        const [userRes, storesRes] = await Promise.all([
            supabaseAdmin
                .from('users')
                .select('id, role, store_id, store_scope, is_active')
                .eq('id', tokenUserId)
                .maybeSingle(),
            supabaseAdmin
                .from('stores')
                .select('id, name, code, supervisor_id')
                .order('id', { ascending: true }),
        ])

        if (userRes.error) throw userRes.error
        if (storesRes.error) throw storesRes.error
        const dbUser = userRes.data
        if (!dbUser || dbUser.is_active === false) {
            return NextResponse.json({ error: 'Usuario inactivo o no autorizado' }, { status: 403 })
        }

        const role = String(dbUser.role || '').trim().toLowerCase()
        if (!ALLOWED_ROLES.includes(role)) {
            return NextResponse.json({ error: 'Sin permisos para este reporte' }, { status: 403 })
        }

        const activeStores: StoreRef[] = sortStoresAlphabetically(
            ((storesRes.data || []) as any[])
                .filter(s => {
                    const idNum = Number(s.id)
                    const nm = String(s.name || '').toLowerCase()
                    return Number.isFinite(idNum) && idNum !== 99 && !nm.includes('bodega')
                })
                .map(s => ({
                    id: Number(s.id),
                    name: formatStoreDisplayName(String(s.name || '')),
                    code: String(s.code || ''),
                    supervisor_id: s.supervisor_id != null ? Number(s.supervisor_id) : null,
                })),
            s => s.name
        )

        const userScope = parseUserScopeArray(dbUser.store_scope)
        const userStoreId = dbUser.store_id != null ? Number(dbUser.store_id) : null

        let allowedStores: StoreRef[] = []
        if (role === 'admin' || role === 'administrador' || role === 'regional_manager') {
            allowedStores = activeStores
        } else if (role === 'supervisor') {
            allowedStores = activeStores.filter(
                s => s.supervisor_id === tokenUserId || doesStoreMatchScope(s, userScope)
            )
        } else {
            // manager / gerente / general_manager / asistente / assistant (strictly fail-closed)
            allowedStores = activeStores.filter(
                s => (userStoreId !== null && s.id === userStoreId) || doesStoreMatchScope(s, userScope)
            )
        }

        if (allowedStores.length === 0) {
            return NextResponse.json(
                { error: 'No tienes sucursales asignadas para consultar este reporte' },
                { status: 403 }
            )
        }

        const allowedStoreIds = allowedStores.map(s => s.id)
        const storeById = new Map<number, StoreRef>()
        allowedStores.forEach(s => storeById.set(s.id, s))

        // Validar parámetros de consulta
        const { searchParams } = new URL(req.url)
        const todayLA = getLABusinessDateISO()
        const defaultStart = getWeekStartMondayISO(todayLA)
        const defaultEnd = shiftIsoDateDays(defaultStart, 6)

        const startDate = (searchParams.get('startDate') || defaultStart).trim()
        const endDate = (searchParams.get('endDate') || defaultEnd).trim()
        if (!isValidCalendarIso(startDate) || !isValidCalendarIso(endDate)) {
            return NextResponse.json({ error: 'Fechas inválidas (formato requerido: YYYY-MM-DD)' }, { status: 400 })
        }
        if (startDate > endDate) {
            return NextResponse.json({ error: 'startDate no puede ser mayor que endDate' }, { status: 400 })
        }
        const days = diffDaysInclusive(startDate, endDate)
        if (days > MAX_RANGE_DAYS) {
            return NextResponse.json(
                { error: `Rango máximo permitido: ${MAX_RANGE_DAYS} días` },
                { status: 400 }
            )
        }

        const storeIdParam = (searchParams.get('storeId') || 'all').trim()
        const typeParam = (searchParams.get('type') || 'all').trim().toLowerCase()
        const shiftParam = (searchParams.get('shift') || 'all').trim()
        const shiftNorm = shiftParam.toLowerCase() === 'all' ? 'all' : shiftParam.toUpperCase()
        const statusParam = (searchParams.get('status') || 'all').trim().toLowerCase()
        const includeDetails = searchParams.get('includeDetails') === '1'

        if (!VALID_TYPE_SET.has(typeParam)) {
            return NextResponse.json({ error: 'Parámetro type inválido' }, { status: 400 })
        }
        if (!VALID_SHIFT_SET.has(shiftNorm)) {
            return NextResponse.json({ error: 'Parámetro shift inválido' }, { status: 400 })
        }
        if (!VALID_STATUS_SET.has(statusParam)) {
            return NextResponse.json({ error: 'Parámetro status inválido' }, { status: 400 })
        }

        let scopeStoreIds: number[] = allowedStoreIds
        if (storeIdParam !== 'all') {
            const parsedStoreId = Number(storeIdParam)
            if (!Number.isInteger(parsedStoreId) || parsedStoreId <= 0) {
                return NextResponse.json({ error: 'Parámetro storeId inválido' }, { status: 400 })
            }
            if (!storeById.has(parsedStoreId)) {
                return NextResponse.json({ error: 'No autorizado para consultar esa sucursal' }, { status: 403 })
            }
            scopeStoreIds = [parsedStoreId]
        }

        if (includeDetails) {
            if (storeIdParam === 'all' || scopeStoreIds.length !== 1) {
                return NextResponse.json(
                    { error: 'includeDetails=1 requiere seleccionar una sola sucursal' },
                    { status: 400 }
                )
            }
            if (days > MAX_DETAILS_DAYS) {
                return NextResponse.json(
                    { error: `includeDetails=1 requiere rango máximo de ${MAX_DETAILS_DAYS} días` },
                    { status: 400 }
                )
            }
        }

        const selectedTypes: ReportChecklistType[] =
            typeParam === 'all' ? [...ALL_TYPES] : [typeParam as ReportChecklistType]

        // Calcular días transcurridos <= todayLA para cobertura justa
        const allDatesInRange: string[] = []
        let expectedDaysElapsed = 0
        for (let i = 0; i < days; i++) {
            const dIso = shiftIsoDateDays(startDate, i)
            allDatesInRange.push(dIso)
            if (dIso <= todayLA) expectedDaysElapsed++
        }

        // Consultar registros con paginación keyset determinista (id DESC)
        const selectCols = includeDetails ? `${SCALAR_COLUMNS}, answers` : SCALAR_COLUMNS
        const fetchedRows: any[] = []
        let truncated = false

        const maxFetch = includeDetails ? MAX_DETAIL_ROWS : PAGE_SIZE * MAX_PAGES
        const pageSize = includeDetails ? MAX_DETAIL_ROWS : PAGE_SIZE
        let cursorId: number | null = null

        for (let page = 0; page < (includeDetails ? 1 : MAX_PAGES); page++) {
            let query = supabaseAdmin
                .from('assistant_checklists')
                .select(selectCols)
                .in('store_id', scopeStoreIds)
                .in('checklist_type', selectedTypes)
                .gte('checklist_date', startDate)
                .lte('checklist_date', endDate)
                .order('id', { ascending: false })
                .limit(pageSize + 1)

            if (shiftNorm !== 'all') {
                query = query.eq('shift', shiftNorm)
            }
            if (cursorId !== null) {
                query = query.lt('id', cursorId)
            }

            const { data, error } = await query
            if (error) throw error
            const batch = (data || []) as any[]

            const hasMore = batch.length > pageSize
            const slice = hasMore ? batch.slice(0, pageSize) : batch
            fetchedRows.push(...slice)

            if (!hasMore || slice.length === 0) break
            cursorId = Number(slice[slice.length - 1].id)
            if (fetchedRows.length >= maxFetch || page === (includeDetails ? 0 : MAX_PAGES - 1)) {
                truncated = true
                break
            }
        }

        // Si includeDetails=1, cargar plantillas 81..86 para extraer hallazgos y score real de sobrante legacy
        const templatesByType = includeDetails ? await loadTemplatesByCode() : {}

        type FindingItem = {
            checklistId: number
            checklistDate: string
            shift: string | null
            checklistType: string
            userName: string
            score: number | null
            sectionTitle: string
            itemLabel: string
            valueDisplay: string
            threshold?: string
            note?: string
            severity: 'high' | 'medium'
        }
        const findings: FindingItem[] = []

        // Filtrar por status (respetando que estatus_manager nulo/vacío === 'pendiente')
        const normalizedRows = fetchedRows
            .map(row => {
                const estMgr = normalizeStatus(row.estatus_manager)
                const estSup = normalizeStatus(row.estatus_supervisor)
                const estAdm = normalizeStatus(row.estatus_admin)
                const effectiveShift = effectiveRowShift(row.shift, row.start_time, row.end_time)

                let score: number | null =
                    row.score !== null && row.score !== undefined && Number.isFinite(Number(row.score))
                        ? Math.round(Number(row.score))
                        : null

                // Recalcular score real en sobrante legacy si tenemos respuestas + plantilla
                if (includeDetails && row.checklist_type === 'sobrante' && templatesByType.sobrante) {
                    const sobSecs = templatesByType.sobrante
                    const valuesMap: Record<string, any> = {}
                    for (const sec of sobSecs) {
                        for (const q of sec.questions) {
                            const r = resolveAssistantAnswer(row.answers, q, 'sobrante')
                            if (r.value !== null) valuesMap[String(q.id)] = r.value
                        }
                    }
                    score = computeAssistantScore('sobrante', sobSecs, valuesMap).score
                }

                const daysAgo = diffDaysInclusive(row.checklist_date, todayLA) - 1
                const isOverdue = daysAgo > 2 && (estMgr === 'pendiente' || estMgr === 'rechazado')

                return {
                    raw: row,
                    id: Number(row.id),
                    store_id: Number(row.store_id),
                    store_name: storeById.get(Number(row.store_id))?.name || '',
                    user_id: row.user_id != null ? Number(row.user_id) : null,
                    user_name: String(row.user_name || 'N/A'),
                    checklist_type: String(row.checklist_type) as ReportChecklistType,
                    checklist_date: String(row.checklist_date),
                    shift: row.shift ? String(row.shift).toUpperCase().trim() : null,
                    effectiveShift,
                    start_time: row.start_time ? String(row.start_time) : null,
                    end_time: row.end_time ? String(row.end_time) : null,
                    duration_min: calculateInspectionDurationMinutes(row.start_time, row.end_time),
                    score,
                    comments: row.comments ? String(row.comments) : null,
                    estatus_manager: estMgr,
                    estatus_supervisor: estSup,
                    estatus_admin: estAdm,
                    created_at: row.created_at ? String(row.created_at) : null,
                    is_overdue: isOverdue,
                }
            })
            .filter(r => statusParam === 'all' || r.estatus_manager === statusParam)

        // Contar duplicados por (store, date, type, effectiveShift)
        const slotCountMap = new Map<string, number>()
        for (const r of normalizedRows) {
            const key = `${r.store_id}|${r.checklist_date}|${r.checklist_type}|${r.effectiveShift}`
            slotCountMap.set(key, (slotCountMap.get(key) || 0) + 1)
        }

        // Extraer findings detallados cuando includeDetails=1
        if (includeDetails) {
            for (const r of normalizedRows) {
                const secs = templatesByType[r.checklist_type]
                if (!secs || secs.length === 0) continue

                if (r.checklist_type === 'temperaturas') {
                    const notesMap = resolveEquipmentNotesMap(r.raw.answers)
                    for (const sec of secs) {
                        const reading = resolveEquipmentReading(r.raw.answers, sec)
                        if (reading.status !== 'alert') continue
                        const threshold =
                            reading.zone === 'freezer' ? '≤ 32°F' : reading.zone === 'cold' ? '≤ 40°F' : '≥ 140°F'
                        findings.push({
                            checklistId: r.id,
                            checklistDate: r.checklist_date,
                            shift: r.shift || r.effectiveShift,
                            checklistType: r.checklist_type,
                            userName: r.user_name,
                            score: r.score,
                            sectionTitle: sec.title,
                            itemLabel: sec.questions.map(q => q.text).join(' · '),
                            valueDisplay: `${reading.value}°F`,
                            threshold,
                            note: notesMap[String(sec.id)] || undefined,
                            severity: 'high',
                        })
                    }
                } else {
                    const commentsMap = resolveAssistantItemComments(r.raw.answers)
                    const aKind = r.checklist_type as AssistantChecklistKind
                    for (const sec of secs) {
                        for (const q of sec.questions) {
                            const res = resolveAssistantAnswer(r.raw.answers, q, aKind)
                            if (aKind === 'sobrante') {
                                if (typeof res.value === 'number' && res.value > 2) {
                                    findings.push({
                                        checklistId: r.id,
                                        checklistDate: r.checklist_date,
                                        shift: r.shift || r.effectiveShift,
                                        checklistType: r.checklist_type,
                                        userName: r.user_name,
                                        score: r.score,
                                        sectionTitle: sec.title,
                                        itemLabel: q.text,
                                        valueDisplay: `${res.value} Lbs`,
                                        threshold: '≤ 2 Lbs',
                                        note: commentsMap[String(q.id)] || undefined,
                                        severity: res.value > 5 ? 'high' : 'medium',
                                    })
                                }
                            } else if (res.value === 'NO') {
                                findings.push({
                                    checklistId: r.id,
                                    checklistDate: r.checklist_date,
                                    shift: r.shift || r.effectiveShift,
                                    checklistType: r.checklist_type,
                                    userName: r.user_name,
                                    score: r.score,
                                    sectionTitle: sec.title,
                                    itemLabel: q.text,
                                    valueDisplay: 'NO',
                                    note: commentsMap[String(q.id)] || undefined,
                                    severity: 'medium',
                                })
                            }
                        }
                    }
                }
            }
        }

        // KPIs globales + cobertura por slots únicos
        const expectedShiftsPerDay = shiftNorm === 'all' ? 2 : 1
        const expectedPerTypePerStore = expectedDaysElapsed * expectedShiftsPerDay
        const expectedLogsTotal = scopeStoreIds.length * expectedPerTypePerStore * selectedTypes.length

        const uniqueFilledGlobal = new Set<string>()
        let scoreSum = 0
        let scoreCount = 0
        let alertCount = 0
        let lowScoreCount = 0
        let pendingReviewCount = 0
        let overdueCount = 0
        let approvedCount = 0
        let rejectedCount = 0

        for (const r of normalizedRows) {
            if (r.checklist_date <= todayLA) {
                uniqueFilledGlobal.add(`${r.store_id}|${r.checklist_date}|${r.checklist_type}|${r.effectiveShift}`)
            }
            if (r.score !== null) {
                scoreSum += r.score
                scoreCount++
                if (r.score < 100) alertCount++
                if (r.score < 70) lowScoreCount++
            }
            if (r.estatus_manager === 'pendiente') pendingReviewCount++
            else if (r.estatus_manager === 'aprobado' || r.estatus_manager === 'cerrado') approvedCount++
            else if (r.estatus_manager === 'rechazado') rejectedCount++
            if (r.is_overdue) overdueCount++
        }

        const coveragePct =
            expectedLogsTotal > 0 ? Math.min(100, Math.round((uniqueFilledGlobal.size / expectedLogsTotal) * 100)) : 0
        const missingSlotsCount = Math.max(0, expectedLogsTotal - uniqueFilledGlobal.size)

        // Agregación por sucursal (`byStore`)
        const byStore = scopeStoreIds
            .map(sId => storeById.get(sId)!)
            .filter(Boolean)
            .map(st => {
                const stRows = normalizedRows.filter(r => r.store_id === st.id)
                const stExpected = expectedPerTypePerStore * selectedTypes.length
                const stUniqueFilled = new Set<string>()
                let stScoreSum = 0
                let stScoreCount = 0
                let stAlerts = 0
                let stPending = 0

                const byType = {} as Record<
                    ReportChecklistType,
                    { count: number; expected: number; avgScore: number | null; alerts: number; lastDate: string | null }
                >
                for (const tp of ALL_TYPES) {
                    const tpRows = stRows.filter(r => r.checklist_type === tp)
                    let tpSum = 0
                    let tpCnt = 0
                    let tpAlerts = 0
                    let lastDate: string | null = null
                    for (const r of tpRows) {
                        if (r.score !== null) {
                            tpSum += r.score
                            tpCnt++
                            if (r.score < 100) tpAlerts++
                        }
                        if (!lastDate || r.checklist_date > lastDate) lastDate = r.checklist_date
                    }
                    byType[tp] = {
                        count: tpRows.length,
                        expected: selectedTypes.includes(tp) ? expectedPerTypePerStore : 0,
                        avgScore: tpCnt > 0 ? Math.round(tpSum / tpCnt) : null,
                        alerts: tpAlerts,
                        lastDate,
                    }
                }

                for (const r of stRows) {
                    if (r.checklist_date <= todayLA) {
                        stUniqueFilled.add(`${r.checklist_date}|${r.checklist_type}|${r.effectiveShift}`)
                    }
                    if (r.score !== null) {
                        stScoreSum += r.score
                        stScoreCount++
                        if (r.score < 100) stAlerts++
                    }
                    if (r.estatus_manager === 'pendiente') stPending++
                }

                return {
                    storeId: st.id,
                    storeName: st.name,
                    storeCode: st.code,
                    totalLogs: stRows.length,
                    expectedLogs: stExpected,
                    coveragePct:
                        stExpected > 0 ? Math.min(100, Math.round((stUniqueFilled.size / stExpected) * 100)) : 0,
                    avgScore: stScoreCount > 0 ? Math.round(stScoreSum / stScoreCount) : null,
                    alertCount: stAlerts,
                    pendingCount: stPending,
                    byType,
                }
            })

        // Agregación por día (`byDay` — solo cuando 1 tienda o <= 14 días)
        const byDay: Array<{
            date: string
            slots: Record<ReportChecklistType, { AM: DaySlotSummary | null; PM: DaySlotSummary | null }>
        }> = []

        if (scopeStoreIds.length === 1 || days <= 14) {
            const singleStoreFilter = scopeStoreIds.length === 1 ? scopeStoreIds[0] : null
            for (const date of allDatesInRange) {
                const slots = {} as Record<
                    ReportChecklistType,
                    { AM: DaySlotSummary | null; PM: DaySlotSummary | null }
                >
                for (const tp of ALL_TYPES) {
                    slots[tp] = { AM: null, PM: null }
                }

                for (const r of normalizedRows) {
                    if (r.checklist_date !== date) continue
                    if (singleStoreFilter !== null && r.store_id !== singleStoreFilter) continue
                    const bucket = slots[r.checklist_type]
                    const existing = bucket[r.effectiveShift]
                    if (!existing) {
                        bucket[r.effectiveShift] = {
                            id: r.id,
                            score: r.score,
                            status: r.estatus_manager,
                            userName: r.user_name,
                            startTime: r.start_time,
                            endTime: r.end_time,
                            count: 1,
                        }
                    } else {
                        existing.count++
                    }
                }
                byDay.push({ date, slots })
            }
        }

        const rows = normalizedRows.map(r => {
            const dup = slotCountMap.get(`${r.store_id}|${r.checklist_date}|${r.checklist_type}|${r.effectiveShift}`) || 1
            return {
                id: r.id,
                store_id: r.store_id,
                store_name: r.store_name,
                user_id: r.user_id,
                user_name: r.user_name,
                checklist_type: r.checklist_type,
                checklist_date: r.checklist_date,
                shift: r.shift,
                start_time: r.start_time,
                end_time: r.end_time,
                duration_min: r.duration_min,
                score: r.score,
                comments: r.comments,
                estatus_manager: r.estatus_manager,
                estatus_supervisor: r.estatus_supervisor,
                estatus_admin: r.estatus_admin,
                created_at: r.created_at,
                is_overdue: r.is_overdue,
                ...(dup > 1 ? { duplicate_count: dup } : {}),
            }
        })

        return NextResponse.json({
            meta: {
                startDate,
                endDate,
                days,
                expectedDaysElapsed,
                scopeStoreIds,
                allowedStores: allowedStores.map(s => ({ id: s.id, name: s.name, code: s.code })),
                truncated,
                hasDetails: includeDetails,
            },
            kpis: {
                totalLogs: normalizedRows.length,
                expectedLogs: expectedLogsTotal,
                coveragePct,
                avgScore: scoreCount > 0 ? Math.round(scoreSum / scoreCount) : null,
                alertCount,
                lowScoreCount,
                pendingReviewCount,
                overdueCount,
                approvedCount,
                rejectedCount,
                missingSlotsCount,
            },
            byStore,
            byDay,
            rows,
            ...(includeDetails ? { findings } : {}),
        })
    } catch (err: any) {
        console.error('[supervision-report] Error:', err)
        return NextResponse.json(
            { error: err?.message || 'Error generando el reporte de checklists' },
            { status: 500 }
        )
    }
}
