/**
 * @module services/kore-native/engine/order-brain
 * @description Cerebro determinista blindado v1.5.9 (Taco Tuesday unificado + reloj de sesión fijo + Café de olla bulk qty + #1191 1..999 + Split Orders askedTotal + langLocked estricto + Holiday/businessDate PT) de órdenes Drive-Thru para `TEG-KoreNative`.
 *   Combina **Fast-Path Determinista (`0–2 ms`)** con **LLM estructurado (`gemini-3.5-flash-lite` + `responseSchema`
 *   estricto + `AbortSignal.timeout(10s)`)** ejecutando exclusivamente las herramientas reales de `lib/drive-thru-kore-order.ts`,
 *   hidratado con `recipeMeta` real de Supabase, reglas aprendidas (`dt_kore_learning_items`) y `phone_knowledge_base`.
 *
 * @businessRules
 * - Carga `.env` vía `./env` ANTES de evaluar `lib/drive-thru-kore` / `lib/supabase`.
 * - Carga secuencial (`ci_small` 2 GB RAM safe) de `dt_kore_learning_items` y `phone_knowledge_base` con refresco
 *   en RAM cada `5 min` entre autos (`resetForNewCar`) sin truncar `modifierRulesText`.
 * - **Opción 2 (`Regular vs Super` Híbrido, 0 bucles, 0 bloqueos)**:
 *   * CERO preguntas Regular/Super en platillos sin carne (`Burrito Rice/Beans`, `Burrito Beans/Cheese`,
 *     `Burrito Beans/Cheese/Rice + Sour Cream`, `Burrito Vegetariano`), `"solo queso"` (`Quesadilla Queso`/`Mulita Queso`)
 *     y cualquier SKU sin contraparte Super (`hasSuperCounterpart === false`).
 *   * Máx. 1 pregunta únicamente en el 1.er platillo CON CARNE de `burrito`/`quesadilla`/`mulita`
 *     (`sessionMeatTierByFamily` estrictamente aislado de SKUs sin carne), auto-resolviendo a Regular sin bloquear
 *     si el cliente cambia de platillo o cierra la orden.
 * - **Blindaje Orden #764 & #719 & #724**: reescritura determinista `galón/caja/olla + champurrado/café de olla` ->
 *   `Champurrado To-Go Box (96oz)` / `Olla Café de olla`, rollback atómico de `remove_item` si falla el `add_item` sustituto,
 *   manejo explícito de `empty_order` y sabor de `Agua Fresca`, corrección `Side Order` -> `Burrito Rice/Beans`,
 *   y bloqueo de `"borrado"` aislado (jamás borra ítems por mishear ASR).
 * - **Agilidad y Tono Formal**: Fast-Path `0–2 ms` para 1 ítem simple, `drink_size`, `meat`, `tortilla`, `salsa_color`,
 *   bebida `"regular"` -> `Medium` en no-cola (manteniendo `"Coca regular"` preguntando tamaño en Turno 1), notas de hielo
 *   (`Poco hielo`/`Sin hielo`), acuse determinista formal corto sin `"Listo"`/`"Sale"`/`"Entendido"`/`"Ok"`,
 *   oferta inteligente única `"¿Algo de tomar?"`, consolidación al confirmar (`2x Torta Pastor`) y auto-handoff tras `>= 2` fallas.
 *
 * @dataFlow
 * - `KoreNativeTranscriber` -> `KoreOrderBrain.processCustomerTurn()` -> `applyKoreTool` -> `BrainTurnResult`.
 */

import './env'
import { GoogleGenAI, Type } from '@google/genai'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import {
  applyKoreTool,
  computeKoreTotals,
  consolidateIdenticalOrderLines,
  createKoreOrderState,
  customerAskedOrderTotal,
  detectKoreSpokenLanguage,
  findSuperCounterpartInMenu,
  findUnavailableMeatsInText,
  formatKoreSpokenOrderReadback,
  formatKoreSpokenUsdEs,
  formatKoreUsd,
  isExplicitWholeOrderCancelIntent,
  isTacoTuesdayBusinessDayPt,
  KORE_SPEAK_TOTAL_AT_SPEAKER_POST,
  normalizeKoreText,
  resolveKoreMenuItem,
  toKoreCents,
  type KoreMenuItem,
  type KoreOrderState,
  type KoreToolOptions,
} from '../../../lib/drive-thru-kore-order'
import {
  buildCompactMenuCatalog,
  buildKoreModifierRulesText,
  buildLearnedRulesSection,
  getKoreStoreTaxRate,
  loadKoreKnowledge,
  loadKoreMenu,
  loadKoreStore,
  type KoreKnowledgeEntry,
  type KoreStoreRow,
} from '../../../lib/drive-thru-kore'
import {
  loadActiveKoreLearnedRules,
  type ActiveKoreLearnedRule,
} from '../../../lib/drive-thru-kore-learning'
import {
  getOfficialStoreHolidaySchedule,
  getUpcomingOfficialStoreHolidays,
} from '../../../lib/holidays'
import {
  formatCustomerStoreName,
  sanitizeCustomerStoreReferencesInText,
} from '../../../lib/customer-store-names'
import type {
  BrainTurnResult,
  KoreLang,
  OutOfStockItem,
  PendingClarification,
  TranscriptEntry,
} from './types'

const DONE_PHRASE_RE =
  /^(?:(?:y|and|so|si|sí|no|ah|eh|mm|bueno|okay|ok|okey|yeah|yep|nope|uh)\s*,?\s*)*(?:ya\s+es\s+todo|ya\s+est[aá]\s+todo|es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|va\s+a\s+ser\s+(?:es\s+)?todo|solamente(?:\s+eso)?|nada\s+m[aá]s|ya\s*,?\s*no\s*m[aá]s|nom[aá]s|es\s+completo|that'?s\s+(?:it|all|everything)|it'?s\s+all|that(?:'ll|\s+will|\s+would)\s+be\s+(?:it|all|everything)|nothing\s+else|all\s+set)(?:\s*,?\s*(?:se[ñn]orita|se[ñn]or|amigo|amiga|joven|mami|miss|ma'?am|gracias|muchas\s+gracias|por\s+favor|please|thank\s+you|thanks|¿?cu[aá]nto\s+(?:es|ser[ií]a|va\s+a\s+(?:ser|salir)|me\s+sale|me\s+cuesta|cuesta|viene\s+siendo)(?:\s+(?:mi|el)\s+total)?|¿?cu[aá]l\s+es\s+el\s+total|what'?s\s+my\s+total|how\s+much(?:\s+(?:is|will|would)\s+(?:it|that|my\s+order|everything)(?:\s+be)?)?))*[.!?]*$/i

/**
 * Fix Orden #883 (v1.5.5): Muletillas puras de pausa/pensamiento ("Oh", "Ah", "Eh", "Uh", "Um", "Hmm", "Mmm", "Este", "Pues", "A ver").
 * JAMÁS responder con voz ni mutear el micrófono — en #883 un "Oh" (160 ms) disparó 5 s de habla que tapó
 * el pedido completo ("cinco champurrados, un burrito de asada y una horchata mediana").
 */
const BARE_HESITATION_FILLER_RE =
  /^(?:(?:oh+|ah+|eh+|uh+|um+|hm+|hmm+|mm+|mmm+|este|pues|a\s+ver)(?:\s+(?:oh+|ah+|eh+|uh+|um+|hm+|hmm+|mm+|mmm+))*|[b-df-hj-np-tv-xz])[.,!?…]*$/i

/** Respuesta negativa escueta tras "¿Algo de tomar?" / "Anything to drink?" (#1351): significa "sin bebida", JAMÁS cerrar toda la orden. */
const BARE_NO_DRINK_REPLY_RE =
  /^(?:(?:no|nope|nah|nel|nop)(?:\s*,?\s*(?:gracias|muchas\s+gracias|thanks|thank\s+you|por\s+ahora|ahorita\s+no|right\s+now|de\s+tomar\s+no|nada\s+de\s+tomar|nothing\s+to\s+drink|no\s+drinks?))*|(?:nada\s+de\s+tomar|de\s+tomar\s+nada|nothing\s+to\s+drink|no\s+drinks?)(?:\s*,?\s*(?:gracias|muchas\s+gracias|thanks|thank\s+you))*)[.!?]*$/i

function formatUnavailableMeatLabel(raw: string): string {
  const cleaned = raw.trim().toLowerCase()
  if (/^tripas?$|^tripes?$/i.test(cleaned)) return 'tripa'
  if (/^fajitas?$/i.test(cleaned)) return 'fajita'
  return cleaned
}

const THANKS_ONLY_RE =
  /^(?:(?:si|sí|ok|okay|okey|bueno|perfecto|claro|yeah|yep|awesome|great)\s*,?\s*)*(?:gracias|muchas\s+gracias|mil\s+gracias|thank\s+you|thanks|thank\s+you\s+so\s+much)[.!?]*$/i

/** Cancelación explícita de TODA la orden (jamás dispara en "Actually, never mind." aislado ni "Never mind the horchata"). */
const EXPLICIT_CANCEL_EXTRA_RE =
  /^(?:(?:no|ah|eh|disculpa|disculpe|sorry|actually|sabes\s+qu[eé]|you\s+know\s+what)\s*,?\s*)*(?:cancela(?:r|me)?\s+(?:toda\s+)?(?:la|mi)\s+orden|cancel\s+(?:the\s+|my\s+)?(?:whole\s+|entire\s+)?order|ya\s+no\s+quiero\s+nada|olv[ií]dalo\s+todo|never\s*mind\s+(?:the\s+order|my\s+order|all\s+of\s+it|everything))(?:\s*,?\s*(?:gracias|thanks|por\s+favor|please))*[.!?]*$/i

/** Solo dispara si piden "sobres de salsa/ensalada/asada" SIN especificar color de salsa (verde/roja/picante). */
const SOPES_MISHEAR_RE =
  /\b(un|una|uno|dos|tres|cuatro|cinco|seis|\d+)\s+sobres?\s+de\s+(?:salsa|ensalada|asada)\b/i
const EXPLICIT_SALSA_COLOR_RE = /\b(?:verde|roja|green|red|picante|hot|mild|habanero)\b/i

/** Guardia fonética de calle: "un poquito de cabeza" -> confirmar "un burrito de cabeza" (#30 benchmark). */
const POQUITO_BURRITO_RE =
  /\b(un|una|uno|dos|tres|cuatro|\d+)\s+poquitos?\s+de\s+(carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/i

/** Respuesta corta de ruido externo / sirena ("¿Cómo?", "No te escuché", "Huh?"). */
const OUTSIDE_NOISE_REPEAT_RE =
  /^(?:(?:ah|eh|uh|perd[oó]n|sorry)\s*,?\s*)*(?:¿?c[oó]mo\??|¿?mande\??|no\s+te\s+escuch[eé]|no\s+escuch[eé]|what\??|huh\??|i\s+can'?t\s+hear\s+you|couldn'?t\s+hear\s+you)[.!?]*$/i

/** Arranque abierto cortado tras una pausa larga ("Can I get a", "And can I get", "Oh yes, and", "Me puede dar un", "Y una"). */
const OPEN_FILLER_STARTER_RE =
  /^(?:(?:oh\s+)?(?:yes|yeah|si|sí|ok|okay|okey|um|uh|well|so|y|and)\s*,?\s*)*(?:(?:can|could)\s+i\s+(?:get|have)(?:\s+(?:a|an|some))?|let\s+me\s+get(?:\s+(?:a|an|some))?|i(?:'ll|'d)\s+(?:have|like|take)(?:\s+(?:a|an|some))?|i\s+want(?:\s+(?:a|an|some))?|give\s+me(?:\s+(?:a|an|some))?|me\s+(?:puede|puedes|da|das)\s*(?:dar)?(?:\s+(?:un|una|unos|unas))?|quiero(?:\s+(?:un|una|unos|unas))?|quisiera(?:\s+(?:un|una|unos|unas))?|y\s+(?:un|una|unos|unas))(?:\s*,?\s*(?:uh|um|este|eh))*\s*[,….!?]*$/i

/** Fragmento de 1 palabra artículo/preposición/muletilla sin platillo (08:34 AM "la" -> jamás disparar "¿De qué carne?"). */
const STRAY_SINGLE_ARTICLE_RE =
  /^(?:el|la|los|las|un|una|unos|unas|de|del|al|a|an|the|of|to|y|and|o|or|uh|um|eh|ah|mm|hmm|este)[.,!?…]*$/i

const DRIVER_NAME_STOPWORDS_RE =
  /^(?:uber|uber\s*eats|eats|doordash|door\s*dash|grubhub|grub\s*hub|postmates|caviar|delivery|pickup|pick\s*up|order|orden|go\s+forward|window|ventana|drive\s*thru|yes|yeah|yep|no|nope|ok|okay|okey|thanks|thank\s+you|gracias|hello|hola|hi|please|por\s+favor|wait|moment|minute|minuto|un\s+momento|tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|champurrados?|horchatas?|jamaicas?|cokes?|cocas?|coffee|caf[eé]|water|agua|me|my|the|here|now|today|for|para)$/i

function extractDriverOrderFromText(
  text: string,
  allowBareName: boolean
): { customer_name?: string; order_code?: string } | null {
  const raw = String(text || '').trim()
  if (!raw) return null
  const nameMatch =
    /\b(?:pick(?:ing)?\s+up\s+for|for|para|name\s+is|nombre(?:\s+es)?|a\s+nombre\s+de)\s+(?:a\s+|an\s+|el\s+|la\s+)?([A-ZÁÉÍÓÚÑa-záéíóúñ][A-ZÁÉÍÓÚÑa-záéíóúñ.'-]*(?:\s+[A-ZÁÉÍÓÚÑa-záéíóúñ][A-ZÁÉÍÓÚÑa-záéíóúñ.'-]*)?)/i.exec(
      raw
    ) ||
    /\b(?:doordash|door\s*dash|uber\s*eats|uber|grubhub|grub\s*hub|postmates|caviar)\s*[,:\-]\s*(?:for\s+|para\s+|a\s+|el\s+|la\s+)?([A-ZÁÉÍÓÚÑa-záéíóúñ][A-ZÁÉÍÓÚÑa-záéíóúñ.'-]*(?:\s+[A-ZÁÉÍÓÚÑa-záéíóúñ][A-ZÁÉÍÓÚÑa-záéíóúñ.'-]*)?)/i.exec(
      raw
    )
  const codeMatch = /\b(?:code|c[oó]digo|order\s*(?:number|#|id)?|orden\s*(?:n[uú]mero|#)?)\s*([A-Z0-9-]{3,10})\b/i.exec(raw)
  const cleanExplicitName = nameMatch ? nameMatch[1].replace(/[.,!?]+$/, '').trim() : ''
  const validExplicitName =
    cleanExplicitName.length >= 2 && !DRIVER_NAME_STOPWORDS_RE.test(cleanExplicitName) ? cleanExplicitName : ''
  const validCode = codeMatch && /\d/.test(codeMatch[1]) ? codeMatch[1].trim().toUpperCase() : ''
  if (validExplicitName || validCode) {
    return {
      ...(validExplicitName ? { customer_name: validExplicitName } : {}),
      ...(validCode ? { order_code: validCode } : {}),
    }
  }
  if (!allowBareName) return null
  const stripped = raw
    .replace(/^(?:(?:it'?s|is|es|se\s+llama|for|para|a|an|uh|um|eh|ah|yes|yeah|si|sí|ok|okay)\s*,?\s*)+/i, '')
    .replace(/\s*,?\s*(?:please|por\s+favor|thanks|gracias)[.!?]*$/i, '')
    .replace(/[.,!?¿¡]+$/g, '')
    .trim()
  if (stripped.length < 2 || stripped.length > 40) return null
  if (DRIVER_NAME_STOPWORDS_RE.test(stripped)) return null
  if (/^[A-Z0-9]{3,8}$/i.test(stripped) && /\d/.test(stripped)) {
    return { order_code: stripped.toUpperCase() }
  }
  if (/^[A-ZÁÉÍÓÚÑa-záéíóúñ][A-ZÁÉÍÓÚÑa-záéíóúñ.'-]*(?:\s+[A-ZÁÉÍÓÚÑa-záéíóúñ][A-ZÁÉÍÓÚÑa-záéíóúñ.'-]*){0,2}$/.test(stripped)) {
    const words = stripped.split(/\s+/)
    if (words.every((w) => DRIVER_NAME_STOPWORDS_RE.test(w))) return null
    const formatted = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
    return { customer_name: formatted }
  }
  return null
}

const PLURAL_MENU_NOUNS_PATTERN =
  '(?:tacos|burritos|quesadillas|mulitas|sopes|tortas|vampiros|nachos|plates|orders|drinks|horchatas|jamaicas|tamarindos|cokes|sprites|fantas|lemonades|champurrados|flans|cheesecakes|sodas|waters|coffees)'
const FOR_FOUR_HOMOPHONE_RE = new RegExp(`\\bfor\\s+(?=(?:[a-z]+\\s+){0,2}${PLURAL_MENU_NOUNS_PATTERN}\\b)`, 'gi')
const TO_TWO_HOMOPHONE_RE = new RegExp(`\\b(?:to|too)\\s+(?=(?:[a-z]+\\s+){0,2}${PLURAL_MENU_NOUNS_PATTERN}\\b)`, 'gi')

const BURRITO_MISHEAR_WITH_FILLING_RE =
  /\b(?:tubito|turito|purito|borrito|burito|churrito)(s)?(?=\s+(?:de\s+)?(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|arroz|frijol(?:es)?|beans?|rice|queso|cheese|vegetariano|veggie|pura\s+carne|meat\s+only|regular|super)\b)/gi
const BURRITO_MISHEAR_WITH_QTY_RE =
  /\b(un|una|uno|dos|tres|cuatro|cinco|otro|super|regular|\d+)\s+(?:tubito|turito|purito|borrito|burito)(s)?\b/gi
const MULITA_MISHEAR_WITH_QTY_RE =
  /\b(un|una|uno|dos|tres|cuatro|cinco|seis|super|regular|\d+)\s+bolita(s)?\b/gi
const MULITA_MISHEAR_WITH_FILLING_RE =
  /\bbolita(s)?(?=\s+de\s+(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|queso|cheese)\b)/gi

/** Mishear aislado de ASR "borrado" (regla aprendida ec0de376): jamás borrar líneas del carrito. */
const ISOLATED_BORRADO_RE =
  /^(?:(?:un|una|el|la|y|no|ah|eh|mm)\s*,?\s*)*borrad[oa]s?(?:\s*,?\s*(?:por\s+favor|please))?[.!?]*$/i

/** Solicitud explícita del cliente de hablar con una persona / cajera real. */
const HUMAN_CASHIER_REQUEST_RE =
  /\b(?:hablar\s+con\s+(?:la\s+|el\s+|una?\s+)?(?:persona|humano|cajer[ao]|alguien\s+real)|(?:una\s+)?persona(?:\s+real)?(?:\s*,?\s*por\s+favor)?\s*,?\s*para\s+hablar|con\s+(?:una\s+)?persona(?:\s+real)?(?:\s*,?\s*por\s+favor)?|agente\s+humano|p[aá]sa(?:me)?\s+(?:con\s+)?(?:la\s+|el\s+|una?\s+)?(?:cajer[ao]|persona)|quiero\s+(?:a\s+)?(?:la\s+|el\s+|una?\s+)?(?:cajer[ao]|persona\s+real)|speak\s+(?:to|with)\s+(?:a\s+|the\s+)?(?:real\s+person|person|human|cashier|someone)|talk\s+to\s+(?:a\s+|the\s+)?(?:real\s+person|person|human|cashier|someone)|get\s+(?:me\s+)?(?:a\s+|the\s+)?(?:real\s+person|person|human|cashier)|real\s+person\s+please|a\s+person\s+please|cashier\s+please)\b/i

/** Contenedores de bebida caliente para llevar (Orden #764: "galón de champurrado" -> Champurrado To-Go Box 96oz). */
const BULK_CONTAINER_RE = /\b(?:gal[oó]n(?:es)?|gallons?|caj(?:a|ita)s?|box(?:es)?|ollas?|termo|jug)\b/i
const MULTI_BULK_RE =
  /\b(?:dos|2|2x|tres|3|3x|cuatro|4|two|three|four)\s+(?:gal[oó]n(?:es)?|gallons?|caj(?:a|ita)s?|box(?:es)?|ollas?)\b/i

/** Fix v1.5.8 (bb117fef): detecta contenedor grande (galón/caja/olla/box/termo) SIN confundir "café de olla" ni "frijol de la olla". */
function hasBulkDrinkContainer(text: string): boolean {
  const scrubbed = text
    .replace(/\bcaf[eé]s?\s+de\s+(?:la\s+)?olla\b/gi, ' ')
    .replace(/\bfrijol(?:es)?\s+de\s+(?:la\s+)?olla\b/gi, ' ')
  return BULK_CONTAINER_RE.test(scrubbed)
}

/** Saludo o verificación de presencia del cliente ("¿Hola?", "¿Aló?", "¿Me escuchas?", "Hello?", "Are you there?"). */
const HELLO_OR_PRESENCE_RE =
  /^(?:(?:ah|eh|uh|oiga|oye|disculpa|disculpe|excuse\s+me)\s*,?\s*)*(?:¿?hola\??|¿?al[oó]\??|¿?bueno\??|¿?(?:s[ií]\s+)?me\s+escuchas?\??|¿?est[aá]s?\s+ah[ií]\??|¿?hay\s+alguien\??|hello\??|hi\s+there\??|are\s+you\s+there\??|can\s+you\s+hear\s+me\??|anyone\s+there\??)(?:\s*,?\s*(?:hola|hello|buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches))*[.!?]*$/i

/** Turnos benignos (saludos, esperas, cortesías o muletillas cortas) que JAMÁS deben subir `consecutiveFailureTurns`. */
const BENIGN_NON_CONFUSION_TURN_RE =
  /^(?:(?:buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches|hola|hi|hello|hey|good\s+(?:morning|afternoon|evening)|un\s+(?:momento|momentito|segundo|segundito|minuto|minutito)|(?:me\s+da(?:s)?|dame|reg[aá]lame)\s+un\s+(?:segundo|segundito|momento|momentito|minuto|minutito)|perm[ií]tame|perm[ií]teme|esp[eé]rame|esp[eé]reme|d[eé]j(?:ame|eme)\s+ver|estoy\s+viendo|todav[ií]a\s+no|ahorita|no\s+es\s+que|es\s+que|a\s+ver|one\s+(?:moment|second|sec|minute|min)|give\s+me\s+a\s+(?:second|sec|moment|minute|min)|let\s+me\s+(?:see|check|look)|still\s+looking|hold\s+on|just\s+a\s+(?:second|sec|moment|minute)|wait|por\s+favor|please|okay|ok|okey|gracias|muchas\s+gracias|thank\s+you|thanks|s[ií]|si|no|aj[aá]|yeah|yep|nope|uh|um|eh|ah|hmm|mm|just|so|well|bueno|este|pues)\s*[,!.?¿¡]*\s*)+$/i

/** Palabras aisladas ambiguas en inglés/ruido que JAMÁS deben voltear el idioma de ES a EN en Turno 1. */
const AMBIGUOUS_SINGLE_EN_WORD_RE =
  /^(?:just|ok|okay|okey|yes|yeah|yep|yup|no|nope|hi|hey|uh|um|hmm|mm|so|well|and|the|a|an|wait|one|good)$/i

/** Términos de 1 sola palabra inequívocamente en inglés (excluye palabras compartidas como "super", "regular", "burrito", "tacos"). */
const CLEAR_SINGLE_EN_WORD_RE =
  /^(?:chicken|steak|medium|large|please|thanks|hello|cheese|beans|rice|corn|flour|green|red|both|water|coffee|coke|lemonade|doordash|grubhub)$/i

/** Detecta sermones largos o explicaciones por ruido ASR (ej. "En Tacos Gavilan no vendemos por pulgadas..."). */
const NOISE_SERMON_REPLY_RE =
  /\b(?:no\s+vendemos\s+(?:por|\d+\s+pulgadas?|pulgadas?)|pulgadas?|inches?|quiz[aá]s\s+buscaba|a\s+qu[eé]\s+se\s+refiere|no\s+entiendo\s+qu[eé]|por\s+metro|we\s+don'?t\s+sell\s+by|perhaps\s+you\s+meant|what\s+do\s+you\s+mean|i\s+don'?t\s+understand\s+what)\b/i

const REPEAT_NOISE_REPLY_ES = 'Disculpe, no le escuché bien por el ruido, ¿me lo repite por favor?'
const REPEAT_NOISE_REPLY_EN = 'Sorry, I missed that with the outside noise, could you repeat that please?'

/** Mapea cualquier respuesta canónica del cerebro a su `clipKey` precalentado exacto (`PREWARMED_CLIPS` 20/20). */
export function matchPrewarmedClipKey(reply: string): string | undefined {
  const r = String(reply || '').trim()
  if (!r) return undefined
  if (/^¿(?:lo\s+prefiere|la\s+prefiere)\s+regular\s+o\s+super\??$/i.test(r)) return 'ask_tier_es'
  if (/^would\s+you\s+like\s+(?:that|it)\s+regular\s+or\s+super\??$/i.test(r)) return 'ask_tier_en'
  if (/^(?:claro\s*,?\s*|con\s+gusto\s*,?\s*)?¿de\s+qu[eé]\s+carne(?:\s+le\s+gustar[ií]a)?(?:\s*,?\s*por\s+favor)?\??$/i.test(r))
    return 'ask_meat_es'
  if (/^(?:sure\s*,?\s*|of\s+course\s*,?\s*)?which\s+meat(?:\s+would\s+you\s+like)?\??$/i.test(r)) return 'ask_meat_en'
  if (/^¿(?:la|lo)\s+prefiere\s+mediana?\s+o\s+grande\??$/i.test(r)) return 'ask_size_es'
  if (/^medium\s+or\s+large\??$/i.test(r)) return 'ask_size_en'
  if (/^¿(?:con\s+)?tortillas?\s+de\s+ma[ií]z\s+o\s+de\s+harina\??$/i.test(r)) return 'ask_tortilla_es'
  if (/^(?:would\s+you\s+like\s+)?corn\s+or\s+flour\s+tortillas\??$/i.test(r)) return 'ask_tortilla_en'
  if (/^¿en\s+su\s+platillo\s+o\s+aparte\??$/i.test(r)) return 'ask_placement_es'
  if (/^in\s+your\s+dish\s+or\s+on\s+the\s+side\??$/i.test(r)) return 'ask_placement_en'
  if (/^¿(?:con\s+)?salsa\s+verde\s+o\s+(?:salsa\s+)?roja\??$/i.test(r)) return 'ask_salsa_es'
  if (/^(?:would\s+you\s+like\s+)?green\s+or\s+red\s+salsa\??$/i.test(r)) return 'ask_salsa_en'
  if (/^(?:claro\s*,?\s*|con\s+gusto\s*,?\s*)?¿de\s+qu[eé]\s+carne(?:\s+le\s+gustar[ií]a)?\s*,?\s*y\s+regular\s+o\s+super\??$/i.test(r))
    return 'ask_meat_and_tier_es'
  if (/^(?:sure\s*,?\s*|of\s+course\s*,?\s*)?which\s+meat(?:\s+would\s+you\s+like)?\s*,?\s*and\s+regular\s+or\s+super\??$/i.test(r))
    return 'ask_meat_and_tier_en'
  if (/^perm[ií]tame\s+un\s+segundito\s*,\s*enseguida\s+le\s+atiende\s+mi\s+compa[ñn]era\.?$/i.test(r)) return 'handoff_es'
  if (/^one\s+quick\s+second\s*,\s*a\s+team\s+member\s+will\s+be\s+right\s+with\s+you\.?$/i.test(r)) return 'handoff_en'
  if (/^disculpe\s*,\s*no\s+le\s+escuch[eé]\s+bien\s+por\s+el\s+ruido\s*,\s*¿?me\s+lo\s+repite\s+por\s+favor\??$/i.test(r)) return 'repeat_es'
  if (/^sorry\s*,\s*i\s+missed\s+that\s+with\s+the\s+outside\s+noise\s*,\s*could\s+you\s+repeat\s+that\s+please\??$/i.test(r)) return 'repeat_en'
  if (/^¡?perfecto\s*,\s*muchas\s+gracias\s*,\s*pase\s+a\s+la\s+ventanilla\s+por\s+favor!?$/i.test(r)) return 'fast_sendoff_es'
  if (/^all\s+set\s*,\s*thank\s+you\s+so\s+much\s*,\s*please\s+pull\s+forward\s+to\s+the\s+window!?$/i.test(r)) return 'fast_sendoff_en'
  return undefined
}

/**
 * Corrige homófonos clásicos de ASR en español/inglés/Spanglish sobre bocina exterior HME (Órdenes #699, #719, #764, v1.4.1):
 * - `"for carne asada tacos"` -> `"four carne asada tacos"` (solo delante de platillos plurales)
 * - `"to chicken tacos"` -> `"two chicken tacos"`
 * - `"onions and sriracha"` -> `"onions and cilantro"` (Tacos Gavilan no maneja sriracha)
 * - `"carnitasada"` -> `"carne asada"`
 * - `"tubito/turito/purito/borrito/burito/churrito de ..."` -> `"burrito de ..."`
 * - `"bolita(s)"` en contexto de orden -> `"mulita(s)"`
 * - `"chapuzón/chocolatado/champiñones/achurados/enchurados/chapurados/chapparado/churrascos"` -> `"champurrado(s)"` (jamás toca `"pulgadas"`)
 */
export function normalizeAsrOrderPhrases(raw: string): string {
  return String(raw || '')
    .replace(/^[.,!?;:…\-—~*\s]+/, '')
    .replace(
      /\b(un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|quince|veinte|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty)\s+\1\b/gi,
      '$1'
    )
    .replace(/\b(de\s+(?:carne\s+)?)asado\b/gi, '$1asada')
    .replace(/\bcarnitasada\b/gi, 'carne asada')
    .replace(/\bcarnitas\s+(?:a\s+la|ala|on\s+the|in\s+the|de\s+la)\b/gi, 'carne asada')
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
    .replace(/\b(?:chapuz[oó]nes|chocolatados|champi[ñn]ones|achurados|enchurados|chapurados|chapparados|chaporrados|churrascos|chalupas)\b/gi, 'champurrados')
    .replace(/\b(?:chapuz[oó]n|chocolatado|champi[ñn][oó]n|achurado|enchurado|chapurado|chapparado|chaporrado|churrasco|chalupa)\b/gi, 'champurrado')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/**
 * Respuestas instantáneas (`0 ms`, `< 95` chars, inmunes al filtro anti-ruido) para el Top 15 de productos
 * que piden clientes reales en #6 LA Central (4,387 audios HME) y Tacos Gavilan NO maneja, ofreciendo nuestra alternativa real.
 */
function matchUnavailableNonMenuFast(customerText: string, lang: KoreLang): string | null {
  const norm = normalizeKoreText(customerText)
  if (!norm) return null
  const isEn = lang === 'en'
  const hasRealCoreMenuWord =
    /\b(?:tacos?|quesadillas?|mulitas?|sopes?|tortas?|nachos?|platos?|champurrados?|horchatas?|jamaicas?|tamarindos?|pinas?|cokes?|cocas?|sprites?|fantas?|lemonades?|flans?|cheesecakes?)\b/i.test(
      norm
    )

  // 1) "sopa de <carne>" -> confirmar sope
  const sopaMeat = /\bsopas?\s+de\s+(asada|carne\s+asada|pastor|al\s+pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/i.exec(norm)
  if (sopaMeat) {
    const m = sopaMeat[1]
    return isEn
      ? `Sorry, we don't carry soup — did you mean a ${m} sope?`
      : `Disculpe, no manejamos sopa — ¿se refiere a un sope de ${m}?`
  }

  // 2) "asada fries" / "papas fritas" / "french fries" -> ofrecer Super Nachos
  if (/\b(?:asada\s+fries|carne\s+asada\s+fries|papas\s+fritas|french\s+fries|orden\s+de\s+papas)\b/i.test(norm)) {
    return isEn
      ? "Sorry, we don't carry fries, but we have Super Nachos with carne asada. Would you like those?"
      : 'Disculpe, no manejamos papas fritas, pero tenemos Super Nachos de asada. ¿Le gustaría unos?'
  }

  // 3) "california burrito"
  if (/\bcalifornia\s+burritos?\b/i.test(norm)) {
    return isEn
      ? "Sorry, we don't have California burritos, but we have Regular or Super burritos. Would you like one?"
      : 'Disculpe, no manejamos California burrito, pero tenemos burritos Regular o Super. ¿Le gustaría uno?'
  }

  if (hasRealCoreMenuWord) return null

  // 4) "elote(s)" (09:32 AM: puede ser elote literal o mishear de "el plato")
  if (/\belotes?\b/i.test(norm)) {
    return isEn
      ? "Sorry, we don't carry elote — or did you mean a plato? We have tacos, burritos, and plates."
      : 'Disculpe, no manejamos elote — ¿o se refería a un plato? Tenemos tacos, burritos y platos.'
  }

  // 5) "atole" -> ofrecer Champurrado
  if (/\batoles?\b/i.test(norm)) {
    return isEn
      ? "Sorry, we don't carry atole, but we have hot Champurrado. Would you like one?"
      : 'Disculpe, no manejamos atole, pero tenemos Champurrado bien calientito. ¿Le gustaría uno?'
  }

  // 6) Sodas que no manejamos (Pepsi, Dr Pepper, Mountain Dew, Root Beer, 7Up)
  const sodaHit = /\b(pepsi|dr\.?\s*pepper|doctor\s+pepper|mountain\s+dew|mtn\s+dew|root\s+beer|mr\.?\s*pibb|7\s*up)\b/i.exec(norm)
  if (sodaHit) {
    const label = sodaHit[1].replace(/\s+/g, ' ').replace(/^./, (c) => c.toUpperCase())
    return isEn
      ? `Sorry, we don't carry ${label}. We have Coke, Diet Coke, Coke Zero, Sprite, Fanta, Lemonade, and Aguas Frescas.`
      : `Disculpe, no manejamos ${label}. Tenemos Coca-Cola, Diet Coke, Coke Zero, Sprite, Fanta, Limonada y Aguas Frescas.`
  }

  // 7) Tés saborizados (Raspberry Tea, Fuze Tea, Sweet Tea, Peach Tea)
  if (/\b(?:raspberry\s+(?:iced\s+)?tea|fuze\s+tea|sweet\s+tea|peach\s+tea|green\s+tea)\b/i.test(norm)) {
    return isEn
      ? 'We only carry regular Iced Tea, plus Lemonade and Aguas Frescas. Would you like an Iced Tea?'
      : 'Solo manejamos Iced Tea regular, además de Limonada y Aguas Frescas. ¿Le gustaría un Iced Tea?'
  }

  // 8) Antojitos/platillos/bebidas que no vendemos (Tamales, Churros, Menudo, Pozole, Gorditas, Ensaladas, Decaf, Cerveza)
  // Fix v1.5.7 (20:56 PT): "Sin ensalada" / "No salad" es exclusión de guarnición en un Plato, JAMÁS platillo no disponible!
  const miscHit = /\b(tamales?|churros?|menudo|pozole|gorditas?|ensaladas?|salads?|descafeinado|decaf|cervezas?|beers?|arroz\s+con\s+leche)\b/i.exec(
    norm
  )
  if (miscHit && !(/^(?:ensaladas?|salads?)$/i.test(miscHit[1]) && /\b(?:sin|no|without|menos)\s+(?:la\s+|the\s+)?(?:ensaladas?|salads?)\b/i.test(norm))) {
    const label = miscHit[1].toLowerCase()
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

/** Top SKUs sencillos que usan acuse canónico ('Muy bien' / 'Got it') para multiplicar 4× el hit-rate del caché 1 ms RAM/NVMe. */
const CANONICAL_ACK_TOP_SKU_RE =
  /^(?:champurrado|taco\s+asada|burrito\s+asada|super\s+burrito\s+asada|torta\s+asada|(?:medium|large)\s+(?:horchata|jamaica|coke))$/i

/** Extrae preferencias de hielo evaluando `poco/light/easy` ANTES de `sin/no` (Orden #714). */
export function extractIceNote(text: string): string | null {
  const norm = normalizeKoreText(text)
  if (!norm) return null
  if (
    /\b(?:poco|poquito|poquita|pocos|un\s+poco\s+de|no\s+mucho|menos|light|easy|little|less)\s+(?:de\s+)?(?:hielo|ice)\b/i.test(
      norm
    ) ||
    /\b(?:hielo|ice)\s+(?:poco|poquito|light|easy)\b/i.test(norm)
  ) {
    return 'Poco hielo'
  }
  if (/\b(?:hielo\s+aparte|ice\s+on\s+the\s+side|hielo\s+al\s+lado)\b/i.test(norm)) {
    return 'Hielo aparte'
  }
  if (/\b(?:sin|no|without|cero|zero|nada\s+de)\s+(?:hielo|ice)\b/i.test(norm)) {
    return 'Sin hielo'
  }
  if (/\b(?:extra|mucho|mas|more|plenty\s+of)\s+(?:hielo|ice)\b/i.test(norm)) {
    return 'Extra hielo'
  }
  return null
}

function appendNoteUnique(existingNotes: unknown, extraNote: string | null): string {
  const base = typeof existingNotes === 'string' ? existingNotes.trim() : ''
  const extra = (extraNote || '').trim()
  if (!extra) return base
  if (!base) return extra
  if (normalizeKoreText(base).includes(normalizeKoreText(extra))) return base
  return `${base}, ${extra}`
}

function getTierFamily(itemName: string): 'burrito' | 'quesadilla' | 'mulita' | null {
  const n = normalizeKoreText(itemName)
  if (!n || /\b(?:breakfast|huevos?|chilaquiles|side|taco|torta|sope|nachos?|plato)\b/i.test(n)) return null
  if (/\bburritos?\b/i.test(n)) return 'burrito'
  if (/\bquesadillas?\b/i.test(n)) return 'quesadilla'
  if (/\bmulitas?\b/i.test(n)) return 'mulita'
  return null
}

const ALREADY_HAS_CHEESE_ITEM_RE =
  /\b(?:beans?\s+(?:and\s+|&\s+)?cheese|cheese\s+(?:and\s+|&\s+)?rice|bean\s+rice\s+and\s+cheese|super\s+burrito|quesadilla|mulita|super\s+nachos?)\b/i
const EXPLICIT_EXTRA_CHEESE_RE = /\b(?:extra|doble|double|more|m[aá]s)\s+(?:jack\s+)?(?:cheese|queso)\b/i
const EXPLICIT_EXTRA_CREAM_RE = /\b(?:extra|doble|double|more|m[aá]s)\s+(?:sour\s*cream|crema)\b/i
const EXPLICIT_EXTRA_GUAC_RE = /\b(?:extra|doble|double|more|m[aá]s)\s+(?:guacamole|guac|aguacate|avocado)\b/i

/** Evita cobrar extras duplicados (`Jack Cheese`, `Sour Cream`, `Guacamole`) en platillos que ya los incluyen según `recipeMeta`. */
function stripRedundantCheeseModifier(
  itemName: string,
  modifiers: string[],
  customerText: string,
  menuItem?: KoreMenuItem | null
): string[] {
  const inc = menuItem?.recipeMeta?.included
  const hasAnyIncludedCheese = Boolean(
    inc?.jackCheese || inc?.quesoFresco || inc?.cotija || inc?.nachoCheese || ALREADY_HAS_CHEESE_ITEM_RE.test(normalizeKoreText(itemName))
  )
  const hasIncludedCream = Boolean(inc?.sourCream)
  const hasIncludedGuac = Boolean(inc?.guacamole)
  if (!hasAnyIncludedCheese && !hasIncludedCream && !hasIncludedGuac) return modifiers

  const wantsExtraCheese = EXPLICIT_EXTRA_CHEESE_RE.test(customerText)
  const wantsExtraCream = EXPLICIT_EXTRA_CREAM_RE.test(customerText)
  const wantsExtraGuac = EXPLICIT_EXTRA_GUAC_RE.test(customerText)
  const explicitJackCheeseInTurn = /\b(?:jack|monterey|derretido|melted)\b/i.test(customerText)
  const explicitQuesoFrescoInTurn = /\b(?:queso\s+fresco|fresh\s+cheese)\b/i.test(customerText)
  const isSopeItem = /\bsopes?\b/i.test(normalizeKoreText(itemName))

  return modifiers.filter((m) => {
    const nm = normalizeKoreText(m)
    if (isSopeItem && (nm === 'queso fresco' || nm === 'con queso fresco') && !explicitQuesoFrescoInTurn) {
      return false
    }
    if (
      hasAnyIncludedCheese &&
      !wantsExtraCheese &&
      (nm === 'jack cheese' || nm === 'cheese' || nm === 'queso' || nm === 'queso jack')
    ) {
      // En Tortas/Sopes que ya incluyen queso fresco/cotija, SOLO cobrar Jack Cheese (+$1.99)
      // cuando el cliente pide explícitamente "jack" / "derretido" / "extra queso" (NUNCA por "con queso" genérico, #25!).
      if (inc && !inc.jackCheese && explicitJackCheeseInTurn && !ALREADY_HAS_CHEESE_ITEM_RE.test(normalizeKoreText(itemName))) {
        return true
      }
      return false
    }
    if (hasIncludedCream && !wantsExtraCream && (nm === 'sour cream' || nm === 'crema')) return false
    if (hasIncludedGuac && !wantsExtraGuac && (nm === 'guacamole' || nm === 'guac')) return false
    return true
  })
}

const DISH_OR_DRINK_NOUN_RE =
  /\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|nachos?|platos?|plates?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|cocas?|cokes?|sprites?|fantas?|lemonades?|iced\s*teas?|teas?|aguas?|waters?|sodas?|drinks?|champurrados?|caf[eé]s?|cafes?|coffees?|flans?|cheesecakes?|chips|fries|otro|otra|another|more|m[aá]s)\b/i
const MODIFIER_FOLLOWUP_SIGNAL_RE =
  /\b(?:salsa|sauce|onions?|cebollas?|cebollitas?|cilantro|crema|sour\s*cream|cheese|queso|guacamole|guac|aguacate|avocado|inside|adentro|on\s+the\s+side|aparte|side|limes?|limon(?:es)?|jalape[ñn]os?|carrots?|zanahorias?|chiles?|tomate|tomato|lechuga|lettuce|mayo|mayonesa|hielo|ice|dorad[ao]s?|grill(?:ed)?|toast(?:ed)?|preparad[oa]s?|sin\s+grasa|no\s+grasa|extra\s+carne|doble\s+carne|double\s+meat|frijol(?:es)?\s+de\s+(?:la\s+)?olla|sin\s+\w+|no\s+\w+|without\s+\w+|extra\s+\w+)\b/i

/** Detecta turnos que SOLO agregan/ajustan modificadores al último platillo (ej. "onions and cilantro inside, please.", "avocado.", "y cebolla asada"). */
export function isModifierOnlyTurn(customerText: string): boolean {
  const norm = normalizeKoreText(customerText)
  if (!norm) return false
  if (/\b(?:side\s+(?:of|de)|orden\s+de|un\s+side|una\s+orden|un\s+guacamole|una\s+guacamole)\b/i.test(norm)) return false
  if (DISH_OR_DRINK_NOUN_RE.test(norm)) return false
  return MODIFIER_FOLLOWUP_SIGNAL_RE.test(norm)
}

const CANONICAL_MEAT_LABEL: Record<string, string> = {
  asada: 'Asada',
  'carne asada': 'Asada',
  steak: 'Asada',
  pastor: 'Pastor',
  'al pastor': 'Pastor',
  pollo: 'Pollo',
  chicken: 'Pollo',
  cabeza: 'Cabeza',
  lengua: 'Lengua',
  buche: 'Buche',
  chorizo: 'Chorizo',
  carnitas: 'Carnitas',
}

/** Extrae las carnes canónicas presentes en un texto o nombre de platillo (ej. "chicken burrito" -> ["Pollo"]). */
function extractCanonicalMeats(raw: string): string[] {
  const norm = normalizeKoreText(raw)
  if (!norm) return []
  const found: string[] = []
  for (const [k, label] of Object.entries(CANONICAL_MEAT_LABEL)) {
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`\\b${escaped}\\b`, 'i').test(norm) && !found.includes(label)) {
      found.push(label)
    }
  }
  return found
}

/**
 * Normaliza nombres de bebidas con tamaño en español/Spanglish ("Coca mediana" -> "Medium Coke",
 * "agua de piña regular" -> "Medium Piña").
 * REGLA CRÍTICA: "regular" cuenta como Medium SOLO en bebidas no-cola (aguas frescas, Sprite, Fanta, Lemonade, Iced Tea)
 * o cuando `allowColaRegular: true` (respuesta explícita a "¿mediana o grande?"). En Turno 1, "Coca regular"
 * significa Coca normal (no de dieta) y DEBE seguir preguntando tamaño!
 */
export function normalizeDrinkItemName(rawName: string, opts?: { allowColaRegular?: boolean }): string {
  const s = String(rawName || '').trim()
  if (!s) return s
  const norm = normalizeKoreText(s)
  // Nunca tocar bebidas de tamaño único o cajas/galones
  if (/\b(?:mexican\s+coke|jarritos?|bottled\s+water|champurrado|olla|box|caja|gallon|galon|coffee|cafe)\b/i.test(norm)) {
    return s
  }
  const hasMed = /\b(?:mediana?s?|medium|med|22\s*oz)\b/i.test(norm)
  const hasLg = /\b(?:grandes?|large|lg|32\s*oz)\b/i.test(norm)
  const hasRegular = /\b(?:regular|normal)\b/i.test(norm)
  const isColaFlavor = /\b(?:coca(?:\s*cola)?s?|cokes?)\b/i.test(norm)
  const wantsMed = hasMed || (hasRegular && (!isColaFlavor || Boolean(opts?.allowColaRegular)))
  if (wantsMed === hasLg) return s
  const prefix = hasLg ? 'Large' : 'Medium'

  const flavorMap: ReadonlyArray<{ re: RegExp; canonical: string }> = [
    { re: /\bhorchatas?\b/i, canonical: 'Horchata' },
    { re: /\bjamaicas?\b/i, canonical: 'Jamaica' },
    { re: /\btamarindos?\b/i, canonical: 'Tamarindo' },
    { re: /\b(?:pinas?|pineapple)\b/i, canonical: 'Piña' },
    { re: /\b(?:coca\s*zero|coke\s*zero)\b/i, canonical: 'Coke Zero' },
    { re: /\b(?:diet\s*coke|coca\s+(?:de\s+)?dieta|coca\s+light)\b/i, canonical: 'Diet Coke' },
    { re: /\b(?:coca(?:\s*cola)?s?|cokes?)\b/i, canonical: 'Coke' },
    { re: /\bsprites?\b/i, canonical: 'Sprite' },
    { re: /\b(?:lemonades?|limonadas?)\b/i, canonical: 'Lemonade' },
    { re: /\b(?:iced\s*teas?|te\s+helado)\b/i, canonical: 'Iced Tea' },
    { re: /\b(?:strawberry\s*fanta|fanta\s+(?:de\s+)?fresa)\b/i, canonical: 'Strawberry Fanta' },
    { re: /\b(?:orange\s*fanta|fanta\s+(?:de\s+)?naranja|fantas?)\b/i, canonical: 'Orange Fanta' },
  ]
  for (const f of flavorMap) {
    if (f.re.test(norm)) {
      return `${prefix} ${f.canonical}`
    }
  }
  return s
}

/** Auto-expande "chicken taco plate" / "taco plate de asada" -> item_name="Taco Plate", modifiers=["3x Taco Pollo"]. */
function normalizeTacoPlateItemArgs(args: Record<string, unknown>, customerText = ''): void {
  const raw = String(args.item_name || args.name || '').trim()
  if (!/taco\s+plate/i.test(raw)) return
  const existingMods = Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
  const alreadyHasTacoMod = existingMods.some((m) => /\btaco\b/i.test(m))
  args.item_name = 'Taco Plate'
  if (alreadyHasTacoMod) return

  const sources = [normalizeKoreText(raw)]
  if (customerText) {
    // Extraer solo la cláusula cercana a "taco plate" del turno del cliente (ej. "chicken taco plate" o "taco plate de asada")
    const clauseMatch =
      /(?:[a-z]+\s+){0,2}taco\s+plates?(?:\s+(?:de|with|of)\s+[a-z]+(?:\s+[a-z]+)?)?/i.exec(
        normalizeKoreText(customerText)
      )
    if (clauseMatch) sources.push(clauseMatch[0])
  }

  for (const src of sources) {
    for (const [k, label] of Object.entries(CANONICAL_MEAT_LABEL)) {
      const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(src)) {
        args.modifiers = mergeModifiersUnique(existingMods, [`3x Taco ${label}`])
        return
      }
    }
  }
}

/**
 * Infiere el tier (Regular vs Super) cuando el cliente enumera explícitamente la receta de un burrito
 * (ej. "rice, beans, cheese, green salsa" sin guacamole ni crema -> Regular + Jack Cheese) para evitar
 * bucles infinitos preguntando "Regular or Super?".
 */
function inferBurritoTierFromRecipe(
  itemName: string,
  modifiers: string[],
  customerText: string,
  prevTierAskCount: number
): { tier: 'regular' | 'super' | null; extraMods: string[] } {
  const normName = normalizeKoreText(itemName)
  if (!/\bburrito\b/i.test(normName) || /\b(?:huevos?|breakfast|meat\s+only)\b/i.test(normName)) {
    return { tier: null, extraMods: [] }
  }
  const alreadyHasCheese = ALREADY_HAS_CHEESE_ITEM_RE.test(normName)
  const combined = normalizeKoreText(`${customerText} ${modifiers.join(' ')}`)
  const asksGuac = /\b(?:guacamole|guac|aguacate|avocado)\b/i.test(combined) && !/\b(?:no|sin|without)\s+(?:guacamole|guac|aguacate|avocado)\b/i.test(combined)
  const asksCream = /\b(?:sour\s*cream|crema)\b/i.test(combined) && !/\b(?:no|sin|without)\s+(?:sour\s*cream|crema)\b/i.test(combined)
  const asksCheese = /\b(?:cheese|queso)\b/i.test(combined) && !/\b(?:no|sin|without)\s+(?:cheese|queso)\b/i.test(combined)

  if (asksGuac && asksCream) {
    return { tier: 'super', extraMods: [] }
  }

  const mentionsRice = /\b(?:rice|arroz)\b/i.test(combined)
  const mentionsBeans = /\b(?:beans?|frijol(?:es)?)\b/i.test(combined)
  const mentionsSalsaOrCond = /\b(?:salsa|onions?|cebolla|cilantro)\b/i.test(combined)
  const explicitFillingCount =
    (mentionsRice ? 1 : 0) + (mentionsBeans ? 1 : 0) + (asksCheese ? 1 : 0) + (mentionsSalsaOrCond ? 1 : 0)

  const isMeatlessBurrito =
    /\b(?:rice\s*\/?\s*beans?|beans?\s*\/?\s*(?:cheese\s*\/?\s*)?rice|beans?\s*\/?\s*cheese|vegetariano|veggie)\b/i.test(
      normName
    ) && !/\b(?:asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/i.test(normName)
  const askedSuperExplicit = /\b(?:super|supreme|suprem[ao])\b/i.test(combined)

  // Orden #724: burrito sin carne (o >=2 ingredientes explícitos) + SOLO 1 extra pagado (crema O guac, NO ambos y NO super)
  // Ej. "arroz, frijol, queso y crema" -> Burrito Beans/Cheese/Rice ($6.59) + Sour Cream ($1.99) = $8.58 (ahorra $0.91 vs Super $9.49)
  if (!askedSuperExplicit && (isMeatlessBurrito || explicitFillingCount >= 2) && asksCream !== asksGuac) {
    const extraMods: string[] = []
    if (asksCheese && !alreadyHasCheese) extraMods.push('Jack Cheese')
    extraMods.push(asksCream ? 'Sour Cream' : 'Guacamole')
    return { tier: 'regular', extraMods }
  }

  // Si enumeró >=2 ingredientes propios de Regular (o es burrito sin carne) sin pedir guacamole ni crema -> Regular
  if (!askedSuperExplicit && !asksGuac && !asksCream && (isMeatlessBurrito || explicitFillingCount >= 2)) {
    return { tier: 'regular', extraMods: asksCheese && !alreadyHasCheese ? ['Jack Cheese'] : [] }
  }

  // Si YA preguntamos Regular o Super antes y el cliente contestó confirmando modificaciones ("no beans and everything else") -> Regular
  if (
    prevTierAskCount >= 1 &&
    !asksGuac &&
    !asksCream &&
    /\b(?:no\s+beans|sin\s+frijol|no\s+rice|sin\s+arroz|everything\s+else|beans\s+and\s+everything|todo\s+lo\s+demas)\b/i.test(combined)
  ) {
    return { tier: 'regular', extraMods: asksCheese && !alreadyHasCheese ? ['Jack Cheese'] : [] }
  }

  return { tier: null, extraMods: [] }
}

/** Detecta si una respuesta a aclaración trae otros platillos/bebidas (incluyendo plurales ES/EN) -> delegar al LLM. */
const EXTRA_ITEM_IN_REPLY_RE =
  /\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|nachos?|platos?|taco\s+plates?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|cocas?|cokes?|sprites?|fantas?|lemonades?|iced\s+teas?|teas?|aguas?|waters?|sodas?|drinks?|champurrados?|caf[eé]s?|cafes?|coffees?|flans?|cheesecakes?|frijoles?|frijol|arroz|rice|beans|chips|fries)\b/i

/** Detecta otros platillos/bebidas excluyendo ingredientes de relleno (frijol/arroz) para respuestas de `pending.kind === 'meat'`. */
const EXTRA_DISH_ONLY_RE =
  /\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|nachos?|platos?|taco\s+plates?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|cocas?|cokes?|sprites?|fantas?|lemonades?|iced\s+teas?|teas?|aguas?|waters?|sodas?|drinks?|champurrados?|caf[eé]s?|cafes?|coffees?|flans?|cheesecakes?|chips|fries)\b/i

/** Detecta si una respuesta de tier incluye modificadores/exclusiones/salsas/empaque -> delegar al LLM para no perderlos. */
const MODIFIER_IN_REPLY_RE =
  /\b(?:sin|con|without|extra|solo|only|aparte|on\s+the\s+side|side|crema|sour\s+cream|queso|cheese|guacamole|guac|cebolla|onions?|cilantro|salsa|chile|jalape[ñn]os?|carrots?|zanahorias?|lechuga|lettuce|tomate|tomato(?:es)?|mayonesa|mayo|aguacate|avocado|frijol(?:es)?|beans|arroz|rice|harina|flour|ma[ií]z|corn|dorad[ao]|tostad[ao]|aluminio|partid[ao]|mitad|half|separad[ao]s?|no\s+(?:crema|sour\s+cream|queso|cheese|guacamole|guac|cebolla|onion|cilantro|salsa|chile|lechuga|lettuce|tomate|tomato|frijol|beans|arroz|rice|mayo|mayonesa|grasa|hielo|ice))\b/i

const REJECT_PENDING_RE =
  /^(?:(?:no|nope|nah|actually|mejor\s+no|never\s*mind|olv[ií]dalo|ninguno|ninguna|nada|skip\s+it|forget\s+it)\s*,?\s*)+[.!?]*$/i

const CONFIRM_YES_RE = /^(?:si|yes|yeah|yep|yup|correcto|correct|aja|exacto|claro|of\s+course|yes\s+please|si\s+por\s+favor)\b/i

const PENDING_TTL_MS = 90_000
const KNOWLEDGE_REFRESH_TTL_MS = 5 * 60 * 1000

/** Rotación formal estricta en español (PROHIBIDO "Listo", "Listos", "Sale", "Entendido", "Ok"). */
const SPANISH_ACKS = ['Muy bien', 'Perfecto', 'Claro', 'Con gusto', 'Anotado'] as const
const ENGLISH_ACKS = ['Got it', 'Perfect', 'Sounds good', 'Sure thing'] as const

const COLD_DRINK_LINE_RE =
  /\b(?:horchata|jamaica|tamarindo|pi[ñn]a|pina|coke|coca|sprite|fanta|lemonade|iced\s*tea|soda)\b/i
const ANY_DRINK_LINE_RE =
  /\b(?:horchata|jamaica|tamarindo|pi[ñn]a|pina|coke|coca|sprite|fanta|lemonade|iced\s*tea|water|agua|champurrado|coffee|caf[eé]|jarritos?|soda|drink)\b/i
const CUSTOMER_QUESTION_RE =
  /\b(?:cu[aá]nto|precio|precios|price|prices|cost|costs|cuesta|cuestan|vale|valen|salen?|how\s+much|qu[eé]\s+(?:lleva|llevan|trae|traen|tiene|tienen|hay|incluye|contiene|es)|qu[eé]\s+(?:es\s+lo\s+que\s+)?(?:le\s+)?(?:ponen|echan)|what'?s\s+(?:in|on)|what\s+(?:is|comes|goes|do\s+you\s+put)\s+(?:in|on)|what\s+is|comes?\s+with|includes?|tienen|do\s+you\s+have|horario|horarios|hours|schedule|open|opens|opening|close|closes|closing|abr(?:e|en|ir|ieron)|cierr(?:a|an|ar)|abiert[oa]s?|cerrad[oa]s?|comedor|dining\s+room|festiv\w*|feriad\w*|holidays?|navidad|nochebuena|christmas|eve|a[ñn]o\s+nuevo|fin\s+de\s+a[ñn]o|new\s+year'?s?|thanksgiving|acci[oó]n\s+de\s+gracias|black\s+friday|viernes\s+santo|good\s+friday|cinco\s+de\s+mayo|easter|pascua|4\s+de\s+julio|july\s+4|labor\s+day|taco\s*tuesday|tuesday|martes|especial(?:es)?|specials?|promoci[oó]n(?:es)?|promos?|descuent\w*|discounts?|ma[ñn]ana|tomorrow|lunes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|monday|wednesday|thursday|friday|saturday|sunday|ebt|calfresh|card|cash|efectivo|tarjeta|gluten|vegan|vegetarian|alerg|allerg|ubicaci[oó]n|address|direcci[oó]n|ba[ñn]o|restroom|catering|party\s+tray|charola|paquete|diferencia|difference)\b/i

const EXPLICIT_MODIFIER_RULES: ReadonlyArray<{ re: RegExp; mod: string }> = [
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:sour\s*cream|crema)\b/gi, mod: 'No Sour Cream' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:queso|cheese)\b/gi, mod: 'No Cheese' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:guacamole|guac|aguacate|avocado)\b/gi, mod: 'No Guacamole' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:arroz|rice)\b/gi, mod: 'No Rice' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:frijol(?:es)?|beans?)\b/gi, mod: 'No Beans' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:cebollas?|onions?)\b/gi, mod: 'No Onions' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:cilantro)\b/gi, mod: 'No Cilantro' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:tomates?|jitomates?|tomato(?:es)?)\b/gi, mod: 'No Tomato' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:mayonesa|mayo|mayonnaise)\b/gi, mod: 'No Mayo' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:lechuga|lettuce)\b/gi, mod: 'No Lettuce' },
  { re: /\b(?:(?:con|with)\s+)?(?:salsa\s+verde|green\s+(?:salsa|sauce))\b/gi, mod: 'Salsa Verde' },
  { re: /\b(?:(?:con|with)\s+)?(?:salsa\s+roja|red\s+(?:salsa|sauce))\b/gi, mod: 'Salsa Roja' },
  { re: /\b(?:(?:con|with)\s+)?(?:onions?\s*(?:and|&|y|,)\s*cilantro|cebollas?\s*(?:y|e|&|,)\s*cilantro)\b/gi, mod: 'Onions & Cilantro' },
]

/**
 * Extrae modificadores explícitos (exclusiones "sin crema/no sour cream", salsas verde/roja, cebolla y cilantro) de texto libre.
 * Devuelve también el residuo no consumido para saber si hubo otros modificadores complejos que ameriten LLM.
 */
function extractExplicitModifiers(text: string): { mods: string[]; remaining: string } {
  const mods: string[] = []
  let work = normalizeKoreText(text)
  // Quitar primero negaciones explícitas para no agregarlas como positivas
  const negGreenSalsa = /\b(?:sin|no|without)\s+(?:salsa\s+verde|green\s+(?:salsa|sauce))\b/i.test(work)
  const negRedSalsa = /\b(?:sin|no|without)\s+(?:salsa\s+roja|red\s+(?:salsa|sauce))\b/i.test(work)
  const negOnionsCilantro = /\b(?:sin|no|without)\s+(?:(?:onions?|cebollas?)(?:\s*(?:and|&|y|,)\s*cilantro)?|cilantro)\b/i.test(work)

  for (const rule of EXPLICIT_MODIFIER_RULES) {
    if (rule.mod === 'Salsa Verde' && negGreenSalsa) continue
    if (rule.mod === 'Salsa Roja' && negRedSalsa) continue
    if (rule.mod === 'Onions & Cilantro' && negOnionsCilantro) continue
    rule.re.lastIndex = 0
    if (rule.re.test(work)) {
      if (!mods.includes(rule.mod)) mods.push(rule.mod)
      rule.re.lastIndex = 0
      work = work.replace(rule.re, ' ')
    }
  }

  const remaining = work
    .replace(
      /\b(?:no|not|sin|ni)?\s*(?:super|supreme|supremo|suprema|grande|large|regular|normal|sencill[ao]|chico|chica|pequen[ao]|small)\b/gi,
      ' '
    )
    .replace(/\b(?:y|e|and|con|with|pero|but|el|la|lo|los|las|un|una|por\s+favor|please|gracias|thanks|si|yes|yeah|make\s+it|hazlo|ponlo|ponle|que\s+sea)\b/gi, ' ')
    .replace(/[^a-z0-9]+/gi, ' ')
    .trim()

  return { mods, remaining }
}

function mergeModifiersUnique(existing: unknown, extras: string[]): string[] {
  const out: string[] = Array.isArray(existing) ? existing.map(String).filter((s) => s.trim().length > 0) : []
  const seen = new Set(out.map((s) => normalizeKoreText(s)))
  for (const m of extras) {
    const k = normalizeKoreText(m)
    if (!seen.has(k)) {
      seen.add(k)
      out.push(m)
    }
  }
  return out
}

/** Señal explícita de "Meat Only Burrito" ("only the meat", "just meat", "pura carne", "solo la carne", #34 Toast #1312). */
const MEAT_ONLY_BURRITO_CUE_RE =
  /\b(?:(?:only|just|all|solo|solamente|pur[oa]|nom[aá]s|nada\s+m[aá]s)\s+(?:the\s+|la\s+)?(?:meat|carne|pollo|chicken|asada|pastor|carnitas|cabeza|lengua|buche|chorizo)|meat\s+only)\b/i

/** Introducción de recapitulación de carrito existente ("O sea, un burrito... y dos tacos... y dos champurrados", #27 Toast #1207). */
const RECAP_TURN_INTRO_RE =
  /^(?:(?:s[ií]|si|yes|yeah|eh|uh|um|bueno|pues)\s*[,!.?]*\s*)?(?:o\s+sea|entonces\s+(?:son|ser[ií]an|es)|en\s+total(?:\s+son)?|so\s+that'?s|that'?s\s+gonna\s+be|altogether)\b/i

/** Palabras explícitamente aditivas (distinguen "otros dos tacos" de una corrección inmediata "dame dos champurrados"). */
const ADDITIVE_QTY_CUE_RE =
  /\b(?:otr[oa]s?|m[aá]s|more|another|also|tambi[eé]n|adem[aá]s|plus|add|agrega|agr[eé]gale)\b/i

const RECAP_DONE_CUE_RE =
  /\b(?:es\s+todo|ser[ií]a\s+todo|ya\s+es\s+todo|nada\s+m[aá]s|solamente|eso\s+es\s+todo|that'?s\s+(?:it|all)|nothing\s+else|all\s+set)\b/i

const PAID_ADDON_MOD_RE = /^(?:double\s+(?:meat|carne)|jack\s+cheese|guacamole|sour\s+cream)$/i
const EXPLICIT_MULTI_ADDON_RE =
  /\b(?:triple|dos\s+porciones|two\s+(?:orders|sides|portions)|2\s*x|otra\s+porci[oó]n|otro\s+extra|m[aá]s\s+extra)\b/i

/** Extrae una cantidad explícita (2..999) junto al sustantivo del platillo (acotada a `targetDishName` si se pasa, evitando robar cantidades de otro ítem en turnos multi-ítem como "Una mulita de asada y dos tacos de asada" — Fix Orden #816!). */
function extractExplicitQuantityNearDish(customerText: string, targetDishName?: string): number {
  const norm = normalizeKoreText(customerText)
  const qtyNumPat =
    '\\d+|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|veinte|veinticinco|treinta|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty'
  const modAdjPat = '(?:(?:super|regular|meat\\s+only|medium|large|mediana?s?|grandes?)\\s+){0,2}'
  let targetNounPat: string | null = null
  if (targetDishName) {
    const td = normalizeKoreText(targetDishName)
    if (/\btaco\s+plate\b/.test(td)) targetNounPat = 'taco\\s+plates?|platos?\\s+de\\s+(?:tres\\s+|3\\s+)?tacos?'
    else if (/\bmulita\b/.test(td)) targetNounPat = 'mulitas?'
    else if (/\bquesadilla\b/.test(td)) targetNounPat = 'quesadillas?'
    else if (/\bburrito\b/.test(td)) targetNounPat = 'burritos?'
    else if (/\btorta\b/.test(td)) targetNounPat = 'tortas?'
    else if (/\bsope\b/.test(td)) targetNounPat = 'sopes?'
    else if (/\bnachos?\b/.test(td)) targetNounPat = 'nachos?'
    else if (/\bplato\b/.test(td)) targetNounPat = 'platos?|plates?'
    else if (/\btaco\b/.test(td)) targetNounPat = 'tacos?|taquitos?'
    else if (/\bflan\b/.test(td)) targetNounPat = 'flans?|flanes?'
    else if (/\bcheesecake\b/.test(td)) targetNounPat = 'cheesecakes?'
    else if (/\bhorchata\b/.test(td)) targetNounPat = 'horchatas?'
    else if (/\bjamaica\b/.test(td)) targetNounPat = 'jamaicas?'
    else if (/\btamarindo\b/.test(td)) targetNounPat = 'tamarindos?'
    else if (/\bpina\b/.test(td)) targetNounPat = 'pinas?|pineapples?'
    else if (/\b(?:coke|coca)\b/.test(td)) targetNounPat = 'cocas?|cokes?'
    else if (/\bsprite\b/.test(td)) targetNounPat = 'sprites?'
    else if (/\bfanta\b/.test(td)) targetNounPat = 'fantas?'
    else if (/\blemonade\b/.test(td)) targetNounPat = 'lemonades?|limonadas?'
    else if (/\biced\s*tea\b/.test(td)) targetNounPat = 'iced\\s*teas?|te\\s+helados?'
    else if (/\bchampurrado\b/.test(td)) targetNounPat = 'champurrados?'
    else if (/\b(?:coffee|cafe)\b/.test(td)) targetNounPat = 'cafes?|coffees?'
    else if (/\bagua\b/.test(td)) targetNounPat = 'aguas?(?:\\s+frescas?)?'
  }
  if (targetNounPat) {
    // Si este platillo específico tiene cantidad explícita >= 2 ("dos mulitas"), devolverla
    const targetedRe = new RegExp(`\\b(${qtyNumPat})\\s+${modAdjPat}(?:${targetNounPat})\\b`, 'i')
    const mt = targetedRe.exec(norm)
    if (mt) {
      const raw = mt[1].toLowerCase()
      const parsed = NUMBER_WORD_MAP[raw] ?? Number.parseInt(raw, 10)
      return Number.isFinite(parsed) && parsed >= 2 && parsed <= 999 ? parsed : 1
    }
    // Si el platillo específico fue pedido en singular ("una mulita de asada y dos tacos de asada") o no tiene número >=2 propio, JAMÁS robar el número de otro platillo!
    return 1
  }
  const genericRe = new RegExp(
    `\\b(${qtyNumPat})\\s+${modAdjPat}(?:tacos?|taquitos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|nachos?|platos?|taco\\s+plates?|horchatas?|jamaicas?|tamarindos?|pinas?|cocas?|cokes?|sprites?|fantas?|lemonades?|iced\\s*teas?|aguas?|champurrados?|cafes?|coffees?|flans?|cheesecakes?)\\b`,
    'i'
  )
  const m = genericRe.exec(norm)
  if (!m) return 1
  const raw = m[1].toLowerCase()
  const parsed = NUMBER_WORD_MAP[raw] ?? Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 2 && parsed <= 999 ? parsed : 1
}

/**
 * Rescate determinista v1.4.4 de TODOS los modificadores explícitos (exclusiones, add-ons pagados, preparación Toast $0.00 y cortesías)
 * mencionados en `customerText` para un platillo salado específico — elimina el 100% de confirmaciones fantasma donde el LLM dice
 * "añadido doble carne / jack cheese / guacamole / cebolla asada / tortilla dorada / tortilla sin grasa" omitiéndolo en `actions[]`.
 */
function extractTurnExplicitModifiersForItem(
  customerText: string,
  itemName: string,
  menuItem?: KoreMenuItem | null
): string[] {
  const normItem = normalizeKoreText(itemName)
  if (!normItem) return []
  // Jamás inyectar modificadores de comida en bebidas, postres o guarniciones sueltas (Guacamole, Chips, Rice, Beans)
  if (
    ANY_DRINK_LINE_RE.test(normItem) ||
    /^(?:flan|cheesecake|guacamole|chips|rice|beans|side\s+order|1\s*lb\s+guacamole|20\s*oz)/i.test(normItem)
  ) {
    return []
  }

  const work = normalizeKoreText(customerText)
  if (!work) return []
  const out: string[] = [...extractExplicitModifiers(customerText).mods]
  const pushMod = (m: string) => {
    if (!out.some((x) => normalizeKoreText(x) === normalizeKoreText(m))) out.push(m)
  }

  // 1) Double Meat / Extra Carne (#36 Toast #1331)
  if (
    !/\b(?:sin|no|without)\s+(?:extra|doble|double)?\s*(?:carne|meat)\b/i.test(work) &&
    /\b(?:(?:mucha\s+)?extra|doble|double)\s+(?:carne|meat|asada|pollo|chicken|pastor|cabeza|lengua|buche|chorizo|carnitas)\b/i.test(work)
  ) {
    pushMod('Double Meat')
  }

  // 2) Jack Cheese (#9 Toast #1080) — stripRedundantCheeseModifier al final evita sobrecobro en Sope/Torta/Super (#25)
  const negCheese = /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:jack\s+)?(?:queso|cheese)\b/i.test(work)
  if (!negCheese) {
    if (/\b(?:jack\s+cheese|queso\s+jack|monterey\s+jack)\b/i.test(work)) {
      pushMod('Jack Cheese')
    } else if (/\b(?:con|with|add|extra)\s+(?:queso|cheese)\b/i.test(work) && !/\b(?:queso\s+fresco|cotija|nacho|amarillo)\b/i.test(work)) {
      pushMod('Jack Cheese')
    }
  }

  // 3) Guacamole / Avocado (#34 Toast #1312) — JAMÁS en "orden de guacamole" / "side of guacamole" (#21)
  const negGuac = /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:guacamole|guac|aguacate|avocado)\b/i.test(work)
  const standaloneGuacSide = /\b(?:orden\s+de\s+guacamole|side\s+of\s+guacamole|un\s+guacamole|una\s+guacamole|guacamole\s+no\s+agregado)\b/i.test(work)
  if (!negGuac && !standaloneGuacSide && /\b(?:guacamole|guac|aguacate|avocado)\b/i.test(work)) {
    pushMod('Guacamole')
  }

  // 4) Sour Cream
  const negCream = /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:sour\s*cream|crema)\b/i.test(work)
  if (!negCream && /\b(?:sour\s*cream|crema)\b/i.test(work)) {
    pushMod('Sour Cream')
  }

  // 5) Cortesías: Cebolla Asada (#10 Toast #1090), Frijol de la Olla, Limes, Pickled Jalapeños
  if (
    !/\b(?:sin|no|without)\s+(?:ceboll|grilled\s+onion|chile)/i.test(work) &&
    /\b(?:ceboll(?:a|as|ita|itas)\s+asad(?:a|as)|cebollitas?|grilled\s+onions?|chiles?\s+(?:asad[oa]s?|toread[oa]s?))\b/i.test(work)
  ) {
    pushMod('Cebolla Asada')
  }
  if (
    !/\b(?:sin|no|without)\s+(?:frijol|whole\s+beans?)/i.test(work) &&
    /\b(?:frijol(?:es)?\s+(?:de\s+(?:la\s+)?olla|enteros?)|whole\s+beans?)\b/i.test(work)
  ) {
    pushMod('Frijol de la Olla')
  }
  if (
    !/\b(?:sin|no|without)\s+(?:limon|lime)/i.test(work) &&
    !/\b(?:limonada|lemonade)\b/i.test(work) &&
    /\b(?:limon(?:es)?|limes?)\b/i.test(work)
  ) {
    pushMod('Limes')
  }
  if (
    !/\b(?:sin|no|without)\s+(?:pickled|jalapeno|chile|carrot|zanahoria)/i.test(work) &&
    /\b(?:pickled\s+jalapenos?|jalapenos?\s+(?:en\s+vinagre|curtidos?|en\s+escabeche)|chiles?\s+(?:en\s+vinagre|curtidos?|en\s+escabeche)|(?:(?:hot|spicy|pickled|extra)\s+)?carrots?|zanahorias?(?:\s+(?:en\s+vinagre|curtidas?|picantes?|en\s+escabeche))?)\b/i.test(work)
  ) {
    pushMod('Pickled Jalapeños')
  }

  // 6) Prep Options Toast $0.00 (#8 Tortilla Dorada, #21 Tortilla No Grasa, Carne Dorada, Partido en Dos, En Aluminio, 1 Tortilla)
  if (
    /\b(?:tortillas?\s+(?:sin|no|without)\s+(?:grasa|aceite|oil|grease)|(?:sin|no|without)\s+(?:grasa|aceite|oil|grease)\s+(?:(?:en|de)\s+)?(?:la\s+|las\s+)?tortillas?|dry\s+tortillas?|no[\s-]*oil\s+tortillas?)\b/i.test(
      work
    )
  ) {
    pushMod('Tortilla No Grasa')
  } else if (
    /\b(?:tortillas?\s+(?:bien\s+)?dorad[ao]s?|crispy\s+tortillas?|(?:grill(?:ed)?|toast(?:ed)?)\s+(?:that\s+|the\s+|my\s+)?(?:burritos?|quesadillas?|mulitas?|tortillas?)|(?:burritos?|quesadillas?|mulitas?)\s+(?:bien\s+)?(?:dorad[ao]s?|grilled|toasted)|dorar\s+(?:el\s+|la\s+|ese\s+|esa\s+)?(?:burrito|quesadilla|mulita|tortilla))\b/i.test(
      work
    )
  ) {
    pushMod('Tortilla Dorada')
  }
  if (/\b(?:(?:carne|meat)\s+(?:sin|no|without)\s+(?:grasa|aceite|oil|grease)|lean\s+meat)\b/i.test(work)) {
    pushMod('Carne No Grasa')
  } else if (/\b(?:carne\s+(?:bien\s+)?dorad[ao]s?|bien\s+dorad[ao]\s+la\s+carne|(?:crispy|well\s+done)\s+meat)\b/i.test(work)) {
    pushMod('Carne Dorada')
  }
  if (/\b(?:pan\s+(?:bien\s+)?dorad[ao]|toasted\s+(?:bun|roll|bread))\b/i.test(work) && /\btorta\b/i.test(normItem)) {
    pushMod('Pan Dorado')
  }
  if (/\bsopes?\s+(?:bien\s+)?dorad[ao]s?\b/i.test(work) && /\bsope\b/i.test(normItem)) {
    pushMod('Sope Dorado')
  }
  if (/\b(?:partid[oa]s?\s+en\s+(?:dos|2)|a\s+la\s+mitad|por\s+la\s+mitad|cut\s+in\s+(?:half|two|2))\b/i.test(work)) {
    pushMod('Partido en Dos')
  } else if (/\b(?:partid[oa]s?\s+en\s+(?:cuatro|4)|cut\s+in\s+(?:four|4|quarters))\b/i.test(work)) {
    pushMod('Partido 4')
  }

  // 7) Mitad y Mitad (Half <Carne>, 42x reales en #6 LA Central — ej. "mitad asada y mitad pollo" sobre Burrito Asada -> "Half Pollo")
  const halfRe =
    /\b(?:mitad|half)\s+(?:de\s+)?(carne\s+asada|asada|steak|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/gi
  let hm: RegExpExecArray | null
  const itemPrimaryMeats = extractCanonicalMeats(normItem)
  while ((hm = halfRe.exec(work)) !== null) {
    const halfMeat = CANONICAL_MEAT_LABEL[normalizeKoreText(hm[1])]
    if (halfMeat && !itemPrimaryMeats.includes(halfMeat)) {
      pushMod(`Half ${halfMeat}`)
    }
  }
  if (/\b(?:en\s+(?:papel\s+)?aluminio|wrapped\s+in\s+foil|in\s+foil)\b/i.test(work)) {
    pushMod('En Aluminio')
  }

  // 8) "con todo" / "with everything" (Opción 1 confirmada por Carlos: Onions & Cilantro adentro + preguntar salsa verde/roja 1 sola vez)
  if (
    !/\bnachos?\b/i.test(normItem) &&
    !/\b(?:sin|no|without)\s+todo\b/i.test(work) &&
    /\b(?:con\s+todo|with\s+everything|everything\s+on\s+it|all\s+the\s+way|todo\s+incluido)\b/i.test(work)
  ) {
    pushMod('Con Todo')
  }
  if (/\b(?:(?:1|una\s+sola|single)\s+tortilla|sin\s+doble\s+tortilla)\b/i.test(work) && !/\bplato\b/i.test(normItem)) {
    pushMod('1 Tortilla')
  }

  // 7) Tacos "ya preparados" (#12 Toast #1108): incluye Onions & Cilantro adentro (salvo exclusión explícita)
  if (
    /\b(?:ya\s+preparad[oa]s?|preparad[oa]s?)\b/i.test(work) &&
    !/\b(?:sin|no|without)\s+(?:cebollas?|onions?|cilantro|verdura)\b/i.test(work)
  ) {
    pushMod('Onions & Cilantro')
  }

  return stripRedundantCheeseModifier(itemName, out, customerText, menuItem)
}

const NUMBER_WORD_MAP: Record<string, number> = {
  un: 1,
  una: 1,
  uno: 1,
  one: 1,
  dos: 2,
  two: 2,
  tres: 3,
  three: 3,
  cuatro: 4,
  four: 4,
  cinco: 5,
  five: 5,
  seis: 6,
  six: 6,
  siete: 7,
  seven: 7,
  ocho: 8,
  eight: 8,
  nueve: 9,
  nine: 9,
  diez: 10,
  ten: 10,
  once: 11,
  eleven: 11,
  doce: 12,
  twelve: 12,
  quince: 15,
  fifteen: 15,
  veinte: 20,
  twenty: 20,
  veinticinco: 25,
  thirty: 30,
  treinta: 30,
}

/** Sinónimos bilingües por clave canónica de producto/proteína para `86'd` sin colisiones (`beef tongue` != `asada`). */
const OOS_SYNONYMS: Record<string, readonly string[]> = {
  asada: ['asada', 'carne asada', 'steak'],
  pollo: ['pollo', 'chicken'],
  pastor: ['pastor', 'al pastor', 'adobada'],
  carnitas: ['carnitas', 'pork'],
  cabeza: ['cabeza', 'beef head'],
  lengua: ['lengua', 'tongue', 'beef tongue'],
  buche: ['buche'],
  chorizo: ['chorizo', 'mexican sausage'],
  milanesa: ['milanesa', 'breaded beef'],
  champurrado: ['champurrado', 'champurrados'],
  horchata: ['horchata'],
  jamaica: ['jamaica', 'hibiscus'],
  tamarindo: ['tamarindo', 'tamarind'],
  pina: ['pina', 'pineapple'],
  flan: ['flan'],
  cheesecake: ['cheesecake'],
}

export function getPacificBusinessDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  const hour = Number(map.hour || '0')
  const baseUtc = new Date(Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day)))
  if (hour < 6) baseUtc.setUTCDate(baseUtc.getUTCDate() - 1)
  return baseUtc.toISOString().slice(0, 10)
}

function getPacificTimeContext(now = new Date()): {
  localTimeLabel: string
  breakfastOpen: boolean
  dateIso: string
  isTacoTuesday: boolean
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    weekday: 'long',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(now)
  // Fix v1.5.9 (HOL-DATEISO): usar día laboral PT (06:00 AM–05:59 AM) para evitar "2026-12-23 | ¿Hoy es Taco Tuesday?: SÍ"
  const dateIso = getPacificBusinessDate(now)
  const hour24 = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(now)
  )
  const isTacoTuesday = isTacoTuesdayBusinessDayPt(now)
  return {
    localTimeLabel: `${parts} PT`,
    breakfastOpen: hour24 >= 6 && hour24 < 14,
    dateIso,
    isTacoTuesday,
  }
}

/**
 * Filtro determinista obligatorio sobre TODA frase hablada por Kora antes de enviarla a TTS:
 * - Marca oficial estricta **Tacos Gavilan** + nombres cliente de sucursales LA (sin fugas internas).
 * - Elimina `"16 oz."`, `"22 oz."`, `"32 oz."`, `"de 16 onzas"` sin dejar puntos huérfanos.
 * - Reemplaza `"pesos"` por `"dollars"` en inglés y `"dólares"` en español.
 * - En español, reemplaza `"Ok,"` / `"Okay,"` / `"Okey,"` / `"Oc,"` iniciales por rotación cálida.
 * - Si el cliente NO pidió total, elimina la cláusula de total (incluyendo `"más impuesto"` / `"plus tax"`)
 *   preservando el resto de la frase y **jamás devolviendo `""` vacío** si toda la frase era el total.
 */
export function sanitizeKoreSpokenReply(
  rawText: string,
  lang: KoreLang,
  opts: { customerAskedOunces?: boolean; customerAskedTotal?: boolean; ackIndex?: number } = {}
): string {
  let text = String(rawText || '').trim()
  if (!text) return ''
  const hadOriginalText = true

  text = text.replace(/Tacos\s+El\s+Gavil[aá]n/gi, 'Tacos Gavilan')
  text = sanitizeCustomerStoreReferencesInText(text, lang)
  text = text.replace(/\bpapelitos?\b/gi, lang === 'en' ? 'lettuce' : 'lechuga')
  text = text.replace(/\bautoservicio\b/gi, 'Drive-Thru')
  text = text.replace(/\bpesos\b/gi, lang === 'en' ? 'dollars' : 'dólares')

  // Eliminar onzas en bebidas y cajas para llevar sin dejar puntos huérfanos ("96 onzas", "16 oz.", "32 oz.")
  if (!opts.customerAskedOunces) {
    text = text
      .replace(/\s+de\s+(?:16|20|22|32|96|128|192)\s*(?:oz\.?|onzas?)(?=\s+[a-záéíóúñA-Z])/gi, '')
      .replace(/\s+(?:16|20|22|32|96|128|192)\s*(?:oz\.?|onzas?)(?=\s+[a-záéíóúñA-Z])/gi, '')
      .replace(/\s+de\s+(?:16|20|22|32|96|128|192)\s*(?:oz|onzas?)\b/gi, '')
      .replace(/\s*\((?:16|20|22|32|96|128|192)\s*(?:oz\.?|onzas?)\)/gi, '')
      .replace(/\s*(?:16|20|22|32|96|128|192)\s*(?:oz|onzas?)\b/gi, '')
  }

  // En español, prohibido decir Ok/Okay/Okey/Oc/Listo/Listos/Sale/Entendido al inicio de frase (trato formal estricto)
  if (lang === 'es') {
    const ack = SPANISH_ACKS[(opts.ackIndex ?? 0) % SPANISH_ACKS.length]
    text = text.replace(/^\s*(?:ok|okay|okey|oc|listos?|sale|entendido)[,!.\s]+/i, `${ack}, `)
    if (/^\s*(?:ok|okay|okey|oc|listos?|sale|entendido)[.!?]*$/i.test(text)) {
      text = `${ack}.`
    }
  }

  // Si el cliente NO preguntó el total (y la política global no pide decirlo de oficio), remover SOLO la cláusula del total
  if (!KORE_SPEAK_TOTAL_AT_SPEAKER_POST && !opts.customerAskedTotal) {
    const beforeTotalStrip = text
    text = text
      .replace(
        /(?:(?:Su|El)\s+)?total(?:\s+estimado)?(?:\s+con\s+impuestos?)?\s+(?:es(?:\s+de)?|ser[ií]a(?:\s+de)?)\s+(?:\$?\d+(?:,\d{3})*(?:\.\d{1,2})?(?:\s+(?:m[aá]s|con)\s+impuestos?)?|\d+\s+d[oó]lares(?:\s+con\s+\d+\s+centavos)?(?:\s+(?:m[aá]s|con)\s+impuestos?)?|[^,.;!?]+)\s*(?:[,;]\s*|\.(?!\d)\s*|[!?]\s*|$)/gi,
        ''
      )
      .replace(
        /(?:(?:Your|The)\s+)?(?:estimated\s+)?total(?:\s+with\s+tax)?\s+(?:is|comes\s+to|will\s+be)\s+(?:\$?\d+(?:,\d{3})*(?:\.\d{1,2})?(?:\s+(?:plus|with|before)\s+tax)?|[^,.;!?]+)\s*(?:[,;]\s*|\.(?!\d)\s*|[!?]\s*|$)/gi,
        ''
      )
      .trim()

    if (text.length > 0) {
      text = text[0].toUpperCase() + text.slice(1)
    } else if (hadOriginalText && beforeTotalStrip !== text) {
      // Jamás dejar la bocina en silencio si toda la oración era el total no pedido
      text = lang === 'en' ? 'Please pull forward to the window.' : 'Pase a la ventanilla, por favor.'
    }
  }

  // Suavizar etiquetas internas de cocina/tableta en voz hablada (el ticket conserva [Orden 1]/[Orden 2], En otro plato y Solo carne)
  text = text
    .replace(
      /\s*\b(?:con|with)\s+\[Orden\s+1\]/gi,
      lang === 'en' ? ' for the first order' : ' para la primera orden'
    )
    .replace(
      /\s*\b(?:con|with)\s+\[Orden\s+2\]/gi,
      lang === 'en' ? ' for the second order' : ' para la segunda orden'
    )
    .replace(/\s*\[Orden\s+[12]\]/gi, '')
    .replace(
      /\b(?:con|with)\s+En\s+otro\s+plato\b/gi,
      lang === 'en' ? 'on a separate plate' : 'en otro plato'
    )
    .replace(
      /\b(?:con|with)\s+En\s+un\s+plato\b/gi,
      lang === 'en' ? 'on one plate' : 'en un plato'
    )
    .replace(
      /\b(?:con|with)\s+Solo\s+carne\s*\(plain\)/gi,
      lang === 'en' ? 'plain' : 'solo carne'
    )

  return text
    .replace(/\bcon\s+con\b/gi, 'con')
    .replace(/\bsin\s+sin\b/gi, 'sin')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/\.{2,}/g, '.')
    .trim()
}

interface LlmBrainAction {
  tool:
    | 'add_item'
    | 'add_items'
    | 'update_item'
    | 'remove_item'
    | 'confirm_order'
    | 'register_driver_pickup'
    | 'cancel_order'
    | 'none'
  args?: Record<string, unknown>
}

interface LlmBrainJson {
  lang?: 'es' | 'en'
  actions?: LlmBrainAction[]
  reply?: string
  clarify?: {
    kind?: PendingClarification['kind']
    rawDishName?: string
    quantity?: number
    meat?: string
    tier?: 'regular' | 'super'
    modifiers?: string[]
  } | null
}

const LLM_ACTION_ITEM_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    item_name: { type: Type.STRING },
    quantity: { type: Type.NUMBER },
    modifiers: { type: Type.ARRAY, items: { type: Type.STRING } },
    notes: { type: Type.STRING },
  },
  required: ['item_name'],
}

const LLM_DRIVER_ORDER_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    customer_name: { type: Type.STRING },
    order_code: { type: Type.STRING },
  },
  required: ['customer_name'],
}

const LLM_BRAIN_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    lang: { type: Type.STRING, enum: ['es', 'en'] },
    reply: { type: Type.STRING },
    actions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          tool: {
            type: Type.STRING,
            enum: [
              'add_item',
              'add_items',
              'update_item',
              'remove_item',
              'confirm_order',
              'register_driver_pickup',
              'cancel_order',
              'none',
            ],
          },
          args: {
            type: Type.OBJECT,
            properties: {
              item_name: { type: Type.STRING },
              quantity: { type: Type.NUMBER },
              modifiers: { type: Type.ARRAY, items: { type: Type.STRING } },
              notes: { type: Type.STRING },
              items: { type: Type.ARRAY, items: LLM_ACTION_ITEM_SCHEMA },
              line_id: { type: Type.STRING },
              add_modifiers: { type: Type.ARRAY, items: { type: Type.STRING } },
              remove_modifiers: { type: Type.ARRAY, items: { type: Type.STRING } },
              platform: { type: Type.STRING },
              orders: { type: Type.ARRAY, items: LLM_DRIVER_ORDER_SCHEMA },
              replace: { type: Type.BOOLEAN },
              confirm_pickup: { type: Type.BOOLEAN },
              reason: { type: Type.STRING },
            },
          },
        },
        required: ['tool'],
      },
    },
    clarify: {
      type: Type.OBJECT,
      nullable: true,
      properties: {
        kind: { type: Type.STRING },
        rawDishName: { type: Type.STRING },
        quantity: { type: Type.NUMBER },
        meat: { type: Type.STRING },
        tier: { type: Type.STRING },
        modifiers: { type: Type.ARRAY, items: { type: Type.STRING } },
      },
    },
  },
  required: ['lang', 'reply', 'actions'],
}

export class KoreOrderBrain {
  private readonly ai: GoogleGenAI
  private readonly supabase: SupabaseClient
  public store: KoreStoreRow | null = null
  public menu: KoreMenuItem[] = []
  public taxRatePct = 10.25
  public taxIsEstimate = true
  public outOfStock: OutOfStockItem[] = []
  private compactCatalog = ''
  private modifierRulesText = ''
  private lastOutOfStockLoadMs = 0
  private learnedRules: ActiveKoreLearnedRule[] = []
  private knowledgeEntries: KoreKnowledgeEntry[] = []
  private specialHoursRows: Array<{
    store_id: number | null
    event_date: string
    holiday_name: string
    is_closed: boolean
    open_time: string | null
    close_time: string | null
    notes_es: string | null
    notes_en: string | null
  }> = []
  private lastKnowledgeRefreshMs = 0
  private meatlessSkusSummary = ''

  public order: KoreOrderState = createKoreOrderState()
  public lang: KoreLang = 'es'
  public langLocked = false
  public pending: PendingClarification | null = null
  public history: TranscriptEntry[] = []
  private ackCounter = 0
  private sessionMeatTierByFamily = new Map<'burrito' | 'quesadilla' | 'mulita', 'regular' | 'super'>()
  private askedDrinkPrompt = false
  private consecutiveFailureTurns = 0
  private lastAddedLineId: string | null = null
  private lastAddedAtMs = 0
  private lastTurnAddedLineIds: Set<string> = new Set()
  private lastTurnAddedAtMs = 0
  private turnStartLineIds: Set<string> = new Set()
  private activeSplitOrderIndex: 1 | 2 | null = null
  private splitOrdersRequested = false
  private hadCorrectionOrEditInSession = false
  private hadConfusionOrRepeatInSession = false
  private sessionStartedAt: Date | null = null

  constructor(
    private readonly params: {
      storeId: number
      geminiApiKey: string
      supabaseUrl: string
      supabaseServiceKey: string
      supabaseClient?: SupabaseClient
      onLog?: (msg: string) => void
    }
  ) {
    this.ai = new GoogleGenAI({
      apiKey: params.geminiApiKey,
      httpOptions: { apiVersion: 'v1beta' },
    })
    this.supabase =
      params.supabaseClient ??
      createClient(params.supabaseUrl, params.supabaseServiceKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
  }

  public async init(): Promise<void> {
    this.store = await loadKoreStore(this.params.storeId)
    this.menu = await loadKoreMenu(this.params.storeId)
    if (this.store) {
      const tax = await getKoreStoreTaxRate(this.store, this.getSessionNow())
      this.taxRatePct = tax.taxRatePct
      this.taxIsEstimate = tax.taxIsEstimate
    }
    const custStoreName = formatCustomerStoreName({ id: this.params.storeId, name: this.store?.name }, 'en')
    this.compactCatalog = buildCompactMenuCatalog(custStoreName, this.menu)
    this.modifierRulesText = buildKoreModifierRulesText(this.menu)
    const meatlessList = this.menu
      .filter((m) => this.isMeatlessMenuItem(m))
      .map((m) => `${m.name} ($${m.price.toFixed(2)})`)
    this.meatlessSkusSummary = meatlessList.slice(0, 24).join(', ')
    await this.refreshOutOfStockIfNeeded(true)
    await this.refreshKnowledgeAndRulesIfNeeded(true)
    this.params.onLog?.(
      `[Brain v1.5.0] Loaded store='${this.store?.name || this.params.storeId}' (${custStoreName}) menuItems=${this.menu.length} tax=${this.taxRatePct}% oos=${this.outOfStock.length} learned=${this.learnedRules.length} kb=${this.knowledgeEntries.length}`
    )
  }

  public async refreshKnowledgeAndRulesIfNeeded(force = false): Promise<void> {
    if (!force && Date.now() - this.lastKnowledgeRefreshMs < KNOWLEDGE_REFRESH_TTL_MS) return
    this.lastKnowledgeRefreshMs = Date.now()
    try {
      // Secuencial (cero fan-out paralelo contra Supabase ci_small 2 GB RAM)
      const rules = await loadActiveKoreLearnedRules(this.params.storeId)
      if (Array.isArray(rules)) {
        this.learnedRules = rules
      }
      const syncedKbIds = new Set(
        this.learnedRules.map((r) => r.syncedKbId).filter((id): id is string => Boolean(id))
      )
      const kb = await loadKoreKnowledge(this.params.storeId, { injectedSyncedKbIds: syncedKbIds })
      if (Array.isArray(kb)) {
        this.knowledgeEntries = kb
      }
      const safeStoreId = Number(this.params.storeId)
      const { data: spRows } = await this.supabase
        .from('phone_special_hours')
        .select('store_id, event_date, holiday_name, is_closed, open_time, close_time, notes_es, notes_en')
        .or(Number.isFinite(safeStoreId) ? `store_id.is.null,store_id.eq.${safeStoreId}` : 'store_id.is.null')
        .order('event_date', { ascending: true })
        .limit(40)
      if (Array.isArray(spRows)) {
        this.specialHoursRows = spRows as typeof this.specialHoursRows
      }
    } catch {
      // Mantiene caché previa en RAM si ocurre microcorte de Supabase
    }
  }

  public getSessionNow(): Date {
    return this.sessionStartedAt ?? new Date()
  }

  public resetForNewCar(sessionNow?: Date): void {
    this.sessionStartedAt =
      sessionNow instanceof Date && Number.isFinite(sessionNow.getTime())
        ? new Date(sessionNow.getTime())
        : new Date()
    this.order = createKoreOrderState()
    this.lang = 'es'
    this.langLocked = false
    this.pending = null
    this.history = []
    this.ackCounter = 0
    this.sessionMeatTierByFamily.clear()
    this.askedDrinkPrompt = false
    this.consecutiveFailureTurns = 0
    this.lastAddedLineId = null
    this.lastAddedAtMs = 0
    this.lastTurnAddedLineIds = new Set()
    this.lastTurnAddedAtMs = 0
    this.activeSplitOrderIndex = null
    this.splitOrdersRequested = false
    this.hadCorrectionOrEditInSession = false
    this.hadConfusionOrRepeatInSession = false
    if (Date.now() - this.lastKnowledgeRefreshMs >= KNOWLEDGE_REFRESH_TTL_MS) {
      void this.refreshKnowledgeAndRulesIfNeeded(false)
    }
  }

  private findMenuItem(itemName: string): KoreMenuItem | null {
    const clean = String(itemName || '').trim()
    if (!clean || this.menu.length === 0) return null
    const norm = normalizeKoreText(clean)
    const exact = this.menu.find((m) => normalizeKoreText(m.name) === norm)
    if (exact) return exact
    const res = resolveKoreMenuItem(this.menu, clean)
    return res.item || null
  }

  private isMeatlessMenuItem(itemOrName: KoreMenuItem | string): boolean {
    if (typeof itemOrName !== 'string') {
      if (itemOrName.recipeMeta) return Boolean(itemOrName.recipeMeta.isMeatless)
      return this.isMeatlessMenuItem(itemOrName.name)
    }
    const found = this.findMenuItem(itemOrName)
    if (found?.recipeMeta) return Boolean(found.recipeMeta.isMeatless)
    const n = normalizeKoreText(itemOrName)
    if (!n) return false
    if (/\b(?:asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana|jamon|ham|steak|pork|beef|meat\s+only|taco\s+plate)\b/i.test(n)) {
      return false
    }
    return /\b(?:beans?\s*\/?\s*rice|rice\s*\/?\s*beans?|beans?\s*\/?\s*cheese|cheese\s*\/?\s*rice|vegetariano|veggie|quesadilla\s+(?:de\s+)?(?:solo\s+)?queso|cheese\s+quesadilla|mulita\s+(?:de\s+)?(?:solo\s+)?queso|cheese\s+mulita|sope\s+(?:de\s+)?(?:solo\s+)?queso|chile\s+relleno|solo\s+queso|cheese\s+only)\b/i.test(
      n
    )
  }

  private itemHasSuperCounterpart(itemName: string): boolean {
    const found = this.findMenuItem(itemName)
    if (found?.recipeMeta) return Boolean(found.recipeMeta.hasSuperCounterpart)
    if (found && findSuperCounterpartInMenu(found, this.menu)) return true
    const n = normalizeKoreText(itemName).replace(/^super\s+/i, '').trim()
    if (!n) return false
    return this.menu.some((m) => normalizeKoreText(m.name) === `super ${n}`)
  }

  private recordTierPreferenceIfMeat(itemName: string): void {
    if (!itemName || this.isMeatlessMenuItem(itemName)) return
    const fam = getTierFamily(itemName)
    if (!fam) return
    // Solo heredamos automáticamente 'regular' (precio base) — JAMÁS subimos en silencio un platillo nuevo a 'super' (+$2.50, #30 Toast #1227)!
    if (!/\bsuper\b/i.test(itemName)) {
      this.sessionMeatTierByFamily.set(fam, 'regular')
    }
  }

  private syncSessionMeatTierFromOrder(): void {
    for (const fam of Array.from(this.sessionMeatTierByFamily.keys())) {
      const stillHasFam = this.order.lines.some((l) => !this.isMeatlessMenuItem(l.name) && getTierFamily(l.name) === fam)
      if (!stillHasFam) this.sessionMeatTierByFamily.delete(fam)
    }
  }

  private nextTailPrompt(): string {
    const drinkLines = this.order.lines.filter((l) => ANY_DRINK_LINE_RE.test(l.name)).length
    const foodItemCount = this.order.lines
      .filter((l) => !ANY_DRINK_LINE_RE.test(l.name))
      .reduce((acc, l) => acc + Math.max(1, l.quantity || 1), 0)
    if (!this.askedDrinkPrompt && !this.pending && drinkLines === 0 && foodItemCount >= 2) {
      this.askedDrinkPrompt = true
      return this.lang === 'en' ? 'Anything to drink?' : '¿Algo de tomar?'
    }
    return this.lang === 'en' ? 'Anything else?' : '¿Algo más?'
  }

  private buildMatchedKnowledgeSnippet(customerText: string): string {
    if (!CUSTOMER_QUESTION_RE.test(customerText) || this.knowledgeEntries.length === 0) return ''
    const tokens = normalizeKoreText(customerText)
      .split(/\s+/)
      .filter((tok) => tok.length >= 3)
    if (tokens.length === 0) return ''
    const scored: Array<{ score: number; entry: KoreKnowledgeEntry }> = []
    for (const entry of this.knowledgeEntries) {
      const hay = normalizeKoreText(
        `${entry.category} ${entry.title} ${entry.titleEn || ''} ${entry.answerEs} ${entry.answerEn}`
      )
      let score = 0
      for (const tok of tokens) {
        if (hay.includes(tok)) score += 1
      }
      if (score > 0) scored.push({ score, entry })
    }
    if (scored.length === 0) return ''
    scored.sort((a, b) => b.score - a.score)
    return scored
      .slice(0, 3)
      .map(({ entry }) => {
        const title = this.lang === 'en' ? entry.titleEn || entry.title : entry.title
        const ans = (this.lang === 'en' ? entry.answerEn || entry.answerEs : entry.answerEs || entry.answerEn).slice(0, 650)
        return `- ${title}: ${ans}`
      })
      .join('\n')
  }

  /**
   * Construye el bloque oficial en tiempo real de horarios semanales, días festivos (7 fechas + overrides de phone_special_hours),
   * Taco Tuesday ($1.99 USD en 9 tacos regulares) y precios opcionales — se inyecta SOLO cuando el cliente pregunta.
   */
  private buildStoreInfoAndHoursSnippet(
    customerText: string,
    ptClock: { localTimeLabel: string; breakfastOpen: boolean; dateIso: string; isTacoTuesday: boolean }
  ): string {
    if (!CUSTOMER_QUESTION_RE.test(customerText)) return ''
    const fmt12 = (hhmm: string | null | undefined): string => {
      if (!hhmm) return ''
      const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm).trim())
      if (!m) return String(hhmm)
      let h = Number(m[1])
      const min = m[2]
      const suffix = h >= 12 ? 'PM' : 'AM'
      h = h % 12 || 12
      return `${h}:${min} ${suffix}`
    }
    const dayLabelsEs = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb']
    const weeklyRaw = Array.isArray(this.store?.weeklyHours)
      ? (this.store!.weeklyHours as Array<{ day?: number; open?: string; close?: string }>)
      : []
    const weeklyLine =
      weeklyRaw.length > 0
        ? weeklyRaw
            .slice()
            .sort((a, b) => Number(a.day ?? 0) - Number(b.day ?? 0))
            .map((r) => `${dayLabelsEs[Number(r.day ?? 0)] ?? r.day} ${fmt12(r.open)}-${fmt12(r.close)}`)
            .join(' | ')
        : ''
    const isCentral = Number(this.params.storeId) === 6
    const centralNote = isCentral
      ? 'EXCEPCIÓN #6 Los Ángeles (Central y Washington): el salón comedor cierra 1 hora ANTES del cierre publicado (Dom–Mié comedor 1:00 AM / Drive-Thru 2:00 AM; Jue comedor 2:00 AM / Drive-Thru 3:00 AM; Vie–Sáb comedor 3:00 AM / Drive-Thru 4:00 AM). En los 3 festivos de cierre temprano (Thanksgiving, Nochebuena 24 dic y Fin de Año 31 dic), Comedor y Drive-Thru cierran JUNTOS a las 4:00 PM.'
      : 'En esta sucursal, el comedor y el Drive-Thru (si aplica) siguen el horario publicado.'

    // Fusionar 7 festivos oficiales perpetuos + overrides de phone_special_hours (sucursal gana sobre global null)
    const holidayMap = new Map<string, { date: string; name: string; status: string }>()
    const describeRule = (r: { is_closed: boolean; open_time: string | null; close_time: string | null }) => {
      if (r.is_closed) return 'CERRADO TODO EL DÍA'
      if (r.open_time && !r.close_time) return `abre tarde ${fmt12(r.open_time)}, cierre regular`
      if (!r.open_time && r.close_time) return `apertura regular, cierra temprano ${fmt12(r.close_time)}`
      if (r.open_time && r.close_time) return `${fmt12(r.open_time)}-${fmt12(r.close_time)}`
      return 'horario regular'
    }
    const todayRule = getOfficialStoreHolidaySchedule(ptClock.dateIso)
    if (todayRule) {
      holidayMap.set(todayRule.event_date, {
        date: todayRule.event_date,
        name: todayRule.holiday_name_es,
        status: describeRule(todayRule),
      })
    }
    for (const uh of getUpcomingOfficialStoreHolidays(ptClock.dateIso, 365)) {
      if (!holidayMap.has(uh.event_date)) {
        holidayMap.set(uh.event_date, {
          date: uh.event_date,
          name: uh.holiday_name_es,
          status: describeRule(uh),
        })
      }
    }
    // Aplicar overrides de DB (global primero, luego específico de sucursal)
    for (const sp of [...this.specialHoursRows].sort((a, b) => (a.store_id ? 1 : 0) - (b.store_id ? 1 : 0))) {
      if (sp.event_date < ptClock.dateIso) continue
      holidayMap.set(sp.event_date, {
        date: sp.event_date,
        name: sp.holiday_name,
        status: describeRule(sp),
      })
    }
    const holidaysLine = [...holidayMap.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(0, 7)
      .map((h) => `${h.date} (${h.name}): ${h.status}`)
      .join('; ')

    return [
      'DATOS OFICIALES DE HORARIO, FESTIVOS, TACO TUESDAY Y PRECIOS (responder breve en 1-2 frases SOLO si el cliente pregunta; no obligatorio mencionar si no pregunta):',
      `- Fecha de hoy (California): ${ptClock.dateIso} | ¿Hoy es Taco Tuesday?: ${ptClock.isTacoTuesday ? 'SÍ' : 'NO'}.`,
      weeklyLine ? `- Horario regular semanal: ${weeklyLine}. ${centralNote}` : `- ${centralNote}`,
      `- Desayunos: todos los días desde apertura hasta las 2:00 PM PT (después solo menú regular; café y champurrado todo el día).`,
      `- Festivos próximos (solo 7 fechas al año modifican horario; los demás como Cinco de Mayo, Día de las Madres, Pascua, 4 de Julio y Labor Day operan normal): ${holidaysLine}.`,
      `- TACO TUESDAY OFICIAL (15 sucursales): solo los martes laborales (6:00 AM–5:59 AM PT del miércoles), $1.99 USD + tax (13.1% de descuento desde $2.29 USD) en los 9 tacos regulares: Asada, Pastor, Chorizo, Pollo, Cabeza, Lengua, Carnitas, Buche y Vegetariano. No combina con otros descuentos.`,
      `- PRECIOS (USD, solo si preguntan): usa el precio exacto de MENÚ OFICIAL COMPLETO; si piden precio con impuesto/tax, calcula +${this.taxRatePct}%.${ptClock.isTacoTuesday ? ' IMPORTANTE: HOY ES TACO TUESDAY, así que si preguntan el precio de cualquiera de los 9 tacos regulares, responde PRIMERO $1.99 USD (precio regular $2.29 USD).' : ''}`,
    ].join('\n')
  }

  /**
   * Indica si el cliente terminó su orden limpiamente (hay ítems, 0 aclaraciones pendientes, 0 confusión,
   * y Kora cerró preguntando "¿Algo más?" / "Anything else?") y simplemente avanzó a la ventanilla sin decir "Es todo".
   */
  public canAutoConfirmOnDeparture(): boolean {
    if (this.order.status === 'confirmed' || this.order.status === 'cancelled') return false
    if (this.pending || this.consecutiveFailureTurns > 0) return false
    const hasOrder =
      this.order.lines.length > 0 ||
      (this.order.sessionKind === 'driver_pickup' && (this.order.driverPickup?.orders.length || 0) > 0)
    if (!hasOrder) return false
    const lastKore = [...this.history].reverse().find((h) => h.role === 'kore')
    if (!lastKore) return false
    return /(?:¿?\s*algo\s+m[aá]s(?:\s+para\s+su\s+orden)?\s*\?|¿?\s*algo\s+de\s+tomar\s*\?|anything\s+else(?:\s+for\s+your\s+order)?\s*\?|anything\s+to\s+drink\s*\?)\s*$/i.test(
      lastKore.text.trim()
    )
  }

  /** Resuelve silenciosamente un `pending.kind === 'tier'` a Regular (Opción 2: jamás bloquear al cliente). */
  private autoResolvePendingTierAsRegular(toolsExecuted: string[]): { addedName: string } | null {
    const p = this.pending
    if (!p || p.kind !== 'tier') return null
    let targetName = p.rawDishName.replace(/\bsuper\s+/gi, '').replace(/\s{2,}/g, ' ').trim()
    if (p.meat && extractCanonicalMeats(targetName).length === 0) {
      targetName = `${targetName} ${p.meat}`.trim()
    }
    const out = applyKoreTool(
      this.order,
      this.menu,
      'add_item',
      {
        item_name: targetName,
        quantity: p.quantity || 1,
        modifiers: p.modifiers || [],
        notes: p.notes || '',
      },
      this.buildToolOpts(`${targetName} regular`)
    )
    this.pending = null
    if (out.result.ok) {
      this.order = out.state
      this.recordTierPreferenceIfMeat(targetName)
      toolsExecuted.push(`add_item:auto_regular(${p.quantity || 1}x ${targetName})`)
      return { addedName: targetName }
    }
    return null
  }

  /**
   * Construye el script de cierre consolidado con **Confirmación Selectiva (Smart Readback v1.5.3)**:
   * - Órdenes cortas y limpias (`1–2` líneas, `<= 5` piezas, `< $40`, `0` modificadores/notas, `0` correcciones/confusiones,
   *   sin pedir total y ya confirmadas en un turno previo): despacho directo en `1 ms` RAM (`fast_sendoff_es/en`).
   * - Órdenes largas (`3+` líneas / `6+` piezas), con modificaciones/notas, correcciones/cambios, confusión previa,
   *   órdenes separadas, recién agregadas en el mismo turno o con total pedido: lectura de confirmación completa.
   */
  private buildConsolidatedConfirmScript(askedTotal: boolean): string {
    this.order = consolidateIdenticalOrderLines(this.order)

    const addedInThisTurn = this.order.lines.some((l) => !this.turnStartLineIds.has(l.lineId))
    const totalPieces = this.order.lines.reduce((s, l) => s + l.quantity, 0)
    const hasModsOrNotes = this.order.lines.some(
      (l) => l.modifiers.length > 0 || Boolean((l.notes || '').trim())
    )
    const totalsNow = computeKoreTotals(this.order, this.taxRatePct, { applyTacoTuesday: true, now: this.getSessionNow() })
    const shouldSpeakTotal = KORE_SPEAK_TOTAL_AT_SPEAKER_POST || askedTotal
    const canUseFastSendoff =
      this.order.sessionKind !== 'driver_pickup' &&
      !addedInThisTurn &&
      this.order.lines.length >= 1 &&
      this.order.lines.length <= 2 &&
      totalPieces <= 5 &&
      totalsNow.subtotalCents < 4000 &&
      !hasModsOrNotes &&
      !this.hadCorrectionOrEditInSession &&
      !this.hadConfusionOrRepeatInSession &&
      this.activeSplitOrderIndex === null

    if (canUseFastSendoff) {
      if (shouldSpeakTotal) {
        const amtEs = formatKoreSpokenUsdEs(totalsNow.totalCents)
        const amtEn = formatKoreUsd(totalsNow.totalCents)
        return this.lang === 'en'
          ? `All set! Your total with tax is ${amtEn}. Thank you so much, please pull forward to the window!`
          : `¡Perfecto! Su total con impuesto es de ${amtEs}. ¡Muchas gracias, pase a la ventanilla por favor!`
      }
      return this.lang === 'en'
        ? 'All set, thank you so much, please pull forward to the window!'
        : '¡Perfecto, muchas gracias, pase a la ventanilla por favor!'
    }

    const readback = formatKoreSpokenOrderReadback(this.order, {
      lang: this.lang,
      taxRatePct: this.taxRatePct,
      includeTotal: shouldSpeakTotal,
      fastSendoff: true,
      applyTacoTuesday: true,
      now: this.getSessionNow(),
    })
    if (!shouldSpeakTotal && this.order.lines.length >= 5 && readback.fullConfirmScript.length > 220) {
      const compactItems = formatKoreSpokenOrderReadback(
        { ...this.order, lines: this.order.lines.map((l) => ({ ...l, modifiers: [], notes: '' })) },
        { lang: this.lang, includeTotal: false }
      ).itemsReadback
      const shortScript =
        this.lang === 'en'
          ? `Perfect! I have ${compactItems}. Please pull forward to the window!`
          : `¡Perfecto! Tengo ${compactItems}. ¡Pase a la ventanilla por favor!`
      if (shortScript.length < readback.fullConfirmScript.length) {
        return shortScript
      }
    }
    return readback.fullConfirmScript
  }

  public async refreshOutOfStockIfNeeded(force = false): Promise<void> {
    if (!force && Date.now() - this.lastOutOfStockLoadMs < 60_000) return
    this.lastOutOfStockLoadMs = Date.now()
    try {
      const today = getPacificBusinessDate()
      const { data, error } = await this.supabase
        .from('store_out_of_stock_items')
        .select('item_key, label_es, label_en')
        .eq('store_id', this.params.storeId)
        .eq('business_date', today)
        .eq('is_out_of_stock', true)
        .limit(50)
      if (!error && Array.isArray(data)) {
        this.outOfStock = data.map((r) => ({
          itemKey: String(r.item_key || ''),
          labelEs: String(r.label_es || r.item_key || ''),
          labelEn: String(r.label_en || r.item_key || ''),
        }))
      }
    } catch {
      // Mantiene caché previa en memoria si hay microcorte de red
    }
  }

  private nextAck(lang: KoreLang): string {
    const idx = this.ackCounter++
    return lang === 'en'
      ? ENGLISH_ACKS[idx % ENGLISH_ACKS.length]
      : SPANISH_ACKS[idx % SPANISH_ACKS.length]
  }

  /** Acuse canónico para los Top 10 SKUs sencillos (dispara caché 1 ms RAM/NVMe 4× más seguido); rotado en todo lo demás. */
  private ackForLines(lines: ReadonlyArray<{ name: string; modifiers: unknown[]; notes?: string }>, lang: KoreLang): string {
    if (
      lines.length === 1 &&
      lines[0].modifiers.length === 0 &&
      !lines[0].notes &&
      CANONICAL_ACK_TOP_SKU_RE.test(lines[0].name.trim())
    ) {
      return lang === 'en' ? 'Got it' : 'Muy bien'
    }
    return this.nextAck(lang)
  }

  private updateLanguageLock(text: string, transcriberLangHint?: KoreLang | null): void {
    const trimmed = text.trim()
    if (!trimmed) return

    if (
      /\b(?:en\s+espa[ñn]ol|hablas\s+espa[ñn]ol|prefiero\s+espa[ñn]ol|espa[ñn]ol\s*,?\s*por\s+favor|spanish\s*,?\s*please)\b/i.test(
        trimmed
      ) ||
      /^(?:espa[ñn]ol|spanish)[.!?]*$/i.test(trimmed)
    ) {
      this.lang = 'es'
      this.langLocked = true
      return
    }
    if (
      /\b(?:in\s+english|speak\s+english|english\s*,?\s*please|english\s+only|habl[ae]s?\s+ingl[eé]s|en\s+ingl[eé]s|ingl[eé]s\s*,?\s*por\s+favor|prefiero\s+ingl[eé]s|prefer\s+english|no\s+espa[ñn]ol|nada\s+(?:de\s+)?espa[ñn]ol|not\s+spanish|no\s+spanish|not\s+espa[ñn]ol)\b/i.test(
        trimmed
      ) ||
      /^(?:english|ingl[eé]s)[.!?]*$/i.test(trimmed)
    ) {
      this.lang = 'en'
      this.langLocked = true
      return
    }

    const detected = detectKoreSpokenLanguage(trimmed)
    const normWords = normalizeKoreText(trimmed).split(/\s+/).filter(Boolean)
    const englishFraming =
      /\b(?:can\s+i|could\s+i|i'?d\s+like|i\s+want|give\s+me|let\s+me\s+get|excuse\s+me|please|thank\s+you|that'?s\s+(?:it|all)|one|two|three|four|medium|large|with|without|no\s+onions|no\s+cheese|no\s+tomato|chicken|steak|picking\s+up|doordash|uber\s+eats|grubhub|never\s*mind|instead)\b/i.test(
        trimmed
      )
    const spanishFraming =
      /\b(?:quiero|dame|me\s+das?|me\s+puedes|por\s+favor|gracias|es\s+todo|ser[ií]a\s+todo|solamente|mediana|grande|sin\s+cebolla|sin\s+crema|con\s+cebolla|con\s+todo|para\s+llevar|un\s+burrito|una\s+torta|unos\s+tacos|tres\s+tacos|dos\s+tacos|no\s+super|hola|buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches)\b/i.test(
        trimmed
      )

    // Candado anti-cambio de idioma v1.4.1: en español (o Turno 1 sin contexto), JAMÁS voltear a inglés por
    // 1 sola palabra ambigua/corta de ruido ("Just", "Ok", "Yes", "No", "Hi", "Uh", "Um", "Yeah").
    const singleWordEnBlocked =
      this.lang === 'es' &&
      normWords.length <= 1 &&
      (AMBIGUOUS_SINGLE_EN_WORD_RE.test(normWords[0] || '') || !CLEAR_SINGLE_EN_WORD_RE.test(normWords[0] || ''))

    if (!this.langLocked) {
      if (englishFraming && !spanishFraming && !singleWordEnBlocked) {
        this.lang = 'en'
        // Solo bloquear idioma por saludo si no es un "hola"/"hello" aislado (muchos clientes dicen "Hola" y luego ordenan en inglés — #1053!)
        if (!/^(?:hola|hello|hi|hey|bueno)[.!?]*$/i.test(trimmed)) {
          this.langLocked = true
        }
      } else if (spanishFraming && !englishFraming) {
        this.lang = 'es'
        if (!/^(?:hola|hello|hi|hey|bueno)[.!?]*$/i.test(trimmed)) {
          this.langLocked = true
        }
      } else if (detected === 'en' && !singleWordEnBlocked) {
        this.lang = 'en'
        if (normWords.length >= 3) this.langLocked = true
      } else if (detected === 'es') {
        this.lang = 'es'
        if (normWords.length >= 3) this.langLocked = true
      } else if (transcriberLangHint) {
        if (transcriberLangHint === 'en' && singleWordEnBlocked) {
          // Mantener español ante palabra corta ambigua mal etiquetada por el transcriptor
        } else {
          this.lang = transcriberLangHint
        }
      }
    }
  }

  private buildToolOpts(latestCustomerText: string): KoreToolOptions {
    const turns = this.history.filter((h) => h.role === 'customer').map((h) => h.text)
    if (latestCustomerText && turns[turns.length - 1] !== latestCustomerText) {
      turns.push(latestCustomerText)
    }
    return {
      lang: this.lang,
      taxRatePct: this.taxRatePct,
      sessionCustomerTurns: turns,
      applyTacoTuesday: true,
      now: this.getSessionNow(),
    }
  }

  private checkOutOfStockViolation(rawText: string, opts?: { skipIfNegated?: boolean }): OutOfStockItem | null {
    if (this.outOfStock.length === 0) return null
    // Remover modismos que NO son la proteína principal ("cebolla asada", "chiles asados", "beef tongue", "beef head")
    let cleaned = normalizeKoreText(rawText)
      .replace(/\b(?:cebollas?|cebollitas?|chiles?|jalapenos?)\s+asad[ao]s?\b/g, ' ')
      .replace(/\b(?:no|sin|without)\s+[a-z]+(?:\s+[a-z]+)?\b/g, (m) => (opts?.skipIfNegated ? ' ' : m))
      .replace(/\s+/g, ' ')
      .trim()

    // Si el texto dice "beef head" o "beef tongue" o "breaded beef", evitar que una clave 'beef' dispare asada
    cleaned = cleaned.replace(/\bbeef\s+(?:head|tongue)\b/g, (m) => (m.includes('head') ? 'cabeza' : 'lengua'))

    for (const oos of this.outOfStock) {
      const keyNorm = normalizeKoreText(oos.itemKey)
      const candidates = new Set<string>()
      if (keyNorm.length >= 3) candidates.add(keyNorm)
      const labelEs = normalizeKoreText(oos.labelEs)
      if (labelEs.length >= 3) candidates.add(labelEs)

      for (const part of String(oos.labelEn || '').split(/[()/,]+/)) {
        const pNorm = normalizeKoreText(part)
        if (pNorm.length >= 3) candidates.add(pNorm)
      }
      const syns = OOS_SYNONYMS[keyNorm]
      if (syns) {
        for (const s of syns) candidates.add(normalizeKoreText(s))
      }

      for (const term of candidates) {
        if (!term || term.length < 3) continue
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const re = new RegExp(`(?:^|\\s)${escaped}(?:s|es)?(?:$|\\s)`, 'i')
        if (re.test(cleaned)) {
          return oos
        }
      }
    }
    return null
  }

  public async processCustomerTurn(
    rawCustomerText: string,
    transcriberLangHint?: KoreLang | null
  ): Promise<BrainTurnResult> {
    const t0 = Date.now()
    const normalizedInput = normalizeAsrOrderPhrases(rawCustomerText)
    // Fix Orden #1099 + #1180: tras "¿de qué carne?", "de asada" puede llegar como "ensalada" o "viajada" por ASR -> rescatar solo en pending='meat'.
    const customerText =
      this.pending?.kind === 'meat' &&
      /^(?:(?:de|la|y|ah|eh|si|sí)\s*,?\s*)*(?:ensalada|viajada)(?:\s*,?\s*(?:por\s+favor|please))?[.!?]*$/i.test(normalizedInput)
        ? 'de asada'
        : normalizedInput
    const toolsExecuted: string[] = []

    // Fix Orden #883 (v1.5.5): Ignorar en silencio muletillas puras ("Oh", "Ah", "Eh", "Uh", "Um", "Hmm", "Mmm", "Este", "Pues", "A ver")
    // SIN hablar y SIN mutear el micrófono para jamás tapar el pedido que viene enseguida.
    if (BARE_HESITATION_FILLER_RE.test(customerText.trim())) {
      return {
        replyText: '',
        lang: this.lang,
        order: this.order,
        totals: computeKoreTotals(this.order, this.taxRatePct, { applyTacoTuesday: true, now: this.getSessionNow() }),
        toolsExecuted: ['silent:hesitation_filler'],
        shouldCloseSession: false,
        usedFastPath: true,
        brainMs: Date.now() - t0,
      }
    }

    this.turnStartLineIds = new Set(this.order.lines.map((l) => l.lineId))
    await this.refreshOutOfStockIfNeeded(false)

    this.updateLanguageLock(customerText, transcriberLangHint)

    this.history.push({
      id: `c-${Date.now()}-${this.history.length}`,
      role: 'customer',
      text: customerText,
      final: true,
      at: new Date().toISOString(),
      lang: this.lang,
    })

    if (this.pending && Date.now() - this.pending.askedAtMs > PENDING_TTL_MS) {
      this.pending = null
    }

    const norm = normalizeKoreText(customerText)
    const customerAskedOunces = /\b(?:oz|onzas?|ounces?|cu[aá]ntas?\s+onzas|how\s+many\s+ounces)\b/i.test(customerText)
    const askedTotal = customerAskedOrderTotal(customerText)

    // Seguimiento de órdenes separadas ("dos órdenes separadas", "segunda orden", "otra orden" / "another order", #1162/#1165)
    let justOpenedSecondSplitOrder = false
    if (
      /\b(?:dos\s+ordenes\s+separadas|ordenes\s+separadas|two\s+separate\s+orders|separate\s+orders|primera\s+orden|first\s+order)\b/i.test(
        norm
      )
    ) {
      this.splitOrdersRequested = true
      this.activeSplitOrderIndex = 1
    } else if (
      /\b(?:segunda\s+orden|second\s+order|en\s+otra\s+orden|otra\s+orden(?:\s+separada)?|another\s+order|one\s+more\s+order|new\s+order|next\s+order|separate\s+order\s+(?:two|2)|la\s+otra\s+orden)\b/i.test(
        norm
      )
    ) {
      if (this.activeSplitOrderIndex !== 2) justOpenedSecondSplitOrder = true
      this.splitOrdersRequested = true
      this.activeSplitOrderIndex = 2
      if (this.order.status === 'confirmed') {
        this.order = { ...this.order, status: 'building' }
      }
    }

    // ─── FAST-PATH #0a (v1.5.7, #1162/#1165): transición inmediata a Orden 2 ("Give me another order, please." / "Sí, otra orden") ───
    if (
      justOpenedSecondSplitOrder &&
      !EXTRA_DISH_ONLY_RE.test(customerText) &&
      !ANY_DRINK_LINE_RE.test(norm) &&
      customerText.trim().length <= 65
    ) {
      toolsExecuted.push('split_order:open_2')
      const reply =
        this.lang === 'en'
          ? 'Sure! What would you like for your second order?'
          : 'Claro, ¿qué le gustaría para la segunda orden?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #0: Cancelación explícita de TODA la orden (NUNCA por "Actually, never mind." aislado) ───
    const isExplicitWholeCancel =
      (isExplicitWholeOrderCancelIntent(customerText) && !/^(?:actually,?\s*)?never\s*mind\.?!?\s*$/i.test(customerText)) ||
      EXPLICIT_CANCEL_EXTRA_RE.test(customerText)

    if (isExplicitWholeCancel) {
      const out = applyKoreTool(
        this.order,
        this.menu,
        'cancel_order',
        { reason: 'customer_cancelled' },
        this.buildToolOpts(customerText)
      )
      this.order = out.state
      this.pending = null
      toolsExecuted.push('cancel_order')
      const reply =
        this.lang === 'en'
          ? 'No problem at all, I cancelled your order. Have a great day!'
          : 'Sin problema, cancelé su orden. ¡Que tenga excelente día!'
      return this.finishTurn(reply, toolsExecuted, true, 'customer_cancelled', true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #1: Despedida "Gracias" tras orden YA confirmada (0 ms) ───
    if (this.order.status === 'confirmed' && THANKS_ONLY_RE.test(customerText)) {
      toolsExecuted.push('end_session')
      const isDriver = this.order.sessionKind === 'driver_pickup'
      const reply =
        this.lang === 'en'
          ? isDriver
            ? 'Thank you! Please pull forward to Window 2.'
            : 'Thank you! Please pull forward to the window.'
          : isDriver
            ? '¡Muchas gracias! Pase a la Ventana 2 por favor.'
            : '¡Muchas gracias! Pase a la ventanilla por favor.'
      return this.finishTurn(reply, toolsExecuted, true, 'order_confirmed', true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #1a0 (v1.5.6, Orden #1053): Cambio explícito de idioma ("English, please.", "En español, por favor.") en 0 ms ───
    if (
      /^(?:(?:oh|ah|uh|hi|hello|hola|sorry|disculpe|no)\s*,?\s*)*(?:in\s+english|speak\s+english|english\s*,?\s*please|english\s+only|habl[ae]s?\s+ingl[eé]s|en\s+ingl[eé]s|ingl[eé]s\s*,?\s*por\s+favor|no\s+espa[ñn]ol|nada\s+(?:de\s+)?espa[ñn]ol|not\s+spanish|no\s+spanish|english|ingl[eé]s)[.!?]*$/i.test(
        customerText.trim()
      )
    ) {
      this.lang = 'en'
      this.langLocked = true
      toolsExecuted.push('lang:switch_en')
      return this.finishTurn(
        'Sure thing, how can I help you today?',
        toolsExecuted,
        false,
        undefined,
        true,
        t0,
        customerAskedOunces,
        askedTotal
      )
    }
    if (
      /^(?:(?:oh|ah|uh|hi|hello|hola|sorry|disculpe)\s*,?\s*)*(?:en\s+espa[ñn]ol|hablas\s+espa[ñn]ol|espa[ñn]ol\s*,?\s*por\s+favor|spanish\s*,?\s*please|espa[ñn]ol|spanish)[.!?]*$/i.test(
        customerText.trim()
      )
    ) {
      this.lang = 'es'
      this.langLocked = true
      toolsExecuted.push('lang:switch_es')
      return this.finishTurn(
        '¡Claro que sí! ¿Qué le gustaría ordenar?',
        toolsExecuted,
        false,
        undefined,
        true,
        t0,
        customerAskedOunces,
        askedTotal
      )
    }

    // ─── FAST-PATH #1a: Saludo / verificación de presencia ("¿Hola?", "¿Aló?", "¿Me escuchas?", "Hello?", "Are you there?") ───
    // Jamás incrementa `consecutiveFailureTurns` ni dispara falso AUTO-HANDOFF (`7:26–7:27`).
    if (HELLO_OR_PRESENCE_RE.test(customerText)) {
      const reply =
        this.lang === 'en'
          ? 'Hi! I can hear you, what can I get for you?'
          : '¡Hola! Sí le escucho, ¿qué le gustaría ordenar?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #1b: Ruido externo / sirena de ambulancia ("¿Cómo?", "No te escuché", "Huh?") ───
    if (OUTSIDE_NOISE_REPEAT_RE.test(customerText)) {
      const reply =
        this.lang === 'en'
          ? 'Sorry about the outside noise — could you repeat that for me?'
          : 'Disculpe el ruido de afuera, ¿me lo repite por favor?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #1c: Arranque abierto aislado o artículo suelto ("Can I get a", "Y una", "la") ───
    if (!this.pending && (OPEN_FILLER_STARTER_RE.test(customerText) || STRAY_SINGLE_ARTICLE_RE.test(customerText))) {
      const reply = this.lang === 'en' ? "Go ahead, I'm listening." : 'Sí, dígame, aquí le escucho.'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #1d: Mishear ASR aislado "borrado" (regla ec0de376 — JAMÁS borrar ítems del carrito) ───
    if (ISOLATED_BORRADO_RE.test(customerText)) {
      const reply =
        this.lang === 'en'
          ? "Sorry, I didn't quite catch that — could you repeat it for me?"
          : 'Disculpe, no alcancé a escuchar bien, ¿me lo repite por favor?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #1e: Solicitud explícita de hablar con una persona / cajera real -> handoff inmediato ───
    if (HUMAN_CASHIER_REQUEST_RE.test(customerText)) {
      toolsExecuted.push('handoff:customer_requested_cashier')
      const reply =
        this.lang === 'en'
          ? 'One quick second, a team member will be right with you.'
          : 'Permítame un segundito, enseguida le atiende mi compañera.'
      return this.finishTurn(
        reply,
        toolsExecuted,
        false,
        undefined,
        true,
        t0,
        customerAskedOunces,
        askedTotal,
        this.lang === 'en' ? 'handoff_en' : 'handoff_es',
        { shouldHandoffToCashier: true, handoffReason: 'customer_requested_cashier' }
      )
    }

    // ─── FAST-PATH #1f (v1.5.5, Órdenes #924 y #901):
    //   1) "carne" / "meat" suelta sin "doble/extra/más" JAMÁS agrega Double Meat a la línea previa (#924).
    //   2) "y con queso" (sin "extra") sobre un platillo que YA trae queso incluido (Super Burrito/Quesadilla/Mulita/Super Nachos)
    //      responde natural en 0 ms ("Claro, ya viene con queso incluido. ¿Algo más?") sin sonar robótico ("añadido el queso", #901).
    if (!this.pending && /^(?:(?:de|con|la|el|y|and)\s+)?(?:carne|meat)(?:\s*,?\s*(?:por\s+favor|please))?[.,!?]*$/i.test(norm)) {
      toolsExecuted.push('guard:bare_carne_no_double_meat')
      const reply =
        this.lang === 'en'
          ? "Sorry, I didn't quite catch that — would you like another item?"
          : 'Disculpe, no alcancé a escuchar bien — ¿quería algún otro platillo?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }
    if (
      !this.pending &&
      this.order.lines.length > 0 &&
      /^(?:(?:y|and|si|sí|yes)\s*,?\s*)?(?:con|with)\s+(?:queso|cheese)(?:\s*,?\s*(?:por\s+favor|please))?[.,!?]*$/i.test(norm) &&
      !/\b(?:extra|m[aá]s|more|doble|double)\b/i.test(norm)
    ) {
      const lastFoodLine = [...this.order.lines].reverse().find((l) => !ANY_DRINK_LINE_RE.test(l.name))
      if (lastFoodLine && ALREADY_HAS_CHEESE_ITEM_RE.test(normalizeKoreText(lastFoodLine.name))) {
        toolsExecuted.push(`fast:already_has_cheese(${lastFoodLine.name})`)
        const reply =
          this.lang === 'en'
            ? 'Sure thing, that already comes with cheese included. Anything else?'
            : 'Claro, ya viene con queso incluido. ¿Algo más?'
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }

    // ─── FAST-PATH #1g (v1.5.5, Orden #982): Split parcial de modificador en línea multi-cantidad ("Deme 3 tortas de asada" -> "una sin cebolla" / "nomás una sin lechuga") ───
    // Parte deterministamente 3x -> 2x normal + 1x con modificador en 0 ms (JAMÁS reduce a 2 ni infla a 4 ni pone el modificador en todas!).
    if (!this.pending && this.order.lines.length > 0 && !EXTRA_DISH_ONLY_RE.test(customerText)) {
      const splitModMatch =
        /^(?:(?:y|and|pero|but|oh|no|aj[aá]|s[ií]|si)\s*,?\s*)*(?:(?:las?\s+|los\s+)?(?:\d+|dos|tres|cuatro|two|three|four)\s+(?:regulares?|normales?|con\s+todo)\s*,?\s*(?:y|and)\s+)?(?:(?:nom[aá]s|no\s+m[aá]s|m[aá]s|solo|solamente|only|just)\s+)?(\d+|un|una|uno|one|dos|two|tres|three|cuatro|four)\s+(?:(?:de\s+(?:ellas|ellos|esas|esos)|of\s+them)\s+)?((?:(?:sin|no|without)\s+[a-záéíóúñ]+(?:\s*(?:,|y|ni|and|or)\s*(?:(?:sin|no|without)\s+)?[a-záéíóúñ]+)*))(?:\s*,?\s*(?:por\s+favor|please))?[.!?]*$/i.exec(
          norm
        )
      if (splitModMatch) {
        const rawSubQty = splitModMatch[1].toLowerCase()
        const subQty = NUMBER_WORD_MAP[rawSubQty] ?? (Number.parseInt(rawSubQty, 10) || 0)
        const modClause = splitModMatch[2]
        const anchorLine = [...this.order.lines]
          .reverse()
          .find((l) => !ANY_DRINK_LINE_RE.test(l.name) && l.quantity > subQty && l.modifiers.length === 0)
        if (anchorLine && subQty >= 1 && subQty < anchorLine.quantity) {
          const anchorMenuItem = this.findMenuItem(anchorLine.name)
          const validMods = extractTurnExplicitModifiersForItem(modClause, anchorLine.name, anchorMenuItem)
          if (validMods.length > 0) {
            const remQty = anchorLine.quantity - subQty
            const updOut = applyKoreTool(
              this.order,
              this.menu,
              'update_item',
              { line_id: anchorLine.lineId, quantity: remQty },
              this.buildToolOpts(customerText)
            )
            if ((updOut.result as Record<string, unknown>).ok === true) {
              const addOut = applyKoreTool(
                updOut.state,
                this.menu,
                'add_item',
                { item_name: anchorLine.name, quantity: subQty, modifiers: validMods, notes: anchorLine.notes || '' },
                this.buildToolOpts(`${anchorLine.name} ${modClause}`)
              )
              if ((addOut.result as Record<string, unknown>).ok === true) {
                this.order = addOut.state
                this.hadCorrectionOrEditInSession = true
                toolsExecuted.push(`split_mod(${anchorLine.lineId}:${remQty}+${subQty}[${validMods.join(',')}])`)
                const remLine = this.order.lines.find((l) => l.lineId === anchorLine.lineId)
                const modLine = this.order.lines[this.order.lines.length - 1]
                const spokenPair = formatKoreSpokenOrderReadback(
                  { ...this.order, lines: [remLine, modLine].filter((x): x is NonNullable<typeof x> => Boolean(x)) },
                  { lang: this.lang, includeTotal: false }
                ).itemsReadback
                const reply = `${this.nextAck(this.lang)}, ${spokenPair}. ${this.nextTailPrompt()}`
                return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
              }
            }
          }
        }
      }
    }

    // ─── FAST-PATH #2: Guardia fonética HME "sobres de salsa/ensalada" (SOLO sin color verde/roja) ───
    const sopesMishear = SOPES_MISHEAR_RE.exec(customerText)
    if (
      sopesMishear &&
      !EXPLICIT_SALSA_COLOR_RE.test(customerText) &&
      this.order.lines.length === 0 &&
      !this.pending
    ) {
      const qtyRaw = sopesMishear[1].toLowerCase()
      const qty = NUMBER_WORD_MAP[qtyRaw] ?? (Number.parseInt(qtyRaw, 10) || 2)
      this.pending = {
        kind: 'sopes_confirm',
        rawDishName: 'Sope Asada',
        quantity: qty,
        meat: 'Asada',
        askedAtMs: Date.now(),
      }
      const reply =
        this.lang === 'en'
          ? `Just to confirm, did you want ${qty} asada ${qty === 1 ? 'sope' : 'sopes'}?`
          : `Solo para confirmar, ¿se refiere a ${qty === 1 ? 'un sope' : `${qty} sopes`} de asada?`
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #2b: Guardia fonética "un poquito de <carne>" -> confirmar "un burrito de <carne>" (#30) ───
    const poquitoMatch = POQUITO_BURRITO_RE.exec(customerText)
    if (poquitoMatch && !this.pending) {
      const qtyRaw = poquitoMatch[1].toLowerCase()
      const qty = NUMBER_WORD_MAP[qtyRaw] ?? (Number.parseInt(qtyRaw, 10) || 1)
      const meatKey = normalizeKoreText(poquitoMatch[2])
      const meatLabel = CANONICAL_MEAT_LABEL[meatKey] || 'Asada'
      this.pending = {
        kind: 'burrito_confirm',
        rawDishName: `Burrito ${meatLabel}`,
        quantity: qty,
        meat: meatLabel,
        askedAtMs: Date.now(),
      }
      const reply =
        this.lang === 'en'
          ? `Just to confirm, did you mean ${qty === 1 ? 'a' : qty} ${meatLabel.toLowerCase()} ${qty === 1 ? 'burrito' : 'burritos'}? Regular or Super?`
          : `Solo para confirmar, ¿se refiere a ${qty === 1 ? 'un burrito' : `${qty} burritos`} de ${meatLabel.toLowerCase()}? ¿Regular o Super?`
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #2c: Seguimiento de Café en carrito ("regular", "de la olla", "cuatro y cuatro al lado") -> update_item (cero duplicación de cafés, #10!) ───
    const existingCoffeeLine = [...this.order.lines].reverse().find((l) => /\b(?:coffee|caf[eé](?:\s+de\s+olla)?)\b/i.test(l.name))
    const mentionsNewCoffeeWord = /\b(?:otro\s+caf[eé]|another\s+coffee|m[aá]s\s+caf[eé]|more\s+coffee|\d+\s+caf[eé]s?|\d+\s+coffees?)\b/i.test(customerText)
    if (existingCoffeeLine && !mentionsNewCoffeeWord && !EXTRA_ITEM_IN_REPLY_RE.test(customerText)) {
      const pairMatch =
        /\b(\d+|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*(?:y|and)\s*(\d+|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/i.exec(
          norm
        )
      if (pairMatch) {
        const cNum = NUMBER_WORD_MAP[pairMatch[1].toLowerCase()] ?? Number.parseInt(pairMatch[1], 10)
        const sNum = NUMBER_WORD_MAP[pairMatch[2].toLowerCase()] ?? Number.parseInt(pairMatch[2], 10)
        if (cNum > 0 && cNum <= 15 && sNum > 0 && sNum <= 15) {
          const onTheSide = /\b(?:al\s+lado|aparte|on\s+the\s+side|side)\b/i.test(norm)
          const out = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            {
              line_id: existingCoffeeLine.lineId,
              add_modifiers: [`${cNum}x Coffee Mate`, `${sNum}x Sugar`],
              ...(onTheSide ? { notes: 'Cremas y azúcar aparte' } : {}),
            },
            this.buildToolOpts(customerText)
          )
          if (out.result.ok) {
            this.order = out.state
            this.pending = null
            toolsExecuted.push(`update_item(${existingCoffeeLine.lineId}:${cNum}c/${sNum}s)`)
            const ack = this.nextAck(this.lang)
            const reply =
              this.lang === 'en'
                ? `${ack}, ${cNum} creamers and ${sNum} sugars${onTheSide ? ' on the side' : ''} for your coffee. Anything else?`
                : `${ack}, ${cNum} cremas y ${sNum} azúcares${onTheSide ? ' aparte' : ''} para su café. ¿Algo más?`
            return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
        }
      }
      if (!this.pending || this.pending.kind === 'coffee_type' || this.pending.kind === 'coffee_type_and_condiments') {
        const wantsOlla = /\b(?:de\s+la\s+olla|olla|cinnamon|canela)\b/i.test(norm)
        const wantsRegularCoffee = /^(?:(?:un|el|si|sí|yes|ok|okay|por\s+favor|please)\s*,?\s*)*regular(?:\s*,?\s*(?:por\s+favor|please))?$/i.test(norm)
        if (wantsOlla || wantsRegularCoffee) {
          const targetCoffee = wantsOlla ? 'Café de olla' : 'Coffee'
          const out = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            { line_id: existingCoffeeLine.lineId, item_name: targetCoffee },
            this.buildToolOpts(customerText)
          )
          if (out.result.ok) {
            this.order = out.state
            this.pending = {
              kind: 'coffee_condiments',
              rawDishName: targetCoffee,
              quantity: existingCoffeeLine.quantity,
              lineId: existingCoffeeLine.lineId,
              askedAtMs: Date.now(),
            }
            toolsExecuted.push(`update_item(${existingCoffeeLine.lineId}:${targetCoffee})`)
            const reply =
              this.lang === 'en'
                ? `${this.nextAck('en')}, ${wantsOlla ? 'Café de Olla' : 'regular coffee'}. How many creamers and sugars would you like?`
                : `${this.nextAck('es')}, café ${wantsOlla ? 'de la olla' : 'regular'}. ¿Cuántas cremas y sobres de azúcar va a querer?`
            return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
        }
      }
    }

    // ─── FAST-PATH #2d: Galón / Caja / Olla de Champurrado o Café de Olla (Orden #764 — cero Gallon Agua Fresca) ───
    // Quitar saludo / "Y " / "And " iniciales para que "Y cuatro tacos de chorizo." o "y un burrito de asada" NO se marquen como multi-ítem!
    const bodyAfterLeadConj = customerText
      .replace(
        /^(?:(?:hola|hi|hello|buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches|s[ií]|si|yes|yeah|ok|okay|bueno|eh|uh|um)\s*[,!.?¿¡]*\s*)*(?:y|and)\s+/i,
        ''
      )
      .trim()
    const looksMultiItemTurn =
      /\b(?:y\s+(?:un|una|uno|dos|tres|cuatro|cinco|seis|otro|otra|\d+)|and\s+(?:a|an|one|two|three|four|five|six|another|\d+))\b/i.test(
        bodyAfterLeadConj
      )
    if (
      !looksMultiItemTurn &&
      hasBulkDrinkContainer(customerText) &&
      /\b(?:champurrados?|caf[eé]\s+de\s+olla)\b/i.test(customerText) &&
      !CUSTOMER_QUESTION_RE.test(customerText)
    ) {
      const isChamp = /\bchampurrados?\b/i.test(customerText)
      // Fix v1.5.9 (C12/C16): extraer cantidad real en pedidos bulk ("dos cajas de café de olla" / "dos ollas de café de olla" -> qty=2, nunca 1!)
      const bulkQtyMatch =
        /\b(\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:gal[oó]n(?:es)?|gallons?|caj(?:a|ita)s?|box(?:es)?|ollas?|termo|jug)\b/i.exec(
          norm
        )
      const rawBulkQty = bulkQtyMatch ? bulkQtyMatch[1].toLowerCase() : ''
      const parsedBulkQty = rawBulkQty ? NUMBER_WORD_MAP[rawBulkQty] ?? Number.parseInt(rawBulkQty, 10) : 1
      const bulkQty = Number.isFinite(parsedBulkQty) && parsedBulkQty >= 1 && parsedBulkQty <= 999 ? parsedBulkQty : 1
      const use2xChampSku = isChamp && bulkQty === 2 && Boolean(this.findMenuItem('2x Ollas Champurrado (192oz · 40 Min Prep)'))
      const targetSku = isChamp
        ? use2xChampSku
          ? '2x Ollas Champurrado (192oz · 40 Min Prep)'
          : 'Champurrado To-Go Box (96oz)'
        : 'Olla Café de olla'
      const lineQty = use2xChampSku ? 1 : bulkQty
      const oosBulk = this.checkOutOfStockViolation(targetSku)
      if (oosBulk) {
        const lbl = this.lang === 'en' ? oosBulk.labelEn : oosBulk.labelEs
        const reply =
          this.lang === 'en'
            ? `I'm so sorry, we are currently out of ${lbl} today. Would you like another drink instead?`
            : `Disculpe, por el momento se nos agotó ${lbl}. ¿Le gustaría otra bebida?`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const existingCup = [...this.order.lines]
        .reverse()
        .find((l) =>
          isChamp
            ? /^champurrado$/i.test(l.name.trim())
            : /^caf[eé]\s+de\s+olla$/i.test(l.name.trim()) || /^coffee$/i.test(l.name.trim())
        )
      const isReplacementCue =
        Boolean(existingCup) &&
        /\b(?:no|mejor|en\s+vez|instead|cambia|cambiar|quise\s+decir|era|un\s+gal[oó]n|una\s+caja|una\s+olla|gal[oó]n)\b/i.test(
          customerText
        )
      const out = isReplacementCue && existingCup
        ? applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            { line_id: existingCup.lineId, item_name: targetSku, quantity: lineQty },
            this.buildToolOpts(customerText)
          )
        : applyKoreTool(
            this.order,
            this.menu,
            'add_item',
            { item_name: targetSku, quantity: lineQty },
            this.buildToolOpts(customerText)
          )
      if (out.result.ok) {
        this.order = out.state
        this.pending = null
        toolsExecuted.push(`${isReplacementCue ? 'update_item' : 'add_item'}(${lineQty}x ${targetSku})`)
        const ack = this.nextAck(this.lang)
        const desc = isChamp
          ? bulkQty === 1
            ? this.lang === 'en'
              ? 'one champurrado to-go box with six cups'
              : 'una caja de champurrado para llevar con seis vasos'
            : this.lang === 'en'
              ? `${bulkQty} champurrado to-go boxes`
              : `${bulkQty} ollas de champurrado para llevar`
          : bulkQty === 1
            ? this.lang === 'en'
              ? 'one café de olla to-go box'
              : 'una olla de café de olla para llevar'
            : this.lang === 'en'
              ? `${bulkQty} café de olla to-go boxes`
              : `${bulkQty} ollas de café de olla para llevar`
        const reply = `${ack}, ${desc}. ${this.nextTailPrompt()}`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }

    // ─── FAST-PATH #2e: Corrección rápida Side Order -> Burrito Rice/Beans (Orden #719: "Burrito.") ───
    if (!this.pending && this.order.lines.length > 0) {
      const lastLine = this.order.lines[this.order.lines.length - 1]
      const lastIsSideBeansOrRice =
        /\b(?:side\s+order|beans|rice|frijol|arroz)\b/i.test(lastLine.name) && !/\bburrito\b/i.test(lastLine.name)
      const isBurritoCorrection =
        /^(?:(?:no|no\s+no|un|una|el|es|era|mejor|dije|quiero|pero)\s*,?\s*)*burrito(?:\s+de\s+(?:arroz\s+y\s+frijol(?:es)?|frijol(?:es)?\s+y\s+arroz|frijol(?:es)?\s+con\s+arroz))?(?:\s*,?\s*(?:por\s+favor|please))?[.!?]*$/i.test(
          norm
        )
      if (lastIsSideBeansOrRice && isBurritoCorrection) {
        const out = applyKoreTool(
          this.order,
          this.menu,
          'update_item',
          { line_id: lastLine.lineId, item_name: 'Burrito Rice/Beans' },
          this.buildToolOpts('Burrito Rice/Beans regular')
        )
        if (out.result.ok) {
          this.order = out.state
          toolsExecuted.push(`update_item(${lastLine.lineId}:Burrito Rice/Beans)`)
          const ack = this.nextAck(this.lang)
          const reply =
            this.lang === 'en'
              ? `${ack}, changed that to a rice and beans burrito. ${this.nextTailPrompt()}`
              : `${ack}, lo cambié a un burrito de arroz y frijol. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
    }

    // ─── FAST-PATH #2e2: Corrección inmediata de platillo recién mal escuchado (#30: "Super Burrito de asada" -> "Super Mulita" / "Mulita, mulita") ───
    if (!this.pending && this.lastAddedLineId && this.order.lines.length > 0 && Date.now() - this.lastAddedAtMs <= 25_000) {
      const lastLine = this.order.lines[this.order.lines.length - 1]
      if (lastLine && lastLine.lineId === this.lastAddedLineId && !ANY_DRINK_LINE_RE.test(lastLine.name)) {
        const lastMeats = extractCanonicalMeats(lastLine.name)
        const lastDishNorm = normalizeKoreText(lastLine.name)
        const lastDishFam = /\bburrito\b/.test(lastDishNorm)
          ? 'Burrito'
          : /\bmulita\b/.test(lastDishNorm)
            ? 'Mulita'
            : /\bquesadilla\b/.test(lastDishNorm)
              ? 'Quesadilla'
              : /\btorta\b/.test(lastDishNorm)
                ? 'Torta'
                : /\bsope\b/.test(lastDishNorm)
                  ? 'Sope'
                  : /\btaco\b/.test(lastDishNorm)
                    ? 'Taco'
                    : null
        const turnMeatsBare = extractCanonicalMeats(norm)
        // Eco aislado de la misma carne inmediatamente tras reemplazo ("de asada?" cuando L1 ya es Super Mulita Asada)
        if (
          lastMeats.length === 1 &&
          turnMeatsBare.length === 1 &&
          turnMeatsBare[0] === lastMeats[0] &&
          /^(?:(?:si|yes|de|con|of)\s+)?(?:carne\s+asada|al\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)[.!?]*$/i.test(norm)
        ) {
          const ack = this.nextAck(this.lang)
          const reply =
            this.lang === 'en'
              ? `${ack}, ${lastMeats[0].toLowerCase()}. ${this.nextTailPrompt()}`
              : `${ack}, de ${lastMeats[0].toLowerCase()}. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
        // Guardia Orden #222 (v1.5.2): carne distinta suelta ("carnitas", "al pastor") SIN palabra de cambio/reemplazo
        // JAMÁS debe sobrescribir la carne de la última línea confirmada -> preguntar qué platillo quiere de esa carne en 0 ms!
        if (
          turnMeatsBare.length === 1 &&
          (lastMeats.length !== 1 || turnMeatsBare[0] !== lastMeats[0]) &&
          /^(?:(?:de|con|of|a|an|un|una)\s+)?(?:carne\s+asada|al\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|steak)[.!?]*$/i.test(
            norm
          )
        ) {
          const bareMeat = turnMeatsBare[0]
          const meatSpoken =
            this.lang === 'en'
              ? bareMeat === 'Pollo'
                ? 'chicken'
                : bareMeat === 'Pastor'
                  ? 'al pastor'
                  : bareMeat.toLowerCase()
              : bareMeat === 'Pastor'
                ? 'al pastor'
                : bareMeat.toLowerCase()
          this.pending = {
            kind: 'dish_for_meat',
            rawDishName: bareMeat,
            meat: bareMeat,
            quantity: 1,
            askedAtMs: Date.now(),
          }
          toolsExecuted.push(`guard:bare_meat_no_overwrite(${bareMeat})`)
          const reply =
            this.lang === 'en'
              ? `What would you like with ${meatSpoken} — tacos, a sope, burrito, or quesadilla?`
              : `¿Qué platillo le gustaría de ${meatSpoken}: tacos, sope, burrito o quesadilla?`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
        // Corrección explícita de platillo (Guardia Orden #222 v1.5.2): EXIGE palabra de corrección explícita
        // ("no/mejor/dije/actually/instead/change/make it/i meant") O repetición insistente ("mulita, mulita").
        // JAMÁS reemplaza silenciosamente el carrito ante un sustantivo limpio ("Super Quesadilla") que pide otro platillo!
        const bareDishWithCueRe =
          /^(?:(?:no|no\s+no|mejor|dije|era|quise\s+decir|perdon|sorry|actually|instead|change(?:\s+it)?(?:\s+to)?|make\s+it|i\s+meant|not\s+\w+)\s*,?\s*)+(super\s+|regular\s+)?(mulita|burrito|quesadilla|torta|sope|taco)(?:\s*,?\s*\2)?[.!?]*$/i
        const bareDishInsistentRepeatRe =
          /^(super\s+|regular\s+)?(mulita|burrito|quesadilla|torta|sope|taco)\s*,?\s*\2[.!?]*$/i
        const bareMatch = bareDishWithCueRe.exec(norm) || bareDishInsistentRepeatRe.exec(norm)
        if (lastDishFam && lastMeats.length === 1 && bareMatch && turnMeatsBare.length === 0) {
          const newDishCap = bareMatch[2][0].toUpperCase() + bareMatch[2].slice(1).toLowerCase()
          if (newDishCap !== lastDishFam) {
            const tierWord = (bareMatch[1] || '').trim().toLowerCase()
            const baseTarget = `${newDishCap} ${lastMeats[0]}`
            const wantSuper =
              (tierWord === 'super' || (tierWord !== 'regular' && /\bsuper\b/i.test(lastLine.name))) &&
              this.itemHasSuperCounterpart(baseTarget)
            const targetSku = wantSuper ? `Super ${baseTarget}` : baseTarget
            const out = applyKoreTool(
              this.order,
              this.menu,
              'update_item',
              { line_id: lastLine.lineId, item_name: targetSku },
              this.buildToolOpts(`${targetSku} ${wantSuper ? 'super' : 'regular'}`)
            )
            if (out.result.ok) {
              this.order = out.state
              this.syncSessionMeatTierFromOrder()
              this.recordTierPreferenceIfMeat(targetSku)
              this.lastAddedAtMs = Date.now()
              toolsExecuted.push(`update_item:dish_fix(${lastLine.lineId}:${targetSku})`)
              const updatedLine = this.order.lines.find((l) => l.lineId === lastLine.lineId)
              const spoken = formatKoreSpokenOrderReadback(
                { ...this.order, lines: updatedLine ? [updatedLine] : [] },
                { lang: this.lang, includeTotal: false }
              ).itemsReadback
              const reply =
                this.lang === 'en'
                  ? `Sorry about that, changed it to ${spoken}. ${this.nextTailPrompt()}`
                  : `Disculpe, lo cambié a ${spoken}. ${this.nextTailPrompt()}`
              return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
            }
          }
        }
      }
    }

    // ─── FAST-PATH #2e3 (v1.5.5, Orden #807): Corrección inmediata de burrito sin carne ("No, no, no, solamente frijoles" / "Only beans" / "Solo frijol y queso") -> 0 ms! ───
    if (!this.pending && this.order.lines.length > 0 && !CUSTOMER_QUESTION_RE.test(customerText)) {
      const targetMeatlessBurrito = [...this.order.lines]
        .reverse()
        .find((l) =>
          /^(?:super\s+)?burrito\s+(?:beans\/cheese\/rice|beans\/rice\/cheese|beans\/cheese|rice\/beans|vegetariano)$/i.test(l.name.trim())
        )
      const hasOtherDishOrDrinkInTurn =
        /\b(?:tacos?|tortas?|sopes?|quesadillas?|mulitas?|nachos?|platos?|horchatas?|jamaicas?|tamarindos?|champurrados?|cocas?|cokes?|sprites?|fantas?|caf[eé]s?|coffees?|aguas?)\b/i.test(
          norm
        )
      if (targetMeatlessBurrito && !hasOtherDishOrDrinkInTurn && extractCanonicalMeats(norm).length === 0) {
        const mbHasNoRiceNeg = /\b(?:sin|no|without)\s+(?:el\s+|nada\s+de\s+)?(?:arroz|rice)\b/i.test(norm)
        const mbHasNoCheeseNeg = /\b(?:sin|no|without)\s+(?:el\s+|nada\s+de\s+)?(?:queso|cheese)\b/i.test(norm)
        const mbHasBeans = /\b(?:frijol(?:es)?|beans?)\b/i.test(norm) && !/\b(?:sin|no|without)\s+(?:los?\s+)?(?:frijol(?:es)?|beans?)\b/i.test(norm)
        const mbHasRice = /\b(?:arroz|rice)\b/i.test(norm) && !mbHasNoRiceNeg
        const mbHasCheese = /\b(?:queso|cheese)\b/i.test(norm) && !mbHasNoCheeseNeg
        const mbHasCreamOrGuac = /\b(?:crema|sour\s*cream|guacamole|guac|aguacate)\b/i.test(norm)
        const mbHasCorrectionCue =
          /\b(?:no|solo|solamente|pur[oa]|nom[aá]s|nada\s+m[aá]s|only|just|sin|without|mejor|instead|en\s+vez|dije|era)\b/i.test(norm)
        if (mbHasCorrectionCue && !mbHasCreamOrGuac) {
          let nextSku: string | null = null
          let nextMods: string[] = []
          if ((mbHasBeans && !mbHasRice && !mbHasCheese) || (mbHasNoRiceNeg && mbHasNoCheeseNeg)) {
            nextSku = 'Burrito Rice/Beans'
            nextMods = ['No Rice']
          } else if (mbHasBeans && mbHasCheese && !mbHasRice) {
            nextSku = 'Burrito Beans/Cheese'
            nextMods = []
          } else if (mbHasBeans && mbHasRice && !mbHasCheese) {
            nextSku = 'Burrito Rice/Beans'
            nextMods = []
          }
          if (nextSku) {
            const out = applyKoreTool(
              this.order,
              this.menu,
              'update_item',
              { line_id: targetMeatlessBurrito.lineId, replace_item_name: nextSku, modifiers: nextMods, replace: true },
              this.buildToolOpts(`${nextSku} ${nextMods.join(' ')} regular`)
            )
            if (out.result.ok) {
              this.order = out.state
              this.hadCorrectionOrEditInSession = true
              this.lastAddedLineId = targetMeatlessBurrito.lineId
              this.lastAddedAtMs = Date.now()
              toolsExecuted.push(
                `update_item:meatless_burrito_fix(${targetMeatlessBurrito.lineId}:${nextSku}${nextMods.length ? `[${nextMods.join(',')}]` : ''})`
              )
              const updatedLine = this.order.lines.find((l) => l.lineId === targetMeatlessBurrito.lineId)
              const spoken = formatKoreSpokenOrderReadback(
                { ...this.order, lines: updatedLine ? [updatedLine] : [] },
                { lang: this.lang, includeTotal: false }
              ).itemsReadback
              const reply =
                this.lang === 'en'
                  ? `Sorry about that, I changed it to ${spoken}. ${this.nextTailPrompt()}`
                  : `Disculpe, lo cambié a ${spoken}. ${this.nextTailPrompt()}`
              return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
            }
          }
        }
      }
    }

    // ─── FAST-PATH #2e4 (v1.5.5, 6:51 PM "De lengua." con carrito vacío): carne suelta sin platillo -> dish_for_meat en 0 ms (jamás "¿de qué carne para su lengua?") ───
    if (!this.pending && this.order.lines.length === 0) {
      const bareMeatEmpty = extractCanonicalMeats(norm)
      if (
        bareMeatEmpty.length === 1 &&
        /^(?:(?:de|con|of|a|an|un|una)\s+)?(?:carne\s+asada|al\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|steak)[.!?]*$/i.test(
          norm
        )
      ) {
        const bareMeat = bareMeatEmpty[0]
        const meatSpoken =
          this.lang === 'en'
            ? bareMeat === 'Pollo'
              ? 'chicken'
              : bareMeat === 'Pastor'
                ? 'al pastor'
                : bareMeat.toLowerCase()
            : bareMeat === 'Pastor'
              ? 'al pastor'
              : bareMeat.toLowerCase()
        this.pending = {
          kind: 'dish_for_meat',
          rawDishName: bareMeat,
          meat: bareMeat,
          quantity: 1,
          askedAtMs: Date.now(),
        }
        toolsExecuted.push(`guard:bare_meat_empty_cart(${bareMeat})`)
        const reply =
          this.lang === 'en'
            ? `What would you like with ${meatSpoken} — tacos, a sope, burrito, or quesadilla?`
            : `¿Qué platillo le gustaría de ${meatSpoken}: tacos, sope, burrito o quesadilla?`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }

    // ─── FAST-PATH #2f: Seguimiento de nota de hielo sobre la última bebida fría ("Poco hielo", "Sin hielo", Orden #714) ───
    if (!this.pending && this.order.lines.length > 0 && isModifierOnlyTurn(customerText)) {
      const iceOnlyNote = extractIceNote(customerText)
      const strippedIce = norm
        .replace(/\b(?:con|with|por\s+favor|please|poco|poquito|poquita|pocos|un\s+poco\s+de|no\s+mucho|menos|light|easy|little|less|sin|no|without|cero|zero|nada\s+de|extra|mucho|mas|more|aparte|on\s+the\s+side|al\s+lado|de|hielo|ice|y|and|el|la|en|for\s+the\s+drink|en\s+la\s+bebida)\b/gi, ' ')
        .replace(/[^a-z0-9]+/gi, ' ')
        .trim()
      if (iceOnlyNote && !strippedIce) {
        const lastColdDrink = [...this.order.lines].reverse().find((l) => COLD_DRINK_LINE_RE.test(l.name))
        if (lastColdDrink) {
          const nextNotes = appendNoteUnique(lastColdDrink.notes, iceOnlyNote)
          const out = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            { line_id: lastColdDrink.lineId, notes: nextNotes },
            this.buildToolOpts(customerText)
          )
          if (out.result.ok) {
            this.order = out.state
            toolsExecuted.push(`update_item(${lastColdDrink.lineId}:note=${iceOnlyNote})`)
            const ack = this.nextAck(this.lang)
            const iceSpoken =
              this.lang === 'en'
                ? iceOnlyNote === 'Sin hielo'
                  ? 'no ice'
                  : iceOnlyNote === 'Poco hielo'
                    ? 'light ice'
                    : iceOnlyNote === 'Extra hielo'
                      ? 'extra ice'
                      : 'ice on the side'
                : iceOnlyNote.toLowerCase()
            const reply = `${ack}, ${iceSpoken}. ${this.nextTailPrompt()}`
            return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
        }
      }
    }

    // ─── FAST-PATH #2g (Orden #222): Upgrade 0 ms de último Burrito -> "Meat Only [Super] Burrito" ("No rice. Can I make it all meat?") ───
    if (
      !this.pending &&
      this.order.lines.length > 0 &&
      MEAT_ONLY_BURRITO_CUE_RE.test(customerText) &&
      !/\b(?:not|no)\s+(?:only|just|solo|pura)\s+(?:the\s+|la\s+)?(?:meat|carne)\b/i.test(customerText) &&
      !EXTRA_DISH_ONLY_RE.test(customerText) &&
      !/\b(?:double|doble|extra|side|orden\s+de)\b/i.test(customerText)
    ) {
      const lastBurrito = [...this.order.lines]
        .reverse()
        .find((l) => /^(?:super\s+)?burrito\b/i.test(l.name) && !/^meat\s+only\b/i.test(l.name) && !this.isMeatlessMenuItem(l.name))
      if (lastBurrito) {
        const moTarget = this.findMenuItem(`Meat Only ${lastBurrito.name}`)
        if (moTarget) {
          const validExtraMods = extractTurnExplicitModifiersForItem(customerText, moTarget.name, moTarget).filter(
            (m) => !/^no\s+(?:rice|beans|arroz|frijol(?:es)?)$/i.test(normalizeKoreText(m))
          )
          const tierHint = /\bsuper\b/i.test(moTarget.name) ? 'super' : 'regular'
          const out = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            {
              line_id: lastBurrito.lineId,
              item_name: moTarget.name,
              ...(validExtraMods.length > 0 ? { add_modifiers: validExtraMods } : {}),
            },
            this.buildToolOpts(`${customerText} ${tierHint}`)
          )
          if (out.result.ok) {
            this.order = out.state
            this.lastAddedLineId = lastBurrito.lineId
            this.lastAddedAtMs = Date.now()
            toolsExecuted.push(`update_item:fast_meat_only(${lastBurrito.lineId}->${moTarget.name})`)
            const updatedLine = this.order.lines.find((l) => l.lineId === lastBurrito.lineId)
            const spoken = formatKoreSpokenOrderReadback(
              { ...this.order, lines: updatedLine ? [updatedLine] : [] },
              { lang: this.lang, includeTotal: false }
            ).itemsReadback
            const reply = `${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}`
            return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
        }
      }
    }

    // ─── FAST-PATH #3: Resolver aclaración pendiente en 0 ms (si no trae ítems extra ni modificadores complejos) ───
    if (this.pending) {
      const resolvedFast = this.tryResolvePendingFast(customerText, norm, toolsExecuted, askedTotal)
      if (resolvedFast) {
        return this.finishTurn(
          resolvedFast.reply,
          toolsExecuted,
          Boolean(resolvedFast.shouldCloseSession),
          resolvedFast.closeReason,
          true,
          t0,
          customerAskedOunces,
          askedTotal,
          resolvedFast.clipKey
        )
      }
    }

    // ─── FAST-PATH #3a (v1.5.7, Orden #1110): "uno y uno regular" / "one regular and one super" tras 2x Super <comida> ───
    // JAMÁS dejar que el LLM confunda "regular" con una bebida ("¿La prefiere mediana o grande?").
    if (
      !this.pending &&
      /^(?:(?:un[ao]|1|one)\s*,?\s*)?(?:(?:un[ao]|1|one)\s+(?:y|and)\s+(?:un[ao]|1|one)\s+regular|(?:un[ao]|1|one)\s+regular\s+(?:y|and)\s+(?:un[ao]|1|one)\s+super|(?:un[ao]|1|one)\s+super\s+(?:y|and)\s+(?:un[ao]|1|one)\s+regular)[.!?]*$/i.test(norm)
    ) {
      const superFood = [...this.order.lines].reverse().find(
        (l) => /^Super\s+(Burrito|Quesadilla|Mulita)\s+/i.test(l.name) && l.quantity >= 2
      )
      if (superFood) {
        const regName = superFood.name.replace(/^Super\s+/i, '')
        const updOut = applyKoreTool(
          this.order,
          this.menu,
          'update_item',
          { line_id: superFood.lineId, quantity: superFood.quantity - 1 },
          this.buildToolOpts(customerText)
        )
        const addOut = updOut.result.ok
          ? applyKoreTool(
              updOut.state,
              this.menu,
              'add_item',
              { item_name: regName, quantity: 1, modifiers: superFood.modifiers, notes: superFood.notes || '' },
              this.buildToolOpts(customerText)
            )
          : null
        if (updOut.result.ok && addOut?.result.ok) {
          this.order = addOut.state
          this.hadCorrectionOrEditInSession = true
          toolsExecuted.push(`split_tier:fast(${superFood.name}->1x ${regName})`)
          const keptLine = this.order.lines.find((l) => l.lineId === superFood.lineId)
          const addedLine = this.order.lines[this.order.lines.length - 1]
          const spoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: [keptLine, addedLine].filter((l): l is NonNullable<typeof l> => Boolean(l)) },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const reply =
            this.lang === 'en'
              ? `Got it, ${spoken}. Anything else?`
              : `Claro, ${spoken}. ¿Algo más?`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
    }

    // ─── FAST-PATH #3b (v1.5.5, Orden #883): Respuesta inmediata en 0 ms a "¿Cuánto va a ser?" / "¿Cuánto es?" / "How much is it?" ───
    // Da el total exacto con impuesto (10.25%) tanto con carrito activo como durante aclaraciones pendientes (`drink_size` / `tier`),
    // sin que `clarify_drink_size` borre u oculte jamás la respuesta de precio/total.
    const askedTotalFast = this.tryAnswerTotalOrPendingPriceFast(customerText, norm, askedTotal, toolsExecuted)
    if (askedTotalFast) {
      return this.finishTurn(
        askedTotalFast.reply,
        toolsExecuted,
        false,
        undefined,
        true,
        t0,
        customerAskedOunces,
        true
      )
    }

    // ─── OPCIÓN 2 (CERO BLOQUEO): si había pending.kind === 'tier' y el cliente cierra o cambia a otro platillo (incluso misma familia con otra carne o "otro"/"let me have one") sin decir Super -> auto-Regular ───
    let autoResolvedRegularPrefix = ''
    if (this.pending?.kind === 'tier') {
      // Fix Orden #816 (v1.5.5): "Regular" cortado al desmutear ("...lar") puede transcribirse como "flan" aislado (sin artículo "un flan"/"a flan").
      // Jamás auto-agregar un Flan fantasma ($4.79) ante una palabra suelta "flan"/"plan"/"blan" justo tras "¿Regular o Super?" -> re-confirmar tier en 0 ms!
      if (/^(?:flan|plan|blan|lar|ular|reg)[.!?]*$/i.test(norm)) {
        this.pending = { ...this.pending, askedAtMs: Date.now() }
        toolsExecuted.push(`guard:tier_mishear_reask(${norm})`)
        const reply =
          this.lang === 'en'
            ? "Sorry, I didn't catch that — would you like that Regular or Super?"
            : 'Disculpe, no le escuché bien — ¿lo prefiere Regular o Super?'
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const mentionsTierChoice = /\b(?:super|supreme|suprem[ao]|regular|normal|sencill[ao]|chico|chica|small|grande|large)\b/i.test(norm)
      const pendingFam = getTierFamily(this.pending.rawDishName)
      const mentionsSamePendingFamily = pendingFam ? getTierFamily(customerText) === pendingFam : false
      const pendingMeats = extractCanonicalMeats(`${this.pending.rawDishName} ${this.pending.meat || ''}`)
      const turnMeats = extractCanonicalMeats(norm)
      const mentionsDifferentMeat =
        pendingMeats.length > 0 && turnMeats.length > 0 && !turnMeats.some((m) => pendingMeats.includes(m))
      const explicitNewItemCue =
        /\b(?:otro|otra|another|also|tambi[eé]n|adem[aá]s|let\s+me\s+(?:have|get)\s+(?:a|an|one|two|three|\d+)|can\s+i\s+(?:also\s+)?(?:have|get)\s+(?:a|an|one|two|three|\d+)|me\s+(?:da|das|puede\s+dar)\s+(?:un|una|otro|otra|dos|tres|\d+))\b/i.test(
          norm
        )
      const switchedToNewItem =
        EXTRA_DISH_ONLY_RE.test(customerText) &&
        (!mentionsSamePendingFamily || mentionsDifferentMeat || explicitNewItemCue)
      if (!mentionsTierChoice && (DONE_PHRASE_RE.test(customerText) || switchedToNewItem)) {
        const autoRes = this.autoResolvePendingTierAsRegular(toolsExecuted)
        if (autoRes) {
          const addedLine = this.order.lines[this.order.lines.length - 1]
          if (addedLine) {
            autoResolvedRegularPrefix = formatKoreSpokenOrderReadback(
              { ...this.order, lines: [addedLine] },
              { lang: this.lang, includeTotal: false }
            ).itemsReadback
          }
        }
      }
    }

    // Si había pending.kind === 'drink_size' ("one jamaica" -> "Medium or Large?") y el cliente cambia a pedir comida ("dos mulitas", "four super burritos")
    // sin decir tamaño ni mencionar la bebida pendiente -> liberar pending para atender el platillo en vez de repetir "Medium or Large?" en bucle (08:16 AM)!
    if (this.pending?.kind === 'drink_size') {
      const mentionsSizeWord = /\b(?:mediana?s?|medium|med|22\s*oz|grandes?|large|lg|32\s*oz|regular|normal|chica?s?|pequen[ao]s?|small)\b/i.test(norm)
      const pendingDrinkNorm = normalizeKoreText(this.pending.rawDishName)
      const mentionsPendingDrink = Boolean(pendingDrinkNorm && norm.includes(pendingDrinkNorm))
      const mentionsNewFoodDish =
        EXTRA_DISH_ONLY_RE.test(customerText) &&
        /\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|nachos?|platos?|taco\s+plates?|flans?|cheesecakes?|huevos?|eggs?)\b/i.test(
          customerText
        )
      if (!mentionsSizeWord && !mentionsPendingDrink && mentionsNewFoodDish) {
        // Fix v1.5.6 (Auto #3 live): si el cliente afirma ("Yes, and then can I get a Super Quesadilla?") ante "¿Mediana o grande?",
        // agregar la bebida en tamaño guardado/Mediana y — si el platillo nuevo viene sin carne — preguntar carne en 0 ms
        // (sin pasar al LLM para que jamás duplique la bebida ni se coma la Super Quesadilla!).
        let autoAddedDrinkReadback = ''
        let autoAddedDrinkName = ''
        if (/^(?:yes|yeah|yep|yup|si|sí|ok|okay|sure|claro)\b/i.test(norm)) {
          const fallbackSize = this.pending.drinkSize === 'large' ? 'Large' : 'Medium'
          const targetDrink = normalizeDrinkItemName(`${fallbackSize} ${this.pending.rawDishName}`, { allowColaRegular: true })
          const drinkOut = applyKoreTool(
            this.order,
            this.menu,
            'add_item',
            {
              item_name: targetDrink,
              quantity: this.pending.quantity || 1,
              modifiers: this.pending.modifiers || [],
              notes: this.pending.notes || '',
            },
            this.buildToolOpts(`${targetDrink} ${fallbackSize.toLowerCase()}`)
          )
          if (drinkOut.result.ok) {
            this.order = drinkOut.state
            autoAddedDrinkName = targetDrink
            const addedDrink = this.order.lines[this.order.lines.length - 1]
            if (addedDrink) {
              autoAddedDrinkReadback = formatKoreSpokenOrderReadback(
                { ...this.order, lines: [addedDrink] },
                { lang: this.lang, includeTotal: false }
              ).itemsReadback
              autoResolvedRegularPrefix = autoAddedDrinkReadback
            }
            toolsExecuted.push(`add_item:auto_drink_food_switch(${this.pending.quantity || 1}x ${targetDrink})`)
          }
        }
        this.pending = null
        toolsExecuted.push('pending:cleared_drink_size_on_food_switch')

        // Fast-Path determinista 0 ms para 1 platillo nuevo sin carne tras bebida (ej. "Super Quesadilla", "dos Super Mulitas", "un burrito")
        const dishHit = /\b((?:super\s+)?(?:quesadillas?|mulitas?|burritos?|tacos?|tortas?|sopes?|nachos?|platos?))\b/i.exec(norm)
        const hasMeatInTurn = /\b(?:asada|carne\s+asada|steak|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana|queso|cheese|frijol|beans?|arroz|rice|veggie|vegetariano)\b/i.test(norm)
        if (autoAddedDrinkName && dishHit && !hasMeatInTurn && !looksMultiItemTurn) {
          const rawDishTok = dishHit[1].trim()
          const hasSuper = /\bsuper\b/i.test(rawDishTok)
          const dishBase = rawDishTok.replace(/\bsuper\s+/i, '').toLowerCase()
          const canonicalBase =
            /^quesadilla/.test(dishBase)
              ? 'Quesadilla'
              : /^mulita/.test(dishBase)
                ? 'Mulita'
                : /^burrito/.test(dishBase)
                  ? 'Burrito'
                  : /^taco/.test(dishBase)
                    ? 'Taco'
                    : /^torta/.test(dishBase)
                      ? 'Torta'
                      : /^sope/.test(dishBase)
                        ? 'Sope'
                        : /^nachos/.test(dishBase)
                          ? 'Super Nachos'
                          : 'Plato'
          const dishLabel = hasSuper && canonicalBase !== 'Super Nachos' ? `Super ${canonicalBase}` : canonicalBase
          const dishQty = extractExplicitQuantityNearDish(customerText, dishLabel)
          this.pending = {
            kind: 'meat',
            rawDishName: dishLabel,
            quantity: dishQty,
            askedAtMs: Date.now(),
          }
          toolsExecuted.push(`clarify:meat_after_auto_drink(${dishQty}x ${dishLabel})`)
          const reply =
            this.lang === 'en'
              ? `${this.nextAck(this.lang)}, ${autoAddedDrinkReadback}. Which meat would you like for your ${dishLabel}?`
              : `${this.nextAck(this.lang)}, ${autoAddedDrinkReadback}. ¿De qué carne le gustaría su ${dishLabel}?`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      } else if (!mentionsSizeWord && DONE_PHRASE_RE.test(customerText)) {
        // Fix v1.5.3 (15:14 PM): si pidió "Jamaica" y ante "¿Mediana o grande?" responde "Es todo", resolver a tamaño guardado o Mediana y cerrar sin bucle!
        const fallbackSize = this.pending.drinkSize === 'large' ? 'Large' : 'Medium'
        const targetDrink = normalizeDrinkItemName(`${fallbackSize} ${this.pending.rawDishName}`, { allowColaRegular: true })
        const drinkOut = applyKoreTool(
          this.order,
          this.menu,
          'add_item',
          {
            item_name: targetDrink,
            quantity: this.pending.quantity || 1,
            modifiers: this.pending.modifiers || [],
            notes: this.pending.notes || '',
          },
          this.buildToolOpts(`${targetDrink} ${fallbackSize.toLowerCase()}`)
        )
        if (drinkOut.result.ok) {
          this.order = drinkOut.state
          toolsExecuted.push(`add_item:auto_drink_done(${this.pending.quantity || 1}x ${targetDrink})`)
        }
        this.pending = null
      }
    }

    // ─── FAST-PATH #4a (#1351): "No." / "No, gracias." tras "¿Algo de tomar?" significa "sin bebida", JAMÁS cerrar toda la orden! ───
    const lastKoreEntry = [...this.history].reverse().find((h) => h.role === 'kore')
    const lastAskedForDrink = Boolean(
      lastKoreEntry && /(?:¿?\s*algo\s+de\s+tomar\s*\?|anything\s+to\s+drink\s*\?)\s*$/i.test(lastKoreEntry.text.trim())
    )
    const lastAskedClosingFollowup = Boolean(
      lastKoreEntry &&
        /(?:¿?\s*algo\s+m[aá]s(?:\s+para\s+su\s+orden|\s+que\s+le\s+(?:gustar[ií]a\s+ordenar|pueda\s+servir))?\s*\?|¿?\s*qu[eé]\s+m[aá]s\s+le\s+(?:gustar[ií]a\s+ordenar|puedo\s+servir)\s*\?|¿?\s*algo\s+de\s+tomar\s*\?|anything\s+else(?:\s+for\s+your\s+order|\s+i\s+can\s+get\s+for\s+you)?\s*\?|what\s+else\s+(?:can\s+i\s+get|would\s+you\s+like)(?:\s+for\s+you|\s+to\s+order)?\s*\?|anything\s+to\s+drink\s*\?)\s*$/i.test(
          lastKoreEntry.text.trim()
        )
    )
    if (
      lastAskedForDrink &&
      !this.pending &&
      this.order.lines.length > 0 &&
      !DONE_PHRASE_RE.test(customerText) &&
      BARE_NO_DRINK_REPLY_RE.test(customerText)
    ) {
      const reply =
        this.lang === 'en'
          ? 'No problem, anything else for your order?'
          : 'Muy bien, ¿algo más para su orden?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #4b (v1.5.3, 15:14 PM): "Sí, una grande." / "Yes, a large." tras "¿Algo de tomar?" -> 0 ms guardando drinkSize! ───
    if (lastAskedForDrink && !this.pending && this.order.lines.length > 0) {
      const sizeOnlyMatch =
        /^(?:(?:si|yes|yeah|yep|claro|por\s+favor|please|ok|okay|me\s+das?|dame|quiero|can\s+i\s+get|i'?ll\s+(?:take|have))\s*,?\s*)*(?:(\d+|un|una|uno|a|an|one|dos|two|tres|three|cuatro|four)\s+)?(?:(?:bebida|drink|agua(?:\s+fresca)?|soda|refresco)s?\s+)?(grandes?|large|lg|32\s*oz|mediana?s?|medium|med|22\s*oz)(?:\s+(?:bebida|drink|agua(?:\s+fresca)?|soda|refresco)s?)?(?:\s*,?\s*(?:por\s+favor|please|gracias|thanks))?[.!?]*$/i.exec(
          norm
        )
      if (sizeOnlyMatch) {
        const rawQtyTok = (sizeOnlyMatch[1] || '').toLowerCase()
        const qtyNum =
          !rawQtyTok || rawQtyTok === 'a' || rawQtyTok === 'an' || rawQtyTok === 'un' || rawQtyTok === 'una' || rawQtyTok === 'uno'
            ? 1
            : NUMBER_WORD_MAP[rawQtyTok] ?? (Number.parseInt(rawQtyTok, 10) || 1)
        const isLg = /^(?:grandes?|large|lg|32\s*oz)$/i.test(sizeOnlyMatch[2])
        this.pending = {
          kind: 'drink_flavor',
          rawDishName: 'Agua Fresca',
          quantity: qtyNum > 0 && qtyNum < 15 ? qtyNum : 1,
          drinkSize: isLg ? 'large' : 'medium',
          notes: extractIceNote(customerText) || '',
          askedAtMs: Date.now(),
        }
        toolsExecuted.push(`clarify:drink_flavor_fast(${this.pending.quantity}x ${isLg ? 'Large' : 'Medium'})`)
        const reply =
          this.lang === 'en'
            ? `Sure, what flavor would you like for your ${isLg ? 'large' : 'medium'} drink?`
            : `Claro, ¿de qué sabor le gustaría su bebida ${isLg ? 'grande' : 'mediana'}?`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }

    // ─── FAST-PATH #4c (v1.5.3, Orden #201): "deme las cuatro entonces iguales al pastor" / "make them all pastor" -> 0 ms determinista! ───
    if (!this.pending && this.order.lines.length > 0 && !EXTRA_DISH_ONLY_RE.test(customerText)) {
      const unifyEs =
        /\b(?:las|los)\s+(\d+|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+(?:(?:entonces|mejor)\s+)?(?:iguales|todas|todos)\s+(?:(?:de|al)\s+)?(asada|carne\s+asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/i.exec(
          norm
        )
      const unifyEn =
        !unifyEs
          ? /\bmake\s+(?:them\s+)?all\s+(?:(\d+|two|three|four|five|six|seven|eight|nine|ten)\s+)?(?:of\s+them\s+)?(?:the\s+same\s+)?(asada|carne\s+asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/i.exec(
              norm
            )
          : null
      const uMatch = unifyEs || unifyEn
      if (uMatch) {
        const meatTok = uMatch[2].toLowerCase()
        const targetMeat = CANONICAL_MEAT_LABEL[meatTok]
        const foodLines = this.order.lines.filter((l) => !ANY_DRINK_LINE_RE.test(l.name))
        const families = Array.from(new Set(foodLines.map((l) => getTierFamily(l.name) || l.category).filter(Boolean)))
        if (targetMeat && foodLines.length > 0 && families.length === 1) {
          const famLines = foodLines
          const rawQ = (uMatch[1] || '').toLowerCase()
          const targetQty = rawQ
            ? NUMBER_WORD_MAP[rawQ] ?? (Number.parseInt(rawQ, 10) || famLines.reduce((s, l) => s + l.quantity, 0))
            : famLines.reduce((s, l) => s + l.quantity, 0)
          const anySuper = famLines.some((l) => /\bsuper\b/i.test(l.name))
          const fam = families[0]
          const baseDish =
            fam === 'mulita'
              ? anySuper ? 'Super Mulita' : 'Mulita'
              : fam === 'burrito'
                ? anySuper ? 'Super Burrito' : 'Burrito'
                : fam === 'quesadilla'
                  ? anySuper ? 'Super Quesadilla' : 'Quesadilla'
                  : famLines[0].name.replace(/\b(?:Asada|Pastor|Pollo|Cabeza|Lengua|Buche|Chorizo|Carnitas)\b/gi, '').trim()
          const targetSku = `${baseDish} ${targetMeat}`.replace(/\s{2,}/g, ' ').trim()
          const anchor = famLines.find((l) => normalizeKoreText(l.name) === normalizeKoreText(targetSku)) || famLines[0]
          const upd = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            { line_id: anchor.lineId, replace_item_name: targetSku, quantity: targetQty },
            this.buildToolOpts(customerText)
          )
          if ((upd.result as Record<string, unknown>).ok === true) {
            this.order = upd.state
            this.hadCorrectionOrEditInSession = true
            toolsExecuted.push(`update_item:unify_all(${anchor.lineId}:${targetQty}x ${targetSku})`)
            for (const extra of famLines) {
              if (extra.lineId === anchor.lineId) continue
              const rem = applyKoreTool(this.order, this.menu, 'remove_item', { line_id: extra.lineId }, this.buildToolOpts(customerText))
              if ((rem.result as Record<string, unknown>).ok === true) {
                this.order = rem.state
                toolsExecuted.push(`remove_item:unify_all(${extra.lineId})`)
              }
            }
            const updLine = this.order.lines.find((l) => l.lineId === anchor.lineId)
            const spoken = formatKoreSpokenOrderReadback(
              { ...this.order, lines: updLine ? [updLine] : [] },
              { lang: this.lang, includeTotal: false }
            ).itemsReadback
            const reply = `${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}`
            return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
        }
      }
    }

    // ─── FAST-PATH #4: CIERRE INMEDIATO EN "ES TODO" / "THAT'S IT" / "SOLAMENTE" / "THANK YOU." (tras "¿Algo más?") -> VENTANILLA (0 ms) ───
    // Valida estrictamente `conf.result.ok === true` (jamás cierra con salsa o ítem pendiente!) y consolida líneas idénticas.
    const hasConfirmableOrder =
      this.order.lines.length > 0 ||
      (this.order.sessionKind === 'driver_pickup' && (this.order.driverPickup?.orders.length || 0) > 0)
    const isClosingThanks = lastAskedClosingFollowup && THANKS_ONLY_RE.test(customerText)
    const isClippedEsTodo =
      lastAskedClosingFollowup && /^(?:esto|eso|todo|eso\s+es|ya\s+todo)[.!?]*$/i.test(norm)
    const lastAskedTotalOrDone = Boolean(
      lastKoreEntry &&
        /(?:o\s+ser[ií]a\s+todo\s*\?|or\s+is\s+that\s+everything\s*\?)\s*$/i.test(lastKoreEntry.text.trim())
    )
    const isTotalConfirmClose =
      lastAskedTotalOrDone &&
      /^(?:(?:si|sí|yes|yeah|yep|ok|okay|okey|bueno|perfecto|claro)\s*,?\s*)*(?:as[ií]\s+)?(?:est[aá]\s+bien|ser[ií]a\s+todo|es\s+todo|gracias|muchas\s+gracias|that'?s\s+(?:good|fine|ok|okay|great)|sounds\s+good|all\s+good|thank\s+you|thanks)(?:\s*,?\s*(?:gracias|muchas\s+gracias|thank\s+you|thanks))?[.!?]*$/i.test(
        customerText.trim()
      )

    const cancelSplitOrder2Re =
      /\b(?:cancelar?\s+la\s+segunda|nada\s+(?:para|en)\s+la\s+(?:segunda|orden\s+2)|cancel\s+(?:the\s+)?second\s+order|no\s+second\s+order|skip\s+(?:the\s+)?second\s+order|solo\s+la\s+primera(?:\s+orden)?|just\s+the\s+first\s+order)\b/i
    if (this.splitOrdersRequested && this.activeSplitOrderIndex === 2 && hasConfirmableOrder && !this.pending && cancelSplitOrder2Re.test(norm)) {
      this.splitOrdersRequested = false
      this.activeSplitOrderIndex = null
      toolsExecuted.push('split_order:cancelled_order_2')
      const opts = this.buildToolOpts(customerText)
      const conf = applyKoreTool(this.order, this.menu, 'confirm_order', {}, opts)
      if ((conf.result as Record<string, unknown>).ok === true && conf.state.status === 'confirmed') {
        this.order = conf.state
        return this.finishTurn(this.buildConsolidatedConfirmScript(askedTotal), toolsExecuted, true, 'order_confirmed', true, t0, customerAskedOunces, askedTotal)
      }
    }

    if ((DONE_PHRASE_RE.test(customerText) || isClosingThanks || isTotalConfirmClose || isClippedEsTodo) && hasConfirmableOrder && !this.pending) {
      // Fix v1.5.9 (S3): jamás cerrar toda la sesión antes de Orden 2 aunque el cliente pregunte el total de Orden 1!
      if (this.splitOrdersRequested && this.activeSplitOrderIndex === 1) {
        this.activeSplitOrderIndex = 2
        toolsExecuted.push('split_order:order_1_done_prompt_2')
        let reply: string
        if (askedTotal) {
          const order1Lines = this.order.lines.filter((l) => /\[Orden\s+1\]/i.test(l.notes || '') || !/\[Orden\s+2\]/i.test(l.notes || ''))
          const t1Totals = computeKoreTotals({ ...this.order, lines: order1Lines }, this.taxRatePct, {
            applyTacoTuesday: true,
            now: this.getSessionNow(),
          })
          reply =
            this.lang === 'en'
              ? `Got it, the first order with tax is ${formatKoreUsd(t1Totals.totalCents)}. What would you like for your second order?`
              : `Perfecto, la primera orden con impuesto es de ${formatKoreSpokenUsdEs(t1Totals.totalCents)}. ¿Qué le gustaría para la segunda orden?`
        } else {
          reply =
            this.lang === 'en'
              ? 'Got it for the first order! What would you like for your second order?'
              : 'Perfecto para la primera orden. ¿Qué le gustaría para la segunda orden?'
        }
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const opts = this.buildToolOpts(customerText)
      const conf = applyKoreTool(this.order, this.menu, 'confirm_order', {}, opts)
      this.order = conf.state
      const resObj = conf.result as Record<string, unknown>
      const errCode = String(resObj.error_code || resObj.error || '')
      const errMsg = String(resObj.message || '')
      toolsExecuted.push(`confirm_order:${resObj.ok === true ? 'ok' : errCode || 'err'}`)

      if (resObj.ok === true && this.order.status === 'confirmed') {
        const confirmScript = this.buildConsolidatedConfirmScript(askedTotal)
        return this.finishTurn(
          confirmScript,
          toolsExecuted,
          true,
          'order_confirmed',
          true,
          t0,
          customerAskedOunces,
          askedTotal
        )
      }
      // Si confirm_order fue rechazado (ej. salsa verde/roja pendiente en "con todo"), preguntar sin cerrar y auto-confirmar al responder!
      const clarifyReply = this.buildSafeReplyFromToolError(errCode, errMsg, '', {})
      const createdPending = this.pending as PendingClarification | null
      if (createdPending?.kind === 'salsa_color') {
        createdPending.confirmAfterResolve = true
      }
      const finalClarifyReply = autoResolvedRegularPrefix
        ? `${this.nextAck(this.lang)}, ${autoResolvedRegularPrefix}. ${clarifyReply}`
        : clarifyReply
      const pendingClipKey = autoResolvedRegularPrefix
        ? undefined
        : createdPending?.kind === 'salsa_color'
          ? this.lang === 'en'
            ? 'ask_salsa_en'
            : 'ask_salsa_es'
          : createdPending?.kind === 'tortilla'
            ? this.lang === 'en'
              ? 'ask_tortilla_en'
              : 'ask_tortilla_es'
            : undefined
      return this.finishTurn(
        finalClarifyReply,
        toolsExecuted,
        false,
        undefined,
        true,
        t0,
        customerAskedOunces,
        askedTotal,
        pendingClipKey
      )
    }

    // ─── FAST-PATH #5b: Desayunos cerrados (> 2:00 PM PT) — rechazo determinista sin preguntar Regular o Super ───
    const ptNow = getPacificTimeContext(this.getSessionNow())
    if (
      !ptNow.breakfastOpen &&
      !looksMultiItemTurn &&
      /\b(?:huevos?|eggs?|breakfast|desayuno|chorizo\s+con\s+huevo|jam[oó]n\s+con\s+huevo|machaca|chilaquiles)\b/i.test(customerText)
    ) {
      const reply =
        this.lang === 'en'
          ? 'Breakfast ends at 2 PM. What else can I get you?'
          : 'Desayunos solo hasta las 2 PM. ¿Qué más le ofrezco?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #5c (v1.5.0): Breakfast Burrito genérico sin proteína (0 ms + 1 ms RAM clip) ───
    if (
      !this.pending &&
      ptNow.breakfastOpen &&
      !looksMultiItemTurn &&
      /\b(?:breakfast\s+burritos?|burritos?\s+de\s+(?:desayuno|huevo))\b/i.test(customerText) &&
      !/\b(?:chorizo|jamon|ham|asada|steak|salchicha|sausage|wiener|mexicana|queso|cheese|machaca|papa|potato)\b/i.test(norm)
    ) {
      const bQty = extractExplicitQuantityNearDish(customerText)
      this.pending = {
        kind: 'breakfast_burrito',
        rawDishName: 'Breakfast Burrito',
        quantity: bQty,
        askedAtMs: Date.now(),
      }
      const reply =
        this.lang === 'en'
          ? 'Which breakfast burrito would you like: chorizo, ham, asada, sausage, a la mexicana, or egg and cheese?'
          : '¿De qué le gustaría su burrito de desayuno: chorizo, jamón, asada, salchicha, a la mexicana o huevo con queso?'
      return this.finishTurn(
        reply,
        toolsExecuted,
        false,
        undefined,
        true,
        t0,
        customerAskedOunces,
        askedTotal,
        this.lang === 'en' ? 'ask_breakfast_burrito_en' : 'ask_breakfast_burrito_es'
      )
    }

    // ─── FAST-PATH #5d (v1.5.0): Top 15 productos no-menú reales (0 ms — inmunes al filtro anti-ruido 09:32 AM) ───
    if (!this.pending && !looksMultiItemTurn) {
      const unavailReply = matchUnavailableNonMenuFast(customerText, this.lang)
      if (unavailReply) {
        toolsExecuted.push('fast:unavailable_non_menu')
        return this.finishTurn(unavailReply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }

    // ─── FAST-PATH #5: Bloqueo inmediato de productos/carnes agotados (86'd) en pedidos simples ───
    if (!looksMultiItemTurn) {
      const oosHit = this.checkOutOfStockViolation(customerText, { skipIfNegated: true })
      if (oosHit) {
        const itemLabel = this.lang === 'en' ? oosHit.labelEn : oosHit.labelEs
        const reply =
          this.lang === 'en'
            ? `I'm so sorry, we are currently out of ${itemLabel} today. Would you like a different option instead?`
            : `Disculpe, por el momento se nos agotó ${itemLabel}. ¿Le gustaría cambiarlo por otra opción?`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }

    // ─── FAST-PATH #6: 1-Ítem Simple Determinista (0–2 ms — tacos, tortas, burritos sin carne, solo queso, bebidas, super/regular) ───
    if (!this.pending && !looksMultiItemTurn) {
      const singleFast = this.tryFastPathSingleItem(customerText, norm, toolsExecuted, autoResolvedRegularPrefix)
      if (singleFast) {
        return this.finishTurn(
          singleFast.reply,
          toolsExecuted,
          false,
          undefined,
          true,
          t0,
          customerAskedOunces,
          askedTotal,
          singleFast.clipKey
        )
      }
    }

    // ─── CEREBRO LLM ESTRUCTURADO RÁPIDO (gemini-3.5-flash-lite + responseSchema + timeout 10s) ───
    const llmResult = await this.runStructuredLlmBrain(customerText, askedTotal, toolsExecuted, autoResolvedRegularPrefix)
    return this.finishTurn(
      llmResult.reply,
      toolsExecuted,
      llmResult.shouldClose,
      llmResult.closeReason,
      false,
      t0,
      customerAskedOunces,
      askedTotal,
      llmResult.clipKey,
      llmResult.shouldHandoffToCashier
        ? { shouldHandoffToCashier: true, handoffReason: llmResult.handoffReason || 'consecutive_confusion' }
        : undefined
    )
  }

  private computeProjectedTotalWithExtraItem(item: KoreMenuItem, quantity: number): number {
    const unitPriceCents = toKoreCents(item.price)
    const qty = Math.max(1, Math.round(quantity || 1))
    const lineTotalCents = unitPriceCents * qty
    const simState: KoreOrderState = {
      ...this.order,
      lines: [
        ...this.order.lines,
        {
          lineId: 'sim-price',
          itemGuid: item.guid,
          name: item.name,
          category: item.category,
          quantity: qty,
          basePrice: item.price,
          basePriceCents: unitPriceCents,
          unitPrice: item.price,
          unitPriceCents,
          modifiers: [],
          lineTotal: lineTotalCents / 100,
          lineTotalCents,
        },
      ],
    }
    return computeKoreTotals(simState, this.taxRatePct, { applyTacoTuesday: true, now: this.getSessionNow() }).totalCents
  }

  /**
   * Fix Orden #883 (v1.5.5): Responde el total exacto con impuesto (10.25%) en 0 ms ante
   * "¿Cuánto va a ser?" / "¿Cuánto es?" / "¿Cuánto llevo?" / "How much is it?" — tanto con carrito activo
   * como durante aclaraciones pendientes (`drink_size` o `tier`), sin que `clarify_drink_size` borre el precio.
   */
  private tryAnswerTotalOrPendingPriceFast(
    customerText: string,
    norm: string,
    askedTotal: boolean,
    toolsExecuted: string[]
  ): { reply: string } | null {
    const askedBarePrice =
      askedTotal || /^(?:(?:y|and|entonces|so)\s*,?\s*)?(?:¿?cu[aá]nto(?:\s+viene\s+siendo)?\??|how\s+much\??)[.!?]*$/i.test(norm)
    if (!askedBarePrice) return null
    if (DONE_PHRASE_RE.test(customerText)) return null
    if (MODIFIER_IN_REPLY_RE.test(customerText)) return null

    const p = this.pending
    const pendingDishStripRe =
      p?.rawDishName
        ? new RegExp(
            `\\b${p.rawDishName
              .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
              .replace(/\s+/g, '\\s+')}s?\\b`,
            'gi'
          )
        : null
    const textWithoutPendingDish = pendingDishStripRe
      ? customerText.replace(pendingDishStripRe, ' ')
      : customerText
    if (EXTRA_DISH_ONLY_RE.test(textWithoutPendingDish)) return null

    // Caso 1: Pregunta de total mientras falta definir tamaño de bebida ("una horchata" -> "¿Mediana o grande?" -> "¿Cuánto va a ser?")
    if (p?.kind === 'drink_size') {
      const medSku = this.findMenuItem(normalizeDrinkItemName(`Medium ${p.rawDishName}`, { allowColaRegular: true }))
      const lrgSku = this.findMenuItem(normalizeDrinkItemName(`Large ${p.rawDishName}`, { allowColaRegular: true }))
      if (medSku && lrgSku) {
        const qty = p.quantity || 1
        const medCents = this.computeProjectedTotalWithExtraItem(medSku, qty)
        const lrgCents = this.computeProjectedTotalWithExtraItem(lrgSku, qty)
        const drinkLabel = p.rawDishName.toLowerCase()
        this.pending = { ...p, askedAtMs: Date.now() }
        toolsExecuted.push(`fast:price_pending_drink_size(${medSku.name}|${lrgSku.name})`)
        if (this.order.lines.length > 0) {
          const reply =
            this.lang === 'en'
              ? `With the medium ${drinkLabel}, your total with tax is ${formatKoreUsd(medCents)}, and with the large it's ${formatKoreUsd(lrgCents)}. Would you like medium or large?`
              : `Con la ${drinkLabel} mediana su total con impuesto es de ${formatKoreSpokenUsdEs(medCents)}, y con la grande sería de ${formatKoreSpokenUsdEs(lrgCents)}. ¿La prefiere mediana o grande?`
          return { reply }
        }
        const reply =
          this.lang === 'en'
            ? `With tax, the medium ${drinkLabel} is ${formatKoreUsd(medCents)} and the large is ${formatKoreUsd(lrgCents)}. Which size would you like?`
            : `Con impuesto, la ${drinkLabel} mediana sale en ${formatKoreSpokenUsdEs(medCents)} y la grande en ${formatKoreSpokenUsdEs(lrgCents)}. ¿La prefiere mediana o grande?`
        return { reply }
      }
    }

    // Caso 2: Pregunta de total mientras falta definir Regular vs Super
    if (p?.kind === 'tier') {
      const regName = p.rawDishName.replace(/\bsuper\s+/gi, '').replace(/\s{2,}/g, ' ').trim()
      const regSku = this.findMenuItem(regName)
      const supSku = regSku ? findSuperCounterpartInMenu(regSku, this.menu) : null
      if (regSku && supSku) {
        const qty = p.quantity || 1
        const regCents = this.computeProjectedTotalWithExtraItem(regSku, qty)
        const supCents = this.computeProjectedTotalWithExtraItem(supSku, qty)
        this.pending = { ...p, askedAtMs: Date.now() }
        toolsExecuted.push(`fast:price_pending_tier(${regSku.name}|${supSku.name})`)
        if (this.order.lines.length > 0) {
          const reply =
            this.lang === 'en'
              ? `With the regular, your total with tax is ${formatKoreUsd(regCents)}, and with the super it's ${formatKoreUsd(supCents)}. Would you like Regular or Super?`
              : `Con el regular su total con impuesto es de ${formatKoreSpokenUsdEs(regCents)}, y con el super sería de ${formatKoreSpokenUsdEs(supCents)}. ¿Lo prefiere Regular o Super?`
          return { reply }
        }
        const reply =
          this.lang === 'en'
            ? `With tax, the regular is ${formatKoreUsd(regCents)} and the super is ${formatKoreUsd(supCents)}. Would you like Regular or Super?`
            : `Con impuesto, el regular sale en ${formatKoreSpokenUsdEs(regCents)} y el super en ${formatKoreSpokenUsdEs(supCents)}. ¿Lo prefiere Regular o Super?`
        return { reply }
      }
    }

    // Caso 3: Carrito activo con 1+ líneas — dar el total exacto con impuesto al instante!
    if (this.order.lines.length > 0) {
      const totalsNow = computeKoreTotals(this.order, this.taxRatePct, { applyTacoTuesday: true, now: this.getSessionNow() })
      const amtEs = formatKoreSpokenUsdEs(totalsNow.totalCents)
      const amtEn = formatKoreUsd(totalsNow.totalCents)
      toolsExecuted.push(`fast:quote_total(${amtEn})`)
      if (p?.kind === 'salsa_color') {
        this.pending = { ...p, askedAtMs: Date.now() }
        return {
          reply:
            this.lang === 'en'
              ? `Your total with tax is ${amtEn}. And would you like green or red salsa?`
              : `Su total con impuesto es de ${amtEs}. ¿Y la salsa la prefiere verde o roja?`,
        }
      }
      if (p?.kind === 'tortilla') {
        this.pending = { ...p, askedAtMs: Date.now() }
        return {
          reply:
            this.lang === 'en'
              ? `Your total with tax is ${amtEn}. And would you like corn or flour tortillas?`
              : `Su total con impuesto es de ${amtEs}. ¿Y sus tortillas de maíz o de harina?`,
        }
      }
      return {
        reply:
          this.lang === 'en'
            ? `Your total with tax is ${amtEn}. Would you like anything else, or is that everything?`
            : `Su total con impuesto es de ${amtEs}. ¿Le gustaría agregar algo más o sería todo?`,
      }
    }

    return null
  }

  private tryResolvePendingFast(
    customerText: string,
    norm: string,
    toolsExecuted: string[],
    askedTotal = false
  ): {
    reply: string
    clipKey?: string
    shouldCloseSession?: boolean
    closeReason?: 'order_confirmed' | 'customer_cancelled'
  } | null {
    const p = this.pending
    if (!p) return null

    // Orden #757 ("El super, ¿qué es lo que le ponen?"): JAMÁS auto-agregar en 0 ms si el cliente hizo una pregunta de ingredientes/precio — delegar al LLM para responderla primero!
    // Excepción Orden #883: si el cliente eligió tamaño/tier Y preguntó el total en la misma frase ("Mediana, ¿cuánto va a ser?"),
    // dejar pasar para agregar el platillo y dar el total exacto con impuesto en 0 ms (sin preguntas de ingredientes).
    const asksIngredientsOrDifference =
      /\b(?:qu[eé]\s+(?:lleva|llevan|trae|traen|tiene|tienen|hay|incluye|contiene|es)|qu[eé]\s+(?:es\s+lo\s+que\s+)?(?:le\s+)?(?:ponen|echan)|what'?s\s+(?:in|on)|what\s+(?:is|comes|goes|do\s+you\s+put)\s+(?:in|on)|comes?\s+with|includes?|diferencia|difference)\b/i.test(
        customerText
      )
    if (CUSTOMER_QUESTION_RE.test(customerText) && (!askedTotal || asksIngredientsOrDifference)) return null

    // Fix v1.5.9 (P5): un "No." aislado en pending='tier' es ambiguo ("¿no Super/solo Regular?" vs "quitar platillo"); aclarar en vez de borrar!
    if (p.kind === 'tier' && /^(?:no|nope|nah)[.!?]*$/i.test(customerText.trim())) {
      this.pending = { ...p, askedAtMs: Date.now() }
      toolsExecuted.push('clarify:tier_bare_no')
      const dishLabel = p.rawDishName.trim()
      const reply =
        this.lang === 'en'
          ? `Sorry, would you like the regular ${dishLabel}, or should we leave it off your order?`
          : `Disculpe, ¿prefiere ${dishLabel} regular o mejor lo quitamos de su orden?`
      return { reply }
    }

    // Si el cliente rechaza explícitamente el ítem pendiente ("Mejor no", "Never mind", "No gracias"), limpiar pending zombi
    if (REJECT_PENDING_RE.test(customerText)) {
      this.pending = null
      const reply =
        this.lang === 'en'
          ? 'No problem at all. Anything else I can get for you?'
          : 'Sin problema. ¿Algo más que le gustaría ordenar?'
      return { reply }
    }

    // 0) Respuesta de tamaño de bebida ("mediana", "grande", "regular", "chica", opcionalmente con "poco hielo" / "sin hielo") -> 0 ms!
    if (p.kind === 'drink_size') {
      const pendingDrinkRe = p.rawDishName
        ? new RegExp(`\\b${p.rawDishName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}s?\\b`, 'gi')
        : null
      if (EXTRA_DISH_ONLY_RE.test(pendingDrinkRe ? customerText.replace(pendingDrinkRe, ' ') : customerText)) return null
      const iceNote = extractIceNote(customerText)
      const cleanedNoIce = norm
        .replace(/\b(?:poco|poquito|poquita|pocos|un\s+poco\s+de|no\s+mucho|menos|light|easy|little|less|sin|no|without|cero|zero|nada\s+de|extra|mucho|mas|more|aparte|on\s+the\s+side|al\s+lado)\s+(?:de\s+)?(?:hielo|ice)\b/gi, ' ')
        .replace(/\b(?:hielo|ice)\s+(?:poco|poquito|light|easy|aparte)\b/gi, ' ')
        .trim()
      if (MODIFIER_IN_REPLY_RE.test(cleanedNoIce) && !/\b(?:regular|normal|mediana?s?|medium|grande|large|chica?s?|pequen[ao]s?|small)\b/i.test(cleanedNoIce)) {
        return null
      }
      const wantsLg = /\b(?:grandes?|large|lg|32\s*oz)\b/i.test(cleanedNoIce)
      const wantsMed = /\b(?:mediana?s?|medium|med|22\s*oz|regular|normal|chica?s?|pequen[ao]s?|small)\b/i.test(cleanedNoIce)
      if (wantsLg !== wantsMed) {
        const sizeEn = wantsLg ? 'Large' : 'Medium'
        const sizeCue = wantsLg ? 'grande' : 'mediana'
        const targetName = normalizeDrinkItemName(`${sizeEn} ${p.rawDishName}`, { allowColaRegular: true })
        const notes = appendNoteUnique(p.notes, iceNote)
        const out = applyKoreTool(
          this.order,
          this.menu,
          'add_item',
          { item_name: targetName, quantity: p.quantity || 1, modifiers: p.modifiers || [], notes },
          this.buildToolOpts(`${targetName} ${sizeCue}`)
        )
        if (out.result.ok) {
          this.order = out.state
          this.pending = null
          toolsExecuted.push(`add_item(${p.quantity || 1}x ${targetName})`)
          const addedLine = this.order.lines[this.order.lines.length - 1]
          const spoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: addedLine ? [addedLine] : [] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const ack = this.nextAck(this.lang)
          const alsoDone =
            /\b(?:ya\s+es\s+todo|es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|solamente(?:\s+eso)?|nada\s+m[aá]s|that'?s\s+(?:it|all|everything)|nothing\s+else)\b/i.test(
              customerText
            )
          if (alsoDone) {
            const conf = applyKoreTool(this.order, this.menu, 'confirm_order', {}, this.buildToolOpts(customerText))
            if ((conf.result as Record<string, unknown>).ok === true && conf.state.status === 'confirmed') {
              this.order = conf.state
              toolsExecuted.push('confirm_order:ok')
              return {
                reply: this.buildConsolidatedConfirmScript(askedTotal),
                shouldCloseSession: true,
                closeReason: 'order_confirmed',
              }
            }
          }
          if (askedTotal) {
            const totalsNow = computeKoreTotals(this.order, this.taxRatePct, { applyTacoTuesday: true, now: this.getSessionNow() })
            const totalClause =
              this.lang === 'en'
                ? `Your total with tax is ${formatKoreUsd(totalsNow.totalCents)}. Would you like anything else, or is that everything?`
                : `Su total con impuesto es de ${formatKoreSpokenUsdEs(totalsNow.totalCents)}. ¿Le gustaría agregar algo más o sería todo?`
            return { reply: `${ack}, ${spoken}. ${totalClause}` }
          }
          return { reply: `${ack}, ${spoken}. ${this.nextTailPrompt()}` }
        }
      }
      return null
    }

    // 0b) Respuesta de sabor de bebida fría / Agua Fresca ("horchata", "jamaica", "coca", "sprite", etc.) -> 0 ms!
    if (p.kind === 'drink_flavor') {
      if (
        EXTRA_DISH_ONLY_RE.test(
          customerText.replace(
            /\b(?:horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|aguas?\s+frescas?|coca(?:\s*cola)?s?|cokes?|diet\s*coke|coca\s+zero|sprites?|lemonades?|limonadas?|iced\s*teas?|fantas?)\b/gi,
            ''
          )
        )
      ) {
        return null
      }
      const flavorHit =
        /\bhorchatas?\b/i.test(norm)
          ? 'Horchata'
          : /\bjamaicas?\b/i.test(norm)
            ? 'Jamaica'
            : /\btamarindos?\b/i.test(norm)
              ? 'Tamarindo'
              : /\b(?:pinas?|pineapple)\b/i.test(norm)
                ? 'Piña'
                : /\b(?:coca\s*zero|coke\s*zero)\b/i.test(norm)
                  ? 'Coke Zero'
                  : /\b(?:diet\s*coke|coca\s+(?:de\s+)?dieta|coca\s+light)\b/i.test(norm)
                    ? 'Diet Coke'
                    : /\b(?:coca(?:\s*cola)?s?|cokes?)\b/i.test(norm)
                      ? 'Coke'
                      : /\bsprites?\b/i.test(norm)
                        ? 'Sprite'
                        : /\b(?:lemonades?|limonadas?)\b/i.test(norm)
                          ? 'Lemonade'
                          : /\b(?:iced\s*teas?|te\s+helado)\b/i.test(norm)
                            ? 'Iced Tea'
                            : /\b(?:strawberry\s*fanta|fanta\s+(?:de\s+)?fresa)\b/i.test(norm)
                              ? 'Strawberry Fanta'
                              : /\b(?:orange\s*fanta|fanta\s+(?:de\s+)?naranja|fantas?)\b/i.test(norm)
                                ? 'Orange Fanta'
                                : null
      if (flavorHit) {
        const iceNote = appendNoteUnique(p.notes, extractIceNote(customerText))
        const wantsLg = /\b(?:grandes?|large|lg|32\s*oz)\b/i.test(norm)
        const wantsMed = /\b(?:mediana?s?|medium|med|22\s*oz|regular|normal)\b/i.test(norm)
        const resolvedDrinkSize: 'large' | 'medium' | null =
          wantsLg !== wantsMed ? (wantsLg ? 'large' : 'medium') : (p.drinkSize ?? null)
        if (resolvedDrinkSize) {
          const isLg = resolvedDrinkSize === 'large'
          const targetName = `${isLg ? 'Large' : 'Medium'} ${flavorHit}`
          const out = applyKoreTool(
            this.order,
            this.menu,
            'add_item',
            { item_name: targetName, quantity: p.quantity || 1, notes: iceNote },
            this.buildToolOpts(`${targetName} ${isLg ? 'grande' : 'mediana'}`)
          )
          if (out.result.ok) {
            this.order = out.state
            this.pending = null
            toolsExecuted.push(`add_item(${p.quantity || 1}x ${targetName})`)
            const addedLine = this.order.lines[this.order.lines.length - 1]
            const spoken = formatKoreSpokenOrderReadback(
              { ...this.order, lines: addedLine ? [addedLine] : [] },
              { lang: this.lang, includeTotal: false }
            ).itemsReadback
            return { reply: `${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}` }
          }
        } else {
          this.pending = {
            kind: 'drink_size',
            rawDishName: flavorHit,
            quantity: p.quantity || 1,
            notes: iceNote,
            askedAtMs: Date.now(),
          }
          return {
            reply: this.lang === 'en' ? 'Medium or Large?' : '¿La prefiere mediana o grande?',
            clipKey: this.lang === 'en' ? 'ask_size_en' : 'ask_size_es',
          }
        }
      }
      return null
    }

    // 0c) Respuesta de carne o relleno sin carne ("de asada", "no, solo arroz y frijoles", "solo queso") -> 0 ms!
    if (p.kind === 'meat' || p.kind === 'meat_and_tier') {
      if (!EXTRA_DISH_ONLY_RE.test(customerText)) {
        const baseDishNorm = normalizeKoreText(p.rawDishName)
        const isBurritoBase = /\bburrito\b/i.test(baseDishNorm)
        const isQuesadillaBase = /\bquesadilla\b/i.test(baseDishNorm)
        const isMulitaBase = /\bmulita\b/i.test(baseDishNorm)
        const isSopeBase = /\bsope\b/i.test(baseDishNorm)
        const isTacoPlateBase = /\btaco\s+plate\b/i.test(baseDishNorm)

        // Rellenos sin carne (Orden #719 "No, solo arroz y frijoles" y #724 "solo queso") -> 0 preguntas extra!
        const matchedMeats = Object.entries(CANONICAL_MEAT_LABEL).filter(([k]) =>
          new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(norm)
        )
        const uniqueMeatLabels = Array.from(new Set(matchedMeats.map(([, v]) => v)))

        if (uniqueMeatLabels.length === 0) {
          // Carnes no manejadas (#1362: "tripa", "suadero", "birria", etc.) -> informar amablemente manteniendo `this.pending` activo!
          const unavailInMeatReply = findUnavailableMeatsInText(customerText)
          if (unavailInMeatReply.length > 0) {
            this.pending = { ...p, askedAtMs: Date.now() }
            const unavailLabel = formatUnavailableMeatLabel(unavailInMeatReply[0])
            const reply =
              this.lang === 'en'
                ? `Sorry, we don't carry ${unavailLabel}. Which other meat would you like?`
                : `Disculpe, no manejamos ${unavailLabel}. ¿De qué otra carne le gustaría?`
            return { reply }
          }

          const hasRice = /\b(?:arroz|rice)\b/i.test(norm) && !/\b(?:sin|no|without|nada\s+de|none\s+of(?:\s+that)?)\s+(?:arroz|rice)\b/i.test(norm)
          const hasBeans = /\b(?:frijol(?:es)?|beans?)\b/i.test(norm) && !/\b(?:sin|no|without|nada\s+de|none\s+of(?:\s+that)?)\s+(?:frijol(?:es)?|beans?)\b/i.test(norm)
          const hasCheese = /\b(?:queso|cheese)\b/i.test(norm) && !/\b(?:sin|no|without|nada\s+de|none\s+of(?:\s+that)?)\s+(?:queso|cheese)\b/i.test(norm)
          const hasCream = /\b(?:crema|sour\s*cream)\b/i.test(norm) && !/\b(?:sin|no|without|nada\s+de|none\s+of(?:\s+that)?)\s+(?:crema|sour\s*cream)\b/i.test(norm)
          const hasVeggie = /\b(?:vegetariano|veggie|verdura)\b/i.test(norm) && !/\b(?:sin|no|without|nada\s+de|none\s+of(?:\s+that)?)\s+(?:vegetariano|veggie|verdura)\b/i.test(norm)

          let meatlessTarget: string | null = null
          const meatlessMods = [...(p.modifiers || [])]
          if (isBurritoBase) {
            if (hasVeggie) meatlessTarget = 'Burrito Vegetariano'
            else if (hasBeans && hasRice && hasCheese) {
              meatlessTarget = 'Burrito Beans/Cheese/Rice'
              if (hasCream && !meatlessMods.includes('Sour Cream')) meatlessMods.push('Sour Cream')
            } else if (hasBeans && hasRice) meatlessTarget = 'Burrito Rice/Beans'
            else if (hasBeans && hasCheese) meatlessTarget = 'Burrito Beans/Cheese'
            else if (hasBeans && !hasRice && !hasCheese) {
              meatlessTarget = 'Burrito Rice/Beans'
              if (!meatlessMods.includes('No Rice')) meatlessMods.push('No Rice')
            }
          } else if (isQuesadillaBase && hasCheese) {
            meatlessTarget = 'Quesadilla Queso'
          } else if (isMulitaBase && hasCheese) {
            meatlessTarget = 'Mulita Queso'
          } else if (isSopeBase && hasCheese) {
            meatlessTarget = 'Sope Queso'
          }

          if (meatlessTarget) {
            const out = applyKoreTool(
              this.order,
              this.menu,
              'add_item',
              { item_name: meatlessTarget, quantity: p.quantity || 1, modifiers: meatlessMods, notes: p.notes || '' },
              this.buildToolOpts(`${meatlessTarget} regular`)
            )
            if (out.result.ok) {
              this.order = out.state
              this.pending = null
              toolsExecuted.push(`add_item(${p.quantity || 1}x ${meatlessTarget})`)
              const addedLine = this.order.lines[this.order.lines.length - 1]
              const spoken = formatKoreSpokenOrderReadback(
                { ...this.order, lines: addedLine ? [addedLine] : [] },
                { lang: this.lang, includeTotal: false }
              ).itemsReadback
              return { reply: `${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}` }
            }
          }
        }

        // Respuesta limpia de 1 sola carne (sin modificadores complejos)
        if (uniqueMeatLabels.length === 1 && !MODIFIER_IN_REPLY_RE.test(customerText)) {
          const meatLabel = uniqueMeatLabels[0]
          const oosMsg = this.guardItemArgs(meatLabel, p.quantity || 1, [])
          if (oosMsg) {
            this.pending = null
            return { reply: oosMsg }
          }
          // Fix Orden #201 (split parcial de varias carnes): si ya teníamos 1 carne guardada ("una al pastor") y ahora dicen la 2.ª ("asada"), combinar ambas!
          if (!isTacoPlateBase && p.partialSelectedMeats && p.partialSelectedMeats.length > 0) {
            const cleanBase = p.rawDishName.replace(/\bsuper\s+/gi, '').trim()
            const usedQty = p.partialSelectedMeats.reduce((acc, item) => acc + item.qty, 0)
            const remQty = Math.max(1, (p.quantity || 2) - usedQty)
            const combinedMeats = [...p.partialSelectedMeats, { meat: meatLabel, qty: remQty }]
            const sampleWithMeat = `${cleanBase} ${meatLabel}`
            const fam = getTierFamily(sampleWithMeat)
            const wantsSuper = /\b(?:super|supreme|suprem[ao])\b/i.test(norm) || /\bsuper\b/i.test(p.rawDishName) || p.tier === 'super'
            const wantsReg = /\b(?:regular|normal|sencill[ao])\b/i.test(norm) || p.tier === 'regular'
            const inheritedTier = fam ? this.sessionMeatTierByFamily.get(fam) : undefined
            const chosenTier: 'super' | 'regular' | null = wantsSuper ? 'super' : wantsReg ? 'regular' : inheritedTier ?? null
            if (fam && !chosenTier && this.itemHasSuperCounterpart(sampleWithMeat)) {
              this.pending = {
                kind: 'tier',
                rawDishName: cleanBase,
                quantity: p.quantity || 2,
                partialSelectedMeats: combinedMeats,
                modifiers: p.modifiers || [],
                notes: p.notes || '',
                tierAskCount: 1,
                askedAtMs: Date.now(),
              }
              return {
                reply: this.lang === 'en' ? 'Would you like those Regular or Super?' : '¿Las prefiere Regular o Super?',
                clipKey: this.lang === 'en' ? 'ask_tier_en' : 'ask_tier_es',
              }
            }
            const addedLines = []
            let allOk = true
            for (const entry of combinedMeats) {
              const targetName = chosenTier === 'super' ? `Super ${cleanBase} ${entry.meat}` : `${cleanBase} ${entry.meat}`
              const out = applyKoreTool(
                this.order,
                this.menu,
                'add_item',
                { item_name: targetName, quantity: entry.qty, modifiers: p.modifiers || [], notes: p.notes || '' },
                this.buildToolOpts(`${targetName} ${chosenTier || ''}`.trim())
              )
              if (out.result.ok) {
                this.order = out.state
                if (chosenTier) this.recordTierPreferenceIfMeat(targetName)
                toolsExecuted.push(`add_item(${entry.qty}x ${targetName})`)
                const last = this.order.lines[this.order.lines.length - 1]
                if (last) addedLines.push(last)
              } else {
                allOk = false
              }
            }
            if (allOk && addedLines.length > 0) {
              this.pending = null
              const spoken = formatKoreSpokenOrderReadback(
                { ...this.order, lines: addedLines },
                { lang: this.lang, includeTotal: false }
              ).itemsReadback
              return { reply: `${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}` }
            }
          }
          // Fix Orden #201: si pidió qty >= 2 ("dos mulitas") y responde split incompleto ("de una de pastor y una de"), NO asignar las 2 a pastor!
          const isPartialSplitTurn =
            !isTacoPlateBase &&
            (p.quantity || 1) >= 2 &&
            /\b(?:(?:un[ao]?|1|one)\s+(?:de\s+)?(?:carne\s+asada|asada|steak|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas).*\b(?:y|e|and)\s+(?:un[ao]?|1|one|otr[ao]?|another)|(?:y|e|and)\s+(?:un[ao]?|otr[ao]?|one|a|an|another)\s*(?:de|of)?\s*$)/i.test(
              norm
            )
          if (isPartialSplitTurn) {
            // Fix v1.5.7 (#1110): respetar la cantidad hablada ("dos de asada y uno" -> qty=2, jamás bajar a "una"!)
            const qtyNearMeatMatch =
              /\b(\d+|un[ao]?|dos|tres|cuatro|cinco|one|two|three|four|five)\s+(?:de\s+)?(?:carne\s+asada|asada|steak|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/i.exec(norm)
            const rawMQty = qtyNearMeatMatch ? qtyNearMeatMatch[1].toLowerCase() : ''
            const parsedMQty = rawMQty ? NUMBER_WORD_MAP[rawMQty] ?? Number.parseInt(rawMQty, 10) : 1
            const keptMeatQty = Number.isFinite(parsedMQty) && parsedMQty >= 1 ? parsedMQty : 1
            const pendingQtyTotal = Math.max(p.quantity || 2, keptMeatQty)
            this.pending = {
              ...p,
              quantity: pendingQtyTotal,
              partialSelectedMeats: [{ meat: meatLabel, qty: keptMeatQty }],
              askedAtMs: Date.now(),
            }
            toolsExecuted.push(`clarify:partial_meat_split(${keptMeatQty}x ${meatLabel})`)
            const meatSpokenEs = meatLabel === 'Pastor' ? 'al pastor' : `de ${meatLabel.toLowerCase()}`
            const remaining = pendingQtyTotal - keptMeatQty
            const qtyLabelEn = keptMeatQty === 1 ? 'one' : String(keptMeatQty)
            const qtyLabelEs = keptMeatQty === 1 ? 'una' : String(keptMeatQty)
            const reply =
              this.lang === 'en'
                ? remaining === 1
                  ? `Got it, ${qtyLabelEn} ${meatLabel.toLowerCase()} — and which meat for the other one?`
                  : remaining <= 0
                    ? `Got it, ${qtyLabelEn} ${meatLabel.toLowerCase()} — what else would you like to add?`
                    : `Got it, ${qtyLabelEn} ${meatLabel.toLowerCase()} — and which meats for the rest?`
                : remaining === 1
                  ? `Anotado, ${qtyLabelEs} ${meatSpokenEs} — ¿y de qué carne la otra?`
                  : remaining <= 0
                    ? `Anotado, ${qtyLabelEs} ${meatSpokenEs} — ¿qué más le gustaría agregar?`
                    : `Anotado, ${qtyLabelEs} ${meatSpokenEs} — ¿y de qué carne las otras?`
            return { reply }
          }
          if (isTacoPlateBase) {
            const out = applyKoreTool(
              this.order,
              this.menu,
              'add_item',
              { item_name: 'Taco Plate', quantity: p.quantity || 1, modifiers: [`3x Taco ${meatLabel}`], notes: p.notes || '' },
              this.buildToolOpts(`Taco Plate ${meatLabel}`)
            )
            if (out.result.ok) {
              this.order = out.state
              this.pending = null
              toolsExecuted.push(`add_item(${p.quantity || 1}x Taco Plate ${meatLabel})`)
              const addedLine = this.order.lines[this.order.lines.length - 1]
              const spoken = formatKoreSpokenOrderReadback(
                { ...this.order, lines: addedLine ? [addedLine] : [] },
                { lang: this.lang, includeTotal: false }
              ).itemsReadback
              return { reply: `${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}` }
            }
          } else {
            // Fix v1.5.9 (M9/M10, #1191): respetar cantidad explícita 1..999 (incluye "uno"/"one"/"1" y >50 según Regla #5 sin límites)
            const meatReplyQtyMatch =
              /^(?:(?:de|al|of|the|y|and|por\s+favor|please)\s+)*(\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)(?:\s+(?:de|al|of))?(?:\s+(?:carne\s+asada|asada|steak|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas))(?:\s+(?:por\s+favor|please))?$/i.exec(
                norm
              ) ||
              /^(?:(?:de|al|of|the)\s+)*(?:carne\s+asada|asada|steak|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\s+(\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)(?:\s+(?:por\s+favor|please))?$/i.exec(
                norm
              )
            const rawMeatQtyTok = meatReplyQtyMatch ? meatReplyQtyMatch[1].toLowerCase() : ''
            const parsedMeatQty = rawMeatQtyTok
              ? NUMBER_WORD_MAP[rawMeatQtyTok] ?? Number.parseInt(rawMeatQtyTok, 10)
              : NaN
            const effectiveQty =
              Number.isFinite(parsedMeatQty) && parsedMeatQty >= 1 && parsedMeatQty <= 999
                ? parsedMeatQty
                : p.quantity || 1
            const cleanBase = p.rawDishName.replace(/\bsuper\s+/gi, '').trim()
            const baseWithMeat = /\b(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas)\b/i.test(cleanBase)
              ? cleanBase
              : `${cleanBase} ${meatLabel}`
            const fam = getTierFamily(baseWithMeat)
            const wantsSuper = /\b(?:super|supreme|suprem[ao])\b/i.test(norm) || /\bsuper\b/i.test(p.rawDishName) || p.tier === 'super'
            const wantsReg = /\b(?:regular|normal|sencill[ao])\b/i.test(norm) || p.tier === 'regular'
            const inheritedTier = fam ? this.sessionMeatTierByFamily.get(fam) : undefined
            const chosenTier: 'super' | 'regular' | null = wantsSuper
              ? 'super'
              : wantsReg
                ? 'regular'
                : inheritedTier ?? null

            if (fam && !chosenTier && this.itemHasSuperCounterpart(baseWithMeat)) {
              this.pending = {
                kind: 'tier',
                rawDishName: baseWithMeat,
                quantity: effectiveQty,
                meat: meatLabel,
                modifiers: p.modifiers || [],
                notes: p.notes || '',
                tierAskCount: 1,
                askedAtMs: Date.now(),
              }
              return {
                reply: this.lang === 'en' ? 'Would you like that Regular or Super?' : '¿Lo prefiere Regular o Super?',
                clipKey: this.lang === 'en' ? 'ask_tier_en' : 'ask_tier_es',
              }
            }
            const targetName = chosenTier === 'super' ? `Super ${baseWithMeat}` : baseWithMeat
            const out = applyKoreTool(
              this.order,
              this.menu,
              'add_item',
              { item_name: targetName, quantity: effectiveQty, modifiers: p.modifiers || [], notes: p.notes || '' },
              this.buildToolOpts(`${targetName} ${chosenTier || ''}`.trim())
            )
            if (out.result.ok) {
              this.order = out.state
              this.pending = null
              if (chosenTier) this.recordTierPreferenceIfMeat(targetName)
              toolsExecuted.push(`add_item(${effectiveQty}x ${targetName})`)
              const addedLine = this.order.lines[this.order.lines.length - 1]
              const spoken = formatKoreSpokenOrderReadback(
                { ...this.order, lines: addedLine ? [addedLine] : [] },
                { lang: this.lang, includeTotal: false }
              ).itemsReadback
              return { reply: `${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}` }
            }
          }
        }
      }
      return null
    }

    // 0c2) Respuesta de proteína para Breakfast Burrito genérico -> 0 ms!
    if (p.kind === 'breakfast_burrito' && !EXTRA_ITEM_IN_REPLY_RE.test(customerText)) {
      const bMap: ReadonlyArray<{ re: RegExp; sku: string }> = [
        { re: /\bchorizos?\b/i, sku: 'Burrito Huevos con Chorizo' },
        { re: /\b(?:jamon|ham)\b/i, sku: 'Burrito Huevos con Jamon' },
        { re: /\b(?:asada|carne\s+asada|steak)\b/i, sku: 'Burrito Huevos con Asada' },
        { re: /\b(?:salchicha|sausage|wiener|weenie)\b/i, sku: 'Burrito Huevos con Salchicha' },
        { re: /\bmexicana\b/i, sku: 'Burrito Huevos Mexicana' },
        { re: /\b(?:queso|cheese)\b/i, sku: 'Burrito Huevos con Queso' },
      ]
      const bMatches = bMap.filter((b) => b.re.test(norm))
      if (bMatches.length === 1) {
        const targetSku = bMatches[0].sku
        const notes = this.activeSplitOrderIndex
          ? appendNoteUnique(p.notes, `[Orden ${this.activeSplitOrderIndex}]`)
          : p.notes || ''
        const out = applyKoreTool(
          this.order,
          this.menu,
          'add_item',
          { item_name: targetSku, quantity: p.quantity || 1, modifiers: p.modifiers || [], notes },
          this.buildToolOpts(`${targetSku} regular`)
        )
        if (out.result.ok) {
          this.order = out.state
          this.pending = null
          toolsExecuted.push(`add_item(${p.quantity || 1}x ${targetSku})`)
          const addedLine = this.order.lines[this.order.lines.length - 1]
          if (addedLine) {
            this.lastAddedLineId = addedLine.lineId
            this.lastAddedAtMs = Date.now()
          }
          const spoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: addedLine ? [addedLine] : [] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const ack = this.nextAck(this.lang)
          return { reply: `${ack}, ${spoken}. ${this.nextTailPrompt()}` }
        }
      }
      return null
    }

    // 0c3) Respuesta de platillo tras carne suelta ("carnitas" -> "¿Qué platillo?" -> "a sope" / "dos tacos", fix Orden #222) -> 0 ms!
    if (p.kind === 'dish_for_meat' && p.meat && !/\b(?:change|instead|actually|en\s+vez|cambia|cambiar|mejor)\b/i.test(norm)) {
      const dfmDishes: ReadonlyArray<{ re: RegExp; canonical: string; family?: 'burrito' | 'quesadilla' | 'mulita' }> = [
        { re: /\btacos?\b/i, canonical: 'Taco' },
        { re: /\bsopes?\b/i, canonical: 'Sope' },
        { re: /\btortas?\b/i, canonical: 'Torta' },
        { re: /\bnachos?\b/i, canonical: 'Super Nachos' },
        { re: /\bburritos?\b/i, canonical: 'Burrito', family: 'burrito' },
        { re: /\bquesadillas?\b/i, canonical: 'Quesadilla', family: 'quesadilla' },
        { re: /\bmulitas?\b/i, canonical: 'Mulita', family: 'mulita' },
      ]
      const hits = dfmDishes.filter((d) => d.re.test(norm))
      if (hits.length === 1) {
        const d = hits[0]
        const q = extractExplicitQuantityNearDish(customerText)
        const baseName = `${d.canonical} ${p.meat}`
        const hasSuper = /\b(?:super|supreme|suprem[ao])\b/i.test(norm)
        const hasReg = /\b(?:regular|normal|sencill[ao])\b/i.test(norm)
        if (d.family && !hasSuper && !hasReg && this.itemHasSuperCounterpart(baseName)) {
          const inherited = this.sessionMeatTierByFamily.get(d.family)
          if (!inherited) {
            this.pending = {
              kind: 'tier',
              rawDishName: baseName,
              quantity: q,
              meat: p.meat,
              tierAskCount: 1,
              askedAtMs: Date.now(),
            }
            return {
              reply: this.lang === 'en' ? 'Would you like that Regular or Super?' : '¿Lo prefiere Regular o Super?',
              clipKey: this.lang === 'en' ? 'ask_tier_en' : 'ask_tier_es',
            }
          }
        }
        const finalName =
          d.family && hasSuper && this.itemHasSuperCounterpart(baseName) ? `Super ${baseName}` : baseName
        const mods = d.canonical === 'Super Nachos' ? ['Queso on the chips'] : []
        const notes = this.activeSplitOrderIndex ? `[Orden ${this.activeSplitOrderIndex}]` : ''
        const tierHint = d.family ? (hasSuper ? 'super' : 'regular') : ''
        const out = applyKoreTool(
          this.order,
          this.menu,
          'add_item',
          { item_name: finalName, quantity: q, modifiers: mods, notes },
          this.buildToolOpts(`${finalName} ${tierHint}`.trim())
        )
        if (out.result.ok) {
          this.order = out.state
          this.pending = null
          if (d.family) this.recordTierPreferenceIfMeat(finalName)
          toolsExecuted.push(`add_item:dish_for_meat(${q}x ${finalName})`)
          const addedLine = this.order.lines[this.order.lines.length - 1]
          if (addedLine) {
            this.lastAddedLineId = addedLine.lineId
            this.lastAddedAtMs = Date.now()
          }
          const spoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: addedLine ? [addedLine] : [] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const ack = addedLine ? this.ackForLines([addedLine], this.lang) : this.nextAck(this.lang)
          return { reply: `${ack}, ${spoken}. ${this.nextTailPrompt()}` }
        }
      }
      return null
    }

    // 0d) Respuesta de tortilla ("maíz"/"corn"/"horn", "harina"/"flour"/"flower", "mitad y mitad"/"both", "sin tortillas") -> 0 ms!
    if (p.kind === 'tortilla' && !EXTRA_ITEM_IN_REPLY_RE.test(customerText)) {
      const wantsHalf = /\b(?:mitad\s+y\s+mitad|half\s+and\s+half|las\s+dos|los\s+dos|ambas|both|half\s+flour|half\s+corn)\b/i.test(norm)
      const wantsNone = /\b(?:sin\s+tortillas?|no\s+tortillas?|ninguna|none)\b/i.test(norm)
      const wantsCorn = /\b(?:maiz|mais|corn|horn|born)\b/i.test(norm)
      const wantsFlour = /\b(?:harina|flour|flower)\b/i.test(norm)
      const mod = wantsNone
        ? 'No Tortillas'
        : wantsHalf || (wantsCorn && wantsFlour)
          ? 'Half Flour/Corn'
          : wantsCorn
            ? 'Corn Tortilla'
            : wantsFlour
              ? 'Flour Tortilla'
              : null
      if (mod) {
        const out = p.lineId
          ? applyKoreTool(
              this.order,
              this.menu,
              'update_item',
              { line_id: p.lineId, add_modifiers: [mod] },
              this.buildToolOpts(customerText)
            )
          : applyKoreTool(
              this.order,
              this.menu,
              'add_item',
              {
                item_name: p.rawDishName,
                quantity: p.quantity || 1,
                modifiers: mergeModifiersUnique(p.modifiers, [mod]),
                notes: p.notes || '',
              },
              this.buildToolOpts(`${p.rawDishName} ${mod}`)
            )
        if (out.result.ok) {
          this.order = out.state
          this.pending = null
          toolsExecuted.push(`${p.lineId ? 'update_item' : 'add_item'}(${mod})`)
          const ack = this.nextAck(this.lang)
          const targetLine = p.lineId
            ? this.order.lines.find((l) => l.lineId === p.lineId)
            : this.order.lines[this.order.lines.length - 1]
          if (targetLine) {
            const spoken = formatKoreSpokenOrderReadback(
              { ...this.order, lines: [targetLine] },
              { lang: this.lang, includeTotal: false }
            ).itemsReadback
            return { reply: `${ack}, ${spoken}. ${this.nextTailPrompt()}` }
          }
          const label =
            mod === 'No Tortillas'
              ? this.lang === 'en'
                ? 'no tortillas'
                : 'sin tortillas'
              : mod === 'Half Flour/Corn'
                ? this.lang === 'en'
                  ? 'half flour and half corn tortillas'
                  : 'mitad tortillas de harina y mitad de maíz'
                : mod === 'Corn Tortilla'
                  ? this.lang === 'en'
                    ? 'corn tortillas'
                    : 'tortillas de maíz'
                  : this.lang === 'en'
                    ? 'flour tortillas'
                    : 'tortillas de harina'
          const prepWord = mod === 'No Tortillas' ? '' : this.lang === 'en' ? 'with ' : 'con '
          return { reply: `${ack}, ${prepWord}${label}. ${this.nextTailPrompt()}` }
        }
      }
      return null
    }

    // 0e) Respuesta de color de salsa ("verde"/"green", "roja"/"red", "las dos"/"los dos"/"both", "sin salsa") -> aplica a TODAS las líneas pendientes y auto-confirma si venía de "Es todo" (fix 01:49 AM)!
    if (p.kind === 'salsa_color' && !EXTRA_ITEM_IN_REPLY_RE.test(customerText)) {
      const wantsNone = /\b(?:sin\s+salsa|no\s+salsa|ninguna|neither|none|no\s+quiero\s+salsa)\b/i.test(norm)
      const wantsGreen = !wantsNone && /\b(?:verde|green)\b/i.test(norm)
      const wantsRed = !wantsNone && /\b(?:roja|red)\b/i.test(norm)
      const wantsBoth = !wantsNone && /\b(?:las\s+dos|los\s+dos|de\s+las\s+dos|ambas|both|dos)\b/i.test(norm)
      const salsaMods = wantsNone
        ? ['Sin Salsa']
        : wantsBoth || (wantsGreen && wantsRed)
          ? ['Salsa Verde', 'Salsa Roja']
          : wantsGreen
            ? ['Salsa Verde']
            : wantsRed
              ? ['Salsa Roja']
              : []
      if (salsaMods.length > 0) {
        const linesNeedingSalsa = this.order.lines.filter((l) => l.needsSalsaChoice)
        const fallbackLine =
          (p.lineId ? this.order.lines.find((l) => l.lineId === p.lineId) : undefined) ||
          [...this.order.lines].reverse().find((l) => !ANY_DRINK_LINE_RE.test(l.name)) ||
          this.order.lines[this.order.lines.length - 1]
        const targetLines = linesNeedingSalsa.length > 0 ? linesNeedingSalsa : fallbackLine ? [fallbackLine] : []
        let updatedCount = 0
        for (const tLine of targetLines) {
          const out = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            { line_id: tLine.lineId, add_modifiers: salsaMods },
            this.buildToolOpts(customerText)
          )
          if (out.result.ok) {
            this.order = out.state
            updatedCount++
            toolsExecuted.push(`update_item(${tLine.lineId}:${salsaMods.join('+')})`)
          }
        }
        if (updatedCount > 0) {
          const shouldAutoConfirm = Boolean(p.confirmAfterResolve)
          this.pending = null
          if (shouldAutoConfirm && this.order.lines.every((l) => !l.needsSalsaChoice)) {
            const conf = applyKoreTool(this.order, this.menu, 'confirm_order', {}, this.buildToolOpts(customerText))
            this.order = conf.state
            const cRes = conf.result as Record<string, unknown>
            toolsExecuted.push(`confirm_order:${cRes.ok === true ? 'ok' : String(cRes.error_code || 'err')}`)
            if (cRes.ok === true && this.order.status === 'confirmed') {
              return {
                reply: this.buildConsolidatedConfirmScript(false),
                shouldCloseSession: true,
                closeReason: 'order_confirmed',
              }
            }
          }
          const ack = this.nextAck(this.lang)
          const salsaLabel = wantsNone
            ? this.lang === 'en'
              ? 'no salsa'
              : 'sin salsa'
            : salsaMods.length === 2
              ? this.lang === 'en'
                ? 'green and red salsa'
                : 'salsa verde y roja'
              : salsaMods[0] === 'Salsa Verde'
                ? this.lang === 'en'
                  ? 'green salsa'
                  : 'salsa verde'
                : this.lang === 'en'
                  ? 'red salsa'
                  : 'salsa roja'
          return { reply: `${ack}, ${salsaLabel}. ${this.nextTailPrompt()}` }
        }
      }
      return null
    }

    // Si el cliente además de aclarar agrega otros platillos/bebidas -> delegar al LLM completo
    if (EXTRA_ITEM_IN_REPLY_RE.test(customerText)) {
      return null
    }
    // Para aclaraciones que NO son `tier`, si incluye modificadores complejos delegar al LLM
    if (p.kind !== 'tier' && MODIFIER_IN_REPLY_RE.test(customerText)) {
      return null
    }

    // A) Confirmación de Sopes ("Sí" / "Sí, por favor")
    if (p.kind === 'sopes_confirm') {
      if (CONFIRM_YES_RE.test(norm)) {
        const out = applyKoreTool(
          this.order,
          this.menu,
          'add_item',
          { item_name: p.rawDishName, quantity: p.quantity },
          this.buildToolOpts(customerText)
        )
        this.pending = null
        if (out.result.ok) {
          this.order = out.state
          toolsExecuted.push(`add_item(${p.quantity}x ${p.rawDishName})`)
          const ack = this.nextAck(this.lang)
          const reply =
            this.lang === 'en'
              ? `${ack}, ${p.quantity} asada ${p.quantity === 1 ? 'sope' : 'sopes'}. Anything else?`
              : `${ack}, ${p.quantity === 1 ? 'un sope' : `${p.quantity} sopes`} de asada. ¿Algo más?`
          return { reply }
        }
      }
      return null
    }

    // A2) Confirmación fonética de Burrito ("un poquito de cabeza" -> "Sí, regular" / "Super" / "Sí")
    if (p.kind === 'burrito_confirm') {
      const wantsSuper = /\b(?:super|supreme|grande|large)\b/i.test(norm)
      const wantsRegular = /\b(?:regular|normal|sencillo|chico|small)\b/i.test(norm) || CONFIRM_YES_RE.test(norm)
      if (wantsSuper || wantsRegular) {
        const chosenTier: 'super' | 'regular' = wantsSuper ? 'super' : 'regular'
        const targetName = chosenTier === 'super' ? `Super ${p.rawDishName}` : p.rawDishName
        const out = applyKoreTool(
          this.order,
          this.menu,
          'add_item',
          { item_name: targetName, quantity: p.quantity },
          this.buildToolOpts(`${targetName} ${chosenTier}`)
        )
        this.pending = null
        if (out.result.ok) {
          this.order = out.state
          this.recordTierPreferenceIfMeat(targetName)
          toolsExecuted.push(`add_item(${p.quantity}x ${targetName})`)
          const addedLine = this.order.lines[this.order.lines.length - 1]
          const spoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: addedLine ? [addedLine] : [] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const ack = this.nextAck(this.lang)
          const alsoDone =
            /\b(?:ya\s+es\s+todo|es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|solamente(?:\s+eso)?|nada\s+m[aá]s|that'?s\s+(?:it|all|everything)|nothing\s+else)\b/i.test(
              customerText
            )
          if (alsoDone) {
            const conf = applyKoreTool(this.order, this.menu, 'confirm_order', {}, this.buildToolOpts(customerText))
            if ((conf.result as Record<string, unknown>).ok === true && conf.state.status === 'confirmed') {
              this.order = conf.state
              toolsExecuted.push('confirm_order:ok')
              return {
                reply: this.buildConsolidatedConfirmScript(askedTotal),
                shouldCloseSession: true,
                closeReason: 'order_confirmed',
              }
            }
          }
          if (askedTotal) {
            const totalsNow = computeKoreTotals(this.order, this.taxRatePct, { applyTacoTuesday: true, now: this.getSessionNow() })
            const totalClause =
              this.lang === 'en'
                ? `Your total with tax is ${formatKoreUsd(totalsNow.totalCents)}. Would you like anything else, or is that everything?`
                : `Su total con impuesto es de ${formatKoreSpokenUsdEs(totalsNow.totalCents)}. ¿Le gustaría agregar algo más o sería todo?`
            return { reply: `${ack}, ${spoken}. ${totalClause}` }
          }
          return {
            reply: `${ack}, ${spoken}. ${this.nextTailPrompt()}`,
          }
        }
      }
      return null
    }

    // A3) Confirmación de tipo de café pendiente ("regular" / "de la olla") -> agrega el café en 0 ms para que el siguiente turno ("cuatro y cuatro") lo actualice!
    if (p.kind === 'coffee_type' || p.kind === 'coffee_type_and_condiments') {
      const wantsOlla = /\b(?:de\s+la\s+olla|olla|cinnamon|canela)\b/i.test(norm)
      const wantsReg = /\b(?:regular|normal|americano|black|negro)\b/i.test(norm)
      if (wantsOlla !== wantsReg) {
        const targetCoffee = wantsOlla ? 'Café de olla' : 'Coffee'
        const out = applyKoreTool(
          this.order,
          this.menu,
          'add_item',
          { item_name: targetCoffee, quantity: p.quantity || 1 },
          this.buildToolOpts(`${targetCoffee} ${customerText}`)
        )
        if (out.result.ok) {
          this.order = out.state
          const addedLine = this.order.lines[this.order.lines.length - 1]
          this.pending = {
            kind: 'coffee_condiments',
            rawDishName: targetCoffee,
            quantity: p.quantity || 1,
            lineId: addedLine?.lineId,
            askedAtMs: Date.now(),
          }
          toolsExecuted.push(`add_item(${p.quantity || 1}x ${targetCoffee})`)
          const ack = this.nextAck(this.lang)
          const reply =
            this.lang === 'en'
              ? `${ack}, ${wantsOlla ? 'Café de Olla' : 'regular coffee'}. How many creamers and sugars would you like?`
              : `${ack}, café ${wantsOlla ? 'de la olla' : 'regular'}. ¿Cuántas cremas y sobres de azúcar va a querer?`
          return { reply }
        }
      }
      return null
    }

    // A4) Café negro / sin crema ni azúcar tras preguntar cremas y azúcar (#1401) -> 0 ms!
    if (p.kind === 'coffee_condiments') {
      if (
        /^(?:(?:no|nada|solo|just|por\s+favor|please)\s*,?\s*)*(?:negro|black|plain|sin\s+nada|nada|sin\s+crema(?:\s+(?:ni|y)\s+az[uú]car)?|no\s+cream(?:\s+(?:or|and)\s+sugar)?|as[ií]\s+solo|as[ií]\s+est[aá]\s+bien)(?:\s*,?\s*(?:gracias|thanks|por\s+favor|please))*[.!?]*$/i.test(
          norm
        )
      ) {
        this.pending = null
        const reply =
          this.lang === 'en'
            ? `${this.nextAck('en')}, black coffee. ${this.nextTailPrompt()}`
            : `${this.nextAck('es')}, café negro. ${this.nextTailPrompt()}`
        return { reply }
      }
      return null
    }

    // B) Regular vs Super — negaciones ("No super, regular"), `Meat Only Super Burrito`, y modificadores explícitos ("Super, sin crema y con salsa verde")
    if (p.kind === 'tier') {
      let extraMods: string[] = []
      if (MODIFIER_IN_REPLY_RE.test(customerText)) {
        const extracted = extractExplicitModifiers(customerText)
        // Si hay modificadores complejos no reconocidos (ej. "tortilla dorada", "mitad pastor", "aparte"), delegar al LLM
        if (extracted.mods.length === 0 || extracted.remaining.length > 0) {
          return null
        }
        extraMods = extracted.mods
      }

      const negatedSuper = /\b(?:no|not|sin|ni)\s+(?:super|supreme|supremo|suprema|grande|large)\b/i.test(norm)
      const negatedRegular = /\b(?:no|not|sin|ni)\s+(?:regular|normal|sencill[ao]|chico|chica|small)\b/i.test(norm)
      const cleanedNegs = norm
        .replace(/\b(?:no|not|sin|ni)\s+(?:super|supreme|supremo|suprema|grande|large|regular|normal|sencill[ao]|chico|chica|small)\b/gi, ' ')
        .trim()

      const hasPositiveSuper = !negatedSuper && /\b(?:super|supreme|supremo|suprema|grande|large)\b/i.test(cleanedNegs)
      const hasPositiveRegular = !negatedRegular && /\b(?:regular|normal|sencill[ao]|chico|chica|pequen[ao]|small)\b/i.test(cleanedNegs)

      // Fix 5:35 PM ("Super Regular."): si el cliente dijo ambas palabras sin negar ninguna, confirmar en 0 ms sin adivinar Super!
      if (hasPositiveSuper && hasPositiveRegular) {
        this.pending = { ...p, askedAtMs: Date.now() }
        return {
          reply:
            this.lang === 'en'
              ? 'Sorry, did you want that Regular or Super?'
              : 'Disculpe, ¿entonces lo prefiere Regular o Super?',
        }
      }

      if (hasPositiveSuper !== hasPositiveRegular) {
        const chosenTier: 'super' | 'regular' = hasPositiveSuper ? 'super' : 'regular'
        if (p.partialSelectedMeats && p.partialSelectedMeats.length >= 2) {
          const cleanBase = p.rawDishName.replace(/\bsuper\s+/gi, '').replace(/\s{2,}/g, ' ').trim()
          const mergedMods = mergeModifiersUnique(p.modifiers || [], extraMods)
          const addedLines = []
          let allOk = true
          for (const entry of p.partialSelectedMeats) {
            const targetName = chosenTier === 'super' ? `Super ${cleanBase} ${entry.meat}` : `${cleanBase} ${entry.meat}`
            const out = applyKoreTool(
              this.order,
              this.menu,
              'add_item',
              { item_name: targetName, quantity: entry.qty, modifiers: mergedMods, notes: p.notes || '' },
              this.buildToolOpts(`${targetName} ${chosenTier} ${customerText}`)
            )
            if (out.result.ok) {
              this.order = out.state
              this.recordTierPreferenceIfMeat(targetName)
              toolsExecuted.push(`add_item(${entry.qty}x ${targetName})`)
              const last = this.order.lines[this.order.lines.length - 1]
              if (last) addedLines.push(last)
            } else {
              allOk = false
            }
          }
          if (allOk && addedLines.length > 0) {
            this.pending = null
            const spoken = formatKoreSpokenOrderReadback(
              { ...this.order, lines: addedLines },
              { lang: this.lang, includeTotal: false }
            ).itemsReadback
            return { reply: `${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}` }
          }
        }
        let targetName: string
        if (chosenTier === 'regular') {
          // Quitar "Super" en cualquier posición ("Meat Only Super Burrito Asada" -> "Meat Only Burrito Asada")
          targetName = p.rawDishName.replace(/\bsuper\s+/gi, '').replace(/\s{2,}/g, ' ').trim()
        } else {
          if (/\bsuper\b/i.test(p.rawDishName)) {
            targetName = p.rawDishName
          } else if (/^meat\s+only\s+/i.test(p.rawDishName)) {
            targetName = p.rawDishName.replace(/^meat\s+only\s+/i, 'Meat Only Super ')
          } else {
            targetName = `Super ${p.rawDishName}`
          }
        }

        const mergedMods = mergeModifiersUnique(p.modifiers || [], extraMods)
        const out = applyKoreTool(
          this.order,
          this.menu,
          'add_item',
          {
            item_name: targetName,
            quantity: p.quantity,
            modifiers: mergedMods,
            notes: p.notes || '',
          },
          this.buildToolOpts(`${targetName} ${chosenTier} ${customerText}`)
        )
        if (out.result.ok) {
          this.order = out.state
          this.pending = null
          this.recordTierPreferenceIfMeat(targetName)
          toolsExecuted.push(`add_item(${p.quantity}x ${targetName})`)
          const addedLine = this.order.lines[this.order.lines.length - 1]
          const spoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: addedLine ? [addedLine] : [] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const ack = this.nextAck(this.lang)
          const alsoDone =
            /\b(?:ya\s+es\s+todo|es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|solamente(?:\s+eso)?|nada\s+m[aá]s|that'?s\s+(?:it|all|everything)|nothing\s+else)\b/i.test(
              customerText
            )
          if (alsoDone) {
            const conf = applyKoreTool(this.order, this.menu, 'confirm_order', {}, this.buildToolOpts(customerText))
            if ((conf.result as Record<string, unknown>).ok === true && conf.state.status === 'confirmed') {
              this.order = conf.state
              toolsExecuted.push('confirm_order:ok')
              return {
                reply: this.buildConsolidatedConfirmScript(askedTotal),
                shouldCloseSession: true,
                closeReason: 'order_confirmed',
              }
            }
          }
          if (askedTotal) {
            const totalsNow = computeKoreTotals(this.order, this.taxRatePct, { applyTacoTuesday: true, now: this.getSessionNow() })
            const totalClause =
              this.lang === 'en'
                ? `Your total with tax is ${formatKoreUsd(totalsNow.totalCents)}. Would you like anything else, or is that everything?`
                : `Su total con impuesto es de ${formatKoreSpokenUsdEs(totalsNow.totalCents)}. ¿Le gustaría agregar algo más o sería todo?`
            return { reply: `${ack}, ${spoken}. ${totalClause}` }
          }
          return {
            reply: `${ack}, ${spoken}. ${this.nextTailPrompt()}`,
          }
        }
      }
      return null
    }

    // C) Confirmación de cantidad alta (>=15): soporta "Sí" (confirma p.quantity), dígitos y palabras numéricas, y respeta lineId si vino de update_item
    if (p.kind === 'high_qty') {
      let confirmedQty: number | null = null
      const numMatch =
        /\b(\d+|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|quince|veinte|veinticinco|treinta|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty)\b/i.exec(
          norm
        )
      if (numMatch) {
        const rawN = numMatch[1].toLowerCase()
        confirmedQty = NUMBER_WORD_MAP[rawN] ?? Number.parseInt(rawN, 10)
      } else if (CONFIRM_YES_RE.test(norm)) {
        confirmedQty = p.quantity
      }

      if (confirmedQty && confirmedQty > 0 && confirmedQty <= 200) {
        this.pending = null
        const toolName = p.lineId ? 'update_item' : 'add_item'
        const toolArgs = p.lineId
          ? { line_id: p.lineId, quantity: confirmedQty }
          : { item_name: p.rawDishName, quantity: confirmedQty, modifiers: p.modifiers || [], notes: p.notes || '' }
        const out = applyKoreTool(
          this.order,
          this.menu,
          toolName,
          toolArgs,
          this.buildToolOpts(`${confirmedQty} ${p.rawDishName}`)
        )
        if (out.result.ok) {
          this.order = out.state
          toolsExecuted.push(`${toolName}(${confirmedQty}x ${p.rawDishName})`)
          const targetLine = p.lineId
            ? this.order.lines.find((l) => l.lineId === p.lineId)
            : this.order.lines[this.order.lines.length - 1]
          const spoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: targetLine ? [targetLine] : [] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const ack = this.nextAck(this.lang)
          return {
            reply: this.lang === 'en' ? `${ack}, ${spoken}. Anything else?` : `${ack}, ${spoken}. ¿Algo más?`,
          }
        }
      }
      return null
    }

    return null
  }

  /**
   * Fast-Path determinista conservador de 1 solo ítem (`0–2 ms`):
   * Maneja pedidos limpios de una sola cláusula (burritos sin carne, "solo queso", champurrado, bebidas frías
   * con tamaño o "regular" no-cola + notas de hielo, tacos/tortas/sopes/burritos/quesadillas/mulitas de 1 carne),
   * delegando SIEMPRE a `applyKoreTool('add_item')` y cediendo al LLM ante cualquier duda, pregunta, edición o multi-ítem.
   */
  private tryFastPathSingleItem(
    customerText: string,
    norm: string,
    toolsExecuted: string[],
    autoResolvedPrefix = ''
  ): { reply: string; clipKey?: string } | null {
    if (!norm || this.menu.length === 0) return null

    // Exclusiones estrictas (siempre al LLM para cero regresiones)
    if (CUSTOMER_QUESTION_RE.test(customerText)) return null
    if (isModifierOnlyTurn(customerText)) return null
    if (
      /\b(?:cambia|cambiar|change|quita|quitar|remove|mejor|instead|en\s+vez|dije|no\s+dije|actually|never\s*mind|cancel|borra|elimina|otro\s+igual|same|make\s+that|hazlo|doordash|door\s+dash|uber\s*eats|grubhub|postmates|picking\s+up|recoger|driver|repartidor|delivery|order\s+for|vasos?\s+de\s+agua|cups?\s+of\s+water|water\s+cup|caf[eé]s?|coffees?|crema\s+y\s+az[uú]car|creamers?|sugars?|es\s+todo|ser[ií]a\s+todo|solamente|nada\s+m[aá]s|that'?s\s+(?:it|all)|nothing\s+else|all\s+set|mitad|half|separad[ao]s?|aparte|on\s+the\s+side|bolsa|orden\s+\d+|order\s+\d+|con\s+todo|with\s+everything|everything|dorad[ao]|tostad[ao]|well\s+done|aluminio|partid[ao]|cut\s+in|extra\s+meat|doble\s+carne|meat\s+only|pura\s+carne|puro\s+(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas)|plato|plate|quesabirria|vampiro|alambre|desayuno|huevo|egg|chilaquiles|machaca|party\s+tray|charola|catering|combo|plus|adem[aá]s|y\s+me\s+das?|and\s+give\s+me|y\s+quiero|and\s+i\s+want|agua\s+fresca)\b/i.test(
        customerText
      )
    ) {
      return null
    }
    if (hasBulkDrinkContainer(customerText)) return null

    const iceNote = extractIceNote(customerText)
    const strippedForSingle = norm
      .replace(/^[¿¡.,!?\s]+/, '')
      .replace(/^(?:(?:hola|hi|hello|buenos\s+dias|buenas\s+tardes|buenas\s+noches|si|yes|yeah|ok|okay|y|and|eh|uh|um|ah|bueno|asi|este|pues|mira|mire|oiga|oye|entonces|well|so|a\s+ver)\s*[,!?¿¡]*\s*)+/i, '')
      .replace(/\b(?:tambien|also)\b/gi, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .replace(/^(?:(?:me\s+(?:puede|puedes|podria|podrias|da|das|regala|regalas)\s*(?:dar|regalar)?|dame|quiero|quisiera|voy\s+a\s+querer|puedo\s+pedir|can\s+i\s+(?:get|have)|could\s+i\s+(?:get|have)|i(?:'d|'ll)\s+(?:like|have|take)|i\s+want|let\s+me\s+get|give\s+me)\s+)+/i, '')
      .replace(/^(?:otros?|otras?)\s+(?=\d+|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)/i, '')
      .replace(/\b(?:por\s+favor|please|gracias|thanks|thank\s+you)\b/gi, '')
      .replace(/\b(?:poco|poquito|poquita|pocos|un\s+poco\s+de|no\s+mucho|menos|light|easy|little|less|sin|no|without|cero|zero|nada\s+de|extra|mucho|mas|more|aparte|on\s+the\s+side|al\s+lado)\s+(?:de\s+)?(?:hielo|ice)\b/gi, ' ')
      .replace(/\b(?:hielo|ice)\s+(?:poco|poquito|light|easy|aparte)\b/gi, ' ')
      .replace(/[.,!?¿¡]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()

    if (!strippedForSingle || strippedForSingle.split(/\s+/).length > 13) return null

    // Extraer cantidad inicial (SIN límite rápido artificial — Orden #627: hasta KORE_MAX_LINE_QUANTITY = 999!)
    let qty = 1
    let body = strippedForSingle
    const qtyLead = /^(\d+|un|una|uno|unos|unas|otro|otra|another|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|veinte|veinticinco|treinta|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|a|an)\s+(.+)$/i.exec(body)
    if (qtyLead) {
      const rawQ = qtyLead[1].toLowerCase()
      const parsedQ =
        rawQ === 'a' ||
        rawQ === 'an' ||
        rawQ === 'unos' ||
        rawQ === 'unas' ||
        rawQ === 'otro' ||
        rawQ === 'otra' ||
        rawQ === 'another'
          ? 1
          : NUMBER_WORD_MAP[rawQ] ?? Number.parseInt(rawQ, 10)
      if (!Number.isFinite(parsedQ) || parsedQ <= 0 || parsedQ > 999) return null
      qty = parsedQ
      body = qtyLead[2].trim()
    }

    const prefixSpoken = (
      spokenItem: string,
      addedLine?: { name: string; modifiers: unknown[]; notes?: string }
    ): string => {
      const ack = !autoResolvedPrefix && addedLine ? this.ackForLines([addedLine], this.lang) : this.nextAck(this.lang)
      const combined = autoResolvedPrefix ? `${autoResolvedPrefix} ${this.lang === 'en' ? 'and' : 'y'} ${spokenItem}` : spokenItem
      return `${ack}, ${combined}. ${this.nextTailPrompt()}`
    }

    const tryCommitFastItem = (
      itemName: string,
      modifiers: string[],
      notes: string,
      optsText: string,
      recordTier = false
    ): { reply: string } | null => {
      const menuItem = this.findMenuItem(itemName)
      const cleanMods = stripRedundantCheeseModifier(itemName, modifiers, customerText, menuItem)
      if (this.guardItemArgs(itemName, qty, cleanMods)) return null
      // Corrección inmediata (arriba o abajo, #27/#1401/#816) o reafirmación de cantidad sobre línea recién agregada en el turno inmediato anterior sin conector aditivo
      const prevLastLine = this.order.lines.length > 0 ? this.order.lines[this.order.lines.length - 1] : null
      const recentSameNameLine =
        this.lastTurnAddedLineIds.size > 0 && Date.now() - this.lastTurnAddedAtMs <= 30_000
          ? [...this.order.lines]
              .reverse()
              .find((l) => this.lastTurnAddedLineIds.has(l.lineId) && normalizeKoreText(l.name) === normalizeKoreText(itemName))
          : null
      const candidatePrevLine =
        recentSameNameLine ||
        (prevLastLine &&
        prevLastLine.lineId === this.lastAddedLineId &&
        Date.now() - this.lastAddedAtMs <= 30_000 &&
        normalizeKoreText(prevLastLine.name) === normalizeKoreText(itemName)
          ? prevLastLine
          : null)
      const isAdditiveCue = /^(?:y|and|plus)\s+/i.test(norm) || /\b(?:tambien|also)\b/i.test(norm) || ADDITIVE_QTY_CUE_RE.test(norm)
      const stripSplitTag = (s: string) => s.replace(/\[Orden\s+[12]\]/gi, '').trim()
      if (
        candidatePrevLine &&
        cleanMods.length === 0 &&
        candidatePrevLine.modifiers.length === 0 &&
        !stripSplitTag(notes) &&
        !stripSplitTag(candidatePrevLine.notes || '') &&
        !isAdditiveCue
      ) {
        if (qty === candidatePrevLine.quantity) {
          this.lastAddedAtMs = Date.now()
          toolsExecuted.push(`add_item:fast_reaffirm_same_qty(${candidatePrevLine.lineId}:${qty}x ${itemName})`)
          const spoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: [candidatePrevLine] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const reply =
            this.lang === 'en'
              ? `Yes, we already have ${spoken} on your order. ${this.nextTailPrompt()}`
              : `Sí, ya tenemos anotado ${spoken}. ${this.nextTailPrompt()}`
          return { reply }
        }
        const updOut = applyKoreTool(
          this.order,
          this.menu,
          'update_item',
          { line_id: candidatePrevLine.lineId, quantity: qty },
          this.buildToolOpts(optsText)
        )
        if (updOut.result.ok) {
          this.order = updOut.state
          this.hadCorrectionOrEditInSession = true
          this.lastAddedAtMs = Date.now()
          toolsExecuted.push(`update_item:fast_qty(${candidatePrevLine.lineId}:${candidatePrevLine.quantity}->${qty}x ${itemName})`)
          const updLine = this.order.lines.find((l) => l.lineId === candidatePrevLine.lineId)
          const spoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: updLine ? [updLine] : [] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const reply =
            qty < candidatePrevLine.quantity
              ? this.lang === 'en'
                ? `Sorry about that, I updated it to ${spoken}. ${this.nextTailPrompt()}`
                : `Disculpe, lo ajusté a ${spoken}. ${this.nextTailPrompt()}`
              : this.lang === 'en'
                ? `${this.nextAck(this.lang)}, updated to ${spoken}. ${this.nextTailPrompt()}`
                : `${this.nextAck(this.lang)}, actualizamos a ${spoken}. ${this.nextTailPrompt()}`
          return { reply }
        }
      }

      const finalNotes = this.activeSplitOrderIndex
        ? appendNoteUnique(notes, `[Orden ${this.activeSplitOrderIndex}]`)
        : notes
      const out = applyKoreTool(
        this.order,
        this.menu,
        'add_item',
        { item_name: itemName, quantity: qty, modifiers: cleanMods, notes: finalNotes },
        this.buildToolOpts(optsText)
      )
      if (!out.result.ok) return null
      this.order = out.state
      if (recordTier) this.recordTierPreferenceIfMeat(itemName)
      toolsExecuted.push(`add_item:fast(${qty}x ${itemName})`)
      const addedLine = this.order.lines[this.order.lines.length - 1]
      if (addedLine) {
        this.lastAddedLineId = addedLine.lineId
        this.lastAddedAtMs = Date.now()
      }
      const spoken = formatKoreSpokenOrderReadback(
        { ...this.order, lines: addedLine ? [addedLine] : [] },
        { lang: this.lang, includeTotal: false }
      ).itemsReadback
      return { reply: prefixSpoken(spoken, addedLine) }
    }

    // 1) Champurrado sencillo (tamaño único — absorbe "champurrado mediano/grande" 58x reales sin error!)
    if (
      /^(?:(?:mediano|mediana|medium|med|grande|large|lg|chico|chica|small|regular|normal)\s+)?champurrados?(?:\s+(?:mediano|mediana|medium|med|grande|large|lg|chico|chica|small|regular|normal))?$/i.test(
        body
      )
    ) {
      const askedExplicitSize = /\b(?:mediano|mediana|medium|med|grande|large|lg|chico|chica|small)\b/i.test(body)
      const res = tryCommitFastItem('Champurrado', [], '', customerText)
      if (res && askedExplicitSize) {
        const singleSizeNote =
          this.lang === 'en'
            ? 'Our Champurrado comes in one standard size.'
            : 'El champurrado viene en un solo tamaño.'
        return { reply: `${singleSizeNote} ${res.reply}` }
      }
      return res
    }

    // 2) Bebida fría de 1 solo sabor (con tamaño, "regular" no-cola, o pidiendo tamaño en 0 ms guardando nota de hielo!)
    const drinkPatterns: ReadonlyArray<{ re: RegExp; canonical: string; isCola?: boolean }> = [
      { re: /\bhorchatas?\b/i, canonical: 'Horchata' },
      { re: /\bjamaicas?\b/i, canonical: 'Jamaica' },
      { re: /\btamarindos?\b/i, canonical: 'Tamarindo' },
      { re: /\b(?:pinas?|pineapple)\b/i, canonical: 'Piña' },
      { re: /\b(?:coca\s*zero|coke\s*zero)\b/i, canonical: 'Coke Zero', isCola: true },
      { re: /\b(?:diet\s*coke|coca\s+(?:de\s+)?dieta|coca\s+light)\b/i, canonical: 'Diet Coke', isCola: true },
      { re: /\b(?:coca(?:\s*cola)?s?|cokes?)\b/i, canonical: 'Coke', isCola: true },
      { re: /\bsprites?\b/i, canonical: 'Sprite' },
      { re: /\b(?:lemonades?|limonadas?)\b/i, canonical: 'Lemonade' },
      { re: /\b(?:iced\s*teas?|te\s+helado)\b/i, canonical: 'Iced Tea' },
      { re: /\b(?:strawberry\s*fanta|fanta\s+(?:de\s+)?fresa)\b/i, canonical: 'Strawberry Fanta' },
      { re: /\b(?:orange\s*fanta|fanta\s+(?:de\s+)?naranja|fantas?)\b/i, canonical: 'Orange Fanta' },
    ]
    const matchedDrinks = drinkPatterns.filter((d) => d.re.test(body))
    const hasFoodWord = /\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|flan|cheesecake|arroz|frijol|rice|beans|chips)\b/i.test(body)
    if (matchedDrinks.length === 1 && !hasFoodWord && !/\b(?:mexican|mexicana|vidrio|botella|jarritos?|agua\s+embotellada)\b/i.test(body)) {
      const drink = matchedDrinks[0]
      const residue = body
        .replace(drink.re, ' ')
        .replace(/\b(?:agua|aguas|de|of|soda|drink|bebida|mediana?s?|medium|med|grandes?|large|lg|regular|normal|con|with)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (!residue) {
        const normalizedDrink = normalizeDrinkItemName(body, { allowColaRegular: false })
        if (/^(?:Medium|Large)\s+/i.test(normalizedDrink)) {
          const isLg = /^Large\s+/i.test(normalizedDrink)
          return tryCommitFastItem(
            normalizedDrink,
            [],
            iceNote || '',
            `${customerText} ${isLg ? 'grande' : 'mediana'}`
          )
        }
        // Bebida fría sin tamaño (o "Coca regular" en Turno 1) -> preguntar tamaño en 0 ms preservando iceNote!
        this.pending = {
          kind: 'drink_size',
          rawDishName: drink.canonical,
          quantity: qty,
          notes: iceNote || '',
          askedAtMs: Date.now(),
        }
        return {
          reply: this.lang === 'en' ? 'Medium or Large?' : '¿La prefiere mediana o grande?',
          clipKey: this.lang === 'en' ? 'ask_size_en' : 'ask_size_es',
        }
      }
    }

    // 3) Burritos sin carne & Quesadilla/Mulita de "solo queso" (Órdenes #719, #724 — 0 preguntas!)
    const matchedMeats = Array.from(
      new Set(
        Object.entries(CANONICAL_MEAT_LABEL)
          .filter(([k]) => new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(body))
          .map(([, v]) => v)
      )
    )
    const hasSuperWord = /\b(?:super|supreme|suprem[ao])\b/i.test(body)
    const hasRegularWord = /\b(?:regular|normal|sencill[ao])\b/i.test(body)
    const hasGuacWord = /\b(?:guacamole|guac|aguacate|avocado)\b/i.test(body) && !/\b(?:sin|no|without)\s+(?:guacamole|guac|aguacate|avocado)\b/i.test(body)
    const hasCreamWord = /\b(?:crema|sour\s*cream)\b/i.test(body) && !/\b(?:sin|no|without)\s+(?:crema|sour\s*cream)\b/i.test(body)
    const hasCheeseWord = /\b(?:queso|cheese)\b/i.test(body) && !/\b(?:sin|no|without)\s+(?:queso|cheese)\b/i.test(body)
    const hasRiceWord = /\b(?:arroz|rice)\b/i.test(body) && !/\b(?:sin|no|without)\s+(?:arroz|rice)\b/i.test(body)
    const hasBeansWord = /\b(?:frijol(?:es)?|beans?)\b/i.test(body) && !/\b(?:sin|no|without)\s+(?:frijol(?:es)?|beans?)\b/i.test(body)

    const hasNonMeatlessProteinOrSpecial =
      /\b(?:jamon|ham|salchicha|sausage|wiener|milanesa|tocino|bacon|carne|meat|vegetariano|veggie|papa|potato|chicharron|camaron|shrimp|pescado|fish|chile\s+relleno)\b/i.test(
        body
      )
    if (matchedMeats.length === 0 && !hasSuperWord && !hasGuacWord && !hasNonMeatlessProteinOrSpecial) {
      const { mods: explicitMods, remaining: modRemaining } = extractExplicitModifiers(body)
      const meatlessResidue = modRemaining
        .replace(
          /\b(?:burritos?|quesadillas?|mulitas?|arroz|rice|frijol(?:es)?|beans?|queso|cheese|crema|sour\s*cream|solo|solamente|puro|pura|just|only|a|an|un|una|de|of|with|con|y|e|and)\b/gi,
          ' '
        )
        .replace(/\s+/g, ' ')
        .trim()
      if (!meatlessResidue && /\bburritos?\b/i.test(body) && (hasBeansWord || hasRiceWord)) {
        const extraMods = [...explicitMods]
        let targetSku: string | null = null
        if (hasBeansWord && hasRiceWord && hasCheeseWord) {
          targetSku = 'Burrito Beans/Cheese/Rice'
          if (hasCreamWord && !extraMods.includes('Sour Cream')) extraMods.push('Sour Cream')
        } else if (hasBeansWord && hasRiceWord && !hasCreamWord) {
          targetSku = 'Burrito Rice/Beans'
        } else if (hasBeansWord && hasCheeseWord && !hasCreamWord) {
          targetSku = 'Burrito Beans/Cheese'
        } else if (hasBeansWord && !hasRiceWord && !hasCheeseWord && !hasCreamWord) {
          targetSku = 'Burrito Rice/Beans'
          if (!extraMods.includes('No Rice')) extraMods.push('No Rice')
        }
        if (targetSku) {
          const res = tryCommitFastItem(targetSku, extraMods, '', `${customerText} regular`)
          if (res) return res
        }
      }
      if (!meatlessResidue && /\bquesadillas?\b/i.test(body) && hasCheeseWord && !hasCreamWord && !hasBeansWord && !hasRiceWord) {
        const res = tryCommitFastItem('Quesadilla Queso', explicitMods, '', `${customerText} regular`)
        if (res) return res
      }
      if (!meatlessResidue && /\bmulitas?\b/i.test(body) && hasCheeseWord && !hasCreamWord && !hasBeansWord && !hasRiceWord) {
        const res = tryCommitFastItem('Mulita Queso', explicitMods, '', `${customerText} regular`)
        if (res) return res
      }
    }

    // 4) Torta Cubana simple (sin carne adicional)
    if (/\btortas?\s+cubanas?\b/i.test(body) && matchedMeats.length === 0) {
      const { mods, remaining } = extractExplicitModifiers(body.replace(/\btortas?\s+cubanas?\b/i, ' '))
      if (!remaining) {
        const res = tryCommitFastItem('Torta Cubana', mods, '', customerText)
        if (res) return res
      }
    }

    // 4b) Platillo simple que requiere carne sin carne especificada ("dos mulitas", "four super burritos", "un taco") -> 0 ms!
    if (
      matchedMeats.length === 0 &&
      !hasNonMeatlessProteinOrSpecial &&
      !hasCheeseWord &&
      !hasBeansWord &&
      !hasRiceWord &&
      !hasGuacWord &&
      !hasCreamWord &&
      findUnavailableMeatsInText(body).length === 0
    ) {
      const bareDishMap: ReadonlyArray<{ re: RegExp; canonical: string; supportsSuper?: boolean }> = [
        { re: /\btacos?\b/i, canonical: 'Taco' },
        { re: /\btortas?\b/i, canonical: 'Torta' },
        { re: /\bsopes?\b/i, canonical: 'Sope' },
        { re: /\bburritos?\b/i, canonical: 'Burrito', supportsSuper: true },
        { re: /\bquesadillas?\b/i, canonical: 'Quesadilla', supportsSuper: true },
        { re: /\bmulitas?\b/i, canonical: 'Mulita', supportsSuper: true },
        { re: /\bnachos?\b/i, canonical: 'Super Nachos' },
      ]
      const bareHits = bareDishMap.filter((d) => d.re.test(body))
      if (bareHits.length === 1) {
        const bareDish = bareHits[0]
        const residue = body
          .replace(bareDish.re, ' ')
          .replace(/\b(?:super|supreme|suprem[ao]|regular|normal|sencill[ao]|de|of|a|an|un|una|unos|unas)\b/gi, ' ')
          .replace(/\s+/g, ' ')
          .trim()
        if (!residue) {
          // Fix Orden #816 (v1.5.5): si en el turno INMEDIATO anterior se agregaron >=2 piezas de este mismo platillo
          // (ej. "2 mulitas regulares de asada") y el cliente corrige al instante sin conector aditivo con cantidad menor ("una mulita"),
          // ajustar la cantidad existente en 0 ms (2 -> 1) en vez de abrir un pedido nuevo y sumar 3!
          const isAdditiveBareDish =
            /^(?:y|and|plus)\s+/i.test(norm) || /\b(?:tambien|also)\b/i.test(norm) || ADDITIVE_QTY_CUE_RE.test(norm)
          const hasExplicitNumInBare = /\b(?:\d+|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)\b/i.test(norm)
          if (!isAdditiveBareDish && hasExplicitNumInBare && this.lastTurnAddedLineIds.size > 0 && Date.now() - this.lastTurnAddedAtMs <= 30_000) {
            const matchingRecentDishLines = this.order.lines.filter(
              (l) => this.lastTurnAddedLineIds.has(l.lineId) && bareDish.re.test(l.name) && l.quantity > qty
            )
            if (matchingRecentDishLines.length === 1) {
              const fixLine = matchingRecentDishLines[0]
              const updOut = applyKoreTool(
                this.order,
                this.menu,
                'update_item',
                { line_id: fixLine.lineId, quantity: qty },
                this.buildToolOpts(customerText)
              )
              if (updOut.result.ok) {
                this.order = updOut.state
                this.hadCorrectionOrEditInSession = true
                this.lastAddedAtMs = Date.now()
                toolsExecuted.push(`update_item:fast_downward_qty(${fixLine.lineId}:${fixLine.quantity}->${qty}x ${fixLine.name})`)
                const updLine = this.order.lines.find((l) => l.lineId === fixLine.lineId)
                const spoken = formatKoreSpokenOrderReadback(
                  { ...this.order, lines: updLine ? [updLine] : [] },
                  { lang: this.lang, includeTotal: false }
                ).itemsReadback
                const reply =
                  this.lang === 'en'
                    ? `Sorry about that, I updated it to ${spoken}. ${this.nextTailPrompt()}`
                    : `Disculpe, lo ajusté a ${spoken}. ${this.nextTailPrompt()}`
                return { reply }
              }
            }
          }
          const rawDishName =
            hasSuperWord && bareDish.supportsSuper ? `Super ${bareDish.canonical}` : bareDish.canonical
          this.pending = {
            kind: 'meat',
            rawDishName,
            quantity: qty,
            ...(hasRegularWord && bareDish.supportsSuper ? { tier: 'regular' } : hasSuperWord && bareDish.supportsSuper ? { tier: 'super' } : {}),
            askedAtMs: Date.now(),
          }
          return {
            reply: this.lang === 'en' ? 'Sure, which meat would you like?' : 'Claro, ¿de qué carne le gustaría?',
            clipKey: this.lang === 'en' ? 'ask_meat_en' : 'ask_meat_es',
          }
        }
      }
    }

    // 5) 1 platillo simple con 1 sola carne explícita (Taco / Torta / Sope / Burrito / Quesadilla / Mulita)
    if (matchedMeats.length === 1) {
      const meatLabel = matchedMeats[0]
      const dishMap: ReadonlyArray<{ re: RegExp; canonical: string; family?: 'burrito' | 'quesadilla' | 'mulita' }> = [
        { re: /\btacos?\b/i, canonical: 'Taco' },
        { re: /\btortas?\b/i, canonical: 'Torta' },
        { re: /\bsopes?\b/i, canonical: 'Sope' },
        { re: /\bburritos?\b/i, canonical: 'Burrito', family: 'burrito' },
        { re: /\bquesadillas?\b/i, canonical: 'Quesadilla', family: 'quesadilla' },
        { re: /\bmulitas?\b/i, canonical: 'Mulita', family: 'mulita' },
        { re: /\bnachos?\b/i, canonical: 'Super Nachos' },
      ]
      const matchedDishes = dishMap.filter((d) => d.re.test(body))
      if (matchedDishes.length === 1) {
        const dish = matchedDishes[0]
        const bodyWithoutDishAndMeat = body
          .replace(dish.re, ' ')
          .replace(/\b(?:carne\s+asada|al\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|steak)\b/gi, ' ')
          .replace(/\b(?:de|of|with|con|beef|pork)\b/gi, ' ')
        const { mods, remaining } = extractExplicitModifiers(bodyWithoutDishAndMeat)
        if (!remaining) {
          const baseName = `${dish.canonical} ${meatLabel}`
          if (!dish.family) {
            const finalDishMods =
              dish.canonical === 'Super Nachos' && !mods.some((m) => /queso\s+on\s+the\s+(?:chips|side)/i.test(m))
                ? [...mods, 'Queso on the chips']
                : mods
            return tryCommitFastItem(baseName, finalDishMods, '', customerText)
          }
          // Familia Burrito / Quesadilla / Mulita CON CARNE -> Opción 2 híbrida!
          const inheritedTier = this.sessionMeatTierByFamily.get(dish.family)
          const chosenTier: 'super' | 'regular' | null = hasSuperWord
            ? 'super'
            : hasRegularWord
              ? 'regular'
              : inheritedTier ?? null
          if (!chosenTier && this.itemHasSuperCounterpart(baseName)) {
            this.pending = {
              kind: 'tier',
              rawDishName: baseName,
              quantity: qty,
              meat: meatLabel,
              modifiers: mods,
              notes: '',
              tierAskCount: 1,
              askedAtMs: Date.now(),
            }
            return {
              reply: this.lang === 'en' ? 'Would you like that Regular or Super?' : '¿Lo prefiere Regular o Super?',
              clipKey: this.lang === 'en' ? 'ask_tier_en' : 'ask_tier_es',
            }
          }
          const finalTier = chosenTier || 'regular'
          const targetName = finalTier === 'super' ? `Super ${baseName}` : baseName
          return tryCommitFastItem(targetName, mods, '', `${customerText} ${finalTier}`, true)
        }
      }
    }

    return null
  }

  private guardItemArgs(rawItem: string, _qty: number, _modifiers: string[], _lineId?: string): string | null {
    // Regla oficial Tacos Gavilan (Orden #627): NO hay límite de artículos ni "límite rápido" — aceptar cualquier cantidad directo.
    const oos = this.checkOutOfStockViolation(rawItem)
    if (oos) {
      const lbl = this.lang === 'en' ? oos.labelEn : oos.labelEs
      return this.lang === 'en'
        ? `Sorry, we're out of ${lbl} right now. Would you like another option?`
        : `Disculpe, por el momento se nos agotó ${lbl}. ¿Desea cambiarlo por otra opción?`
    }
    return null
  }

  /**
   * Despacha primero por `errCode` exacto (evita que un texto de `breakfast_closed` mencionando
   * `"Regular/Super burritos"` dispare erróneamente `"¿Lo prefiere Regular o Super?"`),
   * y solo cae a heurísticas de mensaje si el código no es uno de los conocidos.
   */
  private buildSafeReplyFromToolError(
    errCode: string,
    errMessage: string,
    rawItem: string,
    args: Record<string, unknown>,
    customerText = ''
  ): string {
    const code = String(errCode || '').trim().toLowerCase()
    const msgLower = String(errMessage || '').toLowerCase()
    const rescuedPendingMods = customerText
      ? mergeModifiersUnique(args.modifiers, extractTurnExplicitModifiersForItem(customerText, rawItem, this.findMenuItem(rawItem)))
      : Array.isArray(args.modifiers)
        ? args.modifiers.map(String)
        : []
    const rawQtyArg = Number(args.quantity ?? 1)
    const rescuedPendingQty = rawQtyArg > 1 ? rawQtyArg : customerText ? extractExplicitQuantityNearDish(customerText, rawItem) : 1

    // 1. Despacho EXACTO por error_code (siempre prioritario)
    switch (code) {
      case 'breakfast_closed':
      case 'breakfast_unavailable':
        return this.lang === 'en'
          ? 'Breakfast ends at 2 PM. What else can I get you?'
          : 'Desayunos solo hasta las 2 PM. ¿Qué más le ofrezco?'

      case 'empty_order':
      case 'order_empty':
        this.pending = null
        return this.lang === 'en'
          ? "Sorry, I don't have any items on your order yet — what would you like to order?"
          : 'Disculpe, aún no tengo platillos anotados — ¿qué le gustaría ordenar?'

      case 'clarify_regular_or_super':
      case 'clarify_tier': {
        // Candado Opción 2: JAMÁS preguntar Regular o Super en platillos sin carne o sin contraparte Super
        if (this.isMeatlessMenuItem(rawItem) || !this.itemHasSuperCounterpart(rawItem)) {
          this.pending = null
          return this.lang === 'en'
            ? 'Could you confirm which exact item you would like?'
            : '¿Me podría confirmar qué platillo exacto le gustaría?'
        }
        const prevCount = this.pending?.kind === 'tier' ? (this.pending.tierAskCount ?? 1) : 0
        this.pending = {
          kind: 'tier',
          rawDishName: rawItem,
          quantity: rescuedPendingQty,
          modifiers: rescuedPendingMods,
          notes: typeof args.notes === 'string' ? args.notes : '',
          tierAskCount: prevCount + 1,
          askedAtMs: Date.now(),
        }
        return this.lang === 'en' ? 'Would you like that Regular or Super?' : '¿Lo prefiere Regular o Super?'
      }

      case 'clarify_drink_size': {
        this.pending = {
          kind: 'drink_size',
          rawDishName: rawItem,
          quantity: Number(args.quantity ?? 1),
          modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
          notes: typeof args.notes === 'string' ? args.notes : '',
          askedAtMs: Date.now(),
        }
        const askedSmall = /\b(?:peque[ñn][ao]s?|chic[ao]s?|small|sm)\b/i.test(customerText)
        if (askedSmall) {
          return this.lang === 'en'
            ? 'Our smallest size is medium — would you like medium or large?'
            : 'La más chica que manejamos es mediana — ¿la prefiere mediana o grande?'
        }
        return this.lang === 'en' ? 'Medium or Large?' : '¿La prefiere mediana o grande?'
      }

      case 'clarify_salsa_color':
      case 'missing_salsa_color':
        this.pending = {
          kind: 'salsa_color',
          rawDishName: rawItem,
          quantity: Number(args.quantity ?? 1),
          lineId: typeof args.line_id === 'string' ? args.line_id : undefined,
          askedAtMs: Date.now(),
        }
        return this.lang === 'en' ? 'Green or red salsa?' : '¿Salsa verde o salsa roja?'

      case 'incomplete_order_items':
        if (msgLower.includes('salsa')) {
          this.pending = {
            kind: 'salsa_color',
            rawDishName: rawItem || 'Orden',
            quantity: 1,
            askedAtMs: Date.now(),
          }
          return this.lang === 'en' ? 'Green or red salsa?' : '¿Salsa verde o salsa roja?'
        }
        if (msgLower.includes('tortilla') || msgLower.includes('corn') || msgLower.includes('flour')) {
          const platoLine = this.order.lines.find((l) => /\bplato\b/i.test(l.name))
          this.pending = {
            kind: 'tortilla',
            rawDishName: platoLine?.name || rawItem || 'Plato',
            quantity: platoLine?.quantity || 1,
            lineId: platoLine?.lineId,
            askedAtMs: Date.now(),
          }
          return this.lang === 'en' ? 'Corn or flour tortillas?' : '¿Con tortillas de maíz o de harina?'
        }
        if (msgLower.includes('taco plate') || msgLower.includes('3 tacos')) {
          return this.lang === 'en'
            ? 'Which meats would you like for your 3 tacos on the Taco Plate?'
            : '¿De qué carne le gustaría los 3 tacos de su Taco Plate?'
        }
        break

      case 'missing_driver_orders':
        return this.lang === 'en'
          ? 'Sure! What is the customer name or order code on your delivery app?'
          : 'Claro, ¿cuál es el nombre del cliente o el código de la orden en su aplicación?'

      case 'missing_meat':
      case 'clarify_meat':
        this.pending = {
          kind: 'meat',
          rawDishName: rawItem,
          quantity: rescuedPendingQty,
          modifiers: rescuedPendingMods,
          notes: typeof args.notes === 'string' ? args.notes : '',
          askedAtMs: Date.now(),
        }
        return this.lang === 'en' ? 'Sure, which meat would you like?' : 'Claro, ¿de qué carne le gustaría?'

      case 'missing_tortilla':
      case 'clarify_tortilla':
        this.pending = {
          kind: 'tortilla',
          rawDishName: rawItem,
          quantity: Number(args.quantity ?? 1),
          modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
          notes: typeof args.notes === 'string' ? args.notes : '',
          askedAtMs: Date.now(),
        }
        return this.lang === 'en' ? 'Corn or flour tortillas?' : '¿Con tortillas de maíz o de harina?'

      case 'unavailable_meat_no_silent_swap': {
        const unavailList = findUnavailableMeatsInText(`${customerText} ${rawItem}`)
        const unavailLabel = unavailList.length > 0 ? formatUnavailableMeatLabel(unavailList[0]) : 'that meat'
        if (rawItem) {
          const baseDish = rawItem
            .replace(
              /\b(?:tripas?|tripes?|fajitas?|suadero|birria|cachetes?|trompas?|barbacoa|sesos?|longaniza|carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/gi,
              ''
            )
            .replace(/\s{2,}/g, ' ')
            .trim()
          if (baseDish && /\b(?:taco|burrito|quesadilla|mulita|sope|torta|plato|nachos?)\b/i.test(baseDish)) {
            this.pending = {
              kind: 'meat',
              rawDishName: baseDish,
              quantity: rescuedPendingQty,
              modifiers: rescuedPendingMods,
              notes: typeof args.notes === 'string' ? args.notes : '',
              askedAtMs: Date.now(),
            }
          }
        }
        return this.lang === 'en'
          ? `Sorry, we don't carry ${unavailLabel} at Tacos Gavilan. Which other meat would you like?`
          : `Disculpe, en Tacos Gavilan no manejamos ${unavailLabel}. ¿De qué otra carne le gustaría?`
      }
    }

    // 1b. Si item_not_found corresponde a una carne/producto no manejado (ej. "fajita", "birria", "tripa"), decirlo explícitamente (cero sustitución silenciosa)
    if (code === 'item_not_found') {
      const unavailInNotFound = findUnavailableMeatsInText(`${customerText} ${rawItem}`)
      if (unavailInNotFound.length > 0) {
        const unavailLabel = formatUnavailableMeatLabel(unavailInNotFound[0])
        const baseDish = rawItem
          .replace(
            /\b(?:tripas?|tripes?|fajitas?|suadero|birria|cachetes?|trompas?|barbacoa|sesos?|longaniza|carne\s+asada|asada|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/gi,
            ''
          )
          .replace(/\s{2,}/g, ' ')
          .trim()
        if (baseDish && /\b(?:taco|burrito|quesadilla|mulita|sope|torta|plato|nachos?)\b/i.test(baseDish)) {
          this.pending = {
            kind: 'meat',
            rawDishName: baseDish,
            quantity: rescuedPendingQty,
            modifiers: rescuedPendingMods,
            notes: typeof args.notes === 'string' ? args.notes : '',
            askedAtMs: Date.now(),
          }
          return this.lang === 'en'
            ? `Sorry, we don't carry ${unavailLabel} at Tacos Gavilan. Which other meat would you like?`
            : `Disculpe, en Tacos Gavilan no manejamos ${unavailLabel}. ¿De qué otra carne le gustaría?`
        }
        return this.lang === 'en'
          ? `Sorry, we don't carry ${unavailLabel} at Tacos Gavilan. Would you like tacos, a burrito, mulita, or quesadilla with another meat?`
          : `Disculpe, en Tacos Gavilan no manejamos ${unavailLabel}. ¿Le gustaría ordenar tacos, burrito, mulita o quesadilla de otra carne?`
      }
    }

    // 2. Heurísticas secundarias solo cuando el error_code es genérico (ej. modifier_rules)
    const lowMsg = `${code} ${msgLower}`
    const lowItem = normalizeKoreText(rawItem)
    if (lowMsg.includes('breakfast') && (lowMsg.includes('2:00') || lowMsg.includes('closed') || lowMsg.includes('ended'))) {
      return this.lang === 'en'
        ? 'Breakfast ends at 2 PM. What else can I get you?'
        : 'Desayunos solo hasta las 2 PM. ¿Qué más le ofrezco?'
    }
    if (
      lowItem.includes('agua fresca') ||
      (lowMsg.includes('agua fresca') && (lowMsg.includes('flavor') || lowMsg.includes('sabor') || lowMsg.includes('horchata')))
    ) {
      this.pending = {
        kind: 'drink_flavor',
        rawDishName: rawItem || 'Agua Fresca',
        quantity: Number(args.quantity ?? 1),
        notes: typeof args.notes === 'string' ? args.notes : '',
        askedAtMs: Date.now(),
      }
      return this.lang === 'en'
        ? 'Which agua fresca flavor would you like: horchata, jamaica, pineapple, or tamarind?'
        : '¿De qué sabor le gustaría el agua fresca: horchata, jamaica, piña o tamarindo?'
    }
    if (lowMsg.includes('taco plate') || (lowMsg.includes('3 tacos') && lowMsg.includes('meat')) || lowMsg.includes('taco_plate')) {
      this.pending = {
        kind: 'meat',
        rawDishName: 'Taco Plate',
        quantity: Number(args.quantity ?? 1),
        modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
        notes: typeof args.notes === 'string' ? args.notes : '',
        askedAtMs: Date.now(),
      }
      return this.lang === 'en'
        ? 'The Taco Plate includes 3 tacos with rice and beans. Which meats would you like for your 3 tacos?'
        : 'El Taco Plate incluye 3 tacos con arroz y frijoles. ¿De qué carne le gustaría sus 3 tacos?'
    }
    if (lowMsg.includes('salsa')) {
      this.pending = {
        kind: 'salsa_color',
        rawDishName: rawItem,
        quantity: Number(args.quantity ?? 1),
        lineId: typeof args.line_id === 'string' ? args.line_id : undefined,
        askedAtMs: Date.now(),
      }
      return this.lang === 'en' ? 'Green or red salsa?' : '¿Salsa verde o salsa roja?'
    }
    if (lowMsg.includes('regular') && lowMsg.includes('super')) {
      if (!this.isMeatlessMenuItem(rawItem) && this.itemHasSuperCounterpart(rawItem)) {
        this.pending = {
          kind: 'tier',
          rawDishName: rawItem,
          quantity: Number(args.quantity ?? 1),
          modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
          notes: typeof args.notes === 'string' ? args.notes : '',
          askedAtMs: Date.now(),
        }
        return this.lang === 'en' ? 'Would you like that Regular or Super?' : '¿Lo prefiere Regular o Super?'
      }
    }
    if (
      (lowMsg.includes('mediana') || lowMsg.includes('medium') || lowMsg.includes('size')) &&
      ANY_DRINK_LINE_RE.test(rawItem) &&
      !/\b(?:burrito|taco|quesadilla|mulita|torta|sope|nacho|plate|plato)\b/i.test(rawItem)
    ) {
      this.pending = {
        kind: 'drink_size',
        rawDishName: rawItem,
        quantity: Number(args.quantity ?? 1),
        modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
        notes: typeof args.notes === 'string' ? args.notes : '',
        askedAtMs: Date.now(),
      }
      return this.lang === 'en' ? 'Medium or Large?' : '¿La prefiere mediana o grande?'
    }
    if (lowMsg.includes('meat') || lowMsg.includes('carne')) {
      this.pending = {
        kind: 'meat',
        rawDishName: rawItem,
        quantity: Number(args.quantity ?? 1),
        modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
        notes: typeof args.notes === 'string' ? args.notes : '',
        askedAtMs: Date.now(),
      }
      return this.lang === 'en' ? 'Sure, which meat would you like?' : 'Claro, ¿de qué carne le gustaría?'
    }
    if (lowMsg.includes('tortilla') || lowMsg.includes('flour') || lowMsg.includes('harina')) {
      this.pending = {
        kind: 'tortilla',
        rawDishName: rawItem,
        quantity: Number(args.quantity ?? 1),
        modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
        notes: typeof args.notes === 'string' ? args.notes : '',
        askedAtMs: Date.now(),
      }
      return this.lang === 'en' ? 'Corn or flour tortillas?' : '¿Con tortillas de maíz o de harina?'
    }

    return this.lang === 'en'
      ? 'Could you clarify which exact item or meat you would like for that?'
      : '¿Me podría aclarar exactamente de qué carne o qué platillo le gustaría?'
  }

  private async runStructuredLlmBrain(
    customerText: string,
    askedTotal: boolean,
    toolsExecuted: string[],
    autoResolvedRegularPrefix = ''
  ): Promise<{
    reply: string
    shouldClose: boolean
    closeReason?: 'order_confirmed' | 'customer_cancelled'
    clipKey?: string
    shouldHandoffToCashier?: boolean
    handoffReason?: string
  }> {
    const cartSummary =
      this.order.lines.length > 0
        ? this.order.lines
            .map(
              (l) =>
                `[${l.lineId}] ${l.quantity}x ${l.name}${l.modifiers.length ? ` (${l.modifiers.map((m) => m.name).join(', ')})` : ''}${l.notes ? ` [${l.notes}]` : ''}`
            )
            .join('; ')
        : '(vacío)'

    const oosText = this.outOfStock.length
      ? `AGOTADOS HOY (86'd — PROHIBIDO AGREGAR): ${this.outOfStock.map((o) => `${o.labelEs} / ${o.labelEn}`).join(', ')}`
      : 'Todos los productos disponibles.'

    const recentTurns = this.history
      .slice(-8)
      .map((h) => `${h.role === 'customer' ? 'Cliente' : 'Kora'}: ${h.text}`)
      .join('\n')

    const pendingNote = this.pending
      ? `ACLARACIÓN PENDIENTE ACTIVA: El cliente YA pidió "${this.pending.rawDishName}" (cantidad: ${this.pending.quantity}${this.pending.meat ? `, carne: ${this.pending.meat}` : ''}${this.pending.partialSelectedMeats?.length ? `, carnes ya elegidas: ${this.pending.partialSelectedMeats.map((m) => `${m.qty}x ${m.meat}`).join(', ')}` : ''}${this.pending.modifiers?.length ? `, mods previos: ${this.pending.modifiers.join(', ')}` : ''}) y solo le faltaba aclarar "${this.pending.kind}". Si el cliente responde ahora a esa aclaración (ej. "Super, sin crema y con tortilla dorada" o "No super, regular, y una horchata grande"), USA EL PLATILLO Y CARNE YA PEDIDOS ("${this.pending.rawDishName}") sin volver a preguntar la carne, e incluye TODOS los modificadores en modifiers[] y cualquier producto adicional en actions[]!`
      : 'Sin aclaración pendiente.'

    const ptClock = getPacificTimeContext(this.getSessionNow())
    const storeCustomerNameEs = formatCustomerStoreName({ id: this.params.storeId, name: this.store?.name }, 'es')
    const storeCustomerNameEn = formatCustomerStoreName({ id: this.params.storeId, name: this.store?.name }, 'en')
    const ebtNote =
      this.store?.acceptsEbt === false
        ? 'Esta sucursal NO acepta EBT/CalFresh.'
        : 'EBT/CalFresh se acepta ÚNICAMENTE adentro en el mostrador del comedor (NO en la ventanilla del Drive-Thru).'

    const systemPrompt = [
      `Eres el motor JSON determinista de órdenes Drive-Thru para **Tacos Gavilan** en **${storeCustomerNameEs}** / **${storeCustomerNameEn}** (California, precios en USD).`,
      `IDIOMA ACTUAL DEL CLIENTE: "${this.lang}" (${this.lang === 'en' ? 'INGLÉS' : 'ESPAÑOL'})${this.langLocked ? ' — BLOQUEADO, responde SIEMPRE en este idioma salvo que pida explícitamente cambiar.' : ''}`,
      `HORA ACTUAL EN CALIFORNIA: ${ptClock.localTimeLabel}. DESAYUNOS: ${ptClock.breakfastOpen ? 'DISPONIBLES (hasta las 2:00 PM PT)' : 'CERRADOS por hoy (solo hasta 2:00 PM PT; ofrece menú regular; Café/Champurrado todo el día)'}. ${ebtNote}`,
      'ESQUEMA DE ARGS OBLIGATORIO EN actions[]:',
      '- add_item: {"item_name": "SKU exacto del MENÚ OFICIAL", "quantity": number, "modifiers": string[], "notes": string} — OBLIGATORIO: TODA exclusión/condimento/extra/preparación ("No Sour Cream", "No Beans", "No Rice", "Double Meat", "Jack Cheese", "Guacamole", "Cebolla Asada", "Tortilla Dorada", "Tortilla No Grasa", "Carne Dorada", "Salsa Verde", "Salsa Roja", "Onions & Cilantro") SIEMPRE va en modifiers[], NUNCA en notes ni omitida!',
      '- add_items: {"items": [{"item_name": "...", "quantity": number, "modifiers": string[], "notes": string}]}',
      '- update_item: {"line_id": "L1", "quantity"?: number, "item_name"?: string, "add_modifiers"?: string[], "remove_modifiers"?: string[], "notes"?: string} — SIEMPRE pasa los modificadores nuevos en add_modifiers[] (NUNCA llames update_item vacío diciendo en reply que agregaste algo!).',
      '- remove_item: {"line_id": "L1"}',
      '- register_driver_pickup: {"platform": "DoorDash|Uber Eats|Grubhub|Postmates|Other", "orders": [{"customer_name": string, "order_code"?: string}], "confirm_pickup"?: true} (SIEMPRE pasa `orders` como arreglo de objetos y manda al repartidor a Ventana 2!)',
      '- confirm_order: {} (SOLO cuando el cliente diga que ya terminó; SIEMPRE incluye confirm_order al cerrar!)',
      '',
      'REGLAS ESTRICTAS:',
      '1. IDIOMA: Mirror exacto del cliente ("es" o "en"). Nombres mexicanos del menú ("mulita de chorizo", "tacos de lengua") en frase en inglés siguen siendo "en".',
      '2. PROHIBIDO INVENTAR CARNE: Si piden Taco/Burrito/Quesadilla/Mulita/Torta/Sope/Plato/Nachos/Taco Plate sin decir carne (salvo Torta Cubana, Quesadilla Queso, Burrito Rice/Beans), NO agregues — pregunta qué carne quieren y llena clarify.kind="meat". NUNCA heredes la carne de otro platillo ya mencionado hacia unos Nachos o platillo nuevo sin carne (ej. "Quiero una torta de asada, quiero unos nachos" -> pregunta "¿De qué carne le gustaría sus nachos?"). En Taco Plate pasa item_name="Taco Plate" y modifiers=["3x Taco <Carne>"] (y JAMÁS preguntes maíz o harina!). EMPACADO "EN UN PLATO" / "EN OTRO PLATO" ≠ "Taco Plate": si dicen "cinco tacos de cabeza en un plato" o "ponme en otro plato tres tacos más y un sope de cabeza", NO uses "Taco Plate" — agrega tacos individuales (`Taco Cabeza`, `quantity: 5`, `notes: "En un plato"` / `"En otro plato"`) y el sope (`Sope Cabeza`, `notes: "En otro plato"`), heredando la carne mencionada ("cabeza") para "tres tacos más y un sope de cabeza". Usa "Taco Plate" cuando pidan explícitamente "Taco Plate", "plato de 3 tacos", "tacos con arroz y frijol" o "three tacos and rice and beans" / "3 tacos with rice and beans" (sin "en un plato" empacado!). Si dicen "un burrito más" y ya hay un burrito en CARRITO ACTUAL, pregunta si lo quieren de la misma carne. No vendemos "Fajita" en Tacos Gavilan; si un cliente pide "fajita", dile amablemente que no manejamos fajita en nuestro menú y pregúntale qué otra carne prefiere — PROHIBIDO sustituirla por carne asada sin que el cliente lo pida.',
      '3. REGULAR vs SUPER (OPCIÓN 2 HÍBRIDA — CERO BUCLES Y CERO PREGUNTAS EN SIN CARNE): CERO preguntas Regular/Super en platillos SIN CARNE ("Burrito Rice/Beans", "Burrito Beans/Cheese", "Burrito Beans/Cheese/Rice" + "Sour Cream", "Burrito Vegetariano") ni en "quesadilla de solo queso" ("Quesadilla Queso") ni en "mulita de solo queso" ("Mulita Queso") ni en SKUs sin contraparte Super! En el 1.er Burrito/Quesadilla/Mulita CON CARNE sin especificar regular ni super, pregunta "¿Lo prefiere Regular o Super?" (máximo 1 vez). Si el cliente pregunta qué lleva el Super o el Regular ("El super, ¿qué es lo que le ponen?", "what comes on a super?") ANTES de decidir, responde brevemente los ingredientes exactos y vuelve a preguntar "¿Lo prefiere Regular o Super?" SIN agregarlo todavía. Si el cliente ya definió su tier en esta familia CON CARNE o enumera ingredientes específicos sin guacamole+crema juntos, agrega directo sin preguntar. Si el cliente pasa a otro platillo, SIEMPRE agrégalo sin bloquearlo.',
      '4. MODIFICACIONES, RECAPITULACIÓN, MEAT ONLY Y CORRECCIONES: actions[] SOLO debe incluir ítems NUEVOS — JAMÁS dupliques el carrito ni sobrescribas/cambies el platillo o la carne de una línea existente salvo que el cliente use explícitamente una palabra de cambio ("no", "instead", "change", "actually", "mejor", "en vez", "dije", "make it")! Si una línea tiene cantidad >= 2 (ej. "3x Torta Asada") y el cliente modifica SOLO una parte ("una sin cebolla", "dos normales y una sin lechuga", "one without onion"), SIEMPRE parte la línea preservando el total exacto: update_item(line_id, quantity: 2) SIN ese modificador + add_item("Torta Asada", quantity: 1, modifiers: ["No Onion"]) — JAMÁS reduzcas el total ni apliques el modificador a todas! Si el cliente dice otro platillo ("Super Quesadilla") o una carne suelta ("carnitas") sin palabra de cambio, JAMÁS borres ni cambies lo que ya pidió: agrega el platillo nuevo o pregunta qué platillo quiere de esa carne. Si el cliente RECAPITULA su orden ("O sea, un burrito regular, dos tacos y dos champurrados" o "burrito sin cebolla y dos tortas sin tomate, ¿correcto?"), NO uses add_item, NO copies notas de un platillo a otro (jamás pongas "Sin tomate" en un burrito!) ni cierres con confirm_order (sin "es todo"): solo ajusta cantidades distintas con update_item y pregunta "¿Algo más?". Si dicen "Never mind the horchata, give me jamaica instead" o "En vez de la horchata dame jamaica", usa SIEMPRE remove_item + add_item! Si dicen "deme las cuatro iguales al pastor" / "make them all pastor", actualiza la línea elegida al total y usa remove_item para quitar las otras carnes de esa misma familia! NUNCA agregues "Double Meat" salvo que el cliente diga explícitamente "doble carne", "carne extra" o "double/extra meat" (jamás por "carne" suelta!). Si solo agrega modificadores/extras ("con mucha extra carne", "with jack cheese", "avocado", "y cebolla asada", "grill that burrito"), usa update_item con add_modifiers[] explícito ("Double Meat", "Jack Cheese", "Guacamole", "Cebolla Asada", "Tortilla Dorada"). "grill that burrito"/"burrito dorado" = "Tortilla Dorada" (NUNCA "Carne Dorada", reservado solo a carne crujiente). En burritos, "only the meat"/"pura carne"/"solo la carne" = SKU "Meat Only Burrito <Carne>" (o "Meat Only Super Burrito <Carne>"), NO Burrito normal sin arroz ni frijol! "una orden de guacamole"/"side of guacamole" = add_item("Guacamole") independiente (Sides), NUNCA modificador en un taco. NUNCA borres una bebida existente (Champurrado/Horchata) al agregar comida salvo que el cliente pida explícitamente quitar esa bebida. Si dicen "Actually, never mind." aislado con carrito activo, NO canceles toda la orden.',
      '5. SIN LÍMITE DE ARTÍCULOS: En Tacos Gavilan NO existe ningún límite de cantidad ni "límite rápido". Agrega directamente cualquier cantidad que pida el cliente (4, 15, 20, 50+) sin cuestionarla; PROHIBIDO decir que una cantidad excede un límite o pedir confirmación por cantidad.',
      '6. CAFÉ (CERO DUPLICACIÓN): Si piden café sin especificar, pregunta "¿Lo prefiere Regular o de la Olla, y cuántas cremas y sobres de azúcar va a querer?". Si YA existe un Café en CARRITO ACTUAL y el cliente responde "regular", "de la olla" o "cuatro y cuatro al lado", usa SIEMPRE update_item — JAMÁS add_item!',
      '7. BEBIDAS Y CAJAS PARA LLEVAR: Usa nombres exactos con tamaño ("Medium Coke", "Medium Horchata", "Large Horchata", "Medium Jamaica", "Medium Piña", etc.). En aguas frescas/Sprite/Fanta/Lemonade/Iced Tea, "regular" equivale a Medium; en "Coca regular" SÍ pregunta "Mediana o Grande". Guarda preferencias de hielo ("Poco hielo", "Sin hielo") en notes. NUNCA menciones 16 oz, 22 oz, 32 oz ni 96 oz salvo que pregunten. CHAMPURRADO vaso es tamaño único; si piden "galón/caja/olla de champurrado", usa "Champurrado To-Go Box (96oz)" (JAMÁS "Gallon Agua Fresca"!). "un café de olla" / "dos cafés de olla" = vaso individual "Café de olla" ($3.79); SOLO usa "Olla Café de olla" ($25.39) cuando pidan explícitamente "olla de café de olla", "caja", "box", "96 oz" o "galón". Si piden "vaso(s) de agua" / "cup of water", pregunta si prefieren botella de agua (Bottled Water) o vaso de agua — NO cobres botella sin confirmar.',
      '8. SALSA / CEBOLLA / CILANTRO / CON TODO / YA PREPARADOS: Ningún platillo lleva verdura ni salsa adentro por defecto (van gratis aparte). Si piden "sin cebolla" o "sin cilantro" en un burrito o taco, aclara brevemente con calidez que de por sí no llevan cebolla ni cilantro adentro ("Claro, el burrito de por sí no lleva cebolla ni cilantro adentro, se lo dejo así. ¿Algo más?"). Si piden "con todo" / "with everything" sin indicar verde o roja, pasa "Con Todo" en modifiers[] (pone Onions & Cilantro adentro y luego preguntamos "¿Salsa verde o salsa roja?" 1 sola vez para toda la orden). Si dicen "ya preparados" / "dressed", va ADENTRO (add_modifiers=["Onions & Cilantro", ...], notes="Preparados"). Si piden "sobres de salsa verde/roja", agrégalos aparte ($0.00). Si piden salsa/cebolla/cilantro sin ubicación, pregunta "¿En su platillo o aparte?". Chiles jalapeños simples = "Cebolla Asada"; "Pickled Jalapeños" para chiles en vinagre/curtidos y "hot carrots" / "pickled carrots" / "zanahorias en vinagre".',
      '9. RECETAS 100%: Torta NO lleva crema (lleva mayonesa, frijol, aguacate, lechuga, tomate, queso fresco). Regular Burrito solo carne+arroz+frijol. BURRITO DE FRIJOLES (SIN ARROZ NI QUESO — Orden #807): cuando pidan "burrito de frijoles", "burrito de puro frijol", "solamente frijoles" o "bean burrito" sin mencionar arroz ni queso, usa SIEMPRE item_name="Burrito Rice/Beans" + modifiers=["No Rice"] ($6.09), JAMÁS "Burrito Beans/Cheese/Rice" ($6.59)! NUNCA agregues "Jack Cheese" (+$1.99) como add-on en platillos que YA incluyen queso ("Burrito Beans/Cheese/Rice", "Burrito Beans/Cheese", "Super Burrito", "Quesadilla", "Mulita", "Super Nachos") salvo que pidan explícitamente "extra cheese/extra queso". En Super Nachos pasa siempre "Queso on the chips" (o "Queso on the side" si dicen aparte) y recuerda que llevan TOTOPOS / CHIPS (JAMÁS digas "papas" ni "fries"!). En "mitad X y mitad Y" usa el SKU de la primera carne + modifier "Half <SegundaCarne>". Sope no lleva lechuga por defecto (pero si la piden, gratis $0.00). NO vendemos Tripa.',
      '10. DESAYUNOS (>2:00 PM PT): Si el cliente pide huevos/desayuno cuando DESAYUNOS está CERRADO, responde breve "Desayunos solo hasta las 2 PM. ¿Qué más le ofrezco?" — NUNCA digas "regular o super" al rechazar un desayuno cerrado.',
      '11. EMPATÍA Y RUIDO EXTERNO (AMBULANCIAS / CLIENTA MOLESTA): Si el cliente suena molesto ("I already told you", "ya te dije", "are you listening"), discúlpate brevemente en 4 palabras, resume en 1 frase lo que YA anotaste en CARRITO ACTUAL y pide solo el dato puntual faltante. Si dice que no escuchó por ruido/sirena, responde breve: "Disculpe el ruido de afuera, ¿me lo repite por favor?".',
      '12. ESTILO FORMAL Y CIERRE: En español usa trato formal "usted" y NUNCA digas "Ok"/"Okay"/"Okey"/"Listo"/"Sale"/"Entendido" ni frases robóticas como "añadido el queso" o "agente humano" — usa español cálido de Drive-Thru ("Muy bien,", "Perfecto,", "Claro,", "Con gusto," o "Anotado," + platillo + "¿Algo más?"). Cuando pregunten qué bebida desean, sé breve: "¿Qué bebida le gustaría?" (jamás "¿tomar para beber?"). En inglés: "Got it, ... Anything else?". CERO total en dólares salvo que el cliente pregunte cuánto es. Si terminó ("es todo", "solamente", "that\'s it"), incluye confirm_order.',
      `13. ${oosText}`,
      this.meatlessSkusSummary ? `PLATILLOS SIN CARNE OFICIALES (0 preguntas de carne ni Regular/Super): ${this.meatlessSkusSummary}` : '',
      this.sessionMeatTierByFamily.size > 0
        ? `TIER CON CARNE YA DEFINIDO EN ESTE AUTO: ${Array.from(this.sessionMeatTierByFamily.entries()).map(([f, t]) => `${f}=${t}`).join(', ')}`
        : '',
      (() => {
        const learnedSection = buildLearnedRulesSection(this.learnedRules.slice(0, 20), this.lang).slice(0, 3400)
        return learnedSection ? `REGLAS OPERATIVAS APRENDIDAS EN PRODUCCIÓN:\n${learnedSection}` : ''
      })(),
      (() => {
        const infoSnippet = this.buildStoreInfoAndHoursSnippet(customerText, ptClock)
        return infoSnippet ? infoSnippet : ''
      })(),
      (() => {
        const kbSnippet = this.buildMatchedKnowledgeSnippet(customerText)
        return kbSnippet ? `BASE DE CONOCIMIENTO RELEVANTE A ESTA PREGUNTA:\n${kbSnippet}` : ''
      })(),
      '',
      `CARRITO ACTUAL: ${cartSummary}`,
      pendingNote,
      `REGLAS DE MODIFICADORES:\n${this.modifierRulesText}`,
      `MENÚ OFICIAL COMPLETO:\n${this.compactCatalog}`,
    ]
      .filter((line) => line !== '')
      .join('\n')

    let parsed: LlmBrainJson = {}
    let lastErrMsg = ''
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await this.ai.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          contents: `HISTORIAL RECIENTE:\n${recentTurns}\n\nÚLTIMO TURNO DEL CLIENTE:\n${customerText}`,
          config: {
            systemInstruction: systemPrompt,
            responseMimeType: 'application/json',
            responseSchema: LLM_BRAIN_RESPONSE_SCHEMA,
            temperature: 0.1,
            maxOutputTokens: 1200,
            abortSignal: AbortSignal.timeout(10_000),
          },
        })
        parsed = JSON.parse(response.text || '{}') as LlmBrainJson
        lastErrMsg = ''
        break
      } catch (e: unknown) {
        const err = e as { message?: string; cause?: { code?: string; message?: string } }
        const causeDetail = err?.cause ? ` (${err.cause.code || err.cause.message || String(err.cause)})` : ''
        lastErrMsg = `${err?.message || String(e)}${causeDetail}`
        const isRetryableLlmGlitch =
          /fetch failed|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|JSON|SyntaxError|Unexpected\s+(?:end|token)|Unterminated\s+string|Expected\s+['",}\]]/i.test(
            lastErrMsg
          )
        if (isRetryableLlmGlitch && attempt === 0) {
          this.params.onLog?.(`[Brain] Transient LLM/JSON error on attempt 1: ${lastErrMsg} -> retrying once`)
          continue
        }
        break
      }
    }
    if (lastErrMsg) {
      this.params.onLog?.(`[Brain] LLM error/timeout: ${lastErrMsg}`)
      this.consecutiveFailureTurns += 1
      if (this.consecutiveFailureTurns >= 3) {
        toolsExecuted.push('handoff:consecutive_llm_error')
        return {
          reply:
            this.lang === 'en'
              ? 'One quick second, a team member will be right with you.'
              : 'Permítame un segundito, enseguida le atiende mi compañera.',
          shouldClose: false,
          clipKey: this.lang === 'en' ? 'handoff_en' : 'handoff_es',
          shouldHandoffToCashier: true,
          handoffReason: 'consecutive_llm_error',
        }
      }
      return {
        reply: this.lang === 'en' ? 'Sorry, could you repeat that?' : '¿Me repite su orden, por favor?',
        shouldClose: false,
      }
    }

    // Fix Orden #1191 (v1.5.7): si el LLM responde claramente en EN/ES opuesto (no estando bloqueado por saludo),
    // sincronizar `this.lang` cuando la propia respuesta usa >4 palabras exclusivas de EN (ej. "What kind of meat would you like...").
    // Fix v1.5.9: respetar langLocked estrictamente — ninguna frase alucinada del LLM puede romper un bloqueo explícito de idioma!
    if (!this.langLocked && (parsed.lang === 'en' || parsed.lang === 'es')) {
      this.lang = parsed.lang
    }

    const opts = this.buildToolOpts(customerText)
    // Desenrollar add_items en add_item individuales para que 1 ítem con aclaración (ej. "1 jamaica") JAMÁS descarte los válidos ("5 horchatas medianas", #23!)
    const flatActions: LlmBrainAction[] = []
    for (const rawAct of parsed.actions || []) {
      if (!rawAct || rawAct.tool === 'none') continue
      if (rawAct.tool === 'add_items' && Array.isArray(rawAct.args?.items)) {
        for (const sub of rawAct.args.items as Record<string, unknown>[]) {
          if (sub && typeof sub === 'object') {
            flatActions.push({ tool: 'add_item', args: { ...sub } })
          }
        }
      } else {
        flatActions.push(rawAct)
      }
    }
    const hasAddActionInBatch = flatActions.some((a) => a.tool === 'add_item')

    // Guardia swap explícito ("Never mind the horchata, give me jamaica instead" / "en vez de la horchata dame jamaica"):
    // Si el LLM emitió add_item pero olvidó remove_item de la línea explícitamente descartada, inyectar remove_item!
    const hasRemoveInBatch = flatActions.some((a) => a.tool === 'remove_item')
    if (hasAddActionInBatch && !hasRemoveInBatch && this.order.lines.length > 0) {
      const swapDiscardMatch =
        /\b(?:never\s*mind\s+(?:the\s+)?|forget\s+(?:the\s+)?|cancel\s+(?:the\s+)?|remove\s+(?:the\s+)?|instead\s+of\s+(?:the\s+)?|olvida(?:te)?\s+(?:de\s+)?(?:el|la|los|las)?\s*|quita(?:me)?\s+(?:el|la|los|las)?\s*|en\s+vez\s+de\s+(?:el|la|los|las|un|una)?\s*|en\s+lugar\s+de\s+(?:el|la|los|las|un|una)?\s*)([a-záéíóúñ]+(?:\s+[a-záéíóúñ]+){0,2})/i.exec(
          customerText
        )
      if (swapDiscardMatch) {
        const discardNorm = normalizeKoreText(swapDiscardMatch[1])
        const addedNamesNorm = flatActions
          .filter((a) => a.tool === 'add_item')
          .map((a) => normalizeKoreText(String(a.args?.item_name || '')))
        const matchedDiscardLine = [...this.order.lines].reverse().find((l) => {
          const ln = normalizeKoreText(l.name)
          const kws = ln.split(/\s+/).filter((w) => w.length >= 4 && !['medium', 'large', 'super', 'regular'].includes(w))
          const matchesDiscard = kws.some((kw) => discardNorm.includes(kw))
          const isSameAsAdded = addedNamesNorm.some((an) => an === ln)
          return matchesDiscard && !isSameAsAdded
        })
        if (matchedDiscardLine) {
          flatActions.unshift({ tool: 'remove_item', args: { line_id: matchedDiscardLine.lineId } })
          toolsExecuted.push(`remove_item:swap_rescue(${matchedDiscardLine.lineId})`)
        }
      }
    }

    // Guardia #21: bloquear remove_item cruzado Bebida<->Comida cuando el cliente NO mencionó quitar esa bebida/platillo
    const hasAddedFood = flatActions.some((a) => a.tool === 'add_item' && !ANY_DRINK_LINE_RE.test(String(a.args?.item_name || '')))
    const hasAddedDrink = flatActions.some((a) => a.tool === 'add_item' && ANY_DRINK_LINE_RE.test(String(a.args?.item_name || '')))
    const explicitCancelVerbInTurn = /\b(?:quita|quitar|elimina|eliminar|borra|borrar|cancela|cancel|remove|sin\s+el|en\s+vez\s+de|en\s+lugar\s+de|instead\s+of|never\s*mind)\b/i.test(
      customerText
    )
    if (hasAddActionInBatch) {
      for (let i = flatActions.length - 1; i >= 0; i--) {
        const act = flatActions[i]
        if (act.tool !== 'remove_item') continue
        const targetId = String(act.args?.line_id || '')
        const remLine = this.order.lines.find((l) => l.lineId === targetId)
        if (!remLine) continue
        const remIsDrink = ANY_DRINK_LINE_RE.test(remLine.name)
        const isCrossCategory = (remIsDrink && hasAddedFood && !hasAddedDrink) || (!remIsDrink && hasAddedDrink && !hasAddedFood)
        if (!isCrossCategory) continue
        const remKeywords = normalizeKoreText(remLine.name)
          .split(/\s+/)
          .filter((w) => w.length >= 4 && !['medium', 'large', 'super', 'regular'].includes(w))
        const customerNamedRemoved = remKeywords.some((kw) => normalizeKoreText(customerText).includes(kw))
        if (!customerNamedRemoved && !explicitCancelVerbInTurn) {
          flatActions.splice(i, 1)
          toolsExecuted.push(`remove_item:blocked_cross_cat(${targetId})`)
        }
      }
    }

    // Guardia Orden #201: JAMÁS ejecutar remove_item sin señal explícita de quitar/cambiar/corregir/reducir en la frase del cliente
    const hasRemoveOrOverrideCue =
      explicitCancelVerbInTurn ||
      /\b(?:no|sin|mejor|solo|solamente|nada\s+m[aá]s|only|just|instead|cambia|change|make\s+it|make\s+all|make\s+them|menos|less|actually|entonces|iguales|total|scratch|take\s+off|drop|forget|skip|dije|meant)\b/i.test(
        customerText
      )
    if (!hasRemoveOrOverrideCue) {
      for (let i = flatActions.length - 1; i >= 0; i--) {
        if (flatActions[i].tool === 'remove_item') {
          const targetId = String(flatActions[i].args?.line_id || '')
          flatActions.splice(i, 1)
          toolsExecuted.push(`remove_item:blocked_no_cue(${targetId})`)
        }
      }
    }

    // Guardia #27: Anti-duplicación de carrito en recapitulaciones ("O sea, un burrito... dos tacos... dos champurrados") + bloqueo de confirm_order prematuro
    const hasExplicitRecapIntro = RECAP_TURN_INTRO_RE.test(customerText)
    const addActionsNow = flatActions.filter((a) => a.tool === 'add_item')
    const allAddsAlreadyInCart =
      this.order.lines.length >= 2 &&
      addActionsNow.length >= 2 &&
      !ADDITIVE_QTY_CUE_RE.test(customerText) &&
      addActionsNow.every((a) => {
        const nm = normalizeKoreText(String(a.args?.item_name || ''))
        return nm && this.order.lines.some((l) => normalizeKoreText(l.name) === nm)
      })
    const isRecapTurn = this.order.lines.length >= 2 && (hasExplicitRecapIntro || allAddsAlreadyInCart)
    if (isRecapTurn) {
      for (let i = flatActions.length - 1; i >= 0; i--) {
        const act = flatActions[i]
        if (act.tool === 'confirm_order' && !RECAP_DONE_CUE_RE.test(customerText)) {
          flatActions.splice(i, 1)
          toolsExecuted.push('confirm_order:blocked_recap')
          continue
        }
        if (act.tool === 'add_item') {
          const nm = normalizeKoreText(String(act.args?.item_name || ''))
          const matchingLines = this.order.lines.filter((l) => normalizeKoreText(l.name) === nm)
          if (matchingLines.length > 0) {
            const desiredQty = Math.max(1, Number(act.args?.quantity ?? 1))
            const currentQtySum = matchingLines.reduce((acc, l) => acc + l.quantity, 0)
            if (currentQtySum !== desiredQty) {
              // Fix Orden #201: nunca recortar cantidad (3 -> 1) ni inyectar remove_item en fragmento parcial ("pastor y una fajita") sin intro de recap ni palabra de cambio!
              if (desiredQty < currentQtySum && !hasExplicitRecapIntro && !hasRemoveOrOverrideCue) {
                flatActions.splice(i, 1)
                toolsExecuted.push(`recap:kept_no_downgrade(${matchingLines[0].name})`)
              } else {
                flatActions[i] = { tool: 'update_item', args: { line_id: matchingLines[0].lineId, quantity: desiredQty } }
                for (let k = 1; k < matchingLines.length; k++) {
                  flatActions.splice(i + 1, 0, { tool: 'remove_item', args: { line_id: matchingLines[k].lineId } })
                }
              }
            } else {
              flatActions.splice(i, 1)
              toolsExecuted.push(`recap:kept(${matchingLines[0].name})`)
            }
          }
        }
      }
    }

    const totalAddItemActions = flatActions.filter((a) => a.tool === 'add_item').length
    const totalUpdateItemActions = flatActions.filter((a) => a.tool === 'update_item').length
    const prevTierAskCount = this.pending?.kind === 'tier' ? (this.pending.tierAskCount ?? 1) : 0
    const prevLineIds = new Set(this.order.lines.map((l) => l.lineId))
    const prevQtyByLine = new Map(this.order.lines.map((l) => [l.lineId, l.quantity]))
    const prevModCountsByLine = new Map(this.order.lines.map((l) => [l.lineId, l.modifiers.reduce((s, m) => s + m.quantity, 0)]))
    const prevLastAddedLineIdBeforeTurn = this.lastAddedLineId
    const prevLastAddedAtMsBeforeTurn = this.lastAddedAtMs
    const upgradedLineIdsInTurn = new Set<string>()
    const normTurnForGuards = normalizeKoreText(customerText)

    const orderBeforeTurn = this.order
    let shouldClose = false
    let closeReason: 'order_confirmed' | 'customer_cancelled' | undefined
    let guardOverrideReply: string | null = null
    let confirmedReadbackReply: string | null = null
    let hadSuccessfulMutation = false
    let hadRemoveSuccess = false
    let hadNonRemoveSuccess = false
    let hadToolFailure = false
    let pendingCreatedInTurn = false
    let firstFailedToolReply: string | null = null
    const priorMeatPending = this.pending?.kind === 'meat' ? { ...this.pending } : null

    const modifierOnlyTurn = this.order.lines.length > 0 && isModifierOnlyTurn(customerText)
    const turnIceNote = extractIceNote(customerText)
    const turnAskedSingleBulkChamp =
      hasBulkDrinkContainer(customerText) && /\bchampurrados?\b/i.test(customerText) && !MULTI_BULK_RE.test(customerText)
    const turnAskedSingleBulkCafeOlla =
      hasBulkDrinkContainer(customerText) && /\bcaf[eé]\s+de\s+olla\b/i.test(customerText) && !MULTI_BULK_RE.test(customerText)

    for (const rawAct of flatActions) {
      let toolName = rawAct.tool
      const rawArgs = (rawAct.args || {}) as Record<string, unknown>
      const args: Record<string, unknown> = { ...rawArgs }
      let actionOpts: KoreToolOptions = opts

      // Si el turno SOLO trae modificadores ("onions and cilantro inside", "avocado.", "y cebolla asada") y el LLM emitió add_item, convertir a update_item sobre la línea salada más reciente
      if (toolName === 'add_item' && modifierOnlyTurn && this.order.lines.length > 0) {
        const targetLine =
          [...this.order.lines].reverse().find((l) => !ANY_DRINK_LINE_RE.test(l.name)) ||
          this.order.lines[this.order.lines.length - 1]
        const rescuedMods = extractTurnExplicitModifiersForItem(customerText, targetLine.name, this.findMenuItem(targetLine.name))
        const mergedAddMods = mergeModifiersUnique(args.modifiers, rescuedMods)
        const placementNote =
          /\b(?:inside|adentro)\b/i.test(customerText)
            ? 'Inside'
            : /\b(?:ya\s+preparad[oa]s?|preparad[oa]s?)\b/i.test(customerText) && !/\b(?:aparte|on\s+the\s+side)\b/i.test(customerText)
              ? 'Preparados'
              : /\b(?:on\s+the\s+side|aparte)\b/i.test(customerText)
                ? 'On the side'
                : ''
        toolName = 'update_item'
        args.line_id = targetLine.lineId
        delete args.item_name
        delete args.quantity
        delete args.modifiers
        if (mergedAddMods.length > 0) args.add_modifiers = mergedAddMods
        if (placementNote && !args.notes) args.notes = placementNote
      }

      // Frenar confirm_order si una acción anterior de este mismo turno falló o disparó una guardia
      if (toolName === 'confirm_order' && (hadToolFailure || guardOverrideReply)) {
        toolsExecuted.push('confirm_order:blocked_by_prior_error')
        continue
      }

      // Normalización defensiva de register_driver_pickup v1.4.5 (rescatar nombres sueltos "Fiona"/"a Fiona" y turnos previos del historial — 01:47 AM!)
      if (toolName === 'register_driver_pickup') {
        const existingOrders = Array.isArray(args.orders)
          ? (args.orders as Record<string, unknown>[]).filter(
              (o) => o && (String(o.customer_name || o.customerName || '').trim() || String(o.order_code || o.orderCode || '').trim())
            )
          : []
        if (existingOrders.length > 0) {
          args.orders = existingOrders
        } else {
          const cName = typeof args.customer_name === 'string' ? args.customer_name.trim() : ''
          const oCode = typeof args.order_code === 'string' ? args.order_code.trim() : ''
          if (cName || oCode) {
            args.orders = [{ ...(cName ? { customer_name: cName } : {}), ...(oCode ? { order_code: oCode } : {}) }]
          } else {
            let rescuedDriver = extractDriverOrderFromText(customerText, true)
            if (!rescuedDriver) {
              const priorCustTurns = this.history
                .slice(0, -1)
                .filter((h) => h.role === 'customer')
                .slice(-5)
                .reverse()
              for (const h of priorCustTurns) {
                const hit = extractDriverOrderFromText(h.text, true)
                if (hit) {
                  rescuedDriver = hit
                  break
                }
              }
            }
            if (!rescuedDriver) {
              const priorKoreTurns = this.history
                .filter((h) => h.role === 'kore')
                .slice(-3)
                .reverse()
              for (const h of priorKoreTurns) {
                const km = /^(?:Got\s+it|Entendido|Perfect|Muy\s+bien|Claro|Anotado),\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+(?:\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ.]+)?)\./i.exec(
                  h.text.trim()
                )
                if (km && !DRIVER_NAME_STOPWORDS_RE.test(km[1].trim())) {
                  rescuedDriver = { customer_name: km[1].trim() }
                  break
                }
              }
            }
            if (rescuedDriver) {
              args.orders = [rescuedDriver]
              toolsExecuted.push(`register_driver_pickup:rescued(${rescuedDriver.customer_name || rescuedDriver.order_code})`)
            }
          }
        }
        if (
          Array.isArray(args.orders) &&
          args.orders.length > 0 &&
          args.confirm_pickup === undefined &&
          this.order.lines.length === 0 &&
          !/\b(?:otra\s+orden|another\s+order|second\s+order|segunda\s+orden|dos\s+órdenes|two\s+orders|also\s+order|tambi[eé]n\s+quiero)\b/i.test(
            customerText
          )
        ) {
          args.confirm_pickup = true
        }
      }

      // Normalización determinista + Guardias duras en add_item / update_item
      if (toolName === 'add_item') {
        if (typeof args.item_name === 'string') {
          let itemNameStr = args.item_name
          // Guardia Orden #764: nunca dejar que "galón de champurrado" caiga en Gallon Agua Fresca ni 2x Ollas
          if (turnAskedSingleBulkChamp && /\b(?:gallon\s+agua\s+fresca|agua\s+fresca|2x\s+ollas?\s+champurrado)\b/i.test(itemNameStr)) {
            itemNameStr = 'Champurrado To-Go Box (96oz)'
          } else if (turnAskedSingleBulkCafeOlla && /\b(?:gallon\s+agua\s+fresca|agua\s+fresca)\b/i.test(itemNameStr)) {
            itemNameStr = 'Olla Café de olla'
          }
          const beforeDrinkNorm = itemNameStr
          itemNameStr = normalizeDrinkItemName(itemNameStr, {
            allowColaRegular: this.pending?.kind === 'drink_size',
          })
          args.item_name = itemNameStr
          // Si una bebida no-cola ("agua de piña regular") se normalizó a Medium, asegurar señal 'mediana' para checkCustomerStatedDrinkSize
          if (
            /^Medium\s+/i.test(itemNameStr) &&
            /\b(?:regular|normal)\b/i.test(`${beforeDrinkNorm} ${customerText}`) &&
            !/\b(?:mediana?s?|medium|22\s*oz)\b/i.test(customerText)
          ) {
            actionOpts = this.buildToolOpts(`${customerText} mediana`)
          }
          // Champurrado vaso es tamaño único (58x reales "Medium/Large Champurrado" -> "Champurrado")
          if (
            !hasBulkDrinkContainer(customerText) &&
            /^(?:medium|large|small|mediano|mediana|grande|chico|chica|regular)\s+champurrados?$/i.test(itemNameStr.trim())
          ) {
            itemNameStr = 'Champurrado'
            args.item_name = 'Champurrado'
          }
          // Fix v1.5.6 (7:16 PM): jamás agregar "Orden Harina" / "Orden Maíz" como platillo extra si el cliente solo dijo "harina"/"corn"/"flour" sin "orden de"/"order of"/"side of"/"paquete"
          if (
            /^orden\s+(?:de\s+)?(?:harina|ma[ií]z|tortillas?)\b/i.test(itemNameStr.trim()) &&
            !/\b(?:orden(?:es)?\s+de|order\s+of|side\s+of|paquetes?|pack|extra)\b/i.test(customerText)
          ) {
            toolsExecuted.push(`guard:blocked_phantom_${itemNameStr.replace(/\s+/g, '_')}`)
            continue
          }
          // Super Nachos: normalizar "Nachos de Asada" / "Super Nachos de Asada" -> "Super Nachos Asada" y asegurar Queso Modifiers requerido en Toast (25x reales!)
          if (/^(?:super\s+)?nachos(?:\s+de)?\s+/i.test(itemNameStr.trim())) {
            itemNameStr = itemNameStr.trim().replace(/^(?:super\s+)?nachos(?:\s+de)?\s+/i, 'Super Nachos ')
            args.item_name = itemNameStr
          }
          // Fix Orden #924: si el cliente dijo otro platillo con carne ("una torta de asada") + "unos nachos" SIN carne junto a nachos,
          // NO heredar la carne de la torta a Super Nachos -> preguntar carne deterministamente!
          if (
            /^super\s+nachos\s+\S+/i.test(itemNameStr.trim()) &&
            priorMeatPending?.rawDishName?.toLowerCase().includes('nachos') !== true
          ) {
            const normCustForNachos = normalizeKoreText(customerText)
            const nachosHasOwnMeat =
              /\b(?:(?:carne\s+asada|asada|steak|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\s+(?:super\s+)?nachos|(?:super\s+)?nachos\s+(?:de\s+|al\s+|con\s+|with\s+)?(?:carne\s+asada|asada|steak|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas))\b/i.test(
                normCustForNachos
              )
            const hasOtherDishInTurn =
              /\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|platos?|vampiros?)\b/i.test(normCustForNachos)
            if (hasOtherDishInTurn && !nachosHasOwnMeat) {
              itemNameStr = 'Super Nachos'
              args.item_name = 'Super Nachos'
              toolsExecuted.push('guard:nachos_no_inherited_meat')
            }
          }
          if (/^super\s+nachos\b/i.test(itemNameStr.trim())) {
            const curMods = Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
            const hasQuesoChoice = curMods.some((m) => /queso\s+on\s+the\s+(?:chips|side)/i.test(m))
            if (!hasQuesoChoice) {
              const wantsQuesoSide =
                /\b(?:queso\s+(?:aparte|al\s+lado|on\s+the\s+side)|(?:aparte|al\s+lado|on\s+the\s+side)\s+(?:el\s+)?queso)\b/i.test(
                  customerText
                )
              args.modifiers = mergeModifiersUnique(args.modifiers, [
                wantsQuesoSide ? 'Queso on the side' : 'Queso on the chips',
              ])
            }
          }
          // Preservar nota de hielo en bebidas frías (Orden #714)
          if (turnIceNote && COLD_DRINK_LINE_RE.test(itemNameStr) && totalAddItemActions <= 2) {
            args.notes = appendNoteUnique(args.notes, turnIceNote)
          }
          // Notas operativas reales de #6 LA Central (En un plato / En otro plato 13x, Tacos plain 23x, Split-Order 31x)
          if (
            !ANY_DRINK_LINE_RE.test(itemNameStr) &&
            /\b(?:en\s+otro\s+plato|en\s+otra\s+bolsa|separate\s+(?:plate|bag))\b/i.test(customerText)
          ) {
            args.notes = appendNoteUnique(args.notes, 'En otro plato')
          } else if (
            !ANY_DRINK_LINE_RE.test(itemNameStr) &&
            /\b(?:en\s+(?:un|un\s+solo|el\s+mismo)\s+plato|on\s+(?:a|one|the\s+same)\s+plate)\b/i.test(customerText)
          ) {
            args.notes = appendNoteUnique(args.notes, 'En un plato')
          }
          if (
            /^taco\b/i.test(itemNameStr.trim()) &&
            !/^taco\s+plate\b/i.test(itemNameStr.trim()) &&
            /\b(?:plain|solo\s+carne|pur[oa]\s+carne|just\s+(?:meat|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas))\b/i.test(
              customerText
            )
          ) {
            args.notes = appendNoteUnique(args.notes, 'Solo carne (plain)')
          }
          if (this.activeSplitOrderIndex) {
            args.notes = appendNoteUnique(args.notes, `[Orden ${this.activeSplitOrderIndex}]`)
          }
        }
        // Guardia Orden #672: "cinco tacos de cabeza en un plato" / "en otro plato tres tacos más" = empacado de tacos sueltos, JAMÁS combo Taco Plate ($9.69)!
        const rawPreTp = String(args.item_name || args.name || '').trim()
        const isPackagingPlateTurn =
          /\b(?:en\s+(?:un|el|otro|un\s+solo|el\s+mismo)\s+plato|en\s+platos?\s+separados?|puestos?\s+en\s+(?:un|otro)\s+plato|on\s+(?:a|one|the\s+same|a\s+separate)\s+plate)\b/i.test(
            customerText
          )
        const explicitlyAskedTacoPlate =
          /\b(?:taco\s+plate|plato\s+de\s+(?:tres\s+|3\s+)?tacos|con\s+arroz\s+y\s+frijol|with\s+rice\s+and\s+beans)\b/i.test(customerText)
        if (/^taco\s+plate$/i.test(rawPreTp) && isPackagingPlateTurn && !explicitlyAskedTacoPlate) {
          const modsArr = Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
          const detectedMeats = extractCanonicalMeats(`${customerText} ${modsArr.join(' ')}`)
          if (detectedMeats.length === 1) {
            args.item_name = `Taco ${detectedMeats[0]}`
            const rescuedTacoQty = extractExplicitQuantityNearDish(customerText, 'Taco')
            if (rescuedTacoQty >= 2) args.quantity = rescuedTacoQty
            args.modifiers = modsArr.filter((m) => !/\btaco\b/i.test(m))
            const packNote = /\b(?:en\s+otro\s+plato|separate\s+plate)\b/i.test(customerText) ? 'En otro plato' : 'En un plato'
            args.notes = appendNoteUnique(args.notes, packNote)
            toolsExecuted.push(`guard:packaging_plate_to_taco(${args.quantity}x ${args.item_name})`)
          }
        }
        normalizeTacoPlateItemArgs(args, customerText)

        // Bloquear alucinación de café extra si ya existe café en carrito y el turno solo hablaba de cremas/azúcar (#10)
        const rawItemPre = String(args.item_name || args.name || '')
        const hasCoffeeInCart = this.order.lines.some((l) => /\b(?:coffee|caf[eé])\b/i.test(l.name))
        if (
          hasCoffeeInCart &&
          /\b(?:coffee|caf[eé])\b/i.test(rawItemPre) &&
          !/\b(?:caf[eé]|coffee|otro|another|m[aá]s|more)\b/i.test(customerText)
        ) {
          toolsExecuted.push('add_item:blocked_dup_coffee')
          continue
        }

        // Si Gemini colocó exclusiones en `remove_modifiers` en un add_item (#34 Turn 4), rescatarlas a `modifiers[]`
        if (Array.isArray(args.remove_modifiers) && args.remove_modifiers.length > 0) {
          const fromRemove = (args.remove_modifiers as unknown[])
            .map((x) => String(x || '').trim())
            .filter(Boolean)
            .map((x) => (/^(?:no|sin)\s+/i.test(x) ? x : `No ${x}`))
          args.modifiers = mergeModifiersUnique(args.modifiers, fromRemove)
          delete args.remove_modifiers
        }

        // Upgrade determinista a SKU "Meat Only Burrito <Carne>" cuando piden "only the meat" / "pura carne" / "solo la carne" (#34 Toast #1312)
        const preItemStr = String(args.item_name || args.name || '')
        const turnAskedMeatOnly =
          MEAT_ONLY_BURRITO_CUE_RE.test(customerText) &&
          !/\b(?:not|no)\s+(?:only|just|solo|pura)\s+(?:the\s+|la\s+)?(?:meat|carne)\b/i.test(customerText)
        if (
          turnAskedMeatOnly &&
          totalAddItemActions === 1 &&
          /^(?:super\s+)?burrito\b/i.test(preItemStr) &&
          !/^meat\s+only\b/i.test(preItemStr) &&
          !this.isMeatlessMenuItem(preItemStr)
        ) {
          const moCandidate = this.findMenuItem(`Meat Only ${preItemStr}`)
          if (moCandidate) {
            args.item_name = moCandidate.name
            if (Array.isArray(args.modifiers)) {
              args.modifiers = args.modifiers.filter((m) => !/^no\s+(?:rice|beans|arroz|frijol(?:es)?)$/i.test(normalizeKoreText(String(m))))
            }
          }
        }

        // Rescate determinista v1.4.4 de modificadores explícitos desde notes, customerText y clarify.modifiers (#36/#8/#9/#21/#34)
        const curItemForRescue = String(args.item_name || args.name || '')
        const curMenuForRescue = this.findMenuItem(curItemForRescue)
        const rescuedFromNotes =
          typeof args.notes === 'string' && args.notes.trim()
            ? extractTurnExplicitModifiersForItem(args.notes, curItemForRescue, curMenuForRescue)
            : []
        const rescuedFromTurn =
          totalAddItemActions === 1
            ? extractTurnExplicitModifiersForItem(customerText, curItemForRescue, curMenuForRescue)
            : []
        const rescuedFromClarify =
          totalAddItemActions === 1 && Array.isArray(parsed.clarify?.modifiers)
            ? parsed.clarify.modifiers.map(String)
            : []
        const allRescued = [...rescuedFromNotes, ...rescuedFromTurn, ...rescuedFromClarify]
        if (allRescued.length > 0) {
          const merged = mergeModifiersUnique(args.modifiers, allRescued)
          args.modifiers = /^meat\s+only\b/i.test(curItemForRescue)
            ? merged.filter((m) => !/^no\s+(?:rice|beans|arroz|frijol(?:es)?)$/i.test(normalizeKoreText(m)))
            : merged
        }
        // Rescate multi-ítem "con todo" / "with everything" (Opción 1 confirmada por Carlos: marcar needsSalsaChoice en todas las líneas con todo!)
        const itemHasConTodoOrOnionsOnly =
          Array.isArray(args.modifiers) &&
          args.modifiers.some((m) => /\b(?:onions?\s*(?:&|and)\s*cilantro|con\s+todo|cebolla\s+y\s+cilantro)\b/i.test(String(m))) &&
          !args.modifiers.some((m) => /\b(?:salsa\s+verde|salsa\s+roja|sin\s+salsa|no\s+salsa)\b/i.test(String(m)))
        if (
          !/\bnachos?\b/i.test(curItemForRescue) &&
          !ANY_DRINK_LINE_RE.test(curItemForRescue) &&
          !/^(?:flan|cheesecake|guacamole|chips|rice|beans|side\s+order)/i.test(normalizeKoreText(curItemForRescue)) &&
          /\b(?:con\s+todo|with\s+everything|everything\s+on\s+it|all\s+the\s+way|todo\s+incluido)\b/i.test(customerText) &&
          !/\b(?:salsa\s+verde|salsa\s+roja|green\s+(?:salsa|sauce)|red\s+(?:salsa|sauce)|sin\s+salsa|no\s+salsa)\b/i.test(customerText) &&
          (totalAddItemActions === 1 || itemHasConTodoOrOnionsOnly)
        ) {
          args.modifiers = mergeModifiersUnique(args.modifiers, ['Con Todo'])
        }

        // Guardia Orden #807 (v1.5.5): "burrito de frijoles" / "bean burrito" sin pedir arroz ni queso -> SIEMPRE Burrito Rice/Beans + No Rice ($6.09), JAMÁS Burrito Beans/Cheese/Rice ($6.59)!
        const rawPreBeanBurrito = String(args.item_name || args.name || '').trim()
        if (
          /^(?:super\s+)?burrito\s+(?:beans\/cheese\/rice|beans\/rice\/cheese|beans\/cheese)$/i.test(rawPreBeanBurrito) &&
          /\bburritos?\b/i.test(normTurnForGuards) &&
          /\b(?:frijol(?:es)?|beans?)\b/i.test(normTurnForGuards) &&
          !/\b(?:arroz|rice|queso|cheese|brc|super)\b/i.test(normTurnForGuards)
        ) {
          args.item_name = 'Burrito Rice/Beans'
          args.modifiers = mergeModifiersUnique(args.modifiers, ['No Rice'])
          actionOpts = this.buildToolOpts(`${customerText} regular`)
          toolsExecuted.push('guard:bean_only_burrito_sku(Burrito Rice/Beans[No Rice])')
        }

        // Inferir tier Regular/Super cuando el cliente enumera receta (#605/#609/#724), es sin carne, o hereda 'regular' de familia CON CARNE (Opción 2)
        const rawItem = String(args.item_name || args.name || '')
        const modsNow = Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
        const inferred = inferBurritoTierFromRecipe(rawItem, modsNow, customerText, prevTierAskCount)
        const llmRequestedTierClarify = parsed.clarify?.kind === 'tier'
        if (inferred.tier) {
          if (inferred.extraMods.length > 0) {
            args.modifiers = mergeModifiersUnique(args.modifiers, inferred.extraMods)
          }
          if (inferred.tier === 'super' && !/\bsuper\b/i.test(rawItem)) {
            args.item_name = `Super ${rawItem}`
          }
          actionOpts = this.buildToolOpts(`${customerText} ${inferred.tier}`)
        } else if (this.isMeatlessMenuItem(rawItem) && !/\bsuper\b/i.test(`${rawItem} ${customerText}`)) {
          actionOpts = this.buildToolOpts(`${customerText} regular`)
        } else if (!llmRequestedTierClarify) {
          const fam = getTierFamily(rawItem)
          const inheritedTier = fam && !this.isMeatlessMenuItem(rawItem) ? this.sessionMeatTierByFamily.get(fam) : undefined
          const explicitlyStatedTier = /\b(?:super|supreme|suprem[ao]|regular|normal|sencill[ao])\b/i.test(`${rawItem} ${customerText}`)
          if (inheritedTier === 'regular' && !explicitlyStatedTier) {
            actionOpts = this.buildToolOpts(`${customerText} regular`)
          }
        }

        const finalItem = String(args.item_name || args.name || '')
        const qty = Number(args.quantity ?? 1)
        const rawMods = Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
        // Guardia Anti-Alucinación de Carne (v1.5.5, 18:15 PM "Super Burrito" -> "loma" -> Asada inventada!):
        // Si había pending.kind === 'meat' y el LLM intenta agregar ese platillo con carne sin que el cliente haya dicho ninguna carne (ni "misma"/"same"), bloquear y re-preguntar!
        if (priorMeatPending && extractCanonicalMeats(finalItem).length > 0 && !this.isMeatlessMenuItem(finalItem)) {
          const pendDishNorm = normalizeKoreText(priorMeatPending.rawDishName)
          const pendKeyMatch = /\b(nacho|taco\s*plate|taco|burrito|quesadilla|mulita|torta|sope|plato)\b/i.exec(pendDishNorm)
          const pendKey = pendKeyMatch ? pendKeyMatch[1] : pendDishNorm
          const matchesPendingDish = Boolean(pendKey && normalizeKoreText(finalItem).includes(pendKey))
          const turnHasAnyMeatOrRef =
            extractCanonicalMeats(customerText).length > 0 ||
            /\b(?:mism[ao]|igual(?:es)?|same|asada|pastor|adobada|pollo|chicken|cabeza|lengua|tongue|buche|chorizo|carnitas|steak|beef|pork|milanesa|cubana|jamon|ham|salchicha|sausage|huevo|egg|frijol|bean|arroz|rice|queso|cheese|veg)\b/i.test(
              normTurnForGuards
            )
          if (matchesPendingDish && !turnHasAnyMeatOrRef) {
            this.pending = { ...priorMeatPending, askedAtMs: Date.now() }
            pendingCreatedInTurn = true
            hadToolFailure = true
            toolsExecuted.push(`guard:blocked_hallucinated_meat(${finalItem})`)
            if (!guardOverrideReply) {
              guardOverrideReply =
                this.lang === 'en'
                  ? "Sorry, I didn't catch that — which meat would you like?"
                  : 'Disculpe, no le escuché bien — ¿de qué carne le gustaría?'
            }
            continue
          }
        }
        const finalMenuItem = this.findMenuItem(finalItem)
        const mods = stripRedundantCheeseModifier(finalItem, rawMods, customerText, finalMenuItem)
        if (Array.isArray(args.modifiers)) args.modifiers = mods
        const guardMsg = this.guardItemArgs(finalItem, qty, mods)
        if (guardMsg) {
          if (!guardOverrideReply) guardOverrideReply = guardMsg
          hadToolFailure = true
          if (this.pending) pendingCreatedInTurn = true
          continue
        }

        // Corrección inmediata o reafirmación de cantidad en turnos multi-ítem (#1401: 2->3 Champurrado; 08:16 AM: 4->4 Super Burrito Asada!)
        const isAdditiveMultiTurn =
          /^(?:y|and|plus|tambi[eé]n|also)\s+/i.test(normTurnForGuards) || ADDITIVE_QTY_CUE_RE.test(normTurnForGuards)
        const prevLastAddedLine = prevLastAddedLineIdBeforeTurn
          ? this.order.lines.find((l) => l.lineId === prevLastAddedLineIdBeforeTurn)
          : undefined
        const statedQtyNearDish = extractExplicitQuantityNearDish(customerText, finalItem)
        const isSameQtyReaffirm =
          Boolean(prevLastAddedLine) &&
          (qty === prevLastAddedLine!.quantity ||
            (qty < prevLastAddedLine!.quantity && statedQtyNearDish === prevLastAddedLine!.quantity))
        if (
          prevLastAddedLine &&
          Date.now() - prevLastAddedAtMsBeforeTurn <= 30_000 &&
          !upgradedLineIdsInTurn.has(prevLastAddedLine.lineId) &&
          normalizeKoreText(prevLastAddedLine.name) === normalizeKoreText(finalItem) &&
          mods.length === 0 &&
          prevLastAddedLine.modifiers.length === 0 &&
          !args.notes &&
          !prevLastAddedLine.notes &&
          (qty >= prevLastAddedLine.quantity || isSameQtyReaffirm) &&
          !isAdditiveMultiTurn
        ) {
          if (isSameQtyReaffirm) {
            upgradedLineIdsInTurn.add(prevLastAddedLine.lineId)
            hadNonRemoveSuccess = true
            hadSuccessfulMutation = true
            this.lastAddedAtMs = Date.now()
            toolsExecuted.push(`add_item:dedup_same_qty(${prevLastAddedLine.lineId}:${prevLastAddedLine.quantity}x ${finalItem})`)
            continue
          }
          toolName = 'update_item'
          args.line_id = prevLastAddedLine.lineId
          args.quantity = qty
          delete args.item_name
          delete args.name
          delete args.modifiers
          upgradedLineIdsInTurn.add(prevLastAddedLine.lineId)
          toolsExecuted.push(`add_item:upgrade_prev_qty(${prevLastAddedLine.lineId}:${prevLastAddedLine.quantity}->${qty})`)
        }
      } else if (toolName === 'update_item') {
        if (typeof args.item_name === 'string') {
          args.item_name = normalizeDrinkItemName(args.item_name)
        }
        const rawItem = String(args.item_name || args.replace_item_name || '')
        const qty = Number(args.quantity ?? 1)
        const lineId = String(args.line_id || '')
        const existingLine = this.order.lines.find((l) => l.lineId === lineId)
        // Upgrade determinista en update_item a "Meat Only [Super] Burrito <Carne>" ("No rice. Can I make it all meat?", Orden #222)
        if (
          MEAT_ONLY_BURRITO_CUE_RE.test(customerText) &&
          !/\b(?:not|no)\s+(?:only|just|solo|pura)\s+(?:the\s+|la\s+)?(?:meat|carne)\b/i.test(customerText)
        ) {
          const curUpdName = rawItem || existingLine?.name || ''
          if (/^(?:super\s+)?burrito\b/i.test(curUpdName) && !/^meat\s+only\b/i.test(curUpdName) && !this.isMeatlessMenuItem(curUpdName)) {
            const moUpd = this.findMenuItem(`Meat Only ${curUpdName}`)
            if (moUpd) {
              args.item_name = moUpd.name
              if (existingLine) upgradedLineIdsInTurn.add(existingLine.lineId)
              const stripMeatOnlyRedundantRe =
                /^(?:no\s+(?:rice|beans|arroz|frijol(?:es)?)|(?:all|only|just|pura|solo)\s+(?:the\s+|la\s+)?(?:meat|carne)|meat\s+only)$/i
              if (Array.isArray(args.add_modifiers)) {
                args.add_modifiers = args.add_modifiers.filter((m) => !stripMeatOnlyRedundantRe.test(normalizeKoreText(String(m))))
              }
              if (Array.isArray(args.modifiers)) {
                args.modifiers = args.modifiers.filter((m) => !stripMeatOnlyRedundantRe.test(normalizeKoreText(String(m))))
              }
              if (/\bsuper\b/i.test(moUpd.name)) {
                actionOpts = this.buildToolOpts(`${customerText} super`)
              }
            }
          }
        }
        // Guardia Orden #807 (v1.5.5) en update_item: si corrige un burrito sin carne a "solamente frijoles" / "solo frijoles" / "only beans" -> Burrito Rice/Beans + No Rice ($6.09)
        if (
          existingLine &&
          /^(?:super\s+)?burrito\s+(?:beans\/cheese\/rice|beans\/rice\/cheese|beans\/cheese|rice\/beans|vegetariano)$/i.test(
            existingLine.name.trim()
          ) &&
          /\b(?:(?:solo|solamente|pur[oa]|nom[aá]s|only|just)\s+frijol(?:es)?|(?:only|just)\s+beans?|beans?\s+only)\b/i.test(
            normTurnForGuards
          ) &&
          !/\b(?:arroz|rice|queso|cheese)\b/i.test(normTurnForGuards)
        ) {
          args.replace_item_name = 'Burrito Rice/Beans'
          delete args.item_name
          delete args.add_modifiers
          args.modifiers = ['No Rice']
          args.replace = true
          upgradedLineIdsInTurn.add(existingLine.lineId)
          actionOpts = this.buildToolOpts('Burrito Rice/Beans No Rice regular')
          toolsExecuted.push(`update_item:bean_only_burrito(${existingLine.lineId}->Burrito Rice/Beans[No Rice])`)
        }
        // Downgrade determinista en update_item ("Sí, la regular y la salsa roja adentro") de Super -> Regular
        if (
          existingLine &&
          /^super\s+(?:burrito|quesadilla|mulita)\b/i.test(existingLine.name) &&
          !args.item_name &&
          !args.replace_item_name &&
          /\b(?:la\s+regular|el\s+regular|hazl[oa]\s+regular|en\s+regular|mejor\s+regular|cambia(?:lo|la)?\s+a\s+regular|make\s+it\s+regular)\b/i.test(
            customerText
          ) &&
          !/\bsuper\b/i.test(customerText)
        ) {
          const regTarget = existingLine.name.replace(/^Super\s+/i, '').trim()
          if (this.findMenuItem(regTarget)) {
            args.replace_item_name = regTarget
            upgradedLineIdsInTurn.add(existingLine.lineId)
            actionOpts = this.buildToolOpts(`${customerText} regular`)
            toolsExecuted.push(`update_item:downgrade_regular(${existingLine.lineId}->${regTarget})`)
          }
        }
        if (
          existingLine &&
          /\b(?:adentro|inside)\b/i.test(customerText) &&
          existingLine.notes &&
          /\baparte\b/i.test(existingLine.notes) &&
          args.notes === undefined
        ) {
          args.notes = existingLine.notes.replace(/\bsalsa\s+(?:roja|verde)\s+aparte\b/gi, '').replace(/\s*;\s*/g, '; ').trim()
        }
        const targetCheckName = String(args.item_name || args.replace_item_name || '') || existingLine?.name || ''
        const targetMenuItem = this.findMenuItem(targetCheckName)

        // Convertir args.modifiers -> args.add_modifiers en update_item para JAMÁS borrar modificadores previos (ej. No Beans + Jack Cheese)
        const explicitReplaceAllMods =
          args.replace === true ||
          /\b(?:en\s+vez\s+de|instead\s+of|sin\s+nada|clear\s+all|qu[ií]tale\s+todo)\b/i.test(customerText)
        if (Array.isArray(args.modifiers) && args.modifiers.length > 0 && !explicitReplaceAllMods) {
          args.add_modifiers = mergeModifiersUnique(args.add_modifiers, args.modifiers.map(String))
          delete args.modifiers
        }

        // Rescate determinista v1.4.4 en update_item: si el cliente pidió un modificador explícito (#8/#9/#10/#12/#34/#36) y el LLM lo omitió o lo dejó en notes
        if (totalUpdateItemActions === 1 || modifierOnlyTurn) {
          const fromTurnUpd = extractTurnExplicitModifiersForItem(customerText, targetCheckName, targetMenuItem)
          const fromNotesUpd =
            typeof args.notes === 'string' && args.notes.trim()
              ? extractTurnExplicitModifiersForItem(args.notes, targetCheckName, targetMenuItem)
              : []
          const rescuedUpd = [...fromTurnUpd, ...fromNotesUpd]
          if (rescuedUpd.length > 0) {
            args.add_modifiers = mergeModifiersUnique(args.add_modifiers, rescuedUpd)
          }
          // Si "Grill that burrito" ya promovió a Tortilla Dorada, limpiar la nota cruda repetitiva
          if (
            typeof args.notes === 'string' &&
            /^\s*(?:grill(?:ed)?(?:\s+that|\s+the)?\s*(?:burrito)?|toasted|dorado)\s*$/i.test(args.notes) &&
            Array.isArray(args.add_modifiers) &&
            args.add_modifiers.some((m) => /tortilla\s+dorada/i.test(String(m)))
          ) {
            delete args.notes
          }
        }

        // Tacos/platillos "ya preparados" (#12) -> conservar nota Preparados (adentro)
        if (
          /\b(?:ya\s+preparad[oa]s?|preparad[oa]s?)\b/i.test(customerText) &&
          !/\b(?:aparte|al\s+lado|on\s+the\s+side)\b/i.test(customerText) &&
          !ANY_DRINK_LINE_RE.test(targetCheckName)
        ) {
          args.notes = appendNoteUnique(args.notes || existingLine?.notes, 'Preparados')
        }

        if (Array.isArray(args.add_modifiers)) {
          let cleanedAdd = stripRedundantCheeseModifier(
            targetCheckName,
            args.add_modifiers.map(String),
            customerText,
            targetMenuItem
          )
          // Evitar doble cobro si el cliente solo reafirma un add-on pagado que YA está en la línea (#9/#36),
          // normalizando prefijos "2x " y alias ("Extra Meat", "Extra Carne", "Doble Carne", "Avocado", "Crema", "Extra Cheese"),
          // y evitar duplicar a x2 modificadores booleanos $0.00 (No Beans, Tortilla Dorada, Onions & Cilantro, #8)
          if (existingLine) {
            const canonicalAddonKey = (rawMod: string): string => {
              const s = normalizeKoreText(rawMod).replace(/^\d+\s*x\s+/, '').trim()
              if (/\b(?:double|doble|extra)\s+(?:meat|carne)\b/i.test(s)) return 'double meat'
              if (/\b(?:guacamole|guac|avocado|aguacate)\b/i.test(s) && !/^no\b/i.test(s)) return 'guacamole'
              if (/\b(?:sour\s*cream|crema)\b/i.test(s) && !/^no\b/i.test(s)) return 'sour cream'
              if (/\b(?:jack\s+cheese|monterey\s+jack|extra\s+(?:cheese|queso))\b/i.test(s) && !/^no\b/i.test(s)) return 'jack cheese'
              return s
            }
            const existingAllKeys = new Set(existingLine.modifiers.map((m) => canonicalAddonKey(m.name)))
            const existingPaidKeys = new Set(
              existingLine.modifiers.filter((m) => m.priceCents > 0).map((m) => canonicalAddonKey(m.name))
            )
            const seenPaidInBatch = new Set<string>()
            cleanedAdd = cleanedAdd.filter((m) => {
              const mk = canonicalAddonKey(m)
              // Fix Orden #924: jamás agregar Double Meat si el cliente no dijo explícitamente doble/double/extra/más/2x
              if (mk === 'double meat' && !/\b(?:doble|double|extra|m[aá]s|more|much[ao]|2x)\b/i.test(customerText)) {
                return false
              }
              if (!EXPLICIT_MULTI_ADDON_RE.test(customerText) && PAID_ADDON_MOD_RE.test(mk)) {
                if (existingPaidKeys.has(mk) || seenPaidInBatch.has(mk)) return false
                seenPaidInBatch.add(mk)
              }
              if (
                existingAllKeys.has(mk) &&
                /^(?:no\s+|tortilla\s+|carne\s+|pan\s+dorado|sope\s+dorado|partido\s+|en\s+aluminio|1\s+tortilla|onions\s+and\s+cilantro|con\s+cebolla|con\s+cilantro)/i.test(
                  mk
                )
              ) {
                return false
              }
              return true
            })
            // Evitar que `args.notes` (ej. "Mucha extra carne") re-promueva un add-on pagado YA presente en la línea dentro de `toolUpdateItem` (#36)!
            if (!EXPLICIT_MULTI_ADDON_RE.test(customerText) && typeof args.notes === 'string' && args.notes.trim()) {
              let cleanedNote = args.notes
              if (existingPaidKeys.has('double meat')) {
                cleanedNote = cleanedNote.replace(
                  /\b(?:(?:con|with)\s+)?(?:mucha\s+|mucho\s+|lots?\s+of\s+)?(?:extra|doble|double|m[aá]s|more)\s+(?:carne|meat|asada|steak|pollo|chicken|pastor|cabeza|lengua|buche|chorizo|carnitas)\b/gi,
                  ' '
                )
              }
              if (existingPaidKeys.has('jack cheese')) {
                cleanedNote = cleanedNote.replace(
                  /\b(?:(?:con|with)\s+)?(?:extra\s+)?(?:jack\s+cheese|queso\s+jack|monterey\s+jack)\b/gi,
                  ' '
                )
              }
              if (existingPaidKeys.has('guacamole')) {
                cleanedNote = cleanedNote.replace(
                  /\b(?:(?:con|with)\s+)?(?:extra\s+)?(?:guacamole|guac|avocado|aguacate)\b/gi,
                  ' '
                )
              }
              if (existingPaidKeys.has('sour cream')) {
                cleanedNote = cleanedNote.replace(/\b(?:(?:con|with)\s+)?(?:extra\s+)?(?:sour\s*cream|crema)\b/gi, ' ')
              }
              cleanedNote = cleanedNote.replace(/\s{2,}/g, ' ').replace(/^[\s,;.-]+|[\s,;.-]+$/g, '').trim()
              if (!cleanedNote || /^(?:mucha|mucho|extra|con|with)$/i.test(cleanedNote)) {
                delete args.notes
              } else {
                args.notes = cleanedNote
              }
            }
          }
          args.add_modifiers = cleanedAdd
        }
        if (turnIceNote && COLD_DRINK_LINE_RE.test(targetCheckName)) {
          args.notes = appendNoteUnique(args.notes || existingLine?.notes, turnIceNote)
        }
        const guardMsg = this.guardItemArgs(targetCheckName, qty, [], lineId || undefined)
        if (guardMsg) {
          if (!guardOverrideReply) guardOverrideReply = guardMsg
          hadToolFailure = true
          if (this.pending) pendingCreatedInTurn = true
          continue
        }

        // Anti-suma fantasma en update_item (#1401: "2 champurrados" -> "Tres champurrados y dos cafés." donde el LLM suma 2+3=5 sin conector aditivo!)
        const isAdditiveMultiUpd =
          /^(?:y|and|plus|tambi[eé]n|also)\s+/i.test(normTurnForGuards) || ADDITIVE_QTY_CUE_RE.test(normTurnForGuards)
        if (
          existingLine &&
          existingLine.lineId === prevLastAddedLineIdBeforeTurn &&
          Date.now() - prevLastAddedAtMsBeforeTurn <= 30_000 &&
          !isAdditiveMultiUpd &&
          typeof args.quantity === 'number' &&
          args.quantity > existingLine.quantity
        ) {
          const itemStem = normalizeKoreText(existingLine.name)
            .split(/\s+/)
            .filter((w) => w.length >= 4 && !/^(?:medium|large|super|regular|meat|only)$/.test(w))[0]
          if (itemStem) {
            const escapedStem = itemStem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            const statedQtyMatch = new RegExp(
              `\\b(\\d+|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|two|three|four|five|six|seven|eight|nine|ten)\\s+(?:(?:super|regular|medium|large|mediana?s?|grandes?)\\s+){0,2}${escapedStem}s?\\b`,
              'i'
            ).exec(normTurnForGuards)
            if (statedQtyMatch) {
              const statedQty = NUMBER_WORD_MAP[statedQtyMatch[1].toLowerCase()] ?? Number.parseInt(statedQtyMatch[1], 10)
              if (statedQty >= existingLine.quantity && args.quantity === existingLine.quantity + statedQty) {
                args.quantity = statedQty
                upgradedLineIdsInTurn.add(existingLine.lineId)
                toolsExecuted.push(`update_item:anti_sum(${existingLine.lineId}:${existingLine.quantity}+${statedQty}->${statedQty})`)
              }
            }
          }
        }
      }

      let outcome = applyKoreTool(this.order, this.menu, toolName, args, actionOpts)
      let resObj = outcome.result as Record<string, unknown>
      let errCode = String(resObj.error_code || resObj.error || '')
      let errMsg = String(resObj.message || '')

      // Rescate F-609 / F-605: si el LLM omitió la carne ("Super Burrito" / "Burrito"), anexar la carne única del turno o de `this.pending` (misma familia) y reintentar 1x!
      if (
        resObj.ok !== true &&
        toolName === 'add_item' &&
        (errCode === 'ambiguous_item' || errCode === 'item_not_found' || errCode === 'missing_meat')
      ) {
        const rawAttemptItem = String(args.item_name || args.name || '').trim()
        const turnMeats = extractCanonicalMeats(customerText)
        const pendingMatchesFamily =
          Boolean(this.pending) &&
          (!getTierFamily(rawAttemptItem) || getTierFamily(rawAttemptItem) === getTierFamily(this.pending!.rawDishName))
        const pendingMeats = pendingMatchesFamily && this.pending
          ? extractCanonicalMeats(`${this.pending.rawDishName} ${this.pending.meat || ''}`)
          : []
        const rescuedMeat =
          turnMeats.length === 1 ? turnMeats[0] : turnMeats.length === 0 && pendingMeats.length === 1 ? pendingMeats[0] : null
        if (
          rawAttemptItem &&
          extractCanonicalMeats(rawAttemptItem).length === 0 &&
          !this.isMeatlessMenuItem(rawAttemptItem) &&
          rescuedMeat
        ) {
          const customerAskedSuper = /\b(?:super|supreme|suprem[ao])\b/i.test(customerText)
          const baseWithoutSuper = rawAttemptItem.replace(/\bsuper\s+/gi, '').trim()
          const candidateRegular = `${baseWithoutSuper} ${rescuedMeat}`.trim()
          const pendingModsCarry =
            turnMeats.length === 0 && pendingMatchesFamily && this.pending?.modifiers?.length ? this.pending.modifiers : []
          const modsNowRescue = mergeModifiersUnique(
            pendingModsCarry,
            Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
          )
          const inferredRescue = inferBurritoTierFromRecipe(candidateRegular, modsNowRescue, customerText, prevTierAskCount)
          const rescuedName = customerAskedSuper || inferredRescue.tier === 'super' ? `Super ${candidateRegular}` : candidateRegular
          let rescuedMods = mergeModifiersUnique(modsNowRescue, inferredRescue.extraMods)
          rescuedMods = stripRedundantCheeseModifier(rescuedName, rescuedMods, customerText, this.findMenuItem(rescuedName))
          args.item_name = rescuedName
          args.modifiers = rescuedMods
          const rescueTierHint = inferredRescue.tier || (customerAskedSuper ? 'super' : '')
          const rescueOpts = rescueTierHint ? this.buildToolOpts(`${customerText} ${rescueTierHint}`) : actionOpts
          outcome = applyKoreTool(this.order, this.menu, toolName, args, rescueOpts)
          resObj = outcome.result as Record<string, unknown>
          errCode = String(resObj.error_code || resObj.error || '')
          errMsg = String(resObj.message || '')
          toolsExecuted.push(`add_item:rescue_meat(${rescuedName})`)
        }
      }

      // Opción 2 candado duro: si tool devolvió clarify_regular_or_super en un ítem sin carne o sin contraparte Super, reintentar 1x como Regular!
      if (
        resObj.ok !== true &&
        toolName === 'add_item' &&
        (errCode === 'clarify_regular_or_super' || errCode === 'clarify_tier')
      ) {
        const rawAttemptItem = String(args.item_name || args.name || '')
        if (this.isMeatlessMenuItem(rawAttemptItem) || !this.itemHasSuperCounterpart(rawAttemptItem)) {
          outcome = applyKoreTool(this.order, this.menu, toolName, args, this.buildToolOpts(`${customerText} regular`))
          resObj = outcome.result as Record<string, unknown>
          errCode = String(resObj.error_code || resObj.error || '')
          errMsg = String(resObj.message || '')
        }
      }

      this.order = outcome.state
      toolsExecuted.push(`${toolName}:${resObj.ok === true ? 'ok' : errCode || 'err'}`)

      if (resObj.ok !== true) {
        hadToolFailure = true
        const rawItem = String(args.item_name || args.name || '')
        if (!firstFailedToolReply) {
          firstFailedToolReply = this.buildSafeReplyFromToolError(errCode, errMsg, rawItem, args, customerText)
          if (this.pending) {
            pendingCreatedInTurn = true
            if (toolName === 'confirm_order' && this.pending.kind === 'salsa_color') {
              this.pending.confirmAfterResolve = true
            }
          }
        }
      } else if (toolName === 'confirm_order') {
        if (this.splitOrdersRequested && this.activeSplitOrderIndex === 1) {
          this.activeSplitOrderIndex = 2
          this.order = { ...this.order, status: 'building' }
          hadNonRemoveSuccess = true
          hadSuccessfulMutation = true
          if (askedTotal) {
            const order1Lines = this.order.lines.filter((l) => /\[Orden\s+1\]/i.test(l.notes || '') || !/\[Orden\s+2\]/i.test(l.notes || ''))
            const t1Totals = computeKoreTotals({ ...this.order, lines: order1Lines }, this.taxRatePct, {
              applyTacoTuesday: true,
              now: this.getSessionNow(),
            })
            confirmedReadbackReply =
              this.lang === 'en'
                ? `Got it, the first order with tax is ${formatKoreUsd(t1Totals.totalCents)}. What would you like for your second order?`
                : `Perfecto, la primera orden con impuesto es de ${formatKoreSpokenUsdEs(t1Totals.totalCents)}. ¿Qué le gustaría para la segunda orden?`
          } else {
            confirmedReadbackReply =
              this.lang === 'en'
                ? 'Got it for the first order! What would you like for your second order?'
                : 'Perfecto para la primera orden. ¿Qué le gustaría para la segunda orden?'
          }
        } else {
          shouldClose = true
          closeReason = 'order_confirmed'
          hadNonRemoveSuccess = true
          hadSuccessfulMutation = true
          confirmedReadbackReply = this.buildConsolidatedConfirmScript(askedTotal)
        }
      } else if (toolName === 'cancel_order') {
        shouldClose = true
        closeReason = 'customer_cancelled'
        hadNonRemoveSuccess = true
        hadSuccessfulMutation = true
      } else if (toolName === 'remove_item') {
        hadRemoveSuccess = true
        this.hadCorrectionOrEditInSession = true
        this.syncSessionMeatTierFromOrder()
        if (!pendingCreatedInTurn) {
          this.pending = null
        }
      } else {
        hadNonRemoveSuccess = true
        hadSuccessfulMutation = true
        if (toolName === 'add_item') {
          const addedLine = this.order.lines[this.order.lines.length - 1]
          if (addedLine) {
            this.recordTierPreferenceIfMeat(addedLine.name)
            this.lastAddedLineId = addedLine.lineId
            this.lastAddedAtMs = Date.now()
          }
        } else if (toolName === 'update_item') {
          this.hadCorrectionOrEditInSession = true
          // Fix Orden #201: si el cliente dijo "las cuatro iguales al pastor" / "all four pastor" y quedaron líneas duplicadas
          // idénticas del mismo SKU (ej. L1=4 + L5=1 -> 5), consolidar quitando los duplicados excedentes para dejar exacto el total pedido.
          if (
            typeof args.quantity === 'number' &&
            /\b(?:las\s+(?:dos|tres|cuatro|cinco|seis|siete|ocho|\d+)|los\s+(?:dos|tres|cuatro|cinco|seis|siete|ocho|\d+)|todas?|todos|iguales|all\s+(?:two|three|four|five|six|\d+|of\s+them)|make\s+(?:them\s+)?all)\b/i.test(
              customerText
            )
          ) {
            const updId = String(args.line_id || '')
            const updLine = this.order.lines.find((l) => l.lineId === updId)
            if (updLine) {
              const updNameNorm = normalizeKoreText(updLine.name)
              const dupLines = this.order.lines.filter(
                (l) => l.lineId !== updLine.lineId && normalizeKoreText(l.name) === updNameNorm && l.modifiers.length === updLine.modifiers.length
              )
              for (const dup of dupLines) {
                const rem = applyKoreTool(this.order, this.menu, 'remove_item', { line_id: dup.lineId }, actionOpts)
                if ((rem.result as Record<string, unknown>).ok === true) {
                  this.order = rem.state
                  toolsExecuted.push(`remove_item:dedupe_total(${dup.lineId})`)
                }
              }
            }
          }
          this.syncSessionMeatTierFromOrder()
        } else if (toolName === 'register_driver_pickup' && this.order.status === 'confirmed' && this.order.driverPickup) {
          shouldClose = true
          closeReason = 'order_confirmed'
          const dp = this.order.driverPickup
          const names = dp.orders.map((o) => o.customerName).join(', ')
          confirmedReadbackReply =
            this.lang === 'en'
              ? `Got it, ${dp.platform} pickup for ${names}. Please pull forward to Window 2!`
              : `Perfecto, pedido de ${dp.platform} para ${names}. ¡Pase a la ventana 2 por favor!`
        }
        // No borrar un `this.pending` recién creado por otra acción fallida/guardia en este mismo turno,
        // NI borrar un `priorMeatPending` (ej. Super Nachos esperando carne, Orden #627) si el turno solo agregó una bebida/otro ítem!
        if (!pendingCreatedInTurn) {
          const addedFulfilledPriorMeat = (() => {
            if (!priorMeatPending) return true
            if (/\b(?:olvida|olvidalo|never\s*mind|cancel|no\s+quiero\s+(?:el|la|los|las))\b/i.test(normTurnForGuards)) {
              return true
            }
            const pendDishNorm = normalizeKoreText(priorMeatPending.rawDishName)
            const dishKeyMatch = /\b(nacho|taco\s*plate|taco|burrito|quesadilla|mulita|torta|sope|plato)\b/i.exec(pendDishNorm)
            const keyToken = dishKeyMatch ? dishKeyMatch[1] : pendDishNorm
            return this.order.lines
              .filter((l) => !prevLineIds.has(l.lineId))
              .some((l) => normalizeKoreText(l.name).includes(keyToken))
          })()
          if (priorMeatPending && !addedFulfilledPriorMeat) {
            this.pending = { ...priorMeatPending, askedAtMs: Date.now() }
          } else {
            this.pending = null
          }
        }
      }
    }

    // ROLLBACK ATÓMICO (Orden #764): si remove_item tuvo éxito pero el add_item sustituto falló, restaurar carrito intacto!
    if (hadRemoveSuccess && hadToolFailure && !hadNonRemoveSuccess) {
      this.order = orderBeforeTurn
      hadSuccessfulMutation = false
      toolsExecuted.push('rollback_atomic_replace')
    } else if (hadRemoveSuccess && !hadToolFailure) {
      hadSuccessfulMutation = true
    }

    const newlyAddedLines = this.order.lines.filter((l) => !prevLineIds.has(l.lineId))

    // GUARDIA DE INTEGRIDAD POST-ACCIÓN v1.4.4 (Cero confirmaciones fantasma de modificadores — #8/#9/#10/#34/#36):
    // Si el cliente pidió un modificador en un turno de ajuste y NINGUNA línea cambió de modificadores (actions=[] o update_item no-op),
    // aplicar el modificador deterministamente antes de confirmar oralmente!
    const anyLineGainedModifier = this.order.lines.some((l) => {
      const prevCount = prevModCountsByLine.get(l.lineId) ?? 0
      const curCount = l.modifiers.reduce((s, m) => s + m.quantity, 0)
      return curCount > prevCount
    })
    if (
      this.order.lines.length > 0 &&
      !shouldClose &&
      !hadToolFailure &&
      newlyAddedLines.length === 0 &&
      !anyLineGainedModifier &&
      (modifierOnlyTurn ||
        /\b(?:agreg|añad|anad|added|grilled|doble\s+carne|double\s+meat|jack\s+cheese|cebolla\s+asada|guacamole|tortilla\s+dorada)\b/i.test(
          String(parsed.reply || '')
        ))
    ) {
      const targetFoodLine =
        [...this.order.lines].reverse().find((l) => !ANY_DRINK_LINE_RE.test(l.name)) ||
        this.order.lines[this.order.lines.length - 1]
      if (targetFoodLine) {
        const missingMods = extractTurnExplicitModifiersForItem(
          customerText,
          targetFoodLine.name,
          this.findMenuItem(targetFoodLine.name)
        ).filter((m) => {
          const mk = normalizeKoreText(m).replace(/\bdouble\s+carne\b/, 'double meat')
          if (/^meat\s+only\b/i.test(targetFoodLine.name) && /^no\s+(?:rice|beans|arroz|frijol(?:es)?)$/i.test(mk)) {
            return false
          }
          return !targetFoodLine.modifiers.some(
            (em) => normalizeKoreText(em.name).replace(/\bdouble\s+carne\b/, 'double meat') === mk
          )
        })
        if (missingMods.length > 0) {
          const rescueUpd = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            { line_id: targetFoodLine.lineId, add_modifiers: missingMods },
            opts
          )
          if ((rescueUpd.result as Record<string, unknown>).ok === true) {
            this.order = rescueUpd.state
            hadSuccessfulMutation = true
            toolsExecuted.push(`update_item:post_guard(${targetFoodLine.lineId}:${missingMods.join('+')})`)
          }
        }
      }
    }

    // Cero preguntas fantasma tras `add_item:ok` (`7:23:38` "¿cebolla y cilantro y salsa?"):
    // si `newlyAddedLines.length > 0 && !hadToolFailure`, JAMÁS aceptar `parsed.clarify` inventados por el LLM!
    if (parsed.clarify && parsed.clarify.kind && !this.pending && !hadToolFailure && newlyAddedLines.length === 0) {
      const clarifyKind = parsed.clarify.kind
      const clarifyItem = String(parsed.clarify.rawDishName || '')

      // Candado Opción 2: jamás crear pending 'tier' sobre platillos sin carne o sin contraparte Super
      const blockMeatlessTier =
        clarifyKind === 'tier' &&
        (this.isMeatlessMenuItem(clarifyItem) || !this.itemHasSuperCounterpart(clarifyItem))

      if (!blockMeatlessTier) {
        const rawClarifyQty = Number(parsed.clarify.quantity ?? 1)
        const rescuedClarifyQty = rawClarifyQty > 1 ? rawClarifyQty : extractExplicitQuantityNearDish(customerText, clarifyItem)
        const rescuedClarifyMods = mergeModifiersUnique(
          parsed.clarify.modifiers,
          extractTurnExplicitModifiersForItem(customerText, clarifyItem, this.findMenuItem(clarifyItem))
        )
        const rawTierStr = String(parsed.clarify.tier || '').trim().toLowerCase()
        const normalizedClarifyTier: 'regular' | 'super' | undefined =
          rawTierStr === 'super' ? 'super' : rawTierStr === 'regular' ? 'regular' : undefined
        const sizeProbeText = `${customerText} ${clarifyItem} ${String(parsed.reply || '')}`
        const clarifyWantsLg = /\b(?:grandes?|large|lg|32\s*oz)\b/i.test(sizeProbeText)
        const clarifyWantsMed = /\b(?:mediana?s?|medium|med|22\s*oz)\b/i.test(sizeProbeText)
        const inferredDrinkSize: 'medium' | 'large' | undefined =
          clarifyKind === 'drink_flavor' && clarifyWantsLg !== clarifyWantsMed
            ? clarifyWantsLg
              ? 'large'
              : 'medium'
            : undefined
        this.pending = {
          kind: clarifyKind,
          rawDishName: clarifyItem,
          quantity: rescuedClarifyQty,
          meat: parsed.clarify.meat,
          drinkSize: inferredDrinkSize,
          tier: normalizedClarifyTier,
          modifiers: rescuedClarifyMods,
          tierAskCount: clarifyKind === 'tier' ? prevTierAskCount + 1 : undefined,
          askedAtMs: Date.now(),
        }
      }
    } else if (
      !this.pending &&
      !hadToolFailure &&
      newlyAddedLines.length === 0 &&
      /(?:de\s+qu[eé]\s+sabor|qu[eé]\s+sabor|what\s+flavor|which\s+flavor|what\s+kind\s+of\s+drink)/i.test(String(parsed.reply || ''))
    ) {
      const sizeProbeText = `${customerText} ${String(parsed.reply || '')}`
      const wantsLg = /\b(?:grandes?|large|lg|32\s*oz)\b/i.test(sizeProbeText)
      const wantsMed = /\b(?:mediana?s?|medium|med|22\s*oz)\b/i.test(sizeProbeText)
      this.pending = {
        kind: 'drink_flavor',
        rawDishName: 'Agua Fresca',
        quantity: extractExplicitQuantityNearDish(customerText, 'Agua Fresca'),
        drinkSize: wantsLg !== wantsMed ? (wantsLg ? 'large' : 'medium') : undefined,
        notes: extractIceNote(customerText) || '',
        askedAtMs: Date.now(),
      }
    }

    const customerAskedQuestion = CUSTOMER_QUESTION_RE.test(customerText)

    // Si se agregó un Coffee / Café de olla sin cremas ni azúcar (y no pidió negro/plain), preguntar cremas y azúcar (#1401)!
    const addedPlainCoffee =
      !shouldClose && !hadToolFailure && !this.pending && !customerAskedQuestion
        ? newlyAddedLines.find(
            (l) =>
              /^(?:coffee|caf[eé]\s+de\s+olla)$/i.test(l.name.trim()) &&
              l.modifiers.length === 0 &&
              !/\b(?:negro|black|plain|sin\s+nada|sin\s+crema|sin\s+az[uú]car|no\s+cream|no\s+sugar)\b/i.test(normTurnForGuards)
          )
        : undefined
    if (addedPlainCoffee) {
      this.pending = {
        kind: 'coffee_condiments',
        rawDishName: addedPlainCoffee.name,
        quantity: addedPlainCoffee.quantity,
        lineId: addedPlainCoffee.lineId,
        askedAtMs: Date.now(),
      }
    }

    const readbackLines = this.order.lines.filter(
      (l) =>
        !prevLineIds.has(l.lineId) ||
        upgradedLineIdsInTurn.has(l.lineId) ||
        (prevQtyByLine.has(l.lineId) && prevQtyByLine.get(l.lineId) !== l.quantity)
    )

    // ANTI-CONFIRMACIÓN FANTASMA + ACUSE DETERMINISTA CORTO (mata alucinaciones #728 Tacos Chorizo y #764 Champurrado!):
    const failureNote = guardOverrideReply || firstFailedToolReply
    const rawLlmReply = String(parsed.reply || '').trim()

    const preservedMeatPending =
      !pendingCreatedInTurn &&
      priorMeatPending &&
      this.pending?.kind === 'meat' &&
      this.pending.rawDishName === priorMeatPending.rawDishName
        ? this.pending
        : null

    let reply = confirmedReadbackReply || ''
    if (!reply) {
      if (failureNote && !hadSuccessfulMutation) {
        reply = autoResolvedRegularPrefix
          ? `${this.nextAck(this.lang)}, ${autoResolvedRegularPrefix}. ${failureNote}`.trim()
          : failureNote
      } else if (failureNote && hadSuccessfulMutation) {
        if (readbackLines.length > 0) {
          // Construir la confirmación SOLO con las líneas realmente agregadas/actualizadas en este turno + la pregunta del ítem fallido
          const realAddedReadback = formatKoreSpokenOrderReadback(
            { ...this.order, lines: readbackLines },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const combinedFailureAdded = autoResolvedRegularPrefix
            ? `${autoResolvedRegularPrefix} ${this.lang === 'en' ? 'and' : 'y'} ${realAddedReadback}`
            : realAddedReadback
          const ack = this.nextAck(this.lang)
          const cleanFollowup = failureNote
            .replace(/^claro\s*,\s*¿/i, '¿')
            .replace(/^sure\s*,\s*([a-z])/i, (_m, c: string) => c.toUpperCase())
          reply = `${ack}, ${combinedFailureAdded}. ${cleanFollowup}`.trim()
        } else {
          const strippedClosing = rawLlmReply
            .replace(/\s*(?:¿\s*Algo\s+m[aá]s\??|¿\s*Algo\s+de\s+tomar\??|Anything\s+else\??|Anything\s+to\s+drink\??)\s*$/i, '')
            .trim()
          const alreadyAsksSameClarify =
            /\?$/.test(strippedClosing) &&
            ((/regular\b.*\bsuper/i.test(strippedClosing) && /regular\b.*\bsuper/i.test(failureNote)) ||
              (/(?:medium\b.*\blarge|mediana?\b.*\bgrande)/i.test(strippedClosing) &&
                /(?:medium\b.*\blarge|mediana?\b.*\bgrande)/i.test(failureNote)) ||
              (/(?:verde\b.*\broja|green\b.*\bred)/i.test(strippedClosing) &&
                /(?:verde\b.*\broja|green\b.*\bred)/i.test(failureNote)))
          const mergedFailReply = alreadyAsksSameClarify
            ? strippedClosing
            : strippedClosing
              ? `${strippedClosing} ${failureNote}`.trim()
              : failureNote
          reply =
            autoResolvedRegularPrefix &&
            !new RegExp(autoResolvedRegularPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(mergedFailReply)
              ? `${this.nextAck(this.lang)}, ${autoResolvedRegularPrefix}. ${mergedFailReply}`.trim()
              : mergedFailReply
        }
      } else if (
        hadSuccessfulMutation &&
        !shouldClose &&
        readbackLines.length > 0 &&
        !customerAskedQuestion &&
        (!this.pending || Boolean(addedPlainCoffee) || Boolean(preservedMeatPending))
      ) {
        // ACUSE DETERMINISTA CORTO OBLIGATORIO basado al 100% en las líneas reales agregadas/actualizadas en este turno
        // (jamás dejar pasar upsells o preguntas alucinadas del LLM tras un add_item:ok limpio!)
        const realAddedReadback = formatKoreSpokenOrderReadback(
          { ...this.order, lines: readbackLines },
          { lang: this.lang, includeTotal: false }
        ).itemsReadback
        const combinedSpoken = autoResolvedRegularPrefix
          ? `${autoResolvedRegularPrefix} ${this.lang === 'en' ? 'and' : 'y'} ${realAddedReadback}`
          : realAddedReadback
        const unavailInTurnAfterOk = findUnavailableMeatsInText(customerText)
        const tailPrompt =
          unavailInTurnAfterOk.length > 0
            ? (() => {
                const uLbl = formatUnavailableMeatLabel(unavailInTurnAfterOk[0])
                return this.lang === 'en'
                  ? `Sorry, we don't carry ${uLbl} at Tacos Gavilan. Which other meat would you like instead?`
                  : `Disculpe, en Tacos Gavilan no manejamos ${uLbl}. ¿De qué otra carne le gustaría?`
              })()
            : preservedMeatPending
              ? (() => {
                  const pDish = preservedMeatPending.rawDishName.trim() || 'su platillo'
                  const isPluralDish = /s$/i.test(pDish) || (preservedMeatPending.quantity || 1) > 1
                  return this.lang === 'en'
                    ? `And which meat would you like for your ${pDish}?`
                    : `¿Y de qué carne le gustaría ${isPluralDish ? 'sus' : 'su'} ${pDish}?`
                })()
              : addedPlainCoffee
                ? this.lang === 'en'
                  ? 'How many creamers and sugars would you like?'
                  : '¿Cuántas cremas y sobres de azúcar va a querer?'
                : this.nextTailPrompt()
        const asksCondimentsInTurn = /\b(?:todos?\s+los?\s+condimentos?|condimentos?|all\s+the\s+condiments?|condiments?)\b/i.test(customerText)
        const condimentsNote = asksCondimentsInTurn
          ? this.lang === 'en'
            ? ' and all condiments on the side'
            : ' y todos los condimentos aparte'
          : ''
        const ackStr = !autoResolvedRegularPrefix ? this.ackForLines(readbackLines, this.lang) : this.nextAck(this.lang)
        reply = `${ackStr}, ${combinedSpoken}${condimentsNote}. ${tailPrompt}`
      } else {
        if (autoResolvedRegularPrefix && rawLlmReply && !new RegExp(autoResolvedRegularPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(rawLlmReply)) {
          reply = `${this.nextAck(this.lang)}, ${autoResolvedRegularPrefix}. ${rawLlmReply}`
        } else {
          reply = rawLlmReply
        }
      }
    }

    // Cero lista de 11 carnes salvo que el cliente pregunte qué carnes hay (Orden #1012: 8 s -> clip RAM amable `ask_meat_es`):
    if (
      this.pending?.kind === 'meat' &&
      !hadSuccessfulMutation &&
      !customerAskedQuestion &&
      !shouldClose &&
      findUnavailableMeatsInText(customerText).length === 0 &&
      reply.length > 68
    ) {
      reply = this.lang === 'en' ? 'Sure, which meat would you like?' : 'Claro, ¿de qué carne le gustaría?'
    }

    const normTurnWords = normalizeKoreText(customerText).split(/\s+/).filter(Boolean)
    const isStraySingleWordNoise =
      normTurnWords.length === 1 && /^(?:dog|cat|car|as|in|on|at|to|it|is|be|do|go|uh|um)$/i.test(normTurnWords[0])
    // Cero sermones de 10 s por ruido ASR (`7:25:55` "8 pulgadas" y `14:09` "dog" -> "hot dog"), SIN aplastar productos reales no-menú (Elote/Fajita/Tripa)!
    if (
      !hadSuccessfulMutation &&
      !this.pending &&
      !customerAskedQuestion &&
      !shouldClose &&
      !RECAP_TURN_INTRO_RE.test(customerText) &&
      (isStraySingleWordNoise ||
        (!/\b(?:no\s+manejamos|no\s+vendemos|no\s+tenemos|don'?t\s+(?:carry|serve|have|sell))\b/i.test(reply) &&
          ((flatActions.length === 0 && (reply.length > 115 || NOISE_SERMON_REPLY_RE.test(reply))) ||
            (hadToolFailure && /\b(?:pulgadas?|inches?|cent[ií]metros?)\b/i.test(customerText)))))
    ) {
      this.hadConfusionOrRepeatInSession = true
      reply = this.lang === 'en' ? REPEAT_NOISE_REPLY_EN : REPEAT_NOISE_REPLY_ES
    }
    if (hadToolFailure || findUnavailableMeatsInText(customerText).length > 0) {
      this.hadConfusionOrRepeatInSession = true
    }

    // Seguimiento de confusión consecutiva para auto-handoff seguro a cajera (>= 3 turnos fallidos reales sin recuperación).
    // Jamás incrementar en saludos, esperas, cortesías, fragmentos cortos ni charlas sanas con acompañantes ("Hey Carlos, do you want a burrito?" 13:37).
    const isBenignOrShortNoise =
      BENIGN_NON_CONFUSION_TURN_RE.test(customerText) ||
      isStraySingleWordNoise ||
      (normTurnWords.length <= 2 &&
        normTurnWords.join(' ').length <= 12 &&
        !EXTRA_DISH_ONLY_RE.test(customerText))
    const replySignalsConfusion =
      reply === REPEAT_NOISE_REPLY_ES ||
      reply === REPEAT_NOISE_REPLY_EN ||
      /\b(?:no\s+le\s+escuch|no\s+entend|me\s+lo\s+repite|didn'?t\s+(?:catch|understand)|could\s+you\s+repeat|sorry.*missed)\b/i.test(reply)
    const isUnrecoveredConfusion =
      !isBenignOrShortNoise &&
      ((!hadSuccessfulMutation && hadToolFailure && !this.pending && !guardOverrideReply) ||
        (!hadSuccessfulMutation && flatActions.length === 0 && !this.pending && !customerAskedQuestion && !shouldClose && replySignalsConfusion))
    if (hadSuccessfulMutation || this.pending || shouldClose) {
      this.consecutiveFailureTurns = 0
    } else if (isUnrecoveredConfusion) {
      this.consecutiveFailureTurns += 1
      if (this.consecutiveFailureTurns >= 3) {
        toolsExecuted.push('handoff:consecutive_confusion')
        return {
          reply:
            this.lang === 'en'
              ? 'One quick second, a team member will be right with you.'
              : 'Permítame un segundito, enseguida le atiende mi compañera.',
          shouldClose: false,
          clipKey: this.lang === 'en' ? 'handoff_en' : 'handoff_es',
          shouldHandoffToCashier: true,
          handoffReason: 'consecutive_confusion',
        }
      }
    }

    // Guardia #12: si el cliente pidió explícitamente "ya preparados" / "adentro" sin "aparte", jamás responder "aparte"
    if (
      reply &&
      /\b(?:ya\s+preparad[oa]s?|preparad[oa]s?|adentro|inside)\b/i.test(customerText) &&
      !/\b(?:aparte|al\s+lado|on\s+the\s+side)\b/i.test(customerText)
    ) {
      reply = reply.replace(/\baparte\b/gi, 'preparados')
    }

    if (!reply) {
      reply = `${this.nextAck(this.lang)}. ${this.nextTailPrompt()}`
    }

    const clipKey = matchPrewarmedClipKey(reply)
    return { reply, shouldClose, closeReason, clipKey }
  }

  private finishTurn(
    rawReply: string,
    toolsExecuted: string[],
    shouldCloseSession: boolean,
    closeReason: 'order_confirmed' | 'customer_cancelled' | undefined,
    usedFastPath: boolean,
    t0: number,
    customerAskedOunces: boolean,
    customerAskedTotal: boolean,
    clipKey?: string,
    handoff?: { shouldHandoffToCashier?: boolean; handoffReason?: string }
  ): BrainTurnResult {
    const newlyAddedInTurn = this.order.lines.filter((l) => !this.turnStartLineIds.has(l.lineId))
    if (newlyAddedInTurn.length > 0) {
      this.lastAddedLineId = newlyAddedInTurn[newlyAddedInTurn.length - 1].lineId
      this.lastAddedAtMs = Date.now()
      this.lastTurnAddedLineIds = new Set(newlyAddedInTurn.map((l) => l.lineId))
      this.lastTurnAddedAtMs = Date.now()
    } else {
      this.lastTurnAddedLineIds = new Set()
    }
    if (usedFastPath && !handoff?.shouldHandoffToCashier && toolsExecuted.length > 0) {
      this.consecutiveFailureTurns = 0
    }
    const cleanReply = sanitizeKoreSpokenReply(rawReply, this.lang, {
      customerAskedOunces,
      customerAskedTotal,
      ackIndex: this.ackCounter++,
    })

    // Fix v1.5.7 (#1162/#1165): si la propia respuesta de Kora (Fast-Path o LLM sin herramienta) abre la segunda orden,
    // sincronizar `activeSplitOrderIndex = 2` al instante para que los siguientes platillos se etiqueten [Orden 2]!
    if (
      this.splitOrdersRequested &&
      this.activeSplitOrderIndex === 1 &&
      /\b(?:segunda\s+orden|second\s+order)\b/i.test(cleanReply) &&
      /\?/.test(cleanReply)
    ) {
      this.activeSplitOrderIndex = 2
    }

    this.history.push({
      id: `k-${Date.now()}-${this.history.length}`,
      role: 'kore',
      text: cleanReply,
      final: true,
      at: new Date().toISOString(),
      lang: this.lang,
    })

    const totals = computeKoreTotals(this.order, this.taxRatePct, { applyTacoTuesday: true, now: this.getSessionNow() })
    const resolvedClipKey = clipKey ?? matchPrewarmedClipKey(cleanReply)
    return {
      replyText: cleanReply,
      clipKey: resolvedClipKey,
      lang: this.lang,
      order: this.order,
      totals,
      toolsExecuted,
      shouldCloseSession,
      closeReason,
      ...(handoff?.shouldHandoffToCashier
        ? { shouldHandoffToCashier: true, handoffReason: handoff.handoffReason }
        : {}),
      usedFastPath,
      brainMs: Date.now() - t0,
    }
  }
}
