/**
 * @module QuickBooksBills
 * @description Módulo de sincronización y creación de Bills en QuickBooks Online a partir de Invoices emitidos por La Bodega Central (Tacos Gavilan - Warehouse) a cada sucursal.
 * 
 * @businessRules
 * - La Bodega Central emite facturas (Invoices) a cada una de las 15 sucursales (registradas como Customers en QuickBooks bajo el sufijo -TEG).
 * - Para la contabilidad de costos de cada tienda, se debe registrar un Bill por cada Invoice.
 * - Parámetros requeridos del Bill:
 *   - Vendor: "Tacos El Gavilan - Warehouse" (ID: 116).
 *   - DocNumber (Bill no): El número exacto del Invoice (ej: "58211").
 *   - TxnDate (Bill date): La fecha del Invoice (TxnDate).
 *   - DueDate (Due date): 30 días posteriores a la fecha del Bill (según Términos "15" / Net 30 DueDays).
 *   - SalesTermRef: "10" (Término "15" en QBO).
 *   - DepartmentRef (Location): El departamento en QBO que corresponde a la sucursal (ej: Azusa -> 12).
 *   - APAccountRef: "54" (Accounts Payable).
 *   - Line Category: "50010 COGS Purchases:Prep Foods" (Account ID: 71).
 *   - ClassRef: La clase en QBO que corresponde a la sucursal (ej: Azusa -> 2200000000000075341).
 *   - Amount: El monto total exacto del Invoice.
 * - Prevención de duplicados: NUNCA crear más de un Bill con el mismo DocNumber para el Vendor 116.
 * 
 * @dataFlow
 * - QuickBooks Online API v3 (Invoices, Bills, Customers, Departments, Classes) via node-quickbooks.
 * - Mapeo estricto de las 15 tiendas de Supabase hacia sus IDs de QBO.
 * 
 * @notes
 * - La búsqueda de Invoices y Bills en node-quickbooks usa cadenas SQL para soporte de ORDERBY y filtros.
 * - Mapeo 100% verificado contra las transacciones reales en el ambiente de producción de QBO.
 * - [2026-12-02] Hardening: validación estricta de fechas calendario YYYY-MM-DD (prevención de inyección QBO SQL),
 *   filtro `CustomerRef IN (...)` para las 15 tiendas (evita truncamiento por `Kitchen-TEG`), margen ±15 días en
 *   búsqueda de Bills, matemática UTC mediodía DST-safe en `addDaysToDateString`, lock single-flight anti-duplicados
 *   en creación de Bills, timeout explícito en llamadas QBO y extracción segura de errores PascalCase/lowercase.
 */

import { getQuickBooksClient } from './quickbooks';

import {
    type StoreQBMappings,
    WAREHOUSE_VENDOR_ID,
    WAREHOUSE_VENDOR_NAME,
    COGS_ACCOUNT_ID,
    COGS_ACCOUNT_NAME,
    SALES_TERM_ID,
    AP_ACCOUNT_ID,
    STORE_QB_MAPPINGS,
    STORE_QB_MAPPINGS_BY_STORE_ID,
    findMappingByCustomer,
    type WarehouseInvoiceRecord
} from '@/types/quickbooks-bills';

export {
    type StoreQBMappings,
    WAREHOUSE_VENDOR_ID,
    WAREHOUSE_VENDOR_NAME,
    COGS_ACCOUNT_ID,
    COGS_ACCOUNT_NAME,
    SALES_TERM_ID,
    AP_ACCOUNT_ID,
    STORE_QB_MAPPINGS,
    STORE_QB_MAPPINGS_BY_STORE_ID,
    findMappingByCustomer,
    type WarehouseInvoiceRecord
};

const QBO_CALL_TIMEOUT_MS = 25_000;
const inFlightWarehouseBills = new Set<string>();

function isValidIsoCalendarDate(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
    const [y, m, d] = trimmed.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

function getTodayIsoLosAngeles(): string {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(new Date());
    const map: Record<string, string> = {};
    for (const p of parts) map[p.type] = p.value;
    return `${map.year || '2026'}-${map.month || '01'}-${map.day || '01'}`;
}

function formatUtcDateIso(d: Date): string {
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
}

function extractQboErrorMessage(err: any): string {
    const faultErr = err?.Fault?.Error?.[0] || err?.fault?.error?.[0];
    if (faultErr) {
        const detail = faultErr.Detail || faultErr.detail;
        const message = faultErr.Message || faultErr.message;
        const code = faultErr.code || faultErr.Code;
        const text = detail || message;
        if (text) return code ? `${String(text).trim()} (QBO ${code})` : String(text).trim();
    }
    if (typeof err?.message === 'string' && err.message.trim()) {
        return err.message.trim();
    }
    if (typeof err === 'string' && err.trim()) {
        return err.trim();
    }
    return 'Error inesperado al comunicarse con QuickBooks Online';
}

async function withQboTimeout<T>(promise: Promise<T>, label: string, timeoutMs = QBO_CALL_TIMEOUT_MS): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`QuickBooks API timeout (${label})`)), timeoutMs);
            })
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * Calculates due date adding specified number of days to a YYYY-MM-DD date string using DST-safe UTC-noon math.
 */
export function addDaysToDateString(dateStr?: string | null, days: number = 30): string {
    const safeDays = Number.isFinite(days) ? Math.trunc(days) : 30;
    const addDaysFromIso = (isoDate: string): string => {
        const [year, month, day] = isoDate.split('-').map(Number);
        const dt = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
        dt.setUTCDate(dt.getUTCDate() + safeDays);
        return formatUtcDateIso(dt);
    };

    if (!dateStr || typeof dateStr !== 'string') {
        return addDaysFromIso(getTodayIsoLosAngeles());
    }

    const cleanDate = dateStr.split('T')[0].trim();
    if (isValidIsoCalendarDate(cleanDate)) {
        return addDaysFromIso(cleanDate);
    }

    const parsed = new Date(dateStr);
    if (isNaN(parsed.getTime())) {
        return addDaysFromIso(getTodayIsoLosAngeles());
    }
    const dt = new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate(), 12, 0, 0));
    dt.setUTCDate(dt.getUTCDate() + safeDays);
    return formatUtcDateIso(dt);
}

/**
 * Fetches recent invoices from QuickBooks and matches them with bills created for Vendor 116 (Warehouse).
 */
export async function getWarehouseInvoicesWithBills(options?: {
    storeId?: string;
    startDate?: string;
    endDate?: string;
    limit?: number;
}): Promise<WarehouseInvoiceRecord[]> {
    const cleanStartDate = options?.startDate ? String(options.startDate).trim() : undefined;
    const cleanEndDate = options?.endDate ? String(options.endDate).trim() : undefined;
    if (cleanStartDate !== undefined && !isValidIsoCalendarDate(cleanStartDate)) {
        throw new Error(`Invalid startDate: "${options?.startDate}". Expected YYYY-MM-DD.`);
    }
    if (cleanEndDate !== undefined && !isValidIsoCalendarDate(cleanEndDate)) {
        throw new Error(`Invalid endDate: "${options?.endDate}". Expected YYYY-MM-DD.`);
    }
    if (cleanStartDate && cleanEndDate && cleanStartDate > cleanEndDate) {
        throw new Error(`Invalid date range: startDate (${cleanStartDate}) cannot be after endDate (${cleanEndDate}).`);
    }

    const rawLimit = Number(options?.limit ?? 150);
    const limit = Number.isFinite(rawLimit) ? Math.min(1000, Math.max(1, Math.floor(rawLimit))) : 150;

    // Filter to only invoices that belong to our store customers (or specific store if specified)
    let targetStoreMapping: StoreQBMappings | null = null;
    if (options?.storeId && options.storeId !== 'all') {
        const cleanStoreId = String(options.storeId).trim();
        targetStoreMapping = Object.prototype.hasOwnProperty.call(STORE_QB_MAPPINGS_BY_STORE_ID, cleanStoreId)
            ? STORE_QB_MAPPINGS_BY_STORE_ID[cleanStoreId]
            : null;
        if (!targetStoreMapping) {
            return [];
        }
    }

    const qbo = await getQuickBooksClient();

    // 1. Fetch Invoices from QBO filtered strictly to our 15 store CustomerRef IDs (prevents Kitchen-TEG from consuming MAXRESULTS)
    const whereConditions: string[] = [];
    if (targetStoreMapping) {
        whereConditions.push(`CustomerRef = '${targetStoreMapping.qbCustomerId}'`);
    } else {
        const allStoreCustomerIds = Object.keys(STORE_QB_MAPPINGS)
            .map((id) => `'${id}'`)
            .join(',');
        whereConditions.push(`CustomerRef IN (${allStoreCustomerIds})`);
    }
    if (cleanStartDate) {
        whereConditions.push(`TxnDate >= '${cleanStartDate}'`);
    }
    if (cleanEndDate) {
        whereConditions.push(`TxnDate <= '${cleanEndDate}'`);
    }

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')} ` : '';
    const invoiceQuery = `${whereClause}ORDERBY TxnDate DESC, MetaData.CreateTime DESC MAXRESULTS ${limit}`;

    const invoicesData: any = await withQboTimeout(
        new Promise((resolve, reject) => {
            qbo.findInvoices(invoiceQuery, (err: any, data: any) => {
                if (err) reject(err);
                else resolve(data);
            });
        }),
        'findInvoices'
    );

    const qbInvoices = invoicesData?.QueryResponse?.Invoice || [];

    const filteredInvoices = qbInvoices.filter((inv: any) => {
        const custId = inv.CustomerRef?.value;
        const custName = inv.CustomerRef?.name;
        const mapping = findMappingByCustomer(custId, custName);
        if (!mapping) return false;
        if (targetStoreMapping && mapping.storeId !== targetStoreMapping.storeId) {
            return false;
        }
        if (cleanStartDate && inv.TxnDate < cleanStartDate) return false;
        if (cleanEndDate && inv.TxnDate > cleanEndDate) return false;
        return true;
    });

    // 2. Fetch existing Bills for Warehouse Vendor (116) with ±15d date buffer and STARTPOSITION pagination (up to 3 pages = 3,000 bills)
    const billFilters = [`VendorRef = '${WAREHOUSE_VENDOR_ID}'`];
    if (cleanStartDate) billFilters.push(`TxnDate >= '${addDaysToDateString(cleanStartDate, -15)}'`);
    if (cleanEndDate) billFilters.push(`TxnDate <= '${addDaysToDateString(cleanEndDate, 15)}'`);

    const qbBills: any[] = [];
    const BILL_PAGE_SIZE = 1000;
    const MAX_BILL_PAGES = 3;
    for (let page = 0; page < MAX_BILL_PAGES; page++) {
        const startPosition = page * BILL_PAGE_SIZE + 1;
        const billQuery = `WHERE ${billFilters.join(' AND ')} ORDERBY TxnDate DESC STARTPOSITION ${startPosition} MAXRESULTS ${BILL_PAGE_SIZE}`;
        const billsData: any = await withQboTimeout(
            new Promise((resolve, reject) => {
                qbo.findBills(billQuery, (err: any, data: any) => {
                    if (err) reject(err);
                    else resolve(data);
                });
            }),
            `findBills(page ${page + 1})`
        );
        const pageBills = billsData?.QueryResponse?.Bill || [];
        qbBills.push(...pageBills);
        if (pageBills.length < BILL_PAGE_SIZE) break;
    }
    
    // Index bills by DocNumber
    const billsByDocNumber: Record<string, any> = {};
    for (const b of qbBills) {
        if (b.DocNumber) {
            billsByDocNumber[b.DocNumber.trim()] = b;
        }
    }

    // 3. Assemble unified records
    const results: WarehouseInvoiceRecord[] = filteredInvoices.map((inv: any) => {
        const custId = inv.CustomerRef?.value;
        const custName = inv.CustomerRef?.name || '';
        const mapping = findMappingByCustomer(custId, custName);

        const docNumber = inv.DocNumber ? inv.DocNumber.trim() : '';
        const matchingBill = docNumber ? billsByDocNumber[docNumber] : null;

        return {
            invoiceId: inv.Id,
            docNumber,
            txnDate: inv.TxnDate,
            dueDate: inv.DueDate,
            shipDate: inv.ShipDate,
            totalAmount: Number(inv.TotalAmt) || 0,
            balance: Number(inv.Balance) || 0,
            customerId: custId,
            customerName: custName,
            storeId: mapping?.storeId,
            storeName: mapping?.storeName || custName,
            departmentId: mapping?.qbDepartmentId,
            departmentName: mapping?.qbDepartmentName,
            classId: mapping?.qbClassId,
            className: mapping?.qbClassName,
            hasBill: !!matchingBill,
            bill: matchingBill ? {
                billId: matchingBill.Id,
                docNumber: matchingBill.DocNumber,
                txnDate: matchingBill.TxnDate,
                dueDate: matchingBill.DueDate,
                totalAmount: Number(matchingBill.TotalAmt) || 0,
                createdAt: matchingBill.MetaData?.CreateTime,
                vendorName: matchingBill.VendorRef?.name || WAREHOUSE_VENDOR_NAME,
                departmentName: matchingBill.DepartmentRef?.name
            } : undefined
        };
    });

    return results;
}

/**
 * Creates a QuickBooks Bill for a specific Invoice DocNumber.
 */
export async function createQuickBooksBillForInvoice(
    invoiceDocNumber: string,
    options?: {
        billDate?: string;
        dueDate?: string;
        customAmount?: number;
    }
): Promise<{ success: boolean; bill?: any; error?: string }> {
    const cleanDoc = String(invoiceDocNumber || '').trim();
    if (!cleanDoc) {
        return { success: false, error: 'Número de Invoice (DocNumber) vacío o inválido.' };
    }
    if (options?.billDate !== undefined && !isValidIsoCalendarDate(options.billDate)) {
        return {
            success: false,
            error: `Fecha de Bill inválida: "${options.billDate}". Formato esperado YYYY-MM-DD.`
        };
    }
    if (options?.dueDate !== undefined && !isValidIsoCalendarDate(options.dueDate)) {
        return {
            success: false,
            error: `Fecha de vencimiento inválida: "${options.dueDate}". Formato esperado YYYY-MM-DD.`
        };
    }
    if (
        options?.customAmount !== undefined &&
        (!Number.isFinite(Number(options.customAmount)) || Number(options.customAmount) <= 0)
    ) {
        return {
            success: false,
            error: `Monto inválido: "${options.customAmount}". Debe ser un número finito mayor a 0.`
        };
    }

    if (inFlightWarehouseBills.has(cleanDoc)) {
        return {
            success: false,
            error: `El Bill #${cleanDoc} ya se está creando en este momento. Espera unos segundos.`
        };
    }

    inFlightWarehouseBills.add(cleanDoc);
    try {
        const qbo = await getQuickBooksClient();
        const safeDoc = cleanDoc.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

        // 1. Check if bill already exists for this DocNumber and Vendor 116
        const existingBills: any = await withQboTimeout(
            new Promise((resolve, reject) => {
                qbo.findBills(
                    `WHERE VendorRef = '${WAREHOUSE_VENDOR_ID}' AND DocNumber = '${safeDoc}'`,
                    (err: any, data: any) => {
                        if (err) reject(err);
                        else resolve(data?.QueryResponse?.Bill || []);
                    }
                );
            }),
            `findBills(${cleanDoc})`
        );

        if (existingBills.length > 0) {
            return {
                success: false,
                error: `El Bill #${cleanDoc} ya existe en QuickBooks (ID: ${existingBills[0].Id})`,
                bill: existingBills[0]
            };
        }

        // 2. Fetch the invoice to get exact details (Amount, Store Customer, TxnDate)
        const invoicesData: any = await withQboTimeout(
            new Promise((resolve, reject) => {
                qbo.findInvoices({ DocNumber: cleanDoc }, (err: any, data: any) => {
                    if (err) reject(err);
                    else resolve(data);
                });
            }),
            `findInvoices(${cleanDoc})`
        );

        const invoice = invoicesData?.QueryResponse?.Invoice?.[0];
        if (!invoice) {
            return {
                success: false,
                error: `No se encontró el Invoice #${cleanDoc} en QuickBooks`
            };
        }

        // 3. Resolve Store Mapping
        const mapping = findMappingByCustomer(invoice.CustomerRef?.value, invoice.CustomerRef?.name);
        if (!mapping) {
            return {
                success: false,
                error: `No se pudo determinar la tienda para el cliente "${invoice.CustomerRef?.name}" (ID: ${invoice.CustomerRef?.value})`
            };
        }

        // 4. Prepare and strictly validate dates and amount
        const billDate = (options?.billDate || invoice.TxnDate || '').trim();
        if (!isValidIsoCalendarDate(billDate)) {
            return {
                success: false,
                error: `Fecha de Bill inválida para Invoice #${cleanDoc}: "${billDate}".`
            };
        }
        const dueDate = (options?.dueDate || addDaysToDateString(billDate, 30)).trim();
        if (!isValidIsoCalendarDate(dueDate)) {
            return {
                success: false,
                error: `Fecha de vencimiento inválida para Invoice #${cleanDoc}: "${dueDate}".`
            };
        }

        const rawAmount = options?.customAmount !== undefined ? Number(options.customAmount) : Number(invoice.TotalAmt);
        const amount = Number(rawAmount.toFixed(2));
        if (!Number.isFinite(rawAmount) || !Number.isFinite(amount) || amount <= 0) {
            return {
                success: false,
                error: `Monto inválido para el Bill #${cleanDoc}: ${rawAmount}`
            };
        }

        // 5. Construct the exact Bill payload
        const billPayload: any = {
            DocNumber: cleanDoc,
            TxnDate: billDate,
            DueDate: dueDate,
            SalesTermRef: {
                value: SALES_TERM_ID
            },
            DepartmentRef: {
                value: mapping.qbDepartmentId,
                name: mapping.qbDepartmentName
            },
            CurrencyRef: {
                value: 'USD',
                name: 'United States Dollar'
            },
            VendorRef: {
                value: WAREHOUSE_VENDOR_ID,
                name: WAREHOUSE_VENDOR_NAME
            },
            APAccountRef: {
                value: AP_ACCOUNT_ID,
                name: 'Accounts Payable'
            },
            TotalAmt: amount,
            Line: [
                {
                    Amount: amount,
                    DetailType: 'AccountBasedExpenseLineDetail',
                    AccountBasedExpenseLineDetail: {
                        ClassRef: {
                            value: mapping.qbClassId,
                            name: mapping.qbClassName
                        },
                        AccountRef: {
                            value: COGS_ACCOUNT_ID,
                            name: COGS_ACCOUNT_NAME
                        },
                        BillableStatus: 'NotBillable',
                        TaxCodeRef: {
                            value: 'NON'
                        }
                    }
                }
            ]
        };

        // 6. Post to QuickBooks API
        try {
            const createdBill: any = await withQboTimeout(
                new Promise((resolve, reject) => {
                    qbo.createBill(billPayload, (err: any, data: any) => {
                        if (err) reject(err);
                        else resolve(data);
                    });
                }),
                `createBill(${cleanDoc})`
            );

            return {
                success: true,
                bill: createdBill
            };
        } catch (err: any) {
            console.error('Error creating bill in QuickBooks:', err);
            const faultMsg = extractQboErrorMessage(err);
            return {
                success: false,
                error: `Error de QuickBooks: ${faultMsg}`
            };
        }
    } finally {
        inFlightWarehouseBills.delete(cleanDoc);
    }
}
