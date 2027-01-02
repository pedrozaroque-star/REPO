/**
 * @module lib/drive-thru-kore-order
 * @description Motor de orden PURO e isomórfico (servidor + navegador) del simulador "Kore Drive-Thru" de Tacos Gavilan.
 * Convierte las llamadas a herramientas (function calls) de la asistente de voz Kore (Gemini Live API `gemini-3.8-live`)
 * en un ticket en vivo validado contra el menú REAL de la sucursal (`app_menu_cache` -> `KoreMenuItem[]`), con
 * precios reales, modificadores reales de Toast y totales en centavos enteros (USD).
 *
 * @businessRules
 * - **Nunca inventa productos ni precios**: todo `add_item` se resuelve contra `KoreMenuItem[]`; si no existe o es ambiguo
 *   (ej. "horchata" sin tamaño, "taco" sin carne) regresa `ok:false` + sugerencias REALES del menú para que Kore pregunte.
 * - **Coincidencia tolerante (fuzzy matching)**: mayúsculas/minúsculas, acentos (`Piña`/`Pina`, `Jalapeños`), plurales,
 *   sinónimos ES/EN (horchata/rice water, agua de jamaica/hibiscus, coca/coke, crema/sour cream, harina/flour, maíz/corn),
 *   tamaños (`mediana`=Medium 22 oz, `grande`=Large 32 oz; no existe tamaño chico) y errores de 1–2 letras (Levenshtein).
 * - **Modificadores validados contra `modifierGroups` de Toast**: mínimo/máximo/requerido por grupo (ej. Taco Plate exige
 *   EXACTAMENTE 3 tacos en "Taco Choice"; Super Nachos exige "Queso Modifiers"; Platos exigen "Tortillas"). Se permiten
 *   repeticiones en grupos multi-selección (ej. Taco Plate con 3 Taco Asada; Agua Choice 3 de 4 sabores).
 * - **Receta Oficial Tacos Gavilan — Verdura y Salsas SIEMPRE Aparte ($0.00), "Adentro", "Con Todo", "Con Chile" y "Con Cebolla"**:
 *   * En Tacos Gavilan NINGÚN platillo (tacos, burritos regulares o super, mulitas, quesadillas, tortas, sopes, nachos, platos)
 *     lleva verdura (`cebolla y cilantro`) ni salsa adentro por defecto — SIEMPRE van aparte al lado gratis (`$0.00`).
 *     Por ello `computeCondimentOrSalsaQuestionExtra` retorna `{}` (cero interrogatorio proactivo de condimentos/salsa en
 *     órdenes normales, regla `005db69a` del dueño, restaurando los Fast Clips en `< 150 ms`).
 *   * Los condimentos gratis viven en "Side Condiments" (Salsa Roja, Salsa Verde, Onions & Cilantro, Limes, Pickled Jalapeños),
 *     en `Prep Options` (`Con Cebolla` GUID real Toast `7042d2b1-ee6f-4d78-997d-aa15e9114728` solo cebolla sin cilantro, y
 *     `Con Cilantro` solo cilantro), más las cortesías universales **Cebolla Asada** y **Frijol de la Olla** (`$0.00`).
 *   * Cuando el cliente pide explícitamente condimentos o salsa adentro (`"con cebolla y cilantro adentro"`, `"con salsa verde adentro"`,
 *     `"con verdura adentro"`, `"con todo adentro"`), se registran los modificadores adentro sin confundirlos con `"aparte"`.
 *   * Además:
 *     (a) Si el cliente pide `"con todo"` / `"con todo adentro"`, el motor agrega el modificador real `Onions & Cilantro` (`$0.00`) y marca
 *         `needsSalsaChoice: true` para preguntar obligatoriamente `"¿Con salsa verde o salsa roja?"` antes de confirmar.
 *     (b) Si el cliente dice `"con chile"` / `"con salsa"` / `"con picante"` sin color, JAMÁS mapea a `Pickled Jalapeños`
 *         (solo `"jalapeños"` / `"chiles en vinagre"` / `"chiles curtidos"` mapean a `Pickled Jalapeños`); marca `needsSalsaChoice: true`
 *         para preguntar `"¿Con salsa verde o salsa roja?"`.
 *     (c) Candados deterministas `Regular`, `clarify_regular_or_super` y `clarify_drink_size`: si el turno del cliente dice
 *         explícitamente `"regular"` sin `"super"`, bloquea alucinaciones `Super`; si pide bebidas multi-tamaño (Aguas Frescas,
 *         sodas de fuente, Iced Tea) sin tamaño explícito, JAMÁS asume `Medium` y exige `clarify_drink_size` con precios reales
 *         de la tienda (bebidas de tamaño único como `Mexican Coke`, `Jarritos`, `Bottled Water` pasan directo).
 * - **Cantidades**: enteros de 1 a 999 por línea (`KORE_MAX_LINE_QUANTITY`) y máximo 2,000 piezas por orden (`KORE_MAX_ORDER_ITEMS`); 0, negativos,
 *   decimales, NaN o texto inválido se rechazan sin tocar el ticket.
 * - **Dinero en centavos enteros**: `computeKoreTotals` calcula subtotal/impuesto/total con enteros (tasa en puntos base,
 *   redondeo half-up), sin errores de punto flotante, sin NaN/Infinity; carrito vacío = 0.
 * - **Estados**: `building` -> `confirmed` (confirm_order) / `cancelled` (cancel_order), más cierre automático de carril
 *   con `end_session` (`should_end_session: true`) cuando la orden ya fue confirmada y el cliente indica que no falta nada,
 *   o tras despachar a un repartidor a Ventana 2 o despedir una orden cancelada/EBT (rechaza con `nothing_to_close` si el
 *   ticket está vacío, sin repartidor y no cancelado). Modificar una orden confirmada la reabre (`building`).
 * - **Pagos EBT (regla oficial del dueño, 2026-11-19)**: NO hay cobro EBT por Drive-Thru. Si el cliente decide pasar al
 *   comedor a pagar con EBT, Kore llama `cancel_order({ reason: "EBT: pasa al comedor" })`; el motivo se guarda en
 *   `state.cancelReason` (solo mientras la orden siga cancelada) y el resultado incluye `ebt_dining_room_only: true`.
 * - **Desayunos hasta las 2:00 PM (regla oficial del dueño, 15 sucursales)**: `isKoreBreakfastOpen(now)` evalúa la hora en
 *   `America/Los_Angeles` (06:00 <= hh:mm < 14:00). Fuera de esa ventana `add_item`/`add_items` rechazan los platillos de la
 *   categoría `Breakfast` con `error_code: 'breakfast_closed'` (`cutoff: '2:00 PM'`); bebidas como Coffee/Champurrado no se
 *   afectan. El reloj es inyectable vía `opts.now` para pruebas de bordes horarios y DST.
 * - **Intervención Automática de Cajera por Headset (`A1` — Fase 15)**: soporta metadatos limpios `KoreCashierInterventionMeta`
 *   (`headset_signal` | `cashier_mic_vad` | `verbal_cue` | `manual_button`), detector sin falsos positivos
 *   `detectKoreCashierVerbalTakeoverCue(text)` para instalaciones de un solo cable en `J7` (`Ceiling Speaker A channel`) y
 *   señales silenciosas `KORE_HUMAN_TAKEOVER_OBSERVER_CUE` / `buildKoreHumanTakeoverReleaseCue` para silenciar la voz y tools
 *   de Kore mientras continúa la transcripción pasiva de la situación anómala.
 * - **Café Regular (`Coffee` 16 oz = $2.59), Café de Olla (`16 oz` = $3.79 / `Olla 96 oz` = $25.39), Champurrado (`16 oz` = $4.09 / `Olla/Caja 96 oz` = $27.89) y Modificadores In-Store Toast POS (Fase 28)**:
 *   * `Coffee` ($2.59) es Café Regular 16 oz; `Café de olla` ($3.79) es vaso 16 oz de café tradicional con canela y `Olla Café de olla` ($25.39) es caja térmica 96 oz con 6 vasos 16 oz;
 *     `Champurrado` (`$4.09`) y `Café de olla` (`$3.79`) entran directo en vaso de `16 oz` aun si piden "mediano"/"grande"; la Caja/Olla `96 oz` solo aplica si piden explícitamente caja/box/olla/96 oz/galón/térmico (regla dueño 2026-12-13).
 *   * Los 32 SKUs de Burrito con carne (`Burritos`, `Super Burritos`, `Meat Only Burritos`, `Meat Only Super Burritos`) soportan
 *     **mitad y mitad (50%/50%)** sin cargo extra (`$0.00`) usando los GUIDs oficiales de caja Toast (`Half Asada..Carnitas`),
 *     eligiendo siempre el SKU base de mayor precio si difieren y registrando `MITAD <CARNE 1> / MITAD <CARNE 2>` en notas.
 *   * Opciones de preparación en caja (`Carne Dorada`, `Tortilla Dorada`, `Pan Dorado`, `Sope Dorado`, `Partido en Dos`, `Partido 4`)
 *     soportadas a `$0.00` con GUIDs reales de Toast POS.
 *   * **Lechuga de cortesía `$0.00` bajo pedido explícito & prohibición de jerga interna `"papelito"` (regla dueño 2026-12-14)**:
 *     por receta base, `Sopes`, `Tacos` de carne, `Burritos` de carne, `Mulitas`, `Quesadillas` y `Taco Plate` NO llevan lechuga
 *     (solo `Tortas`, `Platos` y `Taco/Burrito Vegetariano` incluyen lechuga/ensalada); PERO si el cliente pide lechuga explícitamente
 *     (arriba, adentro o aparte, o suelta al final), se otorga de cortesía a `$0.00` (`"Con Lechuga"` / `"Lechuga aparte"` en `notes` o
 *     `courtesy:item:lechuga`), y `"sin lechuga"` preventivo se acepta en 1 paso a `$0.00` sin `invalid_modifiers`.
 *   * **Prohibición determinista de "jugos" / "juices" (2026-12-17, incidente `08202155`)**: `add_item`, `add_items`, `update_item` y
 *     `search_menu` rechazan `"jugo"`/`"jugos"`/`"tres jugos"`/`"juice"`/`"jugo de naranja"`/`"orange juice"`/`"apple juice"`/`"licuado"`/`"smoothie"`
 *     antes de fuzzy-matching (preservando únicamente `"jugo de piña"`/`"pineapple juice"` -> `Agua Fresca de Piña` y `"jugo de frijol"` como modificador),
 *     ofreciendo solo Aguas Frescas y sodas reales y advirtiendo ante carrito activo que `"tres jugos"` suele ser `"es todo"` mal transcrito.
 * - Simulación pura: NADA se envía a Toast (la llave no tiene `orders:write`).
 *
 * @dataFlow
 * - Servidor: `lib/drive-thru-kore.ts` -> `mapAppMenuRowsToKoreMenu(app_menu_cache rows)` -> `KoreMenuItem[]` (respuesta de
 *   `POST /api/drive-thru/kore/session`) + `KORE_TOOL_DECLARATIONS` dentro del `setup` de Live API.
 * - Navegador: `toolCall.functionCalls[]` -> `applyKoreTool(state, menu, name, args, { taxRatePct })` -> `{ state, result }`
 *   -> `toolResponse.functionResponses[].response = result` + ticket en vivo con `computeKoreTotals(state, taxRatePct)`.
 *
 * @notes
 * - Sin imports de servidor (sin supabase, sin `node:*`): se puede importar en componentes cliente.
 * - Comparte normalización fonética STT e identificación de colisiones (`"dos nada"` / TV de fondo) con
 *   `lib/phone-agent.ts` a través del módulo puro isomórfico `lib/kore-shared-speech.ts`.
 * - `applyKoreTool` es inmutable: nunca muta el `state` recibido (seguro para React `setState`).
 * - Dinero: `price`/`unitPrice`/`lineTotal` en dólares (para mostrar) y sus espejos `*Cents` enteros (para sumar).
 *   `unitPrice` = precio por pieza INCLUYENDO modificadores; `basePrice` = precio del platillo en el menú.
 * - `line_id` secuencial legible para voz/modelo (`L1`, `L2`, ...), nunca se reutiliza dentro de la misma orden.
 * - Fiesta Platters se excluyen del menú del drive-thru en el servidor (requieren anticipación, ver KB de catering).
 * - Blindaje Ronda 2 Certificación (2026-12-14): rescate general de proteína desde `modifiers`/`variant` sobre sustantivo base
 *   antes de `resolveKoreMenuItem` + mapeo directo de `Burrito Jamon`/`Burrito Salchicha` a `Burrito Huevos con Jamon/Salchicha`,
 *   guardia anti-negación en `explicitPaidUpgradeInCall`, redirección limpia de `Taco Plate` + 1 carne + tortilla (o `plato de <carne>`)
 *   a `Plato <Carne>`, barrera de cláusulas/verbos en `hasPositiveSuperWord`, paridad de promoción de extras pagados a `Sides` y
 *   `Con/No Tomate` en `toolUpdateItem`, frases naturales de confirmación `Regular` y descarte no-op de modificadores redundantes del SKU.
 * - Blindaje Forense Teléfono 6c12c7fd (2026-12-14): (1) `add_item`, `add_items`, `update_item` y `remove_item` en `behavior: 'BLOCKING'`
 *   (<0.5 ms en RAM) para eliminar confirmaciones fantasma antes del ticket en pantalla, frases cortadas y dobles repeticiones;
 *   (2) memoria multi-turno `clarify_regular_or_super` (ventana 12 turnos, acepta respuestas de nivel sin repetir el platillo,
 *   ignora preguntas "¿cuál es la diferencia?" y mantiene barrera anti-fuga entre familias);
 *   (3) soporte de sustitución `Queso Fresco` en Sopes (`No Cotija Cheese` + nota `Con Queso Fresco` a $0.00) y bloqueo en
 *   `tryExtractSiblingSkuSwapFromModifiers` para que modificadores de queso/frijol jamás reemplacen `Sope Asada` por `Sope Queso`;
 *   (4) cierre en 2 pasos estrictos en `toolConfirmOrder` (prohibido decir "pase a la ventanilla" hasta confirmación y `end_session`).
 * - Blindaje Forense Motor POS 58 Sims (2026-12-15): `dismissedCategoryAtTurn` en `KoreOrderState` + handshake `confirmedAtVersion`
 *   en `toolEndSession`; `Coffee` `mPair` con palabras numéricas/calificadores + lectura hablada natural ES/EN y plural `flanes`;
 *   protección de SKU literal `2x Ollas Champurrado (192oz · 40 Min Prep)`; prioridad `latestTurnNorm` en `Plato` vs `Taco Plate` +
 *   guardia `"dos paquetes"` (Orden #46); aceptación de confirmación `"Sí"` tras pregunta de tier (`a0a9833a`) + `CRITICAL_VOICE_RULE`
 *   en todo `fail(...)`; anti-sobrecobro en corrección de cantidad (`7e02f040`); `1 Tortilla` vs `2 tortillas` / `doble tortilla`;
 *   modificadores inline (`queso fresco`, `tortilla sin grasa`, `una sola tortilla`); `agua al tiempo` -> `Bottled Water`;
 *   2da carne en `2/6/12 lb Meat` (`MITAD X / MITAD Y`); y sanitizador gramatical de `"papelito"`.
 * - Blindaje Minería Histórica de 40,000 Tickets Toast POS + Campo #6 LA Central (2026-12-17):
 *   (1) `Half Meat (50/50)` ($0.00, GUIDs reales Toast `Half Asada..Carnitas`) expandido de Burritos a TODAS las familias con carne
 *       (`Burritos`, `Super Burritos`, `Meat Only`, `Platos`, `Quesadillas`, `Super Quesadillas`, `Mulitas`, `Super Mulitas`,
 *       `Super Nachos` y `Tortas`, 330+ casos reales en tickets Toast);
 *   (2) sustitución de quesos en todos los platillos (`Jack <-> Nacho Cheese / Queso Amarillo`, `Queso on the chips` mal enviado en
 *       burritos, `Queso Cotija`, `Queso Fresco`, `Extra Queso Fresco` en Tortas/Sopes y `Queso Jack` en Super Nachos);
 *   (3) mezclas de bebidas mitad y mitad ($0.00, ej. `Mitad Piña / Mitad Jamaica`, `Arnold Palmer` / `Mitad Iced Tea y Lemonade`);
 *   (4) toppings gratis en `Frijol de la Olla` / `Beans`, ignorar modificadores literales `"None"`/`"Ninguno"`, `Todo Aparte` en
 *       `Super Nachos` sin forzar `Con Todo`, `Aguacate/Crema/Queso/Carne/Arroz/Frijol Aparte` ($0.00) aun en SKUs sin botón `No X`,
 *       `No Verdura`/`No Ensalada` en Platos, `No Queso En El Frijol`, `Mas Arroz/Frijol`, `Poca Carne`, `Poco Mayo`, `Sin Tortilla`,
 *       empaque dividido (`3/3`, `2\2`, `4 y 4`, `3/3/1`, `Bolsa Separada`, `Marcar`), `"super sope"` -> `Sope`, `"Preparados"` -> `Con Todo`;
 *   (5) localización 100% español en `buildSpokenBaseItemName` para `Rice`/`Beans`/`Chips`/`Guacamole`/`Sour Cream`/`Jack Cheese`/`Coffee`/
 *       `Bottled Water` y lectura natural de `MITAD X / MITAD Y` en todas las familias + cierre fluido en 1 paso (`fastSendoff`).
 * - FIX 2026-12-21 (TEG-KoreNative v1.4 — Recetas DB `KoreItemRecipeMeta`, Cero Bloqueo Sin Carne/Solo Queso, Anti-Doble Cobro Granular, Coca ES y Consolidación):
 *   (1) Exporta `KoreItemRecipeMeta` y `KoreMenuItem.recipeMeta` (subtipos de queso separados: `jackCheese`, `quesoFresco`, `cotija`, `nachoCheese`).
 *   (2) Preserva `RAW_CHEESE_ONLY_EXCLUSIVITY_RE` leyendo texto crudo ANTES de L979 (`solo queso`/`just cheese`) y resuelve directo burritos/platillos sin carne sin `clarify_regular_or_super`.
 *   (3) Guardia anti-doble cobro basada en `item.recipeMeta?.included` (jamás cobra `Jack Cheese`/`Guacamole`/`Sour Cream` duplicado salvo `extra/doble` o solicitud explícita de Jack en platillos con solo Fresco/Cotija).
 *   (4) `buildSpokenBaseItemName`: `Medium/Large Coke` -> `"Coca mediana"`/`"Cocas medianas"` en español.
 *   (5) Exporta `consolidateIdenticalOrderLines` para agrupar líneas idénticas (sin mezclar notas de orden/bolsa separada) en `confirm_order` y `formatKoreSpokenOrderReadback`.
 * - FIX 2026-12-31 (TEG-KoreNative v1.7.0 — Module E: Contrato `EB-1`, Detector Verbal de Cajera `>95%`, Sanitizador Hablado, Idioma y Verdad Dietética de Bodega):
 *   (1) `detectKoreCashierVerbalTakeoverCue` actualizado al Contrato `EB-1` (retrocompatible con 1, 2 y 3 argumentos + objeto legacy): Paso 0 anti-suicidio por auto-eco (`lastKoreText` `< 3.5s`), eliminación del kill-switch `?`/`¿`, `CUSTOMER_TAKEOVER_VETO_RE` (`< 0.2%` FP) y las 4 familias de actos de habla de cajeras de `#6 LA Central` + boost acústico indoor `snrHp85Db >= 22`.
 *   (2) `PHRASE_REWRITES` y colisiones difusas: eliminado `"agua (fresca) de fresa" -> Strawberry Fanta`, bloqueada conversión de `"extra jalapeño(s)"` a `Cebolla Asada`, mapeo directo de `"frijolitos"`/`"vasito(s)"`/`"frasquito(s)"`/`"pomito(s)"`/`"frijol chiquito"` a `$0.00` `Frijol de la Olla`, eliminado `"hot dog" -> "salchicha"`, bloqueado Levenshtein-1 `"tarta" -> Torta`/`"fresa" -> fresca`, y soporte de café doble mismo turno (`negro|black|solo` en `turnAskedRegularCoffee`).
 *   (3) Lectura hablada (`formatKoreSpokenLineReadback` / `formatKoreSpokenOrderReadback`): limpieza completa de `(16oz..128oz)` y `()`, partición de `line.notes` por `/[;|—]+/` eliminando tags `EXTRA`/`Cortesía`/`Courtesy`, cero `"de cortesía"`/`"aparte aparte"`, verbalización natural sin `"/"` (`"beans, rice, and cheese"`, `"side of rice and beans"`, `"1 side of beans"`), consolidación permitiendo `"para llevar"`/`"aparte"`, orden canónico de condimentos `cebolla asada -> frijolitos -> salsa` (`getCanonicalCourtesyCondimentRank`), y `"pedido en línea"` / `"la ventanilla"` sin `"Other"` ni `"Ventana 2"`.
 *   (4) Exporta `detectKoreSpokenLanguageDetailed` (elimina cognado `'cafe'` de `KORE_LANG_ES_WORDS`, neutraliza `café de olla`, reconoce artículo inglés `'a'` + sustantivo y preserva `fallback` en empates `0 === 0`) y `KORE_OFFICIAL_BEANS_OIL_LARD_TRUTH`.
 * - FIX 2026-12-31 (TEG-KoreNative v1.7.5 — Auditoría 26 WAVs Tarde #6 LA Central): amplía `CASHIER_STRONG_SPEECH_ACT_FAMILIES_1_TO_3`
 *   con frases reales de PTT de cajera mientras el cable físico `CTS` (`J1 -> COM3`) sigue pendiente (`"en qué le podemos ayudar"`,
 *   `"buenas tardes, ¿qué va a ordenar?"`, `"¿le agrego algo más?"`, `"le esperamos en la ventanilla"`, `"let me repeat your order"` /
 *   `"le repito su orden"`), manteniendo `0%` falsos positivos de cliente y `0%` auto-suicidio por eco.
 */

import {
  EXPLICIT_BACKGROUND_MEDIA_MARKER_RE,
  KORE_BG_MEDIA_MIN_WORDS,
  KORE_BREAKFAST_CUTOFF_LABEL,
  KORE_BREAKFAST_CUTOFF_MINUTES,
  KORE_BREAKFAST_START_MINUTES,
  KORE_THIRD_LANGUAGES,
  classifyOrderLineToSessionCategories,
  detectAmbiguousMeatNadaCollision,
  detectKoreThirdLanguage,
  extractDirectCustomerIntentFromNoisyTurn,
  extractMentionedOrderCategories,
  filterStillUnfulfilledCategories,
  findUnfulfilledSessionOrderCategories,
  hasDirectCustomerAudioCheck,
  hasExplicitBackgroundMediaMarkers,
  hasMeaningfulNonLatinCustomerSpeech,
  isExplicitBaseLanguageSwitchRequest,
  isExplicitWholeOrderCancelIntent,
  isKoreBreakfastCategory,
  isKoreBreakfastOpen,
  isLikelyBackgroundMediaSpeech,
  isLikelyKoreSelfEchoTranscript,
  matchesThirdLanguageScript,
  normalizeKoreCustomerSpeech,
  shouldBlockUnconfirmedCancelOrder,
  type KoreBreakfastWindow,
  type KoreSessionOrderCategory,
  type KoreThirdLanguageCode,
  type KoreThirdLanguageMatch,
  type NoisyTurnCustomerIntent
} from '@/lib/kore-shared-speech'

export {
  EXPLICIT_BACKGROUND_MEDIA_MARKER_RE,
  KORE_BG_MEDIA_MIN_WORDS,
  KORE_BREAKFAST_CUTOFF_LABEL,
  KORE_BREAKFAST_CUTOFF_MINUTES,
  KORE_BREAKFAST_START_MINUTES,
  KORE_THIRD_LANGUAGES,
  detectAmbiguousMeatNadaCollision,
  detectKoreThirdLanguage,
  extractDirectCustomerIntentFromNoisyTurn,
  extractMentionedOrderCategories,
  filterStillUnfulfilledCategories,
  findUnfulfilledSessionOrderCategories,
  hasDirectCustomerAudioCheck,
  hasExplicitBackgroundMediaMarkers,
  hasMeaningfulNonLatinCustomerSpeech,
  isExplicitBaseLanguageSwitchRequest,
  isExplicitWholeOrderCancelIntent,
  isKoreBreakfastCategory,
  isKoreBreakfastOpen,
  isLikelyBackgroundMediaSpeech,
  isLikelyKoreSelfEchoTranscript,
  matchesThirdLanguageScript,
  normalizeKoreCustomerSpeech,
  shouldBlockUnconfirmedCancelOrder,
  type KoreBreakfastWindow,
  type KoreSessionOrderCategory,
  type KoreThirdLanguageCode,
  type KoreThirdLanguageMatch,
  type NoisyTurnCustomerIntent
}

export type KoreOrderStatus = 'building' | 'confirmed' | 'cancelled'

export interface KoreModifierOption {
  guid: string
  name: string
  /** Precio adicional en dólares (puede ser 0 o negativo, ej. "No Cheese / No Queso" -0.50). */
  price: number
}

export interface KoreModifierGroup {
  guid: string
  name: string
  required: boolean
  /** Mínimo efectivo de selecciones (si `required` y Toast trae 0, se fuerza a 1). */
  minSelections: number
  /** Máximo de selecciones; 0 = sin tope (solo en multi-selección). */
  maxSelections: number
  multiSelect: boolean
  options: KoreModifierOption[]
}

export interface KoreItemRecipeMeta {
  isMeatless: boolean
  included: {
    jackCheese: boolean
    quesoFresco: boolean
    cotija: boolean
    nachoCheese: boolean
    guacamole: boolean
    sourCream: boolean
    rice: boolean
    beans: boolean
    lettuce: boolean
    tomato: boolean
    mayo: boolean
    egg: boolean
  }
  hasSuperCounterpart: boolean
  superDeltaCents: number | null
}

export interface KoreMenuItem {
  guid: string
  name: string
  category: string
  /** Precio del menú en dólares USD. */
  price: number
  description: string
  modifierGroups: KoreModifierGroup[]
  recipeMeta?: KoreItemRecipeMeta
}

export interface KoreOrderModifier {
  guid: string
  name: string
  /** Precio por unidad del modificador en dólares. */
  price: number
  priceCents: number
  groupName: string
  groupGuid: string
  /** Veces que se eligió dentro de la línea (ej. Taco Plate: 2 × Taco Asada). */
  quantity: number
}

export interface KoreOrderLine {
  lineId: string
  itemGuid: string
  name: string
  category: string
  quantity: number
  /** Precio del menú del platillo (sin modificadores), dólares. */
  basePrice: number
  basePriceCents: number
  /** Precio por pieza incluyendo modificadores, dólares. */
  unitPrice: number
  unitPriceCents: number
  modifiers: KoreOrderModifier[]
  notes?: string
  /** `true` cuando el cliente pidió "con todo" o "con chile/salsa" sin elegir aún Salsa Verde, Salsa Roja o Sin Salsa. */
  needsSalsaChoice?: boolean
  /** Sub-orden dentro del mismo vehículo (`1..4`; `undefined` equivale a `1`, sin contaminar `notes`). */
  subOrder?: number
  /** unitPrice × quantity, dólares. */
  lineTotal: number
  lineTotalCents: number
}

export type KoreSessionKind = 'customer_order' | 'driver_pickup'

export type KoreDriverOrderLookupStatus =
  | 'ready'
  | 'preparing'
  | 'already_handed'
  | 'ambiguous'
  | 'not_found'

export function isValidKoreDriverOrderLookupStatus(v: unknown): v is KoreDriverOrderLookupStatus {
  return v === 'ready' || v === 'preparing' || v === 'already_handed' || v === 'ambiguous' || v === 'not_found'
}

export interface KoreDriverPickupOrder {
  customerName: string
  orderCode?: string
  lookupStatus?: KoreDriverOrderLookupStatus
  matchedDisplayNumber?: string | null
  matchedShortKey?: string | null
  matchedPlatform?: string | null
  itemsCount?: number | null
  packedAndSealed?: boolean
}

export const KORE_BURRITO_HALF_MEAT_GROUP_GUID = 'instore:group:burrito_half_meat'
export const KORE_BURRITO_HALF_MEAT_GROUP_NAME = 'Half Meat (50/50)'
export const KORE_BURRITO_HALF_MEAT_OPTIONS: ReadonlyArray<KoreModifierOption> = Object.freeze([
  { guid: 'ed889228-98e7-4c49-bc46-8e0718ec1fcf', name: 'Half Asada', price: 0 },
  { guid: '8717b04b-62c0-4276-96e9-d86430b32b64', name: 'Half Pastor', price: 0 },
  { guid: '37c0cb59-fa76-4b81-b327-cd96784d9f78', name: 'Half Pollo', price: 0 },
  { guid: '6d1bfd79-8c97-4c81-8e03-729fa08ecc75', name: 'Half Chorizo', price: 0 },
  { guid: 'ac491d8e-07a9-4d1d-b8dc-9b4bbe2c0ed3', name: 'Half Cabeza', price: 0 },
  { guid: 'fbe42d67-a0f8-481f-bb28-e1717075c290', name: 'Half Lengua', price: 0 },
  { guid: 'b52ffce5-cc66-4930-bb96-70891c41643e', name: 'Half Buche', price: 0 },
  { guid: '443938bb-ec20-4a64-9fa3-91d4f89de0a5', name: 'Half Carnitas', price: 0 },
  { guid: 'instore:mod:half_jamon', name: 'Half Jamon', price: 0 },
  { guid: 'instore:mod:half_salchicha', name: 'Half Salchicha', price: 0 }
])

export const KORE_PREP_OPTIONS_GROUP_GUID = 'instore:group:prep_options'
export const KORE_PREP_OPTIONS_GROUP_NAME = 'Prep Options'
export const KORE_PREP_OPTIONS: ReadonlyArray<KoreModifierOption> = Object.freeze([
  { guid: 'fca71922-7566-4944-bad9-390ffa9d54c4', name: 'Carne Dorada', price: 0 },
  { guid: 'a6bf49fa-0b7d-4866-8b18-8bce11039135', name: 'Tortilla Dorada', price: 0 },
  { guid: '5503d68c-f0b3-4225-b584-011d443522b6', name: 'Tortilla No Grasa', price: 0 },
  { guid: 'f5d38ce0-fb9a-4971-ad95-f8fafeeefa70', name: 'Carne No Grasa', price: 0 },
  { guid: '1b330617-b1c9-468d-a3dc-6aeb5d751366', name: '1 Tortilla', price: 0 },
  { guid: '2d0e58ae-1c60-4f96-8f3a-6024f480b743', name: 'Carne Picada', price: 0 },
  { guid: '8c55685a-4d53-4ab3-b1b4-0b67fde3062d', name: 'En Aluminio', price: 0 },
  { guid: 'b672c3c4-1e93-4be9-9372-36d48ca8a36d', name: 'No Plato', price: 0 },
  { guid: '0636e5ab-997f-484a-a53e-eeda008d8a3c', name: 'Protein Style', price: 0 },
  { guid: '3c62b9f6-b786-40c0-8d06-d4e142eb90ea', name: 'No Partir', price: 0 },
  { guid: '68379ca0-ae68-4009-9988-e2aee734aa9c', name: 'Pan Dorado', price: 0 },
  { guid: 'f1fbc8dc-b7c1-4ea7-b3cd-199b27b6148d', name: 'Sope Dorado', price: 0 },
  { guid: 'fda015b4-3d96-4ac9-ade8-a411eb4e747b', name: 'Partido en Dos', price: 0 },
  { guid: 'e579b7d9-3af5-4ee6-85ed-08ad8b741c1f', name: 'Partido 4', price: 0 },
  { guid: '7042d2b1-ee6f-4d78-997d-aa15e9114728', name: 'Con Cebolla', price: 0 },
  { guid: 'instore:mod:con_cilantro', name: 'Con Cilantro', price: 0 }
])

export const KORE_COURTESY_GROUP_GUID = 'courtesy:free_condiments'
/** Single Source of Truth for Bodega beans/oil/lard policy shared across DT Native, DT Web & Phone Live. */
export const KORE_OFFICIAL_BEANS_OIL_LARD_TRUTH: Readonly<{
  es: string
  en: string
}> = Object.freeze({
  es: 'RECETA OFICIAL DE BODEGA — FRIJOLES, ACEITE Y MANTECA (CONFIRMADA): (1) Los frijoles molidos / refritos (refried beans) SÍ se preparan con manteca de cerdo (pork lard) — NO son vegetarianos ni veganos (y NO llevan caldo de pollo / cero chicken broth); (2) Los frijoles enteros de la olla (whole pot beans) actualmente se preparan con aceite vegetal (SIN manteca ahorita) y próximamente pasarán a prepararse con manteca de cerdo sin fecha exacta todavía — para dietas estrictas o alergias, recomienda siempre confirmar directamente en caja o ventanilla el día de su visita.',
  en: 'OFFICIAL BODEGA BEANS, OIL & LARD TRUTH (CONFIRMED): (1) Refried / mashed beans ("frijoles molidos / refritos") ARE prepared with pork lard — NOT vegetarian or vegan (and contain ZERO chicken broth / cero caldo de pollo); (2) Whole pot beans ("frijoles enteros de la olla") are currently prepared with vegetable oil (no lard right now) and will transition to pork lard in the near future without an exact date yet — for strict diets or allergies, always advise confirming directly at the window or register on the day of visit.'
})

export const KORE_COURTESY_GROUP_NAME = 'Side Condiments (Cortesía)'

export const KORE_COURTESY_MODIFIERS: Readonly<
  Record<'cebolla_asada' | 'frijol_olla' | 'con_todo' | 'no_onion' | 'no_cilantro' | 'no_salsa', Omit<KoreOrderModifier, 'quantity'>>
> = Object.freeze({
  cebolla_asada: {
    guid: 'courtesy:mod:cebolla_asada',
    name: 'Cebolla Asada (Cortesía)',
    price: 0,
    priceCents: 0,
    groupName: KORE_COURTESY_GROUP_NAME,
    groupGuid: KORE_COURTESY_GROUP_GUID
  },
  frijol_olla: {
    guid: 'courtesy:mod:frijol_de_la_olla',
    name: 'Frijol de la Olla (Cortesía)',
    price: 0,
    priceCents: 0,
    groupName: KORE_COURTESY_GROUP_NAME,
    groupGuid: KORE_COURTESY_GROUP_GUID
  },
  con_todo: {
    guid: 'courtesy:mod:con_todo',
    name: 'Con Todo (Cortesía)',
    price: 0,
    priceCents: 0,
    groupName: KORE_COURTESY_GROUP_NAME,
    groupGuid: KORE_COURTESY_GROUP_GUID
  },
  no_onion: {
    guid: 'courtesy:mod:no_onion',
    name: 'No Onion',
    price: 0,
    priceCents: 0,
    groupName: KORE_COURTESY_GROUP_NAME,
    groupGuid: KORE_COURTESY_GROUP_GUID
  },
  no_cilantro: {
    guid: 'courtesy:mod:no_cilantro',
    name: 'No Cilantro',
    price: 0,
    priceCents: 0,
    groupName: KORE_COURTESY_GROUP_NAME,
    groupGuid: KORE_COURTESY_GROUP_GUID
  },
  no_salsa: {
    guid: 'courtesy:mod:no_salsa',
    name: 'Sin Salsa',
    price: 0,
    priceCents: 0,
    groupName: KORE_COURTESY_GROUP_NAME,
    groupGuid: KORE_COURTESY_GROUP_GUID
  }
})

export const KORE_COURTESY_STANDALONE_ITEMS: Readonly<Record<string, KoreMenuItem>> = Object.freeze({
  'courtesy:item:cebolla_asada': {
    guid: 'courtesy:item:cebolla_asada',
    name: 'Cebolla Asada (Cortesía)',
    category: 'Cortesías',
    price: 0,
    description: 'Orden de cortesía sin costo de cebolla asada con chiles jalapeños asados (vienen juntos por defecto; se pueden separar o dar solo cebolla / solo jalapeños en grill si el cliente lo pide, $0.00).',
    modifierGroups: []
  },
  'courtesy:item:frijol_de_la_olla': {
    guid: 'courtesy:item:frijol_de_la_olla',
    name: 'Frijol de la Olla (Cortesía)',
    category: 'Cortesías',
    price: 0,
    description: 'Vasito de cortesía sin costo de frijol de la olla ($0.00).',
    modifierGroups: []
  },
  'courtesy:item:salsa_verde': {
    guid: 'courtesy:item:salsa_verde',
    name: 'Salsa Verde (Cortesía)',
    category: 'Cortesías',
    price: 0,
    description: 'Salsa verde aparte de cortesía ($0.00).',
    modifierGroups: []
  },
  'courtesy:item:salsa_roja': {
    guid: 'courtesy:item:salsa_roja',
    name: 'Salsa Roja (Cortesía)',
    category: 'Cortesías',
    price: 0,
    description: 'Salsa roja aparte de cortesía ($0.00).',
    modifierGroups: []
  },
  'courtesy:item:onions_cilantro': {
    guid: 'courtesy:item:onions_cilantro',
    name: 'Onions & Cilantro (Cortesía)',
    category: 'Cortesías',
    price: 0,
    description: 'Verdura (cebolla y cilantro) aparte de cortesía ($0.00).',
    modifierGroups: []
  },
  'courtesy:item:limes': {
    guid: 'courtesy:item:limes',
    name: 'Limes (Cortesía)',
    category: 'Cortesías',
    price: 0,
    description: 'Limones aparte de cortesía ($0.00).',
    modifierGroups: []
  },
  'courtesy:item:jalapenos': {
    guid: 'courtesy:item:jalapenos',
    name: 'Pickled Jalapeños (Cortesía)',
    category: 'Cortesías',
    price: 0,
    description: 'Chiles jalapeños en vinagre aparte de cortesía ($0.00).',
    modifierGroups: []
  },
  'courtesy:item:water_cup': {
    guid: 'courtesy:item:water_cup',
    name: 'Water Cup (Cortesía)',
    category: 'Cortesías',
    price: 0,
    description: 'Vaso de agua de cortesía ($0.00; distinto a Bottled Water $1.19).',
    modifierGroups: []
  },
  'courtesy:item:ice_cup': {
    guid: 'courtesy:item:ice_cup',
    name: 'Ice Cup (Cortesía)',
    category: 'Cortesías',
    price: 0,
    description: 'Vaso de hielo aparte de cortesía ($0.00).',
    modifierGroups: []
  },
  'courtesy:item:water_bottle': {
    guid: 'courtesy:item:water_bottle',
    name: 'Courtesy Water Bottle (Cortesía)',
    category: 'Cortesías',
    price: 0,
    description: 'Botellita de agua de cortesía ($0.00; distinta a la botella de venta Bottled Water $1.19 USD).',
    modifierGroups: []
  },
  'courtesy:item:lechuga': {
    guid: 'courtesy:item:lechuga',
    name: 'Lechuga aparte (Cortesía)',
    category: 'Cortesías',
    price: 0,
    description: 'Porción aparte de lechuga de cortesía ($0.00).',
    modifierGroups: []
  }
})

export type KoreCashierTriggerSource = 'headset_signal' | 'cashier_mic_vad' | 'verbal_cue' | 'manual_button'

export interface KoreCashierInterventionMeta {
  triggered: boolean
  triggerSource: KoreCashierTriggerSource | null
  triggeredAt: string | null
  resumedToKoreCount: number
  cashierTurnCount: number
}

export interface KoreDriverPickup {
  platform: string
  orders: KoreDriverPickupOrder[]
  notes?: string
}

export interface KoreOrderState {
  lines: KoreOrderLine[]
  status: KoreOrderStatus
  /** Tipo de sesión: orden de cliente (`customer_order`) o recolección de repartidor (`driver_pickup`). */
  sessionKind?: KoreSessionKind
  /** Datos de recolección cuando `sessionKind === 'driver_pickup'` (1 o varias órdenes en el mismo vehículo). */
  driverPickup?: KoreDriverPickup | null
  /** Siguiente número para `line_id` (L1, L2...). Opcional para tolerar estados creados a mano como `{lines:[],status}`. */
  nextLineNumber?: number
  /** Contador de mutaciones exitosas (útil para animaciones/keys en la UI). */
  version?: number
  /** Versión exacta en que `confirm_order` cerró el resumen+total; cualquier mutación posterior la limpia a `null`. */
  confirmedAtVersion?: number | null
  /** Motivo corto de cancelación (ej. "EBT: cliente pasa al comedor"); solo existe mientras `status === 'cancelled'`. */
  cancelReason?: string
  /** Telemetría opcional cuando la cajera abre su línea `A1` del headset para asistir una situación anómala. */
  cashierIntervention?: KoreCashierInterventionMeta | null
  /** Carril Dual-Lane opcional (`1` = L/J7, `2` = R/J16, `null` = estándar). Persistido dentro de `order_json`. */
  lane?: 1 | 2 | null
  /** Mapa categoría -> conteo de turnos del cliente al momento de eliminar o reemplazar esa categoría del ticket. */
  dismissedCategoryAtTurn?: Record<string, number>
  /** Total esperado de sub-órdenes separadas en el mismo vehículo (`1..4`, default `1`). */
  expectedSubOrders?: number
  /** Sub-orden activa donde se agregarán las siguientes líneas (`1..4`, default `1`). */
  activeSubOrder?: number
}

export interface KoreOrderTotals {
  subtotalCents: number
  taxCents: number
  totalCents: number
  /** Descuento automático aplicado en centavos (ej. Taco Tuesday -$0.30/taco regular). */
  discountCents?: number
  /** Suma de cantidades de todas las líneas. */
  itemCount: number
  lineCount: number
  /** Tasa efectivamente aplicada tras sanear la entrada (0 si fue inválida). */
  taxRatePct: number
}

export interface ComputeKoreTotalsOptions {
  /** Aplica descuento automático de Taco Tuesday ($2.29 -> $1.99 en los 9 tacos regulares) si `now` cae en día laboral de martes PT. */
  applyTacoTuesday?: boolean
  /** Fecha de referencia para evaluar el día laboral de Taco Tuesday (por defecto `new Date()`). */
  now?: Date
}

/** Los 9 tacos regulares exactos elegibles para Taco Tuesday ($2.29 -> $1.99, 13.1% ITEM) en ToastWeb. */
export const KORE_TACO_TUESDAY_ITEM_NAMES: ReadonlySet<string> = new Set([
  'taco asada',
  'taco pastor',
  'taco chorizo',
  'taco pollo',
  'taco cabeza',
  'taco lengua',
  'taco carnitas',
  'taco buche',
  'taco vegetariano',
])

/** Determina si `now` cae dentro del día laboral de Taco Tuesday (martes 06:00 AM a miércoles 05:59 AM PT). */
export function isTacoTuesdayBusinessDayPt(now: Date = new Date()): boolean {
  const weekdayShort = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    weekday: 'short',
  }).format(now)
  const hour24 = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(now)
  )
  return (weekdayShort === 'Tue' && hour24 >= 6) || (weekdayShort === 'Wed' && hour24 < 6)
}

/** Calcula el descuento total de Taco Tuesday en centavos enteros (solo base del taco; modificadores pagados quedan intactos). */
export function computeTacoTuesdayDiscountCents(
  state: KoreOrderState | null | undefined,
  now: Date = new Date()
): number {
  if (!isTacoTuesdayBusinessDayPt(now)) return 0
  const lines = Array.isArray(state?.lines) ? state!.lines : []
  let discountCents = 0
  for (const raw of lines) {
    if (!raw) continue
    const line = recomputeLine(raw)
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) continue
    const normName = normalizeKoreText(line.name)
    if (!KORE_TACO_TUESDAY_ITEM_NAMES.has(normName)) continue
    const baseCents =
      Number.isInteger(line.basePriceCents) && line.basePriceCents > 0
        ? line.basePriceCents
        : toKoreCents(line.basePrice)
    if (baseCents < 200) continue
    const perUnitDiscount = baseCents === 229 ? 30 : Math.round(baseCents * 0.131)
    discountCents += perUnitDiscount * line.quantity
  }
  return discountCents
}

export interface KoreToolOptions {
  /** Tasa de impuesto en porcentaje (ej. 11.25). Si se omite, el resultado no incluye impuesto/total con impuesto. */
  taxRatePct?: number | null
  /** `true` cuando el cliente preguntó explícitamente en este turno cuánto cuesta o cuál es el total de su orden. */
  customerAskedTotal?: boolean
  /** Reloj inyectable (pruebas). Por defecto `new Date()`; se evalúa SIEMPRE en `America/Los_Angeles`. */
  now?: Date
  /** Si `true`, aplica el descuento automático de Taco Tuesday ($2.29 -> $1.99 en 9 tacos regulares) en `orderSummary`. */
  applyTacoTuesday?: boolean
  /** Si la ciudad/sucursal acepta EBT CalFresh en mostrador del comedor (`true` en las 13 del Condado de LA; `false` en Rialto #1 y Santa Ana #9). */
  acceptsEbt?: boolean
  /** Idioma activo detectado en el turno del cliente (`'es' | 'en'`); inyecta `reply_language` + `language_directive` en el resultado. */
  lang?: 'es' | 'en'
  /** `false` mientras el idioma del cliente aún no ha sido confirmado en Turno 1 (evita imponer "PROHIBIDO inglés" antes de oír al conductor — Fix Orden #489). */
  customerLangLocked?: boolean
  /** `true` cuando `confirm_order` se ejecutó en este mismo turno del modelo sin respuesta verbal posterior del cliente; bloquea `end_session` prematuro para obligar a leer el total en USD primero. */
  confirmedInCurrentTurn?: boolean
  /** `true` cuando Kore ya leyó verbalmente en un turno previo el nuevo total exacto tras una edición post-confirmación (o el total en centavos no cambió tras un ajuste de $0.00) y el cliente ya aceptó; permite auto-confirmar al cerrar sesión sin doble rechazo. */
  allowImplicitConfirmOnEndSession?: boolean
  /** `true` cuando en este mismo turno del cliente ya se ejecutó `add_item`, `add_items`, `update_item` o `remove_item`; evita que Kore llame `confirm_order` prematuramente antes de que el cliente diga "es todo". */
  mutatedInCurrentTurn?: boolean
  /** `true` cuando la orden ya había sido confirmada al menos una vez antes en esta sesión (permite re-confirmar tras ediciones post-confirmación). */
  hadPriorConfirmInSession?: boolean
  /** Menú activo opcional para adjuntar `cheaper_regular_alternative` en resúmenes (`get_order` / `confirm_order`). */
  menu?: KoreMenuItem[]
  /** Si `true`, `orderSummary` adjunta `cheaper_regular_alternative` a nivel de ticket completo (`get_order` / `confirm_order`). */
  includeTicketCheaperAlternatives?: boolean
  /** Si `true`, `orderSummary` adjunta `spoken_line_readbacks` y `spoken_items_summary` (usado en `get_order`, `confirm_order` y reaperturas; omitido en mutaciones rutinarias para evitar ~65% de bloat de contexto en sesiones largas). */
  includeSpokenReadback?: boolean
  /** 3.er idioma activo detectado del cliente (ej. Coreano, Chino, Japonés, Portugués, Francés) sin alterar `lang: 'es' | 'en'`. */
  thirdLanguage?: KoreThirdLanguageMatch | null
  /** Categorías pedidas antes en la sesión para alertar si sigue faltando alguna tras `add_item` / `add_items`. */
  unfulfilledSessionCategories?: string[]
  /** Historial opcional de turnos del cliente en la sesión para calcular automáticamente ítems pendientes. */
  sessionCustomerTurns?: string[]
  /** Sub-orden explícita opcional (`1..4`) para preservar la sub-orden original en splits/reemplazos de línea. */
  subOrder?: number
  /** Base de conocimiento en RAM opcional para resolver dudas de horarios/catering/políticas/empleo en <1 ms dentro de search_menu. */
  knowledge?: ReadonlyArray<{
    category?: string
    title?: string
    titleEn?: string
    answerEs?: string
    answerEn?: string
  }>
}

/** Platillos exclusivos de desayuno: categoría Toast `Breakfast` (bebidas como Coffee/Champurrado viven en `Misc. Drinks`). */
export function isKoreBreakfastItem(item: (Pick<KoreMenuItem, 'category'> & { name?: string }) | null | undefined): boolean {
  if (!item) return false
  if (isKoreBreakfastCategory(item.category)) return true
  return /^egg$/i.test(String(item.name || '').trim())
}

export interface KoreToolOutcome {
  state: KoreOrderState
  /** Objeto JSON plano listo para `functionResponses[].response`. */
  result: Record<string, unknown>
}

export const KORE_TOOL_NAMES = [
  'add_item',
  'add_items',
  'update_item',
  'remove_item',
  'get_order',
  'search_menu',
  'register_driver_pickup',
  'confirm_order',
  'cancel_order',
  'end_session'
] as const
export type KoreToolName = (typeof KORE_TOOL_NAMES)[number]

export const KORE_MAX_LINE_QUANTITY = 999
export const KORE_MAX_ORDER_ITEMS = 2000
export const KORE_MAX_DRIVER_ORDERS = 15
const MAX_TAX_RATE_PCT = 20

/**
 * Declaraciones de funciones (functionDeclarations) para el `setup` de Gemini Live API.
 * `behavior: 'BLOCKING'` => el modelo espera el `toolResponse` antes de seguir hablando (el ticket siempre está al día).
 */
export const KORE_TOOL_DECLARATIONS = [
  {
    name: 'add_item',
    behavior: 'BLOCKING',
    description:
      'Add a menu item to the drive-thru order. Use the exact menu item name when possible (e.g. "Taco Asada", "Super Burrito Pollo", "Medium Horchata", "Large Piña"). Always call this instead of adding items from memory. Returns the updated ticket and totals, or an error with real menu suggestions/options that you must ask the customer about.',
    parameters: {
      type: 'OBJECT',
      properties: {
        item_name: { type: 'STRING', description: 'Menu item name as listed in the catalog (include drink size Medium/Large).' },
        quantity: { type: 'INTEGER', description: 'How many of this exact item (whole number >= 1, no 50-piece cap). Defaults to 1.' },
        variant: { type: 'STRING', description: 'Optional tier/variant hint when explicitly stated by customer (e.g. "Regular", "Super", "Meat Only").' },
        modifiers: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description:
            'Modifier option names ONLY if requested by the customer or required by the dish (e.g. "Taco Asada", "Corn Tortilla", "Guacamole", "Salsa Verde", "Cebolla Asada", "Frijol de la Olla", "Con Todo"). Repeat a name (or prefix "2x ") to choose it more than once, e.g. Taco Plate needs 3 tacos.'
        },
        notes: { type: 'STRING', description: 'Optional short kitchen note that has NO price impact.' }
      },
      required: ['item_name']
    }
  },
  {
    name: 'add_items',
    behavior: 'BLOCKING',
    description:
      'Add MULTIPLE menu items in ONE single round-trip whenever the customer orders 2 or more items at once (faster than calling add_item repeatedly). Valid items are added immediately and any ambiguous/missing item is reported back for clarification.',
    parameters: {
      type: 'OBJECT',
      properties: {
        items: {
          type: 'ARRAY',
          description: 'List of 1-25 items to add.',
          items: {
            type: 'OBJECT',
            properties: {
              item_name: { type: 'STRING', description: 'Exact menu item name (include Medium/Large on drinks).' },
              quantity: { type: 'INTEGER', description: 'Whole number >= 1 (no 50-piece cap; defaults to 1).' },
              variant: { type: 'STRING', description: 'Optional tier/variant hint when stated by customer (e.g. "Regular", "Super", "Meat Only").' },
              modifiers: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Modifier option names.' },
              notes: { type: 'STRING', description: 'Optional short kitchen note.' }
            },
            required: ['item_name']
          }
        }
      },
      required: ['items']
    }
  },
  {
    name: 'update_item',
    behavior: 'BLOCKING',
    description:
      'Change an existing ticket line (meat/SKU swap, tier Regular/Super, quantity, modifiers or notes) using its line_id (e.g. "L2"). Use item_name or replace_item_name to swap meat or tier in ONE step (e.g. Taco Asada -> Taco Chorizo, Mulita Asada -> Super Mulita Asada). "modifiers" REPLACES all modifiers; use add_modifiers/remove_modifiers for partial changes.',
    parameters: {
      type: 'OBJECT',
      properties: {
        line_id: { type: 'STRING', description: 'Ticket line id such as "L1".' },
        item_name: { type: 'STRING', description: 'Optional new menu SKU name to swap meat/tier on this line (e.g. "Taco Chorizo", "Super Mulita Asada", "Regular").' },
        replace_item_name: { type: 'STRING', description: 'Alias of item_name to replace the SKU on this line.' },
        quantity: { type: 'INTEGER', description: 'New quantity for the line (whole number >= 1, no 50-piece cap).' },
        modifiers: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Full replacement list of modifier names.' },
        add_modifiers: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Modifier names to add.' },
        remove_modifiers: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Modifier names to remove.' },
        notes: { type: 'STRING', description: 'Replacement kitchen note (empty string clears it).' }
      },
      required: ['line_id']
    }
  },
  {
    name: 'remove_item',
    behavior: 'BLOCKING',
    description:
      'Remove a ticket line by line_id (preferred) or by item_name. Optional quantity removes only that many pieces from the line.',
    parameters: {
      type: 'OBJECT',
      properties: {
        line_id: { type: 'STRING', description: 'Ticket line id such as "L1".' },
        item_name: { type: 'STRING', description: 'Item name if the line id is unknown.' },
        quantity: { type: 'INTEGER', description: 'Pieces to remove (defaults to the whole line).' }
      }
    }
  },
  {
    name: 'get_order',
    behavior: 'BLOCKING',
    description:
      'Get the current ticket with line ids, prices, subtotal, estimated tax, total, and spoken_total_es/spoken_total_en. ALWAYS call this silently before repeating the order OR whenever the customer asks for the cost/total of their order.'
  },
  {
    name: 'search_menu',
    behavior: 'BLOCKING',
    description:
      'Search the store menu (items, prices, modifiers) AND store knowledge base (hours, address, Fiesta Platter catering packages, employment, payment/delivery policies) in RAM (<1 ms).',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'What the customer asked for, in English or Spanish (e.g. "agua de jamaica", "super burrito", "postres").' }
      },
      required: ['query']
    }
  },
  {
    name: 'register_driver_pickup',
    behavior: 'BLOCKING',
    description:
      'Look up and register a delivery driver picking up 1 or MULTIPLE platform orders in the same vehicle (DoorDash, Uber Eats, Grubhub, Caviar, Postmates, Tacos Gavilan, Other) against live Delivery Armor status, and direct them to Drive-Thru Window 2 (ventana 2). Total is $0.00.',
    parameters: {
      type: 'OBJECT',
      properties: {
        platform: {
          type: 'STRING',
          description: 'Platform name: DoorDash, Uber Eats, Grubhub, Caviar, Postmates, Tacos Gavilan or Other.'
        },
        orders: {
          type: 'ARRAY',
          description: '1 or more orders being picked up by this driver (provide customer_name and/or order_code).',
          items: {
            type: 'OBJECT',
            properties: {
              customer_name: { type: 'STRING', description: 'Customer name shown on the driver app (e.g. "Maria G").' },
              order_code: { type: 'STRING', description: 'Order code/ID shown on the driver app (if provided).' }
            }
          }
        },
        notes: { type: 'STRING', description: 'Optional pickup note.' },
        replace: {
          type: 'BOOLEAN',
          description: 'Set true to replace previously registered driver orders instead of appending.'
        },
        confirm_pickup: {
          type: 'BOOLEAN',
          description: 'Set true once the driver orders are verified to mark the pickup confirmed.'
        }
      },
      required: ['orders']
    }
  },
  {
    name: 'confirm_order',
    behavior: 'BLOCKING',
    description:
      'Confirm the order once the customer says it is complete. Returns spoken_readback_script and spoken_total_es/spoken_total_en (do NOT read the dollar total unsolicited at the speaker post, EXCEPT when the customer explicitly asks for the cost/total of their order — in that case ALWAYS give them their exact estimated total with tax!) to read back ONCE before asking them to pull forward to the window.'
  },
  {
    name: 'cancel_order',
    behavior: 'BLOCKING',
    description:
      'Cancel the whole order when the customer explicitly asks to cancel, OR when they decide to go inside to the dining-room counter to pay with EBT (EBT is not accepted at the Drive-Thru). Pass a short reason (e.g. "EBT: pasa al comedor").',
    parameters: {
      type: 'OBJECT',
      properties: {
        reason: { type: 'STRING', description: 'Optional short reason (e.g. "EBT: cliente pasa al comedor").' }
      }
    }
  },
  {
    name: 'end_session',
    behavior: 'BLOCKING',
    description:
      'End and close this car session ONLY AFTER the order is confirmed and the customer clearly indicates there is nothing else ("Sí, está bien", "Correcto, gracias", "Ya es todo"), OR after a delivery driver acknowledges Window 2 dispatch, OR after a customer with a cancelled/EBT order confirms they are going inside or leaving. After calling this tool, give ONE brief warm send-off with NO question.',
    parameters: {
      type: 'OBJECT',
      properties: {
        reason: {
          type: 'STRING',
          description: 'Optional close reason: "order_confirmed", "driver_dispatched", or "customer_cancelled".'
        }
      }
    }
  }
] as const

// ---------------------------------------------------------------------------
// Dinero y estado
// ---------------------------------------------------------------------------

/** Convierte dólares (number/string) a centavos enteros; valores no finitos => 0. */
export function toKoreCents(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').trim())
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 100)
}

/** Formatea centavos enteros como USD (`$12.34`, `-$0.50`). */
export function formatKoreUsd(cents: number): string {
  const safe = Number.isFinite(cents) ? Math.round(cents) : 0
  const abs = Math.abs(safe)
  const str = `$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`
  return safe < 0 ? `-${str}` : str
}

function centsToDollars(cents: number): number {
  return Math.round(cents) / 100
}

/** Estado inicial vacío de una orden. */
export function createKoreOrderState(): KoreOrderState {
  return {
    lines: [],
    status: 'building',
    sessionKind: 'customer_order',
    driverPickup: null,
    nextLineNumber: 1,
    version: 0,
    confirmedAtVersion: null,
    expectedSubOrders: 1,
    activeSubOrder: 1
  }
}

function sanitizeTaxRatePct(taxRatePct: unknown): number {
  const n = Number(taxRatePct)
  if (!Number.isFinite(n) || n < 0 || n > MAX_TAX_RATE_PCT) return 0
  return Math.round(n * 1000) / 1000
}

function recomputeLine(line: KoreOrderLine): KoreOrderLine {
  const basePriceCents = Number.isFinite(line.basePriceCents) ? Math.round(line.basePriceCents) : toKoreCents(line.basePrice)
  const modsCents = (line.modifiers || []).reduce((acc, m) => {
    const pc = Number.isFinite(m.priceCents) ? Math.round(m.priceCents) : toKoreCents(m.price)
    const q = m.quantity === 0 ? 0 : Number.isInteger(m.quantity) && m.quantity > 0 ? m.quantity : 1
    return acc + pc * q
  }, 0)
  const unitPriceCents = Math.max(0, basePriceCents + modsCents)
  const qty = Number.isInteger(line.quantity) && line.quantity > 0 ? line.quantity : 0
  const lineTotalCents = unitPriceCents * qty
  const normalizedSubOrder =
    Number.isInteger(line.subOrder) && (line.subOrder as number) >= 1 && (line.subOrder as number) <= 4
      ? (line.subOrder as number)
      : undefined
  const outLine: KoreOrderLine = {
    ...line,
    basePriceCents,
    basePrice: centsToDollars(basePriceCents),
    unitPriceCents,
    unitPrice: centsToDollars(unitPriceCents),
    lineTotalCents,
    lineTotal: centsToDollars(lineTotalCents)
  }
  if (normalizedSubOrder !== undefined) {
    outLine.subOrder = normalizedSubOrder
  } else {
    delete outLine.subOrder
  }
  return outLine
}

const SEPARATE_PACKAGING_OR_ORDER_NOTE_RE =
  /\b(?:orden\s*\d+|order\s*\d+|separad[oa]s?|separate|bolsa\s*(?:aparte|sep|separada|\d+)|otro\s+plato|en\s+otro\s+plato|marcar|etiquetar|label|para\s+(?!llevar\b|comer\b|aqu[ií]\b|ac[aá]\b|hoy\b)(?:el\s+|la\s+)?[a-z]+|\d+\s*(?:y|and|\/|\\)\s*\d+)\b/i

const NON_BLOCKING_CONSOLIDATION_NOTE_TOKENS_RE =
  /^(?:para\s+llevar|to\s+go|for\s+here|para\s+comer\s+aqui|salsas?\s+aparte|condimentos?\s+y\s+salsas?\s+aparte|aparte|on\s+the\s+side|extra|cortesia|courtesy|salsa\s+aparte\s+por\s+defecto)+$/i

/** Sorts courtesy condiment lines into canonical Tacos Gavilan order: cebolla asada (1) -> frijolitos (2) -> salsa (3). */
export function getCanonicalCourtesyCondimentRank(lineName: string): number {
  const n = String(lineName || '').toLowerCase()
  if (/cebolla\s+asada|grilled\s+onion/.test(n)) return 1
  if (/frijol(?:es|itos)?\s+(?:de\s+la\s+olla|d\/l\/o)|^frijolitos\b|pot\s+beans/.test(n)) return 2
  if (!/\b20\s*oz\b/.test(n) && /\bsalsa\s+(?:verde|roja|habanero)|green\s+salsa|red\s+salsa/.test(n)) return 3
  return 0
}

function getCourtesyTailSortBucket(line: KoreOrderLine): number {
  const canon = getCanonicalCourtesyCondimentRank(line.name)
  if (canon > 0) return canon
  if (String(line.itemGuid || '').startsWith('courtesy:item:') || /\(cortes[ií]a\)/i.test(String(line.name || ''))) {
    return 4
  }
  return 0
}

function extractSubOrderBucketKey(line: KoreOrderLine): string {
  if (Number.isInteger(line.subOrder) && (line.subOrder as number) >= 1) {
    return `sub:${line.subOrder}`
  }
  const mOrd = /\b(?:orden|order)\s*(\d+)\b/i.exec(String(line.notes || ''))
  if (mOrd) return `note_ord:${mOrd[1]}`
  return 'sub:1'
}

/**
 * Ordena establemente los condimentos de cortesía standalone al final de cada sub-orden en secuencia canónica:
 * `cebolla asada -> frijolitos (frijol de la olla) -> salsa` (preservando intacto el orden relativo de platillos y bebidas).
 */
export function sortKoreCourtesyCondimentsCanonical(lines: KoreOrderLine[]): { lines: KoreOrderLine[]; changed: boolean } {
  if (!Array.isArray(lines) || lines.length <= 1) return { lines, changed: false }
  const bucketOrder: string[] = []
  const buckets = new Map<string, Array<{ line: KoreOrderLine; origIdx: number; rank: number }>>()
  lines.forEach((line, origIdx) => {
    const bKey = extractSubOrderBucketKey(line)
    if (!buckets.has(bKey)) {
      buckets.set(bKey, [])
      bucketOrder.push(bKey)
    }
    buckets.get(bKey)!.push({ line, origIdx, rank: getCourtesyTailSortBucket(line) })
  })
  const sorted: KoreOrderLine[] = []
  for (const bKey of bucketOrder) {
    const entries = buckets.get(bKey)!
    entries.sort((a, b) => {
      if (a.rank === 0 && b.rank === 0) return a.origIdx - b.origIdx
      if (a.rank === 0) return -1
      if (b.rank === 0) return 1
      if (a.rank !== b.rank) return a.rank - b.rank
      return a.origIdx - b.origIdx
    })
    for (const e of entries) sorted.push(e.line)
  }
  const changed = sorted.some((l, idx) => l !== lines[idx])
  return { lines: changed ? sorted : lines, changed }
}

/**
 * Agrupa líneas 100% idénticas (mismo `itemGuid`, multiset de modificadores idéntico, misma nota normalizada y mismo
 * `needsSalsaChoice`) conservando el `lineId` de la primera aparición y sumando cantidades. Jamás fusiona líneas con
 * notas de orden separada, bolsa separada o empaque dividido, y ordena establemente cortesías al final de cada sub-orden.
 */
export function consolidateIdenticalOrderLines(order: KoreOrderState): KoreOrderState {
  if (!order || !Array.isArray(order.lines) || order.lines.length <= 1) return order
  const byKey = new Map<string, KoreOrderLine>()
  const orderedKeys: string[] = []
  let mergedAny = false

  for (const rawLine of order.lines) {
    if (!rawLine) continue
    const line = recomputeLine(rawLine)
    const rawNote = String(line.notes || '').trim()
    const normNoteRaw = normalizeKoreText(rawNote)
    const normNote = normNoteRaw && NON_BLOCKING_CONSOLIDATION_NOTE_TOKENS_RE.test(normNoteRaw) ? '' : normNoteRaw
    let key: string
    if (normNote && SEPARATE_PACKAGING_OR_ORDER_NOTE_RE.test(normNote)) {
      key = `unique:${line.lineId}`
    } else {
      const modCounts = new Map<string, number>()
      for (const m of line.modifiers || []) {
        const mq = Number.isInteger(m.quantity) && m.quantity > 0 ? m.quantity : 1
        const mk = `${String(m.guid || '').toLowerCase()}::${normalizeKoreText(m.name)}::${Math.round(Number(m.priceCents) || 0)}`
        modCounts.set(mk, (modCounts.get(mk) || 0) + mq)
      }
      const modSig = Array.from(modCounts.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([mk, mq]) => `${mk}x${mq}`)
        .join('|')
      key = `${line.subOrder ?? 1}::${String(line.itemGuid || '').toLowerCase()}::${normalizeKoreText(line.name)}::${line.basePriceCents}::${modSig}::${normNote}::${line.needsSalsaChoice ? '1' : '0'}`
    }
    const existing = byKey.get(key)
    if (existing) {
      mergedAny = true
      byKey.set(key, recomputeLine({ ...existing, quantity: existing.quantity + line.quantity }))
    } else {
      byKey.set(key, line)
      orderedKeys.push(key)
    }
  }

  const candidateLines = mergedAny ? orderedKeys.map((k) => byKey.get(k)!) : order.lines
  const sortedCourtesy = sortKoreCourtesyCondimentsCanonical(candidateLines)
  if (!mergedAny && !sortedCourtesy.changed) return order
  return {
    ...order,
    lines: sortedCourtesy.lines
  }
}

/**
 * Totales de la orden en centavos enteros. Recalcula cada línea desde sus centavos (no confía en `lineTotal`).
 * Impuesto = round_half_up(subtotal × tasa); tasa inválida (NaN, negativa, > 20%) => 0.
 */
export function computeKoreTotals(
  state: KoreOrderState | null | undefined,
  taxRatePct: number | null | undefined,
  opts?: ComputeKoreTotalsOptions
): KoreOrderTotals {
  const rate = sanitizeTaxRatePct(taxRatePct)
  const lines = Array.isArray(state?.lines) ? state!.lines : []
  let subtotalCents = 0
  let itemCount = 0
  for (const raw of lines) {
    if (!raw) continue
    const line = recomputeLine(raw)
    subtotalCents += line.lineTotalCents
    itemCount += Number.isInteger(line.quantity) && line.quantity > 0 ? line.quantity : 0
  }
  const discountCents = opts?.applyTacoTuesday ? computeTacoTuesdayDiscountCents(state, opts.now) : 0
  const netSubtotalCents = Math.max(0, subtotalCents - discountCents)
  // Tasa en milésimas de punto porcentual (11.25% => 11250) para operar solo con enteros.
  const rateMilli = Math.round(rate * 1000)
  const taxCents = netSubtotalCents > 0 ? Math.floor((netSubtotalCents * rateMilli + 50000) / 100000) : 0
  return {
    subtotalCents: netSubtotalCents,
    taxCents,
    totalCents: netSubtotalCents + taxCents,
    ...(discountCents > 0 ? { discountCents } : {}),
    itemCount,
    lineCount: lines.filter(Boolean).length,
    taxRatePct: rate
  }
}

// ---------------------------------------------------------------------------
// Normalización y coincidencia tolerante
// ---------------------------------------------------------------------------

/** Minúsculas, sin acentos (Piña -> pina), `&` -> and, sin puntuación. */
export function normalizeKoreText(input: unknown): string {
  return String(input ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/(?<=[a-z0-9])['’](?=[a-z0-9])/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\bsuper(?=(?:burritos?|quesadillas?|mulitas?|nachos?|tortas?|tacos?|sopes?|platos?)\b)/g, 'super ')
    .replace(/\s+/g, ' ')
    .trim()
}

const CON_TODO_TOKEN = 'zzcontodo'
const COURTESY_CEBOLLA_ASADA_TOKEN = 'zzcebollaasada'
const COURTESY_FRIJOL_OLLA_TOKEN = 'zzfrijoldelaolla'
const CAFE_DE_OLLA_TOKEN = 'zzcafedeolla'
const BOTH_SALSAS_TOKEN = 'zzbothsalsapair'
const NO_SALSA_TOKEN = 'zznosalsa'
const NEEDS_SALSA_CHOICE_TOKEN = 'zzneedssalsachoice'
const COURTESY_CONTAINER_TOKENS = new Set([
  'side', 'vasito', 'vasitos', 'frasquito', 'frasquitos', 'pomito', 'pomitos', 'botecito', 'botecitos',
  'vaso', 'vasos', 'porcion', 'porciones', 'porcione', 'bolsita', 'bolsitas', 'chiquito', 'chiquitos', 'pequeno', 'pequenos',
  'cortesia', 'cortesias', 'gratis', 'grati', 'free', 'cup', 'cups', 'copa', 'copas', 'copita', 'copitas',
  'paquete', 'paquetes', 'paquetito', 'paquetitos', 'packet', 'packets', 'package', 'packages', 'mix',
  'container', 'containers', 'orden', 'ordenes', 'ordene',
  'quiero', 'quisiera', 'dame', 'deme', 'regala', 'regalame', 'unas', 'unos', 'una', 'un'
])

/** Reescrituras de frases (sobre texto ya normalizado) aplicadas igual a consultas y a nombres del menú. */
const PHRASE_REWRITES: Array<[RegExp, string]> = [
  [
    /(?<!\b(?:sin|no|without)\s+)\b(?:ceboll(?:a|as|ita|itas)\s+(?:asad(?:a|as)|dorad(?:a|as)|toread(?:a|as)|guisad(?:a|as)|al\s+grill|cambray)|(?:grilled|roasted|charred)\s+onions?)\b/g,
    ` ${COURTESY_CEBOLLA_ASADA_TOKEN} `
  ],
  [
    /(?<!\b(?:sin|no|without)\s+)\bcebollitas?\b(?!\s+(?:y|con|and|ni)\s+cilantro\b)/g,
    ` ${COURTESY_CEBOLLA_ASADA_TOKEN} `
  ],
  [
    /(?<!\b(?:sin|no|without)\s+)\b(?:frijolitos|(?:vasitos?|frasquitos?|pomitos?|copitas?|botecitos?)\s+de\s+frijol(?:es|itos)?|frijol(?:es|itos)?\s+(?:chiquitos?|pequenos?|en\s+(?:vasitos?|frasquitos?|pomitos?|copitas?|botecitos?))|(?<!\b(?:con|with)\s+)(?:un\s+)?poquitos?\s+de\s+frijol(?:es|itos)?|frijol(?:es|itos)?(?:\s+(?:de\s+la\s+olla|de\s+olla|enteros?|en\s+caldo|caldosos?|aparte|al\s+lado|de\s+lado|en\s+vasito))?\s+(?:de\s+cortesia|cortesia|gratis|sin\s+costo|suplementarios?)|frijol(?:es|itos)?\s+(?:de\s+(?:la\s+)?olla|enteros?|en\s+caldo|caldosos?)|(?:whole(?:\s+(?:pot|pinto))?|pot|free|courtesy|complimentary)(?:\s+(?:side|cup|container|order|portion|small|little|of)){0,4}\s+beans?|(?:(?:little|small)\s+)?cups?\s+of\s+beans?|beans?\s+(?:from|in)\s+the\s+pot|frijol\s+d\s*l\s*o)\b/g,
    ` ${COURTESY_FRIJOL_OLLA_TOKEN} `
  ],
  [/\b(?:con todo|with everything|everything on it|all the way|todo incluido)\b/g, ` ${CON_TODO_TOKEN} `],
  [/\bbeef\s+head\b/g, 'cabeza'],
  [/\bbeef\s+tongue\b/g, 'lengua'],
  [/\bpork\s+(?:stomach|maw)\b/g, 'buche'],
  [/\bmexican\s+sausage\b/g, 'chorizo'],
  [/\b(?:sausage\s+torta|torta\s+(?:de\s+)?sausage)\b/g, 'torta salchicha'],
  [/\b(?:agua|aguas)\s+(?:natural(?:es)?|embotelladas?|purificadas?|de\s+botella|al\s+tiempo|a\s+temperatura\s+ambiente|sin\s+refrigerar|room\s+temp(?:erature)?)\b/g, 'bottled water'],
  [/\broom\s+temp(?:erature)?\s+waters?\b/g, 'bottled water'],
  [/\bbotellas? de agua\b/g, 'bottled water'],
  [/\b(?:bottles? of water|water bottles?)\b/g, 'bottled water'],
  [/\bcoca(?: cola)? (?:de dieta|light|diet)\b/g, 'diet coke'],
  [/\bdiet coca(?: cola)?\b/g, 'diet coke'],
  [/\bcoca(?:\s+cola)?\s+(?:cero|zero|sin\s+azucar)\b/g, 'coke zero'],
  [/\bcoca(?: cola)?\b/g, 'coke'],
  [/\bfanta (?:de )?naranja\b/g, 'orange fanta'],
  [/\borange soda\b/g, 'orange fanta'],
  [/\b(?:fanta|sodas?|refrescos?)\s+(?:de\s+)?fresa\b/g, 'strawberry fanta'],
  [/\bstrawberry\s+(?:fanta|sodas?)\b/g, 'strawberry fanta'],
  [/\bte (?:helado|frio)\b/g, 'iced tea'],
  [/(?:^\s*|(?<=\b(?:un|una|dos|tres|cuatro|medium|large|mediano|mediana|grande)\s+))te(?=\s*$|\s+(?:mediano|mediana|grande|medium|large|helado|frio|sin|con|dulce|sweet|unsweetened|no|light|poco|extra)\b)/g, 'iced tea'],
  [/\bice tea\b/g, 'iced tea'],
  [/\b(?:1\s*\/\s*2|1\s+2)\s+(?:tray|charola)\b/g, 'half tray'],
  [/\bbreaded\s+steak\b/g, 'milanesa'],
  [/\b(?:breakfast|desayunos?)\s+(burritos?|tortas?)\b/g, '$1 huevo'],
  [/\b(burritos?|tortas?)\s+(?:de\s+)?(?:breakfast|desayunos?)\b/g, '$1 huevo'],
  [/\b(?:platos?|plates?)\s+(?:de\s+)?(?:breakfast|desayunos?)\s+(?:(?:de|con|with)\s+)?(?:huevos?|eggs?)\b/g, 'huevos'],
  [/\b(?:breakfast|desayunos?)\s+(?:platos?|plates?)\s+(?:(?:de|con|with)\s+)?(?:huevos?|eggs?)\b/g, 'huevos'],
  [
    /\b(?:(?:platos?|plates?)\s+(?:de\s+)?(?:breakfast|desayunos?)|(?:breakfast|desayunos?)\s+(?:platos?|plates?))(?=\s+(?:(?:de|con|with|a\s+la)\s+)?(?:asada|carne\s+asada|steak|beef|chorizo|mexican\s+sausage|jamon|ham|salchichas?|sausage|wieners?|hot\s*dogs?|mexicana|rancheros?)\b)/g,
    'huevos'
  ],
  [
    /\b(asada|carne\s+asada|steak|beef|chorizo|mexican\s+sausage|jamon|ham|salchichas?|sausage|wieners?|hot\s*dogs?|mexicana|rancheros?)\s+(?:breakfast|desayunos?)\s+(?:platos?|plates?)\b/g,
    'huevos $1'
  ],
  [/\b(?:platos?|plates?)\s+(?:de\s+)?(huevos?|eggs?)\b/g, '$1'],
  [
    /\b(asada|carne\s+asada|steak|beef|chorizo|mexican\s+sausage|jamon|ham|salchichas?|sausage|wieners?|hot\s*dogs?|mexicana|rancheros?)\s+(?:and|y|con|with)\s+(?:huevos?|eggs?)\s+(?:platos?|plates?)\b/g,
    'huevos $1'
  ],
  [
    /\b(huevos?|eggs?)\b((?:\s+(?:con|de|a\s+la|la|and|with|asada|carne|steak|beef|chorizo|jamon|ham|salchichas?|sausage|mexicana|rancheros?)){1,5})\s+(?:platos?|plates?)\b/g,
    '$1$2'
  ],
  [/(?<!\b(?:sin|no|without)\s+)\bfrijoles?\s+enteros?\b/g, ` ${COURTESY_FRIJOL_OLLA_TOKEN} `],
  [
    /\b(?:cafecitos?|cafes?|coffees?)\s+(?:de\s+(?:la\s+)?(?:olla|hoya)|mexicanos?|tradicional(?:es)?(?:\s+de\s+olla)?|con\s+canela(?:\s+y\s+piloncillo)?)\b/g,
    ` coffee ${CAFE_DE_OLLA_TOKEN} `
  ],
  [/\b(?:spiced\s+mexican|mexican\s+spiced|mexican|cinnamon|olla|hoya)\s+coffees?\b/g, ` coffee ${CAFE_DE_OLLA_TOKEN} `],
  [/\bfes?\s+de\s+(?:la\s+)?(?:olla|hoya)\b/g, ` coffee ${CAFE_DE_OLLA_TOKEN} `],
  [/\bcafecitos?\b/g, 'coffee'],
  [/\bcafes?\b/g, 'coffee'],
  [
    /\b(?:agua|aguas)\s+(?:frescas?\s+)?(median[oa]s?|grandes?|chiquit[oa]s?|chic[oa]s?|pequen[oa]s?|medium|large|small|regular(?:es)?|\d{2}\s*(?:oz|onzas?))\s+(?:frescas?\s+)?(?:de\s+)?limon\b/g,
    '$1 lemonade'
  ],
  [
    /\b(?:fanta|sodas?|refrescos?)\s+(median[oa]s?|grandes?|chiquit[oa]s?|chic[oa]s?|pequen[oa]s?|medium|large|small|regular(?:es)?|\d{2}\s*(?:oz|onzas?))\s+(?:de\s+)?fresa\b/g,
    '$1 strawberry fanta'
  ],
  [/\b(?:agua|aguas)\s+(?:frescas?\s+)?de\s+limon\b/g, 'lemonade'],
  [/\blimonada\b/g, 'lemonade'],
  [/\borchata\b/g, 'horchata'],
  [/\brice\s+waters?\b/g, 'horchata'],
  [/\bhibiscus\b/g, 'jamaica'],
  [/\bpineapple\b/g, 'pina'],
  [/\btamarind\b/g, 'tamarindo'],
  [
    /\b(?:jugos?|juices?)\s+((?:(?:median[oa]s?|grandes?|chiquit[oa]s?|chic[oa]s?|pequen[oa]s?|medium|large|small|regular(?:es)?|\d{2}\s*(?:oz|onzas?))\s+)?)(?:de\s+|of\s+)?pina\b/g,
    '$1pina'
  ],
  [/\bpina\s+(?:jugos?|juices?)\b/g, 'pina'],
  [
    /\b(?:agua|aguas)\s+(?:frescas?\s+)?(median[oa]s?|grandes?|chiquit[oa]s?|chic[oa]s?|pequen[oa]s?|medium|large|small|regular(?:es)?|\d{2}\s*(?:oz|onzas?))\s+(?:frescas?\s+)?(?:de\s+)?(horchata|jamaica|pina|tamarindo)\b/g,
    '$1 $2'
  ],
  [/\b(?:agua|aguas)\s+(?:frescas?\s+)?de\s+(horchata|jamaica|pina|tamarindo)\b/g, '$1'],
  [/\b(horchata|jamaica|pina|tamarindo)\s+(?:aguas?\s+frescas?|fresh\s+waters?|waters?)\b/g, '$1'],
  [/\b22\s*(?:oz|onzas?)\b/g, 'medium'],
  [/\b32\s*(?:oz|onzas?)\b/g, 'large'],
  [/\b128\s*(?:oz|onzas?)\b/g, 'gallon'],
  [/\b(?:16\s*(?:oz|onzas?)|vasos?|vasitos?|cups?)\s+(?:(?:de|of)\s+)?(champurrados?|coffees?|cafes?(?:\s+de\s+(?:la\s+)?olla)?)\b/g, '$1'],
  [/\b(champurrados?|coffees?|cafes?(?:\s+de\s+(?:la\s+)?olla)?)\s+(?:de\s+)?16\s*(?:oz|onzas?)\b/g, '$1'],
  [/\bbrc\b/g, 'beans cheese rice'],
  [/\bfri\s+que\b/g, 'bean cheese'],
  [/\b(?:solo|solamente|puro|only|just)\s+(?:queso|cheese)\b/g, 'cheese'],
  [/\b(?:vegetarian[oa]?s?|veggie)\s+(?:super\s+)?nachos?\b/g, 'super nachos no carne'],
  [/\b(?:super\s+)?nachos?\s+(?:de\s+)?(?:vegetarian[oa]?s?|veggie)\b/g, 'super nachos no carne'],
  [/\b(?:cheese cake|pay de queso|pie de queso)\b/g, 'cheesecake'],
  [
    /\b(?:tacos?\s+plates?|(?:platos?|plates?|combos?)\s+(?:de\s+|of\s+|with\s+|con\s+)?(?:(?:3|tres|three)\s+)?tacos?(?:\s+sencillos?)?(?:\s+(?:con|with)\s+(?:arroz|frijol(?:es)?|rice|beans?)(?:\s+(?:y|and)\s+(?:arroz|frijol(?:es)?|rice|beans?))?)?|(?:ordenes?|orden)\s+(?:de\s+)?(?:(?:3|tres|three)\s+)?tacos?(?:\s+(?:de\s+)?(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas|vegetariano))?\s+(?:con|with)\s+(?:arroz|frijol(?:es)?|rice|beans?)(?:\s+(?:y|and)\s+(?:arroz|frijol(?:es)?|rice|beans?))?|(?:3|tres|three)\s+tacos?(?:\s+(?:de\s+)?(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas|vegetariano))?\s+(?:plate|combo|(?:con|with)\s+(?:arroz|frijol(?:es)?|rice|beans?)(?:\s+(?:y|and)\s+(?:arroz|frijol(?:es)?|rice|beans?))?))\b/g,
    'taco plate'
  ],
  [/\bhuevos?\s+rancheros?\s+plates?\b/g, 'huevos rancheros'],
  [/(?<!taco )\bplates?\b/g, 'plato'],
  [/\b(?:solo|solamente|puro|pura|nomas|no\s+mas|nada\s+mas|all|just|only)\s+(?:con\s+)?(?:the\s+|la\s+)?carne\s+asada\b/g, 'meat only asada'],
  [/\b(?:solo|solamente|puro|pura|nomas|no\s+mas|nada\s+mas|all|just|only)\s+(?:con\s+)?(?:the\s+|la\s+)?(?:carne|meat)\b/g, 'meat only'],
  [/(?<!\b(?:uno|una|dos|tres|cuatro|cinco|\d+|otro|otra|un\s+poco|con|tacos?|burritos?|tortas?|sopes?|mulitas?|quesadillas?)\s+)\bmas\s+con\s+(?:the\s+|la\s+)?carne\s+asada\b/g, 'meat only asada'],
  [/(?<!\b(?:uno|una|dos|tres|cuatro|cinco|\d+|otro|otra|un\s+poco|con|tacos?|burritos?|tortas?|sopes?|mulitas?|quesadillas?)\s+)\bmas\s+con\s+(?:the\s+|la\s+)?(?:carne|meat)\b/g, 'meat only'],
  [/\bcarne asada\b/g, 'asada'],
  [/\bal\s*pastor\b/g, 'pastor'],
  [/\b(?:cheese\s+nachos?|nachos?\s+(?:de\s+|solo\s+|con\s+solo\s+)?queso)\b/g, 'super nachos no carne'],
  [/(?<!super )\bnachos?\b(?!\s+cheese\b)/g, 'super nachos'],
  [/\bsuper\s+sopes?\b/g, 'sope'],
  [/\bmuletas?\b/g, 'mulita'],
  [/\bcrema(?: agria)?\b/g, 'sour cream'],
  // Pickled Jalapeños SOLO cuando el cliente dice explícitamente vinagre/curtidos/escabeche/pickled o hot/pickled carrots/zanahorias (v1.5.3 #13:37).
  [/\b(?:chiles?\s+(?:jalapenos?\s+)?(?:en\s+vinagre|curtidos?|en\s+escabeche)|jalapenos?\s+(?:en\s+vinagre|curtidos?|en\s+escabeche|pickled)|pickled\s+jalapenos?|(?:(?:extra|hot|spicy|pickled|jalapeno)\s+)*carrots?|zanahorias?(?:\s+(?:en\s+vinagre|curtidas?|picantes?|en\s+escabeche))?)\b/g, 'pickled jalapenos'],
  // "Chiles jalapeños" / "jalapeños en grill" / "dorados" / "chiles toreados" / "chiles asados" = Cebolla Asada (cortesía $0.00), NUNCA Pickled Jalapeños.
  // v1.6.5: Emitir COURTESY_CEBOLLA_ASADA_TOKEN directo porque la regla de cebolla asada (L1054) ya corrió antes!
  // v1.6.6: Cubre "en grill", "al grill", "grill", "dorados", "fritos", "tatemados", "chiles dorados", "chilitos asados", "grilled/roasted/charred/fried/toasted jalapeños/chiles/peppers" sin dejar tokens sueltos.
  [/(?<!\b(?:sin|no|without)\s+)\b(?:(?:chiles?|chilitos?)\s+(?:jalapenos?(?:\s+(?:(?:en\s+(?:el\s+)?|al\s+)?grill|on\s+(?:the\s+)?grill|asados?|dorados?|toreados?|fritos?|tatemados?))?|toreados?|asados?|dorados?|fritos?|tatemados?|(?:en\s+(?:el\s+)?|al\s+)?grill)(?:\s+asados?)?|jalapenos?\s+(?:(?:en\s+(?:el\s+)?|al\s+)?grill|on\s+(?:the\s+)?grill|asados?|dorados?|toreados?|fritos?|tatemados?|grilled|roasted|charred|fried|toasted)|(?:grilled|roasted|charred|fried|toasted)\s+(?:jalapenos?|chiles?|peppers?)|(?:chiles?|peppers?)\s+(?:grilled|roasted|charred|fried|toasted))\b(?!\s+(?:en\s+vinagre|curtid|en\s+escabeche|pickled|rellen))/g, ` ${COURTESY_CEBOLLA_ASADA_TOKEN} `],
  [/\b(?:chiles?\s+verdes?|picante\s+verde)\b/g, 'salsa verde'],
  [/\b(?:chiles?\s+roj[oa]s?|picante\s+roj[oa])\b/g, 'salsa roja'],
  [
    /\b(?:(?:salsas?|chiles?)\s+(?:verde\s+y\s+(?:(?:salsa|chile)\s+)?roj[oa]|roj[oa]\s+y\s+(?:(?:salsa|chile)\s+)?verde)|(?:ambas|las\s+dos|de\s+las\s+dos)\s+(?:salsas?|chiles?)|(?:both|red\s+and\s+green|green\s+and\s+red)\s+(?:salsas?|sauces?)|green\s+(?:salsa|sauce)\s+and\s+red\s+(?:salsa|sauce)|red\s+(?:salsa|sauce)\s+and\s+green\s+(?:salsa|sauce))\b/g,
    ` ${BOTH_SALSAS_TOKEN} `
  ],
  [/\b(?:sin|no|without|nada\s+de|cero)\s+(?:salsas?|chiles?|picante|hot\s+sauce)\b(?!\s+(?:verde|roj[oa]|green|red)\b)/g, ` ${NO_SALSA_TOKEN} `],
  [
    /\b(?:(?:con|echale|ponle|pongale|agregale)\s+(?:chile|chiles|chilito|salsa|salsita|picante))\b(?!\s+(?:verde|roj[oa]|jalapeno|en\s+vinagre|curtid|rellen))/g,
    ` ${NEEDS_SALSA_CHOICE_TOKEN} `
  ],
  [/\b(?:solo|solamente|pura|nomas|nada\s+mas|only|just)\s+(?:cebollas?|onions?)\b/g, 'con cebolla'],
  [/\b(?:cebollas?|onions?)\s+(?:solamente|nomas|only)\b/g, 'con cebolla'],
  [/\b(?:solo|solamente|puro|nomas|nada\s+mas|only|just)\s+cilantro\b/g, 'con cilantro'],
  [/\bcilantro\s+(?:solamente|nomas|only)\b/g, 'con cilantro'],
  [/\b(?:sin|without|hold the|hold|excepto|except|salvo)\b/g, 'no'],
  [/\btortillas? de harina\b/g, 'flour tortilla'],
  [/\btortillas? de maiz\b/g, 'corn tortilla'],
  [
    /\b(?:tortillas?\s+(?:mitad\s+y\s+mitad|half\s+and\s+half|mixtas?|mixed|combinadas?)|mitad\s+harina\s+(?:y\s+)?mitad\s+maiz|mitad\s+maiz\s+(?:y\s+)?mitad\s+harina|half\s+flour\s+(?:and\s+)?half\s+corn|half\s+corn\s+(?:and\s+)?half\s+flour)\b/g,
    'half flour corn'
  ],
  [/\b(?:carne\s+bien\s+(?:dorad[ao]s?|asad[ao]s?)|bien\s+(?:dorad[ao]s?|asad[ao]s?)\s+la\s+carne|extra\s+grilled|(?:crispy|extra\s+crispy|well\s+done)\s+meat)\b/g, 'carne dorada'],
  [/\b(?:tortillas?\s+bien\s+dorad[ao]s?|crispy\s+tortillas?|(?:grill(?:ed)?|toast(?:ed)?)\s+(?:that\s+|the\s+|my\s+)?(?:burritos?|quesadillas?|mulitas?|tortillas?)|(?:burritos?|quesadillas?|mulitas?)\s+(?:bien\s+)?(?:dorad[ao]s?|grilled|toasted)|dorar\s+(?:el\s+|la\s+|ese\s+|esa\s+)?(?:burrito|quesadilla|mulita|tortilla))\b/g, 'tortilla dorada'],
  [/\b(?:pan\s+bien\s+dorad[ao]s?|teleras?\s+(?:bien\s+)?dorad[ao]s?|toasted\s+(?:bun|roll))\b/g, 'pan dorado'],
  [/\btoasted\s+bread\b/g, 'pan tostado'],
  [/\b(?:(?:partid[oa]s?|partir(?:lo|la|los|las)?|cortad[oa]s?|cortar(?:lo|la|los|las)?)\s+(?:en\s+(?:dos|2)|(?:a|por)\s+(?:la\s+)?mitad)|cut\s+in\s+(?:half|two|2)|split\s+in\s+(?:half|two|2))\b/g, 'partido en dos'],
  [/\b(?:(?:partid[oa]s?|cortad[oa]s?|cortar(?:lo|la|los|las)?)\s+en\s+(?:cuatro|4)|cut\s+in\s+(?:four|4|quarters))\b/g, 'partido 4'],
  [/\b(?:huevos?\s+)?revueltos?\b/g, 'scrambled'],
  [/\b(?:huevos?\s+)?estrellados?\b/g, 'sunny side up'],
  [/\b(?:huevos?\s+)?(?:volteados?|tiernos?|tibios?)\b/g, 'over easy'],
  [/\b(?:huevos?\s+)?(?:over\s+medium|termino\s+medio|medio\s+cocid[oa]s?)\b/g, 'medium well'],
  [/\b(?:bien\s+cocid[oa]s?|bien\s+cocinad[oa]s?|over\s+hard)\b/g, 'well done'],
  [/\b(?:(?:no|sin)\s+yemas?|(?:puras?|solo|solamente|puro)\s+claras?|claras?\s+de\s+huevos?|(?:only\s+)?egg\s+whites?(?:\s+only)?|^\s*claras?\s*$)\b/g, 'no yolk'],
  [/\bqueso (?:aparte|al lado|a un lado|por separado|en un lado)\b/g, 'queso on the side'],
  [/\bcheese on the side\b/g, 'queso on the side'],
  [/\bqueso (?:encima|arriba|sobre los chips|en los chips|sobre los totopos)\b/g, 'queso on the chips'],
  [/\bcheese on (?:top|the chips)\b/g, 'queso on the chips'],
  [/\b(?:cebollas?|onions?)\s+(?:y|con|and|with)(?:\s+(?:con|with))?\s+cilantro\b/g, 'onions and cilantro'],
  [/\bcilantro\s+(?:y|con|and|with)(?:\s+(?:con|with))?\s+(?:cebollas?|onions?)\b/g, 'onions and cilantro'],
  [/\bverduras?\b/g, 'onions and cilantro'],
  [/\bsalsa (?:rojo|roja|red)\b/g, 'salsa roja'],
  [/\b(?:red salsa|red sauce)\b/g, 'salsa roja'],
  [/\bsalsa (?:green|verde)\b/g, 'salsa verde'],
  [/\b(?:green salsa|green sauce)\b/g, 'salsa verde'],
  [/\b(?:doble|double|extra) (?:carne|meat)\b/g, 'double carne'],
  [/\bgalon(?:es)?\b/g, 'gallon'],
  [/\b(?:termic[oa]s?|to\s+go\s+box(?:es)?|cajas?|cajitas?|barrilitos?|barril(?:es)?)\b/g, 'box']
]

/** Sinónimos/canónicos por token (se aplican a ambos lados: consulta y menú). */
const TOKEN_CANON: Record<string, string> = {
  vegetariano: 'vegetarian', vegetariana: 'vegetarian', vegetarianos: 'vegetarian', veggie: 'vegetarian', vegetal: 'vegetarian',
  huevo: 'huevo', huevos: 'huevo', egg: 'huevo', eggs: 'huevo',
  frijol: 'bean', frijoles: 'bean', bean: 'bean', beans: 'bean', refried: 'bean', refrito: 'bean', refritos: 'bean',
  arroz: 'rice', rice: 'rice',
  queso: 'cheese', cheese: 'cheese', quesito: 'cheese',
  pollo: 'pollo', chicken: 'pollo',
  asada: 'asada', steak: 'asada', beef: 'asada', sasada: 'asada',
  pastor: 'pastor', adobada: 'pastor', adobado: 'pastor',
  super: 'super', supreme: 'super', supremo: 'super', suprema: 'super', supremos: 'super', supremas: 'super',
  lengua: 'lengua', tongue: 'lengua', lingua: 'lengua',
  cabeza: 'cabeza', head: 'cabeza',
  maw: 'buche',
  carnita: 'carnitas', carnitas: 'carnitas',
  sausage: 'salchicha',
  jamon: 'jamon', ham: 'jamon',
  salchicha: 'salchicha', wiener: 'salchicha', hotdog: 'salchicha', salchichas: 'salchicha',
  milanesa: 'milanesa', breaded: 'milanesa', empanizada: 'milanesa', empanizado: 'milanesa',
  carne: 'carne', meat: 'carne', protein: 'carne', libra: 'lb', libras: 'lb', pound: 'lb', pounds: 'lb',
  tortilla: 'tortilla', tortillas: 'tortilla',
  harina: 'flour', flour: 'flour',
  maiz: 'corn', corn: 'corn',
  medium: 'medium', mediana: 'medium', mediano: 'medium', medianas: 'medium', medianos: 'medium', regularsize: 'medium',
  large: 'large', grande: 'large', grandes: 'large', big: 'large',
  small: 'small', chica: 'small', chico: 'small', pequena: 'small', pequeno: 'small', chiquita: 'small',
  cebolla: 'onion', cebollas: 'onion', onion: 'onion', onions: 'onion', cebollita: 'onion',
  limon: 'lime', limones: 'lime', lime: 'lime', limes: 'lime', lemon: 'lime', lemons: 'lime',
  jalapeno: 'jalapeno', jalapenos: 'jalapeno',
  pickled: 'pickled', vinagre: 'pickled', escabeche: 'pickled', curtido: 'pickled', curtidos: 'pickled',
  roja: 'roja', rojo: 'roja', red: 'roja',
  verde: 'verde', green: 'verde',
  salsa: 'salsa', sauce: 'salsa', salsas: 'salsa',
  agua: 'water', water: 'water', aguas: 'water',
  papitas: 'chips', totopos: 'chips', chip: 'chips', chips: 'chips',
  guac: 'guacamole', guacamole: 'guacamole', aguacate: 'guacamole', avocado: 'guacamole',
  doble: 'double', double: 'double',
  mitad: 'half', mitades: 'half', half: 'half',
  dorado: 'dorada', dorados: 'dorada', doradas: 'dorada', dorada: 'dorada',
  doradita: 'dorada', doradito: 'dorada', doraditas: 'dorada', doraditos: 'dorada',
  grasa: 'grasa', aceite: 'grasa', oil: 'grasa', grease: 'grasa', fat: 'grasa',
  partido: 'partido', partida: 'partido', partidos: 'partido', partidas: 'partido', cortado: 'partido', cortada: 'partido',
  mexican: 'mexicana', mexicana: 'mexicana', mexicano: 'mexicana',
  nacho: 'nacho', nachos: 'nacho',
  soda: 'soda_generic', sodas: 'soda_generic', refresco: 'soda_generic', refrescos: 'soda_generic',
  lechuga: 'lettuce', lettuce: 'lettuce',
  mayonesa: 'mayo', mayo: 'mayo', mayonnaise: 'mayo',
  tomate: 'tomato', tomates: 'tomato', jitomate: 'tomato', jitomates: 'tomato', tomato: 'tomato', tomatoes: 'tomato',
  naranja: 'orange', orange: 'orange',
  fresa: 'strawberry', strawberry: 'strawberry',
  azucar: 'sugar', sugar: 'sugar',
  postre: 'dessert', postres: 'dessert', dessert: 'dessert', desserts: 'dessert', pastel: 'dessert', pasteles: 'dessert', cake: 'dessert', cakes: 'dessert',
  bebida: 'drink', bebidas: 'drink', drink: 'drink', drinks: 'drink', toma: 'drink',
  desayuno: 'breakfast', desayunos: 'breakfast', breakfast: 'breakfast',
  lado: 'side', side: 'side', sides: 'side', aparte: 'side'
}

const STOP_TOKENS = new Set([
  'de', 'del', 'la', 'el', 'los', 'las', 'un', 'una', 'unos', 'unas', 'con', 'y', 'and', 'of', 'the', 'a', 'an', 'with',
  'por', 'favor', 'please', 'para', 'me', 'da', 'das', 'quiero', 'want', 'order', 'orders', 'orden', 'ordenes', 'i', 'to', 'en', 'al', 'on',
  'get', 'can', 'could', 'have', 'dame', 'deme', 'pon', 'ponle', 'le', 'lo', 'tambien', 'also', 'some', 'otro', 'otra',
  'another', 'porfa', 'pls', 'that', 'this', 'ese', 'esa', 'este', 'esta', 'it', 'its', 'tu', 'su', 'mi', 'oz'
])

/** Tokens "suaves": se descartan si la consulta completa no coincide (ej. "extra guacamole" en burrito => Guacamole). */
const SOFT_TOKENS = new Set([
  'extra', 'add', 'agregar', 'agrega', 'mas', 'more', 'regular', 'plain', 'normal', 'sencillo', 'sencilla',
  'medium', 'large', 'small', 'soda_generic', 'side'
])
const SIZE_TOKENS = new Set(['medium', 'large', 'small'])

const NUMBER_WORDS: Record<string, number> = {
  un: 1, una: 1, uno: 1, one: 1, dos: 2, two: 2, tres: 3, three: 3, cuatro: 4, four: 4, cinco: 5, five: 5,
  seis: 6, six: 6, siete: 7, seven: 7, ocho: 8, eight: 8, nueve: 9, nine: 9, diez: 10, ten: 10,
  once: 11, eleven: 11, doce: 12, twelve: 12, trece: 13, thirteen: 13, catorce: 14, fourteen: 14,
  quince: 15, fifteen: 15, dieciseis: 16, sixteen: 16, diecisiete: 17, seventeen: 17,
  dieciocho: 18, eighteen: 18, diecinueve: 19, nineteen: 19, veinte: 20, twenty: 20
}

function singularize(tok: string): string {
  if (tok.length > 3 && tok.endsWith('s') && !tok.endsWith('ss')) return tok.slice(0, -1)
  return tok
}

function canonicalToken(tok: string): string {
  if (TOKEN_CANON[tok]) return TOKEN_CANON[tok]
  const sing = singularize(tok)
  if (TOKEN_CANON[sing]) return TOKEN_CANON[sing]
  return sing
}

function applyPhraseRewrites(normalized: string): string {
  let out = ` ${normalized} `
  for (const [re, rep] of PHRASE_REWRITES) out = out.replace(re, rep)
  return out.replace(/\s+/g, ' ').trim()
}

/** Tokens canónicos (sin stopwords, sin duplicados) de un texto. */
export function koreCanonicalTokens(text: unknown): string[] {
  const speechNormalized = normalizeKoreCustomerSpeech(String(text ?? ''), { mode: 'drive_thru' })
  const rewritten = applyPhraseRewrites(normalizeKoreText(speechNormalized))
  const out: string[] = []
  for (const raw of rewritten.split(' ')) {
    if (!raw || STOP_TOKENS.has(raw)) continue
    const c = canonicalToken(raw)
    if (c && !STOP_TOKENS.has(c) && !out.includes(c)) out.push(c)
  }
  return out
}

function levenshtein(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1
  const prev = new Array(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j
  for (let i = 1; i <= a.length; i++) {
    let cur = [i]
    let rowMin = i
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      cur.push(v)
      if (v < rowMin) rowMin = v
    }
    if (rowMin > max) return max + 1
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j]
    cur = []
  }
  return prev[b.length]
}

const KORE_FUZZY_BLOCKED_TOKENS = new Set(['tarta', 'tartas', 'fresa', 'fresas', 'hotdog', 'hotdogs'])

function tokenMatches(q: string, t: string): boolean {
  if (q === t) return true
  if (KORE_FUZZY_BLOCKED_TOKENS.has(q) || KORE_FUZZY_BLOCKED_TOKENS.has(t)) return false
  if (q.length < 5 || t.length < 5 || q[0] !== t[0]) return false
  const max = Math.min(q.length, t.length) >= 8 ? 2 : 1
  return levenshtein(q, t, max) <= max
}

interface Candidate<T> {
  value: T
  tokens: string[]
  label: string
}

interface Ranked<T> extends Candidate<T> {
  qMatched: number
  coverage: number
  noPenalty: number
}

function rankCandidates<T>(queryTokens: string[], candidates: Candidate<T>[]): Ranked<T>[] {
  const queryHasNo = queryTokens.includes('no')
  const ranked: Ranked<T>[] = []
  for (const c of candidates) {
    if (c.tokens.length === 0) continue
    const matchedItem = new Set<number>()
    let qMatched = 0
    for (const q of queryTokens) {
      let hit = false
      c.tokens.forEach((t, idx) => {
        if (tokenMatches(q, t)) {
          matchedItem.add(idx)
          hit = true
        }
      })
      if (hit) qMatched++
    }
    if (qMatched === 0) continue
    ranked.push({
      ...c,
      qMatched,
      coverage: matchedItem.size / c.tokens.length,
      noPenalty: !queryHasNo && c.tokens.includes('no') ? 1 : 0
    })
  }
  ranked.sort(
    (a, b) =>
      b.qMatched - a.qMatched ||
      a.noPenalty - b.noPenalty ||
      b.coverage - a.coverage ||
      a.label.length - b.label.length
  )
  return ranked
}

interface PickResult<T> {
  match: T | null
  ambiguous: Ranked<T>[]
  partial: Ranked<T>[]
  droppedTokens: string[]
}

const IMPLICIT_ITEM_DESCRIPTOR_TOKENS = new Set(['breakfast', 'huevo', 'tostado', 'side', 'order'])

function pickOnce<T>(queryTokens: string[], candidates: Candidate<T>[], mode: 'item' | 'option'): PickResult<T> {
  const queryHasNo = queryTokens.includes('no')
  const queryHasHalf = queryTokens.includes('half')
  const effectiveCandidates =
    mode === 'option'
      ? candidates.filter((c) => {
          if (queryHasNo ? !c.tokens.includes('no') : c.tokens.includes('no')) return false
          // Jamás empatar modificadores "Half <Carne> ($0.00)" si la consulta NO pidió mitad/half (ej. "Extra Asada" tras descartar soft tokens)
          const grpGuid = (c.value as any)?.group?.guid
          if (!queryHasHalf && (grpGuid === KORE_BURRITO_HALF_MEAT_GROUP_GUID || /^half\s+(?:asada|pastor|pollo|chorizo|cabeza|lengua|buche|carnitas|jamon|salchicha)$/i.test(c.label))) {
            return false
          }
          // Jamás secuestrar "tortilla sin grasa" / "1 tortilla" / "tortilla a mano" hacia "Tortilla Dorada" (o Carne/Pan/Sope Dorado) si la consulta NO pidió dorado/crispy/tostado
          const queryHasCrispy = queryTokens.includes('dorada') || queryTokens.includes('crispy') || queryTokens.includes('toasted') || queryTokens.includes('tostado')
          if (!queryHasCrispy && /^(?:tortilla|carne|pan|sope)\s+dorad[ao]$/i.test(c.label)) {
            return false
          }
          return true
        })
      : candidates
  const ranked = rankCandidates(queryTokens, effectiveCandidates)
  const full = ranked.filter((r) => r.qMatched === queryTokens.length)
  if (queryTokens.length === 0 || full.length === 0) {
    return { match: null, ambiguous: [], partial: ranked.slice(0, 6), droppedTokens: [] }
  }
  const best = full[0]
  const second = full[1]
  const strictlyBetter = (a: Ranked<T>, b?: Ranked<T>) =>
    !b || a.noPenalty < b.noPenalty || (a.noPenalty === b.noPenalty && a.coverage > b.coverage + 1e-9)
  if (mode === 'item') {
    if (best.coverage >= 0.999 && strictlyBetter(best, second)) return { match: best.value, ambiguous: [], partial: [], droppedTokens: [] }
    if (best.coverage >= 0.6 && strictlyBetter(best, second)) return { match: best.value, ambiguous: [], partial: [], droppedTokens: [] }
    if (!second) {
      const unmatchedBestTokens = best.tokens.filter((t) => !queryTokens.some((q) => tokenMatches(q, t)))
      if (
        queryTokens.length >= 2 &&
        unmatchedBestTokens.length > 0 &&
        unmatchedBestTokens.every((t) => IMPLICIT_ITEM_DESCRIPTOR_TOKENS.has(t))
      ) {
        return { match: best.value, ambiguous: [], partial: [], droppedTokens: [] }
      }
      if (
        queryTokens.length === 1 &&
        !SOFT_TOKENS.has(queryTokens[0]) &&
        unmatchedBestTokens.length > 0 &&
        unmatchedBestTokens.every((t) => t === 'side' || t === 'order')
      ) {
        return { match: best.value, ambiguous: [], partial: [], droppedTokens: [] }
      }
    }
  } else if (strictlyBetter(best, second)) {
    return { match: best.value, ambiguous: [], partial: [], droppedTokens: [] }
  }
  const ambiguous = full.filter((r) => r.noPenalty === best.noPenalty && Math.abs(r.coverage - best.coverage) < 0.34).slice(0, 6)
  if (ambiguous.length <= 1) {
    const partialFallback = [...full, ...ranked.filter((r) => !full.includes(r))].slice(0, 6)
    return { match: null, ambiguous: [], partial: partialFallback, droppedTokens: [] }
  }
  return { match: null, ambiguous, partial: [], droppedTokens: [] }
}

function pickCandidate<T>(queryTokens: string[], candidates: Candidate<T>[], mode: 'item' | 'option'): PickResult<T> {
  if (queryTokens.length === 0 || queryTokens.every((t) => SOFT_TOKENS.has(t))) {
    return { match: null, ambiguous: [], partial: [], droppedTokens: [] }
  }
  const first = pickOnce(queryTokens, candidates, mode)
  if (first.match || first.ambiguous.length > 0) return first
  const soft = queryTokens.filter((t) => SOFT_TOKENS.has(t))
  if (soft.length === 0 || soft.length === queryTokens.length) return first
  const reduced = queryTokens.filter((t) => !SOFT_TOKENS.has(t))
  const second = pickOnce(reduced, candidates, mode)
  return { ...second, droppedTokens: soft, partial: second.partial.length ? second.partial : first.partial }
}

/** Extrae una cantidad inicial ("2 tacos", "dos tacos", "2x taco", "taco x2"). */
function splitLeadingQuantity(text: string): { qty: number | null; rest: string } {
  const speechNormalized = normalizeKoreCustomerSpeech(String(text ?? ''), { mode: 'drive_thru' })
  const norm = normalizeKoreText(speechNormalized)
  // "1/2 tray" / "1 2 tray" es fracción de charola, nunca cantidad 1
  if (/^1\s*(?:\/|\s)\s*2\s+(?:tray|charola)\b/.test(norm)) {
    return { qty: null, rest: norm }
  }
  // "3 taco plate" / "tres tacos [de asada] con arroz y frijol" = 1 Taco Plate (los 3 tacos son el contenido del plato, no 3 platos)
  if (
    /^(?:3|tres|three)\s+tacos?(?:\s+(?:de\s+)?(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas|vegetariano))?\s+(?:plate|combo|(?:con|with)\s+(?:arroz|frijol(?:es)?|rice|beans?))\b/.test(
      norm
    )
  ) {
    return { qty: null, rest: norm }
  }
  // Cualquier peso/volumen inicial ("2 lb Meat", "3 libras", "16 oz Champurrado", "96 oz Café de olla", "20 oz Salsa") NO es cantidad de unidades
  if (
    /^(?:\d{1,3}|una?|dos|tres|cuatro|cinco|seis|ocho|doce|dieciseis|veinte|veintidos|treinta\s+y\s+dos|noventa\s+y\s+seis|one|two|three|four|five|six|eight|twelve|sixteen|twenty)\s*(?:lbs?|libras?|pounds?|oz|onzas?)\b/.test(
      norm
    )
  ) {
    return { qty: null, rest: norm }
  }
  // "una docena de tacos" / "a dozen tacos" -> 12; "media docena" / "half dozen" -> 6 (EXCEPTO tortillas solas que es el SKU Dz. Tortillas!)
  const isPureTortillaPack = (s: string) =>
    /\btortillas?\b/.test(s) && !/\b(?:tacos?|burritos?|mulitas?|quesadillas?|sopes?|tortas?|platos?)\b/.test(s)
  const dozenMatch = norm.match(/^(?:(?:una?|a|1)\s+)?(?:docena|dozen)(?:\s+(?:de|of))?\s+(.+)$/)
  if (dozenMatch && !isPureTortillaPack(dozenMatch[1])) {
    return { qty: 12, rest: dozenMatch[1] }
  }
  const halfDozenMatch = norm.match(/^(?:media|half(?:\s+a)?)\s+(?:docena|dozen)(?:\s+(?:de|of))?\s+(.+)$/)
  if (halfDozenMatch && !isPureTortillaPack(halfDozenMatch[1])) {
    return { qty: 6, rest: halfDozenMatch[1] }
  }
  // "una orden de 3 tacos de asada" / "otra orden de dos tacos de pastor" (sin arroz/frijol/combo/plate) -> qty = N tacos individuales
  if (!/\b(?:plate|plato|combo|arroz|rice|frijol(?:es)?|beans?)\b/.test(norm)) {
    const tacoOrderMatch = norm.match(
      /^(?:(?:una?|1|otra|one|another)\s+)?(?:orden|order)\s+(?:de\s+|of\s+)(\d{1,2}|[a-z]+)\s+(tacos?\b.*)$/
    )
    if (tacoOrderMatch) {
      const rawCnt = tacoOrderMatch[1]
      const parsedCnt = /^\d+$/.test(rawCnt) ? Number(rawCnt) : NUMBER_WORDS[rawCnt]
      if (parsedCnt !== undefined && parsedCnt >= 1) {
        return { qty: parsedCnt, rest: tacoOrderMatch[2] }
      }
    }
  }
  if (/^unos\s+(?:super\s+)?nachos?\b/.test(norm)) {
    return { qty: 1, rest: norm.replace(/^unos\s+/, '') }
  }
  let m = norm.match(/^(\d{1,3})\s*x?\s+(.+)$/)
  if (m) return { qty: Number(m[1]), rest: m[2] }
  m = norm.match(/^(.+?)\s+x\s*(\d{1,3})$/)
  if (m) return { qty: Number(m[2]), rest: m[1] }
  m = norm.match(/^([a-z]+)\s+(.+)$/)
  if (m && NUMBER_WORDS[m[1]] !== undefined && m[2]) return { qty: NUMBER_WORDS[m[1]], rest: m[2] }
  return { qty: null, rest: norm }
}

// ---------------------------------------------------------------------------
// Menú: mapeo desde app_menu_cache y resolución de productos
// ---------------------------------------------------------------------------

function toInt(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}

/**
 * Convierte filas de `app_menu_cache` (`toast_item_guid, name, category_name, description, price, modifier_groups_json,
 * is_available`) en `KoreMenuItem[]`. Descarta productos no disponibles, sin GUID/nombre o con precio inválido, y
 * deduplica grupos/opciones repetidos (ej. "Torta Modifiers" duplicado en Torta Vegetariana).
 */
export function mapAppMenuRowsToKoreMenu(
  rows: unknown[],
  opts?: { excludeCategory?: (category: string) => boolean }
): KoreMenuItem[] {
  const items: KoreMenuItem[] = []
  const seen = new Set<string>()
  for (const raw of Array.isArray(rows) ? rows : []) {
    const r = (raw || {}) as Record<string, any>
    if (r.is_available === false) continue
    const guid = String(r.toast_item_guid || r.guid || '').trim()
    const name = String(r.name || '').replace(/\s+/g, ' ').trim()
    const category = String(r.category_name || r.category || 'Menu').replace(/\s+/g, ' ').trim()
    const priceCents = toKoreCents(r.price)
    if (!guid || !name || priceCents <= 0) continue
    if (opts?.excludeCategory && opts.excludeCategory(category)) continue
    const key = `${guid}|${normalizeKoreText(name)}`
    if (seen.has(key)) continue
    seen.add(key)
    let description = String(r.description || '').replace(/\s+/g, ' ').trim()
    // Mismo saneamiento que lib/phone-agent.ts: Toast trae "Steamed Beef Head" en productos de Lengua.
    if (/\blengua\b/i.test(name) && /Steamed Beef Head/i.test(description)) {
      description = description.replace(/Steamed Beef Head/gi, 'Steamed Beef Tongue')
    }
    const groups: KoreModifierGroup[] = []
    const seenGroups = new Set<string>()
    const seenGroupSignatures = new Set<string>()
    const rawGroups = Array.isArray(r.modifier_groups_json) ? r.modifier_groups_json : Array.isArray(r.modifierGroups) ? r.modifierGroups : []
    for (const g of rawGroups) {
      if (!g || typeof g !== 'object') continue
      const gName = String(g.name || '').replace(/\s+/g, ' ').trim()
      const gGuid = String(g.guid || gName).trim()
      if (!gName || seenGroups.has(gGuid)) continue
      const options: KoreModifierOption[] = []
      const seenOpts = new Set<string>()
      const seenOptNames = new Set<string>()
      for (const o of Array.isArray(g.options) ? g.options : []) {
        const oName = String(o?.name || '').replace(/\s+/g, ' ').trim()
        const oGuid = String(o?.guid || oName).trim()
        const oNameNorm = normalizeKoreText(oName)
        if (!oName || seenOpts.has(oGuid) || seenOptNames.has(oNameNorm)) continue
        seenOpts.add(oGuid)
        seenOptNames.add(oNameNorm)
        options.push({ guid: oGuid, name: oName, price: centsToDollars(toKoreCents(o?.price)) })
      }
      if (options.length === 0) continue
      const gNameNorm = normalizeKoreText(gName)
      const optSig = `${gNameNorm}::${Array.from(seenOptNames).sort().join('|')}`
      const overlapsSameNamedGroup = groups.some(
        (existing) =>
          normalizeKoreText(existing.name) === gNameNorm &&
          existing.options.some((eo) => seenOptNames.has(normalizeKoreText(eo.name)))
      )
      if (seenGroupSignatures.has(optSig) || overlapsSameNamedGroup) continue
      seenGroups.add(gGuid)
      seenGroupSignatures.add(optSig)
      const isOptionalAllNoGroup =
        !g.required &&
        toInt(g.minSelections, 0) === 0 &&
        options.length >= 2 &&
        options.every((o) => o.price === 0 && /^no\s+/i.test(o.name))
      const multiSelect = isOptionalAllNoGroup ? true : g.isMultiSelect !== false && g.multiSelect !== false
      const required = Boolean(g.required)
      let minSelections = Math.max(0, toInt(g.minSelections, 0))
      if (required && minSelections < 1) minSelections = 1
      let maxSelections = isOptionalAllNoGroup
        ? Math.max(toInt(g.maxSelections, 0), options.length)
        : Math.max(0, toInt(g.maxSelections, 0))
      if (!multiSelect) maxSelections = 1
      const isGallonFlavorGroup =
        /^gallon\s+agua\s+fresca$/i.test(name.trim()) &&
        options.some((o) => /\b(?:horchata|jamaica|pina|piña|tamarindo)\b/i.test(o.name))
      const effRequired = required || minSelections > 0 || isGallonFlavorGroup
      if (effRequired && minSelections < 1) minSelections = 1
      if (maxSelections > 0 && minSelections > maxSelections) minSelections = maxSelections
      groups.push({ guid: gGuid, name: gName, required: effRequired, minSelections, maxSelections, multiSelect, options })
    }
    const isBreakfastBurritoSku = /^breakfast$/i.test(category.trim()) && /^burrito\s+huevos\b/i.test(name.trim())
    const isMeatDishForHalf =
      ((/^(?:(?:meat\s+only\s+)?(?:super\s+)?burritos?|platos?|(?:super\s+)?quesadillas?|(?:super\s+)?mulitas?|super\s+nachos?|tortas?)$/i.test(
        category.trim()
      ) &&
        /\b(?:asada|pastor|pollo|chorizo|cabeza|lengua|buche|carnitas)\b/i.test(name)) ||
        isBreakfastBurritoSku) &&
      !groups.some((g) => g.guid === KORE_BURRITO_HALF_MEAT_GROUP_GUID)
    if (isMeatDishForHalf) {
      groups.push({
        guid: KORE_BURRITO_HALF_MEAT_GROUP_GUID,
        name: KORE_BURRITO_HALF_MEAT_GROUP_NAME,
        required: false,
        minSelections: 0,
        maxSelections: 1,
        multiSelect: false,
        options: KORE_BURRITO_HALF_MEAT_OPTIONS.map((o) => ({ ...o }))
      })
    }

    const isPreparedFoodForPrepOpts =
      /^(?:tacos?|taco\s+plates?|(?:meat\s+only\s+)?(?:super\s+)?burritos?|(?:super\s+)?quesadillas?|(?:super\s+)?mulitas?|tortas?|sopes?|platos?|super\s+nachos?|breakfast)$/i.test(
        category.trim()
      ) && !groups.some((g) => g.guid === KORE_PREP_OPTIONS_GROUP_GUID)
    if (isPreparedFoodForPrepOpts) {
      groups.push({
        guid: KORE_PREP_OPTIONS_GROUP_GUID,
        name: KORE_PREP_OPTIONS_GROUP_NAME,
        required: false,
        minSelections: 0,
        maxSelections: 6,
        multiSelect: true,
        options: KORE_PREP_OPTIONS.map((o) => ({ ...o }))
      })
    }

    items.push({ guid, name, category, price: centsToDollars(priceCents), description, modifierGroups: groups })
  }
  return items
}

const itemCandidatesWeakCache = new WeakMap<ReadonlyArray<KoreMenuItem>, Candidate<KoreMenuItem>[]>()

function itemCandidates(menu: KoreMenuItem[]): Candidate<KoreMenuItem>[] {
  const cached = itemCandidatesWeakCache.get(menu)
  if (cached) return cached
  const built = menu.map((it) => {
    const baseToks = koreCanonicalTokens(it.name)
    if (isKoreBreakfastItem(it) && !/^egg$/i.test(it.name.trim()) && !baseToks.includes('breakfast')) {
      return { value: it, tokens: [...baseToks, 'breakfast'], label: it.name }
    }
    return { value: it, tokens: baseToks, label: it.name }
  })
  itemCandidatesWeakCache.set(menu, built)
  return built
}

export interface KoreItemResolution {
  item: KoreMenuItem | null
  /** Coincidencias igual de buenas (ej. Medium/Large Horchata) que requieren preguntar al cliente. */
  ambiguous: KoreMenuItem[]
  /** Productos reales parecidos cuando no hubo coincidencia. */
  suggestions: KoreMenuItem[]
  droppedTokens: string[]
  wantsConTodo: boolean
  wantsCebollaAsada?: boolean
  wantsFrijolOlla?: boolean
  wantsBothSalsas?: boolean
  wantsJalapenosCourtesy?: boolean
  wantsCafeDeOlla?: boolean
  askedChampurradoSize?: boolean
  askedCafeDeOllaSize?: boolean
  askedSmallSize: boolean
}

const SODA_ITEM_RE = /\b(coke|sprite|fanta)\b/i

function filterMenuSodas(menu: KoreMenuItem[], sizeTokens: string[]): KoreMenuItem[] {
  const sodas = menu.filter((m) => SODA_ITEM_RE.test(m.name))
  const wantedSize = sizeTokens.includes('large') ? 'large' : sizeTokens.includes('medium') ? 'medium' : null
  if (!wantedSize) return sodas
  const sized = sodas.filter((m) => koreCanonicalTokens(m.name).includes(wantedSize))
  return sized.length > 0 ? sized : sodas
}

const TACO_PLATE_MEAT_TOKENS = new Set([
  'asada',
  'pastor',
  'pollo',
  'cabeza',
  'lengua',
  'buche',
  'chorizo',
  'carnitas',
  'vegetarian'
])

/** Resuelve un nombre hablado/escrito a un `KoreMenuItem` real (nunca inventa). */
/**
 * v1.6.6: Detecta peticiones de separar o dar solo una parte de la cortesía mixta Cebolla Asada + Jalapeños asados/en grill/dorados ($0.00).
 */
export function detectCebollaJalapenoSplitNote(
  rawText: string,
  opts?: { standalone?: boolean }
): string | null {
  const n = normalizeKoreText(rawText)
  if (!n) return null
  if (/\b(?:en\s+vinagre|curtid[oa]s?|escabeche|pickled)\b/.test(n) && !/\b(?:asados?|dorados?|toreados?|guisad[oa]s?|grill|grilled|roasted|charred|fried|toasted)\b/.test(n)) {
    return null
  }
  const mentionsGrilledJalapeno =
    /\b(?:jalapenos?\s+(?:(?:en\s+(?:el\s+)?|al\s+)?(?:grill|asados?|dorados?|toreados?|fritos?|tatemados?)|on\s+(?:the\s+)?grill|grilled|roasted|charred|fried|toasted)|(?:grilled|roasted|charred|fried|toasted)\s+(?:jalapenos?|chiles?|peppers?)|(?:chiles?|chilitos?)\s+(?:(?:en\s+(?:el\s+)?|al\s+)?(?:grill|asados?|dorados?|toreados?|fritos?|tatemados?)|grilled|roasted|charred|fried|toasted|jalapenos?\s+(?:(?:en\s+(?:el\s+)?|al\s+)?grill|asados?|dorados?|toreados?|fritos?|tatemados?|grilled|roasted|charred|fried|toasted))|peppers?\s+(?:grilled|roasted|charred|fried|toasted))\b/.test(n)
  const mentionsGrilledOnion =
    /\b(?:ceboll(?:a|as|ita|itas)\s+(?:asad(?:a|as)|dorad(?:a|as)|toread(?:a|as)|guisad(?:a|as)|(?:en\s+(?:el\s+)?|al\s+)?grill)|(?:grilled|roasted|charred)\s+onions?|cebollitas?)\b/.test(n)
  const hasAnyJalapenoWord =
    /\b(?:jalapenos?|(?:chiles?|chilitos?)(?:\s+(?:toreados?|asados?|dorados?|fritos?|tatemados?|(?:en\s+(?:el\s+)?|al\s+)?grill))?|peppers?)\b/.test(n) &&
    !/\b(?:salsa\s+(?:verde|roja)|hot\s+sauce|rellen[oa]s?)\b/.test(n)
  const hasAnyOnionWord = /\b(?:ceboll(?:a|as|ita|itas)|onions?)\b/.test(n) && !/\bcilantro\b/.test(n)
  const hasMixedCue = mentionsGrilledJalapeno || mentionsGrilledOnion || (Boolean(opts?.standalone) && (hasAnyJalapenoWord || hasAnyOnionWord))
  if (!hasMixedCue) return null

  const noOnion =
    /\b(?:sin|no|without|hold|nada\s+de|no\s+quiero|don'?t\s+want|do\s+not\s+want|remove|take\s+off|skip|quit[ae](?:le|me|r)?)\s+(?:(?:la|las|the|any|some)\s+)?(?:ceboll(?:a|as|ita|itas)|onions?)(?:\s+(?:asad(?:a|as)|dorad(?:a|as)|guisad(?:a|as)|grilled))?\b/.test(n)
  const noJalapeno =
    /\b(?:sin|no|without|hold|nada\s+de|no\s+quiero|don'?t\s+want|do\s+not\s+want|remove|take\s+off|skip|quit[ae](?:le|me|r)?)\s+(?:(?:los|las|el|la|the|any|some)\s+)?(?:jalapenos?|chiles?(?:\s+(?:asados?|dorados?|toreados?|en\s+(?:el\s+)?grill|al\s+grill))?|peppers?)\b/.test(n)
  const soloJalapeno =
    /\b(?:solo|solamente|pur[oa]s?|nada\s+mas|nomas|only|just)\s+(?:(?:los|las|el|la|the)\s+)?(?:(?:grilled|roasted|charred|fried|toasted)\s+)?(?:jalapenos?|chiles?|chilitos?|peppers?)\b/.test(n) ||
    /\b(?:jalapenos?|chiles?|chilitos?|peppers?)(?:\s+(?:(?:en\s+(?:el\s+)?|al\s+)?grill|on\s+(?:the\s+)?grill|asados?|dorados?|toreados?|fritos?|tatemados?))?\s+(?:solo|solos|solamente|only)\b/.test(n)
  const soloOnion =
    /\b(?:solo|solamente|pur[oa]s?|nada\s+mas|nomas|only|just)\s+(?:(?:la|las|el|the)\s+)?(?:(?:grilled|roasted|charred)\s+)?(?:ceboll(?:a|as|ita|itas)|onions?)\b/.test(n) ||
    /\b(?:ceboll(?:a|as|ita|itas)|onions?)(?:\s+(?:asad(?:a|as)|dorad(?:a|as)|guisad(?:a|as)|grilled))?\s+(?:sola|solo|solamente|only)\b/.test(n)
  const wantsSeparate =
    /\b(?:separad[oa]s?|separa(?:r|n|los|las|do|da)?|separen(?:los|las)?|aparte\s+de\s+la\s+cebolla|aparte\s+del\s+(?:jalapeno|chile)|separate(?:d|ly)?|split|keep\s+(?:them\s+)?separate)\b/.test(n)

  const allowNoOnion = Boolean(opts?.standalone) || /\b(?:sin|no|without)\s+(?:la\s+)?cebolla\s+(?:asada|dorada|guisada|grilled)\b/.test(n) || (mentionsGrilledJalapeno && !/\b(?:burrito|taco|torta|sope|quesadilla|mulita|plato|plate|nacho)\b/.test(n))

  if (soloJalapeno || (allowNoOnion && noOnion && (mentionsGrilledJalapeno || (Boolean(opts?.standalone) && hasAnyJalapenoWord)))) {
    return 'Solo jalapeños asados (sin cebolla)'
  }
  if (soloOnion || (noJalapeno && (mentionsGrilledOnion || (Boolean(opts?.standalone) && hasAnyOnionWord)))) {
    return 'Solo cebolla asada (sin jalapeños)'
  }
  if (wantsSeparate && (mentionsGrilledJalapeno || (mentionsGrilledOnion && hasAnyJalapenoWord))) {
    return 'Jalapeño asado separado de la cebolla'
  }
  return null
}

export function resolveKoreMenuItem(menu: KoreMenuItem[], rawName: unknown): KoreItemResolution {
  const safeMenu = Array.isArray(menu) ? menu : []
  const text = String(rawName ?? '').trim()
  const empty: KoreItemResolution = {
    item: null,
    ambiguous: [],
    suggestions: [],
    droppedTokens: [],
    wantsConTodo: false,
    wantsCebollaAsada: false,
    wantsFrijolOlla: false,
    wantsCafeDeOlla: false,
    askedChampurradoSize: false,
    askedSmallSize: false
  }
  if (!text) return empty
  if (KORE_COURTESY_STANDALONE_ITEMS[text]) {
    return { ...empty, item: KORE_COURTESY_STANDALONE_ITEMS[text] }
  }
  const byGuid = safeMenu.find((m) => m.guid === text)
  if (byGuid) return { ...empty, item: byGuid }
  const speechNormalized = normalizeKoreCustomerSpeech(text, { mode: 'drive_thru' })
  const allTokens = koreCanonicalTokens(speechNormalized)
  const wantsConTodo = allTokens.includes(CON_TODO_TOKEN)
  const wantsCebollaAsada = allTokens.includes(COURTESY_CEBOLLA_ASADA_TOKEN)
  let wantsFrijolOlla = allTokens.includes(COURTESY_FRIJOL_OLLA_TOKEN)
  const wantsBothSalsas = allTokens.includes(BOTH_SALSAS_TOKEN)
  const wantsCafeDeOlla = allTokens.includes(CAFE_DE_OLLA_TOKEN)
  let tokens = allTokens.filter(
    (t) =>
      t !== CON_TODO_TOKEN &&
      t !== COURTESY_CEBOLLA_ASADA_TOKEN &&
      t !== COURTESY_FRIJOL_OLLA_TOKEN &&
      t !== CAFE_DE_OLLA_TOKEN &&
      t !== BOTH_SALSAS_TOKEN &&
      t !== NO_SALSA_TOKEN &&
      t !== NEEDS_SALSA_CHOICE_TOKEN
  )
  const askedSmallSize = tokens.includes('small')

  // Prioridad absoluta: cortesías standalone ($0.00) pedidas al final de la orden (cebolla asada, frijol de la olla,
  // salsas verde/roja, cilantro y cebolla, limones, jalapeños, vaso de agua o vaso de hielo — jamás cobrar Beans $2.49 ni Bottled Water $1.19!).
  const normRawForCourtesy = normalizeKoreText(speechNormalized)
  const COURTESY_QTY_TOKEN_RE =
    /^(?:\d{1,2}|uno|una|un|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)$/
  const nonContainerTokens = tokens.filter(
    (t) => !COURTESY_CONTAINER_TOKENS.has(t) && !SOFT_TOKENS.has(t) && !COURTESY_QTY_TOKEN_RE.test(t)
  )
  const hasAnyPaidFoodHead =
    /\b(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|combos?|chips|totopos|pan|tostado|flan|cheesecake|champurrados?|coffees?|cafes?|horchata|jamaica|pina|tamarindo|lemonade|coke|coca|sprite|fanta|iced\s+tea|20\s*(?:oz|onzas?)|bote|botecito|envase|pint|lb|libra|pound|tray|charola|gallon|galon|botella|bottled)\b/.test(
      normRawForCourtesy
    )
  if (!hasAnyPaidFoodHead && wantsCebollaAsada && nonContainerTokens.length === 1 && nonContainerTokens[0] === 'bean') {
    wantsFrijolOlla = true
    return {
      ...empty,
      item: KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:cebolla_asada'],
      wantsConTodo,
      wantsCebollaAsada: true,
      wantsFrijolOlla: true,
      askedSmallSize
    }
  }
  if (
    !hasAnyPaidFoodHead &&
    wantsCebollaAsada &&
    nonContainerTokens.length > 0 &&
    nonContainerTokens.every((t) => ['jalapeno', 'pickled', 'chile', 'roasted', 'toreado', 'toreada', 'dorada', 'asada'].includes(t))
  ) {
    return {
      ...empty,
      item: KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:cebolla_asada'],
      wantsConTodo,
      wantsCebollaAsada: true,
      wantsFrijolOlla,
      wantsJalapenosCourtesy: true,
      askedSmallSize
    }
  }
  if (!hasAnyPaidFoodHead && (wantsCebollaAsada || /\b(?:cebolla\s+asada|grilled\s+onions?)\b/i.test(normRawForCourtesy)) && detectCebollaJalapenoSplitNote(text, { standalone: true })) {
    return {
      ...empty,
      item: KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:cebolla_asada'],
      wantsConTodo,
      wantsCebollaAsada: true,
      wantsFrijolOlla,
      askedSmallSize
    }
  }
  if (nonContainerTokens.length === 0 && (wantsCebollaAsada || wantsFrijolOlla)) {
    const primaryCourtesy = wantsCebollaAsada
      ? KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:cebolla_asada']
      : KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:frijol_de_la_olla']
    return {
      ...empty,
      item: primaryCourtesy,
      wantsConTodo,
      wantsCebollaAsada,
      wantsFrijolOlla,
      askedSmallSize
    }
  }
  if (!hasAnyPaidFoodHead) {
    if (wantsBothSalsas && nonContainerTokens.every((t) => t === 'salsa')) {
      return {
        ...empty,
        item: KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:salsa_verde'],
        wantsConTodo,
        wantsCebollaAsada,
        wantsFrijolOlla,
        wantsBothSalsas: true,
        askedSmallSize: false
      }
    }
    if (/\b(?:botellita|botella|bottle)s?\s+(?:de\s+)?(?:agua|water)\s+(?:de\s+cortesia|gratis|free|complimentary)\b|\b(?:courtesy|complimentary|free)\s+(?:small\s+|mini\s+)?(?:water\s+bottle|bottled\s+water|botellita\s+(?:de\s+)?agua)\b|\bbotellitas?\s+(?:de\s+)?agua\b/.test(normRawForCourtesy)) {
      return { ...empty, item: KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:water_bottle'], wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
    if (/\b(?:vaso|vasito|cup|cups?)\s+(?:de\s+|of\s+|con\s+|with\s+)?(?:(?:hielo|ice)\s+(?:y|and)\s+)?(?:agua|water)(?:\s+(?:con|with)\s+(?:hielo|ice))?\b|\b(?:water\s+cup|agua\s+de\s+cortesia|free\s+water|fountain\s+cup|foam\s+cup|complimentary\s+(?:fountain\s+|foam\s+)?cup)\b/.test(normRawForCourtesy)) {
      return { ...empty, item: KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:water_cup'], wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
    if (/\b(?:vaso|vasito|cup|cups?)\s+(?:de\s+|con\s+|of\s+|with\s+)?(?:hielo|ice)\b|\bice\s+cup\b/.test(normRawForCourtesy)) {
      return { ...empty, item: KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:ice_cup'], wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
    if (nonContainerTokens.length >= 1 && nonContainerTokens.length <= 3) {
      if (nonContainerTokens.every((t) => ['salsa', 'verde'].includes(t)) && nonContainerTokens.includes('verde')) {
        return { ...empty, item: KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:salsa_verde'], wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
      }
      if (nonContainerTokens.every((t) => ['salsa', 'roja'].includes(t)) && nonContainerTokens.includes('roja')) {
        return { ...empty, item: KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:salsa_roja'], wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
      }
      if (
        nonContainerTokens.every((t) => ['salsa', 'aparte'].includes(t)) &&
        nonContainerTokens.includes('salsa') &&
        !/\b(?:20\s*(?:oz|onzas?)|bote|botecito|envase|pint|grande|large|medium|mediano|mediana)\b/.test(normRawForCourtesy)
      ) {
        return {
          ...empty,
          ambiguous: [
            KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:salsa_verde'],
            KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:salsa_roja']
          ],
          wantsConTodo,
          wantsCebollaAsada,
          wantsFrijolOlla,
          askedSmallSize: false
        }
      }
      if (nonContainerTokens.every((t) => ['onion', 'cilantro', 'paquetito', 'paquete', 'verdura'].includes(t)) && (nonContainerTokens.includes('onion') || nonContainerTokens.includes('cilantro'))) {
        return { ...empty, item: KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:onions_cilantro'], wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
      }
      if (nonContainerTokens.every((t) => ['lime'].includes(t))) {
        return { ...empty, item: KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:limes'], wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
      }
      if (nonContainerTokens.every((t) => ['jalapeno', 'pickled', 'chile', 'roasted', 'toreado', 'toreada', 'asada', 'carrot', 'carrots', 'hot', 'spicy', 'zanahoria', 'zanahorias'].includes(t)) && (nonContainerTokens.includes('jalapeno') || nonContainerTokens.includes('carrot') || nonContainerTokens.includes('carrots') || nonContainerTokens.includes('zanahoria') || nonContainerTokens.includes('zanahorias') || (nonContainerTokens.includes('chile') && nonContainerTokens.some((t) => ['roasted', 'toreado', 'toreada', 'asada', 'pickled'].includes(t))))) {
        return { ...empty, item: KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:jalapenos'], wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
      }
    }
    if (
      nonContainerTokens.includes('lettuce') &&
      !nonContainerTokens.includes('no') &&
      !/\b(?:sin|no|without|papelitos?)\b/.test(normRawForCourtesy) &&
      nonContainerTokens.every((t) =>
        [
          'lettuce',
          'poco',
          'poca',
          'poquito',
          'poquita',
          'pizca',
          'light',
          'little',
          'bit',
          'extra',
          'mucho',
          'mucha',
          'bastante',
          'lot',
          'aparte',
          'separado',
          'separada',
          'bolsa',
          'paquete',
          'paquetito'
        ].includes(t)
      )
    ) {
      return { ...empty, item: KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:lechuga'], wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
  }

  // Regla oficial del dueño (2026-12-13, auditoría 1,209 carros reales LA Central):
  // Champurrado en Drive-Thru SIEMPRE resuelve directo a vaso individual 16 oz (incluso si piden "mediano"/"grande"/"chico");
  // solo se selecciona la Caja para Llevar de 96 oz cuando piden explícitamente "caja", "box", "olla", "96 oz", "tote" o "6 vasos".
  const norm = normalizeKoreText(speechNormalized)
  // "plato de desayuno" / "breakfast plate" genérico sin proteína/estilo -> devolver los 6 platos reales de huevo del menú
  if (
    /^(?:(?:un|una|el|a|one)\s+)?(?:(?:platos?|plates?)\s+(?:de\s+)?(?:desayunos?|breakfast)|(?:desayunos?|breakfast)\s+(?:platos?|plates?))$/.test(
      norm
    )
  ) {
    const bfPlates = safeMenu.filter(
      (m) => isKoreBreakfastItem(m) && /^huevos\b/i.test(m.name.trim())
    )
    if (bfPlates.length >= 2) {
      return { ...empty, ambiguous: bfPlates, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
  }
  if (tokens.includes('champurrado')) {
    const wantsChampBox96 =
      tokens.includes('box') ||
      tokens.includes('gallon') ||
      /\b(?:cajas?|cajitas?|box(?:es)?|barrilitos?|barril(?:es)?|96\s*(?:oz|onzas?)|96oz|totes?|ollas?|galon(?:es)?|gallons?|termic[oa]s?|6\s*vasos?|seis\s*vasos?|para\s+llevar\s+96)\b/i.test(
        norm
      )
    const champ16 = safeMenu.find((m) => normalizeKoreText(m.name) === 'champurrado')
    const champBox = safeMenu.find(
      (m) =>
        m.guid !== champ16?.guid &&
        koreCanonicalTokens(m.name).includes('champurrado') &&
        (koreCanonicalTokens(m.name).includes('box') || /96/i.test(m.name))
    )
    if (wantsChampBox96 && champBox) {
      return {
        ...empty,
        item: champBox,
        wantsConTodo,
        wantsCebollaAsada,
        wantsFrijolOlla,
        wantsCafeDeOlla,
        askedSmallSize: false
      }
    }
    if (!wantsChampBox96 && champ16) {
      return {
        ...empty,
        item: champ16,
        wantsConTodo,
        wantsCebollaAsada,
        wantsFrijolOlla,
        wantsCafeDeOlla,
        askedSmallSize: false
      }
    }
  }

  // Resolución directa de Café de Olla (16 oz) y Olla Café de Olla (96 oz) cuando existen en el menú In-Store.
  // Regla oficial 2026-12-13: en Drive-Thru siempre resolver directo al vaso 16 oz salvo petición explícita de Caja/Olla/96 oz/Térmico/Galón.
  if (wantsCafeDeOlla || /\bcafes?\s+de\s+(?:la\s+)?olla\b|\bollas?\s+(?:de\s+)?cafes?\b/.test(norm)) {
    const wantsBox96 =
      tokens.includes('box') ||
      tokens.includes('gallon') ||
      /\b(?:cajas?|cajitas?|box(?:es)?|barrilitos?|barril(?:es)?|96\s*(?:oz|onzas?)|96oz|totes?|ollas?\s+(?:de\s+)?cafes?|olla\s+para\s+llevar|galon(?:es)?|gallons?|termic[oa]s?|6\s*vasos?|seis\s*vasos?|para\s+llevar\s+96)\b/i.test(
        norm
      )
    const ollaBoxItem = safeMenu.find((m) => /^olla\s+cafe\s+de\s+olla$/i.test(normalizeKoreText(m.name)))
    const ollaCupItem = safeMenu.find((m) => /^cafe\s+de\s+olla$/i.test(normalizeKoreText(m.name)))
    if (wantsBox96 && ollaBoxItem) {
      return { ...empty, item: ollaBoxItem, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, wantsCafeDeOlla: true, askedSmallSize: false }
    }
    if (!wantsBox96 && ollaCupItem) {
      return { ...empty, item: ollaCupItem, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, wantsCafeDeOlla: true, askedSmallSize: false }
    }
  }
  // Galón de agua fresca con sabor explícito (ej. "Galón de Horchata", "Gallon Jamaica", "Galón de Piña") -> SKU "Gallon Agua Fresca" + sabor
  if (tokens.includes('gallon')) {
    const aguaFlavorTok = tokens.find((t) => ['horchata', 'jamaica', 'pina', 'tamarindo'].includes(t))
    const gallonItem = safeMenu.find((m) => /^gallon\s+agua\s+fresca$/i.test(normalizeKoreText(m.name)))
    if (aguaFlavorTok && gallonItem) {
      return {
        ...empty,
        item: gallonItem,
        droppedTokens: [aguaFlavorTok],
        wantsConTodo,
        wantsCebollaAsada,
        wantsFrijolOlla,
        askedSmallSize: false
      }
    }
  }
  // Sabores de agua fresca NO manejados ("agua fresca de fresa", "agua de fresa", "agua de mango/sandía/melón/pepino") -> NO_MATCH + sugerencias reales
  if (
    tokens.includes('water') &&
    tokens.some((t) => ['fresa', 'fresas', 'strawberry', 'mango', 'sandia', 'watermelon', 'melon', 'cantaloupe', 'pepino', 'cucumber', 'guayaba', 'maracuya', 'coco'].includes(t))
  ) {
    const aguaAndStrawberrySuggestions = safeMenu.filter((m) => {
      const mn = normalizeKoreText(m.name)
      if (/^gallon\b/.test(mn)) return false
      return /\b(?:horchata|jamaica|pina|tamarindo|strawberry\s+fanta)\b/.test(mn)
    })
    return {
      ...empty,
      suggestions: aguaAndStrawberrySuggestions.slice(0, 8),
      wantsConTodo,
      wantsCebollaAsada,
      wantsFrijolOlla,
      askedSmallSize
    }
  }
  // "agua fresca" / "aguas frescas" genérica SIN galón ni sabor específico -> devolver opciones de aguas frescas (jamás cobrar Galón $14.59 por defecto)
  if (!tokens.includes('gallon') && tokens.includes('water') && tokens.some((t) => /^fresca/.test(t))) {
    const specificFlavor = tokens.find((t) => ['horchata', 'jamaica', 'pina', 'tamarindo', 'lemonade'].includes(t))
    const otherFlavorWords = tokens.filter(
      (t) => !['water', 'agua', 'aguas', 'fresca', 'frescas', 'medium', 'large', 'small', 'regular'].includes(t) && !SOFT_TOKENS.has(t)
    )
    if (!specificFlavor && otherFlavorWords.length === 0) {
      const wantMed = tokens.includes('medium')
      const wantLrg = tokens.includes('large')
      const aguaOpts = safeMenu.filter((m) => {
        const mn = normalizeKoreText(m.name)
        if (/^gallon\b/.test(mn)) return false
        if (!/\b(?:horchata|jamaica|pina|tamarindo)\b/.test(mn)) return false
        if (wantMed) return /\bmedium\b/.test(mn)
        if (wantLrg) return /\blarge\b/.test(mn)
        return true
      })
      if (aguaOpts.length > 0) {
        return { ...empty, ambiguous: aguaOpts.slice(0, 8), wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize }
      }
    }
  }
  // Resolución directa de Olla / Caja 96 oz de Champurrado ("Olla Champurrado", "caja de champurrado", "champurrado 96 onzas", "galón de champurrado")
  if (tokens.includes('champurrado') && /\b(?:ollas?|cajas?|cajitas?|box(?:es)?|barrilitos?|barril(?:es)?|96\s*(?:oz|onzas?)|96oz|totes?|galon(?:es)?|gallons?|termic[oa]s?)\b/i.test(norm)) {
    const champBoxItem = safeMenu.find(
      (m) =>
        koreCanonicalTokens(m.name).includes('champurrado') &&
        (koreCanonicalTokens(m.name).includes('box') || /96|olla/i.test(m.name))
    )
    if (champBoxItem) {
      return { ...empty, item: champBoxItem, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
  }
  // Resolución directa de Carne por Libra (2 lb / 6 lb / 12 lb Meat) — rechazar Tripa/Birria/Suadero y detectar 2 carnes o pesos no vendidos (1/3/5 lb)
  const validMeatPackList = ['asada', 'pastor', 'pollo', 'cabeza', 'lengua', 'buche', 'chorizo', 'carnitas']
  const meatPoundMatch = norm.match(/\b(2|6|12|dos|seis|doce|two|six|twelve)\s*(?:lbs?|libras?|pounds?)\b/)
  const anyMeatPoundMatch = norm.match(/\b(\d{1,2}|una?|dos|tres|cuatro|cinco|seis|ocho|diez|doce|one|two|three|four|five|six|ten|twelve)\s*(?:lbs?|libras?|pounds?)\b/)
  if (meatPoundMatch && !/\bguac(?:amole)?\b/.test(norm)) {
    if (/\b(?:tripas?|tripes?|birria|suadero|panza|chicharron)\b/.test(norm)) {
      return {
        ...empty,
        suggestions: safeMenu.filter((m) => /^(?:2|6|12)\s*lb\s+meat$/i.test(normalizeKoreText(m.name))),
        wantsConTodo,
        wantsCebollaAsada,
        wantsFrijolOlla,
        askedSmallSize: false
      }
    }
    const wRaw = meatPoundMatch[1]
    const wNum = wRaw === 'dos' || wRaw === 'two' ? '2' : wRaw === 'seis' || wRaw === 'six' ? '6' : wRaw === 'doce' || wRaw === 'twelve' ? '12' : wRaw
    const meatPack = safeMenu.find((m) => new RegExp(`^${wNum}\\s*lb\\s+meat$`, 'i').test(normalizeKoreText(m.name)))
    if (meatPack) {
      const detectedMeats = tokens.filter((t) => validMeatPackList.includes(t))
      return {
        ...empty,
        item: meatPack,
        droppedTokens: detectedMeats,
        wantsConTodo,
        wantsCebollaAsada,
        wantsFrijolOlla,
        askedSmallSize: false
      }
    }
  } else if (anyMeatPoundMatch && !/\bguac(?:amole)?\b/.test(norm) && (tokens.some((t) => validMeatPackList.includes(t)) || tokens.includes('carne'))) {
    // Peso no disponible (ej. "1 libra de asada", "3 libras de carnitas") -> sugerir 2 lb / 6 lb / 12 lb Meat en vez de tacos/sopes
    return {
      ...empty,
      suggestions: safeMenu.filter((m) => /^(?:2|6|12)\s*lb\s+meat$/i.test(normalizeKoreText(m.name))),
      wantsConTodo,
      wantsCebollaAsada,
      wantsFrijolOlla,
      askedSmallSize: false
    }
  }
  // Café negro sin nada ("un café negro sin nada" / "black coffee plain") -> Coffee ($2.59)
  if (/\b(?:coffees?|cafes?|cafecitos?)\b/.test(norm) && !wantsCafeDeOlla && !/\b(?:de\s+(?:la\s+)?olla|ollas?|hoya)\b/.test(norm) && /\b(?:negr[oa]s?|black|sin\s+nada|plain|sol[oa]s?)\b/.test(norm)) {
    const regCoffee = safeMenu.find((m) => normalizeKoreText(m.name) === 'coffee')
    if (regCoffee) return { ...empty, item: regCoffee, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
  }
  // Docenas de tortillas (singular y plural: "2 docenas de tortillas de harina") SIN secuestrar platillos ("una docena de tacos con tortilla de harina")
  if (
    /\b(?:docenas?|dozens?|dz)\b/.test(norm) &&
    /\btortillas?\b/.test(norm) &&
    !/\b(?:tacos?|burritos?|mulitas?|quesadillas?|tortas?|sopes?|platos?)\b/.test(norm)
  ) {
    const wantsFlour = /\b(?:harina|flour)\b/.test(norm)
    const wantsCorn = /\b(?:maiz|corn)\b/.test(norm)
    const dzHarina = safeMenu.find((m) => /^dz\.?\s+tortillas?\s+harina$/i.test(normalizeKoreText(m.name)))
    const dzMaiz = safeMenu.find((m) => /^dz\.?\s+tortillas?\s+maiz$/i.test(normalizeKoreText(m.name)))
    if (wantsFlour && !wantsCorn && dzHarina) {
      return { ...empty, item: dzHarina, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
    if (wantsCorn && !wantsFlour && dzMaiz) {
      return { ...empty, item: dzMaiz, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
    if (dzMaiz && dzHarina) {
      return { ...empty, ambiguous: [dzMaiz, dzHarina], wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
  }
  // Orden de tortillas individual ($1.59) SIN docena/dozen/dz ni platillo principal -> Orden Harina / Tortilla de Maiz (jamás cobrar Dz $6.69!)
  if (
    /\btortillas?\b/.test(norm) &&
    !/\b(?:docenas?|dozens?|dz|plato|plate|taco|burrito|quesadilla|mulita|torta|sope|huevos?|breakfast|chips|nachos)\b/.test(norm)
  ) {
    const wantsFlour = /\b(?:harina|flour)\b/.test(norm)
    const wantsCorn = /\b(?:maiz|corn)\b/.test(norm)
    const ordenHarina = safeMenu.find((m) => /^orden\s+harina$/i.test(normalizeKoreText(m.name)))
    const tortMaiz = safeMenu.find((m) => /^tortilla\s+de\s+maiz$/i.test(normalizeKoreText(m.name)))
    if (wantsFlour && !wantsCorn && ordenHarina) {
      return { ...empty, item: ordenHarina, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
    if (wantsCorn && !wantsFlour && tortMaiz) {
      return { ...empty, item: tortMaiz, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
    if (!wantsFlour && !wantsCorn && ordenHarina && tortMaiz) {
      return { ...empty, ambiguous: [tortMaiz, ordenHarina], wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
  }
  // v1.6.14 (#1215): "pan con frijoles" / "pan con frijoles y queso" (sin "tostado" explícito) -> Pan Tostado con Fri/Que ($3.39)
  if (
    /\bpan(?:\s+tostado)?\b/.test(norm) &&
    /\b(?:frijol(?:es)?|beans?|queso|cheese)\b/.test(norm) &&
    !/\b(?:torta|burrito|quesadilla|mulita|taco|sope|nacho|huevo|egg)\b/.test(norm)
  ) {
    const ptFq = safeMenu.find((m) => /^pan\s+tostado\s+con\s+fri/i.test(normalizeKoreText(m.name)))
    if (ptFq) {
      return { ...empty, item: ptFq, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
  }
  // P0-O18 (Corpus P0-6) + v1.6.14 (#1215): Side/Size de carne ("Side Carne Asada", "Size de pollo", "Orden de Carne Asada") -> Side Order Carne ($5.59)
  const hasSizeAsSideMeatCue =
    /\bsize\s+(?:de\s+|of\s+){1,2}(?:carne|asada|pastor|adobada|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/.test(norm)
  if (
    (/\b(?:side|orden|porcion)\b/.test(norm) || hasSizeAsSideMeatCue) &&
    !/\b(?:taco|burrito|quesadilla|mulita|torta|sope|nacho|plato|plate|tray|charola|lb|libra|pound|huevos?|rice|arroz|bean|frijol|cheese|queso|guac|cream|crema)\b/.test(
      norm
    ) &&
    (tokens.includes('carne') || tokens.some((t) => validMeatPackList.includes(t)))
  ) {
    const sideCarne = safeMenu.find((m) => /^side\s+order\s+carne$/i.test(normalizeKoreText(m.name)))
    if (sideCarne) {
      return { ...empty, item: sideCarne, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
  }
  // P0-O18 (Corpus P0-6) + v1.6.38 (#146): "Super Quesadilla/Mulita sin carne" -> Queso; "Taco sin carne" -> Taco Vegetariano; "Sope sin carne" -> Sope Frijol
  if (/\bsuper\s+quesadilla\b/.test(norm) && /\b(?:sin|no|without)\s+(?:carne|meat)\b/.test(norm)) {
    const sqQueso = safeMenu.find((m) => /^super\s+quesadilla\s+queso$/i.test(normalizeKoreText(m.name)))
    if (sqQueso) return { ...empty, item: sqQueso, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
  }
  if (/\bquesadilla\b/.test(norm) && !/\bsuper\b/.test(norm) && /\b(?:sin|no|without)\s+(?:carne|meat)\b/.test(norm)) {
    const qQueso = safeMenu.find((m) => /^quesadilla\s+queso$/i.test(normalizeKoreText(m.name)))
    if (qQueso) return { ...empty, item: qQueso, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
  }
  if (/\bsuper\s+mulita\b/.test(norm) && /\b(?:sin|no|without)\s+(?:carne|meat)\b/.test(norm)) {
    const smQueso = safeMenu.find((m) => /^super\s+mulita\s+queso$/i.test(normalizeKoreText(m.name)))
    if (smQueso) return { ...empty, item: smQueso, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
  }
  if (/\bmulita\b/.test(norm) && !/\bsuper\b/.test(norm) && /\b(?:sin|no|without)\s+(?:carne|meat)\b/.test(norm)) {
    const mQueso = safeMenu.find((m) => /^mulita\s+queso$/i.test(normalizeKoreText(m.name)))
    if (mQueso) return { ...empty, item: mQueso, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
  }
  if (/\btacos?\b/.test(norm) && !/\bplate\b/.test(norm) && /\b(?:sin|no|without)\s+(?:carne|meat)\b/.test(norm)) {
    const tacoVeg = safeMenu.find((m) => /^taco\s+vegetariano$/i.test(normalizeKoreText(m.name)))
    if (tacoVeg) return { ...empty, item: tacoVeg, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
  }
  if (/\bsope\b/.test(norm) && /\b(?:sin|no|without)\s+(?:carne|meat)\b/.test(norm)) {
    const sopeFrijol = safeMenu.find((m) => /^sope\s+frijol$/i.test(normalizeKoreText(m.name)))
    if (sopeFrijol) return { ...empty, item: sopeFrijol, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
  }
  // v1.4 Resolución directa de burritos SIN carne (Burrito Rice/Beans, Burrito Beans/Cheese, Burrito Beans/Cheese/Rice, Burrito Vegetariano)
  if (
    /\bburritos?\b/.test(norm) &&
    !/\b(?:asada|pastor|adobada|pollo|chicken|cabeza|lengua|tongue|buche|chorizo|carnitas|milanesa|jamon|ham|salchicha|sausage|wiener|huevo|eggs?|steak|beef|pork|tocino|bacon|meat\s+only|pura\s+carne|solo\s+carne)\b/.test(
      norm
    )
  ) {
    const isSup = /\bsuper\b/.test(norm)
    const hasBean = /\b(?:frijol(?:es)?|beans?)\b/.test(norm)
    const hasRice = /\b(?:arroz|rice)\b/.test(norm)
    const hasCheese = /\b(?:queso|cheese)\b/.test(norm)
    const isBrc = /\bbrc\b/.test(norm)
    const isVeg = /\b(?:vegetarian[oa]?|veggie)\b/.test(norm)
    if (!isVeg && (isBrc || (hasBean && hasRice && hasCheese))) {
      const target = isSup
        ? safeMenu.find((m) => /^super\s+burrito\s+beans\s+rice\s+cheese$/i.test(normalizeKoreText(m.name)))
        : safeMenu.find((m) => /^burrito\s+beans\s+cheese\s+rice$/i.test(normalizeKoreText(m.name)))
      if (target) return { ...empty, item: target, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
    if (!isVeg && !isSup && hasBean && hasRice && !hasCheese) {
      const target = safeMenu.find((m) => /^burrito\s+rice\s+beans$/i.test(normalizeKoreText(m.name)))
      if (target) return { ...empty, item: target, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
    if (!isVeg && !isSup && hasBean && hasCheese && !hasRice) {
      const target = safeMenu.find((m) => /^burrito\s+beans\s+cheese$/i.test(normalizeKoreText(m.name)))
      if (target) return { ...empty, item: target, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
    if (!isVeg && !isSup && hasBean && !hasRice && !hasCheese) {
      // "burrito de puro frijol" / "bean burrito" -> Burrito Rice/Beans ($6.09); toolAddItem agrega No Rice si dijo puro/solo frijol
      const target = safeMenu.find((m) => /^burrito\s+rice\s+beans$/i.test(normalizeKoreText(m.name)))
      if (target) return { ...empty, item: target, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
    if (isVeg) {
      const target = isSup
        ? safeMenu.find((m) => /^super\s+burrito\s+vegetariano$/i.test(normalizeKoreText(m.name)))
        : safeMenu.find((m) => /^burrito\s+vegetariano$/i.test(normalizeKoreText(m.name)))
      if (target) return { ...empty, item: target, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
    if (/\b(?:sin|no|without)\s+(?:carne|meat)\b/.test(norm)) {
      // v1.6.38 (#146): "Super Burrito no meat" / "sin carne" (sin decir veggie/vegetariano) = Super Burrito Beans/Rice/Cheese ($9.49)
      const target = isSup
        ? safeMenu.find((m) => /^super\s+burrito\s+beans\s+rice\s+cheese$/i.test(normalizeKoreText(m.name))) ||
          safeMenu.find((m) => /^super\s+burrito\s+vegetariano$/i.test(normalizeKoreText(m.name)))
        : safeMenu.find((m) => /^burrito\s+beans\s+cheese\s+rice$/i.test(normalizeKoreText(m.name))) ||
          safeMenu.find((m) => /^burrito\s+vegetariano$/i.test(normalizeKoreText(m.name)))
      if (target) return { ...empty, item: target, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
  }
  // "a water" / "un agua" sin "fresca" ni "gallon" -> Bottled Water ($1.19) sin ofrecer Gallon Agua Fresca ($14.59)
  if (/^(?:(?:a|an|one|un|una)\s+)?(?:water|agua)$/.test(norm)) {
    const bottled = safeMenu.find((m) => /^bottled\s+water$/i.test(normalizeKoreText(m.name)))
    if (bottled) return { ...empty, item: bottled, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
  }
  // Sides de arroz / frijoles / arroz y frijoles (incluyendo "Side Rice and Beans Small", sin burrito/tray/plato/taco/cortesía frijol de la olla)
  if (!/\b(?:burrito|taco|plato|plate|torta|sope|mulita|quesadilla|tray|charola|lb|libra|pound|huevos?|pan|tostado)\b/.test(norm) && !wantsFrijolOlla) {
    const hasRiceWord = /\b(?:arroz|rice)\b/.test(norm)
    const hasBeanWord = /\b(?:frijol(?:es)?|beans?)\b/.test(norm)
    const nonSideFoodWords = tokens.filter(
      (t) => !['side', 'rice', 'bean', 'order', 'orden', 'of', 'de', 'and', 'y', 'small', 'medium', 'large', 'regular'].includes(t)
    )
    if (nonSideFoodWords.length === 0) {
      if (hasRiceWord && hasBeanWord) {
        const brSide = safeMenu.find((m) => /^side\s+order\s+beans\s+rice$/i.test(normalizeKoreText(m.name)))
        if (brSide) return { ...empty, item: brSide, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
      } else if (hasRiceWord) {
        const riceOnly = safeMenu.find((m) => /^rice$/i.test(normalizeKoreText(m.name)))
        if (riceOnly) return { ...empty, item: riceOnly, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
      } else if (hasBeanWord) {
        const beansOnly = safeMenu.find((m) => /^beans$/i.test(normalizeKoreText(m.name)))
        if (beansOnly) return { ...empty, item: beansOnly, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
      }
    }
  }
  // "chips and salsa" / "chips con salsa" (sin 20 oz) -> Chips ($3.39)
  if (/\b(?:chips|totopos|papitas)\b/.test(norm) && /\b(?:salsa|salsita|chile)\b/.test(norm) && !/\b(?:20\s*oz|guac|aguacate|nachos)\b/.test(norm)) {
    const chipsSku = safeMenu.find((m) => /^chips$/i.test(normalizeKoreText(m.name)))
    if (chipsSku) return { ...empty, item: chipsSku, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
  }
  // Charolas / Trays de Arroz / Frijoles: exigir Half vs Full explícito y no descartar frijoles si pide ambos
  if (/\b(?:charola|tray)\b/.test(norm) && /\b(?:arroz|rice|frijol(?:es)?|beans?)\b/.test(norm)) {
    const hasRice = /\b(?:arroz|rice)\b/.test(norm)
    const hasBeans = /\b(?:frijol(?:es)?|beans?)\b/.test(norm)
    const explicitFull = /\b(?:full|enter[ao]|complet[ao]|grande)\b/.test(norm)
    const explicitHalf = (/\b(?:media|medio|half)\b|\b1\s*(?:\/|\s)\s*2\b/.test(norm)) && !explicitFull
    if (hasRice && hasBeans) {
      const bothTrays = safeMenu.filter((m) => /^(?:half|full)\s+tray\s+(?:rice|beans)$/i.test(normalizeKoreText(m.name)))
      if (bothTrays.length > 0) return { ...empty, ambiguous: bothTrays, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
    if (!explicitFull && !explicitHalf) {
      const subKind = hasRice ? 'rice' : 'beans'
      const sizeOpts = safeMenu.filter((m) => new RegExp(`^(?:half|full)\\s+tray\\s+${subKind}$`, 'i').test(normalizeKoreText(m.name)))
      if (sizeOpts.length >= 2) return { ...empty, ambiguous: sizeOpts, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
    const targetName = `${explicitHalf ? 'half' : 'full'} tray ${hasRice ? 'rice' : 'beans'}`
    const trayItem = safeMenu.find((m) => normalizeKoreText(m.name) === targetName)
    if (trayItem) return { ...empty, item: trayItem, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
  }
  if (
    /\b(?:1|una?|one)\s*(?:lb|libra|pound)\b/.test(norm) &&
    /\bguac(?:amole)?\b/.test(norm) &&
    !tokens.some((t) => validMeatPackList.includes(t)) &&
    !tokens.includes('carne')
  ) {
    const guacLb = safeMenu.find((m) => /^1\s*lb\s+guacamole$/i.test(normalizeKoreText(m.name)))
    if (guacLb) return { ...empty, item: guacLb, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
  }
  if (/\b20\s*(?:oz|onzas?)\b/.test(norm) && /\bsalsa\b/.test(norm)) {
    const salsa20 = safeMenu.find((m) => /^20\s*oz\.?\s+salsa$/i.test(normalizeKoreText(m.name)))
    if (salsa20) {
      const hasVerde = /\b(?:verde|green)\b/.test(norm)
      const hasRoja = /\b(?:roja|red)\b/.test(norm)
      const colorToks = [...(hasVerde ? ['verde'] : []), ...(hasRoja ? ['roja'] : [])]
      return { ...empty, item: salsa20, droppedTokens: colorToks, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
    }
  }
  if (/\b(?:enter[ao]|complet[ao]|full|whole)\b/.test(norm) && /\b(?:flan|cheesecake)\b/.test(norm)) {
    const isFlan = /\bflan\b/.test(norm)
    const fullDessert = safeMenu.find((m) => normalizeKoreText(m.name) === (isFlan ? 'full flan' : 'full cheesecake'))
    if (fullDessert) return { ...empty, item: fullDessert, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize: false }
  }
  if (/^burritos?\s+(?:regular(?:es)?\s+)?(?:de\s+)?(jamon|salchicha)$/.test(norm)) {
    const mPart = /salchicha/.test(norm) ? 'salchicha' : 'jamon'
    const directEggBurrito = safeMenu.find((m) => normalizeKoreText(m.name) === `burrito huevos con ${mPart}`)
    if (directEggBurrito) {
      return { ...empty, item: directEggBurrito, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, wantsCafeDeOlla, askedSmallSize }
    }
  }
  const exact = safeMenu.filter((m) => normalizeKoreText(m.name) === norm)
  if (exact.length === 1) {
    return { ...empty, item: exact[0], wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, wantsCafeDeOlla, askedSmallSize }
  }

  // Evitar confundir "plato de tres tacos [de asada]" con "Plato Asada": siempre es Taco Plate ($9.69)
  // EXCEPTO si el texto usa frase de empacado ("cinco tacos de cabeza en un plato" / "en otro plato", Orden #672)!
  const isPackagingPlatePhrase =
    /\b(?:en\s+(?:un|el|otro|un\s+solo|el\s+mismo)\s+plato|en\s+platos?\s+separados?|puestos?\s+en\s+(?:un|otro)\s+plato|on\s+(?:a|one|the\s+same|a\s+separate)\s+plate)\b/i.test(
      norm
    )
  if (isPackagingPlatePhrase && tokens.includes('plate')) {
    const withoutPlate = tokens.filter((t) => t !== 'plate')
    if (withoutPlate.length > 0) tokens = withoutPlate
  }
  if (tokens.includes('taco') && tokens.includes('plate') && !isPackagingPlatePhrase) {
    const tacoPlateItem = safeMenu.find((m) => normalizeKoreText(m.name) === 'taco plate')
    const SIDE_TACO_PLATE_TOKENS = new Set(['rice', 'bean', 'beans', 'arroz', 'frijol', 'frijoles'])
    const extraTokens = tokens.filter((t) => t !== 'taco' && t !== 'plate' && !SOFT_TOKENS.has(t) && !SIDE_TACO_PLATE_TOKENS.has(t))
    if (tacoPlateItem && extraTokens.every((t) => TACO_PLATE_MEAT_TOKENS.has(t))) {
      return { ...empty, item: tacoPlateItem, droppedTokens: extraTokens, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize }
    }
  }
  if (tokens.includes('drink')) {
    const withoutDrink = tokens.filter((t) => t !== 'drink')
    const specificDrinkFlavor = withoutDrink.filter((t) => !SIZE_TOKENS.has(t))
    if (specificDrinkFlavor.length > 0) {
      tokens = withoutDrink
    }
  }
  if (tokens.includes('soda_generic')) {
    const withoutGeneric = tokens.filter((t) => t !== 'soda_generic')
    const specificFlavorOrBrand = withoutGeneric.filter((t) => !SIZE_TOKENS.has(t))
    if (specificFlavorOrBrand.length === 0) {
      const sodas = filterMenuSodas(safeMenu, withoutGeneric)
      if (sodas.length > 0) return { ...empty, ambiguous: sodas, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, askedSmallSize }
    } else {
      tokens = withoutGeneric
    }
  }
  const pick = pickCandidate(tokens, itemCandidates(safeMenu), 'item')
  if (pick.match) {
    return {
      ...empty,
      item: pick.match,
      droppedTokens: pick.droppedTokens.filter((t) => t !== 'regular'),
      wantsConTodo,
      wantsCebollaAsada,
      wantsFrijolOlla,
      wantsCafeDeOlla,
      askedSmallSize
    }
  }
  if (pick.ambiguous.length > 0) {
    return {
      ...empty,
      ambiguous: pick.ambiguous.map((r) => r.value),
      wantsConTodo,
      wantsCebollaAsada,
      wantsFrijolOlla,
      wantsCafeDeOlla,
      askedSmallSize
    }
  }
  // Sugerencias: coincidencia parcial por nombre o por categoría (ej. "pastel" => Desserts: Flan, Cheesecake).
  const catCands: Candidate<KoreMenuItem>[] = safeMenu.map((it) => ({
    value: it,
    tokens: Array.from(new Set([...koreCanonicalTokens(it.name), ...koreCanonicalTokens(it.category)])),
    label: it.name
  }))
  const partial = rankCandidates(tokens, catCands).slice(0, 6).map((r) => r.value)
  return { ...empty, suggestions: partial, wantsConTodo, wantsCebollaAsada, wantsFrijolOlla, wantsCafeDeOlla, askedSmallSize }
}

// ---------------------------------------------------------------------------
// Modificadores
// ---------------------------------------------------------------------------

interface OptionRef {
  group: KoreModifierGroup
  option: KoreModifierOption
}

interface ModifierResolution {
  modifiers: KoreOrderModifier[]
  errors: string[]
  warnings: string[]
  conTodo: boolean
  needsSalsaChoice?: boolean
  cafeDeOlla?: boolean
  onTheSideNotes?: string[]
}

function lineHasResolvedSalsaChoice(modifiers: ReadonlyArray<Pick<KoreOrderModifier, 'guid' | 'name'>>): boolean {
  return modifiers.some((m) => {
    if (m.guid === KORE_COURTESY_MODIFIERS.no_salsa.guid) return true
    const norm = normalizeKoreText(m.name)
    return /\b(?:salsa\s+verde|salsa\s+roja|sin\s+salsa|no\s+salsa)\b/.test(norm)
  })
}

function describeOption(o: KoreModifierOption): string {
  const cents = toKoreCents(o.price)
  return cents === 0 ? `${o.name} (free)` : `${o.name} (${cents > 0 ? '+' : ''}${formatKoreUsd(cents)})`
}

function describeGroupRule(g: KoreModifierGroup): string {
  if (g.maxSelections > 0 && g.minSelections === g.maxSelections) return `choose exactly ${g.minSelections}`
  if (g.minSelections > 0 && g.maxSelections > 0) return `choose ${g.minSelections}-${g.maxSelections}`
  if (g.minSelections > 0) return `choose at least ${g.minSelections}`
  if (g.maxSelections > 0) return `optional, up to ${g.maxSelections}`
  return 'optional'
}

function describeGroup(g: KoreModifierGroup, maxOptions = 12): string {
  const opts = g.options.slice(0, maxOptions).map(describeOption).join(', ')
  return `${g.name} [${g.required ? 'REQUIRED, ' : ''}${describeGroupRule(g)}]: ${opts}`
}

/** Descripción compacta de un grupo de modificadores (reglas + opciones con precio) para prompts y resultados. */
export function describeKoreModifierGroup(g: KoreModifierGroup, maxOptions = 12): string {
  return describeGroup(g, maxOptions)
}

function parseStringList(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (Array.isArray(value)) return value.map((v) => String(v ?? '').trim()).filter(Boolean)
  if (typeof value === 'string') {
    return value
      .split(/[,;\n]+/)
      .map((v) => v.trim())
      .filter(Boolean)
  }
  return []
}

const MODIFIER_ON_THE_SIDE_RE =
  /\b(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|separad[oa]s?|en\s+un\s+lado|on\s+the\s+side|on\s+side)\b/gi

const MODIFIER_INSIDE_RE =
  /\b(?:por\s+dentro|adentro|dentro(?:\s+del?\s+(?:burrito|taco|torta|mulita|quesadilla|sope|platillo))?|inside(?:\s+(?:the\s+)?(?:burrito|taco|torta|mulita|quesadilla|sope))?)\b/gi

function reconcileCondimentModifiers(item: KoreMenuItem, inputMods: KoreOrderModifier[]): KoreOrderModifier[] {
  let modifiers = inputMods.map((m) => ({ ...m }))
  const refs: OptionRef[] = []
  for (const g of item.modifierGroups) for (const o of g.options) refs.push({ group: g, option: o })

  const findRef = (re: RegExp) => refs.find((r) => re.test(normalizeKoreText(r.option.name)))
  const nativeOnionsCilantroRef = findRef(/^onions?\s+and\s+cilantro$/)
  const conCebollaRef = findRef(/^con\s+cebolla$/)
  const conCilantroRef = findRef(/^con\s+cilantro$/)

  const toOrderMod = (targetRef: OptionRef): KoreOrderModifier => {
    const c = toKoreCents(targetRef.option.price)
    return {
      guid: targetRef.option.guid,
      name: targetRef.option.name,
      price: centsToDollars(c),
      priceCents: c,
      groupName: targetRef.group.name,
      groupGuid: targetRef.group.guid,
      quantity: 1
    }
  }

  // Reconciliar "Onions & Cilantro" + "No Onion" -> "Con Cilantro" (y "+ No Cilantro" -> "Con Cebolla")
  const hasOnionsAndCilantro = modifiers.some(
    (m) => /^onions?\s+and\s+cilantro$/.test(normalizeKoreText(m.name)) || m.guid === KORE_COURTESY_MODIFIERS.con_todo.guid
  )
  const hasNoOnion = modifiers.some((m) => m.guid === KORE_COURTESY_MODIFIERS.no_onion.guid || /^no\s+onions?$/.test(normalizeKoreText(m.name)))
  const hasNoCilantro = modifiers.some((m) => m.guid === KORE_COURTESY_MODIFIERS.no_cilantro.guid || /^no\s+cilantro$/.test(normalizeKoreText(m.name)))

  if (hasOnionsAndCilantro && (hasNoOnion || hasNoCilantro)) {
    modifiers = modifiers.filter(
      (m) => !/^onions?\s+and\s+cilantro$/.test(normalizeKoreText(m.name)) && m.guid !== KORE_COURTESY_MODIFIERS.con_todo.guid
    )
    if (hasNoOnion && !hasNoCilantro && conCilantroRef) {
      modifiers = modifiers.filter((m) => m.guid !== KORE_COURTESY_MODIFIERS.no_onion.guid && !/^no\s+onions?$/.test(normalizeKoreText(m.name)))
      if (!modifiers.some((m) => m.guid === conCilantroRef.option.guid)) modifiers.push(toOrderMod(conCilantroRef))
    } else if (hasNoCilantro && !hasNoOnion && conCebollaRef) {
      modifiers = modifiers.filter((m) => m.guid !== KORE_COURTESY_MODIFIERS.no_cilantro.guid && !/^no\s+cilantro$/.test(normalizeKoreText(m.name)))
      if (!modifiers.some((m) => m.guid === conCebollaRef.option.guid)) modifiers.push(toOrderMod(conCebollaRef))
    }
  }

  // Si pidió "Con Cebolla" + "Con Cilantro" por separado y el platillo tiene "Onion(s) & Cilantro" nativo en Side Condiments, unificar al GUID oficial de Toast POS:
  const hasConCebollaOnly = modifiers.some((m) => normalizeKoreText(m.name) === 'con cebolla')
  const hasConCilantroOnly = modifiers.some((m) => normalizeKoreText(m.name) === 'con cilantro')
  if (hasConCebollaOnly && hasConCilantroOnly && nativeOnionsCilantroRef) {
    modifiers = modifiers.filter((m) => {
      const n = normalizeKoreText(m.name)
      return n !== 'con cebolla' && n !== 'con cilantro'
    })
    if (!modifiers.some((m) => m.guid === nativeOnionsCilantroRef.option.guid)) {
      modifiers.push(toOrderMod(nativeOnionsCilantroRef))
    }
  }
  return modifiers
}

function resolveModifiers(
  item: KoreMenuItem,
  rawList: string[],
  modOpts?: { lineQuantity?: number; customerTurnText?: string; recentCustomerContextText?: string }
): ModifierResolution {
  const errors: string[] = []
  const warnings: string[] = []
  const onTheSideNotes: string[] = []
  let conTodo = false
  let needsSalsaChoice = false
  let cafeDeOlla = false
  const isCoffeeItem = /\b(?:coffee|cafe\s+de\s+olla)\b/.test(normalizeKoreText(item.name))
  const isColdDrinkItem = /^(?:medium\s+drinks|large\s+drinks)$/i.test(item.category.trim()) || /^gallon\s+agua\s+fresca$/i.test(normalizeKoreText(item.name))
  const hasTortillasGroup = item.modifierGroups.some((g) => normalizeKoreText(g.name) === 'tortillas')
  const refs: OptionRef[] = []
  for (const g of item.modifierGroups) for (const o of g.options) refs.push({ group: g, option: o })
  const cands: Candidate<OptionRef>[] = refs.map((r) => ({ value: r, tokens: koreCanonicalTokens(r.option.name), label: r.option.name }))
  const counts = new Map<string, { ref: OptionRef; qty: number }>()
  const pushSideNote = (label: string) => {
    const cleanLabel = label.replace(/\s*\((?:cortes[ií]a|courtesy)\)/gi, '').trim()
    const entry = `${cleanLabel} aparte`
    if (!onTheSideNotes.includes(entry)) onTheSideNotes.push(entry)
  }
  const pushPrepNote = (entry: string) => {
    if (entry && !onTheSideNotes.includes(entry)) onTheSideNotes.push(entry)
  }

  // Pre-expansión de modificadores compuestos (comas con propagación de "sin", Coffee "3/3" y "3 y 3", "con todo pero sin X", condimentos+extras y 3+ negaciones)
  const rawCommaExpanded: string[] = []
  for (const entry of rawList) {
    const trimmed = String(entry ?? '').trim()
    if (!trimmed) continue
    // "con todo pero sin crema" -> ["con todo", "sin crema"]
    const conTodoButSin = /^(.+?\b(?:con\s+todo|with\s+everything|everything\s+on\s+it))\s+(?:pero|but)\s+((?:sin|no|without)\s+.+)$/i.exec(trimmed)
    if (conTodoButSin) {
      rawCommaExpanded.push(conTodoButSin[1].trim(), conTodoButSin[2].trim())
      continue
    }
    if (/[,;\n]/.test(trimmed)) {
      const startsWithNeg = /^(?:sin|no|without)\s+/i.test(trimmed)
      const segs = trimmed.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean)
      for (let si = 0; si < segs.length; si++) {
        const seg = segs[si]
        if (si > 0 && startsWithNeg && !/^(?:sin|no|without|con|with|extra|doble|double)\b/i.test(seg)) {
          rawCommaExpanded.push(`no ${seg.replace(/^(?:ni|y|and|or)\s+/i, '').trim()}`)
        } else {
          rawCommaExpanded.push(seg)
        }
      }
    } else {
      rawCommaExpanded.push(trimmed)
    }
  }
  const expandedRawList: string[] = []
  for (const entry of rawCommaExpanded) {
    const trimmedEntry = String(entry ?? '').trim()
    if (!trimmedEntry) continue
    const normEntry = normalizeKoreText(normalizeKoreCustomerSpeech(trimmedEntry, { mode: 'drive_thru' }))
    if (isCoffeeItem) {
      const parseCoffeePairNum = (tok: string): number | null => {
        const cleanTok = normalizeKoreText(tok)
        if (!cleanTok) return null
        if (/^\d{1,2}$/.test(cleanTok)) {
          const n = Number(cleanTok)
          return n >= 1 && n <= 30 ? n : null
        }
        const mapped = NUMBER_WORDS[cleanTok]
        return mapped !== undefined && mapped >= 1 && mapped <= 30 ? mapped : null
      }
      // Evaluar pares numéricos o en palabras ("3/3", "diez y diez", "ocho y ocho de azúcar", "diez y diez de azúcar separada") ANTES del split por "y"
      const coffeeNumTok = '(?:\\d{1,2}|un[oa]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieciseis|diecisiete|dieciocho|diecinueve|veinte|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)'
      const coffeePairRe = new RegExp(
        '^\\s*(' +
          coffeeNumTok +
          ')\\s*(?:y|and|&|\\/)\\s*(' +
          coffeeNumTok +
          ')(?:\\s+(?:de\\s+)?(?:cremas?\\s+y\\s+azucar(?:es)?|azucar(?:es)?\\s+y\\s+cremas?|azucar(?:es)?|sugar|splenda|cremas?|creamers?|cream|coffee\\s*mate|sobres?|sobrecitos?|paquetitos?|packets?))?(\\s+(?:por\\s+separado|separad[oa]s?|aparte|al\\s+lado|a\\s+un\\s+lado|on\\s+(?:the\\s+)?side))?\\s*$',
        'i'
      )
      const rawSlashCleaned = normalizeKoreCustomerSpeech(trimmedEntry, { mode: 'drive_thru' })
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim()
      const mPair = coffeePairRe.exec(rawSlashCleaned) || coffeePairRe.exec(normEntry)
      if (mPair) {
        const n1 = parseCoffeePairNum(mPair[1])
        const n2 = parseCoffeePairNum(mPair[2])
        if (n1 !== null && n2 !== null) {
          const sideTail = mPair[3] ? ' aparte' : ''
          const usesSplenda = /\bsplenda\b/i.test(rawSlashCleaned)
          const usesCoffeeMate = /\bcoffee\s*mate\b/i.test(rawSlashCleaned)
          const creamTarget = usesCoffeeMate ? 'Coffee Mate' : 'Liquid Creamer'
          const sugarTarget = usesSplenda ? 'Splenda' : 'Sugar in the Raw'
          expandedRawList.push(`${n1}x ${creamTarget}${sideTail}`, `${n2}x ${sugarTarget}${sideTail}`)
          continue
        }
      }
      if (/\s+(?:y|and|&)\s+/i.test(trimmedEntry) && /\b(?:azucares?|azucar|sugar|splenda|equal|sweet|cremas?|creamer|cream|leche|milk|coffee\s*mate)\b/i.test(normEntry)) {
        for (const sub of trimmedEntry.split(/\s+(?:y|and|&)\s+/i)) {
          if (sub.trim()) expandedRawList.push(sub.trim())
        }
        continue
      }
    }
    // Negación compuesta de 2 o más elementos (ej. "sin arroz ni frijoles", "sin cebolla ni crema", "sin crema, queso ni guacamole")
    if (!/\b(?:con\s+todo|with\s+everything|everything\s+on\s+it|all\s+the\s+way)\b/.test(normEntry)) {
      const mNegLead = /^(?:sin|no|without)\s+(.+)$/.exec(normEntry)
      if (mNegLead && /\s+(?:ni|y|and|or)\s+/.test(mNegLead[1])) {
        const negParts = mNegLead[1]
          .split(/\s+(?:ni|y|and|or)\s+(?:(?:sin|no|without)\s+)?/)
          .map((p) => p.trim())
          .filter(Boolean)
        if (negParts.length >= 2) {
          for (const p of negParts) expandedRawList.push(`no ${p}`)
          continue
        }
      }
    }
    // Cláusula positiva compuesta de condimentos / salsa / extras ("guacamole y crema", "cebolla y cilantro adentro y salsa verde adentro")
    if (!/^(?:sin|no|without)\b/.test(normEntry)) {
      const protectedPairs = trimmedEntry
        .replace(/\b(cebollas?|onions?)\s+(y|and)\s+(cilantro)\b/gi, '$1 __KORE_PAIR_AND__ $3')
        .replace(/\b(cilantro)\s+(y|and)\s+(cebollas?|onions?)\b/gi, '$1 __KORE_PAIR_AND__ $3')
        .replace(/\b(verde|green)\s+(y|and)\s+((?:(?:salsa|chile)\s+)?(?:roj[oa]|red))\b/gi, '$1 __KORE_PAIR_AND__ $3')
        .replace(/\b(roj[oa]|red)\s+(y|and)\s+((?:(?:salsa|chile)\s+)?(?:verde|green))\b/gi, '$1 __KORE_PAIR_AND__ $3')
        .replace(/\b(arroz|rice)\s+(y|and)\s+(frijol(?:es)?|beans?)\b/gi, '$1 __KORE_PAIR_AND__ $3')
        .replace(/\b(frijol(?:es)?|beans?)\s+(y|and)\s+(arroz|rice)\b/gi, '$1 __KORE_PAIR_AND__ $3')
      const compoundCondSplitRe =
        /\s+(?:y|and)\s+(?=(?:con\s+|with\s+|add\s+|extra\s+|doble\s+|double\s+|poquit[oa]\s+|poc[oa]\s+)?(?:salsas?|chiles?|chilitos?|picante|jalape[nñ]os?|lim[oó]n(?:es)?|limes?|cebollitas?|cebollas?|onions?|grilled\s+onions?|cilantro|verduras?|lechugas?|lettuce|frijol(?:es|itos)?|beans?|con\s+todo|ambas\s+salsas|las\s+dos\s+salsas|guac(?:amole)?|aguacate|crema|sour\s*cream|queso|cheese))/i
      if (compoundCondSplitRe.test(protectedPairs)) {
        const trailingSideMatch = /\s+(aparte|al\s+lado|a\s+un\s+lado|por\s+separado|separad[oa]s?|on\s+the\s+side|on\s+side)\s*$/i.exec(
          trimmedEntry
        )
        const trailingInsideMatch = !trailingSideMatch
          ? /\s+(por\s+dentro|adentro|dentro|inside)\s*$/i.exec(trimmedEntry)
          : null
        const sharedPlacementSuffix = trailingSideMatch
          ? trailingSideMatch[1]
          : trailingInsideMatch
            ? trailingInsideMatch[1]
            : ''
        const subParts = protectedPairs.split(compoundCondSplitRe)
        for (let idx = 0; idx < subParts.length; idx++) {
          let restored = subParts[idx].replace(/__KORE_PAIR_AND__/g, 'y').trim()
          if (!restored) continue
          if (
            sharedPlacementSuffix &&
            idx < subParts.length - 1 &&
            !/\b(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|separad[oa]s?|on\s+the\s+side|on\s+side|por\s+dentro|adentro|dentro|inside)\b/i.test(
              restored
            )
          ) {
            restored = `${restored} ${sharedPlacementSuffix}`
          }
          expandedRawList.push(restored)
        }
        continue
      }
    }
    expandedRawList.push(trimmedEntry)
  }

  for (const raw of expandedRawList) {
    let text = raw
    let scopedRefs = refs
    let scopedCands = cands
    // Soporta "Grupo: Opción", validando que el grupo pertenezca realmente a este platillo.
    const colon = text.indexOf(':')
    if (colon > 0) {
      const rawGroup = text.slice(0, colon).trim()
      const groupNorm = normalizeKoreText(rawGroup)
      text = text.slice(colon + 1)
      if (groupNorm) {
        const matchedGroups = item.modifierGroups.filter((g) => normalizeKoreText(g.name) === groupNorm || g.guid === rawGroup)
        if (matchedGroups.length === 0) {
          errors.push(`Modifier group "${rawGroup}" does not belong to ${item.name}.`)
          continue
        }
        const allowedGuids = new Set(matchedGroups.map((g) => g.guid))
        scopedRefs = refs.filter((r) => allowedGuids.has(r.group.guid))
        scopedCands = cands.filter((c) => allowedGuids.has(c.value.group.guid))
      }
    }
    const preSplitNorm = normalizeKoreText(text)
    if (!hasTortillasGroup) {
      if (
        /^(?:(?:con|with|en|in)\s+)?(?:2|dos|two|doble|double)\s+tortillas?(?:\s+(?:de\s+)?(?:maiz|corn))?$/.test(
          preSplitNorm
        )
      ) {
        if (/^tacos?$/i.test(item.category.trim()) || /^tacos?\b/i.test(item.name)) {
          // En Tacos Gavilan la doble tortilla de maíz (2 tortillas) ya es la receta estándar oficial ($0.00)
          continue
        }
        pushPrepNote('Doble tortilla')
        continue
      }
    }
    const isExplicitSingleTortillaPreSplit =
      !hasTortillasGroup &&
      (/^(?:(?:con|with|solo|only|en|in)\s+)?(?:1|un[ao]?|one|single)(?:\s+sola)?\s+tortillas?$/.test(preSplitNorm) ||
        /^(?:sola|single)\s+tortillas?$/.test(preSplitNorm) ||
        /^(?:sin|no|without)\s+(?:doble|double|dos|2|la\s+segunda|second)\s+tortillas?$/.test(preSplitNorm))
    const { qty, rest: rawRest } = isExplicitSingleTortillaPreSplit
      ? { qty: 1, rest: '1 Tortilla' }
      : splitLeadingQuantity(text)
    let rest = rawRest
    if (!rest) continue
    if (
      hasTortillasGroup &&
      /^(?:mitad\s+y\s+mitad|half\s+and\s+half|mixtas?|mixed|combinadas?)$/i.test(rest)
    ) {
      rest = 'half flour corn'
    }

    // Soporte universal de "aparte" / "on the side" fuera de "Queso on the side" (P0-06)
    let requestedOnTheSide = false
    const normInitialRest = normalizeKoreText(rest)
    const isNativeQuesoOnSide = /\b(?:queso|cheese)\b/.test(normInitialRest) && scopedRefs.some((r) => /on\s+the\s+side/i.test(r.option.name))
    if (!isNativeQuesoOnSide && MODIFIER_ON_THE_SIDE_RE.test(rest)) {
      MODIFIER_ON_THE_SIDE_RE.lastIndex = 0
      const strippedSide = rest.replace(MODIFIER_ON_THE_SIDE_RE, ' ').replace(/\s+/g, ' ').trim()
      if (strippedSide) {
        rest = strippedSide
        requestedOnTheSide = true
      }
    }
    MODIFIER_ON_THE_SIDE_RE.lastIndex = 0

    // Soporte explícito de "adentro" / "por dentro" / "inside" (registra el modificador adentro Y conserva la nota para cocina/readback!)
    let requestedInside = false
    if (!requestedOnTheSide && MODIFIER_INSIDE_RE.test(rest)) {
      MODIFIER_INSIDE_RE.lastIndex = 0
      const strippedInside = rest.replace(MODIFIER_INSIDE_RE, ' ').replace(/\s+/g, ' ').trim()
      if (strippedInside) {
        rest = strippedInside
        requestedInside = true
      }
    }
    MODIFIER_INSIDE_RE.lastIndex = 0

    const normRestInitial = normalizeKoreText(rest)
    // Ignorar modificadores vacíos o literales de relleno enviados por el LLM ("None", "Ninguno", "N/A", "Default") — Fix f5b69065
    if (
      /^(?:none|ningun[oa]?|n\/a|na|null|default|standard|estandar|sin\s+cambios?|no\s+changes?|no\s+modifiers?|sin\s+modificadores?)$/.test(
        normRestInitial
      )
    ) {
      continue
    }
    const isChampOrOllaItem = /\b(?:champurrado|cafe\s+de\s+olla)\b/.test(normalizeKoreText(item.name))
    const isIcedTeaItem = /\biced\s+tea\b/.test(normalizeKoreText(item.name))
    // Mezclas mitad y mitad / Arnold Palmer ($0.00) en bebidas frías y aguas frescas (Fix forense a58f6015: "Mezcla Mitad Piña y Mitad Jamaica", "Mitad Iced Tea y Mitad Lemonade")
    if (
      (isColdDrinkItem || isIcedTeaItem) &&
      (/\b(?:arnold\s+palmer|mezcla|mezclad[oa]|mix|mixed|mitad|half|50\s*\/?\s*50|combinad[oa])\b/.test(normRestInitial) ||
        /\b(?:horchata|jamaica|pina|tamarindo|lemonade|limonada|iced\s+tea|tea|coke|coca|sprite|fanta)\b.*\b(?:y|and|with|con|\/)\b.*\b(?:horchata|jamaica|pina|tamarindo|lemonade|limonada|iced\s+tea|tea|coke|coca|sprite|fanta)\b/.test(
          normRestInitial
        ))
    ) {
      pushPrepNote(raw.trim().slice(0, 80))
      continue
    }
    // Toppings gratuitos ($0.00) en Frijol de la Olla (Cortesía) / Beans (Fix forense f8fb7e35: "Frijol de la Olla (Con Cebolla)")
    const isWholeOrSideBeansItem = /^frijol(?:es)?\s+de\s+la\s+olla\b|^(?:whole\s+)?beans$/.test(
      normalizeKoreText(item.name)
    )
    if (
      isWholeOrSideBeansItem &&
      /\b(?:cebolla|onion|cilantro|verdura|todo|everything|queso|cheese|cotija|fresco|salsa|chile|verde|roja|red|green|caldo|jugo|juice|broth|limon|lime|jalapeno|poco|sin|no|extra)\b/.test(
        normRestInitial
      )
    ) {
      pushPrepNote(raw.trim().slice(0, 80))
      continue
    }
    // Ignorar modificadores redundantes de tamaño pasados en bebida caliente 16 oz o side ("Medium" en Champurrado, "Small" en Side Order Beans/Rice)
    if (isChampOrOllaItem && /^(?:medium|mediano|mediana|large|grande|small|chico|chica|16\s*oz|regular)$/.test(normRestInitial)) {
      continue
    }
    if (/^sides?$/i.test(item.category) && /^(?:small|chico|chica|regular)$/.test(normRestInitial)) {
      continue
    }
    if (isCoffeeItem) {
      const coffeeModTokens = koreCanonicalTokens(rest)
      if (
        coffeeModTokens.includes(CAFE_DE_OLLA_TOKEN) ||
        /^(?:cafe\s+de\s+(?:la\s+)?(?:olla|hoya)|de\s+(?:la\s+)?olla|olla|spiced(?:\s+mexican)?|mexican(?:\s+coffee)?)$/i.test(normRestInitial)
      ) {
        cafeDeOlla = true
        continue
      }
      if (/^(?:cafe\s+)?regular$/i.test(normRestInitial)) {
        continue
      }
      if (/^(?:(?:cafe\s+)?(?:negro|black)(?:\s+(?:sin\s+nada|plain|solo))?|(?:sin\s+nada|plain|nada|nothing|solo))$/.test(normRestInitial)) {
        continue
      }
      if (/^(?:sin|no|without)\s+(?:azucar|sugar|crema|creamer|cream|leche|milk)$/.test(normRestInitial)) {
        pushPrepNote(raw.trim())
        continue
      }
      if (/^(?:(?:de|of)\s+)?(?:cremas?|creamer|cream|leche|milk)$/.test(normRestInitial)) {
        rest = 'Liquid Creamer'
      } else if (/^(?:(?:de|of)\s+)?(?:azucares?|azucar|sugars?)$/.test(normRestInitial)) {
        rest = 'Sugar in the Raw'
      }
    }
    const times = qty === null ? 1 : qty
    if (!Number.isInteger(times) || times < 1 || times > 25) {
      errors.push(`Invalid repeat count in modifier "${raw}".`)
      continue
    }
    const normRestPlain = normalizeKoreText(rest)

    // Notas seguras de Iced Tea ($0.00): "con limón", "with lemon", "sweet", "unsweetened"
    if (isIcedTeaItem && /^(?:(?:con|with)\s+(?:limon(?:es)?|lemons?|limes?)|limon(?:es)?|lemons?|limes?|sweet|sweetened|dulce|endulzado|unsweetened|sin\s+azucar|no\s+sugar)$/.test(normRestPlain)) {
      pushPrepNote(raw.trim())
      continue
    }

    // Notas seguras de hielo ($0.00) en bebidas frías o cualquier bebida (preservando "aparte" y protegiendo "poco hielo" contra confusión con "Sin hielo" en f8fb7e35)
    if (/^(?:sin|no|without)\s+(?:hielo|ice)$/.test(normRestPlain)) {
      const iceCtxNorm = normalizeKoreText(String(modOpts?.recentCustomerContextText || modOpts?.customerTurnText || ''))
      const askedLightIceNotNoIce =
        iceCtxNorm.length > 0 &&
        /\b(?:poco|poquito|light|easy|less)\s+(?:hielo|ice)\b/.test(iceCtxNorm) &&
        !/\b(?:sin|no|without)\s+(?:hielo|ice)\b/.test(iceCtxNorm)
      pushPrepNote(askedLightIceNotNoIce ? 'Poco hielo' : 'Sin hielo')
      continue
    }
    if (/^(?:poco|poquito|light|easy|less)\s+(?:hielo|ice)$/.test(normRestPlain)) {
      pushPrepNote('Poco hielo')
      continue
    }
    if (/^(?:extra|mas|more)\s+(?:hielo|ice)$/.test(normRestPlain)) {
      pushPrepNote('Extra hielo')
      continue
    }
    if (isColdDrinkItem && /\b(?:hielo|ice)\b/.test(normRestPlain)) {
      pushPrepNote(requestedOnTheSide ? 'Hielo aparte' : rest.trim())
      continue
    }

    // Vasos adicionales de cortesía ($0.00) en cajas 96 oz, galones o bebidas ("6 vasos", "con 6 vasos", "extra cups")
    if (
      (isChampOrOllaItem || isCoffeeItem || isColdDrinkItem || isIcedTeaItem || /96|olla|box|gallon/i.test(item.name)) &&
      /^(?:(?:con|with|add)\s+)?(?:(\d{1,2}|un[oa]?|dos|tres|cuatro|cinco|seis|siete|ocho|diez|doce|one|two|three|four|five|six|eight|ten|twelve)\s+)?(?:(?:extra|empty)\s+)?(?:vasos?|vasitos?|cups?)(?:\s+(?:extras?|empty|adicionales?|de\s+cortesia|cortesia|gratis|free|vacios?))?$/.test(
        normInitialRest
      ) &&
      !/\b(?:agua|water|hielo|ice)\b/.test(normInitialRest)
    ) {
      const cupRawMatch = /(\d{1,2}|un[oa]?|dos|tres|cuatro|cinco|seis|siete|ocho|diez|doce|one|two|three|four|five|six|eight|ten|twelve)/.exec(
        normInitialRest
      )
      const cupCnt =
        times > 1
          ? times
          : cupRawMatch
            ? /^\d+$/.test(cupRawMatch[1])
              ? Number(cupRawMatch[1])
              : NUMBER_WORDS[cupRawMatch[1]] || 1
            : null
      pushPrepNote(cupCnt ? `${cupCnt} vasos` : 'Vasos extra')
      continue
    }

    const isSavoryDishForLettuce =
      !isColdDrinkItem &&
      !isCoffeeItem &&
      !isChampOrOllaItem &&
      !isIcedTeaItem &&
      !/^(?:desserts|misc\.?\s+drinks)$/i.test(item.category.trim()) &&
      !/\b(?:flan|cheesecakes?)\b/i.test(item.name)

    // Notas seguras de porción ($0.00): "Light/menos beans", "pocos frijoles", "poco/menos arroz", "light rice"
    if (isSavoryDishForLettuce && /^(?:light|pocos?|poquitos?|less|menos)\s+(?:beans?|frijol(?:es)?)$/.test(normRestPlain)) {
      pushPrepNote('Pocos frijoles')
      continue
    }
    if (isSavoryDishForLettuce && /^(?:light|poco|poquito|less|menos)\s+(?:rice|arroz)$/.test(normRestPlain)) {
      pushPrepNote('Poco arroz')
      continue
    }

    // Swaps y omisiones de arroz/frijoles en Platos, Taco Plate, Desayunos y Burritos ("puro arroz", "puro frijol", "doble arroz", "arroz en vez de frijoles", "sin frijoles" en Taco Plate/Breakfast)
    const isRiceBeansDish = /\b(?:platos?|taco\s+plate|breakfast|burritos?)\b/i.test(`${item.category} ${item.name}`)
    if (isRiceBeansDish) {
      const addNativeNoOpt = (targetOpt: 'no beans' | 'no rice') => {
        const nativeRef = scopedRefs.find((r) => normalizeKoreText(r.option.name) === targetOpt)
        if (nativeRef) {
          const k = `${nativeRef.group.guid}|${nativeRef.option.guid}`
          counts.set(k, { ref: nativeRef, qty: 1 })
          return true
        }
        return false
      }
      if (/^(?:(?:puro|solo|doble|double|extra|mas|more|all|only)\s+(?:arroz|rice)(?:\s+(?:sin|no)\s+(?:frijol(?:es)?|beans?))?|(?:arroz|rice)\s+(?:en\s+vez\s+de|instead\s+of)\s+(?:frijol(?:es)?|beans?))$/.test(normRestPlain)) {
        const wantsNoBeans = !/^(?:extra|mas|more|doble|double)\s+(?:arroz|rice)$/.test(normRestPlain)
        if (wantsNoBeans && !addNativeNoOpt('no beans')) pushPrepNote('Sin frijoles')
        pushPrepNote(wantsNoBeans ? 'Puro arroz (extra arroz)' : 'Extra arroz')
        continue
      }
      if (/^(?:(?:puro|puros|solo|doble|double|extra|mas|more|all|only)\s+(?:frijol(?:es)?|beans?)(?:\s+(?:sin|no)\s+(?:arroz|rice))?|(?:frijol(?:es)?|beans?)\s+(?:en\s+vez\s+de|instead\s+of)\s+(?:arroz|rice))$/.test(normRestPlain)) {
        const wantsNoRice = !/^(?:extra|mas|more|doble|double)\s+(?:frijol(?:es)?|beans?)$/.test(normRestPlain)
        if (wantsNoRice && !addNativeNoOpt('no rice')) pushPrepNote('Sin arroz')
        pushPrepNote(wantsNoRice ? 'Puro frijol (extra frijol)' : 'Extra frijol')
        continue
      }
      // "No Verdura" / "Sin Ensalada" / "Sin vegetales" en Platos, Desayunos y platillos salados (#763 Super Burrito "sin vegetales")
      if (
        /\b(?:platos?|breakfast|huevos?)\b/i.test(`${item.category} ${item.name}`) &&
        /^(?:(?:sin|no|without)\s+(?:nada\s+de\s+)?|(?:en\s+vez\s+de|en\s+lugar\s+de|instead\s+of)\s+)(?:la\s+|the\s+)?(?:verdura|verduras|vegetal|vegetales|vegetables?|ensalada|salad|veggies?)$/.test(normRestPlain)
      ) {
        const noLetRef = scopedRefs.find((r) => toKoreCents(r.option.price) === 0 && /^no\s+(?:lettuce|lechuga)\b/.test(normalizeKoreText(r.option.name)))
        const noTomRef = scopedRefs.find((r) => toKoreCents(r.option.price) === 0 && /^no\s+(?:tomato|tomate)\b/.test(normalizeKoreText(r.option.name)))
        if (noLetRef) counts.set(`${noLetRef.group.guid}|${noLetRef.option.guid}`, { ref: noLetRef, qty: 1 })
        if (noTomRef) counts.set(`${noTomRef.group.guid}|${noTomRef.option.guid}`, { ref: noTomRef, qty: 1 })
        if (!noLetRef && !noTomRef) pushPrepNote('Sin ensalada')
        continue
      }
      if (/^(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:verdura|verduras|vegetal|vegetales|vegetables?|veggies?)$/.test(normRestPlain)) {
        const noOnionRef = scopedRefs.find((r) => toKoreCents(r.option.price) === 0 && /^no\s+(?:onion|cebolla)s?\b/.test(normalizeKoreText(r.option.name)))
        const noCilRef = scopedRefs.find((r) => toKoreCents(r.option.price) === 0 && /^no\s+cilantro\b/.test(normalizeKoreText(r.option.name)))
        if (noOnionRef) counts.set(`${noOnionRef.group.guid}|${noOnionRef.option.guid}`, { ref: noOnionRef, qty: 1 })
        if (noCilRef) counts.set(`${noCilRef.group.guid}|${noCilRef.option.guid}`, { ref: noCilRef, qty: 1 })
        if (!noOnionRef && !noCilRef) pushPrepNote('Sin vegetales')
        continue
      }
      // "No Queso En El Frijol" en Platos / Taco Plate (tickets reales Toast)
      if (/^(?:sin|no|without)\s+(?:queso|cheese|cotija)(?:\s+(?:en|on)\s+(?:el\s+|los\s+|the\s+)?(?:frijol(?:es)?|beans?))$/.test(normRestPlain)) {
        pushPrepNote('Sin queso en el frijol')
        continue
      }
      // "Frijol de la Olla" adentro de Burrito/Plato (en vez de frijol refrito — tickets reales Toast)
      if (
        requestedInside &&
        /\b(?:frijol(?:es)?\s+(?:de\s+(?:la\s+)?olla|enteros?)|whole\s+beans?)\b/.test(normRestPlain)
      ) {
        pushPrepNote('Frijol de la olla adentro')
        continue
      }
      if (/^(?:sin|no|without)\s+(?:frijol(?:es)?|beans?)$/.test(normRestPlain) && !scopedRefs.some((r) => /^no\s+(?:beans?|frijol(?:es)?)$/.test(normalizeKoreText(r.option.name)))) {
        pushPrepNote('Sin frijoles')
        continue
      }
      if (/^(?:sin|no|without)\s+(?:arroz|rice)$/.test(normRestPlain) && !scopedRefs.some((r) => /^no\s+(?:rice|arroz)$/.test(normalizeKoreText(r.option.name)))) {
        pushPrepNote('Sin arroz')
        continue
      }
    }

    // Regla oficial del dueño (2026-12-14):
    // 1) "sin lechuga" / "no lettuce" preventivo en platillos que de receta base NO llevan lechuga (Sopes, Tacos de carne,
    //    Burritos de carne, Mulitas, Quesadillas, Taco Plate, Super Nachos): aceptar limpio en 1 paso a $0.00 sin invalid_modifiers
    //    (en Tortas, Platos y Taco/Burrito Vegetariano resuelve a su opción nativa Toast "No Lettuce" $0.00).
    // 2) Lechuga explícita bajo pedido ("con lechuga", "lechuga", "lechuga arriba", "lechuga adentro", "lechuga aparte",
    //    "poquita lechuga", "extra lechuga", "with lettuce", "add lettuce", "extra lettuce", "lettuce on top", "lettuce inside",
    //    "lettuce on the side", "side of lettuce"): SÍ se otorga de cortesía a $0.00 en notes ("Con Lechuga" o "Lechuga aparte").
    if (
      isSavoryDishForLettuce &&
      !/\b(?:protein\s+style|lettuce\s+(?:wraps?|cups?)|hojas?\s+de\s+lechuga|envuelt[oa]s?\s+en\s+lechuga)\b/.test(normInitialRest)
    ) {
      const nativeNoLettuceRef = scopedRefs.find(
        (r) => toKoreCents(r.option.price) === 0 && /^no\s+(?:lettuce|lechuga)\b/.test(normalizeKoreText(r.option.name))
      )
      if (
        !requestedOnTheSide &&
        /^(?:sin|no|without)\s+(?:nada\s+de\s+|ninguna\s+|any\s+)?(?:lechugas?|lettuce)$/.test(normRestPlain)
      ) {
        if (nativeNoLettuceRef) {
          const k = `${nativeNoLettuceRef.group.guid}|${nativeNoLettuceRef.option.guid}`
          counts.set(k, { ref: nativeNoLettuceRef, qty: 1 })
        }
        continue
      }
      const hasSideLettuceCue =
        requestedOnTheSide ||
        /\b(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side|side\s+of)\b/.test(normInitialRest)
      const strippedLettucePlacement = normRestPlain
        .replace(
          /\b(?:arriba|encima|on\s+top|por\s+dentro|adentro|dentro|inside|aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side|side\s+of)\b/g,
          ' '
        )
        .replace(/\s+/g, ' ')
        .trim()
      if (
        !/\b(?:sin|no|without)\b/.test(normInitialRest) &&
        /^(?:(?:con|with|add|agregar?|agregale|ponle|echale|put|solo(?:\s+con)?|only(?:\s+with)?)\s+)?(?:(?:un\s+)?(?:poquit[oa]|poc[oa]|pizca\s+de)|light|easy|a?\s*little(?:\s+bit(?:\s+of)?)?|some|extra|mas|more|mucha|bastante|a\s+lot(?:\s+of)?|lots\s+of)?\s*(?:de\s+)?(?:lechugas?|lettuce)(?:\s+(?:de\s+cortesia|cortesia|gratis|free|extra))?$/.test(
          strippedLettucePlacement
        )
      ) {
        if (hasSideLettuceCue) {
          pushPrepNote('Lechuga aparte')
        } else if (/\b(?:extra|mas|more|mucha|bastante|lot)\b/.test(normInitialRest)) {
          pushPrepNote('Extra lechuga')
        } else if (/\b(?:poquit[oa]|poc[oa]|light|easy|little)\b/.test(normInitialRest)) {
          pushPrepNote('Poca lechuga')
        } else if (!nativeNoLettuceRef) {
          pushPrepNote('Con Lechuga')
        }
        continue
      }
      const nativeNoTomatoRef = scopedRefs.find(
        (r) => toKoreCents(r.option.price) === 0 && /^no\s+(?:tomato(?:es)?|tomates?|jitomates?)\b/.test(normalizeKoreText(r.option.name))
      )
      const nativePaidTomatoRef = scopedRefs.find(
        (r) => toKoreCents(r.option.price) > 0 && /\b(?:tomato(?:es)?|tomates?|jitomates?)\b/.test(normalizeKoreText(r.option.name))
      )
      const hasSideTomatoCue =
        requestedOnTheSide ||
        /\b(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side|side\s+of)\b/.test(normInitialRest)
      const strippedTomatoPlacement = normRestPlain
        .replace(
          /\b(?:arriba|encima|on\s+top|por\s+dentro|adentro|dentro|inside|aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side|side\s+of)\b/g,
          ' '
        )
        .replace(/\s+/g, ' ')
        .trim()
      if (
        !nativePaidTomatoRef &&
        !/\b(?:sin|no|without|hold)\b/.test(normInitialRest) &&
        /^(?:(?:con|with|add|agregar?|agregale|ponle|echale|put)\s+)?(?:(?:un\s+)?(?:poquit[oa]|poc[oa]|pizca\s+de)|light|easy|a?\s*little(?:\s+bit(?:\s+of)?)?|some|extra|mas|more|mucho|bastante)?\s*(?:de\s+)?(?:tomates?|jitomates?|tomato(?:es)?)$/.test(
          strippedTomatoPlacement
        )
      ) {
        if (hasSideTomatoCue) {
          pushPrepNote('Tomate aparte')
        } else if (/\b(?:extra|mas|more|mucho|bastante)\b/.test(normInitialRest)) {
          pushPrepNote('Extra tomate')
        } else if (/\b(?:poquit[oa]|poc[oa]|light|easy|little)\b/.test(normInitialRest)) {
          pushPrepNote('Poco tomate')
        } else if (!nativeNoTomatoRef && !/\btortas?\b/i.test(`${item.category} ${item.name}`)) {
          pushPrepNote('Con Tomate')
        }
        continue
      }
    }

    // Sustitución / petición de Queso Fresco o Queso Cotija en cualquier platillo salado (Fixes forenses 6c12c7fd + c9bf0977 + f5715f05):
    const isSopeItemForQueso = /^sopes?$/i.test(item.category) || /\bsopes?\b/i.test(item.name)
    const isTortaItemForQueso = /^tortas?$/i.test(item.category) || /\btortas?\b/i.test(item.name)
    const mentionsQuesoFresco = /\b(?:queso\s+fresco|fresh\s+cheese)\b/.test(normInitialRest)
    const mentionsCotijaCheese = /\b(?:queso\s+cotija|cotija(?:\s+cheese)?)\b/.test(normInitialRest)
    if (isSavoryDishForLettuce && (mentionsQuesoFresco || mentionsCotijaCheese)) {
      const hasSideAltCheeseCue =
        requestedOnTheSide ||
        /\b(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side|side\s+of)\b/.test(normInitialRest)
      const isNegAltCheeseOnly =
        /^\s*(?:sin|no|without|hold)\s+(?:nada\s+de\s+)?(?:queso\s+fresco|fresh\s+cheese|queso\s+cotija|cotija(?:\s+cheese)?)\b/.test(
          normInitialRest
        )
      if (isNegAltCheeseOnly) {
        const nativeNoCheeseOpt = scopedRefs.find(
          (r) => toKoreCents(r.option.price) === 0 && /^no\s+(?:cotija\s+)?cheese$/.test(normalizeKoreText(r.option.name))
        )
        if (nativeNoCheeseOpt) {
          counts.set(`${nativeNoCheeseOpt.group.guid}|${nativeNoCheeseOpt.option.guid}`, { ref: nativeNoCheeseOpt, qty: 1 })
        } else {
          pushPrepNote(mentionsCotijaCheese ? 'Sin Queso Cotija' : 'Sin Queso Fresco')
        }
        continue
      }
      const cheeseLabel = mentionsCotijaCheese ? 'Queso Cotija' : 'Queso Fresco'
      const isExtraAltCheese = /\b(?:extra|mas|more|mucho|bastante)\b/.test(normInitialRest)
      const isLightAltCheese = /\b(?:poquit[oa]|poc[oa]|light|easy|little)\b/.test(normInitialRest)
      const nativeNoCheeseRef = scopedRefs.find(
        (r) => toKoreCents(r.option.price) === 0 && /^no\s+(?:cotija\s+)?cheese$/.test(normalizeKoreText(r.option.name))
      )
      const dishAlreadyIncludesCheese =
        Boolean(nativeNoCheeseRef) ||
        isSopeItemForQueso ||
        isTortaItemForQueso ||
        /\b(?:super\s+burritos?|quesadillas?|mulitas?|platos?|super\s+nachos?|huevos\s+con\s+queso|beans\/?\s*cheese|fri\/?\s*que)\b/i.test(
          `${item.category} ${item.name}`
        )
      if (isSopeItemForQueso && mentionsQuesoFresco) {
        const normTurnForQf = normalizeKoreText(String(modOpts?.customerTurnText || ''))
        // Si el cliente solo dijo "con queso" / "with cheese" sin pedir "queso fresco" (confirmando el Cotija incluido del sope, #25), no inyectar nota espuria "Con Queso Fresco"
        if (normTurnForQf && !/\b(?:queso\s+fresco|fresh\s+cheese)\b/.test(normTurnForQf)) {
          continue
        }
        const wantsReplaceCotija =
          /\b(?:en\s+vez\s+de|en\s+lugar\s+de|instead\s+of|cambiar|cambio|switch|swap|sin\s+(?:queso\s+)?cotija|no\s+(?:cotija\s+)?cheese|no\s+cotija)\b/.test(
            `${normInitialRest} ${normTurnForQf}`
          )
        if (wantsReplaceCotija && nativeNoCheeseRef) {
          counts.set(`${nativeNoCheeseRef.group.guid}|${nativeNoCheeseRef.option.guid}`, { ref: nativeNoCheeseRef, qty: 1 })
        }
        pushPrepNote(
          hasSideAltCheeseCue ? 'Queso Fresco aparte' : isExtraAltCheese ? 'Extra Queso Fresco' : isLightAltCheese ? 'Poco Queso Fresco' : 'Con Queso Fresco'
        )
        continue
      }
      if ((isTortaItemForQueso && mentionsQuesoFresco) || (isSopeItemForQueso && mentionsCotijaCheese)) {
        if (hasSideAltCheeseCue) pushPrepNote(`${cheeseLabel} aparte`)
        else if (isExtraAltCheese) pushPrepNote(`Extra ${cheeseLabel}`)
        else if (isLightAltCheese) pushPrepNote(`Poco ${cheeseLabel}`)
        continue
      }
      if (dishAlreadyIncludesCheese) {
        const normTurnForSwap = normalizeKoreText(String(modOpts?.customerTurnText || ''))
        const wantsSwapCheese =
          !isExtraAltCheese &&
          (/\b(?:en\s+vez\s+de|en\s+lugar\s+de|instead\s+of|cambiar|cambio|switch|swap|reemplaz|sin\s+jack|no\s+jack|sin\s+queso\s+jack|no\s+cheese)\b/.test(
            `${normInitialRest} ${normTurnForSwap}`
          ) ||
            /\b(?:super\s+burritos?|quesadillas?|mulitas?)\b/i.test(`${item.category} ${item.name}`))
        if (wantsSwapCheese && nativeNoCheeseRef) {
          counts.set(`${nativeNoCheeseRef.group.guid}|${nativeNoCheeseRef.option.guid}`, { ref: nativeNoCheeseRef, qty: 1 })
        }
        pushPrepNote(
          hasSideAltCheeseCue
            ? `${cheeseLabel} aparte`
            : isExtraAltCheese
              ? `Extra ${cheeseLabel}`
              : isLightAltCheese
                ? `Poco ${cheeseLabel}`
                : wantsSwapCheese
                  ? `${cheeseLabel} (en vez de Jack)`
                  : `Con ${cheeseLabel}`
        )
        continue
      }
      const paidCheeseRef = scopedRefs.find(
        (r) => toKoreCents(r.option.price) > 0 && /^(?:jack\s+cheese|cheese|queso)$/.test(normalizeKoreText(r.option.name))
      )
      if (paidCheeseRef) {
        const k = `${paidCheeseRef.group.guid}|${paidCheeseRef.option.guid}`
        const prev = counts.get(k)
        counts.set(k, { ref: paidCheeseRef, qty: Math.min(25, (prev?.qty || 0) + times) })
      }
      pushPrepNote(hasSideAltCheeseCue ? `${cheeseLabel} aparte` : cheeseLabel)
      continue
    }

    // Sustitución / petición de Queso Nacho (Queso Amarillo) en Burritos, Quesadillas, Mulitas y otros platillos (Regla dueño 2026-12-17 + Fix 5d35c82d):
    // También rescata cuando Gemini pasa "Queso on the chips" en un platillo que NO es Super Nachos.
    const isNachoPlateSku = /\bnachos?\b/i.test(`${item.category} ${item.name}`)
    // En Super Nachos: permitir cambiar el queso amarillo de nachos por Queso Jack ($0.00 si sustituye; add-on si pide "extra jack cheese")
    if (
      isNachoPlateSku &&
      !/\b(?:extra|doble|double|mas|more|add)\b/.test(normInitialRest) &&
      /\b(?:en\s+vez\s+de|en\s+lugar\s+de|instead\s+of|cambiar|swap|switch|es\s+con|con)\s+(?:queso\s+)?jack\b|\bjack\s+cheese\s+(?:instead|en\s+vez)\b/.test(
        normInitialRest
      )
    ) {
      pushPrepNote(requestedOnTheSide ? 'Queso Jack aparte (en vez de Nacho Cheese)' : 'Queso Jack (en vez de Nacho Cheese)')
      continue
    }
    const mentionsNachoOrYellowCheese =
      /\b(?:nacho\s*cheese|queso\s+(?:nacho|amarillo|derretido|de\s+nachos?|on\s+the\s+chips)|yellow\s+cheese|melted\s+cheese|cheese\s+sauce)\b/.test(
        normInitialRest
      )
    if (!isNachoPlateSku && mentionsNachoOrYellowCheese) {
      const isNegNachoOnly =
        /^\s*(?:sin|no|without|hold)\s+(?:nada\s+de\s+)?(?:nacho\s*cheese|queso\s+(?:nacho|amarillo|derretido|de\s+nachos?)|yellow\s+cheese)\b/.test(
          normInitialRest
        )
      if (isNegNachoOnly) {
        const nativeNoCheeseOpt = scopedRefs.find(
          (r) => toKoreCents(r.option.price) === 0 && /^no\s+cheese$/.test(normalizeKoreText(r.option.name))
        )
        if (nativeNoCheeseOpt) {
          const k = `${nativeNoCheeseOpt.group.guid}|${nativeNoCheeseOpt.option.guid}`
          counts.set(k, { ref: nativeNoCheeseOpt, qty: 1 })
        }
        continue
      }
      const hasSideNachoCue =
        requestedOnTheSide ||
        /\b(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side|side\s+of)\b/.test(normInitialRest)
      const nativeNoCheeseRef = scopedRefs.find(
        (r) => toKoreCents(r.option.price) === 0 && /^no\s+cheese$/.test(normalizeKoreText(r.option.name))
      )
      const dishIncludesJackCheeseByDefault =
        Boolean(nativeNoCheeseRef) ||
        /\b(?:super\s+burritos?|quesadillas?|mulitas?)\b/i.test(`${item.category} ${item.name}`)
      if (dishIncludesJackCheeseByDefault) {
        if (nativeNoCheeseRef) {
          const k = `${nativeNoCheeseRef.group.guid}|${nativeNoCheeseRef.option.guid}`
          counts.set(k, { ref: nativeNoCheeseRef, qty: 1 })
        }
        pushPrepNote(hasSideNachoCue ? 'Nacho Cheese aparte (en vez de Jack)' : 'Nacho Cheese (en vez de Jack)')
        continue
      }
      const paidJackAddonRef = scopedRefs.find(
        (r) => toKoreCents(r.option.price) > 0 && /^(?:jack\s+cheese|cheese|queso)$/.test(normalizeKoreText(r.option.name))
      )
      if (paidJackAddonRef) {
        const k = `${paidJackAddonRef.group.guid}|${paidJackAddonRef.option.guid}`
        const prev = counts.get(k)
        counts.set(k, { ref: paidJackAddonRef, qty: Math.min(25, (prev?.qty || 0) + times) })
        pushPrepNote(hasSideNachoCue ? 'Nacho Cheese aparte (Queso Amarillo)' : 'Nacho Cheese (Queso Amarillo)')
        continue
      }
      pushPrepNote(hasSideNachoCue ? 'Nacho Cheese aparte (Queso Amarillo)' : 'Nacho Cheese (Queso Amarillo)')
      continue
    }

    // "sin salsa roja" / "sin salsa verde" -> nota de exclusión por color (sin chocar con Salsa Verde/Roja ni activar Sin Salsa total)
    if (/^(?:sin|no|without)\s+(?:salsa\s+)?(?:roja|rojo|red)(?:\s+salsa)?$/.test(normRestPlain)) {
      pushPrepNote('Sin Salsa Roja')
      continue
    }
    if (/^(?:sin|no|without)\s+(?:salsa\s+)?(?:verde|green)(?:\s+salsa)?$/.test(normRestPlain)) {
      pushPrepNote('Sin Salsa Verde')
      continue
    }

    // "todo aparte" / "todo separado" / "everything on the side":
    // - En Super Nachos (tickets reales Toast: "Todo Aparte" / "Todo Separado"): ingredientes separados de los chips ($0.00) SIN disparar Con Todo/salsa!
    // - En otros platillos: Con Todo + needsSalsaChoice + nota aparte
    if (
      (requestedOnTheSide && /^(?:todo|con\s+todo|everything|all|condimentos?)$/.test(normRestPlain)) ||
      /^(?:todo\s+(?:aparte|separado)|everything\s+(?:on\s+the\s+side|separate))$/.test(normInitialRest)
    ) {
      if (isNachoPlateSku) {
        pushPrepNote('Todo aparte (ingredientes separados)')
        continue
      }
      conTodo = true
      needsSalsaChoice = true
      const onionsAndCilantroRef = refs.find((r) => /^onions?\s+and\s+cilantro$/.test(normalizeKoreText(r.option.name)))
      if (onionsAndCilantroRef) {
        const key = `${onionsAndCilantroRef.group.guid}|${onionsAndCilantroRef.option.guid}`
        const prev = counts.get(key)
        counts.set(key, { ref: onionsAndCilantroRef, qty: Math.min(25, (prev?.qty || 0) + times) })
      }
      pushPrepNote('Condimentos y salsa aparte')
      continue
    }
    // "Sin tortilla" / "No tortilla" en Tacos (sin grupo Tortillas — tickets reales Toast) -> $0.00 nota cocina
    if (!hasTortillasGroup && /^tacos?$/i.test(item.category.trim()) && /^(?:sin|no|without)\s+tortillas?$/.test(normRestPlain)) {
      pushPrepNote('Sin tortilla')
      continue
    }

    // Estilos de cocción de huevo ($0.00) en platos de desayuno y Egg individual que NO tienen grupo nativo "Huevos Modifiers" en Toast
    const isEggDishWithoutNativeEggGroup =
      (/\b(?:huevos?|egg|breakfast|desayuno)\b/i.test(`${item.category} ${item.name}`) || /^egg$/i.test(item.name.trim())) &&
      !item.modifierGroups.some((g) => /huevos\s+modifiers/i.test(g.name))
    if (isEggDishWithoutNativeEggGroup && !/\b(?:sin|no|without)\s+(?:huevos?|eggs?)\b/.test(normInitialRest)) {
      const eggRewritten = applyPhraseRewrites(normRestPlain)
      let canonicalEggStyle: string | null = null
      if (/^(?:(?:huevos?|eggs?)\s+)?(?:aparte\s+(?:encima|arriba)|encima|arriba|on\s+top)(?:\s+(?:de\s+la\s+(?:asada|carne)|of\s+the\s+(?:asada|meat)|no\s+revuelt[oa]|sin\s+revolver|not\s+scrambled))*$/.test(normRestPlain) || /^(?:no|sin|not)\s+(?:revuelt[oa]s?|revolver|scrambled)$/.test(normRestPlain) || /^(?:huevos?|eggs?)\s+(?:no\s+revuelt[oa]s?|sin\s+revolver|not\s+scrambled)$/.test(normRestPlain)) {
        pushPrepNote('Huevo aparte encima (no revuelto)')
        continue
      }
      if (/^(?:(?:huevos?|eggs?)\s+)?(?:aparte|separad[oa]s?|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side|separate)$/.test(normRestPlain)) {
        pushPrepNote('Huevo aparte (no revuelto)')
        continue
      }
      if (/^(?:huevos?\s+)?scrambled$/.test(eggRewritten)) canonicalEggStyle = 'Scrambled'
      else if (/^(?:huevos?\s+)?sunny\s+side\s+up$/.test(eggRewritten)) canonicalEggStyle = 'Sunny Side Up'
      else if (/^(?:huevos?\s+)?over\s+easy$/.test(eggRewritten)) canonicalEggStyle = 'Over Easy'
      else if (/^(?:huevos?\s+)?medium\s+well$/.test(eggRewritten)) canonicalEggStyle = 'Medium Well'
      else if (/^(?:huevos?\s+)?well\s+done$/.test(eggRewritten)) canonicalEggStyle = 'Well Done'
      else if (/^(?:huevos?\s+)?no\s+yolk$/.test(eggRewritten)) canonicalEggStyle = 'No Yolk'
      if (canonicalEggStyle) {
        pushPrepNote(canonicalEggStyle)
        continue
      }
    }

    // Exclusiones preventivas ($0.00) en platillos salados que de receta base NO traen ese ingrediente ni botón "No <X>" (ej. "No Tomato" en Taco / Taco Plate)
    if (isSavoryDishForLettuce && !requestedOnTheSide) {
      const prevNegMatch = /^(?:sin|no|without)\s+(?:nada\s+de\s+|any\s+)?(tomates?|jitomates?|tomato(?:es)?|mayo|mayonesa|mayonnaise|crema|sour\s*cream|queso|cheese|guacamole|aguacate|avocado)$/.exec(
        normRestPlain
      )
      if (prevNegMatch) {
        const targetToks = koreCanonicalTokens(`no ${prevNegMatch[1]}`)
        const hasNativeNeg = scopedCands.some(
          (c) => c.tokens.includes('no') && targetToks.every((t) => c.tokens.includes(t))
        )
        if (!hasNativeNeg) {
          const w = prevNegMatch[1]
          if (/tomat|jitomat/.test(w)) pushPrepNote('Sin tomate')
          else if (/mayo/.test(w)) pushPrepNote('Sin mayonesa')
          else if (/queso|cheese/.test(w) && /\b(?:quesadillas?|mulitas?|taco\s+plate|platos?|tortas?|sopes?)\b/i.test(`${item.category} ${item.name}`)) {
            pushPrepNote('Sin queso')
          } else if (/crema|cream/.test(w) && /\b(?:super|sopes?)\b/i.test(`${item.category} ${item.name}`)) {
            pushPrepNote('Sin crema')
          } else if (/guac|aguacat|avocad/.test(w) && /\b(?:super|tortas?|platos?)\b/i.test(`${item.category} ${item.name}`)) {
            pushPrepNote('Sin guacamole')
          }
          continue
        }
      }
    }

    // "todo" / "everything" / "preparados" (jerga real de tickets Toast) -> equivalente a "Con Todo"
    if (!requestedOnTheSide && isSavoryDishForLettuce && /^(?:todo|everything|all\s+the\s+way|preparad[oa]s?)$/.test(normRestPlain)) {
      conTodo = true
      needsSalsaChoice = true
      const onionsAndCilantroRef = refs.find((r) => /^onions?\s+and\s+cilantro$/.test(normalizeKoreText(r.option.name)))
      if (onionsAndCilantroRef) {
        const key = `${onionsAndCilantroRef.group.guid}|${onionsAndCilantroRef.option.guid}`
        const prev = counts.get(key)
        counts.set(key, { ref: onionsAndCilantroRef, qty: Math.min(25, (prev?.qty || 0) + times) })
        if (requestedInside) pushPrepNote(`${onionsAndCilantroRef.option.name} adentro`)
      }
      continue
    }

    // En Tacos de carne (y Mulitas/Quesadillas si dicen "aparte"): "frijoles" / "con frijoles" / "frijoles aparte" -> Frijol de la Olla ($0.00)
    const isMeatTacoItem = /^tacos?$/i.test(item.category.trim()) && !/\bvegetarian/i.test(item.name)
    if (
      isSavoryDishForLettuce &&
      (requestedOnTheSide || isMeatTacoItem) &&
      !isRiceBeansDish &&
      !/\b(?:tortas?|sopes?|nachos?)\b/i.test(`${item.category} ${item.name}`) &&
      /^(?:(?:con|with)\s+)?(?:los\s+)?(?:frijol(?:es|itos)?|beans?)$/.test(normRestPlain)
    ) {
      rest = COURTESY_FRIJOL_OLLA_TOKEN
    }

    // "sin nada" / "plain" / "solo carne" / "meat only" pasados en modifiers -> $0.00 nota limpia (jamás invalid_modifiers!)
    if (/^(?:sin\s+nada|plain|nothing|nada)$/.test(normRestPlain)) {
      pushPrepNote('Sin condimentos (plain)')
      continue
    }
    if (/^(?:(?:con|with)\s+)?(?:(?:solo|solamente|pura|puro|nomas|no\s+mas|nada\s+mas)\s+(?:con\s+)?(?:(?:la|the)\s+)?(?:carne|meat)|mas\s+con\s+(?:(?:la|the)\s+)?(?:carne|meat)|all\s+meat|meat\s+only|only\s+meat|just\s+meat)$/.test(normRestPlain)) {
      pushPrepNote('Solo carne')
      continue
    }

    // Ingrediente YA INCLUIDO pedido "aparte / on the side" (sin "extra"/"doble"): $0.00 nota en vez de cobrar Add-On +$1.99! (M3-#3)
    if (requestedOnTheSide && !/\b(?:extra|double|doble)\b/.test(normInitialRest)) {
      const restCanon = koreCanonicalTokens(rest).filter((t) => t !== 'no')
      if (restCanon.length > 0) {
        const includedNoRef = scopedRefs.find((r) => {
          if (toKoreCents(r.option.price) > 0) return false
          const optTokens = koreCanonicalTokens(r.option.name)
          if (!optTokens.includes('no')) return false
          const optBase = optTokens.filter((t) => t !== 'no')
          if (optBase.length === restCanon.length && restCanon.every((t) => optBase.includes(t))) return true
          // Ej. "queso aparte" en Sope -> coincide con "No Cotija Cheese" ($0.00) cuando no pidieron "jack"
          if (restCanon.length === 1 && restCanon[0] === 'cheese' && optBase.includes('cheese') && !optBase.includes('jack')) return true
          return false
        })
        if (includedNoRef) {
          const cleanIncludedLabel = includedNoRef.option.name.replace(/^no\s+/i, '').trim()
          pushSideNote(cleanIncludedLabel)
          continue
        }
        // Respaldo de receta base cuando Toast online no expone botón "No <X>" (ej. Queso aparte en Mulita/Quesadilla, Carne/Arroz/Frijol aparte en Plato/Burrito/Nachos)
        const dishCatName = `${item.category} ${item.name}`
        if (restCanon.length === 1) {
          const tok = restCanon[0]
          if (tok === 'cheese' && /\b(?:quesadillas?|mulitas?|super\s+burritos?|super\s+nachos?|tortas?|sopes?|platos?)\b/i.test(dishCatName)) {
            pushSideNote('Queso')
            continue
          }
          if (tok === 'guacamole' && /\b(?:super\s+burritos?|super\s+quesadillas?|super\s+mulitas?|super\s+nachos?|tortas?|platos?)\b/i.test(dishCatName)) {
            pushSideNote('Guacamole')
            continue
          }
          if (tok === 'sour' && /\b(?:super\s+burritos?|super\s+quesadillas?|super\s+mulitas?|super\s+nachos?|sopes?)\b/i.test(dishCatName)) {
            pushSideNote('Crema')
            continue
          }
          if (tok === 'rice' && /\b(?:burritos?|platos?|taco\s+plate|breakfast)\b/i.test(dishCatName)) {
            pushSideNote('Arroz')
            continue
          }
          if (tok === 'bean' && /\b(?:burritos?|nachos?|platos?|taco\s+plate|breakfast|tortas?|sopes?)\b/i.test(dishCatName)) {
            pushSideNote('Frijoles')
            continue
          }
          if ((tok === 'chips' || tok === 'totopos') && /\bnachos?\b/i.test(dishCatName)) {
            pushSideNote('Totopos')
            continue
          }
          if (
            (tok === 'carne' || tok === 'meat' || Boolean(findBurritoMeatDef(tok))) &&
            isSavoryDishForLettuce
          ) {
            pushSideNote('Carne')
            continue
          }
          if ((tok === 'mayo' || tok === 'lettuce' || tok === 'tomato') && /\b(?:tortas?|platos?)\b/i.test(dishCatName)) {
            pushSideNote(tok === 'mayo' ? 'Mayonesa' : tok === 'lettuce' ? 'Lechuga' : 'Tomate')
            continue
          }
        }
      }
    }

    // "toasted bread" / "pan tostado" en modifiers de Torta -> Pan Dorado
    if (/^(?:toasted\s+bread|pan\s+tostado)$/.test(normRestPlain) && scopedRefs.some((r) => normalizeKoreText(r.option.name) === 'pan dorado')) {
      rest = 'Pan Dorado'
    }
    // Guardia anti-confusión (2026-12-14 sesión 27aebd36): si el cliente pidió explícitamente "sin grasa"/"sin aceite"/"no es dorada" y Gemini envió "Tortilla Dorada", corregir a "Tortilla No Grasa"
    const recentTurnNormForPrep = modOpts?.customerTurnText ? normalizeKoreText(modOpts.customerTurnText) : ''
    const turnExplicitNoOilTortilla =
      Boolean(recentTurnNormForPrep) &&
      /\b(?:sin\s+(?:grasa|aceite)|no\s+(?:grasa|aceite|oil|grease)|no\s+es\s+dorad[ao]|tortilla\s+seca|dry\s+tortilla)\b/.test(recentTurnNormForPrep) &&
      !/\b(?:quiero|con|with)\s+tortillas?\s+(?:bien\s+)?dorad[ao]s?\b/.test(recentTurnNormForPrep)
    if (/^tortillas?\s+(?:bien\s+)?dorad[ao]s?$/.test(normRestPlain) && turnExplicitNoOilTortilla) {
      rest = 'Tortilla No Grasa'
    }
    // Mapeo directo a modificadores oficiales Toast $0.00 In-Store (Tortilla No Grasa, Carne No Grasa, 1 Tortilla, Tortilla A Mano, Carne Picada, En Aluminio, No Plato, Protein Style, No Partir)
    if (
      /\b(?:tortillas?\s+(?:sin|no|without)\s+(?:grasa|aceite|oil|grease|fat)|(?:sin|no|without)\s+(?:grasa|aceite|oil|grease|fat)\s+(?:en\s+)?(?:la\s+|las\s+)?tortillas?|tortillas?\s+secas?|dry\s+tortillas?)\b/.test(normRestPlain) ||
      (/^tacos?$/i.test(item.category.trim()) && /^(?:sin|no|without)\s+(?:grasa|aceite|oil|grease|fat)$/.test(normRestPlain))
    ) {
      rest = 'Tortilla No Grasa'
    } else if (
      /\b(?:(?:carne|meat)\s+(?:sin|no|without)\s+(?:grasa|aceite|oil|grease|fat)|(?:sin|no|without)\s+(?:grasa|aceite|oil|grease|fat)\s+(?:en\s+)?(?:la\s+)?(?:carne|meat)|lean\s+meat)\b/.test(normRestPlain)
    ) {
      rest = 'Carne No Grasa'
    } else if (
      /\b(?:(?:con\s+|with\s+|solo\s+|only\s+)?(?:1|un[ao]?(?:\s+sola)?|sola|one|single)\s+tortillas?|(?:sin|no|without)\s+(?:doble|double)\s+tortillas?)\b/.test(normRestPlain) &&
      !hasTortillasGroup
    ) {
      rest = '1 Tortilla'
    } else if (/\b(?:tortillas?\s+(?:hechas?\s+)?a\s+mano|handmade\s+tortillas?|hand[\s-]*made\s+tortillas?)\b/.test(normRestPlain)) {
      errors.push('No manejamos tortillas hechas a mano en Tacos Gavilan (solo tortilla regular de maíz o harina).')
      continue
    } else if (/\b(?:(?:carne|meat)\s+(?:bien\s+)?picad[ao]|(?:bien\s+)?picad[ao]\s+(?:la\s+)?(?:carne|meat)|finely\s+chopped)\b/.test(normRestPlain)) {
      rest = 'Carne Picada'
    } else if (/\b(?:(?:envuelt[oa]s?\s+)?en\s+(?:papel\s+)?aluminio|(?:wrapped\s+in\s+)?foil)\b/.test(normRestPlain)) {
      rest = 'En Aluminio'
    } else if (/^(?:sin|no|without)\s+plato$/.test(normRestPlain)) {
      rest = 'No Plato'
    } else if (/\b(?:protein\s+style|envuelt[oa]s?\s+en\s+lechuga|lettuce\s+wrap)\b/.test(normRestPlain)) {
      rest = 'Protein Style'
    } else if (/\b(?:(?:no|sin)\s+(?:partir(?:l[ao])?|cortar(?:l[ao])?)|entera|do\s+not\s+cut|don'?t\s+cut|uncut)\b/.test(normRestPlain)) {
      rest = 'No Partir'
    }
    if (
      /^(?:verde\s+y\s+roj[oa]|roj[oa]\s+y\s+verde|green\s+and\s+red|red\s+and\s+green)$/i.test(normRestPlain) ||
      (!hasTortillasGroup && /^(?:de\s+las\s+dos|las\s+dos|ambas|both)$/i.test(normRestPlain))
    ) {
      rest = BOTH_SALSAS_TOKEN
    }
    // Guardia anti-adivinanza de color de salsa (f8fb7e35): si el cliente solo dijo "con salsa"/"con chile"/"con todo" sin especificar color, NO adivinar Salsa Roja/Verde
    const salsaTurnNorm = modOpts?.customerTurnText ? normalizeKoreText(modOpts.customerTurnText) : ''
    if (
      salsaTurnNorm &&
      /^(?:salsa\s+(?:roja|verde)|red\s+salsa|green\s+salsa)$/i.test(normRestPlain) &&
      /\b(?:salsa|salsita|chile|chilito|picante|con\s+todo|with\s+everything)\b/.test(salsaTurnNorm) &&
      !/\b(?:roj[oa]s?|red|colorad[oa]s?|verdes?|green|ambas|las\s+dos|both|misma|same|de\s+las\s+dos)\b/.test(
        salsaTurnNorm
      )
    ) {
      rest = NEEDS_SALSA_CHOICE_TOKEN
    }
    const quickCourtesyTokens = koreCanonicalTokens(rest)
    const isPureCourtesyOverride =
      !quickCourtesyTokens.includes('no') &&
      (quickCourtesyTokens.includes(COURTESY_FRIJOL_OLLA_TOKEN) ||
        quickCourtesyTokens.includes(COURTESY_CEBOLLA_ASADA_TOKEN) ||
        quickCourtesyTokens.includes(CON_TODO_TOKEN) ||
        quickCourtesyTokens.includes(BOTH_SALSAS_TOKEN) ||
        quickCourtesyTokens.includes(NO_SALSA_TOKEN) ||
        quickCourtesyTokens.includes(NEEDS_SALSA_CHOICE_TOKEN))
    const effectiveNormRest = normalizeKoreText(rest)
    const exactRef = scopedRefs.filter((r) => normalizeKoreText(r.option.name) === effectiveNormRest)
    let ref: OptionRef | null =
      !isPureCourtesyOverride && exactRef.length === 1 ? exactRef[0] : null
    if (!ref) {
      const rawTokens = koreCanonicalTokens(rest)
      const isNegated = rawTokens.includes('no')
      const isSinTodo = /\b(?:sin|no|without)\s+todo\b/i.test(normRestPlain)
      let matchedCourtesy = false
      const addRefDirect = (targetRef: OptionRef) => {
        const key = `${targetRef.group.guid}|${targetRef.option.guid}`
        const prev = counts.get(key)
        counts.set(key, { ref: targetRef, qty: Math.min(25, (prev?.qty || 0) + times) })
        if (requestedOnTheSide) pushSideNote(targetRef.option.name)
        if (requestedInside) pushPrepNote(`${targetRef.option.name} adentro`)
        matchedCourtesy = true
      }
      const addCourtesy = (cMod: Omit<KoreOrderModifier, 'quantity'>) => {
        const cRef: OptionRef = {
          group: {
            guid: cMod.groupGuid,
            name: cMod.groupName,
            required: false,
            minSelections: 0,
            maxSelections: 0,
            multiSelect: true,
            options: [{ guid: cMod.guid, name: cMod.name, price: 0 }]
          },
          option: { guid: cMod.guid, name: cMod.name, price: 0 }
        }
        addRefDirect(cRef)
      }
      if (!isNegated && rawTokens.includes(COURTESY_CEBOLLA_ASADA_TOKEN)) {
        addCourtesy(KORE_COURTESY_MODIFIERS.cebolla_asada)
      }
      if (!isNegated && rawTokens.includes(COURTESY_FRIJOL_OLLA_TOKEN)) {
        addCourtesy(KORE_COURTESY_MODIFIERS.frijol_olla)
      }
      if (rawTokens.includes(NO_SALSA_TOKEN)) {
        addCourtesy(KORE_COURTESY_MODIFIERS.no_salsa)
      }
      if (!isNegated && rawTokens.includes(BOTH_SALSAS_TOKEN)) {
        const verdeRef = refs.find((r) => normalizeKoreText(r.option.name) === 'salsa verde')
        const rojaRef = refs.find((r) => normalizeKoreText(r.option.name) === 'salsa roja')
        if (verdeRef) addRefDirect(verdeRef)
        if (rojaRef) addRefDirect(rojaRef)
      }
      let handledConTodoNegation = false
      if (!isSinTodo && rawTokens.includes(CON_TODO_TOKEN)) {
        conTodo = true
        needsSalsaChoice = true
        const onionsAndCilantroRef = refs.find((r) => /^onions?\s+and\s+cilantro$/.test(normalizeKoreText(r.option.name)))
        const conCebollaRef = refs.find((r) => normalizeKoreText(r.option.name) === 'con cebolla')
        const conCilantroRef = refs.find((r) => normalizeKoreText(r.option.name) === 'con cilantro')
        if (isNegated && rawTokens.includes('onion') && rawTokens.includes('cilantro')) {
          addCourtesy(KORE_COURTESY_MODIFIERS.no_onion)
          addCourtesy(KORE_COURTESY_MODIFIERS.no_cilantro)
          handledConTodoNegation = true
        } else if (isNegated && rawTokens.includes('cilantro') && conCebollaRef) {
          addRefDirect(conCebollaRef)
          handledConTodoNegation = true
        } else if (isNegated && rawTokens.includes('onion') && conCilantroRef) {
          addRefDirect(conCilantroRef)
          handledConTodoNegation = true
        } else if (onionsAndCilantroRef) {
          addRefDirect(onionsAndCilantroRef)
        } else {
          addCourtesy(KORE_COURTESY_MODIFIERS.con_todo)
        }
      }
      const hasSpecificSalsaOrPepper =
        rawTokens.includes('verde') ||
        rawTokens.includes('roja') ||
        rawTokens.includes('jalapeno') ||
        rawTokens.includes('pickled') ||
        rawTokens.includes(BOTH_SALSAS_TOKEN) ||
        rawTokens.includes(NO_SALSA_TOKEN)
      const hasGenericChileOrSalsa =
        !hasSpecificSalsaOrPepper &&
        (rawTokens.includes(NEEDS_SALSA_CHOICE_TOKEN) ||
          rawTokens.includes('chile') ||
          rawTokens.includes('chilito') ||
          rawTokens.includes('salsa') ||
          rawTokens.includes('salsita') ||
          rawTokens.includes('picante') ||
          rawTokens.includes('spicy') ||
          (rawTokens.includes('hot') && rawTokens.includes('sauce')))
      if (hasGenericChileOrSalsa) {
        if (isNegated) {
          addCourtesy(KORE_COURTESY_MODIFIERS.no_salsa)
        } else {
          needsSalsaChoice = true
          if (requestedOnTheSide) pushSideNote('Salsa')
          matchedCourtesy = true
        }
      }
      const nativeNoOnionCand = scopedCands.find((c) => c.tokens.includes('no') && c.tokens.includes('onion') && c.tokens.length === 2)
      const nativeNoCilantroCand = scopedCands.find((c) => c.tokens.includes('no') && c.tokens.includes('cilantro') && c.tokens.length === 2)
      const hasNativeNoOnion = Boolean(nativeNoOnionCand) || scopedCands.some((c) => c.tokens.includes('no') && c.tokens.includes('onion'))
      const hasNativeNoCilantro = Boolean(nativeNoCilantroCand) || scopedCands.some((c) => c.tokens.includes('no') && c.tokens.includes('cilantro'))
      let handledNegatedHerb = handledConTodoNegation
      if (!handledConTodoNegation && isNegated && rawTokens.includes('onion')) {
        if (nativeNoOnionCand && rawTokens.includes('cilantro')) {
          addRefDirect(nativeNoOnionCand.value)
          handledNegatedHerb = true
        } else if (!hasNativeNoOnion) {
          addCourtesy(KORE_COURTESY_MODIFIERS.no_onion)
          handledNegatedHerb = true
        }
      }
      if (!handledConTodoNegation && isNegated && rawTokens.includes('cilantro')) {
        if (nativeNoCilantroCand && rawTokens.includes('onion')) {
          addRefDirect(nativeNoCilantroCand.value)
          handledNegatedHerb = true
        } else if (!hasNativeNoCilantro) {
          addCourtesy(KORE_COURTESY_MODIFIERS.no_cilantro)
          handledNegatedHerb = true
        }
      }
      const remainingAfterHerb = rawTokens.filter(
        (t) =>
          t !== CON_TODO_TOKEN &&
          t !== COURTESY_CEBOLLA_ASADA_TOKEN &&
          t !== COURTESY_FRIJOL_OLLA_TOKEN &&
          t !== BOTH_SALSAS_TOKEN &&
          t !== NO_SALSA_TOKEN &&
          t !== NEEDS_SALSA_CHOICE_TOKEN &&
          (!hasGenericChileOrSalsa || !['chile', 'chilito', 'salsa', 'salsita', 'picante', 'spicy', 'hot', 'sauce'].includes(t)) &&
          (!handledNegatedHerb || (t !== 'onion' && t !== 'cilantro')) &&
          (!matchedCourtesy || (!COURTESY_CONTAINER_TOKENS.has(t) && !SOFT_TOKENS.has(t) && !['mucho', 'mucha', 'poco', 'poca', 'poquito', 'poquita'].includes(t)))
      )
      const tokens =
        (handledNegatedHerb || (hasGenericChileOrSalsa && isNegated) || matchedCourtesy) &&
        remainingAfterHerb.every((t) => t === 'no' || t === 'and' || t === 'ni' || t === 'or' || t === 'pero' || t === 'but')
          ? []
          : remainingAfterHerb
      if (tokens.length === 0 || (matchedCourtesy && isNegated && tokens.length === 1 && tokens[0] === 'no')) continue
      if (isNegated && (rawTokens.includes(COURTESY_CEBOLLA_ASADA_TOKEN) || rawTokens.includes(COURTESY_FRIJOL_OLLA_TOKEN))) {
        if (tokens.every((t) => t === 'no' || COURTESY_CONTAINER_TOKENS.has(t))) continue
      }
      // Desambiguar "dorado"/"bien dorada"/"extra crispy" según categoría del platillo (P1-07 + M3-#13)
      let effectiveTokens = tokens
      const strippedIntensifiers = tokens.filter((t) => !['bien', 'muy', 'extra', 'super', 'well'].includes(t))
      if (strippedIntensifiers.length === 1 && (strippedIntensifiers[0] === 'dorada' || strippedIntensifiers[0] === 'crispy')) {
        if (/^sopes?$/i.test(item.category)) effectiveTokens = ['sope', 'dorada']
        else if (/^tortas?$/i.test(item.category)) effectiveTokens = ['pan', 'dorada']
        else if (/\b(?:queso|frijol|vegetarian)\b/i.test(item.name)) effectiveTokens = ['tortilla', 'dorada']
        else effectiveTokens = ['carne', 'dorada']
      }
      // En Super Nachos: "Only Cheese" / "Cheese" (sin "extra"/"jack") confirma queso incluido sin ambigüedad con Jack Cheese/Queso on the chips; "Meat on side" pasa a nota sin chocar con Double Meat
      const isSuperNachosItem = /\bsuper\s+nachos\b/i.test(`${item.category} ${item.name}`)
      if (isSuperNachosItem && requestedOnTheSide && /^(?:meat|carne|asada|pastor|pollo|carnitas|cabeza|lengua|buche|chorizo)$/.test(normRestPlain)) {
        pushPrepNote('Carne aparte')
        continue
      }
      if (isSuperNachosItem && /^(?:only\s+cheese|solo\s+queso|cheese|queso)$/.test(normRestPlain)) {
        pushPrepNote('Solo queso')
        continue
      }
      // 0a) Intención explícita de Carne Extra / Doble / Más Carne ANTES de pickCandidate (evita que "Extra Asada" en los 32 Burritos caiga en Half Asada $0.00 y se borre!)
      if (
        !isNegated &&
        !/\b(?:mitad|half|50\s*50)\b/.test(normInitialRest) &&
        (/^(?:(?:con|with)\s+)?(?:extra|doble|double|add|agregar?|agrega|mas|more)\s+(?:de\s+)?(?:carne\s+asada|al\s+pastor|carne|meat|protein|asada|steak|beef|pastor|adobada|pollo|chicken|cabeza|beef\s+head|lengua|tongue|buche|chorizo|mexican\s+sausage|carnitas|milanesa|breaded\s+steak|jamon|ham|salchichas?|sausage)$/.test(
          normRestPlain
        ) ||
          /^(?:carne\s+asada|al\s+pastor|carne|meat|protein|asada|steak|beef|pastor|adobada|pollo|chicken|cabeza|lengua|tongue|buche|chorizo|carnitas|milanesa)\s+(?:extra|doble|double)$/.test(
            normRestPlain
          ))
      ) {
        const extraMeatRef = scopedRefs.find((r) => /^(?:double|extra|add)\s+(?:meat|carne)$/.test(normalizeKoreText(r.option.name)))
        if (extraMeatRef) {
          ref = extraMeatRef
          const reqExtraMeat = findBurritoMeatDef(normRestPlain)
          const baseBurritoMeat = findBurritoMeatDef(item.name)
          if (reqExtraMeat && baseBurritoMeat && reqExtraMeat.key !== baseBurritoMeat.key) {
            pushPrepNote(`Extra ${reqExtraMeat.display}`)
          }
        }
      }

      // 0b) Cuantificadores suaves ("poquito queso", "light cheese", "poca crema", "light sour cream", "poquito aguacate")
      // y exclusividad ("solo con queso", "solo carne y queso") sobre ingredientes pagados vs incluidos por receta base:
      if (!ref && !isNegated && isSavoryDishForLettuce) {
        const itemIncludesToppingBase = (kind: 'cheese' | 'cream' | 'guac'): boolean => {
          if (kind === 'cheese') {
            if (/\b(?:quesadillas?|mulitas?|tortas?|super\s+burritos?|super\s+nachos?|sopes?|huevos\s+con\s+queso|beans\/?\s*cheese|fri\/?\s*que)\b/i.test(`${item.category} ${item.name}`)) {
              return true
            }
            return scopedRefs.some((r) => toKoreCents(r.option.price) === 0 && /^no\s+(?:cotija\s+|jack\s+)?cheese$/.test(normalizeKoreText(r.option.name)))
          }
          if (kind === 'cream') {
            if (/\b(?:super\s+burritos?|super\s+quesadillas?|super\s+mulitas?|super\s+nachos?)\b/i.test(`${item.category} ${item.name}`)) {
              return true
            }
            return scopedRefs.some((r) => toKoreCents(r.option.price) === 0 && /^no\s+sour\s+cream$/.test(normalizeKoreText(r.option.name)))
          }
          if (/\b(?:super\s+burritos?|super\s+quesadillas?|super\s+mulitas?|super\s+nachos?|tortas?)\b/i.test(`${item.category} ${item.name}`)) {
            return true
          }
          return scopedRefs.some((r) => toKoreCents(r.option.price) === 0 && /^no\s+guacamole$/.test(normalizeKoreText(r.option.name)))
        }

        const findPaidToppingRef = (kind: 'cheese' | 'cream' | 'guac'): OptionRef | undefined => {
          if (kind === 'cheese') {
            return scopedRefs.find(
              (r) => toKoreCents(r.option.price) > 0 && /\b(?:jack\s+cheese|cheese|queso)\b/.test(normalizeKoreText(r.option.name))
            )
          }
          if (kind === 'cream') {
            return scopedRefs.find(
              (r) => toKoreCents(r.option.price) > 0 && /\b(?:sour\s+cream|crema)\b/.test(normalizeKoreText(r.option.name))
            )
          }
          return scopedRefs.find(
            (r) => toKoreCents(r.option.price) > 0 && /\b(?:guacamole|aguacate)\b/.test(normalizeKoreText(r.option.name))
          )
        }

        const softQuantToppingMatch =
          /^(?:(?:con|with|add)\s+)?(?:(?:un\s+)?(?:poquit[oa]|poc[oa]|pizca\s+de)|light|easy|a?\s*little(?:\s+bit(?:\s+of)?)?)\s+(?:de\s+)?(queso(?:\s+jack)?|jack\s+cheese|cheese|crema(?:\s+agria)?|sour\s*cream|guacamole|guac|aguacate|avocado)$/.exec(
            normRestPlain
          )
        if (softQuantToppingMatch) {
          const rawTop = softQuantToppingMatch[1]
          const kind: 'cheese' | 'cream' | 'guac' = /queso|cheese/.test(rawTop)
            ? 'cheese'
            : /crema|cream/.test(rawTop)
              ? 'cream'
              : 'guac'
          const noteLabel = kind === 'cheese' ? 'Poco queso' : kind === 'cream' ? 'Poca crema' : 'Poco guacamole'
          if (itemIncludesToppingBase(kind)) {
            pushPrepNote(requestedOnTheSide ? `${noteLabel} aparte` : noteLabel)
            continue
          }
          const paidRef = findPaidToppingRef(kind)
          if (paidRef) {
            ref = paidRef
            pushPrepNote(noteLabel)
          }
        }

        // "solo con queso" / "only with cheese" / "solo carne y queso" -> en Burrito excluye arroz y frijol + cobra Jack Cheese si no viene incluido
        const soloWithToppingMatch =
          !ref &&
          /^(?:(?:solo|solamente|nomas|nada\s+mas|puro|pura|only|just)\s+(?:(?:con|with)\s+)?(?:(?:carne|meat)\s+(?:y|and|con|with)\s+)?|(?:carne|meat)\s+(?:y|and)\s+)(queso|cheese|crema|sour\s*cream|guacamole|guac|aguacate|avocado)(?:\s+(?:solamente|nomas|only))?$/.exec(
            normRestPlain
          )
        if (soloWithToppingMatch) {
          const rawTop = soloWithToppingMatch[1]
          const kind: 'cheese' | 'cream' | 'guac' = /queso|cheese/.test(rawTop)
            ? 'cheese'
            : /crema|cream/.test(rawTop)
              ? 'cream'
              : 'guac'
          if (/\bburritos?\b/i.test(`${item.category} ${item.name}`)) {
            for (const negOpt of ['no rice', 'no beans']) {
              const nr = scopedRefs.find((r) => normalizeKoreText(r.option.name) === negOpt)
              if (nr) {
                counts.set(`${nr.group.guid}|${nr.option.guid}`, { ref: nr, qty: 1 })
              }
            }
          }
          if (itemIncludesToppingBase(kind)) {
            pushPrepNote(kind === 'cheese' ? 'Solo con queso' : kind === 'cream' ? 'Solo con crema' : 'Solo con guacamole')
            continue
          }
          const paidRef = findPaidToppingRef(kind)
          if (paidRef) {
            ref = paidRef
          }
        }
      }

      if (!ref) {
        const pick = pickCandidate(effectiveTokens, scopedCands, 'option')
        if (pick.match) {
          ref = pick.match
        } else if (pick.ambiguous.length > 0) {
          // Desempatar opciones gratis canónicamente idénticas entre grupos del mismo artículo (ej. Burrito Vegetariano No Rice / No Arroz) a favor del grupo multi-select con mayor maxSelections (P1-02)
          const firstCanon = koreCanonicalTokens(pick.ambiguous[0].value.option.name).sort().join('|')
          const allSameMeaningFree = pick.ambiguous.every(
            (a) =>
              toKoreCents(a.value.option.price) === 0 &&
              koreCanonicalTokens(a.value.option.name).sort().join('|') === firstCanon
          )
          if (allSameMeaningFree) {
            const sortedBest = [...pick.ambiguous].sort((a, b) => {
              const msDiff = Number(b.value.group.multiSelect) - Number(a.value.group.multiSelect)
              if (msDiff !== 0) return msDiff
              return (b.value.group.maxSelections || 99) - (a.value.group.maxSelections || 99)
            })
            ref = sortedBest[0].value
          } else {
            errors.push(`Modifier "${raw}" is ambiguous for ${item.name}: ${pick.ambiguous.map((a) => `${a.value.option.name} (${a.value.group.name})`).join(' / ')}.`)
            continue
          }
        } else {
        // 1b) P0-O11 (Corpus P0-4): Ingredientes base YA INCLUIDOS en la receta (ej. "Beans"/"Mayonesa" en Torta,
        // "Rice"/"Refried Beans" en Burrito/Taco Plate/Taco Vegetariano cuando el cliente pide "plain, nomás carne, queso y frijoles")
        // NO deben rechazar el platillo completo con invalid_modifiers (manteniendo candado de ingresos para Nacho Cheese y extras pagados).
        if (!ref && !/\b(?:extra|doble|double|add|nacho\s+cheese)\b/.test(normInitialRest)) {
          const baseRestCanon = koreCanonicalTokens(rest).filter((t) => t !== 'no' && !SOFT_TOKENS.has(t))
          const isIncludedInBaseRecipe =
            baseRestCanon.length > 0 &&
            (scopedRefs.some((r) => {
              if (toKoreCents(r.option.price) > 0) return false
              const oToks = koreCanonicalTokens(r.option.name)
              if (!oToks.includes('no')) return false
              const oBase = oToks.filter((t) => t !== 'no')
              return baseRestCanon.every((t) => oBase.includes(t)) && !scopedRefs.some((p) => toKoreCents(p.option.price) > 0 && koreCanonicalTokens(p.option.name).every((pt) => baseRestCanon.includes(pt)))
            }) ||
              (/\b(?:burritos?|taco\s+plate|platos?|breakfast)\b/i.test(`${item.category} ${item.name}`) &&
                baseRestCanon.every((t) => ['rice', 'bean'].includes(t))) ||
              (/\btortas?\b/i.test(`${item.category} ${item.name}`) &&
                baseRestCanon.every((t) => ['bean', 'mayo', 'lettuce', 'tomato'].includes(t))) ||
              (/\b(?:quesadillas?|mulitas?|super\s+burritos?|super\s+nachos?|nachos?)\b/i.test(`${item.category} ${item.name}`) &&
                baseRestCanon.every((t) => t === 'cheese')))
          if (isIncludedInBaseRecipe) {
            if (requestedOnTheSide) pushSideNote(raw.trim())
            continue
          }
        }
        // 1c) Chips + Salsa gratis ("Red Salsa" / "Green Salsa" / "Mild Salsa" en Chips -> nota aparte $0.00)
        if (!ref && /^chips$/i.test(normalizeKoreText(item.name)) && /\b(?:salsa|verde|roja|red|green|mild)\b/.test(normRestPlain)) {
          pushPrepNote(raw.trim().slice(0, 80))
          continue
        }
          if (!ref) {
            // 2) Peticiones de cocina SIN costo extra sin botón exacto en Toast -> notas de cocina ($0.00)
            const mentionsUnincludedPaidTopping =
              !isNegated &&
              /\b(?:cheese|queso|sour\s*cream|crema|guac|guacamole|aguacate|avocado|tocino|bacon)\b/.test(normRestPlain)
            const isPaidAddonOrDisallowed =
              /\b(?:tripas?|tripes?)\b/.test(normRestPlain) ||
              (/\b(?:mitad|half)\b/.test(normRestPlain) && Boolean(findBurritoMeatDef(normRestPlain))) ||
              /\b(?:extra|add|doble|double|mas|more|con\s+extra)\s+(?:meat|carne|asada|pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo|milanesa|cheese|queso|guac|guacamole|avocado|aguacate|sour\s*cream|crema|bacon|tocino|egg|huevo|ham|jamon)\b/.test(normRestPlain) ||
              mentionsUnincludedPaidTopping ||
              /\bnacho\s+cheese\b/.test(normRestPlain)
            const hasSavoryOnlyIngredientOnNonSavory =
              !isSavoryDishForLettuce &&
              /\b(?:lechugas?|lettuce|ensaladas?|salads?|veggies?|vegetal(?:es)?|vegetables?|verduras?|cebollas?|onions?|cilantro|salsas?|frijol(?:es)?|beans?|arroz|rice|carnes?|meat|tortillas?|queso|cheese|guacamole|aguacate|avocado|mayo|mayonesa|tomates?|tomato(?:es)?|chiles?|jalapenos?)\b/.test(
                normRestPlain
              )
            const isFreeKitchenPrepRequest =
              !isPaidAddonOrDisallowed &&
              !hasSavoryOnlyIngredientOnNonSavory &&
              (requestedOnTheSide ||
                requestedInside ||
                /\b(?:light|easy|little|poquit[oa]|poc[oa]|menos|liger[oa]|aparte|separad[oa]s?|on\s+(?:the\s+)?side|adentro|inside|solo|only|bien\s+cocinad[oa]s?|well\s+done|tortilla\s+seca|sin\s+grasa|sin\s+aceite|no\s+oil|no\s+grease|sin\s+sal|no\s+salt|poca\s+sal|con\s+sal|bolsitas?\s+de\s+sal|paquetes?\s+de\s+sal|salt\s+packets?|extra\s+salt|servilletas?|napkins?|cubiertos?|utensils?|tenedor(?:es)?|forks?|cucharas?|spoons?|popotes?|straws?|ketchup|catsup|tortilla\s+fria|tortilla\s+suave|soft\s+tortilla|una\s+tortilla|single\s+tortilla|bien\s+picad[ao]|picad[ao]|chopped|para\s+(?:el\s+)?ni[nñ]o|no\s+partir|sin\s+partir|entera|uncut|preparad[oa]s?|unsweetened|sin\s+azucar|no\s+spicy|sin\s+picante|extra\s+(?:beans?|frijol(?:es)?|rice|arroz|mayo|mayonesa|tomates?|jitomates?|tomato(?:es)?|lechugas?|lettuce|cebollas?|onions?|cilantro|salsa|jalape[nñ]os?|chiles?|limon(?:es)?|limes?|repollo|cabbage|verduras?|veggies?)|bean\s+juice|jugo\s+de\s+frijol|caldo\s+de\s+frijol|sin\s+hielo|no\s+ice|poco\s+hielo|light\s+ice|cut\s+in\s+half|partido|dry|wet|wrapped\s+in\s+foil|aluminio|en\s+aluminio|para\s+llevar|to\s+go|en\s+otro\s+plato|bolsas?\s+separadas?|veggies?|verdura|salad|ensalada|mild\s+salsa|everything\s+inside|todo\s+adentro)\b/.test(
                  normRestPlain
                ) ||
                /\b(?:marcar|etiquetar|label|bolsa\s+(?:sep|separada|aparte)|separate\s+bag|todo\s+separado|en\s+plato|poca\s+carne|poco\s+(?:pollo|asada|pastor|mayo|chile|salsa)|poca\s+(?:mayonesa|salsa)|mas\s+(?:verdura|ensalada|lechuga|mayonesa)|extra\s+ensalada)\b/.test(
                  normRestPlain
                ) ||
                /^(?:sal|salt)$/.test(normRestPlain) ||
                /^\d{1,2}(?:\s*(?:y|and|&|\/|\\|-)\s*\d{1,2})+$/.test(raw.trim()))
            if (isFreeKitchenPrepRequest) {
              pushPrepNote(raw.trim().slice(0, 80))
              continue
            }
            // A20: Modificador redundante que repite el propio sabor/proteína/tamaño del SKU (ej. "Medium Horchata" + ["Horchata / Rice water"] o ["Horchata"]) -> no-op
            if (
              !isNegated &&
              !requestedOnTheSide &&
              !/\b(?:extra|doble|double|triple|add|agregar?|agrega|mas|more|mitad|half|50\s*50|no|sin|without|hold|nacho\s+cheese)\b/.test(
                normInitialRest
              )
            ) {
              const itemCanonSet = new Set(koreCanonicalTokens(item.name))
              const isDrinkSku = /drinks?|aguas?/i.test(item.category)
              const redundantIgnoreSet = new Set(['water', 'drink', 'fresca', 'frescas', 'oz', 'cup', 'vaso'])
              const dishHeadOnlySet = new Set([
                'taco', 'burrito', 'torta', 'sope', 'quesadilla', 'mulita', 'plate', 'plato', 'nacho', 'lb', 'meat', 'tray', 'super'
              ])
              const filterModCanon = (s: string) =>
                koreCanonicalTokens(s).filter((t) => !SOFT_TOKENS.has(t) && !(isDrinkSku && redundantIgnoreSet.has(t)))
              const wholeModCanon = filterModCanon(rest)
              const slashParts = raw.includes('/') ? raw.split('/').map((p) => p.trim()).filter(Boolean) : []
              const wholeMatchesSku =
                wholeModCanon.length > 0 &&
                wholeModCanon.some((t) => !dishHeadOnlySet.has(t)) &&
                wholeModCanon.every((t) => itemCanonSet.has(t))
              const slashGlossMatchesSku =
                !wholeMatchesSku &&
                slashParts.length >= 2 &&
                slashParts.some((part) => {
                  const pc = filterModCanon(part)
                  return pc.length > 0 && pc.some((t) => !dishHeadOnlySet.has(t)) && pc.every((t) => itemCanonSet.has(t))
                }) &&
                !isPaidAddonOrDisallowed
              if (wholeMatchesSku || slashGlossMatchesSku) {
                continue
              }
            }
            errors.push(`"${raw}" is not an available option for ${item.name}.`)
            continue
          }
        }
      }
    }
    const key = `${ref.group.guid}|${ref.option.guid}`
    const prev = counts.get(key)
    counts.set(key, { ref, qty: Math.min(25, (prev?.qty || 0) + times) })
    if (requestedOnTheSide) pushSideNote(ref.option.name)
    if (requestedInside) pushPrepNote(`${ref.option.name} adentro`)
  }
  const lineQtyForDedup = Math.max(1, Math.trunc(Number(modOpts?.lineQuantity) || 1))
  const normTurnForDedup = normalizeKoreText(String(modOpts?.customerTurnText || ''))
  const normRawModsJoined = normalizeKoreText(rawList.join(' '))
  const hasExplicitMultiPortionPerUnit = (optNameNorm: string): boolean => {
    const isMeatOpt = /\b(?:meat|carne)\b/.test(optNameNorm)
    if (isMeatOpt) {
      return /\b(?:triple|cuadruple|2x\s+double|doble\s+extra)\b/.test(`${normTurnForDedup} ${normRawModsJoined}`)
    }
    const kw = /cheese|queso/.test(optNameNorm)
      ? '(?:cheese|queso|jack\s+cheese)'
      : /sour\s+cream|crema/.test(optNameNorm)
        ? '(?:sour\s+cream|crema)'
        : /guacamole/.test(optNameNorm)
          ? '(?:guacamole|guac|aguacate|avocado)'
          : optNameNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const turnDoubleRe = new RegExp(`\\b(?:doble|double|triple|extra\\s+extra|2\\s*x)\\s+(?:extra\\s+)?${kw}\\b`, 'i')
    const rawDoubleWordRe = new RegExp(`\\b(?:doble|double|triple|extra\\s+extra)\\s+(?:extra\\s+)?${kw}\\b`, 'i')
    return turnDoubleRe.test(normTurnForDedup) || rawDoubleWordRe.test(normRawModsJoined)
  }

  // v1.4 Guardia granular anti-doble cobro basada en item.recipeMeta?.included (con respaldo seguro por nombre)
  const rmInc = item.recipeMeta?.included
  const itemNameNormForGuard = normalizeKoreText(item.name)
  const isPanTostadoOnly = /^pan\s+tostado$/.test(itemNameNormForGuard)
  const isPanTostadoFriQue = /^pan\s+tostado\s+con\s+fri\s+que$/.test(itemNameNormForGuard)
  const effInc = {
    jackCheese:
      rmInc?.jackCheese ??
      (isPanTostadoFriQue ||
        /\b(?:beans\s+cheese|beans\s+cheese\s+rice|beans\s+rice\s+cheese|super\s+burrito|meat\s+only\s+super\s+burrito|quesadilla|mulita|huevos\s+con\s+queso)\b/i.test(
          itemNameNormForGuard
        )),
    quesoFresco:
      rmInc?.quesoFresco ??
      (!isPanTostadoOnly &&
        !isPanTostadoFriQue &&
        /\b(?:torta|sope\s+queso|burrito\s+vegetariano|taco\s+vegetariano)\b/i.test(itemNameNormForGuard)),
    cotija:
      rmInc?.cotija ??
      /\b(?:sope|plato|taco\s+plate)\b/i.test(itemNameNormForGuard),
    nachoCheese:
      rmInc?.nachoCheese ?? /\bsuper\s+nachos\b/i.test(itemNameNormForGuard),
    guacamole:
      rmInc?.guacamole ??
      (!isPanTostadoOnly &&
        !isPanTostadoFriQue &&
        /\b(?:super\s+(?:burrito|quesadilla|mulita|nachos)|meat\s+only\s+super\s+burrito|burrito\s+vegetariano|taco\s+vegetariano|torta|plato)\b/i.test(
          itemNameNormForGuard
        )),
    sourCream:
      rmInc?.sourCream ??
      /\b(?:super\s+(?:burrito|quesadilla|mulita|nachos)|meat\s+only\s+super\s+burrito|sope)\b/i.test(
        itemNameNormForGuard
      )
  }
  const rawTurnGuard = normalizeKoreText(String(modOpts?.customerTurnText || ''))
  const rawContextGuard = normalizeKoreText(`${modOpts?.customerTurnText || ''} ${rawList.join(' ')}`)
  const hasTurnTextGuard = rawTurnGuard.length > 0
  const explicitExtraCheeseGuard =
    /\b(?:extra|doble|double|more|mas|adicional|additional)\s+(?:jack\s+)?(?:cheese|queso)\b|\b(?:jack\s+)?(?:cheese|queso)\s+(?:extra|doble|double)\b/i.test(
      rawContextGuard
    )
  const explicitJackCheeseRequest =
    /\b(?:jack|monterey|melted|derretido|extra|doble|double|more|mas|add\s+(?:jack\s+)?cheese|agregar\s+(?:queso\s+)?jack|con\s+queso\s+jack)\b/i.test(
      rawTurnGuard
    )
  const explicitExtraGuacGuard =
    /\b(?:extra|doble|double|more|mas|adicional|additional)\s+(?:guac(?:amole)?|aguacate|avocado)\b|\b(?:guac(?:amole)?|aguacate|avocado)\s+(?:extra|doble|double)\b/i.test(
      hasTurnTextGuard ? rawTurnGuard : rawContextGuard
    )
  const explicitExtraCreamGuard =
    /\b(?:extra|doble|double|more|mas|adicional|additional)\s+(?:sour\s*cream|crema)\b|\b(?:sour\s*cream|crema)\s+(?:extra|doble|double)\b/i.test(
      rawContextGuard
    )

  let modifiers: KoreOrderModifier[] = []
  for (const { ref, qty } of counts.values()) {
    const priceCents = toKoreCents(ref.option.price)
    const optNameNorm = normalizeKoreText(ref.option.name)
    if (priceCents > 0 && !ref.group.required && ref.group.minSelections === 0) {
      if (/^(?:extra\s+)?(?:jack\s+cheese|cheese|queso)$/.test(optNameNorm)) {
        if (effInc.jackCheese && !explicitExtraCheeseGuard) {
          continue
        }
        if (
          !effInc.jackCheese &&
          (effInc.quesoFresco || effInc.cotija || effInc.nachoCheese) &&
          ((hasTurnTextGuard && !explicitJackCheeseRequest) ||
            (!hasTurnTextGuard && /\b(?:queso|vegetariano|vegetariana)\b/.test(itemNameNormForGuard) && !explicitExtraCheeseGuard))
        ) {
          continue
        }
      } else if (/^(?:extra\s+)?guacamole$/.test(optNameNorm)) {
        const rawSaysExtraOnNonTaco =
          !hasTurnTextGuard &&
          !/^tacos?$/i.test(item.category.trim()) &&
          explicitExtraGuacGuard
        if (effInc.guacamole && !(hasTurnTextGuard ? explicitExtraGuacGuard : rawSaysExtraOnNonTaco)) {
          continue
        }
      } else if (/^(?:extra\s+)?sour\s*cream$/.test(optNameNorm)) {
        if (effInc.sourCream && !explicitExtraCreamGuard) {
          continue
        }
      }
    }
    let effQty = Math.min(25, qty)
    if (
      lineQtyForDedup > 1 &&
      priceCents > 0 &&
      !ref.group.required &&
      ref.group.minSelections === 0 &&
      effQty === lineQtyForDedup &&
      !hasExplicitMultiPortionPerUnit(optNameNorm)
    ) {
      effQty = 1
    }
    modifiers.push({
      guid: ref.option.guid,
      name: ref.option.name,
      price: centsToDollars(priceCents),
      priceCents,
      groupName: ref.group.name,
      groupGuid: ref.group.guid,
      quantity: effQty
    })
  }
  modifiers = reconcileCondimentModifiers(item, modifiers)
  if (lineHasResolvedSalsaChoice(modifiers)) {
    needsSalsaChoice = false
  }
  return { modifiers, errors, warnings, conTodo, needsSalsaChoice, cafeDeOlla, ...(onTheSideNotes.length ? { onTheSideNotes } : {}) }
}

function reconcileLightPortionVsNoModifiers(
  modifiers: KoreOrderModifier[],
  notes: string | undefined,
  latestCustomerTurn = ''
): { modifiers: KoreOrderModifier[]; notes: string | undefined } {
  let nextMods = modifiers
  let nextNotes = notes
  const normNotes = normalizeKoreText(String(nextNotes || ''))
  const normTurn = normalizeKoreText(latestCustomerTurn)
  const turnExplicitNoRice = /\b(?:sin|no|without|nada\s+de)\s+(?:arroz|rice)\b/.test(normTurn)
  const turnExplicitLightRice = /\b(?:poco|poquito|menos|light|easy|less)\s+(?:de\s+)?(?:arroz|rice)\b/.test(normTurn)
  const noteHasLightRice = /\b(?:poco|poquito|menos|light|easy|less)\s+(?:de\s+)?(?:arroz|rice)\b/.test(normNotes)
  if ((noteHasLightRice || turnExplicitLightRice) && !turnExplicitNoRice) {
    nextMods = nextMods.filter((m) => !/^no\s+rice$/i.test(normalizeKoreText(m.name)))
    if (turnExplicitLightRice && !noteHasLightRice) {
      nextNotes = sanitizeNotes([nextNotes, 'Poco arroz'].filter(Boolean).join(' — '))
    }
  } else if (turnExplicitNoRice && !turnExplicitLightRice && noteHasLightRice && nextNotes) {
    const kept = nextNotes
      .split(/\s*(?:—|;)\s*/)
      .map((s) => s.trim())
      .filter((s) => Boolean(s) && !/^(?:poco|poquito|menos|light|easy|less)\s+(?:de\s+)?(?:arroz|rice)$/i.test(normalizeKoreText(s)))
    nextNotes = kept.length > 0 ? sanitizeNotes(kept.join(' — ')) : undefined
  }
  const turnExplicitNoBeans = /\b(?:sin|no|without|nada\s+de)\s+(?:frijol(?:es)?|beans?)\b/.test(normTurn)
  const turnExplicitLightBeans = /\b(?:pocos?|poquitos?|menos|light|easy|less)\s+(?:de\s+)?(?:frijol(?:es)?|beans?)\b/.test(normTurn)
  const noteHasLightBeans = /\b(?:pocos?|poquitos?|menos|light|easy|less)\s+(?:de\s+)?(?:frijol(?:es)?|beans?)\b/.test(normNotes)
  if ((noteHasLightBeans || turnExplicitLightBeans) && !turnExplicitNoBeans) {
    nextMods = nextMods.filter((m) => !/^no\s+beans?$/i.test(normalizeKoreText(m.name)))
    if (turnExplicitLightBeans && !noteHasLightBeans) {
      nextNotes = sanitizeNotes([nextNotes, 'Pocos frijoles'].filter(Boolean).join(' — '))
    }
  } else if (turnExplicitNoBeans && !turnExplicitLightBeans && noteHasLightBeans && nextNotes) {
    const keptB = nextNotes
      .split(/\s*(?:—|;)\s*/)
      .map((s) => s.trim())
      .filter((s) => Boolean(s) && !/^(?:pocos?|poquitos?|menos|light|easy|less)\s+(?:de\s+)?(?:frijol(?:es)?|beans?)$/i.test(normalizeKoreText(s)))
    nextNotes = keptB.length > 0 ? sanitizeNotes(keptB.join(' — ')) : undefined
  }
  return { modifiers: nextMods, notes: nextNotes }
}

/** Valida min/max/requerido por grupo. Devuelve errores legibles para el modelo. */
function validateGroups(item: KoreMenuItem, modifiers: KoreOrderModifier[]): string[] {
  const errors: string[] = []
  for (const g of item.modifierGroups) {
    const selected = modifiers.filter((m) => m.groupGuid === g.guid)
    const count = selected.reduce((a, m) => a + m.quantity, 0)
    if (!g.multiSelect && selected.some((m) => m.quantity > 1)) {
      errors.push(`${g.name} allows only one choice. ${describeGroup(g)}`)
      continue
    }
    if (count < g.minSelections) {
      const quesoSatisfiedByNoCheese =
        /\bqueso\b/i.test(normalizeKoreText(g.name)) &&
        modifiers.some((m) => /^no\s+(?:nacho\s+)?cheese$/i.test(normalizeKoreText(m.name)))
      if (!quesoSatisfiedByNoCheese) {
        errors.push(`${item.name} needs ${g.name}: ${describeGroupRule(g)} (has ${count}). Options: ${g.options.map(describeOption).join(', ')}.`)
      }
    } else if (g.maxSelections > 0 && count > g.maxSelections) {
      errors.push(`${g.name} allows at most ${g.maxSelections} (got ${count}).`)
    }
  }
  // Contradicciones entre grupos: "No Guacamole" + "Guacamole" (+$1.99) en la misma línea.
  const keyOf = (m: KoreOrderModifier) =>
    koreCanonicalTokens(m.name)
      .filter((t) => t !== 'no')
      .sort()
      .join(' ')
  const negatives = modifiers.filter((m) => koreCanonicalTokens(m.name).includes('no'))
  const positives = modifiers.filter((m) => !koreCanonicalTokens(m.name).includes('no'))
  for (const neg of negatives) {
    const clash = positives.find((p) => keyOf(p) === keyOf(neg))
    if (clash) errors.push(`"${neg.name}" contradicts "${clash.name}" on ${item.name}; ask the customer which one they want.`)
  }
  const hasSinSalsa = modifiers.some((m) => m.guid === KORE_COURTESY_MODIFIERS.no_salsa.guid || /^sin\s+salsa$|^no\s+salsa$/.test(normalizeKoreText(m.name)))
  const positiveSalsa = modifiers.find((m) => /^salsa\s+(?:verde|roja)$/.test(normalizeKoreText(m.name)))
  if (hasSinSalsa && positiveSalsa) {
    errors.push(`"Sin Salsa" contradicts "${positiveSalsa.name}" on ${item.name}; ask the customer which one they want.`)
  }
  return errors
}

/**
 * Regla oficial del dueño (2026-12-13, Nachos Opción A): si Super Nachos/Nachos requiere `Queso Modifiers`
 * y el cliente NO pidió `No Cheese` ni `Queso on the side`, aplica automáticamente `Queso on the chips` ($0.00).
 * Si el cliente pidió `No Cheese`, limpia cualquier `Queso on the chips`/`Queso on the side` para evitar contradicción.
 */
function applyNachoQuesoDefault(item: KoreMenuItem, modifiers: KoreOrderModifier[]): KoreOrderModifier[] {
  const hasNoCheese = modifiers.some((m) => /^no\s+(?:nacho\s+)?cheese$/i.test(normalizeKoreText(m.name)))
  let out: KoreOrderModifier[] = [...modifiers]
  for (const g of item.modifierGroups) {
    if (g.minSelections >= 1 && /\bqueso\b/i.test(normalizeKoreText(g.name))) {
      if (hasNoCheese) {
        out = out.filter((m) => m.groupGuid !== g.guid)
        continue
      }
      const alreadyPicked = out.some((m) => m.groupGuid === g.guid)
      if (!alreadyPicked) {
        const chipsOpt = g.options.find(
          (o) => /queso\s+on\s+the\s+chips/i.test(normalizeKoreText(o.name)) && toKoreCents(o.price) === 0
        )
        if (chipsOpt) {
          out.push({
            guid: chipsOpt.guid,
            name: chipsOpt.name,
            price: 0,
            priceCents: 0,
            groupName: g.name,
            groupGuid: g.guid,
            quantity: 1
          })
        }
      }
    }
  }
  return out
}

function buildProactiveTacoPlateGroupError(
  item: KoreMenuItem,
  modifiers: KoreOrderModifier[],
  opts?: KoreToolOptions
): { message: string; selectedCount: number } | null {
  if (normalizeKoreText(item.name) !== 'taco plate' && !/^taco\s+plates?$/i.test(item.category || '')) {
    return null
  }
  const tacoGroup = item.modifierGroups.find(
    (g) => /\btaco\b/i.test(g.name) && g.minSelections === 3 && g.maxSelections === 3
  )
  if (!tacoGroup) return null
  const selected = modifiers.filter((m) => m.groupGuid === tacoGroup.guid)
  const selectedCount = selected.reduce((a, m) => a + m.quantity, 0)
  if (selectedCount >= 3) return null

  const targetLang = opts?.thirdLanguage
    ? opts.thirdLanguage.nameEn
    : opts?.lang === 'en'
      ? 'English'
      : 'SPANISH (100% ESPAÑOL)'
  const priceLabel = formatKoreUsd(toKoreCents(item.price))

  if (selectedCount === 1 && selected.length === 1) {
    const chosenMeatLabel = selected[0].name.replace(/^taco\s+/i, '').trim() || selected[0].name
    return {
      selectedCount,
      message: `Taco Plate (${priceLabel}) includes 3 tacos with rice and refried beans. Customer selected 1 meat (${chosenMeatLabel}); 2 more tacos need meat. Ask BRIEFLY in ${targetLang} (e.g. "All 3 tacos ${chosenMeatLabel}, or mix the other 2?" / "¿Los 3 tacos de ${chosenMeatLabel} o los combina?") — pass "3x Taco ${chosenMeatLabel}" if all 3 are the same meat!`
    }
  }

  if (selectedCount === 2) {
    const chosenSummary = selected.map((m) => (m.quantity > 1 ? `${m.quantity}x ${m.name}` : m.name)).join(', ')
    return {
      selectedCount,
      message: `Taco Plate (${priceLabel}) includes 3 tacos served with Mexican rice and refried beans (arroz y frijoles). Customer selected 2 of 3 tacos (${chosenSummary}); 1 more taco is needed. Ask immediately in ${targetLang}: state clearly it includes rice and refried beans (arroz y frijoles) if asked, and ask which meat they would like for their 3rd taco (Asada/beef, Pastor/marinated pork, Pollo/chicken, Carnitas, Chorizo, Cabeza, Lengua, Buche, Veggie)!`
    }
  }

  return {
    selectedCount,
    message: `Taco Plate (${priceLabel}) includes 3 tacos served with Mexican rice and refried beans (arroz y frijoles). Ask immediately in ${targetLang}: state clearly that the Taco Plate comes with 3 tacos plus Mexican rice and refried beans (arroz y frijoles), and ask which meat(s) they want for their 3 tacos — all 3 of the same meat or combined (Asada/beef, Pastor/marinated pork, Pollo/chicken, Carnitas, Chorizo, Cabeza, Lengua, Buche, Veggie)!`
  }
}

// ---------------------------------------------------------------------------
// Ticket y resultados para el modelo
// ---------------------------------------------------------------------------

function modifierLabel(m: KoreOrderModifier): string {
  const qty = m.quantity > 1 ? `${m.quantity}x ` : ''
  const price = m.priceCents !== 0 ? ` ${m.priceCents > 0 ? '+' : ''}${formatKoreUsd(m.priceCents * m.quantity)}` : ''
  return `${qty}${m.name}${price}`
}

/** Línea legible del ticket: `L1: 2 x Taco Asada [Onions & Cilantro] - $4.58`. */
export function formatKoreTicketLine(line: KoreOrderLine): string {
  const l = recomputeLine(line)
  const mods = l.modifiers.length ? ` [${l.modifiers.map(modifierLabel).join(', ')}]` : ''
  const note = l.notes ? ` (note: ${l.notes})` : ''
  return `${l.lineId}: ${l.quantity} x ${l.name}${mods}${note} - ${formatKoreUsd(l.lineTotalCents)}`
}

function joinNaturalList(items: string[], lang: 'es' | 'en', conjOverride?: string): string {
  const clean = items.map((s) => s.trim()).filter(Boolean)
  if (clean.length === 0) return ''
  if (clean.length === 1) return clean[0]
  if (lang === 'en') {
    const conj = conjOverride || 'and'
    if (clean.length === 2) return `${clean[0]} ${conj} ${clean[1]}`
    return `${clean.slice(0, -1).join(', ')}, ${conj} ${clean[clean.length - 1]}`
  }
  const last = clean[clean.length - 1]
  const defaultEsConj = /^(?:i|hi(?![aeo]))/i.test(last) ? 'e' : 'y'
  const conj = conjOverride || defaultEsConj
  return `${clean.slice(0, -1).join(', ')} ${conj} ${last}`
}

function localizeMeatPhraseEs(rawMeat: string): string {
  const norm = normalizeKoreText(rawMeat)
  if (norm === 'pastor') return 'al pastor'
  if (norm === 'asada') return 'de asada'
  if (norm === 'pollo') return 'de pollo'
  if (norm === 'cabeza') return 'de cabeza'
  if (norm === 'lengua') return 'de lengua'
  if (norm === 'buche') return 'de buche'
  if (norm === 'chorizo') return 'de chorizo'
  if (norm === 'carnitas') return 'de carnitas'
  if (norm === 'milanesa') return 'de milanesa'
  if (norm === 'cubana') return 'cubana'
  if (norm === 'queso' || norm === 'cheese') return 'de queso'
  if (norm === 'vegetarian' || norm === 'vegetariano') return 'vegetariano'
  if (/(?:beans.*cheese.*rice|beans.*rice.*cheese)/i.test(rawMeat)) return 'de frijol, arroz y queso'
  if (/beans.*cheese/i.test(rawMeat)) return 'de frijol con queso'
  if (/rice.*beans|beans.*rice/i.test(rawMeat)) return 'de arroz y frijol'
  if (/^no\s+carne$/i.test(norm)) return 'sin carne'
  if (/^de\s+/i.test(rawMeat.trim())) return rawMeat.trim().toLowerCase()
  return `de ${rawMeat.toLowerCase()}`
}

function localizeMeatWordEn(rawMeat: string): string {
  const norm = normalizeKoreText(rawMeat)
  if (norm === 'pollo') return 'chicken'
  if (norm === 'pastor') return 'al pastor'
  if (norm === 'jamon') return 'ham'
  if (norm === 'salchicha') return 'sausage'
  if (norm === 'queso') return 'cheese'
  if (norm === 'vegetariano') return 'veggie'
  if (norm === 'no carne') return 'meatless'
  if (/(?:beans.*cheese.*rice|beans.*rice.*cheese)/i.test(rawMeat)) return 'beans, rice, and cheese'
  if (/beans.*cheese/i.test(rawMeat)) return 'bean and cheese'
  if (/rice.*beans|beans.*rice/i.test(rawMeat)) return 'rice and beans'
  return rawMeat.toLowerCase().replace(/\s*\/\s*/g, ' and ')
}

const SPOKEN_HALF_MEAT_ATOM_SRC =
  '(?:carne\\s+asada|asada|steak|(?:al\\s+)?pastor|adobad[oa]|pollo|chicken|chorizo|cabeza|lengua|tongue|buche|carnitas|jam[oó]n|ham|salchicha|sausage)'

const NATURAL_HALF_MEAT_NOTE_PAIR_RE = new RegExp(
  `\\b(?:(?:mitad|half)\\s+(?:de\\s+)?(${SPOKEN_HALF_MEAT_ATOM_SRC})\\s*(?:\\/|,|\\by\\b|\\band\\b|\\bcon\\b|&|-)\\s*(?:(?:mitad|half)\\s+(?:de\\s+)?)?(${SPOKEN_HALF_MEAT_ATOM_SRC})(?:\\s+(?:mitad\\s+y\\s+mitad|half\\s+and\\s+half|50\\s*\\/\\s*50))?|(${SPOKEN_HALF_MEAT_ATOM_SRC})\\s+(?:y|and|\\/)\\s+(${SPOKEN_HALF_MEAT_ATOM_SRC})\\s+(?:mitad\\s+y\\s+mitad|half\\s+and\\s+half|50\\s*\\/\\s*50))\\b`,
  'i'
)

const STRIP_SPOKEN_HALF_MEAT_NOTES_RE = new RegExp(
  `\\b(?:MITAD\\s+[A-ZÁÉÍÓÚÑ]+\\s*\\/\\s*MITAD\\s+[A-ZÁÉÍÓÚÑ]+|(?:mitad|half)\\s+(?:de\\s+)?${SPOKEN_HALF_MEAT_ATOM_SRC}\\s*(?:\\/|,|\\by\\b|\\band\\b|\\bcon\\b|&|-)\\s*(?:(?:mitad|half)\\s+(?:de\\s+)?)?${SPOKEN_HALF_MEAT_ATOM_SRC}(?:\\s+(?:mitad\\s+y\\s+mitad|half\\s+and\\s+half|50\\s*\\/\\s*50))?|${SPOKEN_HALF_MEAT_ATOM_SRC}\\s+(?:y|and|\\/)\\s+${SPOKEN_HALF_MEAT_ATOM_SRC}\\s+(?:mitad\\s+y\\s+mitad|half\\s+and\\s+half|50\\s*\\/\\s*50))\\b`,
  'gi'
)

function canonicalizeSpokenHalfMeatToken(raw: string): string {
  const n = normalizeKoreText(raw)
  if (/asada|steak/.test(n)) return 'asada'
  if (/pastor|adobad/.test(n)) return 'pastor'
  if (/pollo|chicken/.test(n)) return 'pollo'
  if (/chorizo/.test(n)) return 'chorizo'
  if (/cabeza/.test(n)) return 'cabeza'
  if (/lengua|tongue/.test(n)) return 'lengua'
  if (/buche/.test(n)) return 'buche'
  if (/carnitas/.test(n)) return 'carnitas'
  if (/jamon|ham/.test(n)) return 'jamon'
  if (/salchicha|sausage/.test(n)) return 'salchicha'
  return n
}

function extractSpokenHalfPairFromLine(line: KoreOrderLine): [string, string] | null {
  const rawName = line.name.trim()
  if (!/burrito|plato|quesadilla|mulita|nachos|torta/i.test(rawName)) return null
  const noteStr = String(line.notes || '')
  const slashMatch = /\bMITAD\s+([A-ZÁÉÍÓÚÑ]+)\s*\/\s*MITAD\s+([A-ZÁÉÍÓÚÑ]+)\b/i.exec(noteStr)
  if (slashMatch) {
    return [canonicalizeSpokenHalfMeatToken(slashMatch[1]), canonicalizeSpokenHalfMeatToken(slashMatch[2])]
  }
  const natMatch = NATURAL_HALF_MEAT_NOTE_PAIR_RE.exec(noteStr)
  if (natMatch) {
    const a = natMatch[1] || natMatch[3] || ''
    const b = natMatch[2] || natMatch[4] || ''
    if (a && b) return [canonicalizeSpokenHalfMeatToken(a), canonicalizeSpokenHalfMeatToken(b)]
  }
  const halfMod = (line.modifiers || []).find((m) =>
    /^half\s+(?:asada|pastor|pollo|chorizo|cabeza|lengua|buche|carnitas|jamon|salchicha)$/i.test(normalizeKoreText(m.name))
  )
  const baseMeatMatch = /\b(Asada|Pastor|Pollo|Chorizo|Cabeza|Lengua|Buche|Carnitas|Jamon|Salchicha)\b/i.exec(rawName)
  if (halfMod && baseMeatMatch) {
    const m1 = canonicalizeSpokenHalfMeatToken(baseMeatMatch[1])
    const m2 = canonicalizeSpokenHalfMeatToken(halfMod.name.replace(/^half\s+/i, ''))
    if (m1 && m2 && m1 !== m2) return [m1, m2]
  }
  return null
}

const SPANISH_FEM_DISH_LINE_RE = /\b(?:quesadillas?|mulitas?|tortas?|cajas?|orden(?:es)?|botell(?:a|ita)s?|charolas?|porci[oó]n(?:es)?)\b/i
const SPANISH_MASC_DRINK_LINE_RE = /\b(?:tamarindos?|refrescos?|caf[eé]s?|iced\s*teas?|tes?|jugos?|champurrados?)\b/i
const SPANISH_FEM_DRINK_LINE_RE =
  /horchata|jamaica|pina|piña|limonada|lemonade|coca|coke|sprite|fanta|sangr[ií]a|soda|agua|bebida|botella/i

function qtyEs(qty: number, kind: 'f' | 'm' | 'agua'): string {
  if (qty > 1) return String(qty)
  if (kind === 'f') return 'una'
  if (kind === 'agua') return 'un'
  return String(qty)
}

function buildSpokenBaseItemName(line: KoreOrderLine, lang: 'es' | 'en'): string {
  const qty = Math.max(1, Math.trunc(Number(line.quantity) || 1))
  const plural = qty > 1
  const rawName = line.name.trim()
  const normName = normalizeKoreText(rawName)
  const noteStr = String(line.notes || '')

  // Mitad y mitad en burritos, platos, quesadillas, mulitas, super nachos y tortas (v1.6.38 #69: cero duplicación):
  const spokenHalfPair = extractSpokenHalfPairFromLine(line)
  if (spokenHalfPair) {
    const [m1, m2] = spokenHalfPair
    const isSuper = /^super\b|\bsuper\s+(?:burrito|quesadilla|mulita|nachos)\b/i.test(rawName)
    const isMeatOnly = /^meat\s+only\b/i.test(rawName)
    if (/burrito\s+huevos/i.test(rawName)) {
      const m1Es = m1 === 'jamon' ? 'jamón' : m1
      const m2Es = m2 === 'jamon' ? 'jamón' : m2
      if (lang === 'en') {
        return `${qty} half ${localizeMeatWordEn(m1)} and half ${localizeMeatWordEn(m2)} breakfast ${plural ? 'burritos' : 'burrito'}`
      }
      const nounEs = plural ? 'burritos de huevo' : 'burrito de huevo'
      return `${qty} ${nounEs} mitad ${m1Es} y mitad ${m2Es}`
    }
    if (/burrito/i.test(rawName)) {
      if (lang === 'en') {
        const tier = isSuper ? 'super' : 'regular'
        const mo = isMeatOnly ? ' meat-only' : ''
        return `${qty} ${tier}${mo} half ${localizeMeatWordEn(m1)} and half ${localizeMeatWordEn(m2)} ${plural ? 'burritos' : 'burrito'}`
      }
      const noun = isSuper ? (plural ? 'super burritos' : 'super burrito') : plural ? 'burritos regulares' : 'burrito regular'
      const moEs = isMeatOnly ? ' de pura carne' : ''
      return `${qty} ${noun}${moEs} mitad ${m1} y mitad ${m2}`
    }
    if (/nachos/i.test(rawName)) {
      return lang === 'en'
        ? `${qty} half ${localizeMeatWordEn(m1)} and half ${localizeMeatWordEn(m2)} super nachos`
        : `${qty} super nachos mitad ${m1} y mitad ${m2}`
    }
    const famHit = /(quesadilla|mulita|plato|torta)/i.exec(rawName)
    if (famHit) {
      const fam = famHit[1].toLowerCase()
      if (lang === 'en') {
        const tier = fam === 'quesadilla' || fam === 'mulita' ? (isSuper ? 'super ' : 'regular ') : ''
        const famEn = fam === 'plato' ? (plural ? 'plates' : 'plate') : plural ? `${fam}s` : fam
        return `${qty} ${tier}half ${localizeMeatWordEn(m1)} and half ${localizeMeatWordEn(m2)} ${famEn}`
      }
      const famEs =
        fam === 'quesadilla' || fam === 'mulita'
          ? isSuper
            ? plural
              ? `super ${fam}s`
              : `super ${fam}`
            : plural
              ? `${fam}s regulares`
              : `${fam} regular`
          : plural
            ? `${fam}s`
            : fam
      const isFemFam = fam === 'quesadilla' || fam === 'mulita' || fam === 'torta'
      return `${lang === 'es' ? qtyEs(qty, isFemFam ? 'f' : 'm') : qty} ${famEs} mitad ${m1} y mitad ${m2}`
    }
  }

  if (/^burrito\s+huevos\s+con\s+asada$/.test(normName) && /\bCAMBIAR\s+ASADA\s+POR\s+POLLO\b/i.test(noteStr)) {
    return lang === 'en'
      ? `${qty} chicken breakfast ${plural ? 'burritos' : 'burrito'}`
      : `${qty} ${plural ? 'burritos de huevo' : 'burrito de huevo'} con pollo`
  }
  if (normName === 'cafe de olla') {
    return lang === 'en'
      ? `${qty} 16 oz ${plural ? 'cups of café de olla' : 'café de olla'}`
      : `${qty} ${plural ? 'cafés de olla' : 'café de olla'} de 16 onzas`
  }
  if (normName === 'olla cafe de olla') {
    return lang === 'en'
      ? `${qty} 96 oz café de olla ${plural ? 'boxes' : 'to-go box'}`
      : `${qtyEs(qty, 'f')} ${plural ? 'cajas' : 'caja'} de café de olla de 96 onzas`
  }
  if (normName === 'coffee') {
    const isOlla = /\bcaf[eé]\s+de\s+(?:la\s+)?olla\b/i.test(noteStr)
    if (lang === 'en') {
      return isOlla
        ? `${qty} ${plural ? 'cups of café de olla' : 'café de olla'}`
        : `${qty} regular ${plural ? 'coffees' : 'coffee'}`
    }
    return isOlla ? `${qty} ${plural ? 'cafés de olla' : 'café de olla'}` : `${qty} ${plural ? 'cafés regulares' : 'café regular'}`
  }

  if (normName === 'champurrado') {
    return lang === 'en'
      ? `${qty} 16 oz ${plural ? 'champurrados' : 'champurrado'}`
      : `${qty} ${plural ? 'champurrados' : 'champurrado'} de 16 onzas`
  }
  if (/champurrado/i.test(rawName) && /box|96/i.test(rawName)) {
    return lang === 'en'
      ? `${qty} 96 oz champurrado ${plural ? 'boxes' : 'to-go box'}`
      : `${qtyEs(qty, 'f')} ${plural ? 'cajas' : 'caja'} de champurrado de 96 onzas`
  }

  if (line.itemGuid === 'courtesy:item:cebolla_asada' || /^cebolla\s+asada\s*\(cortes[ií]a\)$/i.test(rawName)) {
    const nNorm = normalizeKoreText(line.notes || '')
    if (/solo\s+jalapenos?\s+asados?/.test(nNorm)) {
      return lang === 'en'
        ? plural ? `${qty} sides of grilled jalapeños only, no onions` : 'grilled jalapeños only, no onions'
        : plural ? `${qty} porciones de solo jalapeños asados, sin cebolla` : 'solo jalapeños asados, sin cebolla'
    }
    if (/solo\s+cebolla\s+asada/.test(nNorm)) {
      return lang === 'en'
        ? plural ? `${qty} sides of grilled onions only, no jalapeños` : 'grilled onions only, no jalapeños'
        : plural ? `${qty} porciones de solo cebolla asada, sin jalapeños` : 'solo cebolla asada, sin jalapeños'
    }
    if (/jalapeno\s+asado\s+separado/.test(nNorm)) {
      return lang === 'en'
        ? plural ? `${qty} sides of grilled onions with grilled jalapeños separated` : 'grilled onions with grilled jalapeños separated'
        : plural ? `${qty} porciones de cebolla asada con jalapeño asado separado` : 'cebolla asada con jalapeño asado separado'
    }
    return lang === 'en'
      ? plural ? `${qty} sides of grilled onions` : 'grilled onions'
      : plural ? `${qty} porciones de cebolla asada` : 'cebolla asada'
  }
  if (line.itemGuid === 'courtesy:item:frijol_de_la_olla' || /^frijol\s+de\s+la\s+olla\s*\(cortes[ií]a\)$/i.test(rawName)) {
    return lang === 'en'
      ? plural ? `${qty} cups of whole pot beans` : 'whole pot beans'
      : plural ? `${qty} vasitos de frijol de la olla` : 'frijol de la olla'
  }
  if (line.itemGuid === 'courtesy:item:salsa_verde' || /^salsa\s+verde\s*\(cortes[ií]a\)$/i.test(rawName)) {
    return lang === 'en'
      ? plural ? `${qty} sides of green salsa` : 'green salsa'
      : plural ? `${qty} porciones de salsa verde` : 'salsa verde'
  }
  if (line.itemGuid === 'courtesy:item:salsa_roja' || /^salsa\s+roja\s*\(cortes[ií]a\)$/i.test(rawName)) {
    return lang === 'en'
      ? plural ? `${qty} sides of red salsa` : 'red salsa'
      : plural ? `${qty} porciones de salsa roja` : 'salsa roja'
  }
  if (line.itemGuid === 'courtesy:item:onions_cilantro' || /^onions?\s*&\s*cilantro\s*\(cortes[ií]a\)$/i.test(rawName)) {
    const ocNoteNorm = normalizeKoreText(line.notes || '')
    if (/\bsolo\s+cilantro\b/.test(ocNoteNorm) && !/\bsolo\s+cebollas?\b/.test(ocNoteNorm)) {
      return lang === 'en'
        ? plural ? `${qty} sides of cilantro only` : 'cilantro only'
        : plural ? `${qty} porciones de solo cilantro` : 'solo cilantro'
    }
    if (/\bsolo\s+cebollas?\b/.test(ocNoteNorm) && !/\bsolo\s+cilantro\b/.test(ocNoteNorm)) {
      return lang === 'en'
        ? plural ? `${qty} sides of onions only` : 'onions only'
        : plural ? `${qty} porciones de solo cebolla` : 'solo cebolla'
    }
    return lang === 'en'
      ? plural ? `${qty} sides of onions and cilantro` : 'onions and cilantro'
      : plural ? `${qty} porciones de cebolla y cilantro` : 'cebolla y cilantro'
  }
  if (line.itemGuid === 'courtesy:item:limes' || /^limes?\s*\(cortes[ií]a\)$/i.test(rawName)) {
    return lang === 'en'
      ? plural ? `${qty} sides of limes` : 'limes'
      : plural ? `${qty} porciones de limones` : 'limones'
  }
  if (line.itemGuid === 'courtesy:item:jalapenos' || /^pickled\s+jalape[nñ]os?\s*\(cortes[ií]a\)$/i.test(rawName)) {
    return lang === 'en'
      ? plural ? `${qty} sides of pickled jalapeños` : 'pickled jalapeños'
      : plural ? `${qty} porciones de jalapeños en vinagre` : 'jalapeños en vinagre'
  }
  if (line.itemGuid === 'courtesy:item:water_cup' || /^water\s+cup\s*\(cortes[ií]a\)$/i.test(rawName)) {
    return lang === 'en'
      ? `${qty} ${plural ? 'water cups' : 'water cup'}`
      : `${qty} ${plural ? 'vasos de agua' : 'vaso de agua'}`
  }
  if (line.itemGuid === 'courtesy:item:ice_cup' || /^ice\s+cup\s*\(cortes[ií]a\)$/i.test(rawName)) {
    return lang === 'en'
      ? `${qty} ${plural ? 'ice cups' : 'ice cup'}`
      : `${qty} ${plural ? 'vasos de hielo' : 'vaso de hielo'}`
  }
  if (line.itemGuid === 'courtesy:item:water_bottle' || /^courtesy\s+water\s+bottle\s*\(cortes[ií]a\)$/i.test(rawName)) {
    return lang === 'en'
      ? `${qty} ${plural ? 'water bottles' : 'water bottle'}`
      : `${qtyEs(qty, 'f')} ${plural ? 'botellitas de agua' : 'botellita de agua'}`
  }
  if (line.itemGuid === 'courtesy:item:lechuga' || /^lechuga(?:\s+aparte)?\s*\(cortes[ií]a\)$/i.test(rawName)) {
    return lang === 'en'
      ? plural
        ? `${qty} sides of lettuce`
        : 'lettuce on the side'
      : plural
        ? `${qty} porciones de lechuga aparte`
        : 'lechuga aparte'
  }
  if (normName === 'egg') {
    return lang === 'en' ? `${qty} ${plural ? 'eggs' : 'egg'}` : `${qty} ${plural ? 'huevos' : 'huevo'}`
  }

  if (normName === 'taco plate') {
    const tacoMods = (line.modifiers || []).filter((m) => /\btaco\b/i.test(m.groupName) && /^taco\s+/i.test(m.name))
    if (tacoMods.length === 1 && tacoMods[0].quantity === 3) {
      const meatRaw = tacoMods[0].name.replace(/^taco\s+/i, '').trim()
      return lang === 'en'
        ? `${qty} 3-taco ${plural ? 'plates' : 'plate'} (${localizeMeatWordEn(meatRaw)})`
        : `${qty} ${plural ? 'platos' : 'plato'} de 3 tacos ${localizeMeatPhraseEs(meatRaw)}`
    }
    if (tacoMods.length > 0) {
      const subParts = tacoMods.map((tm) => {
        const meatRaw = tm.name.replace(/^taco\s+/i, '').trim()
        return lang === 'en' ? `${tm.quantity} ${localizeMeatWordEn(meatRaw)}` : `${tm.quantity} ${localizeMeatPhraseEs(meatRaw)}`
      })
      return lang === 'en'
        ? `${qty} 3-taco ${plural ? 'plates' : 'plate'} (${joinNaturalList(subParts, 'en')})`
        : `${qty} ${plural ? 'platos' : 'plato'} de 3 tacos (${joinNaturalList(subParts, 'es')})`
    }
    return lang === 'en' ? `${qty} 3-taco ${plural ? 'plates' : 'plate'}` : `${qty} ${plural ? 'platos' : 'plato'} de 3 tacos`
  }

  const tacoMatch = /^taco\s+(.+)$/i.exec(rawName)
  if (tacoMatch) {
    const meat = tacoMatch[1].trim()
    return lang === 'en'
      ? `${qty} ${localizeMeatWordEn(meat)} ${plural ? 'tacos' : 'taco'}`
      : `${qty} ${plural ? 'tacos' : 'taco'} ${localizeMeatPhraseEs(meat)}`
  }

  const meatOnlySuperMatch = /^meat\s+only\s+super\s+burrito\s+(.+)$/i.exec(rawName)
  if (meatOnlySuperMatch) {
    const meat = meatOnlySuperMatch[1].trim()
    return lang === 'en'
      ? `${qty} super meat-only ${localizeMeatWordEn(meat)} ${plural ? 'burritos' : 'burrito'}`
      : `${qty} ${plural ? 'super burritos' : 'super burrito'} de pura carne ${localizeMeatPhraseEs(meat).replace(/^de\s+/i, '')}`
  }

  const meatOnlyRegMatch = /^meat\s+only\s+burrito\s+(.+)$/i.exec(rawName)
  if (meatOnlyRegMatch) {
    const meat = meatOnlyRegMatch[1].trim()
    return lang === 'en'
      ? `${qty} regular meat-only ${localizeMeatWordEn(meat)} ${plural ? 'burritos' : 'burrito'}`
      : `${qty} ${plural ? 'burritos regulares' : 'burrito regular'} de pura carne ${localizeMeatPhraseEs(meat).replace(/^de\s+/i, '')}`
  }

  const superFamilyMatch = /^super\s+(burrito|quesadilla|mulita)\s+(.+)$/i.exec(rawName)
  if (superFamilyMatch) {
    const fam = superFamilyMatch[1].toLowerCase()
    const meat = superFamilyMatch[2].trim()
    if (lang === 'en') {
      return `${qty} super ${localizeMeatWordEn(meat)} ${plural ? `${fam}s` : fam}`
    }
    const famEs = plural ? `super ${fam}s` : `super ${fam}`
    const isFemSuper = fam === 'quesadilla' || fam === 'mulita'
    return `${qtyEs(qty, isFemSuper ? 'f' : 'm')} ${famEs} ${localizeMeatPhraseEs(meat)}`
  }

  const regFamilyMatch = /^(burrito|quesadilla|mulita)\s+(.+)$/i.exec(rawName)
  if (regFamilyMatch) {
    const fam = regFamilyMatch[1].toLowerCase()
    const meat = regFamilyMatch[2].trim()
    const isCheeseOnly = /^(?:queso|cheese)$/i.test(meat)
    if (fam === 'burrito' && normName === 'burrito rice beans') {
      const hasNoRice = (line.modifiers || []).some((m) => /^no\s+rice$/i.test(normalizeKoreText(m.name)))
      const hasNoBeans = (line.modifiers || []).some((m) => /^no\s+beans$/i.test(normalizeKoreText(m.name)))
      if (hasNoRice && !hasNoBeans) {
        return lang === 'en'
          ? `${qty} bean-only ${plural ? 'burritos' : 'burrito'}`
          : `${qty} ${plural ? 'burritos' : 'burrito'} de solo frijol`
      }
      if (hasNoBeans && !hasNoRice) {
        return lang === 'en'
          ? `${qty} rice-only ${plural ? 'burritos' : 'burrito'}`
          : `${qty} ${plural ? 'burritos' : 'burrito'} de solo arroz`
      }
      return lang === 'en'
        ? `${qty} rice and beans ${plural ? 'burritos' : 'burrito'}`
        : `${qty} ${plural ? 'burritos' : 'burrito'} de arroz y frijol`
    }
    if (fam === 'burrito' && normName === 'burrito beans cheese') {
      return lang === 'en'
        ? `${qty} bean and cheese ${plural ? 'burritos' : 'burrito'}`
        : `${qty} ${plural ? 'burritos' : 'burrito'} de frijol con queso`
    }
    if (lang === 'en') {
      return isCheeseOnly
        ? `${qty} cheese ${plural ? `${fam}s` : fam}`
        : `${qty} regular ${localizeMeatWordEn(meat)} ${plural ? `${fam}s` : fam}`
    }
    const isFemReg = fam === 'quesadilla' || fam === 'mulita'
    if (isCheeseOnly) {
      return `${qtyEs(qty, isFemReg ? 'f' : 'm')} ${plural ? `${fam}s` : fam} de queso`
    }
    const regAdj = fam === 'burrito' ? (plural ? 'regulares' : 'regular') : plural ? 'regulares' : 'regular'
    return `${qtyEs(qty, isFemReg ? 'f' : 'm')} ${plural ? `${fam}s` : fam} ${regAdj} ${localizeMeatPhraseEs(meat)}`
  }

  const tortaSopePlatoMatch = /^(torta|sope|plato)\s+(.+)$/i.exec(rawName)
  if (tortaSopePlatoMatch) {
    const fam = tortaSopePlatoMatch[1].toLowerCase()
    const meat = tortaSopePlatoMatch[2].trim()
    if (lang === 'en') {
      if (/^cubana$/i.test(meat) && fam === 'torta') return `${qty} ${plural ? 'Tortas Cubanas' : 'Torta Cubana'}`
      const famEn = fam === 'plato' ? (plural ? 'plates' : 'plate') : plural ? `${fam}s` : fam
      return `${qty} ${localizeMeatWordEn(meat)} ${famEn}`
    }
    const meatEs = fam === 'torta' && /^vegetarian/i.test(meat) ? 'vegetariana' : localizeMeatPhraseEs(meat)
    return `${qtyEs(qty, fam === 'torta' ? 'f' : 'm')} ${plural ? `${fam}s` : fam} ${meatEs}`
  }

  const superNachosMatch = /^super\s+nachos\s+(.+)$/i.exec(rawName)
  if (superNachosMatch) {
    const meat = superNachosMatch[1].trim()
    return lang === 'en'
      ? `${qty} ${localizeMeatWordEn(meat)} super nachos`
      : `${qty} super nachos ${localizeMeatPhraseEs(meat)}`
  }

  const medLargeDrinkMatch = /^(medium|large)\s+(.+)$/i.exec(rawName)
  if (medLargeDrinkMatch) {
    const sz = medLargeDrinkMatch[1].toLowerCase()
    const drink = medLargeDrinkMatch[2]
      .replace(/\s*\(\s*\d+\s*(?:oz\.?|onzas?)\s*\)/gi, '')
      .replace(/\b\d+\s*(?:oz\.(?=\s|$)|oz\b|onzas?\b)\s*/gi, '')
      .replace(/\s*\(\s*\)/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim()
    const drinkNorm = normalizeKoreText(drink)
    if (lang === 'en') {
      if (drinkNorm === 'pina') {
        return `${qty} ${sz} ${plural ? 'pineapple aguas frescas' : 'pineapple agua fresca'}`
      }
      return `${qty} ${sz} ${drink}`
    }
    const drinkEs =
      drinkNorm === 'pina'
        ? plural
          ? 'aguas de piña'
          : 'agua de piña'
        : drinkNorm === 'coke'
          ? plural
            ? 'Cocas'
            : 'Coca'
          : drinkNorm === 'diet coke'
            ? plural
              ? 'Cocas de dieta'
              : 'Coca de dieta'
            : drinkNorm === 'coke zero'
              ? plural
                ? 'Cocas Zero'
                : 'Coca Zero'
              : drink
    const isFem = !SPANISH_MASC_DRINK_LINE_RE.test(drinkEs) && SPANISH_FEM_DRINK_LINE_RE.test(drinkEs)
    const isAguaSingular = !plural && /^aguas?(?:\s|$)/i.test(drinkEs)
    const szEs = sz === 'medium' ? (isFem ? (plural ? 'medianas' : 'mediana') : plural ? 'medianos' : 'mediano') : plural ? 'grandes' : 'grande'
    const qtyLabel = isAguaSingular ? qtyEs(qty, 'agua') : isFem ? qtyEs(qty, 'f') : qtyEs(qty, 'm')
    return `${qtyLabel} ${drinkEs} ${szEs}`
  }

  const cleanedFallbackName = rawName
    .replace(/\s*\((?:cortes[ií]a|courtesy)\)/gi, '')
    .replace(/\s*\(\s*\d+\s*(?:oz\.?|onzas?)\s*\)/gi, '')
    .replace(/\b\d+\s*(?:oz\.(?=\s|$)|oz\b|onzas?\b)\s*/gi, '')
    .replace(/\s*\(\s*\)/g, '')
    .replace(/^[\s.,;:-]+/, '')
    .replace(/\bbeans\s*\/\s*cheese\s*\/\s*rice\b/gi, lang === 'en' ? 'beans, rice, and cheese' : 'frijol, arroz y queso')
    .replace(/\bbeans\s*\/\s*rice\s*\/\s*cheese\b/gi, lang === 'en' ? 'beans, rice, and cheese' : 'frijol, arroz y queso')
    .replace(/\b(?:beans\s*\/\s*rice|rice\s*\/\s*beans)\b/gi, lang === 'en' ? 'rice and beans' : 'arroz y frijoles')
    .replace(/\bbeans\s*\/\s*cheese\b/gi, lang === 'en' ? 'bean and cheese' : 'frijol con queso')
    .replace(/\bfri\s*\/\s*que\b/gi, lang === 'en' ? 'beans and cheese' : 'frijol y queso')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (/^champurrado$/i.test(cleanedFallbackName)) {
    return `${qty} ${plural ? 'champurrados' : 'champurrado'}`
  }
  if (/^flan$/i.test(cleanedFallbackName)) {
    return `${qty} ${plural ? (lang === 'en' ? 'flans' : 'flanes') : 'flan'}`
  }
  if (/^cheesecake$/i.test(cleanedFallbackName)) {
    return `${qty} ${plural ? 'cheesecakes' : 'cheesecake'}`
  }
  const cleanNorm = normalizeKoreText(cleanedFallbackName)
  if (lang === 'en') {
    if (cleanNorm === 'rice') return `${qty} ${plural ? 'sides of rice' : 'side of rice'}`
    if (cleanNorm === 'beans') return `${qty} ${plural ? 'sides of beans' : 'side of beans'}`
    if (cleanNorm === 'side order beans rice' || cleanNorm === 'side order rice and beans') {
      return `${qty} ${plural ? 'sides of rice and beans' : 'side of rice and beans'}`
    }
    if (cleanNorm === 'side order carne') return `${qty} ${plural ? 'side orders of meat' : 'side order of meat'}`
    if (cleanNorm === 'chips') return `${qty} ${plural ? 'orders of chips' : 'order of chips'}`
    if (cleanNorm === 'guacamole') return `${qty} ${plural ? 'sides of guacamole' : 'side of guacamole'}`
    if (cleanNorm === 'sour cream') return `${qty} ${plural ? 'sides of sour cream' : 'side of sour cream'}`
    if (cleanNorm === 'jack cheese') return `${qty} ${plural ? 'sides of Jack cheese' : 'side of Jack cheese'}`
    if (cleanNorm === 'bottled water') return `${qty} ${plural ? 'bottled waters' : 'bottled water'}`
    if (cleanNorm === 'coffee') return `${qty} ${plural ? 'regular coffees' : 'regular coffee'}`
  }
  if (lang === 'es') {
    if (cleanNorm === 'rice') return `${qtyEs(qty, 'f')} ${plural ? 'órdenes de arroz' : 'orden de arroz'}`
    if (cleanNorm === 'beans') return `${qtyEs(qty, 'f')} ${plural ? 'órdenes de frijoles' : 'orden de frijoles'}`
    if (cleanNorm === 'side order beans rice' || cleanNorm === 'side order arroz y frijoles') {
      return `${qtyEs(qty, 'f')} ${plural ? 'órdenes de arroz y frijoles' : 'orden de arroz y frijoles'}`
    }
    if (cleanNorm === 'side order carne') return `${qtyEs(qty, 'f')} ${plural ? 'órdenes de carne' : 'orden de carne'}`
    if (cleanNorm === 'chips') return `${qtyEs(qty, 'f')} ${plural ? 'órdenes de chips' : 'orden de chips'}`
    if (cleanNorm === 'guacamole') return `${qtyEs(qty, 'f')} ${plural ? 'órdenes de guacamole' : 'orden de guacamole'}`
    if (cleanNorm === 'sour cream') return `${qtyEs(qty, 'f')} ${plural ? 'órdenes de crema' : 'orden de crema'}`
    if (cleanNorm === 'jack cheese') return `${qtyEs(qty, 'f')} ${plural ? 'órdenes de queso Jack' : 'orden de queso Jack'}`
    if (cleanNorm === 'bottled water') return `${qtyEs(qty, 'agua')} ${plural ? 'aguas embotelladas' : 'agua embotellada'}`
    if (cleanNorm === 'coffee') return `${qty} ${plural ? 'cafés regulares' : 'café regular'}`
    if (!plural && /^agua(?:\s|$)/i.test(cleanedFallbackName)) return `un ${cleanedFallbackName}`
    if (
      !plural &&
      !SPANISH_MASC_DRINK_LINE_RE.test(cleanedFallbackName) &&
      (SPANISH_FEM_DISH_LINE_RE.test(cleanedFallbackName) || SPANISH_FEM_DRINK_LINE_RE.test(cleanedFallbackName))
    ) {
      return `una ${cleanedFallbackName}`
    }
  }
  return `${qty} ${cleanedFallbackName}`
}

/**
 * Construye la lectura hablada natural de una línea incluyendo TODOS sus modificadores, condimentos,
 * salsas, exclusiones y preparación solicitados por el cliente en español o inglés.
 */
export function formatKoreSpokenLineReadback(line: KoreOrderLine, lang: 'es' | 'en' = 'es'): string {
  const baseText = buildSpokenBaseItemName(line, lang)
  const qty = Math.max(1, Math.trunc(Number(line.quantity) || 1))
  const plural = qty > 1
  const withParts: string[] = []
  const prepTrailingParts: string[] = []
  const withoutParts: string[] = []

  const noteStr = String(line.notes || '')
  const normNoteStr = normalizeKoreText(noteStr)
  const halfNoteMatch = Boolean(extractSpokenHalfPairFromLine(line))

  const noteHasPlacedModifier = (modName: string, modNorm: string): boolean => {
    if (!normNoteStr) return false
    const needles: string[] = [modNorm]
    if (/^onions?\s+and\s+cilantro$/.test(modNorm)) {
      needles.push('onions?\\s+and\\s+cilantro', 'cebollas?\\s+y\\s+cilantro', 'verduras?')
    } else if (modNorm === 'con cebolla') {
      needles.push('cebollas?', 'onions?')
    } else if (modNorm === 'con cilantro') {
      needles.push('cilantro')
    } else if (modNorm === 'salsa verde') {
      needles.push('green\\s+salsa')
    } else if (modNorm === 'salsa roja') {
      needles.push('red\\s+salsa')
    } else if (modNorm === 'pickled jalapenos') {
      needles.push('jalapenos?(?:\\s+en\\s+vinagre)?')
    } else if (modNorm === 'limes' || modNorm === 'lime') {
      needles.push('limon(?:es)?')
    } else if (modNorm === 'sour cream') {
      needles.push('crema')
    } else if (modNorm === 'jack cheese' || modNorm === 'cheese') {
      needles.push('queso(?:\\s+jack)?', 'cheese')
    } else if (/^frijol de la olla/.test(modNorm)) {
      needles.push('frijol(?:es)?\\s+de\\s+la\\s+olla')
    } else if (/^cebolla asada/.test(modNorm)) {
      needles.push('cebollas?\\s+asadas?', 'grilled\\s+onions?')
    }
    const escapedRaw = modName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (
      new RegExp(
        `\\b${escapedRaw}\\s+(?:adentro|por\\s+dentro|dentro|inside|aparte|al\\s+lado|a\\s+un\\s+lado|por\\s+separado|on\\s+(?:the\\s+)?side)\\b`,
        'i'
      ).test(noteStr)
    ) {
      return true
    }
    const escapedNeedles = needles.map((n) => (n.includes('\\') ? n : n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    return new RegExp(
      `\\b(?:${escapedNeedles.join('|')})\\s+(?:adentro|por\\s+dentro|dentro|inside|aparte|al\\s+lado|a\\s+un\\s+lado|por\\s+separado|on\\s+(?:the\\s+)?side)\\b`,
      'i'
    ).test(normNoteStr)
  }

  const pushUnique = (arr: string[], val: string) => {
    if (val && !arr.includes(val)) arr.push(val)
  }

  for (const m of line.modifiers || []) {
    const mNorm = normalizeKoreText(m.name)
    const gNorm = normalizeKoreText(m.groupName)
    const mQty = Math.max(1, Math.trunc(Number(m.quantity) || 1))
    const qtyPrefix = mQty > 1 ? `${mQty} ` : ''

    // Ya incluidos en el nombre base hablado, en conteo exacto ("3x Salsa Verde") o en cláusula de ubicación ("Salsa Verde adentro" / "Onions & Cilantro aparte"):
    if (/\btaco\b/.test(gNorm) && /^taco\s+/.test(mNorm)) continue
    if ((/half\s*meat/.test(gNorm) || /^half\s+(?:asada|pastor|pollo|chorizo|cabeza|lengua|buche|carnitas|jamon|salchicha)$/.test(mNorm)) && halfNoteMatch) {
      continue
    }
    const escapedModName = m.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (noteStr && new RegExp(`\\b\\d+x\\s+${escapedModName}(?=\\s|$|[,;—-])`, 'i').test(noteStr)) {
      continue
    }
    if (noteHasPlacedModifier(m.name, mNorm)) {
      continue
    }

    // Exclusiones negativas ("sin ..." / "without ...")
    if (m.guid === KORE_COURTESY_MODIFIERS.no_salsa.guid || mNorm === 'sin salsa' || mNorm === 'no salsa') {
      pushUnique(withoutParts, 'salsa')
      continue
    }
    if (/^(?:no|sin|without)\s+/.test(mNorm)) {
      if (/onion|cebolla/.test(mNorm)) pushUnique(withoutParts, lang === 'en' ? 'onion' : 'cebolla')
      else if (/cilantro/.test(mNorm)) pushUnique(withoutParts, 'cilantro')
      else if (/sour cream|crema/.test(mNorm)) pushUnique(withoutParts, lang === 'en' ? 'sour cream' : 'crema')
      else if (/guacamole|aguacate/.test(mNorm)) pushUnique(withoutParts, 'guacamole')
      else if (/cheese|queso/.test(mNorm)) pushUnique(withoutParts, lang === 'en' ? 'cheese' : 'queso')
      else if (/beans|frijol/.test(mNorm)) {
        const isRiceOnlyBase =
          normalizeKoreText(line.name) === 'burrito rice beans' &&
          !(line.modifiers || []).some((x) => /^no\s+rice$/i.test(normalizeKoreText(x.name)))
        if (!isRiceOnlyBase) pushUnique(withoutParts, lang === 'en' ? 'beans' : 'frijoles')
      } else if (/rice|arroz/.test(mNorm)) {
        const isBeanOnlyBase =
          normalizeKoreText(line.name) === 'burrito rice beans' &&
          !(line.modifiers || []).some((x) => /^no\s+beans$/i.test(normalizeKoreText(x.name)))
        if (!isBeanOnlyBase) pushUnique(withoutParts, lang === 'en' ? 'rice' : 'arroz')
      }
      else if (/lettuce|lechuga/.test(mNorm)) pushUnique(withoutParts, lang === 'en' ? 'lettuce' : 'lechuga')
      else if (/tomato|tomate/.test(mNorm)) pushUnique(withoutParts, lang === 'en' ? 'tomato' : 'tomate')
      else if (/mayo|mayonesa/.test(mNorm)) pushUnique(withoutParts, lang === 'en' ? 'mayo' : 'mayonesa')
      else if (/yolk|yema/.test(mNorm)) pushUnique(withoutParts, lang === 'en' ? 'yolk' : 'yema')
      else if (/ham|jamon/.test(mNorm)) pushUnique(withoutParts, lang === 'en' ? 'ham' : 'jamón')
      else if (/wiener|salchicha|hot\s*dog/.test(mNorm)) pushUnique(withoutParts, lang === 'en' ? 'wiener' : 'salchicha')
      else if (/milanesa|breaded/.test(mNorm)) pushUnique(withoutParts, lang === 'en' ? 'breaded steak' : 'milanesa')
      else pushUnique(withoutParts, m.name.replace(/^(?:no|sin|without)\s+/i, '').toLowerCase())
      continue
    }

    // Opciones de corte / dorado al final de la frase (concordancia femenina en quesadilla/mulita/torta)
    const isFemLine = SPANISH_FEM_DISH_LINE_RE.test(line.name)
    if (mNorm === 'partido en dos') {
      pushUnique(
        prepTrailingParts,
        lang === 'en'
          ? 'cut in half'
          : isFemLine
            ? plural
              ? 'partidas en dos'
              : 'partida en dos'
            : plural
              ? 'partidos en dos'
              : 'partido en dos'
      )
      continue
    }
    if (mNorm === 'partido 4') {
      pushUnique(
        prepTrailingParts,
        lang === 'en'
          ? 'cut in four'
          : isFemLine
            ? plural
              ? 'partidas en cuatro'
              : 'partida en cuatro'
            : plural
              ? 'partidos en cuatro'
              : 'partido en cuatro'
      )
      continue
    }
    if (mNorm === 'sope dorado') {
      pushUnique(
        prepTrailingParts,
        lang === 'en'
          ? 'crispy'
          : isFemLine
            ? plural
              ? 'bien doradas'
              : 'bien dorada'
            : plural
              ? 'bien dorados'
              : 'bien dorado'
      )
      continue
    }
    if (mNorm === 'tortilla no grasa') {
      pushUnique(withParts, lang === 'en' ? 'no-oil tortilla' : 'tortilla sin grasa')
      continue
    }
    if (mNorm === 'carne no grasa') {
      pushUnique(withParts, lang === 'en' ? 'lean meat' : 'carne sin grasa')
      continue
    }
    if (mNorm === '1 tortilla') {
      pushUnique(withParts, lang === 'en' ? 'single tortilla' : 'una tortilla')
      continue
    }
    if (mNorm === 'carne picada') {
      pushUnique(withParts, lang === 'en' ? 'finely chopped meat' : 'carne picada')
      continue
    }
    if (mNorm === 'en aluminio') {
      pushUnique(prepTrailingParts, lang === 'en' ? 'wrapped in foil' : 'en aluminio')
      continue
    }
    if (mNorm === 'no plato') {
      pushUnique(withoutParts, lang === 'en' ? 'plate' : 'plato')
      continue
    }
    if (mNorm === 'protein style') {
      pushUnique(prepTrailingParts, lang === 'en' ? 'protein style' : 'estilo proteína')
      continue
    }
    if (mNorm === 'no partir') {
      pushUnique(prepTrailingParts, lang === 'en' ? 'uncut' : 'sin partir')
      continue
    }

    // Condimentos, salsas, cortesías y extras con "con ..." / "with ..."
    if (/^onions?\s+and\s+cilantro$/.test(mNorm)) {
      pushUnique(withParts, lang === 'en' ? 'onions' : 'cebolla')
      pushUnique(withParts, 'cilantro')
      continue
    }
    if (mNorm === 'con cebolla') {
      pushUnique(withParts, lang === 'en' ? 'onion' : 'cebolla')
      continue
    }
    if (mNorm === 'con cilantro') {
      pushUnique(withParts, 'cilantro')
      continue
    }
    if (mNorm === 'salsa verde') {
      pushUnique(withParts, lang === 'en' ? 'green salsa' : 'salsa verde')
      continue
    }
    if (mNorm === 'salsa roja') {
      pushUnique(withParts, lang === 'en' ? 'red salsa' : 'salsa roja')
      continue
    }
    if (mNorm === 'limes' || mNorm === 'lime') {
      pushUnique(withParts, lang === 'en' ? 'limes' : 'limones')
      continue
    }
    if (mNorm === 'pickled jalapenos') {
      pushUnique(withParts, lang === 'en' ? 'pickled jalapeños' : 'jalapeños en vinagre')
      continue
    }
    if (m.guid === KORE_COURTESY_MODIFIERS.cebolla_asada.guid || /cebolla asada/.test(mNorm)) {
      if (!/solo\s+jalape[nñ]os\s+asados|solo\s+cebolla\s+asada|jalape[nñ]o\s+asado\s+separado/i.test(noteStr)) {
        pushUnique(withParts, lang === 'en' ? 'grilled onions' : 'cebolla asada')
      }
      continue
    }
    if (m.guid === KORE_COURTESY_MODIFIERS.frijol_olla.guid || /frijol de la olla/.test(mNorm)) {
      pushUnique(withParts, lang === 'en' ? 'whole pot beans' : 'frijol de la olla')
      continue
    }
    if (m.guid === KORE_COURTESY_MODIFIERS.con_todo.guid || mNorm === 'con todo') {
      pushUnique(withParts, lang === 'en' ? 'everything' : 'todo')
      continue
    }
    if (mNorm === 'carne dorada') {
      pushUnique(withParts, lang === 'en' ? 'crispy meat' : 'carne dorada')
      continue
    }
    if (mNorm === 'tortilla dorada') {
      pushUnique(withParts, lang === 'en' ? 'crispy tortilla' : 'tortilla dorada')
      continue
    }
    if (mNorm === 'pan dorado') {
      pushUnique(withParts, lang === 'en' ? 'toasted bread' : 'pan dorado')
      continue
    }
    if (/^queso on the side$/.test(mNorm)) {
      pushUnique(withParts, lang === 'en' ? 'cheese on the side' : 'el queso aparte')
      continue
    }
    if (/^queso on the chips$/.test(mNorm)) {
      // Regla dueño (2026-12-22): el queso arriba en Super Nachos es el default requerido de Toast;
      // se conserva en el ticket pero NO se lee en voz alta (solo se anuncia "con el queso aparte").
      continue
    }
    if (/^corn tortillas?$/.test(mNorm)) {
      pushUnique(withParts, lang === 'en' ? 'corn tortillas' : 'tortillas de maíz')
      continue
    }
    if (/^flour tortillas?$/.test(mNorm)) {
      pushUnique(withParts, lang === 'en' ? 'flour tortillas' : 'tortillas de harina')
      continue
    }
    if (/half flour.*corn|half corn.*flour/.test(mNorm)) {
      pushUnique(withParts, lang === 'en' ? 'half flour and half corn tortillas' : 'tortillas mitad harina y mitad maíz')
      continue
    }
    if (/double carne|double meat|extra meat/.test(mNorm)) {
      pushUnique(withParts, lang === 'en' ? `${qtyPrefix}double meat` : `${qtyPrefix}doble carne`)
      continue
    }
    if (/sour cream/.test(mNorm)) {
      pushUnique(withParts, lang === 'en' ? `${qtyPrefix}sour cream` : `${qtyPrefix}crema`)
      continue
    }
    if (/guacamole/.test(mNorm)) {
      pushUnique(withParts, `${qtyPrefix}guacamole`)
      continue
    }
    if (/jack cheese|^cheese$/.test(mNorm)) {
      pushUnique(withParts, lang === 'en' ? `${qtyPrefix}Jack cheese` : `${qtyPrefix}queso Jack`)
      continue
    }
    if (mNorm === 'scrambled') {
      pushUnique(prepTrailingParts, lang === 'en' ? 'scrambled' : 'revueltos')
      continue
    }
    if (mNorm === 'sunny side up') {
      pushUnique(prepTrailingParts, lang === 'en' ? 'sunny-side-up' : 'estrellados')
      continue
    }
    if (mNorm === 'over easy') {
      pushUnique(prepTrailingParts, lang === 'en' ? 'over-easy' : 'tiernos')
      continue
    }
    if (mNorm === 'medium well') {
      pushUnique(prepTrailingParts, lang === 'en' ? 'over-medium' : 'término medio')
      continue
    }
    if (mNorm === 'well done') {
      pushUnique(prepTrailingParts, lang === 'en' ? 'well-done' : 'bien cocidos')
      continue
    }
    if (mNorm === 'sugar in the raw') {
      pushUnique(
        withParts,
        lang === 'en'
          ? mQty === 1
            ? '1 raw sugar'
            : `${mQty} raw sugars`
          : mQty === 1
            ? '1 sobrecito de azúcar'
            : `${mQty} sobrecitos de azúcar`
      )
      continue
    }
    if (mNorm === 'liquid creamer') {
      pushUnique(
        withParts,
        lang === 'en' ? (mQty === 1 ? '1 liquid creamer' : `${mQty} liquid creamers`) : mQty === 1 ? '1 crema' : `${mQty} cremas`
      )
      continue
    }
    if (mNorm === 'coffee mate') {
      pushUnique(
        withParts,
        lang === 'en'
          ? mQty === 1
            ? '1 Coffee Mate creamer'
            : `${mQty} Coffee Mate creamers`
          : mQty === 1
            ? '1 crema Coffee Mate'
            : `${mQty} cremas Coffee Mate`
      )
      continue
    }
    if (mNorm === 'splenda') {
      pushUnique(
        withParts,
        lang === 'en'
          ? mQty === 1
            ? '1 Splenda packet'
            : `${mQty} Splenda packets`
          : mQty === 1
            ? '1 sobrecito de Splenda'
            : `${mQty} sobrecitos de Splenda`
      )
      continue
    }
    const cleanedModFallbackName = String(m.name || '')
      .replace(/\s*\((?:cortes[ií]a|courtesy)\)/gi, '')
      .replace(/\s*\(\s*\)/g, '')
      .trim()
    if (
      cleanedModFallbackName &&
      !/^(?:271w|taco\s+separator|queso\s+on\s+the\s+chips|salsa\s+aparte\s+por\s+defecto|extra|cortes[ií]a|courtesy)$/i.test(
        cleanedModFallbackName
      )
    ) {
      pushUnique(withParts, `${qtyPrefix}${cleanedModFallbackName}`)
    }
  }

  // Notas exactas de cremas/azúcares o notas adicionales libres del cliente:
  if (noteStr.trim()) {
    const isStandaloneCebollaLine = line.itemGuid === 'courtesy:item:cebolla_asada' || /^cebolla\s+asada\s*\(cortes[ií]a\)$/i.test(String(line.name || '').trim())
    const isStandaloneOnionsCilantroLine =
      line.itemGuid === 'courtesy:item:onions_cilantro' || /^onions?\s*&\s*cilantro\s*\(cortes[ií]a\)$/i.test(String(line.name || '').trim())
    const isDrinkLineForHalf = /^(?:medium\s+drinks|large\s+drinks|misc\.?\s+drinks)$/i.test(String(line.category || '').trim())
    const cleanedCustomNote = noteStr
      .replace(isDrinkLineForHalf ? /$^/ : STRIP_SPOKEN_HALF_MEAT_NOTES_RE, '')
      .replace(halfNoteMatch ? /\b(?:mitad\s+y\s+mitad|half\s+and\s+half|50\s*\/\s*50)\b/gi : /$^/, '')
      .replace(/\bCAMBIAR\s+ASADA\s+POR\s+POLLO\b/gi, '')
      .replace(/\bCaf[eé]\s+de\s+(?:la\s+)?olla\b/gi, '')
      // v1.6.51/v1.7.0: nunca leer "Cortesía", "Courtesy", "EXTRA", "Salsa aparte por defecto", "papelito" ni meta-notas internas
      .replace(/\b(?:Cortes[ií]a|Courtesy)\b/gi, '')
      .replace(/\bPreparad[oa]s?\b/gi, '')
      .replace(/\bSalsa\s+aparte\s+por\s+defecto\b/gi, '')
      .replace(/\bQueso\s+on\s+the\s+chips\b/gi, '')
      .replace(/\bTaco\s+separator\b/gi, '')
      .replace(/\b271W\b/gi, '')
      .replace(/\bpapelitos?\b/gi, 'lechuga')
      .replace(/\bcambio\s+a\s+(?:un[oa]?\s+)?(?:(?:burrito|quesadilla|mulita)\s+)?(?:regular|s[uú]per|supreme)\b/gi, '')
      .replace(isStandaloneCebollaLine ? /Solo\s+jalape[nñ]os\s+asados\s*\(sin\s+cebolla\)|Solo\s+cebolla\s+asada\s*\(sin\s+jalape[nñ]os\)|Jalape[nñ]o\s+asado\s+separado\s+de\s+la\s+cebolla/gi : /$^/, '')
      .replace(isStandaloneOnionsCilantroLine ? /\bSolo\s+(?:cilantro|cebollas?)\b/gi : /$^/, '')
      .replace(/(?:\s*[—;|,-]\s*){2,}/g, ' — ')
      .replace(/^[\s—;|,-]+|[\s—;|,-]+$/g, '')
      .trim()
    if (cleanedCustomNote) {
      const localizePlacedNoteSegment = (rawSeg: string): string => {
        const mPlaced = /^(.+?)\s+(adentro|por\s+dentro|dentro|inside|aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side)$/i.exec(
          rawSeg.trim()
        )
        if (!mPlaced) {
          const plainNorm = normalizeKoreText(rawSeg)
          if (/^(?:extra|mas|more|mucha)\s+(?:lechugas?|lettuce)$/.test(plainNorm)) {
            return lang === 'en' ? 'extra lettuce' : 'extra lechuga'
          }
          if (/^(?:poquit[oa]|poc[oa]|light|easy|little)\s+(?:lechugas?|lettuce)$/.test(plainNorm)) {
            return lang === 'en' ? 'light lettuce' : 'poca lechuga'
          }
          if (/^(?:(?:con|with|add)\s+)?(?:lechugas?|lettuce)(?:\s+(?:arriba|encima|on\s+top))?$/.test(plainNorm)) {
            return lang === 'en' ? 'lettuce' : 'lechuga'
          }
          if (/^(?:poco|poquito|light|easy|less)\s+(?:hielo|ice)$/.test(plainNorm)) {
            return lang === 'en' ? 'light ice' : 'poco hielo'
          }
          if (/^(?:extra|mas|more)\s+(?:hielo|ice)$/.test(plainNorm)) {
            return lang === 'en' ? 'extra ice' : 'extra hielo'
          }
          if (/^(?:pocos?|poquitos?|light|less|menos)\s+(?:frijol(?:es)?|beans?)$/.test(plainNorm)) {
            return lang === 'en' ? 'light beans' : 'pocos frijoles'
          }
          if (/^(?:poco|poquito|light|less|menos)\s+(?:arroz|rice)$/.test(plainNorm)) {
            return lang === 'en' ? 'light rice' : 'poco arroz'
          }
          if (/^(?:poco|poquito|light|easy|less|menos)\s+(?:guacamole|guac)$/.test(plainNorm)) {
            return lang === 'en' ? 'light guacamole' : 'poco guacamole'
          }
          if (/^(?:poco|poquito|light|easy|less|menos)\s+(?:aguacate|avocado)$/.test(plainNorm)) {
            return lang === 'en' ? 'light avocado' : 'poco aguacate'
          }
          if (/^(?:poc[oa]|poquit[oa]|light|easy|less|menos)\s+(?:crema|sour\s*cream|cream)$/.test(plainNorm)) {
            return lang === 'en' ? 'light sour cream' : 'poca crema'
          }
          if (/^(?:poco|poquito|light|easy|less|menos)\s+(?:queso|cheese)$/.test(plainNorm)) {
            return lang === 'en' ? 'light cheese' : 'poco queso'
          }
          if (/^(?:extra|mas|more|much[oa])\s+(?:guacamole|guac)$/.test(plainNorm)) {
            return lang === 'en' ? 'extra guacamole' : 'extra guacamole'
          }
          if (/^(?:extra|mas|more|much[oa])\s+(?:crema|sour\s*cream|cream)$/.test(plainNorm)) {
            return lang === 'en' ? 'extra sour cream' : 'extra crema'
          }
          if (/^(?:extra|mas|more|much[oa])\s+(?:queso|cheese)$/.test(plainNorm)) {
            return lang === 'en' ? 'extra cheese' : 'extra queso'
          }
          if (/^(?:partido\s+en\s+dos|en\s+mitad|por\s+mitad|cut\s+in\s+half)$/.test(plainNorm)) {
            return lang === 'en' ? 'cut in half' : 'partido en dos'
          }
          if (/^empacar\s+por\s+separado(?:\s*1\s*1)?$|^1\s*1$/.test(plainNorm) && /(?:empacar|1\s*[\/\\]\s*1)/i.test(rawSeg)) {
            return lang === 'en' ? 'packed in separate containers' : 'empacados por separado'
          }
          if (/^crema\s+y\s+guacamole\s+aparte$/.test(plainNorm)) {
            return lang === 'en' ? 'sour cream and guacamole on the side' : 'crema y guacamole aparte'
          }
          if (/^crema\s+aparte$/.test(plainNorm)) {
            return lang === 'en' ? 'sour cream on the side' : 'crema aparte'
          }
          if (/^guacamole\s+aparte$/.test(plainNorm)) {
            return lang === 'en' ? 'guacamole on the side' : 'guacamole aparte'
          }
          if (/^(?:(?:todo|all|everything)\s+)?(?:encima|arriba|on\s+top|on\s+the\s+chips)$/.test(plainNorm)) {
            return lang === 'en' ? 'everything on top' : 'todo encima'
          }
          if (/^(?:(?:todo|all|everything)\s+)?(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side)$/.test(plainNorm)) {
            return lang === 'en' ? 'everything on the side' : 'todo aparte'
          }
          if (plainNorm === 'scrambled') return lang === 'en' ? 'scrambled' : 'revueltos'
          if (plainNorm === 'sunny side up') return lang === 'en' ? 'sunny-side-up' : 'estrellados'
          if (plainNorm === 'over easy') return lang === 'en' ? 'over-easy' : 'tiernos'
          if (plainNorm === 'medium well') return lang === 'en' ? 'over-medium' : 'término medio'
          if (plainNorm === 'well done') return lang === 'en' ? 'well-done' : 'bien cocidos'
          if (plainNorm === 'no yolk') return lang === 'en' ? 'without yolk' : 'sin yema'
          if (/huevo\s+aparte\s+encima/.test(plainNorm)) return lang === 'en' ? 'egg separate on top, not scrambled,' : 'huevo aparte encima, sin revolver,'
          if (/huevo\s+aparte/.test(plainNorm)) return lang === 'en' ? 'egg separate, not scrambled,' : 'huevo aparte, sin revolver,'
          if (/solo\s+jalapenos?\s+asados?/.test(plainNorm)) return lang === 'en' ? 'grilled jalapeños only, no onions' : 'solo jalapeños asados, sin cebolla'
          if (/solo\s+cebolla\s+asada/.test(plainNorm)) return lang === 'en' ? 'grilled onions only, no jalapeños' : 'solo cebolla asada, sin jalapeños'
          if (/jalapeno\s+asado\s+separado/.test(plainNorm)) return lang === 'en' ? 'grilled jalapeños separated from the onions' : 'jalapeño asado separado de la cebolla'
          if (/^solo\s+cilantro$/.test(plainNorm)) return lang === 'en' ? 'cilantro only' : 'solo cilantro'
          if (/^solo\s+cebollas?$/.test(plainNorm)) return lang === 'en' ? 'onions only' : 'solo cebolla'
          if (/^a\s+la\s+mexicana$/.test(plainNorm)) return 'a la mexicana'
          if (/^condimentos\s+y\s+salsa\s+aparte$/.test(plainNorm)) return lang === 'en' ? 'condiments and salsa on the side' : 'condimentos y salsa aparte'
          const mDrinkMix = /^mitad\s+(.+?)\s*\/\s*mitad\s+(.+)$/i.exec(rawSeg.trim())
          if (mDrinkMix) {
            const locFlavor = (f: string) => {
              const fn = normalizeKoreText(f)
              if (/^pina$|^pineapple$/.test(fn)) return lang === 'en' ? 'pineapple' : 'piña'
              if (/^tamarindo$|^tamarind$/.test(fn)) return lang === 'en' ? 'tamarind' : 'tamarindo'
              if (/^jamaica$|^hibiscus$/.test(fn)) return 'jamaica'
              if (/^horchata$/.test(fn)) return 'horchata'
              if (/^lemonade$|^limonada$/.test(fn)) return lang === 'en' ? 'lemonade' : 'limonada'
              if (/^iced\s+tea$|^te\s+helado$|^te$|^tea$/.test(fn)) return 'iced tea'
              return f.trim().toLowerCase()
            }
            const a = locFlavor(mDrinkMix[1])
            const b = locFlavor(mDrinkMix[2])
            return lang === 'en' ? `half ${a} and half ${b}` : `mitad ${a} y mitad ${b}`
          }
          return rawSeg.trim()
        }
        const subjRaw = mPlaced[1].trim()
        const placeRaw = mPlaced[2].trim()
        const isInside = /^(?:adentro|por\s+dentro|dentro|inside)$/i.test(placeRaw)
        const placeLabel = isInside ? (lang === 'en' ? 'inside' : 'adentro') : (lang === 'en' ? 'on the side' : 'aparte')
        const subjNorm = normalizeKoreText(subjRaw)
        const localizeSinglePlacedItem = (tokenRaw: string): string => {
          const tn = normalizeKoreText(tokenRaw)
          if (/^onions?\s+and\s+cilantro$|^cebollas?\s+y\s+cilantro$|^verduras?$/.test(tn)) {
            return lang === 'en' ? 'onions and cilantro' : 'cebolla y cilantro'
          }
          if (/^(?:con\s+)?(?:cebollas?|onions?)$/.test(tn)) return lang === 'en' ? 'onions' : 'cebolla'
          if (/^(?:con\s+)?cilantro$/.test(tn)) return 'cilantro'
          if (/^(?:(?:con|with|add|extra|poquit[oa]|poc[oa]|mucha|light|some)\s+)?(?:lechugas?|lettuce)$/.test(tn)) {
            return lang === 'en' ? 'lettuce' : 'lechuga'
          }
          if (/^(?:salsa\s+verde|green\s+salsa)$/.test(tn)) return lang === 'en' ? 'green salsa' : 'salsa verde'
          if (/^(?:salsa\s+roja|red\s+salsa)$/.test(tn)) return lang === 'en' ? 'red salsa' : 'salsa roja'
          if (/^(?:pickled\s+jalapenos?|jalapenos?(?:\s+en\s+vinagre)?)$/.test(tn)) {
            return lang === 'en' ? 'pickled jalapeños' : 'jalapeños en vinagre'
          }
          if (/^jalapenos?$/.test(tn)) return 'jalapeños'
          if (/^(?:limes?|limon(?:es)?)$/.test(tn)) return lang === 'en' ? 'limes' : 'limones'
          if (/^(?:sour\s*cream|crema)$/.test(tn)) return lang === 'en' ? 'sour cream' : 'crema'
          if (/^(?:guacamole|guac|aguacate)$/.test(tn)) return 'guacamole'
          if (/^(?:jack\s+cheese|cheese|queso)$/.test(tn)) return lang === 'en' ? 'cheese' : 'queso'
          if (/^(?:arroz|rice)$/.test(tn)) return lang === 'en' ? 'rice' : 'arroz'
          if (/^(?:frijol(?:es)?|beans?)$/.test(tn)) return lang === 'en' ? 'beans' : 'frijoles'
          if (/^(?:carne|meat)$/.test(tn)) return lang === 'en' ? 'meat' : 'carne'
          if (/^(?:totopos?|chips)$/.test(tn)) return lang === 'en' ? 'chips' : 'totopos'
          if (/^(?:salsa|chile)$/.test(tn)) return 'salsa'
          if (/^(?:todo|con\s+todo|everything)$/.test(tn)) return lang === 'en' ? 'everything' : 'todo'
          if (/^(?:condimentos\s+y\s+salsa|condiments\s+and\s+salsa)$/.test(tn)) {
            return lang === 'en' ? 'condiments and salsa' : 'condimentos y salsa'
          }
          if (/^(?:hielo|ice)$/.test(tn)) return lang === 'en' ? 'ice' : 'hielo'
          if (/^frijol(?:es)?\s+de\s+la\s+olla$/.test(tn)) return lang === 'en' ? 'whole pot beans' : 'frijol de la olla'
          if (/^cebollas?\s+asadas?$|^grilled\s+onions?$/.test(tn)) return lang === 'en' ? 'grilled onions' : 'cebolla asada'
          if (/^(?:sugar\s+in\s+the\s+raw|azucar(?:es)?|sobrecitos?\s+de\s+azucar)$/.test(tn)) {
            return lang === 'en' ? 'raw sugar' : 'azúcar'
          }
          if (/^(?:liquid\s+creamers?|creamers?)$/.test(tn)) return lang === 'en' ? 'liquid creamer' : 'crema'
          if (/^coffee\s*mate$/.test(tn)) return lang === 'en' ? 'Coffee Mate creamer' : 'crema Coffee Mate'
          if (/^splenda$/.test(tn)) return 'Splenda'
          return tokenRaw.trim().toLowerCase()
        }
        let localizedSubj = subjRaw
        if (/^crema\s+y\s+guacamole$|^sour\s*cream\s+and\s+guacamole$/.test(subjNorm)) {
          localizedSubj = lang === 'en' ? 'sour cream and guacamole' : 'crema y guacamole'
        } else if (/^onions?\s+and\s+cilantro$|^cebollas?\s+y\s+cilantro$|^verduras?$/.test(subjNorm)) {
          localizedSubj = lang === 'en' ? 'onions and cilantro' : 'cebolla y cilantro'
        } else if (/^condimentos\s+y\s+salsa$|^condiments\s+and\s+salsa$/.test(subjNorm)) {
          localizedSubj = lang === 'en' ? 'condiments and salsa' : 'condimentos y salsa'
        } else if (/,|\s+(?:y|e|and)\s+/i.test(subjRaw)) {
          const listParts = subjRaw
            .split(/\s*(?:,|\s+(?:y|e|and)\s+)\s*/i)
            .map((p) => p.trim())
            .filter(Boolean)
            .map(localizeSinglePlacedItem)
          if (listParts.length === 2) {
            localizedSubj = `${listParts[0]} ${lang === 'en' ? 'and' : 'y'} ${listParts[1]}`
          } else if (listParts.length >= 3) {
            localizedSubj =
              lang === 'en'
                ? `${listParts.slice(0, -1).join(', ')}, and ${listParts[listParts.length - 1]}`
                : `${listParts.slice(0, -1).join(', ')} y ${listParts[listParts.length - 1]}`
          } else {
            localizedSubj = listParts[0] || subjRaw
          }
        } else {
          localizedSubj = localizeSinglePlacedItem(subjRaw)
        }
        return `${localizedSubj} ${placeLabel}`
      }
      const localizeCountedNoteToken = (rawPiece: string): { modNorm: string; text: string } | null => {
        const mCnt = /^(\d{1,3})x\s+(.+)$/i.exec(rawPiece.trim())
        if (!mCnt) return null
        const cnt = Number(mCnt[1])
        const modNorm = normalizeKoreText(mCnt[2])
        if (modNorm === 'sugar in the raw') {
          return {
            modNorm,
            text:
              lang === 'en'
                ? cnt === 1
                  ? '1 raw sugar'
                  : `${cnt} raw sugars`
                : cnt === 1
                  ? '1 sobrecito de azúcar'
                  : `${cnt} sobrecitos de azúcar`
          }
        }
        if (modNorm === 'liquid creamer') {
          return {
            modNorm,
            text:
              lang === 'en'
                ? cnt === 1
                  ? '1 liquid creamer'
                  : `${cnt} liquid creamers`
                : cnt === 1
                  ? '1 crema'
                  : `${cnt} cremas`
          }
        }
        if (modNorm === 'coffee mate') {
          return {
            modNorm,
            text:
              lang === 'en'
                ? cnt === 1
                  ? '1 Coffee Mate creamer'
                  : `${cnt} Coffee Mate creamers`
                : cnt === 1
                  ? '1 crema Coffee Mate'
                  : `${cnt} cremas Coffee Mate`
          }
        }
        if (modNorm === 'splenda') {
          return {
            modNorm,
            text:
              lang === 'en'
                ? cnt === 1
                  ? '1 Splenda packet'
                  : `${cnt} Splenda packets`
                : cnt === 1
                  ? '1 sobrecito de Splenda'
                  : `${cnt} sobrecitos de Splenda`
          }
        }
        if (modNorm === 'salsa verde') {
          return {
            modNorm,
            text: lang === 'en' ? (cnt === 1 ? '1 green salsa' : `${cnt} green salsas`) : cnt === 1 ? '1 salsa verde' : `${cnt} salsas verdes`
          }
        }
        if (modNorm === 'salsa roja') {
          return {
            modNorm,
            text: lang === 'en' ? (cnt === 1 ? '1 red salsa' : `${cnt} red salsas`) : cnt === 1 ? '1 salsa roja' : `${cnt} salsas rojas`
          }
        }
        if (modNorm === 'limes' || modNorm === 'lime') {
          return {
            modNorm,
            text: lang === 'en' ? (cnt === 1 ? '1 side of limes' : `${cnt} sides of limes`) : cnt === 1 ? '1 orden de limones' : `${cnt} órdenes de limones`
          }
        }
        if (modNorm === 'pickled jalapenos') {
          return {
            modNorm,
            text:
              lang === 'en'
                ? cnt === 1
                  ? '1 side of pickled jalapeños'
                  : `${cnt} sides of pickled jalapeños`
                : cnt === 1
                  ? '1 orden de jalapeños en vinagre'
                  : `${cnt} órdenes de jalapeños en vinagre`
          }
        }
        if (/^onions?\s+and\s+cilantro$/.test(modNorm)) {
          return {
            modNorm,
            text:
              lang === 'en'
                ? cnt === 1
                  ? '1 side of onions and cilantro'
                  : `${cnt} sides of onions and cilantro`
                : cnt === 1
                  ? '1 orden de cebolla y cilantro'
                  : `${cnt} órdenes de cebolla y cilantro`
          }
        }
        return { modNorm, text: `${cnt} ${mCnt[2].trim()}` }
      }
      const rawNoteSegments = cleanedCustomNote.split(/\s*[;|—]+\s*/).filter(Boolean)
      const noteSegments: string[] = []
      const BARE_INTERNAL_NOTE_TAG_RE =
        /^(?:EXTRA|Cortes[ií]a|Courtesy|Salsa\s+aparte\s+por\s+defecto|Queso\s+on\s+the\s+chips|Taco\s+separator|271W)$/i
      for (const rawSeg of rawNoteSegments) {
        const trimmedRawSeg = rawSeg.trim()
        const isPlacementListSeg =
          trimmedRawSeg.includes(',') &&
          /\b(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side|adentro|por\s+dentro|dentro|inside|encima|arriba|on\s+top)\s*$/i.test(
            trimmedRawSeg
          ) &&
          !trimmedRawSeg
            .split(/\s*,\s*/)
            .slice(0, -1)
            .some((p) =>
              /\b(?:aparte|al\s+lado|on\s+(?:the\s+)?side|adentro|inside|encima|on\s+top|sin|no|without|extra|poc[oa]s?|light|dorad[oa]|en\s+(?:un|otro)\s+plato)\b/i.test(
                p
              )
            )
        const subCandidates =
          trimmedRawSeg.includes(',') && !isPlacementListSeg ? trimmedRawSeg.split(/\s*,\s*/) : [trimmedRawSeg]
        for (const subRaw of subCandidates) {
          const sub = subRaw.trim()
          if (!sub || BARE_INTERNAL_NOTE_TAG_RE.test(sub)) continue
          noteSegments.push(sub)
        }
      }
      // Deduplicar "<Condimento> aparte" cuando ya existe "<N>x <Condimento>" para sonar natural ("10 cremas y 10 sobrecitos de azúcar aparte")
      const countedTokensInNotes = noteSegments
        .map((s) => localizeCountedNoteToken(s))
        .filter((x): x is { modNorm: string; text: string } => x !== null)
      const countedModNormSet = new Set(countedTokensInNotes.map((x) => x.modNorm))
      const extractSidePlacedCountedNorm = (rawSeg: string): string | null => {
        const mSide = /^(.+?)\s+(aparte|al\s+lado|a\s+un\s+lado|por\s+separado|separad[oa]s?|on\s+(?:the\s+)?side)$/i.exec(
          rawSeg.trim()
        )
        if (!mSide) return null
        const subjN = normalizeKoreText(mSide[1].trim())
        return countedModNormSet.has(subjN) ? subjN : null
      }
      const sidePlacedCountedMods = new Set<string>()
      for (const s of noteSegments) {
        const matchedNorm = extractSidePlacedCountedNorm(s)
        if (matchedNorm) sidePlacedCountedMods.add(matchedNorm)
      }
      const allCountedShareSideSuffix =
        countedTokensInNotes.length >= 2 && countedTokensInNotes.every((x) => sidePlacedCountedMods.has(x.modNorm))
      const lastCountedNorm = countedTokensInNotes.length > 0 ? countedTokensInNotes[countedTokensInNotes.length - 1].modNorm : ''
      const sideSuffixLabel = lang === 'en' ? 'on the side' : 'aparte'

      for (const seg of noteSegments) {
        if (extractSidePlacedCountedNorm(seg)) {
          // Ya absorbido en el conteo Nx para evitar repetir "Liquid Creamer aparte y Sugar in the Raw aparte"
          continue
        }
        const countedLocalized = localizeCountedNoteToken(seg)
        if (countedLocalized) {
          const appendSideHere = allCountedShareSideSuffix
            ? countedLocalized.modNorm === lastCountedNorm
            : sidePlacedCountedMods.has(countedLocalized.modNorm)
          pushUnique(withParts, appendSideHere ? `${countedLocalized.text} ${sideSuffixLabel}` : countedLocalized.text)
          continue
        }
        const segNormForCleanup = normalizeKoreText(seg)
        if (
          /^(?:or\s+anything(?:\s+like\s+that|\s+else)?|anything\s+else|o\s+(?:algo|nada|cualquier\s+cosa)(?:\s+m[aá]s)?|ni\s+nada)$/i.test(
            segNormForCleanup
          )
        ) {
          continue
        }
        if (/^(?:plain|solo|sin\s+condimentos(?:\s+plain)?)$/i.test(segNormForCleanup)) {
          const lbl = lang === 'en' ? 'plain' : 'sin condimentos'
          if (!prepTrailingParts.includes(lang === 'en' ? 'plain' : 'solo carne')) {
            pushUnique(prepTrailingParts, lbl)
          }
          continue
        }
        if (/^(?:solo\s+carne(?:\s+plain)?|meat\s+only|all\s+meat)$/i.test(segNormForCleanup)) {
          const sinCondIdx = prepTrailingParts.indexOf('sin condimentos')
          if (sinCondIdx >= 0) prepTrailingParts.splice(sinCondIdx, 1)
          pushUnique(prepTrailingParts, lang === 'en' ? 'plain' : 'solo carne')
          continue
        }
        if (/^(?:extra|cortesia|courtesy)$/i.test(segNormForCleanup)) {
          continue
        }
        if (/^(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|separad[oa]s?|on\s+(?:the\s+)?side)$/i.test(segNormForCleanup)) {
          const placeLbl = lang === 'en' ? 'on the side' : 'aparte'
          if (withParts.length > 0) {
            const lastIdx = withParts.length - 1
            if (!/\b(?:aparte|on\s+the\s+side)\b/i.test(withParts[lastIdx])) {
              withParts[lastIdx] = `${withParts[lastIdx]} ${placeLbl}`
            }
          } else if (!/\b(?:aparte|on\s+the\s+side)\b/i.test(baseText)) {
            pushUnique(prepTrailingParts, placeLbl)
          }
          continue
        }
        // v1.6.45 (131428): "Adentro" / "Inside" es ubicación de ingredientes, jamás un ingrediente ("with onions, cilantro, and Adentro")
        if (/^(?:adentro|por\s+dentro|dentro|inside)$/i.test(segNormForCleanup)) {
          const insideLbl = lang === 'en' ? 'inside' : 'adentro'
          if (withParts.length > 0) {
            const lastIdx = withParts.length - 1
            if (!/\b(?:adentro|inside)\b/i.test(withParts[lastIdx])) {
              withParts[lastIdx] = `${withParts[lastIdx]} ${insideLbl}`
            }
          } else {
            pushUnique(prepTrailingParts, insideLbl)
          }
          continue
        }
        if (/^(?:orden|order)\s*#?\d+$/i.test(seg.trim())) {
          pushUnique(prepTrailingParts, lang === 'en' ? `for ${seg.trim()}` : `para la ${seg.trim()}`)
        } else if (/^(?:scrambled|sunny\s+side\s+up|over\s+easy|medium\s+well|well\s+done)$/i.test(normalizeKoreText(seg))) {
          pushUnique(prepTrailingParts, localizePlacedNoteSegment(seg))
        } else if (/^no\s+yolk$/i.test(normalizeKoreText(seg))) {
          pushUnique(withoutParts, lang === 'en' ? 'yolk' : 'yema')
        } else if (/^(?:sin|no|without)\s+/i.test(seg)) {
          const remSubj = seg.replace(/^(?:sin|no|without)\s+/i, '').trim()
          const remSubjNorm = normalizeKoreText(remSubj)
          const localizedRem = /^(?:tomates?|jitomates?|tomato(?:es)?)$/.test(remSubjNorm)
            ? lang === 'en' ? 'tomato' : 'tomate'
            : /^(?:cebollas?|onions?)$/.test(remSubjNorm)
              ? lang === 'en' ? 'onion' : 'cebolla'
              : /^cilantro$/.test(remSubjNorm)
                ? 'cilantro'
                : /^(?:crema|sour\s*cream)$/.test(remSubjNorm)
                  ? lang === 'en' ? 'sour cream' : 'crema'
                  : /^(?:guacamole|guac|aguacate|avocado)$/.test(remSubjNorm)
                    ? 'guacamole'
                    : /^(?:queso|cheese)$/.test(remSubjNorm)
                      ? lang === 'en' ? 'cheese' : 'queso'
                      : /^(?:mayonesa|mayo)$/.test(remSubjNorm)
                        ? lang === 'en' ? 'mayo' : 'mayonesa'
                        : /^(?:yema|yolk)$/.test(remSubjNorm)
                          ? lang === 'en' ? 'yolk' : 'yema'
                          : /^(?:jamon|ham)$/.test(remSubjNorm)
                            ? lang === 'en' ? 'ham' : 'jamón'
                            : /^(?:salchichas?|wieners?|hot\s*dogs?)$/.test(remSubjNorm)
                              ? lang === 'en' ? 'wiener' : 'salchicha'
                              : /^(?:milanesa|breaded\s+steak)$/.test(remSubjNorm)
                                ? lang === 'en' ? 'breaded steak' : 'milanesa'
                                : /^(?:limon(?:es)?|limes?)$/.test(remSubjNorm)
                                  ? lang === 'en' ? 'limes' : 'limones'
                                  : /^(?:jalapenos?(?:\s+en\s+vinagre)?|pickled\s+jalapenos?)$/.test(remSubjNorm)
                                    ? lang === 'en' ? 'jalapeños' : 'jalapeños'
                                    : /^(?:tortillas?)$/.test(remSubjNorm)
                                      ? 'tortilla'
                                      : /^(?:salsa|chile)$/.test(remSubjNorm)
                                        ? 'salsa'
                                        : /^(?:lechugas?|lettuce)$/.test(remSubjNorm)
                                          ? lang === 'en' ? 'lettuce' : 'lechuga'
                                          : /^(?:hielo|ice)$/.test(remSubjNorm)
                                            ? lang === 'en' ? 'ice' : 'hielo'
                                            : /^(?:frijol(?:es)?|beans?)$/.test(remSubjNorm)
                                              ? lang === 'en' ? 'beans' : 'frijoles'
                                              : /^(?:arroz|rice)$/.test(remSubjNorm)
                                                ? lang === 'en' ? 'rice' : 'arroz'
                                                : /^(?:salsa\s+roja|red\s+salsa)$/.test(remSubjNorm)
                                                  ? lang === 'en' ? 'red salsa' : 'salsa roja'
                                                  : /^(?:salsa\s+verde|green\s+salsa)$/.test(remSubjNorm)
                                                    ? lang === 'en' ? 'green salsa' : 'salsa verde'
                                                    : remSubj
          pushUnique(withoutParts, localizedRem)
        } else if (
          /^(?:en\s+(?:un\s+|el\s+mismo\s+|otro\s+)?plato(?:\s+separado)?|en\s+platos?\s+separados?|en\s+(?:una\s+)?bolsas?\s+separadas?|en\s+aluminio|in\s+(?:a\s+)?separate\s+(?:plate|plates|bag|bags|container|containers|box|boxes)|separate\s+(?:plate|plates|bag|bags|container|containers))$/i.test(
            segNormForCleanup
          )
        ) {
          pushUnique(prepTrailingParts, localizePlacedNoteSegment(seg.trim().replace(/^En\b/, 'en')))
        } else {
          pushUnique(withParts, localizePlacedNoteSegment(seg))
        }
      }
    }
  }

  const clauses: string[] = [baseText]
  if (withParts.length > 0) {
    clauses.push(lang === 'en' ? `with ${joinNaturalList(withParts, 'en')}` : `con ${joinNaturalList(withParts, 'es')}`)
  }
  if (withoutParts.length > 0) {
    clauses.push(
      lang === 'en'
        ? `without ${joinNaturalList(withoutParts, 'en', 'or')}`
        : `sin ${joinNaturalList(withoutParts, 'es', 'ni')}`
    )
  }
  if (prepTrailingParts.length > 0) {
    clauses.push(joinNaturalList(prepTrailingParts, lang))
  }
  return clauses
    .join(' ')
    .replace(/\b(aparte)(?:\s+aparte)+\b/gi, '$1')
    .replace(/\b(on\s+the\s+side)(?:\s+on\s+the\s+side)+\b/gi, '$1')
}

/**
 * Formatea centavos USD en español hablado natural sin símbolo "$" ni punto decimal
 * (ej. 4237 -> "42 dólares con 37 centavos", 4200 -> "42 dólares", 101 -> "1 dólar con 1 centavo").
 */
export function formatKoreSpokenUsdEs(cents: number): string {
  const safe = Math.max(0, Math.round(Number(cents) || 0))
  const dollars = Math.floor(safe / 100)
  const remCents = safe % 100
  const dollarWord = dollars === 1 ? 'dólar' : 'dólares'
  if (remCents === 0) return `${dollars} ${dollarWord}`
  const centWord = remCents === 1 ? 'centavo' : 'centavos'
  if (dollars === 0) return `${remCents} ${centWord}`
  return `${dollars} ${dollarWord} con ${remCents} ${centWord}`
}

/**
 * Política activa del dueño (2026-12-11, ampliada 2026-12-14): en Drive-Thru ser ágil, no retener
 * al cliente en el poste y NO leer el total de oficio; PERO si el cliente pregunta explícitamente
 * por el costo o total de su orden, SÍ dárselo al instante con impuesto estimado.
 */
export const KORE_SPEAK_TOTAL_AT_SPEAKER_POST = false

/**
 * Detecta si el cliente preguntó explícitamente cuánto cuesta o cuál es el total de su orden
 * (ES/EN, tolerante a acentos y variaciones coloquiales de Drive-Thru; excluye preguntas de precio
 * de un solo platillo como "¿cuánto cuesta un taco?" o preguntas de tiempo como "¿cuánto tarda?").
 */
export function customerAskedOrderTotal(text?: string | null): boolean {
  const clean = String(text ?? '').trim()
  if (!clean) return false
  const norm = clean
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
  if (!norm) return false

  // Español: preguntas directas de total / costo de la orden / cuenta
  if (
    /\b(?:en\s+)?cuanto\s+(?:es|seria)(?!\s+(?:un|una|unos|unas|el|la|los|las)\s+(?!total\b|costo\b|orden\b|pedido\b|cuenta\b))\b/.test(
      norm
    ) ||
    /\b(?:en\s+)?cuanto\s+(?:va\s+a\s+(?:ser|salir)|viene\s+siendo|me\s+va\s+a\s+salir|me\s+sale|me\s+salio|salio|queda|quedo|llevo|debo|le\s+debo|te\s+debo|hay\s+que\s+pagar|tengo\s+que\s+pagar|voy\s+a\s+pagar)\b/.test(
      norm
    ) ||
    /\bde\s+cuanto\s+(?:es|seria|va\s+a\s+ser)\b/.test(norm) ||
    /\b(?:en\s+)?cuanto\s+va(?:\s+(?:mi\s+orden|la\s+orden|mi\s+pedido|el\s+pedido|la\s+cuenta|el\s+total|todo|ahorita|en\s+total|con\s+(?:tax|impuesto)))?(?=\s*$|\s*[?.!,]|\s+(?:mi|la|el|todo|ahorita|en|con)\b)/.test(
      norm
    ) ||
    /\b(?:en\s+)?cuanto\s+(?:sale|me\s+cuesta|cuesta)(?=\s*[?.!,]*$|\s+(?:mi\s+orden|la\s+orden|mi\s+pedido|el\s+pedido|la\s+cuenta|todo|esto|eso|en\s+total|por\s+todo|con\s+(?:tax|impuesto))\b)/.test(
      norm
    ) ||
    /\b(?:cual\s+es|que\s+(?:es|sera|seria)|dime|digame|me\s+(?:puede(?:s)?\s+)?(?:dar|decir|das|dices|dice))\s+(?:el\s+|mi\s+)?(?:total|costo|precio\s+(?:total|de\s+(?:mi|la)\s+(?:orden|cuenta|pedido)))\b/.test(
      norm
    ) ||
    /\b(?:costo|precio\s+total|total)\s+de\s+(?:mi|la)\s+(?:orden|cuenta|pedido)\b/.test(norm) ||
    /\b(?:que|cual)\s+costo\s+tiene\s+(?:mi|la)\s+(?:orden|pedido)\b/.test(norm) ||
    /\btotal\s+(?:a\s+pagar|con\s+(?:tax|impuesto))\b/.test(norm) ||
    /^(?:y\s+)?(?:el|mi)\s+total\s*[?.!]*$/.test(norm)
  ) {
    return true
  }

  // Inglés: preguntas directas o indirectas de total / costo de la orden
  if (
    /\b(?:what(?:'s|\s+is|\s+would\s+be)?|can\s+(?:i\s+get|you\s+(?:tell|give)\s+me)|tell\s+me|give\s+me)\s+(?:my|the)\s+(?:order\s+)?(?:total|total\s+cost|cost\s+of\s+(?:my|the)\s+order)\b/.test(
      norm
    ) ||
    /\b(?:cost|price)\s+of\s+(?:my|the)\s+order\b/.test(norm) ||
    /\bhow\s+much\s+(?:is\s+(?:it|that|my\s+order|the\s+order|everything|all\s+of\s+(?:that|this)|the\s+total|my\s+total)|(?:my\s+order|the\s+order|it|that|everything|the\s+total|my\s+total)\s+(?:is|will\s+be|would\s+be|costs?|comes?\s+(?:out\s+)?to)|will\s+(?:it|that)\s+be|would\s+(?:it|that)\s+be|does\s+(?:it|that|my\s+order|the\s+order|everything)\s+(?:cost|come\s+(?:out\s+)?to)|do\s+i\s+owe|am\s+i\s+at|so\s+far)\b/.test(
      norm
    ) ||
    /\bwhat\s+does\s+(?:it|that|my\s+order|the\s+order|everything)\s+come\s+(?:out\s+)?to\b/.test(norm) ||
    /\bwhat\s+do\s+i\s+owe\b/.test(norm) ||
    /^(?:and\s+)?(?:my|the)\s+total\s*[?.!]*$/.test(norm)
  ) {
    return true
  }

  return false
}

function resolveCustomerAskedTotal(opts?: KoreToolOptions): boolean {
  if (opts?.customerAskedTotal === true) return true
  if (opts?.customerAskedTotal === false) return false
  const turns = Array.isArray(opts?.sessionCustomerTurns) ? opts.sessionCustomerTurns : []
  if (turns.length === 0) return false
  return customerAskedOrderTotal(turns[turns.length - 1])
}

/**
 * Construye el resumen hablado completo de la orden con el 100% de los modificadores y condimentos solicitados.
 */
export function formatKoreSpokenOrderReadback(
  state: KoreOrderState,
  opts?: {
    lang?: 'es' | 'en'
    taxRatePct?: number | null
    includeTotal?: boolean
    fastSendoff?: boolean
    applyTacoTuesday?: boolean
    now?: Date
  }
): { lineReadbacks: string[]; itemsReadback: string; fullConfirmScript: string } {
  const lang: 'es' | 'en' = opts?.lang === 'en' ? 'en' : 'es'
  const includeTotal =
    typeof opts?.includeTotal === 'boolean' ? opts.includeTotal : KORE_SPEAK_TOTAL_AT_SPEAKER_POST
  const fastSendoff = opts?.fastSendoff === true
  const consolidatedState = consolidateIdenticalOrderLines(state)
  const lineReadbacks = (consolidatedState.lines || []).map((l) => formatKoreSpokenLineReadback(l, lang))
  let groupedReadbacks = lineReadbacks
  let sharedSuffix = ''
  if (lineReadbacks.length >= 2) {
    const sharedCandidates = lang === 'en'
      ? ['with condiments and salsa on the side', 'with Condimentos y salsa aparte', 'on the side']
      : ['con condimentos y salsa aparte', 'con Condimentos y salsa aparte', 'con todo aparte', 'aparte']
    for (const cand of sharedCandidates) {
      const rx = new RegExp(`\\s+${cand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
      if (lineReadbacks.every((rb) => rx.test(rb))) {
        groupedReadbacks = lineReadbacks.map((rb) => rb.replace(rx, '').trim())
        sharedSuffix = lang === 'en'
          ? `, all ${cand.replace(/^with\s+/i, 'with ')}`
          : `, todo ${cand.replace(/^con\s+/i, 'con ')}`
        break
      }
    }
  }
  const itemsReadback =
    groupedReadbacks.length === 0
      ? ''
      : groupedReadbacks.length === 1
        ? `${groupedReadbacks[0]}${sharedSuffix}`
        : lang === 'en'
          ? `${groupedReadbacks.slice(0, -1).join('; ')}; and ${groupedReadbacks[groupedReadbacks.length - 1]}${sharedSuffix}`
          : `${groupedReadbacks.slice(0, -1).join('; ')}; ${/^(?:i|hi(?![aeo]))/i.test(groupedReadbacks[groupedReadbacks.length - 1]) ? 'e' : 'y'} ${groupedReadbacks[groupedReadbacks.length - 1]}${sharedSuffix}`
  const hasTax = opts?.taxRatePct !== undefined && opts?.taxRatePct !== null
  const totals = computeKoreTotals(
    state,
    hasTax ? Number(opts!.taxRatePct) : 0,
    opts?.applyTacoTuesday ? { applyTacoTuesday: true, now: opts.now } : undefined
  )
  const targetCents = hasTax ? totals.totalCents : totals.subtotalCents
  const amountLabelEn = formatKoreUsd(targetCents)
  const amountLabelEs = formatKoreSpokenUsdEs(targetCents)
  const fullConfirmScript =
    lineReadbacks.length === 0
      ? ''
      : fastSendoff
        ? includeTotal
          ? lang === 'en'
            ? hasTax
              ? `Awesome! I've got: ${itemsReadback}. Your estimated total with tax is ${amountLabelEn}. Thank you so much, please pull forward to the window!`
              : `Awesome! I've got: ${itemsReadback}. Your subtotal is ${amountLabelEn} plus tax. Thank you so much, please pull forward to the window!`
            : hasTax
              ? `¡Perfecto! Tengo: ${itemsReadback}. Su total estimado con impuesto es de ${amountLabelEs}. ¡Muchas gracias, pase a la ventanilla por favor!`
              : `¡Perfecto! Tengo: ${itemsReadback}. Su subtotal es de ${amountLabelEs} más impuesto. ¡Muchas gracias, pase a la ventanilla por favor!`
          : lang === 'en'
            ? `Awesome! I've got: ${itemsReadback}. Thank you so much, please pull forward to the window!`
            : `¡Perfecto! Tengo: ${itemsReadback}. ¡Muchas gracias, pase a la ventanilla por favor!`
        : includeTotal
          ? lang === 'en'
            ? hasTax
              ? `Got it: ${itemsReadback}. Your estimated total with tax is ${amountLabelEn}. Does everything look right?`
              : `Got it: ${itemsReadback}. Your subtotal is ${amountLabelEn} plus tax. Does everything look right?`
            : hasTax
              ? `Perfecto, tengo: ${itemsReadback}. Su total estimado con impuesto es de ${amountLabelEs}. ¿Está todo correcto?`
              : `Perfecto, tengo: ${itemsReadback}. Su subtotal es de ${amountLabelEs} más impuesto. ¿Está todo correcto?`
          : lang === 'en'
            ? `Got it: ${itemsReadback}. Does everything look right?`
            : `Perfecto, tengo: ${itemsReadback}. ¿Está todo correcto?`
  return { lineReadbacks, itemsReadback, fullConfirmScript }
}

function orderSummary(state: KoreOrderState, opts?: KoreToolOptions): Record<string, unknown> {
  const hasTax =
    opts?.taxRatePct !== undefined &&
    opts?.taxRatePct !== null &&
    Number.isFinite(Number(opts.taxRatePct)) &&
    Number(opts.taxRatePct) >= 0 &&
    Number(opts.taxRatePct) <= MAX_TAX_RATE_PCT
  const applyTacoTuesday = opts?.applyTacoTuesday ?? true
  const totals = computeKoreTotals(
    state,
    hasTax ? Number(opts!.taxRatePct) : 0,
    applyTacoTuesday ? { applyTacoTuesday: true, now: opts?.now } : undefined
  )
  const sessionKind: KoreSessionKind = state.sessionKind === 'driver_pickup' ? 'driver_pickup' : 'customer_order'
  const summary: Record<string, unknown> = {
    status: state.status,
    session_kind: sessionKind,
    ticket: state.lines.map(formatKoreTicketLine),
    item_count: totals.itemCount,
    subtotal: formatKoreUsd(totals.subtotalCents),
    ...(totals.discountCents && totals.discountCents > 0
      ? {
          discount_cents: totals.discountCents,
          discount: formatKoreUsd(totals.discountCents),
          promo_applied: 'Taco Tuesday'
        }
      : {})
  }
  const wantSpokenReadback = Boolean(opts?.includeSpokenReadback || opts?.includeTicketCheaperAlternatives)
  if (wantSpokenReadback && sessionKind === 'customer_order' && state.lines.length > 0 && state.status !== 'cancelled') {
    const readback = formatKoreSpokenOrderReadback(state, {
      lang: opts?.lang,
      taxRatePct: opts?.taxRatePct,
      applyTacoTuesday,
      now: opts?.now
    })
    summary.spoken_line_readbacks = readback.lineReadbacks
    summary.spoken_items_summary = readback.itemsReadback
  }
  if (state.status !== 'cancelled' && state.driverPickup && state.driverPickup.orders.length > 0) {
    summary.driver_pickup = {
      platform: state.driverPickup.platform,
      pickup_count: state.driverPickup.orders.length,
      orders: state.driverPickup.orders,
      ...(state.driverPickup.notes ? { notes: state.driverPickup.notes } : {})
    }
    if (sessionKind === 'customer_order' && state.lines.length > 0) {
      summary.hybrid_driver_order = true
    }
  }
  if (hasTax) {
    summary.tax_estimated = formatKoreUsd(totals.taxCents)
    summary.total = formatKoreUsd(totals.totalCents)
    if (sessionKind === 'customer_order' && state.lines.length > 0 && state.status !== 'cancelled') {
      summary.spoken_total_es = formatKoreSpokenUsdEs(totals.totalCents)
      summary.spoken_total_en = formatKoreUsd(totals.totalCents)
      summary.total_includes_estimated_tax = true
    }
  } else {
    summary.total_before_tax = formatKoreUsd(totals.subtotalCents)
    if (sessionKind === 'customer_order' && state.lines.length > 0 && state.status !== 'cancelled') {
      summary.spoken_total_es = formatKoreSpokenUsdEs(totals.subtotalCents)
      summary.spoken_total_en = formatKoreUsd(totals.subtotalCents)
      summary.total_includes_estimated_tax = false
    }
  }
  if (state.status !== 'cancelled' && state.lines.some((l) => l.needsSalsaChoice === true)) {
    summary.pending_salsa_choice = state.lines
      .filter((l) => l.needsSalsaChoice === true)
      .map((l) => ({ line_id: l.lineId, item: l.name, quantity: l.quantity }))
  }
  if (opts?.includeTicketCheaperAlternatives && opts?.menu?.length && state.status !== 'cancelled' && state.lines.length > 0) {
    const alts = collectTicketCheaperRegularAlternatives(state.lines, opts.menu, opts.lang)
    if (alts.length > 0) {
      summary.cheaper_regular_alternative = alts[0]
      if (alts.length > 1) summary.cheaper_regular_alternatives = alts
    }
  }
  return summary
}

function ok(state: KoreOrderState, action: string, message: string, opts?: KoreToolOptions, extra?: Record<string, unknown>): KoreToolOutcome {
  return { state, result: { ok: true, action, message, ...(extra || {}), ...orderSummary(state, opts) } }
}

function fail(state: KoreOrderState, code: string, message: string, opts?: KoreToolOptions, extra?: Record<string, unknown>): KoreToolOutcome {
  const activeLinesLen = Array.isArray(state?.lines) ? state.lines.length : 0
  return {
    state,
    result: {
      ok: false,
      item_added: false,
      cart_lines_count: activeLinesLen,
      CRITICAL_VOICE_RULE:
        'ITEM WAS NOT ADDED TO CART. Ask ONLY the clarification question in message/error and NEVER say Anotado or confirm the item until ok is true.',
      error_code: code,
      message,
      ...(extra || {}),
      ...orderSummary(state, opts)
    }
  }
}

function suggestionList(items: KoreMenuItem[]): Array<{ name: string; price: string }> {
  return items.slice(0, 6).map((it) => ({ name: it.name, price: formatKoreUsd(toKoreCents(it.price)) }))
}

function normalizeState(state: KoreOrderState | null | undefined): KoreOrderState {
  const lines = Array.isArray(state?.lines) ? state!.lines.filter(Boolean) : []
  const status: KoreOrderStatus =
    state?.status === 'confirmed' || state?.status === 'cancelled' ? state.status : 'building'
  const hasDriverPickupObj = Boolean(
    state?.driverPickup &&
      typeof state.driverPickup === 'object' &&
      Array.isArray(state.driverPickup.orders)
  )
  const hasDriverOrders = Boolean(hasDriverPickupObj && state!.driverPickup!.orders.length > 0)
  const sessionKind: KoreSessionKind =
    lines.length === 0 && (state?.sessionKind === 'driver_pickup' || hasDriverOrders)
      ? 'driver_pickup'
      : 'customer_order'
  const maxExisting = lines.reduce((acc, l) => {
    const m = /^L(\d+)$/.exec(String(l.lineId || ''))
    return m ? Math.max(acc, Number(m[1])) : acc
  }, 0)
  const next = Number.isInteger(state?.nextLineNumber) && (state!.nextLineNumber as number) > maxExisting ? (state!.nextLineNumber as number) : maxExisting + 1
  const cancelReason = status === 'cancelled' ? sanitizeNotes(state?.cancelReason) : undefined
  const cashierIntervention = sanitizeKoreCashierIntervention(state?.cashierIntervention)
  const currentVersion = Number.isInteger(state?.version) ? (state!.version as number) : 0
  const confirmedAtVersion =
    status === 'confirmed' && Number.isInteger(state?.confirmedAtVersion)
      ? (state!.confirmedAtVersion as number)
      : null
  const lane = state?.lane === 1 || state?.lane === 2 ? state.lane : state?.lane === null ? null : undefined
  const clampSubOrder = (v: unknown): number => {
    const n = Number(v)
    if (!Number.isFinite(n)) return 1
    return Math.min(4, Math.max(1, Math.trunc(n)))
  }
  const maxLineSubOrder = lines.reduce((acc, l) => Math.max(acc, clampSubOrder(l.subOrder)), 1)
  const activeSubOrder = clampSubOrder(state?.activeSubOrder)
  const expectedSubOrders = Math.min(4, Math.max(clampSubOrder(state?.expectedSubOrders), activeSubOrder, maxLineSubOrder))
  let dismissedCategoryAtTurn: Record<string, number> | undefined
  if (status !== 'cancelled' && state?.dismissedCategoryAtTurn && typeof state.dismissedCategoryAtTurn === 'object') {
    const cleanMap: Record<string, number> = {}
    for (const [k, v] of Object.entries(state.dismissedCategoryAtTurn)) {
      if (k && typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        cleanMap[k] = Math.trunc(v)
      }
    }
    if (Object.keys(cleanMap).length > 0) dismissedCategoryAtTurn = cleanMap
  }
  return {
    lines,
    status,
    sessionKind,
    driverPickup:
      hasDriverOrders && (sessionKind === 'driver_pickup' || status !== 'cancelled')
        ? state!.driverPickup!
        : null,
    nextLineNumber: next,
    version: currentVersion,
    confirmedAtVersion,
    expectedSubOrders,
    activeSubOrder,
    ...(lane !== undefined ? { lane } : {}),
    ...(cancelReason ? { cancelReason } : {}),
    ...(cashierIntervention ? { cashierIntervention } : {}),
    ...(dismissedCategoryAtTurn ? { dismissedCategoryAtTurn } : {})
  }
}

function parseQuantity(value: unknown, fallback: number | null): { qty: number | null; error?: string } {
  const effective = value === undefined || value === null || value === '' ? fallback : value
  if (effective === null || effective === undefined) return { qty: null }
  const n = typeof effective === 'number' ? effective : Number(String(effective).trim())
  if (!Number.isFinite(n) || !Number.isInteger(n)) return { qty: null, error: `Quantity must be a whole number (got "${String(effective)}").` }
  if (n < 1) return { qty: null, error: `Quantity must be at least 1 (got ${n}). Use remove_item to delete a line.` }
  if (n > KORE_MAX_LINE_QUANTITY) return { qty: null, error: `Quantity ${n} exceeds the drive-thru limit of ${KORE_MAX_LINE_QUANTITY} per line.` }
  return { qty: n }
}

function sanitizeNotes(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const s = String(value)
    .replace(/(?:\b(?:an[oó]ta(?:lo|me)?|pon(?:lo|me)?|escr[ií]be(?:lo)?|ap[uú]nta(?:lo)?)\s+)?\ben\s+(?:el|un)\s+papelitos?\b/gi, '')
    .replace(/\bpapelitos?\s+para\s+tortas?\b/gi, 'ensalada')
    .replace(/\b(?:el|los)\s+papelitos?\b/gi, 'la ensalada')
    .replace(/\bun(?:os)?\s+papelitos?\b/gi, 'ensalada')
    .replace(/\bpapelitos?\b/gi, 'ensalada')
    .replace(/(?:\s*[;—,-]\s*|\b)(?:or\s+anything(?:\s+like\s+that|\s+else)?|anything\s+else|o\s+(?:algo|nada|cualquier\s+cosa)(?:\s+m[aá]s)?|ni\s+nada)\s*$/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/^[,;&\s—-]+|[,;&\s—-]+$/g, '')
    .trim()
    .slice(0, 140)
  return s || undefined
}

function parseArgs(args: unknown): Record<string, any> {
  if (!args) return {}
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args)
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }
  return typeof args === 'object' ? (args as Record<string, any>) : {}
}

function totalPieces(lines: KoreOrderLine[]): number {
  return lines.reduce((a, l) => a + (Number.isInteger(l.quantity) ? l.quantity : 0), 0)
}

function bump(state: KoreOrderState, lines: KoreOrderLine[], extra?: Partial<KoreOrderState>): KoreOrderState {
  const nextVersion = (state.version || 0) + 1
  const merged: KoreOrderState = { ...state, ...extra, lines, version: nextVersion }
  // `cancelReason` solo vive mientras la orden siga cancelada (ej. "EBT: pasa al comedor"); cualquier reapertura lo limpia.
  if (merged.status !== 'cancelled') delete merged.cancelReason
  if (merged.status === 'cancelled') delete merged.dismissedCategoryAtTurn
  // Cualquier mutación que regrese a 'building' o 'cancelled' invalida la confirmación previa del total.
  if (merged.status !== 'confirmed') {
    merged.confirmedAtVersion = null
  }
  return merged
}

function reopenWarning(state: KoreOrderState): string | null {
  return state.status === 'confirmed'
    ? 'The order was confirmed before; it is now re-opened. State clearly the updated modifiers/condiments requested by the customer (see spoken_items_summary) and confirm whether the order looks right.'
    : null
}

function findLine(state: KoreOrderState, lineId: unknown): KoreOrderLine | undefined {
  const id = String(lineId ?? '')
    .trim()
    .toUpperCase()
    .replace(/^#\s*/, 'L')
    .replace(/^LINE\s*/, 'L')
    .replace(/^L\s+(\d+)$/, 'L$1')
    .replace(/^(\d+)$/, 'L$1')
  return state.lines.find((l) => String(l.lineId).toUpperCase() === id)
}

// ---------------------------------------------------------------------------
// Herramientas
// ---------------------------------------------------------------------------

const NATURAL_REGULAR_TIER_CONFIRM_RE =
  /\b(?:however\s+(?:it|they)\s+(?:(?:usually|normally|regularly|typically)\s+)?comes?|(?:just\s+)?as\s+(?:it|they)\s+(?:(?:usually|normally)\s+)?comes?|the\s+(?:normal|standard|usual|basic)\s+ones?|just\s+(?:the\s+)?(?:normal|standard|regular|plain)(?:\s+ones?)?|como\s+vienen?(?:\s+normal(?:es)?)?|normal(?:es|it[oa]s?)?|sencill(?:[oa]s?|it[oa]s?)?)\b/i
const STANDALONE_SUPER_HINT_RE = /^\s*(?:haz(?:lo|la)?\s+|make\s+it\s+|cambiar?\s+a\s+)?(?:s[uú]per|suprem[oa]s?|supreme)\s*[.!?]*\s*$/i
const STANDALONE_REGULAR_HINT_RE =
  /^\s*(?:haz(?:lo|la)?\s+|make\s+it\s+|cambiar?\s+a\s+)?(?:regular|regulares|sencill(?:[oa]s?|it[oa]s?)?|normal(?:es|it[oa]s?)?|standard|como\s+vienen?(?:\s+normal(?:es)?)?|however\s+(?:it|they)\s+(?:(?:usually|normally)\s+)?comes?|(?:just\s+)?as\s+(?:it|they)\s+(?:(?:usually|normally)\s+)?comes?|the\s+(?:normal|standard|usual)\s+ones?|just\s+normal)\s*[.!?]*\s*$/i
const CONTAINS_POSITIVE_SUPER_WORD_RE = /(?<!\b(?:no|not|sin|nada|ni)\s+)\b(?:s[uú]per(?:\b|(?=(?:burritos?|quesadillas?|mulitas?|nachos?|tortas?|tacos?|sopes?|platos?)\b))|suprem[oa]s?\b|supreme\b)/i

function hasPositiveSuperWord(text: string): boolean {
  const rawClauses = String(text ?? '')
    .split(/[,.;!?]+/)
    .map((c) => normalizeKoreText(c))
    .filter(Boolean)
  if (rawClauses.length === 0) return false
  for (const clauseNorm of rawClauses) {
    if (!/\b(?:super|suprem[oa]s?|supreme)\b/.test(clauseNorm)) continue
    // Excluir negaciones directas dentro de la misma cláusula (ej. "no lo quiero super", "no quiero nada super", "en vez de super")
    // sin cruzar "ya no" de cancelación previa ni verbos/conectores de reemplazo ("cámbiamelo por una super mulita", "mejor dame un super burrito").
    const strippedNeg = clauseNorm
      .replace(/(?<!\bya\s)\bno\s+(?:(?:lo|la|los|las)\s+)?quiero\s+(?:nada\s+)?(?:super|suprem[oa]s?|supreme)\b/g, ' ')
      .replace(/\bdont\s+want(?:\s+it)?\s+(?:super|suprem[oa]s?|supreme)\b/g, ' ')
      .replace(
        /(?<!\bya\s)\b(?:no|not|sin|nada|ni|en\s+vez\s+de|instead\s+of)(?:\s+(?!(?:cambia\w*|mejor|dame|deme|quiero|quisiera|ponme|ponle|agrega\w*|por|sino|pero|instead|give|make|swap|switch|replace)\b)[a-z]+){0,3}\s+(?:super|suprem[oa]s?|supreme)\b/g,
        ' '
      )
      .replace(/\bsuper\s+nachos?\b/g, ' ')
    if (/\b(?:super|suprem[oa]s?|supreme)\b/.test(strippedNeg)) {
      return true
    }
  }
  return false
}

export function findSuperCounterpartInMenu(regularItem: KoreMenuItem, menu: KoreMenuItem[]): KoreMenuItem | null {
  if (/^super\b/i.test(regularItem.name) || /^meat\s+only\s+super\b/i.test(regularItem.name)) return null
  if (/^meat\s+only\s+burrito\b/i.test(regularItem.name)) {
    const targetMeatOnlyNorm = normalizeKoreText(regularItem.name.replace(/^meat\s+only\s+burrito\b/i, 'Meat Only Super Burrito'))
    return menu.find((m) => normalizeKoreText(m.name) === targetMeatOnlyNorm) || null
  }
  if (!/^(?:burrito|quesadilla|mulita)\b/i.test(regularItem.name)) return null
  const targetNorm = normalizeKoreText(`Super ${regularItem.name}`)
  const exact = menu.find((m) => normalizeKoreText(m.name) === targetNorm)
  if (exact) return exact
  // Fallback insensible al orden de tokens (ej. "Burrito Beans/Cheese/Rice" <-> "Super Burrito Beans/Rice/Cheese")
  const targetSig = koreCanonicalTokens(`Super ${regularItem.name}`).sort().join('|')
  return menu.find((m) => /^super\s+/i.test(m.name) && koreCanonicalTokens(m.name).sort().join('|') === targetSig) || null
}

export function findRegularCounterpartInMenu(superItem: KoreMenuItem, menu: KoreMenuItem[]): KoreMenuItem | null {
  if (/^meat\s+only\s+super\s+burrito\b/i.test(superItem.name)) {
    const targetMeatOnlyNorm = normalizeKoreText(superItem.name.replace(/^meat\s+only\s+super\s+burrito\b/i, 'Meat Only Burrito'))
    return menu.find((m) => normalizeKoreText(m.name) === targetMeatOnlyNorm) || null
  }
  if (!/^super\s+(?:burrito|quesadilla|mulita)\b/i.test(superItem.name)) return null
  const stripped = superItem.name.replace(/^super\s+/i, '').trim()
  const targetNorm = normalizeKoreText(stripped)
  const exact = menu.find((m) => normalizeKoreText(m.name) === targetNorm)
  if (exact) return exact
  const targetSig = koreCanonicalTokens(stripped).sort().join('|')
  return menu.find((m) => !/^super\s+/i.test(m.name) && koreCanonicalTokens(m.name).sort().join('|') === targetSig) || null
}

const SINGLE_SIZE_BOTTLED_OR_HOT_DRINK_RE =
  /\b(?:mexican|mexicana|mexicano|jarritos?|bottled?\s+water|water\s+bottle|sangria|sidral|boing|snapple|topo\s+chico|gatorade|monster|red\s+bull|coffee|cafe|champurrado|olla|box|can|bottle|botella|lata|vidrio)\b/i

const AGUA_FRESCA_FLAVOR_RE = /\b(?:horchata|jamaica|tamarindo|pina|hibiscus)\b/i

const MULTI_SIZE_COLD_DRINK_FLAVOR_RE =
  /\b(?:horchata|jamaica|tamarindo|pina|hibiscus|lemonade|limonada|coke|coca|diet\s+coke|coke\s+zero|sprite|fanta|orange\s+fanta|strawberry\s+fanta|iced\s+tea|fountain)\b/i

const UNAVAILABLE_DRINK_BRAND_RE =
  /\b(?:dr\.?\s*peppers?|pepsis?|mountain\s*dews?|mtn\s*dews?|root\s*beers?|barqs?|a\s*(?:&|and)\s*w|sierra\s*mist|starry|7\s*up|seven\s*up|squirts?|mr\.?\s*pibbs?|pibbs?|mello\s*yello|ginger\s*ales?|canada\s*dry|schweppes|powerades?|gatorades?|monsters?|red\s*bulls?|arizonas?|snapples?|jarritos?|sangrias?|sidral(?:es)?|boings?|topo\s*chicos?|mexican\s*cokes?|cocas?\s+mexicanas?)\b/i

const UNAVAILABLE_JUICE_RE = /\b(?:jugos?|juices?|licuados?|smoothies?|batidos?|zumos?)\b/i
const ALLOWED_JUGO_EXEMPTION_RE = /\b(?:pina|pineapple|frijol(?:es)?|bean|beans|caldo|birria|consome|carne)\b/i
const SPECIFIC_UNAVAILABLE_JUICE_FLAVOR_RE =
  /\b(?:naranja|orange|manzana|apple|mango|uva|grape|zanahoria|carrot|verde|green|toronja|grapefruit|arandano|cranberry|fresa|strawberry|guayaba|guava|durazno|peach|sandia|watermelon|melon|papaya|platano|banana|betabel|beet|apio|celery|clamato|tomate|tomato|licuados?|smoothies?|batidos?)\b/i

function isUnavailableJuiceQuery(rawQuery: string): boolean {
  const norm = normalizeKoreText(rawQuery)
  if (!norm || !UNAVAILABLE_JUICE_RE.test(norm)) return false
  if (ALLOWED_JUGO_EXEMPTION_RE.test(norm)) return false
  return true
}

function buildUnavailableJuiceFailure(
  state: KoreOrderState,
  menu: KoreMenuItem[],
  rawQuery: string,
  opts?: KoreToolOptions
): KoreToolOutcome {
  const norm = normalizeKoreText(rawQuery)
  const thirdLang = opts?.thirdLanguage || null
  const isEn = opts?.lang === 'en'
  const realColdDrinks = menu.filter((m) => /^medium\s+drinks$/i.test(m.category.trim()))
  const aguasFrescas = realColdDrinks
    .filter((m) => AGUA_FRESCA_FLAVOR_RE.test(normalizeKoreText(m.name)))
    .map((m) => m.name.replace(/^medium\s+/i, '').trim())
  const otherDrinks = realColdDrinks
    .filter((m) => !AGUA_FRESCA_FLAVOR_RE.test(normalizeKoreText(m.name)))
    .map((m) => m.name.replace(/^medium\s+/i, '').trim())
  const aguasStr = aguasFrescas.length > 0 ? aguasFrescas.join(', ') : 'Horchata, Jamaica, Piña, Tamarindo'
  const sodasStr =
    otherDrinks.length > 0
      ? otherDrinks.join(', ')
      : 'Coke, Diet Coke, Coke Zero, Sprite, Orange Fanta, Strawberry Fanta, Lemonade, Iced Tea'
  const isGenericBareJuice = !SPECIFIC_UNAVAILABLE_JUICE_FLAVOR_RE.test(norm)
  const hasCartItems = state.status !== 'cancelled' && state.lines.length > 0

  const msg = thirdLang
    ? `Politely tell the customer 100% in ${thirdLang.nameEn} that Tacos Gavilan does NOT carry juices (NEVER call our drinks "jugos" or "juices" and NEVER ask for juice flavors/sizes); we only serve Aguas Frescas (${aguasStr}) and sodas (${sodasStr}).${
        isGenericBareJuice && hasCartItems ? ' Also ask if they wanted a drink or if their order is complete.' : ''
      }`
    : isGenericBareJuice && hasCartItems
      ? isEn
        ? `Tacos Gavilan does NOT carry juices. NEVER call our drinks "juices" or ask for juice flavors/sizes. Say ONE brief line: "Sorry, we don't carry juices — only aguas frescas (${aguasStr}) and sodas. Did you want a drink, or is that everything?"`
        : `Tacos Gavilan NO maneja jugos (nota: "tres jugos"/"es jugo" suele ser "es todo" mal escuchado por la bocina). PROHIBIDO decir "jugos" ni preguntar sabor o tamaño de jugos. Di en UNA frase breve: "Disculpe, no manejamos jugos — solo aguas frescas (${aguasStr}) y sodas. ¿Desea alguna bebida o ya sería todo?"`
      : isEn
        ? `Sorry, we don't carry "${rawQuery}" or juices at Tacos Gavilan (NEVER call our drinks "juices"). We have Aguas Frescas (${aguasStr}) and sodas (${sodasStr}) in Medium or Large. Would you like one of those?`
        : `Disculpe, no manejamos "${rawQuery}" ni jugos en Tacos Gavilan (PROHIBIDO llamar "jugos" a nuestras bebidas). Tenemos aguas frescas (${aguasStr}) y sodas (${sodasStr}) en mediana o grande. ¿Le gustaría alguna de esas?`

  return fail(state, 'item_not_found', msg, opts, {
    suggestions: suggestionList(realColdDrinks.slice(0, 12))
  })
}

const FOOD_SIZE_QUALIFIER_AFTER_RE =
  /\b(?:burritos?|quesadillas?|mulitas?|tacos?|tortas?|sopes?|nachos?|platos?|ordenes?|champurrados?|cafes?(?:\s+de\s+olla)?|coffees?)\s+(?:super\s+)?(?:de\s+)?(?:(?:carne\s+)?(?:asada|pastor|adobada|pollo|chicken|chorizo|cabeza|lengua|buche|carnitas|queso|cheese|frijol(?:es)?|beans?|huevos?|eggs?|cubana|milanesa|vegetarian[oa]?)\s+)?(?:regular(?:es)?|grandes?|median[oa]s?|chic[oa]s?|sencill[oa]s?|normal(?:es)?)\b/g

const FOOD_SIZE_QUALIFIER_BEFORE_RE =
  /\b(?:regular(?:es)?|grandes?|median[oa]s?|chic[oa]s?|sencill[oa]s?|normal(?:es)?)\s+(?:super\s+)?(?:(?:carne\s+)?(?:asada|pastor|adobada|pollo|chicken|chorizo|cabeza|lengua|buche|carnitas|queso|cheese|frijol(?:es)?|beans?|huevos?|eggs?|cubana|milanesa|vegetarian[oa]?)\s+)?(?:burritos?|quesadillas?|mulitas?|tacos?|tortas?|sopes?|nachos?|platos?|champurrados?|cafes?(?:\s+de\s+olla)?|coffees?)\b/g

const EXPLICIT_CONFIRMED_DRINK_SIZE_RE =
  /\b(?:median[oa]s?|medium|med|22\s*(?:oz|onzas?)|grandes?|large|lg|32\s*(?:oz|onzas?)|galon(?:es)?|gallon(?:s)?|128\s*(?:oz|onzas?)|botellas?|bottles?|latas?|cans?|(?:coca|coke|soda|botella)\s+mexican[oa]|mexican\s+(?:coke|soda)|vidrio)\b/i

const EXPLICIT_SMALL_DRINK_ONLY_RE = /\b(?:chic[oa]s?|pequen[oa]s?|small)\b/i

const DRINK_CONTEXT_NOUN_RE =
  /\b(?:bebidas?|drinks?|aguas?|frescas?|horchata|jamaica|tamarindo|pina|limonada|lemonade|sodas?|refrescos?|coke|coca|sprite|fanta|tea|te|vasos?|cups?|fountain)\b/i

const SPECIFIC_DRINK_FLAVOR_DETECTORS: ReadonlyArray<[string, RegExp]> = [
  ['horchata', /\b(?:horchatas?|orchatas?)\b/],
  ['jamaica', /\b(?:jamaicas?|hibiscus)\b/],
  ['tamarindo', /\btamarind[oa]?s?\b/],
  ['pina', /\b(?:pinas?|pineapples?)\b/],
  ['lemonade', /\b(?:lemonades?|limonadas?|aguas?\s+(?:frescas?\s+)?de\s+limon)\b/],
  ['diet coke', /\b(?:diet\s+cokes?|cocas?\s+(?:de\s+)?dieta|cocas?\s+light)\b/],
  ['coke zero', /\b(?:cokes?\s+zero|cocas?\s+(?:zero|cero))\b/],
  ['coke', /\b(?:cokes?|cocas?)\b/],
  ['sprite', /\bsprites?\b/],
  ['orange fanta', /\b(?:orange\s+fantas?|fantas?\s+(?:de\s+)?naranja)\b/],
  ['strawberry fanta', /\b(?:strawberry\s+fantas?|fantas?\s+(?:de\s+)?fresa)\b/],
  ['iced tea', /\b(?:iced\s+teas?|tes?\s+(?:helados?|frios?))\b/]
]

interface DrinkSizeVariants {
  baseNorm: string
  displayName: string
  isAguaFresca: boolean
  mediumItem: KoreMenuItem
  largeItem: KoreMenuItem
  gallonItem: KoreMenuItem | null
}

function findDrinkSizeVariantsInMenu(item: KoreMenuItem, menu: KoreMenuItem[]): DrinkSizeVariants | null {
  const normName = normalizeKoreText(item.name)
  const normCat = normalizeKoreText(item.category)
  if (SINGLE_SIZE_BOTTLED_OR_HOT_DRINK_RE.test(normName)) return null
  const isColdDrinkCat = /\b(?:medium\s+drinks?|large\s+drinks?|fountain|aguas?\s+frescas?|drinks?|beverages?|bebidas?)\b/.test(normCat)
  const sizePrefixMatch = /^(?:medium|large|med|lg)\s+(.+)$/.exec(normName)
  if (!sizePrefixMatch) return null
  const baseNorm = sizePrefixMatch[1].trim()
  if (!baseNorm || SINGLE_SIZE_BOTTLED_OR_HOT_DRINK_RE.test(baseNorm)) return null
  if (!isColdDrinkCat && !MULTI_SIZE_COLD_DRINK_FLAVOR_RE.test(baseNorm)) return null

  const mediumItem = menu.find((m) => {
    const mn = normalizeKoreText(m.name)
    return mn === `medium ${baseNorm}` || mn === `med ${baseNorm}`
  })
  const largeItem = menu.find((m) => {
    const mn = normalizeKoreText(m.name)
    return mn === `large ${baseNorm}` || mn === `lg ${baseNorm}`
  })
  if (!mediumItem || !largeItem) return null

  const isAguaFresca = AGUA_FRESCA_FLAVOR_RE.test(baseNorm)
  const gallonItem = isAguaFresca
    ? menu.find((m) => /^gallon\s+agua\s+fresca$/i.test(normalizeKoreText(m.name))) || null
    : null
  const displayName = mediumItem.name.replace(/^(?:medium|med\.?)\s+/i, '').trim()
  return { baseNorm, displayName, isAguaFresca, mediumItem, largeItem, gallonItem }
}

function extractSingleDrinkSizeAmbiguity(
  ambiguousOptions: KoreMenuItem[],
  menu: KoreMenuItem[],
  rawQuery?: string
): { variants: DrinkSizeVariants; extraOptions: KoreMenuItem[] } | null {
  if (ambiguousOptions.length < 2) return null
  const sizedByBase = new Map<string, { variants: DrinkSizeVariants; count: number }>()
  const extraOptions: KoreMenuItem[] = []
  for (const opt of ambiguousOptions) {
    const v = findDrinkSizeVariantsInMenu(opt, menu)
    if (v) {
      const prev = sizedByBase.get(v.baseNorm)
      if (prev) prev.count++
      else sizedByBase.set(v.baseNorm, { variants: v, count: 1 })
    } else {
      extraOptions.push(opt)
    }
  }
  let chosen: DrinkSizeVariants | null = null
  if (sizedByBase.size === 1) {
    const only = Array.from(sizedByBase.values())[0]
    if (only.count >= 2) chosen = only.variants
  } else if (sizedByBase.size > 1 && rawQuery) {
    // Ej. "una coca" trae [Large Coke, Medium Coke, Diet Coke, Coke Zero]: si el cliente pidió exactamente el sabor base ("coke") sin "diet"/"zero", enfocar ese sabor base.
    const qTokens = koreCanonicalTokens(rawQuery).filter((t) => !SIZE_TOKENS.has(t) && t !== 'drink' && t !== 'soda_generic' && t !== 'regular')
    if (qTokens.length > 0) {
      const qKey = [...qTokens].sort().join(' ')
      const exactMatches = Array.from(sizedByBase.values()).filter(
        (entry) => entry.count >= 2 && [...koreCanonicalTokens(entry.variants.baseNorm)].sort().join(' ') === qKey
      )
      if (exactMatches.length === 1) {
        chosen = exactMatches[0].variants
      }
    }
  }
  if (!chosen) return null
  // Filtrar extras solo del mismo sabor base (ej. Mexican Coke cuando pidió "una coca", jamás Diet/Zero si ya enfocamos Coke)
  const matchingExtras: KoreMenuItem[] = []
  for (const extra of extraOptions) {
    const en = normalizeKoreText(extra.name)
    if (chosen.isAguaFresca && /^gallon\s+agua\s+fresca$/i.test(en)) continue
    if (en.includes(chosen.baseNorm)) {
      matchingExtras.push(extra)
    } else if (sizedByBase.size === 1) {
      return null
    }
  }
  return {
    variants: chosen,
    extraOptions: matchingExtras
  }
}

function detectDrinkFlavorKeysInText(normText: string): string[] {
  const found: string[] = []
  let work = normText
  // Orden específico antes de genérico (diet coke / coke zero antes de coke; orange/strawberry fanta antes de fanta)
  for (const [flavorKey, re] of SPECIFIC_DRINK_FLAVOR_DETECTORS) {
    if (re.test(work)) {
      found.push(flavorKey)
      work = work.replace(new RegExp(re.source, 'gi'), ' ')
    }
  }
  return found
}

function hasConflictingDrinkFlavorInTurn(normTurn: string, targetBaseNorm: string): boolean {
  const flavors = detectDrinkFlavorKeysInText(normTurn)
  return flavors.some((f) => f !== targetBaseNorm)
}

function checkCustomerStatedDrinkSize(
  turns: string[],
  variants: DrinkSizeVariants
): { stated: boolean; askedSmallOnly: boolean } {
  const recent = turns.slice(-3)
  let askedSmallOnly = false
  for (let i = recent.length - 1; i >= 0; i--) {
    const isLatest = i === recent.length - 1
    const normTurn = normalizeKoreText(normalizeKoreCustomerSpeech(String(recent[i] || ''), { mode: 'drive_thru' }))
    const stripped = normTurn
      .replace(FOOD_SIZE_QUALIFIER_AFTER_RE, ' ')
      .replace(FOOD_SIZE_QUALIFIER_BEFORE_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!stripped) continue
    const turnFlavors = detectDrinkFlavorKeysInText(stripped)
    // Si en el mismo turno vienen 2 bebidas distintas (ej. "una horchata grande y una jamaica"), validar el tamaño solo en la cláusula del sabor objetivo
    if (turnFlavors.length >= 2) {
      const clauses = stripped.split(/\s+(?:y|e|and|tambien|also)\s+|[,;]+/).map((c) => c.trim()).filter(Boolean)
      const matchingClause = clauses.find((c) => detectDrinkFlavorKeysInText(c).includes(variants.baseNorm))
      if (matchingClause) {
        if (EXPLICIT_CONFIRMED_DRINK_SIZE_RE.test(matchingClause)) {
          return { stated: true, askedSmallOnly: false }
        }
        if (EXPLICIT_SMALL_DRINK_ONLY_RE.test(matchingClause)) {
          askedSmallOnly = true
        }
        continue
      }
      // Si no se pudo aislar la cláusula del sabor objetivo entre 2 bebidas, no heredar tamaño ajeno
      continue
    }
    if (!isLatest) {
      if (!DRINK_CONTEXT_NOUN_RE.test(stripped)) continue
      if (hasConflictingDrinkFlavorInTurn(stripped, variants.baseNorm)) continue
    } else if (turnFlavors.length === 1 && turnFlavors[0] !== variants.baseNorm) {
      continue
    }
    if (EXPLICIT_CONFIRMED_DRINK_SIZE_RE.test(stripped)) {
      return { stated: true, askedSmallOnly: false }
    }
    if (EXPLICIT_SMALL_DRINK_ONLY_RE.test(stripped)) {
      askedSmallOnly = true
    }
  }
  return { stated: false, askedSmallOnly }
}

function buildDrinkSizeClarifyFailure(
  state: KoreOrderState,
  variants: DrinkSizeVariants,
  quantity: number,
  askedSmallSize: boolean,
  extraOptions: KoreMenuItem[],
  opts?: KoreToolOptions
): KoreToolOutcome {
  const thirdLang = opts?.thirdLanguage || null
  const isEn = opts?.lang === 'en'
  const plural = quantity > 1
  const medP = formatKoreUsd(toKoreCents(variants.mediumItem.price))
  const lrgP = formatKoreUsd(toKoreCents(variants.largeItem.price))
  const galP = variants.gallonItem ? formatKoreUsd(toKoreCents(variants.gallonItem.price)) : null
  const galPartEs = galP ? `, o Galón 128 oz ${galP}` : ''
  const galPartEn = galP ? `, or Gallon 128 oz ${galP}` : ''

  let questionEs: string
  if (variants.isAguaFresca) {
    questionEs = plural
      ? `¿Sus aguas de ${variants.displayName} las prefiere medianas o grandes?`
      : `¿Su agua de ${variants.displayName} la prefiere mediana o grande?`
  } else {
    const baseLow = variants.baseNorm
    const labelEs =
      baseLow === 'coke'
        ? 'Coca-Cola'
        : baseLow === 'diet coke'
          ? 'Coca de dieta'
          : baseLow === 'coke zero'
            ? 'Coca Zero'
            : baseLow === 'lemonade'
              ? 'limonada'
              : baseLow === 'iced tea'
                ? 'té helado'
                : variants.displayName
    const isFem = /coca|fanta|limonada|lemonade|horchata|jamaica|pina|piña|sandia|fresa/i.test(labelEs)
    questionEs = isFem
      ? plural
        ? `¿Sus ${labelEs} las prefiere medianas o grandes?`
        : `¿Su ${labelEs} la prefiere mediana o grande?`
      : plural
        ? `¿Sus ${labelEs} los prefiere medianos o grandes?`
        : `¿Su ${labelEs} lo prefiere mediano o grande?`
  }

  let msg: string
  if (askedSmallSize) {
    msg = thirdLang
      ? `There is no small size for ${variants.displayName}: our starting size is Medium 22 oz (${medP}) or Large 32 oz (${lrgP})${galPartEn}. Do NOT add it yet — inform the customer warmly 100% in ${thirdLang.nameEn} and ask which size they want (only quote prices if asked).`
      : isEn
        ? `There is no small size for ${variants.displayName}: our starting size is Medium 22 oz (${medP}) or Large 32 oz (${lrgP})${galPartEn}. Do NOT add it yet — ask briefly without reciting prices unless asked: "Our starting size is Medium or Large. Which would you like?"`
        : `No existe tamaño chico: el menor tamaño para ${variants.displayName} es Mediana de 22 oz (${medP}) o Grande de 32 oz (${lrgP})${galPartEs}. NO la agregues todavía — informa amablemente SIN recitar precios salvo que pregunten y pregunta en ESPAÑOL: "${questionEs}"`
  } else {
    msg = thirdLang
      ? `The customer did not specify a size for ${variants.displayName} (Medium 22 oz ${medP}, Large 32 oz ${lrgP}${galPartEn}). Do NOT add it yet — ask concisely 100% in ${thirdLang.nameEn} whether they want medium or large (only quote prices if asked).`
      : isEn
        ? `The customer did not specify a size for ${variants.displayName} (Medium 22 oz ${medP}, Large 32 oz ${lrgP}${galPartEn}). Do NOT add it yet — ask concisely without reciting prices unless asked: "Would you like your ${variants.displayName} medium or large?"`
        : `El cliente no especificó el tamaño de ${variants.displayName} (Mediana 22 oz ${medP}, Grande 32 oz ${lrgP}${galPartEs}). NO la agregues todavía — pregunta brevemente en ESPAÑOL SIN recitar precios salvo que pregunten: "${questionEs}"`
  }

  const allOptions: KoreMenuItem[] = [
    variants.mediumItem,
    variants.largeItem,
    ...(variants.gallonItem ? [variants.gallonItem] : []),
    ...extraOptions
  ]
  return fail(state, 'clarify_drink_size', msg, opts, {
    item: variants.displayName,
    options: suggestionList(allOptions)
  })
}

function modifierToResolvableRawName(m: KoreOrderModifier): string {
  if (m.guid === KORE_COURTESY_MODIFIERS.cebolla_asada.guid) return 'Cebolla Asada'
  if (m.guid === KORE_COURTESY_MODIFIERS.frijol_olla.guid) return 'Frijol de la Olla'
  if (m.guid === KORE_COURTESY_MODIFIERS.con_todo.guid) return 'Con Todo'
  if (m.guid === KORE_COURTESY_MODIFIERS.no_onion.guid) return 'No Onion'
  if (m.guid === KORE_COURTESY_MODIFIERS.no_cilantro.guid) return 'No Cilantro'
  if (m.guid === KORE_COURTESY_MODIFIERS.no_salsa.guid) return 'Sin Salsa'
  return m.name
}

export interface KoreCheaperRegularAlternative {
  line_id?: string
  super_item_name: string
  regular_item_name: string
  regular_modifiers: string[]
  regular_unit_price: string
  super_unit_price: string
  regular_unit_price_cents: number
  super_unit_price_cents: number
  savings_per_unit: string
  total_savings: string
  savings_per_unit_cents: number
  total_savings_cents: number
  quantity: number
  instruction: string
  instruction_es: string
  instruction_en: string
}

function mapBaseIngredientRemovalToNegativeOption(rawModifier: string): string[] {
  const norm = normalizeKoreText(rawModifier)
  if (!norm || /^(?:no|sin|without)\b/.test(norm)) return []
  const out: string[] = []
  const push = (v: string) => {
    if (!out.includes(v)) out.push(v)
  }
  if (/\b(?:verduras?|vegetales?|vegetables?|veggies?)\b/.test(norm)) {
    push('No Onion')
    push('No Cilantro')
  }
  if (/\b(?:sour\s*cream|crema)\b/.test(norm)) push('No Sour Cream')
  if (/\b(?:guacamole|aguacate|avocado|guac)\b/.test(norm)) push('No Guacamole')
  if (/\b(?:cotija)\b/.test(norm)) push('No Cotija Cheese')
  else if (/\b(?:jack\s*cheese|monterey\s*jack|cheese|queso)\b/.test(norm)) push('No Cheese')
  if (/\b(?:rice|arroz)\b/.test(norm)) push('No Rice')
  if (/\b(?:beans?|frijol(?:es)?)\b/.test(norm)) push('No Beans')
  if (!/\b(?:asada|grilled)\b/.test(norm) && /\b(?:onions?|cebollas?)\b/.test(norm)) push('No Onion')
  if (/\bcilantro\b/.test(norm)) push('No Cilantro')
  if (/\b(?:lettuce|lechuga)\b/.test(norm)) push('No Lettuce')
  if (/\b(?:tomato(?:es)?|tomates?|jitomates?)\b/.test(norm)) push('No Tomato')
  if (/\b(?:mayo|mayonnaise|mayonesa)\b/.test(norm)) push('No Mayo')
  if (/\b(?:salchicha|wiener|hot\s*dog)\b/.test(norm)) push('No Salchicha')
  if (/\b(?:ham|jamon)\b/.test(norm)) push('No Ham')
  if (/\b(?:milanesa|breaded\s+steak)\b/.test(norm)) push('No Milanesa')
  return out
}

/**
 * Compara en centavos exactos una línea `Super Mulita`, `Super Burrito` o `Super Quesadilla` con exclusiones
 * (`No Sour Cream`, `No Guacamole`, `No Cheese`) contra su contraparte `Regular` + los extras restantes reales del menú.
 * Retorna `KoreCheaperRegularAlternative` SOLO cuando `Regular + extras` cuesta estrictamente menos centavos que `Super`;
 * de lo contrario retorna `null` (ej. `Super Burrito sin crema` $11.69 vs `Regular + Guac + Cheese` $13.17 -> `null`).
 */
export function findCheaperRegularAlternativeForSuperLine(
  item: KoreMenuItem | null | undefined,
  modifiers: KoreOrderModifier[] | null | undefined,
  quantity: number,
  menu: KoreMenuItem[],
  lang?: 'es' | 'en'
): KoreCheaperRegularAlternative | null {
  if (!item || !Array.isArray(menu) || menu.length === 0) return null
  const superMatch = /^(?:meat\s+only\s+)?super\s+(burrito|quesadilla|mulita)\s+(.+)$/i.exec(item.name.trim())
  if (!superMatch) return null

  const kind = superMatch[1].toLowerCase() as 'burrito' | 'quesadilla' | 'mulita'
  const regularTargetNorm = normalizeKoreText(item.name.replace(/\bsuper\s+/i, '').trim())
  const regItem = menu.find((m) => normalizeKoreText(m.name) === regularTargetNorm)
  if (!regItem) return null

  const safeMods = Array.isArray(modifiers) ? modifiers : []
  const isNegTopping = (m: KoreOrderModifier, re: RegExp) =>
    /^\s*(?:no|sin|without)\b/i.test(m.name) && re.test(m.name)

  const hasNoSourCream = safeMods.some((m) => isNegTopping(m, /\b(?:sour\s*cream|crema)\b/i))
  const hasNoGuacamole = safeMods.some((m) => isNegTopping(m, /\b(?:guacamole|aguacate|avocado)\b/i))
  const hasNoCheese = safeMods.some((m) => isNegTopping(m, /\b(?:cheese|queso)\b/i))
  if (!hasNoSourCream && !hasNoGuacamole && !hasNoCheese) return null

  const neededRawMods: string[] = []
  // Mulita y Quesadilla Regular YA incluyen queso Monterey Jack derretido; Super solo agrega Guacamole + Sour Cream.
  // Burrito Regular solo trae carne, arroz y frijol (SIN queso); Super agrega Jack Cheese + Guacamole + Sour Cream.
  if (!hasNoGuacamole) neededRawMods.push('Guacamole')
  if (!hasNoSourCream) neededRawMods.push('Sour Cream')
  if (kind === 'burrito') {
    if (!hasNoCheese) neededRawMods.push('Jack Cheese')
  } else if (hasNoCheese) {
    neededRawMods.push('No Cheese')
  }

  for (const m of safeMods) {
    if (
      isNegTopping(m, /\b(?:sour\s*cream|crema)\b/i) ||
      isNegTopping(m, /\b(?:guacamole|aguacate|avocado)\b/i) ||
      isNegTopping(m, /\b(?:cheese|queso)\b/i)
    ) {
      continue
    }
    const rawName = modifierToResolvableRawName(m)
    neededRawMods.push(m.quantity > 1 ? `${m.quantity}x ${rawName}` : rawName)
  }

  const regResolved = resolveModifiers(regItem, neededRawMods)
  if (regResolved.errors.length > 0 || validateGroups(regItem, regResolved.modifiers).length > 0) {
    return null
  }

  const superModsCents = safeMods.reduce((acc, m) => acc + m.priceCents * m.quantity, 0)
  const superUnitCents = toKoreCents(item.price) + superModsCents
  const regModsCents = regResolved.modifiers.reduce((acc, m) => acc + m.priceCents * m.quantity, 0)
  const regUnitCents = toKoreCents(regItem.price) + regModsCents
  if (regUnitCents >= superUnitCents) return null

  const safeQty = Math.max(1, Math.trunc(Number(quantity) || 1))
  const savingsPerUnitCents = superUnitCents - regUnitCents
  const totalSavingsCents = savingsPerUnitCents * safeQty
  const regularModifiers = regResolved.modifiers.map((m) => (m.quantity > 1 ? `${m.quantity}x ${m.name}` : m.name))
  const modsDescEs = regularModifiers.length ? ` con ${regularModifiers.join(', ')}` : ''
  const modsDescEn = regularModifiers.length ? ` with ${regularModifiers.join(', ')}` : ''
  const regUnitStr = formatKoreUsd(regUnitCents)
  const superUnitStr = formatKoreUsd(superUnitCents)
  const saveUnitStr = formatKoreUsd(savingsPerUnitCents)
  const saveTotalStr = formatKoreUsd(totalSavingsCents)

  const instruction_es = `${regItem.name}${modsDescEs} cuesta ${regUnitStr} c/u vs ${superUnitStr} de ${item.name} (ahorra ${saveUnitStr} c/u${safeQty > 1 ? `, ${saveTotalStr} en ${safeQty}` : ''}). Si el cliente pregunta qué sale más barato, dilo con exactitud y ofrece cambiarlo para que ahorre.`
  const instruction_en = `${regItem.name}${modsDescEn} is ${regUnitStr} each vs ${superUnitStr} for ${item.name} (saves ${saveUnitStr} each${safeQty > 1 ? `, ${saveTotalStr} on ${safeQty}` : ''}). If the customer asks which is cheaper, state these exact prices and offer to switch so they save.`

  return {
    super_item_name: item.name,
    regular_item_name: regItem.name,
    regular_modifiers: regularModifiers,
    regular_unit_price: regUnitStr,
    super_unit_price: superUnitStr,
    regular_unit_price_cents: regUnitCents,
    super_unit_price_cents: superUnitCents,
    savings_per_unit: saveUnitStr,
    total_savings: saveTotalStr,
    savings_per_unit_cents: savingsPerUnitCents,
    total_savings_cents: totalSavingsCents,
    quantity: safeQty,
    instruction: lang === 'en' ? instruction_en : instruction_es,
    instruction_es,
    instruction_en
  }
}

function collectTicketCheaperRegularAlternatives(
  lines: KoreOrderLine[],
  menu: KoreMenuItem[],
  lang?: 'es' | 'en'
): KoreCheaperRegularAlternative[] {
  const out: KoreCheaperRegularAlternative[] = []
  for (const l of lines) {
    const item = menu.find((m) => m.guid === l.itemGuid) || menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(l.name))
    const alt = findCheaperRegularAlternativeForSuperLine(item, l.modifiers, l.quantity, menu, lang)
    if (alt) out.push({ line_id: l.lineId, ...alt })
  }
  return out
}

function tryPromoteRegularLineToSuper(params: {
  item: KoreMenuItem
  modifiers: KoreOrderModifier[]
  menu: KoreMenuItem[]
  explicitSuperHint: boolean
  notes?: string
}): { item: KoreMenuItem; modifiers: KoreOrderModifier[]; notes?: string; promoted: boolean } {
  const { item, modifiers, menu, explicitSuperHint, notes } = params
  const superItem = findSuperCounterpartInMenu(item, menu)
  if (!superItem) return { item, modifiers, notes, promoted: false }

  const isPaidGuac = (m: KoreOrderModifier) =>
    m.priceCents > 0 && !/^\s*no\b/i.test(m.name) && /\bguacamole\b/i.test(m.name)
  const isPaidSourCream = (m: KoreOrderModifier) =>
    m.priceCents > 0 && !/^\s*no\b/i.test(m.name) && /\b(?:sour\s*cream|crema)\b/i.test(m.name)
  const isPaidCheese = (m: KoreOrderModifier) =>
    m.priceCents > 0 && !/^\s*no\b/i.test(m.name) && /\b(?:cheese|queso)\b/i.test(m.name)

  const isBurrito = /^(?:meat\s+only\s+)?burrito\b/i.test(item.name)
  const isMeatOnlyRegBurrito = /^meat\s+only\s+burrito\b/i.test(item.name)
  const hasAnyPaidSuperTopping =
    modifiers.some(isPaidGuac) || modifiers.some(isPaidSourCream) || (isBurrito && modifiers.some(isPaidCheese))
  const hasBothPaidGuacAndCream = modifiers.some(isPaidGuac) && modifiers.some(isPaidSourCream)
  const checkMeatOnlyCheaperUpgrade = isMeatOnlyRegBurrito && hasAnyPaidSuperTopping

  if (!hasBothPaidGuacAndCream && !explicitSuperHint && !checkMeatOnlyCheaperUpgrade) {
    return { item, modifiers, notes, promoted: false }
  }

  let strippedGuac = false
  let strippedCream = false
  let strippedCheese = false
  const keptRawList: string[] = []

  for (const m of modifiers) {
    let remQty = m.quantity
    if (hasBothPaidGuacAndCream || explicitSuperHint || checkMeatOnlyCheaperUpgrade) {
      if (!strippedGuac && isPaidGuac(m)) {
        remQty -= 1
        strippedGuac = true
      } else if (!strippedCream && isPaidSourCream(m)) {
        remQty -= 1
        strippedCream = true
      } else if (isBurrito && !strippedCheese && isPaidCheese(m)) {
        remQty -= 1
        strippedCheese = true
      }
    }
    if (remQty > 0) {
      const baseName = modifierToResolvableRawName(m)
      keptRawList.push(remQty > 1 ? `${remQty}x ${baseName}` : baseName)
    }
  }
  // Si se promovió automáticamente (sin pedir Super explícito), excluir cualquier extra Super NO solicitado para respetar 100% la receta pedida
  if (isBurrito && !explicitSuperHint && (hasBothPaidGuacAndCream || checkMeatOnlyCheaperUpgrade)) {
    if (!strippedCheese && !keptRawList.some((x) => /\b(?:cheese|queso)\b/i.test(x))) keptRawList.push('No Cheese')
    if (!strippedGuac && !keptRawList.some((x) => /\b(?:guacamole|guac|aguacate)\b/i.test(x))) keptRawList.push('No Guacamole')
    if (!strippedCream && !keptRawList.some((x) => /\b(?:sour\s*cream|crema)\b/i.test(x))) keptRawList.push('No Sour Cream')
  }

  const reResolved = resolveModifiers(superItem, keptRawList)
  if (reResolved.errors.length > 0 || validateGroups(superItem, reResolved.modifiers).length > 0) {
    return { item, modifiers, notes, promoted: false }
  }
  if (!hasBothPaidGuacAndCream && !explicitSuperHint && checkMeatOnlyCheaperUpgrade) {
    const regUnitCents = toKoreCents(item.price) + modifiers.reduce((a, m) => a + m.priceCents * m.quantity, 0)
    const supUnitCents = toKoreCents(superItem.price) + reResolved.modifiers.reduce((a, m) => a + m.priceCents * m.quantity, 0)
    if (supUnitCents >= regUnitCents) {
      return { item, modifiers, notes, promoted: false }
    }
  }

  const cleanedNotes = notes && STANDALONE_SUPER_HINT_RE.test(notes) ? undefined : notes
  return {
    item: superItem,
    modifiers: reResolved.modifiers,
    notes: cleanedNotes,
    promoted: true
  }
}

function splitSuperHintFromRawMods(rawMods: string[]): { cleaned: string[]; hadSuperToken: boolean } {
  let hadSuperToken = false
  const cleaned: string[] = []
  for (const m of rawMods) {
    if (STANDALONE_SUPER_HINT_RE.test(m)) {
      hadSuperToken = true
    } else {
      cleaned.push(m)
    }
  }
  return { cleaned, hadSuperToken }
}

function splitRegularHintFromRawMods(rawMods: string[]): { cleaned: string[]; hadRegularToken: boolean } {
  let hadRegularToken = false
  const cleaned: string[] = []
  for (const m of rawMods) {
    if (STANDALONE_REGULAR_HINT_RE.test(m)) {
      hadRegularToken = true
    } else {
      cleaned.push(m)
    }
  }
  return { cleaned, hadRegularToken }
}

const SIBLING_MEAT_SWAP_RE =
  /\b(asada|pastor|adobada|pollo|chicken|steak|carnitas|chorizo|cabeza|lengua|buche|milanesa|cubana|vegetariano|vegetariana|veggie|queso|cheese|frijol|bean|jamon|ham|salchicha)\b/i

function autoClampOptionalFreeGroupsWithNote(
  item: KoreMenuItem,
  inputModifiers: KoreOrderModifier[],
  existingNotes: string | undefined
): { modifiers: KoreOrderModifier[]; notes: string | undefined; exactFreeSidesNote: string | null } {
  const modifiers = inputModifiers.map((m) => ({ ...m }))
  const noteParts: string[] = []
  let cleanedNotes = existingNotes ? existingNotes.trim() : ''

  for (const g of item.modifierGroups) {
    if (!g.multiSelect || g.required || g.minSelections > 0 || g.maxSelections <= 0) continue
    const selected = modifiers.filter((m) => m.groupGuid === g.guid)
    if (selected.length === 0 || !selected.every((m) => m.priceCents === 0)) continue
    const totalQty = selected.reduce((acc, m) => acc + m.quantity, 0)
    if (totalQty <= g.maxSelections || totalQty > 999) continue

    const exactSummary = selected.map((m) => `${m.quantity}x ${m.name}`).join(', ')
    noteParts.push(exactSummary)

    // Limpiar resúmenes numéricos previos del mismo grupo en notes para no duplicar tras update_item
    if (cleanedNotes) {
      for (const opt of g.options) {
        const escaped = opt.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        cleanedNotes = cleanedNotes.replace(new RegExp(`\\b\\d+x\\s+${escaped}(?=\\s|$|[,;—-])[,;\\s]*`, 'gi'), '').trim()
      }
      cleanedNotes = cleanedNotes.replace(/^[\s—;,-]+|[\s—;,-]+$/g, '').trim()
    }

    // Escalar proporcionalmente las cantidades para cumplir exactamente g.maxSelections en Toast POS
    const quotas = selected.map((m) => (m.quantity / totalQty) * g.maxSelections)
    const minEach = selected.length <= g.maxSelections ? 1 : 0
    const scaled = quotas.map((q) => Math.max(minEach, Math.floor(q)))
    let curSum = scaled.reduce((a, b) => a + b, 0)

    const byRemainderDesc = quotas
      .map((q, idx) => ({ idx, rem: q - Math.floor(q) }))
      .sort((a, b) => b.rem - a.rem)
    let cursor = 0
    while (curSum < g.maxSelections && byRemainderDesc.length > 0) {
      scaled[byRemainderDesc[cursor % byRemainderDesc.length].idx] += 1
      curSum += 1
      cursor += 1
    }
    while (curSum > g.maxSelections) {
      const maxIdx = scaled.reduce((best, val, idx, arr) => (val > arr[best] ? idx : best), 0)
      if (scaled[maxIdx] <= 0) break
      scaled[maxIdx] -= 1
      curSum -= 1
    }

    selected.forEach((m, idx) => {
      m.quantity = scaled[idx]
    })
  }

  const finalMods = modifiers.filter((m) => m.quantity > 0)
  if (noteParts.length === 0) {
    return { modifiers: finalMods, notes: existingNotes, exactFreeSidesNote: null }
  }
  const exactFreeSidesNote = noteParts.join('; ')
  const combined = [exactFreeSidesNote, cleanedNotes].filter(Boolean).join(' — ')
  return {
    modifiers: finalMods,
    notes: sanitizeNotes(combined),
    exactFreeSidesNote
  }
}

interface BurritoHalfMeatDef {
  key: string
  display: string
  halfOptionName: string
  re: RegExp
}

const BURRITO_HALF_MEAT_DEFS: ReadonlyArray<BurritoHalfMeatDef> = Object.freeze([
  { key: 'asada', display: 'Asada', halfOptionName: 'Half Asada', re: /\b(?:carne\s+asada|asada|steak|beef(?!\s+(?:head|tongue|tripe)))\b/gi },
  { key: 'pastor', display: 'Pastor', halfOptionName: 'Half Pastor', re: /\b(?:al\s+pastor|pastor|adobad[ao]s?)\b/gi },
  { key: 'pollo', display: 'Pollo', halfOptionName: 'Half Pollo', re: /\b(?:pollo|chicken)\b/gi },
  { key: 'chorizo', display: 'Chorizo', halfOptionName: 'Half Chorizo', re: /\b(?:chorizo|mexican\s+sausage)\b/gi },
  { key: 'jamon', display: 'Jamon', halfOptionName: 'Half Jamon', re: /\b(?:jam[oó]n|ham)\b/gi },
  { key: 'salchicha', display: 'Salchicha', halfOptionName: 'Half Salchicha', re: /\b(?:salchichas?|(?<!mexican\s)sausage|wieners?|weenies?|hot\s*dogs?)\b/gi },
  { key: 'cabeza', display: 'Cabeza', halfOptionName: 'Half Cabeza', re: /\b(?:cabeza|beef\s+head)\b/gi },
  { key: 'lengua', display: 'Lengua', halfOptionName: 'Half Lengua', re: /\b(?:lengua|lingua|tongue)\b/gi },
  { key: 'buche', display: 'Buche', halfOptionName: 'Half Buche', re: /\b(?:buche|pork\s+(?:maw|stomach))\b/gi },
  { key: 'carnitas', display: 'Carnitas', halfOptionName: 'Half Carnitas', re: /\b(?:carnitas?)\b/gi }
])

function extractDistinctBurritoMeatsInOrder(text: string): BurritoHalfMeatDef[] {
  const norm = normalizeKoreText(normalizeKoreCustomerSpeech(text, { mode: 'drive_thru' }))
  if (!norm) return []
  const hits: Array<{ idx: number; def: BurritoHalfMeatDef }> = []
  for (const def of BURRITO_HALF_MEAT_DEFS) {
    const re = new RegExp(def.re.source, 'i')
    const m = re.exec(norm)
    if (m) hits.push({ idx: m.index, def })
  }
  hits.sort((a, b) => a.idx - b.idx)
  const out: BurritoHalfMeatDef[] = []
  for (const h of hits) {
    if (!out.some((x) => x.key === h.def.key)) out.push(h.def)
  }
  return out
}

function findBurritoMeatDef(text: string): BurritoHalfMeatDef | null {
  const found = extractDistinctBurritoMeatsInOrder(text)
  return found.length > 0 ? found[0] : null
}

function upsertHalfMeatNote(existingNotes: string | undefined, meatA: BurritoHalfMeatDef, meatB: BurritoHalfMeatDef): string | undefined {
  const label = `MITAD ${meatA.display.toUpperCase()} / MITAD ${meatB.display.toUpperCase()}`
  const cleaned = existingNotes
    ? existingNotes
        .replace(/\bMITAD\s+[A-ZÁÉÍÓÚÑ]+\s*\/\s*MITAD\s+[A-ZÁÉÍÓÚÑ]+\b\s*(?:[—;,-]\s*)?/gi, '')
        .replace(STRIP_SPOKEN_HALF_MEAT_NOTES_RE, '')
        .replace(/\b(?:mitad\s+y\s+mitad|half\s+and\s+half|50\s*\/\s*50)\b\s*(?:[—;,-]\s*)?/gi, '')
        .replace(/(?:\s*[—;,-]\s*){2,}/g, ' — ')
        .replace(/^[\s—;,-]+|[\s—;,-]+$/g, '')
        .trim()
    : ''
  return sanitizeNotes(cleaned ? `${label} — ${cleaned}` : label)
}

function removeHalfMeatNote(existingNotes: string | undefined): string | undefined {
  if (!existingNotes) return undefined
  const cleaned = existingNotes
    .replace(/\bMITAD\s+[A-ZÁÉÍÓÚÑ]+\s*\/\s*MITAD\s+[A-ZÁÉÍÓÚÑ]+\b\s*(?:[—;,-]\s*)?/gi, '')
    .replace(STRIP_SPOKEN_HALF_MEAT_NOTES_RE, '')
    .replace(/(?:\s*[—;,-]\s*){2,}/g, ' — ')
    .replace(/^[\s—;,-]+|[\s—;,-]+$/g, '')
    .trim()
  return sanitizeNotes(cleaned)
}

function upsertCafeDeOllaNote(existingNotes: string | undefined): string | undefined {
  const base = existingNotes ? existingNotes.trim() : ''
  if (/\bcaf[eé]\s+de\s+(?:la\s+)?olla\b/i.test(base)) return sanitizeNotes(base)
  return sanitizeNotes(base ? `Café de Olla — ${base}` : 'Café de Olla')
}

function extractInlinePrepModifiersFromItemName(rawItemQuery: string): {
  cleanedQuery: string
  prepModifiers: string[]
  needsSalsaChoice: boolean
} {
  let q = String(rawItemQuery ?? '')
  // "20 oz salsa verde/roja" es el SKU 20 oz. Salsa — JAMÁS arrancarle "salsa verde/roja"!
  if (/\b20\s*(?:oz|onzas?)\b/i.test(q)) {
    return { cleanedQuery: q.trim(), prepModifiers: [], needsSalsaChoice: false }
  }
  const prepModifiers: string[] = []
  let needsSalsaChoice = false
  const addPrep = (label: string) => {
    if (!prepModifiers.includes(label)) prepModifiers.push(label)
  }

  const rules: Array<[RegExp, string]> = [
    [/(?:\s+(?:con|with))?(?:\s+(?:la|the))?\s+carne\s+(?:bien\s+)?dorad(?:a|as|ita|itas)\b/gi, 'Carne Dorada'],
    [/(?:\s+(?:con|with))?\s+(?:crispy|extra\s+crispy|well\s+done)\s+meat\b/gi, 'Carne Dorada'],
    [/(?:\s+(?:y\s+)?(?:con|with))?(?:\s+(?:la|the))?\s+(?:carne|meat)\s+(?:sin|no|without)\s+(?:grasa|aceite|oil|grease|fat)\b/gi, 'Carne No Grasa'],
    ...(!/\b(?:docenas?|dozens?|dz|orden(?:es)?\s+de\s+tortillas?)\b/i.test(q)
      ? ([
          [/(?:\s+(?:y\s+)?(?:con|with))?(?:\s+(?:la|las|the))?\s+tortillas?\s+(?:sin|no|without)\s+(?:grasa|aceite|oil|grease|fat)\b/gi, 'Tortilla No Grasa'],
          [/(?:\s+(?:y\s+)?(?:con|with))?\s+(?:dry|no[\s-]*oil|oil[\s-]*free)\s+tortillas?\b/gi, 'Tortilla No Grasa'],
          ...(!/\b(?:platos?|plates?|huevos?|rancheros?|eggs?|breakfast|desayunos?)\b/i.test(q)
            ? ([
                [/[,;\s]+(?:y\s+)?(?:con|with|en|in|solo|only)\s+(?:1|un[oa]?|one|single)(?:\s+sola)?\s+tortillas?\b/gi, '1 Tortilla'],
                [/[,;\s]+(?:y\s+)?(?:sin|no|without)\s+(?:doble|double)\s+tortillas?\b/gi, '1 Tortilla'],
                [/[,;\s]+(?:y\s+)?(?:con|with)\s+(?:2|dos|two|doble|double)\s+tortillas?\b/gi, '2 tortillas']
              ] as Array<[RegExp, string]>)
            : [])
        ] as Array<[RegExp, string]>)
      : []),
    ...(/\b(?:asada|steak|pastor|adobada|pollo|chicken|carnitas|chorizo|cabeza|lengua|buche)\b/i.test(q)
      ? ([
          [/[,;\s]+(?:y\s+)?(?:con|with)\s+(?:queso\s+fresco|fresh\s+cheese)\b/gi, 'Queso Fresco']
        ] as Array<[RegExp, string]>)
      : []),
    [/[,;\s]+(?:y\s+)?(?:sin|no|without)\s+(?:queso\s+)?cotija(?:\s+cheese)?\b/gi, 'No Cotija Cheese'],
    [/(?:\s+(?:con|with))?(?:\s+(?:la|las|the))?\s+tortillas?\s+(?:bien\s+)?dorad(?:a|as|ita|itas)\b/gi, 'Tortilla Dorada'],
    [/(?:\s+(?:con|with))?\s+crispy\s+tortillas?\b/gi, 'Tortilla Dorada'],
    [/(?:\s+(?:con|with))?(?:\s+(?:el|the))?\s+(?:pan|telera)\s+(?:bien\s+)?dorad(?:o|os|ito|itos|a|as)\b/gi, 'Pan Dorado'],
    [/(?:\s+(?:con|with))?\s+toasted\s+(?:bun|roll)\b/gi, 'Pan Dorado'],
    ...(/\btortas?\b/i.test(q) ? [[/(?:\s+(?:con|with))?\s+toasted\s+bread\b/gi, 'Pan Dorado'] as [RegExp, string]] : []),
    [/[,;\s]+(?:sin|no|without)\s+(?:hielo|ice)\b/gi, 'Sin hielo'],
    [/[,;\s]+(?:con\s+)?(?:poco|poquito|light|easy|less)\s+(?:hielo|ice)\b/gi, 'Poco hielo'],
    [/[,;\s]+(?:con\s+)?(?:extra|m[aá]s|more)\s+(?:hielo|ice)\b/gi, 'Extra hielo'],
    [/\s+(?:partid[oa]s?|partir(?:lo|la)?|cortad[oa]s?|cortar(?:lo|la)?)\s+(?:en\s+(?:dos|2)|a\s+la\s+mitad|por\s+(?:la\s+)?mitad)\b/gi, 'Partido en Dos'],
    [/\s+(?:cut|split)\s+in\s+(?:half|two|2)\b/gi, 'Partido en Dos'],
    [/\s+(?:partid[oa]s?|cortad[oa]s?)\s+en\s+(?:cuatro|4)\b/gi, 'Partido 4'],
    [/\s+cut\s+in\s+(?:four|4|quarters)\b/gi, 'Partido 4'],
    [/\s+(?:y\s+)?(?:con|with)\s+(?:cebollas?|onions?)\s+(?:y|and)(?:\s+(?:con|with))?\s+cilantro\s+(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+the\s+side|on\s+side)\b/gi, 'Onions & Cilantro aparte'],
    [/\s+(?:y\s+)?(?:con|with)\s+cilantro\s+(?:y|and)(?:\s+(?:con|with))?\s+(?:cebollas?|onions?)\s+(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+the\s+side|on\s+side)\b/gi, 'Onions & Cilantro aparte'],
    [/\s+(?:y\s+)?(?:con|with)\s+(?:la\s+)?verduras?\s+(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+the\s+side|on\s+side)\b/gi, 'Onions & Cilantro aparte'],
    [/[,;\s]+(?:y\s+)?(?:(?:con|with)\s+)?(?:salsa|chile|picante)\s+verde\s+(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+the\s+side|on\s+side)\b/gi, 'Salsa Verde aparte'],
    [/[,;\s]+(?:y\s+)?(?:(?:con|with)\s+)?(?:salsa|chile|picante)\s+roj[oa]\s+(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+the\s+side|on\s+side)\b/gi, 'Salsa Roja aparte'],
    [/[,;\s]+(?:y\s+)?(?:con\s+todo|with\s+everything|everything\s+on\s+it|all\s+the\s+way|todo\s+incluido)\s+(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+the\s+side|on\s+side)\b/gi, 'Con Todo aparte'],
    [/[,;\s]+(?:y\s+)?(?:con\s+todo|with\s+everything|everything\s+on\s+it|all\s+the\s+way|todo\s+incluido)\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Con Todo adentro'],
    [/\s+(?:y\s+)?(?:con|with)\s+(?:cebollas?|onions?)\s+(?:y|and)(?:\s+(?:con|with))?\s+cilantro\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Onions & Cilantro adentro'],
    [/\s+(?:y\s+)?(?:con|with)\s+(?:cebollas?|onions?)\s+(?:y|and)(?:\s+(?:con|with))?\s+cilantro\b/gi, 'Onions & Cilantro'],
    [/\s+(?:y\s+)?(?:con|with)\s+cilantro\s+(?:y|and)(?:\s+(?:con|with))?\s+(?:cebollas?|onions?)\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Onions & Cilantro adentro'],
    [/\s+(?:y\s+)?(?:con|with)\s+cilantro\s+(?:y|and)(?:\s+(?:con|with))?\s+(?:cebollas?|onions?)\b/gi, 'Onions & Cilantro'],
    [/\s+(?:y\s+)?(?:con|with)\s+(?:la\s+)?verduras?\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Onions & Cilantro adentro'],
    [/\s+(?:y\s+)?(?:con|with)\s+(?:la\s+)?verduras?\b/gi, 'Onions & Cilantro'],
    [/\s+(?:y\s+)?(?:con|with)\s+(?:solo\s+|pura\s+)?(?:cebollas?|onions?)\s+(?:por\s+dentro|adentro|dentro|inside)\b(?!\s+(?:asad|toread|cambray|y\s+cilantro|and\s+cilantro))/gi, 'Con Cebolla adentro'],
    [/\s+(?:y\s+)?(?:con|with)\s+(?:solo\s+|pura\s+)?(?:cebollas?|onions?)\b(?!\s+(?:asad|toread|cambray|y\s+cilantro|and\s+cilantro))/gi, 'Con Cebolla'],
    [/\s+(?:y\s+)?(?:con|with)\s+(?:solo\s+|puro\s+)?cilantro\s+(?:por\s+dentro|adentro|dentro|inside)\b(?!\s+(?:y\s+cebolla|and\s+onion))/gi, 'Con Cilantro adentro'],
    [/\s+(?:y\s+)?(?:con|with)\s+(?:solo\s+|puro\s+)?cilantro\b(?!\s+(?:y\s+cebolla|and\s+onion))/gi, 'Con Cilantro'],
    [/\s+(?:y\s+)?(?:con|with)\s+(?:chiles?\s+(?:jalape[nñ]os?|en\s+vinagre|curtidos?|en\s+escabeche)|jalape[nñ]os?(?:\s+en\s+vinagre)?)\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Pickled Jalapeños adentro'],
    [/\s+(?:y\s+)?(?:con|with)\s+(?:chiles?\s+(?:jalape[nñ]os?|en\s+vinagre|curtidos?|en\s+escabeche)|jalape[nñ]os?(?:\s+en\s+vinagre)?)\b/gi, 'Pickled Jalapeños'],
    [/[,;\s]+(?:y\s+)?(?:sin|no|without)\s+(?:la\s+)?verduras?\b/gi, 'No Onion, No Cilantro'],
    [/[,;\s]+(?:y\s+)?(?:sin|no|without)\s+(?:cebollas?|onions?)\s+(?:ni|y|and|or)\s+cilantro\b/gi, 'No Onion, No Cilantro'],
    [/[,;\s]+(?:y\s+)?(?:sin|no|without)\s+cilantro\s+(?:ni|y|and|or)\s+(?:cebollas?|onions?)\b/gi, 'No Onion, No Cilantro'],
    [/[,;\s]+(?:y\s+)?(?:sin|no|without)\s+(?:cebollas?|onions?)\b/gi, 'No Onion'],
    [/[,;\s]+(?:y\s+)?(?:sin|no|without)\s+cilantro\b/gi, 'No Cilantro'],
    [/[,;\s]+(?:y\s+)?(?:con|with)\s+(?:ambas\s+salsas|(?:las\s+)?dos\s+salsas|salsa\s+verde\s+y\s+(?:salsa\s+)?roj[oa]|salsa\s+roj[oa]\s+y\s+(?:salsa\s+)?verde)\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, `${BOTH_SALSAS_TOKEN} adentro`],
    [/[,;\s]+(?:y\s+)?(?:con|with)\s+(?:ambas\s+salsas|(?:las\s+)?dos\s+salsas|salsa\s+verde\s+y\s+(?:salsa\s+)?roj[oa]|salsa\s+roj[oa]\s+y\s+(?:salsa\s+)?verde)\b/gi, BOTH_SALSAS_TOKEN],
    [/[,;\s]+(?:y\s+)?(?:con|with)\s+(?:salsa|chile|picante)\s+verde\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Salsa Verde adentro'],
    [/[,;\s]+(?:y\s+)?(?:con|with)\s+(?:salsa|chile|picante)\s+verde\b/gi, 'Salsa Verde'],
    [/[,;\s]+(?:y\s+)?(?:con|with)\s+(?:salsa|chile|picante)\s+roj[oa]\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Salsa Roja adentro'],
    [/[,;\s]+(?:y\s+)?(?:con|with)\s+(?:salsa|chile|picante)\s+roj[oa]\b/gi, 'Salsa Roja'],
    [/[,;\s]+(?:y\s+)?(?:sin|no|without)\s+(?:salsas?|chiles?|picante|hot\s+sauce)\b/gi, 'Sin Salsa'],
    [/[,;\s]+(?:y\s+)?(?:salsa|chile)\s+verde\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Salsa Verde adentro'],
    [/[,;\s]+(?:y\s+)?(?:salsa|chile)\s+verde\b/gi, 'Salsa Verde'],
    [/[,;\s]+(?:y\s+)?(?:salsa|chile)\s+roj[oa]\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Salsa Roja adentro'],
    [/[,;\s]+(?:y\s+)?(?:salsa|chile)\s+roj[oa]\b/gi, 'Salsa Roja'],
    ...(/\b(?:champurrados?|caf[eé]s?|coffees?|ollas?|cajas?|cajitas?|box(?:es)?|gal[oó]n(?:es)?|gallons?)\b/i.test(q)
      ? ([
          [
            /[,;\s]+(?:y\s+)?(?:con|with)\s+(\d{1,2}|seis|six|cinco|five|cuatro|four|tres|three|dos|two|ocho|eight|diez|ten|doce|twelve)\s+(?:vasos?|vasitos?|cups?)\b/gi,
            '$1 vasos'
          ]
        ] as Array<[RegExp, string]>)
      : []),
    ...(/\b(?:platos?|plates?|huevos?|rancheros?|eggs?|breakfast|desayunos?)\b/i.test(q) &&
    !/\b(?:docenas?|dozens?|dz|orden\s+de\s+tortillas?)\b/i.test(q)
      ? ([
          [/[,;\s]+(?:(?:con|with|de)\s+)?tortillas?\s+de\s+harina\b/gi, 'Flour Tortilla'],
          [/[,;\s]+(?:(?:con|with)\s+)?flour\s+tortillas?\b/gi, 'Flour Tortilla'],
          [/[,;\s]+(?:(?:con|with|de)\s+)?tortillas?\s+de\s+ma[ií]z\b/gi, 'Corn Tortilla'],
          [/[,;\s]+(?:(?:con|with)\s+)?corn\s+tortillas?\b/gi, 'Corn Tortilla'],
          [/[,;\s]+(?:sin|no|without)\s+tortillas?\b/gi, 'No Tortillas']
        ] as Array<[RegExp, string]>)
      : []),
    ...(/\b(?:huevos?|rancheros?|eggs?|breakfast|desayunos?)\b/i.test(q)
      ? ([
          [/[,;\s]+(?:con\s+huevos?\s+)?(?:over\s+medium|t[eé]rmino\s+medio)\b/gi, 'Medium Well'],
          [/[,;\s]+(?:con\s+huevos?\s+)?(?:sunny\s+side\s+up|estrellados?)\b/gi, 'Sunny Side Up'],
          [/[,;\s]+(?:con\s+huevos?\s+)?(?:scrambled|revueltos?)\b/gi, 'Scrambled'],
          [/[,;\s]+(?:con\s+huevos?\s+)?(?:over\s+easy|volteados?|tiernos?|tibios?)\b/gi, 'Over Easy'],
          [/[,;\s]+(?:con\s+huevos?\s+)?(?:over\s+hard|bien\s+cocid[oa]s?)\b/gi, 'Well Done'],
          [/[,;\s]+(?:sin\s+yemas?|no\s+yolk|puras?\s+claras?|solo\s+claras?|egg\s+whites?)\b/gi, 'No Yolk']
        ] as Array<[RegExp, string]>)
      : []),
    ...(/\b(?:tacos?|taco\s+plates?|burritos?|mulitas?|quesadillas?|sopes?|tortas?|platos?|plates?|nachos?|huevos?)\b/i.test(q)
      ? ([
          [
            /[,;\s]+(?:y\s+)?(?:(?:con|with|add|extra)\s+)?(?:(?:un\s+)?poquit[oa]\s+|poc[oa]\s+|mucha\s+|extra\s+|light\s+|some\s+)?(?:lechugas?|lettuce)\s+(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side)\b/gi,
            'Lechuga aparte'
          ],
          [/[,;\s]+(?:y\s+)?(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:lechugas?|lettuce)\b/gi, 'No Lettuce'],
          [
            /(?:\s+(?:y\s+)?(?:con|with|add))?\s+(?:extra|m[aá]s|more|mucha|bastante|a\s+lot\s+of|lots\s+of)\s+(?:lechugas?|lettuce)(?:\s+(?:arriba|encima|on\s+top|por\s+dentro|adentro|dentro|inside))?\b/gi,
            'Extra lechuga'
          ],
          [
            /(?:\s+(?:y\s+)?(?:con|with|add))?\s+(?:(?:un\s+)?poquit[oa]|poc[oa]|pizca\s+de|light|easy|a?\s*little(?:\s+bit(?:\s+of)?)?)\s+(?:de\s+)?(?:lechugas?|lettuce)(?:\s+(?:arriba|encima|on\s+top|por\s+dentro|adentro|dentro|inside))?\b/gi,
            'Poca lechuga'
          ],
          [
            /\s+(?:y\s+)?(?:con|with|add)\s+(?:some\s+)?(?:lechugas?|lettuce)(?:\s+(?:arriba|encima|on\s+top|por\s+dentro|adentro|dentro|inside))?\b/gi,
            'Con Lechuga'
          ]
        ] as Array<[RegExp, string]>)
      : [])
  ]

  for (const [re, label] of rules) {
    re.lastIndex = 0
    const mInline = re.exec(q)
    if (mInline) {
      const resolvedLabel = mInline[1] ? label.replace('$1', mInline[1]) : label
      for (const part of resolvedLabel.split(',')) {
        const trimmed = part.trim()
        if (trimmed) addPrep(trimmed)
      }
      re.lastIndex = 0
      q = q.replace(re, ' ')
    }
  }
  q = q.replace(/,/g, ' ')

  const genericChileInlineRe =
    /\s+(?:y\s+)?(?:con|with)\s+(?:chile|chiles|chilito|salsa|salsita|picante|hot\s+sauce)(?:\s+(?:por\s+dentro|adentro|dentro|inside))?\b(?!\s+(?:verde|roj[oa]|jalape[nñ]o|en\s+vinagre|curtid|rellen))/gi
  if (genericChileInlineRe.test(q)) {
    needsSalsaChoice = true
    q = q.replace(genericChileInlineRe, ' ')
  }
  if (prepModifiers.length > 0 || needsSalsaChoice) {
    q = q.replace(/\b(?:por\s+dentro|adentro|dentro|inside)\b/gi, ' ')
  }

  // Ej. "sope de asada dorado" / "torta de asada dorada" / "burrito dorado / grilled burrito" (-> Tortilla Dorada, #8 Toast #1063) / "tacos doraditos"
  if (/\b(?:(?:bien\s+)?dorad(?:o|os|a|as|ito|itos|ita|itas)|crispy|grilled|toasted)\b/i.test(q)) {
    if (/\bsopes?\b/i.test(q)) {
      addPrep('Sope Dorado')
      q = q.replace(/\b(?:(?:bien\s+)?dorad(?:o|os|a|as|ito|itos|ita|itas)|crispy|grilled|toasted)\b/gi, ' ')
    } else if (/\btortas?\b/i.test(q)) {
      addPrep('Pan Dorado')
      q = q.replace(/\b(?:(?:bien\s+)?dorad(?:o|os|a|as|ito|itos|ita|itas)|crispy|grilled|toasted)\b/gi, ' ')
    } else if (/\b(?:burritos?|mulitas?|quesadillas?)\b/i.test(q)) {
      addPrep('Tortilla Dorada')
      q = q.replace(/\b(?:(?:bien\s+)?dorad(?:o|os|a|as|ito|itos|ita|itas)|crispy|grilled|toasted)\b/gi, ' ')
    } else if (/\btacos?\b/i.test(q)) {
      addPrep('Carne Dorada')
      q = q.replace(/\b(?:(?:bien\s+)?dorad(?:o|os|a|as|ito|itos|ita|itas)|crispy)\b/gi, ' ')
    }
  }

  const cleanedQuery = q.replace(/\s+(?:y|and)\s*$/i, ' ').replace(/\s+/g, ' ').trim()
  return { cleanedQuery, prepModifiers, needsSalsaChoice }
}

function extractPromotableCondimentsFromNotes(
  rawNotes: string | undefined,
  noteOpts?: { isCoffeeItem?: boolean }
): {
  cleanedNotes: string | undefined
  extractedModifiers: string[]
  needsSalsaChoice: boolean
} {
  if (!rawNotes || !rawNotes.trim()) {
    return { cleanedNotes: undefined, extractedModifiers: [], needsSalsaChoice: false }
  }
  // Preservar notas estructuradas del motor (MITAD X / MITAD Y, Café de Olla, conteos exactos Nx, o cláusulas "aparte/on the side")
  if (
    /\bMITAD\s+[A-ZÁÉÍÓÚÑ ]+\s*\/\s*MITAD\b/i.test(rawNotes) ||
    /\bCAMBIAR\s+ASADA\s+POR\s+POLLO\b/i.test(rawNotes) ||
    /\bHuevo\s+aparte/i.test(rawNotes) ||
    /\b(?:Solo\s+jalape[nñ]os\s+asados|Solo\s+cebolla\s+asada|Solo\s+cilantro|Solo\s+cebolla\b|Jalape[nñ]o\s+asado\s+separado)/i.test(rawNotes) ||
    /^Caf[eé]\s+de\s+Olla$/i.test(rawNotes.trim()) ||
    /\b\d+x\s+[A-Za-zÁÉÍÓÚÑáéíóúñ]+/i.test(rawNotes)
  ) {
    return { cleanedNotes: sanitizeNotes(rawNotes), extractedModifiers: [], needsSalsaChoice: false }
  }
  const extractedModifiers: string[] = []
  let needsSalsaChoice = false
  const pushMod = (m: string) => {
    if (!extractedModifiers.includes(m)) extractedModifiers.push(m)
  }
  // 0) SEGURIDAD ALIMENTARIA PRIMERO (incluso si la nota también trae "aparte", P0-O7): NUNCA promover condimentos positivos y convertir alérgenos en exclusiones manteniendo la alerta intacta en notes!
  const allergyPrefixRe = /\b(?:alergi\w*|allerg\w*|intoleran\w*)\b/i
  if (allergyPrefixRe.test(rawNotes)) {
    const normAllergy = normalizeKoreText(rawNotes)
    const withoutAparteClause = normAllergy.replace(/(?:salsa\s+(?:verde|roj[oa])|verde|roj[oa])\s+(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side)/g, ' ')
    if (/\b(?:cebollas?|onions?)\b/.test(withoutAparteClause)) pushMod('No Onion')
    if (/\bcilantro\b/.test(withoutAparteClause)) pushMod('No Cilantro')
    if (/\b(?:salsas?|chiles?|picante|verde|roj[oa]|jalapenos?)\b/.test(withoutAparteClause)) pushMod('Sin Salsa')
    return { cleanedNotes: sanitizeNotes(rawNotes), extractedModifiers, needsSalsaChoice: false }
  }
  // Si la nota es puramente lechuga aparte ("lechuga aparte" / "con lechuga aparte" / "lettuce on the side"), promover canónicamente a "Lechuga aparte"
  if (
    /^\s*(?:(?:con|with|add|extra)\s+)?(?:(?:un\s+)?poquit[oa]\s+|poc[oa]\s+|mucha\s+|extra\s+|light\s+|some\s+)?(?:lechugas?|lettuce)\s+(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side)\s*$/i.test(
      rawNotes
    )
  ) {
    return { cleanedNotes: undefined, extractedModifiers: ['Lechuga aparte'], needsSalsaChoice: false }
  }
  // Si la nota contiene "aparte" / "on the side", promover extras pagados aparte (ej. "queso aparte" en Burrito Regular)
  // o conservar intacta la cláusula "aparte" sin dejar "aparte" huérfano (P0-04)
  if (/\b(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|separad[oa]s?|on\s+the\s+side|on\s+side)\b/i.test(rawNotes)) {
    const normCoffeeNote = normalizeKoreText(rawNotes)
    // v1.6.44: "Cremas y azúcar aparte" / "Creamers and sugar on the side" sin conteo es una NOTA de empaque,
    // jamás un extra (+1x Liquid Creamer, +1x Sugar in the Raw) encima de los modificadores ya contados.
    const isBareCoffeeCondimentsSideNote =
      Boolean(noteOpts?.isCoffeeItem) &&
      /^(?:(?:las?\s+)?cremas?\s+y\s+(?:(?:el|la|los)\s+)?(?:azucar(?:es)?|endulzantes?|splendas?)|cream(?:ers?)?\s+(?:and|&)\s+(?:sugars?|sweeteners?|splendas?))\s+(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side)$/.test(
        normCoffeeNote
      )
    if (isBareCoffeeCondimentsSideNote) {
      return { cleanedNotes: sanitizeNotes(rawNotes), extractedModifiers: [], needsSalsaChoice: false }
    }
    const hasCoffeeSweetenerOrPair =
      /\b(?:azucares?|azucar|sugar|splenda|coffee\s*mate|liquid\s+creamer|creamers?)\b/.test(normCoffeeNote) ||
      (Boolean(noteOpts?.isCoffeeItem) &&
        (/\bcremas?\b/.test(normCoffeeNote) ||
          /\b(?:\d{1,2}|un[oa]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|one|two|three|four|five|six|seven|eight|nine|ten)\s*(?:y|and|&|\/)\s*(?:\d{1,2}|un[oa]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|one|two|three|four|five|six|seven|eight|nine|ten)\b/.test(
            normCoffeeNote
          )))
    if (hasCoffeeSweetenerOrPair) {
      const coffeeMods = rawNotes
        .split(/\s*[,;]\s*/)
        .map((s) => s.trim())
        .filter(Boolean)
      const hasSideCue = (s: string) =>
        /\b(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|separad[oa]s?|on\s+(?:the\s+)?side)\b/i.test(s)
      const normalizedCoffeeMods = coffeeMods.map((seg) => (hasSideCue(seg) ? seg : seg + ' aparte'))
      return { cleanedNotes: undefined, extractedModifiers: normalizedCoffeeMods, needsSalsaChoice: false }
    }
    if (
      /^\s*(?:(?:con|with|add)\s+)?(?:queso|cheese|crema|sour\s*cream|guacamole|aguacate|avocado)\s+(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|separad[oa]s?|on\s+the\s+side|on\s+side)\s*$/i.test(
        rawNotes
      )
    ) {
      return { cleanedNotes: undefined, extractedModifiers: [rawNotes.trim()], needsSalsaChoice: false }
    }
    return { cleanedNotes: sanitizeNotes(rawNotes), extractedModifiers: [], needsSalsaChoice: false }
  }
  const negLead = '(?:sin|no|without)(?:\\s+(?:nada\\s+de|ningun[oa]?|quiere|quiero|le\\s+pongas?|ponle|lleve|lleva|any|wants?))*'
  const negRules: Array<[RegExp, string[]]> = [
    [new RegExp(`\\b${negLead}\\s+(?:la\\s+)?verduras?\\b`, 'gi'), ['No Onion', 'No Cilantro']],
    [new RegExp(`\\b${negLead}\\s+(?:cebollas?|onions?)\\s+(?:ni|y|and|or)\\s+(?:(?:sin|no)\\s+)?cilantro\\b`, 'gi'), ['No Onion', 'No Cilantro']],
    [new RegExp(`\\b${negLead}\\s+cilantro\\s+(?:ni|y|and|or)\\s+(?:(?:sin|no)\\s+)?(?:cebollas?|onions?)\\b`, 'gi'), ['No Onion', 'No Cilantro']],
    [new RegExp(`\\b${negLead}\\s+(?:salsa|chile|picante)\\s+(?:roj[oa]|red)\\b`, 'gi'), ['Sin Salsa Roja']],
    [new RegExp(`\\b${negLead}\\s+(?:salsa|chile|picante)\\s+(?:verde|green)\\b`, 'gi'), ['Sin Salsa Verde']],
    [new RegExp(`\\b${negLead}\\s+(?:salsas?|chiles?|picante|hot\\s+sauce)\\b`, 'gi'), ['Sin Salsa']],
    [new RegExp(`\\b${negLead}\\s+(?:cebollas?|onions?)\\b(?!\\s+(?:asad|toread))`, 'gi'), ['No Onion']],
    [new RegExp(`\\b${negLead}\\s+cilantro\\b`, 'gi'), ['No Cilantro']],
    [new RegExp(`\\b${negLead}\\s+(?:lechugas?|lettuce)\\b`, 'gi'), ['No Lettuce']],
    [new RegExp(`\\b${negLead}\\s+(?:tomates?|jitomates?|tomato(?:es)?)\\b`, 'gi'), ['No Tomato']],
    [new RegExp(`\\b${negLead}\\s+(?:mayo|mayonesa|mayonnaise)\\b`, 'gi'), ['No Mayo']],
    [new RegExp(`\\b${negLead}\\s+(?:arroz|rice)\\b`, 'gi'), ['No Rice']],
    [new RegExp(`\\b${negLead}\\s+(?:frijol(?:es)?|beans?)\\b`, 'gi'), ['No Beans']],
    [new RegExp(`\\b${negLead}\\s+(?:crema|sour\\s*cream)\\b`, 'gi'), ['No Sour Cream']],
    [new RegExp(`\\b${negLead}\\s+(?:guacamole|guac|aguacate|avocado)\\b`, 'gi'), ['No Guacamole']],
    [new RegExp(`\\b${negLead}\\s+(?:queso|cheese)\\b`, 'gi'), ['No Cheese']]
  ]
  const noteRules: Array<[RegExp, string]> = [
    [/(?<!\b(?:sin|no|without)\s+)\b(?:con\s+todo|with\s+everything|everything\s+on\s+it|all\s+the\s+way)\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Con Todo adentro'],
    [/(?<!\b(?:sin|no|without)\s+)\b(?:con\s+todo|with\s+everything|everything\s+on\s+it|all\s+the\s+way)\b/gi, 'Con Todo'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:con\s+)?(?:cebollas?|onions?)\s+(?:y|and)(?:\s+con)?\s+cilantro\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Onions & Cilantro adentro'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:con\s+)?(?:cebollas?|onions?)\s+(?:y|and)(?:\s+con)?\s+cilantro\b/gi, 'Onions & Cilantro'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:con\s+)?cilantro\s+(?:y|and)(?:\s+con)?\s+(?:cebollas?|onions?)\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Onions & Cilantro adentro'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:con\s+)?cilantro\s+(?:y|and)(?:\s+con)?\s+(?:cebollas?|onions?)\b/gi, 'Onions & Cilantro'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:con\s+)?(?:la\s+)?verduras?\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Onions & Cilantro adentro'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:con\s+)?(?:la\s+)?verduras?\b/gi, 'Onions & Cilantro'],
    [/\b(?:partid[oa]s?|partir(?:lo|la)?|cortad[oa]s?|cortar(?:lo|la)?)\s+(?:en\s+(?:dos|2)|a\s+la\s+mitad|por\s+(?:la\s+)?mitad)\b/gi, 'Partido en Dos'],
    [/\b(?:cut|split)\s+in\s+(?:half|two|2)\b/gi, 'Partido en Dos'],
    [/\b(?:partid[oa]s?|cortad[oa]s?|cortar(?:lo|la)?)\s+en\s+(?:cuatro|4)\b/gi, 'Partido 4'],
    [/\b(?:tortillas?\s+(?:sin|no|without)\s+(?:grasa|aceite|oil|grease|fat)|(?:sin|no|without)\s+(?:grasa|aceite|oil|grease|fat)\s+(?:en\s+)?(?:la\s+|las\s+)?tortillas?)\b/gi, 'Tortilla No Grasa'],
    [/\b(?:(?:carne|meat)\s+(?:sin|no|without)\s+(?:grasa|aceite|oil|grease|fat)|(?:sin|no|without)\s+(?:grasa|aceite|oil|grease|fat)\s+(?:en\s+)?(?:la\s+)?(?:carne|meat))\b/gi, 'Carne No Grasa'],
    [/\b(?:(?:con\s+|with\s+|solo\s+|only\s+)?(?:1|un[ao]?(?:\s+sola)?|one|single)\s+tortilla|(?:sin|no|without)\s+(?:doble|double)\s+tortilla)\b/gi, '1 Tortilla'],
    [/\b(?:(?:envuelt[oa]s?\s+)?en\s+(?:papel\s+)?aluminio|(?:wrapped\s+in\s+)?foil)\b/gi, 'En Aluminio'],
    [/\b(?:protein\s+style|envuelt[oa]s?\s+en\s+lechuga|lettuce\s+wrap)\b/gi, 'Protein Style'],
    [/\bcarne\s+(?:bien\s+)?dorad[oa]s?\b/gi, 'Carne Dorada'],
    [/\btortillas?\s+(?:bien\s+)?dorad[oa]s?\b/gi, 'Tortilla Dorada'],
    [/(?:\b(?:grill(?:ed)?|toast(?:ed)?)\s+(?:that\s+|the\s+|my\s+)?(?:burritos?|quesadillas?|mulitas?|tortillas?|it)\b|\b(?:burritos?|quesadillas?|mulitas?)\s+(?:bien\s+)?(?:dorad[ao]s?|grilled|toasted)\b|\bdorar\s+(?:el\s+|la\s+|ese\s+|esa\s+)?(?:burrito|quesadilla|mulita|tortilla)\b|^\s*(?:grilled|toasted|dorado|bien\s+dorado|d[oó]ralo)\s*$)/gi, 'Tortilla Dorada'],
    [/\b(?:pan|telera)\s+(?:bien\s+)?dorad[oa]s?\b/gi, 'Pan Dorado'],
    [/\bsopes?\s+(?:bien\s+)?dorad[oa]s?\b/gi, 'Sope Dorado'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:chiles?\s+(?:jalape[nñ]os?|en\s+vinagre|curtidos?|en\s+escabeche)|pickled\s+jalape[nñ]os?)\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Pickled Jalapeños adentro'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:chiles?\s+(?:jalape[nñ]os?|en\s+vinagre|curtidos?|en\s+escabeche)|pickled\s+jalape[nñ]os?)\b/gi, 'Pickled Jalapeños'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:ambas\s+salsas|(?:las\s+|de\s+las\s+)?dos\s+salsas|salsa\s+verde\s+y\s+(?:salsa\s+)?roj[oa]|salsa\s+roj[oa]\s+y\s+(?:salsa\s+)?verde)\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, `${BOTH_SALSAS_TOKEN} adentro`],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:ambas\s+salsas|(?:las\s+|de\s+las\s+)?dos\s+salsas|salsa\s+verde\s+y\s+(?:salsa\s+)?roj[oa]|salsa\s+roj[oa]\s+y\s+(?:salsa\s+)?verde)\b/gi, BOTH_SALSAS_TOKEN],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:salsa|chile|picante)\s+verde\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Salsa Verde adentro'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:salsa|chile|picante)\s+verde\b/gi, 'Salsa Verde'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:salsa|chile|picante)\s+roj[oa]\s+(?:por\s+dentro|adentro|dentro|inside)\b/gi, 'Salsa Roja adentro'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:salsa|chile|picante)\s+roj[oa]\b/gi, 'Salsa Roja'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:frijol(?:es)?\s+(?:de\s+(?:la\s+)?olla|enteros?)|whole\s+beans?)\b/gi, 'Frijol de la Olla'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:ceboll(?:a|as|ita|itas)\s+asad(?:a|as)|grilled\s+onions?)\b/gi, 'Cebolla Asada'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:con\s+|solo\s+|pura\s+)?(?:cebollas?|onions?)\s+(?:por\s+dentro|adentro|dentro|inside)\b(?!\s+(?:asad|toread|cambray|y\s+cilantro|and\s+cilantro))/gi, 'Con Cebolla adentro'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:con\s+|solo\s+|pura\s+)?(?:cebollas?|onions?)\b(?!\s+(?:asad|toread|cambray|y\s+cilantro|and\s+cilantro))/gi, 'Con Cebolla'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:con\s+|solo\s+|puro\s+)?cilantro\s+(?:por\s+dentro|adentro|dentro|inside)\b(?!\s+(?:y\s+cebolla|and\s+onion))/gi, 'Con Cilantro adentro'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:con\s+|solo\s+|puro\s+)?cilantro\b(?!\s+(?:y\s+cebolla|and\s+onion))/gi, 'Con Cilantro'],
    [
      /(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:(?:con|with|add)\s+)?(?:extra|m[aá]s|more|mucha|bastante|a\s+lot\s+of|lots\s+of)\s+(?:lechugas?|lettuce)(?:\s+(?:arriba|encima|on\s+top|por\s+dentro|adentro|dentro|inside))?\b/gi,
      'Extra lechuga'
    ],
    [
      /(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:(?:con|with|add)\s+)?(?:(?:un\s+)?poquit[oa]|poc[oa]|pizca\s+de|light|easy|a?\s*little(?:\s+bit(?:\s+of)?)?)\s+(?:de\s+)?(?:lechugas?|lettuce)(?:\s+(?:arriba|encima|on\s+top|por\s+dentro|adentro|dentro|inside))?\b/gi,
      'Poca lechuga'
    ],
    [
      /(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:(?:con|with|add)\s+)?(?:some\s+)?(?:lechugas?|lettuce)(?:\s+(?:arriba|encima|on\s+top|por\s+dentro|adentro|dentro|inside))?\b/gi,
      'Con Lechuga'
    ],
    // Promoción de extras pagados, pura carne, tortillas y cocción de huevo desde notes -> modifiers[] (cero extras gratis en notes!)
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:(?:con|with)\s+)?(?:pura|puro|solo|all|only)\s+(?:carne|meat)\b(?!\s+(?:y|and|con|with)\s+(?:queso|cheese|frijol|beans?|arroz|rice))/gi, 'Pura Carne'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:solo|solamente|only)\s+(?:con\s+|with\s+)?(?:(?:carne|meat)\s+(?:y|and)\s+)?(?:queso|cheese)\b/gi, 'solo con queso'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:(?:con|with|add)\s+)?(?:poquit[oa]|poc[oa]|light|easy)\s+(?:queso|cheese)\b/gi, 'poquito queso'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:(?:con|with|add)\s+)?(?:poquit[oa]|poc[oa]|light|easy)\s+(?:crema|sour\s*cream)\b/gi, 'poca crema'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:(?:con|with|add)\s+)?(?:poquit[oa]|poc[oa]|light|easy)\s+(?:guacamole|guac|aguacate|avocado)\b/gi, 'poquito aguacate'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:(?:con|with|add|extra|doble|double)\s+)?(?:extra\s+)?(?:jack\s+cheese|queso(?:\s+jack)?|cheese)\b(?!\s+(?:on\s+the|aparte|cotija|fresco|nacho))/gi, 'Jack Cheese'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:(?:con|with|add|extra)\s+)?(?:extra\s+)?(?:sour\s*cream|crema(?:\s+agria)?)\b/gi, 'Sour Cream'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:(?:con|with|add|extra)\s+)?(?:extra\s+)?(?:guacamole|guac|aguacate|avocado)\b/gi, 'Guacamole'],
    [/(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:extra|doble|double|m[aá]s|more)\s+(?:carne|meat|asada|steak|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/gi, 'Double Meat'],
    [/\b(?:(?:con|with)\s+)?(?:tortillas?\s+de\s+harina|flour\s+tortillas?)\b/gi, 'Flour Tortilla'],
    [/\b(?:(?:con|with)\s+)?(?:tortillas?\s+de\s+ma[ií]z|corn\s+tortillas?)\b/gi, 'Corn Tortilla'],
    [/\b(?:over\s+medium|t[eé]rmino\s+medio)\b/gi, 'Medium Well'],
    [/\b(?:sunny\s+side\s+up|huevos?\s+estrellados?|estrellados?)\b/gi, 'Sunny Side Up'],
    [/\b(?:scrambled|huevos?\s+revueltos?|revueltos?)\b/gi, 'Scrambled'],
    [/\b(?:over\s+easy|huevos?\s+(?:volteados?|tiernos?|tibios?))\b/gi, 'Over Easy'],
    [/\b(?:puras?\s+claras?|solo\s+claras?|no\s+yolk|sin\s+yemas?)\b/gi, 'No Yolk']
  ]
  const genericNoteChileRe =
    /(?<!\b(?:sin|no|without|ni|or)\s+)\b(?:con\s+)?(?:chile|chiles|chilito|salsa|salsita|picante|hot\s+sauce)(?:\s+(?:por\s+dentro|adentro|dentro|inside))?\b(?!\s+(?:verde|roj[oa]|jalape[nñ]o|en\s+vinagre|curtid|rellen))/gi

  // v1.8.1 (Fix 152721 "Plain (no onion, cilantro, or salsa)" -> jamás partir negación distribuida en "Con Cilantro" + "Plain ( — or salsa)"):
  // 1) Colapsar paréntesis explicativos negativos tras "Plain (...)" a "Plain" limpio.
  // 2) Distribuir negación líder ("no" / "without" / "sin") sobre enumeraciones con comas antes de `.split(/,/)`.
  const normalizedRawNotesForSplit = rawNotes
    .replace(/\b(plain)\s*\(\s*(?:no|without|sin)\b[^)]*\)/gi, '$1')
    .replace(
      /\b(no|without|sin)\s+([a-záéíóúñ]+(?:\s+[a-záéíóúñ]+)?)\s*,\s*(?!(?:no|without|sin|con|with|extra|add|plus|pero|but|poco|poquito|light|easy|on\s+the\s+side|aparte|adentro|inside)\b)([a-záéíóúñ]+(?:\s+[a-záéíóúñ]+)?)(?:\s*,?\s*(?:or|ni|y|and)\s+(?!(?:no|without|sin|con|with|extra|add)\b)([a-záéíóúñ]+(?:\s+[a-záéíóúñ]+)?))?/gi,
      (_m, neg: string, i1: string, i2: string, i3?: string) =>
        i3 ? `${neg} ${i1}, ${neg} ${i2}, ${neg} ${i3}` : `${neg} ${i1}, ${neg} ${i2}`
    )

  // Procesar cláusula por cláusula para jamás corromper "No tomate, con crema" en "No tomate crema"!
  const clauses = normalizedRawNotesForSplit.split(/\s*[,;—]+\s*/).map((c) => c.trim()).filter(Boolean)
  const keptClauses: string[] = []
  for (const clause of clauses) {
    let working = ` ${clause} `
    let changed = false
    for (const [re, mods] of negRules) {
      re.lastIndex = 0
      if (re.test(working)) {
        for (const m of mods) pushMod(m)
        re.lastIndex = 0
        working = working.replace(re, ' ')
        changed = true
      }
    }
    for (const [re, modName] of noteRules) {
      re.lastIndex = 0
      if (re.test(working)) {
        pushMod(modName)
        re.lastIndex = 0
        working = working.replace(re, ' ')
        changed = true
      }
    }
    genericNoteChileRe.lastIndex = 0
    if (genericNoteChileRe.test(working)) {
      needsSalsaChoice = true
      genericNoteChileRe.lastIndex = 0
      working = working.replace(genericNoteChileRe, ' ')
      changed = true
    }
    if (!changed) {
      keptClauses.push(clause)
    } else {
      const rem = working
        .replace(/^\s*(?:y|e|and|con|with)\b|\b(?:y|e|and|con|with)\s*$/gi, ' ')
        .replace(/^[.,;—\-+/\s]+|[.,;—\-+/\s]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim()
      if (rem) keptClauses.push(rem)
    }
  }
  const joinedLeftover = keptClauses.join(' — ').trim()
  return {
    cleanedNotes: joinedLeftover ? sanitizeNotes(joinedLeftover) : undefined,
    extractedModifiers,
    needsSalsaChoice
  }
}

type BurritoHalfResolution =
  | { kind: 'none' }
  | { kind: 'ambiguous'; options: KoreMenuItem[]; messageEs: string; messageEn: string }
  | {
      kind: 'resolved'
      baseItem: KoreMenuItem
      halfModifierName?: string
      extraNote?: string
      remainingRawModifiers: string[]
      meat1: BurritoHalfMeatDef
      meat2?: BurritoHalfMeatDef
    }

function resolveBurritoHalfAndHalfRequest(params: {
  rawQueryWithoutQty: string
  rawNameFull: string
  rawModifiersList: string[]
  explicitSuperHint: boolean
  variantArg?: string
  notesArg?: string
  menu: KoreMenuItem[]
  sessionCustomerTurns?: string[]
}): BurritoHalfResolution {
  const { rawQueryWithoutQty, rawNameFull, rawModifiersList, explicitSuperHint, variantArg, notesArg, menu, sessionCustomerTurns } = params
  const normQuery = normalizeKoreText(normalizeKoreCustomerSpeech(rawQueryWithoutQty, { mode: 'drive_thru' }))
  const isBurritoQuery = /\bburritos?\b/.test(normQuery)
  const isTacoPlateOrPackQuery =
    /\btaco\s+plates?\b|\bplatos?\s+de\s+(?:\d+\s+|tres\s+|dos\s+|cuatro\s+|cinco\s+)?tacos?\b|\ben\s+(?:un|otro|el\s+mismo)\s+plato\b|\bon\s+(?:a|one|the\s+same|a\s+separate)\s+plate\b/.test(
      normQuery
    )
  const nonBurritoHalfFamily: 'Plato' | 'Super Nachos' | 'Quesadilla' | 'Mulita' | 'Torta' | null = isBurritoQuery
    ? null
    : !isTacoPlateOrPackQuery && /\b(?:platos?|plates?)\b/.test(normQuery)
      ? 'Plato'
      : /\bnachos?\b/.test(normQuery)
        ? 'Super Nachos'
        : /\bquesadillas?\b/.test(normQuery)
          ? 'Quesadilla'
          : /\bmulitas?\b/.test(normQuery)
            ? 'Mulita'
            : /\btortas?\b/.test(normQuery)
              ? 'Torta'
              : null
  if (!isBurritoQuery && !nonBurritoHalfFamily) return { kind: 'none' }

  const stripCutInHalf = (s: string) =>
    s.replace(/\b(?:cut|split)\s+in\s+(?:half|two|2)\b|\b(?:partid[oa]s?|partir(?:lo|la)?|cortad[oa]s?|cortar(?:lo|la)?)\s+(?:a\s+la\s+mitad|por\s+(?:la\s+)?mitad|en\s+(?:dos|2|mitades))\b/gi, ' ')
  const combinedText = [rawQueryWithoutQty, variantArg || '', ...rawModifiersList, notesArg || ''].join(' ')
  const normCombined = stripCutInHalf(normalizeKoreText(normalizeKoreCustomerSpeech(combinedText, { mode: 'drive_thru' })))
  const latestTurnForHalf = sessionCustomerTurns?.length ? String(sessionCustomerTurns[sessionCustomerTurns.length - 1] || '') : ''
  const normTurnForHalf = stripCutInHalf(normalizeKoreText(normalizeKoreCustomerSpeech(latestTurnForHalf, { mode: 'drive_thru' })))
  const hasExplicitHalfCue = /\b(?:mitad|half|50\s*50|campechan[oa]s?)\b/.test(normCombined)
  const hasTurnHalfCue = hasExplicitHalfCue || /\b(?:mitad|half|50\s*50|campechan[oa]s?)\b/.test(normTurnForHalf)
  const isBreakfastBurritoQuery =
    isBurritoQuery &&
    (/\b(?:huevos?|eggs?|breakfast|desayunos?)\b/.test(normQuery) ||
      /\b(?:jamon|ham|salchicha|sausage|wieners?|weenies?)\b/.test(normCombined))

  const queryMeats = extractDistinctBurritoMeatsInOrder(`${rawQueryWithoutQty} ${variantArg || ''}`)
  const modHalfMeats: BurritoHalfMeatDef[] = []
  const remainingRawModifiers: string[] = []

  for (const modEntry of rawModifiersList) {
    const modNorm = stripCutInHalf(normalizeKoreText(normalizeKoreCustomerSpeech(modEntry, { mode: 'drive_thru' })))
    const isHalfModEntry = /\b(?:mitad|half|50\s*50)\b/.test(modNorm)
    const isBareMeatInHalfTurn =
      hasTurnHalfCue &&
      /^(?:(?:de|con|with|of)\s+)?(?:carne\s+asada|asada|steak|(?:al\s+)?pastor|adobad[oa]|pollo|chicken|chorizo|cabeza|lengua|tongue|buche|carnitas)$/i.test(
        modNorm
      )
    const entryMeats = extractDistinctBurritoMeatsInOrder(modEntry)
    if ((isHalfModEntry || isBareMeatInHalfTurn) && entryMeats.length > 0) {
      for (const em of entryMeats) {
        if (!modHalfMeats.some((x) => x.key === em.key)) modHalfMeats.push(em)
      }
    } else {
      remainingRawModifiers.push(modEntry)
    }
  }

  const allDistinctMeats: BurritoHalfMeatDef[] = [...queryMeats]
  for (const mm of modHalfMeats) {
    if (!allDistinctMeats.some((x) => x.key === mm.key)) allDistinctMeats.push(mm)
  }
  if (notesArg && /\b(?:mitad|half|50\s*\/?\s*50|campechan[oa]s?)\b/i.test(notesArg)) {
    for (const nm of extractDistinctBurritoMeatsInOrder(notesArg)) {
      if (!allDistinctMeats.some((x) => x.key === nm.key)) allDistinctMeats.push(nm)
    }
  }
  if (allDistinctMeats.length < 2 && hasTurnHalfCue && latestTurnForHalf) {
    const famClauseRe = isBurritoQuery
      ? /\bburritos?\b/i
      : nonBurritoHalfFamily === 'Plato'
        ? /\b(?:platos?|plates?)\b/i
        : nonBurritoHalfFamily === 'Super Nachos'
          ? /\bnachos?\b/i
          : nonBurritoHalfFamily === 'Quesadilla'
            ? /\bquesadillas?\b/i
            : nonBurritoHalfFamily === 'Mulita'
              ? /\bmulitas?\b/i
              : /\btortas?\b/i
    const turnSegments = latestTurnForHalf
      .split(/\b(?:(?:y|e|and|plus|tambi[eé]n|also)\s+(?=(?:un|una|unos|unas|el|la|los|las|a|an|the|\d+|dos|two|tres|three|cuatro|four)\b))|[,;.!?]+/i)
      .map((s) => s.trim())
      .filter(Boolean)
    const halfSeg = turnSegments.find(
      (s) => famClauseRe.test(s) && /\b(?:mitad|half|50\s*\/?\s*50|campechan[oa]s?)\b/i.test(s)
    )
    if (halfSeg) {
      const turnHalfMeats = extractDistinctBurritoMeatsInOrder(halfSeg)
      if (turnHalfMeats.length >= 2) {
        for (const tm of turnHalfMeats) {
          if (!allDistinctMeats.some((x) => x.key === tm.key)) allDistinctMeats.push(tm)
        }
      }
    }
  }

  // Breakfast Burrito: allow ANY inventory meat combination (jamón con chorizo, jamón con salchicha, half-and-half)
  // AND full Asada -> Pollo swap ("burrito de huevo con pollo" -> Burrito Huevos con Asada + CAMBIAR ASADA POR POLLO).
  if (isBreakfastBurritoQuery) {
    const bBurritos = menu.filter((m) => /^breakfast$/i.test(m.category.trim()) && /^burrito\s+huevos\b/i.test(m.name.trim()))
    if (bBurritos.length > 0) {
      const findBreakfastSkuByMeat = (def: BurritoHalfMeatDef): KoreMenuItem | undefined =>
        bBurritos.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`Burrito Huevos con ${def.display}`))
      const hasMexicanaCue = /\bmexican[oa]?\b/.test(normCombined)
      const hasQuesoCue = /\b(?:con\s+queso|cheese)\b/.test(normCombined)
      const wantsChickenSwap =
        allDistinctMeats.length === 1 &&
        allDistinctMeats[0].key === 'pollo' &&
        !hasExplicitHalfCue
      if (wantsChickenSwap) {
        const asadaBase = bBurritos.find((m) => /burrito\s+huevos\s+con\s+asada/i.test(m.name))
        if (asadaBase) {
          const extraNote = ['CAMBIAR ASADA POR POLLO', hasMexicanaCue ? 'A la Mexicana' : '', hasQuesoCue ? 'Con Queso' : '']
            .filter(Boolean)
            .join(' — ')
          return {
            kind: 'resolved',
            baseItem: asadaBase,
            extraNote,
            remainingRawModifiers,
            meat1: allDistinctMeats[0],
          }
        }
      }
      if (allDistinctMeats.length === 1 && hasExplicitHalfCue) {
        if (hasMexicanaCue || hasQuesoCue) {
          const baseM = bBurritos.find((m) =>
            hasMexicanaCue ? /mexicana/i.test(m.name) : /con\s+queso/i.test(m.name)
          )
          if (baseM) {
            const label1 = hasMexicanaCue ? 'Mexicana' : 'Queso'
            return {
              kind: 'resolved',
              baseItem: baseM,
              halfModifierName: allDistinctMeats[0].halfOptionName,
              extraNote: `MITAD ${label1.toUpperCase()} / MITAD ${allDistinctMeats[0].display.toUpperCase()}`,
              remainingRawModifiers,
              meat1: allDistinctMeats[0],
            }
          }
        }
      }
      if (allDistinctMeats.length >= 2) {
        const [bm1, bm2] = allDistinctMeats
        const bSku1 = findBreakfastSkuByMeat(bm1)
        const bSku2 = findBreakfastSkuByMeat(bm2)
        let bBase: KoreMenuItem | undefined
        let bOther: BurritoHalfMeatDef = bm2
        let swapPolloNote = ''
        if (bSku1 && bSku2) {
          if (toKoreCents(bSku2.price) > toKoreCents(bSku1.price)) {
            bBase = bSku2
            bOther = bm1
          } else {
            bBase = bSku1
            bOther = bm2
          }
        } else if (bSku1) {
          bBase = bSku1
          bOther = bm2
        } else if (bSku2) {
          bBase = bSku2
          bOther = bm1
        } else {
          bBase = bBurritos.find((m) => /burrito\s+huevos\s+con\s+asada/i.test(m.name)) || bBurritos[0]
          bOther = bm2
          swapPolloNote = bm1.key === 'pollo' ? 'CAMBIAR ASADA POR POLLO' : `CAMBIAR ASADA POR ${bm1.display.toUpperCase()}`
        }
        if (bBase) {
          const extraParts = [swapPolloNote, hasMexicanaCue ? 'A la Mexicana' : '', hasQuesoCue ? 'Con Queso' : ''].filter(Boolean)
          return {
            kind: 'resolved',
            baseItem: bBase,
            halfModifierName: bOther.halfOptionName,
            extraNote: extraParts.length > 0 ? extraParts.join(' — ') : undefined,
            remainingRawModifiers,
            meat1: bm1,
            meat2: bm2,
          }
        }
      }
      if (hasExplicitHalfCue && allDistinctMeats.length < 2) {
        const chosenHint = allDistinctMeats.length === 1 ? ` (ya indicó una mitad de ${allDistinctMeats[0].display}; falta la segunda carne)` : ''
        const chosenHintEn = allDistinctMeats.length === 1 ? ` (customer picked ${allDistinctMeats[0].display} for one half; ask for the second meat)` : ''
        return {
          kind: 'ambiguous',
          options: bBurritos.slice(0, 6),
          messageEs: `¡Sí hacemos burritos de desayuno mitad y mitad sin costo extra!${chosenHint} Pregunta brevemente en ESPAÑOL qué dos carnes desea (Asada, Chorizo, Jamón, Salchicha, Pollo, Pastor, Cabeza, Lengua, Buche o Carnitas).`,
          messageEn: `Yes, we make half-and-half breakfast burritos at no extra charge!${chosenHintEn} Ask briefly in ENGLISH which two meats they want (Asada, Chorizo, Ham, Sausage, Chicken, Pastor, Cabeza, Lengua, Buche, or Carnitas).`,
        }
      }
    }
  }

  if (!isBurritoQuery && nonBurritoHalfFamily) {
    if (allDistinctMeats.length < 2 || (!hasTurnHalfCue && modHalfMeats.length === 0)) {
      return { kind: 'none' }
    }
    const [nbMeat1, nbMeat2] = allDistinctMeats
    const nbTierText = `${rawNameFull} ${variantArg || ''}`
    const nbNormTier = normalizeKoreText(normalizeKoreCustomerSpeech(nbTierText, { mode: 'drive_thru' }))
    const nbHasSuper =
      explicitSuperHint ||
      hasPositiveSuperWord(nbNormTier) ||
      (normTurnForHalf.length > 0 && hasPositiveSuperWord(normTurnForHalf.replace(/\bsuper\s+nachos?\b/g, ' ')))
    const nbHasRegular =
      /\b(?:regular|regulares|clasic[oa]s?|plain|standard)\b/.test(nbNormTier) ||
      NATURAL_REGULAR_TIER_CONFIRM_RE.test(nbNormTier) ||
      (normTurnForHalf.length > 0 &&
        (/\b(?:regular|regulares|clasic[oa]s?|plain|standard)\b/.test(normTurnForHalf) || NATURAL_REGULAR_TIER_CONFIRM_RE.test(normTurnForHalf)))
    if ((nonBurritoHalfFamily === 'Quesadilla' || nonBurritoHalfFamily === 'Mulita') && !nbHasSuper && !nbHasRegular) {
      const famLow = nonBurritoHalfFamily.toLowerCase()
      const r1 = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`${nonBurritoHalfFamily} ${nbMeat1.display}`))
      const r2 = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`${nonBurritoHalfFamily} ${nbMeat2.display}`))
      const s1 = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`Super ${nonBurritoHalfFamily} ${nbMeat1.display}`))
      const s2 = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`Super ${nonBurritoHalfFamily} ${nbMeat2.display}`))
      const rOpt = r1 && r2 ? (toKoreCents(r2.price) > toKoreCents(r1.price) ? r2 : r1) : r1 || r2
      const sOpt = s1 && s2 ? (toKoreCents(s2.price) > toKoreCents(s1.price) ? s2 : s1) : s1 || s2
      const ambPair = [rOpt, sOpt].filter(Boolean) as KoreMenuItem[]
      if (ambPair.length === 2) {
        return {
          kind: 'ambiguous',
          options: ambPair,
          messageEs: `El cliente pidió una ${famLow} mitad ${nbMeat1.display} y mitad ${nbMeat2.display}, pero falta saber si la prefiere Regular (${formatKoreUsd(toKoreCents(rOpt!.price))}) o Super (${formatKoreUsd(toKoreCents(sOpt!.price))}). Pregunta brevemente en ESPAÑOL: "¿Su ${famLow} mitad ${nbMeat1.display.toLowerCase()} y mitad ${nbMeat2.display.toLowerCase()} la prefiere Regular o Super?".`,
          messageEn: `Customer requested a half ${nbMeat1.display} and half ${nbMeat2.display} ${famLow}, but did not specify Regular (${formatKoreUsd(toKoreCents(rOpt!.price))}) or Super (${formatKoreUsd(toKoreCents(sOpt!.price))}). Ask briefly in ENGLISH: "Would you like your half ${nbMeat1.display.toLowerCase()} and half ${nbMeat2.display.toLowerCase()} ${famLow} Regular or Super?".`
        }
      }
    }
    const nbPrefix =
      nonBurritoHalfFamily === 'Quesadilla' || nonBurritoHalfFamily === 'Mulita'
        ? nbHasSuper
          ? `Super ${nonBurritoHalfFamily}`
          : nonBurritoHalfFamily
        : nonBurritoHalfFamily
    const nbSku1 = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`${nbPrefix} ${nbMeat1.display}`))
    const nbSku2 = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`${nbPrefix} ${nbMeat2.display}`))
    if (!nbSku1 && !nbSku2) return { kind: 'none' }
    let nbBase: KoreMenuItem
    let nbOther: BurritoHalfMeatDef
    if (nbSku1 && nbSku2) {
      if (toKoreCents(nbSku2.price) > toKoreCents(nbSku1.price)) {
        nbBase = nbSku2
        nbOther = nbMeat1
      } else {
        nbBase = nbSku1
        nbOther = nbMeat2
      }
    } else if (nbSku1) {
      nbBase = nbSku1
      nbOther = nbMeat2
    } else {
      nbBase = nbSku2!
      nbOther = nbMeat1
    }
    return {
      kind: 'resolved',
      baseItem: nbBase,
      halfModifierName: nbOther.halfOptionName,
      remainingRawModifiers,
      meat1: nbMeat1,
      meat2: nbMeat2
    }
  }

  if (!hasExplicitHalfCue && allDistinctMeats.length < 2) {
    return { kind: 'none' }
  }

  // Pide "burrito mitad y mitad" sin decir las 2 carnes aún:
  if (allDistinctMeats.length < 2) {
    let sampleOpts = menu.filter((m) => /^(?:Super\s+)?Burrito\s+(?:Asada|Pastor|Pollo)$/i.test(m.name))
    if (sampleOpts.length < 2) sampleOpts = menu.filter((m) => /burrito/i.test(m.name)).slice(0, 6)
    if (sampleOpts.length < 2) return { kind: 'none' }
    const chosenHint = allDistinctMeats.length === 1 ? ` (ya indicó una mitad de ${allDistinctMeats[0].display}; falta la segunda carne)` : ''
    const chosenHintEn = allDistinctMeats.length === 1 ? ` (customer picked ${allDistinctMeats[0].display} for one half; ask for the second meat)` : ''
    return {
      kind: 'ambiguous',
      options: sampleOpts,
      messageEs: `¡Sí hacemos burritos mitad y mitad sin costo extra!$1 Pregunta brevemente en ESPAÑOL de qué dos carnes lo desea (Asada, Pastor, Pollo, Chorizo, Cabeza, Lengua, Buche o Carnitas) y si lo prefiere Regular o Super.`.replace('$1', chosenHint),
      messageEn: `Yes, we make half-and-half burritos at no extra charge!$1 Ask concisely in ENGLISH which two meats they want (Asada, Pastor, Chicken, Chorizo, Cabeza, Lengua, Buche, or Carnitas) and whether Regular or Super.`.replace('$1', chosenHintEn)
    }
  }

  const [meat1, meat2] = allDistinctMeats

  const tierText = `${rawNameFull} ${variantArg || ''}`
  const normTierText = normalizeKoreText(normalizeKoreCustomerSpeech(tierText, { mode: 'drive_thru' }))
  const latestTurnRaw = sessionCustomerTurns?.length ? String(sessionCustomerTurns[sessionCustomerTurns.length - 1] || '') : ''
  const normLatestTurn = normalizeKoreText(normalizeKoreCustomerSpeech(latestTurnRaw, { mode: 'drive_thru' }))
    .replace(/\bsuper\s+(?:nachos?|quesadillas?|mulitas?)\b/g, ' ')
    .replace(/\b(?:cafe|coffee|coca|coke|soda|refresco)\s+regular\b|\bregular\s+(?:coffee|coke|soda|drink)\b/g, ' ')

  const isMeatOnly =
    /\b(?:meat\s+only|(?:solo|puro|pura|nomas|nada\s+mas|all)\s+(?:carne|meat))\b/.test(normCombined) ||
    /\b(?:meat\s+only|(?:solo|puro|pura|nomas|nada\s+mas|all)\s+(?:carne|meat))\b/.test(normLatestTurn)
  const hasSuper =
    explicitSuperHint ||
    hasPositiveSuperWord(normTierText) ||
    (normLatestTurn.length > 0 && hasPositiveSuperWord(normLatestTurn))
  const hasRegularWord =
    /\b(?:regular|regulares|clasic[oa]s?|plain|standard)\b/.test(normTierText) ||
    NATURAL_REGULAR_TIER_CONFIRM_RE.test(normTierText) ||
    (normLatestTurn.length > 0 &&
      (/\b(?:regular|regulares|clasic[oa]s?|plain|standard)\b/.test(normLatestTurn) || NATURAL_REGULAR_TIER_CONFIRM_RE.test(normLatestTurn)))

  // Si rawQueryWithoutQty ya es el nombre exacto de un SKU de 1 carne (ej. "Burrito Asada") y no hay historial de voz ambiguo, se respeta 'regular'.
  const isExactSingleMeatRegularSku =
    (!sessionCustomerTurns || sessionCustomerTurns.length === 0) &&
    queryMeats.length === 1 &&
    menu.some((m) => m.category === 'Burritos' && normalizeKoreText(m.name) === normQuery)

  if (!isMeatOnly && !hasSuper && !hasRegularWord && !isExactSingleMeatRegularSku) {
    const reg1 = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`Burrito ${meat1.display}`))
    const reg2 = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`Burrito ${meat2.display}`))
    const sup1 = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`Super Burrito ${meat1.display}`))
    const sup2 = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`Super Burrito ${meat2.display}`))
    const regOpt = reg1 && reg2 ? (toKoreCents(reg2.price) > toKoreCents(reg1.price) ? reg2 : reg1) : reg1 || reg2
    const supOpt = sup1 && sup2 ? (toKoreCents(sup2.price) > toKoreCents(sup1.price) ? sup2 : sup1) : sup1 || sup2
    const ambOpts = [regOpt, supOpt].filter(Boolean) as KoreMenuItem[]
    if (ambOpts.length === 2) {
      return {
        kind: 'ambiguous',
        options: ambOpts,
        messageEs: `El cliente pidió un burrito mitad ${meat1.display} y mitad ${meat2.display} (sí se hace mitad y mitad sin cargo extra), pero falta saber si lo prefiere Regular (${formatKoreUsd(toKoreCents(regOpt!.price))}) o Super (${formatKoreUsd(toKoreCents(supOpt!.price))}). Pregunta brevemente en ESPAÑOL: "¿Su burrito mitad ${meat1.display.toLowerCase()} y mitad ${meat2.display.toLowerCase()} lo prefiere Regular o Super?".`,
        messageEn: `Customer requested a half ${meat1.display} and half ${meat2.display} burrito (available at $0.00 extra), but did not specify Regular (${formatKoreUsd(toKoreCents(regOpt!.price))}) or Super (${formatKoreUsd(toKoreCents(supOpt!.price))}). Ask briefly in ENGLISH: "Would you like your half ${meat1.display.toLowerCase()} and half ${meat2.display.toLowerCase()} burrito Regular or Super?".`
      }
    }
  }

  const prefix = isMeatOnly
    ? hasSuper
      ? 'Meat Only Super Burrito'
      : 'Meat Only Burrito'
    : hasSuper
      ? 'Super Burrito'
      : 'Burrito'

  const sku1 = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`${prefix} ${meat1.display}`))
  const sku2 = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`${prefix} ${meat2.display}`))
  if (!sku1 && !sku2) return { kind: 'none' }

  let baseItem: KoreMenuItem
  let otherMeat: BurritoHalfMeatDef
  if (sku1 && sku2) {
    if (toKoreCents(sku2.price) > toKoreCents(sku1.price)) {
      baseItem = sku2
      otherMeat = meat1
    } else {
      baseItem = sku1
      otherMeat = meat2
    }
  } else if (sku1) {
    baseItem = sku1
    otherMeat = meat2
  } else {
    baseItem = sku2!
    otherMeat = meat1
  }

  return {
    kind: 'resolved',
    baseItem,
    halfModifierName: otherMeat.halfOptionName,
    remainingRawModifiers,
    meat1,
    meat2
  }
}

function reconcileBurritoHalfMeatAfterModifiers(params: {
  item: KoreMenuItem
  modifiers: KoreOrderModifier[]
  notes: string | undefined
  menu: KoreMenuItem[]
  preferredPair?: [BurritoHalfMeatDef, BurritoHalfMeatDef] | null
}): { item: KoreMenuItem; modifiers: KoreOrderModifier[]; notes: string | undefined } {
  let { item, modifiers, notes, menu, preferredPair } = params
  const isBreakfastBurrito = /^breakfast$/i.test(item.category.trim()) && /^burrito\s+huevos\b/i.test(item.name.trim())
  if (
    !isBreakfastBurrito &&
    !/^(?:(?:meat\s+only\s+)?(?:super\s+)?burritos?|platos?|(?:super\s+)?quesadillas?|(?:super\s+)?mulitas?|super\s+nachos?|tortas?)$/i.test(
      item.category.trim()
    )
  ) {
    if (
      /^(?:2|6|12)\s*lb\s+meat$/i.test(normalizeKoreText(item.name)) ||
      /^(?:medium\s+drinks|large\s+drinks|misc\.?\s+drinks)$/i.test(item.category.trim())
    ) {
      return { item, modifiers, notes }
    }
    return { item, modifiers, notes: removeHalfMeatNote(notes) }
  }
  const swapMeatMatch = isBreakfastBurrito ? /\bCAMBIAR\s+ASADA\s+POR\s+([A-ZÁÉÍÓÚÑ]+)\b/i.exec(String(notes || '')) : null
  const swappedDef = swapMeatMatch ? findBurritoMeatDef(swapMeatMatch[1]) : null
  const baseMeat =
    swappedDef ||
    findBurritoMeatDef(item.name) ||
    (isBreakfastBurrito && /mexicana/i.test(item.name)
        ? { key: 'mexicana', display: 'Mexicana', halfOptionName: '', re: /mexicana/i }
        : isBreakfastBurrito && /queso/i.test(item.name)
          ? { key: 'queso', display: 'Queso', halfOptionName: '', re: /queso/i }
          : null)
  if (!baseMeat) return { item, modifiers, notes }

  const halfGroupMods = modifiers.filter((m) => m.groupGuid === KORE_BURRITO_HALF_MEAT_GROUP_GUID || /^half\s+/i.test(m.name))
  const nonHalfMods = modifiers.filter((m) => m.groupGuid !== KORE_BURRITO_HALF_MEAT_GROUP_GUID && !/^half\s+/i.test(m.name))

  if (halfGroupMods.length === 0) {
    return { item, modifiers, notes: removeHalfMeatNote(notes) }
  }

  // Quedarse con la última mitad distinta de la carne base (permite cambiar la 2da mitad en update_item sin chocar maxSelections=1).
  const distinctHalfMods = halfGroupMods
    .map((hm) => ({ mod: hm, def: findBurritoMeatDef(hm.name) }))
    .filter((x): x is { mod: KoreOrderModifier; def: BurritoHalfMeatDef } => Boolean(x.def && x.def.key !== baseMeat.key))

  if (distinctHalfMods.length === 0) {
    // Ej. Burrito Asada + Half Asada -> es 100% Asada; limpiar redundancia.
    return { item, modifiers: nonHalfMods, notes: removeHalfMeatNote(notes) }
  }

  const chosenHalf = distinctHalfMods[distinctHalfMods.length - 1]
  let finalItem = item
  let activeBaseMeat = baseMeat
  let activeHalfMeat = chosenHalf.def
  let activeHalfMod: KoreOrderModifier = { ...chosenHalf.mod, quantity: 1 }

  // Regla de protección financiera: si la 2da carne tiene mayor precio base en la misma categoría, usar el SKU de mayor precio.
  const prefix = item.name.replace(/\s+(?:Asada|Pastor|Pollo|Chorizo|Cabeza|Lengua|Buche|Carnitas|Jamon|Salchicha)$/i, '').trim()
  const siblingHigher = menu.find(
    (m) =>
      m.category === item.category &&
      normalizeKoreText(m.name) === normalizeKoreText(`${prefix} ${activeHalfMeat.display}`) &&
      toKoreCents(m.price) > toKoreCents(item.price)
  )
  let effectiveNonHalfMods = nonHalfMods
  if (siblingHigher) {
    const swappedHalfRes = resolveModifiers(siblingHigher, [activeBaseMeat.halfOptionName])
    if (swappedHalfRes.errors.length === 0 && swappedHalfRes.modifiers.length === 1) {
      finalItem = siblingHigher
      activeHalfMod = { ...swappedHalfRes.modifiers[0], quantity: 1 }
      const prevBase = activeBaseMeat
      activeBaseMeat = activeHalfMeat
      activeHalfMeat = prevBase
      // Re-resolver nonHalfMods contra siblingHigher para actualizar groupGuid/optionGuid vigentes (P0-09)
      const remapped: KoreOrderModifier[] = []
      for (const nh of nonHalfMods) {
        const rawNm = modifierToResolvableRawName(nh)
        const rSingle = resolveModifiers(siblingHigher, [nh.quantity > 1 ? `${nh.quantity}x ${rawNm}` : rawNm])
        if (rSingle.errors.length === 0 && rSingle.modifiers.length > 0) remapped.push(...rSingle.modifiers)
        else remapped.push(nh)
      }
      effectiveNonHalfMods = remapped
    }
  }

  const [noteMeat1, noteMeat2] =
    preferredPair &&
    ((preferredPair[0].key === activeBaseMeat.key && preferredPair[1].key === activeHalfMeat.key) ||
      (preferredPair[0].key === activeHalfMeat.key && preferredPair[1].key === activeBaseMeat.key))
      ? preferredPair
      : [activeBaseMeat, activeHalfMeat]

  return {
    item: finalItem,
    modifiers: [...effectiveNonHalfMods, activeHalfMod],
    notes: upsertHalfMeatNote(notes, noteMeat1, noteMeat2)
  }
}

function tryExtractSiblingSkuSwapFromModifiers(
  baseItem: KoreMenuItem,
  menu: KoreMenuItem[],
  rawModList: string[]
): { targetItem: KoreMenuItem; remainingRawMods: string[] } | null {
  if (
    normalizeKoreText(baseItem.name) === 'taco plate' ||
    /^taco\s+plates?$/i.test(baseItem.category || '')
  ) {
    return null
  }
  for (let i = 0; i < rawModList.length; i++) {
    const rawEntry = rawModList[i]
    // Jamás tratar "mitad pastor" / "half chicken", exclusiones/extras ("No Cheese", "Sin Queso", "Extra Pollo") ni
    // modificadores de queso/frijol ("Queso Fresco", "Queso Cotija", "Jack Cheese", "Frijol de la Olla") como reemplazo del SKU base (P0-O6 + 6c12c7fd).
    if (/\b(?:mitad|half|50\s*\/\s*50|50\s+50)\b/i.test(rawEntry)) continue
    if (/^\s*(?:no|sin|without|extra|add|doble|double|light|easy|poco|poquito|more|mas|más|con|with)\b/i.test(rawEntry)) continue
    if (
      /\b(?:queso\s+(?:fresco|cotija|jack|monterey|nacho|amarillo|derretido|rayado|rallado|blanco)|fresh\s+cheese|cotija\s+cheese|jack\s+cheese|nacho\s+cheese|monterey\s+jack|frijol(?:es)?\s+de\s+la\s+olla|whole\s+beans?|refried\s+beans?)\b/i.test(
        rawEntry
      )
    ) {
      continue
    }
    const asMod = resolveModifiers(baseItem, [rawEntry])
    if (asMod.errors.length === 0 && (asMod.modifiers.length > 0 || (asMod.onTheSideNotes?.length ?? 0) > 0)) continue

    const directRes = resolveKoreMenuItem(menu, rawEntry)
    if (
      directRes.item &&
      directRes.item.guid !== baseItem.guid &&
      directRes.item.category === baseItem.category
    ) {
      return {
        targetItem: directRes.item,
        remainingRawMods: rawModList.filter((_, idx) => idx !== i)
      }
    }

    const meatMatch = SIBLING_MEAT_SWAP_RE.exec(normalizeKoreCustomerSpeech(rawEntry, { mode: 'drive_thru' }))
    const isMeatlessTargetFromBareMod = Boolean(meatMatch && /^(?:queso|cheese|frijol|bean)$/i.test(meatMatch[1]))
    const baseHasRealMeat = /\b(?:asada|pastor|adobada|pollo|chicken|steak|carnitas|chorizo|cabeza|lengua|buche|milanesa|cubana|jamon|ham|salchicha)\b/i.test(
      baseItem.name
    )
    if (meatMatch && SIBLING_MEAT_SWAP_RE.test(baseItem.name) && !(isMeatlessTargetFromBareMod && baseHasRealMeat)) {
      const candidateName = baseItem.name.replace(SIBLING_MEAT_SWAP_RE, meatMatch[1])
      const sibRes = resolveKoreMenuItem(menu, candidateName)
      if (
        sibRes.item &&
        sibRes.item.guid !== baseItem.guid &&
        sibRes.item.category === baseItem.category
      ) {
        return {
          targetItem: sibRes.item,
          remainingRawMods: rawModList.filter((_, idx) => idx !== i)
        }
      }
    }
  }
  return null
}

function isPreviousSkuOrMeatRemovalToken(rawRem: string, baseItem: KoreMenuItem): boolean {
  const remNorm = normalizeKoreText(rawRem)
  const baseNorm = normalizeKoreText(baseItem.name)
  if (!remNorm) return false
  if (remNorm === baseNorm) return true
  const baseMeat = SIBLING_MEAT_SWAP_RE.exec(baseNorm)?.[1]?.toLowerCase()
  return Boolean(baseMeat && remNorm === baseMeat)
}

const EXPLICIT_ORDER_COMPLETION_OR_TOTAL_RE =
  /\b(?:ya\s+(?:es|esta)\s+todo|eso\s+(?:es|esta)\s+todo|es\s+todo(?!\s+lo\s+que)|es\s+completo|esta\s+completo|seria\s+todo|eso\s+seria\s+todo|no\s+(?:es|seria)\s+todo|eso\s+es\s+gracias|ya\s+con\s+eso|solo\s+eso|nomas\s+eso|namas\s+eso|asi\s+esta\s+bien|con\s+eso\s+(?:es\s+todo|esta\s+bien|basta)|(?:nada\s+mas|no\s+mas)(?!\s+(?:con|de|sin|un|una|dos|tres|cuatro|cinco|carne|cebolla|cilantro|queso|crema|guacamole|salsa|arroz|frijol))|cuanto\s+(?:va\s+a\s+ser|es|seria|sale)(?!\s+(?:el|la|un|una|los|las|por|de)\s+(?:tacos?|burritos?|mulitas?|quesadillas?|tortas?|sopes?|platos?|nachos?|horchata|jamaica|pina|tamarindo|agua|cafe|champurrado|flan|cheesecake|libra|caja|olla|galon|charola|orden))|cual\s+es\s+(?:el|mi)\s+total|thats\s+all(?!\s+you\s+(?:have|got|sell))|that\s+is\s+all(?!\s+you\s+(?:have|got|sell))|that\s*ll\s+be\s+(?:all|it)|that\s+will\s+be\s+(?:all|it)|thats\s+everything|that\s+is\s+everything|thats\s+it(?!\s+for\s+(?:drinks|the\s+first))|that\s+is\s+it(?!\s+for\s+(?:drinks|the\s+first))|nothing\s+else|no\s+more(?!\s+(?:onions?|cilantro|cheese|rice|beans?|salsa|guacamole|sour\s+cream|crema|meat|ice|sugar|cream|tacos?|burritos?|tortas?|sopes?|quesadillas?|mulitas?|drinks?|aguas?))|just\s+that|all\s+set|(?:im|i\s+am|were|we\s+are)\s+good|how\s+much\s+is\s+(?:it|that|my\s+total)(?!\s+for\s+(?:a|an|the|one|two|\d+))|whats\s+(?:the|my)\s+total)\b/i

const MENU_INQUIRY_NOT_COMPLETION_RE =
  /\b(?:todo\s+lo\s+que\s+(?:tienes?|tienen|venden|hay|manejan)|all\s+(?:that\s+)?you\s+(?:guys\s+)?(?:have|got|sell|carry)|que\s+(?:mas\s+)?(?:tienes?|tienen|hay|venden|bebidas|aguas|carnes|postres|salsas)|what\s+(?:else|drinks|meats|desserts|salsas)\s+do\s+you\s+(?:guys\s+)?have)\b/i

function hasExplicitOrderCompletionOrTotalCue(turnText: string | undefined): boolean {
  if (!turnText) return false
  const norm = normalizeKoreText(normalizeKoreCustomerSpeech(turnText, { mode: 'drive_thru' }))
  if (MENU_INQUIRY_NOT_COMPLETION_RE.test(norm)) return false
  return EXPLICIT_ORDER_COMPLETION_OR_TOTAL_RE.test(norm)
}

function computePendingSalsaChoiceExtra(
  lines: KoreOrderLine[],
  opts?: KoreToolOptions
): Record<string, unknown> {
  const pending = lines.filter((l) => l.needsSalsaChoice === true)
  if (pending.length === 0) return {}
  const desc = pending.map((l) => `${l.lineId} (${l.quantity}x ${l.name})`).join(', ')
  const thirdLang = opts?.thirdLanguage || null
  const isEn = opts?.lang === 'en'
  const salsaInstruction = thirdLang
    ? `MANDATORY SALSA QUESTION: On ${desc}, the customer asked for "con todo" or "con chile/salsa" without specifying green or red salsa. Ask concisely 100% in ${thirdLang.nameEn} whether they want green salsa or red salsa, and call update_item once they answer. Do NOT call confirm_order yet!`
    : isEn
      ? `MANDATORY SALSA QUESTION: On ${desc}, the customer asked for "with everything" or "with salsa/chile" without specifying green or red salsa. Ask concisely right now: "Would you like green salsa or red salsa?" and call update_item once they answer. Do NOT call confirm_order yet!`
      : `PREGUNTA OBLIGATORIA DE SALSA: En ${desc} el cliente pidió "con todo" o "con chile/salsa" sin indicar cuál salsa. Pregunta brevemente en ESPAÑOL ahora mismo: "¿Con salsa verde o salsa roja?" (y al responder llama update_item con Salsa Verde, Salsa Roja o ambas). ¡PROHIBIDO llamar confirm_order todavía!`
  return {
    pending_salsa_choice: pending.map((l) => ({ line_id: l.lineId, item: l.name, quantity: l.quantity })),
    salsa_choice_instruction: salsaInstruction
  }
}

/**
 * Ley oficial de cocina Tacos Gavilan (`182c8c8e` + regla `005db69a` del dueño):
 * NINGÚN platillo lleva verdura (`cebolla y cilantro`) ni salsa adentro por defecto — siempre van aparte al lado gratis (`$0.00`).
 * Por lo tanto NO se interroga de oficio por condimentos o salsas en órdenes normales (permitiendo que los Fast Clips operen en `< 150 ms`).
 * `computePendingSalsaChoiceExtra` (`pending_salsa_choice`) permanece 100% activo cuando el cliente SÍ pide `"con todo"` o `"con chile/salsa"` sin color.
 */
function computeCondimentOrSalsaQuestionExtra(
  _addedLines: KoreOrderLine[],
  _menu: KoreMenuItem[],
  _opts?: KoreToolOptions
): Record<string, unknown> {
  return {}
}

function computeUnfulfilledSessionExtra(
  lines: KoreOrderLine[],
  opts?: KoreToolOptions,
  dismissedCategoryAtTurn?: Record<string, number>
): Record<string, unknown> {
  const hasTacoPlateOnTicket = lines.some((l) => /taco\s*plate/i.test(`${l.category} ${l.name}`))
  const sanitizedTurns = opts?.sessionCustomerTurns?.length
    ? hasTacoPlateOnTicket
      ? opts.sessionCustomerTurns.map((t) =>
          String(t || '').replace(
            /\b(?:taco\s+plates?|(?:plato|plate|combo)\s+de\s+(?:(?:3|tres|three)\s+)?tacos?)(?:\s+(?:con|with|de|of)\s+(?:(?:\d+|tres|three|dos|two|uno|un|one)\s+)?(?:[a-z]+\s+){0,2}tacos?(?:\s+de\s+[a-z]+)?)?/gi,
            ' '
          )
        )
      : opts.sessionCustomerTurns
    : []
  const rawFromTurns = sanitizedTurns.length > 0 ? findUnfulfilledSessionOrderCategories(sanitizedTurns, lines) : []
  const fromTurns = rawFromTurns.filter((cat) => {
    const dismissedAt = dismissedCategoryAtTurn?.[cat]
    if (dismissedAt === undefined) return true
    const turnsAfterDismissal = sanitizedTurns.slice(Math.max(0, dismissedAt))
    if (turnsAfterDismissal.length === 0) return false
    return findUnfulfilledSessionOrderCategories(turnsAfterDismissal, lines).includes(cat)
  })
  const fromExplicit = opts?.unfulfilledSessionCategories?.length
    ? filterStillUnfulfilledCategories(opts.unfulfilledSessionCategories, lines).filter((cat) => dismissedCategoryAtTurn?.[cat] === undefined)
    : []
  const pending = Array.from(new Set([...fromTurns, ...fromExplicit]))
  if (pending.length === 0) return {}
  const targetLang = opts?.thirdLanguage
    ? opts.thirdLanguage.nameEn
    : opts?.lang === 'en'
      ? 'English'
      : 'SPANISH (100% ESPAÑOL)'
  return {
    unfulfilled_session_items: pending,
    pending_items_reminder: `IMPORTANT: Earlier in this session the customer ALSO ordered [${pending.join(', ')}], which STILL has 0 lines on the ticket! Do NOT say "¿Algo más?" / "Anything else?" yet — immediately add it (if meat/variant was already stated, e.g. "3x Taco Asada" -> add_item right away!) or briefly ask the missing detail in ${targetLang}!`
  }
}

function extractParenthesizedModifiersFromName(inputName: string): { cleanedName: string; extractedMods: string[] } {
  const extractedMods: string[] = []
  const cleanedName = String(inputName || '')
    .replace(/\(([^)]{1,90})\)/g, (full, inner) => {
      if (/^(?:cortes[ií]a|courtesy|96\s*oz|16\s*oz|22\s*oz|32\s*oz|20\s*oz)$/i.test(String(inner || '').trim())) {
        return full
      }
      const trimmedInner = String(inner || '').trim()
      if (trimmedInner) {
        for (const piece of trimmedInner.split(/[,;/]+/)) {
          const p = piece.trim()
          if (p) extractedMods.push(p)
        }
      }
      return ' '
    })
    .replace(/\s+/g, ' ')
    .trim()
  return { cleanedName: cleanedName || inputName.trim(), extractedMods }
}

const MEAT_ONLY_INTENT_RE =
  /\b(?:(?:con|with|de)\s+)?(?:(?:pura|puro|solo|solamente|nomas|no\s+mas|nada\s+mas|all|only|just)\s+(?:con\s+)?|(?<!\b(?:uno|una|dos|tres|cuatro|cinco|\d+|otro|otra|un\s+poco|con|tacos?|burritos?|tortas?|sopes?|mulitas?|quesadillas?)\s+)mas\s+con\s+)(?:(?:la|the)\s+)?(?:carne|meat)\b(?!\s+(?:y|and|con|with)\s+(?:queso|cheese|frijol(?:es)?|beans?|arroz|rice))|\bmeat\s+only\b/i

function convertRemoveModifiersToExclusions(rawRemList: string[]): string[] {
  const out: string[] = []
  for (const rawRem of rawRemList) {
    const trimmed = String(rawRem || '').trim()
    if (!trimmed) continue
    if (/^(?:no|sin|without)\s+/i.test(trimmed)) {
      out.push(trimmed)
      continue
    }
    const mapped = mapBaseIngredientRemovalToNegativeOption(trimmed)
    if (mapped.length > 0) {
      for (const m of mapped) if (!out.includes(m)) out.push(m)
    } else {
      out.push(`No ${trimmed}`)
    }
  }
  return out
}

function extractUnsupportedPaidExtrasToCompanionSides(params: {
  item: KoreMenuItem
  menu: KoreMenuItem[]
  rawModifiers: string[]
  lineQuantity: number
}): {
  remainingModifiers: string[]
  companionPaidSidesToAdd: Array<{ sku: KoreMenuItem; qty: number }>
  companionPaidSideNotes: string[]
} {
  const { item, menu, rawModifiers, lineQuantity } = params
  const companionPaidSidesToAdd: Array<{ sku: KoreMenuItem; qty: number }> = []
  const companionPaidSideNotes: string[] = []
  if (
    rawModifiers.length === 0 ||
    /^(?:medium\s+drinks|large\s+drinks|misc\.?\s+drinks|desserts|sides)$/i.test(item.category.trim())
  ) {
    return { remainingModifiers: [...rawModifiers], companionPaidSidesToAdd, companionPaidSideNotes }
  }
  const isAlreadySuperWithCreamGuac = /\b(?:super\s+burritos?|super\s+quesadillas?|super\s+mulitas?|super\s+nachos?)\b/i.test(
    `${item.category} ${item.name}`
  )
  const allItemOptNames = item.modifierGroups.flatMap((g) => g.options.map((o) => normalizeKoreText(o.name)))
  const itemHasPositiveCreamOpt = allItemOptNames.some((n) => !/^no\b/.test(n) && /\b(?:sour\s+cream|crema)\b/.test(n))
  const itemIncludesCreamBase =
    isAlreadySuperWithCreamGuac || allItemOptNames.some((n) => /^no\s+(?:sour\s+cream|crema)\b/.test(n))
  const itemHasPositiveGuacOpt = allItemOptNames.some((n) => !/^no\b/.test(n) && /\b(?:guacamole|aguacate)\b/.test(n))
  const itemIncludesGuacBase =
    isAlreadySuperWithCreamGuac ||
    /\btortas?\b/i.test(`${item.category} ${item.name}`) ||
    allItemOptNames.some((n) => /^no\s+(?:guacamole|aguacate)\b/.test(n))
  const itemHasDoubleMeatOpt = allItemOptNames.some((n) => /^(?:double|extra|add)\s+(?:meat|carne)$/.test(n))
  const sideCreamSku = !itemHasPositiveCreamOpt ? menu.find((m) => /^sour\s+cream$/i.test(normalizeKoreText(m.name))) : undefined
  const sideGuacSku = !itemHasPositiveGuacOpt ? menu.find((m) => /^guacamole$/i.test(normalizeKoreText(m.name))) : undefined
  const sideCarneSku = !itemHasDoubleMeatOpt ? menu.find((m) => /^side\s+order\s+carne$/i.test(normalizeKoreText(m.name))) : undefined

  const remainingModifiers: string[] = []
  for (const em of rawModifiers) {
    const emNorm = normalizeKoreText(em)
    const isNegEm = /^\s*(?:no|sin|without|hold|nada\s+de)\b/.test(emNorm)
    const isExtraCreamOrGuac = /\b(?:extra|doble|double)\b/.test(emNorm)
    if (
      !isNegEm &&
      !itemHasPositiveCreamOpt &&
      (!itemIncludesCreamBase || isExtraCreamOrGuac) &&
      /^(?:(?:con|with|add|extra|doble|double|poquit[oa]|poc[oa]|light|easy)\s+)?(?:sour\s*cream|crema(?:\s+agria)?)(?:\s+(?:aparte|on\s+the\s+side))?$/.test(
        emNorm
      )
    ) {
      if (sideCreamSku && !companionPaidSidesToAdd.some((s) => s.sku.guid === sideCreamSku.guid)) {
        companionPaidSidesToAdd.push({ sku: sideCreamSku, qty: 1 })
      }
      const creamNote = /poquit|poc|light|easy/.test(emNorm)
        ? 'Poca crema'
        : isExtraCreamOrGuac && itemIncludesCreamBase
          ? 'Extra crema'
          : 'Con crema'
      if (!companionPaidSideNotes.includes(creamNote)) companionPaidSideNotes.push(creamNote)
      continue
    }
    if (
      !isNegEm &&
      !itemHasPositiveGuacOpt &&
      (!itemIncludesGuacBase || isExtraGuac(emNorm)) &&
      /^(?:(?:con|with|add|extra|doble|double|poquit[oa]|poc[oa]|light|easy)\s+)?(?:guacamole|guac|aguacate|avocado)(?:\s+(?:aparte|on\s+the\s+side))?$/.test(
        emNorm
      )
    ) {
      if (sideGuacSku && !companionPaidSidesToAdd.some((s) => s.sku.guid === sideGuacSku.guid)) {
        companionPaidSidesToAdd.push({ sku: sideGuacSku, qty: 1 })
      }
      const guacNote = /poquit|poc|light|easy/.test(emNorm)
        ? 'Poco guacamole'
        : isExtraCreamOrGuac && itemIncludesGuacBase
          ? 'Extra guacamole'
          : 'Con guacamole'
      if (!companionPaidSideNotes.includes(guacNote)) companionPaidSideNotes.push(guacNote)
      continue
    }
    if (
      !isNegEm &&
      !itemHasDoubleMeatOpt &&
      !/\b(?:mitad|half|50\s*50)\b/.test(emNorm) &&
      (/^(?:(?:con|with)\s+)?(?:extra|doble|double|add|agregar?|agrega|mas|more)\s+(?:de\s+)?(?:carne\s+asada|al\s+pastor|carne|meat|protein|asada|steak|beef|pastor|adobada|pollo|chicken|cabeza|beef\s+head|lengua|tongue|buche|chorizo|mexican\s+sausage|carnitas|milanesa)$/.test(
        emNorm
      ) ||
        /^(?:carne\s+asada|al\s+pastor|carne|meat|protein|asada|steak|beef|pastor|adobada|pollo|chicken|cabeza|lengua|tongue|buche|chorizo|carnitas|milanesa)\s+(?:extra|doble|double)$/.test(
          emNorm
        ))
    ) {
      if (sideCarneSku && !companionPaidSidesToAdd.some((s) => s.sku.guid === sideCarneSku.guid)) {
        companionPaidSidesToAdd.push({ sku: sideCarneSku, qty: lineQuantity })
      }
      if (!companionPaidSideNotes.includes('Doble carne')) companionPaidSideNotes.push('Doble carne')
      continue
    }
    remainingModifiers.push(em)
  }
  return { remainingModifiers, companionPaidSidesToAdd, companionPaidSideNotes }
}

function isExtraGuac(emNorm: string): boolean {
  return /\b(?:extra|doble|double)\b/.test(emNorm)
}

const UNAVAILABLE_MEAT_PATTERN =
  /\b(tripas?|tripes?|fajitas?|bacon|tocino|suadero|asaderos?|cachetes?|trompas?|birria|barbacoa|chicharron(?:es)?|sesos?|mollejas?|cueritos?|costillas?|alambre|tinga|cochinita|pescado|fish|camaron(?:es)?|shrimp|mariscos?|picadillo|ground\s+beef|carne\s+molida|arrachera|cecina|machaca|panza|menudo|pozole|cabrito|borrego|chivo|pavo|turkey|moronga|longaniza|(?:tacos?\s+de|carne\s+de)\s+ojo|(?:de|con)\s+(?:nana|surtida|maciza))\b/gi

export function findUnavailableMeatsInText(text: string): string[] {
  const norm = normalizeKoreText(String(text ?? ''))
  if (!norm) return []
  const found: string[] = []
  UNAVAILABLE_MEAT_PATTERN.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = UNAVAILABLE_MEAT_PATTERN.exec(norm)) !== null) {
    let rawTok = String(m[1] || m[0] || '')
      .replace(/^(?:tacos?\s+de|carne\s+de|de|con)\s+/i, '')
      .trim()
    if (/^asaderos?$/i.test(rawTok)) rawTok = 'suadero'
    if (rawTok && !found.includes(rawTok)) found.push(rawTok)
  }
  return found
}

const VALID_MENU_MEAT_TURN_CHECKS: ReadonlyArray<{ skuRe: RegExp; turnRe: RegExp }> = [
  { skuRe: /\basada\b/i, turnRe: /\b(?:asada|asado|sasada|steak|carne\s+asada|res|beef)\b/i },
  { skuRe: /\bpastor\b/i, turnRe: /\b(?:pastor|adobada|al\s+pastor)\b/i },
  { skuRe: /\bpollo\b/i, turnRe: /\b(?:pollo|chicken)\b/i },
  { skuRe: /\bcarnitas\b/i, turnRe: /\b(?:carnitas|pork|puerco|cerdo)\b/i },
  { skuRe: /\bchorizo\b/i, turnRe: /\b(?:chorizo|mexican\s+sausage)\b/i },
  { skuRe: /\bcabeza\b/i, turnRe: /\b(?:cabeza|beef\s+head)\b/i },
  { skuRe: /\blengua\b/i, turnRe: /\b(?:lengua|tongue)\b/i },
  { skuRe: /\bbuche\b/i, turnRe: /\b(?:buche|stomach)\b/i },
  { skuRe: /\bmilanesa\b/i, turnRe: /\b(?:milanesa|breaded)\b/i },
  { skuRe: /\bjamon\b/i, turnRe: /\b(?:jamon|ham)\b/i },
  { skuRe: /\bsalchicha\b/i, turnRe: /\b(?:salchicha|wiener|hot\s*dog|sausage)\b/i }
]

function buildUnavailableMeatFailure(
  state: KoreOrderState,
  unavailableList: string[],
  opts?: KoreToolOptions,
  blockedSubstituteName?: string
): KoreToolOutcome {
  const thirdLang = opts?.thirdLanguage || null
  const isEn = opts?.lang === 'en'
  const hasOnlyTripa = unavailableList.every((u) => /^tripas?$|^tripes?$/i.test(u))
  const listStr = unavailableList.join(', ')
  if (blockedSubstituteName) {
    return fail(
      state,
      'unavailable_meat_no_silent_swap',
      thirdLang
        ? `STRICTLY FORBIDDEN to substitute ${listStr} with "${blockedSubstituteName}" without customer approval! Politely tell the customer 100% in ${thirdLang.nameEn} that we do NOT carry ${listStr}, list our 8 meats (asada, pastor, chicken, carnitas, chorizo, cabeza, lengua, buche), and ask which meat they prefer.`
        : isEn
          ? `STRICTLY FORBIDDEN to substitute ${listStr} with "${blockedSubstituteName}"! Politely say: "Sorry, we don't carry ${listStr} at Tacos Gavilan. We have asada, pastor, chicken, carnitas, chorizo, cabeza, lengua, and buche — which one would you like instead?"`
          : `PROHIBIDO sustituir ${listStr} por "${blockedSubstituteName}" a tu libre albedrío! Dile amablemente al cliente: "Disculpe, en Tacos Gavilan no manejamos ${listStr}. Tenemos asada, pastor, pollo, carnitas, chorizo, cabeza, lengua y buche. ¿De cuál carne le gustaría en su lugar?"`,
      opts
    )
  }
  if (hasOnlyTripa) {
    return fail(
      state,
      'item_not_found',
      thirdLang
        ? `Reply warmly like a real cashier 100% in ${thirdLang.nameEn}: "Sorry, we no longer carry tripa. Would you like a different meat instead?" (We have asada, pastor, chicken, carnitas, chorizo, cabeza, lengua, and buche.)`
        : isEn
          ? 'Sorry, we no longer carry tripa. Would you like a different meat instead? We have asada, pastor, chicken, carnitas, chorizo, cabeza, lengua, and buche.'
          : 'Disculpe, ya no manejamos tripa. ¿Le gustaría cambiarla por otra carne? Tenemos asada, pastor, pollo, carnitas, chorizo, cabeza, lengua y buche.',
      opts
    )
  }
  return fail(
    state,
    'item_not_found',
    thirdLang
      ? `Reply warmly like a real cashier 100% in ${thirdLang.nameEn}: we do NOT carry ${listStr}. Offer our 8 meats (asada, pastor, chicken, carnitas, chorizo, cabeza, lengua, buche) and ask which they prefer.`
      : isEn
        ? `Sorry, we don't carry ${listStr} at Tacos Gavilan. We have asada, pastor, chicken, carnitas, chorizo, cabeza, lengua, and buche. Which meat would you like instead?`
        : `Disculpe, en Tacos Gavilan no manejamos ${listStr}. Tenemos asada, pastor, pollo, carnitas, chorizo, cabeza, lengua y buche. ¿De cuál carne le gustaría en su lugar?`,
    opts
  )
}

function checkSilentUnavailableMeatSwap(
  itemName: string,
  opts?: KoreToolOptions
): string[] | null {
  const latestTurn = opts?.sessionCustomerTurns?.length
    ? String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] || '')
    : ''
  if (!latestTurn) return null
  const unavailableInTurn = findUnavailableMeatsInText(latestTurn)
  if (unavailableInTurn.length === 0) return null
  const normTurn = normalizeKoreText(latestTurn)
  const normItem = normalizeKoreText(itemName)
  for (const check of VALID_MENU_MEAT_TURN_CHECKS) {
    if (check.skuRe.test(normItem)) {
      if (!check.turnRe.test(normTurn)) {
        return unavailableInTurn
      }
      return null
    }
  }
  return null
}

function findExactLiteralMenuSku(menu: KoreMenuItem[], rawInput: string): KoreMenuItem | undefined {
  const trimmed = String(rawInput || '').trim()
  if (!trimmed) return undefined
  const normExact = normalizeKoreText(trimmed)
  if (!normExact) return undefined
  const direct = menu.find((m) => normalizeKoreText(m.name) === normExact)
  if (direct) return direct
  if (/^\d+x\s+ollas\b/i.test(trimmed)) {
    const strippedInput = normalizeKoreText(trimmed.replace(/\([^)]*\)/g, ' '))
    return menu.find(
      (m) => /^\d+x\s+ollas\b/i.test(m.name.trim()) && normalizeKoreText(m.name.replace(/\([^)]*\)/g, ' ')) === strippedInput
    )
  }
  return undefined
}

function toolAddItem(state: KoreOrderState, menu: KoreMenuItem[], args: Record<string, any>, opts?: KoreToolOptions): KoreToolOutcome {
  const rawNameInput = String(args.item_name || args.itemName || args.name || '').trim()
  if (!rawNameInput) return fail(state, 'missing_item_name', 'item_name is required.', opts)
  const exactLiteralSku = findExactLiteralMenuSku(menu, rawNameInput)
  const parenSplit = exactLiteralSku
    ? { cleanedName: exactLiteralSku.name, extractedMods: [] as string[] }
    : extractParenthesizedModifiersFromName(rawNameInput)
  const rawName = parenSplit.cleanedName
  const liveRemovalExclusions = convertRemoveModifiersToExclusions(parseStringList(args.remove_modifiers))
  const parsedModifiersSplit = splitSuperHintFromRawMods([
    ...parseStringList(args.modifiers),
    ...parenSplit.extractedMods,
    ...liveRemovalExclusions
  ])
  const rawModifiersList = parsedModifiersSplit.cleaned
  const unavailableMeatsInArgs = findUnavailableMeatsInText(`${rawName} ${rawModifiersList.join(' ')}`)
  if (unavailableMeatsInArgs.length > 0) {
    return buildUnavailableMeatFailure(state, unavailableMeatsInArgs, opts)
  }
  // Postres no vendidos (churros, tres leches, arroz con leche, rice pudding, nieve, pastel de cumpleaños) -> ofrecer solo Flan y Cheesecake (M2-#9)
  const normRawForDessert = normalizeKoreText(rawName)
  const dessertStem = normRawForDessert.replace(/(?:es|s)$/, '')
  const menuExplicitlyCarriesDessert =
    normRawForDessert.length >= 3 &&
    menu.some((m) => {
      const mn = normalizeKoreText(m.name)
      return mn === normRawForDessert || (dessertStem.length >= 3 && mn.replace(/(?:es|s)$/, '') === dessertStem)
    })
  if (
    !menuExplicitlyCarriesDessert &&
    /\b(?:churros?|tres\s+leches|arroz\s+con\s+leche|rice\s+pudding|nieves?|(?<!\b(?:te|tea|cafe|coffee|agua|bebida)\s+)helados?|ice\s+cream|sopapillas?|brownies?|pastel(?:es)?\s+de\s+(?:cumpleanos|chocolate|vainilla|fresa|tres\s+leches)|birthday\s+cakes?|chocolate\s+cakes?|cupcakes?|donuts?|donas?|pan\s+dulce|conchas?|gelatina|jello|bunuelos?)\b/i.test(
      normRawForDessert
    )
  ) {
    const flanSku = menu.find((m) => /^flan$/i.test(normalizeKoreText(m.name)))
    const cheeseSku = menu.find((m) => /^cheesecake$/i.test(normalizeKoreText(m.name)))
    const dessertSuggs = [flanSku, cheeseSku].filter(Boolean) as KoreMenuItem[]
    const flanP = flanSku ? formatKoreUsd(toKoreCents(flanSku.price)) : '$4.79'
    const cheeseP = cheeseSku ? formatKoreUsd(toKoreCents(cheeseSku.price)) : '$4.79'
    const thirdLang = opts?.thirdLanguage || null
    const isEn = opts?.lang === 'en'
    const dessertMsg = thirdLang
      ? `Politely tell the customer 100% in ${thirdLang.nameEn} that we do not carry "${rawName}"; our only desserts are Flan (${flanP}) and Cheesecake (${cheeseP}).`
      : isEn
        ? `Sorry, we don't carry "${rawName}" at Tacos Gavilan. For dessert we have Flan (${flanP}) and Cheesecake (${cheeseP}). Would you like either of those?`
        : `Disculpe, no manejamos "${rawName}" en Tacos Gavilan. De postre solo tenemos Flan (${flanP}) y Cheesecake (${cheeseP}). ¿Le gustaría alguno de los dos?`
    return fail(state, 'item_not_found', dessertMsg, opts, {
      suggestions: suggestionList(dessertSuggs)
    })
  }
  if (isUnavailableJuiceQuery(rawName)) {
    return buildUnavailableJuiceFailure(state, menu, rawName, opts)
  }
  // Guardia v1.6.8 (#580/#606): bloquear Flan/Cheesecake alucinado si el último turno del cliente no mencionó postre/flan/cheesecake/plan
  if (/\b(?:flan|cheesecake)\b/i.test(normRawForDessert) && opts?.sessionCustomerTurns?.length) {
    const recentTurn = String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] || '')
    const hasDessertCue =
      /\b(?:flans?|flanes|plan(?:es)?|cheesecake|cheese\s*cakes?|pay\s+de\s+queso|pie\s+de\s+queso|postres?|desserts?|dulce)\b/i.test(
        recentTurn
      )
    const isShortAffirm =
      /^(?:s[ií]|si|yes|yeah|yep|ok|okay|claro|por\s+favor|please|dale|uno|una|one|ese|esa|that\s+one)[.!?\s]*$/i.test(
        recentTurn.trim()
      )
    if (!hasDessertCue && !isShortAffirm) {
      return fail(
        state,
        'unrequested_dessert_guard',
        opts.lang === 'en'
          ? 'Do not add Flan or Cheesecake unless the customer actually asked for a dessert. Ask briefly what they would like to order.'
          : 'No agregues Flan ni Cheesecake si el cliente no pidió postre explícitamente. Pregunta brevemente qué desea ordenar.',
        opts,
        { item: rawName }
      )
    }
  }
  // "chips and guacamole" / "chips con guacamole" -> agregar Chips ($3.39) + Guacamole ($2.49) (M2-#8)
  if (
    /\b(?:chips|totopos|papitas)\s+(?:and|y|con|with)\s+(?:guac(?:amole)?|aguacate)\b/i.test(normRawForDessert) &&
    !/\bnachos?\b/i.test(normRawForDessert)
  ) {
    const chipsSku = menu.find((m) => /^chips$/i.test(normalizeKoreText(m.name)))
    const guacSku = menu.find((m) => /^guacamole$/i.test(normalizeKoreText(m.name)))
    if (chipsSku && guacSku) {
      const leadCg = splitLeadingQuantity(rawName)
      const qCg = parseQuantity(args.quantity, leadCg.qty ?? 1)
      if (qCg.error || qCg.qty === null) return fail(state, 'invalid_quantity', qCg.error || 'Invalid quantity.', opts)
      const baseLinesCg = state.status === 'cancelled' ? [] : state.lines
      if (baseLinesCg.length + 2 > 100) {
        return fail(state, 'order_too_large', 'A drive-thru order is limited to 100 lines.', opts)
      }
      if (totalPieces(baseLinesCg) + qCg.qty * 2 > KORE_MAX_ORDER_ITEMS) {
        return fail(state, 'order_too_large', `A drive-thru order is limited to ${KORE_MAX_ORDER_ITEMS} items.`, opts)
      }
      const sub1 = toolAddItem(state, menu, { item_name: chipsSku.name, quantity: qCg.qty, notes: args.notes }, opts)
      if (!(sub1.result as any).ok) return sub1
      const sub2 = toolAddItem(sub1.state, menu, { item_name: guacSku.name, quantity: qCg.qty }, opts)
      if (!(sub2.result as any).ok) return { state, result: sub2.result }
      return sub2
    }
  }
  if (isLikelyBackgroundMediaSpeech(rawName)) {
    return fail(
      state,
      'background_media_ignored',
      'Input looks like background TV/radio monologue, not a food order. Do not add anything; briefly ask the customer to repeat their order.',
      opts
    )
  }
  const nadaItemCheck = detectAmbiguousMeatNadaCollision(rawName)
  const nadaModCheck = !nadaItemCheck.matched
    ? rawModifiersList.map((m) => detectAmbiguousMeatNadaCollision(m)).find((c) => c.matched)
    : null
  const activeNadaCollision = nadaItemCheck.matched ? nadaItemCheck : nadaModCheck
  if (activeNadaCollision?.matched) {
    const hintedQty =
      activeNadaCollision.quantity ??
      (typeof args.quantity === 'number' && Number.isInteger(args.quantity) && args.quantity > 0 ? args.quantity : null)
    const confirmEs = hintedQty && hintedQty > 1 ? `¿${hintedQty} de asada?` : '¿Te refieres a carne asada?'
    return fail(
      state,
      'clarify_meat_nada_asada',
      `Phonetic STT collision detected ("nada" sounds like "de asada"). Do NOT add anything yet — ask the customer briefly: "${confirmEs}" / "Did you mean carne asada?" before calling add_item again.`,
      opts,
      { suggested_meat: 'Asada', ...(hintedQty ? { detected_quantity: hintedQty } : {}) }
    )
  }

  const lead = exactLiteralSku ? { qty: null, rest: exactLiteralSku.name } : splitLeadingQuantity(rawName)
  const qtyParse = parseQuantity(args.quantity, lead.qty ?? 1)
  if (qtyParse.error || qtyParse.qty === null) return fail(state, 'invalid_quantity', qtyParse.error || 'Invalid quantity.', opts)
  let quantity = qtyParse.qty
  if (exactLiteralSku && /^2x\s+ollas\b/i.test(exactLiteralSku.name.trim()) && quantity === 2 && opts?.sessionCustomerTurns?.length) {
    const turnCheck2x = normalizeKoreText(
      normalizeKoreCustomerSpeech(
        opts.sessionCustomerTurns.slice(-2).join(' . '),
        { mode: 'drive_thru' }
      )
    )
    const explicitlyAskedFourBoxesOrTwoDoublePacks =
      /\b(?:4|cuatro|four)\s+(?:cajas?|ollas?|boxes?|galones?|gallons?)\b/.test(turnCheck2x) ||
      /\b384\s*(?:oz|onzas?)\b/.test(turnCheck2x) ||
      /\b(?:2|dos|two)\s+(?:paquetes?|combos?|ordenes?|orders?)\s+(?:dobles?|de\s+(?:2|dos)\s+(?:ollas?|cajas?))\b/.test(turnCheck2x)
    if (!explicitlyAskedFourBoxesOrTwoDoublePacks) {
      quantity = 1
    }
  }

  // Vasos adicionales de cortesía ($0.00): "6 vasos", "vasos" (qty 6), "extra cups" -> anexar nota limpia a la bebida/caja 96 oz o registrar cortesía $0.00
  const normBareCups = normalizeKoreText(lead.qty !== null ? lead.rest : rawName)
  if (
    /^(?:(?:extra|empty|adicionales?|de\s+cortesia|cortesia|gratis|free|vacios?)\s+)?(?:vasos?|vasitos?|cups?)(?:\s+(?:extras?|empty|adicionales?|de\s+cortesia|cortesia|gratis|free|vacios?|para\s+champurrado|para\s+cafe))?$/.test(
      normBareCups
    )
  ) {
    const cupNote = opts?.lang === 'en' ? `${quantity} extra cups` : `${quantity} vasos`
    const baseSt = state.status === 'cancelled' ? { ...state, lines: [], status: 'building' as const } : state
    let targetIdx = -1
    for (let i = baseSt.lines.length - 1; i >= 0; i--) {
      if (/96|olla|box|gallon|champurrado|cafe|coffee|drinks/i.test(`${baseSt.lines[i].category} ${baseSt.lines[i].name}`)) {
        targetIdx = i
        break
      }
    }
    if (targetIdx < 0 && baseSt.lines.length > 0) targetIdx = baseSt.lines.length - 1
    if (targetIdx >= 0) {
      const targetLine = baseSt.lines[targetIdx]
      const mergedNote = sanitizeNotes([targetLine.notes, cupNote].filter(Boolean).join(' — '))
      const updatedLines = baseSt.lines.map((l, idx) => (idx === targetIdx ? { ...l, notes: mergedNote } : l))
      const nextCups = bump(baseSt, updatedLines, { status: 'building' })
      return ok(nextCups, 'added_courtesy_cups', `Recorded ${cupNote} ($0.00) on ${targetLine.name}.`, opts, {
        line_id: targetLine.lineId
      })
    }
    const lineNumCups = baseSt.nextLineNumber || 1
    const cupCourtesyItem = KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:water_cup']
    const cupSubOrderRaw = opts?.subOrder ?? baseSt.activeSubOrder
    const cupSubOrder = Number.isInteger(cupSubOrderRaw) && (cupSubOrderRaw as number) >= 1 && (cupSubOrderRaw as number) <= 4 ? (cupSubOrderRaw as number) : 1
    const stampCupSubOrder = (baseSt.expectedSubOrders ?? 1) >= 2 || cupSubOrder >= 2 || opts?.subOrder !== undefined
    const freeCupLine = recomputeLine({
      lineId: `L${lineNumCups}`,
      itemGuid: 'courtesy:item:empty_cups',
      name: opts?.lang === 'en' ? 'Courtesy Cups' : 'Vasos de cortesía',
      category: cupCourtesyItem.category,
      quantity,
      basePrice: 0,
      basePriceCents: 0,
      unitPrice: 0,
      unitPriceCents: 0,
      modifiers: [],
      notes: undefined,
      ...(stampCupSubOrder ? { subOrder: cupSubOrder } : {}),
      lineTotal: 0,
      lineTotalCents: 0
    })
    const nextEmptyCups = bump(baseSt, [...baseSt.lines, freeCupLine], {
      status: 'building',
      sessionKind: 'customer_order',
      driverPickup: baseSt.driverPickup ?? null,
      nextLineNumber: lineNumCups + 1
    })
    return ok(nextEmptyCups, 'added', `Added ${quantity} x ${freeCupLine.name} ($0.00).`, opts, {
      line_id: freeCupLine.lineId
    })
  }

  const rawQueryBeforePrep = lead.qty !== null ? lead.rest : rawName
  const inlinePrep = extractInlinePrepModifiersFromItemName(rawQueryBeforePrep)
  let effectiveItemQuery = inlinePrep.cleanedQuery || rawQueryBeforePrep

  // A02: Si effectiveItemQuery es un sustantivo base sin proteína ("Burrito", "Torta", "Taco", "Sope", "Quesadilla", "Mulita", "Plato")
  // y Gemini mandó 1 única proteína en modifiers o variant (ej. add_item({ item_name: "Burrito", modifiers: ["Jamon"] })), rescatarla antes de resolveKoreMenuItem.
  const normBaseDishCheck = normalizeKoreText(effectiveItemQuery)
  const isBareBaseDishNoun =
    /^(?:(?:meat\s+only\s+)?(?:super\s+)?|(?:regular(?:es)?|sencill[oa]s?|normal(?:es)?)\s+)?(?:burritos?|tortas?|tacos?|sopes?|quesadillas?|mulitas?|platos?|plates?)(?:\s+(?:regular(?:es)?|super|sencill[oa]s?|normal(?:es)?))?$/i.test(
      normBaseDishCheck
    )
  if (isBareBaseDishNoun) {
    const hasHalfCueForRescue = /\b(?:mitad|half|50\s*50)\b/i.test(
      `${rawNameInput} ${args.variant ? String(args.variant) : ''} ${rawModifiersList.join(' ')}`
    )
    if (!hasHalfCueForRescue) {
      const baseProteinPatterns: ReadonlyArray<[RegExp, string]> = [
        [/^(?:carne\s+asada|asada|steak|grilled\s+steak)$/, 'Asada'],
        [/^(?:(?:al\s+)?pastor|adobad[oa])$/, 'Pastor'],
        [/^(?:pollo|chicken|grilled\s+chicken)$/, 'Pollo'],
        [/^(?:chorizo|mexican\s+sausage)$/, 'Chorizo'],
        [/^(?:carnitas|fried\s+pork|pulled\s+pork)$/, 'Carnitas'],
        [/^(?:cabeza|beef\s+head)$/, 'Cabeza'],
        [/^(?:lengua|(?:beef\s+)?tongue)$/, 'Lengua'],
        [/^(?:buche|pork\s+(?:stomach|maw))$/, 'Buche'],
        [/^(?:jamon|ham)$/, 'Jamon'],
        [/^(?:salchichas?|sausages?|wieners?|hot\s*dogs?)$/, 'Salchicha'],
        [/^(?:tocino|bacon)$/, 'Tocino'],
        [/^(?:milanesa|breaded\s+steak)$/, 'Milanesa'],
        [/^(?:cuban[oa])$/, 'Cubana'],
        [/^(?:vegetarian[oa]?|veggie)$/, 'Vegetariano']
      ]
      const matchStandaloneBaseProtein = (rawCandidate: string): string | null => {
        const normC = normalizeKoreText(rawCandidate)
        if (!normC) return null
        if (/\b(?:no|sin|without|hold|nada|extra|doble|double|triple|add|agregar?|agrega|mas|more|mitad|half|50\s*50)\b/.test(normC)) {
          return null
        }
        const strippedC = normC
          .replace(/^(?:(?:de|con|with|of|regular(?:es)?|sencill[oa]s?|normal(?:es)?|super)\s+)+/, '')
          .replace(/(?:\s+(?:regular(?:es)?|sencill[oa]s?|normal(?:es)?|super))+$/, '')
          .trim()
        for (const [re, canonical] of baseProteinPatterns) {
          if (re.test(strippedC)) return canonical
        }
        return null
      }
      const variantPieces = args.variant
        ? String(args.variant)
            .split(/[,;/]+/)
            .map((s) => s.trim())
            .filter(Boolean)
        : []
      const variantProteins = variantPieces.map(matchStandaloneBaseProtein).filter((p): p is string => p !== null)
      const modProteinHits: Array<{ idx: number; protein: string }> = []
      rawModifiersList.forEach((rm, idx) => {
        const p = matchStandaloneBaseProtein(rm)
        if (p) modProteinHits.push({ idx, protein: p })
      })
      const distinctProteins = Array.from(new Set([...variantProteins, ...modProteinHits.map((h) => h.protein)]))
      if (distinctProteins.length === 1) {
        const rescuedProtein = distinctProteins[0]
        const headForRescue = /^plates?$/i.test(normBaseDishCheck)
          ? 'Plato'
          : effectiveItemQuery.replace(/\bplates?\b/gi, 'Plato')
        effectiveItemQuery = `${headForRescue} ${rescuedProtein}`.replace(/\s+/g, ' ').trim()
        for (let hi = modProteinHits.length - 1; hi >= 0; hi--) {
          rawModifiersList.splice(modProteinHits[hi].idx, 1)
        }
      }
    }
  }

  const preExplicitSuper =
    parsedModifiersSplit.hadSuperToken ||
    CONTAINS_POSITIVE_SUPER_WORD_RE.test(rawName) ||
    Boolean(args.variant && CONTAINS_POSITIVE_SUPER_WORD_RE.test(String(args.variant))) ||
    Boolean(args.notes && STANDALONE_SUPER_HINT_RE.test(String(args.notes)))

  const burritoHalf = resolveBurritoHalfAndHalfRequest({
    rawQueryWithoutQty: effectiveItemQuery,
    rawNameFull: rawName,
    rawModifiersList,
    explicitSuperHint: preExplicitSuper,
    variantArg: args.variant ? String(args.variant) : undefined,
    notesArg: args.notes ? String(args.notes) : undefined,
    menu,
    sessionCustomerTurns: opts?.sessionCustomerTurns
  })
  if (burritoHalf.kind === 'ambiguous') {
    const thirdLang = opts?.thirdLanguage || null
    const isEn = opts?.lang === 'en'
    const msg = thirdLang
      ? `${burritoHalf.messageEn} Ask concisely 100% in ${thirdLang.nameEn}.`
      : isEn
        ? burritoHalf.messageEn
        : burritoHalf.messageEs
    return fail(state, 'ambiguous_item', msg, opts, {
      options: suggestionList(burritoHalf.options)
    })
  }

  const res =
    exactLiteralSku
      ? {
          item: exactLiteralSku,
          ambiguous: [] as KoreMenuItem[],
          suggestions: [] as KoreMenuItem[],
          droppedTokens: [] as string[],
          wantsConTodo: false,
          wantsCebollaAsada: false,
          wantsFrijolOlla: false,
          wantsCafeDeOlla: false,
          askedChampurradoSize: false,
          askedSmallSize: false
        }
      : burritoHalf.kind === 'resolved'
      ? {
          item: burritoHalf.baseItem,
          ambiguous: [],
          suggestions: [],
          droppedTokens: [],
          wantsConTodo: koreCanonicalTokens(rawQueryBeforePrep).includes(CON_TODO_TOKEN),
          wantsCebollaAsada: koreCanonicalTokens(rawQueryBeforePrep).includes(COURTESY_CEBOLLA_ASADA_TOKEN),
          wantsFrijolOlla: koreCanonicalTokens(rawQueryBeforePrep).includes(COURTESY_FRIJOL_OLLA_TOKEN),
          wantsCafeDeOlla: false,
          askedChampurradoSize: false,
          askedSmallSize: false
        }
      : resolveKoreMenuItem(menu, effectiveItemQuery)
  if (!res.item) {
    // Si tras filtrar desayunos cerrados post-2:00 PM PT queda 1 única opción compatible con los tokens duros, resolverla directo (0 ambiguous_item con 1 opción!)
    const bwPreCheck = isKoreBreakfastOpen(opts?.now)
    if (!bwPreCheck.open && res.ambiguous.length > 1) {
      const postCutoffOpts = res.ambiguous.filter((a) => !isKoreBreakfastItem(a))
      if (postCutoffOpts.length === 1) {
        const hardQueryToks = koreCanonicalTokens(effectiveItemQuery).filter((t) => !SOFT_TOKENS.has(t))
        const candToks = koreCanonicalTokens(postCutoffOpts[0].name)
        if (hardQueryToks.length > 0 && hardQueryToks.every((qt) => candToks.some((ct) => tokenMatches(qt, ct)))) {
          res.item = postCutoffOpts[0]
        }
      }
    }
  }
  if (!res.item) {
    // Desayunos fuera de horario: no obligar al cliente a escoger entre platillos de desayuno que luego serían rechazados.
    const bwAmb = isKoreBreakfastOpen(opts?.now)
    const allAmbiguousBreakfast = res.ambiguous.length > 0 && res.ambiguous.every((a) => isKoreBreakfastItem(a))
    const genericBreakfastWords =
      res.ambiguous.length === 0 &&
      /\b(?:desayunos?|breakfast|huevos?|eggs?|chilaquiles?)\b/i.test(
        String(rawName).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      )
    if (!bwAmb.open && (allAmbiguousBreakfast || genericBreakfastWords)) {
      return fail(
        state,
        'breakfast_closed',
        `Breakfast is served from 6:00 AM to ${KORE_BREAKFAST_CUTOFF_LABEL} at all Tacos Gavilan locations (now ${bwAmb.localTimeLabel}). Do NOT ask which breakfast item. Kindly say breakfast is served from 6:00 AM to 2:00 PM (ES: "Los desayunos son de 6:00 de la mañana a 2:00 de la tarde") and offer the regular menu: Regular/Super burritos, tacos, quesadillas, mulitas, tortas or platos.`,
        opts,
        { cutoff: KORE_BREAKFAST_CUTOFF_LABEL, local_time: bwAmb.localTimeLabel }
      )
    }
    const ambiguousOptions = bwAmb.open ? res.ambiguous : res.ambiguous.filter((a) => !isKoreBreakfastItem(a))
    if (ambiguousOptions.length >= 2) {
      if (
        ambiguousOptions.length === 2 &&
        ambiguousOptions.every((o) => o.guid === 'courtesy:item:salsa_verde' || o.guid === 'courtesy:item:salsa_roja')
      ) {
        const isEnSalsa = opts?.lang === 'en'
        const salsaCourtesyMsg = opts?.thirdLanguage
          ? `Courtesy salsa is free ($0.00). Ask concisely 100% in ${opts.thirdLanguage.nameEn} whether they want green salsa, red salsa, or both.`
          : isEnSalsa
            ? 'Courtesy side salsa is free ($0.00). Ask briefly: "Would you like green salsa, red salsa, or both?"'
            : 'La salsa aparte es de cortesía ($0.00). Pregunta brevemente en ESPAÑOL: "¿Prefiere salsa verde, salsa roja o de las dos?"'
        return fail(state, 'ambiguous_item', salsaCourtesyMsg, opts, {
          options: suggestionList(ambiguousOptions)
        })
      }
      const thirdLang = opts?.thirdLanguage || null
      const isEn = opts?.lang === 'en'
      const hasFoodFamily = ambiguousOptions.some((a) =>
        /\b(burritos?|quesadillas?|mulitas?|tortas?|sopes?|tacos?|nachos?|platos?)\b/i.test(a.category)
      )
      if (res.askedChampurradoSize) {
        const cupOpt = ambiguousOptions.find((o) => !/box|96|olla/i.test(o.name)) || ambiguousOptions[0]
        const boxOpt = ambiguousOptions.find((o) => /box|96|olla/i.test(o.name)) || ambiguousOptions[1]
        const cupPrice = cupOpt ? formatKoreUsd(toKoreCents(cupOpt.price)) : '$4.09'
        const boxPrice = boxOpt ? formatKoreUsd(toKoreCents(boxOpt.price)) : '$27.89'
        const champMsg = thirdLang
          ? `Champurrado comes in two presentations only: individual 16 oz cup (${cupPrice}) or 96 oz To-Go Box (${boxPrice}). Ask concisely 100% in ${thirdLang.nameEn} which one they would like.`
          : isEn
            ? `Champurrado comes in two presentations only: individual 16 oz cup (${cupPrice}) or 96 oz To-Go Box (${boxPrice}). Ask the customer briefly which one they would like.`
            : `El Champurrado se maneja únicamente en vaso individual de 16 oz (${cupPrice}) o en Caja para Llevar de 96 oz (${boxPrice}). Pregunta brevemente en ESPAÑOL cuál de las dos presentaciones prefiere.`
        return fail(state, 'ambiguous_item', champMsg, opts, {
          options: suggestionList(ambiguousOptions)
        })
      }
      if (res.askedCafeDeOllaSize) {
        const cupOpt = ambiguousOptions.find((o) => !/^olla\s+/i.test(o.name)) || ambiguousOptions[0]
        const boxOpt = ambiguousOptions.find((o) => /^olla\s+/i.test(o.name)) || ambiguousOptions[1]
        const cupPrice = cupOpt ? formatKoreUsd(toKoreCents(cupOpt.price)) : '$3.79'
        const boxPrice = boxOpt ? formatKoreUsd(toKoreCents(boxOpt.price)) : '$25.39'
        const ollaMsg = thirdLang
          ? `Café de Olla comes in two presentations only: individual 16 oz cup (${cupPrice}) or 96 oz To-Go Box (${boxPrice}, includes 6 cups). Ask concisely 100% in ${thirdLang.nameEn} which one they would like.`
          : isEn
            ? `Café de Olla comes in two presentations only: individual 16 oz cup (${cupPrice}) or 96 oz To-Go Box (${boxPrice}, includes 6 cups). Ask the customer briefly which one they would like.`
            : `El Café de Olla se maneja únicamente en vaso individual de 16 oz (${cupPrice}) o en Caja térmica de 96 oz (${boxPrice}, incluye 6 vasos). Pregunta brevemente en ESPAÑOL cuál de las dos presentaciones prefiere.`
        return fail(state, 'ambiguous_item', ollaMsg, opts, {
          options: suggestionList(ambiguousOptions)
        })
      }
      const singleDrinkSizeAmb = extractSingleDrinkSizeAmbiguity(ambiguousOptions, menu, effectiveItemQuery)
      if (singleDrinkSizeAmb) {
        return buildDrinkSizeClarifyFailure(
          state,
          singleDrinkSizeAmb.variants,
          quantity,
          res.askedSmallSize,
          singleDrinkSizeAmb.extraOptions,
          opts
        )
      }
      if (!isEn && !thirdLang) {
        const sizeHintEs = res.askedSmallSize
          ? ' No existe tamaño chico: el menor tamaño es Mediana (22 oz); jamás digas "chica" ni "pequeña".'
          : ''
        const regSuperHintEs = hasFoodFamily
          ? ' JAMÁS digas "tamaño" en comida: pregunta en ESPAÑOL qué carne desea (y "¿Regular o Super?" para burritos, quesadillas o mulitas). PROHIBIDO responder en inglés.'
          : ' Pregunta brevemente en ESPAÑOL cuál opción prefiere.'
        return fail(state, 'ambiguous_item', `"${rawName}" coincide con varias opciones del menú.${sizeHintEs}${regSuperHintEs}`, opts, {
          options: suggestionList(ambiguousOptions)
        })
      }
      const sizeHint = res.askedSmallSize
        ? ' There is no small size: Medium (22 oz) is the smallest (never say "chica", "pequeña", or "small").'
        : ''
      const regSuperHint = hasFoodFamily
        ? ' Never say "tamaño" or "size" for food items — ask which meat (and Regular or Super for burritos/quesadillas/mulitas).'
        : ''
      const langTail = thirdLang ? ` Ask concisely 100% in ${thirdLang.nameEn}.` : ''
      return fail(state, 'ambiguous_item', `"${rawName}" matches several menu items. Ask the customer which one.${sizeHint}${regSuperHint}${langTail}`, opts, {
        options: suggestionList(ambiguousOptions)
      })
    }
    const normUnavailQuery = normalizeKoreText(rawName)
    if (UNAVAILABLE_DRINK_BRAND_RE.test(normUnavailQuery)) {
      const thirdLang = opts?.thirdLanguage || null
      const isEn = opts?.lang === 'en'
      const realColdDrinks = menu.filter((m) => /^medium\s+drinks$/i.test(m.category.trim()))
      const realFlavorNames = realColdDrinks.map((m) => m.name.replace(/^medium\s+/i, '').trim())
      const drinkListStr = realFlavorNames.length > 0 ? realFlavorNames.join(', ') : 'Coke, Diet Coke, Coke Zero, Sprite, Orange Fanta, Strawberry Fanta, Lemonade, Iced Tea, Horchata, Jamaica, Piña, Tamarindo'
      const msg = thirdLang
        ? `Politely tell the customer 100% in ${thirdLang.nameEn} that we do not carry "${rawName}", and offer ONLY our real available drinks: ${drinkListStr}.`
        : isEn
          ? `Sorry, we don't carry "${rawName}" at Tacos Gavilan. We have ${drinkListStr} (Medium or Large). Which would you like?`
          : `Disculpe, no manejamos "${rawName}" en Tacos Gavilan. Tenemos ${drinkListStr} (mediana o grande). ¿Cuál le gustaría?`
      return fail(state, 'item_not_found', msg, opts, {
        suggestions: suggestionList(realColdDrinks.slice(0, 12))
      })
    }
    const suggestionOptions = bwAmb.open ? res.suggestions : res.suggestions.filter((s) => !isKoreBreakfastItem(s))
    return fail(state, 'item_not_found', `"${rawName}" is not on this store's menu. Do not invent it; offer a real alternative.`, opts, {
      suggestions: suggestionList(suggestionOptions)
    })
  }
  let item = res.item

  // v1.6.4 (Fix sesión real 5b41ec84): Si el cliente pidió frijoles de cortesía ("free side beans container", "the free ones",
  // "frijoles gratis/de cortesía") y Gemini llamó add_item("Beans"), redirigir SIEMPRE a Frijol de la Olla (Cortesía) ($0.00),
  // jamás cobrar Beans ($2.49).
  if (item.guid !== 'courtesy:item:frijol_de_la_olla' && /^beans$/i.test(normalizeKoreText(item.name))) {
    const beanCtxText = normalizeKoreText([
      rawNameInput,
      String(args.notes || ''),
      ...rawModifiersList,
      opts?.sessionCustomerTurns?.length ? String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] || '') : '',
    ].join(' '))
    const hasFreeCourtesyBeanCue = /\b(?:free|courtesy|complimentary|gratis|cortesia|sin\s+costo|de\s+(?:la\s+)?olla|whole\s+(?:pot\s+)?beans?|frijol(?:es)?\s+enteros?)\b/.test(beanCtxText)
    const hasExplicitPaidRefriedCue = /\b(?:refried|refrit[oa]s?|molidos?|paid|pagad[oa]s?)\b/.test(beanCtxText)
    if (hasFreeCourtesyBeanCue && !hasExplicitPaidRefriedCue) {
      item = KORE_COURTESY_STANDALONE_ITEMS['courtesy:item:frijol_de_la_olla']
    }
  }

  if (/^burrito\s+(?:jamon|salchicha)$/i.test(normalizeKoreText(item.name)) && isKoreBreakfastOpen(opts?.now).open) {
    const mPartPre = item.name.replace(/^burrito\s+/i, '').trim()
    const directEggPre = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`Burrito Huevos con ${mPartPre}`))
    if (directEggPre) {
      item = directEggPre
    }
  }

  // A11: Si Gemini llamó add_item/add_items con item_name="Taco Plate" + 1 carne (variant="Asada" o 1 carne) + modificador Corn/Flour Tortilla,
  // o cuando en sessionCustomerTurns el cliente pidió "plato de <carne>" / "<carne> plate" sin mencionar "3 tacos" ni "taco plate", redirigir limpiamente a Plato <Carne>!
  if (normalizeKoreText(item.name) === 'taco plate') {
    const platoMeatMap: Record<string, string> = {
      asada: 'Asada',
      steak: 'Asada',
      pastor: 'Pastor',
      adobada: 'Pastor',
      pollo: 'Pollo',
      chicken: 'Pollo',
      carnitas: 'Carnitas',
      chorizo: 'Chorizo',
      cabeza: 'Cabeza',
      lengua: 'Lengua',
      tongue: 'Lengua',
      buche: 'Buche',
      milanesa: 'Milanesa',
      jamon: 'Jamon',
      ham: 'Jamon'
    }
    const extractSinglePlatoMeat = (rawStr: string): string | null => {
      const leadM = splitLeadingQuantity(rawStr)
      const cleaned = normalizeKoreText(leadM.qty !== null ? leadM.rest : rawStr)
        .replace(/^tacos?\s+(?:de\s+)?/, '')
        .replace(/^(?:de|con|with|of)\s+/, '')
        .replace(/^carne\s+asada$/, 'asada')
        .replace(/^al\s+pastor$/, 'pastor')
        .trim()
      return platoMeatMap[cleaned] || null
    }
    const isTortillaChoiceMod = (rawStr: string): boolean =>
      /\b(?:(?:corn|flour|maiz|harina)\s+tortillas?|tortillas?\s+(?:de\s+)?(?:maiz|harina|corn|flour)|no\s+tortillas?|sin\s+tortillas?|(?:de\s+)?(?:maiz|harina))\b/i.test(
        normalizeKoreText(rawStr)
      )
    const allModsWithInline = [...rawModifiersList, ...inlinePrep.prepModifiers]
    const hasTortillaChoiceMod =
      allModsWithInline.some(isTortillaChoiceMod) ||
      Boolean(args.variant && /\b(?:(?:corn|flour|maiz|harina)\s+tortillas?|tortillas?\s+(?:de\s+)?(?:maiz|harina))\b/i.test(normalizeKoreText(String(args.variant))))

    const turnsNormList = (opts?.sessionCustomerTurns || []).map((t) =>
      normalizeKoreText(normalizeKoreCustomerSpeech(String(t || ''), { mode: 'drive_thru' }))
    )
    const allTurnsJoined = turnsNormList.join(' . ')
    const latestTurnNormPlato = turnsNormList.length > 0 ? turnsNormList[turnsNormList.length - 1] : ''
    const activeTurnForPlato =
      latestTurnNormPlato && /\b(?:platos?|plates?|tacos?|combos?)\b/.test(latestTurnNormPlato)
        ? latestTurnNormPlato
        : latestTurnNormPlato || allTurnsJoined
    const customerExplicitlyAskedTacoPlate =
      /\b(?:taco\s+plates?|(?:platos?|plates?|combos?)\s+(?:de\s+|con\s+|with\s+|of\s+)?(?:(?:3|tres|three|dos|2)\s+)?tacos?)\b/.test(
        activeTurnForPlato
      )
    const platoMeatInTurnMatch =
      !customerExplicitlyAskedTacoPlate &&
      (/\bplatos?\s+(?:de\s+)?(?:carne\s+asada|al\s+pastor|(asada|steak|pastor|adobada|pollo|chicken|carnitas|chorizo|cabeza|lengua|tongue|buche|milanesa|jamon|ham))\b/.exec(
        activeTurnForPlato
      ) ||
        /\b(?:(carne\s+asada|asada|steak|al\s+pastor|pastor|adobada|pollo|chicken|carnitas|chorizo|cabeza|lengua|tongue|buche|milanesa|jamon|ham))\s+plates?\b/.exec(
          activeTurnForPlato
        ))
    let turnPlatoMeat: string | null = null
    if (platoMeatInTurnMatch) {
      const fullMatched = platoMeatInTurnMatch[0]
      if (/carne\s+asada/.test(fullMatched)) turnPlatoMeat = 'Asada'
      else if (/al\s+pastor/.test(fullMatched)) turnPlatoMeat = 'Pastor'
      else {
        const cap = platoMeatInTurnMatch[1] || ''
        turnPlatoMeat = platoMeatMap[cap] || null
      }
    }

    const callPlatoMeats = new Set<string>()
    if (args.variant) {
      for (const piece of String(args.variant).split(/[,;/]+/)) {
        const pm = extractSinglePlatoMeat(piece)
        if (pm) callPlatoMeats.add(pm)
      }
    }
    for (const dt of res.droppedTokens) {
      if (platoMeatMap[dt]) callPlatoMeats.add(platoMeatMap[dt])
    }
    for (const rm of rawModifiersList) {
      if (isTortillaChoiceMod(rm)) continue
      const pm = extractSinglePlatoMeat(rm)
      if (pm) callPlatoMeats.add(pm)
    }
    if (callPlatoMeats.size === 0 && turnPlatoMeat) {
      callPlatoMeats.add(turnPlatoMeat)
    }

    const shouldRedirectToPlato =
      !customerExplicitlyAskedTacoPlate &&
      callPlatoMeats.size === 1 &&
      (hasTortillaChoiceMod || turnPlatoMeat !== null)

    if (shouldRedirectToPlato) {
      const targetPlatoMeat = Array.from(callPlatoMeats)[0]
      const platoSku = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`Plato ${targetPlatoMeat}`))
      if (platoSku) {
        const cleanedPlatoMods = rawModifiersList.filter((rm) => isTortillaChoiceMod(rm) || extractSinglePlatoMeat(rm) === null)
        if (
          args.variant &&
          !cleanedPlatoMods.some(isTortillaChoiceMod) &&
          /\b(?:corn|maiz)\b/i.test(normalizeKoreText(String(args.variant)))
        ) {
          cleanedPlatoMods.push('Corn Tortilla')
        } else if (
          args.variant &&
          !cleanedPlatoMods.some(isTortillaChoiceMod) &&
          /\b(?:flour|harina)\b/i.test(normalizeKoreText(String(args.variant)))
        ) {
          cleanedPlatoMods.push('Flour Tortilla')
        }
        return toolAddItem(
          state,
          menu,
          {
            ...args,
            item_name: platoSku.name,
            variant: undefined,
            modifiers: cleanedPlatoMods
          },
          opts
        )
      }
    }
  }

  // Guardia "orden de N tacos" y "dos paquetes" (Orden #46) vs Taco Plate: evaluar latestTurnNorm primero!
  if (normalizeKoreText(item.name) === 'taco plate' && opts?.sessionCustomerTurns?.length) {
    const turnsNormForTacoPlate = opts.sessionCustomerTurns.map((t) =>
      normalizeKoreText(normalizeKoreCustomerSpeech(String(t || ''), { mode: 'drive_thru' }))
    )
    const allTurnsNorm = turnsNormForTacoPlate.join(' . ')
    const latestTurnNormTaco = turnsNormForTacoPlate[turnsNormForTacoPlate.length - 1] || ''
    const primaryTurnScope =
      latestTurnNormTaco && /\b(?:tacos?|orden(?:es)?|paquetes?|paquetitos?|packs?|platos?|plates?|combos?)\b/.test(latestTurnNormTaco)
        ? latestTurnNormTaco
        : allTurnsNorm
    const customerMentionedPlateOrCombo =
      /\b(?:taco\s+plates?|(?:platos?|plates?|combos?)(?:\s+de\s+(?:(?:3|tres|three)\s+)?tacos?)?|arroz|rice|frijol(?:es)?|beans?)\b/.test(
        primaryTurnScope
      )
    if (!customerMentionedPlateOrCombo && /\b(?:paquetes?|paquetitos?|packs?)\b/.test(primaryTurnScope)) {
      const isEnPkg = opts?.lang === 'en'
      const tpPrice = formatKoreUsd(toKoreCents(item.price))
      return fail(
        state,
        'clarify_paquete_vs_taco_plate',
        isEnPkg
          ? 'The customer said "packages/packs" without asking for a Taco Plate combo (' + tpPrice + ', 3 tacos with rice & beans). Do NOT silently charge Taco Plates — ask briefly if they want separate orders of individual tacos (and how many tacos in each) or the Taco Plate combo with rice and beans.'
          : 'El cliente dijo "paquetes" sin pedir Taco Plate ni combo con arroz y frijoles (' + tpPrice + '). PROHIBIDO cobrar Taco Plate en silencio — pregunta brevemente en ESPAÑOL si desea órdenes separadas de tacos sueltos (y cuántos tacos en cada paquete) o el combo Taco Plate con 3 tacos, arroz y frijoles.',
        opts
      )
    }
    const customerAskedIndividualTacos =
      /\b(?:(?:una?|otra|\d+|dos|tres|cuatro|cinco|seis|two|three|four|five|six)\s+)?orden(?:es)?\s+(?:de\s+(?:\d+|[a-z]+)\s+)?de\s+(?:(?:\d+|un[oa]?|dos|tres|cuatro|cinco|seis|one|two|three|four|five|six)\s+)?tacos?\b|\b(?:\d+|dos|tres|cuatro|cinco|seis|two|three|four|five|six)\s+(?:[a-z]+\s+){0,2}tacos?\b/.test(
        primaryTurnScope
      )
    if (!customerMentionedPlateOrCombo && customerAskedIndividualTacos) {
      const meatMap: Record<string, string> = {
        asada: 'Asada', pastor: 'Pastor', pollo: 'Pollo', cabeza: 'Cabeza',
        lengua: 'Lengua', buche: 'Buche', chorizo: 'Chorizo', carnitas: 'Carnitas', vegetarian: 'Vegetariano'
      }
      const meatCounts = new Map<string, number>()
      const passthroughMods: string[] = []
      for (const rm of rawModifiersList) {
        const leadRm = splitLeadingQuantity(rm)
        const cnt = leadRm.qty ?? 1
        const restNorm = normalizeKoreText(leadRm.qty !== null ? leadRm.rest : rm).replace(/^tacos?\s+(?:de\s+)?/, '').trim()
        const toks = koreCanonicalTokens(restNorm)
        if (toks.length === 1 && meatMap[toks[0]]) {
          const disp = meatMap[toks[0]]
          meatCounts.set(disp, (meatCounts.get(disp) || 0) + cnt)
        } else {
          passthroughMods.push(rm)
        }
      }
      if (meatCounts.size === 0 && res.droppedTokens.length === 1 && meatMap[res.droppedTokens[0]]) {
        meatCounts.set(meatMap[res.droppedTokens[0]], 3)
      }
      if (meatCounts.size > 0) {
        const latestTurnNorm = normalizeKoreText(
          normalizeKoreCustomerSpeech(String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] || ''), {
            mode: 'drive_thru'
          })
        )
        const parseNumTok = (w: string): number | undefined => (/^\d+$/.test(w) ? Number(w) : NUMBER_WORDS[w])
        let overrideSingleMeatQty: number | null = null
        if (meatCounts.size === 1) {
          const nOrdersNoInnerMatch = allTurnsNorm.match(
            /\b(\d+|dos|tres|cuatro|cinco|seis|two|three|four|five|six)\s+orden(?:es)?\s+de\s+tacos?\b/
          )
          const orderOfNMatch =
            latestTurnNorm.match(
              /\borden(?:es)?\s+(?:de\s+(?:\d+|[a-z]+)\s+)?de\s+(\d+|un[oa]?|dos|tres|cuatro|cinco|seis|ocho|diez|doce)\s+tacos?\b/
            ) ||
            allTurnsNorm.match(
              /\borden(?:es)?\s+(?:de\s+(?:\d+|[a-z]+)\s+)?de\s+(\d+|un[oa]?|dos|tres|cuatro|cinco|seis|ocho|diez|doce)\s+tacos?\b/
            )
          if (nOrdersNoInnerMatch) {
            const nOrd = parseNumTok(nOrdersNoInnerMatch[1])
            if (nOrd && (quantity === nOrd || quantity === 1)) overrideSingleMeatQty = nOrd
          } else if (orderOfNMatch) {
            const nTacos = parseNumTok(orderOfNMatch[1])
            if (nTacos) overrideSingleMeatQty = nTacos
          }
        }
        let workingSt = state
        let lastOutcome: KoreToolOutcome | null = null
        for (const [meatDisp, choiceCnt] of meatCounts.entries()) {
          const targetTacoQty =
            overrideSingleMeatQty !== null
              ? overrideSingleMeatQty
              : quantity === 1
                ? choiceCnt
                : choiceCnt * quantity
          const subTaco = toolAddItem(
            workingSt,
            menu,
            {
              item_name: `Taco ${meatDisp}`,
              quantity: targetTacoQty,
              modifiers: passthroughMods,
              notes: args.notes
            },
            opts
          )
          if (!subTaco.result.ok) return subTaco
          workingSt = subTaco.state
          lastOutcome = subTaco
        }
        if (lastOutcome) return lastOutcome
      } else {
        const tacoOpts = menu.filter((m) => /^taco\s+/i.test(m.name))
        if (tacoOpts.length >= 2) {
          const isEnTaco = opts?.lang === 'en'
          return fail(
            state,
            'ambiguous_item',
            isEnTaco
              ? 'Customer asked for individual tacos (not a Taco Plate). Ask briefly which meat they would like for their tacos.'
              : 'El cliente pidió tacos individuales (no Taco Plate). Pregunta brevemente en ESPAÑOL de qué carne desea sus tacos.',
            opts,
            { options: suggestionList(tacoOpts) }
          )
        }
      }
    }
  }

  // Soporte directo de "Pura Carne" / "Meat Only" en args.variant, rawName, modifiers o notes ANTES del candado Regular/Super
  if (/^(?:super\s+)?burrito\b/i.test(item.name) && !/^meat\s+only\b/i.test(item.name)) {
    const variantStr = args.variant ? String(args.variant) : ''
    const notesStrPre = args.notes ? String(args.notes) : ''
    const hasMeatOnlyPreCue =
      MEAT_ONLY_INTENT_RE.test(variantStr) ||
      MEAT_ONLY_INTENT_RE.test(rawNameInput) ||
      MEAT_ONLY_INTENT_RE.test(notesStrPre) ||
      rawModifiersList.some((m) => MEAT_ONLY_INTENT_RE.test(m))
    if (hasMeatOnlyPreCue) {
      const targetMoNorm = normalizeKoreText(`Meat Only ${item.name}`)
      const moSku = menu.find((m) => normalizeKoreText(m.name) === targetMoNorm)
      if (moSku) {
        item = moSku
      }
    }
  }

  let lockedToRegularByCustomerTurn = false
  const stripDrinkRegular = (s: string) =>
    s
      .replace(/\b(?:cafe|coffee|coca(?:\s+cola)?|coke|soda|refresco|sprite|fanta|iced\s+tea|tea|te|horchata|jamaica|pina|tamarindo|lemonade|limonada|agua|fountain)\s+regular\b/g, ' ')
      .replace(/\bregular\s+(?:coffee|coke|coca(?:\s+cola)?|soda|refresco|sprite|fanta|iced\s+tea|tea|horchata|jamaica|pina|tamarindo|lemonade|limonada|drink|fountain)\b/g, ' ')

  // v1.4 Preservar exclusividad de "solo queso" / "just cheese" en texto CRUDO ANTES de L979 normalizeKoreCustomerSpeech!
  const RAW_CHEESE_ONLY_EXCLUSIVITY_RE =
    /\b(?:(?:de\s+)?(?:solo|solamente|puro|pura|nomas|no\s+mas)\s+queso|(?:just|only|plain)\s+(?:a\s+)?cheese|cheese\s+only|queso\s+(?:solo|solamente|nomas|no\s+mas))\b/i
  const isMeatlessTieredItem =
    item.recipeMeta?.isMeatless === true ||
    /^(?:super\s+)?(?:burrito\s+(?:beans\/cheese\/rice|beans\/rice\/cheese|rice\/beans|beans\/cheese|vegetariano)|(?:quesadilla|mulita)\s+queso)$/i.test(
      item.name.trim()
    )

  // Candado determinista "Regular": si Gemini alucinó un SKU "Super" pero el último turno del cliente dijo explícitamente "regular/sencillo/plain" (o "solo queso" crudo, o "normal" sin un Super previo en la misma familia), forzar contraparte Regular (P0-13):
  const regCounterpart = findRegularCounterpartInMenu(item, menu)
  if (regCounterpart && opts?.sessionCustomerTurns?.length) {
    const latestTurnRaw = String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] || '')
    const latestTurnRawNormPreL979 = normalizeKoreText(latestTurnRaw)
    const latestTurnNoDrinkReg = stripDrinkRegular(
      normalizeKoreText(normalizeKoreCustomerSpeech(latestTurnRaw, { mode: 'drive_thru' }))
    )
    const strongRegularCue =
      /\b(?:regular|regulares|sencill(?:[oa]s?|it[oa]s?)?|plain|clasic[oa]s?|standard|however\s+(?:it|they)\s+(?:(?:usually|normally|regularly|typically)\s+)?comes?|(?:just\s+)?as\s+(?:it|they)\s+(?:(?:usually|normally)\s+)?comes?|the\s+(?:normal|standard|usual|basic)\s+ones?|just\s+(?:the\s+)?(?:normal|standard|regular|plain)|como\s+vienen?(?:\s+normal(?:es)?)?|normalit[oa]s?)\b/.test(
        latestTurnNoDrinkReg
      ) ||
      (/\b(?:quesadilla|mulita)\s+queso$/i.test(regCounterpart.name) && RAW_CHEESE_ONLY_EXCLUSIVITY_RE.test(latestTurnRawNormPreL979))
    const softNormalCue = /\b(?:normal|normales)\b/.test(latestTurnNoDrinkReg)
    const priorSuperInRecentTurns =
      softNormalCue &&
      !strongRegularCue &&
      opts.sessionCustomerTurns.slice(-3, -1).some((t) => hasPositiveSuperWord(String(t || '')))
    const customerExplicitlySaidRegular =
      (strongRegularCue || (softNormalCue && !priorSuperInRecentTurns)) &&
      !hasPositiveSuperWord(latestTurnRaw)
    if (customerExplicitlySaidRegular) {
      item = regCounterpart
      lockedToRegularByCustomerTurn = true
    }
  }

  // Candado determinista BIDIRECCIONAL Regular vs Super (P0-17 / Caso #0 fdb665ef + P2-02 "burrito grande" + M1-#2 alucinación Super + M1-#5 aislamiento entre turnos):
  // v1.4 (Opción 2 oficial): CERO bloqueos clarify_regular_or_super en platillos SIN CARNE / "solo queso" (Burrito Beans/Cheese/Rice, Burrito Vegetariano, Quesadilla Queso, Mulita Queso)
  const superCounterpartForRegular = findSuperCounterpartInMenu(item, menu)
  const regCounterpartForSuper = superCounterpartForRegular ? null : findRegularCounterpartInMenu(item, menu)
  const regPairItem = superCounterpartForRegular ? item : regCounterpartForSuper
  const superPairItem = superCounterpartForRegular || (regCounterpartForSuper ? item : null)
  if (regPairItem && superPairItem && !/^meat\s+only\b/i.test(item.name) && burritoHalf.kind === 'none') {
    const droppedSizeOnFood = res.droppedTokens.some((t) => SIZE_TOKENS.has(t))
    if (droppedSizeOnFood) {
      const thirdLang = opts?.thirdLanguage || null
      const isEn = opts?.lang === 'en'
      const regP = formatKoreUsd(toKoreCents(regPairItem.price))
      const supP = formatKoreUsd(toKoreCents(superPairItem.price))
      const msg = thirdLang
        ? `Food items do not have sizes — they come Regular (${regP}) or Super (${supP}). Ask concisely 100% in ${thirdLang.nameEn} if they want Regular or Super.`
        : isEn
          ? `We don't have sizes for ${regPairItem.name} — we make it Regular (${regP}) or Super (${supP}). Would you like it Regular or Super?`
          : `No manejamos tamaños en comida, sino Regular (${regP}) o Super (${supP}). Pregunta brevemente en ESPAÑOL si lo prefiere Regular o Super.`
      return fail(state, 'clarify_regular_or_super', msg, opts, {
        item: regPairItem.name,
        options: suggestionList([regPairItem, superPairItem])
      })
    }
    if (opts?.sessionCustomerTurns?.length && !lockedToRegularByCustomerTurn) {
      const famKey: 'burrito' | 'quesadilla' | 'mulita' = /burrito/i.test(regPairItem.name)
        ? 'burrito'
        : /quesadilla/i.test(regPairItem.name)
          ? 'quesadilla'
          : 'mulita'
      const famRe = famKey === 'burrito' ? /\bburritos?\b/ : famKey === 'quesadilla' ? /\bquesadillas?\b/ : /\bmulitas?\b/
      const otherDishMeatQualifier =
        '(?:(?:(?:de|con|al|of|with)\\s+)?(?:carne\\s+asada|al\\s+pastor|pura\\s+carne|solo\\s+carne|meat\\s+only|frijol(?:es)?\\s+(?:con|y)\\s+queso|beans?\\s+and\\s+cheese|[a-z]+)\\s+){0,2}'
      const otherDishPrefix = '(?:super|regular(?:es)?|plain|sencill[oa]s?)'
      const otherDishSuffix = '(?:super|regular(?:es)?|plain|sencill[oa]s?|pura\\s+carne|solo\\s+carne|sin\\s+(?:guacamole|crema|queso))'
      const otherNouns =
        famKey === 'burrito'
          ? '(?:quesadillas?|mulitas?|tacos?|tortas?|sopes?|nachos?|platos?)'
          : famKey === 'quesadilla'
            ? '(?:burritos?|mulitas?|tacos?|tortas?|sopes?|nachos?|platos?)'
            : '(?:burritos?|quesadillas?|tacos?|tortas?|sopes?|nachos?|platos?)'
      const otherDishStripRe = new RegExp(
        '\\b(?:' + otherDishPrefix + '\\s+' + otherNouns + '|' + otherNouns + '\\s+' + otherDishMeatQualifier + otherDishSuffix + ')\\b',
        'g'
      )
      const TIER_CUE_RE =
        /\b(?:regular|regulares|sencill(?:[oa]s?|it[oa]s?)?|normal(?:es|it[oa]s?)?|plain|clasic[oa]s?|standard|(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:guacamole|guac|aguacate|avocado|sour\s+cream|crema|(?:jack\s+)?(?:queso|cheese))|meat\s+only|(?:(?:solo|solamente|pur[oa]|nomas|no\s+mas|nada\s+mas)\s+(?:con\s+)?|(?<!\b(?:uno|una|dos|tres|cuatro|cinco|\d+|otro|otra|un\s+poco|con|tacos?|burritos?|tortas?|sopes?|mulitas?|quesadillas?)\s+)mas\s+con\s+)(?:(?:la|the)\s+)?(?:carne|meat))\b/
      const TIER_DIFF_QUESTION_RE =
        /\b(?:diferencia|difference|cual\s+es\s+la\s+diferencia|que\s+lleva|que\s+trae|como\s+(?:es|son|viene)|what(?:\s+is|\s*s)?\s+(?:the\s+)?difference|what\s+(?:comes|is\s+in))\b/
      const otherTieredFamRe =
        famKey === 'burrito'
          ? /\b(?:quesadillas?|mulitas?)\b/
          : famKey === 'quesadilla'
            ? /\b(?:burritos?|mulitas?)\b/
            : /\b(?:burritos?|quesadillas?)\b/
      const recentTurns = opts.sessionCustomerTurns.slice(-12)
      const normTurns = recentTurns.map((t) => {
        const originalRawPreL979 = normalizeKoreText(String(t || ''))
        const rawTurnStr = normalizeKoreCustomerSpeech(String(t || ''), { mode: 'drive_thru' })
        const ntRaw = stripDrinkRegular(normalizeKoreText(rawTurnStr))
        return { originalRawPreL979, rawTurnStr, ntRaw }
      })
      const cartAlreadyHasFam = state.lines.some((l) => famRe.test(normalizeKoreText(l.name)))
      let lastFamIdx = -1
      for (let i = normTurns.length - 1; i >= 0; i--) {
        if (famRe.test(normTurns[i].ntRaw)) {
          lastFamIdx = i
          break
        }
      }
      let scanStartIdx = 0
      if (lastFamIdx >= 0) {
        if (cartAlreadyHasFam && lastFamIdx === normTurns.length - 1) {
          // Ya existe un ítem de esta familia en el carrito y el cliente acaba de pedir otro en este turno: exigir tier en ESTE turno
          scanStartIdx = lastFamIdx
        } else if (!cartAlreadyHasFam && lastFamIdx === normTurns.length - 1) {
          // El carrito aún no tiene esta familia (p.ej. cliente dijo "Super" antes y ahora "agrega el burrito"): buscar bloque ininterrumpido
          scanStartIdx = lastFamIdx
          for (let j = lastFamIdx - 1; j >= 0; j--) {
            if (otherTieredFamRe.test(normTurns[j].ntRaw) && !famRe.test(normTurns[j].ntRaw)) break
            if (famRe.test(normTurns[j].ntRaw)) scanStartIdx = j
          }
        } else {
          scanStartIdx = lastFamIdx
        }
      }
      let customerStatedTier = false
      let customerMentionedSuperInFam = false
      for (let ti = normTurns.length - 1; ti >= scanStartIdx; ti--) {
        const isLatest = ti === normTurns.length - 1
        const { originalRawPreL979, rawTurnStr, ntRaw } = normTurns[ti]
        // En turnos anteriores, cortar/ignorar si ese turno hablaba de OTRA familia con tier (cero fuga mulita->burrito o burrito->quesadilla!),
        // pero SÍ aceptar respuestas de tier sin repetir el sustantivo ("Quiero la Super", "Dos Super y uno Regular") posteriores al platillo (6c12c7fd)
        if (!isLatest && otherTieredFamRe.test(ntRaw) && !famRe.test(ntRaw)) {
          if (lastFamIdx < 0) break
          continue
        }
        const ntCleanedClauses = rawTurnStr
          .split(/[,.;!?]+/)
          .map((cl) => stripDrinkRegular(normalizeKoreText(cl)).replace(otherDishStripRe, ' ').replace(/\s+/g, ' ').trim())
          .filter((cl) => Boolean(cl) && !TIER_DIFF_QUESTION_RE.test(cl))
        const ntCleaned = ntCleanedClauses.join(' . ')
        const hasSuperHere = hasPositiveSuperWord(ntCleaned)
        if (hasSuperHere) customerMentionedSuperInFam = true
        const hasRawSoloQueso =
          (famKey === 'quesadilla' || famKey === 'mulita') &&
          /\bqueso$/i.test(regPairItem.name) &&
          RAW_CHEESE_ONLY_EXCLUSIVITY_RE.test(originalRawPreL979) &&
          !hasSuperHere
        if (hasRawSoloQueso) {
          item = regPairItem
          customerStatedTier = true
          break
        }
        if (TIER_CUE_RE.test(ntCleaned) || NATURAL_REGULAR_TIER_CONFIRM_RE.test(ntCleaned) || hasSuperHere) {
          customerStatedTier = true
          break
        }
      }
      const isNegatedUpgradeMod = (m: string) =>
        /^\s*(?:(?:\d+\s*x?\s+)?(?:no|sin|without|hold|nada\s+de))\b/i.test(m) ||
        /\b(?:no|sin|without|hold|nada\s+de)\s+(?:any\s+|nada\s+de\s+)?(?:guacamole|guac|aguacate|avocado|sour\s*cream|crema)\b/i.test(m)
      const explicitPaidUpgradeInCall =
        rawModifiersList.some((m) => !isNegatedUpgradeMod(m) && /\b(?:guacamole|guac|aguacate|avocado)\b/i.test(m)) &&
        rawModifiersList.some((m) => !isNegatedUpgradeMod(m) && /\b(?:sour\s*cream|crema)\b/i.test(m))
      // Opción A del dueño (v1.6.56 / v1.7.1): si piden Burrito/Quesadilla/Mulita CON CARNE excluyendo crema, aguacate/guacamole
      // (o queso en burrito, ya que el burrito regular no lleva queso) sin pedir Regular, asumir Super automáticamente!
      if (!lockedToRegularByCustomerTurn && !isMeatlessTieredItem && !customerMentionedSuperInFam) {
        const latestFamTurnNorm = lastFamIdx >= 0 ? normTurns[lastFamIdx].ntRaw : ''
        const combinedExcl = `${latestFamTurnNorm} ${rawModifiersList.join(' ')}`
        const hasExplicitRegHere = /\b(?:regular(?:es)?|normal(?:es)?|sencill[oa]s?|plain|standard)\b/i.test(combinedExcl)
        const exclCreamOrGuac = /\b(?:no|sin|without)\s+(?:nada\s+de\s+)?(?:(?:sour\s*)?cream|crema|guacamole|guac|aguacate|avocado)\b/i.test(combinedExcl)
        const exclBurritoCheese = famKey === 'burrito' && /\b(?:no|sin|without)\s+(?:nada\s+de\s+)?(?:jack\s+)?(?:cheese|queso)\b/i.test(combinedExcl)
        if (!hasExplicitRegHere && (exclCreamOrGuac || exclBurritoCheese)) {
          item = superPairItem
          customerStatedTier = true
        }
      }
      // v1.4 Opción 2: CERO bloqueo clarify_regular_or_super en platillos SIN CARNE (Burrito Beans/Cheese/Rice, Burrito Vegetariano, Quesadilla Queso, Mulita Queso)
      if (!customerStatedTier && isMeatlessTieredItem) {
        if (customerMentionedSuperInFam || explicitPaidUpgradeInCall) {
          item = superPairItem
        } else {
          item = regPairItem
        }
        customerStatedTier = true
      }
      if (!customerStatedTier && normTurns.length >= 2 && lastFamIdx >= 0 && lastFamIdx < normTurns.length - 1) {
        const latestConfirmNorm = normTurns[normTurns.length - 1].ntRaw
        const isAffirmativeReplyToKoreTierProposal =
          /^(?:si|sii+|yes|yeah|yep|yup|correcto|exacto|asi\s+es|asi\s+esta\s+bien|esta\s+bien|ok|okay|claro|ese(?:\s+mero|\s+mismo)?|esa(?:\s+mera|\s+misma)?|that\s+one|thats\s+right|sure)(?:\s+(?:por\s+favor|gracias|please|thank\s+you|thanks))?$/i.test(
            latestConfirmNorm
          )
        if (isAffirmativeReplyToKoreTierProposal) {
          const variantNorm = normalizeKoreText(String(args.variant || ''))
          if (/\b(?:regular|regulares|sencill[oa]s?|normal(?:es)?|plain|standard)\b/.test(variantNorm)) {
            item = regPairItem
            customerStatedTier = true
          } else if (/\bsuper\b/.test(variantNorm)) {
            item = superPairItem
            customerStatedTier = true
          } else if (args.variant === undefined || variantNorm === '') {
            customerStatedTier = true
          }
        }
      }
      if (!customerStatedTier && !explicitPaidUpgradeInCall) {
        const thirdLang = opts?.thirdLanguage || null
        const isEn = opts?.lang === 'en'
        const regP = formatKoreUsd(toKoreCents(regPairItem.price))
        const supP = formatKoreUsd(toKoreCents(superPairItem.price))
        const msg = thirdLang
          ? `The customer did not specify Regular (${regP}) or Super (${supP}) for ${regPairItem.name}. Do NOT add it yet — ask concisely 100% in ${thirdLang.nameEn} whether they want it Regular or Super.`
          : isEn
            ? `The customer did not specify Regular (${regP}) or Super (${supP}) for ${regPairItem.name}. Do NOT add it yet — ask concisely: "Would you like your ${famKey} Regular or Super?"`
            : `El cliente no especificó si quiere su ${famKey} Regular (${regP}) o Super (${supP}). NO lo agregues todavía — pregunta brevemente en ESPAÑOL: "¿Su ${famKey} lo prefiere Regular o Super?"`
        return fail(state, 'clarify_regular_or_super', msg, opts, {
          item: regPairItem.name,
          options: suggestionList([regPairItem, superPairItem])
        })
      }
    }
  }

  // Candado determinista de tamaño en bebidas multi-tamaño (Aguas Frescas / Sodas de fuente / Iced Tea):
  // Si Gemini asumió "Medium Jamaica" o "Medium Coke" cuando el cliente NUNCA dijo tamaño en sus turnos, exigir aclaración ANTES de agregar al ticket!
  // Bebidas de tamaño único (Mexican Coke, Jarritos, Bottled Water, Sangría, Sidral, Boing, etc.) tienen < 2 variantes y pasan directo.
  const drinkSizeVariants = findDrinkSizeVariantsInMenu(item, menu)
  if (drinkSizeVariants && opts?.sessionCustomerTurns?.length) {
    const sizeCheck = checkCustomerStatedDrinkSize(opts.sessionCustomerTurns, drinkSizeVariants)
    if (!sizeCheck.stated) {
      return buildDrinkSizeClarifyFailure(state, drinkSizeVariants, quantity, sizeCheck.askedSmallOnly, [], opts)
    }
  }
  // Guardia volumen vs cantidad: si Gemini confundió "32 oz" / "22 oz" / "16 oz" con quantity=32/22/16 en una bebida, normalizar a 1! (M2-#2)
  if (
    (quantity === 16 || quantity === 22 || quantity === 32) &&
    /drinks?/i.test(item.category) &&
    opts?.sessionCustomerTurns?.length
  ) {
    const latestTurnNorm = normalizeKoreText(String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] || ''))
    const volInTurnRe = new RegExp(`\\b${quantity}\\s*(?:oz|onzas?)\\b`, 'i')
    const explicitCountInTurnRe = new RegExp(`\\b${quantity}\\s+(?:vasos?|cups?|bebidas?|drinks?|aguas?|horchatas?|jamaicas?|cocas?|cokes?|sprites?|fantas?|champurrados?|cafes?|coffees?)\\b`, 'i')
    if (volInTurnRe.test(latestTurnNorm) && !explicitCountInTurnRe.test(latestTurnNorm)) {
      quantity = 1
    }
  }

  // Si pidió dos cortesías sueltas en una sola frase ("cebolla asada y frijol de la olla", "cebolla y chiles asados", "salsas verde y roja") sin platillo pagado:
  const companionCourtesyGuid =
    item.guid === 'courtesy:item:cebolla_asada' && res.wantsCebollaAsada && res.wantsFrijolOlla && rawModifiersList.length === 0
      ? 'courtesy:item:frijol_de_la_olla'
      : item.guid === 'courtesy:item:cebolla_asada' && res.wantsCebollaAsada && res.wantsJalapenosCourtesy && rawModifiersList.length === 0
        ? 'courtesy:item:jalapenos'
        : item.guid === 'courtesy:item:salsa_verde' && res.wantsBothSalsas && rawModifiersList.length === 0
          ? 'courtesy:item:salsa_roja'
          : null
  if (companionCourtesyGuid) {
    const baseLinesCt = state.status === 'cancelled' ? [] : state.lines
    if (baseLinesCt.length + 2 > 100) {
      return fail(state, 'order_too_large', 'A drive-thru order is limited to 100 lines.', opts)
    }
    if (totalPieces(baseLinesCt) + quantity * 2 > KORE_MAX_ORDER_ITEMS) {
      return fail(state, 'order_too_large', `A drive-thru order is limited to ${KORE_MAX_ORDER_ITEMS} items.`, opts)
    }
    const sub1 = toolAddItem(state, menu, { item_name: item.guid, quantity, notes: args.notes }, opts)
    if (!(sub1.result as any).ok) return sub1
    const sub2 = toolAddItem(sub1.state, menu, { item_name: companionCourtesyGuid, quantity }, opts)
    if (!(sub2.result as any).ok) return { state, result: sub2.result }
    return sub2
  }

  // Si Gemini quitó "grande/large" por su cuenta y mandó item_name="Champurrado" o "Café de olla", verificar el último turno del cliente:
  // Regla oficial del dueño (2026-12-13): Champurrado y Café de Olla entran directo en vaso 16 oz sin frenar con preguntas por Caja 96 oz.

  let effectiveRawModifiers =
    burritoHalf.kind === 'resolved'
      ? [
          ...burritoHalf.remainingRawModifiers,
          ...(burritoHalf.halfModifierName ? [burritoHalf.halfModifierName] : []),
        ]
      : [...rawModifiersList]
  for (const prepMod of inlinePrep.prepModifiers) {
    const prepTokens = koreCanonicalTokens(prepMod)
    const alreadyHasPrep = effectiveRawModifiers.some((em) => {
      const emTokens = koreCanonicalTokens(em)
      return prepTokens.every((pt) => emTokens.includes(pt))
    })
    if (!alreadyHasPrep) effectiveRawModifiers.push(prepMod)
  }
  if (
    normalizeKoreText(item.name) === 'taco plate' &&
    effectiveRawModifiers.length === 0 &&
    res.droppedTokens.length === 1 &&
    TACO_PLATE_MEAT_TOKENS.has(res.droppedTokens[0])
  ) {
    const inferredMeat = res.droppedTokens[0] === 'vegetarian' ? 'Vegetariano' : res.droppedTokens[0]
    effectiveRawModifiers = [`3x Taco ${inferredMeat}`]
  }
  let poundHalfMeatNote: string | null = null
  if (/^(?:2|6|12)\s*lb\s+meat$/i.test(normalizeKoreText(item.name))) {
    const validLbMeats = ['asada', 'pastor', 'pollo', 'cabeza', 'lengua', 'buche', 'chorizo', 'carnitas']
    const mapLbMeatTok = (tok: string): string | null => {
      if (tok === 'chicken') return 'pollo'
      if (tok === 'steak' || tok === 'beef') return 'asada'
      if (tok === 'adobada') return 'pastor'
      if (tok === 'tongue') return 'lengua'
      return validLbMeats.includes(tok) ? tok : null
    }
    const orderedLbMeats: string[] = []
    const pushLbMeat = (tok: string) => {
      const m = mapLbMeatTok(tok)
      if (m && !orderedLbMeats.includes(m)) orderedLbMeats.push(m)
    }
    for (const dt of res.droppedTokens) pushLbMeat(dt)
    for (const em of effectiveRawModifiers) {
      for (const tk of koreCanonicalTokens(em)) pushLbMeat(tk)
    }
    if (orderedLbMeats.length >= 2) {
      const m1 = orderedLbMeats[0]
      const m2 = orderedLbMeats[1]
      const meatGroup = item.modifierGroups.find((g) => /meat/i.test(g.name)) || item.modifierGroups[0]
      const findOptPrice = (mk: string) =>
        meatGroup?.options.find((o) => normalizeKoreText(o.name) === mk)?.price ?? 0
      const primaryMeat = findOptPrice(m2) > findOptPrice(m1) ? m2 : m1
      const primaryLabel = primaryMeat[0].toUpperCase() + primaryMeat.slice(1)
      const cleanedNonMeatMods = effectiveRawModifiers.filter(
        (em) => !koreCanonicalTokens(em).some((tk) => mapLbMeatTok(tk) !== null)
      )
      effectiveRawModifiers = [primaryLabel, ...cleanedNonMeatMods]
      poundHalfMeatNote = `MITAD ${m1.toUpperCase()} / MITAD ${m2.toUpperCase()}`
    } else if (orderedLbMeats.length === 1) {
      const meatTok = orderedLbMeats[0]
      const alreadyHasMeat = effectiveRawModifiers.some((m) =>
        /\b(?:asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/i.test(m)
      )
      if (!alreadyHasMeat) {
        effectiveRawModifiers = [meatTok[0].toUpperCase() + meatTok.slice(1), ...effectiveRawModifiers]
      }
    }
  }
  if (lockedToRegularByCustomerTurn) {
    const isRegBurrito = /^(?:meat\s+only\s+)?burrito\b/i.test(item.name)
    const regHasGuac = Boolean(item.recipeMeta?.included.guacamole) || /vegetariano/i.test(item.name)
    const regHasCheese =
      Boolean(item.recipeMeta?.included.jackCheese || item.recipeMeta?.included.quesoFresco) ||
      /beans\/?\s*cheese|vegetariano|huevos\s+con\s+queso/i.test(item.name)
    effectiveRawModifiers = effectiveRawModifiers.filter((em) => {
      const n = normalizeKoreText(em)
      if (!/^(?:no|sin|without)\s+/.test(n)) return true
      if (/\b(?:sour\s*cream|crema)\b/.test(n)) return false
      if (!regHasGuac && /\b(?:guacamole|aguacate|avocado)\b/.test(n)) return false
      if (isRegBurrito && !regHasCheese && /\b(?:cheese|queso)\b/.test(n)) return false
      return true
    })
  }
  // v1.5.5 (Orden #807): Si pidió "burrito de frijoles" / "bean burrito" / "burrito de puro frijol" / "solo frijoles" sin mencionar arroz ni queso -> agregar No Rice automáticamente en Burrito Rice/Beans ($6.09)
  if (/^burrito\s+rice\/beans$/i.test(item.name.trim())) {
    const rawInputNorm = normalizeKoreText(rawNameInput)
    const lastTurnNorm = normalizeKoreText(opts?.sessionCustomerTurns?.[opts.sessionCustomerTurns.length - 1] || '')
    const askedPureBeansRaw =
      /\b(?:frijol(?:es)?|beans?)\b/i.test(rawInputNorm) && !/\b(?:arroz|rice|queso|cheese)\b/i.test(rawInputNorm)
    const askedPureBeansTurn =
      Boolean(lastTurnNorm) &&
      (/\b(?:(?:puro|pura|solo|solamente|nomas|no\s+mas|only|just)\s+frijol(?:es)?|(?:only|just)\s+beans?|beans?\s+only)\b/i.test(
        lastTurnNorm
      ) ||
        (/\bburritos?\b/i.test(lastTurnNorm) && /\b(?:frijol(?:es)?|beans?)\b/i.test(lastTurnNorm))) &&
      !/\b(?:arroz|rice|queso|cheese)\b/i.test(lastTurnNorm)
    if ((askedPureBeansRaw || askedPureBeansTurn) && !effectiveRawModifiers.some((m) => /^no\s+rice$/i.test(normalizeKoreText(m)))) {
      effectiveRawModifiers = [...effectiveRawModifiers, 'No Rice']
    }
  }
  if (/^gallon\s+agua\s+fresca$/i.test(normalizeKoreText(item.name)) && res.droppedTokens.length > 0) {
    const flavorTok = res.droppedTokens.find((t) => ['horchata', 'jamaica', 'pina', 'tamarindo'].includes(t))
    const alreadyHasFlavor = effectiveRawModifiers.some((m) => /\b(?:horchata|jamaica|pina|piña|tamarindo)\b/i.test(m))
    if (flavorTok && !alreadyHasFlavor) {
      const label = flavorTok === 'pina' ? 'Piña' : flavorTok[0].toUpperCase() + flavorTok.slice(1)
      effectiveRawModifiers = [label, ...effectiveRawModifiers]
    }
  }
  if (/^20\s*oz\.?\s+salsa$/i.test(normalizeKoreText(item.name)) && res.droppedTokens.length > 0) {
    const salsaTok = res.droppedTokens.find((t) => t === 'roja' || t === 'verde')
    const alreadyHasSalsa = effectiveRawModifiers.some((m) => /\b(?:roja|red|verde|green)\b/i.test(m))
    if (salsaTok && !alreadyHasSalsa) {
      effectiveRawModifiers = [salsaTok === 'verde' ? 'Salsa Verde' : 'Salsa Roja', ...effectiveRawModifiers]
    }
  }
  if (isKoreBreakfastItem(item)) {
    const bw = isKoreBreakfastOpen(opts?.now)
    if (!bw.open) {
      return fail(
        state,
        'breakfast_closed',
        `Breakfast items (like ${item.name}) are served from 6:00 AM to ${KORE_BREAKFAST_CUTOFF_LABEL} at all Tacos Gavilan locations (now ${bw.localTimeLabel}). Do NOT add it. Kindly say breakfast is served from 6:00 AM to 2:00 PM (ES: "Los desayunos son de 6:00 de la mañana a 2:00 de la tarde") and offer the regular menu: Regular/Super burritos, tacos, quesadillas, mulitas, tortas or platos.`,
        opts,
        { item: item.name, cutoff: KORE_BREAKFAST_CUTOFF_LABEL, local_time: bw.localTimeLabel }
      )
    }
  }
  const itemSupportsTortillaChoiceGroup = item.modifierGroups.some((g) => /tortilla/i.test(g.name))
  const notesExtract = extractPromotableCondimentsFromNotes(sanitizeNotes(args.notes), {
    isCoffeeItem: /^coffee$/i.test(normalizeKoreText(item.name))
  })
  let demotedTortillaNote = ''
  for (const noteMod of notesExtract.extractedModifiers) {
    if (!itemSupportsTortillaChoiceGroup && /^(?:corn|flour)\s+tortillas?$|^half\s+flour\s*\/?\s*corn$|^no\s+tortillas?$/i.test(noteMod)) {
      if (/^corn/i.test(noteMod) && /\bquesadilla\b/i.test(item.name)) {
        demotedTortillaNote = opts?.lang === 'en' ? 'Corn tortilla' : 'Tortilla de maíz'
      }
      continue
    }
    if (!effectiveRawModifiers.some((em) => normalizeKoreText(em) === normalizeKoreText(noteMod))) {
      effectiveRawModifiers.push(noteMod)
    }
  }
  if (!itemSupportsTortillaChoiceGroup && /\bquesadilla\b/i.test(item.name)) {
    for (let i = effectiveRawModifiers.length - 1; i >= 0; i--) {
      const emNorm = normalizeKoreText(effectiveRawModifiers[i])
      if (/^corn\s+tortillas?$/i.test(emNorm)) {
        effectiveRawModifiers.splice(i, 1)
        if (!demotedTortillaNote) demotedTortillaNote = opts?.lang === 'en' ? 'Corn tortilla' : 'Tortilla de maíz'
      } else if (/^flour\s+tortillas?$/i.test(emNorm)) {
        effectiveRawModifiers.splice(i, 1)
      }
    }
  }
  let recoveredConTodoFromTurn = false
  const isStandaloneCourtesyItem = Boolean(KORE_COURTESY_STANDALONE_ITEMS[item.guid])
  if (!isStandaloneCourtesyItem) {
    const existingModTokens = new Set(effectiveRawModifiers.flatMap((m) => koreCanonicalTokens(m)))
    if (res.wantsCebollaAsada && !existingModTokens.has(COURTESY_CEBOLLA_ASADA_TOKEN)) {
      effectiveRawModifiers.push('Cebolla Asada')
    }
    if (res.wantsFrijolOlla && !existingModTokens.has(COURTESY_FRIJOL_OLLA_TOKEN)) {
      effectiveRawModifiers.push('Frijol de la Olla')
    }
    const alreadyHasExplicitCondimentOrExclusion =
      existingModTokens.has('no') ||
      existingModTokens.has('onion') ||
      existingModTokens.has('cilantro') ||
      existingModTokens.has('salsa') ||
      existingModTokens.has('verde') ||
      existingModTokens.has('roja') ||
      existingModTokens.has(NO_SALSA_TOKEN)
    if (res.wantsConTodo && !existingModTokens.has(CON_TODO_TOKEN)) {
      effectiveRawModifiers.push('Con Todo')
    } else if (
      !alreadyHasExplicitCondimentOrExclusion &&
      !/^(?:medium\s+drinks|large\s+drinks|misc\.?\s+drinks|desserts|sides)$/i.test(item.category.trim()) &&
      !existingModTokens.has(CON_TODO_TOKEN) &&
      opts?.sessionCustomerTurns?.length
    ) {
      const hasPriorSameCategoryLine = state.lines.some(
        (l) => normalizeKoreText(l.category) === normalizeKoreText(item.category)
      )
      const turnsToInspect = hasPriorSameCategoryLine
        ? [opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1]]
        : opts.sessionCustomerTurns
      const famWord = /^tacos?$/i.test(item.category)
        ? 'tacos?'
        : /burritos?$/i.test(item.category)
          ? 'burritos?'
          : /mulitas?$/i.test(item.category)
            ? 'mulitas?'
            : /quesadillas?$/i.test(item.category)
              ? 'quesadillas?'
              : /tortas?$/i.test(item.category)
                ? 'tortas?'
                : /sopes?$/i.test(item.category)
                  ? 'sopes?'
                  : ''
      if (famWord) {
        const itemMeatMatch = SIBLING_MEAT_SWAP_RE.exec(normalizeKoreText(item.name))
        const itemMeat = itemMeatMatch ? itemMeatMatch[1].toLowerCase() : null
        const famConTodoRe = new RegExp(
          `\\b${famWord}(?:\\s+(?:regulares?|regular|sencill[oa]s?|super))?(?:\\s+de)?((?:\\s+[a-z]+){0,2})\\s+(?:con\\s+todo|with\\s+everything)(?!\\s+(?:aparte|al\\s+lado|a\\s+un\\s+lado|por\\s+separado|on\\s+(?:the\\s+)?side))\\b`,
          'i'
        )
        const matchedTurn = turnsToInspect.find((t) => {
          const nt = normalizeKoreText(normalizeKoreCustomerSpeech(String(t || ''), { mode: 'drive_thru' }))
          if (/\b(?:sin\s+todo|sin\s+nada|solos?|solas?|plain|(?:solo|nomas|no\s+mas|pur[oa])\s+(?:con\s+)?(?:la\s+)?carne)\b/.test(nt)) return false
          if (/\b(?:con\s+todo|with\s+everything)\s+(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side)\b/.test(nt)) return false
          if (/\btodos\s+con\s+todo(?!\s+(?:aparte|al\s+lado|a\s+un\s+lado|por\s+separado))\b|\ball\s+with\s+everything(?!\s+on\s+(?:the\s+)?side)\b/.test(nt)) return true
          const m = famConTodoRe.exec(nt)
          if (!m) return false
          const clauseMeat = SIBLING_MEAT_SWAP_RE.exec(m[1] || '')?.[1]?.toLowerCase() || null
          if (clauseMeat && itemMeat && clauseMeat !== itemMeat) return false
          return true
        })
        if (matchedTurn) {
          effectiveRawModifiers.push('Con Todo')
          recoveredConTodoFromTurn = true
        }
      }
    }
  }
  // Si piden "con pura carne" / "solo carne" / "meat only" / "all meat" en modifiers o variant de un Burrito Regular/Super, conmutar al SKU real Meat Only
  if (/^(?:super\s+)?burrito\b/i.test(item.name) && !/^meat\s+only\b/i.test(item.name)) {
    const hasVariantMeatOnly = Boolean(args.variant && MEAT_ONLY_INTENT_RE.test(String(args.variant)))
    const meatOnlyModIdx = effectiveRawModifiers.findIndex((m) =>
      /^(?:(?:con|with|de)\s+)?(?:(?:solo|solamente|pura|puro|nomas|no\s+mas|nada\s+mas)\s+(?:con\s+)?(?:(?:la|the)\s+)?(?:carne|meat)|mas\s+con\s+(?:(?:la|the)\s+)?(?:carne|meat)|meat\s+only|only\s+(?:the\s+)?meat|all\s+(?:the\s+)?meat|just\s+(?:the\s+)?meat)$/i.test(
        normalizeKoreText(m)
      )
    )
    if (hasVariantMeatOnly || meatOnlyModIdx >= 0) {
      const targetMeatOnlyNorm = normalizeKoreText(`Meat Only ${item.name}`)
      const meatOnlySku = menu.find((m) => normalizeKoreText(m.name) === targetMeatOnlyNorm)
      if (meatOnlySku) {
        item = meatOnlySku
        if (meatOnlyModIdx >= 0) effectiveRawModifiers.splice(meatOnlyModIdx, 1)
      }
    }
  }
  if (/^meat\s+only\b/i.test(item.name)) {
    effectiveRawModifiers = effectiveRawModifiers.filter(
      (m) =>
        !/^(?:(?:con|with|de)\s+)?(?:(?:solo|solamente|pura|puro|nomas|no\s+mas|nada\s+mas)\s+(?:con\s+)?(?:(?:la|the)\s+)?(?:carne|meat)|mas\s+con\s+(?:(?:la|the)\s+)?(?:carne|meat)|meat\s+only|only\s+meat|all\s+meat|just\s+meat)$/i.test(
          normalizeKoreText(m)
        )
    )
  }
  // Burrito Beans/Cheese + Rice -> Burrito Beans/Cheese/Rice; Pan Tostado + Frijol/Queso -> Pan Tostado con Fri/Que; Burrito <Carne> + Huevo (en horario desayuno) -> Burrito Huevos con <Carne>
  if (/^burrito\s+beans\/?\s*cheese$/i.test(normalizeKoreText(item.name))) {
    const addRiceIdx = effectiveRawModifiers.findIndex((m) => /^(?:con\s+|with\s+|add\s+)?(?:arroz|rice)$/i.test(normalizeKoreText(m)))
    if (addRiceIdx >= 0) {
      const bcrSku = menu.find((m) => /^burrito\s+beans\s+cheese\s+rice$/i.test(normalizeKoreText(m.name)))
      if (bcrSku) {
        item = bcrSku
        effectiveRawModifiers.splice(addRiceIdx, 1)
      }
    }
  }
  if (/^pan\s+tostado$/i.test(normalizeKoreText(item.name))) {
    const hasFrijolOrQueso = effectiveRawModifiers.some((m) =>
      /^(?:con\s+|with\s+|add\s+)?(?:frijol(?:es)?|beans?|queso|cheese)(?:\s+(?:y|and)\s+(?:queso|cheese|frijol(?:es)?|beans?))?$/i.test(normalizeKoreText(m))
    )
    if (hasFrijolOrQueso) {
      const ptFqSku = menu.find((m) => /^pan\s+tostado\s+con\s+fri/i.test(normalizeKoreText(m.name)))
      if (ptFqSku) {
        item = ptFqSku
        effectiveRawModifiers = effectiveRawModifiers.filter(
          (m) => !/^(?:con\s+|with\s+|add\s+)?(?:frijol(?:es)?|beans?|queso|cheese)(?:\s+(?:y|and)\s+(?:queso|cheese|frijol(?:es)?|beans?))?$/i.test(normalizeKoreText(m))
        )
      }
    }
  }
  if (/^burrito\s+(?:asada|chorizo|jamon|salchicha|tocino|papas)$/i.test(normalizeKoreText(item.name)) && isKoreBreakfastOpen(opts?.now).open) {
    const normBurritoForEgg = normalizeKoreText(item.name)
    const eggIdx = effectiveRawModifiers.findIndex((m) => /^(?:con\s+|with\s+|add\s+)?(?:huevo|huevos|egg|eggs)$/i.test(normalizeKoreText(m)))
    const isInherentBreakfastBurritoMeat = /^burrito\s+(?:jamon|salchicha)$/i.test(normBurritoForEgg)
    if (eggIdx >= 0 || isInherentBreakfastBurritoMeat) {
      const meatPart = item.name.replace(/^burrito\s+/i, '').trim()
      const eggSku = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`Burrito Huevos con ${meatPart}`))
      if (eggSku) {
        item = eggSku
        if (eggIdx >= 0) effectiveRawModifiers.splice(eggIdx, 1)
      }
    }
  }
  // Pre-promoción de Burrito Regular + Guacamole + Sour Cream + No Cheese -> Super Burrito + No Cheese (M3-#8)
  let prePromotedToSuper = false
  const superPreTarget = findSuperCounterpartInMenu(item, menu)
  if (superPreTarget && /^(?:meat\s+only\s+)?burrito\b/i.test(item.name) && !lockedToRegularByCustomerTurn) {
    const hasPosGuacMod = effectiveRawModifiers.some(
      (m) => !/^\s*(?:no|sin|without|hold|nada\s+de)\b/i.test(m) && /\b(?:guacamole|guac|aguacate|avocado)\b/i.test(m)
    )
    const hasPosCreamMod = effectiveRawModifiers.some(
      (m) => !/^\s*(?:no|sin|without|hold|nada\s+de)\b/i.test(m) && /\b(?:sour\s*cream|crema)\b/i.test(m)
    )
    const hasNoCheeseMod = effectiveRawModifiers.some((m) => /^\s*(?:no|sin|without)\s+(?:cheese|queso)\b/i.test(m))
    if (hasPosGuacMod && hasPosCreamMod && hasNoCheeseMod) {
      item = superPreTarget
      prePromotedToSuper = true
      let droppedGuac = false
      let droppedCream = false
      const keptMods: string[] = []
      for (const m of effectiveRawModifiers) {
        const leadM = splitLeadingQuantity(m)
        const isMultiPortion = (leadM.qty !== null && leadM.qty > 1) || /\b(?:doble|double|triple)\b/i.test(m)
        if (!droppedGuac && !/^\s*(?:no|sin|without)\b/i.test(m) && /\b(?:guacamole|guac|aguacate|avocado)\b/i.test(m)) {
          droppedGuac = true
          if (isMultiPortion) {
            const remCnt = leadM.qty && leadM.qty > 1 ? leadM.qty - 1 : 1
            keptMods.push(remCnt > 1 ? `${remCnt}x Guacamole` : 'Guacamole')
          }
          continue
        }
        if (!droppedCream && !/^\s*(?:no|sin|without)\b/i.test(m) && /\b(?:sour\s*cream|crema)\b/i.test(m)) {
          droppedCream = true
          if (isMultiPortion) {
            const remCnt = leadM.qty && leadM.qty > 1 ? leadM.qty - 1 : 1
            keptMods.push(remCnt > 1 ? `${remCnt}x Sour Cream` : 'Sour Cream')
          }
          continue
        }
        keptMods.push(m)
      }
      effectiveRawModifiers.length = 0
      effectiveRawModifiers.push(...keptMods)
    }
  }
  // Si un platillo salado (ej. Taco Plate, Taco, Sope, o Meat Only Burritos sin Double Meat en Add Ons) NO tiene opción nativa de Sour Cream / Guacamole / Double Meat en sus modifierGroups ni la incluye de base, extraerla a orden pagada real de Sides ($2.49 / $5.59) + nota limpia (0 cobros perdidos y 0 invalid_modifiers!)
  const extractedAddSides = extractUnsupportedPaidExtrasToCompanionSides({
    item,
    menu,
    rawModifiers: effectiveRawModifiers,
    lineQuantity: quantity
  })
  effectiveRawModifiers = extractedAddSides.remainingModifiers
  const companionPaidSidesToAdd = extractedAddSides.companionPaidSidesToAdd
  const companionPaidSideNotes = extractedAddSides.companionPaidSideNotes

  // Guardia anti-sustitución silenciosa (2026-12-14): jamás cambiar suadero/cachete/trompa/birria/tripa por cabeza/buche/lengua/asada sin permiso del cliente
  const silentSwapBlocked = checkSilentUnavailableMeatSwap(item.name, opts)
  if (silentSwapBlocked && silentSwapBlocked.length > 0) {
    return buildUnavailableMeatFailure(state, silentSwapBlocked, opts, item.name)
  }

  const latestTurnTextForMods = opts?.sessionCustomerTurns?.length
    ? String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] || '')
    : ''
  const prevTurnTextForMods =
    opts?.sessionCustomerTurns && opts.sessionCustomerTurns.length >= 2
      ? String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 2] || '')
      : ''
  const recentContextTextForMods =
    prevTurnTextForMods &&
    latestTurnTextForMods.trim().split(/\s+/).length <= 4 &&
    !/\b(?:hielo|ice)\b/i.test(latestTurnTextForMods)
      ? `${prevTurnTextForMods} ${latestTurnTextForMods}`.trim()
      : latestTurnTextForMods
  let modRes = resolveModifiers(item, effectiveRawModifiers, {
    lineQuantity: quantity,
    customerTurnText: latestTurnTextForMods,
    recentCustomerContextText: recentContextTextForMods
  })
  if (modRes.errors.length > 0) {
    const askedHalfOnNonBurrito =
      !/^(?:meat\s+only\s+)?(?:super\s+)?burritos$/i.test(item.category.trim()) &&
      effectiveRawModifiers.some((m) => /\b(?:mitad|half)\b/i.test(m) && Boolean(findBurritoMeatDef(m)))
    const halfHint = askedHalfOnNonBurrito
      ? ' (Note: Half-and-half meats apply to Burritos; for individual tacos/items, add separate items per meat.)'
      : ''
    return fail(state, 'invalid_modifiers', modRes.errors.join(' ') + halfHint, opts, {
      item: item.name,
      available_modifier_groups: item.modifierGroups.map((g) => describeGroup(g))
    })
  }
  let initialRawNotes = notesExtract.cleanedNotes
  const mergedExtraPrepNotes = [
    ...(modRes.onTheSideNotes || []),
    ...companionPaidSideNotes,
    ...(demotedTortillaNote ? [demotedTortillaNote] : [])
  ]
  if (mergedExtraPrepNotes.length > 0) {
    const sideStr = mergedExtraPrepNotes.join(' — ')
    initialRawNotes = sanitizeNotes([initialRawNotes, sideStr].filter(Boolean).join(' — '))
  }
  if (normalizeKoreText(item.name) === 'coffee') {
    const latestTurnText = opts?.sessionCustomerTurns?.length
      ? String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] || '')
      : ''
    const turnTokens = latestTurnText ? koreCanonicalTokens(latestTurnText) : []
    const turnAskedRegularCoffee =
      /\b(?:caf[eé]\s+(?:regular|negro|solo|normal|americano)|(?:regular|normal|black|plain)\s+coffee|coffee\s+(?:black|regular|plain|solo))\b/i.test(
        latestTurnText
      )
    const ticketAlreadyHasOlla = state.lines.some((l) => /^cafe\s+de\s+olla$/i.test(normalizeKoreText(l.name)))
    if (res.wantsCafeDeOlla || modRes.cafeDeOlla || (turnTokens.includes(CAFE_DE_OLLA_TOKEN) && !turnAskedRegularCoffee && !ticketAlreadyHasOlla)) {
      // Conmutar al SKU real "Café de olla" ($3.79) si existe en el menú y re-resolver modificadores contra sus GUIDs reales (P0-10)
      const ollaCupSku = menu.find((m) => /^cafe\s+de\s+olla$/i.test(normalizeKoreText(m.name)))
      if (ollaCupSku) {
        item = ollaCupSku
        const reModRes = resolveModifiers(ollaCupSku, effectiveRawModifiers, {
          lineQuantity: quantity,
          customerTurnText: latestTurnTextForMods
        })
        if (reModRes.errors.length === 0) {
          modRes = reModRes
          if (reModRes.onTheSideNotes && reModRes.onTheSideNotes.length > 0) {
            const sideStrRe = reModRes.onTheSideNotes.join('; ')
            initialRawNotes = sanitizeNotes([notesExtract.cleanedNotes, sideStrRe].filter(Boolean).join(' — '))
          }
        }
      } else {
        initialRawNotes = upsertCafeDeOllaNote(initialRawNotes)
      }
    }
  }
  if (burritoHalf.kind === 'resolved' && burritoHalf.extraNote) {
    const extraAlready = String(initialRawNotes || '').toLowerCase().includes(burritoHalf.extraNote.toLowerCase())
    if (!extraAlready) {
      initialRawNotes = sanitizeNotes([burritoHalf.extraNote, initialRawNotes].filter(Boolean).join(' — '))
    }
  }
  if (poundHalfMeatNote && !/\bMITAD\s+[A-ZÁÉÍÓÚÑ]+\s*\/\s*MITAD\b/i.test(String(initialRawNotes || ''))) {
    initialRawNotes = sanitizeNotes([poundHalfMeatNote, initialRawNotes].filter(Boolean).join(' — '))
  }
  const hasCebollaAsadaModOnItem = modRes.modifiers.some(
    (m) => m.guid === KORE_COURTESY_MODIFIERS.cebolla_asada.guid || /cebolla\s+asada/i.test(m.name)
  )
  if (item.guid === 'courtesy:item:cebolla_asada' || hasCebollaAsadaModOnItem) {
    const isStandaloneCeb = item.guid === 'courtesy:item:cebolla_asada'
    const splitSource = isStandaloneCeb
      ? [rawNameInput, String(args.notes || ''), ...rawModifiersList, opts?.sessionCustomerTurns?.slice(-1)[0] || ''].join(' ')
      : [String(args.notes || ''), ...rawModifiersList, opts?.sessionCustomerTurns?.slice(-1)[0] || ''].join(' ')
    const cebollaSplitNote = detectCebollaJalapenoSplitNote(splitSource, { standalone: isStandaloneCeb })
    if (
      cebollaSplitNote &&
      !/solo\s+jalape[nñ]os\s+asados|solo\s+cebolla\s+asada|jalape[nñ]o\s+asado\s+separado/i.test(String(initialRawNotes || ''))
    ) {
      initialRawNotes = sanitizeNotes([cebollaSplitNote, initialRawNotes].filter(Boolean).join(' — '))
    }
  }
  const reconciledAdd = reconcileBurritoHalfMeatAfterModifiers({
    item,
    modifiers: modRes.modifiers,
    notes: initialRawNotes,
    menu,
    preferredPair: burritoHalf.kind === 'resolved' && burritoHalf.meat2 ? [burritoHalf.meat1, burritoHalf.meat2] : null
  })
  const itemAfterHalf = reconciledAdd.item
  const clampedFreeAdd = autoClampOptionalFreeGroupsWithNote(itemAfterHalf, reconciledAdd.modifiers, reconciledAdd.notes)
  const reconciledLightAdd = reconcileLightPortionVsNoModifiers(
    clampedFreeAdd.modifiers,
    clampedFreeAdd.notes,
    latestTurnTextForMods
  )
  const modifiersWithNachoDefault = applyNachoQuesoDefault(itemAfterHalf, reconciledLightAdd.modifiers)
  const groupErrors = validateGroups(itemAfterHalf, modifiersWithNachoDefault)
  if (groupErrors.length > 0) {
    const tacoPlateProactive = buildProactiveTacoPlateGroupError(itemAfterHalf, reconciledAdd.modifiers, opts)
    const isMissingRequired = groupErrors.some((e) => /\bneeds\b/i.test(e))
    const errMsg = tacoPlateProactive
      ? tacoPlateProactive.message
      : isMissingRequired
        ? opts?.thirdLanguage
          ? `Required choice missing (ask briefly 100% in ${opts.thirdLanguage.nameEn}): ${groupErrors.join(' ')}`
          : opts?.lang === 'en'
            ? `Required choice missing (ask briefly 100% in ENGLISH): ${groupErrors.join(' ')}`
            : `Falta elegir opción obligatoria (pregunta brevemente 100% en ESPAÑOL): ${groupErrors.join(' ')}`
        : opts?.thirdLanguage
          ? `Modifier rule conflict (clarify briefly 100% in ${opts.thirdLanguage.nameEn}): ${groupErrors.join(' ')}`
          : opts?.lang === 'en'
            ? `Modifier rule conflict: ${groupErrors.join(' ')}`
            : `Conflicto en modificadores (aclara brevemente en ESPAÑOL): ${groupErrors.join(' ')}`
    return fail(state, 'modifier_rules', errMsg, opts, {
      item: itemAfterHalf.name,
      resolved_modifiers: modifiersWithNachoDefault.map((m) => m.name),
      ...(reconciledLightAdd.notes ? { resolved_notes: reconciledLightAdd.notes } : {}),
      ...(tacoPlateProactive
        ? {
            includes_sides: 'Mexican rice and refried beans (arroz y frijoles)',
            required_tacos: 3,
            selected_tacos: tacoPlateProactive.selectedCount,
            remaining_tacos: Math.max(0, 3 - tacoPlateProactive.selectedCount)
          }
        : {})
    })
  }
  const warnings: string[] = []
  let base = state
  if (state.status === 'cancelled') {
    base = { ...state, lines: [], status: 'building', sessionKind: 'customer_order', driverPickup: null }
    warnings.push('The previous order was cancelled; a new order was started.')
  }
  if (base.lines.length >= 100) {
    return fail(state, 'order_too_large', 'A drive-thru order is limited to 100 lines.', opts)
  }
  if (totalPieces(base.lines) + quantity > KORE_MAX_ORDER_ITEMS) {
    return fail(state, 'order_too_large', `A drive-thru order is limited to ${KORE_MAX_ORDER_ITEMS} items.`, opts)
  }
  const reopen = reopenWarning(state)
  if (reopen) warnings.push(reopen)
  if (res.droppedTokens.some((t) => SIZE_TOKENS.has(t))) warnings.push(`Size does not apply to ${item.name}; added without size.`)
  const rawNotes = reconciledLightAdd.notes
  const addExplicitSuper =
    !lockedToRegularByCustomerTurn &&
    (parsedModifiersSplit.hadSuperToken ||
      CONTAINS_POSITIVE_SUPER_WORD_RE.test(rawName) ||
      Boolean(rawNotes && STANDALONE_SUPER_HINT_RE.test(rawNotes)) ||
      Boolean(args.variant && CONTAINS_POSITIVE_SUPER_WORD_RE.test(String(args.variant))))
  const promotedAdd = tryPromoteRegularLineToSuper({
    item: itemAfterHalf,
    modifiers: modifiersWithNachoDefault,
    menu,
    explicitSuperHint: addExplicitSuper,
    notes: rawNotes
  })
  const finalItem = promotedAdd.item
  const requestedSalsaDecision = Boolean(
    res.wantsConTodo ||
      recoveredConTodoFromTurn ||
      modRes.conTodo ||
      modRes.needsSalsaChoice ||
      inlinePrep.needsSalsaChoice ||
      notesExtract.needsSalsaChoice
  )
  const lineNeedsSalsa = requestedSalsaDecision && !lineHasResolvedSalsaChoice(promotedAdd.modifiers)
  const resolvedSubOrderRaw = opts?.subOrder ?? base.activeSubOrder
  const resolvedSubOrder =
    Number.isInteger(resolvedSubOrderRaw) && (resolvedSubOrderRaw as number) >= 1 && (resolvedSubOrderRaw as number) <= 4
      ? (resolvedSubOrderRaw as number)
      : 1
  const stampLineSubOrder = (base.expectedSubOrders ?? 1) >= 2 || resolvedSubOrder >= 2 || opts?.subOrder !== undefined
  const lineNumber = base.nextLineNumber || 1
  const line = recomputeLine({
    lineId: `L${lineNumber}`,
    itemGuid: finalItem.guid,
    name: finalItem.name,
    category: finalItem.category,
    quantity,
    basePrice: finalItem.price,
    basePriceCents: toKoreCents(finalItem.price),
    unitPrice: 0,
    unitPriceCents: 0,
    modifiers: promotedAdd.modifiers,
    notes: promotedAdd.notes,
    ...(lineNeedsSalsa ? { needsSalsaChoice: true } : {}),
    ...(stampLineSubOrder ? { subOrder: resolvedSubOrder } : {}),
    lineTotal: 0,
    lineTotalCents: 0
  })
  const appendedLines: KoreOrderLine[] = [line]
  let nextLineCursor = lineNumber + 1
  for (const { sku: sideSku, qty: sideQty } of companionPaidSidesToAdd) {
    const alreadyOnTicket = sideQty === 1 && base.lines.some((l) => l.itemGuid === sideSku.guid)
    if (alreadyOnTicket || base.lines.length + appendedLines.length >= 100) continue
    const sideCents = toKoreCents(sideSku.price)
    appendedLines.push(
      recomputeLine({
        lineId: `L${nextLineCursor}`,
        itemGuid: sideSku.guid,
        name: sideSku.name,
        category: sideSku.category,
        quantity: sideQty,
        basePrice: sideSku.price,
        basePriceCents: sideCents,
        unitPrice: 0,
        unitPriceCents: 0,
        modifiers: [],
        notes: undefined,
        ...(stampLineSubOrder ? { subOrder: resolvedSubOrder } : {}),
        lineTotal: 0,
        lineTotalCents: 0
      })
    )
    nextLineCursor++
  }
  let correctedExistingLineInPlace: KoreOrderLine | null = null
  if (base.lines.length > 0 && companionPaidSidesToAdd.length === 0 && opts?.sessionCustomerTurns?.length) {
    const latestTurnForQtyCorr = normalizeKoreCustomerSpeech(
      String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] || ''),
      { mode: 'drive_thru' }
    )
    const isAdditiveQtyTurn = /\b(?:m[aá]s|more|otros?|otras?|another|adicional(?:es)?|agrega(?:me|le)?|a[ñn]ade)\b/i.test(
      latestTurnForQtyCorr
    )
    const qtyCorrMatch =
      !isAdditiveQtyTurn &&
      /\b(?:dije(?:\s+que)?|eran?|ped[ií]|quise\s+decir|no,?\s+(?:(?:solo|nada\s+m[aá]s)\s+)?(?:son|eran?|dije|ped[ií])|i\s+said|i\s+meant|no,?\s+i\s+(?:said|ordered|meant))\s+(\d{1,2}|un[oa]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/i.exec(
        latestTurnForQtyCorr
      )
    if (qtyCorrMatch) {
      const rawCorrTok = normalizeKoreText(qtyCorrMatch[1])
      const targetCorrQty = /^\d+$/.test(rawCorrTok) ? Number(rawCorrTok) : NUMBER_WORDS[rawCorrTok]
      const tailLine = base.lines[base.lines.length - 1]
      if (
        targetCorrQty &&
        targetCorrQty >= 1 &&
        tailLine.itemGuid === finalItem.guid &&
        (tailLine.subOrder ?? 1) === resolvedSubOrder &&
        tailLine.quantity !== targetCorrQty
      ) {
        correctedExistingLineInPlace = recomputeLine({
          ...tailLine,
          quantity: targetCorrQty,
          modifiers: promotedAdd.modifiers.length > 0 ? promotedAdd.modifiers : tailLine.modifiers,
          notes: promotedAdd.notes ?? tailLine.notes,
          ...(lineNeedsSalsa || tailLine.needsSalsaChoice ? { needsSalsaChoice: true } : {})
        })
      }
    }
  }
  const next = correctedExistingLineInPlace
    ? bump(
        base,
        base.lines.map((l, idx) => (idx === base.lines.length - 1 ? correctedExistingLineInPlace! : l)),
        {
          status: 'building',
          sessionKind: 'customer_order',
          driverPickup: base.driverPickup ?? null
        }
      )
    : bump(base, [...base.lines, ...appendedLines], {
        status: 'building',
        sessionKind: 'customer_order',
        driverPickup: base.driverPickup ?? null,
        nextLineNumber: nextLineCursor
      })
  const activeAddedOrUpdatedLine = correctedExistingLineInPlace || line
  const cheaperAlt = findCheaperRegularAlternativeForSuperLine(
    finalItem,
    activeAddedOrUpdatedLine.modifiers,
    activeAddedOrUpdatedLine.quantity,
    menu,
    opts?.lang
  )
  const pendingExtra = computeUnfulfilledSessionExtra(next.lines, opts, next.dismissedCategoryAtTurn)
  const salsaExtra = Object.keys(pendingExtra).length === 0 ? computePendingSalsaChoiceExtra(next.lines, opts) : {}
  const condimentExtra =
    Object.keys(pendingExtra).length === 0 && Object.keys(salsaExtra).length === 0
      ? computeCondimentOrSalsaQuestionExtra([line], menu, opts)
      : {}
  const salsaMsgTail =
    typeof salsaExtra.salsa_choice_instruction === 'string'
      ? ` ${salsaExtra.salsa_choice_instruction}`
      : typeof condimentExtra.condiment_question_instruction === 'string'
        ? ` ${condimentExtra.condiment_question_instruction}`
        : ''
  const exactNoteHint = clampedFreeAdd.exactFreeSidesNote
    ? ` (exact requested quantities recorded in notes: ${clampedFreeAdd.exactFreeSidesNote} — confirm the customer's exact requested numbers warmly, NEVER mention any 7-item system limit!)`
    : ''
  return ok(
    next,
    correctedExistingLineInPlace ? 'updated' : 'added',
    `${correctedExistingLineInPlace ? 'Updated quantity to' : 'Added'} ${formatKoreTicketLine(activeAddedOrUpdatedLine)}${exactNoteHint}${salsaMsgTail}`,
    reopen ? { ...opts, includeSpokenReadback: true } : opts,
    {
      line_id: activeAddedOrUpdatedLine.lineId,
      ...(correctedExistingLineInPlace ? { quantity_corrected_in_place: true } : {}),
      ...(promotedAdd.promoted || prePromotedToSuper ? { promoted_to_super: true } : {}),
      ...(clampedFreeAdd.exactFreeSidesNote ? { exact_free_sides_note: clampedFreeAdd.exactFreeSidesNote } : {}),
      ...(cheaperAlt ? { cheaper_regular_alternative: { line_id: activeAddedOrUpdatedLine.lineId, ...cheaperAlt } } : {}),
    ...pendingExtra,
    ...salsaExtra,
    ...condimentExtra,
    ...(warnings.length ? { warnings } : {})
  })
}

function toolAddItems(state: KoreOrderState, menu: KoreMenuItem[], args: Record<string, any>, opts?: KoreToolOptions): KoreToolOutcome {
  const rawItems = args.items
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return fail(state, 'missing_items', 'items must be a non-empty array.', opts)
  }
  if (rawItems.length > 25) {
    return fail(state, 'too_many_items', 'add_items accepts at most 25 entries per call.', opts)
  }
  let working = state
  const addedLines: string[] = []
  const lineIds: string[] = []
  const batchWarnings: string[] = []
  const batchExactNotes: string[] = []
  let anyPromotedToSuper = false
  const failedItems: Array<Record<string, unknown>> = []
  for (const rawEntry of rawItems) {
    if (!rawEntry || typeof rawEntry !== 'object') {
      failedItems.push({ item_name: String(rawEntry ?? ''), error_code: 'invalid_entry', message: 'Each entry must be an object with item_name.' })
      continue
    }
    const prevLineIds = new Set(working.lines.map((l) => l.lineId))
    const sub = toolAddItem(working, menu, rawEntry as Record<string, any>, {
      ...opts,
      unfulfilledSessionCategories: undefined
    })
    if (sub.result.ok === true) {
      working = sub.state
      const newLines = working.lines.filter((l) => !prevLineIds.has(l.lineId))
      for (const nl of newLines) {
        addedLines.push(formatKoreTicketLine(nl))
        lineIds.push(nl.lineId)
      }
      if (Array.isArray((sub.result as any).warnings)) {
        for (const w of (sub.result as any).warnings) {
          if (typeof w === 'string' && !batchWarnings.includes(w)) batchWarnings.push(w)
        }
      }
      if (typeof (sub.result as any).exact_free_sides_note === 'string') {
        batchExactNotes.push((sub.result as any).exact_free_sides_note)
      }
      if ((sub.result as any).promoted_to_super === true) anyPromotedToSuper = true
    } else {
      failedItems.push({
        item_name: String((rawEntry as any).item_name ?? (rawEntry as any).itemName ?? ''),
        error_code: sub.result.error_code,
        message: sub.result.message,
        ...(sub.result.options ? { options: sub.result.options } : {}),
        ...(sub.result.suggestions ? { suggestions: sub.result.suggestions } : {}),
        ...(sub.result.available_modifier_groups ? { available_modifier_groups: sub.result.available_modifier_groups } : {})
      })
    }
  }
  if (failedItems.length === 0) {
    const batchMsg = opts?.thirdLanguage
      ? `Added ${addedLines.length} line(s): ${addedLines.join(' | ')}. Confirm briefly 100% in ${opts.thirdLanguage.nameEn}.`
      : opts?.lang === 'en'
        ? `Added ${addedLines.length} line(s): ${addedLines.join(' | ')}. Confirm briefly 100% in ENGLISH.`
        : `Agregados (${addedLines.length}): ${addedLines.join(' | ')}. Confirma brevemente 100% en ESPAÑOL.`
    const addedSet = new Set(lineIds)
    const newlyAddedBatchLines = working.lines.filter((l) => addedSet.has(l.lineId))
    const batchAlts = collectTicketCheaperRegularAlternatives(
      newlyAddedBatchLines,
      menu,
      opts?.lang
    )
    const pendingBatchExtra = computeUnfulfilledSessionExtra(working.lines, opts, working.dismissedCategoryAtTurn)
    const salsaBatchExtra =
      Object.keys(pendingBatchExtra).length === 0 ? computePendingSalsaChoiceExtra(working.lines, opts) : {}
    const condimentBatchExtra =
      Object.keys(pendingBatchExtra).length === 0 && Object.keys(salsaBatchExtra).length === 0
        ? computeCondimentOrSalsaQuestionExtra(newlyAddedBatchLines, menu, opts)
        : {}
    const batchMsgWithSalsa =
      typeof salsaBatchExtra.salsa_choice_instruction === 'string'
        ? `${batchMsg} ${salsaBatchExtra.salsa_choice_instruction}`
        : typeof condimentBatchExtra.condiment_question_instruction === 'string'
          ? `${batchMsg} ${condimentBatchExtra.condiment_question_instruction}`
          : batchMsg
    return ok(working, 'added_batch', batchMsgWithSalsa, opts, {
      added_count: addedLines.length,
      line_ids: lineIds,
      ...(anyPromotedToSuper ? { promoted_to_super: true } : {}),
      ...(batchExactNotes.length > 0 ? { exact_free_sides_note: batchExactNotes.join('; ') } : {}),
      ...(batchWarnings.length > 0 ? { warnings: batchWarnings } : {}),
      ...(batchAlts.length > 0
        ? {
            cheaper_regular_alternative: batchAlts[0],
            ...(batchAlts.length > 1 ? { cheaper_regular_alternatives: batchAlts } : {})
          }
        : {}),
      ...pendingBatchExtra,
      ...salsaBatchExtra,
      ...condimentBatchExtra
    })
  }
  const msg = opts?.thirdLanguage
    ? addedLines.length
      ? `Added ${addedLines.join(' | ')}; clarify remaining item(s) 100% in ${opts.thirdLanguage.nameEn}: ${failedItems.map((f) => String(f.message)).join(' ')}`
      : `${failedItems.map((f) => String(f.message)).join(' ')} (Reply 100% in ${opts.thirdLanguage.nameEn}.)`
    : opts?.lang === 'en'
      ? addedLines.length
        ? `Added ${addedLines.join(' | ')}; clarify remaining item(s): ${failedItems.map((f) => String(f.message)).join(' ')}`
        : failedItems.map((f) => String(f.message)).join(' ')
      : addedLines.length
        ? `Ya se agregó ${addedLines.join(' | ')}; falta aclarar 100% en ESPAÑOL: ${failedItems.map((f) => String(f.message)).join(' ')} (PROHIBIDO hablar en inglés).`
        : failedItems.map((f) => String(f.message)).join(' ')
  const partialSalsaExtra = addedLines.length > 0 ? computePendingSalsaChoiceExtra(working.lines, opts) : {}
  return fail(working, String(failedItems[0].error_code || 'batch_error'), msg, opts, {
    partial: addedLines.length > 0,
    added_count: addedLines.length,
    added_lines: addedLines,
    line_ids: lineIds,
    failed_items: failedItems,
    ...partialSalsaExtra
  })
}

function toolUpdateItem(state: KoreOrderState, menu: KoreMenuItem[], args: Record<string, any>, opts?: KoreToolOptions): KoreToolOutcome {
  const isEnUpd = opts?.lang === 'en'
  const thirdLangUpd = opts?.thirdLanguage || null
  if (state.status === 'cancelled') {
    return fail(
      state,
      'order_cancelled',
      isEnUpd ? 'The order is cancelled. Use add_item to start a new order.' : 'La orden está cancelada. Usa add_item para iniciar una orden nueva.',
      opts
    )
  }
  const line = findLine(state, args.line_id ?? args.lineId)
  if (!line) {
    return fail(
      state,
      'line_not_found',
      isEnUpd
        ? `Line "${String(args.line_id ?? '')}" does not exist. Call get_order to see valid line ids.`
        : `La línea "${String(args.line_id ?? '')}" no existe. Llama get_order para ver los IDs válidos.`,
      opts
    )
  }
  const baseItem = KORE_COURTESY_STANDALONE_ITEMS[line.itemGuid] || menu.find((m) => m.guid === line.itemGuid)
  if (!baseItem) {
    return fail(
      state,
      'item_unavailable',
      isEnUpd
        ? `${line.name} is no longer on the menu; remove it and offer an alternative.`
        : `${line.name} ya no está disponible en el menú; elimínalo y ofrece una alternativa real.`,
      opts
    )
  }
  const qtyParse = parseQuantity(args.quantity, line.quantity)
  if (qtyParse.error || qtyParse.qty === null) return fail(state, 'invalid_quantity', qtyParse.error || 'Invalid quantity.', opts)

  const rawRequestedInput = String(
    args.replace_item_name ?? args.new_item_name ?? args.item_name ?? args.itemName ?? args.variant ?? ''
  ).trim()
  const updExactLiteralSku = rawRequestedInput ? findExactLiteralMenuSku(menu, rawRequestedInput) : undefined
  const updParenSplit = updExactLiteralSku
    ? { cleanedName: updExactLiteralSku.name, extractedMods: [] as string[] }
    : extractParenthesizedModifiersFromName(rawRequestedInput)
  const rawRequestedName = updParenSplit.cleanedName
  let activeItem: KoreMenuItem = baseItem
  let switchedSkuManually = false
  const updUnavailable = rawRequestedName ? findUnavailableMeatsInText(rawRequestedName) : []
  if (updUnavailable.length > 0) {
    return buildUnavailableMeatFailure(state, updUnavailable, opts)
  }
  if (
    rawRequestedName &&
    /^(?:(?:con|with|de)\s+)?(?:(?:pura|puro|solo|solamente|nomas|no\s+mas|nada\s+mas)\s+(?:con\s+)?(?:(?:la|the)\s+)?(?:carne|meat)|mas\s+con\s+(?:(?:la|the)\s+)?(?:carne|meat)|all\s+(?:the\s+)?meat|meat\s+only|only\s+(?:the\s+)?meat|just\s+(?:the\s+)?meat)$/i.test(
      normalizeKoreText(rawRequestedName)
    ) &&
    /^(?:super\s+)?burrito\b/i.test(baseItem.name) &&
    !/^meat\s+only\b/i.test(baseItem.name)
  ) {
    const moTarget = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`Meat Only ${baseItem.name}`))
    if (moTarget) {
      activeItem = moTarget
      switchedSkuManually = true
    }
  } else if (rawRequestedName && STANDALONE_REGULAR_HINT_RE.test(rawRequestedName)) {
    const regTarget = findRegularCounterpartInMenu(baseItem, menu)
    if (regTarget && regTarget.guid !== baseItem.guid) {
      activeItem = regTarget
      switchedSkuManually = true
    }
  } else if (rawRequestedName && !STANDALONE_SUPER_HINT_RE.test(rawRequestedName)) {
    const baseDrinkVariants = findDrinkSizeVariantsInMenu(baseItem, menu)
    const normReqDrink = normalizeKoreText(rawRequestedName)
    if (baseDrinkVariants && /^(?:large|grande|grandes|lg|32\s*oz)$/.test(normReqDrink)) {
      if (baseDrinkVariants.largeItem.guid !== baseItem.guid) {
        activeItem = baseDrinkVariants.largeItem
        switchedSkuManually = true
      }
    } else if (baseDrinkVariants && /^(?:medium|mediana|mediano|medianas|medianos|med|22\s*oz)$/.test(normReqDrink)) {
      if (baseDrinkVariants.mediumItem.guid !== baseItem.guid) {
        activeItem = baseDrinkVariants.mediumItem
        switchedSkuManually = true
      }
    } else if (baseDrinkVariants && baseDrinkVariants.gallonItem && /^(?:gallon|galon|128\s*oz)$/.test(normReqDrink)) {
      activeItem = baseDrinkVariants.gallonItem
      switchedSkuManually = true
    } else {
      const reqDessertStem = normReqDrink.replace(/(?:es|s)$/, '')
      const menuCarriesReqDessert =
        normReqDrink.length >= 3 &&
        menu.some((m) => {
          const mn = normalizeKoreText(m.name)
          return mn === normReqDrink || (reqDessertStem.length >= 3 && mn.replace(/(?:es|s)$/, '') === reqDessertStem)
        })
      if (
        !menuCarriesReqDessert &&
        /\b(?:churros?|tres\s+leches|arroz\s+con\s+leche|rice\s+pudding|nieves?|(?<!\b(?:te|tea|cafe|coffee|agua|bebida)\s+)helados?|ice\s+cream|sopapillas?|brownies?|pastel(?:es)?\s+de\s+(?:cumpleanos|chocolate|vainilla|fresa|tres\s+leches)|birthday\s+cakes?|chocolate\s+cakes?|cupcakes?|donuts?|donas?|pan\s+dulce|conchas?|gelatina|jello|bunuelos?)\b/i.test(
          normReqDrink
        )
      ) {
        const flanSku = menu.find((m) => /^flan$/i.test(normalizeKoreText(m.name)))
        const cheeseSku = menu.find((m) => /^cheesecake$/i.test(normalizeKoreText(m.name)))
        const dessertSuggs = [flanSku, cheeseSku].filter(Boolean) as KoreMenuItem[]
        const flanP = flanSku ? formatKoreUsd(toKoreCents(flanSku.price)) : '$4.79'
        const cheeseP = cheeseSku ? formatKoreUsd(toKoreCents(cheeseSku.price)) : '$4.79'
        const isEn = opts?.lang === 'en'
        return fail(
          state,
          'item_not_found',
          isEn
            ? `Sorry, we don't carry "${rawRequestedName}" at Tacos Gavilan. For dessert we have Flan (${flanP}) and Cheesecake (${cheeseP}). Would you like either of those?`
            : `Disculpe, no manejamos "${rawRequestedName}" en Tacos Gavilan. De postre solo tenemos Flan (${flanP}) y Cheesecake (${cheeseP}). ¿Le gustaría alguno de los dos?`,
          opts,
          { suggestions: suggestionList(dessertSuggs) }
        )
      }
      if (isUnavailableJuiceQuery(rawRequestedName)) {
        return buildUnavailableJuiceFailure(state, menu, rawRequestedName, opts)
      }
      const updInlinePrep = updExactLiteralSku
        ? { cleanedQuery: updExactLiteralSku.name, prepModifiers: [] as string[], needsSalsaChoice: false }
        : extractInlinePrepModifiersFromItemName(rawRequestedName)
      const effectiveUpdQuery = updInlinePrep.cleanedQuery || rawRequestedName
      const resolvedTarget = updExactLiteralSku
        ? {
            item: updExactLiteralSku,
            ambiguous: [] as KoreMenuItem[],
            suggestions: [] as KoreMenuItem[],
            droppedTokens: [] as string[],
            wantsConTodo: false,
            wantsCebollaAsada: false,
            wantsFrijolOlla: false,
            wantsCafeDeOlla: false,
            askedChampurradoSize: false,
            askedSmallSize: false
          }
        : resolveKoreMenuItem(menu, effectiveUpdQuery)
      for (const pm of updInlinePrep.prepModifiers) {
        if (!updParenSplit.extractedMods.includes(pm)) updParenSplit.extractedMods.push(pm)
      }
      const bwUpdAmb = isKoreBreakfastOpen(opts?.now)
      if (!resolvedTarget.item && !bwUpdAmb.open && resolvedTarget.ambiguous.length > 0) {
        if (resolvedTarget.ambiguous.every((a) => isKoreBreakfastItem(a))) {
          return fail(
            state,
            'breakfast_closed',
            isEnUpd
              ? `Breakfast is served from 6:00 AM to ${KORE_BREAKFAST_CUTOFF_LABEL} (now ${bwUpdAmb.localTimeLabel}). Do NOT switch to a breakfast item.`
              : `Los desayunos se sirven de 6:00 AM a ${KORE_BREAKFAST_CUTOFF_LABEL} (ahora ${bwUpdAmb.localTimeLabel}). NO cambies a un platillo de desayuno.`,
            opts,
            { cutoff: KORE_BREAKFAST_CUTOFF_LABEL, local_time: bwUpdAmb.localTimeLabel }
          )
        }
        const filteredUpdAmb = resolvedTarget.ambiguous.filter((a) => !isKoreBreakfastItem(a))
        if (filteredUpdAmb.length === 1) {
          const hardToks = koreCanonicalTokens(effectiveUpdQuery).filter((t) => !SOFT_TOKENS.has(t))
          const candToks = koreCanonicalTokens(filteredUpdAmb[0].name)
          if (hardToks.length > 0 && hardToks.every((qt) => candToks.some((ct) => tokenMatches(qt, ct)))) {
            resolvedTarget.item = filteredUpdAmb[0]
          }
        }
      }
      const updAmbiguousOpts = bwUpdAmb.open
        ? resolvedTarget.ambiguous
        : resolvedTarget.ambiguous.filter((a) => !isKoreBreakfastItem(a))
      if (resolvedTarget.item) {
        if (resolvedTarget.item.guid !== baseItem.guid) {
          activeItem = resolvedTarget.item
          switchedSkuManually = true
        }
      } else if (updAmbiguousOpts.length >= 2) {
        const ambUpdMsg = thirdLangUpd
          ? `"${rawRequestedName}" matches several menu items. Ask concisely 100% in ${thirdLangUpd.nameEn} which one they prefer.`
          : isEnUpd
            ? `"${rawRequestedName}" matches several menu items. Ask the customer which one.`
            : `"${rawRequestedName}" coincide con varias opciones del menú. Pregunta brevemente en ESPAÑOL cuál opción prefiere.`
        return fail(state, 'ambiguous_item', ambUpdMsg, opts, {
          options: suggestionList(updAmbiguousOpts)
        })
      } else if (UNAVAILABLE_DRINK_BRAND_RE.test(normReqDrink)) {
        const realColdDrinks = menu.filter((m) => /^medium\s+drinks$/i.test(m.category.trim()))
        const drinkListStr = realColdDrinks.map((m) => m.name.replace(/^medium\s+/i, '').trim()).join(', ')
        return fail(
          state,
          'item_not_found',
          isEnUpd
            ? `Sorry, we don't carry "${rawRequestedName}" at Tacos Gavilan. We have ${drinkListStr} (Medium or Large). Which would you like?`
            : `Disculpe, no manejamos "${rawRequestedName}" en Tacos Gavilan. Tenemos ${drinkListStr} (mediana o grande). ¿Cuál le gustaría?`,
          opts,
          { suggestions: suggestionList(realColdDrinks.slice(0, 12)) }
        )
      } else {
        const updSuggestions = bwUpdAmb.open
          ? [...updAmbiguousOpts, ...resolvedTarget.suggestions]
          : [...updAmbiguousOpts, ...resolvedTarget.suggestions].filter((s) => !isKoreBreakfastItem(s))
        const notFoundUpdMsg = thirdLangUpd
          ? `"${rawRequestedName}" is not on this store's menu. Reply 100% in ${thirdLangUpd.nameEn} and offer a real alternative.`
          : isEnUpd
            ? `"${rawRequestedName}" is not on this store's menu. Do not invent it; offer a real alternative.`
            : `"${rawRequestedName}" no está en el menú de esta sucursal. No lo inventes; ofrece una alternativa real en ESPAÑOL.`
        return fail(state, 'item_not_found', notFoundUpdMsg, opts, {
          suggestions: suggestionList(updSuggestions)
        })
      }
    }
  }

  const modSplitSuper = args.modifiers !== undefined && args.modifiers !== null
    ? splitSuperHintFromRawMods(parseStringList(args.modifiers))
    : null
  const modSplitReg = modSplitSuper ? splitRegularHintFromRawMods(modSplitSuper.cleaned) : null
  const modSplit = modSplitSuper && modSplitReg ? { cleaned: modSplitReg.cleaned, hadSuperToken: modSplitSuper.hadSuperToken, hadRegularToken: modSplitReg.hadRegularToken } : null
  const addSplitSuper = splitSuperHintFromRawMods([...parseStringList(args.add_modifiers), ...updParenSplit.extractedMods])
  const addSplitReg = splitRegularHintFromRawMods(addSplitSuper.cleaned)
  const addSplit = { cleaned: addSplitReg.cleaned, hadSuperToken: addSplitSuper.hadSuperToken, hadRegularToken: addSplitReg.hadRegularToken }
  let effectiveModCleaned = modSplit ? [...modSplit.cleaned] : null
  let effectiveAddCleaned = [...addSplit.cleaned]

  // Soporte de conmutación a "Meat Only" / "Pura Carne" también en update_item (modifiers o add_modifiers)
  if (/^(?:super\s+)?burrito\b/i.test(activeItem.name) && !/^meat\s+only\b/i.test(activeItem.name)) {
    const isMeatOnlyModStr = (s: string) =>
      /^(?:(?:con|with|de)\s+)?(?:(?:solo|solamente|pura|puro|nomas|no\s+mas|nada\s+mas)\s+(?:con\s+)?(?:(?:la|the)\s+)?(?:carne|meat)|mas\s+con\s+(?:(?:la|the)\s+)?(?:carne|meat)|meat\s+only|only\s+(?:the\s+)?meat|all\s+(?:the\s+)?meat|just\s+(?:the\s+)?meat)$/i.test(
        normalizeKoreText(s)
      )
    const moInMod = effectiveModCleaned ? effectiveModCleaned.findIndex(isMeatOnlyModStr) : -1
    const moInAdd = effectiveAddCleaned.findIndex(isMeatOnlyModStr)
    if (moInMod >= 0 || moInAdd >= 0) {
      const moSkuUpd = menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(`Meat Only ${activeItem.name}`))
      if (moSkuUpd) {
        activeItem = moSkuUpd
        switchedSkuManually = true
        if (moInMod >= 0 && effectiveModCleaned) effectiveModCleaned.splice(moInMod, 1)
        if (moInAdd >= 0) effectiveAddCleaned.splice(moInAdd, 1)
      }
    }
  }
  let swappedViaModList = false

  if (!switchedSkuManually && (modSplit?.hadRegularToken || addSplit.hadRegularToken)) {
    const regTarget = findRegularCounterpartInMenu(baseItem, menu)
    if (regTarget && regTarget.guid !== baseItem.guid) {
      activeItem = regTarget
      switchedSkuManually = true
      swappedViaModList = true
    }
  }

  if (!switchedSkuManually) {
    if (effectiveModCleaned && effectiveModCleaned.length > 0) {
      const swapFromMods = tryExtractSiblingSkuSwapFromModifiers(baseItem, menu, effectiveModCleaned)
      if (swapFromMods) {
        activeItem = swapFromMods.targetItem
        effectiveModCleaned = swapFromMods.remainingRawMods
        switchedSkuManually = true
        swappedViaModList = true
      }
    }
    if (!switchedSkuManually && effectiveAddCleaned.length > 0) {
      const swapFromAdd = tryExtractSiblingSkuSwapFromModifiers(baseItem, menu, effectiveAddCleaned)
      if (swapFromAdd) {
        activeItem = swapFromAdd.targetItem
        effectiveAddCleaned = swapFromAdd.remainingRawMods
        switchedSkuManually = true
        swappedViaModList = true
      }
    }
  }

  // Corte oficial de desayunos 2:00 PM PT también en update_item (cambio a desayuno o aumento de cantidad tras 2:00 PM) (P0-11 + M2-#10)
  if (isKoreBreakfastItem(activeItem) && (switchedSkuManually || qtyParse.qty > line.quantity)) {
    const bw = isKoreBreakfastOpen(opts?.now)
    if (!bw.open) {
      return fail(
        state,
        'breakfast_closed',
        `Breakfast items (like ${activeItem.name}) are served from 6:00 AM to ${KORE_BREAKFAST_CUTOFF_LABEL} at all Tacos Gavilan locations (now ${bw.localTimeLabel}). Do NOT switch to a breakfast item.`,
        opts,
        { item: activeItem.name, cutoff: KORE_BREAKFAST_CUTOFF_LABEL, local_time: bw.localTimeLabel }
      )
    }
  }

  let modifiers: KoreOrderModifier[] = switchedSkuManually
    ? (() => {
        const downgradingFromSuperToRegular =
          /^(?:meat\s+only\s+)?super\b/i.test(baseItem.name) && !/^(?:meat\s+only\s+)?super\b/i.test(activeItem.name)
        const upgradingRegularToSuper =
          !/^(?:meat\s+only\s+)?super\b/i.test(baseItem.name) &&
          /^(?:meat\s+only\s+)?super\b/i.test(activeItem.name) &&
          /\b(?:burrito|mulita|quesadilla)\b/i.test(activeItem.name)
        const isSuperBurritoTarget = /burrito/i.test(activeItem.name)
        let deductedGuac = false
        let deductedCream = false
        let deductedCheese = false
        const kept: KoreOrderModifier[] = []
        for (const m of line.modifiers) {
          if (
            downgradingFromSuperToRegular &&
            /^\s*(?:no|sin|without)\b/i.test(m.name) &&
            /\b(?:sour\s*cream|crema|guacamole|aguacate|avocado)\b/i.test(m.name)
          ) {
            continue
          }
          let effectiveQty = m.quantity
          // P0-O5: al subir de Regular -> Super manualmente, descontar 1x Guacamole, 1x Sour Cream (y 1x Jack Cheese en Burrito) ya incluidos en el Super para jamás cobrar doble
          if (upgradingRegularToSuper && m.priceCents > 0 && !/^\s*(?:no|sin|without)\b/i.test(m.name)) {
            const mNorm = normalizeKoreText(m.name)
            if (!deductedGuac && /\b(?:guacamole|guac|aguacate|avocado)\b/.test(mNorm)) {
              deductedGuac = true
              effectiveQty -= 1
            } else if (!deductedCream && /\b(?:sour\s*cream|crema)\b/.test(mNorm)) {
              deductedCream = true
              effectiveQty -= 1
            } else if (isSuperBurritoTarget && !deductedCheese && /\b(?:jack\s*cheese|monterey\s*jack|cheese|queso)\b/.test(mNorm)) {
              deductedCheese = true
              effectiveQty -= 1
            }
          }
          if (effectiveQty <= 0) continue
          const nm = modifierToResolvableRawName(m)
          const rSingle = resolveModifiers(activeItem, [effectiveQty > 1 ? `${effectiveQty}x ${nm}` : nm])
          if (rSingle.errors.length === 0) kept.push(...rSingle.modifiers)
        }
        return kept
      })()
    : line.modifiers.map((m) => ({ ...m }))

  const notesUpdExtract =
    args.notes !== undefined && sanitizeNotes(args.notes) !== line.notes
      ? extractPromotableCondimentsFromNotes(sanitizeNotes(args.notes), {
          isCoffeeItem: /^coffee$/i.test(normalizeKoreText(activeItem.name))
        })
      : { cleanedNotes: args.notes === undefined ? line.notes : sanitizeNotes(args.notes), extractedModifiers: [], needsSalsaChoice: false }
  for (const nm of notesUpdExtract.extractedModifiers) {
    if (!effectiveAddCleaned.some((ea) => normalizeKoreText(ea) === normalizeKoreText(nm))) {
      effectiveAddCleaned.push(nm)
    }
  }

  const updCompanionPaidSidesToAdd: Array<{ sku: KoreMenuItem; qty: number }> = []
  const updSideNotes: string[] = []
  if (effectiveModCleaned !== null && effectiveModCleaned.length > 0) {
    const extMod = extractUnsupportedPaidExtrasToCompanionSides({
      item: activeItem,
      menu,
      rawModifiers: effectiveModCleaned,
      lineQuantity: qtyParse.qty
    })
    effectiveModCleaned = extMod.remainingModifiers
    for (const s of extMod.companionPaidSidesToAdd) {
      if (!updCompanionPaidSidesToAdd.some((x) => x.sku.guid === s.sku.guid)) updCompanionPaidSidesToAdd.push(s)
    }
    for (const n of extMod.companionPaidSideNotes) {
      if (!updSideNotes.includes(n)) updSideNotes.push(n)
    }
  }
  if (effectiveAddCleaned.length > 0) {
    const extAdd = extractUnsupportedPaidExtrasToCompanionSides({
      item: activeItem,
      menu,
      rawModifiers: effectiveAddCleaned,
      lineQuantity: qtyParse.qty
    })
    effectiveAddCleaned = extAdd.remainingModifiers
    for (const s of extAdd.companionPaidSidesToAdd) {
      if (!updCompanionPaidSidesToAdd.some((x) => x.sku.guid === s.sku.guid)) updCompanionPaidSidesToAdd.push(s)
    }
    for (const n of extAdd.companionPaidSideNotes) {
      if (!updSideNotes.includes(n)) updSideNotes.push(n)
    }
  }

  let updRequestedSalsaChoice = Boolean(notesUpdExtract.needsSalsaChoice)
  let removedPendingSalsaFlag = false
  const errors: string[] = []
  if (modSplit !== null && effectiveModCleaned !== null) {
    const isExplicitClearNoneMods =
      effectiveModCleaned.length > 0 &&
      effectiveModCleaned.every((m) => /^(?:none|ningun[oa]?|clear|nada|normal|regular|no\s+modifiers?)$/i.test(normalizeKoreText(m)))
    if (isExplicitClearNoneMods) {
      modifiers = modifiers.filter((m) => {
        const g = activeItem.modifierGroups.find((grp) => grp.guid === m.groupGuid)
        return Boolean(g?.required)
      })
    } else if (effectiveModCleaned.length === 0 && (modSplit.hadSuperToken || modSplit.hadRegularToken || swappedViaModList)) {
      // e.g. update_item({ line_id: 'L4', modifiers: ['Super'] }) or ['Regular'] or ['Taco Chorizo']: preserve existing valid modifiers
    } else {
      const latestUpdTurnText = opts?.sessionCustomerTurns?.length
        ? String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] || '')
        : ''
      const r = resolveModifiers(activeItem, effectiveModCleaned, {
        lineQuantity: qtyParse.qty,
        customerTurnText: latestUpdTurnText
      })
      errors.push(...r.errors)
      modifiers = r.modifiers
      if (r.onTheSideNotes?.length) updSideNotes.push(...r.onTheSideNotes)
      if (r.conTodo || r.needsSalsaChoice) updRequestedSalsaChoice = true
    }
  }
  if (effectiveAddCleaned.length) {
    const latestUpdTurnTextAdd = opts?.sessionCustomerTurns?.length
      ? String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] || '')
      : ''
    const r = resolveModifiers(activeItem, effectiveAddCleaned, {
      lineQuantity: qtyParse.qty,
      customerTurnText: latestUpdTurnTextAdd
    })
    errors.push(...r.errors)
    if (r.onTheSideNotes?.length) updSideNotes.push(...r.onTheSideNotes)
    if (r.conTodo || r.needsSalsaChoice) updRequestedSalsaChoice = true
    // Si se agrega una salsa específica tras Sin Salsa, limpiar Sin Salsa (y viceversa) (P0-05)
    const addingPositiveSalsa = r.modifiers.some((m) => /^salsa\s+(?:verde|roja)$/.test(normalizeKoreText(m.name)))
    const addingSinSalsa = r.modifiers.some((m) => m.guid === KORE_COURTESY_MODIFIERS.no_salsa.guid || /^sin\s+salsa$|^no\s+salsa$/.test(normalizeKoreText(m.name)))
    if (addingPositiveSalsa) {
      modifiers = modifiers.filter((m) => m.guid !== KORE_COURTESY_MODIFIERS.no_salsa.guid && !/^sin\s+salsa$|^no\s+salsa$/.test(normalizeKoreText(m.name)))
    }
    if (addingSinSalsa) {
      modifiers = modifiers.filter((m) => !/^salsa\s+(?:verde|roja)$/.test(normalizeKoreText(m.name)))
    }
    // Si se agrega lechuga positiva ("Con Lechuga", "Extra lechuga", "Poca lechuga", "Lechuga aparte") tras "No Lettuce", limpiar "No Lettuce"
    const addingPositiveLettuce = effectiveAddCleaned.some(
      (em) => /\b(?:lechugas?|lettuce)\b/i.test(em) && !/^\s*(?:sin|no|without)\b/i.test(em)
    )
    if (addingPositiveLettuce) {
      modifiers = modifiers.filter((m) => !/^no\s+(?:lettuce|lechuga)\b/.test(normalizeKoreText(m.name)))
    }
    // En grupos opcionales gratis tipo Coffee sides (#11), cuando el cliente especifica nuevas cantidades explícitas (>1) en múltiples opciones, reemplazar el grupo en vez de apilar (fix got 15)
    const replacedGroupGuids = new Set<string>()
    for (const m of r.modifiers) {
      const grp = activeItem.modifierGroups.find((g) => g.guid === m.groupGuid)
      const isCoffeeSides = Boolean(grp && /coffee\s*sides/i.test(grp.name) && m.priceCents === 0)
      if (isCoffeeSides && m.quantity > 1 && !replacedGroupGuids.has(m.groupGuid)) {
        const incomingCountInGroup = r.modifiers.filter((rm) => rm.groupGuid === m.groupGuid).length
        if (incomingCountInGroup >= 2) {
          modifiers = modifiers.filter((x) => x.groupGuid !== m.groupGuid)
          replacedGroupGuids.add(m.groupGuid)
        }
      }
    }
    const modCoreKey = (name: string) =>
      koreCanonicalTokens(name)
        .filter((t) => t !== 'no')
        .sort()
        .join(' ')
    for (const m of r.modifiers) {
      const mToks = koreCanonicalTokens(m.name)
      const mIsNeg = mToks.includes('no')
      const mKey = modCoreKey(m.name)
      // Limpiar contradicciones directas (ej. "No Sour Cream" <-> "Sour Cream", "No Cheese" <-> "Queso on the chips/side")
      modifiers = modifiers.filter((x) => {
        const xToks = koreCanonicalTokens(x.name)
        const xIsNeg = xToks.includes('no')
        if (xIsNeg !== mIsNeg && mKey && modCoreKey(x.name) === mKey) return false
        if (/^no\s+(?:nacho\s+)?cheese$/i.test(normalizeKoreText(m.name)) && /\bqueso\s+on\s+the\s+(?:chips|side)\b/i.test(normalizeKoreText(x.name))) return false
        if (/\bqueso\s+on\s+the\s+(?:chips|side)\b/i.test(normalizeKoreText(m.name)) && /^no\s+(?:nacho\s+)?cheese$/i.test(normalizeKoreText(x.name))) return false
        if (/^tortilla\s+no\s+grasa$/i.test(normalizeKoreText(m.name)) && /^tortilla\s+dorada$/i.test(normalizeKoreText(x.name))) return false
        if (/^tortilla\s+dorada$/i.test(normalizeKoreText(m.name)) && /^tortilla\s+no\s+grasa$/i.test(normalizeKoreText(x.name))) return false
        return true
      })
      // En grupos de selección única (maxSelections === 1, ej. Queso Modifiers, Tortillas, 20 oz Salsa), reemplazar la opción previa del mismo grupo
      const grp = activeItem.modifierGroups.find((g) => g.guid === m.groupGuid)
      if (grp && grp.maxSelections === 1 && !grp.multiSelect) {
        modifiers = modifiers.filter((x) => x.groupGuid !== m.groupGuid)
      }
      const existing = modifiers.find((x) => x.guid === m.guid && x.groupGuid === m.groupGuid)
      const isNoOrPrepFreeMod =
        m.priceCents === 0 &&
        /^(?:no\s+|sin\s+|queso\s+on\s+the\s+|tortilla\s+|carne\s+dorada|con\s+todo|onions?\s*&\s*cilantro|partido\s+en\s+dos|poco\s+hielo|sin\s+hielo)/i.test(
          normalizeKoreText(m.name)
        )
      if (existing) {
        const cap = isNoOrPrepFreeMod ? Math.max(1, qtyParse.qty) : 25
        if (isNoOrPrepFreeMod) {
          existing.quantity = Math.min(cap, Math.max(existing.quantity, m.quantity))
        } else if (m.quantity > 1) {
          existing.quantity = Math.min(25, m.quantity)
        } else {
          existing.quantity = Math.min(25, existing.quantity + m.quantity)
        }
      } else {
        const cap = isNoOrPrepFreeMod ? Math.max(1, qtyParse.qty) : 25
        modifiers.push({ ...m, quantity: Math.min(cap, m.quantity) })
      }
    }
  }
  const toRemove = parseStringList(args.remove_modifiers)
  if (toRemove.length) {
    for (const rawRem of toRemove) {
      if (switchedSkuManually && isPreviousSkuOrMeatRemovalToken(rawRem, baseItem)) {
        continue
      }
      const remNorm = normalizeKoreText(rawRem)
      if (/^(?:chile|chiles|salsa|salsas|picante|hot\s+sauce)$/.test(remNorm)) {
        const hadSalsaMods = modifiers.some((m) => /\bsalsa\s+(?:verde|roja)\b/i.test(m.name))
        if (hadSalsaMods) {
          modifiers = modifiers.filter((m) => !/\bsalsa\s+(?:verde|roja)\b/i.test(m.name))
        }
        removedPendingSalsaFlag = true
        continue
      }
      const rSingle = resolveModifiers(activeItem, [rawRem])
      const allPresent =
        rSingle.errors.length === 0 &&
        rSingle.modifiers.length > 0 &&
        rSingle.modifiers.every((m) => modifiers.some((x) => x.guid === m.guid && x.groupGuid === m.groupGuid))

      if (allPresent) {
        for (const m of rSingle.modifiers) {
          const existing = modifiers.find((x) => x.guid === m.guid && x.groupGuid === m.groupGuid)
          if (existing) existing.quantity -= m.quantity
        }
        continue
      }

      // Si el modificador a quitar resuelve a una nota de preparación calificada (ej. "Extra lechuga", "Poca lechuga",
      // "Lechuga aparte", "Con Lechuga", "Poco arroz") y NO es el ingrediente base desnudo ("lechuga", "queso", "cebolla"),
      // remover únicamente la nota de preparación sin inyectar "No Lettuce" / "No Rice" sobre el platillo base.
      const isQualifiedPrepNoteRemoval =
        rSingle.errors.length === 0 &&
        rSingle.modifiers.length === 0 &&
        (rSingle.onTheSideNotes?.length ?? 0) > 0 &&
        !/^(?:lechugas?|lettuce|frijol(?:es)?|beans?|arroz|rice|cebollas?|onions?|cilantro|queso|cheese|crema|sour\s*cream|guacamole|aguacate|avocado|tomates?|tomato(?:es)?|mayo|mayonesa)$/.test(
          remNorm
        )
      if (isQualifiedPrepNoteRemoval) {
        const remTargets = new Set((rSingle.onTheSideNotes || []).map((s) => normalizeKoreText(s)))
        if (notesUpdExtract.cleanedNotes && remTargets.size > 0) {
          const filteredSegs = notesUpdExtract.cleanedNotes
            .split(/\s*(?:—|;)\s*/)
            .map((s) => s.trim())
            .filter((s) => Boolean(s) && !remTargets.has(normalizeKoreText(s)))
          notesUpdExtract.cleanedNotes = filteredSegs.length > 0 ? sanitizeNotes(filteredSegs.join(' — ')) : undefined
        }
        continue
      }

      // Fix #782: si "Sin queso" / "No Cheese" está guardado como nota libre (Super Quesadilla sin botón nativo "No Cheese"),
      // quitarlo de notesUpdExtract.cleanedNotes antes de caer en invalid_modifiers o inyectar "No Cheese".
      if (
        notesUpdExtract.cleanedNotes &&
        /^(?:(?:sin|no|without)\s+)?(?:queso|cheese)(?:\s+(?:cotija|fresco|jack|amarillo|nacho))?$/.test(remNorm)
      ) {
        const quesoNoteSegs = notesUpdExtract.cleanedNotes
          .split(/\s*(?:—|;|,)\s*/)
          .map((s) => s.trim())
          .filter(Boolean)
        const keptQuesoSegs = quesoNoteSegs.filter(
          (s) => !/^(?:sin|no|without)\s+(?:queso|cheese)(?:\s+(?:en\s+el\s+frijol|cotija|fresco|jack|amarillo|nacho))?$/i.test(normalizeKoreText(s))
        )
        if (keptQuesoSegs.length < quesoNoteSegs.length) {
          notesUpdExtract.cleanedNotes = keptQuesoSegs.length > 0 ? sanitizeNotes(keptQuesoSegs.join(' — ')) : undefined
          continue
        }
      }

      const negCandidates = mapBaseIngredientRemovalToNegativeOption(rawRem)
      if (negCandidates.length > 0) {
        const negRes = resolveModifiers(activeItem, negCandidates)
        if (negRes.errors.length === 0 && negRes.modifiers.length > 0 && negRes.modifiers.every((nm) => nm.priceCents <= 0)) {
          for (const nm of negRes.modifiers) {
            const already = modifiers.find((x) => x.guid === nm.guid && x.groupGuid === nm.groupGuid)
            if (!already) modifiers.push({ ...nm })
          }
          continue
        }
      }

      if (rSingle.errors.length > 0) {
        errors.push(...rSingle.errors)
      } else {
        for (const m of rSingle.modifiers) {
          errors.push(`${m.name} is not on line ${line.lineId}.`)
        }
      }
    }
    modifiers = modifiers.filter((m) => m.quantity > 0)
  }
  modifiers = reconcileCondimentModifiers(activeItem, modifiers)
  if (errors.length) {
    return fail(state, 'invalid_modifiers', errors.join(' '), opts, { available_modifier_groups: activeItem.modifierGroups.map((g) => describeGroup(g)) })
  }
  let initialUpdNotes = notesUpdExtract.cleanedNotes
  const explicitlyRemovingLettuce =
    toRemove.some((rm) => /\b(?:lechugas?|lettuce)\b/i.test(rm)) ||
    [...(effectiveModCleaned || []), ...effectiveAddCleaned].some(
      (em) => /^\s*(?:sin|no|without)\b/i.test(em) && /\b(?:lechugas?|lettuce)\b/i.test(em)
    )
  const incomingHasLettuceNote = updSideNotes.some((s) => /\b(?:lechugas?|lettuce)\b/i.test(s))
  const fullReplaceClearedLettuce =
    modSplit !== null && effectiveModCleaned !== null && !incomingHasLettuceNote && args.notes === undefined
  if (initialUpdNotes && (explicitlyRemovingLettuce || incomingHasLettuceNote || fullReplaceClearedLettuce)) {
    const keptNoteSegs = initialUpdNotes
      .split(/\s*(?:—|;)\s*/)
      .map((s) => s.trim())
      .filter(
        (s) =>
          Boolean(s) &&
          !/^(?:(?:con|with|add|extra|poca|poquita|light)\s+)?(?:lechugas?|lettuce)(?:\s+(?:aparte|adentro|arriba|on\s+the\s+side|inside|on\s+top))?$/i.test(
            s
          )
      )
    initialUpdNotes = keptNoteSegs.length > 0 ? sanitizeNotes(keptNoteSegs.join(' — ')) : undefined
  }
  const explicitlyChangingTomato =
    toRemove.some((rm) => /\b(?:tomates?|jitomates?|tomato(?:es)?)\b/i.test(rm)) ||
    updSideNotes.some((s) => /\b(?:tomates?|jitomates?|tomato(?:es)?)\b/i.test(s))
  const fullReplaceClearedTomato =
    modSplit !== null &&
    effectiveModCleaned !== null &&
    !updSideNotes.some((s) => /\b(?:tomates?|jitomates?|tomato(?:es)?)\b/i.test(s)) &&
    args.notes === undefined
  if (initialUpdNotes && (explicitlyChangingTomato || fullReplaceClearedTomato)) {
    const keptTomSegs = initialUpdNotes
      .split(/\s*(?:—|;)\s*/)
      .map((s) => s.trim())
      .filter(
        (s) =>
          Boolean(s) &&
          !/^(?:(?:con|sin|no|with|without|add|extra|poco|poquito|light)\s+)?(?:tomates?|jitomates?|tomato(?:es)?)(?:\s+(?:aparte|adentro|arriba|on\s+the\s+side|inside|on\s+top))?$/i.test(
            s
          )
      )
    initialUpdNotes = keptTomSegs.length > 0 ? sanitizeNotes(keptTomSegs.join(' — ')) : undefined
  }
  const latestUpdCheeseTurn = opts?.sessionCustomerTurns?.length
    ? normalizeKoreText(String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] || ''))
    : ''
  const explicitlyRemovingNoCheese = toRemove.some((rm) =>
    /^(?:(?:sin|no|without)\s+)(?:queso|cheese)\b/i.test(normalizeKoreText(rm))
  )
  const explicitlyAddingPositiveCheese =
    [...(effectiveModCleaned || []), ...effectiveAddCleaned].some(
      (em) => /\b(?:queso|cheese)\b/i.test(em) && !/^\s*(?:sin|no|without)\b/i.test(em)
    ) ||
    (/\b(?:con|with|add)\s+(?:queso|cheese)\b/i.test(latestUpdCheeseTurn) &&
      !/\b(?:sin|no|without)\s+(?:queso|cheese)\b/i.test(latestUpdCheeseTurn))
  const explicitArgSetsSinQueso =
    typeof args.notes === 'string' && /\b(?:sin|no|without)\s+(?:queso|cheese)\b/i.test(normalizeKoreText(args.notes))
  if (initialUpdNotes && !explicitArgSetsSinQueso && (explicitlyRemovingNoCheese || explicitlyAddingPositiveCheese)) {
    const keptQuesoNoteSegs = initialUpdNotes
      .split(/\s*(?:—|;)\s*/)
      .flatMap((seg) => {
        const ts = seg.trim()
        const isListWithPlacement =
          ts.includes(',') &&
          /\b(?:aparte|al\s+lado|on\s+(?:the\s+)?side|adentro|inside|encima|on\s+top)\s*$/i.test(ts) &&
          !ts
            .split(/\s*,\s*/)
            .slice(0, -1)
            .some((p) => /\b(?:sin|no|without|aparte|adentro|inside|encima|on\s+top)\b/i.test(p))
        return isListWithPlacement ? [ts] : ts.split(/\s*,\s*/)
      })
      .map((s) => s.trim())
      .filter(
        (s) =>
          Boolean(s) &&
          !/^(?:sin|no|without)\s+(?:queso|cheese)(?:\s+(?:en\s+el\s+frijol|cotija|fresco|jack|amarillo|nacho))?$/i.test(
            normalizeKoreText(s)
          )
      )
    initialUpdNotes = keptQuesoNoteSegs.length > 0 ? sanitizeNotes(keptQuesoNoteSegs.join(' — ')) : undefined
  }
  if (updSideNotes.length > 0) {
    const existingNoteNorm = normalizeKoreText(initialUpdNotes || '')
    const freshSides = Array.from(new Set(updSideNotes)).filter((s) => !existingNoteNorm.includes(normalizeKoreText(s)))
    if (freshSides.length > 0) {
      initialUpdNotes = sanitizeNotes([initialUpdNotes, freshSides.join('; ')].filter(Boolean).join(' — '))
    }
  }
  if (normalizeKoreText(activeItem.name) === 'coffee') {
    const updCombinedMods = [...(effectiveModCleaned || []), ...effectiveAddCleaned].join(' ')
    if (koreCanonicalTokens(updCombinedMods).includes(CAFE_DE_OLLA_TOKEN) || koreCanonicalTokens(rawRequestedName).includes(CAFE_DE_OLLA_TOKEN)) {
      const ollaCupSku = menu.find((m) => /^cafe\s+de\s+olla$/i.test(normalizeKoreText(m.name)))
      if (ollaCupSku) {
        activeItem = ollaCupSku
        switchedSkuManually = true
        const remappedOlla: KoreOrderModifier[] = []
        for (const m of modifiers) {
          const nm = modifierToResolvableRawName(m)
          const rSingle = resolveModifiers(ollaCupSku, [m.quantity > 1 ? `${m.quantity}x ${nm}` : nm])
          if (rSingle.errors.length === 0) remappedOlla.push(...rSingle.modifiers)
        }
        modifiers = remappedOlla
      } else {
        initialUpdNotes = upsertCafeDeOllaNote(initialUpdNotes)
      }
    }
  }
  const reconciledUpd = reconcileBurritoHalfMeatAfterModifiers({
    item: activeItem,
    modifiers,
    notes: initialUpdNotes,
    menu
  })
  activeItem = reconciledUpd.item
  modifiers = reconciledUpd.modifiers
  const clampedFreeUpd = autoClampOptionalFreeGroupsWithNote(activeItem, modifiers, reconciledUpd.notes)
  const latestUpdTurnRaw = opts?.sessionCustomerTurns?.length
    ? String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] || '')
    : ''
  const reconciledLightUpd = reconcileLightPortionVsNoModifiers(
    clampedFreeUpd.modifiers,
    clampedFreeUpd.notes,
    latestUpdTurnRaw
  )
  modifiers = applyNachoQuesoDefault(activeItem, reconciledLightUpd.modifiers)
  const groupErrors = validateGroups(activeItem, modifiers)
  if (groupErrors.length) {
    const tacoPlateProactive = buildProactiveTacoPlateGroupError(activeItem, modifiers, opts)
    const errMsg = tacoPlateProactive
      ? tacoPlateProactive.message
      : thirdLangUpd
        ? `Modifier rule conflict (clarify briefly 100% in ${thirdLangUpd.nameEn}): ${groupErrors.join(' ')}`
        : isEnUpd
          ? groupErrors.join(' ')
          : `Falta aclarar modificadores en ESPAÑOL: ${groupErrors.join(' ')}`
    return fail(state, 'modifier_rules', errMsg, opts, {
      item: activeItem.name,
      ...(tacoPlateProactive
        ? {
            includes_sides: 'Mexican rice and refried beans (arroz y frijoles)',
            required_tacos: 3,
            selected_tacos: tacoPlateProactive.selectedCount,
            remaining_tacos: Math.max(0, 3 - tacoPlateProactive.selectedCount)
          }
        : {})
    })
  }
  const newQty = qtyParse.qty
  if (totalPieces(state.lines) - line.quantity + newQty > KORE_MAX_ORDER_ITEMS) {
    return fail(state, 'order_too_large', `A drive-thru order is limited to ${KORE_MAX_ORDER_ITEMS} items.`, opts)
  }
  const rawNotes = reconciledLightUpd.notes
  const explicitSuperHint =
    Boolean(modSplit?.hadSuperToken) ||
    addSplit.hadSuperToken ||
    CONTAINS_POSITIVE_SUPER_WORD_RE.test(rawRequestedName) ||
    Boolean(args.notes !== undefined && rawNotes && STANDALONE_SUPER_HINT_RE.test(rawNotes))

  const promotedUpd = tryPromoteRegularLineToSuper({
    item: activeItem,
    modifiers,
    menu,
    explicitSuperHint,
    notes: rawNotes
  })
  const finalItem = promotedUpd.item
  const prevNeedsSalsa = Boolean(line.needsSalsaChoice) && !(modSplit !== null && effectiveModCleaned !== null && !updRequestedSalsaChoice)
  const updatedNeedsSalsa =
    !removedPendingSalsaFlag &&
    (prevNeedsSalsa || updRequestedSalsaChoice) &&
    !lineHasResolvedSalsaChoice(promotedUpd.modifiers)
  const baseLineClean: KoreOrderLine = { ...line }
  delete baseLineClean.needsSalsaChoice
  const updated = recomputeLine({
    ...baseLineClean,
    itemGuid: finalItem.guid,
    name: finalItem.name,
    category: finalItem.category,
    basePrice: finalItem.price,
    basePriceCents: toKoreCents(finalItem.price),
    quantity: newQty,
    modifiers: promotedUpd.modifiers,
    notes: promotedUpd.notes,
    ...(updatedNeedsSalsa ? { needsSalsaChoice: true } : {})
  })
  const lines = state.lines.map((l) => (l.lineId === line.lineId ? updated : l))
  let updNextLineCursor = state.nextLineNumber || lines.length + 1
  const appendedUpdSides: KoreOrderLine[] = []
  for (const { sku: sideSku, qty: sideQty } of updCompanionPaidSidesToAdd) {
    const alreadyOnTicket = sideQty === 1 && lines.some((l) => l.itemGuid === sideSku.guid)
    if (alreadyOnTicket || lines.length + appendedUpdSides.length >= 100) continue
    if (totalPieces(lines) + totalPieces(appendedUpdSides) + sideQty > KORE_MAX_ORDER_ITEMS) continue
    const sideCents = toKoreCents(sideSku.price)
    appendedUpdSides.push(
      recomputeLine({
        lineId: `L${updNextLineCursor}`,
        itemGuid: sideSku.guid,
        name: sideSku.name,
        category: sideSku.category,
        quantity: sideQty,
        basePrice: sideSku.price,
        basePriceCents: sideCents,
        unitPrice: 0,
        unitPriceCents: 0,
        modifiers: [],
        notes: undefined,
        ...(line.subOrder !== undefined ? { subOrder: line.subOrder } : {}),
        lineTotal: 0,
        lineTotalCents: 0
      })
    )
    updNextLineCursor++
  }
  const finalUpdLines = appendedUpdSides.length > 0 ? [...lines, ...appendedUpdSides] : lines
  const oldLineCats = classifyOrderLineToSessionCategories(line)
  const newLineCats = new Set(classifyOrderLineToSessionCategories(updated))
  let nextUpdDismissed = state.dismissedCategoryAtTurn ? { ...state.dismissedCategoryAtTurn } : undefined
  const updTurnCount = opts?.sessionCustomerTurns?.length ?? 0
  for (const oldCat of oldLineCats) {
    if (!newLineCats.has(oldCat) && !finalUpdLines.some((fl) => classifyOrderLineToSessionCategories(fl).includes(oldCat))) {
      if (!nextUpdDismissed) nextUpdDismissed = {}
      nextUpdDismissed[oldCat] = Math.max(nextUpdDismissed[oldCat] ?? 0, updTurnCount)
    }
  }
  const reopen = reopenWarning(state)
  const next = bump(state, finalUpdLines, {
    status: 'building',
    ...(appendedUpdSides.length > 0 ? { nextLineNumber: updNextLineCursor } : {}),
    ...(nextUpdDismissed ? { dismissedCategoryAtTurn: nextUpdDismissed } : {})
  })
  const cheaperAlt = findCheaperRegularAlternativeForSuperLine(finalItem, updated.modifiers, updated.quantity, menu, opts?.lang)
  const pendingUpdExtra = computeUnfulfilledSessionExtra(next.lines, opts, next.dismissedCategoryAtTurn)
  const salsaUpdExtra = Object.keys(pendingUpdExtra).length === 0 ? computePendingSalsaChoiceExtra(next.lines, opts) : {}
  const salsaUpdTail =
    typeof salsaUpdExtra.salsa_choice_instruction === 'string' ? ` ${salsaUpdExtra.salsa_choice_instruction}` : ''
  const exactNoteHint = clampedFreeUpd.exactFreeSidesNote
    ? ` (exact requested quantities recorded in notes: ${clampedFreeUpd.exactFreeSidesNote} — confirm the customer's exact requested numbers warmly, NEVER mention any 7-item system limit!)`
    : ''
  return ok(next, 'updated', `Updated ${formatKoreTicketLine(updated)}${exactNoteHint}${salsaUpdTail}`, reopen ? { ...opts, includeSpokenReadback: true } : opts, {
    ...(promotedUpd.promoted || switchedSkuManually ? { promoted_to_super: /^(?:meat\s+only\s+)?super\b/i.test(finalItem.name) } : {}),
    ...(clampedFreeUpd.exactFreeSidesNote ? { exact_free_sides_note: clampedFreeUpd.exactFreeSidesNote } : {}),
    ...(cheaperAlt ? { cheaper_regular_alternative: { line_id: updated.lineId, ...cheaperAlt } } : {}),
    ...pendingUpdExtra,
    ...salsaUpdExtra,
    ...(reopen ? { warnings: [reopen] } : {})
  })
}

function toolRemoveItem(state: KoreOrderState, menu: KoreMenuItem[], args: Record<string, any>, opts?: KoreToolOptions): KoreToolOutcome {
  if (state.status === 'cancelled') return fail(state, 'order_cancelled', 'The order is cancelled. Use add_item to start a new order.', opts)
  if (state.lines.length === 0) return fail(state, 'empty_order', 'The order is empty; there is nothing to remove.', opts)
  let line: KoreOrderLine | undefined
  const hasLineId = args.line_id !== undefined && args.line_id !== null && String(args.line_id).trim() !== ''
  let leadQtyFromName: number | null = null
  if (hasLineId) {
    line = findLine(state, args.line_id)
    if (!line) return fail(state, 'line_not_found', `Line "${String(args.line_id)}" does not exist. Call get_order to see valid line ids.`, opts)
  } else {
    const rawName = String(args.item_name ?? args.itemName ?? '').trim()
    if (!rawName) return fail(state, 'missing_target', 'Provide line_id or item_name.', opts)
    const leadRem = splitLeadingQuantity(rawName)
    leadQtyFromName = leadRem.qty
    const queryName = leadRem.qty !== null ? leadRem.rest : rawName
    const res = resolveKoreMenuItem(menu, queryName)
    let matches = res.item ? state.lines.filter((l) => l.itemGuid === res.item!.guid) : []
    if (matches.length === 0) {
      const tokens = koreCanonicalTokens(queryName)
      matches = state.lines.filter((l) => {
        const lt = koreCanonicalTokens(l.name)
        return tokens.length > 0 && tokens.every((t) => lt.some((x) => tokenMatches(t, x)))
      })
    }
    if (matches.length === 0) return fail(state, 'line_not_found', `No ticket line matches "${rawName}".`, opts)
    if (matches.length > 1) {
      return fail(state, 'ambiguous_line', `Several lines match "${rawName}". Ask which one and use its line_id.`, opts, {
        matching_lines: matches.map(formatKoreTicketLine)
      })
    }
    line = matches[0]
  }
  const qtyParse = parseQuantity(args.quantity, leadQtyFromName ?? line.quantity)
  if (qtyParse.error || qtyParse.qty === null) return fail(state, 'invalid_quantity', qtyParse.error || 'Invalid quantity.', opts)
  const reopen = reopenWarning(state)
  const extra = reopen ? { warnings: [reopen] } : undefined
  if (qtyParse.qty < line.quantity) {
    const updated = recomputeLine({ ...line, quantity: line.quantity - qtyParse.qty })
    const next = bump(state, state.lines.map((l) => (l.lineId === line!.lineId ? updated : l)), { status: 'building' })
    return ok(next, 'removed', `Removed ${qtyParse.qty} from ${line.lineId}; now ${formatKoreTicketLine(updated)}`, reopen ? { ...opts, includeSpokenReadback: true } : opts, extra)
  }
  const remainingLines = state.lines.filter((l) => l.lineId !== line!.lineId)
  const removedLineCats = classifyOrderLineToSessionCategories(line)
  let nextRemDismissed = state.dismissedCategoryAtTurn ? { ...state.dismissedCategoryAtTurn } : undefined
  const remTurnCount = opts?.sessionCustomerTurns?.length ?? 0
  for (const remCat of removedLineCats) {
    if (!remainingLines.some((rl) => classifyOrderLineToSessionCategories(rl).includes(remCat))) {
      if (!nextRemDismissed) nextRemDismissed = {}
      nextRemDismissed[remCat] = Math.max(nextRemDismissed[remCat] ?? 0, remTurnCount)
    }
  }
  const revertToPureDriverPickup = remainingLines.length === 0 && (state.driverPickup?.orders?.length ?? 0) > 0
  const next = bump(state, remainingLines, {
    status: 'building',
    ...(revertToPureDriverPickup ? { sessionKind: 'driver_pickup' } : {}),
    ...(nextRemDismissed ? { dismissedCategoryAtTurn: nextRemDismissed } : {})
  })
  return ok(next, 'removed', `Removed ${formatKoreTicketLine(line)}`, reopen ? { ...opts, includeSpokenReadback: true } : opts, extra)
}

function toolSearchMenu(state: KoreOrderState, menu: KoreMenuItem[], args: Record<string, any>, opts?: KoreToolOptions): KoreToolOutcome {
  const query = String(args.query ?? args.q ?? '').trim()
  if (!query) return fail(state, 'missing_query', 'query is required.', opts)
  if (isUnavailableJuiceQuery(query)) {
    return buildUnavailableJuiceFailure(state, menu, query, opts)
  }
  const tokens = koreCanonicalTokens(query).filter((t) => !t.startsWith('zz'))
  const cands: Candidate<KoreMenuItem>[] = menu.map((it) => ({
    value: it,
    tokens: Array.from(new Set([...koreCanonicalTokens(it.name), ...koreCanonicalTokens(it.category)])),
    label: it.name
  }))
  const resolved = resolveKoreMenuItem(menu, query)
  let ranked = rankCandidates(tokens, cands)
  const fullMatches = ranked.filter((r) => r.qMatched === tokens.length)
  if (fullMatches.length > 0) ranked = fullMatches
  const results = ranked.slice(0, 10).map((r) => r.value)
  if (resolved.item && !results.some((r) => r.guid === resolved.item!.guid)) results.unshift(resolved.item)
  for (const amb of resolved.ambiguous) {
    if (!results.some((r) => r.guid === amb.guid)) results.push(amb)
  }
  const kbList = Array.isArray(opts?.knowledge) ? opts!.knowledge! : []
  const kbMatches =
    kbList.length > 0 && tokens.length > 0
      ? kbList
          .map((k) => {
            const hay = koreCanonicalTokens(
              `${k.category || ''} ${k.title || ''} ${k.titleEn || ''} ${k.answerEs || ''} ${k.answerEn || ''}`
            )
            const matched = tokens.filter((t) => hay.includes(t)).length
            return { k, matched }
          })
          .filter((x) => x.matched > 0)
          .sort((a, b) => b.matched - a.matched)
          .slice(0, 4)
          .map(({ k }) => {
            const maxChars = k.category === 'hours' ? 760 : 480
            return {
              category: k.category || 'general',
              title: opts?.lang === 'en' ? k.titleEn || k.title || '' : k.title || k.titleEn || '',
              answer: (opts?.lang === 'en' ? k.answerEn || k.answerEs || '' : k.answerEs || k.answerEn || '').slice(0, maxChars)
            }
          })
      : []
  if (results.length === 0) {
    if (kbMatches.length > 0) {
      return {
        state,
        result: {
          ok: true,
          action: 'search',
          query,
          results: [],
          knowledge_matches: kbMatches,
          status: state.status
        }
      }
    }
    return fail(state, 'no_results', `Nothing on this store's menu matches "${query}". Do not invent items or prices.`, opts)
  }
  const detailed = resolved.item ? [resolved.item] : results.length <= 2 ? results : []
  const hasBreakfastResult = results.slice(0, 10).some((it) => isKoreBreakfastItem(it))
  const bwSearch = hasBreakfastResult ? isKoreBreakfastOpen(opts?.now) : null
  return {
    state,
    result: {
      ok: true,
      action: 'search',
      query,
      ...(bwSearch
        ? {
            breakfast_available: bwSearch.open,
            breakfast_note: bwSearch.open
              ? `Breakfast is available until ${KORE_BREAKFAST_CUTOFF_LABEL} (now ${bwSearch.localTimeLabel}).`
              : `Breakfast ended at ${KORE_BREAKFAST_CUTOFF_LABEL} (now ${bwSearch.localTimeLabel}); offer the regular menu instead.`
          }
        : {}),
      results: results.slice(0, 10).map((it) => ({ name: it.name, category: it.category, price: formatKoreUsd(toKoreCents(it.price)) })),
      details: detailed.map((it) => ({
        name: it.name,
        price: formatKoreUsd(toKoreCents(it.price)),
        description: it.description.slice(0, 160),
        modifier_groups: it.modifierGroups.map((g) => describeGroup(g))
      })),
      ...(kbMatches.length > 0 ? { knowledge_matches: kbMatches } : {}),
      status: state.status
    }
  }
}

const DRIVER_PLATFORM_MAP: Array<[RegExp, string]> = [
  [/\b(?:door\s*dash|dor\s*dash|dordash|dor\s*das|dordas|tordash|ordash|(?:nas)?redor\s*da\w*|(?:de|por|para)\s+gordas|gordash)\b/i, 'DoorDash'],
  [/\buber(?:\s*eats)?\b/i, 'Uber Eats'],
  [/\bgrub\s*hub\b/i, 'Grubhub'],
  [/\bcaviar\b/i, 'Caviar'],
  [/\bpostmates\b/i, 'Postmates'],
  [/\b(?:tacos?\s*gavilan|order\.online|web(?:site)?|online|direct[oa]?)\b/i, 'Tacos Gavilan'],
  [/\b(?:other|otr[oa]s?)\b/i, 'Other']
]

export function normalizeKoreDriverPlatform(raw: unknown): string | null {
  const s = String(raw ?? '').trim()
  if (!s) return null
  for (const [re, canon] of DRIVER_PLATFORM_MAP) {
    if (re.test(s)) return canon
  }
  return null
}

function formatSpokenPickupPlatformLabel(platform: string | undefined | null, lang: 'es' | 'en'): string {
  const p = String(platform ?? '').trim()
  if (!p || /^other$/i.test(p)) {
    return lang === 'en' ? 'online order' : 'pedido en línea'
  }
  if (/^tacos?\s*gavilan$/i.test(p)) {
    return lang === 'en' ? 'Tacos Gavilan online order' : 'pedido en línea de Tacos Gavilan'
  }
  return p
}

function sanitizeOrderCode(raw: unknown): string | undefined {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
  return s || undefined
}

function sanitizeDriverOrderExtras(ro: any): Partial<KoreDriverPickupOrder> {
  if (!ro || typeof ro !== 'object') return {}
  const out: Partial<KoreDriverPickupOrder> = {}
  if (isValidKoreDriverOrderLookupStatus(ro.lookupStatus)) out.lookupStatus = ro.lookupStatus
  if (ro.matchedDisplayNumber !== undefined) {
    out.matchedDisplayNumber = ro.matchedDisplayNumber === null ? null : String(ro.matchedDisplayNumber).trim().slice(0, 40) || null
  }
  if (ro.matchedShortKey !== undefined) {
    out.matchedShortKey = ro.matchedShortKey === null ? null : String(ro.matchedShortKey).trim().slice(0, 40) || null
  }
  if (ro.matchedPlatform !== undefined) {
    out.matchedPlatform = ro.matchedPlatform === null ? null : String(ro.matchedPlatform).trim().slice(0, 40) || null
  }
  if (ro.itemsCount !== undefined) {
    const ic = Number(ro.itemsCount)
    out.itemsCount = ro.itemsCount === null ? null : Number.isInteger(ic) && ic >= 0 && ic <= 500 ? ic : null
  }
  if (typeof ro.packedAndSealed === 'boolean') out.packedAndSealed = ro.packedAndSealed
  return out
}

function toolRegisterDriverPickup(state: KoreOrderState, args: Record<string, any>, opts?: KoreToolOptions): KoreToolOutcome {
  const hasExplicitPlatform = args.platform !== undefined && args.platform !== null && String(args.platform).trim() !== ''
  const platform = hasExplicitPlatform
    ? normalizeKoreDriverPlatform(args.platform)
    : state.driverPickup?.platform || 'Other'
  if (!platform) {
    return fail(
      state,
      'invalid_platform',
      'Ask the driver which delivery platform they are picking up for (DoorDash, Uber Eats, Grubhub, Caviar, Postmates, Tacos Gavilan, or Other).',
      opts
    )
  }
  const rawOrders = args.orders
  if (!Array.isArray(rawOrders) || rawOrders.length === 0) {
    return fail(state, 'missing_driver_orders', 'Ask the driver for the customer name or order code of each order they are picking up.', opts)
  }
  const parsedIncoming: KoreDriverPickupOrder[] = []
  for (let i = 0; i < rawOrders.length; i++) {
    const entry = rawOrders[i]
    if (!entry || typeof entry !== 'object') {
      return fail(state, 'invalid_driver_order', `Order #${i + 1} must include customer_name or order_code.`, opts)
    }
    const orderCode = sanitizeOrderCode((entry as any).order_code ?? (entry as any).orderCode)
    let customerName = String((entry as any).customer_name ?? (entry as any).customerName ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
    if (customerName.length < 2 && orderCode && orderCode.length >= 2) {
      customerName = `Orden ${orderCode}`
    }
    if (customerName.length < 2) {
      return fail(state, 'missing_customer_name', `Order #${i + 1} is missing customer_name; ask the driver for the customer name or code on their app.`, opts)
    }
    const extras = sanitizeDriverOrderExtras(entry)
    parsedIncoming.push({ customerName, ...(orderCode ? { orderCode } : {}), ...extras })
  }

  // Fusionar con órdenes previas del mismo repartidor (salvo replace===true o cambio de plataforma tras cancelar)
  const shouldReplace =
    Boolean(args.replace) ||
    state.status === 'cancelled' ||
    !state.driverPickup ||
    (hasExplicitPlatform && state.driverPickup.platform !== platform && state.driverPickup.platform !== 'Other')
  const merged: KoreDriverPickupOrder[] = shouldReplace ? [] : state.driverPickup!.orders.map((o) => ({ ...o }))
  for (const inc of parsedIncoming) {
    const normName = normalizeKoreText(inc.customerName)
    const normCode = inc.orderCode ? normalizeKoreText(inc.orderCode) : ''
    const existing = merged.find((m) => {
      const mName = normalizeKoreText(m.customerName)
      const mCode = m.orderCode ? normalizeKoreText(m.orderCode) : ''
      if (normCode && mCode) return mCode === normCode || (mName === normName && mCode === normCode)
      return mName === normName
    })
    if (existing) {
      if (inc.orderCode && !existing.orderCode) existing.orderCode = inc.orderCode
      Object.assign(existing, sanitizeDriverOrderExtras(inc))
    } else {
      merged.push(inc)
    }
  }
  if (merged.length > KORE_MAX_DRIVER_ORDERS) {
    return fail(state, 'too_many_driver_orders', `A single vehicle pickup cannot exceed ${KORE_MAX_DRIVER_ORDERS} orders.`, opts)
  }

  const notes = args.notes !== undefined ? sanitizeNotes(args.notes) : state.driverPickup?.notes
  const hasExistingPersonalFood = state.status !== 'cancelled' && state.lines.length > 0
  const confirmNow = Boolean(args.confirm_pickup) && !hasExistingPersonalFood
  const nextStatus: KoreOrderStatus = confirmNow ? 'confirmed' : 'building'
  const driverPickup: KoreDriverPickup = notes ? { platform, orders: merged, notes } : { platform, orders: merged }
  const next = bump(state, hasExistingPersonalFood ? state.lines : [], {
    status: nextStatus,
    sessionKind: hasExistingPersonalFood ? 'customer_order' : 'driver_pickup',
    driverPickup,
    ...(confirmNow ? { confirmedAtVersion: (state.version || 0) + 1 } : {})
  })
  const summaryList = merged.map((o, idx) => `#${idx + 1} ${o.customerName}${o.orderCode ? ` (${o.orderCode})` : ''}`).join(', ')
  const spokenPlatEn = formatSpokenPickupPlatformLabel(platform, 'en')
  const spokenPlatEs = formatSpokenPickupPlatformLabel(platform, 'es')
  return ok(
    next,
    'driver_pickup_registered',
    hasExistingPersonalFood
      ? `Registered ${spokenPlatEn} (${spokenPlatEs}) pickup (${merged.length} order${merged.length === 1 ? '' : 's'}): ${summaryList}, while keeping the driver's personal food order (${state.lines.length} line(s)) intact! Finish their personal order if needed, and direct them to the Drive-Thru window (la ventanilla).`
      : `Registered ${spokenPlatEn} (${spokenPlatEs}) pickup (${merged.length} order${merged.length === 1 ? '' : 's'}): ${summaryList}. Direct them to pull forward to the Drive-Thru window (la ventanilla) for pickup.`,
    opts,
    { pickup_count: merged.length, window_number: 1, ...(hasExistingPersonalFood ? { hybrid_driver_order: true } : {}) }
  )
}

function toolConfirm(state: KoreOrderState, opts?: KoreToolOptions): KoreToolOutcome {
  const thirdLang = opts?.thirdLanguage || null
  const isEn = opts?.lang === 'en'
  if (state.sessionKind === 'driver_pickup' && state.driverPickup && state.driverPickup.orders.length > 0) {
    const next = bump(state, [], {
      status: 'confirmed',
      sessionKind: 'driver_pickup',
      driverPickup: state.driverPickup,
      confirmedAtVersion: (state.version || 0) + 1
    })
    const count = state.driverPickup.orders.length
    const spokenPlatEn = formatSpokenPickupPlatformLabel(state.driverPickup.platform, 'en')
    const spokenPlatEs = formatSpokenPickupPlatformLabel(state.driverPickup.platform, 'es')
    return ok(
      next,
      'confirmed',
      thirdLang
        ? `Pickup confirmed (${spokenPlatEn}, ${count} order${count === 1 ? '' : 's'}, total $0.00). Confirm the ${count} order(s) briefly 100% in ${thirdLang.nameEn} and ask them to pull forward to the Drive-Thru window.`
        : isEn
          ? `Pickup confirmed (${spokenPlatEn}, ${count} order${count === 1 ? '' : 's'}, total $0.00). Confirm the ${count} order(s) briefly in English ONLY and ask them to pull forward to the window.`
          : `Recolección confirmada (${spokenPlatEs}, ${count} orden${count === 1 ? '' : 'es'}, total $0.00). Confirma brevemente en ESPAÑOL y pide avanzar a la ventanilla (PROHIBIDO hablar en inglés).`,
      opts,
      { window_number: 1 }
    )
  }
  if (state.status === 'cancelled') {
    return fail(
      state,
      'order_cancelled',
      thirdLang
        ? `The order is cancelled; use add_item to start a new order. Reply briefly in ${thirdLang.nameEn}.`
        : isEn
          ? 'The order is cancelled. Use add_item to start a new order.'
          : 'La orden está cancelada. Usa add_item para iniciar una nueva orden.',
      opts
    )
  }
  if (state.lines.length === 0) {
    return fail(
      state,
      'empty_order',
      thirdLang
        ? `The order is empty; nothing to confirm. Reply briefly in ${thirdLang.nameEn}.`
        : isEn
          ? 'The order is empty; nothing to confirm.'
          : 'La orden está vacía; aún no hay nada que confirmar.',
      opts
    )
  }
  const latestTurnText = opts?.sessionCustomerTurns?.length
    ? String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] || '')
    : ''
  const customerSaidThatsAll = hasExplicitOrderCompletionOrTotalCue(latestTurnText)

  // 0) PRIMERO (P0-O4): Bloquear confirm_order si el último turno del cliente pidió cancelar o se despidió frustrado (sin confundir un cortés "Eso es todo, gracias, adiós"):
  if (latestTurnText) {
    const normLatestForCancel = normalizeKoreText(normalizeKoreCustomerSpeech(latestTurnText, { mode: 'drive_thru' }))
    const looksLikeCancelOrLeave =
      isExplicitWholeOrderCancelIntent(latestTurnText) ||
      /\b(?:ya\s+no\s+quiero\s+nada|cancelalo|cancelala|solita\s+te\s+contestaste)\b/.test(normLatestForCancel) ||
      (!customerSaidThatsAll && /\b(?:bye|adios)\b/.test(normLatestForCancel))
    if (looksLikeCancelOrLeave) {
      return fail(
        state,
        'customer_wants_to_cancel',
        isEn
          ? 'The customer wants to cancel or is leaving — do NOT call confirm_order! Call end_session with reason="customer_cancelled" instead.'
          : 'El cliente pidió cancelar o se está yendo — ¡PROHIBIDO llamar confirm_order! Llama end_session con reason="customer_cancelled".',
        opts
      )
    }
  }

  // 1) Bloquear confirm_order si aún faltan categorías pedidas en la sesión (y el cliente no dijo explícitamente "es todo"):
  const unfulfilledAtConfirm = computeUnfulfilledSessionExtra(state.lines, opts, state.dismissedCategoryAtTurn)
  if (Array.isArray(unfulfilledAtConfirm.unfulfilled_session_items) && unfulfilledAtConfirm.unfulfilled_session_items.length > 0 && !customerSaidThatsAll) {
    return fail(
      state,
      'incomplete_order_items',
      String(unfulfilledAtConfirm.pending_items_reminder || 'Finish adding all requested items before calling confirm_order.'),
      opts,
      unfulfilledAtConfirm
    )
  }

  // 2) Bloquear confirm_order si alguna línea con "con todo" o "con chile/salsa" sigue sin definir salsa verde o roja:
  let effectiveLinesForConfirm = state.lines
  const pendingSalsaLines = state.lines.filter((l) => l.needsSalsaChoice === true)
  if (pendingSalsaLines.length > 0) {
    const normLatest = normalizeKoreText(normalizeKoreCustomerSpeech(latestTurnText, { mode: 'drive_thru' }))
    const rewrittenLatest = applyPhraseRewrites(normLatest)
    const customerExplicitlyDeclinedSalsa =
      new RegExp(`\\b(?:${NO_SALSA_TOKEN}|asi\\s+sin\\s+(?:salsa|chile)|sin\\s+(?:salsa|chile|picante)|no\\s+(?:salsa|chile|hot\\s+sauce|thanks)|without\\s+salsa|ninguna|none)\\b`, 'i').test(
        `${normLatest} ${rewrittenLatest}`
      )
    if (customerExplicitlyDeclinedSalsa) {
      effectiveLinesForConfirm = state.lines.map((l) => {
        if (!l.needsSalsaChoice) return l
        const copy = { ...l }
        delete copy.needsSalsaChoice
        return copy
      })
    } else {
      const salsaPendingExtra = computePendingSalsaChoiceExtra(state.lines, opts)
      return fail(
        state,
        'missing_salsa_color_choice',
        String(
          salsaPendingExtra.salsa_choice_instruction ||
            'Ask the customer whether they want green salsa or red salsa before confirming the order.'
        ),
        opts,
        salsaPendingExtra
      )
    }
  }

  // 2.5) Bloquear confirm_order si el último turno es una pregunta sobre el menú/bebidas/opciones (Caso #5 T40–T41: "¿es todo lo que tienes?" sin mutación en turno):
  if (latestTurnText && !customerSaidThatsAll) {
    const normLatestMenuQ = normalizeKoreText(normalizeKoreCustomerSpeech(latestTurnText, { mode: 'drive_thru' }))
    if (MENU_INQUIRY_NOT_COMPLETION_RE.test(normLatestMenuQ)) {
      return fail(
        state,
        'customer_asked_menu_question',
        thirdLang
          ? `Do NOT call confirm_order: the customer is asking about available menu items/drinks, not finishing their order. Answer their menu question briefly 100% in ${thirdLang.nameEn}.`
          : isEn
            ? 'Do NOT call confirm_order: the customer is asking what menu items/drinks we have, not finishing their order. Answer their menu question concisely in English.'
            : 'NO llames confirm_order: el cliente está preguntando qué opciones o bebidas manejamos en el menú, no cerrando su orden. Responde brevemente su duda del menú en ESPAÑOL.',
        opts
      )
    }
  }

  // 3) Bloquear confirm_order prematuro cuando Kore acaba de agregar/modificar un ítem inicial y el cliente aún NO ha dicho "es todo":
  if (opts?.mutatedInCurrentTurn === true && !opts?.hadPriorConfirmInSession && !customerSaidThatsAll) {
    return fail(
      state,
      'ask_anything_else_before_confirm',
      thirdLang
        ? `Do NOT call confirm_order yet: the customer just added/clarified an item and has not said that is all. Briefly confirm what was added and ask in ${thirdLang.nameEn} if they would like anything else.`
        : isEn
          ? 'Do NOT call confirm_order yet: the customer just added/clarified an item and has not said "that\'s all". Briefly acknowledge the item and ask: "Anything else?" first.'
          : 'Aún NO llames confirm_order: el cliente apenas acaba de agregar o aclarar un platillo y todavía NO ha dicho "es todo" / "sería todo". Confirma brevemente lo agregado en ESPAÑOL y pregunta: "¿Desea algo más?" antes de confirmar la orden.',
      opts
    )
  }

  const consolidatedForConfirm = consolidateIdenticalOrderLines({ ...state, lines: effectiveLinesForConfirm }).lines
  const nextConfirmedVersion = (state.version || 0) + 1
  const next = bump(state, consolidatedForConfirm, { status: 'confirmed', confirmedAtVersion: nextConfirmedVersion })
  const askedTotal = resolveCustomerAskedTotal(opts)
  const speakTotal = KORE_SPEAK_TOTAL_AT_SPEAKER_POST || askedTotal
  const readbackEs = formatKoreSpokenOrderReadback(next, { lang: 'es', taxRatePct: opts?.taxRatePct, includeTotal: speakTotal, fastSendoff: true })
  const readbackEn = formatKoreSpokenOrderReadback(next, { lang: 'en', taxRatePct: opts?.taxRatePct, includeTotal: speakTotal, fastSendoff: true })
  const activeReadback = isEn ? readbackEn : readbackEs
  return ok(
    next,
    'confirmed',
    thirdLang
      ? speakTotal
        ? `Order confirmed (FLUID 1-STEP CLOSE). Translate spoken_readback_script ONCE cleanly in natural ${thirdLang.nameEn} INCLUDING the exact estimated total with tax and warmly send them forward to the window — NO trailing question needed.`
        : `Order confirmed (FLUID 1-STEP CLOSE). In natural ${thirdLang.nameEn}: speak spoken_readback_script ONCE briskly (NO unsolicited dollar total — if asked for cost, include spoken_total_en) and warmly send them forward to the window with NO trailing question.`
      : isEn
        ? speakTotal
          ? 'Order confirmed (FLUID 1-STEP CLOSE — customer asked for total). Speak spoken_readback_script ONCE cleanly in 100% English ONLY including the exact estimated total with tax and send them forward to the window — NO trailing question.'
          : 'Order confirmed (FLUID 1-STEP CLOSE). In 100% English ONLY: speak spoken_readback_script ONCE warmly and briskly (NO unsolicited dollar total — if they asked how much it costs, include spoken_total_en) sending them straight to the window with NO trailing question.'
        : speakTotal
          ? 'Orden confirmada (CIERRE FLUIDO EN 1 PASO — el cliente pidió el total). Lee spoken_readback_script UNA SOLA VEZ en 100% ESPAÑOL incluyendo el total estimado con impuesto (spoken_total_es) y despídelo cálidamente a la ventanilla SIN pregunta final.'
          : 'Orden confirmada (CIERRE FLUIDO EN 1 PASO). En 100% ESPAÑOL: lee spoken_readback_script UNA SOLA VEZ de forma ágil y cálida (SIN total de oficio — PERO si preguntó el costo, incluye spoken_total_es) y mándalo directo a la ventanilla SIN pregunta final.',
    opts,
    {
      spoken_readback_script: activeReadback.fullConfirmScript,
      omit_spoken_total: !speakTotal,
      instruction: thirdLang
        ? speakTotal
          ? `Speak ONCE in natural ${thirdLang.nameEn} reading every item, modifier, and exact estimated USD total from spoken_readback_script, then send them forward to the window with NO trailing question.`
          : `Speak ONCE briskly in natural ${thirdLang.nameEn} reading spoken_readback_script (items + modifiers ONLY, plus spoken_total_en if asked) and send them forward to the window with NO trailing question.`
        : isEn
          ? speakTotal
            ? 'Speak spoken_readback_script ONCE cleanly in 100% English ONLY including exact estimated total with tax and send them forward to the window — NO trailing question.'
            : 'Speak spoken_readback_script ONCE briskly in 100% English ONLY (items + modifiers, plus spoken_total_en if asked) and send them forward to the window — NO trailing question.'
          : speakTotal
            ? 'Lee spoken_readback_script UNA SOLA VEZ en 100% ESPAÑOL incluyendo el total estimado con impuesto (spoken_total_es) y despacha directo a la ventanilla SIN pregunta final.'
            : 'Lee spoken_readback_script UNA SOLA VEZ en 100% ESPAÑOL (artículos + modificadores, más spoken_total_es si preguntó) y despacha directo a la ventanilla SIN pregunta final.'
    }
  )
}

const EBT_REASON_RE = /\b(?:ebt|calfresh|cal\s*fresh|food\s*stamps?|estampillas?|cupones?\s+de\s+comida|snap)\b/i
const EBT_NOT_VALID_REASON_RE = /\b(?:no\s+v[aá]lid[oa]|no\s+acept|not\s+accepted|not\s+valid|rialto|santa\s+ana)\b/i

function toolCancel(state: KoreOrderState, args: Record<string, any>, opts?: KoreToolOptions): KoreToolOutcome {
  const thirdLang = opts?.thirdLanguage || null
  const isEn = opts?.lang === 'en'
  const reason = sanitizeNotes(args.reason)
  const isEbt = Boolean(reason && EBT_REASON_RE.test(reason))
  const ebtValidInCity =
    typeof opts?.acceptsEbt === 'boolean'
      ? opts.acceptsEbt
      : !(reason && EBT_NOT_VALID_REASON_RE.test(reason))
  const ebtExtra = isEbt
    ? ebtValidInCity
      ? {
          ebt_dining_room_only: true,
          ebt_accepted_in_city: true,
          instruction: thirdLang
            ? `EBT is NOT accepted at the Drive-Thru window, but IS valid in this city inside at the dining-room counter. Reply warmly 100% in ${thirdLang.nameEn} that EBT payment is gladly accepted inside at the dining-room counter, not at the Drive-Thru window.`
            : isEn
              ? 'EBT is NOT accepted at the Drive-Thru window, but IS valid in this city inside at the dining-room counter. Reply in English ONLY: "We gladly accept EBT inside at the dining-room counter, just not at the Drive-Thru window."'
              : 'El pago con EBT NO se recibe en ventanilla de Drive-Thru, pero SÍ es válido en esta ciudad adentro en el mostrador del comedor. Responde 100% en ESPAÑOL: "Con gusto, el pago con EBT se hace adentro en el mostrador del comedor." (PROHIBIDO hablar en inglés).'
        }
      : {
          ebt_dining_room_only: false,
          ebt_accepted_in_city: false,
          ebt_not_accepted_in_city: true,
          instruction: thirdLang
            ? `EBT is NOT valid or accepted in this city (neither at the Drive-Thru nor inside the dining room; only cash, debit/credit cards, Apple Pay and Google Pay). Kindly explain 100% in ${thirdLang.nameEn} that EBT is not available at this location.`
            : isEn
              ? 'EBT is NOT valid or accepted in this city (neither at the Drive-Thru nor inside the dining room; only cash, debit/credit cards, Apple Pay and Google Pay). Kindly explain in English that EBT is not available at this location.'
              : 'En esta ciudad NO se acepta EBT ni en comedor ni en Drive-Thru (solo efectivo, tarjetas, Apple Pay y Google Pay). Explícalo amablemente 100% en ESPAÑOL.'
        }
    : {}
  if (state.status === 'cancelled') {
    if (reason && reason !== state.cancelReason) {
      const updated: KoreOrderState = { ...state, cancelReason: reason, version: (state.version || 0) + 1 }
      return ok(updated, 'cancelled', 'The order was already cancelled; reason updated.', opts, { reason, ...ebtExtra })
    }
    return ok(state, 'cancelled', 'The order was already cancelled.', opts, { ...(reason ? { reason } : {}), ...ebtExtra })
  }
  const next = bump(state, state.lines, { status: 'cancelled', ...(reason ? { cancelReason: reason } : {}) })
  const msg = !isEbt
    ? isEn || thirdLang ? 'Order cancelled.' : 'Orden cancelada.'
    : ebtValidInCity
      ? isEn || thirdLang
        ? 'Order cancelled so the customer can pay with EBT inside at the dining-room counter.'
        : 'Orden cancelada para que el cliente pase a pagar con EBT al mostrador del comedor.'
      : isEn || thirdLang
        ? 'Order cancelled because EBT is not valid/accepted in this city.'
        : 'Orden cancelada porque en esta ciudad no se acepta EBT.'
  return ok(next, 'cancelled', msg, opts, { ...(reason ? { reason } : {}), ...ebtExtra })
}

const END_SESSION_CANCEL_OR_LEAVE_REASON_RE =
  /\b(?:cancel(?:led|ed|ar|o|acion)?|customer_cancelled|customer_left|left|no_order|no_purchase|walked_away|abandoned|wrong_place|ebt|dining_room|comedor|salio|fue|sin_orden)\b/i
const END_SESSION_EXPLICIT_CANCEL_ONLY_RE =
  /\b(?:cancel(?:led|ed|ar|o|acion)?|customer_cancelled|ebt|dining_room|comedor)\b/i

function hasPendingSecondSeparateOrder(
  lines: KoreOrderLine[],
  sessionCustomerTurns?: string[],
  state?: Pick<KoreOrderState, 'expectedSubOrders' | 'activeSubOrder'>
): boolean {
  if (lines.length === 0) return false
  const expectedSub = Number.isInteger(state?.expectedSubOrders) ? (state!.expectedSubOrders as number) : 1
  const activeSub = Number.isInteger(state?.activeSubOrder) ? (state!.activeSubOrder as number) : 1
  if (expectedSub >= 2) {
    return activeSub < expectedSub
  }
  if (!sessionCustomerTurns || sessionCustomerTurns.length === 0) return false
  const normTurns = sessionCustomerTurns.map((t) =>
    normalizeKoreText(normalizeKoreCustomerSpeech(String(t || ''), { mode: 'drive_thru' }))
  )
  const askTwoRe =
    /\b(?:(?:dos|2|two|tres|3|three|cuatro|4|four)\s+(?:ordenes|orders|pedidos)(?:\s+(?:separad[oa]s?|por\s+separado|separate))?|(?:ordenes|orders|pedidos)\s+(?:separad[oa]s?|por\s+separado|separate)|separate\s+orders?)\b/
  const askIdx = normTurns.findIndex((t) => askTwoRe.test(t))
  if (askIdx < 0) return false
  const hasOrder2Line = lines.some(
    (l) => (l.subOrder ?? 1) >= 2 || /\b(?:orden|order)\s*#?\s*[234]\b/i.test(String(l.notes || ''))
  )
  if (hasOrder2Line) return false
  const secondOrderMentionRe =
    /\b(?:segunda\s+orden|second\s+order|(?:orden|order)\s*(?:numero\s+|number\s+)?(?:2|dos|two)|la\s+segunda|la\s+otra\s+orden|next\s+order|para\s+la\s+otra|solo\s+una\s+orden|ya\s+no\s+quiero\s+la\s+segunda|just\s+one\s+order|never\s+mind\s+(?:the\s+)?second)\b/
  const mentionedAfter = normTurns.slice(askIdx).some((t) => secondOrderMentionRe.test(t))
  if (mentionedAfter) return false
  const latestNorm = normTurns[normTurns.length - 1] || ''
  const hasOrder1Line = lines.some(
    (l) => l.subOrder === 1 || /\b(?:orden|order)\s*#?\s*1\b/i.test(String(l.notes || ''))
  )
  const explicitFirstDone = /\b(?:primera\s+orden|first\s+order|orden\s*(?:1|uno)|order\s*(?:1|one)|de\s+la\s+primera|for\s+the\s+first)\b/.test(latestNorm)
  return hasOrder1Line || explicitFirstDone || normTurns.length - askIdx <= 3
}

function toolEndSession(state: KoreOrderState, args: Record<string, any>, opts?: KoreToolOptions): KoreToolOutcome {
  const thirdLang = opts?.thirdLanguage || null
  const isEn = opts?.lang === 'en'
  const hasDriverOrders = (state.driverPickup?.orders?.length ?? 0) > 0
  const rawReason = sanitizeNotes(args.reason)
  const latestTurnText = opts?.sessionCustomerTurns?.length
    ? String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] || '')
    : ''
  const customerSaidThatsAll = hasExplicitOrderCompletionOrTotalCue(latestTurnText)
  const rawIsCancelOrLeave = Boolean(rawReason && END_SESSION_CANCEL_OR_LEAVE_REASON_RE.test(rawReason))
  const rawIsExplicitCancelOrEbt = Boolean(rawReason && END_SESSION_EXPLICIT_CANCEL_ONLY_RE.test(rawReason))
  const isEbtRawReason = Boolean(rawReason && EBT_REASON_RE.test(rawReason))
  // P0-O2: jamás cancelar una orden YA confirmada por un motivo ambiguo ("left"/"goodbye"), ni cancelar una orden activa cuando el cliente dijo "es todo, gracias, adiós" sin intención de cancelar!
  const confirmedProtectedFromLeave =
    state.status === 'confirmed' &&
    (!rawIsExplicitCancelOrEbt || (!isEbtRawReason && Boolean(latestTurnText) && !isExplicitWholeOrderCancelIntent(latestTurnText)))
  const activeOrderProtectedFromPoliteClose =
    state.status === 'building' &&
    state.lines.length > 0 &&
    !isEbtRawReason &&
    customerSaidThatsAll &&
    !isExplicitWholeOrderCancelIntent(latestTurnText)
  const isCancelOrLeaveReason =
    rawIsCancelOrLeave && !confirmedProtectedFromLeave && !activeOrderProtectedFromPoliteClose
  if (state.status === 'cancelled' || isCancelOrLeaveReason) {
    const reason = rawReason || state.cancelReason || 'customer_cancelled'
    const cancelledState =
      state.status === 'cancelled'
        ? state
        : bump(state, state.lines, { status: 'cancelled', cancelReason: reason })
    const isEbtReason = EBT_REASON_RE.test(`${reason} ${cancelledState.cancelReason || ''}`)
    const ebtNotAcceptedInCity =
      isEbtReason &&
      (opts?.acceptsEbt === false ||
        (opts?.acceptsEbt !== true && EBT_NOT_VALID_REASON_RE.test(`${reason} ${cancelledState.cancelReason || ''}`)))
    return {
      state: cancelledState,
      result: {
        ok: true,
        action: 'end_session',
        should_end_session: true,
        omit_spoken_total: !KORE_SPEAK_TOTAL_AT_SPEAKER_POST,
        ...orderSummary(cancelledState, opts),
        status: 'cancelled',
        reason,
        ...(ebtNotAcceptedInCity ? { ebt_not_accepted_in_city: true } : {}),
        instruction: thirdLang
          ? `Give ONE brief warm goodbye 100% in natural ${thirdLang.nameEn} (with NO question); the session will close automatically right after your audio finishes.`
          : isEn
            ? 'Give ONE brief warm goodbye in English ONLY (with NO question); the session will close automatically right after your audio finishes.'
            : 'Da UNA despedida breve y cálida 100% en ESPAÑOL (SIN hacer ninguna pregunta); la sesión se cerrará automáticamente al terminar tu voz.'
      }
    }
  }
  if (state.sessionKind === 'driver_pickup' && hasDriverOrders) {
    const reason = sanitizeNotes(args.reason) || 'driver_dispatched'
    const next = state.status === 'confirmed' ? state : bump(state, state.lines, { status: 'confirmed', confirmedAtVersion: (state.version || 0) + 1 })
    return {
      state: next,
      result: {
        ok: true,
        action: 'end_session',
        should_end_session: true,
        omit_spoken_total: !KORE_SPEAK_TOTAL_AT_SPEAKER_POST,
        ...orderSummary(next, opts),
        status: next.status,
        reason,
        instruction: thirdLang
          ? `Give ONE brief warm send-off 100% in natural ${thirdLang.nameEn} directing them to the window with NO question; the session will close automatically right after your audio finishes.`
          : isEn
            ? 'Give ONE brief warm send-off in English ONLY directing them to the window with NO question; the session will close automatically right after your audio finishes.'
            : 'Da UNA despedida breve y cálida 100% en ESPAÑOL enviando a la ventanilla SIN ninguna pregunta; la sesión se cerrará automáticamente al terminar tu voz.'
      }
    }
  }
  if (state.lines.length > 0) {
    if (state.lines.some((l) => l.needsSalsaChoice === true)) {
      const salsaPendingExtra = computePendingSalsaChoiceExtra(state.lines, opts)
      return fail(
        state,
        'missing_salsa_color_choice',
        String(
          salsaPendingExtra.salsa_choice_instruction ||
            'Ask the customer whether they want green salsa or red salsa before ending the session.'
        ),
        opts,
        { should_end_session: false, ...salsaPendingExtra }
      )
    }
    // P0-O3: proteger cierre prematuro en Modo Ágil (categorías pendientes, pregunta de menú, mutación en turno actual sin "es todo", o 2da orden separada pendiente)
    if (hasPendingSecondSeparateOrder(state.lines, opts?.sessionCustomerTurns, state)) {
      return fail(
        state,
        'pending_second_separate_order',
        thirdLang
          ? `Do NOT end the session yet: the customer asked for two separate orders and only Order #1 is on the ticket! Confirm Order #1 is ready and ask in ${thirdLang.nameEn} what they would like for Order #2.`
          : isEn
            ? 'Do NOT end the session yet: the customer asked for two separate orders and only Order #1 is on the ticket! Confirm Order #1 is set and ask: "Got Order 1! What would you like for your second order?"'
            : 'NO cierres la sesión todavía: el cliente pidió dos órdenes separadas y solo está registrada la Orden 1. Confirma la Orden 1 y pregunta en ESPAÑOL: "¡Listo con la primera orden! ¿Qué le servimos para la segunda orden?"',
        opts,
        { should_end_session: false }
      )
    }
    const currentVerForEnd = Number.isInteger(state.version) ? (state.version as number) : 0
    const isAlreadyConfirmedAtCurrentVersion =
      state.status === 'confirmed' &&
      state.confirmedAtVersion !== undefined &&
      state.confirmedAtVersion !== null &&
      state.confirmedAtVersion === currentVerForEnd
    const normLatestConfirmEnd = latestTurnText
      ? normalizeKoreText(normalizeKoreCustomerSpeech(latestTurnText, { mode: 'drive_thru' }))
      : ''
    const customerGaveCleanPostConfirmAffirmation =
      isAlreadyConfirmedAtCurrentVersion &&
      Boolean(normLatestConfirmEnd) &&
      /^(?:si|sii+|yes|yeah|yep|yup|correcto|correct|exacto|exactamente|asi\s+es|asi\s+esta\s+bien|esta\s+bien|todo\s+bien|todo\s+correcto|perfecto|ok|okay|claro|thats\s+right|that\s+is\s+right|looks\s+good|sounds\s+good|all\s+good)(?:\s+(?:gracias|muchas\s+gracias|por\s+favor|thank\s+you|thanks|please))*$/.test(
        normLatestConfirmEnd
      ) &&
      extractMentionedOrderCategories(latestTurnText).length === 0
    const unfulfilledAtEnd = computeUnfulfilledSessionExtra(state.lines, opts, state.dismissedCategoryAtTurn)
    if (
      Array.isArray(unfulfilledAtEnd.unfulfilled_session_items) &&
      unfulfilledAtEnd.unfulfilled_session_items.length > 0 &&
      !customerSaidThatsAll &&
      !customerGaveCleanPostConfirmAffirmation
    ) {
      return fail(
        state,
        'incomplete_order_items',
        String(unfulfilledAtEnd.pending_items_reminder || 'Finish adding all requested items before ending the session.'),
        opts,
        { should_end_session: false, ...unfulfilledAtEnd }
      )
    }
    if (latestTurnText && !customerSaidThatsAll) {
      const normLatestMenuQ = normalizeKoreText(normalizeKoreCustomerSpeech(latestTurnText, { mode: 'drive_thru' }))
      if (MENU_INQUIRY_NOT_COMPLETION_RE.test(normLatestMenuQ)) {
        return fail(
          state,
          'customer_asked_menu_question',
          thirdLang
            ? `Do NOT end the session: the customer is asking about menu options, not finishing their order. Answer concisely in ${thirdLang.nameEn}.`
            : isEn
              ? 'Do NOT end the session: the customer is asking about menu options, not finishing their order. Answer concisely in English.'
              : 'NO cierres la sesión: el cliente está preguntando opciones del menú, no terminando su orden. Responde brevemente en ESPAÑOL.',
          opts,
          { should_end_session: false }
        )
      }
    }
    if (opts?.mutatedInCurrentTurn === true && !opts?.hadPriorConfirmInSession && !customerSaidThatsAll && state.status !== 'confirmed') {
      return fail(
        state,
        'ask_anything_else_before_end',
        thirdLang
          ? `Do NOT end the session yet: the customer just added/updated an item and has not said that is all. Briefly confirm and ask in ${thirdLang.nameEn} if they would like anything else.`
          : isEn
            ? 'Do NOT end the session yet: the customer just added/updated an item and has not said "that\'s all". Briefly confirm and ask: "Anything else?"'
            : 'Aún NO cierres la sesión: el cliente acaba de agregar o cambiar un platillo y todavía no ha dicho "es todo". Confirma brevemente en ESPAÑOL y pregunta: "¿Algo más?"',
        opts,
        { should_end_session: false }
      )
    }
    const versionMismatch =
      state.confirmedAtVersion !== undefined &&
      state.confirmedAtVersion !== null &&
      state.confirmedAtVersion !== state.version
    if (state.status !== 'confirmed' || versionMismatch) {
      // Modo Ágil Drive-Thru (regla del dueño: no retener al cliente ni decir total de oficio, pero sí darlo si el cliente lo pregunta):
      const askedTotal = resolveCustomerAskedTotal(opts)
      const speakTotalOnClose = KORE_SPEAK_TOTAL_AT_SPEAKER_POST || askedTotal
      const allowFastClose =
        !KORE_SPEAK_TOTAL_AT_SPEAKER_POST ||
        (opts?.allowImplicitConfirmOnEndSession === true && opts?.confirmedInCurrentTurn !== true)
      if (allowFastClose) {
        const autoConfirmedState = bump(state, state.lines, {
          status: 'confirmed',
          confirmedAtVersion: (state.version || 0) + 1
        })
        const reason = sanitizeNotes(args.reason) || 'order_confirmed'
        const summary = orderSummary(autoConfirmedState, opts)
        const totalEs = typeof summary.spoken_total_es === 'string' ? summary.spoken_total_es : String(summary.total || summary.subtotal || '')
        const totalEn = typeof summary.spoken_total_en === 'string' ? summary.spoken_total_en : String(summary.total || summary.subtotal || '')
        const hasEstTax = summary.total_includes_estimated_tax === true
        return {
          state: autoConfirmedState,
          result: {
            ok: true,
            action: 'end_session',
            should_end_session: true,
            implicitly_confirmed: true,
            omit_spoken_total: !speakTotalOnClose,
            ...summary,
            status: autoConfirmedState.status,
            reason,
            instruction: thirdLang
              ? speakTotalOnClose
                ? `First tell the customer their exact estimated total${hasEstTax ? ' with tax' : ' before tax'} (${totalEn}) in natural ${thirdLang.nameEn}, then give ONE brief warm send-off asking them to pull forward to the window (NO question); the lane session will close automatically right after your audio finishes.`
                : `Give ONE brief warm send-off 100% in natural ${thirdLang.nameEn} asking the customer to pull forward to the window (NO unsolicited dollar total — EXCEPT if they just asked how much it costs, state ${totalEn} first; NO question); the lane session will close automatically right after your audio finishes.`
              : isEn
                ? speakTotalOnClose
                  ? `First give the customer their exact ${hasEstTax ? 'estimated total with tax' : 'subtotal plus tax'} (${totalEn}) and then give ONE brief warm send-off in English ONLY (e.g. "Your ${hasEstTax ? 'estimated total with tax' : 'subtotal'} is ${totalEn}${hasEstTax ? '' : ' plus tax'}. Thank you, please pull forward to the window!") with NO question; the lane session will close automatically right after your audio finishes.`
                  : `Give ONE brief warm send-off in English ONLY (e.g. "Awesome, thank you! Please pull forward to the window.") with NO unsolicited dollar total (EXCEPT if they just asked for the total/cost, give them ${totalEn} first!) and NO question; the lane session will close automatically right after your audio finishes.`
                : speakTotalOnClose
                  ? `Primero dale al cliente su ${hasEstTax ? 'total estimado con impuesto' : 'subtotal más impuesto'} (${totalEs}) y enseguida da UNA despedida breve y cálida 100% en ESPAÑOL (ej. "Su ${hasEstTax ? 'total estimado con impuesto es de' : 'subtotal es de'} ${totalEs}${hasEstTax ? '' : ' más impuesto'}. ¡Muchas gracias, pase a la ventanilla por favor!") SIN hacer preguntas; la sesión se cerrará automáticamente al terminar tu voz.`
                  : `Da UNA despedida breve, alegre y ágil 100% en ESPAÑOL (ej. "¡Perfecto, muchas gracias! Pase a la ventanilla por favor.") SIN decir total de oficio (PERO si el cliente acaba de preguntar cuánto es o el costo de su orden, díselo primero: ${totalEs}) y SIN hacer preguntas; la sesión se cerrará automáticamente al terminar tu voz.`
          }
        }
      }
      return fail(
        state,
        'must_confirm_and_read_total_first',
        thirdLang
          ? `Call confirm_order first, read back the items and exact USD ($) total to the customer in ${thirdLang.nameEn}, and wait for their confirmation before calling end_session.`
          : isEn
            ? 'Call confirm_order first, read back the items and exact USD total to the customer, and wait for their confirmation before calling end_session.'
            : 'Primero llama confirm_order, lee al cliente el resumen y el total exacto en dólares USD y espera su confirmación antes de llamar end_session.',
        opts,
        { should_end_session: false }
      )
    }
    if (KORE_SPEAK_TOTAL_AT_SPEAKER_POST && opts?.confirmedInCurrentTurn === true) {
      return fail(
        state,
        'must_wait_customer_total_ack',
        thirdLang
          ? `You just confirmed the order in this turn; read back the items and exact USD ($) total in ${thirdLang.nameEn} first and wait for the customer to confirm before calling end_session.`
          : isEn
            ? 'You just confirmed the order in this turn; read back the items and exact USD total in English first and wait for the customer to reply ("Yes, that\'s right") before calling end_session.'
            : 'Acabas de confirmar la orden en este turno; lee primero el resumen y el total exacto en dólares USD al cliente y espera a que confirme ("Sí, está bien") antes de llamar end_session.',
        opts,
        { should_end_session: false }
      )
    }
    const reason = !rawIsCancelOrLeave && rawReason ? rawReason : 'order_confirmed'
    const askedTotal = resolveCustomerAskedTotal(opts)
    const speakTotalOnClose = KORE_SPEAK_TOTAL_AT_SPEAKER_POST || askedTotal
    const summary = orderSummary(state, opts)
    const totalEs = typeof summary.spoken_total_es === 'string' ? summary.spoken_total_es : String(summary.total || summary.subtotal || '')
    const totalEn = typeof summary.spoken_total_en === 'string' ? summary.spoken_total_en : String(summary.total || summary.subtotal || '')
    const hasEstTax = summary.total_includes_estimated_tax === true
    return {
      state,
      result: {
        ok: true,
        action: 'end_session',
        should_end_session: true,
        omit_spoken_total: !speakTotalOnClose,
        ...summary,
        status: state.status,
        reason,
        instruction: thirdLang
          ? speakTotalOnClose
            ? `First tell the customer their exact estimated total${hasEstTax ? ' with tax' : ' before tax'} (${totalEn}) in natural ${thirdLang.nameEn}, then give ONE brief warm send-off asking them to pull forward to the window (NO question); the lane session will close automatically right after your audio finishes.`
            : `Give ONE brief warm send-off 100% in natural ${thirdLang.nameEn} asking the customer to pull forward to the window (NO unsolicited dollar total — EXCEPT if they just asked how much it costs, state ${totalEn} first; NO question); the lane session will close automatically right after your audio finishes.`
          : isEn
            ? speakTotalOnClose
              ? `First give the customer their exact ${hasEstTax ? 'estimated total with tax' : 'subtotal plus tax'} (${totalEn}) and then give ONE brief warm send-off in English ONLY (e.g. "Your ${hasEstTax ? 'estimated total with tax' : 'subtotal'} is ${totalEn}${hasEstTax ? '' : ' plus tax'}. Thank you, please pull forward to the window!") with NO question; the lane session will close automatically right after your audio finishes.`
              : `Give ONE brief warm send-off in English ONLY (e.g. "Awesome, thank you! Please pull forward to the window.") with NO unsolicited dollar total (EXCEPT if they just asked for the total/cost, give them ${totalEn} first!) and NO question; the lane session will close automatically right after your audio finishes.`
            : speakTotalOnClose
              ? `Primero dale al cliente su ${hasEstTax ? 'total estimado con impuesto' : 'subtotal más impuesto'} (${totalEs}) y enseguida da UNA despedida breve y cálida 100% en ESPAÑOL (ej. "Su ${hasEstTax ? 'total estimado con impuesto es de' : 'subtotal es de'} ${totalEs}${hasEstTax ? '' : ' más impuesto'}. ¡Muchas gracias, pase a la ventanilla por favor!") SIN hacer preguntas; la sesión se cerrará automáticamente al terminar tu voz.`
              : `Da UNA despedida breve y cálida 100% en ESPAÑOL (ej. "¡Perfecto, muchas gracias! Pase a la ventanilla por favor.") SIN decir total de oficio (PERO si el cliente acaba de preguntar cuánto es o el costo de su orden, díselo primero: ${totalEs}) y SIN ninguna pregunta; la sesión se cerrará automáticamente al terminar tu voz.`
      }
    }
  }
  return fail(
    state,
    'nothing_to_close',
    'Cannot end session yet: no items ordered, no driver pickup, and order is not cancelled.',
    opts
  )
}

/**
 * Determina si el último mensaje hablado por Kore es una despedida final que envía al auto
 * a avanzar a ventanilla (`pase/avance a la ventanilla`, `ventana 2`, `pull forward`, `to the window`)
 * o a pasar al comedor (ej. EBT), SIN hacer ninguna pregunta abierta (`?`) en la oración final.
 */
export function isKoreClosingSendoffText(text: string): boolean {
  if (!text || typeof text !== 'string') return false
  const trimmed = text.trim()
  if (!trimmed) return false
  if (/\?\s*["'”’)]*\s*$/.test(trimmed)) return false

  const safeSplit = trimmed.replace(/(\d)\.(\d)/g, '$1_$2')
  const sentences = safeSplit
    .split(/[.!¡]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const lastSentence = sentences.length > 0 ? sentences[sentences.length - 1] : safeSplit
  if (/[?¿]/.test(lastSentence)) return false

  const norm = trimmed
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')

  const esWindowSendoff =
    /\b(?:pase|pasa|pasen|pasar|avance|avanza|avancen|avanzar|adelante|siga|sigan|acercate|acerquese|te\s+esperamos|le\s+esperamos|los\s+esperamos|lo\s+esperamos|nos\s+vemos)\b[^?¿]{0,60}\b(?:ventanilla|ventana(?:\s*[12])?|primera\s+ventanilla|segunda\s+ventanilla|siguiente\s+ventanilla)\b/.test(
      norm
    )
  const enWindowSendoff =
    /\b(?:pull\s+(?:up|forward|ahead)|drive\s+(?:up|forward|ahead)|proceed\s+to\s+(?:the\s+)?(?:first\s+|second\s+|next\s+|pickup\s+)?window|head\s+(?:up\s+|forward\s+)?to\s+(?:the\s+)?(?:first\s+|second\s+|next\s+|pickup\s+)?window|(?:see|meet)\s+you\s+at\s+(?:the\s+)?(?:first\s+|second\s+|next\s+|pickup\s+)?window|go\s+(?:ahead\s+|up\s+|forward\s+)?to\s+(?:the\s+)?(?:first\s+|second\s+|next\s+|pickup\s+)?window|to\s+(?:the\s+)?(?:first\s+|second\s+|pickup\s+)?window(?:\s*[12])?)\b/.test(
      norm
    ) && !/\b(?:not|never|no)\s+(?:available\s+|accepted\s+|valid\s+)?(?:at|in|by|through)\s+(?:the\s+)?(?:drive[\s-]*thru\s+)?window\b/.test(norm)

  const esDiningSendoff =
    /\b(?:pase|pasa|pasen|pasar|adelante|te\s+atendemos|le\s+atendemos|los\s+atendemos|lo\s+atendemos|te\s+esperamos|le\s+esperamos|los\s+esperamos|con\s+gusto[^?¿]{0,35}(?:atendemos|esperamos|hace))\b[^?¿]{0,60}\b(?:adentro|comedor|mostrador)\b/.test(
      norm
    )
  const enDiningSendoff =
    /\b(?:(?:help|assist|take\s+care\s+of|see)\s+you\s+inside|(?:come|head|step|go|walk)\s+(?:on\s+|right\s+)?inside(?:\s+(?:to|at)\s+the\s+(?:dining[\s-]*room|counter))?|see\s+you\s+at\s+the\s+(?:dining[\s-]*room\s+)?counter)\b/.test(
      norm
    )

  return esWindowSendoff || enWindowSendoff || esDiningSendoff || enDiningSendoff
}

const KORE_LANG_FILLER_WORDS = new Set(['ok', 'okay', 'no', 'nah', 'uh', 'um', 'ah', 'eh', 'mm', 'hmm', 'mhm'])

const KORE_LANG_NEUTRAL_MENU_WORDS = new Set([
  'taco', 'tacos', 'burrito', 'burritos', 'quesadilla', 'quesadillas', 'mulita', 'mulitas',
  'torta', 'tortas', 'sope', 'sopes', 'nacho', 'nachos', 'plato', 'platos', 'combo', 'combos',
  'asada', 'pastor', 'adobada', 'pollo', 'cabeza', 'lengua', 'buche', 'chorizo', 'carnitas',
  'milanesa', 'cubana', 'jamon', 'salchicha', 'huevo', 'huevos', 'ranchero', 'rancheros',
  'mexicana', 'chilaquiles', 'horchata', 'jamaica', 'pina', 'tamarindo', 'flan', 'cheesecake',
  'champurrado', 'cafe', 'cebolla', 'cilantro', 'frijol', 'frijoles', 'olla', 'salsa', 'salsas',
  'roja', 'verde', 'guacamole', 'crema', 'queso', 'tortilla', 'tortillas', 'maiz', 'harina',
  'limon', 'limones', 'jalapeno', 'jalapenos', 'arroz', 'chips', 'totopos',
  'regular', 'super', 'supreme', 'supremo', 'suprema', 'extra', 'extras', 'normal', 'menu', 'auto',
  'uber', 'eats', 'doordash', 'grubhub', 'caviar', 'postmates', 'ebt', 'calfresh', 'snap',
  'tacosgavilan', 'gavilan', 'coca', 'cola', 'sprite', 'fanta', 'pepsi', 'jarritos', 'sidral',
  'mundet', 'sangria', 'senorial', 'agua', 'aguas', 'fresca', 'frescas',
  'ok', 'okay', 'no', 'nah', 'uh', 'um', 'ah', 'eh', 'mm', 'hmm', 'mhm'
])

const KORE_LANG_EN_WORDS = new Set([
  'hi', 'hello', 'hey', 'good', 'morning', 'afternoon', 'evening',
  'can', 'could', 'may', 'would', 'should', 'will', 'do', 'does', 'did', 'dont', 'doesnt', 'cant', 'wont',
  'i', 'im', 'id', 'ill', 'ive', 'you', 'your', 'we', 'our', 'they', 'my', 'it', 'its',
  'get', 'have', 'want', 'wanted', 'like', 'need', 'order', 'ordering', 'take', 'make', 'add', 'remove', 'change', 'cancel',
  'give', 'excuse', 'let', 'tell', 'help', 'hear', 'show', 'see', 'meet',
  'please', 'thank', 'thanks', 'yes', 'yeah', 'yep', 'yup', 'sure', 'awesome', 'great', 'perfect', 'right', 'correct', 'looks',
  'that', 'thats', 'this', 'these', 'those', 'what', 'whats', 'how', 'much', 'when', 'where', 'which', 'until', 'time',
  'all', 'everything', 'nothing', 'anything', 'something', 'else', 'more', 'only', 'just', 'also', 'too',
  'with', 'without', 'side', 'sides', 'on', 'the', 'an', 'and', 'or', 'for', 'from', 'at', 'to', 'in', 'inside',
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'medium', 'large', 'gallon', 'small', 'size', 'drink', 'drinks', 'water', 'bottle', 'coke', 'diet', 'coffee', 'box', 'cup', 'cups',
  'chicken', 'steak', 'beef', 'pork', 'tongue', 'meat', 'bean', 'beans', 'rice', 'cheese', 'sour', 'cream', 'onions', 'grilled', 'plate', 'plates',
  'spicy', 'mild', 'hot', 'green', 'red', 'corn', 'flour', 'plain', 'limes', 'napkins',
  'english', 'speak', 'speaking', 'picking', 'pickup', 'pick', 'up', 'driver', 'delivery', 'ready', 'still',
  'accept', 'pay', 'paying', 'card', 'cards', 'credit', 'debit', 'cash', 'food', 'stamps',
  'window', 'first', 'second', 'pull', 'forward', 'ahead', 'drive', 'thru', 'through', 'proceed', 'open', 'close', 'closed', 'breakfast', 'serve', 'served'
])

const KORE_LANG_ES_WORDS = new Set([
  'hola', 'buenos', 'buenas', 'dias', 'tardes', 'noches', 'disculpa', 'disculpe', 'oiga', 'oye',
  'das', 'dame', 'deme', 'da', 'dan', 'ponle', 'ponme', 'poner', 'echale', 'regalas', 'regalame',
  'quiero', 'quisiera', 'gustaria', 'puedes', 'puede', 'pueden', 'podria', 'podrias', 'necesito', 'ocupo',
  'por', 'favor', 'gracias', 'muchas', 'si', 'claro', 'sale', 'listo', 'perfecto', 'bien', 'correcto', 'asi', 'mero',
  'eso', 'es', 'son', 'esta', 'estan', 'todo', 'seria', 'nada', 'mas', 'algo', 'solo', 'tambien', 'otro', 'otra', 'otros', 'otras',
  'con', 'sin', 'aparte', 'lado', 'un', 'una', 'unos', 'unas', 'el', 'la', 'los', 'las', 'del', 'al', 'en', 'y', 'o',
  'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez',
  'mediana', 'mediano', 'grande', 'grandes', 'galon', 'vaso', 'caja', 'botella', 'refresco', 'bebida', 'bebidas',
  'para', 'llevar', 'recoger', 'vengo', 'voy', 'repartidor', 'orden', 'ordenes', 'pedido', 'lista', 'listas',
  'cuanto', 'cuanta', 'cuesta', 'cuestan', 'precio', 'precios', 'total', 'cobran', 'vale',
  'hasta', 'que', 'hora', 'horario', 'tienen', 'manejan', 'venden', 'sirven', 'desayuno', 'desayunos', 'abiertos', 'cerrado',
  'aceptan', 'agarran', 'pagar', 'pago', 'efectivo', 'tarjeta', 'tarjetas', 'estampillas',
  'ventana', 'ventanilla', 'comedor', 'mostrador', 'adentro', 'pase', 'pasa', 'avance', 'avanza', 'espanol', 'hablas', 'habla'
])

/**
 * Returns detected language PLUS explicit token counts so `order-brain.ts` knows when a turn
 * had 0 carrier language tokens (e.g., Spanish menu nouns only or neutral numbers) and preserves
 * `fallback` instead of falsely locking `'es'` on `"A super burrito"`, `"5 asada tacos"`, or `"Cafe de olla"`.
 */
export function detectKoreSpokenLanguageDetailed(
  text: string,
  fallback: 'es' | 'en' = 'es'
): { lang: 'es' | 'en'; enScore: number; esScore: number; isNeutralOrMenuOnly: boolean } {
  if (!text || typeof text !== 'string') {
    return { lang: fallback, enScore: 0, esScore: 0, isNeutralOrMenuOnly: true }
  }
  const stripped = text
    .replace(/\[[^\]]*\]/g, ' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    // Neutralizar conectores internos de platillos mexicanos cuando un cliente angloparlante los pronuncia por su nombre
    .replace(/\bcafes?\s+de\s+(?:la\s+)?olla\b/g, ' ')
    .replace(/\bfrijol(?:es)?\s+de\s+la\s+olla\b/g, ' ')
    .replace(/\bhuevos?\s+a\s+la\s+mexicana\b/g, ' ')
    .replace(/\bcebolla\s+asada\b/g, ' ')
    .replace(/\b(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|platos?|agua|aguas)\s+de\b/g, ' ')

  // Prioridad #0A: negaciones o reclamos sobre el otro idioma ("No me hablas en inglés", "¿Por qué me hablas en inglés?", "Don't speak Spanish")
  if (
    /\b(?:no\b[^,;.?!]{0,30}\bingles|por\s*que\b[^.?!]{0,30}\b(?:ingles|english)|sin\s+(?:ingles|english)|nada\s+(?:en|de)\s+(?:ingles|english)|deja\s+(?:el\s+)?(?:ingles|english)|no\s+(?:hablo|entiendo|quiero|me\s+hables?|me\s+hablas?)\s+(?:en\s+)?english)\b/.test(
      stripped
    )
  ) {
    return { lang: 'es', enScore: 0, esScore: 3, isNeutralOrMenuOnly: false }
  }
  if (
    /\b(?:dont\b[^.?!]{0,30}\b(?:spanish|espanol)|do\s+not\b[^.?!]{0,30}\b(?:spanish|espanol)|no\s+(?:spanish|espanol)|why\b[^.?!]{0,30}\b(?:spanish|espanol)|stop\s+(?:speaking\s+)?(?:spanish|espanol))\b/.test(
      stripped
    )
  ) {
    return { lang: 'en', enScore: 3, esScore: 0, isNeutralOrMenuOnly: false }
  }
  // Prioridad #0B: petición explícita positiva de cambio de idioma (ej. "en inglés, por favor" / "in Spanish please")
  if (
    /\b(?:en\s+ingles|habla[sr]?(?:\s+en)?\s+ingles|puedes?\s+hablar(?:\s+en)?\s+ingles|cambiar?(?:lo)?\s+a\s+ingles|in\s+english|speak\s+english|english\s+please|switch\s+to\s+english)\b/.test(
      stripped
    )
  ) {
    return { lang: 'en', enScore: 3, esScore: 0, isNeutralOrMenuOnly: false }
  }
  if (
    /\b(?:en\s+espanol|habla[sr]?(?:\s+en)?\s+espanol|puedes?\s+hablar(?:\s+en)?\s+espanol|cambiar?(?:lo)?\s+a\s+espanol|in\s+spanish|speak\s+spanish|spanish\s+please|switch\s+to\s+spanish)\b/.test(
      stripped
    )
  ) {
    return { lang: 'es', enScore: 0, esScore: 3, isNeutralOrMenuOnly: false }
  }

  let enScore = 0
  let esScore = 0

  if (/\b(?:give|excuse|let|tell|help|hear|for)\s+me\b/.test(stripped)) enScore += 1
  if (/\bme\s+(?:das?|pones?|pone|puedes?|puede|gustaria|regalas?|cobras?|dices?|escuchas?|falta|haces?|tomas?)\b/.test(stripped)) {
    esScore += 2
  }

  const tokens = stripped.split(/[^a-z0-9]+/).filter(Boolean)
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (tok === 'me') continue
    if (tok === 'a') {
      const prevTok = i > 0 ? tokens[i - 1] : ''
      const nextTok = i + 1 < tokens.length ? tokens[i + 1] : ''
      const nextIsEnglishOrMenuNoun =
        Boolean(nextTok) &&
        !KORE_LANG_FILLER_WORDS.has(nextTok) &&
        (KORE_LANG_EN_WORDS.has(nextTok) || KORE_LANG_NEUTRAL_MENU_WORDS.has(nextTok))
      const prevIsSpanish =
        Boolean(prevTok) && (KORE_LANG_ES_WORDS.has(prevTok) || /^(?:ir|vamos|voy|cambiw*|pasw*|venw*)$/.test(prevTok))
      if (nextIsEnglishOrMenuNoun && !prevIsSpanish) {
        enScore += 1
      }
      continue
    }
    if (KORE_LANG_NEUTRAL_MENU_WORDS.has(tok)) continue
    if (KORE_LANG_EN_WORDS.has(tok)) enScore += 1
    else if (KORE_LANG_ES_WORDS.has(tok)) esScore += 1
  }

  const isNeutralOrMenuOnly = enScore === 0 && esScore === 0
  const lang: 'es' | 'en' = enScore > esScore ? 'en' : esScore > enScore ? 'es' : fallback
  return { lang, enScore, esScore, isNeutralOrMenuOnly }
}

/**
 * Detecta en tiempo real el idioma hablado por el cliente (`'es' | 'en'`), ignorando sustantivos propios
 * del menú mexicano y marcas para que frases como `"Can I get three tacos de asada and a large horchata"`
 * o `"A super burrito"` cuenten 100% como inglés (`'en'`) y `"Me das un cheesecake"` cuente 100% como español (`'es'`).
 */
export function detectKoreSpokenLanguage(text: string, fallback: 'es' | 'en' = 'es'): 'es' | 'en' {
  return detectKoreSpokenLanguageDetailed(text, fallback).lang
}

function attachToolLanguageDirective(outcome: KoreToolOutcome, opts?: KoreToolOptions): KoreToolOutcome {
  if (opts?.thirdLanguage) {
    const tl = opts.thirdLanguage
    return {
      state: outcome.state,
      result: {
        ...outcome.result,
        reply_language: tl.code,
        language_directive: `CRITICAL: The customer is speaking ${tl.nameEn} (${tl.code}). Reply 100% in natural, concise ${tl.nameEn} while keeping Tacos Gavilan dish names recognizable, all prices strictly in USD dollars ($), and executing standard POS SKUs on the ticket!`
      }
    }
  }
  const effectiveLang: 'es' | 'en' = opts?.lang === 'en' ? 'en' : 'es'
  const isLocked = opts?.customerLangLocked !== false
  const languageDirective = !isLocked
    ? 'BILINGUAL TURN-1 CHECK (language not locked yet): Reply 100% in the exact language the driver is speaking in the live audio right now (100% natural English if they spoke English even with Mexican dish names like "burrito al pastor"; 100% Spanish if they spoke Spanish — NEVER force Spanish onto English audio!).'
    : effectiveLang === 'en'
      ? 'LANGUAGE MIRROR (last detected: ENGLISH): Reply 100% in natural English ONLY while the customer speaks English (do NOT switch on dish names like "mulita de chorizo" or "tacos de lengua"). HOWEVER, if the customer clearly speaks a full phrase in Spanish right now in the live audio, immediately mirror Spanish!'
      : 'ESPEJO DE IDIOMA (último detectado: ESPAÑOL): Mantente 100% en ESPAÑOL mientras el cliente hable español. SIN EMBARGO, si el cliente habla claramente una frase en inglés en el audio en vivo ahora mismo, cambia de inmediato a inglés natural (no forces español sobre audio en inglés).'
  return {
    state: outcome.state,
    result: {
      ...outcome.result,
      reply_language: isLocked ? effectiveLang : 'auto_bilingual',
      language_directive: languageDirective
    }
  }
}

/**
 * Ejecuta una herramienta de Kore sobre el estado de la orden. Inmutable y determinista.
 * Herramienta desconocida o argumentos inválidos => `ok:false` sin cambiar el estado.
 */
export function applyKoreTool(
  state: KoreOrderState | null | undefined,
  menu: KoreMenuItem[],
  toolName: string,
  args: unknown,
  opts?: KoreToolOptions
): KoreToolOutcome {
  const current = normalizeState(state)
  const safeMenu = Array.isArray(menu) ? menu : []
  const a = parseArgs(args)
  const run = (): KoreToolOutcome => {
    try {
      switch (String(toolName || '').trim()) {
        case 'add_item':
          return toolAddItem(current, safeMenu, a, opts)
        case 'add_items':
          return toolAddItems(current, safeMenu, a, opts)
        case 'update_item':
          return toolUpdateItem(current, safeMenu, a, opts)
        case 'remove_item':
          return toolRemoveItem(current, safeMenu, a, opts)
        case 'get_order': {
          const askedTotal = resolveCustomerAskedTotal(opts)
          const speakTotalNow = KORE_SPEAK_TOTAL_AT_SPEAKER_POST || askedTotal
          const previewSummary = orderSummary(current, opts)
          const spokenEs =
            typeof previewSummary.spoken_total_es === 'string'
              ? previewSummary.spoken_total_es
              : String(previewSummary.total || previewSummary.subtotal || '')
          const spokenEn =
            typeof previewSummary.spoken_total_en === 'string'
              ? previewSummary.spoken_total_en
              : String(previewSummary.total || previewSummary.subtotal || '')
          const hasEstTax = previewSummary.total_includes_estimated_tax === true
          const totalDirectiveEn = speakTotalNow
            ? ` The customer asked for the cost/total: IMMEDIATELY tell them their exact ${hasEstTax ? 'estimated total with tax' : 'subtotal plus tax'} is ${spokenEn}${hasEstTax ? '' : ' plus tax'}!`
            : ` Do NOT read the dollar total unsolicited — HOWEVER, if the customer asks how much their order costs or asks for the total, ALWAYS give them ${spokenEn} (${hasEstTax ? 'estimated total with tax' : 'subtotal plus tax'}).`
          const totalDirectiveEs = speakTotalNow
            ? ` El cliente preguntó el costo/total de su orden: DÍSELO DE INMEDIATO usando spoken_total_es ("Su ${hasEstTax ? 'total estimado con impuesto' : 'subtotal'} es de ${spokenEs}${hasEstTax ? '' : ' más impuesto'}")!`
            : ` NO digas el total de oficio — PERO si el cliente pregunta cuánto cuesta o pide el costo de su orden, SÍ dáselo usando spoken_total_es ("Su ${hasEstTax ? 'total estimado con impuesto' : 'subtotal'} es de ${spokenEs}${hasEstTax ? '' : ' más impuesto'}").`
          const hybridPlatEn = formatSpokenPickupPlatformLabel(current.driverPickup?.platform, 'en')
          const hybridPlatEs = formatSpokenPickupPlatformLabel(current.driverPickup?.platform, 'es')
          const hybridDriverSuffixEn =
            current.lines.length > 0 && current.driverPickup?.orders.length
              ? ` Also registered pickup (${hybridPlatEn}, ${current.driverPickup.orders.length} order(s) at the window).`
              : ''
          const hybridDriverSuffixEs =
            current.lines.length > 0 && current.driverPickup?.orders.length
              ? ` Además tiene recolección registrada (${hybridPlatEs}, ${current.driverPickup.orders.length} orden(es) en la ventanilla).`
              : ''
          return ok(
            current,
            'order',
            current.sessionKind === 'driver_pickup' && current.driverPickup?.orders.length
              ? `Pickup (${opts?.lang === 'en' ? hybridPlatEn : hybridPlatEs}, ${current.driverPickup.orders.length} order(s) at the window).`
              : current.lines.length
                ? opts?.lang === 'en'
                  ? `Current order (when repeating the order to the customer, ALWAYS include ALL requested modifiers, condiments, salsas, and prep details on each item: ${formatKoreSpokenOrderReadback(current, { lang: 'en', taxRatePct: opts?.taxRatePct, includeTotal: speakTotalNow }).itemsReadback}).${hybridDriverSuffixEn}${totalDirectiveEn}`
                  : `Orden actual (al repetirle la orden al cliente, menciona SIEMPRE cada platillo CON TODOS sus modificadores, condimentos, salsas y preparación solicitados: ${formatKoreSpokenOrderReadback(current, { lang: 'es', taxRatePct: opts?.taxRatePct, includeTotal: speakTotalNow }).itemsReadback}).${hybridDriverSuffixEs}${totalDirectiveEs}`
                : 'The order is empty.',
            { ...opts, menu: safeMenu, includeTicketCheaperAlternatives: true },
            { omit_spoken_total: !speakTotalNow }
          )
        }
        case 'search_menu':
          return toolSearchMenu(current, safeMenu, a, opts)
        case 'register_driver_pickup':
          return toolRegisterDriverPickup(current, a, opts)
        case 'confirm_order':
          return toolConfirm(current, { ...opts, menu: safeMenu, includeTicketCheaperAlternatives: true })
        case 'cancel_order':
          return toolCancel(current, a, opts)
        case 'end_session':
          return toolEndSession(current, a, opts)
        default:
          return fail(current, 'unknown_tool', `Unknown tool "${String(toolName)}".`, opts)
      }
    } catch (err: any) {
      return fail(current, 'internal_error', `Tool failed: ${String(err?.message || err).slice(0, 160)}`, opts)
    }
  }
  return attachToolLanguageDirective(run(), opts)
}

/**
 * Reconstruye y RE-COTIZA una orden recibida del navegador contra el menú vigente del servidor (para guardarla en
 * `dt_kore_sim_sessions` sin confiar en precios del cliente). Cada línea debe existir en el menú (por `itemGuid`), cada
 * modificador debe pertenecer a un grupo real del producto y cumplir min/max; precios y totales salen del menú.
 */
export function rebuildKoreOrderFromMenu(
  raw: unknown,
  menu: KoreMenuItem[],
  opts?: { repriceStaleMenu?: boolean }
): { state: KoreOrderState | null; errors: string[] } {
  const errors: string[] = []
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, any>) : null
  if (!obj) return { state: null, errors: ['order must be an object.'] }
  if (!Array.isArray(obj.lines)) return { state: null, errors: ['order.lines must be an array.'] }
  if (obj.lines.length > 100) return { state: null, errors: ['order.lines exceeds 100 lines.'] }
  const status: KoreOrderStatus | null =
    obj.status === 'building' || obj.status === 'confirmed' || obj.status === 'cancelled' ? obj.status : null
  if (!status) errors.push('order.status must be building, confirmed or cancelled.')
  const safeMenu = Array.isArray(menu) ? menu : []
  const repriceStaleMenu = opts?.repriceStaleMenu === true
  const lines: KoreOrderLine[] = []
  const seenIds = new Set<string>()
  let maxLine = 0
  obj.lines.forEach((rl: any, idx: number) => {
    const lineId = String(rl?.lineId ?? '').trim()
    const m = /^L([1-9]\d{0,3})$/.exec(lineId)
    if (!m || seenIds.has(lineId)) {
      errors.push(`line #${idx + 1}: invalid or duplicated lineId.`)
      return
    }
    seenIds.add(lineId)
    maxLine = Math.max(maxLine, Number(m[1]))
    const rawItemGuid = String(rl?.itemGuid ?? '')
    const item = KORE_COURTESY_STANDALONE_ITEMS[rawItemGuid] || safeMenu.find((it) => it.guid === rawItemGuid)
    if (!item) {
      errors.push(`${lineId}: item is not on the current store menu.`)
      return
    }
    const qty = Number(rl?.quantity)
    if (!Number.isInteger(qty) || qty < 1 || qty > KORE_MAX_LINE_QUANTITY) {
      errors.push(`${lineId}: invalid quantity.`)
      return
    }
    const courtesyModsByGuid = new Map<string, Omit<KoreOrderModifier, 'quantity'>>(
      Object.values(KORE_COURTESY_MODIFIERS).map((cm) => [cm.guid, cm])
    )
    const rawMods = Array.isArray(rl?.modifiers) ? rl.modifiers : []
    const mods: KoreOrderModifier[] = []
    for (const rm of rawMods) {
      if (!rm || typeof rm !== 'object') {
        errors.push(`${lineId}: modifier must be an object.`)
        continue
      }
      const mq = rm?.quantity === undefined ? 1 : Number(rm.quantity)
      const courtesyHit =
        (rm.guid && courtesyModsByGuid.get(String(rm.guid))) ||
        (!rm.guid &&
          rm.name &&
          Object.values(KORE_COURTESY_MODIFIERS).find((cm) => normalizeKoreText(cm.name) === normalizeKoreText(rm.name)))
      if (courtesyHit) {
        if (!Number.isInteger(mq) || mq < 1 || mq > 25) {
          errors.push(`${lineId}: invalid modifier quantity on "${courtesyHit.name}".`)
          continue
        }
        const badCourtesyPrice =
          (rm.price !== undefined && (!Number.isFinite(Number(rm.price)) || toKoreCents(rm.price) !== 0)) ||
          (rm.priceCents !== undefined && (!Number.isInteger(rm.priceCents) || rm.priceCents !== 0))
        if (badCourtesyPrice) {
          errors.push(`${lineId}: manipulated modifier price on "${courtesyHit.name}" (expected $0.00).`)
          continue
        }
        const existingC = mods.find((x) => x.guid === courtesyHit.guid && x.groupGuid === courtesyHit.groupGuid)
        if (existingC) existingC.quantity = Math.min(25, existingC.quantity + mq)
        else mods.push({ ...courtesyHit, quantity: mq })
        continue
      }
      const hasGroupGuid = rm.groupGuid !== undefined && rm.groupGuid !== null && String(rm.groupGuid).trim() !== ''
      const hasGroupName = rm.groupName !== undefined && rm.groupName !== null && String(rm.groupName).trim() !== ''
      let group: KoreModifierGroup | undefined
      if (hasGroupGuid) {
        group = item.modifierGroups.find((g) => g.guid === String(rm.groupGuid).trim())
      }
      if (!group && hasGroupName) {
        const gNorm = normalizeKoreText(rm.groupName)
        group = item.modifierGroups.find((g) => normalizeKoreText(g.name) === gNorm)
      }
      if (!group && rm.guid) {
        const matchingGroups = item.modifierGroups.filter((g) => g.options.some((o) => o.guid === String(rm.guid)))
        if (matchingGroups.length === 1) group = matchingGroups[0]
      }
      if (!group && rm.name) {
        const oNorm = normalizeKoreText(rm.name)
        const matchingGroups = item.modifierGroups.filter((g) => g.options.some((o) => normalizeKoreText(o.name) === oNorm))
        if (matchingGroups.length === 1) group = matchingGroups[0]
      }
      let option = group?.options.find((o) => rm.guid && o.guid === String(rm.guid))
      if (!option && rm.name) {
        const oNorm = normalizeKoreText(rm.name)
        option = group?.options.find((o) => normalizeKoreText(o.name) === oNorm)
      }
      if (!group || !option || !Number.isInteger(mq) || mq < 1 || mq > 25) {
        errors.push(`${lineId}: invalid modifier "${String(rm?.name ?? rm?.guid ?? '').slice(0, 60)}".`)
        continue
      }
      const expectedOptCents = toKoreCents(option.price)
      const badModPrice =
        !repriceStaleMenu &&
        ((rm.price !== undefined && (!Number.isFinite(Number(rm.price)) || toKoreCents(rm.price) !== expectedOptCents)) ||
          (rm.priceCents !== undefined && (!Number.isInteger(rm.priceCents) || rm.priceCents !== expectedOptCents)))
      if (badModPrice) {
        errors.push(`${lineId}: manipulated modifier price on "${option.name}" (expected ${formatKoreUsd(expectedOptCents)}).`)
        continue
      }
      const existing = mods.find((x) => x.guid === option.guid && x.groupGuid === group!.guid)
      if (existing) {
        existing.quantity = Math.min(25, existing.quantity + mq)
        continue
      }
      mods.push({
        guid: option.guid,
        name: option.name,
        price: centsToDollars(expectedOptCents),
        priceCents: expectedOptCents,
        groupName: group.name,
        groupGuid: group.guid,
        quantity: mq
      })
    }
    const ruleErrors = validateGroups(item, mods)
    if (ruleErrors.length) errors.push(`${lineId}: ${ruleErrors.join(' ')}`)
    const rebuiltLine = recomputeLine({
      lineId,
      itemGuid: item.guid,
      name: item.name,
      category: item.category,
      quantity: qty,
      basePrice: item.price,
      basePriceCents: toKoreCents(item.price),
      unitPrice: 0,
      unitPriceCents: 0,
      modifiers: mods,
      notes: sanitizeNotes(rl?.notes),
      ...(rl?.needsSalsaChoice === true && !lineHasResolvedSalsaChoice(mods) ? { needsSalsaChoice: true } : {}),
      ...(() => {
        if (rl?.subOrder === undefined || rl?.subOrder === null) return {}
        const so = Number(rl.subOrder)
        if (!Number.isInteger(so) || so < 1 || so > 4) {
          errors.push(`${lineId}: invalid subOrder.`)
          return {}
        }
        return { subOrder: so }
      })(),
      lineTotal: 0,
      lineTotalCents: 0
    })
    const badLinePrice =
      !repriceStaleMenu &&
      ((rl.basePrice !== undefined && (!Number.isFinite(Number(rl.basePrice)) || toKoreCents(rl.basePrice) !== rebuiltLine.basePriceCents)) ||
        (rl.basePriceCents !== undefined && (!Number.isInteger(rl.basePriceCents) || rl.basePriceCents !== rebuiltLine.basePriceCents)) ||
        (rl.unitPrice !== undefined && (!Number.isFinite(Number(rl.unitPrice)) || toKoreCents(rl.unitPrice) !== rebuiltLine.unitPriceCents)) ||
        (rl.unitPriceCents !== undefined && (!Number.isInteger(rl.unitPriceCents) || rl.unitPriceCents !== rebuiltLine.unitPriceCents)) ||
        (rl.lineTotal !== undefined && (!Number.isFinite(Number(rl.lineTotal)) || toKoreCents(rl.lineTotal) !== rebuiltLine.lineTotalCents)) ||
        (rl.lineTotalCents !== undefined && (!Number.isInteger(rl.lineTotalCents) || rl.lineTotalCents !== rebuiltLine.lineTotalCents)))
    if (badLinePrice) {
      errors.push(
        `${lineId}: manipulated line price on "${item.name}" (expected unit ${formatKoreUsd(rebuiltLine.unitPriceCents)}, total ${formatKoreUsd(rebuiltLine.lineTotalCents)}).`
      )
    }
    lines.push(rebuiltLine)
  })
  if (totalPieces(lines) > KORE_MAX_ORDER_ITEMS) errors.push(`order exceeds ${KORE_MAX_ORDER_ITEMS} items.`)
  const rawKind = obj.sessionKind
  if (rawKind !== undefined && rawKind !== 'customer_order' && rawKind !== 'driver_pickup') {
    errors.push('order.sessionKind must be customer_order or driver_pickup.')
  }
  const hasNonEmptyDriverPickup = Boolean(
    obj.driverPickup &&
      typeof obj.driverPickup === 'object' &&
      (obj.driverPickup.platform || (Array.isArray(obj.driverPickup.orders) && obj.driverPickup.orders.length > 0))
  )
  const isDriverPickup = rawKind === 'driver_pickup' || (rawKind === undefined && lines.length === 0 && hasNonEmptyDriverPickup)
  const isHybridDriverOrder = !isDriverPickup && lines.length > 0 && hasNonEmptyDriverPickup
  let driverPickup: KoreDriverPickup | null = null
  if (isDriverPickup || isHybridDriverOrder) {
    if (isDriverPickup && lines.length > 0) errors.push('driver_pickup order cannot contain paid menu lines.')
    const dp = obj.driverPickup && typeof obj.driverPickup === 'object' ? obj.driverPickup : null
    if (!dp) {
      errors.push('driverPickup object is required when sessionKind is driver_pickup.')
    } else {
      const platform = normalizeKoreDriverPlatform(dp.platform)
      if (!platform) errors.push(`Invalid driverPickup.platform "${String(dp.platform ?? '').slice(0, 40)}".`)
      if (!Array.isArray(dp.orders) || dp.orders.length === 0 || dp.orders.length > KORE_MAX_DRIVER_ORDERS) {
        errors.push(`driverPickup.orders must contain 1-${KORE_MAX_DRIVER_ORDERS} orders.`)
      } else {
        const cleanOrders: KoreDriverPickupOrder[] = []
        dp.orders.forEach((ro: any, i: number) => {
          const orderCode = sanitizeOrderCode(ro?.orderCode ?? ro?.order_code)
          let customerName = String(ro?.customerName ?? ro?.customer_name ?? '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 80)
          if (customerName.length < 2 && orderCode && orderCode.length >= 2) {
            customerName = `Orden ${orderCode}`
          }
          if (customerName.length < 2) {
            errors.push(`driverPickup.orders[${i}]: invalid customerName.`)
            return
          }
          const extras = sanitizeDriverOrderExtras(ro)
          cleanOrders.push({ customerName, ...(orderCode ? { orderCode } : {}), ...extras })
        })
        if (platform && cleanOrders.length === dp.orders.length) {
          const notes = sanitizeNotes(dp.notes)
          driverPickup = notes ? { platform, orders: cleanOrders, notes } : { platform, orders: cleanOrders }
        }
      }
    }
  }
  if (errors.length) return { state: null, errors }
  const version = Number(obj.version)
  const normalizedVersion = Number.isInteger(version) && version >= 0 ? version : 0
  const rawConfirmedAtVersion = obj.confirmedAtVersion ?? obj.confirmed_at_version
  const hasNumericConfirmedVer =
    rawConfirmedAtVersion !== null &&
    rawConfirmedAtVersion !== undefined &&
    rawConfirmedAtVersion !== '' &&
    typeof rawConfirmedAtVersion !== 'boolean' &&
    Number.isInteger(Number(rawConfirmedAtVersion)) &&
    Number(rawConfirmedAtVersion) >= 0
  const rebuiltConfirmedAtVersion =
    status === 'confirmed' && hasNumericConfirmedVer
      ? Number(rawConfirmedAtVersion)
      : status === 'confirmed'
        ? normalizedVersion
        : null
  const rebuiltCancelReason = status === 'cancelled' ? sanitizeNotes(obj.cancelReason) : undefined
  const rebuiltCashierIntervention = sanitizeKoreCashierIntervention(obj.cashierIntervention ?? obj.cashier_intervention)
  const rebuiltLane: 1 | 2 | null = obj.lane === 1 || obj.lane === '1' ? 1 : obj.lane === 2 || obj.lane === '2' ? 2 : null
  const clampRebuiltSub = (v: unknown): number => {
    const n = Number(v)
    if (!Number.isFinite(n)) return 1
    return Math.min(4, Math.max(1, Math.trunc(n)))
  }
  const maxRebuiltLineSub = lines.reduce((acc, l) => Math.max(acc, clampRebuiltSub(l.subOrder)), 1)
  const rebuiltActiveSubOrder = clampRebuiltSub(obj.activeSubOrder ?? obj.active_sub_order)
  const rebuiltExpectedSubOrders = Math.min(
    4,
    Math.max(clampRebuiltSub(obj.expectedSubOrders ?? obj.expected_sub_orders), rebuiltActiveSubOrder, maxRebuiltLineSub)
  )
  return {
    state: {
      lines,
      status: status as KoreOrderStatus,
      sessionKind: isDriverPickup ? 'driver_pickup' : 'customer_order',
      driverPickup: isDriverPickup || isHybridDriverOrder ? driverPickup : null,
      nextLineNumber: maxLine + 1,
      version: normalizedVersion,
      confirmedAtVersion: rebuiltConfirmedAtVersion,
      expectedSubOrders: rebuiltExpectedSubOrders,
      activeSubOrder: rebuiltActiveSubOrder,
      ...(rebuiltCancelReason ? { cancelReason: rebuiltCancelReason } : {}),
      ...(rebuiltCashierIntervention ? { cashierIntervention: rebuiltCashierIntervention } : {}),
      ...(rebuiltLane !== null ? { lane: rebuiltLane } : {})
    },
    errors
  }
}

const VALID_CASHIER_TRIGGER_SOURCES: ReadonlySet<KoreCashierTriggerSource> = new Set([
  'headset_signal',
  'cashier_mic_vad',
  'verbal_cue',
  'manual_button'
])

/** Sanea y normaliza el objeto `KoreCashierInterventionMeta` sin lanzar excepciones ante entradas arbitrarias. */
export function sanitizeKoreCashierIntervention(raw: unknown): KoreCashierInterventionMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const rawSource = String(obj.triggerSource ?? obj.trigger_source ?? '').trim() as KoreCashierTriggerSource
  const triggerSource: KoreCashierTriggerSource | null = VALID_CASHIER_TRIGGER_SOURCES.has(rawSource) ? rawSource : null

  const rawAt = obj.triggeredAt ?? obj.triggered_at
  let triggeredAt: string | null = null
  if (typeof rawAt === 'string' && rawAt.trim()) {
    const d = new Date(rawAt.trim())
    if (Number.isFinite(d.getTime())) triggeredAt = d.toISOString()
  }

  const rawResumed = Number(obj.resumedToKoreCount ?? obj.resumed_to_kore_count ?? 0)
  const resumedToKoreCount = Number.isFinite(rawResumed) && rawResumed > 0 ? Math.min(500, Math.trunc(rawResumed)) : 0

  const rawTurns = Number(obj.cashierTurnCount ?? obj.cashier_turn_count ?? 0)
  const cashierTurnCount = Number.isFinite(rawTurns) && rawTurns > 0 ? Math.min(1000, Math.trunc(rawTurns)) : 0

  const triggered = Boolean(obj.triggered) || triggerSource !== null || cashierTurnCount > 0

  return {
    triggered,
    triggerSource: triggered ? triggerSource : null,
    triggeredAt: triggered ? triggeredAt : null,
    resumedToKoreCount,
    cashierTurnCount
  }
}

export interface KoreCashierTakeoverDetectOptions {
  lastKoreText?: string
  msSinceLastKoreSpeech?: number
  snrHp85Db?: number
  lowRumbleRatioDb?: number
  /** Legacy compatibility flags (`KoreDriveThruSimulator` & `v1639..v1655` regression suites). */
  allowCashierQuestions?: boolean
  allowShortCashierPrompts?: boolean
}

const CUSTOMER_TAKEOVER_VETO_START_RE =
  /^(?:quiero|quisiera|puedo|podria|vamos\s+a|voy\s+a|me\s+(?:dejas?|das?|da|pones?|pone|regalas?|puede|puedes|cobran?)|dejame\s+ver|no\s+se\s+si|amor|mi\s+amor|babe|baby|honey|mij[oa]|viejo|vieja|apa|ama|bro|carnal|compa|entonces|me\s+dijo|cuanto|tiene|tienen|tienes|que\s+carnes|cual\s+es\s+la\s+diferencia|whats?\s+the\s+difference|let\s+me\s+(?:get|have|see|ask|check)|can\s+i\s+(?:get|have|order|pull|add|pay)|could\s+i|may\s+i\s+(?:get|have|order|add|pay)|do\s+i|do\s+you\s+(?:guys\s+)?(?:have|sell|carry)|are\s+(?:the|your)\s+(?:drinks?|aguas?|sodas?|burritos?|quesadillas?|plates?|tacos?)|how\s+much|should\s+i|so\s+i|i\s+(?:want|need)|im\s+(?:going|pulling|picking|here)|id\s+like)\b/

const CUSTOMER_TAKEOVER_VETO_ANYWHERE_RE =
  /\b(?:voy\s+a\s+(?:ir|pasar)|i\s*m\s+(?:going|pulling)|puedo\s+(?:pasar\s+a\s+la\s+ventan|ir\s+a\s+un)|puede\s+dar|(?<!\bwhat\s+)(?:can|could)\s+i\s+(?:get|have|order|add|pay)(?!\s+started\b|\s+for\s+you\b)|let\s+me\s+(?:get|have|see\s+if|ask|check)|dejame\s+ver\s+si|en\s+cual\s+ventan|which\s+window\s+do\s+i|me\s+cobran|se\s+paga|(?:te|le|les)\s+pago|pago\s+en\s+la\s+ventan|en\s+la\s+ventan(?:a|illa)\s+(?:te|le|les)?\s*pago|(?:tienen|venden|manejan|hay)\s+(?!suadero\b|birria\b|tripa\b)|do\s+you\s+(?:guys\s+)?(?:have|sell|carry)|diferencia\s+entre|difference\s+between|cual\s+es\s+la\s+diferencia|whats?\s+the\s+difference|no\s+se\s+si\s+(?:pedir|ordenar|querer)|(?:el|la|los|las)\s+(?:platos?|quesadillas?|mulitas?|burritos?|tacos?|tortas?|sopes?|aguas?(?:\s+frescas?)?|bebidas?|sodas?|refrescos?)\s+(?:viene[n]?|trae[n]?|lleva[n]?|son|es)\b|(?:are|do)\s+(?:the|your)\s+(?:drinks?|aguas?|sodas?|burritos?|quesadillas?|plates?|tacos?)\b|cuanto\s+(?:cuesta|vale|es\s+(?:mi|el)\s+total|seria)|how\s+much\s+(?:is|does|for)|(?:amor|babe|baby|honey|mij[oa]|viejo|vieja)\s+(?:vas|quieres|do\s+you|algo|anything)|vas\s+a\s+querer|quieres\s+algo|quieren\s+algo\s+mas|y\s+a\s+el\s+que\s+le\s+damos)\b/

const CUSTOMER_DECLARATIVE_CLOSING_VETO_RE =
  /^(?:(?:si|no|ya|okay|ok|bueno)\s+)?(?:eso\s+)?(?:seria|es)\s+todo(?:\s+por\s+hoy)?(?:\s+gracias)?$/

// Familias 1–3: saludos, tomas de orden y despachos a ventanilla 100% exclusivos de cajeras de #6 LA Central
const CASHIER_STRONG_SPEECH_ACT_FAMILIES_1_TO_3: readonly RegExp[] = [
  // Family 1 — Cashier Store Greetings & Explicit Takeover Announcements
  /\b(?:bienvenid[oa]s?\s+a\s+tacos\s+gavilan|welcome\s+to\s+tacos\s+gavilan)\b/,
  /\btacos\s+gavilan\s+(?:a\s+sus\s+ordenes|buenos\s+dias|buenas\s+tardes|buenas\s+noches|(?:en\s+que|como|que)\s+(?:le|te)\s+puedo\s+(?:ayudar|servir|ordenar|ofrecer)|(?:le|te)\s+puedo\s+tomar\s+su\s+orden|que\s+va\s+a\s+(?:ordenar|llevar|pedir)|(?:may|can)\s+i\s+(?:take\s+your\s+order|help\s+you)|how\s+(?:can|may)\s+i\s+help\s+you)\b/,
  /\b(?:yo\s+(?:le|te)\s+(?:tomo|ayudo|atiendo)|adelante\s+(?:con\s+su\s+orden|le\s+escucho|gracias|por\s+favor)|digame\s+su\s+orden|(?:le|te)\s+(?:tomo|atiendo)\s+(?:su\s+orden|por\s+aqui|aca)|me\s+repite\s+su\s+orden|(?:le|te)\s+puedo\s+(?:tomar\s+su\s+orden|ofrecer|ayudar)|cual\s+es\s+su\s+orden|enseguida\s+le\s+atiende|a\s+team\s+member\s+will\s+be\s+right\s+with\s+you)\b/,
  /\b(?:disculp[ea]\s+)?le\s+habl[oa]\s+(?:de|desde)\s+(?:la\s+)?(?:caja|ventana|ventanilla|adentro)\b/,
  /\b(?:aqui|aca)\s+(?:le\s+)?(?:habla|atiende)\s+(?:la\s+|el\s+)?(?:cajer[oa]|encargad[oa]|manager|gerente)\b/,
  /\bsoy\s+(?:la\s+|el\s+)?cajer[oa]\b/,
  /\ble\s+atiend[eo]\s+(?:aqui\s+)?en\s+(?:la\s+)?(?:primera\s+|segunda\s+)?(?:ventana|ventanilla|caja)\b/,
  /\b(?:aqui|aca)\s+en\s+(?:la\s+)?(?:primera\s+|segunda\s+)?(?:ventana|ventanilla)\s+(?:yo\s+)?(?:le|te)\s+(?:ayudo|atiendo|checo|cobro|tomo)\b/,
  /\b(?:permitame|espereme|dame)\s+un\s+(?:momento|momentito|segundo)\s*(?:aqui|aca|yo)\s+(?:le|te)\s+(?:ayudo|atiendo|tomo\s+(?:su|la)\s+orden)\b/,
  /\b(?:yo\s+le|yo\s+te|aqui\s+le|aqui\s+te)\s+tomo\s+(?:su|tu|la)\s+orden\b/,
  /\bno\s+le\s+haga\s+caso\s+a\s+la\s+(?:grabadora|maquina|asistente)\b/,
  /\b(?:this\s+is\s+(?:the\s+)?cashier|cashier\s+here|im\s+the\s+cashier|i\s+am\s+the\s+cashier|speaking\s+from\s+the\s+window)\b/,
  /\b(?:one\s+moment|just\s+a\s+moment|hold\s+on)\s+(?:please\s+)?(?:ill|i\s+will|let\s+me)\s+help\s+you\s+at\s+the\s+(?:first\s+)?window\b/,
  /\b(?:ill|i\s+will|let\s+me)\s+take\s+your\s+order\s+(?:from\s+here|myself|at\s+the\s+window)\b/,
  /^(?:i\s+got\s+it|i\s+have\s+it|go\s+ahead\s+im\s+listening|hello\s+go\s+ahead|okay\s+ya\s+se\s+la\s+tomo|ya\s+se\s+la\s+tomo|yo\s+se\s+la\s+tomo)$/,
  /^(?:okay|ok|okey|si|bueno)\s+tiene\s+(?:un|una|dos|tres|cuatro|\d+)\s+(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|champurrados?)\b/,
  /\b(?:disculpe|perdon)\s+(?:habia\s+dicho|dijo\s+que)\b/,
  /\b(?:los|las|sus)\s+(?:tacos?|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?)\s+vienen\s+(?:plain|solos?|con\s+todo|sin\s+nada)\b/,

  // Family 2 — Cashier Order-Taking Prompts (ES + EN)
  /\b(?:que\s+(?:va\s+a\s+(?:llevar|querer|ordenar|pedir|ser|agregar)|(?:le|les|te)\s+(?:damos|pongo|ponemos|servimos|ofrezco|agrego|podemos\s+(?:servir|dar|ayudar|ofrecer)|puedo\s+(?:dar|servir|ayudar|ofrecer|ordenar))|mas\s+(?:le|les|te)\s+(?:gustaria|pongo|agrego|doy|damos|sirvo)|(?:le|les)\s+gustaria\s+(?:ordenar|agregar)|se\s+(?:le|les)\s+ofrece)|(?:en\s+que|como|con\s+que)\s+(?:le|les|te)\s+(?:puedo|podemos)\s+(?:ayudar|servir)|como\s+(?:puedo|podemos)\s+ayudarle|(?:(?:le|les)\s+gustaria|gusta)\s+agregar\s+(?:algo|alguna?\s+bebida|algun)|(?:le|te)\s+agrego\s+algo\s+mas|algo\s+mas\s+que\s+(?:le|les|te)\s+(?:pueda|podamos)\s+(?:agregar|dar|servir|ofrecer)|(?:voy\s+a\s+repetir(?:le)?|(?:le|te)\s+repito)\s+(?:su|tu|la)\s+orden)\b/,
  /\bde\s+que\s+carne\s+(?:lo|la|los|las|le)\s+(?:quiere|prefiere|gustaria|pongo|doy)\b/,
  /\b(?:what\s+can\s+(?:i|we)\s+get(?:\s+started)?(?:\s+for\s+you)?|where\s+can\s+i\s+get\s+started|what\s+would\s+you\s+like\s+to\s+get\s+started|anything\s+else\s+i\s+can\s+get|(?:may|can)\s+i\s+(?:take\s+your\s+order|help\s+you)|go\s+ahead\s+with\s+your\s+order|i\s*(?:ll|will|can)\s+(?:take\s+your\s+order|help\s+you)|how\s+(?:can|may)\s+i\s+help\s+you|which\s+meat\s+(?:would\s+you\s+like|do\s+you\s+want)|let\s+me\s+(?:repeat|read\s+back)\s+your\s+order)\b/,

  // Family 3 — Cashier Window Sendoffs & Window Price Quotes (100% Cashier-Exclusive)
  /\b(?:(?:pase|pasele|pasale|avance|avancele|avanzale|acerquese|vengase)\s+(?:aqui\s+|por\s+favor\s+)?a\s+la\s+(?:primera\s+|segunda\s+|siguiente\s+)?ventan(?:a|illa)|pasele\s+por\s+favor|(?:gracias|okay|ok|listo|perfecto)\s+(?:pase\s+)?(?:en\s+la\s+|a\s+la\s+)?(?:primera\s+|segunda\s+|siguiente\s+)?ventan(?:a|illa)|(?:en|a)\s+la\s+(?:primera\s+|segunda\s+|siguiente\s+)?ventan(?:a|illa)\s+(?:por\s+favor|gracias)|^(?:(?:en|a)\s+la\s+)?(?:primera|segunda|siguiente)\s+ventan(?:a|illa)(?:\s+(?:por\s+favor|gracias))?$|aca\s+(?:en\s+la\s+ventan(?:a|illa)|adelante)|(?:le|te)\s+(?:cobro|doy\s+(?:su|el)\s+total)\s+en\s+la\s+ventan(?:a|illa)|(?:lo|le|los|les)\s+esperamos\s+en\s+la\s+ventan(?:a|illa)|(?:su\s+total\s+(?:es|seria)(?:\s+de)?|(?:son|van\s+a\s+ser|serian)\s+\d+(?:\s+con\s+\d+|\s+dolares)?\s+en\s+la\s+ventan(?:a|illa)))\b/,
  /\b(?:(?:please\s+|go\s+ahead\s+and\s+)?pull\s+(?:up|forward|around)(?:\s+to\s+the\s+(?:first\s+|second\s+|1st\s+|2nd\s+|next\s+)?window|\s+please|\s+thank\s+you|\s+thanks)?|(?:thank\s+you|thanks|okay|all\s+set)\s+(?:please\s+)?(?:first|second|next)\s+window|^(?:first|second|next)\s+window(?:\s+(?:please|thank\s+you|thanks))?$|see\s+you\s+at\s+the\s+window|(?:your\s+total\s+(?:is|will\s+be)|that\s*(?:ll|\s+will)\s+be)\s+\$?\d+(?:\.\d{2})?(?:\s+(?:at\s+the\s+window|in\s+the\s+window))?)\b/
]

// Family 4A — Cashier Dispatch / Slot / Closing Sentences (enabled when allowShortPrompts = true OR indoor headset snrHp85Db >= 22)
const CASHIER_FAMILY_4_DISPATCH_PATTERNS: readonly RegExp[] = [
  /\b(?:ahorita\s+se\s+lo\s+chec(?:o|amos)|dejeme\s+checar(?:le)?|aqui\s+ya\s+(?:la|lo)\s+tengo|(?:seria|es)\s+todo\s+verdad|seria\s+todo\s+por\s+hoy|alguna\s+bebida\s+o\s+postre|(?:lo|la|los|las)\s+prefiere\s+(?:regular\s+o\s+super|mediana?s?\s+o\s+grandes?|mediano?s?\s+o\s+grandes?)|would\s+you\s+like\s+(?:that|your)\s+[\w\s]{2,25}\bregular\s+or\s+super|su\s+orden\s+ya\s+lleva\s+sus\s+condimentos|ya\s+lleva\s+sus\s+condimentos|tomese\s+su\s+tiempo\s+cuando\s+guste|take\s+your\s+time.*when(?:ever)?\s+you\s*re\s+ready)\b/,
  /^(?:y\s+)?algo\s+(?:mas|de\s+tomar)$/,
  /^(?:lo\s+prefiere\s+|la\s+prefiere\s+)?(?:regular\s+o\s+super|mediana?\s+o\s+grande|salsa\s+verde\s+o\s+(?:salsa\s+)?roja|con\s+todo\s+o\s+aparte)$/,
  /^(?:en\s+)?(?:tortillas?\s+de\s+)?(?:maiz\s+o\s+(?:de\s+)?harina|harina\s+o\s+(?:de\s+)?maiz)$/,
  /^(?:anything\s+else|anything\s+to\s+drink|regular\s+or\s+super|medium\s+or\s+large|green\s+or\s+red\s+salsa|corn\s+or\s+flour(?:\s+tortillas?)?|flour\s+or\s+corn(?:\s+tortillas?)?)$/
]

// Family 4B — Trailing/standalone cashier prompts when raw includes '?'/'¿' or indoor headset acoustic boost (snrHp85Db >= 22)
const CASHIER_FAMILY_4_TRAILING_QUESTION_RE =
  /(?:^|\s)(?:algo\s+mas(?:\s+para\s+su\s+orden|\s+que\s+le\s+agregue)?|ydigame\s+que\s+mas|digame\s+que\s+mas|que\s+mas\s+le\s+(?:pongo|doy|agrego|servimos)|desea\s+(?:ordenar\s+)?algo\s+mas|anything\s+else(?:\s+for\s+(?:you|your\s+order))?|do\s+you\s+want\s+anything\s+else|would\s+you\s+like\s+anything\s+else|any\s+drink\s+or\s+dessert|whats\s+gonna\s+be\s+your\s+drink|what\s+to\s+drink|flour\s+or\s+corn(?:\s+tortillas?)?|corn\s+or\s+flour(?:\s+tortillas?)?|de\s+maiz\s+o\s+(?:de\s+)?harina|maiz\s+o\s+(?:de\s+)?harina|harina\s+o\s+(?:de\s+)?maiz|medium\s+or\s+large|mediana?\s+o\s+grande|regular\s+or\s+super|regular\s+o\s+super|(?:con|de)\s+que\s+carne(?:\s+le\s+gustaria|\s+la\s+\w+|\s+el\s+\w+)?)$/

/**
 * Backward-compatible Contract `EB-1` cashier verbal takeover detector:
 * - Supports 1-arg `(text)`, 2/3-arg `(text, allowShortPrompts, opts)`, and legacy `(text, opts)` callers.
 * - Step 0: Mandatory self-echo suicide veto when `opts.lastKoreText` was spoken `< 3,500 ms` ago.
 * - Step 1: Evaluates with ZERO `?`/`¿` hard kill-switch across the 4 `#6 LA Central` cashier speech-act families.
 * - Step 2: Enforces `CUSTOMER_TAKEOVER_VETO_RE` (`< 0.2%` customer false-positive rate).
 */
export function detectKoreCashierVerbalTakeoverCue(
  text: string,
  allowShortPrompts?: boolean,
  opts?: KoreCashierTakeoverDetectOptions
): boolean
export function detectKoreCashierVerbalTakeoverCue(
  text: string,
  opts?: KoreCashierTakeoverDetectOptions
): boolean
export function detectKoreCashierVerbalTakeoverCue(
  text: string,
  allowShortPromptsOrOpts: boolean | KoreCashierTakeoverDetectOptions = true,
  maybeOpts?: KoreCashierTakeoverDetectOptions
): boolean {
  const raw = String(text ?? '').trim()
  if (!raw) return false

  const resolvedOpts: KoreCashierTakeoverDetectOptions | undefined =
    typeof allowShortPromptsOrOpts === 'object' && allowShortPromptsOrOpts !== null
      ? allowShortPromptsOrOpts
      : maybeOpts

  const effectiveAllowShort: boolean =
    typeof allowShortPromptsOrOpts === 'boolean'
      ? allowShortPromptsOrOpts
      : typeof resolvedOpts?.allowShortCashierPrompts === 'boolean'
        ? resolvedOpts.allowShortCashierPrompts
        : true

  const hasIndoorHeadsetBoost =
    typeof resolvedOpts?.snrHp85Db === 'number' &&
    Number.isFinite(resolvedOpts.snrHp85Db) &&
    resolvedOpts.snrHp85Db >= 22 &&
    (resolvedOpts.lowRumbleRatioDb === undefined || resolvedOpts.lowRumbleRatioDb <= 14)

  const minLen = effectiveAllowShort || hasIndoorHeadsetBoost ? 7 : 11
  if (raw.length < minLen) return false

  let norm = normalizeKoreText(raw)
  if (!norm) return false

  // Step 0 — Mandatory Self-Echo Suicide Veto (wave2_shard_62 #9 & #35 fix!)
  if (resolvedOpts?.lastKoreText && (resolvedOpts.msSinceLastKoreSpeech ?? 0) < 3_500) {
    const lastNorm = normalizeKoreText(resolvedOpts.lastKoreText)
    if (lastNorm) {
      if (norm.length >= 4 && lastNorm.includes(norm)) {
        return false
      }
      const normWords = norm.split(' ').filter(Boolean)
      const lastWords = lastNorm.split(' ').filter(Boolean)
      if (normWords.length >= 2 && lastWords.length > 0) {
        const lastSet = new Set(lastWords)
        let overlap = 0
        for (const w of normWords) {
          if (lastSet.has(w)) overlap++
        }
        if (overlap / normWords.length >= 0.75) {
          return false
        }
        // Strip loudspeaker tail-echo prefix when customer speaks right over Kora's trailing question ("¿Qué más le pongo? Un horchata grande.")
        const maxTail = Math.min(6, lastWords.length, normWords.length - 1)
        for (let k = maxTail; k >= 2; k--) {
          const tailPhrase = lastWords.slice(lastWords.length - k).join(' ')
          if (norm.startsWith(tailPhrase + ' ')) {
            norm = norm.slice(tailPhrase.length).trim()
            break
          }
        }
        if (!norm || norm.length < minLen) return false
      }
    }
  }

  // Hybrid loudspeaker tail-echo + customer food request in a single transcript ("[Kora question]? Un horchata grande.")
  if (
    /\?\s*¿?\s*(?:y\s+|and\s+)?(?:un|una|unos|unas|dos|tres|cuatro|cinco|seis|\d+|one|two|three|four|quiero|quisiera|dame|me\s+da|puedo|can\s+i|let\s+me|i\s+want)\s+[a-záéíóúñ]{3,}/i.test(
      raw
    )
  ) {
    return false
  }

  // Step 2A — Customer Veto Guard (<0.2% FP guarantee)
  const hasQuestionPunct = raw.includes('?') || raw.includes('¿')
  if (CUSTOMER_TAKEOVER_VETO_START_RE.test(norm) || CUSTOMER_TAKEOVER_VETO_ANYWHERE_RE.test(norm)) {
    return false
  }
  // Customer window confirmation questions ("Okay, ¿a la ventanilla?", "Gracias, ¿a la primera ventana?", "Thank you, next window?", "Okay, first window?")
  // are interrogative, whereas cashier window sendoffs ("Pase a la ventanilla", "First window please") are imperative/declarative.
  if (
    hasQuestionPunct &&
    /\b(?:ventan(?:a|illa)|window)\b/.test(norm) &&
    !/\b(?:le\s+habl[oa]|le\s+atiend[eo]|speaking\s+from|cashier|cajer[oa]|tomo\s+su\s+orden|take\s+your\s+order)\b/.test(norm)
  ) {
    return false
  }
  if (!hasQuestionPunct && CUSTOMER_DECLARATIVE_CLOSING_VETO_RE.test(norm)) {
    return false
  }

  // Step 2B — Families 1–3 (Always active unless legacy caller explicitly disabled cashier questions on pure question)
  const allowQuestions = resolvedOpts?.allowCashierQuestions !== false
  if (allowQuestions || !hasQuestionPunct) {
    if (CASHIER_STRONG_SPEECH_ACT_FAMILIES_1_TO_3.some((re) => re.test(norm))) {
      return true
    }
  }

  // Step 2C — Family 4 (Short / Dispatch / Slot / Closing prompts)
  if (effectiveAllowShort || hasIndoorHeadsetBoost) {
    if (CASHIER_FAMILY_4_DISPATCH_PATTERNS.some((re) => re.test(norm))) {
      return true
    }
    if ((hasQuestionPunct || hasIndoorHeadsetBoost) && CASHIER_FAMILY_4_TRAILING_QUESTION_RE.test(norm)) {
      return true
    }
  }

  return false
}

/**
 * Señal silenciosa enviada vía `realtimeInput.text` en el milisegundo en que se detecta apertura de línea `A1` del headset
 * de cajera: ordena a Gemini guardar silencio total y no invocar herramientas mientras sigue activo `inputAudioTranscription`.
 */
export const KORE_HUMAN_TAKEOVER_OBSERVER_CUE: Readonly<Record<'es' | 'en', string>> = Object.freeze({
  es: '[CONTROL HUMANO ACTIVO — CAJERA EN LÍNEA A1]: La cajera de Tacos Gavilan abrió su línea de headset hacia la bocina exterior para atender directamente al cliente. GUARDA SILENCIO ABSOLUTO E INMEDIATO: NO emitas audio, NO respondas con texto y NO llames ninguna herramienta (add_item, add_items, update_item, remove_item, confirm_order, cancel_order, end_session ni register_driver_pickup) hasta recibir "[FIN DE INTERVENCIÓN DE CAJERA — RETOMA KORE]". Continúa escuchando en silencio únicamente para transcribir la conversación.',
  en: '[HUMAN CASHIER TAKEOVER ACTIVE — HEADSET LINE A1 OPEN]: The Tacos Gavilan cashier opened their headset line to the outside speaker to assist the customer directly. REMAIN COMPLETELY SILENT IMMEDIATELY: output ZERO audio, ZERO text, and DO NOT call any tools (add_item, add_items, update_item, remove_item, confirm_order, cancel_order, end_session, or register_driver_pickup) until you receive "[CASHIER TAKEOVER ENDED — KORE RESUME]". Continue passive listening only for live transcription.'
})

/**
 * Construye la instrucción enviada a Gemini cuando la cajera cierra su línea `A1` y devuelve el turno a Kore,
 * inyectando el resumen transcrito de lo acordado durante la intervención humana.
 */
export function buildKoreHumanTakeoverReleaseCue(lang: 'es' | 'en', transcriptSummary?: string): string {
  const cleanSummary = String(transcriptSummary ?? '')
    .replace(/\u0000/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 900)

  if (lang === 'en') {
    const summaryClause = cleanSummary
      ? ` Summary of what was spoken during the cashier's assistance: "${cleanSummary}".`
      : ''
    return `[CASHIER TAKEOVER ENDED — KORE RESUME]: The cashier finished speaking on the headset and returned control to you.${summaryClause} Resume assisting the customer naturally and briefly in 100% ENGLISH without repeating from scratch what the cashier already resolved.`
  }

  const summaryClause = cleanSummary
    ? ` Resumen de lo hablado durante la asistencia de la cajera: "${cleanSummary}".`
    : ''
  return `[FIN DE INTERVENCIÓN DE CAJERA — RETOMA KORE]: La cajera terminó su intervención por headset y te devolvió el turno.${summaryClause} Retoma la atención al cliente de forma breve y cálida 100% en ESPAÑOL sin repetir desde cero lo que la cajera ya resolvió.`
}
