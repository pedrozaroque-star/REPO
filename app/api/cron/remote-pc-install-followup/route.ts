/**
 * @module api/cron/remote-pc-install-followup/route
 * @description Cron automático cada 2 días (`29 16 *\/2 * *`, 8:29 AM PST / 9:29 AM PDT) y endpoint
 *              administrativo para dar seguimiento a las sucursales de Tacos Gavilan cuya PC de Oficina
 *              aún no se conecta a Control Remoto, hasta completar las 15/15 locaciones.
 *
 * @businessRules
 * - Acceso Fail-Closed: requiere header `Authorization: Bearer <CRON_SECRET>` válido o sesión JWT Admin.
 * - Arranca desarmado (`armed: false`) hasta aprobación explícita del correo TEST (`?testTo=carlos@tacosgavilan.com`).
 * - Soporta `?action=arm`, `?action=disarm`, `?testTo=<email>&sampleStore=<CODE>`, `?dryRun=true` y `?forceRun=true`.
 * - Se auto-desactiva en cuanto las 15/15 PCs de oficina reportan latido (`last_heartbeat_at IS NOT NULL`).
 *
 * @dataFlow
 * - Vercel Cron o Admin -> GET `/api/cron/remote-pc-install-followup` -> `lib/remote-pc-rollout-followup.ts`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import {
  runRemotePcInstallFollowup,
  setRemotePcRolloutArmed,
} from '@/lib/remote-pc-rollout-followup'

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
    if (action === 'arm' || action === 'disarm') {
      const state = await setRemotePcRolloutArmed(action === 'arm')
      return NextResponse.json({
        success: true,
        action,
        ...state,
      })
    }

    const dryRun = searchParams.get('dryRun') === 'true'
    const forceRun = searchParams.get('forceRun') === 'true'
    const testTo = searchParams.get('testTo') || null
    const sampleStoreCode = searchParams.get('sampleStore') || null

    const report = await runRemotePcInstallFollowup({
      dryRun,
      forceRun,
      testTo,
      sampleStoreCode,
    })

    return NextResponse.json({
      success: true,
      report,
    })
  } catch (error: any) {
    console.error('[CRON REMOTE PC INSTALL FOLLOWUP] Error:', error?.message || error)
    return NextResponse.json(
      { success: false, error: error?.message || 'Internal error' },
      { status: 500 }
    )
  }
}
