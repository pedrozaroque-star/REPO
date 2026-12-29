import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'

export const dynamic = 'force-dynamic'
export const maxDuration = 30
import { getServerUser, authorizeStoreScope, resolveCachedStore } from '@/lib/auth-server'
import {
    CANONICAL_STATIONS_CATALOG,
    type ClearedStationAssignmentScope,
    extractLiteralShiftSuffix,
    fetchCompleteRangeAssignments,
    getPositionMatchCandidates,
    isValidCalendarDateISO,
    isValidStationGroup,
    normalizeAssignmentSubPosition,
    normalizeText,
    prepareSafeAssignmentsBeforeRpc,
    stripLiteralShiftSuffix,
    validateFullWeekClonePayload,
} from '@/lib/actividades-resolution'

/**
 * @module RolesAPI
 * @description API de lectura y persistencia transaccional de asignaciones de estaciones (`station_assignments`).
 * @businessRules
 * - GET requiere sesión autenticada y alcance autorizado sobre `store_id` (`action: 'view'`, incluyendo `gerente`, `general_manager`, `shift_leader` / `shift leader` y `employee` en tableta/kiosco).
 * - POST requiere sesión autenticada con permisos explícitos `edit_assignments` (`admin`, `supervisor`, `manager`, `gerente`, `general_manager`, `asistente`/`assistant` de la tienda; `shift_leader` NO tiene permiso para editar asignaciones).
 * - Validación estricta de fechas reales de calendario (`isValidCalendarDateISO`), `station_group` (con soporte de tildes NFD como `'Salón'`) y arreglo `tasks`.
 * - Reemplazo 100% atómico en PostgreSQL mediante `replace_station_assignments_atomic` con control de concurrencia optimista (`expected_revision` -> HTTP 409 en conflicto incluyendo `current_revision` y `revisions: { ALL, AM, PM }`).
 * - GET y la lectura previa AM usan paginación exacta y comparan la revisión antes/después; conteo ausente, variable o revisión modificada abortan la lectura.
 * - La clonación de semana completa requiere confirmación explícita y `expected_revision` del rango destino para impedir sobrescribir cambios concurrentes.
 * @dataFlow
 * - Lee/escribe `public.station_assignments` vía RPC transaccional.
 * @notes
 * - Remediación integral de hallazgos A12, A13, A16, A18 y Hallazgo 2 de permisos/validación (2026-10-20).
 * - Fail-closed de lecturas paginadas y control de revisión estable en rango (2026-10-21).
 * - 2026-11-19 (Paquete 2A): Eliminada llave duplicada `data: rows` en respuesta `include_meta=1` tras verificar que el 100% de consumidores (`AsignacionDiariaTab.tsx:1162, 1637`) leen `assignments`, reduciendo a la mitad el payload JSON.
 * - 2026-11-25: Soporte completo para `gerente`/`general_manager`/`shift leader`, validación de empleados sin truncamiento de 1,000 filas (incluyendo `schedules`/`users` y `store_ids` serializados) y retorno de `current_revision` + `revisions` en respuestas HTTP 409.
 */

const MAX_ROLES_GET_DAYS = 65

const STATION_ASSIGNMENT_SELECT_WITH_EMP = `
    id,
    store_id,
    employee_id,
    assignment_date,
    station_group,
    main_station,
    sub_position,
    tasks,
    is_closing,
    created_at,
    updated_at,
    toast_employees (
        id,
        first_name,
        last_name
    )
`

const ALLOWED_VIEW_ROLES = [
    'admin',
    'supervisor',
    'manager',
    'gerente',
    'general_manager',
    'asistente',
    'assistant',
    'planificador',
    'shift_leader',
    'shift leader',
    'shiftleader',
    'employee',
]

const ALLOWED_EDIT_ROLES = [
    'admin',
    'supervisor',
    'manager',
    'gerente',
    'general_manager',
    'asistente',
    'assistant',
]

function parseSafeStoreIds(raw: unknown): string[] {
    if (Array.isArray(raw)) {
        return raw.map((v) => String(v ?? '').trim()).filter(Boolean)
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (!trimmed) return []
        try {
            const parsed = JSON.parse(trimmed)
            if (Array.isArray(parsed)) {
                return parsed.map((v) => String(v ?? '').trim()).filter(Boolean)
            }
            if (parsed !== null && parsed !== undefined) {
                return [String(parsed).trim()].filter(Boolean)
            }
        } catch {
            return trimmed
                .replace(/^[\[{]+|[\]}]+$/g, '')
                .split(',')
                .map((s) => s.replace(/^["']+|["']+$/g, '').trim())
                .filter(Boolean)
        }
    }
    return []
}

const VALID_CANONICAL_STATIONS_NORM = new Set(
    CANONICAL_STATIONS_CATALOG.flatMap(s => [
        normalizeText(s.station),
        ...Array.from(getPositionMatchCandidates(s.station)).map(normalizeText),
    ])
)

const CANONICAL_STATION_BY_ALIAS_NORM = new Map(
    CANONICAL_STATIONS_CATALOG.flatMap(s =>
        Array.from(new Set([s.station, ...getPositionMatchCandidates(s.station)])).map(
            alias => [normalizeText(alias), s] as const
        )
    )
)

function normalizePersonKey(raw: unknown): string {
    return normalizeText(String(raw || ''))
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/z/g, 's')
}

function addDaysISO(dateStr: string, days: number): string {
    const d = new Date(`${dateStr}T12:00:00Z`)
    d.setUTCDate(d.getUTCDate() + days)
    return d.toISOString().split('T')[0]
}

const DB_IN_CHUNK_SIZE = 150

async function readAssignmentsRevision(
    storeId: string,
    startDate: string,
    endDate: string,
    activeShift: 'AM' | 'PM' | null
): Promise<{ revision: string | null; error: { message: string } | null }> {
    const result = await supabaseAdmin.rpc('get_station_assignments_revision', {
        p_store_id: storeId,
        p_start_date: startDate,
        p_end_date: endDate,
        p_active_shift: activeShift,
    })
    if (result.error) return { revision: null, error: { message: result.error.message } }
    return {
        revision: typeof result.data === 'string' && result.data.trim() ? result.data : null,
        error: null,
    }
}

interface AssignmentsRevisionsBundle {
    ALL: string
    AM: string
    PM: string
}

async function readAssignmentsRevisionsBundle(
    storeId: string,
    startDate: string,
    endDate: string
): Promise<{ revisions: AssignmentsRevisionsBundle | null; error: { message: string } | null }> {
    const result = await supabaseAdmin.rpc('get_station_assignments_revisions_bundle', {
        p_store_id: storeId,
        p_start_date: startDate,
        p_end_date: endDate,
    })

    if (!result.error && result.data && typeof result.data === 'object') {
        const raw = result.data as Record<string, unknown>
        const revAll = typeof raw.ALL === 'string' && raw.ALL.trim() ? raw.ALL.trim() : null
        const revAm = typeof raw.AM === 'string' && raw.AM.trim() ? raw.AM.trim() : null
        const revPm = typeof raw.PM === 'string' && raw.PM.trim() ? raw.PM.trim() : null
        if (revAll && revAm && revPm) {
            return { revisions: { ALL: revAll, AM: revAm, PM: revPm }, error: null }
        }
    }

    // Graceful fallback if bundle RPC is unavailable in an older DB environment
    const [allRes, amRes, pmRes] = await Promise.all([
        readAssignmentsRevision(storeId, startDate, endDate, null),
        readAssignmentsRevision(storeId, startDate, endDate, 'AM'),
        readAssignmentsRevision(storeId, startDate, endDate, 'PM'),
    ])
    if (allRes.error || !allRes.revision) {
        return { revisions: null, error: allRes.error || { message: 'No se pudo obtener la revisión de las asignaciones' } }
    }
    return {
        revisions: {
            ALL: allRes.revision,
            AM: amRes.revision || allRes.revision,
            PM: pmRes.revision || allRes.revision,
        },
        error: null,
    }
}

export async function GET(req: Request) {
    try {
        const user = await getServerUser(req)
        if (!user) {
            return NextResponse.json({ error: 'No autenticado. Inicie sesión.' }, { status: 401 })
        }

        const { searchParams } = new URL(req.url)
        const store_id = searchParams.get('store_id')
        const start_date = searchParams.get('start_date')
        const end_date = searchParams.get('end_date')
        const active_shift = searchParams.get('active_shift')
        const include_meta = searchParams.get('include_meta') === '1'
        const revision_only = searchParams.get('revision_only') === '1'

        if (!store_id || !start_date || !end_date) {
            return NextResponse.json({ error: 'Faltan parámetros requeridos (store_id, start_date, end_date)' }, { status: 400 })
        }

        if (!isValidCalendarDateISO(start_date) || !isValidCalendarDateISO(end_date)) {
            return NextResponse.json({ error: 'Fecha inválida o inexistente en el calendario (use YYYY-MM-DD)' }, { status: 400 })
        }

        if (start_date > end_date) {
            return NextResponse.json({ error: 'El rango de fechas es inválido: start_date no puede ser mayor que end_date' }, { status: 400 })
        }

        const getDiffDays = Math.round(
            (new Date(`${end_date}T00:00:00Z`).getTime() - new Date(`${start_date}T00:00:00Z`).getTime()) /
                (1000 * 60 * 60 * 24)
        )
        if (!Number.isFinite(getDiffDays) || getDiffDays > MAX_ROLES_GET_DAYS) {
            return NextResponse.json(
                {
                    error: `El rango de fechas excede el máximo permitido (${MAX_ROLES_GET_DAYS} días)`,
                    code: 'DATE_RANGE_TOO_LARGE',
                },
                { status: 400 }
            )
        }

        const authScope = await authorizeStoreScope(user, store_id, supabaseAdmin, {
            allowEmployeeRead: true,
            requireWrite: false,
            action: 'view',
            allowedRoles: ALLOWED_VIEW_ROLES,
        })
        if (!authScope.authorized) {
            return NextResponse.json({ error: authScope.error || 'Acceso denegado a esta sucursal' }, { status: authScope.status })
        }

        let canonicalStoreGuid = authScope.canonicalExternalId || ''
        if (!canonicalStoreGuid) {
            const cachedStore = await resolveCachedStore(store_id, supabaseAdmin)
            canonicalStoreGuid = cachedStore?.external_id || store_id
        }

        const noCacheHeaders = {
            'Cache-Control': 'no-store, no-cache, must-revalidate',
        }

        if (revision_only) {
            const revisionResult = await readAssignmentsRevision(canonicalStoreGuid, start_date, end_date, null)
            if (revisionResult.error || !revisionResult.revision) {
                return NextResponse.json(
                    { error: revisionResult.error?.message || 'No se pudo obtener la revisión de las asignaciones' },
                    { status: 500 }
                )
            }
            return NextResponse.json(
                { revision: revisionResult.revision },
                { headers: { ...noCacheHeaders, 'X-Assignments-Revision': revisionResult.revision } }
            )
        }

        const pageSize = 500
        const fetchAssignmentsPage = async (offset: number, limit: number) => {
            const res = await supabaseAdmin
                .from('station_assignments')
                .select(STATION_ASSIGNMENT_SELECT_WITH_EMP, { count: 'exact' })
                .eq('store_id', canonicalStoreGuid)
                .gte('assignment_date', start_date)
                .lte('assignment_date', end_date)
                .order('assignment_date', { ascending: true })
                .order('id', { ascending: true })
                .range(offset, offset + limit - 1)
            return {
                data: res.data,
                error: res.error ? { message: res.error.message } : null,
                count: res.count,
            }
        }

        // Fast single-page path (daily/weekly polls fit in 1 MVCC snapshot -> 1 revision RPC instead of 4)
        const firstPage = await fetchAssignmentsPage(0, pageSize)
        if (firstPage.error || !Array.isArray(firstPage.data)) {
            return NextResponse.json(
                { error: firstPage.error?.message || 'Lectura incompleta de asignaciones' },
                { status: 500 }
            )
        }
        if (
            typeof firstPage.count !== 'number' ||
            !Number.isSafeInteger(firstPage.count) ||
            firstPage.count < 0
        ) {
            return NextResponse.json(
                { error: 'La base de datos no devolvió un conteo exacto válido; lectura abortada.' },
                { status: 500 }
            )
        }

        let rawRows: any[] = firstPage.data
        let revision: string | null = null
        let revisionsBundle: AssignmentsRevisionsBundle | null = null

        const parseRevisionRowCount = (rev: string | null): number | null => {
            if (!rev) return null
            const colonIdx = rev.indexOf(':')
            if (colonIdx <= 0) return null
            const n = Number(rev.slice(0, colonIdx))
            return Number.isSafeInteger(n) && n >= 0 ? n : null
        }

        let usedFastSinglePage = false
        if (firstPage.data.length >= firstPage.count) {
            if (include_meta) {
                const bundleRes = await readAssignmentsRevisionsBundle(canonicalStoreGuid, start_date, end_date)
                if (bundleRes.error || !bundleRes.revisions) {
                    return NextResponse.json(
                        { error: bundleRes.error?.message || 'No se pudo confirmar una revisión estable de las asignaciones' },
                        { status: 500 }
                    )
                }
                const bundleCount = parseRevisionRowCount(bundleRes.revisions.ALL)
                if (bundleCount === null || bundleCount === firstPage.data.length) {
                    revisionsBundle = bundleRes.revisions
                    revision = bundleRes.revisions.ALL
                    usedFastSinglePage = true
                }
            } else {
                const revRes = await readAssignmentsRevision(canonicalStoreGuid, start_date, end_date, null)
                if (revRes.error || !revRes.revision) {
                    return NextResponse.json(
                        { error: revRes.error?.message || 'No se pudo confirmar una revisión estable de las asignaciones' },
                        { status: 500 }
                    )
                }
                const revCount = parseRevisionRowCount(revRes.revision)
                if (revCount === null || revCount === firstPage.data.length) {
                    revision = revRes.revision
                    usedFastSinglePage = true
                }
            }
        }

        if (!usedFastSinglePage) {
            const multiPageRes = await fetchCompleteRangeAssignments<any>({
                fetchPage: fetchAssignmentsPage,
                fetchRevision: () => readAssignmentsRevision(canonicalStoreGuid, start_date, end_date, null),
                pageSize,
                maxRows: 10000,
            })
            if (multiPageRes.error || multiPageRes.isComplete === false || !multiPageRes.endRevision) {
                return NextResponse.json(
                    {
                        error:
                            multiPageRes.error?.message ||
                            multiPageRes.incompletenessReason ||
                            'Lectura incompleta de asignaciones',
                    },
                    { status: 500 }
                )
            }
            rawRows = multiPageRes.data || []
            revision = multiPageRes.endRevision
            if (include_meta) {
                const bundleRes = await readAssignmentsRevisionsBundle(canonicalStoreGuid, start_date, end_date)
                if (bundleRes.revisions) {
                    revisionsBundle = bundleRes.revisions
                    revision = bundleRes.revisions.ALL
                }
            }
        }

        const rows = rawRows.map((row: any) => ({
            ...row,
            sub_position: normalizeAssignmentSubPosition(row.main_station, row.sub_position, 'AM'),
        }))

        if (include_meta) {
            return NextResponse.json(
                {
                    assignments: rows,
                    revision,
                    revisions: revisionsBundle || {
                        ALL: revision,
                        AM: revision,
                        PM: revision,
                    },
                },
                { headers: { ...noCacheHeaders, 'X-Assignments-Revision': revision || '' } }
            )
        }

        return NextResponse.json(rows, {
            headers: { ...noCacheHeaders, 'X-Assignments-Revision': revision || '' }
        })
    } catch (error: any) {
        return NextResponse.json({ error: error.message }, { status: 500 })
    }
}

export async function POST(req: Request) {
    try {
        const user = await getServerUser(req)
        if (!user) {
            return NextResponse.json({ error: 'No autorizado. Inicie sesión.' }, { status: 401 })
        }

        const body = await req.json()
        const {
            assignments,
            cleared_assignments,
            replace_all_shifts_confirmed,
            store_id,
            start_date,
            end_date,
            active_shift,
            expected_revision,
        } = body

        if (!assignments || !Array.isArray(assignments) || !store_id || !start_date || !end_date) {
            return NextResponse.json(
                { error: 'Faltan parámetros críticos (assignments, store_id, start_date, end_date)' },
                { status: 400 }
            )
        }

        if (!isValidCalendarDateISO(String(start_date)) || !isValidCalendarDateISO(String(end_date))) {
            return NextResponse.json(
                { error: 'Fecha inválida o inexistente en start_date o end_date (use YYYY-MM-DD)' },
                { status: 400 }
            )
        }

        // Validación estricta de orden cronológico SIN Math.abs (A16)
        const startMs = new Date(`${start_date}T00:00:00Z`).getTime()
        const endMs = new Date(`${end_date}T00:00:00Z`).getTime()
        if (isNaN(startMs) || isNaN(endMs) || endMs < startMs) {
            return NextResponse.json(
                { error: 'El rango de fechas es inválido: end_date no puede ser anterior a start_date' },
                { status: 400 }
            )
        }

        const diffDays = Math.round((endMs - startMs) / (1000 * 60 * 60 * 24))
        if (diffDays > 14) {
            return NextResponse.json(
                { error: 'El rango de fechas no puede exceder 14 días' },
                { status: 400 }
            )
        }

        if (active_shift !== undefined && active_shift !== null && active_shift !== 'AM' && active_shift !== 'PM') {
            return NextResponse.json(
                { error: 'Parámetro active_shift inválido (debe ser AM o PM)' },
                { status: 400 }
            )
        }

        const fullWeekCheck = validateFullWeekClonePayload({
            activeShift: active_shift,
            replaceAllShiftsConfirmed: replace_all_shifts_confirmed,
            assignmentsCount: assignments.length,
        })
        if (!fullWeekCheck.ok) {
            return NextResponse.json(
                { error: fullWeekCheck.error, code: fullWeekCheck.code },
                { status: fullWeekCheck.status }
            )
        }

        if (active_shift == null && (typeof expected_revision !== 'string' || !expected_revision.trim())) {
            return NextResponse.json(
                {
                    error: 'La clonación de semana completa requiere la revisión actual de destino para evitar sobrescribir cambios concurrentes.',
                    code: 'EXPECTED_REVISION_REQUIRED',
                },
                { status: 400 }
            )
        }

        const authScope = await authorizeStoreScope(user, store_id, supabaseAdmin, {
            allowEmployeeRead: false,
            requireWrite: true,
            action: 'edit_assignments',
            allowedRoles: ALLOWED_EDIT_ROLES,
        })
        if (!authScope.authorized) {
            return NextResponse.json({ error: authScope.error || 'Acceso denegado a esta tienda' }, { status: authScope.status })
        }

        let canonicalStoreGuid = authScope.canonicalExternalId || ''
        let canonicalStoreNum: number | null =
            authScope.canonicalNumericId !== undefined && authScope.canonicalNumericId !== null
                ? Number(authScope.canonicalNumericId)
                : null

        if (!canonicalStoreGuid || canonicalStoreNum === null) {
            const cachedStore = await resolveCachedStore(store_id, supabaseAdmin)
            if (cachedStore) {
                if (!canonicalStoreGuid && cachedStore.external_id) {
                    canonicalStoreGuid = cachedStore.external_id
                }
                if (canonicalStoreNum === null && Number.isFinite(cachedStore.id)) {
                    canonicalStoreNum = cachedStore.id
                }
            }
        }
        if (!canonicalStoreGuid) {
            canonicalStoreGuid = String(store_id).trim()
        }

        // Validar cada elemento de assignments antes de tocar la base de datos (A16 / Hallazgo 2)
        const distinctEmployeeIds = new Set<string>()
        const processedAssignments: Array<{
            employee_id: string
            assignment_date: string
            main_station: string
            sub_position: string
            station_group: string
            is_closing: boolean
            tasks: string[]
        }> = []

        for (let i = 0; i < assignments.length; i++) {
            const a = assignments[i]
            if (!a || typeof a !== 'object') {
                return NextResponse.json({ error: `Asignación inválida en índice ${i}` }, { status: 400 })
            }

            const empId = String(a.employee_id || '').trim()
            const assignDate = String(a.assignment_date || '').trim()
            const rawMainStation = String(a.main_station || a.sub_position || '').trim()
            const rawSubPosition = String(a.sub_position || a.main_station || '').trim()
            const cleanMainStation = stripLiteralShiftSuffix(rawMainStation)

            if (!empId) {
                return NextResponse.json({ error: `Falta employee_id en asignación #${i + 1}` }, { status: 400 })
            }

            if (!isValidCalendarDateISO(assignDate) || assignDate < start_date || assignDate > end_date) {
                return NextResponse.json(
                    { error: `La fecha de asignación (${assignDate}) es inválida o está fuera del rango autorizado [${start_date}, ${end_date}]` },
                    { status: 400 }
                )
            }

            if (!cleanMainStation || !rawSubPosition) {
                return NextResponse.json(
                    { error: `Falta main_station o sub_position en asignación #${i + 1}` },
                    { status: 400 }
                )
            }

            let normalizedSubPosition = rawSubPosition
            if (active_shift) {
                const oppositeShift = active_shift === 'AM' ? 'PM' : 'AM'
                const subSuffix = extractLiteralShiftSuffix(rawSubPosition)
                const mainSuffix = extractLiteralShiftSuffix(rawMainStation)
                if (subSuffix === oppositeShift || mainSuffix === oppositeShift) {
                    return NextResponse.json(
                        { error: `Incoherencia de turno: la asignación "${rawSubPosition}" / "${rawMainStation}" no coincide con active_shift "${active_shift}"` },
                        { status: 400 }
                    )
                }
                if (subSuffix !== active_shift) {
                    normalizedSubPosition = normalizeAssignmentSubPosition(
                        rawMainStation,
                        rawSubPosition,
                        active_shift
                    )
                }
            } else {
                normalizedSubPosition = normalizeAssignmentSubPosition(
                    rawMainStation,
                    rawSubPosition,
                    'AM'
                )
            }

            // Validar que la estación exista en el catálogo canónico o sea una estación reconocida
            const normMain = normalizeText(cleanMainStation)
            if (!VALID_CANONICAL_STATIONS_NORM.has(normMain)) {
                const { data: posCheck } = await supabaseAdmin
                    .from('position_activities')
                    .select('position_key')
                    .ilike('position_key', cleanMainStation)
                    .limit(1)
                if (!posCheck || posCheck.length === 0) {
                    return NextResponse.json(
                        { error: `La estación "${cleanMainStation}" no existe en el catálogo oficial de estaciones` },
                        { status: 400 }
                    )
                }
            }

            if (a.station_group !== undefined && a.station_group !== null && String(a.station_group).trim() !== '') {
                if (!isValidStationGroup(String(a.station_group))) {
                    return NextResponse.json(
                        { error: `station_group inválido ("${a.station_group}") en asignación #${i + 1}` },
                        { status: 400 }
                    )
                }
            }

            if (a.tasks !== undefined && a.tasks !== null) {
                if (!Array.isArray(a.tasks) || a.tasks.length > 100) {
                    return NextResponse.json(
                        { error: `Formato de tasks inválido o excede el límite permitido (máx 100) en asignación #${i + 1}` },
                        { status: 400 }
                    )
                }
                for (let tIdx = 0; tIdx < a.tasks.length; tIdx++) {
                    const taskItem = a.tasks[tIdx]
                    if (typeof taskItem !== 'string' || taskItem.trim().length > 300) {
                        return NextResponse.json(
                            { error: `Tarea inválida en asignación #${i + 1}, índice ${tIdx}` },
                            { status: 400 }
                        )
                    }
                }
            }

            // Normalizar station_group en minúsculas ('front', 'kitchen', 'drivethru', 'leadership', 'extras')
            // y canonicalizar main_station + sub_position para que alias (ej. "Caja 1 / Salon", "Ventanilla 1")
            // nunca aparezcan vacantes ni sin actividades en el Tablero.
            const canonicalEntry = CANONICAL_STATION_BY_ALIAS_NORM.get(normMain)
            const canonicalMainStation = canonicalEntry ? canonicalEntry.station : cleanMainStation
            const resolvedShiftSuffix: 'AM' | 'PM' =
                active_shift === 'PM'
                    ? 'PM'
                    : active_shift === 'AM'
                      ? 'AM'
                      : extractLiteralShiftSuffix(normalizedSubPosition) === 'PM'
                        ? 'PM'
                        : 'AM'
            const canonicalSubPosition = `${canonicalMainStation}_${resolvedShiftSuffix}`
            const rawGroup = String(
                a.station_group || canonicalEntry?.group || 'front'
            )
                .trim()
                .normalize('NFD')
                .replace(/[\u0300-\u036f]/g, '')
                .toLowerCase()
            const normalizedGroup =
                rawGroup === 'salon'
                    ? 'front'
                    : rawGroup === 'cocina'
                      ? 'kitchen'
                      : rawGroup

            const sanitizedTasks: string[] = Array.isArray(a.tasks)
                ? a.tasks.map((t: string) => t.trim()).filter(Boolean)
                : []

            distinctEmployeeIds.add(empId)
            processedAssignments.push({
                employee_id: empId,
                assignment_date: assignDate,
                main_station: canonicalMainStation,
                sub_position: canonicalSubPosition,
                station_group: normalizedGroup,
                is_closing: Boolean(a.is_closing),
                tasks: sanitizedTasks,
            })
        }

        // Blindaje Hallazgo C: Si se guarda el turno AM, consultar todas las filas del rango [start_date, end_date]
        // para la sucursal y verificar literalmente los sufijos "_AM" y "_PM" (sin comodín "_" de SQL LIKE).
        // Si la lectura falla, detener inmediatamente el guardado (fail-closed) y NO invocar la RPC de reemplazo.
        let finalAssignmentsToPersist = processedAssignments
        let unsuffixedResolutionAudit: ReturnType<typeof prepareSafeAssignmentsBeforeRpc> extends infer R
            ? R extends { ok: true; resolutionAudit: infer A }
                ? A
                : never
            : never = []

        if (active_shift === 'AM') {
            const existingRangeQueryResult = await fetchCompleteRangeAssignments<{
                id?: string | number | null
                store_id?: string | number | null
                employee_id?: string | number | null
                assignment_date?: string | null
                main_station?: string | null
                sub_position?: string | null
                station_group?: string | null
                is_closing?: boolean | null
                tasks?: string[] | null
            }>({
                fetchPage: async (offset, limit) => {
                    const res = await supabaseAdmin
                        .from('station_assignments')
                        .select(
                            'id, store_id, employee_id, assignment_date, main_station, sub_position, station_group, is_closing, tasks',
                            { count: 'exact' }
                        )
                        .eq('store_id', canonicalStoreGuid)
                        .gte('assignment_date', start_date)
                        .lte('assignment_date', end_date)
                        .order('assignment_date', { ascending: true })
                        .order('id', { ascending: true })
                        .range(offset, offset + limit - 1)
                    return {
                        data: res.data,
                        error: res.error ? { message: res.error.message } : null,
                        count: res.count,
                    }
                },
                fetchRevision: () => readAssignmentsRevision(canonicalStoreGuid, start_date, end_date, 'AM'),
                pageSize: 500,
                maxRows: 10000,
            })

            const scopedClearedList: ClearedStationAssignmentScope[] = Array.isArray(cleared_assignments)
                ? cleared_assignments
                      .filter((item: unknown): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
                      .map((item) => ({
                          store_id: String(item.store_id || canonicalStoreGuid).trim(),
                          assignment_date: String(item.assignment_date || '').trim(),
                          main_station: item.main_station ? String(item.main_station).trim() : null,
                          sub_position: String(item.sub_position || item.main_station || '').trim(),
                      }))
                : []

            const safePrep = prepareSafeAssignmentsBeforeRpc({
                activeShift: 'AM',
                storeId: canonicalStoreGuid,
                incomingAssignments: processedAssignments,
                clearedAssignments: scopedClearedList,
                existingRangeQueryResult,
            })

            if (!safePrep.ok) {
                return NextResponse.json(
                    {
                        error: safePrep.error,
                        code: safePrep.code,
                        details: safePrep.details,
                    },
                    { status: safePrep.status }
                )
            }

            finalAssignmentsToPersist = safePrep.assignments
            unsuffixedResolutionAudit = safePrep.resolutionAudit
            for (const item of finalAssignmentsToPersist) {
                if (item.employee_id) distinctEmployeeIds.add(String(item.employee_id))
            }
        }

        // Verificar que todos los employee_id existan y pertenezcan o tengan turno/horario en la sucursal (A16, sin truncamiento de 1,000 filas)
        if (distinctEmployeeIds.size > 0) {
            const empIdList = Array.from(distinctEmployeeIds)
            const empMap = new Map<string, any>()

            for (let i = 0; i < empIdList.length; i += DB_IN_CHUNK_SIZE) {
                const chunk = empIdList.slice(i, i + DB_IN_CHUNK_SIZE)
                const empRes = await supabaseAdmin
                    .from('toast_employees')
                    .select('id, toast_guid, first_name, last_name, chosen_name, email, store_ids')
                    .in('id', chunk)
                if (empRes.error) {
                    return NextResponse.json({ error: empRes.error.message }, { status: 500 })
                }
                for (const row of empRes.data || []) {
                    empMap.set(String(row.id), row)
                }
            }

            const unresolvedIds = new Set<string>()
            for (const empId of empIdList) {
                const empRow = empMap.get(empId)
                if (!empRow) {
                    return NextResponse.json(
                        { error: `El empleado (${empId}) no existe en el padrón de empleados` },
                        { status: 400 }
                    )
                }

                const empEmailLower = String(empRow.email || '').trim().toLowerCase()
                const empFullClean = normalizeText(`${empRow.first_name || ''} ${empRow.last_name || ''}`)
                    .replace(/[^a-z0-9\s]/g, ' ')
                    .replace(/\s+/g, ' ')
                    .trim()
                const isVirtualOrBotEmp =
                    empEmailLower.endsWith('@toasttab.com') ||
                    empEmailLower.endsWith('@tryotter.com') ||
                    empFullClean === 'default online ordering' ||
                    empFullClean === 'online ordering' ||
                    empFullClean === 'tds driver' ||
                    empFullClean === 'delivery service driver' ||
                    empFullClean === 'kiosk' ||
                    empFullClean === 'kiosk kiosk' ||
                    empFullClean === 'resturant default' ||
                    empFullClean === 'restaurant default' ||
                    empFullClean === 'gavilan sg' ||
                    empFullClean === 'syed azhar' ||
                    empFullClean === 'syed azhar sr'

                if (isVirtualOrBotEmp) {
                    return NextResponse.json(
                        { error: `No se permite asignar cuentas virtuales o de sistema POS (${empRow.first_name || empId}) a estaciones operativas` },
                        { status: 400 }
                    )
                }

                const storeIdsArr = parseSafeStoreIds(empRow.store_ids)
                const belongsByStoreIds =
                    storeIdsArr.includes(canonicalStoreGuid) ||
                    (canonicalStoreNum !== null && storeIdsArr.includes(String(canonicalStoreNum)))

                if (!belongsByStoreIds) {
                    unresolvedIds.add(empId)
                }
            }

            if (unresolvedIds.size > 0) {
                const scanStoreMembershipPaginated = async (
                    table: 'shifts' | 'station_assignments',
                    dateColumn: 'shift_date' | 'assignment_date',
                    targetIds: string[]
                ): Promise<{ found: Set<string>; error: string | null }> => {
                    const found = new Set<string>()
                    const pageSize = 1000
                    for (let c = 0; c < targetIds.length; c += DB_IN_CHUNK_SIZE) {
                        const idChunk = targetIds.slice(c, c + DB_IN_CHUNK_SIZE).filter((id) => !found.has(id))
                        if (idChunk.length === 0) continue
                        const chunkFound = new Set<string>()
                        for (let page = 0; page < 25 && chunkFound.size < idChunk.length; page++) {
                            const offset = page * pageSize
                            const res = await supabaseAdmin
                                .from(table)
                                .select('id, employee_id')
                                .eq('store_id', canonicalStoreGuid)
                                .in('employee_id', idChunk)
                                .order(dateColumn, { ascending: false })
                                .order('id', { ascending: true })
                                .range(offset, offset + pageSize - 1)
                            if (res.error) return { found, error: res.error.message }
                            const batch = res.data || []
                            for (const r of batch) {
                                if (r?.employee_id) {
                                    const empStr = String(r.employee_id)
                                    found.add(empStr)
                                    chunkFound.add(empStr)
                                }
                            }
                            if (batch.length < pageSize) break
                        }
                    }
                    return { found, error: null }
                }

                const pendingArr = Array.from(unresolvedIds)
                const [shiftsCheck, assignCheck] = await Promise.all([
                    scanStoreMembershipPaginated('shifts', 'shift_date', pendingArr),
                    scanStoreMembershipPaginated('station_assignments', 'assignment_date', pendingArr),
                ])

                if (shiftsCheck.error || assignCheck.error) {
                    return NextResponse.json(
                        { error: (shiftsCheck.error || assignCheck.error)! },
                        { status: 500 }
                    )
                }

                for (const id of shiftsCheck.found) unresolvedIds.delete(id)
                for (const id of assignCheck.found) unresolvedIds.delete(id)
            }

            if (unresolvedIds.size > 0 && canonicalStoreNum !== null) {
                const schedWindowStart = addDaysISO(String(start_date), -60)
                const schedWindowEnd = addDaysISO(String(end_date), 14)

                const fetchStoreScheduleUserIds = async (): Promise<number[]> => {
                    const ids = new Set<number>()
                    const pageSize = 1000
                    for (let page = 0; page < 10; page++) {
                        const offset = page * pageSize
                        const { data: batch, error: batchErr } = await supabaseAdmin
                            .from('schedules')
                            .select('id, user_id')
                            .eq('store_id', canonicalStoreNum)
                            .gte('date', schedWindowStart)
                            .lte('date', schedWindowEnd)
                            .order('date', { ascending: false })
                            .order('id', { ascending: true })
                            .range(offset, offset + pageSize - 1)
                        if (batchErr || !Array.isArray(batch)) break
                        for (const s of batch) {
                            const n = s?.user_id !== null && s?.user_id !== undefined ? Number(s.user_id) : NaN
                            if (Number.isFinite(n)) ids.add(n)
                        }
                        if (batch.length < pageSize) break
                    }
                    return Array.from(ids)
                }

                const [storeUsersRes, schedUserIds] = await Promise.all([
                    supabaseAdmin
                        .from('users')
                        .select('id, full_name, email, toast_guid, store_id')
                        .eq('store_id', canonicalStoreNum),
                    fetchStoreScheduleUserIds(),
                ])

                const candidateUsers: any[] = [...(storeUsersRes.data || [])]
                const seenUserIds = new Set(candidateUsers.map((u) => Number(u.id)))
                const extraUserIds = schedUserIds.filter((uid) => !seenUserIds.has(uid))
                for (let c = 0; c < extraUserIds.length; c += DB_IN_CHUNK_SIZE) {
                    const chunk = extraUserIds.slice(c, c + DB_IN_CHUNK_SIZE)
                    const { data: extraUsers } = await supabaseAdmin
                        .from('users')
                        .select('id, full_name, email, toast_guid, store_id')
                        .in('id', chunk)
                    if (Array.isArray(extraUsers)) candidateUsers.push(...extraUsers)
                }

                for (const empId of Array.from(unresolvedIds)) {
                    const empRow = empMap.get(empId)
                    if (!empRow) continue
                    const eGuid = String(empRow.toast_guid || '').trim()
                    const eEmail = String(empRow.email || '').trim().toLowerCase()
                    const eFullNorm = normalizePersonKey(`${empRow.first_name || ''} ${empRow.last_name || ''}`)
                    const eChosenNorm = normalizePersonKey(`${empRow.chosen_name || ''} ${empRow.last_name || ''}`)

                    const matchedUser = candidateUsers.find((u) => {
                        const uGuid = String(u?.toast_guid || '').trim()
                        const uEmail = String(u?.email || '').trim().toLowerCase()
                        const uNameNorm = normalizePersonKey(u?.full_name || '')
                        if (eGuid && uGuid && eGuid === uGuid) return true
                        if (eEmail && uEmail && eEmail === uEmail) return true
                        if (uNameNorm && (uNameNorm === eFullNorm || (Boolean(eChosenNorm) && uNameNorm === eChosenNorm))) {
                            return true
                        }
                        return false
                    })
                    if (matchedUser) {
                        unresolvedIds.delete(empId)
                    }
                }
            }

            if (unresolvedIds.size > 0) {
                const firstInvalid = Array.from(unresolvedIds)[0]
                return NextResponse.json(
                    { error: `El empleado (${firstInvalid}) no pertenece ni tiene turnos asignados en esta sucursal` },
                    { status: 400 }
                )
            }
        }

        // Ejecutar reemplazo 100% atómico dentro de una única transacción en PostgreSQL (A12, A13)
        const { data: rpcResult, error: rpcError } = await supabaseAdmin.rpc(
            'replace_station_assignments_atomic',
            {
                p_store_id: canonicalStoreGuid,
                p_start_date: start_date,
                p_end_date: end_date,
                p_active_shift: active_shift || null,
                p_expected_revision: expected_revision || null,
                p_assignments: finalAssignmentsToPersist,
            }
        )

        if (rpcError) {
            if (rpcError.message?.includes('CONFLICT_REVISION_MISMATCH')) {
                const bundleRes = await readAssignmentsRevisionsBundle(
                    canonicalStoreGuid,
                    String(start_date),
                    String(end_date)
                )
                const revAll = bundleRes.revisions?.ALL || null
                const revAm = bundleRes.revisions?.AM || revAll
                const revPm = bundleRes.revisions?.PM || revAll
                const currentScopedRevision =
                    active_shift === 'AM'
                        ? revAm
                        : active_shift === 'PM'
                          ? revPm
                          : revAll

                return NextResponse.json(
                    {
                        error: 'Las asignaciones fueron modificadas por otra sesión antes de guardar. Recarga para ver los cambios más recientes.',
                        code: 'CONFLICT_REVISION_MISMATCH',
                        details: rpcError.message,
                        current_revision: currentScopedRevision,
                        revisions: {
                            ALL: revAll,
                            AM: revAm,
                            PM: revPm,
                        },
                    },
                    { status: 409 }
                )
            }
            throw rpcError
        }

        const writtenRev =
            typeof rpcResult?.new_revision === 'string' && rpcResult.new_revision.trim()
                ? rpcResult.new_revision.trim()
                : null

        const bundleRes = await readAssignmentsRevisionsBundle(
            canonicalStoreGuid,
            String(start_date),
            String(end_date)
        )
        const revAll = bundleRes.revisions?.ALL || writtenRev || null
        const revAm = bundleRes.revisions?.AM || (active_shift === 'AM' ? writtenRev : null) || revAll
        const revPm = bundleRes.revisions?.PM || (active_shift === 'PM' ? writtenRev : null) || revAll

        return NextResponse.json({
            success: true,
            revision: writtenRev || revAll,
            revisions: {
                ALL: revAll,
                AM: revAm,
                PM: revPm,
            },
            deleted_count: rpcResult?.deleted_count ?? 0,
            inserted_count: rpcResult?.inserted_count ?? finalAssignmentsToPersist.length,
            unsuffixed_resolution_audit: unsuffixedResolutionAudit,
        })
    } catch (error: any) {
        console.error('CRITICAL SAVE ERROR:', error)
        return NextResponse.json(
            {
                error: 'Error al persistir en base de datos',
                details: error.message,
            },
            { status: 500 }
        )
    }
}
