/**
 * @module VieleWholesailBillsLib
 * @description Librería backend para sincronizar las 3 facturas semanales de Viele & Sons por sucursal
 *              desde el portal Wholesail (app.paywholesail.com) hacia QuickBooks Online (QBO) como Bills
 *              por pagar (Vendor ID '1': "Viele & Sons").
 *
 * @businessRules
 * 1. Cada sucursal de Tacos Gavilan recibe 3 facturas por semana de Viele & Sons:
 *    - Factura 1 (Wxxxxxx): Sodas (BIB 5 Gal) -> Cuenta QBO '50001 COGS Purchases:Beverages' (ID: '103').
 *    - Factura 2 (Wxxxxxx): Insumos / Papel / Desechables -> Cuenta QBO '53050 Restaurant Supplies' (ID: '22').
 *      * Regla Especial de Cloro ('3BLEA'): Si la factura general incluye el artículo '3BLEA' (Bleach 3/1 Gal),
 *        el Bill se divide automáticamente en 2 líneas:
 *        a) Monto de '3BLEA' (ej. $12.01) -> '51170 Janitorial Supplies' (ID: '79').
 *        b) Resto de la factura (Total - 3BLEA) -> '53050 Restaurant Supplies' (ID: '22').
 *    - Factura 3 (50xxxxx / 499xxxx / PO CHEMICAL): Químicos (Imperial Chemical) -> Cuenta QBO '51170 Janitorial Supplies' (ID: '79').
 * 2. Términos y Fechas en QBO:
 *    - VendorRef: { value: '1', name: 'Viele & Sons' }
 *    - APAccountRef: { value: '54', name: 'Accounts Payable' }
 *    - SalesTermRef: { value: '4' } (Net 60)
 *    - TxnDate: Fecha de la factura (YYYY-MM-DD)
 *    - DueDate: TxnDate + 60 días calendario (Net 60)
 *    - DocNumber: Número de factura sin el sufijo '-IN' o '-CM' (ej. 'W150396-IN' -> 'W150396', '5031164-IN' -> '5031164')
 * 3. Prevención de Duplicados:
 *    - Antes de insertar cualquier Bill en QBO, se verifica que no exista un Bill con VendorRef='1' y el mismo DocNumber.
 *
 * @dataFlow
 * - Lee y persiste tokens de Wholesail en la tabla `integrations` de Supabase (`service_name = 'wholesail_viele'`).
 * - Consulta `POST https://app.paywholesail.com/api/v1/company/invoicePage` para obtener las facturas y sus líneas (`detail.lines`).
 * - Cruza contra los Bills existentes en QBO (`VendorRef = '1'`) usando `getQuickBooksClient()`.
 * - Crea Bills individuales o en lote en QBO asignando `DepartmentRef` (Location) y `ClassRef` (Class) de la sucursal.
 *
 * @notes
 * - [2026-10-22] Validado contra 65 facturas históricas de LA Broadway en QBO con 100% de exactitud en cuentas GL y centavos.
 * - [2026-11-23] Remediación de seguridad: eliminado el JWT RS256 hardcodeado en código fuente; las credenciales de Wholesail
 *   se leen desde `public.integrations` en Supabase (con siembra opcional solo cuando `WHOLESAIL_API_TOKEN` o `WHOLESAIL_BROADWAY_TOKEN` está presente en entorno).
 * - [2026-12-02] Auditoría de 8 facturas 50xxxxx omitidas en Nov 2026:
 *   1) Separación honesta en `storeStatuses` entre conexión directa a Wholesail API (`wholesailConnected`) vs respaldo ClearNine (`CLEARNINE_FALLBACK`).
 *   2) Soporte multi-enlace en `registerWholesailLinkOrToken` para pegar 1 o hasta 15 links `_wsrt` a la vez.
 *   3) Rediseño del escáner de respaldo ClearNine para `50xxxxx`: elimina el bloqueo `hasNearDate` (permite 2+ facturas `50xxxxx` por semana),
 *      amplía ventana core a `[anchor - 150, anchor + 260]`, añade barrido incremental inter-semanal con watermarks persistidos (`viele_50x_scan_watermarks`),
 *      consulta `invoice_doc` primero antes de `invoiceDetail_dt` (50% menos peticiones), protege retención móvil de 65 días, aplica `AbortSignal.timeout(15s)`
 *      y limita concurrencia a <= 3 tiendas simultáneas.
 * - [2026-12-02] Hardening integral P0/P1:
 *   1) Anti-envenenamiento de watermarks ClearNine: `loginClearNineStore` exige HTTP 302 sin redirección a `/login`,
 *      `fetchClearNineRecord` usa `redirect: 'manual'`, valida `content-type: application/json` y falla cerrado (`ok: false`) en errores de Fase 1 o Fase 2.
 *   2) Cero silenciamiento de errores Supabase: propagación explícita en SELECT/UPDATE/INSERT, sin env-seed INSERT en GET,
 *      sin `.maybeSingle()` vulnerable a duplicados, y `registerWholesailLinkOrToken` lee solo `wholesail_viele`.
 *   3) Escáner 50xxxxx: orden descendente persistente de `weeklyAnchors`, `maxClosed50xNum` exclusivo para `txnDate <= threeDaysAgoIso`,
 *      proyección centro-afuera escalada por calendario (`+900..+2600`), pruneFloor `18_000`, `minDate` móvil 65 días, concurrencia acotada (`2x3`),
 *      preservación de caché en fallos de login/timeout y exclusión estricta de `PROFORMA`/no-`INVOICE`.
 *   4) Clasificador e idempotencia: neteo de devoluciones `3BLEA`, `bleachAmount >= totalAmount -> 79`, soporte de CMs negativos,
 *      recálculo fresco de flags de catálogo en caché, chequeo de duplicados `docNumber` + `docNumber-IN`, igualdad estricta al centavo,
 *      allowlist de cuentas GL (`103/22/79`), lock single-flight anti doble-clic y etiqueta `source: 'QBO'` en respaldos QBO.
 */

import { getQuickBooksClient } from '@/lib/quickbooks';
import { supabaseAdmin } from '@/lib/supabase';
import { isVieleSoda, isVieleChemical } from '@/lib/viele-catalog-data';
import { VIELE_PUBLIC_STORES } from '@/lib/viele-stores-public';
import {
    AP_ACCOUNT_ID,
    STORE_QB_MAPPINGS,
    STORE_QB_MAPPINGS_BY_STORE_ID,
    StoreQBMappings,
    VIELE_DUE_DAYS,
    VIELE_GL_ACCOUNTS,
    VIELE_SALES_TERM_ID,
    VIELE_VENDOR_ID,
    VIELE_VENDOR_NAME,
    VieleExpenseLineSplit,
    VieleInvoiceCategory,
    VieleProductLineItem,
    VieleWholesailInvoiceRecord,
    WHOLESAIL_BUYER_ID_TO_STORE_ID,
    WHOLESAIL_STORE_BUYER_IDS,
    WHOLESAIL_VIELE_SELLER_ID,
    WholesailStoreConnectionStatus
} from '@/types/quickbooks-bills';

const WHOLESAIL_API_BASE = 'https://app.paywholesail.com/api/v1';
const WHOLESAIL_SERVICE_NAME = 'wholesail_viele';
const VIELE_CACHE_SERVICE_NAME = 'viele_store_invoices_cache';
const VIELE_SCAN_WATERMARKS_SERVICE = 'viele_50x_scan_watermarks';
const CLEARNINE_BASE = 'https://shop.vieleandsons.com';
const EXTERNAL_FETCH_TIMEOUT_MS = 15_000;
const QBO_CALL_TIMEOUT_MS = 25_000;
const CACHE_RETENTION_DAYS = 65;
const WATERMARK_PRUNE_SPAN = 18_000;
const ANCHOR_LOOKBACK_NUMS = 150;
const ANCHOR_LOOKAHEAD_NUMS = 260;

const inFlightVieleBills = new Set<string>();
const ALLOWED_VIELE_ACCOUNT_IDS = new Set<string>(
    Object.values(VIELE_GL_ACCOUNTS).map((a) => a.id)
);
const VIELE_ACCOUNT_NAME_BY_ID: Record<string, string> = Object.values(VIELE_GL_ACCOUNTS).reduce(
    (acc, a) => {
        acc[a.id] = a.name;
        return acc;
    },
    {} as Record<string, string>
);

function isValidIsoCalendarDate(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
    const [y, m, d] = trimmed.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

function diffDaysIso(olderIso: string, newerIso: string): number {
    if (!isValidIsoCalendarDate(olderIso) || !isValidIsoCalendarDate(newerIso)) return 0;
    const [y1, m1, d1] = olderIso.split('-').map(Number);
    const [y2, m2, d2] = newerIso.split('-').map(Number);
    const ms = Date.UTC(y2, m2 - 1, d2, 12, 0, 0) - Date.UTC(y1, m1 - 1, d1, 12, 0, 0);
    return Math.max(0, Math.round(ms / 86_400_000));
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

function refreshLineItemCatalogFlags(lineItems: VieleProductLineItem[]): VieleProductLineItem[] {
    return (lineItems || []).map((li) => {
        const productUpper = String(li.productId || '').trim().toUpperCase();
        return {
            ...li,
            isSoda: isVieleSoda(productUpper),
            isChemical: isVieleChemical(productUpper),
            isBleach: productUpper === '3BLEA'
        };
    });
}

type ScannedNumericRange = [number, number];
interface StoreScanWatermark {
    scannedRanges: ScannedNumericRange[];
    updatedAt: string;
}

function mergeNumericRanges(ranges: ScannedNumericRange[]): ScannedNumericRange[] {
    const valid = ranges
        .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && a <= b)
        .sort((x, y) => x[0] - y[0]);
    if (valid.length === 0) return [];
    const merged: ScannedNumericRange[] = [[valid[0][0], valid[0][1]]];
    for (let i = 1; i < valid.length; i++) {
        const [start, end] = valid[i];
        const last = merged[merged.length - 1];
        if (start <= last[1] + 1) {
            last[1] = Math.max(last[1], end);
        } else {
            merged.push([start, end]);
        }
    }
    return merged;
}

function numbersToRanges(nums: number[]): ScannedNumericRange[] {
    if (nums.length === 0) return [];
    const sorted = Array.from(new Set(nums.filter((n) => Number.isFinite(n)))).sort((a, b) => a - b);
    if (sorted.length === 0) return [];
    const out: ScannedNumericRange[] = [];
    let start = sorted[0];
    let prev = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
        if (sorted[i] === prev + 1) {
            prev = sorted[i];
        } else {
            out.push([start, prev]);
            start = sorted[i];
            prev = sorted[i];
        }
    }
    out.push([start, prev]);
    return out;
}

function getUnscannedNumbersInInterval(
    min: number,
    max: number,
    scannedRanges: ScannedNumericRange[]
): number[] {
    if (min > max) return [];
    const merged = mergeNumericRanges(scannedRanges);
    const result: number[] = [];
    let cursor = min;
    for (const [rStart, rEnd] of merged) {
        if (rEnd < cursor) continue;
        if (rStart > max) break;
        if (rStart > cursor) {
            for (let n = cursor; n < rStart; n++) result.push(n);
        }
        cursor = Math.max(cursor, rEnd + 1);
        if (cursor > max) break;
    }
    for (let n = cursor; n <= max; n++) {
        result.push(n);
    }
    return result;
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

/**
 * Mapa completo de facturas 50xxxxx (PO: CHEMICAL / órdenes manuales Imperial Chemical)
 * emitidas en Septiembre y Octubre 2026 para las 15 sucursales de Tacos Gavilan.
 */
export const KNOWN_SEP_OCT_50X_BY_STORE: Record<number, string[]> = {
    1: ['5025141', '5026777', '5028109', '5029590', '5031167', '5032663', '5034151', '5035640'],
    3: ['5031161', '5032662', '5034154', '5035642'],
    4: ['5025174', '5025175', '5026816', '5026817', '5028119', '5028120', '5029633', '5029634', '5031156', '5032658', '5034180'],
    5: ['5026768', '5028112', '5029584', '5031164', '5031595', '5032664', '5034113', '5035637'],
    6: ['5025171', '5026813', '5028107', '5029626', '5031160', '5032667', '5034155', '5035708'],
    7: ['5025178', '5026818', '5028108', '5029628', '5031157', '5032656', '5034179', '5035726'],
    8: ['5025177', '5026824', '5028461', '5029627', '5031162', '5032657', '5034153', '5035641'],
    9: ['5025176', '5026814', '5026815', '5028116', '5029630', '5029631', '5031154', '5032661', '5034159', '5035723'],
    10: ['5031155', '5032666', '5034156', '5035643'],
    11: ['5025170', '5026812', '5028117', '5029629', '5031159', '5032660', '5034157', '5035721'],
    12: ['5025139', '5025140', '5026775', '5026776', '5028103', '5028104', '5029591', '5029592', '5031165', '5032669', '5032670', '5034144', '5035636'],
    13: ['5025172', '5026810', '5028105', '5029521', '5031166', '5032659', '5034178', '5035553'],
    14: ['5025142', '5026769', '5028455', '5029632', '5031058', '5032671', '5034158', '5035724'],
    15: ['5025290', '5026893', '5028337', '5029751', '5031318', '5032831', '5033957', '5034360', '5035788'],
    16: ['5025173', '5026767', '5028458', '5029568', '5031163', '5032665', '5034149', '5035638']
};

/**
 * Metadatos públicos no sensibles de la cuenta Wholesail de LA Broadway (#5 - EL GAVILAN #2 BRDWY, CustomerID: ELG4 / 00ELG4).
 * El token real vive exclusivamente en `public.integrations` (`service_name = 'wholesail_viele'`) o en variables de entorno.
 */
const BROADWAY_WHOLESAIL_BUYER_ID = '961d726f-b56e-53e9-93fd-b257478175db';
const DEFAULT_WHOLESAIL_EXPIRES_AT = '2028-10-21T12:31:12.000Z';

export interface StoredWholesailConnection {
    storeId: number;
    buyerId: string;
    token: string;
    tokenType: string;
    expiresAt: string;
}

/**
 * Normaliza el número de documento de Wholesail eliminando el sufijo '-IN' o '-CM'
 * (Ej: 'W150396-IN' -> 'W150396', '5031164-IN' -> '5031164').
 */
export function normalizeVieleDocNumber(rawDocId: string | null | undefined): string {
    if (!rawDocId) return '';
    return String(rawDocId)
        .trim()
        .replace(/-(IN|CM|DM)$/i, '')
        .trim();
}

/**
 * Suma días calendario en UTC a una fecha YYYY-MM-DD sin desajustes por horario de verano (DST).
 */
export function addDaysToDateString(dateStr: string, days: number): string {
    const clean = String(dateStr || '').trim().split('T')[0];
    const parts = clean.split('-').map(Number);
    if (parts.length !== 3 || parts.some(isNaN)) {
        throw new Error(`Invalid date format: ${dateStr}. Expected YYYY-MM-DD`);
    }
    const [year, month, day] = parts;
    const d = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
    d.setUTCDate(d.getUTCDate() + days);
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
}

/**
 * Decodifica el payload de un JWT de Wholesail para extraer su fecha de expiración (`exp`) y tipo (`p`).
 */
export function decodeWholesailJwtMeta(token: string): { expiresAt: string; tokenType: string } {
    try {
        const parts = token.split('.');
        if (parts.length >= 2) {
            const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
            const payload = JSON.parse(payloadJson);
            const expMs = payload.exp ? Number(payload.exp) * 1000 : Date.now() + 365 * 86400 * 1000;
            const tokenType = payload.p === 'U' ? 'UNRESTRICTED' : 'RESTRICTED';
            return {
                expiresAt: new Date(expMs).toISOString(),
                tokenType
            };
        }
    } catch {
        // Fallback default 1 year
    }
    return {
        expiresAt: new Date(Date.now() + 365 * 86400 * 1000).toISOString(),
        tokenType: 'RESTRICTED'
    };
}

/**
 * Extrae UNO O MÚLTIPLES tokens `_wsrt` (o JWTs crudos) de texto que contenga uno o varios enlaces de Wholesail
 * separados por saltos de línea, espacios o comas.
 */
export function extractWholesailTokensFromInput(
    input: string
): { entries: Array<{ token: string; urlBuyerId?: string }>; urlsWithoutTokenCount: number } {
    const raw = String(input || '').trim();
    if (!raw) {
        throw new Error('El enlace o token de Wholesail está vacío.');
    }

    const segments = raw
        .split(/[\r\n,;\s]+/)
        .map((s) => s.trim().replace(/^[<("'[]+|[>)"'\].]+$/g, ''))
        .filter(Boolean);

    const seenTokens = new Set<string>();
    const entries: Array<{ token: string; urlBuyerId?: string }> = [];
    let urlsWithoutTokenCount = 0;

    for (const seg of segments) {
        let urlBuyerId: string | undefined;
        const companyMatch = seg.match(/\/companies\/([0-9a-fA-F-]{36})/i);
        if (companyMatch?.[1]) {
            urlBuyerId = companyMatch[1].toLowerCase();
        }

        if (seg.includes('_wsrt=')) {
            let extracted: string | null = null;
            try {
                const url = new URL(seg);
                extracted = url.searchParams.get('_wsrt');
            } catch {
                const match = seg.match(/[?&]_wsrt=([^&#\s]+)/i);
                if (match?.[1]) extracted = decodeURIComponent(match[1].trim());
            }
            if (extracted && extracted.trim()) {
                const cleanTok = extracted.trim();
                if (!seenTokens.has(cleanTok)) {
                    seenTokens.add(cleanTok);
                    entries.push({ token: cleanTok, urlBuyerId });
                }
                continue;
            }
        }

        // Check if raw JWT
        if (/^[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+$/.test(seg)) {
            if (!seenTokens.has(seg)) {
                seenTokens.add(seg);
                entries.push({ token: seg, urlBuyerId });
            }
            continue;
        }

        if (seg.toLowerCase().includes('paywholesail.com')) {
            urlsWithoutTokenCount++;
        }
    }

    if (entries.length === 0) {
        if (urlsWithoutTokenCount > 0) {
            throw new Error(
                'El enlace pegado de paywholesail.com NO contiene el token de acceso (?_wsrt=...). Copia el enlace completo directamente desde el botón del correo de Wholesail ("View Statement" / "Pay") o usa la Opción 2 (código de 6 dígitos por correo).'
            );
        }
        throw new Error(
            'No se encontró ningún token válido (_wsrt) en el texto proporcionado. Asegúrate de copiar el enlace completo desde el correo de Wholesail.'
        );
    }

    return { entries, urlsWithoutTokenCount };
}

/**
 * Extrae el primer token `_wsrt` de una URL completa de Wholesail o devuelve el token limpio si se pegó directamente.
 */
export function extractWholesailTokenFromInput(input: string): { token: string; urlBuyerId?: string } {
    const { entries } = extractWholesailTokensFromInput(input);
    return entries[0];
}

/**
 * Empareja el `buyerId` UUID, el `customerId` de Wholesail (ej. "ELG4", "ELGA10", "ELG") o el nombre de la tienda
 * contra el catálogo oficial de 15 sucursales (`VIELE_PUBLIC_STORES` y `WHOLESAIL_BUYER_ID_TO_STORE_ID`).
 */
export function matchWholesailCompanyToStoreId(customerId?: string, companyName?: string, buyerId?: string): number | null {
    if (buyerId) {
        const cleanBuyerId = String(buyerId).trim().toLowerCase();
        if (Object.prototype.hasOwnProperty.call(WHOLESAIL_BUYER_ID_TO_STORE_ID, cleanBuyerId)) {
            return WHOLESAIL_BUYER_ID_TO_STORE_ID[cleanBuyerId];
        }
    }

    if (customerId) {
        const cleanCust = String(customerId).trim().toUpperCase().replace(/^00/, '');
        for (const store of Object.values(VIELE_PUBLIC_STORES)) {
            const cleanSage = store.sageCustomerCode.trim().toUpperCase().replace(/^00/, '');
            if (cleanCust === cleanSage) {
                return store.storeId;
            }
        }
    }

    if (companyName) {
        const nameUpper = companyName.toUpperCase();
        if (nameUpper.includes('BRDWY') || nameUpper.includes('BROADWAY')) return 5;
        if (nameUpper.includes('RIALTO')) return 1;
        if (nameUpper.includes('COVINA')) return 3;
        if (nameUpper.includes('AZUSA')) return 4;
        if (nameUpper.includes('CENTRAL') || nameUpper.includes('#1 LOS ANGELES')) return 6;
        if (nameUpper.includes('SLAUSON')) return 7;
        if (nameUpper.includes('HOLLYWOOD') || nameUpper.includes('HLLYWD') || nameUpper.includes('SUNSET')) return 8;
        if (nameUpper.includes('SANTA ANA') || nameUpper.includes('STA ANA')) return 9;
        if (nameUpper.includes('PUENTE')) return 10;
        if (nameUpper.includes('HUNTINGTON') || nameUpper.includes('HP')) return 11;
        if (nameUpper.includes('NORWALK')) return 12;
        if (nameUpper.includes('BELL')) return 13;
        if (nameUpper.includes('LYNWOOD')) return 14;
        if (nameUpper.includes('SOUTH GATE') || nameUpper.includes('SOUTHGATE')) return 15;
        if (nameUpper.includes('DOWNEY')) return 16;
    }

    return null;
}

function seedEnvWholesailConnectionInMemory(targetMap: Map<number, StoredWholesailConnection>): void {
    const envSeedToken = (process.env.WHOLESAIL_API_TOKEN || process.env.WHOLESAIL_BROADWAY_TOKEN || '').trim();
    if (!envSeedToken) return;
    const seedMeta = envSeedToken.includes('.') ? decodeWholesailJwtMeta(envSeedToken) : null;
    targetMap.set(5, {
        storeId: 5,
        buyerId: BROADWAY_WHOLESAIL_BUYER_ID,
        token: envSeedToken,
        tokenType: seedMeta?.tokenType || 'RESTRICTED',
        expiresAt: seedMeta?.expiresAt || DEFAULT_WHOLESAIL_EXPIRES_AT
    });
}

function parseWholesailIntegrationRow(
    row: any,
    connectionsByStoreId: Map<number, StoredWholesailConnection>
): void {
    if (!row?.access_token) return;
    const rawToken = String(row.access_token).trim();
    if (rawToken.startsWith('{')) {
        try {
            const mapObj = JSON.parse(rawToken);
            for (const [k, val] of Object.entries(mapObj)) {
                const sid = Number(k);
                const v = val as any;
                if (!isNaN(sid) && sid > 0 && v?.token && v?.buyerId) {
                    connectionsByStoreId.set(sid, {
                        storeId: sid,
                        buyerId: String(v.buyerId),
                        token: String(v.token),
                        tokenType: String(v.tokenType || 'RESTRICTED'),
                        expiresAt: v.expiresAt || DEFAULT_WHOLESAIL_EXPIRES_AT
                    });
                }
            }
        } catch {
            // Ignore malformed JSON
        }
    } else {
        const storeId = Number(row.realm_id);
        if (!isNaN(storeId) && storeId > 0 && row.refresh_token) {
            connectionsByStoreId.set(storeId, {
                storeId,
                buyerId: String(row.refresh_token).trim(),
                token: rawToken,
                tokenType: String(row.token_type || 'RESTRICTED'),
                expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : DEFAULT_WHOLESAIL_EXPIRES_AT
            });
        }
    }
}

/**
 * Obtiene todas las conexiones de Wholesail, caché de facturas y watermarks almacenados en Supabase (`integrations`).
 * Mantiene la siembra opcional por variable de entorno únicamente en memoria (cero escrituras en lecturas GET)
 * y propaga explícitamente cualquier error de base de datos para evitar sobrescrituras o vaciados de caché.
 */
export async function getWholesailStoreConnections(): Promise<{
    connectionsByStoreId: Map<number, StoredWholesailConnection>;
    cachedInvoicesByStoreId: Map<number, VieleWholesailInvoiceRecord[]>;
    scanWatermarksByStoreId: Map<number, StoreScanWatermark>;
    storeStatuses: WholesailStoreConnectionStatus[];
}> {
    const connectionsByStoreId = new Map<number, StoredWholesailConnection>();
    const cachedInvoicesByStoreId = new Map<number, VieleWholesailInvoiceRecord[]>();
    const scanWatermarksByStoreId = new Map<number, StoreScanWatermark>();

    // Optional environment seed for Broadway (#5) kept strictly in-memory (no write-in-GET)
    seedEnvWholesailConnectionInMemory(connectionsByStoreId);

    const { data: rows, error } = await supabaseAdmin
        .from('integrations')
        .select('id, service_name, realm_id, access_token, refresh_token, token_type, expires_at, updated_at')
        .in('service_name', [WHOLESAIL_SERVICE_NAME, VIELE_CACHE_SERVICE_NAME, VIELE_SCAN_WATERMARKS_SERVICE])
        .order('updated_at', { ascending: true });

    if (error) {
        throw new Error(`Error leyendo tabla integrations en Supabase: ${error.message}`);
    }

    if (Array.isArray(rows)) {
        for (const row of rows) {
            if (row.service_name === WHOLESAIL_SERVICE_NAME && row.access_token) {
                parseWholesailIntegrationRow(row, connectionsByStoreId);
            } else if (row.service_name === VIELE_CACHE_SERVICE_NAME && row.access_token) {
                try {
                    const parsed = JSON.parse(String(row.access_token));
                    if (Array.isArray(parsed)) {
                        const sid = Number(row.realm_id);
                        if (!isNaN(sid) && sid > 0) {
                            cachedInvoicesByStoreId.set(sid, parsed);
                        }
                    } else if (parsed && typeof parsed === 'object') {
                        for (const [k, arr] of Object.entries(parsed)) {
                            const sid = Number(k);
                            if (!isNaN(sid) && sid > 0 && Array.isArray(arr)) {
                                cachedInvoicesByStoreId.set(sid, arr as VieleWholesailInvoiceRecord[]);
                            }
                        }
                    }
                } catch {
                    // Ignore malformed cache JSON
                }
            } else if (row.service_name === VIELE_SCAN_WATERMARKS_SERVICE && row.access_token) {
                try {
                    const parsed = JSON.parse(String(row.access_token));
                    if (parsed && typeof parsed === 'object') {
                        for (const [k, wm] of Object.entries(parsed)) {
                            const sid = Number(k);
                            const rawRanges = (wm as any)?.scannedRanges;
                            if (!isNaN(sid) && sid > 0 && Array.isArray(rawRanges)) {
                                scanWatermarksByStoreId.set(sid, {
                                    scannedRanges: mergeNumericRanges(rawRanges),
                                    updatedAt: String((wm as any)?.updatedAt || row.updated_at || '')
                                });
                            }
                        }
                    }
                } catch {
                    // Ignore malformed watermarks JSON
                }
            }
        }
    }

    const storeStatuses: WholesailStoreConnectionStatus[] = Object.values(VIELE_PUBLIC_STORES)
        .sort((a, b) => a.storeName.localeCompare(b.storeName))
        .map((store) => {
            const conn = connectionsByStoreId.get(store.storeId);
            const hasCache = cachedInvoicesByStoreId.has(store.storeId);
            const isExpired = conn?.expiresAt ? new Date(conn.expiresAt) <= new Date() : false;
            const hasValidWholesail = Boolean(conn && !isExpired);
            const syncSource = hasValidWholesail
                ? 'WHOLESAIL'
                : hasCache
                  ? 'CLEARNINE_FALLBACK'
                  : 'DISCONNECTED';
            return {
                storeId: store.storeId,
                storeName: store.storeName,
                sageCustomerCode: store.sageCustomerCode,
                connected: hasValidWholesail,
                wholesailConnected: hasValidWholesail,
                clearNineConnected: hasCache,
                syncSource,
                buyerId: conn?.buyerId || WHOLESAIL_STORE_BUYER_IDS[store.storeId]?.buyerId,
                tokenType: hasValidWholesail ? conn?.tokenType : hasCache ? 'CLEARNINE_FALLBACK' : undefined,
                expiresAt: conn?.expiresAt
            };
        });

    return { connectionsByStoreId, cachedInvoicesByStoreId, scanWatermarksByStoreId, storeStatuses };
}

/**
 * Registra un enlace o token de Wholesail consultando `/api/v1/company/available`
 * y vinculando automáticamente todas las sucursales de Tacos Gavilan que vengan autorizadas en ese token.
 */
export async function registerWholesailLinkOrToken(
    inputUrlOrToken: string,
    explicitStoreId?: number
): Promise<{
    connectedStores: Array<{ storeId: number; storeName: string; buyerId: string; customerId?: string }>;
    urlsWithoutTokenCount: number;
    rejectedTokensCount: number;
}> {
    const { entries, urlsWithoutTokenCount } = extractWholesailTokensFromInput(inputUrlOrToken);

    // Cargar ÚNICAMENTE service_name = 'wholesail_viele' (evita descargar el blob ~930 KB de caché de facturas)
    const connectionsByStoreId = new Map<number, StoredWholesailConnection>();
    seedEnvWholesailConnectionInMemory(connectionsByStoreId);

    const { data: wsRows, error: wsReadErr } = await supabaseAdmin
        .from('integrations')
        .select('id, realm_id, access_token, refresh_token, token_type, expires_at, updated_at')
        .eq('service_name', WHOLESAIL_SERVICE_NAME)
        .order('updated_at', { ascending: true });

    if (wsReadErr) {
        throw new Error(`Error leyendo conexiones de Wholesail en Supabase: ${wsReadErr.message}`);
    }
    if (Array.isArray(wsRows)) {
        for (const row of wsRows) {
            parseWholesailIntegrationRow(row, connectionsByStoreId);
        }
    }

    const connectedMap = new Map<
        number,
        { storeId: number; storeName: string; buyerId: string; customerId?: string }
    >();
    let rejectedTokensCount = 0;
    let lastErrorMsg = '';
    let latestExpiresAt = DEFAULT_WHOLESAIL_EXPIRES_AT;
    let latestTokenType = 'RESTRICTED';

    // Procesar tokens en lotes de máximo 3 en paralelo; aislar errores/timeouts por token para no abortar tokens válidos
    for (let i = 0; i < entries.length; i += 3) {
        const chunk = entries.slice(i, i + 3);
        await Promise.all(
            chunk.map(async ({ token, urlBuyerId }) => {
                try {
                    const { expiresAt, tokenType } = decodeWholesailJwtMeta(token);
                    const res = await fetch(`${WHOLESAIL_API_BASE}/company/available`, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Authorization: `ws ${token}`
                        },
                        body: JSON.stringify({}),
                        signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS)
                    });

                    if (!res.ok) {
                        rejectedTokensCount++;
                        lastErrorMsg = `Wholesail rechazó el token (HTTP ${res.status}): Token inválido o expirado.`;
                        return;
                    }

                    const data = await res.json().catch(() => null);
                    if (!data || typeof data !== 'object') {
                        rejectedTokensCount++;
                        lastErrorMsg = 'Wholesail devolvió una respuesta inválida al validar el token.';
                        return;
                    }

                    const companiesObj = data.companies || {};
                    latestExpiresAt = expiresAt;
                    latestTokenType = tokenType;

                    for (const [compId, compVal] of Object.entries(companiesObj)) {
                        const comp = compVal as any;
                        if (!comp || compId === WHOLESAIL_VIELE_SELLER_ID) continue;

                        let matchedStoreId = matchWholesailCompanyToStoreId(comp.customerId, comp.name, compId);
                        if (!matchedStoreId && explicitStoreId && urlBuyerId && compId.toLowerCase() === urlBuyerId) {
                            matchedStoreId = explicitStoreId;
                        }

                        if (
                            matchedStoreId &&
                            Object.prototype.hasOwnProperty.call(VIELE_PUBLIC_STORES, matchedStoreId)
                        ) {
                            const storeInfo = VIELE_PUBLIC_STORES[matchedStoreId];
                            connectedMap.set(matchedStoreId, {
                                storeId: matchedStoreId,
                                storeName: storeInfo.storeName,
                                buyerId: compId,
                                customerId: comp.customerId
                            });

                            connectionsByStoreId.set(matchedStoreId, {
                                storeId: matchedStoreId,
                                buyerId: compId,
                                token,
                                tokenType,
                                expiresAt
                            });
                        }
                    }
                } catch (err: any) {
                    rejectedTokensCount++;
                    lastErrorMsg =
                        err?.name === 'TimeoutError'
                            ? 'Tiempo de espera agotado al validar uno de los tokens con Wholesail.'
                            : 'Error de red al validar uno de los tokens con Wholesail.';
                }
            })
        );
    }

    const connectedStores = Array.from(connectedMap.values()).sort((a, b) =>
        a.storeName.localeCompare(b.storeName)
    );

    if (connectedStores.length === 0) {
        throw new Error(
            lastErrorMsg ||
                'El token de Wholesail es válido pero no se pudo asociar a ninguna sucursal de Tacos Gavilan.'
        );
    }

    // Persist map of all connected stores in the latest WHOLESAIL_SERVICE_NAME row
    const serializedMap: Record<string, StoredWholesailConnection> = {};
    for (const [sid, conn] of connectionsByStoreId.entries()) {
        serializedMap[String(sid)] = conn;
    }

    const { data: existingRows, error: selectErr } = await supabaseAdmin
        .from('integrations')
        .select('id')
        .eq('service_name', WHOLESAIL_SERVICE_NAME)
        .order('updated_at', { ascending: false })
        .limit(1);

    if (selectErr) {
        throw new Error(`Error consultando registro Wholesail en Supabase: ${selectErr.message}`);
    }

    const existingId = existingRows?.[0]?.id;
    const nowIso = new Date().toISOString();

    if (existingId) {
        const { error: updateErr } = await supabaseAdmin
            .from('integrations')
            .update({
                realm_id: 'all_wholesail_stores',
                access_token: JSON.stringify(serializedMap),
                refresh_token: 'MULTI_STORE_MAP',
                token_type: latestTokenType,
                expires_at: latestExpiresAt,
                updated_at: nowIso
            })
            .eq('id', existingId);
        if (updateErr) {
            throw new Error(`Error actualizando conexiones Wholesail en Supabase: ${updateErr.message}`);
        }
    } else {
        const { error: insertErr } = await supabaseAdmin.from('integrations').insert({
            service_name: WHOLESAIL_SERVICE_NAME,
            realm_id: 'all_wholesail_stores',
            access_token: JSON.stringify(serializedMap),
            refresh_token: 'MULTI_STORE_MAP',
            token_type: latestTokenType,
            expires_at: latestExpiresAt,
            updated_at: nowIso
        });
        if (insertErr) {
            throw new Error(`Error guardando conexiones Wholesail en Supabase: ${insertErr.message}`);
        }
    }

    return { connectedStores, urlsWithoutTokenCount, rejectedTokensCount };
}

/**
 * Solicita a Wholesail el envío de un código de verificación de 6 dígitos al correo corporativo (ej. ap@tacosgavilan.com).
 */
export async function requestWholesailPasscode(emailAddress = 'ap@tacosgavilan.com'): Promise<{ emailAddress: string }> {
    const cleanEmail = String(emailAddress || 'ap@tacosgavilan.com').trim().toLowerCase();
    const res = await fetch(`${WHOLESAIL_API_BASE}/user/passcode/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            emailAddress: cleanEmail,
            platform: 'WEB'
        }),
        signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS)
    });

    if (!res.ok) {
        throw new Error(`Error al solicitar código a Wholesail (HTTP ${res.status}). Verifica el correo corporativo e intenta nuevamente.`);
    }

    return { emailAddress: cleanEmail };
}

/**
 * Verifica el código de 6 dígitos enviado por Wholesail y vincula automáticamente todas las sucursales autorizadas.
 */
export async function verifyWholesailPasscode(
    code: string,
    emailAddress = 'ap@tacosgavilan.com'
): Promise<{
    connectedStores: Array<{ storeId: number; storeName: string; buyerId: string; customerId?: string }>;
}> {
    const cleanEmail = String(emailAddress || 'ap@tacosgavilan.com').trim().toLowerCase();
    const cleanCode = String(code || '').trim();
    if (!cleanCode) {
        throw new Error('Ingresa el código de verificación enviado por correo.');
    }

    const res = await fetch(`${WHOLESAIL_API_BASE}/user/login/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            emailAddress: cleanEmail,
            password: cleanCode,
            platform: 'WEB'
        }),
        signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS)
    });

    if (!res.ok) {
        throw new Error(`Código de verificación inválido o expirado (HTTP ${res.status}).`);
    }

    const data = await res.json();
    const token =
        data?.token ||
        data?.accessToken ||
        data?.jwt ||
        (typeof data?.result === 'string' ? data.result : data?.result?.token);

    if (!token || typeof token !== 'string') {
        throw new Error('Wholesail no devolvió un token de sesión válido.');
    }

    return registerWholesailLinkOrToken(token);
}

/**
 * Clasifica una factura de Viele & Sons según sus artículos (`lineItems`) y su `poNumber`,
 * calculando la partición exacta de líneas contables para QuickBooks Online (incluyendo el split de Cloro `3BLEA`).
 */
export function classifyVieleInvoiceLines(params: {
    totalAmount: number;
    poNumber?: string | null;
    lineItems: VieleProductLineItem[];
}): {
    category: VieleInvoiceCategory;
    expenseSplits: VieleExpenseLineSplit[];
} {
    const totalAmount = Number(Number(params.totalAmount || 0).toFixed(2));
    const poUpper = String(params.poNumber || '').trim().toUpperCase();
    const allLines = params.lineItems || [];
    const activeLines =
        totalAmount < 0
            ? allLines.filter((l) => Math.abs(Number(l.totalAmount || 0)) > 0)
            : allLines.filter((l) => Number(l.totalAmount || 0) > 0);
    // Excluir renglones de cargos administrativos/combustible (ej. '/FUEL') al evaluar si todos los artículos son Sodas o Químicos
    const productLines = activeLines.filter((l) => !String(l.productId || '').trim().startsWith('/'));

    // 1. ¿Todas las líneas de producto son Sodas (BIB 5 Gal)? -> 50001 COGS Purchases:Beverages (ID: '103')
    const allSodas = productLines.length > 0 && productLines.every((l) => l.isSoda);
    if (allSodas) {
        return {
            category: 'SODAS',
            expenseSplits: [
                {
                    accountId: VIELE_GL_ACCOUNTS.BEVERAGES.id,
                    accountName: VIELE_GL_ACCOUNTS.BEVERAGES.name,
                    amount: totalAmount
                }
            ]
        };
    }

    // 2. ¿Es una factura de Químicos (PO contiene CHEM / CHEMICAL o todas las líneas de producto son químicos)? -> 51170 Janitorial Supplies (ID: '79')
    const allChemicals = productLines.length > 0 && productLines.every((l) => l.isChemical);
    if (poUpper.includes('CHEM') || allChemicals) {
        return {
            category: 'CHEMICALS',
            expenseSplits: [
                {
                    accountId: VIELE_GL_ACCOUNTS.JANITORIAL_SUPPLIES.id,
                    accountName: VIELE_GL_ACCOUNTS.JANITORIAL_SUPPLIES.name,
                    amount: totalAmount
                }
            ]
        };
    }

    // 3. Factura de Insumos Generales (Wxxxxxx): netear Cloro ('3BLEA') sobre TODAS las líneas (incluyendo devoluciones negativas)
    const bleachAmountRaw = allLines
        .filter((l) => l.isBleach)
        .reduce((sum, l) => sum + Number(l.totalAmount || 0), 0);
    const bleachAmount = Number(bleachAmountRaw.toFixed(2));

    if (bleachAmount > 0 && totalAmount > 0) {
        if (bleachAmount >= totalAmount) {
            return {
                category: 'CHEMICALS',
                expenseSplits: [
                    {
                        accountId: VIELE_GL_ACCOUNTS.JANITORIAL_SUPPLIES.id,
                        accountName: VIELE_GL_ACCOUNTS.JANITORIAL_SUPPLIES.name,
                        amount: totalAmount
                    }
                ]
            };
        }

        const suppliesAmount = Number((totalAmount - bleachAmount).toFixed(2));
        return {
            category: 'SUPPLIES_SPLIT',
            expenseSplits: [
                {
                    accountId: VIELE_GL_ACCOUNTS.RESTAURANT_SUPPLIES.id,
                    accountName: VIELE_GL_ACCOUNTS.RESTAURANT_SUPPLIES.name,
                    amount: suppliesAmount
                },
                {
                    accountId: VIELE_GL_ACCOUNTS.JANITORIAL_SUPPLIES.id,
                    accountName: VIELE_GL_ACCOUNTS.JANITORIAL_SUPPLIES.name,
                    amount: bleachAmount
                }
            ]
        };
    }

    return {
        category: 'SUPPLIES',
        expenseSplits: [
            {
                accountId: VIELE_GL_ACCOUNTS.RESTAURANT_SUPPLIES.id,
                accountName: VIELE_GL_ACCOUNTS.RESTAURANT_SUPPLIES.name,
                amount: totalAmount
            }
        ]
    };
}

/**
 * Descarga las facturas de una sucursal desde Wholesail API (`POST /api/v1/company/invoicePage`).
 */
async function fetchStoreInvoicesFromWholesail(
    conn: StoredWholesailConnection,
    startDate?: string,
    endDate?: string
): Promise<VieleWholesailInvoiceRecord[]> {
    const storeKey = String(conn.storeId);
    const storeInfo = Object.prototype.hasOwnProperty.call(VIELE_PUBLIC_STORES, conn.storeId)
        ? VIELE_PUBLIC_STORES[conn.storeId]
        : undefined;
    const qbMapping: StoreQBMappings | undefined = Object.prototype.hasOwnProperty.call(
        STORE_QB_MAPPINGS_BY_STORE_ID,
        storeKey
    )
        ? STORE_QB_MAPPINGS_BY_STORE_ID[storeKey]
        : undefined;
    if (!storeInfo || !qbMapping) return [];

    const allRawInvoices: any[] = [];
    let offset = 0;
    const limit = 100;

    while (offset < 300) {
        const res = await fetch(`${WHOLESAIL_API_BASE}/company/invoicePage`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `ws ${conn.token}`
            },
            body: JSON.stringify({
                offset,
                limit,
                sortBy: 'INVOICE_EPOCH_DESC',
                sellerIds: [WHOLESAIL_VIELE_SELLER_ID],
                buyerIds: [conn.buyerId],
                type: ['INVOICE']
            }),
            signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS)
        });

        if (!res.ok) {
            console.warn(`[VieleWholesail] Error fetching store ${conn.storeId} from Wholesail: HTTP ${res.status}`);
            break;
        }

        const data = await res.json();
        const resultIds: string[] = Array.isArray(data?.result) ? data.result : [];
        const invoicesMap = data?.invoices || {};

        if (resultIds.length === 0) break;

        let oldestEpochInPage = '9999-99-99';
        for (const uuid of resultIds) {
            const inv = invoicesMap[uuid];
            if (inv) {
                allRawInvoices.push(inv);
                if (inv.invoiceEpoch && inv.invoiceEpoch < oldestEpochInPage) {
                    oldestEpochInPage = inv.invoiceEpoch;
                }
            }
        }

        if (resultIds.length < limit) break;
        if (startDate && oldestEpochInPage < startDate) break;
        offset += limit;
    }

    const records: VieleWholesailInvoiceRecord[] = [];

    for (const inv of allRawInvoices) {
        if (String(inv.type || '').trim().toUpperCase() !== 'INVOICE') continue;
        const totalCents = Number(inv.totalCents || 0);
        // Ignorar facturas en $0.00 (ej. órdenes canceladas o ajustes internos sin saldo)
        if (totalCents <= 0) continue;

        const txnDate = String(inv.invoiceEpoch || '').trim();
        if (!txnDate) continue;
        if (startDate && txnDate < startDate) continue;
        if (endDate && txnDate > endDate) continue;

        const documentId = String(inv.documentId || '').trim();
        const docNumber = normalizeVieleDocNumber(documentId);
        if (!docNumber) continue;

        const poNumber = String(inv.poNumber || '').trim();
        const subtotalAmount = Number((Number(inv.subtotalCents || 0) / 100).toFixed(2));
        const taxAmount = Number((Number(inv.taxCents || 0) / 100).toFixed(2));
        const totalAmount = Number((totalCents / 100).toFixed(2));
        const outstandingAmount = Number((Number(inv.outstandingCents || 0) / 100).toFixed(2));
        const dueDate = addDaysToDateString(txnDate, VIELE_DUE_DAYS);

        const rawLines: any[] = Array.isArray(inv.detail?.lines) ? inv.detail.lines : [];
        const lineItems: VieleProductLineItem[] = rawLines
            .filter((l) => Number(l.totalCents || 0) !== 0 || Number(l.quantity || 0) !== 0)
            .map((l) => {
                const productId = String(l.productId || '').trim();
                const productUpper = productId.toUpperCase();
                return {
                    productId,
                    productName: String(l.productName || '').trim(),
                    quantity: Number(l.quantity || 0),
                    unitPrice: Number((Number(l.unitPriceCents || 0) / 100).toFixed(2)),
                    totalAmount: Number((Number(l.totalCents || 0) / 100).toFixed(2)),
                    isSoda: isVieleSoda(productUpper),
                    isChemical: isVieleChemical(productUpper),
                    isBleach: productUpper === '3BLEA'
                };
            });

        const { category, expenseSplits } = classifyVieleInvoiceLines({
            totalAmount,
            poNumber,
            lineItems
        });

        records.push({
            wholesailUuid: String(inv.id || docNumber),
            documentId,
            docNumber,
            poNumber,
            txnDate,
            dueDate,
            wholesailDueDate: inv.due ? String(inv.due) : undefined,
            subtotalAmount,
            taxAmount,
            totalAmount,
            outstandingAmount,
            wholesailStatus: String(inv.status || 'UNPAID'),
            overdue: Boolean(inv.overdue),
            source: 'WHOLESAIL',
            storeId: qbMapping.storeId,
            storeName: qbMapping.storeName,
            sageCustomerCode: storeInfo.sageCustomerCode,
            departmentId: qbMapping.qbDepartmentId,
            departmentName: qbMapping.qbDepartmentName,
            classId: qbMapping.qbClassId,
            className: qbMapping.qbClassName,
            category,
            expenseSplits,
            lineItems,
            hasBill: false
        });
    }

    return records;
}

function cleanClearNineHtml(val: any): string {
    if (!val) return '';
    return String(val).replace(/<[^>]+>/g, '').trim();
}

function parseClearNineMoney(val: any): number {
    const c = cleanClearNineHtml(val).replace(/[$,\s]/g, '');
    const n = Number(c);
    return isNaN(n) ? 0 : n;
}

function mmddyyyyToIso(dateStr: string): string {
    const clean = cleanClearNineHtml(dateStr);
    const parts = clean.split('/');
    if (parts.length === 3) {
        const [m, d, y] = parts;
        const year = y.length === 2 ? `20${y}` : y;
        return `${year}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
    }
    return clean;
}

async function loginClearNineStore(email: string, password: string): Promise<{ success: boolean; cookieHeader: string }> {
    const params = new URLSearchParams();
    params.append('UserID', email);
    params.append('Password', password);
    params.append('RememberMe', 'RememberMe');
    params.append('submit', 'User Login');

    const res = await fetch(`${CLEARNINE_BASE}/login/`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
            Origin: CLEARNINE_BASE,
            Referer: `${CLEARNINE_BASE}/login/`
        },
        body: params.toString(),
        redirect: 'manual',
        signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS)
    });

    const location = (res.headers.get('location') || '').toLowerCase();
    const redirectedBackToLogin = location.includes('/login');
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    const cookieHeader = setCookies.map((c) => c.split(';')[0]).filter(Boolean).join('; ');
    const success = res.status === 302 && !redirectedBackToLogin && cookieHeader.length > 0;
    return { success, cookieHeader: success ? cookieHeader : '' };
}

/**
 * Sincroniza directamente las 15 sucursales desde el portal de Viele & Sons (ClearNine) y Wholesail,
 * incluyendo tanto las facturas Wxxxxxx (Sodas e Insumos) como las facturas 50xxxxx (PO: CHEMICAL),
 * reutilizando detalles en caché para facturas históricas ya descargadas y descubriendo automáticamente
 * nuevas facturas 50xxxxx semanales. Actualiza `viele_store_invoices_cache` en Supabase (`integrations`).
 */
export interface VieleSyncOptions {
    /** Presupuesto máximo de tiempo en ms antes de detener sondas nuevas y persistir avance parcial */
    maxBudgetMs?: number;
    /** Límite máximo de sondas ClearNine 50xxxxx por sucursal en esta ejecución */
    maxProbesPerStore?: number;
    /** Habilita barrido incremental inter-semanal (para add-ons de miércoles-lunes) */
    deepGapScan?: boolean;
}

export async function syncAllVieleStoresFromClearNine(
    minDate?: string,
    targetStoreId?: number,
    forceFullResync = false,
    options?: VieleSyncOptions
): Promise<Record<string, VieleWholesailInvoiceRecord[]>> {
    const syncStartMs = Date.now();
    const maxBudgetMs = options?.maxBudgetMs ?? 195_000;
    const maxProbesPerStore = options?.maxProbesPerStore ?? 450;
    const deepGapScan = options?.deepGapScan ?? true;

    const rawSecrets = process.env.VIELE_STORE_ACCOUNTS_JSON;
    if (!rawSecrets) {
        throw new Error('VIELE_STORE_ACCOUNTS_JSON no está configurado en el servidor.');
    }
    const secrets: Record<string, { email: string; password: string }> = JSON.parse(rawSecrets);

    // Preservar siempre al menos 65 días de caché histórica aunque el usuario filtre un rango corto al refrescar
    const todayIsoLA = getTodayIsoLosAngeles();
    const rollingRetentionDate = addDaysToDateString(todayIsoLA, -CACHE_RETENTION_DAYS);
    const effectiveMinDate =
        minDate && isValidIsoCalendarDate(minDate.trim()) ? minDate.trim() : rollingRetentionDate;
    const preserveMinDate = effectiveMinDate < rollingRetentionDate ? effectiveMinDate : rollingRetentionDate;
    // Frontera segura: nunca marcar permanentemente vacío un número reciente que Sage 100 podría emitir hoy/mañana
    const threeDaysAgoIso = addDaysToDateString(todayIsoLA, -3);

    // 1. Leer conexiones de Wholesail, caché actual y watermarks de escaneo 50xxxxx (falla explícitamente ante error DB)
    const { connectionsByStoreId, cachedInvoicesByStoreId, scanWatermarksByStoreId } =
        await getWholesailStoreConnections();

    const allStoresCache: Record<string, VieleWholesailInvoiceRecord[]> = {};
    for (const [sid, list] of cachedInvoicesByStoreId.entries()) {
        allStoresCache[String(sid)] = list;
    }

    const updatedWatermarks: Record<string, StoreScanWatermark> = {};
    for (const [sid, wm] of scanWatermarksByStoreId.entries()) {
        updatedWatermarks[String(sid)] = {
            scannedRanges: mergeNumericRanges(wm.scannedRanges),
            updatedAt: wm.updatedAt
        };
    }

    const storeIds = targetStoreId ? [targetStoreId] : Object.keys(VIELE_PUBLIC_STORES).map(Number);

    // 2. Consultar facturas vivas de Wholesail (concurrencia <= 3) para TODAS las tiendas con token vigente
    const wholesailByStore = new Map<number, VieleWholesailInvoiceRecord[]>();
    const connectedIdsToQuery = Object.keys(VIELE_PUBLIC_STORES)
        .map(Number)
        .filter((sid) => {
            const conn = connectionsByStoreId.get(sid);
            if (!conn) return false;
            return !conn.expiresAt || new Date(conn.expiresAt) > new Date();
        });

    const anchorMap = new Map<number, { docNum: number; txnDate: string }>();
    let maxKnown50xNum = 0;
    let maxClosed50xNum = 0;
    let latestAnchorDate = '';

    for (let i = 0; i < connectedIdsToQuery.length; i += 3) {
        const batchIds = connectedIdsToQuery.slice(i, i + 3);
        await Promise.all(
            batchIds.map(async (sid) => {
                const conn = connectionsByStoreId.get(sid);
                if (!conn) return;
                try {
                    const wsList = await fetchStoreInvoicesFromWholesail(conn, preserveMinDate);
                    wholesailByStore.set(sid, wsList);
                    for (const rec of wsList) {
                        if (/^50\d{5}$/.test(rec.docNumber)) {
                            const num = Number(rec.docNumber);
                            if (!isNaN(num)) {
                                if (num > maxKnown50xNum) maxKnown50xNum = num;
                                if (rec.txnDate && rec.txnDate > latestAnchorDate) latestAnchorDate = rec.txnDate;
                                if (rec.txnDate && rec.txnDate <= threeDaysAgoIso && num > maxClosed50xNum) {
                                    maxClosed50xNum = num;
                                }
                                if (rec.txnDate && rec.txnDate >= effectiveMinDate) {
                                    anchorMap.set(num, { docNum: num, txnDate: rec.txnDate });
                                }
                            }
                        }
                    }
                } catch (err) {
                    console.warn(`[VieleSync] Warning fetching Wholesail for store ${sid}:`, err);
                }
            })
        );
    }

    // Incorporar también los 50xxxxx ya conocidos en caché reciente (>= effectiveMinDate) como referencia y anclas de respaldo
    for (const list of cachedInvoicesByStoreId.values()) {
        for (const rec of list) {
            if (/^50\d{5}$/.test(rec.docNumber)) {
                const num = Number(rec.docNumber);
                if (!isNaN(num)) {
                    if (num > maxKnown50xNum) maxKnown50xNum = num;
                    if (rec.txnDate && rec.txnDate > latestAnchorDate) latestAnchorDate = rec.txnDate;
                    if (rec.txnDate && rec.txnDate <= threeDaysAgoIso && num > maxClosed50xNum) {
                        maxClosed50xNum = num;
                    }
                    if (rec.txnDate && rec.txnDate >= effectiveMinDate && !anchorMap.has(num)) {
                        anchorMap.set(num, { docNum: num, txnDate: rec.txnDate });
                    }
                }
            }
        }
    }
    for (const a of anchorMap.values()) {
        if (a.docNum > maxKnown50xNum) maxKnown50xNum = a.docNum;
        if (a.txnDate > latestAnchorDate) latestAnchorDate = a.txnDate;
        if (a.txnDate && a.txnDate <= threeDaysAgoIso && a.docNum > maxClosed50xNum) {
            maxClosed50xNum = a.docNum;
        }
    }

    // Fijar el máximo inicial para proyección de semanas sin ancla (evita desplazar la banda proyectada a mitad del barrido)
    const baseMax50xForProjection = maxKnown50xNum;
    const baseLatestAnchorDate = latestAnchorDate;

    // Reducir anclas a 1 representante por semana (ordenado estrictamente descendente por docNum)
    const anchorsSortedDesc = Array.from(anchorMap.values()).sort((a, b) => b.docNum - a.docNum);
    const weeklyAnchors: Array<{ docNum: number; txnDate: string }> = [];
    for (const a of anchorsSortedDesc) {
        const sameCluster = weeklyAnchors.some((w) => Math.abs(w.docNum - a.docNum) <= 220);
        if (!sameCluster) weeklyAnchors.push(a);
    }

    // 3. Sincronizar las sucursales en lotes paralelos de máximo 2 (máximo 2x3=6 sondas ligeras simultáneas)
    const storeBatchSize = 2;
    const dayOfMonth = Number(todayIsoLA.slice(8, 10)) || 1;
    for (let sIdx = 0; sIdx < storeIds.length; sIdx += storeBatchSize) {
        if (Date.now() - syncStartMs > maxBudgetMs) {
            console.warn(`[VieleSync] ⏱️ Time budget reached (${maxBudgetMs}ms); persisting partial progress.`);
            break;
        }
        const storeChunk = storeIds.slice(sIdx, sIdx + storeBatchSize);
        await Promise.all(
            storeChunk.map(async (storeId, chunkOffset) => {
                const storeRunIndex = sIdx + chunkOffset;
                const storeKey = String(storeId);
                const storeInfo = Object.prototype.hasOwnProperty.call(VIELE_PUBLIC_STORES, storeId)
                    ? VIELE_PUBLIC_STORES[storeId]
                    : undefined;
                const acc = Object.prototype.hasOwnProperty.call(secrets, storeKey) ? secrets[storeKey] : undefined;
                const qbMapping = Object.prototype.hasOwnProperty.call(STORE_QB_MAPPINGS_BY_STORE_ID, storeKey)
                    ? STORE_QB_MAPPINGS_BY_STORE_ID[storeKey]
                    : undefined;
                if (!storeInfo || !acc || !qbMapping) return;

                const conn = connectionsByStoreId.get(storeId);
                const hasLiveWholesail = Boolean(
                    conn && (!conn.expiresAt || new Date(conn.expiresAt) > new Date())
                );

                const existingList = cachedInvoicesByStoreId.get(storeId) || [];
                const existingByDoc = new Map<string, VieleWholesailInvoiceRecord>();
                for (const oldRec of existingList) {
                    if (oldRec?.docNumber) {
                        existingByDoc.set(oldRec.docNumber, oldRec);
                    }
                }

                const storeRecordsMap = new Map<string, VieleWholesailInvoiceRecord>();

                // Si la tienda ya tiene Wholesail Directo vigente, Wholesail es la fuente autoritativa (100% Wxxxxxx + 50xxxxx)
                if (hasLiveWholesail) {
                    for (const [docNo, oldRec] of existingByDoc.entries()) {
                        if (!oldRec.txnDate || oldRec.txnDate >= preserveMinDate) {
                            storeRecordsMap.set(docNo, oldRec);
                        }
                    }
                    const wsRecords = wholesailByStore.get(storeId) || [];
                    for (const wsRec of wsRecords) {
                        storeRecordsMap.set(wsRec.docNumber, wsRec);
                    }
                    allStoresCache[String(storeId)] = Array.from(storeRecordsMap.values()).sort((a, b) => {
                        const cmp = b.txnDate.localeCompare(a.txnDate);
                        return cmp !== 0 ? cmp : b.docNumber.localeCompare(a.docNumber);
                    });
                    return;
                }

                // Tienda en modo respaldo ClearNine (sin token Wholesail todavía)
                const invoiceTargets = new Map<string, string>();

                // Preservar todos los docNumbers ya conocidos en caché (>= preserveMinDate)
                for (const [docNo, oldRec] of existingByDoc.entries()) {
                    if (!oldRec.txnDate || oldRec.txnDate >= preserveMinDate) {
                        invoiceTargets.set(docNo, oldRec.txnDate || '');
                    }
                }

                // Agregar facturas 50xxxxx históricas conocidas si el rango solicitado cubre Sep/Oct
                if (preserveMinDate <= '2026-10-31') {
                    const known50x = KNOWN_SEP_OCT_50X_BY_STORE[storeId] || [];
                    for (const inv50 of known50x) {
                        if (!invoiceTargets.has(inv50)) {
                            invoiceTargets.set(inv50, '');
                        }
                    }
                }

                const existingWatermarks = forceFullResync
                    ? []
                    : updatedWatermarks[String(storeId)]?.scannedRanges || [];

                const login = await loginClearNineStore(acc.email, acc.password).catch(() => ({
                    success: false,
                    cookieHeader: ''
                }));

                const probesToRun: number[] = [];
                const probeSeen = new Set<number>();
                const pushProbe = (n: number) => {
                    if (probesToRun.length >= maxProbesPerStore) return;
                    if (probeSeen.has(n)) return;
                    const s = String(n);
                    if (existingByDoc.has(s) && !forceFullResync) return;
                    probeSeen.add(n);
                    probesToRun.push(n);
                };

                const canQueryClearNine = Boolean(login.success && login.cookieHeader);

                if (canQueryClearNine) {
                    // 3a. Obtener historial de órdenes web (Wxxxxxx) desde salesOrderList_dt
                    const histRes = await fetch(
                        `${CLEARNINE_BASE}/api/salesOrderList_dt?sEcho=1&iDisplayStart=0&iDisplayLength=1000&iSortCol_0=0&sSortDir_0=desc`,
                        {
                            headers: { Cookie: login.cookieHeader },
                            redirect: 'manual',
                            signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS)
                        }
                    ).catch(() => null);
                    const histContentType = (histRes?.headers.get('content-type') || '').toLowerCase();
                    const histData =
                        histRes && histRes.ok && histContentType.includes('application/json')
                            ? await histRes.json().catch(() => ({ aaData: [] }))
                            : { aaData: [] };
                    const rows: any[] = Array.isArray(histData?.aaData) ? histData.aaData : [];

                    for (const r of rows) {
                        const invNo = cleanClearNineHtml(r[0]);
                        const orderDateIso = mmddyyyyToIso(r[1]);
                        if (!invNo || orderDateIso < preserveMinDate) continue;
                        invoiceTargets.set(invNo, orderDateIso);
                    }

                    // 3b. Escaneo inteligente de facturas 50xxxxx SIN bloqueo hasNearDate (permite 2+ por semana):
                    //     Prioridad 1: Ventana core [anchor - 150, anchor + 260] para cada ancla semanal reciente
                    for (const anchor of weeklyAnchors) {
                        const winMin = anchor.docNum - ANCHOR_LOOKBACK_NUMS;
                        const winMax = anchor.docNum + ANCHOR_LOOKAHEAD_NUMS;
                        const unscanned = getUnscannedNumbersInInterval(winMin, winMax, existingWatermarks);
                        for (const n of unscanned) {
                            pushProbe(n);
                            if (probesToRun.length >= maxProbesPerStore) break;
                        }
                        if (probesToRun.length >= maxProbesPerStore) break;
                    }

                    //     Prioridad 2: Proyección escalada por calendario centro-afuera cuando no hay ancla nueva descubierta aún
                    //                  (cubre semanas cortas/festivas desde +900 hasta semanas largas +2,400/+2,600 sin atascarse)
                    const daysElapsed = baseLatestAnchorDate ? diffDaysIso(baseLatestAnchorDate, todayIsoLA) : 0;
                    const hasDiscoveredNewerWeekAnchor =
                        baseMax50xForProjection > 0 &&
                        weeklyAnchors.some((w) => w.docNum > baseMax50xForProjection + 500);

                    if (
                        probesToRun.length < maxProbesPerStore &&
                        baseMax50xForProjection > 0 &&
                        baseLatestAnchorDate &&
                        daysElapsed >= 5 &&
                        !hasDiscoveredNewerWeekAnchor
                    ) {
                        const projMin = baseMax50xForProjection + 900;
                        const projMax =
                            baseMax50xForProjection + Math.min(2600, Math.max(2400, daysElapsed * 270));
                        const baseCenterOffset = Math.min(2400, Math.max(1100, Math.round(daysElapsed * 220)));
                        // En barridos multi-tienda sin ancla nueva, alternar alas (-300 / 0 / +300) para cubrir semanas cortas y largas en 1 pasada
                        const wingMode = storeIds.length > 1 ? (storeRunIndex + dayOfMonth) % 3 : 0;
                        const wingShift = wingMode === 1 ? -300 : wingMode === 2 ? 300 : 0;
                        const effectiveCenter = Math.min(
                            projMax,
                            Math.max(projMin, baseMax50xForProjection + baseCenterOffset + wingShift)
                        );
                        const unscannedProj = getUnscannedNumbersInInterval(projMin, projMax, existingWatermarks);
                        unscannedProj.sort((a, b) => {
                            const da = Math.abs(a - effectiveCenter);
                            const db = Math.abs(b - effectiveCenter);
                            return da !== db ? da - db : a - b;
                        });
                        for (const n of unscannedProj) {
                            pushProbe(n);
                            if (probesToRun.length >= maxProbesPerStore) break;
                        }
                    }

                    //     Prioridad 3 (deepGapScan): Barrido incremental de brechas inter-semanales (ej. add-ons de miércoles/jueves como +707)
                    if (deepGapScan && probesToRun.length < maxProbesPerStore && weeklyAnchors.length >= 2) {
                        for (let aIdx = 0; aIdx < weeklyAnchors.length - 1; aIdx++) {
                            const newer = weeklyAnchors[aIdx];
                            const older = weeklyAnchors[aIdx + 1];
                            const gapMin = older.docNum + ANCHOR_LOOKAHEAD_NUMS + 1;
                            const gapMax = newer.docNum - ANCHOR_LOOKBACK_NUMS - 1;
                            if (gapMin <= gapMax && gapMax - gapMin <= 2200) {
                                const unscannedGap = getUnscannedNumbersInInterval(
                                    gapMin,
                                    gapMax,
                                    existingWatermarks
                                );
                                for (const n of unscannedGap) {
                                    pushProbe(n);
                                    if (probesToRun.length >= maxProbesPerStore) break;
                                }
                            }
                            if (probesToRun.length >= maxProbesPerStore) break;
                        }
                    }
                }

                // Reutilizar facturas ya en caché (recalculando flags de catálogo + reglas frescas) y separar las que requieren descarga
                const knownDocsToFetch: Array<[string, string]> = [];
                for (const [invNo, fallbackDate] of invoiceTargets.entries()) {
                    const cached = existingByDoc.get(invNo);
                    const isValidCached = Boolean(
                        cached &&
                            cached.totalAmount > 0 &&
                            (!cached.txnDate || cached.txnDate >= preserveMinDate)
                    );
                    const hasCachedLines = Boolean(
                        isValidCached && Array.isArray(cached?.lineItems) && cached!.lineItems.length > 0
                    );

                    if (!canQueryClearNine) {
                        // Sin sesión ClearNine válida: preservar caché existente (incluyendo registros sin lineItems y forceFullResync)
                        if (isValidCached && cached) {
                            if (hasCachedLines) {
                                const freshLines = refreshLineItemCatalogFlags(cached.lineItems);
                                const { category, expenseSplits } = classifyVieleInvoiceLines({
                                    totalAmount: cached.totalAmount,
                                    poNumber: cached.poNumber,
                                    lineItems: freshLines
                                });
                                storeRecordsMap.set(invNo, {
                                    ...cached,
                                    lineItems: freshLines,
                                    category,
                                    expenseSplits
                                });
                            } else {
                                storeRecordsMap.set(invNo, cached);
                            }
                        }
                    } else if (!forceFullResync && hasCachedLines && cached) {
                        const freshLines = refreshLineItemCatalogFlags(cached.lineItems);
                        const { category, expenseSplits } = classifyVieleInvoiceLines({
                            totalAmount: cached.totalAmount,
                            poNumber: cached.poNumber,
                            lineItems: freshLines
                        });
                        storeRecordsMap.set(invNo, {
                            ...cached,
                            lineItems: freshLines,
                            category,
                            expenseSplits
                        });
                    } else {
                        knownDocsToFetch.push([invNo, fallbackDate]);
                    }
                }

                const fetchClearNineRecord = async (
                    invNo: string,
                    fallbackDate: string
                ): Promise<{ ok: boolean; record: VieleWholesailInvoiceRecord | null }> => {
                    try {
                        // FASE 1: Consultar ÚNICAMENTE el header (invoice_doc). Rechazar 3xx y respuestas no-JSON para jamás envenenar watermarks.
                        const docRes = await fetch(
                            `${CLEARNINE_BASE}/api/invoice_doc?invoiceNo=${encodeURIComponent(invNo)}&headerSeqNo=000000`,
                            {
                                headers: { Cookie: login.cookieHeader },
                                redirect: 'manual',
                                signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS)
                            }
                        );

                        if (docRes.status >= 300 && docRes.status < 400) {
                            return { ok: false, record: null };
                        }

                        const docContentType = (docRes.headers.get('content-type') || '').toLowerCase();
                        const isDocJson = docContentType.includes('application/json');

                        if (!docRes.ok) {
                            // ClearNine responde HTTP 400 {"error":{"text":"Record not found"}} (o 404 con "record not found") cuando no pertenece a la sucursal
                            if (docRes.status === 400 || docRes.status === 404) {
                                if (isDocJson) {
                                    const errBody = await docRes.json().catch(() => null);
                                    const errText = String(errBody?.error?.text || errBody?.error || '').toLowerCase();
                                    if (errText.includes('record not found')) {
                                        return { ok: true, record: null };
                                    }
                                }
                            }
                            return { ok: false, record: null };
                        }

                        if (!isDocJson) {
                            return { ok: false, record: null };
                        }

                        const docData = await docRes.json().catch(() => null);
                        if (!docData || typeof docData !== 'object') {
                            return { ok: false, record: null };
                        }

                        if (docData.error) {
                            const errText = String(docData.error?.text || docData.error || '').toLowerCase();
                            if (errText.includes('record not found')) {
                                return { ok: true, record: null };
                            }
                            return { ok: false, record: null };
                        }

                        const header = docData.header;
                        if (header === false || header === null) {
                            return { ok: true, record: null };
                        }
                        if (!header || typeof header !== 'object' || !header.InvoiceNo) {
                            return { ok: false, record: null };
                        }

                        const txnDate = header.InvoiceDate ? mmddyyyyToIso(header.InvoiceDate) : fallbackDate;
                        if (!txnDate || txnDate < preserveMinDate) {
                            return { ok: true, record: null };
                        }

                        const subtotalAmount = parseClearNineMoney(
                            header.NetInvoice ||
                                Number(header.TaxableSalesAmt || 0) + Number(header.NonTaxableSalesAmt || 0)
                        );
                        const taxAmount = parseClearNineMoney(header.SalesTaxAmt);
                        const totalAmount =
                            parseClearNineMoney(header.InvoiceTotal) ||
                            Number((subtotalAmount + taxAmount).toFixed(2));
                        if (!totalAmount || isNaN(totalAmount) || totalAmount <= 0) {
                            return { ok: true, record: null };
                        }

                        // FASE 2: Solo en aciertos reales, descargar el detalle de partidas (invoiceDetail_dt); fallar cerrado si no hay JSON 200 válido
                        const detRes = await fetch(
                            `${CLEARNINE_BASE}/api/invoiceDetail_dt?invoiceNo=${encodeURIComponent(invNo)}&headerSeqNo=000000&sEcho=1&iDisplayStart=0&iDisplayLength=200`,
                            {
                                headers: { Cookie: login.cookieHeader },
                                redirect: 'manual',
                                signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS)
                            }
                        );
                        if (detRes.status >= 300 && detRes.status < 400) {
                            return { ok: false, record: null };
                        }
                        const detContentType = (detRes.headers.get('content-type') || '').toLowerCase();
                        if (!detRes.ok || !detContentType.includes('application/json')) {
                            return { ok: false, record: null };
                        }
                        const detData = await detRes.json().catch(() => null);
                        if (!detData || typeof detData !== 'object' || !Array.isArray(detData.aaData)) {
                            return { ok: false, record: null };
                        }

                        const poNumber = String(header.CustomerPONo || '').trim();
                        const dueDate = addDaysToDateString(txnDate, VIELE_DUE_DAYS);

                        const rawLines: any[] = detData.aaData;
                        const lineItems: VieleProductLineItem[] = rawLines
                            .map((lr: any) => {
                                const productId = cleanClearNineHtml(lr[9] || lr[0]);
                                const productUpper = productId.toUpperCase();
                                const productName = cleanClearNineHtml(lr[1]);
                                const quantity = Number(cleanClearNineHtml(lr[2])) || 0;
                                const unitPrice = parseClearNineMoney(lr[4]);
                                const lineTotal = parseClearNineMoney(lr[5]);
                                return {
                                    productId,
                                    productName,
                                    quantity,
                                    unitPrice,
                                    totalAmount: lineTotal,
                                    isSoda: isVieleSoda(productUpper),
                                    isChemical: isVieleChemical(productUpper),
                                    isBleach: productUpper === '3BLEA'
                                };
                            })
                            .filter((li) => li.totalAmount !== 0 || li.quantity !== 0);

                        const { category, expenseSplits } = classifyVieleInvoiceLines({
                            totalAmount,
                            poNumber,
                            lineItems
                        });

                        const rec: VieleWholesailInvoiceRecord = {
                            wholesailUuid: `clearnine_${storeId}_${invNo}`,
                            documentId: `${invNo}-IN`,
                            docNumber: invNo,
                            poNumber,
                            txnDate,
                            dueDate,
                            subtotalAmount: Number(subtotalAmount.toFixed(2)),
                            taxAmount: Number(taxAmount.toFixed(2)),
                            totalAmount,
                            outstandingAmount: totalAmount,
                            wholesailStatus: 'UNPAID',
                            overdue: false,
                            source: 'CLEARNINE',
                            storeId: qbMapping.storeId,
                            storeName: qbMapping.storeName,
                            sageCustomerCode: storeInfo.sageCustomerCode,
                            departmentId: qbMapping.qbDepartmentId,
                            departmentName: qbMapping.qbDepartmentName,
                            classId: qbMapping.qbClassId,
                            className: qbMapping.qbClassName,
                            category,
                            expenseSplits,
                            lineItems,
                            hasBill: false
                        };
                        return { ok: true, record: rec };
                    } catch {
                        return { ok: false, record: null };
                    }
                };

                // Descargar documentos conocidos faltantes en caché (concurrencia estricta <= 3 por tienda)
                const knownBatchSize = 3;
                const confirmedAbsentKnownDocs = new Set<string>();
                for (let i = 0; i < knownDocsToFetch.length; i += knownBatchSize) {
                    if (Date.now() - syncStartMs > maxBudgetMs) break;
                    const batch = knownDocsToFetch.slice(i, i + knownBatchSize);
                    const batchResults = await Promise.all(
                        batch.map(async ([invNo, fallbackDate]) => {
                            const res = await fetchClearNineRecord(invNo, fallbackDate);
                            return { invNo, ...res };
                        })
                    );
                    for (const r of batchResults) {
                        if (r.record) {
                            storeRecordsMap.set(r.record.docNumber, r.record);
                        } else if (r.ok) {
                            confirmedAbsentKnownDocs.add(r.invNo);
                        }
                    }
                }

                // Preservar cualquier registro existente en caché cuya descarga falló (ok: false) o quedó pendiente por presupuesto de tiempo
                for (const [invNo] of knownDocsToFetch) {
                    if (storeRecordsMap.has(invNo) || confirmedAbsentKnownDocs.has(invNo)) continue;
                    const prev = existingByDoc.get(invNo);
                    if (prev && prev.totalAmount > 0 && (!prev.txnDate || prev.txnDate >= preserveMinDate)) {
                        if (Array.isArray(prev.lineItems) && prev.lineItems.length > 0) {
                            const freshLines = refreshLineItemCatalogFlags(prev.lineItems);
                            const { category, expenseSplits } = classifyVieleInvoiceLines({
                                totalAmount: prev.totalAmount,
                                poNumber: prev.poNumber,
                                lineItems: freshLines
                            });
                            storeRecordsMap.set(invNo, {
                                ...prev,
                                lineItems: freshLines,
                                category,
                                expenseSplits
                            });
                        } else {
                            storeRecordsMap.set(invNo, prev);
                        }
                    }
                }

                // Ejecutar sondas 50xxxxx no escaneadas previamente y actualizar watermark seguro (concurrencia estricta <= 3 por tienda)
                const newlyScannedConfirmedNums: number[] = [];
                const probeBatchSize = 3;
                for (let i = 0; i < probesToRun.length; i += probeBatchSize) {
                    if (Date.now() - syncStartMs > maxBudgetMs) break;
                    const batch = probesToRun.slice(i, i + probeBatchSize);
                    const batchResults = await Promise.all(
                        batch.map(async (num) => {
                            const res = await fetchClearNineRecord(String(num), '');
                            return { num, ...res };
                        })
                    );
                    for (const item of batchResults) {
                        if (item.record) {
                            storeRecordsMap.set(item.record.docNumber, item.record);
                            newlyScannedConfirmedNums.push(item.num);
                            if (item.num > maxKnown50xNum) maxKnown50xNum = item.num;
                            if (
                                item.record.txnDate &&
                                item.record.txnDate <= threeDaysAgoIso &&
                                item.num > maxClosed50xNum
                            ) {
                                maxClosed50xNum = item.num;
                            }
                            // Si descubrimos un 50xxxxx de una semana nueva sin ancla, registrarlo manteniendo orden descendente estricto
                            const alreadyHasCluster = weeklyAnchors.some((w) => Math.abs(w.docNum - item.num) <= 220);
                            if (!alreadyHasCluster && item.record.txnDate >= effectiveMinDate) {
                                weeklyAnchors.push({ docNum: item.num, txnDate: item.record.txnDate });
                                weeklyAnchors.sort((a, b) => b.docNum - a.docNum);
                            }
                        } else if (item.ok) {
                            // Solo cerrar en watermark números <= maxClosed50xNum (txnDate <= threeDaysAgoIso) o de anclas con >= 3 días
                            const anchorForNum = weeklyAnchors.find(
                                (a) =>
                                    item.num >= a.docNum - ANCHOR_LOOKBACK_NUMS &&
                                    item.num <= a.docNum + ANCHOR_LOOKAHEAD_NUMS
                            );
                            const isClosedPast =
                                (maxClosed50xNum > 0 && item.num <= maxClosed50xNum) ||
                                Boolean(anchorForNum && anchorForNum.txnDate <= threeDaysAgoIso);
                            if (isClosedPast) {
                                newlyScannedConfirmedNums.push(item.num);
                            }
                        }
                    }
                }

                if (newlyScannedConfirmedNums.length > 0) {
                    const mergedRanges = mergeNumericRanges([
                        ...existingWatermarks,
                        ...numbersToRanges(newlyScannedConfirmedNums)
                    ]);
                    // Recortar rangos muy antiguos (> 18,000 números atrás, >= 65 días) para mantener JSON liviano sin re-escanear ventana activa
                    const pruneFloor = maxKnown50xNum > 0 ? maxKnown50xNum - WATERMARK_PRUNE_SPAN : 0;
                    const compactRanges = mergedRanges.filter(([, end]) => end >= pruneFloor);
                    updatedWatermarks[String(storeId)] = {
                        scannedRanges: compactRanges,
                        updatedAt: new Date().toISOString()
                    };
                }

                const mergedList = Array.from(storeRecordsMap.values()).sort((a, b) => {
                    const cmp = b.txnDate.localeCompare(a.txnDate);
                    if (cmp !== 0) return cmp;
                    return b.docNumber.localeCompare(a.docNumber);
                });

                allStoresCache[String(storeId)] = mergedList;
            })
        );
    }

    const fallbackExpiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
    const nowIso = new Date().toISOString();

    // Persistir caché de facturas y watermarks de escaneo 50xxxxx (verificando { error } en cada operación)
    const { data: existingRows, error: existingRowsErr } = await supabaseAdmin
        .from('integrations')
        .select('id, service_name, expires_at, updated_at')
        .in('service_name', [VIELE_CACHE_SERVICE_NAME, VIELE_SCAN_WATERMARKS_SERVICE])
        .order('updated_at', { ascending: false });

    if (existingRowsErr) {
        throw new Error(`Error consultando filas de caché Viele en Supabase: ${existingRowsErr.message}`);
    }

    const existingCacheRow = existingRows?.find((r: any) => r.service_name === VIELE_CACHE_SERVICE_NAME);
    const existingWmRow = existingRows?.find((r: any) => r.service_name === VIELE_SCAN_WATERMARKS_SERVICE);

    if (existingCacheRow?.id) {
        const { error: cacheUpdErr } = await supabaseAdmin
            .from('integrations')
            .update({
                realm_id: 'all_15_stores',
                access_token: JSON.stringify(allStoresCache),
                refresh_token: 'CLEARNINE_BATCH_SYNC',
                token_type: 'CLEARNINE_SYNC',
                expires_at: existingCacheRow.expires_at || fallbackExpiresAt,
                updated_at: nowIso
            })
            .eq('id', existingCacheRow.id);
        if (cacheUpdErr) {
            throw new Error(`Error actualizando caché de facturas Viele en Supabase: ${cacheUpdErr.message}`);
        }
    } else {
        const { error: cacheInsErr } = await supabaseAdmin.from('integrations').insert({
            service_name: VIELE_CACHE_SERVICE_NAME,
            realm_id: 'all_15_stores',
            access_token: JSON.stringify(allStoresCache),
            refresh_token: 'CLEARNINE_BATCH_SYNC',
            token_type: 'CLEARNINE_SYNC',
            expires_at: fallbackExpiresAt,
            updated_at: nowIso
        });
        if (cacheInsErr) {
            throw new Error(`Error insertando caché de facturas Viele en Supabase: ${cacheInsErr.message}`);
        }
    }

    if (Object.keys(updatedWatermarks).length > 0) {
        if (existingWmRow?.id) {
            const { error: wmUpdErr } = await supabaseAdmin
                .from('integrations')
                .update({
                    realm_id: 'all_15_stores',
                    access_token: JSON.stringify(updatedWatermarks),
                    refresh_token: 'SCAN_WATERMARKS_V2',
                    token_type: 'CLEARNINE_WATERMARKS',
                    expires_at: existingWmRow.expires_at || fallbackExpiresAt,
                    updated_at: nowIso
                })
                .eq('id', existingWmRow.id);
            if (wmUpdErr) {
                throw new Error(`Error actualizando watermarks Viele en Supabase: ${wmUpdErr.message}`);
            }
        } else {
            const { error: wmInsErr } = await supabaseAdmin.from('integrations').insert({
                service_name: VIELE_SCAN_WATERMARKS_SERVICE,
                realm_id: 'all_15_stores',
                access_token: JSON.stringify(updatedWatermarks),
                refresh_token: 'SCAN_WATERMARKS_V2',
                token_type: 'CLEARNINE_WATERMARKS',
                expires_at: fallbackExpiresAt,
                updated_at: nowIso
            });
            if (wmInsErr) {
                throw new Error(`Error insertando watermarks Viele en Supabase: ${wmInsErr.message}`);
            }
        }
    }

    return allStoresCache;
}

/**
 * Consulta todos los Bills de Viele & Sons (`VendorRef = '1'`) en QuickBooks Online.
 */
export async function fetchExistingVieleQuickBooksBills(qbo: any, startDate?: string): Promise<any[]> {
    const criteria: any[] = [
        { field: 'VendorRef', value: VIELE_VENDOR_ID, operator: '=' },
        { field: 'limit', value: 1000 }
    ];
    if (startDate) {
        // Restar 15 días de margen por si la fecha del Bill varía ligeramente
        const safeStart = addDaysToDateString(startDate, -15);
        criteria.push({ field: 'TxnDate', value: safeStart, operator: '>=' });
    }

    return withQboTimeout(
        new Promise<any[]>((resolve, reject) => {
            qbo.findBills(criteria, (err: any, data: any) => {
                if (err) return reject(err);
                resolve(data?.QueryResponse?.Bill || []);
            });
        }),
        'findBills(Viele)'
    );
}

/**
 * Obtiene las facturas de Viele & Sons desde Wholesail y las cruza contra los Bills existentes en QuickBooks Online.
 */
export async function fetchVieleWholesailInvoicesWithBillStatus(filters?: {
    startDate?: string;
    endDate?: string;
    storeId?: string;
    status?: 'all' | 'pending' | 'created';
    category?: 'all' | VieleInvoiceCategory;
    refresh?: boolean;
}): Promise<{
    records: VieleWholesailInvoiceRecord[];
    storeStatuses: WholesailStoreConnectionStatus[];
    syncWarning?: string;
}> {
    let syncWarning: string | undefined;
    if (filters?.refresh) {
        try {
            const targetSid =
                filters?.storeId && filters.storeId !== 'all' ? Number(filters.storeId) : undefined;
            const defaultMinDate = addDaysToDateString(getTodayIsoLosAngeles(), -CACHE_RETENTION_DAYS);
            await syncAllVieleStoresFromClearNine(filters?.startDate || defaultMinDate, targetSid, false, {
                maxBudgetMs: 42_000,
                maxProbesPerStore: targetSid ? 450 : 120,
                deepGapScan: Boolean(targetSid)
            });
        } catch (err: any) {
            console.error('[VieleWholesail] Error during live ClearNine refresh:', err);
            syncWarning = err instanceof Error ? err.message : 'No se pudo completar la sincronización con ClearNine.';
        }
    }

    const { connectionsByStoreId, cachedInvoicesByStoreId, storeStatuses } = await getWholesailStoreConnections();

    // Determinar qué tiendas conectadas (con token vigente, no expirado) consultar en Wholesail
    const nowMs = Date.now();
    const isConnActive = (conn: StoredWholesailConnection) =>
        !conn.expiresAt || new Date(conn.expiresAt).getTime() > nowMs;

    const targetConnections: StoredWholesailConnection[] = [];
    if (filters?.storeId && filters.storeId !== 'all') {
        const sid = Number(filters.storeId);
        const conn = connectionsByStoreId.get(sid);
        if (conn && isConnActive(conn)) targetConnections.push(conn);
    } else {
        for (const conn of connectionsByStoreId.values()) {
            if (isConnActive(conn)) targetConnections.push(conn);
        }
    }

    // Combinar facturas sincronizadas de las 15 tiendas (cachedInvoicesByStoreId) + facturas vivas de Wholesail
    const cachedArrays: VieleWholesailInvoiceRecord[][] = [];
    for (const [sid, cachedList] of cachedInvoicesByStoreId.entries()) {
        if (filters?.storeId && filters.storeId !== 'all' && String(sid) !== filters.storeId) continue;
        const filteredCached = cachedList
            .filter((r) => {
                if (filters?.startDate && r.txnDate < filters.startDate) return false;
                if (filters?.endDate && r.txnDate > filters.endDate) return false;
                return true;
            })
            .map((r) => {
                const hasLines = Array.isArray(r.lineItems) && r.lineItems.length > 0;
                const freshLines = hasLines ? refreshLineItemCatalogFlags(r.lineItems) : r.lineItems;
                const reclass = hasLines
                    ? classifyVieleInvoiceLines({
                          totalAmount: r.totalAmount,
                          poNumber: r.poNumber,
                          lineItems: freshLines
                      })
                    : { category: r.category, expenseSplits: r.expenseSplits };
                return {
                    ...r,
                    lineItems: freshLines,
                    category: reclass.category,
                    expenseSplits: reclass.expenseSplits,
                    hasBill: false,
                    bill: undefined
                };
            });
        cachedArrays.push(filteredCached);
    }

    // Ejecutar en paralelo la consulta a Wholesail (concurrencia <= 3) y la consulta a QuickBooks Online
    const fetchWholesailBounded = async (): Promise<VieleWholesailInvoiceRecord[][]> => {
        const out: VieleWholesailInvoiceRecord[][] = [];
        for (let i = 0; i < targetConnections.length; i += 3) {
            const batch = targetConnections.slice(i, i + 3);
            const batchRes = await Promise.all(
                batch.map((conn) => fetchStoreInvoicesFromWholesail(conn, filters?.startDate, filters?.endDate))
            );
            out.push(...batchRes);
        }
        return out;
    };

    const [wholesailArrays, qbo] = await Promise.all([
        fetchWholesailBounded(),
        getQuickBooksClient()
    ]);

    const qbBills = await fetchExistingVieleQuickBooksBills(qbo, filters?.startDate);

    // Indexar Bills de QBO por DocNumber normalizado
    const billsByDocNumber = new Map<string, any>();
    for (const bill of qbBills) {
        if (bill.DocNumber) {
            const norm = normalizeVieleDocNumber(String(bill.DocNumber));
            billsByDocNumber.set(norm, bill);
            billsByDocNumber.set(String(bill.DocNumber).trim(), bill);
        }
    }

    const recordsMap = new Map<string, VieleWholesailInvoiceRecord>();
    const matchedDocNumbers = new Set<string>();

    const allSourceArrays = [...cachedArrays, ...wholesailArrays];
    for (const arr of allSourceArrays) {
        for (const rec of arr) {
            const matchedBill = billsByDocNumber.get(rec.docNumber) || billsByDocNumber.get(rec.documentId);
            if (matchedBill) {
                matchedDocNumbers.add(rec.docNumber);
                const qbLines: VieleExpenseLineSplit[] = (matchedBill.Line || [])
                    .filter((l: any) => l.DetailType === 'AccountBasedExpenseLineDetail')
                    .map((l: any) => ({
                        accountId: String(l.AccountBasedExpenseLineDetail?.AccountRef?.value || ''),
                        accountName: String(l.AccountBasedExpenseLineDetail?.AccountRef?.name || ''),
                        amount: Number(Number(l.Amount || 0).toFixed(2)),
                        description: l.Description ? String(l.Description) : undefined
                    }));

                rec.hasBill = true;
                rec.bill = {
                    billId: String(matchedBill.Id),
                    docNumber: String(matchedBill.DocNumber || rec.docNumber),
                    txnDate: String(matchedBill.TxnDate || rec.txnDate),
                    dueDate: String(matchedBill.DueDate || rec.dueDate),
                    totalAmount: Number(matchedBill.TotalAmt || 0),
                    balance: Number(matchedBill.Balance ?? 0),
                    createdAt: matchedBill.MetaData?.CreateTime,
                    vendorName: matchedBill.VendorRef?.name || VIELE_VENDOR_NAME,
                    departmentName: matchedBill.DepartmentRef?.name || rec.departmentName,
                    lines: qbLines
                };
            }
            recordsMap.set(`${rec.storeId}_${rec.docNumber}`, rec);
        }
    }

    // Incluir Bills históricos ya creados en QBO (VendorRef = '1') de sucursales que aún no tengan su link de Wholesail activo
    const mappingByDeptId = new Map<string, StoreQBMappings>();
    for (const m of Object.values(STORE_QB_MAPPINGS)) {
        mappingByDeptId.set(m.qbDepartmentId, m);
    }

    for (const bill of qbBills) {
        const docNumber = normalizeVieleDocNumber(String(bill.DocNumber || ''));
        if (!docNumber || matchedDocNumbers.has(docNumber)) continue;

        const txnDate = String(bill.TxnDate || '').trim();
        if (!txnDate) continue;
        if (filters?.startDate && txnDate < filters.startDate) continue;
        if (filters?.endDate && txnDate > filters.endDate) continue;

        const deptId = String(bill.DepartmentRef?.value || '');
        const qbMapping = mappingByDeptId.get(deptId);
        if (!qbMapping) continue;

        const storeInfo = VIELE_PUBLIC_STORES[Number(qbMapping.storeId)];
        const qbLines: VieleExpenseLineSplit[] = (bill.Line || [])
            .filter((l: any) => l.DetailType === 'AccountBasedExpenseLineDetail')
            .map((l: any) => ({
                accountId: String(l.AccountBasedExpenseLineDetail?.AccountRef?.value || ''),
                accountName: String(l.AccountBasedExpenseLineDetail?.AccountRef?.name || ''),
                amount: Number(Number(l.Amount || 0).toFixed(2)),
                description: l.Description ? String(l.Description) : undefined
            }));

        const hasBeverages = qbLines.some((l) => l.accountId === VIELE_GL_ACCOUNTS.BEVERAGES.id);
        const hasSupplies = qbLines.some((l) => l.accountId === VIELE_GL_ACCOUNTS.RESTAURANT_SUPPLIES.id);
        const hasJanitorial = qbLines.some((l) => l.accountId === VIELE_GL_ACCOUNTS.JANITORIAL_SUPPLIES.id);

        let category: VieleInvoiceCategory = 'SUPPLIES';
        if (hasBeverages) category = 'SODAS';
        else if (hasSupplies && hasJanitorial) category = 'SUPPLIES_SPLIT';
        else if (hasJanitorial) category = 'CHEMICALS';

        const totalAmount = Number(Number(bill.TotalAmt || 0).toFixed(2));
        const balance = Number(Number(bill.Balance ?? 0).toFixed(2));
        const dueDate = String(bill.DueDate || addDaysToDateString(txnDate, VIELE_DUE_DAYS));

        recordsMap.set(`${qbMapping.storeId}_${docNumber}`, {
            wholesailUuid: `qbo_${bill.Id}`,
            documentId: `${docNumber}-IN`,
            docNumber,
            poNumber: category === 'CHEMICALS' ? 'CHEMICAL' : '',
            txnDate,
            dueDate,
            subtotalAmount: totalAmount,
            taxAmount: 0,
            totalAmount,
            outstandingAmount: balance,
            wholesailStatus: balance <= 0 ? 'PAID' : 'UNPAID',
            overdue: false,
            source: 'QBO',
            storeId: qbMapping.storeId,
            storeName: qbMapping.storeName,
            sageCustomerCode: storeInfo?.sageCustomerCode || '',
            departmentId: qbMapping.qbDepartmentId,
            departmentName: qbMapping.qbDepartmentName,
            classId: qbMapping.qbClassId,
            className: qbMapping.qbClassName,
            category,
            expenseSplits: qbLines,
            lineItems: [],
            hasBill: true,
            bill: {
                billId: String(bill.Id),
                docNumber,
                txnDate,
                dueDate,
                totalAmount,
                balance,
                createdAt: bill.MetaData?.CreateTime,
                vendorName: bill.VendorRef?.name || VIELE_VENDOR_NAME,
                departmentName: bill.DepartmentRef?.name || qbMapping.qbDepartmentName,
                lines: qbLines
            }
        });
    }

    let results = Array.from(recordsMap.values());

    // Aplicar filtros adicionales
    if (filters?.storeId && filters.storeId !== 'all') {
        results = results.filter((r) => r.storeId === filters.storeId);
    }
    if (filters?.category && filters.category !== 'all') {
        results = results.filter((r) => r.category === filters.category);
    }
    if (filters?.status === 'pending') {
        results = results.filter((r) => !r.hasBill);
    } else if (filters?.status === 'created') {
        results = results.filter((r) => r.hasBill);
    }

    // Ordenar por fecha descendente y luego por número de documento descendente
    results.sort((a, b) => {
        const cmpDate = b.txnDate.localeCompare(a.txnDate);
        if (cmpDate !== 0) return cmpDate;
        return b.docNumber.localeCompare(a.docNumber);
    });

    return syncWarning ? { records: results, storeStatuses, syncWarning } : { records: results, storeStatuses };
}

export interface CreateVieleBillInput {
    docNumber: string;
    txnDate: string;
    totalAmount: number;
    storeId: string;
    poNumber?: string;
    expenseSplits: VieleExpenseLineSplit[];
}

export interface CreateVieleBillResult {
    docNumber: string;
    success: boolean;
    alreadyExisted?: boolean;
    billId?: string;
    txnDate?: string;
    dueDate?: string;
    totalAmount?: number;
    storeName?: string;
    departmentName?: string;
    className?: string;
    expenseSplits?: VieleExpenseLineSplit[];
    error?: string;
}

/**
 * Crea un Bill en QuickBooks Online para una factura de Viele & Sons (`VendorRef = '1'`)
 * con verificación de idempotencia anti-duplicados y soporte de líneas divididas (ej. `3BLEA`).
 */
export async function createQuickBooksBillForVieleInvoice(
    input: CreateVieleBillInput,
    qboClient?: any
): Promise<CreateVieleBillResult> {
    const docNumber = normalizeVieleDocNumber(input.docNumber);
    const txnDate = String(input.txnDate || '').trim();
    const rawTotal = Number(input.totalAmount);
    const totalAmount = Number(rawTotal.toFixed(2));

    if (!docNumber) {
        return { docNumber: '', success: false, error: 'Missing DocNumber' };
    }
    if (!isValidIsoCalendarDate(txnDate)) {
        return { docNumber, success: false, error: `Invalid TxnDate: ${txnDate}` };
    }
    if (!Number.isFinite(rawTotal) || !Number.isFinite(totalAmount) || totalAmount <= 0) {
        return { docNumber, success: false, error: `Invalid TotalAmount: ${input.totalAmount}` };
    }

    const cleanStoreId = String(input.storeId || '').trim();
    const mapping = Object.prototype.hasOwnProperty.call(STORE_QB_MAPPINGS_BY_STORE_ID, cleanStoreId)
        ? STORE_QB_MAPPINGS_BY_STORE_ID[cleanStoreId]
        : undefined;
    if (!mapping) {
        return {
            docNumber,
            success: false,
            error: `Could not map storeId "${input.storeId}" to a QuickBooks Location/Class.`
        };
    }

    const rawSplits =
        Array.isArray(input.expenseSplits) && input.expenseSplits.length > 0
            ? input.expenseSplits
            : [
                  {
                      accountId: VIELE_GL_ACCOUNTS.RESTAURANT_SUPPLIES.id,
                      accountName: VIELE_GL_ACCOUNTS.RESTAURANT_SUPPLIES.name,
                      amount: totalAmount
                  }
              ];

    const splits: VieleExpenseLineSplit[] = [];
    let splitsCents = 0;
    for (const s of rawSplits) {
        const accountId = String(s?.accountId || '').trim();
        if (!ALLOWED_VIELE_ACCOUNT_IDS.has(accountId)) {
            return {
                docNumber,
                success: false,
                error: `Invalid GL accountId "${accountId}". Allowed Viele GL accounts: 103, 22, 79.`
            };
        }
        const rawSplitAmt = Number(s?.amount);
        const splitAmt = Number(rawSplitAmt.toFixed(2));
        if (!Number.isFinite(rawSplitAmt) || !Number.isFinite(splitAmt) || splitAmt <= 0) {
            return {
                docNumber,
                success: false,
                error: `Invalid split amount "${s?.amount}" for account ${accountId}. Must be finite and > 0.`
            };
        }
        splitsCents += Math.round(splitAmt * 100);
        splits.push({
            accountId,
            accountName: VIELE_ACCOUNT_NAME_BY_ID[accountId] || String(s.accountName || ''),
            amount: splitAmt,
            description: s.description
        });
    }

    const totalCents = Math.round(totalAmount * 100);
    const splitsSum = Number((splitsCents / 100).toFixed(2));
    if (splitsCents !== totalCents) {
        return {
            docNumber,
            success: false,
            error: `Line split sum ($${splitsSum.toFixed(2)}) does not match invoice total ($${totalAmount.toFixed(2)}).`
        };
    }

    if (inFlightVieleBills.has(docNumber)) {
        return {
            docNumber,
            success: false,
            error: `El Bill #${docNumber} ya se está creando en este momento. Espera unos segundos.`
        };
    }

    inFlightVieleBills.add(docNumber);
    try {
        const qbo = qboClient || (await getQuickBooksClient());

        // 1. Verificar en QBO si ya existe un Bill con este DocNumber (o con sufijo '-IN') para Viele & Sons (VendorRef = '1')
        const existingBills = await withQboTimeout(
            new Promise<any[]>((resolve, reject) => {
                (qbo as any).findBills(
                    [
                        { field: 'VendorRef', value: VIELE_VENDOR_ID, operator: '=' },
                        { field: 'DocNumber', value: [docNumber, `${docNumber}-IN`], operator: 'IN' }
                    ],
                    (err: any, data: any) => {
                        if (err) return reject(err);
                        resolve(data?.QueryResponse?.Bill || []);
                    }
                );
            }),
            `findBills(${docNumber})`
        );

        if (existingBills.length > 0) {
            const existing = existingBills[0];
            return {
                docNumber,
                success: true,
                alreadyExisted: true,
                billId: String(existing.Id),
                txnDate: existing.TxnDate,
                dueDate: existing.DueDate,
                totalAmount: Number(existing.TotalAmt || totalAmount),
                storeName: mapping.storeName,
                departmentName: existing.DepartmentRef?.name || mapping.qbDepartmentName,
                className: mapping.qbClassName,
                expenseSplits: splits
            };
        }

        // 2. Calcular DueDate = TxnDate + 60 días (Net 60)
        const dueDate = addDaysToDateString(txnDate, VIELE_DUE_DAYS);
        const poSuffix = input.poNumber ? ` (PO: ${input.poNumber})` : '';

        // 3. Construir el payload exacto para QBO Bill
        const billPayload = {
            VendorRef: {
                value: VIELE_VENDOR_ID,
                name: VIELE_VENDOR_NAME
            },
            APAccountRef: {
                value: AP_ACCOUNT_ID,
                name: 'Accounts Payable'
            },
            SalesTermRef: {
                value: VIELE_SALES_TERM_ID
            },
            DepartmentRef: {
                value: mapping.qbDepartmentId,
                name: mapping.qbDepartmentName
            },
            TxnDate: txnDate,
            DueDate: dueDate,
            DocNumber: docNumber,
            PrivateNote: `Auto-generated from Viele & Sons Wholesail Invoice #${docNumber} (${mapping.storeName})${poSuffix}`,
            Line: splits.map((split) => ({
                Description:
                    split.description || `Viele & Sons Invoice #${docNumber}${poSuffix} - ${mapping.storeName}`,
                Amount: Number(Number(split.amount).toFixed(2)),
                DetailType: 'AccountBasedExpenseLineDetail',
                AccountBasedExpenseLineDetail: {
                    AccountRef: {
                        value: split.accountId,
                        name: split.accountName
                    },
                    ClassRef: {
                        value: mapping.qbClassId,
                        name: mapping.qbClassName
                    },
                    BillableStatus: 'NotBillable',
                    TaxCodeRef: {
                        value: 'NON'
                    }
                }
            }))
        };

        const createdBill = await withQboTimeout(
            new Promise<any>((resolve, reject) => {
                (qbo as any).createBill(billPayload, (err: any, bill: any) => {
                    if (err) return reject(err);
                    resolve(bill);
                });
            }),
            `createBill(${docNumber})`
        );

        return {
            docNumber,
            success: true,
            alreadyExisted: false,
            billId: String(createdBill.Id),
            txnDate: createdBill.TxnDate,
            dueDate: createdBill.DueDate,
            totalAmount: Number(createdBill.TotalAmt || totalAmount),
            storeName: mapping.storeName,
            departmentName: mapping.qbDepartmentName,
            className: mapping.qbClassName,
            expenseSplits: splits
        };
    } finally {
        inFlightVieleBills.delete(docNumber);
    }
}

/**
 * Crea múltiples Bills de Viele & Sons en lote de forma secuencial y segura.
 */
export async function createQuickBooksBillsForVieleBatch(
    invoices: CreateVieleBillInput[]
): Promise<CreateVieleBillResult[]> {
    const qbo = await getQuickBooksClient();
    const results: CreateVieleBillResult[] = [];

    for (const inv of invoices) {
        try {
            const res = await createQuickBooksBillForVieleInvoice(inv, qbo);
            results.push(res);
        } catch (err: any) {
            results.push({
                docNumber: inv.docNumber,
                success: false,
                error: extractQboErrorMessage(err)
            });
        }
    }

    return results;
}

export { STORE_QB_MAPPINGS };
