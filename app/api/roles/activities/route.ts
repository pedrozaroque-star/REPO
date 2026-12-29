/**
 * @module PositionActivitiesAPI
 * @description API endpoint para consultar y administrar relaciones globales puesto-actividad (`position_activities`).
 * @businessRules
 * - GET requiere sesión autenticada válida (`A18`).
 * - POST requiere rol `admin`, `supervisor` o `manager`/`gerente`/`general_manager` (`action: 'manage_catalog'`).
 * - Soporta operaciones individuales (`add`, `delete`) y reemplazo transaccional atómico por puesto
 *   (`replace_all` vía RPC `replace_position_activities_atomic` en PostgreSQL, con rollback completo ante fallos).
 * @dataFlow
 * - Reads and writes to `position_activities` and `operating_procedures` via `supabaseAdmin`.
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { authorizeStoreScope, getServerUser } from '@/lib/auth-server'
import {
    CANONICAL_STATIONS_CATALOG,
    filterApprovedPositionActivities,
    getPositionMatchCandidates,
    normalizeText,
    sanitizeUnsafeProcedureDescription,
    UNAPPROVED_SYNTHETIC_MAPPING_IDS_20261020,
} from '@/lib/actividades-resolution'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const VALID_SHIFTS = new Set(['AM', 'PM', 'AMBOS'])
const VALID_STORE_MODELS = new Set(['REGULAR', 'DRIVE_THRU', 'AMBOS'])
const MAX_REPLACE_ALL_MAPPINGS = 300

const KNOWN_POSITION_KEY_NORMS: ReadonlySet<string> = new Set(
    CANONICAL_STATIONS_CATALOG.flatMap((s) =>
        getPositionMatchCandidates(s.station).map((cand) => normalizeText(cand))
    )
)

function isKnownPositionKey(positionKey: string): boolean {
    const norm = normalizeText(positionKey)
    return Boolean(norm) && KNOWN_POSITION_KEY_NORMS.has(norm)
}

function computeSortOrderFromTime(startTime?: string | null): number {
    if (!startTime) return 9999
    const parts = startTime.split(':')
    const h = parseInt(parts[0], 10)
    const m = parseInt(parts[1], 10) || 0
    if (Number.isNaN(h)) return 9999
    const effectiveH = h < 6 ? h + 24 : h
    return effectiveH * 60 + m
}

export async function GET(req: Request) {
    try {
        const user = await getServerUser(req)
        if (!user) {
            return NextResponse.json(
                { error: 'No autenticado. Inicia sesión para consultar la configuración de posiciones.' },
                { status: 401 }
            )
        }

        const userRoleNorm = String(user.role || '').trim().toLowerCase()
        if (userRoleNorm === 'basecamp' || userRoleNorm === 'planificador') {
            return NextResponse.json(
                { error: 'Acceso restringido exclusivamente a su módulo asignado.' },
                { status: 403 }
            )
        }

        const { data, error } = await supabaseAdmin
            .from('position_activities')
            .select(`
                id,
                position_key,
                shift,
                activity_id,
                frequency,
                store_model,
                sort_order,
                operating_procedures (
                    id,
                    activity,
                    start_time,
                    duration_minutes,
                    shift_type,
                    shift,
                    frequency,
                    store_model,
                    role,
                    description,
                    overrides
                )
            `)
            .order('sort_order', { ascending: true })

        if (error) throw error

        const approved = filterApprovedPositionActivities(data || []).map((row: any) => {
            if (row?.operating_procedures && typeof row.operating_procedures === 'object') {
                return {
                    ...row,
                    operating_procedures: {
                        ...row.operating_procedures,
                        description: sanitizeUnsafeProcedureDescription(
                            row.operating_procedures.description
                        ),
                    },
                }
            }
            return row
        })

        return NextResponse.json(approved)
    } catch (error: any) {
        console.error('FETCH POSITION ACTIVITIES ERROR:', error)
        return NextResponse.json({ error: error.message }, { status: 500 })
    }
}

export async function POST(req: Request) {
    try {
        const user = await getServerUser(req)
        const authScope = await authorizeStoreScope(user, null, supabaseAdmin, {
            action: 'manage_catalog',
            allowedRoles: ['admin', 'supervisor', 'manager', 'gerente', 'general_manager'],
        })
        if (!authScope.authorized) {
            return NextResponse.json(
                { error: authScope.error || 'Acceso denegado: Se requiere rol admin, supervisor o manager' },
                { status: authScope.status }
            )
        }

        const body = await req.json()
        const { position_key, shift, activity_id, frequency, store_model, action, mappings } = body

        if (!position_key || typeof position_key !== 'string' || !position_key.trim()) {
            return NextResponse.json({ error: 'Position key is required' }, { status: 400 })
        }

        const cleanPositionKey = position_key.trim()

        // Reemplazo atómico transaccional de todos los mapeos de una posición (Fase 1 item 1 y 2 + Hallazgo G)
        if (action === 'replace_all') {
            if (!isKnownPositionKey(cleanPositionKey)) {
                return NextResponse.json(
                    { error: `position_key desconocido ("${cleanPositionKey}").`, code: 'INVALID_POSITION_KEY' },
                    { status: 400 }
                )
            }

            if (!Array.isArray(mappings)) {
                return NextResponse.json(
                    { error: 'mappings array is required for replace_all' },
                    { status: 400 }
                )
            }

            if (mappings.length > MAX_REPLACE_ALL_MAPPINGS) {
                return NextResponse.json(
                    {
                        error: `mappings excede el máximo permitido (${MAX_REPLACE_ALL_MAPPINGS}).`,
                        code: 'TOO_MANY_MAPPINGS',
                    },
                    { status: 400 }
                )
            }

            if (mappings.length === 0) {
                const { data: existingRows, count: existingCount, error: existingErr } =
                    await supabaseAdmin
                        .from('position_activities')
                        .select('id', { count: 'exact' })
                        .eq('position_key', cleanPositionKey)

                if (existingErr) {
                    return NextResponse.json(
                        {
                            error: `No se pudo verificar el estado actual de position_activities antes de reemplazar: ${existingErr.message}`,
                            code: 'POSITION_ACTIVITIES_READ_FAILED',
                        },
                        { status: 500 }
                    )
                }

                const totalExisting = existingCount ?? (existingRows || []).length
                if (totalExisting > 0 && body.allow_empty_replace !== true) {
                    return NextResponse.json(
                        {
                            error: `Protección contra vaciado accidental: la posición "${cleanPositionKey}" tiene ${totalExisting} actividad(es) configurada(s). Envíe allow_empty_replace: true para vaciarla intencionalmente.`,
                            code: 'EMPTY_POSITION_REPLACE_CONFIRMATION_REQUIRED',
                            existing_count: totalExisting,
                        },
                        { status: 400 }
                    )
                }
            }

            const rawActIds = mappings.map((m: Record<string, unknown>) => String(m?.activity_id || '').trim())
            const invalidFormatId = rawActIds.find((id) => !/^[0-9a-f-]{36}$/i.test(id))
            if (invalidFormatId !== undefined) {
                return NextResponse.json(
                    {
                        error: `activity_id inválido en replace_all ("${invalidFormatId}").`,
                        code: 'INVALID_POSITION_ACTIVITY_ID',
                    },
                    { status: 400 }
                )
            }

            const uniqueActIds = Array.from(new Set(rawActIds))
            const validProcsById = new Map<string, { start_time: string | null; role: string | null }>()
            for (let i = 0; i < uniqueActIds.length; i += 150) {
                const chunk = uniqueActIds.slice(i, i + 150)
                const { data: procs, error: procsErr } = await supabaseAdmin
                    .from('operating_procedures')
                    .select('id, start_time, role')
                    .in('id', chunk)

                if (procsErr) {
                    return NextResponse.json(
                        {
                            error: `No se pudo validar operating_procedures antes de replace_all: ${procsErr.message}`,
                            code: 'CATALOG_VALIDATION_READ_FAILED',
                        },
                        { status: 500 }
                    )
                }

                for (const p of procs || []) {
                    if (p && p.role !== 'ROLES_MODULE') {
                        validProcsById.set(String(p.id), {
                            start_time: p.start_time ?? null,
                            role: p.role ?? null,
                        })
                    }
                }
            }

            const missingOrRolesModuleId = uniqueActIds.find((id) => !validProcsById.has(id))
            if (missingOrRolesModuleId) {
                return NextResponse.json(
                    {
                        error: `La actividad "${missingOrRolesModuleId}" no existe en el catálogo operativo activo o pertenece a ROLES_MODULE.`,
                        code: 'INVALID_POSITION_ACTIVITY_ID',
                    },
                    { status: 400 }
                )
            }

            const preparedMappings: Array<{
                activity_id: string
                shift: string
                frequency: string
                store_model: string
                sort_order: number
            }> = []

            for (const m of mappings as Array<Record<string, unknown>>) {
                const actId = String(m?.activity_id).trim()
                const shiftVal = (m?.shift || 'AMBOS').toString().trim().toUpperCase()
                if (!VALID_SHIFTS.has(shiftVal)) {
                    return NextResponse.json(
                        { error: `shift inválido en replace_all ("${shiftVal}").`, code: 'INVALID_SHIFT' },
                        { status: 400 }
                    )
                }
                const modelVal = (m?.store_model || 'AMBOS').toString().trim().toUpperCase()
                if (!VALID_STORE_MODELS.has(modelVal)) {
                    return NextResponse.json(
                        { error: `store_model inválido en replace_all ("${modelVal}").`, code: 'INVALID_STORE_MODEL' },
                        { status: 400 }
                    )
                }
                const rawSort = m?.sort_order
                const hasExplicitSort =
                    rawSort !== undefined && rawSort !== null && String(rawSort).trim() !== ''
                const parsedSort = hasExplicitSort ? Number(rawSort) : NaN
                if (
                    hasExplicitSort &&
                    (!Number.isFinite(parsedSort) || parsedSort < 0 || parsedSort > 100000)
                ) {
                    return NextResponse.json(
                        { error: `sort_order inválido en replace_all.`, code: 'INVALID_SORT_ORDER' },
                        { status: 400 }
                    )
                }

                preparedMappings.push({
                    activity_id: actId,
                    shift: shiftVal,
                    frequency: (m?.frequency || 'Diario').toString().trim() || 'Diario',
                    store_model: modelVal,
                    sort_order: hasExplicitSort
                        ? Math.round(parsedSort)
                        : computeSortOrderFromTime(validProcsById.get(actId)?.start_time),
                })
            }

            const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc(
                'replace_position_activities_atomic',
                {
                    p_position_key: cleanPositionKey,
                    p_mappings: preparedMappings,
                }
            )

            if (rpcError) {
                return NextResponse.json(
                    { error: rpcError.message || 'Atomic replace failed' },
                    { status: 400 }
                )
            }

            return NextResponse.json({ success: true, result: rpcData })
        }

        if (!activity_id) {
            return NextResponse.json(
                { error: 'Position key and Activity ID are required' },
                { status: 400 }
            )
        }

        const resolvedShift = (shift || 'AMBOS').toString().trim().toUpperCase()
        const resolvedFreq = (frequency || 'Diario').toString().trim() || 'Diario'
        const resolvedModel = (store_model || 'AMBOS').toString().trim().toUpperCase()

        if (action === 'delete') {
            const { data: existing, error: checkError } = await supabaseAdmin
                .from('position_activities')
                .select('id')
                .eq('position_key', cleanPositionKey)
                .eq('shift', resolvedShift)
                .eq('activity_id', activity_id)
                .eq('frequency', resolvedFreq)
                .eq('store_model', resolvedModel)
                .maybeSingle()

            if (checkError || !existing) {
                return NextResponse.json({ error: 'Activity assignment not found' }, { status: 404 })
            }

            const { error } = await supabaseAdmin
                .from('position_activities')
                .delete()
                .eq('id', existing.id)

            if (error) throw error

            return NextResponse.json({ success: true })
        } else {
            if (!isKnownPositionKey(cleanPositionKey)) {
                return NextResponse.json(
                    { error: `position_key desconocido ("${cleanPositionKey}").`, code: 'INVALID_POSITION_KEY' },
                    { status: 400 }
                )
            }
            if (!VALID_SHIFTS.has(resolvedShift)) {
                return NextResponse.json(
                    { error: `shift inválido ("${resolvedShift}"). Valores permitidos: AM, PM, AMBOS.`, code: 'INVALID_SHIFT' },
                    { status: 400 }
                )
            }
            if (!VALID_STORE_MODELS.has(resolvedModel)) {
                return NextResponse.json(
                    { error: `store_model inválido ("${resolvedModel}"). Valores permitidos: REGULAR, DRIVE_THRU, AMBOS.`, code: 'INVALID_STORE_MODEL' },
                    { status: 400 }
                )
            }
            const { data: proc, error: procErr } = await supabaseAdmin
                .from('operating_procedures')
                .select('id, start_time, role')
                .eq('id', activity_id)
                .maybeSingle()

            if (procErr) {
                return NextResponse.json(
                    {
                        error: `No se pudo validar operating_procedures: ${procErr.message}`,
                        code: 'CATALOG_VALIDATION_READ_FAILED',
                    },
                    { status: 500 }
                )
            }

            if (!proc || proc.role === 'ROLES_MODULE') {
                return NextResponse.json(
                    {
                        error: `La actividad "${String(activity_id)}" no existe en el catálogo operativo activo o pertenece a ROLES_MODULE.`,
                        code: 'INVALID_POSITION_ACTIVITY_ID',
                    },
                    { status: 400 }
                )
            }

            const sortOrder = computeSortOrderFromTime(proc.start_time)

            // Fix "black hole" upsert bug: if an unapproved synthetic 2026-10-20 row already exists
            // for this tuple, upserting would preserve its blacklisted UUID and keep the newly
            // approved task hidden. Delete any matching blacklisted synthetic row first so Postgres
            // inserts a fresh row with a new UUID.
            const { data: existingTuple, error: tupleCheckErr } = await supabaseAdmin
                .from('position_activities')
                .select('id')
                .eq('position_key', cleanPositionKey)
                .eq('shift', resolvedShift)
                .eq('activity_id', activity_id)
                .eq('frequency', resolvedFreq)
                .eq('store_model', resolvedModel)
                .maybeSingle()

            if (tupleCheckErr) throw tupleCheckErr

            if (
                existingTuple?.id &&
                UNAPPROVED_SYNTHETIC_MAPPING_IDS_20261020.has(String(existingTuple.id).trim().toLowerCase())
            ) {
                const { error: deleteBlacklistedErr } = await supabaseAdmin
                    .from('position_activities')
                    .delete()
                    .eq('id', existingTuple.id)
                if (deleteBlacklistedErr) throw deleteBlacklistedErr
            }

            const { error } = await supabaseAdmin.from('position_activities').upsert(
                [
                    {
                        position_key: cleanPositionKey,
                        shift: resolvedShift,
                        activity_id,
                        frequency: resolvedFreq,
                        store_model: resolvedModel,
                        sort_order: sortOrder,
                    },
                ],
                { onConflict: 'position_key,shift,activity_id,frequency,store_model' }
            )

            if (error) throw error

            return NextResponse.json({ success: true })
        }
    } catch (error: any) {
        console.error('SAVE POSITION ACTIVITIES ERROR:', error)
        return NextResponse.json({ error: error.message }, { status: 500 })
    }
}
