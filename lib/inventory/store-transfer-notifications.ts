/**
 * @module lib/inventory/store-transfer-notifications
 * @description Despachador de notificaciones (campana in-app `public.notifications` + correo
 *   corporativo vía `sendSystemEmail` / `noreply@tacosgavilan.com`) para el sistema de
 *   **Traslados de Mercancía entre Sucursales** (`/inventory/transfers`) de **Tacos Gavilan**.
 *
 * @businessRules
 * - **Doble candado de confirmación (Origen ↔ Destino)**:
 *   * Cuando una sucursal registra un traslado (`status = 'pending'`), se notifica de inmediato
 *     a la **sucursal contraparte** (Manager + Asistentes en `To`, Supervisor(es) en `CC`) con
 *     enlace directo a `/inventory/transfers?tab=pending` para confirmar o rechazar con 1 clic.
 *   * Cuando un `admin` o `supervisor` registra un traslado ya confirmado (`status = 'confirmed'`),
 *     se envía notificación informativa de campana y correo a ambas sucursales para transparencia.
 *   * Cuando un traslado pendiente es **confirmado** o **rechazado**, se notifica por campana a
 *     ambas sucursales (y en caso de rechazo se envía correo con el motivo para corrección inmediata).
 * - **Cero rebotes**: reutiliza `resolveStoreManagerRecipientsMap()` (`lib/email-recipient-guard.ts`).
 * - **Precio Tienda (USD)**: solo muestra costo a precio tienda (`USD`); jamás expone márgenes de Bodega.
 * - **No bloqueante**: cualquier fallo de correo se captura limpiamente sin abortar la transacción en DB.
 *
 * @dataFlow
 * - `POST / PATCH /api/inventory/transfers` -> `dispatchStoreTransferNotifications()` ->
 *   `resolveStoreManagerRecipientsMap()` -> `public.notifications` + `sendSystemEmail()`.
 */

import { getSupabaseAdminClient } from '@/lib/supabase'
import { sendSystemEmail } from '@/lib/system-mailer'
import { formatStoreDisplayName } from '@/lib/store-display'
import { resolveAppBaseUrl } from '@/lib/basecamp-todo-email'
import { resolveStoreManagerRecipientsMap } from '@/lib/inventory/manager-portion-alerts-email'
import type { StoreTransferReason } from '@/lib/inventory/store-transfers'

export type TransferNotificationEvent =
  | 'created_pending'
  | 'created_confirmed'
  | 'confirmed'
  | 'rejected'

export interface TransferNotificationLine {
  itemName: string
  itemSku: string | null
  unitDesc: string | null
  quantity: number
  unitCostUsd: number
}

export interface DispatchStoreTransferNotificationParams {
  event: TransferNotificationEvent
  transferGroupId: string
  folioCode: string
  transferDate: string
  fromStoreId: number
  fromStoreName: string
  toStoreId: number
  toStoreName: string
  reason: StoreTransferReason
  carrierName: string | null
  notes: string | null
  rejectionReason?: string | null
  actorUserId: number | null
  actorName: string
  actorStoreId: number | null
  lines: TransferNotificationLine[]
}

export interface DispatchStoreTransferNotificationResult {
  bellInserted: number
  emailSent: boolean
  to: string[]
  cc: string[]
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

function formatUsd(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0
  return `$${safe.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function formatReasonLabelEs(reason: StoreTransferReason): string {
  switch (reason) {
    case 'emergency':
      return 'Emergencia / Faltante'
    case 'rebalance':
      return 'Rebalanceo de Inventario'
    case 'other':
      return 'Otro Motivo'
    case 'loan':
    default:
      return 'Préstamo entre Sucursales'
  }
}

function buildTransferEmailHtml(params: {
  event: TransferNotificationEvent
  folioCode: string
  transferDate: string
  fromLabel: string
  toLabel: string
  reasonLabel: string
  carrierName: string | null
  notes: string | null
  rejectionReason?: string | null
  actorName: string
  lines: TransferNotificationLine[]
  totalUsd: number
  actionUrl: string
}): string {
  const isPending = params.event === 'created_pending'
  const isRejected = params.event === 'rejected'

  const accentBg = isRejected ? '#991B1B' : isPending ? '#B45309' : '#065F46'
  const badgeText = isRejected
    ? 'TRASLADO RECHAZADO'
    : isPending
      ? 'PENDIENTE DE CONFIRMACIÓN'
      : 'TRASLADO CONFIRMADO'
  const headline = isRejected
    ? `Traslado ${params.folioCode} fue rechazado`
    : isPending
      ? `Confirma recibo del traslado ${params.folioCode}`
      : `Traslado ${params.folioCode} registrado y aplicado`
  const subline = isRejected
    ? `Revisado por ${params.actorName}. Por favor verifica el conteo físico y registra el ajuste correcto si aplica.`
    : isPending
      ? `Registrado por ${params.actorName}. Mientras esté pendiente NO ajusta Orden Diaria ni Food Cost; confirma al verificar físicamente la mercancía.`
      : `Aplicado por ${params.actorName}. Este traslado ya ajusta automáticamente Orden Diaria, Sobrantes y Teórico vs. Físico.`

  const rowsHtml = params.lines
    .map((ln) => {
      const subtotal = Math.round(ln.quantity * ln.unitCostUsd * 100) / 100
      const qtyFmt = Number.isInteger(ln.quantity) ? String(ln.quantity) : ln.quantity.toFixed(2)
      return `
        <tr>
          <td style="padding:10px 12px;border-bottom:1px solid #E5E7EB;font-weight:700;color:#111827;font-size:13px;">
            ${escapeHtml(ln.itemName)}
            ${ln.itemSku || ln.unitDesc ? `<div style="font-size:11px;font-weight:500;color:#6B7280;margin-top:2px;">${escapeHtml([ln.itemSku, ln.unitDesc].filter(Boolean).join(' · '))}</div>` : ''}
          </td>
          <td style="padding:10px 12px;border-bottom:1px solid #E5E7EB;text-align:right;font-weight:800;color:#1D4ED8;font-size:13px;white-space:nowrap;">${escapeHtml(qtyFmt)}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #E5E7EB;text-align:right;color:#4B5563;font-size:12px;white-space:nowrap;">${formatUsd(ln.unitCostUsd)}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #E5E7EB;text-align:right;font-weight:800;color:#111827;font-size:13px;white-space:nowrap;">${formatUsd(subtotal)}</td>
        </tr>`
    })
    .join('')

  return `<!DOCTYPE html>
<html lang="es">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1.0" /></head>
<body style="margin:0;padding:0;background:#F3F4F6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111827;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F3F4F6;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;width:100%;background:#FFFFFF;border-radius:16px;overflow:hidden;border:1px solid #E5E7EB;">
          <tr>
            <td style="background:${accentBg};padding:22px 26px;color:#FFFFFF;">
              <div style="font-size:11px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;opacity:0.9;">Tacos Gavilan · Control de Inventario</div>
              <div style="margin-top:6px;display:inline-block;padding:3px 10px;border-radius:999px;background:rgba(255,255,255,0.18);font-size:11px;font-weight:800;letter-spacing:0.6px;">${badgeText}</div>
              <h1 style="margin:10px 0 4px 0;font-size:20px;line-height:1.25;font-weight:900;color:#FFFFFF;">${escapeHtml(headline)}</h1>
              <p style="margin:0;font-size:13px;line-height:1.45;color:rgba(255,255,255,0.92);">${escapeHtml(subline)}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:22px 26px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F9FAFB;border:1px solid #E5E7EB;border-radius:12px;margin-bottom:18px;">
                <tr>
                  <td style="padding:14px 16px;width:50%;vertical-align:top;border-right:1px solid #E5E7EB;">
                    <div style="font-size:10px;font-weight:800;text-transform:uppercase;color:#6B7280;letter-spacing:0.6px;">Sucursal Entrega (Origen)</div>
                    <div style="font-size:15px;font-weight:900;color:#DC2626;margin-top:3px;">${escapeHtml(params.fromLabel)}</div>
                  </td>
                  <td style="padding:14px 16px;width:50%;vertical-align:top;">
                    <div style="font-size:10px;font-weight:800;text-transform:uppercase;color:#6B7280;letter-spacing:0.6px;">Sucursal Recibe (Destino)</div>
                    <div style="font-size:15px;font-weight:900;color:#059669;margin-top:3px;">${escapeHtml(params.toLabel)}</div>
                  </td>
                </tr>
              </table>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-bottom:18px;font-size:12px;color:#374151;">
                <tr>
                  <td style="padding:4px 0;"><strong>Folio:</strong> <span style="font-family:monospace;font-weight:800;">${escapeHtml(params.folioCode)}</span></td>
                  <td style="padding:4px 0;text-align:right;"><strong>Fecha laboral:</strong> ${escapeHtml(params.transferDate)}</td>
                </tr>
                <tr>
                  <td style="padding:4px 0;"><strong>Motivo:</strong> ${escapeHtml(params.reasonLabel)}</td>
                  <td style="padding:4px 0;text-align:right;"><strong>Quien traslada:</strong> ${escapeHtml(params.carrierName || 'No especificado')}</td>
                </tr>
              </table>

              ${
                params.rejectionReason
                  ? `<div style="margin-bottom:16px;padding:12px 14px;border-radius:10px;background:#FEF2F2;border:1px solid #FECACA;color:#991B1B;font-size:12px;"><strong>Motivo del rechazo:</strong> ${escapeHtml(params.rejectionReason)}</div>`
                  : ''
              }
              ${
                params.notes
                  ? `<div style="margin-bottom:16px;padding:10px 14px;border-radius:10px;background:#EFF6FF;border:1px solid #BFDBFE;color:#1E3A8A;font-size:12px;"><strong>Notas:</strong> ${escapeHtml(params.notes)}</div>`
                  : ''
              }

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #E5E7EB;border-radius:10px;overflow:hidden;border-collapse:separate;">
                <thead>
                  <tr style="background:#F3F4F6;">
                    <th style="padding:9px 12px;text-align:left;font-size:11px;font-weight:800;color:#4B5563;text-transform:uppercase;">Producto</th>
                    <th style="padding:9px 12px;text-align:right;font-size:11px;font-weight:800;color:#4B5563;text-transform:uppercase;">Cant.</th>
                    <th style="padding:9px 12px;text-align:right;font-size:11px;font-weight:800;color:#4B5563;text-transform:uppercase;">Costo U.</th>
                    <th style="padding:9px 12px;text-align:right;font-size:11px;font-weight:800;color:#4B5563;text-transform:uppercase;">Subtotal</th>
                  </tr>
                </thead>
                <tbody>
                  ${rowsHtml}
                  <tr style="background:#F9FAFB;">
                    <td colspan="3" style="padding:11px 12px;text-align:right;font-size:12px;font-weight:800;color:#374151;">VALOR TOTAL DEL TRASLADO (USD TIENDA)</td>
                    <td style="padding:11px 12px;text-align:right;font-size:15px;font-weight:900;color:#111827;white-space:nowrap;">${formatUsd(params.totalUsd)}</td>
                  </tr>
                </tbody>
              </table>

              <div style="text-align:center;margin-top:22px;">
                <a href="${escapeHtml(params.actionUrl)}" style="display:inline-block;padding:12px 24px;border-radius:10px;background:${accentBg};color:#FFFFFF;font-size:13px;font-weight:800;text-decoration:none;">
                  ${isPending ? 'Revisar y Confirmar Traslado →' : 'Ver Traslado en el Sistema →'}
                </a>
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:14px 26px;background:#F9FAFB;border-top:1px solid #E5E7EB;font-size:11px;color:#6B7280;text-align:center;">
              Tacos Gavilan · Sistema Operativo de Inventario y Traslados · Valores en USD a precio tienda.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`
}

export async function dispatchStoreTransferNotifications(
  params: DispatchStoreTransferNotificationParams
): Promise<DispatchStoreTransferNotificationResult> {
  const result: DispatchStoreTransferNotificationResult = {
    bellInserted: 0,
    emailSent: false,
    to: [],
    cc: [],
  }

  try {
    const supabase = await getSupabaseAdminClient()
    const recipientsMap = await resolveStoreManagerRecipientsMap([params.fromStoreId, params.toStoreId])
    const fromRec = recipientsMap.get(params.fromStoreId)
    const toRec = recipientsMap.get(params.toStoreId)

    const fromLabel =
      formatStoreDisplayName({ id: params.fromStoreId, name: params.fromStoreName }) || params.fromStoreName
    const toLabel =
      formatStoreDisplayName({ id: params.toStoreId, name: params.toStoreName }) || params.toStoreName

    const totalUsd =
      Math.round(params.lines.reduce((acc, ln) => acc + ln.quantity * ln.unitCostUsd, 0) * 100) / 100
    const itemsSummary =
      params.lines.length === 1
        ? `${params.lines[0].quantity} × ${params.lines[0].itemName}`
        : `${params.lines.length} productos (${params.lines[0].itemName} y ${params.lines.length - 1} más)`

    // Determine target bell recipients & email recipients
    const bellUserIds = new Set<number>()
    const toEmailSet = new Set<string>()
    const ccEmailSet = new Set<string>()

    if (params.event === 'created_pending') {
      // Counterparty store must confirm!
      const counterpartyRec =
        params.actorStoreId && params.actorStoreId === params.toStoreId ? fromRec : toRec
      const originSideRec =
        params.actorStoreId && params.actorStoreId === params.toStoreId ? toRec : fromRec

      for (const uid of counterpartyRec?.bellUserIds || []) {
        if (uid !== params.actorUserId) bellUserIds.add(uid)
      }
      for (const em of counterpartyRec?.toEmails || []) toEmailSet.add(em)
      if (counterpartyRec?.supervisorEmail) ccEmailSet.add(counterpartyRec.supervisorEmail)
      if (originSideRec?.supervisorEmail) ccEmailSet.add(originSideRec.supervisorEmail)
    } else if (params.event === 'created_confirmed' || params.event === 'confirmed') {
      for (const uid of [...(fromRec?.bellUserIds || []), ...(toRec?.bellUserIds || [])]) {
        if (uid !== params.actorUserId) bellUserIds.add(uid)
      }
      if (params.event === 'created_confirmed') {
        for (const em of [...(fromRec?.toEmails || []), ...(toRec?.toEmails || [])]) toEmailSet.add(em)
        if (fromRec?.supervisorEmail) ccEmailSet.add(fromRec.supervisorEmail)
        if (toRec?.supervisorEmail) ccEmailSet.add(toRec.supervisorEmail)
      }
    } else if (params.event === 'rejected') {
      for (const uid of [...(fromRec?.bellUserIds || []), ...(toRec?.bellUserIds || [])]) {
        if (uid !== params.actorUserId) bellUserIds.add(uid)
      }
      for (const em of [...(fromRec?.toEmails || []), ...(toRec?.toEmails || [])]) toEmailSet.add(em)
      if (fromRec?.supervisorEmail) ccEmailSet.add(fromRec.supervisorEmail)
      if (toRec?.supervisorEmail) ccEmailSet.add(toRec.supervisorEmail)
    }

    // Dedupe CC against To
    for (const em of toEmailSet) ccEmailSet.delete(em)

    // 1. Insert in-app bell notifications (`public.notifications`)
    if (bellUserIds.size > 0) {
      const bellType =
        params.event === 'created_pending'
          ? 'warning'
          : params.event === 'rejected'
            ? 'alert'
            : 'info'
      const bellTitle =
        params.event === 'created_pending'
          ? `⏳ Traslado pendiente ${params.folioCode} (${fromLabel} → ${toLabel})`
          : params.event === 'rejected'
            ? `✕ Traslado rechazado ${params.folioCode} (${fromLabel} → ${toLabel})`
            : `✓ Traslado confirmado ${params.folioCode} (${fromLabel} → ${toLabel})`
      const bellMessage =
        params.event === 'created_pending'
          ? `${params.actorName} registró ${itemsSummary} (${formatUsd(totalUsd)} USD). Requiere confirmación de la sucursal contraparte.`
          : params.event === 'rejected'
            ? `${params.actorName} rechazó ${itemsSummary}.${params.rejectionReason ? ` Motivo: ${params.rejectionReason}` : ''}`
            : `${itemsSummary} (${formatUsd(totalUsd)} USD) confirmado por ${params.actorName}. Ya ajusta inventario y Food Cost.`
      const bellLink =
        params.event === 'created_pending'
          ? '/inventory/transfers?tab=pending'
          : '/inventory/transfers'

      const bellRows = Array.from(bellUserIds).map((uid) => ({
        user_id: String(uid),
        type: bellType,
        title: bellTitle.slice(0, 240),
        message: bellMessage.slice(0, 500),
        link: bellLink,
        is_read: false,
        read: false,
        reference_id: params.transferGroupId,
        reference_type: 'inventory_store_transfer',
      }))

      const { error: bellErr } = await supabase.from('notifications').insert(bellRows)
      if (!bellErr) {
        result.bellInserted = bellRows.length
      }
    }

    // 2. Send corporate email (for pending confirmation, admin-created confirmed, or rejected)
    const toList = Array.from(toEmailSet)
    const ccList = Array.from(ccEmailSet)
    result.to = toList
    result.cc = ccList

    if (toList.length > 0 && (params.event === 'created_pending' || params.event === 'created_confirmed' || params.event === 'rejected')) {
      const baseUrl = resolveAppBaseUrl()
      const actionUrl =
        params.event === 'created_pending'
          ? `${baseUrl}/inventory/transfers?tab=pending`
          : `${baseUrl}/inventory/transfers`

      const subject =
        params.event === 'created_pending'
          ? `[Tacos Gavilan] Confirma Traslado ${params.folioCode}: ${fromLabel} → ${toLabel} (${formatUsd(totalUsd)})`
          : params.event === 'rejected'
            ? `[Tacos Gavilan] Traslado Rechazado ${params.folioCode}: ${fromLabel} → ${toLabel}`
            : `[Tacos Gavilan] Traslado Confirmado ${params.folioCode}: ${fromLabel} → ${toLabel} (${formatUsd(totalUsd)})`

      const html = buildTransferEmailHtml({
        event: params.event,
        folioCode: params.folioCode,
        transferDate: params.transferDate,
        fromLabel,
        toLabel,
        reasonLabel: formatReasonLabelEs(params.reason),
        carrierName: params.carrierName,
        notes: params.notes,
        rejectionReason: params.rejectionReason,
        actorName: params.actorName,
        lines: params.lines,
        totalUsd,
        actionUrl,
      })

      const mailRes = await sendSystemEmail({
        to: toList,
        cc: ccList.length > 0 ? ccList : undefined,
        subject,
        html,
      })
      result.emailSent = Boolean(mailRes?.messageId)
    }
  } catch (err: any) {
    result.error = String(err?.message || err || 'Notification error')
  }

  return result
}
