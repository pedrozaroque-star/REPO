/**
 * @module CreateUserRoute
 * @description API route para registrar un nuevo usuario en Supabase Auth y guardar su perfil en `public.users`.
 * @businessRules
 * - Exige sesión autenticada de `admin` o `supervisor` vía `verifyStaffAuth` (`allowCron: false`).
 * - Bloquea escalación de privilegios: un `supervisor` NO puede crear cuentas con rol `admin` ni `supervisor` (`HTTP 403`).
 * - Aplica lista blanca estricta de columnas de inserción (sin propagar `...otherData` arbitrario).
 * - Almacena siempre la contraseña en `public.users.password` cifrada con `bcrypt` (factor de costo 12).
 * - Para usuarios activos con rol elegible (`admin`, `supervisor`, `manager`, `asistente`, `basecamp`), asegura su registro no destructivo en `bc_people` vía `resolveOrCreateTegPerson`.
 * @dataFlow
 * - Request -> `verifyStaffAuth` + verificación de rol en DB -> `supabaseAdmin.auth.admin.createUser` -> `bcrypt.hash(password, 12)` -> Insert `public.users` -> Response (columnas seguras).
 * @notes
 * - Hardened 2026-11-21: Eliminado mass-assignment `...otherData`, añadida barrera anti-escalación `supervisor -> admin/supervisor` y hash `bcrypt` obligatorio.
 */

import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import bcrypt from 'bcryptjs'
import { invalidateActiveUserStatusCache, verifyStaffAuth } from '@/lib/auth-server'
import { canonicalizeBasecampEmail, resolveOrCreateTegPerson } from '@/lib/basecamp-person-resolver'

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://placeholder.supabase.co'
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''

const ALLOWED_TARGET_ROLES = new Set([
    'admin',
    'supervisor',
    'general_manager',
    'manager',
    'gerente',
    'asistente',
    'assistant',
    'shift_leader',
    'planificador',
    'basecamp',
    'accounting',
    'contador',
    'auditor',
])

const BASECAMP_SYNC_ROLES = new Set([
    'admin',
    'administrador',
    'supervisor',
    'general_manager',
    'manager',
    'gerente',
    'asistente',
    'assistant',
    'basecamp',
])

const SINGLE_STORE_STAFF_ROLES = new Set([
    'manager',
    'asistente',
    'general_manager',
    'gerente',
    'assistant',
    'shift_leader',
])

function extractDeactivateIds(body: any, otherData: any, excludeId?: number | null): number[] {
    const rawList: unknown[] = []
    if (Array.isArray(body?.deactivateUserIds)) rawList.push(...body.deactivateUserIds)
    if (Array.isArray(otherData?.deactivateUserIds)) rawList.push(...otherData.deactivateUserIds)
    if (body?.deactivateCurrentId !== undefined && body?.deactivateCurrentId !== null) {
        rawList.push(body.deactivateCurrentId)
    }
    if (otherData?.deactivateCurrentId !== undefined && otherData?.deactivateCurrentId !== null) {
        rawList.push(otherData.deactivateCurrentId)
    }
    const ids = new Set<number>()
    for (const item of rawList) {
        const n = Number(item)
        if (Number.isFinite(n) && n > 0 && n !== Number(excludeId)) {
            ids.add(n)
        }
    }
    return Array.from(ids)
}

export async function POST(request: NextRequest) {
    const auth = await verifyStaffAuth(request, { allowedRoles: ['admin', 'supervisor'], allowCron: false })
    if (!auth.authorized || !auth.user) return auth.response!

    if (!supabaseServiceKey || supabaseServiceKey === 'placeholder') {
        console.error('⚠️ SUPABASE_SERVICE_ROLE_KEY no está configurado. La creación de usuarios fallará.')
        return NextResponse.json({ success: false, error: 'Configuración de seguridad del servidor no disponible' }, { status: 500 })
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
        auth: {
            persistSession: false,
            autoRefreshToken: false,
        },
    })

    try {
        const body = await request.json()
        const rawEmail = body?.email
        const rawPassword = body?.password
        const rawFullName = body?.fullName ?? body?.full_name
        const rawRole = body?.role
        const rawStoreId = body?.storeId ?? body?.store_id
        const otherData = body?.otherData && typeof body.otherData === 'object' ? body.otherData : {}

        if (typeof rawEmail !== 'string' || !rawEmail.trim() || rawEmail.trim().length > 254) {
            return NextResponse.json({ success: false, error: 'Correo electrónico inválido' }, { status: 400 })
        }
        if (typeof rawPassword !== 'string' || rawPassword.trim().length < 6 || rawPassword.length > 256) {
            return NextResponse.json({ success: false, error: 'La contraseña debe tener al menos 6 caracteres' }, { status: 400 })
        }
        if (typeof rawFullName !== 'string' || !rawFullName.trim()) {
            return NextResponse.json({ success: false, error: 'El nombre completo es obligatorio' }, { status: 400 })
        }

        const normalizedEmail = rawEmail.trim().toLowerCase()
        const fullName = rawFullName.trim()
        const targetRole = String(rawRole || 'auditor').trim().toLowerCase()

        if (!ALLOWED_TARGET_ROLES.has(targetRole)) {
            return NextResponse.json({ success: false, error: `Rol no permitido: ${targetRole}` }, { status: 400 })
        }

        // Consultar rol autoritativo del invocador en public.users
        let callerRole = String(auth.user.role || '').trim().toLowerCase()
        const callerIdNum = Number(auth.user.id)
        if (Number.isFinite(callerIdNum) && callerIdNum > 0) {
            const { data: callerDb } = await supabaseAdmin
                .from('users')
                .select('role, is_active')
                .eq('id', callerIdNum)
                .maybeSingle()
            if (!callerDb || callerDb.is_active === false) {
                return NextResponse.json({ success: false, error: 'Cuenta invocadora inactiva o no autorizada' }, { status: 403 })
            }
            callerRole = String(callerDb.role || callerRole).trim().toLowerCase()
        }

        const isAdmin = callerRole === 'admin' || callerRole === 'administrador'
        if (!isAdmin && callerRole !== 'supervisor') {
            return NextResponse.json({ success: false, error: 'Forbidden: Permisos insuficientes' }, { status: 403 })
        }

        // Impedir escalación de privilegios por parte de un supervisor
        if (!isAdmin && (targetRole === 'admin' || targetRole === 'administrador' || targetRole === 'supervisor')) {
            return NextResponse.json(
                { success: false, error: 'Forbidden: Un supervisor no puede crear cuentas de administrador o supervisor.' },
                { status: 403 }
            )
        }

        // 1. Crear usuario en Supabase Auth
        const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({
            email: normalizedEmail,
            password: rawPassword,
            email_confirm: true,
            user_metadata: {
                full_name: fullName,
            },
        })

        if (authError) {
            console.error('❌ Error Auth:', authError)
            return NextResponse.json({ success: false, error: 'Error Auth: ' + authError.message }, { status: 400 })
        }

        const newUserId = authData.user?.id
        if (!newUserId) {
            return NextResponse.json({ success: false, error: 'No se obtuvo ID del nuevo usuario' }, { status: 500 })
        }

        // 2. Construir payload con whitelist explícita y hash bcrypt (cost 12)
        const hashedPassword = await bcrypt.hash(rawPassword, 12)

        const rawStoreScope = body?.store_scope ?? otherData.store_scope
        const rawIsActive = body?.is_active ?? otherData.is_active
        const rawPhone = body?.phone ?? otherData.phone
        const rawPositionType = body?.position_type ?? otherData.position_type
        const rawToastGuid = body?.toast_guid ?? otherData.toast_guid

        const parsedStoreId =
            rawStoreId !== null && rawStoreId !== undefined && rawStoreId !== '' && Number.isFinite(Number(rawStoreId))
                ? Number(rawStoreId)
                : null

        const cleanToastGuid =
            typeof rawToastGuid === 'string' && rawToastGuid.trim() ? rawToastGuid.trim() : null

        let resolvedPhone =
            typeof rawPhone === 'string' && rawPhone.trim() ? rawPhone.trim() : null

        if (!resolvedPhone && cleanToastGuid) {
            const { data: toastEmp } = await supabaseAdmin
                .from('toast_employees')
                .select('phone')
                .eq('toast_guid', cleanToastGuid)
                .maybeSingle()
            if (typeof toastEmp?.phone === 'string' && toastEmp.phone.trim()) {
                resolvedPhone = toastEmp.phone.trim()
            }
        }

        let resolvedStoreScope: string[] | null = Array.isArray(rawStoreScope)
            ? rawStoreScope.map((s: unknown) => String(s)).filter(Boolean)
            : null

        if (SINGLE_STORE_STAFF_ROLES.has(targetRole)) {
            if (parsedStoreId) {
                const { data: storeRow } = await supabaseAdmin
                    .from('stores')
                    .select('code')
                    .eq('id', parsedStoreId)
                    .maybeSingle()
                resolvedStoreScope =
                    typeof storeRow?.code === 'string' && storeRow.code.trim()
                        ? [storeRow.code.trim()]
                        : null
            } else {
                resolvedStoreScope = null
            }
        } else if (targetRole !== 'supervisor' && (!resolvedStoreScope || resolvedStoreScope.length === 0)) {
            resolvedStoreScope = null
        }

        const userPayload: Record<string, unknown> = {
            auth_id: newUserId,
            email: normalizedEmail,
            password: hashedPassword,
            full_name: fullName,
            role: targetRole,
            store_id: parsedStoreId,
            store_scope: resolvedStoreScope,
            is_active: typeof rawIsActive === 'boolean' ? rawIsActive : true,
            phone: resolvedPhone,
            toast_guid: cleanToastGuid,
        }

        if (typeof rawPositionType === 'string' && rawPositionType.trim()) {
            userPayload.position_type = rawPositionType.trim()
        } else if (SINGLE_STORE_STAFF_ROLES.has(targetRole)) {
            userPayload.position_type = 'kitchen'
        }

        const { data: insertedUser, error: dbError } = await supabaseAdmin
            .from('users')
            .insert(userPayload)
            .select('id, email, full_name, role, phone, is_active, store_scope, avatar_url, last_login, created_at, updated_at, auth_id, store_id, google_email_connected, position_type, toast_guid')
            .single()

        if (dbError) {
            console.error('❌ Error DB public.users:', dbError)
            await supabaseAdmin.auth.admin.deleteUser(newUserId)
            return NextResponse.json({ success: false, error: 'Error DB: ' + dbError.message }, { status: 500 })
        }

        invalidateActiveUserStatusCache(insertedUser?.id, insertedUser?.email)

        // 3. Desactivar usuarios reemplazados/salientes DESPUÉS de que la creación haya sido exitosa
        const idsToDeactivate = extractDeactivateIds(body, otherData, insertedUser?.id)
        if (idsToDeactivate.length > 0) {
            const { data: targetsToDeact } = await supabaseAdmin
                .from('users')
                .select('id, email, role')
                .in('id', idsToDeactivate)
            const allowedDeactUsers = (targetsToDeact || []).filter((u: any) => {
                if (isAdmin) return true
                const r = String(u.role || '').trim().toLowerCase()
                return r !== 'admin' && r !== 'administrador' && r !== 'supervisor'
            })
            const allowedIds = allowedDeactUsers.map((u: any) => Number(u.id))
            if (allowedIds.length > 0) {
                await supabaseAdmin
                    .from('users')
                    .update({ is_active: false, updated_at: new Date().toISOString() })
                    .in('id', allowedIds)
                for (const u of allowedDeactUsers) {
                    invalidateActiveUserStatusCache(u.id, u.email)
                }
            }
        }

        // Sincronizar de forma no destructiva en bc_people para que el colaborador aparezca listo en Basecamp
        if (insertedUser && insertedUser.is_active !== false && BASECAMP_SYNC_ROLES.has(targetRole)) {
            try {
                const resolved = await resolveOrCreateTegPerson(supabaseAdmin, {
                    email: insertedUser.email,
                    name: insertedUser.full_name,
                    role: insertedUser.role,
                })
                if (resolved?.id && insertedUser.email?.toLowerCase() !== 'roque@tacosgavilan.com') {
                    const canonEmail = canonicalizeBasecampEmail(insertedUser.email)
                    await supabaseAdmin
                        .from('bc_people')
                        .update({
                            is_active: true,
                            ...(canonEmail ? { email: canonEmail } : {}),
                            updated_at: new Date().toISOString(),
                        })
                        .eq('id', resolved.id)
                }
            } catch (bcSyncErr) {
                console.warn('⚠️ [create-user] Non-blocking bc_people upsert warning:', bcSyncErr)
            }
        }

        return NextResponse.json({ success: true, data: insertedUser })
    } catch (err: any) {
        console.error('❌ Error inesperado en create-user:', err)
        return NextResponse.json({ success: false, error: err.message }, { status: 500 })
    }
}
