/**
 * @module services/kore-native/engine/asr-normalizer
 * @description Normalización fonética ASR, expresiones regulares de intención y filtros de disponibilidad
 *   para el motor nativo `TEG-KoreNative` (Tacos Gavilan).
 *
 * @businessRules
 * - Módulo puro sin estado ni dependencias internas de otros módulos del motor (nivel 0 del DAG).
 * - Preserva intactos los rescates fonéticos de producción (`flanes`, `champurrados`, `sopes`, `burrito`, `mulita`,
 *   `hasBulkDrinkContainer` excluyendo `café de olla` y `frijol de la olla`, y `sin ensalada`).
 * - Moneda estrictamente `USD`; Tripa descontinuada permanentemente.
 *
 * @dataFlow
 * - Extraído de `order-brain.ts` (`v1.5.9` Parte B); importado por `modifier-extractor.ts`, `pending-resolver.ts`,
 *   `fast-paths.ts` y `order-brain.ts`.
 *
 * @notes
 * - Cero ciclos de importación; refactor 100 % retrocompatible (`v1.6.0`, sin cambios de lógica ni de texto).
 * - `v1.6.39` (2026-12-27, Auditoría Forense Corte 5:30 PM — 11 WAVs / 16 Autos Reales #6 LA Central):
 *   * `P0-2`: `OPEN_FILLER_STARTER_RE` y `STRAY_SINGLE_ARTICLE_RE` admiten puntuación invertida inicial `^[¿¡\s]*` y final `[?.…,!¡\s]*$` (`"¿Me das"`, `"¿Me puedes dar"`, `#585`); agrega `TURN1_BARE_ACK_OR_APOLOGY_RE` (`"Sí."`, `"Sorry,"`, `"Perdón"`, `"Disculpe"`, `#585`/`#610`).
 *   * `P1-1`: `stripPendingTrailingAudioCheck` recorta sufijos de chequeo de audio (`"Beef. Hello?"` -> `"Beef"`, `#567`) preservando `"Hello?"` aislado; `normalizeAsrOrderPhrases` rescata `"free <platillo>" -> "three <platillo>"` bajo triple-beep HME de Carril 2 solo en arranques explícitos de orden (`#575`), preservando preguntas reales (`"Do you have free tacos?"`) y cortesías (`"free side beans"`).
 * - `v1.6.38` (2026-12-27, Auditoría Forense 66 WAVs / 75 Autos Reales #6 LA Central):
 *   * `P1-3`: `ADDITIVE_QTY_CUE_RE` incluye `a second`, `un(a) segundo/a`, `one more`, `uno/a más`, `another one` (`#1388`);
 *     `DRIVER_NAME_STOPWORDS_RE` + `extractSingleDriverOrderFromSegment` rechaza con `.some()` nombres con tokens de plataforma/acción (`#1526`, `#1527`) preservando `"Ray"` / `"Sartoni"` (`#23`).
 *   * `P1-4`: `AI_IDENTITY_QUESTION_RE` cubre `"¿Es un robot?"` / `"Are you a real person?"` (`#1450`), `\bsupre\b -> supreme` y `"burrito supreme" -> "super burrito"` (`#21`), y `CUSTOMER_QUESTION_RE` cubre preguntas multi-palabra de ingredientes (`#2`).
 *   * `P1-5`: rescates fonéticos Spanglish `"huarache" -> "horchata"` (`#1494`), `"har-my-ka" -> "jamaica"` (`#236`), `"those are chatas / those horchatas" -> "dos horchatas"` (`#1551`) y colapso de autocorrección `"un agua, una horchata" -> "una horchata"` (`#122`).
 * - `v1.6.50` (fix auditoría `#39` / `#826`): normaliza `\bcode\s+zero\b -> Coke Zero` protegiendo códigos de pickup/order/error/zip.
 * - `v1.7.0` (`Contract CB-1`, `§C.1–§C.3`):
 *   * Exporta `KORE_RESCUE_PRE_ONSET_FRAMES = 11` (`+440 ms`), `buildUnprimedDualEarRescuePrompt` (`<= 45` palabras, cero *menu-stuffing*, ancla `ES`/`EN` y veto a idiomas ajenos), `isSuspiciousCrossLangShortHallucination` y `resolveIntraUtteranceSelfRepairs` (Levelt Step 0 en `normalizeAsrOrderPhrases`).
 *   * Agrega normalizaciones fonéticas probadas en corpus (17 variantes de `champurrado`, `"those <platillo ES>" -> "dos"`, `"todo el martes / en martes" -> "todo aparte"`, `"sope burrito" -> "super burrito"`, `"<qty> sobres de <carne>" -> "<qty> sopes de <carne>"`, `"otro <plural>" -> "cuatro <plural>"`, `"About all of it" -> "a bottle of water"`).
 *   * Desacopla `REPEAT_NOISE_REPLY_ES/EN` de `PULL_CLOSER_SCREEN_ES/EN` y repara bordes de palabra/acentos y contexto interrogativo/alergias en `CUSTOMER_QUESTION_RE`.
 */

import { normalizeKoreText } from '../../../lib/drive-thru-kore-order'
import type { KoreLang } from './types'

export const DONE_PHRASE_RE =
  /^(?:(?:y|and|so|si|sí|no|oh|ah|eh|mm|bueno|okay|ok|okey|yeah|yep|nope|uh)\s*,?\s*)*(?:ya\s+es\s+todo|ya\s+est[aá]\s+todo|es\s+todo|eso\s+es\s+todo|es\s+solamente|ser[ií]a\s+todo|ser[aá]\s+todo|va\s+a\s+ser\s+(?:es\s+)?todo|(?:ya\s+)?solo\s+eso(?:\s*,?\s*est[aá]\s+bien)?|solamente(?:\s*,?\s*(?:eso\s+)?est[aá]\s+bien|\s+eso)?|nada\s+m[aá]s|(?:ya\s*,?\s*)?no\s+m[aá]s|nom[aá]s|es\s+completo|order\s+completed|that'?s\s+(?:it|all|everything|fine|good)|that\s+is\s+(?:it|all|everything|fine|good)|it'?s\s+all|that(?:'ll|\s+will|\s+would|\s+should|'?s\s+going\s+to|\s+is\s+going\s+to)\s+be\s+(?:it|all|everything)|that(?:'ll|\s+will)\s+do|we'?re\s+(?:good|all\s+set|set)|i'?m\s+(?:good|all\s+set|set)|all\s+good|(?:as[ií]\s*,?\s*)?est[aá]\s+bien(?:\s*,?\s*(?:as[ií]|(?:la|mi)\s+orden))?|todo\s+(?:est[aá]\s+)?bien|todo\s*,?\s*(?:eso\s+)?es\s+todo|nothing\s+else|all\s+set)(?:[\s.,!]*(?:se[ñn]orita|se[ñn]or|amigo|amiga|joven|mami|la\s+jefa|jefa|jefe|miss|ma'?am|gracias|muchas\s+gracias|por\s+favor|please|thank\s+you|thanks|ya\s+es\s+todo|es\s+todo|eso\s+es\s+todo|nada\s+m[aá]s|as[ií]|(?:la|mi)\s+orden|that'?s\s+(?:it|all)|nothing\s+else|¿?cu[aá]nto\s+(?:es|ser[ií]a|va\s+a\s+(?:ser|salir)|me\s+sale|me\s+cuesta|cuesta|viene\s+siendo)(?:\s+(?:mi|el)\s+total)?|¿?cu[aá]l\s+es\s+el\s+total|what'?s\s+my\s+total|how\s+much(?:\s+(?:is|will|would)\s+(?:it|that|my\s+order|everything)(?:\s+be)?)?))*[.!?]*$/i

/**
 * Fix Orden #883 (v1.5.5): Muletillas puras de pausa/pensamiento ("Oh", "Ah", "Eh", "Uh", "Um", "Hmm", "Mmm", "Este", "Pues", "A ver").
 * JAMÁS responder con voz ni mutear el micrófono — en #883 un "Oh" (160 ms) disparó 5 s de habla que tapó
 * el pedido completo ("cinco champurrados, un burrito de asada y una horchata mediana").
 */
export const BARE_HESITATION_FILLER_RE =
  /^(?:(?:oh+|ah+|eh+|uh+|um+|hm+|hmm+|mm+|mmm+|este|pues|a\s+ver)(?:\s+(?:oh+|ah+|eh+|uh+|um+|hm+|hmm+|mm+|mmm+))*|[b-df-hj-np-tv-xz])[.,!?…]*$/i

/** Respuesta negativa escueta tras "¿Algo de tomar?" / "Anything to drink?" (#1351): significa "sin bebida", JAMÁS cerrar toda la orden. */
/** v1.6.17 (Fix #a10f2696): número suelto sin platillo ni pregunta de cantidad jamás puede clonar ítems (ej. "cuatro" -> +4x Taco Pastor). */
export const BARE_NUMBER_ONLY_RE =
  /^(?:(?:y|and|eh|ah|uh|um|mm)\s*,?\s*)*(\d{1,2}|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:\s*,?\s*(?:por\s+favor|please|gracias|thanks|m[aá]s|more))?[.!?]*$/i

export const BARE_NO_DRINK_REPLY_RE =
  /^(?:(?:ah+|eh+|oh+|uh+|um+|mm+|hmm+|bueno|pues)[.,\s]+)?(?:(?:(?:no|nope|nah|nel|nop|nada)(?:[.,\s]+(?:no|nope|nah|nel|nop|nada|ya\s+no|solo|solamente))*|ya\s+no|solo)(?:[.,\s]*(?:gracias|muchas\s+gracias|thanks|thank\s+you|por\s+ahora|ahorita\s+no|right\s+now|de\s+tomar\s+no|nada\s+de\s+tomar|nothing\s+to\s+drink|no\s+drinks?|la\s+comida|eso|as[ií]|(?:as[ií]\s*,?\s*)?est[aá]\s+bien(?:\s*,?\s*(?:as[ií]|(?:la|mi)\s+orden))?|todo\s+(?:est[aá]\s+)?bien|that'?s\s+(?:fine|good|all|it)|i'?m\s+(?:good|all\s+set)|we'?re\s+(?:good|all\s+set)|all\s+(?:good|set)))*|(?:(?:no\s+quiero|sin)\s+(?:condimentos?|extras?|salsa\s+extra|nada\s+extra)|no\s+(?:condiments?|extras?)|nada\s+de\s+tomar|de\s+tomar\s+nada|nothing\s+to\s+drink|no\s+drinks?|(?:no[.,\s]*)?(?:(?:as[ií]\s*,?\s*)?est[aá]\s+bien(?:\s*,?\s*(?:as[ií]|(?:la|mi)\s+orden))?|todo\s+(?:est[aá]\s+)?bien|we'?re\s+(?:good|all\s+set)|i'?m\s+(?:good|all\s+set)|all\s+(?:good|set)|that'?s\s+(?:fine|good)|that(?:'ll|\s+will)\s+do))(?:[.,\s]*(?:gracias|muchas\s+gracias|thanks|thank\s+you|as[ií]))*)[.!?]*$/i

/** v1.6.25 (#f6ead452 / regla #9j) + v1.6.38 (#1450) + v1.6.54: detecta preguntas sobre si Kora es IA/máquina/robot (incl. "¿Estoy hablando con un robot?"). */
export const AI_IDENTITY_QUESTION_RE =
  /(?:(?:¿\s*)?\b(?:s[ií]\s*,?\s+)?(?:usted\s+es|t[uú]\s+eres|eres|sos|es(?:\s+usted)?|(?:estoy|est[aá]s?)\s+hablando\s+con|estaba\s+hablando\s+con|hablo\s+con|esto\s+es)\s+(?:un[ao]?\s+)?(?:m[aá]quina|robot|ia|a\.?i\.?|inteligencia\s+artificial|computadora|sistema\s+autom[aá]tico|grabaci[oó]n|bot|persona(?:\s+real|\s+de\s+verdad)?)\b|\b(?:are\s+you|is\s+this|am\s+i\s+(?:talking|speaking)\s+(?:to|with)|i\s+just\s+talked\s+to|talking\s+to)\s+(?:an?\s+|the\s+)?(?:ai|a\.i\.|robot|machine|computer|bot|recording|real\s+person|live\s+person|automated\s+(?:system|voice)|artificial\s+intelligence)\b)/i

export function formatUnavailableMeatLabel(raw: string): string {
  const cleaned = raw.trim().toLowerCase()
  if (/^tripas?$|^tripes?$/i.test(cleaned)) return 'tripa'
  if (/^fajitas?$/i.test(cleaned)) return 'fajita'
  return cleaned
}

export const THANKS_ONLY_RE =
  /^(?:(?:oh|ah|uh|mm|no|si|sí|ok|okay|okey|bueno|perfecto|claro|yeah|yep|awesome|great)\s*,?\s*)*(?:gracias|muchas\s+gracias|mil\s+gracias|thank\s+you|thanks|thank\s+you\s+so\s+much)[.!?]*$/i

/** Cancelación explícita de TODA la orden (jamás dispara en "Actually, never mind." aislado ni "Never mind the horchata"). */
export const EXPLICIT_CANCEL_EXTRA_RE =
  /^(?:(?:no|ah|eh|disculpa|disculpe|sorry|actually|sabes\s+qu[eé]|you\s+know\s+what)\s*,?\s*)*(?:cancela(?:r|me)?\s+(?:toda\s+)?(?:la|mi)\s+orden|cancel\s+(?:the\s+|my\s+)?(?:whole\s+|entire\s+)?order|ya\s+no\s+quiero\s+nada|olv[ií]dalo\s+todo|never\s*mind\s+(?:the\s+order|my\s+order|all\s+of\s+it|everything))(?:\s*,?\s*(?:gracias|thanks|por\s+favor|please))*[.!?]*$/i

/** Solo dispara si piden "sobres de salsa/ensalada/asada" SIN especificar color de salsa (verde/roja/picante). */
export const SOPES_MISHEAR_RE =
  /\b(un|una|uno|dos|tres|cuatro|cinco|seis|\d+)\s+sobres?\s+de\s+(?:salsa|ensalada|asada)\b/i

export const EXPLICIT_SALSA_COLOR_RE = /\b(?:verde|roja|green|red|picante|hot|mild|habanero)\b/i

/** Guardia fonética de calle: "un poquito de cabeza" -> confirmar "un burrito de cabeza" (#30 benchmark). */
export const POQUITO_BURRITO_RE =
  /\b(un|una|uno|dos|tres|cuatro|\d+)\s+poquitos?\s+de\s+(carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/i

/** Respuesta corta de ruido externo / sirena ("¿Cómo?", "No te escuché", "Huh?"). */
export const OUTSIDE_NOISE_REPEAT_RE =
  /^(?:(?:ah|eh|uh|perd[oó]n|sorry)\s*,?\s*)*(?:¿?c[oó]mo\??|¿?mande\??|no\s+te\s+escuch[eé]|no\s+escuch[eé]|what\??|huh\??|i\s+can'?t\s+hear\s+you|couldn'?t\s+hear\s+you)[.!?]*$/i

/** Arranque abierto cortado tras una pausa larga ("Can I get a", "And a large", "Y una grande", "¿Me das", "¿Me puedes dar", "Y una"). */
export const OPEN_FILLER_STARTER_RE =
  /^[¿¡\s]*(?:(?:oh\s+)?(?:yes|yeah|si|sí|ok|okay|okey|um|uh|well|so|y|and)[,.\s¿¡]*)*[¿¡\s]*(?:(?:(?:can|could|may)\s+i|i\s+can)\s+(?:also\s+)?(?:get|have)(?:\s+(?:a|an|some))?|let\s+me\s+(?:get|have)(?:\s+(?:a|an|some))?|i(?:'ll|'d)\s+(?:have|like|take)(?:\s+(?:a|an|some))?|i\s+want(?:\s+(?:a|an|some))?|give\s+me(?:\s+(?:a|an|some))?|me\s+(?:puede|puedes|podr[ií]as?|da|das|regala|regalas)\s*(?:dar|regalar)?(?:\s+(?:un|una|unos|unas))?|quiero(?:\s+(?:un|una|unos|unas))?|quisiera(?:\s+(?:un|una|unos|unas))?|(?:y|and)\s+(?:un|una|unos|unas|a|an)|(?:un|una|a|an))(?:\s+(?:small|medium|med|large|lg|chic[ao]|median[ao]|grande))?(?:\s*,?\s*(?:uh|um|este|eh))*[?.…,!¡\s]*$/i

/** Fragmento de 1 palabra artículo/preposición/muletilla sin platillo (08:34 AM "la" -> jamás disparar "¿De qué carne?"). */
export const STRAY_SINGLE_ARTICLE_RE =
  /^[¿¡\s]*(?:el|la|los|las|un|una|unos|unas|de|del|al|a|an|the|of|to|y|and|o|or|uh|um|eh|ah|mm|hmm|este)[?.…,!¡\s]*$/i

/** v1.6.39 (P0-2 #585/#610): acuse de saludo o micro-disculpa de 1 palabra en Turno 1 con carrito vacío ("Sí.", "Yes", "Sorry,", "Perdón", "Disculpe"). */
export const TURN1_BARE_ACK_OR_APOLOGY_RE =
  /^[¿¡\s]*(?:s[ií]|yes|yeah|yep|yup|sorry|perd[oó]n|disculp[ae])[?.…,!¡\s]*$/i

export const DRIVER_NAME_STOPWORDS_RE =
  /^(?:uber|uber\s*eats|eats|doordash|door\s*dash|door|dash|grubhub|grub\s*hub|grub|hub|postmates|caviar|delivery|deliveries|delivering|pickup|pick\s*up|pick|picking|up|order|orders|orden|[oó]rdenes|driver|repartidor|recoger|recogiendo|go\s+forward|window|ventana|drive\s*thru|s[ií]|yes|yeah|yep|yup|no|nope|ok|okay|okey|claro|buenas|buenos|al[oó]|mande|este|eh|uh|um|ah|listo|nada|uno|una|muy|bien|good|sure|alright|hey|thanks|thank\s+you|gracias|hello|hola|hi|please|por\s+favor|wait|moment|minute|minuto|un\s+momento|tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|champurrados?|horchatas?|jamaicas?|cokes?|cocas?|coffee|caf[eé]|water|agua|me|my|the|here|aqu[ií]|now|today|for|para|have|got|tengo|vengo|traigo|t[aá]\s+bien|est[aá]\s+bien|as[ií]\s*,?\s*est[aá]\s+bien|est[aá]\s+bien\s*,?\s*as[ií]|todo\s+bien|all\s+good|i'?m\s+good|we'?re\s+good|that'?ll\s+do|correcto|correcta)$/i

function hasBlockedDriverNameToken(candidate: string): boolean {
  const trimmed = candidate.trim()
  if (!trimmed) return true
  if (DRIVER_NAME_STOPWORDS_RE.test(trimmed)) return true
  const contentWords = trimmed
    .split(/\s+/)
    .map((w) => w.replace(/^[.,!?¿¡'’-]+|[.,!?¿¡'’-]+$/g, ''))
    .filter((w) => w.length > 0 && !/^(?:and|y|&)$/i.test(w))
  if (contentWords.length === 0) return true
  return contentWords.some((w) => DRIVER_NAME_STOPWORDS_RE.test(w))
}

function cleanExplicitDriverCandidate(rawCapture: string): string {
  return rawCapture
    .replace(/[.,!?]+$/, '')
    .replace(
      /\s+(?:(?:on|from|for|with|de|para|por|en)\s+)?(?:doordash|door\s*dash|uber\s*eats?|grubhub|grub\s*hub|postmates|caviar|delivery|pickup|pick\s*up)\b.*$/i,
      ''
    )
    .replace(/\s+(?:and|y|&|on|from|for|with|para|por|de|order|orden|pickup|delivery|please|por\s+favor|thanks|gracias)$/i, '')
    .replace(/\s+(?:one|another|second|otra|otro)$/i, '')
    .trim()
}

function extractSingleDriverOrderFromSegment(
  rawSegment: string,
  allowBareName: boolean
): { customer_name?: string; order_code?: string } | null {
  const raw = String(rawSegment || '').trim()
  if (!raw) return null
  const nameAtom = "[A-ZÁÉÍÓÚÑa-záéíóúñ][A-ZÁÉÍÓÚÑa-záéíóúñ.'-]*"
  const nameSpan = `(?:${nameAtom}(?:\\s+(?:and|y|&)\\s+${nameAtom}|\\s+${nameAtom}){0,2})`
  const explicitCuePatterns = [
    new RegExp(`\\b(?:pick(?:ing)?\\s+up\\s+for|for|para|name\\s+is|nombre(?:\\s+es)?|a\\s+nombre\\s+de)\\s+(?:a\\s+|an\\s+|el\\s+|la\\s+)?(${nameSpan})`, 'gi'),
    new RegExp(`\\b(?:doordash|door\\s*dash|uber\\s*eats|uber|grubhub|grub\\s*hub|postmates|caviar)\\s*[,:\\-]\\s*(?:for\\s+|para\\s+|a\\s+|el\\s+|la\\s+)?(${nameSpan})`, 'gi'),
  ]
  let validExplicitName = ''
  for (const cueRe of explicitCuePatterns) {
    let m: RegExpExecArray | null
    while ((m = cueRe.exec(raw)) !== null) {
      const cleaned = cleanExplicitDriverCandidate(m[1])
      if (cleaned.length >= 2 && !hasBlockedDriverNameToken(cleaned)) {
        validExplicitName = cleaned
        break
      }
      cueRe.lastIndex = m.index + 1
    }
    if (validExplicitName) break
  }
  const codeMatch = /\b(?:code|c[oó]digo|order\s*(?:number|#|id)?|orden\s*(?:n[uú]mero|#)?)\s*([A-Z0-9-]{3,10})\b/i.exec(raw)
  const validCode = codeMatch && /\d/.test(codeMatch[1]) ? codeMatch[1].trim().toUpperCase() : ''
  if (validExplicitName || validCode) {
    return {
      ...(validExplicitName ? { customer_name: validExplicitName } : {}),
      ...(validCode ? { order_code: validCode } : {}),
    }
  }
  if (!allowBareName) return null
  const stripped = raw
    .replace(/^(?:(?:it'?s|is|es|se\s+llama|for|para|a|an|uh|um|eh|ah|yes|yeah|si|sí|ok|okay)(?:\s*,\s*|\s+))+/i, '')
    .replace(/\s*,?\s*(?:please|por\s+favor|thanks|gracias)[.!?]*$/i, '')
    .replace(/[.,!?¿¡]+$/g, '')
    .trim()
  if (stripped.length < 2 || stripped.length > 40) return null
  if (DRIVER_NAME_STOPWORDS_RE.test(stripped)) return null
  if (/^[A-Z0-9]{3,8}$/i.test(stripped) && /\d/.test(stripped)) {
    return { order_code: stripped.toUpperCase() }
  }
  if (/^[A-ZÁÉÍÓÚÑa-záéíóúñ][A-ZÁÉÍÓÚÑa-záéíóúñ.'-]*(?:\s+(?:and|y|&)\s+[A-ZÁÉÍÓÚÑa-záéíóúñ][A-ZÁÉÍÓÚÑa-záéíóúñ.'-]*|\s+[A-ZÁÉÍÓÚÑa-záéíóúñ][A-ZÁÉÍÓÚÑa-záéíóúñ.'-]*){0,2}$/.test(stripped)) {
    if (hasBlockedDriverNameToken(stripped)) return null
    const words = stripped.split(/\s+/)
    const formatted = words
      .map((w) => (/^(?:and|y|&)$/i.test(w) ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1)))
      .join(' ')
    return { customer_name: formatted }
  }
  return null
}

/**
 * v1.6.23 (B5): extrae una o MÚLTIPLES órdenes de delivery en el mismo turno
 * (ej. "One for Samira K. and one for Denny's P.") preservando nombres compuestos ("Joe and Alex").
 */
export function extractDriverOrdersFromText(
  text: string,
  allowBareName = false
): Array<{ customer_name?: string; order_code?: string }> {
  const raw = String(text || '').trim()
  if (!raw) return []
  const multiSplitRe =
    /(?:[,;.]?\s+\b(?:and|y)\s+(?:(?:one|another|a\s+second|the\s+second|otra|un[ao]\s+segund[ao]|also|tambi[eé]n)\s+)?(?=(?:for|para|code|c[oó]digo|order\s*(?:number|#|id)?|orden\s*(?:n[uú]mero|#)?)\b)|[,;.]\s+(?=(?:one\s+for|another\s+for|for|para|otra\s+para|code|c[oó]digo)\b))/i
  const parts = raw
    .split(multiSplitRe)
    .map((p) => p.trim())
    .filter(Boolean)
  const results: Array<{ customer_name?: string; order_code?: string }> = []
  const seenKeys = new Set<string>()
  for (const part of parts.length > 1 ? parts : [raw]) {
    const hit = extractSingleDriverOrderFromSegment(part, parts.length === 1 ? allowBareName : false)
    if (!hit) continue
    const key = `${(hit.customer_name || '').toLowerCase()}|${(hit.order_code || '').toUpperCase()}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    results.push(hit)
  }
  if (results.length === 0 && parts.length > 1) {
    const single = extractSingleDriverOrderFromSegment(raw, allowBareName)
    if (single) results.push(single)
  }
  return results
}

export function extractDriverOrderFromText(
  text: string,
  allowBareName = false
): { customer_name?: string; order_code?: string } | null {
  return extractDriverOrdersFromText(text, allowBareName)[0] ?? null
}

export const PLURAL_MENU_NOUNS_PATTERN =
  '(?:tacos|burritos|quesadillas|mulitas|sopes|tortas|vampiros|nachos|plates|orders|drinks|horchatas|jamaicas|tamarindos|cokes|sprites|fantas|lemonades|champurrados|flans|cheesecakes|sodas|waters|coffees)'

const SAFE_PRE_QTY_MODIFIER_WORD = '(?:carne|asada|steak|al|pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo|milanesa|cubana|jamon|salchicha|regular|super|supreme|small|medium|large|med|lg|plain|veggie|vegetarian|cheese|bean|beans|rice|breakfast|egg|eggs|corn|flour|green|red|soft|crispy|spicy|mild|extra|more|other|cold|hot|iced|sweet)'

export const FOR_FOUR_HOMOPHONE_RE = new RegExp(
  `(?<!\\b(?:salsa|sauce|chile|limes?|limones?|crema|cream|guac|guacamole|cheese|queso|napkins?|servilletas?|forks?|spoons?|bags?|bolsas?|wait|waiting|ready|pay|paying|paid|charge|asking|ask|looking|look|came|come|here|pickup|order|time|good|fine|there|enough|extra|more|side|sides|onions?|cilantro|beans?|rice|tortillas?|chips?|water|ice|it|that|this|all|my|the|our|his|her|their)\\s+)\\bfor\\s+(?=(?:${SAFE_PRE_QTY_MODIFIER_WORD}\\s+){0,2}${PLURAL_MENU_NOUNS_PATTERN}\\b)`,
  'gi'
)

export const TO_TWO_HOMOPHONE_RE = new RegExp(
  `(?<!\\b(?:want|need|like|love|going|gonna|try|trying|ready|able|have|had|used|next|up|close|back|switch|change|add|go)\\s+)\\b(?:to|too)\\s+(?=(?:${SAFE_PRE_QTY_MODIFIER_WORD}\\s+){0,2}${PLURAL_MENU_NOUNS_PATTERN}\\b)`,
  'gi'
)

export const BURRITO_MISHEAR_WITH_FILLING_RE =
  /\b(?:tubito|turito|purito|borrito|burito|churrito)(s)?(?=\s+(?:de\s+)?(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|arroz|frijol(?:es)?|beans?|rice|queso|cheese|vegetariano|veggie|pura\s+carne|meat\s+only|regular|super)\b)/gi

export const BURRITO_MISHEAR_WITH_QTY_RE =
  /\b(un|una|uno|dos|tres|cuatro|cinco|otro|super|regular|\d+)\s+(?:tubito|turito|purito|borrito|burito)(s)?\b/gi

export const MULITA_MISHEAR_WITH_QTY_RE =
  /\b(un|una|uno|dos|tres|cuatro|cinco|seis|super|regular|\d+)\s+bolita(s)?\b/gi

export const MULITA_MISHEAR_WITH_FILLING_RE =
  /\bbolita(s)?(?=\s+de\s+(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|queso|cheese)\b)/gi

/** Mishear aislado de ASR "borrado" (regla aprendida ec0de376): jamás borrar líneas del carrito. */
export const ISOLATED_BORRADO_RE =
  /^(?:(?:un|una|el|la|y|no|ah|eh|mm)\s*,?\s*)*borrad[oa]s?(?:\s*,?\s*(?:por\s+favor|please))?[.!?]*$/i

/** Solicitud explícita del cliente de hablar con una persona / cajera / representante real (ampliado v1.6.28 #b79b361d; v1.6.38 #1450 excluye pregunta "¿Are you a real person?"; v1.6.54 #17 arregla "Representative.", "Is there anyone here representative?" y excluye negaciones/relatos). */
const HUMAN_CASHIER_NEGATION_OR_STORY_RE =
  /\b(?:don'?t|do\s+not|didn'?t|no)\s+(?:need|want|ask\s+for)\s+(?:a\s+|an\s+|the\s+|un[ao]?\s+)?(?:manager|gerente|representative|representante|cashier|cajer[ao]|person|persona|supervisor)|^\s*(?:vengo|venimos|vine|estoy|estaba|habl[eé]|ya\s+habl[eé])\s+con\s+(?:la\s+|el\s+|un[ao]?\s+)?(?:persona|cajer[ao]|gerente|alguien)\b/i

const HUMAN_CASHIER_REQUEST_CORE_RE =
  /(?:^\s*representative[.!?]*$|\b(?:(?:hablar|platicar)\s+con\s+(?:la\s+|el\s+|un[ao]?\s+)?(?:persona(?:\s+en\s+vivo|\s+de\s+verdad|\s+real)?|humano|cajer[ao]|representante|gerente|manager|encargad[ao]|supervisor[a]?|operador[a]?|compa[ñn]er[ao]|alguien(?:\s+real)?)|(?:una?\s+)?(?:persona(?:\s+real|\s+en\s+vivo|\s+de\s+verdad)?|representante|gerente)(?:\s*,?\s*por\s+favor)?\s*,?\s*para\s+hablar|agente\s+humano|p[aá]sa(?:me)?\s+(?:con\s+)?(?:la\s+|el\s+|un[ao]?\s+)?(?:cajer[ao]|persona(?:\s+en\s+vivo|\s+real)?|representante|gerente|encargad[ao]|alguien)|quiero\s+(?:a\s+)?(?:la\s+|el\s+|un[ao]?\s+)?(?:cajer[ao]|persona(?:\s+en\s+vivo|\s+real)?|representante|gerente|alguien)|(?:necesito|ocupo|dame)\s+(?:un[ao]?\s+)?(?:representante|gerente|cajer[ao]|persona\s+real)|put\s+me\s+(?:through\s+to\s+|with\s+|on\s+)?(?:a\s+|the\s+)?(?:live\s+person|real\s+person|person|human|cashier|representative|manager|supervisor|operator|team\s+member|somebody|someone)|(?:let\s+me|can\s+i|could\s+i|i\s+(?:want|need)\s+to|need\s+to|want\s+to)\s+(?:get|have|speak\s+(?:to|with)|talk\s+(?:to|with))\s+(?:a\s+|an\s+|the\s+)?(?:live\s+person|real\s+person|person|human|cashier|representative|rep|manager|supervisor|employee|associate|worker|operator|team\s+member|somebody|someone|anybody|anyone)|(?:have|need|want|is\s+there|give\s+me|get\s+(?:me\s+)?)\s*(?:a\s+|an\s+|the\s+|anyone\s+here\s+)?(?:live\s+person|real\s+person|representative|manager|supervisor|human|cashier|team\s+member|operator|employee)|speak\s+(?:to|with)\s+(?:a\s+|an\s+|the\s+)?(?:live\s+person|real\s+person|person|human|cashier|representative|manager|supervisor|employee|team\s+member|somebody|someone|anybody|anyone)|talk\s+to\s+(?:a\s+|an\s+|the\s+)?(?:live\s+person|real\s+person|person|human|cashier|representative|manager|supervisor|employee|team\s+member|somebody|someone|anybody|anyone)|(?<!\b(?:are\s+you|is\s+this|you'?re|you\s+are)\s+(?:a\s+|an\s+)?)(?<!\bam\s+i\s+(?:talking|speaking)\s+(?:to|with)\s+(?:a\s+|an\s+)?)(?:live|real)\s+person(?:\s+please)?|(?:a\s+)?(?:representative|manager|cashier|person)\s+please)\b)/i

export const HUMAN_CASHIER_REQUEST_RE = {
  test(text: string): boolean {
    const s = String(text || '')
    if (!s || HUMAN_CASHIER_NEGATION_OR_STORY_RE.test(s)) return false
    return HUMAN_CASHIER_REQUEST_CORE_RE.test(s)
  },
}

/** Contenedores de bebida caliente para llevar (Orden #764 + bb7989ca 11:25 AM: "galón / caja / container de champurrado" -> Champurrado To-Go Box 96oz). */
export const BULK_CONTAINER_RE = /\b(?:gal[oó]n(?:es)?|gallons?|caj(?:a|ita)s?|box(?:es)?|ollas?|termo|jug|containers?|contenedor(?:es)?)\b/i

export const MULTI_BULK_RE =
  /\b(?:dos|2|2x|tres|3|3x|cuatro|4|two|three|four)\s+(?:gal[oó]n(?:es)?|gallons?|caj(?:a|ita)s?|box(?:es)?|ollas?|containers?|contenedor(?:es)?)\b/i

/** Fix v1.5.8 (bb117fef) + v1.7.6 (bb7989ca): detecta contenedor grande (galón/caja/olla/box/termo/container) SIN confundir "café de olla", "frijol de la olla" ni "beans container". */
export function hasBulkDrinkContainer(text: string): boolean {
  const scrubbed = text
    .replace(/\bcaf[eé]s?\s+de\s+(?:la\s+)?olla\b/gi, ' ')
    .replace(/\bfrijol(?:es)?\s+de\s+(?:la\s+)?olla\b/gi, ' ')
    .replace(/\b(?:frijol(?:es)?|beans?|arroz|rice|salsas?)\s+containers?\b/gi, ' ')
    .replace(/\bcontainers?\s+(?:of|de)\s+(?:frijol(?:es)?|beans?|arroz|rice|salsas?)\b/gi, ' ')
  return BULK_CONTAINER_RE.test(scrubbed)
}

/** Saludo o verificación de presencia del cliente ("¿Hola?", "¿Aló?", "¿Me escuchas?", "Hello?", "Are you there?"). */
export const HELLO_OR_PRESENCE_RE =
  /^(?:(?:ah|eh|uh|oiga|oye|disculpa|disculpe|excuse\s+me)\s*,?\s*)*(?:¿?hola\??|¿?al[oó]\??|¿?bueno\??|¿?(?:s[ií]\s+)?me\s+escuchas?\??|¿?est[aá]s?\s+ah[ií]\??|¿?hay\s+alguien\??|hello\??|hi\s+there\??|are\s+you\s+there\??|can\s+you\s+hear\s+me\??|anyone\s+there\??)(?:\s*,?\s*(?:hola|hello|buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches))*[.!?]*$/i

/** v1.6.39 (P1-1 #567): sufijo de chequeo de audio pegado tras una respuesta pendiente ("Beef. Hello?", "Asada, ¿me escuchas?"). */
export const PENDING_TRAILING_AUDIO_CHECK_RE =
  /(?:[,.;!\s?]+(?:[¿¡]*\s*(?:hello|hola|al[oó]|bueno|buenos|are\s+you\s+there|can\s+you\s+hear\s+me|anyone\s+there|(?:s[ií]\s+)?me\s+escucha[sn]?|est[aá]s?\s+ah[ií])\s*\?*))+[.!?\s]*$/i

/** Recorta sufijos de chequeo de audio en turnos con `pending` activo, dejando intacto un `"Hello?"` aislado. */
export function stripPendingTrailingAudioCheck(raw: string): string {
  const trimmed = String(raw || '').trim()
  if (!trimmed || HELLO_OR_PRESENCE_RE.test(trimmed)) return trimmed
  const stripped = trimmed.replace(PENDING_TRAILING_AUDIO_CHECK_RE, '').replace(/[,.;!\s]+$/, '').trim()
  if (!stripped || HELLO_OR_PRESENCE_RE.test(stripped)) return trimmed
  return stripped
}

/** Turnos benignos (saludos, esperas, cortesías o muletillas cortas) que JAMÁS deben subir `consecutiveFailureTurns`. */
export const BENIGN_NON_CONFUSION_TURN_RE =
  /^[¿¡\s]*(?:(?:buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches|hola|hi|hello|hey|good\s+(?:morning|afternoon|evening)|i|un\s+(?:momento|momentito|segundo|segundito|minuto|minutito)|(?:me\s+da(?:s)?|dame|reg[aá]lame|me\s+permite(?:s)?)\s+un\s+(?:segundo|segundito|momento|momentito|minuto|minutito)|perm[ií]tame|perm[ií]teme|esp[eé]rame|esp[eé]reme|d[eé]j(?:ame|eme)\s+ver|estoy\s+viendo|todav[ií]a\s+no|ahorita|no\s+es\s+que|es\s+que|a\s+ver|(?:(?:can|could|may)\s+i\s+(?:get|have)\s+)?(?:a\s+|one\s+)?(?:quick|short|little)\s+(?:second|sec|moment|minute|min)|(?:(?:can|could|may)\s+i\s+(?:get|have)\s+|give\s+me\s+|just\s+|one\s+)(?:a\s+|one\s+)?(?:quick\s+|short\s+|little\s+)?(?:second|sec|moment|minute|min)|let\s+me\s+(?:see|check|look)|still\s+looking|hold\s+on|wait|por\s+favor|please|okay|ok|okey|gracias|muchas\s+gracias|thank\s+you|thanks|s[ií]|si|no|aj[aá]|yeah|yep|nope|uh|um|eh|ah|hmm|mm|just|so|well|bueno|este|pues)\s*[,!.?¿¡]*\s*)+$/i

/** Palabras aisladas ambiguas en inglés/ruido que JAMÁS deben voltear el idioma de ES a EN en Turno 1. */
export const AMBIGUOUS_SINGLE_EN_WORD_RE =
  /^(?:just|ok|okay|okey|yes|yeah|yep|yup|no|nope|hi|hey|uh|um|hmm|mm|so|well|and|the|a|an|wait|one|good)$/i

/** Términos de 1 sola palabra inequívocamente en inglés (excluye palabras compartidas como "super", "regular", "burrito", "tacos"). */
export const CLEAR_SINGLE_EN_WORD_RE =
  /^(?:chicken|steak|medium|large|please|thanks|hello|cheese|beans|rice|corn|flour|green|red|both|water|coffee|coke|lemonade|doordash|grubhub)$/i

/** Detecta sermones largos o explicaciones por ruido ASR (ej. "En Tacos Gavilan no vendemos por pulgadas..."). */
export const NOISE_SERMON_REPLY_RE =
  /\b(?:no\s+vendemos\s+(?:por|\d+\s+pulgadas?|pulgadas?)|pulgadas?|inches?|quiz[aá]s\s+buscaba|a\s+qu[eé]\s+se\s+refiere|no\s+entiendo\s+qu[eé]|por\s+metro|we\s+don'?t\s+sell\s+by|perhaps\s+you\s+meant|(?:what|did)\s+(?:do\s+)?you\s+mean|clarify\s+what\s+you\s+mean|i\s+don'?t\s+understand\s+what)\b/i

export const PULL_CLOSER_SCREEN_ES =
  '¿Podría acercarse un poco más a la pantalla, por favor? No logro escucharle bien.'

export const PULL_CLOSER_SCREEN_EN =
  "Could you please pull a little closer to the screen? I'm having trouble hearing you clearly."

export const REPEAT_NOISE_REPLY_ES =
  'Disculpe, ¿me podría repetir eso, por favor?'

export const REPEAT_NOISE_REPLY_EN =
  'Sorry, could you repeat that for me, please?'

/** +440 ms (11 × 40 ms @ 16 kHz) pre-onset margin so soft greetings ("Buenas tardes") never clip to "linternas". */
export const KORE_RESCUE_PRE_ONSET_FRAMES = 11

function buildDualEarQuestionContextClause(stateHint?: string): string {
  switch (stateHint) {
    case 'quantity':
    case 'high_qty':
      return ' Context: Assistant just asked HOW MANY (a numeric quantity); listen carefully for short numbers rather than greetings.'
    case 'tier':
      return ' Context: Assistant just asked preparation style (Regular or Super).'
    case 'nachos_placement':
    case 'condiment_placement':
      return ' Context: Assistant just asked topping placement (on top/encima or on the side/aparte).'
    case 'drink_size':
      return ' Context: Assistant just asked drink size (medium/mediana or large/grande).'
    case 'tortilla':
      return ' Context: Assistant just asked tortilla type (corn/maíz or flour/harina).'
    case 'salsa_color':
      return ' Context: Assistant just asked green/verde or red/roja salsa.'
    case 'close_condiments':
    case 'drink_or_dessert':
      return ' Context: Assistant just asked if the customer wants anything else or if that completes the order.'
    case 'sopes_confirm':
    case 'burrito_confirm':
      return ' Context: Assistant just asked a short confirmation question.'
    default:
      return ''
  }
}

/** Builds zero-menu-stuffing verbatim Dual-Ear prompt anchored to sticky session language and conversational question type. */
export function buildUnprimedDualEarRescuePrompt(opts?: {
  sessionLang?: KoreLang | null
  langLocked?: boolean
  stateHint?: string
}): string {
  const lang = opts?.sessionLang ?? null
  const locked = Boolean(opts?.langLocked)
  const ctxClause = buildDualEarQuestionContextClause(opts?.stateHint)
  if (locked && lang === 'en') {
    return `Verbatim Mexican taqueria drive-thru transcriber. Customer speaks ENGLISH; transcribe exact English words unless unmistakably Spanish.${ctxClause} ONLY English or Spanish; NEVER Polish, Portuguese, other languages, or timestamps (00:00). Never guess from noise or sirens. Output [NO_SPEECH] if no voice, [UNINTELLIGIBLE] if unclear.`
  }
  if (locked && lang === 'es') {
    return `Verbatim Mexican taqueria drive-thru transcriber. Customer speaks SPANISH; transcribe exact Spanish words unless unmistakably English.${ctxClause} ONLY Spanish or English; NEVER Polish, Portuguese, other languages, or timestamps (00:00). Never guess from noise or sirens. Output [NO_SPEECH] if no voice, [UNINTELLIGIBLE] if unclear.`
  }
  if (lang === 'en') {
    return `Verbatim bilingual Mexican taqueria drive-thru transcriber (primarily English, or Spanish).${ctxClause} Transcribe exact spoken words in ONLY English or Spanish; NEVER Polish, Portuguese, other languages, or timestamps (00:00). Never guess from noise or sirens. Output [NO_SPEECH] if no voice, [UNINTELLIGIBLE] if unclear.`
  }
  return `Verbatim bilingual Mexican taqueria drive-thru transcriber (Spanish or English ONLY; NEVER Polish, Portuguese, other languages, or timestamps 00:00).${ctxClause} Transcribe ONLY exact human words in their exact language. Never guess from noise or sirens. Output [NO_SPEECH] if no voice, [UNINTELLIGIBLE] if unclear.`
}

const FOREIGN_SCRIPT_OR_DIACRITIC_RE =
  /[\u0400-\u04FF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AFąćęłńśźżãõçßřšžğı]/iu

const FOREIGN_OR_OFFMENU_SHORT_HALLUCINATION_RE =
  /^(?:dobrze|no\s+jest|jest|tak\s+jest|dziekuje|prosze|demais|obrigad[oa]|tudo\s+bem|nao\s+sei|bom\s+dia|boa\s+tarde|boa\s+noite|oui|merci|danke|bitte|ja\s+bitte|adverbios?|linternas?|(?:un\s+)?saludos?|dos\s+hongos|que\s+talo\s+bien|subtitulos?|amara\s*org|gracias\s+por\s+ver)$/i

const SHORT_CAFE_HALLUCINATION_NORM_RE = /^(?:un\s+)?cafe(?:\s+de\s+(?:la\s+)?olla)?$/i

const SPANISH_MENU_OR_POLITE_LOANWORD_NORM_RE =
  /\b(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|asada|pastor|pollo|carnitas|cabeza|lengua|buche|chorizo|milanesa|cubana|horchatas?|jamaicas?|tamarindos?|pinas?|champurrados?|flan(?:es)?|arroz|frijol(?:es|itos)?|salsas?|verde|roja|cebollas?|cilantro|guacamole|crema|queso|limones?|chiles?|jalapenos?|maiz|harina|aparte|con\s+todo|gracias|por\s+favor|de\s+nada)\b/i

const PURE_SHORT_SPANISH_FUNCTION_FLIP_RE =
  /^(?:un[ao]?\s+\w+|no\s+se|ya\s+esta|que\s+tal|como\s+estas?|para\s+ti|por\s+aca|hasta\s+luego|buen\s+dia)$/i

/** Sticky session language guard preventing short noisy clips ("That's it" -> "un café") from flipping locked EN/ES sessions. */
export function isSuspiciousCrossLangShortHallucination(params: {
  transcript: string
  sessionLang: KoreLang
  langLocked: boolean
  fromRescue?: boolean
  afterClosingPrompt?: boolean
  durationMs?: number
}): boolean {
  const raw = String(params?.transcript || '').trim()
  if (!raw) return false
  if (FOREIGN_SCRIPT_OR_DIACRITIC_RE.test(raw)) return true
  const norm = normalizeKoreText(raw)
  if (!norm) return false
  const words = norm.split(/\s+/).filter(Boolean)
  if (words.length === 0 || words.length > 5) return false

  if (FOREIGN_OR_OFFMENU_SHORT_HALLUCINATION_RE.test(norm)) return true

  const isRescueOrSubSecond =
    params.fromRescue !== false || (params.durationMs !== undefined && params.durationMs < 1_200)

  if (SHORT_CAFE_HALLUCINATION_NORM_RE.test(norm) && words.length <= 4) {
    if (params.langLocked && params.sessionLang === 'en') {
      if (/^un\s+cafe\b/i.test(norm) || isRescueOrSubSecond || Boolean(params.afterClosingPrompt)) return true
    }
    if (params.afterClosingPrompt && isRescueOrSubSecond) return true
  }

  if (params.langLocked && params.sessionLang === 'en' && words.length <= 3 && isRescueOrSubSecond) {
    if (
      PURE_SHORT_SPANISH_FUNCTION_FLIP_RE.test(norm) &&
      !SPANISH_MENU_OR_POLITE_LOANWORD_NORM_RE.test(norm) &&
      !DONE_PHRASE_RE.test(raw) &&
      !BARE_NO_DRINK_REPLY_RE.test(raw)
    ) {
      return true
    }
  }

  return false
}

/** Normaliza respuestas cortas de ubicación ("martes" -> "aparte") cuando no es pregunta de horario/Taco Tuesday. */
export function normalizePlacementAsrReply(raw: string): string {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return ''
  if (/\b(?:hoy|d[ií]a|taco|tuesday|horario|abren|cierran|especial(?:es)?|promo)\b/i.test(trimmed)) {
    return trimmed
  }
  return trimmed
    .replace(/\b(?:todo\s+(?:el\s+|en\s+)?martes|en\s+martes)\b/gi, 'todo aparte')
    .replace(/^(?:(?:el|en|de|a|por)\s+)?martes([.!?]*)$/i, 'aparte$1')
}

const FAST_SELF_REPAIR_GATE_RE =
  /\b(?:perd[oó]n|disculp[ae]|esp[eé]r[ae](?:te|me)|digo|mejor|i\s+mean|wait\s*,?\s*(?:no|i\s+mean)|sorry|actually\s*,?\s*no|or\s+rather)\b|[—–\-]\s*no\b/i

const INTRA_UTTERANCE_EDIT_MARKER_RE =
  /(?:[,;—–\-]+\s*|\s+)(?:(?:oh|ah|eh|uh|um)\s*,?\s*)?(?:no\s*[,;—–\-]*\s*(?:perd[oó]n|disculp[ae]|esp[eé]r[ae](?:te|me)(?:\s*[,;—–\-]*\s*(?:mejor|s[ií]|si))?|mejor|(?<!\b(?:le|les|te)\s+)digo(?!\s+(?:que|lo\s+mismo)\b))|pero\s+digo|(?<!\b(?:le|les|te|c[oó]mo\s+le|c[oó]mo\s+te|qu[eé]\s+le)\s+)digo(?!\s+(?:que|lo\s+mismo)\b)|perd[oó]n\s*,\s*mejor|perd[oó]n(?=(?:\s*[,;—–\-]+\s*|\s+)(?!por\s+favor\b|gracias\b|(?:y|e|o|ni|pero)\s+|[¿?]|(?:tienen?|hay|cu[aá]nto|qu[eé]|c[oó]mo|d[oó]nde|a\s+qu[eé])\b)(?:un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten|\d+|de\s+|al\s+|sin\s+|con\s+|regular|super|median[ao]|grande|mejor\b|es\s+un[ao]?\b|son\s+|quiero\b|dame\b|me\s+da))|wait\s*,?\s*(?:i\s+mean|no(?:\s*,?\s*(?:i\s+mean|make\s+(?:it|that)))?)|i\s+mean|sorry\s*,?\s*(?:no\s*,?\s*)?(?:i\s+mean|make\s+(?:it|that))|actually\s*,?\s*no(?:\s*,?\s*(?:i\s+mean|make\s+(?:it|that)))?|or\s+rather)(?:\s*[,;—–\-]+\s*|\s+)|(?:[—–\-]+\s*no(?:\s*,\s*|\s+)|,\s*no\s*,\s*)(?=(?:un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten|\d+|a|an|de\s+|mejor\b))/i

const LEADING_BARE_INTER_TURN_CUE_RE =
  /^[¿¡.,!?\s]*(?:(?:oh|ah|eh|uh|um|mm|no|s[ií]|si|este|pues|bueno)\s*[,;—–\-!?.]*\s*)+$/i

const ABANDONED_OPEN_STARTER_RE =
  /^[¿¡.,!?\s]*(?:(?:este|pues|bueno|solamente|nom[aá]s|solo|uh|um|oh|ah)\s*[,.\s]*)*(?:(?:can|could|may)\s+(?:i|we)\s+(?:do|get|have)?|let\s+me(?:\s+(?:get|have|do))?|i(?:'ll|'d)?\s+(?:want|have|get|like|do)?|quiero|quisiera|me\s+(?:da|das|puede\s+dar|puedes\s+dar))?(?:\s+(?:este|solamente|nom[aá]s|solo|uh|um|a|an|un|una|the|el|la))*\s*$/i

const CARRIER_ORDER_VERB_PREFIX_RE =
  /^((?:[¿¡\s]*(?:(?:yes|yeah|s[ií]|si|no|oh|ah|ok|okay|buenas\s+\w+|buenos\s+d[ií]as|perdone|disculpe|perd[oó]n)[,.\s]+)*)(?:(?:can|could|may)\s+(?:i|we)\s+(?:please\s+)?(?:have|get|do|take)|let\s+me\s+(?:have|get|do)|i(?:'ll|'d|\s+will)?\s+(?:have|like|take|want|get|need)|i\s+have|give\s+me|quiero|quisiera|me\s+(?:da|das|puede\s+dar|puedes\s+dar|regala|regalas)|dame|deme|ponme|trae(?:\s+el(?:\s+el)?)?)\s+)(.+)$/i

const STARTS_WITH_CARRIER_ORDER_VERB_RE =
  /^(?:(?:can|could|may)\s+(?:i|we)\b|let\s+me\b|i(?:'ll|'d|\s+will|\s+have|\s+want|\s+need)\b|give\s+me\b|quiero\b|quisiera\b|me\s+(?:da|das|puede|puedes)\b|dame\b|deme\b|ponme\b)/i

function applySingleIntraUtteranceRepair(leftRaw: string, rightRaw: string): string | null {
  const left = leftRaw.trim()
  const right = rightRaw.trim()
  if (!left || !right) return null
  // Preservar reparaciones inter-turno iniciales ("No, perdón, de lengua.", "Oh, no, perdón, es una jamaica...")
  if (LEADING_BARE_INTER_TURN_CUE_RE.test(left)) return null

  // 1) Abandono completo de arranque abierto ("Can I do Actually, no, that'll be it.", "Este solamente Oh, perdón, una torta")
  if (ABANDONED_OPEN_STARTER_RE.test(left)) {
    return right
  }

  // 2) Reparación con conjunción repetida ("...un burrito de asada y dos burritos, digo, y dos tacos de asada...")
  if (/^(?:y|and)\s+/i.test(right)) {
    const conjIdx = left.search(/\s+\b(?:y|and)\s+[^,;]+$/i)
    if (conjIdx > 0) {
      return `${left.slice(0, conjIdx).trimEnd()} ${right}`
    }
  }

  // 3) Reparación de cola preposicional de proteína/sabor ("tacos de pollo, digo, de asada")
  if (
    /^(?:de|al|with|of)\s+(?:carne\s+asada|asada|pastor|pollo|chicken|steak|beef|carnitas|cabeza|lengua|buche|chorizo|milanesa|horchata|jamaica|pi[ñn]a|tamarindo)\b/i.test(
      right
    )
  ) {
    const prepTailRe = /\b(?:de|al|with|of)\s+(?:carne\s+asada|al\s+pastor|[a-záéíóúñ]+)$/i
    if (prepTailRe.test(left)) {
      return left.replace(prepTailRe, right)
    }
  }

  // 4) Reparación de modificador tras coma ("no tomatoes, easy lettuce, I mean, easy avocado on the torta.")
  if (/^(?:easy|light|extra|no|without|with|poco|poca|sin|con|solo)\s+/i.test(right)) {
    const modCommaMatch = /^(.*[,;]\s*)((?:easy|light|extra|no|without|with|poco|poca|sin|con|solo)\s+[^,;]+)$/i.exec(left)
    if (modCommaMatch) {
      return `${modCommaMatch[1]}${right}`
    }
  }

  // 5) Separar ítems previos intactos antes de la última cláusula/conjunción ("...un taco y dos burritos, digo, dos tacos")
  let preservedPrefix = ''
  let targetSegment = left
  const listSplitMatch = /^(.*?(?:[,;]\s*|\s+\b(?:y|and)\s+))([^,;]+)$/i.exec(left)
  if (listSplitMatch && !LEADING_BARE_INTER_TURN_CUE_RE.test(listSplitMatch[1])) {
    preservedPrefix = listSplitMatch[1]
    targetSegment = listSplitMatch[2].trim()
  }

  // Preservar verbo portador ("Can I get [two -> a medium jamaica]", "I have [a burrito de pastor -> a burrito de asada]")
  const carrierMatch = CARRIER_ORDER_VERB_PREFIX_RE.exec(targetSegment)
  if (carrierMatch && !STARTS_WITH_CARRIER_ORDER_VERB_RE.test(right)) {
    const cleanCarrier = carrierMatch[1].replace(/\b(el)\s+\1\b/gi, '$1')
    return `${preservedPrefix}${cleanCarrier}${right}`
  }

  return `${preservedPrefix}${right}`
}

/** Levelt (1983) intra-utterance self-repair resolver ("tres— no, cuatro" -> "cuatro", "pastor, I mean asada" -> "asada"). */
export function resolveIntraUtteranceSelfRepairs(raw: string): string {
  const input = String(raw || '')
  if (!input || !FAST_SELF_REPAIR_GATE_RE.test(input)) return input

  // Reparación de conteo con disculpa final sobre el mismo sustantivo desnudo ("una mulita y dos tacos y tres tacos, perdón")
  let out = input.replace(
    /\b(?:un[ao]?|dos|tres|cuatro|cinco|seis|one|two|three|four|five|six|\d+)\s+(tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|champurrados?|horchatas?|jamaicas?)\s+(?:y|and)\s+((?:un[ao]?|dos|tres|cuatro|cinco|seis|one|two|three|four|five|six|\d+)\s+\1)\s*,\s*(?:perd[oó]n|disculp[ae]|sorry)\b/gi,
    '$2'
  )

  for (let pass = 0; pass < 3; pass++) {
    const m = INTRA_UTTERANCE_EDIT_MARKER_RE.exec(out)
    if (!m || m.index <= 0) break
    const left = out.slice(0, m.index)
    const right = out.slice(m.index + m[0].length)
    const merged = applySingleIntraUtteranceRepair(left, right)
    if (!merged || merged === out) break
    out = merged
  }

  return out.replace(/\s{2,}/g, ' ').trim()
}

/**
 * Corrige homófonos clásicos de ASR en español/inglés/Spanglish sobre bocina exterior HME (Órdenes #699, #719, #764, v1.4.1, v1.7.0):
 * - Step 0: `resolveIntraUtteranceSelfRepairs` (autorreparaciones intra-frase de Levelt sin colapsar listas aditivas)
 * - `"for carne asada tacos"` -> `"four carne asada tacos"` (solo delante de platillos plurales)
 * - `"to chicken tacos"` -> `"two chicken tacos"`
 * - `"onions and sriracha"` -> `"onions and cilantro"` (Tacos Gavilan no maneja sriracha)
 * - `"carnitasada"` -> `"carne asada"`
 * - `"tubito/turito/purito/borrito/burito/churrito de ..."` -> `"burrito de ..."`
 * - `"bolita(s)"` en contexto de orden -> `"mulita(s)"`
 * - 17 variantes de `"champurrado"`, `"those <ES>" -> "dos"`, `"martes" -> "aparte"`, `"sope burrito" -> "super burrito"`,
 *   `"<qty> sobres de <carne>" -> "<qty> sopes de <carne>"`, `"otro <plural>" -> "cuatro <plural>"`, `"About all of it" -> "a bottle of water"`.
 */
export function normalizeAsrOrderPhrases(raw: string): string {
  const repairedRaw = resolveIntraUtteranceSelfRepairs(String(raw || ''))
  const hasHotChampurradoContext =
    /\b(?:caliente|calientito|hot|warm|ollas?|cajas?|box(?:es)?|gal[oó]n(?:es)?|gallons?|atole|tazas?|chocolate)\b/i.test(
      repairedRaw
    )
  return repairedRaw
    .replace(/^[¿¡.,!?;:…\-—~*\s]+/, '')
    // v1.6.26 (#060b3d5f, #05286c8b): colapsar tartamudeos ("dos órdenes de dos órdenes de dos platos", "Can I Can I", "otro otro")
    .replace(
      /\b((?:un[ao]?|dos|tres|cuatro|cinco|\d+)\s+[oó]rdenes\s+de)(?:\s+\1)+\b/gi,
      '$1'
    )
    .replace(
      /\b(un[ao]?|dos|tres|cuatro|cinco|\d+)\s+[oó]rdenes\s+de\s+\1\s+(platos?|burritos?|tacos?|tortas?|quesadillas?|mulitas?|sopes?|tamales?|plates?|orders?)\b/gi,
      '$1 $2'
    )
    .replace(/\b(can\s+i|could\s+i|i\s+want|me\s+da|quiero|otro|otra)(?:\s+\1)+\b/gi, '$1')
    // v1.6.32 (#994): colapsar repetición "<platillo> de <carne> <qty> <platillo> de <carne>" ("tacos de pollo cuatro tacos de pollo" -> "cuatro tacos de pollo")
    .replace(
      /\b((?:tacos?|burritos?|tortas?|quesadillas?|mulitas?|sopes?|platos?)\s+de\s+(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas|milanesa))\s+(un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|\d+)\s+\1\b/gi,
      '$2 $1'
    )
    .replace(
      /\b(un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|quince|veinte|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty)(?:\s+\1)+\b/gi,
      '$1'
    )
    .replace(/\b(de\s+(?:carne\s+)?)asado\b/gi, '$1asada')
    .replace(/\bcarnitasada\b/gi, 'carne asada')
    .replace(/\bcarnitas\s+(?:a\s+la|ala|in\s+the)\b/gi, 'carne asada')
    .replace(/\bcarnitas\s+(?:on\s+the|de\s+la)\b(?!\s+(?:side|olla)\b)/gi, 'carne asada')
    .replace(/\bcarne\s+(?:a\s+la|on\s+the)\s+(plates?|platos?|tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?)\b/gi, 'carne asada $1')
    .replace(/\b(onions?\s*(?:,|and|&)?\s*)sriracha\b/gi, '$1cilantro')
    .replace(FOR_FOUR_HOMOPHONE_RE, 'four ')
    .replace(TO_TWO_HOMOPHONE_RE, 'two ')
    .replace(BURRITO_MISHEAR_WITH_FILLING_RE, (_m, plural) => (plural ? 'burritos' : 'burrito'))
    .replace(BURRITO_MISHEAR_WITH_QTY_RE, (_m, qty, plural) => `${qty} ${plural ? 'burritos' : 'burrito'}`)
    .replace(MULITA_MISHEAR_WITH_QTY_RE, (_m, qty, plural) => `${qty} ${plural ? 'mulitas' : 'mulita'}`)
    .replace(MULITA_MISHEAR_WITH_FILLING_RE, (_m, plural) => (plural ? 'mulitas' : 'mulita'))
    .replace(/\bmolitas\b/gi, 'mulitas')
    .replace(/\bmolita\b/gi, 'mulita')
    .replace(/\btaquitos\b/gi, 'tacos')
    .replace(/\btaquito\b/gi, 'taco')
    .replace(/\b(?:planes|plants)\s+(?:planes|plants)\b/gi, 'flanes')
    .replace(
      /\b(?:in|n)\s+(a|an|one|1|two|2|three|3|four|4|five|5)\s+(?=(?:flans?|flanes?|planes|plants|plans|tacos?|burritos?|sopes?|mulitas?|tortas?|quesadillas?|cheesecakes?|champurrados?|horchatas?|jamaicas?)\b)/gi,
      'and $1 '
    )
    .replace(/\b((?:un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|\d+)\s+)(?:planes|plants|plans)\b/gi, '$1flanes')
    .replace(/\b((?:a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+)(?:planes|plants|plans)\b/gi, '$1flans')
    .replace(/\bplanes\b(?=\s+(?:por\s+favor|please)\b|\s*[.,!?]*$)/gi, 'flanes')
    .replace(
      /\bmedia\s+(?=(?:horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|cokes?|cocas?|sprites?|fantas?|lemonades?|iced\s*teas?|sodas?)\b)/gi,
      'mediana '
    )
    .replace(/\b(?:chapuz[oó]nes|chocolatados|champi[ñn]ones|achurados|enchurados|chapurados|chapparados|chaporrados|churrascos|chalupas|chamorros)\b/gi, 'champurrados')
    .replace(/\b(?:chapuz[oó]n|chocolatado|champi[ñn][oó]n|achurado|enchurado|chapurado|chapparado|chaporrado|churrasco|chalupa|chamorro)\b/gi, 'champurrado')
    // v1.6.20 + v1.7.0 (#168 ear-verified #51fa9f9b "Four champurrados" -> "ocho porados", #a50e3a4d "with LIGHT cheese" -> "with like cheese", #2a9de143 "big bag of champurrado"):
    .replace(/\bocho\s+porados?\b/gi, 'cuatro champurrados')
    .replace(/\b((?:un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|\d+)\s+)(?:chuflados?|puldados?|porados?|churflados?)\b/gi, '$1champurrados')
    .replace(/\b(?:big\s+|large\s+)?bags?\s+of\s+champurrados?\b/gi, 'box of champurrado')
    // v1.7.0 (§C.2): 17 variantes de champurrado probadas en corpus con preservación estricta de cantidad y guardas semánticas
    .replace(/\bno\s+se\s+han\s+borrados?\b/gi, 'dos champurrados')
    .replace(
      /\b((?:un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|\d+)\s+)(?:se\s+ha[n]?\s+|ya\s+|muy\s+)?(?:borrados?|forrados?)\b/gi,
      (_m, qty: string) =>
        `${qty}${/^(?:un[ao]?|1)\s*$/i.test(qty) ? 'champurrado' : 'champurrados'}`
    )
    .replace(/\b(?:muy|ya|se\s+ha[n]?)\s+(?:forrados?|borrados?)\b/gi, 'un champurrado')
    .replace(/\bdados\s+chorreados?\b/gi, 'dos champurrados')
    .replace(/\bojos\s+apurados?\b/gi, 'ocho champurrados')
    .replace(/\bderecho\s+apurados?\b/gi, 'un champurrado')
    .replace(
      /(?<!\b(?:frijol(?:es)?|quesos?|salsas?|todo|bien)\s+)\b((?:un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|\d+)\s+)?(chorreados?)\b/gi,
      (_m, qty: string | undefined, word: string) => {
        const plural = qty ? !/^(?:un[ao]?|1)\s*$/i.test(qty) : /s$/i.test(word)
        return `${qty || ''}${plural ? 'champurrados' : 'champurrado'}`
      }
    )
    .replace(
      /(?<!\b(?:estoy|estamos|ando|andamos|voy|vamos|viene|vengo|venimos|bien|tan|muy|poco|medio)\s+)\b((?:un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|\d+)\s+)?(apurados?)\b/gi,
      (_m, qty: string | undefined, word: string) => {
        if (qty && /^un\s*$/i.test(qty) && /s$/i.test(word)) return _m
        const plural = qty ? !/^(?:un[ao]?|1)\s*$/i.test(qty) : /s$/i.test(word)
        return `${qty || ''}${plural ? 'champurrados' : 'champurrado'}`
      }
    )
    .replace(
      /(?<!\b(?:hab[ií]a[sn]?|he|has|hemos|han|fue|fueron|est[aá][n]?|estaba[n]?|qued[oó]|lo\s+he|orden|todo|todos|nada|algo|ya)\s+)\b(borrados?)\b(?!\s+(?:la|el|mi|los|las)\b)/gi,
      (_m, word: string) => (/s$/i.test(word) ? 'champurrados' : 'champurrado')
    )
    .replace(/\btampicos?\b/gi, (m) => (hasHotChampurradoContext ? (/s$/i.test(m) ? 'champurrados' : 'champurrado') : m))
    .replace(/\b(large|medium|med|mediana|grande|agua\s+de)\s+peanuts?\b/gi, '$1 piña')
    .replace(/\bwith\s+like\s+cheese\b/gi, 'with light jack cheese')
    // v1.6.36 (#1142, #1157, #1161, #1166): rescates fonéticos de producción en #6 LA Central
    // #1142: beep HME + "una horchata grande" transcrito como "solo 8 te grande" / "ocho te grande"
    .replace(
      /\b(?:(?:solo|un|una)\s+)?(?:8|ocho)\s+t[eé]\s+(grande|median[ao]|medium|large)\b/gi,
      (_m, sz: string) => `una horchata ${/med/i.test(sz) ? 'mediana' : 'grande'}`
    )
    // #1142: autocorrección inmediata de carne en la misma frase ("de asada, oh de pastor" -> "de pastor")
    .replace(
      /\b((?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?)\s+de\s+)(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas)\s*[,.;]*\s+\b(?:oh|no\s*,|perd[oó]n|digo|mejor)\s+(?:de\s+)?(carne\s+asada|asada|al\s+pastor|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas)\b/gi,
      '$1$2'
    )
    .replace(
      /^(?:de\s+)?(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo)\s*[,.;]*\s+\b(?:oh|ah|no\s*,|digo|perd[oó]n|mejor|sorry|i\s+mean|actually)\b[\s,]+(?:no\s*,\s*)?(?:mejor\s+)?(de\s+)?(carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo)\b/i,
      '$1$2'
    )
    // #1157: "una burrita" (femenino) -> "una mulita"; "un burrita" (masculino) -> "un burrito"
    .replace(
      /\b(una|unas|la|las|otra|otras)\s+((?:super|regular|normal|sencilla)\s+)?burrit(as?)\b/gi,
      (_m, art: string, tier: string | undefined, suf: string) => `${art} ${tier || ''}mulit${suf.toLowerCase()}`
    )
    .replace(
      /\b(un|unos|el|los|otro|otros)\s+((?:super|regular|normal|sencillo)\s+)?burrit(as?)\b/gi,
      (_m, art: string, tier: string | undefined, suf: string) =>
        `${art} ${tier || ''}burrit${suf.length > 1 ? 'os' : 'o'}`
    )
    .replace(/\bburritas\b/gi, 'mulitas')
    .replace(/\bburrita\b/gi, 'mulita')
    // #1161: "too with cheese" / "to with cheese" -> "two with cheese" (no tocar "add bacon to the cheese")
    .replace(/\b(?:to|too)\s+with\s+(jack\s+)?cheese\b/gi, (_m, jk: string | undefined) => `two with ${jk || ''}cheese`)
    .replace(/(?<!\b(?:add|put|on|next|close|give)\s+(?:\w+\s+){0,2})\b(?:to|too)\s+the\s+(jack\s+)?cheese\b/gi, (_m, jk: string | undefined) => `two with ${jk || ''}cheese`)
    // #1166: "otra quesadilla no más (de asada)" -> "otra quesadilla normal (de asada)"
    .replace(
      /\b(otra|otro|una|un|dos|tres)\s+(quesadillas?|burritos?|mulitas?)\s+no\s+m[aá]s(?=\s+de\s+|\s*[.,!?]*$)/gi,
      '$1 $2 normal'
    )
    // v1.6.38 (P1-4 #21): truncamiento ASR "supre" -> "supreme", y "burrito supreme" -> "super burrito" sin romper otros SKUs
    .replace(/\bsupre\b/gi, 'supreme')
    .replace(/\b(burritos?)\s+(?:supreme|suprem[oa]s?)\b/gi, 'super $1')
    .replace(/\b(?:supreme|suprem[oa]s?)\s+(burritos?)\b/gi, 'super $1')
    // v1.6.38 (P1-5 #122): colapsar autocorrección "un agua, una horchata" / "un agua— una horchata" / "una agua una horchata" -> "una horchata" (cero Bottled Water extra)
    .replace(
      /\bun[ao]?\s+agua(?:\s+fresca)?(?:\s*[,—–\-.;…]+\s*|\s+)(?:(?:no|digo|perd[oó]n|eh|uh|este)\s*,?\s*)?(un[ao]?)\s+(agua\s+(?:fresca\s+)?de\s+)?(horchatas?|jamaicas?|pi[ñn]as?|pinas?|tamarindos?)\b/gi,
      (_m, art2: string, aguaDe: string | undefined, flavor: string) => `${art2} ${aguaDe || ''}${flavor}`
    )
    // v1.6.38 (P1-5 #1494): rescatar "an huarache" / "get a huarache" -> "horchata" (Tacos Gavilan NO vende huaraches)
    .replace(
      /(?<!\b(?:do|does|did|don'?t)\s+you\s+)\b(get|have|want|like|do|take|need|and|give\s+me|dame|deme|quiero|quisiera|me\s+das?|me\s+da|me\s+puede\s+dar)\s+(an?|una|un)\s+huarache(s)?\b(?!\s+(?:de|with|con)\s+(?:carne\s+asada|asada|pastor|al\s+pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas))/gi,
      (_m, verb: string, art: string, pl: string | undefined) => `${verb} ${art} horchata${pl ? 's' : ''}`
    )
    .replace(
      /\b(an|una|medium|large|med|lg|mediana?s?|medianos?|grandes?|agua\s+(?:fresca\s+)?de)\s+huarache(s)?\b(?!\s+(?:de|with|con)\s+(?:carne\s+asada|asada|pastor|al\s+pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas))/gi,
      (_m, lead: string, pl: string | undefined) => `${lead} horchata${pl ? 's' : ''}`
    )
    .replace(
      /^((?:(?:y|and|also|plus|s[ií]|si|yes|yeah|ok|okay)\s*[,!?.]*\s*)?(?:(?:a|an|un|una|one|two|dos|tres|three)\s+)?)huarache(s)?((?:\s+(?:mediana?s?|medianos?|medium|med|grandes?|large|lg|regular|normal|por\s+favor|please|gracias|thanks))*[.!?]*)$/i,
      (_m, lead: string, pl: string | undefined, tail: string) => `${lead}horchata${pl ? 's' : ''}${tail}`
    )
    // v1.6.38 (P1-5 #236): rescatar jamaica con acento en inglés ("har-my-ka" / "ha-my-ka" / "ja-my-ka") -> "jamaica"
    .replace(
      /\b(?:har[-\s]?my[-\s]?ka|ha[-\s]?my[-\s]?ka|ja[-\s]?my[-\s]?ka|huh[-\s]?my[-\s]?ka|her[-\s]?my[-\s]?ka|har[-\s]?mai[-\s]?ka|ha[-\s]?mai[-\s]?ka|ja[-\s]?mai[-\s]?ka)(s)?\b/gi,
      (_m, pl: string | undefined) => (pl ? 'jamaicas' : 'jamaica')
    )
    // v1.6.38 (P1-5 #1551) + v1.7.0 (§C.2): rescatar "those are chatas" y "those <platillo/carne/bebida ES>" -> "dos <...>"
    // protegiendo anáforas/preposiciones en inglés ("For those sopes, what comes on the sopes?", "on those tacos", "make those super").
    .replace(/\bthose\s+(?:are|or|our)\s+chatas?\b/gi, 'dos horchatas')
    .replace(
      /(?<!\b(?:for|on|in|into|with|without|of|about|from|to|at|like|off|change|cancel|remove|delete|skip|void|make|keep|leave|put|do|does|did|are|were|all)\s+)\bthose\s+((?:(?:super|regular|large|medium|med|grandes?|median[ao]s?)\s+)?(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|champurrados?|flanes?|de\s+(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|cabeza|lengua|buche|carnitas|chorizo|milanesa)|al\s+pastor))\b(?!\s+(?:look|are|were|come|have|with\s+no\b|without\b|plain\b|on\s+a\b|on\s+the\b|separate\b))/gi,
      'dos $1'
    )
    // v1.7.0 (§C.2): ubicación "<condimento> en/el martes" -> "<condimento> aparte"; "todo el martes" / "en martes" -> "todo aparte" (protegiendo preguntas de horario/Martes)
    .replace(
      /\b(salsas?|crema|guacamole|queso|cebollas?|cilantro|chiles?|jalape[ñn]os?|condimentos?)\s+(?:el\s+|en\s+|al\s+)?martes\b/gi,
      (m, cond: string) =>
        /\b(?:abren|cierran|horario|hora|hacen|tienen|especial(?:es)?|promo|taco\s+tuesday|d[ií]a)\b/i.test(repairedRaw)
          ? m
          : `${cond} aparte`
    )
    .replace(/\b(?:todo\s+(?:el\s+|en\s+)?martes|en\s+martes)\b/gi, (m) =>
      /\b(?:abren|cierran|horario|hora|hacen|tienen|especial(?:es)?|promo|taco\s+tuesday|d[ií]a)\b/i.test(repairedRaw)
        ? m
        : 'todo aparte'
    )
    // v1.7.0 (§C.2 + #168): "sope(s) burrito/quesadilla/mulita" -> "super ...", "<qty> sobres de <carne>" -> "<qty> sopes de <carne>", "sopa al pastor" -> "sope al pastor"
    .replace(
      /\b(?:(un|una|uno|dos|tres|cuatro|cinco|seis|\d+|a|an|one|two|three|four)\s+)?sopes?\s+(burritos?|quesadillas?|mulitas?)\b/gi,
      (_m, qty: string | undefined, dish: string) => `${qty ? `${qty} ` : ''}super ${dish}`
    )
    .replace(/\b(burritos?|quesadillas?|mulitas?)\s+sopes?\b(?!\s+(?:tortas?|tacos?)\b)/gi, 'super $1')
    .replace(
      /\b(un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|\d+)\s+sobres?\s+de\s+(carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa)\b/gi,
      (_m, qty: string, meat: string) => `${qty} ${/^(?:un|una|uno|1)$/i.test(qty) ? 'sope' : 'sopes'} de ${meat}`
    )
    .replace(
      /\b(?:una\s+miga\s+de\s+)?(sopas?)\s+(al\s+pastor)\b/gi,
      (_m, s: string, meat: string) => `${/s$/i.test(s) ? 'sopes' : 'sope'} ${meat}`
    )
    // v1.7.0 (§C.2): singular agramatical recortado por VOX en inicio de frase "otro <platillo plural ES>" -> "cuatro <platillo plural>" (preservando mitad de frase "y otro burritos")
    .replace(
      /^(\s*(?:(?:hola|buenas(?:\s+\w+)?|este|uh|um|me\s+das?|me\s+da|dame|deme|quiero|ponme)\s*[,.\s]+)*)otro\s+(tacos|burritos|quesadillas|mulitas|sopes|tortas|champurrados|horchatas|jamaicas|tamarindos|platos|flanes)\b/i,
      '$1cuatro $2'
    )
    // v1.7.0 (§C.2 + #163): "About all of it" -> "a bottle of water" (protegiendo "That's about all of it"); "inside the frijoles" -> "un side de frijoles"
    .replace(/(?<!\b(?:that'?s|it'?s|is|was|just|cancel|forget|never\s*mind)\s+)\babout\s+all\s+of\s+(?:it|water)\b/gi, 'a bottle of water')
    .replace(/\binside\s+the\s+(frijol(?:es|itos)?|arroz)\b/gi, 'un side de $1')
    // v1.6.39 (P1-1 #575): rescatar "free <platillo>" -> "three <platillo>" bajo triple-beep HME de Carril 2
    // SOLO en arranques explícitos de orden (preserva intactas preguntas "Do you have free tacos?" / "Are tacos free?" y cortesías "free side beans").
    .replace(
      /(?<!\b(?:do|don'?t|did|didn'?t|if|whether|why)\s+)\b((?:(?:yes|yeah|yep|hi|hello|please)[,.\s]+)?(?:let\s+me\s+(?:have|get)|can\s+(?:i|we)\s+(?:have|get)|could\s+(?:i|we)\s+(?:have|get)|may\s+(?:i|we)\s+(?:have|get)|i(?:'ll|\s+will)?\s+(?:have|take|get)|i\s+want|give\s+me|we\s+have|we(?:'ll|\s+will)?\s+(?:have|take|get)))\s+free\s+((?:(?:super|regular|carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|steak|beef|cabeza|lengua|buche|chorizo|carnitas)\s+)?(?:tacos?|burritos?|mulitas?|quesadillas?|tortas?|sopes?|plates?|platos?))\b/gi,
      '$1 three $2'
    )
    // v1.6.50 (#826): rescatar "code zero" -> "Coke Zero", protegiendo códigos de pickup/order/error/zip.
    .replace(
      /(?<!\b(?:order|orden|pickup|pick\s+up|confirmation|confirmaci[oó]n|delivery|doordash|door\s*dash|uber|eats|grubhub|hub|pin|access|zip|promo|coupon|error|status|area|pass|security|verify|verification|c[oó]digo)\s+)\bcode\s+zero\b(?!\s+(?:\d{2,}|[a-z0-9]*[a-z]\d[a-z0-9]*|[a-z0-9]*\d[a-z][a-z0-9]*)\b)(?!\s+\d\s*(?:$|[.,!?]|\d\b))(?!\s+(?:zero|one|two|three|four|five|six|seven|eight|nine|cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)\s+(?:zero|one|two|three|four|five|six|seven|eight|nine|cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|\d|[a-z])\b)/gi,
      'Coke Zero'
    )
    // v1.7.5 (145245 & 141602): rescatar homófono ASR inglés de "and salsa verde" -> "and also very (good)" / repetición aislada "It's also very good. It's also very good." y diminutivo "cafecito(s)" -> "café(s)"
    .replace(/\bcafecito(s)?\b/gi, 'café$1')
    .replace(/\b(?:and|with)\s+(?:it'?s\s+)?also\s+very(?:\s+good)?\b/gi, 'and salsa verde')
    .replace(
      /^(?:it'?s\s+)?also\s+very\s+good(?:\s*[.,!?]+\s*(?:it'?s\s+)?also\s+very\s+good)+[.!?,\s]*$/i,
      'and salsa verde'
    )
    // v1.7.6 (63fc0c53 11:47 AM): "(Me da) un champurrado" fusionado por ASR como "mucho / mucha / muchas champurrado(s)" -> "un champurrado"
    .replace(/(?<!\bno\s+)\b(?:much[oa]s?)\s+champurrados?\b/gi, 'un champurrado')
    // v1.7.6 (aaafcc70 11:21 AM): autocorrección intra-frase de cantidad antes de platillo/bebida ("¿Me da dos un burrito?" -> "¿Me da un burrito?", "two, one regular burrito" -> "one regular burrito")
    // preservando "orden uno, dos tacos" y repeticiones idénticas ("cuatro, cuatro tacos" #1049).
    .replace(
      /(?<!\b(?:orden|order|combo|n[uú]mero|number|num|lane|carril|ventana|window|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\s+)\b(un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})(?:\s*[,;…—–-]+\s*|\s+)(?:(?:no|digo|perd[oó]n|mejor|eh|uh|um|i\s+mean|sorry|actually)\s*[,;…]*\s*)?(un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})(\s+(?:(?:super|regular(?:es)?|normal(?:es)?|medium|large|mediana?s?|grandes?)\s+){0,2}(?:tacos?|taquitos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|champurrados?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|cocas?|cokes?|sprites?|fantas?|aguas?|caf[eé]s?|coffees?|flan(?:es)?|cheesecakes?))\b/gi,
      (full, q1: string, q2: string, dishTail: string) => {
        const toNum = (tok: string): number => {
          const low = tok.toLowerCase()
          const map: Record<string, number> = {
            a: 1, an: 1, un: 1, una: 1, uno: 1, one: 1,
            dos: 2, two: 2, tres: 3, three: 3, cuatro: 4, four: 4,
            cinco: 5, five: 5, seis: 6, six: 6, siete: 7, seven: 7,
            ocho: 8, eight: 8, nueve: 9, nine: 9, diez: 10, ten: 10,
          }
          return map[low] ?? Number.parseInt(low, 10)
        }
        const n1 = toNum(q1)
        const n2 = toNum(q2)
        if (!Number.isFinite(n1) || !Number.isFinite(n2) || n1 === n2) return full
        return `${q2}${dishTail}`
      }
    )
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/**
 * Respuestas instantáneas (`0 ms`, `< 95` chars, inmunes al filtro anti-ruido) para el Top 15 de productos
 * que piden clientes reales en #6 LA Central (4,387 audios HME) y Tacos Gavilan NO maneja, ofreciendo nuestra alternativa real.
 */
export function matchUnavailableNonMenuFast(
  customerText: string,
  lang: KoreLang,
  menuItems?: ReadonlyArray<{ name: string }>,
  opts?: { hasSaladDishInCart?: boolean }
): string | null {
  const norm = normalizeKoreText(customerText)
  if (!norm) return null
  const isEn = lang === 'en'
  const menuHas = (re: RegExp): boolean =>
    Boolean(menuItems && menuItems.length > 0 && menuItems.some((it) => re.test(normalizeKoreText(it.name))))
  const hasRealCoreMenuWord =
    /\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|vampiros?|nachos?|platos?|champurrados?|horchatas?|jamaicas?|tamarindos?|pinas?|cokes?|cocas?|sprites?|fantas?|lemonades?|limonadas?|iced\s*teas?|coffees?|caf[eé]s?|waters?|aguas?|flans?|cheesecakes?)\b/i.test(
      norm
    )

  // 1) "sopa (de) <carne>" / "sopa al pastor" -> confirmar sope
  const sopaMeat = /\bsopas?\s+(?:de\s+)?(asada|carne\s+asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/i.exec(norm)
  if (sopaMeat && !menuHas(/\bsopas?\b/i)) {
    const m = sopaMeat[1]
    const esMeat = /^al\s+pastor$/i.test(m) ? 'al pastor' : `de ${m}`
    return isEn
      ? `Sorry, we don't carry soup — did you mean a ${m.replace(/^al\s+/i, '')} sope?`
      : `Disculpe, no manejamos sopa — ¿se refiere a un sope ${esMeat}?`
  }

  // 2) "asada fries" / "papas fritas" / "french fries" -> ofrecer Super Nachos
  if (/\b(?:asada\s+fries|carne\s+asada\s+fries|papas\s+fritas|french\s+fries|orden\s+de\s+papas)\b/i.test(norm) && !menuHas(/\b(?:fries|papas\s+fritas)\b/i)) {
    return isEn
      ? "Sorry, we don't carry fries, but we have Super Nachos with carne asada. Would you like those?"
      : 'Disculpe, no manejamos papas fritas, pero tenemos Super Nachos de asada. ¿Le gustaría unos?'
  }

  // 3) "california burrito"
  if (/\bcalifornia\s+burritos?\b/i.test(norm) && !menuHas(/\bcalifornia\s+burritos?\b/i)) {
    return isEn
      ? "Sorry, we don't have California burritos, but we have Regular or Super burritos. Would you like one?"
      : 'Disculpe, no manejamos California burrito, pero tenemos burritos Regular o Super. ¿Le gustaría uno?'
  }

  // 3b) "café descafeinado" / "decaf coffee" (antes de hasRealCoreMenuWord porque suele incluir la palabra "café"/"coffee")
  if (
    /\b(?:descafeinad[oa]s?|decaf(?:feinated)?)\b/i.test(norm) &&
    !menuHas(/\b(?:descafeinad|decaf)\b/i) &&
    !/\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|vampiros?|nachos?|platos?|plates?)\b/i.test(norm)
  ) {
    return isEn
      ? "Sorry, we don't carry decaf coffee, but we have Regular Coffee, Café de Olla, and Champurrado. Would you like one?"
      : 'Disculpe, no manejamos café descafeinado, pero tenemos Café Regular, Café de Olla y Champurrado. ¿Le gustaría alguno?'
  }

  if (hasRealCoreMenuWord) return null

  // 4) "elote(s)" (09:32 AM: puede ser elote literal o mishear de "el plato")
  if (/\belotes?\b/i.test(norm) && !menuHas(/\belotes?\b/i)) {
    return isEn
      ? "Sorry, we don't carry elote — or did you mean a plato? We have tacos, burritos, and plates."
      : 'Disculpe, no manejamos elote — ¿o se refería a un plato? Tenemos tacos, burritos y platos.'
  }

  // 5) "atole" -> ofrecer Champurrado
  if (/\batoles?\b/i.test(norm) && !menuHas(/\batoles?\b/i)) {
    return isEn
      ? "Sorry, we don't carry atole, but we have hot Champurrado. Would you like one?"
      : 'Disculpe, no manejamos atole, pero tenemos Champurrado bien calientito. ¿Le gustaría uno?'
  }

  // 6) Sodas que no manejamos (Pepsi, Dr Pepper, Mountain Dew, Root Beer, 7Up)
  const sodaHit = /\b(pepsi|dr\.?\s*pepper|doctor\s+pepper|mountain\s+dew|mtn\s+dew|root\s+beer|mr\.?\s*pibb|7\s*up)\b/i.exec(norm)
  if (sodaHit) {
    const sodaNorm = normalizeKoreText(sodaHit[1]).replace(/\s+/g, '\\s+')
    if (!menuHas(new RegExp(`\\b${sodaNorm}\\b`, 'i'))) {
      const label = sodaHit[1].replace(/\s+/g, ' ').replace(/^./, (c) => c.toUpperCase())
      return isEn
        ? `Sorry, we don't carry ${label}. We have Coke, Diet Coke, Coke Zero, Sprite, Fanta, Lemonade, and Aguas Frescas.`
        : `Disculpe, no manejamos ${label}. Tenemos Coca-Cola, Diet Coke, Coke Zero, Sprite, Fanta, Limonada y Aguas Frescas.`
    }
  }

  // 7) Tés saborizados (Raspberry Tea, Fuze Tea, Sweet Tea, Peach Tea)
  if (/\b(?:raspberry\s+(?:iced\s+)?tea|fuze\s+tea|sweet\s+tea|peach\s+tea|green\s+tea)\b/i.test(norm) && !menuHas(/\b(?:raspberry|fuze|sweet|peach|green)\s+(?:iced\s+)?tea\b/i)) {
    return isEn
      ? 'Sorry, just regular Iced Tea. Would you like one?'
      : 'Solo tenemos Iced Tea regular. ¿Le gustaría uno?'
  }

  // 8) Antojitos/platillos/bebidas que no vendemos (Tamales, Churros, Menudo, Pozole, Gorditas, Ensaladas, Decaf, Cerveza)
  // Fix v1.5.7 (20:56 PT): "Sin ensalada" / "No salad" es exclusión de guarnición en un Plato, JAMÁS platillo no disponible!
  // Fix v1.6.37 (SH-9): si la tienda da de alta el SKU en Toast POS (ej. Churros, Tamales), NO bloquearlo jamás.
  const miscHit = /\b(tamales?|churros?|menudo|pozole|gorditas?|ensaladas?|salads?|descafeinado|decaf|cervezas?|beers?|arroz\s+con\s+leche)\b/i.exec(
    norm
  )
  // v1.6.56 (#794): "En vez de la ensalada, ¿le puede echar extra frijol?" / "sin ensalada" / "ensalada aparte" / con Plato/Torta en carrito
  // se refiere a la guarnición lateral del Plato (internamente "papelito", NUNCA decir "papelito" al cliente), JAMÁS a una ensalada de menú!
  const isSideSaladModification =
    /^(?:ensaladas?|salads?)$/i.test(miscHit ? miscHit[1] : '') &&
    (Boolean(opts?.hasSaladDishInCart) ||
      /\b(?:sin|no|without|menos|hold|remove|quit\w*|en\s+vez\s+de|en\s+lugar\s+de|instead\s+of|swap|replace|cambi\w*|extra|mas|more|poc[ao]|light|easy|aparte|on\s+(?:the\s+)?side|side\s+of|plato|plate|torta|huevo|breakfast)\b/i.test(
        norm
      ))
  if (miscHit && !isSideSaladModification) {
    const label = miscHit[1].toLowerCase()
    const stem = normalizeKoreText(label).replace(/(?:es|s)$/, '')
    if (stem.length >= 3 && menuHas(new RegExp(`\\b${stem}\\w*\\b`, 'i'))) {
      return null
    }
    if (/churros?|arroz\s+con\s+leche/i.test(label)) {
      return isEn
        ? `Sorry, we don't carry ${label}, but we have Flan and Cheesecake for dessert. Would you like one?`
        : `Disculpe, no manejamos ${label}, pero tenemos Flan y Cheesecake de postre. ¿Le gustaría alguno?`
    }
    return isEn
      ? `We don't carry ${label}. Tacos, burrito, quesadilla, torta, or sope?`
      : `No manejamos ${label}. ¿Le gustaría tacos, burrito, quesadilla, torta o sope?`
  }

  return null
}

/** Detecta si una respuesta a aclaración trae otros platillos/bebidas (incluyendo plurales ES/EN) -> delegar al LLM. */
export const EXTRA_ITEM_IN_REPLY_RE =
  /\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|vampiros?|nachos?|platos?|taco\s+plates?|huevos?|eggs?|rancheros?|mexicana|breakfast|desayuno|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|cocas?|cokes?|diet\s+cokes?|coke\s+zero|pepsis?|sprites?|fantas?|jarritos?|sangrias?|sidral|lemonades?|limonadas?|iced\s+teas?|teas?|aguas?|waters?|sodas?|drinks?|champurrados?|caf[eé]s?|cafes?|coffees?|flans?|flanes|cheesecakes?|frijoles?|frijol|arroz|rice|beans|chips|fries)\b/i

/** Detecta otros platillos/bebidas excluyendo ingredientes de relleno (frijol/arroz) para respuestas de `pending.kind === 'meat'`. */
export const EXTRA_DISH_ONLY_RE =
  /\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|vampiros?|nachos?|platos?|taco\s+plates?|huevos?|eggs?|rancheros?|mexicana|breakfast|desayuno|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|cocas?|cokes?|diet\s+cokes?|coke\s+zero|pepsis?|sprites?|fantas?|jarritos?|sangrias?|sidral|lemonades?|limonadas?|iced\s+teas?|teas?|aguas?|waters?|sodas?|drinks?|champurrados?|caf[eé]s?|cafes?|coffees?|flans?|flanes|cheesecakes?|chips|fries)\b/i

/** Detecta si una respuesta de tier incluye modificadores/exclusiones/salsas/empaque -> delegar al LLM para no perderlos. */
export const MODIFIER_IN_REPLY_RE =
  /\b(?:sin|con|without|extra|solo|only|aparte|on\s+the\s+side|side|crema|sour\s+cream|queso|cheese|guacamole|guac|cebolla|onions?|cilantro|salsa|chile|jalape[ñn]os?|carrots?|zanahorias?|lechuga|lettuce|tomate|tomato(?:es)?|mayonesa|mayo|aguacate|avocado|frijol(?:es)?|beans|arroz|rice|harina|flour|ma[ií]z|corn|dorad[ao]|tostad[ao]|crispy|mild|hot|spicy|aluminio|partid[ao]|mitad|half|separad[ao]s?|light\s+ice|poco\s+hielo|sin\s+hielo|no\s+(?:crema|sour\s+cream|queso|cheese|guacamole|guac|cebolla|onion|cilantro|salsa|chile|lechuga|lettuce|tomate|tomato|mayo|mayonesa|frijol|beans|arroz|rice|grasa|hielo|ice))\b/i

export const REJECT_PENDING_RE =
  /^(?:(?:no|nope|nah|actually|mejor\s+no|never\s*mind|olv[ií]dalo|ninguno|ninguna|nada|skip\s+it|forget\s+it|no\s*,?\s*(?:muchas\s+)?gracias|no\s*,?\s*thank(?:s|\s+you))\s*,?\s*)+[.!?]*$/i

export const CONFIRM_YES_RE = /^(?:s[ií]|yes|yeah|yep|yup|correcto|correct|aj[aá]|exacto|claro|of\s+course|yes\s+please|s[ií]\s+por\s+favor)(?=$|[^\p{L}\p{N}_])/iu

export const COLD_DRINK_LINE_RE =
  /\b(?:horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|cokes?|cocas?|sprites?|fantas?|lemonades?|limonadas?|iced\s*teas?|sangrias?|sidral|sodas?)\b/i

export const ANY_DRINK_LINE_RE =
  /(?:^|[^\p{L}\p{N}_])(?:horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|cokes?|cocas?|sprites?|fantas?|lemonades?|limonadas?|iced\s*teas?|teas?|t[eé]s?|sangrias?|sidral|waters?|aguas?|champurrados?|coffees?|caf[eé]s?|jarritos?|sodas?|drinks?)(?=$|[^\p{L}\p{N}_])/iu

export const CUSTOMER_QUESTION_RE =
  /(?:\b(?:cu[aá]nt[oa]s?|vasos?\s+trae|cups?\s+does|rinde|serves?|precios?|prices?|costs?|cuestan?|valen?|salen?|how\s+much|ingredientes?|ingredients?|qu[eé]\s+(?:[a-záéíóúñ]+\s+){0,2}(?:lleva[sn]?|trae[sn]?|tiene[sn]?|viene[sn]?|manejan?|hay|incluye[sn]?|contiene[sn]?|ofrecen?|cocinan?|usan?|son|es)|(?:con|de)\s+qu[eé]\s+(?:viene[sn]?|cocinan?|fr[ií]en|preparan?|hacen)|(?:con\s+qu[eé]|qu[eé])\s+(?:aceite[a-záéíóúñ]*|manteca|grasa)\b|cu[aá]les?\s+(?:son|carnes?|sabores?|opciones?|tienen?|manejan?)|qu[eé]\s+(?:es\s+lo\s+que\s+)?(?:le\s+)?(?:ponen|echan)|no\s+le\s+est[aá]n\s+poniendo|what'?s\s+(?:in|on|inside)|what\s+(?:is|are|comes?|goes|do\s+you\s+put)\s+(?:in|on|inside|with)|what\s+(?:does|do)\s+(?:it|that|this|they|(?:a|an|the|your)\s+(?:[a-z]+\s+){0,3}[a-z]+|[a-z]+(?:\s+[a-z]+){0,2})\s+(?:have|come\s+with|include|contain|cook\s+with|use)|what\s+(?:(?:kind|type|sort)s?\s+of\s+)?(?:meats?|flavors?|options?|choices?|drinks?|desserts?|salsas?|tortillas?|toppings?|oils?)|which\s+(?:meats?|flavors?|options?|oils?)\s+do\s+you|what\s+is|comes?\s+with|includes?|tienen|do\s+you(?:\s+guys)?\s+(?:have|carry|sell|put|use|cook(?:\s+with)?)|(?:cocinan?|usan?|utilizan?|fr[ií]en|preparan?|lleva[sn]?|trae[sn]?|hay|contiene[sn]?)\s+(?:[a-záéíóúñ]+\s+){0,3}(?:aceite[a-záéíóúñ]*|tomates?|jitomates?)|(?:aceite[a-záéíóúñ]*|tomates?|jitomates?)\s+(?:usan?|utilizan?|cocinan?|lleva[sn]?|trae[sn]?|tienen|hay)|con\s+(?:tomates?|jitomates?|aceite)\s+o\s+sin|with\s+(?:tomato(?:es)?|oil)\s+or\s+without|cook(?:ed|ing)?\s+(?:in|with)\s+(?:\w+\s+){0,2}oils?|(?:does|is|are)\s+(?:it|that|this|there|they|the\s+\w+|your\s+\w+)\s+(?:[\w']+\s+){0,3}(?:tomato(?:es)?|oils?)|horario|horarios|hours|schedule|open|opens|opening|close|closes|closing|abr(?:e|en|ir|ieron)|cierr(?:a|an|ar)|abiert[oa]s?|cerrad[oa]s?|comedor|dining\s+room|festiv\w*|feriad\w*|holidays?|navidad|nochebuena|christmas|eve|a[ñn]o\s+nuevo|fin\s+de\s+a[ñn]o|new\s+year'?s?|thanksgiving|acci[oó]n\s+de\s+gracias|black\s+friday|viernes\s+santo|good\s+friday|cinco\s+de\s+mayo|easter|pascua|4\s+de\s+julio|july\s+4|labor\s+day|taco\s*tuesday|tuesday|martes|especial(?:es)?|specials?|promoci[oó]n(?:es)?|promos?|descuent\w*|discounts?|ma[ñn]ana|tomorrow|lunes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|monday|wednesday|thursday|friday|saturday|sunday|ebt|calfresh|card|cash|efectivo|tarjeta|al[eé]rg[a-záéíóúñ]*|allerg\w*|dairy|l[aá]cteo[a-záéíóúñ]*|lactos[a-záéíóúñ]*|halal|kosher|cel[ií]ac[a-záéíóúñ]*|gluten|intoleran[a-záéíóúñ]*|manteca|lard|caldo|caldito|broth|vegan[a-záéíóúñ]*|vegetari[a-záéíóúñ]*|ubicaci[oó]n|address|direcci[oó]n|ba[ñn]o|restroom|catering|party\s+tray|charola|paquete|diferencia|difference)(?=$|[^a-záéíóúñ0-9_]))/i

/** Señal explícita de "Meat Only Burrito" ("only the meat", "just meat", "pura carne", "solo con carne", "más con carne", #34 Toast #1312, #580). Fix v1.6.31 (#962): jamás disparar ante coma antes de arroz/frijoles ("nomás la carne, arroz y frijoles"). */
export const MEAT_ONLY_BURRITO_CUE_RE =
  /\b(?:(?:only|just|all|solo|solamente|pur[oa]|nom[aá]s|no\s+m[aá]s|nada\s+m[aá]s)\s+(?:con\s+)?(?:the\s+|la\s+)?(?:meat|carne|pollo|chicken|asada|pastor|carnitas|cabeza|lengua|buche|chorizo)(?!\s*(?:,|y|and|con|with)\s*(?:queso|cheese|frijol(?:es)?|beans?|arroz|rice))|(?<!\b(?:uno|una|dos|tres|cuatro|cinco|\d+|otro|otra|un\s+poco|con|tacos?|burritos?|tortas?|sopes?|mulitas?|quesadillas?)\s+)m[aá]s\s+con\s+(?:la\s+)?(?:carne|meat)(?!\s*(?:,|y|and|con|with)\s*(?:queso|cheese|frijol(?:es)?|beans?|arroz|rice))|meat\s+only)\b/i

/** v1.6.23 (B2 / S03 #3bf88727) + v1.6.54: exigir "ni" o segunda negación explícita (no disparar en "sin arroz y frijoles"). */
export const NO_RICE_NO_BEANS_BURRITO_CUE_RE =
  /(?:\b(?:no|sin|without)\s+(?:arroz|rice)[\s,;]+(?:(?:y|and)\s+(?:no|sin|without)\s+|(?:ni|or)\s+(?:(?:no|sin|without)\s+)?|(?:no|sin|without)\s+)(?:frijol(?:es)?|beans?)\b|\b(?:no|sin|without)\s+(?:frijol(?:es)?|beans?)[\s,;]+(?:(?:y|and)\s+(?:no|sin|without)\s+|(?:ni|or)\s+(?:(?:no|sin|without)\s+)?|(?:no|sin|without)\s+)(?:arroz|rice)\b)/i

/** v1.6.23 (B6 / S06 #c52fa15a): detecta contradicción literal en el reply (ej. "con guacamole aparte sin guacamole"). */
export function detectContradictoryModifierPolarity(reply: string): { es: string; en: string } | null {
  const n = normalizeKoreText(reply)
  const items: Array<{ re: RegExp; es: string; en: string }> = [
    { re: /\b(?:guacamole|guac|aguacate)\b/i, es: 'guacamole', en: 'guacamole' },
    { re: /\b(?:sour\s*cream|crema)\b/i, es: 'crema', en: 'sour cream' },
    { re: /\b(?:onions?|cebolla)\b/i, es: 'cebolla', en: 'onions' },
    { re: /\b(?:cilantro)\b/i, es: 'cilantro', en: 'cilantro' },
    { re: /\b(?:cheese|queso)\b/i, es: 'queso', en: 'cheese' },
  ]
  for (const it of items) {
    const src = it.re.source
    const sideThenNo = new RegExp(`(?:con|with)?\\s*${src}\\s+(?:aparte|al\\s+lado|on\\s+the\\s+side)[^.?!]{0,18}\\b(?:sin|no|without)\\s+${src}`, 'i')
    const noThenSide = new RegExp(`\\b(?:sin|no|without)\\s+${src}[^.?!]{0,18}(?:con|with)?\\s*${src}\\s+(?:aparte|al\\s+lado|on\\s+the\\s+side)`, 'i')
    if (sideThenNo.test(n) || noThenSide.test(n)) {
      return { es: it.es, en: it.en }
    }
  }
  return null
}

/** v1.6.23 (B7 / #da14ee21, #67478ff6): descarta eco acústico del propio saludo greeting_v2. */
export function isGreetingEchoTranscript(transcript: string, lastAssistantPrompt: string, elapsedSincePromptMs: number): boolean {
  if (elapsedSincePromptMs < 0 || elapsedSincePromptMs > 8_500) return false
  const promptNorm = normalizeKoreText(lastAssistantPrompt)
  if (!promptNorm.includes('bienvenido a tacos gavilan')) return false
  const trNorm = normalizeKoreText(transcript)
  if (!trNorm) return false
  if (/^(?:tacos\s+)?gavilan$/i.test(trNorm)) return true
  if (trNorm.length < 14) return false
  if (trNorm.includes('bienvenido a tacos gavilan') && /(?:what can i get|como le puedo|started for you)/.test(trNorm)) {
    return true
  }
  const promptTokens = new Set(promptNorm.split(/\s+/).filter((t) => t.length >= 2))
  const trTokens = trNorm.split(/\s+/).filter((t) => t.length >= 2)
  if (trTokens.length < 4) return false
  let overlap = 0
  for (const tok of trTokens) {
    if (promptTokens.has(tok)) overlap++
  }
  return overlap / trTokens.length >= 0.72 && (trNorm.includes('tacos gavilan') || trNorm.includes('started for you'))
}

/** Introducción de recapitulación de carrito existente ("O sea, un burrito... y dos tacos... y dos champurrados", #27 Toast #1207). */
export const RECAP_TURN_INTRO_RE =
  /^(?:(?:s[ií]|si|yes|yeah|eh|uh|um|bueno|pues)\s*[,!.?]*\s*)?(?:o\s+sea|entonces\s+(?:son|ser[ií]an|es)|en\s+total(?:\s+son)?|so\s+that'?s|that'?s\s+gonna\s+be|altogether)\b/i

/** Palabras explícitamente aditivas (distinguen "otros dos tacos" / "a second large horchata" #1388 de una corrección inmediata). */
export const ADDITIVE_QTY_CUE_RE =
  /\b(?:a\s+second|un[ao]?\s+segund[ao](?!\s*(?:por\s+favor|please)\b)|one\s+more|un[ao]?\s+m[aá]s|another(?:\s+one)?|otr[oa]s?|(?<!\b(?:nada|no)\s+)m[aá]s|more|also|tambi[eé]n|adem[aá]s|plus|add|agrega|agr[eé]gale)\b/i

export const RECAP_DONE_CUE_RE =
  /\b(?:es\s+todo|ser[ií]a\s+todo|ya\s+es\s+todo|nada\s+m[aá]s|solamente|eso\s+es\s+todo|that'?s\s+(?:it|all)|nothing\s+else|all\s+set)\b/i
