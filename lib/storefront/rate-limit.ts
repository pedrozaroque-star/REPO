/**
 * @module lib/storefront/rate-limit
 * @description Limitador de frecuencia en memoria acotado (ventana deslizante, máx 2,000 cubetas) para
 * endpoints públicos/móviles que consumen credenciales de DoorDash, Toast, Supabase Auth o geocodificadores.
 *
 * @businessRules
 * - Clave sugerida: `${ruta}:${userId || ip}`. Rechaza con `retryAfterSeconds` cuando se excede el límite.
 * - `getClientIp` prioriza estrictamente `x-vercel-forwarded-for` (inyectado por Vercel Edge) y `x-real-ip`
 *   antes de `x-forwarded-for` para impedir evasión por encabezados falsificados del cliente.
 * - Acota el tamaño máximo del mapa (`MAX_RATE_LIMIT_BUCKETS = 2000`) purgando entradas expiradas o la más
 *   antigua para evitar fugas de memoria (*memory leaks*) en instancias calientes de Vercel.
 *
 * @dataFlow
 * - Route handler → `getClientIp(headers)` + `checkRateLimit(key, limit, windowMs)` → permitido / rechazado.
 *
 * @notes
 * - En Vercel (serverless) cada instancia tiene su propia memoria: es una defensa de mejor esfuerzo contra
 *   ráfagas y dobles toques, NO un límite global. Para un límite global usar un almacén compartido (Redis/DB).
 * - [2026-11-30] Wave 1A: endurecido `getClientIp` (`x-vercel-forwarded-for` primero) y tope `MAX_RATE_LIMIT_BUCKETS = 2000`.
 */

interface Bucket {
  hits: number[]
  windowMs: number
}

export const MAX_RATE_LIMIT_BUCKETS = 2000

const buckets = new Map<string, Bucket>()
let lastSweep = 0

function sweep(now: number, defaultWindowMs: number, force = false): void {
  if (!force && now - lastSweep < 60_000) return
  lastSweep = now
  for (const [key, b] of buckets) {
    const win = b.windowMs || defaultWindowMs
    b.hits = b.hits.filter((t) => now - t < win)
    if (b.hits.length === 0) buckets.delete(key)
  }
}

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  retryAfterSeconds: number
}

export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number,
  now: number = Date.now()
): RateLimitResult {
  const safeKey = String(key || 'unknown').slice(0, 160)
  sweep(now, windowMs, buckets.size >= MAX_RATE_LIMIT_BUCKETS && !buckets.has(safeKey))

  if (buckets.size >= MAX_RATE_LIMIT_BUCKETS && !buckets.has(safeKey)) {
    const oldestKey = buckets.keys().next().value
    if (oldestKey !== undefined) {
      buckets.delete(oldestKey)
    }
  }

  const bucket = buckets.get(safeKey) || { hits: [], windowMs }
  bucket.windowMs = windowMs
  bucket.hits = bucket.hits.filter((t) => now - t < windowMs)
  if (bucket.hits.length >= limit) {
    const oldest = bucket.hits[0]
    buckets.set(safeKey, bucket)
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000)),
    }
  }
  bucket.hits.push(now)
  buckets.set(safeKey, bucket)
  return { allowed: true, remaining: limit - bucket.hits.length, retryAfterSeconds: 0 }
}

/**
 * Obtiene la IP confiable del cliente priorizando cabeceras de infraestructura Vercel
 * (`x-vercel-forwarded-for` -> `x-real-ip` -> `x-forwarded-for`) sin confiar en ella para autorización.
 */
export function getClientIp(headers: Headers): string {
  const vercelFwd = headers.get('x-vercel-forwarded-for') || ''
  const firstVercel = vercelFwd.split(',')[0]?.trim()
  if (firstVercel) return firstVercel.slice(0, 64)

  const realIp = headers.get('x-real-ip')?.trim()
  if (realIp) return realIp.slice(0, 64)

  const fwd = headers.get('x-forwarded-for') || ''
  const firstFwd = fwd.split(',')[0]?.trim()
  return firstFwd ? firstFwd.slice(0, 64) : 'unknown'
}

/** Solo para pruebas automatizadas. */
export function __resetRateLimitsForTests(): void {
  buckets.clear()
  lastSweep = 0
}
