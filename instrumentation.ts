/**
 * @module instrumentation
 * @description Hook de arranque de Next.js 16 (Node.js runtime) para pre-calentar en memoria
 *              las cachés de revocación de dispositivos (`system_devices`) y estado activo de
 *              usuarios administrativos (`public.users`) antes de la primera petición HTTP.
 *
 * @businessRules
 * - Ejecuta únicamente en el runtime Node.js (`process.env.NEXT_RUNTIME === 'nodejs'`), nunca en Edge.
 * - Protege Supabase `ci_small` (2 GB RAM): solo ejecuta 2 consultas acotadas sobre índices
 *   (`idx_system_devices_revocation` y `public.users` con `LIMIT 500`) con timeout máximo de 4 segundos
 *   y fallo silencioso no bloqueante para jamás impedir el inicio del servidor.
 *
 * @dataFlow
 * - Next.js server boot -> `register()` -> `warmAuthRevocationCaches()` (`lib/auth-server.ts`) ->
 *   RAM caches (`revokedDevicesState`, `activeUserStatusCache`).
 *
 * @notes
 * - [2026-12-02] Creado junto al endurecimiento cold-start fail-closed de `verifyStaffAuth` y
 *   `verifyAdminAuthAsync` para eliminar ventanas de latencia o arranque en frío en Vercel.
 */

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  try {
    const { warmAuthRevocationCaches } = await import('@/lib/auth-server')
    await Promise.race([
      warmAuthRevocationCaches(),
      new Promise<void>((resolve) => setTimeout(resolve, 4_000)),
    ])
  } catch {
    // Arranque siempre resiliente: las rutas asíncronas volverán a hidratar bajo demanda
  }
}
