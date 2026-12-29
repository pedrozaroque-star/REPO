import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;
import { authorizeStoreScope, getServerUser } from '@/lib/auth-server';
import {
    evaluateProcedureSafetyReview,
    hasUnsafeChemicalMixture,
    sanitizeUnsafeProcedureDescription,
} from '@/lib/actividades-resolution';
import { parseTimeToMinutesStrict } from '@/lib/store-time-offset';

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
            .select('*')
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

const CATALOG_WRITE_ROLES = ['admin', 'supervisor', 'manager', 'gerente', 'general_manager'];
const VALID_SHIFT_TYPES = new Set(['Apertura', 'Regular', 'Cierre']);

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

            const existingById = new Map<string, Record<string, any>>();
            const allIds = sanitizedItems.map((it) => it.id);
            for (let i = 0; i < allIds.length; i += 150) {
                const chunk = allIds.slice(i, i + 150);
                const { data: rows, error: readErr } = await supabaseAdmin
                    .from('operating_procedures')
                    .select('id, overrides')
                    .in('id', chunk);
                if (readErr) throw readErr;
                for (const row of rows || []) {
                    existingById.set(
                        String(row.id),
                        row.overrides && typeof row.overrides === 'object' ? { ...row.overrides } : {}
                    );
                }
            }

            const nowIso = new Date().toISOString();
            let updatedCount = 0;
            const BATCH_CONCURRENCY = 3;
            for (let i = 0; i < sanitizedItems.length; i += BATCH_CONCURRENCY) {
                const slice = sanitizedItems.slice(i, i + BATCH_CONCURRENCY);
                const results = await Promise.all(
                    slice.map(async (entry) => {
                        const prevOverrides = existingById.get(entry.id);
                        if (!prevOverrides) return false;
                        const nextOverrides = { ...prevOverrides, order_index: entry.order_index };
                        const patchFields: Record<string, unknown> = {
                            overrides: nextOverrides,
                            updated_at: nowIso,
                        };
                        if (entry.has_start_time) patchFields.start_time = entry.start_time ?? null;
                        if (entry.has_shift_type && entry.shift_type) patchFields.shift_type = entry.shift_type;
                        if (user.id) patchFields.updated_by_id = String(user.id);
                        if (user.name) patchFields.updated_by_name = user.name;
                        const { error: updErr } = await supabaseAdmin
                            .from('operating_procedures')
                            .update(patchFields)
                            .eq('id', entry.id);
                        if (updErr) throw updErr;
                        return true;
                    })
                );
                updatedCount += results.filter(Boolean).length;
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
        if (frequency !== undefined) updateData.frequency = String(frequency).trim();
        if (role !== undefined) updateData.role = role;
        if (description !== undefined) {
            updateData.description = sanitizeUnsafeProcedureDescription(String(description));
        }
        if (shift !== undefined) updateData.shift = shift;

        if (
            overrides !== undefined ||
            activity !== undefined ||
            description !== undefined ||
            safety_approved !== undefined
        ) {
            const { data: existingRow, error: existingErr } = await supabaseAdmin
                .from('operating_procedures')
                .select('id, overrides')
                .eq('id', id)
                .maybeSingle();

            if (existingErr) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `No se pudo leer el estado actual de overrides antes de guardar: ${existingErr.message}`,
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

            const prevOverrides =
                existingRow.overrides && typeof existingRow.overrides === 'object'
                    ? { ...existingRow.overrides }
                    : {};
            const incomingOverrides: Record<string, any> =
                overrides && typeof overrides === 'object' ? { ...overrides } : {};

            const isAdminCaller = user.role === 'admin' || user.role === 'administrador';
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
            } else if (activity !== undefined || description !== undefined) {
                baseOverrides.needs_manager_safety_review = true;
            }

            updateData.overrides = baseOverrides;
        }

        if (store_model !== undefined) updateData.store_model = store_model;

        if (user.id) updateData.updated_by_id = String(user.id);
        if (user.name) updateData.updated_by_name = user.name;

        const { data, error } = await supabaseAdmin
            .from('operating_procedures')
            .update(updateData)
            .eq('id', id)
            .select()
            .single();

        if (error) throw error;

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

        if (!activity || !shift_type) {
            return NextResponse.json(
                {
                    success: false,
                    error: 'Actividad y categoría son obligatorios',
                },
                { status: 400 }
            );
        }

        if (
            hasUnsafeChemicalMixture(String(description || '')) ||
            hasUnsafeChemicalMixture(String(activity || ''))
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

        const parsedDuration = Number(duration_minutes);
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
            duration_minutes:
                duration_minutes !== null &&
                duration_minutes !== undefined &&
                duration_minutes !== '' &&
                Number.isFinite(parsedDuration)
                    ? parsedDuration
                    : null,
            activity: String(activity).trim(),
            shift_type: String(shift_type).trim(),
            frequency: frequency ? String(frequency).trim() : 'Diario',
            role: role || null,
            description: description ? sanitizeUnsafeProcedureDescription(String(description)) : null,
            shift: shift || 'AMBOS',
            overrides: preparedOverrides,
            store_model: store_model || 'AMBOS',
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
            .select()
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
