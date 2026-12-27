/**
 * @module services/kore-native/engine/contextual-ear
 * @description Oído Guiado por Estado (*State-Aware Contextual Ear*) para **TODO el menú de Tacos Gavilan**.
 *   En vez de depender únicamente de una lista global estática de 100 palabras, entrega al verificador de audio
 *   las opciones reales válidas del paso exacto en que se encuentra el cliente (`tortilla`, `meat`, `tier`,
 *   `drink_size`, `drink_flavor`, `egg_style`, `salsa_color`, `nachos_placement`, `condiment_placement`, `coffee_*`,
 *   `close_condiments`, `open_menu`, etc.) — eliminando confusiones como `"Corn." -> "pollo"` (`#7:19`) y
 *   `"No, thank you." -> "banana"` (`#7:26`).
 *
 * @businessRules
 * - Cero Tripa, cero Fajita, cero productos inexistentes.
 * - Solo dispara re-verificación de audio en turnos cortos fuera de contexto (`0 ms` extra en turnos normales).
 * - Incluye `detectCustomerTurnLang` para evitar que `"Un segundito."` salga en español en órdenes en inglés (`#893`).
 *
 * @dataFlow
 * - `KoreOrderBrain` (`pending` / `lastKoreText`) -> `index.ts` -> `transcriber.setActiveExpectation()`
 *   -> `isOutOfContextForActiveState()` + `buildContextualEarSpec()`.
 */

import { normalizeKoreText } from '../../../lib/drive-thru-kore-order'
import type { ActiveEarExpectation, KoreLang } from './types'

export interface ContextualEarSpec {
  stateLabel: string
  promptHint: string
  /** Validador ligero opcional para aceptar solo respuestas coherentes al re-verificar un mishear corto. */
  matchesChoice: (norm: string) => boolean
}

const GLOBAL_NEVER_INTERCEPT_RE =
  /\b(?:cancel|cancelar|manager|gerente|supervisor|representative|representante|somebody|anybody|anyone|alguien|person|persona|cashier|cajer[ao]|human|humano|wait|moment|momento|segundo|hold\s+on|es\s+todo|ser[ií]a\s+todo|eso\s+es\s+todo|that'?s\s+(?:it|all)|all\s+set|nothing\s+else|nada\s+m[aá]s|what|why|how|cu[aá]nto|cuesta|precio|price|how\s+much|lleva|trae|tiene|do\s+you\s+have|tienen|doordash|uber\s*eats|grubhub|pick\s*up|recoger)\b/i

const DISH_SWITCH_RE =
  /\b(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|vampiros?|champurrado|caf[eé]|horchata|jamaica|tamarindo|pi[ñn]a|sprite|fanta|coke|coca|diet\s+coke|lemonade|iced\s+tea|flan|cheesecake|water|agua)\b/i

const TORTILLA_OK_RE =
  /\b(?:corn|maiz|mais|flour|harina|both|ambas|las\s+dos|los\s+dos|half|mitad|none|ninguna|no\s+tortillas?|sin\s+tortillas?)\b/i

const MEAT_OK_RE =
  /\b(?:asada|steak|beef|pastor|pollo|chicken|carnitas|pork|cabeza|lengua|tongue|buche|chorizo|jamon|ham|salchicha|milanesa|cubana|queso|cheese|veggie|vegetarian|vegetariano|frijol|beans?|arroz|rice|ninguna|none|same|igual|misma|mismo)\b/i

const TIER_OK_RE =
  /\b(?:regular|normal|sencill[ao]|super|supreme|suprem[ao]|guacamole|guac|crema|sour\s*cream|queso|cheese|sin|no|plain)\b/i

const DRINK_SIZE_OK_RE =
  /\b(?:medium|mediana|mediano|med|large|grande|lg|regular|small|chica|chico|sm|22|32|16)\b/i

const DRINK_FLAVOR_OK_RE =
  /\b(?:horchata|jamaica|hibiscus|tamarindo|tamarind|pina|pineapple|coca|coke|diet\s+coke|sprite|fanta|lemonade|limonada|iced\s+tea|tea|agua|water|champurrado|cafe|coffee|de\s+la\s+olla|ninguna|none|no)\b/i

const SALSA_COLOR_OK_RE =
  /\b(?:verde|green|roja|red|both|ambas|las\s+dos|mix|mixed|none|ninguna|no\s+salsa|sin\s+salsa|mild|hot|spicy|picosa|no|sin)\b/i

const EGG_STYLE_OK_RE =
  /\b(?:over\s+easy|sunny\s+side|scrambled|revueltos?|medium\s+well|well\s+done|no\s+yolk|sin\s+yema|aparte|separate|encima|on\s+top|normal|regular|asada|pollo|chorizo|jamon|salchicha|mexicana|queso)\b/i

const PLACEMENT_OK_RE =
  /\b(?:inside|adentro|dentro|en\s+su\s+platillo|on\s+top|encima|arriba|on\s+the\s+chips|todo\s+encima|side|aparte|al\s+lado|a\s+un\s+lado|separad[oa]|both|todo|all|everything|yes|si|no|igual|same|crema|sour\s*cream|cream|guac|guacamole|aguacate|avocado|queso|cheese|nacho\s+cheese|salsa|cebolla|onion|cilantro|normal|regular|no\s+crema|no\s+guac|sin\s+crema|sin\s+guacamole|sin\s+queso)\b/i

const COFFEE_TYPE_OK_RE =
  /\b(?:regular|normal|de\s+la\s+olla|olla|black|negro|solo|crema|creamer|azucar|sugar|side|aparte|al\s+lado|none|ningun[ao]|no|zero|cero)\b/i

const CONFIRM_YESNO_OK_RE =
  /\b(?:si|yes|yeah|yep|yup|claro|sure|correcto|correct|ok|okay|okey|no|nope|nah|gracias|thanks|thank\s+you|todo|all|set|fine|good|bien|solo|solamente|nada)\b/i

const CLOSE_EXTRA_OK_RE =
  /\b(?:no|nope|nah|si|yes|yeah|yep|gracias|thanks|thank\s+you|todo|all|set|fine|good|bien|extra|salsa|verde|roja|green|red|frijol(?:es)?|beans?|cebolla|onions?|cilantro|jalapeno|chiles?|limon(?:es)?|limes?|lemons?|vinagre|pickled|crema|guac|aguacate|queso|cheese|arroz|rice|tortilla|chips|nada|nothing|ningun[ao]|solo|solamente)\b/i

/** Construye la guía contextual exacta para el oído de respaldo según el paso activo del menú. */
export function buildContextualEarSpec(exp: ActiveEarExpectation | null): ContextualEarSpec | null {
  if (!exp || exp.kind === 'open_menu') return null
  switch (exp.kind) {
    case 'tortilla':
      return {
        stateLabel: 'tortilla',
        promptHint:
          'The customer was just asked: "Corn or flour tortillas?" Valid answers are ONLY: "corn", "maíz", "flour", "harina", "both", "half and half", "mitad y mitad", "no tortillas", or "sin tortillas". Do NOT confuse "corn" with "pollo". If the speaker said one of those choices, return that exact choice verbatim; otherwise return [OTHER].',
        matchesChoice: (n) => TORTILLA_OK_RE.test(n),
      }
    case 'drink_size':
      return {
        stateLabel: 'drink_size',
        promptHint:
          'The customer was just asked for drink size ("Medium or Large?"). Valid answers are ONLY: "medium", "mediana", "mediano", "large", "grande", "regular", "small", "chica". Return the exact spoken choice verbatim; otherwise return [OTHER].',
        matchesChoice: (n) => DRINK_SIZE_OK_RE.test(n),
      }
    case 'drink_flavor':
      return {
        stateLabel: 'drink_flavor',
        promptHint:
          'The customer was just asked which drink flavor they want at Tacos Gavilan. Valid drinks: Horchata, Jamaica, Tamarindo, Piña, Coca-Cola/Coke, Diet Coke, Sprite, Fanta, Lemonade, Iced Tea, Water, Champurrado, Café de olla. Return exact spoken words; otherwise [OTHER].',
        matchesChoice: (n) => DRINK_FLAVOR_OK_RE.test(n),
      }
    case 'tier':
      return {
        stateLabel: 'tier',
        promptHint:
          'The customer was just asked: "Regular or Super?" Valid answers are usually "regular", "normal", "sencillo", "super", "supreme", or modifiers ("no sour cream", "sin crema"). Return exact spoken words; otherwise [OTHER].',
        matchesChoice: (n) => TIER_OK_RE.test(n),
      }
    case 'meat':
    case 'meat_and_tier':
    case 'breakfast_burrito':
      return {
        stateLabel: exp.kind,
        promptHint:
          'The customer was just asked which meat they want at Tacos Gavilan. Official meats ONLY: asada, carne asada, pastor, al pastor, pollo, chicken, carnitas, cabeza, lengua, buche, chorizo, jamón, salchicha, milanesa, cubana, solo queso (never tripa or fajita). Return exact spoken words; otherwise [OTHER].',
        matchesChoice: (n) => MEAT_OK_RE.test(n),
      }
    case 'salsa_color':
      return {
        stateLabel: 'salsa_color',
        promptHint:
          'The customer was just asked: "Green or red salsa?" Valid answers: "green", "verde", "red", "roja", "both", "ambas", "las dos", "no salsa", "sin salsa". Return exact spoken words; otherwise [OTHER].',
        matchesChoice: (n) => SALSA_COLOR_OK_RE.test(n),
      }
    case 'egg_style':
      return {
        stateLabel: 'egg_style',
        promptHint:
          'The customer was just asked how they want their eggs cooked: scrambled/revueltos, over easy, sunny side up, medium well, well done, no yolk, or separate on top. Return exact spoken words; otherwise [OTHER].',
        matchesChoice: (n) => EGG_STYLE_OK_RE.test(n),
      }
    case 'nachos_placement':
      return {
        stateLabel: 'nachos_placement',
        promptHint:
          'The customer was just asked whether they want sour cream, guacamole, and cheese on top or on the side for Super Nachos. Valid answers include: "on top", "encima", "adentro", "on the side", "aparte", "al lado", "all on the side", "todo aparte", "yes", "sí", "no", "same", "igual", or naming specific items ("guacamole on the side", "sour cream and cheese on the side"). Return exact spoken words; otherwise [OTHER].',
        matchesChoice: (n) => PLACEMENT_OK_RE.test(n),
      }
    case 'condiment_placement':
      return {
        stateLabel: 'condiment_placement',
        promptHint:
          'The customer was just asked: "In your dish or on the side?" Valid answers: "inside", "adentro", "en su platillo", "on top", "encima", "on the side", "aparte", "al lado", "both". Return exact spoken words; otherwise [OTHER].',
        matchesChoice: (n) => PLACEMENT_OK_RE.test(n),
      }
    case 'coffee_type':
    case 'coffee_condiments':
    case 'coffee_type_and_condiments':
      return {
        stateLabel: exp.kind,
        promptHint:
          'The customer was just asked about coffee type (Regular or Café de olla) and how many creamers/sugars they want. Return exact spoken words; otherwise [OTHER].',
        matchesChoice: (n) => COFFEE_TYPE_OK_RE.test(n) || /\d|one|two|three|four|five|un[ao]?|dos|tres|cuatro|cinco/.test(n),
      }
    case 'high_qty':
    case 'sopes_confirm':
    case 'burrito_confirm':
      return {
        stateLabel: exp.kind,
        promptHint:
          'The customer was just asked a quick yes/no confirmation question. Valid answers include "yes", "sí", "correct", "no", or a corrected quantity/item. Return exact spoken words; otherwise [OTHER].',
        matchesChoice: (n) => CONFIRM_YESNO_OK_RE.test(n) || /\d|one|two|three|four|five|un[ao]?|dos|tres|cuatro|cinco/.test(n),
      }
    case 'dish_for_meat':
    case 'dish':
      return {
        stateLabel: exp.kind,
        promptHint:
          'The customer was just asked which dish they want at Tacos Gavilan: tacos, burrito, quesadilla, mulita, sope, torta, plato, Taco Plate, Super Nachos. Return exact spoken words; otherwise [OTHER].',
        matchesChoice: (n) => DISH_SWITCH_RE.test(n),
      }
    case 'drink_or_dessert':
      return {
        stateLabel: 'drink_or_dessert',
        promptHint:
          'The customer was just asked: "Any drink or dessert?" Valid answers include a drink (Horchata, Jamaica, Tamarindo, Piña, Coke, Diet Coke, Sprite, Fanta, Lemonade, Iced Tea, Water, Champurrado, Café de olla — usually 1 or 2 medium/large drinks; do NOT mishear "una horchata grande" + headset beep as "solo 8 te grande" or "8 iced teas"), a dessert (flan, cheesecake), another menu dish, or "no", "no gracias", "es todo", "that\'s all". Return exact spoken words; otherwise [OTHER].',
        matchesChoice: () => true,
      }
    case 'close_condiments':
      return {
        stateLabel: 'close_condiments',
        promptHint:
          'The customer was just asked: "It already comes with condiments — need anything extra?" Valid short answers are often: "no", "no, thank you", "nope", "nothing else", "that\'s it", "all set", "no, I\'m all set", "order is all set", "es todo", "no, está bien", "está bien", "gracias", "no gracias", "yes", "sí", "beans", "side of beans", "free beans", "frijoles", "limes", "lemons", "more limes", "limones", "salsa verde", "salsa roja", "green salsa", "red salsa", "grilled onions", "cebolla asada", "jalapeños", "pickled jalapeños", "onions and cilantro", "cebolla y cilantro", "sour cream", "guacamole", "cheese". Do NOT confuse "beans" with "pizza" or "peas", do NOT confuse "limes"/"lemons" with "limits"/"lines", and do NOT confuse "no" or "all set" with unrelated nouns like "banana" or "quarters". Return exact spoken words; otherwise [OTHER].',
        matchesChoice: (n) => CLOSE_EXTRA_OK_RE.test(n),
      }
    default:
      return null
  }
}

/**
 * Decide en `0 ms` si una transcripción corta no encaja con el estado actual del menú y amerita
 * re-verificación rápida del WAV en RAM usando `buildContextualEarSpec`.
 */
export function isOutOfContextForActiveState(text: string, exp: ActiveEarExpectation | null): boolean {
  if (!exp || exp.kind === 'open_menu') return false
  const clean = String(text || '').trim()
  if (!clean) return false
  if (clean.includes('?')) return false
  if (GLOBAL_NEVER_INTERCEPT_RE.test(clean)) return false
  const norm = normalizeKoreText(clean)
  const words = norm.split(/\s+/).filter(Boolean)
  if (words.length === 0 || words.length > 4) return false

  // Si el cliente nombra cualquier platillo principal o bebida real del menú (salvo confusión corn/pollo en tortilla),
  // JAMÁS forzarlo a condimento (fix #1166: "el burrito de asada" -> "cebolla asada" en close_condiments).
  if (exp.kind !== 'tortilla' && DISH_SWITCH_RE.test(norm)) return false

  const spec = buildContextualEarSpec(exp)
  if (!spec) return false
  return !spec.matchesChoice(norm)
}

/**
 * Infiere el idioma del turno del cliente para `micro_ack` (`"One quick sec."` vs `"Un segundito."`),
 * evitando mezclar `"Un segundito."` en órdenes en inglés cuando `transcriber` no mandó `langHint` (`#893`).
 */
export function detectCustomerTurnLang(
  text: string,
  langHint?: KoreLang | null,
  fallback: KoreLang = 'es'
): KoreLang {
  if (langHint === 'en' || langHint === 'es') return langHint
  const enScore = (
    text.match(
      /\b(?:can\s+i|could\s+i|i(?:'ll|'d)\s+(?:get|like|have)|i\s+want|i\s+need|let\s+me\s+get|give\s+me|may\s+i|have|get|one|two|three|four|five|six|only|just|them|cheese|jack\s+cheese|please|thank\s+you|thanks|with|without|no\s+ice|light\s+ice|easy|on\s+the\s+side|on\s+top|that'?s\s+(?:it|all)|all\s+set|nothing\s+else|large|medium|regular|chicken|steak|what\s+does|what'?s\s+in|hello|excuse\s+me|hi)\b/gi
    ) || []
  ).length
  const esScore = (
    text.match(
      /[¿¡ñáéíóú]|\b(?:quiero|quisiera|dame|me\s+das?|me\s+puedes|por\s+favor|gracias|es\s+todo|ser[ií]a\s+todo|mediana|grande|sin\s+hielo|poco\s+hielo|aparte|encima|pollo|buenas|hola|perd[oó]n|tienen|pueden|una\s+torta|un\s+burrito|unos\s+tacos|una\s+quesadilla|una\s+mulita|un\s+sope|un\s+plato|unos\s+nachos)\b/gi
    ) || []
  ).length
  if (enScore > esScore) return 'en'
  if (esScore > enScore) return 'es'
  return fallback
}
