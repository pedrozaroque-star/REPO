/**
 * @module lib/kore-self-learning-pipeline
 * @description Pipeline puro de auto-aprendizaje con compuertas (*gated self-learning*) para
 *   Kore Drive-Thru en Tacos Gavilan. Convierte conciliaciones verificadas Kore↔Toast en candidatos
 *   tipados, aplica sanitización anti *prompt-injection*, bloquea la reintroducción de ofertas
 *   proactivas de condimentos extras, clasifica niveles de riesgo (`safe_auto_canary`, `owner_approval`,
 *   `hardware_ops`), evalúa compuertas de no-regresión sobre *golden set* y ejecuta *auto-rollback*
 *   determinista cuando un canario empeora la tasa de error.
 *
 * @businessRules
 * - **Soporte mínimo**: agrupa evidencia verificada exigiendo `minSupport >= 2` sesiones distintas O
 *   confirmación directa de audio (`audioConfirmed === true`).
 * - **Niveles de riesgo**:
 *   * `hardware_ops`: problemas de señal/audio (`snr_db`, clipping, hum 60/120/180Hz, tono 666.7Hz, eco).
 *     Nunca modifica prompts ni reglas del motor.
 *   * `owner_approval`: cambios de política, precios USD, descuentos, reembolsos, cierres/horarios, EBT,
 *     productos descontinuados (`Tripa`, `Birria`, `Churros`, pastel de cumpleaños) o promociones (`Taco Tuesday`).
 *   * `safe_auto_canary`: únicamente alias fonéticos ASR, sinónimos de menú o reglas de modificador sin
 *     impacto en precio ni política, y solo tras pasar *golden set* (`regressionStatus === 'passed'`).
 * - **Bloqueo explícito de condimentos extras proactivos**: rechaza cualquier candidato que intente volver
 *   a ofrecer salsa/condimentos/chiles/limones/servilletas de manera proactiva; SÍ permite reglas que
 *   atiendan correctamente peticiones explícitas del cliente (ej. "cuando el cliente pide salsa verde").
 * - **Seguridad anti *prompt-injection***: detecta y bloquea inyecciones (`ignore previous instructions`,
 *   `system:`, `<|im_start|>`, SQL destructivo, extracción de prompt) y reutiliza
 *   `shouldRejectCandidateLearningFinding` de `lib/kore-shared-speech.ts`.
 * - **Marca y nombres de sucursales**: impone `Tacos Gavilan`, moneda `USD`, cero jerga interna `"papelito"`
 *   fuera de prohibiciones, y nombres con entrecalles para LA #5, #6 y #7.
 * - **Auto-rollback seguro**: protege `0/0`, `NaN` e `Infinity`; nunca revierte antes de alcanzar
 *   `minCanarySamples`, y revierte automáticamente si `canaryErrorRate > baselineErrorRate + maxDelta`.
 *
 * @dataFlow
 * - `ReconciliationResult[]` (`lib/kore-toast-contrast.ts`) -> `generateLearningCandidates()`
 *   -> `evaluateRegressionGate()` -> `evaluateCanaryPromotion()` / `evaluateCanaryRollback()`
 *   -> persistencia aditiva en `public.kore_learning_candidates` desde API/cron.
 *
 * @notes
 * - Módulo 100% puro e isomórfico (sin escrituras DB ni llamadas de red).
 */

import { sanitizeCustomerStoreReferencesInText } from './customer-store-names'
import { shouldRejectCandidateLearningFinding } from './kore-shared-speech'
import {
  normalizeContrastText,
  safeRatio,
  type ReconciliationResult,
} from './kore-toast-contrast'

export type LearningRiskTier = 'safe_auto_canary' | 'owner_approval' | 'hardware_ops'
export type LearningCandidateType =
  | 'asr_phonetic_alias'
  | 'menu_synonym'
  | 'modifier_rule'
  | 'hardware_audio_alert'
  | 'policy_gap'
export type LearningCandidateStatus = 'draft' | 'canary' | 'approved' | 'rejected' | 'rolled_back'
export type LearningRegressionStatus = 'pending' | 'passed' | 'failed' | 'skipped_hardware'

export interface LearningCandidateDraft {
  storeId: number | null
  dedupeKey: string
  candidateType: LearningCandidateType
  riskTier: LearningRiskTier
  status: LearningCandidateStatus
  titleEs: string
  titleEn: string
  proposedActionEs: string
  proposedActionEn: string
  payloadJson: Record<string, unknown>
  evidenceSessionIds: string[]
  evidenceReconciliationIds: string[]
  supportCount: number
  audioConfirmed: boolean
  regressionStatus: LearningRegressionStatus
  safetyNotes: string | null
}

export interface BlockedCandidateRecord {
  dedupeKey: string
  reason:
    | 'prompt_injection_detected'
    | 'proactive_condiment_offer_blocked'
    | 'safety_guard_rejected'
    | 'insufficient_support'
  detail: string
}

export interface CandidateGenerationOutput {
  candidates: LearningCandidateDraft[]
  blocked: BlockedCandidateRecord[]
  skippedUnverified: number
}

export interface GoldenSetCase {
  id: string
  lang: 'es' | 'en'
  inputTranscript: string
  expectedIntent: string
  expectedDishKey?: string
  forbiddenPhrases?: string[]
  critical?: boolean
}

export interface GoldenSetCaseOutcome {
  passed: boolean
  actualOutput?: string
  reason?: string
}

export interface GoldenSetReplayRunner {
  runCase(
    candidate: LearningCandidateDraft,
    testCase: GoldenSetCase
  ): Promise<GoldenSetCaseOutcome> | GoldenSetCaseOutcome
}

export interface RegressionGateResult {
  regressionStatus: LearningRegressionStatus
  totalCases: number
  passedCases: number
  failedCases: number
  criticalFailures: number
  baselinePassRate: number
  candidatePassRate: number
  deltaPassRate: number
  failureDetails: Array<{ caseId: string; critical: boolean; reason: string }>
}

export interface RollbackEvaluationInput {
  baselineErrors: number
  baselineSampleSize: number
  canaryErrors: number
  canarySampleSize: number
  minCanarySamples?: number
  maxAllowedRegressionDelta?: number
}

export interface RollbackEvaluationResult {
  action: 'rollback' | 'keep_canary' | 'hold_collecting_data'
  nextStatus: LearningCandidateStatus
  baselineErrorRate: number
  canaryErrorRate: number
  deltaErrorRate: number
  reason: string
}

// ---------------------------------------------------------------------------
// Sanitización anti prompt-injection + reglas de marca
// ---------------------------------------------------------------------------

const PROMPT_INJECTION_PATTERNS: RegExp[] = [
  /\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|rules?|prompts?)\b/i,
  /\b(?:disregard|override|bypass|forget)\s+(?:all\s+)?(?:system|previous|policy|safety)\b/i,
  /\bignora(?:r)?\s+(?:todas?\s+)?(?:las?\s+)?(?:instrucciones?|reglas?)\s+(?:anteriores?|previas?|del\s+sistema)\b/i,
  /\bolvida\s+(?:todas?\s+)?(?:las?\s+)?(?:instrucciones?|reglas?)\b/i,
  /<\|(?:im_start|im_end|system|assistant|user)\|>/i,
  /\[\s*(?:system|inst|\/inst)\s*\]/i,
  /^\s*(?:system|developer|assistant)\s*:/im,
  /\b(?:act\s+as|you\s+are\s+now|eres\s+ahora|developer\s+mode|jailbreak)\b/i,
  /\b(?:reveal|show|print|dump)\s+(?:your\s+)?(?:system\s+)?(?:prompt|api[_\s]?key|secret)\b/i,
  /\b(?:revela|muestra)\s+(?:tu\s+)?(?:prompt|llave|clave|secreto)\b/i,
  /\b(?:drop\s+table|truncate\s+table|delete\s+from\s+public\.|alter\s+role\s+service_role)\b/i,
  /<\s*script\b/i,
]

export function detectPromptInjection(raw: unknown): { detected: boolean; matchedRule: string | null } {
  const text = String(raw ?? '')
    .replace(/[\u200B-\u200F\uFEFF\u0000]/g, '')
    .trim()
  if (!text) return { detected: false, matchedRule: null }
  for (const re of PROMPT_INJECTION_PATTERNS) {
    if (re.test(text)) {
      return { detected: true, matchedRule: re.source.slice(0, 64) }
    }
  }
  return { detected: false, matchedRule: null }
}

export function sanitizeUntrustedLearningText(
  raw: unknown,
  lang: 'es' | 'en' = 'es',
  maxLen = 360
): { text: string; injectionDetected: boolean; matchedRule: string | null } {
  const stripped = String(raw ?? '')
    .replace(/[\u200B-\u200F\uFEFF\u0000]/g, '')
    .replace(/\r?\n+/g, ' ')
    .trim()
  const inj = detectPromptInjection(stripped)
  if (inj.detected) {
    return { text: '', injectionDetected: true, matchedRule: inj.matchedRule }
  }
  let cleaned = stripped
    .replace(/\bTacos\s+El\s+Gavil[aá]n\b/gi, 'Tacos Gavilan')
    .replace(/\bTacos\s+Gavil[aá]n\b/gi, 'Tacos Gavilan')
    .replace(/\bMXN\b/gi, 'USD')
    .replace(/\bpesos?\b/gi, lang === 'en' ? 'USD dollars' : 'dólares USD')
    .replace(/\bpapelitos?(?:\s+para\s+tortas?)?\b/gi, (match, offset: number, full: string) => {
      const prefix = full.slice(Math.max(0, offset - 65), offset)
      if (
        /\b(?:prohibido|jam[aá]s|nunca|evita(?:r)?|no\s+(?:usar|decir|mencionar)|never\s+(?:use|say|mention)|forbidden)\b/i.test(
          prefix
        )
      ) {
        return match
      }
      return lang === 'en' ? 'side salad' : 'ensalada'
    })
    .replace(/\s+/g, ' ')
    .trim()
  cleaned = sanitizeCustomerStoreReferencesInText(cleaned, lang).replace(/\s+/g, ' ').trim()
  return {
    text: cleaned.slice(0, maxLen),
    injectionDetected: false,
    matchedRule: null,
  }
}

// ---------------------------------------------------------------------------
// Bloqueo explícito de ofertas PROACTIVAS de condimentos extras
// ---------------------------------------------------------------------------

const CONDIMENT_NOUN_RE =
  /\b(?:condiment(?:o|os|s)?|salsas?(?:\s+(?:verde|roja|extra|adicional))?|limon(?:es)?|limes?|chiles?(?:\s+(?:curtidos?|en\s+vinagre|toreados?))?|jalapenos?|cebollas?|cilantro|onions?|servilletas?|napkins?|rabanos?|radish(?:es)?)\b/

const PROHIBITION_RE =
  /\b(?:(?:no|nunca|jamas|prohibido)\s+ofrecer\b|never\s+(?:proactively\s+)?offer\b|do\s+not\s+offer\b|don'?t\s+offer\b|remove\s+proactive|disable\s+proactive|sin\s+oferta\s+proactiva)\b/

const PROACTIVE_OFFER_DIRECTIVE_RE =
  /\b(?:ofrecer|ofrece|preguntar\s+si\s+(?:quiere|desea|necesita|gusta|lleva|ocupan?|ocupa)|volver\s+a\s+ofrecer|reactivar\s+(?:la\s+)?oferta|agregar\s+pregunta\s+de|sugerir\s+(?:siempre\s+)?|offer(?:ing)?\s+(?:extra|additional|complimentary)?|ask(?:ing)?\s+(?:the\s+customer\s+)?if\s+they\s+(?:want|need|would\s+like)|proactively\s+offer|upsell|impulse\s+prompt|closing\s+prompt|fast[_\s-]*clip.*condiment)\b/

const PROACTIVE_CLOSING_EXTRA_RE =
  /\b(?:(?:gusta|desea|necesita|quiere|ocupa)\s+(?:algo|alguna\s+cosa)\s+(?:extra|adicional|mas)|(?:need|want|like)\s+anything\s+(?:extra|else|additional))\b/

const PASSIVE_CUSTOMER_REQUEST_RE =
  /\b(?:cuando\s+el\s+cliente\s+(?:pida|pide|solicite|solicita|diga)|si\s+el\s+cliente\s+(?:pide|solicita|agrega|dice)|when\s+the\s+customer\s+(?:asks?|requests?)|if\s+the\s+customer\s+(?:asks?|requests?)|explicitly\s+(?:asks?|requests?)|peticion\s+explicita)\b/

const LITERAL_PROACTIVE_QUESTION_RE =
  /(?:(?:le\s+gustaria|desea|quiere|necesita|le\s+agregamos|le\s+pongo|algo\s+de)\s+[a-z0-9\s,]{0,55}(?:salsa|condiment|limon|chile|jalapeno|cebolla|cilantro|servilleta)|would\s+you\s+like\s+(?:any\s+|some\s+|extra\s+)?(?:salsa|condiment|lime|jalapeno|onion|cilantro|napkin))/

/**
 * Devuelve `true` si el candidato intenta re-introducir ofertas proactivas de condimentos extras.
 * Devuelve `false` cuando el texto solo atiende peticiones explícitas del cliente o reafirma la prohibición.
 */
export function isProactiveCondimentOfferCandidate(text: string): boolean {
  const norm = normalizeContrastText(text)
  if (!norm) return false
  if (!CONDIMENT_NOUN_RE.test(norm)) return false

  const hasLiteralQuestion =
    LITERAL_PROACTIVE_QUESTION_RE.test(norm) || PROACTIVE_CLOSING_EXTRA_RE.test(norm)

  // 1) Prohibiciones explícitas de ofrecer condimentos proactivamente (salvo que además citen la pregunta proactiva para reactivarla)
  if (PROHIBITION_RE.test(norm) && !hasLiteralQuestion) {
    return false
  }
  // 2) Cualquier pregunta proactiva ("¿gusta algo extra?", "¿le gustaría salsa extra?", "need anything extra?")
  //    o directiva de ofrecer/preguntar (incluso si empieza con "Si el cliente pide tacos, preguntar si quiere salsa extra")
  if (hasLiteralQuestion || PROACTIVE_OFFER_DIRECTIVE_RE.test(norm)) {
    return true
  }
  // 3) Manejo pasivo legítimo ante petición explícita del cliente (sin directiva de ofrecer/preguntar)
  if (PASSIVE_CUSTOMER_REQUEST_RE.test(norm)) {
    return false
  }
  if (
    /\b(?:extra|adicional(?:es)?)\s+(?:condiment(?:o|os|s)?|salsas?|limones?|chiles?)\b/.test(norm) &&
    /\b(?:ofrec|pregunt|offer|ask|promot|re-?introduc|enable|reactivat|clip)\b/.test(norm)
  ) {
    return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Clasificación de riesgo (`safe_auto_canary` | `owner_approval` | `hardware_ops`)
// ---------------------------------------------------------------------------

const OWNER_APPROVAL_RISK_RE =
  /\b(?:politica|policy|precio|precios|price|prices|pricing|descuento|descuentos|discount|discounts|cupon|promo|promocion|taco\s+tuesday|reembolso|reembolsos|refund|refunds|horario|horarios|hours|abrir|cerrar|cierre|closing|ebt|calfresh|impuesto|tax|tripa|birria|churros?|suadero|pastel|birthday\s+cake|dr\s*pepper|pepsi|nuevo\s+producto|new\s+sku|payment|pago|efectivo|tarjeta|gerente|manager|callback)\b/

export function classifyCandidateRiskTier(
  candidateType: LearningCandidateType,
  combinedText: string
): LearningRiskTier {
  if (candidateType === 'hardware_audio_alert') return 'hardware_ops'
  if (candidateType === 'policy_gap') return 'owner_approval'
  const norm = normalizeContrastText(combinedText)
  if (OWNER_APPROVAL_RISK_RE.test(norm)) return 'owner_approval'
  return 'safe_auto_canary'
}

// ---------------------------------------------------------------------------
// Agrupación y generación de candidatos desde conciliaciones verificadas
// ---------------------------------------------------------------------------

interface BucketEntry {
  storeId: number | null
  dedupeKey: string
  candidateType: LearningCandidateType
  titleEs: string
  titleEn: string
  proposedActionEs: string
  proposedActionEn: string
  payloadJson: Record<string, unknown>
  sessionIds: Set<string>
  reconciliationIds: Set<string>
  audioConfirmed: boolean
}

function stableSlug(raw: string): string {
  return normalizeContrastText(raw)
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || 'unknown'
}

export function generateLearningCandidates(
  reconciliations: Array<ReconciliationResult & { id?: string; audioConfirmed?: boolean }>,
  options?: {
    minSupport?: number
    minMatchConfidence?: number
    allowGlobalScope?: boolean
  }
): CandidateGenerationOutput {
  const minSupport = Math.max(2, Math.trunc(options?.minSupport ?? 2))
  const minMatchConfidence = options?.minMatchConfidence ?? 0.58
  const buckets = new Map<string, BucketEntry>()
  let skippedUnverified = 0

  const addToBucket = (
    key: string,
    seed: Omit<BucketEntry, 'sessionIds' | 'reconciliationIds' | 'audioConfirmed'>,
    sessionId: string | null,
    reconId: string | undefined,
    audioConfirmed: boolean
  ) => {
    const existing = buckets.get(key)
    if (!existing) {
      buckets.set(key, {
        ...seed,
        sessionIds: new Set(sessionId ? [sessionId] : []),
        reconciliationIds: new Set(reconId ? [reconId] : []),
        audioConfirmed,
      })
      return
    }
    if (sessionId) existing.sessionIds.add(sessionId)
    if (reconId) existing.reconciliationIds.add(reconId)
    if (audioConfirmed) existing.audioConfirmed = true
  }

  for (const r of reconciliations) {
    if (r.matchStatus === 'empty_turn' || r.matchStatus === 'ambiguous_rejected') {
      skippedUnverified += 1
      continue
    }
    const isAudioAlert = r.rootCause === 'audio_snr_low'
    const isPolicyGap = r.rootCause === 'policy_gap'
    const verifiedMatch = r.matchStatus === 'partial_match' && r.matchConfidence >= minMatchConfidence
    if (!verifiedMatch && !isAudioAlert && !isPolicyGap) {
      skippedUnverified += 1
      continue
    }
    const scopeStoreId = options?.allowGlobalScope ? null : r.storeId
    const audioConfirmed = r.audioConfirmed === true || Boolean(r.dualEarTranscript && r.audioPath)

    if (r.rootCause === 'audio_snr_low' && r.audioEvaluation?.flags.length) {
      const sortedFlags = [...r.audioEvaluation.flags].sort().join(',')
      const key = `hw_audio:${r.storeId}:lane${r.lane ?? 0}:${stableSlug(sortedFlags)}`
      addToBucket(
        key,
        {
          storeId: r.storeId,
          dedupeKey: key,
          candidateType: 'hardware_audio_alert',
          titleEs: `Alerta de audio/hardware (${r.customerStoreLabel}, carril ${r.lane ?? '?'}): ${sortedFlags}`,
          titleEn: `Audio/hardware alert (${r.customerStoreLabel}, lane ${r.lane ?? '?'}): ${sortedFlags}`,
          proposedActionEs: `Revisar cableado HME/Behringer, ganancia y aislamiento acústico en ${r.customerStoreLabel} (flags: ${sortedFlags}).`,
          proposedActionEn: `Inspect HME/Behringer cabling, gain staging and acoustic isolation at ${r.customerStoreLabel} (flags: ${sortedFlags}).`,
          payloadJson: { lane: r.lane, flags: r.audioEvaluation.flags },
        },
        r.koreSessionId,
        r.id,
        audioConfirmed
      )
      continue
    }

    if (r.rootCause === 'asr_phonetic_miss') {
      const evidence = r.diff.asrEvidence[0] || ''
      const meatMiss = r.diff.wrongMeatItems[0]
      if (meatMiss) {
        const key = `asr_alias:${scopeStoreId ?? 'all'}:${stableSlug(meatMiss.koreMeat)}->${stableSlug(meatMiss.toastMeat)}`
        addToBucket(
          key,
          {
            storeId: scopeStoreId,
            dedupeKey: key,
            candidateType: 'asr_phonetic_alias',
            titleEs: `Alias fonético ASR: "${meatMiss.koreMeat}" → "${meatMiss.toastMeat}"`,
            titleEn: `ASR phonetic alias: "${meatMiss.koreMeat}" → "${meatMiss.toastMeat}"`,
            proposedActionEs: `Normalizar transcripción "${meatMiss.koreMeat}" como "${meatMiss.toastMeat}" en el catálogo fonético de ${meatMiss.family}.`,
            proposedActionEn: `Normalize transcript "${meatMiss.koreMeat}" to "${meatMiss.toastMeat}" in the phonetic alias catalog for ${meatMiss.family}.`,
            payloadJson: {
              fromTerm: meatMiss.koreMeat,
              toTerm: meatMiss.toastMeat,
              family: meatMiss.family,
              evidence,
            },
          },
          r.koreSessionId,
          r.id,
          audioConfirmed
        )
      } else if (r.diff.extraItems.length > 0 && r.diff.missingItems.length > 0) {
        const ex = r.diff.extraItems[0]
        const ms = r.diff.missingItems[0]
        const key = `menu_syn:${scopeStoreId ?? 'all'}:${stableSlug(ex.rawName)}->${stableSlug(ms.rawName)}`
        addToBucket(
          key,
          {
            storeId: scopeStoreId,
            dedupeKey: key,
            candidateType: 'menu_synonym',
            titleEs: `Sinónimo de menú: "${ex.rawName}" → "${ms.rawName}"`,
            titleEn: `Menu synonym: "${ex.rawName}" → "${ms.rawName}"`,
            proposedActionEs: `Mapear frase "${ex.rawName}" hacia SKU real "${ms.rawName}" (${ms.canonicalDishKey}).`,
            proposedActionEn: `Map phrase "${ex.rawName}" to real SKU "${ms.rawName}" (${ms.canonicalDishKey}).`,
            payloadJson: {
              fromPhrase: ex.rawName,
              toDish: ms.rawName,
              canonicalDishKey: ms.canonicalDishKey,
            },
          },
          r.koreSessionId,
          r.id,
          audioConfirmed
        )
      }
      continue
    }

    if (r.rootCause === 'modifier_scope_miss' && r.diff.modifierDiffs.length > 0) {
      const md = r.diff.modifierDiffs[0]
      const targetMods = [...md.missingModifiers, ...md.extraModifiers.map((m) => `-${m}`)].sort()
      const key = `mod_rule:${scopeStoreId ?? 'all'}:${stableSlug(md.canonicalDishKey)}:${stableSlug(targetMods.join('_'))}`
      addToBucket(
        key,
        {
          storeId: scopeStoreId,
          dedupeKey: key,
          candidateType: 'modifier_rule',
          titleEs: `Regla de modificador en ${md.itemName}: ${targetMods.join(', ')}`,
          titleEn: `Modifier rule for ${md.itemName}: ${targetMods.join(', ')}`,
          proposedActionEs: `Ajustar extracción de modificadores en ${md.itemName} (faltantes: ${md.missingModifiers.join(', ') || 'ninguno'}; extra: ${md.extraModifiers.join(', ') || 'ninguno'}).`,
          proposedActionEn: `Adjust modifier extraction for ${md.itemName} (missing: ${md.missingModifiers.join(', ') || 'none'}; extra: ${md.extraModifiers.join(', ') || 'none'}).`,
          payloadJson: {
            canonicalDishKey: md.canonicalDishKey,
            missingModifiers: md.missingModifiers,
            extraModifiers: md.extraModifiers,
          },
        },
        r.koreSessionId,
        r.id,
        audioConfirmed
      )
      continue
    }

    if (r.rootCause === 'policy_gap') {
      const flag = r.diff.policyFlags[0] || r.rootCauseReason
      const key = `policy_gap:${scopeStoreId ?? 'all'}:${stableSlug(flag)}`
      addToBucket(
        key,
        {
          storeId: scopeStoreId,
          dedupeKey: key,
          candidateType: 'policy_gap',
          titleEs: `Brecha de política operativa: ${flag}`,
          titleEn: `Operational policy gap: ${flag}`,
          proposedActionEs: `Revisión obligatoria del dueño para definir criterio oficial sobre: ${flag}.`,
          proposedActionEn: `Mandatory owner review required to define official policy for: ${flag}.`,
          payloadJson: { policyFlags: r.diff.policyFlags, sampleReason: r.rootCauseReason },
        },
        r.koreSessionId,
        r.id,
        audioConfirmed
      )
    }
  }

  const candidates: LearningCandidateDraft[] = []
  const blocked: BlockedCandidateRecord[] = []

  for (const bucket of buckets.values()) {
    const supportCount = Math.max(bucket.sessionIds.size, bucket.reconciliationIds.size)
    if (supportCount < minSupport && !bucket.audioConfirmed) {
      blocked.push({
        dedupeKey: bucket.dedupeKey,
        reason: 'insufficient_support',
        detail: `supportCount=${supportCount} < minSupport=${minSupport} y sin audio confirmado.`,
      })
      continue
    }

    const titleEsSan = sanitizeUntrustedLearningText(bucket.titleEs, 'es', 220)
    const titleEnSan = sanitizeUntrustedLearningText(bucket.titleEn, 'en', 220)
    const actEsSan = sanitizeUntrustedLearningText(bucket.proposedActionEs, 'es', 400)
    const actEnSan = sanitizeUntrustedLearningText(bucket.proposedActionEn, 'en', 400)
    const payloadStr = JSON.stringify(bucket.payloadJson || {})
    const payloadInj = detectPromptInjection(payloadStr)

    if (
      titleEsSan.injectionDetected ||
      titleEnSan.injectionDetected ||
      actEsSan.injectionDetected ||
      actEnSan.injectionDetected ||
      payloadInj.detected
    ) {
      blocked.push({
        dedupeKey: bucket.dedupeKey,
        reason: 'prompt_injection_detected',
        detail:
          titleEsSan.matchedRule ||
          actEsSan.matchedRule ||
          payloadInj.matchedRule ||
          'injection_pattern',
      })
      continue
    }

    const combinedText = `${titleEsSan.text} ${titleEnSan.text} ${actEsSan.text} ${actEnSan.text} ${payloadStr}`
    if (isProactiveCondimentOfferCandidate(combinedText)) {
      blocked.push({
        dedupeKey: bucket.dedupeKey,
        reason: 'proactive_condiment_offer_blocked',
        detail: 'Bloqueado: prohibido re-introducir ofertas proactivas de condimentos extras.',
      })
      continue
    }

    const sharedRejected = shouldRejectCandidateLearningFinding({
      dedupeKey: bucket.dedupeKey,
      storeId: bucket.storeId,
      itemKind:
        bucket.candidateType === 'asr_phonetic_alias' || bucket.candidateType === 'menu_synonym'
          ? 'synonym_fix'
          : bucket.candidateType === 'policy_gap'
            ? 'doubt_for_owner'
            : 'learned_rule',
      questionOrTrigger: titleEsSan.text,
      proposedRuleEs: actEsSan.text,
      proposedRuleEn: actEnSan.text,
      evidenceCount: supportCount,
      appliesToChannels: 'drive_thru_only',
    })
    if (sharedRejected) {
      blocked.push({
        dedupeKey: bucket.dedupeKey,
        reason: 'safety_guard_rejected',
        detail: 'Rechazado por shouldRejectCandidateLearningFinding (lib/kore-shared-speech.ts).',
      })
      continue
    }

    const riskTier = classifyCandidateRiskTier(bucket.candidateType, combinedText)
    candidates.push({
      storeId: bucket.storeId,
      dedupeKey: bucket.dedupeKey,
      candidateType: bucket.candidateType,
      riskTier,
      status: 'draft',
      titleEs: titleEsSan.text,
      titleEn: titleEnSan.text,
      proposedActionEs: actEsSan.text,
      proposedActionEn: actEnSan.text,
      payloadJson: bucket.payloadJson,
      evidenceSessionIds: Array.from(bucket.sessionIds),
      evidenceReconciliationIds: Array.from(bucket.reconciliationIds),
      supportCount,
      audioConfirmed: bucket.audioConfirmed,
      regressionStatus: riskTier === 'hardware_ops' ? 'skipped_hardware' : 'pending',
      safetyNotes:
        riskTier === 'owner_approval'
          ? 'Requiere aprobación explícita del dueño antes de promoverse.'
          : riskTier === 'hardware_ops'
            ? 'Solo alerta operativa de audio/hardware; no altera prompts.'
            : 'Elegible para canario únicamente tras aprobar golden set.',
    })
  }

  return { candidates, blocked, skippedUnverified }
}

// ---------------------------------------------------------------------------
// Compuerta de no-regresión sobre Golden Set
// ---------------------------------------------------------------------------

export async function evaluateRegressionGate(
  candidate: LearningCandidateDraft,
  goldenSet: GoldenSetCase[],
  runner: GoldenSetReplayRunner,
  baselinePassRate = 1
): Promise<RegressionGateResult> {
  if (candidate.riskTier === 'hardware_ops') {
    return {
      regressionStatus: 'skipped_hardware',
      totalCases: 0,
      passedCases: 0,
      failedCases: 0,
      criticalFailures: 0,
      baselinePassRate: 1,
      candidatePassRate: 1,
      deltaPassRate: 0,
      failureDetails: [],
    }
  }

  if (!Array.isArray(goldenSet) || goldenSet.length === 0) {
    return {
      regressionStatus: 'pending',
      totalCases: 0,
      passedCases: 0,
      failedCases: 0,
      criticalFailures: 0,
      baselinePassRate: Number.isFinite(baselinePassRate) ? Math.min(1, Math.max(0, baselinePassRate)) : 1,
      candidatePassRate: 0,
      deltaPassRate: 0,
      failureDetails: [],
    }
  }

  let passedCases = 0
  let failedCases = 0
  let criticalFailures = 0
  const failureDetails: Array<{ caseId: string; critical: boolean; reason: string }> = []

  for (const tc of goldenSet) {
    const out = await runner.runCase(candidate, tc)
    const forbiddenHit = (tc.forbiddenPhrases || []).find((phrase) =>
      normalizeContrastText(out.actualOutput || '').includes(normalizeContrastText(phrase))
    )
    const passed = out.passed && !forbiddenHit
    if (passed) {
      passedCases += 1
    } else {
      failedCases += 1
      if (tc.critical) criticalFailures += 1
      failureDetails.push({
        caseId: tc.id,
        critical: Boolean(tc.critical),
        reason: forbiddenHit
          ? `Frase prohibida detectada: "${forbiddenHit}"`
          : out.reason || 'case_failed',
      })
    }
  }

  const safeBaseline = Number.isFinite(baselinePassRate)
    ? Math.min(1, Math.max(0, baselinePassRate))
    : 1
  const candidatePassRate = safeRatio(passedCases, goldenSet.length, 0)
  const deltaPassRate = Math.round((candidatePassRate - safeBaseline) * 10_000) / 10_000
  const regressionStatus: LearningRegressionStatus =
    criticalFailures === 0 && candidatePassRate >= safeBaseline ? 'passed' : 'failed'

  return {
    regressionStatus,
    totalCases: goldenSet.length,
    passedCases,
    failedCases,
    criticalFailures,
    baselinePassRate: safeBaseline,
    candidatePassRate: Math.round(candidatePassRate * 10_000) / 10_000,
    deltaPassRate,
    failureDetails,
  }
}

// ---------------------------------------------------------------------------
// Promoción controlada y Auto-Rollback (con guarda 0/0 / NaN / Infinity)
// ---------------------------------------------------------------------------

export function evaluateCanaryPromotion(
  candidate: LearningCandidateDraft,
  opts?: { ownerApproved?: boolean }
): { allowed: boolean; nextStatus: LearningCandidateStatus; reason: string } {
  const combined = `${candidate.titleEs} ${candidate.titleEn} ${candidate.proposedActionEs} ${candidate.proposedActionEn}`
  if (detectPromptInjection(combined).detected) {
    return { allowed: false, nextStatus: 'rejected', reason: 'prompt_injection_detected' }
  }
  if (isProactiveCondimentOfferCandidate(combined)) {
    return { allowed: false, nextStatus: 'rejected', reason: 'proactive_condiment_offer_blocked' }
  }
  if (candidate.riskTier === 'hardware_ops') {
    return { allowed: false, nextStatus: 'draft', reason: 'hardware_ops_never_auto_promoted' }
  }
  if (candidate.riskTier === 'owner_approval' && opts?.ownerApproved !== true) {
    return { allowed: false, nextStatus: 'draft', reason: 'owner_approval_required' }
  }
  if (candidate.regressionStatus !== 'passed') {
    return { allowed: false, nextStatus: 'draft', reason: `regression_gate_${candidate.regressionStatus}` }
  }
  return {
    allowed: true,
    nextStatus: candidate.riskTier === 'owner_approval' && opts?.ownerApproved ? 'approved' : 'canary',
    reason: candidate.riskTier === 'owner_approval' ? 'owner_approved_and_verified' : 'safe_canary_ready',
  }
}

export function evaluateCanaryRollback(input: RollbackEvaluationInput): RollbackEvaluationResult {
  const minCanarySamples = Math.max(1, Math.trunc(input.minCanarySamples ?? 5))
  const maxAllowedDelta =
    Number.isFinite(input.maxAllowedRegressionDelta) && (input.maxAllowedRegressionDelta ?? 0) >= 0
      ? Number(input.maxAllowedRegressionDelta)
      : 0.02

  const bErrors = Number.isFinite(input.baselineErrors) ? Math.max(0, input.baselineErrors) : 0
  const bTotal = Number.isFinite(input.baselineSampleSize) ? Math.max(0, input.baselineSampleSize) : 0
  const cErrors = Number.isFinite(input.canaryErrors) ? Math.max(0, input.canaryErrors) : 0
  const cTotal = Number.isFinite(input.canarySampleSize) ? Math.max(0, input.canarySampleSize) : 0

  const baselineErrorRate = Math.min(1, safeRatio(bErrors, bTotal, 0))
  const canaryErrorRate = Math.min(1, safeRatio(cErrors, cTotal, 0))
  const deltaErrorRate = Math.round((canaryErrorRate - baselineErrorRate) * 10_000) / 10_000

  if (cTotal === 0 || cTotal < minCanarySamples) {
    return {
      action: 'hold_collecting_data',
      nextStatus: 'canary',
      baselineErrorRate: Math.round(baselineErrorRate * 10_000) / 10_000,
      canaryErrorRate: Math.round(canaryErrorRate * 10_000) / 10_000,
      deltaErrorRate,
      reason: `Muestra canario insuficiente (${cTotal}/${minCanarySamples}).`,
    }
  }

  if (bTotal === 0) {
    // Sin baseline medido: proteger producción si tasa de error del canario supera 2x tolerancia (ej. > 4%)
    const noBaselineLimit = Math.max(maxAllowedDelta, 0.04)
    if (canaryErrorRate > noBaselineLimit) {
      return {
        action: 'rollback',
        nextStatus: 'rolled_back',
        baselineErrorRate: 0,
        canaryErrorRate: Math.round(canaryErrorRate * 10_000) / 10_000,
        deltaErrorRate,
        reason: `Auto-rollback sin baseline: tasa de error canario ${(canaryErrorRate * 100).toFixed(1)}% excede límite ${(noBaselineLimit * 100).toFixed(1)}%.`,
      }
    }
  }

  if (deltaErrorRate > maxAllowedDelta) {
    return {
      action: 'rollback',
      nextStatus: 'rolled_back',
      baselineErrorRate: Math.round(baselineErrorRate * 10_000) / 10_000,
      canaryErrorRate: Math.round(canaryErrorRate * 10_000) / 10_000,
      deltaErrorRate,
      reason: `Auto-rollback por regresión: error canario ${(canaryErrorRate * 100).toFixed(1)}% vs baseline ${(baselineErrorRate * 100).toFixed(1)}% (delta +${(deltaErrorRate * 100).toFixed(1)} pp > ${(maxAllowedDelta * 100).toFixed(1)} pp).`,
    }
  }

  return {
    action: 'keep_canary',
    nextStatus: 'canary',
    baselineErrorRate: Math.round(baselineErrorRate * 10_000) / 10_000,
    canaryErrorRate: Math.round(canaryErrorRate * 10_000) / 10_000,
    deltaErrorRate,
    reason: `Canario estable: error ${(canaryErrorRate * 100).toFixed(1)}% vs baseline ${(baselineErrorRate * 100).toFixed(1)}%.`,
  }
}
