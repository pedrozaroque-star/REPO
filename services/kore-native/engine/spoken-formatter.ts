/**
 * @module services/kore-native/engine/spoken-formatter
 * @description Formateo de respuestas habladas, sanitización pre-TTS, coincidencia de clips precalentados
 *   (`PREWARMED_CLIPS`), reloj laboral `America/Los_Angeles` (`06:00 AM–05:59 AM PT`) y guion de confirmación consolidada.
 *
 * @businessRules
 * - `getPacificTimeContext` usa `getPacificBusinessDate(now)` (fix `HOL-DATEISO v1.5.9`) para alinear fecha y `Taco Tuesday`.
 * - `sanitizeKoreSpokenReply` impone trato formal (`usted`), marca `Tacos Gavilan`, USD y cero muletillas prohibidas.
 * - Módulo puro sin dependencias internas de otros módulos del motor (nivel 0 del DAG).
 *
 * @dataFlow
 * - Extraído de `order-brain.ts` (`v1.5.9` Parte B); re-exportado desde `order-brain.ts`.
 *
 * @notes
 * - `v1.6.25`: `canUseFastSendoff` incluye regla directa tacos (`1..15` piezas, sin `Taco Plate`) + `0..2` bebidas individuales; limpieza `con ni salsa` -> `sin salsa,` (`#b42c46ce`).
 * - `v1.6.0`: `canUseFastSendoff` ampliado a `<= 3` líneas / `<= 6` piezas limpias (`< $50`, cero splits via `expectedSubOrders` / `line.subOrder`).
 */

import { sanitizeCustomerStoreReferencesInText } from '../../../lib/customer-store-names'
import {
  computeKoreTotals,
  consolidateIdenticalOrderLines,
  formatKoreSpokenOrderReadback,
  formatKoreSpokenUsdEs,
  formatKoreUsd,
  isTacoTuesdayBusinessDayPt,
  KORE_SPEAK_TOTAL_AT_SPEAKER_POST,
  normalizeKoreText,
  type KoreOrderState,
} from '../../../lib/drive-thru-kore-order'
import { ANY_DRINK_LINE_RE, hasBulkDrinkContainer } from './asr-normalizer'
import type { KoreLang } from './types'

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

/** Top SKUs sencillos que usan acuse canónico ('Muy bien' / 'Got it') para multiplicar 4× el hit-rate del caché 1 ms RAM/NVMe. */
export const CANONICAL_ACK_TOP_SKU_RE =
  /^(?:champurrado|taco\s+(?:asada|pastor|pollo|cabeza)|mulita\s+asada|quesadilla\s+asada|burrito\s+asada|super\s+burrito\s+asada|torta\s+(?:asada|pollo)|super\s+nachos\s+asada|(?:medium|large)\s+(?:horchata|jamaica|coke))$/i

/** Rotación formal estricta en español (PROHIBIDO "Listo", "Listos", "Sale", "Entendido", "Ok"). */
export const SPANISH_ACKS = ['Muy bien', 'Perfecto', 'Claro', 'Con gusto', 'Anotado'] as const

export const ENGLISH_ACKS = ['Got it', 'Perfect', 'Sounds good', 'Sure thing'] as const

/** v1.6.24 (B19 / 36 sesiones + #397a07a4): concordancia estricta de género y número para Regular/Super. */
export function formatRegularOrSuperQuestion(dishName: string, qty: number, lang: KoreLang): string {
  const plural = qty > 1
  if (lang === 'en') {
    return plural ? 'Would you like those Regular or Super?' : 'Would you like that Regular or Super?'
  }
  const isFem = /\b(?:quesadillas?|mulitas?|tortas?)\b/i.test(dishName)
  if (plural) return isFem ? '¿Las prefiere Regular o Super?' : '¿Los prefiere Regular o Super?'
  return isFem ? '¿La prefiere Regular o Super?' : '¿Lo prefiere Regular o Super?'
}

/** v1.6.24 (B19 / #397a07a4 "cuatro tamarindos"): concordancia estricta de género y número para tamaño de bebida. */
export function formatDrinkSizeQuestion(drinkName: string, qty: number, lang: KoreLang, askedSmall = false): string {
  const plural = qty > 1
  if (lang === 'en') {
    if (askedSmall) {
      return plural
        ? 'Our smallest size is medium — would you like those medium or large?'
        : 'Our smallest size is medium — would you like medium or large?'
    }
    return plural ? 'Medium or large for those?' : 'Medium or Large?'
  }
  const isMasc = /\b(?:tamarindos?|refrescos?|caf[eé]s?|iced\s*teas?|tes?|jugos?)\b/i.test(drinkName)
  const core = plural
    ? isMasc
      ? '¿Los prefiere medianos o grandes?'
      : '¿Las prefiere medianas o grandes?'
    : isMasc
      ? '¿Lo prefiere mediano o grande?'
      : '¿La prefiere mediana o grande?'
  if (askedSmall) {
    return `La más chica que manejamos es mediana — ${core.charAt(0).toLowerCase() + core.slice(1)}`
  }
  return core
}

/** v1.6.24 (24.3 / B20 + #bf8dae35): limpia fugas ES/EN, typos TTS y pre-anuncio redundante "mediana. ¿Mediana o grande?". */
export function sanitizeSpokenReadbackLeaks(text: string, lang: KoreLang): string {
  let out = text.replace(/\bsuper\s+burri+to\b/gi, 'super burrito')
  if (lang === 'es') {
    out = out
      .replace(/\bcon\s+On\s+the\s+side\b/gi, 'aparte')
      .replace(/\bOn\s+the\s+side\b/gi, 'aparte')
      .replace(/\bWith\s+beans\b/gi, 'con frijoles')
      .replace(/\bPlain\s+and\s+or\s+anything\b/gi, 'sencillo')
      .replace(/\band\s+or\s+anything\b/gi, '')
      // #bf8dae35: quitar "mediana" anunciado antes de preguntar "¿Mediana o grande?"
      .replace(
        /((?:un[ao]?|dos|tres|cuatro|\d+)\s+(?:aguas?\s+de\s+)?(?:horchata|jamaica|tamarindo|pi[ñn]a|coca|sprite|fanta|limonada)s?)\s+median[ao]s?([.!,]\s*¿(?:la|lo|las|los|mediana?|medianos?)\s*(?:prefiere\s+)?median)/gi,
        '$1$2'
      )
      .replace(
        /((?:un[ao]?|dos|tres|cuatro|\d+)\s+(?:aguas?\s+de\s+)?(?:horchata|jamaica|tamarindo|pi[ñn]a|coca|sprite|fanta|limonada)s?)\s+median[ao]s?([.!,]\s*¿?\s*mediana\s+o\s+grande)/gi,
        '$1$2'
      )
      // v1.6.25/v1.6.26 (#b42c46ce, #84b76826, #060b3d5f): limpieza genérica de "con ni <ingrediente>", "con X y ni X" y "y ni X sin Y ni X"
      .replace(
        /\bcon\s+(salsa|crema|tomate|jitomate|cebolla|cilantro|queso|lechuga|mayonesa|guacamole|frijol(?:es)?|arroz|chile|jalape[ñn]o)\s+y\s+ni\s+\1(?=\s+sin\b)/gi,
        'sin $1,'
      )
      .replace(
        /\bcon\s+(salsa|crema|tomate|jitomate|cebolla|cilantro|queso|lechuga|mayonesa|guacamole|frijol(?:es)?|arroz|chile|jalape[ñn]o)\s+y\s+ni\s+\1\b/gi,
        'sin $1'
      )
      .replace(
        /\bcon\s+ni\s+(salsa|crema|tomate|jitomate|cebolla|cilantro|queso|lechuga|mayonesa|guacamole|frijol(?:es)?|arroz|chile|jalape[ñn]o)(?=\s+sin\b)/gi,
        'sin $1,'
      )
      .replace(
        /\bcon\s+ni\s+(salsa|crema|tomate|jitomate|cebolla|cilantro|queso|lechuga|mayonesa|guacamole|frijol(?:es)?|arroz|chile|jalape[ñn]o)\b/gi,
        'sin $1'
      )
      .replace(
        /\s+y\s+ni\s+(salsa|crema|tomate|jitomate|cebolla|cilantro|queso|lechuga|mayonesa|guacamole|frijol(?:es)?|arroz|chile|jalape[ñn]o)(?=\s+sin\b[^.!?,]*\bni\s+\1\b)/gi,
        ''
      )
      .replace(
        /\s+y\s+ni\s+(salsa|crema|tomate|jitomate|cebolla|cilantro|queso|lechuga|mayonesa|guacamole|frijol(?:es)?|arroz|chile|jalape[ñn]o)(?=\s+sin\b)/gi,
        ' sin $1,'
      )
      .replace(
        /\(\s*ni\s+(salsa|crema|tomate|jitomate|cebolla|cilantro|queso|lechuga|mayonesa|guacamole|frijol(?:es)?|arroz|chile|jalape[ñn]o)\s*\)/gi,
        '(sin $1)'
      )
      .replace(/\by\s+ni\s+salsa\b/gi, 'ni salsa')
  } else {
    out = out
      .replace(/\bwithout\s+onion\s+or\s+tomate\b/gi, 'without onion or tomato')
      .replace(/\btomate\b/gi, 'tomato')
      .replace(/\bPlain\s+and\s+or\s+anything\b/gi, 'plain')
      // v1.6.28 (#b79b361d): jamás leer notas huérfanas como "with or cream"
      .replace(/\s+\b(?:with|con)\s+(?:or|and)\s+(?:sour\s+)?(?:cream|cheese|salsa|guac(?:amole)?)\b/gi, '')
  }
  return out.replace(/\s{2,}/g, ' ').trim()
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

export function getPacificTimeContext(now = new Date()): {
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

  // v1.6.24 (24.3 / B20 + #bf8dae35): eliminar fugas ES/EN y pre-anuncio redundante "mediana. ¿Mediana o grande?"
  text = sanitizeSpokenReadbackLeaks(text, lang)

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
    .replace(
      /\b(?:con|with)\s+Sin\s+condimentos\s*\(plain\)/gi,
      lang === 'en' ? 'plain' : 'sin condimentos'
    )
    .replace(
      /\b(?:con|with)\s+Plain\b/gi,
      lang === 'en' ? 'plain' : 'sin condimentos'
    )

  return text
    .replace(/\bcon\s+con\b/gi, 'con')
    .replace(/\bsin\s+sin\b/gi, 'sin')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/\.{2,}/g, '.')
    .trim()
}

/**
 * Construye el guion hablado de confirmación consolidada para `KoreOrderBrain`,
 * anclado siempre al reloj de inicio de sesión (`sessionNow`) y a `Taco Tuesday`.
 */
export function buildConsolidatedConfirmScriptPure(params: {
  order: KoreOrderState
  taxRatePct: number
  lang: KoreLang
  askedTotal: boolean
  sessionNow: Date
  turnStartLineIds: Set<string>
  hadCorrectionOrEditInSession: boolean
  hadConfusionOrRepeatInSession: boolean
  sessionErrorOrCorrectionCount?: number
  activeSplitOrderIndex: 1 | 2 | 3 | 4 | null
  lastKoreReply?: string
}): { order: KoreOrderState; script: string } {
  const order = consolidateIdenticalOrderLines(params.order)
  const addedInThisTurn = order.lines.some((l) => !params.turnStartLineIds.has(l.lineId))
  const totalPieces = order.lines.reduce((s, l) => s + l.quantity, 0)
  const hasModsOrNotes = order.lines.some(
    (l) => l.modifiers.length > 0 || Boolean((l.notes || '').trim())
  )
  const totalsNow = computeKoreTotals(order, params.taxRatePct, {
    applyTacoTuesday: true,
    now: params.sessionNow,
  })
  const shouldSpeakTotal = KORE_SPEAK_TOTAL_AT_SPEAKER_POST || params.askedTotal
  const hasMultiSubOrders =
    params.activeSplitOrderIndex !== null ||
    (order.expectedSubOrders ?? 1) >= 2 ||
    order.lines.some((l) => (l.subOrder ?? 1) >= 2)
  const hasDessertLine = order.lines.some((l) => /\b(?:flan|cheesecake)\b/i.test(l.name))
  // v1.6.25 (regla directa Carlos): tacos regulares (1..15 piezas, sin Taco Plate) + 0, 1 o 2 bebidas individuales (no cajas/ollas/galones) pasan sin repetir orden.
  let isTacosAndUpToTwoDrinks = order.lines.length >= 1
  let tacoPieces = 0
  let drinkPieces = 0
  for (const l of order.lines) {
    const lineName = String(l.name || '').trim()
    const isRegularTaco = /^taco\b/i.test(lineName) && !/^taco\s+plate\b/i.test(lineName)
    const isSingleDrink = ANY_DRINK_LINE_RE.test(lineName) && !hasBulkDrinkContainer(lineName)
    if (isRegularTaco) {
      tacoPieces += Math.max(1, l.quantity || 1)
    } else if (isSingleDrink) {
      drinkPieces += Math.max(1, l.quantity || 1)
    } else {
      isTacosAndUpToTwoDrinks = false
      break
    }
  }
  const matchesTacosFastRule = isTacosAndUpToTwoDrinks && tacoPieces >= 1 && tacoPieces <= 15 && drinkPieces <= 2
  // v1.6.27 (#88b4ba99): si es 1 sola línea y Kora acaba de leer exactamente ese mismo ítem en el turno anterior,
  // no repetirlo de nuevo aunque tenga modificaciones/notas o un update_item recién hecho.
  const lastKoreNorm = normalizeKoreText(params.lastKoreReply || '')
  const singleLineReadbackNorm =
    order.lines.length === 1
      ? normalizeKoreText(
          formatKoreSpokenOrderReadback(order, { lang: params.lang, includeTotal: false }).itemsReadback
        )
      : ''
  const justReadExactSingleLine =
    order.lines.length === 1 &&
    Boolean(singleLineReadbackNorm) &&
    lastKoreNorm.includes(singleLineReadbackNorm)
  // v1.6.24 (24.2 / B18) + v1.6.25 (tacos + <=2 bebidas) + v1.6.27 (1 línea recién leída).
  const qualifiesSizeForFastSendoff =
    matchesTacosFastRule ||
    (order.lines.length >= 1 && order.lines.length <= 2 && totalPieces <= 5 && totalsNow.subtotalCents < 2500)
  const canUseFastSendoff =
    order.sessionKind !== 'driver_pickup' &&
    !addedInThisTurn &&
    !hasDessertLine &&
    !params.hadConfusionOrRepeatInSession &&
    (params.sessionErrorOrCorrectionCount ?? 0) < 2 &&
    !hasMultiSubOrders &&
    (justReadExactSingleLine ||
      (qualifiesSizeForFastSendoff && !hasModsOrNotes && !params.hadCorrectionOrEditInSession))

  if (canUseFastSendoff) {
    if (shouldSpeakTotal) {
      const amtEs = formatKoreSpokenUsdEs(totalsNow.totalCents)
      const amtEn = formatKoreUsd(totalsNow.totalCents)
      const script =
        params.lang === 'en'
          ? `All set! Your total with tax is ${amtEn}. Thank you so much, please pull forward to the window!`
          : `¡Perfecto! Su total con impuesto es de ${amtEs}. ¡Muchas gracias, pase a la ventanilla por favor!`
      return { order, script }
    }
    const script =
      params.lang === 'en'
        ? 'All set, thank you so much, please pull forward to the window!'
        : '¡Perfecto, muchas gracias, pase a la ventanilla por favor!'
    return { order, script }
  }

  const readback = formatKoreSpokenOrderReadback(order, {
    lang: params.lang,
    taxRatePct: params.taxRatePct,
    includeTotal: shouldSpeakTotal,
    fastSendoff: true,
    applyTacoTuesday: true,
    now: params.sessionNow,
  })
  if (!shouldSpeakTotal && order.lines.length >= 5 && readback.fullConfirmScript.length > 220) {
    const compactItems = formatKoreSpokenOrderReadback(
      { ...order, lines: order.lines.map((l) => ({ ...l, modifiers: [], notes: '' })) },
      { lang: params.lang, includeTotal: false }
    ).itemsReadback
    const shortScript =
      params.lang === 'en'
        ? `Perfect! I have ${compactItems}. Please pull forward to the window!`
        : `¡Perfecto! Tengo ${compactItems}. ¡Pase a la ventanilla por favor!`
    if (shortScript.length < readback.fullConfirmScript.length) {
      return { order, script: shortScript }
    }
  }
  return { order, script: readback.fullConfirmScript }
}
