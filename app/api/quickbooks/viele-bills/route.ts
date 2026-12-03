/**
 * @module QuickBooksVieleBillsAPI
 * @description Endpoint REST para listar las facturas de Viele & Sons (Sodas, Insumos Generales y Químicos
 *              Imperial Chemical) sincronizadas desde Wholesail / ClearNine, disparar sincronización manual
 *              controlada (`POST action='sync_now'`), vincular tokens por tienda o cuenta, y crear sus Bills
 *              automáticamente en QuickBooks Online (Vendor ID '1': "Viele & Sons").
 *
 * @businessRules
 * - Acceso exclusivo para rol `admin` mediante `verifyStaffAuth` (`allowedRoles: ['admin']`; `allowCron: false` en POST).
 * - GET (100% solo lectura — cero escrituras en Supabase): Devuelve facturas de Viele & Sons desde caché/Wholesail
 *   cruzadas con Bills de QBO (`VendorRef = '1'`), KPIs por categoría (`SODAS`, `SUPPLIES`, `SUPPLIES_SPLIT`, `CHEMICALS`)
 *   y estado de conexión (`wholesailDirectStores` vs `clearNineFallbackStores`). Por defecto consulta ventana móvil de 45 días LA (`<= 366` días máximo).
 * - POST (validación estricta de `action`):
 *   1) `action = 'sync_now'`: Ejecuta `syncAllVieleStoresFromClearNine` con presupuesto interactivo (`42s`), bloqueo single-flight en memoria y cooldown de `20s` por alcance (`all` o `store:<id>`), tope `<= 95` días hacia atrás.
 *   2) `action = 'connect_wholesail_link'`: Registra enlaces/tokens `_wsrt` de Wholesail en Supabase (`integrations`), validando `storeId` opcional.
 *   3) `action = 'request_wholesail_passcode'`: Envía código de 6 dígitos únicamente a correos corporativos `@tacosgavilan.com` con rate-limit (`checkRateLimit`).
 *   4) `action = 'verify_wholesail_passcode'`: Verifica código de 6 dígitos con dominio `@tacosgavilan.com` y rate-limit estricto contra fuerza bruta.
 *   5) `action = 'create_bills'` (default solo si `action` viene omitido): Crea Bills en QBO (máx 50 por lote, deduplicados, `accountId` restringido a `103 | 22 | 79` y splits cuadrando al centavo).
 *
 * @dataFlow
 * - UI (`app/admin/crear-bills/page.tsx` / `components/quickbooks/VieleWholesailBillsTab.tsx`) -> `/api/quickbooks/viele-bills` -> `lib/viele-wholesail-bills.ts` -> Wholesail / ClearNine / QuickBooks Online API.
 *
 * @notes
 * - Soporta creación individual y por lote con validación anti-duplicados por `DocNumber` (sin sufijos `-IN`/`-CM`/`-DM`).
 * - HARDENING (2026-12-02): `GET` 100% read-only (sin `refresh=true` en GET), nueva acción `POST sync_now` con lock + cooldown 20s, validación estricta de fechas calendario / allowlists / GL splits / `@tacosgavilan.com` + `checkRateLimit`, paridad QBO 401 (`isAuthError` + `reauthUrl`) y sanitización de errores upstream.
 */

import { NextRequest, NextResponse } from 'next/server';
import { checkRateLimit, verifyStaffAuth } from '@/lib/auth-server';
import {
    createQuickBooksBillsForVieleBatch,
    CreateVieleBillInput,
    fetchVieleWholesailInvoicesWithBillStatus,
    registerWholesailLinkOrToken,
    requestWholesailPasscode,
    STORE_QB_MAPPINGS,
    syncAllVieleStoresFromClearNine,
    verifyWholesailPasscode
} from '@/lib/viele-wholesail-bills';
import {
    STORE_QB_MAPPINGS_BY_STORE_ID,
    VIELE_GL_ACCOUNTS,
    VieleInvoiceCategory
} from '@/types/quickbooks-bills';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const DEFAULT_LOOKBACK_DAYS = 45;
const MAX_QUERY_DAYS = 366;
const MAX_SYNC_LOOKBACK_DAYS = 95;
const MAX_BATCH_SIZE = 50;
const SYNC_COOLDOWN_MS = 20_000;
const QBO_REAUTH_URL = '/api/integrations/quickbooks/auth';

const VALID_STATUSES = new Set<'all' | 'pending' | 'created'>(['all', 'pending', 'created']);
const VALID_CATEGORIES = new Set<'all' | VieleInvoiceCategory>([
    'all',
    'SODAS',
    'SUPPLIES',
    'SUPPLIES_SPLIT',
    'CHEMICALS'
]);
const ALLOWED_VIELE_GL_ACCOUNT_IDS = new Set<string>(
    Object.values(VIELE_GL_ACCOUNTS).map((acc) => acc.id)
);
const VALID_POST_ACTIONS = new Set<string>([
    'sync_now',
    'connect_wholesail_link',
    'request_wholesail_passcode',
    'verify_wholesail_passcode',
    'create_bills'
]);

let activeVieleSyncScope: string | null = null;
const lastVieleSyncCompletedAt = new Map<string, number>();

function isValidIsoCalendarDate(value: unknown): value is string {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [y, m, d] = value.split('-').map(Number);
    const utc = new Date(Date.UTC(y, m - 1, d));
    return (
        utc.getUTCFullYear() === y &&
        utc.getUTCMonth() === m - 1 &&
        utc.getUTCDate() === d
    );
}

function diffIsoDays(startIso: string, endIso: string): number {
    const [sy, sm, sd] = startIso.split('-').map(Number);
    const [ey, em, ed] = endIso.split('-').map(Number);
    return Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86_400_000);
}

function addDaysIso(isoDate: string, deltaDays: number): string {
    const [year, month, day] = isoDate.split('-').map(Number);
    const utcDate = new Date(Date.UTC(year, (month || 1) - 1, (day || 1) + deltaDays));
    const y = utcDate.getUTCFullYear();
    const m = String(utcDate.getUTCMonth() + 1).padStart(2, '0');
    const d = String(utcDate.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function getLosAngelesTodayIso(): string {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date());
}

function isCorporateTacosGavilanEmail(email: string): boolean {
    return /^[a-z0-9._%+-]+@tacosgavilan\.com$/.test(email.trim().toLowerCase());
}

function extractFaultText(error: any): string {
    const faultErr = error?.Fault?.Error?.[0] || error?.fault?.error?.[0];
    if (faultErr) {
        const detail = typeof faultErr.Detail === 'string' ? faultErr.Detail : faultErr.detail;
        const msg = typeof faultErr.Message === 'string' ? faultErr.Message : faultErr.message;
        const picked = (detail || msg || '').trim();
        if (picked) return picked;
    }
    return '';
}

function isQuickBooksAuthErrorMessage(rawMessage: string): boolean {
    const lower = rawMessage.toLowerCase();
    if (!lower) return false;
    if (lower.includes('wholesail') || lower.includes('clearnine')) return false;
    return (
        /\b(?:http|status)\s*[:=]?\s*401\b/i.test(rawMessage) ||
        lower.includes('unauthorized') ||
        lower.includes('invalid_grant') ||
        lower.includes('re-authenticate') ||
        lower.includes('authenticationfailed') ||
        lower.includes('authorizationfailure') ||
        lower.includes('access token') ||
        lower.includes('refresh token') ||
        lower.includes('oauth token') ||
        lower.includes('token expired') ||
        lower.includes('expired token') ||
        lower.includes('invalid token')
    );
}

function isQuickBooksAuthError(error: any): boolean {
    const combined = [
        error?.message,
        error?.originalMessage,
        extractFaultText(error)
    ]
        .filter((v) => typeof v === 'string' && v.length > 0)
        .join(' ');

    const lowerCombined = combined.toLowerCase();
    if (lowerCombined.includes('wholesail') || lowerCombined.includes('clearnine')) {
        return false;
    }
    if (error?.statusCode === 401 || error?.status === 401) {
        return true;
    }
    const faultCode = String(
        error?.Fault?.Error?.[0]?.code ?? error?.fault?.error?.[0]?.code ?? ''
    ).trim();
    if (faultCode === '3200') {
        return true;
    }
    return isQuickBooksAuthErrorMessage(combined);
}

function sanitizeUpstreamError(error: any, fallback: string): string {
    const faultText = extractFaultText(error);
    const raw = (faultText || (typeof error?.message === 'string' ? error.message : '')).trim();
    if (!raw) return fallback;

    const wholesailPrefixMatch = raw.match(
        /^(Wholesail rechazó el token \(HTTP \d+\)|Error al solicitar código a Wholesail \(HTTP \d+\)|Código de verificación inválido o expirado \(HTTP \d+\)):/i
    );
    if (wholesailPrefixMatch) {
        return `${wholesailPrefixMatch[1]}. Verifica los datos e intenta nuevamente.`;
    }

    const looksRawDump =
        raw.startsWith('{') ||
        raw.startsWith('[') ||
        raw.includes('{"') ||
        /<(!doctype|html|body|head)\b/i.test(raw) ||
        raw.includes('\n    at ') ||
        raw.length > 260;

    return looksRawDump ? fallback : raw;
}

export async function GET(request: NextRequest) {
    const auth = await verifyStaffAuth(request, { allowedRoles: ['admin'] });
    if (!auth.authorized) return auth.response!;

    try {
        const { searchParams } = new URL(request.url);
        const rawStartDate = (searchParams.get('startDate') || '').trim();
        const rawEndDate = (searchParams.get('endDate') || '').trim();
        const rawStoreId = (searchParams.get('storeId') || 'all').trim();
        const rawStatus = (searchParams.get('status') || 'all').trim();
        const rawCategory = (searchParams.get('category') || 'all').trim();

        if (rawStartDate && !isValidIsoCalendarDate(rawStartDate)) {
            return NextResponse.json(
                { success: false, error: 'startDate inválido: usa una fecha calendario válida en formato YYYY-MM-DD.' },
                { status: 400 }
            );
        }
        if (rawEndDate && !isValidIsoCalendarDate(rawEndDate)) {
            return NextResponse.json(
                { success: false, error: 'endDate inválido: usa una fecha calendario válida en formato YYYY-MM-DD.' },
                { status: 400 }
            );
        }

        if (!VALID_STATUSES.has(rawStatus as 'all' | 'pending' | 'created')) {
            return NextResponse.json(
                { success: false, error: 'status inválido: usa all, pending o created.' },
                { status: 400 }
            );
        }
        if (!VALID_CATEGORIES.has(rawCategory as 'all' | VieleInvoiceCategory)) {
            return NextResponse.json(
                { success: false, error: 'category inválido: usa all, SODAS, SUPPLIES, SUPPLIES_SPLIT o CHEMICALS.' },
                { status: 400 }
            );
        }
        if (
            rawStoreId !== 'all' &&
            !Object.prototype.hasOwnProperty.call(STORE_QB_MAPPINGS_BY_STORE_ID, rawStoreId)
        ) {
            return NextResponse.json(
                { success: false, error: 'storeId inválido: la sucursal especificada no existe.' },
                { status: 400 }
            );
        }

        const todayLA = getLosAngelesTodayIso();
        const defaultAnchor = rawEndDate && rawEndDate < todayLA ? rawEndDate : todayLA;
        const startDate = rawStartDate || addDaysIso(defaultAnchor, -DEFAULT_LOOKBACK_DAYS);
        const endDate = rawEndDate || undefined;

        if (endDate) {
            if (startDate > endDate) {
                return NextResponse.json(
                    { success: false, error: 'startDate no puede ser posterior a endDate.' },
                    { status: 400 }
                );
            }
            if (diffIsoDays(startDate, endDate) > MAX_QUERY_DAYS) {
                return NextResponse.json(
                    { success: false, error: `El rango de fechas no puede exceder ${MAX_QUERY_DAYS} días.` },
                    { status: 400 }
                );
            }
        } else if (diffIsoDays(startDate, todayLA) > MAX_QUERY_DAYS) {
            return NextResponse.json(
                { success: false, error: `El rango de fechas no puede exceder ${MAX_QUERY_DAYS} días.` },
                { status: 400 }
            );
        }

        const status = rawStatus as 'all' | 'pending' | 'created';
        const category = rawCategory as 'all' | VieleInvoiceCategory;

        // GET es 100% solo lectura (server-db-protection Law #2): jamás ejecuta refresh/escrituras en DB.
        const { records, storeStatuses } = await fetchVieleWholesailInvoicesWithBillStatus({
            startDate,
            endDate,
            storeId: rawStoreId,
            status,
            category,
            refresh: false
        });

        const totalInvoices = records.length;
        const pendingBills = records.filter((r) => !r.hasBill).length;
        const createdBills = records.filter((r) => r.hasBill).length;
        const totalAmount = Number(records.reduce((acc, r) => acc + r.totalAmount, 0).toFixed(2));
        const pendingAmount = Number(
            records.filter((r) => !r.hasBill).reduce((acc, r) => acc + r.totalAmount, 0).toFixed(2)
        );
        const createdAmount = Number(
            records.filter((r) => r.hasBill).reduce((acc, r) => acc + r.totalAmount, 0).toFixed(2)
        );

        const sodasCount = records.filter((r) => r.category === 'SODAS').length;
        const suppliesCount = records.filter(
            (r) => r.category === 'SUPPLIES' || r.category === 'SUPPLIES_SPLIT'
        ).length;
        const chemicalsCount = records.filter((r) => r.category === 'CHEMICALS').length;
        const wholesailDirectStores = storeStatuses.filter((s) => s.wholesailConnected).length;
        const clearNineFallbackStores = storeStatuses.filter(
            (s) => !s.wholesailConnected && s.clearNineConnected
        ).length;
        const connectedStoresCount = wholesailDirectStores;

        return NextResponse.json({
            success: true,
            records,
            summary: {
                totalInvoices,
                pendingBills,
                createdBills,
                totalAmount,
                pendingAmount,
                createdAmount,
                sodasCount,
                suppliesCount,
                chemicalsCount,
                connectedStoresCount,
                wholesailDirectStores,
                clearNineFallbackStores
            },
            stores: Object.values(STORE_QB_MAPPINGS).sort((a, b) => a.storeName.localeCompare(b.storeName)),
            storeStatuses
        });
    } catch (error: any) {
        console.error('[QuickBooksVieleBillsAPI GET] Error:', error);
        const isAuthError = isQuickBooksAuthError(error);
        return NextResponse.json(
            {
                success: false,
                isAuthError,
                reauthUrl: QBO_REAUTH_URL,
                error: isAuthError
                    ? 'La sesión de QuickBooks ha expirado. Por favor reconecta la cuenta.'
                    : sanitizeUpstreamError(error, 'Error al obtener facturas de Viele & Sons')
            },
            { status: isAuthError ? 401 : 500 }
        );
    }
}

export async function POST(request: NextRequest) {
    const auth = await verifyStaffAuth(request, { allowedRoles: ['admin'], allowCron: false });
    if (!auth.authorized) return auth.response!;

    let body: any;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json(
            { success: false, error: 'Cuerpo JSON inválido en la solicitud.' },
            { status: 400 }
        );
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return NextResponse.json(
            { success: false, error: 'El cuerpo de la solicitud debe ser un objeto JSON válido.' },
            { status: 400 }
        );
    }

    const rawAction =
        body.action === undefined || body.action === null || body.action === ''
            ? 'create_bills'
            : typeof body.action === 'string'
              ? body.action.trim()
              : '';

    if (!VALID_POST_ACTIONS.has(rawAction)) {
        return NextResponse.json(
            {
                success: false,
                error:
                    'Acción inválida. Acciones soportadas: sync_now, connect_wholesail_link, request_wholesail_passcode, verify_wholesail_passcode, create_bills.'
            },
            { status: 400 }
        );
    }

    const action = rawAction;
    const actorKey = String(auth.user?.id || auth.user?.email || 'admin').trim().toLowerCase();

    try {
        if (action === 'sync_now') {
            const todayLA = getLosAngelesTodayIso();
            const rawStartDate =
                body.startDate !== undefined && body.startDate !== null ? String(body.startDate).trim() : '';

            if (rawStartDate) {
                if (!isValidIsoCalendarDate(rawStartDate)) {
                    return NextResponse.json(
                        { success: false, error: 'startDate inválido: usa una fecha calendario válida en formato YYYY-MM-DD.' },
                        { status: 400 }
                    );
                }
                if (rawStartDate > todayLA) {
                    return NextResponse.json(
                        { success: false, error: `startDate no puede ser una fecha futura (hoy LA: ${todayLA}).` },
                        { status: 400 }
                    );
                }
                if (diffIsoDays(rawStartDate, todayLA) > MAX_SYNC_LOOKBACK_DAYS) {
                    return NextResponse.json(
                        {
                            success: false,
                            error: `La sincronización manual permite un máximo de ${MAX_SYNC_LOOKBACK_DAYS} días hacia atrás.`
                        },
                        { status: 400 }
                    );
                }
            }
            const safeStartDate = rawStartDate || addDaysIso(todayLA, -DEFAULT_LOOKBACK_DAYS);

            let targetSid: number | undefined;
            const rawStoreId =
                body.storeId !== undefined && body.storeId !== null ? String(body.storeId).trim() : '';
            if (rawStoreId && rawStoreId !== 'all') {
                const parsedSid = Number(rawStoreId);
                if (
                    !Number.isInteger(parsedSid) ||
                    !Object.prototype.hasOwnProperty.call(STORE_QB_MAPPINGS_BY_STORE_ID, String(parsedSid))
                ) {
                    return NextResponse.json(
                        { success: false, error: 'storeId inválido para sincronización de Viele & Sons.' },
                        { status: 400 }
                    );
                }
                targetSid = parsedSid;
            }

            const scopeKey = targetSid ? `store:${targetSid}` : 'all';

            if (activeVieleSyncScope !== null) {
                return NextResponse.json(
                    {
                        success: false,
                        error: 'Ya existe una sincronización de Viele & Sons en curso. Espera unos segundos e intenta nuevamente.',
                        retryAfterSec: 10
                    },
                    { status: 429, headers: { 'Retry-After': '10' } }
                );
            }

            const lastDoneMs = lastVieleSyncCompletedAt.get(scopeKey);
            if (lastDoneMs && Date.now() - lastDoneMs < SYNC_COOLDOWN_MS) {
                const retryAfterSec = Math.max(
                    1,
                    Math.ceil((SYNC_COOLDOWN_MS - (Date.now() - lastDoneMs)) / 1000)
                );
                return NextResponse.json(
                    {
                        success: false,
                        error: `Sincronización completada recientemente. Espera ${retryAfterSec}s antes de sincronizar nuevamente.`,
                        retryAfterSec
                    },
                    { status: 429, headers: { 'Retry-After': String(retryAfterSec) } }
                );
            }

            activeVieleSyncScope = scopeKey;
            try {
                const cache = await syncAllVieleStoresFromClearNine(safeStartDate, targetSid, false, {
                    maxBudgetMs: 42_000,
                    maxProbesPerStore: targetSid ? 450 : 120,
                    deepGapScan: Boolean(targetSid)
                });
                lastVieleSyncCompletedAt.set(scopeKey, Date.now());
                const storesSynced = targetSid
                    ? Object.prototype.hasOwnProperty.call(cache, String(targetSid))
                        ? 1
                        : 0
                    : Object.keys(cache).length;

                return NextResponse.json({
                    success: true,
                    synced: true,
                    storesSynced
                });
            } finally {
                activeVieleSyncScope = null;
            }
        }

        if (action === 'connect_wholesail_link') {
            const urlOrToken = String(body.urlOrToken || '').trim();
            if (!urlOrToken) {
                return NextResponse.json(
                    { success: false, error: 'Debes pegar al menos un enlace o token _wsrt de Wholesail.' },
                    { status: 400 }
                );
            }
            if (urlOrToken.length > 50_000) {
                return NextResponse.json(
                    { success: false, error: 'El texto de enlaces/tokens excede el tamaño máximo permitido.' },
                    { status: 400 }
                );
            }

            let explicitStoreId: number | undefined;
            if (body.storeId !== undefined && body.storeId !== null && String(body.storeId).trim() !== '') {
                const parsedSid = Number(String(body.storeId).trim());
                if (
                    !Number.isInteger(parsedSid) ||
                    !Object.prototype.hasOwnProperty.call(STORE_QB_MAPPINGS_BY_STORE_ID, String(parsedSid))
                ) {
                    return NextResponse.json(
                        { success: false, error: 'storeId inválido: la sucursal especificada no existe.' },
                        { status: 400 }
                    );
                }
                explicitStoreId = parsedSid;
            }

            const result = await registerWholesailLinkOrToken(urlOrToken, explicitStoreId);
            return NextResponse.json({
                success: true,
                connectedStores: result.connectedStores,
                urlsWithoutTokenCount: result.urlsWithoutTokenCount,
                rejectedTokensCount: result.rejectedTokensCount
            });
        }

        if (action === 'request_wholesail_passcode') {
            const emailAddress = String(body.emailAddress || 'ap@tacosgavilan.com').trim().toLowerCase();
            if (!isCorporateTacosGavilanEmail(emailAddress)) {
                return NextResponse.json(
                    {
                        success: false,
                        error: 'Solo se permiten correos corporativos del dominio @tacosgavilan.com.'
                    },
                    { status: 400 }
                );
            }

            const rlActor = checkRateLimit(`viele_passcode_req:${actorKey}:${emailAddress}`, 3, 10 * 60 * 1000);
            if (rlActor.limited) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `Demasiadas solicitudes de código. Intenta nuevamente en ${rlActor.retryAfterSec}s.`,
                        retryAfterSec: rlActor.retryAfterSec
                    },
                    { status: 429, headers: { 'Retry-After': String(rlActor.retryAfterSec) } }
                );
            }
            const rlEmail = checkRateLimit(`viele_passcode_req_email:${emailAddress}`, 5, 10 * 60 * 1000);
            if (rlEmail.limited) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `Límite temporal de envíos de código alcanzado para ${emailAddress}. Intenta en ${rlEmail.retryAfterSec}s.`,
                        retryAfterSec: rlEmail.retryAfterSec
                    },
                    { status: 429, headers: { 'Retry-After': String(rlEmail.retryAfterSec) } }
                );
            }

            const result = await requestWholesailPasscode(emailAddress);
            return NextResponse.json({
                success: true,
                emailAddress: result.emailAddress
            });
        }

        if (action === 'verify_wholesail_passcode') {
            const emailAddress = String(body.emailAddress || 'ap@tacosgavilan.com').trim().toLowerCase();
            if (!isCorporateTacosGavilanEmail(emailAddress)) {
                return NextResponse.json(
                    {
                        success: false,
                        error: 'Solo se permiten correos corporativos del dominio @tacosgavilan.com.'
                    },
                    { status: 400 }
                );
            }

            const code = String(body.code || '').trim();
            if (!code || code.length > 16 || !/^[A-Za-z0-9-]+$/.test(code)) {
                return NextResponse.json(
                    { success: false, error: 'Código de verificación inválido.' },
                    { status: 400 }
                );
            }

            const rlActor = checkRateLimit(`viele_passcode_verify:${actorKey}:${emailAddress}`, 5, 15 * 60 * 1000);
            if (rlActor.limited) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `Demasiados intentos de verificación. Intenta nuevamente en ${rlActor.retryAfterSec}s.`,
                        retryAfterSec: rlActor.retryAfterSec
                    },
                    { status: 429, headers: { 'Retry-After': String(rlActor.retryAfterSec) } }
                );
            }
            const rlEmail = checkRateLimit(`viele_passcode_verify_email:${emailAddress}`, 10, 15 * 60 * 1000);
            if (rlEmail.limited) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `Límite temporal de verificación alcanzado para ${emailAddress}. Intenta en ${rlEmail.retryAfterSec}s.`,
                        retryAfterSec: rlEmail.retryAfterSec
                    },
                    { status: 429, headers: { 'Retry-After': String(rlEmail.retryAfterSec) } }
                );
            }

            const result = await verifyWholesailPasscode(code, emailAddress);
            return NextResponse.json({
                success: true,
                connectedStores: result.connectedStores
            });
        }

        // action === 'create_bills': create single or batch Bills in QuickBooks Online
        const rawList: any[] = Array.isArray(body.invoices)
            ? body.invoices
            : body.docNumber
              ? [body]
              : [];

        if (rawList.length === 0) {
            return NextResponse.json(
                { success: false, error: 'No se proporcionaron facturas para crear Bills de Viele & Sons.' },
                { status: 400 }
            );
        }

        if (rawList.length > MAX_BATCH_SIZE) {
            return NextResponse.json(
                {
                    success: false,
                    error: `El máximo permitido por lote es de ${MAX_BATCH_SIZE} facturas (se recibieron ${rawList.length}).`
                },
                { status: 400 }
            );
        }

        const seenDocNumbers = new Set<string>();
        const sanitizedInvoices: CreateVieleBillInput[] = [];

        for (let idx = 0; idx < rawList.length; idx++) {
            const item = rawList[idx];
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                return NextResponse.json(
                    { success: false, error: `Factura #${idx + 1} inválida en el payload.` },
                    { status: 400 }
                );
            }

            const rawDoc = String(item.docNumber || '').trim();
            const normalizedDoc = rawDoc.replace(/-(IN|CM|DM)$/i, '').trim();
            if (!normalizedDoc || normalizedDoc.length > 21 || /['"\r\n\t]/.test(rawDoc)) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `Factura #${idx + 1}: docNumber inválido (requerido, máx 21 caracteres sin comillas).`
                    },
                    { status: 400 }
                );
            }

            const dedupKey = normalizedDoc.toUpperCase();
            if (seenDocNumbers.has(dedupKey)) {
                continue;
            }
            seenDocNumbers.add(dedupKey);

            const txnDate = String(item.txnDate || '').trim();
            if (!isValidIsoCalendarDate(txnDate)) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `Factura ${normalizedDoc}: txnDate inválido (usa fecha calendario YYYY-MM-DD).`
                    },
                    { status: 400 }
                );
            }

            const totalAmount = Number(item.totalAmount);
            const totalCents = Math.round(totalAmount * 100);
            if (!Number.isFinite(totalAmount) || totalAmount <= 0 || totalCents <= 0) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `Factura ${normalizedDoc}: totalAmount debe ser un monto numérico de al menos $0.01.`
                    },
                    { status: 400 }
                );
            }

            const storeId = String(item.storeId || '').trim();
            if (!Object.prototype.hasOwnProperty.call(STORE_QB_MAPPINGS_BY_STORE_ID, storeId)) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `Factura ${normalizedDoc}: storeId inválido (${storeId || 'vacío'}).`
                    },
                    { status: 400 }
                );
            }

            if (!Array.isArray(item.expenseSplits) || item.expenseSplits.length === 0) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `Factura ${normalizedDoc}: expenseSplits debe incluir al menos una línea contable válida.`
                    },
                    { status: 400 }
                );
            }

            let splitCentsSum = 0;
            const cleanSplits = [];
            for (const s of item.expenseSplits) {
                const accountId = String(s?.accountId || '').trim();
                const amount = Number(s?.amount);
                const splitCents = Math.round(amount * 100);
                if (!ALLOWED_VIELE_GL_ACCOUNT_IDS.has(accountId)) {
                    return NextResponse.json(
                        {
                            success: false,
                            error: `Factura ${normalizedDoc}: cuenta contable no permitida (${accountId || 'vacía'}). Solo se permiten cuentas Viele (103, 22, 79).`
                        },
                        { status: 400 }
                    );
                }
                if (!Number.isFinite(amount) || amount <= 0 || splitCents <= 0) {
                    return NextResponse.json(
                        {
                            success: false,
                            error: `Factura ${normalizedDoc}: cada línea de expenseSplits debe tener un monto finito de al menos $0.01.`
                        },
                        { status: 400 }
                    );
                }
                const roundedAmount = Number((splitCents / 100).toFixed(2));
                const canonicalAccountName =
                    Object.values(VIELE_GL_ACCOUNTS).find((a) => a.id === accountId)?.name || '';
                splitCentsSum += splitCents;
                cleanSplits.push({
                    accountId,
                    accountName: String(s?.accountName || '').trim() || canonicalAccountName,
                    amount: roundedAmount,
                    description: s?.description ? String(s.description).slice(0, 400) : undefined
                });
            }

            if (splitCentsSum !== totalCents) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `Factura ${normalizedDoc}: la suma de expenseSplits ($${(splitCentsSum / 100).toFixed(2)}) no coincide con totalAmount ($${(totalCents / 100).toFixed(2)}).`
                    },
                    { status: 400 }
                );
            }

            sanitizedInvoices.push({
                docNumber: normalizedDoc,
                txnDate,
                totalAmount: Number((totalCents / 100).toFixed(2)),
                storeId,
                poNumber: item.poNumber ? String(item.poNumber).trim().slice(0, 100) : undefined,
                expenseSplits: cleanSplits
            });
        }

        const rawResults = await createQuickBooksBillsForVieleBatch(sanitizedInvoices);

        const createdCount = rawResults.filter((r) => r.success && !r.alreadyExisted).length;
        const alreadyExistedCount = rawResults.filter((r) => r.success && r.alreadyExisted).length;
        const failedCount = rawResults.filter((r) => !r.success).length;

        const hasQboAuthFailure = rawResults.some(
            (r) => !r.success && typeof r.error === 'string' && isQuickBooksAuthErrorMessage(r.error)
        );
        if (createdCount === 0 && alreadyExistedCount === 0 && hasQboAuthFailure) {
            return NextResponse.json(
                {
                    success: false,
                    isAuthError: true,
                    reauthUrl: QBO_REAUTH_URL,
                    error: 'La sesión de QuickBooks ha expirado. Por favor reconecta la cuenta.'
                },
                { status: 401 }
            );
        }

        const results = rawResults.map((r) => ({
            ...r,
            error: r.error
                ? sanitizeUpstreamError({ message: r.error }, 'Error al crear el Bill en QuickBooks')
                : undefined
        }));

        return NextResponse.json(
            {
                success: failedCount === 0,
                ...(hasQboAuthFailure
                    ? {
                          isAuthError: true,
                          reauthUrl: QBO_REAUTH_URL,
                          error: 'La sesión de QuickBooks ha expirado. Por favor reconecta la cuenta.'
                      }
                    : {}),
                summary: {
                    totalRequested: sanitizedInvoices.length,
                    createdCount,
                    alreadyExistedCount,
                    failedCount
                },
                results
            },
            { status: hasQboAuthFailure ? 401 : 200 }
        );
    } catch (error: any) {
        console.error('[QuickBooksVieleBillsAPI POST] Error:', error);
        const isAuthError = action === 'create_bills' && isQuickBooksAuthError(error);
        return NextResponse.json(
            {
                success: false,
                isAuthError,
                reauthUrl: QBO_REAUTH_URL,
                error: isAuthError
                    ? 'La sesión de QuickBooks ha expirado. Por favor reconecta la cuenta.'
                    : sanitizeUpstreamError(error, 'Error procesando solicitud de Bills de Viele & Sons')
            },
            { status: isAuthError ? 401 : 500 }
        );
    }
}
