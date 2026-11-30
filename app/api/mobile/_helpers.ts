/**
 * @module app/api/mobile/_helpers
 * @description Utilidades compartidas de autenticación JWT, respuestas JSON estructuradas, cabeceras CORS,
 * validación UUID, extracción confiable de IP y normalización segura de `items_json` para todos los endpoints
 * de la API móvil de Tacos Gavilan.
 *
 * @businessRules
 * - Valida estrictamente tokens Bearer contra Supabase Auth (`supabaseAdmin.auth.getUser`).
 * - Estandariza códigos de error (`VALIDATION_ERROR`, `TOAST_SCOPE_BLOCKED`, `PAYMENT_PROVIDER_DISABLED`, etc.).
 * - Preserva arreglos en `app_orders.items_json` mediante `normalizeItemsJsonRecord` para jamás corromper
 *   órdenes legacy/modernas al adjuntar metadatos operativos (`curbsideArrival`, `deliveryLogistics`, etc.).
 *
 * @dataFlow
 * - Petición HTTP entrante -> `getAuthUser` / `jsonOk` / `jsonError` -> Respuesta NextResponse con CORS.
 *
 * @notes
 * - Exporta `isAuthSuccess` como type guard seguro en TypeScript.
 * - 2026-11-19 (Paquete 2A): `jsonOk` acepta `extraHeaders` opcional y se exporta `PUBLIC_CACHE_HEADERS` (`public, s-maxage=300, stale-while-revalidate=600`) para catálogos públicos de solo lectura (`/api/mobile/stores`, `/api/mobile/menu`).
 * - 2026-11-30 (Wave 1A): Agregados `MOBILE_UUID_REGEX`, `extractTrustedClientIp`, `normalizeItemsJsonRecord` y `readBoundedJsonBody` para eliminar corrupción de `items_json` tipo Array y estandarizar validación de entrada.
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'

// ============================================================================
// Tipos y constantes compartidas para la API móvil
// ============================================================================

/** Resultado de autenticación exitoso */
interface AuthSuccess {
  userId: string
  email: string
}

/** Resultado de autenticación fallido */
interface AuthFailure {
  error: string
}

/** Tipo de retorno de getAuthUser */
type AuthResult = AuthSuccess | AuthFailure

/** Expresión regular estricta de UUID (v1-v5) */
export const MOBILE_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Extrae la IP confiable priorizando `x-vercel-forwarded-for` -> `x-real-ip` -> `x-forwarded-for`.
 */
export function extractTrustedClientIp(headers: Headers): string {
  const vercelFwd = headers.get('x-vercel-forwarded-for') || ''
  const firstVercel = vercelFwd.split(',')[0]?.trim()
  if (firstVercel) return firstVercel.slice(0, 64)
  const realIp = headers.get('x-real-ip')?.trim()
  if (realIp) return realIp.slice(0, 64)
  const fwd = headers.get('x-forwarded-for') || ''
  const firstFwd = fwd.split(',')[0]?.trim()
  return firstFwd ? firstFwd.slice(0, 64) : 'unknown'
}

/**
 * Normaliza `app_orders.items_json` a un objeto mutable sin corromper arreglos legacy.
 * Si el valor almacenado en Postgres es un Array (`[...]`), lo preserva intacto bajo `{ items: [...] }`.
 */
export function normalizeItemsJsonRecord(raw: unknown): Record<string, unknown> {
  if (Array.isArray(raw)) {
    return { items: raw }
  }
  if (typeof raw === 'object' && raw !== null) {
    return { ...(raw as Record<string, unknown>) }
  }
  return {}
}

/**
 * Lee y parsea un cuerpo JSON respetando un tope estricto de bytes para proteger Vercel/Supabase.
 */
export async function readBoundedJsonBody<T = unknown>(
  request: Request,
  maxBytes = 64 * 1024
): Promise<
  | { ok: true; body: T }
  | { ok: false; status: number; code: 'PAYLOAD_TOO_LARGE' | 'VALIDATION_ERROR'; message: string }
> {
  const declaredLen = Number(request.headers.get('content-length') || '0')
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return {
      ok: false,
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'El cuerpo de la solicitud excede el tamaño máximo permitido.',
    }
  }
  let text: string
  try {
    text = await request.text()
  } catch {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'No se pudo leer el cuerpo de la solicitud.',
    }
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return {
      ok: false,
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'El cuerpo de la solicitud excede el tamaño máximo permitido.',
    }
  }
  try {
    return { ok: true, body: JSON.parse(text) as T }
  } catch {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'Cuerpo JSON de solicitud inválido.',
    }
  }
}

// ============================================================================
// CORS Headers — Permitir acceso desde la app móvil (Expo)
// ============================================================================

/**
 * Genera los headers CORS necesarios para respuestas de la API móvil.
 * Expo/React Native usa fetch nativo, pero incluimos CORS para
 * compatibilidad con web y herramientas de prueba.
 */
export function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Gavilan-Client, Accept-Language',
    'Access-Control-Max-Age': '86400', // Caché de preflight por 24 horas
  }
}

/**
 * Respuesta para solicitudes OPTIONS (preflight CORS).
 * Todos los endpoints móviles deben exportar un handler OPTIONS que llame a esta función.
 */
export function corsResponse(): NextResponse {
  return new NextResponse(null, {
    status: 204,
    headers: corsHeaders(),
  })
}

// ============================================================================
// Autenticación — Verificar Bearer token con Supabase Auth
// ============================================================================

/**
 * Extrae y verifica el Bearer token del header Authorization.
 * Usa supabaseAdmin.auth.getUser() para validar el JWT de Supabase Auth.
 *
 * @returns AuthSuccess con userId y email si es válido, AuthFailure con mensaje de error si no.
 */
export async function getAuthUser(request: NextRequest): Promise<AuthResult> {
  const authHeader = request.headers.get('Authorization')

  if (!authHeader) {
    return { error: 'Token de autorización no proporcionado' }
  }

  // Formato esperado: "Bearer <token>"
  const parts = authHeader.split(' ')
  if (parts.length !== 2 || parts[0] !== 'Bearer') {
    return { error: 'Formato de autorización inválido. Use: Bearer <token>' }
  }

  const token = parts[1]

  try {
    const { data, error } = await supabaseAdmin.auth.getUser(token)

    if (error || !data.user) {
      return { error: 'Token inválido o expirado' }
    }

    return {
      userId: data.user.id,
      email: data.user.email ?? '',
    }
  } catch {
    return { error: 'Error al verificar el token de autenticación' }
  }
}

// ============================================================================
// Helpers de respuesta — Wrappers para respuestas JSON con CORS
// ============================================================================

/**
 * Headers de caché Edge CDN para endpoints públicos de solo lectura sin datos por usuario.
 */
export const PUBLIC_CACHE_HEADERS: Record<string, string> = {
  'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600',
}

/**
 * Crea una respuesta JSON exitosa con headers CORS incluidos (y cabeceras adicionales opcionales como Cache-Control).
 */
export function jsonOk<T extends Record<string, unknown>>(
  data: T,
  status = 200,
  extraHeaders?: Record<string, string>
): NextResponse {
  return NextResponse.json(
    { ok: true, ...data },
    {
      status,
      headers: extraHeaders ? { ...corsHeaders(), ...extraHeaders } : corsHeaders(),
    }
  )
}

/**
 * Crea una respuesta JSON de error con headers CORS incluidos.
 * Soporta opcionalmente un código estructurado de error (ej: VALIDATION_ERROR, TOAST_SCOPE_BLOCKED).
 */
export function jsonError(
  message: string,
  status = 400,
  code?: string,
  extra?: Record<string, unknown>
): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      error: message,
      ...(code ? { code } : {}),
      ...(extra || {})
    },
    { status, headers: corsHeaders() }
  )
}

/**
 * Type guard para verificar si el resultado de autenticación es exitoso.
 */
export function isAuthSuccess(result: AuthResult): result is AuthSuccess {
  return 'userId' in result
}
