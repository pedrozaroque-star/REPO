/**
 * @module api/phone/status
 * @description Webhook de cierre y estado terminal de llamada de Twilio (`POST /api/phone/status`).
 * Actualiza la duración real y el estado final de la llamada en `public.phone_calls`.
 *
 * @businessRules
 * - Valida la firma criptográfica `X-Twilio-Signature`.
 * - Ignora eventos transitorios (`queued`, `initiated`, `ringing`, `in-progress`) para nunca sellar `ended_at` antes de tiempo.
 * - Preserva siempre `status = 'callback_requested'` o `status = 'transferred'` para trazabilidad gerencial.
 * - Si `turns_count === 0` (colgaron durante el saludo sin hacer preguntas), mantiene `resolved_by_ai = false`.
 *
 * @dataFlow
 * - Twilio StatusCallback -> `POST /api/phone/status` -> `upsertPhoneCallStatusTombstone` -> `reconcileCallWithTerminalTombstone`
 *   -> `public.phone_calls` -> `after(() => analyzeUnprocessedPhoneCalls(...))` para aprendizaje continuo inmediato en llamadas terminadas.
 *
 * @notes
 * - Registra `duration_seconds` autoritativo reportado por Twilio (`CallDuration`), reemplazando cualquier duración provisional
 *   previa (ej. `shouldHangup` o sucursal apagada) sin reabrir jamás llamadas ya terminadas.
 * - Un evento sin `CallDuration` (`authoritativeDuration === null`) jamás reemplaza una duración válida existente con `NULL` ni `0`
 *   (ni en `phone_call_status_tombstones` ni en `phone_calls`).
 * - Integridad transaccional estricta y seguridad ante concurrencia: `upsertPhoneCallStatusTombstone` y
 *   `reconcileCallWithTerminalTombstone` se serializan por `CallSid` en PostgreSQL (`pg_advisory_xact_lock` + `FOR UPDATE`
 *   + borrado condicional por `revision`). Cuando llegan dos `StatusCallback` simultáneos con duraciones distintas,
 *   se conserva siempre la duración final más reciente (respetando `SequenceNumber` / `Timestamp` si Twilio los provee),
 *   jamás se reabre una llamada terminada y jamás se borra un tombstone que no se haya aplicado en `phone_calls`.
 *   Si falla cualquier operación necesaria de base de datos, el tombstone permanece intacto y el endpoint responde HTTP 500 (`{ ok: false }`).
 */

import { after, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { getCaliforniaBusinessDate, getCaliforniaShift } from '@/lib/business-date'
import {
  getPhoneRoutingDirectory,
  reconcileCallWithTerminalTombstone,
  rescueUnfulfilledCallbackForCallSid,
  resolveStoreFromIncomingCall,
  upsertPhoneCallStatusTombstone,
  verifyTwilioWebhookSignature
} from '@/lib/phone-agent'
import { analyzeUnprocessedPhoneCalls } from '@/lib/phone-agent-learning'

export const dynamic = 'force-dynamic'
export const maxDuration = 30
export const preferredRegion = 'sfo1'

const TERMINAL_TWILIO_STATUSES = new Set(['completed', 'busy', 'failed', 'no-answer', 'canceled', 'cancelled'])

export async function POST(request: Request) {
  try {
    const formData = await request.formData().catch(() => null)
    const params: Record<string, string> = {}
    if (formData) {
      formData.forEach((value, key) => {
        params[key] = String(value)
      })
    }

    const sigCheck = verifyTwilioWebhookSignature(request, params)
    if (!sigCheck.valid) {
      return new Response('Forbidden: Invalid X-Twilio-Signature', { status: 403 })
    }

    const callSid = (params.CallSid || '').trim()
    const callStatus = (params.CallStatus || '').trim().toLowerCase()

    if (!callSid || !TERMINAL_TWILIO_STATUSES.has(callStatus)) {
      return NextResponse.json({ ok: true, ignored: true })
    }

    const rawDuration = params.CallDuration ?? params.Duration
    const trimmedDuration = rawDuration !== undefined && rawDuration !== null ? String(rawDuration).trim() : ''
    const parsedDuration = trimmedDuration !== '' ? Number(trimmedDuration) : NaN
    const hasAuthoritativeDuration = Number.isFinite(parsedDuration) && parsedDuration >= 0
    const authoritativeDuration = hasAuthoritativeDuration
      ? Math.min(7200, Math.max(0, Math.round(parsedDuration)))
      : null
    const terminalStatus = callStatus === 'cancelled' ? 'canceled' : callStatus
    const endedIso = new Date().toISOString()

    const rawSeq =
      params.SequenceNumber !== undefined && params.SequenceNumber !== null
        ? String(params.SequenceNumber).trim()
        : ''
    const parsedSeq = rawSeq !== '' ? Number(rawSeq) : NaN
    const sequenceNumber = Number.isFinite(parsedSeq) && parsedSeq >= 0 ? Math.trunc(parsedSeq) : null
    const eventTimestamp = (params.Timestamp || '').trim() || null

    // 1. Persistir primero el tombstone terminal de forma atómica bajo candado por CallSid
    const savedTombstone = await upsertPhoneCallStatusTombstone({
      callSid,
      terminalStatus,
      authoritativeDuration,
      callerNumber: (params.From || '').trim() || null,
      toNumber: (params.To || '').trim() || null,
      forwardedFrom: (params.ForwardedFrom || '').trim() || null,
      endedAt: endedIso,
      sequenceNumber,
      eventTimestamp
    })

    // 2. Intentar reconciliación transaccional directa en PostgreSQL (FOR UPDATE sobre tombstone + phone_calls)
    let reconciled = await reconcileCallWithTerminalTombstone(callSid)

    // 3. Si phone_calls aún no existe (cierre anticipado antes de que /api/phone/incoming inserte la llamada):
    if (!reconciled) {
      const reqUrl = new URL(request.url)
      const queryStoreId = reqUrl.searchParams.get('storeId')
      const routingDir = await getPhoneRoutingDirectory()
      const resolved = await resolveStoreFromIncomingCall({
        queryStoreId,
        toNumber: (params.To || '').trim() || null,
        forwardedFrom: (params.ForwardedFrom || '').trim() || null,
        directory: routingDir
      })

      if (resolved.storeId) {
        const tombDur =
          savedTombstone?.duration_seconds !== null &&
          savedTombstone?.duration_seconds !== undefined &&
          Number.isFinite(Number(savedTombstone.duration_seconds)) &&
          Number(savedTombstone.duration_seconds) >= 0
            ? Math.round(Number(savedTombstone.duration_seconds))
            : authoritativeDuration ?? 0

        const { error: preInsertErr } = await supabaseAdmin.from('phone_calls').upsert(
          {
            call_sid: callSid,
            store_id: resolved.storeId,
            source: 'twilio',
            caller_number: (params.From || '').trim() || savedTombstone?.caller_number || null,
            to_number: (params.To || '').trim() || savedTombstone?.to_number || null,
            forwarded_from: (params.ForwardedFrom || '').trim() || savedTombstone?.forwarded_from || null,
            language: 'es',
            status: savedTombstone?.terminal_status || terminalStatus,
            resolved_by_ai: false,
            turns_count: 0,
            duration_seconds: tombDur,
            ended_at: savedTombstone?.ended_at || endedIso,
            transcript: [],
            business_date: getCaliforniaBusinessDate(),
            shift: getCaliforniaShift()
          },
          { onConflict: 'call_sid', ignoreDuplicates: true }
        )
        if (preInsertErr) throw preInsertErr
      }

      // Reintentar reconciliación transaccional (cubre tanto el pre-insert como un insert en paralelo de /api/phone/incoming)
      reconciled = await reconcileCallWithTerminalTombstone(callSid)

      if (!reconciled) {
        // Confirmar si phone_calls realmente sigue sin existir (cierre diferido válido cuando store_id aún no es identificable)
        const { data: verifyExisting, error: verifyErr } = await supabaseAdmin
          .from('phone_calls')
          .select('id')
          .eq('call_sid', callSid)
          .maybeSingle()
        if (verifyErr) throw verifyErr

        if (!verifyExisting) {
          return NextResponse.json({ ok: true, deferredViaTombstone: true })
        }

        // Si phone_calls apareció justo entre medias, una última reconciliación transaccional aplica el tombstone
        reconciled = await reconcileCallWithTerminalTombstone(callSid)
        if (!reconciled) {
          throw new Error(`No se pudo reconciliar el cierre de phone_calls para CallSid=${callSid}`)
        }
      }
    }

    const isSmokeCall = /\bTEST_SMOKE_/i.test(callSid)
    if (!isSmokeCall) {
      const reqUrl = new URL(request.url)
      const qStoreId = reqUrl.searchParams.get('storeId')
      const targetStoreId = qStoreId && /^\d+$/.test(qStoreId) && Number(qStoreId) > 0 ? Number(qStoreId) : null
      after(async () => {
        try {
          // Dar 1.5s para que phone-live-bridge termine su persistCallSnapshot(true) al cerrar el stream
          await new Promise((resolve) => setTimeout(resolve, 1500))
          // Red secundaria determinista de auto-rescate post-llamada si Kore prometió alerta al gerente y existen 0 filas en DB
          const rescueRes = await rescueUnfulfilledCallbackForCallSid(callSid).catch((rescueErr) => {
            console.warn('[api/phone/status auto-rescue]', rescueErr)
            return null
          })
          if (rescueRes?.rescued && rescueRes.callbackId) {
            const { notifyPhoneCallbackCreated } = await import('@/lib/phone-callback-notifications')
            await notifyPhoneCallbackCreated(String(rescueRes.callbackId)).catch((notifyErr) => {
              console.warn('[api/phone/status auto-rescue notify]', notifyErr)
            })
          }
          await analyzeUnprocessedPhoneCalls({
            storeId: targetStoreId,
            limit: 5,
            prewarmAudio: false,
            triggerSource: 'twilio_call'
          })
        } catch (learnErr) {
          console.warn('[api/phone/status after-learn]', learnErr)
        }
      })
    }

    return NextResponse.json({ ok: true })
  } catch (err: any) {
    console.error('[api/phone/status] Error:', err?.message || err)
    return NextResponse.json(
      { ok: false, error: err?.message || 'Error al registrar cierre de llamada' },
      { status: 500 }
    )
  }
}
