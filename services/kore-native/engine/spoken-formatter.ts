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
 * - `v1.7.0` (`Contract CB-1`, `§C.4` + `#172` `"20 oz. Salsa"` fix):
 *   * Exporta `getCanonicalCourtesyCondimentRank` y ordena establemente los condimentos de cortesía al final de cada
 *     sub-orden en orden canónico (`1: cebolla asada/chiles -> 2: frijolitos/frijol de la olla -> 3: salsa -> 4: limones/otros`).
 *   * Erradica 100 % de fugas POS en TTS (`Cortesía`/`Courtesy`, `()`, `(16oz)/(24oz)/(32oz)/(96oz)/(128oz)` y `"20 oz. Salsa"`
 *     sin recortar prosa explicativa como `"La mediana es de 24 onzas y la grande es de 32 onzas"`, `EXTRA |`, `con EXTRA`,
 *     `beans/cheese/rice`, `Side Order Beans/Rice`, `"1 Beans"`/`"1 Rice"` -> `"1 side of beans"`/`"1 side of rice"`,
 *     `Salsa aparte por defecto`, `271W`, `Papelito`, `Preparados`, `Queso on the chips`, `aparte aparte`, `pedido de Other`
 *     y normalización a ventanilla única `"la ventanilla"` / `"the window"` en `#6 LA Central`).
 *   * Elimina el borrado destructivo de `modifiers`/`notes` en órdenes de `>= 5` líneas dentro de `buildConsolidatedConfirmScriptPure`.
 * - `v1.7.3` (`2026-12-31`, WAV `0a5d905d` + Smart Readback `<= 3` líneas limpias): traduce `"en otro plato"` / `"en un plato"` sueltos en voz inglesa (`"on a separate plate"` / `"on one plate"`), incluye `no chili`/`no chile`/`sin chile` en notas simples y amplía `canUseFastSendoff` a `<= 3` líneas / `<= 6` piezas (`< $25`, consistente con el JSDoc de `order-brain.ts`).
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
  if (/^¿lo\s+prefiere\s+regular\s+o\s+super\??$/i.test(r)) return 'ask_tier_es'
  if (/^¿la\s+prefiere\s+regular\s+o\s+super\??$/i.test(r)) return 'ask_tier_f_es'
  if (/^¿los\s+prefiere\s+regular\s+o\s+super\??$/i.test(r)) return 'ask_tier_plural_es'
  if (/^¿las\s+prefiere\s+regular\s+o\s+super\??$/i.test(r)) return 'ask_tier_plural_f_es'
  if (/^would\s+you\s+like\s+(?:that|it)\s+regular\s+or\s+super\??$/i.test(r)) return 'ask_tier_en'
  if (/^would\s+you\s+like\s+those\s+regular\s+or\s+super\??$/i.test(r)) return 'ask_tier_plural_en'
  if (/^(?:claro\s*,?\s*|con\s+gusto\s*,?\s*)?¿de\s+qu[eé]\s+carne(?:\s+le\s+gustar[ií]a)?(?:\s*,?\s*por\s+favor)?\??$/i.test(r))
    return 'ask_meat_es'
  if (/^(?:sure\s*,?\s*|of\s+course\s*,?\s*)?which\s+meat(?:\s+would\s+you\s+like)?\??$/i.test(r)) return 'ask_meat_en'
  if (/^¿la\s+prefiere\s+mediana\s+o\s+grande\??$/i.test(r)) return 'ask_size_es'
  if (/^¿lo\s+prefiere\s+mediano\s+o\s+grande\??$/i.test(r)) return 'ask_size_m_es'
  if (/^¿las\s+prefiere\s+medianas\s+o\s+grandes\??$/i.test(r)) return 'ask_size_plural_f_es'
  if (/^¿los\s+prefiere\s+medianos\s+o\s+grandes\??$/i.test(r)) return 'ask_size_plural_m_es'
  if (/^medium\s+or\s+large\??$/i.test(r)) return 'ask_size_en'
  if (/^medium\s+or\s+large\s+for\s+those\??$/i.test(r)) return 'ask_size_plural_en'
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
  if (/^¿?podr[ií]a\s+acercarse\s+un\s+poco\s+m[aá]s\s+a\s+la\s+pantalla\s*,\s*por\s+favor\??\s+no\s+logro\s+escucharle\s+bien\.?$/i.test(r))
    return 'repeat_pull_screen_es'
  if (/^could\s+you\s+please\s+pull\s+a\s+little\s+closer\s+to\s+the\s+screen\??\s+i'?m\s+having\s+trouble\s+hearing\s+you\s+clearly\.?$/i.test(r))
    return 'repeat_pull_screen_en'
  if (/^¡?perfecto\s*,\s*muchas\s+gracias\s*,\s*pase\s+a\s+la\s+ventanilla\s+por\s+favor!?$/i.test(r)) return 'fast_sendoff_es'
  if (/^all\s+set\s*,\s*thank\s+you\s+so\s+much\s*,\s*please\s+pull\s+forward\s+to\s+the\s+window!?$/i.test(r)) return 'fast_sendoff_en'
  if (/^¿?viene\s+a\s+recoger\s+una\s+orden\s+de\s+doordash\s*,\s*uber\s+eats\s+o\s+grubhub\??$/i.test(r)) return 'ask_driver_platform_es'
  if (/^are\s+you\s+picking\s+up\s+a\s+delivery\s+order\s+for\s+doordash\s*,\s*uber\s+eats\s*,\s*or\s+grubhub\??$/i.test(r)) return 'ask_driver_platform_en'
  return undefined
}

/** Top SKUs sencillos que usan acuse canónico ('Muy bien' / 'Got it') para multiplicar 4× el hit-rate del caché 1 ms RAM/NVMe. */
export const CANONICAL_ACK_TOP_SKU_RE =
  /^(?:champurrado|taco\s+(?:asada|pastor|pollo|cabeza)|mulita\s+asada|quesadilla\s+asada|burrito\s+asada|super\s+burrito\s+asada|torta\s+(?:asada|pollo)|super\s+nachos\s+asada|(?:medium|large)\s+(?:horchata|jamaica|coke))$/i

/** Rotación formal estricta en español (PROHIBIDO "Listo", "Listos", "Sale", "Entendido", "Ok"). */
export const SPANISH_ACKS = ['Muy bien', 'Perfecto', 'Claro', 'Con gusto', 'Anotado'] as const

export const ENGLISH_ACKS = ['Got it', 'Perfect', 'Sounds good', 'Sure thing'] as const

export const SPANISH_FEM_DISH_RE = /\b(?:quesadillas?|mulitas?|tortas?|cajas?|orden(?:es)?|botell(?:a|ita)s?|charolas?|porci[oó]n(?:es)?)\b/i
export const SPANISH_MASC_DRINK_RE = /\b(?:tamarindos?|refrescos?|caf[eé]s?|iced\s*teas?|tes?|jugos?|champurrados?)\b/i

export function isSpanishFeminineDish(dishName: string): boolean {
  return SPANISH_FEM_DISH_RE.test(String(dishName || ''))
}

export function isSpanishFeminineDrink(drinkName: string): boolean {
  return !SPANISH_MASC_DRINK_RE.test(String(drinkName || ''))
}

export function pickTierClipKey(dishName: string, qty: number, lang: KoreLang): string {
  const plural = qty > 1
  if (lang === 'en') return plural ? 'ask_tier_plural_en' : 'ask_tier_en'
  const isFem = isSpanishFeminineDish(dishName)
  if (plural) return isFem ? 'ask_tier_plural_f_es' : 'ask_tier_plural_es'
  return isFem ? 'ask_tier_f_es' : 'ask_tier_es'
}

export function pickDrinkSizeClipKey(drinkName: string, qty: number, lang: KoreLang): string {
  const plural = qty > 1
  if (lang === 'en') return plural ? 'ask_size_plural_en' : 'ask_size_en'
  const isFem = isSpanishFeminineDrink(drinkName)
  if (plural) return isFem ? 'ask_size_plural_f_es' : 'ask_size_plural_m_es'
  return isFem ? 'ask_size_es' : 'ask_size_m_es'
}

/**
 * Rango canónico de condimentos independientes de cortesía al final de cada sub-orden (`Contract CB-1` / `§C.4`):
 * `1`: Cebolla Asada / Chiles -> `2`: Frijol de la Olla (`frijolitos`) -> `3`: Salsa Verde / Roja -> `4`: Limones / Otros.
 * Devuelve `0` para todos los platillos principales, bebidas, postres y acompañamientos con costo.
 */
export function getCanonicalCourtesyCondimentRank(lineName: string): number {
  const raw = String(lineName || '').trim()
  if (!raw) return 0
  const low = raw.toLowerCase()
  // Excluir envases grandes pagados de salsa ("8 oz. Salsa", "20 oz. Salsa", "32 oz. Salsa")
  if (/\b\d+\s*(?:oz\.?|onzas?)\s*salsa\b/i.test(low)) return 0
  if (
    /\b(?:ceboll(?:a|ita)s?\s+asadas?|grilled\s+onions?|chiles?\s+(?:asados?|toreados?|jalape[ñn]os?)|pickled\s+jalape[ñn]os?|jalape[ñn]os?\s+en\s+vinagre)\b/i.test(
      low
    )
  ) {
    return 1
  }
  if (
    /\b(?:frijol(?:es|itos)?\s+(?:de\s+la\s+olla|d\/l\/o)|(?:whole\s+)?pot\s+beans)\b/i.test(low) ||
    /^frijolitos\b/i.test(low)
  ) {
    return 2
  }
  if (/\b(?:salsa\s+(?:verde|roja|habanero|picante)|green\s+salsa|red\s+salsa)\b/i.test(low)) {
    return 3
  }
  if (
    /^(?:limones?|limes?|onions?\s*(?:&|and)\s*cilantro|cebolla\s+y\s+cilantro|r[aá]banos?|radishes|zanahorias?|carrots?)(?:\s*\((?:cortes[ií]a|courtesy)\))?$/i.test(
      low
    ) ||
    /^(?:lechuga(?:\s+aparte)?|water\s+cup|ice\s+cup)\s*\((?:cortes[ií]a|courtesy)\)$/i.test(low)
  ) {
    return 4
  }
  return 0
}

/** Ordena establemente los condimentos de cortesía (`1..4`) al final de cada sub-orden sin alterar platillos ni bebidas (`0`). */
export function sortCourtesyCondimentsCanonical<T extends { name: string; subOrder?: number | null }>(
  lines: readonly T[]
): T[] {
  if (lines.length <= 1) return [...lines]
  const buckets = new Map<number, Array<{ line: T; idx: number; rank: number }>>()
  const subOrderSeq: number[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const sub = Number(line.subOrder ?? 1) || 1
    let bucket = buckets.get(sub)
    if (!bucket) {
      bucket = []
      buckets.set(sub, bucket)
      subOrderSeq.push(sub)
    }
    bucket.push({ line, idx: i, rank: getCanonicalCourtesyCondimentRank(line.name) })
  }
  const out: T[] = []
  for (const sub of subOrderSeq) {
    const bucket = buckets.get(sub)!
    const mainItems = bucket.filter((x) => x.rank === 0)
    const courtesyItems = bucket
      .filter((x) => x.rank > 0)
      .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
    for (const item of mainItems) out.push(item.line)
    for (const item of courtesyItems) out.push(item.line)
  }
  return out
}

/**
 * Normaliza artículos y números singulares en español antes de TTS para evitar que Gemini pronuncie
 * `"1 quesadilla"` / `"1 mulita"` / `"1 Horchata"` / `"1 Jamaica"` / `"1 torta"` / `"1 orden"` como masculino `"un ..."`.
 */
export function normalizeSpanishFeminineArticles(text: string): string {
  return text
    .replace(
      /\b(?:1|un|uno)\s+((?:super\s+)?(?:quesadilla|mulita|torta|horchata|jamaica|limonada|lemonade|coca|sprite|fanta|sangr[ií]a|soda|bebida|botella|orden|caja|charola|ensalada))\b/gi,
      'una $1'
    )
    .replace(/\b1\s+(agua(?:\s+(?:de\s+pi[ñn]a|fresca|embotellada))?)\b/gi, 'un $1')
}

/** v1.6.45 (131428): localiza SKUs `<Familia> <Carne>` a inglés natural (`Burrito Pollo` -> `chicken burrito`). */
export function localizeDishNameEn(rawDishName: string): string {
  const clean = String(rawDishName || '').trim()
  const m = /^(super\s+)?(burrito|quesadilla|mulita|torta|sope|taco|plato)\s+(.+)$/i.exec(clean)
  if (!m) return clean.toLowerCase()
  const prefix = m[1] ? 'super ' : ''
  const famRaw = m[2].toLowerCase()
  const fam = famRaw === 'plato' ? 'plate' : famRaw
  const meatLow = m[3].trim().toLowerCase()
  const meatMap: Record<string, string> = {
    pollo: 'chicken',
    queso: 'cheese',
    'frijol': 'bean',
    'frijoles': 'bean',
    vegetariano: 'veggie',
    'carne asada': 'asada',
  }
  const meatEn = meatMap[meatLow] || meatLow
  return `${prefix}${meatEn} ${fam}`.trim()
}

/** v1.6.24 (B19 / 36 sesiones + #397a07a4): concordancia estricta de género y número para Regular/Super. */
export function formatRegularOrSuperQuestion(dishName: string, qty: number, lang: KoreLang): string {
  const plural = qty > 1
  if (lang === 'en') {
    return plural ? 'Would you like those Regular or Super?' : 'Would you like that Regular or Super?'
  }
  const isFem = isSpanishFeminineDish(dishName)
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
  const isMasc = !isSpanishFeminineDrink(drinkName)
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

function verbalizeSlashAndBareSideSkus(text: string, lang: KoreLang): string {
  const isEn = lang === 'en'
  let out = text
    // Reparar "1. Salsa" / "2 . Salsa" dejado por recorte de "20 oz. Salsa" (#172 "una alcachofa")
    .replace(/\b(\d+)\s*\.\s+(Salsas?)\b/gi, '$1 $2')
    // SKUs completos de Burritos con diagonales ("Burrito Beans/Cheese/Rice", "Burrito Rice/Beans", "Burrito Beans/Cheese")
    .replace(
      /\bBurritos?\s+(?:Beans\s*(?:\/|\s+slash\s+)\s*Cheese\s*(?:\/|\s+slash\s+)\s*Rice|Beans\s*(?:\/|\s+slash\s+)\s*Rice\s*(?:\/|\s+slash\s+)\s*Cheese|Rice\s*(?:\/|\s+slash\s+)\s*Beans\s*(?:\/|\s+slash\s+)\s*Cheese)\b/gi,
      (m) =>
        isEn
          ? /^burritos\b/i.test(m)
            ? 'beans, rice, and cheese burritos'
            : 'beans, rice, and cheese burrito'
          : /^burritos\b/i.test(m)
            ? 'burritos de frijol, arroz y queso'
            : 'burrito de frijol, arroz y queso'
    )
    .replace(
      /\bBurritos?\s+(?:Rice\s*(?:\/|\s+slash\s+)\s*Beans|Beans\s*(?:\/|\s+slash\s+)\s*Rice)\b/gi,
      (m) =>
        isEn
          ? /^burritos\b/i.test(m)
            ? 'rice and beans burritos'
            : 'rice and beans burrito'
          : /^burritos\b/i.test(m)
            ? 'burritos de arroz y frijoles'
            : 'burrito de arroz y frijoles'
    )
    .replace(/\bBurritos?\s+Beans\s*(?:\/|\s+slash\s+)\s*Cheese\b/gi, (m) =>
      isEn
        ? /^burritos\b/i.test(m)
          ? 'bean and cheese burritos'
          : 'bean and cheese burrito'
        : /^burritos\b/i.test(m)
          ? 'burritos de frijol con queso'
          : 'burrito de frijol con queso'
    )
    // "1 Side Order Beans/Rice" / "2 Side Order Beans/Rice"
    .replace(
      /\b(\d+|one|two|three|four|five|six|un[ao]?|dos|tres|cuatro|cinco|seis)\s+Side\s+Orders?\s+(?:Beans\s*(?:\/|\s+slash\s+)\s*Rice|Rice\s*(?:\/|\s+slash\s+)\s*Beans)\b/gi,
      (_m, qty: string) => {
        const isSing = /^(?:1|one|un[ao]?)$/i.test(qty)
        return isEn
          ? `${qty} ${isSing ? 'side' : 'sides'} of rice and beans`
          : `${qty} ${isSing ? 'orden' : 'órdenes'} de arroz y frijoles`
      }
    )
    .replace(
      /\bSide\s+Orders?\s+(?:Beans\s*(?:\/|\s+slash\s+)\s*Rice|Rice\s*(?:\/|\s+slash\s+)\s*Beans)\b/gi,
      isEn ? 'side of rice and beans' : 'orden de arroz y frijoles'
    )
    // Combinaciones restantes con diagonal o "slash"
    .replace(
      /\b(?:beans\s*(?:\/|\s+slash\s+)\s*cheese\s*(?:\/|\s+slash\s+)\s*rice|beans\s*(?:\/|\s+slash\s+)\s*rice\s*(?:\/|\s+slash\s+)\s*cheese|rice\s*(?:\/|\s+slash\s+)\s*beans\s*(?:\/|\s+slash\s+)\s*cheese)\b/gi,
      isEn ? 'beans, rice, and cheese' : 'frijol, arroz y queso'
    )
    .replace(
      /\b(?:beans\s*(?:\/|\s+slash\s+)\s*rice|rice\s*(?:\/|\s+slash\s+)\s*beans)\b/gi,
      isEn ? 'rice and beans' : 'arroz y frijoles'
    )
    .replace(/\bbeans\s*(?:\/|\s+slash\s+)\s*cheese\b/gi, isEn ? 'bean and cheese' : 'frijol y queso')
    .replace(
      /\b(?:frijol(?:es)?\s*(?:\/|\s+slash\s+)\s*arroz|arroz\s*(?:\/|\s+slash\s+)\s*frijol(?:es)?)\b/gi,
      'arroz y frijoles'
    )
    .replace(/\bfrijol(?:es)?\s*(?:\/|\s+slash\s+)\s*queso\b/gi, 'frijol y queso')
    // Bare "1 Beans" / "2 Beans" / "1 Rice" / "2 Rice" -> "1 side of beans" / "1 orden de frijoles" (evita "1 Vienna" en TTS)
    .replace(
      /(?<!\b(?:no|without|sin|extra|more|light|easy|poco|pocos)\s+)\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten|un[ao]?|dos|tres|cuatro|cinco|seis)\s+(?:Side\s+)?(Beans|Rice)\b(?:\s+on\s+the\s+side)?(?!\s+(?:and\s+(?:cheese|rice|beans)|or\s+(?:rice|beans|cheese)|&|\/|burritos?|tacos?|quesadillas?|mulitas?|tortas?|sopes?|plates?|bowls?|inside|adentro)\b)/gi,
      (_m, qty: string, item: string) => {
        const isSing = /^(?:1|one|un[ao]?)$/i.test(qty)
        const isBeans = /^beans$/i.test(item)
        if (isEn) {
          return `${qty} ${isSing ? 'side' : 'sides'} of ${isBeans ? 'beans' : 'rice'}`
        }
        return `${qty} ${isSing ? 'orden' : 'órdenes'} de ${isBeans ? 'frijoles' : 'arroz'}`
      }
    )
  return out
}

/** v1.6.24 + v1.7.0 (§C.4): limpia 100 % de fugas POS, Cortesía/Courtesy, EXTRA |, SKUs con diagonal, paréntesis vacíos y ventanilla única. */
export function sanitizeSpokenReadbackLeaks(text: string, lang: KoreLang): string {
  const isEn = lang === 'en'
  let out = verbalizeSlashAndBareSideSkus(String(text || ''), lang)
    .replace(/\bsuper\s+burri+to\b/gi, 'super burrito')
    .replace(/\b(un|unos|el|los|otro|otros)\s+burritas?\b/gi, (_m, art: string) =>
      /s$/i.test(art) ? `${art} burritos` : `${art} burrito`
    )
    .replace(/\bburritas\b/gi, 'mulitas')
    .replace(/\bburrita\b/gi, 'mulita')
    .replace(/\bcon\s+le\s+partid([oa]s?)\b/gi, 'partid$1')
    .replace(/\ble\s+partid([oa]s?)\b/gi, 'partid$1')
    // Etiquetas internas de POS / cocina
    .replace(/\bpapelitos?\b/gi, isEn ? 'lettuce' : 'lechuga')
    .replace(/\bqueso\s+on\s+the\s+chips\b/gi, isEn ? 'cheese on top' : 'queso encima')
    .replace(/,\s*([^,;.!?]+?)\s+(?:y|and)\s+salsa\s+aparte\s+por\s+defecto\b/gi, isEn ? ', and $1' : ' y $1')
    .replace(/\s*(?:,\s*|\s+(?:y|and|con|with)\s+)salsa\s+aparte\s+por\s+defecto\b/gi, '')
    .replace(/\bsalsa\s+aparte\s+por\s+defecto\b\s*(?:,\s*|\s+(?:y|and)\s+)?/gi, '')
    .replace(/\s*(?:,|;|\b(?:y|and|con|with)\b)?\s*\b(?:271w|taco\s+separator)\b/gi, '')
    .replace(/\s*\b(?:y|and)\s+Preparad[oa]s?\b/gi, '')
    .replace(/\b(?:con|with)\s+Preparad[oa]s?\b/gi, isEn ? 'with everything' : 'con todo')
    .replace(/\(\s*Preparad[oa]s?\s*\)/gi, isEn ? 'with everything' : 'con todo')
    .replace(/\bPreparad[oa]s?\s*,\s*/gi, '')
    .replace(/\s+\bPreparad[oa]s?\b(?=\s*(?:[,.;!?]|$))/gi, isEn ? ' with everything' : ' con todo')
    // Pipe-notes "EXTRA | Solo cebolla" y tokens crudos EXTRA / Cortesía / Courtesy / ()
    .replace(/\b(?:con|with)\s+(?:EXTRA|Cortes[ií]a|Courtesy)\s*\|\s*/gi, isEn ? 'with ' : 'con ')
    .replace(/\b(?:EXTRA|Cortes[ií]a|Courtesy)\s*\|\s*/gi, '')
    .replace(/,?\s*\b(?:and|y)\s+Aparte\s*,\s*EXTRA\b/gi, isEn ? ' on the side' : ' aparte')
    .replace(/\bAparte\s*,\s*EXTRA\b/gi, isEn ? 'on the side' : 'aparte')
    .replace(/\s*(?:,\s*)?\b(?:con|with|and|y)\s+EXTRA\b/g, '')
    .replace(/\s*,\s*EXTRA\b/g, '')
    .replace(/\bEXTRA\b(?=\s*(?:[,.;!?)]|$))/g, '')
    .replace(/\s+\b(?:con|with)\s+extra(?=\s*(?:[,.;!?)]|$))/gi, '')
    .replace(/\buna\s+de\s+cortes[ií]a\b/gi, isEn ? 'a complimentary water cup' : 'un vaso de agua sin costo')
    .replace(/\bambos\s+de\s+cortes[ií]a\b/gi, isEn ? 'both at no extra charge' : 'ambos sin costo')
    .replace(/\s*\(\s*(?:cortes[ií]a|courtesy)\s*\)/gi, '')
    .replace(/\s*,?\s*\b(?:con|with|of|and|y)\s+(?:cortes[ií]a|courtesy)\b/gi, '')
    .replace(/\b(?:cortes[ií]a|courtesy)\s*[:|\-]\s*/gi, '')
    .replace(/(?<!\b(?:como|de|por|es|son|viene[n]?)\s)\s+\b(?:Cortes[ií]a|Courtesy)\b/g, '')
    .replace(/^\s*(?:cortes[ií]a|courtesy)\s+/gi, '')
    .replace(/\s*\(\s*\d+\s*(?:oz\.?|onzas?|ounces?)\s*\)/gi, '')
    .replace(/\s*\(\s*\)/g, '')
    // Plataforma pickup "Other" y normalización de ventanilla única (#6 LA Central)
    .replace(/\b(pedidos?|[oó]rdenes?|orden)\s+de\s+Other\b/gi, '$1 en línea')
    .replace(/\b(orders?)\s+(?:for|from|on|by)\s+Other\b/gi, (_m, w: string) =>
      /s$/i.test(w) ? 'online pickup orders' : 'online pickup order'
    )
    .replace(/\bOther\s+pickup(?:\s+(orders?))?\b/gi, (_m, w: string | undefined) =>
      w ? `online pickup ${w}` : 'online pickup'
    )
    .replace(/\b(nuestra|su|esta|esa)\s+(?:primera|segunda|1\.?ª|2\.?ª)\s+ventan(?:a|illa)\b/gi, '$1 ventanilla')
    .replace(/\b(?:la\s+)?(?:primera|segunda|1\.?ª|2\.?ª)\s+ventan(?:a|illa)\b/gi, 'la ventanilla')
    .replace(/\b(nuestra|su|esta|esa)\s+ventan(?:a|illa)\s*(?:#\s*[12]|n[uú]mero\s*[12]|\b[12]\b|\b(?:uno|dos)\b)/gi, '$1 ventanilla')
    .replace(/\b(?:la\s+)?ventan(?:a|illa)\s*(?:#\s*[12]|n[uú]mero\s*[12]|\b[12]\b|\b(?:uno|dos)\b)/gi, 'la ventanilla')
    .replace(/\b(nuestra|su|esta|esa)\s+la\s+ventanilla\b/gi, '$1 ventanilla')
    .replace(/\bla\s+la\s+ventanilla\b/gi, 'la ventanilla')
    .replace(/\b(our|your|this|that)\s+(?:first|second|next|1st|2nd)\s+(?:drive[-\s]*thru\s+)?window\b/gi, '$1 window')
    .replace(/\b(?:the\s+)?(?:first|second|next|1st|2nd)\s+(?:drive[-\s]*thru\s+)?window\b/gi, 'the window')
    .replace(/\b(our|your|this|that)\s+window\s*(?:#\s*[12]|number\s*[12]|\b[12]\b|\b(?:one|two)\b)/gi, '$1 window')
    .replace(/\b(?:the\s+)?window\s*(?:#\s*[12]|number\s*[12]|\b[12]\b|\b(?:one|two)\b)/gi, 'the window')
    .replace(/\b(our|your|this|that)\s+the\s+window\b/gi, '$1 window')
    .replace(/\bthe\s+the\s+window\b/gi, 'the window')
    .replace(/\b(?:con|with)\s+Solo\b(?=\s*[.;,!?]|$)/gi, isEn ? 'plain' : 'sin condimentos')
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
      .replace(/\bcon\s+Solo\s+(cebolla|cilantro)\b/gi, (_m, ing: string) => `con solo ${ing.toLowerCase()}`)
      .replace(/\bcon\s+Light\s+on\s+the\s+beans\b/gi, 'con pocos frijoles')
      .replace(/\bcon\s+Light\s+on\s+the\s+rice\b/gi, 'con poco arroz')
      .replace(/\by\s+ni\s+salsa\b/gi, 'ni salsa')
  } else {
    out = out
      .replace(/\bwith\s+Solo\s+cebolla\b/gi, 'with onions only')
      .replace(/\bwith\s+Solo\s+cilantro\b/gi, 'with cilantro only')
      .replace(/\bSolo\s+cebolla\b/gi, 'onions only')
      .replace(/\bSolo\s+cilantro\b/gi, 'cilantro only')
      .replace(/\bwith\s+on\s+the\s+side\b/gi, 'on the side')
      .replace(/\bwith\s+aparte\b/gi, 'on the side')
      .replace(/\bwithout\s+onion\s+or\s+tomate\b/gi, 'without onion or tomato')
      .replace(/\btomate\b/gi, 'tomato')
      .replace(/\bPlain\s+and\s+or\s+anything\b/gi, 'plain')
      // v1.6.28 (#b79b361d): jamás leer notas huérfanas como "with or cream"
      .replace(/\s+\b(?:with|con)\s+(?:or|and)\s+(?:sour\s+)?(?:cream|cheese|salsa|guac(?:amole)?)\b/gi, '')
  }
  return out
    .replace(/\bcon\s+con\s+todo\b/gi, 'con todo')
    .replace(/\bwith\s+with\s+everything\b/gi, 'with everything')
    .replace(/\baparte(?:\s*,?\s*aparte)+\b/gi, 'aparte')
    .replace(/\bon\s+the\s+side(?:\s*,?\s*on\s+the\s+side)+\b/gi, 'on the side')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim()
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
  hour: number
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
    hour: hour24,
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
/**
 * v1.7.6 (63fc0c53 11:47 AM "Buenas noches" & 1639feb1 11:13 AM "Buenas tardes"):
 * Candado físico determinista de saludo por hora real de California (`America/Los_Angeles`).
 * - Mañana (`05:00–11:59 PT`): únicamente `"Buenos días"` / `"Good morning"`.
 * - Tarde (`12:00–18:59 PT`): únicamente `"Buenas tardes"` / `"Good afternoon"`.
 * - Noche (`19:00–04:59 PT`): únicamente `"Buenas noches"` / `"Good evening"`.
 */
export function clampSpokenTimeOfDayGreeting(rawText: string, now: Date = new Date()): string {
  const text = String(rawText || '')
  if (!text || !/\b(?:buenos\s+d[ií]as|buenas\s+(?:tardes|noches)|good\s+(?:morning|afternoon|evening|night))\b/i.test(text)) {
    return text
  }
  const { hour } = getPacificTimeContext(now)
  const period: 'morning' | 'afternoon' | 'night' =
    hour >= 5 && hour < 12 ? 'morning' : hour >= 12 && hour < 19 ? 'afternoon' : 'night'
  const targetEs =
    period === 'morning' ? 'buenos días' : period === 'afternoon' ? 'buenas tardes' : 'buenas noches'
  const targetEn =
    period === 'morning' ? 'good morning' : period === 'afternoon' ? 'good afternoon' : 'good evening'
  const preserveCase = (matched: string, replacementLower: string): string => {
    const first = matched.trim()[0]
    if (first && first === first.toUpperCase() && first !== first.toLowerCase()) {
      return replacementLower[0].toUpperCase() + replacementLower.slice(1)
    }
    return replacementLower
  }
  return text
    .replace(/\b(?:buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches)\b/gi, (m) => preserveCase(m, targetEs))
    .replace(/\bgood\s+(?:morning|afternoon|evening|night)\b/gi, (m) => preserveCase(m, targetEn))
}

export function sanitizeKoreSpokenReply(
  rawText: string,
  lang: KoreLang,
  opts: { customerAskedOunces?: boolean; customerAskedTotal?: boolean; ackIndex?: number; now?: Date } = {}
): string {
  let text = String(rawText || '').trim()
  if (!text) return ''
  const hadOriginalText = true

  text = clampSpokenTimeOfDayGreeting(text, opts.now)
  text = text.replace(/Tacos\s+El\s+Gavil[aá]n/gi, 'Tacos Gavilan')
  text = sanitizeCustomerStoreReferencesInText(text, lang)
  // v1.6.31 (#945): PROHIBIDO hablar de "al carbón" / "charcoal" / "charbroiled" — Tacos Gavilan cocina a la plancha.
  text = text
    .replace(/\b(?:asados?\s+)?al\s+carb[oó]n\b/gi, '')
    .replace(/\ba\s+las\s+brasas\b/gi, '')
    .replace(/\b(?:charcoal[\s-]*grilled|char[\s-]*broiled|charbroiled|over\s+charcoal|charcoal)\b/gi, '')
  text = text.replace(/\bpapelitos?\b/gi, lang === 'en' ? 'lettuce' : 'lechuga')
  text = text.replace(/\bautoservicio\b/gi, 'Drive-Thru')
  text = text.replace(/\bpesos\b/gi, lang === 'en' ? 'dollars' : 'dólares')
  // v1.6.52 (16:21:03 PT): jamás pronunciar "2.29 centavos" / "$2.29 centavos" -> "2 dólares con 29 centavos"
  text = text
    .replace(/\$?\b(\d+)[.,](\d{2})\s+centavos?\b/gi, (_m, dStr: string, cStr: string) => {
      const d = Number.parseInt(dStr, 10)
      const c = Number.parseInt(cStr, 10)
      if (!Number.isFinite(d) || !Number.isFinite(c)) return _m
      const dUnit = d === 1 ? 'dólar' : 'dólares'
      return c === 0 ? `${d} ${dUnit}` : `${d} ${dUnit} con ${c} ${c === 1 ? 'centavo' : 'centavos'}`
    })
    .replace(/\$?\b(\d+)\.(\d{2})\s+cents?\b/gi, (_m, dStr: string, cStr: string) => {
      const d = Number.parseInt(dStr, 10)
      const c = Number.parseInt(cStr, 10)
      if (!Number.isFinite(d) || !Number.isFinite(c)) return _m
      const dUnit = d === 1 ? 'dollar' : 'dollars'
      return c === 0 ? `${d} ${dUnit}` : `${d} ${dUnit} and ${c} ${c === 1 ? 'cent' : 'cents'}`
    })

  // Eliminar sufijos SKU de onzas ("(32oz)", "(24oz)", "1 champurrado de 16 onzas", "20 oz. Salsa")
  // SIN tocar prosa explicativa de tamaños ("La mediana es de 24 onzas y la grande es de 32 onzas") ni dejar ". Salsa"
  text = text.replace(/\s*\(\s*\d+\s*(?:oz\.?|onzas?|ounces?)\s*\)/gi, '').replace(/\s*\(\s*\)/g, '')
  if (!opts.customerAskedOunces) {
    text = text
      .replace(
        /(\b(?:champurrados?|caf[eé]s?(?:\s+de\s+(?:la\s+)?olla)?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|aguas?(?:\s+de\s+pi[ñn]a|\s+frescas?)?|cocas?(?:\s+de\s+dieta|\s+zero)?|cokes?|diet\s+cokes?|coke\s+zeros?|sprites?|fantas?|limonadas?|lemonades?|iced\s+teas?|sodas?|refrescos?|salsas?|cajas?(?:\s+de\s+champurrado)?|ollas?(?:\s+de\s+champurrado)?))\s+de\s+(?:8|12|16|20|22|24|32|96|128|192)\s*(?:oz\.?|onzas?|ounces?)(?![a-záéíóúñ])/gi,
        '$1'
      )
      .replace(
        /(?<!\b(?:es|son|era|eran|trae[sn]?|tiene[sn]?|viene[sn]?|is|are|was|were|holds?|of|de)\s+)\b(?:8|12|16|20|22|24|32|96|128|192)\s*(?:oz\.?|onzas?|ounces?)\.?\s+(?=(?:champurrados?|caf[eé]s?|coffees?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|salsas?|drinks?|waters?|aguas?|boxes?)\b)/gi,
        ''
      )
      .replace(/\b(\d+)\s*\.\s+(Salsas?)\b/gi, '$1 $2')
  }

  // v1.6.24 (24.3 / B20 + #bf8dae35): eliminar fugas ES/EN y pre-anuncio redundante "mediana. ¿Mediana o grande?"
  text = sanitizeSpokenReadbackLeaks(text, lang)

  // En español, prohibido decir Ok/Okay/Okey/Oc/Listo/Listos/Sale/Entendido al inicio de frase (trato formal estricto)
  // y asegurar concordancia femenina en singular ("una quesadilla", "una mulita", "una Horchata", "una torta", etc.)
  if (lang === 'es') {
    text = normalizeSpanishFeminineArticles(text)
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
      /\b(?:(?:con|with)\s+)?en\s+otro\s+plato\b/gi,
      lang === 'en' ? 'on a separate plate' : 'en otro plato'
    )
    .replace(
      /\b(?:(?:con|with)\s+)?en\s+un\s+plato\b/gi,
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
    .replace(/\bwith\s+on\s+top\b/gi, 'with everything on top')
    .replace(/\bwith\s+on\s+the\s+side\b/gi, 'with everything on the side')
    .replace(/\bcon\s+encima\b/gi, 'con todo encima')
    .replace(/\bcon\s+aparte\b/gi, 'con todo aparte')
    .replace(/\b(?:con|with)\s+Cortes[ií]a\b/gi, '')
    .replace(/\s*\((?:cortes[ií]a|courtesy)\)/gi, '')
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
  recentKoreReplies?: string[]
}): { order: KoreOrderState; script: string } {
  const consolidatedOrder = consolidateIdenticalOrderLines(params.order)
  const order: KoreOrderState = {
    ...consolidatedOrder,
    lines: sortCourtesyCondimentsCanonical(consolidatedOrder.lines),
  }
  const addedInThisTurn = order.lines.some((l) => !params.turnStartLineIds.has(l.lineId))
  const totalPieces = order.lines.reduce((s, l) => s + l.quantity, 0)
  const hasModsOrNotes = order.lines.some(
    (l) => l.modifiers.length > 0 || Boolean((l.notes || '').trim())
  )
  // v1.6.31 (#977, 2615246b, d9a43bbf, 99441f64):
  // - Notas de hielo en bebidas ("Sin hielo", "Poco hielo", "Light Ice", "Extra Ice") nunca fuerzan readback completo.
  // - Modificadores/notas simples en comida (ej. "No Tomato", "Salsa Verde") también saltan readback SI Kora ya leyó esa
  //   línea en los últimos turnos de la sesión (`recentKoreReplies`), preservando el readback cuando aún no se leyó (`v1625`).
  const DRINK_ICE_NOTE_RE =
    /^(?:sin\s+hielo|poco\s+hielo|extra\s+hielo|no\s+ice|light\s+ice|extra\s+ice)$/i
  const SIMPLE_MOD_OR_NOTE_RE =
    /^(?:no\s+(?:tomato|onion|onions|lettuce|mayo|mayonnaise|sour\s+cream|cream|cheese|beans|rice|cilantro|guacamole|avocado|jalapenos?|chili|chile|ice)|sin\s+(?:tomate|cebolla|lechuga|mayonesa|crema|queso|frijoles?|arroz|cilantro|guacamole|aguacate|jalapenos?|chile|hielo)|poco\s+hielo|light\s+ice|extra\s+ice|extra\s+hielo|salsa\s+(?:verde|roja|adentro|inside)|(?:green|red)\s+salsa(?:\s+inside)?|inside|adentro|plain|corn\s+tortillas?|flour\s+tortillas?|tortillas?\s+de\s+(?:maiz|harina)|queso\s+on\s+the\s+chips)$/i
  const hasOnlyDrinkIceNotes = order.lines.every((l) => {
    if (l.modifiers.length > 0) return false
    const noteParts = String(l.notes || '')
      .split(/[;|,]/)
      .map((s) => normalizeKoreText(s))
      .filter(Boolean)
    if (noteParts.length === 0) return true
    const isDrink = ANY_DRINK_LINE_RE.test(String(l.name || '').trim())
    return isDrink && noteParts.every((p) => DRINK_ICE_NOTE_RE.test(p))
  })
  const hasOnlySimpleModsAndNotes = order.lines.every((l) => {
    const modsOk =
      l.modifiers.length <= 2 &&
      l.modifiers.every((m) => SIMPLE_MOD_OR_NOTE_RE.test(normalizeKoreText(m.name || '')))
    const noteParts = String(l.notes || '')
      .split(/[;|,]/)
      .map((s) => normalizeKoreText(s))
      .filter(Boolean)
    const notesOk =
      noteParts.length <= 2 && noteParts.every((p) => SIMPLE_MOD_OR_NOTE_RE.test(p))
    return modsOk && notesOk
  })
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
  let isAllSingleDrinks = order.lines.length >= 1
  let tacoPieces = 0
  let drinkPieces = 0
  for (const l of order.lines) {
    const lineName = String(l.name || '').trim()
    const isRegularTaco = /^taco\b/i.test(lineName) && !/^taco\s+plate\b/i.test(lineName)
    const isSingleDrink = ANY_DRINK_LINE_RE.test(lineName) && !hasBulkDrinkContainer(lineName)
    if (!isSingleDrink) {
      isAllSingleDrinks = false
    }
    if (isRegularTaco) {
      tacoPieces += Math.max(1, l.quantity || 1)
    } else if (isSingleDrink) {
      drinkPieces += Math.max(1, l.quantity || 1)
    } else {
      isTacosAndUpToTwoDrinks = false
    }
  }
  const matchesTacosFastRule = isTacosAndUpToTwoDrinks && tacoPieces >= 1 && tacoPieces <= 15 && drinkPieces <= 2
  const matchesSimpleDrinksOnlyRule =
    isAllSingleDrinks && order.lines.length <= 2 && totalPieces <= 8 && totalsNow.subtotalCents < 2500
  // v1.6.27 (#88b4ba99) + v1.6.31 (2615246b, 99441f64): si Kora ya leyó exactamente las líneas con mods
  // en los turnos recientes de esta sesión sin que cambiara el carrito, no volver a leerlas al cerrar.
  const candidateKoreReplies =
    params.recentKoreReplies && params.recentKoreReplies.length > 0
      ? params.recentKoreReplies
      : params.lastKoreReply
        ? [params.lastKoreReply]
        : []
  const normalizedCandidateReplies = candidateKoreReplies.map((r) => normalizeKoreText(r))
  const singleLineReadbackNorm =
    order.lines.length === 1
      ? normalizeKoreText(
          formatKoreSpokenOrderReadback(order, { lang: params.lang, includeTotal: false }).itemsReadback
        )
      : ''
  const justReadExactSingleLine =
    order.lines.length === 1 &&
    Boolean(singleLineReadbackNorm) &&
    normalizedCandidateReplies.some((r) => r.includes(singleLineReadbackNorm))
  const modifiedLines = order.lines.filter((l) => l.modifiers.length > 0 || Boolean((l.notes || '').trim()))
  const allSimpleModifiedLinesAlreadyRead =
    hasOnlySimpleModsAndNotes &&
    modifiedLines.length > 0 &&
    normalizedCandidateReplies.length > 0 &&
    modifiedLines.every((l) => {
      const lineSpoken = normalizeKoreText(
        formatKoreSpokenOrderReadback({ ...order, lines: [l] }, { lang: params.lang, includeTotal: false }).itemsReadback
      )
      return Boolean(lineSpoken) && normalizedCandidateReplies.some((r) => r.includes(lineSpoken))
    })
  // v1.6.24 (24.2 / B18) + v1.6.25 (tacos + <=2 bebidas) + v1.6.27 (1 línea recién leída) + v1.6.31 (hielo en bebida, puras bebidas y mods ya leídos).
  const qualifiesSizeForFastSendoff =
    matchesTacosFastRule ||
    matchesSimpleDrinksOnlyRule ||
    (order.lines.length >= 1 && order.lines.length <= 3 && totalPieces <= 6 && totalsNow.subtotalCents < 2500)
  const canUseFastSendoff =
    order.sessionKind !== 'driver_pickup' &&
    !addedInThisTurn &&
    !hasDessertLine &&
    !params.hadConfusionOrRepeatInSession &&
    (params.sessionErrorOrCorrectionCount ?? 0) < 2 &&
    !hasMultiSubOrders &&
    (justReadExactSingleLine ||
      (qualifiesSizeForFastSendoff &&
        (!hasModsOrNotes || hasOnlyDrinkIceNotes || allSimpleModifiedLinesAlreadyRead) &&
        (!params.hadCorrectionOrEditInSession ||
          (order.lines.length <= 2 && allSimpleModifiedLinesAlreadyRead && (params.sessionErrorOrCorrectionCount ?? 0) === 0))))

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

  const DEFAULT_REDUNDANT_CONFIRM_FILLER_RE =
    /^(?:condimentos?\s+y\s+salsa\s+aparte|condiments?\s+and\s+salsa\s+on\s+the\s+side|salsa\s+aparte\s+por\s+defecto|preparad[oa]s?|cortes[ií]a|courtesy|extra|para\s+llevar|to\s+go)$/i

  const readback = formatKoreSpokenOrderReadback(order, {
    lang: params.lang,
    taxRatePct: params.taxRatePct,
    includeTotal: shouldSpeakTotal,
    fastSendoff: true,
    applyTacoTuesday: true,
    now: params.sessionNow,
  })
  if (!shouldSpeakTotal && order.lines.length >= 5 && readback.fullConfirmScript.length > 220) {
    // v1.7.0 (§C.4 #2): JAMÁS borrar modifiers/notes en órdenes >= 5 líneas; solo omitir rellenos por defecto redundantes ($0)
    // preservando 100 % de exclusiones, alergias, mitades 50/50, hielo, ubicación, tortillas y extras pagados.
    const conciseLines = order.lines.map((l) => {
      const keptModifiers = (l.modifiers || []).filter((m) => {
        const modPrice = Number((m as { priceCents?: number; price?: number }).priceCents ?? (m.price || 0) * 100)
        if (modPrice > 0) return true
        return !DEFAULT_REDUNDANT_CONFIRM_FILLER_RE.test(String(m.name || '').trim())
      })
      const rawNote = String(l.notes || '').trim()
      const keptNote = rawNote
        ? rawNote
            .split(/\s*[;|]\s*/)
            .map((seg) => seg.trim())
            .filter((seg) => seg.length > 0 && !DEFAULT_REDUNDANT_CONFIRM_FILLER_RE.test(seg))
            .join('; ')
        : ''
      return { ...l, modifiers: keptModifiers, notes: keptNote }
    })
    const compactItems = formatKoreSpokenOrderReadback(
      { ...order, lines: conciseLines },
      { lang: params.lang, includeTotal: false }
    ).itemsReadback
    const shortScriptRaw =
      params.lang === 'en'
        ? `Perfect! I have ${compactItems}. Please pull forward to the window!`
        : `¡Perfecto! Tengo ${compactItems}. ¡Pase a la ventanilla por favor!`
    const shortScript = sanitizeKoreSpokenReply(shortScriptRaw, params.lang, {
      customerAskedTotal: shouldSpeakTotal,
    })
    const fullSanitized = sanitizeKoreSpokenReply(readback.fullConfirmScript, params.lang, {
      customerAskedTotal: shouldSpeakTotal,
    })
    return { order, script: shortScript.length <= fullSanitized.length ? shortScript : fullSanitized }
  }
  return {
    order,
    script: sanitizeKoreSpokenReply(readback.fullConfirmScript, params.lang, {
      customerAskedTotal: shouldSpeakTotal,
    }),
  }
}
