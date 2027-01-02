/**
 * @module services/kore-native/engine/modifier-extractor
 * @description Extracción determinista de modificadores, notas de hielo, cantidades por platillo,
 *   carnes canónicas, reglas de queso redundante y mapeo de bebidas para `TEG-KoreNative` (Tacos Gavilan).
 *
 * @businessRules
 * - `Regular vs Super`: `getTierFamily` e `inferBurritoTierFromRecipe` protegen SKUs sin carne o sin contraparte Super.
 * - `extractExplicitQuantityNearDish` acota cantidades por platillo (`#816`).
 * - `stripRedundantCheeseModifier` evita cobrar `Jack Cheese` extra en platillos que ya incluyen queso.
 * - Depende únicamente de `asr-normalizer.ts` (`ANY_DRINK_LINE_RE`) dentro del motor nativo.
 *
 * @dataFlow
 * - Extraído de `order-brain.ts` (`v1.5.9` Parte B); importado por `pending-resolver.ts`, `fast-paths.ts` y `order-brain.ts`.
 *
 * @notes
 * - Refactor puro y verbatim; cero cambios de reglas de negocio.
 * - `v1.6.38` (2026-12-27, `P1-4` `#243`): `"poco arroz"` / `"poquito arroz"` / `"light rice"` / `"easy rice"` / `"menos arroz"`
 *   extrae `'Poco arroz'` (nota `$0.00`) antes de evaluar `'No Rice'` y jamás se mapea a `[No Rice]`.
 * - `v1.7.0` (`§D.1–§D.4`): soporte `"de res"` -> `Asada`, `"light on beans/rice"`, verbos de exclusión (`quitar`, `no tenga`,
 *   `que no lleve`, `no le eche`), lechuga de cortesía (`$0.00`), elección inline de tortillas en Platos/Huevos (`#167 #30`),
 *   exención `Torta de Huevo con queso` (`+$1.99`, `#163 #30`), café 50/50 y `mergeLineNotesPreservingClauses` (`#167 #26`).
 */

import { type KoreMenuItem, normalizeKoreText } from '../../../lib/drive-thru-kore-order'
import { ANY_DRINK_LINE_RE } from './asr-normalizer'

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

export function appendNoteUnique(existingNotes: unknown, extraNote: string | null): string {
  const base = typeof existingNotes === 'string' ? existingNotes.trim() : ''
  const extra = (extraNote || '').trim()
  if (!extra) return base
  if (!base) return extra
  if (normalizeKoreText(base).includes(normalizeKoreText(extra))) return base
  return `${base}, ${extra}`
}

export function getTierFamily(itemName: string): 'burrito' | 'quesadilla' | 'mulita' | null {
  const n = normalizeKoreText(itemName)
  if (!n || /\b(?:breakfast|huevos?|chilaquiles|side|taco|torta|sope|nachos?|plato)\b/i.test(n)) return null
  if (/\bburritos?\b/i.test(n)) return 'burrito'
  if (/\bquesadillas?\b/i.test(n)) return 'quesadilla'
  if (/\bmulitas?\b/i.test(n)) return 'mulita'
  return null
}

export const ALREADY_HAS_CHEESE_ITEM_RE =
  /\b(?:beans?\s+(?:and\s+|&\s+)?cheese|cheese\s+(?:and\s+|&\s+)?rice|bean\s+rice\s+and\s+cheese|super\s+burrito|quesadilla|mulita|super\s+nachos?)\b/i

export const EXPLICIT_EXTRA_CHEESE_RE = /\b(?:extra|doble|double|more|m[aá]s)\s+(?:jack\s+)?(?:cheese|queso)\b/i

export const EXPLICIT_EXTRA_CREAM_RE = /\b(?:extra|doble|double|more|m[aá]s)\s+(?:sour\s*cream|crema)\b/i

export const EXPLICIT_EXTRA_GUAC_RE = /\b(?:extra|doble|double|more|m[aá]s)\s+(?:guacamole|guac|aguacate|avocado)\b/i

/** Evita cobrar extras duplicados (`Jack Cheese`, `Sour Cream`, `Guacamole`) en platillos que ya los incluyen según `recipeMeta`. */
export function stripRedundantCheeseModifier(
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
  const normItemName = normalizeKoreText(itemName)
  const isSopeItem = /\bsopes?\b/i.test(normItemName)
  const isEggTortaWithExplicitCheese =
    /\btorta\s+de\s+huevos?\b/i.test(normItemName) &&
    /\b(?:(?:con|with|y|and|add|extra)\s+(?:jack\s+)?(?:queso|cheese)|egg\s+and\s+cheese|huevos?\s+(?:con|y)\s+queso)\b/i.test(
      normalizeKoreText(customerText)
    )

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
      if (isEggTortaWithExplicitCheese) {
        return true
      }
      // En Tortas/Sopes que ya incluyen queso fresco/cotija, SOLO cobrar Jack Cheese (+$1.99)
      // cuando el cliente pide explícitamente "jack" / "derretido" / "extra queso" (NUNCA por "con queso" genérico, #25!).
      if (inc && !inc.jackCheese && explicitJackCheeseInTurn && !ALREADY_HAS_CHEESE_ITEM_RE.test(normItemName)) {
        return true
      }
      return false
    }
    if (hasIncludedCream && !wantsExtraCream && (nm === 'sour cream' || nm === 'crema')) return false
    if (hasIncludedGuac && !wantsExtraGuac && (nm === 'guacamole' || nm === 'guac')) return false
    return true
  })
}

export const DISH_OR_DRINK_NOUN_RE =
  /\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|nachos?|platos?|plates?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|cocas?|cokes?|sprites?|fantas?|lemonades?|iced\s*teas?|teas?|aguas?|waters?|sodas?|drinks?|champurrados?|caf[eé]s?|cafes?|coffees?|flans?|cheesecakes?|chips|fries|otro|otra|another|more|m[aá]s)\b/i

export const MODIFIER_FOLLOWUP_SIGNAL_RE =
  /\b(?:salsa|sauce|onions?|cebollas?|cebollitas?|cilantro|crema|sour\s*cream|cream|cheese|queso|guacamole|guac|aguacate|avocado|inside|adentro|on\s+the\s+side|aparte|al\s+lado|a\s+un\s+lado|por\s+separado|side|limes?|limon(?:es)?|jalape[ñn]os?|carrots?|zanahorias?|chiles?|tomate|tomato|lechuga|lettuce|mayo|mayonesa|hielo|ice|dorad[ao]s?|grill(?:ed)?|toast(?:ed)?|preparad[oa]s?|sin\s+grasa|no\s+grasa|extra\s+carne|doble\s+carne|double\s+meat|frijol(?:es)?\s+de\s+(?:la\s+)?olla|(?:poc[oa]s?|poquit[oa]s?|menos|light|easy|less)\s+(?:de\s+)?(?:arroz|rice|frijol(?:es)?|beans?|queso|cheese|crema|sour\s*cream|guacamole|guac|aguacate|avocado|hielo|ice)|sin\s+(?!embargo\b|nada\b)\w+|no\s+(?!(?:thanks?|thank\s+you|that|its?|it'?s|i'?m|we'?re|drink|drinks|dessert|soda|nada|gracias|esta\s+bien|eso|es\s+todo|pero|but|solo|solamente|just|only|ya|mejor|mas|m[aá]s)\b)\w+|without\s+\w+|extra\s+\w+)\b/i

/** Detecta turnos que SOLO agregan/ajustan modificadores al último platillo (ej. "onions and cilantro inside, please.", "avocado.", "y cebolla asada"). */
export function isModifierOnlyTurn(customerText: string): boolean {
  const norm = normalizeKoreText(customerText)
  if (!norm) return false
  if (/\b(?:side\s+(?:of|de)|orden\s+de|un\s+side|una\s+orden|un\s+guacamole|una\s+guacamole)\b/i.test(norm)) return false
  if (DISH_OR_DRINK_NOUN_RE.test(norm)) return false
  // v1.6.51 (P0 #1072 / 7bb3502f): "No, that's okay, but can I get two al pastor?" / "y dos de asada" jamás es solo modificador
  if (
    /\b(?:(?:can|could|may)\s+i\s+(?:also\s+)?(?:get|have)|give\s+me|let\s+me\s+(?:get|have)|i(?:'ll|\s+would)\s+(?:like|have|get)|me\s+da(?:s)?|quiero|ponme|dame)\b/i.test(
      norm
    ) &&
    /\b(?:asada|carne\s+asada|steak|pastor|al\s+pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo|milanesa|cubana|jamon|ham|salchicha|sausage)\b/i.test(
      norm
    )
  ) {
    return false
  }
  return MODIFIER_FOLLOWUP_SIGNAL_RE.test(norm)
}

export const CANONICAL_MEAT_LABEL: Record<string, string> = {
  'carne asada': 'Asada',
  'carne de res': 'Asada',
  'de res': 'Asada',
  asada: 'Asada',
  steak: 'Asada',
  'al pastor': 'Pastor',
  adobada: 'Pastor',
  pastor: 'Pastor',
  pollo: 'Pollo',
  chicken: 'Pollo',
  'beef head': 'Cabeza',
  cabeza: 'Cabeza',
  'beef tongue': 'Lengua',
  tongue: 'Lengua',
  lengua: 'Lengua',
  buche: 'Buche',
  chorizo: 'Chorizo',
  carnitas: 'Carnitas',
  jamon: 'Jamon',
  ham: 'Jamon',
  salchicha: 'Salchicha',
  sausage: 'Salchicha',
  wiener: 'Salchicha',
  weenie: 'Salchicha',
}

/** Extrae las carnes canónicas presentes en un texto o nombre de platillo (ej. "chicken burrito" -> ["Pollo"], "¡De res!" -> ["Asada"]). */
export function extractCanonicalMeats(raw: string): string[] {
  // v1.6.55 (#3 20:09:37Z) + v1.7.0: excluir acompañantes con "asada/asado" y combinaciones donde "res/beef" no es Asada pura
  let masked = normalizeKoreText(raw)
    .replace(/\b(?:cebollas?|cebollitas?|chiles?|jalapenos?)\s+asad[ao]s?\b/g, ' ')
    .replace(/\b(?:milanesas?|caldos?)\s+de\s+res\b/g, ' ')
    .replace(/\bbeef\s+tripes?\b/g, ' ')
    .replace(/\b(?:ground|roast|corned)\s+beef\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!masked) return []
  const found: string[] = []
  const orderedEntries = Object.entries(CANONICAL_MEAT_LABEL).sort((a, b) => b[0].length - a[0].length)
  for (const [k, label] of orderedEntries) {
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`\\b${escaped}\\b`, 'gi')
    if (re.test(masked)) {
      if (!found.includes(label)) found.push(label)
      masked = masked.replace(re, ' ')
    }
  }
  if (/\b(?:res|beef)\b/i.test(masked) && !/\b(?:tripa|tripe|birria|suadero|barbacoa)\b/i.test(masked)) {
    if (!found.includes('Asada')) found.push('Asada')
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
/** Quita prefijos/sufijos de tamaño en bebidas ("Medium Horchata" -> "Horchata") para evitar preguntas redundantes (`fcf16a39`). */
export function stripDrinkSizeWords(rawName: string): string {
  const s = String(rawName || '').trim()
  if (!s) return s
  const stripped = s
    .replace(/\b(?:medium|large|med|lg|mediana?s?|medianos?|grandes?|small|chica?s?|chicos?|peque[ñn][ao]s?|22\s*oz|32\s*oz)\b/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return stripped || s
}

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
export function normalizeTacoPlateItemArgs(args: Record<string, unknown>, customerText = ''): void {
  const raw = String(args.item_name || args.name || '').trim()
  if (!/taco\s+plate/i.test(raw)) return
  const existingMods = Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
  const alreadyHasTacoMod = existingMods.some((m) => /\btaco\b/i.test(m))
  args.item_name = 'Taco Plate'
  if (alreadyHasTacoMod) return

  const sources = [normalizeKoreText(raw)]
  if (customerText) {
    // Extraer solo la cláusula cercana a "taco plate" del turno del cliente (ej. "chicken taco plate", "taco plate de asada" o "taco plate asada", #587)
    const clauseMatch =
      /(?:[a-z]+\s+){0,2}taco\s+plates?(?:\s+(?:de|with|of)\s+|\s+)?(?:[a-z]+(?:\s+[a-z]+)?)?/i.exec(
        normalizeKoreText(customerText)
      )
    if (clauseMatch) sources.push(clauseMatch[0])
  }

  for (const src of sources) {
    for (const [k, label] of Object.entries(CANONICAL_MEAT_LABEL)) {
      const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(src)) {
        const cleanedWithoutBareMeat = existingMods.filter(
          (m) => normalizeKoreText(m) !== normalizeKoreText(k) && normalizeKoreText(m) !== normalizeKoreText(label)
        )
        args.modifiers = mergeModifiersUnique(cleanedWithoutBareMeat, [`3x Taco ${label}`])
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
/**
 * v1.6.56 (Opción A del dueño): Si piden Burrito / Quesadilla / Mulita CON CARNE excluyendo explícitamente
 * crema ("sin crema" / "no sour cream") o guacamole ("sin aguacate" / "no guacamole") sin indicar Regular/Super,
 * asumir directamente **Super** (ya que el Regular NO lleva crema ni guacamole) conservando esa exclusión.
 * Si el cliente dijo explícitamente "regular"/"normal"/"sencillo", respetar Regular.
 */
export function inferSuperFromExcludedSuperOnlyMod(
  itemName: string,
  modifiers: string[],
  customerText: string
): boolean {
  const normName = normalizeKoreText(itemName)
  if (!/^(?:super\s+)?(?:burrito|quesadilla|mulita)\b/i.test(normName)) return false
  if (/\b(?:huevos?|breakfast|meat\s+only|rice\s*\/?\s*beans?|beans?\s*\/?\s*(?:cheese\s*\/?\s*)?rice|beans?\s*\/?\s*cheese|vegetariano|veggie|quesadilla\s+queso|mulita\s+queso)\b/i.test(normName)) {
    return false
  }
  const combined = normalizeKoreText(`${customerText} ${modifiers.join(' ')}`)
  if (/\b(?:regular(?:es)?|normal(?:es)?|sencill[ao]s?|supers?|supreme|suprem[ao]s?)\b/i.test(combined)) {
    return false
  }
  const isBurrito = /^(?:super\s+)?burrito\b/i.test(normName)
  const excludesCream = /\b(?:no|sin|without)\s+(?:nada\s+de\s+)?(?:(?:sour\s*)?cream|crema)\b/i.test(combined)
  const excludesGuac = /\b(?:no|sin|without)\s+(?:nada\s+de\s+)?(?:guacamole|guac|aguacate|avocado)\b/i.test(combined)
  const excludesCheese = isBurrito && /\b(?:no|sin|without)\s+(?:nada\s+de\s+)?(?:jack\s+)?(?:cheese|queso)\b/i.test(combined)
  return excludesCream || excludesGuac || excludesCheese
}

export function inferBurritoTierFromRecipe(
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

  const askedSuperExplicit = /\b(?:supers?|supreme|suprem[ao]s?)\b/i.test(combined)
  const askedRegularExplicit = /\b(?:regular(?:es)?|normal(?:es)?|sencill[ao]s?)\b/i.test(combined) && !askedSuperExplicit

  // v1.6.56 (Opción A del dueño): "burrito sin crema" / "sin aguacate" sin pedir Regular -> asumir Super!
  if (!askedRegularExplicit && !askedSuperExplicit && inferSuperFromExcludedSuperOnlyMod(itemName, modifiers, customerText)) {
    return { tier: 'super', extraMods: [] }
  }

  // v1.6.54 (#15/#16): jamás promover a Super si el cliente dijo explícitamente "Regular" / "normal" / "sencillo"
  if (asksGuac && asksCream) {
    if (askedRegularExplicit) {
      const regExtras: string[] = ['Guacamole', 'Sour Cream']
      if (asksCheese && !alreadyHasCheese) regExtras.push('Jack Cheese')
      return { tier: 'regular', extraMods: regExtras }
    }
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

export const LIGHT_RICE_CUE_RE =
  /\b(?:(?:un\s+)?(?:poquit[oa]|poc[oa]|pizca\s+de)|menos|(?:no|sin)\s+(?:mucho|tanto)|not\s+(?:too\s+)?much|(?:light|easy)(?:\s+on(?:\s+the)?)?|a?\s*little(?:\s+bit(?:\s+of)?)?|less)\s+(?:de\s+)?(?:arroz|rice)\b/gi

export const LIGHT_BEANS_CUE_RE =
  /\b(?:(?:un\s+)?(?:poquit[oa]s?|poc[oa]s?|pizca\s+de)|menos|(?:no|sin)\s+(?:muchos?|tantos?)|not\s+(?:too\s+)?(?:much|many)|(?:light|easy)(?:\s+on(?:\s+the)?)?|a?\s*little(?:\s+bit(?:\s+of)?)?|less)\s+(?:de\s+)?(?:frijol(?:es)?|beans?)\b/gi

export const LIGHT_CHEESE_CUE_RE =
  /\b(?:(?:un\s+)?(?:poquit[oa]|poc[oa]|pizca\s+de)|menos|(?:no|sin)\s+(?:mucho|tanto)|not\s+(?:too\s+)?much|(?:light|easy)(?:\s+on(?:\s+the)?)?|a?\s*little(?:\s+bit(?:\s+of)?)?|less)\s+(?:de\s+)?(?:jack\s+)?(?:queso|cheese)\b/gi

const MOD_EXCLUSION_VERB_SRC =
  '(?:sin|no|without|quitar(?:le)?|quita(?:le|me|nle)?|quita|que\\s+no\\s+(?:tenga|lleve|traiga)|no\\s+(?:tenga|lleve|traiga)|no\\s+le\\s+(?:eche|eches|echen|ponga|pongas|pongan)|take\\s+off(?:\\s+the)?|hold(?:\\s+the)?|leave\\s+off(?:\\s+the)?)'

const MOD_EXCLUSION_DET_SRC = '(?:nada\\s+de\\s+|el\\s+|la\\s+|los\\s+|las\\s+|the\\s+|any\\s+)?'

export const EXPLICIT_MODIFIER_RULES: ReadonlyArray<{ re: RegExp; mod: string }> = [
  { re: LIGHT_RICE_CUE_RE, mod: 'Poco arroz' },
  { re: LIGHT_BEANS_CUE_RE, mod: 'Pocos frijoles' },
  { re: LIGHT_CHEESE_CUE_RE, mod: 'Light Jack Cheese' },
  { re: new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:(?:sour\\s*)?cream|crema)\\b`, 'gi'), mod: 'No Sour Cream' },
  { re: new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:jack\\s+)?(?:queso|cheese)\\b`, 'gi'), mod: 'No Cheese' },
  { re: new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:guacamole|guac|aguacate|avocado)\\b`, 'gi'), mod: 'No Guacamole' },
  { re: new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:arroz|rice)\\b`, 'gi'), mod: 'No Rice' },
  { re: new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:frijol(?:es)?|beans?)\\b`, 'gi'), mod: 'No Beans' },
  { re: new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:cebollas?|onions?)\\b`, 'gi'), mod: 'No Onions' },
  { re: new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:cilantro)\\b`, 'gi'), mod: 'No Cilantro' },
  { re: new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:tomates?|jitomates?|tomato(?:es)?)\\b`, 'gi'), mod: 'No Tomato' },
  { re: new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:mayonesa|mayo|mayonnaise)\\b`, 'gi'), mod: 'No Mayo' },
  { re: new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:lechuga|lettuce)\\b`, 'gi'), mod: 'No Lettuce' },
  { re: /\b(?:lechuga\s+(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado)|lettuce\s+on\s+the\s+side|side\s+of\s+lettuce)\b/gi, mod: 'Lechuga aparte' },
  { re: /\b(?:con|with|add|agregar?|pon(?:er|le|me)?|extra)\s+(?:la\s+|some\s+)?(?:lechuga|lettuce)\b/gi, mod: 'Con Lechuga' },
  { re: /\b(?:(?:con|with)\s+)?(?:salsa\s+verde|green\s+(?:salsa|sauce))\b/gi, mod: 'Salsa Verde' },
  { re: /\b(?:(?:con|with)\s+)?(?:salsa\s+roja|red\s+(?:salsa|sauce))\b/gi, mod: 'Salsa Roja' },
  { re: new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:chiles|jalapenos?)\\b`, 'gi'), mod: 'No Jalapeños' },
  { re: new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:(?:hot\\s+)?(?:salsas?|sauces?)|chile)\\b`, 'gi'), mod: 'Sin Salsa' },
  { re: /\b(?:(?:con|with)\s+)?(?:onions?\s*(?:and|&|y|,)\s*cilantro|cebollas?\s*(?:y|e|&|,)\s*cilantro|cilantro\s*(?:y|e|&|,|and)\s*(?:cebollas?|onions?))\b/gi, mod: 'Onions & Cilantro' },
]

/**
 * Extrae modificadores explícitos (porciones ligeras "poco arroz" #243, exclusiones "sin crema/no sour cream", salsas verde/roja, cebolla y cilantro) de texto libre.
 * Devuelve también el residuo no consumido para saber si hubo otros modificadores complejos que ameriten LLM.
 */
export function extractExplicitModifiers(text: string): { mods: string[]; remaining: string } {
  const mods: string[] = []
  // Pre-normalizar orden posnominal y comas en listas de exclusión ANTES de que normalizeKoreText elimine comas
  const chainedExclIngPat =
    '(?:sour\\s+cream|crema|jack\\s+cheese|queso|cheese|guacamole|guac|aguacate|avocado|arroz|rice|frijol(?:es)?|beans?|cebollas?|onions?|cilantro|tomates?|jitomates?|tomato(?:es)?|mayonesa|mayo|lechuga|lettuce|chiles?|jalapenos?|hot\\s+sauce|salsas?|sauces?)'
  let preFolded = String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/(?<!\b(?:sin|without)\s+)\b(arroz|rice)\s+(?:poquit[oa]|poc[oa]|light|easy)\b/gi, 'poco arroz')
    .replace(/(?<!\b(?:sin|without)\s+)\b(frijol(?:es)?|beans?)\s+(?:poquit[oa]s?|poc[oa]s?|light|easy)\b/gi, 'pocos frijoles')
  // Expandir listas con coma o conjunción tras verbos de exclusión ("no le eche tomate, queso y lechuga", "sin tomate, queso ni lechuga")
  const preChainRe = new RegExp(
    `\\b(${MOD_EXCLUSION_VERB_SRC})\\s+${MOD_EXCLUSION_DET_SRC}(${chainedExclIngPat})(?:\\s*,\\s*|\\s+(?:ni|or|y|and)\\s+)(?!con\\b|with\\b|extra\\b|add\\b|poc[oa]s?\\b|poquit[oa]s?\\b|light\\b|easy\\b)${MOD_EXCLUSION_DET_SRC}(?=${chainedExclIngPat}\\b)`,
    'gi'
  )
  for (let pass = 0; pass < 3; pass++) {
    preFolded = preFolded.replace(preChainRe, '$1 $2 sin ')
  }
  let work = normalizeKoreText(preFolded)
  const postChainRe = new RegExp(
    `\\b(${MOD_EXCLUSION_VERB_SRC})\\s+${MOD_EXCLUSION_DET_SRC}(${chainedExclIngPat})\\s+(?:ni|or|and\\s+no|y\\s+sin)\\s+(?!sin\\b|no\\b|without\\b|poc[oa]s?\\b|poquit[oa]s?\\b|light\\b|easy\\b)`,
    'gi'
  )
  for (let pass = 0; pass < 3; pass++) {
    work = work.replace(postChainRe, '$1 $2 sin ')
  }
  // Quitar primero negaciones explícitas para no agregarlas como positivas
  const negGreenSalsa = new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:salsa\\s+verde|green\\s+(?:salsa|sauce))\\b`, 'i').test(work)
  const negRedSalsa = new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:salsa\\s+roja|red\\s+(?:salsa|sauce))\\b`, 'i').test(work)
  const negOnionsCilantro = new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:(?:onions?|cebollas?)(?:\\s*(?:and|&|y|,)\\s*cilantro)?|cilantro)\\b`, 'i').test(work)
  const negLettuce = new RegExp(`\\b${MOD_EXCLUSION_VERB_SRC}\\s+${MOD_EXCLUSION_DET_SRC}(?:lechuga|lettuce)\\b`, 'i').test(work)

  for (const rule of EXPLICIT_MODIFIER_RULES) {
    if (rule.mod === 'Salsa Verde' && negGreenSalsa) continue
    if (rule.mod === 'Salsa Roja' && negRedSalsa) continue
    if (rule.mod === 'Onions & Cilantro' && negOnionsCilantro) continue
    if ((rule.mod === 'Con Lechuga' || rule.mod === 'Lechuga aparte') && negLettuce) continue
    if (rule.mod === 'No Rice' && mods.includes('Poco arroz')) continue
    if (rule.mod === 'No Beans' && mods.includes('Pocos frijoles')) continue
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
    .replace(/^(?:no|nope|nah)(?:\s+(?:no|nope|nah))*$/i, '')
    .trim()

  return { mods, remaining }
}

export function mergeModifiersUnique(existing: unknown, extras: string[]): string[] {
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

export const PAID_ADDON_MOD_RE = /^(?:double\s+(?:meat|carne)|jack\s+cheese|guacamole|sour\s+cream)$/i

export const EXPLICIT_MULTI_ADDON_RE =
  /\b(?:triple|dos\s+porciones|two\s+(?:orders|sides|portions)|2\s*x|otra\s+porci[oó]n|otro\s+extra|m[aá]s\s+extra)\b/i

/** Extrae una cantidad explícita (2..999) junto al sustantivo del platillo (acotada a `targetDishName` si se pasa, evitando robar cantidades de otro ítem en turnos multi-ítem como "Una mulita de asada y dos tacos de asada" — Fix Orden #816!). */
export function extractExplicitQuantityNearDish(customerText: string, targetDishName?: string): number {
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
    // v1.6.42 (#2d9c59b8): capturar cantidad al final de la frase ("mulitas al pastor two", "mulitas de asada dos")
    const trailingRe = new RegExp(
      `\\b(?:${targetNounPat})(?:\\s+(?:de|al|con|of|in))?(?:\\s+(?:carne\\s+asada|al\\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana|regular|super)){0,3}\\s*,?\\s+(${qtyNumPat})\\s*[.!?]*$`,
      'i'
    )
    const mTrail = trailingRe.exec(norm)
    if (mTrail) {
      const rawTrail = mTrail[1].toLowerCase()
      const parsedTrail = NUMBER_WORD_MAP[rawTrail] ?? Number.parseInt(rawTrail, 10)
      if (Number.isFinite(parsedTrail) && parsedTrail >= 2 && parsedTrail <= 999) return parsedTrail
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
const ITEM_CLAUSE_ANCHOR_RE =
  /(?<!\b(?:sin|no|without|not|like|como)\s+)\b(?:(?:(?:\d+|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|quince|veinte|a|an|one|two|three|four|five|six|seven|eight|nine|ten|twelve|another|otro|otra)\s+)?(?:(?:super|supreme|suprem[ao]|regular|normal|meat\s+only|medium|large|mediana?s?|grandes?|chica?s?|pequena?s?|hot|iced)\s+){0,2}(?:(?:carne\s+asada|al\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana|jamon|ham)\s+)?)(taco\s+plates?|platos?\s+de\s+(?:tres\s+|3\s+)?tacos?|(?:super\s+)?nachos?|(?:ollas?\s+)?cafes?\s+de\s+olla|aguas?\s+(?:frescas?\s+|naturales?\s+)?(?:de\s+)?(?:horchata|jamaica|pina|pineapple|tamarindo)|(?:sides?|orders?|ordenes?)\s+(?:of|de)\s+(?:rice|arroz|beans?|frijol(?:es)?|guacamole|meat|carne)|burritos?|tacos?|taquitos?|quesadillas?|mulitas?|sopes?|tortas?|platos?|plates?|horchatas?|jamaicas?|tamarindos?|pinas?|pineapples?|diet\s+cokes?|coke\s+zeros?|mexican\s+cokes?|cocas?|cokes?|sprites?|fantas?|lemonades?|limonadas?|iced\s+teas?|champurrados?|cafes?|coffees?|flans?|flanes?|cheesecakes?|jarritos?|bottled\s+waters?)\b/gi

function resolveItemFamilyClausePattern(normItem: string): RegExp | null {
  if (/\btaco\s+plate\b/.test(normItem)) return /\b(?:taco\s+plates?|platos?\s+de\s+(?:tres|3)\s+tacos?)\b/i
  if (/\bnachos?\b/.test(normItem)) return /\bnachos?\b/i
  if (/\bburritos?\b/.test(normItem)) return /\bburritos?\b/i
  if (/\bquesadillas?\b/.test(normItem)) return /\bquesadillas?\b/i
  if (/\bmulitas?\b/.test(normItem)) return /\bmulitas?\b/i
  if (/\bsopes?\b/.test(normItem)) return /\bsopes?\b/i
  if (/\btortas?\b/.test(normItem)) return /\btortas?\b/i
  if (/\b(?:platos?|plates?)\b/.test(normItem)) return /\b(?:platos?|plates?)\b/i
  if (/\btacos?\b/.test(normItem)) return /\b(?:tacos?|taquitos?)\b/i
  if (/\bhorchata\b/.test(normItem)) return /\bhorchatas?\b/i
  if (/\bjamaica\b/.test(normItem)) return /\bjamaicas?\b/i
  if (/\btamarindo\b/.test(normItem)) return /\btamarindos?\b/i
  if (/\b(?:pina|pineapple)\b/.test(normItem)) return /\b(?:pinas?|pineapples?)\b/i
  if (/\b(?:coke|coca)\b/.test(normItem)) return /\b(?:cokes?|cocas?)\b/i
  if (/\bsprite\b/.test(normItem)) return /\bsprites?\b/i
  if (/\bfanta\b/.test(normItem)) return /\bfantas?\b/i
  if (/\blemonade\b/.test(normItem)) return /\b(?:lemonades?|limonadas?)\b/i
  if (/\biced\s+tea\b/.test(normItem)) return /\b(?:iced\s+teas?|te\s+helados?|teas?)\b/i
  if (/\bchampurrado\b/.test(normItem)) return /\bchampurrados?\b/i
  if (/\b(?:coffee|cafe)\b/.test(normItem)) return /\b(?:cafes?|coffees?)\b/i
  if (/\bflan\b/.test(normItem)) return /\b(?:flans?|flanes?)\b/i
  if (/\bcheesecake\b/.test(normItem)) return /\bcheesecakes?\b/i
  if (/\b(?:bottled\s+water|water)\b/.test(normItem)) return /\b(?:waters?|aguas?)\b/i
  return null
}

/**
 * v1.6.37 (SH-1): Segmenta oraciones multi-ítem ("two super burritos de asada no sour cream no onion,
 * four tacos al pastor con todo, and a large pina light ice") en la cláusula local perteneciente a `itemName`,
 * rescatando modificadores y notas de hielo por ítem sin contaminar otros platillos del mismo turno.
 */
export function extractScopedItemClause(customerText: string, itemName: string): string {
  const normItem = normalizeKoreText(itemName)
  if (!normItem || !customerText.trim()) return ''
  const folded = customerText
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
  ITEM_CLAUSE_ANCHOR_RE.lastIndex = 0
  const starts: number[] = []
  let m: RegExpExecArray | null
  while ((m = ITEM_CLAUSE_ANCHOR_RE.exec(folded)) !== null) {
    starts.push(m.index)
  }
  if (starts.length <= 1) return customerText

  const famRe = resolveItemFamilyClausePattern(normItem)
  if (!famRe) return ''

  const itemMeats = extractCanonicalMeats(normItem)
  const itemIsSuper = /\bsuper\b/.test(normItem)
  const itemIsLarge = /\blarge\b/.test(normItem)
  const itemIsMedium = /\bmedium\b/.test(normItem)

  const clauses: Array<{ text: string; score: number }> = []
  for (let i = 0; i < starts.length; i++) {
    const segStart = i === 0 ? 0 : starts[i]
    const segEnd = i + 1 < starts.length ? starts[i + 1] : folded.length
    const rawSeg = folded
      .slice(segStart, segEnd)
      .replace(/[,;\s]+(?:and|y|e|plus|also|tambien|ademas)\s*$/i, '')
      .trim()
    const segNorm = normalizeKoreText(rawSeg)
    if (!segNorm || !famRe.test(segNorm)) continue
    const segMeats = extractCanonicalMeats(segNorm)
    if (itemMeats.length > 0 && segMeats.length > 0 && !itemMeats.some((mt) => segMeats.includes(mt))) {
      continue
    }
    let score = 2
    if (itemMeats.length > 0 && segMeats.some((mt) => itemMeats.includes(mt))) score += 5
    if (itemIsSuper && /\b(?:super|supreme|suprem[ao])\b/.test(segNorm)) score += 2
    else if (!itemIsSuper && /\b(?:regular|normal|sencill[ao])\b/.test(segNorm)) score += 2
    if (itemIsLarge && /\b(?:large|grandes?)\b/.test(segNorm)) score += 2
    else if (itemIsMedium && /\b(?:medium|mediana?s?)\b/.test(segNorm)) score += 2
    clauses.push({ text: rawSeg, score })
  }
  if (clauses.length === 0) return ''
  const bestScore = Math.max(...clauses.map((c) => c.score))
  return clauses
    .filter((c) => c.score === bestScore)
    .map((c) => c.text)
    .join(' ')
}

export function extractTurnExplicitModifiersForItem(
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
  // Fix #828: preservar cuantificador suave ("poco queso" / "light cheese") en vez de convertirlo a "Jack Cheese"!
  const negCheese = /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:jack\s+)?(?:queso|cheese)\b/i.test(work)
  const lightCheese = /\b(?:(?:un\s+)?(?:poquit[oa]|poc[oa]|pizca\s+de)|light|easy|a?\s*little(?:\s+bit(?:\s+of)?)?)\s+(?:de\s+)?(?:jack\s+)?(?:queso|cheese)\b/i.test(work)
  if (!negCheese) {
    if (lightCheese) {
      pushMod('Poco queso')
    } else if (/\b(?:jack\s+cheese|queso\s+jack|monterey\s+jack)\b/i.test(work)) {
      pushMod('Jack Cheese')
    } else if (/\b(?:con|with|add|extra)\s+(?:queso|cheese)\b/i.test(work) && !/\b(?:queso\s+fresco|cotija|nacho|amarillo)\b/i.test(work)) {
      pushMod('Jack Cheese')
    }
  }

  // 3) Guacamole / Avocado (#34 Toast #1312) — JAMÁS en "orden de guacamole" / "side of guacamole" (#21)
  const negGuac = /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:guacamole|guac|aguacate|avocado)\b/i.test(work)
  const lightGuac = /\b(?:(?:un\s+)?(?:poquit[oa]|poc[oa]|pizca\s+de)|light|easy|a?\s*little(?:\s+bit(?:\s+of)?)?)\s+(?:de\s+)?(?:guacamole|guac|aguacate|avocado)\b/i.test(work)
  const standaloneGuacSide = /\b(?:orden\s+de\s+guacamole|side\s+of\s+guacamole|un\s+guacamole|una\s+guacamole|guacamole\s+no\s+agregado)\b/i.test(work)
  if (!negGuac && !standaloneGuacSide && /\b(?:guacamole|guac|aguacate|avocado)\b/i.test(work)) {
    pushMod(lightGuac ? 'Poco guacamole' : 'Guacamole')
  }

  // 4) Sour Cream (fix #828 + v1.6.25 #b5032123 "no cream" sin "sour")
  const negCream = /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:(?:sour\s*)?cream|crema)\b/i.test(work)
  const lightCream = /\b(?:(?:un\s+)?(?:poquit[oa]|poc[oa]|pizca\s+de)|light|easy|a?\s*little(?:\s+bit(?:\s+of)?)?)\s+(?:de\s+)?(?:(?:sour\s*)?cream|crema(?:\s+agria)?)\b/i.test(work)
  if (!negCream && /\b(?:sour\s*cream|crema)\b/i.test(work)) {
    pushMod(lightCream ? 'Poca crema' : 'Sour Cream')
  }

  // 4b) v1.6.38 (P1-4 #243): "poco arroz" / "poquito arroz" / "light rice" / "easy rice" -> nota "Poco arroz" (JAMÁS [No Rice])
  if (out.some((x) => normalizeKoreText(x) === 'poco arroz')) {
    for (let i = out.length - 1; i >= 0; i--) {
      if (normalizeKoreText(out[i]) === 'no rice') out.splice(i, 1)
    }
  }
  if (out.some((x) => normalizeKoreText(x) === 'pocos frijoles')) {
    for (let i = out.length - 1; i >= 0; i--) {
      if (normalizeKoreText(out[i]) === 'no beans') out.splice(i, 1)
    }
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
  const sopePrepNegatedOrOther =
    /\b(?:(?:carne|meat|tortillas?|pan|chiles?|jalape[ñn]os?|cebollas?|onions?)\s+(?:bien\s+)?dorad[ao]s?|(?:bien\s+)?dorad[ao]s?\s+(?:la\s+carne|las?\s+tortillas?|el\s+pan|los?\s+chiles?|los?\s+jalape[ñn]os?|la\s+cebolla))\b/i.test(
      work
    )
  if (
    /\bsope\b/i.test(normItem) &&
    !sopePrepNegatedOrOther &&
    (/\bsopes?\s+(?:(?:de|con|al)\s+[a-z]+(?:\s+[a-z]+)?\s*[,;]?\s*(?:pero\s+|and\s+|please\s+|por\s+favor\s+)?)?(?:bien\s+)?dorad[ao]s?\b/i.test(
      work
    ) ||
      /\b(?:bien\s+dorad[ao]s?|crispy\s+sopes?)\b/i.test(work))
  ) {
    pushMod('Sope Dorado')
  }
  if (/\b(?:partid[oa]s?\s+en\s+(?:dos|2)|a\s+la\s+mitad|por\s+la\s+mitad|cut\s+in\s+(?:half|two|2))\b/i.test(work)) {
    pushMod('Partido en Dos')
  } else if (/\b(?:partid[oa]s?\s+en\s+(?:cuatro|4)|cut\s+in\s+(?:four|4|quarters))\b/i.test(work)) {
    pushMod('Partido 4')
  }

  // 7) Mitad y Mitad (Half <Carne>, 42x reales en #6 LA Central — ej. "mitad asada y mitad pollo" sobre Burrito Asada -> "Half Pollo")
  const halfRe =
    /\b(?:mitad|half)\s+(?:de\s+)?(carne\s+asada|asada|steak|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|jam[oó]n|ham|salchicha|sausage|wiener)\b/gi
  let hm: RegExpExecArray | null
  const itemPrimaryMeats = extractCanonicalMeats(normItem)
  while ((hm = halfRe.exec(work)) !== null) {
    const halfMeat = CANONICAL_MEAT_LABEL[normalizeKoreText(hm[1])]
    if (halfMeat && !itemPrimaryMeats.includes(halfMeat)) {
      pushMod(`Half ${halfMeat}`)
    }
  }
  // v1.6.42 (#eb1bccf0 / #1b5065b5): "una torta de asada con chorizo" / "burrito asada y pollo" -> Half <SegundaCarne>
  if (
    /\b(?:torta|burrito|quesadilla|mulita|sope)\b/i.test(normItem) &&
    !/\bcubana\b/i.test(normItem) &&
    itemPrimaryMeats.length === 1
  ) {
    const comboMeatRe =
      /\b(?:carne\s+asada|asada|steak|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|jamon|ham|salchicha|sausage|wiener)\s+(?:con|with|y|and)\s+(?!sin\b|no\b|solo\b)(carne\s+asada|asada|steak|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|jamon|ham|salchicha|sausage|wiener)\b/gi
    let cm: RegExpExecArray | null
    while ((cm = comboMeatRe.exec(work)) !== null) {
      const secondMeat = CANONICAL_MEAT_LABEL[normalizeKoreText(cm[1])]
      if (secondMeat && !itemPrimaryMeats.includes(secondMeat)) {
        pushMod(`Half ${secondMeat}`)
      }
    }
  }
  // 7b) Personalizaciones de huevo en Burrito Huevos / Desayunos (aparte encima, no revuelto, término medio / well done)
  if (/\b(?:huevo|huevos|egg|breakfast)\b/i.test(normItem)) {
    if (
      /\b(?:(?:no|sin|not)\s+(?:lo\s+quiero\s+|la\s+quiero\s+)?(?:revuelt[oa]s?|revolver|scrambled)|(?:encima|arriba|on\s+top)\s+(?:de\s+la\s+(?:asada|carne)|of\s+the\s+(?:asada|meat))|huevo\s+aparte\s+encima|egg\s+on\s+top)\b/i.test(
        work
      )
    ) {
      pushMod('Huevo aparte encima')
    } else if (/\b(?:huevo\s+(?:aparte|separado|al\s+lado|por\s+separado)|egg\s+(?:on\s+the\s+side|separate))\b/i.test(work)) {
      pushMod('Huevo aparte')
    }
    if (/\b(?:t[eé]rmino\s+medio|over\s+medium|medium\s+well|medio\s+cocid[oa])\b/i.test(work)) {
      pushMod('Medium Well')
    } else if (/\b(?:well\s+done|bien\s+cocid[oa]s?|bien\s+cocinad[oa]s?|over\s+hard)\b/i.test(work)) {
      pushMod('Well Done')
    } else if (/\b(?:over\s+easy|voltead[oa]s?|tiern[oa]s?)\b/i.test(work)) {
      pushMod('Over Easy')
    } else if (/\b(?:sunny\s+side\s+up|estrellad[oa]s?)\b/i.test(work)) {
      pushMod('Sunny Side Up')
    } else if (/\b(?:sin\s+yema|no\s+yolk|puras?\s+claras?|egg\s+whites?)\b/i.test(work)) {
      pushMod('No Yolk')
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

  // 9) v1.7.0 (#167 #30): Elección inline de Tortillas en platillos con grupo Tortillas (Platos, Huevos, Chilaquiles)
  const hasTortillaChoiceGroup = Boolean(
    menuItem?.modifierGroups?.some((g) => /tortilla/i.test(g.name)) ||
      (/^(?:plato\b|huevos\b|chilaquiles\b)/i.test(normItem) && !/\btaco\s+plate\b/i.test(normItem))
  )
  if (hasTortillaChoiceGroup) {
    const alreadyHasTortillaMod = out.some((m) =>
      /^(?:corn\s+tortilla|flour\s+tortilla|half\s+flour\/corn|no\s+tortillas?)$/i.test(normalizeKoreText(m))
    )
    if (!alreadyHasTortillaMod) {
      const wantsNoTort = /\b(?:sin|no|without)\s+tortillas?\b/i.test(work)
      const wantsHalfTort =
        /\b(?:mitad\s+(?:de\s+)?(?:harina|maiz)\s+(?:y\s+)?mitad\s+(?:de\s+)?(?:maiz|harina)|half\s+(?:flour|corn)\s+(?:and\s+)?half\s+(?:corn|flour)|tortillas?\s+mitad\s+y\s+mitad)\b/i.test(
          work
        )
      const wantsCornTort =
        /\b(?:(?:con\s+|with\s+)?tortillas?\s+de\s+maiz|corn\s+tortillas?|(?:con|de)\s+maiz)\b/i.test(work)
      const wantsFlourTort =
        /\b(?:(?:con\s+|with\s+)?tortillas?\s+de\s+harina|flour\s+tortillas?|(?:con|de)\s+harina)\b/i.test(work)
      if (wantsNoTort) pushMod('No Tortillas')
      else if (wantsHalfTort || (wantsCornTort && wantsFlourTort)) pushMod('Half Flour/Corn')
      else if (wantsCornTort) pushMod('Corn Tortilla')
      else if (wantsFlourTort) pushMod('Flour Tortilla')
    }
  }

  return stripRedundantCheeseModifier(itemName, out, customerText, menuItem)
}

/**
 * v1.7.0 (§D.1): Detecta mezcla 50/50 de Café de olla (o canela) y Café regular ($3.79 base Café de olla + nota `[Mitad Regular]`).
 */
export function extractHalfCoffeeMix(text: string): boolean {
  const norm = normalizeKoreText(text)
  if (!norm) return false
  const hasHalfCue = /\b(?:mitad|half|50\s*\/?\s*50|mezcl\w*|mix(?:ed)?|combinad[oa])\b/i.test(norm)
  if (!hasHalfCue) return false
  const hasOlla = /\b(?:de\s+(?:la\s+)?olla|olla|canela|cinnamon)\b/i.test(norm)
  const hasReg = /\b(?:regular|normal|americano)\b/i.test(norm)
  const hasColdDrink =
    /\b(?:horchatas?|jamaicas?|tamarindos?|pinas?|pineapples?|cocas?|cokes?|sprites?|fantas?|lemonades?|limonadas?|iced\s+teas?|champurrados?)\b/i.test(
      norm
    )
  return hasOlla && hasReg && !hasColdDrink
}

/**
 * v1.7.0 (§D.3, #167 #26, #163 #30): Fusiona notas de línea cláusula por cláusula sin sobrescribir notas previas
 * de ingredientes distintos (ej. conserva `"Guacamole aparte"` al agregar `"Cebolla y cilantro adentro"`) y reporta
 * exclusiones contradictorias a limpiar (ej. quita `[No Onions]` cuando se agrega `"Cebolla adentro"`).
 */
export function mergeLineNotesPreservingClauses(
  existingNotes: unknown,
  incomingNotes: unknown
): { mergedNotes: string; removeConflictingModifiers: string[] } {
  const splitClauses = (raw: unknown): string[] => {
    if (typeof raw !== 'string') return []
    const primary = raw
      .split(/\s*(?:—|;|\|)\s*/)
      .map((s) => s.trim())
      .filter(Boolean)
    const out: string[] = []
    for (const seg of primary) {
      // No fragmentar comas dentro de una lista única de ingredientes que cierra con ubicación
      // (ej. "Frijoles, crema y guacamole aparte" o "Cebolla, cilantro y salsa verde adentro").
      if (
        /,/.test(seg) &&
        /\b(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side|adentro|por\s+dentro|dentro|inside|encima|arriba|on\s+top)\s*$/i.test(
          seg
        )
      ) {
        const commaParts = seg.split(/\s*,\s*/).map((p) => p.trim()).filter(Boolean)
        const earlierHaveOwnMarker = commaParts
          .slice(0, -1)
          .some((p) =>
            /\b(?:aparte|al\s+lado|on\s+(?:the\s+)?side|adentro|inside|encima|on\s+top|sin|no|without|extra|poc[oa]s?|light|dorad[oa]|en\s+(?:un|otro)\s+plato)\b/i.test(
              p
            )
          )
        if (!earlierHaveOwnMarker) {
          out.push(seg)
          continue
        }
      }
      for (const piece of seg.split(/\s*,\s*/)) {
        const t = piece.trim()
        if (t) out.push(t)
      }
    }
    return out
  }

  const classifyClauseTopic = (clauseNorm: string): string | null => {
    if (/\b(?:hielo|ice)\b/.test(clauseNorm)) return 'ice'
    if (/\b(?:aparte|on\s+(?:the\s+)?side)\s*$/.test(clauseNorm) && /,|\by\b|\band\b/.test(clauseNorm)) {
      return 'placement_side_list'
    }
    if (/\b(?:adentro|inside)\s*$/.test(clauseNorm) && /,|\by\b|\band\b/.test(clauseNorm)) {
      return 'placement_inside_list'
    }
    if (/\b(?:guacamole|guac|aguacate|avocado)\b/.test(clauseNorm) && !/\bcrema\b/.test(clauseNorm)) return 'guac'
    if (/\b(?:crema|sour\s+cream)\b/.test(clauseNorm) && !/\b(?:guacamole|guac|aguacate)\b/.test(clauseNorm)) return 'cream'
    if (/\bcrema\b/.test(clauseNorm) && /\b(?:guacamole|guac|aguacate)\b/.test(clauseNorm)) return 'cream_guac'
    if (/\b(?:cebollas?|onions?|cilantro)\b/.test(clauseNorm)) return 'onion_cilantro'
    if (/\b(?:arroz|rice)\b/.test(clauseNorm)) return 'rice'
    if (/\b(?:frijol(?:es)?|beans?)\b/.test(clauseNorm)) return 'beans'
    if (/\b(?:queso|cheese)\b/.test(clauseNorm)) return 'cheese'
    if (/\b(?:carne|meat)\b/.test(clauseNorm)) return 'meat'
    if (/\b(?:totopos?|chips)\b/.test(clauseNorm)) return 'chips'
    if (/\b(?:jalape[ñn]os?)\b/.test(clauseNorm)) return 'jalapenos'
    if (/\b(?:lim[oó]n(?:es)?|limes?)\b/.test(clauseNorm)) return 'limes'
    if (/\b(?:salsas?|sauces?)\b/.test(clauseNorm)) return 'salsa'
    return null
  }

  const baseClauses = splitClauses(existingNotes)
  const addClauses = splitClauses(incomingNotes)
  const outClauses = [...baseClauses]

  for (const inc of addClauses) {
    const incNorm = normalizeKoreText(inc)
    if (!incNorm) continue
    if (outClauses.some((c) => normalizeKoreText(c) === incNorm)) continue
    const incTopic = classifyClauseTopic(incNorm)
    if (incTopic) {
      for (let i = outClauses.length - 1; i >= 0; i--) {
        const curTopic = classifyClauseTopic(normalizeKoreText(outClauses[i]))
        if (
          curTopic === incTopic ||
          (incTopic === 'cream_guac' && (curTopic === 'cream' || curTopic === 'guac'))
        ) {
          outClauses.splice(i, 1)
        }
      }
    }
    outClauses.push(inc)
  }

  const mergedNotes = outClauses.join(' — ')
  const combinedNorm = normalizeKoreText(addClauses.length > 0 ? addClauses.join(' ') : mergedNotes)
  const removeConflictingModifiers: string[] = []
  const pushConflict = (...names: string[]) => {
    for (const n of names) {
      if (!removeConflictingModifiers.includes(n)) removeConflictingModifiers.push(n)
    }
  }

  if (/\b(?:cebollas?|onions?)\b/.test(combinedNorm) && !/\b(?:sin|no|without)\s+(?:cebollas?|onions?)\b/.test(combinedNorm)) {
    pushConflict('No Onions', 'No Onion', 'Sin cebolla', 'Sin Cebolla')
  }
  if (/\bcilantro\b/.test(combinedNorm) && !/\b(?:sin|no|without)\s+cilantro\b/.test(combinedNorm)) {
    pushConflict('No Cilantro', 'Sin cilantro', 'Sin Cilantro')
  }
  if (
    /\b(?:guacamole|guac|aguacate|avocado)\b/.test(combinedNorm) &&
    !/\b(?:sin|no|without)\s+(?:guacamole|guac|aguacate|avocado)\b/.test(combinedNorm)
  ) {
    pushConflict('No Guacamole', 'Sin guacamole', 'Sin Guacamole')
  }
  if (
    /\b(?:crema|sour\s+cream)\b/.test(combinedNorm) &&
    !/\b(?:sin|no|without)\s+(?:crema|sour\s+cream)\b/.test(combinedNorm)
  ) {
    pushConflict('No Sour Cream', 'Sin crema', 'Sin Crema')
  }
  if (/\b(?:arroz|rice)\b/.test(combinedNorm) && !/\b(?:sin|no|without)\s+(?:arroz|rice)\b/.test(combinedNorm)) {
    pushConflict('No Rice', 'Sin arroz', 'Sin Arroz')
  }
  if (/\b(?:frijol(?:es)?|beans?)\b/.test(combinedNorm) && !/\b(?:sin|no|without)\s+(?:frijol(?:es)?|beans?)\b/.test(combinedNorm)) {
    pushConflict('No Beans', 'Sin frijoles', 'Sin Frijoles')
  }
  if (/\b(?:queso|cheese)\b/.test(combinedNorm) && !/\b(?:sin|no|without)\s+(?:queso|cheese)\b/.test(combinedNorm)) {
    pushConflict('No Cheese', 'Sin queso', 'Sin Queso')
  }

  return { mergedNotes, removeConflictingModifiers }
}

export const NUMBER_WORD_MAP: Record<string, number> = {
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
export const OOS_SYNONYMS: Record<string, readonly string[]> = {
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
