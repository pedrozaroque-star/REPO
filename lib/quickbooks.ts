/**
 * @module lib/quickbooks
 * @description Cliente OAuth 2.0 e integración oficial con Intuit QuickBooks Online para Tacos Gavilan
 * y utilidades criptográficas HMAC-SHA256 para proteger el flujo OAuth (`state` + cookie `qb_oauth_nonce`).
 *
 * @businessRules
 * - En producción almacena credenciales de Tacos Gavilan en `public.integrations` (`service_name = 'quickbooks'`).
 * - Las empresas de Contabilidad Externa utilizan filas aisladas (`quickbooks_ext_<realmId>`) y `external_accounting_companies.metadata.qbo_oauth`.
 * - Todo flujo OAuth (`/auth` -> `/callback`) firma criptográficamente `state` con HMAC-SHA256 y valida nonce HttpOnly (`15 min` TTL).
 *
 * @dataFlow
 * - `signQuickBooksOAuthState` -> Intuit `/authorize` -> `/api/integrations/quickbooks/callback` -> `verifyQuickBooksOAuthState`.
 *
 * @notes
 * - 2026-11-12 (Wave P0 Security): Agregada firma HMAC-SHA256 (`timingSafeEqual`) y sanitización HTML/JS para impedir CSRF/token-overwrite.
 * - 2026-12-01 (Anti-Race Refresh OAuth): Agregado buffer preventivo de 90s, deduplicación single-flight en RAM (`qbRefreshInflight`), cliente OAuth dedicado por refresco y recuperación cross-container ante `invalid_grant` releyendo el token rotado por otro worker en `public.integrations`.
 */

import crypto from 'crypto';
import OAuthClient from 'intuit-oauth';
import QuickBooks from 'node-quickbooks';
import { createClient } from '@supabase/supabase-js';
import fs from 'fs';
import path from 'path';

export const QB_OAUTH_NONCE_COOKIE = 'qb_oauth_nonce';

export interface SignedQbOAuthState {
    m: 'init' | 'external' | 'external_all' | 'diagnose';
    r: string;
    n: string;
    u: string;
    exp: number;
}

function getOAuthStateSecret(): string {
    const secret =
        process.env.SUPABASE_JWT_SECRET ||
        process.env.JWT_SECRET ||
        process.env.QUICKBOOKS_CLIENT_SECRET ||
        '';
    if (!secret.trim()) {
        throw new Error('Missing server secret for QuickBooks OAuth state signing');
    }
    return secret.trim().replace(/^"(.*)"$/, '$1');
}

export function signQuickBooksOAuthState(params: {
    mode: 'init' | 'external' | 'external_all' | 'diagnose';
    targetRealmId?: string;
    userId: string;
    nonce?: string;
    ttlMs?: number;
}): { state: string; nonce: string } {
    const nonce = params.nonce || crypto.randomBytes(16).toString('hex');
    const payloadObj: SignedQbOAuthState = {
        m: params.mode,
        r: String(params.targetRealmId || '').trim(),
        n: nonce,
        u: String(params.userId || '').trim(),
        exp: Date.now() + (params.ttlMs ?? 15 * 60 * 1000),
    };
    const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
    const sigB64 = crypto
        .createHmac('sha256', getOAuthStateSecret())
        .update(payloadB64)
        .digest('base64url');
    return {
        state: `${payloadB64}.${sigB64}`,
        nonce,
    };
}

export function verifyQuickBooksOAuthState(
    rawState: string | null | undefined,
    expectedCookieNonce: string | null | undefined
): SignedQbOAuthState | null {
    try {
        if (!rawState || !expectedCookieNonce) return null;
        const parts = rawState.split('.');
        if (parts.length !== 2) return null;
        const [payloadB64, sigB64] = parts;
        if (!payloadB64 || !sigB64) return null;

        const expectedSig = crypto
            .createHmac('sha256', getOAuthStateSecret())
            .update(payloadB64)
            .digest('base64url');

        const a = Buffer.from(sigB64, 'utf8');
        const b = Buffer.from(expectedSig, 'utf8');
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
            return null;
        }

        const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as SignedQbOAuthState;
        if (!parsed || typeof parsed !== 'object') return null;
        if (!parsed.exp || Date.now() > Number(parsed.exp)) return null;

        const nonceA = Buffer.from(String(parsed.n || ''), 'utf8');
        const nonceB = Buffer.from(String(expectedCookieNonce || ''), 'utf8');
        if (nonceA.length === 0 || nonceA.length !== nonceB.length || !crypto.timingSafeEqual(nonceA, nonceB)) {
            return null;
        }
        return parsed;
    } catch {
        return null;
    }
}

export function escapeQbHtml(input: unknown): string {
    return String(input ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function safeInlineJson(input: unknown): string {
    return JSON.stringify(input).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

// Initialize Supabase client
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

export function getSanitizedRedirectUri(): string {
    const raw = process.env.QUICKBOOKS_REDIRECT_URI || '';
    return raw.trim().replace(/\/+$/, '');
}

export function getAuthClient(): OAuthClient {
    return new OAuthClient({
        clientId: process.env.QUICKBOOKS_CLIENT_ID!,
        clientSecret: process.env.QUICKBOOKS_CLIENT_SECRET!,
        environment: process.env.QUICKBOOKS_ENVIRONMENT || 'sandbox',
        redirectUri: getSanitizedRedirectUri(),
    });
}

export const authClient = getAuthClient();

const SANDBOX_TOKEN_FILE = path.join(process.cwd(), '.sandbox_tokens.json');

export function getLocalSandboxIntegration() {
    if (!fs.existsSync(SANDBOX_TOKEN_FILE)) {
        return null;
    }
    try {
        const data = fs.readFileSync(SANDBOX_TOKEN_FILE, 'utf8');
        return JSON.parse(data);
    } catch (e) {
        return null;
    }
}

export function saveLocalSandboxIntegration(tokens: any, realmId: string) {
    const data = {
        service_name: 'quickbooks',
        realm_id: realmId,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        token_type: tokens.token_type || 'Bearer',
        expires_at: new Date(Date.now() + tokens.expires_in * 1000).toISOString(),
        updated_at: new Date().toISOString()
    };
    fs.writeFileSync(SANDBOX_TOKEN_FILE, JSON.stringify(data, null, 2), 'utf8');
    return data;
}

const QB_INTEGRATION_COLUMNS =
    'id, service_name, realm_id, access_token, refresh_token, token_type, expires_at, updated_at';
const QB_REFRESH_BUFFER_MS = 90_000; // Renovar proactivamente 90s antes del vencimiento real
const qbRefreshInflight = new Map<string, Promise<QuickBooksIntegrationRecord>>();

export interface QuickBooksIntegrationRecord {
    id?: string | number;
    service_name?: string;
    realm_id: string;
    access_token: string;
    refresh_token: string;
    token_type?: string;
    expires_at: string;
    updated_at?: string;
}

export interface RefreshQbDeps {
    readLatestIntegration: () => Promise<QuickBooksIntegrationRecord | null>;
    callIntuitRefresh: (refreshToken: string) => Promise<{
        access_token: string;
        refresh_token?: string;
        token_type?: string;
        expires_in?: number;
    }>;
    saveRefreshedIntegration: (
        previous: QuickBooksIntegrationRecord,
        next: QuickBooksIntegrationRecord
    ) => Promise<QuickBooksIntegrationRecord>;
    sleepMs?: (ms: number) => Promise<void>;
    nowMs?: () => number;
}

function isTokenSafelyFresh(record: QuickBooksIntegrationRecord | null | undefined, nowMs: number, minBufferMs: number): boolean {
    if (!record?.access_token || !record?.expires_at) return false;
    const expMs = new Date(record.expires_at).getTime();
    return Number.isFinite(expMs) && expMs > nowMs + minBufferMs;
}

/**
 * Refresca el token OAuth 2.0 de QuickBooks con doble blindaje anti-condición de carrera:
 * 1) Deduplicación single-flight en RAM (`qbRefreshInflight`) para peticiones paralelas dentro del mismo contenedor serverless.
 * 2) Re-lectura en BD previa al refresh y recuperación cross-container ante `invalid_grant` cuando otro contenedor rotó
 *    el `refresh_token` de un solo uso de Intuit milisegundos antes.
 */
export async function refreshQuickBooksIntegrationSafe(
    lockKey: string,
    initialIntegration: QuickBooksIntegrationRecord,
    deps: RefreshQbDeps
): Promise<QuickBooksIntegrationRecord> {
    const nowFn = deps.nowMs || (() => Date.now());
    const sleepFn = deps.sleepMs || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

    const existingPromise = qbRefreshInflight.get(lockKey);
    if (existingPromise) {
        return existingPromise;
    }

    let refreshPromise: Promise<QuickBooksIntegrationRecord> | null = null;
    refreshPromise = (async () => {
        // 1. Re-leer BD justo antes de llamar a Intuit por si otro contenedor ya rotó el token hace milisegundos
        const preCheck = await deps.readLatestIntegration().catch(() => null);
        const current = preCheck || initialIntegration;
        if (isTokenSafelyFresh(current, nowFn(), 60_000)) {
            return current;
        }

        const attemptedRefreshToken = current.refresh_token;
        try {
            console.log('[QB] Token expired/expiring, refreshing...');
            const tokens = await deps.callIntuitRefresh(attemptedRefreshToken);
            const expiresInSec = Number(tokens?.expires_in || 3600);
            const now = nowFn();
            const nextRecord: QuickBooksIntegrationRecord = {
                ...current,
                access_token: tokens.access_token,
                refresh_token: tokens.refresh_token || attemptedRefreshToken,
                token_type: tokens.token_type || current.token_type || 'Bearer',
                expires_at: new Date(now + expiresInSec * 1000).toISOString(),
                updated_at: new Date(now).toISOString(),
            };
            const saved = await deps.saveRefreshedIntegration(current, nextRecord);
            console.log('[QB] ✅ Token refreshed');
            return saved;
        } catch (refreshErr) {
            // 2. Recuperación cross-container: si otro contenedor Vercel rotó el single-use refresh_token
            //    milisegundos antes (invalid_grant), re-leer Supabase brevemente antes de reportar error.
            const backoffDelays = [180, 350, 500];
            for (const delay of backoffDelays) {
                await sleepFn(delay);
                const latest = await deps.readLatestIntegration().catch(() => null);
                if (
                    latest &&
                    isTokenSafelyFresh(latest, nowFn(), 30_000) &&
                    (latest.access_token !== current.access_token ||
                        latest.refresh_token !== attemptedRefreshToken ||
                        new Date(latest.expires_at).getTime() > new Date(current.expires_at).getTime())
                ) {
                    console.warn('[QB] ✅ Recovered fresh token rotated by concurrent worker (avoided false invalid_grant)');
                    return latest;
                }
            }

            console.error('[QB] Error refreshing token:', refreshErr);
            throw new Error(
                'Failed to refresh QuickBooks token. Please re-authenticate at /api/integrations/quickbooks/auth'
            );
        }
    })().finally(() => {
        if (qbRefreshInflight.get(lockKey) === refreshPromise) {
            qbRefreshInflight.delete(lockKey);
        }
    });

    qbRefreshInflight.set(lockKey, refreshPromise);
    return refreshPromise;
}

async function fetchProductionQbIntegration(companyId?: string): Promise<QuickBooksIntegrationRecord | null> {
    const query = supabase
        .from('integrations')
        .select(QB_INTEGRATION_COLUMNS)
        .eq('service_name', 'quickbooks');
    if (companyId) query.eq('realm_id', companyId);
    const { data, error } = await query.maybeSingle();
    if (error || !data) return null;
    return data as QuickBooksIntegrationRecord;
}

export async function getQuickBooksClient(companyId?: string) {
    // 1. Fetch tokens — sandbox tries local file first, falls back to Supabase (production)
    let integration: QuickBooksIntegrationRecord | null = null;
    let usingSandboxTokens = false;

    if (process.env.QUICKBOOKS_ENVIRONMENT === 'sandbox') {
        integration = getLocalSandboxIntegration();
        if (integration) {
            usingSandboxTokens = true;
            console.log('[QB] Using local sandbox tokens');
        } else {
            // Fallback: use production tokens from Supabase so local dev can still work
            console.log('[QB] No sandbox tokens found, falling back to Supabase production tokens');
        }
    }

    // Production mode, or sandbox fallback: read from Supabase
    if (!integration) {
        integration = await fetchProductionQbIntegration(companyId);
        if (!integration) {
            throw new Error('No QuickBooks integration found. Please authorize at /api/integrations/quickbooks/auth');
        }
    }

    // 2. Refresh token proactively (90s buffer) with single-flight + cross-container invalid_grant recovery
    if (!isTokenSafelyFresh(integration, Date.now(), QB_REFRESH_BUFFER_MS)) {
        const lockKey = usingSandboxTokens
            ? `sandbox:${companyId || integration.realm_id || 'quickbooks'}`
            : `prod:${companyId || integration.id || integration.realm_id || 'quickbooks'}`;

        integration = await refreshQuickBooksIntegrationSafe(lockKey, integration, {
            readLatestIntegration: async () =>
                usingSandboxTokens
                    ? getLocalSandboxIntegration()
                    : fetchProductionQbIntegration(companyId || integration?.realm_id),
            callIntuitRefresh: async (refreshToken: string) => {
                // Instancia dedicada por refresco para evitar mutación concurrente de estado interno en intuit-oauth
                const freshAuthClient = getAuthClient();
                const authResponse = await freshAuthClient.refreshUsingToken(refreshToken);
                return authResponse.getJson();
            },
            saveRefreshedIntegration: async (prev, next) => {
                if (usingSandboxTokens) {
                    return saveLocalSandboxIntegration(
                        {
                            access_token: next.access_token,
                            refresh_token: next.refresh_token,
                            token_type: next.token_type,
                            expires_in: Math.max(
                                60,
                                Math.round((new Date(next.expires_at).getTime() - Date.now()) / 1000)
                            ),
                        },
                        next.realm_id
                    );
                }

                const updatePayload = {
                    access_token: next.access_token,
                    refresh_token: next.refresh_token,
                    expires_at: next.expires_at,
                    updated_at: next.updated_at || new Date().toISOString(),
                };
                const { error: saveErr } = await supabase
                    .from('integrations')
                    .update(updatePayload)
                    .eq('id', prev.id);

                if (saveErr) {
                    console.warn('[QB] Error guardando token rotado en primer intento, reintentando...', saveErr.message);
                    const { error: retrySaveErr } = await supabase
                        .from('integrations')
                        .update(updatePayload)
                        .eq('id', prev.id);
                    if (retrySaveErr) {
                        console.error('[QB] Error crítico persistiendo token rotado en Supabase:', retrySaveErr.message);
                    }
                }

                return next;
            },
        });
    }

    // 3. Return QuickBooks client instance
    // useSandbox=true only if we're actually using sandbox tokens against the sandbox API
    const useSandbox = usingSandboxTokens;
    return new QuickBooks(
        process.env.QUICKBOOKS_CLIENT_ID,
        process.env.QUICKBOOKS_CLIENT_SECRET,
        integration.access_token,
        false, // no token secret for OAuth2
        companyId || integration.realm_id,
        useSandbox ? true : false, // sandbox mode only when using actual sandbox tokens
        false, // debug
        null, // minorversion
        '2.0', // oauth version
        integration.refresh_token
    );
}

