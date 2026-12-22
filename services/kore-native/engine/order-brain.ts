/**
 * @module services/kore-native/engine/order-brain
 * @description Cerebro determinista blindado v1.4 ("Cero Intervenciones de Cajeras") de órdenes Drive-Thru para `TEG-KoreNative`.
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
  formatKoreSpokenOrderReadback,
  isExplicitWholeOrderCancelIntent,
  normalizeKoreText,
  resolveKoreMenuItem,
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
  /^(?:(?:y|and|so|si|sí|no|ah|eh|mm|bueno|okay|ok|okey|yeah|yep|nope|uh)\s*,?\s*)*(?:ya\s+es\s+todo|ya\s+est[aá]\s+todo|es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|va\s+a\s+ser\s+(?:es\s+)?todo|solamente|nada\s+m[aá]s|ya\s*,?\s*no\s*m[aá]s|nom[aá]s|es\s+completo|that'?s\s+(?:it|all|everything)|that(?:'ll|\s+will|\s+would)\s+be\s+(?:it|all|everything)|nothing\s+else|all\s+set)(?:\s*,?\s*(?:se[ñn]orita|se[ñn]or|amigo|amiga|joven|mami|miss|ma'?am|gracias|muchas\s+gracias|por\s+favor|please|thank\s+you|thanks|¿?cu[aá]nto\s+es(?:\s+mi\s+total)?|¿?cu[aá]l\s+es\s+el\s+total|what'?s\s+my\s+total|how\s+much(?:\s+is\s+(?:it|my\s+order))?))*[.!?]*$/i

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
  /\b(?:hablar\s+con\s+(?:la\s+|el\s+|una?\s+)?(?:persona|humano|cajer[ao]|alguien\s+real)|p[aá]sa(?:me)?\s+(?:con\s+)?(?:la\s+|el\s+|una?\s+)?(?:cajer[ao]|persona)|quiero\s+(?:a\s+)?(?:la\s+|el\s+|una?\s+)?(?:cajer[ao]|persona\s+real)|speak\s+(?:to|with)\s+(?:a\s+|the\s+)?(?:real\s+person|person|human|cashier)|talk\s+to\s+(?:a\s+|the\s+)?(?:real\s+person|person|human|cashier)|get\s+(?:me\s+)?(?:a\s+|the\s+)?(?:real\s+person|human|cashier)|real\s+person\s+please|cashier\s+please)\b/i

/** Contenedores de bebida caliente para llevar (Orden #764: "galón de champurrado" -> Champurrado To-Go Box 96oz). */
const BULK_CONTAINER_RE = /\b(?:gal[oó]n(?:es)?|gallons?|caj(?:a|ita)s?|box(?:es)?|ollas?|termo|jug)\b/i
const MULTI_BULK_RE =
  /\b(?:dos|2|2x|tres|3|3x|cuatro|4|two|three|four)\s+(?:gal[oó]n(?:es)?|gallons?|caj(?:a|ita)s?|box(?:es)?|ollas?)\b/i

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
  if (/^¿de\s+qu[eé]\s+carne(?:\s+le\s+gustar[ií]a)?\??$/i.test(r)) return 'ask_meat_es'
  if (/^which\s+meat(?:\s+would\s+you\s+like)?\??$/i.test(r)) return 'ask_meat_en'
  if (/^¿(?:la|lo)\s+prefiere\s+mediana?\s+o\s+grande\??$/i.test(r)) return 'ask_size_es'
  if (/^medium\s+or\s+large\??$/i.test(r)) return 'ask_size_en'
  if (/^¿(?:con\s+)?tortillas?\s+de\s+ma[ií]z\s+o\s+de\s+harina\??$/i.test(r)) return 'ask_tortilla_es'
  if (/^(?:would\s+you\s+like\s+)?corn\s+or\s+flour\s+tortillas\??$/i.test(r)) return 'ask_tortilla_en'
  if (/^¿en\s+su\s+platillo\s+o\s+aparte\??$/i.test(r)) return 'ask_placement_es'
  if (/^in\s+your\s+dish\s+or\s+on\s+the\s+side\??$/i.test(r)) return 'ask_placement_en'
  if (/^¿(?:con\s+)?salsa\s+verde\s+o\s+(?:salsa\s+)?roja\??$/i.test(r)) return 'ask_salsa_es'
  if (/^(?:would\s+you\s+like\s+)?green\s+or\s+red\s+salsa\??$/i.test(r)) return 'ask_salsa_en'
  if (/^¿de\s+qu[eé]\s+carne\s*,?\s*y\s+regular\s+o\s+super\??$/i.test(r)) return 'ask_meat_and_tier_es'
  if (/^which\s+meat\s*,?\s*and\s+regular\s+or\s+super\??$/i.test(r)) return 'ask_meat_and_tier_en'
  if (/^perm[ií]tame\s+un\s+segundito\s*,\s*enseguida\s+le\s+atiende\s+mi\s+compa[ñn]era\.?$/i.test(r)) return 'handoff_es'
  if (/^one\s+quick\s+second\s*,\s*a\s+team\s+member\s+will\s+be\s+right\s+with\s+you\.?$/i.test(r)) return 'handoff_en'
  if (/^disculpe\s*,\s*no\s+le\s+escuch[eé]\s+bien\s+por\s+el\s+ruido\s*,\s*¿?me\s+lo\s+repite\s+por\s+favor\??$/i.test(r)) return 'repeat_es'
  if (/^sorry\s*,\s*i\s+missed\s+that\s+with\s+the\s+outside\s+noise\s*,\s*could\s+you\s+repeat\s+that\s+please\??$/i.test(r)) return 'repeat_en'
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
    .replace(/\bcarnitasada\b/gi, 'carne asada')
    .replace(/\b(onions?\s*(?:,|and|&)?\s*)sriracha\b/gi, '$1cilantro')
    .replace(FOR_FOUR_HOMOPHONE_RE, 'four ')
    .replace(TO_TWO_HOMOPHONE_RE, 'two ')
    .replace(BURRITO_MISHEAR_WITH_FILLING_RE, (_m, plural) => (plural ? 'burritos' : 'burrito'))
    .replace(BURRITO_MISHEAR_WITH_QTY_RE, (_m, qty, plural) => `${qty} ${plural ? 'burritos' : 'burrito'}`)
    .replace(MULITA_MISHEAR_WITH_QTY_RE, (_m, qty, plural) => `${qty} ${plural ? 'mulitas' : 'mulita'}`)
    .replace(MULITA_MISHEAR_WITH_FILLING_RE, (_m, plural) => (plural ? 'mulitas' : 'mulita'))
    .replace(/\b(?:chapuz[oó]nes|chocolatados|champi[ñn]ones|achurados|enchurados|chapurados|chapparados|churrascos|chalupas)\b/gi, 'champurrados')
    .replace(/\b(?:chapuz[oó]n|chocolatado|champi[ñn][oó]n|achurado|enchurado|chapurado|chapparado|churrasco|chalupa)\b/gi, 'champurrado')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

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

  return modifiers.filter((m) => {
    const nm = normalizeKoreText(m)
    if (
      hasAnyIncludedCheese &&
      !wantsExtraCheese &&
      (nm === 'jack cheese' || nm === 'cheese' || nm === 'queso' || nm === 'queso jack')
    ) {
      // En Tortas/Sopes con carne que solo incluyen queso fresco/cotija, permitir Jack Cheese explícito si no incluye Jack Cheese
      if (inc && !inc.jackCheese && !ALREADY_HAS_CHEESE_ITEM_RE.test(normalizeKoreText(itemName))) {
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
  /\b(?:salsa|sauce|onions?|cebollas?|cilantro|crema|sour\s*cream|cheese|queso|guacamole|guac|inside|adentro|on\s+the\s+side|aparte|side|limes?|limon(?:es)?|jalape[ñn]os?|chiles?|tomate|tomato|lechuga|lettuce|mayo|mayonesa|hielo|ice|sin\s+\w+|no\s+\w+|without\s+\w+|extra\s+\w+)\b/i

/** Detecta turnos que SOLO agregan/ajustan modificadores al último platillo (ej. "onions and cilantro inside, please."). */
export function isModifierOnlyTurn(customerText: string): boolean {
  const norm = normalizeKoreText(customerText)
  if (!norm) return false
  if (DISH_OR_DRINK_NOUN_RE.test(norm)) return false
  if (/\b(?:side\s+(?:of|de)|orden\s+de|un\s+side|una\s+orden)\b/i.test(norm)) return false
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

const HIGH_QTY_DISH_RE = /\b(?:burritos?|tortas?|quesadillas?|mulitas?|sopes?|taco\s+plates?|platos?|nachos?)\b/i

/** Detecta si una respuesta a aclaración trae otros platillos/bebidas (incluyendo plurales ES/EN) -> delegar al LLM. */
const EXTRA_ITEM_IN_REPLY_RE =
  /\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|nachos?|platos?|taco\s+plates?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|cocas?|cokes?|sprites?|fantas?|lemonades?|iced\s+teas?|teas?|aguas?|waters?|sodas?|drinks?|champurrados?|caf[eé]s?|cafes?|coffees?|flans?|cheesecakes?|frijoles?|frijol|arroz|rice|beans|chips|fries)\b/i

/** Detecta otros platillos/bebidas excluyendo ingredientes de relleno (frijol/arroz) para respuestas de `pending.kind === 'meat'`. */
const EXTRA_DISH_ONLY_RE =
  /\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|nachos?|platos?|taco\s+plates?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|cocas?|cokes?|sprites?|fantas?|lemonades?|iced\s+teas?|teas?|aguas?|waters?|sodas?|drinks?|champurrados?|caf[eé]s?|cafes?|coffees?|flans?|cheesecakes?|chips|fries)\b/i

/** Detecta si una respuesta de tier incluye modificadores/exclusiones/salsas/empaque -> delegar al LLM para no perderlos. */
const MODIFIER_IN_REPLY_RE =
  /\b(?:sin|con|without|extra|solo|only|aparte|on\s+the\s+side|side|crema|sour\s+cream|queso|cheese|guacamole|guac|cebolla|onions?|cilantro|salsa|chile|jalape[ñn]os?|lechuga|lettuce|tomate|tomato(?:es)?|mayonesa|mayo|aguacate|avocado|frijol(?:es)?|beans|arroz|rice|harina|flour|ma[ií]z|corn|dorad[ao]|tostad[ao]|aluminio|partid[ao]|mitad|half|separad[ao]s?|no\s+(?:crema|sour\s+cream|queso|cheese|guacamole|guac|cebolla|onion|cilantro|salsa|chile|lechuga|lettuce|tomate|tomato|frijol|beans|arroz|rice|mayo|mayonesa|grasa|hielo|ice))\b/i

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
  /\b(?:cu[aá]nto|precio|price|how\s+much|qu[eé]\s+(?:lleva|trae|tiene|hay|incluye|es)|what'?s\s+in|what\s+is|comes?\s+with|includes?|tienen|do\s+you\s+have|horario|hours|open|close|ebt|calfresh|card|cash|efectivo|tarjeta|gluten|vegan|vegetarian|alerg|allerg|ubicaci[oó]n|address|direcci[oó]n|ba[ñn]o|restroom|catering|party\s+tray|charola|paquete|diferencia|difference)\b/i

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

function getPacificTimeContext(now = new Date()): { localTimeLabel: string; breakfastOpen: boolean } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    weekday: 'long',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(now)
  const hour24 = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(now)
  )
  return {
    localTimeLabel: `${parts} PT`,
    breakfastOpen: hour24 >= 6 && hour24 < 14,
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

  // Si el cliente NO preguntó el total, remover SOLO la cláusula del total (incluyendo "más impuesto" / "plus tax")
  if (!opts.customerAskedTotal) {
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
      const tax = await getKoreStoreTaxRate(this.store)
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
      `[Brain v1.4] Loaded store='${this.store?.name || this.params.storeId}' (${custStoreName}) menuItems=${this.menu.length} tax=${this.taxRatePct}% oos=${this.outOfStock.length} learned=${this.learnedRules.length} kb=${this.knowledgeEntries.length}`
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
    } catch {
      // Mantiene caché previa en RAM si ocurre microcorte de Supabase
    }
  }

  public resetForNewCar(): void {
    this.order = createKoreOrderState()
    this.lang = 'es'
    this.langLocked = false
    this.pending = null
    this.history = []
    this.ackCounter = 0
    this.sessionMeatTierByFamily.clear()
    this.askedDrinkPrompt = false
    this.consecutiveFailureTurns = 0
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
    const tier: 'regular' | 'super' = /\bsuper\b/i.test(itemName) ? 'super' : 'regular'
    this.sessionMeatTierByFamily.set(fam, tier)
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
        const ans = (this.lang === 'en' ? entry.answerEn || entry.answerEs : entry.answerEs || entry.answerEn).slice(0, 240)
        return `- ${title}: ${ans}`
      })
      .join('\n')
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

  /** Construye el script de cierre consolidado (`<= 6 s` en órdenes largas de >= 5 líneas si no pidió total). */
  private buildConsolidatedConfirmScript(askedTotal: boolean): string {
    this.order = consolidateIdenticalOrderLines(this.order)
    const readback = formatKoreSpokenOrderReadback(this.order, {
      lang: this.lang,
      taxRatePct: this.taxRatePct,
      includeTotal: askedTotal,
      fastSendoff: true,
    })
    if (!askedTotal && this.order.lines.length >= 5 && readback.fullConfirmScript.length > 220) {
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

  private updateLanguageLock(text: string, transcriberLangHint?: KoreLang | null): void {
    const trimmed = text.trim()
    if (!trimmed) return

    if (/\b(?:en\s+espa[ñn]ol|hablas\s+espa[ñn]ol|prefiero\s+espa[ñn]ol)\b/i.test(trimmed)) {
      this.lang = 'es'
      this.langLocked = true
      return
    }
    if (/\b(?:in\s+english|speak\s+english|english\s+please)\b/i.test(trimmed)) {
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
        this.langLocked = true
      } else if (spanishFraming && !englishFraming) {
        this.lang = 'es'
        this.langLocked = true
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
    const customerText = normalizeAsrOrderPhrases(rawCustomerText)
    const toolsExecuted: string[] = []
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

    // ─── FAST-PATH #1c: Arranque abierto aislado tras pausa larga ("Can I get a", "And can I get", "Y una") ───
    if (!this.pending && OPEN_FILLER_STARTER_RE.test(customerText)) {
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
        /\b(\d+|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|one|two|three|four|five|six|seven|eight)\s*(?:y|and)\s*(\d+|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|one|two|three|four|five|six|seven|eight)\b/i.exec(
          norm
        )
      if (pairMatch) {
        const cNum = NUMBER_WORD_MAP[pairMatch[1].toLowerCase()] ?? Number.parseInt(pairMatch[1], 10)
        const sNum = NUMBER_WORD_MAP[pairMatch[2].toLowerCase()] ?? Number.parseInt(pairMatch[2], 10)
        if (cNum > 0 && cNum <= 12 && sNum > 0 && sNum <= 12) {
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
      BULK_CONTAINER_RE.test(customerText) &&
      /\b(?:champurrados?|caf[eé]\s+de\s+olla)\b/i.test(customerText) &&
      !CUSTOMER_QUESTION_RE.test(customerText)
    ) {
      const isChamp = /\bchampurrados?\b/i.test(customerText)
      const wantsMultiBulk = MULTI_BULK_RE.test(customerText)
      const targetSku = isChamp
        ? wantsMultiBulk && this.findMenuItem('2x Ollas Champurrado (192oz · 40 Min Prep)')
          ? '2x Ollas Champurrado (192oz · 40 Min Prep)'
          : 'Champurrado To-Go Box (96oz)'
        : 'Olla Café de olla'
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
            { line_id: existingCup.lineId, item_name: targetSku, quantity: 1 },
            this.buildToolOpts(customerText)
          )
        : applyKoreTool(
            this.order,
            this.menu,
            'add_item',
            { item_name: targetSku, quantity: 1 },
            this.buildToolOpts(customerText)
          )
      if (out.result.ok) {
        this.order = out.state
        this.pending = null
        toolsExecuted.push(`${isReplacementCue ? 'update_item' : 'add_item'}(1x ${targetSku})`)
        const ack = this.nextAck(this.lang)
        const desc = isChamp
          ? wantsMultiBulk
            ? this.lang === 'en'
              ? 'two champurrado to-go boxes'
              : 'dos ollas de champurrado para llevar'
            : this.lang === 'en'
              ? 'one champurrado to-go box with six cups'
              : 'una caja de champurrado para llevar con seis vasos'
          : this.lang === 'en'
            ? 'one café de olla to-go box'
            : 'una olla de café de olla para llevar'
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

    // ─── FAST-PATH #3: Resolver aclaración pendiente en 0 ms (si no trae ítems extra ni modificadores complejos) ───
    if (this.pending) {
      const resolvedFast = this.tryResolvePendingFast(customerText, norm, toolsExecuted)
      if (resolvedFast) {
        return this.finishTurn(
          resolvedFast.reply,
          toolsExecuted,
          false,
          undefined,
          true,
          t0,
          customerAskedOunces,
          askedTotal,
          resolvedFast.clipKey
        )
      }
    }

    // ─── OPCIÓN 2 (CERO BLOQUEO): si había pending.kind === 'tier' y el cliente cierra o cambia a otro platillo (incluso misma familia con otra carne o "otro"/"let me have one") sin decir Super -> auto-Regular ───
    let autoResolvedRegularPrefix = ''
    if (this.pending?.kind === 'tier') {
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

    // ─── FAST-PATH #4: CIERRE INMEDIATO EN "ES TODO" / "THAT'S IT" / "SOLAMENTE" -> VENTANILLA (0 ms) ───
    // Valida estrictamente `conf.result.ok === true` (jamás cierra con salsa o ítem pendiente!) y consolida líneas idénticas.
    const hasConfirmableOrder =
      this.order.lines.length > 0 ||
      (this.order.sessionKind === 'driver_pickup' && (this.order.driverPickup?.orders.length || 0) > 0)

    if (DONE_PHRASE_RE.test(customerText) && hasConfirmableOrder && !this.pending) {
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
      // Si confirm_order fue rechazado (ej. salsa verde/roja pendiente en "con todo"), preguntar sin cerrar!
      const clarifyReply = this.buildSafeReplyFromToolError(errCode, errMsg, '', {})
      return this.finishTurn(clarifyReply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #5b: Desayunos cerrados (> 2:00 PM PT) — rechazo determinista sin preguntar Regular o Super ───
    const ptNow = getPacificTimeContext()
    if (
      !ptNow.breakfastOpen &&
      !looksMultiItemTurn &&
      /\b(?:huevos?|eggs?|breakfast|desayuno|chorizo\s+con\s+huevo|jam[oó]n\s+con\s+huevo|machaca|chilaquiles)\b/i.test(customerText)
    ) {
      const reply =
        this.lang === 'en'
          ? 'Sorry, breakfast is served until 2:00 PM. Would you like something from our regular menu instead?'
          : 'Disculpe, los desayunos se sirven hasta las 2 de la tarde. ¿Le gustaría ordenar algo de nuestro menú regular?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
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

  private tryResolvePendingFast(
    customerText: string,
    norm: string,
    toolsExecuted: string[]
  ): { reply: string; clipKey?: string } | null {
    const p = this.pending
    if (!p) return null

    // Si el cliente rechaza explícitamente el ítem pendiente ("No", "Mejor no", "Never mind"), limpiar pending zombi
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
      if (EXTRA_DISH_ONLY_RE.test(customerText)) return null
      const iceNote = extractIceNote(customerText)
      const cleanedNoIce = norm
        .replace(/\b(?:poco|poquito|poquita|pocos|un\s+poco\s+de|no\s+mucho|menos|light|easy|little|less|sin|no|without|cero|zero|nada\s+de|extra|mucho|mas|more|aparte|on\s+the\s+side|al\s+lado)\s+(?:de\s+)?(?:hielo|ice)\b/gi, ' ')
        .replace(/\b(?:hielo|ice)\s+(?:poco|poquito|light|easy|aparte)\b/gi, ' ')
        .trim()
      if (MODIFIER_IN_REPLY_RE.test(cleanedNoIce) && !/\b(?:regular|normal|mediana?s?|medium|grande|large|chica?s?|small)\b/i.test(cleanedNoIce)) {
        return null
      }
      const wantsLg = /\b(?:grandes?|large|lg|32\s*oz)\b/i.test(cleanedNoIce)
      const wantsMed = /\b(?:mediana?s?|medium|med|22\s*oz|regular|normal|chica?s?|small)\b/i.test(cleanedNoIce)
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
          return { reply: `${ack}, ${spoken}. ${this.nextTailPrompt()}` }
        }
      }
      return null
    }

    // 0b) Respuesta de sabor de Agua Fresca ("horchata", "jamaica", "piña", "tamarindo") -> 0 ms!
    if (p.kind === 'drink_flavor') {
      if (EXTRA_DISH_ONLY_RE.test(customerText.replace(/\b(?:horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|aguas?\s+frescas?)\b/gi, ''))) {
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
                : null
      if (flavorHit) {
        const iceNote = appendNoteUnique(p.notes, extractIceNote(customerText))
        const wantsLg = /\b(?:grandes?|large|lg|32\s*oz)\b/i.test(norm)
        const wantsMed = /\b(?:mediana?s?|medium|med|22\s*oz|regular|normal)\b/i.test(norm)
        if (wantsLg !== wantsMed) {
          const targetName = `${wantsLg ? 'Large' : 'Medium'} ${flavorHit}`
          const out = applyKoreTool(
            this.order,
            this.menu,
            'add_item',
            { item_name: targetName, quantity: p.quantity || 1, notes: iceNote },
            this.buildToolOpts(`${targetName} ${wantsLg ? 'grande' : 'mediana'}`)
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
                quantity: p.quantity || 1,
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
              { item_name: targetName, quantity: p.quantity || 1, modifiers: p.modifiers || [], notes: p.notes || '' },
              this.buildToolOpts(`${targetName} ${chosenTier || ''}`.trim())
            )
            if (out.result.ok) {
              this.order = out.state
              this.pending = null
              if (chosenTier) this.recordTierPreferenceIfMeat(targetName)
              toolsExecuted.push(`add_item(${p.quantity || 1}x ${targetName})`)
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

    // 0d) Respuesta de tortilla ("maíz"/"corn" vs "harina"/"flour") -> 0 ms!
    if (p.kind === 'tortilla' && !EXTRA_ITEM_IN_REPLY_RE.test(customerText)) {
      const wantsCorn = /\b(?:maiz|corn)\b/i.test(norm)
      const wantsFlour = /\b(?:harina|flour)\b/i.test(norm)
      if (wantsCorn !== wantsFlour) {
        const mod = wantsCorn ? 'Corn Tortillas' : 'Flour Tortillas'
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
              this.buildToolOpts(`${p.rawDishName} ${customerText}`)
            )
        if (out.result.ok) {
          this.order = out.state
          this.pending = null
          toolsExecuted.push(`${p.lineId ? 'update_item' : 'add_item'}(${mod})`)
          const ack = this.nextAck(this.lang)
          const label =
            this.lang === 'en'
              ? wantsCorn
                ? 'corn tortillas'
                : 'flour tortillas'
              : wantsCorn
                ? 'tortillas de maíz'
                : 'tortillas de harina'
          return { reply: `${ack}, ${this.lang === 'en' ? 'with' : 'con'} ${label}. ${this.nextTailPrompt()}` }
        }
      }
      return null
    }

    // 0e) Respuesta de color de salsa ("verde"/"green", "roja"/"red", "las dos"/"both") -> 0 ms!
    if (p.kind === 'salsa_color' && !EXTRA_ITEM_IN_REPLY_RE.test(customerText)) {
      const wantsGreen = /\b(?:verde|green)\b/i.test(norm)
      const wantsRed = /\b(?:roja|red)\b/i.test(norm)
      const wantsBoth = /\b(?:las\s+dos|ambas|both|dos)\b/i.test(norm)
      const salsaMods = wantsBoth || (wantsGreen && wantsRed)
        ? ['Salsa Verde', 'Salsa Roja']
        : wantsGreen
          ? ['Salsa Verde']
          : wantsRed
            ? ['Salsa Roja']
            : []
      if (salsaMods.length > 0) {
        const targetLine =
          (p.lineId ? this.order.lines.find((l) => l.lineId === p.lineId) : undefined) ||
          [...this.order.lines].reverse().find((l) => l.needsSalsaChoice) ||
          this.order.lines[this.order.lines.length - 1]
        if (targetLine) {
          const out = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            { line_id: targetLine.lineId, add_modifiers: salsaMods },
            this.buildToolOpts(customerText)
          )
          if (out.result.ok) {
            this.order = out.state
            this.pending = null
            toolsExecuted.push(`update_item(${targetLine.lineId}:${salsaMods.join('+')})`)
            const ack = this.nextAck(this.lang)
            const salsaLabel =
              salsaMods.length === 2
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

      if (hasPositiveSuper !== hasPositiveRegular) {
        const chosenTier: 'super' | 'regular' = hasPositiveSuper ? 'super' : 'regular'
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
      /\b(?:cambia|cambiar|change|quita|quitar|remove|mejor|instead|en\s+vez|dije|no\s+dije|actually|never\s*mind|cancel|borra|elimina|otro\s+igual|same|make\s+that|hazlo|doordash|door\s+dash|uber\s*eats|grubhub|postmates|picking\s+up|recoger|driver|repartidor|delivery|order\s+for|vasos?\s+de\s+agua|cups?\s+of\s+water|water\s+cup|caf[eé]s?|coffees?|crema\s+y\s+az[uú]car|creamers?|sugars?|es\s+todo|ser[ií]a\s+todo|solamente|nada\s+m[aá]s|that'?s\s+(?:it|all)|nothing\s+else|all\s+set|mitad|half|separad[ao]s?|aparte|on\s+the\s+side|bolsa|orden\s+\d+|order\s+\d+|con\s+todo|with\s+everything|everything|dorad[ao]|tostad[ao]|well\s+done|aluminio|partid[ao]|cut\s+in|extra\s+meat|doble\s+carne|meat\s+only|pura\s+carne|puro\s+(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas)|plato|plate|nachos?|quesabirria|vampiro|alambre|desayuno|huevo|egg|chilaquiles|machaca|party\s+tray|charola|catering|combo|tambi[eé]n|also|plus|adem[aá]s|y\s+me\s+das?|and\s+give\s+me|y\s+quiero|and\s+i\s+want|agua\s+fresca)\b/i.test(
        customerText
      )
    ) {
      return null
    }
    if (BULK_CONTAINER_RE.test(customerText)) return null

    const iceNote = extractIceNote(customerText)
    const strippedForSingle = norm
      .replace(/^[¿¡.,!?\s]+/, '')
      .replace(/^(?:(?:hola|hi|hello|buenos\s+dias|buenas\s+tardes|buenas\s+noches|si|yes|yeah|ok|okay|y|and|eh|uh|um|ah|bueno|asi|este|pues|mira|mire|oiga|oye|entonces|well|so|a\s+ver)\s*[,!?¿¡]*\s*)+/i, '')
      .replace(/^(?:(?:me\s+(?:puede|puedes|podria|podrias|da|das|regala|regalas)\s*(?:dar|regalar)?|dame|quiero|quisiera|voy\s+a\s+querer|puedo\s+pedir|can\s+i\s+(?:get|have)|could\s+i\s+(?:get|have)|i(?:'d|'ll)\s+(?:like|have|take)|i\s+want|let\s+me\s+get|give\s+me)\s+)+/i, '')
      .replace(/^(?:otros?|otras?)\s+(?=\d+|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)/i, '')
      .replace(/\b(?:por\s+favor|please|gracias|thanks|thank\s+you)\b/gi, '')
      .replace(/\b(?:poco|poquito|poquita|pocos|un\s+poco\s+de|no\s+mucho|menos|light|easy|little|less|sin|no|without|cero|zero|nada\s+de|extra|mucho|mas|more|aparte|on\s+the\s+side|al\s+lado)\s+(?:de\s+)?(?:hielo|ice)\b/gi, ' ')
      .replace(/\b(?:hielo|ice)\s+(?:poco|poquito|light|easy|aparte)\b/gi, ' ')
      .replace(/[.,!?¿¡]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()

    if (!strippedForSingle || strippedForSingle.split(/\s+/).length > 13) return null

    // Extraer cantidad inicial (1..14; >= 15 siempre va a guardia high_qty vía LLM)
    let qty = 1
    let body = strippedForSingle
    const qtyLead = /^(\d+|un|una|uno|otro|otra|another|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten|a|an)\s+(.+)$/i.exec(body)
    if (qtyLead) {
      const rawQ = qtyLead[1].toLowerCase()
      const parsedQ =
        rawQ === 'a' || rawQ === 'an' || rawQ === 'otro' || rawQ === 'otra' || rawQ === 'another'
          ? 1
          : NUMBER_WORD_MAP[rawQ] ?? Number.parseInt(rawQ, 10)
      if (!Number.isFinite(parsedQ) || parsedQ <= 0 || parsedQ >= 15) return null
      qty = parsedQ
      body = qtyLead[2].trim()
    }

    const prefixSpoken = (spokenItem: string): string => {
      const ack = this.nextAck(this.lang)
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
      const out = applyKoreTool(
        this.order,
        this.menu,
        'add_item',
        { item_name: itemName, quantity: qty, modifiers: cleanMods, notes },
        this.buildToolOpts(optsText)
      )
      if (!out.result.ok) return null
      this.order = out.state
      if (recordTier) this.recordTierPreferenceIfMeat(itemName)
      toolsExecuted.push(`add_item:fast(${qty}x ${itemName})`)
      const addedLine = this.order.lines[this.order.lines.length - 1]
      const spoken = formatKoreSpokenOrderReadback(
        { ...this.order, lines: addedLine ? [addedLine] : [] },
        { lang: this.lang, includeTotal: false }
      ).itemsReadback
      return { reply: prefixSpoken(spoken) }
    }

    // 1) Champurrado sencillo (tamaño único)
    if (/^champurrados?$/i.test(body)) {
      return tryCommitFastItem('Champurrado', [], '', customerText)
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
            return tryCommitFastItem(baseName, mods, '', customerText)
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

  private guardItemArgs(rawItem: string, qty: number, modifiers: string[], lineId?: string): string | null {
    if (qty >= 15 && HIGH_QTY_DISH_RE.test(rawItem)) {
      this.pending = {
        kind: 'high_qty',
        rawDishName: rawItem,
        quantity: qty,
        lineId,
        modifiers,
        askedAtMs: Date.now(),
      }
      return this.lang === 'en'
        ? `Just to make sure, did you want ${qty} ${rawItem}?`
        : `Solo para confirmar, ¿dijo ${qty} o eran dos?`
    }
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
    args: Record<string, unknown>
  ): string {
    const code = String(errCode || '').trim().toLowerCase()
    const msgLower = String(errMessage || '').toLowerCase()

    // 1. Despacho EXACTO por error_code (siempre prioritario)
    switch (code) {
      case 'breakfast_closed':
      case 'breakfast_unavailable':
        return this.lang === 'en'
          ? 'Sorry, breakfast is served until 2:00 PM. Would you like something from our regular menu instead?'
          : 'Disculpe, los desayunos se sirven hasta las 2 de la tarde. ¿Le gustaría ordenar algo de nuestro menú regular?'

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
          quantity: Number(args.quantity ?? 1),
          modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
          notes: typeof args.notes === 'string' ? args.notes : '',
          tierAskCount: prevCount + 1,
          askedAtMs: Date.now(),
        }
        return this.lang === 'en' ? 'Would you like that Regular or Super?' : '¿Lo prefiere Regular o Super?'
      }

      case 'clarify_drink_size':
        this.pending = {
          kind: 'drink_size',
          rawDishName: rawItem,
          quantity: Number(args.quantity ?? 1),
          modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
          notes: typeof args.notes === 'string' ? args.notes : '',
          askedAtMs: Date.now(),
        }
        return this.lang === 'en' ? 'Medium or Large?' : '¿La prefiere mediana o grande?'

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
          return this.lang === 'en' ? 'Green or red salsa?' : '¿Salsa verde o salsa roja?'
        }
        if (msgLower.includes('tortilla') || msgLower.includes('corn') || msgLower.includes('flour')) {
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
          quantity: Number(args.quantity ?? 1),
          modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
          notes: typeof args.notes === 'string' ? args.notes : '',
          askedAtMs: Date.now(),
        }
        return this.lang === 'en' ? 'Which meat would you like?' : '¿De qué carne?'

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
    }

    // 2. Heurísticas secundarias solo cuando el error_code es genérico (ej. modifier_rules)
    const lowMsg = `${code} ${msgLower}`
    const lowItem = normalizeKoreText(rawItem)
    if (lowMsg.includes('breakfast') && (lowMsg.includes('2:00') || lowMsg.includes('closed') || lowMsg.includes('ended'))) {
      return this.lang === 'en'
        ? 'Sorry, breakfast is served until 2:00 PM. Would you like something from our regular menu instead?'
        : 'Disculpe, los desayunos se sirven hasta las 2 de la tarde. ¿Le gustaría ordenar algo de nuestro menú regular?'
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
      return this.lang === 'en' ? 'Which meat would you like?' : '¿De qué carne?'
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
      ? `ACLARACIÓN PENDIENTE ACTIVA: El cliente YA pidió "${this.pending.rawDishName}" (cantidad: ${this.pending.quantity}${this.pending.meat ? `, carne: ${this.pending.meat}` : ''}${this.pending.modifiers?.length ? `, mods previos: ${this.pending.modifiers.join(', ')}` : ''}) y solo le faltaba aclarar "${this.pending.kind}". Si el cliente responde ahora a esa aclaración (ej. "Super, sin crema y con tortilla dorada" o "No super, regular, y una horchata grande"), USA EL PLATILLO Y CARNE YA PEDIDOS ("${this.pending.rawDishName}") sin volver a preguntar la carne, e incluye TODOS los modificadores en modifiers[] y cualquier producto adicional en actions[]!`
      : 'Sin aclaración pendiente.'

    const ptClock = getPacificTimeContext()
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
      '- add_item: {"item_name": "SKU exacto del MENÚ OFICIAL", "quantity": number, "modifiers": string[], "notes": string} — OBLIGATORIO: toda exclusión/condimento/extra ("No Sour Cream", "No Cheese", "No Guacamole", "No Rice", "No Beans", "No Onions", "No Cilantro", "Salsa Verde", "Salsa Roja", "Guacamole", "Onions & Cilantro") SIEMPRE va dentro de modifiers[], NUNCA en notes!',
      '- add_items: {"items": [{"item_name": "...", "quantity": number, "modifiers": string[], "notes": string}]}',
      '- update_item: {"line_id": "L1", "quantity"?: number, "item_name"?: string, "add_modifiers"?: string[], "remove_modifiers"?: string[], "notes"?: string}',
      '- remove_item: {"line_id": "L1"}',
      '- register_driver_pickup: {"platform": "DoorDash|Uber Eats|Grubhub|Postmates|Other", "orders": [{"customer_name": string, "order_code"?: string}], "confirm_pickup"?: true} (SIEMPRE pasa `orders` como arreglo de objetos y manda al repartidor a Ventana 2!)',
      '- confirm_order: {} (SOLO cuando el cliente diga que ya terminó; SIEMPRE incluye confirm_order al cerrar!)',
      '',
      'REGLAS ESTRICTAS:',
      '1. IDIOMA: Mirror exacto del cliente ("es" o "en"). Nombres mexicanos del menú ("mulita de chorizo", "tacos de lengua") en frase en inglés siguen siendo "en".',
      '2. PROHIBIDO INVENTAR CARNE: Si piden Taco/Burrito/Quesadilla/Mulita/Torta/Sope/Plato/Nachos/Taco Plate sin decir carne (salvo Torta Cubana, Quesadilla Queso, Burrito Rice/Beans), NO agregues — pregunta qué carne quieren y llena clarify.kind="meat". En Taco Plate pasa item_name="Taco Plate" y modifiers=["3x Taco <Carne>"] (y JAMÁS preguntes maíz o harina!). Si dicen "un burrito más" y ya hay un burrito en CARRITO ACTUAL, pregunta si lo quieren de la misma carne.',
      '3. REGULAR vs SUPER (OPCIÓN 2 HÍBRIDA — CERO BUCLES Y CERO PREGUNTAS EN SIN CARNE): CERO preguntas Regular/Super en platillos SIN CARNE ("Burrito Rice/Beans", "Burrito Beans/Cheese", "Burrito Beans/Cheese/Rice" + "Sour Cream", "Burrito Vegetariano") ni en "quesadilla de solo queso" ("Quesadilla Queso") ni en "mulita de solo queso" ("Mulita Queso") ni en SKUs sin contraparte Super! En el 1.er Burrito/Quesadilla/Mulita CON CARNE sin especificar regular ni super, pregunta "¿Lo prefiere Regular o Super?" (máximo 1 vez). Si el cliente ya definió su tier en esta familia CON CARNE o enumera ingredientes específicos sin guacamole+crema juntos, agrega directo sin preguntar. Si el cliente pasa a otro platillo, SIEMPRE agrégalo sin bloquearlo.',
      '4. MODIFICACIONES, ANTI-DUPLICACIÓN Y CORRECCIONES: actions[] SOLO debe incluir los ítems NUEVOS de este último turno — JAMÁS vuelvas a agregar ítems que ya están en CARRITO ACTUAL! Si el cliente solo agrega condimentos/ubicación/hielo al platillo anterior (ej. "onions and cilantro inside, please" o "poco hielo"), USA SIEMPRE update_item sobre la última línea — JAMÁS add_item! Si dicen "Never mind the horchata, give me jamaica instead", usa remove_item + add_item. Si corrigen cantidades de una carne que aparece en varias líneas del carrito, consolida usando update_item + remove_item. Si dicen "Actually, never mind." aislado con carrito activo, NO canceles toda la orden.',
      '5. CANTIDAD >= 15 en burrito/torta/quesadilla/mulita/sope/taco plate/plato/nachos: NO agregues sin confirmar primero (clarify.kind="high_qty").',
      '6. CAFÉ (CERO DUPLICACIÓN): Si piden café sin especificar, pregunta "¿Lo prefiere Regular o de la Olla, y cuántas cremas y sobres de azúcar va a querer?". Si YA existe un Café en CARRITO ACTUAL y el cliente responde "regular", "de la olla" o "cuatro y cuatro al lado", usa SIEMPRE update_item — JAMÁS add_item!',
      '7. BEBIDAS Y CAJAS PARA LLEVAR: Usa nombres exactos con tamaño ("Medium Coke", "Medium Horchata", "Large Horchata", "Medium Jamaica", "Medium Piña", etc.). En aguas frescas/Sprite/Fanta/Lemonade/Iced Tea, "regular" equivale a Medium; en "Coca regular" SÍ pregunta "Mediana o Grande". Guarda preferencias de hielo ("Poco hielo", "Sin hielo") en notes. NUNCA menciones 16 oz, 22 oz, 32 oz ni 96 oz salvo que pregunten. CHAMPURRADO vaso es tamaño único; si piden "galón/caja/olla de champurrado", usa "Champurrado To-Go Box (96oz)" (JAMÁS "Gallon Agua Fresca"!). Para "galón/olla de café de olla", usa "Olla Café de olla". Si piden "vaso(s) de agua" / "cup of water", pregunta si prefieren botella de agua (Bottled Water) o vaso de agua — NO cobres botella sin confirmar.',
      '8. SALSA / CEBOLLA / CILANTRO: Ningún platillo los lleva adentro por defecto (van gratis aparte). Si piden "sobres de salsa verde/roja", agrégalos aparte ($0.00). Si piden salsa/cebolla/cilantro sin ubicación, pregunta "¿En su platillo o aparte?" (NUNCA digas "¿Adentro?" ni "puesto"). Chiles jalapeños simples = "Cebolla Asada"; "Pickled Jalapeños" solo en vinagre/curtidos.',
      '9. RECETAS 100%: Torta NO lleva crema (lleva mayonesa, frijol, aguacate, lechuga, tomate, queso fresco). Regular Burrito solo carne+arroz+frijol. NUNCA agregues "Jack Cheese" (+$1.99) como add-on en platillos que YA incluyen queso ("Burrito Beans/Cheese/Rice", "Burrito Beans/Cheese", "Super Burrito", "Quesadilla", "Mulita", "Super Nachos") salvo que pidan explícitamente "extra cheese/extra queso". Super Nachos llevan TOTOPOS / CHIPS (JAMÁS digas "papas" ni "fries"!). Sope no lleva lechuga por defecto (pero si la piden, gratis $0.00). NO vendemos Tripa.',
      '10. DESAYUNOS (>2:00 PM PT): Si el cliente pide huevos/desayuno cuando DESAYUNOS está CERRADO, responde breve "Disculpe, los desayunos se sirven hasta las 2 de la tarde. ¿Le gustaría ordenar algo de nuestro menú regular?" — NUNCA digas "regular o super" al rechazar un desayuno cerrado.',
      '11. EMPATÍA Y RUIDO EXTERNO (AMBULANCIAS / CLIENTA MOLESTA): Si el cliente suena molesto ("I already told you", "ya te dije", "are you listening"), discúlpate brevemente en 4 palabras, resume en 1 frase lo que YA anotaste en CARRITO ACTUAL y pide solo el dato puntual faltante. Si dice que no escuchó por ruido/sirena, responde breve: "Disculpe el ruido de afuera, ¿me lo repite por favor?".',
      '12. ESTILO FORMAL Y CIERRE: En español usa trato formal "usted" y NUNCA digas "Ok"/"Okay"/"Okey"/"Listo"/"Sale"/"Entendido" — usa "Muy bien,", "Perfecto,", "Claro,", "Con gusto," o "Anotado," + platillo + "¿Algo más?". En inglés: "Got it, ... Anything else?". CERO total en dólares salvo que el cliente pregunte cuánto es. Si terminó ("es todo", "solamente", "that\'s it"), incluye confirm_order.',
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
            maxOutputTokens: 750,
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
        const isTransientTransport = /fetch failed|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET/i.test(lastErrMsg)
        if (isTransientTransport && attempt === 0) {
          this.params.onLog?.(`[Brain] Transient transport error on attempt 1: ${lastErrMsg} -> retrying once`)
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
    const totalAddItemActions = flatActions.filter((a) => a.tool === 'add_item').length
    const prevTierAskCount = this.pending?.kind === 'tier' ? (this.pending.tierAskCount ?? 1) : 0
    const prevLineIds = new Set(this.order.lines.map((l) => l.lineId))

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

    const modifierOnlyTurn = this.order.lines.length > 0 && isModifierOnlyTurn(customerText)
    const turnIceNote = extractIceNote(customerText)
    const turnAskedSingleBulkChamp =
      BULK_CONTAINER_RE.test(customerText) && /\bchampurrados?\b/i.test(customerText) && !MULTI_BULK_RE.test(customerText)
    const turnAskedSingleBulkCafeOlla =
      BULK_CONTAINER_RE.test(customerText) && /\bcaf[eé]\s+de\s+olla\b/i.test(customerText) && !MULTI_BULK_RE.test(customerText)

    for (const rawAct of flatActions) {
      let toolName = rawAct.tool
      const rawArgs = (rawAct.args || {}) as Record<string, unknown>
      const args: Record<string, unknown> = { ...rawArgs }
      let actionOpts: KoreToolOptions = opts

      // Si el turno SOLO trae modificadores ("onions and cilantro inside, please.") y el LLM emitió add_item, convertir a update_item sobre la última línea (Orden #699!)
      if (toolName === 'add_item' && modifierOnlyTurn && this.order.lines.length > 0) {
        const lastLine = this.order.lines[this.order.lines.length - 1]
        const rescuedMods = extractExplicitModifiers(customerText).mods
        const mergedAddMods = mergeModifiersUnique(args.modifiers, rescuedMods)
        const placementNote =
          /\b(?:inside|adentro)\b/i.test(customerText)
            ? 'Inside'
            : /\b(?:on\s+the\s+side|aparte)\b/i.test(customerText)
              ? 'On the side'
              : ''
        toolName = 'update_item'
        args.line_id = lastLine.lineId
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

      // Normalización defensiva de register_driver_pickup (asegurar `orders: [{ customer_name, order_code }]`)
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
            const nameMatch =
              /\b(?:for|para|name\s+is|nombre(?:\s+es)?|a\s+nombre\s+de)\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+(?:\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ.]+)?)/i.exec(
                customerText
              )
            const codeMatch = /\b(?:code|c[oó]digo|order\s*#?|orden\s*#?)\s*([A-Z0-9]{3,10})\b/i.exec(customerText)
            if (nameMatch || codeMatch) {
              args.orders = [
                {
                  ...(nameMatch ? { customer_name: nameMatch[1].trim() } : {}),
                  ...(codeMatch ? { order_code: codeMatch[1].trim() } : {}),
                },
              ]
            }
          }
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
          // Preservar nota de hielo en bebidas frías (Orden #714)
          if (turnIceNote && COLD_DRINK_LINE_RE.test(itemNameStr) && totalAddItemActions <= 2) {
            args.notes = appendNoteUnique(args.notes, turnIceNote)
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

        // Rescate determinista de modificadores explícitos colocados en `notes` o en turno de 1 solo ítem
        const rescuedFromNotes = typeof args.notes === 'string' && args.notes.trim() ? extractExplicitModifiers(args.notes).mods : []
        const rescuedFromTurn = totalAddItemActions === 1 ? extractExplicitModifiers(customerText).mods : []
        const allRescued = [...rescuedFromNotes, ...rescuedFromTurn]
        if (allRescued.length > 0) {
          args.modifiers = mergeModifiersUnique(args.modifiers, allRescued)
        }

        // Inferir tier Regular/Super cuando el cliente enumera receta (#605/#609/#724), es sin carne, o hereda tier de familia CON CARNE (Opción 2)
        const rawItem = String(args.item_name || args.name || '')
        const modsNow = Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
        const inferred = inferBurritoTierFromRecipe(rawItem, modsNow, customerText, prevTierAskCount)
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
        } else {
          const fam = getTierFamily(rawItem)
          const inheritedTier = fam && !this.isMeatlessMenuItem(rawItem) ? this.sessionMeatTierByFamily.get(fam) : undefined
          const explicitlyStatedTier = /\b(?:super|supreme|suprem[ao]|regular|normal|sencill[ao])\b/i.test(`${rawItem} ${customerText}`)
          if (inheritedTier && !explicitlyStatedTier) {
            if (inheritedTier === 'super' && !/\bsuper\b/i.test(rawItem)) {
              args.item_name = `Super ${rawItem}`
            }
            actionOpts = this.buildToolOpts(`${customerText} ${inheritedTier}`)
          }
        }

        const finalItem = String(args.item_name || args.name || '')
        const qty = Number(args.quantity ?? 1)
        const rawMods = Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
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
      } else if (toolName === 'update_item') {
        if (typeof args.item_name === 'string') {
          args.item_name = normalizeDrinkItemName(args.item_name)
        }
        const rawItem = String(args.item_name || args.replace_item_name || '')
        const qty = Number(args.quantity ?? 1)
        const lineId = String(args.line_id || '')
        const existingLine = this.order.lines.find((l) => l.lineId === lineId)
        const targetCheckName = rawItem || existingLine?.name || ''
        if (Array.isArray(args.add_modifiers)) {
          args.add_modifiers = stripRedundantCheeseModifier(
            targetCheckName,
            args.add_modifiers.map(String),
            customerText,
            this.findMenuItem(targetCheckName)
          )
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
          firstFailedToolReply = this.buildSafeReplyFromToolError(errCode, errMsg, rawItem, args)
          if (this.pending) pendingCreatedInTurn = true
        }
      } else if (toolName === 'confirm_order') {
        shouldClose = true
        closeReason = 'order_confirmed'
        hadNonRemoveSuccess = true
        hadSuccessfulMutation = true
        confirmedReadbackReply = this.buildConsolidatedConfirmScript(askedTotal)
      } else if (toolName === 'cancel_order') {
        shouldClose = true
        closeReason = 'customer_cancelled'
        hadNonRemoveSuccess = true
        hadSuccessfulMutation = true
      } else if (toolName === 'remove_item') {
        hadRemoveSuccess = true
        if (!pendingCreatedInTurn) {
          this.pending = null
        }
      } else {
        hadNonRemoveSuccess = true
        hadSuccessfulMutation = true
        if (toolName === 'add_item') {
          const addedLine = this.order.lines[this.order.lines.length - 1]
          if (addedLine) this.recordTierPreferenceIfMeat(addedLine.name)
        }
        // No borrar un `this.pending` recién creado por otra acción fallida/guardia en este mismo turno
        if (!pendingCreatedInTurn) {
          this.pending = null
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
        this.pending = {
          kind: clarifyKind,
          rawDishName: clarifyItem,
          quantity: Number(parsed.clarify.quantity ?? 1),
          meat: parsed.clarify.meat,
          tier: parsed.clarify.tier,
          modifiers: parsed.clarify.modifiers,
          tierAskCount: clarifyKind === 'tier' ? prevTierAskCount + 1 : undefined,
          askedAtMs: Date.now(),
        }
      }
    }

    // ANTI-CONFIRMACIÓN FANTASMA + ACUSE DETERMINISTA CORTO (mata alucinaciones #728 Tacos Chorizo y #764 Champurrado!):
    const failureNote = guardOverrideReply || firstFailedToolReply
    const customerAskedQuestion = CUSTOMER_QUESTION_RE.test(customerText)
    const rawLlmReply = String(parsed.reply || '').trim()

    let reply = confirmedReadbackReply || ''
    if (!reply) {
      if (failureNote && !hadSuccessfulMutation) {
        reply = failureNote
      } else if (failureNote && hadSuccessfulMutation) {
        if (newlyAddedLines.length > 0) {
          // Construir la confirmación SOLO con las líneas realmente agregadas en este turno + la pregunta del ítem fallido
          const realAddedReadback = formatKoreSpokenOrderReadback(
            { ...this.order, lines: newlyAddedLines },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const ack = this.nextAck(this.lang)
          reply = `${ack}, ${realAddedReadback}. ${failureNote}`.trim()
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
          reply = alreadyAsksSameClarify
            ? strippedClosing
            : strippedClosing
              ? `${strippedClosing} ${failureNote}`.trim()
              : failureNote
        }
      } else if (
        hadSuccessfulMutation &&
        !shouldClose &&
        newlyAddedLines.length > 0 &&
        !customerAskedQuestion &&
        !this.pending
      ) {
        // ACUSE DETERMINISTA CORTO OBLIGATORIO basado al 100% en las líneas reales agregadas en este turno
        // (jamás dejar pasar upsells o preguntas alucinadas del LLM tras un add_item:ok limpio!)
        const realAddedReadback = formatKoreSpokenOrderReadback(
          { ...this.order, lines: newlyAddedLines },
          { lang: this.lang, includeTotal: false }
        ).itemsReadback
        const combinedSpoken = autoResolvedRegularPrefix
          ? `${autoResolvedRegularPrefix} ${this.lang === 'en' ? 'and' : 'y'} ${realAddedReadback}`
          : realAddedReadback
        reply = `${this.nextAck(this.lang)}, ${combinedSpoken}. ${this.nextTailPrompt()}`
      } else {
        reply = rawLlmReply
      }
    }

    // Cero lista de 11 carnes salvo que el cliente pregunte qué carnes hay (Orden #1012: 8 s -> 0.9 s clip RAM `ask_meat_es`):
    if (
      this.pending?.kind === 'meat' &&
      !hadSuccessfulMutation &&
      !customerAskedQuestion &&
      !shouldClose &&
      reply.length > 42
    ) {
      reply = this.lang === 'en' ? 'Which meat would you like?' : '¿De qué carne?'
    }

    // Cero sermones de 10 s por ruido ASR (`7:25:55` "8 pulgadas" -> "En Tacos Gavilan no vendemos por pulgadas..."):
    if (
      !hadSuccessfulMutation &&
      !this.pending &&
      !customerAskedQuestion &&
      !shouldClose &&
      ((flatActions.length === 0 && (reply.length > 115 || NOISE_SERMON_REPLY_RE.test(reply))) ||
        (hadToolFailure && /\b(?:pulgadas?|inches?|cent[ií]metros?)\b/i.test(customerText)))
    ) {
      reply = this.lang === 'en' ? REPEAT_NOISE_REPLY_EN : REPEAT_NOISE_REPLY_ES
    }

    // Seguimiento de confusión consecutiva para auto-handoff seguro a cajera (>= 3 turnos fallidos reales sin recuperación).
    // Jamás incrementar en saludos, esperas ("¿me da un minuto?"), cortesías ni fragmentos cortos de duda ("No es que", "Sí", "Ajá").
    const normTurnWords = normalizeKoreText(customerText).split(/\s+/).filter(Boolean)
    const isBenignOrShortNoise =
      BENIGN_NON_CONFUSION_TURN_RE.test(customerText) ||
      (normTurnWords.length <= 2 &&
        normTurnWords.join(' ').length <= 12 &&
        !EXTRA_DISH_ONLY_RE.test(customerText))
    const isUnrecoveredConfusion =
      !isBenignOrShortNoise &&
      ((!hadSuccessfulMutation && hadToolFailure && !this.pending && !guardOverrideReply) ||
        (!hadSuccessfulMutation && flatActions.length === 0 && !this.pending && !customerAskedQuestion && !shouldClose))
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
    if (usedFastPath && !handoff?.shouldHandoffToCashier && toolsExecuted.length > 0) {
      this.consecutiveFailureTurns = 0
    }
    const cleanReply = sanitizeKoreSpokenReply(rawReply, this.lang, {
      customerAskedOunces,
      customerAskedTotal,
      ackIndex: this.ackCounter++,
    })

    this.history.push({
      id: `k-${Date.now()}-${this.history.length}`,
      role: 'kore',
      text: cleanReply,
      final: true,
      at: new Date().toISOString(),
      lang: this.lang,
    })

    const totals = computeKoreTotals(this.order, this.taxRatePct)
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
