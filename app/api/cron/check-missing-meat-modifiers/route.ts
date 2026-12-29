/**
 * @module app/api/cron/check-missing-meat-modifiers/route
 * @description Cron diario automatizado (`33 17 * * *` UTC — 09:33 AM PST / 10:33 AM PDT, justo después de
 *   `/api/cron/sync-pmix` y `/api/cron/sync-labor`) que audita todas las órdenes cerradas del día laboral anterior
 *   (`06:00 AM` a `05:59 AM` LA) donde se cobró `Side Order Carne` o `2 / 6 / 12 lb Meat` SIN especificar el tipo
 *   de carne en Toast POS, y notifica obligatoriamente desde `noreply@tacosgavilan.com` (`Sistema de Monitoreo`)
 *   al General Manager con copia al Supervisor, al Asistente del turno exacto (`AM` o `PM`) y a la Cajera involucrada
 *   (con copia ejecutiva estrictamente en `BCC` oculto).
 *
 * @businessRules
 *   - **Política de 1 Solo Correo Diario de Food Cost (2026-12-28)**: En ejecución automática de Vercel Cron
 *     (`25 17 * * *` UTC — 09:25 AM PST, antes del correo único de Carne Asada de las 09:33 AM) corre por defecto
 *     en `mode=db_only` (guarda todos los incidentes en `public.missing_meat_modifier_alerts` con **0 correos sueltos**,
 *     para que `/api/cron/daily-asada-supervisors-digest` incluya una sola línea resumen cuando existan órdenes sin carne).
 *   - Soporta `?mode=live_escalera` (o `?send_emails=true`) para envío manual por tienda/turno, `?mode=preview_carlos`
 *     para vista previa consolidada a `carlos@tacosgavilan.com`, `?dry_run=true`, `?date=YYYY-MM-DD`, `?store_id=...` y `?force_resend=true`.
 *
 * @dataFlow
 *   Vercel Cron (`25 17 * * *`) → `scanAndNotifyMissingMeatModifiers({ deliveryMode: 'db_only' })` → `public.missing_meat_modifier_alerts`
 *   (leído 8 min después por `/api/cron/daily-asada-supervisors-digest`).
 *
 * @notes
 *   - Protegido con `verifyStaffAuth(..., { allowedRoles: ['admin', 'supervisor'], allowCron: true })`.
 */

import { NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import {
  scanAndNotifyMissingMeatModifiers,
  type MissingMeatDeliveryMode,
} from '@/lib/inventory/missing-meat-modifier-alerts'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

async function handleMissingMeatCron(req: Request) {
  const auth = await verifyStaffAuth(req, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
  if (!auth.authorized) {
    return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
  }

  const startedAt = Date.now()
  try {
    const url = new URL(req.url)
    const dryRun = url.searchParams.get('dry_run') === 'true'
    const forceResend = url.searchParams.get('force_resend') === 'true'
    const businessDate = url.searchParams.get('date')?.trim() || null
    const storeId = url.searchParams.get('store_id')?.trim() || null
    const rawMode = url.searchParams.get('mode')?.trim()
    const explicitSendEmails = url.searchParams.get('send_emails') === 'true'
    const deliveryMode: MissingMeatDeliveryMode =
      rawMode === 'preview_carlos'
        ? 'preview_carlos'
        : rawMode === 'sample_single_to_carlos'
          ? 'sample_single_to_carlos'
          : rawMode === 'live_escalera' || explicitSendEmails
            ? 'live_escalera'
            : 'db_only'
    const previewToParam = url.searchParams.get('preview_to')?.trim()
    const previewCcParam = url.searchParams.get('preview_cc')?.trim()
    const previewTo = previewToParam
      ? previewToParam.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined
    const previewCc = previewCcParam
      ? previewCcParam.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined

    const result = await scanAndNotifyMissingMeatModifiers({
      businessDate,
      storeId,
      dryRun,
      deliveryMode,
      forceResend,
      previewTo,
      previewCc,
    })

    return NextResponse.json(
      {
        success: true,
        elapsedMs: Date.now() - startedAt,
        ...result,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (err: any) {
    console.error('[CRON /api/cron/check-missing-meat-modifiers] Error:', err)
    return NextResponse.json(
      { success: false, error: err?.message || 'Internal Server Error' },
      { status: 500 }
    )
  }
}

export async function GET(req: Request) {
  return handleMissingMeatCron(req)
}

export async function POST(req: Request) {
  return handleMissingMeatCron(req)
}
