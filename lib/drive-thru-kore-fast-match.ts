/**
 * @module lib/drive-thru-kore-fast-match
 * @description Motor PURO e isomórfico (servidor + navegador, cero imports `node:*` ni Supabase) que empata en `< 1 ms`
 * el resultado de cualquier herramienta (`applyKoreTool` / `driver-lookup`) de "Kore Drive-Thru" contra el banco expandido 4x
 * de **`139` situaciones comunes bilingües (`+ 4` bienvenidas por tienda = `143` situaciones = `286` audios `Kore 3.8` ES/EN)**
 * derivadas de la minería profunda sobre los **6,408 tickets detallados de Toast (`toast_ticket_consumption_snapshots` con
 * `dining_option_name = 'Drive Thru'`)** y las **400,400+ órdenes históricas de `dt_orders`**.
 *
 * @businessRules
 * - **Cero intercepción de `confirm_order`**: `confirm_order` NUNCA se reemplaza por un clip fijo porque debe leer en vivo
 *   los artículos exactos y modificadores solicitados (sin leer el total en dólares en el poste por regla vigente 2026-12-11).
 * - **Aclaraciones inmediatas por familia (`17` `clarify_*`)**: cubre *"¿Su burrito lo prefiere Regular o Super?"*,
 *   quesadilla/mulita Regular o Super, elección de carne en tacos/tortas/sopes/platos, tamaño de horchata/jamaica/aguas frescas
 *   (`Mediana, grande o de galón`), tamaño y sabor de refrescos (`Mediana o grande`, más `clarify_no_small_drink` cuando piden
 *   tamaño *"chico/small"* aclarando en `< 10 ms` que el tamaño inicial es Mediana de `22 oz`), 3 tacos de `Taco Plate`
 *   y tortillas de `Plato` (`Super Nachos` auto-aplica `Queso on the chips` $0.00 sin preguntar).
 * - **Platillos individuales × cantidades reales (`83` `TOP_SINGLE_LINE_ACKS`) + Combos de 2 líneas (`10` `TOP_TWO_LINE_COMBO_ACKS`)
 *   + Modificadores (`8` `mod_*`) + Acuses rotativos (`6` `added_ack_*` + `2` `removed_ack_*`)**: todos validados 1:1 contra
 *   los nombres exactos de `app_menu_cache` y las cortesías `$0.00` (`Cebolla Asada (Cortesía)`, `Frijol de la Olla (Cortesía)`).
 * - **Situaciones operativas (`8` `ops`) y despedidas rotativas (`5` `sendoff`, `isTerminalSendoff`)**: corte de desayunos
 *   2:00 PM PT, redirección de EBT al comedor o aviso en ciudades sin EBT (`ebt_not_accepted_city`), estatus de repartidores
 *   hacia **Ventana 2** (`ready`, `preparing`, mixto y verificación en ventana) y despedidas cálidas rotativas (`end_session`).
 *
 * @dataFlow
 * - Servidor (`lib/drive-thru-kore-fast-clips.ts`): itera `KORE_FAST_CLIP_SPECS` para sintetizar y persistir el 100% de
 *   los clips `es` y `en` en Supabase Storage (`order-ready-tts`, voz `Kore 3.8` a 24 kHz) y servirlos de forma paginada
 *   segura (`<= 2.6 MB` por página, bajo el límite `4.5 MB` de Vercel) vía `GET /api/drive-thru/kore/fast-clips`.
 * - Navegador (`components/drive-thru/KoreDriveThruSimulator.tsx`): llama `matchKoreFastClipForToolOutcome(...)` dentro de
 *   `handleToolCall` y reproduce el `Float32Array` pre-decodificado en `< 10 ms` sin superposición de voz.
 *
 * @notes
 * - Módulo 100% determinista, inmutable y libre de efectos secundarios (`KORE_FAST_CLIP_SPECS.length === 139`).
 * - Fase 19 (`cb6234d1`): `matchKoreFastClipForToolOutcome` soporta `customerTurnText` opcional y omite el acuse parcial
 *   cuando `hasUnresolvedCompoundOrderItems(customerTurnText, newlyAdded.length) === true` (ej. `"Quiero un taco de asada y dos burritos"`).
 * - Blindaje Fast-Match (`2026-12-14`): exporta `hasSimultaneousHoldCompanionOrQuestion` detectando preguntas con o sin `¿?`,
 *   evalúa guardias de espera/pregunta y `hasUnresolvedCompoundOrderItems(turn, 0)` también en `res.ok === false` (`clarify_*`),
 *   evita `clarify_plato_tortillas` cuando faltan múltiples grupos obligatorios (`Huevos Rancheros` -> `Huevos Modifiers` + `Tortillas`),
 *   suprime `item_ack` ante cierre simultáneo (`"es todo"`), `driverPickup` híbrido, órdenes separadas o modificadores no reflejados,
 *   suprime clips `ops` de `register_driver_pickup` si el conductor también pide comida/bebida o hace otra pregunta (`A20`),
 *   y en `end_session` devuelve `null` cuando `ebt_cancel_go_inside`/`ebt_not_accepted_city` ya sonó o `cancelReason` es EBT (`A19`).
 * - Blindaje Forense Ola 2 (`2026-12-15`):
 *   * Exporta `customerAskedOrderTotal` y alias `matchKoreFastClip`; suprime el 100% de clips (incluyendo `end_session` y `cancel_order`)
 *     cuando el cliente pregunta el total/costo (`"¿Cuánto va a ser?"`, `"¿Cuánto es?"`, `"How much is that?"`) o formula preguntas abiertas
 *     de horario/días (`Miércoles`/`Miercoles`, `Sábado`/`Sabado`), dirección/ubicación o menú (con o sin `¿?` ni apóstrofos STT).
 *   * Aislamiento estricto Ventana 1 vs Ventana 2 en `end_session`: jamás devuelve `sendoff_window1*` a un `driver_pickup` puro
 *     (ni por sobrecarga posicional ni con `reason` distinto a `driver_dispatched`) y jamás devuelve `sendoff_window2_driver`
 *     a un cliente de comida (`customer_order` / líneas de comida).
 *   * Bloquea cualquier `breakfast_closed_2pm`, `clarify_*` o `item_ack` ante referencias a `Tripa`, `Chilaquiles`, carnes no vendidas
 *     o refrescos ajenos (`Pepsi`, `Dr Pepper`), exige familias homogéneas entre `Plato` y `Taco Plate`, y protege condimentos omitidos
 *     en `Coffee` (`azúcar/crema/splenda`), `Sope` (`queso fresco/dorado`) y preparación especial.
 * - TEG-KoreNative v1.7.0 (Module E — `2026-12-31`):
 *   * Reemplaza los `98` prefijos informales `"¡Listo, ..."` en `KORE_FAST_CLIP_SPECS` por acuses formales de cajera Tacos Gavilan
 *     (`"¡Muy bien, ..."` / `"¡Perfecto, ..."`) y unifica despachos de recolección a `"la ventanilla"` / `"the window"` para `#6 LA Central`.
 */

import type { KoreOrderLine, KoreOrderState } from '@/lib/drive-thru-kore-order'
import {
  detectKoreCustomerHoldRequest,
  detectKoreInCarCompanionConsultation,
  extractMentionedOrderCategories,
  hasUnresolvedCompoundOrderItems,
  normalizeKoreCustomerSpeech
} from '@/lib/kore-shared-speech'

export type KoreFastClipCategory = 'clarify' | 'item_ack' | 'ops' | 'sendoff'

export interface KoreFastClipSpec {
  clipId: string
  category: KoreFastClipCategory
  textEs: string
  textEn: string
  isTerminalSendoff?: boolean
}

export interface KoreFastClipMatch {
  clipId: string
  textEs: string
  textEn: string
  /** Texto exacto en el idioma activo (`lang`) de la sesión. */
  text: string
  isTerminalSendoff?: boolean
}

export const KORE_FAST_CLIP_SPECS: ReadonlyArray<KoreFastClipSpec> = Object.freeze([
  // =========================================================================
  // 1) ACLARACIONES INMEDIATAS POR FAMILIA (`clarify` — 17 situaciones)
  // =========================================================================
  {
    clipId: 'clarify_regular_or_super',
    category: 'clarify',
    textEs: '¿Regular o Super?',
    textEn: 'Regular or Super?'
  },
  {
    clipId: 'clarify_regular_or_super_and_meat',
    category: 'clarify',
    textEs: '¿Regular o Super, y de qué carne?',
    textEn: 'Regular or Super, and what meat would you like?'
  },
  {
    clipId: 'clarify_burrito_reg_or_super',
    category: 'clarify',
    textEs: '¿Su burrito lo prefiere Regular o Super?',
    textEn: 'Would you like your burrito Regular or Super?'
  },
  {
    clipId: 'clarify_quesadilla_reg_or_super',
    category: 'clarify',
    textEs: '¿Su quesadilla la prefiere Regular o Super?',
    textEn: 'Would you like your quesadilla Regular or Super?'
  },
  {
    clipId: 'clarify_mulita_reg_or_super',
    category: 'clarify',
    textEs: '¿Su mulita la prefiere Regular o Super?',
    textEn: 'Would you like your mulita Regular or Super?'
  },
  {
    clipId: 'clarify_meat',
    category: 'clarify',
    textEs: '¿De qué carne lo prefiere? Tenemos asada, pastor, pollo, cabeza, lengua, buche, chorizo y carnitas.',
    textEn: 'What meat would you like? Asada, pastor, chicken, cabeza, lengua, buche, chorizo, or carnitas?'
  },
  {
    clipId: 'clarify_tacos_meat',
    category: 'clarify',
    textEs: '¿De qué carne le ponemos sus tacos? Tenemos asada, pastor, pollo, cabeza, lengua, buche, chorizo y carnitas.',
    textEn: 'What meat would you like on your tacos? Asada, pastor, chicken, cabeza, lengua, buche, chorizo, or carnitas?'
  },
  {
    clipId: 'clarify_torta_meat',
    category: 'clarify',
    textEs: '¿De qué carne le gustaría su torta? También tenemos Cubana y de milanesa.',
    textEn: 'What meat would you like on your torta? We also have Torta Cubana and milanesa.'
  },
  {
    clipId: 'clarify_sope_meat',
    category: 'clarify',
    textEs: '¿De qué carne le preparamos su sope?',
    textEn: 'What meat would you like on your sope?'
  },
  {
    clipId: 'clarify_drink_size',
    category: 'clarify',
    textEs: '¿Mediana, grande o de galón?',
    textEn: 'Medium, large, or gallon?'
  },
  {
    clipId: 'clarify_horchata_size',
    category: 'clarify',
    textEs: '¿Su horchata la prefiere mediana, grande o de galón?',
    textEn: 'Would you like your horchata medium, large, or gallon?'
  },
  {
    clipId: 'clarify_jamaica_size',
    category: 'clarify',
    textEs: '¿Su agua de jamaica la prefiere mediana, grande o de galón?',
    textEn: 'Would you like your jamaica medium, large, or gallon?'
  },
  {
    clipId: 'clarify_soda_size',
    category: 'clarify',
    textEs: '¿Mediana o grande?',
    textEn: 'Medium or large?'
  },
  {
    clipId: 'clarify_soda_flavor',
    category: 'clarify',
    textEs: '¿Qué sabor de refresco le gustaría?',
    textEn: 'Which soda would you like?'
  },
  {
    clipId: 'clarify_no_small_drink',
    category: 'clarify',
    textEs: 'Nuestro primer tamaño de bebida es Mediana de 22 onzas, o Grande de 32 onzas. ¿Cuál prefiere?',
    textEn: 'Our starting drink size is Medium 22 ounce, or Large 32 ounce. Which would you like?'
  },
  {
    clipId: 'clarify_taco_plate_3',
    category: 'clarify',
    textEs: 'El plato incluye tres tacos, ¿de qué carne los prefiere?',
    textEn: 'The Taco Plate comes with three tacos—what meats would you like?'
  },
  {
    clipId: 'clarify_plato_tortillas',
    category: 'clarify',
    textEs: '¿Con tortillas de maíz o de harina?',
    textEn: 'Corn or flour tortillas?'
  },

  // =========================================================================
  // 2) SITUACIONES OPERATIVAS Y REPARTIDORES (`ops` — 8 situaciones)
  // =========================================================================
  {
    clipId: 'breakfast_closed_2pm',
    category: 'ops',
    textEs: 'Los desayunos se sirven de 6:00 de la mañana a 2:00 de la tarde; ¿le gustaría algo del menú regular, como burritos, tacos, quesadillas o tortas?',
    textEn: 'Breakfast is served from 6:00 AM to 2:00 PM—would you like something from our regular menu, like burritos, tacos, quesadillas, or tortas?'
  },
  {
    clipId: 'ebt_cancel_go_inside',
    category: 'ops',
    textEs: 'Con gusto le atendemos con EBT adentro en el mostrador del comedor. ¡Muchas gracias!',
    textEn: 'We will gladly help you with EBT inside at the dining-room counter. Thank you!'
  },
  {
    clipId: 'ebt_not_accepted_city',
    category: 'ops',
    textEs: 'En esta sucursal no contamos con terminal EBT; aceptamos efectivo, tarjeta, Apple Pay y Google Pay.',
    textEn: 'EBT is not available at this location; we accept cash, card, Apple Pay, and Google Pay.'
  },
  {
    clipId: 'driver_ready_win2_single',
    category: 'ops',
    textEs: '¡Su orden ya está lista! Pase a la ventanilla por favor.',
    textEn: 'Your order is ready! Please pull forward to the window.'
  },
  {
    clipId: 'driver_ready_win2_multi',
    category: 'ops',
    textEs: '¡Sus órdenes ya están listas! Pase a la ventanilla por favor.',
    textEn: 'Your orders are ready! Please pull forward to the window.'
  },
  {
    clipId: 'driver_preparing_win2',
    category: 'ops',
    textEs: 'Su orden está en preparación y empaque. Pase a la ventanilla por favor.',
    textEn: 'Your order is in preparation and packing. Please pull forward to the window.'
  },
  {
    clipId: 'driver_preparing_win2_multi',
    category: 'ops',
    textEs: 'Sus órdenes están en preparación y empaque. Pase a la ventanilla por favor.',
    textEn: 'Your orders are in preparation and packing. Please pull forward to the window.'
  },
  {
    clipId: 'driver_not_found_win2',
    category: 'ops',
    textEs: 'Pase por favor a la ventanilla para verificar su código de recolección con nuestro equipo.',
    textEn: 'Please pull forward to the window so our team can verify your pickup code.'
  },

  // =========================================================================
  // 3) DESPEDIDAS FINALES ROTATIVAS (`sendoff` — 5 situaciones)
  // =========================================================================
  {
    clipId: 'sendoff_window1',
    category: 'sendoff',
    textEs: '¡Perfecto, muchas gracias! Pase a la ventanilla por favor.',
    textEn: 'Awesome, thank you so much! Please pull forward to the window.',
    isTerminalSendoff: true
  },
  {
    clipId: 'sendoff_window1_v2',
    category: 'sendoff',
    textEs: '¡Excelente, muchas gracias por su preferencia! Avance a la ventanilla por favor.',
    textEn: 'Wonderful, thank you so much! Please pull forward to the window.',
    isTerminalSendoff: true
  },
  {
    clipId: 'sendoff_window1_v3',
    category: 'sendoff',
    textEs: '¡Muy bien, su orden quedó confirmada! Pase a la ventanilla por favor, ¡gracias!',
    textEn: 'All set, your order is confirmed! Please pull forward to the window, thank you!',
    isTerminalSendoff: true
  },
  {
    clipId: 'sendoff_window2_driver',
    category: 'sendoff',
    textEs: '¡Con gusto! Pase a la ventanilla por favor.',
    textEn: 'My pleasure! Please pull forward to the window.',
    isTerminalSendoff: true
  },
  {
    clipId: 'sendoff_cancelled',
    category: 'sendoff',
    textEs: '¡Muchas gracias, que tenga excelente día!',
    textEn: 'Thank you very much, have a great day!',
    isTerminalSendoff: true
  },

  // =========================================================================
  // 4) ACUSES UNIVERSALES, ELIMINACIÓN Y MODIFICADORES (`item_ack` — 16)
  // =========================================================================
  {
    clipId: 'added_ack_1',
    category: 'item_ack',
    textEs: '¡Perfecto, agregado! ¿Algo más?',
    textEn: 'Got it, added! Anything else?'
  },
  {
    clipId: 'added_ack_2',
    category: 'item_ack',
    textEs: '¡Perfecto, ya quedó! ¿Algo más?',
    textEn: 'Awesome, got that! Anything else?'
  },
  {
    clipId: 'added_ack_3',
    category: 'item_ack',
    textEs: '¡Con gusto, ya lo agregué! ¿Algo más?',
    textEn: 'My pleasure, added! Anything else?'
  },
  {
    clipId: 'added_ack_4',
    category: 'item_ack',
    textEs: '¡Claro que sí, anotado! ¿Algo más?',
    textEn: 'Sure thing, got it down! Anything else?'
  },
  {
    clipId: 'added_ack_5',
    category: 'item_ack',
    textEs: '¡Muy bien, agregado a su orden! ¿Le ponemos algo más?',
    textEn: 'Sounds good, added to your order! Anything else today?'
  },
  {
    clipId: 'added_ack_6',
    category: 'item_ack',
    textEs: '¡Excelente elección, ya quedó! ¿Algo más?',
    textEn: 'Great choice, added! Anything else for you?'
  },
  {
    clipId: 'removed_ack_1',
    category: 'item_ack',
    textEs: '¡Muy bien, ya lo quité! ¿Algo más?',
    textEn: 'Got it, removed! Anything else?'
  },
  {
    clipId: 'removed_ack_2',
    category: 'item_ack',
    textEs: '¡Claro, ya quedó eliminado de su orden! ¿Algo más?',
    textEn: 'Sure, removed from your order! Anything else?'
  },
  {
    clipId: 'mod_con_todo',
    category: 'item_ack',
    textEs: '¡Perfecto, con todo sin cargo! ¿Algo más?',
    textEn: 'Got it, with everything at no charge! Anything else?'
  },
  {
    clipId: 'mod_sin_cebolla',
    category: 'item_ack',
    textEs: '¡Anotado, sin cebolla! ¿Algo más?',
    textEn: 'Got it, no onions! Anything else?'
  },
  {
    clipId: 'mod_sin_cilantro',
    category: 'item_ack',
    textEs: '¡Anotado, sin cilantro! ¿Algo más?',
    textEn: 'Got it, no cilantro! Anything else?'
  },
  {
    clipId: 'mod_cebolla_asada_free',
    category: 'item_ack',
    textEs: '¡Claro, le agregué sus cebollitas asadas de cortesía! ¿Algo más?',
    textEn: 'Sure, added your complimentary grilled onions! Anything else?'
  },
  {
    clipId: 'mod_frijol_olla_free',
    category: 'item_ack',
    textEs: '¡Claro, le agregué sus frijoles de la olla de cortesía! ¿Algo más?',
    textEn: 'Sure, added your complimentary whole pot beans! Anything else?'
  },
  {
    clipId: 'mod_salsa_verde',
    category: 'item_ack',
    textEs: '¡Muy bien, con salsa verde! ¿Algo más?',
    textEn: 'Got it, with green salsa! Anything else?'
  },
  {
    clipId: 'mod_salsa_roja',
    category: 'item_ack',
    textEs: '¡Perfecto, con salsa roja! ¿Algo más?',
    textEn: 'Got it, with red salsa! Anything else?'
  },
  {
    clipId: 'mod_updated_generic',
    category: 'item_ack',
    textEs: '¡Muy bien, actualicé su platillo! ¿Algo más?',
    textEn: 'Got it, updated that for you! Anything else?'
  },

  // =========================================================================
  // 5) COMBOS REALES DE 2 LÍNEAS EN UN MISMO LOTE (`item_ack` — 10 combos)
  // =========================================================================
  {
    clipId: 'combo_taco_asada_pastor',
    category: 'item_ack',
    textEs: '¡Perfecto, tacos de asada y al pastor agregados! ¿Algo más?',
    textEn: 'Got it, asada and pastor tacos added! Anything else?'
  },
  {
    clipId: 'combo_taco_asada_pollo',
    category: 'item_ack',
    textEs: '¡Muy bien, tacos de asada y de pollo agregados! ¿Algo más?',
    textEn: 'Got it, asada and chicken tacos added! Anything else?'
  },
  {
    clipId: 'combo_taco_asada_cabeza',
    category: 'item_ack',
    textEs: '¡Perfecto, tacos de asada y de cabeza agregados! ¿Algo más?',
    textEn: 'Got it, asada and cabeza tacos added! Anything else?'
  },
  {
    clipId: 'combo_burrito_taco_asada',
    category: 'item_ack',
    textEs: '¡Muy bien, burrito regular de asada y orden de tacos de asada! ¿Algo más?',
    textEn: 'Got it, regular asada burrito and asada tacos added! Anything else?'
  },
  {
    clipId: 'combo_taco_asada_champurrado',
    category: 'item_ack',
    textEs: '¡Perfecto, orden de tacos de asada y champurrado agregados! ¿Algo más?',
    textEn: 'Got it, asada tacos and champurrado added! Anything else?'
  },
  {
    clipId: 'combo_taco_asada_lrg_horchata',
    category: 'item_ack',
    textEs: '¡Muy bien, tacos de asada y horchata grande agregados! ¿Algo más?',
    textEn: 'Got it, asada tacos and large horchata added! Anything else?'
  },
  {
    clipId: 'combo_burrito_asada_med_horchata',
    category: 'item_ack',
    textEs: '¡Perfecto, burrito regular de asada y horchata mediana! ¿Algo más?',
    textEn: 'Got it, regular asada burrito and medium horchata! Anything else?'
  },
  {
    clipId: 'combo_burrito_asada_lrg_horchata',
    category: 'item_ack',
    textEs: '¡Muy bien, burrito regular de asada y horchata grande! ¿Algo más?',
    textEn: 'Got it, regular asada burrito and large horchata! Anything else?'
  },
  {
    clipId: 'combo_super_burrito_asada_lrg_horchata',
    category: 'item_ack',
    textEs: '¡Perfecto, super burrito de asada y horchata grande! ¿Algo más?',
    textEn: 'Got it, super asada burrito and large horchata! Anything else?'
  },
  {
    clipId: 'combo_courtesy_beans_onions',
    category: 'item_ack',
    textEs: '¡Con gusto, sus frijoles de la olla y cebollitas asadas de cortesía! ¿Algo más?',
    textEn: 'My pleasure, added your complimentary pot beans and grilled onions! Anything else?'
  },

  // =========================================================================
  // 6) PLATILLOS INDIVIDUALES × CANTIDADES REALES DE DT (`item_ack` — 83)
  // =========================================================================
  // 6A. Tacos (30 pares reales)
  {
    clipId: 'ack_1_taco_asada',
    category: 'item_ack',
    textEs: '¡Muy bien, un taco de asada! ¿Algo más?',
    textEn: 'Got it, one asada taco! Anything else?'
  },
  {
    clipId: 'ack_2_tacos_asada',
    category: 'item_ack',
    textEs: '¡Perfecto, dos tacos de asada! ¿Algo más?',
    textEn: 'Got it, two asada tacos! Anything else?'
  },
  {
    clipId: 'ack_3_tacos_asada',
    category: 'item_ack',
    textEs: '¡Muy bien, tres tacos de asada! ¿Algo más?',
    textEn: 'Got it, three asada tacos! Anything else?'
  },
  {
    clipId: 'ack_4_tacos_asada',
    category: 'item_ack',
    textEs: '¡Perfecto, cuatro tacos de asada! ¿Algo más?',
    textEn: 'Got it, four asada tacos! Anything else?'
  },
  {
    clipId: 'ack_5_tacos_asada',
    category: 'item_ack',
    textEs: '¡Muy bien, cinco tacos de asada! ¿Algo más?',
    textEn: 'Got it, five asada tacos! Anything else?'
  },
  {
    clipId: 'ack_6_tacos_asada',
    category: 'item_ack',
    textEs: '¡Perfecto, seis tacos de asada! ¿Algo más?',
    textEn: 'Got it, six asada tacos! Anything else?'
  },
  {
    clipId: 'ack_8_tacos_asada',
    category: 'item_ack',
    textEs: '¡Muy bien, ocho tacos de asada! ¿Algo más?',
    textEn: 'Got it, eight asada tacos! Anything else?'
  },
  {
    clipId: 'ack_10_tacos_asada',
    category: 'item_ack',
    textEs: '¡Perfecto, diez tacos de asada! ¿Algo más?',
    textEn: 'Got it, ten asada tacos! Anything else?'
  },
  {
    clipId: 'ack_1_taco_pastor',
    category: 'item_ack',
    textEs: '¡Muy bien, un taco al pastor! ¿Algo más?',
    textEn: 'Got it, one pastor taco! Anything else?'
  },
  {
    clipId: 'ack_2_tacos_pastor',
    category: 'item_ack',
    textEs: '¡Perfecto, dos tacos de pastor! ¿Algo más?',
    textEn: 'Got it, two pastor tacos! Anything else?'
  },
  {
    clipId: 'ack_3_tacos_pastor',
    category: 'item_ack',
    textEs: '¡Muy bien, tres tacos de pastor! ¿Algo más?',
    textEn: 'Got it, three pastor tacos! Anything else?'
  },
  {
    clipId: 'ack_4_tacos_pastor',
    category: 'item_ack',
    textEs: '¡Perfecto, cuatro tacos al pastor! ¿Algo más?',
    textEn: 'Got it, four pastor tacos! Anything else?'
  },
  {
    clipId: 'ack_5_tacos_pastor',
    category: 'item_ack',
    textEs: '¡Muy bien, cinco tacos al pastor! ¿Algo más?',
    textEn: 'Got it, five pastor tacos! Anything else?'
  },
  {
    clipId: 'ack_6_tacos_pastor',
    category: 'item_ack',
    textEs: '¡Perfecto, seis tacos al pastor! ¿Algo más?',
    textEn: 'Got it, six pastor tacos! Anything else?'
  },
  {
    clipId: 'ack_1_taco_pollo',
    category: 'item_ack',
    textEs: '¡Muy bien, un taco de pollo! ¿Algo más?',
    textEn: 'Got it, one chicken taco! Anything else?'
  },
  {
    clipId: 'ack_2_tacos_pollo',
    category: 'item_ack',
    textEs: '¡Perfecto, dos tacos de pollo! ¿Algo más?',
    textEn: 'Got it, two chicken tacos! Anything else?'
  },
  {
    clipId: 'ack_3_tacos_pollo',
    category: 'item_ack',
    textEs: '¡Muy bien, tres tacos de pollo! ¿Algo más?',
    textEn: 'Got it, three chicken tacos! Anything else?'
  },
  {
    clipId: 'ack_4_tacos_pollo',
    category: 'item_ack',
    textEs: '¡Perfecto, cuatro tacos de pollo! ¿Algo más?',
    textEn: 'Got it, four chicken tacos! Anything else?'
  },
  {
    clipId: 'ack_1_taco_cabeza',
    category: 'item_ack',
    textEs: '¡Muy bien, un taco de cabeza! ¿Algo más?',
    textEn: 'Got it, one cabeza taco! Anything else?'
  },
  {
    clipId: 'ack_2_tacos_cabeza',
    category: 'item_ack',
    textEs: '¡Perfecto, dos tacos de cabeza! ¿Algo más?',
    textEn: 'Got it, two cabeza tacos! Anything else?'
  },
  {
    clipId: 'ack_3_tacos_cabeza',
    category: 'item_ack',
    textEs: '¡Muy bien, tres tacos de cabeza! ¿Algo más?',
    textEn: 'Got it, three cabeza tacos! Anything else?'
  },
  {
    clipId: 'ack_4_tacos_cabeza',
    category: 'item_ack',
    textEs: '¡Perfecto, cuatro tacos de cabeza! ¿Algo más?',
    textEn: 'Got it, four cabeza tacos! Anything else?'
  },
  {
    clipId: 'ack_1_taco_lengua',
    category: 'item_ack',
    textEs: '¡Muy bien, un taco de lengua! ¿Algo más?',
    textEn: 'Got it, one lengua taco! Anything else?'
  },
  {
    clipId: 'ack_2_tacos_lengua',
    category: 'item_ack',
    textEs: '¡Perfecto, dos tacos de lengua! ¿Algo más?',
    textEn: 'Got it, two lengua tacos! Anything else?'
  },
  {
    clipId: 'ack_1_taco_chorizo',
    category: 'item_ack',
    textEs: '¡Muy bien, un taco de chorizo! ¿Algo más?',
    textEn: 'Got it, one chorizo taco! Anything else?'
  },
  {
    clipId: 'ack_2_tacos_chorizo',
    category: 'item_ack',
    textEs: '¡Perfecto, dos tacos de chorizo! ¿Algo más?',
    textEn: 'Got it, two chorizo tacos! Anything else?'
  },
  {
    clipId: 'ack_1_taco_buche',
    category: 'item_ack',
    textEs: '¡Muy bien, un taco de buche! ¿Algo más?',
    textEn: 'Got it, one buche taco! Anything else?'
  },
  {
    clipId: 'ack_2_tacos_buche',
    category: 'item_ack',
    textEs: '¡Perfecto, dos tacos de buche! ¿Algo más?',
    textEn: 'Got it, two buche tacos! Anything else?'
  },
  {
    clipId: 'ack_1_taco_carnitas',
    category: 'item_ack',
    textEs: '¡Muy bien, un taco de carnitas! ¿Algo más?',
    textEn: 'Got it, one carnitas taco! Anything else?'
  },
  {
    clipId: 'ack_2_tacos_carnitas',
    category: 'item_ack',
    textEs: '¡Perfecto, dos tacos de carnitas! ¿Algo más?',
    textEn: 'Got it, two carnitas tacos! Anything else?'
  },

  // 6B. Burritos, Super Burritos y Pura Carne (15 pares reales)
  {
    clipId: 'ack_1_burrito_asada',
    category: 'item_ack',
    textEs: '¡Muy bien, un burrito regular de asada! ¿Algo más?',
    textEn: 'Got it, one regular asada burrito! Anything else?'
  },
  {
    clipId: 'ack_2_burritos_asada',
    category: 'item_ack',
    textEs: '¡Perfecto, dos burritos regulares de asada! ¿Algo más?',
    textEn: 'Got it, two regular asada burritos! Anything else?'
  },
  {
    clipId: 'ack_1_super_burrito_asada',
    category: 'item_ack',
    textEs: '¡Muy bien, un super burrito de asada! ¿Algo más?',
    textEn: 'Got it, one super asada burrito! Anything else?'
  },
  {
    clipId: 'ack_2_super_burritos_asada',
    category: 'item_ack',
    textEs: '¡Perfecto, dos super burritos de asada! ¿Algo más?',
    textEn: 'Got it, two super asada burritos! Anything else?'
  },
  {
    clipId: 'ack_1_burrito_pastor',
    category: 'item_ack',
    textEs: '¡Muy bien, un burrito regular al pastor! ¿Algo más?',
    textEn: 'Got it, one regular pastor burrito! Anything else?'
  },
  {
    clipId: 'ack_2_burritos_pastor',
    category: 'item_ack',
    textEs: '¡Perfecto, dos burritos regulares al pastor! ¿Algo más?',
    textEn: 'Got it, two regular pastor burritos! Anything else?'
  },
  {
    clipId: 'ack_1_super_burrito_pastor',
    category: 'item_ack',
    textEs: '¡Muy bien, un super burrito al pastor! ¿Algo más?',
    textEn: 'Got it, one super pastor burrito! Anything else?'
  },
  {
    clipId: 'ack_1_burrito_pollo',
    category: 'item_ack',
    textEs: '¡Perfecto, un burrito regular de pollo! ¿Algo más?',
    textEn: 'Got it, one regular chicken burrito! Anything else?'
  },
  {
    clipId: 'ack_2_burritos_pollo',
    category: 'item_ack',
    textEs: '¡Muy bien, dos burritos regulares de pollo! ¿Algo más?',
    textEn: 'Got it, two regular chicken burritos! Anything else?'
  },
  {
    clipId: 'ack_1_super_burrito_pollo',
    category: 'item_ack',
    textEs: '¡Perfecto, un super burrito de pollo! ¿Algo más?',
    textEn: 'Got it, one super chicken burrito! Anything else?'
  },
  {
    clipId: 'ack_1_burrito_cabeza',
    category: 'item_ack',
    textEs: '¡Muy bien, un burrito regular de cabeza! ¿Algo más?',
    textEn: 'Got it, one regular cabeza burrito! Anything else?'
  },
  {
    clipId: 'ack_1_burrito_lengua',
    category: 'item_ack',
    textEs: '¡Perfecto, un burrito regular de lengua! ¿Algo más?',
    textEn: 'Got it, one regular lengua burrito! Anything else?'
  },
  {
    clipId: 'ack_1_burrito_carnitas',
    category: 'item_ack',
    textEs: '¡Muy bien, un burrito regular de carnitas! ¿Algo más?',
    textEn: 'Got it, one regular carnitas burrito! Anything else?'
  },
  {
    clipId: 'ack_1_burrito_brc',
    category: 'item_ack',
    textEs: '¡Perfecto, un burrito de frijol, queso y arroz! ¿Algo más?',
    textEn: 'Got it, one bean, cheese, and rice burrito! Anything else?'
  },
  {
    clipId: 'ack_1_meat_only_burrito_asada',
    category: 'item_ack',
    textEs: '¡Muy bien, un burrito de pura carne asada! ¿Algo más?',
    textEn: 'Got it, one all-meat asada burrito! Anything else?'
  },

  // 6C. Quesadillas y Mulitas (10 pares reales)
  {
    clipId: 'ack_1_quesadilla_queso',
    category: 'item_ack',
    textEs: '¡Perfecto, una quesadilla de puro queso! ¿Algo más?',
    textEn: 'Got it, one cheese quesadilla! Anything else?'
  },
  {
    clipId: 'ack_1_quesadilla_asada',
    category: 'item_ack',
    textEs: '¡Muy bien, una quesadilla regular de asada! ¿Algo más?',
    textEn: 'Got it, one regular asada quesadilla! Anything else?'
  },
  {
    clipId: 'ack_2_quesadillas_asada',
    category: 'item_ack',
    textEs: '¡Perfecto, dos quesadillas regulares de asada! ¿Algo más?',
    textEn: 'Got it, two regular asada quesadillas! Anything else?'
  },
  {
    clipId: 'ack_1_super_quesadilla_asada',
    category: 'item_ack',
    textEs: '¡Muy bien, una super quesadilla de asada! ¿Algo más?',
    textEn: 'Got it, one super asada quesadilla! Anything else?'
  },
  {
    clipId: 'ack_1_quesadilla_pastor',
    category: 'item_ack',
    textEs: '¡Perfecto, una quesadilla regular al pastor! ¿Algo más?',
    textEn: 'Got it, one regular pastor quesadilla! Anything else?'
  },
  {
    clipId: 'ack_1_quesadilla_pollo',
    category: 'item_ack',
    textEs: '¡Muy bien, una quesadilla regular de pollo! ¿Algo más?',
    textEn: 'Got it, one regular chicken quesadilla! Anything else?'
  },
  {
    clipId: 'ack_1_super_quesadilla_pollo',
    category: 'item_ack',
    textEs: '¡Perfecto, una super quesadilla de pollo! ¿Algo más?',
    textEn: 'Got it, one super chicken quesadilla! Anything else?'
  },
  {
    clipId: 'ack_1_mulita_asada',
    category: 'item_ack',
    textEs: '¡Muy bien, una mulita regular de asada! ¿Algo más?',
    textEn: 'Got it, one regular asada mulita! Anything else?'
  },
  {
    clipId: 'ack_2_mulitas_asada',
    category: 'item_ack',
    textEs: '¡Perfecto, dos mulitas regulares de asada! ¿Algo más?',
    textEn: 'Got it, two regular asada mulitas! Anything else?'
  },
  {
    clipId: 'ack_1_super_mulita_asada',
    category: 'item_ack',
    textEs: '¡Muy bien, una super mulita de asada! ¿Algo más?',
    textEn: 'Got it, one super asada mulita! Anything else?'
  },

  // 6D. Tortas, Sopes, Super Nachos, Taco Plate y Platos (11 pares reales)
  {
    clipId: 'ack_1_torta_asada',
    category: 'item_ack',
    textEs: '¡Perfecto, una torta de asada! ¿Algo más?',
    textEn: 'Got it, one asada torta! Anything else?'
  },
  {
    clipId: 'ack_2_tortas_asada',
    category: 'item_ack',
    textEs: '¡Muy bien, dos tortas de asada! ¿Algo más?',
    textEn: 'Got it, two asada tortas! Anything else?'
  },
  {
    clipId: 'ack_1_torta_pastor',
    category: 'item_ack',
    textEs: '¡Perfecto, una torta al pastor! ¿Algo más?',
    textEn: 'Got it, one pastor torta! Anything else?'
  },
  {
    clipId: 'ack_1_torta_pollo',
    category: 'item_ack',
    textEs: '¡Muy bien, una torta de pollo! ¿Algo más?',
    textEn: 'Got it, one chicken torta! Anything else?'
  },
  {
    clipId: 'ack_1_torta_cubana',
    category: 'item_ack',
    textEs: '¡Perfecto, una torta cubana! ¿Algo más?',
    textEn: 'Got it, one Torta Cubana! Anything else?'
  },
  {
    clipId: 'ack_1_torta_milanesa',
    category: 'item_ack',
    textEs: '¡Muy bien, una torta de milanesa! ¿Algo más?',
    textEn: 'Got it, one milanesa torta! Anything else?'
  },
  {
    clipId: 'ack_1_sope_asada',
    category: 'item_ack',
    textEs: '¡Perfecto, un sope de asada! ¿Algo más?',
    textEn: 'Got it, one asada sope! Anything else?'
  },
  {
    clipId: 'ack_2_sopes_asada',
    category: 'item_ack',
    textEs: '¡Muy bien, dos sopes de asada! ¿Algo más?',
    textEn: 'Got it, two asada sopes! Anything else?'
  },
  {
    clipId: 'ack_1_super_nachos_asada',
    category: 'item_ack',
    textEs: '¡Perfecto, unos super nachos de asada! ¿Algo más?',
    textEn: 'Got it, one Super Nachos Asada! Anything else?'
  },
  {
    clipId: 'ack_1_taco_plate',
    category: 'item_ack',
    textEs: '¡Muy bien, su plato de tres tacos con arroz y frijoles! ¿Algo más?',
    textEn: 'Got it, your three-taco plate with rice and beans! Anything else?'
  },
  {
    clipId: 'ack_1_plato_asada',
    category: 'item_ack',
    textEs: '¡Perfecto, un plato de carne asada! ¿Algo más?',
    textEn: 'Got it, one carne asada plate! Anything else?'
  },

  // 6E. Bebidas, Extras, Postres y Cortesías $0.00 (17 pares reales)
  {
    clipId: 'ack_1_champurrado',
    category: 'item_ack',
    textEs: '¡Muy bien, un champurrado! ¿Algo más?',
    textEn: 'Got it, one champurrado! Anything else?'
  },
  {
    clipId: 'ack_2_champurrados',
    category: 'item_ack',
    textEs: '¡Perfecto, dos champurrados! ¿Algo más?',
    textEn: 'Got it, two champurrados! Anything else?'
  },
  {
    clipId: 'ack_1_coffee',
    category: 'item_ack',
    textEs: '¡Muy bien, un café caliente! ¿Algo más?',
    textEn: 'Got it, one hot coffee! Anything else?'
  },
  {
    clipId: 'ack_1_medium_horchata',
    category: 'item_ack',
    textEs: '¡Perfecto, una horchata mediana! ¿Algo más?',
    textEn: 'Got it, one medium horchata! Anything else?'
  },
  {
    clipId: 'ack_1_large_horchata',
    category: 'item_ack',
    textEs: '¡Muy bien, una horchata grande! ¿Algo más?',
    textEn: 'Got it, one large horchata! Anything else?'
  },
  {
    clipId: 'ack_1_medium_jamaica',
    category: 'item_ack',
    textEs: '¡Perfecto, una jamaica mediana! ¿Algo más?',
    textEn: 'Got it, one medium jamaica! Anything else?'
  },
  {
    clipId: 'ack_1_large_jamaica',
    category: 'item_ack',
    textEs: '¡Muy bien, una jamaica grande! ¿Algo más?',
    textEn: 'Got it, one large jamaica! Anything else?'
  },
  {
    clipId: 'ack_1_medium_pina',
    category: 'item_ack',
    textEs: '¡Perfecto, un agua de piña mediana! ¿Algo más?',
    textEn: 'Got it, one medium pineapple agua fresca! Anything else?'
  },
  {
    clipId: 'ack_1_large_pina',
    category: 'item_ack',
    textEs: '¡Muy bien, un agua de piña grande! ¿Algo más?',
    textEn: 'Got it, one large pineapple agua fresca! Anything else?'
  },
  {
    clipId: 'ack_1_medium_coke',
    category: 'item_ack',
    textEs: '¡Perfecto, una Coca-Cola mediana! ¿Algo más?',
    textEn: 'Got it, one medium Coke! Anything else?'
  },
  {
    clipId: 'ack_1_large_coke',
    category: 'item_ack',
    textEs: '¡Muy bien, una Coca-Cola grande! ¿Algo más?',
    textEn: 'Got it, one large Coke! Anything else?'
  },
  {
    clipId: 'ack_1_bottled_water',
    category: 'item_ack',
    textEs: '¡Perfecto, un agua embotellada! ¿Algo más?',
    textEn: 'Got it, one bottled water! Anything else?'
  },
  {
    clipId: 'ack_1_side_rice',
    category: 'item_ack',
    textEs: '¡Muy bien, una orden de arroz! ¿Algo más?',
    textEn: 'Got it, one side of rice! Anything else?'
  },
  {
    clipId: 'ack_1_side_beans',
    category: 'item_ack',
    textEs: '¡Perfecto, una orden de frijoles! ¿Algo más?',
    textEn: 'Got it, one side of beans! Anything else?'
  },
  {
    clipId: 'ack_1_flan',
    category: 'item_ack',
    textEs: '¡Muy bien, un flan! ¿Algo más?',
    textEn: 'Got it, one flan! Anything else?'
  },
  {
    clipId: 'ack_1_cheesecake',
    category: 'item_ack',
    textEs: '¡Perfecto, una rebanada de cheesecake! ¿Algo más?',
    textEn: 'Got it, one slice of cheesecake! Anything else?'
  },
  {
    clipId: 'ack_1_courtesy_cebolla_asada',
    category: 'item_ack',
    textEs: '¡Claro que sí, sus cebollitas asadas de cortesía! ¿Algo más?',
    textEn: 'Sure thing, your complimentary grilled onions! Anything else?'
  }
])

const SPEC_BY_ID = new Map<string, KoreFastClipSpec>(KORE_FAST_CLIP_SPECS.map((s) => [s.clipId, s]))

export function getKoreFastClipSpec(clipId: string): KoreFastClipSpec | null {
  return SPEC_BY_ID.get(clipId) || null
}

function buildMatch(clipId: string, lang: 'es' | 'en', terminalOverride?: boolean): KoreFastClipMatch | null {
  const spec = SPEC_BY_ID.get(clipId)
  if (!spec) return null
  const isTerminal = terminalOverride !== undefined ? terminalOverride : Boolean(spec.isTerminalSendoff)
  return {
    clipId: spec.clipId,
    textEs: spec.textEs,
    textEn: spec.textEn,
    text: lang === 'en' ? spec.textEn : spec.textEs,
    ...(isTerminal ? { isTerminalSendoff: true } : {})
  }
}

function normPlain(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Normaliza un turno hablado de cliente pasando primero por `normalizeKoreCustomerSpeech` (modo `drive_thru`),
 * removiendo diacríticos (`Miércoles` -> `miercoles`, `Sábado` -> `sabado`, `Piña` -> `pina`) y convirtiendo apóstrofos
 * (`what's`, `i'll`, `that's`) en espacios para que los límites `\b` sean 100% deterministas.
 */
function normTurnSpeech(raw: unknown): string {
  const clean = String(raw ?? '').trim()
  if (!clean) return ''
  const speechNorm = normalizeKoreCustomerSpeech(clean, { mode: 'drive_thru' })
  return normPlain(speechNorm)
    .replace(/['’`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function hasCompoundUnresolvedTurnForFastMatch(rawTurn: string | undefined, addedItemsCount: number): boolean {
  const clean = String(rawTurn ?? '').trim()
  if (!clean) return false
  // Evitar que "plato de tacos" / "combo de tacos" / "plate of tacos" (1 solo SKU = Taco Plate) cuente como 2 familias (plato + tacos)
  const collapsed = clean.replace(
    /\b(?:platos?|plates?|combos?)\s+(?:de|of|with|con)\s+(?:(?:\d+|tres|three)\s+)?tacos?\b/gi,
    'Taco Plate'
  )
  return hasUnresolvedCompoundOrderItems(collapsed, addedItemsCount)
}

const SPECIFIC_MEAT_RE =
  /\b(?:asada|steak|pastor|adobada|pollo|chicken|cabeza|lengua|tongue|buche|chorizo|carnitas|pork|vegetarian[oa]?|veggie|frijol(?:es)?|beans?|queso|cheese|cubana|milanesa)\b/i

/**
 * Carnes descontinuadas/no manejadas (`Tripa` descontinuada permanentemente, `birria`, `suadero`, `pescado`, `camarón`, etc.),
 * platillos fuera de menú (`Chilaquiles`, `menudo`, `pozole`, `tamales`, `enchiladas`, `papas/fries`, `churros`) y bebidas no vendidas
 * (`Pepsi`, `Dr Pepper`, `Squirt`, `cerveza/beer`). Evaluado DESPUÉS de `normalizeKoreCustomerSpeech` para respetar colisiones STT
 * legítimas (`"molida de asada" -> "mulita de asada"`, `"churros para tomar" -> "champurrado"`).
 */
const UNSOLD_OR_DISCONTINUED_DISH_OR_MEAT_RE =
  /\b(?:tripas?|tripes?|tripitas?|chilaquiles?|suadero|asaderos?|cachetes?|trompas?|birria|barbacoa|chicharron(?:es)?|sesos?|mollejas?|cueritos?|costillas?|alambre|tinga|cochinita|pescado|fish|camaron(?:es)?|shrimp|mariscos?|picadillo|ground\s+beef|carne\s+molida|arrachera|cecina|machaca|panza|menudo|pozole|cabrito|borrego|chivo|pavo|turkey|moronga|longaniza|tamal(?:es)?|enchiladas?|flautas?|tostadas?|papas?\s+fritas?|french\s+fries?|fries|churros?|pancakes?|hot\s*cakes?|waffles?|pepsi|dr\.?\s*pepper|doctor\s+pepper|squirt|manzanita|seven\s*up|7\s*up|mountain\s+dew|root\s+beer|mirinda|sidral|cervezas?|beers?|margaritas?|micheladas?)\b/i

function hasUnsoldOrDiscontinuedReference(...inputs: Array<unknown>): boolean {
  for (const raw of inputs) {
    const t = normTurnSpeech(raw)
    if (t && UNSOLD_OR_DISCONTINUED_DISH_OR_MEAT_RE.test(t)) {
      return true
    }
  }
  return false
}

const AGUA_FLAVOR_RE = /\b(?:horchata|orchata|jamaica|hibiscus|pina|pineapple|tamarindo|tamarind)\b/i
const SODA_FLAVOR_RE =
  /\b(?:coke|coca|coca\s*(?:de\s*dieta|zero|cero)|diet\s*coke|coke\s*zero|sprite|fanta|lemonade|limonada|iced?\s*tea|te\s+helado|fuze)\b/i
const SINGLE_SIZE_BOTTLED_OR_HOT_DRINK_RE =
  /\b(?:champurrado|coffee|cafe|bottled\s+water|agua\s+embotellada|mexican\s+coke|coca\s+mexicana|de\s+vidrio|medio\s+litro|jarritos?)\b/i

/** Regla dueño 2026-12-18: confirmaciones de platillo en vivo "Ok, 3 tacos de asada." (sin clips pregrabados con "¿algo más?"). */
export const KORE_ITEM_ECHO_ACK_LIVE_ONLY: boolean = true

export const TOP_SINGLE_LINE_ACKS: Readonly<Record<string, string>> = Object.freeze({
  // Tacos (30)
  '1|taco asada': 'ack_1_taco_asada',
  '2|taco asada': 'ack_2_tacos_asada',
  '3|taco asada': 'ack_3_tacos_asada',
  '4|taco asada': 'ack_4_tacos_asada',
  '5|taco asada': 'ack_5_tacos_asada',
  '6|taco asada': 'ack_6_tacos_asada',
  '8|taco asada': 'ack_8_tacos_asada',
  '10|taco asada': 'ack_10_tacos_asada',
  '1|taco pastor': 'ack_1_taco_pastor',
  '2|taco pastor': 'ack_2_tacos_pastor',
  '3|taco pastor': 'ack_3_tacos_pastor',
  '4|taco pastor': 'ack_4_tacos_pastor',
  '5|taco pastor': 'ack_5_tacos_pastor',
  '6|taco pastor': 'ack_6_tacos_pastor',
  '1|taco pollo': 'ack_1_taco_pollo',
  '2|taco pollo': 'ack_2_tacos_pollo',
  '3|taco pollo': 'ack_3_tacos_pollo',
  '4|taco pollo': 'ack_4_tacos_pollo',
  '1|taco cabeza': 'ack_1_taco_cabeza',
  '2|taco cabeza': 'ack_2_tacos_cabeza',
  '3|taco cabeza': 'ack_3_tacos_cabeza',
  '4|taco cabeza': 'ack_4_tacos_cabeza',
  '1|taco lengua': 'ack_1_taco_lengua',
  '2|taco lengua': 'ack_2_tacos_lengua',
  '1|taco chorizo': 'ack_1_taco_chorizo',
  '2|taco chorizo': 'ack_2_tacos_chorizo',
  '1|taco buche': 'ack_1_taco_buche',
  '2|taco buche': 'ack_2_tacos_buche',
  '1|taco carnitas': 'ack_1_taco_carnitas',
  '2|taco carnitas': 'ack_2_tacos_carnitas',

  // Burritos (15)
  '1|burrito asada': 'ack_1_burrito_asada',
  '2|burrito asada': 'ack_2_burritos_asada',
  '1|super burrito asada': 'ack_1_super_burrito_asada',
  '2|super burrito asada': 'ack_2_super_burritos_asada',
  '1|burrito pastor': 'ack_1_burrito_pastor',
  '2|burrito pastor': 'ack_2_burritos_pastor',
  '1|super burrito pastor': 'ack_1_super_burrito_pastor',
  '1|burrito pollo': 'ack_1_burrito_pollo',
  '2|burrito pollo': 'ack_2_burritos_pollo',
  '1|super burrito pollo': 'ack_1_super_burrito_pollo',
  '1|burrito cabeza': 'ack_1_burrito_cabeza',
  '1|burrito lengua': 'ack_1_burrito_lengua',
  '1|burrito carnitas': 'ack_1_burrito_carnitas',
  '1|burrito beans/cheese/rice': 'ack_1_burrito_brc',
  '1|meat only burrito asada': 'ack_1_meat_only_burrito_asada',

  // Quesadillas y Mulitas (10)
  '1|quesadilla queso': 'ack_1_quesadilla_queso',
  '1|quesadilla asada': 'ack_1_quesadilla_asada',
  '2|quesadilla asada': 'ack_2_quesadillas_asada',
  '1|super quesadilla asada': 'ack_1_super_quesadilla_asada',
  '1|quesadilla pastor': 'ack_1_quesadilla_pastor',
  '1|quesadilla pollo': 'ack_1_quesadilla_pollo',
  '1|super quesadilla pollo': 'ack_1_super_quesadilla_pollo',
  '1|mulita asada': 'ack_1_mulita_asada',
  '2|mulita asada': 'ack_2_mulitas_asada',
  '1|super mulita asada': 'ack_1_super_mulita_asada',

  // Tortas, Sopes, Super Nachos, Taco Plate y Platos (11)
  '1|torta asada': 'ack_1_torta_asada',
  '2|torta asada': 'ack_2_tortas_asada',
  '1|torta pastor': 'ack_1_torta_pastor',
  '1|torta pollo': 'ack_1_torta_pollo',
  '1|torta cubana': 'ack_1_torta_cubana',
  '1|torta milanesa': 'ack_1_torta_milanesa',
  '1|sope asada': 'ack_1_sope_asada',
  '2|sope asada': 'ack_2_sopes_asada',
  '1|super nachos asada': 'ack_1_super_nachos_asada',
  '1|taco plate': 'ack_1_taco_plate',
  '1|plato asada': 'ack_1_plato_asada',

  // Bebidas, Extras, Postres y Cortesías $0.00 (17)
  '1|champurrado': 'ack_1_champurrado',
  '2|champurrado': 'ack_2_champurrados',
  '1|coffee': 'ack_1_coffee',
  '1|medium horchata': 'ack_1_medium_horchata',
  '1|large horchata': 'ack_1_large_horchata',
  '1|medium jamaica': 'ack_1_medium_jamaica',
  '1|large jamaica': 'ack_1_large_jamaica',
  '1|medium pina': 'ack_1_medium_pina',
  '1|large pina': 'ack_1_large_pina',
  '1|medium coke': 'ack_1_medium_coke',
  '1|large coke': 'ack_1_large_coke',
  '1|bottled water': 'ack_1_bottled_water',
  '1|rice': 'ack_1_side_rice',
  '1|beans': 'ack_1_side_beans',
  '1|flan': 'ack_1_flan',
  '1|cheesecake': 'ack_1_cheesecake',
  '1|cebolla asada (cortesia)': 'ack_1_courtesy_cebolla_asada'
})

export const TOP_TWO_LINE_COMBO_ACKS: Readonly<Record<string, string>> = Object.freeze({
  'taco asada + taco pastor': 'combo_taco_asada_pastor',
  'taco asada + taco pollo': 'combo_taco_asada_pollo',
  'taco asada + taco cabeza': 'combo_taco_asada_cabeza',
  'burrito asada + taco asada': 'combo_burrito_taco_asada',
  'champurrado + taco asada': 'combo_taco_asada_champurrado',
  'large horchata + taco asada': 'combo_taco_asada_lrg_horchata',
  'burrito asada + medium horchata': 'combo_burrito_asada_med_horchata',
  'burrito asada + large horchata': 'combo_burrito_asada_lrg_horchata',
  'large horchata + super burrito asada': 'combo_super_burrito_asada_lrg_horchata',
  'cebolla asada (cortesia) + frijol de la olla (cortesia)': 'combo_courtesy_beans_onions'
})

const UNIVERSAL_ADDED_ACKS: readonly string[] = Object.freeze([
  'added_ack_1',
  'added_ack_2',
  'added_ack_3',
  'added_ack_4',
  'added_ack_5',
  'added_ack_6'
])

const WINDOW1_SENDOFF_VARIANTS: readonly string[] = Object.freeze([
  'sendoff_window1',
  'sendoff_window1_v2',
  'sendoff_window1_v3'
])

function hasOnlyFreeModifiers(line: KoreOrderLine): boolean {
  if (!Array.isArray(line.modifiers) || line.modifiers.length === 0) return true
  return line.modifiers.every((m) => (Number(m.priceCents) || 0) === 0 && (Number(m.price) || 0) === 0)
}

/**
 * Devuelve `true` si la línea trae condimentos, salsas, cortesías, exclusiones ("No/Sin ...") o notas
 * solicitadas explícitamente por el cliente, de modo que `add_item`/`add_items` NO use un clip genérico
 * sin modificadores (permitiendo que Kore confirme el platillo junto con sus condimentos solicitados).
 */
/** En Super Nachos, `Queso on the chips ($0.00)` es el default implícito de cocina y NO debe bloquear `ack_1_super_nachos_asada`. */
function isImplicitDefaultNachoQuesoOnChips(line: KoreOrderLine, m: { name?: unknown; priceCents?: unknown }): boolean {
  return (
    /\bsuper\s+nachos\b/.test(normPlain(line.name)) &&
    Number(m?.priceCents ?? 0) === 0 &&
    /^queso\s+on\s+the\s+chips$/.test(normPlain(m?.name))
  )
}

function getNonDefaultLineModifiers(line: KoreOrderLine) {
  if (!Array.isArray(line.modifiers) || line.modifiers.length === 0) return []
  return line.modifiers.filter((m) => !isImplicitDefaultNachoQuesoOnChips(line, m))
}

function hasExplicitCondimentOrExclusionModifiers(line: KoreOrderLine): boolean {
  if (line.notes && line.notes.trim()) return true
  const nonDefaultMods = getNonDefaultLineModifiers(line)
  if (nonDefaultMods.length === 0) return false
  return nonDefaultMods.some((m) => {
    const grp = normPlain(m.groupName)
    const nm = normPlain(m.name)
    if (
      /condiment|salsa|prep\s*options|half\s*meat|taco\s*choice|tortilla|queso|coffee\s*sides|meat\s*choice/.test(grp)
    ) {
      return true
    }
    if (/^(?:no|sin|without|light|extra|double)\b|\bon\s+(?:the\s+)?side\b|\baparte\b|\badentro\b|\binside\b/.test(nm)) return true
    return false
  })
}

function hasSpecialPrepOrHalfMeatOrCafeNote(line: KoreOrderLine): boolean {
  const noteNorm = normPlain(line.notes)
  if (/\bcafe\s+de\s+(?:la\s+)?olla\b|\bmitad\b|\bhalf\b|\bseparad|\baparte\b|\badentro\b|\binside\b|\bon\s+(?:the\s+)?side\b|\bon\s+side\b/.test(noteNorm)) {
    return true
  }
  const nonDefaultMods = getNonDefaultLineModifiers(line)
  if (nonDefaultMods.length === 0) return false
  return nonDefaultMods.some((m) => {
    const nm = normPlain(m.name)
    const grp = normPlain(m.groupName)
    return (
      /^half\s+(?:asada|pastor|pollo|chorizo|cabeza|lengua|buche|carnitas)$/.test(nm) ||
      /half\s*meat/.test(grp) ||
      (grp === 'prep options' && !/^(?:no|sin|without)\s+(?:onions?|cebollas?|cilantro)$/.test(nm)) ||
      /\b(?:carne\s+dorada|tortilla\s+dorada|pan\s+dorado|sope\s+dorado|tortilla\s+no\s+grasa|carne\s+no\s+grasa|1\s+tortilla|carne\s+picada|en\s+aluminio|no\s+plato|protein\s+style|no\s+partir|partido\s+(?:en\s+dos|4)|aparte|adentro|inside|on\s+(?:the\s+)?side)\b/.test(
        nm
      )
    )
  })
}

function matchesTwoLineComboQuantities(comboClipId: string, l1: KoreOrderLine, l2: KoreOrderLine): boolean {
  const n1 = normPlain(l1.name)
  const n2 = normPlain(l2.name)
  const q1 = Number(l1.quantity) || 0
  const q2 = Number(l2.quantity) || 0
  if (q1 < 1 || q2 < 1) return false

  // Combos donde ambos platillos se pronuncian en plural ("tacos de X y de Y")
  if (
    comboClipId === 'combo_taco_asada_pastor' ||
    comboClipId === 'combo_taco_asada_pollo' ||
    comboClipId === 'combo_taco_asada_cabeza'
  ) {
    return q1 >= 2 && q2 >= 2
  }
  // Combos con 1 ítem singular + tacos en plural ("orden de tacos" / "tacos de asada")
  if (
    comboClipId === 'combo_burrito_taco_asada' ||
    comboClipId === 'combo_taco_asada_champurrado' ||
    comboClipId === 'combo_taco_asada_lrg_horchata'
  ) {
    const isL1Taco = /^taco\b/.test(n1)
    const tacoQty = isL1Taco ? q1 : q2
    const otherQty = isL1Taco ? q2 : q1
    return tacoQty >= 2 && otherQty === 1
  }
  // Resto de combos con frase en singular ("burrito regular... y horchata grande", cortesías)
  return q1 === 1 && q2 === 1
}

function extractSeed(variantSeed: unknown, stateAfter?: KoreOrderState | null): number {
  if (typeof variantSeed === 'number' && Number.isFinite(variantSeed)) {
    return Math.abs(Math.trunc(variantSeed))
  }
  return Math.abs(Number(stateAfter?.version ?? stateAfter?.lines?.length ?? 0))
}

function matchFailureClarification(
  errorCode: string,
  rawQuery: string,
  itemField: string,
  messageField: string,
  rawOptions: unknown,
  lang: 'es' | 'en',
  customerTurnText?: string,
  selectedTacosCount?: unknown
): KoreFastClipMatch | null {
  // Jamás emitir clips pregrabados (ni breakfast_closed_2pm ni clarify_*) si el cliente pidió Tripa, Chilaquiles, carnes no vendidas o bebidas ajenas
  if (hasUnsoldOrDiscontinuedReference(rawQuery, itemField, customerTurnText)) {
    return null
  }

  if (errorCode === 'breakfast_closed') {
    return buildMatch('breakfast_closed_2pm', lang)
  }

  const normTurn = normTurnSpeech(customerTurnText)

  if (errorCode === 'modifier_rules') {
    const combined = `${normPlain(itemField)} ${normPlain(messageField)}`
    if (/\btaco\s+plate\b|\btaco\s+choice\b/.test(combined)) {
      // Bloquear ambigüedad "paquetes/packs" (Orden #46) para que Kore aclare tacos sueltos vs Taco Plate
      if (/\b(?:paquetes?|packs?|packages?)\b/.test(normTurn) && !/\b(?:taco\s+plates?|combos?)\b/.test(normTurn)) {
        return null
      }
      if (typeof selectedTacosCount === 'number' && Number.isFinite(selectedTacosCount) && selectedTacosCount !== 0) {
        return null
      }
      // Solo usar clip genérico de "incluye 3 tacos" cuando el cliente aún NO ha elegido ningún taco (0 seleccionados)
      const alreadyHasSomeTacos =
        /\b(?:has\s+[1-9]|have\s+[1-9]|got\s+[1-9]|selected\s+[1-9]|seleccionad[oa]s?\s+[1-9]|need\s+[12]\s+more|falta[n]?\s+[12]|too\s+many|at\s+most|excede)\b/i.test(
          messageField
        )
      if (!alreadyHasSomeTacos) {
        return buildMatch('clarify_taco_plate_3', lang)
      }
      return null
    }
    if (/\btortillas\b/.test(combined)) {
      const missingGroupCount = (messageField.match(/\bneeds\s+/gi) || []).length
      const hasOtherModifierRequirementOrConflict =
        missingGroupCount > 1 ||
        /\b(?:huevos?\s+modifiers?|egg\s+style|over\s+easy|scrambled|estrellados|revueltos|allows\s+(?:only\s+one|at\s+most)|conflicto\s+en\s+modificadores|modifier\s+rule\s+conflict)\b/i.test(
          messageField
        )
      if (!hasOtherModifierRequirementOrConflict) {
        return buildMatch('clarify_plato_tortillas', lang)
      }
      return null
    }
    return null
  }

  if (errorCode === 'ambiguous_item' || errorCode === 'clarify_regular_or_super' || errorCode === 'clarify_drink_size') {
    const optNames = Array.isArray(rawOptions)
      ? rawOptions
          .map((o: any) => normPlain(typeof o === 'string' ? o : o?.name))
          .filter(Boolean)
      : []
    const normQuery = normTurnSpeech(rawQuery) || normPlain(rawQuery)
    const normItem = normTurnSpeech(itemField) || normPlain(itemField)
    const normMsg = normPlain(messageField)
    const askedSmallDrinkCue =
      /there is no small size|no existe tamano chico/.test(normMsg) ||
      /\b(?:chic[oa]s?|pequen[oa]s?|small)\b/.test(`${normQuery} ${normTurn}`)

    if (errorCode === 'clarify_regular_or_super') {
      const famQueryOnly = `${normQuery} ${normItem} ${normTurn}`
      const fam = `${famQueryOnly} ${optNames.join(' ')}`
      if (optNames.length > 2 && !SPECIFIC_MEAT_RE.test(famQueryOnly)) {
        return buildMatch('clarify_regular_or_super_and_meat', lang)
      }
      if (/\bburritos?\b/.test(fam)) return buildMatch('clarify_burrito_reg_or_super', lang)
      if (/\bquesadillas?\b/.test(fam)) return buildMatch('clarify_quesadilla_reg_or_super', lang)
      if (/\bmulitas?\b/.test(fam)) return buildMatch('clarify_mulita_reg_or_super', lang)
      return buildMatch('clarify_regular_or_super', lang)
    }

    if (errorCode === 'clarify_drink_size') {
      const drinkCtx = `${normQuery} ${normItem} ${optNames.join(' ')}`
      // Bebidas calientes (16 oz directo) o botellas de tamaño único (Mexican Coke, Jarritos, Bottled Water) JAMÁS deben disparar "¿Mediana o grande?"
      if (SINGLE_SIZE_BOTTLED_OR_HOT_DRINK_RE.test(drinkCtx)) return null
      if (askedSmallDrinkCue) {
        return buildMatch('clarify_no_small_drink', lang)
      }
      if (/\b(?:horchata|orchata)\b/.test(drinkCtx)) return buildMatch('clarify_horchata_size', lang)
      if (/\b(?:jamaica|hibiscus)\b/.test(drinkCtx)) return buildMatch('clarify_jamaica_size', lang)
      const hasGallonOpt = optNames.some((n) => /\bgallon\b/.test(n))
      if (hasGallonOpt || AGUA_FLAVOR_RE.test(drinkCtx)) return buildMatch('clarify_drink_size', lang)
      return buildMatch('clarify_soda_size', lang)
    }

    if (optNames.length === 0) return null

    const hasMedium = optNames.some((n) => /\bmedium\b/.test(n))
    const hasLarge = optNames.some((n) => /\blarge\b/.test(n))
    const hasGallon = optNames.some((n) => /\bgallon\b/.test(n))
    const isColdDrinkSet =
      hasMedium &&
      hasLarge &&
      !optNames.some(
        (n) =>
          SINGLE_SIZE_BOTTLED_OR_HOT_DRINK_RE.test(n) ||
          /\b(?:burrito|taco|quesadilla|mulita|torta|sope|nachos|plato)\b/.test(n)
      )

    // Si el cliente pidió tamaño "chico/small" en bebida fría, contestar al instante (<10 ms) que el menor tamaño es Mediana (22 oz) o Grande (32 oz)
    if (isColdDrinkSet && askedSmallDrinkCue) {
      return buildMatch('clarify_no_small_drink', lang)
    }

    // A) Burrito / Quesadilla / Mulita: exigir SIEMPRE ambas variantes Regular y Super de una sola familia homogénea (jamás desayunos ni Beans/Cheese sin Super)
    const breakfastCueRe = /\b(?:huevos?|eggs?|desayunos?|breakfast|bacon|tocino|ham|jamon|sausage|salchicha)\b/
    const hasEggOrBreakfastOpt = breakfastCueRe.test(normQuery) || optNames.some((n) => breakfastCueRe.test(n))
    const hasSuperVariant = optNames.some((n) => /\bsuper\s+(?:burrito|quesadilla|mulita)\b/.test(n))
    const hasRegularVariant = optNames.some(
      (n) => /\b(?:burrito|quesadilla|mulita)\b/.test(n) && !/\bsuper\b/.test(n)
    )
    const allBurritoOpts = optNames.every((n) => /\bburritos?\b/.test(n))
    const allQuesadillaOpts = optNames.every((n) => /\bquesadillas?\b/.test(n))
    const allMulitaOpts = optNames.every((n) => /\bmulitas?\b/.test(n))

    if (!hasEggOrBreakfastOpt && hasSuperVariant && hasRegularVariant && (allBurritoOpts || allQuesadillaOpts || allMulitaOpts)) {
      if (optNames.length === 2 || SPECIFIC_MEAT_RE.test(`${normQuery} ${normTurn}`)) {
        if (allBurritoOpts) return buildMatch('clarify_burrito_reg_or_super', lang)
        if (allQuesadillaOpts) return buildMatch('clarify_quesadilla_reg_or_super', lang)
        if (allMulitaOpts) return buildMatch('clarify_mulita_reg_or_super', lang)
        return buildMatch('clarify_regular_or_super', lang)
      }
      return buildMatch('clarify_regular_or_super_and_meat', lang)
    }

    // B) Refrescos sin sabor ("una soda", "un refresco")
    const sodaFlavorHits = optNames.filter((n) => SODA_FLAVOR_RE.test(n))
    if (
      sodaFlavorHits.length >= 2 &&
      !SODA_FLAVOR_RE.test(normQuery) &&
      /\b(?:soda|sodas|refresco|refrescos|fountain|drink|bebida)\b/.test(normQuery)
    ) {
      return buildMatch('clarify_soda_flavor', lang)
    }

    // C) Tamaño de bebida (Horchata / Jamaica / Aguas Frescas de un solo sabor con Galón vs Refrescos solo Mediana/Grande)
    if (isColdDrinkSet) {
      if (/\b(?:horchata|orchata)\b/.test(normQuery)) {
        return buildMatch('clarify_horchata_size', lang)
      }
      if (/\b(?:jamaica|hibiscus)\b/.test(normQuery)) {
        return buildMatch('clarify_jamaica_size', lang)
      }
      const distinctBaseFlavors = new Set(
        optNames.map((n) => n.replace(/\b(?:medium|large|gallon|regular|fountain|drink|agua|fresca)\b/g, '').replace(/\s+/g, ' ').trim())
      )
      if ((hasGallon || AGUA_FLAVOR_RE.test(normQuery)) && (AGUA_FLAVOR_RE.test(normQuery) || distinctBaseFlavors.size <= 1)) {
        return buildMatch('clarify_drink_size', lang)
      }
      if ((SODA_FLAVOR_RE.test(normQuery) || optNames.length === 2) && distinctBaseFlavors.size <= 1) {
        return buildMatch('clarify_soda_size', lang)
      }
    }

    // D) Platillo de comida de UNA SOLA familia homogénea donde solo falta elegir la carne (jamás mezclar Taco Plate con Plato ni familias cruzadas)
    const hasAnyTacoPlateOpt = optNames.some((n) => /\btaco\s+plate\b/.test(n))
    const queryMentionsTacoPlate =
      /\btacos?\s+plates?\b|\b(?:platos?|plates?|combos?)\s+(?:de\s+|of\s+|con\s+)?(?:(?:3|tres|three)\s+)?tacos?\b/.test(
        `${normQuery} ${normTurn}`
      )
    if (hasAnyTacoPlateOpt || queryMentionsTacoPlate) {
      if (optNames.length === 1 && hasAnyTacoPlateOpt) {
        return buildMatch('clarify_taco_plate_3', lang)
      }
      return null
    }

    const allTacosFamily = optNames.every((n) => /\btacos?\b/.test(n) && !/\bplate\b/.test(n))
    const allTortasFamily = optNames.every((n) => /\btortas?\b/.test(n))
    const allSopesFamily = optNames.every((n) => /\bsopes?\b/.test(n))
    const allNachosFamily = optNames.every((n) => /\bnachos?\b/.test(n))
    const allPlatosFamily = optNames.every((n) => /\bplatos?\b/.test(n) && !/\btaco\s+plate\b/.test(n))
    const isHomogeneousMeatFamily =
      allTacosFamily ||
      allTortasFamily ||
      allSopesFamily ||
      allNachosFamily ||
      allPlatosFamily ||
      allBurritoOpts ||
      allQuesadillaOpts ||
      allMulitaOpts

    const isMeatChoiceFamily =
      !hasEggOrBreakfastOpt &&
      !SPECIFIC_MEAT_RE.test(normQuery) &&
      optNames.length >= 3 &&
      isHomogeneousMeatFamily &&
      optNames.some((n) => SPECIFIC_MEAT_RE.test(n))
    if (isMeatChoiceFamily) {
      if (allTacosFamily) {
        return buildMatch('clarify_tacos_meat', lang)
      }
      if (allTortasFamily) {
        return buildMatch('clarify_torta_meat', lang)
      }
      if (allSopesFamily) {
        return buildMatch('clarify_sope_meat', lang)
      }
      return buildMatch('clarify_meat', lang)
    }
  }

  return null
}

function matchUpdateItemFastClip(
  args: Record<string, unknown>,
  res: Record<string, unknown>,
  stateBefore: KoreOrderState | undefined,
  stateAfter: KoreOrderState | undefined,
  lang: 'es' | 'en',
  customerTurnText?: string
): KoreFastClipMatch | null {
  const beforeLines = stateBefore?.lines || []
  const afterLines = stateAfter?.lines || []
  if (afterLines.length === 0) return null

  // Nunca silenciar con fast-clip si hubo promoción a Super, alternativa más barata, ítems pendientes o cambio de cantidad/SKU/carne
  if (
    (Array.isArray(res.unfulfilled_session_items) && res.unfulfilled_session_items.length > 0) ||
    res.promoted_to_super === true ||
    Boolean(res.cheaper_regular_alternative) ||
    Boolean(res.exact_free_sides_note)
  ) {
    return null
  }
  if (
    args.quantity !== undefined ||
    args.item_name !== undefined ||
    args.itemName !== undefined ||
    args.replace_item_name !== undefined ||
    args.new_item_name !== undefined ||
    args.variant !== undefined
  ) {
    return null
  }
  if (
    customerTurnText &&
    /\b(?:y\s+(?:ponme|ponle|dame|agrega(?:le|me)?|quiero|tambien|quitame|cambia)|en\s+vez|en\s+lugar|mejor\s+(?:un|una|dame|ponme|quiero)|instead|i\s+ll\s+take|let\s+me\s+get|and\s+(?:add|give|make|also|remove))\b/i.test(
      normTurnSpeech(customerTurnText)
    )
  ) {
    return null
  }

  // Si se agregaron modificadores con cargo extra (ej. Double Meat, Guacamole extra pagado), dejar que Gemini informe el precio.
  const targetId = String(args.line_id ?? args.lineId ?? '').trim()
  const updatedLine =
    (targetId ? afterLines.find((l) => l.lineId === targetId) : null) ||
    afterLines.find((afterL) => {
      const prevL = beforeLines.find((b) => b.lineId === afterL.lineId)
      return !prevL || prevL.lineTotalCents !== afterL.lineTotalCents || prevL.modifiers.length !== afterL.modifiers.length || prevL.notes !== afterL.notes
    }) ||
    afterLines[afterLines.length - 1]
  const prevLine = updatedLine ? beforeLines.find((b) => b.lineId === updatedLine.lineId) : undefined

  if (
    !updatedLine ||
    (prevLine &&
      (prevLine.quantity !== updatedLine.quantity ||
        prevLine.itemGuid !== updatedLine.itemGuid ||
        prevLine.modifiers.length > updatedLine.modifiers.length ||
        prevLine.lineTotalCents !== updatedLine.lineTotalCents)) ||
    updatedLine.needsSalsaChoice === true ||
    !hasOnlyFreeModifiers(updatedLine) ||
    hasSpecialPrepOrHalfMeatOrCafeNote(updatedLine) ||
    Boolean(updatedLine.notes && updatedLine.notes !== prevLine?.notes)
  ) {
    return null
  }

  const modEntries = [
    ...(Array.isArray(args.modifiers) ? args.modifiers : []),
    ...(Array.isArray(args.add_modifiers) ? args.add_modifiers : [])
  ]
    .map((m) => normPlain(m))
    .filter(Boolean)
  const remEntries = (Array.isArray(args.remove_modifiers) ? args.remove_modifiers : [])
    .map((m) => normPlain(m))
    .filter(Boolean)
  const rawNotes = normPlain(args.notes)
  // Si hubo remociones combinadas, múltiples modificadores a la vez o notas+modificador simultáneos, dejar que Kore confirme en vivo:
  if (remEntries.length > 0 || modEntries.length > 1 || (rawNotes.length > 0 && modEntries.length > 0)) {
    return null
  }
  const combined = `${modEntries.join(' ')} ${rawNotes}`.trim()
  // Si especifica "aparte"/"on the side" o "adentro"/"inside", dejar que Kore lo confirme explícitamente en vivo:
  if (/\b(?:aparte|al\s+lado|on\s+(?:the\s+)?side|on\s+side|adentro|inside)\b/.test(combined)) {
    return null
  }

  // Si contiene negación ("sin"/"no"/"without"), JAMÁS disparar acuses positivos ("¡Listo, con salsa verde!") ni truncar compuestos ("sin cebolla y sin cilantro"):
  const hasNegation = /\b(?:sin|no|without)\b/.test(combined)
  if (hasNegation) {
    const isPureNoOnion =
      /^(?:sin|no|without)\s+(?:cebollas?|onions?)$/.test(combined)
    if (isPureNoOnion) return buildMatch('mod_sin_cebolla', lang)
    const isPureNoCilantro =
      /^(?:sin|no|without)\s+cilantro$/.test(combined)
    if (isPureNoCilantro) return buildMatch('mod_sin_cilantro', lang)
    return null
  }

  if (/\b(?:con\s+todo|with\s+everything|everything\s+on\s+it)\b/.test(combined)) {
    return buildMatch('mod_con_todo', lang)
  }
  if (/\b(?:cebollitas?|cebollas?\s+asadas?|grilled\s+onions?)\b/.test(combined)) {
    return buildMatch('mod_cebolla_asada_free', lang)
  }
  if (/\b(?:frijol(?:es)?\s+de\s+(?:la\s+)?olla|(?:whole\s+)?pot\s+beans?)\b/.test(combined)) {
    return buildMatch('mod_frijol_olla_free', lang)
  }
  if (/\b(?:salsa\s+verde|con\s+verde|green\s+salsa|green\s+sauce)\b/.test(combined)) {
    return buildMatch('mod_salsa_verde', lang)
  }
  if (/\b(?:salsa\s+roja|con\s+roja|red\s+salsa|red\s+sauce)\b/.test(combined)) {
    return buildMatch('mod_salsa_roja', lang)
  }
  // Evitar "mod_updated_generic" ("¡Listo, actualizado!") cuando agregó un condimento específico como "Con Cebolla" o "Sin Crema" para que Kore lo mencione explícitamente:
  return null
}

/**
 * Detecta de forma pura e isomórfica si el cliente preguntó cuánto cuesta o cuál es el total de su orden
 * (ES/EN, tolerante a acentos, signos omitidos por STT y contracciones; excluye preguntas sobre el precio
 * individual de un platillo como "¿cuánto cuesta un taco?" o preguntas de tiempo como "¿cuánto tarda?").
 */
export function customerAskedOrderTotal(text?: string | null): boolean {
  const clean = String(text ?? '').trim()
  if (!clean) return false
  const norm = clean
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!norm) return false

  // Español: preguntas directas o coloquiales sobre el total / costo de la orden / cuenta
  if (
    /\b(?:en\s+)?cuanto\s+(?:es|son|seria|serian|fue)(?!\s+(?:un|una|unos|unas|el|la|los|las)\s+(?!total\b|costo\b|orden\b|pedido\b|cuenta\b))\b/.test(
      norm
    ) ||
    /\b(?:en\s+)?cuanto\s+(?:va\s+a\s+(?:ser|salir)|me\s+va\s+a\s+(?:salir|cobrar)|me\s+(?:sale|salio|cobras?|cobran)|salio|queda|quedo|llevo|debo|le\s+debo|te\s+debo|hay\s+que\s+pagar|tengo\s+que\s+pagar|voy\s+a\s+pagar)\b/.test(
      norm
    ) ||
    /\b(?:en\s+)?cuanto\s+va(?:\s+(?:mi\s+orden|la\s+orden|mi\s+pedido|el\s+pedido|la\s+cuenta|el\s+total|todo|ahorita|en\s+total|con\s+(?:tax|impuesto)))?(?=\s*$|\s*[?.!,]|\s+(?:mi|la|el|todo|ahorita|en|con)\b)/.test(
      norm
    ) ||
    /\b(?:en\s+)?cuanto\s+(?:sale|salen|me\s+cuesta|cuesta)(?=\s*[?.!,]*$|\s+(?:mi\s+orden|la\s+orden|mi\s+pedido|el\s+pedido|la\s+cuenta|todo|esto|eso|en\s+total|por\s+todo|con\s+(?:tax|impuesto))\b)/.test(
      norm
    ) ||
    /\b(?:cual\s+es|que\s+(?:es|sera|seria)|dime|digame|me\s+(?:puede(?:s)?\s+)?(?:dar|decir|das|dices|dice))\s+(?:el\s+|mi\s+|la\s+)?(?:total|cuenta|costo|precio\s+(?:total|de\s+(?:mi|la)\s+(?:orden|cuenta|pedido)))\b/.test(
      norm
    ) ||
    /\b(?:costo|precio\s+total|total)\s+de\s+(?:mi|la)\s+(?:orden|cuenta|pedido)\b/.test(norm) ||
    /\b(?:que|cual)\s+costo\s+tiene\s+(?:mi|la)\s+(?:orden|pedido)\b/.test(norm) ||
    /\btotal\s+(?:a\s+pagar|con\s+(?:tax|impuesto)|por\s+todo)\b/.test(norm) ||
    /^(?:y\s+)?(?:el|mi)\s+total\s*[?.!]*$/.test(norm)
  ) {
    return true
  }

  // Inglés: preguntas directas o indirectas de total / costo de la orden
  if (
    /\b(?:what(?:\s+s|\s+is|\s+would\s+be|\s+will\s+be)?|can\s+(?:i\s+get|you\s+(?:tell|give)\s+me)|tell\s+me|give\s+me)\s+(?:my|the)\s+(?:order\s+)?(?:total|total\s+cost|cost\s+of\s+(?:my|the)\s+order)\b/.test(
      norm
    ) ||
    /\b(?:cost|price)\s+of\s+(?:my|the)\s+order\b/.test(norm) ||
    /\bhow\s+much\s+(?:is\s+(?:it|that|my\s+order|the\s+order|everything|all\s+(?:of\s+)?(?:that|this)|the\s+total|my\s+total)|(?:my\s+order|the\s+order|it|that|everything|the\s+total|my\s+total)\s+(?:is|will\s+be|would\s+be|costs?|comes?\s+(?:out\s+)?to)|will\s+(?:it|that|everything)\s+be|would\s+(?:it|that|everything)\s+be|does\s+(?:it|that|my\s+order|the\s+order|everything)\s+(?:cost|come\s+(?:out\s+)?to)|for\s+(?:everything|all\s+(?:of\s+)?(?:that|this)|my\s+order|the\s+order)|total\b|do\s+i\s+owe|am\s+i\s+at|are\s+we\s+at|so\s+far)\b/.test(
      norm
    ) ||
    /\bwhat\s+does\s+(?:it|that|my\s+order|the\s+order|everything)\s+come\s+(?:out\s+)?to\b/.test(norm) ||
    /\bwhat\s+(?:do\s+i\s+owe|am\s+i\s+at)\b/.test(norm) ||
    /^(?:and\s+)?(?:my|the)\s+total\s*[?.!]*$/.test(norm)
  ) {
    return true
  }

  return false
}

const OPEN_HOURS_OR_ADDRESS_QUESTION_RE =
  /\b(?:(?:a\s+que|hasta\s+que|desde\s+que)\s+hora(?:s)?|que\s+horario(?:s)?|cual\s+es\s+(?:el|su)\s+horario|(?:a\s+que\s+hora(?:s)?\s+)?(?:abren|cierran)\s+(?:hoy|manana|temprano|tarde|(?:el|los)\s+(?:lunes|martes|miercoles|jueves|viernes|sabados?|domingos?)|todos\s+los\s+dias|las\s+24|en\s+(?:navidad|ano\s+nuevo|thanksgiving|dias?\s+festivos?))|(?:estan|siguen)\s+abiert[oa]s?(?:\s+(?:hoy|manana|ahorita|las\s+24|(?:el|los)\s+(?:lunes|martes|miercoles|jueves|viernes|sabados?|domingos?)))?|what\s+time\s+(?:do\s+you|are\s+you)(?:\s+guys)?\s+(?:close|closing|open|opening|stop)|when\s+do\s+you(?:\s+guys)?\s+(?:close|open)|what\s+are\s+your\s+hours|store\s+hours|how\s+late\s+(?:are\s+you|do\s+you)(?:\s+guys)?\s+(?:open|stay\s+open)|are\s+you(?:\s+guys)?\s+open\s+(?:on\s+|every\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|late|24\s*hours|christmas|thanksgiving)|(?:cual\s+es|me\s+(?:das?|dices?|da|dice))\s+(?:la|su)\s+(?:direccion|ubicacion)|donde\s+(?:estan|quedan|se\s+ubican|esta\s+ubicad[oa]|pago|recojo|recogo)|(?:en\s+que|entre\s+que)\s+calles?\s+(?:estan|queda|es)|(?:a\s+)?(?:cual|que)\s+ventan(?:a|illa)|what(?:\s+is|\s+s)\s+(?:your|the)\s+(?:address|location|cross\s+streets?)|where\s+are\s+you(?:\s+guys)?\s+located|what\s+street\s+(?:are\s+you|is\s+this)\s+on|which\s+window|cuanto\s+(?:tarda|se\s+tarda|tiempo)|how\s+long\s+(?:is\s+the\s+wait|does\s+it\s+take|will\s+it\s+take))\b/

/**
 * Guardia pura de contexto conversacional: detecta si en el mismo turno el cliente pidió espera, consultó a un acompañante
 * o formuló una pregunta de total/precio/menú/receta/pagos/horario/dirección (CON o SIN signos `¿?`, tolerante a acentos
 * como `Miércoles`/`Miercoles` y `Sábado`/`Sabado`, y a contracciones en inglés).
 */
export function hasSimultaneousHoldCompanionOrQuestion(rawTurn: string | undefined): boolean {
  const cleanTurn = String(rawTurn ?? '').trim()
  if (!cleanTurn) return false
  if (customerAskedOrderTotal(cleanTurn)) return true
  if (detectKoreCustomerHoldRequest(cleanTurn) || detectKoreInCarCompanionConsultation(cleanTurn)) {
    return true
  }
  const turnPlain = normTurnSpeech(cleanTurn)
  if (!turnPlain) return false
  // 1) Pausa/espera o consulta embebida junto con un platillo ("Un taco de asada, espérame que le pregunto a mi esposa")
  if (
    /\b(?:espera(?:me|te)?|espere(?:me)?|permit[ae](?:me)?|un\s+(?:momento|momentito|segundo|minuto)|le\s+pregunto|hold\s+(?:on|up)|give\s+me\s+a\s+(?:second|minute)|one\s+(?:second|minute))\b/.test(
      turnPlain
    )
  ) {
    return true
  }
  // 2) Preguntas abiertas de horario (incluyendo días con/sin tilde: miércoles/sábado), dirección/ubicación o ventanilla
  if (OPEN_HOURS_OR_ADDRESS_QUESTION_RE.test(turnPlain)) {
    return true
  }
  // 3) Patrones interrogativos claros de precio, menú, ingredientes, recomendaciones, pagos o gerente (CON o SIN signos ¿?)
  if (
    /\b(?:a\s+como|cuanto\s+(?:cuesta|cuestan|vale|valen|sale|salen|es|son|seria|serian|cobran|va\s+a\s+ser|llevo|debo)|tell\s+me\s+how\s+much|how\s+much\s+(?:is|are|does|do|for|would|will|am)|que\s+(?:mas\s+)?(?:carnes?|aguas?|sabores?|bebidas?|refrescos?|sodas?|postres?|desayunos?|platos?|precio|precios|trae|traen|lleva|llevan|incluye|incluyen|tiene|tienen|venden|manejan|hay(?:\s+de\s+comer|\s+en\s+el\s+menu)?|me\s+recomiendas?|recomienda)|(?:como|con\s+que)\s+viene(?:n)?\s+(?:el|la|los|las|un|una)|what(?:\s+s|\s+is)?\s+(?:kind\s+of\s+|types?\s+of\s+)?(?:meats?|drinks?|flavors?|sodas?|desserts?|on\s+the\s+menu|comes?\s+(?:in|with|on)|in\s+(?:a|an|the)\b|on\s+(?:a|an|the)\b)|what(?:\s+else)?\s+do\s+you\s+(?:guys\s+)?(?:have|sell|recommend|serve)|(?:tienen|manejan|venden)\s+[a-z0-9]+|hay\s+(?!que\b)[a-z0-9]+|do\s+you\s+(?:guys\s+|all\s+|still\s+)?(?:have|sell|carry|take|accept|make|serve)|(?:aceptan|agarran|toman|reciben)\s+(?:la\s+|tarjeta\s+(?:de\s+)?)?(?:ebt|calfresh|cal\s*fresh|estampillas?|food\s*stamps?|tarjeta|apple\s*pay|google\s*pay|efectivo|cash)|hablar\s+con\s+(?:el|la|un)\s+(?:manager|gerente|encargad[oa])|speak\s+(?:to|with)\s+(?:a|the)\s+manager)\b/.test(
      turnPlain
    )
  ) {
    return true
  }
  // 4) Preguntas breves explícitas con signo ¿? sobre precio/horario/dirección/menú/políticas
  if (
    /[?¿]/.test(cleanTurn) &&
    /\b(?:ebt|calfresh|cal\s*fresh|food\s*stamps?|cierran|abren|close|open|horario|hours|miercoles|sabados?|domingos?|wednesday|saturday|sunday|direccion|ubicacion|ubicados?|donde|calle|address|located|location|ventanilla|ventana|window|cuanto|how\s+much|total|precio|price|menu|recomiendas?|recommend|aceptan|take\s+ebt|tienen|do\s+you\s+(?:have|accept|take)|venden|lleva|comes\s+with|manager|gerente)\b/.test(
      turnPlain
    )
  ) {
    return true
  }
  return false
}

const SIMULTANEOUS_CLOSING_INTENT_RE =
  /\b(?:es\s+todo(?!\s+lo\s+que)|eso\s+es\s+todo|ser[ií]a\s+todo|eso\s+ser[ií]a\s+todo|ya\s+es\s+todo|ya\s+ser[ií]a\s+todo|nada\s+m[aá]s|that\s*['’`]?\s*s\s+(?:all|it)|thats\s+(?:all|it)|that\s+will\s+be\s+(?:all|it)|that\s*['’`]?\s*ll\s+be\s+(?:all|it)|nothing\s+else)\b/i

const DELIVERY_DRIVER_TURN_CUE_RE =
  /\b(?:doordash|door\s*dash|dordash|uber\s*eats?|ubereats|grub\s*hub|postmates|recoger|pick\s*up|picking\s+up)\b/i

const SEPARATE_ORDERS_TURN_CUE_RE =
  /\b(?:(?:dos|2|tres|3|cuatro|4|varias)\s+ordenes|ordenes\s+separadas|(?:otra|segunda|tercera)\s+orden|cuentas?\s+separadas?|separate\s+orders?|(?:two|2|three|3)\s+(?:separate\s+)?orders?|(?:second|another)\s+order)\b/i

function shouldSuppressItemAckContext(
  rawTurn: string | undefined,
  stateBefore?: KoreOrderState,
  stateAfter?: KoreOrderState
): boolean {
  if (
    stateAfter?.sessionKind === 'driver_pickup' ||
    stateBefore?.sessionKind === 'driver_pickup' ||
    (stateAfter?.driverPickup?.orders?.length ?? 0) > 0 ||
    (stateBefore?.driverPickup?.orders?.length ?? 0) > 0
  ) {
    return true
  }
  const cleanTurn = String(rawTurn ?? '').trim()
  if (!cleanTurn) return false
  if (SIMULTANEOUS_CLOSING_INTENT_RE.test(cleanTurn)) {
    return true
  }
  const speechNorm = normalizeKoreCustomerSpeech(cleanTurn, { mode: 'drive_thru' })
  if (SIMULTANEOUS_CLOSING_INTENT_RE.test(speechNorm) || DELIVERY_DRIVER_TURN_CUE_RE.test(speechNorm)) {
    return true
  }
  const turnPlain = normPlain(speechNorm)
  if (DELIVERY_DRIVER_TURN_CUE_RE.test(turnPlain) || SEPARATE_ORDERS_TURN_CUE_RE.test(turnPlain)) {
    return true
  }
  return false
}

/**
 * Retorna `true` cuando `customerTurnText` solicitó una negación o modificador ("sin frijoles", "no onions",
 * "con queso", "with sour cream", "pura carne", "partida en dos", "con lechuga", "con todo", "extra", "adentro", etc.)
 * que NO quedó reflejado en `newlyAdded` (ni en `modifiers`, ni en `notes`, ni en un SKU dedicado como `Meat Only`),
 * evitando que un Fast Clip plano oculte un modificador omitido.
 */
function hasUnreflectedTurnModifierOrNegation(
  rawTurn: string | undefined,
  newlyAdded: readonly KoreOrderLine[]
): boolean {
  const cleanTurn = String(rawTurn ?? '').trim()
  if (!cleanTurn || newlyAdded.length === 0) return false
  const turnPlain = normPlain(normalizeKoreCustomerSpeech(cleanTurn, { mode: 'drive_thru' }))
  if (!turnPlain) return false

  const capPlain = normPlain(
    newlyAdded
      .map((l) => [l.name, l.notes || '', ...(l.modifiers || []).map((m) => m.name)].join(' '))
      .join(' ')
  )
  const modNoteOnlyPlain = normPlain(
    newlyAdded
      .map((l) => [l.notes || '', ...(l.modifiers || []).map((m) => m.name)].join(' '))
      .join(' ')
  )

  // 1) Exclusiones explícitas ("sin X", "without X", "hold the X", o "no <ingrediente>")
  const hasSinOrWithout = /\b(?:sin\s+(?!nada\s+mas\b)[a-z]+|(?:without|hold\s+the)\s+[a-z]+)\b/.test(turnPlain)
  const hasIngredientNo =
    /\bno\s+(?:beans?|frijol(?:es)?|rice|arroz|cheese|queso|sour\s+cream|crema|guac(?:amole)?|aguacate|onions?|cebollas?|cilantro|verduras?|salsas?|sauce|chiles?|jalapenos?|picante|spicy|lettuce|lechuga|tomato(?:es)?|tomate|jitomate|mayo(?:nnaise)?|mayonesa|ice|hielo|meat|carne|lemon|limon|tortillas?|chips)\b/.test(
      turnPlain
    )
  if (hasSinOrWithout || hasIngredientNo) {
    const reflectedMeatlessSku =
      /\b(?:sin\s+carne|without\s+meat|no\s+meat)\b/.test(turnPlain) &&
      /\b(?:queso|cheese|frijol|beans?|vegetarian|veggie)\b/.test(capPlain)
    const reflectedBlackCoffee = /\bsin\s+nada\b/.test(turnPlain) && /\bcoffee\b/.test(capPlain)
    const reflectedInModOrNote = /\b(?:no|sin|without)\b/.test(modNoteOnlyPlain)
    if (!reflectedMeatlessSku && !reflectedBlackCoffee && !reflectedInModOrNote) {
      return true
    }
  }

  // 2) Pura carne / solo carne / meat only -> debe reflejarse en SKU "Meat Only" o en modifiers/notes
  if (/\b(?:pura\s+carne|solo\s+carne|meat\s+only)\b/.test(turnPlain)) {
    if (!/\b(?:meat\s+only|pura\s+carne|solo\s+carne)\b/.test(capPlain)) return true
  }

  // 3) Queso / Crema / Aguacate-Guacamole
  if (/\b(?:con\s+queso|with\s+cheese)\b/.test(turnPlain)) {
    if (!/\b(?:cheese|queso|fri\s+que)\b/.test(capPlain)) return true
  }
  if (/\b(?:con\s+crema|sour\s+cream)\b/.test(turnPlain)) {
    if (!/\b(?:sour\s+cream|crema)\b/.test(capPlain)) return true
  }
  if (/\b(?:aguacates?|guacamole)\b/.test(turnPlain)) {
    if (!/\b(?:guacamole|aguacate|avocado)\b/.test(capPlain)) return true
  }

  // 4) Preparación / condimentos / extras ("partida", "in half", "adentro", "inside", "lechuga", "lettuce", "extra", "doble", "double", "con todo", "all the way")
  if (/\b(?:partid[oa]s?|in\s+half)\b/.test(turnPlain)) {
    if (!/\b(?:partid[oa]|half|mitad)\b/.test(capPlain)) return true
  }
  if (/\b(?:adentro|inside)\b/.test(turnPlain)) {
    if (!/\b(?:adentro|inside)\b/.test(capPlain)) return true
  }
  if (/\b(?:lechugas?|lettuce)\b/.test(turnPlain)) {
    if (!/\b(?:lechuga|lettuce)\b/.test(capPlain)) return true
  }
  if (/\b(?:extra|doble|double)\b/.test(turnPlain)) {
    if (!/\b(?:extra|doble|double)\b/.test(capPlain)) return true
  }
  if (/\b(?:con\s+todo|all\s+the\s+way)\b/.test(turnPlain)) {
    if (!/\b(?:onions?\s+cilantro|con\s+todo|salsa\s+(?:verde|roja))\b/.test(capPlain)) return true
  }
  // 5) Condimentos de Coffee (azúcar/crema/splenda/leche/coffee mate), Queso Fresco en Sope, Dorado/1 Tortilla/Aluminio/Mitad/Empaque separado y Salsa/Chile/Cebolla
  if (/\bcoffee\b/.test(capPlain) && /\b(?:azucares?|azucar|sugars?|splenda|stevia|cremas?|creamers?|cream|coffee\s*mate|leche|milk)\b/.test(turnPlain)) {
    if (!/\b(?:sugar|azucar|splenda|stevia|creamer|crema|coffee\s*mate|leche|milk)\b/.test(modNoteOnlyPlain)) return true
  }
  if (/\bqueso\s+fresco\b/.test(turnPlain)) {
    if (!/\bqueso\s+fresco\b/.test(capPlain)) return true
  }
  if (/\b(?:dorad[oa]s?|crispy|well\s+done|(?:1|una)\s+(?:sola\s+)?tortilla|single\s+tortilla|en\s+aluminio|wrapped\s+in\s+foil|protein\s+style|carne\s+(?:bien\s+)?picada|mitad\s+(?:y\s+mitad|de\s+|asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas)|half\s+(?:and\s+half|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)|separad[oa]s?|otra\s+bolsa|plato\s+aparte)\b/.test(turnPlain)) {
    if (!/\b(?:dorad[oa]|crispy|1\s+tortilla|aluminio|foil|protein\s+style|picada|half|mitad|separad|bolsa|plato\s+aparte)\b/.test(modNoteOnlyPlain)) {
      return true
    }
  }
  if (/\b(?:con|with)\s+(?:chiles?(?!\s+(?:en\s+vinagre|curtidos?))|salsas?|picante|spicy|hot\s+sauce)\b/.test(turnPlain)) {
    if (!/\b(?:salsa|verde|roja|chile|picante)\b/.test(modNoteOnlyPlain)) return true
  }

  return false
}

export interface MatchKoreFastClipParams {
  toolName: string
  args: Record<string, unknown>
  stateBefore?: KoreOrderState
  stateAfter?: KoreOrderState
  result: Record<string, unknown>
  lang: 'es' | 'en'
  variantSeed?: number
  customerTurnText?: string
  alreadyPlayedClipIds?: ReadonlySet<string> | null
  thirdLanguage?: unknown
}

/**
 * Empata de forma pura el resultado de una herramienta de Kore Drive-Thru con un clip de voz pregrabado (`Kore 3.8`).
 * Devuelve `null` cuando la respuesta requiere texto dinámico de Gemini (ej. `confirm_order` con readback exacto de artículos
 * y modificadores sin leer total en el poste, `search_menu`, `get_order` o errores complejos con múltiples partes).
 */
export function matchKoreFastClipForToolOutcome(params: MatchKoreFastClipParams): KoreFastClipMatch | null
export function matchKoreFastClipForToolOutcome(
  toolName: string,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
  lang?: 'es' | 'en',
  variantSeed?: number,
  alreadyPlayedClipIds?: ReadonlySet<string> | null
): KoreFastClipMatch | null
export function matchKoreFastClipForToolOutcome(
  paramsOrToolName: MatchKoreFastClipParams | string,
  posArgs?: Record<string, unknown>,
  posResult?: Record<string, unknown>,
  posLang?: 'es' | 'en',
  posSeed?: number,
  posAlreadyPlayed?: ReadonlySet<string> | null
): KoreFastClipMatch | null {
  const params: MatchKoreFastClipParams =
    typeof paramsOrToolName === 'string'
      ? {
          toolName: paramsOrToolName,
          args: posArgs || {},
          result: posResult || {},
          lang: posLang === 'en' ? 'en' : 'es',
          variantSeed: posSeed,
          alreadyPlayedClipIds: posAlreadyPlayed,
          stateAfter: {
            lines: [],
            status: (posResult?.status as any) || 'building',
            nextLineNumber: 1,
            version: 1,
            cancelReason: typeof posResult?.reason === 'string' ? posResult.reason : undefined
          }
        }
      : paramsOrToolName

  if (params.thirdLanguage) return null
  const tool = String(params.toolName || '').trim()
  const lang: 'es' | 'en' = params.lang === 'en' ? 'en' : 'es'
  const res = params.result || {}
  const args = params.args || {}
  const seed = extractSeed(params.variantSeed, params.stateAfter || ({ lines: [], status: 'building', nextLineNumber: 1, version: 0 } as KoreOrderState))
  const alreadyPlayed = params.alreadyPlayedClipIds || null

  // NUNCA interceptar confirm_order (readback exacto en vivo sin total hablado), get_order ni search_menu.
  if (tool === 'confirm_order' || tool === 'get_order' || tool === 'search_menu') {
    return null
  }

  // 1) Despedida final (`end_session`)
  if (tool === 'end_session') {
    if (res.ok !== true || res.should_end_session !== true) return null
    // Si el cliente preguntó el total ("¿Cuánto va a ser?", "How much is that?"), horario, dirección o menú en su turno de cierre, dejar que Kore conteste en vivo
    if (hasSimultaneousHoldCompanionOrQuestion(params.customerTurnText)) {
      return null
    }
    const reasonText = `${params.stateAfter?.cancelReason || ''} ${params.stateBefore?.cancelReason || ''} ${String(res.reason || '')} ${String(args.reason || '')}`
    const hasEbtReason = /\b(?:ebt|cal\s*fresh|food\s*stamps?|estampillas?|snap\s+(?:card|ebt|benefits?|tarjeta))\b/i.test(
      reasonText
    )
    // A19: Jamás disparar sendoff_cancelled ni cortar a mitad ebt_cancel_go_inside / ebt_not_accepted_city cuando end_session llega 200 ms después
    if (
      alreadyPlayed?.has('ebt_cancel_go_inside') ||
      alreadyPlayed?.has('ebt_not_accepted_city') ||
      res.ebt_not_accepted_in_city === true ||
      res.ebt_dining_room_only === true ||
      hasEbtReason
    ) {
      return null
    }
    const isCancelledStatus = params.stateAfter?.status === 'cancelled' || res.status === 'cancelled'
    if (isCancelledStatus) {
      return buildMatch('sendoff_cancelled', lang, true)
    }

    const resSessionKind =
      res.session_kind === 'driver_pickup' || res.session_kind === 'customer_order'
        ? (res.session_kind as 'driver_pickup' | 'customer_order')
        : (res as Record<string, unknown>).sessionKind === 'driver_pickup' ||
            (res as Record<string, unknown>).sessionKind === 'customer_order'
          ? ((res as Record<string, unknown>).sessionKind as 'driver_pickup' | 'customer_order')
          : undefined
    const explicitSessionKind =
      params.stateAfter?.sessionKind || params.stateBefore?.sessionKind || resSessionKind
    const resDriverPickup =
      res.driver_pickup && typeof res.driver_pickup === 'object'
        ? (res.driver_pickup as Record<string, unknown>)
        : null
    const driverOrdersCount = Math.max(
      params.stateAfter?.driverPickup?.orders?.length ?? 0,
      params.stateBefore?.driverPickup?.orders?.length ?? 0,
      Array.isArray(resDriverPickup?.orders)
        ? resDriverPickup!.orders.length
        : Number(resDriverPickup?.pickup_count) || 0
    )
    const playedDriverOpsClip = Boolean(
      alreadyPlayed &&
        (alreadyPlayed.has('driver_ready_win2_single') ||
          alreadyPlayed.has('driver_ready_win2_multi') ||
          alreadyPlayed.has('driver_preparing_win2') ||
          alreadyPlayed.has('driver_preparing_win2_multi') ||
          alreadyPlayed.has('driver_not_found_win2'))
    )
    const hasPersonalFoodLines =
      (params.stateAfter?.lines?.length ?? 0) > 0 ||
      (Array.isArray(res.ticket) && res.ticket.length > 0) ||
      (Number(res.item_count) || 0) > 0 ||
      (!params.stateAfter && (params.stateBefore?.lines?.length ?? 0) > 0)
    const hasDriverPickupContext =
      explicitSessionKind === 'driver_pickup' ||
      driverOrdersCount > 0 ||
      playedDriverOpsClip ||
      (!hasPersonalFoodLines && explicitSessionKind !== 'customer_order' && res.reason === 'driver_dispatched')

    // Repartidor Híbrido (pickup de app + comida personal por pagar): no disparar sendoff pregrabado de una sola ventana
    if (res.hybrid_driver_order === true || (hasPersonalFoodLines && hasDriverPickupContext)) {
      return null
    }
    // Repartidor puro -> SIEMPRE Ventana 2 (jamás sendoff_window1*)
    if (hasDriverPickupContext) {
      return buildMatch('sendoff_window2_driver', lang, true)
    }
    // Cliente de comida -> SIEMPRE Ventana 1 (jamás sendoff_window2_driver)
    const win1ClipId = WINDOW1_SENDOFF_VARIANTS[seed % WINDOW1_SENDOFF_VARIANTS.length]
    return buildMatch(win1ClipId, lang, true)
  }

  // 2) Cancelación por EBT (comedor vs ciudad sin EBT)
  if (tool === 'cancel_order') {
    const cancelTurnPlain = normTurnSpeech(params.customerTurnText)
    if (
      customerAskedOrderTotal(params.customerTurnText) ||
      (cancelTurnPlain && OPEN_HOURS_OR_ADDRESS_QUESTION_RE.test(cancelTurnPlain))
    ) {
      return null
    }
    if (res.ok === true && res.ebt_not_accepted_in_city === true) {
      return buildMatch('ebt_not_accepted_city', lang, false)
    }
    if (res.ok === true && res.ebt_dining_room_only === true) {
      return buildMatch('ebt_cancel_go_inside', lang, false)
    }
    return null
  }

  // 3) Recolección de repartidor (`register_driver_pickup`) con estatus en Blindaje Delivery
  if (tool === 'register_driver_pickup') {
    if (res.ok !== true || res.lookup_degraded === true) return null
    // Repartidor Híbrido: si ya tiene comida personal en su ticket (`lines.length > 0`), dejar que Kore confirme ambos sin mandarlo aún a Ventana 2
    if ((params.stateAfter?.lines?.length ?? 0) > 0 || res.hybrid_driver_order === true) return null
    // A20: Suprimir Fast Clips 'ops' (driver_not_found_win2, etc.) si el turno del conductor también pide comida/bebida o hace otra pregunta/espera
    const cleanDriverTurn = String(params.customerTurnText ?? '').trim()
    if (cleanDriverTurn) {
      const driverTurnWithoutBrand = cleanDriverTurn.replace(/\btacos?\s+(?:el\s+)?gavil[aá]n\b/gi, ' ').trim()
      if (
        hasSimultaneousHoldCompanionOrQuestion(cleanDriverTurn) ||
        hasUnresolvedCompoundOrderItems(driverTurnWithoutBrand, 0) ||
        extractMentionedOrderCategories(driverTurnWithoutBrand).length > 0
      ) {
        return null
      }
    }
    const orders = Array.isArray(res.orders)
      ? (res.orders as Array<Record<string, unknown>>)
      : Array.isArray(params.stateAfter?.driverPickup?.orders)
        ? (params.stateAfter.driverPickup!.orders as unknown as Array<Record<string, unknown>>)
        : []
    if (orders.length === 0) return null
    const statuses = orders.map((o) => String(o?.lookup_status ?? o?.lookupStatus ?? ''))
    if (statuses.every((s) => s === 'ready')) {
      return buildMatch(orders.length === 1 ? 'driver_ready_win2_single' : 'driver_ready_win2_multi', lang)
    }
    if (statuses.every((s) => s === 'preparing')) {
      return buildMatch(orders.length === 1 ? 'driver_preparing_win2' : 'driver_preparing_win2_multi', lang)
    }
    const platformStr = String(res.platform || params.stateAfter?.driverPickup?.platform || '').trim()
    const platformKnown = Boolean(platformStr && platformStr.toLowerCase() !== 'other')
    // No interceptar 'ambiguous': Kore debe pedir código o inicial del apellido al repartidor
    if (platformKnown && statuses.every((s) => s === 'not_found')) {
      return buildMatch('driver_not_found_win2', lang)
    }
    return null
  }

  // 4) Quitar producto (`remove_item`) limpio (jamás interceptar remociones parciales, reemplazos compuestos ni orden vacía)
  if (tool === 'remove_item') {
    const warnings = Array.isArray(res.warnings) ? res.warnings : []
    const beforeLines = params.stateBefore?.lines || []
    const afterLines = params.stateAfter?.lines || []
    const isPartialRemoval = args.quantity !== undefined || (beforeLines.length > 0 && beforeLines.length === afterLines.length)
    const hasPendingContext =
      (Array.isArray(res.pending_salsa_choice) && res.pending_salsa_choice.length > 0) ||
      (Array.isArray(res.unfulfilled_session_items) && res.unfulfilled_session_items.length > 0)
    const isCompoundReplaceTurn =
      Boolean(params.customerTurnText) &&
      /\b(?:y\s+(?:ponme|ponle|dame|agrega(?:le|me)?|quiero|cambia)|en\s+vez|en\s+lugar|mejor\s+(?:un|una|dame|ponme|quiero)|instead|replace|swap|i\s+ll\s+take|let\s+me\s+get|and\s+(?:add|give|make))\b/i.test(
        normTurnSpeech(params.customerTurnText)
      )
    if (
      res.ok === true &&
      warnings.length === 0 &&
      !isPartialRemoval &&
      afterLines.length > 0 &&
      !hasPendingContext &&
      !isCompoundReplaceTurn &&
      !hasSimultaneousHoldCompanionOrQuestion(params.customerTurnText) &&
      !shouldSuppressItemAckContext(params.customerTurnText, params.stateBefore, params.stateAfter)
    ) {
      return buildMatch(seed % 2 === 0 ? 'removed_ack_1' : 'removed_ack_2', lang)
    }
    return null
  }

  // 5) Actualizar modificadores o cantidad (`update_item`) limpio y sin cargos extra
  if (tool === 'update_item') {
    if (
      (Array.isArray(res.pending_salsa_choice) && res.pending_salsa_choice.length > 0) ||
      res.needs_condiment_or_salsa_question === true ||
      Boolean(res.salsa_choice_instruction)
    ) {
      return null
    }
    const warnings = Array.isArray(res.warnings) ? res.warnings : []
    if (res.ok === true && warnings.length === 0) {
      if (
        hasUnsoldOrDiscontinuedReference(
          args.item_name ?? args.itemName ?? args.replace_item_name ?? args.new_item_name,
          params.customerTurnText
        ) ||
        hasSimultaneousHoldCompanionOrQuestion(params.customerTurnText) ||
        shouldSuppressItemAckContext(params.customerTurnText, params.stateBefore, params.stateAfter)
      ) {
        return null
      }
      return matchUpdateItemFastClip(args, res, params.stateBefore, params.stateAfter, lang, params.customerTurnText)
    }
    if (res.ok === false) {
      if (
        hasSimultaneousHoldCompanionOrQuestion(params.customerTurnText) ||
        hasCompoundUnresolvedTurnForFastMatch(params.customerTurnText, 0)
      ) {
        return null
      }
      return matchFailureClarification(
        String(res.error_code || ''),
        String(args.item_name ?? args.itemName ?? args.replace_item_name ?? args.new_item_name ?? ''),
        String(res.item || ''),
        String(res.message || ''),
        res.options,
        lang,
        params.customerTurnText,
        res.selected_tacos
      )
    }
    return null
  }

  // 6) Agregar 1 o varios productos (`add_item` / `add_items`)
  if (tool === 'add_item' || tool === 'add_items') {
    if (res.ok === false) {
      if (
        hasSimultaneousHoldCompanionOrQuestion(params.customerTurnText) ||
        hasCompoundUnresolvedTurnForFastMatch(params.customerTurnText, 0)
      ) {
        return null
      }
      if (tool === 'add_item') {
        return matchFailureClarification(
          String(res.error_code || ''),
          String(args.item_name ?? args.itemName ?? args.name ?? ''),
          String(res.item || ''),
          String(res.message || ''),
          res.options,
          lang,
          params.customerTurnText,
          res.selected_tacos
        )
      }
      // En `add_items`, solo usar clip rápido si falló exactamente 1 entrada y no se agregaron otras a medias
      const failedItems = Array.isArray(res.failed_items) ? (res.failed_items as Array<Record<string, unknown>>) : []
      const addedCount = Number(res.added_count) || (Array.isArray(res.added_lines) ? res.added_lines.length : 0)
      if (failedItems.length === 1 && res.partial !== true && addedCount === 0) {
        const f = failedItems[0]
        return matchFailureClarification(
          String(f.error_code || ''),
          String(f.item_name || ''),
          String(f.item || f.item_name || ''),
          String(f.message || ''),
          f.options,
          lang,
          params.customerTurnText,
          f.selected_tacos
        )
      }
      return null
    }

    if (res.ok === true) {
      const warnings = Array.isArray(res.warnings) ? res.warnings : []
      const failedItems = Array.isArray(res.failed_items) ? res.failed_items : []
      if (warnings.length > 0 || failedItems.length > 0) return null
      if (
        res.promoted_to_super === true ||
        Boolean(res.cheaper_regular_alternative) ||
        Boolean(res.exact_free_sides_note) ||
        res.needs_condiment_or_salsa_question === true ||
        Boolean(res.salsa_choice_instruction) ||
        hasUnsoldOrDiscontinuedReference(
          args.item_name ?? args.itemName ?? args.name,
          res.item,
          params.customerTurnText
        )
      ) {
        return null
      }

      const beforeIds = new Set((params.stateBefore?.lines || []).map((l) => l.lineId))
      const newlyAdded = (params.stateAfter?.lines || []).filter((l) => !beforeIds.has(l.lineId))
      const effectiveAddedCount =
        newlyAdded.length > 0
          ? newlyAdded.length
          : tool === 'add_items' && Array.isArray(args.items)
            ? args.items.length
            : 1
      if (
        hasSimultaneousHoldCompanionOrQuestion(params.customerTurnText) ||
        shouldSuppressItemAckContext(params.customerTurnText, params.stateBefore, params.stateAfter)
      ) {
        return null
      }
      if (hasCompoundUnresolvedTurnForFastMatch(params.customerTurnText, effectiveAddedCount)) {
        return null
      }
      if (hasUnreflectedTurnModifierOrNegation(params.customerTurnText, newlyAdded)) {
        return null
      }
      if (Array.isArray(res.unfulfilled_session_items) && res.unfulfilled_session_items.length > 0) {
        return null
      }
      if (
        (Array.isArray(res.pending_salsa_choice) && res.pending_salsa_choice.length > 0) ||
        newlyAdded.some((l) => l.needsSalsaChoice === true)
      ) {
        return null
      }
      // Si cualquier línea nueva tiene modificadores explícitos (excluyendo el default `Queso on the chips` $0.00 de Super Nachos) o notas,
      // dejar que Gemini confirme el platillo + sus modificadores en vivo:
      if (
        newlyAdded.some(
          (l) =>
            !hasOnlyFreeModifiers(l) ||
            getNonDefaultLineModifiers(l).length > 0 ||
            Boolean(l.notes && l.notes.trim()) ||
            hasSpecialPrepOrHalfMeatOrCafeNote(l) ||
            hasExplicitCondimentOrExclusionModifiers(l)
        )
      ) {
        return null
      }
      if (params.customerTurnText) {
        const normalizedTurn = normPlain(normalizeKoreCustomerSpeech(params.customerTurnText, { mode: 'drive_thru' }))
        if (
          /\b(?:champur{1,2}ado|cafe|coffee)\b/.test(normalizedTurn) &&
          /\b(?:grande|large|median[oa]|medium|chic[oa]|pequen[oa]|small|caja|box|olla|96|galon|gallon)\b/.test(normalizedTurn)
        ) {
          return null
        }
      }

      // Regla dueño 2026-12-18 (ITEM ECHO ACK): tras agregar un platillo Kore responde en vivo SOLO "Ok, [cantidad] [platillo]."
      // sin "¿algo más?". Los clips pregrabados de confirmación traen "¿algo más?", así que se desactivan para altas de platillos.
      if (KORE_ITEM_ECHO_ACK_LIVE_ONLY) {
        return null
      }

      if (newlyAdded.length === 1) {
        const line = newlyAdded[0]
        const specificKey = `${line.quantity}|${normPlain(line.name)}`
        const specificClipId = TOP_SINGLE_LINE_ACKS[specificKey]
        if (specificClipId) {
          return buildMatch(specificClipId, lang)
        }
      } else if (newlyAdded.length === 2) {
        const [l1, l2] = newlyAdded
        const n1 = normPlain(l1.name)
        const n2 = normPlain(l2.name)
        if (n1 !== n2) {
          const pairKey = [n1, n2].sort().join(' + ')
          const comboClipId = TOP_TWO_LINE_COMBO_ACKS[pairKey]
          if (comboClipId && matchesTwoLineComboQuantities(comboClipId, l1, l2)) {
            return buildMatch(comboClipId, lang)
          }
        }
      }

      if (newlyAdded.length === 0) {
        const hasPositionalModsOrNotes =
          (Array.isArray(args.modifiers) && args.modifiers.length > 0) ||
          Boolean(typeof args.notes === 'string' && args.notes.trim()) ||
          (Array.isArray(args.items) &&
            args.items.some(
              (it: any) =>
                (Array.isArray(it?.modifiers) && it.modifiers.length > 0) ||
                Boolean(typeof it?.notes === 'string' && it.notes.trim())
            ))
        if (hasPositionalModsOrNotes) {
          return null
        }
        if (tool === 'add_item') {
          const fallbackName = normPlain(res.item ?? args.item_name ?? args.itemName ?? args.name ?? '')
          const fallbackQty = Number(res.quantity ?? args.quantity ?? 1) || 1
          const fallbackClipId = TOP_SINGLE_LINE_ACKS[`${fallbackQty}|${fallbackName}`]
          if (fallbackClipId) {
            return buildMatch(fallbackClipId, lang)
          }
        }
      }

      const ackClipId = UNIVERSAL_ADDED_ACKS[seed % UNIVERSAL_ADDED_ACKS.length]
      return buildMatch(ackClipId, lang)
    }
  }

  return null
}

/** Alias semántico directo de `matchKoreFastClipForToolOutcome`. */
export const matchKoreFastClip = matchKoreFastClipForToolOutcome
