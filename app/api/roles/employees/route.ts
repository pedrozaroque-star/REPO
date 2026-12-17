import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'

export const dynamic = 'force-dynamic'
export const maxDuration = 30
import { getServerUser, authorizeStoreScope, resolveCachedStore } from '@/lib/auth-server'
import {
    getBusinessDateLA,
    isValidCalendarDateISO,
    normalizeText,
} from '@/lib/actividades-resolution'

/**
 * @module StoreEmployeesRosterAPI
 * @description Endpoint acotado y autenticado del servidor para consultar el padrón operativo real de una sucursal,
 *              turnos diarios (`shifts` + síntesis de liderazgo desde `schedules`) e historial activo para `/actividades` (A24).
 * @businessRules
 * - Pagina de forma determinista `toast_employees`, `shifts`, `station_assignments` y `schedules` (orden DESC por fecha en `-60d..+14d`)
 *   con concurrencia acotada (`<= 3` consultas por ola) para eliminar truncamientos de 1,000 filas sin sobrecargar Supabase.
 * - Bloquea de raíz cuentas virtuales/bots/terminales POS (`@toasttab.com`, `@tryotter.com`, `Default Online Ordering`,
 *   `TDS Driver`, `Kiosk Kiosk`, `Resturant Default`, `Gavilan SG`, `Syed Azhar Sr`, `Delivery Service Driver`, `KDS (internal)`).
 * - Cruza `schedules` + `users` (`is_active = true`, `store_id = canonicalStoreNum`) ignorando usuarios genéricos de terminal
 *   (ej. `full_name = 'Bell'`) y priorizando el registro `toast_employees` local de la sucursal antes de cruzar globalmente.
 * - Preserva el 100% del personal con presencia operativa real en la sucursal (`hasStoreOperationalPresence`):
 *   (a) empleados con `>= 1` turno en `shifts` de esta tienda en `-60d..+14d` (incluyendo préstamos legítimos entre tiendas y
 *       gerentes operativos como Carlos Velazquez exclusivamente en Lynwood #14 donde tiene turnos reales),
 *   (b) líderes activos vinculados a esta sucursal en `users`/`schedules`, y
 *   (c) empleados con asignaciones históricas en `station_assignments` de esta sucursal en la ventana.
 * - Para candidatos sin presencia operativa en esta tienda (`0` turnos en `-60d..+14d`, no líderes locales ni asignados),
 *   excluye perfiles corporativos/multi-tienda replicados por Toast POS en `>= 2` sucursales (con equivalencia ortográfica
 *   `Velazquez`/`Velasquez` `z -> s` y cruce por `email`), cuentas corporativas o de otra sucursal en `public.users`
 *   (activas o inactivas) y perfiles cuyo puesto en `toast_jobs` sea exclusivamente no operativo (`Super User`, `Supervisor`,
 *   `Accounting`, o sin puestos asignados), conservando intactos a cajeros/cocineros/taqueros recién contratados de la tienda.
 * - Mantiene 100% compatibilidad hacia atrás: sin `include_shifts=1` retorna `Employee[]`; con `include_shifts=1` retorna
 *   `{ employees, shifts, week_shift_employee_ids }`.
 * @dataFlow
 * - Cruza `toast_employees`, `toast_jobs`, `shifts`, `station_assignments`, `schedules` y `users` en el servidor vía `supabaseAdmin`.
 * @notes
 * - Remediación 2026-11-25: fix `22P02`, paginación sin tope de 1,000 filas e hidratación unificada `include_shifts=1`.
 * - Remediación 2026-12-01: filtro quirúrgico multi-tienda / corporativo / bots POS en las 15 sucursales (Toast crea 1 fila
 *   por tienda con `store_ids.length = 1` para dueños/admins/supervisores y discrepancia `Velazquez`/`Velasquez`).
 */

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

const STORE_LEADERSHIP_ROLES = new Set([
    'manager',
    'gerente',
    'general_manager',
    'asistente',
    'assistant',
    'shift_leader',
    'shift leader',
    'shiftleader',
])

const CORPORATE_OR_NON_STORE_USER_ROLES = new Set([
    'admin',
    'supervisor',
    'regional_manager',
    'planificador',
    'basecamp',
    'auditor',
    'raquel',
    'external_accounting',
    'accounting',
    'contador',
    'hr',
    'rrhh',
    'corporativo',
    'corp',
    'bodega',
    'it',
])

const VIRTUAL_EMAIL_SUFFIXES = ['@toasttab.com', '@tryotter.com']

const VIRTUAL_TERMINAL_EXACT_NAMES = new Set([
    'default online ordering',
    'online ordering',
    'tds driver',
    'delivery service driver',
    'kiosk',
    'kiosk kiosk',
    'kds',
    'kds internal',
    'restaurant default',
    'resturant default',
    'gavilan sg',
    'syed azhar',
    'syed azhar sr',
])

const GENERIC_NON_PERSON_USER_NAMES = new Set([
    'admin',
    'administrador',
    'kiosk',
    'kiosk kiosk',
    'tablet',
    'tableta',
    'pos',
    'caja',
    'cocina',
    'manager',
    'gerente',
    'rialto',
    'west covina',
    'azusa',
    'la broadway',
    'broadway',
    'la central',
    'central',
    'slauson',
    'hollywood',
    'santa ana',
    'la puente',
    'huntington park',
    'norwalk',
    'bell',
    'lynwood',
    'south gate',
    'downey',
    'bodega',
    'bodega central',
    'restaurant default',
    'resturant default',
    'gavilan sg',
])

const VIRTUAL_ONLY_JOB_TITLES = new Set([
    'delivery service driver',
    'kds (internal)',
    'kds internal',
])

const NON_OPERATIONAL_JOB_TITLES = new Set([
    'super user',
    'superuser',
    'supervisor',
    'willian supervisor',
    'accounting',
    'delivery service driver',
    'kds (internal)',
    'kds internal',
])

const EMPLOYEE_SELECT_COLUMNS =
    'id, toast_guid, first_name, last_name, chosen_name, email, deleted, store_ids, job_references'

const DAY_SHIFT_SELECT_COLUMNS =
    'id, employee_id, store_id, job_id, shift_date, start_time, end_time, status, is_open, is_callback, breaks_schedule'

interface SharedRosterRefCacheEntry {
    expiresAt: number
    toastJobs: any[]
    allUsers: any[]
    allActiveEmployeesRaw: any[]
}

const SHARED_ROSTER_REF_TTL_MS = 3 * 60 * 1000
let sharedRosterRefCache: SharedRosterRefCacheEntry | null = null
let sharedRosterRefInFlight: Promise<SharedRosterRefCacheEntry> | null = null

async function getSharedRosterReferenceData(): Promise<{
    data: SharedRosterRefCacheEntry
    cacheStatus: 'HIT' | 'MISS'
}> {
    const now = Date.now()
    if (sharedRosterRefCache && sharedRosterRefCache.expiresAt > now) {
        return { data: sharedRosterRefCache, cacheStatus: 'HIT' }
    }
    if (sharedRosterRefInFlight) {
        const entry = await sharedRosterRefInFlight
        return { data: entry, cacheStatus: 'HIT' }
    }

    const inFlightPromise = (async () => {
        const [allActiveEmpsRes, allUsersRes, toastJobsRes] = await Promise.all([
            fetchPaginatedRows<any>((offset, limit) =>
                supabaseAdmin
                    .from('toast_employees')
                    .select(EMPLOYEE_SELECT_COLUMNS)
                    .eq('deleted', false)
                    .order('id', { ascending: true })
                    .range(offset, offset + limit - 1)
            ),
            supabaseAdmin
                .from('users')
                .select('id, full_name, email, role, store_id, toast_guid, is_active'),
            supabaseAdmin
                .from('toast_jobs')
                .select('id, guid, title'),
        ])

        if (allActiveEmpsRes.error) {
            throw new Error(allActiveEmpsRes.error.message)
        }
        if (allUsersRes.error) {
            throw new Error(allUsersRes.error.message)
        }
        if (toastJobsRes.error) {
            throw new Error(toastJobsRes.error.message)
        }

        const entry: SharedRosterRefCacheEntry = {
            expiresAt: Date.now() + SHARED_ROSTER_REF_TTL_MS,
            toastJobs: toastJobsRes.data || [],
            allUsers: allUsersRes.data || [],
            allActiveEmployeesRaw: allActiveEmpsRes.data || [],
        }
        sharedRosterRefCache = entry
        return entry
    })().finally(() => {
        if (sharedRosterRefInFlight === inFlightPromise) {
            sharedRosterRefInFlight = null
        }
    })

    sharedRosterRefInFlight = inFlightPromise
    const entry = await inFlightPromise
    return { data: entry, cacheStatus: 'MISS' }
}

function addDaysISO(dateStr: string, days: number): string {
    const d = new Date(`${dateStr}T12:00:00Z`)
    d.setUTCDate(d.getUTCDate() + days)
    return d.toISOString().split('T')[0]
}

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

function normalizeCleanWords(raw: unknown): string {
    return normalizeText(String(raw || ''))
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
}

function normalizePersonKey(raw: unknown): string {
    return normalizeCleanWords(raw).replace(/z/g, 's')
}

function normalizeRealEmail(raw: unknown): string {
    const e = String(raw || '').trim().toLowerCase()
    if (!e || !e.includes('@')) return ''
    if (
        e.endsWith('@example.com') ||
        e.endsWith('@toasttab.com') ||
        e.endsWith('@tryotter.com') ||
        e.endsWith('@invalid') ||
        e.endsWith('@localhost')
    ) {
        return ''
    }
    return e
}

function isGenericNonPersonUserName(rawFullName: unknown, storeName?: string | null): boolean {
    const clean = normalizeCleanWords(rawFullName)
    if (!clean) return true
    if (GENERIC_NON_PERSON_USER_NAMES.has(clean)) return true
    if (storeName) {
        const cleanStore = normalizeCleanWords(storeName.replace(/#\d+/g, ''))
        if (cleanStore && clean === cleanStore) return true
    }
    return false
}

function resolveEmployeeJobTitles(emp: any, jobTitleByKey: Map<string, string>): string[] {
    if (!Array.isArray(emp?.job_references) || emp.job_references.length === 0) {
        return []
    }
    const titles: string[] = []
    for (const ref of emp.job_references) {
        const key =
            typeof ref === 'string'
                ? ref.trim()
                : String(ref?.guid || ref?.id || ref?.toast_guid || '').trim()
        if (!key) continue
        const title = jobTitleByKey.get(key)
        if (title) titles.push(title)
    }
    return titles
}

function isSystemOrVirtualEmployee(emp: any, jobTitleByKey: Map<string, string>): boolean {
    const emailLower = String(emp?.email || '').trim().toLowerCase()
    if (emailLower && VIRTUAL_EMAIL_SUFFIXES.some((sfx) => emailLower.endsWith(sfx))) {
        return true
    }

    const fullClean = normalizeCleanWords(`${emp?.first_name || ''} ${emp?.last_name || ''}`)
    const chosenClean = normalizeCleanWords(emp?.chosen_name || '')

    if (fullClean && VIRTUAL_TERMINAL_EXACT_NAMES.has(fullClean)) return true
    if (chosenClean && VIRTUAL_TERMINAL_EXACT_NAMES.has(chosenClean)) return true

    if (
        fullClean.includes('online ordering') ||
        fullClean.includes('tds driver') ||
        fullClean.includes('resturant default') ||
        fullClean.includes('restaurant default')
    ) {
        return true
    }

    const jobTitles = resolveEmployeeJobTitles(emp, jobTitleByKey)
    if (jobTitles.length > 0 && jobTitles.every((t) => VIRTUAL_ONLY_JOB_TITLES.has(t))) {
        return true
    }

    return false
}

function isWorkingScheduleEntry(sched: {
    shift_label?: string | null
    start_time?: string | null
    end_time?: string | null
}): boolean {
    const start = String(sched.start_time || '').trim()
    const end = String(sched.end_time || '').trim()
    if (!start || !end) return false
    if (start.slice(0, 5) === '00:00' && end.slice(0, 5) === '00:00') return false

    const label = String(sched.shift_label || '').trim().toLowerCase()
    if (
        label.includes('enferm') ||
        label.includes('sick') ||
        label.includes('vacac') ||
        label.includes('vacat') ||
        label.includes('off') ||
        label.includes('descanso') ||
        label.includes('permis') ||
        label.includes('leave') ||
        label.includes('unpaid') ||
        label.includes('ausenc') ||
        label.includes('absence')
    ) {
        return false
    }
    return true
}

async function fetchPaginatedRows<T>(
    fetchPage: (offset: number, limit: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
    pageSize = 1000,
    maxPages = 25
): Promise<{ data: T[]; error: { message: string } | null }> {
    const all: T[] = []
    for (let page = 0; page < maxPages; page++) {
        const offset = page * pageSize
        const res = await fetchPage(offset, pageSize)
        if (res.error) {
            return { data: all, error: { message: res.error.message } }
        }
        const batch = Array.isArray(res.data) ? res.data : []
        all.push(...batch)
        if (batch.length < pageSize) {
            break
        }
    }
    return { data: all, error: null }
}

export async function GET(req: Request) {
    try {
        const user = await getServerUser(req)
        if (!user) {
            return NextResponse.json({ error: 'No autenticado. Inicie sesión.' }, { status: 401 })
        }

        const { searchParams } = new URL(req.url)
        const store_id = searchParams.get('store_id')
        const rawDate = searchParams.get('date')
        const rawRefDate = searchParams.get('reference_date')
        const includeShifts =
            searchParams.get('include_shifts') === '1' ||
            searchParams.get('include_shifts') === 'true'

        if (!store_id) {
            return NextResponse.json({ error: 'Falta parámetro store_id' }, { status: 400 })
        }

        if (rawDate && !isValidCalendarDateISO(rawDate)) {
            return NextResponse.json(
                { error: 'Parámetro date inválido (use YYYY-MM-DD real)' },
                { status: 400 }
            )
        }

        if (rawRefDate && !isValidCalendarDateISO(rawRefDate)) {
            return NextResponse.json(
                { error: 'Parámetro reference_date inválido (use YYYY-MM-DD real)' },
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
            return NextResponse.json(
                { error: authScope.error || 'Acceso denegado a esta sucursal' },
                { status: authScope.status }
            )
        }

        let canonicalStoreGuid = authScope.canonicalExternalId || ''
        let canonicalStoreNum: number | null =
            authScope.canonicalNumericId !== undefined && authScope.canonicalNumericId !== null
                ? Number(authScope.canonicalNumericId)
                : null
        let canonicalStoreName: string | null = null

        const cachedStore = await resolveCachedStore(store_id, supabaseAdmin)
        if (cachedStore) {
            if (!canonicalStoreGuid && cachedStore.external_id) {
                canonicalStoreGuid = cachedStore.external_id
            }
            if (canonicalStoreNum === null && Number.isFinite(cachedStore.id)) {
                canonicalStoreNum = cachedStore.id
            }
            if (cachedStore.code) {
                canonicalStoreName = cachedStore.code
            }
        }
        if (!canonicalStoreGuid) {
            canonicalStoreGuid = store_id.trim()
        }

        const targetDate = rawDate || rawRefDate || getBusinessDateLA()
        const windowStart = addDaysISO(targetDate, -60)
        const windowEnd = addDaysISO(targetDate, 14)

        // 1. Consultas paginadas por olas con concurrencia acotada (<= 3 por ola, Ley #2 server-db-protection)
        // Referencias globales compartidas (`toast_employees`, `users`, `toast_jobs`) con caché single-flight TTL 3 min
        const [shiftsWindowRes, assignWindowRes, sharedRefRes] = await Promise.all([
            fetchPaginatedRows<any>((offset, limit) =>
                supabaseAdmin
                    .from('shifts')
                    .select('id, employee_id, shift_date, is_open')
                    .eq('store_id', canonicalStoreGuid)
                    .gte('shift_date', windowStart)
                    .lte('shift_date', windowEnd)
                    .order('shift_date', { ascending: false })
                    .order('id', { ascending: true })
                    .range(offset, offset + limit - 1)
            ),
            fetchPaginatedRows<any>((offset, limit) =>
                supabaseAdmin
                    .from('station_assignments')
                    .select('id, employee_id, assignment_date')
                    .eq('store_id', canonicalStoreGuid)
                    .gte('assignment_date', windowStart)
                    .lte('assignment_date', windowEnd)
                    .order('assignment_date', { ascending: false })
                    .order('id', { ascending: true })
                    .range(offset, offset + limit - 1)
            ),
            getSharedRosterReferenceData(),
        ])

        const [dayShiftsRes, schedulesWindowRes] = await Promise.all([
            includeShifts
                ? fetchPaginatedRows<any>((offset, limit) =>
                      supabaseAdmin
                          .from('shifts')
                          .select(DAY_SHIFT_SELECT_COLUMNS)
                          .eq('store_id', canonicalStoreGuid)
                          .eq('shift_date', targetDate)
                          .order('start_time', { ascending: true })
                          .order('id', { ascending: true })
                          .range(offset, offset + limit - 1)
                  )
                : Promise.resolve({ data: [] as any[], error: null }),
            canonicalStoreNum !== null
                ? fetchPaginatedRows<any>((offset, limit) =>
                      supabaseAdmin
                          .from('schedules')
                          .select('id, user_id, store_id, date, shift_label, start_time, end_time, role')
                          .eq('store_id', canonicalStoreNum)
                          .gte('date', windowStart)
                          .lte('date', windowEnd)
                          .order('date', { ascending: false })
                          .order('id', { ascending: true })
                          .range(offset, offset + limit - 1)
                  )
                : Promise.resolve({ data: [] as any[], error: null }),
        ])

        if (shiftsWindowRes.error) {
            return NextResponse.json({ error: shiftsWindowRes.error.message }, { status: 500 })
        }
        if (dayShiftsRes.error) {
            return NextResponse.json({ error: dayShiftsRes.error.message }, { status: 500 })
        }
        if (assignWindowRes.error) {
            return NextResponse.json({ error: assignWindowRes.error.message }, { status: 500 })
        }

        const { data: sharedRef, cacheStatus: rosterRefCacheStatus } = sharedRefRes
        const allActiveEmpsRes = { data: sharedRef.allActiveEmployeesRaw, error: null }
        const allUsersRes = { data: sharedRef.allUsers, error: null }
        const toastJobsRes = { data: sharedRef.toastJobs, error: null }

        // Mapa de títulos de puesto en Toast (`toast_jobs`)
        const jobTitleByKey = new Map<string, string>()
        for (const j of toastJobsRes.data || []) {
            const titleLower = String(j?.title || '').trim().toLowerCase()
            if (!titleLower) continue
            if (j?.guid) jobTitleByKey.set(String(j.guid).trim(), titleLower)
            if (j?.id) jobTitleByKey.set(String(j.id).trim(), titleLower)
        }

        const weekShiftEmpIdsSet = new Set<string>()
        const assignedEmpIdsInStoreWindow = new Set<string>()
        const extraEmployeeIds = new Set<string>()

        for (const r of shiftsWindowRes.data) {
            if (r?.employee_id && !r?.is_open) {
                const idStr = String(r.employee_id)
                weekShiftEmpIdsSet.add(idStr)
                extraEmployeeIds.add(idStr)
            }
        }
        for (const r of assignWindowRes.data) {
            if (r?.employee_id) {
                const idStr = String(r.employee_id)
                assignedEmpIdsInStoreWindow.add(idStr)
                extraEmployeeIds.add(idStr)
            }
        }

        const empBelongsToThisStoreIds = (emp: any): boolean => {
            const parsedStores = parseSafeStoreIds(emp?.store_ids)
            return (
                parsedStores.includes(canonicalStoreGuid) ||
                (canonicalStoreNum !== null && parsedStores.includes(String(canonicalStoreNum)))
            )
        }

        // Índice global sobre `allActiveEmployees` (`deleted = false`) para detectar cuentas corporativas replicadas en >= 2 sucursales
        const allActiveEmployees = (allActiveEmpsRes.data || []).filter(
            (emp: any) => emp?.id && !isSystemOrVirtualEmployee(emp, jobTitleByKey)
        )
        const storesByRealEmail = new Map<string, Set<string>>()
        const storesByPersonKey = new Map<string, Set<string>>()

        for (const emp of allActiveEmployees) {
            const parsedStores = parseSafeStoreIds(emp.store_ids)
            if (parsedStores.length === 0) continue

            const realEmail = normalizeRealEmail(emp.email)
            if (realEmail) {
                let set = storesByRealEmail.get(realEmail)
                if (!set) {
                    set = new Set<string>()
                    storesByRealEmail.set(realEmail, set)
                }
                for (const s of parsedStores) set.add(s)
            }

            const pKey = normalizePersonKey(`${emp.first_name || ''} ${emp.last_name || ''}`)
            if (pKey) {
                let set = storesByPersonKey.get(pKey)
                if (!set) {
                    set = new Set<string>()
                    storesByPersonKey.set(pKey, set)
                }
                for (const s of parsedStores) set.add(s)
            }
        }

        // Poblar candidatos activos de esta sucursal (sin bots/terminales POS)
        const baseEmployeesMap = new Map<string, any>()
        for (const emp of allActiveEmployees) {
            if (empBelongsToThisStoreIds(emp)) {
                baseEmployeesMap.set(String(emp.id), emp)
            }
        }

        // 2. Vincular líderes reales de tienda desde `users` (`is_active = true`) + `schedules` (`store_id = canonicalStoreNum`)
        const allUsers = Array.isArray(allUsersRes.data) ? allUsersRes.data : []
        const activeUsers = allUsers.filter((u: any) => u?.is_active === true)
        const activeUsersById = new Map<string, any>()
        for (const u of activeUsers) {
            if (u?.id !== undefined && u?.id !== null) {
                activeUsersById.set(String(u.id), u)
            }
        }

        const workingScheduledUserIdsInStore = new Set<string>(
            (schedulesWindowRes.data || [])
                .filter((s: any) => s && isWorkingScheduleEntry(s))
                .map((s: any) => (s?.user_id !== undefined && s?.user_id !== null ? String(s.user_id) : ''))
                .filter(Boolean)
        )

        const storeLeaderUsers = activeUsers.filter((u: any) => {
            if (isGenericNonPersonUserName(u?.full_name, canonicalStoreName)) {
                return false
            }
            const roleNorm = String(u?.role || '').trim().toLowerCase()
            if (!STORE_LEADERSHIP_ROLES.has(roleNorm)) {
                return false
            }
            const uStore = u?.store_id !== undefined && u?.store_id !== null ? String(u.store_id).trim() : ''
            const belongsToThisStore =
                uStore === canonicalStoreGuid ||
                (canonicalStoreNum !== null && uStore === String(canonicalStoreNum))
            if (belongsToThisStore) {
                return true
            }
            if (workingScheduledUserIdsInStore.has(String(u.id))) {
                return true
            }
            return false
        })

        // Buscar registros en `toast_employees` para líderes cuyo toast_guid pueda estar fuera del mapa inicial
        const leaderGuids = Array.from(
            new Set(
                storeLeaderUsers
                    .map((u: any) => String(u?.toast_guid || '').trim())
                    .filter(Boolean)
            )
        )
        const leaderGuidEmps: any[] = []
        if (leaderGuids.length > 0) {
            const { data: byGuid } = await supabaseAdmin
                .from('toast_employees')
                .select(EMPLOYEE_SELECT_COLUMNS)
                .in('toast_guid', leaderGuids)
            if (Array.isArray(byGuid)) {
                for (const emp of byGuid) {
                    if (emp?.id && !isSystemOrVirtualEmployee(emp, jobTitleByKey)) {
                        leaderGuidEmps.push(emp)
                    }
                }
            }
        }

        // Priorizar SIEMPRE candidatos cuyo `store_ids` pertenezca a esta sucursal antes de candidatos globales
        const localLeaderCandidates: any[] = []
        const fallbackLeaderCandidates: any[] = []
        const seenLeaderCandidateIds = new Set<string>()

        for (const emp of [...baseEmployeesMap.values(), ...leaderGuidEmps, ...allActiveEmployees]) {
            if (!emp?.id) continue
            const idStr = String(emp.id)
            if (seenLeaderCandidateIds.has(idStr)) continue
            seenLeaderCandidateIds.add(idStr)
            if (empBelongsToThisStoreIds(emp)) {
                localLeaderCandidates.push(emp)
            } else {
                fallbackLeaderCandidates.push(emp)
            }
        }
        const orderedLeaderCandidates = [...localLeaderCandidates, ...fallbackLeaderCandidates]

        const findMatchingLeaderEmp = (u: any): any | undefined => {
            const uGuid = String(u?.toast_guid || '').trim()
            const uEmail = normalizeRealEmail(u?.email)
            const uPersonKey = normalizePersonKey(u?.full_name || '')

            // 1) Coincidencia exacta por toast_guid (priorizando sucursal actual)
            if (uGuid) {
                const byGuid = orderedLeaderCandidates.find(
                    (e) => String(e?.toast_guid || '').trim() === uGuid
                )
                if (byGuid) return byGuid
            }
            // 2) Coincidencia por email corporativo/personal real en sucursal actual primero, luego global
            if (uEmail) {
                const localByEmail = localLeaderCandidates.find(
                    (e) => normalizeRealEmail(e?.email) === uEmail
                )
                if (localByEmail) return localByEmail
                const globalByEmail = fallbackLeaderCandidates.find(
                    (e) => normalizeRealEmail(e?.email) === uEmail
                )
                if (globalByEmail) return globalByEmail
            }
            // 3) Coincidencia por nombre normalizado (`z -> s`) en sucursal actual primero, luego global
            if (uPersonKey) {
                const matchesName = (e: any) => {
                    const fullKey = normalizePersonKey(`${e?.first_name || ''} ${e?.last_name || ''}`)
                    const chosenKey = normalizePersonKey(`${e?.chosen_name || ''} ${e?.last_name || ''}`)
                    return fullKey === uPersonKey || (Boolean(chosenKey) && chosenKey === uPersonKey)
                }
                const localByName = localLeaderCandidates.find(matchesName)
                if (localByName) return localByName
                const globalByName = fallbackLeaderCandidates.find(matchesName)
                if (globalByName) return globalByName
            }
            return undefined
        }

        const userIdToToastEmp = new Map<string, any>()
        const matchedStoreLeaderEmpIds = new Set<string>()

        for (const u of storeLeaderUsers) {
            const matched = findMatchingLeaderEmp(u)
            if (matched?.id) {
                const empIdStr = String(matched.id)
                userIdToToastEmp.set(String(u.id), matched)
                matchedStoreLeaderEmpIds.add(empIdStr)
                baseEmployeesMap.set(empIdStr, matched)
            }
        }

        // Incorporar turnos de `schedules` a `weekShiftEmpIdsSet` y sintetizar turnos del `targetDate` cuando falten en `shifts`
        const combinedDayShifts: any[] = [...(dayShiftsRes.data || [])]
        const existingDayShiftEmpIds = new Set<string>(
            combinedDayShifts.map((s: any) => String(s?.employee_id || '')).filter(Boolean)
        )

        for (const sched of schedulesWindowRes.data || []) {
            if (!sched || !isWorkingScheduleEntry(sched)) continue
            const uidStr = sched.user_id !== undefined && sched.user_id !== null ? String(sched.user_id) : ''
            if (!uidStr) continue
            const matchedEmp = userIdToToastEmp.get(uidStr)
            if (!matchedEmp?.id) continue

            const empIdStr = String(matchedEmp.id)
            weekShiftEmpIdsSet.add(empIdStr)
            extraEmployeeIds.add(empIdStr)

            if (includeShifts && sched.date === targetDate && !existingDayShiftEmpIds.has(empIdStr)) {
                const userRecord = activeUsersById.get(uidStr)
                const roleNorm = String(userRecord?.role || sched.role || '').trim().toLowerCase()
                if (STORE_LEADERSHIP_ROLES.has(roleNorm)) {
                    combinedDayShifts.push({
                        id: `schedule-${sched.id ?? `${uidStr}-${targetDate}`}`,
                        employee_id: empIdStr,
                        store_id: canonicalStoreGuid,
                        shift_date: targetDate,
                        start_time: String(sched.start_time),
                        end_time: String(sched.end_time),
                        is_callback: false,
                    })
                    existingDayShiftEmpIds.add(empIdStr)
                }
            }
        }

        // 3. Cargar empleados prestados / históricos por lotes de 200 IDs (sin truncamiento, filtrando bots POS)
        const missingIds = Array.from(extraEmployeeIds).filter((id) => !baseEmployeesMap.has(id))
        for (let i = 0; i < missingIds.length; i += 200) {
            const chunk = missingIds.slice(i, i + 200)
            const { data: borrowedEmps, error: borrowedErr } = await supabaseAdmin
                .from('toast_employees')
                .select(EMPLOYEE_SELECT_COLUMNS)
                .in('id', chunk)
            if (borrowedErr) {
                return NextResponse.json({ error: borrowedErr.message }, { status: 500 })
            }
            for (const emp of borrowedEmps || []) {
                if (emp?.id && !isSystemOrVirtualEmployee(emp, jobTitleByKey)) {
                    baseEmployeesMap.set(String(emp.id), emp)
                }
            }
        }

        // 4. Construir índice de usuarios reales (`public.users` activos e inactivos, ignorando alias genéricos de tienda)
        const realPersonUsers = allUsers.filter(
            (u: any) => !isGenericNonPersonUserName(u?.full_name, null)
        )

        const isExcludedWithoutOperationalPresence = (emp: any): boolean => {
            const realEmail = normalizeRealEmail(emp?.email)
            const fullKey = normalizePersonKey(`${emp?.first_name || ''} ${emp?.last_name || ''}`)
            const chosenKey = normalizePersonKey(`${emp?.chosen_name || ''} ${emp?.last_name || ''}`)
            const empGuid = String(emp?.toast_guid || '').trim()

            // (a) Cuenta replicada en >= 2 sucursales activas en Toast POS (dueños, admins, supervisores multi-tienda)
            if (realEmail && (storesByRealEmail.get(realEmail)?.size || 0) >= 2) {
                return true
            }
            if (fullKey && (storesByPersonKey.get(fullKey)?.size || 0) >= 2) {
                return true
            }

            // (b) Coincidencia en `public.users` (activo o inactivo) con rol corporativo/no-operativo o adscrito a OTRA sucursal
            for (const u of realPersonUsers) {
                const uGuid = String(u?.toast_guid || '').trim()
                const uEmail = normalizeRealEmail(u?.email)
                const uKey = normalizePersonKey(u?.full_name || '')

                const matchesUser =
                    (Boolean(empGuid) && Boolean(uGuid) && empGuid === uGuid) ||
                    (Boolean(realEmail) && Boolean(uEmail) && realEmail === uEmail) ||
                    (Boolean(fullKey) && Boolean(uKey) && (fullKey === uKey || (Boolean(chosenKey) && chosenKey === uKey)))

                if (!matchesUser) continue

                const uRole = String(u?.role || '').trim().toLowerCase()
                if (CORPORATE_OR_NON_STORE_USER_ROLES.has(uRole)) {
                    return true
                }

                const uStore = u?.store_id !== undefined && u?.store_id !== null ? String(u.store_id).trim() : ''
                if (
                    uStore &&
                    uStore !== canonicalStoreGuid &&
                    (canonicalStoreNum === null || uStore !== String(canonicalStoreNum))
                ) {
                    return true
                }
            }

            // (c) Sin puestos operativos de restaurante en `toast_jobs` (ej. `Super User`, `Supervisor`, `Accounting` o `[]`)
            const jobTitles = resolveEmployeeJobTitles(emp, jobTitleByKey)
            if (jobTitles.length === 0) {
                return true
            }
            const allNonOperationalJobs = jobTitles.every(
                (t) =>
                    NON_OPERATIONAL_JOB_TITLES.has(t) ||
                    t.includes('super user') ||
                    t.includes('supervisor') ||
                    t.includes('accounting')
            )
            if (allNonOperationalJobs) {
                return true
            }

            return false
        }

        const roster = Array.from(baseEmployeesMap.values())
            .filter((emp) => {
                if (!emp?.id) return false
                if (isSystemOrVirtualEmployee(emp, jobTitleByKey)) return false

                const empIdStr = String(emp.id)
                const hasStoreOperationalPresence =
                    weekShiftEmpIdsSet.has(empIdStr) ||
                    matchedStoreLeaderEmpIds.has(empIdStr) ||
                    assignedEmpIdsInStoreWindow.has(empIdStr)

                if (emp.deleted) {
                    return hasStoreOperationalPresence
                }

                if (hasStoreOperationalPresence) {
                    return true
                }

                return !isExcludedWithoutOperationalPresence(emp)
            })
            .sort((a, b) => (a.first_name || '').localeCompare(b.first_name || ''))

        const headers = {
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'X-Roster-Ref-Cache': rosterRefCacheStatus,
        }

        if (includeShifts) {
            return NextResponse.json(
                {
                    employees: roster,
                    shifts: combinedDayShifts,
                    week_shift_employee_ids: Array.from(weekShiftEmpIdsSet),
                },
                { headers }
            )
        }

        return NextResponse.json(roster, { headers })
    } catch (error: any) {
        return NextResponse.json({ error: error.message }, { status: 500 })
    }
}
