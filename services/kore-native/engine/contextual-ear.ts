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
 *
 * @notes
 * - `v1.6.40` (`A5b`): Cero intercambio forzado de palabras (*Zero Forced Word-Swapping*). Amplía `SALSA_COLOR_OK_RE`
 *   con colocación/combinación/negación (`aparte`, `on the side`, `los dos`, `las dos`, `ambas`, `ambos`, `both`,
 *   `ninguna`, `sin salsa`, `no salsa`, `nada`, `none`) para pasar `matchesChoice` en `0 ms` (`#208` `"Aparte, los dos."`),
 *   protege tokens claros de orden (`regular`, `super`, `aparte`, `extra`, `L887`), y exige transcripción 100% verbatim
 *   con retorno `[OTHER]` en todos los `promptHint` cuando el audio no coincide fonéticamente con las opciones.
 * - `v1.6.50` (fix auditoría `#39`): exporta `isStrictClosingBareYesExpectation` + `resolveContextualEarSpecForReverify`
 *   (mapeando `open_menu` tras pregunta de cierre a `close_condiments` en re-verificación sin alterar `isOutOfContextForActiveState`),
 *   agrega `zero` y plurales comunes a `DRINK_OR_DESSERT_OK_RE`, y acepta `"that's it"`/`"thats it"` en `CLOSE_EXTRA_OK_RE`.
 * - `v1.6.51` (auditoría 8:30 PM `#3 003b3ddf` y `#4 c1be2657`): bloquea que `Contextual-ear(meat)` reescriba
 *   fragmentos fonéticos de `"regular"`/`"super"`/`"mediana"`/`"grande"` (`"ular" -> "De pollo"`), y agrega
 *   `shouldReverifyBareYesOnClosing` para evitar gastar `~972 ms` re-verificando `"Yes."`/`"Sí."` tras
 *   `"¿Sería todo por hoy?"` / `"Is that everything?"` (preservando la re-verificación tras `"Anything else?"`).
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
  /\b(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|vampiros?|huevos?|eggs?|mexicana|rancheros?|breakfast|desayuno|champurrado|caf[eé]|coffee|horchata|jamaica|hibiscus|har[\s-]*my[\s-]*ka|harmyka|jamyka|tamarindo|pi[ñn]a|sprite|fanta|coke|coca|diet\s+coke|coke\s+zero|lemonade|limonada|iced\s+tea|tea|t[eé]|flan|cheesecake|water|agua)\b/i

const TORTILLA_OK_RE =
  /\b(?:corn|maiz|mais|flour|harina|both|ambas|las\s+dos|los\s+dos|half|mitad|none|ninguna|no\s+tortillas?|sin\s+tortillas?)\b/i

const MEAT_OK_RE =
  /\b(?:asada|steak|beef|pastor|pollo|chicken|carnitas|pork|cabeza|lengua|tongue|buche|chorizo|jamon|ham|salchicha|sausage|milanesa|cubana|queso|cheese|veggie|vegetarian|vegetariano|vegetariana|meatless|no\s+meat|sin\s+carne|solo\s+frijol(?:\s+y\s+queso)?|frijol(?:es)?(?:\s+(?:y|con)\s+queso)?|beans?(?:\s+and\s+cheese)?|arroz|rice|mexicana|a\s+la\s+mexicana|rancheros?|huevos?|eggs?|ninguna|none|same|igual|misma|mismo)\b/i

const TIER_OK_RE =
  /\b(?:regular|normal|sencill[ao]|super|supreme|suprem[ao]|guacamole|guac|crema|sour\s*cream|queso|cheese|sin|no|plain)\b/i

const DRINK_SIZE_OK_RE =
  /\b(?:medium|mediana|mediano|med|large|grande|lg|regular|small|chica|chico|sm|22|32|16)\b/i

const DRINK_FLAVOR_OK_RE =
  /\b(?:horchata|jamaica|hibiscus|har[\s-]*my[\s-]*ka|harmyka|ha[\s-]*my[\s-]*ka|jamyka|tamarindo|tamarind|pina|pineapple|coca|coke|diet\s+coke|pepsi|sprite|fanta|jarritos?|sidral|sangria|lemonade|limonada|iced\s+tea|tea|agua|water|champurrado|cafe|coffee|de\s+la\s+olla|ninguna|none|no)\b/i

const SALSA_COLOR_OK_RE =
  /\b(?:verdes?|green|roj[oa]s?|red|both|ambas|ambos|las\s+dos|los\s+dos|de\s+las\s+dos|de\s+los\s+dos|mix|mixed|mitad\s+y\s+mitad|aparte|on\s+the\s+side|on\s+side|al\s+lado|a\s+un\s+lado|por\s+separado|separad[oa]s?|adentro|dentro|inside|encima|on\s+top|none|ningun[oa]|neither|nada|nothing|no\s+salsas?|sin\s+salsas?|mild|hot|spicy|picos[oa]|yes|si|no|sin)\b/i

const CLEAR_CROSS_STATE_ORDER_TOKEN_RE =
  /\b(?:regular|super|supreme|aparte|on\s+the\s+side|al\s+lado|adentro|inside|encima|on\s+top|con\s+todo|extra|doble|double)\b/i

/** Fragmentos recortados de `"regular"`/`"super"`/`"mediana"`/`"grande"` que JAMÁS deben reescribirse como carne (Auto #4 `c1be2657`). */
const TIER_OR_SIZE_CLIPPED_FRAGMENT_RE =
  /^(?:ular|gular|egular|uper|diana|iana|ande|rande)[.!?]*$/i

/** Preguntas abiertas donde un `"Yes."`/`"Sí."` aislado sigue siendo ambiguo (ej. `131428`: `"Anything else?"` + `"That's it."`). */
export const AMBIGUOUS_ANYTHING_ELSE_PROMPT_RE =
  /(?:¿\s*algo\s+m[aá]s(?:\s+para\s+su\s+orden)?|¿\s*qu[eé]\s+m[aá]s\s+le\s+(?:pongo|agrego)|anything\s+else(?:\s+(?:for\s+(?:you|your\s+order)|i\s+can\s+get\s+you))?|what\s+else(?:\s+can\s+i\s+get\s+you)?)\s*\?\s*$/i

/**
 * Verdadero únicamente cuando un `"Sí."`/`"Yes."` aislado en cierre es realmente ambiguo (tras `"Anything else?"` / `"¿Algo más?"`),
 * omitiendo la re-verificación lenta (~972 ms) tras preguntas explícitas sí/no como `"¿Sería todo por hoy?"` (`003b3ddf`).
 */
export function shouldReverifyBareYesOnClosing(
  exp: ActiveEarExpectation | null | undefined,
  fallbackPrompt?: string
): boolean {
  if (!isStrictClosingBareYesExpectation(exp, fallbackPrompt)) return false
  const promptText = (exp?.lastKoreText || fallbackPrompt || '').trim()
  if (!promptText) return false
  return AMBIGUOUS_ANYTHING_ELSE_PROMPT_RE.test(promptText)
}

const STRICT_VERBATIM_EAR_RULE =
  'CRITICAL ASR RULE — ZERO WORD-SWAPPING: Transcribe VERBATIM what was actually spoken in the audio. Use the pending question ONLY to resolve genuinely ambiguous acoustics, NEVER to substitute or invent an expected choice when the speaker actually said something else (such as "aparte", "on the side", "regular", "super", "extra", or another menu item). If the speaker clearly said words that do not phonetically match the expected choices, return [OTHER].'

const EGG_STYLE_OK_RE =
  /\b(?:over\s+easy|sunny\s+side|scrambled|revueltos?|medium\s+well|well\s+done|no\s+yolk|sin\s+yema|aparte|separate|encima|on\s+top|normal|regular|asada|pollo|chorizo|jamon|ham|salchicha|sausage|a\s+la\s+mexicana|mexicana|rancheros?|queso)\b/i

const PLACEMENT_OK_RE =
  /\b(?:inside|adentro|dentro|en\s+su\s+platillo|on\s+top|encima|arriba|on\s+the\s+chips|todo\s+encima|side|aparte|al\s+lado|a\s+un\s+lado|separad[oa]|separate|both|todo|all|everything|yes|si|no|igual|same|crema|sour\s*cream|cream|guac|guacamole|aguacate|avocado|queso|cheese|nacho\s+cheese|salsa|cebolla|onion|cilantro|normal|regular|no\s+crema|no\s+guac|sin\s+crema|sin\s+guacamole|sin\s+queso)\b/i

const COFFEE_TYPE_OK_RE =
  /\b(?:regular|normal|de\s+la\s+olla|olla|black|negro|solo|crema|creamer|azucar|sugar|splenda|coffee|cafe|side|aparte|al\s+lado|none|ningun[ao]|nothing|nada|no|zero|cero)\b/i

const CONFIRM_YESNO_OK_RE =
  /\b(?:si|yes|yeah|yep|yup|claro|sure|correcto|correct|ok|okay|okey|no|nope|nah|gracias|thanks|thank\s+you|todo|all|set|fine|good|bien|solo|solamente|nada)\b/i

const CLOSE_EXTRA_OK_RE =
  /\b(?:no|nope|nah|si|yes|yeah|yep|gracias|thanks|thank\s+you|todo|all|set|fine|good|bien|that'?s\s+(?:it|all|everything)|extra|salsas?|verde|roja|green|red|frijol(?:es)?|beans?|cebolla|onions?|cilantro|jalape[ñn]os?|chiles?|limon(?:es)?|limes?|lemons?|vinagre|pickled|crema|guac(?:amole)?|aguacate|queso|cheese|arroz|rice|tortillas?|chips|nada|nothing|ningun[ao]|solo|solamente|nomas|no\s+mas)\b/i

const DRINK_OR_DESSERT_OK_RE =
  /\b(?:no|nope|nah|si|yes|yeah|yep|yup|claro|sure|ok|okay|okey|gracias|thanks|thank\s+you|todo|eso|nomas|no\s+mas|nada|nothing|none|ningun[ao]?|all|set|good|fine|bien|solo|solamente|just|only|comida|food|orden|order|horchatas?|jamaicas?|hibiscus|har[\s-]*my[\s-]*ka|harmyka|ha[\s-]*my[\s-]*ka|jamyka|tamarindos?|tamarind|pina|pineapple|cocas?|cokes?|diet|zero|pepsis?|sprites?|fantas?|jarritos?|sidral|sangrias?|lemonades?|limonadas?|iced\s+teas?|teas?|te|aguas?|fresca|water|botella|bottle|bottled|vaso|cup|champurrados?|cafes?|coffees?|de\s+la\s+olla|olla|bebidas?|drinks?|sodas?|refrescos?|flans?|flanes|cheesecakes?|postres?|desserts?|mediana|mediano|medium|med|grande|large|lg|regular|chica|chico|small|hielo|ice|tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|vampiros?|huevos?|eggs?|mexicana|rancheros?|breakfast|desayuno|asada|steak|pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo|jamon|ham|salchicha|sausage|milanesa|cubana|veggie|vegetarian[oa]?|no\s+meat|sin\s+carne|frijol(?:es)?|beans?|arroz|rice|queso|cheese|crema|cream|guac(?:amole)?|aguacate|salsas?|verde|roja|green|red|cebolla|onions?|cilantro|chiles?|jalape[ñn]os?|limon(?:es)?|limes?|lemons?|tortillas?|maiz|harina|corn|flour|chips|aparte|side|extra)\b/i

export const CLOSING_FOLLOWUP_PROMPT_RE =
  /(?:¿\s*algo\s+m[aá]s(?:\s+para\s+su\s+orden)?|¿\s*qu[eé]\s+m[aá]s\s+le\s+(?:pongo|agrego)|¿\s*(?:le\s+gustar[ií]a\s+agregar\s+algo\s+m[aá]s\s+o\s+)?(?:eso\s+)?ser[ií]a\s+todo(?:\s+por\s+hoy)?|¿\s*es\s+todo|anything\s+else(?:\s+for\s+(?:you|your\s+order))?|what\s+else(?:\s+can\s+i\s+get\s+you)?|is\s+that\s+(?:it|all|everything)|would\s+you\s+like\s+to\s+add\s+anything\s+else[^?]*|will\s+that\s+complete\s+your\s+order)\s*\?\s*$/i

const SHORT_ANSWER_EXPECTATION_KINDS = new Set<ActiveEarExpectation['kind']>([
  'close_condiments',
  'drink_or_dessert',
  'drink_size',
  'tortilla',
  'salsa_color',
  'tier',
  'nachos_placement',
  'condiment_placement',
  'high_qty',
  'sopes_confirm',
  'burrito_confirm',
])

export function isClosingTurnExpectation(
  exp: ActiveEarExpectation | null | undefined,
  fallbackPrompt?: string
): boolean {
  if (!exp) return Boolean(fallbackPrompt && CLOSING_FOLLOWUP_PROMPT_RE.test(fallbackPrompt.trim()))
  if (exp.kind === 'close_condiments' || exp.kind === 'drink_or_dessert') return true
  if (exp.kind === 'open_menu') {
    if (exp.afterClosingPrompt) return true
    const promptText = (exp.lastKoreText || fallbackPrompt || '').trim()
    return Boolean(promptText && CLOSING_FOLLOWUP_PROMPT_RE.test(promptText))
  }
  return false
}

/**
 * Verdadero únicamente en cierres estrictos (`close_condiments` o `open_menu` tras `"Anything else?"`/`"¿Algo más?"`),
 * excluyendo `drink_or_dessert` para no confundir un `"Yes"` legítimo con un cierre truncado (`131428` / `#826`).
 */
export function isStrictClosingBareYesExpectation(
  exp: ActiveEarExpectation | null | undefined,
  fallbackPrompt?: string
): boolean {
  if (!exp) return false
  if (exp.kind === 'close_condiments') return true
  if (exp.kind === 'open_menu') {
    if (exp.afterClosingPrompt) return true
    const promptText = (exp.lastKoreText || fallbackPrompt || '').trim()
    return Boolean(promptText && CLOSING_FOLLOWUP_PROMPT_RE.test(promptText))
  }
  return false
}

/**
 * Resuelve el `ContextualEarSpec` efectivo para `reverifyContextualFinal`:
 * si `exp.kind === 'open_menu'` pero el turno previo fue una pregunta de cierre estricta
 * (`afterClosingPrompt` o `CLOSING_FOLLOWUP_PROMPT_RE`), usa `close_condiments` sin alterar `isOutOfContextForActiveState`.
 */
export function resolveContextualEarSpecForReverify(
  exp: ActiveEarExpectation | null | undefined,
  fallbackPrompt?: string
): ContextualEarSpec | null {
  if (!exp) return null
  if (exp.kind === 'open_menu' && isStrictClosingBareYesExpectation(exp, fallbackPrompt)) {
    return buildContextualEarSpec({ ...exp, kind: 'close_condiments' })
  }
  return buildContextualEarSpec(exp)
}

// v1.6.42 (#824): preguntas sí/no de oferta puntual ("Would you like to add one to your order?") admiten respuestas cortas/suaves ("Yes", "Make that two")
const OFFER_YESNO_PROMPT_RE =
  /(?:would\s+you\s+like\s+(?:to\s+add\b|one\b|those\b|that\b)[^?]*|want\s+(?:me\s+)?to\s+add\b[^?]*|¿\s*(?:le\s+gustar[ií]a|quiere|desea)\s+(?:(?:que\s+(?:le\s+)?)?agreg\w*|un[ao]?\b|es[oa]s?\b)[^?]*|¿\s*(?:lo|la|los|las)\s+agregamos[^?]*|¿\s*se\s+(?:lo|la|los|las)\s+agrego[^?]*)\?\s*$/i

export function isShortAnswerOrClosingExpectation(
  exp: ActiveEarExpectation | null | undefined,
  fallbackPrompt?: string
): boolean {
  if (exp && SHORT_ANSWER_EXPECTATION_KINDS.has(exp.kind)) return true
  const promptText = (exp?.lastKoreText || fallbackPrompt || '').trim()
  if (promptText && OFFER_YESNO_PROMPT_RE.test(promptText)) return true
  return isClosingTurnExpectation(exp, fallbackPrompt)
}

/** Construye la guía contextual exacta para el oído de respaldo según el paso activo del menú. */
export function buildContextualEarSpec(exp: ActiveEarExpectation | null): ContextualEarSpec | null {
  if (!exp || exp.kind === 'open_menu') return null
  switch (exp.kind) {
    case 'tortilla':
      return {
        stateLabel: 'tortilla',
        promptHint: `Context: The customer was just asked "Corn or flour tortillas?". Expected tortilla choices if acoustically matching: "corn", "maíz", "flour", "harina", "both", "half and half", "mitad y mitad", "no tortillas", or "sin tortillas" (do NOT confuse "corn" with "pollo"). ${STRICT_VERBATIM_EAR_RULE}`,
        matchesChoice: (n) => TORTILLA_OK_RE.test(n),
      }
    case 'drink_size':
      return {
        stateLabel: 'drink_size',
        promptHint: `Context: The customer was just asked for drink size ("Medium or Large?"). Expected size choices if acoustically matching: "medium", "mediana", "mediano", "large", "grande", "regular", "small", "chica". ${STRICT_VERBATIM_EAR_RULE}`,
        matchesChoice: (n) => DRINK_SIZE_OK_RE.test(n),
      }
    case 'drink_flavor':
      return {
        stateLabel: 'drink_flavor',
        promptHint: `Context: The customer was just asked which drink flavor they want at Tacos Gavilan. Expected drinks if acoustically matching: Horchata, Jamaica (often pronounced "har-my-ka" or "hibiscus" in English), Tamarindo, Piña, Coca-Cola/Coke, Diet Coke, Sprite, Fanta, Lemonade, Iced Tea, Water, Champurrado, Café de olla. ${STRICT_VERBATIM_EAR_RULE}`,
        matchesChoice: (n) => DRINK_FLAVOR_OK_RE.test(n),
      }
    case 'tier':
      return {
        stateLabel: 'tier',
        promptHint: `Context: The customer was just asked "Regular or Super?". Expected tier answers if acoustically matching: "regular", "normal", "sencillo", "super", "supreme", or modifiers ("no sour cream", "sin crema"). ${STRICT_VERBATIM_EAR_RULE}`,
        matchesChoice: (n) => TIER_OK_RE.test(n),
      }
    case 'breakfast_burrito':
      return {
        stateLabel: 'breakfast_burrito',
        promptHint: `Context: The customer was just asked which breakfast burrito or egg dish they want at Tacos Gavilan. Expected options if acoustically matching: chorizo, jamón/ham, asada, salchicha/sausage, a la mexicana (huevos a la mexicana), rancheros (huevos rancheros), huevo con queso / egg and cheese, no meat, sin carne, veggie, vegetariano, solo frijol y queso, beans and cheese (never tripa or fajita; do NOT confuse "no meat" with "de pastor", and preserve valid Spanish replies like "A la mexicana", "rancheros", or "Sí, un champurrado"). ${STRICT_VERBATIM_EAR_RULE}`,
        matchesChoice: (n) => MEAT_OK_RE.test(n),
      }
    case 'meat':
    case 'meat_and_tier':
      return {
        stateLabel: exp.kind,
        promptHint: `Context: The customer was just asked which meat they want at Tacos Gavilan. Expected options if acoustically matching: asada, carne asada, pastor, al pastor, pollo, chicken, carnitas, cabeza, lengua, buche, chorizo, jamón, salchicha, milanesa, cubana, solo queso, no meat, sin carne, veggie, vegetariano, solo frijol y queso, beans and cheese, a la mexicana, rancheros (never tripa or fajita; do NOT mishear "no meat" as "de pastor"). ${STRICT_VERBATIM_EAR_RULE}`,
        matchesChoice: (n) => MEAT_OK_RE.test(n),
      }
    case 'salsa_color':
      return {
        stateLabel: 'salsa_color',
        promptHint: `Context: The customer was just asked "Green or red salsa?". Expected salsa answers if acoustically matching: "green", "verde", "red", "roja", "both", "ambas", "ambos", "las dos", "los dos", "aparte", "aparte los dos", "las dos aparte", "on the side", "both on the side", "ninguna", "nada", "none", "no salsa", "sin salsa". NEVER rewrite "aparte", "regular", or any non-matching word into "verde" or "roja"! ${STRICT_VERBATIM_EAR_RULE}`,
        matchesChoice: (n) => SALSA_COLOR_OK_RE.test(n),
      }
    case 'egg_style':
      return {
        stateLabel: 'egg_style',
        promptHint: `Context: The customer was just asked how they want their eggs cooked. Expected egg styles if acoustically matching: scrambled/revueltos, over easy, sunny side up, medium well, well done, no yolk, or separate on top / aparte. ${STRICT_VERBATIM_EAR_RULE}`,
        matchesChoice: (n) => EGG_STYLE_OK_RE.test(n),
      }
    case 'nachos_placement':
      return {
        stateLabel: 'nachos_placement',
        promptHint: `Context: The customer was just asked whether they want sour cream, guacamole, and cheese on top or on the side for Super Nachos. Expected answers if acoustically matching: "on top", "encima", "adentro", "on the side", "aparte", "al lado", "all on the side", "todo aparte", "yes", "sí", "no", "same", "igual", or naming specific items ("guacamole on the side", "sour cream and cheese on the side"). ${STRICT_VERBATIM_EAR_RULE}`,
        matchesChoice: (n) => PLACEMENT_OK_RE.test(n),
      }
    case 'condiment_placement':
      return {
        stateLabel: 'condiment_placement',
        promptHint: `Context: The customer was just asked "In your dish or on the side?". Expected answers if acoustically matching: "inside", "adentro", "en su platillo", "on top", "encima", "on the side", "aparte", "al lado", "both". ${STRICT_VERBATIM_EAR_RULE}`,
        matchesChoice: (n) => PLACEMENT_OK_RE.test(n),
      }
    case 'coffee_type':
    case 'coffee_condiments':
    case 'coffee_type_and_condiments':
      return {
        stateLabel: exp.kind,
        promptHint: `Context: The customer was just asked about coffee type (Regular or Café de olla) and how many creamers/sugars they want. ${STRICT_VERBATIM_EAR_RULE}`,
        matchesChoice: (n) => COFFEE_TYPE_OK_RE.test(n) || /\b(?:\d+|one|two|three|four|five|un[ao]?|dos|tres|cuatro|cinco)\b/.test(n),
      }
    case 'high_qty':
    case 'sopes_confirm':
    case 'burrito_confirm':
      return {
        stateLabel: exp.kind,
        promptHint: `Context: The customer was just asked a quick yes/no confirmation question ("yes", "sí", "correct", "no", or a corrected quantity/item). ${STRICT_VERBATIM_EAR_RULE}`,
        matchesChoice: (n) => CONFIRM_YESNO_OK_RE.test(n) || /\b(?:\d+|one|two|three|four|five|un[ao]?|dos|tres|cuatro|cinco)\b/.test(n),
      }
    case 'dish_for_meat':
    case 'dish':
      return {
        stateLabel: exp.kind,
        promptHint: `Context: The customer was just asked which dish they want at Tacos Gavilan (tacos, burrito, quesadilla, mulita, sope, torta, plato, Taco Plate, Super Nachos). ${STRICT_VERBATIM_EAR_RULE}`,
        matchesChoice: (n) => DISH_SWITCH_RE.test(n),
      }
    case 'drink_or_dessert':
      return {
        stateLabel: 'drink_or_dessert',
        promptHint: `Context: The customer was just asked "Any drink or dessert?". Expected answers if acoustically matching include a drink (Horchata, Jamaica — also spoken with English accent "har-my-ka" or "hibiscus" — Tamarindo, Piña, Coke, Diet Coke, Coke Zero, Sprite, Fanta, Lemonade, Iced Tea, Water, Champurrado, Café de olla — do NOT mishear "una horchata grande" + headset beep as "solo 8 te grande" or "8 iced teas", and NEVER rewrite salsa/condiment words like "green salsa" into "Horchata"), a dessert (flan, cheesecake), another menu dish ("A la mexicana", "rancheros", tacos, burritos), or declining/closing ("no", "no gracias", "solo la comida", "just the food", "es todo", "nomás eso", "that's all"). ${STRICT_VERBATIM_EAR_RULE}`,
        matchesChoice: (n) => DRINK_OR_DESSERT_OK_RE.test(n),
      }
    case 'close_condiments':
      return {
        stateLabel: 'close_condiments',
        promptHint: `Context: The customer was just asked whether that completes their order (they may close, decline condiments, or request an explicit condiment/extra). Expected short answers if acoustically matching: "no", "no, thank you", "nope", "nothing else", "that's it", "all set", "no, I'm all set", "order is all set", "es todo", "no, está bien", "está bien", "gracias", "no gracias", "yes", "sí", "beans", "side of beans", "free beans", "frijoles", "limes", "lemons", "more limes", "limones", "salsa verde", "salsa roja", "green salsa", "red salsa", "grilled onions", "cebolla asada", "jalapeños", "pickled jalapeños", "onions and cilantro", "cebolla y cilantro", "sour cream", "guacamole", "cheese" (do NOT confuse "beans" with "pizza" or "peas", "limes"/"lemons" with "limits"/"lines", or "no"/"all set" with "banana" or "quarters"). ${STRICT_VERBATIM_EAR_RULE}`,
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
  // o un token claro de modificador/tamaño/colocación de orden ("regular", "super", "aparte", "on the side", "extra", L887),
  // JAMÁS forzarlo a una opción de otro estado (fix #1166 + v1.6.40 A5b #208/L887).
  if (exp.kind !== 'tortilla' && (DISH_SWITCH_RE.test(norm) || CLEAR_CROSS_STATE_ORDER_TOKEN_RE.test(norm))) {
    return false
  }
  // v1.6.51 (Auto #4 c1be2657) + v1.6.54 (#15/#16): jamás permitir que "ular"/"gular"/"uper" se reescriba como carne NI que en `tier`/`drink_size` se intercambie a "super"
  if (
    (exp.kind === 'meat' ||
      exp.kind === 'meat_and_tier' ||
      exp.kind === 'breakfast_burrito' ||
      exp.kind === 'tier' ||
      exp.kind === 'drink_size') &&
    TIER_OR_SIZE_CLIPPED_FRAGMENT_RE.test(norm)
  ) {
    return false
  }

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
      /[¿¡ñáéíóú]|\b(?:quiero|quisiera|dame|me\s+das?|me\s+puedes|por\s+favor|gracias|es\s+todo|ser[ií]a\s+todo|mediana|grande|sin\s+hielo|poco\s+hielo|aparte|encima|pollo|asada|pastor|horchata|jamaica|salsa|ma[ií]z|harina|uno|una|dos|tres|cuatro|cinco|seis|buenas|hola|perd[oó]n|tienen|pueden|una\s+torta|un\s+burrito|unos\s+tacos|una\s+quesadilla|una\s+mulita|un\s+sope|un\s+plato|unos\s+nachos)\b/gi
    ) || []
  ).length
  if (enScore > esScore) return 'en'
  if (esScore > enScore) return 'es'
  return fallback
}
