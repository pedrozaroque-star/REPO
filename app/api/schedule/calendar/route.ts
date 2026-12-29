/**
 * @module ScheduleCalendarAPI
 * @description API endpoint to download RFC 5545 iCalendar (.ics) files for employee schedules on iOS and Android devices.
 * @businessRules
 * - Serves published work shifts (`status = 'published'`) as standard .ics calendar events.
 * - Requires either a valid HMAC-signed calendar token (`token`) scoped to `(employee_id, store_id, start_date, end_date)`
 *   or an authenticated session (`teg_token`) authorized for that store and employee.
 * - Filters shifts and station assignments strictly by `store_id` and `employee_id`.
 * - Resolves overlapping shift periods (`AM` / `PM`) and effective store-adjusted activities via `lib/actividades-resolution.ts`.
 * @dataFlow
 * - Request: GET /api/schedule/calendar?employee_id=...&store_id=...&start_date=...&end_date=...&token=...
 * - Queries: 'stores', 'toast_employees', 'shifts', 'station_assignments', 'operating_procedures', 'position_activities'
 * - Response: text/calendar (.ics)
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'

export const dynamic = 'force-dynamic'
export const maxDuration = 30
import { getServerUser, authorizeStoreScope } from '@/lib/auth-server'
import {
    generateScheduleICS,
    CalendarShiftItem,
    CalendarStoreInfo,
    verifyCalendarAccessToken,
} from '@/lib/calendar-helper'
import {
    extractLiteralShiftSuffix,
    getBusinessDateLA,
    getShiftOverlappingPeriods,
    isStorePilotActiveForActivitiesEmail,
    isValidCalendarDateISO,
    mergeAndDeduplicateActivities,
    resolveStationActivities,
    sanitizeUnsafeProcedureDescription,
    stripLiteralShiftSuffix,
} from '@/lib/actividades-resolution'

const MAX_CALENDAR_DAYS = 65
const MAX_CALENDAR_SHIFTS = 500
const IN_FILTER_CHUNK_SIZE = 150

function addDaysISO(dateStr: string, offsetDays: number): string {
    const dt = new Date(`${dateStr}T12:00:00Z`)
    dt.setUTCDate(dt.getUTCDate() + offsetDays)
    return dt.toISOString().slice(0, 10)
}

export async function GET(req: NextRequest) {
    try {
        const { searchParams } = new URL(req.url)
        const employeeId = searchParams.get('employee_id')?.trim() || ''
        const storeId = searchParams.get('store_id')?.trim() || ''
        const startDate = searchParams.get('start_date')?.trim() || ''
        const endDate = searchParams.get('end_date')?.trim() || ''
        const shiftId = searchParams.get('shift_id')?.trim() || ''
        const token = searchParams.get('token')?.trim() || ''

        if (!employeeId || !storeId) {
            return new NextResponse(
                'Parámetros faltantes: employee_id y store_id son requeridos.',
                { status: 400 }
            )
        }

        if (
            (startDate && !isValidCalendarDateISO(startDate)) ||
            (endDate && !isValidCalendarDateISO(endDate)) ||
            (startDate && endDate && startDate > endDate)
        ) {
            return new NextResponse(
                'Rango de fechas inválido (start_date y end_date deben ser fechas reales YYYY-MM-DD con start_date <= end_date).',
                { status: 400 }
            )
        }

        // Acotar siempre el rango de consulta a <= MAX_CALENDAR_DAYS cuando no se solicita un shift_id puntual (ci_small Ley 3)
        let effectiveStartDate = startDate
        let effectiveEndDate = endDate
        if (!shiftId) {
            if (!effectiveStartDate && !effectiveEndDate) {
                const todayLa = getBusinessDateLA()
                effectiveStartDate = addDaysISO(todayLa, -7)
                effectiveEndDate = addDaysISO(todayLa, 45)
            } else if (effectiveStartDate && !effectiveEndDate) {
                effectiveEndDate = addDaysISO(effectiveStartDate, MAX_CALENDAR_DAYS)
            } else if (!effectiveStartDate && effectiveEndDate) {
                effectiveStartDate = addDaysISO(effectiveEndDate, -MAX_CALENDAR_DAYS)
            }

            const rangeDays = Math.round(
                (new Date(`${effectiveEndDate}T00:00:00Z`).getTime() -
                    new Date(`${effectiveStartDate}T00:00:00Z`).getTime()) /
                    (1000 * 60 * 60 * 24)
            )
            if (!Number.isFinite(rangeDays) || rangeDays < 0 || rangeDays > MAX_CALENDAR_DAYS) {
                return new NextResponse(
                    `El rango de fechas excede el máximo permitido (${MAX_CALENDAR_DAYS} días).`,
                    { status: 400 }
                )
            }
        }

        // 1. Autenticación y Autorización: Token firmado HMAC o sesión válida autorizada
        let isAuthorized = false
        let sessionUser: Awaited<ReturnType<typeof getServerUser>> = null
        let sessionUserRole = ''
        if (token) {
            const tokenCheck = verifyCalendarAccessToken(token, {
                employeeId,
                storeId,
                startDate: startDate || undefined,
                endDate: endDate || undefined,
                shiftId: shiftId || undefined,
            })
            if (!tokenCheck.valid) {
                return new NextResponse(
                    `Acceso denegado al calendario: token inválido o expirado (${tokenCheck.reason}).`,
                    { status: 403 }
                )
            }
            isAuthorized = true
        } else {
            sessionUser = await getServerUser(req)
            if (!sessionUser) {
                return new NextResponse(
                    'No autorizado: Se requiere enlace firmado o sesión activa para descargar el calendario.',
                    { status: 401 }
                )
            }
            sessionUserRole = String(sessionUser.role || '').trim().toLowerCase()
            const scopeAuth = await authorizeStoreScope(sessionUser, storeId, supabaseAdmin, {
                allowEmployeeRead: true,
            })
            if (!scopeAuth.authorized) {
                return new NextResponse(scopeAuth.error || 'Acceso denegado.', {
                    status: scopeAuth.status || 403,
                })
            }
            isAuthorized = true
        }

        if (!isAuthorized) {
            return new NextResponse('No autorizado.', { status: 401 })
        }

        // 2. Fetch Store Information (including horarios y modelo DT)
        const isNumStore = /^\d+$/.test(storeId)
        const storeQuery = supabaseAdmin
            .from('stores')
            .select(
                'id, external_id, name, address, city, state, zip_code, phone, opening_time, closing_time, weekly_hours, has_drive_thru'
            )
        const { data: storeData } = isNumStore
            ? await storeQuery.eq('id', Number(storeId)).maybeSingle()
            : await storeQuery.eq('external_id', storeId).maybeSingle()

        if (!storeData) {
            return new NextResponse('Sucursal no encontrada.', { status: 404 })
        }

        const resolvedStoreGuid = storeData.external_id || storeId
        const storeInfo: CalendarStoreInfo = {
            name: storeData.name || 'Tacos Gavilan',
            address: storeData.address || '',
            city: storeData.city || '',
            state: storeData.state || 'CA',
            zip_code: storeData.zip_code || '',
            phone: storeData.phone || '',
        }

        // 3. Fetch Employee Information & Verify Store Membership
        const isUuidEmp = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(employeeId)
        const { data: empData } = await supabaseAdmin
            .from('toast_employees')
            .select('id, toast_guid, first_name, last_name, chosen_name, store_ids')
            .or(
                isUuidEmp
                    ? `id.eq.${employeeId},toast_guid.eq.${employeeId}`
                    : `toast_guid.eq.${employeeId}`
            )
            .maybeSingle()

        if (!empData) {
            if (!token && sessionUser && sessionUserRole === 'employee' && String(sessionUser.id) !== String(employeeId)) {
                return new NextResponse(
                    'Acceso denegado: No puedes consultar el calendario de otro empleado.',
                    { status: 403 }
                )
            }
            return new NextResponse('Empleado no encontrado.', { status: 404 })
        }

        // Para empleados con sesión (sin token HMAC), permitir coincidencia por empData.id o toast_guid
        if (!token && sessionUser && sessionUserRole === 'employee') {
            const callerId = String(sessionUser.id || '').trim()
            const matchesSelf =
                callerId === String(empData.id || '').trim() ||
                (empData.toast_guid && callerId === String(empData.toast_guid).trim()) ||
                callerId === String(employeeId).trim()
            if (!matchesSelf) {
                return new NextResponse(
                    'Acceso denegado: No puedes consultar el calendario de otro empleado.',
                    { status: 403 }
                )
            }
        }

        const resolvedEmployeeId = empData.id
        const employeeName =
            `${empData.chosen_name || empData.first_name || ''} ${empData.last_name || ''}`.trim() ||
            'Empleado'

        // 4. Query Published Shifts Strictly Scoped to Store & Employee (explicit scalar projection + limit)
        let shiftsQuery = supabaseAdmin
            .from('shifts')
            .select('id, employee_id, store_id, job_id, shift_date, start_time, end_time, status, is_open, is_callback, breaks_schedule')
            .eq('store_id', resolvedStoreGuid)
            .eq('employee_id', resolvedEmployeeId)
            .eq('status', 'published')
            .order('start_time', { ascending: true })
            .limit(MAX_CALENDAR_SHIFTS)

        if (shiftId) {
            shiftsQuery = shiftsQuery.eq('id', shiftId)
        } else {
            if (effectiveStartDate) {
                shiftsQuery = shiftsQuery.gte('shift_date', effectiveStartDate)
            }
            if (effectiveEndDate) {
                shiftsQuery = shiftsQuery.lte('shift_date', effectiveEndDate)
            }
        }

        const { data: dbShifts, error: shiftsError } = await shiftsQuery

        if (shiftsError) {
            console.error('Error fetching shifts for calendar:', shiftsError)
            return new NextResponse('Error al consultar turnos', { status: 500 })
        }

        if (!dbShifts || dbShifts.length === 0) {
            return new NextResponse(
                'No se encontraron turnos publicados para las fechas especificadas.',
                { status: 404 }
            )
        }

        // 5. Fetch Station Assignments (chunked .in <= 150) & Catalog for Shared Resolution
        const dates = [...new Set(dbShifts.map((s: any) => s.shift_date).filter(Boolean))]
        const includeTasksForStore = isStorePilotActiveForActivitiesEmail(storeData)

        const fetchAssignmentsChunked = async () => {
            const collected: any[] = []
            for (let i = 0; i < dates.length; i += IN_FILTER_CHUNK_SIZE) {
                const dateChunk = dates.slice(i, i + IN_FILTER_CHUNK_SIZE)
                const { data, error } = await supabaseAdmin
                    .from('station_assignments')
                    .select('assignment_date, main_station, sub_position, tasks, employee_id, store_id, is_closing')
                    .eq('store_id', resolvedStoreGuid)
                    .eq('employee_id', resolvedEmployeeId)
                    .in('assignment_date', dateChunk)
                if (error) throw error
                if (Array.isArray(data)) collected.push(...data)
            }
            return collected
        }

        const [assignments, proceduresRes, posActivitiesRes] = await Promise.all([
            fetchAssignmentsChunked(),
            includeTasksForStore
                ? supabaseAdmin
                      .from('operating_procedures')
                      .select(
                          'id, activity, description, shift_type, shift, start_time, duration_minutes, frequency, store_model, role, overrides'
                      )
                : Promise.resolve({ data: [] }),
            includeTasksForStore
                ? supabaseAdmin
                      .from('position_activities')
                      .select('id, position_key, activity_id, shift, frequency, store_model')
                : Promise.resolve({ data: [] }),
        ])

        const procedures = proceduresRes.data || []
        const positionActivities = posActivitiesRes.data || []

        // 6. Map Shifts into CalendarShiftItem structure using shared resolution
        const calendarShifts: CalendarShiftItem[] = dbShifts.map((s: any) => {
            const shiftDate = s.shift_date
            const isCallback = Boolean(s.is_callback)

            if (isCallback) {
                return {
                    id: s.id,
                    shift_date: shiftDate,
                    start_time: s.start_time,
                    end_time: s.end_time,
                    position_title: 'AUSENTE / CALLBACK',
                    tasks: [],
                    breaks: [],
                }
            }

            const overlappingPeriods = getShiftOverlappingPeriods(s.start_time, s.end_time)
            const dayAssignments = assignments.filter((a: any) => a.assignment_date === shiftDate)

            const matchedAssignments = dayAssignments.filter((a: any) => {
                const explicitSuffix =
                    extractLiteralShiftSuffix(a.sub_position) ||
                    extractLiteralShiftSuffix(a.main_station)
                if (explicitSuffix === 'AM') return overlappingPeriods.includes('AM')
                if (explicitSuffix === 'PM') return overlappingPeriods.includes('PM')
                return true
            })

            const stationLabels: string[] = []
            const stationActivityLists = []
            const hasShiftWindow = Boolean(s.start_time && s.end_time)

            for (const a of matchedAssignments) {
                const cleanMain = stripLiteralShiftSuffix(a.main_station)
                const cleanSub = stripLiteralShiftSuffix(a.sub_position)
                if (!cleanMain) continue
                const label =
                    cleanSub && cleanSub.toLowerCase() !== cleanMain.toLowerCase()
                        ? `${cleanMain} (${cleanSub})`
                        : cleanMain
                if (!stationLabels.includes(label)) {
                    stationLabels.push(label)
                }

                if (includeTasksForStore) {
                    const explicitSuffix =
                        extractLiteralShiftSuffix(a.sub_position) ||
                        extractLiteralShiftSuffix(a.main_station)
                    const posPeriods: Array<'AM' | 'PM'> =
                        explicitSuffix === 'PM'
                            ? ['PM']
                            : explicitSuffix === 'AM'
                              ? ['AM']
                              : overlappingPeriods.length > 0
                                ? overlappingPeriods
                                : ['AM']

                    for (const assignShift of posPeriods) {
                        stationActivityLists.push(
                            resolveStationActivities({
                                mainStation: cleanMain,
                                subPosition: cleanSub || null,
                                shift: assignShift,
                                businessDateStr: shiftDate,
                                store: storeData,
                                procedures,
                                positionActivities,
                                legacyTasks: Array.isArray(a.tasks) ? a.tasks : [],
                                isCallback: false,
                                shiftStartTime: s.start_time,
                                shiftEndTime: s.end_time,
                                enforceShiftWindow: hasShiftWindow,
                                isClosingShift: Boolean(a.is_closing),
                            })
                        )
                    }
                }
            }

            const positionTitle =
                stationLabels.length > 0
                    ? stationLabels.join(' + ')
                    : ''

            const mergedActivities = includeTasksForStore
                ? mergeAndDeduplicateActivities(stationActivityLists)
                : []

            const formattedTasks = mergedActivities.map((act) => {
                const safeTitle = sanitizeUnsafeProcedureDescription(act.title || '')
                const safeDesc = sanitizeUnsafeProcedureDescription(act.description || '')
                const base = act.effective_start_time
                    ? `[${act.formatted_time}] ${safeTitle}`
                    : safeTitle
                return safeDesc ? `${base}: ${safeDesc}` : base
            })

            return {
                id: s.id,
                shift_date: s.shift_date,
                start_time: s.start_time,
                end_time: s.end_time,
                position_title: positionTitle,
                tasks: formattedTasks,
                breaks:
                    s.breaks_schedule && Array.isArray(s.breaks_schedule)
                        ? s.breaks_schedule
                        : [],
            }
        })

        // 7. Generate RFC 5545 iCalendar content
        const icsContent = generateScheduleICS({
            store: storeInfo,
            employeeName,
            shifts: calendarShifts,
            calendarName: `Horario ${storeInfo.name}`,
        })

        const safeStoreName = (storeInfo.name || 'Tacos_Gavilan').replace(/[^a-zA-Z0-9_-]/g, '_')
        const filename = `Horario_${safeStoreName}_${startDate || 'semanal'}.ics`

        return new NextResponse(icsContent, {
            status: 200,
            headers: {
                'Content-Type': 'text/calendar; charset=utf-8; method=PUBLISH',
                'Content-Disposition': `attachment; filename="${filename}"`,
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                Pragma: 'no-cache',
                Expires: '0',
            },
        })
    } catch (error: any) {
        console.error('Calendar generation error:', error)
        return new NextResponse(`Error interno: ${error.message}`, { status: 500 })
    }
}
