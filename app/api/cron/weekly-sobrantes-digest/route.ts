/**
 * @module app/api/cron/weekly-sobrantes-digest/route
 * @description Cron semanal automatizado (todos los **lunes a las 10:00 AM** hora de Los Ángeles,
 *   California — `3 18 * * 1` UTC en PST y `23 17 * * 1` UTC en PDT, con filtro estricto `laDow === 1`
 *   y `laHour === 10`) que audita la semana completa inmediata anterior (**Lunes a Domingo**) en las
 *   15 sucursales de Tacos Gavilan y despacha desde `noreply@tacosgavilan.com`:
 *   1) **1 correo semanal por Supervisor Regional** (únicamente sus 3–4 tiendas; Estefani Duran en **EN**,
 *      Javier / Ricardo / Willian en **ES**). Siempre incluye `CC: roberto@tacosgavilan.com, gonzalo@tacosgavilan.com`
 *      y `BCC: carlos@tacosgavilan.com` (sin duplicar Managers en CC; jamás Raquel, Erick Velazquez ni Eliseo).
 *   2) **1 Resumen Ejecutivo Consolidado de las 15 sucursales (`ES`)** exclusivo Dirección: tabla compacta
 *      de 1 fila por tienda agrupada por Supervisor (`To: carlos@tacosgavilan.com`, siempre `CC: roberto@tacosgavilan.com, gonzalo@tacosgavilan.com`;
 *      sin copiar Managers para preservar aislamiento por tienda y cero repetición).
 *   3) **1 cierre semanal individual por cada General Manager (`mgr:<storeId>`, `ES`)** con únicamente su propia
 *      sucursal (`To`: Manager + Asistentes entregables vía `email-recipient-guard`, siempre `CC`: Supervisor Regional +
 *      `roberto@tacosgavilan.com` + `gonzalo@tacosgavilan.com` y siempre `BCC: carlos@tacosgavilan.com`; jamás Raquel, Erick Velazquez ni Eliseo).
 *   - Todos los correos destacan el **Respeto Obligatorio a las Porciones Oficiales** tal como se muestra en los
 *     **4 videos oficiales de porcionado en Basecamp** (cuchara al ras en `ES` y `EN`, sin mencionar pesado ni báscula),
 *     conteo post-cierre y margen `±¾ bolsa` contra `TOAST`.
 *
 * @businessRules
 *   - **Ventana semanal fija (Lunes a Domingo)**: calcula automáticamente la semana cerrada inmediata
 *     anterior (`getPreviousCompletedWeekMonSunLA`), p. ej. el lunes `30 Nov` audita `Lun 23 Nov al Dom 29 Nov`.
 *   - **Horario exacto PST/PDT**: las dos entradas de `vercel.json` (`23 17 * * 1` y `3 18 * * 1`) se
 *     filtran por `laDow === 1 && laHour === 10` en `America/Los_Angeles` para disparar una sola vez cada
 *     lunes a las 10:00 AM todo el año, siempre después de que `sync-pmix` terminó de guardar el domingo.
 *   - **Idempotencia granular por destinatario**: persiste en `public.integrations`
 *     (`service_name = 'sobrantes_weekly_digest_state'`) la clave semanal y los `sentScopes` ya enviados
 *     (`sup:54`, `sup:52`, `sup:53`, `sup:48`, `exec:all`) para jamás duplicar envíos ni perder reintentos parciales.
 *   - **Protección de servidores (`server-db-protection.md`)**: `force-dynamic`, `maxDuration = 300`,
 *     rango máximo `<= 35` días, `loadToastMeatContext` fragmentado (`<= 15` filas/lote en `pmix_daily_cache`).
 *   - **Seguridad Fail-Closed**: protegido con `verifyStaffAuth(..., { allowedRoles: ['admin', 'supervisor'], allowCron: true })`
 *     y `validateWeeklyDigestTestTo` (restringido a `@tacosgavilan.com` cuando se usa `?test_to=`).
 *
 * @dataFlow
 *   Vercel Cron (`23 17 * * 1` / `3 18 * * 1`) → `GET/POST /api/cron/weekly-sobrantes-digest`
 *   → `loadToastMeatContext()` + `computeToastVsFridgeForIngredient()`
 *   → `sendWeeklySobrantesFullDistribution()` (`noreply@tacosgavilan.com`)
 *   → `public.integrations` (`sobrantes_weekly_digest_state`).
 *
 * @notes
 *   - [2026-11-27] Creado para separar el Resumen Semanal de Sobrantes (lunes 10:00 AM, Lun–Dom,
 *     desglose Supervisor/Sucursal/Día) del monitoreo diario de `/api/cron/check-portion-alerts`.
 *   - [2026-11-27] Activada distribución semanal oficial a los 4 Supervisores (Estefani en EN, resto en ES)
 *     con `CC: gonzalo@tacosgavilan.com` y `BCC: carlos@tacosgavilan.com`, más consolidado de 15 sucursales.
 *   - [2026-11-30] Blindaje fail-closed: `readDigestState` y `persistDigestState` verifican `{ error }` en
 *     select/update/insert sin silenciar errores transitorios de DB (evita reenvíos duplicados y filas duplicadas),
 *     validación HTTP 400 para `start_date`/`end_date` inválidos antes de `isManualOverride`, y exposición de
 *     `otherMajorShortagesCount` en la respuesta oficial `weekly_supervisors_and_exec`.
 *   - [2026-12-28] Early-exit ligero antes de `loadToastMeatContext` si todos los scopes activos ya están en
 *     `alreadySentScopes`; guardia `zero_measured_stores` para nunca enviar correo semanal vacío en ceros; y
 *     propagación real de errores en `persistDigestState` (sin `.catch` silencioso).
 *   - [2026-12-28] Política de **1 Solo Correo Diario de Food Cost (Fase Carne Asada)**: el envío automático de los
 *     20 correos semanales de los lunes queda pausado por defecto (salvo invocación manual con `?dry_run=true`,
 *     `?test_to=...` o `?send_emails=true`), ya que el cierre semanal de Carne Asada va consolidado en el único
 *     correo de los lunes a las ~9:30 AM (`/api/cron/daily-asada-supervisors-digest`) sin copias repetidas por tienda.
 */

import { NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { ACTIVE_PROTEIN_IDS, type ActiveProteinKey } from '@/lib/inventory/meat-allocation'
import { CORPORATE_EMAIL_GUARD_REGEX, normalizeCorporateEmail } from '@/lib/inventory/portion-control-alerts'
import {
  addDaysIso,
  diffCalendarDays,
  getLANowParts,
  isValidIsoDate,
} from '@/lib/inventory/food-cost-sales-resolver'
import {
  computeToastVsFridgeForIngredient,
  loadToastMeatContext,
} from '@/lib/inventory/toast-meat-sold-resolver'
import {
  buildSobrantesExecutiveEmailHtml,
  getPreviousCompletedWeekMonSunLA,
  resolveSobrantesEmailLang,
  sendSobrantesExecutiveDigest,
  sendWeeklySobrantesFullDistribution,
  validateWeeklyDigestTestTo,
} from '@/lib/inventory/sobrantes-executive-email'
import { computeOtherMajorWeeklyShortages } from '@/lib/inventory/sobrantes-other-shortages'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const DIGEST_STATE_SERVICE_NAME = 'sobrantes_weekly_digest_state'
const MAX_DIGEST_SPAN_DAYS = 35

const PROTEIN_DISPLAY_NAMES: Record<ActiveProteinKey, string> = {
  asada: 'Carne Asada',
  pastor: 'Carne al Pastor',
  pollo: 'Pollo',
  cabeza: 'Cabeza',
  lengua: 'Lengua',
  carnitas: 'Carnitas',
  buche: 'Buche',
  chorizo: 'Chorizo',
}

interface DigestStatePayload {
  lastSentKey?: string
  lastSentAt?: string
  sentScopes?: string[]
  lastMessageId?: string
  lastRecipient?: string
}

async function readDigestState(): Promise<DigestStatePayload | null> {
  const supabase = await getSupabaseAdminClient()
  const { data, error } = await supabase
    .from('integrations')
    .select('access_token')
    .eq('service_name', DIGEST_STATE_SERVICE_NAME)
    .maybeSingle()
  if (error) {
    throw new Error(`Error leyendo estado de idempotencia (${DIGEST_STATE_SERVICE_NAME}): ${error.message}`)
  }
  if (!data?.access_token) return null
  try {
    return JSON.parse(String(data.access_token)) as DigestStatePayload
  } catch (parseErr: any) {
    throw new Error(
      `Estado de idempotencia corrupto (${DIGEST_STATE_SERVICE_NAME}): ${parseErr?.message || String(parseErr)}`
    )
  }
}

async function persistDigestState(payload: DigestStatePayload): Promise<void> {
  const supabase = await getSupabaseAdminClient()
  const nowIso = new Date().toISOString()
  const serialized = JSON.stringify(payload)
  const { data: existing, error: selectErr } = await supabase
    .from('integrations')
    .select('id')
    .eq('service_name', DIGEST_STATE_SERVICE_NAME)
    .maybeSingle()

  if (selectErr) {
    throw new Error(`Error consultando estado de idempotencia (${DIGEST_STATE_SERVICE_NAME}): ${selectErr.message}`)
  }

  if (existing?.id) {
    const { error: updateErr } = await supabase
      .from('integrations')
      .update({
        realm_id: payload.lastSentKey || null,
        access_token: serialized,
        refresh_token: serialized,
        token_type: 'JSON',
        updated_at: nowIso,
      })
      .eq('id', existing.id)
    if (updateErr) {
      throw new Error(`Error actualizando estado de idempotencia (${DIGEST_STATE_SERVICE_NAME}): ${updateErr.message}`)
    }
  } else {
    const { error: insertErr } = await supabase.from('integrations').insert({
      service_name: DIGEST_STATE_SERVICE_NAME,
      realm_id: payload.lastSentKey || null,
      access_token: serialized,
      refresh_token: serialized,
      token_type: 'JSON',
      expires_at: '2036-12-31T00:00:00.000Z',
      updated_at: nowIso,
    })
    if (insertErr) {
      throw new Error(`Error insertando estado de idempotencia (${DIGEST_STATE_SERVICE_NAME}): ${insertErr.message}`)
    }
  }
}

async function handleWeeklySobrantesDigest(req: Request) {
  const auth = await verifyStaffAuth(req, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
  if (!auth.authorized) {
    return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
  }

  const startedAt = Date.now()
  try {
    const url = new URL(req.url)
    const dryRun = url.searchParams.get('dry_run') === 'true'
    const forceResend = url.searchParams.get('force_resend') === 'true' || url.searchParams.get('force') === 'true'
    const rawStart = url.searchParams.get('start_date')?.trim() || null
    const rawEnd = url.searchParams.get('end_date')?.trim() || null
    const rawMeat = (url.searchParams.get('meat_key')?.trim().toLowerCase() || 'asada') as ActiveProteinKey
    const rawTestTo = url.searchParams.get('test_to')?.trim() || null
    const rawLang = url.searchParams.get('lang')?.trim().toLowerCase() || null
    const rawSupervisorFilter = url.searchParams.get('supervisor')?.trim().toLowerCase() || null
    const rawStoreFilter = url.searchParams.get('store_id')?.trim() || null

    if (rawLang && rawLang !== 'es' && rawLang !== 'en') {
      return NextResponse.json(
        { success: false, error: `Idioma inválido: ${rawLang} (usa 'es' o 'en')` },
        { status: 400 }
      )
    }

    if (!(rawMeat in ACTIVE_PROTEIN_IDS)) {
      return NextResponse.json(
        { success: false, error: `Proteína inválida: ${rawMeat}` },
        { status: 400 }
      )
    }

    const testCheck = validateWeeklyDigestTestTo(rawTestTo)
    if (!testCheck.valid) {
      return NextResponse.json({ success: false, error: testCheck.error }, { status: 400 })
    }

    if (rawStart && !isValidIsoDate(rawStart)) {
      return NextResponse.json(
        { success: false, error: `Fecha start_date inválida: ${rawStart} (usa formato YYYY-MM-DD)` },
        { status: 400 }
      )
    }

    if (rawEnd && !isValidIsoDate(rawEnd)) {
      return NextResponse.json(
        { success: false, error: `Fecha end_date inválida: ${rawEnd} (usa formato YYYY-MM-DD)` },
        { status: 400 }
      )
    }

    const explicitSendEmails = url.searchParams.get('send_emails') === 'true'
    const isManualOverride = Boolean(
      dryRun || forceResend || rawStart || rawEnd || rawTestTo || rawLang || rawSupervisorFilter || rawStoreFilter
    )

    // Política de 1 Solo Correo Diario (Fase Carne Asada): pausado el envío automático semanal de 20 correos
    if (!isManualOverride && !explicitSendEmails) {
      return NextResponse.json(
        {
          success: true,
          skipped: true,
          reason: 'paused_consolidated_into_daily_asada_digest',
          message:
            'Envío semanal automático pausado: el cierre semanal de Carne Asada va integrado en el único correo diario de las ~9:30 AM (Lun–Sáb).',
          elapsedMs: Date.now() - startedAt,
        },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    const nowLA = getLANowParts(new Date())
    const laDow = new Date(`${nowLA.calendarDate}T12:00:00Z`).getUTCDay() // 1 = Lunes

    // Guard DST PST/PDT: en ejecuciones automáticas de Vercel Cron solo despacha el lunes entre 10:00–10:59 AM LA
    if (!isManualOverride && (laDow !== 1 || nowLA.hour !== 10)) {
      return NextResponse.json(
        {
          success: true,
          skipped: true,
          reason: `Fuera de ventana automática Lunes 10:00 AM LA (actual: ${nowLA.calendarDate} dow=${laDow} hour=${nowLA.hour}).`,
          elapsedMs: Date.now() - startedAt,
        },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    const defaultWeek = getPreviousCompletedWeekMonSunLA()
    const startDate = rawStart ?? defaultWeek.startDate
    const endDate = rawEnd ?? defaultWeek.endDate

    if (startDate > endDate) {
      return NextResponse.json(
        { success: false, error: `Rango inválido: start_date (${startDate}) > end_date (${endDate})` },
        { status: 400 }
      )
    }
    const spanDays = diffCalendarDays(startDate, endDate) + 1
    if (spanDays > MAX_DIGEST_SPAN_DAYS) {
      return NextResponse.json(
        { success: false, error: `Rango de ${spanDays} días excede el límite seguro (${MAX_DIGEST_SPAN_DAYS} días).` },
        { status: 400 }
      )
    }

    const idempotencyKey = `${startDate}..${endDate}::${rawMeat}`
    const prevState = !rawTestTo ? await readDigestState() : null
    const alreadySentScopes = new Set<string>(
      prevState?.lastSentKey === idempotencyKey && Array.isArray(prevState.sentScopes)
        ? prevState.sentScopes
        : []
    )

    // Early-exit ligero antes de cargar pmix_daily_cache/Toast/QBO si todos los scopes activos ya se enviaron
    if (!dryRun && !forceResend && !testCheck.email && alreadySentScopes.has('exec:all')) {
      const supabase = await getSupabaseAdminClient()
      const { data: activeStores, error: activeStoresErr } = await supabase
        .from('stores')
        .select('id, supervisor_id')
        .eq('is_active', true)
      if (activeStoresErr) {
        throw new Error(`Error verificando tiendas activas para early-exit semanal: ${activeStoresErr.message}`)
      }
      const supIds = Array.from(
        new Set(
          (activeStores || [])
            .map((s: any) => Number(s.supervisor_id))
            .filter((n) => Number.isFinite(n) && n > 0)
        )
      )
      const deliverableSupIds: number[] = []
      if (supIds.length > 0) {
        const { data: supUsers, error: supUsersErr } = await supabase
          .from('users')
          .select('id, email, google_email_connected, is_active')
          .in('id', supIds)
        if (supUsersErr) {
          throw new Error(`Error verificando supervisores activos para early-exit semanal: ${supUsersErr.message}`)
        }
        for (const u of supUsers || []) {
          if (u.is_active === false) continue
          const email = normalizeCorporateEmail(u.google_email_connected || u.email)
          if (email && CORPORATE_EMAIL_GUARD_REGEX.test(email)) {
            deliverableSupIds.push(Number(u.id))
          }
        }
      }
      const expectedScopes = [
        'exec:all',
        ...deliverableSupIds.map((id) => `sup:${id}`),
        ...(activeStores || []).map((s: any) => `mgr:${Number(s.id)}`).filter((k) => !k.endsWith(':NaN')),
      ]
      if (expectedScopes.every((scopeKey) => alreadySentScopes.has(scopeKey))) {
        return NextResponse.json(
          {
            success: true,
            skipped: true,
            reason: 'already_sent_all_scopes',
            startDate,
            endDate,
            meatKey: rawMeat,
            idempotencyKey,
            sentScopes: Array.from(alreadySentScopes),
            elapsedMs: Date.now() - startedAt,
          },
          { headers: { 'Cache-Control': 'no-store' } }
        )
      }
    }

    const ingredientName = PROTEIN_DISPLAY_NAMES[rawMeat]
    const ctx = await loadToastMeatContext({
      minDate: addDaysIso(startDate, -4),
      maxDate: endDate,
      reconcileQbInvoices: true,
    })

    const meter = await computeToastVsFridgeForIngredient({
      inventoryItemId: ACTIVE_PROTEIN_IDS[rawMeat],
      proteinKey: rawMeat,
      startDate,
      endDate,
      ctx,
    })

    // Guardia anti-correo vacío en ceros (solo en envío oficial automático/vivo)
    const measuredStoresCount = meter.storesSummaries.filter(
      (s) => s.hasMeasuredSpan && !s.hasNegativeCountAnomaly && s.fridgeUsedBags != null
    ).length
    if (measuredStoresCount === 0 && !dryRun && !testCheck.email) {
      return NextResponse.json(
        {
          success: true,
          skipped: true,
          reason: 'zero_measured_stores',
          startDate,
          endDate,
          meatKey: rawMeat,
          measuredStoresCount: 0,
          storesEvaluated: meter.storesSummaries.length,
          elapsedMs: Date.now() - startedAt,
        },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    // #3: Otras fugas fuertes (>= $150 USD) en las otras 7 carnes y los ~43 alimentos de Orden Diaria/Líquidos
    // reutilizando el MISMO `ctx` (0 lecturas extra de `pmix_daily_cache`).
    const otherMajorShortages =
      rawMeat === 'asada'
        ? await computeOtherMajorWeeklyShortages({
            ctx,
            startDate,
            endDate,
            minLossUsd: 150,
            minExcessPct: 10,
            minSpanDays: 4,
          }).catch((err) => {
            console.warn('[WeeklySobrantesDigest] Error calculando otherMajorShortages (no bloqueante):', err)
            return []
          })
        : []

    // MODO PRUEBA AISLADA (`?test_to=...`): envía 1 solo correo a ese buzón sin tocar supervisores, managers ni Gonzalo
    if (testCheck.email) {
      let scopedSupName: string | null = null
      let scopedStoreName: string | null = null
      let scopedStores = meter.storesSummaries
      if (rawStoreFilter) {
        const matchedStore = meter.storesSummaries.find(
          (s) =>
            String(s.storeId) === rawStoreFilter ||
            String(s.storeName || '').toLowerCase().includes(rawStoreFilter.toLowerCase())
        )
        if (matchedStore) {
          scopedStores = [matchedStore]
          scopedStoreName = matchedStore.storeName
        }
      } else if (rawSupervisorFilter) {
        const matched = meter.storesSummaries.filter((s) =>
          String(s.supervisorName || '').toLowerCase().includes(rawSupervisorFilter)
        )
        if (matched.length > 0) {
          scopedStores = matched
          scopedSupName = matched[0].supervisorName || null
        }
      }
      const resolvedLang = scopedStoreName
        ? 'es'
        : resolveSobrantesEmailLang(
            rawSupervisorFilter?.includes('estefani') ? 'estefani@tacosgavilan.com' : testCheck.email,
            rawLang
          )
      if (dryRun) {
        const preview = buildSobrantesExecutiveEmailHtml({
          ingredientName,
          startDate,
          endDate,
          meter,
          recipientEmail: testCheck.email,
          lang: resolvedLang,
          scopedSupervisorName: scopedSupName,
          scopedStoreName,
          scopedStoreSummaries: scopedStores,
          otherMajorShortages,
        })
        return NextResponse.json(
          {
            success: true,
            mode: 'single_test_preview',
            dryRun: true,
            lang: preview.lang,
            startDate,
            endDate,
            meatKey: rawMeat,
            scopedSupervisorName: scopedSupName,
            scopedStoreName,
            storesEvaluated: preview.storesCount,
            otherMajorShortagesCount: otherMajorShortages.length,
            subject: preview.subject,
            shortageCount: preview.shortageCount,
            totalMissingBags: preview.totalMissingBags,
            totalShortageUsd: preview.totalShortageUsd,
            htmlBytes: preview.htmlBytes,
            elapsedMs: Date.now() - startedAt,
          },
          { headers: { 'Cache-Control': 'no-store' } }
        )
      }

      const sent = await sendSobrantesExecutiveDigest({
        ingredientName,
        startDate,
        endDate,
        meter,
        rawTestTo: testCheck.email,
        lang: resolvedLang,
        scopedSupervisorName: scopedSupName,
        scopedStoreName,
        scopedStoreSummaries: scopedStores,
        otherMajorShortages,
      })
      return NextResponse.json(
        {
          success: true,
          mode: 'single_test_preview',
          sent: true,
          lang: sent.lang,
          startDate,
          endDate,
          meatKey: rawMeat,
          scopedSupervisorName: scopedSupName,
          otherMajorShortagesCount: otherMajorShortages.length,
          to: sent.to,
          fromEmail: sent.mailRes.fromEmail,
          providerUsed: sent.mailRes.providerUsed,
          messageId: sent.mailRes.messageId,
          subject: sent.subject,
          shortageCount: sent.shortageCount,
          totalMissingBags: sent.totalMissingBags,
          totalShortageUsd: sent.totalShortageUsd,
          htmlBytes: sent.htmlBytes,
          elapsedMs: Date.now() - startedAt,
        },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    // MODO OFICIAL SEMANAL: 1 Consolidado 15 tiendas (To Carlos, CC Roberto + Gonzalo) + 4 Supervisores (Estefani EN, resto ES; CC Roberto + Gonzalo, BCC Carlos) + 15 Managers (CC Supervisor + Roberto + Gonzalo, BCC Carlos)
    const distribution = await sendWeeklySobrantesFullDistribution({
      ingredientName,
      startDate,
      endDate,
      meter,
      dryRun,
      alreadySentScopes,
      forceResend,
      otherMajorShortages,
    })

    if (!dryRun && distribution.totalSent > 0) {
      const lastDispatched = distribution.dispatches.find((d) => d.sent)
      await persistDigestState({
        lastSentKey: idempotencyKey,
        lastSentAt: new Date().toISOString(),
        sentScopes: distribution.sentScopes,
        lastMessageId: lastDispatched?.messageId,
        lastRecipient: lastDispatched?.to,
      })
    }

    return NextResponse.json(
      {
        success: distribution.totalFailed === 0,
        mode: 'weekly_supervisors_and_exec',
        dryRun,
        startDate,
        endDate,
        meatKey: rawMeat,
        idempotencyKey,
        storesEvaluated: meter.storesSummaries.length,
        otherMajorShortagesCount: otherMajorShortages.length,
        totalSent: distribution.totalSent,
        totalFailed: distribution.totalFailed,
        sentScopes: distribution.sentScopes,
        dispatches: distribution.dispatches,
        elapsedMs: Date.now() - startedAt,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (err: any) {
    console.error('[CRON /api/cron/weekly-sobrantes-digest] Error:', err)
    return NextResponse.json(
      { success: false, error: err?.message || 'Internal Server Error' },
      { status: 500 }
    )
  }
}

export async function GET(req: Request) {
  return handleWeeklySobrantesDigest(req)
}

export async function POST(req: Request) {
  return handleWeeklySobrantesDigest(req)
}
