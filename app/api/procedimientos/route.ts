import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;
import { authorizeStoreScope, getServerUser } from '@/lib/auth-server';
import {
    evaluateProcedureSafetyReview,
    hasUnsafeChemicalMixture,
    sanitizeUnsafeProcedureDescription,
    UNAPPROVED_SYNTHETIC_MAPPING_IDS_20261020,
} from '@/lib/actividades-resolution';
import { parseTimeToMinutesStrict } from '@/lib/store-time-offset';

const PROCEDURE_COLUMNS =
    'id, start_time, duration_minutes, activity, shift_type, frequency, role, description, overrides, store_model, shift, created_by_id, created_by_name, updated_by_id, updated_by_name, created_at, updated_at';

const CATALOG_WRITE_ROLES = ['admin', 'supervisor', 'manager', 'gerente', 'general_manager'];
const VALID_SHIFT_TYPES = new Set(['Apertura', 'Regular', 'Cierre']);
const VALID_SHIFTS = new Set(['AM', 'PM', 'AMBOS']);
const VALID_STORE_MODELS = new Set(['REGULAR', 'DRIVE_THRU', 'AMBOS']);

function computeSortOrderFromTime(startTime?: string | null): number {
    if (!startTime) return 9999;
    const mins = parseTimeToMinutesStrict(startTime);
    if (mins === null) return 9999;
    return mins < 360 ? mins + 1440 : mins;
}

/**
 * Sincroniza `position_activities` cuando una actividad del catálogo cambia su horario, categoría,
 * turno, frecuencia o modelo en Paso 1, evitando desincronización con Paso 2 / Tablero y manejando
 * colisiones de llave única `(position_key, shift, activity_id, frequency, store_model)` sin 23505.
 */
async function syncPositionActivitiesForProcedure(params: {
    activityId: string;
    startTimeChanged: boolean;
    newStartTime: string | null;
    frequencyChanged: boolean;
    newFrequency: string;
    storeModelChanged: boolean;
    newStoreModel: string;
    shiftChanged: boolean;
    newShift: string;
    shiftTypeChanged: boolean;
    newShiftType: string;
}): Promise<void> {
    const {
        activityId,
        startTimeChanged,
        newStartTime,
        frequencyChanged,
        newFrequency,
        storeModelChanged,
        newStoreModel,
        shiftChanged,
        newShift,
        shiftTypeChanged,
        newShiftType,
    } = params;

    if (
        !startTimeChanged &&
        !frequencyChanged &&
        !storeModelChanged &&
        !shiftChanged &&
        !shiftTypeChanged
    ) {
        return;
    }

    const { data: paRows, error: readErr } = await supabaseAdmin
        .from('position_activities')
        .select('id, position_key, shift, activity_id, frequency, store_model, sort_order')
        .eq('activity_id', activityId);

    if (readErr || !paRows || paRows.length === 0) return;

    const forcedShiftByCategory =
        shiftTypeChanged && newShiftType === 'Apertura'
            ? 'AM'
            : shiftTypeChanged && newShiftType === 'Cierre'
              ? 'PM'
              : null;
    const computedSortOrder = startTimeChanged ? computeSortOrderFromTime(newStartTime) : null;

    type SyncCandidate = {
        row: (typeof paRows)[number];
        nextShift: string;
        nextFrequency: string;
        nextStoreModel: string;
        nextSortOrder: number;
        isBlacklisted: boolean;
        alreadyMatchesTuple: boolean;
    };

    const groups = new Map<string, SyncCandidate[]>();

    for (const row of paRows) {
        const curShift = String(row.shift || 'AMBOS').trim().toUpperCase();
        const curFreq = String(row.frequency || 'Diario').trim();
        const curModel = String(row.store_model || 'AMBOS').trim().toUpperCase();

        const nextShift = forcedShiftByCategory
            ? forcedShiftByCategory
            : shiftChanged && VALID_SHIFTS.has(newShift)
              ? newShift
              : curShift;
        const nextFrequency = frequencyChanged
            ? (newFrequency || 'Diario').trim()
            : curFreq;
        const nextStoreModel = storeModelChanged
            ? VALID_STORE_MODELS.has(newStoreModel)
                ? newStoreModel
                : 'AMBOS'
            : curModel;
        const nextSortOrder =
            computedSortOrder !== null ? computedSortOrder : Number(row.sort_order ?? 9999);

        const tupleKey = `${row.position_key}::${nextShift}::${row.activity_id}::${nextFrequency}::${nextStoreModel}`;
        const list = groups.get(tupleKey) || [];
        list.push({
            row,
            nextShift,
            nextFrequency,
            nextStoreModel,
            nextSortOrder,
            isBlacklisted: UNAPPROVED_SYNTHETIC_MAPPING_IDS_20261020.has(String(row.id).trim().toLowerCase()),
            alreadyMatchesTuple:
                nextShift === row.shift &&
                nextFrequency === row.frequency &&
                nextStoreModel === row.store_model,
        });
        groups.set(tupleKey, list);
    }

    for (const candidates of groups.values()) {
        // Priorizar filas aprobadas sobre sintéticas blacklisted, y luego las que ya coinciden en tupla
        candidates.sort((a, b) => {
            if (a.isBlacklisted !== b.isBlacklisted) return a.isBlacklisted ? 1 : -1;
            if (a.alreadyMatchesTuple !== b.alreadyMatchesTuple) return a.alreadyMatchesTuple ? -1 : 1;
            return 0;
        });

        const [winner, ...losers] = candidates;

        // Borrar duplicados colisionantes ANTES de actualizar al ganador para evitar Postgres 23505
        for (const loser of losers) {
            await supabaseAdmin.from('position_activities').delete().eq('id', loser.row.id);
        }

        const patch: Record<string, unknown> = {};
        if (winner.nextShift !== winner.row.shift) patch.shift = winner.nextShift;
        if (winner.nextFrequency !== winner.row.frequency) patch.frequency = winner.nextFrequency;
        if (winner.nextStoreModel !== winner.row.store_model) patch.store_model = winner.nextStoreModel;
        if (computedSortOrder !== null && winner.nextSortOrder !== winner.row.sort_order) {
            patch.sort_order = winner.nextSortOrder;
        }

        if (Object.keys(patch).length === 0) continue;

        const { error: updErr } = await supabaseAdmin
            .from('position_activities')
            .update(patch)
            .eq('id', winner.row.id);

        if (updErr && updErr.code !== '23505') {
            console.error(
                '[ProcedimientosAPI] Error syncing position_activities row:',
                winner.row.id,
                updErr.message
            );
        }
    }
}

/**
 * @module ProcedimientosAPI
 * @description CRUD API para `operating_procedures` (catálogo corporativo de actividades).
 * @businessRules
 *   - GET requiere sesión autenticada válida (`A18`) y devuelve descripciones sanitizadas + banderas de revisión de seguridad (`requires_safety_review`, `needs_review`).
 *   - POST/PATCH requieren rol `admin`, `supervisor` o `manager`/`gerente`/`general_manager` (`action: 'manage_catalog'`; `asistente` y `shift_leader` tienen acceso de solo lectura al catálogo global).
 *   - PATCH `action: 'reorder_batch'` persiste atómicamente `overrides.order_index` y, opcionalmente, `start_time` (validado `HH:MM[:SS]`) y `shift_type` (`Apertura` | `Regular` | `Cierre`) en 1 sola petición HTTP (concurrencia `<= 3`, `ci_small` Law 2).
 *   - POST/PATCH rechazan cualquier instrucción que sugiera mezclar cloro con desengrasante, ácido, amoníaco o jabón (`hasUnsafeChemicalMixture`), y marcan los procedimientos nuevos o editados con `needs_manager_safety_review: true` hasta su validación.
 *   - DELETE requiere exclusivamente rol `admin` (`A19`).
 *   - Registra trazabilidad de auditoría (`created_by_*`, `updated_by_*`) desde el JWT verificado.
 * @dataFlow
 *   - Reads/writes to `operating_procedures` table via `supabaseAdmin`.
 */

// ═══════════════════════════════════════
// GET - Obtener todos los procedimientos
// ═══════════════════════════════════════
export async function GET(request: Request) {
    try {
        const user = await getServerUser(request);
        if (!user) {
            return NextResponse.json(
                { success: false, error: 'No autenticado. Inicia sesión para consultar el catálogo.' },
                { status: 401 }
            );
        }

        const userRoleNorm = String(user.role || '').trim().toLowerCase();
        if (userRoleNorm === 'basecamp' || userRoleNorm === 'planificador') {
            return NextResponse.json(
                { success: false, error: 'Acceso restringido exclusivamente a su módulo asignado.' },
                { status: 403 }
            );
        }

        const { data, error } = await supabaseAdmin
            .from('operating_procedures')
            .select(PROCEDURE_COLUMNS)
            .order('start_time', { ascending: true });

        if (error) throw error;

        const enriched = (data || []).map((proc: any) => {
            const safety = evaluateProcedureSafetyReview(proc);
            return {
                ...proc,
                description: sanitizeUnsafeProcedureDescription(proc.description),
                requires_safety_review: safety.requiresSafetyReview,
                safety_review_categories: safety.categories,
                needs_review: safety.needsReview,
            };
        });

        return NextResponse.json({ success: true, data: enriched, procedures: enriched });
    } catch (error: any) {
        return NextResponse.json({ success: false, error: error.message }, { status: 500 });
    }
}

// ═══════════════════════════════════════
// PATCH - Editar o reordenar procedimientos (ADMIN / SUPERVISOR / MANAGER)
// ═══════════════════════════════════════
export async function PATCH(request: Request) {
    try {
        const user = await getServerUser(request);
        const authScope = await authorizeStoreScope(user, null, supabaseAdmin, {
            action: 'manage_catalog',
            allowedRoles: CATALOG_WRITE_ROLES,
        });
        if (!authScope.authorized || !user) {
            return NextResponse.json(
                {
                    error:
                        authScope.error ||
                        'Acceso denegado: Solo Admin, Supervisor o Manager pueden modificar el catálogo corporativo.',
                },
                { status: authScope.status || 403 }
            );
        }

        const body = await request.json();

        // Batch reorder: 1 single HTTP request instead of ~70 parallel PATCH calls (`ci_small` Law 2)
        // Supports optional `start_time` (when crossing time boundaries or undoing) and `shift_type` (moving across categories)
        if (body?.action === 'reorder_batch') {
            const rawItems = body?.items;
            if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 300) {
                return NextResponse.json(
                    { success: false, error: 'items debe ser un arreglo válido (1..300 elementos)' },
                    { status: 400 }
                );
            }

            type ReorderBatchEntry = {
                id: string;
                order_index: number;
                has_start_time: boolean;
                start_time?: string | null;
                has_shift_type: boolean;
                shift_type?: string;
            };

            const dedupMap = new Map<string, ReorderBatchEntry>();
            for (const item of rawItems) {
                const itemId = typeof item?.id === 'string' ? item.id.trim() : '';
                const orderIdx = Number(item?.order_index);
                if (
                    !itemId ||
                    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(itemId) ||
                    !Number.isInteger(orderIdx) ||
                    orderIdx < 0 ||
                    orderIdx > 10000
                ) {
                    return NextResponse.json(
                        { success: false, error: 'Cada elemento de reorder_batch requiere id UUID válido y order_index entero >= 0' },
                        { status: 400 }
                    );
                }

                const entry: ReorderBatchEntry = {
                    id: itemId,
                    order_index: orderIdx,
                    has_start_time: Object.prototype.hasOwnProperty.call(item, 'start_time') && item.start_time !== undefined,
                    has_shift_type: Object.prototype.hasOwnProperty.call(item, 'shift_type') && item.shift_type !== undefined,
                };

                if (entry.has_start_time) {
                    if (item.start_time === null || String(item.start_time).trim() === '') {
                        entry.start_time = null;
                    } else {
                        const trimmedTime = String(item.start_time).trim();
                        if (parseTimeToMinutesStrict(trimmedTime) === null) {
                            return NextResponse.json(
                                {
                                    success: false,
                                    error: `Formato de start_time inválido en reorder_batch ("${trimmedTime}"). Use HH:MM o HH:MM:SS válido.`,
                                    code: 'INVALID_START_TIME',
                                },
                                { status: 400 }
                            );
                        }
                        entry.start_time = trimmedTime;
                    }
                }

                if (entry.has_shift_type) {
                    const trimmedShiftType = String(item.shift_type || '').trim();
                    if (!VALID_SHIFT_TYPES.has(trimmedShiftType)) {
                        return NextResponse.json(
                            {
                                success: false,
                                error: `shift_type inválido en reorder_batch ("${trimmedShiftType}"). Valores permitidos: Apertura, Regular, Cierre.`,
                                code: 'INVALID_SHIFT_TYPE',
                            },
                            { status: 400 }
                        );
                    }
                    entry.shift_type = trimmedShiftType;
                }

                dedupMap.set(itemId, entry);
            }
            const sanitizedItems = Array.from(dedupMap.values());

            type ExistingReorderRow = {
                overrides: Record<string, any>;
                start_time: string | null;
                shift_type: string;
                shift: string;
                frequency: string;
                store_model: string;
            };
            const existingById = new Map<string, ExistingReorderRow>();
            const allIds = sanitizedItems.map((it) => it.id);
            for (let i = 0; i < allIds.length; i += 150) {
                const chunk = allIds.slice(i, i + 150);
                const { data: rows, error: readErr } = await supabaseAdmin
                    .from('operating_procedures')
                    .select('id, role, start_time, shift_type, shift, frequency, store_model, overrides')
                    .in('id', chunk);
                if (readErr) throw readErr;
                for (const row of rows || []) {
                    // Excluir estrictamente filas internas ROLES_MODULE
                    if (row.role === 'ROLES_MODULE') continue;
                    existingById.set(String(row.id), {
                        overrides:
                            row.overrides && typeof row.overrides === 'object'
                                ? { ...row.overrides }
                                : {},
                        start_time: row.start_time ?? null,
                        shift_type: String(row.shift_type || 'Regular'),
                        shift: String(row.shift || 'AMBOS').toUpperCase(),
                        frequency: String(row.frequency || 'Diario'),
                        store_model: String(row.store_model || 'AMBOS').toUpperCase(),
                    });
                }
            }

            const nowIso = new Date().toISOString();
            let updatedCount = 0;
            const changedForPositionSync: Array<{
                entry: ReorderBatchEntry;
                prev: ExistingReorderRow;
                nextStartTime: string | null;
                nextShiftType: string;
                nextShift: string;
            }> = [];

            const BATCH_CONCURRENCY = 3;
            for (let i = 0; i < sanitizedItems.length; i += BATCH_CONCURRENCY) {
                const slice = sanitizedItems.slice(i, i + BATCH_CONCURRENCY);
                const results = await Promise.all(
                    slice.map(async (entry) => {
                        const prevRow = existingById.get(entry.id);
                        if (!prevRow) return false;
                        const nextOverrides = { ...prevRow.overrides, order_index: entry.order_index };
                        const patchFields: Record<string, unknown> = {
                            overrides: nextOverrides,
                            updated_at: nowIso,
                        };
                        const nextStartTime = entry.has_start_time
                            ? (entry.start_time ?? null)
                            : prevRow.start_time;
                        const nextShiftType =
                            entry.has_shift_type && entry.shift_type
                                ? entry.shift_type
                                : prevRow.shift_type;
                        let nextShift = prevRow.shift;

                        if (entry.has_start_time) patchFields.start_time = nextStartTime;
                        if (entry.has_shift_type && entry.shift_type) {
                            patchFields.shift_type = nextShiftType;
                            if (nextShiftType === 'Apertura' && prevRow.shift !== 'AM') {
                                nextShift = 'AM';
                                patchFields.shift = 'AM';
                            } else if (nextShiftType === 'Cierre' && prevRow.shift !== 'PM') {
                                nextShift = 'PM';
                                patchFields.shift = 'PM';
                            }
                        }
                        if (user.id) patchFields.updated_by_id = String(user.id);
                        if (user.name) patchFields.updated_by_name = user.name;
                        const { error: updErr } = await supabaseAdmin
                            .from('operating_procedures')
                            .update(patchFields)
                            .eq('id', entry.id);
                        if (updErr) throw updErr;

                        if (
                            (entry.has_start_time && nextStartTime !== prevRow.start_time) ||
                            (entry.has_shift_type && nextShiftType !== prevRow.shift_type)
                        ) {
                            changedForPositionSync.push({
                                entry,
                                prev: prevRow,
                                nextStartTime,
                                nextShiftType,
                                nextShift,
                            });
                        }
                        return true;
                    })
                );
                updatedCount += results.filter(Boolean).length;
            }

            // Sincronizar position_activities secuencialmente para filas cuyo horario o categoría cambió
            for (const item of changedForPositionSync) {
                await syncPositionActivitiesForProcedure({
                    activityId: item.entry.id,
                    startTimeChanged: item.nextStartTime !== item.prev.start_time,
                    newStartTime: item.nextStartTime,
                    frequencyChanged: false,
                    newFrequency: item.prev.frequency,
                    storeModelChanged: false,
                    newStoreModel: item.prev.store_model,
                    shiftChanged: item.nextShift !== item.prev.shift,
                    newShift: item.nextShift,
                    shiftTypeChanged: item.nextShiftType !== item.prev.shift_type,
                    newShiftType: item.nextShiftType,
                });
            }

            return NextResponse.json({ success: true, updated_count: updatedCount });
        }

        const {
            id,
            start_time,
            duration_minutes,
            activity,
            frequency,
            role,
            description,
            shift_type,
            shift,
            overrides,
            store_model,
            safety_approved,
        } = body;

        if (!id) {
            return NextResponse.json({ success: false, error: 'ID is required' }, { status: 400 });
        }

        if (
            (description !== undefined && hasUnsafeChemicalMixture(String(description))) ||
            (activity !== undefined && hasUnsafeChemicalMixture(String(activity)))
        ) {
            return NextResponse.json(
                {
                    success: false,
                    error: 'Por seguridad industrial, está prohibido instruir la mezcla de cloro con desengrasante, ácido, amoníaco o jabón.',
                },
                { status: 400 }
            );
        }

        if (start_time !== undefined && start_time !== null && String(start_time).trim() !== '') {
            if (parseTimeToMinutesStrict(String(start_time).trim()) === null) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `Formato de start_time inválido ("${String(start_time)}"). Use HH:MM o HH:MM:SS válido (00:00–23:59).`,
                        code: 'INVALID_START_TIME',
                    },
                    { status: 400 }
                );
            }
        }

        if (overrides && typeof overrides === 'object' && overrides.stores && typeof overrides.stores === 'object') {
            for (const [storeKey, storeOv] of Object.entries(overrides.stores as Record<string, Record<string, unknown> | null>)) {
                if (storeOv === null) continue;
                const ovTime = storeOv?.start_time ?? storeOv?.startTime;
                if (ovTime !== undefined && ovTime !== null && String(ovTime).trim() !== '') {
                    if (parseTimeToMinutesStrict(String(ovTime).trim()) === null) {
                        return NextResponse.json(
                            {
                                success: false,
                                error: `Formato de start_time inválido en override de tienda "${storeKey}" ("${String(ovTime)}").`,
                                code: 'INVALID_STORE_OVERRIDE_START_TIME',
                            },
                            { status: 400 }
                        );
                    }
                }
            }
        }

        if (activity !== undefined && !String(activity).trim()) {
            return NextResponse.json(
                { success: false, error: 'El nombre de la actividad no puede estar vacío.' },
                { status: 400 }
            );
        }

        if (shift_type !== undefined) {
            const trimmedShiftType = String(shift_type || '').trim();
            if (!VALID_SHIFT_TYPES.has(trimmedShiftType)) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `shift_type inválido ("${trimmedShiftType}"). Valores permitidos: Apertura, Regular, Cierre.`,
                        code: 'INVALID_SHIFT_TYPE',
                    },
                    { status: 400 }
                );
            }
        }

        if (shift !== undefined) {
            const normShift = String(shift || '').trim().toUpperCase();
            if (!VALID_SHIFTS.has(normShift)) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `shift inválido ("${normShift}"). Valores permitidos: AM, PM, AMBOS.`,
                        code: 'INVALID_SHIFT',
                    },
                    { status: 400 }
                );
            }
        }

        if (store_model !== undefined) {
            const normModel = String(store_model || '').trim().toUpperCase();
            if (!VALID_STORE_MODELS.has(normModel)) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `store_model inválido ("${normModel}"). Valores permitidos: REGULAR, DRIVE_THRU, AMBOS.`,
                        code: 'INVALID_STORE_MODEL',
                    },
                    { status: 400 }
                );
            }
        }

        if (role !== undefined && role !== null && String(role).trim().toUpperCase() === 'ROLES_MODULE') {
            return NextResponse.json(
                {
                    success: false,
                    error: 'El valor reservado ROLES_MODULE no está permitido en el catálogo operativo.',
                    code: 'RESERVED_ROLE_VALUE',
                },
                { status: 400 }
            );
        }

        if (duration_minutes !== undefined && duration_minutes !== null && duration_minutes !== '') {
            const parsedDurCheck = Number(duration_minutes);
            if (!Number.isFinite(parsedDurCheck) || parsedDurCheck <= 0) {
                return NextResponse.json(
                    {
                        success: false,
                        error: 'duration_minutes debe ser un número mayor a 0.',
                        code: 'INVALID_DURATION',
                    },
                    { status: 400 }
                );
            }
        }

        const { data: existingRow, error: existingErr } = await supabaseAdmin
            .from('operating_procedures')
            .select('id, activity, description, start_time, shift_type, shift, frequency, store_model, role, overrides')
            .eq('id', id)
            .maybeSingle();

        if (existingErr) {
            return NextResponse.json(
                {
                    success: false,
                    error: `No se pudo leer el procedimiento antes de guardar: ${existingErr.message}`,
                    code: 'PROCEDIMIENTO_OVERRIDE_READ_FAILED',
                },
                { status: 500 }
            );
        }
        if (!existingRow) {
            return NextResponse.json(
                { success: false, error: 'Procedimiento no encontrado.' },
                { status: 404 }
            );
        }
        if (existingRow.role === 'ROLES_MODULE') {
            return NextResponse.json(
                { success: false, error: 'No se pueden editar registros internos ROLES_MODULE desde este endpoint.' },
                { status: 403 }
            );
        }

        const updateData: Record<string, unknown> = { updated_at: new Date().toISOString() };
        if (start_time !== undefined) updateData.start_time = start_time ? String(start_time).trim() : null;
        if (duration_minutes !== undefined) {
            const parsedDuration = Number(duration_minutes);
            updateData.duration_minutes =
                duration_minutes !== null &&
                duration_minutes !== '' &&
                Number.isFinite(parsedDuration)
                    ? parsedDuration
                    : null;
        }
        if (activity !== undefined) updateData.activity = String(activity).trim();
        if (shift_type !== undefined) updateData.shift_type = String(shift_type).trim();
        if (frequency !== undefined) updateData.frequency = String(frequency).trim() || 'Diario';
        if (role !== undefined) updateData.role = role ? String(role).trim() : null;
        if (description !== undefined) {
            updateData.description = sanitizeUnsafeProcedureDescription(String(description));
        }
        if (shift !== undefined) updateData.shift = String(shift).trim().toUpperCase();
        if (store_model !== undefined) updateData.store_model = String(store_model).trim().toUpperCase();

        const activityActuallyChanged =
            activity !== undefined &&
            String(activity).trim() !== String(existingRow.activity ?? '').trim();
        const descriptionActuallyChanged =
            description !== undefined &&
            sanitizeUnsafeProcedureDescription(String(description)) !==
                sanitizeUnsafeProcedureDescription(String(existingRow.description ?? ''));

        if (
            overrides !== undefined ||
            activityActuallyChanged ||
            descriptionActuallyChanged ||
            safety_approved !== undefined
        ) {
            const prevOverrides =
                existingRow.overrides && typeof existingRow.overrides === 'object'
                    ? { ...existingRow.overrides }
                    : {};
            const incomingOverrides: Record<string, any> =
                overrides && typeof overrides === 'object' ? { ...overrides } : {};

            const callerRole = String(user.role || '').trim().toLowerCase();
            const isAdminCaller = callerRole === 'admin' || callerRole === 'administrador';
            if (!isAdminCaller) {
                delete incomingOverrides.safety_approved;
                delete incomingOverrides.needs_manager_safety_review;
                delete incomingOverrides.safety_approved_by;
                delete incomingOverrides.safety_approved_at;
            }

            const mergedStores: Record<string, unknown> = {
                ...(prevOverrides.stores && typeof prevOverrides.stores === 'object'
                    ? prevOverrides.stores
                    : {}),
            };
            if (incomingOverrides.stores && typeof incomingOverrides.stores === 'object') {
                for (const [storeKey, storeVal] of Object.entries(incomingOverrides.stores as Record<string, unknown>)) {
                    if (storeVal === null) {
                        delete mergedStores[storeKey];
                    } else if (storeVal && typeof storeVal === 'object' && !Array.isArray(storeVal)) {
                        mergedStores[storeKey] = storeVal;
                    }
                }
            }

            const baseOverrides: Record<string, unknown> = {
                ...prevOverrides,
                ...incomingOverrides,
            };
            if (Object.keys(mergedStores).length > 0) {
                baseOverrides.stores = mergedStores;
            } else if (incomingOverrides.stores !== undefined) {
                delete baseOverrides.stores;
            }

            if (safety_approved === true && isAdminCaller) {
                baseOverrides.needs_manager_safety_review = false;
                baseOverrides.safety_approved_by = user.name || user.email;
                baseOverrides.safety_approved_at = new Date().toISOString();
            } else if (activityActuallyChanged || descriptionActuallyChanged) {
                baseOverrides.needs_manager_safety_review = true;
            }

            updateData.overrides = baseOverrides;
        }

        if (user.id) updateData.updated_by_id = String(user.id);
        if (user.name) updateData.updated_by_name = user.name;

        const { data, error } = await supabaseAdmin
            .from('operating_procedures')
            .update(updateData)
            .eq('id', id)
            .select(PROCEDURE_COLUMNS)
            .single();

        if (error) throw error;

        // Sincronizar cambios relevantes hacia position_activities (Paso 2 / Tablero / Correos / Calendario)
        const prevStartTime = existingRow.start_time ?? null;
        const nextStartTime = data.start_time ?? null;
        const prevFreq = String(existingRow.frequency || 'Diario').trim();
        const nextFreq = String(data.frequency || 'Diario').trim();
        const prevModel = String(existingRow.store_model || 'AMBOS').trim().toUpperCase();
        const nextModel = String(data.store_model || 'AMBOS').trim().toUpperCase();
        const prevShift = String(existingRow.shift || 'AMBOS').trim().toUpperCase();
        const nextShift = String(data.shift || 'AMBOS').trim().toUpperCase();
        const prevShiftType = String(existingRow.shift_type || 'Regular').trim();
        const nextShiftType = String(data.shift_type || 'Regular').trim();

        await syncPositionActivitiesForProcedure({
            activityId: String(id),
            startTimeChanged: start_time !== undefined && nextStartTime !== prevStartTime,
            newStartTime: nextStartTime,
            frequencyChanged: frequency !== undefined && nextFreq !== prevFreq,
            newFrequency: nextFreq,
            storeModelChanged: store_model !== undefined && nextModel !== prevModel,
            newStoreModel: nextModel,
            shiftChanged: shift !== undefined && nextShift !== prevShift,
            newShift: nextShift,
            shiftTypeChanged: shift_type !== undefined && nextShiftType !== prevShiftType,
            newShiftType: nextShiftType,
        });

        return NextResponse.json({ success: true, data });
    } catch (error: any) {
        return NextResponse.json({ success: false, error: error.message }, { status: 400 });
    }
}

// ═══════════════════════════════════════
// POST - Crear un nuevo procedimiento (ADMIN / SUPERVISOR / MANAGER)
// ═══════════════════════════════════════
export async function POST(request: Request) {
    try {
        const user = await getServerUser(request);
        const authScope = await authorizeStoreScope(user, null, supabaseAdmin, {
            action: 'manage_catalog',
            allowedRoles: CATALOG_WRITE_ROLES,
        });
        if (!authScope.authorized || !user) {
            return NextResponse.json(
                {
                    error:
                        authScope.error ||
                        'Acceso denegado: Solo Admin, Supervisor o Manager pueden crear actividades en el catálogo corporativo.',
                },
                { status: authScope.status || 403 }
            );
        }

        const body = await request.json();
        const {
            start_time,
            duration_minutes,
            activity,
            frequency,
            role,
            description,
            shift_type,
            shift,
            overrides,
            store_model,
        } = body;

        const trimmedActivity = typeof activity === 'string' ? activity.trim() : '';
        const trimmedShiftType = typeof shift_type === 'string' ? shift_type.trim() : '';

        if (!trimmedActivity || !trimmedShiftType) {
            return NextResponse.json(
                {
                    success: false,
                    error: 'Actividad y categoría son obligatorios',
                },
                { status: 400 }
            );
        }

        if (!VALID_SHIFT_TYPES.has(trimmedShiftType)) {
            return NextResponse.json(
                {
                    success: false,
                    error: `shift_type inválido ("${trimmedShiftType}"). Valores permitidos: Apertura, Regular, Cierre.`,
                    code: 'INVALID_SHIFT_TYPE',
                },
                { status: 400 }
            );
        }

        const normalizedShift = (shift ? String(shift) : 'AMBOS').trim().toUpperCase();
        if (!VALID_SHIFTS.has(normalizedShift)) {
            return NextResponse.json(
                {
                    success: false,
                    error: `shift inválido ("${normalizedShift}"). Valores permitidos: AM, PM, AMBOS.`,
                    code: 'INVALID_SHIFT',
                },
                { status: 400 }
            );
        }

        const normalizedStoreModel = (store_model ? String(store_model) : 'AMBOS').trim().toUpperCase();
        if (!VALID_STORE_MODELS.has(normalizedStoreModel)) {
            return NextResponse.json(
                {
                    success: false,
                    error: `store_model inválido ("${normalizedStoreModel}"). Valores permitidos: REGULAR, DRIVE_THRU, AMBOS.`,
                    code: 'INVALID_STORE_MODEL',
                },
                { status: 400 }
            );
        }

        if (role !== undefined && role !== null && String(role).trim().toUpperCase() === 'ROLES_MODULE') {
            return NextResponse.json(
                {
                    success: false,
                    error: 'El valor reservado ROLES_MODULE no está permitido en el catálogo operativo.',
                    code: 'RESERVED_ROLE_VALUE',
                },
                { status: 400 }
            );
        }

        if (
            hasUnsafeChemicalMixture(String(description || '')) ||
            hasUnsafeChemicalMixture(trimmedActivity)
        ) {
            return NextResponse.json(
                {
                    success: false,
                    error: 'Por seguridad industrial, está prohibido instruir la mezcla de cloro con desengrasante, ácido, amoníaco o jabón.',
                },
                { status: 400 }
            );
        }

        if (start_time !== undefined && start_time !== null && String(start_time).trim() !== '') {
            if (parseTimeToMinutesStrict(String(start_time).trim()) === null) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `Formato de start_time inválido ("${String(start_time)}"). Use HH:MM o HH:MM:SS válido (00:00–23:59).`,
                        code: 'INVALID_START_TIME',
                    },
                    { status: 400 }
                );
            }
        }

        const hasDuration = duration_minutes !== null && duration_minutes !== undefined && duration_minutes !== '';
        const parsedDuration = hasDuration ? Number(duration_minutes) : NaN;
        if (hasDuration && (!Number.isFinite(parsedDuration) || parsedDuration <= 0)) {
            return NextResponse.json(
                {
                    success: false,
                    error: 'duration_minutes debe ser un número mayor a 0.',
                    code: 'INVALID_DURATION',
                },
                { status: 400 }
            );
        }

        const sanitizedPostOverrides: Record<string, unknown> =
            overrides && typeof overrides === 'object' ? { ...overrides } : {};
        delete sanitizedPostOverrides.safety_approved;
        delete sanitizedPostOverrides.safety_approved_by;
        delete sanitizedPostOverrides.safety_approved_at;
        const preparedOverrides = {
            ...sanitizedPostOverrides,
            needs_manager_safety_review: true,
        };

        const insertData: Record<string, unknown> = {
            start_time: start_time ? String(start_time).trim() : null,
            duration_minutes: hasDuration ? parsedDuration : null,
            activity: trimmedActivity,
            shift_type: trimmedShiftType,
            frequency: frequency ? String(frequency).trim() || 'Diario' : 'Diario',
            role: role ? String(role).trim() : null,
            description: description ? sanitizeUnsafeProcedureDescription(String(description)) : null,
            shift: normalizedShift,
            overrides: preparedOverrides,
            store_model: normalizedStoreModel,
        };

        if (user.id) {
            insertData.created_by_id = String(user.id);
            insertData.updated_by_id = String(user.id);
        }
        if (user.name) {
            insertData.created_by_name = user.name;
            insertData.updated_by_name = user.name;
        }

        const { data, error } = await supabaseAdmin
            .from('operating_procedures')
            .insert(insertData)
            .select(PROCEDURE_COLUMNS)
            .single();

        if (error) throw error;

        return NextResponse.json({ success: true, data });
    } catch (error: any) {
        return NextResponse.json({ success: false, error: error.message }, { status: 400 });
    }
}

// ═══════════════════════════════════════
// DELETE - Eliminar un procedimiento (SOLO ADMIN)
// ═══════════════════════════════════════
export async function DELETE(request: Request) {
    try {
        const user = await getServerUser(request);
        const authScope = await authorizeStoreScope(user, null, supabaseAdmin, {
            action: 'manage_catalog',
            allowedRoles: ['admin'],
        });
        if (!authScope.authorized || !user) {
            return NextResponse.json(
                {
                    success: false,
                    error: 'ADMIN_ONLY',
                    message: authScope.error || 'Solo la cuenta de Administrador puede eliminar actividades',
                },
                { status: authScope.status || 403 }
            );
        }

        const body = await request.json();
        const { id } = body;

        if (!id) {
            return NextResponse.json({ success: false, error: 'ID is required' }, { status: 400 });
        }

        const { error } = await supabaseAdmin.from('operating_procedures').delete().eq('id', id);

        if (error) throw error;

        return NextResponse.json({ success: true });
    } catch (error: any) {
        return NextResponse.json({ success: false, error: error.message }, { status: 400 });
    }
}
