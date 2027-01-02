/**
 * @module services/kore-native/engine/transcriber
 * @description Cliente de transcripción streaming en tiempo real `TEG-KoreNative v1.6.40` sobre `gemini-transcribe-live-1`
 *   (WebSocket `v1beta`) con **Oído Limpio Wideband (Pipeline B empírico: 0% -> 82.4% en clips fallidos reales, Cero Word-Swap)**:
 *   - **A1 (`WidebandCleanPreFilter16k`)**: Cascada IIR Biquad en Forma Directa II Transpuesta @ `16,000 Hz` con pasa-altos
 *     Butterworth de 2.º orden (`fc = 85 Hz`, `Q = 0.7071`, banda plana `85–7,500 Hz` sin pasa-bajos ni *high-shelf* digital)
 *     + triple *Notch* quirúrgico (`666.67 Hz Q=16`, `2,000.0 Hz Q=22`, `3,333.33 Hz Q=26`) y atenuación `-18 dB` de cuadros
 *     de tono puro contra el sangrado del pitido cuadrado de llegada de Torre 2 (`Lane 2`) en Base HME `J7`.
 *   - **A2 (`SoftLinearLeveler` Warm-Resting `2.2x`)**: Ganancia tibia en reposo (`2.2x` / `+6.8 dB`), adaptación suave sin
 *     bombeo silábico (`alpha = 0.12`, `targetRms = 0.085`, tope `6.0x` en streaming y `8.5x` en rescate *Dual-Ear*) con
 *     limitador suave `Math.tanh` (`0.0%` *hard clipping*), preservando consonantes iniciales `/k/, /t/, /p/, /s/, /θ/`.
 *   - **A3 (Integridad de Búfer + Anillo Continuo `12 s` `+320/+240 ms`)**: Jamás borra `turnPcmChunks` ante paquetes
 *     `inputTranscription` vacíos/`[noise]` a mitad de frase; recorta `rescuedPcm` contiguo `[firstVoiceIdx - 8 .. lastVoiceIdx + 6]`;
 *     ejecuta rescate *Dual-Ear* inmediato al alcanzar `MAX_CONTINUOUS_VAD_MS` (`9,500 ms`, `#62`); y preserva `danglingFinal`
 *     en espera ante ráfagas cortas `[NO_SPEECH]` / `[UNINTELLIGIBLE]` (`#1057`).
 *   - **A4 & A5a**: `isStaleCarryoverInterim` léxico en streaming vivo, compuerta post-HPF `-43.7 dBFS` (`0.0065` RMS) en
 *     cierres cortos, `rescueWordsPerSec` sobre lapso continuo real con exención de voz cercana (`peakVoiceRms >= 0.050`, `#1316`),
 *     endpointing pre-interim de Turno 1 a `1,100 ms` (`#147`) y telemetría acústica `TurnAcousticMetrics` (`dBFS` / `SNR`).
 *
 * @businessRules
 * - Solo mantiene la conexión WebSocket abierta mientras un auto está presente (`openForCar()` / `closeForCar()`).
 * - Cero *regex* de intercambio de palabras (*Zero Word-Swapping*).
 * - El estado de los filtros Biquad solo se reinicia al abrir/cerrar sesión de auto (`openForCar` / `closeForCar`), jamás a mitad de palabra.
 *
 * @dataFlow
 * - `AudioIoClient` (PCM16 16 kHz mono 40 ms) -> `WidebandCleanPreFilter16k` -> `SoftLinearLeveler`
 *   -> WebSocket `gemini-transcribe-live-1` + Anillo `12 s` *Dual-Ear* -> eventos `interim`, `final` y `speech_unheard`.
 *
 * @notes
 * - `v1.6.40` (2026-12-28): Implementación integral Pipeline B Wideband Clean Ear DSP & Buffer Integrity (`A1..A5a`).
 * - `v1.7.0` (`§B.1–§B.4`):
 *   * `setMuted(true)` vacía inmediatamente `pendingCoalescedFinal` en lugar de borrarlo y expone `hasActiveOrPendingCustomerSpeech(450)`.
 *   * Anillo continuo pre-unmute de `16` cuadros (`640 ms`) etiquetado `{ pcm, refRms, rawRms }` + `0 ms` de bloqueo post-unmute tras `PLAYBACK_DONE` (`+2` = `80 ms` solo tras `CMD_FLUSH_OUT` abrupto).
 *   * Endpointing semántico+prosódico de 4 niveles (`computePragmaticEndpointMs`: `350 ms` slot cerrado, `560 ms` orden completa, `820 ms` neutro con *Speculative Dual-Ear* a `540 ms`, `1,550–1,650 ms` cláusula abierta/duda cortés), `DANGLING_CLAUSE_END_RE` reparado + `turnAlreadyPaidDanglingVadWait` (cero doble espera `3,100 ms`), y eliminación de guillotina `4.2 s` (tope `9,500 ms`, corte temprano solo en `>= 35` bloques planos sin modulación).
 *   * `SoftLinearLeveler` relativo al ruido (`Math.max(0.0045, noiseFloorRms * 3.0)`) con piso congelado durante habla modulada (cero absorción de vocales a `-28 dBFS` / `33.5 dB` SNR), `lowRumbleRatioDb` en `TurnAcousticMetrics`, prompt *Dual-Ear* sin *menu-stuffing* (`buildUnprimedDualEarRescuePrompt`) con margen `+440 ms` (`11` cuadros) y rechazo de alucinaciones en idiomas ajenos (`Dobrze`, `No jest`).
 * - `v1.7.4`–`v1.7.5` (`2026-12-31`, Auditoría Forense Tarde `#6 LA Central`): omite *Speculative Dual-Ear* a `540 ms` en `TIER0_CLOSED_SLOT_KINDS` (`143842` `"regular"`), emite `speech_unheard` cuando `isSuspiciousNonDomainInterim` suprimió un interino léxico real y *Dual-Ear* devuelve `[NO_SPEECH]`/`[UNINTELLIGIBLE]`, y cubre habla limpia de ganancia moderada (`SNR >= 8.0 dB`, `blocks >= 5`, `dur >= 960 ms`, `145935` `"And a large jamaica"`) sin dejar `13 s` de silencio mudo.
 */

import { EventEmitter } from 'node:events'
import { AudioTranscriptionConfigMode, GoogleGenAI, Modality, type Session } from '@google/genai'
import { findUnavailableMeatsInText, normalizeKoreText } from '../../../lib/drive-thru-kore-order'
import {
  BARE_HESITATION_FILLER_RE,
  BARE_NO_DRINK_REPLY_RE,
  buildUnprimedDualEarRescuePrompt,
  DONE_PHRASE_RE,
  isGreetingEchoTranscript,
  isSuspiciousCrossLangShortHallucination,
  KORE_RESCUE_PRE_ONSET_FRAMES,
  THANKS_ONLY_RE,
} from './asr-normalizer'
import {
  AMBIGUOUS_ANYTHING_ELSE_PROMPT_RE,
  buildContextualEarSpec,
  isClosingTurnExpectation,
  isOutOfContextForActiveState,
  isShortAnswerOrClosingExpectation,
  shouldReverifyBareYesOnClosing,
  resolveContextualEarSpecForReverify,
} from './contextual-ear'
import type { ActiveEarExpectation, KoreLang, SpeechUnheardEvent, TurnAcousticMetrics } from './types'

const NON_SPEECH_TAG_RE =
  /^(?:\s*(?:\[[^\]]{1,40}\]|\([^)]{1,40}\)|<[^>]{1,40}>|[.,!?;:…\-—~*]+)\s*)+$/i
const STRIP_INLINE_NOISE_TAG_RE =
  /\s*(?:\[(?:noise|music|silence|inaudible|unintelligible|static|cough|laughter|applause|background\s+noise|engine|wind|siren|ambulance|horn|honk|traffic|screaming|beep)\]|\((?:noise|music|silence|inaudible|unintelligible|static|cough|laughter|applause|background\s+noise|engine|wind|siren|ambulance|horn|honk|traffic|screaming|beep)\))\s*/gi

const SHORT_TERMINAL_INTERIM_RE =
  /^(?:(?:y|and|so|si|sí|no|ah|eh|bueno|okay|ok|okey|yeah|yep|nope)\s*,?\s*)*(?:no|nope|si|sí|yes|yeah|yep|ok|okay|okey|ya\s+es\s+todo|es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|va\s+a\s+ser\s+(?:es\s+)?todo|solamente|nada\s+m[aá]s|nada\s+gracias|solo|no[.,\s]+solo|est[aá]\s+bien|as[ií]\s+est[aá]\s+bien|no\s+gracias|no\s+thank\s+you|that'?s\s+(?:it|all)|it'?s\s+all|that(?:'ll|\s+will|\s+would)\s+be\s+(?:it|all|everything)|all\s+set|nothing\s+else|doordash|door\s*dash|uber\s*eats?|grubhub|grub\s*hub|regular|super|mediana|grande|medium|large|salsa\s+verde|salsa\s+roja|green\s+(?:salsa|sauce)|red\s+(?:salsa|sauce)|las\s+dos|ambas|both|ma[ií]z|harina|corn|flour|aparte|on\s+the\s+side|(?:de\s+)?(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana)|solo\s+queso|puro\s+queso|(?:solo\s+)?arroz\s+y\s+frijol(?:es)?|(?:con\s+)?poco\s+hielo|sin\s+hielo|light\s+ice|no\s+ice|burrito|gracias|muchas\s+gracias|thank\s+you|thanks)(?:\s*,?\s*(?:por\s+favor|please|gracias|thank\s+you|thanks))*[.!?]*$/i

/**
 * v1.7.0 (§B.3.1): Conectores abiertos reales, preposiciones, artículos y muletillas de pausa al final de cláusula.
 * Excluye explícitamente "no", "también"/"also"/"too", tamaños posnominales ("Un jarritos grande", "Coke Zero large", "Make that a large")
 * y cantidades posnominales ("Tacos de asada, cuatro", "Make it four").
 */
export const DANGLING_CLAUSE_END_RE =
  /(?:\b(?:a|an|the|and|or|with|without|for|of|to|some|uh+|um+|eh+|ah+|ahm+|hm+|mmm+|este|pues|do|get|have|want|need|gonna|like|take|order|give|make|y|o|e|de|del|con|sin|para|por|un|una|unos|unas|el|la|los|las|me|da|dar|darme|dame|puede|puedes|podr[ií]a|podr[ií]as|ponme|regala|agarrar|quiero|quisiera|puedo|pero)\s*[,….]*$|^(?:(?:oh|uh|um|este|bueno|ok|okay|s[ií]|si|yes|yeah|well|so|then|and\s+then)\s*,?\s*)*(?:(?:(?:can|could|may)\s+(?:i|we)\s+(?:also\s+)?(?:get|have|do)|let\s+me\s+(?:get|have|do)|i(?:'ll|'d)?\s*(?:also\s+)?(?:have|like|take|get|do|want|need)|give\s+me|y|and|also)\s+)?(?:a|an|one|two|three|four|five|six|\d+)\s+(?:medium|large)\s*[,….]*$|^(?:(?:oh|uh|um|este|bueno|ok|okay|s[ií]|si|yes|yeah|well|so|then|and\s+then)\s*,?\s*)*(?:(?:(?:can|could|may)\s+(?:i|we)\s+(?:also\s+)?(?:get|have|do)|let\s+me\s+(?:get|have|do)|i(?:'ll|'d)?\s*(?:also\s+)?(?:have|like|take|get|do|want|need)|give\s+me|(?:me\s+)?(?:puede|puedes|podr[ií]as?|da|das|regala)\s*(?:dar|darme)?|dame|ponme|quiero|quisiera|y|and|also)\s+)(?:one|two|three|four|five|six|seven|eight|nine|ten|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|\d{1,2})\s*[,….]*$)/i

const POLITE_HESITATION_TAIL_RE =
  /\b(?:uh+|um+|eh+|ah+|ahm+|hm+|mmm+|este|pues|a\s+ver)\s*[,….]*$/i

const OPEN_STARTER_ONLY_RE =
  /^(?:(?:oh\s+)?(?:yes|yeah|si|sí|ok|okay|okey|um|uh|well|so|y|and|then|and\s+then)\s*,?\s*)*(?:(?:can|could)\s+i\s+(?:also\s+)?(?:get|have|do)(?:\s+(?:a|an|some))?|let\s+me\s+(?:get|do)(?:\s+(?:a|an|some))?|i(?:'ll|'d)\s+(?:also\s+)?(?:have|like|take|get|do)(?:\s+(?:a|an|some))?|i\s+(?:want|need)(?:\s+(?:a|an|some))?|give\s+me(?:\s+(?:a|an|some))?|(?:me\s+)?(?:puede|puedes|podr[ií]a|podr[ií]as|da|das|regala)\s*(?:dar|darme)?(?:\s+(?:un|una|unos|unas))?|quiero(?:\s+(?:un|una|unos|unas))?|quisiera(?:\s+(?:un|una|unos|unas))?|y\s+(?:un|una|unos|unas|dos|tres)(?:\s+(?:mediana?s?|medianos?|grandes?))?)\s*[,….]*$/i

/** Cláusulas completas con tamaño o cantidad al final ("Can I get a Coke Zero large", "Un jarritos grande", "Make that a large", "Tacos de asada, cuatro"). */
const COMPLETE_SIZE_OR_QTY_REPLY_RE =
  /(?:\b(?:horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|cocas?|cokes?(?:\s+zero)?|diet\s+cokes?|zero|pepsis?|sprites?|fantas?|jarritos?|sidral|sangrias?|lemonades?|limonadas?|iced\s+teas?|teas?|aguas?(?:\s+frescas?)?|waters?|champurrados?|caf[eé]s?|coffees?|bebidas?|drinks?|sodas?|refrescos?|vasos?|cups?|la|el|las|los|yes|s[ií]|si|yeah|ok|okay)(?:\s*,\s*|\s+)(?:a\s+)?(?:mediana?s?|medianos?|grandes?|medium|large|regular|small|chic[ao]s?)|\b(?:make\s+(?:it|that|them|mine)|change\s+(?:it|that)\s+to|hazl[ao]s?|que\s+sea[n]?)\s+(?:a\s+|un[ao]?\s+)?(?:mediana?s?|medianos?|grandes?|medium|large|regular|super|small)|\b(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|asada|pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo|milanesa|cubana|horchatas?|jamaicas?|champurrados?|flanes?|make\s+(?:it|that|them)|hazl[ao]s?|dej[ae]l[ao]s?\s+en|que\s+sean|van\s+a\s+ser|son|just|only|solo|solamente|mejor)(?:\s*[,;]\s*|\s+)(?:one|two|three|four|five|six|seven|eight|nine|ten|twelve|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce|\d{1,2}))\s*[.!?]*$/i

export function isDanglingFinalFragment(text: string): boolean {
  const clean = String(text || '').trim()
  if (!clean || clean.length > 95) return false
  const deaccent = clean.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  if (SHORT_TERMINAL_INTERIM_RE.test(clean) || SHORT_TERMINAL_INTERIM_RE.test(deaccent)) return false
  if (
    DONE_PHRASE_RE.test(clean) ||
    DONE_PHRASE_RE.test(deaccent) ||
    THANKS_ONLY_RE.test(clean) ||
    THANKS_ONLY_RE.test(deaccent) ||
    BARE_NO_DRINK_REPLY_RE.test(clean) ||
    BARE_NO_DRINK_REPLY_RE.test(deaccent)
  ) {
    return false
  }
  if (/(?:^|[\s,:(])[A-Z][a-z]{1,}\s+[A-Z]\.\s*$/.test(deaccent)) return false
  if (/\?\s*$/.test(deaccent) && !OPEN_STARTER_ONLY_RE.test(deaccent)) return false
  if (COMPLETE_SIZE_OR_QTY_REPLY_RE.test(clean) || COMPLETE_SIZE_OR_QTY_REPLY_RE.test(deaccent)) return false
  const words = deaccent.split(/\s+/).filter(Boolean)
  const endsBareSalsaAfterMods =
    words.length >= 4 &&
    /\b(?:no|sin|without|con|with)\s+\w+/i.test(deaccent) &&
    /\b(?:cebollas?|onions?|cilantro|crema|cream|queso|cheese|aguacate|guacamole|frijol(?:es)?|beans?|arroz|rice|todo|everything)\s+(?:salsa|sauce)\s*[.!?]*$/i.test(
      deaccent
    )
  return DANGLING_CLAUSE_END_RE.test(deaccent) || OPEN_STARTER_ONLY_RE.test(deaccent) || endsBareSalsaAfterMods
}

const DANGLING_FINAL_COALESCE_MS = 1_550
const MAX_COALESCE_WINDOW_MS = 3_800

const COMPLETE_ORDER_TAIL_RE =
  /\b(?:asada|pastor|pollo|chicken|steak|beef|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana|jam[oó]n|ham|salchicha|sausage|tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|sprites?|fantas?|cocas?|cokes?|coke\s+zero|diet\s+coke|zero|pepsis?|jarritos?|sidral|sangrias?|lemonades?|limonadas?|iced\s+teas?|teas?|champurrados?|caf[eé]s?|coffees?|olla|flan(?:es)?|cheesecakes?|arroz|frijol(?:es|itos)?|rice|beans|aguacate|guacamole|queso|cheese|crema|sour\s+cream|cebollas?|onions?|cilantro|tomates?|tomato(?:es)?|lechuga|lettuce|chiles?|jalape[ñn]os?|limon(?:es)?|limes?|lemons?|salsas?|hielo|ice|aguas?|waters?|water\s+cup|cup\s+of\s+water|vaso\s+de\s+agua|botella\s+de\s+agua|bottle\s+of\s+water|mediana?s?|medianos?|medium|grandes?|large|regular|super|verde|roja|green|red|con\s+todo|sin\s+tomate|sin\s+lechuga|doble\s+carne|double\s+meat|para\s+llevar|to\s+go|adentro|inside|encima|on\s+top|aparte|on\s+the\s+side|tambi[eé]n|too|also|por\s+favor|please|gracias|thank\s+you|thanks)[.!?]*$/i

const TIER0_CLOSED_SLOT_KINDS = new Set<ActiveEarExpectation['kind']>([
  'tier',
  'drink_size',
  'tortilla',
  'salsa_color',
  'close_condiments',
  'nachos_placement',
  'high_qty',
  'sopes_confirm',
  'burrito_confirm',
])

export interface PragmaticEndpointInput {
  lastInterim: string
  activeExpectation?: ActiveEarExpectation | null
  voiceEnergyBlocksInTurn?: number
  prosodyDropRatio?: number
  isTurn1EmptyCart?: boolean
  explicitSilenceFlushMs?: number
}

export interface PragmaticEndpointResult {
  tier: 0 | 1 | 2 | 3
  vadSilenceMs: number
  postFlushFallbackMs: number
  speculativeDualEarAtMs: number | null
}

/**
 * v1.7.6: Endpointing Semántico + Prosódico Calmado de 4 niveles (cero Speculative Dual-Ear prematuro a 540 ms):
 * - Tier 0 (Slot Cerrado Esperado: Regular/Super, Mediana/Grande, Encima/Aparte): 380 ms VAD (430 ms sin caída prosódica) + 280 ms post-flush.
 * - Tier 1 (Cierre terminal corto vs. Cláusula de Orden Completa):
 *     * Cierre terminal ("Es todo", "That's it", "No, gracias"): 520 ms VAD (600 ms sin caída) + 280 ms post-flush.
 *     * Cláusula de orden ("Quiero cuatro tacos de asada... [respiro] ...y dos sopes"): 780 ms VAD (860 ms sin caída) + 360 ms post-flush.
 * - Tier 2 (Neutro / Sin Interim Vivo): 920 ms VAD (1,050 ms Turno 1) + 380 ms post-flush (`speculativeDualEarAtMs = null`).
 * - Tier 3 (Cláusula Abierta / Duda Cortés "ahm...", "uh...", "este..."): 1,550–1,650 ms VAD + 380 ms post-flush.
 */
export function computePragmaticEndpointMs(input: PragmaticEndpointInput): PragmaticEndpointResult {
  const clean = String(input.lastInterim || '').trim()
  const prosodyDrop =
    typeof input.prosodyDropRatio === 'number' &&
    Number.isFinite(input.prosodyDropRatio) &&
    input.prosodyDropRatio < 0.38

  if (clean.length > 0) {
    if (BARE_HESITATION_FILLER_RE.test(clean) || POLITE_HESITATION_TAIL_RE.test(clean)) {
      return { tier: 3, vadSilenceMs: 1_650, postFlushFallbackMs: 380, speculativeDualEarAtMs: null }
    }
    if (isDanglingFinalFragment(clean)) {
      return { tier: 3, vadSilenceMs: 1_550, postFlushFallbackMs: 380, speculativeDualEarAtMs: null }
    }

    const exp = input.activeExpectation ?? null
    if (exp && TIER0_CLOSED_SLOT_KINDS.has(exp.kind)) {
      const spec = buildContextualEarSpec(exp)
      const norm = normalizeKoreText(clean)
      if (SHORT_TERMINAL_INTERIM_RE.test(clean) || Boolean(spec?.matchesChoice(norm))) {
        return {
          tier: 0,
          vadSilenceMs: prosodyDrop ? 280 : 340,
          postFlushFallbackMs: 200,
          speculativeDualEarAtMs: null,
        }
      }
    }

    const isBareNo = /^no[.!?]*$/i.test(clean)
    const isBinaryOrDrinkNo =
      !isBareNo ||
      Boolean(exp && (TIER0_CLOSED_SLOT_KINDS.has(exp.kind) || exp.kind === 'drink_or_dessert'))
    const isShortTerminalOrClosing =
      (SHORT_TERMINAL_INTERIM_RE.test(clean) && isBinaryOrDrinkNo) ||
      DONE_PHRASE_RE.test(clean) ||
      THANKS_ONLY_RE.test(clean)
    if (isShortTerminalOrClosing) {
      return {
        tier: 1,
        vadSilenceMs: prosodyDrop ? 400 : 480,
        postFlushFallbackMs: 200,
        speculativeDualEarAtMs: null,
      }
    }
    const wordCount = clean.split(/\s+/).filter(Boolean).length
    const isTwoWordCompleteItem =
      wordCount === 2 &&
      /^(?:un|una|unos|unas|a|an|one|dos|two|tres|three|cuatro|four|cinco|five|more|extra|m[aá]s|\d+)\s+/i.test(clean)
    if (
      COMPLETE_SIZE_OR_QTY_REPLY_RE.test(clean) ||
      /\?\s*$/.test(clean) ||
      ((wordCount >= 3 || isTwoWordCompleteItem) &&
        !/[…]\s*$/.test(clean) &&
        !/\b(?:o\s+el|o\s+la|or\s+the|or\s+a|or\s+an|umm?|uhh?|ehh?|hmm?)\s*$/i.test(clean) &&
        COMPLETE_ORDER_TAIL_RE.test(clean))
    ) {
      return {
        tier: 1,
        vadSilenceMs: prosodyDrop ? 780 : 860,
        postFlushFallbackMs: 360,
        speculativeDualEarAtMs: null,
      }
    }
  }

  const baseNeutralMs =
    typeof input.explicitSilenceFlushMs === 'number' && Number.isFinite(input.explicitSilenceFlushMs)
      ? input.explicitSilenceFlushMs
      : input.isTurn1EmptyCart
        ? 1_050
        : 920
  return {
    tier: 2,
    vadSilenceMs: baseNeutralMs,
    postFlushFallbackMs: 380,
    speculativeDualEarAtMs: null,
  }
}

/**
 * Calcula el silencio óptimo antes de cerrar un turno (`audioStreamEnd`):
 * - `550 ms` vivo (`650 ms` compat default `1,450 ms`): respuestas cortas completas ("Es todo", "That would be it", "Mediana", "Super", "DoorDash", o `"No."` en pregunta binaria como `close_condiments`)
 * - `780 ms` vivo (`950 ms` compat default `1,450 ms`): frase de orden completa (`>=3` palabras o `cantidad+platillo`, termina en carne/platillo/bebida/modificador/cortesía sin cláusula abierta)
 * - `1,550 ms`: cláusula abierta o duda a media frase ("Can I get a...", "¿Me das a...", "Y una...", "mulita or the")
 * - `baseFlushMs` (`1,080 ms` vivo en `v1.6.34`, `1,450 ms` compat): frase normal o ambigua
 */
export const TURN1_PRE_INTERIM_SILENCE_FLUSH_MS = 1_100

export function computeAdaptiveSilenceFlushMs(
  lastInterim: string,
  baseFlushMs = 1_450,
  activeExp?: ActiveEarExpectation | null,
  opts?: { isTurn1EmptyCart?: boolean }
): number {
  const clean = String(lastInterim || '').trim()
  if (!clean) {
    const isTurn1Open =
      opts?.isTurn1EmptyCart === true ||
      (!isShortAnswerOrClosingExpectation(activeExp) &&
        (!activeExp || (activeExp.kind === 'open_menu' && !activeExp.afterClosingPrompt)))
    if (isTurn1Open) {
      return Math.max(baseFlushMs, TURN1_PRE_INTERIM_SILENCE_FLUSH_MS)
    }
    return baseFlushMs
  }
  const shortFlushCap = baseFlushMs <= 1_200 ? 550 : 650
  const completeOrderCap = baseFlushMs <= 1_200 ? 780 : 950
  if (SHORT_TERMINAL_INTERIM_RE.test(clean)) {
    if (/^no[.!?]*$/i.test(clean)) {
      const isBinaryCloseState =
        activeExp?.kind === 'close_condiments' ||
        activeExp?.kind === 'high_qty' ||
        activeExp?.kind === 'sopes_confirm' ||
        activeExp?.kind === 'burrito_confirm' ||
        activeExp?.kind === 'nachos_placement'
      return isBinaryCloseState ? Math.min(baseFlushMs, shortFlushCap) : baseFlushMs
    }
    return Math.min(baseFlushMs, shortFlushCap)
  }
  if (isDanglingFinalFragment(clean)) {
    return Math.max(baseFlushMs, 1_550)
  }
  const wordCount = clean.split(/\s+/).filter(Boolean).length
  const isTwoWordCompleteItem =
    wordCount === 2 &&
    /^(?:un|una|unos|unas|a|an|one|dos|two|tres|three|cuatro|four|cinco|five|more|extra|m[aá]s|\d+)\s+/i.test(clean)
  if (
    (wordCount >= 3 || isTwoWordCompleteItem) &&
    !/[…]\s*$/.test(clean) &&
    !/\b(?:o\s+el|o\s+la|or\s+the|or\s+a|or\s+an|umm?|uhh?|ehh?|hmm?)\s*$/i.test(clean) &&
    COMPLETE_ORDER_TAIL_RE.test(clean)
  ) {
    return Math.min(baseFlushMs, completeOrderCap)
  }
  return baseFlushMs
}

export interface KoreNativeTranscriberOptions {
  apiKey: string
  customVocabulary: string[]
  keepAliveWhileMuted?: boolean
  onLog?: (msg: string) => void
}

export interface LevelerOutput {
  pcm: Buffer
  /** RMS útil por encima del piso adaptativo (tras nivelado); < 0.011 bajo motor estacionario, >= 0.011 en voz suave. */
  rms: number
  /** RMS crudo sin modificar de la entrada. */
  rawRms: number
  /** Piso de ruido ambiental estimado dinámicamente. */
  noiseFloorRms: number
  /** Ganancia lineal efectiva aplicada a este bloque (ya clampeada al techo instantáneo anti-clipping). */
  gain: number
  /** `true` cuando el bloque supera significativamente el piso de ruido adaptativo (voz activa). */
  vadSpeech: boolean
}

const WARM_RESTING_GAIN = 2.2 // v1.6.40 (A2): +6.8 dB reposo tibio anti-aplastamiento de consonantes iniciales /k/, /t/, /p/, /s/, /θ/
const STREAM_TARGET_RMS = 0.085 // v1.6.40 (A2): -21.4 dBFS objetivo lineal sin bombeo silábico
const STREAM_MAX_GAIN = 6.0 // v1.6.40 (A2): tope suave en streaming vivo
const RESCUE_TARGET_RMS = 0.088 // v1.6.40 (A2): -21.1 dBFS objetivo limpio para ventana continua Dual-Ear
const RESCUE_MAX_GAIN = 6.0 // v1.6.54: baja de 8.5x (+18.6dB) a 6.0x (+15.6dB) para evitar inflar ruido de motor/eco
const MAX_AMBIENT_FLOOR_RMS = 0.038
const CLEAR_SPEECH_RMS_FLOOR = 0.042
const COMFORT_NOISE_AMP_PCM16 = 22 // ~ -60 dB / -63 dB inaudible comfort noise & anti-Noise-Gate dither
const PREWARM_COMFORT_FRAMES = 10 // 10 × 40 ms = 400 ms de calibración VAD tras setupComplete
const SETUP_COMPLETE_TIMEOUT_MS = 1_500
export const RESCUE_ASR_MODEL = 'gemini-helium'
export const RESCUE_ASR_FALLBACK_MODEL = 'gemini-3.5-flash-lite'
const RESCUE_ASR_TIMEOUT_MS = 4_200
const RESCUE_PREROLL_CHUNKS = 16 // 640 ms pre-roll @ 40 ms/chunk (v1.7.0: cubre +440 ms pre-onset + margen)
const RESCUE_MAX_TURN_CHUNKS = 300 // 12.0 s máx. @ 40 ms/chunk (~384 KB RAM — anillo continuo post-HPF/notch)
const RESCUE_SPAN_PRE_ONSET_FRAMES = KORE_RESCUE_PRE_ONSET_FRAMES // v1.7.0 (§B.3.4): +440 ms (11 × 40 ms) margen pre-inicio vocal
const RESCUE_SPAN_POST_TAIL_FRAMES = 6 // v1.6.40 (A3): +240 ms (6 × 40 ms) margen post-cola vocal
export const SHORT_CLOSE_POST_HPF_MIN_PEAK_RMS = 0.0065 // v1.6.40 (A4): -43.7 dBFS post-HPF en estados cortos/cierre
export const NEARBY_VOICE_WPS_EXEMPT_RMS = 0.050 // v1.6.40 (A4 #1316): >= -26 dBFS exento de rechazo wps lejano
export const SILENT_TAIL_ACOUSTIC_DRAIN_FRAMES = 9 // 360 ms (9 × 40 ms) telemetría de drenaje acústico
export const SILENT_TAIL_PREROLL_MAX_CHUNKS = 16 // v1.7.0 (§B.2): 640 ms (~650 ms, 16 × 40 ms @ 16 kHz PCM16) anillo continuo pre-unmute
export const SILENT_TAIL_MAX_REF_RMS = 0.006 // umbral de referencia en reposo
export const SILENT_TAIL_REPLAY_MAX_REF_RMS = 0.008 // v1.7.0 (§B.2): sufijo contiguo libre de eco refRms < 0.008
export const SILENT_TAIL_MIN_SPEECH_PEAK_RMS = 0.0072 // v1.8.0 (133242 00:25.2): captura respuestas suaves ("Regular", "No") justo al desmutear
export const SILENT_TAIL_MAX_SPEAKER_LEAK_RMS = 0.095 // >= -20.4 dBFS tras TTS activo = sangrado físico bocina HME/WASAPI
export const MAX_CONTINUOUS_VAD_MS = 9_500 // v1.7.0 (§B.3.3): tope de seguridad 9.5 s (cero guillotina a mitad de frase)
export const SHORT_ANSWER_MAX_CONTINUOUS_VAD_MS = 9_500 // v1.7.0 (§B.3.3): eliminada guillotina 4.2 s en estados pending
export const STEADY_UNMODULATED_HUM_FORCE_CLOSE_BLOCKS = 35 // v1.7.0 (§B.3.3): 1.4 s (35 × 40 ms) de zumbido plano sin modulación silábica

export function computeRawPcm16Rms(pcm16: Buffer): number {
  const samples = pcm16 ? pcm16.length >> 1 : 0
  if (samples <= 0) return 0
  let sumSq = 0
  for (let i = 0; i < samples; i++) {
    const s = pcm16.readInt16LE(i * 2) / 32768
    sumSq += s * s
  }
  return Math.sqrt(sumSq / samples)
}

export function normalizeForStaleInterimCheck(text: string): string {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export interface StaleCarryoverInterimOptions {
  /**
   * En arribo streaming vivo (`sc.interimInputTranscription`) con `turnSeq` coincidente,
   * acepta `interim` aunque `voiceEnergyBlocksInTurn === 0` siempre que NO tenga coincidencia léxica
   * (exacta o sufijo en frontera de palabra) con `prevFinalText` (fix `#133` `"Uh, regular?"`).
   */
  allowZeroVoiceBlocksWhenLexicallyDistinct?: boolean
}

/**
 * v1.6.38 / v1.6.40 (A4 #85 / #45 / #133): Detecta si un `interim` es un reciclado fantasma del turno anterior:
 * - Rechaza siempre paquetes vacíos, de un `turnSeq` anterior o con coincidencia léxica exacta/sufijo de `prevFinalText`.
 * - En promoción post-flush sin `opts.allowZeroVoiceBlocksWhenLexicallyDistinct`, mantiene guardia `voiceEnergyBlocksInTurn <= 0`.
 * - En streaming vivo (`allowZeroVoiceBlocksWhenLexicallyDistinct: true`), NO descarta interims léxicamente nuevos como `"regular?"`.
 */
export function isStaleCarryoverInterim(
  candidateInterim: string,
  prevFinalText: string,
  voiceEnergyBlocksInTurn: number,
  interimTurnSeq?: number,
  currentTurnSeq?: number,
  opts?: StaleCarryoverInterimOptions
): boolean {
  const candNorm = normalizeForStaleInterimCheck(candidateInterim)
  if (!candNorm) return true
  if (
    typeof interimTurnSeq === 'number' &&
    interimTurnSeq >= 0 &&
    typeof currentTurnSeq === 'number' &&
    interimTurnSeq !== currentTurnSeq
  ) {
    return true
  }
  const prevNorm = normalizeForStaleInterimCheck(prevFinalText)
  const isRepeatableShortReply = /^(?:regular|super|mediana|grande|medium|large|si|yes|no|solo|verde|roja|green|red|corn|flour|maiz|harina|dos|tres|one|two|three)$/.test(candNorm)
  if (
    prevNorm.length > 0 &&
    !(isRepeatableShortReply && voiceEnergyBlocksInTurn >= 2) &&
    (prevNorm === candNorm || prevNorm.endsWith(` ${candNorm}`))
  ) {
    return true
  }
  if (voiceEnergyBlocksInTurn <= 0 && !opts?.allowZeroVoiceBlocksWhenLexicallyDistinct) {
    return true
  }
  return false
}

const SINGLE_WORD_PENDING_EXPECTATION_KINDS = new Set<ActiveEarExpectation['kind']>([
  'tier',
  'drink_size',
  'drink_flavor',
  'tortilla',
  'salsa_color',
  'meat',
  'nachos_placement',
  'condiment_placement',
  'coffee_type',
  'coffee_condiments',
  'high_qty',
  'sopes_confirm',
  'burrito_confirm',
])

/**
 * v1.6.32 (#994) + v1.6.58 (#1049): Detecta un fragmento severamente incompleto de Live ASR:
 * - 1 palabra no terminal (ej. `"buche"` cuando el cliente dijo `"Ah, cuatro tacos de buche"` con `32` bloques = `1.28 s`
 *   de energía vocal activa; una palabra real aislada como `"tacos"` dura `~8` bloques = `320 ms`) -> rescate desde `>= 22` bloques
 *   (`>= 880 ms` de voz activa), salvo saludos cortos o respuestas esperadas a un `pending` puntual.
 * - 2 palabras cortas (`<= 18` chars, ej. `"y cebolla"`) -> rescate desde `>= 30` bloques (`>= 1.20 s` de voz activa).
 */
const BARE_ORPHAN_PROTEIN_STUB_RE =
  /^(?:de\s+)?(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|steak|beef|carnitas|cabeza|lengua|buche|chorizo|milanesa|cubana)[.!?]*$/i

export function shouldRescueUnderTranscribedStub(
  text: string,
  activeVoiceBlocks: number,
  activeExpectation?: ActiveEarExpectation | null
): boolean {
  const clean = String(text || '').trim()
  if (!clean || clean.length > 18) return false
  // v1.7.6 (11:43 AM cb08c112): si Live ASR suelta solo una proteína huérfana ("asada") en `open_menu` (sin pregunta de carne)
  // tras >= 12 bloques (>= 480 ms de voz activa, ej. "Una quesadilla de asada"), rescatar el platillo completo con Gemini Helium.
  if (
    activeExpectation?.kind === 'open_menu' &&
    activeVoiceBlocks >= 12 &&
    BARE_ORPHAN_PROTEIN_STUB_RE.test(clean)
  ) {
    return true
  }
  if (activeVoiceBlocks < 22) return false
  if (DONE_PHRASE_RE.test(clean) || BARE_NO_DRINK_REPLY_RE.test(clean) || THANKS_ONLY_RE.test(clean)) {
    return false
  }
  if (/^(?:hola|hello|hi|hey|ready|listo|s[ií]|yes|yeah|no|ok|okay|buenos?\s+d[ií]as|buenas?\s+(?:tardes|noches))[.!?]*$/i.test(clean)) {
    return false
  }
  const words = clean.split(/\s+/).filter(Boolean)
  if (words.length === 1) {
    if (activeExpectation && SINGLE_WORD_PENDING_EXPECTATION_KINDS.has(activeExpectation.kind)) {
      const spec = buildContextualEarSpec(activeExpectation)
      if (spec?.matchesChoice(normalizeKoreText(clean))) {
        return activeVoiceBlocks >= 40
      }
    }
    return activeVoiceBlocks >= 22
  }
  if (words.length === 2) {
    return activeVoiceBlocks >= 30
  }
  return false
}

const SUSPICIOUS_LIVE_ASR_ANOMALY_RE =
  /(?:\b(?:qu[eé]\s+quieres\s+comer|c[oó]mo\s+te\s+puedo\s+ayudar|qu[eé]\s+le\s+puedo\s+servir|what\s+would\s+you\s+like\s+to\s+eat)\b|\b(?:un\s+poquito\s+de|poquit[oa]\s+de)\s+(?:carne\s+asada|asada|pastor|pollo|carnitas|cabeza|lengua|buche|chorizo)\b|(?<!\bno\s+)\b(?:much[oa]s?)\s+(?:champurrados?|horchatas?|jamaicas?|tamarindos?|tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?)\b)/i

/**
 * v1.7.6: Detecta transcripciones anómalas de `gemini-transcribe-live-1` que un humano jamás diría en ese contexto
 * ("¿Qué quieres comer?" cuando el repartidor dijo "I'm picking up an order", "un poquito de carnitas" por "un burrito de carnitas",
 * "mucho champurrado" por "un champurrado", "Buenas noches" a las 11:47 AM, o palabras sueltas fuera del dominio como "Gabriel" / "fórmula")
 * para verificarlas contra el WAV real en RAM con `gemini-helium`.
 */
export function shouldReverifySuspiciousLiveFinal(
  text: string,
  activeExpectation?: ActiveEarExpectation | null,
  now = new Date()
): boolean {
  const clean = String(text || '').trim()
  if (!clean) return false
  if (SUSPICIOUS_LIVE_ASR_ANOMALY_RE.test(clean)) return true
  if (/^(?:buenas?\s+noches|good\s+evening|good\s+night)[.!?]*$/i.test(clean)) {
    const laHourStr = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      hour12: false,
    }).format(now)
    const laHour = Number.parseInt(laHourStr, 10) % 24
    if (Number.isFinite(laHour) && laHour >= 5 && laHour < 17) {
      return true
    }
  }
  if ((!activeExpectation || activeExpectation.kind === 'open_menu') && isSuspiciousNonDomainInterim(clean)) {
    return true
  }
  return false
}

export const CLEAN_UNPRIMED_DRINK_REVERIFY_MIN_BYTES = 64_000 // ~2.0s @ 16 kHz mono PCM16 incl. ~560ms padding (~1.44s voz real)
const BARE_YES_ORIG_RE = /^(?:yes|yeah|yep|s[ií])[.!?]*$/i
const BARE_YES_ALLOWED_RE =
  /^(?:yes|yeah|yep|yup|si|claro|sure)(?:\s+(?:please|por\s+favor|gracias|thanks))?$/i

export function shouldSkipPrimedStateList(
  stateLabel: string | null | undefined,
  durationMs: number
): boolean {
  if (!stateLabel) return true
  if (stateLabel === 'dish' || stateLabel === 'dish_for_meat' || stateLabel === 'nachos_placement') {
    return true
  }
  // Omitir la lista larga en `drink_or_dessert` (incl. durationMs >= 1_200); preservar hints cortos en tortilla/close_condiments/salsa_color/drink_size/tier.
  return stateLabel === 'drink_or_dessert' && durationMs >= 1_200
}

export function normalizeContextualEarCandidate(candidate: string): string {
  return normalizeKoreText(candidate)
}

export function shouldUseCleanUnprimedReverifyPrompt(
  stateLabel: string,
  pcmByteLength: number
): boolean {
  if (stateLabel === 'dish' || stateLabel === 'dish_for_meat' || stateLabel === 'nachos_placement') {
    return true
  }
  return stateLabel === 'drink_or_dessert' && pcmByteLength >= CLEAN_UNPRIMED_DRINK_REVERIFY_MIN_BYTES
}

/**
 * Guardia mínima en `drink_or_dessert`: si llegara un `"Sí"`/`"Yes"` aislado, impide reescribirlo
 * a un platillo o bebida específica inventada, pero permite afirmativos corteses (`"Yes, please"`, `"Sí, por favor"`),
 * cierres (`"Es todo"`, `"That's it"`) y negativas (`"No gracias"`).
 */
export function shouldBlockBareYesRewriteToMenuItem(
  originalText: string,
  stateLabel: string,
  candNorm: string
): boolean {
  if (stateLabel !== 'drink_or_dessert') return false
  if (!BARE_YES_ORIG_RE.test(originalText.trim())) return false
  const norm = normalizeContextualEarCandidate(candNorm)
  if (!norm) return false
  if (BARE_YES_ALLOWED_RE.test(norm)) return false
  if (DONE_PHRASE_RE.test(norm)) return false
  if (BARE_NO_DRINK_REPLY_RE.test(norm)) return false
  if (THANKS_ONLY_RE.test(norm)) return false
  return true
}

const FOREIGN_NON_ES_EN_CHAR_RE =
  /[\u0400-\u04FF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AFąćęłńśźżãõçßřšžğı]/iu

const FOREIGN_NON_ES_EN_PHRASE_RE =
  /^(?:dobrze|no\s+jest|jest|tak\s+jest|dziekuje|dzi[eę]kuj[eę]|prosze|prosz[eę]|demais|obrigad[oa]|tudo\s+bem|nao\s+sei|bom\s+dia|boa\s+tarde|boa\s+noite|oui|merci|danke|bitte|ja\s+bitte|subtitulos?|amara\s*\.?\s*org|gracias\s+por\s+ver)[.!?]*$/i

export function isForeignNonEsEnHallucination(raw: string): boolean {
  const clean = String(raw || '').trim()
  if (!clean) return false
  if (FOREIGN_NON_ES_EN_CHAR_RE.test(clean)) return true
  const norm = normalizeKoreText(clean)
  return Boolean(norm && FOREIGN_NON_ES_EN_PHRASE_RE.test(norm))
}

const VALID_DOMAIN_INTERIM_WORD_RE =
  /\b(?:tacos?|burritos?|burros?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|huevos?|eggs?|breakfast|flans?|cheesecakes?|asada|steak|beef|pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo|milanesa|cubana|jam[oó]n|ham|salchicha|sausage|veggie|vegetariano|horchatas?|jamaicas?|hibiscus|tamarindos?|pi[ñn]as?|pineapple|aguas?|champurrados?|caf[eé]s?|coffees?|olla|cocas?|cokes?|diet|zero|sprites?|fantas?|lemonades?|limonadas?|teas?|waters?|botellas?|bottles?|sodas?|refrescos?|drinks?|bebidas?|postres?|desserts?|arroz|rice|frijol(?:es|itos)?|beans?|quesos?|cheeses?|cremas?|cream(?:ers?)?|guacamole|aguacates?|avocados?|cebollas?|onions?|cilantro|salsas?|sauces?|verde|green|roja|red|lim[oó]n(?:es)?|limes?|lemons?|chiles?|jalape[ñn]os?|ensalada|salad|tortillas?|ma[ií]z|corn|harina|flour|hielo|ice|az[uú]car(?:es)?|sugars?|splenda|regular(?:es)?|normales?|sencill[oa]s?|s[uú]per|supreme|mediana?s?|medianos?|medium|grandes?|large|chica?s?|small|aparte|side|adentro|inside|encima|top|todo|all|everything|it|nothing|nada|solamente|solo|eso|set|done|good|fine|gracias|thanks|thank|please|favor|s[ií]|si|yes|yeah|yep|no|nope|ok|okay|hola|hi|hello|buenos|buenas|mande|what|huh|how|cu[aá]nto|total|price|precio|doordash|uber|grubhub|postmates|pickup|delivery|orden(?:es)?|orders?|person|persona|cajera|manager|representative|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\b/i

export function isSuspiciousNonDomainInterim(text: string): boolean {
  const clean = String(text || '').trim()
  if (!clean) return false
  const words = clean.split(/\s+/).filter(Boolean)
  if (words.length === 0 || words.length > 4) return false
  if (DONE_PHRASE_RE.test(clean) || THANKS_ONLY_RE.test(clean) || BARE_NO_DRINK_REPLY_RE.test(clean)) {
    return false
  }
  return !VALID_DOMAIN_INTERIM_WORD_RE.test(clean)
}

export function wrapPcm16MonoToWav(pcm16: Buffer, sampleRate = 16_000): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm16.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm16.length, 40)
  return Buffer.concat([header, pcm16])
}

let ditherRngState = 0x5a17_c3d1
function nextDitherSample(amplitude = COMFORT_NOISE_AMP_PCM16): number {
  let x = ditherRngState | 0
  x ^= x << 13
  x ^= x >>> 17
  x ^= x << 5
  ditherRngState = x
  const span = amplitude * 2 + 1
  return ((x >>> 0) % span) - amplitude
}

/** Genera un bloque PCM16 mono de *comfort noise* inaudible (`±22` ≈ `-60 dB`, default `1280 B` = `40 ms @ 16 kHz`). */
export function createComfortNoisePcm16(byteLength = 1280, amplitude = COMFORT_NOISE_AMP_PCM16): Buffer {
  const safeBytes = Math.max(2, byteLength - (byteLength % 2))
  const buf = Buffer.allocUnsafe(safeBytes)
  const samples = safeBytes >> 1
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(nextDitherSample(amplitude), i * 2)
  }
  return buf
}

/** Inyecta *dither* mínimo inaudible (`±22` ≈ `-63 dB`) en una copia nueva sin mutar el buffer ni afectar `SoftLinearLeveler`. */
export function addInaudibleDitherPcm16(pcm16: Buffer, amplitude = COMFORT_NOISE_AMP_PCM16): Buffer {
  const samples = pcm16.length >> 1
  if (samples <= 0) return pcm16
  const out = Buffer.allocUnsafe(samples * 2)
  for (let i = 0; i < samples; i++) {
    const s = pcm16.readInt16LE(i * 2) + nextDitherSample(amplitude)
    out.writeInt16LE(Math.max(-32767, Math.min(32767, s)), i * 2)
  }
  return out
}

/**
 * v1.6.40 (A1): Sección IIR Biquad en Forma Directa II Transpuesta (Direct-Form II Transposed).
 * Preserva continuidad exacta de estado (`z1`, `z2`) entre cuadros PCM16 de 40 ms sin clics ni pérdida de precisión.
 */
export class BiquadDf2T {
  private z1 = 0
  private z2 = 0

  constructor(
    private readonly b0: number,
    private readonly b1: number,
    private readonly b2: number,
    private readonly a1: number,
    private readonly a2: number
  ) {}

  /** Pasa-altos Butterworth de 2.º orden (`fc = 85 Hz`, `Q = 0.7071`), respuesta plana `85–7,500 Hz`. */
  public static highPassButterworth(fsRate: number, fc: number, Q = Math.SQRT1_2): BiquadDf2T {
    const w0 = (2 * Math.PI * fc) / fsRate
    const cosw0 = Math.cos(w0)
    const sinw0 = Math.sin(w0)
    const alpha = sinw0 / (2 * Q)
    const b0 = (1 + cosw0) / 2
    const b1 = -(1 + cosw0)
    const b2 = (1 + cosw0) / 2
    const a0 = 1 + alpha
    const a1 = -2 * cosw0
    const a2 = 1 - alpha
    return new BiquadDf2T(b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0)
  }

  /** Filtro Notch quirúrgico de 2.º orden (`f0` exacta, `Q` estrecho). */
  public static notch(fsRate: number, f0: number, Q: number): BiquadDf2T {
    const w0 = (2 * Math.PI * f0) / fsRate
    const cosw0 = Math.cos(w0)
    const sinw0 = Math.sin(w0)
    const alpha = sinw0 / (2 * Q)
    const b0 = 1
    const b1 = -2 * cosw0
    const b2 = 1
    const a0 = 1 + alpha
    const a1 = -2 * cosw0
    const a2 = 1 - alpha
    return new BiquadDf2T(b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0)
  }

  public reset(): void {
    this.z1 = 0
    this.z2 = 0
  }

  public processSample(x: number): number {
    const y = this.b0 * x + this.z1
    this.z1 = this.b1 * x - this.a1 * y + this.z2
    this.z2 = this.b2 * x - this.a2 * y
    return y
  }
}

export interface WidebandFilterFrameResult {
  pcm: Buffer
  rawPreHpfRms: number
  preNotchHpRms: number
  postFilterRms: number
  postFilterPeak: number
  lane2BeepNotchedFrames: number
  pureBeepAttenuatedFrames: number
}

/**
 * v1.6.40 (A1): Cadena de pre-filtrado limpio de banda ancha @ `16,000 Hz` (Pipeline B):
 * 1) Pasa-altos Butterworth de 2.º orden @ `85 Hz` (`Q = 0.7071`) ÚNICAMENTE (`85–7,500 Hz` plano; CERO pasa-bajos, CERO *high-shelf*).
 * 2) Triple *Notch* quirúrgico contra el pitido cuadrado de llegada de Torre 2 (`Lane 2` en Base HME `J7`):
 *    `666.67 Hz` (`Q = 16`), `2,000.0 Hz` (`Q = 22`) y `3,333.33 Hz` (`Q = 26`).
 * 3) Atenuación `-18 dB` (`0.125x`) de cuadros dominados por tono puro de Torre 2 sin habla simultánea, evitando falsos disparos
 *    de VAD mientras voz simultánea como `"Y un champurrado"` pasa íntegra y cristalina.
 */
export class WidebandCleanPreFilter16k {
  private readonly hp85: BiquadDf2T
  private readonly notch60: BiquadDf2T
  private readonly notch180: BiquadDf2T
  private readonly notch445: BiquadDf2T
  private readonly notch667: BiquadDf2T
  private readonly notch2000: BiquadDf2T
  private readonly notch3333: BiquadDf2T
  private prevBeepScale = 1.0

  constructor(fsRate = 16_000) {
    this.hp85 = BiquadDf2T.highPassButterworth(fsRate, 85, Math.SQRT1_2)
    // v1.6.43 (P1 DSP Forensics): notches quirúrgicos ultra-angostos contra hum eléctrico (60/180 Hz) y pitido HME (445 Hz)
    // con Q más alto en 445 Hz (Q=40 -> ancho -3dB de solo 11 Hz) para no comer formantes vocálicos (/u/, /o/ en "champurrado"),
    // y usando energía post-hum/445 como referencia de beep 666.7 Hz en isPureBeep para evitar falsos blanking -18 dB.
    this.notch60 = BiquadDf2T.notch(fsRate, 60.0, 18)
    this.notch180 = BiquadDf2T.notch(fsRate, 180.0, 32)
    this.notch445 = BiquadDf2T.notch(fsRate, 445.0, 42)
    this.notch667 = BiquadDf2T.notch(fsRate, 666.67, 16)
    this.notch2000 = BiquadDf2T.notch(fsRate, 2000.0, 22)
    this.notch3333 = BiquadDf2T.notch(fsRate, 3333.33, 26)
  }

  public reset(): void {
    this.hp85.reset()
    this.notch60.reset()
    this.notch180.reset()
    this.notch445.reset()
    this.notch667.reset()
    this.notch2000.reset()
    this.notch3333.reset()
    this.prevBeepScale = 1.0
  }

  public processFrame(pcm16: Buffer): WidebandFilterFrameResult {
    const n = pcm16 ? pcm16.length >> 1 : 0
    if (n <= 0) {
      return {
        pcm: pcm16,
        rawPreHpfRms: 0,
        preNotchHpRms: 0,
        postFilterRms: 0,
        postFilterPeak: 0,
        lane2BeepNotchedFrames: 0,
        pureBeepAttenuatedFrames: 0,
      }
    }

    const hpFloats = new Float64Array(n)
    const outFloats = new Float64Array(n)
    let rawInputSq = 0
    for (let i = 0; i < n; i++) {
      const x = pcm16.readInt16LE(i * 2) / 32768
      rawInputSq += x * x
      const yHp = this.hp85.processSample(x)
      const yH60 = this.notch60.processSample(yHp)
      const yH180 = this.notch180.processSample(yH60)
      hpFloats[i] = yH180
      const yN445 = this.notch445.processSample(yH180)
      const yN1 = this.notch667.processSample(yN445)
      const yN2 = this.notch2000.processSample(yN1)
      outFloats[i] = this.notch3333.processSample(yN2)
    }

    const subBlock = 640 // 40 ms @ 16 kHz
    let totalPreSq = 0
    let totalPostSq = 0
    let overallPeak = 0
    let lane2BeepNotchedFrames = 0
    let pureBeepAttenuatedFrames = 0

    for (let start = 0; start < n; start += subBlock) {
      const end = Math.min(n, start + subBlock)
      const len = end - start
      const q1End = start + Math.max(1, Math.floor(len * 0.25))
      const q1Len = Math.max(1, q1End - start)
      const q4Start = start + Math.floor(len * 0.75)
      const q4Len = Math.max(1, end - q4Start)
      let preSq = 0
      let postSq = 0
      let q1PostSq = 0
      let q4PreSq = 0
      let q4PostSq = 0
      for (let i = start; i < end; i++) {
        const a = hpFloats[i]
        const c = outFloats[i]
        const a2 = a * a
        const c2 = c * c
        preSq += a2
        postSq += c2
        if (i < q1End) {
          q1PostSq += c2
        }
        if (i >= q4Start) {
          q4PreSq += a2
          q4PostSq += c2
        }
      }
      totalPreSq += preSq
      const preRms = Math.sqrt(preSq / len)
      const postRms = Math.sqrt(postSq / len)
      const q1PostRms = Math.sqrt(q1PostSq / q1Len)
      const q4PostRms = Math.sqrt(q4PostSq / q4Len)
      const minEdgeQuarterPostRms = Math.min(q1PostRms, q4PostRms)
      const removedRatio = preSq > 1e-12 ? Math.max(0, (preSq - postSq) / preSq) : 0
      const q4RemovedRatio = q4PreSq > 1e-12 ? Math.max(0, (q4PreSq - q4PostSq) / q4PreSq) : 0

      if (preRms >= 0.015 && removedRatio >= 0.55) {
        lane2BeepNotchedFrames += 1
      }

      const isPureBeep =
        preRms >= 0.022 &&
        removedRatio >= 0.65 &&
        (postRms < 0.028 || (len >= 160 && q4RemovedRatio >= 0.995))
      const targetScale = isPureBeep ? 0.125 : 1.0 // -18.06 dB pure-tone beep blanking
      if (isPureBeep) pureBeepAttenuatedFrames += 1

      const rampSamples = Math.min(32, len)
      for (let i = start; i < end; i++) {
        const k = i - start
        const scale =
          k < rampSamples && this.prevBeepScale !== targetScale
            ? this.prevBeepScale + ((targetScale - this.prevBeepScale) * (k + 1)) / rampSamples
            : targetScale
        const v = outFloats[i] * scale
        outFloats[i] = v
        totalPostSq += v * v
        const av = Math.abs(v)
        if (av > overallPeak) overallPeak = av
      }
      this.prevBeepScale = targetScale
    }

    const outBuf = Buffer.allocUnsafe(n * 2)
    for (let i = 0; i < n; i++) {
      const clamped = Math.max(-1, Math.min(1, outFloats[i]))
      outBuf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(clamped * 32767))), i * 2)
    }

    return {
      pcm: outBuf,
      rawPreHpfRms: Math.sqrt(rawInputSq / n),
      preNotchHpRms: Math.sqrt(totalPreSq / n),
      postFilterRms: Math.sqrt(totalPostSq / n),
      postFilterPeak: overallPeak,
      lane2BeepNotchedFrames,
      pureBeepAttenuatedFrames,
    }
  }
}

/**
 * Helper puro exportado para barridos de respuesta en frecuencia y pruebas deterministas de `A1`
 * (`85 Hz` Butterworth HPF + triple *Notch* `666.67 / 2000 / 3333.33 Hz` @ `16 kHz` PCM16).
 */
export function applyWidebandCleanInputFilterPcm16(
  pcm16: Buffer,
  state?: WidebandCleanPreFilter16k
): Buffer {
  const filter = state ?? new WidebandCleanPreFilter16k(16_000)
  return filter.processFrame(pcm16).pcm
}

/**
 * v1.6.40 (A2): Normalización suave de ganancia de frase completa para ventana continua `rescuedPcm` (*Dual-Ear*):
 * - Calcula RMS activo sobre cuadros vocales, eleva hacia `targetRms = 0.088` con tope `8.5x` y rodilla `Math.tanh`
 *   por encima de `0.88` (`0.0%` *hard clipping*, sin aplastar transitorios ni inflar siseo).
 */
export function normalizeRescueSpanPcm16(pcm16: Buffer): { pcm: Buffer; appliedGain: number } {
  const samples = pcm16 ? pcm16.length >> 1 : 0
  if (samples <= 0) return { pcm: pcm16, appliedGain: 1.0 }

  const blockSamples = 640
  const totalBlocks = Math.floor(samples / blockSamples)
  let slicePeak = 0
  for (let i = 0; i < samples; i++) {
    const a = Math.abs(pcm16.readInt16LE(i * 2)) / 32768
    if (a > slicePeak) slicePeak = a
  }
  if (slicePeak < 1e-4) return { pcm: pcm16, appliedGain: 1.0 }

  let activeRms = slicePeak * 0.35
  let hpFloor = 0.003
  let p95BlockRms = slicePeak * 0.5
  if (totalBlocks > 0) {
    const blockRms = new Float64Array(totalBlocks)
    for (let b = 0; b < totalBlocks; b++) {
      let sq = 0
      const base = b * blockSamples
      for (let i = 0; i < blockSamples; i++) {
        const v = pcm16.readInt16LE((base + i) * 2) / 32768
        sq += v * v
      }
      blockRms[b] = Math.sqrt(sq / blockSamples)
    }
    const sorted = Array.from(blockRms).sort((a, b) => a - b)
    hpFloor = Math.max(0.0008, sorted[Math.floor(sorted.length * 0.2)] || 0.0012)
    p95BlockRms = Math.max(0.002, sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || activeRms)
    const vadThresh = Math.max(0.0030, hpFloor * 1.85)
    let activeSq = 0
    let activeCount = 0
    for (let b = 0; b < totalBlocks; b++) {
      if (blockRms[b] >= vadThresh * 0.85) {
        activeSq += blockRms[b] * blockRms[b]
        activeCount++
      }
    }
    if (activeCount > 0) {
      activeRms = Math.sqrt(activeSq / activeCount)
    }
  }

  const dynamicMaxGain = hpFloor <= 0.0025 ? 8.5 : RESCUE_MAX_GAIN
  const rawDesiredGain = Math.max(1.0, Math.min(dynamicMaxGain, RESCUE_TARGET_RMS / Math.max(1e-4, activeRms)))
  // v1.6.58 (#1049 Turn 1): acotar por energía vocal real (p95BlockRms) en lugar de un click aislado de 1 muestra;
  // el limitador suave Math.tanh (>0.88) protege 100% contra clipping sin ahogar voces lejanas/bajas.
  const blockPeakCap = 0.34 / Math.max(1e-4, p95BlockRms)
  const appliedGain = Math.max(1.0, Math.min(rawDesiredGain, Math.max(1.0, blockPeakCap)))
  if (appliedGain <= 1.05) {
    return { pcm: pcm16, appliedGain: 1.0 }
  }

  const out = Buffer.allocUnsafe(samples * 2)
  const allowSoftTailLift = hpFloor <= 0.0028 && totalBlocks >= 20 && activeRms < 0.016
  const softSpeechGate = Math.max(0.00225, hpFloor * 1.18)
  let prevGain = appliedGain
  for (let b = 0; b <= totalBlocks; b++) {
    const startSample = b * blockSamples
    const endSample = Math.min(samples, startSample + blockSamples)
    if (startSample >= endSample) break
    let targetBlockGain = appliedGain
    if (allowSoftTailLift && b < totalBlocks) {
      let sq = 0
      for (let i = startSample; i < endSample; i++) {
        const v = pcm16.readInt16LE(i * 2) / 32768
        sq += v * v
      }
      const bRms = Math.sqrt(sq / (endSample - startSample))
      if (bRms >= softSpeechGate && bRms * appliedGain < 0.058) {
        targetBlockGain = Math.min(16.0, appliedGain * 2.15, 0.062 / Math.max(1e-4, bRms))
      }
    }
    const nextGain = prevGain * 0.55 + targetBlockGain * 0.45
    const spanLen = Math.max(1, endSample - startSample)
    for (let i = startSample; i < endSample; i++) {
      const g = prevGain + ((nextGain - prevGain) * (i - startSample)) / spanLen
      const scaled = (pcm16.readInt16LE(i * 2) / 32768) * g
      const lim =
        Math.abs(scaled) <= 0.88
          ? scaled
          : Math.sign(scaled) * (0.88 + 0.10 * Math.tanh((Math.abs(scaled) - 0.88) / 0.10))
      out.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(lim * 32767))), i * 2)
    }
    prevGain = nextGain
  }
  return { pcm: out, appliedGain }
}

/**
 * Nivelador lineal continuo sin bombeo v1.6.40 (`A2` Warm-Resting `2.2x`) sobre señal limpia post-HPF/post-Notch:
 * - Mantiene ganancia tibia en reposo de `2.2x` (`+6.8 dB`) para que consonantes iniciales sordas `/k/, /t/, /p/, /s/, /θ/`
 *   (`"Cuatro"`, `"Can I"`, `"Three"`, `"Aparte"`) jamás sean aplastadas a `1.0x` frente a `5.4x` en la vocal.
 * - Adaptación suave de envolvente (`alpha = 0.12` ataque y liberación suave, `targetRms = 0.085`, `maxGain = 6.0x`).
 * - Techo instantáneo *lookahead* de 40 ms + limitador *soft-knee* `Math.tanh` desde `0.88` (`0.0%` *hard clipping*).
 */
export class SoftLinearLeveler {
  private currentGain = WARM_RESTING_GAIN
  private prevAppliedGain = WARM_RESTING_GAIN
  private noiseFloorRms = 0.0012
  private prevRawRms = 0.0012
  private steadyBlocks = 0
  private speechActiveHoldBlocks = 0
  public steadyUnmodulatedBlocks = 0
  private recentRmsWindow: number[] = []
  private readonly targetRms = STREAM_TARGET_RMS
  private readonly maxGain = STREAM_MAX_GAIN

  public reset(): void {
    this.currentGain = WARM_RESTING_GAIN
    this.prevAppliedGain = WARM_RESTING_GAIN
    this.noiseFloorRms = 0.0012
    this.prevRawRms = 0.0012
    this.steadyBlocks = 0
    this.speechActiveHoldBlocks = 0
    this.steadyUnmodulatedBlocks = 0
    this.recentRmsWindow = []
  }

  public getNoiseFloorRms(): number {
    return this.noiseFloorRms
  }

  public resetOnUnmute(): void {
    this.steadyBlocks = 0
    this.speechActiveHoldBlocks = 0
    this.steadyUnmodulatedBlocks = 0
    this.recentRmsWindow = []
    this.noiseFloorRms = Math.max(0.0008, Math.min(this.noiseFloorRms, 0.016))
    this.prevRawRms = this.noiseFloorRms
    const warmStart = Math.max(1.6, Math.min(WARM_RESTING_GAIN, 0.032 / Math.max(0.001, this.noiseFloorRms)))
    this.currentGain = warmStart
    this.prevAppliedGain = warmStart
  }

  public process(pcm16: Buffer, opts?: { rawPreHpfRms?: number }): LevelerOutput {
    const samples = pcm16.length >> 1
    if (samples <= 0) {
      return { pcm: pcm16, rms: 0, rawRms: 0, noiseFloorRms: this.noiseFloorRms, gain: 1, vadSpeech: false }
    }

    let sumSq = 0
    let peak = 0
    for (let i = 0; i < samples; i++) {
      const s = pcm16.readInt16LE(i * 2) / 32768
      const a = Math.abs(s)
      if (a > peak) peak = a
      sumSq += s * s
    }
    const rawRms = Math.sqrt(sumSq / samples)

    const relDiff = Math.abs(rawRms - this.prevRawRms) / Math.max(0.0004, this.prevRawRms)
    this.prevRawRms = rawRms

    this.recentRmsWindow.push(rawRms)
    if (this.recentRmsWindow.length > 12) {
      this.recentRmsWindow.shift()
    }
    let winMin = rawRms
    let winMax = rawRms
    for (const r of this.recentRmsWindow) {
      if (r < winMin) winMin = r
      if (r > winMax) winMax = r
    }
    const hasSyllabicModulation =
      relDiff >= 0.06 || (this.recentRmsWindow.length >= 4 && winMax > Math.max(1e-5, winMin) * 1.20)
    const lowFrameRumbleDb =
      typeof opts?.rawPreHpfRms === 'number' && opts.rawPreHpfRms > 0
        ? 20 * Math.log10(Math.max(1e-5, opts.rawPreHpfRms) / Math.max(1e-5, rawRms))
        : 0

    // Post-85Hz-HPF el piso real mediano cae a -61.74 dBFS (~0.00082 RMS); solo <= 0.0022 (-53.1 dBFS) es siseo basal puro
    const isLowAmbientHiss = rawRms <= 0.0022 && peak < 0.012
    // v1.7.0 (§B.4.1): salto relativo al piso ambiental (>= +9.5 dB = 3.0x), eliminando CLEAR_SPEECH_RMS_FLOOR = 0.042
    // que absorbía vocales sostenidas de -28.2 dBFS (33.5 dB SNR real) dentro de noiseFloorRms tras 640 ms.
    const isAboveFloorJump = rawRms > Math.max(0.0045, this.noiseFloorRms * 3.0)

    if (!isLowAmbientHiss && relDiff < 0.06 && !hasSyllabicModulation && (lowFrameRumbleDb >= 3.5 || rawRms < 0.022)) {
      this.steadyUnmodulatedBlocks = Math.min(120, this.steadyUnmodulatedBlocks + 1)
    } else if (hasSyllabicModulation || isLowAmbientHiss) {
      this.steadyUnmodulatedBlocks = 0
    }

    const relJumpLimit = isLowAmbientHiss ? 0.28 : 0.14
    if (relDiff >= relJumpLimit || hasSyllabicModulation) {
      this.steadyBlocks = 0
    } else if (rawRms > 0.0015 && !isAboveFloorJump) {
      this.steadyBlocks = Math.min(50, this.steadyBlocks + 1)
    } else {
      this.steadyBlocks = Math.max(0, this.steadyBlocks - 2)
    }

    const isSustainedDieselHumShift =
      this.steadyUnmodulatedBlocks >= 45 && (lowFrameRumbleDb >= 3.5 || rawRms < 0.025)
    const freezeUpwardFloorAdaptation =
      (this.speechActiveHoldBlocks > 0 || rawRms > this.noiseFloorRms * 3.0) && !isSustainedDieselHumShift

    if (rawRms < this.noiseFloorRms) {
      this.noiseFloorRms = this.noiseFloorRms * 0.78 + rawRms * 0.22
    } else if (isLowAmbientHiss && this.speechActiveHoldBlocks === 0) {
      this.noiseFloorRms = this.noiseFloorRms * 0.78 + rawRms * 0.22
    } else if (isSustainedDieselHumShift) {
      this.noiseFloorRms = this.noiseFloorRms * 0.90 + Math.min(rawRms, MAX_AMBIENT_FLOOR_RMS) * 0.10
    } else if (!freezeUpwardFloorAdaptation) {
      this.noiseFloorRms = this.noiseFloorRms * 0.994 + Math.min(rawRms, MAX_AMBIENT_FLOOR_RMS) * 0.006
    }
    this.noiseFloorRms = Math.max(0.0004, Math.min(MAX_AMBIENT_FLOOR_RMS, this.noiseFloorRms))

    const excessRawRms = Math.max(0, rawRms - this.noiseFloorRms * 1.20)
    const dynamicThreshold = Math.max(0.0022, this.noiseFloorRms * 0.95)
    const vadSpeech =
      !isLowAmbientHiss &&
      excessRawRms >= dynamicThreshold &&
      (isAboveFloorJump || this.steadyUnmodulatedBlocks < STEADY_UNMODULATED_HUM_FORCE_CLOSE_BLOCKS)

    if (vadSpeech) {
      this.speechActiveHoldBlocks = 8
    } else {
      this.speechActiveHoldBlocks = Math.max(0, this.speechActiveHoldBlocks - 1)
    }

    // Ganancia continua sin bombeo (A2): reposo tibio 2.2x + adaptación suave alpha = 0.12
    const instantPeakCap = peak > 0.001 ? 0.88 / peak : this.maxGain
    const warmIdleTarget =
      this.steadyUnmodulatedBlocks >= 20 && this.noiseFloorRms > 0.014
        ? Math.max(1.2, Math.min(WARM_RESTING_GAIN, 0.032 / this.noiseFloorRms))
        : WARM_RESTING_GAIN
    if (rawRms >= 0.0045 && (vadSpeech || this.steadyUnmodulatedBlocks < 15)) {
      const desired = Math.max(1.0, Math.min(this.maxGain, this.targetRms / rawRms))
      this.currentGain = this.currentGain + (desired - this.currentGain) * 0.12
    } else {
      this.currentGain = this.currentGain + (warmIdleTarget - this.currentGain) * 0.06
    }

    const effectiveGain = Math.max(0.2, Math.min(this.currentGain, instantPeakCap))
    if (effectiveGain < this.currentGain) {
      this.currentGain = this.currentGain * 0.65 + effectiveGain * 0.35
    }
    const startGain = Math.min(this.prevAppliedGain, instantPeakCap)
    this.prevAppliedGain = effectiveGain

    let outPcm = pcm16
    if (Math.abs(effectiveGain - 1.0) > 0.02 || Math.abs(startGain - 1.0) > 0.02) {
      outPcm = Buffer.allocUnsafe(pcm16.length)
      const denom = Math.max(1, samples - 1)
      for (let i = 0; i < samples; i++) {
        const g = startGain + ((effectiveGain - startGain) * i) / denom
        const scaled = (pcm16.readInt16LE(i * 2) / 32768) * g
        const limited =
          Math.abs(scaled) <= 0.88
            ? scaled
            : Math.sign(scaled) * (0.88 + 0.10 * Math.tanh((Math.abs(scaled) - 0.88) / 0.10))
        outPcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(limited * 32767))), i * 2)
      }
    }

    const speechOutRms = vadSpeech ? rawRms * effectiveGain : excessRawRms * effectiveGain
    return {
      pcm: outPcm,
      rms: speechOutRms,
      rawRms,
      noiseFloorRms: this.noiseFloorRms,
      gain: effectiveGain,
      vadSpeech,
    }
  }
}

function normalizeGeminiLangCode(raw?: string | null): KoreLang | null {
  if (!raw) return null
  const low = raw.toLowerCase()
  if (low.startsWith('es')) return 'es'
  if (low.startsWith('en')) return 'en'
  return null
}

/** Limpia etiquetas acústicas no verbales (`[noise]`, `[siren]`, `(cough)`), quita puntuación inicial huérfana (`. Es todo.`) y descarta solo puntuación. */
export function cleanTranscriptFragment(raw: string): string {
  const stripped = String(raw || '')
    .replace(/\u0000/g, '')
    .replace(STRIP_INLINE_NOISE_TAG_RE, ' ')
    // v1.7.1: eliminar marcas de tiempo ASR ("00:00", "00:01") sin tocar horas reales ("a las 4:00", "at 8:00")
    .replace(/(?<!\b(?:las|at|until|till|around|como|de|from|to|a)\s+)\[?0?0:\d{2}(?:\.\d+)?\]?(?=\s|$|[.,!?;:])/gi, ' ')
    .replace(
      /\b(uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce|one|two|three|four|five|six|seven|eight|nine|ten)(tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|horchatas?|jamaicas?|tamarindos?|champurrados?)\b/gi,
      '$1 $2'
    )
    .replace(
      /\b(?:un|una)\s+(dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce)\s+(tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?)\b/gi,
      '$1 $2'
    )
    .replace(/^[.,!?;:…\-—~*\s]+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!stripped || NON_SPEECH_TAG_RE.test(stripped)) return ''
  // Exigir al menos 1 letra o dígito real
  if (!/[\p{L}\p{N}]/u.test(stripped)) return ''
  // v1.7.0 (§B.3.4): Rechazar alucinaciones cortas en idiomas ajenos (polaco "Dobrze"/"No jest", portugués, cirílico, CJK, etc.)
  if (isForeignNonEsEnHallucination(stripped)) return ''
  return stripped
}

export class KoreNativeTranscriber extends EventEmitter {
  private readonly ai: GoogleGenAI
  private readonly rescueAi: GoogleGenAI
  private readonly preFilter = new WidebandCleanPreFilter16k(16_000)
  private readonly leveler = new SoftLinearLeveler()
  private session: Session | null = null
  private active = false
  private muted = false
  private lastUnmutedAtMs = 0
  private connEpoch = 0
  private lastSentAtMs = 0
  private lastInterim = ''
  private interimIdleTimer: ReturnType<typeof setTimeout> | null = null
  private postFlushFallbackTimer: ReturnType<typeof setTimeout> | null = null
  private unheardTurnTimer: ReturnType<typeof setTimeout> | null = null
  private lastPromotedFallback: { text: string; atMs: number } | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pendingCoalescedFinal: {
    text: string
    lang: KoreLang | null
    startedAtMs: number
    merges: number
    pcmParts: Buffer[]
  } | null = null
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempts = 0
  private lastSpeechAtMs = 0
  private speechBlocksInTurn = 0
  private voiceEnergyBlocksInTurn = 0
  private maxVoiceRawRmsInTurn = 0
  private ignoreUnheardUntilMs = 0
  private preRollChunks: Buffer[] = []
  private turnPcmChunks: Buffer[] = []
  private rescueSeq = 0
  private rescueInFlight = false
  private rescueAbort: AbortController | null = null
  private lastAssistantPrompt = ''
  private lastAssistantPromptAtMs = 0
  private activeExpectation: ActiveEarExpectation | null = null
  private lastFinalRawPcm: Buffer | null = null
  private lastFinalVoiceBlocks = 0
  private reverifyInFlight = false
  private speechOpen = false
  private flushScheduled = false
  private explicitlyClosed = false
  private mutedSilentTailRing: Array<{ pcm: Buffer; refRms: number; rawRms: number }> = []
  private silentRefDrainFrames = 0
  private sawActiveRefInMuteWindow = false
  private audioSentSinceStreamEnd = false
  private turnSeq = 0
  private lastInterimTurnSeq = -1
  private unmutedFramesInCurrentTurn = 0
  private lastTurnFinalText = ''
  private speechOpenedAtMs = 0
  private continuousVadOpenMs = 0
  private closingUnheardCountInCar = 0
  private unmutedRingChunks: Buffer[] = []
  private unmutedRingBaseSeq = 0
  private firstVoiceFrameSeq = -1
  private lastVoiceFrameSeq = -1
  private turnVoiceFrameRmsList: number[] = []
  private turnVoicePreHpfRmsList: number[] = []
  private turnAllFrameRmsList: number[] = []
  private turnAllPreHpfRmsList: number[] = []
  private recentPostFilterRms3: number[] = []
  private maxVoicePeakAmpInTurn = 0
  private maxObservedPeakAmpInTurn = 0
  private lane2BeepNotchedFramesInTurn = 0
  private lastTurnAcoustics: TurnAcousticMetrics | null = null
  private liveWsInterimAcceptedInTurn = false
  private maxVadProtectedRescueSeq = -1
  private postUnmuteEchoGuardSeq = -1
  private sessionLang: KoreLang = 'es'
  private sessionLangLocked = false
  private turnAlreadyPaidDanglingVadWait = false
  private speculativeRescueLaunchedInTurn = false
  private speculativeRescueSeq = -1
  private speculativeRescueTurnOpened = false
  private speculativeBufferedOutcome: (() => void) | null = null
  private committedFlushRescueAborts = new Map<number, AbortController>()
  private lastCommittedFlushAtMs = 0

  constructor(private readonly opts: KoreNativeTranscriberOptions) {
    super()
    this.ai = new GoogleGenAI({
      apiKey: opts.apiKey,
      httpOptions: { apiVersion: 'v1beta' },
    })
    this.rescueAi = new GoogleGenAI({
      apiKey: opts.apiKey,
    })
  }

  public isActive(): boolean {
    return this.active && this.session !== null
  }

  public get isMuted(): boolean {
    return this.muted
  }

  /** v1.6.42 (#8342707d): indica si Dual-Ear está en espera/en vuelo para evitar que el nudge de silencio interrumpa una respuesta recién dicha. */
  public isRescueInFlight(): boolean {
    return this.rescueInFlight || this.reverifyInFlight || this.unheardTurnTimer !== null
  }

  public getTurnSeq(): number {
    return this.turnSeq
  }

  private extractTrailingEchoFreeMutedTail(): Buffer[] {
    const out: Buffer[] = []
    for (let i = this.mutedSilentTailRing.length - 1; i >= 0; i--) {
      const entry = this.mutedSilentTailRing[i]
      if (entry.refRms < SILENT_TAIL_REPLAY_MAX_REF_RMS && entry.rawRms < SILENT_TAIL_MAX_SPEAKER_LEAK_RMS) {
        out.push(entry.pcm)
      } else {
        break
      }
    }
    out.reverse()
    return out
  }

  public getMutedSilentTailCount(): number {
    return this.extractTrailingEchoFreeMutedTail().length
  }

  /** v1.7.0 (§B.3.4): Sincroniza el idioma activo y estado de bloqueo desde `KoreOrderBrain`. */
  public setSessionLanguageState(lang: KoreLang, langLocked: boolean): void {
    this.sessionLang = lang === 'en' ? 'en' : 'es'
    this.sessionLangLocked = Boolean(langLocked)
  }

  /**
   * v1.7.0 (§B.1.1): Detecta habla activa o turno en vuelo del cliente para abortar TTS en `onBeforeFirstAudioChunk`
   * con `0` bytes emitidos antes de mutear el micrófono.
   */
  public hasActiveOrPendingCustomerSpeech(_withinMs = 450): boolean {
    if (!this.isReadyForAudio()) return false
    if (this.lastInterim.trim().length > 0) return true
    if ((this.pendingCoalescedFinal?.text.trim().length ?? 0) > 0) return true
    if (this.postFlushFallbackTimer !== null) return true
    return false
  }

  /** v1.7.0 (§B.1.1): Emite de inmediato cualquier `pendingCoalescedFinal` acumulado antes de mutear. */
  public flushPendingCoalescedFinalImmediate(): boolean {
    const pending = this.pendingCoalescedFinal
    if (!pending || !pending.text.trim()) {
      this.clearCoalesceFinal()
      return false
    }
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer)
      this.coalesceTimer = null
    }
    this.pendingCoalescedFinal = null
    this.opts.onLog?.(`[Transcriber] Flushed pending coalesced FINAL immediately before mute: "${pending.text}"`)
    const mergedPcm = pending.pcmParts.length > 0 ? Buffer.concat(pending.pcmParts) : null
    this.emitFinalTranscript(pending.text, pending.lang, Date.now(), mergedPcm, false)
    return true
  }

  public getSilentRefDrainFrames(): number {
    return this.silentRefDrainFrames
  }

  public getLastTurnFinalText(): string {
    return this.lastTurnFinalText
  }

  public getLastTurnAcoustics(): TurnAcousticMetrics | null {
    return this.lastTurnAcoustics
  }

  private resetTurnRingAndAcoustics(clearRingBuffer: boolean): void {
    if (clearRingBuffer) {
      this.unmutedRingChunks = []
      this.unmutedRingBaseSeq = 0
      this.postUnmuteEchoGuardSeq = -1
    }
    this.firstVoiceFrameSeq = -1
    this.lastVoiceFrameSeq = -1
    this.turnVoiceFrameRmsList = []
    this.turnVoicePreHpfRmsList = []
    this.turnAllFrameRmsList = []
    this.turnAllPreHpfRmsList = []
    this.recentPostFilterRms3 = []
    this.maxVoicePeakAmpInTurn = 0
    this.maxObservedPeakAmpInTurn = 0
    this.lane2BeepNotchedFramesInTurn = 0
    this.liveWsInterimAcceptedInTurn = false
    this.speculativeRescueLaunchedInTurn = false
    this.speculativeRescueSeq = -1
    this.speculativeRescueTurnOpened = false
    this.speculativeBufferedOutcome = null
  }

  private computeCurrentProsodyDropRatio(): number | undefined {
    if (this.recentPostFilterRms3.length === 0 || this.turnVoiceFrameRmsList.length === 0) return undefined
    const last3FramesRms =
      this.recentPostFilterRms3.reduce((s, v) => s + v, 0) / this.recentPostFilterRms3.length
    const sorted = [...this.turnVoiceFrameRmsList].sort((a, b) => a - b)
    const p90Idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * 0.9)))
    const turnP90VoiceRms = Math.max(1e-4, sorted[p90Idx] || 1e-4)
    return last3FramesRms / turnP90VoiceRms
  }

  private snapshotCurrentTurnAcoustics(): TurnAcousticMetrics | null {
    if (this.turnVoiceFrameRmsList.length === 0 && this.turnAllFrameRmsList.length === 0) {
      return null
    }
    const useVoiceList = this.turnVoiceFrameRmsList.length > 0
    const activeList = useVoiceList ? this.turnVoiceFrameRmsList : this.turnAllFrameRmsList
    const activePreHpfList = useVoiceList ? this.turnVoicePreHpfRmsList : this.turnAllPreHpfRmsList
    const sorted = [...activeList].sort((a, b) => a - b)
    const p90Idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * 0.9)))
    const p90Rms = Math.max(1e-5, sorted[p90Idx] || 1e-5)
    let lowRumbleRatioDb = 0
    if (activePreHpfList.length > 0) {
      const sortedPre = [...activePreHpfList].sort((a, b) => a - b)
      const preIdx = Math.min(sortedPre.length - 1, Math.max(0, Math.floor((sortedPre.length - 1) * 0.9)))
      const p90PreHpfRms = Math.max(1e-5, sortedPre[preIdx] || p90Rms)
      lowRumbleRatioDb = Number(Math.max(0, 20 * Math.log10(p90PreHpfRms / p90Rms)).toFixed(2))
    }
    const peakAmp = Math.max(
      p90Rms,
      useVoiceList ? this.maxVoicePeakAmpInTurn : this.maxObservedPeakAmpInTurn
    )
    const floorRms = Math.max(1e-5, this.leveler.getNoiseFloorRms())
    const toDb = (lin: number): number =>
      Number(Math.max(-96, Math.min(0, 20 * Math.log10(Math.max(1e-5, lin)))).toFixed(2))
    const speechPeakDbFs = toDb(peakAmp)
    const speechP90DbFs = toDb(p90Rms)
    const noiseFloorHp85DbFs = toDb(floorRms)
    const snrHp85Db = Number((speechP90DbFs - noiseFloorHp85DbFs).toFixed(2))
    return {
      speechPeakDbFs,
      speechP90DbFs,
      noiseFloorHp85DbFs,
      snrHp85Db,
      lane2BeepNotchedFrames: this.lane2BeepNotchedFramesInTurn,
      lowRumbleRatioDb,
    }
  }

  /**
   * v1.6.40 (A3): Recorta la ventana continua `[firstVoiceIdx - 8 .. lastVoiceIdx + 6]` (`+320 ms` pre-onset
   * + `+240 ms` post-tail) desde el anillo circular `12 s` post-HPF/notch, devolviendo también `spanFrames` real.
   */
  private sliceContinuousRescuedSpan(): { rescuedPcm: Buffer | null; spanFrames: number } {
    const ringLen = this.unmutedRingChunks.length
    if (
      ringLen > 0 &&
      this.firstVoiceFrameSeq >= 0 &&
      this.lastVoiceFrameSeq >= this.firstVoiceFrameSeq
    ) {
      const firstVoiceIdx = Math.max(0, this.firstVoiceFrameSeq - this.unmutedRingBaseSeq)
      const lastVoiceIdx = Math.min(ringLen - 1, this.lastVoiceFrameSeq - this.unmutedRingBaseSeq)
      if (lastVoiceIdx >= firstVoiceIdx) {
        let sliceStartIdx = Math.max(0, firstVoiceIdx - RESCUE_SPAN_PRE_ONSET_FRAMES)
        if (this.postUnmuteEchoGuardSeq >= 0 && this.firstVoiceFrameSeq >= this.postUnmuteEchoGuardSeq) {
          const guardIdx = Math.max(0, this.postUnmuteEchoGuardSeq - this.unmutedRingBaseSeq)
          if (guardIdx <= firstVoiceIdx) {
            sliceStartIdx = Math.max(sliceStartIdx, guardIdx)
          }
        }
        // v1.6.58 (#1049 Turn 1): extender cola vocal hasta +28 cuadros (1.12 s) si el cliente baja el volumen al final
        // de la oración ("...de milanesa?" a rms=0.0033 vs nf=0.0021, justo debajo de vadSpeech=0.0046).
        const softTailMinRms = Math.max(0.0028, this.leveler.getNoiseFloorRms() * 1.42)
        const maxSoftScanIdx = Math.min(ringLen - 1, lastVoiceIdx + 28)
        let effectiveLastVoiceIdx = lastVoiceIdx
        for (let scanIdx = lastVoiceIdx + 1; scanIdx <= maxSoftScanIdx; scanIdx++) {
          if (computeRawPcm16Rms(this.unmutedRingChunks[scanIdx]) >= softTailMinRms) {
            effectiveLastVoiceIdx = scanIdx
          }
        }
        const hadSoftTrailingSpeech = effectiveLastVoiceIdx > lastVoiceIdx
        const postTailFrames = hadSoftTrailingSpeech
          ? Math.max(RESCUE_SPAN_POST_TAIL_FRAMES, 18)
          : isShortAnswerOrClosingExpectation(this.activeExpectation, this.lastAssistantPrompt)
            ? Math.max(RESCUE_SPAN_POST_TAIL_FRAMES, 10)
            : RESCUE_SPAN_POST_TAIL_FRAMES
        const sliceEndIdx = Math.min(ringLen - 1, effectiveLastVoiceIdx + postTailFrames)
        const sliced = this.unmutedRingChunks.slice(sliceStartIdx, sliceEndIdx + 1)
        const spanFrames = effectiveLastVoiceIdx - firstVoiceIdx + 1
        return {
          rescuedPcm: sliced.length > 0 ? Buffer.concat(sliced) : null,
          spanFrames,
        }
      }
    }
    if (this.turnPcmChunks.length > 0) {
      const fallbackPcm = Buffer.concat(this.turnPcmChunks)
      const approxFrames = Math.max(1, Math.round((fallbackPcm.length >> 1) / 640))
      return { rescuedPcm: fallbackPcm, spanFrames: Math.max(this.voiceEnergyBlocksInTurn, approxFrames) }
    }
    return { rescuedPcm: null, spanFrames: 0 }
  }

  private pushCleanFrameToRing(cleanPcm16: Buffer): number {
    this.unmutedRingChunks.push(cleanPcm16)
    while (this.unmutedRingChunks.length > RESCUE_MAX_TURN_CHUNKS) {
      this.unmutedRingChunks.shift()
      this.unmutedRingBaseSeq += 1
    }
    return this.unmutedRingBaseSeq + this.unmutedRingChunks.length - 1
  }

  private isReadyForAudio(): boolean {
    return this.active || !this.explicitlyClosed
  }

  /**
   * v1.7.0 (§B.2): Anillo continuo pre-unmute de 16 cuadros (640 ms) etiquetado con `{ pcm, refRms, rawRms }`.
   * JAMÁS purga todo el anillo cuando `refRms >= 0.006`: al ejecutar `setMuted(false)` se reproduce el sufijo
   * contiguo libre de eco (`refRms < 0.008 && rawRms < SILENT_TAIL_MAX_SPEAKER_LEAK_RMS`).
   */
  private recordMutedSilentTailFrame(rawPcm16: Buffer, refRms?: number): void {
    if (!rawPcm16 || rawPcm16.length < 2) return
    const safeRefRms = typeof refRms === 'number' && Number.isFinite(refRms) ? refRms : 0
    const rawRms = computeRawPcm16Rms(rawPcm16)
    if (safeRefRms >= SILENT_TAIL_MAX_REF_RMS) {
      this.sawActiveRefInMuteWindow = true
      this.silentRefDrainFrames = 0
    } else if (rawRms >= SILENT_TAIL_MAX_SPEAKER_LEAK_RMS) {
      this.silentRefDrainFrames = 0
    } else {
      this.silentRefDrainFrames += 1
    }
    this.mutedSilentTailRing.push({
      pcm: Buffer.from(rawPcm16),
      refRms: safeRefRms,
      rawRms,
    })
    while (this.mutedSilentTailRing.length > SILENT_TAIL_PREROLL_MAX_CHUNKS) {
      this.mutedSilentTailRing.shift()
    }
  }

  /** Registra la última pregunta/frase hablada por Kora para dar contexto sin inventar palabras al Oído Dual. */
  public setLastAssistantPrompt(text: string): void {
    const cleaned = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 140)
    this.lastAssistantPrompt = cleaned
    this.lastAssistantPromptAtMs = cleaned ? Date.now() : 0
  }

  /** v1.6.30: Registra el paso activo del menú para el Oído Guiado por Estado (*State-Aware Contextual Ear*). */
  public setActiveExpectation(exp: ActiveEarExpectation | null): void {
    this.activeExpectation = exp
  }

  /**
   * Indica si el cliente está hablando o tuvo actividad vocal/interim reciente (`withinMs`, default 2.5 s).
   * Evita que el aviso de silencio (`silenceNudgeTimer`) interrumpa y mutée el micrófono en medio del Turno 1 (#728).
   */
  public isSpeechActiveRecently(withinMs = 2_500): boolean {
    if (!this.active || this.muted) return false
    if (this.speechOpen || this.rescueInFlight) return true
    if (this.lastInterim.trim().length > 0) return true
    return this.lastSpeechAtMs > 0 && Date.now() - this.lastSpeechAtMs < withinMs
  }

  private cancelActiveRescue(forceCancelMaxVad = true): void {
    if (forceCancelMaxVad && this.committedFlushRescueAborts.size > 0) {
      for (const ac of this.committedFlushRescueAborts.values()) {
        try {
          ac.abort()
        } catch {
          // noop
        }
      }
      this.committedFlushRescueAborts.clear()
    }
    if (!forceCancelMaxVad && this.rescueInFlight && this.rescueSeq === this.maxVadProtectedRescueSeq) {
      return
    }
    this.maxVadProtectedRescueSeq = -1
    this.speculativeRescueLaunchedInTurn = false
    this.speculativeRescueSeq = -1
    this.speculativeRescueTurnOpened = false
    this.speculativeBufferedOutcome = null
    this.rescueSeq++
    this.rescueInFlight = false
    if (this.rescueAbort) {
      try {
        this.rescueAbort.abort()
      } catch {
        // noop
      }
      this.rescueAbort = null
    }
  }

  public setMuted(muted: boolean, opts?: { afterAbruptFlush?: boolean }): void {
    const prevMuted = this.muted
    if (muted && !prevMuted && this.pendingCoalescedFinal && this.pendingCoalescedFinal.text.trim().length > 0) {
      // v1.7.0 (§B.1.1): jamás borrar pendingCoalescedFinal sin emitirlo antes de mutear
      this.flushPendingCoalescedFinalImmediate()
    }
    this.muted = muted
    if (muted) {
      this.silentRefDrainFrames = 0
      this.sawActiveRefInMuteWindow = false
      this.mutedSilentTailRing = []
    }
    if (muted && !prevMuted) {
      const shouldEndStream = this.lastInterim.trim().length > 0 || this.audioSentSinceStreamEnd
      this.turnSeq++
      this.lastInterimTurnSeq = -1
      this.unmutedFramesInCurrentTurn = 0
      this.speechOpen = false
      this.speechOpenedAtMs = 0
      this.continuousVadOpenMs = 0
      this.speechBlocksInTurn = 0
      this.voiceEnergyBlocksInTurn = 0
      this.maxVoiceRawRmsInTurn = 0
      this.turnAlreadyPaidDanglingVadWait = false
      this.preRollChunks = []
      this.turnPcmChunks = []
      this.resetTurnRingAndAcoustics(true)
      this.flushScheduled = false
      this.lastInterim = ''
      this.clearInterimTimer()
      this.clearPostFlushFallbackTimer()
      this.clearUnheardTurnTimer()
      this.clearCoalesceFinal()
      this.cancelActiveRescue(true)
      if (shouldEndStream && this.active && this.session) {
        try {
          this.session.sendRealtimeInput({ audioStreamEnd: true })
          this.audioSentSinceStreamEnd = false
          this.lastSentAtMs = Date.now()
        } catch {
          // noop
        }
      } else {
        this.audioSentSinceStreamEnd = false
      }
    } else if (!muted && prevMuted) {
      const afterAbruptFlush = Boolean(opts?.afterAbruptFlush)
      const echoFreeTail = afterAbruptFlush ? [] : this.extractTrailingEchoFreeMutedTail()
      this.mutedSilentTailRing = []
      this.leveler.resetOnUnmute()
      this.turnSeq++
      this.lastInterimTurnSeq = -1
      this.unmutedFramesInCurrentTurn = 0
      this.lastUnmutedAtMs = Date.now()
      this.ignoreUnheardUntilMs = echoFreeTail.length > 0 ? 0 : this.lastUnmutedAtMs + (afterAbruptFlush ? 40 : 0)
      this.lastInterim = ''
      this.speechOpen = false
      this.speechOpenedAtMs = 0
      this.continuousVadOpenMs = 0
      this.voiceEnergyBlocksInTurn = 0
      this.maxVoiceRawRmsInTurn = 0
      this.turnAlreadyPaidDanglingVadWait = false
      this.preRollChunks = []
      this.turnPcmChunks = []
      this.resetTurnRingAndAcoustics(true)

      // v1.7.0 (§B.2): +0 cuadros (0 ms) tras MSG_PLAYBACK_DONE normal; +2 cuadros (80 ms) solo tras CMD_FLUSH_OUT abrupto
      const echoGuardFrames = afterAbruptFlush ? 2 : 0

      if (echoFreeTail.length > 0 && this.isReadyForAudio()) {
        let tailPeakRms = 0
        for (const frame of echoFreeTail) {
          const rms = computeRawPcm16Rms(frame)
          if (rms > tailPeakRms) tailPeakRms = rms
        }
        const onsetMinRms = Math.max(
          SILENT_TAIL_MIN_SPEECH_PEAK_RMS,
          this.leveler.getNoiseFloorRms() * 2.2
        )
        if (tailPeakRms >= onsetMinRms) {
          this.opts.onLog?.(
            `[Transcriber] Replaying ${echoFreeTail.length} echo-free pre-unmute ring frames (${echoFreeTail.length * 40}ms, peakRms=${tailPeakRms.toFixed(4)} >= ${onsetMinRms.toFixed(4)})`
          )
          for (const frame of echoFreeTail) {
            if (frame.length > 0) this.pushPcm16(frame)
          }
        } else {
          const cleanPreRoll = echoFreeTail
            .slice(-RESCUE_PREROLL_CHUNKS)
            .map((fr) => this.preFilter.processFrame(fr).pcm)
          this.preRollChunks = cleanPreRoll
          for (const cleanFr of cleanPreRoll) {
            this.pushCleanFrameToRing(cleanFr)
          }
          this.postUnmuteEchoGuardSeq =
            echoGuardFrames > 0 ? this.unmutedRingBaseSeq + this.unmutedRingChunks.length + echoGuardFrames : 0
        }
      } else {
        this.postUnmuteEchoGuardSeq = this.unmutedRingBaseSeq + echoGuardFrames
      }
    }
  }

  /**
   * v1.6.16: inyecta audio crudo previo (pre-roll <= 600 ms) capturado durante un barge-in confirmado
   * para no perder la primera sílaba del cliente ("Salsa roja...", "No...").
   */
  public pushPreRollAfterBargeIn(chunks: Buffer[]): void {
    if (!this.active || this.muted || chunks.length === 0) return
    this.ignoreUnheardUntilMs = 0
    for (const chunk of chunks) {
      if (chunk.length > 0) this.pushPcm16(chunk)
    }
  }

  public async openForCar(): Promise<void> {
    await this.closeForCar()
    const myEpoch = ++this.connEpoch
    this.explicitlyClosed = false
    this.active = true
    this.muted = false
    this.preFilter.reset()
    this.leveler.reset()
    this.lastInterim = ''
    this.speechOpen = false
    this.speechOpenedAtMs = 0
    this.continuousVadOpenMs = 0
    this.speechBlocksInTurn = 0
    this.voiceEnergyBlocksInTurn = 0
    this.maxVoiceRawRmsInTurn = 0
    this.ignoreUnheardUntilMs = 0
    this.preRollChunks = []
    this.turnPcmChunks = []
    this.resetTurnRingAndAcoustics(true)
    this.lastTurnAcoustics = null
    this.mutedSilentTailRing = []
    this.turnAlreadyPaidDanglingVadWait = false
    this.silentRefDrainFrames = 0
    this.sawActiveRefInMuteWindow = false
    this.audioSentSinceStreamEnd = false
    this.turnSeq = 0
    this.lastInterimTurnSeq = -1
    this.unmutedFramesInCurrentTurn = 0
    this.lastTurnFinalText = ''
    this.closingUnheardCountInCar = 0
    this.flushScheduled = false
    this.clearUnheardTurnTimer()
    this.cancelActiveRescue(true)
    this.reconnectAttempts = 0
    await this.connectWebSocket(myEpoch)
  }

  private scheduleReconnect(expectedEpoch: number): void {
    if (!this.active || expectedEpoch !== this.connEpoch) return
    if (this.reconnectTimer || this.reconnectAttempts >= 4) return
    const delayMs = Math.min(4000, 600 * Math.pow(2, this.reconnectAttempts++))
    this.opts.onLog?.(`[Transcriber] Reconnecting mid-car in ${delayMs}ms (attempt ${this.reconnectAttempts}/4)...`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.active || expectedEpoch !== this.connEpoch) return
      void this.connectWebSocket(expectedEpoch).catch((e: unknown) => {
        this.opts.onLog?.(`[Transcriber] Reconnect attempt ${this.reconnectAttempts} failed: ${e instanceof Error ? e.message : String(e)}`)
        // Encadenar intentos #2..#4 si el intento actual falló antes de abrir el socket
        this.scheduleReconnect(expectedEpoch)
      })
    }, delayMs)
  }

  private async connectWebSocket(expectedEpoch: number): Promise<void> {
    if (!this.active || expectedEpoch !== this.connEpoch) return

    let createdSession: Session | null = null
    let resolveSetupComplete: (() => void) | null = null
    const setupCompletePromise = new Promise<void>((resolve) => {
      resolveSetupComplete = resolve
    })
    const markSetupResolved = () => {
      if (resolveSetupComplete) {
        const fn = resolveSetupComplete
        resolveSetupComplete = null
        fn()
      }
    }

    const session = await this.ai.live.connect({
      model: 'gemini-transcribe-live-1',
      config: {
        responseModalities: [Modality.TEXT],
        inputAudioTranscription: {
          mode: AudioTranscriptionConfigMode.VERBATIM,
          languageCodes: ['es-US', 'en-US'],
          customVocabulary: this.opts.customVocabulary,
        },
      },
      callbacks: {
        onopen: () => {
          if (expectedEpoch !== this.connEpoch || !this.active) return
          this.reconnectAttempts = 0
          this.opts.onLog?.('[Transcriber] Connected to gemini-transcribe-live-1 (es-US/en-US + customVocab)')
        },
        onmessage: (msg) => {
          if (expectedEpoch !== this.connEpoch || !this.active) return
          if ((msg as { setupComplete?: unknown })?.setupComplete) {
            markSetupResolved()
          }
          if (createdSession && this.session !== createdSession) return
          this.handleLiveServerMessage(msg, expectedEpoch)
        },
        onerror: (err) => {
          markSetupResolved()
          if (expectedEpoch !== this.connEpoch) return
          const msg = err?.message || String(err)
          this.opts.onLog?.(`[Transcriber] WS error: ${msg}`)
          if (this.listenerCount('error') > 0) {
            this.emit('error', msg)
          }
        },
        onclose: (ev) => {
          markSetupResolved()
          if (expectedEpoch !== this.connEpoch) return
          this.opts.onLog?.(`[Transcriber] WS closed (code=${ev?.code ?? '?'} reason=${ev?.reason ?? ''})`)
          if (createdSession && this.session === createdSession) this.session = null
          this.scheduleReconnect(expectedEpoch)
        },
      },
    })

    createdSession = session
    if (!this.active || expectedEpoch !== this.connEpoch) {
      markSetupResolved()
      try {
        session.close()
      } catch {
        // noop
      }
      return
    }
    this.session = session
    this.lastSentAtMs = Date.now()

    // Esperar setupComplete (máx. 1,500 ms) y pre-calentar el VAD en la nube con 400 ms (10 × 40 ms) de comfort noise -60 dB
    let setupTimer: ReturnType<typeof setTimeout> | null = null
    await Promise.race([
      setupCompletePromise,
      new Promise<void>((resolve) => {
        setupTimer = setTimeout(resolve, SETUP_COMPLETE_TIMEOUT_MS)
      }),
    ])
    if (setupTimer) clearTimeout(setupTimer)

    if (this.active && expectedEpoch === this.connEpoch && this.session === session) {
      for (let i = 0; i < PREWARM_COMFORT_FRAMES; i++) {
        try {
          const warmFrame = createComfortNoisePcm16(1280, COMFORT_NOISE_AMP_PCM16)
          session.sendRealtimeInput({
            audio: { data: warmFrame.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
          })
        } catch {
          break
        }
      }
      this.lastSentAtMs = Date.now()
    }
  }

  /**
   * Procesa mensajes `serverContent` del stream `gemini-transcribe-live-1`:
   * - `A4`: Acepta `interim` léxicamente distinto aunque `voiceEnergyBlocksInTurn === 0` (`"regular?"`).
   * - `A3`: JAMÁS borra `turnPcmChunks` ni `voiceEnergyBlocksInTurn` cuando llega `inputTranscription` vacío / `[noise]` a mitad de turno.
   */
  public handleLiveServerMessage(
    msg: {
      serverContent?: {
        interimInputTranscription?: { text?: string | null } | null
        inputTranscription?: { text?: string | null; languageCode?: string | null } | null
      } | null
    },
    expectedEpoch = this.connEpoch
  ): void {
    if (expectedEpoch !== this.connEpoch || !this.active) return
    const sc = msg?.serverContent
    if (!sc) return

    if (sc.interimInputTranscription?.text) {
      if (this.muted || this.unmutedFramesInCurrentTurn === 0) return
      const cleanedInterim = cleanTranscriptFragment(sc.interimInputTranscription.text)
      if (cleanedInterim) {
        if (
          isStaleCarryoverInterim(
            cleanedInterim,
            this.lastTurnFinalText,
            this.voiceEnergyBlocksInTurn,
            this.turnSeq,
            this.turnSeq,
            { allowZeroVoiceBlocksWhenLexicallyDistinct: true }
          ) &&
          normalizeForStaleInterimCheck(this.lastTurnFinalText).length > 0
        ) {
          this.opts.onLog?.(
            `[Transcriber] Ignored stale carryover interim packet: "${cleanedInterim}" (prevFinal="${this.lastTurnFinalText.slice(-40)}")`
          )
          return
        }
        this.lastInterim = cleanedInterim
        this.lastInterimTurnSeq = this.turnSeq
        this.liveWsInterimAcceptedInTurn = true
        this.clearUnheardTurnTimer()
        this.cancelActiveRescue(false)
        this.extendCoalesceTimerIfActive()
        this.emit(
          'interim',
          this.pendingCoalescedFinal ? `${this.pendingCoalescedFinal.text} ${this.lastInterim}` : this.lastInterim
        )
        const ep = computePragmaticEndpointMs({
          lastInterim: cleanedInterim,
          activeExpectation: this.activeExpectation,
          voiceEnergyBlocksInTurn: this.voiceEnergyBlocksInTurn,
          prosodyDropRatio: this.computeCurrentProsodyDropRatio(),
        })
        this.armInterimIdleFlush(ep.vadSilenceMs)
      }
    }

    if (sc.inputTranscription && typeof sc.inputTranscription.text === 'string') {
      const rawTrText = sc.inputTranscription.text
      const text = cleanTranscriptFragment(rawTrText)
      const lang = normalizeGeminiLangCode(sc.inputTranscription.languageCode)
      if (!text) {
        // v1.6.40 (A3 BUG_03 fix): NUNCA borrar turnPcmChunks, anillo continuo ni voiceEnergyBlocksInTurn
        // cuando Gemini emite un paquete inputTranscription vacío ("") o [noise] a mitad de oración ("Can I get four tacos de asada?")!
        if (rawTrText.trim().length > 0) {
          this.opts.onLog?.(
            `[Transcriber] Ignored non-speech inputTranscription mid-turn (buffer preserved, chunks=${this.turnPcmChunks.length}): "${rawTrText.trim().slice(0, 60)}"`
          )
        }
        return
      }

      const { rescuedPcm, spanFrames } = this.sliceContinuousRescuedSpan()
      const approxDurationMs = Math.max(this.voiceEnergyBlocksInTurn * 40, spanFrames * 40)
      if (
        isSuspiciousCrossLangShortHallucination({
          transcript: text,
          sessionLang: this.sessionLang,
          langLocked: this.sessionLangLocked,
          fromRescue: false,
          afterClosingPrompt: isClosingTurnExpectation(this.activeExpectation, this.lastAssistantPrompt),
          durationMs: approxDurationMs > 0 ? approxDurationMs : undefined,
        })
      ) {
        this.opts.onLog?.(
          `[Transcriber] Rejected suspicious cross-lang/off-menu Live WS hallucination: "${text}" (lang=${this.sessionLang}, locked=${this.sessionLangLocked})`
        )
        return
      }
      if (this.lastSpeechAtMs > 0 && Date.now() - this.lastSpeechAtMs >= 1_450) {
        this.turnAlreadyPaidDanglingVadWait = true
      }
      if (rescuedPcm && rescuedPcm.length >= 2_560) {
        this.lastFinalRawPcm = rescuedPcm.length > 384_000 ? rescuedPcm.subarray(rescuedPcm.length - 384_000) : rescuedPcm
      } else if (this.turnPcmChunks.length > 0) {
        const joined = Buffer.concat(this.turnPcmChunks)
        this.lastFinalRawPcm = joined.length > 384_000 ? joined.subarray(joined.length - 384_000) : joined
      }
      const turnAcoustics = this.snapshotCurrentTurnAcoustics()
      if (turnAcoustics) this.lastTurnAcoustics = turnAcoustics
      if (this.voiceEnergyBlocksInTurn > 0) {
        this.lastFinalVoiceBlocks = this.voiceEnergyBlocksInTurn
      }
      this.turnSeq++
      this.lastInterimTurnSeq = -1
      this.unmutedFramesInCurrentTurn = 0
      this.lastInterim = ''
      this.speechOpen = false
      this.speechOpenedAtMs = 0
      this.continuousVadOpenMs = 0
      this.speechBlocksInTurn = 0
      this.voiceEnergyBlocksInTurn = 0
      this.maxVoiceRawRmsInTurn = 0
      this.turnPcmChunks = []
      this.resetTurnRingAndAcoustics(false)
      this.flushScheduled = false
      this.clearInterimTimer()
      this.clearPostFlushFallbackTimer()
      this.clearUnheardTurnTimer()
      this.cancelActiveRescue(true)

      const normText = text.toLowerCase().replace(/[^a-z0-9áéíóúñ]+/gi, ' ').trim()
      const normPrev = this.lastPromotedFallback
        ? this.lastPromotedFallback.text.toLowerCase().replace(/[^a-z0-9áéíóúñ]+/gi, ' ').trim()
        : ''
      const alreadyCommittedSameFlush =
        this.lastCommittedFlushAtMs > 0 &&
        Date.now() - this.lastCommittedFlushAtMs < 1_500 &&
        !this.speechOpen &&
        this.voiceEnergyBlocksInTurn === 0
      const dup =
        alreadyCommittedSameFlush ||
        (this.lastPromotedFallback &&
          Date.now() - this.lastPromotedFallback.atMs < 2_500 &&
          normPrev === normText)
      if (dup) {
        this.lastPromotedFallback = null
        this.lastCommittedFlushAtMs = 0
      } else {
        this.lastPromotedFallback = null
        this.lastCommittedFlushAtMs = 0
        this.lastTurnFinalText = text
        this.handleFinalWithSemanticCoalesce(text, lang)
      }
    }
  }

  public async closeForCar(): Promise<void> {
    this.connEpoch++
    this.explicitlyClosed = true
    this.active = false
    this.clearInterimTimer()
    this.clearPostFlushFallbackTimer()
    this.clearUnheardTurnTimer()
    this.clearCoalesceFinal()
    this.cancelActiveRescue(true)
    this.lastPromotedFallback = null
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.preFilter.reset()
    this.lastInterim = ''
    this.speechOpen = false
    this.speechOpenedAtMs = 0
    this.continuousVadOpenMs = 0
    this.speechBlocksInTurn = 0
    this.voiceEnergyBlocksInTurn = 0
    this.maxVoiceRawRmsInTurn = 0
    this.ignoreUnheardUntilMs = 0
    this.activeExpectation = null
    this.lastFinalRawPcm = null
    this.lastFinalVoiceBlocks = 0
    this.reverifyInFlight = false
    this.preRollChunks = []
    this.turnPcmChunks = []
    this.resetTurnRingAndAcoustics(true)
    this.lastTurnAcoustics = null
    this.mutedSilentTailRing = []
    this.turnAlreadyPaidDanglingVadWait = false
    this.silentRefDrainFrames = 0
    this.sawActiveRefInMuteWindow = false
    this.audioSentSinceStreamEnd = false
    this.lastInterimTurnSeq = -1
    this.unmutedFramesInCurrentTurn = 0
    this.lastTurnFinalText = ''
    this.lastAssistantPrompt = ''
    this.lastAssistantPromptAtMs = 0
    this.closingUnheardCountInCar = 0
    this.flushScheduled = false
    const s = this.session
    this.session = null
    if (s) {
      try {
        s.sendRealtimeInput({ audioStreamEnd: true })
      } catch {
        // noop
      }
      try {
        s.close()
      } catch {
        // noop
      }
    }
  }

  /**
   * Envía un bloque PCM16 16 kHz mono (40 ms = 1280 bytes).
   * Usa `SoftLinearLeveler` adaptativo + cierre por silencio (`900 ms`) o inactividad de `interim`.
   */
  public pushPcm16(rawPcm16: Buffer, opts?: { silenceFlushMs?: number; refRms?: number }): void {
    const now = Date.now()
    if (this.muted) {
      this.recordMutedSilentTailFrame(rawPcm16, opts?.refRms)
      // Oído Siempre Caliente v1.4.1: seguir enviando comfort noise -60 dB (±22 PCM16) cada bloque mientras Kora habla
      // para que el VAD en la nube jamás quede frío/dormido al abrir el micrófono (`6:57`/`6:58`/`#935`).
      if (this.active && this.session && this.opts.keepAliveWhileMuted !== false) {
        const comfort = createComfortNoisePcm16(rawPcm16.length >= 2 ? rawPcm16.length : 1280, COMFORT_NOISE_AMP_PCM16)
        try {
          this.session.sendRealtimeInput({
            audio: { data: comfort.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
          })
          this.audioSentSinceStreamEnd = true
          this.lastSentAtMs = now
        } catch {
          // noop
        }
      }
      return
    }

    if (!this.isReadyForAudio()) return
    const isHelloReassurePrompt = /(?:i\s+still\s+have\b|ya\s+tengo\s+anotado\s*:)/i.test(this.lastAssistantPrompt || '')
    const isShortOrClosingNow =
      !isHelloReassurePrompt &&
      isShortAnswerOrClosingExpectation(this.activeExpectation, this.lastAssistantPrompt)
    const isTurn1EmptyCart =
      this.lastTurnFinalText.trim().length === 0 && !isShortOrClosingNow

    // v1.6.40 (A1): Pre-filtrado limpio de banda ancha (85 Hz Butterworth HPF + Triple Notch 666.67/2000/3333.33 Hz)
    const filtered = this.preFilter.processFrame(rawPcm16)
    const cleanPcm16 = filtered.pcm
    if (filtered.lane2BeepNotchedFrames > 0) {
      this.lane2BeepNotchedFramesInTurn += filtered.lane2BeepNotchedFrames
    }
    if (filtered.postFilterPeak > this.maxObservedPeakAmpInTurn) {
      this.maxObservedPeakAmpInTurn = filtered.postFilterPeak
    }
    this.turnAllFrameRmsList.push(filtered.postFilterRms)
    if (this.turnAllFrameRmsList.length > RESCUE_MAX_TURN_CHUNKS) {
      this.turnAllFrameRmsList.shift()
    }
    this.turnAllPreHpfRmsList.push(filtered.rawPreHpfRms)
    if (this.turnAllPreHpfRmsList.length > RESCUE_MAX_TURN_CHUNKS) {
      this.turnAllPreHpfRmsList.shift()
    }
    this.recentPostFilterRms3.push(filtered.postFilterRms)
    if (this.recentPostFilterRms3.length > 3) {
      this.recentPostFilterRms3.shift()
    }

    // v1.7.0 (§B.4.1): Nivelación tibia sin bombeo ni absorción de vocales + telemetría pre-HPF85
    const leveled = this.leveler.process(cleanPcm16, { rawPreHpfRms: filtered.rawPreHpfRms })
    const pragmaticEp = computePragmaticEndpointMs({
      lastInterim: this.lastInterim,
      activeExpectation: this.activeExpectation,
      voiceEnergyBlocksInTurn: this.voiceEnergyBlocksInTurn,
      prosodyDropRatio: this.computeCurrentProsodyDropRatio(),
      isTurn1EmptyCart,
      explicitSilenceFlushMs: opts?.silenceFlushMs,
    })
    const silenceFlushMs = pragmaticEp.vadSilenceMs
    this.unmutedFramesInCurrentTurn += 1
    if (this.active && this.session) {
      const ditheredPcm = addInaudibleDitherPcm16(leveled.pcm, 16)
      try {
        this.session.sendRealtimeInput({
          audio: { data: ditheredPcm.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
        })
        this.audioSentSinceStreamEnd = true
        this.lastSentAtMs = now
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e)
        this.opts.onLog?.(`[Transcriber] sendRealtimeInput failed: ${msg}`)
        return
      }
    }

    // v1.6.40 (A3): Anillo circular continuo de 12 s (300 × 40 ms) post-HPF/notch para recorte contiguo +320ms/+240ms
    const chunkCopy = Buffer.from(cleanPcm16)
    const frameSeq = this.pushCleanFrameToRing(chunkCopy)
    const frameDurationMs = Math.max(10, Math.round(((cleanPcm16.length >> 1) / 16_000) * 1000))
    const inPostUnmuteDecayGuard =
      this.postUnmuteEchoGuardSeq >= 0 && frameSeq < this.postUnmuteEchoGuardSeq
    if (leveled.vadSpeech && !inPostUnmuteDecayGuard) {
      if (!this.speechOpen) {
        if (!this.liveWsInterimAcceptedInTurn) {
          this.lastInterim = ''
          this.lastInterimTurnSeq = -1
        }
        this.speechOpenedAtMs = now
        this.continuousVadOpenMs = 0
        if (this.preRollChunks.length > 0) {
          this.turnPcmChunks.push(...this.preRollChunks)
          this.preRollChunks = []
        }
      }
      if (this.firstVoiceFrameSeq < 0) {
        this.firstVoiceFrameSeq = frameSeq
      }
      this.lastVoiceFrameSeq = frameSeq
      this.turnAlreadyPaidDanglingVadWait = false
      this.turnVoiceFrameRmsList.push(leveled.rawRms)
      if (this.turnVoiceFrameRmsList.length > RESCUE_MAX_TURN_CHUNKS) {
        this.turnVoiceFrameRmsList.shift()
      }
      this.turnVoicePreHpfRmsList.push(filtered.rawPreHpfRms)
      if (this.turnVoicePreHpfRmsList.length > RESCUE_MAX_TURN_CHUNKS) {
        this.turnVoicePreHpfRmsList.shift()
      }
      if (filtered.postFilterPeak > this.maxVoicePeakAmpInTurn) {
        this.maxVoicePeakAmpInTurn = filtered.postFilterPeak
      }

      this.continuousVadOpenMs += frameDurationMs
      this.turnPcmChunks.push(chunkCopy)
      if (this.turnPcmChunks.length > RESCUE_MAX_TURN_CHUNKS) {
        this.turnPcmChunks.shift()
      }
      this.speechOpen = true
      this.speechBlocksInTurn += 1
      const voiceBlockMinRms = Math.max(0.0045, Math.min(0.020, leveled.noiseFloorRms) * 2.2)
      const postUnmuteReady = now >= this.ignoreUnheardUntilMs || leveled.rawRms >= SHORT_CLOSE_POST_HPF_MIN_PEAK_RMS
      if (postUnmuteReady && leveled.rawRms >= voiceBlockMinRms) {
        this.voiceEnergyBlocksInTurn += 1
        if (leveled.rawRms > this.maxVoiceRawRmsInTurn) {
          this.maxVoiceRawRmsInTurn = leveled.rawRms
        }
      }
      this.lastSpeechAtMs = now
      this.flushScheduled = false
      this.clearPostFlushFallbackTimer()
      this.clearUnheardTurnTimer()
      this.cancelActiveRescue(false)
      const continuousElapsedMs = Math.max(
        this.continuousVadOpenMs,
        this.speechOpenedAtMs > 0 ? now - this.speechOpenedAtMs : 0
      )
      const isFlatUnmodulatedHum =
        this.leveler.steadyUnmodulatedBlocks >= STEADY_UNMODULATED_HUM_FORCE_CLOSE_BLOCKS &&
        this.lastInterim.trim().length === 0
      if (isFlatUnmodulatedHum || continuousElapsedMs >= MAX_CONTINUOUS_VAD_MS) {
        this.opts.onLog?.(
          `[Transcriber] Continuous VAD close (${isFlatUnmodulatedHum ? `unmodulated_hum=${this.leveler.steadyUnmodulatedBlocks}blk` : `max_safety=${Math.round(continuousElapsedMs)}ms`}) -> forcing flushTurn`
        )
        this.flushTurn({ immediateDualEarRescue: true })
      }
    } else if (this.speechOpen) {
      this.continuousVadOpenMs += frameDurationMs
      this.turnPcmChunks.push(chunkCopy)
      if (this.turnPcmChunks.length > RESCUE_MAX_TURN_CHUNKS) {
        this.turnPcmChunks.shift()
      }
      const continuousElapsedMs = Math.max(
        this.continuousVadOpenMs,
        this.speechOpenedAtMs > 0 ? now - this.speechOpenedAtMs : 0
      )
      const isFlatUnmodulatedHum =
        this.leveler.steadyUnmodulatedBlocks >= STEADY_UNMODULATED_HUM_FORCE_CLOSE_BLOCKS &&
        this.lastInterim.trim().length === 0
      if (isFlatUnmodulatedHum || continuousElapsedMs >= MAX_CONTINUOUS_VAD_MS) {
        this.opts.onLog?.(
          `[Transcriber] Continuous VAD close (${isFlatUnmodulatedHum ? `unmodulated_hum=${this.leveler.steadyUnmodulatedBlocks}blk` : `max_safety=${Math.round(continuousElapsedMs)}ms`}) -> forcing flushTurn`
        )
        this.flushTurn({ immediateDualEarRescue: true })
        return
      }
      const silenceElapsedMs = now - this.lastSpeechAtMs
      // v1.7.0 (§B.3.2): Speculative Eager Dual-Ear a los 540 ms de silencio en Tier 2 (abortado en 0 ms si vadSpeech o interim reanuda)
      if (
        !this.flushScheduled &&
        pragmaticEp.speculativeDualEarAtMs !== null &&
        silenceElapsedMs >= pragmaticEp.speculativeDualEarAtMs &&
        silenceElapsedMs < silenceFlushMs &&
        !this.speculativeRescueLaunchedInTurn &&
        !this.rescueInFlight &&
        this.lastInterim.trim().length === 0
      ) {
        this.maybeLaunchSpeculativeDualEar()
      }
      if (!this.flushScheduled && silenceElapsedMs >= silenceFlushMs) {
        if (silenceElapsedMs >= 1_450) {
          this.turnAlreadyPaidDanglingVadWait = true
        }
        this.flushTurn()
      }
    } else {
      this.preRollChunks.push(chunkCopy)
      if (this.preRollChunks.length > RESCUE_PREROLL_CHUNKS) {
        this.preRollChunks.shift()
      }
    }
  }

  private evaluateDualEarGate(
    rescuedPcm: Buffer | null,
    voiceBlocks: number,
    spanFrames: number,
    peakVoiceRms: number,
    turnAcousticsSnap: TurnAcousticMetrics | null
  ): boolean {
    const isShortAnswerState = isShortAnswerOrClosingExpectation(
      this.activeExpectation,
      this.lastAssistantPrompt
    )
    const rescueSnrOk = !turnAcousticsSnap || turnAcousticsSnap.snrHp85Db >= 5.0
    const cleanShortSnrPass = Boolean(
      turnAcousticsSnap && turnAcousticsSnap.snrHp85Db >= 8.2 && peakVoiceRms >= SHORT_CLOSE_POST_HPF_MIN_PEAK_RMS
    )
    const cleanSustainedSnrPass = Boolean(
      turnAcousticsSnap && turnAcousticsSnap.snrHp85Db >= 14.0 && peakVoiceRms >= 0.012
    )
    const sustainedNoisySpeechPass = Boolean(
      turnAcousticsSnap &&
        turnAcousticsSnap.snrHp85Db >= 7.5 &&
        peakVoiceRms >= 0.008 &&
        ((voiceBlocks >= 4 && spanFrames >= 20 && rescuedPcm && rescuedPcm.length >= 16_000) ||
          (voiceBlocks >= 10 && rescuedPcm && rescuedPcm.length >= 16_000))
    )
    const cleanMidSpeechPass = Boolean(
      turnAcousticsSnap &&
        turnAcousticsSnap.snrHp85Db >= 10.0 &&
        voiceBlocks >= 3 &&
        (peakVoiceRms >= 0.008 || (turnAcousticsSnap.snrHp85Db >= 13.0 && peakVoiceRms >= 0.007)) &&
        rescuedPcm &&
        rescuedPcm.length >= 12_800
    )
    const cleanSoftTwoBlockClosePass = Boolean(
      isShortAnswerState &&
        voiceBlocks >= 2 &&
        rescuedPcm &&
        rescuedPcm.length >= 9_600 &&
        turnAcousticsSnap &&
        turnAcousticsSnap.snrHp85Db >= 8.2 &&
        peakVoiceRms >= SHORT_CLOSE_POST_HPF_MIN_PEAK_RMS
    )
    return Boolean(
      rescuedPcm &&
        rescueSnrOk &&
        ((isShortAnswerState &&
          voiceBlocks >= 3 &&
          rescuedPcm.length >= 4_800 &&
          (peakVoiceRms >= Math.max(SHORT_CLOSE_POST_HPF_MIN_PEAK_RMS, 0.014) || cleanShortSnrPass)) ||
          cleanSoftTwoBlockClosePass ||
          (voiceBlocks >= 5 && peakVoiceRms >= 0.028 && rescuedPcm.length >= 8_000) ||
          (voiceBlocks >= 7 && peakVoiceRms >= 0.022 && rescuedPcm.length >= 11_200) ||
          (voiceBlocks >= 8 && cleanSustainedSnrPass && rescuedPcm.length >= 12_800) ||
          sustainedNoisySpeechPass ||
          cleanMidSpeechPass ||
          (voiceBlocks >= 12 && peakVoiceRms >= 0.018 && rescuedPcm.length >= 15_360))
    )
  }

  private maybeLaunchSpeculativeDualEar(): void {
    // v1.7.4 (WAV 143842 / d3d5bc17): en respuestas cortas cerradas (tier Regular/Super, drink_size, tortilla, salsa_color, etc.)
    // NO lanzar Speculative Eager Dual-Ear a los 540 ms antes de que Live ASR entregue el final (evita "regular"->"super" y "regular"->"revisar").
    if (this.activeExpectation && TIER0_CLOSED_SLOT_KINDS.has(this.activeExpectation.kind)) {
      return
    }
    const { rescuedPcm, spanFrames } = this.sliceContinuousRescuedSpan()
    const turnAcousticsSnap = this.snapshotCurrentTurnAcoustics()
    const voiceBlocks = this.voiceEnergyBlocksInTurn
    const peakVoiceRms = this.maxVoiceRawRmsInTurn
    if (!rescuedPcm || !this.evaluateDualEarGate(rescuedPcm, voiceBlocks, spanFrames, peakVoiceRms, turnAcousticsSnap)) {
      return
    }
    const trueDurationMs = Math.max(voiceBlocks * 40, spanFrames * 40)
    if (trueDurationMs < 440 || voiceBlocks < 6) {
      return
    }
    const seq = ++this.rescueSeq
    this.speculativeRescueLaunchedInTurn = true
    this.speculativeRescueSeq = seq
    this.speculativeRescueTurnOpened = true
    this.speculativeBufferedOutcome = null
    this.opts.onLog?.(
      `[Transcriber] Speculative Eager Dual-Ear launched at 540ms silence (blocks=${voiceBlocks}, dur=${trueDurationMs}ms)`
    )
    void this.runMultimodalRescue(
      this.connEpoch,
      seq,
      rescuedPcm,
      trueDurationMs,
      peakVoiceRms,
      turnAcousticsSnap ?? undefined,
      false,
      true
    )
  }

  public flushTurn(flushOpts?: { immediateDualEarRescue?: boolean }): void {
    if (!this.isReadyForAudio()) return
    const expectedEpoch = this.connEpoch
    const flushTurnSeq = this.turnSeq
    const interimTurnSeq = this.lastInterimTurnSeq
    const prevFinalSnap = this.lastTurnFinalText
    const voiceBlocks = this.voiceEnergyBlocksInTurn
    const peakVoiceRms = this.maxVoiceRawRmsInTurn
    const prosodyDropSnap = this.computeCurrentProsodyDropRatio()
    const specSeqSnap = this.speculativeRescueSeq
    const hadSpeculativeInTurn =
      this.speculativeRescueLaunchedInTurn && specSeqSnap === this.rescueSeq
    const bufferedSpeculativeFn = hadSpeculativeInTurn ? this.speculativeBufferedOutcome : null
    const speculativeStillInFlight = hadSpeculativeInTurn && this.rescueInFlight
    if (this.lastSpeechAtMs > 0 && Date.now() - this.lastSpeechAtMs >= 1_450) {
      this.turnAlreadyPaidDanglingVadWait = true
    }
    const allowZeroBlocksForLiveWs =
      this.liveWsInterimAcceptedInTurn && this.unmutedFramesInCurrentTurn > 0
    const { rescuedPcm, spanFrames } = this.sliceContinuousRescuedSpan()
    const turnAcousticsSnap = this.snapshotCurrentTurnAcoustics()
    if (turnAcousticsSnap) {
      this.lastTurnAcoustics = turnAcousticsSnap
    }
    if (rescuedPcm && rescuedPcm.length >= 2_560) {
      this.lastFinalRawPcm = rescuedPcm.length > 384_000 ? rescuedPcm.subarray(rescuedPcm.length - 384_000) : rescuedPcm
      this.lastFinalVoiceBlocks = voiceBlocks
    }
    this.speechOpen = false
    this.speechOpenedAtMs = 0
    this.continuousVadOpenMs = 0
    this.speechBlocksInTurn = 0
    this.voiceEnergyBlocksInTurn = 0
    this.maxVoiceRawRmsInTurn = 0
    this.turnPcmChunks = []
    this.resetTurnRingAndAcoustics(false)
    if (speculativeStillInFlight) {
      // Desacoplar rescate especulativo del turno ya cerrado por flushTurn para que un Turno 2 inmediato no lo aborte ni lo descarte (B2)
      if (this.rescueAbort && specSeqSnap >= 0) {
        this.committedFlushRescueAborts.set(specSeqSnap, this.rescueAbort)
      }
      this.rescueAbort = null
      this.rescueInFlight = false
      this.speculativeRescueLaunchedInTurn = false
      this.speculativeRescueTurnOpened = false
    }
    this.lastInterimTurnSeq = -1
    this.flushScheduled = true
    this.clearInterimTimer()
    this.clearPostFlushFallbackTimer()
    this.clearUnheardTurnTimer()
    if (this.active && this.session) {
      try {
        this.session.sendRealtimeInput({ audioStreamEnd: true })
        this.audioSentSinceStreamEnd = false
        this.lastSentAtMs = Date.now()
      } catch {
        // noop
      }
    }
    const snapshotInterim = cleanTranscriptFragment(this.lastInterim)
    this.lastInterim = ''
    const isStaleInterim =
      snapshotInterim.length > 0 &&
      isStaleCarryoverInterim(
        snapshotInterim,
        prevFinalSnap,
        voiceBlocks,
        interimTurnSeq,
        flushTurnSeq,
        allowZeroBlocksForLiveWs ? { allowZeroVoiceBlocksWhenLexicallyDistinct: true } : undefined
      )
    if (isStaleInterim) {
      this.opts.onLog?.(
        `[Transcriber] Refused stale interim promotion ("${snapshotInterim}", voiceBlocks=${voiceBlocks}, prevFinal="${prevFinalSnap.slice(-40)}") -> falling through to Dual-Ear`
      )
    }

    const passesDualEarGate = this.evaluateDualEarGate(
      rescuedPcm,
      voiceBlocks,
      spanFrames,
      peakVoiceRms,
      turnAcousticsSnap
    )
    const endpointPlan = computePragmaticEndpointMs({
      lastInterim: snapshotInterim,
      activeExpectation: this.activeExpectation,
      voiceEnergyBlocksInTurn: voiceBlocks,
      prosodyDropRatio: prosodyDropSnap,
    })

    const trueDurationMs = Math.max(voiceBlocks * 40, spanFrames * 40)

    if (snapshotInterim.length > 0 && !isStaleInterim) {
      if (hadSpeculativeInTurn) {
        this.cancelActiveRescue(true)
      }
      this.postFlushFallbackTimer = setTimeout(() => {
        this.postFlushFallbackTimer = null
        if (expectedEpoch !== this.connEpoch || !this.isReadyForAudio() || this.muted) return
        if (this.turnSeq !== flushTurnSeq) return
        if (this.lastInterim.trim().length > 0 || this.speechOpen) {
          this.flushScheduled = false
          return
        }
        if (
          isStaleCarryoverInterim(
            snapshotInterim,
            this.lastTurnFinalText,
            voiceBlocks,
            interimTurnSeq,
            this.turnSeq,
            allowZeroBlocksForLiveWs ? { allowZeroVoiceBlocksWhenLexicallyDistinct: true } : undefined
          )
        ) {
          return
        }
        this.flushScheduled = false
        this.speechOpen = false
        this.clearInterimTimer()
        if (turnAcousticsSnap) this.lastTurnAcoustics = turnAcousticsSnap
        if (rescuedPcm && passesDualEarGate && isSuspiciousNonDomainInterim(snapshotInterim)) {
          this.opts.onLog?.(
            `[Transcriber] Suspicious non-domain fallback interim "${snapshotInterim}" -> verifying via Dual-Ear rescue`
          )
          const seq = ++this.rescueSeq
          void this.runMultimodalRescue(
            expectedEpoch,
            seq,
            rescuedPcm,
            trueDurationMs,
            peakVoiceRms,
            turnAcousticsSnap ?? undefined,
            false,
            false,
            snapshotInterim
          )
          return
        }
        this.lastPromotedFallback = { text: snapshotInterim, atMs: Date.now() }
        this.lastCommittedFlushAtMs = Date.now()
        this.opts.onLog?.(`[Transcriber] Post-flush fallback (${endpointPlan.postFlushFallbackMs}ms) promoted interim -> final: "${snapshotInterim}"`)
        this.handleFinalWithSemanticCoalesce(snapshotInterim, null)
      }, endpointPlan.postFlushFallbackMs)
    } else if (bufferedSpeculativeFn) {
      bufferedSpeculativeFn()
    } else if (speculativeStillInFlight) {
      // Speculative Dual-Ear ya está en vuelo desde los 540 ms; se comprometerá en cuanto retorne
      return
    } else if (rescuedPcm && passesDualEarGate) {
      if (flushOpts?.immediateDualEarRescue) {
        const seq = ++this.rescueSeq
        this.maxVadProtectedRescueSeq = seq
        void this.runMultimodalRescue(
          expectedEpoch,
          seq,
          rescuedPcm,
          trueDurationMs,
          peakVoiceRms,
          turnAcousticsSnap ?? undefined,
          true
        )
      } else {
        this.unheardTurnTimer = setTimeout(() => {
          this.unheardTurnTimer = null
          if (expectedEpoch !== this.connEpoch || !this.isReadyForAudio() || this.muted) return
          if (this.lastInterim.trim().length > 0 || this.speechOpen) {
            this.flushScheduled = false
            return
          }
          const seq = ++this.rescueSeq
          void this.runMultimodalRescue(
            expectedEpoch,
            seq,
            rescuedPcm,
            trueDurationMs,
            peakVoiceRms,
            turnAcousticsSnap ?? undefined,
            false
          )
        }, endpointPlan.postFlushFallbackMs)
      }
    } else {
      this.flushScheduled = false
      if (rescuedPcm && voiceBlocks >= 2 && peakVoiceRms >= SHORT_CLOSE_POST_HPF_MIN_PEAK_RMS) {
        const snrSkip = turnAcousticsSnap?.snrHp85Db ?? null
        this.opts.onLog?.(
          `[Transcriber] Dual-ear skipped (blocks=${voiceBlocks}, dur=${trueDurationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}, snr=${snrSkip !== null ? snrSkip.toFixed(1) : 'n/a'}dB, bytes=${rescuedPcm.length})`
        )
        if (
          (trueDurationMs >= 1_200 &&
            voiceBlocks >= 4 &&
            peakVoiceRms >= 0.011 &&
            (snrSkip === null || snrSkip >= 7.0)) ||
          (snrSkip !== null &&
            snrSkip >= 8.0 &&
            voiceBlocks >= 5 &&
            trueDurationMs >= 960 &&
            peakVoiceRms >= 0.0072)
        ) {
          this.emit('speech_unheard', {
            durationMs: trueDurationMs,
            peakVoiceRms,
            receivedAtMs: Date.now(),
            acoustics: turnAcousticsSnap ?? undefined,
          })
        }
      }
    }
  }

  /**
   * v1.6.40 (A3 #1057): Si hay un `danglingFinal` válido esperando en coalescencia y una ráfaga corta posterior
   * de ruido devuelve `[NO_SPEECH]` o `[UNINTELLIGIBLE]`, emite de inmediato el `danglingFinal` acumulado en vez de borrarlo.
   */
  private flushWaitingDanglingFinalOnNoiseBlip(reasonTag: string): boolean {
    const pending = this.pendingCoalescedFinal
    if (!pending || !this.isReadyForAudio() || this.muted) return false
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer)
      this.coalesceTimer = null
    }
    this.pendingCoalescedFinal = null
    this.opts.onLog?.(
      `[Transcriber] Preserved & flushed waiting dangling FINAL after ${reasonTag} blip: "${pending.text}"`
    )
    const mergedPcm = pending.pcmParts.length > 0 ? Buffer.concat(pending.pcmParts) : null
    this.emitFinalTranscript(pending.text, pending.lang, Date.now(), mergedPcm, false)
    return true
  }

  private async callRescueAudioModel(
    wavB64: string,
    promptText: string,
    maxTokens: number,
    abortSignal: AbortSignal
  ): Promise<{ text?: string | null }> {
    const safeMaxTokens = Math.max(192, maxTokens)
    try {
      return await this.rescueAi.models.generateContent({
        model: RESCUE_ASR_MODEL,
        contents: [{ inlineData: { mimeType: 'audio/wav', data: wavB64 } }, promptText],
        config: {
          temperature: 0,
          maxOutputTokens: safeMaxTokens,
          thinkingConfig: { thinkingLevel: 'MINIMAL' as any },
          abortSignal,
        },
      })
    } catch (err: unknown) {
      if (abortSignal.aborted) throw err
      const msg = err instanceof Error ? err.message : String(err)
      this.opts.onLog?.(
        `[Transcriber] Primary rescue model ${RESCUE_ASR_MODEL} error (${msg.slice(0, 90)}) -> falling back to ${RESCUE_ASR_FALLBACK_MODEL}`
      )
      return await this.rescueAi.models.generateContent({
        model: RESCUE_ASR_FALLBACK_MODEL,
        contents: [{ inlineData: { mimeType: 'audio/wav', data: wavB64 } }, promptText],
        config: {
          temperature: 0,
          maxOutputTokens: Math.min(160, safeMaxTokens),
          abortSignal,
        },
      })
    }
  }

  private inferCurrentQuestionStateHint(): string | undefined {
    const activeSpec = buildContextualEarSpec(this.activeExpectation)
    if (activeSpec?.stateLabel) return activeSpec.stateLabel
    const lastPromptProbe = (this.activeExpectation?.lastKoreText || this.lastAssistantPrompt || '').trim()
    if (/(?:¿\s*cu[aá]nt[oa]s?\b|\bhow\s+many\b)[^?]*\?\s*$/i.test(lastPromptProbe)) {
      return 'quantity'
    }
    if (isClosingTurnExpectation(this.activeExpectation, this.lastAssistantPrompt)) {
      return 'close_condiments'
    }
    return undefined
  }

  private async runMultimodalRescue(
    expectedEpoch: number,
    seq: number,
    pcm16: Buffer,
    durationMs: number,
    peakVoiceRms: number,
    turnAcoustics?: TurnAcousticMetrics,
    fromMaxVadForceFlush = false,
    isSpeculative = false,
    suppressedFallbackInterim = ''
  ): Promise<void> {
    const t0 = Date.now()
    const ac = new AbortController()
    this.rescueAbort = ac
    this.rescueInFlight = true
    const timeoutId = setTimeout(() => ac.abort(), RESCUE_ASR_TIMEOUT_MS)
    try {
      const { pcm: normalizedPcm } = normalizeRescueSpanPcm16(pcm16)
      const wavB64 = wrapPcm16MonoToWav(normalizedPcm, 16_000).toString('base64')
      const inferredStateHint = this.inferCurrentQuestionStateHint()
      // v1.7.0 (§B.3.4) + v1.7.6: Prompt libre de listas de menú anclado al idioma de sesión y tipo de pregunta activa de Kora
      const rescuePromptText = buildUnprimedDualEarRescuePrompt({
        sessionLang: this.sessionLang,
        langLocked: this.sessionLangLocked,
        stateHint: inferredStateHint,
      })
      const resp = await this.callRescueAudioModel(wavB64, rescuePromptText, 224, ac.signal)

      const isCommittedPostFlush = () => fromMaxVadForceFlush || this.committedFlushRescueAborts.has(seq)
      const committedAtReturn = isCommittedPostFlush()
      if (
        expectedEpoch !== this.connEpoch ||
        (!committedAtReturn && seq !== this.rescueSeq) ||
        !this.isReadyForAudio() ||
        this.muted
      ) {
        return
      }
      if (!committedAtReturn && this.lastInterim.trim().length > 0) return
      const commitRescueResult = () => {
        const committedNow = isCommittedPostFlush()
        if (
          expectedEpoch !== this.connEpoch ||
          (!committedNow && seq !== this.rescueSeq) ||
          !this.isReadyForAudio() ||
          !this.active ||
          this.muted
        ) {
          return
        }
        if (!committedNow && (this.lastInterim.trim().length > 0 || this.speechOpen)) return
        if (!committedNow) {
          this.flushScheduled = false
        }
      if (turnAcoustics) this.lastTurnAcoustics = turnAcoustics
      const acousticsPayload = turnAcoustics ?? this.lastTurnAcoustics ?? undefined

      const raw = String(resp?.text || '').trim()
      const elapsed = Date.now() - t0
      const isClosingExp = isClosingTurnExpectation(this.activeExpectation, this.lastAssistantPrompt)
      const emitClosingUnheardOnce = (tag: string): boolean => {
        if (!isClosingExp || durationMs < 160 || peakVoiceRms < 0.012 || this.closingUnheardCountInCar >= 2) {
          return false
        }
        if (this.closingUnheardCountInCar === 1 && (durationMs < 280 || peakVoiceRms < 0.015)) {
          return false
        }
        this.closingUnheardCountInCar += 1
        const isSecond = this.closingUnheardCountInCar === 2
        const lang = this.activeExpectation?.lang === 'en' ? 'en' : 'es'
        const suggestedReplyText = isSecond
          ? lang === 'en'
            ? "Sorry, I didn't catch that — is that everything, or would you like to add something?"
            : 'Disculpe, no alcancé a escucharle — ¿sería todo o agregamos algo más?'
          : lang === 'en'
            ? 'Will that complete your order?'
            : '¿Sería todo por hoy?'
        const payload: SpeechUnheardEvent = {
          durationMs,
          peakVoiceRms,
          closingState: true,
          expectationKind: this.activeExpectation?.kind ?? null,
          suggestedReplyText,
          receivedAtMs: Date.now(),
          acoustics: acousticsPayload,
        }
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}): ${tag} on closing state -> ${isSecond ? '2nd' : '1-shot'} "${suggestedReplyText}"`
        )
        this.emit('speech_unheard', payload)
        return true
      }

      if (!raw || /\[NO_SPEECH\]|^SILENCE$|^NONE$/i.test(raw)) {
        if (this.flushWaitingDanglingFinalOnNoiseBlip('[NO_SPEECH]')) return
        if (emitClosingUnheardOnce('[NO_SPEECH]')) return
        const noSpeechSnr = acousticsPayload?.snrHp85Db ?? null
        if (
          (suppressedFallbackInterim.trim().length > 0 && durationMs >= 280) ||
          (durationMs >= 700 &&
            peakVoiceRms >= 0.018 &&
            (noSpeechSnr === null || noSpeechSnr >= 10.0))
        ) {
          this.opts.onLog?.(
            `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}, snr=${noSpeechSnr !== null ? noSpeechSnr.toFixed(1) : 'n/a'}dB): [NO_SPEECH] ${suppressedFallbackInterim ? `after suppressed interim "${suppressedFallbackInterim}"` : 'sustained real voice'} -> emitting speech_unheard`
          )
          this.emit('speech_unheard', {
            durationMs,
            peakVoiceRms,
            receivedAtMs: Date.now(),
            acoustics: acousticsPayload,
          })
          return
        }
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}): [NO_SPEECH] -> ignored ambient noise`
        )
        return
      }
      if (/\[UNINTELLIGIBLE\]|\[OTHER\]/i.test(raw)) {
        if (this.flushWaitingDanglingFinalOnNoiseBlip('[UNINTELLIGIBLE]')) return
        if (emitClosingUnheardOnce('[UNINTELLIGIBLE]')) return
        if (durationMs < 240 && !suppressedFallbackInterim.trim()) {
          this.opts.onLog?.(
            `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}): [UNINTELLIGIBLE] short burst -> ignored`
          )
          return
        }
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}): [UNINTELLIGIBLE] -> emitting speech_unheard`
        )
        this.emit('speech_unheard', {
          durationMs,
          peakVoiceRms,
          receivedAtMs: Date.now(),
          acoustics: acousticsPayload,
        })
        return
      }
      const unquoted = raw.replace(/^["'«“]+|["'»”]+$/g, '').trim()
      const cleaned = cleanTranscriptFragment(unquoted)
      if (!cleaned || cleaned.length > 220) {
        if (this.flushWaitingDanglingFinalOnNoiseBlip('invalid_text')) return
        this.opts.onLog?.(`[Transcriber] Dual-ear rescue (${elapsed}ms): discarded invalid text "${raw.slice(0, 60)}"`)
        return
      }
      const rescueWordCount = cleaned.split(/\s+/).filter(Boolean).length
      const isKnownShortClosing =
        DONE_PHRASE_RE.test(cleaned) ||
        THANKS_ONLY_RE.test(cleaned) ||
        BARE_NO_DRINK_REPLY_RE.test(cleaned)
      const isStrongNearbyVoice = peakVoiceRms >= NEARBY_VOICE_WPS_EXEMPT_RMS
      if (
        !isKnownShortClosing &&
        !isStrongNearbyVoice &&
        ((durationMs < 240 && rescueWordCount > 2) || (durationMs < 400 && rescueWordCount >= 4))
      ) {
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, words=${rescueWordCount}): discarded implausible text "${cleaned.slice(0, 60)}"`
        )
        return
      }
      // v1.6.40 (A4 #1316): wps calculado sobre el lapso continuo REAL Math.max(0.40, (lastVoiceIdx - firstVoiceIdx + 1) * 0.04)
      // y exención para voces cercanas/fuertes (peakVoiceRms >= 0.050 / -26 dBFS: "¿Me puede dar un burro de carne asada?").
      const trueSpanSec = Math.max(0.40, durationMs / 1_000)
      const rescueWordsPerSec = rescueWordCount / trueSpanSec
      const faintUnavailableMeatHallucination =
        !isKnownShortClosing &&
        peakVoiceRms < 0.095 &&
        findUnavailableMeatsInText(cleaned).length > 0
      const impossibleDistantBurst =
        !isKnownShortClosing &&
        !isStrongNearbyVoice &&
        durationMs >= 400 &&
        rescueWordCount >= 6 &&
        rescueWordsPerSec > 6.0
      const faintGreetingOrBrandHallucination =
        peakVoiceRms < 0.032 &&
        /^(?:gavilan|tacos\s+gavilan|hola|hola\s+buenas|hello|arriba)[.!?]*$/i.test(cleaned.trim())
      const ultraLowTierOrMenuGuess =
        !isKnownShortClosing &&
        peakVoiceRms < 0.025 &&
        durationMs < 400 &&
        rescueWordCount <= 2 &&
        /^(?:(?:de\s+)?(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas)|super|flan|horchata)[.!?]*$/i.test(cleaned.trim())
      if (faintUnavailableMeatHallucination || impossibleDistantBurst || faintGreetingOrBrandHallucination || ultraLowTierOrMenuGuess) {
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, words=${rescueWordCount}, wps=${rescueWordsPerSec.toFixed(1)}, peakRms=${peakVoiceRms.toFixed(4)}): distant hallucination "${cleaned.slice(0, 60)}" -> emitting speech_unheard`
        )
        this.emit('speech_unheard', {
          durationMs,
          peakVoiceRms,
          receivedAtMs: Date.now(),
          acoustics: acousticsPayload,
        })
        return
      }
      if (
        !isKnownShortClosing &&
        rescueWordCount === 1 &&
        this.activeExpectation &&
        TIER0_CLOSED_SLOT_KINDS.has(this.activeExpectation.kind) &&
        isOutOfContextForActiveState(cleaned, this.activeExpectation)
      ) {
        const expSnap = this.activeExpectation
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms): out-of-context 1-word "${cleaned}" in state '${expSnap.kind}' -> reverifying via contextual-ear`
        )
        void this.reverifyContextualFinal(expectedEpoch, cleaned, null, normalizedPcm, expSnap, Date.now())
        return
      }
      if (
        isSuspiciousCrossLangShortHallucination({
          transcript: cleaned,
          sessionLang: this.sessionLang,
          langLocked: this.sessionLangLocked,
          fromRescue: true,
          afterClosingPrompt: isClosingExp,
          durationMs,
        })
      ) {
        this.opts.onLog?.(
          `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms): rejected suspicious cross-lang/off-menu short hallucination "${cleaned}"`
        )
        if (this.flushWaitingDanglingFinalOnNoiseBlip('cross_lang_hallucination')) return
        if (emitClosingUnheardOnce('cross_lang_hallucination')) return
        if (durationMs >= 700 && peakVoiceRms >= 0.018 && (acousticsPayload?.snrHp85Db ?? 12) >= 10.0) {
          this.emit('speech_unheard', {
            durationMs,
            peakVoiceRms,
            receivedAtMs: Date.now(),
            acoustics: acousticsPayload,
          })
        }
        return
      }
      this.lastPromotedFallback = { text: cleaned, atMs: Date.now() }
      this.lastCommittedFlushAtMs = Date.now()
      this.opts.onLog?.(
        `[Transcriber] Dual-ear rescue (${elapsed}ms, ${durationMs}ms, peakRms=${peakVoiceRms.toFixed(4)}) -> FINAL: "${cleaned}"`
      )
      this.handleFinalWithSemanticCoalesce(cleaned, null, true)
      }
      if (
        isSpeculative &&
        !this.committedFlushRescueAborts.has(seq) &&
        this.speechOpen &&
        this.speculativeRescueTurnOpened &&
        this.speculativeRescueSeq === seq
      ) {
        // El rescate especulativo terminó entre 540..820 ms: retener resultado hasta que flushTurn confirme fin de VAD
        this.speculativeBufferedOutcome = commitRescueResult
        return
      }
      commitRescueResult()
    } catch (e: unknown) {
      if (expectedEpoch !== this.connEpoch || seq !== this.rescueSeq || !this.active || this.muted) return
      this.flushScheduled = false
      const msg = e instanceof Error ? e.message : String(e)
      this.opts.onLog?.(`[Transcriber] Dual-ear rescue failed (${Date.now() - t0}ms): ${msg}`)
      if (this.flushWaitingDanglingFinalOnNoiseBlip('rescue_error')) return
      if (durationMs >= 640 && peakVoiceRms >= 0.014 && !this.lastInterim.trim() && !this.speechOpen) {
        this.emit('speech_unheard', {
          durationMs,
          peakVoiceRms,
          receivedAtMs: Date.now(),
          acoustics: turnAcoustics ?? this.lastTurnAcoustics ?? undefined,
        })
      }
    } finally {
      clearTimeout(timeoutId)
      this.committedFlushRescueAborts.delete(seq)
      if (this.maxVadProtectedRescueSeq === seq) {
        this.maxVadProtectedRescueSeq = -1
      }
      if (this.rescueAbort === ac) {
        this.rescueAbort = null
        this.rescueInFlight = false
      }
    }
  }

  private armInterimIdleFlush(delayMs: number): void {
    this.clearInterimTimer()
    const expectedEpoch = this.connEpoch
    this.interimIdleTimer = setTimeout(() => {
      if (expectedEpoch === this.connEpoch && this.active && !this.muted && this.lastInterim.trim() && !this.flushScheduled) {
        this.flushTurn()
      }
    }, delayMs)
  }

  private clearInterimTimer(): void {
    if (this.interimIdleTimer) {
      clearTimeout(this.interimIdleTimer)
      this.interimIdleTimer = null
    }
  }

  private clearPostFlushFallbackTimer(): void {
    if (this.postFlushFallbackTimer) {
      clearTimeout(this.postFlushFallbackTimer)
      this.postFlushFallbackTimer = null
    }
  }

  private clearUnheardTurnTimer(): void {
    if (this.unheardTurnTimer) {
      clearTimeout(this.unheardTurnTimer)
      this.unheardTurnTimer = null
    }
  }

  private clearCoalesceFinal(): void {
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer)
      this.coalesceTimer = null
    }
    this.pendingCoalescedFinal = null
  }

  private extendCoalesceTimerIfActive(): void {
    if (!this.pendingCoalescedFinal || !this.coalesceTimer) return
    const remainingCap = MAX_COALESCE_WINDOW_MS - (Date.now() - this.pendingCoalescedFinal.startedAtMs)
    if (remainingCap <= 80) return
    clearTimeout(this.coalesceTimer)
    const expectedEpoch = this.connEpoch
    this.coalesceTimer = setTimeout(() => {
      this.flushCoalescedFinal(expectedEpoch)
    }, Math.min(DANGLING_FINAL_COALESCE_MS, remainingCap))
  }

  private emitFinalTranscript(
    text: string,
    lang: KoreLang | null,
    receivedAtMs: number,
    pcm16: Buffer | null = null,
    verifiedByHelium = false
  ): void {
    this.lastTurnFinalText = text
    this.turnSeq++
    this.lastInterimTurnSeq = -1
    this.unmutedFramesInCurrentTurn = 0
    this.liveWsInterimAcceptedInTurn = false
    this.emit('final', { text, lang, receivedAtMs, pcm16, verifiedByHelium })
  }

  private flushCoalescedFinal(expectedEpoch: number): void {
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer)
      this.coalesceTimer = null
    }
    const pending = this.pendingCoalescedFinal
    if (!pending || expectedEpoch !== this.connEpoch || !this.isReadyForAudio() || this.muted) {
      this.pendingCoalescedFinal = null
      return
    }
    // Fix v1.5.7 (#1110): si el cliente volvió a hablar mientras vencía el coalesce de un fragmento abierto
    // ("Sí, dos de asada y uno" -> +304 ms "uno regular con la pura carne y"), extender hasta MAX_COALESCE_WINDOW_MS.
    const remainingCap = MAX_COALESCE_WINDOW_MS - (Date.now() - pending.startedAtMs)
    if (remainingCap > 200 && (this.speechOpen || this.isSpeechActiveRecently(1_100))) {
      this.coalesceTimer = setTimeout(() => {
        this.flushCoalescedFinal(expectedEpoch)
      }, Math.min(900, remainingCap))
      return
    }
    this.pendingCoalescedFinal = null
    const mergedPcm = pending.pcmParts.length > 0 ? Buffer.concat(pending.pcmParts) : null
    this.emitFinalTranscript(pending.text, pending.lang, Date.now(), mergedPcm, false)
  }

  /**
   * Smart Semantic Endpointing v1.5: si `gemini-transcribe-live-1` corta un `FINAL` prematuro en preposición/arranque
   * ("Can I also do a taco the", "I'll get a torta de", "¿Me das a"), espera `2,200 ms` para fusionarlo con la
   * continuación ("chicken", "chorizo", "un pan con frijoles") en un solo turno fluido en vez de interrumpir al cliente.
   */
  private handleFinalWithSemanticCoalesce(text: string, lang: KoreLang | null, fromRescue = false): void {
    const now = Date.now()
    if (
      this.lastAssistantPrompt &&
      isGreetingEchoTranscript(text, this.lastAssistantPrompt, now - this.lastAssistantPromptAtMs)
    ) {
      this.opts.onLog?.(`[Transcriber] Dropped greeting echo transcript: "${text}"`)
      return
    }
    const prev = this.pendingCoalescedFinal
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer)
      this.coalesceTimer = null
    }
    const currentRawPcm = this.lastFinalRawPcm
    const mergedPcmParts = [
      ...(prev?.pcmParts || []),
      ...(currentRawPcm && currentRawPcm.length >= 1_280 ? [currentRawPcm] : []),
    ]
    const mergedText = prev ? `${prev.text} ${text}`.replace(/\s{2,}/g, ' ').trim() : text
    const mergedLang = lang ?? prev?.lang ?? null
    const merges = prev ? prev.merges + 1 : 0
    const startedAtMs = prev ? prev.startedAtMs : now

    const silentPostRescue = fromRescue && !this.speechOpen && this.lastInterim.trim().length === 0
    const alreadyPaidDanglingVad = this.turnAlreadyPaidDanglingVadWait
    this.turnAlreadyPaidDanglingVadWait = false
    if (
      !silentPostRescue &&
      !alreadyPaidDanglingVad &&
      merges < 2 &&
      now - startedAtMs < MAX_COALESCE_WINDOW_MS &&
      isDanglingFinalFragment(mergedText)
    ) {
      this.lastFinalRawPcm = null
      this.lastFinalVoiceBlocks = 0
      this.pendingCoalescedFinal = {
        text: mergedText,
        lang: mergedLang,
        startedAtMs,
        merges,
        pcmParts: mergedPcmParts,
      }
      const expectedEpoch = this.connEpoch
      const delay = Math.min(DANGLING_FINAL_COALESCE_MS, Math.max(200, MAX_COALESCE_WINDOW_MS - (now - startedAtMs)))
      this.coalesceTimer = setTimeout(() => {
        this.flushCoalescedFinal(expectedEpoch)
      }, delay)
      this.opts.onLog?.(`[Transcriber] Coalescing dangling FINAL (${delay}ms): "${mergedText}"`)
      return
    }

    this.pendingCoalescedFinal = null
    const rawSnap =
      mergedPcmParts.length > 1
        ? Buffer.concat(mergedPcmParts)
        : mergedPcmParts.length === 1
          ? mergedPcmParts[0]
          : this.lastFinalRawPcm
    const finalVoiceBlocks = this.lastFinalVoiceBlocks
    this.lastFinalRawPcm = null
    this.lastFinalVoiceBlocks = 0
    // v1.8.1: En modo Opción 1 (Cerebro Multimodal de Audio Directo), `KoreOrderBrain` tiene 100% del carrito,
    // `pending` (p. ej. Super Burrito esperando carne en `152721`) e idioma bloqueado (`langLocked`), mientras que
    // `transcriber.ts` es ciego al carrito. Por ello:
    // 1) En `fromRescue` (`Dual-Ear`), solo sellamos `verifiedByHelium = true` si es una respuesta corta cerrada
    //    canónica; si devolvió texto libre o sospechoso (ej. `"Voy a sal."` por `"Carne asada"`), pasamos `false`
    //    para que `KoreOrderBrain` escuche el WAV con contexto completo.
    // 2) En finales normales con `rawSnap >= 4_800` B, omitimos las dobles llamadas ciegas (+1.4 s) en `transcriber.ts`
    //    y entregamos `rawSnap` directo en `0 ms` a `KoreOrderBrain`.
    if (fromRescue) {
      const isCanonicalRescueToken =
        /^(?:regular|super|mediana|mediano|media|grande|medium|large|ma[ií]z|harina|corn|flour|asada|carne\s+asada|pastor|al\s+pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|verde|roja|green|red|encima|aparte|on\s+top|on\s+the\s+side|(?:s[ií]\s*,?\s*)?(?:ya\s+)?es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|that'?s\s+(?:it|all)|that(?:'ll|\s+will)\s+be\s+all|no(?:\s*,?\s*(?:gracias|thank\s+you|thanks|est[aá]\s+bien|ya(?:\s+ya)*))?|s[ií]|yes|yeah)[.!?,\s]*$/i.test(
          mergedText.trim()
        )
      this.emitFinalTranscript(mergedText, mergedLang, now, rawSnap, isCanonicalRescueToken || !rawSnap || rawSnap.length < 4_800)
      return
    }
    if (rawSnap && rawSnap.length >= 4_800) {
      this.emitFinalTranscript(mergedText, mergedLang, now, rawSnap, false)
      return
    }
    // v1.6.45 (131428) + v1.6.50 (#826) + v1.6.51 (#3 003b3ddf): solo re-verificar "Yes."/"Sí." aislado cuando el prompt previo
    // fue abierto ("Anything else?" / "¿Algo más?"), omitiendo preguntas sí/no explícitas ("¿Sería todo por hoy?" / "Is that everything?").
    const suspiciousBareYesOnClosing =
      shouldReverifyBareYesOnClosing(this.activeExpectation, this.lastAssistantPrompt) &&
      /^(?:yes|yeah|yep|s[ií])[.!?]*$/i.test(mergedText.trim())
    if (
      rawSnap &&
      rawSnap.length >= 3_200 &&
      !this.reverifyInFlight &&
      (isOutOfContextForActiveState(mergedText, this.activeExpectation) ||
        (suspiciousBareYesOnClosing && rawSnap.length >= 8_000))
    ) {
      const expSnap = this.activeExpectation!
      void this.reverifyContextualFinal(this.connEpoch, mergedText, mergedLang, rawSnap, expSnap, now)
      return
    }
    if (
      rawSnap &&
      rawSnap.length >= 12_800 &&
      !this.reverifyInFlight &&
      shouldRescueUnderTranscribedStub(mergedText, finalVoiceBlocks, this.activeExpectation)
    ) {
      void this.reverifyUnderTranscribedFinal(this.connEpoch, mergedText, mergedLang, rawSnap, finalVoiceBlocks, now)
      return
    }
    if (
      rawSnap &&
      rawSnap.length >= 8_000 &&
      !this.reverifyInFlight &&
      shouldReverifySuspiciousLiveFinal(mergedText, this.activeExpectation)
    ) {
      void this.reverifySuspiciousLiveFinal(this.connEpoch, mergedText, mergedLang, rawSnap, finalVoiceBlocks, now)
      return
    }
    this.emitFinalTranscript(mergedText, mergedLang, now, rawSnap, false)
  }

  /**
   * v1.7.6: Re-verifica con `gemini-helium` finales anómalos o fuera del dominio de `gemini-transcribe-live-1`
   * ("¿Qué quieres comer?", "un poquito de carnitas", "mucho champurrado", "Buenas noches" en la mañana, "Gabriel").
   */
  private async reverifySuspiciousLiveFinal(
    expectedEpoch: number,
    originalText: string,
    lang: KoreLang | null,
    pcm16: Buffer,
    voiceBlocks: number,
    receivedAtMs: number
  ): Promise<void> {
    const reverifyTurnSeq = this.turnSeq
    this.reverifyInFlight = true
    const t0 = Date.now()
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 2_800)
    try {
      const { pcm: normPcm } = normalizeRescueSpanPcm16(pcm16)
      const peakRms = computeRawPcm16Rms(normPcm)
      const wavB64 = wrapPcm16MonoToWav(normPcm, 16_000).toString('base64')
      const unprimedPrompt = buildUnprimedDualEarRescuePrompt({
        sessionLang: this.sessionLang,
        langLocked: this.sessionLangLocked,
        stateHint: this.inferCurrentQuestionStateHint(),
      })
      const resp = await this.callRescueAudioModel(wavB64, unprimedPrompt, 224, ac.signal)
      if (expectedEpoch !== this.connEpoch || this.turnSeq !== reverifyTurnSeq || !this.isReadyForAudio() || this.muted) return
      const rawOut = String(resp?.text || '').replace(/^["'«“]+|["'»”]+$/g, '').trim()
      if (/\[NO_SPEECH\]|\[UNINTELLIGIBLE\]|\[OTHER\]/i.test(rawOut)) {
        if (isSuspiciousNonDomainInterim(originalText)) {
          const isClosingExp = isClosingTurnExpectation(this.activeExpectation, this.lastAssistantPrompt)
          const approxDurMs = Math.max(voiceBlocks * 40, Math.round(((pcm16.length >> 1) / 16_000) * 1000))
          if (isClosingExp && this.closingUnheardCountInCar < 2) {
            this.closingUnheardCountInCar += 1
            const isSecond = this.closingUnheardCountInCar === 2
            const cLang = (this.activeExpectation?.lang ?? this.sessionLang) === 'en' ? 'en' : 'es'
            const suggestedReplyText = isSecond
              ? cLang === 'en'
                ? "Sorry, I didn't catch that — is that everything, or would you like to add something?"
                : 'Disculpe, no alcancé a escucharle — ¿sería todo o agregamos algo más?'
              : cLang === 'en'
                ? 'Will that complete your order?'
                : '¿Sería todo por hoy?'
            this.opts.onLog?.(
              `[Transcriber] Suspicious non-domain final "${originalText}" -> ${rawOut} (${Date.now() - t0}ms) on closing -> "${suggestedReplyText}"`
            )
            this.emit('speech_unheard', {
              durationMs: approxDurMs,
              peakVoiceRms: peakRms,
              closingState: true,
              expectationKind: this.activeExpectation?.kind ?? null,
              suggestedReplyText,
              receivedAtMs: Date.now(),
              acoustics: this.lastTurnAcoustics ?? undefined,
            })
            return
          }
          if (/\[NO_SPEECH\]/i.test(rawOut)) {
            this.opts.onLog?.(
              `[Transcriber] Dropped non-domain noise hallucination "${originalText}" -> [NO_SPEECH] (${Date.now() - t0}ms)`
            )
            return
          }
          this.opts.onLog?.(
            `[Transcriber] Non-domain mishear "${originalText}" -> [UNINTELLIGIBLE] (${Date.now() - t0}ms) -> emitting speech_unheard`
          )
          this.emit('speech_unheard', {
            durationMs: approxDurMs,
            peakVoiceRms: peakRms,
            receivedAtMs: Date.now(),
            acoustics: this.lastTurnAcoustics ?? undefined,
          })
          return
        }
      } else {
        const candidate = cleanTranscriptFragment(rawOut)
        if (candidate && candidate.length <= 220) {
          this.opts.onLog?.(
            `[Transcriber] Suspicious live final verified via Helium (${Date.now() - t0}ms): "${originalText}" -> "${candidate}"`
          )
          this.emitFinalTranscript(candidate, lang, receivedAtMs, pcm16, true)
          return
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      this.opts.onLog?.(`[Transcriber] Suspicious live final reverify error (${Date.now() - t0}ms): ${msg}`)
    } finally {
      clearTimeout(timer)
      this.reverifyInFlight = false
    }
    if (expectedEpoch !== this.connEpoch || this.turnSeq !== reverifyTurnSeq || !this.isReadyForAudio() || this.muted) return
    this.emitFinalTranscript(originalText, lang, receivedAtMs, pcm16, false)
  }

  /**
   * v1.6.32 (#994): Si el cliente habló >= 1.6 s reales (`>= 40` bloques de voz) pero `gemini-transcribe-live-1`
   * solo alcanzó a transcribir 1–2 palabras (ej. `"chiles"` tras pedir agua de jamaica, frijolitos, cebolla y chile),
   * rescata la frase completa con el Oído Dual (`flatGain <= 3.0x`) sobre el WAV crudo en RAM.
   */
  private async reverifyUnderTranscribedFinal(
    expectedEpoch: number,
    originalText: string,
    lang: KoreLang | null,
    pcm16: Buffer,
    voiceBlocks: number,
    receivedAtMs: number
  ): Promise<void> {
    const reverifyTurnSeq = this.turnSeq
    this.reverifyInFlight = true
    const t0 = Date.now()
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), RESCUE_ASR_TIMEOUT_MS)
    try {
      const { pcm: normPcm } = normalizeRescueSpanPcm16(pcm16)
      const wavB64 = wrapPcm16MonoToWav(normPcm, 16_000).toString('base64')
      const unprimedPrompt = buildUnprimedDualEarRescuePrompt({
        sessionLang: this.sessionLang,
        langLocked: this.sessionLangLocked,
        stateHint: this.inferCurrentQuestionStateHint(),
      })
      const resp = await this.callRescueAudioModel(wavB64, unprimedPrompt, 224, ac.signal)
      if (expectedEpoch !== this.connEpoch || this.turnSeq !== reverifyTurnSeq || !this.isReadyForAudio() || this.muted) return
      const candidate = cleanTranscriptFragment(
        String(resp?.text || '').replace(/^["'«“]+|["'»”]+$/g, '').trim()
      )
      const origWords = originalText.split(/\s+/).filter(Boolean).length
      const candWords = candidate.split(/\s+/).filter(Boolean).length
      if (
        candidate &&
        candidate.length <= 220 &&
        !/\[NO_SPEECH\]|\[UNINTELLIGIBLE\]/i.test(candidate) &&
        candWords >= origWords + 1 &&
        normalizeKoreText(candidate) !== normalizeKoreText(originalText)
      ) {
        this.opts.onLog?.(
          `[Transcriber] Under-transcribed stub rescue (${voiceBlocks * 40}ms voice, ${Date.now() - t0}ms): "${originalText}" -> "${candidate}"`
        )
        this.emitFinalTranscript(candidate, lang, receivedAtMs, pcm16, true)
        return
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      this.opts.onLog?.(`[Transcriber] Under-transcribed stub rescue error (${Date.now() - t0}ms): ${msg}`)
    } finally {
      clearTimeout(timer)
      this.reverifyInFlight = false
    }
    if (expectedEpoch !== this.connEpoch || this.turnSeq !== reverifyTurnSeq || !this.isReadyForAudio() || this.muted) return
    this.emitFinalTranscript(originalText, lang, receivedAtMs, pcm16, false)
  }

  /**
   * v1.6.30 / v1.7.0 (§B.3.4): Re-verifica en <= 1.8 s un turno corto fuera de contexto usando el WAV crudo en RAM
   * y únicamente las opciones válidas del paso actual del menú (ej. "pollo" -> "corn" en `tortilla`,
   * "banana" -> "no" en `close_condiments`). Si no coincide o vence timeout, emite el texto original.
   */
  private async reverifyContextualFinal(
    expectedEpoch: number,
    originalText: string,
    lang: KoreLang | null,
    pcm16: Buffer,
    exp: ActiveEarExpectation,
    receivedAtMs: number
  ): Promise<void> {
    const spec = resolveContextualEarSpecForReverify(exp, this.lastAssistantPrompt)
    if (!spec) {
      this.emitFinalTranscript(originalText, lang, receivedAtMs)
      return
    }
    const reverifyTurnSeq = this.turnSeq
    this.reverifyInFlight = true
    const t0 = Date.now()
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 2_400)
    try {
      const { pcm: normPcm } = normalizeRescueSpanPcm16(pcm16)
      const wavB64 = wrapPcm16MonoToWav(normPcm, 16_000).toString('base64')
      // v1.6.50 (#826 / b17aac0a): En `drink_or_dessert` y clips >= 2.0s incl. padding (~1.44s voz real), usar transcripción limpia
      // sin lista de bebidas para evitar sesgo "con eso" / "un Café de olla", manteniendo línea neutra anti-confusión.
      const useCleanUnprimedPrompt = shouldUseCleanUnprimedReverifyPrompt(spec.stateLabel, pcm16.length)
      const baseUnprimed = buildUnprimedDualEarRescuePrompt({
        sessionLang: this.sessionLang ?? exp.lang ?? null,
        langLocked: this.sessionLangLocked,
        stateHint: spec.stateLabel,
      })
      const promptText = useCleanUnprimedPrompt
        ? `${baseUnprimed} If unclear, reply [OTHER].`
        : `${baseUnprimed} ${spec.promptHint}`
      const resp = await this.callRescueAudioModel(wavB64, promptText, 192, ac.signal)
      if (expectedEpoch !== this.connEpoch || this.turnSeq !== reverifyTurnSeq || !this.isReadyForAudio() || this.muted) return
      const candidate = cleanTranscriptFragment(
        String(resp?.text || '').replace(/^["'«“]+|["'»”]+$/g, '').trim()
      )
      const candNorm = normalizeContextualEarCandidate(candidate)
      // v1.6.50 (#826): jamás permitir que `reverifyContextualFinal` sustituya un "Sí"/"Yes" aislado en `drink_or_dessert` por un ítem inventado
      const blocksBareYesToMenuItem = shouldBlockBareYesRewriteToMenuItem(
        originalText,
        spec.stateLabel,
        candNorm
      )
      const origNormCmp = normalizeContextualEarCandidate(originalText)
      const blocksTierOppositeSwap =
        spec.stateLabel === 'tier' &&
        ((/\b(?:reg|ular|gular|egular)\b/.test(origNormCmp) && /\bsuper|supreme\b/.test(candNorm)) ||
          (/\b(?:sup|uper|super)\b/.test(origNormCmp) && /\bregular|normal|sencill/.test(candNorm)))
      if (
        !blocksBareYesToMenuItem &&
        !blocksTierOppositeSwap &&
        candidate &&
        !/\[OTHER\]|\[NO_SPEECH\]|\[UNINTELLIGIBLE\]/i.test(candidate) &&
        spec.matchesChoice(candNorm)
      ) {
        this.opts.onLog?.(
          `[Transcriber] Contextual-ear fix (${spec.stateLabel}, ${Date.now() - t0}ms): "${originalText}" -> "${candidate}"`
        )
        this.emitFinalTranscript(candidate, lang, receivedAtMs, pcm16, true)
        return
      }
    } catch {
      // Fall back to original transcript safely on timeout/error
    } finally {
      clearTimeout(timer)
      this.reverifyInFlight = false
    }
    if (expectedEpoch !== this.connEpoch || this.turnSeq !== reverifyTurnSeq || !this.isReadyForAudio() || this.muted) return
    this.emitFinalTranscript(originalText, lang, receivedAtMs, pcm16, false)
  }
}
