/**
 * @module api/cron/sync-delivery-reconciliation
 * @description Cron Job automatizado diario para sincronizar la conciliación de plataformas Delivery
 *              (Toast POS + Grubhub Merchant API + Uber Eats Merchant Headless API + DoorDash Merchant API)
 *              en las 15 sucursales de Tacos Gavilan sin requerir pestañas de Chrome abiertas.
 *
 * @businessRules
 * - Ejecución diaria escalonada en 3 lotes en `vercel.json` (`5 15 * * *`, `15 15 * * *`, `25 15 * * *` UTC = 7:05/7:15/7:25 AM PST)
 *   procesando 5 sucursales por corrida (~2.5 min < 300s `maxDuration` de Vercel) para evitar timeouts serverless.
 * - Sincroniza una ventana móvil de los últimos 7 días operativos (6:00 AM a 5:59 AM PT) más los cortes
 *   semanales recientes para mantener al día los depósitos bancarios y las pólizas de QuickBooks (`JournalEntry`).
 * - Opera de forma Server-to-Server (S2S) + sesiones cifradas con AES-256-GCM en Supabase (`integrations`):
 *   1. Toast POS: OAuth2 Client Credentials (`TOAST_CLIENT_ID` / `TOAST_CLIENT_SECRET`).
 *   2. Grubhub: Token Bearer S2S + autorrenovación automática `POST /auth/refresh` vía `refresh_token` cifrado en `integrations.grubhub_merchant`.
 *   3. Uber Eats: Sesión cifrada S2S en `integrations.ubereats_merchant` (`getNetSalesByOrder` + `getHistoricOrders`) con persistencia de `Set-Cookie` rotado (`jwt-session-uem`).
 *   4. DoorDash: Sesión cifrada S2S en `integrations.doordash_merchant` (`payout_summaries` y `transactions`) con persistencia de `Set-Cookie` rotado.
 * - Alertas proactivas y de caída silenciosa (`sendDeliverySyncAlertEmail` vía `noreply@tacosgavilan.com` -> `ap@tacosgavilan.com` y `carlos@tacosgavilan.com`, deduplicadas 24h):
 *   * `AUTH_EXPIRED`: en cualquier lote si falla autenticación (`401`/`403`/expiración/descifrado) en DoorDash, Uber Eats o Grubhub.
 *   * `PROACTIVE_DAY10`: en el lote final (`batch=3` o corrida completa sin lotes) si `sessionCapturedAtByPlatform.UBER_EATS` alcanza `>= 10` días (antes de la expiración del `sid` al Día 11).
 *   * `ZERO_ORDERS`: en el lote final verifica el día operativo PT cerrado anterior en las 15 tiendas (`COUNT` ligero sin `SELECT *`); alerta si `DOORDASH` o `UBER_EATS` tiene `0` órdenes de plataforma mientras existen órdenes `TOAST_ONLY > 0`.
 *
 * @dataFlow
 * Vercel Cron (`?batch=1..3&batches=3`) -> GET `/api/cron/sync-delivery-reconciliation` -> `reconcileAndPersistDeliveryData` -> Supabase + Alertas `sendDeliverySyncAlertEmail`
 *
 * @notes
 * - Soporta filtro opcional `?storeId=14`, `?batch=1&batches=3` o `?days=7` para corridas manuales o focalizadas.
 * - Upgrade 2026-11-30: Cableadas alertas proactivas `AUTH_EXPIRED`, `PROACTIVE_DAY10` (Uber Eats Día 10) y `ZERO_ORDERS` (día cerrado PT previo con `COUNT` acotado, cero `SELECT *`).
 */

import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { authorizeDeliveryReconciliationRequest } from '@/lib/auth-server'
import {
  type DeliveryPlatformCode,
  addDaysToDateStr,
  reconcileAndPersistDeliveryData,
  sendDeliverySyncAlertEmail,
  toOperationalBusinessDate,
} from '@/lib/delivery-reconciliation'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

function formatIsoDatePT(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d)
}

const AUTH_ERROR_REGEX =
  /expirad|cerrad|401|403|no conectad|descifrar|integration_encryption_key|no disponible|inv[aá]lid|bloquead|reconexi|unauthorized|forbidden/i

function detectAuthErrorForPlatform(
  platform: DeliveryPlatformCode,
  summary: Awaited<ReturnType<typeof reconcileAndPersistDeliveryData>>
): string | null {
  const platTokens =
    platform === 'DOORDASH'
      ? ['doordash']
      : platform === 'UBER_EATS'
        ? ['uber']
        : ['grubhub']

  if (summary.encryptionKeyMissing && (platform === 'DOORDASH' || platform === 'UBER_EATS')) {
    return 'INTEGRATION_ENCRYPTION_KEY no está configurada en el servidor para descifrar la sesión.'
  }

  for (const errMsg of summary.syncErrors || []) {
    const lower = String(errMsg || '').toLowerCase()
    if (platTokens.some((tok) => lower.includes(tok)) && AUTH_ERROR_REGEX.test(lower)) {
      return String(errMsg)
    }
  }

  for (const cov of summary.platformCoverage || []) {
    if (cov.platform !== platform) continue
    if (cov.status !== 'FAILED' && cov.status !== 'NOT_CONNECTED') continue
    const causeText = String(cov.cause_es || cov.cause_en || cov.cause || '')
    if (AUTH_ERROR_REGEX.test(causeText)) {
      return causeText
    }
  }

  return null
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    const storeIdParam = searchParams.get('storeId')
    const batchParam = Number(searchParams.get('batch') || 0)
    const totalBatchesParam = Math.min(Math.max(Number(searchParams.get('batches') || 3), 1), 15)
    const daysParam = Math.min(Math.max(Number(searchParams.get('days') || 7), 1), 14)

    const requestedStoreId =
      storeIdParam && Number.isFinite(Number(storeIdParam)) && Number(storeIdParam) > 0
        ? Number(storeIdParam)
        : null

    const auth = await authorizeDeliveryReconciliationRequest(request, supabaseAdmin, {
      permission: 'sync',
      allowCron: true,
      targetStoreIds: requestedStoreId ? [requestedStoreId] : [],
      requireAllStores: !requestedStoreId,
    })
    if (!auth.authorized) {
      return NextResponse.json(
        { success: false, error: auth.error || 'No autorizado para ejecutar cron de conciliación delivery', code: auth.code },
        { status: auth.status || 401 }
      )
    }

    const now = new Date()
    const endDate = formatIsoDatePT(now)
    const startObj = new Date(now.getTime() - daysParam * 86400000)
    const startDate = formatIsoDatePT(startObj)

    let storeIds: number[] = []
    let activeBatchInfo: { batch: number; totalBatches: number } | null = null
    if (requestedStoreId) {
      storeIds = [requestedStoreId]
    } else {
      const { data: stores } = await supabaseAdmin
        .from('stores')
        .select('id')
        .order('id', { ascending: true })
      const allStoreIds = (stores || []).map((s: any) => Number(s.id)).filter((id: number) => id > 0)
      if (Number.isFinite(batchParam) && batchParam >= 1 && batchParam <= totalBatchesParam) {
        const chunkSize = Math.max(1, Math.ceil(allStoreIds.length / totalBatchesParam))
        const startIdx = (batchParam - 1) * chunkSize
        storeIds = allStoreIds.slice(startIdx, startIdx + chunkSize)
        activeBatchInfo = { batch: batchParam, totalBatches: totalBatchesParam }
      } else {
        storeIds = allStoreIds
      }
    }

    const summary = await reconcileAndPersistDeliveryData({
      storeIds,
      startDate,
      endDate,
      syncToast: true,
      syncGrubhubLive: true,
      syncChromePlatforms: true,
    })

    // Evaluar alertas operativas (AUTH_EXPIRED en cualquier lote; PROACTIVE_DAY10 y ZERO_ORDERS en lote final / corrida completa)
    const alertsDispatched: Array<{
      platform: DeliveryPlatformCode
      alertType: 'AUTH_EXPIRED' | 'PROACTIVE_DAY10' | 'ZERO_ORDERS'
      sent: boolean
      skippedReason?: string
    }> = []

    try {
      const authAlertedPlatforms = new Set<DeliveryPlatformCode>()
      for (const plat of ['DOORDASH', 'UBER_EATS', 'GRUBHUB'] as const) {
        const authErr = detectAuthErrorForPlatform(plat, summary)
        if (!authErr) continue
        authAlertedPlatforms.add(plat)
        const res = await sendDeliverySyncAlertEmail({
          platform: plat,
          alertType: 'AUTH_EXPIRED',
          reasonEs: `El Cron diario de conciliación detectó una falla de autenticación o sesión expirada en ${plat}: ${authErr}`,
          reasonEn: `The daily delivery reconciliation Cron detected an authentication failure or expired session on ${plat}: ${authErr}`,
        })
        alertsDispatched.push({ platform: plat, alertType: 'AUTH_EXPIRED', ...res })
      }

      const isFinalOrFullRun =
        !requestedStoreId &&
        (!activeBatchInfo || activeBatchInfo.batch === activeBatchInfo.totalBatches)

      if (isFinalOrFullRun) {
        // (a) Aviso preventivo Día 10 para Uber Eats (`sid` expira ~Día 11)
        if (!authAlertedPlatforms.has('UBER_EATS')) {
          const { data: metaRows } = await supabaseAdmin
            .from('integrations')
            .select('service_name, access_token, expires_at, updated_at')
            .in('service_name', ['delivery_sync_status', 'ubereats_merchant'])
            .limit(4)

          const statusRow = (metaRows || []).find((r: any) => r.service_name === 'delivery_sync_status')
          const uberRow = (metaRows || []).find((r: any) => r.service_name === 'ubereats_merchant')

          let uberCapturedIso: string | null = null
          if (statusRow?.access_token) {
            try {
              const parsed = JSON.parse(statusRow.access_token)
              if (typeof parsed?.sessionCapturedAtByPlatform?.UBER_EATS === 'string') {
                uberCapturedIso = parsed.sessionCapturedAtByPlatform.UBER_EATS
              }
            } catch {}
          }
          if (!uberCapturedIso && uberRow?.expires_at) {
            const expMs = Date.parse(String(uberRow.expires_at))
            if (Number.isFinite(expMs) && expMs > 86400000 && expMs <= Date.now() + 15 * 86400000) {
              uberCapturedIso = new Date(expMs - 11 * 86400000).toISOString()
            }
          }
          if (!uberCapturedIso && uberRow?.updated_at) {
            uberCapturedIso = String(uberRow.updated_at)
          }

          if (uberCapturedIso) {
            const ageDays = (Date.now() - Date.parse(uberCapturedIso)) / 86400000
            if (Number.isFinite(ageDays) && ageDays >= 10) {
              const roundedDays = Math.floor(ageDays)
              const res = await sendDeliverySyncAlertEmail({
                platform: 'UBER_EATS',
                alertType: 'PROACTIVE_DAY10',
                reasonEs: `La sesión de Uber Eats lleva ${roundedDays} días desde su última captura (${uberCapturedIso.slice(0, 10)}). El cookie maestro "sid" suele expirar alrededor del Día 11. Abre el perfil de Chrome de ap@tacosgavilan.com 30 segundos hoy para renovarla antes de que caduque.`,
                reasonEn: `The Uber Eats session is ${roundedDays} days old (last captured ${uberCapturedIso.slice(0, 10)}). Uber's master "sid" cookie typically expires around Day 11. Please open the ap@tacosgavilan.com Chrome profile for 30 seconds today to refresh it before expiry.`,
              })
              alertsDispatched.push({ platform: 'UBER_EATS', alertType: 'PROACTIVE_DAY10', ...res })
            }
          }
        }

        // (b) Detector de caída silenciosa (`ZERO_ORDERS`) en el día operativo PT cerrado anterior (15 tiendas, COUNT ligero sin SELECT *)
        const todayOpPT = toOperationalBusinessDate(now.toISOString())
        const priorClosedDate = addDaysToDateStr(todayOpPT, -1)

        for (const plat of ['DOORDASH', 'UBER_EATS'] as const) {
          if (authAlertedPlatforms.has(plat)) continue
          const [{ count: realPlatformCount, error: realErr }, { count: toastOnlyCount, error: toastErr }] =
            await Promise.all([
              supabaseAdmin
                .from('delivery_platform_orders')
                .select('id', { count: 'exact', head: true })
                .eq('business_date', priorClosedDate)
                .eq('platform', plat)
                .or('match_confidence.is.null,match_confidence.neq.TOAST_ONLY'),
              supabaseAdmin
                .from('delivery_platform_orders')
                .select('id', { count: 'exact', head: true })
                .eq('business_date', priorClosedDate)
                .eq('platform', plat)
                .eq('match_confidence', 'TOAST_ONLY'),
            ])

          if (!realErr && !toastErr && (realPlatformCount ?? 0) === 0 && (toastOnlyCount ?? 0) > 0) {
            const res = await sendDeliverySyncAlertEmail({
              platform: plat,
              alertType: 'ZERO_ORDERS',
              reasonEs: `Posible caída silenciosa en ${plat} para el día cerrado ${priorClosedDate} (PT): hay ${toastOnlyCount} orden(es) en Toast POS (TOAST_ONLY) pero 0 órdenes descargadas desde ${plat} en las 15 sucursales.`,
              reasonEn: `Possible silent sync outage on ${plat} for closed business date ${priorClosedDate} (PT): Toast POS recorded ${toastOnlyCount} TOAST_ONLY order(s), while 0 platform orders were ingested from ${plat} across all 15 stores.`,
            })
            alertsDispatched.push({ platform: plat, alertType: 'ZERO_ORDERS', ...res })
          }
        }
      }
    } catch (alertErr: any) {
      console.warn('[CRON sync-delivery-reconciliation] Alert evaluation warning:', alertErr?.message || alertErr)
    }

    return NextResponse.json({
      success: true,
      hasWarnings: (summary.syncErrors?.length || 0) > 0,
      window: {
        startDate,
        endDate,
        storeCount: storeIds.length,
        storeIds,
        ...(activeBatchInfo ? activeBatchInfo : {}),
      },
      alertsDispatched,
      summary,
    })
  } catch (error: any) {
    console.error('[CRON sync-delivery-reconciliation] Error:', error)
    return NextResponse.json(
      { success: false, error: error?.message || 'Error en cron de conciliación delivery' },
      { status: 500 }
    )
  }
}
