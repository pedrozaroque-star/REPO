/**
 * @module ApiQuickBooksBills
 * @description API route para listar invoices de Bodega con estado de Bills y para crear Bills en QuickBooks Online.
 *
 * @businessRules
 * - Acceso exclusivo para rol `admin` mediante `verifyStaffAuth` (`allowCron: false` en POST).
 * - GET: Retorna las facturas de la bodega hacia las tiendas con su estatus de Bill (creado o pendiente),
 *   validando `storeId` contra `STORE_QB_MAPPINGS_BY_STORE_ID`, fechas calendario ISO (`YYYY-MM-DD`) y rango `<= 366` días.
 * - POST: Crea uno o varios Bills en QuickBooks Online (máximo 50 por lote, deduplicados) a partir de los Invoices seleccionados.
 * - Validación: Previene duplicados verificando si ya existe un Bill para el DocNumber y Vendor 116; `customAmount` solo aplica a lotes de 1 factura.
 * - Mapeo: Asigna automáticamente Department (Location) y Class de acuerdo a la tienda del cliente.
 *
 * @dataFlow
 * - Frontend (/admin/crear-bills) -> /api/quickbooks/bills -> lib/quickbooks-bills.ts -> QuickBooks Online API v3
 *
 * @notes
 * - Soporta creación individual y por lote (batch) con respuesta `success: failCount === 0`.
 * - HARDENING (2026-12-02): `force-dynamic`, `maxDuration = 60`, validación estricta de fechas calendario (`isValidIsoCalendarDate`) y `maxDays <= 366`, validación de `storeId` y `customOptions`, tope de lote `<= 50`, redondeo a 2 decimales y detección case-insensitive de errores OAuth 401 sin fugas crudas de Intuit.
 */

import { NextRequest, NextResponse } from 'next/server';
import { verifyStaffAuth } from '@/lib/auth-server';
import {
    getWarehouseInvoicesWithBills,
    createQuickBooksBillForInvoice
} from '@/lib/quickbooks-bills';
import { STORE_QB_MAPPINGS_BY_STORE_ID } from '@/types/quickbooks-bills';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_QUERY_DAYS = 366;
const MAX_BATCH_SIZE = 50;
const QBO_REAUTH_URL = '/api/integrations/quickbooks/auth';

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

function getLosAngelesTodayIso(): string {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date());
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
    if (error?.statusCode === 401 || error?.status === 401) return true;
    const faultCode = String(
        error?.Fault?.Error?.[0]?.code ?? error?.fault?.error?.[0]?.code ?? ''
    ).trim();
    if (faultCode === '3200') return true;
    const combined = [
        error?.message,
        error?.originalMessage,
        extractFaultText(error)
    ]
        .filter((v) => typeof v === 'string' && v.length > 0)
        .join(' ');

    return isQuickBooksAuthErrorMessage(combined);
}

function sanitizeErrorMessage(error: any, fallback: string): string {
    const faultText = extractFaultText(error);
    const raw = (faultText || (typeof error?.message === 'string' ? error.message : '')).trim();
    if (!raw) return fallback;
    const looksRawDump =
        raw.startsWith('{') ||
        raw.startsWith('[') ||
        raw.includes('{"Fault"') ||
        raw.includes('{"fault"') ||
        /<(!doctype|html|body)\b/i.test(raw) ||
        raw.includes('\n    at ') ||
        raw.length > 260;
    return looksRawDump ? fallback : raw;
}

export async function GET(request: NextRequest) {
    const auth = await verifyStaffAuth(request, { allowedRoles: ['admin'] });
    if (!auth.authorized) return auth.response!;

    try {
        const { searchParams } = new URL(request.url);
        const rawStoreId = (searchParams.get('storeId') || '').trim();
        let storeId: string | undefined;
        if (rawStoreId && rawStoreId !== 'all') {
            if (!Object.prototype.hasOwnProperty.call(STORE_QB_MAPPINGS_BY_STORE_ID, rawStoreId)) {
                return NextResponse.json(
                    { success: false, error: 'storeId inválido: la sucursal especificada no existe.' },
                    { status: 400 }
                );
            }
            storeId = rawStoreId;
        }

        const rawStartDate = (searchParams.get('startDate') || '').trim();
        const rawEndDate = (searchParams.get('endDate') || '').trim();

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

        const startDate = rawStartDate || undefined;
        const endDate = rawEndDate || undefined;

        if (startDate && endDate) {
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
        } else if (startDate && !endDate) {
            const todayLA = getLosAngelesTodayIso();
            if (diffIsoDays(startDate, todayLA) > MAX_QUERY_DAYS) {
                return NextResponse.json(
                    { success: false, error: `El rango de fechas no puede exceder ${MAX_QUERY_DAYS} días.` },
                    { status: 400 }
                );
            }
        }

        const limitStr = searchParams.get('limit');
        const parsedLimit = limitStr ? parseInt(limitStr, 10) : 100;
        const limit = (!isNaN(parsedLimit) && parsedLimit > 0) ? Math.min(parsedLimit, 500) : 100;

        const records = await getWarehouseInvoicesWithBills({
            storeId,
            startDate,
            endDate,
            limit
        });

        // Compute summary metrics
        let pendingCount = 0;
        let createdCount = 0;
        let pendingAmount = 0;
        let createdAmount = 0;
        let totalAmount = 0;

        records.forEach((r) => {
            totalAmount += r.totalAmount;
            if (r.hasBill) {
                createdCount++;
                createdAmount += r.totalAmount;
            } else {
                pendingCount++;
                pendingAmount += r.totalAmount;
            }
        });

        return NextResponse.json({
            success: true,
            invoices: records,
            summary: {
                totalCount: records.length,
                pendingCount,
                createdCount,
                pendingAmount: Number(pendingAmount.toFixed(2)),
                createdAmount: Number(createdAmount.toFixed(2)),
                totalAmount: Number(totalAmount.toFixed(2))
            }
        });
    } catch (error: any) {
        console.error('Error fetching warehouse bills/invoices:', error);
        const isAuthError = isQuickBooksAuthError(error);

        return NextResponse.json(
            {
                success: false,
                isAuthError,
                reauthUrl: QBO_REAUTH_URL,
                error: isAuthError
                    ? 'La sesión de QuickBooks ha expirado. Por favor reconecta la cuenta.'
                    : sanitizeErrorMessage(error, 'Error al obtener facturas de QuickBooks')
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

    try {
        const { invoiceDocNumbers, customOptions } = body;

        if (Array.isArray(invoiceDocNumbers) && invoiceDocNumbers.length > MAX_BATCH_SIZE) {
            return NextResponse.json(
                {
                    success: false,
                    error: `El máximo permitido por lote es de ${MAX_BATCH_SIZE} facturas (se recibieron ${invoiceDocNumbers.length}).`
                },
                { status: 400 }
            );
        }

        const rawDocNumbers = Array.isArray(invoiceDocNumbers)
            ? invoiceDocNumbers
                  .map((d: any) => (typeof d === 'string' || typeof d === 'number' ? String(d).trim() : ''))
                  .filter((d: string) => d.length > 0)
            : [];

        const validDocNumbers = Array.from(new Set<string>(rawDocNumbers));

        if (validDocNumbers.length === 0) {
            return NextResponse.json(
                { success: false, error: 'Debe especificar al menos un número de factura válido (invoiceDocNumbers).' },
                { status: 400 }
            );
        }

        if (validDocNumbers.length > MAX_BATCH_SIZE) {
            return NextResponse.json(
                {
                    success: false,
                    error: `El máximo permitido por lote es de ${MAX_BATCH_SIZE} facturas (se recibieron ${validDocNumbers.length}).`
                },
                { status: 400 }
            );
        }

        for (const docNum of validDocNumbers) {
            if (docNum.length > 21 || /['"\r\n\t]/.test(docNum)) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `Número de factura inválido: "${docNum.slice(0, 30)}". Debe tener máximo 21 caracteres sin comillas.`
                    },
                    { status: 400 }
                );
            }
        }

        let sanitizedCustomOptions:
            | {
                  billDate?: string;
                  dueDate?: string;
                  customAmount?: number;
              }
            | undefined;

        if (customOptions !== undefined && customOptions !== null) {
            if (typeof customOptions !== 'object' || Array.isArray(customOptions)) {
                return NextResponse.json(
                    { success: false, error: 'customOptions debe ser un objeto válido.' },
                    { status: 400 }
                );
            }

            const cleaned: { billDate?: string; dueDate?: string; customAmount?: number } = {};

            if (customOptions.billDate !== undefined && customOptions.billDate !== null && customOptions.billDate !== '') {
                const billDate = String(customOptions.billDate).trim();
                if (!isValidIsoCalendarDate(billDate)) {
                    return NextResponse.json(
                        { success: false, error: 'customOptions.billDate inválido: usa una fecha calendario YYYY-MM-DD.' },
                        { status: 400 }
                    );
                }
                cleaned.billDate = billDate;
            }

            if (customOptions.dueDate !== undefined && customOptions.dueDate !== null && customOptions.dueDate !== '') {
                const dueDate = String(customOptions.dueDate).trim();
                if (!isValidIsoCalendarDate(dueDate)) {
                    return NextResponse.json(
                        { success: false, error: 'customOptions.dueDate inválido: usa una fecha calendario YYYY-MM-DD.' },
                        { status: 400 }
                    );
                }
                cleaned.dueDate = dueDate;
            }

            if (cleaned.billDate && cleaned.dueDate && cleaned.dueDate < cleaned.billDate) {
                return NextResponse.json(
                    { success: false, error: 'customOptions.dueDate no puede ser anterior a customOptions.billDate.' },
                    { status: 400 }
                );
            }

            if (
                customOptions.customAmount !== undefined &&
                customOptions.customAmount !== null &&
                customOptions.customAmount !== ''
            ) {
                if (validDocNumbers.length !== 1) {
                    return NextResponse.json(
                        {
                            success: false,
                            error: 'customOptions.customAmount solo está permitido al crear un único Bill (1 factura).'
                        },
                        { status: 400 }
                    );
                }
                const parsedAmount = Number(customOptions.customAmount);
                const amountCents = Math.round(parsedAmount * 100);
                if (!Number.isFinite(parsedAmount) || parsedAmount <= 0 || amountCents <= 0) {
                    return NextResponse.json(
                        {
                            success: false,
                            error: 'customOptions.customAmount debe ser un monto numérico de al menos $0.01.'
                        },
                        { status: 400 }
                    );
                }
                cleaned.customAmount = Number((amountCents / 100).toFixed(2));
            }

            if (Object.keys(cleaned).length > 0) {
                sanitizedCustomOptions = cleaned;
            }
        }

        const results: Array<{
            docNumber: string;
            success: boolean;
            bill?: any;
            error?: string;
        }> = [];
        let encounteredAuthError = false;

        for (const docNumber of validDocNumbers) {
            try {
                const res = await createQuickBooksBillForInvoice(docNumber, sanitizedCustomOptions);
                if (!res.success && res.error && isQuickBooksAuthErrorMessage(res.error)) {
                    if (results.every((r) => !r.success)) {
                        throw new Error(res.error);
                    }
                    encounteredAuthError = true;
                    results.push({
                        docNumber: String(docNumber),
                        success: false,
                        error: 'La sesión de QuickBooks ha expirado. Por favor reconecta la cuenta.'
                    });
                    break;
                }
                results.push({
                    docNumber: String(docNumber),
                    success: res.success,
                    bill: res.bill,
                    error: res.error ? sanitizeErrorMessage({ message: res.error }, 'Error al crear el Bill en QuickBooks') : undefined
                });
            } catch (err: any) {
                if (isQuickBooksAuthError(err)) {
                    if (results.every((r) => !r.success)) {
                        throw err;
                    }
                    encounteredAuthError = true;
                    results.push({
                        docNumber: String(docNumber),
                        success: false,
                        error: 'La sesión de QuickBooks ha expirado. Por favor reconecta la cuenta.'
                    });
                    break;
                }
                results.push({
                    docNumber: String(docNumber),
                    success: false,
                    error: sanitizeErrorMessage(err, 'Error inesperado al crear el Bill')
                });
            }
        }

        const successCount = results.filter((r) => r.success).length;
        const totalRequested = validDocNumbers.length;
        const failCount = totalRequested - successCount;

        return NextResponse.json(
            {
                success: failCount === 0,
                ...(encounteredAuthError
                    ? {
                          isAuthError: true,
                          reauthUrl: QBO_REAUTH_URL,
                          error: 'La sesión de QuickBooks ha expirado. Por favor reconecta la cuenta.'
                      }
                    : {}),
                summary: {
                    total: totalRequested,
                    successCount,
                    failCount
                },
                results
            },
            { status: encounteredAuthError ? 401 : 200 }
        );
    } catch (error: any) {
        console.error('Error processing Bill creation:', error);
        const isAuthError = isQuickBooksAuthError(error);

        return NextResponse.json(
            {
                success: false,
                isAuthError,
                reauthUrl: QBO_REAUTH_URL,
                error: isAuthError
                    ? 'La sesión de QuickBooks ha expirado. Por favor reconecta la cuenta.'
                    : sanitizeErrorMessage(error, 'Error al procesar la creación de Bills')
            },
            { status: isAuthError ? 401 : 500 }
        );
    }
}
