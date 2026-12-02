/**
 * @module lib/phone-agent-access
 * @description Guardián de autenticación, control de acceso por rol/sucursal (RBAC) y validaciones
 * anti-bucle / formato E.164 para el módulo Contestadora IA Multi-Sucursal (15 Tiendas) de Tacos Gavilan.
 *
 * @businessRules
 * - **admin / administrador / supervisor**: Acceso global a las 15 sucursales, Base de Conocimiento global,
 *   horarios festivos especiales, configuración telefónica por tienda, simulador y bitácora completa.
 * - **manager / general_manager / asistente / assistant**: Acceso estrictamente aislado a su propia sucursal
 *   asignada (`users.store_id` o `users.store_scope`). Pueden consultar llamadas, atender recados telefónicos
 *   (`phone_callback_requests`) y probar el simulador únicamente de su sucursal; tienen bloqueado modificar
 *   reglas globales, festivos o configuraciones de las otras 14 tiendas.
 * - **Terminales 24/7 (`/order-ready-board`)**: Soporta validación criptográfica HMAC-SHA256 para pantallas
 *   de sucursal encendidas continuamente, verificando siempre en vivo `users.is_active !== false` en Supabase.
 * - **Anti-Bucle Telefónico (Call Forwarding Loop Prevention)**: Ningún `manager_transfer_phone` puede coincidir
 *   con el número fijo/celular público de una sucursal ni con ningún `twilio_phone_number` del sistema, evitando
 *   que `<Dial>` reenvíe la llamada de regreso a Twilio en círculo infinito.
 *
 * @dataFlow
 * - Request (`teg_token` cookie o `Authorization: Bearer`) -> `authorizePhoneModuleRequest` ->
 *   consulta cacheada (180 s) a `public.users` + `public.stores` -> resultado tipado `{ authorized, user, response }`.
 *
 * @notes
 * - Bloquea números internacionales fuera de EE. UU./Canadá (`+1` + 10 dígitos válidos), números premium (`900`/`976`) e islas NANP de riesgo en `<Dial>` para impedir fraude telefónico (*Toll Fraud*).
 * - `loadUserAndStores` ejecuta `users` y el catálogo cacheado de `stores` en paralelo; `store_scope` se combina aditivamente con `store_id`.
 * - Auditoría 2026-11-18: bloquea explícitamente JWTs de empleado (`user_type === 'employee'` o `role === 'employee'`) y exige paridad de `email` contra `public.users` para impedir escalación de privilegios por colisión de IDs entre `toast_employees` y `public.users`.
 * - Auditoría 2026-11-19: `decodeURIComponent` blindado contra cookies malformadas (`URIError`), expiración JWT estricta en rutas administrativas (`!allowLongLivedStoreTerminal`) y techo máximo de 5 min en fallback de caché stale ante fallos transitorios de DB.
 * - Optimización 2026-11-19 (Paquete 1B): `ACCESS_CACHE_TTL_MS` elevado de 30s a 180s (3 min) para reducir consultas repetitivas a `public.users` desde los pollers del banner de recados.
 * - [2026-11-24] Catálogo cacheado `activeStores` ordenado alfabéticamente (A–Z) con nombres limpios sin prefijos `#` (`formatStoreDisplayName`).
 */

import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import jwt from 'jsonwebtoken'
import {
  formatStoreDisplayName,
  getInternalStoreNameById,
  sortStoresAlphabetically
} from '@/lib/store-display'
import { supabaseAdmin } from '@/lib/supabase'
import {
  checkDeviceRevocationStatus,
  checkStaffSessionActiveAndNotRevoked,
  extractTokenIssuedAtInfo,
  getJwtSecret,
  isTokenRevokedByTimestamp,
  resolveDeviceUidFromRequestOrCookies,
} from '@/lib/auth-server'

export type PhoneModulePermission =
  | 'read_dashboard'
  | 'read_callbacks'
  | 'resolve_callback'
  | 'simulate'
  | 'manage_global'

export interface PhoneAuthorizedUser {
  id: string
  email: string
  name: string
  role: string
  isGlobalAdmin: boolean
  assignedStoreId: number | null
  allowedStoreIds: number[]
}

export interface PhoneAuthCheckResult {
  authorized: boolean
  status: number
  error?: string
  user?: PhoneAuthorizedUser
  response?: NextResponse
}

interface CachedAccessEntry {
  at: number
  userRow: any
  activeStores: Array<{ id: number; code: string; name: string }>
}

const ACCESS_CACHE_TTL_MS = 180_000
const MAX_STALE_ACCESS_FALLBACK_MS = 5 * 60_000
const MAX_USER_ACCESS_CACHE_ENTRIES = 500
const STORES_CACHE_TTL_MS = 5 * 60_000
const userAccessCache = new Map<string, CachedAccessEntry>()
let activeStoresCache: { at: number; stores: Array<{ id: number; code: string; name: string }> } | null = null

// Bloqueo de tarifa premium / servicios especiales (900/976/456/500/600/622/700) e islas NANP de alto riesgo de Toll Fraud internacional bajo +1
const BLOCKED_NANP_AREA_CODES = new Set([
  '456', '500', '600', '622', '700', '900', '976',
  '242', '246', '264', '268', '284', '345', '441', '473',
  '649', '658', '664', '721', '758', '767', '784',
  '809', '829', '849', '868', '869', '876'
])

function normalizeStoreToken(raw: string): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/tacos\s*(?:el\s*)?gavilan/g, '')
    .replace(/[^a-z0-9]/g, '')
}

/**
 * Extrae únicamente dígitos numéricos de una cadena telefónica.
 */
export function extractPhoneDigits(raw: string | null | undefined): string {
  return String(raw || '').replace(/\D/g, '')
}

/**
 * Normaliza un número telefónico de EE. UU. a formato estricto E.164 (`+1XXXXXXXXXX`).
 * Devuelve `null` si está vacío y `{ valid: false }` si no es un número válido de 10 dígitos de EE. UU.
 * (previene marcaciones inválidas o fraude internacional en `<Dial>`).
 */
export function normalizeUsPhoneE164(raw: string | null | undefined): {
  valid: boolean
  normalized: string | null
  tenDigits: string | null
  error?: string
} {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) {
    return { valid: true, normalized: null, tenDigits: null }
  }

  // Si contiene '+' (incluyendo "(+52)..."), debe iniciar estrictamente con '+1'
  const strippedLeading = trimmed.replace(/^[\s(]+/, '')
  if (trimmed.includes('+') && !/^\+1(?:\D|\d|$)/.test(strippedLeading)) {
    return {
      valid: false,
      normalized: null,
      tenDigits: null,
      error: 'Solo se permiten números telefónicos de EE. UU. (+1 de 10 dígitos).'
    }
  }

  const digits = extractPhoneDigits(trimmed)
  let tenDigits = ''
  if (digits.length === 10) {
    tenDigits = digits
  } else if (digits.length === 11 && digits.startsWith('1')) {
    tenDigits = digits.slice(1)
  } else {
    return {
      valid: false,
      normalized: null,
      tenDigits: null,
      error: 'El número telefónico debe contener exactamente 10 dígitos de EE. UU. (ej. +13235550199).'
    }
  }

  // Validar código de área NPA y central NXX (ambos inician en 2-9, sin códigos N11 como 911/311/411, sin NPA 555 ni central premium 976)
  const areaCode = tenDigits.slice(0, 3)
  const centralOffice = tenDigits.slice(3, 6)
  if (
    !/^[2-9]\d{2}[2-9]\d{6}$/.test(tenDigits) ||
    areaCode.slice(1) === '11' ||
    centralOffice.slice(1) === '11' ||
    areaCode === '555'
  ) {
    return {
      valid: false,
      normalized: null,
      tenDigits: null,
      error: 'Código de área o central inválido para EE. UU.'
    }
  }
  if (BLOCKED_NANP_AREA_CODES.has(areaCode) || centralOffice === '976') {
    return {
      valid: false,
      normalized: null,
      tenDigits: null,
      error: `El prefijo (${centralOffice === '976' ? `${areaCode}-976` : areaCode}) no está permitido por seguridad anti-fraude telefónico.`
    }
  }

  return {
    valid: true,
    normalized: `+1${tenDigits}`,
    tenDigits
  }
}

/**
 * Detecta teléfonos ficticios o reservables de prueba NANP (555-XXXX, N11, central premium 976, dígitos repetidos, sufijos 0000000)
 * o códigos de tarificación especial prohibidos para evitar guardar recados o desvíos no enrutables en producción.
 */
export function isFictitiousNanpPhone(rawPhoneOrDigits: string | null | undefined, allowDevTest555 = false): boolean {
  const rawStr = String(rawPhoneOrDigits ?? '').trim()
  if (rawStr.includes('+')) {
    const stripped = rawStr.replace(/^[\s(]+/, '')
    if (!/^\+1(?:\D|\d|$)/.test(stripped)) return true
  }
  const digits = extractPhoneDigits(rawPhoneOrDigits)
  const d = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits
  if (d.length !== 10) return true
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(d)) return true
  if (/^(\d)\1{9}$/.test(d)) return true
  if (d.slice(3) === '0000000') return true
  const areaCode = d.slice(0, 3)
  const centralOffice = d.slice(3, 6)
  if (areaCode.slice(1) === '11' || centralOffice.slice(1) === '11' || areaCode === '555') return true
  if (BLOCKED_NANP_AREA_CODES.has(areaCode) || centralOffice === '976') return true
  if (centralOffice === '555') {
    if (allowDevTest555 && /^01\d\d$/.test(d.slice(6))) return false
    return true
  }
  return false
}

/**
 * Verifica que el teléfono de transferencia en vivo del gerente NO coincida con ningún teléfono
 * público de sucursal ni con ningún número de Twilio asignado, evitando un bucle infinito de desvío.
 */
export function validateNoForwardingLoop(
  candidateTransferPhone: string | null | undefined,
  stores: Array<{ id: number; name?: string; phone?: string | null }>,
  configs: Array<{ store_id: number; twilio_phone_number?: string | null }>
): { safe: boolean; conflictDescription?: string } {
  const parsed = normalizeUsPhoneE164(candidateTransferPhone)
  if (!parsed.valid || !parsed.tenDigits) {
    return { safe: parsed.valid, conflictDescription: parsed.error }
  }

  const candidate10 = parsed.tenDigits

  for (const s of stores) {
    const storeDigits = extractPhoneDigits(s.phone)
    const store10 = storeDigits.length === 11 && storeDigits.startsWith('1') ? storeDigits.slice(1) : storeDigits
    if (store10 && store10 === candidate10) {
      const storeLabel = formatStoreDisplayName(s) || getInternalStoreNameById(s.id) || 'seleccionada'
      return {
        safe: false,
        conflictDescription: `El número coincide con la línea principal de la sucursal ${storeLabel}, lo que causaría un bucle infinito de llamadas (Call Forwarding Loop). Ingresa el celular directo del gerente.`
      }
    }
  }

  for (const c of configs) {
    const twDigits = extractPhoneDigits(c.twilio_phone_number)
    const tw10 = twDigits.length === 11 && twDigits.startsWith('1') ? twDigits.slice(1) : twDigits
    if (tw10 && tw10 === candidate10) {
      const matchedStore = stores.find((st) => Number(st.id) === Number(c.store_id))
      const twStoreLabel =
        formatStoreDisplayName(matchedStore) || getInternalStoreNameById(c.store_id) || 'asignada'
      return {
        safe: false,
        conflictDescription: `El número coincide con el número Twilio de la sucursal ${twStoreLabel}, lo que causaría un bucle infinito de llamadas.`
      }
    }
  }

  return { safe: true }
}

const GLOBAL_ADMIN_ROLES = new Set(['admin', 'administrador', 'supervisor', 'regional_manager'])
const STORE_SCOPED_ROLES = new Set(['manager', 'general_manager', 'gerente', 'asistente', 'assistant'])

async function getCachedActiveStores() {
  const now = Date.now()
  if (activeStoresCache && now - activeStoresCache.at < STORES_CACHE_TTL_MS) {
    return activeStoresCache.stores
  }
  const { data: storesData, error: storesErr } = await supabaseAdmin
    .from('stores')
    .select('id, code, name, is_active')
    .order('name', { ascending: true })

  if (storesErr) {
    if (activeStoresCache && activeStoresCache.stores.length > 0) {
      return activeStoresCache.stores
    }
    throw new Error(`Error consultando sucursales activas: ${storesErr.message}`)
  }

  const activeStores = sortStoresAlphabetically(
    (storesData || [])
      .filter((s: { is_active?: boolean | null }) => s.is_active !== false)
      .map((s: { id: number; code?: string | null; name?: string | null }) => ({
        id: Number(s.id),
        code: String(s.code || ''),
        name: formatStoreDisplayName(s)
      })),
    (s) => s.name
  )
  if (activeStores.length > 0) {
    activeStoresCache = { at: now, stores: activeStores }
  }
  return activeStoresCache?.stores || activeStores
}

async function loadUserAndStores(userId: string | number, fallbackEmail?: string) {
  const cacheKey = `${userId}:${fallbackEmail || ''}`
  const hit = userAccessCache.get(cacheKey)
  const now = Date.now()
  if (hit && now - hit.at < ACCESS_CACHE_TTL_MS) {
    return hit
  }
  const canUseStaleHit = Boolean(hit && now - hit.at < MAX_STALE_ACCESS_FALLBACK_MS)

  const numericId = Number(userId)
  let userPrimaryRes: { data: any; error: any }
  let activeStores: Array<{ id: number; code: string; name: string }>
  try {
    ;[userPrimaryRes, activeStores] = await Promise.all([
      Number.isFinite(numericId) && numericId > 0
        ? supabaseAdmin
            .from('users')
            .select('id, email, full_name, role, store_id, store_scope, is_active, sessions_revoked_after')
            .eq('id', numericId)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      getCachedActiveStores()
    ])
  } catch (err) {
    if (canUseStaleHit && hit) return hit
    throw err
  }

  if (userPrimaryRes.error) {
    if (canUseStaleHit && hit) return hit
    throw new Error(`Error verificando usuario administrativo: ${userPrimaryRes.error.message}`)
  }

  let userRow: any = userPrimaryRes.data
  let idEmailMismatch = false
  if (
    userRow &&
    fallbackEmail &&
    String(userRow.email || '').trim().toLowerCase() !== fallbackEmail.trim().toLowerCase()
  ) {
    // Bloquear colisión de IDs entre tablas (ej. toast_employees vs public.users)
    userRow = null
    idEmailMismatch = true
  }
  if (!userRow && !idEmailMismatch && fallbackEmail) {
    const safeEmailPattern = fallbackEmail.trim().replace(/[\\%_]/g, '\\$&')
    const { data, error: emailErr } = await supabaseAdmin
      .from('users')
      .select('id, email, full_name, role, store_id, store_scope, is_active, sessions_revoked_after')
      .ilike('email', safeEmailPattern)
      .maybeSingle()
    if (emailErr) {
      if (canUseStaleHit && hit) return hit
      throw new Error(`Error verificando correo administrativo: ${emailErr.message}`)
    }
    userRow = data
  }

  const entry: CachedAccessEntry = {
    at: Date.now(),
    userRow,
    activeStores
  }
  if (userAccessCache.size >= MAX_USER_ACCESS_CACHE_ENTRIES && !userAccessCache.has(cacheKey)) {
    const oldestKey = userAccessCache.keys().next().value
    if (oldestKey) userAccessCache.delete(oldestKey)
  }
  userAccessCache.set(cacheKey, entry)
  return entry
}

async function extractCandidatePhoneAuthTokens(request: Request): Promise<string[]> {
  const tokens: string[] = []
  const pushUnique = (val: string | undefined | null) => {
    const trimmed = String(val || '').trim()
    if (trimmed && trimmed !== 'null' && trimmed !== 'undefined' && !tokens.includes(trimmed)) {
      tokens.push(trimmed)
    }
  }

  const authHeader = request.headers.get('authorization') || request.headers.get('Authorization') || ''
  if (authHeader.startsWith('Bearer ')) {
    pushUnique(authHeader.slice(7))
  }
  try {
    const cookieStore = await cookies()
    pushUnique(cookieStore.get('teg_token')?.value)
  } catch {
    // Fuera de contexto de cookies() de Next
  }
  const cookieHeader = request.headers.get('cookie') || request.headers.get('Cookie') || ''
  const m = cookieHeader.match(/(?:^|;\s*)teg_token=([^;]+)/)
  if (m?.[1]) {
    const rawCookieVal = m[1].trim()
    try {
      pushUnique(decodeURIComponent(rawCookieVal))
    } catch {
      pushUnique(rawCookieVal)
    }
  }
  return tokens
}

/**
 * Autentica y autoriza una solicitud HTTP hacia los endpoints administrativos de la Contestadora IA.
 */
export async function authorizePhoneModuleRequest(
  request: Request,
  options: {
    permission: PhoneModulePermission
    targetStoreId?: number | null
    allowLongLivedStoreTerminal?: boolean
  }
): Promise<PhoneAuthCheckResult> {
  let tokenUser: {
    id: string | number
    email?: string
    role?: string
    user_type?: string
    iatMs: number
    hasMs: boolean
  } | null = null

  const candidateTokens = await extractCandidatePhoneAuthTokens(request)
  const secret = getJwtSecret()
  let sawEmployeeToken = false
  let sawExpiredToken = false

  if (secret && candidateTokens.length > 0) {
    for (const candidate of candidateTokens) {
      let decoded: any = null
      try {
        decoded = jwt.verify(candidate, secret, { algorithms: ['HS256'], ignoreExpiration: false }) as any
      } catch (verifyErr: any) {
        if (verifyErr?.name === 'TokenExpiredError') {
          sawExpiredToken = true
          if (options.allowLongLivedStoreTerminal) {
            try {
              decoded = jwt.verify(candidate, secret, {
                algorithms: ['HS256'],
                ignoreExpiration: true
              }) as any
            } catch {
              decoded = null
            }
          }
        }
      }
      if (!decoded) continue
      if (decoded.role === 'authenticated' && !decoded.user_role && !decoded.user_type) {
        continue
      }
      const sub = decoded?.sub ?? decoded?.id
      const decodedRole = String(
        decoded?.user_role ||
          (decoded?.role && decoded.role !== 'authenticated' ? decoded.role : '') ||
          decoded?.user_metadata?.role ||
          ''
      )
        .trim()
        .toLowerCase()
      if (decoded.user_type === 'employee' || decodedRole === 'employee') {
        sawEmployeeToken = true
        continue
      }
      if (sub && decoded.email) {
        const { iatMs, hasMs } = extractTokenIssuedAtInfo(decoded)
        tokenUser = {
          id: String(sub),
          email: String(decoded.email),
          role: decodedRole || 'user',
          user_type: decoded.user_type,
          iatMs,
          hasMs,
        }
        break
      }
    }
  }

  if (!tokenUser && sawEmployeeToken) {
    const error = 'Acceso denegado: Credenciales de empleado no tienen autorización en el módulo de Contestadora IA.'
    return {
      authorized: false,
      status: 403,
      error,
      response: NextResponse.json({ error }, { status: 403 })
    }
  }

  if (!tokenUser) {
    const error = sawExpiredToken
      ? 'No autenticado: Tu sesión expiró. Inicia sesión nuevamente para acceder al módulo de Contestadora IA.'
      : 'No autenticado: Inicia sesión para acceder al módulo de Contestadora IA.'
    return {
      authorized: false,
      status: 401,
      error,
      response: NextResponse.json({ error }, { status: 401 })
    }
  }

  // Verificar revocación de dispositivo (`is_blocked` / `force_logout_after`) y revocación de cuenta (`sessions_revoked_after`)
  const reqDeviceUid = await resolveDeviceUidFromRequestOrCookies(request)
  if (reqDeviceUid) {
    const devRev = await checkDeviceRevocationStatus(reqDeviceUid, tokenUser.iatMs, tokenUser.hasMs)
    if (devRev.blocked || devRev.revoked) {
      const error = devRev.blocked
        ? 'Acceso denegado: Este dispositivo fue bloqueado por un administrador.'
        : 'No autenticado: Tu sesión fue revocada por un administrador. Inicia sesión nuevamente.'
      return {
        authorized: false,
        status: 401,
        error,
        response: NextResponse.json({ error, revoked: true, reason: devRev.reason }, { status: 401 })
      }
    }
  }

  const liveStaffStatus = await checkStaffSessionActiveAndNotRevoked(
    String(tokenUser.id),
    String(tokenUser.email || ''),
    tokenUser.iatMs,
    tokenUser.hasMs
  )
  if (!liveStaffStatus.transientError) {
    if (liveStaffStatus.revoked) {
      const error = 'No autenticado: Tu sesión fue revocada por un administrador. Inicia sesión nuevamente.'
      return {
        authorized: false,
        status: 401,
        error,
        response: NextResponse.json({ error, revoked: true, reason: 'session_revoked' }, { status: 401 })
      }
    }
    if (!liveStaffStatus.active) {
      const error = 'Acceso denegado: Usuario inactivo o no registrado en el padrón administrativo.'
      return {
        authorized: false,
        status: 403,
        error,
        response: NextResponse.json({ error }, { status: 403 })
      }
    }
  }

  let userRow: any
  let activeStores: Array<{ id: number; code: string; name: string }>
  try {
    ;({ userRow, activeStores } = await loadUserAndStores(tokenUser.id, tokenUser.email))
  } catch (err: any) {
    const error = err?.message || 'Error temporal verificando permisos administrativos en base de datos.'
    return {
      authorized: false,
      status: 503,
      error,
      response: NextResponse.json({ error }, { status: 503 })
    }
  }
  if (!userRow || userRow.is_active === false) {
    const error = 'Acceso denegado: Usuario inactivo o no registrado en el padrón administrativo.'
    return {
      authorized: false,
      status: 403,
      error,
      response: NextResponse.json({ error }, { status: 403 })
    }
  }

  if (userRow.sessions_revoked_after) {
    const revokedAfterMs = Date.parse(String(userRow.sessions_revoked_after))
    if (isTokenRevokedByTimestamp(tokenUser.iatMs, revokedAfterMs, tokenUser.hasMs)) {
      const error = 'No autenticado: Tu sesión fue revocada por un administrador. Inicia sesión nuevamente.'
      return {
        authorized: false,
        status: 401,
        error,
        response: NextResponse.json({ error, revoked: true, reason: 'session_revoked' }, { status: 401 })
      }
    }
  }

  const role = String(userRow.role || '')
    .trim()
    .toLowerCase()

  const isGlobalAdmin = GLOBAL_ADMIN_ROLES.has(role)
  const isStoreScoped = STORE_SCOPED_ROLES.has(role)

  if (!isGlobalAdmin && !isStoreScoped) {
    const error = `Acceso denegado: El rol '${role}' no tiene autorización en el módulo de Contestadora IA.`
    return {
      authorized: false,
      status: 403,
      error,
      response: NextResponse.json({ error }, { status: 403 })
    }
  }

  // `manager`, `general_manager`, `asistente` y `assistant` acceden a `read_dashboard`, `read_callbacks`,
  // `resolve_callback` y `simulate` únicamente acotados a su propia sucursal (`allowedStoreIds`);
  // solo `manage_global` está reservado exclusivamente para Admin y Supervisor.
  if (options.permission === 'manage_global' && !isGlobalAdmin) {
    const error = 'Acceso denegado: Solo Administradores y Supervisores pueden modificar reglas globales, días festivos o configuración de sucursales.'
    return {
      authorized: false,
      status: 403,
      error,
      response: NextResponse.json({ error }, { status: 403 })
    }
  }

  let allowedStoreIds: number[] = []
  let assignedStoreId: number | null =
    userRow.store_id !== null && userRow.store_id !== undefined && Number.isFinite(Number(userRow.store_id))
      ? Number(userRow.store_id)
      : null

  if (isGlobalAdmin) {
    allowedStoreIds = activeStores.map((s) => s.id)
  } else {
    const allowedSet = new Set<number>()
    if (assignedStoreId && activeStores.some((s) => s.id === assignedStoreId)) {
      allowedSet.add(assignedStoreId)
    }
    // Combinar store_id + store_scope para soportar general_manager o manager multitienda
    if (Array.isArray(userRow.store_scope)) {
      const scopeNorm = new Set(userRow.store_scope.map(normalizeStoreToken).filter(Boolean))
      for (const s of activeStores) {
        if (
          scopeNorm.has(normalizeStoreToken(s.code)) ||
          scopeNorm.has(normalizeStoreToken(s.name)) ||
          scopeNorm.has(normalizeStoreToken(String(s.id)))
        ) {
          allowedSet.add(s.id)
        }
      }
      if (!assignedStoreId && allowedSet.size > 0) {
        assignedStoreId = Array.from(allowedSet)[0]
      }
    }
    allowedStoreIds = Array.from(allowedSet)

    if (allowedStoreIds.length === 0) {
      const error = 'Acceso denegado: Tu cuenta no tiene una sucursal activa asignada.'
      return {
        authorized: false,
        status: 403,
        error,
        response: NextResponse.json({ error }, { status: 403 })
      }
    }
  }

  if (
    options.targetStoreId !== undefined &&
    options.targetStoreId !== null &&
    !isGlobalAdmin &&
    !allowedStoreIds.includes(Number(options.targetStoreId))
  ) {
    const assignedStoreLabel =
      formatStoreDisplayName(activeStores.find((s) => s.id === assignedStoreId)) ||
      getInternalStoreNameById(assignedStoreId) ||
      'asignada'
    const error = `Acceso denegado: Tu cuenta solo tiene autorización sobre la sucursal ${assignedStoreLabel}.`
    return {
      authorized: false,
      status: 403,
      error,
      response: NextResponse.json({ error }, { status: 403 })
    }
  }

  return {
    authorized: true,
    status: 200,
    user: {
      id: String(userRow.id),
      email: String(userRow.email || tokenUser.email || ''),
      name: String(userRow.full_name || userRow.email || 'Staff'),
      role,
      isGlobalAdmin,
      assignedStoreId,
      allowedStoreIds
    }
  }
}
