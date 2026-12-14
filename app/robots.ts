/**
 * @module app/robots
 * @description Genera `/robots.txt` dinámico para Tacos Gavilan bloqueando la indexación y el rastreo
 *              de rutas internas (`/login`, `/admin`, `/api`, `/planificador`, `/inventory`, etc.)
 *              mientras mantiene accesibles únicamente las páginas públicas obligatorias para
 *              clientes, tiendas de aplicaciones (Google Play / App Store) y cumplimiento Twilio A2P.
 *
 * @businessRules
 * - Bloquea rastreadores públicos (`Googlebot`, `Applebot`, `Meta`, etc.) de `/login` y todo el panel
 *   interno SM TEG para reducir ruido de telemetría en `/admin/dispositivos` y evitar indexación accidental.
 * - Mantiene explícitamente permitidas las URLs públicas obligatorias: `/ordenar`, `/app/privacy`,
 *   `/app/terms`, `/app/support`, `/app/delete-account` y `/sms-alerts`.
 *
 * @dataFlow
 * - Next.js Metadata API -> `GET /robots.txt` -> bots/crawlers externos.
 *
 * @notes
 * - [2026-12-14] Creado tras auditoría forense de seguridad en `/admin/dispositivos` donde se detectaron
 *   rastreadores legítimos (Googlebot, Meta, Applebot) consultando `/login` por ausencia de `robots.txt`.
 */

import type { MetadataRoute } from 'next'

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: '*',
        allow: [
          '/ordenar',
          '/app/privacy',
          '/app/terms',
          '/app/support',
          '/app/delete-account',
          '/sms-alerts',
        ],
        disallow: [
          '/login',
          '/auth',
          '/admin',
          '/api',
          '/inicio',
          '/dashboard',
          '/inventory',
          '/planificador',
          '/checklists',
          '/inspecciones',
          '/reportes',
          '/estadisticas',
          '/configuracion',
          '/usuarios',
          '/tiendas',
          '/basecamp',
          '/gavilan-pos',
          '/miles',
          '/feedback',
          '/clientes',
          '/evaluacion',
          '/mantenimiento',
          '/tv',
          '/t/',
          '/tablet',
          '/order-ready-board',
          '/mis-horarios',
          '/training',
        ],
      },
    ],
  }
}
