/**
 * @module lib/phone-callback-validation
 * @description Validaciones puras y compartidas (isomórficas: servidor Next.js + cliente React) para evitar
 *              cierres masivos ("limpiar bandeja en ráfaga"), notas genéricas de relleno ("atendido", "ok", "listo"),
 *              uso indebido de "Duplicado / No aplica" en cierres `resolved`, copiar-pegar notas entre clientes,
 *              cierres sin leer la transcripción / sin esperar seguimiento, y auto-cierres indebidos desde
 *              Delivery Armor sobre recados gerenciales o críticos.
 *
 * @businessRules
 * - **Auto-cierre Delivery Armor (`canAutoCloseCallbackFromDeliveryArmor`)**: ÚNICAMENTE se permite auto-cerrar
 *   un recado ligado en `phone_callback_requests` cuando es puramente operativo de empaque (`reason_category === 'condiments_note'`)
 *   y NO es `critical` ni `urgent`. Quejas de `food_safety` (ej. cabello en comida), `safety_emergency`, `billing_refund`,
 *   `missing_or_wrong_item`, `delivery_issue`, `lost_item`, `employee_callout`, `catering_lead`, `vendor_arrival` y `other`
 *   permanecen estrictamente `pending` hasta que el gerente devuelva la llamada y documente la atención.
 * - **Anti-notas flojas (`isLazyCallbackResolutionNote`)**: Rechaza notas genéricas de relleno (`"atendido"`, `"ok"`,
 *   `"listo"`, `"resuelto"`, `"done"`, `"ya"`, `"si"`, `"nada"`, `"n/a"`, `"checked"`, `"..."`, repeticiones de un solo carácter
 *   o textos sin al menos 3 letras reales).
 * - **Candado en 2 pasos Opción A (`getCallbackStepLockState`)**: En recados `high`/`urgent`/`critical` (no `condiments_note`):
 *   1) Exige abrir **`Ver llamada`** (`transcript_viewed_at`) si el recado tiene `call_id`.
 *   2) Exige pulsar **`Iniciar seguimiento / Copiar`** (`contact_started_at`) y esperar **`25 segundos`** antes de cerrar.
 * - **Campos estructurados por chip (`high`/`urgent`/`critical`)**:
 *   * `called_resolved`: nota real `>= 15` caracteres con lo acordado con el cliente.
 *   * `already_resolved_in_store`: nota real `>= 15` caracteres (ej. # ticket / empleado / cómo se resolvió).
 *   * `replacement_authorized`: nota real `>= 10` caracteres con # ticket, monto USD o platillo repuesto.
 *   * `voicemail_left`: el 1.er intento (`attempt_count < 1`) NO cierra el recado; lo mantiene `pending` y agenda
 *     el 2.º intento en `30 min` (`next_followup_at`).
 *   * `duplicate_or_na`: prohibido al marcar `resolved` (solo permitido al `dismissed` con nota real `>= 8` caracteres).
 * - **Descarte de críticos (`critical` / `safety_emergency`)**: Exige nota escrita real (`>= 6` caracteres, no floja), incluso si elige chip.
 * - **Anti-copiar y pegar (`normalizeNoteForReuseCheck`)**: Bloquea reutilizar exactamente la misma nota escrita en
 *   los últimos 5 recados cerrados de otros clientes por el mismo empleado.
 * - **Anti-ráfaga (`RAPID_CLOSE_DISTINCT_LIMIT`)**: Si un mismo empleado intenta cerrar un 3.er recado de cliente distinto
 *   en menos de 60 segundos (excluyendo `condiments_note` y tickets del mismo teléfono), exige esperar o escribir una nota
 *   detallada (`>= 15` caracteres, no floja).
 *
 * @dataFlow
 * - Importado por `lib/delivery-armor-phone-notes.ts`, `app/api/phone/dashboard/route.ts`,
 *   `components/PhoneCallbackAlertBanner.tsx` y `app/admin/llamadas/page.tsx`.
 *
 * @notes
 * - Cero dependencias de Node, DB o React (100% isomórfico y testeable con `npx tsx`).
 * - v45 (2026-12-29): Delivery Armor guard + anti-lazy + duplicate restrict + anti-burst.
 * - v46 (2026-12-29, Opción A): candado Leer llamada → Iniciar seguimiento → 25 s, campos por chip,
 *   2.º intento en buzón (30 min) y anti-copiar/pegar.
 */

export const RAPID_CLOSE_WINDOW_MS = 60_000
export const RAPID_CLOSE_DISTINCT_LIMIT = 2
export const RAPID_CLOSE_OVERRIDE_NOTE_MIN = 15
export const DUPLICATE_DISMISS_NOTE_MIN = 8
export const CRITICAL_DISMISS_NOTE_MIN = 6
export const HIGH_URGENCY_NOTE_MIN = 10
export const CONTACT_WAIT_MS = 25_000
export const VOICEMAIL_RETRY_WAIT_MS = 30 * 60 * 1000
export const CALLED_RESOLVED_NOTE_MIN = 15
export const IN_STORE_RESOLVED_NOTE_MIN = 15
export const REPLACEMENT_NOTE_MIN = 10

const LAZY_NOTE_EXACT_RE =
  /^(?:atendid[oa]s?|ya\s+se\s+atendi[oó]|ya\s+atendid[oa]|ok|okey|okay|list[oa]s?|resuelt[oa]s?|ya\s+qued[oó]|ya\s+est[aá]|ya|done|si|yes|no|checked|attended|solved|fixed|resolved|nada|n\s*\/?\s*a|na|llam[eé]|se\s+llam[oó]|buen[oa]s?|gracias|thanks|thank\s+you|test|prueba|dup|duplicad[oa]|pendiente|visto|revisad[oa]|todo\s+bien|ok\s+ok|ok\s+gracias|listo\s+gracias|atendido\s+ok|ya\s+atendido|bien|sale|va|vale)$/i

const REPLACEMENT_DETAIL_RE =
  /(?:\d|\$|taco|burrito|orden|order|combo|plato|quesadilla|torta|mulita|sope|bebida|drink|agua|horchata|jamaica|flan|cheesecake|credito|credit|reposic|reembols|refund|cupon|coupon|cortesia|comp|gratis|free|cambio|exchange|remake)/i

function stripAccentsLower(raw: string): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

/**
 * Determina si un recado requiere el flujo estricto de Opción A (Leer llamada → Iniciar seguimiento → 25 s → Cierre con evidencia).
 */
export function requiresStrictCallbackFlow(params: {
  urgency?: string | null
  reasonCategory?: string | null
}): boolean {
  const category = String(params.reasonCategory || '').trim().toLowerCase()
  if (category === 'condiments_note') return false
  const urgency = String(params.urgency || 'normal').trim().toLowerCase()
  return urgency === 'high' || urgency === 'urgent' || urgency === 'critical'
}

/**
 * Determina si una nota escrita es relleno genérico sin valor operativo (ej. "atendido", "ok", "listo", "......", "123456").
 * Una cadena vacía retorna `false` aquí (la obligatoriedad de presencia se evalúa aparte).
 */
export function isLazyCallbackResolutionNote(rawNote: string | null | undefined): boolean {
  const trimmed = String(rawNote || '').trim()
  if (!trimmed) return false
  const norm = stripAccentsLower(trimmed)
    .replace(/[^\p{L}\p{N}\s/]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!norm) return true
  if (LAZY_NOTE_EXACT_RE.test(norm)) return true

  const lettersOnly = norm.replace(/[^\p{L}]/gu, '')
  if (lettersOnly.length < 3) return true
  const uniqueChars = new Set(lettersOnly.split(''))
  if (uniqueChars.size <= 1) return true
  if (/(.)\1{4,}/.test(norm.replace(/\s+/g, ''))) return true

  return false
}

/**
 * Normaliza una nota para detectar copiar-pegar entre distintos clientes, quitando el prefijo `[Chip Label]` si existe.
 */
export function normalizeNoteForReuseCheck(rawNote: string | null | undefined): string {
  const withoutChipPrefix = String(rawNote || '').replace(/^\[[^\]]+\]\s*/, '').trim()
  if (!withoutChipPrefix) return ''
  return stripAccentsLower(withoutChipPrefix)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Verifica si la nota de reposición/crédito incluye algún dato concreto (# ticket, monto USD o platillo).
 */
export function hasConcreteReplacementDetail(rawNote: string | null | undefined): boolean {
  const trimmed = String(rawNote || '').trim()
  if (trimmed.length < REPLACEMENT_NOTE_MIN) return false
  if (isLazyCallbackResolutionNote(trimmed)) return false
  return REPLACEMENT_DETAIL_RE.test(stripAccentsLower(trimmed))
}

/**
 * Verifica si un recado en `phone_callback_requests` puede cerrarse automáticamente cuando el personal de
 * empaque pulsa "Aplicado" o "Descartar" en la tableta de Delivery Armor.
 */
export function canAutoCloseCallbackFromDeliveryArmor(cb: {
  status?: string | null
  reason_category?: string | null
  urgency?: string | null
} | null | undefined): boolean {
  if (!cb) return false
  const status = String(cb.status || '').trim().toLowerCase()
  const category = String(cb.reason_category || '').trim().toLowerCase()
  const urgency = String(cb.urgency || 'normal').trim().toLowerCase()
  return (
    status === 'pending' &&
    category === 'condiments_note' &&
    urgency !== 'critical' &&
    urgency !== 'urgent'
  )
}

/**
 * Normaliza un teléfono US a los últimos 10 dígitos para distinguir llamadas del mismo cliente vs clientes distintos.
 */
export function normalizeCallbackPhoneKey(rawPhone: string | null | undefined): string {
  const digits = String(rawPhone || '').replace(/\D/g, '')
  if (digits.length === 11 && digits.startsWith('1')) return digits.slice(1)
  if (digits.length === 10) return digits
  return ''
}

export interface CallbackStepLockState {
  strict: boolean
  needsTranscriptView: boolean
  needsStartContact: boolean
  waitSecondsRemaining: number
  voicemailAttemptCount: number
  voicemailRetryWaitMin: number
  isUnlockedToClose: boolean
}

/**
 * Calcula en tiempo real (puro/isomórfico) el estado del candado en 2 pasos Opción A.
 */
export function getCallbackStepLockState(params: {
  callId?: string | null
  urgency?: string | null
  reasonCategory?: string | null
  transcriptViewedAt?: string | null
  contactStartedAt?: string | null
  attemptCount?: number | null
  nextFollowupAt?: string | null
  nowMs?: number
}): CallbackStepLockState {
  const nowMs = typeof params.nowMs === 'number' && Number.isFinite(params.nowMs) ? params.nowMs : Date.now()
  const strict = requiresStrictCallbackFlow({
    urgency: params.urgency,
    reasonCategory: params.reasonCategory
  })
  const hasCallId = Boolean(String(params.callId || '').trim())
  const needsTranscriptView = strict && hasCallId && !params.transcriptViewedAt
  const contactStartedMs = params.contactStartedAt ? new Date(params.contactStartedAt).getTime() : NaN
  const needsStartContact = strict && (!Number.isFinite(contactStartedMs) || contactStartedMs <= 0)
  const waitSecondsRemaining =
    strict && Number.isFinite(contactStartedMs) && contactStartedMs > 0
      ? Math.max(0, Math.ceil((contactStartedMs + CONTACT_WAIT_MS - nowMs) / 1000))
      : 0

  const voicemailAttemptCount = Math.max(0, Math.floor(Number(params.attemptCount || 0) || 0))
  const nextFollowupMs = params.nextFollowupAt ? new Date(params.nextFollowupAt).getTime() : NaN
  const voicemailRetryWaitMin =
    voicemailAttemptCount >= 1 && Number.isFinite(nextFollowupMs) && nextFollowupMs > nowMs
      ? Math.max(1, Math.ceil((nextFollowupMs - nowMs) / 60_000))
      : 0

  return {
    strict,
    needsTranscriptView,
    needsStartContact,
    waitSecondsRemaining,
    voicemailAttemptCount,
    voicemailRetryWaitMin,
    isUnlockedToClose: !needsTranscriptView && !needsStartContact && waitSecondsRemaining === 0
  }
}

export type CallbackStatusValidationCode =
  | 'LAZY_NOTE_NOT_ALLOWED'
  | 'DUPLICATE_REQUIRES_DISMISS'
  | 'DUPLICATE_NOTE_REQUIRED'
  | 'DISMISS_NOTE_REQUIRED_CRITICAL'
  | 'OUTCOME_OR_NOTE_REQUIRED'
  | 'CALLED_NOTE_REQUIRED'
  | 'IN_STORE_NOTE_REQUIRED'
  | 'REPLACEMENT_DETAIL_REQUIRED'
  | 'VOICEMAIL_RETRY_WAIT'
  | 'TRANSCRIPT_VIEW_REQUIRED'
  | 'CONTACT_WAIT_REQUIRED'
  | 'DUPLICATE_NOTE_REUSED'

export interface CallbackStatusValidationResult {
  ok: boolean
  code?: CallbackStatusValidationCode
  errorEs?: string
  waitSeconds?: number
  retryMinutes?: number
}

/**
 * Valida reglas de negocio de nota/chip/estatus antes de resolver o descartar un recado telefónico.
 */
export function validateCallbackResolutionInput(params: {
  status: string
  urgency?: string | null
  reasonCategory?: string | null
  outcome?: string | null
  note?: string | null
  attemptCount?: number | null
  nextFollowupAt?: string | null
  nowMs?: number
}): CallbackStatusValidationResult {
  const status = String(params.status || '').trim().toLowerCase()
  if (status !== 'resolved' && status !== 'dismissed') {
    return { ok: true }
  }

  const nowMs = typeof params.nowMs === 'number' && Number.isFinite(params.nowMs) ? params.nowMs : Date.now()
  const urgencyNorm = String(params.urgency || 'normal').trim().toLowerCase()
  const categoryNorm = String(params.reasonCategory || 'other').trim().toLowerCase()
  const isCondimentNote = categoryNorm === 'condiments_note'
  const isStrict = requiresStrictCallbackFlow({ urgency: urgencyNorm, reasonCategory: categoryNorm })
  const validOutcome = String(params.outcome || '').trim().toLowerCase()
  const rawNote = String(params.note || '').trim()

  if (rawNote.length > 0 && !isCondimentNote && isLazyCallbackResolutionNote(rawNote)) {
    return {
      ok: false,
      code: 'LAZY_NOTE_NOT_ALLOWED',
      errorEs:
        'Evita notas genéricas como "atendido", "ok" o "listo". Selecciona el chip exacto y escribe brevemente qué se hizo con el cliente.'
    }
  }

  if (status === 'resolved' && validOutcome === 'duplicate_or_na') {
    return {
      ok: false,
      code: 'DUPLICATE_REQUIRES_DISMISS',
      errorEs:
        '«Duplicado / No aplica» solo se permite al pulsar Descartar (no Marcar Atendido), explicando por qué es duplicado o no aplica.'
    }
  }

  if (status === 'dismissed' && (urgencyNorm === 'critical' || categoryNorm === 'safety_emergency')) {
    if (rawNote.length < CRITICAL_DISMISS_NOTE_MIN || isLazyCallbackResolutionNote(rawNote)) {
      return {
        ok: false,
        code: 'DISMISS_NOTE_REQUIRED_CRITICAL',
        errorEs:
          'Para descartar un recado crítico o de emergencia de seguridad debes escribir una nota real de al menos 6 caracteres explicando el motivo.'
      }
    }
  }

  if (status === 'dismissed' && validOutcome === 'duplicate_or_na') {
    if (rawNote.length < DUPLICATE_DISMISS_NOTE_MIN || isLazyCallbackResolutionNote(rawNote)) {
      return {
        ok: false,
        code: 'DUPLICATE_NOTE_REQUIRED',
        errorEs:
          'Al descartar como «Duplicado / No aplica» debes escribir al menos 8 caracteres explicando cuál es el duplicado o por qué no aplica.'
      }
    }
  }

  // v46 Opción A: Campos estructurados obligatorios según chip en urgencia high / urgent / critical
  if (isStrict && status === 'resolved') {
    if (validOutcome === 'called_resolved') {
      if (rawNote.length < CALLED_RESOLVED_NOTE_MIN || isLazyCallbackResolutionNote(rawNote)) {
        return {
          ok: false,
          code: 'CALLED_NOTE_REQUIRED',
          errorEs:
            'Al marcar «Llamé y resolví» escribe brevemente (mín. 15 caracteres) qué se acordó con el cliente.'
        }
      }
    } else if (validOutcome === 'already_resolved_in_store') {
      if (rawNote.length < IN_STORE_RESOLVED_NOTE_MIN || isLazyCallbackResolutionNote(rawNote)) {
        return {
          ok: false,
          code: 'IN_STORE_NOTE_REQUIRED',
          errorEs:
            'Al marcar «Ya resuelto en tienda» escribe cómo se resolvió (# de ticket, empleado o detalle, mín. 15 caracteres).'
        }
      }
    } else if (validOutcome === 'replacement_authorized') {
      if (!hasConcreteReplacementDetail(rawNote)) {
        return {
          ok: false,
          code: 'REPLACEMENT_DETAIL_REQUIRED',
          errorEs:
            'Al marcar «Reposición / crédito autorizado» indica el # de ticket, monto USD o platillo autorizado (mín. 10 caracteres).'
        }
      }
    } else if (validOutcome === 'voicemail_left') {
      const attemptCount = Math.max(0, Math.floor(Number(params.attemptCount || 0) || 0))
      const nextFollowupMs = params.nextFollowupAt ? new Date(params.nextFollowupAt).getTime() : NaN
      if (attemptCount >= 1 && Number.isFinite(nextFollowupMs) && nextFollowupMs > nowMs) {
        const retryMinutes = Math.max(1, Math.ceil((nextFollowupMs - nowMs) / 60_000))
        return {
          ok: false,
          code: 'VOICEMAIL_RETRY_WAIT',
          retryMinutes,
          errorEs: `Intento 1 ya registrado. Espera ${retryMinutes} min para realizar el 2.º intento real antes de cerrar por buzón.`
        }
      }
    }
  }

  if (
    isStrict &&
    !validOutcome &&
    (rawNote.length < HIGH_URGENCY_NOTE_MIN || isLazyCallbackResolutionNote(rawNote))
  ) {
    return {
      ok: false,
      code: 'OUTCOME_OR_NOTE_REQUIRED',
      errorEs:
        'Selecciona un chip de resultado o escribe una nota real de al menos 10 caracteres para recados de urgencia alta o crítica.'
    }
  }

  return { ok: true }
}
