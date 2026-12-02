/**
 * @module lib/viele-auth
 * @description Módulo de autorización y control de acceso basado en roles (RBAC) para la API de Viele & Sons.
 *              Valida el JWT del usuario (teg_token), restringe el acceso según roles de negocio
 *              (admin, supervisor, manager, asistente) y aísla el alcance por sucursal (store scoping).
 *
 * @businessRules
 * - Marca oficial: Tacos Gavilan (estrictamente).
 * - Admin: Acceso ilimitado a todas las 15 sucursales activas.
 * - Supervisor: Acceso restringido exclusivamente a las sucursales definidas en su `store_scope`.
 * - Manager / Asistente: Acceso restringido exclusivamente a su propia sucursal (`store_id`).
 * - Cron jobs: Autorizados únicamente con `CRON_SECRET` configurado en `x-cron-auth` o `Authorization`.
 * - Fail-Closed: Sin secreto JWT configurado o sin token válido, se rechaza inmediatamente la petición (401/403/500).
 *
 * @dataFlow
 * - Request (Cookie 'teg_token' o Header 'Authorization') -> verifyVieleAuth() -> DecodedToken -> Verificación RBAC y Store ID.
 *
 * @notes
 * - [2026-09-21] Implementado para resolver el hallazgo #2 de la auditoría de seguridad Viele & Sons.
 */

import 'server-only';
import {
  checkDeviceRevocationStatus,
  extractTokenIssuedAtInfo,
  getCronSecret,
  getJwtSecret,
  resolveDeviceUidFromRequestOrCookies,
  safeTimingEqual,
  verifyAuthTokenAsync,
  DecodedToken,
} from './auth-server';
import { VIELE_PUBLIC_STORES, matchStoreIdWithScope } from './viele-stores-public';

export type VieleUserRole = 'admin' | 'supervisor' | 'manager' | 'asistente';

export interface VieleAuthResult {
  authorized: boolean;
  user?: DecodedToken;
  role?: VieleUserRole;
  isCron?: boolean;
  userStoreId?: number | null;
  allowedStoreIds?: number[];
  error?: string;
  status?: number;
}

export interface VerifyVieleAuthOptions {
  requiredStoreId?: number;
  allowCron?: boolean;
}

/**
 * Valida de forma asíncrona (fail-closed en cold start) la autenticación, revocación de sesión/dispositivo
 * y autorización RBAC de una petición para endpoints de Viele & Sons.
 *
 * @param request Objeto Request HTTP entrante
 * @param options Opciones de validación (requiredStoreId para validar sucursal, allowCron para cron jobs)
 */
export async function verifyVieleAuth(
  request: Request,
  options?: VerifyVieleAuthOptions
): Promise<VieleAuthResult> {
  const allowCron = options?.allowCron ?? false;
  const cronSecret = getCronSecret();

  const authHeader = request.headers.get('authorization') || request.headers.get('Authorization');
  const cookieHeader = request.headers.get('cookie') || request.headers.get('Cookie') || '';
  const cronHeader = request.headers.get('x-cron-auth') || authHeader || '';

  // 1. Verificación de Cron en tiempo constante si está permitido y configurado
  if (allowCron && cronSecret && cronHeader) {
    const isCronAuthorized =
      safeTimingEqual(cronHeader, `Bearer ${cronSecret}`) ||
      safeTimingEqual(cronHeader, cronSecret);
    if (isCronAuthorized) {
      return {
        authorized: true,
        isCron: true,
        role: 'admin',
        allowedStoreIds: Object.keys(VIELE_PUBLIC_STORES).map(Number)
      };
    }
  }

  // 2. Extracción de token de autenticación del usuario
  let token: string | null = null;
  if (authHeader?.startsWith('Bearer ')) {
    const bearer = authHeader.substring(7).trim();
    if (bearer && bearer !== 'null' && bearer !== 'undefined') {
      token = bearer;
    }
  }
  if (!token) {
    const cookieMatch = cookieHeader.match(/(?:^|;\s*)teg_token=([^;]+)/);
    if (cookieMatch?.[1]) {
      try {
        token = decodeURIComponent(cookieMatch[1].trim());
      } catch {
        token = cookieMatch[1].trim();
      }
    }
  }

  if (!token) {
    return {
      authorized: false,
      error: 'No autorizado: Token de autenticación no proporcionado',
      status: 401
    };
  }

  // 3. Fail-closed si falta secreto de JWT
  const jwtSecret = getJwtSecret();
  if (!jwtSecret) {
    console.error('❌ [verifyVieleAuth] Fail-closed: JWT_SECRET / SUPABASE_JWT_SECRET no configurado');
    return {
      authorized: false,
      error: 'No autorizado: Configuración de seguridad del servidor no disponible',
      status: 401
    };
  }

  // 4. Verificación criptográfica + estado activo + revocación de usuario y dispositivo (cold-start safe)
  const user = await verifyAuthTokenAsync(token, { checkDevice: false });
  if (!user) {
    return {
      authorized: false,
      error: 'No autorizado: Token inválido, expirado o revocado',
      status: 401
    };
  }

  if (user.sub !== 'internal-cron') {
    const { iatMs: tokenIatMs, hasMs: tokenHasMs } = extractTokenIssuedAtInfo(user as any);
    const deviceUid = await resolveDeviceUidFromRequestOrCookies(request);
    if (deviceUid) {
      const devRev = await checkDeviceRevocationStatus(deviceUid, tokenIatMs, tokenHasMs);
      if (devRev.blocked || devRev.revoked) {
        return {
          authorized: false,
          error: devRev.blocked
            ? 'Acceso denegado: Dispositivo bloqueado por un administrador'
            : 'No autorizado: Sesión revocada por un administrador',
          status: 401
        };
      }
    }
  }

  // 5. Extracción y validación de rol
  const rawRole = (user.user_role || (user as any).role || user.user_metadata?.role || '').toLowerCase();
  const validRoles: VieleUserRole[] = ['admin', 'supervisor', 'manager', 'asistente'];
  
  // Normalizar variaciones de roles en español
  let role: VieleUserRole | null = null;
  if (rawRole === 'admin' || rawRole === 'administrador') role = 'admin';
  else if (rawRole === 'supervisor') role = 'supervisor';
  else if (rawRole === 'manager' || rawRole === 'gerente') role = 'manager';
  else if (rawRole === 'asistente' || rawRole === 'assistant') role = 'asistente';

  if (!role || !validRoles.includes(role)) {
    return {
      authorized: false,
      error: 'Acceso denegado: Rol no autorizado para operaciones de Viele & Sons',
      status: 403
    };
  }

  const allStoreIds = Object.keys(VIELE_PUBLIC_STORES).map(Number);
  const metadata = user.user_metadata || {};
  const userStoreId = metadata.store_id ?? (user as any).store_id ?? null;
  const storeScope = metadata.store_scope ?? (user as any).store_scope ?? null;

  // 6. Validación de alcance de tiendas (Store Scoping)
  let allowedStoreIds: number[] = [];

  if (role === 'admin') {
    allowedStoreIds = allStoreIds;
  } else if (role === 'supervisor') {
    allowedStoreIds = allStoreIds.filter(sid => matchStoreIdWithScope(sid, storeScope));
  } else {
    // Manager o Asistente
    if (userStoreId) {
      allowedStoreIds = [Number(userStoreId)];
    } else if (storeScope) {
      allowedStoreIds = allStoreIds.filter(sid => matchStoreIdWithScope(sid, storeScope));
    }
  }

  // 7. Si se requiere una sucursal específica, validar que el usuario tenga permiso sobre ella
  if (options?.requiredStoreId) {
    const reqSid = Number(options.requiredStoreId);
    if (!allowedStoreIds.includes(reqSid)) {
      return {
        authorized: false,
        error: `Acceso denegado: No tienes autorización para operar la sucursal #${reqSid} (${VIELE_PUBLIC_STORES[reqSid]?.storeName || 'Desconocida'})`,
        status: 403
      };
    }
  }

  return {
    authorized: true,
    user,
    role,
    userStoreId: userStoreId ? Number(userStoreId) : null,
    allowedStoreIds
  };
}
