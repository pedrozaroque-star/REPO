/**
 * @module app/api/gavilan-pos/manager-approval/route
 * @description Autorización de gerente para Gavilan POS con PIN real (hash scrypt), reemplazando los botones
 *              `$0.00` "Empleado" / "Policia" de Toast por descuentos auditados.
 *
 * @businessRules
 * - `SET_PIN`: solo roles `admin`, `supervisor`, `manager`, `asistente` con sesión TEG válida registran/actualizan su PIN (4–8 dígitos, no trivial).
 * - `VERIFY`: cualquier usuario con sesión TEG (la cajera) solicita; el gerente teclea su PIN. Si coincide con un PIN activo:
 *   se valida el descuento (`EMPLEADO` = 50%; `POLICIA` = 50% o 100%) o la anulación (`VOID_ORDER`),
 *   se registra en `gavilan_pos_discount_approvals` y se devuelve SOLO el nombre del gerente (nunca el PIN).
 * - Anti fuerza bruta: 5 fallos en 5 minutos por usuario solicitante → 429.
 * - Fecha operativa con regla de 6:00 AM (`getCaliforniaBusinessDate`, America/Los_Angeles).
 *
 * @dataFlow
 * - `CashierRegister` (modal PIN) → POST → `gavilan_pos_manager_pins` (lectura) + `gavilan_pos_discount_approvals` (inserción).
 *
 * @notes
 * - Sin columnas generadas en los payloads (regla 428C9).
 */
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { getServerUser } from '@/lib/auth-server'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import { verifyRonosPin } from '@/lib/delivery-armor'
import {
    OFFICIAL_POS_DISCOUNTS,
    MANAGER_COMP_REASONS,
    isAllowedDiscount,
    isValidManagerCompReason,
} from '@/lib/gavilan-pos/register-layout'
import type { PosJobCode } from '@/lib/gavilan-pos/pos-engine'
import {
    MANAGER_ROLES,
    clearAttempts,
    hashPin,
    isRateLimited,
    isValidPinFormat,
    isWeakPin,
    registerFailedAttempt,
    verifyPin,
} from '@/lib/gavilan-pos/manager-pin'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

function mapRonosJobTitleToPosJobCode(jobTitle: string | null | undefined): { jobCode: PosJobCode; isManager: boolean } {
    const n = String(jobTitle || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
    if (/(owner|admin|director|supervisor|general\s*manager|\bgm\b|gerente\s*general|manager|gerente)/.test(n) && !/(asst|assistant|asistente)/.test(n)) {
        return { jobCode: 'MANAGER', isManager: true }
    }
    if (/(asst|assistant|asistente)/.test(n)) {
        return { jobCode: 'ASST_MANAGER', isManager: true }
    }
    if (/(shift\s*lead|leader|lider|encargad|pic)/.test(n)) {
        return { jobCode: 'SHIFT_LEADER', isManager: true }
    }
    if (/(cook|cocin|taquer|parrill|prep|kitchen|bodega)/.test(n)) {
        return { jobCode: 'COOK', isManager: false }
    }
    return { jobCode: 'CASHIER', isManager: false }
}

export async function POST(req: Request) {
    const user = await getServerUser(req)

    let body: any
    try {
        body = await req.json()
    } catch {
        return NextResponse.json({ ok: false, error: 'JSON inválido' }, { status: 400 })
    }
    const action = String(body?.action || '')

    try {
        if (action === 'SET_PIN') {
            if (!user) {
                return NextResponse.json({ ok: false, error: 'No autenticado. Inicia sesión nuevamente.' }, { status: 401 })
            }
            const role = String(user.role || '').toLowerCase()
            if (!MANAGER_ROLES.includes(role)) {
                return NextResponse.json({ ok: false, error: 'Solo gerentes, asistentes, supervisores o administradores pueden registrar un PIN.' }, { status: 403 })
            }
            const pin = body?.pin
            if (!isValidPinFormat(pin)) {
                return NextResponse.json({ ok: false, error: 'El PIN debe tener de 4 a 8 dígitos.' }, { status: 400 })
            }
            if (isWeakPin(pin)) {
                return NextResponse.json({ ok: false, error: 'PIN demasiado fácil (repetido o en secuencia). Elige otro.' }, { status: 400 })
            }
            // Prevent two approvers sharing the same PIN (would make the audit trail ambiguous)
            const { data: others, error: othersErr } = await supabaseAdmin
                .from('gavilan_pos_manager_pins')
                .select('approver_email, pin_salt, pin_hash')
                .eq('is_active', true)
            if (othersErr) throw othersErr
            const email = String(user.email).trim().toLowerCase()
            const clash = (others || []).some((o: any) => o.approver_email !== email && verifyPin(pin, o.pin_salt, o.pin_hash))
            if (clash) {
                return NextResponse.json({ ok: false, error: 'Ese PIN ya está en uso por otro gerente. Elige otro.' }, { status: 409 })
            }
            const { salt, hash } = hashPin(pin)
            const storeNumber = Number.isFinite(Number(user.store_id)) ? Number(user.store_id) : null
            const { error } = await supabaseAdmin
                .from('gavilan_pos_manager_pins')
                .upsert({
                    approver_email: email,
                    approver_name: user.name || email,
                    approver_role: role,
                    store_number: storeNumber,
                    pin_salt: salt,
                    pin_hash: hash,
                    is_active: true,
                    failed_attempts: 0,
                    locked_until: null,
                    updated_at: new Date().toISOString(),
                }, { onConflict: 'approver_email' })
            if (error) throw error
            return NextResponse.json({ ok: true, approverName: user.name || email })
        }

        if (action === 'RESOLVE_PIN') {
            if (!user) {
                return NextResponse.json({ ok: false, error: 'No autenticado. Inicia sesión nuevamente.' }, { status: 401 })
            }
            const forwardedFor = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || req.headers.get('x-real-ip') || 'pos-lan'
            const requesterEmail = user?.email ? String(user.email).trim().toLowerCase() : null
            const requesterKey = requesterEmail || `pos-ip:${forwardedFor}`
            if (isRateLimited(requesterKey)) {
                return NextResponse.json({ ok: false, error: 'Demasiados intentos. Espera 5 minutos.' }, { status: 429 })
            }
            const pin = String(body?.pin || '').trim()
            if (!isValidPinFormat(pin)) {
                registerFailedAttempt(requesterKey)
                return NextResponse.json({ ok: false, error: 'El PIN debe tener de 4 a 8 dígitos.' }, { status: 400 })
            }
            const storeNumber = Number.isFinite(Number(body?.storeNumber)) && Number(body.storeNumber) > 0
                ? Number(body.storeNumber)
                : 14

            // 1) Check dedicated Gavilan POS scrypt manager PINs first
            const { data: mgrPins } = await supabaseAdmin
                .from('gavilan_pos_manager_pins')
                .select('id, approver_name, approver_role, pin_salt, pin_hash')
                .eq('is_active', true)
            const mgrMatch = (mgrPins || []).find((p: any) => verifyPin(pin, p.pin_salt, p.pin_hash))
            if (mgrMatch) {
                clearAttempts(requesterKey)
                const mapped = mapRonosJobTitleToPosJobCode(mgrMatch.approver_role || 'Manager')
                return NextResponse.json({
                    ok: true,
                    employeeName: mgrMatch.approver_name,
                    jobCode: mapped.isManager ? mapped.jobCode : 'MANAGER',
                    jobTitle: mgrMatch.approver_role || 'Manager',
                    isManager: true,
                    source: 'MANAGER_PIN',
                })
            }

            // 2) Resolve live against real active Tacos Gavilan RONOS roster (546+ active staff & managers)
            if (/^\d{4}$/.test(pin)) {
                const ronosRes = await verifyRonosPin(storeNumber, pin)
                if (ronosRes.valid && ronosRes.fullName) {
                    clearAttempts(requesterKey)
                    const mapped = mapRonosJobTitleToPosJobCode(ronosRes.jobTitle)
                    return NextResponse.json({
                        ok: true,
                        employeeName: ronosRes.fullName,
                        jobCode: mapped.jobCode,
                        jobTitle: ronosRes.jobTitle || 'Colaborador',
                        isManager: mapped.isManager,
                        source: 'RONOS',
                    })
                }
            }

            registerFailedAttempt(requesterKey)
            return NextResponse.json(
                { ok: false, error: 'PIN no encontrado en RONOS ni en PINs de gerente.' },
                { status: 401 }
            )
        }

        if (action === 'LOG_CASHIER_DISCOUNT') {
            if (!user) {
                return NextResponse.json({ ok: false, error: 'No autenticado. Inicia sesión nuevamente.' }, { status: 401 })
            }
            const approvalType = String(body?.approvalType || '').trim()
            const discountPct = Number(body?.discountPct ?? 0)
            const fixedAmount = Number(body?.fixedAmount ?? 0)
            if (!isAllowedDiscount(approvalType, discountPct, fixedAmount)) {
                return NextResponse.json({ ok: false, error: 'Tipo o valor de descuento no permitido en el catálogo oficial.' }, { status: 400 })
            }
            const def = OFFICIAL_POS_DISCOUNTS[approvalType]
            if (def.requiresReason && !isValidManagerCompReason(body?.reasonCode)) {
                return NextResponse.json({ ok: false, error: 'Motivo de cortesía obligatorio no válido.' }, { status: 400 })
            }
            const reasonObj = body?.reasonCode ? MANAGER_COMP_REASONS.find(r => r.code === body.reasonCode) : null
            const cashierName = String(body?.cashierName || user.name || user.email || 'Cajera').trim().slice(0, 120)
            const requesterEmail = String(user.email || 'pos-terminal@tacosgavilan.com').trim().toLowerCase()
            const storeNumber = Number.isFinite(Number(body?.storeNumber)) ? Number(body.storeNumber) : null
            const noteParts = [
                'CASHIER_NO_PIN',
                `scope=${def.scope}`,
                def.valueKind === 'FIXED' ? `fixed=$${def.fixedAmount.toFixed(2)}` : `pct=${def.percentage}%`,
                reasonObj ? `reason=${reasonObj.toastName}` : null,
                body?.targetItems ? `items=${String(body.targetItems).slice(0, 120)}` : null,
            ].filter(Boolean)

            const { data: logRow, error: logErr } = await supabaseAdmin
                .from('gavilan_pos_discount_approvals')
                .insert({
                    client_order_id: body?.clientOrderId ? String(body.clientOrderId).slice(0, 120) : null,
                    store_number: storeNumber,
                    business_date: getCaliforniaBusinessDate(),
                    discount_type: approvalType,
                    discount_pct: def.valueKind === 'PERCENT' ? def.percentage : 0,
                    approver_name: cashierName,
                    approver_email: requesterEmail,
                    requested_by_email: requesterEmail,
                    note: noteParts.join(' | ').slice(0, 300),
                })
                .select('id')
                .single()
            if (logErr) throw logErr

            return NextResponse.json({ ok: true, approverName: cashierName, approvalId: logRow?.id })
        }

        if (action === 'VERIFY') {
            if (!user) {
                return NextResponse.json({ ok: false, error: 'No autenticado. Inicia sesión nuevamente.' }, { status: 401 })
            }
            const forwardedFor = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || req.headers.get('x-real-ip') || 'pos-lan'
            const requesterEmail = user?.email ? String(user.email).trim().toLowerCase() : null
            const requesterKey = requesterEmail || `pos-ip:${forwardedFor}`
            if (isRateLimited(requesterKey)) {
                return NextResponse.json({ ok: false, error: 'Demasiados intentos. Espera 5 minutos.' }, { status: 429 })
            }
            const pin = body?.pin
            const approvalType = String(body?.approvalType || '')
            const discountPct = Number(body?.discountPct ?? 0)
            if (!isValidPinFormat(pin)) {
                registerFailedAttempt(requesterKey)
                return NextResponse.json({ ok: false, error: 'PIN inválido.' }, { status: 400 })
            }
            const isVoid = approvalType === 'VOID_ORDER'
            const isDirectManagerVerify =
                approvalType === 'TERMINAL_UNLOCK' ||
                approvalType === 'NO_SALE' ||
                approvalType === 'CASH_DRAWER' ||
                approvalType === 'TOGGLE_86' ||
                approvalType === 'TIP_OVERRIDE' ||
                approvalType === 'SAF_OVERRIDE' ||
                approvalType === 'OPEN_PRICE' ||
                approvalType === 'REFUND_ORDER' ||
                approvalType === 'Z_REPORT' ||
                approvalType === 'EARLY_LUNCH_OVERRIDE'
            if (!isVoid && !isDirectManagerVerify && !isAllowedDiscount(approvalType, discountPct)) {
                return NextResponse.json({ ok: false, error: 'Tipo o porcentaje de descuento no permitido.' }, { status: 400 })
            }

            const { data: pins, error: pinsErr } = await supabaseAdmin
                .from('gavilan_pos_manager_pins')
                .select('id, approver_name, approver_email, pin_salt, pin_hash')
                .eq('is_active', true)
            if (pinsErr) throw pinsErr
            let match: { id?: string; approver_name: string; approver_email: string; jobCode?: PosJobCode; isRonosFallback?: boolean } | undefined =
                (pins || []).find((p: any) => verifyPin(pin, p.pin_salt, p.pin_hash))

            // Fallback to live active RONOS roster when no scrypt manager PIN matches (e.g., 4-digit RONOS PIN of active manager/supervisor/GM)
            if (!match && /^\d{4}$/.test(String(pin || '').trim())) {
                const verifyStoreNum = Number.isFinite(Number(body?.storeNumber)) && Number(body.storeNumber) > 0
                    ? Number(body.storeNumber)
                    : 14
                const ronosCheck = await verifyRonosPin(verifyStoreNum, String(pin).trim())
                if (ronosCheck.valid && ronosCheck.fullName) {
                    const mapped = mapRonosJobTitleToPosJobCode(ronosCheck.jobTitle)
                    if (mapped.isManager || approvalType === 'TERMINAL_UNLOCK') {
                        match = {
                            approver_name: ronosCheck.fullName,
                            approver_email: requesterEmail || 'ronos-pin@tacosgavilan.com',
                            jobCode: mapped.jobCode,
                            isRonosFallback: true,
                        }
                    }
                }
            }

            if (!match) {
                registerFailedAttempt(requesterKey)
                return NextResponse.json({ ok: false, error: 'PIN incorrecto.' }, { status: 401 })
            }
            clearAttempts(requesterKey)

            const nowIso = new Date().toISOString()
            if (match.id && !match.isRonosFallback) {
                await supabaseAdmin.from('gavilan_pos_manager_pins').update({ last_used_at: nowIso, updated_at: nowIso }).eq('id', match.id)
            }
            if (isDirectManagerVerify) {
                return NextResponse.json({ ok: true, approverName: match.approver_name, jobCode: match.jobCode || 'MANAGER' })
            }
            const storeNumber = Number.isFinite(Number(body?.storeNumber)) ? Number(body.storeNumber) : null
            const { data: logRow, error: logErr } = await supabaseAdmin
                .from('gavilan_pos_discount_approvals')
                .insert({
                    client_order_id: body?.clientOrderId ? String(body.clientOrderId).slice(0, 120) : null,
                    store_number: storeNumber,
                    business_date: getCaliforniaBusinessDate(),
                    discount_type: isVoid ? 'VOID_ORDER' : approvalType,
                    discount_pct: isVoid ? 0 : discountPct,
                    approver_name: match.approver_name,
                    approver_email: match.approver_email,
                    requested_by_email: requesterEmail || 'pos-terminal@tacosgavilan.com',
                    note: body?.note ? String(body.note).slice(0, 300) : null,
                })
                .select('id')
                .single()
            if (logErr) throw logErr

            return NextResponse.json({ ok: true, approverName: match.approver_name, approvalId: logRow?.id })
        }

        return NextResponse.json({ ok: false, error: `Acción desconocida: ${action}` }, { status: 400 })
    } catch (error: any) {
        console.error('[Gavilan POS Manager Approval Error]:', error)
        return NextResponse.json({ ok: false, error: error?.message || 'Error interno' }, { status: 500 })
    }
}
