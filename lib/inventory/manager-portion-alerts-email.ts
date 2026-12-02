/**
 * @module lib/inventory/manager-portion-alerts-email
 * @description Despachador diario consolidado y obligatorio hacia los General Managers (y Asistentes de tienda)
 *   para el Control de Porciones de Carnes de **Tacos Gavilan** (`/api/cron/check-portion-alerts`).
 *
 * @businessRules
 *   - **Máximo 1 correo diario por sucursal (Cero Saturación)**: agrupa TODAS las proteínas con exceso
 *     detectadas por `scanPortionControlAlerts()` para una misma tienda en un único correo claro y accionable
 *     (en lugar de enviar 1 correo separado por cada carne).
 *   - **Destinatarios obligatorios (Escalera de Mando)**:
 *     * `To`: General Manager (`manager`) + Asistentes (`asistente`) activos de la sucursal (resueltos vía
 *       `loadEmailDeliverabilityContext` + `resolveDeliverableUserEmail` para 0 rebotes).
 *     * `CC`: Supervisor Regional asignado a la sucursal + `gonzalo@tacosgavilan.com`.
 *     * `BCC`: `carlos@tacosgavilan.com` (si no figura ya en `To`/`CC`).
 *   - **Transparencia de precios de tienda**: muestra exclusivamente impacto a **Precio Tienda (USD)**
 *     (nunca expone el margen interno de La Bodega a personal de sucursal).
 *   - **Idempotencia doble estricta**:
 *     1) Solo incluye alertas sin `email_sent_at` (a menos que `forceResend = true`).
 *     2) Persiste `daily_manager_portion_alerts_state` en `public.integrations` (`periodEnd -> storeIds[]`)
 *        y marca `portion_control_alerts.email_sent_at = NOW()` en todas las alertas agrupadas de la sucursal
 *        + 1 sola notificación consolidada en `public.notifications` (campana in-app).
 *   - **Protección de servidores (`server-db-protection.md`)**: reutiliza `triggeredAlerts` ya calculadas
 *     (0 lecturas extra de `pmix_daily_cache`), envía secuencialmente con pausa de `350 ms` y respeta
 *     estrictamente `dryRun` y `testTo` (`@tacosgavilan.com`).
 *
 * @dataFlow
 *   `GET/POST /api/cron/check-portion-alerts` -> `scanPortionControlAlerts({ sendEmails: false })`
 *   -> `dispatchConsolidatedDailyManagerPortionAlerts()` -> `sendSystemEmail()` (`noreply@tacosgavilan.com`)
 *   + `portion_control_alerts.email_sent_at` + `public.notifications` + `public.integrations`.
 */

import { getSupabaseAdminClient } from '@/lib/supabase'
import { sendSystemEmail } from '@/lib/system-mailer'
import { formatStoreDisplayName } from '@/lib/store-display'
import { resolveAppBaseUrl } from '@/lib/basecamp-todo-email'
import {
  loadEmailDeliverabilityContext,
  resolveDeliverableUserEmail,
} from '@/lib/email-recipient-guard'
import {
  formatSignedUSD,
} from '@/lib/inventory/food-cost-sales-resolver'
import {
  CORPORATE_EMAIL_GUARD_REGEX,
  normalizeCorporateEmail,
  type ComputedPortionAlert,
} from '@/lib/inventory/portion-control-alerts'
import {
  CALIBRATED_PROTEIN_SPECS,
  CALIBRATED_SIDE_SCOOPS,
  calcProteinPortionMetrics,
  getProteinScoopSpec,
  type CalibratedProteinKey,
} from '@/lib/inventory/scoop-weights'

const DAILY_MANAGER_STATE_SERVICE = 'daily_manager_portion_alerts_state'
const GONZALO_CC_EMAIL = 'gonzalo@tacosgavilan.com'
const CARLOS_BCC_EMAIL = 'carlos@tacosgavilan.com'

interface DailyManagerStatePayload {
  lastPeriodEnd?: string
  sentStoreIds?: number[]
  lastSentAt?: string
}

export interface ConsolidatedStoreManagerDispatch {
  storeId: number
  storeName: string
  periodStart: string
  periodEnd: string
  meatsCount: number
  meatKeys: string[]
  totalVarianceLbs: number
  totalDollarLossStore: number
  highestSeverity: 'warning' | 'critical'
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  htmlBytes: number
  sent: boolean
  skippedDuplicate?: boolean
  dryRun?: boolean
  bellInserted?: number
  messageId?: string
  providerUsed?: string
  error?: string
}

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatShortEsDate(iso: string): string {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return iso
  const months = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']
  const idx = Math.max(0, Math.min(11, Number(m[2]) - 1))
  return `${Number(m[3])} ${months[idx]}`
}

async function readDailyManagerState(): Promise<DailyManagerStatePayload | null> {
  const supabase = await getSupabaseAdminClient()
  const { data, error } = await supabase
    .from('integrations')
    .select('access_token')
    .eq('service_name', DAILY_MANAGER_STATE_SERVICE)
    .maybeSingle()
  if (error) {
    throw new Error(`Error leyendo estado diario de alertas (${DAILY_MANAGER_STATE_SERVICE}): ${error.message}`)
  }
  if (!data?.access_token) return null
  try {
    return JSON.parse(String(data.access_token)) as DailyManagerStatePayload
  } catch {
    return null
  }
}

async function persistDailyManagerState(payload: DailyManagerStatePayload): Promise<void> {
  const supabase = await getSupabaseAdminClient()
  const nowIso = new Date().toISOString()
  const serialized = JSON.stringify(payload)
  const { data: existing, error: selErr } = await supabase
    .from('integrations')
    .select('id')
    .eq('service_name', DAILY_MANAGER_STATE_SERVICE)
    .maybeSingle()
  if (selErr) {
    throw new Error(`Error consultando estado diario de alertas: ${selErr.message}`)
  }
  if (existing?.id) {
    const { error: updErr } = await supabase
      .from('integrations')
      .update({
        realm_id: payload.lastPeriodEnd || null,
        access_token: serialized,
        refresh_token: serialized,
        token_type: 'JSON',
        updated_at: nowIso,
      })
      .eq('id', existing.id)
    if (updErr) throw new Error(`Error actualizando estado diario de alertas: ${updErr.message}`)
  } else {
    const { error: insErr } = await supabase.from('integrations').insert({
      service_name: DAILY_MANAGER_STATE_SERVICE,
      realm_id: payload.lastPeriodEnd || null,
      access_token: serialized,
      refresh_token: serialized,
      token_type: 'JSON',
      expires_at: '2036-12-31T00:00:00.000Z',
      updated_at: nowIso,
    })
    if (insErr) throw new Error(`Error insertando estado diario de alertas: ${insErr.message}`)
  }
}

export interface StoreManagerRecipients {
  storeId: number
  storeName: string
  managerName: string | null
  managerEmail: string | null
  assistantEmails: string[]
  toEmails: string[]
  supervisorEmail: string | null
  supervisorName: string | null
  bellUserIds: number[]
}

/**
 * Resuelve en una sola pasada por consulta los correos entregables del Manager, Asistentes y Supervisor
 * para el conjunto de sucursales solicitado, garantizando cero rebotes vía `lib/email-recipient-guard.ts`.
 */
export async function resolveStoreManagerRecipientsMap(
  storeIds: number[]
): Promise<Map<number, StoreManagerRecipients>> {
  const result = new Map<number, StoreManagerRecipients>()
  if (storeIds.length === 0) return result

  const supabase = await getSupabaseAdminClient()
  const uniqueIds = Array.from(new Set(storeIds.filter((id) => Number.isFinite(id) && id > 0)))

  const [{ data: storeRows, error: stErr }, { data: staffRows, error: staffErr }, deliverabilityCtx] =
    await Promise.all([
      supabase
        .from('stores')
        .select('id, name, supervisor_id, supervisor_name')
        .in('id', uniqueIds),
      supabase
        .from('users')
        .select('id, full_name, email, google_email_connected, role, store_id, is_active')
        .in('store_id', uniqueIds),
      loadEmailDeliverabilityContext(supabase),
    ])

  if (stErr) throw new Error(`Error consultando stores: ${stErr.message}`)
  if (staffErr) throw new Error(`Error consultando managers/asistentes en users: ${staffErr.message}`)

  const supervisorIds = Array.from(
    new Set(
      (storeRows || [])
        .map((s: any) => Number(s.supervisor_id))
        .filter((id) => Number.isFinite(id) && id > 0)
    )
  )
  const supById = new Map<number, { email: string; name: string }>()
  if (supervisorIds.length > 0) {
    const { data: supUsers, error: supErr } = await supabase
      .from('users')
      .select('id, full_name, email, google_email_connected, is_active')
      .in('id', supervisorIds)
    if (supErr) throw new Error(`Error consultando supervisores: ${supErr.message}`)
    for (const u of supUsers || []) {
      if (u.is_active === false) continue
      const email = normalizeCorporateEmail(u.google_email_connected || u.email)
      if (email && CORPORATE_EMAIL_GUARD_REGEX.test(email)) {
        supById.set(Number(u.id), {
          email,
          name: String(u.full_name || '').trim() || 'Supervisor',
        })
      }
    }
  }

  for (const st of storeRows || []) {
    const sid = Number(st.id)
    const storeStaff = (staffRows || []).filter(
      (u: any) => Number(u.store_id) === sid && u.is_active !== false
    )
    const managerEmailsOrdered: string[] = []
    const assistantEmails: string[] = []
    const bellUserIds: number[] = []
    let managerEmail: string | null = null
    let managerName: string | null = null

    for (const u of storeStaff) {
      const role = String(u.role || '').trim().toLowerCase()
      const isMgr = role === 'manager' || role === 'gerente' || role === 'general_manager'
      const isAsst = role === 'asistente' || role === 'assistant'
      if (!isMgr && !isAsst) continue

      const uid = Number(u.id)
      if (Number.isFinite(uid) && uid > 0) bellUserIds.push(uid)

      const resolvedEmail = resolveDeliverableUserEmail(
        {
          id: u.id,
          email: u.email,
          google_email_connected: u.google_email_connected,
          role: u.role,
          full_name: u.full_name,
          store_id: sid,
          is_active: u.is_active,
        },
        deliverabilityCtx.verifiedCorporateEmails,
        deliverabilityCtx.assistantIndex,
        deliverabilityCtx.blockedExternalEmails
      )

      if (isMgr && resolvedEmail) {
        if (!managerEmail) {
          managerEmail = resolvedEmail
          managerName = String(u.full_name || '').trim() || null
        }
        if (!managerEmailsOrdered.includes(resolvedEmail)) managerEmailsOrdered.push(resolvedEmail)
      } else if (isAsst && resolvedEmail) {
        if (!assistantEmails.includes(resolvedEmail)) assistantEmails.push(resolvedEmail)
      }
    }

    const toSet = new Set<string>([...managerEmailsOrdered, ...assistantEmails])

    const supId = Number(st.supervisor_id)
    const supInfo = Number.isFinite(supId) ? supById.get(supId) : undefined
    if (Number.isFinite(supId) && supId > 0 && !bellUserIds.includes(supId)) {
      bellUserIds.push(supId)
    }

    result.set(sid, {
      storeId: sid,
      storeName: formatStoreDisplayName({ id: sid, name: String(st.name || '') }) || String(st.name || ''),
      managerName,
      managerEmail,
      assistantEmails,
      toEmails: Array.from(toSet),
      supervisorEmail: supInfo?.email || null,
      supervisorName: String(st.supervisor_name || supInfo?.name || '').trim() || null,
      bellUserIds,
    })
  }

  return result
}

export function buildConsolidatedDailyManagerAlertHtml(params: {
  storeId: number
  storeName: string
  periodStart: string
  periodEnd: string
  alerts: ComputedPortionAlert[]
  recipients: StoreManagerRecipients
  isPreview?: boolean
}): {
  subject: string
  html: string
  text: string
  totalVarianceLbs: number
  totalDollarLossStore: number
  highestSeverity: 'warning' | 'critical'
  htmlBytes: number
} {
  const sorted = [...params.alerts].sort((a, b) => {
    if (a.meat_key === 'asada' && b.meat_key !== 'asada') return -1
    if (b.meat_key === 'asada' && a.meat_key !== 'asada') return 1
    return b.dollar_loss_store - a.dollar_loss_store
  })

  const totalVarianceLbs = Math.round(sorted.reduce((s, a) => s + a.variance_lbs, 0) * 10) / 10
  const totalDollarLossStore = Math.round(sorted.reduce((s, a) => s + a.dollar_loss_store, 0) * 100) / 100
  const highestSeverity: 'warning' | 'critical' = sorted.some((a) => a.severity === 'critical')
    ? 'critical'
    : 'warning'
  const rangeLabel = `${formatShortEsDate(params.periodStart)} al ${formatShortEsDate(params.periodEnd)}`
  const cleanStore = formatStoreDisplayName({ id: params.storeId, name: params.storeName }) || params.storeName
  const baseUrl = resolveAppBaseUrl()
  const meatsUrl = `${baseUrl}/admin/food-cost/meats?store_id=${encodeURIComponent(String(params.storeId))}&startDate=${encodeURIComponent(params.periodStart)}&endDate=${encodeURIComponent(params.periodEnd)}`
  const tvfUrl = `${baseUrl}/admin/food-cost/teorico-vs-fisico?storeId=${encodeURIComponent(String(params.storeId))}&startDate=${encodeURIComponent(params.periodEnd)}&endDate=${encodeURIComponent(params.periodEnd)}`

  const meatsWord = sorted.length === 1 ? 'carne' : 'carnes'
  const severityEmoji = highestSeverity === 'critical' ? '🚨' : '⚠️'
  const previewPrefix = params.isPreview ? '[VISTA PREVIA] ' : ''
  const subject = `${previewPrefix}${severityEmoji} Alerta Diaria de Porciones (${sorted.length} ${meatsWord} · +$${Math.round(totalDollarLossStore).toLocaleString('en-US')} USD) — ${cleanStore} (${rangeLabel})`

  const rowsHtml = sorted
    .map((a) => {
      const spec = getProteinScoopSpec(a.meat_key || a.inventory_item_id || a.meat_name)
      const yieldFactor = Number(a.yield_factor) > 0 ? Number(a.yield_factor) : spec.yieldPct / 100
      const metrics = calcProteinPortionMetrics({
        proteinOrId: spec.key,
        physCookedOz: a.actual_lbs * yieldFactor * 16,
        theoCookedOz: a.theoretical_lbs * yieldFactor * 16,
      })
      const realOz =
        a.theoretical_lbs > 0
          ? metrics.actualAvgOzPerTaco
          : Math.round((spec.tacoOz + a.excess_oz_per_taco) * 100) / 100
      const realBurritoOz =
        a.theoretical_lbs > 0
          ? metrics.actualAvgOzPerBurrito
          : spec.tacoOz > 0
            ? Math.round((spec.burritoOz + a.excess_oz_per_taco * (spec.burritoOz / spec.tacoOz)) * 100) / 100
            : spec.burritoOz
      const shiftLbl =
        a.dominant_shift === 'AM'
          ? 'Turno AM'
          : a.dominant_shift === 'PM'
            ? 'Turno PM'
            : 'Ambos turnos'
      const sevBadge =
        a.severity === 'critical'
          ? '<span class="b b-c">Crítico</span>'
          : '<span class="b b-w">Atención</span>'
      return `<tr>
        <td class="td l"><div class="fw8">${escapeHtml(a.meat_name)}</div><div class="sub">${a.span_days}d · ${shiftLbl}</div></td>
        <td class="td r nw">${a.theoretical_lbs.toFixed(1)} lb</td>
        <td class="td r nw fw7">${a.actual_lbs.toFixed(1)} lb</td>
        <td class="td r nw fw8 cr">+${a.variance_bags.toFixed(1)} bol.<div class="sub">+${a.variance_lbs.toFixed(1)} lb</div></td>
        <td class="td c"><span class="b ${a.severity === 'critical' ? 'b-c' : 'b-w'}">+${a.variance_pct.toFixed(1)}%</span></td>
        <td class="td c nw"><strong>${realOz.toFixed(2)} oz</strong> taco<div class="sub">cuchara ${spec.scoopStampSmall} · meta ${spec.tacoOz.toFixed(2)} oz</div><div class="sub">burrito ~${realBurritoOz.toFixed(2)} oz (meta ${spec.burritoOz.toFixed(2)} oz)</div></td>
        <td class="td r nw fw8 cr">${formatSignedUSD(a.dollar_loss_store, { decimals: 0 })}</td>
        <td class="td c">${sevBadge}</td>
      </tr>`
    })
    .join('')

  const alertedTargetsSummary = sorted
    .map((a) => {
      const spec = getProteinScoopSpec(a.meat_key || a.inventory_item_id || a.meat_name)
      return `${escapeHtml(spec.displayNameEs)}: <strong>${spec.tacoOz.toFixed(1)} / ${spec.burritoOz.toFixed(1)} oz</strong>`
    })
    .join(' · ')

  const cheatSheetOrder: readonly CalibratedProteinKey[] = [
    'asada',
    'pollo',
    'pastor',
    'cabeza',
    'lengua',
    'carnitas',
    'buche',
    'chorizo',
  ]
  const alertedKeysSet = new Set(sorted.map((a) => getProteinScoopSpec(a.meat_key || a.meat_name).key))
  const cheatSheetMeatRowsHtml = cheatSheetOrder
    .map((key) => {
      const s = CALIBRATED_PROTEIN_SPECS[key]
      const isAlerted = alertedKeysSet.has(key)
      const note =
        key === 'cabeza' || key === 'lengua'
          ? 'al vapor'
          : key === 'carnitas'
            ? 'bolsa 6 oz → 4.2 oz caliente'
            : key === 'buche'
              ? 'bolsa 6 oz → 4.3 oz caliente'
              : key === 'chorizo'
                ? 'bolsa 8 oz → 4.4 oz cocido (Desayunos: ½ bolsa = 4.0 oz crudas)'
                : ''
      const rowBg = isAlerted ? 'background:#fff1f2;' : ''
      return `<tr style="${rowBg}">
        <td class="td l"><span class="fw8">${escapeHtml(s.displayNameEs)}</span>${isAlerted ? ' <span class="b b-c">En Alerta</span>' : ''}${note ? `<div class="sub">${escapeHtml(note)}</div>` : ''}</td>
        <td class="td c nw"><strong>${s.tacoOz.toFixed(1)} oz</strong><div class="sub">cuchara ${s.scoopStampSmall}</div></td>
        <td class="td c nw"><strong>${s.burritoOz.toFixed(1)} oz</strong><div class="sub">cuchara ${s.scoopStampLarge}</div></td>
        <td class="td c nw">${s.meatOnlyOz.toFixed(1)} oz</td>
        <td class="td c nw">${s.yieldPct.toFixed(s.yieldPct % 1 === 0 ? 1 : 2)}%</td>
      </tr>`
    })
    .join('')
  const arrozSpec = CALIBRATED_SIDE_SCOOPS.arroz
  const frijolSpec = CALIBRATED_SIDE_SCOOPS.frijolMolido

  const managerGreeting = params.recipients.managerName
    ? `Responsable de sucursal: <strong>${escapeHtml(params.recipients.managerName)}</strong>${params.recipients.supervisorName ? ` · Supervisor: <strong>${escapeHtml(params.recipients.supervisorName)}</strong>` : ''}`
    : params.recipients.supervisorName
      ? `Supervisor Regional: <strong>${escapeHtml(params.recipients.supervisorName)}</strong>`
      : 'Equipo Gerencial de Sucursal'

  const html = `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1.0"/><title>${escapeHtml(subject)}</title><style>
body{margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a}
.tbl{border-collapse:collapse;width:100%;border:1px solid #cbd5e1}
.th{padding:8px 7px;background:#f8fafc;border-bottom:1px solid #cbd5e1;font-size:10px;text-transform:uppercase;color:#475569;font-weight:800}
.td{padding:8px 7px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#0f172a}
.l{text-align:left}.r{text-align:right}.c{text-align:center}.nw{white-space:nowrap}
.fw7{font-weight:700}.fw8{font-weight:800}.cr{color:#be123c}
.sub{font-size:10px;color:#64748b;margin-top:2px;font-weight:500}
.b{display:inline-block;padding:2px 7px;border-radius:999px;font-size:10px;font-weight:800;white-space:nowrap;border:1px solid transparent}
.b-c{background:#ffe4e6;color:#9f1239;border-color:#fda4af}
.b-w{background:#fef3c7;color:#92400e;border-color:#fcd34d}
.kpi{background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:10px}
.kpi-r{background:#fff1f2;border:1px solid #fda4af;border-radius:10px;padding:10px}
</style></head><body>
<table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f1f5f9;padding:18px 8px;"><tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:760px;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #cbd5e1;">
<tr><td style="background:${highestSeverity === 'critical' ? '#9f1239' : '#b45309'};padding:20px 24px;color:#ffffff;">
<div style="font-size:10px;font-weight:800;letter-spacing:1.1px;text-transform:uppercase;color:#fecdd3;">TACOS GAVILAN · ALERTA DIARIA OBLIGATORIA DE CONTROL DE PORCIONES</div>
<h1 style="margin:6px 0 4px 0;font-size:20px;font-weight:900;color:#ffffff;">${severityEmoji} Sucursal ${escapeHtml(cleanStore)} — ${sorted.length} ${meatsWord} con exceso</h1>
<div style="font-size:12px;color:#f8fafc;font-weight:600;">Tramo evaluado: <strong>${escapeHtml(rangeLabel)}</strong> · ${managerGreeting}</div>
</td></tr>

<tr><td style="padding:18px 22px 10px 22px;">
<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td width="33%" style="padding:0 5px 8px 0;vertical-align:top;"><div class="kpi"><div style="font-size:10px;font-weight:800;text-transform:uppercase;color:#64748b;">Carnes en Alerta</div><div style="font-size:20px;font-weight:900;margin-top:3px;">${sorted.length}</div><div class="sub">Consolidadas en 1 aviso diario</div></div></td>
<td width="33%" style="padding:0 5px 8px 5px;vertical-align:top;"><div class="kpi"><div style="font-size:10px;font-weight:800;text-transform:uppercase;color:#64748b;">Exceso Crudo Total</div><div style="font-size:20px;font-weight:900;color:#be123c;margin-top:3px;">+${totalVarianceLbs.toFixed(1)} lb</div><div class="sub">Sobre consumo teórico POS</div></div></td>
<td width="34%" style="padding:0 0 8px 5px;vertical-align:top;"><div class="kpi-r"><div style="font-size:10px;font-weight:800;text-transform:uppercase;color:#9f1239;">Impacto Estimado (Tienda)</div><div style="font-size:20px;font-weight:900;color:#be123c;margin-top:3px;">+$${Math.round(totalDollarLossStore).toLocaleString('en-US')} USD</div><div class="sub" style="color:#9f1239;font-weight:700;">Plazo obligatorio de atención: 24 horas</div></div></td>
</tr></table>

<table class="tbl" cellpadding="0" cellspacing="0" border="0" style="margin-top:8px;">
<thead><tr>
<th class="th l">Carne</th>
<th class="th r">Teórico POS</th>
<th class="th r">Real Físico</th>
<th class="th r">Exceso</th>
<th class="th c">Var. %</th>
<th class="th c">Porción Real</th>
<th class="th r">Impacto USD</th>
<th class="th c">Nivel</th>
</tr></thead>
<tbody>${rowsHtml}</tbody>
</table>

<div style="margin-top:14px;background:#fffbeb;border:1px solid #fcd34d;border-radius:10px;padding:12px 14px;">
<div style="font-size:12px;font-weight:900;color:#92400e;margin-bottom:5px;">Acciones Obligatorias del General Manager (Plazo Máximo 24 Horas)</div>
<ol style="margin:0;padding-left:18px;font-size:12px;color:#78350f;line-height:1.55;">
<li><strong>Calibración física en báscula (AM y PM):</strong> Pesar muestra real de <strong>5 tacos (cuchara 1.5 fl oz)</strong> y <strong>3 burritos (cuchara 6 fl oz)</strong> con el taquero/parrillero en turno contra el <strong>peso real cocido en báscula</strong> de cada carne (${alertedTargetsSummary}).</li>
<li><strong>Verificar conteo físico post-cierre y bolsas pre-porcionadas:</strong> Confirmar que toda comida de personal, cortesías y mermas se capturen en Toast POS y que el sobrante nocturno se cuente estrictamente después del cierre.</li>
<li><strong>Registrar evidencia en el sistema:</strong> Entrar al panel de Control de Porciones para confirmar la alerta, registrar la calibración y cerrar el seguimiento dentro de las próximas 24 horas.</li>
</ol>
</div>

<div style="margin-top:14px;background:#ffffff;border:1px solid #cbd5e1;border-radius:10px;overflow:hidden;">
<div style="background:#f8fafc;border-bottom:1px solid #cbd5e1;padding:9px 12px;font-size:11px;font-weight:900;color:#0f172a;text-transform:uppercase;">⚖️ Guía Oficial en Báscula Digital — Utensilio vs. Peso Real Cocido (Tacos Gavilan)</div>
<table class="tbl" cellpadding="0" cellspacing="0" border="0" style="border:none;">
<thead><tr>
<th class="th l">Proteína</th>
<th class="th c">Taco/Sope/Mulita<div class="sub">Cuchara 1.5 fl oz</div></th>
<th class="th c">Burrito/Plato/Torta/Q.<div class="sub">Cuchara 6 fl oz</div></th>
<th class="th c">Meat Only<div class="sub">2 × 6 fl oz</div></th>
<th class="th c">Yield Real</th>
</tr></thead>
<tbody>${cheatSheetMeatRowsHtml}</tbody>
</table>
<div style="padding:10px 12px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:11.5px;color:#334155;line-height:1.55;">
<strong>🍚 Arroz (5 lb vapor):</strong> Cuchara <strong>${arrozSpec.scoopStamp}</strong> rasa = <strong>${arrozSpec.fullScoopOz.toFixed(1)} oz</strong> (Burritos, Platos, Taco Plate y Side Rice · ½ cuchara = ${arrozSpec.halfScoopOz.toFixed(1)} oz).<br/>
<strong>🫘 Frijol Molido (10 lb vapor):</strong> Cuchara <strong>${frijolSpec.scoopStamp}</strong> rasa = <strong>${frijolSpec.fullScoopOz.toFixed(1)} oz</strong> (Burritos y Platos) · <strong>½ cuchara ${frijolSpec.scoopStamp} = ${frijolSpec.tortaSopeOz.toFixed(1)} oz</strong> (Tortas y Sopes) · <strong>Burrito Beans &amp; Cheese</strong> = 2 cucharas (<strong>${frijolSpec.burritoBeansCheeseOz.toFixed(1)} oz</strong>) + <strong>${frijolSpec.burritoBeansCheeseCheeseOz.toFixed(1)} oz queso</strong> · <strong>Burrito Bean &amp; Rice</strong> = 2 cucharas frijol (<strong>${frijolSpec.burritoBeansCheeseOz.toFixed(1)} oz</strong>) + 1 cuchara arroz (<strong>${arrozSpec.fullScoopOz.toFixed(1)} oz</strong>).
</div>
</div>

<div style="text-align:center;margin:18px 0 6px 0;">
<a href="${escapeHtml(meatsUrl)}" target="_blank" style="display:inline-block;background:#9f1239;color:#ffffff;font-size:13px;font-weight:800;text-decoration:none;padding:11px 20px;border-radius:9px;margin:4px;">Atender Alerta y Registrar Calibración →</a>
<a href="${escapeHtml(tvfUrl)}" target="_blank" style="display:inline-block;background:#0f172a;color:#ffffff;font-size:13px;font-weight:800;text-decoration:none;padding:11px 20px;border-radius:9px;margin:4px;">Ver Reporte 1D Teórico vs. Físico →</a>
</div>
</td></tr>

<tr><td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:12px 22px;text-align:center;font-size:11px;color:#64748b;">
<strong>Tacos Gavilan</strong> · Sistema de Monitoreo · Aviso diario consolidado (máx. 1 correo/día por sucursal con exceso)
</td></tr>
</table></td></tr></table></body></html>`

  const textLines = [
    `TACOS GAVILAN — ALERTA DIARIA DE PORCIONES (${cleanStore} | ${rangeLabel})`,
    `Carnes en alerta: ${sorted.length} | Exceso total: +${totalVarianceLbs.toFixed(1)} lb | Impacto: +$${Math.round(totalDollarLossStore)} USD`,
    '',
    ...sorted.map(
      (a) =>
        `- ${a.meat_name}: POS ${a.theoretical_lbs.toFixed(1)} lb vs Real ${a.actual_lbs.toFixed(1)} lb (+${a.variance_bags.toFixed(1)} bol., +${a.variance_pct.toFixed(1)}%, +$${Math.round(a.dollar_loss_store)} USD)`
    ),
    '',
    `Atender en sistema: ${meatsUrl}`,
  ]

  return {
    subject,
    html,
    text: textLines.join('\n'),
    totalVarianceLbs,
    totalDollarLossStore,
    highestSeverity,
    htmlBytes: Buffer.byteLength(html, 'utf8'),
  }
}

/**
 * Despacha 1 correo diario consolidado por cada sucursal que tenga 1 o más alertas en `triggeredAlerts`.
 * - En modo live: envía a `Manager + Asistentes`, `CC: Supervisor + Gonzalo`, `BCC: Carlos`, marca
 *   `portion_control_alerts.email_sent_at` en todas las alertas de esa tienda y registra 1 notificación in-app.
 * - En modo `testTo`: envía solo la sucursal principal (o la filtrada) a `testTo` sin tocar `email_sent_at` ni `integrations`.
 */
export async function dispatchConsolidatedDailyManagerPortionAlerts(params: {
  triggeredAlerts: ComputedPortionAlert[]
  periodEnd: string
  dryRun?: boolean
  forceResend?: boolean
  testTo?: string | null
}): Promise<{
  dispatches: ConsolidatedStoreManagerDispatch[]
  sentCount: number
  skippedDuplicateCount: number
  failedCount: number
}> {
  const dryRun = Boolean(params.dryRun)
  const forceResend = Boolean(params.forceResend)
  const safeTestTo = params.testTo ? normalizeCorporateEmail(params.testTo) : null
  const isTestPreview = Boolean(safeTestTo)

  // Agrupar por sucursal
  const alertsByStore = new Map<number, ComputedPortionAlert[]>()
  for (const a of params.triggeredAlerts || []) {
    if (!forceResend && !isTestPreview && a.email_sent_at) continue
    const list = alertsByStore.get(a.store_id) || []
    list.push(a)
    alertsByStore.set(a.store_id, list)
  }

  if (alertsByStore.size === 0) {
    return { dispatches: [], sentCount: 0, skippedDuplicateCount: 0, failedCount: 0 }
  }

  const prevState = !isTestPreview && !dryRun ? await readDailyManagerState() : null
  const alreadySentStoreSet = new Set<number>(
    prevState?.lastPeriodEnd === params.periodEnd && Array.isArray(prevState.sentStoreIds)
      ? prevState.sentStoreIds.map(Number)
      : []
  )

  const recipientsMap = await resolveStoreManagerRecipientsMap(Array.from(alertsByStore.keys()))
  const supabase = await getSupabaseAdminClient()

  // Ordenar tiendas por mayor pérdida USD para priorizar en preview o inspección
  const orderedStoreEntries = Array.from(alertsByStore.entries()).sort(([, a], [, b]) => {
    const lossA = a.reduce((s, x) => s + x.dollar_loss_store, 0)
    const lossB = b.reduce((s, x) => s + x.dollar_loss_store, 0)
    return lossB - lossA
  })

  const dispatches: ConsolidatedStoreManagerDispatch[] = []
  const newlySentStoreIds: number[] = []
  let sentCount = 0
  let skippedDuplicateCount = 0
  let failedCount = 0

  for (const [storeId, storeAlerts] of orderedStoreEntries) {
    const rec = recipientsMap.get(storeId) || {
      storeId,
      storeName: storeAlerts[0].store_name,
      managerName: null,
      managerEmail: storeAlerts[0].manager_email || null,
      assistantEmails: storeAlerts[0].assistant_emails || [],
      toEmails: [
        ...(storeAlerts[0].manager_email ? [storeAlerts[0].manager_email] : []),
        ...(storeAlerts[0].assistant_emails || []),
      ],
      supervisorEmail: storeAlerts[0].supervisor_email || null,
      supervisorName: null,
      bellUserIds: [],
    }

    const periodStart = storeAlerts.reduce(
      (min, a) => (a.period_start < min ? a.period_start : min),
      storeAlerts[0].period_start
    )
    const periodEnd = storeAlerts.reduce(
      (max, a) => (a.period_end > max ? a.period_end : max),
      storeAlerts[0].period_end
    )

    const effectiveTo = isTestPreview ? [safeTestTo!] : rec.toEmails
    const ccSet = new Set<string>()
    if (!isTestPreview) {
      if (rec.supervisorEmail && !effectiveTo.includes(rec.supervisorEmail)) {
        ccSet.add(rec.supervisorEmail)
      }
      if (!effectiveTo.includes(GONZALO_CC_EMAIL)) {
        ccSet.add(GONZALO_CC_EMAIL)
      }
    }
    const effectiveCc = Array.from(ccSet)
    const effectiveBcc =
      !isTestPreview &&
      !effectiveTo.includes(CARLOS_BCC_EMAIL) &&
      !effectiveCc.includes(CARLOS_BCC_EMAIL)
        ? [CARLOS_BCC_EMAIL]
        : []

    const built = buildConsolidatedDailyManagerAlertHtml({
      storeId,
      storeName: rec.storeName,
      periodStart,
      periodEnd,
      alerts: storeAlerts,
      recipients: rec,
      isPreview: isTestPreview,
    })

    const baseItem: Omit<ConsolidatedStoreManagerDispatch, 'sent'> = {
      storeId,
      storeName: rec.storeName,
      periodStart,
      periodEnd,
      meatsCount: storeAlerts.length,
      meatKeys: storeAlerts.map((a) => a.meat_key),
      totalVarianceLbs: built.totalVarianceLbs,
      totalDollarLossStore: built.totalDollarLossStore,
      highestSeverity: built.highestSeverity,
      to: effectiveTo,
      cc: effectiveCc,
      bcc: effectiveBcc,
      subject: built.subject,
      htmlBytes: built.htmlBytes,
    }

    if (!isTestPreview && !forceResend && alreadySentStoreSet.has(storeId)) {
      skippedDuplicateCount++
      dispatches.push({ ...baseItem, sent: false, skippedDuplicate: true })
      continue
    }

    if (isTestPreview && sentCount >= 1) {
      skippedDuplicateCount++
      dispatches.push({ ...baseItem, sent: false, skippedDuplicate: true })
      continue
    }

    if (dryRun) {
      dispatches.push({ ...baseItem, sent: false, dryRun: true })
      continue
    }

    if (effectiveTo.length === 0) {
      failedCount++
      dispatches.push({
        ...baseItem,
        sent: false,
        error: 'Sin correo de Manager ni Asistentes activos para esta sucursal',
      })
      continue
    }

    try {
      const mailRes = await sendSystemEmail({
        fromName: 'Sistema de Monitoreo',
        to: effectiveTo,
        cc: effectiveCc.length > 0 ? effectiveCc : undefined,
        bcc: effectiveBcc.length > 0 ? effectiveBcc : undefined,
        subject: built.subject,
        html: built.html,
        text: built.text,
      })

      let bellInserted = 0
      if (!isTestPreview) {
        const sentIso = new Date().toISOString()
        const alertIds = storeAlerts
          .map((a) => a.id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0)
        if (alertIds.length > 0) {
          await supabase
            .from('portion_control_alerts')
            .update({ email_sent_at: sentIso })
            .in('id', alertIds)
        }
        for (const a of storeAlerts) a.email_sent_at = sentIso

        if (rec.bellUserIds.length > 0) {
          const meatsSummary = storeAlerts
            .slice(0, 3)
            .map((a) => `${a.meat_name} (+${a.variance_pct.toFixed(0)}%)`)
            .join(', ')
          const notifRows = rec.bellUserIds.map((uid) => ({
            user_id: String(uid),
            type: built.highestSeverity === 'critical' ? 'alert' : 'warning',
            title: `${built.highestSeverity === 'critical' ? '🚨' : '⚠️'} Porciones ${rec.storeName}: ${storeAlerts.length} ${storeAlerts.length === 1 ? 'carne' : 'carnes'} (+$${Math.round(built.totalDollarLossStore)})`,
            message: `Exceso físico en ${meatsSummary}${storeAlerts.length > 3 ? ` y ${storeAlerts.length - 3} más` : ''}. Calibra en báscula y registra acción en <24h.`,
            link: `/admin/food-cost/meats?store_id=${encodeURIComponent(String(storeId))}&startDate=${encodeURIComponent(periodStart)}&endDate=${encodeURIComponent(periodEnd)}`,
            reference_id: `${storeId}:${periodEnd}`,
            reference_type: 'portion_control_daily_consolidated',
          }))
          const { error: bellErr } = await supabase.from('notifications').insert(notifRows)
          if (!bellErr) bellInserted = notifRows.length
        }

        newlySentStoreIds.push(storeId)
      }

      sentCount++
      dispatches.push({
        ...baseItem,
        sent: true,
        bellInserted,
        messageId: mailRes.messageId,
        providerUsed: mailRes.providerUsed,
      })

      // Pausa breve entre envíos secuenciales para proteger Gmail API
      await new Promise((r) => setTimeout(r, 350))
    } catch (err: any) {
      failedCount++
      dispatches.push({
        ...baseItem,
        sent: false,
        error: err?.message || String(err),
      })
    }
  }

  if (!isTestPreview && !dryRun && newlySentStoreIds.length > 0) {
    const mergedIds = Array.from(new Set([...Array.from(alreadySentStoreSet), ...newlySentStoreIds]))
    await persistDailyManagerState({
      lastPeriodEnd: params.periodEnd,
      sentStoreIds: mergedIds,
      lastSentAt: new Date().toISOString(),
    }).catch((err) => {
      console.warn('[ManagerPortionAlerts] Error guardando estado diario:', err)
    })
  }

  return { dispatches, sentCount, skippedDuplicateCount, failedCount }
}
