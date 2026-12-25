/**
 * @module api/cron/ubereats-holiday-watchdog/route
 * @description Cron horario de Vercel (`58 * * * *`) y endpoint administrativo para ejecutar el Escudo y
 * Monitor Forense de Horarios en Uber Eats (`lib/ubereats-holiday-watchdog.ts`). Detecta y auto-repara
 * cierres totales no autorizados (`00:00–00:00`) o borrados de días festivos oficiales en las 15 sucursales.
 *
 * @businessRules
 * - Acceso Fail-Closed: requiere header `Authorization: Bearer <CRON_SECRET>` válido o sesión JWT de `admin`.
 * - Soporta parámetros de inspección segura: `?dryRun=true`, `?autoRepair=false`, `?storeId=14`, `?skipEmail=true`.
 * - En ejecuciones normales sin anomalías NO escribe en base de datos ni envía correos.
 * - Ante anomalías, registra la evidencia forense en `public.ubereats_holiday_watchdog_events`, repara los
 *   horarios en vivo (si `autoRepair !== false`) y notifica por correo a `carlos@tacosgavilan.com`.
 *
 * @dataFlow
 * - Vercel Cron (`58 * * * *`) o Admin JWT -> GET `/api/cron/ubereats-holiday-watchdog`
 *   -> `runUberEatsHolidayWatchdog()` -> JSON report.
 *
 * @notes
 * - Escalonado en el minuto `:58` para evitar colisión con el resto de los crons en `vercel.json`.
 * - Fix 2026-12-24: En víspera y día de cualquiera de los 7 festivos oficiales (`todayLA` o `tomorrowLA`),
 *   también ejecuta verificación y auto-reparación horaria de **Grubhub y DoorDash** (`syncUpcomingHolidaysAcrossPlatforms`)
 *   para impedir que publicaciones en Toast borren horarios especiales el mismo día festivo.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { runUberEatsHolidayWatchdog } from '@/lib/ubereats-holiday-watchdog'
import {
    getTodayDateLA,
    shiftDateUTC,
    syncUpcomingHolidaysAcrossPlatforms,
    type HolidaySyncReport,
} from '@/lib/holiday-platform-sync'
import { getOfficialStoreHolidaySchedule } from '@/lib/holidays'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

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
        const dryRun = searchParams.get('dryRun') === 'true'
        const autoRepair = searchParams.get('autoRepair') !== 'false'
        const skipEmail = searchParams.get('skipEmail') === 'true'
        const rawStoreId = searchParams.get('storeId')
        const parsedStoreId = rawStoreId ? Number(rawStoreId) : null
        const storeId = parsedStoreId && Number.isInteger(parsedStoreId) && parsedStoreId > 0 ? parsedStoreId : null

        const report = await runUberEatsHolidayWatchdog({
            dryRun,
            autoRepair,
            skipEmail,
            storeId,
        })

        // En víspera y día de cualquiera de los 7 festivos oficiales, vigilar también Grubhub y DoorDash cada hora
        let holidayMultiPlatformGuard: HolidaySyncReport | null = null
        const todayLA = getTodayDateLA()
        const tomorrowLA = shiftDateUTC(todayLA, 1)
        const isHolidayOrEve = Boolean(
            getOfficialStoreHolidaySchedule(todayLA) ||
            getOfficialStoreHolidaySchedule(tomorrowLA)
        )
        if (isHolidayOrEve && !storeId) {
            try {
                holidayMultiPlatformGuard = await syncUpcomingHolidaysAcrossPlatforms({
                    dryRun: dryRun || !autoRepair,
                    platforms: ['grubhub', 'doordash'],
                    skipEmail,
                })
            } catch (guardErr: any) {
                console.error('[CRON HOLIDAY MULTI-PLATFORM GUARD] Error:', guardErr?.message || guardErr)
            }
        }

        return NextResponse.json({
            success: true,
            report,
            holidayMultiPlatformGuard,
        })
    } catch (error: any) {
        console.error('[CRON UBEREATS HOLIDAY WATCHDOG] Error:', error?.message || error)
        return NextResponse.json(
            { success: false, error: error?.message || 'Internal error' },
            { status: 500 }
        )
    }
}
