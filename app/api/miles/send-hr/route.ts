/**
 * @module api/miles/send-hr/route
 * @description API endpoint to dispatch supervisor mileage payroll summaries directly to HR via email.
 * @businessRules
 * - Acceso exclusivo `admin` / `administrador` (`allowCron: false`).
 * - Identidad del remitente derivada estrictamente desde `auth.user` + `users.google_email_connected`
 *   (mapeando `roque@tacosgavilan.com` -> `carlos@tacosgavilan.com`; nunca confía en campos spoofables del body).
 * - Incluye viajes elegibles de negocio en estado `pending` O `approved` (`purpose = 'Business'`,
 *   `status IN ('pending', 'approved')`; jamás paga `Personal`, `Commute`, `rejected`, `submitted_hr` ni `paid`).
 * - Guardia de concurrencia + idempotencia (bloquea envíos duplicados concurrentes o repetidos en 2 min con HTTP 409).
 * - Falla explícitamente si falla generación de PDF (`500`), envío SMTP/Gmail (`502`), registro en
 *   `mileage_hr_submissions` (`500`) o actualización chunked de `supervisor_mileage_trips` (`500`).
 * - Escapa estrictamente todo HTML (`escapeHtml`), cuadra totales al centavo contra `total_reimbursement`
 *   de PostgreSQL y ordena los recorridos por `(trip_date, minutos laborales LA)`.
 * @dataFlow Client POST -> `verifyStaffAuth` -> `generateSupervisorMileagePdf` -> `sendSystemEmail` -> DB update -> JSON.
 * @notes
 * - [2026-12-03] Fase 2: `maxDuration = 60`, `approved` incluido, guardia concurrencia/idempotencia,
 *   validación estricta de fechas/emails/`maxDays`, `escapeHtml`, cero `SELECT *` y verificación total de errores DB.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { generateSupervisorMileagePdf, formatUsaDate } from '@/lib/miles-pdf'
import { sendSystemEmail } from '@/lib/system-mailer'
import { stripStoreNumberTokensInText } from '@/lib/store-display'
import {
  MILES_ADMIN_ROLES,
  computeDateDiffDays,
  escapeHtml,
  fetchCurrentMileageRate,
  isValidEmail,
  isValidIsoDate,
  normalizeBusinessMinutes,
  normalizeMilesMailbox,
  resolveAuthorizedSupervisorIdentity,
} from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const MAX_RANGE_DAYS = 366
const MAX_TRIP_IDS = 2000

const HR_TRIP_COLUMNS = [
  'id',
  'supervisor_id',
  'supervisor_name',
  'supervisor_email',
  'trip_date',
  'start_time',
  'origin_name',
  'destination_name',
  'is_round_trip',
  'purpose',
  'purpose_notes',
  'distance_miles',
  'rate_per_mile',
  'mileage_value',
  'parking_amount',
  'tolls_amount',
  'total_reimbursement',
  'status',
  'created_at',
].join(', ')

const HR_SUBMISSION_COLUMNS = [
  'id',
  'period_start',
  'period_end',
  'submitted_by_id',
  'sender_email',
  'sender_name',
  'recipient_email',
  'total_supervisors',
  'total_miles',
  'total_reimbursement',
  'email_status',
  'created_at',
].join(', ')

const inFlightHrDispatches = new Set<string>()

export async function POST(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ADMIN_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

  let lockKey = ''
  try {
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload JSON inválido.' }, { status: 400 })
    }

    const {
      recipient_email,
      period_start,
      period_end,
      trip_ids = [],
      is_test = false,
    } = body

    const cleanStart = String(period_start || '').trim()
    const cleanEnd = String(period_end || '').trim()
    const resolvedRecipientEmail = normalizeMilesMailbox(recipient_email)

    if (!resolvedRecipientEmail || !cleanStart || !cleanEnd) {
      return NextResponse.json(
        { error: 'Campos requeridos faltantes: recipient_email, period_start, period_end' },
        { status: 400 }
      )
    }

    if (!isValidEmail(resolvedRecipientEmail)) {
      return NextResponse.json({ error: 'Correo de destinatario inválido.' }, { status: 400 })
    }

    if (!isValidIsoDate(cleanStart) || !isValidIsoDate(cleanEnd)) {
      return NextResponse.json(
        { error: 'period_start y period_end deben tener formato YYYY-MM-DD válido.' },
        { status: 400 }
      )
    }

    const spanDays = computeDateDiffDays(cleanStart, cleanEnd)
    if (spanDays === null || spanDays < 1 || spanDays > MAX_RANGE_DAYS) {
      return NextResponse.json(
        { error: `Rango de fechas inválido (1 a ${MAX_RANGE_DAYS} días máximo).` },
        { status: 400 }
      )
    }

    if (Array.isArray(trip_ids) && trip_ids.length > MAX_TRIP_IDS) {
      return NextResponse.json(
        { error: `Demasiados trip_ids en una sola solicitud (máximo ${MAX_TRIP_IDS}).` },
        { status: 400 }
      )
    }

    const isTestRun = Boolean(is_test)
    const supabase = supabaseAdmin

    // Guardia de concurrencia en memoria + protección anti-doble envío reciente en DB
    lockKey = `${isTestRun ? 'test' : 'prod'}|${cleanStart}|${cleanEnd}|${resolvedRecipientEmail}`
    if (inFlightHrDispatches.has(lockKey)) {
      return NextResponse.json(
        { error: 'Ya existe un despacho a RRHH en progreso para este período y destinatario.' },
        { status: 409 }
      )
    }
    inFlightHrDispatches.add(lockKey)

    if (!isTestRun) {
      const twoMinsAgo = new Date(Date.now() - 2 * 60_000).toISOString()
      const { data: recentSubs, error: recentErr } = await supabase
        .from('mileage_hr_submissions')
        .select('id, created_at')
        .eq('period_start', cleanStart)
        .eq('period_end', cleanEnd)
        .eq('recipient_email', resolvedRecipientEmail)
        .eq('email_status', 'sent')
        .gte('created_at', twoMinsAgo)
        .limit(1)

      if (recentErr) {
        return NextResponse.json({ error: recentErr.message }, { status: 500 })
      }
      if (recentSubs && recentSubs.length > 0) {
        return NextResponse.json(
          {
            error:
              'Este período ya fue enviado a RRHH hace menos de 2 minutos. Verifique el historial para evitar pagos duplicados.',
          },
          { status: 409 }
        )
      }
    }

    // Derivar remitente autoritativo desde sesión autenticada + `users.google_email_connected`
    const senderIdent = await resolveAuthorizedSupervisorIdentity(supabase, auth.user)
    const resolvedSenderId = senderIdent.uid || '00000000-0000-0000-0000-000000000000'
    const resolvedSenderName = senderIdent.fullName || 'Sistema de Monitoreo'
    const resolvedSenderEmail = senderIdent.email || 'carlos@tacosgavilan.com'

    // 1. Guardar/incrementar destinatario recurrente (solo en envíos reales)
    if (!isTestRun && resolvedRecipientEmail !== 'carlos@tacosgavilan.com' && resolvedRecipientEmail !== 'pedrozaroque@gmail.com') {
      try {
        const { data: existingRec } = await supabase
          .from('mileage_recurrent_emails')
          .select('id, use_count')
          .eq('email', resolvedRecipientEmail)
          .maybeSingle()

        if (existingRec) {
          await supabase
            .from('mileage_recurrent_emails')
            .update({
              use_count: (existingRec.use_count || 1) + 1,
              last_used_at: new Date().toISOString(),
            })
            .eq('id', existingRec.id)
        } else {
          await supabase.from('mileage_recurrent_emails').insert({
            email: resolvedRecipientEmail,
            label: 'Recursos Humanos / Nómina',
            use_count: 1,
            created_by: resolvedSenderId,
          })
        }
      } catch (e: any) {
        console.warn('Recurrent email update non-fatal error:', e.message)
      }
    }

    // 2. Consultar tarifa vigente y viajes elegibles (`Business` + `pending` o `approved`)
    const defaultRatePerMile = await fetchCurrentMileageRate(supabase)

    const trips: any[] = []
    if (Array.isArray(trip_ids) && trip_ids.length > 0) {
      const cleanIds = Array.from(new Set(trip_ids.map((x: any) => String(x || '').trim()).filter(Boolean)))
      for (let i = 0; i < cleanIds.length; i += 150) {
        const chunk = cleanIds.slice(i, i + 150)
        const { data: batch, error: batchErr } = await supabase
          .from('supervisor_mileage_trips')
          .select(HR_TRIP_COLUMNS)
          .eq('purpose', 'Business')
          .in('status', ['pending', 'approved'])
          .gte('trip_date', cleanStart)
          .lte('trip_date', cleanEnd)
          .in('id', chunk)
        if (batchErr) {
          console.error('Error fetching trips for HR submission:', batchErr.message)
          return NextResponse.json({ error: batchErr.message }, { status: 500 })
        }
        if (batch && batch.length > 0) trips.push(...batch)
      }
    } else {
      for (let page = 0; page < 10; page++) {
        const from = page * 500
        const to = from + 499
        const { data: batch, error: batchErr } = await supabase
          .from('supervisor_mileage_trips')
          .select(HR_TRIP_COLUMNS)
          .eq('purpose', 'Business')
          .in('status', ['pending', 'approved'])
          .gte('trip_date', cleanStart)
          .lte('trip_date', cleanEnd)
          .order('trip_date', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to)
        if (batchErr) {
          console.error('Error fetching trips for HR submission:', batchErr.message)
          return NextResponse.json({ error: batchErr.message }, { status: 500 })
        }
        if (batch && batch.length > 0) trips.push(...batch)
        if (!batch || batch.length < 500) break
      }
    }

    const targetTrips = trips.filter(
      (t: any) => t.purpose === 'Business' && (t.status === 'pending' || t.status === 'approved')
    )

    if (targetTrips.length === 0) {
      return NextResponse.json(
        { error: 'No se encontraron viajes elegibles (Business pendientes/aprobados) en el período seleccionado.' },
        { status: 400 }
      )
    }

    // 3. Agrupar por supervisor cuadrando al centavo con PostgreSQL `total_reimbursement`
    const summaryBySupervisor: Record<
      string,
      {
        name: string
        email: string
        trip_count: number
        total_miles: number
        total_parking: number
        total_tolls: number
        total_reimbursement: number
      }
    > = {}

    let globalMiles = 0
    let globalReimbursement = 0

    const resolveTripAmounts = (t: any) => {
      const miles = Number(t.distance_miles) || 0
      const parking = Number(t.parking_amount) || 0
      const tolls = Number(t.tolls_amount) || 0
      const rate = Number(t.rate_per_mile) || defaultRatePerMile
      const hasStoredMileage =
        t.mileage_value !== undefined && t.mileage_value !== null && Number.isFinite(Number(t.mileage_value))
      const mileageVal = hasStoredMileage
        ? Number(t.mileage_value)
        : parseFloat((miles * rate).toFixed(2))
      const hasStoredTotal =
        t.total_reimbursement !== undefined &&
        t.total_reimbursement !== null &&
        Number.isFinite(Number(t.total_reimbursement))
      const total = hasStoredTotal
        ? Number(t.total_reimbursement)
        : parseFloat((mileageVal + parking + tolls).toFixed(2))
      return { miles, parking, tolls, rate, mileageVal, total }
    }

    targetTrips.forEach((t) => {
      const supKey = t.supervisor_id || normalizeMilesMailbox(t.supervisor_email) || t.supervisor_name
      if (!summaryBySupervisor[supKey]) {
        summaryBySupervisor[supKey] = {
          name: t.supervisor_name || 'Supervisor',
          email: normalizeMilesMailbox(t.supervisor_email) || '',
          trip_count: 0,
          total_miles: 0,
          total_parking: 0,
          total_tolls: 0,
          total_reimbursement: 0,
        }
      }

      const { miles, parking, tolls, total } = resolveTripAmounts(t)

      summaryBySupervisor[supKey].trip_count += 1
      summaryBySupervisor[supKey].total_miles += miles
      summaryBySupervisor[supKey].total_parking += parking
      summaryBySupervisor[supKey].total_tolls += tolls
      summaryBySupervisor[supKey].total_reimbursement += total

      globalMiles += miles
      globalReimbursement += total
    })

    const supervisorCount = Object.keys(summaryBySupervisor).length
    const globalParking = Object.values(summaryBySupervisor).reduce((s, v) => s + v.total_parking, 0)
    const globalTolls = Object.values(summaryBySupervisor).reduce((s, v) => s + v.total_tolls, 0)

    const orderedSupervisorEntries = Object.entries(summaryBySupervisor).sort(([, a], [, b]) =>
      a.name.localeCompare(b.name, 'es', { sensitivity: 'base' })
    )

    // 4. Generar PDFs individuales ANTES de enviar correo — si alguno falla, abortar con HTTP 500
    const supervisorPdfResults: {
      supervisorName: string
      filename: string
      buffer: Buffer
      stats: { totalTrips: number; totalMiles: number; totalParking: number; totalTolls: number; totalReimbursement: number }
    }[] = []

    for (const [supKey, s] of orderedSupervisorEntries) {
      const supTrips = targetTrips.filter(
        (t) => (t.supervisor_id || normalizeMilesMailbox(t.supervisor_email) || t.supervisor_name) === supKey
      )
      if (supTrips.length > 0) {
        const pdfRes = generateSupervisorMileagePdf({
          supervisorId: supTrips[0]?.supervisor_id,
          supervisorName: s.name,
          supervisorEmail: s.email,
          periodStart: cleanStart,
          periodEnd: cleanEnd,
          trips: supTrips,
          ratePerMile: defaultRatePerMile,
          submittedByName: resolvedSenderName,
        })
        supervisorPdfResults.push({
          supervisorName: s.name,
          filename: pdfRes.filename,
          buffer: pdfRes.buffer,
          stats: pdfRes.stats,
        })
      }
    }

    const rowsHtml = orderedSupervisorEntries
      .map(
        ([, s]) => `
      <tr style="border-bottom: 1px solid #e2e8f0;">
        <td style="padding: 12px; font-weight: bold; color: #1e293b;">${escapeHtml(s.name)}</td>
        <td style="padding: 12px; text-align: center; color: #64748b;">${s.trip_count}</td>
        <td style="padding: 12px; text-align: right; font-weight: 600; color: #2563eb;">${s.total_miles.toFixed(2)} mi</td>
        <td style="padding: 12px; text-align: right; color: #475569;">$${s.total_parking.toFixed(2)}</td>
        <td style="padding: 12px; text-align: right; color: #475569;">$${s.total_tolls.toFixed(2)}</td>
        <td style="padding: 12px; text-align: right; font-weight: bold; color: #059669; font-size: 15px;">$${s.total_reimbursement.toFixed(2)} USD</td>
      </tr>
    `
      )
      .join('')

    const detailedRowsHtml = orderedSupervisorEntries
      .map(([supKey, s]) => {
        const supTrips = targetTrips
          .filter((t) => (t.supervisor_id || normalizeMilesMailbox(t.supervisor_email) || t.supervisor_name) === supKey)
          .sort((a, b) => {
            const dCmp = String(a.trip_date || '').localeCompare(String(b.trip_date || ''))
            if (dCmp !== 0) return dCmp
            const minA = normalizeBusinessMinutes(a.start_time, a.created_at) ?? 1800
            const minB = normalizeBusinessMinutes(b.start_time, b.created_at) ?? 1800
            if (minA !== minB) return minA - minB
            const cCmp = String(a.created_at || '').localeCompare(String(b.created_at || ''))
            if (cCmp !== 0) return cCmp
            return String(a.id || '').localeCompare(String(b.id || ''))
          })

        const tripRows = supTrips
          .map((t) => {
            const { miles, parking, tolls, rate, total } = resolveTripAmounts(t)
            const cleanOrigin = stripStoreNumberTokensInText(t.origin_name || '')
              .replace(/^Tacos\s+(?:El\s+)?Gavil[aá]n\s*[-–—:]?\s*/i, '')
              .trim()
            const cleanDest = stripStoreNumberTokensInText(t.destination_name || '')
              .replace(/^Tacos\s+(?:El\s+)?Gavil[aá]n\s*[-–—:]?\s*/i, '')
              .trim()
            const route = `${escapeHtml(cleanOrigin)} &rarr; ${escapeHtml(cleanDest)}`
            const roundTrip = t.is_round_trip ? ' 🔄' : ''

            return `
          <tr style="border-bottom: 1px solid #f1f5f9;">
            <td style="padding: 8px 10px; color: #475569; font-size: 13px;">${escapeHtml(formatUsaDate(t.trip_date || ''))}</td>
            <td style="padding: 8px 10px; color: #334155; font-size: 13px;">${route}${roundTrip}</td>
            <td style="padding: 8px 10px; text-align: right; color: #2563eb; font-weight: 600; font-size: 13px;">${miles.toFixed(2)}</td>
            <td style="padding: 8px 10px; text-align: right; color: #64748b; font-size: 13px;">$${rate.toFixed(3)}</td>
            <td style="padding: 8px 10px; text-align: right; color: #64748b; font-size: 13px;">$${(parking + tolls).toFixed(2)}</td>
            <td style="padding: 8px 10px; text-align: right; color: #059669; font-weight: 700; font-size: 13px;">$${total.toFixed(2)}</td>
          </tr>
        `
          })
          .join('')

        return `
        <tr>
          <td colspan="6" style="padding: 14px 10px 6px 10px; background: #f8fafc; border-top: 2px solid #cbd5e1;">
            <strong style="font-size: 14px; color: #0f172a;">👤 ${escapeHtml(s.name)}</strong>
            <span style="font-size: 12px; color: #94a3b8; margin-left: 8px;">${escapeHtml(s.email)}</span>
          </td>
        </tr>
        ${tripRows}
        <tr style="border-bottom: 2px solid #cbd5e1;">
          <td colspan="2" style="padding: 10px; text-align: right; font-weight: bold; font-size: 13px; color: #334155;">
            Subtotal ${escapeHtml(s.name)}: ${s.trip_count} viaje(s)
          </td>
          <td style="padding: 10px; text-align: right; font-weight: bold; color: #2563eb; font-size: 13px;">${s.total_miles.toFixed(2)} mi</td>
          <td style="padding: 10px; text-align: right; color: #64748b; font-size: 13px;">—</td>
          <td style="padding: 10px; text-align: right; color: #64748b; font-size: 13px;">$${(s.total_parking + s.total_tolls).toFixed(2)}</td>
          <td style="padding: 10px; text-align: right; font-weight: bold; color: #059669; font-size: 14px;">$${s.total_reimbursement.toFixed(2)}</td>
        </tr>
      `
      })
      .join('')

    const attachments = supervisorPdfResults.map((p) => ({
      filename: p.filename,
      content: p.buffer,
      contentType: 'application/pdf',
    }))

    const isProtectedSender =
      /carlos|roque/i.test(resolvedSenderName) || resolvedSenderEmail === 'carlos@tacosgavilan.com'

    const safeSentByLabel = isProtectedSender
      ? 'Sistema de Monitoreo'
      : `${escapeHtml(resolvedSenderName)} (${escapeHtml(resolvedSenderEmail)})`

    const emailHtml = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 750px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 12px rgba(0,0,0,0.05);">
        <div style="background: #1e293b; color: #ffffff; padding: 24px; text-align: center;">
          <h1 style="margin: 0; font-size: 24px; letter-spacing: -0.5px;">🚗 MilesIQ — Reporte de Millas y Nómina</h1>
          <p style="margin: 6px 0 0 0; opacity: 0.85; font-size: 14px;">Tacos Gavilan • Control Operativo de Supervisores</p>
        </div>

        <div style="padding: 24px;">
          <p style="font-size: 15px; color: #334155; line-height: 1.5; margin-top: 0;">
            Estimado equipo de <strong>Recursos Humanos / Nómina</strong>,
          </p>
          <p style="font-size: 14px; color: #475569; line-height: 1.5;">
            A continuación se presenta el desglose consolidado de millas recorridas y montos a reembolsar a los supervisores correspondiente al período del <strong>${escapeHtml(formatUsaDate(cleanStart))}</strong> al <strong>${escapeHtml(formatUsaDate(cleanEnd))}</strong>.
          </p>

          <div style="display: flex; gap: 12px; margin: 20px 0; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px;">
            <div style="flex: 1; text-align: center;">
              <span style="font-size: 12px; text-transform: uppercase; color: #64748b; font-weight: 600;">Supervisores</span>
              <div style="font-size: 20px; font-weight: bold; color: #1e293b; margin-top: 4px;">${supervisorCount}</div>
            </div>
            <div style="flex: 1; text-align: center; border-left: 1px solid #cbd5e1; border-right: 1px solid #cbd5e1;">
              <span style="font-size: 12px; text-transform: uppercase; color: #64748b; font-weight: 600;">Millas Totales</span>
              <div style="font-size: 20px; font-weight: bold; color: #2563eb; margin-top: 4px;">${globalMiles.toFixed(2)} mi</div>
            </div>
            <div style="flex: 1; text-align: center;">
              <span style="font-size: 12px; text-transform: uppercase; color: #64748b; font-weight: 600;">Total Reembolso</span>
              <div style="font-size: 20px; font-weight: bold; color: #059669; margin-top: 4px;">$${globalReimbursement.toFixed(2)} USD</div>
            </div>
          </div>

          ${
            supervisorPdfResults.length > 0
              ? `
          <div style="background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 8px; padding: 16px; margin: 24px 0;">
            <div style="display: flex; align-items: center; gap: 8px;">
              <span style="font-size: 16px;">📎</span>
              <strong style="color: #1e40af; font-size: 14px;">Reportes Individuales en PDF Adjuntos (${supervisorPdfResults.length} Documentos)</strong>
            </div>
            <p style="margin: 6px 0 10px 0; color: #3b82f6; font-size: 13px; line-height: 1.4;">
              Se adjunta un reporte formal en PDF por cada supervisor con el desglose auditado de sus recorridos y firmas para certificación y nómina:
            </p>
            <table style="width: 100%; border-collapse: collapse; font-size: 12px; background: #ffffff; border-radius: 6px; overflow: hidden; border: 1px solid #dbeafe;">
              <thead>
                <tr style="background: #e0e7ff; color: #3730a3; text-align: left;">
                  <th style="padding: 8px 10px;">Documento Adjunto</th>
                  <th style="padding: 8px 10px; text-align: center;">Viajes</th>
                  <th style="padding: 8px 10px; text-align: right;">Millas</th>
                  <th style="padding: 8px 10px; text-align: right;">Total Reembolso</th>
                </tr>
              </thead>
              <tbody>
                ${supervisorPdfResults
                  .map(
                    (p) => `
                  <tr style="border-bottom: 1px solid #eff6ff;">
                    <td style="padding: 8px 10px; font-weight: 600; color: #1e3a8a;">📄 ${escapeHtml(p.filename)}</td>
                    <td style="padding: 8px 10px; text-align: center; color: #475569;">${p.stats.totalTrips}</td>
                    <td style="padding: 8px 10px; text-align: right; color: #2563eb; font-weight: 600;">${p.stats.totalMiles.toFixed(2)} mi</td>
                    <td style="padding: 8px 10px; text-align: right; font-weight: bold; color: #059669;">$${p.stats.totalReimbursement.toFixed(2)} USD</td>
                  </tr>
                `
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
          `
              : ''
          }

          <h3 style="font-size: 14px; color: #1e293b; margin: 24px 0 8px 0; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 2px solid #e2e8f0; padding-bottom: 8px;">📊 Resumen Ejecutivo por Supervisor</h3>
          <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
            <thead>
              <tr style="background: #f1f5f9; text-align: left; color: #475569; font-size: 12px; text-transform: uppercase;">
                <th style="padding: 10px;">Supervisor</th>
                <th style="padding: 10px; text-align: center;">Viajes</th>
                <th style="padding: 10px; text-align: right;">Millas</th>
                <th style="padding: 10px; text-align: right;">Parking</th>
                <th style="padding: 10px; text-align: right;">Tolls</th>
                <th style="padding: 10px; text-align: right;">Total Reembolso</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml}
              <tr style="background: #0f172a; color: #ffffff;">
                <td style="padding: 12px; font-weight: bold; font-size: 13px;">GRAN TOTAL</td>
                <td style="padding: 12px; text-align: center; font-weight: bold;">${targetTrips.length}</td>
                <td style="padding: 12px; text-align: right; font-weight: bold;">${globalMiles.toFixed(2)} mi</td>
                <td style="padding: 12px; text-align: right;">$${globalParking.toFixed(2)}</td>
                <td style="padding: 12px; text-align: right;">$${globalTolls.toFixed(2)}</td>
                <td style="padding: 12px; text-align: right; font-weight: bold; font-size: 16px;">$${globalReimbursement.toFixed(2)} USD</td>
              </tr>
            </tbody>
          </table>

          <h3 style="font-size: 14px; color: #1e293b; margin: 28px 0 8px 0; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 2px solid #e2e8f0; padding-bottom: 8px;">📋 Desglose Detallado de Viajes por Fecha</h3>
          <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
            <thead>
              <tr style="background: #f1f5f9; color: #475569; font-size: 11px; text-transform: uppercase;">
                <th style="padding: 8px 10px; text-align: left;">Fecha</th>
                <th style="padding: 8px 10px; text-align: left;">Ruta</th>
                <th style="padding: 8px 10px; text-align: right;">Millas</th>
                <th style="padding: 8px 10px; text-align: right;">Tarifa</th>
                <th style="padding: 8px 10px; text-align: right;">Extras</th>
                <th style="padding: 8px 10px; text-align: right;">Total</th>
              </tr>
            </thead>
            <tbody>
              ${detailedRowsHtml}
              <tr style="background: #059669; color: #ffffff;">
                <td colspan="2" style="padding: 12px; font-weight: bold; font-size: 14px;">GRAN TOTAL ACUMULADO</td>
                <td style="padding: 12px; text-align: right; font-weight: bold;">${globalMiles.toFixed(2)} mi</td>
                <td style="padding: 12px; text-align: right;">—</td>
                <td style="padding: 12px; text-align: right;">$${(globalParking + globalTolls).toFixed(2)}</td>
                <td style="padding: 12px; text-align: right; font-weight: bold; font-size: 16px;">$${globalReimbursement.toFixed(2)} USD</td>
              </tr>
            </tbody>
          </table>

          <div style="margin-top: 24px; padding-top: 16px; border-top: 1px solid #e2e8f0; font-size: 12px; color: #64748b;">
            <p style="margin: 0;"><strong>Enviado por:</strong> ${safeSentByLabel}</p>
            <p style="margin: 4px 0 0 0;"><strong>Fecha de Envío:</strong> ${new Date().toLocaleString('es-MX', { timeZone: 'America/Los_Angeles' })} PT</p>
          </div>
        </div>

        <div style="background: #f8fafc; padding: 16px; text-align: center; font-size: 12px; color: #94a3b8; border-top: 1px solid #e2e8f0;">
          Sistema de Monitoreo • Tacos Gavilan • Módulo MilesIQ
        </div>
      </div>
    `

    // 5. Despachar correo vía Sistema de Monitoreo con PDFs adjuntos
    let emailSent = false
    let emailErrorMsg = ''

    try {
      const testPrefix = isTestRun ? '[PRUEBA] ' : ''
      await sendSystemEmail({
        fromName: 'Sistema de Monitoreo',
        replyTo: isProtectedSender ? undefined : resolvedSenderEmail,
        to: resolvedRecipientEmail,
        bcc: !isTestRun && resolvedRecipientEmail !== 'carlos@tacosgavilan.com' ? 'carlos@tacosgavilan.com' : undefined,
        subject: `${testPrefix}🚗 MilesIQ Reporte de Millas Supervisores (${formatUsaDate(cleanStart)} - ${formatUsaDate(cleanEnd)}) - $${globalReimbursement.toFixed(2)} USD`,
        html: emailHtml,
        attachments,
      })

      emailSent = true
    } catch (sendErr: any) {
      console.error('Error dispatching mail:', sendErr)
      emailErrorMsg = sendErr?.message || 'Error desconocido al enviar correo'
    }

    // 6. Registrar lote en mileage_hr_submissions (con verificación obligatoria de error y proyección escalar)
    const { data: hrSubRaw, error: hrSubErr } = await supabase
      .from('mileage_hr_submissions')
      .insert({
        period_start: cleanStart,
        period_end: cleanEnd,
        submitted_by_id: resolvedSenderId,
        sender_email: isProtectedSender ? 'noreply@tacosgavilan.com' : resolvedSenderEmail,
        sender_name: isProtectedSender ? 'Sistema de Monitoreo' : resolvedSenderName,
        recipient_email: resolvedRecipientEmail,
        total_supervisors: supervisorCount,
        total_miles: parseFloat(globalMiles.toFixed(2)),
        total_reimbursement: parseFloat(globalReimbursement.toFixed(2)),
        email_status: emailSent ? (isTestRun ? 'test_sent' : 'sent') : `failed: ${emailErrorMsg.slice(0, 200)}`,
      })
      .select(HR_SUBMISSION_COLUMNS)
      .single()

    const hrSub = hrSubRaw as { id: string; [key: string]: any } | null

    if (!emailSent) {
      return NextResponse.json(
        {
          success: false,
          emailSent: false,
          isTest: isTestRun,
          error: `No se pudo enviar el correo a RRHH: ${emailErrorMsg}`,
          submission: hrSub || null,
        },
        { status: 502 }
      )
    }

    if (hrSubErr || !hrSub) {
      console.error('CRITICAL: HR email sent but mileage_hr_submissions insert failed:', hrSubErr?.message)
      return NextResponse.json(
        {
          success: false,
          emailSent: true,
          error: `Correo enviado, pero falló el registro en mileage_hr_submissions: ${hrSubErr?.message || 'sin fila devuelta'}. Verifique antes de reenviar.`,
        },
        { status: 500 }
      )
    }

    // 7. Actualizar estatus de viajes a 'submitted_hr' en lotes <= 150 verificando error en cada lote
    const tripIdsToUpdate = targetTrips.map((t) => t.id)
    if (!isTestRun && tripIdsToUpdate.length > 0) {
      const submittedAtIso = new Date().toISOString()
      for (let i = 0; i < tripIdsToUpdate.length; i += 150) {
        const chunk = tripIdsToUpdate.slice(i, i + 150)
        const { error: updErr } = await supabase
          .from('supervisor_mileage_trips')
          .update({
            status: 'submitted_hr',
            hr_submitted_at: submittedAtIso,
            hr_submission_id: hrSub.id,
            updated_at: submittedAtIso,
          })
          .in('id', chunk)
          .in('status', ['pending', 'approved'])
          .eq('purpose', 'Business')

        if (updErr) {
          console.error('CRITICAL: HR email sent but chunk status update failed:', updErr.message)
          return NextResponse.json(
            {
              success: false,
              emailSent: true,
              submission: hrSub,
              error: `Correo enviado a RRHH (ID ${hrSub.id}), pero falló marcar un lote de viajes como submitted_hr: ${updErr.message}. NO reenvíe sin revisar.`,
            },
            { status: 500 }
          )
        }
      }
    }

    return NextResponse.json({
      success: true,
      emailSent: true,
      isTest: isTestRun,
      attachmentsCount: attachments.length,
      attachedFiles: supervisorPdfResults.map((p) => p.filename),
      submission: hrSub,
      totals: {
        supervisors: supervisorCount,
        miles: parseFloat(globalMiles.toFixed(2)),
        reimbursement: parseFloat(globalReimbursement.toFixed(2)),
      },
    })
  } catch (err: any) {
    console.error('Error in POST /api/miles/send-hr:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  } finally {
    if (lockKey) {
      inFlightHrDispatches.delete(lockKey)
    }
  }
}
