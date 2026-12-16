/**
 * @module api/cron/monitor-minipc-health/route
 * @description Cron adaptativo de Vercel y endpoint administrativo para monitorear y predecir
 * fallas en la Mini PC de Audio Drive-Thru (LA Central y futuras sucursales con `drivethru_audio_pc`).
 *
 * @businessRules
 * - Acceso Fail-Closed: requiere header `Authorization: Bearer <CRON_SECRET>` válido (cuando `CRON_SECRET`
 *   está configurado) o sesión JWT administrativa válida (`verifyStaffAuth` con `allowedRoles: ['admin']`).
 * - Schedule adaptativo según horas pico reales de LA Central Drive-Thru (`dt_kore_sim_sessions`):
 *   * Horas pico / almuerzo / cena / trasnoche (`10:00 AM – 01:59 AM PST`, `18–23,0–9 UTC`): cada ~10 min (`8,18,27,35,48,57`).
 *   * Horas de madrugada / cierre / arranque (`02:00 AM – 09:59 AM PST`, `10–17 UTC`): cada ~30 min (`8,35`).
 * - Soporta `?dryRun=true` (solo diagnóstico sin guardar estado ni enviar alertas), `?skipNotify=true`,
 *   `?forceAlert=true` (solo pruebas controladas) y `?deviceId=<uuid>`.
 *
 * @dataFlow
 * - Vercel Cron (`Bearer CRON_SECRET`) o Admin JWT -> GET `/api/cron/monitor-minipc-health`
 *   -> `runMiniPcHealthCheck()` (`lib/minipc-health-sentinel.ts`) -> JSON report + Email/Push/Campana.
 *
 * @notes
 * - Escalonado estrictamente fuera de los minutos usados por Toast (`:02,:06,:12,:16...`) y Drive-Thru (`:04,:19,:38,:49`).
 * - Ultra-ligero en Supabase (`<25 ms`, solo 2 filas de `remote_fleet_devices` + 1 fila de `integrations` + 1 fila de `dt_kore_sim_sessions`, `0 SELECT *`).
 * - [2026-12-15] Incluye diagnóstico informativo seguro `AUDIO_CAPTURE_CLIPPING_WARNING` (`peakL/peakR >= 0.88` en `dt-shadow`) sin auto-remediaciones destructivas.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { runMiniPcHealthCheck, setMiniPcSentinelPaused } from '@/lib/minipc-health-sentinel'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function GET(req: NextRequest) {
  try {
    const cronSecret = (process.env.CRON_SECRET || '').trim()
    const authHeader = req.headers.get('authorization') || req.headers.get('Authorization') || ''
    const cronHeader = req.headers.get('x-cron-auth') || authHeader

    const isAuthorizedCron =
      cronSecret.length > 0 &&
      (cronHeader === `Bearer ${cronSecret}` || cronHeader === cronSecret)

    if (!isAuthorizedCron) {
      const staffAuth = await verifyStaffAuth(req, { allowedRoles: ['admin'], allowCron: false })
      if (!staffAuth.authorized) {
        return NextResponse.json(
          { success: false, error: staffAuth.error || 'No autorizado' },
          { status: staffAuth.status || 401 }
        )
      }
    }

    const { searchParams } = new URL(req.url)
    const action = (searchParams.get('action') || '').trim().toLowerCase()
    if (action === 'pause' || action === 'resume') {
      const reason = searchParams.get('reason') || null
      const state = await setMiniPcSentinelPaused(action === 'pause', reason)
      return NextResponse.json({
        success: true,
        action,
        ...state,
      })
    }

    const dryRun = searchParams.get('dryRun') === 'true'
    const forceAlert = searchParams.get('forceAlert') === 'true'
    const skipNotify = searchParams.get('skipNotify') === 'true'
    const deviceId = searchParams.get('deviceId') || null

    const report = await runMiniPcHealthCheck({
      dryRun,
      forceAlert,
      skipNotify,
      deviceId,
    })

    return NextResponse.json({
      success: true,
      status: report.paused ? 'PAUSED' : report.overallStatus,
      paused: Boolean(report.paused),
      report,
    })
  } catch (error: any) {
    console.error('[CRON MONITOR MINIPC HEALTH] Error:', error?.message || error)
    return NextResponse.json(
      { success: false, error: error?.message || 'Internal error' },
      { status: 500 }
    )
  }
}
