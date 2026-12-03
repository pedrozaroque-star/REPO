/**
 * @module api/miles/[id]/route
 * @description API route to edit, update status (approve, reject, mark paid), or delete a specific trip in MilesIQ.
 * @businessRules
 * - Acceso autorizado: `admin`, `administrador`, `supervisor`, `regional_manager`.
 * - Supervisores / Regional Managers SOLO pueden editar o eliminar sus propios viajes en estado `pending` o `draft`
 *   (estrictamente bloqueado en `approved`, `rejected`, `submitted_hr` y `paid`).
 * - Admins pueden aprobar (`approved` -> registra `approved_by`/`approved_at`), rechazar (`rejected` -> `rejection_reason`),
 *   o marcar como pagados (`paid`), bloqueando edición de campos financieros en `submitted_hr`/`paid`.
 * - Columnas generadas PostgreSQL (`mileage_value`, `total_reimbursement`) estrictamente omitidas en `UPDATE`.
 * @dataFlow Client request -> `verifyStaffAuth` -> Supabase (`supervisor_mileage_trips`) -> Response JSON.
 * @notes
 * - [2026-12-03] Fase 2: validación UUID, bloqueo `approved`/`rejected` para no-admins, allowlist de estados,
 *   auditoría `approved_by`/`approved_at`/`rejection_reason`, toggle limpio de `is_round_trip` y cero `SELECT *`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { normalizeStoreName } from '@/lib/store-coordinates'
import {
  MILES_ALLOWED_ROLES,
  MILES_TRIP_PURPOSES,
  MILES_TRIP_SCALAR_COLUMNS,
  MILES_TRIP_STATUSES,
  isMilesAdminRole,
  isOfficialCatalogLocationName,
  isValidIsoDate,
  isValidUuid,
  normalizeMilesMailbox,
  resolveAuthorizedSupervisorIdentity,
  tripBelongsToSupervisor,
} from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ALLOWED_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

  const isAdmin = isMilesAdminRole(auth.user)

  try {
    const { id } = await params
    if (!id || !isValidUuid(id)) {
      return NextResponse.json({ error: 'ID de viaje inválido (se requiere UUID).' }, { status: 400 })
    }

    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload JSON inválido.' }, { status: 400 })
    }

    const supabase = supabaseAdmin

    const {
      status,
      rejection_reason,
      trip_date,
      start_time,
      end_time,
      origin_type,
      origin_store_id,
      origin_name,
      destination_type,
      destination_store_id,
      destination_name,
      is_round_trip,
      purpose,
      purpose_notes,
      odometer_start,
      odometer_end,
      distance_miles,
      rate_per_mile,
      parking_amount,
      tolls_amount,
      supervisor_id,
      supervisor_name,
      supervisor_email,
    } = body

    const { data: existingTrip, error: fetchErr } = await supabase
      .from('supervisor_mileage_trips')
      .select(
        'id, status, supervisor_id, supervisor_name, supervisor_email, origin_type, destination_type, origin_name, destination_name, is_round_trip, distance_miles'
      )
      .eq('id', id)
      .maybeSingle()

    if (fetchErr) {
      console.error(`Error fetching trip ${id}:`, fetchErr.message)
      return NextResponse.json({ error: fetchErr.message }, { status: 500 })
    }

    if (!existingTrip) {
      return NextResponse.json({ error: 'Viaje no encontrado' }, { status: 404 })
    }

    if (status !== undefined) {
      const cleanStatus = String(status).trim()
      if (!(MILES_TRIP_STATUSES as readonly string[]).includes(cleanStatus)) {
        return NextResponse.json({ error: 'Estado de viaje inválido.' }, { status: 400 })
      }
    }

    const actorIdent = await resolveAuthorizedSupervisorIdentity(supabase, auth.user)

    if (!isAdmin) {
      const ownsTrip = tripBelongsToSupervisor(existingTrip, actorIdent)
      if (!ownsTrip) {
        return NextResponse.json(
          { error: 'Acceso denegado: No puedes modificar viajes de otro supervisor.' },
          { status: 403 }
        )
      }
      // No-admin SOLO puede editar viajes en estado `pending` o `draft` (bloqueado en approved/rejected/submitted_hr/paid)
      if (existingTrip.status !== 'pending' && existingTrip.status !== 'draft') {
        return NextResponse.json(
          {
            error:
              'No se pueden editar viajes que ya fueron aprobados, rechazados, enviados a Recursos Humanos o pagados.',
          },
          { status: 403 }
        )
      }
      // No-admin JAMÁS puede cambiar status a approved, rejected, submitted_hr o paid
      if (status !== undefined && status !== 'pending' && status !== 'draft') {
        return NextResponse.json(
          { error: 'Acceso denegado: Solo un administrador puede aprobar, rechazar o marcar viajes como pagados.' },
          { status: 403 }
        )
      }
    } else {
      // Admin: bloquear edición de campos financieros en submitted_hr / paid (solo permitir transición de status + rejection_reason)
      const nonStatusKeys = Object.keys(body).filter(
        (k) => body[k] !== undefined && k !== 'status' && k !== 'id' && k !== 'rejection_reason'
      )
      const isStatusOnlyUpdate = status !== undefined && nonStatusKeys.length === 0
      if (!isStatusOnlyUpdate && (existingTrip.status === 'submitted_hr' || existingTrip.status === 'paid')) {
        return NextResponse.json(
          { error: 'No se pueden editar campos de viajes que ya han sido enviados a Recursos Humanos o pagados.' },
          { status: 403 }
        )
      }
    }

    const updateData: Record<string, any> = { updated_at: new Date().toISOString() }

    if (status !== undefined) {
      const nextStatus = String(status).trim()
      updateData.status = nextStatus
      if (isAdmin) {
        const actorLabel = actorIdent.fullName || actorIdent.email || 'Admin'
        if (nextStatus === 'approved') {
          updateData.approved_by = actorLabel
          updateData.approved_at = new Date().toISOString()
          updateData.rejection_reason = null
        } else if (nextStatus === 'rejected') {
          updateData.approved_by = actorLabel
          updateData.approved_at = new Date().toISOString()
          if (rejection_reason !== undefined) {
            updateData.rejection_reason = String(rejection_reason || '').trim().slice(0, 500) || null
          }
        } else if (nextStatus === 'pending' || nextStatus === 'draft') {
          updateData.approved_by = null
          updateData.approved_at = null
          updateData.rejection_reason = null
        }
      }
    } else if (isAdmin && rejection_reason !== undefined) {
      updateData.rejection_reason = String(rejection_reason || '').trim().slice(0, 500) || null
    }

    if (trip_date !== undefined) {
      const cleanDate = String(trip_date || '').trim()
      if (!isValidIsoDate(cleanDate)) {
        return NextResponse.json({ error: 'trip_date inválido (use YYYY-MM-DD).' }, { status: 400 })
      }
      updateData.trip_date = cleanDate
    }
    if (start_time !== undefined) updateData.start_time = start_time ? String(start_time).trim() : null
    if (end_time !== undefined) updateData.end_time = end_time ? String(end_time).trim() : null
    if (origin_type !== undefined) updateData.origin_type = String(origin_type)
    if (origin_store_id !== undefined) updateData.origin_store_id = origin_store_id
    if (destination_type !== undefined) updateData.destination_type = String(destination_type)
    if (destination_store_id !== undefined) updateData.destination_store_id = destination_store_id

    const effectiveOriginType = String(origin_type ?? existingTrip.origin_type ?? 'store')
    const effectiveDestType = String(destination_type ?? existingTrip.destination_type ?? 'store')

    if (origin_name !== undefined) {
      const rawOrig = String(origin_name || '').trim()
      if (!rawOrig || !isOfficialCatalogLocationName(rawOrig)) {
        return NextResponse.json({ error: 'origin_name inválido o ubicación no autorizada.' }, { status: 400 })
      }
      updateData.origin_name = effectiveOriginType === 'store' ? normalizeStoreName(rawOrig) : rawOrig
    }
    if (destination_name !== undefined) {
      const rawDest = String(destination_name || '').trim()
      if (!rawDest || !isOfficialCatalogLocationName(rawDest)) {
        return NextResponse.json({ error: 'destination_name inválido o ubicación no autorizada.' }, { status: 400 })
      }
      updateData.destination_name = effectiveDestType === 'store' ? normalizeStoreName(rawDest) : rawDest
    }

    if (purpose !== undefined) {
      const cleanPurpose = String(purpose || '').trim()
      if (!(MILES_TRIP_PURPOSES as readonly string[]).includes(cleanPurpose)) {
        return NextResponse.json(
          { error: "purpose inválido (use 'Business', 'Personal' o 'Commute')." },
          { status: 400 }
        )
      }
      updateData.purpose = cleanPurpose
    }
    if (purpose_notes !== undefined) {
      updateData.purpose_notes = String(purpose_notes || '').slice(0, 1000)
    }

    const parseOptionalOdo = (val: unknown): number | null | 'invalid' => {
      if (val === null || val === '') return null
      const num = Number(val)
      if (!Number.isFinite(num) || num < 0) return 'invalid'
      return parseFloat(num.toFixed(2))
    }
    if (odometer_start !== undefined) {
      const parsed = parseOptionalOdo(odometer_start)
      if (parsed === 'invalid') {
        return NextResponse.json({ error: 'odometer_start inválido.' }, { status: 400 })
      }
      updateData.odometer_start = parsed
    }
    if (odometer_end !== undefined) {
      const parsed = parseOptionalOdo(odometer_end)
      if (parsed === 'invalid') {
        return NextResponse.json({ error: 'odometer_end inválido.' }, { status: 400 })
      }
      updateData.odometer_end = parsed
    }

    const prevRoundTrip = Boolean(existingTrip.is_round_trip)
    const nextRoundTrip = is_round_trip !== undefined ? Boolean(is_round_trip) : prevRoundTrip
    if (is_round_trip !== undefined) {
      updateData.is_round_trip = nextRoundTrip
    }

    if (distance_miles !== undefined) {
      const baseMiles = Number(distance_miles)
      if (!Number.isFinite(baseMiles) || baseMiles < 0 || baseMiles > 500) {
        return NextResponse.json({ error: 'distance_miles inválido (0 a 500 mi por tramo).' }, { status: 400 })
      }
      updateData.distance_miles = parseFloat((nextRoundTrip ? baseMiles * 2 : baseMiles).toFixed(2))
    } else if (is_round_trip !== undefined && nextRoundTrip !== prevRoundTrip) {
      // Toggle limpio de ida y vuelta sin reenviar distance_miles: duplica o divide entre 2 la distancia existente
      const storedMiles = Number(existingTrip.distance_miles) || 0
      if (storedMiles > 0) {
        updateData.distance_miles = parseFloat(
          (nextRoundTrip ? storedMiles * 2 : storedMiles / 2).toFixed(2)
        )
      }
    }

    if (isAdmin && rate_per_mile !== undefined) {
      const parsedRate = Number(rate_per_mile)
      if (!Number.isFinite(parsedRate) || parsedRate <= 0 || parsedRate > 5) {
        return NextResponse.json({ error: 'rate_per_mile inválido (debe ser > 0 y <= 5).' }, { status: 400 })
      }
      updateData.rate_per_mile = parsedRate
    }
    if (parking_amount !== undefined) {
      const p = Number(parking_amount)
      if (!Number.isFinite(p) || p < 0 || p > 500) {
        return NextResponse.json({ error: 'parking_amount inválido (0 a $500 USD).' }, { status: 400 })
      }
      updateData.parking_amount = parseFloat(p.toFixed(2))
    }
    if (tolls_amount !== undefined) {
      const tVal = Number(tolls_amount)
      if (!Number.isFinite(tVal) || tVal < 0 || tVal > 500) {
        return NextResponse.json({ error: 'tolls_amount inválido (0 a $500 USD).' }, { status: 400 })
      }
      updateData.tolls_amount = parseFloat(tVal.toFixed(2))
    }

    if (isAdmin && supervisor_id !== undefined) updateData.supervisor_id = String(supervisor_id).trim()
    if (isAdmin && supervisor_name !== undefined) updateData.supervisor_name = String(supervisor_name).trim()
    if (isAdmin && supervisor_email !== undefined) {
      updateData.supervisor_email = normalizeMilesMailbox(supervisor_email) || 'supervisor@tacosgavilan.com'
    }

    // REGLA COLUMNAS GENERADAS POSTGRESQL: jamás enviar mileage_value ni total_reimbursement
    const { data: updated, error } = await supabase
      .from('supervisor_mileage_trips')
      .update(updateData)
      .eq('id', id)
      .select(MILES_TRIP_SCALAR_COLUMNS)
      .single()

    if (error) {
      console.error(`Error updating trip ${id}:`, error.message)
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json({ success: true, trip: updated })
  } catch (err: any) {
    console.error('Error in PUT /api/miles/[id]:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ALLOWED_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

  const isAdmin = isMilesAdminRole(auth.user)

  try {
    const { id } = await params
    if (!id || !isValidUuid(id)) {
      return NextResponse.json({ error: 'ID de viaje inválido (se requiere UUID).' }, { status: 400 })
    }

    const supabase = supabaseAdmin

    const { data: existingTrip, error: fetchErr } = await supabase
      .from('supervisor_mileage_trips')
      .select('id, status, supervisor_id, supervisor_name, supervisor_email')
      .eq('id', id)
      .maybeSingle()

    if (fetchErr) {
      console.error(`Error fetching trip ${id} before delete:`, fetchErr.message)
      return NextResponse.json({ error: fetchErr.message }, { status: 500 })
    }

    if (!existingTrip) {
      return NextResponse.json({ error: 'Viaje no encontrado' }, { status: 404 })
    }

    if (!isAdmin) {
      const actorIdent = await resolveAuthorizedSupervisorIdentity(supabase, auth.user)
      const ownsTrip = tripBelongsToSupervisor(existingTrip, actorIdent)
      if (!ownsTrip) {
        return NextResponse.json(
          { error: 'Acceso denegado: No puedes eliminar viajes de otro supervisor.' },
          { status: 403 }
        )
      }
      if (existingTrip.status !== 'pending' && existingTrip.status !== 'draft') {
        return NextResponse.json(
          {
            error:
              'No se pueden eliminar viajes que ya fueron aprobados, rechazados, enviados a Recursos Humanos o pagados.',
          },
          { status: 403 }
        )
      }
    } else if (existingTrip.status === 'submitted_hr' || existingTrip.status === 'paid') {
      return NextResponse.json(
        { error: 'No se pueden eliminar viajes que ya han sido enviados a Recursos Humanos o pagados.' },
        { status: 403 }
      )
    }

    const { error } = await supabase
      .from('supervisor_mileage_trips')
      .delete()
      .eq('id', id)

    if (error) {
      console.error(`Error deleting trip ${id}:`, error.message)
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json({ success: true, message: 'Viaje eliminado con éxito' })
  } catch (err: any) {
    console.error('Error in DELETE /api/miles/[id]:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
