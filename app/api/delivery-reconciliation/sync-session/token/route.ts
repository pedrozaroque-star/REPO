/**
 * @module app/api/delivery-reconciliation/sync-session/token/route
 * @description Gestión segura Multi-PC (GET, POST, DELETE) de llaves de ámbito restringido (`teg_dsync_...`)
 *              usadas por la Extensión Privada Chrome MV3 de Tacos Gavilan (`ap@tacosgavilan.com`)
 *              para sincronizar sesiones de DoorDash, Uber Eats y Grubhub hacia Producción y Localhost.
 *
 * @businessRules
 * - Acceso exclusivo de Administrador global (`authorizeDeliveryReconciliationRequest` con
 *   `permission: 'sync'` y `requireAllStores: true`).
 * - Soporte Multi-PC simultáneo (hasta 10 llaves activas en `tokens[]` dentro de
 *   `integrations.service_name = 'delivery_extension_token'`) para que PC de Yasmín y PC de Carlos
 *   operen al mismo tiempo sin invalidarse mutuamente, manteniendo compatibilidad hacia atrás con
 *   los campos legados de llave única (`hash`, `prefix`, etc. sincronizados con la llave activa más reciente).
 * - La llave en texto plano (`teg_dsync_<64 hex>`) SOLO se devuelve una vez al generarla (`POST`).
 * - En base de datos ÚNICAMENTE se persiste el hash `SHA-256` hexadecimal (`hash`), jamás la llave en claro.
 * - `scopes` fijos y mínimos: `['write:session_cookies', 'read:session_health']`.
 * - `DELETE`: con `?id=<tokenId>` (o `body.id`) revoca únicamente esa PC; sin `id`, revoca TODAS las llaves activas.
 *
 * @dataFlow
 * - Admin UI (`/admin/conciliar-delivery`) -> GET/POST/DELETE `/api/delivery-reconciliation/sync-session/token`
 *   -> `integrations` (`service_name = 'delivery_extension_token'`) en Supabase.
 *
 * @notes
 * - Actualizado en Fase 3 (2026-11-30): Multi-PC tokens (`tokens[]`, máx. 10 activos) + revocación selectiva `?id=`.
 * - Cumple `.agents/rules/server-db-protection.md`: `dynamic = 'force-dynamic'`, `maxDuration = 30`,
 *   proyección explícita de columnas escalares y `Cache-Control: no-store`.
 */

import crypto from 'crypto'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { authorizeDeliveryReconciliationRequest } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const EXTENSION_TOKEN_SERVICE_NAME = 'delivery_extension_token'
const DEFAULT_ACCOUNT_EMAIL = 'ap@tacosgavilan.com'
const EXTENSION_SCOPES = ['write:session_cookies', 'read:session_health'] as const
const MAX_ACTIVE_TOKENS = 10
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

interface StoredExtensionTokenEntry {
  id: string
  hash: string
  prefix: string | null
  accountEmail: string
  label: string
  scopes: string[]
  createdAt: string | null
  createdBy: string | null
  lastUsedAt: string | null
  revoked: boolean
  revokedAt?: string | null
  revokedBy?: string | null
}

interface StoredExtensionTokenEnvelope {
  hash: string
  prefix: string | null
  accountEmail: string
  label: string
  scopes: string[]
  createdAt: string | null
  createdBy: string | null
  lastUsedAt: string | null
  revoked: boolean
  revokedAt?: string | null
  revokedBy?: string | null
  tokens: StoredExtensionTokenEntry[]
}

function noStoreJson(body: Record<string, unknown>, status = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  })
}

function normalizeTokenEntry(raw: any, fallbackEmail: string): StoredExtensionTokenEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `tok_${crypto.randomBytes(6).toString('hex')}`
  const hash = typeof raw.hash === 'string' ? raw.hash.trim() : ''
  const revoked = Boolean(raw.revoked) || hash.length !== 64
  return {
    id,
    hash: revoked ? '' : hash,
    prefix: typeof raw.prefix === 'string' ? raw.prefix : null,
    accountEmail:
      typeof raw.accountEmail === 'string' && raw.accountEmail.trim()
        ? raw.accountEmail.trim().toLowerCase()
        : fallbackEmail,
    label: typeof raw.label === 'string' ? raw.label : '',
    scopes: Array.isArray(raw.scopes) ? raw.scopes.map(String) : [...EXTENSION_SCOPES],
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    createdBy: typeof raw.createdBy === 'string' ? raw.createdBy : null,
    lastUsedAt: typeof raw.lastUsedAt === 'string' ? raw.lastUsedAt : null,
    revoked,
    revokedAt: typeof raw.revokedAt === 'string' ? raw.revokedAt : null,
    revokedBy: typeof raw.revokedBy === 'string' ? raw.revokedBy : null,
  }
}

function parseTokenEnvelope(
  raw: string | null | undefined,
  fallbackRealmEmail?: string | null
): StoredExtensionTokenEnvelope {
  const defaultEmail =
    typeof fallbackRealmEmail === 'string' && EMAIL_REGEX.test(fallbackRealmEmail.trim())
      ? fallbackRealmEmail.trim().toLowerCase()
      : DEFAULT_ACCOUNT_EMAIL

  const empty: StoredExtensionTokenEnvelope = {
    hash: '',
    prefix: null,
    accountEmail: defaultEmail,
    label: '',
    scopes: [...EXTENSION_SCOPES],
    createdAt: null,
    createdBy: null,
    lastUsedAt: null,
    revoked: false,
    tokens: [],
  }

  if (!raw) return empty
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return empty

    const accountEmail =
      typeof parsed.accountEmail === 'string' && parsed.accountEmail.trim()
        ? parsed.accountEmail.trim().toLowerCase()
        : defaultEmail

    let tokens: StoredExtensionTokenEntry[] = []
    if (Array.isArray(parsed.tokens)) {
      for (const item of parsed.tokens) {
        const entry = normalizeTokenEntry(item, accountEmail)
        if (entry) tokens.push(entry)
      }
    } else if (typeof parsed.hash === 'string' && parsed.hash.trim().length === 64 && !parsed.revoked) {
      // Auto-migración compatible desde el formato legado de llave única
      tokens = [
        {
          id: 'legacy_primary',
          hash: parsed.hash.trim(),
          prefix: typeof parsed.prefix === 'string' ? parsed.prefix : null,
          accountEmail,
          label: typeof parsed.label === 'string' ? parsed.label : `Chrome Extension (${accountEmail})`,
          scopes: Array.isArray(parsed.scopes) ? parsed.scopes.map(String) : [...EXTENSION_SCOPES],
          createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : null,
          createdBy: typeof parsed.createdBy === 'string' ? parsed.createdBy : null,
          lastUsedAt: typeof parsed.lastUsedAt === 'string' ? parsed.lastUsedAt : null,
          revoked: false,
        },
      ]
    }

    const active = tokens.filter((t) => !t.revoked && t.hash.length === 64)
    const latest = active.length > 0 ? active[active.length - 1] : null

    return {
      hash: latest ? latest.hash : '',
      prefix: latest ? latest.prefix : typeof parsed.prefix === 'string' ? parsed.prefix : null,
      accountEmail: latest ? latest.accountEmail : accountEmail,
      label: latest ? latest.label : typeof parsed.label === 'string' ? parsed.label : '',
      scopes: latest ? latest.scopes : [...EXTENSION_SCOPES],
      createdAt: latest ? latest.createdAt : typeof parsed.createdAt === 'string' ? parsed.createdAt : null,
      createdBy: latest ? latest.createdBy : typeof parsed.createdBy === 'string' ? parsed.createdBy : null,
      lastUsedAt: latest ? latest.lastUsedAt : typeof parsed.lastUsedAt === 'string' ? parsed.lastUsedAt : null,
      revoked: latest ? false : Boolean(parsed.revoked),
      revokedAt: latest ? null : typeof parsed.revokedAt === 'string' ? parsed.revokedAt : null,
      revokedBy: latest ? null : typeof parsed.revokedBy === 'string' ? parsed.revokedBy : null,
      tokens,
    }
  } catch {
    return empty
  }
}

function buildSyncedEnvelope(
  activeTokens: StoredExtensionTokenEntry[],
  fallbackMeta: {
    accountEmail: string
    prefix?: string | null
    label?: string
    createdAt?: string | null
    createdBy?: string | null
    lastUsedAt?: string | null
    revokedAt?: string | null
    revokedBy?: string | null
  }
): StoredExtensionTokenEnvelope {
  const cappedActive = activeTokens
    .filter((t) => !t.revoked && t.hash.length === 64)
    .slice(-MAX_ACTIVE_TOKENS)

  const latest = cappedActive.length > 0 ? cappedActive[cappedActive.length - 1] : null
  if (latest) {
    return {
      hash: latest.hash,
      prefix: latest.prefix,
      accountEmail: latest.accountEmail,
      label: latest.label,
      scopes: latest.scopes,
      createdAt: latest.createdAt,
      createdBy: latest.createdBy,
      lastUsedAt: latest.lastUsedAt,
      revoked: false,
      revokedAt: null,
      revokedBy: null,
      tokens: cappedActive,
    }
  }

  return {
    hash: '',
    prefix: fallbackMeta.prefix ?? null,
    accountEmail: fallbackMeta.accountEmail || DEFAULT_ACCOUNT_EMAIL,
    label: fallbackMeta.label || '',
    scopes: [...EXTENSION_SCOPES],
    createdAt: fallbackMeta.createdAt ?? null,
    createdBy: fallbackMeta.createdBy ?? null,
    lastUsedAt: fallbackMeta.lastUsedAt ?? null,
    revoked: true,
    revokedAt: fallbackMeta.revokedAt ?? new Date().toISOString(),
    revokedBy: fallbackMeta.revokedBy ?? null,
    tokens: [],
  }
}

function toPublicTokenMeta(entry: StoredExtensionTokenEntry) {
  return {
    id: entry.id,
    prefix: entry.prefix,
    label: entry.label,
    accountEmail: entry.accountEmail,
    scopes: entry.scopes,
    createdAt: entry.createdAt,
    createdBy: entry.createdBy,
    lastUsedAt: entry.lastUsedAt,
    revoked: false,
  }
}

export async function GET(request: NextRequest) {
  const auth = await authorizeDeliveryReconciliationRequest(request, supabaseAdmin, {
    permission: 'sync',
    requireAllStores: true,
  })
  if (!auth.authorized) {
    return noStoreJson({ ok: false, error: auth.error, code: auth.code }, auth.status)
  }

  try {
    const { data: row, error } = await supabaseAdmin
      .from('integrations')
      .select('id, realm_id, access_token, updated_at')
      .eq('service_name', EXTENSION_TOKEN_SERVICE_NAME)
      .maybeSingle()

    if (error) {
      return noStoreJson({ ok: false, error: `Error consultando llave de extensión: ${error.message}` }, 500)
    }

    const envelope = parseTokenEnvelope(row?.access_token, row?.realm_id)
    const activeEntries = envelope.tokens.filter((t) => !t.revoked && t.hash.length === 64)
    const latest = activeEntries.length > 0 ? activeEntries[activeEntries.length - 1] : null
    const exists = Boolean(latest)

    // Mostrar la fecha de último uso más reciente entre todas las PCs activas
    let mostRecentLastUsedAt = latest?.lastUsedAt || envelope.lastUsedAt || null
    for (const item of activeEntries) {
      if (item.lastUsedAt && (!mostRecentLastUsedAt || item.lastUsedAt > mostRecentLastUsedAt)) {
        mostRecentLastUsedAt = item.lastUsedAt
      }
    }

    return noStoreJson({
      ok: true,
      token: {
        exists,
        id: latest?.id || null,
        prefix: latest?.prefix || null,
        accountEmail: latest?.accountEmail || envelope.accountEmail || row?.realm_id || DEFAULT_ACCOUNT_EMAIL,
        label: latest?.label || envelope.label || null,
        scopes: latest?.scopes || [...EXTENSION_SCOPES],
        createdAt: latest?.createdAt || envelope.createdAt || null,
        createdBy: latest?.createdBy || envelope.createdBy || null,
        lastUsedAt: mostRecentLastUsedAt,
        revoked: !exists && Boolean(envelope.revoked),
        activeCount: activeEntries.length,
      },
      tokens: activeEntries.map(toPublicTokenMeta),
    })
  } catch (err: any) {
    console.error('[sync-session/token GET] Error:', err)
    return noStoreJson({ ok: false, error: err?.message || 'Error interno consultando llave de extensión.' }, 500)
  }
}

export async function POST(request: NextRequest) {
  const auth = await authorizeDeliveryReconciliationRequest(request, supabaseAdmin, {
    permission: 'sync',
    requireAllStores: true,
  })
  if (!auth.authorized) {
    return noStoreJson({ ok: false, error: auth.error, code: auth.code }, auth.status)
  }

  try {
    let body: { accountEmail?: unknown; label?: unknown } = {}
    const contentLength = request.headers.get('content-length')
    if (contentLength !== '0') {
      try {
        const parsedBody = await request.json()
        if (parsedBody && typeof parsedBody === 'object') {
          body = parsedBody as { accountEmail?: unknown; label?: unknown }
        }
      } catch {
        // Permitir POST sin body usando valores por defecto
      }
    }

    const rawAccountEmail =
      typeof body.accountEmail === 'string' && body.accountEmail.trim()
        ? body.accountEmail.trim().toLowerCase()
        : DEFAULT_ACCOUNT_EMAIL

    if (rawAccountEmail.length > 160 || !EMAIL_REGEX.test(rawAccountEmail)) {
      return noStoreJson(
        { ok: false, error: 'Correo corporativo inválido (accountEmail). Ejemplo: ap@tacosgavilan.com' },
        400
      )
    }

    const label =
      typeof body.label === 'string' && body.label.trim()
        ? body.label.trim().slice(0, 120)
        : `Chrome Extension (${rawAccountEmail})`

    const tokenId = `tok_${crypto.randomBytes(8).toString('hex')}`
    const rawToken = `teg_dsync_${crypto.randomBytes(32).toString('hex')}`
    const hash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex')
    const prefix = rawToken.slice(0, 18)
    const createdAt = new Date().toISOString()
    const createdBy = String(auth.user?.email || 'admin').trim().toLowerCase()

    const { data: existingRow, error: lookupErr } = await supabaseAdmin
      .from('integrations')
      .select('id, realm_id, access_token')
      .eq('service_name', EXTENSION_TOKEN_SERVICE_NAME)
      .maybeSingle()

    if (lookupErr) {
      return noStoreJson({ ok: false, error: `Error leyendo integración existente: ${lookupErr.message}` }, 500)
    }

    const prevEnvelope = parseTokenEnvelope(existingRow?.access_token, existingRow?.realm_id)
    const prevActive = prevEnvelope.tokens.filter((t) => !t.revoked && t.hash.length === 64)

    const newEntry: StoredExtensionTokenEntry = {
      id: tokenId,
      hash,
      prefix,
      accountEmail: rawAccountEmail,
      label,
      scopes: [...EXTENSION_SCOPES],
      createdAt,
      createdBy,
      lastUsedAt: null,
      revoked: false,
    }

    const nextEnvelope = buildSyncedEnvelope([...prevActive, newEntry], {
      accountEmail: rawAccountEmail,
    })

    const serializedPayload = JSON.stringify(nextEnvelope)
    const expiresAt = new Date(Date.now() + 3650 * 86400000).toISOString()

    if (existingRow?.id) {
      const { error: updErr } = await supabaseAdmin
        .from('integrations')
        .update({
          realm_id: rawAccountEmail,
          access_token: serializedPayload,
          refresh_token: 'scoped_extension_token',
          token_type: 'SHA256_TOKEN',
          expires_at: expiresAt,
          updated_at: createdAt,
        })
        .eq('id', existingRow.id)
      if (updErr) {
        return noStoreJson({ ok: false, error: `Error actualizando llave de extensión: ${updErr.message}` }, 500)
      }
    } else {
      const { error: insErr } = await supabaseAdmin.from('integrations').insert({
        service_name: EXTENSION_TOKEN_SERVICE_NAME,
        realm_id: rawAccountEmail,
        access_token: serializedPayload,
        refresh_token: 'scoped_extension_token',
        token_type: 'SHA256_TOKEN',
        expires_at: expiresAt,
        updated_at: createdAt,
      })
      if (insErr) {
        return noStoreJson({ ok: false, error: `Error guardando llave de extensión: ${insErr.message}` }, 500)
      }
    }

    return noStoreJson({
      ok: true,
      id: tokenId,
      rawToken,
      prefix,
      accountEmail: rawAccountEmail,
      label,
      scopes: [...EXTENSION_SCOPES],
      createdAt,
      tokens: nextEnvelope.tokens.map(toPublicTokenMeta),
    })
  } catch (err: any) {
    console.error('[sync-session/token POST] Error:', err)
    return noStoreJson({ ok: false, error: err?.message || 'Error interno generando llave de extensión.' }, 500)
  }
}

export async function DELETE(request: NextRequest) {
  const auth = await authorizeDeliveryReconciliationRequest(request, supabaseAdmin, {
    permission: 'sync',
    requireAllStores: true,
  })
  if (!auth.authorized) {
    return noStoreJson({ ok: false, error: auth.error, code: auth.code }, auth.status)
  }

  try {
    const nowIso = new Date().toISOString()
    const revokedBy = String(auth.user?.email || 'admin').trim().toLowerCase()

    let targetTokenId = (request.nextUrl.searchParams.get('id') || '').trim()
    if (!targetTokenId) {
      try {
        const contentLength = request.headers.get('content-length')
        if (contentLength !== '0') {
          const parsedBody = await request.json()
          if (parsedBody && typeof parsedBody.id === 'string' && parsedBody.id.trim()) {
            targetTokenId = parsedBody.id.trim()
          }
        }
      } catch {
        // Sin body JSON -> revocar todas
      }
    }

    const { data: existingRow, error: lookupErr } = await supabaseAdmin
      .from('integrations')
      .select('id, realm_id, access_token')
      .eq('service_name', EXTENSION_TOKEN_SERVICE_NAME)
      .maybeSingle()

    if (lookupErr) {
      return noStoreJson({ ok: false, error: `Error consultando llave a revocar: ${lookupErr.message}` }, 500)
    }

    if (!existingRow?.id) {
      return noStoreJson({
        ok: true,
        revoked: true,
        revokedId: targetTokenId || null,
        revokedAll: !targetTokenId,
        remainingActiveCount: 0,
        tokens: [],
      })
    }

    const prevEnvelope = parseTokenEnvelope(existingRow.access_token, existingRow.realm_id)
    const prevActive = prevEnvelope.tokens.filter((t) => !t.revoked && t.hash.length === 64)

    const remainingActive = targetTokenId
      ? prevActive.filter((t) => t.id !== targetTokenId)
      : []

    const nextEnvelope = buildSyncedEnvelope(remainingActive, {
      accountEmail: prevEnvelope.accountEmail || existingRow.realm_id || DEFAULT_ACCOUNT_EMAIL,
      prefix: prevEnvelope.prefix,
      label: prevEnvelope.label,
      createdAt: prevEnvelope.createdAt,
      createdBy: prevEnvelope.createdBy,
      lastUsedAt: prevEnvelope.lastUsedAt,
      revokedAt: nowIso,
      revokedBy,
    })

    const nextExpiresAt =
      nextEnvelope.tokens.length > 0
        ? new Date(Date.now() + 3650 * 86400000).toISOString()
        : new Date(0).toISOString()

    const { error: updErr } = await supabaseAdmin
      .from('integrations')
      .update({
        access_token: JSON.stringify(nextEnvelope),
        expires_at: nextExpiresAt,
        updated_at: nowIso,
      })
      .eq('id', existingRow.id)

    if (updErr) {
      return noStoreJson({ ok: false, error: `Error revocando llave de extensión: ${updErr.message}` }, 500)
    }

    return noStoreJson({
      ok: true,
      revoked: true,
      revokedId: targetTokenId || null,
      revokedAll: !targetTokenId,
      remainingActiveCount: nextEnvelope.tokens.length,
      tokens: nextEnvelope.tokens.map(toPublicTokenMeta),
    })
  } catch (err: any) {
    console.error('[sync-session/token DELETE] Error:', err)
    return noStoreJson({ ok: false, error: err?.message || 'Error interno revocando llave de extensión.' }, 500)
  }
}
