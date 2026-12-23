/**
 * @module lib/drive-thru-kore-learning
 * @description Motor de Aprendizaje Continuo Bidireccional (Continuous Learning) entre el asistente de voz
 * "Kore Drive-Thru" (`dt_kore_learning_items` + `dt_kore_sim_sessions`) y la Contestadora IA Telefónica
 * (`/admin/llamadas` -> `phone_knowledge_base` + `phone_calls`) de Tacos Gavilan:
 *   1) Analiza simulaciones de `dt_kore_sim_sessions` (`analyzed_at IS NULL`, priorizando intervenciones humanas en
 *      headset `A1` donde `transcript` contiene `role === 'cashier'` o `order_json.cashierIntervention?.triggered === true`)
 *      y llamadas terminadas de `phone_calls`
 *      (`kore_analyzed_at IS NULL`, `turns_count > 0`, `unanswered_question` + `transcript` JSONB) para detectar
 *      errores conversacionales, dudas sin respuesta, resoluciones reales de cajeras y colisiones fonéticas de STT.
 *   2) Sincroniza en tiempo real (`syncLearningItemToPhoneKnowledgeBase`) toda duda o regla con
 *      `applies_to_channels IN ('both', 'phone_only')` hacia `public.phone_knowledge_base` y `public.phone_learning_items`
 *      (incluyendo generación de `fast_reply_es/en` `<= 220` chars, `trigger_keywords` y pre-calentamiento WAV `Kore 3.8`
 *      al aprobarse), invalidando al instante `invalidatePhoneLearnedRulesCache` + `invalidateStorePhoneContextCache`.
 *   3) Sincroniza en sentido inverso (`syncPhoneKbMutationBackToLearning`) cualquier edición, desactivación o borrado
 *      hecho en `/admin/llamadas -> Base de Conocimiento` de vuelta hacia `public.dt_kore_learning_items` e invalida
 *      `invalidateKoreKnowledgeCache` para mantener un espejo bidireccional 100% real.
 *
 * @businessRules
 * - **Idempotencia estricta**:
 *   * `dt_kore_sim_sessions` se marca con `analyzed_at` y `phone_calls` se marca con `kore_analyzed_at` tras escanearse
 *     una sola vez; las preguntas idénticas entre llamadas distintas (`phone_calls.id`) comparten huella normalizada
 *     `phone_q:<hash>` e incrementan `evidence_count` únicamente entre llamadas diferentes (jamás re-contando la misma).
 *   * Si una misma duda aparece en más de una sucursal, se promueve automáticamente a global (`store_id = null`).
 * - **Canales de aplicación (`applies_to_channels`)**:
 *   * `'both'` (por defecto): activa en Drive-Thru (`loadActiveKoreLearnedRules`) y en Llamadas (`phone_knowledge_base`).
 *   * `'drive_thru_only'`: activa solo en Drive-Thru; si tenía `synced_kb_id`, desactiva (`is_active = false`) en Llamadas.
 *   * `'phone_only'`: activa solo en Llamadas (`phone_knowledge_base`); excluida de Drive-Thru.
 * - **Inmutabilidad de sesiones y llamadas**: jamás altera el `transcript` u `order_json` de sesiones o llamadas reales;
 *   solo limpia `phone_calls.unanswered_question = null` cuando el dueño aprueba su regla oficial.
 * - **Marca y moneda**: toda regla generada respeta estrictamente `"Tacos Gavilan"` y dólares `USD` (jamás `"pesos"`).
 * - **Reglas globales dependientes de ciudad o capacidad de tienda (`EBT CalFresh` / `Drive-Thru` / `Ventana 2`)**:
 *   cuando `store_id === null` y la regla depende de la ciudad (`accepts_ebt`: Rialto #1 y Santa Ana #9 NO aceptan EBT;
 *   13 sucursales del Condado de LA SÍ aceptan EBT en comedor) o de si la sucursal tiene Drive-Thru (`has_drive_thru`),
 *   se sincroniza en `phone_learning_items` como `item_kind = 'learned_rule'` con `fast_reply_es = null` y
 *   `fast_reply_en = null` para que `matchLearnedPhoneFastReply` no intercepte con un macro único de una sola tienda y
 *   permita que `resolveCanonicalPreparedReply` (`case 'payments_ebt'`) o Gemini respondan exactamente según la ciudad.
 *
 * @dataFlow
 * - `POST/PATCH /api/drive-thru/kore/learning` <-> `syncLearningItemToPhoneKnowledgeBase` <-> `public.phone_knowledge_base`
 *   -> `invalidateStorePhoneContextCache()` + `invalidateKoreKnowledgeCache()`.
 * - `POST/PATCH/DELETE /api/phone/dashboard` (`entity === 'knowledge_base'`) -> `syncPhoneKbMutationBackToLearning`
 *   -> `public.dt_kore_learning_items` + `invalidateKoreKnowledgeCache()`.
 * - `GET /api/cron/learn-kore-drive-thru` / `POST analyze_now` -> `analyzeUnprocessedKoreSessions()`.
 *
 * @notes
 * - En `DELETE /api/phone/dashboard?entity=knowledge_base`, consultar primero `findLearningItemIdsBySyncedKbId(id)` antes
 *   del `DELETE` porque la FK `synced_kb_id` tiene `ON DELETE SET NULL`.
 * - Proyecto exclusivo de base de datos: `teg-tacos-gavilan` (`ywwwdcvgfculqmcfkihq`).
 * - Auditoría Aprendizaje Continuo 2026-11-19: usa `generateGeminiLearningJson` con rotación multi-llave/multi-modelo
 *   (evita fallo 429 en `keys[0]`) y amplía detector de fricciones/repeticiones telefónicas (`me pregunta fue...`).
 * - Calibración Anti-TV / YouTube y Turnos Mixtos 2026-11-21 (sesión `9026505b`): `insight:vad_bg_noise` usa
 *   `isLikelyBackgroundMediaSpeech` + `extractDirectCustomerIntentFromNoisyTurn` y documenta el `KoreNoiseGate` adaptativo
 *   de campo cercano + extracción directa de voz del cliente / respuesta a `"¿Me escuchas?"` sin repetir `"ruido de fondo"`.
 * - Calibración Fase 21 (`2026-11-21`, sesión `99d29f93`): agrega detectores deterministas `rule:kore_drive_thru_manager_window`
 *   (prohibido pedir teléfono de 10 dígitos en Drive-Thru al pedir hablar con el manager), `rule:kore_super_mulita_addon_math`
 *   (aritmética exacta `Mulita Regular + Guacamole` vs `Super Mulita`) y `rule:kore_no_cancel_on_olvidalo` (bloqueo de `cancel_order`
 *   ante `"Olvídalo entonces."`).
 * - Blindaje Fase 26 (`2026-11-21`): filtro determinista `shouldRejectCandidateLearningFinding` contra ruido 1-off y propuestas LLM
 *   que contradicen políticas oficiales, ranking `approved` -> `auto_applied` (`evidence_count DESC`), sincronización de
 *   `synonym_fix` como `stt_synonym` sin crear FAQ falsos en `phone_knowledge_base`, y sellado de llamadas de `0` turnos.
 * - Upgrade Entrenamiento Continuo Real + Blindaje DB (`2026-12-13`):
 *   1) Elimina 5 `SELECT *` en `phone_learning_items` (`SELECT_PHONE_LEARNING_COLS`) y acota `UPDATE` de llamadas de 0 turnos.
 *   2) Corrige truncamiento silencioso en `loadActiveKoreLearnedRules` (`maxLen=960`, orden `status ASC` para `approved` primero) y
 *      visibilidad total en `getKoreLearningDashboard` (activos/pendientes separados de `dismissed` + conteo real `count: 'exact'`).
 *   3) Bloquea auto-promoción ciega de `cashier_takeover:*` y `shadow_distill:*` (siempre `needs_owner_input`), fija `maxOutputTokens: 2048`
 *      y `timeoutMs: 16_000` para Gemini 4, amplía `inferAppliesToChannels` y detectores deterministas (no leer total, verdura aparte,
 *      ítems prohibidos, Champurrado/Café 16 oz), y añade `distillShadowCorpusInsights` por lotes (`>= 3` carros reales, 0 contaminación).
 *   4) Regla oficial dueño (`2026-12-14`): lechuga de cortesía `$0.00` bajo pedido explícito (`"Con Lechuga"` / `"Lechuga aparte"`),
 *      `"sin lechuga"` aceptado en 1 paso y bloqueo total de la palabra interna de bodega `"papelito"` en toda regla/respuesta al cliente.
 *   5) Blindaje `deadlineMs` + Reconciliación `[LRN-2]` (`2026-12-15`): `analyzeUnprocessedKoreSessions` respeta `deadlineMs` real
 *      en sus bucles de sesiones/llamadas y `timeoutMs` dinámico en `extractLlmSessionDoubts` (cero `HTTP 504`); y `distillShadowCorpusInsights`
 *      refleja la regla vigente de no leer el total por defecto en el poste EXCEPTO cuando el cliente pregunte expresamente el costo/total.
 */

import { createHash } from 'node:crypto'
import { supabaseAdmin } from '@/lib/supabase'
import { sanitizeCustomerStoreReferencesInText } from '@/lib/customer-store-names'
import { generateGeminiLearningJson } from '@/lib/order-ready-tts'
import { invalidateStorePhoneContextCache } from '@/lib/phone-agent'
import { KORE_MAX_ACTIVE_LEARNED_RULES, invalidateKoreKnowledgeCache } from '@/lib/drive-thru-kore'
import { customerAskedOrderTotal } from '@/lib/drive-thru-kore-order'
import {
  extractDirectCustomerIntentFromNoisyTurn,
  isExplicitWholeOrderCancelIntent,
  isLikelyBackgroundMediaSpeech,
  evaluateLearningAutopilotDecision,
  shouldRejectCandidateLearningFinding,
  type KoreCandidateQualityInput
} from '@/lib/kore-shared-speech'

export { shouldRejectCandidateLearningFinding, type KoreCandidateQualityInput }

export type KoreLearningItemKind = 'doubt_for_owner' | 'learned_rule' | 'synonym_fix' | 'latency_insight'
export type KoreLearningItemStatus = 'needs_owner_input' | 'auto_applied' | 'approved' | 'dismissed'
export type KoreAppliesToChannels = 'both' | 'drive_thru_only' | 'phone_only'
export type PhoneKbCategory = 'menu' | 'delivery' | 'policies' | 'payments' | 'hours' | 'catering' | 'general'
export type KoreLearningSourceType =
  | 'auto_analysis'
  | 'cron_daily'
  | 'manual_owner'
  | 'dt_simulation'
  | 'phone_call'
  | 'manual'
  | 'cron_audit'

export interface KoreLearningItemDto {
  id: string
  storeId: number | null
  sourceSessionId: string | null
  sourceType: string
  itemKind: KoreLearningItemKind
  status: KoreLearningItemStatus
  questionOrTrigger: string
  questionOrTriggerEn: string | null
  customerQuote: string | null
  koreQuote: string | null
  proposedRuleEs: string | null
  proposedRuleEn: string | null
  ownerInstruction: string | null
  evidenceCount: number
  avgLatencyMs: number | null
  resolvedByName: string | null
  resolvedAt: string | null
  createdAt: string
  updatedAt: string
  appliesToChannels: KoreAppliesToChannels
  syncedKbId: string | null
  syncedPhoneItemId: string | null
  sourcePhoneCallId: string | null
}

export interface KoreLearningStats {
  pendingDoubts: number
  activeRules: number
  analyzedSessions: number
  avgLatencyMs: number | null
  syncedToPhoneCount: number
}

export interface ActiveKoreLearnedRule {
  id: string
  storeId: number | null
  itemKind: KoreLearningItemKind
  trigger: string
  triggerEn?: string | null
  ruleEs: string
  ruleEn: string
  appliesToChannels: KoreAppliesToChannels
  syncedKbId: string | null
}

interface CandidateFinding {
  storeId: number | null
  sourceSessionId: string | null
  sourcePhoneCallId?: string | null
  dedupeKey: string
  sourceType: KoreLearningSourceType
  itemKind: KoreLearningItemKind
  status: KoreLearningItemStatus
  appliesToChannels?: KoreAppliesToChannels
  questionOrTrigger: string
  questionOrTriggerEn?: string | null
  customerQuote?: string | null
  koreQuote?: string | null
  proposedRuleEs?: string | null
  proposedRuleEn?: string | null
  avgLatencyMs?: number | null
  evidenceCount?: number
}

export const SELECT_LEARNING_COLS =
  'id, store_id, source_session_id, source_phone_call_id, synced_kb_id, synced_phone_item_id, applies_to_channels, dedupe_key, source_type, item_kind, status, question_or_trigger, question_or_trigger_en, customer_quote, kore_quote, proposed_rule_es, proposed_rule_en, owner_instruction, evidence_count, avg_latency_ms, resolved_by, resolved_by_name, resolved_at, created_at, updated_at'

const SELECT_PHONE_LEARNING_COLS =
  'id, store_id, source_call_id, dedupe_key, source_type, item_kind, status, applies_to_channels, synced_dt_item_id, category, question_or_trigger, question_or_trigger_en, trigger_keywords, customer_quote, kore_quote, doubt_for_owner, doubt_for_owner_en, proposed_rule_es, proposed_rule_en, fast_reply_es, fast_reply_en, owner_instruction, evidence_count, avg_latency_ms, audio_prewarmed, kb_entry_id, resolved_by, resolved_by_name, resolved_at, created_at, updated_at'

const GEMINI_REST_MODELS = ['gemini-4-hydrogen', 'gemini-4-neon'] as const
const ACTIVE_RULES_TTL_MS = 15_000
const activeRulesCache = new Map<string, { rules: ActiveKoreLearnedRule[]; fetchedAt: number }>()

const KEYWORD_STOPWORDS = new Set([
  'para', 'como', 'cuando', 'donde', 'cual', 'cuales', 'quien', 'porque', 'pero', 'sino', 'este', 'esta',
  'estos', 'estas', 'unos', 'unas', 'todo', 'toda', 'todos', 'todas', 'tienen', 'tiene', 'hay', 'puedo',
  'puede', 'pueden', 'quiero', 'quiere', 'decir', 'pregunta', 'respuesta', 'llamada', 'telefonica',
  'tacos', 'gavilan', 'sucursal', 'tienda', 'cliente', 'favor', 'gracias', 'hola', 'buenas', 'buenos',
  'when', 'what', 'where', 'which', 'with', 'from', 'that', 'this', 'have', 'does', 'they', 'want',
  'customer', 'asks', 'about', 'store', 'only', 'both'
])

export function isValidAppliesToChannels(value: unknown): value is KoreAppliesToChannels {
  return value === 'both' || value === 'drive_thru_only' || value === 'phone_only'
}

export function invalidateKoreLearnedRulesCache() {
  activeRulesCache.clear()
}

function replacePapelitoOutsideProhibition(rawText: string, lang: 'es' | 'en'): string {
  const replacement = lang === 'en' ? 'side salad' : 'ensalada'
  return rawText.replace(/\bpapelitos?(?:\s+para\s+tortas?)?\b/gi, (match, offset: number, full: string) => {
    const prefix = full.slice(Math.max(0, offset - 65), offset)
    if (
      /\b(?:prohibido|jam[aá]s|nunca|evita(?:r)?|no\s+(?:usar|uses|decir|digas|mencionar|menciones)|never\s+(?:use|say|mention)|do\s+not\s+(?:use|say|mention)|don'?t\s+(?:use|say|mention)|forbidden|jerga(?:\s+interna)?|internal\s+(?:jargon|term|sku)|palabra(?:\s+interna)?)\b[^.!?\n]*$/i.test(
        prefix
      )
    ) {
      return match
    }
    return replacement
  })
}

function sanitizeRuleText(raw: unknown, maxLen = 420, lang: 'es' | 'en' = 'es'): string {
  const pre = String(raw ?? '')
    .replace(/\u0000/g, '')
    .replace(/\bTacos\s+El\s+Gavil[aá]n\b/gi, 'Tacos Gavilan')
    .replace(/\bTacos\s+Gavil[aá]n\b/gi, 'Tacos Gavilan')
    .replace(/\bMXN\b/gi, 'USD')
    .replace(/\bpesos?\b/gi, lang === 'en' ? 'USD dollars' : 'dólares USD')
  // Prohibición estricta cliente: jamás filtrar "papelito" a reglas de cara al cliente, preservando intactas meta-reglas de prohibición
  const base = replacePapelitoOutsideProhibition(pre, lang)
    .replace(/\s+/g, ' ')
    .trim()
  return sanitizeCustomerStoreReferencesInText(base, lang).replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

const OFFICIAL_SOPE_COURTESY_LETTUCE_RULE_ES =
  'En Tacos Gavilan el Sope de receta base es una tortilla gruesa de maíz con frijoles refritos, crema (sour cream), queso Cotija desmoronado y la carne a elegir (el Sope de Queso lleva Queso Fresco y Cotija), sin lechuga ni tomate por defecto; PERO si el cliente pide expresamente agregarle lechuga (arriba o aparte), SÍ se permite y otorga de cortesía sin costo ($0.00) registrando "Con Lechuga" o "Lechuga aparte" en modifiers sin negarla jamás.'

const OFFICIAL_SOPE_COURTESY_LETTUCE_RULE_EN =
  'At Tacos Gavilan, a Sope by base recipe is a thick corn tortilla topped with refried beans, sour cream, crumbled Cotija cheese, and choice of meat (Cheese Sope uses Queso Fresco and Cotija), without lettuce or tomato by default; HOWEVER, when the customer explicitly asks to add lettuce (on top or on the side), ALWAYS allow and grant it complimentary at $0.00 using "Con Lechuga" or "Lechuga aparte" in modifiers without ever refusing it.'

export function isRuleDenyingCourtesyLettuce(raw: unknown): boolean {
  const txt = String(raw ?? '').trim()
  if (!txt) return false
  const hasUnnegatedRefuseVerb =
    /(?<!\b(?:no|nunca|jam[aá]s|sin|prohibido|never|not|don'?t|without)(?:\s+(?:ever|jamas|jam[aá]s|nunca))?\s+)\b(?:negar|niega|niegues|refus(?:e|ing)|deny(?:ing)?)\b[^.!?]{0,65}\b(?:lechugas?|lettuce)\b/i.test(
      txt
    )
  const hasProhibitionOnGranting =
    /\b(?:(?:no|nunca|jam[aá]s|prohibido)\s+(?:se\s+)?(?:da|dar|otorgar?|permite|permitir|agrega|agregar|poner|ponemos|incluye|servir)|(?:never|do\s+not|don'?t|cannot|can'?t|forbidden\s+to)\s+(?:ever\s+)?(?:give|add|allow|grant|put|serve))\b[^.!?]{0,65}\b(?:lechugas?|lettuce)\b/i.test(
      txt
    )
  return hasUnnegatedRefuseVerb || hasProhibitionOnGranting
}

/**
 * Clasificador inteligente de alcance de canal (`'both' | 'phone_only' | 'drive_thru_only'`) compartido con Teléfono.
 */
export function inferAppliesToChannels(
  input:
    | string
    | {
        questionOrTrigger?: string | null
        proposedRuleEs?: string | null
        proposedRuleEn?: string | null
        ownerInstruction?: string | null
        customerQuote?: string | null
        dedupeKey?: string | null
        category?: string | null
        itemKind?: string | null
      }
): KoreAppliesToChannels {
  const meta = typeof input === 'string' ? { questionOrTrigger: input } : input || {}
  const kind = String(meta.itemKind || '').trim()
  const dedupe = String(meta.dedupeKey || '').trim().toLowerCase()
  if (kind === 'audio_prewarm' || dedupe.startsWith('prewarm:')) return 'phone_only'
  if (kind === 'latency_insight') {
    if (dedupe.startsWith('insight:vad_bg_noise') || dedupe.startsWith('insight:shadow_corpus_digest')) {
      return 'drive_thru_only'
    }
    if (dedupe.startsWith('latency:')) return 'phone_only'
  }
  if (dedupe.startsWith('shadow_distill:')) {
    return 'drive_thru_only'
  }
  if (
    dedupe === 'doubt:general_manager_request_without_order_issue' ||
    dedupe === 'phone_friction:manager_request_without_wrong_order_ticket_gate'
  ) {
    return 'phone_only'
  }
  if (
    dedupe === 'rule:kore_drive_thru_manager_window' ||
    dedupe === 'rule:kore_no_cancel_on_olvidalo' ||
    dedupe === 'rule:kore_no_coffee_sides_limit_rejection' ||
    dedupe === 'rule:kore_no_double_welcome_or_customer_gender' ||
    dedupe === 'rule:kore_individual_tacos_never_ask_combine' ||
    dedupe === 'rule:dt_agile_no_spoken_total_for_now'
  ) {
    return 'drive_thru_only'
  }

  const combined = [
    meta.questionOrTrigger,
    meta.ownerInstruction,
    meta.proposedRuleEs,
    meta.proposedRuleEn,
    meta.customerQuote
  ]
    .filter(Boolean)
    .join(' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!combined) return 'both'
  if (
    /\b(?:tanto\s+en\s+telefono\s+como\s+en\s+drive|telefono\s+y\s+drive\s+thru|drive\s+thru\s+y\s+telefono|both\s+phone\s+and\s+drive)\b/.test(
      combined
    )
  ) {
    return 'both'
  }

  if (
    /\b(?:confirm\s+order|add\s+item|modify\s+item|remove\s+item|set\s+fulfillment|register_driver_pickup|end_session)\b/.test(
      combined
    ) ||
    /\b(?:pantalla\s+del\s+altavoz|carrito\s+del\s+altavoz|speaker\s+screen|push\s+to\s+talk|start\s+sensitivity\s+low|noise\s+gate|blindaje\s+delivery)\b/.test(
      combined
    ) ||
    /\b(?:pregunta(?:r)?\s+(?:siempre\s+)?corto\s+.{0,16}(?:regular\s+o\s+super|que\s+carne)|ask\s+(?:briefly|shortly)\s+.{0,16}regular\s+or\s+super)\b/.test(
      combined
    ) ||
    /\b(?:envia(?:lo|la|r)?\s+(?:siempre\s+)?a\s+(?:la\s+)?ventana\s+2|pasa\s+a\s+(?:la\s+)?ventana\s+2\s+por\s+(?:tu|su)\s+orden|send\s+(?:the\s+)?driver\s+to\s+window\s+2)\b/.test(
      combined
    ) ||
    /\b(?:pasar|pase|avanza|avance)\s+a\s+(?:la\s+)?(?:siguiente\s+|primera\s+|segunda\s+)?ventanilla\s+para\s+pagar\s+(?:su|tu|la)\s+orden\s+activa\b/.test(
      combined
    ) ||
    /\bpagar\s+(?:su|tu)\s+orden\s+activa\b/.test(combined)
  ) {
    return 'drive_thru_only'
  }

  if (
    /\bno\s+(?:tomamos|levantamos|aceptamos|hacemos|recibimos)\s+(?:ordenes|pedidos)(?:\s+por\s+telefono)?\b/.test(combined) ||
    /\b(?:pedidos?\s+telefonicos?|ordenes?\s+telefonicas?|(?:pedir|ordenar|hacer\s+un[a]?\s+(?:orden|pedido)|realizar\s+un[a]?\s+(?:orden|pedido))\s+por\s+telefono|phone\s+orders?|orders?\s+over\s+the\s+phone|order(?:ing)?\s+by\s+phone)\b/.test(
      combined
    ) ||
    /\bdo\s+not\s+take\s+(?:orders\s+over\s+the\s+phone|phone\s+orders)|we\s+don\s*t\s+take\s+orders\b/.test(combined) ||
    /\b(?:create\s+manager\s+callback|send\s+delivery\s+armor\s+order\s+note|validate\s+order\s+ticket|caller\s+id)\b/.test(
      combined
    ) ||
    /\b(?:ubicacion\s+especifica\s+de\s+la\s+linea|linea\s+que\s+estas\s+atendiendo|specific\s+location\s+of\s+the\s+line|herramienta\s+de\s+horarios|store\s+s\s+hours\s+tool)\b/.test(
      combined
    ) ||
    (/\bticket\s+fisico\b/.test(combined) && /\b(?:reclamo|estatus|claim|status)\b/.test(combined)) ||
    /\b(?:recados?|alerta\s+prioritaria\s+al\s+gerente|devolver\s+la\s+llamada|regresar\s+la\s+llamada|callback\s+request|para\s+el\s+callback|for\s+the\s+callback)\b/.test(
      combined
    ) ||
    /\b(?:desvio\s+condicional|spectrum\s+landline|att\s+wireless|at\s+t\s+wireless|forwardedfrom|ring\s+timeout|numero\s+twilio)\b/.test(
      combined
    ) ||
    /\b(?:colgar\s+(?:la\s+)?llamada|terminar\s+(?:la\s+)?llamada|finalizar\s+(?:la\s+)?llamada|cerrar\s+(?:la\s+)?llamada|cierre\s+de\s+(?:la\s+)?llamada|despedir\s+(?:la\s+)?llamada|hang\s+up\s+the\s+call|end\s+the\s+call|close\s+the\s+call|goodbye\s+intent)\b/.test(combined) ||
    (/\bhablar\s+con\s+el\s+(?:manager|gerente)\b/.test(combined) &&
      /\b(?:ticket|recado|10\s+digitos|motivo|avise\s+al\s+gerente)\b/.test(combined))
  ) {
    return 'phone_only'
  }

  return 'both'
}

export function shortHash(text: string): string {
  return createHash('sha1').update(text.toLowerCase().trim()).digest('hex').slice(0, 12)
}

/**
 * Normaliza preguntas de clientes (quita tildes, signos, muletillas iniciales y espacios extra) para deduplicar
 * preguntas equivalentes entre distintas llamadas telefónicas y limpiar `unanswered_question` al aprobarlas.
 */
export function normalizeQuestionFingerprint(raw: unknown): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/^pregunta sin respuesta en llamada telefonica:\s*/i, '')
    .replace(/^friccion detectada en llamada telefonica:\s*/i, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:(?:oigan|oye|hola|disculpa|disculpe|una pregunta|buenas tardes|buenos dias|buenas noches|buen dia|mire|mira|por favor)\s+)+/i, '')
    .replace(/\b(?:nuestro propio|nuestra propia|mi propio|mi propia)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildCleanKbTitle(questionOrTrigger: string): string {
  const cleaned = sanitizeRuleText(questionOrTrigger, 220)
    .replace(/^Pregunta sin respuesta en llamada telefónica:\s*/i, '')
    .replace(/^Fricción detectada en llamada telefónica:\s*/i, '')
    .trim()
  return (cleaned || sanitizeRuleText(questionOrTrigger, 180)).slice(0, 180)
}

/** Infiere la categoría limpia de `phone_knowledge_base` a partir del disparador y regla aprobada. */
export function inferPhoneKbCategory(text: string): PhoneKbCategory {
  const s = String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
  if (/\b(charolas?|fiesta\s*platters?|party\s*(?:trays?|play)|paquetes?\s+para\s+\d+|banquetes?|catering)\b/.test(s)) {
    return 'catering'
  }
  if (/\b(doordash|uber\s*eats?|grubhub|caviar|postmates|repartidor(?:es)?|delivery|driver|pickup)\b/.test(s)) {
    return 'delivery'
  }
  if (/\b(pagos?|efectivo|cash|tarjetas?|apple\s*pay|google\s*pay|ebt|calfresh|reembolsos?|refund|cobros?)\b/.test(s)) {
    return 'payments'
  }
  if (/\b(horarios?|abren|cierran|abierto|cerrado|open|close|hours|thanksgiving|navidad|christmas|ano\s+nuevo|viernes\s+santo|festivos?)\b/.test(s)) {
    return 'hours'
  }
  if (
    /\b(pastel(?:es)?\s+(?:externos?|de\s+cumpleanos)|cumpleanos|escuelas?|escolares?|descuentos?|convenios?|quejas?|gerente|manager|ticket|mascotas?|banos?|comedor|estacionamiento|politica)\b/.test(
      s
    )
  ) {
    return 'policies'
  }
  if (
    /\b(tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|aguas?\s+frescas?|horchata|jamaica|pina|tamarindo|champurrado|cafe|flan|cheesecake|postres?|carnes?|asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas|queso|frijol|arroz|guacamole|crema|salsas?|condimentos?|tamanos?|regular|super)\b/.test(
      s
    )
  ) {
    return 'menu'
  }
  return 'general'
}

export function extractQuestionKeywords(trigger: string, ruleEs: string, ruleEn = ''): string {
  const raw = `${trigger} ${ruleEs} ${ruleEn}`
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
  const seen = new Set<string>()
  const out: string[] = []
  for (const w of raw.split(/\s+/)) {
    if (w.length < 4 || KEYWORD_STOPWORDS.has(w) || /^\d+$/.test(w)) continue
    if (!seen.has(w)) {
      seen.add(w)
      out.push(w)
      if (out.length >= 24) break
    }
  }
  return out.join(', ').slice(0, 480)
}

export function mapLearningRowToDto(r: any): KoreLearningItemDto {
  const appliesToChannels: KoreAppliesToChannels = isValidAppliesToChannels(r.applies_to_channels)
    ? r.applies_to_channels
    : 'both'
  return {
    id: String(r.id),
    storeId: r.store_id === null || r.store_id === undefined ? null : Number(r.store_id),
    sourceSessionId: r.source_session_id ? String(r.source_session_id) : null,
    sourceType: String(r.source_type || 'auto_analysis'),
    itemKind: r.item_kind as KoreLearningItemKind,
    status: r.status as KoreLearningItemStatus,
    questionOrTrigger: String(r.question_or_trigger || ''),
    questionOrTriggerEn: r.question_or_trigger_en ? String(r.question_or_trigger_en) : null,
    customerQuote: r.customer_quote ? String(r.customer_quote) : null,
    koreQuote: r.kore_quote ? String(r.kore_quote) : null,
    proposedRuleEs: r.proposed_rule_es ? String(r.proposed_rule_es) : null,
    proposedRuleEn: r.proposed_rule_en ? String(r.proposed_rule_en) : null,
    ownerInstruction: r.owner_instruction ? String(r.owner_instruction) : null,
    evidenceCount: Math.max(1, Number(r.evidence_count) || 1),
    avgLatencyMs: r.avg_latency_ms === null || r.avg_latency_ms === undefined ? null : Number(r.avg_latency_ms),
    resolvedByName: r.resolved_by_name ? String(r.resolved_by_name) : null,
    resolvedAt: r.resolved_at ? String(r.resolved_at) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at || r.created_at),
    appliesToChannels,
    syncedKbId: r.synced_kb_id ? String(r.synced_kb_id) : null,
    syncedPhoneItemId: r.synced_phone_item_id ? String(r.synced_phone_item_id) : null,
    sourcePhoneCallId: r.source_phone_call_id ? String(r.source_phone_call_id) : null
  }
}

/**
 * Carga las reglas aprendidas activas (`approved` o `auto_applied`, excluyendo `latency_insight` y `phone_only`)
 * aplicables a una sucursal (`store_id IS NULL` o `store_id = storeId`) para inyectarlas en `buildKoreSystemPrompt`.
 */
export async function loadActiveKoreLearnedRules(
  storeId: number,
  opts?: { bypassCache?: boolean }
): Promise<ActiveKoreLearnedRule[]> {
  const key = String(Math.trunc(storeId))
  const hit = activeRulesCache.get(key)
  if (!opts?.bypassCache && hit && Date.now() - hit.fetchedAt < ACTIVE_RULES_TTL_MS) return hit.rules

  const { data, error } = await supabaseAdmin
    .from('dt_kore_learning_items')
    .select(
      'id, dedupe_key, store_id, item_kind, status, applies_to_channels, synced_kb_id, question_or_trigger, question_or_trigger_en, proposed_rule_es, proposed_rule_en, owner_instruction, evidence_count, updated_at'
    )
    .in('status', ['approved', 'auto_applied'])
    .in('applies_to_channels', ['both', 'drive_thru_only'])
    .neq('item_kind', 'latency_insight')
    .or(`store_id.is.null,store_id.eq.${Math.trunc(storeId)}`)
    .order('status', { ascending: true }) // 'approved' < 'auto_applied' alfabéticamente: nunca expulsar reglas aprobadas del dueño
    .order('evidence_count', { ascending: false })
    .order('updated_at', { ascending: false })
    .limit(120)

  if (error || !Array.isArray(data)) return hit?.rules || []

  const sortedRows = [...(data as any[])].sort((a, b) => {
    const aApp = a.status === 'approved' ? 0 : 1
    const bApp = b.status === 'approved' ? 0 : 1
    if (aApp !== bApp) return aApp - bApp
    const evDiff = (Number(b.evidence_count) || 0) - (Number(a.evidence_count) || 0)
    if (evDiff !== 0) return evDiff
    return (Date.parse(String(b.updated_at || '')) || 0) - (Date.parse(String(a.updated_at || '')) || 0)
  })

  const rules: ActiveKoreLearnedRule[] = []
  for (const r of sortedRows) {
    let ruleEs = sanitizeRuleText(r.proposed_rule_es || r.owner_instruction || '', 960, 'es')
    let ruleEn = sanitizeRuleText(r.proposed_rule_en || r.owner_instruction || ruleEs, 960, 'en')
    if (!ruleEs && !ruleEn) continue
    if (isRuleDenyingCourtesyLettuce(ruleEs) || isRuleDenyingCourtesyLettuce(ruleEn)) continue
    if (
      String(r.dedupe_key || '') === 'rule:sope_official_recipe_no_lettuce' ||
      (/\bsopes?\b/i.test(ruleEs) &&
        /\bjam[aá]s\s+lleva[n]?\s+lechuga\b/i.test(ruleEs) &&
        !/\b(?:cortes[ií]a|\$0\.00)\b/i.test(ruleEs))
    ) {
      ruleEs = OFFICIAL_SOPE_COURTESY_LETTUCE_RULE_ES
      ruleEn = OFFICIAL_SOPE_COURTESY_LETTUCE_RULE_EN
    }
    rules.push({
      id: String(r.id),
      storeId: r.store_id === null || r.store_id === undefined ? null : Number(r.store_id),
      itemKind: r.item_kind as KoreLearningItemKind,
      trigger: sanitizeRuleText(r.question_or_trigger, 160),
      triggerEn: r.question_or_trigger_en ? sanitizeRuleText(r.question_or_trigger_en, 160, 'en') : null,
      ruleEs: ruleEs || ruleEn,
      ruleEn: ruleEn || ruleEs,
      appliesToChannels: isValidAppliesToChannels(r.applies_to_channels) ? r.applies_to_channels : 'both',
      syncedKbId: r.synced_kb_id ? String(r.synced_kb_id) : null
    })
    if (rules.length >= KORE_MAX_ACTIVE_LEARNED_RULES) break
  }
  activeRulesCache.set(key, { rules, fetchedAt: Date.now() })
  return rules
}

async function resolveMatchingPhoneCallsQuestions(itemRow: any): Promise<void> {
  const directCallId = itemRow.source_phone_call_id ? String(itemRow.source_phone_call_id) : null
  if (directCallId) {
    await supabaseAdmin.from('phone_calls').update({ unanswered_question: null }).eq('id', directCallId)
  }

  const candidateQuestion = String(itemRow.customer_quote || buildCleanKbTitle(String(itemRow.question_or_trigger || ''))).trim()
  const targetFp = normalizeQuestionFingerprint(candidateQuestion)
  if (targetFp.length < 8) return

  let q = supabaseAdmin
    .from('phone_calls')
    .select('id, unanswered_question')
    .not('unanswered_question', 'is', null)
    .limit(100)
  if (itemRow.store_id !== null && itemRow.store_id !== undefined && Number.isInteger(Number(itemRow.store_id))) {
    q = q.eq('store_id', Number(itemRow.store_id))
  }
  const { data: openCalls } = await q
  const matchingIds = (openCalls || [])
    .filter((c: any) => normalizeQuestionFingerprint(c.unanswered_question) === targetFp)
    .map((c: any) => String(c.id))

  if (matchingIds.length > 0) {
    await supabaseAdmin.from('phone_calls').update({ unanswered_question: null }).in('id', matchingIds)
  }
}

function mapDriveThruSourceToPhoneSource(
  src: string,
  hasSourceCallId: boolean
): 'cron_daily' | 'auto_analysis' | 'twilio_call' | 'manual_owner' {
  if (src === 'manual_owner' || src === 'manual') return 'manual_owner'
  if (src === 'cron_daily' || src === 'cron_audit') return 'cron_daily'
  if (src === 'phone_call' || hasSourceCallId) return 'twilio_call'
  return 'auto_analysis'
}

/**
 * Dirección Drive-Thru -> Llamadas: sincroniza un registro de `dt_kore_learning_items` hacia `public.phone_knowledge_base`
 * Y `public.phone_learning_items` (con generación de `fast_reply_es/en <= 220` chars, `trigger_keywords` y pre-calentamiento WAV
 * `Kore 3.8` al pasar a `approved`), invalidando al instante todas las cachés de Teléfono y Drive-Thru.
 * Devuelve la fila actualizada (con `synced_kb_id` y `synced_phone_item_id` al día).
 */
export async function syncLearningItemToPhoneKnowledgeBase(itemRow: any): Promise<any> {
  if (!itemRow || !itemRow.id) return itemRow
  const dtId = String(itemRow.id)
  const nowIso = new Date().toISOString()
  const status = String(itemRow.status || 'needs_owner_input')
  const itemKind = String(itemRow.item_kind || 'learned_rule')
  const channels: KoreAppliesToChannels = isValidAppliesToChannels(itemRow.applies_to_channels)
    ? itemRow.applies_to_channels
    : inferAppliesToChannels({
        questionOrTrigger: itemRow.question_or_trigger,
        proposedRuleEs: itemRow.proposed_rule_es,
        proposedRuleEn: itemRow.proposed_rule_en,
        ownerInstruction: itemRow.owner_instruction,
        customerQuote: itemRow.customer_quote,
        dedupeKey: itemRow.dedupe_key,
        itemKind
      })
  const storeId = itemRow.store_id === null || itemRow.store_id === undefined ? null : Number(itemRow.store_id)
  let syncedKbId: string | null = itemRow.synced_kb_id ? String(itemRow.synced_kb_id) : null
  let syncedPhoneItemId: string | null = itemRow.synced_phone_item_id ? String(itemRow.synced_phone_item_id) : null

  const phoneLearnMod = await import('@/lib/phone-agent-learning')

  // 1) Buscar gemelo existente en phone_learning_items antes de crear KB para reutilizar kb_entry_id si ya existe
  let phoneTwin: any = null
  if (itemKind !== 'latency_insight') {
    if (syncedPhoneItemId) {
      const { data } = await supabaseAdmin
        .from('phone_learning_items')
        .select(SELECT_PHONE_LEARNING_COLS)
        .eq('id', syncedPhoneItemId)
        .maybeSingle()
      if (data?.id) phoneTwin = data
    }
    if (!phoneTwin) {
      const { data } = await supabaseAdmin
        .from('phone_learning_items')
        .select(SELECT_PHONE_LEARNING_COLS)
        .eq('synced_dt_item_id', dtId)
        .limit(1)
        .maybeSingle()
      if (data?.id) phoneTwin = data
    }
    if (!phoneTwin && syncedKbId) {
      const { data } = await supabaseAdmin
        .from('phone_learning_items')
        .select(SELECT_PHONE_LEARNING_COLS)
        .eq('kb_entry_id', syncedKbId)
        .limit(1)
        .maybeSingle()
      if (data?.id && (!data.synced_dt_item_id || String(data.synced_dt_item_id) === dtId)) {
        phoneTwin = data
      }
    }
    if (!phoneTwin && itemRow.dedupe_key) {
      const { data } = await supabaseAdmin
        .from('phone_learning_items')
        .select(SELECT_PHONE_LEARNING_COLS)
        .eq('dedupe_key', String(itemRow.dedupe_key))
        .maybeSingle()
      if (data?.id && (!data.synced_dt_item_id || String(data.synced_dt_item_id) === dtId)) {
        phoneTwin = data
      }
    }
    if (!phoneTwin) {
      const fpTrigger = normalizeQuestionFingerprint(itemRow.question_or_trigger)
      const fpQuote = normalizeQuestionFingerprint(itemRow.customer_quote)
      if (fpTrigger.length >= 8 || fpQuote.length >= 8 || itemRow.source_phone_call_id) {
        const { data: openPhone } = await supabaseAdmin
          .from('phone_learning_items')
          .select(SELECT_PHONE_LEARNING_COLS)
          .is('synced_dt_item_id', null)
          .not('item_kind', 'in', '("audio_prewarm","latency_insight")')
          .limit(100)
        phoneTwin =
          (openPhone || []).find((p: any) => {
            const pFpT = normalizeQuestionFingerprint(p.question_or_trigger)
            const pFpQ = normalizeQuestionFingerprint(p.customer_quote)
            if (fpTrigger.length >= 8 && (pFpT === fpTrigger || pFpQ === fpTrigger)) return true
            if (fpQuote.length >= 8 && (pFpT === fpQuote || pFpQ === fpQuote)) return true
            if (
              itemRow.source_phone_call_id &&
              p.source_call_id &&
              String(p.source_call_id) === String(itemRow.source_phone_call_id) &&
              p.status === status
            ) {
              return true
            }
            return false
          }) || null
      }
    }
    if (!syncedKbId && phoneTwin?.kb_entry_id) {
      syncedKbId = String(phoneTwin.kb_entry_id)
    }
  }

  const isSmokeTest =
    /\bTEST_SMOKE_/i.test(String(itemRow.dedupe_key || '')) ||
    /\bTEST_SMOKE_/i.test(String(itemRow.question_or_trigger || '')) ||
    /\bTEST_SMOKE_/i.test(String(itemRow.owner_instruction || '')) ||
    /\bTEST_SMOKE_/i.test(String(itemRow.proposed_rule_es || ''))

  if (status === 'approved' && !isSmokeTest && (itemRow.source_phone_call_id || itemRow.source_type === 'phone_call')) {
    await resolveMatchingPhoneCallsQuestions(itemRow)
  }

  const isSynonymFix = itemKind === 'synonym_fix'
  const dedupeKeyStr = String(itemRow.dedupe_key || '')
  const isStyleOnlyRule =
    /^rule:kore_spanish_feminine_agreement$/i.test(dedupeKeyStr) ||
    /\bconcordancia\s+gramatical\b/i.test(String(itemRow.question_or_trigger || ''))
  const isBehavioralOrContextualRule =
    isStyleOnlyRule ||
    /^(?:rule:kore_super_mulita_addon_math|doubt:general_manager_request_without_order_issue)$/i.test(dedupeKeyStr)
  const shouldSyncPhoneItem =
    itemKind !== 'latency_insight' &&
    (channels === 'both' || channels === 'phone_only')
  const shouldBeActiveInPhone =
    shouldSyncPhoneItem &&
    (status === 'approved' || status === 'auto_applied')
  const shouldCreatePhoneKb = shouldBeActiveInPhone && !isSynonymFix && !isStyleOnlyRule
  if (isSynonymFix || isStyleOnlyRule) {
    syncedKbId = null
  }

  const cleanTitle = buildCleanKbTitle(String(phoneTwin?.question_or_trigger || itemRow.question_or_trigger || ''))
  const explicitTitleEn = buildCleanKbTitle(
    String(itemRow.question_or_trigger_en || phoneTwin?.question_or_trigger_en || '')
  )
  let builtPhoneRule: {
    triggerEn: string
    ruleEs: string
    ruleEn: string
    fastReplyEs: string | null
    fastReplyEn: string | null
    triggerKeywords: string[]
  } | null = null

  const combinedScopeText = `${cleanTitle} ${itemRow.dedupe_key || ''} ${itemRow.owner_instruction || ''} ${itemRow.proposed_rule_es || ''} ${itemRow.proposed_rule_en || ''}`
  const isCityOrStoreCapabilityDependent =
    storeId === null &&
    /\b(ebt|calfresh|food\s*stamps?|estampillas?|drive[\s-]*thru|ventana\s*2|window\s*2|rialto|santa\s*ana)\b/i.test(
      combinedScopeText
    )
  const suppressPhoneFastMacro = isCityOrStoreCapabilityDependent || isSynonymFix || isBehavioralOrContextualRule

  if (shouldBeActiveInPhone) {
    const ownerChanged =
      Boolean(itemRow.owner_instruction) &&
      String(itemRow.owner_instruction).trim() !== String(phoneTwin?.owner_instruction || '').trim()

    builtPhoneRule = await phoneLearnMod.buildBilingualPhoneRuleAndFastReply({
      questionOrTrigger: cleanTitle,
      questionOrTriggerEn: explicitTitleEn || null,
      ownerInstruction: String(
        itemRow.owner_instruction || itemRow.proposed_rule_es || cleanTitle
      ).slice(0, 420),
      itemKind: isSynonymFix ? 'stt_synonym' : isBehavioralOrContextualRule ? 'learned_rule' : undefined,
      proposedRuleEs: itemRow.proposed_rule_es || phoneTwin?.proposed_rule_es || null,
      proposedRuleEn: itemRow.proposed_rule_en || phoneTwin?.proposed_rule_en || null,
      fastReplyEs: suppressPhoneFastMacro || ownerChanged ? null : phoneTwin?.fast_reply_es || null,
      fastReplyEn: suppressPhoneFastMacro || ownerChanged ? null : phoneTwin?.fast_reply_en || null,
      triggerKeywords: phoneTwin?.trigger_keywords?.length ? phoneTwin.trigger_keywords : null
    })

    const answerEs = sanitizeRuleText(
      isCityOrStoreCapabilityDependent || isSynonymFix
        ? itemRow.proposed_rule_es || builtPhoneRule.ruleEs || builtPhoneRule.fastReplyEs
        : builtPhoneRule.fastReplyEs || builtPhoneRule.ruleEs,
      1400,
      'es'
    )
    const answerEn = sanitizeRuleText(
      isCityOrStoreCapabilityDependent || isSynonymFix
        ? itemRow.proposed_rule_en || builtPhoneRule.ruleEn || builtPhoneRule.fastReplyEn || answerEs
        : builtPhoneRule.fastReplyEn || builtPhoneRule.ruleEn || answerEs,
      1400,
      'en'
    )

    const resolvedKbTitleEn =
      sanitizeRuleText(explicitTitleEn || builtPhoneRule.triggerEn || cleanTitle, 180, 'en') || cleanTitle

    if (shouldCreatePhoneKb && cleanTitle && answerEs) {
      const category = inferPhoneKbCategory(`${cleanTitle} ${resolvedKbTitleEn} ${answerEs} ${answerEn}`)
      const autoBilingualKw = extractQuestionKeywords(`${cleanTitle} ${resolvedKbTitleEn}`, answerEs, answerEn)
      const mergedKwList = phoneLearnMod.normalizeTriggerKeywords([
        ...(builtPhoneRule.triggerKeywords || []),
        ...autoBilingualKw.split(',').map((k) => k.trim()).filter(Boolean)
      ])
      const questionKeywords =
        mergedKwList.length > 0 ? mergedKwList.join(', ').slice(0, 480) : autoBilingualKw || null
      const kbPayload = {
        store_id: storeId,
        category,
        title: cleanTitle,
        title_en: resolvedKbTitleEn,
        question_keywords: questionKeywords || null,
        answer_es: answerEs,
        answer_en: answerEn,
        is_active: true,
        priority: 75,
        updated_at: nowIso
      }

      let updatedExisting = false
      if (syncedKbId) {
        const { data: updKb, error: updErr } = await supabaseAdmin
          .from('phone_knowledge_base')
          .update(kbPayload)
          .eq('id', syncedKbId)
          .select('id')
          .maybeSingle()
        if (!updErr && updKb?.id) {
          syncedKbId = String(updKb.id)
          updatedExisting = true
        }
      }

      if (!updatedExisting) {
        let sameTitleQuery = supabaseAdmin.from('phone_knowledge_base').select('id').eq('title', cleanTitle)
        sameTitleQuery = storeId === null ? sameTitleQuery.is('store_id', null) : sameTitleQuery.eq('store_id', storeId)
        const { data: sameTitle } = await sameTitleQuery.maybeSingle()
        if (sameTitle?.id) {
          await supabaseAdmin.from('phone_knowledge_base').update(kbPayload).eq('id', sameTitle.id)
          syncedKbId = String(sameTitle.id)
          updatedExisting = true
        }
      }

      if (!updatedExisting) {
        const { data: createdKb, error: insErr } = await supabaseAdmin
          .from('phone_knowledge_base')
          .insert(kbPayload)
          .select('id')
          .single()
        if (!insErr && createdKb?.id) {
          syncedKbId = String(createdKb.id)
        }
      }
    }
  } else if (
    channels === 'drive_thru_only' ||
    status === 'dismissed' ||
    status === 'needs_owner_input' ||
    itemKind === 'latency_insight'
  ) {
    const kbIdsToDeactivate = Array.from(
      new Set([syncedKbId, phoneTwin?.kb_entry_id ? String(phoneTwin.kb_entry_id) : null].filter(Boolean) as string[])
    )
    if (kbIdsToDeactivate.length > 0) {
      await supabaseAdmin
        .from('phone_knowledge_base')
        .update({ is_active: false, updated_at: nowIso })
        .in('id', kbIdsToDeactivate)
    }
  }

  // 2) Sincronizar con public.phone_learning_items (excepto latency_insight)
  if (itemKind !== 'latency_insight') {
    if (channels === 'drive_thru_only' || status === 'dismissed') {
      if (phoneTwin?.id) {
        syncedPhoneItemId = String(phoneTwin.id)
        const nextPhoneStatus =
          status === 'dismissed'
            ? 'dismissed'
            : phoneTwin.status === 'needs_owner_input'
              ? 'dismissed'
              : String(phoneTwin.status)
        if (phoneTwin.kb_entry_id && String(phoneTwin.kb_entry_id) !== String(syncedKbId || '')) {
          await supabaseAdmin
            .from('phone_knowledge_base')
            .update({ is_active: false, updated_at: nowIso })
            .eq('id', String(phoneTwin.kb_entry_id))
        }
        await supabaseAdmin
          .from('phone_learning_items')
          .update({
            status: nextPhoneStatus,
            applies_to_channels: channels,
            synced_dt_item_id: dtId,
            updated_at: nowIso
          })
          .eq('id', syncedPhoneItemId)
      }
    } else if (channels === 'both' || channels === 'phone_only') {
      const category = phoneTwin?.category || inferPhoneKbCategory(`${cleanTitle} ${itemRow.proposed_rule_es || ''}`)
      const mappedPhoneSource = mapDriveThruSourceToPhoneSource(
        String(itemRow.source_type || ''),
        Boolean(itemRow.source_phone_call_id)
      )

      const effectiveFastReplyEs = suppressPhoneFastMacro
        ? null
        : builtPhoneRule
          ? builtPhoneRule.fastReplyEs
          : phoneTwin?.fast_reply_es ?? null
      const effectiveFastReplyEn = suppressPhoneFastMacro
        ? null
        : builtPhoneRule
          ? builtPhoneRule.fastReplyEn
          : phoneTwin?.fast_reply_en ?? null

      let audioPrewarmed = suppressPhoneFastMacro ? false : Boolean(phoneTwin?.audio_prewarmed)
      if (!suppressPhoneFastMacro && status === 'approved' && builtPhoneRule) {
        const warmedNow = await phoneLearnMod.prewarmApprovedFastReplies(
          builtPhoneRule.fastReplyEs,
          builtPhoneRule.fastReplyEn,
          isSmokeTest
        )
        audioPrewarmed = audioPrewarmed || warmedNow
      }

      const mappedPhoneKind =
        itemKind === 'synonym_fix'
          ? 'stt_synonym'
          : status === 'needs_owner_input'
            ? 'doubt_for_owner'
            : !suppressPhoneFastMacro && effectiveFastReplyEs && (builtPhoneRule?.triggerKeywords.length || 0) > 0
              ? 'fast_reply_macro'
              : 'learned_rule'

      const fallbackKeywords = phoneLearnMod.normalizeTriggerKeywords(
        cleanTitle
          .replace(/[¿?¡!.:()]/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length >= 4)
          .slice(0, 8)
      )
      const triggerKeywords =
        builtPhoneRule?.triggerKeywords && builtPhoneRule.triggerKeywords.length > 0
          ? builtPhoneRule.triggerKeywords
          : phoneTwin?.trigger_keywords?.length
            ? phoneTwin.trigger_keywords
            : fallbackKeywords

      const ruleEs = isCityOrStoreCapabilityDependent
        ? sanitizeRuleText(itemRow.proposed_rule_es || builtPhoneRule?.ruleEs || '', 1200, 'es') || null
        : builtPhoneRule?.ruleEs ||
          phoneLearnMod.sanitizePhoneLearningText(itemRow.proposed_rule_es || '', 400, 'es') ||
          null
      const ruleEn = isCityOrStoreCapabilityDependent
        ? sanitizeRuleText(itemRow.proposed_rule_en || builtPhoneRule?.ruleEn || ruleEs || '', 1200, 'en') || null
        : builtPhoneRule?.ruleEn ||
          phoneLearnMod.sanitizePhoneLearningText(itemRow.proposed_rule_en || ruleEs || '', 400, 'en') ||
          null
      const resolvedPhoneTriggerEn =
        sanitizeRuleText(
          explicitTitleEn || builtPhoneRule?.triggerEn || phoneTwin?.question_or_trigger_en || cleanTitle,
          200,
          'en'
        ) || null
      const doubtText =
        status === 'needs_owner_input'
          ? phoneTwin?.doubt_for_owner ||
            `Hallazgo compartido de Kore Drive-Thru ("${cleanTitle.slice(0, 150)}"): define el criterio oficial para aplicarlo al instante tanto en Drive-Thru como en la Contestadora Telefónica.`
          : phoneTwin?.doubt_for_owner ?? null
      const doubtTextEn =
        status === 'needs_owner_input'
          ? phoneTwin?.doubt_for_owner_en ||
            `Shared Kore Drive-Thru finding ("${(resolvedPhoneTriggerEn || cleanTitle).slice(0, 150)}"): define the official policy so it applies immediately across both Drive-Thru and the Phone Agent.`
          : phoneTwin?.doubt_for_owner_en ?? null

      if (phoneTwin?.id) {
        syncedPhoneItemId = String(phoneTwin.id)
        await supabaseAdmin
          .from('phone_learning_items')
          .update({
            store_id: storeId,
            source_call_id: itemRow.source_phone_call_id || phoneTwin.source_call_id || null,
            synced_dt_item_id: dtId,
            applies_to_channels: channels,
            item_kind: mappedPhoneKind,
            status,
            category,
            question_or_trigger: cleanTitle || phoneTwin.question_or_trigger,
            question_or_trigger_en: resolvedPhoneTriggerEn ?? phoneTwin.question_or_trigger_en ?? null,
            trigger_keywords: triggerKeywords,
            customer_quote: itemRow.customer_quote ?? phoneTwin.customer_quote ?? null,
            kore_quote: itemRow.kore_quote ?? phoneTwin.kore_quote ?? null,
            doubt_for_owner: doubtText,
            doubt_for_owner_en: doubtTextEn,
            proposed_rule_es: ruleEs ?? phoneTwin.proposed_rule_es ?? null,
            proposed_rule_en: ruleEn ?? phoneTwin.proposed_rule_en ?? null,
            fast_reply_es: effectiveFastReplyEs,
            fast_reply_en: effectiveFastReplyEn,
            owner_instruction: itemRow.owner_instruction ?? phoneTwin.owner_instruction ?? null,
            evidence_count: Math.max(Number(itemRow.evidence_count) || 1, Number(phoneTwin.evidence_count) || 1),
            audio_prewarmed: audioPrewarmed,
            kb_entry_id: isSynonymFix ? null : syncedKbId ?? phoneTwin.kb_entry_id ?? null,
            resolved_by:
              itemRow.resolved_by !== null && itemRow.resolved_by !== undefined
                ? String(itemRow.resolved_by)
                : phoneTwin.resolved_by ?? null,
            resolved_by_name: itemRow.resolved_by_name ?? phoneTwin.resolved_by_name ?? null,
            resolved_at: itemRow.resolved_at ?? phoneTwin.resolved_at ?? null,
            updated_at: nowIso
          })
          .eq('id', syncedPhoneItemId)
      } else {
        const phoneDedupeKey = itemRow.dedupe_key
          ? String(itemRow.dedupe_key)
          : isSmokeTest
            ? `TEST_SMOKE_DT_${shortHash(`${cleanTitle}:${dtId}`)}`
            : `dt_sync:${dtId}`

        const insertPhonePayload = {
          store_id: storeId,
          source_call_id: itemRow.source_phone_call_id || null,
          dedupe_key: phoneDedupeKey,
          source_type: mappedPhoneSource,
          item_kind: mappedPhoneKind,
          status,
          applies_to_channels: channels,
          synced_dt_item_id: dtId,
          category,
          question_or_trigger: cleanTitle || sanitizeRuleText(itemRow.question_or_trigger, 200, 'es'),
          question_or_trigger_en: resolvedPhoneTriggerEn,
          trigger_keywords: triggerKeywords,
          customer_quote: itemRow.customer_quote ?? null,
          kore_quote: itemRow.kore_quote ?? null,
          doubt_for_owner: doubtText,
          doubt_for_owner_en: doubtTextEn,
          proposed_rule_es: ruleEs,
          proposed_rule_en: ruleEn,
          fast_reply_es: effectiveFastReplyEs,
          fast_reply_en: effectiveFastReplyEn,
          owner_instruction: itemRow.owner_instruction ?? null,
          evidence_count: Math.max(1, Number(itemRow.evidence_count) || 1),
          avg_latency_ms:
            itemRow.avg_latency_ms !== null && itemRow.avg_latency_ms !== undefined
              ? Number(itemRow.avg_latency_ms)
              : null,
          audio_prewarmed: audioPrewarmed,
          kb_entry_id: syncedKbId,
          resolved_by:
            itemRow.resolved_by !== null && itemRow.resolved_by !== undefined ? String(itemRow.resolved_by) : null,
          resolved_by_name: itemRow.resolved_by_name ?? null,
          resolved_at: itemRow.resolved_at ?? null,
          updated_at: nowIso
        }

        const { data: createdPhone, error: insPhoneErr } = await supabaseAdmin
          .from('phone_learning_items')
          .insert(insertPhonePayload)
          .select('id')
          .maybeSingle()

        if (!insPhoneErr && createdPhone?.id) {
          syncedPhoneItemId = String(createdPhone.id)
        } else if (insPhoneErr?.code === '23505') {
          const { data: racePhone } = await supabaseAdmin
            .from('phone_learning_items')
            .update(insertPhonePayload)
            .eq('dedupe_key', phoneDedupeKey)
            .select('id')
            .maybeSingle()
          if (racePhone?.id) syncedPhoneItemId = String(racePhone.id)
        }
      }
    }
  }

  const finalDtTriggerEn =
    sanitizeRuleText(explicitTitleEn || builtPhoneRule?.triggerEn || '', 220, 'en') ||
    (itemRow.question_or_trigger_en ? String(itemRow.question_or_trigger_en) : null)

  if (
    syncedKbId !== (itemRow.synced_kb_id ? String(itemRow.synced_kb_id) : null) ||
    syncedPhoneItemId !== (itemRow.synced_phone_item_id ? String(itemRow.synced_phone_item_id) : null) ||
    channels !== itemRow.applies_to_channels ||
    (!itemRow.question_or_trigger_en && finalDtTriggerEn)
  ) {
    const dtLinkUpdate: Record<string, any> = {
      applies_to_channels: channels,
      synced_kb_id: syncedKbId,
      synced_phone_item_id: syncedPhoneItemId,
      updated_at: nowIso
    }
    if (!itemRow.question_or_trigger_en && finalDtTriggerEn) {
      dtLinkUpdate.question_or_trigger_en = finalDtTriggerEn
    }
    await supabaseAdmin
      .from('dt_kore_learning_items')
      .update(dtLinkUpdate)
      .eq('id', dtId)
  }

  phoneLearnMod.invalidatePhoneLearnedRulesCache()
  invalidateStorePhoneContextCache(storeId ?? undefined)
  invalidateKoreKnowledgeCache(storeId ?? undefined)
  invalidateKoreLearnedRulesCache()

  return {
    ...itemRow,
    question_or_trigger_en: itemRow.question_or_trigger_en || finalDtTriggerEn || null,
    applies_to_channels: channels,
    synced_kb_id: syncedKbId,
    synced_phone_item_id: syncedPhoneItemId
  }
}

/** Obtiene los IDs de `dt_kore_learning_items` vinculados a un `phone_knowledge_base.id` (llamar ANTES de `DELETE`). */
export async function findLearningItemIdsBySyncedKbId(kbId: string): Promise<string[]> {
  if (!kbId) return []
  const { data } = await supabaseAdmin
    .from('dt_kore_learning_items')
    .select('id')
    .eq('synced_kb_id', kbId)
  return (data || []).map((r: any) => String(r.id))
}

/**
 * Dirección Llamadas -> Drive-Thru: refleja en `dt_kore_learning_items` cualquier edición, desactivación o borrado
 * ejecutado desde `/admin/llamadas` (`/api/phone/dashboard` con `entity === 'knowledge_base'`).
 */
export async function syncPhoneKbMutationBackToLearning(params: {
  kbId: string
  action: 'updated' | 'deleted'
  row?: any
  preFetchedLearningIds?: string[]
}): Promise<void> {
  const nowIso = new Date().toISOString()
  invalidateKoreKnowledgeCache()
  invalidateKoreLearnedRulesCache()

  if (params.action === 'deleted') {
    const targetIds =
      params.preFetchedLearningIds && params.preFetchedLearningIds.length > 0
        ? params.preFetchedLearningIds
        : await findLearningItemIdsBySyncedKbId(params.kbId)
    if (targetIds.length > 0) {
      await supabaseAdmin
        .from('dt_kore_learning_items')
        .update({
          synced_kb_id: null,
          status: 'dismissed',
          updated_at: nowIso
        })
        .in('id', targetIds)
      invalidateKoreLearnedRulesCache()
      invalidateKoreKnowledgeCache()
    }
    return
  }

  if (params.action === 'updated' && params.row) {
    const row = params.row
    const { data: linked } = await supabaseAdmin
      .from('dt_kore_learning_items')
      .select('id, status, applies_to_channels')
      .eq('synced_kb_id', params.kbId)

    if (!linked || linked.length === 0) return

    const isActive = row.is_active !== false
    const cleanTitle = sanitizeRuleText(row.title, 220)
    const cleanTitleEn = row.title_en ? sanitizeRuleText(row.title_en, 220, 'en') : ''
    const cleanEs = sanitizeRuleText(row.answer_es, 420)
    const cleanEn = sanitizeRuleText(row.answer_en || row.answer_es, 420, 'en')
    const storeId = row.store_id === null || row.store_id === undefined ? null : Number(row.store_id)

    for (const item of linked as any[]) {
      const nextStatus: KoreLearningItemStatus = !isActive
        ? 'dismissed'
        : item.status === 'auto_applied'
          ? 'auto_applied'
          : 'approved'
      const curChannels: KoreAppliesToChannels = isValidAppliesToChannels(item.applies_to_channels)
        ? item.applies_to_channels
        : 'both'
      const nextChannels: KoreAppliesToChannels = isActive && curChannels === 'drive_thru_only' ? 'both' : curChannels

      const updateFields: Record<string, any> = {
        store_id: storeId,
        status: nextStatus,
        applies_to_channels: nextChannels,
        updated_at: nowIso
      }
      if (cleanTitle) updateFields.question_or_trigger = cleanTitle
      if (cleanTitleEn) updateFields.question_or_trigger_en = cleanTitleEn
      if (cleanEs) updateFields.proposed_rule_es = cleanEs
      if (cleanEn) updateFields.proposed_rule_en = cleanEn

      await supabaseAdmin.from('dt_kore_learning_items').update(updateFields).eq('id', item.id)
    }

    invalidateKoreLearnedRulesCache()
    invalidateKoreKnowledgeCache()
  }
}

/**
 * Cuando un administrador crea una regla en `/admin/llamadas` resolviendo un `resolveCallId` de `phone_calls`,
 * vincula y aprueba automáticamente cualquier duda gemela pendiente en `dt_kore_learning_items`.
 */
export async function syncPhoneKbCreatedFromCallToLearning(params: {
  kbRow: any
  resolveCallId: string
}): Promise<void> {
  const { kbRow, resolveCallId } = params
  if (!kbRow?.id || !resolveCallId) return
  const nowIso = new Date().toISOString()

  const { data: callRow } = await supabaseAdmin
    .from('phone_calls')
    .select('id, unanswered_question')
    .eq('id', resolveCallId)
    .maybeSingle()

  const fp = callRow?.unanswered_question ? normalizeQuestionFingerprint(callRow.unanswered_question) : ''
  const dedupeKey = fp.length >= 8 ? `phone_q:${shortHash(fp)}` : null

  const orParts = [`source_phone_call_id.eq.${resolveCallId}`]
  if (dedupeKey) orParts.push(`dedupe_key.eq.${dedupeKey}`)

  const { data: matching } = await supabaseAdmin
    .from('dt_kore_learning_items')
    .select('id')
    .eq('status', 'needs_owner_input')
    .or(orParts.join(','))

  if (matching && matching.length > 0) {
    const ids = matching.map((m: any) => String(m.id))
    const cleanEs = sanitizeRuleText(kbRow.answer_es, 420)
    const cleanEn = sanitizeRuleText(kbRow.answer_en || kbRow.answer_es, 420, 'en')
    const cleanTitleEn = kbRow.title_en ? sanitizeRuleText(kbRow.title_en, 220, 'en') : null
    await supabaseAdmin
      .from('dt_kore_learning_items')
      .update({
        status: 'approved',
        ...(cleanTitleEn ? { question_or_trigger_en: cleanTitleEn } : {}),
        synced_kb_id: String(kbRow.id),
        store_id: kbRow.store_id === null || kbRow.store_id === undefined ? null : Number(kbRow.store_id),
        proposed_rule_es: cleanEs || null,
        proposed_rule_en: cleanEn || null,
        applies_to_channels: 'both',
        resolved_at: nowIso,
        updated_at: nowIso
      })
      .in('id', ids)
  }

  invalidateKoreKnowledgeCache()
  invalidateKoreLearnedRulesCache()
}

/** Genera par de reglas limpias ES/EN a partir de una instrucción escrita por el dueño (con fallback determinista). */
export async function buildBilingualRuleFromOwnerInstruction(params: {
  questionOrTrigger: string
  questionOrTriggerEn?: string | null
  ownerInstruction: string
  proposedRuleEs?: string | null
  proposedRuleEn?: string | null
}): Promise<{ triggerEs: string; triggerEn: string; ruleEs: string; ruleEn: string }> {
  const cleanTrigger = sanitizeRuleText(params.questionOrTrigger, 200)
  const explicitTriggerEn = sanitizeRuleText(params.questionOrTriggerEn || '', 200, 'en')
  const cleanOwner = sanitizeRuleText(params.ownerInstruction, 400)
  const explicitEs = sanitizeRuleText(params.proposedRuleEs || '', 400)
  const explicitEn = sanitizeRuleText(params.proposedRuleEn || '', 400, 'en')
  const isSmokeTest = /\bTEST_SMOKE_/i.test(cleanTrigger) || /\bTEST_SMOKE_/i.test(cleanOwner)
  if (explicitEs && explicitEn && (explicitTriggerEn || isSmokeTest)) {
    return {
      triggerEs: cleanTrigger,
      triggerEn: explicitTriggerEn || cleanTrigger,
      ruleEs: explicitEs,
      ruleEn: explicitEn
    }
  }

  const fallbackEs = explicitEs || (cleanTrigger ? `Cuando ocurra "${cleanTrigger}": ${cleanOwner}` : cleanOwner)
  const fallbackEn = explicitEn || (cleanTrigger ? `When "${explicitTriggerEn || cleanTrigger}": ${cleanOwner}` : cleanOwner)
  const fallbackTrigEn = explicitTriggerEn || cleanTrigger

  if (isSmokeTest) {
    return { triggerEs: cleanTrigger, triggerEn: fallbackTrigEn, ruleEs: fallbackEs, ruleEn: fallbackEn }
  }

  try {
    if (!cleanOwner) return { triggerEs: cleanTrigger, triggerEn: fallbackTrigEn, ruleEs: fallbackEs, ruleEn: fallbackEn }
    const prompt = [
      'Convierte la instrucción operativa del dueño de Tacos Gavilan en una regla imperativa concisa (1 oración) en español y en inglés + título corto en inglés (triggerEn) para la asistente de voz Kore (Drive-Thru y Teléfono).',
      'Reglas estrictas: usa siempre "Tacos Gavilan" (jamás agregues "El"), precios solo en dólares USD (jamás pesos), burritos/quesadillas/mulitas son Regular o Super (nunca tamaños). Responde SOLO JSON válido {"triggerEn":"...","es":"...","en":"..."}.',
      `Situación/Disparador: ${cleanTrigger}`,
      `Instrucción del dueño: ${cleanOwner}`
    ].join('\n')

    const llmRes = await generateGeminiLearningJson<{ triggerEn?: string; es?: string; en?: string }>({
      models: GEMINI_REST_MODELS,
      prompt,
      maxOutputTokens: 2048,
      temperature: 0.1,
      timeoutMs: 16_000
    })
    if (llmRes?.data) {
      const es = explicitEs || sanitizeRuleText(llmRes.data?.es, 400)
      const en = explicitEn || sanitizeRuleText(llmRes.data?.en, 400, 'en')
      const trigEn = explicitTriggerEn || sanitizeRuleText(llmRes.data?.triggerEn, 200, 'en') || fallbackTrigEn
      if (es && en) return { triggerEs: cleanTrigger, triggerEn: trigEn, ruleEs: es, ruleEn: en }
    }
  } catch {
    // Fallback determinista
  }
  return { triggerEs: cleanTrigger, triggerEn: fallbackTrigEn, ruleEs: fallbackEs, ruleEn: fallbackEn }
}

export const buildBilingualKoreRule = buildBilingualRuleFromOwnerInstruction

const FOOD_OR_DT_WORDS_RE =
  /\b(tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|nachos?|platos?|horchata|jamaica|pi[nñ]a|tamarindo|coca|coke|sprite|fanta|agua|limonada|lemonade|champurrado|caf[eé]|coffee|flan|cheesecake|asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas|huevo|salsa|lim[oó]n|cebolla|cilantro|guacamole|crema|queso|frijol|arroz|orden|pedido|cu[aá]nto|precio|gracias|hola|buenos|buenas|ventana|doordash|uber|grubhub|repartidor|driver|pickup|regular|s[uú]per|grande|median[oa])\b/i

export function extractDeterministicSessionFindings(
  session: any,
  sourceType: KoreLearningSourceType
): CandidateFinding[] {
  const findings: CandidateFinding[] = []
  const sessionId = String(session.id)
  const storeId = Number.isInteger(Number(session.store_id)) ? Number(session.store_id) : null
  const turns: Array<{ role: string; text: string }> = Array.isArray(session.transcript) ? session.transcript : []
  const avgLat = Number.isFinite(Number(session.avg_latency_ms)) ? Number(session.avg_latency_ms) : null
  const bargeIns = Number(session.barge_in_count) || 0

  // 1) Error real de negocio: decir "tamaño" / "size" en burritos, quesadillas o mulitas
  const koreSizeTurn = turns.find(
    (t) =>
      t.role === 'kore' &&
      /\b(tamañ[oa]s?|what\s+size|which\s+size)\b/i.test(t.text) &&
      /\b(burritos?|quesadillas?|mulitas?)\b/i.test(t.text)
  )
  const custSizePushback = turns.find(
    (t) => t.role === 'customer' && /\b(tamañ[oa]s?\s+de\s+(?:burrito|quesadilla|mulita)|burrito\s+sizes?)\b/i.test(t.text)
  )
  if (koreSizeTurn || custSizePushback) {
    const prevCust = turns.find((t) => t.role === 'customer' && /\b(burritos?|quesadillas?|mulitas?)\b/i.test(t.text))
    findings.push({
      storeId: null,
      sourceSessionId: sessionId,
      dedupeKey: 'rule:no_size_on_burrito_quesadilla_mulita',
      sourceType,
      itemKind: 'learned_rule',
      status: 'auto_applied',
      appliesToChannels: 'both',
      questionOrTrigger: 'Cliente pide burritos, quesadillas o mulitas sin especificar Regular o Super',
      questionOrTriggerEn: 'Customer orders burritos, quesadillas, or mulitas without specifying Regular or Super',
      customerQuote: sanitizeRuleText(
        [prevCust?.text, custSizePushback?.text].filter(Boolean).join(' / ') || custSizePushback?.text || '',
        280
      ),
      koreQuote: sanitizeRuleText(koreSizeTurn?.text || '', 280),
      proposedRuleEs:
        'En Tacos Gavilan los burritos, quesadillas y mulitas NO tienen tamaños (chico/mediano/grande): jamás preguntes "¿qué tamaño?", pregunta únicamente qué carne desea y si lo quiere Regular o Super.',
      proposedRuleEn:
        'At Tacos Gavilan, burritos, quesadillas, and mulitas do NOT have small/medium/large sizes: never ask "what size?", only ask which meat they want and Regular or Super.',
      avgLatencyMs: avgLat
    })
  }

  // 2) Interferencia de TV/YouTube/radio de fondo, turnos mezclados o corte a mitad de frase
  const bgNoiseTurn = turns.find((t) => {
    if (t.role !== 'customer') return false
    const txt = String(t.text || '').trim()
    if (!txt) return false
    if (isLikelyBackgroundMediaSpeech(txt)) return true
    const noisyAnalysis = extractDirectCustomerIntentFromNoisyTurn(txt)
    if (noisyAnalysis.hasMixedBackgroundNoise) return true
    const words = txt.split(/\s+/).filter(Boolean)
    if (words.length >= 7 && !FOOD_OR_DT_WORDS_RE.test(txt) && turns.some((k) => k.role === 'kore' && !/[.!?¡¿]$/.test(k.text.trim()))) {
      return true
    }
    return false
  })
  const repeatedBgApologyCount = turns.filter(
    (t) => t.role === 'kore' && /se\s+escuch[oó]\s+ruido\s+de\s+fondo|background\s+(?:noise|audio)/i.test(String(t.text || ''))
  ).length
  const cutOffKoreTurn = turns.find(
    (t) => t.role === 'kore' && t.text.trim().length > 4 && !/[.!?…"]$/.test(t.text.trim())
  )
  if (bgNoiseTurn || repeatedBgApologyCount >= 2 || bargeIns >= 3 || (avgLat !== null && avgLat > 2400)) {
    findings.push({
      storeId,
      sourceSessionId: sessionId,
      dedupeKey: `insight:vad_bg_noise:store_${storeId ?? 'all'}`,
      sourceType,
      itemKind: 'latency_insight',
      status: 'auto_applied',
      appliesToChannels: 'drive_thru_only',
      questionOrTrigger:
        avgLat !== null && avgLat > 2400
          ? `Latencia promedio elevada (${avgLat} ms) o interrupciones de audio (${bargeIns})`
          : 'Audio de fondo (TV/YouTube/conversación externa) mezclado con voz del cliente o interrumpiendo a Kore',
      questionOrTriggerEn:
        avgLat !== null && avgLat > 2400
          ? `Elevated average latency (${avgLat} ms) or audio barge-ins (${bargeIns})`
          : 'Background audio (TV/YouTube/bystander speech) mixed with customer voice or interrupting Kore',
      customerQuote: bgNoiseTurn ? sanitizeRuleText(bgNoiseTurn.text, 260) : null,
      koreQuote: cutOffKoreTurn ? sanitizeRuleText(cutOffKoreTurn.text, 220) : null,
      proposedRuleEs:
        'VAD + Barge-In 128 ms + Bloqueo acústico de hablante principal (Capa 1) + Filtro de consulta con acompañantes en carro (Capa 2, hold 18–45 s) + isNonLatinNoiseTranscript + endsWithDanglingClauseConnector + isExplicitWholeOrderCancelIntent.',
      proposedRuleEn:
        'VAD + 128 ms Barge-In + Primary-speaker acoustic lock (Layer 1) + In-car companion consultation filter (Layer 2, 18–45 s hold) + isNonLatinNoiseTranscript + endsWithDanglingClauseConnector + isExplicitWholeOrderCancelIntent.',
      avgLatencyMs: avgLat
    })
  }

  // 2d) Manager en Drive-Thru: prohibido pedir nombre o teléfono de 10 dígitos en bocina (enviar directo a ventanilla)
  const custManagerTurn = turns.find(
    (t) => t.role === 'customer' && /\b(manager|gerente|encargad[oa]|supervisor)\b/i.test(t.text)
  )
  const korePhoneDemandTurn = turns.find(
    (t) =>
      t.role === 'kore' &&
      /\b(?:diez\s+d[ií]gitos|10\s+d[ií]gitos|n[uú]mero\s+de\s+tel[eé]fono|phone\s+number|10[\s-]*digit|devolver(?:le)?\s+la\s+llamada|call\s+you\s+back)\b/i.test(
        t.text
      )
  )
  if (custManagerTurn && korePhoneDemandTurn) {
    findings.push({
      storeId: null,
      sourceSessionId: sessionId,
      dedupeKey: 'rule:kore_drive_thru_manager_window',
      sourceType,
      itemKind: 'learned_rule',
      status: 'auto_applied',
      appliesToChannels: 'drive_thru_only',
      questionOrTrigger: 'Cliente pide hablar con el manager en la bocina del Drive-Thru ("¿Puedo hablar con el manager?")',
      questionOrTriggerEn: 'Customer asks to speak to the manager at the Drive-Thru speaker ("Can I speak to the manager?")',
      customerQuote: sanitizeRuleText(custManagerTurn.text, 240),
      koreQuote: sanitizeRuleText(korePhoneDemandTurn.text, 240),
      proposedRuleEs:
        'En la bocina del Drive-Thru está PROHIBIDO pedir nombre, teléfono de 10 dígitos, ticket o devolución de llamada cuando el cliente pide hablar con el manager/gerente; invítalo en 1 frase corta a pasar directo a la ventanilla donde el manager en turno lo atiende en persona, conservando su orden lista.',
      proposedRuleEn:
        'At the Drive-Thru speaker it is STRICTLY FORBIDDEN to ask for a name, 10-digit phone number, ticket, or callback when a customer asks to speak with the manager; kindly invite them in 1 short sentence to pull forward to the window where the manager on duty will assist in person, keeping their order intact.',
      avgLatencyMs: avgLat
    })
  }

  // 2e) Aritmética falsa en Mulita sin crema vs Mulita Regular + Guacamole
  const custCheaperMulitaTurn = turns.find(
    (t) =>
      t.role === 'customer' &&
      /\b(?:m[aá]s\s+barat[oa]|cheaper|conviene|sale\s+mejor)\b/i.test(t.text) &&
      turns.some((u) => /\bmulitas?\b/i.test(u.text))
  )
  const koreFalseSuperCheaperTurn = turns.find(
    (t) =>
      t.role === 'kore' &&
      /\b(?:s[uú]per\s+mulitas?\b[^.!?]{0,80}\b(?:m[aá]s\s+barat[oa]|m[aá]s\s+econ[oó]mic[oa]|ahorra)|sale\s+m[aá]s\s+barat[oa]\s+pedir(?:las?|los?)?\s+s[uú]per|super\s+mulitas?\b[^.!?]{0,80}\b(?:cheaper|saves))\b/i.test(
        t.text
      )
  )
  if (custCheaperMulitaTurn && koreFalseSuperCheaperTurn) {
    findings.push({
      storeId: null,
      sourceSessionId: sessionId,
      dedupeKey: 'rule:kore_super_mulita_addon_math',
      sourceType,
      itemKind: 'learned_rule',
      status: 'auto_applied',
      appliesToChannels: 'both',
      questionOrTrigger: 'Cliente pregunta qué sale más barato: Super Mulita sin crema vs Mulita Regular con guacamole',
      questionOrTriggerEn: 'Customer asks which is cheaper: Super Mulita without sour cream vs Regular Mulita with guacamole',
      customerQuote: sanitizeRuleText(custCheaperMulitaTurn.text, 240),
      koreQuote: sanitizeRuleText(koreFalseSuperCheaperTurn.text, 240),
      proposedRuleEs:
        'La Mulita y Quesadilla Regular YA incluyen queso Monterey Jack derretido: al quitar la crema de una Super Mulita ($5.99), la Mulita Regular ($4.79) + Guacamole ($0.99) = $5.78 SÍ es más barata ($0.21 menos c/u), mientras que en Super Burrito sin crema ($11.69 vs $13.17) y Super Quesadilla sin crema ($10.59 vs $11.18) el Super sí ahorra. Informar siempre la suma exacta del POS.',
      proposedRuleEn:
        'Regular Mulitas and Quesadillas ALREADY include melted Monterey Jack cheese: when removing sour cream from a Super Mulita ($5.99), Regular Mulita ($4.79) + Guacamole ($0.99) = $5.78 IS cheaper (saves $0.21 each), whereas Super Burrito without sour cream ($11.69 vs $13.17) and Super Quesadilla without sour cream ($10.59 vs $11.18) save money. Always state exact POS arithmetic.',
      avgLatencyMs: avgLat
    })
  }

  // 2f) Cancelación errónea de toda la orden ante frase ambigua ("Olvídalo entonces" / "Never mind")
  const hadCancelAction =
    String(session.outcome || '') === 'cancelled' ||
    turns.some(
      (t) =>
        ((t.role === 'system' || t.role === 'tool') &&
          /\b(?:cancel_order|cancel[oó]\s+la\s+orden|cancelled\s+the\s+order)\b/i.test(t.text)) ||
        (t.role === 'kore' &&
          /\b(?:he\s+cancelado\s+su\s+orden|su\s+orden\s+(?:ha\s+sido|qued[oó])\s+cancelada|cancelled\s+your\s+order|canceled\s+your\s+order)\b/i.test(
            t.text
          ))
    )
  const hadExplicitOrderCancel = turns.some((t) => t.role === 'customer' && isExplicitWholeOrderCancelIntent(t.text))
  const ambiguousCancelTurn = turns.find(
    (t) =>
      t.role === 'customer' &&
      /\b(?:olv[ií]dalo(?:\s+entonces)?|mejor\s+no|no\s+importa|d[eé]jalo\s+as[ií]|ya\s+d[eé]jalo|never\s*mind|forget\s+it|la\s+orden\s+s[ií]\s+la\s+quiero)\b/i.test(
        t.text
      )
  )
  if (hadCancelAction && !hadExplicitOrderCancel && ambiguousCancelTurn) {
    const cancelKoreTurn = turns.find((t) => t.role === 'kore' && /\bcancelad[oa]|cancelled|canceled\b/i.test(t.text))
    findings.push({
      storeId: null,
      sourceSessionId: sessionId,
      dedupeKey: 'rule:kore_no_cancel_on_olvidalo',
      sourceType,
      itemKind: 'learned_rule',
      status: 'auto_applied',
      appliesToChannels: 'drive_thru_only',
      questionOrTrigger: 'Frase ambigua de subtema ("Olvídalo entonces" / "Never mind") NO debe cancelar una orden activa',
      questionOrTriggerEn: 'Ambiguous sub-topic dismissal ("Never mind" / "Olvídalo entonces") must NEVER cancel an active order',
      customerQuote: sanitizeRuleText(ambiguousCancelTurn.text, 240),
      koreQuote: cancelKoreTurn ? sanitizeRuleText(cancelKoreTurn.text, 240) : null,
      proposedRuleEs:
        'PROHIBIDO ejecutar cancel_order ante descartes ambiguos como "Olvídalo", "Olvídalo entonces", "Mejor no", "Never mind" o al cancelar hablar con el manager; mantener el ticket intacto y solo cancelar si el cliente pide explícitamente cancelar toda su orden o pasa al comedor por EBT.',
      proposedRuleEn:
        'STRICTLY FORBIDDEN to call cancel_order on ambiguous dismissals like "Olvídalo", "Olvídalo entonces", "Mejor no", "Never mind", or when canceling speaking to the manager; keep the food order intact unless the customer explicitly asks to cancel their entire order or goes inside for EBT.',
      avgLatencyMs: avgLat
    })
  }

  // 2g) Café con más de 7 cremas/azúcares gratis: jamás rechazar con "máximo de siete complementos"
  const koreCoffeeLimitTurn = turns.find(
    (t) =>
      (t.role === 'kore' && /\b(?:siete\s+complementos|m[aá]ximo\s+de\s+siete|7\s+condiments?)\b/i.test(t.text)) ||
      (t.role === 'tool' && /\bCoffee\s+sides\s+allows\s+at\s+most\s+7\b/i.test(t.text))
  )
  if (koreCoffeeLimitTurn) {
    const custCoffeeTurn = turns.find((t) => t.role === 'customer' && /\b(?:cremas?|az[uú]car|creamers?|sugars?)\b/i.test(t.text))
    findings.push({
      storeId: null,
      sourceSessionId: sessionId,
      dedupeKey: 'rule:kore_no_coffee_sides_limit_rejection',
      sourceType,
      itemKind: 'learned_rule',
      status: 'auto_applied',
      appliesToChannels: 'drive_thru_only',
      questionOrTrigger: 'Cliente pide café con más de 7 cremas/azúcares sin cargo ("5 cremas y 5 azúcares")',
      questionOrTriggerEn: 'Customer orders Coffee with more than 7 free creamers/sugars ("5 creamers and 5 sugars")',
      customerQuote: sanitizeRuleText(custCoffeeTurn?.text || 'Cinco cremas y cinco azúcar', 240),
      koreQuote: sanitizeRuleText(koreCoffeeLimitTurn.text, 240),
      proposedRuleEs:
        'Cuando el cliente pide más de 7 cremas/azúcares sin cargo en su café (ej. 5 cremas y 5 azúcares, adentro o aparte), el motor registra el desglose exacto en notes y ajusta el grupo POS automáticamente: aceptar al 1.er intento y JAMÁS decir que el sistema solo permite 7 complementos.',
      proposedRuleEn:
        'When a customer requests more than 7 free creamers/sugars for Coffee (e.g., 5 creamers and 5 sugars, mixed in or on the side), the POS engine records the exact breakdown in notes and auto-scales the modifier group: accept on the 1st try and NEVER claim a 7-item system limit.',
      avgLatencyMs: avgLat
    })
  }

  // 2h) Doble bienvenida o asunción de género del cliente ("Bienvenida a Tacos Gavilan") tras el saludo inicial
  const koreTurnsOnly = turns.filter((t) => t.role === 'kore')
  const koreRepeatWelcomeTurn = koreTurnsOnly
    .slice(1)
    .find((t) => /\b(?:bienvenid[oa]s?\s+a\s+tacos|welcome\s+to\s+tacos|bienvenida)\b/i.test(t.text))
  if (koreRepeatWelcomeTurn) {
    findings.push({
      storeId: null,
      sourceSessionId: sessionId,
      dedupeKey: 'rule:kore_no_double_welcome_or_customer_gender',
      sourceType,
      itemKind: 'learned_rule',
      status: 'auto_applied',
      appliesToChannels: 'drive_thru_only',
      questionOrTrigger: 'Evitar repetir "Bienvenido/Bienvenida a Tacos Gavilan" o asumir género del cliente tras el saludo inicial',
      questionOrTriggerEn: 'Avoid repeating "Welcome to Tacos Gavilan" or assuming customer gender after the initial greeting',
      customerQuote: sanitizeRuleText(turns.find((t) => t.role === 'customer')?.text || 'Hola, buenas tardes.', 240),
      koreQuote: sanitizeRuleText(koreRepeatWelcomeTurn.text, 240),
      proposedRuleEs:
        'Tras el saludo inicial al llegar el auto, si el cliente dice "Hola, buenas tardes", responder directo ("¡Buenas tardes! ¿Qué le servimos hoy?") sin repetir "Bienvenido/a a Tacos Gavilan" y JAMÁS asumir el género del cliente diciendo "Bienvenida".',
      proposedRuleEn:
        'After the initial car-arrival greeting, if the customer says "Hello, good afternoon", reply directly without repeating "Welcome to Tacos Gavilan" and NEVER assume the customer\'s gender in Spanish.',
      avgLatencyMs: avgLat
    })
  }

  // 2i) Preguntar "¿combinarlos con otra carne?" en tacos individuales cuando NO se pidió Taco Plate
  const orderedTacoPlateInSession = turns.some(
    (t) => /\b(?:taco\s+plates?|taco\s+play|taco\s+bell|platos?\s+de\s+(?:tres|3)\s+tacos?)\b/i.test(t.text)
  )
  const koreIndividualTacosCombineTurn = !orderedTacoPlateInSession
    ? turns.find(
        (t) =>
          t.role === 'kore' &&
          /\btacos?\b[^.!?]{0,60}\b(?:combinarlos?\s+con\s+otra\s+carne|(?:combine|mix)(?:\s+them)?\s+with\s+(?:another|other|different)\s+meats?)\b/i.test(
            t.text
          )
      )
    : undefined
  if (koreIndividualTacosCombineTurn) {
    findings.push({
      storeId: null,
      sourceSessionId: sessionId,
      dedupeKey: 'rule:kore_individual_tacos_never_ask_combine',
      sourceType,
      itemKind: 'learned_rule',
      status: 'auto_applied',
      appliesToChannels: 'drive_thru_only',
      questionOrTrigger: 'Tacos individuales con carne dicha ("tres tacos de asada") se agregan directo sin preguntar combinación',
      questionOrTriggerEn: 'Individual tacos with specified meat ("three steak tacos") are added directly without asking to combine meats',
      customerQuote: sanitizeRuleText(
        turns.find((t) => t.role === 'customer' && /\btacos?\s+de\b/i.test(t.text))?.text || 'tres tacos de asada',
        240
      ),
      koreQuote: sanitizeRuleText(koreIndividualTacosCombineTurn.text, 240),
      proposedRuleEs:
        'Cuando el cliente pide tacos individuales especificando la carne (ej. "tres tacos de asada", NO Taco Plate), todos son de esa carne: agregarlos de inmediato sin preguntar si desea combinarlos con otra carne (esa pregunta aplica exclusivamente al Taco Plate).',
      proposedRuleEn:
        'When a customer orders individual tacos with a specified meat (e.g., "three asada tacos", NOT a Taco Plate), all of them use that meat: add them immediately and NEVER ask whether they want to combine with other meats (that applies only to Taco Plate).',
      avgLatencyMs: avgLat
    })
  }

  // 2c) Concordancia gramatical femenina de Kore en español (evitar "aquí sigo listo" / "estoy listo")
  const koreMasculineSelfTurn = turns.find(
    (t) => t.role === 'kore' && /\b(?:aqu[ií]\s+sigo\s+listo|estoy\s+listo|quedo\s+atento)\b/i.test(t.text)
  )
  if (koreMasculineSelfTurn) {
    findings.push({
      storeId: null,
      sourceSessionId: sessionId,
      dedupeKey: 'rule:kore_spanish_feminine_agreement',
      sourceType,
      itemKind: 'learned_rule',
      status: 'auto_applied',
      appliesToChannels: 'both',
      questionOrTrigger: 'Concordancia gramatical femenina de Kore en español ("lista" / "atenta", nunca "listo")',
      questionOrTriggerEn: 'Kore female grammatical agreement in Spanish ("lista" / "atenta", never masculine "listo")',
      customerQuote: sanitizeRuleText(
        turns.find((t) => t.role === 'customer' && /\b(?:voz\s+de\s+mujer|listo)\b/i.test(t.text))?.text || 'Ahi voy, espérame, estoy pensando.',
        240
      ),
      koreQuote: sanitizeRuleText(koreMasculineSelfTurn.text, 240),
      proposedRuleEs:
        'Kore tiene voz e identidad femenina: al referirse a sí misma en español debe usar SIEMPRE adjetivos femeninos ("aquí quedo lista", "estoy lista", "atenta", "segura"; jamás "listo" ni "atento") y fórmulas neutras para el cliente ("tómese su tiempo", "cuando guste").',
      proposedRuleEn:
        'Kore has a female voice and identity: when referring to herself in Spanish she must ALWAYS use feminine adjectives ("aquí quedo lista", "estoy lista", "atenta", "segura"; never masculine "listo" or "atento") and polite neutral phrasing for the customer ("tómese su tiempo", "cuando guste").',
      avgLatencyMs: avgLat
    })
  }

  // 2b) Error real de ingredientes: decir que el Sope lleva lechuga por defecto cuando el cliente NO pidió lechuga
  const customerExplicitlyMentionedLettuce = turns.some(
    (u) => u.role === 'customer' && /\b(lechugas?|lettuce)\b/i.test(String(u.text || ''))
  )
  const koreSopeLettuceTurn = !customerExplicitlyMentionedLettuce
    ? turns.find(
        (t) =>
          t.role === 'kore' &&
          /\b(lechuga|lettuce)\b/i.test(t.text) &&
          !/\b(?:no\s+lleva|sin\s+lechuga|no\s+lettuce|without\s+lettuce|tortas?)\b/i.test(t.text) &&
          turns.some((u) => /\bsopes?\b/i.test(u.text))
      )
    : undefined
  if (koreSopeLettuceTurn) {
    findings.push({
      storeId: null,
      sourceSessionId: sessionId,
      dedupeKey: 'rule:sope_official_recipe_no_lettuce',
      sourceType,
      itemKind: 'learned_rule',
      status: 'auto_applied',
      appliesToChannels: 'both',
      questionOrTrigger: 'Cliente pregunta qué lleva el Sope (sin lechuga de receta base, cortesía $0.00 si la piden)',
      questionOrTriggerEn: 'Customer asks what comes on the Sope (no lettuce by base recipe, complimentary $0.00 on request)',
      customerQuote: sanitizeRuleText(
        turns.find((t) => t.role === 'customer' && /\bsopes?\b/i.test(t.text))?.text || '¿Qué lleva el sope?',
        240
      ),
      koreQuote: sanitizeRuleText(koreSopeLettuceTurn.text, 240),
      proposedRuleEs: OFFICIAL_SOPE_COURTESY_LETTUCE_RULE_ES,
      proposedRuleEn: OFFICIAL_SOPE_COURTESY_LETTUCE_RULE_EN,
      avgLatencyMs: avgLat
    })
  }

  // 2j) Regla dueño 2026-12-11 (ampliada 2026-12-14): Kore leyó el total en dólares de oficio SIN que el cliente lo preguntara
  // (Si el cliente SÍ preguntó el costo o total de su orden, Kore DEBE dárselo con impuesto estimado y NO cuenta como infracción).
  const customerAskedTotal = turns.some(
    (t) => t.role === 'customer' && customerAskedOrderTotal(String(t.text || ''))
  )
  const koreSpokeTotalTurn = !customerAskedTotal
    ? turns.find(
        (t) =>
          t.role === 'kore' &&
          /\b(?:su\s+total\s+(?:estimado\s+(?:con\s+impuesto\s+)?)?(?:es|ser[ií]a)|el\s+total\s+(?:es|ser[ií]a)|your\s+(?:estimated\s+)?total\s+(?:with\s+tax\s+)?(?:is|comes\s+to)|that(?:'ll|\s+will)?\s+be)\s+(?:de\s+)?(?:\$\d|\d+\s+d[oó]lares)/i.test(
            String(t.text || '')
          )
      )
    : undefined
  if (koreSpokeTotalTurn) {
    findings.push({
      storeId: null,
      sourceSessionId: sessionId,
      dedupeKey: 'rule:dt_agile_no_spoken_total_for_now',
      sourceType,
      itemKind: 'learned_rule',
      status: 'auto_applied',
      appliesToChannels: 'drive_thru_only',
      questionOrTrigger: 'Cierre ágil en Drive-Thru sin leer el total de oficio (darlo solo si el cliente lo pide)',
      questionOrTriggerEn: 'Agile Drive-Thru closing without unsolicited total (give estimated total whenever customer asks)',
      customerQuote: sanitizeRuleText(turns.find((t) => t.role === 'customer')?.text || '', 220) || null,
      koreQuote: sanitizeRuleText(koreSpokeTotalTurn.text, 240),
      proposedRuleEs:
        'VELOCIDAD EN DRIVE-THRU + COSTO BAJO SOLICITUD: Sé muy ágil y no retengas al cliente en el poste. Toma sus platillos directo, pregunta breve "¿Algo más?" / "¿Sería todo?", y al cerrar haz una confirmación ágil y clara (sin recitación robótica eterna) preguntando si está correcta su orden; PROHIBIDO decir "pase a la ventanilla" antes de que el cliente confirme y ejecutes end_session (solo al llamar end_session despide con "¡Perfecto, pase a la ventanilla por favor!"). NO leas el total en dólares de oficio; EXCEPTO si el cliente pregunta el costo, precio o total ("¿Cuánto va a ser?", "¿Cuánto es?", "¿Cuál es el total?"), caso en el cual SÍ das de inmediato el total estimado exacto con impuestos en USD vía get_order / spoken_total_es sin desviarlo a ventanilla.',
      proposedRuleEn:
        'DRIVE-THRU SPEED + TOTAL ON REQUEST: Stay brisk and never delay customers at the speaker post. Take items directly, ask briefly "Anything else?", and when closing give an agile, clear confirmation (without endless robotic recitation) asking if their order is correct; NEVER say "pull forward to the window" before the customer confirms and you call end_session (only upon end_session send them off with "Perfect, please pull forward to the window!"). Do NOT read the dollar total unsolicited; EXCEPT if the customer asks for the cost, price, or total ("How much is it?", "What\'s my total?"), in which case ALWAYS give their exact estimated total with tax in USD immediately via get_order / spoken_total_en without deflecting to the window.',
      avgLatencyMs: avgLat
    })
  }

  // 2k) Verdura y salsa SIEMPRE aparte por defecto: detectar si Kore afirma que vienen adentro por defecto
  const koreVerduraInsideDefaultTurn = turns.find(
    (t) =>
      t.role === 'kore' &&
      /\b(?:llevan?|vienen?|incluyen?|comes?\s+with)\b[^.!?]{0,60}\b(?:cebolla\s+y\s+cilantro|cilantro\s+y\s+cebolla|verdura|salsa)\b[^.!?]{0,30}\b(?:adentro|inside|por\s+defecto|by\s+default)\b/i.test(
        String(t.text || '')
      ) &&
      !/\b(?:no\s+(?:llevan?|vienen?|incluyen?)|siempre\s+(?:van\s+)?aparte|always\s+on\s+the\s+side|never\s+inside)\b/i.test(
        String(t.text || '')
      )
  )
  if (koreVerduraInsideDefaultTurn) {
    findings.push({
      storeId: null,
      sourceSessionId: sessionId,
      dedupeKey: 'rule:official_never_assume_drink_size_and_ask_condiments',
      sourceType,
      itemKind: 'learned_rule',
      status: 'auto_applied',
      appliesToChannels: 'drive_thru_only',
      questionOrTrigger: 'Verdura (cebolla y cilantro) y salsas SIEMPRE aparte por defecto + nunca asumir tamaño Mediana en bebidas',
      questionOrTriggerEn: 'Onion/cilantro and salsas ALWAYS on the side by default + never assume Medium size on drinks',
      customerQuote: sanitizeRuleText(turns.find((t) => t.role === 'customer')?.text || '', 220) || null,
      koreQuote: sanitizeRuleText(koreVerduraInsideDefaultTurn.text, 240),
      proposedRuleEs:
        'En Tacos Gavilan NINGÚN platillo lleva verdura (cebolla y cilantro) ni salsas adentro por defecto: SIEMPRE van aparte ($0.00) y SOLO adentro si el cliente lo pide explícitamente. Nunca asumas tamaño Mediana en aguas frescas o sodas de fuente sin preguntar.',
      proposedRuleEn:
        'At Tacos Gavilan NO dish includes onion/cilantro or salsas inside by default: they ALWAYS go on the side ($0.00) and inside ONLY when explicitly requested. Never assume Medium size on aguas frescas or fountain sodas without asking.',
      avgLatencyMs: avgLat
    })
  }

  // 2l) Ítems descontinuados o inexistentes (Tripa, Dr Pepper, Pepsi, Churros) aceptados/ofrecidos por error
  const koreUnavailableAcceptedTurn = turns.find(
    (t) =>
      t.role === 'kore' &&
      /\b(?:agregu[eé]|agrego|agregado|anot[eé]|anoto|added|we\s+(?:have|carry|serve)|s[ií]\s+(?:tenemos|manejamos|vendemos))\b[^.!?]{0,50}\b(?:tripas?|dr\.?\s*pepper|pepsi|churros?)\b/i.test(
        String(t.text || '')
      ) &&
      !/\b(?:no\s+(?:tenemos|manejamos|vendemos|servimos|contamos)|ya\s+no\s+(?:manejamos|tenemos)|don'?t\s+(?:carry|have|serve)|no\s+longer\s+carry)\b/i.test(
        String(t.text || '')
      )
  )
  if (koreUnavailableAcceptedTurn) {
    findings.push({
      storeId: null,
      sourceSessionId: sessionId,
      dedupeKey: 'rule:kore_no_unavailable_menu_items',
      sourceType,
      itemKind: 'learned_rule',
      status: 'auto_applied',
      appliesToChannels: 'both',
      questionOrTrigger: 'Prohibido aceptar u ofrecer Tripa, Dr Pepper, Pepsi o Churros en Tacos Gavilan',
      questionOrTriggerEn: 'Never accept or offer Tripa, Dr Pepper, Pepsi, or Churros at Tacos Gavilan',
      customerQuote: sanitizeRuleText(
        turns.find((t) => t.role === 'customer' && /\b(?:tripas?|dr\.?\s*pepper|pepsi|churros?)\b/i.test(t.text))?.text || '',
        220
      ) || null,
      koreQuote: sanitizeRuleText(koreUnavailableAcceptedTurn.text, 240),
      proposedRuleEs:
        'En Tacos Gavilan NO vendemos Tripa (descontinuada), Dr Pepper, Pepsi, Churros ni pasteles de cumpleaños: acláralo con amabilidad en 1 frase corta y ofrece alternativas reales (Coca-Cola/Sprite/Fanta/aguas frescas, Flan/Cheesecake, o nuestras 8 carnes activas).',
      proposedRuleEn:
        'At Tacos Gavilan we do NOT carry Tripa (discontinued), Dr Pepper, Pepsi, Churros, or birthday cakes: politely clarify in 1 short sentence and offer real menu alternatives (Coke/Sprite/Fanta/aguas frescas, Flan/Cheesecake, or our 8 active meats).',
      avgLatencyMs: avgLat
    })
  }

  // 2m) Champurrado / Café de Olla son 16 oz directo: detectar si Kore pregunta tamaño (chico/mediano/grande)
  const koreHotDrinkSizeTurn = turns.find(
    (t) =>
      t.role === 'kore' &&
      /\b(?:champurrado|caf[eé]\s+de\s+(?:la\s+)?olla)\b/i.test(String(t.text || '')) &&
      /\b(?:qu[eé]\s+tama[nñ]o|mediano\s+o\s+grande|chico\s+o\s+grande|what\s+size|medium\s+or\s+large|small\s+or\s+large)\b/i.test(
        String(t.text || '')
      ) &&
      !/\b(?:96\s*oz|caja|box|olla\s+para\s+llevar)\b/i.test(String(t.text || ''))
  )
  if (koreHotDrinkSizeTurn) {
    findings.push({
      storeId: null,
      sourceSessionId: sessionId,
      dedupeKey: 'rule:official_cafe_de_olla_and_regular_coffee',
      sourceType,
      itemKind: 'learned_rule',
      status: 'auto_applied',
      appliesToChannels: 'both',
      questionOrTrigger: 'Champurrado y Café de Olla son 16 oz directo (nunca preguntar tamaño mediano/grande)',
      questionOrTriggerEn: 'Champurrado and Café de Olla are 16 oz direct (never ask medium/large size)',
      customerQuote: sanitizeRuleText(
        turns.find((t) => t.role === 'customer' && /\b(?:champurrado|caf[eé])\b/i.test(t.text))?.text || '',
        220
      ) || null,
      koreQuote: sanitizeRuleText(koreHotDrinkSizeTurn.text, 240),
      proposedRuleEs:
        'Champurrado y Café de Olla individuales se agregan directo en vaso único de 16 oz (aunque digan chico, mediano o grande); jamás preguntes tamaño. Solo usa la Caja/Olla de 96 oz (6 vasos) si piden explícitamente caja, box, olla, galón o 96 oz.',
      proposedRuleEn:
        'Individual Champurrado and Café de Olla are added directly as a single 16 oz cup (even if the customer says small, medium, or large); never ask size. Only use the 96 oz To-Go Box (6 cups) when explicitly asked for a box, pot/olla, gallon, or 96 oz.',
      avgLatencyMs: avgLat
    })
  }

  // 3) Frases ambiguas de micrófono / posibles colisiones STT al responder preguntas de Kore (ej. "Quiero dos nada" por "dos de asada")
  for (let i = 0; i < turns.length; i++) {
    const cur = turns[i]
    if (cur.role !== 'customer') continue
    const txt = cur.text.trim()
    if (/\b(?:quiero|dame|deme|ponme)\s+(?:un|una|uno|dos|tres|cuatro|\d+)\s+nada\b/i.test(txt)) {
      const prevKore = turns.slice(0, i).reverse().find((t) => t.role === 'kore')
      const nextKore = turns.slice(i + 1).find((t) => t.role === 'kore')
      findings.push({
        storeId,
        sourceSessionId: sessionId,
        dedupeKey: `doubt:stt_collision_dos_nada:${shortHash(txt)}`,
        sourceType,
        itemKind: 'doubt_for_owner',
        status: 'needs_owner_input',
        appliesToChannels: 'both',
        questionOrTrigger: 'Audio ambiguo en micrófono al elegir carne ("Quiero dos nada" — posible colisión STT con "dos de asada")',
        questionOrTriggerEn: 'Ambiguous microphone audio when choosing meat ("Quiero dos nada" — likely STT collision with "dos de asada")',
        customerQuote: sanitizeRuleText(txt, 240),
        koreQuote: sanitizeRuleText(nextKore?.text || prevKore?.text || '', 240),
        proposedRuleEs:
          'Si el micrófono transcribe "dos nada" / "tres nada" cuando se pregunta la carne, confirmar en frase corta "¿Dos de asada, regulares o super?" antes de agregar al ticket.',
        proposedRuleEn:
          'If the microphone transcribes "dos nada" / "tres nada" while asking for meat, confirm briefly "Two carne asada, regular or super?" before adding to the ticket.',
        avgLatencyMs: avgLat
      })
    }
  }

  // 4) Preguntas del cliente en sesiones abandonadas o con errores de herramienta no resueltos
  const toolErrorTurn = turns.find((t) => t.role === 'tool' && /\b(error|not on this store|invalid|no_results)\b/i.test(t.text))
  if (toolErrorTurn) {
    const lastCust = [...turns].reverse().find((t) => t.role === 'customer' && FOOD_OR_DT_WORDS_RE.test(t.text))
    findings.push({
      storeId,
      sourceSessionId: sessionId,
      dedupeKey: `doubt:tool_rejection:${shortHash(toolErrorTurn.text)}`,
      sourceType,
      itemKind: 'doubt_for_owner',
      status: 'needs_owner_input',
      appliesToChannels: 'both',
      questionOrTrigger: `Solicitud rechazada por el motor de menú: ${sanitizeRuleText(toolErrorTurn.text, 120)}`,
      questionOrTriggerEn: `Request rejected by menu engine: ${sanitizeRuleText(toolErrorTurn.text, 120, 'en')}`,
      customerQuote: lastCust ? sanitizeRuleText(lastCust.text, 240) : null,
      koreQuote: sanitizeRuleText(toolErrorTurn.text, 240),
      proposedRuleEs: 'Definir qué alternativa oficial del menú debe ofrecer Kore cuando un cliente pida esta combinación.',
      proposedRuleEn: 'Define which official menu alternative Kore should offer when a customer requests this combination.',
      avgLatencyMs: avgLat
    })
  }

  return findings
}

/**
 * Construye de forma determinista un hallazgo prioritario cuando la cajera abrió su línea `A1` del headset
 * (`role === 'cashier'` en `transcript` o `order_json.cashierIntervention?.triggered === true`), capturando
 * exactamente qué pidió el cliente antes de la intervención y cómo lo resolvió la cajera en la bocina exterior.
 */
export function buildDeterministicCashierInterventionFinding(
  session: any,
  sourceType: KoreLearningSourceType = 'auto_analysis'
): CandidateFinding | null {
  const turns: Array<{ role: string; text: string }> = Array.isArray(session?.transcript) ? session.transcript : []
  const cashierTurns = turns.filter((t) => t?.role === 'cashier' && String(t.text || '').trim().length > 0)
  const ciMeta = session?.order_json?.cashierIntervention
  const triggeredMeta = Boolean(ciMeta && typeof ciMeta === 'object' && ciMeta.triggered === true)
  if (cashierTurns.length === 0 && !triggeredMeta) return null

  const sessionId = String(session.id)
  const storeId = Number.isInteger(Number(session.store_id)) ? Number(session.store_id) : null
  const avgLat = Number.isFinite(Number(session.avg_latency_ms)) ? Number(session.avg_latency_ms) : null
  const firstCashierIdx = turns.findIndex((t) => t?.role === 'cashier' && String(t.text || '').trim().length > 0)
  const sliceEnd = firstCashierIdx >= 0 ? firstCashierIdx : turns.length

  const priorCustomerTurns = turns
    .slice(0, sliceEnd)
    .filter((t) => t?.role === 'customer' && String(t.text || '').trim().length > 0)
  const lastCustomerBefore =
    priorCustomerTurns[priorCustomerTurns.length - 1]?.text ||
    [...turns].reverse().find((t) => t?.role === 'customer' && String(t.text || '').trim().length > 0)?.text ||
    ''
  const priorKoreTurn = turns
    .slice(0, sliceEnd)
    .reverse()
    .find((t) => t?.role === 'kore' && String(t.text || '').trim().length > 0)

  const cashierJoinedRaw = cashierTurns.map((t) => String(t.text || '').trim()).filter(Boolean).join(' / ')
  const cleanCust = sanitizeRuleText(lastCustomerBefore, 240)
  const cleanCashier = sanitizeRuleText(cashierJoinedRaw, 240)
  const triggerSrc = String(ciMeta?.triggerSource || (cashierTurns.length > 0 ? 'verbal_cue' : 'manual_button'))

  const fpSeed = normalizeQuestionFingerprint(cleanCust || cleanCashier || sessionId)
  const dedupeKey = `cashier_takeover:${shortHash(fpSeed || sessionId)}`

  const questionOrTrigger = cleanCust
    ? `Intervención de cajera en Headset (${triggerSrc}): "${cleanCust.slice(0, 125)}"`
    : `Intervención de cajera en Headset (${triggerSrc}) durante atención en Drive-Thru`
  const questionOrTriggerEn = cleanCust
    ? `Cashier Headset takeover (${triggerSrc}): "${cleanCust.slice(0, 125)}"`
    : `Cashier Headset takeover (${triggerSrc}) during Drive-Thru order`

  const koreQuoteParts: string[] = []
  if (cleanCashier) koreQuoteParts.push(`[Cajera Headset A1]: ${cleanCashier}`)
  else if (priorKoreTurn?.text) koreQuoteParts.push(sanitizeRuleText(priorKoreTurn.text, 220))
  const koreQuote = sanitizeRuleText(koreQuoteParts.join(' | '), 260) || null

  const hasCashierResolution = cleanCashier.length >= 6
  const proposedRuleEs = hasCashierResolution
    ? sanitizeRuleText(
        `Cuando el cliente plantee "${cleanCust || 'esta situación especial'}", aplicar el criterio dado por caja en Tacos Gavilan: ${cleanCashier}`,
        380
      )
    : 'Definir la respuesta oficial que Kore debe dar en Tacos Gavilan para evitar que la cajera tenga que intervenir por headset.'
  const proposedRuleEn = hasCashierResolution
    ? sanitizeRuleText(
        `When a customer asks "${cleanCust || 'this special case'}", apply the Tacos Gavilan cashier's resolution: ${cleanCashier}`,
        380,
        'en'
      )
    : 'Define the official Tacos Gavilan response Kore should give so the cashier does not need to take over on the headset.'

  return {
    storeId,
    sourceSessionId: sessionId,
    dedupeKey,
    sourceType,
    itemKind: hasCashierResolution ? 'learned_rule' : 'doubt_for_owner',
    status: 'needs_owner_input',
    appliesToChannels: inferAppliesToChannels({
      questionOrTrigger,
      proposedRuleEs,
      proposedRuleEn,
      customerQuote: cleanCust,
      dedupeKey,
      itemKind: hasCashierResolution ? 'learned_rule' : 'doubt_for_owner'
    }),
    questionOrTrigger,
    questionOrTriggerEn,
    customerQuote: cleanCust || null,
    koreQuote,
    proposedRuleEs,
    proposedRuleEn,
    avgLatencyMs: avgLat
  }
}

/**
 * Extrae hallazgos forenses de una llamada telefónica terminada (`phone_calls`), analizando tanto `unanswered_question`
 * como el `transcript` JSONB (respuestas "no cuento con información", correcciones del cliente, fricciones de menú/recados).
 * Deduplica dentro de la misma llamada por `dedupeKey` para que un `phone_calls.id` jamás sume más de +1.
 */
export function extractPhoneCallFindings(call: any): CandidateFinding[] {
  const callId = String(call.id)
  const storeId = Number.isInteger(Number(call.store_id)) ? Number(call.store_id) : null
  const turns: Array<{ role: string; text: string; toolName?: string }> = Array.isArray(call.transcript)
    ? call.transcript
    : []
  const summaryText = String(call.summary || '')

  // Omitir corridas sintéticas del benchmark de velocidad telefónica de otros módulos
  const rawBlob = `${summaryText} ${turns.map((t) => String(t.text || '')).join(' ')}`
  if (/\b(?:TEST_SMOKE_\w+|SMOKE_TEST_\w+)\b/i.test(rawBlob)) {
    return []
  }

  const out: CandidateFinding[] = []
  const seenKeys = new Set<string>()
  const pushUnique = (f: CandidateFinding) => {
    if (seenKeys.has(f.dedupeKey)) return
    seenKeys.add(f.dedupeKey)
    out.push(f)
  }

  // 1) Pregunta explícita marcada como `unanswered_question`
  const qText = sanitizeRuleText(call.unanswered_question, 220)
  if (qText.length >= 8) {
    const fp = normalizeQuestionFingerprint(qText)
    if (fp.length >= 6) {
      let assistantReply = ''
      for (let i = 0; i < turns.length; i++) {
        if (turns[i].role === 'user' && normalizeQuestionFingerprint(turns[i].text).includes(fp.slice(0, 18))) {
          const nextAssistant = turns.slice(i + 1).find((t) => t.role === 'assistant')
          if (nextAssistant?.text) assistantReply = nextAssistant.text
          break
        }
      }
      pushUnique({
        storeId,
        sourceSessionId: null,
        sourcePhoneCallId: callId,
        dedupeKey: `phone_q:${shortHash(fp)}`,
        sourceType: 'phone_call',
        itemKind: 'doubt_for_owner',
        status: 'needs_owner_input',
        appliesToChannels: 'both',
        questionOrTrigger: `Pregunta sin respuesta en llamada telefónica: ${qText}`,
        questionOrTriggerEn: `Unanswered question on phone call: ${qText}`,
        customerQuote: qText,
        koreQuote: sanitizeRuleText(assistantReply || summaryText, 240) || null,
        proposedRuleEs: 'Definir criterio oficial de respuesta para tanto teléfono como Drive-Thru.',
        proposedRuleEn: 'Define official response guideline for both phone and Drive-Thru.'
      })
    }
  }

  // 2) En transcript: asistente admite que no cuenta con información oficial sobre un tema real del restaurante
  const RESTAURANT_RELEVANT_QUESTION_RE =
    /\b(tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|charolas?|fiesta|party|paquetes?|aguas?|horchata|jamaica|pi[nñ]a|tamarindo|champurrado|caf[eé]|flan|cheesecake|postres?|pastel(?:es)?|cumplea[nñ]os|carnes?|asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas|queso|frijol|arroz|guacamole|crema|salsas?|condimentos?|lim[oó]n|cebolla|cilantro|tortillas?|gluten|vegan[oa]|vegetarian[oa]|alergia|precio|cu[aá]nto|cuesta|cobran|pago|efectivo|tarjeta|ebt|apple\s*pay|propina|descuento|convenio|escuela|militar|senior|estudiante|cup[oó]n|promoci[oó]n|horario|abren|cierran|abierto|cerrado|sucursal|tienda|direcci[oó]n|estacionamiento|parking|ba[nñ]o|comedor|mesa|silla|mascotas?|perros?|drive[\s-]*thru|ventana|pedido|orden|ticket|recibo|reembolso|doordash|uber|grubhub|repartidor|delivery|catering|evento|trabajo|empleo|vacante|gerente|manager)\b/i

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]
    if (t.role !== 'assistant') continue
    if (
      /\b(no\s+cuento\s+con\s+(?:esa\s+)?informaci[oó]n|no\s+tengo\s+(?:esa\s+|confirmada\s+)?informaci[oó]n|don'?t\s+have\s+(?:official\s+)?information)\b/i.test(
        String(t.text || '')
      )
    ) {
      const prevUser = turns
        .slice(0, i)
        .reverse()
        .find((u) => u.role === 'user' && String(u.text || '').trim().length >= 8)
      if (prevUser && RESTAURANT_RELEVANT_QUESTION_RE.test(String(prevUser.text || ''))) {
        const uQuote = sanitizeRuleText(prevUser.text, 220)
        const fp = normalizeQuestionFingerprint(uQuote)
        if (fp.length >= 6) {
          pushUnique({
            storeId,
            sourceSessionId: null,
            sourcePhoneCallId: callId,
            dedupeKey: `phone_q:${shortHash(fp)}`,
            sourceType: 'phone_call',
            itemKind: 'doubt_for_owner',
            status: 'needs_owner_input',
            appliesToChannels: 'both',
            questionOrTrigger: `Pregunta sin respuesta en llamada telefónica: ${uQuote}`,
            questionOrTriggerEn: `Unanswered question on phone call: ${uQuote}`,
            customerQuote: uQuote,
            koreQuote: sanitizeRuleText(t.text, 240),
            proposedRuleEs: 'Definir criterio oficial de respuesta para tanto teléfono como Drive-Thru.',
            proposedRuleEn: 'Define official response guideline for both phone and Drive-Thru.'
          })
        }
      }
    }
  }

  // 3) Fricción de cliente corrigiendo una asunción errónea o candado indebido de orden equivocada al pedir gerente
  const hasWrongOrderMention = turns.some(
    (t) =>
      t.role === 'user' &&
      /\b(mal|equivocad[oa]|incomplet[oa]|falt[oó]|err[oó]ne[oa]|wrong|missing|fr[ií][oa]|quemad[oa])\b/i.test(String(t.text || ''))
  )
  const wrongGateTool = turns.find(
    (t) => t.role === 'tool' && /missingOrderReviewFields/i.test(String(t.text || '')) && !hasWrongOrderMention
  )
  if (wrongGateTool) {
    const userReq = turns.find((t) => t.role === 'user' && /\b(manager|gerente|encargad[oa])\b/i.test(String(t.text || '')))
    const aiDemand = turns.find((t) => t.role === 'assistant' && /\b(n[uú]mero\s+de\s+ticket|receipt)\b/i.test(String(t.text || '')))
    pushUnique({
      storeId: null,
      sourceSessionId: null,
      sourcePhoneCallId: callId,
      dedupeKey: 'phone_friction:manager_request_without_wrong_order_ticket_gate',
      sourceType: 'phone_call',
      itemKind: 'doubt_for_owner',
      status: 'needs_owner_input',
      appliesToChannels: 'phone_only',
      questionOrTrigger:
        'Fricción detectada en llamada telefónica: cliente pidió hablar con el gerente sin reportar orden equivocada y se le exigió número de ticket',
      questionOrTriggerEn:
        'Phone call friction: caller asked to speak with the manager without reporting a wrong order and was asked for a ticket number',
      customerQuote: sanitizeRuleText(userReq?.text || 'Me gustaría hablar con el manager.', 220),
      koreQuote: sanitizeRuleText(aiDemand?.text || wrongGateTool.text, 240),
      proposedRuleEs:
        'Cuando el cliente pida hablar con el gerente por una consulta general o cotización (sin reportar orden equivocada/incompleta), pedir solo nombre, teléfono de 10 dígitos y motivo breve sin exigir número de ticket.',
      proposedRuleEn:
        'When a caller asks to speak with the manager for a general inquiry or quote (not reporting a wrong/incomplete order), ask only for name, 10-digit phone, and brief reason without requiring a ticket number.'
    })
  } else {
    for (let i = 0; i < turns.length; i++) {
      const cur = turns[i]
      if (cur.role !== 'user') continue
      if (
        /\b(pero\s+yo\s+no\s+(?:le\s+)?dije|no\s+ped[ií]\s+eso|eso\s+no\s+fue\s+lo\s+que\s+pregunt[eé]|me\s+pregunta\s+fue|mi\s+pregunta\s+(?:era|fue|es)|te\s+estoy\s+preguntando|genera\s+la\s+respuesta\s+que\s+no\s+existe|no\s+me\s+entendiste|that'?s\s+not\s+what\s+i\s+asked|you\s+misunderstood)\b/i.test(
          String(cur.text || '')
        )
      ) {
        const prevAi = turns.slice(0, i).reverse().find((a) => a.role === 'assistant')
        const uTxt = sanitizeRuleText(cur.text, 220)
        pushUnique({
          storeId,
          sourceSessionId: null,
          sourcePhoneCallId: callId,
          dedupeKey: `phone_friction:correction:${shortHash(normalizeQuestionFingerprint(prevAi?.text || uTxt))}`,
          sourceType: 'phone_call',
          itemKind: 'doubt_for_owner',
          status: 'needs_owner_input',
          appliesToChannels: 'both',
          questionOrTrigger: `Fricción detectada en llamada telefónica: corrección del cliente ("${uTxt.slice(0, 90)}")`,
          questionOrTriggerEn: `Phone call friction: caller correction ("${uTxt.slice(0, 90)}")`,
          customerQuote: uTxt,
          koreQuote: prevAi ? sanitizeRuleText(prevAi.text, 240) : null,
          proposedRuleEs: 'Revisar la respuesta anterior y definir el criterio exacto para teléfono y Drive-Thru.',
          proposedRuleEn: 'Review the prior response and define the exact guideline for both phone and Drive-Thru.'
        })
      }
    }
  }

  return out
}

async function extractLlmSessionDoubts(
  session: any,
  sourceType: KoreLearningSourceType,
  cashierFallback: CandidateFinding | null = null,
  maxTimeoutMs = 16_000
): Promise<CandidateFinding[]> {
  const turns: Array<{ role: string; text: string }> = Array.isArray(session.transcript) ? session.transcript : []
  const meaningfulCustomerTurns = turns.filter((t) => t.role === 'customer' && FOOD_OR_DT_WORDS_RE.test(t.text))
  if (!cashierFallback && (meaningfulCustomerTurns.length < 2 || session.outcome === 'confirmed')) return []

  try {
    const compactTranscript = turns
      .slice(0, 28)
      .map((t) => `${t.role.toUpperCase()}: ${String(t.text || '').slice(0, 200)}`)
      .join('\n')
    const prompt = cashierFallback
      ? [
          'Analiza esta sesión de Drive-Thru de Tacos Gavilan donde la CAJERA HUMANA abrió su línea de Headset (CASHIER) para resolver una situación especial o anómala.',
          'Identifica exactamente: (1) qué pidió o preguntó el cliente justo antes de que entrara la cajera, y (2) cómo lo resolvió/contestó la cajera en la bocina exterior.',
          'Usa estrictamente la marca "Tacos Gavilan" (jamás agregues "El"), precios solo en USD (jamás pesos) y Regular o Super en comida.',
          'Devuelve SOLO JSON {"items":[{"itemKind":"learned_rule","questionOrTrigger":"...","questionOrTriggerEn":"...","customerQuote":"...","koreQuote":"[Cajera Headset A1]: ...","proposedRuleEs":"...","proposedRuleEn":"..."}]} (usa "doubt_for_owner" si la cajera no dio un criterio reutilizable claro).',
          compactTranscript
        ].join('\n')
      : [
          'Analiza esta transcripción de simulación del Drive-Thru de Tacos Gavilan.',
          'Devuelve SOLO JSON {"items":[...]} (máximo 1 hallazgo nuevo, o [] si ya está cubierto por: (a) no decir tamaño en burritos, (b) ruido de TV de fondo, (c) colisión "Quiero dos nada").',
          'Solo reporta una duda genuina de negocio/menú donde el dueño deba definir cómo contestar.',
          'Formato de cada item: {"questionOrTrigger":"...","questionOrTriggerEn":"...","customerQuote":"...","koreQuote":"...","proposedRuleEs":"...","proposedRuleEn":"..."}',
          compactTranscript
        ].join('\n')

    const llmRes = await generateGeminiLearningJson<{ items?: any[] }>({
      models: GEMINI_REST_MODELS,
      prompt,
      maxOutputTokens: 2048,
      temperature: 0.1,
      timeoutMs: Math.min(16_000, Math.max(4_000, Math.trunc(maxTimeoutMs) || 16_000))
    })
    if (!llmRes?.data) return []

    const arr = Array.isArray(llmRes.data?.items) ? llmRes.data.items.slice(0, 1) : []
    const out: CandidateFinding[] = []
    for (const it of arr) {
      const trigger = sanitizeRuleText(it?.questionOrTrigger, 180)
      if (trigger.length < 10) continue
      if (
        /no\s+muestra\s+una\s+resoluci[oó]n|no\s+requiere\s+una\s+regla|does\s+not\s+show\s+a\s+complex\s+anomaly|no\s+new\s+rule\s+needed/i.test(
          trigger
        )
      ) {
        continue
      }
      if (
        !cashierFallback &&
        /tamañ|size|red bull|verstappen|checo|dos nada|gta|xbox|modders|youtube|capturadora|30 fps|ruido de fondo|background noise|me escuchas|can you hear me|sope.*lechuga|lechuga.*sope|voz de mujer|sigo listo|no me apresures|estoy pensando|olvidalo|never mind|hablar con el manager.*ventanilla/i.test(
          trigger
        )
      ) {
        continue
      }
      const rawKind = it?.itemKind === 'learned_rule' ? 'learned_rule' : cashierFallback?.itemKind || 'doubt_for_owner'
      const rawKoreQuote = sanitizeRuleText(it?.koreQuote, 240)
      const finalKoreQuote =
        cashierFallback && rawKoreQuote && !/cajera/i.test(rawKoreQuote)
          ? sanitizeRuleText(`[Cajera Headset A1]: ${rawKoreQuote}`, 260)
          : rawKoreQuote || cashierFallback?.koreQuote || null
      out.push({
        storeId: Number.isInteger(Number(session.store_id)) ? Number(session.store_id) : null,
        sourceSessionId: String(session.id),
        dedupeKey: cashierFallback ? cashierFallback.dedupeKey : `doubt:llm:${shortHash(trigger)}`,
        sourceType,
        itemKind: rawKind,
        status: 'needs_owner_input',
        appliesToChannels: cashierFallback ? cashierFallback.appliesToChannels : 'both',
        questionOrTrigger: trigger,
        questionOrTriggerEn:
          sanitizeRuleText(it?.questionOrTriggerEn, 180, 'en') || cashierFallback?.questionOrTriggerEn || trigger,
        customerQuote: sanitizeRuleText(it?.customerQuote, 240) || cashierFallback?.customerQuote || null,
        koreQuote: finalKoreQuote,
        proposedRuleEs: sanitizeRuleText(it?.proposedRuleEs, 380) || cashierFallback?.proposedRuleEs || null,
        proposedRuleEn: sanitizeRuleText(it?.proposedRuleEn, 380, 'en') || cashierFallback?.proposedRuleEn || null,
        avgLatencyMs: Number.isFinite(Number(session.avg_latency_ms)) ? Number(session.avg_latency_ms) : null
      })
    }
    return out
  } catch {
    return []
  }
}

async function upsertCandidateFinding(f: CandidateFinding): Promise<'inserted' | 'incremented' | 'skipped'> {
  const appliesToChannels: KoreAppliesToChannels = isValidAppliesToChannels(f.appliesToChannels)
    ? f.appliesToChannels
    : inferAppliesToChannels({
        questionOrTrigger: f.questionOrTrigger,
        proposedRuleEs: f.proposedRuleEs,
        proposedRuleEn: f.proposedRuleEn,
        customerQuote: f.customerQuote,
        dedupeKey: f.dedupeKey,
        itemKind: f.itemKind
      })

  // No contaminar Drive-Thru con dudas exclusivas de telefonía extraídas de phone_calls
  if (f.sourcePhoneCallId && appliesToChannels === 'phone_only') {
    return 'skipped'
  }
  // Nunca permitir que una regla auto-aprendida o sugerida niegue la lechuga de cortesía ($0.00) bajo pedido del cliente
  if (isRuleDenyingCourtesyLettuce(f.proposedRuleEs) || isRuleDenyingCourtesyLettuce(f.proposedRuleEn)) {
    return 'skipped'
  }

  let { data: existing } = await supabaseAdmin
    .from('dt_kore_learning_items')
    .select(SELECT_LEARNING_COLS)
    .eq('dedupe_key', f.dedupeKey)
    .maybeSingle()

  // Si phone-agent-learning ya sincronizó un gemelo para la misma llamada o huella, reutilizarlo sin duplicar
  if (!existing && f.sourcePhoneCallId && f.itemKind !== 'latency_insight') {
    const { data: sameCallRows } = await supabaseAdmin
      .from('dt_kore_learning_items')
      .select(SELECT_LEARNING_COLS)
      .eq('source_phone_call_id', f.sourcePhoneCallId)
      .neq('item_kind', 'latency_insight')
      .limit(5)
    if (sameCallRows && sameCallRows.length > 0) {
      existing = sameCallRows[0]
    }
  }

  const evidenceDelta = Math.max(1, Math.trunc(Number(f.evidenceCount) || 1))
  const mustRequireOwnerReview =
    f.dedupeKey.startsWith('cashier_takeover:') || f.dedupeKey.startsWith('shadow_distill:')
  let effectiveStatus: KoreLearningItemStatus = mustRequireOwnerReview ? 'needs_owner_input' : f.status
  let effectiveItemKind: KoreLearningItemKind = f.itemKind
  const projectedEvidenceCount = existing?.id
    ? Math.max(1, Number(existing.evidence_count || 1)) + evidenceDelta
    : evidenceDelta

  if (f.sourceType !== 'manual_owner' && f.sourceType !== 'manual' && existing?.status !== 'approved') {
    if (
      /no\s+muestra\s+una\s+resoluci[oó]n|no\s+requiere\s+una\s+regla|does\s+not\s+show\s+a\s+complex\s+anomaly/i.test(
        String(f.questionOrTrigger || '')
      )
    ) {
      return 'skipped'
    }
    const autopilot = evaluateLearningAutopilotDecision({
      ...f,
      appliesToChannels,
      evidenceCount: projectedEvidenceCount
    })
    if (autopilot.decision === 'reject') {
      return 'skipped'
    }
    if (!mustRequireOwnerReview && autopilot.decision === 'auto_apply' && effectiveStatus === 'needs_owner_input') {
      effectiveStatus = 'auto_applied'
      if (autopilot.promotedItemKind === 'learned_rule') {
        effectiveItemKind = 'learned_rule'
      }
    }
  }

  if (existing?.id) {
    if (existing.status === 'dismissed') {
      return 'skipped'
    }
    const nextEvidence = Math.max(1, Number(existing.evidence_count || 1)) + evidenceDelta
    const nextLat =
      f.avgLatencyMs !== null && f.avgLatencyMs !== undefined
        ? existing.avg_latency_ms !== null && existing.avg_latency_ms !== undefined
          ? Math.round((Number(existing.avg_latency_ms) + f.avgLatencyMs) / 2)
          : f.avgLatencyMs
        : existing.avg_latency_ms
    const promoteGlobal =
      existing.store_id !== null &&
      existing.store_id !== undefined &&
      (f.storeId === null || Number(existing.store_id) !== Number(f.storeId))
    const wasPromotedToAutoApplied = existing.status === 'needs_owner_input' && effectiveStatus === 'auto_applied'

    const updateFields: Record<string, any> = {
      evidence_count: nextEvidence,
      avg_latency_ms: nextLat,
      ...(wasPromotedToAutoApplied ? { status: 'auto_applied', item_kind: effectiveItemKind } : {}),
      updated_at: new Date().toISOString()
    }
    if (promoteGlobal) updateFields.store_id = null
    if (!existing.question_or_trigger_en && f.questionOrTriggerEn) {
      updateFields.question_or_trigger_en = f.questionOrTriggerEn
    }
    if (
      existing.item_kind === 'latency_insight' &&
      existing.status === 'auto_applied' &&
      !existing.owner_instruction
    ) {
      updateFields.question_or_trigger = f.questionOrTrigger
      updateFields.proposed_rule_es = f.proposedRuleEs
      updateFields.proposed_rule_en = f.proposedRuleEn
      if (f.customerQuote) updateFields.customer_quote = f.customerQuote
      if (f.koreQuote) updateFields.kore_quote = f.koreQuote
    }

    const { data: updExisting } = await supabaseAdmin
      .from('dt_kore_learning_items')
      .update(updateFields)
      .eq('id', existing.id)
      .select(SELECT_LEARNING_COLS)
      .maybeSingle()

    if (
      updExisting &&
      updExisting.item_kind !== 'latency_insight' &&
      (wasPromotedToAutoApplied || !updExisting.synced_phone_item_id) &&
      (updExisting.applies_to_channels === 'both' || updExisting.applies_to_channels === 'phone_only')
    ) {
      await syncLearningItemToPhoneKnowledgeBase(updExisting)
    }
    return 'incremented'
  }

  const { data: inserted, error } = await supabaseAdmin
    .from('dt_kore_learning_items')
    .insert({
      store_id: f.storeId,
      source_session_id: f.sourceSessionId,
      source_phone_call_id: f.sourcePhoneCallId ?? null,
      applies_to_channels: appliesToChannels,
      dedupe_key: f.dedupeKey,
      source_type: f.sourceType,
      item_kind: effectiveItemKind,
      status: effectiveStatus,
      question_or_trigger: f.questionOrTrigger,
      question_or_trigger_en: f.questionOrTriggerEn ?? null,
      customer_quote: f.customerQuote ?? null,
      kore_quote: f.koreQuote ?? null,
      proposed_rule_es: f.proposedRuleEs ?? null,
      proposed_rule_en: f.proposedRuleEn ?? null,
      evidence_count: evidenceDelta,
      avg_latency_ms: f.avgLatencyMs ?? null
    })
    .select(SELECT_LEARNING_COLS)
    .single()

  if (error || !inserted) return 'skipped'

  if (
    inserted.item_kind !== 'latency_insight' &&
    (appliesToChannels === 'both' || appliesToChannels === 'phone_only')
  ) {
    await syncLearningItemToPhoneKnowledgeBase(inserted)
  }

  return 'inserted'
}

/**
 * Analiza de forma idempotente las simulaciones pendientes de `dt_kore_sim_sessions` (`analyzed_at IS NULL`) y las
 * llamadas telefónicas terminadas pendientes de `phone_calls` (`kore_analyzed_at IS NULL`, `turns_count > 0`).
 */
export async function analyzeUnprocessedKoreSessions(opts?: {
  storeId?: number | null
  limit?: number
  includePhoneCalls?: boolean
  triggerSource?: KoreLearningSourceType
  deadlineMs?: number
}): Promise<{
  analyzedSessionsCount: number
  analyzedPhoneCallsCount: number
  insertedItems: number
  incrementedItems: number
  phoneInsightsAdded: number
  stoppedByDeadline?: boolean
}> {
  const limit = Math.min(50, Math.max(1, Math.trunc(Number(opts?.limit) || 25)))
  const sourceType: KoreLearningSourceType = opts?.triggerSource || 'dt_simulation'
  const deadlineMs =
    typeof opts?.deadlineMs === 'number' && Number.isFinite(opts.deadlineMs) ? opts.deadlineMs : null
  const hasTimeLeft = (minRemainingMs = 1_500): boolean =>
    deadlineMs === null || Date.now() + minRemainingMs < deadlineMs
  let stoppedByDeadline = false

  if (!hasTimeLeft(1_500)) {
    return {
      analyzedSessionsCount: 0,
      analyzedPhoneCallsCount: 0,
      insertedItems: 0,
      incrementedItems: 0,
      phoneInsightsAdded: 0,
      stoppedByDeadline: true
    }
  }

  // 0) Sellar en lote acotado (<= 150 IDs) las sesiones pasivas shadow (`shadow-observer-*` y `*-shadow`)
  //    que se destilan en Fase 2 (`distillShadowCorpusInsights`), evitando que ahoguen la cola de sesiones
  //    en vivo de `kore-native-*` y `gemini-4-live` (`ci_small` safe: solo columna escalar `id`).
  let passiveShadowQ = supabaseAdmin
    .from('dt_kore_sim_sessions')
    .select('id')
    .is('analyzed_at', null)
    .or('model.like.shadow-observer-%,model.like.%-shadow')
    .order('created_at', { ascending: true })
    .limit(150)
  if (opts?.storeId && Number.isInteger(opts.storeId) && opts.storeId > 0) {
    passiveShadowQ = passiveShadowQ.eq('store_id', opts.storeId)
  }
  const { data: passiveShadowRows } = await passiveShadowQ
  if (passiveShadowRows && passiveShadowRows.length > 0) {
    const passiveIds = passiveShadowRows.map((r: any) => r.id).filter(Boolean)
    if (passiveIds.length > 0) {
      await supabaseAdmin
        .from('dt_kore_sim_sessions')
        .update({ analyzed_at: new Date().toISOString() })
        .in('id', passiveIds)
    }
  }

  // 1) Consultar sesiones EN VIVO pendientes (`kore-native-*`, `gemini-4-live`, etc.) priorizando las más recientes
  //    para capturar de inmediato intervenciones de cajera y dudas reales de `#6 LA Central` y futuras tiendas.
  let q = supabaseAdmin
    .from('dt_kore_sim_sessions')
    .select(
      'id, store_id, model, started_at, ended_at, duration_sec, lang, transcript, order_json, outcome, avg_latency_ms, p95_latency_ms, barge_in_count, session_kind, analyzed_at'
    )
    .is('analyzed_at', null)
    .not('model', 'like', 'shadow-observer-%')
    .not('model', 'like', '%-shadow')
    .order('created_at', { ascending: false })
    .limit(limit)

  if (opts?.storeId && Number.isInteger(opts.storeId) && opts.storeId > 0) {
    q = q.eq('store_id', opts.storeId)
  }

  const { data: sessions, error } = await q
  if (error) throw new Error(`Error consultando sesiones por analizar: ${error.message}`)

  let insertedItems = 0
  let incrementedItems = 0
  let analyzedSessionsCount = 0
  // Priorizar sesiones con intervención de cajera o fallo/abandono dentro del lote reciente
  const list = [...(sessions || [])].sort((a: any, b: any) => {
    const aPri = a?.order_json?.cashierIntervention?.triggered === true ? 2 : a?.outcome !== 'confirmed' ? 1 : 0
    const bPri = b?.order_json?.cashierIntervention?.triggered === true ? 2 : b?.outcome !== 'confirmed' ? 1 : 0
    return bPri - aPri
  })

  for (const s of list) {
    if (!hasTimeLeft(1_800)) {
      stoppedByDeadline = true
      break
    }
    // Blindaje adicional: las grabaciones pasivas reales del HME (`shadowMode: true`) o `*-shadow` NO son fallos de Kore
    const modelName = String((s as any)?.model || '')
    if (
      s?.order_json?.shadowMode === true ||
      s?.order_json?.source === 'live_hme_shadow' ||
      modelName.endsWith('-shadow') ||
      modelName.startsWith('shadow-observer-')
    ) {
      await supabaseAdmin
        .from('dt_kore_sim_sessions')
        .update({ analyzed_at: new Date().toISOString() })
        .eq('id', s.id)
      analyzedSessionsCount++
      continue
    }
    const det = extractDeterministicSessionFindings(s, sourceType)
    const cashierFallback = buildDeterministicCashierInterventionFinding(s, sourceType)
    let llm: CandidateFinding[] = []
    if (hasTimeLeft(5_500)) {
      const llmBudgetMs = deadlineMs !== null ? Math.min(16_000, Math.max(4_000, deadlineMs - Date.now() - 2_000)) : 16_000
      llm = await extractLlmSessionDoubts(s, sourceType, cashierFallback, llmBudgetMs)
    }
    const combinedFindings =
      cashierFallback && !llm.some((item) => item.dedupeKey === cashierFallback.dedupeKey)
        ? [...det, cashierFallback, ...llm]
        : [...det, ...llm]
    let sessionCompleted = true
    for (const f of combinedFindings) {
      if (!hasTimeLeft(1_200)) {
        stoppedByDeadline = true
        sessionCompleted = false
        break
      }
      const outcome = await upsertCandidateFinding(f)
      if (outcome === 'inserted') insertedItems++
      else if (outcome === 'incremented') incrementedItems++
    }
    if (!sessionCompleted) break
    await supabaseAdmin
      .from('dt_kore_sim_sessions')
      .update({ analyzed_at: new Date().toISOString() })
      .eq('id', s.id)
    analyzedSessionsCount++
  }

  let phoneInsightsAdded = 0
  let analyzedPhoneCallsCount = 0
  if (opts?.includePhoneCalls !== false && !stoppedByDeadline && hasTimeLeft(2_500)) {
    // Sellar en lote acotado (<=100 IDs) llamadas completadas de 0 turnos para evitar locks amplios en Postgres
    let zeroTurnsSelect = supabaseAdmin
      .from('phone_calls')
      .select('id')
      .is('kore_analyzed_at', null)
      .or('turns_count.is.null,turns_count.lte.0')
      .not('status', 'in', '("in_progress","in-progress","ringing","queued","initiated")')
      .order('started_at', { ascending: true })
      .limit(100)
    if (opts?.storeId && Number.isInteger(opts.storeId) && opts.storeId > 0) {
      zeroTurnsSelect = zeroTurnsSelect.eq('store_id', opts.storeId)
    }
    const { data: zeroTurnTargets } = await zeroTurnsSelect
    const zeroTurnIds = (zeroTurnTargets || []).map((r: any) => String(r.id)).filter(Boolean)
    if (zeroTurnIds.length > 0 && hasTimeLeft(1_200)) {
      await supabaseAdmin
        .from('phone_calls')
        .update({ kore_analyzed_at: new Date().toISOString() })
        .in('id', zeroTurnIds)
      analyzedPhoneCallsCount += zeroTurnIds.length
    }

    if (hasTimeLeft(2_200)) {
      const phoneBatchLimit = deadlineMs !== null ? Math.min(25, Math.max(10, limit)) : Math.max(40, limit)
      let pq = supabaseAdmin
        .from('phone_calls')
        .select('id, store_id, source, status, turns_count, unanswered_question, summary, transcript, started_at, ended_at, kore_analyzed_at')
        .is('kore_analyzed_at', null)
        .gt('turns_count', 0)
        .not('status', 'in', '("in_progress","in-progress","ringing","queued","initiated")')
        .order('started_at', { ascending: true })
        .limit(phoneBatchLimit)

      if (opts?.storeId && Number.isInteger(opts.storeId) && opts.storeId > 0) {
        pq = pq.eq('store_id', opts.storeId)
      }

      const { data: pRows } = await pq
      for (const pr of pRows || []) {
        if (!hasTimeLeft(1_800)) {
          stoppedByDeadline = true
          break
        }
        const callFindings = extractPhoneCallFindings(pr)
        let callCompleted = true
        for (const cf of callFindings) {
          if (!hasTimeLeft(1_200)) {
            stoppedByDeadline = true
            callCompleted = false
            break
          }
          const res = await upsertCandidateFinding(cf)
          if (res === 'inserted') {
            phoneInsightsAdded++
            insertedItems++
          } else if (res === 'incremented') {
            incrementedItems++
          }
        }
        if (!callCompleted) break
        await supabaseAdmin
          .from('phone_calls')
          .update({ kore_analyzed_at: new Date().toISOString() })
          .eq('id', (pr as any).id)
        analyzedPhoneCallsCount++
      }
    } else {
      stoppedByDeadline = true
    }
  } else if (opts?.includePhoneCalls !== false && !hasTimeLeft(2_500)) {
    stoppedByDeadline = true
  }

  invalidateKoreLearnedRulesCache()
  invalidateKoreKnowledgeCache()
  return {
    analyzedSessionsCount,
    analyzedPhoneCallsCount,
    insertedItems,
    incrementedItems,
    phoneInsightsAdded,
    ...(stoppedByDeadline ? { stoppedByDeadline: true } : {})
  }
}

/** Lista los items de aprendizaje y estadísticas consolidadas para una sucursal (o globales si storeId es null). */
export async function getKoreLearningDashboard(storeId?: number | null): Promise<{
  items: KoreLearningItemDto[]
  stats: KoreLearningStats
}> {
  const validStoreId = storeId && Number.isInteger(storeId) && storeId > 0 ? Math.trunc(storeId) : null

  // Separar activos/pendientes de `dismissed` para que el historial descartado jamás oculte reglas vigentes
  let activeItemsQuery = supabaseAdmin
    .from('dt_kore_learning_items')
    .select(SELECT_LEARNING_COLS)
    .in('status', ['needs_owner_input', 'approved', 'auto_applied'])
    .order('status', { ascending: true })
    .order('evidence_count', { ascending: false })
    .order('updated_at', { ascending: false })
    .limit(150)

  let dismissedItemsQuery = supabaseAdmin
    .from('dt_kore_learning_items')
    .select(SELECT_LEARNING_COLS)
    .eq('status', 'dismissed')
    .order('updated_at', { ascending: false })
    .limit(50)

  let sessionsLatencyQuery = supabaseAdmin
    .from('dt_kore_sim_sessions')
    .select('id, avg_latency_ms')
    .not('avg_latency_ms', 'is', null)
    .order('created_at', { ascending: false })
    .limit(200)

  let analyzedCountQuery = supabaseAdmin
    .from('dt_kore_sim_sessions')
    .select('id', { count: 'exact', head: true })
    .not('analyzed_at', 'is', null)

  if (validStoreId) {
    activeItemsQuery = activeItemsQuery.or(`store_id.is.null,store_id.eq.${validStoreId}`)
    dismissedItemsQuery = dismissedItemsQuery.or(`store_id.is.null,store_id.eq.${validStoreId}`)
    sessionsLatencyQuery = sessionsLatencyQuery.eq('store_id', validStoreId)
    analyzedCountQuery = analyzedCountQuery.eq('store_id', validStoreId)
  }

  // Concurrencia acotada <= 2 (server-db-protection.md)
  const [{ data: activeRows, error: activeErr }, { data: dismissedRows, error: disErr }] = await Promise.all([
    activeItemsQuery,
    dismissedItemsQuery
  ])
  if (activeErr) throw new Error(`Error consultando items activos de aprendizaje: ${activeErr.message}`)
  if (disErr) throw new Error(`Error consultando historial descartado de aprendizaje: ${disErr.message}`)

  const [{ data: latRows, error: latErr }, { count: exactAnalyzedCount, error: cntErr }] = await Promise.all([
    sessionsLatencyQuery,
    analyzedCountQuery
  ])
  if (latErr) throw new Error(`Error consultando telemetría de sesiones: ${latErr.message}`)
  if (cntErr) throw new Error(`Error consultando conteo de sesiones analizadas: ${cntErr.message}`)

  const statusOrder: Record<KoreLearningItemStatus, number> = {
    needs_owner_input: 0,
    approved: 1,
    auto_applied: 2,
    dismissed: 3
  }
  const mergedRows = [...(activeRows || []), ...(dismissedRows || [])]
  const items = mergedRows
    .map(mapLearningRowToDto)
    .filter((i) => !(i.status === 'needs_owner_input' && i.appliesToChannels === 'phone_only'))
    .sort((a, b) => {
      const sa = statusOrder[a.status] ?? 9
      const sb = statusOrder[b.status] ?? 9
      if (sa !== sb) return sa - sb
      if (b.evidenceCount !== a.evidenceCount) return b.evidenceCount - a.evidenceCount
      return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
    })
  const pendingDoubts = items.filter((i) => i.status === 'needs_owner_input').length
  const activeRules = items.filter(
    (i) => (i.status === 'approved' || i.status === 'auto_applied') && i.itemKind !== 'latency_insight'
  ).length
  const syncedToPhoneCount = items.filter(
    (i) =>
      (i.status === 'approved' || i.status === 'auto_applied') &&
      i.itemKind !== 'latency_insight' &&
      (Boolean(i.syncedKbId) || Boolean(i.syncedPhoneItemId)) &&
      (i.appliesToChannels === 'both' || i.appliesToChannels === 'phone_only')
  ).length

  const latValues = (latRows || [])
    .map((s: any) => Number(s.avg_latency_ms))
    .filter((v: number) => Number.isFinite(v) && v > 0)
  const avgLatencyMs =
    latValues.length > 0 ? Math.round(latValues.reduce((a: number, b: number) => a + b, 0) / latValues.length) : null

  return {
    items,
    stats: {
      pendingDoubts,
      activeRules,
      analyzedSessions: Number(exactAnalyzedCount) || 0,
      avgLatencyMs,
      syncedToPhoneCount
    }
  }
}

// ============================================================================
// NIVEL 1 & NIVEL 2: HELPERS DE NORMALIZACIÓN SHADOW + DESTILACIÓN POR LOTES
// ============================================================================

export interface ShadowStructuredItemInput {
  item_name?: string
  quantity?: number
  modifiers?: string[]
  remove_modifiers?: string[]
  notes?: string
}

export interface NormalizedShadowOrderCandidate {
  item_name: string
  quantity: number
  modifiers?: string[]
  notes?: string
}

const REMOVE_MODIFIER_MAP: Array<[RegExp, string]> = [
  [/\b(?:arroz|rice)\b/i, 'No Rice'],
  [/\b(?:frijol(?:es)?|beans?)\b/i, 'No Beans'],
  [/\b(?:lechuga|lettuce)\b/i, 'No Lettuce'],
  [/\b(?:tomate|jitomate|tomato(?:es)?)\b/i, 'No Tomato'],
  [/\b(?:mayo(?:nesa|nnaise)?)\b/i, 'No Mayo'],
  [/\b(?:guacamole|guac|aguacate|avocado)\b/i, 'No Guacamole'],
  [/\b(?:crema|sour\s*cream)\b/i, 'No Sour Cream'],
  [/\b(?:queso|cheese)\b/i, 'No Cheese'],
  [/\b(?:cebolla|onions?)\b/i, 'No Onion'],
  [/\b(?:cilantro)\b/i, 'No Cilantro'],
]

function canonicalizeRemovalModifiers(raw: string): string[] {
  const cleaned = String(raw || '')
    .replace(/^\s*(?:no|sin|without)\s+/i, '')
    .trim()
  if (!cleaned) return []
  if (/\bverduras?\b/i.test(cleaned)) {
    return ['No Onion', 'No Cilantro']
  }
  const matched: string[] = []
  for (const [re, target] of REMOVE_MODIFIER_MAP) {
    if (re.test(cleaned) && !matched.includes(target)) matched.push(target)
  }
  if (matched.length > 0) return matched
  return [`No ${cleaned.charAt(0).toUpperCase()}${cleaned.slice(1)}`]
}

/**
 * Normaliza un platillo estructurado emitido por Gemini en `shadow-ingest` para cuadrar al 100% con
 * Toast POS (`applyKoreTool('add_items')`) sin perder exclusiones ni fallar por reglas vigentes:
 * - Champurrado / Café de Olla: 16 oz directo (sin Medium/Small/Large); 96 oz solo si caja/cajita/barrilito/box/olla/galón/galones/96oz.
 * - Cortesías: Frijol de la Olla / Vasito de Frijoles -> `Frijol de la Olla (Cortesía)`; Cebolla Asada -> `Cebolla Asada (Cortesía)`.
 * - Super Nachos: auto-agrega `Queso on the chips` si no especificaron queso aparte o sin queso.
 * - `remove_modifiers` y paréntesis descriptivos en `item_name` (ej. `(no beans)`, `(término medio, tortillas de harina)`) se promueven a `modifiers[]`.
 * - `partido por la mitad` / `cut in half` -> `Partido en Dos` (jamás `Half`); `extra/doble carne/asada` -> `Double Meat`.
 */
export function normalizeShadowStructuredItem(
  entry: ShadowStructuredItemInput
): NormalizedShadowOrderCandidate | null {
  let itemName = String(entry?.item_name || '')
    .replace(/\b(s[uú]per)(?=(?:burritos?|quesadillas?|mulitas?|nachos?|tortas?|tacos?|sopes?|platos?)\b)/gi, '$1 ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!itemName) return null

  const notesParts: string[] = []
  if (entry?.notes && String(entry.notes).trim()) {
    notesParts.push(String(entry.notes).trim().slice(0, 180))
  }

  // Extraer contenido entre paréntesis en item_name hacia modifiers[] (ej. "Chicken Burrito (no beans)",
  // "Huevos Rancheros (término medio, tortillas de harina)"), conservando (Cortesía) / (96oz) / (16oz).
  const extractedParenModifiers: string[] = []
  itemName = itemName
    .replace(/\(([^)]{1,90})\)/g, (full, inner) => {
      if (/^(?:cortes[ií]a|courtesy|96\s*oz|16\s*oz|22\s*oz|32\s*oz|20\s*oz)$/i.test(String(inner || '').trim())) {
        return full
      }
      const trimmedInner = String(inner || '').trim()
      if (trimmedInner) {
        for (const piece of trimmedInner.split(/[,;/]+/)) {
          const cleanPiece = piece.trim()
          if (cleanPiece) extractedParenModifiers.push(cleanPiece)
        }
      }
      return ''
    })
    .replace(/\s+/g, ' ')
    .trim()

  const normItem = itemName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()

  // Cortesías de frijol de la olla / cebolla asada (nunca cobrar Beans $2.49 ni Taco Frijol)
  if (
    /\b(?:frijol(?:es)?\s+de\s+(?:la\s+)?olla|vasito\s+de\s+frijol(?:es)?|frijol(?:es)?\s+(?:de\s+cortesia|gratis|suplementarios?)|cup\s+of\s+beans)\b/i.test(
      normItem
    )
  ) {
    itemName = 'Frijol de la Olla (Cortesía)'
  } else if (/\b(?:cebollas?\s+(?:asadas?|doradas?)|grilled\s+onions?)\b/i.test(normItem) && !/\b(?:taco|burrito|torta|mulita|quesadilla|sope|plato|nacho)\b/i.test(normItem)) {
    itemName = 'Cebolla Asada (Cortesía)'
  } else if (
    !/\b(?:taco|burrito|torta|mulita|quesadilla|sope|plato|plate|nacho|huevos?|papelito|sin|no|without)\b/i.test(normItem) &&
    /^(?:(?:un\s+)?(?:poquit[oa]|poc[oa]|pizca|vasito|orden|porcion|bolsita|side)\s+(?:de\s+|of\s+)?)?(?:con\s+|with\s+|extra\s+|some\s+|light\s+)?(?:lechugas?|lettuce)(?:\s+(?:aparte|on\s+(?:the\s+)?side|de\s+cortesia|cortesia|gratis|free))?$/i.test(
      normItem
    )
  ) {
    itemName = 'Lechuga aparte (Cortesía)'
  }

  // Champurrado & Café de Olla: 16 oz directo (jamás "Medium"/"Small"/"Large"); 96 oz si piden caja/cajita/barrilito/olla/galón/galones/térmico
  const isChampurrado = /\bchampurrad[oa]s?\b/i.test(normItem)
  const isCafeDeOlla = /\bcafes?\s+de\s+(?:la\s+)?olla\b|\bollas?\s+(?:de\s+)?cafes?\b/i.test(normItem)
  const hasCommon96BoxCue =
    /\b(?:96\s*(?:oz|onzas?)|96oz|box(?:es)?|cajas?|cajitas?|barrilitos?|barril(?:es)?|totes?|olla\s+para\s+llevar|ollas?\s+(?:de\s+)?(?:champurrad[oa]s?|cafes?)|to[\s-]*go\s+box(?:es)?|galon(?:es)?|gallons?|termic[oa]s?|6\s*vasos?|seis\s*vasos?)\b/i.test(
      normItem
    )
  const wants96Box = hasCommon96BoxCue || (isChampurrado && /\bollas?\b/i.test(normItem))
  if (isChampurrado) {
    itemName = wants96Box ? 'Champurrado To-Go Box (96oz)' : 'Champurrado'
  } else if (isCafeDeOlla) {
    itemName = wants96Box ? 'Cafe de Olla To-Go Box (96oz)' : 'Cafe de Olla'
  }

  // Detectar si el propio item_name traía "partido por la mitad" y sacarlo al modificador oficial
  let hasCutInHalf = false
  if (/\b(?:(?:partid[oa]s?|cortad[oa]s?|cortar(?:lo|la)?|partir(?:lo|la)?)\s+(?:(?:a|por)\s+(?:la\s+)?mitad|en\s+(?:dos|2))|cut\s+in\s+(?:half|two|2))\b/i.test(normItem)) {
    hasCutInHalf = true
    itemName = itemName
      .replace(/\b(?:(?:partid[oa]s?|cortad[oa]s?|cortar(?:lo|la)?|partir(?:lo|la)?)\s+(?:(?:a|por)\s+(?:la\s+)?mitad|en\s+(?:dos|2))|cut\s+in\s+(?:half|two|2))\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  const rawMods = [
    ...(Array.isArray(entry?.modifiers) ? entry.modifiers : []),
    ...extractedParenModifiers,
  ]
  const rawRemovals = Array.isArray(entry?.remove_modifiers) ? entry.remove_modifiers : []
  const modSet = new Set<string>()
  const modsOut: string[] = []
  const pushMod = (m: string) => {
    const clean = String(m || '').replace(/\s+/g, ' ').trim()
    if (!clean) return
    const key = clean.toLowerCase()
    if (modSet.has(key)) return
    modSet.add(key)
    modsOut.push(clean)
  }

  for (const rawMod of rawMods) {
    const m = String(rawMod || '').replace(/\s+/g, ' ').trim()
    if (!m) continue
    const mNorm = m
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
    // Nunca mandar tamaño espurio en Champurrado / Café de Olla
    if ((isChampurrado || isCafeDeOlla) && /^(?:small|medium|large|chico|chica|mediano|mediana|grande|regular)$/i.test(mNorm)) {
      continue
    }
    // "partido por la mitad" / "cortarlo por la mitad" / "cut in half" -> Partido en Dos (jamás Half)
    if (/\b(?:(?:partid[oa]s?|cortad[oa]s?|cortar(?:lo|la)?|partir(?:lo|la)?)\s+(?:(?:a|por)\s+(?:la\s+)?mitad|en\s+(?:dos|2))|cut\s+in\s+(?:half|two|2))\b/i.test(mNorm)) {
      pushMod('Partido en Dos')
      continue
    }
    // "extra asada" / "doble pastor" / "más carne" / "double protein" -> Double Meat
    if (
      /^(?:con\s+|with\s+)?(?:extra|doble|double|add|mas|more)\s+(?:de\s+)?(?:carne(?:\s+asada)?|meat|protein|asada|steak|beef|pastor|adobada|pollo|chicken|cabeza|lengua|tongue|buche|chorizo|carnitas|milanesa)$/i.test(
        mNorm
      )
    ) {
      pushMod('Double Meat')
      continue
    }
    // "sin X" dentro de modifiers -> "No <X>"
    if (/^(?:sin|without)\s+/i.test(mNorm)) {
      for (const rem of canonicalizeRemovalModifiers(m)) pushMod(rem)
      continue
    }
    // Lechuga explícita aparte o arriba/adentro de cortesía ($0.00)
    if (
      /^(?:(?:con|with|add|extra)\s+)?(?:(?:un\s+)?poquit[oa]\s+|poc[oa]\s+|mucha\s+|extra\s+|light\s+|some\s+)?(?:lechugas?|lettuce)\s+(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side)$/i.test(
        mNorm
      ) ||
      /^side\s+of\s+(?:lettuce|lechuga)$/i.test(mNorm)
    ) {
      pushMod('Lechuga aparte')
      continue
    }
    if (
      /^(?:(?:con|with|add|agregar?|ponle|echale|put)\s+)?(?:extra|mas|more|mucha|bastante|a\s+lot\s+of|lots\s+of)\s+(?:lechugas?|lettuce)(?:\s+(?:arriba|encima|on\s+top|adentro|por\s+dentro|dentro|inside))?$/i.test(
        mNorm
      )
    ) {
      pushMod('Extra lechuga')
      continue
    }
    if (
      /^(?:(?:con|with|add|agregar?|ponle|echale|put)\s+)?(?:(?:un\s+)?poquit[oa]|poc[oa]|pizca\s+de|light|easy|a?\s*little(?:\s+bit(?:\s+of)?)?)\s*(?:de\s+)?(?:lechugas?|lettuce)(?:\s+(?:arriba|encima|on\s+top|adentro|por\s+dentro|dentro|inside))?$/i.test(
        mNorm
      )
    ) {
      pushMod('Poca lechuga')
      continue
    }
    if (
      !/\b(?:torta|plato|vegetar|huevos?)\b/i.test(normItem) &&
      /^(?:(?:con|with|add|agregar?|ponle|echale|put)\s+)?(?:some\s+)?(?:lechugas?|lettuce)(?:\s+(?:arriba|encima|on\s+top|adentro|por\s+dentro|dentro|inside))?$/i.test(
        mNorm
      )
    ) {
      pushMod('Con Lechuga')
      continue
    }
    pushMod(m)
  }

  if (hasCutInHalf) {
    pushMod('Partido en Dos')
  }

  // Convertir remove_modifiers -> "No <X>" en modifiers[]
  for (const rawRem of rawRemovals) {
    for (const rem of canonicalizeRemovalModifiers(String(rawRem || ''))) pushMod(rem)
  }

  // Super Nachos: auto-aplicar Queso on the chips por defecto salvo que pidan Queso on the side o No Cheese
  if (/\bnachos?\b/i.test(normItem)) {
    const hasQuesoChoice = modsOut.some((m) =>
      /\b(?:queso\s+on\s+the\s+(?:chips|side)|queso\s+aparte|no\s+cheese|no\s+queso)\b/i.test(m)
    )
    if (!hasQuesoChoice) {
      pushMod('Queso on the chips')
    }
  }

  const qtyNum = Number(entry?.quantity)
  const quantity = Number.isFinite(qtyNum) && qtyNum >= 1 ? Math.min(30, Math.round(qtyNum)) : 1
  const mergedNotes = Array.from(new Set(notesParts.map((n) => n.trim()).filter(Boolean)))
    .join(' | ')
    .slice(0, 200)

  return {
    item_name: itemName,
    quantity,
    ...(modsOut.length > 0 ? { modifiers: modsOut.slice(0, 14) } : {}),
    ...(mergedNotes ? { notes: mergedNotes } : {})
  }
}

/** Extrae los nombres exactos de modificadores rechazados desde el mensaje `invalid_modifiers` de `applyKoreTool`. */
export function extractInvalidModifierNames(errorMessage: string): string[] {
  const msg = String(errorMessage || '')
  const out: string[] = []
  const re = /"([^"]{1,80})"\s+is\s+not\s+an\s+available\s+option/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(msg)) !== null) {
    const name = String(m[1] || '').trim()
    if (name && !out.includes(name)) out.push(name)
  }
  return out
}

const MULTI_CAR_GREETING_RE =
  /\b(?:welcome\s+to\s+tacos\s+gavilan|tacos\s+gavilan[,!.?\s]+(?:en\s+qu[eé]|c[oó]mo|may\s+i|how\s+can)|(?:hola|buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches)\b.{0,65}\b(?:ayudar|servir|tomar\s+su\s+orden|help\s+you|take\s+your\s+order)|may\s+i\s+take\s+your\s+order|how\s+can\s+i\s+help\s+you)\b/i
const MULTI_CAR_SENDOFF_RE =
  /\b(?:pase\s+a\s+la|avanza\s+a\s+la|pull\s+forward|go\s+ahead\s+to\s+the\s+window|next\s+window|siguiente\s+ventanilla|es\s+todo|that(?:'s|\s+will\s+be)\s+(?:it|all)|ser[ií]a\s+todo)\b/i

/** Detecta si un clip de audio shadow (~95 s) fusionó 2 vehículos distintos seguidos para no mezclar órdenes al destilar. */
export function detectMultiCarMerged(
  turns: Array<{ role?: string; text?: string }>,
  aiFlag?: boolean
): boolean {
  if (aiFlag === true) return true
  if (!Array.isArray(turns) || turns.length < 4) return false
  let firstGreetingIdx = -1
  let sawSendoffAfterGreeting = false
  for (let i = 0; i < turns.length; i++) {
    const role = String(turns[i]?.role || '').toLowerCase()
    const text = String(turns[i]?.text || '')
    if (role === 'cashier' && MULTI_CAR_GREETING_RE.test(text)) {
      if (firstGreetingIdx === -1) {
        firstGreetingIdx = i
      } else if (sawSendoffAfterGreeting && i - firstGreetingIdx >= 3) {
        return true
      }
    } else if (firstGreetingIdx >= 0 && MULTI_CAR_SENDOFF_RE.test(text)) {
      sawSendoffAfterGreeting = true
    }
  }
  return false
}

const TRIVIAL_SHADOW_SLANG_RE =
  /^(?:es\s+todo|ser[ií]a\s+todo|va\s+a\s+ser\s+todo|eso\s+es\s+todo|y\s+es\s+todo|that(?:'s|\s+is)\s+(?:it|all)|solamente|nom[aá]s|nada\s+m[aá]s|me\s+das?|dame|deme|me\s+puede\s+dar|me\s+pudiera\s+dar|me\s+das\s+este|puedo\s+agarrar|can\s+i\s+get|gracias|porfa|por\s+favor|thank\s+you|okay|ok|s[ií]|no|todo|aj[aá]|hola|buenas\s+(?:tardes|noches)|buenos\s+d[ií]as|una\s+coca|de\s+asada|de\s+cabeza|de\s+pastor|de\s+pollo|sin\s+lechuga|sin\s+tomate|no\s+tomate|sin\s+cebolla|sin\s+frijol(?:es)?|sin\s+arroz)$/i

export interface ShadowCorpusDistillationSummary {
  storeId: number
  scannedSessions: number
  multiCarSkipped: number
  pricedLinesTotal: number
  unmatchedEntriesTotal: number
  matchRatePct: number
  companionSessionsCount: number
  splitOrderSessionsCount: number
  qualifyingPatternsCount: number
  candidatesCreated: number
  candidatesIncremented: number
  cursorBefore: string | null
  cursorAfter: string | null
  llmSynthesized: boolean
  dryRun: boolean
}

/**
 * Nivel 2 de Aprendizaje Continuo Seguro sobre el Corpus Real HME (`shadow-observer-*`):
 * - Lee secuencialmente hasta `maxSessions` (`<= 180`, lotes de `60`, SIN cargar `transcript`) posteriores al cursor
 *   persistido en `insight:shadow_corpus_digest:store_<id>` para no saturar RAM en Supabase `ci_small`.
 * - Agrega estadísticamente por frecuencia real (`>= minRecurrence` carros distintos, default `3`) brechas POS
 *   (`unmatchedItems` / `unmatchedModifiers`), productos no manejados (`unavailableRequests`), y jerga real
 *   (`customerSlang` no trivial), excluyendo clips `multiCarMerged === true` de cruces ambiguos.
 * - Ejecuta como máximo **1 llamada consolidada** a Gemini 4 (`gemini-4-hydrogen -> gemini-4-neon`, `maxOutputTokens: 2048`)
 *   por corrida cuando hay patrones recurrentes nuevos; TODO candidato destilado nace estrictamente en
 *   `status = 'needs_owner_input'` y `applies_to_channels = 'drive_thru_only'` (CERO auto-aplicación ciega).
 * - Actualiza el digest de telemetría `insight:shadow_corpus_digest:store_<id>` (`item_kind = 'latency_insight'`,
 *   consume 0 de los 45 slots del prompt en vivo).
 */
export async function distillShadowCorpusInsights(opts?: {
  storeId?: number | null
  maxSessions?: number
  minRecurrence?: number
  deadlineMs?: number
  dryRun?: boolean
}): Promise<ShadowCorpusDistillationSummary> {
  const storeId = opts?.storeId && Number.isInteger(opts.storeId) && opts.storeId > 0 ? Math.trunc(opts.storeId) : 6
  const maxSessions = Math.min(180, Math.max(10, Math.trunc(Number(opts?.maxSessions) || 120)))
  const minRecurrence = Math.min(10, Math.max(2, Math.trunc(Number(opts?.minRecurrence) || 3)))
  const deadlineMs = opts?.deadlineMs ?? Date.now() + 30_000
  const dryRun = opts?.dryRun === true
  const digestKey = `insight:shadow_corpus_digest:store_${storeId}`

  // 1) Leer cursor persistido en el digest de telemetría
  const { data: digestRow } = await supabaseAdmin
    .from('dt_kore_learning_items')
    .select('id, kore_quote, evidence_count')
    .eq('dedupe_key', digestKey)
    .maybeSingle()

  let cursorBefore: string | null = null
  let prevTotalDistilled = 0
  if (digestRow?.kore_quote) {
    try {
      const meta = JSON.parse(String(digestRow.kore_quote))
      if (typeof meta?.cursorCreatedAt === 'string' && meta.cursorCreatedAt.length >= 10) {
        cursorBefore = meta.cursorCreatedAt
      }
      if (Number.isFinite(Number(meta?.totalDistilled))) {
        prevTotalDistilled = Math.max(0, Number(meta.totalDistilled))
      }
    } catch {
      cursorBefore = null
    }
  }

  // 2) Escanear sesiones shadow nuevas en páginas secuenciales <= 60 (SIN transcript JSONB)
  const scannedRows: Array<{
    id: string
    created_at: string
    lang: string | null
    outcome: string | null
    session_kind: string | null
    total_cents: number | null
    order_json: any
  }> = []

  // En el primer arranque sin cursor previo, comenzar desde las últimas 24 h para destilar de inmediato
  // los audios reales recientes (sin re-escanear clips históricos pre-pricing); a partir de ahí avanza estrictamente hacia adelante.
  let pageCursor = cursorBefore || new Date(Date.now() - 24 * 3600_000).toISOString()
  while (scannedRows.length < maxSessions && Date.now() < deadlineMs - 10_000) {
    const pageLimit = Math.min(60, maxSessions - scannedRows.length)
    let q = supabaseAdmin
      .from('dt_kore_sim_sessions')
      .select('id, created_at, lang, outcome, session_kind, total_cents, order_json')
      .eq('store_id', storeId)
      .like('model', 'shadow-observer-%')
      .order('created_at', { ascending: true })
      .limit(pageLimit)
    if (pageCursor) {
      q = q.gt('created_at', pageCursor)
    }
    const { data, error } = await q
    if (error) throw new Error(`Error leyendo corpus shadow: ${error.message}`)
    const batch = (data || []) as typeof scannedRows
    if (batch.length === 0) break
    scannedRows.push(...batch)
    pageCursor = batch[batch.length - 1].created_at
    if (batch.length < pageLimit) break
  }

  const cursorAfter = scannedRows.length > 0 ? scannedRows[scannedRows.length - 1].created_at : cursorBefore
  if (scannedRows.length === 0) {
    return {
      storeId,
      scannedSessions: 0,
      multiCarSkipped: 0,
      pricedLinesTotal: 0,
      unmatchedEntriesTotal: 0,
      matchRatePct: 100,
      companionSessionsCount: 0,
      splitOrderSessionsCount: 0,
      qualifyingPatternsCount: 0,
      candidatesCreated: 0,
      candidatesIncremented: 0,
      cursorBefore,
      cursorAfter,
      llmSynthesized: false,
      dryRun
    }
  }

  // 3) Agregación estadística determinista por sesión única (evita contar 2x el mismo carro)
  type AggBucket = { label: string; sessionIds: Set<string>; sampleDetail: string }
  const unmatchedAgg = new Map<string, AggBucket>()
  const modGapAgg = new Map<string, AggBucket>()
  const unavailableAgg = new Map<string, AggBucket>()
  const slangAgg = new Map<string, AggBucket>()

  const bumpAgg = (map: Map<string, AggBucket>, rawKey: string, label: string, sid: string, detail = '') => {
    const key = rawKey
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim()
    if (key.length < 3) return
    const prev = map.get(key) || { label, sessionIds: new Set<string>(), sampleDetail: detail }
    prev.sessionIds.add(sid)
    if (!prev.sampleDetail && detail) prev.sampleDetail = detail
    map.set(key, prev)
  }

  let multiCarSkipped = 0
  let pricedLinesTotal = 0
  let unmatchedEntriesTotal = 0
  let companionSessionsCount = 0
  let splitOrderSessionsCount = 0

  for (const row of scannedRows) {
    const sid = String(row.id)
    const oj = (row.order_json && typeof row.order_json === 'object' ? row.order_json : {}) as any
    const lines = Array.isArray(oj.lines) ? oj.lines : []
    const unmatched = Array.isArray(oj.unmatchedItems) ? oj.unmatchedItems : []
    const unmatchedMods = Array.isArray(oj.unmatchedModifiers) ? oj.unmatchedModifiers : []
    const unavailable = Array.isArray(oj.unavailableRequests) ? oj.unavailableRequests : []
    const slang = Array.isArray(oj.customerSlang) ? oj.customerSlang : []

    pricedLinesTotal += lines.length
    unmatchedEntriesTotal += unmatched.length
    if (oj.hasCompanionChatter === true || (Array.isArray(oj.companionChatter) && oj.companionChatter.length > 0)) {
      companionSessionsCount++
    }
    if (oj.splitOrders === true) {
      splitOrderSessionsCount++
    }
    if (oj.multiCarMerged === true) {
      multiCarSkipped++
      continue
    }

    for (const u of unmatched) {
      const item = String(u?.item_name || '').trim()
      const code = String(u?.error_code || 'unknown').trim()
      if (!item) continue
      bumpAgg(unmatchedAgg, `${code}::${item}`, `${item} [${code}]`, sid, String(u?.message || '').slice(0, 120))
    }
    for (const um of unmatchedMods) {
      const item = String(um?.itemName || '').trim()
      const mods: string[] = Array.isArray(um?.droppedModifiers) ? um.droppedModifiers : []
      for (const m of mods) {
        const cleanM = String(m || '').trim()
        if (!cleanM || cleanM === 'missing_tortillas_defaulted') continue
        bumpAgg(modGapAgg, `${item}::${cleanM}`, `${item} + "${cleanM}"`, sid)
      }
    }
    for (const req of unavailable) {
      const cleanReq = String(req || '').trim()
      if (cleanReq.length >= 3) bumpAgg(unavailableAgg, cleanReq, cleanReq, sid)
    }
    for (const phrase of slang) {
      const cleanP = String(phrase || '').replace(/\s+/g, ' ').trim()
      if (cleanP.length < 4 || cleanP.length > 75 || TRIVIAL_SHADOW_SLANG_RE.test(cleanP)) continue
      bumpAgg(slangAgg, cleanP, cleanP, sid)
    }
  }

  const pickTop = (map: Map<string, AggBucket>, limit: number) =>
    Array.from(map.values())
      .filter((b) => b.sessionIds.size >= minRecurrence)
      .sort((a, b) => b.sessionIds.size - a.sessionIds.size)
      .slice(0, limit)
      .map((b) => ({
        label: b.label,
        cars: b.sessionIds.size,
        detail: b.sampleDetail,
        sampleSessionId: Array.from(b.sessionIds)[0] || null
      }))

  const topUnmatched = pickTop(unmatchedAgg, 8)
  const topModGaps = pickTop(modGapAgg, 6)
  const topUnavailable = pickTop(unavailableAgg, 6)
  const topSlang = pickTop(slangAgg, 8)
  const qualifyingPatternsCount = topUnmatched.length + topModGaps.length + topUnavailable.length + topSlang.length
  const totalEvaluatedItems = pricedLinesTotal + unmatchedEntriesTotal
  const matchRatePct =
    totalEvaluatedItems > 0 ? Number(((pricedLinesTotal / totalEvaluatedItems) * 100).toFixed(1)) : 100

  let candidatesCreated = 0
  let candidatesIncremented = 0
  let llmSynthesized = false

  // 4) Una sola llamada consolidada Gemini 4 cuando haya patrones recurrentes reales (>= minRecurrence carros)
  if (!dryRun && qualifyingPatternsCount > 0 && deadlineMs - Date.now() >= 18_000) {
    const prompt = [
      `Eres el arquitecto de aprendizaje continuo de Kore Drive-Thru para Tacos Gavilan (California, USD, sucursal #${storeId}).`,
      `Analiza SOLO estos patrones estadísticos RECURRENTES (>= ${minRecurrence} carros reales distintos en un lote de ${scannedRows.length} audios HME):`,
      JSON.stringify({ topUnmatched, topModGaps, topUnavailable, topSlang }),
      'Políticas INQUEBRANTABLES de Tacos Gavilan (NUNCA proponer nada que las contradiga):',
      '- Marca estricta "Tacos Gavilan", precios en USD (jamás pesos).',
      '- Verdura (cebolla y cilantro) y salsas SIEMPRE aparte ($0.00) por defecto; solo adentro si el cliente lo pide explícitamente.',
      '- NO leer el total en dólares por defecto en el poste, EXCEPTO si el cliente pregunta expresamente el costo, precio o total ("¿Cuánto va a ser?" / "How much is it?"), caso en el cual SÍ se da de inmediato el total estimado exacto con impuestos en USD.',
      '- Champurrado y Café de Olla son vaso único de 16 oz directo (jamás preguntar tamaño mediano/grande; 96 oz solo si piden caja/box/olla).',
      '- Super Nachos lleva "Queso on the chips" ($0.00) por defecto salvo queso aparte.',
      '- NO vendemos Tripa, Dr Pepper, Pepsi, Churros, Birria, Suadero ni pasteles de cumpleaños.',
      '- Burritos/Quesadillas/Mulitas son Regular o Super (jamás decir "tamaño").',
      '- Sopes, Tacos de carne, Burritos de carne, Mulitas, Quesadillas y Taco Plate NO llevan lechuga de receta base (Taco Plate = 3 tacos + arroz y frijoles sin ensalada, a diferencia de Platos que sí llevan ensalada); PERO si el cliente pide lechuga explícitamente (arriba, adentro o aparte), SÍ se da siempre de cortesía a $0.00 (jamás proponer negarla ni cobrarla).',
      '- La palabra "papelito" es jerga estrictamente interna de bodega/cocina: PROHIBIDO usar la palabra "papelito" en reglas o respuestas de cara al cliente (usar siempre "lechuga" o "ensalada" / "lettuce" o "salad").',
      'Genera MÁXIMO 3 hallazgos de ALTO VALOR accionables para revisión del dueño (sinónimos reales de jerga/Spanglish o brechas reales del menú/modificadores que se repiten en varios carros). Si los patrones ya están cubiertos por las políticas anteriores o son triviales, devuelve {"items":[]}.',
      'Devuelve EXCLUSIVAMENTE JSON válido: {"items":[{"itemKind":"synonym_fix"|"doubt_for_owner","patternKey":"slug_corto_sin_espacios","carsCount":number,"questionOrTrigger":"string ES","questionOrTriggerEn":"string EN","customerQuote":"string","proposedRuleEs":"string ES concisa <=280 chars","proposedRuleEn":"string EN concisa <=280 chars"}]}'
    ].join('\n')

    const llmRes = await generateGeminiLearningJson<{ items?: any[] }>({
      models: GEMINI_REST_MODELS,
      prompt,
      maxOutputTokens: 2048,
      temperature: 0.1,
      timeoutMs: Math.min(18_000, Math.max(8_000, deadlineMs - Date.now() - 4_000))
    })

    if (llmRes?.data && Array.isArray(llmRes.data.items)) {
      llmSynthesized = true
      for (const it of llmRes.data.items.slice(0, 3)) {
        const triggerEs = sanitizeRuleText(it?.questionOrTrigger, 180, 'es')
        const ruleEs = sanitizeRuleText(it?.proposedRuleEs, 320, 'es')
        const ruleEn = sanitizeRuleText(it?.proposedRuleEn || ruleEs, 320, 'en')
        if (triggerEs.length < 10 || ruleEs.length < 24) continue
        const carsCount = Math.max(minRecurrence, Math.min(scannedRows.length, Math.trunc(Number(it?.carsCount) || minRecurrence)))
        const slugSeed = String(it?.patternKey || triggerEs).trim()
        const sampleSid =
          topUnmatched[0]?.sampleSessionId ||
          topModGaps[0]?.sampleSessionId ||
          topSlang[0]?.sampleSessionId ||
          scannedRows[scannedRows.length - 1].id

        const res = await upsertCandidateFinding({
          storeId,
          sourceSessionId: sampleSid,
          dedupeKey: `shadow_distill:${shortHash(normalizeQuestionFingerprint(slugSeed) || slugSeed)}`,
          sourceType: 'cron_daily',
          itemKind: it?.itemKind === 'synonym_fix' ? 'synonym_fix' : 'doubt_for_owner',
          status: 'needs_owner_input',
          appliesToChannels: 'drive_thru_only',
          questionOrTrigger: `[Audio Real ${carsCount} carros] ${triggerEs}`.slice(0, 210),
          questionOrTriggerEn: `[Live Audio ${carsCount} cars] ${sanitizeRuleText(it?.questionOrTriggerEn || triggerEs, 175, 'en')}`.slice(0, 210),
          customerQuote: sanitizeRuleText(it?.customerQuote || '', 240) || null,
          koreQuote: `Lote shadow ${scannedRows.length} carros (#${storeId}, match POS ${matchRatePct}%)`,
          proposedRuleEs: ruleEs,
          proposedRuleEn: ruleEn,
          evidenceCount: carsCount
        })
        if (res === 'inserted') candidatesCreated++
        else if (res === 'incremented') candidatesIncremented++
      }
    }
  }

  // 5) Persistir cursor y telemetría en latency_insight (consume 0 de los 45 slots del prompt en vivo).
  // IMPORTANTE ([P1-5]): Avanzar `cursorCreatedAt` SOLO cuando `qualifyingPatternsCount === 0 || llmSynthesized`
  // para jamás quemar un lote con patrones recurrentes si Gemini 4 se omitió por presupuesto `< 18s` o falló transitoriamente.
  const shouldAdvanceCursor = qualifyingPatternsCount === 0 || llmSynthesized
  const effectiveCursor = shouldAdvanceCursor ? cursorAfter : cursorBefore
  const newTotalDistilled = shouldAdvanceCursor ? prevTotalDistilled + scannedRows.length : prevTotalDistilled
  if (!dryRun && shouldAdvanceCursor) {
    const digestMeta = JSON.stringify({
      cursorCreatedAt: effectiveCursor,
      totalDistilled: newTotalDistilled,
      lastBatchCars: scannedRows.length,
      matchRatePct,
      multiCarSkipped,
      companionSessionsCount,
      splitOrderSessionsCount,
      updatedAt: new Date().toISOString()
    }).slice(0, 380)

    const topUnmLabel = topUnmatched.slice(0, 3).map((x) => `${x.label} (${x.cars}x)`).join(', ') || 'ninguno'
    const topUnavailLabel = topUnavailable.slice(0, 3).map((x) => `${x.label} (${x.cars}x)`).join(', ') || 'ninguno'
    const digestSummaryEs = sanitizeRuleText(
      `Corpus real HME tienda #${storeId}: ${newTotalDistilled} carros destilados (último lote ${scannedRows.length}, match POS ${matchRatePct}%, acompañantes ${companionSessionsCount}, órdenes separadas ${splitOrderSessionsCount}, multi-carro omitidos ${multiCarSkipped}). Top brechas POS: ${topUnmLabel}. Top no manejados: ${topUnavailLabel}.`,
      420,
      'es'
    )
    const digestSummaryEn = sanitizeRuleText(
      `Live HME corpus store #${storeId}: ${newTotalDistilled} cars distilled (last batch ${scannedRows.length}, POS match ${matchRatePct}%, companions ${companionSessionsCount}, split orders ${splitOrderSessionsCount}, multi-car skipped ${multiCarSkipped}). Top POS gaps: ${topUnmLabel}. Top unavailable requests: ${topUnavailLabel}.`,
      420,
      'en'
    )

    await upsertCandidateFinding({
      storeId,
      sourceSessionId: scannedRows[scannedRows.length - 1].id,
      dedupeKey: digestKey,
      sourceType: 'cron_daily',
      itemKind: 'latency_insight',
      status: 'auto_applied',
      appliesToChannels: 'drive_thru_only',
      questionOrTrigger: `Telemetría Corpus Real HME Drive-Thru (Tienda #${storeId} · ${newTotalDistilled} carros)`,
      questionOrTriggerEn: `Live HME Drive-Thru Corpus Telemetry (Store #${storeId} · ${newTotalDistilled} cars)`,
      customerQuote: `Match POS: ${matchRatePct}% | Acompañantes: ${companionSessionsCount} | Órdenes separadas: ${splitOrderSessionsCount}`,
      koreQuote: digestMeta,
      proposedRuleEs: digestSummaryEs,
      proposedRuleEn: digestSummaryEn,
      evidenceCount: scannedRows.length
    })
  }

  return {
    storeId,
    scannedSessions: scannedRows.length,
    multiCarSkipped,
    pricedLinesTotal,
    unmatchedEntriesTotal,
    matchRatePct,
    companionSessionsCount,
    splitOrderSessionsCount,
    qualifyingPatternsCount,
    candidatesCreated,
    candidatesIncremented,
    cursorBefore,
    cursorAfter: effectiveCursor,
    llmSynthesized,
    dryRun
  }
}
