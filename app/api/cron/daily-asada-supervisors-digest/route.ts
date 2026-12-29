/**
 * @module app/api/cron/daily-asada-supervisors-digest/route
 * @description Cron diario automatizado (**Lunes a Sábado**, `28 17 * * 1-6` UTC — **09:28 AM PST** en invierno /
 *   10:28 AM PDT en verano, 10 minutos después de `/api/cron/sync-pmix?batch=2` y libre de colisión con `sync-accounting`
 *   y `check-missing-meat-modifiers`) que audita exclusivamente el consumo real de **Carne Asada (en bolsas)** del cierre
 *   anterior en las 15 sucursales de **Tacos Gavilan** (**sin envío los domingos**, porque los sábados no se capturan
 *   sobrantes; el lunes audita el bloque consolidado `Sáb–Dom`) y envía un único correo bilingüe (`ES` + `EN` para Estefani)
 *   a los Supervisores Regionales (`CC`: Roberto y Gonzalo; `BCC`: Carlos + supervisores en vacaciones vigentes; jamás Raquel,
 *   Erick Velazquez ni Eliseo).
 *
 * @businessRules
 *   - **Ventana diaria segura y ligera**: audita `targetDate = yesterdayBusinessDateLA` (o `?date=YYYY-MM-DD` manual
 *     `<= yesterdayLA`), comparado contra `prevDayDate = targetDate - 1` y el acumulado semanal `weekStart..targetDate`
 *     reutilizando **un único `ctx` en memoria** (`loadToastMeatContext` de máx. 9 días, fragmentado `<= 15` filas/lote).
 *   - **Idempotencia fail-closed**: persiste `lastSentKey = targetDate` en `public.integrations`
 *     (`service_name = 'daily_asada_supervisors_digest_state'`) propagando errores de DB (nunca silenciados) para
 *     evitar reenvíos duplicados.
 *   - **Guardia de integridad PMIX**: en ejecución automática, si alguna tienda todavía tiene `hasIncompletePmix` para
 *     `targetDate`, aborta sin enviar correo incompleto y reporta `skipped: true, reason: 'incomplete_pmix'`.
 *   - **Seguridad Fail-Closed**: protegido por `verifyStaffAuth(..., { allowedRoles: ['admin', 'supervisor'], allowCron: true })`,
 *     con soporte seguro para `?dry_run=true`, `?test_to=...@tacosgavilan.com` y `?force_resend=true`.
 *   - **Remitente institucional**: despacha vía `sendSystemEmail()` desde `noreply@tacosgavilan.com` con
 *     `replyTo: carlos@tacosgavilan.com` (cumpliendo `lib/system-mailer.ts`).
 *
 * @dataFlow
 *   Vercel Cron (`28 17 * * *`) → `GET/POST /api/cron/daily-asada-supervisors-digest`
 *   → `loadToastMeatContext` (1 sola lectura) → `computeToastVsFridgeForIngredient` (ayer, anteayer, semana)
 *   → `dispatchDailyAsadaSupervisorsDigest()` → `sendSystemEmail()` → `public.integrations`.
 *
 * @notes
 *   - [2026-12-16] Creado a petición de Carlos Velazquez para despachar diariamente a las ~9:30 AM California
 *     el reporte bilingüe ES/EN de Carne Asada.
 *   - [2026-12-28] Soporte automático de puentes festivos (ej. Navidad `12/24–12/27`, Año Nuevo `12/31–01/03`)
 *     ampliando el contexto a `minNeededDate - 5` y recalculando la ventana modal real de `dayMeter` y
 *     `prevDayMeter`; skip limpio HTTP `200` en festivos cerrados oficiales (`getOfficialStoreHolidaySchedule(targetDate)?.is_closed`);
 *     candado `zero_measured_stores` ejecutado ANTES de `incomplete_pmix` con idempotencia diaria independiente
 *     (`daily_asada_zero_alert_state`) y HTTP `200` para jamás spamear alertas ni marcar `503` en cierres legítimos.
 *   - [2026-12-28] Política de **1 Solo Correo Diario de Food Cost (~9:33 AM PST, `33 17 * * 1-6` UTC)**: integra en
 *     1 línea opcional los incidentes de `public.missing_meat_modifier_alerts` (escaneados silenciosamente 8 min antes
 *     por `check-missing-meat-modifiers` a las `25 17 * * *`), consolidando todo el seguimiento de Carne Asada en
 *     un único correo diario sin saturar a Supervisores ni Managers.
 */

import { NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { getOfficialStoreHolidaySchedule } from '@/lib/holidays'
import { formatStoreDisplayName } from '@/lib/store-display'
import { ACTIVE_PROTEIN_IDS } from '@/lib/inventory/meat-allocation'
import {
  addDaysIso,
  getBusinessDateLA,
  isValidIsoDate,
} from '@/lib/inventory/food-cost-sales-resolver'
import {
  computeToastVsFridgeForIngredient,
  loadToastMeatContext,
} from '@/lib/inventory/toast-meat-sold-resolver'
import {
  dispatchDailyAsadaSupervisorsDigest,
  getMondayOfWeekIso,
  type MissingMeatModifierSummaryItem,
  resolveModalMeasuredStartDate,
  sendDailyAsadaZeroMeasuredAdminAlert,
  validateDailyAsadaTestTo,
} from '@/lib/inventory/daily-asada-supervisors-email'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const DIGEST_STATE_SERVICE_NAME = 'daily_asada_supervisors_digest_state'
const ZERO_ALERT_STATE_SERVICE_NAME = 'daily_asada_zero_alert_state'

interface DailyAsadaDigestState {
  lastSentKey?: string
  lastSentAt?: string
  lastMessageId?: string
  to?: string[]
  cc?: string[]
  bcc?: string[]
}

interface DailyAsadaZeroAlertState {
  lastAlertDate?: string
  lastAlertAt?: string
  auditStartDate?: string
  messageId?: string
}

async function readJsonIntegrationState<T>(serviceName: string): Promise<T | null> {
  const supabase = await getSupabaseAdminClient()
  const { data, error } = await supabase
    .from('integrations')
    .select('access_token')
    .eq('service_name', serviceName)
    .maybeSingle()
  if (error) {
    throw new Error(`Error leyendo estado de idempotencia (${serviceName}): ${error.message}`)
  }
  if (!data?.access_token) return null
  try {
    return JSON.parse(String(data.access_token)) as T
  } catch (parseErr: any) {
    throw new Error(
      `Estado de idempotencia corrupto (${serviceName}): ${parseErr?.message || String(parseErr)}`
    )
  }
}

async function persistJsonIntegrationState(
  serviceName: string,
  realmId: string | null,
  payload: unknown
): Promise<void> {
  const supabase = await getSupabaseAdminClient()
  const nowIso = new Date().toISOString()
  const serialized = JSON.stringify(payload)

  const { data: existing, error: selectErr } = await supabase
    .from('integrations')
    .select('id')
    .eq('service_name', serviceName)
    .maybeSingle()

  if (selectErr) {
    throw new Error(`Error consultando estado de idempotencia (${serviceName}): ${selectErr.message}`)
  }

  if (existing?.id) {
    const { error: updateErr } = await supabase
      .from('integrations')
      .update({
        realm_id: realmId,
        access_token: serialized,
        refresh_token: serialized,
        token_type: 'JSON',
        updated_at: nowIso,
      })
      .eq('id', existing.id)
    if (updateErr) {
      throw new Error(`Error actualizando estado de idempotencia (${serviceName}): ${updateErr.message}`)
    }
  } else {
    const { error: insertErr } = await supabase.from('integrations').insert({
      service_name: serviceName,
      realm_id: realmId,
      access_token: serialized,
      refresh_token: serialized,
      token_type: 'JSON',
      expires_at: '2036-12-31T00:00:00.000Z',
      updated_at: nowIso,
    })
    if (insertErr) {
      throw new Error(`Error insertando estado de idempotencia (${serviceName}): ${insertErr.message}`)
    }
  }
}

async function readDigestState(): Promise<DailyAsadaDigestState | null> {
  return readJsonIntegrationState<DailyAsadaDigestState>(DIGEST_STATE_SERVICE_NAME)
}

async function persistDigestState(payload: DailyAsadaDigestState): Promise<void> {
  return persistJsonIntegrationState(DIGEST_STATE_SERVICE_NAME, payload.lastSentKey || null, payload)
}

async function readZeroAlertState(): Promise<DailyAsadaZeroAlertState | null> {
  return readJsonIntegrationState<DailyAsadaZeroAlertState>(ZERO_ALERT_STATE_SERVICE_NAME)
}

async function persistZeroAlertState(payload: DailyAsadaZeroAlertState): Promise<void> {
  return persistJsonIntegrationState(ZERO_ALERT_STATE_SERVICE_NAME, payload.lastAlertDate || null, payload)
}

async function handleDailyAsadaSupervisorsDigest(req: Request) {
  const auth = await verifyStaffAuth(req, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
  if (!auth.authorized) {
    return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
  }

  const startedAt = Date.now()
  try {
    const url = new URL(req.url)
    const dryRun = url.searchParams.get('dry_run') === 'true'
    const forceResend = url.searchParams.get('force_resend') === 'true' || url.searchParams.get('force') === 'true'
    const rawDate = url.searchParams.get('date')?.trim() || null
    const rawTestTo = url.searchParams.get('test_to')?.trim() || null

    const testCheck = validateDailyAsadaTestTo(rawTestTo)
    if (!testCheck.valid) {
      return NextResponse.json({ success: false, error: testCheck.error }, { status: 400 })
    }

    const todayLA = getBusinessDateLA()
    const yesterdayLA = addDaysIso(todayLA, -1)

    if (rawDate && !isValidIsoDate(rawDate)) {
      return NextResponse.json(
        { success: false, error: `Fecha inválida: ${rawDate} (usa formato YYYY-MM-DD)` },
        { status: 400 }
      )
    }
    if (rawDate && rawDate > yesterdayLA) {
      return NextResponse.json(
        { success: false, error: `Solo se pueden auditar días cerrados (<= ${yesterdayLA}).` },
        { status: 400 }
      )
    }

    const targetDate = rawDate || yesterdayLA
    const targetDow = new Date(`${targetDate}T12:00:00Z`).getUTCDay() // 0=Dom, 1=Lun .. 6=Sáb

    // Regla operativa: los sábados por la noche NO se capturan sobrantes físicos, por lo tanto los domingos NO hay reporte
    if (targetDow === 6 && !forceResend) {
      return NextResponse.json(
        {
          success: true,
          skipped: true,
          reason: `Sin envío para ${targetDate} (sábado): los sábados no se capturan sobrantes físicos; el fin de semana (Sáb–Dom) se reporta el lunes.`,
          targetDate,
          elapsedMs: Date.now() - startedAt,
        },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    // Regla operativa: en festivos oficiales de cierre total (ej. Navidad 12/25, Viernes Santo) saltar limpiamente HTTP 200
    const targetHoliday = getOfficialStoreHolidaySchedule(targetDate)
    if (targetHoliday?.is_closed && !forceResend) {
      return NextResponse.json(
        {
          success: true,
          skipped: true,
          reason: 'official_closed_holiday',
          targetDate,
          holidayName: targetHoliday.holiday_name_es,
          elapsedMs: Date.now() - startedAt,
        },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    // Lunes (targetDate = Domingo): audita el bloque Sáb–Dom (2 días) y compara contra Viernes (prevDayDate = targetDate - 2)
    // Martes (targetDate = Lunes): audita Lunes (1 día) y compara contra el bloque Sáb–Dom (prevStart = targetDate - 2 .. prevEnd = targetDate - 1)
    // Mié–Sáb (targetDate = Mar–Vie): audita 1 día y compara contra anteayer (1 día)
    const auditStartDate = targetDow === 0 ? addDaysIso(targetDate, -1) : targetDate
    const prevDayDate = targetDow === 0 ? addDaysIso(targetDate, -2) : addDaysIso(targetDate, -1)
    const prevStartDate = targetDow === 1 ? addDaysIso(targetDate, -2) : prevDayDate
    const weekStartDate = getMondayOfWeekIso(targetDate)
    const minNeededDate = weekStartDate < prevStartDate ? weekStartDate : prevStartDate

    // Idempotencia (solo en envío oficial en vivo)
    if (!dryRun && !testCheck.email && !forceResend) {
      const prevState = await readDigestState()
      if (prevState?.lastSentKey === targetDate) {
        return NextResponse.json(
          {
            success: true,
            skipped: true,
            reason: `El reporte diario de Carne Asada para ${targetDate} ya fue enviado a las ${prevState.lastSentAt || 'hoy'}.`,
            targetDate,
            lastMessageId: prevState.lastMessageId || null,
            elapsedMs: Date.now() - startedAt,
          },
          { headers: { 'Cache-Control': 'no-store' } }
        )
      }
    }

    // 1 sola carga en memoria (máx. ~12 días para cubrir puentes festivos de hasta 5d + día previo, fragmentado <= 15 filas/lote)
    const ctx = await loadToastMeatContext({
      minDate: addDaysIso(minNeededDate, -5),
      maxDate: targetDate,
      reconcileQbInvoices: true,
    })

    const asadaId = ACTIVE_PROTEIN_IDS.asada
    const dayMeter = await computeToastVsFridgeForIngredient({
      inventoryItemId: asadaId,
      proteinKey: 'asada',
      startDate: auditStartDate,
      endDate: targetDate,
      ctx,
    })

    // Detección dinámica de puente festivo (ej. Navidad 12/24–12/27 o Año Nuevo 12/31–01/03)
    const effectiveAuditStartDate = resolveModalMeasuredStartDate(dayMeter, auditStartDate, targetDate)
    let effectivePrevDayDate = prevDayDate
    let effectivePrevStartDate = prevStartDate
    if (effectiveAuditStartDate < auditStartDate) {
      effectivePrevDayDate = addDaysIso(effectiveAuditStartDate, -1)
      const effPrevDow = new Date(`${effectivePrevDayDate}T12:00:00Z`).getUTCDay()
      effectivePrevStartDate = effPrevDow === 0 ? addDaysIso(effectivePrevDayDate, -1) : effectivePrevDayDate
    }

    const [prevDayMeter, weekMeter] = [
      await computeToastVsFridgeForIngredient({
        inventoryItemId: asadaId,
        proteinKey: 'asada',
        startDate: effectivePrevStartDate,
        endDate: effectivePrevDayDate,
        ctx,
      }),
      await computeToastVsFridgeForIngredient({
        inventoryItemId: asadaId,
        proteinKey: 'asada',
        startDate: weekStartDate,
        endDate: targetDate,
        ctx,
      }),
    ]

    const finalPrevStartDate = resolveModalMeasuredStartDate(
      prevDayMeter,
      effectivePrevStartDate,
      effectivePrevDayDate
    )

    // Guardia obligatoria anti-correo en ceros (ANTES de `incomplete_pmix`): jamás enviar a supervisores si 0 tiendas están medidas,
    // y alertar a Carlos como máximo 1 vez por `targetDate` usando estado independiente (`daily_asada_zero_alert_state`)
    // para jamás marcar la fecha como enviada a supervisores ni disparar falsos HTTP 503 en cierres legítimos.
    const measuredStoresCount = dayMeter.storesSummaries.filter(
      (s) => s.hasMeasuredSpan && !s.hasNegativeCountAnomaly && s.fridgeUsedBags != null
    ).length
    if (measuredStoresCount === 0 && !dryRun && !testCheck.email) {
      const prevZeroAlert = await readZeroAlertState()
      if (prevZeroAlert?.lastAlertDate === targetDate) {
        return NextResponse.json(
          {
            success: true,
            skipped: true,
            reason: 'zero_measured_stores_already_alerted',
            targetDate,
            auditStartDate: effectiveAuditStartDate,
            measuredStoresCount: 0,
            adminAlertSent: false,
            lastAlertAt: prevZeroAlert.lastAlertAt || null,
            elapsedMs: Date.now() - startedAt,
          },
          { headers: { 'Cache-Control': 'no-store' } }
        )
      }

      let adminAlertSent = false
      let alertMessageId: string | undefined
      try {
        const alertRes = await sendDailyAsadaZeroMeasuredAdminAlert({
          auditStartDate: effectiveAuditStartDate,
          targetDate,
          totalStores: dayMeter.storesSummaries.length,
        })
        adminAlertSent = true
        alertMessageId = alertRes?.messageId
        await persistZeroAlertState({
          lastAlertDate: targetDate,
          lastAlertAt: new Date().toISOString(),
          auditStartDate: effectiveAuditStartDate,
          messageId: alertMessageId,
        })
      } catch (alertErr) {
        console.error('[CRON /api/cron/daily-asada-supervisors-digest] Error enviando/persistiendo alerta a Carlos:', alertErr)
      }
      return NextResponse.json(
        {
          success: true,
          skipped: true,
          reason: 'zero_measured_stores',
          targetDate,
          auditStartDate: effectiveAuditStartDate,
          measuredStoresCount: 0,
          adminAlertSent,
          elapsedMs: Date.now() - startedAt,
        },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    // Guardia de integridad PMIX (en modo automático no enviar correo con PMIX faltante)
    const incompletePmixStores = dayMeter.storesSummaries
      .filter((s) => s.hasIncompletePmix)
      .map((s) => s.storeName)
    if (incompletePmixStores.length > 0 && !dryRun && !testCheck.email && !forceResend) {
      return NextResponse.json(
        {
          success: false,
          skipped: true,
          reason: 'incomplete_pmix',
          targetDate,
          incompletePmixStores,
          elapsedMs: Date.now() - startedAt,
        },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      )
    }

    // Conteo ligero de cortes de cambio de turno 5:00 PM + lectura escalar ligera de órdenes sin tipo de carne en caja
    const supabase = await getSupabaseAdminClient()
    const [
      { count: handoverCount, error: handoverErr },
      { data: missingModRows, error: missingModErr },
    ] = await Promise.all([
      supabase
        .from('meat_shift_handover_counts')
        .select('id', { count: 'exact', head: true })
        .eq('business_date', targetDate),
      supabase
        .from('missing_meat_modifier_alerts')
        .select('store_id, shift, orders_count')
        .gte('business_date', effectiveAuditStartDate)
        .lte('business_date', targetDate)
        .gt('orders_count', 0),
    ])
    if (handoverErr) {
      throw new Error(`Error consultando cortes de cambio de turno (${targetDate}): ${handoverErr.message}`)
    }
    if (missingModErr) {
      console.warn('[CRON /api/cron/daily-asada-supervisors-digest] Lectura opcional missing_meat_modifier_alerts omitida:', missingModErr.message)
    }

    const storeNameById = new Map<number, string>(
      dayMeter.storesSummaries.map((s) => [s.storeId, formatStoreDisplayName(s.storeName)])
    )
    const missingByStore = new Map<number, MissingMeatModifierSummaryItem>()
    for (const r of missingModRows || []) {
      const sid = Number((r as any).store_id)
      const cnt = Number((r as any).orders_count || 0)
      if (!Number.isFinite(sid) || cnt <= 0) continue
      const cur = missingByStore.get(sid) || {
        storeId: sid,
        store: storeNameById.get(sid) || `Tienda ${sid}`,
        ordersCount: 0,
        shifts: [],
      }
      cur.ordersCount += cnt
      const sh = String((r as any).shift || '').trim().toUpperCase()
      if (sh && !cur.shifts.includes(sh)) cur.shifts.push(sh)
      missingByStore.set(sid, cur)
    }
    const missingModifierStores = Array.from(missingByStore.values()).sort(
      (a, b) => b.ordersCount - a.ordersCount || a.store.localeCompare(b.store, 'es')
    )

    const dispatch = await dispatchDailyAsadaSupervisorsDigest({
      auditStartDate: effectiveAuditStartDate,
      targetDate,
      prevDayDate: effectivePrevDayDate,
      prevStartDate: finalPrevStartDate,
      weekStartDate,
      todayDateLA: todayLA,
      dayMeter,
      prevDayMeter,
      weekMeter,
      handoverCountTargetDate: handoverCount ?? 0,
      missingModifierStores,
      dryRun,
      testTo: testCheck.email,
    })

    if (dispatch.sent && !dispatch.isTest) {
      await persistDigestState({
        lastSentKey: targetDate,
        lastSentAt: new Date().toISOString(),
        lastMessageId: dispatch.mailRes?.messageId,
        to: dispatch.to,
        cc: dispatch.cc,
        bcc: dispatch.bcc,
      })
    }

    return NextResponse.json(
      {
        success: true,
        mode: dispatch.isTest ? 'test' : dryRun ? 'dry_run' : 'live',
        sent: dispatch.sent,
        auditStartDate: effectiveAuditStartDate,
        targetDate,
        prevStartDate: finalPrevStartDate,
        prevDayDate: effectivePrevDayDate,
        weekStartDate,
        handoverCountTargetDate: handoverCount ?? 0,
        missingModifierStores,
        incompletePmixStores,
        subject: dispatch.subject,
        to: dispatch.to,
        cc: dispatch.cc,
        bcc: dispatch.bcc,
        fromEmail: dispatch.mailRes?.fromEmail || null,
        providerUsed: dispatch.mailRes?.providerUsed || null,
        messageId: dispatch.mailRes?.messageId || null,
        htmlBytes: dispatch.htmlBytes,
        stats: dispatch.stats,
        elapsedMs: Date.now() - startedAt,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (err: any) {
    console.error('[CRON /api/cron/daily-asada-supervisors-digest] Error:', err)
    return NextResponse.json(
      { success: false, error: err?.message || 'Internal Server Error' },
      { status: 500 }
    )
  }
}

export async function GET(req: Request) {
  return handleDailyAsadaSupervisorsDigest(req)
}

export async function POST(req: Request) {
  return handleDailyAsadaSupervisorsDigest(req)
}
