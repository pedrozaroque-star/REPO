/**
 * @module app/api/cron/check-portion-alerts/route
 * @description Cron diario automatizado (`53 17 * * *` UTC — 09:53 AM PST / 10:53 AM PDT, justo después de
 *   `/api/cron/sync-pmix` y `/api/cron/sync-food-cost`) que ejecuta el Balance de Masas Telescópico de 7 días
 *   en las 15 sucursales para Carne Asada (prioridad #1) y las otras 7 proteínas activas, persiste alertas
 *   idempotentes en `public.portion_control_alerts`, marca vencimientos SLA (>24h) y despacha **1 único correo
 *   diario consolidado por sucursal con exceso** hacia su General Manager + Asistentes (`CC`: Supervisor + Roberto + Gonzalo,
 *   `BCC`: Carlos; jamás Raquel, Erick Velazquez ni Eliseo).
 *
 * @businessRules
 *   - **Política Obligatoria Sin Saturación (2026-11-30)**:
 *     * Los correos individuales por cada carne (`scanPortionControlAlerts` / `enforceOverduePortionAlerts`)
 *       permanecen apagados (`sendEmails: false`) para evitar tormentas de ~94 correos/48h.
 *     * En su lugar, `dispatchConsolidatedDailyManagerPortionAlerts()` agrupa TODAS las carnes con exceso de
 *       una misma tienda en **máximo 1 correo diario por sucursal** + 1 notificación in-app consolidada,
 *       asegurando que ningún Manager quede sin enterarse de excesos reales.
 *   - **Idempotencia Estricta**: `UNIQUE(store_id, period_start, period_end, meat_key)` en `portion_control_alerts`
 *     + registro `daily_manager_portion_alerts_state` en `public.integrations` + `email_sent_at` por alerta.
 *   - **Modo Seguro de Pruebas**: Soporta `?dry_run=true` (cero escrituras/envíos), `?send_emails=false` (solo DB)
 *     y `?test_to=...@tacosgavilan.com` (envía vista previa aislada sin tocar `email_sent_at` ni notificar tiendas).
 *
 * @dataFlow
 *   Vercel Cron (`53 17 * * *`) → `GET/POST /api/cron/check-portion-alerts`
 *   → `scanPortionControlAlerts({ sendEmails: false })` + `enforceOverduePortionAlerts({ sendEmails: false })`
 *   → `dispatchConsolidatedDailyManagerPortionAlerts()` → `sendSystemEmail()` (`noreply@tacosgavilan.com`).
 *
 * @notes
 *   - Protegido con `verifyStaffAuth(..., { allowedRoles: ['admin', 'supervisor'], allowCron: true })`.
 *   - [2026-11-27] El correo ejecutivo "Resumen Semanal de Sobrantes" (Lunes–Domingo, ES + EN) vive en
 *     `/api/cron/weekly-sobrantes-digest` (lunes 10:00 AM hora California).
 *   - [2026-11-30] Activado despacho diario consolidado obligatorio a General Managers (máx. 1 correo/día/tienda)
 *     con protección anti-rebotes vía `lib/email-recipient-guard.ts` y precio tienda USD.
 *   - [2026-12-28] Política de **1 Solo Correo Diario de Food Cost (Fase Carne Asada)**: en corrida automática de cron
 *     los correos diarios por tienda de las 8 carnes quedan pausados por defecto (`send_emails=false` salvo que se pase
 *     `?send_emails=true` o `?test_to=...`), manteniendo el 100% del cálculo y persistencia en `public.portion_control_alerts`
 *     para la plataforma web sin saturar a Supervisores ni Managers.
 */

import { NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import {
  scanPortionControlAlerts,
  validateTestToEmail,
} from '@/lib/inventory/portion-control-alerts'
import { enforceOverduePortionAlerts } from '@/lib/inventory/portion-discipline-policy'
import { dispatchConsolidatedDailyManagerPortionAlerts } from '@/lib/inventory/manager-portion-alerts-email'
import { loadToastMeatContext } from '@/lib/inventory/toast-meat-sold-resolver'
import { addDaysIso, getBusinessDateLA, isValidIsoDate } from '@/lib/inventory/food-cost-sales-resolver'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

async function handleCheckPortionAlerts(req: Request) {
  const auth = await verifyStaffAuth(req, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
  if (!auth.authorized) {
    return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
  }

  const startedAt = Date.now()
  try {
    const url = new URL(req.url)
    const dryRun = url.searchParams.get('dry_run') === 'true'
    const forceResend = url.searchParams.get('force_resend') === 'true'
    const storeId = url.searchParams.get('store_id')?.trim() || null
    const endDate = url.searchParams.get('date')?.trim() || url.searchParams.get('end_date')?.trim() || null
    const startDate = url.searchParams.get('start_date')?.trim() || null
    const spanDays = Math.max(1, Math.min(35, Number(url.searchParams.get('span_days')) || 7))
    const meatKey = url.searchParams.get('meat_key')?.trim() || null
    const rawTestTo = url.searchParams.get('test_to')?.trim() || null
    const enableEmails = url.searchParams.get('send_emails') === 'true' || Boolean(rawTestTo)
    const disableEmails = !enableEmails

    const testCheck = validateTestToEmail(rawTestTo)
    if (!testCheck.valid) {
      return NextResponse.json({ error: testCheck.error }, { status: 400 })
    }

    // Pre-cargar UNA SOLA VEZ `loadToastMeatContext` (fragmentado <= 15 filas/lote) para compartirlo
    // entre `scanPortionControlAlerts` y el resto del flujo (corta RAM/IO a la mitad).
    const todayLA = getBusinessDateLA()
    const yesterdayLA = addDaysIso(todayLA, -1)
    const resolvedEnd = endDate && isValidIsoDate(endDate) && endDate <= yesterdayLA ? endDate : yesterdayLA
    const rawStart = startDate && isValidIsoDate(startDate) && startDate <= resolvedEnd ? startDate : addDaysIso(resolvedEnd, -(spanDays - 1))
    const minAllowedStart = addDaysIso(resolvedEnd, -34)
    const resolvedStart = rawStart < minAllowedStart ? minAllowedStart : rawStart

    const parsedStoreNum = storeId && /^\d+$/.test(storeId) ? [Number(storeId)] : undefined
    const sharedToastMeatCtx = await loadToastMeatContext({
      storeNumericIds: parsedStoreNum,
      minDate: addDaysIso(resolvedStart, -3),
      maxDate: resolvedEnd,
      reconcileQbInvoices: true,
    })

    // 1. Escanear y persistir alertas en DB (sendEmails: false -> nunca dispara 1 correo por proteína)
    const result = await scanPortionControlAlerts({
      storeId,
      startDate: resolvedStart,
      endDate: resolvedEnd,
      spanDays,
      meatKey,
      dryRun,
      sendEmails: false,
      forceResend,
      testTo: null,
      toastMeatCtx: sharedToastMeatCtx,
      reconcileQbInvoices: false,
    })

    // 2. Actualizar vencimientos SLA (>24h) en DB sin tormenta de correos individuales
    const overdueEnforcement = await enforceOverduePortionAlerts({
      dryRun,
      sendEmails: false,
      storeId,
      testTo: null,
    })

    // 3. Despachar 1 único correo diario consolidado por sucursal hacia Manager + Asistentes (CC Supervisor + Gonzalo, BCC Carlos)
    const consolidatedDispatch = disableEmails
      ? { dispatches: [], sentCount: 0, skippedDuplicateCount: 0, failedCount: 0 }
      : await dispatchConsolidatedDailyManagerPortionAlerts({
          triggeredAlerts: result.triggeredAlerts,
          periodEnd: result.periodEnd,
          dryRun,
          forceResend,
          testTo: testCheck.email,
        })

    return NextResponse.json(
      {
        success: consolidatedDispatch.failedCount === 0,
        elapsedMs: Date.now() - startedAt,
        periodStart: result.periodStart,
        periodEnd: result.periodEnd,
        dryRun: result.dryRun,
        evaluatedSpans: result.evaluatedSpans,
        triggeredCount: result.triggeredAlerts.length,
        persistedCount: result.persistedCount,
        managerEmailsSentCount: consolidatedDispatch.sentCount,
        managerEmailsSkippedDuplicatesCount: consolidatedDispatch.skippedDuplicateCount,
        managerEmailsFailedCount: consolidatedDispatch.failedCount,
        managerDispatches: consolidatedDispatch.dispatches,
        overdueDetectedCount: overdueEnforcement.overdueDetectedCount,
        overdueEscalatedCount: overdueEnforcement.overdueEscalatedCount,
        triggeredAlerts: result.triggeredAlerts,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (err: any) {
    console.error('[CRON /api/cron/check-portion-alerts] Error:', err)
    return NextResponse.json(
      { success: false, error: err?.message || 'Internal Server Error' },
      { status: 500 }
    )
  }
}

export async function GET(req: Request) {
  return handleCheckPortionAlerts(req)
}

export async function POST(req: Request) {
  return handleCheckPortionAlerts(req)
}
