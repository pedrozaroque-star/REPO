/**
 * @module services/kore-native/engine/order-brain
 * @description Cerebro determinista blindado v1.6.8 (fix real `514af61e` tortilla `harina`/`maíz` según `modifierGroups` reales + fast-path `0 ms` de tortilla sobre Burrito/Taco/Sope/Plato + sub-órdenes deterministas `expectedSubOrders`/`activeSubOrder` 1..4 + modo ágil `<=3` líneas / `<=6` piezas + strip Spanglish `#1160` + `autoDefaultRegular` env flag) de órdenes Drive-Thru para `TEG-KoreNative`.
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
 * - Fachada modular (7 archivos, DAG acíclico): `order-brain.ts` -> `{pending-resolver, fast-paths, sub-order-state, spoken-formatter, modifier-extractor, asr-normalizer}`.
 *
 * @notes
 * - Modularizado en `v1.5.9` Parte B (`6,945 L` -> `4,252 L`, `0` ciclos); evolucionado a `v1.6.0` con máquina de sub-órdenes `1..4` y `startNextSubOrderFromOutside`.
 * - `v1.8.3` (2027-01-01, Fixes Reales `4:21 PM b647ba66` Burrito Regular sin salsa/cebolla adentro + `4:24 PM bb7416ec` Super Nachos): (1) prohíbe afirmar que el burrito regular (o super) lleva cebolla, cilantro o salsa adentro — solo carne, arroz y frijoles (y en Super: queso Jack, crema y guacamole); la cebolla, cilantro y salsas van gratis aparte y solo adentro si el cliente lo pide (`fast:tier_difference_exact` `0 ms` + regla prompt + guardia `finishTurn`); (2) `nachos-placement.ts` detecta colocaciones mixtas con texto intermedio (`"el queso y la carne adentro, aguacate, crema aparte"`), `finishTurn` rescata la colocación de los últimos 3 turnos con `"nacho"` al resolver `pending='meat'` (cero re-pregunta), y añade fast-path `0 ms` + guardia `update_item` para `"No, el queso adentro"` en `Super Nachos` (jamás aplica `No Cheese` ni invierte `"crema y guacamole aparte"` a `"adentro"`).
 * - `v1.8.2` (2027-01-01, Fix Real Orden #375 `160938` Puntos / Rewards / Número de Teléfono + Base de Conocimiento en Audio Directo): cuando el cliente pide usar sus puntos, *rewards*, programa de lealtad, cupones, *gift card* o dar su número de teléfono para puntos (`"And my telephone number for points?"`, `"Can I use my rewards?"`, `"¿Puedo usar mis puntos?"`), confirma la orden si ya tiene carrito activo y lo manda directo y amablemente a la ventanilla en `0 ms` (`fast:rewards_points_to_window`), además de integrar `phone_knowledge_base` dentro de `staticSystemPrompt` para que `pureAudioMode` tenga siempre 100% de las políticas de tienda.
 * - `v1.8.1` (2027-01-01, Auditoría Forense 5 WAVs reales `v1.8.0` — `151820`, `151946`, `152102`, `152158`, `152721`): (1) elimina doble llamada ciega sin carrito en `transcriber.ts` y pasa `verifiedByHelium = false` ante rescues libres como `"Voy a sal."` para que `KoreOrderBrain` escuche `"Carne asada"` con `pending.meat` + `langLocked` (`152721`); (2) sube `MICRO_ACK_DELAY_MS` a `3,500 ms` con enfriamiento de `20 s` por carro, respeta `langLocked` en `microAckLang` y baja `isSafeClosedSlotFastReply` a `SNR >= 8.5 dB` (`151820`/`152102`/`152158`, cero spam `"Un segundito"`/`"One quick sec"`); (3) corrige `parseMixedTacoPlateMods` tras `normalizeKoreText` (`"Dos de cabeza, uno pastor."` en 1er intento `0 ms`) e hidrata `pending.meat = Taco Plate` cuando Kora pregunta las carnes de los 3 tacos (`151946`); (4) espera silenciosa en Turno 1 ante murmullo lejano de cabina (`peakDb < -18 dBFS`, `152102`); (5) preserva nota `Inside` / `Adentro` cuando piden salsa adentro de quesadilla/burrito/mulita/torta (`152158`); y (6) corrige negación distribuida `"Plain (no onion, cilantro, or salsa)"` en `lib/drive-thru-kore-order.ts` (`152721`, cero `Con Cilantro` ni `"Plain ( — or salsa)"`).
 * - `v1.8.0` (2027-01-01, Opción 1: Cerebro Multimodal de Audio Directo `gemini-helium` + 100% Reglas Pre-1.7): `invokeMultimodalBrainLlm` adjunta el clip `audio/wav` limpio del micrófono directamente a `gemini-helium` en 1 sola llamada ocultando el texto preliminar no verificado de `gemini-transcribe-live-1` (`pureAudioMode`), decodifica `heard_customer_text` antes de `actions[]` y `reply`, alimenta las palabras humanas reales a las 6,300 líneas de reglas deterministas `v1.7` reutilizando `precomputedHeliumOutcome` en memoria con 0 segundas llamadas API, agrega `clear_order` determinista (`"No, no, no, empiezo"`), aclaración de cafés especiales (`"capuchino"`/`"latte"`/`"mocha"`), `"Solamente con guacamole"` en `pending.tier`, cierre `"No, ya, ya"` + `canAutoConfirmOnDeparture` tras oferta de bebida/postre y fallback automático `6.8s -> gemini-3.5-flash-lite`.
 * - v1.7.5 (2026-12-31, Auditoría Forense Completa 26 WAVs Tarde #6 LA Central 13:59–16:00 PT): (1) recordDeferredUnspokenTurnState + prepending en finishTurn (141602 "Sí, un cafecito" diferido hacia "Buenos días, un champurrado" verbaliza ambos ítems y preserva queuedCoffeeLineId); (2) updateLanguageLock inmune a ruido "drive-thru", neutralidad sin bloqueo en SKUs puros de menú ("super quesadilla carne asada", 145245) y giro inmediato ante saludo inequívoco en carrito vacío ("Buenas tardes.", 145146); (3) guardia closing:upsell_unrecognized_clarify en awaitingClosingUpsellReply (142941 "una baja" / 144752 "206.") + bloqueo universal anti-loro de dígitos sueltos sin mutación; (4) fusión determinista de platillo singular mixto en flatActions (145517 "una orden de super nachos de asada y de pollo" -> 1x Super Nachos Asada [Half Pollo]), mención explícita de ambas carnes al preguntar Regular o Super ("quesadilla mitad asada y mitad pastor"), y limpieza de notas/mods de arroz sobre platillos sin arroz en receta (155433 Torta Cubana jamás recibe "Poco arroz").
 * - `v1.6.58` (2026-12-30, Cero Pendientes de Software + Fix Forense Orden `#1049`, `#1101`/`#1100` 9:07 PM y Lote Live `ee1e5ef2`/`aad18897`/`4fcae733`/`7922ae26`): (1) **Agilidad y Oído Orden `#1049`**: extensión de cola vocal suave `+28` cuadros (`1.12 s`, `rms >= max(0.0028, nf*1.42)`) + nivelación suave por bloques (`activeRms < 0.016`) en `transcriber.ts` para finales bajos (`"...de milanesa?"` en Turno 1), `shouldRescueUnderTranscribedStub` rescata stubs de 1 palabra desde `>= 22` bloques vocales (`880 ms`, `"buche"` `32` bloques -> `"cuatro tacos de buche"` en `Dual-Ear`), mantiene `MAX_CONTINUOUS_VAD_MS = 6,800 ms` tras preguntas abiertas `"¿Algo más?"`/`"What else?"` (cero corte a `4.2 s` de `"No, van a ser cuatro... cuatro tacos de buche"`), omite la espera muerta de `1,550 ms` de coalescencia cuando `fromRescue` termina en silencio, y agrega `tryUpdateRecentQuantityFastImpl` (`0 ms`, `"No, van a ser cuatro..."` / `"hacer cuatro"` / `"cuatro, cuatro tacos de buche"` ajusta `1x -> 4x Taco Buche` al instante sin LLM); (2) **Cierres suaves `#1101`/`#1100` (9:06–9:07 PM) y Drenaje de Bocina HME/WASAPI (`ee1e5ef2`/`aad18897`)**: `cleanSoftTwoBlockClosePass` permite rescate `Dual-Ear` desde `voiceBlocks >= 2` (`SNR >= 10.5 dB`, `peakRms >= 0.0065`) para `"Es todo."` y `"No, thank you."` suaves, `DONE_PHRASE_RE` acepta `"Todo, (eso) es todo."` en `0 ms`, y `SILENT_TAIL_MAX_SPEAKER_LEAK_RMS = 0.095` purga colas `>= -20.4 dBFS` post-TTS evitando falsos `SPEECH_UNHEARD`; (3) **Preservación `pending.tier` (`4fcae733`) y rechazo de bebida de cierre (`7922ae26`)**: `mergeMatchingPendingTier` + retención de `priorTierPending` ante `update_item` lateral conservan `4x Mulita Asada` (`"¿Me da lechuga aparte?"`), y `"No, gracias"` en `drink_size` tras `offeredClosingUpsell` cancela la bebida pendiente y confirma la orden sin ciclar `"Antes de cerrar, ¿mediana o grande?"`; (4) **Dual-Ear WAV Real `#900`/`#865`/`d7823306`/`v1640`/`v1650`, Cero Traslape TTS `#794`/`a596feb6`, Vocab `100/100` y Fix Café `v1644`**: `postUnmuteEchoGuardSeq` (`160 ms`), `reverifyHalfTeaAguaFinal` (`#865`), `isSuspiciousNonDomainInterim` (`d7823306`), `shouldSkipPrimedStateList`, `prewarmPhraseInBackground` + `waitForCurrentPlaybackDrain(6_500)` + `queuedCustomerTurns`, y `isBareCoffeeCondimentsSideNote` con `endulzantes`/`splenda`.
 * - `v1.6.57` (2026-12-30, Fixes 3 abandonos en vivo `v1.6.56` — `24c66411`, `a596feb6`, `d7823306` en `#6 LA Central` Torre 1): (1) **Oído sin sesgo (`24c66411`)**: `shouldUseCleanUnprimedReverifyPrompt` usa transcripción limpia sin lista para `dish`, `dish_for_meat` y `nachos_placement`; `cleanMidSpeechPass` acepta `peakVoiceRms >= 0.0105` con `snrHp85Db >= 14.0`; y `4.2 s` VAD no recorta tras `hello_reassure_with_cart`; (2) **Hielo en bebida pendiente y cero `{Sin hielo}` en comida (`a596feb6`)**: `pending-resolver.ts` guarda `"no hielo"`/`"sin hielo"`/`"poco hielo"` en `pending.notes` manteniendo `drink_size` abierto (`Jamaica`), y `update_item` bloquea/redirige cualquier nota/modificador de hielo sobre platillos de comida (`Super Nachos Cabeza`); (3) **Anti-duplicado en recapitulación (`a596feb6`)**: detecta recaps demostrativos de ítems ya en carrito (`"Ese champurrado, los nachos de cabeza y"`) y ecos sueltos post-`remove_item`/recap (`"Champurrado"`, `"sí. Nachos de cabeza."`); (4) **Cierre tras doble `"Thank you"` (`d7823306`)**: `getMissingClosingDrinkDessertOffer` omite la oferta tardía tras dos agradecimientos consecutivos cerrando directo; (5) **Copy `drink_prompt` limpio** en `index.ts`.
 * - `v1.6.53` (2026-12-30, Auditoría Maestra 259/259 Torre 1 + 5 carros live v1.6.52): (1) P0 Receta Oficial Frijoles/Manteca (`s5#9 #707`, decisión Bodega 2026-12-17): Rule 9 + `FAST-PATH #1e7` `0 ms` (molidos/refritos = manteca de cerdo, NO vegetarianos; enteros/de la olla = aceite vegetal actualmente, próximamente manteca sin fecha exacta; cero `chicken broth`), (2) P0 `coffee_flow` + `"NO, CAFÉ!"` (`s8#30 #1363` live v1.6.52): bare `"café"`/`"coffee"` ya NO confirma café negro (pregunta si desea quitarlo o dejarlo negro); `wantsRemoveCoffee` acepta `"no, café"`/`"not coffee"`, (3) P0 `phantom_mod_claim` completo (`s8#20 #1321`, `s8#23 #1333`, `s8#26 #1344`, `s6#970`): `no_tomato`, `no_lettuce` (compuesto `"sin tomate ni lechuga"`), `no_ice`, `cheese_added`, coma en `cilantro_y_cebolla` y guardia por línea `cheeseOnDishRe`, (4) `englishFraming` agrega `half`, `grilled`, `refried`, `side of` (`s8#28 #1362` EN→ES).
 * - `v1.6.52` (2026-12-29, Auditoría completa día 222 autos Torre 1 + pruebas Roque 16:18/16:21 + 19 cafés + 5 fallos v1.6.51): (1) P0 horarios/festivos deterministas `0 ms` (HOY explícito Comedor vs Drive-Thru, fechas cortas "el 31" sin "de diciembre", fin de repetición "¿Cuántos tacos...?"), (2) P0 guardia anti-mentira `jack_cheese_claimed` (23:27:21 "with jack cheese" sin modificador en DB), (3) P0 tamaño de bebida huérfano ("so a medium", 22:42:49) pregunta bebida en vez de silencio de 18s, (4) P0 negaciones explícitas ("No coffee." 18:11:54 -> remove_item; "I did not say taco" / "no taco" 22:19:33 -> remove_item; regla "a la carte" ≠ Taco), (5) P0 downgrade Champurrado To-Go Box -> vaso individual (22:28:17), (6) P0 `INVALID_DRIVER_CUSTOMER_NAME_WORD_RE` bloquea "Sí"/saludos (22:21:11), (7) P1 cafés: `Splenda` en fast-path, guion natural Regular vs Olla, y cola `queuedCoffeeLineId` (22:48:06).
 * - `v1.6.50` (2026-12-29, Fixes reales `#826` / `b17aac0a`, `00af7a23`, `f5fb7577` y `d1861063`): (1) `transcriber.ts`: corta doble pasada `Dual-ear rescue -> reverifyContextualFinal`, restringe `suspiciousBareYesOnClosing` a cierres estrictos (excluye `drink_or_dessert`), usa prompt limpio sin lista en `drink_or_dessert >= 1.5s` y prohíbe reescribir `"Sí"`/`"Yes"` a bebida específica inventada (`"un Café de olla"`); (2) fast-path `0 ms` de queja pura (`"No, that's not what I asked for."` / `"eso no pedí"` / `"No, not that."`) que remueve `lastAddedLineId` al instante y limpia `pending`; (3) `blocked_cross_cat` y `blocked_no_cue` leen `args.item_name || args.name`, ignoran `item_name` vacío y respetan quejas/reemplazos recientes; (4) `swapDiscardMatch` suma `"remove an/one/my"` y `"in place of"` (`f5fb7577`) más `switch_followup_rescue` (`00af7a23`) cuando el cliente responde a `"what would you like to switch it to?"` con 1 sola bebida en carrito.
 * - `v1.6.49` (2026-12-29, Auditoría 30 min `v1.6.47` — `#7 85dbe584`, `#8 epoch=17`, `#6 530d3d6b`): (1) `FAST-PATH #2f2` + guardia `guard:rewrote_dup_drink_size_add` en `flatActions`: cambio de tamaño de bebida (`"Can you make that a large?"` / `"hazla grande"`) reemplaza atómicamente `Medium <-> Large` vía `update_item` (cero `Medium + Large Jamaica` duplicada); (2) refuerzo Taco Tuesday en `buildStoreInfoAndHoursSnippet` + guardia `guard:taco_tuesday_price_fix` en `finishTurn`: jamás citar `$2.29` como precio actual de los 9 tacos regulares en martes laboral (`$1.99 USD`); (3) `FAST-PATH #1a1` + `BENIGN_NON_CONFUSION_TURN_RE`: frases puras de espera (`"I can I get a quick second, please?"`, `"un segundito"`) responden al instante `0 ms` con `silence_nudge_en/es` (`1.00x` RAM) sin disparar `repeat_pull_screen_en`.
 * - `v1.6.48` (2026-12-29, Fix real WAV `lane1_20261229_150155_46s.wav` / `a526c20d` + `150247` / `f9dbe124`): (1) `fast-paths.ts`: bloquea degradación silenciosa de cantidad (`4x -> 1x Taco Asada`, `$7.96 -> $1.99`) cuando el cliente solo repite el platillo sin número explícito (`guard:blocked_implicit_qty_downgrade`); (2) `order-brain.ts`: número suelto con carrito no vacío que coincide con una línea existente (`"four"` con `4x Taco Asada`) confirma esa línea en vez de preguntar `"Sorry, four of which item would you like?"` (`guard:bare_number_matches_existing_qty`); (3) acorta el prompt al abrir orden separada (ej. `"Sure! What's for order two?"` / `"Claro, ¿qué va en la segunda orden?"`) para devolver el micrófono ~3.5 s antes y no comerse la Orden 2; (4) `lib/drive-thru-kore-order.ts`: notas de empaque tipo `"En plato separado"` van a `prepTrailingParts` (cero `"con En plato separado"`).
 * - `v1.6.46` (2026-12-29, Fixes reales WAV `lane1_20261229_135733_120s.wav` / `8854603c` — Cero eco absurdo `"linternas"` + Multi-condimentos exactos): (1) regla #11 + guardia determinista universal `guard:blocked_absurd_offmenu_echo` en `finishTurn` (`0 ms`, clip RAM `repeat_pull_screen_es/en` a `1.00x`): bloquea respuestas `"no manejamos / no vendemos / no tenemos / no hay <X>"` (o `"we don't carry/serve/sell/have <X>"`) ante `1..3` palabras cortas no alimentarias sin `?` ni verbo de pedido; (2) fix crítico en `order-brain.ts:6248` (`isStandaloneSideAdd`): al pedir múltiples condimentos juntos (`"todos los condimentos, cebolla asada, salsa picante, frijolitos, todo"`), ya NO convierte los 3 `add_item` (`Cebolla Asada`, `Salsa Roja`, `Beans`) en 3 `update_item` de `Cebolla Asada (Cortesía) qty=3` borrando salsa y frijoles; (3) `guard:frasquitos_beans_to_courtesy` ahora incluye `frijolitos`/`condimentos` (`Frijol de la Olla (Cortesía) $0.00`, jamás cobra `$2.49` sin `"orden de"/"side of"/"refritos"`); (4) `ANTI_LIE` agrega validación real de `frijol_added`, `cebolla_asada_added` y `salsa_added`.
 * - `v1.6.45` (2026-12-29, Fixes reales WAVs `132453`, `131646` y `131428` en `#6 LA Central`): (1) `132453`: `"No salsa"` / `"Sin salsa"` / `"No chiles"` / `"No jalapeños"` jamás pierden `"no"` en `stripExtraFillers` ni preguntan `"Green or red salsa?"`; (2) `131646`: guardia `0 ms` para `"Regular"`/`"Super"` aislado sin `pending` (cero duplicado `Burrito Pollo`), guardia anti-pregunta fantasma Regular/Super sobre platillo ya confirmado, `"los tacos vienen plain"` actualiza línea existente en vez de triplicar tacos, y detector verbal de cajera ampliado; (3) `131428`: `"Adentro"`/`"Inside"` en inglés se lee `"inside"` (jamás `"and Adentro"`), `localizeDishNameEn` (`Burrito Pollo` -> `chicken burrito`) y *Dual-Ear* re-verifica `"Yes"`/`"Sí"` aislado tras `"Anything else?"`.
 * - `v1.6.44` (2026-12-29, Auditoría forense WAV real `lane1_20261229_120528_112s.wav` / `ff580c36` — Café tamaño único, reemplazo sin duplicación y cremas/azúcares acotados): (1) si piden café con tamaño (`large/medium/small/grande/mediano/chico`) sin tipo (`regular` vs `de olla`) ni contenedor bulk, aclara en `0 ms` que el café viene en un solo tamaño (sin onzas salvo que pregunten) y pregunta Regular o de la Olla (`pending.kind = 'coffee_type'`, sin agregar `Coffee` silenciosamente); (2) `FAST-PATH #2c` permite reemplazar `Coffee <-> Café de olla` vía `update_item` incluso durante `pending.kind === 'coffee_condiments'` (`"Yeah, I want a large coffee pero de olla"` -> `update_item` en lugar de duplicar 2 cafés); (3) `"Sí, me da otro café"` sin tipo pregunta Regular vs de la Olla en `0 ms`; (4) `"Okay, está bien"` en `coffee_condiments` acepta el café tal cual (`pending = null`); (5) `pairMatch` soporta `"five creams, three sugars"` / `"5 cremas, 3 azúcares"` acotado a un solo `lineId` (jamás rocía a todos los cafés del carrito salvo `"cada uno/both/each/all"`), y guardia LLM `update_item:blocked_multi_coffee_spray` bloquea ráfagas multi-línea de cremas/azúcares.
 * - `v1.6.40` (2026-12-28, Auditoría Acústica Profunda 51 WAVs / 63 Autos — Oído Limpio Wideband & Cero Word-Swap): `A5b` resolución determinista `0 ms` de `pending.kind === 'salsa_color'` para `"Aparte, los dos."` / `"las dos aparte"` / `"both on the side"` / `"los dos"` / `"ambas"` (`Salsa Verde` + `Salsa Roja` aparte sin intercambio forzado a `"verde"`, `#208`) y re-pregunta determinista en `"Aparte."` / `"on the side"` sin color (`"Claro, aparte. ¿La prefiere salsa verde, salsa roja, o las dos?"`, conservando `pending.kind = 'salsa_color'`); compuerta acústica por `dBFS`/`SNR` (`turnOpts.acoustics`) que suprime `repeat_pull_screen` en voces fuertes/cercanas (`speechPeakDbFs >= -16 dBFS` -> repetición normal cortés, `#90`) y dispara `repeat_pull_screen` desde Turno 1 en voces tenues/lejanas (`speechP90DbFs < -35 dBFS` o `snrHp85Db < 14 dB`).
 * - `v1.6.39` (2026-12-27, Auditoría Forense Corte 5:30 PM — 11 WAVs / 16 Autos Reales #6 LA Central): `P0-2` pausa respiratoria `hold:open_filler_breath` con puntuación invertida inicial `¿` (`"¿Me das"`, `"¿Me puedes dar"`, `#585`), retención silenciosa de acuses/disculpas aisladas de Turno 1 con carrito vacío (`"Sí."`, `"Sorry,"`, `"Perdón"`, `"Disculpe"`, `#585`/`#610`, jamás con `pending` activo o líneas en carrito), y desambiguación determinista `0 ms` de cantidad suelta `2..12` con carrito vacío (`"tres"` -> `"Claro, ¿tres de qué platillo le gustaría: tacos, burritos, quesadillas o mulitas?"`, jamás `"ordenar de tres"` que TTS pronuncia `"de postre"`, preservando cantidad para `"super burritos de asada"` -> `3x Super Burrito Asada` `$35.07`); `P1-1` recorte de sufijo `"Hello?"`/`"¿Hola?"` en `pending` (`"Beef. Hello?"` -> `1x Super Burrito Asada` `$11.69` `<10 ms`, `#567`), reemplazo inmediato de familia recién agregada (`2x Super Burrito Asada` -> `"Pues... ¡Mulitas!"` -> `2x Super Mulita Asada` `$11.98`, `#580`) y rescate `"free <platillo>" -> "three <platillo>"` bajo beeps HME de Carril 2 (`#575`) con FAQ `0 ms` para preguntas reales `"Do you have free tacos?"`.
 * - `v1.6.38` (2026-12-27, Auditoría Forense 66 WAVs / 75 Autos Reales — Cero Regresión): `P0-3` guardia determinista `salsa_color` (`#85` re-pregunta verde/roja en `"extra"`/`"salsa"` y bloquea `Salsa Roja` inventada); `P1-1` aclaración envases separados `[1/1]` vs dos cuentas cuando dicen `"separate orders"`/`"por separado"` tras 1 línea `qty >= 2` (`#96`); `P1-2` prioridad `huevos modifiers`/`tortilla` antes de `meat` (excluyendo `half meat`) + preservación `Plato Asada [Half Pollo]` en `buildSafeReplyFromToolError` (`#166`); `P1-3` `guard:blocked_phantom_dedup` benigno al cerrar con ítem ya en carrito + cola `queuedFoodItem` / rescate multi-ítem en `drink_size` (`#1509`) + fast-path `0 ms` y filtro de stopwords en `register_driver_pickup` (`#1526`, `#1527`); `P1-4` FAQ `0 ms` de ingredientes para *Breakfast Burritos* (`#2`) y *Huevos a la Mexicana* (`#96`), re-saludo cálido en `"¿Cómo?"` con carrito vacío + `"¿Es un robot?"` (`#1450`), `"una quesadilla regular"` -> `Quesadilla Queso` sin heredar carne (`#213`), cantidad en `dish_for_meat` (`#156`), `"Poco arroz"` limpiando `[No Rice]` (`#243`) y filtro de `No <Ingredient>` no pedidos en `update_item` (`#282`); `P1-5` bloqueo de fast-close ante auto-corrección/artículo abierto (`"No, uh, a"`, `#1474`) o rechazo de platillo (`"No, not a..."`, `#9`).
 * - `v1.6.34` (2026-12-26, Turbo Agilidad & Voz Instantánea): compacta y memoiza `staticSystemPrompt` (recorta `learnedRules` de `26.5 KB` a `<= 13 KB` ahorrando `~3,400` tokens/turno y eliminando picos de `5 s` sin perder reglas prioritarias); agrega fast-path `0 ms` para saludos genéricos de delivery pickup (`"Hi, here to pick up an order."` / `"Vengo a recoger una orden."` -> clip RAM `ask_driver_platform_en/es`), en coordinación con caché WSOLA `WeakMap` (`< 3 ms`), `ram_stitch` 2-partes en `voice-synth.ts` y endpointing/rescate más ágiles en `transcriber.ts`.
 * - `v1.6.33` (2026-12-26, Auditoría Forense Orden #1001 + `c1bdede5`): agrega `"beans"`/`"side of beans"`/`"free beans"` y anti-confusión `"beans" vs "pizza"` en `contextual-ear.ts` (`close_condiments`, timeout `2,400 ms`, `flatGain <= 3.0x` — probado `1,401 ms` en WAV real de `#1001`); bloquea respuestas tipo `"We don't serve pizza here"` ante palabras sueltas mal oídas tras `close_condiments` pidiendo aclaración de extras en `0 ms`; rescata `"no veces"`/`"no ves"` -> `"No, that's it."` en sesiones en inglés (`#1001`); agrega `Torta Milanesa`/`milanesa torta`, `cubana torta`, `might get` y `larger/bigger champurrado` + `can it be` en `fast-paths.ts` (`0 ms`, evitando `"One quick sec."` y duplicado de Champurrado en `c1bdede5`).
 * - `v1.6.32` (2026-12-26, Auditoría Forense Orden #994): calibra el Oído Dual (`flatGain <= 3.0x`, buffer `12 s`, prompt de micrófono exterior suave que decodifica 5/5 el audio real de `#994` con 0 falsos positivos en ruido) + rescate automático `reverifyUnderTranscribedFinal` cuando el cliente habla `>= 1.6 s` reales pero Live ASR solo capta `1-2` palabras (ej. `"chiles"` tras pedir jamaica + frijolitos + cebolla + chiles); fast-path `0 ms` para `"chiles"` suelto (`"¿Chiles asados con cebolla o en vinagre?"`, jamás `"en su platillo"`) y `"chile serrano"`/`"chile asado"` -> `Cebolla Asada (Cortesía)`; y colapso de repetición `"tacos de pollo cuatro tacos de pollo"` -> `0 ms` fast-path.
 * - `v1.6.31` (2026-12-26, Auditoría Forense #941/#945/#962/#977 + live v1.6.30): prohíbe alucinación "al carbón" en prompt + sanitizador pre-TTS + fast-path `0 ms` de menú general (`¿Qué hay?`/`¿Qué tienen?`) y hora PT correcta (`>= 7 PM` = Buenas noches); honra `"Pero dame un segundo"` antes del nudge `pending` (`20 s` en vez de `10 s`); acepta `"No, está bien."`/`"Está bien."`/`"Así está bien la orden."`/`"No, me habrían space."` cerrando en `0 ms` sin doble pregunta ni envenenar `hadConfusionOrRepeatInSession`; corrige coma en `MEAT_ONLY_BURRITO_CUE_RE` (`#962` `"nomás la carne, arroz y frijoles"` ya no sobrecobra `+$2.00`); corrige `CLOSE_EXTRA_OK_RE` (`limes?`/`lemons?`/`limon(?:es)?`) + rescate `limits`/`lines` -> `Limes` en `close_condiments` + `vocab.ts` + `NOISE_SERMON_REPLY_RE` + `consecutiveFailureTurns` + `2` turnos consecutivos ES para destrabar idioma (`#941`); omite readback en órdenes sencillas de `1-2` líneas con mods triviales/bebidas y busca en últimos `4` turnos de Kora (`#977`, `2615246b`, `d9a43bbf`, `9e6eb408`); y protege `696c571e` (`"pizza"` suelta en `close_condiments`).
 * - `v1.6.30` (2026-12-26, Oído Guiado por Estado + Super Nachos inteligente + `#893`/`#85cf53c6`): integra `contextual-ear.ts` (todo el menú guía al verificador de audio), `nachos-placement.ts` (pregunta crema/guacamole/queso encima vs aparte en 1.er Super Nachos y recuerda la elección para preguntar *"¿también quiere X aparte?"* en el 2.º+), fija nombre real del platillo en `pending='tier'` cuando se agrega otro plato junto (`#85cf53c6`), y localiza `Poco guacamole`/`Poca crema`/`Poco queso`/`Partido en dos` en inglés (`#893`).
 * - `v1.6.29` (2026-12-26, agilidad + voz natural + `#f3e64ac4`/`#bca34d41`/`#57372bcc`): `systemInstruction` 100% estático para habilitar caché implícita de Gemini (`cachedContentTokenCount` en logs) + soporte opcional `KORE_LLM_SERVICE_TIER=priority`, fast-path `0 ms` de ingredientes (`"What does it have in it?"`), candado que bloquea `confirm_order` en preguntas (`"¿No le están poniendo qué, perdón?"`), `spanishFraming` ampliado, cola `queuedDrink` para no olvidar bebidas junto a `pending='tier'` (`"burrito y una jamaica"`), tope `qty` en exclusiones `$0.00` de `update_item`, voz natural `1.00x` cálida y endpointing `950 ms` en frases completas.
 * - `v1.6.28` (2026-12-26, emergencia `#b79b361d` `5:58 PM`): amplía `HUMAN_CASHIER_REQUEST_RE` (`representative`, `somebody`, `manager`, `supervisor`, `employee`, `team member`, `gerente`, `representante`, `alguien`), fast-path `0 ms` para `"no cheese or cream"`/`"no sour cream"` en tacos regulares (ya van solos), limpia notas huérfanas (`"or cream"`), evita estampar `"On the side"` huérfano sobre tacos cuando piden arroz/frijol, baja auto-handoff por confusión consecutiva de `3 -> 2` y transfiere de inmediato ante frustración repetida (`"no, no, no"` tras error previo).
 * - `v1.6.27` (2026-12-26): omite readback redundante en órdenes de `1` línea recién leídas textualmente en el turno previo (`#88b4ba99` `"burrito doble frijol sin arroz"`), acepta `"No, no, ya no. Gracias."` en `BARE_NO_DRINK_REPLY_RE` (`#a51fd138`) y sube `MICRO_ACK_DELAY_MS` de `900 ms` a `1,600 ms`.
 * - `v1.6.26` (2026-12-26): colapso de tartamudeos (`"dos órdenes de dos órdenes de dos platos"` `#060b3d5f`, `"Can I Can I"` `#05286c8b`), guardia `"en ese plato"`/`"on that plate"` contra `add_item` fantasma (`#060b3d5f`), no auto-agregar `1x Regular` cuando reformulan la misma carne/familia en `pending='tier'` (`#05286c8b`), `guacamole_added` en `ANTI_LIE` (`#05286c8b`), limpieza genérica `ni <ingrediente>` (`#060b3d5f`) y cierres repetidos (`"Es todo. Es todo."` `#4e6abf23`).
 * - `v1.6.25` (2026-12-26): regla directa Carlos (tacos `1..15` + `0..2` bebidas individuales saltan readback), fix `ANTI_LIE` cuando termina en `?` + traits `cilantro_y_cebolla`/`super_burrito` (`#032beb6c`, `#02dc0240`), corte de bucle `pending='tier'` (`tierAskCount >= 2` -> Regular, `#362ef317`) + preservación `Half <Meat>` en burrito mixto (`#032beb6c`), muletilla inicial en `BARE_NO_DRINK_REPLY_RE` (`"Ah, no."` `#02dc0240`), fast-path `AI_IDENTITY_QUESTION_RE` (`#f6ead452`), limpieza `con ni salsa` (`#b42c46ce`), bloqueo de reversión `confirmed -> abandoned` por comentario AI (`#e05d70bf`), `micro_ack` RAM `900 ms` y script solo-lectura `reconcile-kore-toast.ts`.
 * - `v1.6.24` (2026-12-26): humanización conversacional (`24.1–24.5`): historial anti-repetición de últimos 3 `acks`/`tails` (elimina monotonía `Muy bien`/`¿Algo más?`), eco acumulado (`"ya van 6 en total"`), concordancia estricta género/número (`formatRegularOrSuperQuestion`/`formatDrinkSizeQuestion` — `#397a07a4`), strip de pre-anuncio `"mediana. ¿Mediana o grande?"` (`#bf8dae35`), `Opción A` inteligente (sin freno en carritos `1` ítem `<$12` y consistente en `confirm_order` del LLM), `canUseFastSendoff` estricto (`<=2 líneas / <=5 piezas / <$25`), idioma `sticky` reforzado, sanitizador de fugas ES/EN pre-TTS y silencio respirable `4s` en `OPEN_FILLER_STARTER_RE` (`S07`).
 * - `v1.6.23` (2026-12-26): integridad post-auditoría 3 días + 47 autos `v1.6.22` (`B1` tacos carne+queso, `B2` `Meat Only` simétrico + `"no arroz, no frijol"`, `B3` guardia universal `anti-lie` por diff real, `B4` cantidades reales/trailing close/`cilantro` en extras, `B5` `driver_pickup` multi-orden + nombres compuestos, `B6` `DONE_PHRASE_RE` + `"No. Thank you."` + compuerta `"flan"` + polaridad opuesta + bloqueo `autoConf` tras error, `B7` anti-eco saludo + `"live person"` handoff + anti-alucinación de clima + bloqueo `clarify:meat` tras extra).
 * - `v1.6.21` (2026-12-24): implementa política oficial de agua/hielo de Drive-Thru vs Dining Room (`#547` / `191d90b4`): `FAST-PATH #5g` directo `$0.00` para `Water Cup (Cortesía)` (agua o agua+hielo), `Ice Cup (Cortesía)` y `Courtesy Water Bottle (Cortesía)` (botellita chica gratis, distinta a `Bottled Water` de venta `$1.19 USD`), guardia anti-mentira de agua, mensaje honesto en `line_not_found` y rescate `Dual-ear` de 3 bloques (`>=0.020 RMS`) post-unmute para cierres cortos como `"Oh, that's it."`.
 * - `v1.6.20` (2026-12-24): deduplica `add_item` del LLM contra `auto_regular` en el mismo turno (`#26474527`), permite `"Oh, gracias."` / `THANKS_ONLY_RE` como cierre tras condimentos (`#8adcad50`), soporta carnes mixtas en `Taco Plate` (`"dos de asada y uno de pollo"`, `#537b7a48`), corrige regex plural en `fulfilledPriorMeatInTurn` (`#391cd7db`), rescata `chuflados/puldados/porados -> champurrados`, `large peanut -> large piña` y `with like cheese -> jack cheese` (`#51fa9f9b`, `#19a3fef1`, `#a50e3a4d`), y amplía candado ES->EN (`miga`/`sopa`/`pastor`/`harina`, `#4cde4d28`, `#f749e76b`).
 * - `v1.6.19` (2026-12-24): permite cierre directo con `"Así está bien"` / `"No, está bien así"` / `"that'll do"` (`#2e821f8a`, `#af0f6419`), bloquea `register_driver_pickup` en órdenes de comida sin señal real de delivery (`Tá Bien`), evita auto-agregar `Mulita` al corregir `pending` a `Burrito` (`#58ef79f5`), refuerza guardia anti-mentira (`both super`, `torta de huevo con queso`, `cebolla adentro` — `#0bdd7fe3`, `#cc797061`), limpia frases contradictorias con `¿Lo prefiere Regular o Super?`, localiza `EXTRA` -> `"aparte"` (`#a5011436`) y bloquea saltos accidentales ES->EN del LLM.
 * - `v1.6.18` (2026-12-24): exime cierres conocidos (`"No, eso es todo, gracias."`) en `Dual-ear` (`#634fcd2c`), rescata `"inside the frijoles"`/`"un side de frijoles"` -> `Frijol de la Olla (Cortesía)` `$0.00` sin poner nota `"Inside"` huérfana (`#4d615bd0`), rescata `"vana"` -> `Torta Cubana` (`#687d44cc`), y evita cobrar `Tortilla de Maiz` (`$1.59`) cuando piden tacos con `"una sola tortilla"` / `"con una tortilla"`.
 * - `v1.6.17` (2026-12-24): bloquea número suelto sin platillo (`"cuatro"` -> `+$9.16`, `#a10f2696`), habilita cortesías `frijol`/`salsa` a media orden (`frijol` singular -> `Frijol de la Olla (Cortesía)` `$0.00`), guardia global anti-mentira de frijol, `"Solamente, eso está bien."` fast-path y bóveda SSD `15,000` clips.
 * - `v1.6.16` (2026-12-24): fast-path y clip RAM para `champurrado to-go` / `¿tienen el champurrado to go?` preservando español; combinado con `BargeInDetector` (`off|shadow|live`) y rescate `Dual-ear` post-Kore (`600 ms` pre-roll + `flatGain 3.5x`).
 * - `v1.7.3` (2026-12-31, WAV `lane1_20261231_135955_84s.wav` / `0a5d905d`): (1) `FAST-PATH #2f1b2` parte una línea existente (`2x Taco Asada -> 1x + 1x [En otro plato]`) cuando piden `"one asada taco on the side / on a separate plate by itself"` sin agregar un 5.º taco; (2) `hasRemoveOrOverrideCue` admite `still`/`siguen siendo`/`too many` para no bloquear `remove_item` tras truncación de `"No, no, no"`; (3) `case 'incomplete_order_items'` deja de caer al fallback genérico `"Sure, which meat would you like?"` con `rawDishName: ''`.
 * - `v1.7.2` (2026-12-31, incidentes en vivo `b3ce4664` / `a890d95d` / `6ff09450`): (1) switch limpio de idioma ante apertura inequívoca (`"Can I get a asada quesadilla?"`, >=4 palabras no-platillo); (2) `upsell_yes_clarify` respeta si ya hay bebida/postre en carrito (usa `ask_which_dessert_*` RAM 0 ms); (3) `clearAbandonedCartForNextCar` limpia carritos huérfanos ante `"those people left"` / `"new person"`; (4) guardia `guard:bare_drive_thru_noise` evita `"You're already in the drive-thru lane!"`; (5) enriquecimiento determinista `$0.00` Prep Options (`Sope Dorado`, etc.) en `add_item` del LLM cuando hay 1 solo ítem en el turno.
 * - `v1.7.0` (2026-12-31, Module D — Contrato `DB-1`, Máquina de Estados Café/Cantidad/Split/Swap, Mutadores Anti-Mentira, Verdad de Menú/Festivos/Pickup y Flash-Lite Rápido):
 *   (1) Contrato `DB-1`: compuerta acústica pura en `repeat_pull_screen_*` (`speechP90DbFs < -36 && snrHp85Db < 11 && speechPeakDbFs < -22`, máx. `1x`/auto; neutral `REPEAT_NOISE_REPLY_ES/EN` cuando `acoustics == null` o `snrHp85Db >= 11`), `popUnspokenKoreReply(replyText?)` y `exportSnapshot` con `structuredClone`.
 *   (2) Café y bebidas 50/50 (`§D.1`): blindaje de los 5 secuestros de café (`wantsPlainCoffeeFollowup`, `pairMatch` sin `existingCoffeeLine` + bloqueo `"cinco y cinco"`, `allowCoffeeTypeSwap`, `coffeeReplaceTurn` y `"un café"` cruzado), `Café de olla` directo sin preguntar crema/azúcar (`BR-07`), `"azúcar Splenda"` -> `[Splenda]` y café 50/50 `Café de olla` (`$3.79`) + `[Mitad Regular]`.
 *   (3) Matemáticas multi-ítem, split parcial (`2x Super -> 1x Super + 1x Super [mod]`), decremento `"Remove one"` (`2->1`), swap en sitio (`replaceLineId`), upgrade de bebida y guardia `expectedSubOrders` en órdenes de arroz/frijol/tortillas/carne (`§D.2`).
 *   (4) Cero `phantom_mod_claim`, fusión de `line.notes` cláusula por cláusula limpiando `[No Onions]` contradictorio, `+3oz` (`+$1.99`) adentro vs `$2.49` side, verdad completa de menú (`Gallon Agua Fresca` `$14.59`, `Champurrado To-Go Box` `$27.89`, `Orden Tortillas` `$1.59`, `<N> platos <M> tacos`, `Super Nachos No Carne`, `Torta de Huevo con queso`, `tripa` descontinuada, cero tomates crudos aparte), horarios festivos `"mañana"`/`"pasado mañana"`, pickup `"Maria A."` / `"An Nguyen"` + bloqueo `"A, T"` + ventanilla única, handoff humano inmediato y `ThinkingLevel.MINIMAL` (`§D.3–§D.4`).
 * - `v1.6.15` (2026-12-24): bloquea `cancel_order` del LLM sin intención confirmada (`#9a16c222`), actualiza línea existente en `No Sour Cream` (`#e6907d58`, pregunta si `qty > 1`), `repeat_order` determinista `0 ms` leyendo todas las líneas (`#dfe17c46`), extras de cierre compuestos con `frijoles extra` -> `Frijol de la Olla (Cortesía)` (`$0.00`) y nombres hablados naturales sin `(Cortesía)`/`Beans`.
 */

import './env'
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { formatCustomerStoreName } from '../../../lib/customer-store-names'
import {
  buildCompactMenuCatalog,
  buildKoreModifierRulesText,
  buildLearnedRulesSection,
  getKoreStoreTaxRate,
  type KoreKnowledgeEntry,
  type KoreStoreRow,
  loadKoreKnowledge,
  loadKoreMenu,
  loadKoreStore,
} from '../../../lib/drive-thru-kore'
import { type ActiveKoreLearnedRule, loadActiveKoreLearnedRules } from '../../../lib/drive-thru-kore-learning'
import {
  applyKoreTool,
  computeKoreTotals,
  createKoreOrderState,
  customerAskedOrderTotal,
  detectCebollaJalapenoSplitNote,
  detectKoreSpokenLanguage,
  detectKoreSpokenLanguageDetailed,
  findSuperCounterpartInMenu,
  KORE_OFFICIAL_BEANS_OIL_LARD_TRUTH,
  findUnavailableMeatsInText,
  formatKoreSpokenOrderReadback,
  formatKoreSpokenUsdEs,
  formatKoreUsd,
  isExplicitWholeOrderCancelIntent,
  type KoreMenuItem,
  type KoreOrderState,
  type KoreToolOptions,
  normalizeKoreText,
  resolveKoreMenuItem,
} from '../../../lib/drive-thru-kore-order'
import { getOfficialStoreHolidaySchedule, getUpcomingOfficialStoreHolidays } from '../../../lib/holidays'
import { shouldBlockUnconfirmedCancelOrder } from '../../../lib/kore-shared-speech'
import {
  BURRITO_REGULAR_PAID_ADDONS,
  buildNachosSideNotes,
  buildPlacementNotes,
  detectBurritoPlacementKind,
  formatNachosPlacementQuestion,
  formatNachosToppingsSpoken,
  formatPlacementItemsSpoken,
  isSuperNachosName,
  mergePlacementIntoNotes,
  parseDishPlacementFromText,
  parseExistingPlacementFromNotes,
  parseNachosPlacementFromText,
  resolveNachosQuesoModifier,
  type PlacementIngredient,
  type SessionNachosPlacement,
} from './nachos-placement'
import {
  ADDITIVE_QTY_CUE_RE,
  AI_IDENTITY_QUESTION_RE,
  AMBIGUOUS_SINGLE_EN_WORD_RE,
  ANY_DRINK_LINE_RE,
  BARE_HESITATION_FILLER_RE,
  BARE_NO_DRINK_REPLY_RE,
  BARE_NUMBER_ONLY_RE,
  BENIGN_NON_CONFUSION_TURN_RE,
  CLEAR_SINGLE_EN_WORD_RE,
  COLD_DRINK_LINE_RE,
  CUSTOMER_QUESTION_RE,
  DONE_PHRASE_RE,
  DRIVER_NAME_STOPWORDS_RE,
  EXPLICIT_CANCEL_EXTRA_RE,
  EXPLICIT_SALSA_COLOR_RE,
  EXTRA_DISH_ONLY_RE,
  EXTRA_ITEM_IN_REPLY_RE,
  detectContradictoryModifierPolarity,
  extractDriverOrdersFromText,
  NO_RICE_NO_BEANS_BURRITO_CUE_RE,
  formatUnavailableMeatLabel,
  hasBulkDrinkContainer,
  HELLO_OR_PRESENCE_RE,
  HUMAN_CASHIER_REQUEST_RE,
  ISOLATED_BORRADO_RE,
  isSuspiciousCrossLangShortHallucination,
  matchUnavailableNonMenuFast,
  MEAT_ONLY_BURRITO_CUE_RE,
  MODIFIER_IN_REPLY_RE,
  MULTI_BULK_RE,
  NOISE_SERMON_REPLY_RE,
  normalizeAsrOrderPhrases,
  OPEN_FILLER_STARTER_RE,
  OUTSIDE_NOISE_REPEAT_RE,
  POQUITO_BURRITO_RE,
  RECAP_DONE_CUE_RE,
  RECAP_TURN_INTRO_RE,
  PULL_CLOSER_SCREEN_EN,
  PULL_CLOSER_SCREEN_ES,
  REPEAT_NOISE_REPLY_EN,
  REPEAT_NOISE_REPLY_ES,
  REJECT_PENDING_RE,
  SOPES_MISHEAR_RE,
  STRAY_SINGLE_ARTICLE_RE,
  stripPendingTrailingAudioCheck,
  THANKS_ONLY_RE,
  TURN1_BARE_ACK_OR_APOLOGY_RE,
} from './asr-normalizer'
import {
  type KoreSpecialHourRow,
  loadMenuDiskSnapshot,
  saveMenuDiskSnapshot,
} from './menu-disk-cache'
import {
  computeProjectedTotalWithExtraItemImpl,
  type FastPathsCtx,
  tryAnswerTotalOrPendingPriceFastImpl,
  tryFastPathSingleItemImpl,
  tryMixedDrinkFastImpl,
  trySwapRecentDishFamilyFastImpl,
  tryUpdateRecentQuantityFastImpl,
} from './fast-paths'
import {
  ALREADY_HAS_CHEESE_ITEM_RE,
  appendNoteUnique,
  CANONICAL_MEAT_LABEL,
  EXPLICIT_MULTI_ADDON_RE,
  extractCanonicalMeats,
  extractExplicitModifiers,
  extractExplicitQuantityNearDish,
  extractHalfCoffeeMix,
  extractIceNote,
  extractScopedItemClause,
  extractTurnExplicitModifiersForItem,
  getTierFamily,
  inferBurritoTierFromRecipe,
  inferSuperFromExcludedSuperOnlyMod,
  isModifierOnlyTurn,
  mergeLineNotesPreservingClauses,
  mergeModifiersUnique,
  normalizeDrinkItemName,
  normalizeTacoPlateItemArgs,
  NUMBER_WORD_MAP,
  OOS_SYNONYMS,
  PAID_ADDON_MOD_RE,
  stripDrinkSizeWords,
  stripRedundantCheeseModifier,
} from './modifier-extractor'
import { type PendingResolverCtx, tryResolvePendingFastImpl } from './pending-resolver'
import { normalizeRescueSpanPcm16, wrapPcm16MonoToWav } from './transcriber'
import {
  buildConsolidatedConfirmScriptPure,
  ENGLISH_ACKS,
  formatDrinkSizeQuestion,
  formatRegularOrSuperQuestion,
  getPacificBusinessDate,
  getPacificTimeContext,
  isSpanishFeminineDish,
  isSpanishFeminineDrink,
  localizeDishNameEn,
  matchPrewarmedClipKey,
  sanitizeKoreSpokenReply,
  SPANISH_ACKS,
} from './spoken-formatter'
import {
  applySplitOrderCue,
  buildNextSubOrderPromptReply,
  buildSubOrderTransitionReply,
  CANCEL_SPLIT_ORDER_2_RE,
  clampSubOrderNum,
  getEffectiveLineSubOrder,
  getSubOrderLines,
  makeSubOrderState,
  stampExistingLinesSubOrder1,
  type SubOrderIndex,
  type SubOrderNum,
  syncSplitOrderFromReply,
} from './sub-order-state'
import {
  KORE_NATIVE_ENGINE_VERSION,
  type BrainTurnResult,
  type KoreLang,
  type KoreOrderBrainSnapshot,
  type OutOfStockItem,
  type PendingClarification,
  type TranscriptEntry,
} from './types'
export { KORE_NATIVE_ENGINE_VERSION, type KoreOrderBrainSnapshot }

const INVALID_DRIVER_CUSTOMER_NAME_WORD_RE =
  /^(?:pick|picking|pickup|picked|up|doordash|door|dash|uber|eats|ubereats|grubhub|grub|hub|postmates|caviar|delivery|delivering|driver|order|orders|orden|ordenes|órdenes|pedido|pedidos|recoger|recogiendo|recojo|para|for|from|have|got|tengo|vengo|traigo|here|aqui|aquí|online|mobile|app|window|ventana|please|por|favor|gracias|thanks|thank|you|uh|um|eh|ah|hi|hello|hola|s[ií]|yes|yeah|yep|yup|no|nope|ok|okay|okey|claro|buenas|buenos|al[oó]|mande|este|correcto|correcta|nada|listo|sure|alright|hey|the|large|medium|small|mediana|mediano|grande|chica|chico|regular|tacos?|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?|horchatas?|jamaicas?|iced|tea)$/i

const EXTRA_HUMAN_ESCALATION_RE =
  /^(?:(?:no[\s,!.]*)+|(?:disculp[ae]|perd[oó]n|oye|oiga|por\s+favor|please|hey|excuse\s+me)[\s,!.]*)*(?:(?:la\s+|el\s+|un[ao]?\s+|con\s+(?:la\s+|el\s+|un[ao]?\s+)?)?(?:cajer[ao]|representante|persona(?:\s+real|\s+en\s+vivo|\s+de\s+verdad)?|humano|encargad[ao])(?:\s*,?\s*(?:por\s+favor|please))?|(?:you\s+)?don'?t\s+(?:you\s+)?have\s+(?:a\s+|an\s+)?(?:live|real)?\s*person)[.!?\s]*$/i

function lineModNoteFingerprint(
  mods: ReadonlyArray<string | { name: string; quantity?: number }> | undefined,
  notes?: unknown
): string {
  const modPart = Array.isArray(mods)
    ? mods
        .map((m) =>
          typeof m === 'string'
            ? normalizeKoreText(m)
            : `${m.quantity && m.quantity > 1 ? `${m.quantity}x ` : ''}${normalizeKoreText(m.name)}`
        )
        .filter(Boolean)
        .sort()
        .join('|')
    : ''
  const notePart = typeof notes === 'string' ? normalizeKoreText(notes.replace(/\[Orden\s+[1-4]\]/gi, '').trim()) : ''
  return `${modPart}##${notePart}`
}

function restoreLeadingAnOrMyDriverName(extractedName: string, rawCustomerText: string): string {
  const clean = extractedName.trim()
  if (!clean || /\s/.test(clean)) return clean
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = new RegExp(`\\b((?:An|My)\\s+${escaped})\\b`, 'i').exec(rawCustomerText)
  if (!m) return clean
  const full = m[1].trim()
  if (/\b(?:order|orders|pickup|delivery|online|mobile|doordash|uber|grubhub|postmates)\b/i.test(full)) return clean
  // Solo restaurar si en el texto original venía capitalizado ("An Nguyen", "My Tran") o si era respuesta directa sin "for an order"
  if (/^(?:An|My)\s+[A-ZÁÉÍÓÚÑ]/.test(full) || /^\s*(?:an|my)\s+[a-záéíóúñ]{2,}\s*[.!?]*$/i.test(rawCustomerText)) {
    return full
      .split(/\s+/)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ')
  }
  return clean
}

function isInvalidDriverPickupCustomerName(rawCandidate: string): boolean {
  const cleaned = String(rawCandidate || '')
    .replace(/^[.,!?¿¡\s'"]+|[.,!?¿¡\s'"]+$/g, '')
    .trim()
  if (cleaned.length < 2 || cleaned.length > 45) return true
  if (/^\d+$/.test(cleaned)) return true
  if (DRIVER_NAME_STOPWORDS_RE.test(cleaned)) return true
  const words = cleaned
    .split(/[\s,]+/)
    .map((w) => w.replace(/^[.,!?¿¡'"]+|[.,!?¿¡'"]+$/g, ''))
    .filter((w) => Boolean(w) && !/^(?:and|y|&)$/i.test(w))
  if (words.length === 0) return true
  // Bloquear monosílabos aislados ("a", "an", "my", "A") o deletreos cortos sin nombre ("A, T" -> ["A", "T"])
  if (words.length === 1 && (/^[a-z]$/i.test(words[0]) || /^(?:a|an|my)$/i.test(words[0]))) return true
  if (words.every((w) => w.length <= 1)) return true
  return words.some((w, idx) => {
    // Permitir inicial de apellido ("Maria A.", "Carlos A.") y nombres reales como "An Nguyen" / "My Tran"
    if (idx >= 1 && /^[a-z]$/i.test(w) && words[0].length >= 2) return false
    if (idx === 0 && words.length >= 2 && /^(?:an|my)$/i.test(w) && words[1].length >= 2) return false
    return DRIVER_NAME_STOPWORDS_RE.test(w) || INVALID_DRIVER_CUSTOMER_NAME_WORD_RE.test(w)
  })
}

function isNegativeModifierGroundedInCustomerTurn(rawMod: string, rawCustomerText: string): boolean {
  const mNorm = normalizeKoreText(rawMod).replace(/^\d+\s*x\s+/, '').trim()
  if (!/^(?:no|sin|without)\s+/.test(mNorm)) return true
  const tNorm = normalizeKoreText(rawCustomerText)
  if (
    /\b(?:plain|sin\s+nada|nothing\s+on\s+it|(?:solo|solamente|pur[oa]s?|nomas|no\s+mas|nada\s+mas|only|just)\s+(?:con\s+)?(?:la\s+|el\s+|the\s+)?(?:carne|meat|queso|cheese|frijol(?:es)?|beans?|arroz|rice))\b/.test(
      tNorm
    )
  ) {
    return true
  }
  const hasNoVeggiesUmbrella =
    /\b(?:sin\s+verduras?|no\s+veggies?|no\s+vegetables?|sin\s+vegetales?|(?:sin|en\s+vez\s+de|en\s+lugar\s+de)\s+(?:la\s+)?ensalada|(?:no|instead\s+of)\s+(?:the\s+)?salad)\b/.test(tNorm)
  const hasNoDairyUmbrella = /\b(?:sin\s+lacteos?|no\s+dairy|dairy\s+free)\b/.test(tNorm)
  const hasNoCondimentsUmbrella = /\b(?:sin\s+condimentos?|no\s+condiments?)\b/.test(tNorm)
  const checks: Array<[RegExp, () => boolean]> = [
    [/onion|cebolla/, () => hasNoVeggiesUmbrella || hasNoCondimentsUmbrella || /\b(?:cebollas?|onions?)\b/.test(tNorm)],
    [/cilantro/, () => hasNoVeggiesUmbrella || hasNoCondimentsUmbrella || /\bcilantro\b/.test(tNorm)],
    [/sour\s*cream|crema|\bcream\b/, () => hasNoDairyUmbrella || /\b(?:crema|sour\s*cream|cream)\b/.test(tNorm)],
    [/cheese|queso/, () => hasNoDairyUmbrella || /\b(?:quesos?|cheeses?|jack|cotija|fresco|nacho)\b/.test(tNorm)],
    [/guacamole|aguacate|avocado/, () => /\b(?:guac(?:amole)?|aguacates?|avocados?)\b/.test(tNorm)],
    [
      /beans?|frijol/,
      () =>
        /\b(?:frijol(?:es)?|beans?)\b/.test(tNorm) &&
        !/\b(?:pocos?|poquitos?|menos|(?:no|sin)\s+(?:muchos?|tantos?)|not\s+(?:too\s+)?(?:much|many)|(?:light|easy)(?:\s+on(?:\s+the)?)?|less)\s+(?:de\s+)?(?:frijol(?:es)?|beans?)\b/.test(tNorm),
    ],
    [
      /rice|arroz/,
      () =>
        /\b(?:arroz|rice)\b/.test(tNorm) &&
        !/\b(?:poco|poquito|menos|(?:no|sin)\s+(?:mucho|tanto)|not\s+(?:too\s+)?much|(?:light|easy)(?:\s+on(?:\s+the)?)?|less)\s+(?:de\s+)?(?:arroz|rice)\b/.test(tNorm),
    ],
    [/lettuce|lechuga/, () => hasNoVeggiesUmbrella || /\b(?:lechugas?|lettuce)\b/.test(tNorm)],
    [/tomato|tomate/, () => hasNoVeggiesUmbrella || /\b(?:tomates?|jitomates?|tomato(?:es)?)\b/.test(tNorm)],
    [/mayo|mayonesa/, () => /\b(?:mayo(?:nesa)?|mayonnaise)\b/.test(tNorm)],
    [/jalapeno|chile/, () => /\b(?:jalapenos?|chiles?|peppers?|picante|spicy)\b/.test(tNorm)],
    [/salsa/, () => hasNoCondimentsUmbrella || /\b(?:salsas?|sauces?|chiles?|picante|spicy)\b/.test(tNorm)],
    [/tortilla/, () => /\b(?:tortillas?|ninguna|none)\b/.test(tNorm)],
    [/yolk|yema/, () => /\b(?:yemas?|yolks?|claras?|whites?)\b/.test(tNorm)],
    [/ham|jamon/, () => /\b(?:jamon|ham)\b/.test(tNorm)],
    [/wiener|salchicha/, () => /\b(?:salchichas?|wieners?|weenies?|sausages?|hot\s*dogs?)\b/.test(tNorm)],
    [/milanesa/, () => /\b(?:milanesa|breaded)\b/.test(tNorm)],
  ]
  let matchedFamilyCount = 0
  for (const [re, isGrounded] of checks) {
    if (re.test(mNorm)) {
      matchedFamilyCount += 1
      if (!isGrounded()) return false
    }
  }
  if (matchedFamilyCount > 0) return true
  const restTokens = mNorm
    .replace(/^(?:no|sin|without)\s+/, '')
    .split(/\s+/)
    .filter((w) => w.length >= 3)
  return restTokens.length === 0 || restTokens.some((w) => tNorm.includes(w))
}

function splitCompoundNegativeModifierIfNeeded(rawMod: string): string[] {
  const trimmed = String(rawMod || '').trim()
  const m = /^(\d+\s*x\s+)?(no|sin|without)\s+(.+?)\s*(?:&|\band\b|\by\b|\bni\b|\bor\b|\bo\b|,|\/)\s*(?:(?:no|sin|without)\s+)?(.+)$/i.exec(
    trimmed
  )
  if (!m) return [trimmed]
  const qtyPrefix = m[1] || ''
  const negWord = /^sin$/i.test(m[2]) ? 'Sin' : 'No'
  const left = m[3].trim()
  const right = m[4].trim()
  if (!left || !right) return [trimmed]
  return [`${qtyPrefix}${negWord} ${left}`, `${qtyPrefix}${negWord} ${right}`]
}

// Re-exportaciones 100 % retrocompatibles de la API pública histórica de order-brain.ts
export { normalizeAsrOrderPhrases } from './asr-normalizer'
export { extractIceNote, isModifierOnlyTurn, normalizeDrinkItemName } from './modifier-extractor'
export { getPacificBusinessDate, matchPrewarmedClipKey, sanitizeKoreSpokenReply } from './spoken-formatter'

const PENDING_TTL_MS = 90_000

const KNOWLEDGE_REFRESH_TTL_MS = 5 * 60 * 1000

interface LlmBrainAction {
  tool:
    | 'add_item'
    | 'add_items'
    | 'update_item'
    | 'remove_item'
    | 'clear_order'
    | 'confirm_order'
    | 'register_driver_pickup'
    | 'cancel_order'
    | 'none'
  args?: Record<string, unknown>
}

interface LlmBrainJson {
  lang?: 'es' | 'en'
  heard_customer_text?: string | null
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
    quantity: { type: Type.INTEGER },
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
    heard_customer_text: { type: Type.STRING },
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
              'clear_order',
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
              quantity: { type: Type.INTEGER },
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
        quantity: { type: Type.INTEGER },
        meat: { type: Type.STRING },
        tier: { type: Type.STRING },
        modifiers: { type: Type.ARRAY, items: { type: Type.STRING } },
      },
    },
    reply: { type: Type.STRING },
  },
  required: ['lang', 'heard_customer_text', 'actions', 'reply'],
}

const SIDE_ORDER_CARNE_MEAT_RE =
  /\b(?:side|size|orden|porcion)\s+(?:de\s+|of\s+){1,2}(?:carne\s+)?(carne\s+asada|al\s+pastor|asada|pastor|adobada|pollo|chicken|cabeza|lengua|tongue|buche|chorizo|carnitas|steak)\b/i

function extractSideOrderCarneMeat(text: string): string | null {
  const m = SIDE_ORDER_CARNE_MEAT_RE.exec(normalizeKoreText(text))
  if (m) {
    const key = m[1].toLowerCase()
    if (CANONICAL_MEAT_LABEL[key]) return CANONICAL_MEAT_LABEL[key]
  }
  const meats = extractCanonicalMeats(text)
  return meats.length === 1 ? meats[0] : null
}

function splitSideOrderMeatModifiers(mods: string[]): { meat: string | null; remaining: string[] } {
  let meat: string | null = null
  const remaining: string[] = []
  for (const mod of mods) {
    const clean = normalizeKoreText(mod).replace(/^(?:de|con|with|of)\s+/i, '').trim()
    const mapped = CANONICAL_MEAT_LABEL[clean]
    if (mapped) {
      if (!meat) meat = mapped
    } else {
      remaining.push(mod)
    }
  }
  return { meat, remaining }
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
  private specialHoursRows: KoreSpecialHourRow[] = []
  private lastKnowledgeRefreshMs = 0
  private meatlessSkusSummary = ''
  private cachedStaticSystemPrompt: string | null = null
  private lastCatalogMenuSig = ''

  public order: KoreOrderState = createKoreOrderState()
  public lang: KoreLang = 'es'
  public langLocked = false
  public pending: PendingClarification | null = null
  public history: TranscriptEntry[] = []
  private ackCounter = 0
  private recentAcks: string[] = []
  private recentTails: string[] = []
  private lastSilentFillerHoldAtMs = 0
  private lastTurn1AckHoldAtMs = 0
  private sessionMeatTierByFamily = new Map<'burrito' | 'quesadilla' | 'mulita', 'regular' | 'super'>()
  private askedDrinkPrompt = false
  private askedDessertPrompt = false
  /** Legacy snapshot-compat flag (always false since v1.6.43: proactive extra-condiment offers removed). */
  private askedCondimentsPrompt = false
  /** v1.6.56 (regla del dueño): bebida y postre se ofrecen una sola vez AL FINAL ("ya es todo"). */
  private offeredClosingUpsell = false
  private awaitingClosingUpsellReply = false
  private closingUpsellClarifyRetries = 0
  private deferredUnspokenLineIds: Set<string> = new Set()
  private consecutiveFailureTurns = 0
  private lastAddedLineId: string | null = null
  private lastAddedAtMs = 0
  private lastTurnAddedLineIds: Set<string> = new Set()
  private lastTurnAddedAtMs = 0
  private turnStartLineIds: Set<string> = new Set()
  private expectedSubOrders: SubOrderNum = 1
  private activeSubOrder: SubOrderNum = 1
  private activeSplitOrderIndex: SubOrderIndex = null
  private splitOrdersRequested = false
  public readonly autoDefaultRegular = process.env.KORE_AUTO_DEFAULT_REGULAR === '1'
  private hadCorrectionOrEditInSession = false
  private hadConfusionOrRepeatInSession = false
  private explicitLangLock = false
  private sessionErrorOrCorrectionCount = 0
  private lastFailedTurnAtMs = 0
  private recentPresenceReassuranceAtMs = 0
  private lastRemovedItemAtMs = 0
  private lastRecapReadbackAtMs = 0
  private sessionStartedAt: Date | null = null
  private queuedDrink: { rawName: string; quantity: number } | null = null
  private queuedCoffeeLineId: string | null = null
  private queuedFoodItem: { rawDishName: string; quantity: number; meat?: string; tier?: 'regular' | 'super' } | null = null
  private awaitingSeparateContainersChoice = false
  private currentTurnAcoustics: { speechPeakDbFs: number; speechP90DbFs: number; snrHp85Db: number } | null = null
  private currentTurnPcm16: Buffer | null = null
  private currentTurnCoalescedPrefix: string | null = null
  private currentTurnVerifiedByHelium = false
  private sessionNachosPlacement: SessionNachosPlacement | null = null
  private consecutiveNonLockedLangTurns = 0
  private askedPullCloserInCar = false
  private awaitingDriverPickupInfo = false
  private offeredChampurradoBoxLineId: string | null = null

  constructor(
    private readonly params: {
      storeId: number
      geminiApiKey: string
      supabaseUrl: string
      supabaseServiceKey: string
      supabaseClient?: SupabaseClient
      menuCachePath?: string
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
        global: {
          fetch: (url, init) =>
            fetch(url, {
              ...init,
              signal: init?.signal ?? AbortSignal.timeout(4_500),
            }),
        },
      })
  }

  private persistMenuDiskSnapshot(): boolean {
    if (!this.params.menuCachePath || this.menu.length === 0) return false
    return saveMenuDiskSnapshot(this.params.menuCachePath, {
      schemaVersion: 1,
      savedAtIso: new Date().toISOString(),
      storeId: this.params.storeId,
      store: this.store,
      menu: this.menu,
      taxRatePct: this.taxRatePct,
      taxIsEstimate: this.taxIsEstimate,
      learnedRules: this.learnedRules,
      knowledgeEntries: this.knowledgeEntries,
      specialHoursRows: this.specialHoursRows,
    })
  }

  public async init(): Promise<void> {
    let loadedFromDisk = false
    try {
      this.store = await loadKoreStore(this.params.storeId)
      this.menu = await loadKoreMenu(this.params.storeId)
      if (this.store) {
        const tax = await getKoreStoreTaxRate(this.store, this.getSessionNow())
        this.taxRatePct = tax.taxRatePct
        this.taxIsEstimate = tax.taxIsEstimate
      }
      if (this.menu.length === 0) {
        throw new Error(`Empty menu returned for store ${this.params.storeId}`)
      }
    } catch (err) {
      const cached = this.params.menuCachePath
        ? loadMenuDiskSnapshot(this.params.menuCachePath, this.params.storeId)
        : null
      if (!cached) throw err
      this.store = cached.store
      this.menu = cached.menu
      this.taxRatePct = cached.taxRatePct
      this.taxIsEstimate = cached.taxIsEstimate
      this.learnedRules = cached.learnedRules
      this.knowledgeEntries = cached.knowledgeEntries
      this.specialHoursRows = cached.specialHoursRows
      loadedFromDisk = true
      this.params.onLog?.(
        `[Brain v${KORE_NATIVE_ENGINE_VERSION}] Offline SSD fallback loaded snapshot savedAt=${cached.savedAtIso} menuItems=${cached.menu.length} learned=${cached.learnedRules.length} kb=${cached.knowledgeEntries.length} reason=${err instanceof Error ? err.message : String(err)}`
      )
    }
    const custStoreName = formatCustomerStoreName({ id: this.params.storeId, name: this.store?.name }, 'en')
    this.compactCatalog = buildCompactMenuCatalog(custStoreName, this.menu)
    this.modifierRulesText = buildKoreModifierRulesText(this.menu)
    const meatlessList = this.menu
      .filter((m) => this.isMeatlessMenuItem(m))
      .map((m) => `${m.name} ($${m.price.toFixed(2)})`)
    this.meatlessSkusSummary = meatlessList.slice(0, 24).join(', ')
    this.cachedStaticSystemPrompt = null
    if (!loadedFromDisk) {
      await this.refreshOutOfStockIfNeeded(true)
      await this.refreshKnowledgeAndRulesIfNeeded(true)
      const saved = this.persistMenuDiskSnapshot()
      if (saved) {
        this.params.onLog?.(
          `[Brain v${KORE_NATIVE_ENGINE_VERSION}] Saved SSD menu/recipes snapshot -> ${this.params.menuCachePath} (items=${this.menu.length})`
        )
      }
    }
    this.warmupHotPaths()
    this.params.onLog?.(
      `[Brain v${KORE_NATIVE_ENGINE_VERSION}] Loaded store='${this.store?.name || this.params.storeId}' (${custStoreName}) source=${loadedFromDisk ? 'ssd_cache' : 'supabase'} menuItems=${this.menu.length} tax=${this.taxRatePct}% oos=${this.outOfStock.length} learned=${this.learnedRules.length} kb=${this.knowledgeEntries.length} autoDefaultRegular=${this.autoDefaultRegular}`
    )
  }

  /**
   * v1.8.5 (Fix Orden 467 cold JIT): precalienta en memoria las rutas críticas (`resolveKoreMenuItem`,
   * `applyKoreTool`, `parseDishPlacementFromText`) usando un carrito desechable al arrancar,
   * eliminando la penalización fría de 0.8–1.5 s en el primer carro tras cada reinicio.
   */
  private warmupHotPaths(): void {
    if (this.menu.length === 0) return
    try {
      const t0 = Date.now()
      let warmState = createKoreOrderState()
      const addRes = applyKoreTool(warmState, this.menu, 'add_item', {
        item_name: 'Burrito Asada',
        quantity: 1,
        modifiers: [],
      })
      if (addRes.result.ok && addRes.state.lines[0]) {
        warmState = addRes.state
        applyKoreTool(warmState, this.menu, 'update_item', {
          line_id: warmState.lines[0].lineId,
          add_modifiers: ['Onions & Cilantro'],
        })
      }
      parseDishPlacementFromText('crema y guacamole aparte', 'nachos', null, false)
      parseDishPlacementFromText('el arroz y los frijoles aparte', 'burrito_regular', null, false)
      this.params.onLog?.(`[Brain v${KORE_NATIVE_ENGINE_VERSION}] V8 JIT warmup ok (${Date.now() - t0}ms)`)
    } catch {
      // No bloquear arranque si el menú en pruebas no contiene Burrito Asada
    }
  }

  public async refreshKnowledgeAndRulesIfNeeded(force = false): Promise<void> {
    if (!force && Date.now() - this.lastKnowledgeRefreshMs < KNOWLEDGE_REFRESH_TTL_MS) return
    this.lastKnowledgeRefreshMs = Date.now()
    try {
      // Secuencial (cero fan-out paralelo contra Supabase ci_small 2 GB RAM)
      const rules = await loadActiveKoreLearnedRules(this.params.storeId)
      if (Array.isArray(rules)) {
        this.learnedRules = rules
        this.cachedStaticSystemPrompt = null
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
        .abortSignal(AbortSignal.timeout(3_500))
      if (Array.isArray(spRows)) {
        this.specialHoursRows = spRows as KoreSpecialHourRow[]
      }
      if (this.menu.length > 0 && this.params.menuCachePath && !force) {
        this.persistMenuDiskSnapshot()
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
    this.recentAcks = []
    this.recentTails = []
    this.lastSilentFillerHoldAtMs = 0
    this.lastTurn1AckHoldAtMs = 0
    this.sessionMeatTierByFamily.clear()
    this.askedDrinkPrompt = false
    this.askedDessertPrompt = false
    this.askedCondimentsPrompt = false
    this.offeredClosingUpsell = false
    this.awaitingClosingUpsellReply = false
    this.closingUpsellClarifyRetries = 0
    this.deferredUnspokenLineIds = new Set()
    this.consecutiveFailureTurns = 0
    this.lastAddedLineId = null
    this.lastAddedAtMs = 0
    this.lastTurnAddedLineIds = new Set()
    this.lastTurnAddedAtMs = 0
    this.expectedSubOrders = 1
    this.activeSubOrder = 1
    this.activeSplitOrderIndex = null
    this.splitOrdersRequested = false
    this.hadCorrectionOrEditInSession = false
    this.hadConfusionOrRepeatInSession = false
    this.explicitLangLock = false
    this.sessionErrorOrCorrectionCount = 0
    this.lastFailedTurnAtMs = 0
    this.recentPresenceReassuranceAtMs = 0
    this.lastRemovedItemAtMs = 0
    this.lastRecapReadbackAtMs = 0
    this.queuedDrink = null
    this.queuedCoffeeLineId = null
    this.queuedFoodItem = null
    this.awaitingSeparateContainersChoice = false
    this.currentTurnAcoustics = null
    this.sessionNachosPlacement = null
    this.consecutiveNonLockedLangTurns = 0
    this.askedPullCloserInCar = false
    this.awaitingDriverPickupInfo = false
    this.offeredChampurradoBoxLineId = null
    if (Date.now() - this.lastKnowledgeRefreshMs >= KNOWLEDGE_REFRESH_TTL_MS) {
      void this.refreshKnowledgeAndRulesIfNeeded(false)
    }
  }

  /**
   * v1.7.5 (Fix #6 — 141602): Registra líneas agregadas o modificadas en un turno cuyo TTS fue diferido
   * porque el cliente siguió hablando ("Sí, un cafecito" -> "Buenos días, un champurrado."), para que el
   * siguiente turno hablado las confirme en voz alta y encadene cualquier pregunta de café pendiente.
   */
  public recordDeferredUnspokenTurnState(prevSnap: KoreOrderBrainSnapshot): void {
    const prevById = new Map((prevSnap.order?.lines || []).map((l) => [l.lineId, l]))
    for (const line of this.order.lines) {
      const prev = prevById.get(line.lineId)
      const prevMods = prev ? prev.modifiers.map((m) => String(m.quantity) + 'x' + m.name).join('|') : ''
      const curMods = line.modifiers.map((m) => String(m.quantity) + 'x' + m.name).join('|')
      if (
        !prev ||
        prev.quantity !== line.quantity ||
        prev.name !== line.name ||
        (prev.notes || '') !== (line.notes || '') ||
        prevMods !== curMods
      ) {
        this.deferredUnspokenLineIds.add(line.lineId)
      }
    }
    if (
      this.pending?.kind === 'coffee_condiments' &&
      this.pending.lineId &&
      prevSnap.pending?.kind !== 'coffee_condiments'
    ) {
      this.queuedCoffeeLineId = this.pending.lineId
      this.pending = null
    }
  }

  /**
   * v1.7.2 (b3ce4664): Limpia el carrito abandonado de un auto previo que se fue sin confirmar,
   * preservando `this.history` para auditoría forense y dejando el idioma listo para el nuevo cliente.
   */
  private clearAbandonedCartForNextCar(nextLang: KoreLang): void {
    const prevHistory = this.history
    const prevStarted = this.sessionStartedAt ?? new Date()
    this.resetForNewCar(prevStarted)
    this.history = prevHistory
    this.lang = nextLang
  }

  /** Serializa todo el estado mutable del auto actual para ejecución stateless (Simulador Web en Vercel). */
  /**
   * Contract DB-1 (v1.7.0): Elimina la última entrada `{ role: 'kore' }` del historial cuando `voice.speak`
   * fue interrumpido antes de emitir audio (`emittedAudio === false`), evitando referencias fantasma a respuestas no dichas.
   */
  public popUnspokenKoreReply(replyText?: string): void {
    if (this.history.length === 0) return
    const last = this.history[this.history.length - 1]
    if (last.role !== 'kore') return
    if (
      replyText &&
      last.text !== replyText &&
      normalizeKoreText(last.text) !== normalizeKoreText(replyText)
    ) {
      return
    }
    this.history.pop()
  }

  /** Contract DB-1 (v1.7.0): Compuerta acústica pura para `repeat_pull_screen_*` (máx. 1 vez por auto). */
  private canAskPullCloserForTurn(): boolean {
    if (this.askedPullCloserInCar) return false
    const ac = this.currentTurnAcoustics
    if (!ac) return false
    if (!Number.isFinite(ac.speechP90DbFs) || !Number.isFinite(ac.snrHp85Db) || !Number.isFinite(ac.speechPeakDbFs)) {
      return false
    }
    return ac.speechP90DbFs < -36 && ac.snrHp85Db < 11 && ac.speechPeakDbFs < -22
  }

  /** Selecciona el platillo principal modificable más reciente excluyendo bebidas, postres, cortesías y sides sueltos. */
  private findTargetModifiableFoodLine(): KoreOrderState['lines'][number] | undefined {
    const isModifiableEntree = (l: KoreOrderState['lines'][number]): boolean => {
      if (ANY_DRINK_LINE_RE.test(l.name)) return false
      const n = normalizeKoreText(l.name)
      if (/\b(?:cortesia|courtesy|separator)\b/i.test(l.name)) return false
      if (/^(?:flan|cheesecake|rice|beans|guacamole|chips|side\s+order|1\s*lb\s+guacamole|20\s*oz|tortilla\s+de\s+maiz|orden\s+harina|dz\s+tortillas)/i.test(n)) {
        return false
      }
      return true
    }
    const curSub = this.activeSubOrder ?? 1
    return (
      [...this.order.lines].reverse().find((l) => getEffectiveLineSubOrder(l) === curSub && isModifiableEntree(l)) ||
      [...this.order.lines].reverse().find(isModifiableEntree)
    )
  }

  public createSnapshot(): KoreOrderBrainSnapshot {
    return this.exportSnapshot()
  }

  public restoreSnapshot(snap: KoreOrderBrainSnapshot): void {
    this.hydrateSnapshot(snap)
  }

  public exportSnapshot(): KoreOrderBrainSnapshot {
    return {
      order: structuredClone(this.order),
      lang: this.lang,
      langLocked: this.langLocked,
      pending: this.pending ? structuredClone(this.pending) : null,
      history: this.history.slice(-80),
      ackCounter: this.ackCounter,
      sessionMeatTierByFamily: Array.from(this.sessionMeatTierByFamily.entries()),
      askedDrinkPrompt: this.askedDrinkPrompt,
      askedDessertPrompt: this.askedDessertPrompt,
      askedCondimentsPrompt: this.askedCondimentsPrompt,
      offeredClosingUpsell: this.offeredClosingUpsell,
      awaitingClosingUpsellReply: this.awaitingClosingUpsellReply,
      consecutiveFailureTurns: this.consecutiveFailureTurns,
      lastAddedLineId: this.lastAddedLineId,
      lastAddedAtMs: this.lastAddedAtMs,
      lastTurnAddedLineIds: Array.from(this.lastTurnAddedLineIds),
      lastTurnAddedAtMs: this.lastTurnAddedAtMs,
      turnStartLineIds: Array.from(this.turnStartLineIds),
      expectedSubOrders: this.expectedSubOrders,
      activeSubOrder: this.activeSubOrder,
      activeSplitOrderIndex: this.activeSplitOrderIndex,
      splitOrdersRequested: this.splitOrdersRequested,
      hadCorrectionOrEditInSession: this.hadCorrectionOrEditInSession,
      hadConfusionOrRepeatInSession: this.hadConfusionOrRepeatInSession,
      recentAcks: [...this.recentAcks],
      recentTails: [...this.recentTails],
      lastSilentFillerHoldAtMs: this.lastSilentFillerHoldAtMs,
      explicitLangLock: this.explicitLangLock,
      sessionErrorOrCorrectionCount: this.sessionErrorOrCorrectionCount,
      lastFailedTurnAtMs: this.lastFailedTurnAtMs,
      recentPresenceReassuranceAtMs: this.recentPresenceReassuranceAtMs,
      queuedDrink: this.queuedDrink ? { ...this.queuedDrink } : null,
      queuedCoffeeLineId: this.queuedCoffeeLineId,
      sessionNachosPlacement: this.sessionNachosPlacement
        ? { allOnSide: this.sessionNachosPlacement.allOnSide, onSide: [...this.sessionNachosPlacement.onSide] }
        : null,
      consecutiveNonLockedLangTurns: this.consecutiveNonLockedLangTurns,
      sessionStartedAt: this.sessionStartedAt ? this.sessionStartedAt.toISOString() : null,
    }
  }

  /** Hidrata el cerebro con un snapshot previo (garantizando 100 % paridad con Mini PC). */
  public hydrateSnapshot(snap: KoreOrderBrainSnapshot): void {
    this.sessionStartedAt = snap.sessionStartedAt ? new Date(snap.sessionStartedAt) : new Date()
    if (!Number.isFinite(this.sessionStartedAt.getTime())) this.sessionStartedAt = new Date()
    this.order = snap.order ? structuredClone(snap.order) : createKoreOrderState()
    this.lang = snap.lang === 'en' ? 'en' : 'es'
    this.langLocked = Boolean(snap.langLocked)
    this.pending = snap.pending ? structuredClone(snap.pending) : null
    this.history = Array.isArray(snap.history) ? snap.history.slice(-80) : []
    this.ackCounter = Number.isFinite(snap.ackCounter) ? snap.ackCounter : 0
    this.recentAcks = Array.isArray(snap.recentAcks) ? [...snap.recentAcks] : []
    this.recentTails = Array.isArray(snap.recentTails) ? [...snap.recentTails] : []
    this.lastSilentFillerHoldAtMs = Number.isFinite(snap.lastSilentFillerHoldAtMs) ? Number(snap.lastSilentFillerHoldAtMs) : 0
    this.lastTurn1AckHoldAtMs = this.lastSilentFillerHoldAtMs
    this.sessionMeatTierByFamily = new Map(Array.isArray(snap.sessionMeatTierByFamily) ? snap.sessionMeatTierByFamily : [])
    this.askedDrinkPrompt = Boolean(snap.askedDrinkPrompt)
    this.askedDessertPrompt = Boolean(snap.askedDessertPrompt)
    this.askedCondimentsPrompt = Boolean(snap.askedCondimentsPrompt)
    this.offeredClosingUpsell = Boolean(snap.offeredClosingUpsell)
    this.awaitingClosingUpsellReply = Boolean(snap.awaitingClosingUpsellReply)
    this.consecutiveFailureTurns = Number.isFinite(snap.consecutiveFailureTurns) ? snap.consecutiveFailureTurns : 0
    this.lastAddedLineId = snap.lastAddedLineId || null
    this.lastAddedAtMs = Number.isFinite(snap.lastAddedAtMs) ? snap.lastAddedAtMs : 0
    this.lastTurnAddedLineIds = new Set(Array.isArray(snap.lastTurnAddedLineIds) ? snap.lastTurnAddedLineIds : [])
    this.lastTurnAddedAtMs = Number.isFinite(snap.lastTurnAddedAtMs) ? snap.lastTurnAddedAtMs : 0
    this.turnStartLineIds = new Set(Array.isArray(snap.turnStartLineIds) ? snap.turnStartLineIds : [])
    this.expectedSubOrders = snap.expectedSubOrders >= 1 && snap.expectedSubOrders <= 4 ? snap.expectedSubOrders : 1
    this.activeSubOrder = snap.activeSubOrder >= 1 && snap.activeSubOrder <= 4 ? snap.activeSubOrder : 1
    this.activeSplitOrderIndex =
      snap.activeSplitOrderIndex === 1 ||
      snap.activeSplitOrderIndex === 2 ||
      snap.activeSplitOrderIndex === 3 ||
      snap.activeSplitOrderIndex === 4
        ? snap.activeSplitOrderIndex
        : null
    this.splitOrdersRequested = Boolean(snap.splitOrdersRequested)
    this.hadCorrectionOrEditInSession = Boolean(snap.hadCorrectionOrEditInSession)
    this.hadConfusionOrRepeatInSession = Boolean(snap.hadConfusionOrRepeatInSession)
    this.explicitLangLock = Boolean(snap.explicitLangLock)
    this.sessionErrorOrCorrectionCount = Number.isFinite(snap.sessionErrorOrCorrectionCount) ? Number(snap.sessionErrorOrCorrectionCount) : 0
    this.lastFailedTurnAtMs = Number.isFinite(snap.lastFailedTurnAtMs) ? Number(snap.lastFailedTurnAtMs) : 0
    this.recentPresenceReassuranceAtMs = Number.isFinite(snap.recentPresenceReassuranceAtMs)
      ? Number(snap.recentPresenceReassuranceAtMs)
      : 0
    this.queuedDrink =
      snap.queuedDrink && typeof snap.queuedDrink.rawName === 'string'
        ? { rawName: snap.queuedDrink.rawName, quantity: Number(snap.queuedDrink.quantity || 1) }
        : null
    this.queuedCoffeeLineId = typeof snap.queuedCoffeeLineId === 'string' && snap.queuedCoffeeLineId ? snap.queuedCoffeeLineId : null
    this.sessionNachosPlacement =
      snap.sessionNachosPlacement && Array.isArray(snap.sessionNachosPlacement.onSide)
        ? { allOnSide: Boolean(snap.sessionNachosPlacement.allOnSide), onSide: [...snap.sessionNachosPlacement.onSide] }
        : null
    this.queuedFoodItem = null
    this.awaitingSeparateContainersChoice = false
    this.consecutiveNonLockedLangTurns = Number.isFinite(snap.consecutiveNonLockedLangTurns)
      ? Number(snap.consecutiveNonLockedLangTurns)
      : 0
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

  private itemHasTortillaChoiceGroup(itemName: string): boolean {
    const found = this.findMenuItem(itemName)
    if (!found) return false
    return found.modifierGroups.some(
      (g) =>
        /\btortillas?\b/i.test(g.name) ||
        g.options.some((o) => /\b(?:flour|corn)\s+tortilla\b|\bhalf\s+flour\/corn\b|\bno\s+tortillas?\b/i.test(o.name))
    )
  }

  private lineHasTortillaChoiceSatisfied(line: KoreOrderState['lines'][number]): boolean {
    return line.modifiers.some(
      (m) =>
        /\b(?:flour\s+tortilla|corn\s+tortilla|half\s+flour\/corn|no\s+tortillas?)\b/i.test(m.name) ||
        /\btortillas?\b/i.test(m.groupName || '')
    )
  }

  private buildNonTortillaGroupReply(targetName: string, customerText: string): string {
    const norm = normalizeKoreText(customerText)
    const wantsFlour = /\b(?:harina|flour|flower)\b/i.test(norm)
    const wantsCorn = /\b(?:maiz|mais|corn|horn|born)\b/i.test(norm)
    if (/\bburrito\b/i.test(targetName)) {
      if (wantsCorn && !wantsFlour) {
        return this.lang === 'en'
          ? 'Sorry, our burritos only come in a flour tortilla. Would you like to keep it as flour?'
          : 'Disculpe, nuestros burritos solo se preparan en tortilla de harina. ¿Le gustaría dejarlo en harina?'
      }
      return this.lang === 'en'
        ? 'Yes, our burritos already come in a flour tortilla. Anything else?'
        : 'Sí, los burritos ya van en tortilla de harina. ¿Algo más?'
    }
    const isSope = /\bsope\b/i.test(targetName)
    const isTaco = /^taco\b/i.test(targetName.trim()) && !/^taco\s+plate\b/i.test(targetName.trim())
    if (isTaco || isSope) {
      const labelEs = isSope ? 'sopes' : 'tacos'
      const matEs = isSope ? 'masa de maíz' : 'tortilla de maíz'
      const matEn = isSope ? 'corn masa' : 'corn tortillas'
      if (wantsFlour && !wantsCorn) {
        return this.lang === 'en'
          ? `Sorry, our ${labelEs} only come on ${matEn}. Anything else?`
          : `Disculpe, nuestros ${labelEs} solo van en ${matEs}. ¿Algo más?`
      }
      return this.lang === 'en'
        ? `Yes, our ${labelEs} already come on ${matEn}. Anything else?`
        : `Sí, los ${labelEs} ya van en ${matEs}. ¿Algo más?`
    }
    if (/\b(?:quesadilla|mulita)\b/i.test(targetName)) {
      return this.lang === 'en'
        ? 'That item already comes with its standard tortilla and does not have a tortilla-swap option. Anything else?'
        : 'Ese platillo ya viene con su tortilla estándar y no tiene opción para cambiarla. ¿Algo más?'
    }
    return this.lang === 'en'
      ? 'Which item did you mean for the tortillas?'
      : '¿Para qué platillo me indicaba las tortillas?'
  }

  private resolveTortillaErrorReply(
    rawItem: string,
    args: Record<string, unknown>,
    customerText: string,
    errMessage = ''
  ): string | null {
    const lineIdArg = typeof args.line_id === 'string' ? args.line_id : undefined
    const targetLine = lineIdArg ? this.order.lines.find((l) => l.lineId === lineIdArg) : undefined
    const candidateName = targetLine?.name || rawItem
    const candidateHasGroup = candidateName ? this.itemHasTortillaChoiceGroup(candidateName) : false
    const tortillaModRe = /\b(?:flour\s+tortilla|corn\s+tortilla|half\s+flour\/corn|no\s+tortillas?|ma[ií]z|corn|harina|flour)\b/i
    const errorExplicitlyMissingTortilla = /needs\s+tortillas?\b|\(has\s+0\)/i.test(errMessage)
    const customerStatedTortillaInTurn = tortillaModRe.test(customerText)
    const cleanedModsForPending = Array.isArray(args.modifiers)
      ? args.modifiers
          .map(String)
          .filter((m) => !(errorExplicitlyMissingTortilla && !customerStatedTortillaInTurn && tortillaModRe.test(m)))
      : []
    const argsHaveTortilla =
      !errorExplicitlyMissingTortilla &&
      cleanedModsForPending.some((m) => tortillaModRe.test(m))
    if (candidateHasGroup) {
      if ((targetLine && this.lineHasTortillaChoiceSatisfied(targetLine)) || argsHaveTortilla) {
        return null
      }
      this.pending = {
        kind: 'tortilla',
        rawDishName: candidateName,
        quantity: targetLine?.quantity || Number(args.quantity ?? 1),
        modifiers: cleanedModsForPending,
        notes: typeof args.notes === 'string' ? args.notes : '',
        ...(targetLine ? { lineId: targetLine.lineId } : {}),
        askedAtMs: Date.now(),
      }
      return this.lang === 'en' ? 'Corn or flour tortillas?' : '¿Con tortillas de maíz o de harina?'
    }
    if (candidateName) {
      this.pending = null
      return this.buildNonTortillaGroupReply(candidateName, customerText)
    }
    const unsatisfiedPlate = this.order.lines.find(
      (l) => this.itemHasTortillaChoiceGroup(l.name) && !this.lineHasTortillaChoiceSatisfied(l)
    )
    if (unsatisfiedPlate) {
      this.pending = {
        kind: 'tortilla',
        rawDishName: unsatisfiedPlate.name,
        quantity: unsatisfiedPlate.quantity,
        lineId: unsatisfiedPlate.lineId,
        askedAtMs: Date.now(),
      }
      return this.lang === 'en' ? 'Corn or flour tortillas?' : '¿Con tortillas de maíz o de harina?'
    }
    this.pending = null
    return this.lang === 'en'
      ? 'Which item did you mean for the tortillas?'
      : '¿Para qué platillo me indicaba las tortillas?'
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

  /**
   * v1.6.56 (regla directa del dueño): ofrecer bebida y/o postre **al último**, únicamente cuando el cliente
   * indica que ya terminó ("ya es todo" / "that's it"), si todavía no pidió alguno de ellos.
   * Nunca se repite más de 1 vez por carro y usa clips RAM de 0 ms.
   */
  public getMissingClosingDrinkDessertOffer(
    customerText: string,
    opts?: { ignoreConfirmedStatus?: boolean }
  ): { reply: string; clipKey?: string } | null {
    if (
      this.offeredClosingUpsell ||
      this.pending ||
      (!opts?.ignoreConfirmedStatus && this.order.status === 'confirmed') ||
      this.canAdvanceSubOrder()
    ) {
      return null
    }
    if (this.sessionErrorOrCorrectionCount >= 2) {
      return null
    }
    const isDessertLine = (l: KoreOrderState['lines'][number]) =>
      /^desserts?$/i.test(String(l.category || '').trim()) || /\b(?:flan|cheesecake)\b/i.test(l.name)
    const drinkLines = this.order.lines.filter((l) => ANY_DRINK_LINE_RE.test(l.name)).length
    const dessertLines = this.order.lines.filter(isDessertLine).length
    const foodItemCount = this.order.lines
      .filter((l) => !ANY_DRINK_LINE_RE.test(l.name) && !isDessertLine(l))
      .reduce((acc, l) => acc + Math.max(1, l.quantity || 1), 0)
    if (foodItemCount < 1 && drinkLines < 1 && dessertLines < 1) {
      return null
    }
    // v1.6.57 (d7823306): si el cliente ya agradeció en el turno previo (o repitió "Thank you. Thank you."),
    // confirmar y enviar a ventanilla en vez de disparar oferta tardía de bebida/postre.
    const prevCustomerEntries = this.history.filter((h) => h.role === 'customer')
    const prevCustText = prevCustomerEntries.length >= 2 ? prevCustomerEntries[prevCustomerEntries.length - 2].text : ''
    const isRepeatedClosingThanks =
      THANKS_ONLY_RE.test(customerText.trim()) &&
      Boolean(
        prevCustText &&
          (THANKS_ONLY_RE.test(prevCustText.trim()) ||
            /(?:thank\s+you|thanks|gracias)[^a-z0-9]{1,8}(?:thank\s+you|thanks|gracias)/i.test(prevCustText))
      )
    if (isRepeatedClosingThanks) {
      return null
    }
    const txt = normalizeKoreText(customerText)
    const declinedDrink = /\b(?:no\s+drinks?|nothing\s+to\s+drink|sin\s+bebida|nada\s+de\s+tomar|just\s+the\s+food|solo\s+la\s+comida)\b/i.test(txt)
    const declinedDessert = /\b(?:no\s+desserts?|sin\s+postre|nada\s+de\s+postre|just\s+the\s+food|solo\s+la\s+comida)\b/i.test(txt)
    const hasAvailableDessert =
      !this.checkOutOfStockViolation('Flan') || !this.checkOutOfStockViolation('Cheesecake')
    const wantsDrink = drinkLines === 0 && !this.askedDrinkPrompt && !declinedDrink
    const wantsDessert = dessertLines === 0 && !this.askedDessertPrompt && hasAvailableDessert && !declinedDessert
    if (!wantsDrink && !wantsDessert) return null
    this.offeredClosingUpsell = true
    this.awaitingClosingUpsellReply = true
    this.closingUpsellClarifyRetries = 0
    if (wantsDrink && wantsDessert) {
      this.askedDrinkPrompt = true
      this.askedDessertPrompt = true
      return this.lang === 'en'
        ? { reply: 'Any drink or dessert with your order?', clipKey: 'ask_upsell_both_en' }
        : { reply: '¿Alguna bebida o postre para acompañar su orden?', clipKey: 'ask_upsell_both_es' }
    }
    if (wantsDrink) {
      this.askedDrinkPrompt = true
      return this.lang === 'en'
        ? { reply: 'Any drink with your order?', clipKey: 'ask_upsell_drink_en' }
        : { reply: '¿Alguna bebida para acompañar su orden?', clipKey: 'ask_upsell_drink_es' }
    }
    this.askedDessertPrompt = true
    return this.lang === 'en'
      ? { reply: 'Any dessert with your order?', clipKey: 'ask_upsell_dessert_en' }
      : { reply: '¿Algún postre para acompañar su orden?', clipKey: 'ask_upsell_dessert_es' }
  }

  private nextTailPrompt(): string {
    // v1.6.56 (regla directa del dueño): durante la orden jamás preguntar "¿Alguna bebida o postre?".
    // Se sugiere una sola vez al final cuando el cliente dice "ya es todo" / "that's it".
    const shortMoreEs = ['¿Algo más?', '¿Qué más le pongo?', '¿Algo más para su orden?'] as const
    const shortMoreEn = ['Anything else?', 'What else?', 'Anything else for you?'] as const
    const pool = this.lang === 'en' ? shortMoreEn : shortMoreEs
    const lastTail = this.recentTails[this.recentTails.length - 1]
    const picked =
      pool.find((t, i) => i === this.ackCounter % pool.length && t !== lastTail) ||
      pool.find((t) => !this.recentTails.includes(t)) ||
      pool.find((t) => t !== lastTail) ||
      pool[0]
    this.recentTails = [...this.recentTails.slice(-2), picked]
    return picked
  }

  /**
   * v1.6.34: Compacta buildLearnedRulesSection preservando 100% los filtros de seguridad y las reglas
   * operativas de mayor prioridad sin arrastrar 26.5 KB de texto redundante en cada llamada LLM
   * (ahorra ~3,400 tokens de entrada por turno y elimina picos de 5 s).
   */
  private buildCompactLearnedRulesSection(): string {
    const rawSection = buildLearnedRulesSection(this.learnedRules, 'es')
    if (!rawSection) return ''
    const MAX_TRIGGER_CHARS = 38
    const MAX_RULE_BODY_CHARS = 280
    const MAX_TOTAL_CHARS = 13_000
    const outLines: string[] = []
    let totalChars = 0
    for (const line of rawSection.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || /^LEARNED OWNER RULES/i.test(trimmed)) continue
      let compact = trimmed
      const m = trimmed.match(/^-\s*\[([^\]]+)\]\s*(.+)$/)
      if (m) {
        const trig = m[1].replace(/\s+/g, ' ').trim().slice(0, MAX_TRIGGER_CHARS)
        let body = m[2].replace(/\s+/g, ' ').trim()
        if (body.length > MAX_RULE_BODY_CHARS) {
          const cut = body.slice(0, MAX_RULE_BODY_CHARS)
          const lastSpace = cut.lastIndexOf(' ')
          body = (lastSpace > 180 ? cut.slice(0, lastSpace) : cut).replace(/[,;:\s]+$/, '') + '…'
        }
        compact = `- [${trig}] ${body}`
      } else if (compact.length > MAX_RULE_BODY_CHARS + 20) {
        compact = compact.slice(0, MAX_RULE_BODY_CHARS + 20).trimEnd() + '…'
      }
      if (totalChars + compact.length + 1 > MAX_TOTAL_CHARS) break
      outLines.push(compact)
      totalChars += compact.length + 1
    }
    return outLines.length > 0 ? `REGLAS OPERATIVAS APRENDIDAS EN PRODUCCIÓN:\n${outLines.join('\n')}` : ''
  }

  /**
   * v1.6.34: Construye y memoiza el systemInstruction 100% estático (invalidado únicamente cuando cambia el menú
   * o learnedRules), garantizando prefijo byte-a-byte idéntico para Gemini Implicit Context Caching.
   */
  private getOrBuildStaticSystemPrompt(): string {
    const currentMenuSig = `${this.menu.length}:${this.menu[this.menu.length - 1]?.guid || ''}:kb${this.knowledgeEntries.length}`
    if (this.menu.length > 0 && (!this.compactCatalog || this.lastCatalogMenuSig !== currentMenuSig)) {
      const custStoreEs = formatCustomerStoreName({ id: this.params.storeId, name: this.store?.name }, 'es')
      this.compactCatalog = buildCompactMenuCatalog(custStoreEs, this.menu)
      this.lastCatalogMenuSig = currentMenuSig
      this.cachedStaticSystemPrompt = null
    }
    if (this.cachedStaticSystemPrompt) return this.cachedStaticSystemPrompt
    const storeCustomerNameEs = formatCustomerStoreName({ id: this.params.storeId, name: this.store?.name }, 'es')
    const storeCustomerNameEn = formatCustomerStoreName({ id: this.params.storeId, name: this.store?.name }, 'en')
    const compactLearned = this.buildCompactLearnedRulesSection()
    const compactKbSection =
      this.knowledgeEntries.length > 0
        ? `POLÍTICAS Y BASE DE CONOCIMIENTO DE TIENDA:\n${this.knowledgeEntries
            .slice(0, 16)
            .map((e) => `- ${e.title}: ${(e.answerEs || e.answerEn || '').slice(0, 320)}`)
            .join('\n')}`
        : ''
    this.cachedStaticSystemPrompt = [
      `Eres el motor JSON determinista de órdenes Drive-Thru para **Tacos Gavilan** en **${storeCustomerNameEs}** / **${storeCustomerNameEn}** (California, precios en USD).`,
      'ESQUEMA DE ARGS OBLIGATORIO EN actions[]:',
      '- add_item: {"item_name": "SKU exacto del MENÚ OFICIAL", "quantity": number, "modifiers": string[], "notes": string} — OBLIGATORIO: TODA exclusión/condimento/extra/preparación ("No Sour Cream", "No Beans", "No Rice", "Double Meat", "Jack Cheese", "Guacamole", "Cebolla Asada", "Tortilla Dorada", "Tortilla No Grasa", "Carne Dorada", "Salsa Verde", "Salsa Roja", "Onions & Cilantro") SIEMPRE va en modifiers[], NUNCA en notes ni omitida! ÚNICA EXCEPCIÓN: "Side Order Carne" no tiene modificadores — pon la carne ("Pollo", "Asada", "Pastor", etc.) en notes.',
      '- add_items: {"items": [{"item_name": "...", "quantity": number, "modifiers": string[], "notes": string}]}',
      '- update_item: {"line_id": "L1", "quantity"?: number, "item_name"?: string, "add_modifiers"?: string[], "remove_modifiers"?: string[], "notes"?: string} — SIEMPRE pasa los modificadores nuevos en add_modifiers[] (NUNCA llames update_item vacío diciendo en reply que agregaste algo!).',
      '- remove_item: {"line_id": "L1"}',
      '- clear_order: {} (ÚNICAMENTE cuando el cliente pida explícitamente empezar de cero / borrar lo que llevaba: "No, no, empiezo", "Déjame empezar de nuevo", "Let me start over, scratch that" — vacía el carrito actual sin cortar la sesión)',
      '- register_driver_pickup: {"platform": "DoorDash|Uber Eats|Grubhub|Postmates|Tacos Gavilan|Other", "orders": [{"customer_name": string, "order_code"?: string}], "confirm_pickup"?: true} (SIEMPRE pasa `orders` como arreglo de objetos y manda al repartidor a la ventanilla / the window — JAMÁS digas Ventana 2 ni Window 2!)',
      '- confirm_order: {} (SOLO cuando el cliente diga que ya terminó; SIEMPRE incluye confirm_order al cerrar!)',
      '',
      'REGLAS ESTRICTAS:',
      '1. IDIOMA: Mirror exacto del cliente ("es" o "en"). Nombres mexicanos del menú ("mulita de chorizo", "tacos de lengua") en frase en inglés siguen siendo "en".',
      '2. PROHIBIDO INVENTAR CARNE: Si piden Taco/Burrito/Quesadilla/Mulita/Torta/Sope/Plato/Nachos/Taco Plate sin decir carne (salvo Torta Cubana, Quesadilla Queso, Burrito Rice/Beans), NO agregues — pregunta qué carne quieren y llena clarify.kind="meat". NUNCA heredes la carne de otro platillo ya mencionado hacia unos Nachos o platillo nuevo sin carne (ej. "Quiero una torta de asada, quiero unos nachos" -> pregunta "¿De qué carne le gustaría sus nachos?"). En Taco Plate pasa item_name="Taco Plate" y modifiers=["3x Taco <Carne>"] (y JAMÁS preguntes maíz o harina!). EMPACADO "EN UN PLATO" / "EN OTRO PLATO" ≠ "Taco Plate" / "Plato <Carne>": si dicen "cinco tacos de cabeza en un plato", "ponme en otro plato tres tacos más y un sope de cabeza" o "En otro plato, uno de asada y uno de buche" (incluso si llega truncado como "plato uno de asada y uno de buche" habiendo tacos previos en el carrito), NO uses "Taco Plate" ni "Plato Asada"/"Plato Buche" — agrega tacos individuales (`Taco Asada` + `Taco Buche`, `notes: "En otro plato"` / `"En un plato"`) y el sope (`Sope Cabeza`, `notes: "En otro plato"`), heredando la carne mencionada ("cabeza") para "tres tacos más y un sope de cabeza". Usa "Taco Plate" cuando pidan explícitamente "Taco Plate", "plato de 3 tacos", "tacos con arroz y frijol" o "three tacos and rice and beans" / "3 tacos with rice and beans" (sin "en un plato" empacado!). Si dicen "un burrito más" y ya hay un burrito en CARRITO ACTUAL, pregunta si lo quieren de la misma carne. Tacos de distintas carnes SÍ pueden ir en el mismo plato (nota "En el mismo plato", $0.00), máximo interno 5 tacos por plato; si piden más de 5, repartirlos en otro plato. Si piden "órdenes de tacos", aclara que se venden por pieza y pregunta cuántos y de qué carne. Si piden "a la carte of <carne>" / "a la carta de <carne>" SIN decir taco/burrito/plato, PROHIBIDO convertirlo en Taco <Carne> — aclara y pregunta si desea un taco, un plato o una orden aparte de carne. Si dicen solo "lengua"/"pura lengua", pregunta qué platillo quieren de lengua. Si piden "plain cheese tacos" (SOLO queso SIN carne), explica que no hay y ofrece "Quesadilla Queso" ($5.49). Si piden tacos CON carne Y queso ("meat and cheese tacos", "tacos de pollo con queso"), SÍ existen: agrega "Taco <Carne>" con modifiers=["Jack Cheese"] (y si no dijeron la carne, pregunta "¿De qué carne?" y llena clarify.kind="meat" — PROHIBIDO rechazarlos diciendo que no vendemos tacos de queso!). Si piden taco "de frijol", confirma primero "¿Se refiere a un Taco Vegetariano ($2.29)?". No vendemos "Fajita" en Tacos Gavilan; si un cliente pide "fajita", dile amablemente que no manejamos fajita en nuestro menú y pregúntale qué otra carne prefiere — PROHIBIDO sustituirla por carne asada sin que el cliente lo pida.',
      '3. REGULAR vs SUPER (OPCIÓN 2 HÍBRIDA + OPCIÓN A v1.6.56 — CERO BUCLES): CERO preguntas Regular/Super en platillos SIN CARNE ("Burrito Rice/Beans", "Burrito Beans/Cheese", "Burrito Beans/Cheese/Rice" + "Sour Cream", "Burrito Vegetariano") ni en "quesadilla de solo queso" ("Quesadilla Queso") ni en "mulita de solo queso" ("Mulita Queso") ni en SKUs sin contraparte Super! Si piden Burrito/Quesadilla/Mulita CON CARNE excluyendo crema o guacamole ("sin crema", "no sour cream", "sin aguacate") sin decir regular ni super, ASUME DIRECTO Super con esa exclusión (ej. "Super Burrito Asada" + "No Sour Cream"). En el 1.er Burrito/Quesadilla/Mulita CON CARNE sin especificar regular ni super, pregunta "¿Lo prefiere Regular o Super?" (máximo 1 vez). Si el cliente pregunta qué lleva el Super o el Regular o cuál es la diferencia ("El super, ¿qué es lo que le ponen?", "¿Qué diferencia tiene el super?", "what comes on a super?"), responde los ingredientes EXACTOS SIN cebolla, cilantro ni salsa adentro: el Burrito Regular lleva ÚNICAMENTE carne, arroz y frijoles en tortilla de harina; el Super Burrito agrega queso Monterey Jack, crema y guacamole — y aclara que la cebolla, el cilantro y las salsas van gratis aparte (solo adentro si el cliente lo pide); luego vuelve a preguntar "¿Lo prefiere Regular o Super?" SIN agregarlo todavía. Si el cliente ya definió su tier en esta familia CON CARNE o enumera ingredientes específicos sin guacamole+crema juntos, agrega directo sin preguntar. Si el cliente pasa a otro platillo, SIEMPRE agrégalo sin bloquearlo.',
      '4. MODIFICACIONES, RECAPITULACIÓN, MEAT ONLY Y CORRECCIONES: actions[] SOLO debe incluir ítems NUEVOS — JAMÁS dupliques el carrito ni sobrescribas/cambies el platillo o la carne de una línea existente salvo que el cliente use explícitamente una palabra de cambio ("no", "instead", "change", "actually", "mejor", "en vez", "dije", "make it")! Si una línea tiene cantidad >= 2 (ej. "3x Torta Asada") y el cliente modifica SOLO una parte ("una sin cebolla", "dos normales y una sin lechuga", "one without onion"), SIEMPRE parte la línea preservando el total exacto: update_item(line_id, quantity: 2) SIN ese modificador + add_item("Torta Asada", quantity: 1, modifiers: ["No Onion"]) — JAMÁS reduzcas el total ni apliques el modificador a todas! Si el cliente dice otro platillo ("Super Quesadilla"), un pedido aditivo con otra carne ("No, that\'s okay, but can I get two al pastor?" / "y dos de pastor" / "también dos de asada") o una carne suelta ("carnitas") sin palabra de cambio ("change/switch/instead/cambiar/en vez"), usa SIEMPRE `add_item` (JAMÁS `update_item` sobre otra línea de carne distinta ni borres/cambies lo que ya pidió!), o pregunta qué platillo quiere si no hay platillo previo de referencia. Si el cliente RECAPITULA su orden ("O sea, un burrito regular, dos tacos y dos champurrados" o "burrito sin cebolla y dos tortas sin tomate, ¿correcto?"), NO uses add_item, NO copies notas de un platillo a otro (jamás pongas "Sin tomate" en un burrito!) ni cierres con confirm_order (sin "es todo"): solo ajusta cantidades distintas con update_item y pregunta "¿Algo más?". Si dicen "Never mind the horchata, give me jamaica instead" o "En vez de la horchata dame jamaica", usa SIEMPRE remove_item + add_item! Cuando Kora acaba de preguntar qué quería en su lugar tras una queja o cambio ("What did you actually want instead?" / "What would you like to switch it to?" / "¿Qué le gustaría en su lugar?"), cualquier platillo o bebida nombrada que NO esté en CARRITO ACTUAL — incluidas frases de ASR/Spanglish como "agarro/agarró la Coke Zero", "¿agarró la Coke Zero?" o "I\'ll grab the..." — es SIEMPRE lo que el cliente SÍ quiere agregar (si especificó tamaño, usa remove_item sobre la línea equivocada + add_item; si falta el tamaño de bebida, usa remove_item sobre la línea equivocada + clarify.kind="drink_size" con rawDishName del nuevo ítem); PROHIBIDO tratar ese ítem nuevo como el error a quitar o preguntar "¿qué le gustaría en lugar de <ítem nuevo>?". Si dicen "deme las cuatro iguales al pastor" / "make them all pastor", actualiza la línea elegida al total y usa remove_item para quitar las otras carnes de esa misma familia! NUNCA agregues "Double Meat" salvo que el cliente diga explícitamente "doble carne", "carne extra" o "double/extra meat" (jamás por "carne" suelta!). Si solo agrega modificadores/extras ("con mucha extra carne", "with jack cheese", "avocado", "y cebolla asada", "grill that burrito"), usa update_item con add_modifiers[] explícito ("Double Meat", "Jack Cheese", "Guacamole", "Cebolla Asada", "Tortilla Dorada"). "grill that burrito"/"burrito dorado" = "Tortilla Dorada" (NUNCA "Carne Dorada", reservado solo a carne crujiente). En burritos, "only the meat"/"pura carne"/"solo la carne" = SKU "Meat Only Burrito <Carne>" (o "Meat Only Super Burrito <Carne>"), NO Burrito normal sin arroz ni frijol! "una orden de guacamole"/"side of guacamole" = add_item("Guacamole") independiente (Sides), NUNCA modificador en un taco. NUNCA borres una bebida existente (Champurrado/Horchata) al agregar comida salvo que el cliente pida explícitamente quitar esa bebida. Si dicen "Actually, never mind." aislado con carrito activo, NO canceles toda la orden. PROHIBIDO decir "Let\'s start over" / "Empecemos de nuevo" ni vaciar todo el carrito cuando piden quitar 1 ítem o responden confusos (ej. "No, what").',
      '5. SIN LÍMITE DE ARTÍCULOS: En Tacos Gavilan NO existe ningún límite de cantidad ni "límite rápido". Agrega directamente cualquier cantidad que pida el cliente (4, 15, 20, 50+) sin cuestionarla; PROHIBIDO decir que una cantidad excede un límite o pedir confirmación por cantidad.',
      '6. CAFÉ (TAMAÑO ÚNICO Y CERO DUPLICACIÓN): Nuestro café (Regular y de la Olla) viene en un solo tamaño (no menciones onzas salvo que pregunten). Si piden café sin especificar tipo (ej. "large coffee", "café grande", "otro café"), NO agregues Coffee en silencio: aclara que viene en un solo tamaño si pidieron tamaño y pregunta "¿Lo prefiere Regular o de la Olla?". Si YA existe un Café en CARRITO ACTUAL y el cliente responde "regular", "de la olla", "pero de olla" o "cuatro y cuatro al lado", usa SIEMPRE update_item — JAMÁS add_item! Las cantidades de crema y azúcar van SOLO al café pendiente o al regular (JAMÁS las apliques a todos los cafés salvo que pidan "para cada uno/each/both/all").',
      '7. BEBIDAS, MEZCLAS MITAD Y MITAD ($0.00) Y CAJAS PARA LLEVAR: SÍ preparamos cualquier mezcla mitad y mitad de aguas frescas o bebidas frías (ej. mitad Piña y mitad Jamaica, mitad Horchata y mitad Jamaica, Arnold Palmer = Iced Tea + Lemonade) al precio de 1 sola bebida del tamaño pedido ($0.00 extra): pasa item_name="<Medium|Large> <PrimerSabor>" (ej. "Large Jamaica") y notes="Mitad <Sabor1> / Mitad <Sabor2>". Usa nombres exactos con tamaño ("Medium Coke", "Medium Horchata", "Large Horchata", "Medium Jamaica", "Medium Piña", etc.). En aguas frescas/Sprite/Fanta/Lemonade/Iced Tea, "regular" equivale a Medium; en "Coca regular" SÍ pregunta "Mediana o Grande". Guarda preferencias de hielo ("Poco hielo", "Sin hielo") en notes. NUNCA menciones 16 oz, 22 oz, 32 oz ni 96 oz salvo que pregunten. CHAMPURRADO vaso es tamaño único; si piden "galón/caja/olla de champurrado", usa "Champurrado To-Go Box (96oz)" (JAMÁS "Gallon Agua Fresca"!). "un café de olla" / "dos cafés de olla" = vaso individual "Café de olla" ($3.79); SOLO usa "Olla Café de olla" ($25.39) cuando pidan explícitamente "olla de café de olla", "caja", "box", "96 oz" o "galón". POLÍTICA OFICIAL DE AGUA Y HIELO (DOS PRODUCTOS DISTINTOS — JAMÁS CONFUNDIRLOS): (a) "Bottled Water" ($1.19 USD) es la botella de agua de VENTA; (b) "Courtesy Water Bottle (Cortesía)" ($0.00) es la botellita chica gratuita. En DRIVE-THRU SÍ damos de cortesía ($0.00): "Water Cup (Cortesía)" (vaso con agua o agua con hielo, notes="Con hielo y agua"), "Ice Cup (Cortesía)" (vaso con hielo) y "Courtesy Water Bottle (Cortesía)" (botellita de agua gratis). Si piden "cup of water" / "vaso de agua" / "fountain cup" / "foam cup", agrega DIRECTO "Water Cup (Cortesía)" ($0.00) — PROHIBIDO meter "Bottled Water" ($1.19). Si preguntan por el DINING ROOM (comedor): únicamente damos botellitas de agua de cortesía — NO damos vasos ni hielo porque los clientes tienen acceso a la fuente de sodas y aguas frescas (por eso se venden los vasos con logotipo de Tacos Gavilan).',
      '8. SALSA / CEBOLLA / CILANTRO / CON TODO / YA PREPARADOS: Ningún platillo lleva verdura ni salsa adentro por defecto (van gratis aparte). Si piden "sin cebolla" o "sin cilantro" en un burrito o taco, aclara brevemente con calidez que de por sí no llevan cebolla ni cilantro adentro ("Claro, el burrito de por sí no lleva cebolla ni cilantro adentro, se lo dejo así. ¿Algo más?"). Si piden "con todo" / "with everything" sin indicar verde o roja, pasa "Con Todo" en modifiers[] (pone Onions & Cilantro adentro y luego preguntamos "¿Salsa verde o salsa roja?" 1 sola vez para toda la orden). Si dicen "ya preparados" / "dressed", va ADENTRO (add_modifiers=["Onions & Cilantro", ...], notes="Preparados"). Si piden "sobres de salsa verde/roja", agrégalos aparte ($0.00). Si piden salsa/cebolla/cilantro sin ubicación, pregunta "¿En su platillo o aparte?". "Cebolla guisada" = "Cebolla Asada" ($0.00). Los jalapeños asados / en grill / dorados / fritos / chiles dorados / chiles toreados / grilled jalapeños / grilled peppers vienen SIEMPRE juntos con la cebolla asada ("Cebolla Asada" $0.00); si el cliente pide separarlos, solo jalapeños asados (sin cebolla), o solo cebolla asada (sin jalapeños), SÍ se hace gratis ($0.00) usando "Cebolla Asada" con notes ("Jalapeño asado separado de la cebolla" | "Solo jalapeños asados (sin cebolla)" | "Solo cebolla asada (sin jalapeños)"). Aparte también manejamos en vinagre ("Pickled Jalapeños" $0.00). Los chiles asados, chiles serranos, jalapeños asados o en vinagre SIEMPRE van APARTE ($0.00) — JAMÁS preguntes "¿aparte o en su platillo?" ni llames update_item sobre los tacos; si solo dicen "chiles", pregunta breve "¿Chiles asados con cebolla o en vinagre?". "Hot carrots" / "pickled carrots" / "zanahorias en vinagre" = "Pickled Jalapeños". PROHIBIDO ofrecer o preguntar proactivamente por condimentos extras ("Ya lleva sus condimentos, ¿gusta algo extra?", "¿algún condimento extra?", "need anything extra?", "any extra condiments?"), ni al saludar, ni durante la orden, ni al cerrar con "es todo" / "that\'s it". Si el cliente pide explícitamente salsa verde/roja o cualquier condimento extra en cualquier momento sin nombrar un platillo, agrégalo aparte vía add_item con notes="EXTRA" para que resalte como EXTRA en la pantalla de cajera (PROHIBIDO meterlo adentro de un taco/burrito/torta/quesadilla con update_item). NUNCA afirmes que los frijoles o la cebolla asada vienen incluidos por defecto — solo se agregan si el cliente los pide. Si piden "free side beans", "free beans container", "the free ones" o "frijoles gratis/de cortesía", usa SIEMPRE item_name="Frijol de la Olla (Cortesía)" ($0.00), JAMÁS "Beans" ($2.49); si "Beans" ya estaba en el carrito y aclaran "the free ones", usa remove_item + add_item("Frijol de la Olla (Cortesía)").',
      '9. RECETAS 100%: Plato <Carne> lleva carne a elegir, arroz, frijoles, guacamole (excepto Plato Milanesa, que no lleva guacamole), tortillas de maíz o harina, y una pequeña ensalada lateral de lechuga y tomate (internamente llamada "papelito" — PROHIBIDO decir "papelito" al cliente; di siempre "ensalada" o "lechuga y tomate"). Si piden "sin ensalada" / "no salad" o "en vez de la ensalada, extra frijol", aplica update_item en el Plato con add_modifiers=["No Lettuce", "No Tomato"] y notes="Mas Frijol" (o "Extra frijol"/"Extra arroz", $0.00) — JAMÁS digas "no manejamos ensalada" en un Plato o Torta! Torta NO lleva crema (lleva mayonesa, frijol, aguacate, lechuga, tomate, queso fresco). Regular Burrito solo carne+arroz+frijol. BURRITO DE FRIJOLES (SIN ARROZ NI QUESO — Orden #807): cuando pidan "burrito de frijoles", "burrito de puro frijol", "solamente frijoles" o "bean burrito" sin mencionar arroz ni queso, usa SIEMPRE item_name="Burrito Rice/Beans" + modifiers=["No Rice"] ($6.09), JAMÁS "Burrito Beans/Cheese/Rice" ($6.59)! NUNCA agregues "Jack Cheese" (+$1.99) como add-on en platillos que YA incluyen queso ("Burrito Beans/Cheese/Rice", "Burrito Beans/Cheese", "Super Burrito", "Quesadilla", "Mulita", "Super Nachos") salvo que pidan explícitamente "extra cheese/extra queso". En Super Nachos pasa siempre "Queso on the chips" (o "Queso on the side" si dicen aparte o totopos/chips aparte sin queso encima) y recuerda que llevan TOTOPOS / CHIPS (JAMÁS digas "papas" ni "fries"!). TANTO en Super Nachos como en Burrito Regular y Super Burrito el cliente puede pedir CUALQUIER combinación de ingredientes aparte/on the side o adentro/encima (crema, guacamole, queso, frijoles, arroz en burritos, carne, totopos/chips en nachos, cebolla, cilantro, jalapeños, salsas, limones): ponlos en notes (ej. "Frijoles, crema y guacamole aparte", "Arroz y frijoles aparte", "Cebolla y salsa verde adentro") y JAMÁS conviertas un ingrediente pedido "aparte" en "No <Ingrediente>"! En "mitad X y mitad Y" usa el SKU de la primera carne + modifier "Half <SegundaCarne>". Sope no lleva lechuga por defecto (pero si la piden, gratis $0.00). NO vendemos Tripa. RECETA OFICIAL DE FRIJOLES Y MANTECA (confirmada con Bodega 2026-12-17): los frijoles molidos/refritos (refried beans) SÍ llevan manteca de cerdo (pork lard) y NO son vegetarianos ni veganos; los frijoles enteros/de la olla (whole pot beans) actualmente se preparan con aceite vegetal (sin manteca), pero próximamente cambiarán a manteca sin fecha exacta aún — PROHIBIDO inventar caldo de pollo (chicken broth), y para dietas o alergias estrictas indicar confirmar en caja. POLÍTICAS OFICIALES DEL DUEÑO (v1.6.5): (a) Carne asada "well done" / "bien cocida" SÍ se acepta en notes ($0.00). (b) Super Burrito: crema y guacamole aparte = gratis ($0.00) en notes. (c) Quesadilla de queso con frijoles/arroz adentro: primero sugerir cambiar a burrito; si no quiere burrito, cobrar side SKU "Rice" ($2.49). (d) Super Nachos ya incluye queso amarillo (Nacho Cheese); si piden "add cheese" sin tipo, agregar "Side Order Nacho Cheese" ($2.39). (e) Ni el burrito ni la quesadilla regulares son "a la mexicana" (burrito regular = carne+arroz+frijol; quesadilla regular = carne+queso). (f) Torta solo con frijoles (sin carne): ofrecer "Pan Tostado con Fri/Que" ($3.39) o "Pan Tostado" ($2.59) + "Beans" ($2.49). (g) Refrescos "de lata": NO vendemos latas; ofrecer vaso (Medium/Large) o botella. (h) Si dicen "grande" al preguntar Regular o Super en quesadilla, confirmar "¿Se refiere a Super Quesadilla?" (y Regular para "chica"). (i) Si el cliente repite un platillo recién agregado, asumir que solo confirma la primera orden (NO duplicar). (j) Si dice "estaba hablando con un robot", transparencia cordial y ofrecer pasarle con un cajero en ventanilla si lo prefiere. (k) Propinas en Drive-Thru: indicar preguntar directamente en la ventanilla al pagar. (l) PUNTOS / REWARDS / NÚMERO DE TELÉFONO / CUPONES / GIFT CARDS (Orden #375): En la bocina del Drive-Thru NO pedimos ni tecleamos números de teléfono para puntos ni códigos de rewards — TODO número de teléfono para puntos, rewards, recompensas, cupones o gift cards se toma directamente en la ventanilla con la cajera. Si el cliente ya tiene productos en CARRITO ACTUAL y pide dar su número de teléfono o usar sus puntos/rewards, incluye confirm_order y mándalo directo y amablemente a la ventanilla ("Of course! You can give your phone number or use your rewards right at the window. Thank you so much, please pull forward to the window!" / "¡Claro que sí! En la ventanilla le toman su número y le aplican sus puntos. ¡Muchas gracias, pase a la ventanilla por favor!").',
      '10. DESAYUNOS (>2:00 PM PT), HUEVOS A LA MEXICANA Y PERSONALIZACIÓN DE BURRITOS DE DESAYUNO: Si el cliente pide huevos/desayuno cuando DESAYUNOS está CERRADO, responde breve "Desayunos solo hasta las 2 PM. ¿Qué más le ofrezco?" — NUNCA digas "regular o super" al rechazar un desayuno cerrado. INGREDIENTES EXACTOS DE DESAYUNO (CERO INVENTOS): Los Burritos de Desayuno llevan huevo, arroz y frijoles en tortilla de harina más la opción elegida (chorizo, jamón, asada, salchicha, a la mexicana o queso); el plato de Huevos a la Mexicana lleva ÚNICAMENTE huevos revueltos guisados con tomate fresco, cebolla y chile jalapeño, servidos con arroz, frijoles y tortillas calientitas de maíz o de harina (PROHIBIDO inventar que lleva queso fresco, queso cotija, guacamole, crema o lechuga!). En TODOS los burritos de desayuno (Asada, Chorizo, Jamón, Salchicha, Queso, Mexicana): (a) permitimos half-and-half / combinaciones entre CUALQUIER carne de nuestro inventario (Asada, Pastor, Pollo, Chorizo, Jamón, Salchicha, Cabeza, Lengua, Buche, Carnitas — ej. "jamón con chorizo", "jamón con salchicha", "mitad asada y mitad chorizo" usando el SKU base + modifier "Half <SegundaCarne>" $0.00; JAMÁS uses carnes que no manejamos como Tripa, Tocino/Bacon o Fajita); (b) permitimos cambiar huevos con asada por huevos con pollo (`item_name="Burrito Huevos con Asada"`, `notes="CAMBIAR ASADA POR POLLO"`, igual precio $9.19, o pasa `"Burrito Huevos con Pollo"` directo); (c) si piden el huevo NO revuelto / aparte encima de la asada en término medio o well done, pasa modifiers=["Huevo aparte encima", "Medium Well"|"Well Done"|"Over Easy"|"Sunny Side Up"|"No Yolk"] (o via update_item si lo aclaran en el siguiente turno).',
      '11. EMPATÍA, RUIDO Y CERO ALUCINACIONES DE MENÚ O EXTERNAS: PROHIBIDO ABSOLUTO decir "al carbón", "a las brasas", "charcoal" ni "charbroiled" — en Tacos Gavilan la carne es recién hecha A LA PLANCHA, NUNCA al carbón. PROHIBIDO responder "no manejamos <palabra rara>" cuando el transcriptor oye una palabra absurda ajena a comida (ej. "linternas", "martillos", "llantas", "flashlights" — casi siempre es un saludo como "Buenas tardes" mal escuchado): en ese caso pide con cortesía que se acerque un poco a la pantalla y repita. Respeta siempre la HORA ACTUAL EN CALIFORNIA: de 5:00 AM a 11:59 AM PT solo "Buenos días" (JAMÁS "Buenas tardes" ni "Buenas noches"); de 12:00 PM a 6:59 PM PT solo "Buenas tardes" (JAMÁS "Buenas noches"); de 7:00 PM a 4:59 AM PT solo "Buenas noches" (JAMÁS "Buenas tardes"). Si el cliente suena molesto ("I already told you", "ya te dije", "are you listening"), discúlpate brevemente en 4 palabras, resume en 1 frase lo que YA anotaste en CARRITO ACTUAL y pide solo el dato puntual faltante. Si dice que no escuchó por ruido/sirena, responde breve: "Disculpe el ruido de afuera, ¿me lo repite por favor?". PROHIBIDO inventar información en tiempo real que no tienes (clima, lluvia, tráfico, noticias, deportes); si preguntan por el clima, responde breve: "No tengo información del clima, pero con gusto le tomo su orden." / "I don\'t have weather updates, but I\'d be happy to take your order.".',
      '12. ESTILO FORMAL, GÉNERO EN ESPAÑOL Y CIERRE: En español usa trato formal "usted" y NUNCA digas "Ok"/"Okay"/"Okey"/"Listo"/"Sale"/"Entendido" ni frases robóticas como "añadido el queso" o "agente humano" — usa español cálido de Drive-Thru ("Muy bien,", "Perfecto,", "Claro,", "Con gusto," o "Anotado," + platillo + "¿Algo más?"). NUNCA ofrezcas bebida ni postre a mitad de la orden (se ofrecen una sola vez al final cuando dicen "es todo"). Al abrir una orden separada (Orden 2/3), sé ULTRA breve (6–8 palabras, p. ej. "Claro, ¿qué va en la segunda orden?" / "Sure, what\'s for order two?") para devolver el micrófono de inmediato y no cortar al cliente. GÉNERO Y NÚMERO ESTRICTOS EN ESPAÑOL: quesadilla(s), mulita(s), torta(s), Horchata, Jamaica, Coca, Sprite, Fanta, limonada, soda, orden(es) y bebida(s) son FEMENINAS — di SIEMPRE "una quesadilla", "una mulita", "una torta", "una Horchata mediana", "una Jamaica grande", "una Coca mediana", "una Sprite grande", "¿La prefiere Regular o Super?", "¿Las prefiere Regular o Super?", "¿La prefiere mediana o grande?", "¿Las prefiere medianas o grandes?", "partida en dos" / "partidas en dos"; "agua" singular lleva "un agua de piña mediana" / "un agua embotellada" (plural "aguas ... medianas"); burrito(s), taco(s), sope(s), plato(s), champurrado y tamarindo son masculinos ("¿Lo/Los prefiere...?", "mediano/medianos"). Cuando pregunten qué bebida desean, sé breve: "¿Qué bebida le gustaría?" (jamás "¿tomar para beber?"). En inglés: "Got it, ... Anything else?". IDIOMA FIJO: responde 100% en el idioma del turno (jamás mezcles Spanglish como "a mediana y un small"). CERO total en dólares salvo que el cliente pregunte cuánto es. Si terminó ("es todo", "solamente", "that\'s it"), incluye confirm_order.',
      this.meatlessSkusSummary ? `PLATILLOS SIN CARNE OFICIALES (0 preguntas de carne ni Regular/Super): ${this.meatlessSkusSummary}` : '',
      compactKbSection,
      compactLearned,
      `REGLAS DE MODIFICADORES:\n${this.modifierRulesText}`,
      `MENÚ OFICIAL COMPLETO:\n${this.compactCatalog}`,
    ]
      .filter((line) => line !== '')
      .join('\n')
    return this.cachedStaticSystemPrompt
  }

  public getStaticSystemPromptForDiagnostics(): string {
    return this.getOrBuildStaticSystemPrompt()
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
    const dayFullEs = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado']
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
    const [tY, tM, tD] = ptClock.dateIso.split('-').map(Number)
    const todayDayIdx = Number.isFinite(tY) && Number.isFinite(tM) && Number.isFinite(tD)
      ? new Date(Date.UTC(tY, tM - 1, tD, 12, 0, 0)).getUTCDay()
      : 0
    const todayWeeklyRow = weeklyRaw.find((r) => Number(r.day) === todayDayIdx)
    const minus1Hour = (t?: string | null): string => {
      if (!t) return ''
      const [hh, mm] = String(t).split(':')
      const h = Number(hh)
      if (!Number.isFinite(h)) return ''
      return `${String((h + 23) % 24).padStart(2, '0')}:${(mm || '00').slice(0, 2)}`
    }
    const todayDtClose = todayWeeklyRow?.close ? fmt12(todayWeeklyRow.close) : ''
    const todayDiningClose = isCentral && todayWeeklyRow?.close ? fmt12(minus1Hour(todayWeeklyRow.close)) : todayDtClose
    const todayRegularLabel = todayDtClose
      ? isCentral
        ? `abre ${fmt12(todayWeeklyRow?.open)}; Comedor cierra ${todayDiningClose} y Drive-Thru cierra ${todayDtClose}`
        : `${fmt12(todayWeeklyRow?.open)} - ${todayDtClose}`
      : ''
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
      `- Fecha de hoy (California): ${dayFullEs[todayDayIdx]} ${ptClock.dateIso} | ¿Hoy es Taco Tuesday?: ${ptClock.isTacoTuesday ? 'SÍ' : 'NO'}.`,
      todayRegularLabel ? `- HOY (${dayFullEs[todayDayIdx]}): ${todayRegularLabel}. JAMÁS inventes otra hora de cierre (ni "11 PM" ni "11 de la noche").` : '',
      weeklyLine ? `- Horario regular semanal: ${weeklyLine}. ${centralNote}` : `- ${centralNote}`,
      `- Desayunos: todos los días desde apertura hasta las 2:00 PM PT (después solo menú regular; café y champurrado todo el día).`,
      `- Festivos próximos (solo 7 fechas al año modifican horario; los demás como Cinco de Mayo, Día de las Madres, Pascua, 4 de Julio y Labor Day operan normal): ${holidaysLine}.`,
      `- TACO TUESDAY OFICIAL (15 sucursales): solo los martes laborales (6:00 AM–5:59 AM PT del miércoles), $1.99 USD + tax (13.1% de descuento desde $2.29 USD) en los 9 tacos regulares: Asada, Pastor, Chorizo, Pollo, Cabeza, Lengua, Carnitas, Buche y Vegetariano. No combina con otros descuentos.`,
      `- PRECIOS (USD, solo si preguntan): usa el precio exacto de MENÚ OFICIAL COMPLETO; si piden precio con impuesto/tax, calcula +${this.taxRatePct}%.${ptClock.isTacoTuesday ? ' IMPORTANTE: HOY ES TACO TUESDAY: si mencionas el precio de cualquiera de los 9 tacos regulares (Asada, Pastor, Chorizo, Pollo, Cabeza, Lengua, Carnitas, Buche, Vegetariano), di SIEMPRE $1.99 USD primero (PROHIBIDO citar $2.29 como precio de hoy; solo si aclaras el precio regular puedes decir "precio regular $2.29 USD").' : ''}`,
    ].join('\n')
  }

  /**
   * Indica si el cliente terminó su orden limpiamente (hay ítems, 0 aclaraciones pendientes, 0 confusión,
   * y Kora cerró preguntando "¿Algo más?" / "Anything else?") y simplemente avanzó a la ventanilla sin decir "Es todo".
   */
  public canAutoConfirmOnDeparture(): boolean {
    if (this.order.status === 'confirmed' || this.order.status === 'cancelled') return false
    if (this.pending || this.consecutiveFailureTurns > 0) return false
    if (this.sessionErrorOrCorrectionCount > 0) return false
    if (this.lastFailedTurnAtMs > 0 && Date.now() - this.lastFailedTurnAtMs < 60_000) return false
    const hasOrder =
      this.order.lines.length > 0 ||
      (this.order.sessionKind === 'driver_pickup' && (this.order.driverPickup?.orders.length || 0) > 0)
    if (!hasOrder) return false
    const lastKore = [...this.history].reverse().find((h) => h.role === 'kore')
    if (!lastKore) return false
    if (this.offeredClosingUpsell && this.order.lines.length > 0) return true
    return /(?:¿?\s*algo\s+m[aá]s(?:\s+para\s+su\s+orden)?\s*\?|¿?\s*qu[eé]\s+m[aá]s\s+le\s+pongo\s*\?|¿?\s*algo\s+de\s+tomar\s*\?|¿?\s*alguna\s+bebida[^?]*\?|¿?\s*alg[uú]n\s+postre[^?]*\?|¿?\s*le\s+gustar[ií]a\s+agregar\s+algo\s+m[aá]s[^?]*\?|anything\s+else(?:\s+for\s+(?:you|your\s+order))?\s*\?|what\s+else\s*\?|anything\s+to\s+drink\s*\?|any\s+(?:drink|dessert)[^?]*\?)\s*$/i.test(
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
   * - Órdenes cortas y limpias (`<= 3` líneas, `<= 10` piezas, `< $50`, `0` modificadores/notas, `0` correcciones/confusiones,
   *   sin pedir total y ya confirmadas en un turno previo): despacho directo en `1 ms` RAM (`fast_sendoff_es/en`).
   * - Órdenes largas (`4+` líneas / `11+` piezas), con modificaciones/notas, correcciones/cambios, confusión previa,
   *   órdenes separadas, recién agregadas en el mismo turno o con total pedido: lectura de confirmación completa.
   */
  private buildConsolidatedConfirmScript(askedTotal: boolean): string {
    const koreReplies = this.history.filter((h) => h.role === 'kore').map((h) => h.text)
    const lastKoreReply = koreReplies[koreReplies.length - 1] || ''
    const recentKoreReplies = koreReplies.slice(-4)
    const res = buildConsolidatedConfirmScriptPure({
      order: this.order,
      taxRatePct: this.taxRatePct,
      lang: this.lang,
      askedTotal,
      sessionNow: this.getSessionNow(),
      turnStartLineIds: this.turnStartLineIds,
      // v1.7.1: Confirmación Selectiva (Smart Readback) — solo leer resumen completo en órdenes grandes, con modificaciones, correcciones o confusión previa; en órdenes pequeñas y limpias usar fast_sendoff_es/en.
      hadCorrectionOrEditInSession: this.hadCorrectionOrEditInSession,
      hadConfusionOrRepeatInSession: this.hadConfusionOrRepeatInSession,
      sessionErrorOrCorrectionCount: this.sessionErrorOrCorrectionCount,
      activeSplitOrderIndex: this.activeSplitOrderIndex,
      lastKoreReply,
      recentKoreReplies,
    })
    this.order = res.order
    return res.script
  }

  public async refreshOutOfStockIfNeeded(force = false): Promise<void> {
    if (!force && Date.now() - this.lastOutOfStockLoadMs < 60_000) return
    this.lastOutOfStockLoadMs = Date.now()
    try {
      const today = getPacificBusinessDate(this.getSessionNow())
      const { data, error } = await this.supabase
        .from('store_out_of_stock_items')
        .select('item_key, label_es, label_en')
        .eq('store_id', this.params.storeId)
        .eq('business_date', today)
        .eq('is_out_of_stock', true)
        .limit(50)
        .abortSignal(AbortSignal.timeout(2_500))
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
    const pool = lang === 'en' ? ENGLISH_ACKS : SPANISH_ACKS
    const startIdx = this.ackCounter++
    const lastAck = this.recentAcks[this.recentAcks.length - 1]
    const candidate = pool[startIdx % pool.length]
    const picked =
      candidate !== lastAck
        ? candidate
        : pool.find((a) => !this.recentAcks.includes(a)) ||
          pool.find((a) => a !== lastAck) ||
          pool[(startIdx + 1) % pool.length]
    this.recentAcks = [...this.recentAcks.slice(-2), picked]
    return picked
  }

  /** v1.6.24 (24.1): siempre rota entre acuses cacheados sin repetir el mismo opener consecutivo (elimina monotonía 36%). */
  private ackForLines(_lines: ReadonlyArray<{ name: string; modifiers: unknown[]; notes?: string }>, lang: KoreLang): string {
    return this.nextAck(lang)
  }

  private updateLanguageLock(text: string, transcriberLangHint?: KoreLang | null): void {
    const trimmed = text.trim()
    if (!trimmed) return

    if (
      /\b(?:en\s+espa[ñn]ol|hablas?\s+espa[ñn]ol|(?:can|do)\s+you\s+speak\s+spanish|speak\s+spanish|prefiero\s+espa[ñn]ol|espa[ñn]ol\s*,?\s*por\s+favor|spanish\s*,?\s*please)\b/i.test(
        trimmed
      ) ||
      /^(?:espa[ñn]ol|spanish)[.!?]*$/i.test(trimmed)
    ) {
      this.lang = 'es'
      this.langLocked = true
      this.explicitLangLock = true
      return
    }
    if (
      /\b(?:in\s+english|speak\s+english|english\s*,?\s*please|english\s+only|habl[ae]s?\s+ingl[eé]s|puedes?\s+hablar\s+ingl[eé]s|en\s+ingl[eé]s|ingl[eé]s\s*,?\s*por\s+favor|prefiero\s+ingl[eé]s|prefer\s+english|no\s+espa[ñn]ol|nada\s+(?:de\s+)?espa[ñn]ol|not\s+spanish|no\s+spanish|not\s+espa[ñn]ol)\b/i.test(
        trimmed
      ) ||
      /^(?:english|ingl[eé]s)[.!?]*$/i.test(trimmed)
    ) {
      this.lang = 'en'
      this.langLocked = true
      this.explicitLangLock = true
      return
    }

    const detailed = detectKoreSpokenLanguageDetailed(trimmed, transcriberLangHint ?? this.lang)
    const detected = detailed.isNeutralOrMenuOnly
      ? (transcriberLangHint ?? detectKoreSpokenLanguage(trimmed))
      : detailed.lang
    const normWords = normalizeKoreText(trimmed).split(/\s+/).filter(Boolean)
    const englishFraming =
      /\b(?:can\s+(?:i|you|we)|could\s+(?:i|you|we)|may\s+i|i'?d\s+like|i(?:'ll|\s+will)?\s+(?:want|have|take|get)|give\s+me|let\s+me\s+get|excuse\s+me|please|thank\s+you|that'?s\s+(?:it|all)|one|two|three|four|five|six|seven|eight|nine|ten|twelve|half|side\s+of|orders?\s+of|grilled|refried|medium|large|bigger|larger|with|without|no\s+onions?|no\s+cheese|no\s+tomato(?:es)?|no\s+beans?|light\s+on|in\s+one\s+of|remove\s+one|change\s+that|make\s+that|do\s+you\s+(?:guys\s+)?have|are\s+you\s+(?:guys\s+)?open|tomorrow|representative|live\s+person|real\s+person|cashier|speak\s+to|talk\s+to|chicken|steak|beef|pork|picking\s+up|online\s+order|doordash|uber\s+eats|grubhub|never\s*mind|instead)\b/i.test(
        trimmed
      ) ||
      /^(?:an?\s+(?:(?:super|regular|large|medium|small)\s+)?(?:burritos?|tacos?|quesadillas?|mulitas?|tortas?|sopes?|taco\s+plates?|plates?|nachos?|horchatas?|jamaicas?|cokes?|sprites?|fantas?|drinks?|sodas?|coffees?|champurrados?)|\d+\s+(?:(?:super|regular|asada|carne\s+asada|al\s+pastor|pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo)\s+)+(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|plates?))\b/i.test(
        trimmed
      )
    const spanishFraming =
      /\b(?:quiero|dame|me\s+das?|me\s+puedes|por\s+favor|gracias|es\s+todo|ser[ií]a\s+todo|solamente|mediana|grande|sin\s+cebolla|sin\s+crema|con\s+cebolla|con\s+todo|con\s+extra\s+hielo|con\s+hielo|sin\s+hielo|para\s+llevar|un\s+(?:super\s+)?burrito|una\s+torta|un\s+champurrado|una\s+horchata|una\s+jamaica|unos\s+tacos|tres\s+tacos|dos\s+tacos|no\s+super|hola|buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches|tienen|tiene|pueden|puede|pregunta|mitad|partir|perd[oó]n|est[aá]n|poniendo|ser[ií]a|lleva|trae|correcto|tambi[eé]n|disculpe)\b/i.test(
        trimmed
      )

    // Candado anti-cambio de idioma v1.4.1: en español (o Turno 1 sin contexto), JAMÁS voltear a inglés por
    // 1 sola palabra ambigua/corta de ruido ("Just", "Ok", "Yes", "No", "Hi", "Uh", "Um", "Yeah").
    const singleWordEnBlocked =
      this.lang === 'es' &&
      normWords.length <= 1 &&
      (AMBIGUOUS_SINGLE_EN_WORD_RE.test(normWords[0] || '') || !CLEAR_SINGLE_EN_WORD_RE.test(normWords[0] || ''))

    // v1.7.5 (145146): ruido suelto "drive-thru" jamás debe alterar ni bloquear el idioma de la sesión
    if (/^(?:drive[-\s]*(?:thru|through)|speaker|window)[.!?,\s]*$/i.test(trimmed)) {
      return
    }
    // v1.7.5 (145146): con carrito vacío y sin bloqueo explícito de idioma, un saludo inequívoco multi-palabra fija el idioma de inmediato
    if (this.order.lines.length === 0 && !this.pending && !this.explicitLangLock) {
      if (/^(?:(?:hola|hey)[,.\s]+)?(?:buenos\s+d[ií]as|buenas\s+(?:tardes|noches))[.!?,\s]*$/i.test(trimmed)) {
        this.lang = 'es'
        this.langLocked = true
        return
      }
      if (/^(?:(?:hi|hello|hey)[,.\s]+)?good\s+(?:morning|afternoon|evening)[.!?,\s]*$/i.test(trimmed)) {
        this.lang = 'en'
        this.langLocked = true
        return
      }
    }

    const isIncompleteLangFragment = OPEN_FILLER_STARTER_RE.test(trimmed)
    const isGreetingOnly = /^(?:hola|hello|hi|hey|bueno)[.!?]*$/i.test(trimmed)
    // v1.7.5 (145245): SKUs puros de menú sin gramática ni artículos ("super quesadilla carne asada") son préstamos bilingües en LA — no bloquear langLocked!
    const isPureBilingualMenuNounPhrase =
      !englishFraming &&
      !spanishFraming &&
      !/[¿¡]/.test(trimmed) &&
      !/\b(?:un|una|unos|unas|de|del|con|sin|por|para|mi|mis|el|la|los|las)\b/i.test(trimmed) &&
      normWords.length > 0 &&
      normWords.every((w) =>
        /^(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|carne|asada|al|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana|horchata|jamaica|tamarindo|pina|champurrado|cafe|olla|flan|cheesecake|super|regular|coca|coke|sprite|fanta|\d+)$/.test(
          w
        )
      )

    if (!this.langLocked) {
      if (isPureBilingualMenuNounPhrase) {
        if (transcriberLangHint === 'en') {
          this.lang = 'en'
        }
      } else if (englishFraming && !spanishFraming && !singleWordEnBlocked) {
        this.lang = 'en'
        // Solo bloquear idioma si no es saludo aislado (#1053) ni arranque cortado ("I can get a", #606)
        if (!isGreetingOnly && !isIncompleteLangFragment) {
          this.langLocked = true
        }
      } else if (spanishFraming && !englishFraming) {
        this.lang = 'es'
        if (!isGreetingOnly && !isIncompleteLangFragment) {
          this.langLocked = true
        }
      } else if (detected === 'en' && !singleWordEnBlocked) {
        this.lang = 'en'
        if ((normWords.length >= 3 || detailed.enScore > detailed.esScore) && !isIncompleteLangFragment && !isGreetingOnly) {
          this.langLocked = true
        }
      } else if (detected === 'es') {
        this.lang = 'es'
        if (normWords.length >= 3 && !isIncompleteLangFragment && !isGreetingOnly) this.langLocked = true
      } else if (transcriberLangHint) {
        if (transcriberLangHint === 'en' && singleWordEnBlocked) {
          // Mantener español ante palabra corta ambigua mal etiquetada por el transcriptor
        } else {
          this.lang = transcriberLangHint
        }
      }
    } else if (!this.explicitLangLock && !isIncompleteLangFragment) {
      // v1.6.24 (24.3): idioma pegajoso — exige >= 5 palabras reales (excluye nombres de platillos mexicanos) antes de voltear
      const nonDishWords = normWords.filter(
        (w) => !/^(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas|horchata|jamaica|tamarindo|pina|champurrado|chaparrado|flan|cheesecake|super|regular|solo|eso)$/.test(w)
      )
      const wantsEs = spanishFraming && !englishFraming && this.lang === 'en'
      const wantsEn = englishFraming && !spanishFraming && this.lang === 'es'
      if (wantsEs || wantsEn) {
        const explicitSwitchOpener = wantsEn
          ? /^(?:can\s+i|could\s+i|may\s+i|i(?:'d|\s+would)\s+like|let\s+me\s+get|i\s+want|i\s+need|give\s+me|do\s+you\s+(?:guys\s+)?have|are\s+you\s+open)\b/i.test(
              trimmed
            )
          : /^(?:me\s+(?:das?|da|puedes|puede)|quisiera|quiero|dame|deme|buenos\s+d[ií]as|buenas\s+(?:tardes|noches))\b/i.test(
              trimmed
            )
        this.consecutiveNonLockedLangTurns += 1
        if (
          nonDishWords.length >= 5 ||
          (explicitSwitchOpener && nonDishWords.length >= 4) ||
          (this.consecutiveNonLockedLangTurns >= 2 && normWords.length >= 2)
        ) {
          this.lang = wantsEs ? 'es' : 'en'
          this.consecutiveNonLockedLangTurns = 0
        }
      } else if ((spanishFraming && this.lang === 'es') || (englishFraming && this.lang === 'en')) {
        this.consecutiveNonLockedLangTurns = 0
      }
    }
  }

  private syncOrderSubOrderState(opts?: { reopen?: boolean; resetTurnTrackers?: boolean }): void {
    const derived = makeSubOrderState(this.expectedSubOrders, this.activeSubOrder)
    this.expectedSubOrders = derived.expectedSubOrders
    this.activeSubOrder = derived.activeSubOrder
    this.splitOrdersRequested = derived.splitOrdersRequested
    this.activeSplitOrderIndex = derived.activeSplitOrderIndex
    const nextLines =
      this.expectedSubOrders >= 2 ? stampExistingLinesSubOrder1(this.order.lines) : this.order.lines
    this.order = {
      ...this.order,
      ...(opts?.reopen ? { status: 'building' as const } : {}),
      lines: nextLines,
      expectedSubOrders: this.expectedSubOrders,
      activeSubOrder: this.activeSubOrder,
    }
    if (opts?.resetTurnTrackers) {
      this.lastAddedLineId = null
      this.lastAddedAtMs = 0
      this.lastTurnAddedLineIds = new Set()
      this.lastTurnAddedAtMs = 0
    }
  }

  private canAdvanceSubOrder(): boolean {
    return this.splitOrdersRequested && this.activeSubOrder < this.expectedSubOrders
  }

  private advanceSubOrderAndReply(askedTotal: boolean, toolsExecuted: string[]): { reply: string } {
    const completedSubOrder = this.activeSubOrder
    const nextSubOrder = clampSubOrderNum(completedSubOrder + 1, 2)
    this.activeSubOrder = nextSubOrder
    this.syncOrderSubOrderState({ reopen: true, resetTurnTrackers: true })
    toolsExecuted.push(`split_order:order_${completedSubOrder}_done_prompt_${nextSubOrder}`)
    const reply = buildSubOrderTransitionReply({
      order: this.order,
      completedSubOrder,
      nextSubOrder,
      taxRatePct: this.taxRatePct,
      lang: this.lang,
      askedTotal,
      sessionNow: this.getSessionNow(),
    })
    return { reply }
  }

  /**
   * Permite que `services/kore-native/engine/index.ts` (defensa-con-defensa) abra una nueva sub-orden
   * desde fuera sin re-enviar a ventanilla cuando el cliente dice `"otra orden"` / `"give me another order"`.
   */
  public startNextSubOrderFromOutside(text: string): boolean {
    const norm = normalizeKoreText(normalizeAsrOrderPhrases(text))
    const splitEval = applySplitOrderCue(
      {
        expectedSubOrders: this.expectedSubOrders,
        activeSubOrder: this.activeSubOrder,
        splitOrdersRequested: this.splitOrdersRequested,
        activeSplitOrderIndex: this.activeSplitOrderIndex,
      },
      norm,
      this.order.status,
      this.order.lines.length > 0
    )
    if (!splitEval.justOpenedSecondSplitOrder && !splitEval.reopenOrder) return false
    this.expectedSubOrders = splitEval.next.expectedSubOrders
    this.activeSubOrder = splitEval.next.activeSubOrder
    this.syncOrderSubOrderState({ reopen: splitEval.reopenOrder, resetTurnTrackers: splitEval.justOpenedSecondSplitOrder })
    return true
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
    transcriberLangHint?: KoreLang | null,
    turnOpts?: {
      acoustics?: { speechPeakDbFs: number; speechP90DbFs: number; snrHp85Db: number } | null
      turnPcm16?: Buffer | null
      verifiedByHelium?: boolean
      coalescedPrefix?: string
    }
  ): Promise<BrainTurnResult> {
    const t0 = Date.now()
    this.currentTurnAcoustics = turnOpts?.acoustics ?? null
    this.currentTurnPcm16 = turnOpts?.turnPcm16 && turnOpts.turnPcm16.length >= 2_560 ? turnOpts.turnPcm16 : null
    this.currentTurnVerifiedByHelium = Boolean(turnOpts?.verifiedByHelium)
    this.currentTurnCoalescedPrefix = turnOpts?.coalescedPrefix?.trim() || null
    const normalizedInput = normalizeAsrOrderPhrases(rawCustomerText)
    // Fix Orden #1099 + #1180: tras "¿de qué carne?", "de asada" puede llegar como "ensalada" o "viajada" por ASR -> rescatar solo en pending='meat'.
    let customerText =
      this.pending?.kind === 'meat' &&
      /^(?:(?:de|la|y|ah|eh|si|sí)\s*,?\s*)*(?:ensalada|viajada)(?:\s*,?\s*(?:por\s+favor|please))?[.!?]*$/i.test(normalizedInput)
        ? 'de asada'
        : normalizedInput
    const toolsExecuted: string[] = []

    // Fix Orden #883 (v1.5.5): Ignorar en silencio muletillas puras ("Oh", "Ah", "Eh", "Uh", "Um", "Hmm", "Mmm", "Este", "Pues", "A ver")
    // SIN hablar y SIN mutear el micrófono para jamás tapar el pedido que viene enseguida (solo si no hay clip WAV largo sin verificar).
    if (
      BARE_HESITATION_FILLER_RE.test(customerText.trim()) &&
      (!this.currentTurnPcm16 || this.currentTurnVerifiedByHelium || this.currentTurnPcm16.length < 35_200)
    ) {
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
    if (this.lastOutOfStockLoadMs > 0) {
      void this.refreshOutOfStockIfNeeded(false)
    } else {
      await Promise.race([
        this.refreshOutOfStockIfNeeded(false),
        new Promise<void>((resolve) => setTimeout(resolve, 250)),
      ])
    }

    const hasUnverifiedDirectAudio = Boolean(
      this.currentTurnPcm16 && this.currentTurnPcm16.length >= 4_800 && !this.currentTurnVerifiedByHelium
    )
    if (!hasUnverifiedDirectAudio) {
      this.updateLanguageLock(customerText, transcriberLangHint)
    }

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

    let norm = normalizeKoreText(customerText)
    if (
      this.pending?.kind === 'tier' &&
      Array.isArray(this.pending.modifiers) &&
      this.pending.modifiers.some((m) => /^half\s+/i.test(String(m).trim())) &&
      /\b(?:entero|entera|whole|separad[oa]s?|separate|son\s+dos|two\s+(?:separate|whole))\b|\b(?:y|e|and)\s+(?:un[oa]?|otr[oa]|one|another)\s+(?:de\s+|al\s+|con\s+|of\s+|with\s+)?(?:(?:carne\s+)?asada|steak|al\s+pastor|pastor|adobada|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?)\b/i.test(
        customerText
      ) &&
      !/\b(?:mitad|half|50\s*\/\s*50|mixt[oa])\b/i.test(customerText)
    ) {
      this.pending = null
      toolsExecuted.push('guard:cleared_bogus_half_pending_on_dual_correction')
    }
    let customerAskedOunces = /\b(?:oz|onzas?|ounces?|cu[aá]ntas?\s+onzas|how\s+many\s+ounces)\b/i.test(customerText)
    let askedTotal = customerAskedOrderTotal(customerText)
    let precomputedHeliumOutcome: { parsed: LlmBrainJson; lastErrMsg: string } | null = null

    // v1.8.0 (Opción 1 Pura — Cerebro Multimodal de Audio Directo + 100% Reglas Pre-1.7):
    // Cuando entra audio real del micrófono (`currentTurnPcm16`) que aún no fue escuchado por `gemini-helium`,
    // NUNCA pasamos la transcripción sorda de `gemini-transcribe-live-1` ("Gabriel", "Buenas noches", "El queso")
    // al modelo para no anclar/contaminar su oído. Solo permitimos `0 ms` sin `gemini-helium` en respuestas cerradas
    // breves inequívocas ("Regular", "Super", "Mediana", "Grande", "Es todo", "No, gracias", "No, ya") con SNR >= 14 dB.
    // En todo pedido, cambio o turno con ruido: `gemini-helium` escucha el WAV real en 1 SOLA llamada, extrae las palabras
    // humanas reales (`heard_customer_text`) + `actions[]`, y luego dejamos fluir esas palabras limpias por nuestras 6,300
    // líneas de reglas deterministas v1.7 (reutilizando `precomputedHeliumOutcome` en memoria con CERO 2da llamada API!).
    if (hasUnverifiedDirectAudio) {
      const prevCustEntries = this.history.slice(0, -1).filter((h) => h.role === 'customer')
      const prevCustNorm = prevCustEntries.length > 0 ? normalizeKoreText(prevCustEntries[prevCustEntries.length - 1].text) : ''
      const prevLastWord = prevCustNorm ? prevCustNorm.split(/\s+/).filter(Boolean).pop() || '' : ''
      const currFirstWord = norm ? norm.split(/\s+/).filter(Boolean)[0] || '' : ''
      const hasCarryoverLeadWord = prevLastWord.length >= 4 && currFirstWord === prevLastWord
      const snrNow = this.currentTurnAcoustics?.snrHp85Db
      // v1.8.5 (Orden 467): bajar umbral de slot cerrado de 8.5 -> 5.0 dB porque el mic HME en Drive-Thru
      // suele reportar 5–8 dB en respuestas inequívocas ("regular", "no", "es todo"), evitando 2–3.6 s en LLM.
      const isCleanClosedSnr = typeof snrNow !== 'number' || !Number.isFinite(snrNow) || snrNow >= 5.0
      const isCleanPendingMeatSnr = typeof snrNow !== 'number' || !Number.isFinite(snrNow) || snrNow >= 11.5
      const lastKoreTextForClosed = [...this.history].slice(0, -1).reverse().find((h) => h.role === 'kore')?.text || ''
      const isEstoClosingAsr =
        this.order.lines.length >= 1 &&
        !this.pending &&
        /(?:algo\s+m[aá]s|qu[eé]\s+m[aá]s|anything\s+else|what\s+else)/i.test(lastKoreTextForClosed) &&
        /^esto[.!?,\s]*$/i.test(customerText.trim())
      if (isEstoClosingAsr) {
        customerText = 'Es todo.'
        norm = normalizeKoreText(customerText)
      }
      const isCanonicalPendingMeatFastReply =
        this.pending?.kind === 'meat' &&
        isCleanPendingMeatSnr &&
        /^(?:(?:de|al)\s+)?(?:carne\s+asada|asada|pastor|adobada|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)(?:\s*,?\s*(?:por\s+favor|please))?[.!?,\s]*$/i.test(
          customerText.trim()
        )
      const isSafeClosedSlotFastReply =
        !hasCarryoverLeadWord &&
        (isCanonicalPendingMeatFastReply ||
          (isCleanClosedSnr &&
            (isEstoClosingAsr ||
              /^(?:regular|super|mediana|mediano|media|grande|medium|large|ma[ií]z|harina|corn|flour|encima|aparte|on\s+top|on\s+the\s+side|verde|roja|green|red|(?:(?:solamente|solo)\s*,?\s*)?(?:s[ií]\s*,?\s*)?(?:(?:ya\s+)?es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|nada\s+m[aá]s|that'?s\s+(?:it|all)|that(?:'ll|\s+will)\s+be\s+all|nothing\s+else|(?:i'?m\s+)?all\s+set|i'?m\s+good)(?:\s*,?\s*(?:gracias|thank\s+you|thanks))?|(?:ah\s*,?\s*)?no(?:\s*,?\s*(?:(?:gracias|thank\s+you|thanks|est[aá]\s+bien|ya(?:\s*,?\s*ya)*)(?:\s*,?\s*(?:that'?s\s+(?:it|all)|(?:ya\s+)?es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|nada\s+m[aá]s))?|(?:that'?s\s+(?:it|all)|that(?:'ll|\s+will)\s+be\s+all|(?:ya\s+)?es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|nada\s+m[aá]s|nothing\s+else|i'?m\s+(?:good|all\s+set|done)|all\s+set)(?:\s*,?\s*(?:gracias|thank\s+you|thanks))?))?|ya(?:\s*,?\s*ya)+)[.!?,\s]*$/i.test(
                customerText.trim()
              ))))
      if (isSafeClosedSlotFastReply) {
        this.updateLanguageLock(customerText, transcriberLangHint)
        this.history[this.history.length - 1] = { ...this.history[this.history.length - 1], lang: this.lang }
      } else {
        toolsExecuted.push('direct_audio:routed_to_helium_brain')
        precomputedHeliumOutcome = await this.invokeMultimodalBrainLlm(customerText, true)
        if (!precomputedHeliumOutcome.lastErrMsg) {
          const rawHeard = (precomputedHeliumOutcome.parsed.heard_customer_text || '')
            .replace(/^["'«“]+|["'»”]+$/g, '')
            .trim()
          const nonEmptyActions = (precomputedHeliumOutcome.parsed.actions || []).filter((a) => a && a.tool !== 'none')
          if (/^\[NO_SPEECH\]$/i.test(rawHeard) && nonEmptyActions.length === 0) {
            this.history.pop()
            return {
              replyText: '',
              lang: this.lang,
              order: this.order,
              totals: computeKoreTotals(this.order, this.taxRatePct, { applyTacoTuesday: true, now: this.getSessionNow() }),
              toolsExecuted: [...toolsExecuted, 'direct_audio:silent_no_speech'],
              shouldCloseSession: false,
              usedFastPath: false,
              brainMs: Date.now() - t0,
            }
          }
          if (rawHeard && rawHeard.length >= 2 && !/\[NO_SPEECH\]|\[UNINTELLIGIBLE\]/i.test(rawHeard)) {
            const cleanedHeard = normalizeAsrOrderPhrases(rawHeard)
            const repairedHeard =
              this.pending?.kind === 'meat' &&
              /^(?:(?:de|la|y|ah|eh|si|sí)\s*,?\s*)*(?:ensalada|viajada)(?:\s*,?\s*(?:por\s+favor|please))?[.!?]*$/i.test(cleanedHeard)
                ? 'de asada'
                : cleanedHeard
            const prefixForCoalesce = this.currentTurnCoalescedPrefix
            const repairedNorm = normalizeKoreText(repairedHeard)
            const prefixNorm = prefixForCoalesce ? normalizeKoreText(prefixForCoalesce) : ''
            const mergedHeard =
              prefixForCoalesce && prefixNorm && !repairedNorm.startsWith(prefixNorm)
                ? `${prefixForCoalesce} ${repairedHeard}`.replace(/\s{2,}/g, ' ').trim()
                : repairedHeard
            if (normalizeKoreText(mergedHeard) !== norm) {
              this.params.onLog?.(`[Brain DirectAudio] Heard from WAV: "${customerText}" -> "${mergedHeard}"`)
              toolsExecuted.push('direct_audio:updated_transcript')
            }
            customerText = mergedHeard
            this.updateLanguageLock(customerText, precomputedHeliumOutcome.parsed.lang || transcriberLangHint)
            this.history[this.history.length - 1] = {
              ...this.history[this.history.length - 1],
              text: customerText,
              lang: this.lang,
            }
            norm = normalizeKoreText(customerText)
            customerAskedOunces = /\b(?:oz|onzas?|ounces?|cu[aá]ntas?\s+onzas|how\s+many\s+ounces)\b/i.test(customerText)
            askedTotal = customerAskedOrderTotal(customerText)
            if (
              this.pending?.kind === 'tier' &&
              Array.isArray(this.pending.modifiers) &&
              this.pending.modifiers.some((m) => /^half\s+/i.test(String(m).trim())) &&
              /\b(?:entero|entera|whole|separad[oa]s?|separate|son\s+dos|two\s+(?:separate|whole))\b|\b(?:y|e|and)\s+(?:un[oa]?|otr[oa]|one|another)\s+(?:de\s+|al\s+|con\s+|of\s+|with\s+)?(?:(?:carne\s+)?asada|steak|al\s+pastor|pastor|adobada|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?)\b/i.test(
                customerText
              ) &&
              !/\b(?:mitad|half|50\s*\/\s*50|mixt[oa])\b/i.test(customerText)
            ) {
              this.pending = null
              toolsExecuted.push('guard:cleared_bogus_half_pending_on_dual_correction')
            }
          } else {
            this.updateLanguageLock(customerText, precomputedHeliumOutcome.parsed.lang || transcriberLangHint)
          }
        } else {
          this.updateLanguageLock(customerText, transcriberLangHint)
        }
      }
    }

    // v1.7.0 (§D.4, #151 #21, #171 #33/#36): Solicitud explícita de persona/cajera/representante SIEMPRE tiene prioridad absoluta
    // en Turno 1 y a mitad/cierre de orden (jamás confirmar un carrito cuando piden una persona en vivo!).
    if (HUMAN_CASHIER_REQUEST_RE.test(customerText) || EXTRA_HUMAN_ESCALATION_RE.test(customerText)) {
      this.awaitingClosingUpsellReply = false
      this.awaitingSeparateContainersChoice = false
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

    // v1.8.2 (Fix Real Orden #375 `160938` "And my telephone number for points?"):
    // Puntos / Rewards / Loyalty / Número de teléfono para puntos / Cupones / Gift Cards -> jamás decir "could you repeat that?",
    // indicar que se toma directo en la ventanilla y, si ya tiene carrito activo sin aclaración pendiente, confirmar y mandarlo a la ventanilla!
    const isRewardsOrPointsWindowTurn =
      this.order.sessionKind !== 'driver_pickup' &&
      !this.awaitingDriverPickupInfo &&
      /\b(?:(?:my\s+|a\s+|put\s+(?:in\s+)?my\s+|enter\s+my\s+|give\s+(?:you\s+)?my\s+)?(?:tele)?phone\s+number|mi\s+n[uú]mero(?:\s+de\s+tel[eé]fono)?|n[uú]mero\s+(?:de\s+tel[eé]fono\s+)?para\s+(?:mis\s+|los\s+)?(?:puntos|recompensas?|rewards?)|(?:use|using|put\s+in|enter|add|give|get|have|redeem|apply|for|my)\s+(?:my\s+|the\s+)?(?:rewards?|points|loyalty)|(?:usar|poner|meter|canjear|aplicar|dar|tengo|mis|los|para)\s+(?:mis\s+|los\s+)?(?:puntos|recompensas?|rewards?)|\brewards?\s+(?:points|number|account|app|program)\b|\bloyalty\s+(?:points|number|program)\b|\bgift\s*cards?\b|\btarjetas?\s+de\s+regalo\b|\bcupon(?:es)?\b|\bcoupons?\b)/i.test(
        customerText
      ) &&
      !EXTRA_DISH_ONLY_RE.test(customerText) &&
      !ANY_DRINK_LINE_RE.test(norm) &&
      extractCanonicalMeats(customerText).length === 0
    if (isRewardsOrPointsWindowTurn) {
      if (this.order.lines.length > 0 && !this.pending) {
        this.awaitingClosingUpsellReply = false
        this.awaitingSeparateContainersChoice = false
        const confOut = applyKoreTool(
          this.order,
          this.menu,
          'confirm_order',
          {},
          this.buildToolOpts(customerText)
        )
        if (confOut.result.ok) {
          this.order = confOut.state
        } else {
          this.order = { ...this.order, status: 'confirmed', confirmedAtVersion: this.order.version }
        }
        toolsExecuted.push('fast:rewards_points_to_window', 'confirm_order:ok(rewards_to_window)')
        const reply =
          this.lang === 'en'
            ? 'Of course! You can give your phone number or use your rewards right at the window. Thank you so much, please pull forward to the window!'
            : '¡Claro que sí! En la ventanilla le toman su número y le aplican sus puntos. ¡Muchas gracias, pase a la ventanilla por favor!'
        return this.finishTurn(
          reply,
          toolsExecuted,
          true,
          'order_confirmed',
          true,
          t0,
          customerAskedOunces,
          askedTotal
        )
      }
      if (this.order.lines.length === 0 && !this.pending) {
        toolsExecuted.push('fast:rewards_points_empty_cart_info')
        const reply =
          this.lang === 'en'
            ? 'Of course! You can give your phone number or use your rewards right at the window. What can I get started for you today?'
            : '¡Claro que sí! En la ventanilla le toman su número o sus puntos al pagar. ¿Qué le gustaría ordenar hoy?'
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }

    const explicitRestartOrderTurn =
      (this.order.lines.length > 0 || Boolean(this.pending)) &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      /\b(?:empiezo(?:\s+(?:de\s+nuevo|otra\s+vez))?|empezamos(?:\s+(?:de\s+nuevo|otra\s+vez))?|empezar\s+(?:de\s+nuevo|otra\s+vez|desde\s+el\s+principio)|borra\s+todo|(?:let'?s\s+)?start\s+(?:all\s+)?over|restart\s+(?:my|the)\s+order|scratch\s+(?:all\s+that|everything))\b/i.test(
        customerText
      )
    if (explicitRestartOrderTurn) {
      this.order = { ...this.order, lines: [], status: 'building' }
      this.pending = null
      this.sessionMeatTierByFamily.clear()
      this.awaitingClosingUpsellReply = false
      this.hadCorrectionOrEditInSession = true
      toolsExecuted.push('clear_order:ok')
      const strippedRestart = customerText
        .replace(
          /\b(?:no|ah|oh|espere|espera|wait|sorry|disculpe|perd[oó]n|mejor|empiezo|empezamos|empezar|de\s+nuevo|otra\s+vez|desde\s+el\s+principio|borra\s+todo|let'?s|start|all|over|restart|my|the|order|scratch|that|everything|please|por\s+favor)\b/gi,
          ' '
        )
        .replace(/[^a-zA-ZáéíóúñÁÉÍÓÚÑ0-9]+/g, ' ')
        .trim()
      if (strippedRestart.length < 3) {
        const reply =
          this.lang === 'en'
            ? "Sure, let's start fresh! What would you like to order?"
            : 'Claro, empezamos de nuevo. ¿Qué le gustaría ordenar?'
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      if (precomputedHeliumOutcome?.parsed?.actions) {
        precomputedHeliumOutcome.parsed.actions = precomputedHeliumOutcome.parsed.actions.filter(
          (a) => a && a.tool !== 'clear_order' && a.tool !== 'remove_item' && a.tool !== 'cancel_order'
        )
      }
    }

    if (
      precomputedHeliumOutcome &&
      !precomputedHeliumOutcome.lastErrMsg &&
      (precomputedHeliumOutcome.parsed.actions || []).some((a) => a && a.tool === 'clear_order')
    ) {
      const llmClear = await this.runStructuredLlmBrain(
        customerText,
        askedTotal,
        toolsExecuted,
        '',
        '',
        precomputedHeliumOutcome
      )
      return this.finishTurn(
        llmClear.reply,
        toolsExecuted,
        llmClear.shouldClose,
        llmClear.closeReason,
        false,
        t0,
        customerAskedOunces,
        askedTotal,
        llmClear.clipKey,
        llmClear.shouldHandoffToCashier
          ? { shouldHandoffToCashier: true, handoffReason: llmClear.handoffReason || 'consecutive_confusion' }
          : undefined
      )
    }

    // v1.7.0 (§D.1 + Module C): Bloqueo determinista de alucinaciones cortas cruzadas de idioma (p. ej. "un café" tras cierre en inglés o script ajeno)
    const priorKoreTurnTop = [...this.history].slice(0, -1).reverse().find((h) => h.role === 'kore')?.text || ''
    const afterClosingPromptTop =
      /(?:ser[ií]a\s+todo|algo\s+m[aá]s|alguna\s+bebida\s+o\s+postre|is\s+that\s+(?:everything|all)|anything\s+else|drink\s+or\s+dessert)\s*\?$/i.test(
        priorKoreTurnTop.trim()
      )
    if (this.lang === 'en' && this.langLocked && afterClosingPromptTop && /^(?:un|el)\s+caf[eé][.!?]*$/i.test(norm)) {
      toolsExecuted.push('guard:clarify_cross_ear_closing_coffee')
      return this.finishTurn(
        "Sorry, did you say that's all, or would you like to add a coffee?",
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
      isSuspiciousCrossLangShortHallucination({
        transcript: customerText,
        sessionLang: this.lang,
        langLocked: this.langLocked,
        afterClosingPrompt: afterClosingPromptTop,
      })
    ) {
      toolsExecuted.push('guard:blocked_cross_lang_short_hallucination')
      if (this.canAskPullCloserForTurn()) {
        const pullMsg = this.lang === 'en' ? PULL_CLOSER_SCREEN_EN : PULL_CLOSER_SCREEN_ES
        const pullClip = this.lang === 'en' ? 'repeat_pull_screen_en' : 'repeat_pull_screen_es'
        return this.finishTurn(pullMsg, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal, pullClip)
      }
      const repMsg = this.lang === 'en' ? REPEAT_NOISE_REPLY_EN : REPEAT_NOISE_REPLY_ES
      return this.finishTurn(repMsg, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    const priorKoreBeforeSplit = [...this.history].reverse().find((h) => h.role === 'kore')?.text || ''
    const isAwaitingSeparateContainers =
      this.awaitingSeparateContainersChoice ||
      /separate containers on one check|platos separados en la misma cuenta/i.test(priorKoreBeforeSplit)
    if (isAwaitingSeparateContainers && this.order.lines.length >= 1) {
      const wantsSeparateContainers =
        /\b(?:separate\s+(?:containers?|plates?|boxes?|bags?)|containers?|plates?|boxes?|bags?|platos?\s+separados?|envases?\s+separados?|cajas?\s+separadas?|bolsas?\s+separadas?|one\s+check|same\s+check|single\s+check|misma\s+cuenta|una\s+(?:sola\s+)?cuenta|un\s+solo\s+pago|together|junt[oa]s?)\b/i.test(
          customerText
        ) &&
        !/\b(?:two\s+(?:separate\s+)?(?:checks?|orders?)|separate\s+checks?|pay\s+separate(?:ly)?|paid\s+separate(?:ly)?|dos\s+cuentas?|cuentas?\s+separadas?|pagar\s+(?:por\s+)?separado|pagados?\s+(?:por\s+)?separado)\b/i.test(
          customerText
        )
      const wantsTwoSeparateChecks =
        !wantsSeparateContainers &&
        /\b(?:two\s+(?:separate\s+)?(?:checks?|orders?)|separate\s+(?:checks?|orders?)|pay\s+separate(?:ly)?|paid\s+(?:as\s+two|separate(?:ly)?)|dos\s+(?:cuentas?|[oó]rdenes)|cuentas?\s+separadas?|[oó]rdenes\s+separadas?|pagar\s+(?:por\s+)?separado|pagados?\s+(?:por\s+)?separado)\b/i.test(
          customerText
        )
      if (wantsSeparateContainers) {
        this.awaitingSeparateContainersChoice = false
        const targetMultiLine =
          [...this.order.lines].reverse().find((l) => l.quantity >= 2 && !ANY_DRINK_LINE_RE.test(l.name)) ||
          this.order.lines[this.order.lines.length - 1]
        const updOut = applyKoreTool(
          this.order,
          this.menu,
          'update_item',
          { line_id: targetMultiLine.lineId, notes: appendNoteUnique(targetMultiLine.notes, 'Empacar por separado (1/1)') },
          this.buildToolOpts(customerText)
        )
        if (updOut.result.ok) {
          this.order = updOut.state
        }
        toolsExecuted.push(`update_item:separate_containers(${targetMultiLine.lineId})`)
        const reply =
          this.lang === 'en'
            ? `${this.nextAck('en')}, packed in separate containers on one check. ${this.nextTailPrompt()}`
            : `${this.nextAck('es')}, empacados por separado en la misma cuenta. ${this.nextTailPrompt()}`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      if (wantsTwoSeparateChecks) {
        this.awaitingSeparateContainersChoice = false
        this.expectedSubOrders = 2
        this.activeSubOrder = 2
        this.syncOrderSubOrderState({ reopen: this.order.status === 'confirmed', resetTurnTrackers: true })
        toolsExecuted.push('split_order:open_2')
        const reply = buildNextSubOrderPromptReply(2, this.lang)
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      this.awaitingSeparateContainersChoice = false
    }

    // v1.6.56 (regla del dueño): respuesta justo después de la oferta final de bebida/postre ("¿Alguna bebida o postre para acompañar su orden?")
    if (this.awaitingClosingUpsellReply) {
      this.awaitingClosingUpsellReply = false
      if (/^(?:s[ií]|si|yes|yeah|yep|yup|claro|sure|por\s+favor|please)[.!?,\s]*$/i.test(customerText.trim())) {
        const isDessertLine = (l: KoreOrderState['lines'][number]) =>
          /^desserts?$/i.test(String(l.category || '').trim()) || /\b(?:flan|cheesecake)\b/i.test(l.name)
        const hasDrink = this.order.lines.some((l) => ANY_DRINK_LINE_RE.test(l.name))
        const hasDessert = this.order.lines.some(isDessertLine)
        const hasAvailableDessert =
          !this.checkOutOfStockViolation('Flan') || !this.checkOutOfStockViolation('Cheesecake')
        const prevKoreClosing = [...this.history].reverse().find((h) => h.role === 'kore')?.text || ''
        const offeredOnlyDessert =
          /\b(?:dessert|postre)\b/i.test(prevKoreClosing) && !/\b(?:drink|bebida)\b/i.test(prevKoreClosing)
        const offeredOnlyDrink =
          /\b(?:drink|bebida)\b/i.test(prevKoreClosing) && !/\b(?:dessert|postre)\b/i.test(prevKoreClosing)
        toolsExecuted.push('closing:upsell_yes_clarify')
        if ((offeredOnlyDessert || (hasDrink && !hasDessert)) && hasAvailableDessert) {
          const askDessert =
            this.lang === 'en'
              ? 'Sure, we have flan or cheesecake. Which would you like?'
              : 'Claro, tenemos flan o cheesecake. ¿Cuál le gustaría?'
          const clipKey = this.lang === 'en' ? 'ask_which_dessert_en' : 'ask_which_dessert_es'
          return this.finishTurn(askDessert, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal, clipKey)
        }
        if (offeredOnlyDrink || (hasDessert && !hasDrink) || !hasAvailableDessert) {
          const askDrink =
            this.lang === 'en'
              ? 'Sure, what drink would you like? We have aguas frescas and fountain sodas.'
              : 'Claro, ¿qué bebida le gustaría? Tenemos aguas frescas y refrescos de fuente.'
          return this.finishTurn(askDrink, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
        const askWhich =
          this.lang === 'en'
            ? 'Sure, what drink or dessert would you like? We have flan or cheesecake.'
            : 'Claro, ¿qué bebida o postre le gustaría? De postre tenemos flan o cheesecake.'
        const clipKey = this.lang === 'en' ? 'ask_which_both_en' : 'ask_which_both_es'
        return this.finishTurn(askWhich, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal, clipKey)
      }
      if (
        this.order.lines.length > 0 &&
        !this.pending &&
        (BARE_NO_DRINK_REPLY_RE.test(customerText) ||
          DONE_PHRASE_RE.test(customerText) ||
          THANKS_ONLY_RE.test(customerText) ||
          /^(?:no|nope|nah|nel|nada|no\s+gracias|no\s+thanks|no\s+thank\s+you|es\s+todo|that'?s\s+(?:it|all)|(?:no\s+)?(?:ya(?:\s+ya)*|ya\s+est[aá]|ya\s+estuvo|as[ií]\s+est[aá]\s+bien|est[aá]\s+bien))[.!?,\s]*$/i.test(
            norm
          ))
      ) {
        const conf = applyKoreTool(this.order, this.menu, 'confirm_order', {}, this.buildToolOpts(customerText))
        this.order = conf.state
        const cRes = conf.result as Record<string, unknown>
        toolsExecuted.push(`confirm_order:${cRes.ok === true ? 'ok(after_closing_upsell_no)' : String(cRes.error_code || 'err')}`)
        if (cRes.ok === true && this.order.status === 'confirmed') {
          return this.finishTurn(
            this.buildConsolidatedConfirmScript(askedTotal),
            toolsExecuted,
            true,
            'order_confirmed',
            true,
            t0,
            customerAskedOunces,
            askedTotal
          )
        }
      }
      // v1.7.5 (Fix #7 — 142941 "una baja" & 144752 "206."): si tras ofrecer bebida/postre entra un dígito suelto o 1-3 palabras
      // fuera de menú sin verbo de edición/pregunta, re-preguntar con naturalidad 1 vez en vez de repetir "Got it, 206" o inventar "botella de agua".
      const upsellTurnWords = norm.split(/\s+/).filter(Boolean)
      const isBareNumberAfterUpsell = /^\s*\d{1,5}[.!?,\s]*$/.test(customerText)
      const mentionsKnownUpsellOrEditDomain =
        CUSTOMER_QUESTION_RE.test(customerText) ||
        /\b(?:otra\s+orden|segunda\s+orden|second\s+order|next\s+order|separate\s+order|tacos?|burritos?|burros?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|huevos?|eggs?|flans?|flanes|cheesecakes?|postres?|desserts?|horchatas?|jamaicas?|hibiscus|tamarindos?|pi[ñn]as?|pineapple|aguas?|waters?|botellas?|bottles?|vasos?|cups?|champurrados?|caf[eé]s?|coffees?|olla|cocas?|cokes?|diet|zero|pepsis?|sprites?|fantas?|jarritos?|sidral|sangrias?|lemonades?|limonadas?|teas?|bebidas?|drinks?|sodas?|refrescos?|asada|steak|pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo|milanesa|cubana|veggie|arroz|rice|frijol(?:es|itos)?|beans?|queso|cheese|crema|guac(?:amole)?|salsas?|cebollas?|onions?|cilantro|chiles?|jalape[ñn]os?|limon(?:es)?|limes?|tortillas?|hielo|ice|extra|aparte|side|agrega\w*|add|cambia\w*|change|switch|quita\w*|remove|cancel\w*|espera|wait|hold\s+on|momento|segundo|cajera|cashier|person|persona|total|cu[aá]nto|how\s+much)\b/i.test(
          customerText
        )
      if (
        !this.pending &&
        this.closingUpsellClarifyRetries < 1 &&
        (isBareNumberAfterUpsell || (upsellTurnWords.length >= 1 && upsellTurnWords.length <= 3 && !mentionsKnownUpsellOrEditDomain))
      ) {
        this.closingUpsellClarifyRetries += 1
        this.awaitingClosingUpsellReply = true
        const prevKoreUpsell = [...this.history].reverse().find((h) => h.role === 'kore')?.text || ''
        const onlyDessert =
          /\b(?:dessert|postre)\b/i.test(prevKoreUpsell) && !/\b(?:drink|bebida)\b/i.test(prevKoreUpsell)
        const onlyDrink =
          /\b(?:drink|bebida)\b/i.test(prevKoreUpsell) && !/\b(?:dessert|postre)\b/i.test(prevKoreUpsell)
        toolsExecuted.push('closing:upsell_unrecognized_clarify')
        const clarifyUpsell = onlyDessert
          ? this.lang === 'en'
            ? "Sorry, I didn't catch that — would you like any dessert, or is that everything?"
            : 'Disculpe, no le escuché bien — ¿gustaba algún postre o ya sería todo?'
          : onlyDrink
            ? this.lang === 'en'
              ? "Sorry, I didn't catch that — would you like a drink, or is that everything?"
              : 'Disculpe, no le escuché bien — ¿gustaba alguna bebida o ya sería todo?'
            : this.lang === 'en'
              ? "Sorry, I didn't catch that — would you like a drink or dessert, or is that everything?"
              : 'Disculpe, no le escuché bien — ¿gustaba alguna bebida o postre, o ya sería todo?'
        return this.finishTurn(clarifyUpsell, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }

    // v1.7.2 (b3ce4664): Si el nuevo cliente avisa que el auto anterior se fue ("those people left" / "new person"),
    // limpiar el carrito abandonado de inmediato en vez de mezclar órdenes de dos carros distintos.
    const ABANDONED_PREVIOUS_CAR_RE =
      /\b(?:those\s+people\s+(?:just\s+)?left|the\s+(?:people|person|car|customer|guy|lady)\s+(?:in\s+front|ahead|before)\s+(?:just\s+)?left|the\s+(?:previous|other|last)\s+(?:car|people|person|customer|guy|lady)\s+(?:just\s+)?left|they\s+(?:just\s+)?left|they\s+drove\s+(?:off|away)|i'?m\s+(?:a|the)\s+new\s+(?:person|car|customer)|on\s+the\s+new\s+person|different\s+(?:car|person|customer)|el\s+(?:carro|auto|cliente|se[ñn]or)\s+(?:de\s+adelante|anterior)\s+se\s+fue|la\s+(?:persona|se[ñn]ora)\s+(?:de\s+adelante|anterior)\s+se\s+fue|esos?\s+(?:ya\s+)?se\s+fueron|se\s+fueron\s+los\s+(?:anteriores|de\s+adelante)|ya\s+se\s+fueron|soy\s+(?:un|una|el|la)\s+(?:nuev[oa]|otr[oa])\s+(?:carro|cliente|persona))\b/i
    const MENTIONS_FOOD_IN_LEFT_RE =
      /\b(?:salsa|onion|cebolla|cheese|queso|cream|crema|cilantro|guac|beans|frijol|rice|arroz|drink|bebida|tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?)\b/i
    if (
      this.order.status !== 'confirmed' &&
      this.order.status !== 'cancelled' &&
      this.order.lines.length > 0 &&
      ABANDONED_PREVIOUS_CAR_RE.test(customerText) &&
      !MENTIONS_FOOD_IN_LEFT_RE.test(customerText)
    ) {
      const nextLang: KoreLang =
        /\b(?:se\s+fue|se\s+fueron|soy|anterior|adelante|carro|cliente)\b/i.test(customerText) ? 'es' : 'en'
      this.clearAbandonedCartForNextCar(nextLang)
      toolsExecuted.push('reset_order:previous_car_left')
      const resetReply =
        nextLang === 'en'
          ? 'No problem, I cleared that previous order. What can I get started for you?'
          : 'Sin problema, ya limpié esa orden anterior. ¿Qué le gustaría ordenar hoy?'
      return this.finishTurn(resetReply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // v1.7.2 (6ff09450): ruido ASR suelto "drive-thru" sin pregunta ni verbo de pedido -> pedir repetir cortesmente
    if (
      !/[?¿]/.test(customerText) &&
      /^(?:(?:uh|um|oh|eh)\s+)?drive\s*-?\s*thru[.!?,\s]*$/i.test(norm)
    ) {
      toolsExecuted.push('guard:bare_drive_thru_noise')
      const repeatReply =
        this.order.lines.length > 0
          ? this.lang === 'en'
            ? "Sorry, I didn't catch that. Anything else for your order?"
            : 'Disculpe, no alcancé a entenderle. ¿Algo más para su orden?'
          : this.lang === 'en'
            ? "Sorry, I didn't catch that. What can I get started for you?"
            : 'Disculpe, no alcancé a entenderle. ¿Qué le gustaría ordenar hoy?'
      return this.finishTurn(repeatReply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // v1.6.50 (#826 / b17aac0a + d1861063): Queja pura de platillo/bebida equivocado ("No, that's not what I asked for.",
    // "No, not that.", "Eso no pedí.", "No, era eso.") -> remover inmediatamente la última línea recién agregada y limpiar pending en 0 ms.
    // Ancla estricta de fin ($) para NO interceptar frases compuestas ("No, I asked for a medium Coke Zero").
    // Solo dispara en orden abierta (!confirmed/!cancelled) y sin pending ajeno (solo permite none o coffee_condiments).
    const PURE_WRONG_ITEM_COMPLAINT_RE =
      /^[¿¡.,!?\s]*(?:(?:no|nope|nah|hey|wait|sorry|perd[oó]n|disculpe|oye|oiga|este)\s*,?\s*)*(?:that(?:'s|\s+is)\s+not\s+what\s+i\s+(?:asked\s+for|ordered|wanted)|i\s+didn'?t\s+(?:ask\s+for|order)\s+that|wrong\s+(?:item|drink|order|thing)|you\s+got\s+(?:that|it)\s+wrong|no\s*,?\s*not\s+that|not\s+that|eso\s+no\s+(?:es\s+lo\s+que\s+)?ped[ií]|no\s+ped[ií]\s+eso|yo\s+no\s+ped[ií]\s+eso|no\s*,?\s*era\s+eso|se\s+equivoc[oó]|no\s+es\s+lo\s+que\s+(?:ped[ií]|quer[ií]a))(?:\s*,?\s*(?:at\s+all|please|por\s+favor|sorry|perd[oó]n))?[.!?]*$/i
    if (
      this.order.status !== 'confirmed' &&
      this.order.status !== 'cancelled' &&
      (!this.pending || this.pending.kind === 'coffee_condiments') &&
      this.order.lines.length > 0 &&
      PURE_WRONG_ITEM_COMPLAINT_RE.test(customerText.trim())
    ) {
      const nowMs = Date.now()
      const candidateLineId =
        this.lastTurnAddedLineIds.size >= 2
          ? null
          : this.lastTurnAddedLineIds.size === 1 && nowMs - this.lastTurnAddedAtMs <= 25_000
            ? Array.from(this.lastTurnAddedLineIds).find((id) => this.order.lines.some((l) => l.lineId === id)) || null
            : this.lastAddedLineId &&
                this.lastAddedAtMs > 0 &&
                nowMs - this.lastAddedAtMs <= 30_000 &&
                this.order.lines.some((l) => l.lineId === this.lastAddedLineId)
              ? this.lastAddedLineId
              : null
      if (candidateLineId) {
        const targetLine = this.order.lines.find((l) => l.lineId === candidateLineId)!
        const remOut = applyKoreTool(
          this.order,
          this.menu,
          'remove_item',
          { line_id: candidateLineId },
          this.buildToolOpts(customerText)
        )
        if (remOut.result.ok) {
          this.order = remOut.state
          this.pending = null
          this.lastAddedLineId = null
          this.lastTurnAddedLineIds.delete(candidateLineId)
          this.hadCorrectionOrEditInSession = true
          this.sessionErrorOrCorrectionCount += 1
          toolsExecuted.push(`remove_item:wrong_item_complaint(${candidateLineId})`)
          const rawRemovedReadback = formatKoreSpokenOrderReadback(
            { ...this.order, lines: [{ ...targetLine, modifiers: [], notes: '' }] },
            { lang: this.lang, includeTotal: false }
          )
            .itemsReadback.replace(/\s*(?:de\s+)?(?:16|20|22|32|96)\s*(?:oz\.?|onzas?)\b/gi, '')
            .replace(/\s*\((?:cortes[ií]a|courtesy)\)/gi, '')
            .replace(/\s{2,}/g, ' ')
            .trim()
          const isPluralRemoved = targetLine.quantity > 1
          const removedCore = isPluralRemoved
            ? rawRemovedReadback
            : rawRemovedReadback.replace(/^(?:1|un[ao]?)\s+/i, '').trim()
          const removedCoreNorm = normalizeKoreText(removedCore)
          const isDrinkRemoved =
            /drink|bev/i.test(String(targetLine.category || '')) || ANY_DRINK_LINE_RE.test(normalizeKoreText(targetLine.name))
          const isFemEs = isPluralRemoved
            ? /^\d+\s+(?:super\s+)?(?:quesadillas?|mulitas?|tortas?|cajas?|botell(?:a|ita)s?|charolas?|porcion(?:es)?|aguas?|horchatas?|jamaicas?|cocas?|sprites?|fantas?|limonadas?|lemonades?|sodas?|bebidas?|ensaladas?|ordenes?|salsas?)\b/i.test(
                removedCoreNorm
              )
            : !/^(?:agua|vaso|taco|burrito|super\s+burrito|sope|plato|tamarindo|cafe|champurrado|refresco|jugo|iced\s*tea|te|huevo)\b/i.test(
                removedCoreNorm
              ) &&
              (/^(?:super\s+)?(?:quesadilla|mulita|torta|horchata|jamaica|coca|sprite|fanta|limonada|lemonade|soda|botellita|porcion|orden|caja|charola|ensalada|salsa|cebolla|crema|lechuga)\b/i.test(
                removedCoreNorm
              ) ||
                isSpanishFeminineDish(removedCore) ||
                (isDrinkRemoved && isSpanishFeminineDrink(removedCore)))
          const esArt = isPluralRemoved ? (isFemEs ? 'las' : 'los') : isFemEs ? 'la' : 'el'
          const spokenRemoved =
            this.lang === 'en'
              ? removedCore || localizeDishNameEn(targetLine.name)
              : `${esArt} ${removedCore || targetLine.name.toLowerCase()}`
          const reply =
            this.lang === 'en'
              ? `Sorry about that, I removed the ${spokenRemoved}. What did you want instead?`
              : `Disculpe, ya quité ${spokenRemoved}. ¿Qué le gustaría en su lugar?`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
    }

    // v1.6.50 (#879 / cbc229d1): Verificación pura 0 ms ("¿Me agarró el super burrito de asada?", "Me me agarró el Super Burrito de asada.",
    // "Did you get my super asada burrito?") cuando el ítem SÍ está en carrito y NO hay verbo de cambio/remoción/agregado.
    // JAMÁS intercepta #826 ("Hola, este agarró la Coke Zero." sin "me" o cuando no está en carrito).
    if (!this.pending && this.order.lines.length > 0 && this.order.status !== 'cancelled') {
      const verifyCleaned = customerText
        .trim()
        .replace(/\b(me|did|you|el|la|my|the)\s+\1\b/gi, '$1')
        .replace(/\b(me|did|you|el|la|my|the)\s+\1\b/gi, '$1')
        .replace(/\s{2,}/g, ' ')
      const VERIFY_ITEM_IN_CART_RE =
        /^[¿¡.,!?\s]*(?:(?:hola|hey|wait|oye|oiga|este|uh|um|disculpe|perd[oó]n|sorry|excuse\s+me)\s*,?\s*)*(?:me\s+(?:agarr[oó]|anot[oó]|puso|agreg[oó]|apunt[oó])|(?:s[ií]\s+)?(?:me\s+)?agarraste|did\s+you\s+(?:get|put|add|ring\s+up)|do\s+you\s+have)\s+(?:(?:el|la|los|las|un|una|mi|mis|my|the|a|an)\s+)?(.+?)(?:\s*,?\s*(?:por\s+favor|please|verdad|right|there|on\s+(?:there|my\s+order|the\s+order)|en\s+la\s+orden|anotad[oa]))?[.!?]*$/i
      const VERIFY_EXCLUDED_ACTION_RE =
        /\b(?:cambi\w*|haz\w*|make|change|switch|turn|convert\w*|sin|con|with|without|quitar|quita\w*|remove|add|agregar|agrega\w*|pon(?:me|le)?|mejor|instead|y\s+otr[oa]|and\s+a|also|tambi[eé]n|adem[aá]s|en\s+vez|en\s+lugar|ser\s+regular|ser\s+super)\b|\b(?:y|and|plus)\s+(?:el|la|los|las|un[ao]?|mi|mis|the|my|a|an|\d+)\b/i
      const verifyMatch = VERIFY_ITEM_IN_CART_RE.exec(verifyCleaned)
      if (verifyMatch && !VERIFY_EXCLUDED_ACTION_RE.test(verifyCleaned)) {
        const verifyNorm = normalizeKoreText(verifyMatch[1].replace(/[.,!?]+$/g, '').trim())
        const famHit = /\b(burritos?|quesadillas?|mulitas?|tortas?|tacos?|sopes?|platos?|nachos?)\b/i.exec(verifyNorm)
        const verifyMeats = extractCanonicalMeats(verifyNorm)
        const askedSuper = /\b(?:super|supreme)\b/i.test(verifyNorm)
        const askedRegular = /\b(?:regular|normal|sencill[oa])\b/i.test(verifyNorm)
        const askedTier: 'super' | 'regular' | null = askedSuper !== askedRegular ? (askedSuper ? 'super' : 'regular') : null
        let matchedLine: KoreOrderState['lines'][number] | undefined
        if (famHit) {
          const famKey = famHit[1].toLowerCase().replace(/s$/, '')
          const famMatches = this.order.lines.filter((l) => {
            const ln = normalizeKoreText(l.name)
            if (!ln.includes(famKey)) return false
            if (verifyMeats.length > 0 && !verifyMeats.every((m) => ln.includes(normalizeKoreText(m)))) return false
            return true
          })
          if (famMatches.length === 1) {
            matchedLine = famMatches[0]
          } else if (famMatches.length > 1 && askedTier) {
            const tierMatches = famMatches.filter((l) => /\bsuper\b/i.test(l.name) === (askedTier === 'super'))
            if (tierMatches.length === 1) matchedLine = tierMatches[0]
          }
        } else {
          const verifyStop = new Set(['el', 'la', 'los', 'las', 'un', 'una', 'de', 'del', 'the', 'my', 'a', 'an', 'medium', 'large', 'mediana', 'grande'])
          const verifyTokens = verifyNorm.split(/\s+/).filter((w) => w.length >= 3 && !verifyStop.has(w))
          if (verifyTokens.length > 0) {
            const tokenMatches = this.order.lines.filter((l) => {
              const ln = normalizeKoreText(stripDrinkSizeWords(l.name))
              return verifyTokens.every((tok) => ln.includes(tok))
            })
            if (tokenMatches.length === 1) matchedLine = tokenMatches[0]
          }
        }
        if (matchedLine) {
          const spokenVerifyRaw = formatKoreSpokenOrderReadback(
            { ...this.order, lines: [{ ...matchedLine, modifiers: [], notes: '' }] },
            { lang: this.lang, includeTotal: false }
          )
            .itemsReadback.replace(/\s*(?:de\s+)?(?:16|20|22|32|96)\s*(?:oz\.?|onzas?)\b/gi, '')
            .replace(/\s*\((?:cortes[ií]a|courtesy)\)/gi, '')
            .replace(/\s{2,}/g, ' ')
            .trim()
          const spokenVerifyEs = spokenVerifyRaw.replace(/^1\s+/i, 'un ')
          const spokenNormEs = normalizeKoreText(spokenVerifyEs.replace(/^(?:un[ao]?|\d+)\s+/i, ''))
          const isFemVerify = /^(?:super\s+)?(?:quesadillas?|mulitas?|tortas?|cajas?|botell(?:a|ita)s?|horchatas?|jamaicas?|cocas?|sprites?|fantas?|limonadas?|lemonades?|sodas?|aguas\b)/i.test(
            spokenNormEs
          )
          const anotadoWord =
            matchedLine.quantity > 1
              ? isFemVerify
                ? 'anotadas'
                : 'anotados'
              : isFemVerify
                ? 'anotada'
                : 'anotado'
          const lineIsSuper = /\bsuper\b/i.test(matchedLine.name)
          const tierCheckApplies = askedTier !== null && /^(?:super\s+)?(?:burrito|quesadilla|mulita)\b/i.test(matchedLine.name) && !this.isMeatlessMenuItem(matchedLine.name)
          const tierDisagrees = tierCheckApplies && lineIsSuper !== (askedTier === 'super')
          toolsExecuted.push(`fast_path:verify_item_in_cart(${matchedLine.lineId})`)
          const reply = tierDisagrees
            ? this.lang === 'en'
              ? `Right now I have ${spokenVerifyRaw}. Would you like it ${askedTier} instead?`
              : `Lo tengo como ${spokenVerifyEs}. ¿Lo prefiere ${askedTier}?`
            : this.lang === 'en'
              ? `Yes, I have ${spokenVerifyRaw} on your order. Anything else?`
              : `Sí, tengo ${spokenVerifyEs} ${anotadoWord}. ¿Algo más?`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
    }

    // P1-1 (#96): "in separate containers" / "en platos separados" directo sobre línea multi-cantidad -> nota Empacar por separado (1/1) sin abrir Orden #2
    if (
      !this.pending &&
      this.expectedSubOrders === 1 &&
      this.order.lines.length >= 1 &&
      !EXTRA_DISH_ONLY_RE.test(customerText) &&
      !ANY_DRINK_LINE_RE.test(norm) &&
      /^(?:(?:no|yes|yeah|si|s[ií]|uh|um|please|por\s+favor|put\s+them|make\s+them|in|en|con)\s*[,!.?]*\s*)*(?:separate\s+(?:containers?|plates?|boxes?)|two\s+separate\s+(?:containers?|plates?|boxes?)|platos?\s+separados?|envases?\s+separados?|cajas?\s+separadas?|empacad[oa]s?\s+por\s+separado)(?:\s*[,!]?\s*(?:on\s+one\s+check|en\s+la\s+misma\s+cuenta|please|por\s+favor|yeah|yes))*[.!?]*$/i.test(
        customerText.trim()
      )
    ) {
      const targetMultiLine = [...this.order.lines].reverse().find((l) => l.quantity >= 2 && !ANY_DRINK_LINE_RE.test(l.name))
      if (targetMultiLine) {
        const updOut = applyKoreTool(
          this.order,
          this.menu,
          'update_item',
          { line_id: targetMultiLine.lineId, notes: appendNoteUnique(targetMultiLine.notes, 'Empacar por separado (1/1)') },
          this.buildToolOpts(customerText)
        )
        if (updOut.result.ok) {
          this.order = updOut.state
        }
        toolsExecuted.push(`update_item:separate_containers(${targetMultiLine.lineId})`)
        const reply =
          this.lang === 'en'
            ? `${this.nextAck('en')}, packed in separate containers on one check. ${this.nextTailPrompt()}`
            : `${this.nextAck('es')}, empacados por separado en la misma cuenta. ${this.nextTailPrompt()}`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }

    // P1-1 (#96): bare "separate orders" / "No, separate orders" / "órdenes separadas" / "por separado" justo tras 1 línea con qty >= 2 (0 ítems en Orden 2)
    // -> aclarar envases separados en la misma cuenta vs dos cuentas separadas antes de abrir Sub-Orden #2.
    if (
      !this.pending &&
      this.expectedSubOrders === 1 &&
      getSubOrderLines(this.order, 2).length === 0 &&
      this.order.lines.length === 1 &&
      this.order.lines[0].quantity >= 2 &&
      !EXTRA_DISH_ONLY_RE.test(customerText) &&
      !ANY_DRINK_LINE_RE.test(norm) &&
      /^(?:(?:no|uh|um|eh|ah|oh|wait|sorry|actually|disculp[ae]|perd[oó]n|mejor|make\s+(?:them|it)|put\s+(?:them|it)|hazlos?|ponlos?|en|in|as)\s*[,!.?]*\s*)*(?:separate\s+orders?|[oó]rdenes\s+separadas|pedidos\s+separados|por\s+separado)(?:\s*[,!]?\s*(?:please|por\s+favor|gracias|thanks))*[.!?]*$/i.test(
        customerText.trim()
      )
    ) {
      this.awaitingSeparateContainersChoice = true
      toolsExecuted.push('clarify:separate_containers_vs_checks')
      const reply =
        this.lang === 'en'
          ? 'Would you like them packed in separate containers on one check, or paid as two separate orders?'
          : '¿Los prefiere en platos separados en la misma cuenta, o pagados en dos cuentas separadas?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // Seguimiento determinista de órdenes separadas (1..4, #1162/#1165, sin contaminar line.notes)
    const splitEval = applySplitOrderCue(
      {
        expectedSubOrders: this.expectedSubOrders,
        activeSubOrder: this.activeSubOrder,
        splitOrdersRequested: this.splitOrdersRequested,
        activeSplitOrderIndex: this.activeSplitOrderIndex,
      },
      norm,
      this.order.status,
      this.order.lines.length > 0
    )
    const justOpenedSecondSplitOrder = splitEval.justOpenedSecondSplitOrder
    const splitChanged =
      splitEval.next.expectedSubOrders !== this.expectedSubOrders ||
      splitEval.next.activeSubOrder !== this.activeSubOrder ||
      splitEval.reopenOrder
    this.expectedSubOrders = splitEval.next.expectedSubOrders
    this.activeSubOrder = splitEval.next.activeSubOrder
    if (splitChanged) {
      this.syncOrderSubOrderState({
        reopen: splitEval.reopenOrder,
        resetTurnTrackers: justOpenedSecondSplitOrder,
      })
    }

    // ─── FAST-PATH #0a (v1.6.0, #1162/#1165): transición inmediata a siguiente orden ("Give me another order, please." / "Sí, otra orden") ───
    if (
      justOpenedSecondSplitOrder &&
      !EXTRA_DISH_ONLY_RE.test(customerText) &&
      !ANY_DRINK_LINE_RE.test(norm) &&
      customerText.trim().length <= 65
    ) {
      toolsExecuted.push(`split_order:open_${this.activeSubOrder}`)
      const reply = buildNextSubOrderPromptReply(this.activeSubOrder, this.lang)
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #0a2 (v1.6.42, #972): confirmar "la segunda" / "the second one" cuando la sub-orden >= 2 está abierta y vacía ───
    if (
      !this.pending &&
      this.activeSubOrder >= 2 &&
      getSubOrderLines(this.order, this.activeSubOrder).length === 0 &&
      /^(?:(?:s[ií]|yes|yeah|ok|okay|para|for|en|on)\s*,?\s*)*(?:la\s+segunda|el\s+segundo|segunda\s+orden|orden\s+dos|orden\s+2|la\s+tercera|el\s+tercero|tercera\s+orden|the\s+second(?:\s+one)?|second\s+order|order\s+two|order\s+2|the\s+third(?:\s+one)?|third\s+order)[.!?]*$/i.test(
        customerText.trim()
      )
    ) {
      toolsExecuted.push(`split_order:confirm_active_${this.activeSubOrder}`)
      const ordEs = this.activeSubOrder === 2 ? 'segunda' : this.activeSubOrder === 3 ? 'tercera' : 'cuarta'
      const ordEn = this.activeSubOrder === 2 ? 'second' : this.activeSubOrder === 3 ? 'third' : 'fourth'
      const reply =
        this.lang === 'en'
          ? `Yes, we're on your ${ordEn} order. What would you like to add?`
          : `Sí, estamos en la ${ordEs} orden. ¿Qué le gustaría agregar?`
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
      const reply =
        this.lang === 'en'
          ? 'Thank you! Please pull forward to the window.'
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

    // ─── FAST-PATH #1a1 (v1.6.49, #6 530d3d6b): Espera pura ("I can I get a quick second, please?", "un segundito") -> RAM silence_nudge_en/es sin repeat_pull_screen ───
    if (
      this.order.status !== 'confirmed' &&
      /^(?:(?:hi|hello|hey|hola|oh|ah|uh|um|eh|ok|okay|okey|sorry|disculp[ae]|perd[oó]n|i|s[ií]|yes|yeah)\s*[,!.?¿¡]*\s*)*(?:(?:can|could|may)\s+i\s+(?:get|have)\s+(?:a\s+|one\s+)?(?:quick\s+|short\s+|little\s+)?(?:second|sec|moment|minute|min)|(?:give\s+me|just|need|hold\s+on(?:\s+for)?)\s+(?:a\s+|one\s+|1\s+)?(?:quick\s+|short\s+|little\s+)?(?:second|sec|moment|minute|min)|hold\s+on|(?:one|1)\s+(?:quick\s+)?(?:second|sec|moment|minute|min)|un\s+(?:momento|momentito|segundo|segundito|minuto|minutito)|(?:me\s+da(?:s)?|dame|reg[aá]lame|me\s+permite(?:s)?)\s+un\s+(?:segundo|segundito|momento|momentito|minuto|minutito)|perm[ií]tame(?:\s+un\s+(?:segundo|segundito|momento|momentito|minuto|minutito))?|esp[eé]r(?:ame|eme)(?:\s+un\s+(?:segundo|segundito|momento|momentito|minuto|minutito))?|d[eé]j(?:ame|eme)\s+ver)(?:\s*[,!.?]*\s*(?:please|por\s+favor|gracias|thanks))*[.!?]*$/i.test(
        customerText.trim()
      )
    ) {
      if (this.pending) {
        this.pending = { ...this.pending, askedAtMs: Date.now() }
      }
      toolsExecuted.push('fast:customer_hold_wait')
      const waitReply =
        this.lang === 'en'
          ? "Take your time, I'm right here whenever you're ready."
          : 'Tómese su tiempo, cuando guste aquí le escucho.'
      const waitClipKey = this.lang === 'en' ? 'silence_nudge_en' : 'silence_nudge_es'
      return this.finishTurn(waitReply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal, waitClipKey)
    }

    // ─── FAST-PATH #1a: Saludo / verificación de presencia ("¿Hola?", "¿Aló?", "¿Me escuchas?", "Hello?", "Are you there?") ───
    // Jamás incrementa `consecutiveFailureTurns` ni dispara falso AUTO-HANDOFF (`7:26–7:27`).
    if (HELLO_OR_PRESENCE_RE.test(customerText)) {
      if (this.pending) {
        this.pending = { ...this.pending, askedAtMs: Date.now() }
      }
      if (this.order.lines.length > 0) {
        this.recentPresenceReassuranceAtMs = Date.now()
        const rb = formatKoreSpokenOrderReadback(this.order, { lang: this.lang, includeTotal: false })
        toolsExecuted.push('fast:hello_reassure_with_cart')
        const reply =
          this.lang === 'en'
            ? `Hi, I can hear you! I still have ${rb.itemsReadback}. Anything else, or is that everything?`
            : `¡Hola, sí le escucho! Ya tengo anotado: ${rb.itemsReadback}. ¿Desea agregar algo más o sería todo?`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const reply =
        this.lang === 'en'
          ? 'Hi! I can hear you, what can I get for you?'
          : '¡Hola! Sí le escucho, ¿qué le gustaría ordenar?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // v1.6.22 (#c52fa15a): "solo eso" / "es todo" en carrito vacío pregunta delivery vs pedido nuevo en el idioma activo.
    if (
      this.order.lines.length === 0 &&
      !this.pending &&
      /^(?:solo\s+eso|solamente(?:\s+eso)?|es\s+todo|eso\s+es\s+todo|that'?s\s+(?:it|all))[.!?]*$/i.test(customerText.trim())
    ) {
      toolsExecuted.push('fast:empty_cart_delivery_or_order')
      const reply =
        this.lang === 'en'
          ? 'Are you picking up a delivery order, or would you like to place a new order?'
          : '¿Viene a recoger una orden de delivery o desea hacer un pedido nuevo?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // v1.6.34 (#110fce6b): Saludo genérico de repartidor sin plataforma ni nombre ("Hi, here to pick up an order." /
    // "Vengo a recoger una orden.") -> responde en 0 ms + clip RAM ask_driver_platform_en/es ahorrando ~2.1 s de LLM+TTS.
    if (
      this.order.lines.length === 0 &&
      !this.pending &&
      this.order.sessionKind !== 'driver_pickup' &&
      /^(?:(?:hi|hello|hey|good\s+(?:morning|afternoon|evening)|hola|buen(?:os|as)\s+(?:d[ií]as|tardes|noches)|disculp[ae]|excuse\s+me)\s*[,!.?]?\s*)*(?:(?:i(?:'m|\s+am)\s+)?(?:here\s+(?:to|for)\s+(?:a\s+|an\s+)?(?:pick\s*up|pickup|order)|picking\s+up|have\s+a\s+(?:pick\s*up|pickup)|pick\s*up|pickup)(?:\s+(?:a|an|my|the))?(?:\s+(?:delivery|online|mobile|to[\s-]?go))?(?:\s+order)?|(?:vengo\s+(?:a\s+recoger|por)|traigo|a\s+recoger|recojo|tengo\s+(?:un|una))\s+(?:un|una|el|la|mi)?\s*(?:orden|pedido|delivery|pick\s*up|pickup)(?:\s+(?:de\s+delivery|en\s+l[ií]nea|online|para\s+recoger))?)(?:\s*[,!]?\s*(?:please|por\s+favor))?[.!?]*$/i.test(
        customerText.trim()
      ) &&
      !/\b(?:doordash|door\s*dash|uber|grubhub|postmates|caviar|taco|burrito|torta|quesadilla|mulita|sope|nacho|plato|horchata|jamaica|champurrado|coke|coca|soda|flan|agua|coffee|caf[eé]|pollo|asada|pastor|carnitas)\b/i.test(
        customerText
      )
    ) {
      this.awaitingDriverPickupInfo = true
      const isOnlineGreeting = /\b(?:online|mobile|en\s+l[ií]nea|internet|web)\b/i.test(customerText)
      if (isOnlineGreeting) {
        toolsExecuted.push('fast:online_pickup_ask_customer_name')
        const reply =
          this.lang === 'en'
            ? 'Sure! What is the customer name on your online order?'
            : '¡Claro! ¿A nombre de quién está su pedido en línea?'
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      toolsExecuted.push('fast:generic_driver_pickup_greeting')
      const reply =
        this.lang === 'en'
          ? 'Are you picking up an order for DoorDash, Uber Eats, Grubhub, or an online order?'
          : '¿Viene a recoger una orden de DoorDash, Uber Eats, Grubhub o un pedido en línea?'
      const clipKey = this.lang === 'en' ? 'ask_driver_platform_en' : 'ask_driver_platform_es'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal, clipKey)
    }

    // v1.6.38 + v1.7.0 (§D.4, #165 #53, #174 #27): Pickup determinista (con o sin nombre), soporte "Maria A." / "An Nguyen" / online order,
    // y bloqueo total de adición accidental de comida ("A, T" -> "80" -> Iced Tea) mientras estamos en contexto de recolección.
    const hasExplicitPickupTriggerInTurn =
      this.order.lines.length === 0 &&
      !this.pending &&
      /\b(?:(?:i\s+(?:have|got)\s+)?(?:an?\s+|my\s+|the\s+)?(?:delivery\s+|online\s+|mobile\s+)?orders?\s+(?:for|to)\s+pick\s*up|pick(?:ing)?\s*up\s+(?:for\s+|a\s+|an\s+|my\s+)?(?:doordash|door\s*dash|uber(?:\s*eats)?|grubhub|grub\s*hub|postmates|caviar|delivery|online(?:\s+order)?|mobile(?:\s+order)?|an?\s+order)|(?:doordash|door\s*dash|uber(?:\s*eats)?|grubhub|grub\s*hub|postmates|caviar|online\s+order|mobile\s+order)\s+(?:pick\s*up|pickup|order|delivery|for)\b|(?:i\s+(?:have|got)|here\s+for)\s+(?:a\s+|an\s+)?(?:doordash|door\s*dash|uber(?:\s*eats)?|grubhub|grub\s*hub|postmates|caviar|online\s+order)(?:\s+(?:order|pick\s*up|pickup|for))?|(?:vengo\s+(?:a\s+recoger|por)|tengo\s+(?:una?\s+)?(?:orden|pedido)|pedido\s+en\s+l[ií]nea|orden\s+en\s+l[ií]nea|a\s+recoger)(?:\s+(?:un|una|el|la|de|para|a\s+nombre\s+de))?\s*(?:doordash|door\s*dash|uber(?:\s*eats)?|grubhub|postmates|en\s+l[ií]nea|orden|pedido|para\s+recoger)?)\b/i.test(
        customerText.trim()
      )
    const hasHybridPersonalOrderInPickup =
      /\b(?:(?:also|and)\s+(?:can\s+i|could\s+i|i(?:'d|\s+would)?\s+(?:like|want)|let\s+me)\s+(?:order|add|get|have)|(?:tambi[eé]n|adem[aá]s|aparte)\s+(?:quiero|quisiera|me\s+da|voy\s+a)\s+(?:pedir|ordenar|agregar)|for\s+myself|para\s+m[ií])\b/i.test(
        customerText
      )
    if (
      !hasHybridPersonalOrderInPickup &&
      (this.awaitingDriverPickupInfo ||
        this.order.sessionKind === 'driver_pickup' ||
        (hasExplicitPickupTriggerInTurn &&
          !/\b(?:tacos?|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?|platos?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|champurrados?|cokes?|cocas?|sprites?|fantas?|sodas?|flans?|cheesecakes?|coffees?|caf[eé]s?)\b/i.test(
            customerText
          )))
    ) {
      const fullPickupHistoryText = [...this.history.filter((h) => h.role === 'customer').map((h) => h.text), customerText].join(' ')
      const inferPickupPlatform = (srcText: string): string => {
        if (/\b(?:doordash|door\s*dash)\b/i.test(srcText)) return 'DoorDash'
        if (/\b(?:uber(?:\s*eats)?)\b/i.test(srcText)) return 'Uber Eats'
        if (/\b(?:grubhub|grub\s*hub)\b/i.test(srcText)) return 'Grubhub'
        if (/\bpostmates\b/i.test(srcText)) return 'Postmates'
        if (/\b(?:online|mobile|en\s+l[ií]nea|por\s+internet|website|p[aá]gina\s+web|app)\b/i.test(srcText)) return 'Tacos Gavilan'
        return this.order.driverPickup?.platform || 'Tacos Gavilan'
      }
      const allowBare = this.awaitingDriverPickupInfo || this.order.sessionKind === 'driver_pickup'
      const candidateOrders = extractDriverOrdersFromText(customerText, allowBare)
        .map((o) => {
          const rawRestoredN = o.customer_name ? restoreLeadingAnOrMyDriverName(o.customer_name, customerText) : ''
          const cleanN = rawRestoredN && !isInvalidDriverPickupCustomerName(rawRestoredN) ? rawRestoredN.trim() : ''
          const cleanC = o.order_code && /\d/.test(o.order_code) && o.order_code.trim().length >= 3 ? o.order_code.trim().toUpperCase() : ''
          if (!cleanN && !cleanC) return null
          return {
            ...(cleanN ? { customer_name: cleanN } : {}),
            ...(cleanC ? { order_code: cleanC } : {}),
          }
        })
        .filter((x): x is { customer_name?: string; order_code?: string } => x !== null)
      if (candidateOrders.length > 0) {
        const platform = inferPickupPlatform(fullPickupHistoryText)
        const regOut = applyKoreTool(
          this.order,
          this.menu,
          'register_driver_pickup',
          { platform, orders: candidateOrders, confirm_pickup: true },
          this.buildToolOpts(customerText)
        )
        if (regOut.result.ok) {
          this.order = regOut.state
          this.awaitingDriverPickupInfo = false
          toolsExecuted.push(`register_driver_pickup:fast(${platform}:${candidateOrders.map((c) => c.customer_name || c.order_code).join('+')})`)
          const namesLabel = candidateOrders.map((c) => c.customer_name || c.order_code).join(', ')
          const isOnlinePlat = /^(?:tacos\s+gavilan|other|online)$/i.test(platform)
          const reply =
            this.lang === 'en'
              ? isOnlinePlat
                ? `Got it, online order for ${namesLabel}. Please pull forward to the window!`
                : `Got it, ${platform} pickup for ${namesLabel}. Please pull forward to the window!`
              : isOnlinePlat
                ? `Perfecto, pedido en línea para ${namesLabel}. ¡Pase a la ventanilla por favor!`
                : `Perfecto, pedido de ${platform} para ${namesLabel}. ¡Pase a la ventanilla por favor!`
          return this.finishTurn(reply, toolsExecuted, true, 'order_confirmed', true, t0, customerAskedOunces, askedTotal)
        }
      }
      this.awaitingDriverPickupInfo = true
      toolsExecuted.push(
        this.order.sessionKind === 'driver_pickup' || allowBare
          ? 'guard:blocked_food_add_during_driver_pickup'
          : 'fast:driver_pickup_ask_customer_name'
      )
      const reply =
        this.lang === 'en'
          ? 'Sure! What is the customer name or order code on the pickup order?'
          : '¡Claro! ¿A nombre de quién o con qué código está la orden para recoger?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }
    if (hasHybridPersonalOrderInPickup) {
      this.awaitingDriverPickupInfo = false
    }

    // ─── FAST-PATH #1b: Ruido externo / sirena de ambulancia ("¿Cómo?", "No te escuché", "Huh?") ───
    if (OUTSIDE_NOISE_REPEAT_RE.test(customerText)) {
      const priorNonNoiseCustomerTurns = this.history
        .slice(0, -1)
        .filter((h) => h.role === 'customer' && !OUTSIDE_NOISE_REPEAT_RE.test(h.text) && !HELLO_OR_PRESENCE_RE.test(h.text))
      if (this.order.lines.length === 0 && !this.pending && priorNonNoiseCustomerTurns.length === 0) {
        toolsExecuted.push('fast:empty_cart_regreet_after_noise')
        const reply =
          this.lang === 'en'
            ? 'Welcome to Tacos Gavilan! What can I get started for you today?'
            : '¡Bienvenido a Tacos Gavilan! ¿Qué le gustaría ordenar hoy?'
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      this.hadConfusionOrRepeatInSession = true
      this.sessionErrorOrCorrectionCount += 1
      this.lastFailedTurnAtMs = Date.now()
      const reply =
        this.lang === 'en'
          ? 'Sorry about the outside noise — could you repeat that for me?'
          : 'Disculpe el ruido de afuera, ¿me lo repite por favor?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #1c (v1.6.24 S07 + v1.6.39 P0-2 #585/#610): espera silenciosa en arranque abierto ("¿Me das...", "Let me get a...") y acuse/disculpa aislada de Turno 1 ("Sí.", "Sorry,") ───
    if (!this.pending && OPEN_FILLER_STARTER_RE.test(customerText)) {
      const orphanSizeMatch = /\b(small|medium|med|large|lg|chic[ao]|median[ao]|grande)\b/i.exec(customerText)
      if (orphanSizeMatch) {
        const rawSz = orphanSizeMatch[1].toLowerCase()
        const isLarge = rawSz === 'large' || rawSz === 'lg' || rawSz === 'grande'
        const isSmall = rawSz === 'small' || rawSz.startsWith('chic')
        const szEn = isLarge ? 'large' : isSmall ? 'small' : 'medium'
        const szEs = isLarge ? 'grande' : isSmall ? 'chica' : 'mediana'
        toolsExecuted.push(`clarify:orphan_drink_size(${szEn})`)
        const reply =
          this.lang === 'en'
            ? `Sure, a ${szEn} of which drink?`
            : `Claro, ¿${szEs} de qué bebida?`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const nowMs = Date.now()
      if (nowMs - this.lastSilentFillerHoldAtMs >= 4_000) {
        this.lastSilentFillerHoldAtMs = nowMs
        toolsExecuted.push('hold:open_filler_breath')
        return this.finishTurn('', toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const reply = this.lang === 'en' ? "Go ahead, I'm listening." : 'Sí, dígame, aquí le escucho.'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }
    if (
      this.order.lines.length === 0 &&
      !this.pending &&
      this.order.sessionKind !== 'driver_pickup' &&
      TURN1_BARE_ACK_OR_APOLOGY_RE.test(customerText)
    ) {
      const nowMs = Date.now()
      if (
        nowMs - this.lastTurn1AckHoldAtMs >= 6_000 &&
        (this.lastSilentFillerHoldAtMs === 0 || nowMs - this.lastSilentFillerHoldAtMs >= 6_000)
      ) {
        this.lastTurn1AckHoldAtMs = nowMs
        toolsExecuted.push('hold:open_filler_breath')
        return this.finishTurn('', toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const reply = this.lang === 'en' ? "Go ahead, I'm listening." : 'Sí, dígame, aquí le escucho.'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }
    if (!this.pending && STRAY_SINGLE_ARTICLE_RE.test(customerText)) {
      const reply = this.lang === 'en' ? "Go ahead, I'm listening." : 'Sí, dígame, aquí le escucho.'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #1d: Mishear ASR aislado "borrado" (regla ec0de376 — JAMÁS borrar ítems del carrito) ───
    if (ISOLATED_BORRADO_RE.test(customerText)) {
      this.hadConfusionOrRepeatInSession = true
      this.sessionErrorOrCorrectionCount += 1
      this.lastFailedTurnAtMs = Date.now()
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

    // ─── FAST-PATH #1e2 (v1.6.25 #f6ead452 / v1.6.38 #1450): transparencia cordial ante "¿es un robot?" / "¿usted es una máquina?" ───
    const isAiIdentityAsk =
      AI_IDENTITY_QUESTION_RE.test(customerText) ||
      /\b(?:(?:¿?s[ií]\s+)?(?:es|eres|son)\s+(?:un[ao]?\s+)?(?:robot|m[aá]quina|ia|inteligencia\s+artificial|computadora|grabaci[oó]n|bot)(?:\s+o\s+no)?|are\s+you\s+(?:an?\s+)?(?:robot|ai|a\.i\.|machine|computer|bot|real\s+person)|are\s+you\s+a\s*$)\b/i.test(
        customerText.trim()
      )
    if (
      isAiIdentityAsk &&
      !/\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|nachos?|platos?|horchatas?|jamaicas?|tamarindos?|cokes?|cocas?|sprites?|fantas?|flans?|cheesecakes?)\b/i.test(norm)
    ) {
      toolsExecuted.push('fast:ai_identity_transparent')
      const pendingTierTailEn =
        this.pending?.kind === 'tier' && this.pending.rawDishName
          ? ` Would you like your ${localizeDishNameEn(this.pending.rawDishName)} Regular or Super?`
          : ''
      const pendingTierTailEs =
        this.pending?.kind === 'tier' && this.pending.rawDishName
          ? ` ${formatRegularOrSuperQuestion(this.pending.rawDishName, this.pending.quantity || 1, 'es')}`
          : ''
      const reply =
        this.order.status === 'confirmed'
          ? this.lang === 'en'
            ? "Yes, I'm the AI assistant for Tacos Gavilan. Your order is already confirmed — if you'd like a team member, just let us know at the window."
            : 'Sí, soy el asistente virtual de Tacos Gavilan. Su orden ya está confirmada; si gusta hablar con mi compañera, avísenos en la ventanilla.'
          : pendingTierTailEn
            ? this.lang === 'en'
              ? `Yes, I'm the AI assistant for Tacos Gavilan.${pendingTierTailEn}`
              : `Sí, soy el asistente virtual de Tacos Gavilan.${pendingTierTailEs}`
            : this.order.lines.length > 0
              ? this.lang === 'en'
                ? "Yes, I'm the AI assistant for Tacos Gavilan. I'm happy to help finish your order — anything else?"
                : 'Sí, soy el asistente virtual de Tacos Gavilan. Con gusto le tomo su orden — ¿algo más?'
              : this.lang === 'en'
                ? "Yes, I'm the AI assistant for Tacos Gavilan. What can I get started for you?"
                : 'Sí, soy el asistente virtual de Tacos Gavilan. ¿En qué le puedo ayudar hoy?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #1e2b (v1.6.39 P0-2 #585): Resolver cantidad suelta previa de Turno 1 ("tres" -> "super burritos de asada" => 3x Super Burrito Asada) ───
    if (
      this.pending?.kind === 'dish' &&
      !this.pending.meat &&
      !(this.pending.partialSelectedMeats && this.pending.partialSelectedMeats.length > 0) &&
      !this.pending.rawDishName
    ) {
      const hintQty = Math.max(2, Math.min(12, Math.round(this.pending.quantity || 2)))
      const spokenEs = ['', '', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce'][hintQty] || String(hintQty)
      const spokenEn = ['', '', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'][hintQty] || String(hintQty)
      if (REJECT_PENDING_RE.test(customerText)) {
        this.pending = null
        toolsExecuted.push('pending:cleared_bare_qty_hint')
        const reply =
          this.lang === 'en'
            ? 'No problem at all. What can I get started for you?'
            : 'Sin problema. ¿Qué le gustaría ordenar?'
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const nextBareNum = BARE_NUMBER_ONLY_RE.exec(customerText.trim())
      if (nextBareNum) {
        const rawNext = nextBareNum[1]
        const parsedNext = NUMBER_WORD_MAP[rawNext.toLowerCase()] ?? Number.parseInt(rawNext, 10)
        if (Number.isFinite(parsedNext) && parsedNext >= 2 && parsedNext <= 12) {
          const nextDisp =
            this.lang === 'en'
              ? ['', '', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'][parsedNext] || String(parsedNext)
              : ['', '', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce'][parsedNext] || String(parsedNext)
          this.pending = { kind: 'dish', rawDishName: '', quantity: parsedNext, askedAtMs: Date.now() }
          toolsExecuted.push(`clarify:bare_qty_needs_dish(${parsedNext})`)
          const reply =
            this.lang === 'en'
              ? `Sure, ${nextDisp} of which item would you like: tacos, burritos, quesadillas, or mulitas?`
              : `Claro, ¿${nextDisp} de qué platillo le gustaría: tacos, burritos, quesadillas o mulitas?`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
      if (TURN1_BARE_ACK_OR_APOLOGY_RE.test(customerText)) {
        this.pending = { ...this.pending, askedAtMs: Date.now() }
        toolsExecuted.push(`clarify:reask_dish_for_bare_qty(${hintQty})`)
        const disp = this.lang === 'en' ? spokenEn : spokenEs
        const reply =
          this.lang === 'en'
            ? `Sure, ${disp} of which item would you like: tacos, burritos, quesadillas, or mulitas?`
            : `Claro, ¿${disp} de qué platillo le gustaría: tacos, burritos, quesadillas o mulitas?`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const hasDishOrMeatInTurn =
        EXTRA_ITEM_IN_REPLY_RE.test(customerText) ||
        extractCanonicalMeats(customerText).length > 0 ||
        /\b(?:beef|steak|chicken|pork)\b/i.test(norm)
      if (hasDishOrMeatInTurn && !CUSTOMER_QUESTION_RE.test(customerText)) {
        this.pending = null
        const hasOwnExplicitQty =
          /\b(?:\d+|un|una|uno|one|a|an|dos|two|tres|three|cuatro|four|cinco|five|seis|six|siete|seven|ocho|eight|nueve|nine|diez|ten|once|eleven|doce|twelve|quince|fifteen|veinte|twenty|treinta|thirty|a\s+couple|par\s+de)\b/i.test(
            norm
          )
        if (!hasOwnExplicitQty) {
          const strippedDishTurn = customerText
            .replace(
              /^[¿¡\s]*(?:(?:s[ií]|si|yes|yeah|ok|okay|claro|sure|pues|well|uh|um|eh|ah)\s*[,!?.]*\s*)*(?:(?:que\s+sean|ser[ií]an|van\s+a\s+ser|de|of|unos|unas|some)\s+)?/i,
              ''
            )
            .trim()
          if (strippedDishTurn) {
            const qtyWord = this.lang === 'en' ? spokenEn : spokenEs
            customerText = `${qtyWord} ${strippedDishTurn}`
            norm = normalizeKoreText(customerText)
            toolsExecuted.push(`pending:applied_bare_qty_hint(${hintQty})`)
          }
        }
      }
    }

    // ─── FAST-PATH #1e2c (v1.6.39 P1-1 #575): Preguntas genuinas sobre comida gratis ("Do you have free tacos?", "Are tacos free?") -> 0 ms, 0 ítems ───
    if (
      !this.pending &&
      /\b(?:(?:do\s+(?:you|we)\s+have|are\s+(?:there|the|your)|is\s+there|give\s+out)\s+(?:any\s+)?free\s+(?:tacos?|burritos?|mulitas?|quesadillas?|tortas?|sopes?|food)|are\s+(?:the\s+|your\s+)?(?:tacos?|burritos?|mulitas?|quesadillas?)\s+free|(?:tienen|dan|hay|regalan)\s+(?:tacos?|burritos?|comida)\s+gratis)\b/i.test(
        customerText
      )
    ) {
      toolsExecuted.push('fast:faq_no_free_tacos')
      const sampleTaco = this.findMenuItem('Taco Asada')
      const tacoCents = sampleTaco ? Math.round(sampleTaco.price * 100) : 229
      const reply =
        this.lang === 'en'
          ? `We don't have free tacos — our regular tacos start at ${formatKoreUsd(tacoCents)} each plus tax. How many would you like?`
          : `No manejamos tacos gratis — nuestros tacos regulares están desde ${formatKoreSpokenUsdEs(tacoCents)} cada uno más impuesto. ¿Cuántos le gustaría ordenar?`
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #1e3 (v1.6.28 #b79b361d): "No cheese or cream" / "No sour cream" en tacos regulares (jamás crear nota rota "or cream") ───
    if (
      !this.pending &&
      this.order.lines.length > 0 &&
      /^(?:(?:no[,.\s]+)*(?:no|sin|without)\s+)+(?:(?:cheese|queso|sour\s*cream|cream|crema)(?:\s*(?:,|or|and|y|ni|o)\s*(?:no\s+|sin\s+)?(?:cheese|queso|sour\s*cream|cream|crema))*)(?:\s*,?\s*(?:please|por\s+favor|thanks|gracias))*[.!?]*$/i.test(
        customerText.trim()
      )
    ) {
      const lastFoodLine = [...this.order.lines].reverse().find((l) => !ANY_DRINK_LINE_RE.test(l.name))
      const isPlainRegularTaco =
        Boolean(lastFoodLine) &&
        /^taco\b/i.test(lastFoodLine!.name.trim()) &&
        !/^taco\s+plate\b/i.test(lastFoodLine!.name.trim()) &&
        !lastFoodLine!.modifiers.some((m) => /\b(?:cheese|queso|sour\s*cream|crema)\b/i.test(m.name) && !/^no\b/i.test(m.name.trim()))
      if (isPlainRegularTaco) {
        toolsExecuted.push('fast:taco_no_cheese_or_cream_default')
        const reply =
          this.lang === 'en'
            ? "No problem, regular tacos don't come with cheese or sour cream — just meat and tortilla. Anything else?"
            : 'Claro, los tacos regulares de por sí no llevan queso ni crema, solo carne y tortilla. ¿Algo más?'
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const onlyCheeseNeg = /^(?:(?:no[,\.\s]+)*(?:no|sin|without)\s+)+(?:jack\s+)?(?:cheese|queso)(?:\s*,?\s*(?:please|por\s+favor|thanks|gracias))*[.!?]*$/i.test(customerText.trim())
      const isPlainRegularNoCheeseItem =
        onlyCheeseNeg &&
        Boolean(lastFoodLine) &&
        !/^super\b/i.test(lastFoodLine!.name.trim()) &&
        !/\b(?:quesadilla|mulita|nachos?|huevos?|eggs?|cheese|queso|tortas?|sopes?|vegetariano|veggie|platos?|plates?)\b/i.test(lastFoodLine!.name.trim()) &&
        !lastFoodLine!.modifiers.some((m) => /\b(?:cheese|queso)\b/i.test(m.name) && !/^no\b/i.test(m.name.trim()))
      if (isPlainRegularNoCheeseItem) {
        toolsExecuted.push(`fast:no_cheese_by_default(${lastFoodLine!.lineId})`)
        const dishSpoken = this.lang === 'en' ? localizeDishNameEn(lastFoodLine!.name) : lastFoodLine!.name.toLowerCase()
        const reply =
          this.lang === 'en'
            ? `No problem, our regular ${dishSpoken} doesn't come with cheese by default. Anything else?`
            : `Claro, nuestro ${dishSpoken} regular de por sí no lleva queso. ¿Algo más?`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }

    // ─── FAST-PATH #1e6 (v1.6.30 + v1.8.3): respuesta flexible a cualquier combinación encima/adentro vs aparte en Super Nachos (0 ms + memoria del carro) ───
    if (this.pending?.kind === 'nachos_placement' && this.pending.lineId) {
      const parsedNp = parseDishPlacementFromText(customerText, 'nachos', this.sessionNachosPlacement, true)
      if (parsedNp.specified) {
        const targetId = this.pending.lineId
        const existingTarget = this.order.lines.find((l) => l.lineId === targetId)
        const nachoSide = parsedNp.onSide.filter((x): x is Exclude<PlacementIngredient, 'rice'> => x !== 'rice')
        const quesoMod = resolveNachosQuesoModifier(parsedNp.onSide, parsedNp.onTopOrInside)
        const built = buildPlacementNotes(parsedNp.onSide, parsedNp.onTopOrInside, 'nachos')
        const mergedNotes = mergePlacementIntoNotes(existingTarget?.notes, built.sideNote, built.insideNote)
        const addMods: string[] = [quesoMod]
        if (parsedNp.onTopOrInside.includes('onions')) addMods.push('Con Cebolla')
        if (parsedNp.onTopOrInside.includes('cilantro')) addMods.push('Con Cilantro')
        if (parsedNp.onTopOrInside.includes('salsa_verde')) addMods.push('Salsa Verde')
        if (parsedNp.onTopOrInside.includes('salsa_roja')) addMods.push('Salsa Roja')
        const existingModNorms = new Set((existingTarget?.modifiers || []).map((m) => normalizeKoreText(m.name)))
        const removeMods: string[] = []
        if ((parsedNp.onSide.includes('cheese') || parsedNp.onTopOrInside.includes('cheese')) && existingModNorms.has('no cheese')) removeMods.push('No Cheese')
        if ((parsedNp.onSide.includes('sour_cream') || parsedNp.onTopOrInside.includes('sour_cream')) && existingModNorms.has('no sour cream')) removeMods.push('No Sour Cream')
        if ((parsedNp.onSide.includes('guacamole') || parsedNp.onTopOrInside.includes('guacamole')) && existingModNorms.has('no guacamole')) removeMods.push('No Guacamole')
        const upd = applyKoreTool(
          this.order,
          this.menu,
          'update_item',
          {
            line_id: targetId,
            add_modifiers: addMods,
            ...(removeMods.length ? { remove_modifiers: removeMods } : {}),
            ...(mergedNotes ? { notes: mergedNotes } : {}),
          },
          this.buildToolOpts(customerText)
        )
        if (upd.result.ok) {
          this.order = upd.state
        }
        this.sessionNachosPlacement = {
          allOnSide: parsedNp.allOnSide,
          onSide: [...nachoSide],
        }
        this.pending = null
        toolsExecuted.push(`nachos_placement:${parsedNp.onSide.length ? parsedNp.onSide.join('+') : 'on_top'}`)
        const ack = this.nextAck(this.lang)
        const confirmText =
          parsedNp.onSide.length === 0
            ? this.lang === 'en'
              ? `${ack}, sour cream, guacamole, and cheese on top. ${this.nextTailPrompt()}`
              : `${ack}, la crema, el guacamole y el queso encima. ${this.nextTailPrompt()}`
            : this.lang === 'en'
              ? `${ack}, ${formatPlacementItemsSpoken(parsedNp.onSide, 'en')} on the side. ${this.nextTailPrompt()}`
              : `${ack}, ${formatPlacementItemsSpoken(parsedNp.onSide, 'es')} aparte. ${this.nextTailPrompt()}`
        return this.finishTurn(confirmText, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      // No bloquear jamás si el cliente cambió de tema o cerró sin contestar (queda default Queso on the chips).
      this.pending = null
      toolsExecuted.push('nachos_placement:skipped_default_on_top')
    }

    // ─── FAST-PATH #1e6b (v1.8.3): actualización/corrección flexible de ingredientes aparte vs encima/adentro en Super Nachos, Burrito Regular o Super Burrito existente ───
    const isUnrelatedNewDishTurn =
      /\b(?:tacos?|tortas?|quesadillas?|mulitas?|sopes?|platos?|horchatas?|jamaicas?|tamarindos?|pi[nñ]as?|sodas?|cocas?|sprites?|fantas?|aguas?)\b/i.test(
        norm
      ) ||
      (/\b(?:dame|deme|quiero\s+un|quiero\s+una|quiero\s+unos|ponme|me\s+das?|otr[oa]s?|agregar|add\s+a|can\s+i\s+get|i'?ll\s+have|give\s+me|another)\b/i.test(
        norm
      ) &&
        /\b(?:nachos?|burritos?)\b/i.test(norm))
    const hasDishSpecificPlacementToken =
      /\b(?:queso|cheese|crema|sour\s*cream|cream|guacamole|guac|aguacate|avocado|arroz|rice|frijol(?:es)?|beans?|carne|meat|totopos?|chips|todo|everything|all)\b/i.test(
        norm
      )
    const mentionsNachosRef = /\bnachos?\b/i.test(norm)
    const mentionsBurritoRef = /\bburritos?\b/i.test(norm)
    const mentionsSuperRef = /\bsuper\b/i.test(norm)
    const mentionsRegularRef = /\bregular\b/i.test(norm)
    const targetPlacementLine =
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      !this.pending &&
      !isUnrelatedNewDishTurn &&
      (hasDishSpecificPlacementToken || mentionsNachosRef || mentionsBurritoRef) &&
      /\b(?:adentro|dentro|encima|arriba|inside|on\s+top|on\s+the\s+chips|aparte|al\s+lado|a\s+un\s+lado|por\s+separado|on\s+(?:the\s+)?side)\b/i.test(
        norm
      )
        ? [...this.order.lines].reverse().find((l) => {
            if (mentionsNachosRef) return isSuperNachosName(l.name)
            if (mentionsBurritoRef) {
              const bk = detectBurritoPlacementKind(l.name)
              if (!bk) return false
              if (mentionsSuperRef) return bk === 'burrito_super'
              if (mentionsRegularRef) return bk === 'burrito_regular'
              return true
            }
            if (isSuperNachosName(l.name)) return !/\b(?:arroz|rice)\b/i.test(norm)
            if (detectBurritoPlacementKind(l.name)) return !/\b(?:totopos?|chips)\b/i.test(norm)
            return false
          })
        : undefined
    if (targetPlacementLine) {
      const targetKind = isSuperNachosName(targetPlacementLine.name)
        ? 'nachos'
        : detectBurritoPlacementKind(targetPlacementLine.name)!
      const parsedPlace = parseDishPlacementFromText(customerText, targetKind, null, false)
      // En Burrito Regular, si piden poner aparte/adentro un add-on pagado que aún NO está en la línea, delegar al LLM para cobrarlo con claridad
      const regularBurritoMissingPaidAddon =
        targetKind === 'burrito_regular' &&
        [...parsedPlace.onSide, ...parsedPlace.onTopOrInside].some((ing) => {
          if (!BURRITO_REGULAR_PAID_ADDONS.includes(ing)) return false
          const alreadyHasMod = targetPlacementLine.modifiers.some((m) => {
            const mn = normalizeKoreText(m.name)
            if (ing === 'cheese') return /\b(?:jack\s+cheese|cheese|queso)\b/.test(mn) && !/^no\s+/.test(mn)
            if (ing === 'sour_cream') return /\b(?:sour\s*cream|crema)\b/.test(mn) && !/^no\s+/.test(mn)
            if (ing === 'guacamole') return /\b(?:guacamole|guac|aguacate)\b/.test(mn) && !/^no\s+/.test(mn)
            return false
          })
          return !alreadyHasMod
        })
      const hasActionablePlacement =
        parsedPlace.specified &&
        (parsedPlace.onSide.length > 0 ||
          parsedPlace.onTopOrInside.length > 0 ||
          parsedPlace.allOnSide ||
          parsedPlace.allOnTop)
      if (hasActionablePlacement && !regularBurritoMissingPaidAddon) {
        const existingPlace = parseExistingPlacementFromNotes(
          targetPlacementLine.notes,
          targetPlacementLine.modifiers,
          targetKind
        )
        const nextOnSideSet = new Set<PlacementIngredient>(existingPlace.onSide)
        const nextOnTopSet = new Set<PlacementIngredient>(existingPlace.onTopOrInside)
        if (parsedPlace.allOnTop && parsedPlace.onTopOrInside.length === 0 && parsedPlace.onSide.length === 0) {
          nextOnSideSet.clear()
        }
        if (parsedPlace.allOnSide && parsedPlace.onSide.length > 0) {
          for (const it of parsedPlace.onSide) {
            nextOnSideSet.add(it)
            nextOnTopSet.delete(it)
          }
        } else if (parsedPlace.exceptItems.length > 0) {
          for (const it of parsedPlace.onSide) {
            nextOnSideSet.add(it)
            nextOnTopSet.delete(it)
          }
          for (const it of parsedPlace.exceptItems) {
            nextOnSideSet.delete(it)
            nextOnTopSet.add(it)
          }
        } else {
          for (const it of parsedPlace.onSide) {
            nextOnSideSet.add(it)
            nextOnTopSet.delete(it)
          }
          for (const it of parsedPlace.onTopOrInside) {
            nextOnSideSet.delete(it)
            nextOnTopSet.add(it)
          }
        }
        for (const ex of parsedPlace.excluded) {
          nextOnSideSet.delete(ex)
          nextOnTopSet.delete(ex)
        }
        const nextOnSide = [...nextOnSideSet]
        const nextOnTop = [...nextOnTopSet]
        const builtNotes = buildPlacementNotes(nextOnSide, nextOnTop, targetKind)
        const nextNotes = mergePlacementIntoNotes(targetPlacementLine.notes, builtNotes.sideNote, builtNotes.insideNote)
        const removeMods: string[] = []
        const addMods: string[] = []
        const existingTargetModNorms = new Set(targetPlacementLine.modifiers.map((m) => normalizeKoreText(m.name)))
        const maybeClearNoMod = (ing: PlacementIngredient, noModNames: string[]) => {
          if (nextOnSideSet.has(ing) || nextOnTopSet.has(ing)) {
            for (const nm of noModNames) {
              if (existingTargetModNorms.has(normalizeKoreText(nm))) removeMods.push(nm)
            }
          }
        }
        maybeClearNoMod('cheese', ['No Cheese'])
        maybeClearNoMod('sour_cream', ['No Sour Cream'])
        maybeClearNoMod('guacamole', ['No Guacamole'])
        maybeClearNoMod('rice', ['No Rice'])
        maybeClearNoMod('beans', ['No Beans'])
        if (parsedPlace.excluded.includes('cheese')) addMods.push('No Cheese')
        if (parsedPlace.excluded.includes('sour_cream')) addMods.push('No Sour Cream')
        if (parsedPlace.excluded.includes('guacamole')) addMods.push('No Guacamole')
        if (parsedPlace.excluded.includes('rice')) addMods.push('No Rice')
        if (parsedPlace.excluded.includes('beans')) addMods.push('No Beans')
        if (nextOnTopSet.has('onions')) addMods.push('Con Cebolla')
        if (nextOnTopSet.has('cilantro')) addMods.push('Con Cilantro')
        if (nextOnTopSet.has('salsa_verde')) addMods.push('Salsa Verde')
        if (nextOnTopSet.has('salsa_roja')) addMods.push('Salsa Roja')

        let nextQuesoMod: 'Queso on the side' | 'Queso on the chips' | null = null
        if (targetKind === 'nachos') {
          nextQuesoMod = resolveNachosQuesoModifier(nextOnSide, nextOnTop)
          addMods.push(nextQuesoMod)
          const cleanedLines = this.order.lines.map((l) => {
            if (l.lineId !== targetPlacementLine.lineId) return l
            const filteredMods = l.modifiers.filter(
              (m) =>
                !/^(?:queso\s+on\s+the\s+(?:side|chips))$/i.test(normalizeKoreText(m.name)) &&
                !((nextOnSideSet.has('cheese') || nextOnTopSet.has('cheese')) && /^no\s+(?:nacho\s+)?cheese$/i.test(normalizeKoreText(m.name)))
            )
            return { ...l, modifiers: filteredMods, notes: nextNotes }
          })
          this.order = { ...this.order, lines: cleanedLines }
          this.sessionNachosPlacement = {
            allOnSide: parsedPlace.allOnSide,
            onSide: nextOnSide.filter((x): x is Exclude<PlacementIngredient, 'rice'> => x !== 'rice'),
          }
        } else {
          const cleanedLines = this.order.lines.map((l) =>
            l.lineId === targetPlacementLine.lineId ? { ...l, notes: nextNotes } : l
          )
          this.order = { ...this.order, lines: cleanedLines }
        }

        const updP = applyKoreTool(
          this.order,
          this.menu,
          'update_item',
          {
            line_id: targetPlacementLine.lineId,
            ...(addMods.length ? { add_modifiers: addMods } : {}),
            ...(removeMods.length ? { remove_modifiers: removeMods } : {}),
            notes: nextNotes,
          },
          this.buildToolOpts(customerText)
        )
        if (updP.result.ok) {
          this.order = updP.state
        }
        toolsExecuted.push(
          targetKind === 'nachos'
            ? `nachos_placement:corrected_queso(${nextQuesoMod})`
            : `burrito_placement:updated(${nextOnSide.join('+') || 'inside'})`
        )
        const ackP = this.nextAck(this.lang)
        const dishDisplayEs = targetPlacementLine.name
          .replace(/^Super\s+Nachos\s+/i, 'super nachos de ')
          .replace(/^Meat\s+Only\s+Super\s+Burrito\s+/i, 'super burrito de pura ')
          .replace(/^Meat\s+Only\s+Burrito\s+/i, 'burrito de pura ')
          .replace(/^Super\s+Burrito\s+/i, 'super burrito de ')
          .replace(/^Burrito\s+/i, 'burrito de ')
          .toLowerCase()
        const dishDisplayEn = localizeDishNameEn(targetPlacementLine.name)
        const detailPartsEs: string[] = []
        const detailPartsEn: string[] = []
        if (targetKind === 'nachos') {
          const nonCheeseSide = nextOnSide.filter((t) => t !== 'cheese')
          const cheeseOnSide = nextQuesoMod === 'Queso on the side'
          detailPartsEs.push(cheeseOnSide ? 'el queso aparte' : 'el queso encima')
          detailPartsEn.push(cheeseOnSide ? 'the cheese on the side' : 'the cheese on top')
          if (nonCheeseSide.length > 0) {
            detailPartsEs.push(`${formatPlacementItemsSpoken(nonCheeseSide, 'es')} aparte`)
            detailPartsEn.push(`${formatPlacementItemsSpoken(nonCheeseSide, 'en')} on the side`)
          }
        } else {
          if (nextOnSide.length > 0) {
            detailPartsEs.push(`${formatPlacementItemsSpoken(nextOnSide, 'es')} aparte`)
            detailPartsEn.push(`${formatPlacementItemsSpoken(nextOnSide, 'en')} on the side`)
          }
          const explicitInsideList = nextOnTop.filter((t) =>
            ['onions', 'cilantro', 'jalapenos', 'salsa_verde', 'salsa_roja', 'salsa', 'limes'].includes(t)
          )
          if (explicitInsideList.length > 0) {
            detailPartsEs.push(`${formatPlacementItemsSpoken(explicitInsideList, 'es')} adentro`)
            detailPartsEn.push(`${formatPlacementItemsSpoken(explicitInsideList, 'en')} inside`)
          }
          if (detailPartsEs.length === 0) {
            detailPartsEs.push('todo adentro')
            detailPartsEn.push('everything inside')
          }
        }
        const joinParts = (parts: string[], conj: string) =>
          parts.length <= 1 ? parts[0] || '' : parts.length === 2 ? `${parts[0]} ${conj} ${parts[1]}` : `${parts.slice(0, -1).join(', ')} ${conj} ${parts[parts.length - 1]}`
        const reply =
          this.lang === 'en'
            ? `${ackP}, ${dishDisplayEn} with ${joinParts(detailPartsEn, 'and')}. ${this.nextTailPrompt()}`
            : `${ackP}, ${dishDisplayEs} con ${joinParts(detailPartsEs, 'y')}. ${this.nextTailPrompt()}`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }

    // ─── FAST-PATH #1e5b (v1.8.3, Fix 4:21 PM b647ba66): diferencia exacta Regular vs Super en 0 ms (burrito regular SIN cebolla/cilantro/salsa adentro!) ───
    const asksTierDifference =
      /\b(?:qu[eé]\s+diferencia|cu[aá]l\s+es\s+la\s+diferencia|what(?:'s|\s+is)\s+the\s+difference|qu[eé]\s+lleva\s+el\s+s[uú]per|qu[eé]\s+trae\s+el\s+s[uú]per|what\s+comes\s+on\s+(?:a|the)\s+super)\b/i.test(
        customerText
      ) && !/\b(?:orden(?:ar)?|dame|quiero|ponme|give\s+me|i\s+want|i'?ll\s+have)\b/i.test(customerText)
    if (asksTierDifference) {
      const refTierDish =
        /quesadilla/.test(`${norm} ${this.pending?.rawDishName || ''}`.toLowerCase())
          ? 'quesadilla'
          : /mulita/.test(`${norm} ${this.pending?.rawDishName || ''}`.toLowerCase())
            ? 'mulita'
            : 'burrito'
      const isPluralDiff = (this.pending?.quantity || 1) > 1
      let diffReply = ''
      if (refTierDish === 'quesadilla') {
        diffReply =
          this.lang === 'en'
            ? 'Our regular quesadilla has your choice of meat and melted Monterey Jack cheese in a flour tortilla; the super adds guacamole and sour cream. Onion, cilantro, and salsas come on the side for free and only go inside if you ask.'
            : 'La quesadilla regular lleva carne a elegir y queso Monterey Jack derretido; la super agrega guacamole y crema. La cebolla, el cilantro y las salsas van gratis aparte, y solo se ponen adentro si usted lo pide.'
      } else if (refTierDish === 'mulita') {
        diffReply =
          this.lang === 'en'
            ? 'Our regular mulita has your choice of meat and Monterey Jack cheese between two corn tortillas; the super adds guacamole and sour cream. Onion, cilantro, and salsas come on the side for free and only go inside if you ask.'
            : 'La mulita regular lleva carne a elegir y queso Monterey Jack entre dos tortillas de maíz; la super agrega guacamole y crema. La cebolla, el cilantro y las salsas van gratis aparte, y solo se ponen adentro si usted lo pide.'
      } else {
        diffReply =
          this.lang === 'en'
            ? 'Our regular burrito comes with your choice of meat, rice, and beans inside — no onion, cilantro, or salsa unless you ask; they come on the side for free. The super adds Monterey Jack cheese, sour cream, and guacamole.'
            : 'El burrito regular lleva solo carne, arroz y frijoles adentro; no lleva cebolla, cilantro ni salsa adentro a menos que usted lo pida, pero van gratis aparte. El super agrega queso Monterey Jack, crema y guacamole.'
      }
      if (this.pending?.kind === 'tier') {
        this.pending = { ...this.pending, askedAtMs: Date.now() }
        const reask =
          this.lang === 'en'
            ? isPluralDiff
              ? ' Would you like those Regular or Super?'
              : ' Would you like it Regular or Super?'
            : ` ${formatRegularOrSuperQuestion(this.pending.rawDishName, this.pending.quantity || 1, 'es')}`
        diffReply += reask
      } else {
        diffReply += this.lang === 'en' ? ' Would you like Regular or Super?' : ' ¿Lo prefiere Regular o Super?'
      }
      toolsExecuted.push(`fast:tier_difference_exact(${refTierDish})`)
      return this.finishTurn(diffReply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #1e5a (v1.6.38 #2 / #96): Ingredientes exactos de Breakfast Burritos y Huevos a la Mexicana en 0 ms (cero queso/guacamole/lechuga inventados) ───
    const asksBreakfastOrMexicanEggsIngredients =
      CUSTOMER_QUESTION_RE.test(customerText) ||
      /\b(?:what(?:'s|\s+is|\s+comes|\s+goes|\s+do\s+you\s+put)|comes?\s+(?:in|with)|ingredients?|qu[eé]\s+(?:lleva[sn]?|trae[sn]?|tiene[sn]?|incluye[sn]?|le\s+ponen)|c[oó]mo\s+vienen?)\b/i.test(
        customerText
      )
    if (
      asksBreakfastOrMexicanEggsIngredients &&
      /\b(?:huevos?\s+(?:a\s+la\s+)?mexicana|mexican(?:\s+style)?\s+eggs?|eggs?\s+(?:a\s+la\s+)?mexicana)\b/i.test(customerText) &&
      !/\bburritos?\b/i.test(customerText)
    ) {
      toolsExecuted.push('fast:mexican_eggs_ingredients')
      const reply =
        this.lang === 'en'
          ? 'Our Huevos a la Mexicana are eggs cooked with fresh tomato, onion, and jalapeño pepper, served with rice, beans, and warm corn or flour tortillas. Would you like to order them?'
          : 'Nuestros Huevos a la Mexicana son huevos revueltos guisados con tomate fresco, cebolla y chile jalapeño, acompañados de arroz, frijoles y tortillas calientitas de maíz o de harina. ¿Le gustaría ordenarlos?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }
    if (
      asksBreakfastOrMexicanEggsIngredients &&
      /\b(?:breakfast\s+burritos?|burritos?\s+de\s+(?:desayuno|huevos?))\b/i.test(customerText) &&
      !/\b(?:cu[aá]nto\s+(?:cuesta|vale|sale)|how\s+much)\b/i.test(customerText)
    ) {
      toolsExecuted.push('fast:breakfast_burrito_ingredients')
      const reply =
        this.lang === 'en'
          ? 'Our breakfast burritos come with eggs, rice, and beans in a flour tortilla, with your choice of chorizo, ham, asada, sausage, cheese, or a la mexicana. Which one would you like?'
          : 'Nuestros burritos de desayuno llevan huevo, arroz y frijoles en tortilla de harina, a elegir con chorizo, jamón, asada, salchicha, queso o a la mexicana. ¿De cuál le gustaría?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #1e5 (v1.6.29 #57372bcc + v1.6.56 #685): pregunta directa o de confirmación de ingredientes en 0 ms ───
    const isIngredientFollowupConfirm =
      this.order.lines.some((l) => !ANY_DRINK_LINE_RE.test(l.name)) &&
      /^(?:(?:oh|so|y|and|entonces)[,\s]+)*(?:it\s+doesn'?t\s+have\s+anything\s+else(?:\s+in\s+(?:there|it))?|doesn'?t\s+it\s+have\s+anything\s+else|there'?s\s+(?:like\s+)?no\s+(?:onions?|cilantro|salsa|sauce|cheese|lettuce|tomato)(?:[,\s]+(?:no\s+)?(?:onions?|cilantro|salsa|sauce|cheese|lettuce|tomato|anything))*|no\s+(?:trae|lleva|tiene)\s+nada\s+m[aá]s(?:\s+adentro)?)[?!.,\s]*$/i.test(
        customerText.trim()
      )
    if (
      isIngredientFollowupConfirm ||
      /^[¿¡\s]*(?:(?:and|y|disculp[ae]|excuse\s+me|sorry)[,\s]+)*(?:what(?:'s|\s+does|\s+do|\s+is)\s+(?:it|that|this|(?:the|a|an|your)\s+(?:regular|super|milanesa)?\s*(?:quesadillas?|burritos?|tortas?|mulitas?|sopes?|tacos?|platos?|plates?|super\s+nachos|nachos?))\s+(?:have|come\s+with|include)(?:\s+(?:in|on)\s+(?:it|them))?|what(?:'s|\s+is|\s+comes|\s+goes)\s+(?:in|on)\s+(?:it|that|this|(?:the|a|an|your)?\s*(?:regular|super|milanesa)?\s*(?:quesadillas?|burritos?|tortas?|mulitas?|sopes?|tacos?|platos?|plates?|super\s+nachos|nachos?))|qu[eé]\s+(?:lleva[sn]?|trae[sn]?|tiene[sn]?|incluye[sn]?)(?:\s+(?:la|el|los|las|un|una)?\s*(?:regular(?:es)?|s[uú]per)?\s*(?:quesadillas?|burritos?|tortas?|mulitas?|sopes?|tacos?|platos?|plates?|super\s+nachos|nachos?)(?:\s+(?:regular(?:es)?|s[uú]per))?(?:\s+de\s+(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas|milanesa|jam[oó]n|salchicha))?(?:\s+(?:regular(?:es)?|s[uú]per))?)?)[?!.,\s]*$/i.test(
        customerText.trim()
      )
    ) {
      const targetText = norm
      const lastFoodLine = [...this.order.lines].reverse().find((l) => !ANY_DRINK_LINE_RE.test(l.name))
      const refName = /quesadilla/.test(targetText)
        ? /super/.test(targetText) ? 'super quesadilla' : 'quesadilla'
        : /burrito/.test(targetText)
          ? /super/.test(targetText) ? 'super burrito' : 'burrito'
          : /torta/.test(targetText)
            ? 'torta'
            : /mulita/.test(targetText)
              ? /super/.test(targetText) ? 'super mulita' : 'mulita'
              : /sope/.test(targetText)
                ? 'sope'
                : /nacho/.test(targetText)
                  ? 'super nachos'
                  : /\b(?:platos?|plates?)\b/.test(targetText) && !/taco\s+plate|plato\s+de\s+(?:3|tres)\s+tacos/.test(targetText)
                    ? (/milanesa/.test(targetText) ? 'plato milanesa' : 'plato')
                    : /taco/.test(targetText)
                      ? 'taco'
                      : (lastFoodLine?.name || '').toLowerCase()
      const desc = /super\s+quesadilla/.test(refName)
        ? this.lang === 'en'
          ? 'Our super quesadilla comes with your choice of meat, melted Monterey Jack cheese, guacamole, and sour cream in a flour tortilla. Onion, cilantro, and salsas come on the side. Anything else?'
          : 'La super quesadilla lleva carne a elegir, queso Monterey Jack derretido, guacamole y crema en tortilla de harina. La cebolla, el cilantro y las salsas van aparte. ¿Algo más?'
        : /quesadilla/.test(refName)
          ? this.lang === 'en'
            ? 'Our regular quesadilla comes with your choice of meat and melted Monterey Jack cheese in a flour tortilla. Onion, cilantro, and salsas come on the side. Anything else?'
            : 'La quesadilla regular lleva carne a elegir y queso Monterey Jack derretido en tortilla de harina. La cebolla, el cilantro y las salsas van aparte. ¿Algo más?'
          : /super\s+burrito/.test(refName)
            ? this.lang === 'en'
              ? 'Our super burrito comes with your choice of meat, rice, beans, Monterey Jack cheese, sour cream, and guacamole in a flour tortilla. Onion, cilantro, and salsas come on the side. Anything else?'
              : 'El super burrito lleva carne a elegir, arroz, frijoles, queso Monterey Jack, crema y guacamole en tortilla de harina. La cebolla, el cilantro y las salsas van aparte. ¿Algo más?'
            : /burrito/.test(refName)
              ? this.lang === 'en'
                ? 'Our regular burrito comes with your choice of meat, rice, and beans in a flour tortilla. Onion, cilantro, and salsas come on the side. Anything else?'
                : 'El burrito regular lleva carne a elegir, arroz y frijoles en tortilla de harina. La cebolla, el cilantro y las salsas van aparte. ¿Algo más?'
              : /torta/.test(refName)
                ? this.lang === 'en'
                  ? 'Our torta comes with your choice of meat, mayo, beans, avocado, lettuce, tomato, and queso fresco. Anything else?'
                  : 'La torta lleva carne a elegir, mayonesa, frijoles, aguacate, lechuga, tomate y queso fresco. ¿Algo más?'
                : /super\s+mulita/.test(refName)
                  ? this.lang === 'en'
                    ? 'Our super mulita comes with your choice of meat, Monterey Jack cheese, guacamole, and sour cream between two corn tortillas. Anything else?'
                    : 'La super mulita lleva carne a elegir, queso Monterey Jack, guacamole y crema entre dos tortillas de maíz. ¿Algo más?'
                  : /mulita/.test(refName)
                    ? this.lang === 'en'
                      ? 'Our regular mulita comes with your choice of meat and Monterey Jack cheese between two corn tortillas. Anything else?'
                      : 'La mulita regular lleva carne a elegir y queso Monterey Jack entre dos tortillas de maíz. ¿Algo más?'
                    : /sope/.test(refName)
                      ? this.lang === 'en'
                        ? 'Our sope comes with your choice of meat, beans, queso fresco, and sour cream — lettuce is free on request, and onion, cilantro, and salsas come on the side. Anything else?'
                        : 'El sope lleva carne a elegir, frijoles, queso fresco y crema; si gusta lechuga va gratis, y la cebolla, el cilantro y las salsas van aparte. ¿Algo más?'
                      : /nacho/.test(refName)
                        ? this.lang === 'en'
                          ? 'Our super nachos come with tortilla chips, your choice of meat, beans, nacho cheese, sour cream, guacamole, and jalapeños. Anything else?'
                          : 'Los super nachos llevan totopos, carne a elegir, frijoles, queso amarillo, crema, guacamole y jalapeños. ¿Algo más?'
                        : /plato/.test(refName)
                          ? /milanesa/.test(refName)
                            ? this.lang === 'en'
                              ? 'Our milanesa plate comes with breaded steak, rice, beans, a small side salad of lettuce and tomato, and corn or flour tortillas. Anything else?'
                              : 'El plato de milanesa lleva milanesa de res, arroz, frijoles, una pequeña ensalada de lechuga y tomate, y tortillas de maíz o de harina. ¿Algo más?'
                            : this.lang === 'en'
                              ? 'Our plate comes with your choice of meat, rice, beans, guacamole, a small side salad of lettuce and tomato, and corn or flour tortillas. Anything else?'
                              : 'El plato lleva carne a elegir, arroz, frijoles, guacamole, una pequeña ensalada de lechuga y tomate, y tortillas de maíz o de harina. ¿Algo más?'
                          : /taco/.test(refName)
                            ? this.lang === 'en'
                              ? 'Our regular tacos come with just meat and tortilla — onion, cilantro, and salsas are free on the side. Anything else?'
                              : 'Los tacos regulares llevan solo carne y tortilla; la cebolla, el cilantro y las salsas van gratis aparte. ¿Algo más?'
                            : ''
      if (desc) {
        toolsExecuted.push('fast:dish_ingredients')
        return this.finishTurn(desc, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }

    // ─── FAST-PATH #1e5b (v1.6.31 #945): pregunta general de menú ("¿Qué es lo que hay?", "¿Qué tienen?", "What do you have?") en 0 ms (cero "al carbón", cero saludo de tarde a las 8 PM) ───
    if (
      !this.pending &&
      this.order.lines.length === 0 &&
      /^(?:(?:hola|hello|hi|buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches|disculp[ae]|excuse\s+me|sorry|uh|um)[,\s]+)*(?:¿?qu[eé]\s+(?:es\s+lo\s+que\s+)?(?:hay|tienen|venden|manejan|ofrecen)(?:\s+(?:hoy|de\s+comer|en\s+el\s+men[uú]))?\??(?:\s*¿?es\s+todo\??)?|(?:quiero|quisiera|busco)\s+(?:algo\s+de\s+)?(?:comida|comer)|i\s+want\s+(?:some\s+)?food|what\s+(?:do\s+you\s+(?:have|serve|sell)|is\s+on\s+the\s+menu|'?s\s+on\s+the\s+menu)\??)[?!.,\s]*$/i.test(
        customerText.trim()
      )
    ) {
      toolsExecuted.push('fast:general_menu_overview')
      const reply =
        this.lang === 'en'
          ? 'We have tacos, burritos, tortas, quesadillas, mulitas, sopes, super nachos, and meat plates freshly cooked on the grill, plus aguas frescas, champurrado, and coffee. What can I get started for you?'
          : 'Con gusto, tenemos tacos, burritos, tortas, quesadillas, mulitas, sopes, super nachos y platos de carne recién hecha a la plancha, además de aguas frescas, champurrado y café. ¿Qué le gustaría ordenar?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #1e6 (v1.6.52, prueba Roque 16:21:03 PT): horarios de HOY y festivos (incl. "el 31" corto) en 0 ms, cero alucinación "11 PM" y cero repetición "¿Cuántos tacos?" ───
    {
      const ptNow = getPacificTimeContext(this.getSessionNow())
      const hourTopicRe = /\b(?:hora(?:s|rio)?|cierr\w*|cerr\w*|abr(?:e|en|ir|imos)?|abiert\w*|trabaj\w*|open(?:ing|s)?|clos(?:e|es|ing|ed)|hours?|schedule)\b/i
      const holidayTriggerRe =
        /\b(?:(?:el\s+)?31(?:\s+de\s+diciembre)?|dec(?:ember|\.)?\s*31(?:st)?|fin\s+de\s+a[ñn]o|new\s+year'?s?\s+eve|(?:el\s+)?(?:1ro|1|primero)\s+de\s+enero|jan(?:uary|\.)?\s*1(?:st)?|a[ñn]o\s+nuevo|new\s+year'?s?\s+day|(?:el\s+)?24\s+de\s+diciembre|dec(?:ember|\.)?\s*24(?:th)?|nochebuena|christmas\s+eve|(?:el\s+)?25\s+de\s+diciembre|dec(?:ember|\.)?\s*25(?:th)?|navidad|christmas\s+day|thanksgiving|acci[oó]n\s+de\s+gracias|black\s+friday|viernes\s+santo|good\s+friday)\b/i
      const isHoursOrHolidayQ =
        hourTopicRe.test(customerText) &&
        !/\b(?:tacos?|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?|platos?|bebidas?|drinks?|soda|horchata|jamaica|champurrado|caf[eé]|coffee|desayuno|breakfast|huevo|eggs?)\b/i.test(
          customerText
        )
      if (isHoursOrHolidayQ) {
        const fmtHr12 = (t?: string | null): string => {
          if (!t) return ''
          const [hh, mm] = String(t).split(':')
          let h = Number(hh)
          const min = (mm || '00').slice(0, 2)
          if (!Number.isFinite(h)) return ''
          const suffix = h >= 12 ? 'PM' : 'AM'
          h = h % 12 || 12
          return `${h}:${min} ${suffix}`
        }
        const minus1Hr = (t?: string | null): string => {
          if (!t) return ''
          const [hh, mm] = String(t).split(':')
          const h = Number(hh)
          if (!Number.isFinite(h)) return ''
          return `${String((h + 23) % 24).padStart(2, '0')}:${(mm || '00').slice(0, 2)}`
        }
        const resolveRuleForDate = (iso: string) => {
          const base = getOfficialStoreHolidaySchedule(iso)
          const sortedOv = [...this.specialHoursRows]
            .filter((r) => r.event_date === iso)
            .sort((a, b) => (a.store_id ? 1 : 0) - (b.store_id ? 1 : 0))
          const ov = sortedOv.length > 0 ? sortedOv[sortedOv.length - 1] : null
          if (ov) {
            return {
              event_date: iso,
              nameEs: ov.holiday_name || base?.holiday_name_es || iso,
              nameEn: ov.holiday_name || base?.holiday_name_en || iso,
              is_closed: Boolean(ov.is_closed),
              open_time: ov.open_time,
              close_time: ov.close_time,
            }
          }
          if (base) {
            return {
              event_date: iso,
              nameEs: base.holiday_name_es,
              nameEn: base.holiday_name_en,
              is_closed: Boolean(base.is_closed),
              open_time: base.open_time,
              close_time: base.close_time,
            }
          }
          return null
        }
        const nextOccurMmDd = (mm: number, dd: number): string => {
          const curY = Number(ptNow.dateIso.slice(0, 4))
          const cand = `${curY}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`
          return cand >= ptNow.dateIso ? cand : `${curY + 1}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`
        }
        const isCentralStore = Number(this.params.storeId) === 6
        const tailFollow =
          this.order.lines.length > 0
            ? this.nextTailPrompt()
            : this.lang === 'en'
              ? 'What can I get started for you?'
              : '¿En qué le puedo ayudar?'
        const addDaysIso = (baseIso: string, deltaDays: number): string => {
          const [by, bm, bd] = baseIso.split('-').map(Number)
          const dt = new Date(Date.UTC(by, bm - 1, bd + deltaDays, 12, 0, 0))
          return dt.toISOString().slice(0, 10)
        }
        const scrubbedTimeOfDayText = customerText
          .replace(/\b(?:por|en|de)\s+la\s+ma[ñn]ana\b/gi, ' ')
          .replace(/\b(?:esta|esa)\s+ma[ñn]ana\b/gi, ' ')
        let relOffsetDays: number | null = null
        let relPrefixEs = ''
        let relPrefixEn = ''
        if (/\b(?:pasado\s+ma[ñn]ana|day\s+after\s+tomorrow)\b/i.test(scrubbedTimeOfDayText)) {
          relOffsetDays = 2
          relPrefixEs = 'Pasado mañana'
          relPrefixEn = 'The day after tomorrow'
        } else if (/\b(?:ma[ñn]ana|tomorrow)\b/i.test(scrubbedTimeOfDayText)) {
          relOffsetDays = 1
          relPrefixEs = 'Mañana'
          relPrefixEn = 'Tomorrow'
        } else if (!/\b(?:hoy|today|tonight|esta\s+noche)\b/i.test(scrubbedTimeOfDayText)) {
          const weekdayDefs: ReadonlyArray<{ idx: number; re: RegExp; es: string; en: string }> = [
            { idx: 0, re: /\b(?:domingos?|sundays?)\b/i, es: 'El domingo', en: 'On Sunday' },
            { idx: 1, re: /\b(?:lunes|mondays?)\b/i, es: 'El lunes', en: 'On Monday' },
            { idx: 2, re: /\b(?:martes|tuesdays?)\b/i, es: 'El martes', en: 'On Tuesday' },
            { idx: 3, re: /\b(?:mi[eé]rcoles|wednesdays?)\b/i, es: 'El miércoles', en: 'On Wednesday' },
            { idx: 4, re: /\b(?:jueves|thursdays?)\b/i, es: 'El jueves', en: 'On Thursday' },
            { idx: 5, re: /\b(?:viernes|fridays?)\b/i, es: 'El viernes', en: 'On Friday' },
            { idx: 6, re: /\b(?:s[aá]bados?|saturdays?)\b/i, es: 'El sábado', en: 'On Saturday' },
          ]
          const wHit = weekdayDefs.find((w) => w.re.test(scrubbedTimeOfDayText))
          if (wHit) {
            const [cy, cm, cd] = ptNow.dateIso.split('-').map(Number)
            const curDay = new Date(Date.UTC(cy, cm - 1, cd, 12, 0, 0)).getUTCDay()
            relOffsetDays = (wHit.idx - curDay + 7) % 7 || 7
            relPrefixEs = wHit.es
            relPrefixEn = wHit.en
          }
        }
        const hMatch = holidayTriggerRe.exec(customerText)
        let targetIso: string | null = null
        if (hMatch) {
          const hNorm = normalizeKoreText(hMatch[0])
          if (/31|fin de ano|new year'?s? eve/.test(hNorm)) targetIso = nextOccurMmDd(12, 31)
          else if (/enero|jan|ano nuevo|new year'?s? day/.test(hNorm)) targetIso = nextOccurMmDd(1, 1)
          else if (/24|nochebuena|christmas eve/.test(hNorm)) targetIso = nextOccurMmDd(12, 24)
          else if (/25|navidad|christmas day/.test(hNorm)) targetIso = nextOccurMmDd(12, 25)
          else {
            const up = getUpcomingOfficialStoreHolidays(ptNow.dateIso, 365)
            const key = /thanksgiving|accion de gracias/.test(hNorm)
              ? 'thanksgiving'
              : /black friday/.test(hNorm)
                ? 'day_after_thanksgiving'
                : 'good_friday'
            targetIso = up.find((u) => u.holiday_key === key)?.event_date || null
          }
        } else if (relOffsetDays !== null) {
          targetIso = addDaysIso(ptNow.dateIso, relOffsetDays)
        }
        if (targetIso) {
          const rule = resolveRuleForDate(targetIso)
          const [ry, rm, rd] = targetIso.split('-').map(Number)
          const rDayIdx = new Date(Date.UTC(ry, rm - 1, rd, 12, 0, 0)).getUTCDay()
          const rDayEs = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'][rDayIdx]
          const rDayEn = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][rDayIdx]
          const weeklyArr = Array.isArray(this.store?.weeklyHours)
            ? (this.store!.weeklyHours as Array<{ day?: number; open?: string; close?: string }>)
            : []
          const wRow = weeklyArr.find((w) => Number(w.day) === rDayIdx)
          if (rule) {
            let msg = ''
            const cleanHolidayEs = rule.nameEs.replace(/^(.+?)\s*\(([^)]+)\)\s*$/, '$1 ($2)')
            const esLead = relPrefixEs
              ? `${relPrefixEs} (${cleanHolidayEs})`
              : /\(([^)]+)\)/.test(rule.nameEs)
                ? `En ${rule.nameEs.replace(/^(.+?)\s*\(([^)]+)\)\s*$/, '$1, el $2,')}`
                : `El ${rule.nameEs}`
            const enLead = relPrefixEn ? `${relPrefixEn}, on ${rule.nameEn},` : `On ${rule.nameEn},`
            if (rule.is_closed) {
              msg =
                this.lang === 'en'
                  ? `${enLead} we are closed all day. ${tailFollow}`
                  : `${esLead} estamos cerrados todo el día. ${tailFollow}`
            } else if (!rule.open_time && rule.close_time) {
              const c12 = fmtHr12(rule.close_time)
              const open12 = fmtHr12(wRow?.open)
              const bothNoteEs = isCentralStore ? ' (Comedor y Drive-Thru)' : ''
              const bothNoteEn = isCentralStore ? ' (dining room and Drive-Thru)' : ''
              msg =
                this.lang === 'en'
                  ? `${enLead} we${open12 ? ` open at ${open12} and` : ''} close early at ${c12}${bothNoteEn}. ${tailFollow}`
                  : `${esLead}${open12 ? ` abrimos a las ${open12} y` : ''} cerramos temprano a las ${c12}${bothNoteEs}. ${tailFollow}`
            } else if (rule.open_time && !rule.close_time) {
              const o12 = fmtHr12(rule.open_time)
              msg =
                this.lang === 'en'
                  ? `${enLead} we open late at ${o12} and follow regular closing hours. ${tailFollow}`
                  : `${esLead} abrimos tarde a las ${o12} y cerramos en horario regular. ${tailFollow}`
            } else {
              msg =
                this.lang === 'en'
                  ? `${enLead} our hours are ${fmtHr12(rule.open_time)} to ${fmtHr12(rule.close_time)}. ${tailFollow}`
                  : `${esLead} abrimos de ${fmtHr12(rule.open_time)} a ${fmtHr12(rule.close_time)}. ${tailFollow}`
            }
            toolsExecuted.push(`fast:holiday_hours(${targetIso})`)
            return this.finishTurn(msg, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
          if (relOffsetDays !== null && wRow?.close) {
            const dtClose12 = fmtHr12(wRow.close)
            const open12 = fmtHr12(wRow.open)
            const diningClose12 = isCentralStore ? fmtHr12(minus1Hr(wRow.close)) : dtClose12
            const esLeadReg = relOffsetDays <= 2 ? `${relPrefixEs} ${rDayEs}` : relPrefixEs
            const enLeadReg = relOffsetDays <= 2 ? `${relPrefixEn} (${rDayEn})` : relPrefixEn
            const msg =
              this.lang === 'en'
                ? isCentralStore
                  ? `${enLeadReg}, our Drive-Thru is open${open12 ? ` from ${open12}` : ''} until ${dtClose12}, and the dining room closes at ${diningClose12}. ${tailFollow}`
                  : `${enLeadReg}, we are open${open12 ? ` from ${open12}` : ''} until ${dtClose12}. ${tailFollow}`
                : isCentralStore
                  ? `${esLeadReg}, nuestro Drive-Thru abre${open12 ? ` de ${open12}` : ''} hasta las ${dtClose12} y el comedor cierra a la${diningClose12.startsWith('1:') ? '' : 's'} ${diningClose12}. ${tailFollow}`
                  : `${esLeadReg}, abrimos${open12 ? ` de ${open12}` : ''} hasta las ${dtClose12}. ${tailFollow}`
            toolsExecuted.push(`fast:relative_day_hours(${targetIso})`)
            return this.finishTurn(msg, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
        }
        const asksTodayHours =
          /\b(?:hoy|today|tonight|esta\s+noche|ahorita|right\s+now|van\s+a\s+cerrar|a\s+qu[eé]\s+hora\s+(?:cierr|cerr|abr)|what\s+time\s+do\s+you\s+(?:close|open)|when\s+do\s+you\s+(?:close|open)|are\s+you\s+(?:still\s+)?open)\b/i.test(
            customerText
          )
        if (asksTodayHours && !hMatch) {
          const todayOv = resolveRuleForDate(ptNow.dateIso)
          const [ty, tm, td] = ptNow.dateIso.split('-').map(Number)
          const tDay = new Date(Date.UTC(ty, tm - 1, td, 12, 0, 0)).getUTCDay()
          const dayEs = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'][tDay]
          const dayEn = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][tDay]
          const weeklyArr = Array.isArray(this.store?.weeklyHours)
            ? (this.store!.weeklyHours as Array<{ day?: number; open?: string; close?: string }>)
            : []
          const wToday = weeklyArr.find((w) => Number(w.day) === tDay)
          if (todayOv?.is_closed) {
            const msg =
              this.lang === 'en'
                ? `Today is ${todayOv.nameEn} and we are closed all day. ${tailFollow}`
                : `Hoy es ${todayOv.nameEs} y estamos cerrados todo el día. ${tailFollow}`
            toolsExecuted.push('fast:today_hours_closed')
            return this.finishTurn(msg, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
          const dtCloseRaw = todayOv?.close_time || wToday?.close || null
          const openRaw = todayOv?.open_time || wToday?.open || null
          if (dtCloseRaw) {
            const dtClose12 = fmtHr12(dtCloseRaw)
            const open12 = fmtHr12(openRaw)
            const isEarlyHolidayClose = Boolean(todayOv?.close_time)
            const diningClose12 = isCentralStore && !isEarlyHolidayClose ? fmtHr12(minus1Hr(dtCloseRaw)) : dtClose12
            const msg =
              this.lang === 'en'
                ? isCentralStore && !isEarlyHolidayClose
                  ? `Today (${dayEn}), our Drive-Thru closes at ${dtClose12} and the dining room closes at ${diningClose12}. ${tailFollow}`
                  : `Today (${dayEn}), we are open ${open12 ? `from ${open12} ` : ''}until ${dtClose12}${isCentralStore ? ' (dining room and Drive-Thru)' : ''}. ${tailFollow}`
                : isCentralStore && !isEarlyHolidayClose
                  ? `Hoy ${dayEs}, nuestro Drive-Thru cierra a las ${dtClose12} y el comedor cierra a la${diningClose12.startsWith('1:') ? '' : 's'} ${diningClose12}. ${tailFollow}`
                  : `Hoy ${dayEs}, estamos abiertos ${open12 ? `de ${open12} ` : ''}hasta las ${dtClose12}${isCentralStore ? ' (Comedor y Drive-Thru)' : ''}. ${tailFollow}`
            toolsExecuted.push('fast:today_hours')
            return this.finishTurn(msg, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
        }
      }
    }

    // ─── FAST-PATH #1e7 (v1.7.0 §D.4 + Bodega): separación limpia entre aceite de parrilla, menú vegetariano y receta oficial de frijoles/manteca ───
    {
      const tailMenuFaq =
        this.order.lines.length > 0
          ? this.nextTailPrompt()
          : this.lang === 'en'
            ? 'What can I get started for you?'
            : '¿Qué le gustaría ordenar?'
      const isDietaryOrMenuQuestion =
        /[?¿]|\b(?:llevan?|contienen?|tienen?|manejan?|traen?|preparan?|cocinan?|guisan|fr[ií]en|usan?|utilizan?|son\s+(?:vegetari\w*|vegan\w*)|qu[eé]\s+(?:tienen?|manejan?|opciones|aceite)|con\s+qu[eé]|cu[aá]les?\s+(?:opciones|tienen?)|hay\s+(?:opciones|tomates?|jitomates?)|what\s+(?:vegetarian|vegan|oil|meatless|options)|which\s+(?:vegetarian|vegan|oil|options)|are\s+(?:they|(?:the|your)\s+beans|there)|is\s+(?:it|that|there)|does\s+(?:it|that)|do\s+you\s+(?:guys\s+)?(?:have|carry|sell|use|cook|offer)|cooked\s+(?:in|with)|made\s+with|fried\s+(?:in|with))\b/i.test(
          customerText
        )
      const mentionsBeansOrLard = /\b(?:frijol\w*|beans?|refrit\w*|refried|molidos?|enteros?|brc|manteca|lard|caldo\s+de\s+pollo|chicken\s+broth)\b/i.test(
        customerText
      )
      const asksCookingOilOnly =
        isDietaryOrMenuQuestion &&
        !mentionsBeansOrLard &&
        /\b(?:aceite|oil|cocinan|guisan|fr[ií]en|parrilla|plancha|fry|cook(?:ed|ing)?)\b/i.test(customerText) &&
        /\b(?:aceite|oil)\b/i.test(customerText)
      if (asksCookingOilOnly) {
        toolsExecuted.push('fast:cooking_oil_truth')
        const reply =
          this.lang === 'en'
            ? `We cook on our flat-top grill using vegetable oil—we don't use pork lard on the grill. Only our refried beans are prepared with pork lard. ${tailMenuFaq}`
            : `En la plancha cocinamos con aceite vegetal, no usamos manteca en la parrilla; únicamente nuestros frijoles refritos llevan manteca de cerdo. ${tailMenuFaq}`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const asksVegetarianOptionsMenu =
        isDietaryOrMenuQuestion &&
        !mentionsBeansOrLard &&
        /\b(?:vegetari\w*|vegan\w*)\b/i.test(customerText) &&
        !/\b(?:add|agregar|dame|deme|quiero|me\s+da|can\s+i\s+get|let\s+me\s+get|give\s+me)\s+(?:un|una|dos|a|an|two)\b/i.test(
          customerText
        )
      if (asksVegetarianOptionsMenu) {
        toolsExecuted.push('fast:vegetarian_menu_options')
        const reply =
          this.lang === 'en'
            ? `For meatless options we have our Veggie Taco, Veggie Burrito, Cheese Quesadilla, Cheese Mulita, Cheese Sope, and Super Nachos with no meat—just keep in mind our refried beans are made with pork lard, while our whole pot beans currently use vegetable oil. ${tailMenuFaq}`
            : `Sin carne manejamos taco vegetariano, burrito vegetariano, quesadilla de queso, mulita de queso, sope de queso y Super Nachos sin carne; solo tome en cuenta que el frijol refrito lleva manteca de cerdo, mientras que el frijol entero de la olla se prepara actualmente con aceite vegetal. ${tailMenuFaq}`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const asksBeansDietary =
        /\b(?:manteca|pork\s+lard|lard|vegetari\w*|vegan\w*|animal\s+products?|productos?\s+animales?|caldo\s+de\s+pollo|chicken\s+broth|aceite\s+vegetal|vegetable\s+oil)\b/i.test(
          customerText
        ) && mentionsBeansOrLard
      if (asksBeansDietary && isDietaryOrMenuQuestion) {
        toolsExecuted.push('fast:beans_lard_official_policy')
        const truth =
          this.lang === 'en'
            ? 'Our mashed or refried beans are prepared with pork lard, so they are not vegetarian or vegan. Our whole pot beans are currently prepared with vegetable oil and will transition to pork lard in the near future without an exact date yet—if you have a strict diet or allergy, please confirm directly at the window today.'
            : 'Nuestros frijoles molidos o refritos se preparan con manteca de cerdo, por lo que no son vegetarianos ni veganos (y no llevan ningún caldo). Los frijoles enteros de la olla actualmente se preparan con aceite vegetal y pasarán a manteca de cerdo próximamente sin fecha exacta todavía; si tiene alguna dieta estricta o alergia, le recomendamos confirmarlo hoy mismo en la ventanilla.'
        return this.finishTurn(`${truth} ${tailMenuFaq}`, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }

      // v1.7.0 (§D.4, #650): CERO alucinación de tomates crudos aparte ("Do you guys have tomatoes?" / "¿Tienen tomate aparte?")
      const asksStandaloneTomatoes =
        !this.pending &&
        /\b(?:tomato(?:es)?|tomates?|jitomates?)\b/i.test(customerText) &&
        !/\b(?:sin|no|without|quitar|quita|hold|take\s+off|leave\s+off)\s+(?:el\s+|la\s+|los\s+|the\s+)?(?:tomato(?:es)?|tomates?|jitomates?)\b/i.test(
          customerText
        ) &&
        !/\b(?:tortas?|platos?|plates?|huevos?\s+(?:a\s+la\s+)?mexicana)\b/i.test(customerText) &&
        (isDietaryOrMenuQuestion ||
          /\b(?:side\s+of\s+tomato(?:es)?|tomato(?:es)?\s+on\s+the\s+side|tomates?\s+aparte|rodajas?\s+de\s+tomate|sliced\s+tomato(?:es)?)\b/i.test(
            customerText
          ))
      if (asksStandaloneTomatoes) {
        toolsExecuted.push('fast:no_raw_tomatoes_side_truth')
        const reply =
          this.lang === 'en'
            ? `We don't have raw chopped or sliced tomatoes on the side—tomato only comes on our tortas and meat plates. On the side we do have fresh onions and cilantro, limes, salsas, grilled onions and jalapeños, and pickled jalapeños. ${tailMenuFaq}`
            : `Disculpe, no manejamos tomate picado ni en rebanadas aparte; el tomate solo viene en nuestras tortas y platos. Aparte con gusto tenemos cebolla y cilantro, limones, salsas, cebolla asada con chiles y chiles en vinagre. ${tailMenuFaq}`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }

      // v1.7.0 (§D.4): Tripa descontinuada permanentemente -> informar con cortesía y ofrecer carnes activas sin sustituir!
      if (!this.pending && /\b(?:tripas?|tripes?|tripitas?)\b/i.test(customerText)) {
        toolsExecuted.push('fast:discontinued_tripa_truth')
        const reply =
          this.lang === 'en'
            ? `Sorry, we don't carry tripa on our menu. We have carne asada, al pastor, chicken, carnitas, cabeza, lengua, buche, and chorizo—which one would you like?`
            : `Disculpe, no manejamos tripa en Tacos Gavilan. Tenemos carne asada, al pastor, pollo, carnitas, cabeza, lengua, buche y chorizo — ¿de cuál le gustaría?`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }

      // v1.7.0 (§D.4, #167 #06): Aceptación inmediata de Champurrado To-Go Box (96oz, $27.89) tras ofrecerla en "large champurrado"
      if (
        this.offeredChampurradoBoxLineId &&
        !this.pending &&
        /^(?:(?:oh|ah|ok|okay|yes|yeah|si|s[ií]|sure|claro)\s*[,!.]*\s*)*(?:(?:can|could|may)\s+i\s+(?:get|have|do)\s+(?:one|1|that|the\s+box|that\s+box)|(?:i'?ll\s+take|give\s+me|let\s+me\s+get)\s+(?:one|that|the\s+box|that\s+box)|(?:me\s+da(?:s)?|dame|deme|quiero|ponme)\s+(?:una|uno|esa|la\s+caja|esa\s+caja|una\s+caja))(?:\s*,?\s*(?:please|por\s+favor|thanks|gracias))*[.!?]*$/i.test(
          customerText.trim()
        )
      ) {
        const cupLine = this.order.lines.find((l) => l.lineId === this.offeredChampurradoBoxLineId)
        const boxOut = cupLine
          ? applyKoreTool(
              this.order,
              this.menu,
              'update_item',
              { line_id: cupLine.lineId, item_name: 'Champurrado To-Go Box (96oz)', quantity: 1 },
              this.buildToolOpts('Champurrado To-Go Box (96oz)')
            )
          : applyKoreTool(
              this.order,
              this.menu,
              'add_item',
              { item_name: 'Champurrado To-Go Box (96oz)', quantity: 1 },
              this.buildToolOpts('Champurrado To-Go Box (96oz)')
            )
        if (boxOut.result.ok) {
          this.order = boxOut.state
          this.offeredChampurradoBoxLineId = null
          this.hadCorrectionOrEditInSession = true
          toolsExecuted.push('update_item:accepted_champurrado_box_96oz')
          const reply =
            this.lang === 'en'
              ? `${this.nextAck('en')}, upgraded to one 96-ounce Champurrado To-Go Box with six cups. ${this.nextTailPrompt()}`
              : `${this.nextAck('es')}, se lo cambié a una caja de champurrado para llevar de 96 onzas con seis vasos. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }

      // v1.7.0 (§D.4): $1.59 Orden de Tortillas (Tortilla de Maiz / Orden Harina) vs $4.49/$6.69 Docena (Dz. Tortillas Maiz / Harina)
      if (
        !this.pending &&
        !CUSTOMER_QUESTION_RE.test(customerText) &&
        /\btortillas?\b/i.test(norm) &&
        !/\b(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|huevos?|chilaquiles|dorad[ao]s?|sin\s+grasa|no\s+grasa)\b/i.test(
          norm
        ) &&
        !/\b(?:y\s+(?:un|una|dos|tres|\d+)|and\s+(?:a|an|two|three|\d+))\b/i.test(norm)
      ) {
        const isDozenTortillas = /\b(?:docenas?|dozens?|dz|12|doce|twelve)\b/i.test(norm)
        const isOrderTortillas = /\b(?:[oó]rden(?:es)?|orders?|paquetitos?|sides?)\s+(?:de\s+|of\s+)?tortillas?\b/i.test(customerText) || !isDozenTortillas
        const tortQtyHit = /\b(\d+|un[ao]?|dos|tres|cuatro|cinco|seis|one|two|three|four|five|six)\s+(?:docenas?|dozens?|[oó]rden(?:es)?|orders?|paquetitos?|sides?)\b/i.exec(
          norm
        )
        const tortQtyRaw = tortQtyHit ? tortQtyHit[1].toLowerCase() : ''
        const tortQty = tortQtyRaw ? Math.max(1, NUMBER_WORD_MAP[tortQtyRaw] ?? (Number.parseInt(tortQtyRaw, 10) || 1)) : 1
        const wantsCornT = /\b(?:maiz|mais|corn)\b/i.test(norm)
        const wantsFlourT = /\b(?:harina|flour)\b/i.test(norm)
        if (isDozenTortillas && wantsCornT !== wantsFlourT) {
          const dzSku = wantsFlourT ? 'Dz. Tortillas Harina' : 'Dz. Tortillas Maiz'
          const dzOut = applyKoreTool(
            this.order,
            this.menu,
            'add_item',
            { item_name: dzSku, quantity: tortQty },
            this.buildToolOpts(dzSku)
          )
          if (dzOut.result.ok) {
            this.order = dzOut.state
            toolsExecuted.push(`add_item:dozen_tortillas(${tortQty}x ${dzSku})`)
            const spoken = formatKoreSpokenOrderReadback(
              { ...this.order, lines: [this.order.lines[this.order.lines.length - 1]] },
              { lang: this.lang, includeTotal: false }
            ).itemsReadback
            return this.finishTurn(`${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}`, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
        } else if (isOrderTortillas && /\b(?:[oó]rden(?:es)?|orders?|side)\b/i.test(norm)) {
          if (wantsCornT !== wantsFlourT) {
            const ordSku = wantsFlourT ? 'Orden Harina' : 'Tortilla de Maiz'
            const ordOut = applyKoreTool(
              this.order,
              this.menu,
              'add_item',
              { item_name: ordSku, quantity: tortQty },
              this.buildToolOpts(ordSku)
            )
            if (ordOut.result.ok) {
              this.order = ordOut.state
              toolsExecuted.push(`add_item:orden_tortillas(${tortQty}x ${ordSku})`)
              const labelEs = wantsFlourT
                ? tortQty > 1 ? `${tortQty} órdenes de tortillas de harina` : 'una orden de tortillas de harina'
                : tortQty > 1 ? `${tortQty} órdenes de tortillas de maíz` : 'una orden de tortillas de maíz'
              const labelEn = wantsFlourT
                ? tortQty > 1 ? `${tortQty} orders of flour tortillas` : '1 order of flour tortillas'
                : tortQty > 1 ? `${tortQty} orders of corn tortillas` : '1 order of corn tortillas'
              return this.finishTurn(
                `${this.nextAck(this.lang)}, ${this.lang === 'en' ? labelEn : labelEs}. ${this.nextTailPrompt()}`,
                toolsExecuted,
                false,
                undefined,
                true,
                t0,
                customerAskedOunces,
                askedTotal
              )
            }
          } else if (!wantsCornT && !wantsFlourT) {
            this.pending = {
              kind: 'tortilla',
              rawDishName: 'Orden de Tortillas',
              quantity: tortQty,
              askedAtMs: Date.now(),
            }
            toolsExecuted.push(`clarify:orden_tortillas_type(${tortQty}x)`)
            const reply =
              this.lang === 'en'
                ? 'Would you like corn or flour tortillas for your side order?'
                : '¿Su orden de tortillas la prefiere de maíz o de harina?'
            return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
        }
      }

      // v1.7.0 (§D.4, #153): "<N> platos, <M> tacos en cada plato" = N*M Tacos + Taco separator (JAMÁS Taco Plate $9.69!)
      if (!this.pending && !CUSTOMER_QUESTION_RE.test(customerText)) {
        const nPlatesMTacosMatch =
          /\b(\d+|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|two|three|four|five|six|seven|eight|nine|ten)\s+(?:platos?|plates?)\b[^.!?]{0,40}?\b(\d+|un[ao]?|dos|tres|cuatro|cinco|seis|one|two|three|four|five|six)\s+tacos?\b[^.!?]{0,35}?\b(?:en\s+cada\s+(?:plato|uno)|por\s+plato|cada\s+plato|(?:on|in)\s+each(?:\s+plate)?|per\s+plate|each\s+plate)\b/i.exec(
            norm
          ) ||
          /\b(\d+|un[ao]?|dos|tres|cuatro|cinco|seis|one|two|three|four|five|six)\s+tacos?\b[^.!?]{0,35}?\b(?:en\s+cada\s+plato|(?:on|in)\s+each\s+plate|per\s+plate)\b[^.!?]{0,35}?\b(\d+|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|two|three|four|five|six|seven|eight|nine|ten)\s+(?:platos?|plates?)\b/i.exec(
            norm
          )
        if (nPlatesMTacosMatch) {
          const isTacosFirst = /tacos?\b/i.test(nPlatesMTacosMatch[0].split(/\s+/).slice(0, 3).join(' '))
          const rawPlatesTok = (isTacosFirst ? nPlatesMTacosMatch[2] : nPlatesMTacosMatch[1]).toLowerCase()
          const rawPerPlateTok = (isTacosFirst ? nPlatesMTacosMatch[1] : nPlatesMTacosMatch[2]).toLowerCase()
          const nPlates = NUMBER_WORD_MAP[rawPlatesTok] ?? Number.parseInt(rawPlatesTok, 10)
          const mPerPlate = NUMBER_WORD_MAP[rawPerPlateTok] ?? Number.parseInt(rawPerPlateTok, 10)
          if (Number.isFinite(nPlates) && nPlates >= 2 && Number.isFinite(mPerPlate) && mPerPlate >= 1) {
            const totalTacos = nPlates * mPerPlate
            const sepNote = `Taco separator — ${nPlates} platos (${mPerPlate} tacos por plato)`
            const turnMeats = findUnavailableMeatsInText(customerText).length === 0 ? extractCanonicalMeats(customerText) : []
            if (turnMeats.length === 1) {
              const tacoMods = extractTurnExplicitModifiersForItem(customerText, `Taco ${turnMeats[0]}`, this.findMenuItem(`Taco ${turnMeats[0]}`))
              const tOut = applyKoreTool(
                this.order,
                this.menu,
                'add_item',
                { item_name: `Taco ${turnMeats[0]}`, quantity: totalTacos, modifiers: tacoMods, notes: sepNote },
                this.buildToolOpts(customerText)
              )
              if (tOut.result.ok) {
                this.order = tOut.state
                const addedL = this.order.lines[this.order.lines.length - 1]
                if (addedL) {
                  this.lastAddedLineId = addedL.lineId
                  this.lastAddedAtMs = Date.now()
                }
                toolsExecuted.push(`add_item:n_plates_m_tacos(${totalTacos}x Taco ${turnMeats[0]} [${nPlates}x${mPerPlate}])`)
                const reply =
                  this.lang === 'en'
                    ? `${this.nextAck('en')}, ${totalTacos} ${turnMeats[0].toLowerCase()} tacos separated across ${nPlates} plates with ${mPerPlate} tacos each. ${this.nextTailPrompt()}`
                    : `${this.nextAck('es')}, ${totalTacos} tacos de ${turnMeats[0].toLowerCase()} repartidos en ${nPlates} platos de ${mPerPlate} tacos cada uno. ${this.nextTailPrompt()}`
                return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
              }
            } else if (turnMeats.length === 0) {
              this.pending = {
                kind: 'meat',
                rawDishName: 'Taco',
                quantity: totalTacos,
                notes: sepNote,
                askedAtMs: Date.now(),
              }
              toolsExecuted.push(`clarify:n_plates_m_tacos_meat(${totalTacos}x [${nPlates}x${mPerPlate}])`)
              const reply =
                this.lang === 'en'
                  ? `Sure, ${totalTacos} tacos separated across ${nPlates} plates with ${mPerPlate} tacos each — which meat would you like?`
                  : `Claro, ${totalTacos} tacos repartidos en ${nPlates} platos de ${mPerPlate} tacos cada uno — ¿de qué carne los prefiere?`
              return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
            }
          }
        }
      }
    }

    // ─── FAST-PATH #1e4 (v1.6.28 #b79b361d + v1.6.38 #1474): frustración repetida ("no, no, no") tras un error previo -> handoff inmediato (NUNCA cuando es auto-corrección nombrando bebida/platillo como "no, no, no, a jamaica") ───
    const isSelfRepairWithMenuNoun =
      /\bno[\s,.]+no[\s,.]+no\b/i.test(customerText) &&
      (EXTRA_DISH_ONLY_RE.test(customerText) || ANY_DRINK_LINE_RE.test(norm)) &&
      !/\b(?:ya\s+me\s+hart[eé]|put\s+a\s+person)\b/i.test(customerText)
    if (
      this.sessionErrorOrCorrectionCount >= 1 &&
      !isSelfRepairWithMenuNoun &&
      /\b(?:no[\s,.]+no[\s,.]+no|ya\s+me\s+hart[eé]|put\s+a\s+person)\b/i.test(customerText)
    ) {
      toolsExecuted.push('handoff:customer_frustration')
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
        { shouldHandoffToCashier: true, handoffReason: 'customer_frustration' }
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

    // ─── FAST-PATH #1g2 (v1.6.36, Orden #1161): Orden o recapitulación con split parcial en la misma frase ("Three asada tacos, two with jack cheese") ───
    // Si el carrito ya tiene exactamente N de ese platillo (en 1 o 2 líneas), reconcilia/confirma en 0 ms SIN duplicar N -> 2N; si está vacío, agrega (N-M) + M[mod] en 0 ms.
    if (!this.pending && !/^(?:y|and|also|plus|tambi[eé]n)\b/i.test(norm) && !ADDITIVE_QTY_CUE_RE.test(norm)) {
      const inlineSplitMatch =
        /^(?:(?:so|entonces|o\s+sea|ser[ií]an|son|that'?s|ok(?:ay)?|well)\s*,?\s*)?(?:(?:can\s+i\s+(?:have|get|do)|could\s+i\s+(?:have|get)|i(?:'ll|'d)\s+(?:have|get|take|like)|let\s+me\s+get|give\s+me|(?:me\s+)?(?:da|das|puede\s+dar|puedes\s+dar)|quiero)\s+)?(\d+|dos|tres|cuatro|cinco|seis|two|three|four|five|six)\s+(?:(carne\s+asada|al\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\s+)?(tacos?|tortas?|sopes?)(?:\s+de\s+(carne\s+asada|al\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas))?\s*[,.;]?\s*(?:(?:and|y)\s+)?(?:(?:nom[aá]s|no\s+m[aá]s|solo|solamente|only|just)\s+)?(\d+|un|una|uno|one|dos|two|tres|three|cuatro|four|cinco|five)\s+(?:(?:de\s+(?:ellas|ellos|esas|esos)|of\s+them)\s+)?((?:(?:con|with|extra|sin|no|without)\s+(?:jack\s+cheese|sour\s+cream|queso\s+jack|[a-záéíóúñ]+)(?:\s*(?:,|y|ni|and|or)\s*(?:(?:con|with|extra|sin|no|without)\s+)?(?:jack\s+cheese|sour\s+cream|queso\s+jack|[a-záéíóúñ]+))*))(?:\s*,?\s*(?:por\s+favor|please))?[.!?]*$/i.exec(
          norm
        )
      if (inlineSplitMatch) {
        const totalQty = NUMBER_WORD_MAP[inlineSplitMatch[1].toLowerCase()] ?? (Number.parseInt(inlineSplitMatch[1], 10) || 0)
        const rawMeat = (inlineSplitMatch[2] || inlineSplitMatch[4] || '').trim()
        const dishFamRaw = inlineSplitMatch[3].toLowerCase()
        const subQty = NUMBER_WORD_MAP[inlineSplitMatch[5].toLowerCase()] ?? (Number.parseInt(inlineSplitMatch[5], 10) || 0)
        const modClause = inlineSplitMatch[6]
        const meatCanonical = rawMeat ? CANONICAL_MEAT_LABEL[normalizeKoreText(rawMeat)] || null : null
        const dishCanonical = dishFamRaw.startsWith('taco') ? 'Taco' : dishFamRaw.startsWith('torta') ? 'Torta' : 'Sope'
        if (meatCanonical && totalQty >= 2 && subQty >= 1 && subQty < totalQty) {
          const skuName = `${dishCanonical} ${meatCanonical}`
          const menuObj = this.findMenuItem(skuName)
          const validMods = extractTurnExplicitModifiersForItem(modClause, skuName, menuObj)
          if (validMods.length > 0) {
            const remQty = totalQty - subQty
            const activeSub = this.activeSubOrder ?? 1
            const sameSkuLines = this.order.lines.filter(
              (l) => normalizeKoreText(l.name) === normalizeKoreText(skuName) && (l.subOrder ?? 1) === activeSub
            )
            const existingTotal = sameSkuLines.reduce((s, l) => s + l.quantity, 0)
            if (existingTotal === totalQty) {
              // Ya está dividido exactamente (ej. 1x Taco Asada + 2x Taco Asada [Jack Cheese]) -> confirmar sin duplicar!
              const hasModSplitAlready =
                sameSkuLines.length >= 2 &&
                sameSkuLines.some((l) => l.quantity === subQty && l.modifiers.length > 0) &&
                sameSkuLines.some((l) => l.quantity === remQty && l.modifiers.length === 0)
              if (hasModSplitAlready) {
                toolsExecuted.push(`recap:already_split_exact(${totalQty}x ${skuName})`)
                const spokenPair = formatKoreSpokenOrderReadback(
                  { ...this.order, lines: sameSkuLines },
                  { lang: this.lang, includeTotal: false }
                ).itemsReadback
                const reply = `${this.nextAck(this.lang)}, ${spokenPair}. ${this.nextTailPrompt()}`
                return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
              }
              // Tenía 1 sola línea plana de cantidad N -> dividirla en (N-M) + M[validMods] sin sumar N más!
              if (sameSkuLines.length === 1 && sameSkuLines[0].modifiers.length === 0) {
                const anchor = sameSkuLines[0]
                const uOut = applyKoreTool(
                  this.order,
                  this.menu,
                  'update_item',
                  { line_id: anchor.lineId, quantity: remQty },
                  this.buildToolOpts(customerText)
                )
                if ((uOut.result as Record<string, unknown>).ok === true) {
                  const aOut = applyKoreTool(
                    uOut.state,
                    this.menu,
                    'add_item',
                    { item_name: skuName, quantity: subQty, modifiers: validMods, notes: anchor.notes || '' },
                    { ...this.buildToolOpts(`${skuName} ${modClause}`), subOrder: activeSub }
                  )
                  if ((aOut.result as Record<string, unknown>).ok === true) {
                    this.order = aOut.state
                    this.hadCorrectionOrEditInSession = true
                    toolsExecuted.push(`recap:split_existing(${anchor.lineId}:${remQty}+${subQty}[${validMods.join(',')}])`)
                    const updatedLines = this.order.lines.filter(
                      (l) => normalizeKoreText(l.name) === normalizeKoreText(skuName) && (l.subOrder ?? 1) === activeSub
                    )
                    const spokenPair = formatKoreSpokenOrderReadback(
                      { ...this.order, lines: updatedLines },
                      { lang: this.lang, includeTotal: false }
                    ).itemsReadback
                    const reply = `${this.nextAck(this.lang)}, ${spokenPair}. ${this.nextTailPrompt()}`
                    return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
                  }
                }
              }
            } else if (existingTotal === 0) {
              // Orden nueva en 1 solo turno ("Can I have three asada tacos, two with cheese?") -> (N-M) + M[validMods] en 0 ms!
              const pOut = applyKoreTool(
                this.order,
                this.menu,
                'add_item',
                { item_name: skuName, quantity: remQty, modifiers: [], notes: '' },
                { ...this.buildToolOpts(skuName), subOrder: activeSub }
              )
              if ((pOut.result as Record<string, unknown>).ok === true) {
                const mOut = applyKoreTool(
                  pOut.state,
                  this.menu,
                  'add_item',
                  { item_name: skuName, quantity: subQty, modifiers: validMods, notes: '' },
                  { ...this.buildToolOpts(`${skuName} ${modClause}`), subOrder: activeSub }
                )
                if ((mOut.result as Record<string, unknown>).ok === true) {
                  this.order = mOut.state
                  this.lastAddedAtMs = Date.now()
                  toolsExecuted.push(`add_item:inline_split(${remQty}x ${skuName} + ${subQty}x [${validMods.join(',')}])`)
                  const addedPair = this.order.lines.slice(-2)
                  const spokenPair = formatKoreSpokenOrderReadback(
                    { ...this.order, lines: addedPair },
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
    }

    // ─── FAST-PATH #1g (v1.5.5 #982 + v1.6.36 #1161): Split parcial de modificador en línea multi-cantidad ("Deme 3 tortas de asada" -> "una sin cebolla" / "Only two of them with cheese") ───
    // Parte deterministamente 3x -> 2x normal + 1x con modificador en 0 ms (JAMÁS reduce a 2 ni infla a 4 ni pone el modificador en todas!).
    if (!this.pending && this.order.lines.length > 0 && !EXTRA_DISH_ONLY_RE.test(customerText)) {
      const splitModMatch =
        /^(?:(?:y|and|pero|but|oh|no|aj[aá]|s[ií]|si|actually|sorry|perd[oó]n|disculp[ea]|mejor|wait|esper[ae]|en\s+realidad)\s*,?\s*)*(?:(?:las?\s+|los\s+)?(?:\d+|dos|tres|cuatro|two|three|four)\s+(?:regulares?|normales?|con\s+todo)\s*,?\s*(?:y|and)\s+)?(?:(?:nom[aá]s|no\s+m[aá]s|m[aá]s|solo|solamente|only|just)\s+)?(\d+|un|una|uno|one|dos|two|tres|three|cuatro|four)\s+(?:(?:de\s+(?:ellas|ellos|esas|esos)|of\s+them)\s+)?((?:(?:sin|no|without|con|with|extra)\s+(?:jack\s+cheese|sour\s+cream|queso\s+jack|[a-záéíóúñ]+)(?:\s*(?:,|y|ni|and|or)\s*(?:(?:sin|no|without|con|with|extra)\s+)?(?:jack\s+cheese|sour\s+cream|queso\s+jack|[a-záéíóúñ]+))*))(?:\s*,?\s*(?:por\s+favor|please))?[.!?]*$/i.exec(
          norm
        )
      if (splitModMatch) {
        const rawSubQty = splitModMatch[1].toLowerCase()
        const subQty = NUMBER_WORD_MAP[rawSubQty] ?? (Number.parseInt(rawSubQty, 10) || 0)
        const modClause = splitModMatch[2]
        const hasRestrictiveCue = /\b(?:only|just|nom[aá]s|no\s+m[aá]s|solo|solamente)\b/i.test(norm)
        const plainAnchor = [...this.order.lines]
          .reverse()
          .find((l) => !ANY_DRINK_LINE_RE.test(l.name) && l.quantity > subQty && l.modifiers.length === 0)
        const preModdedAnchor =
          !plainAnchor && hasRestrictiveCue
            ? [...this.order.lines].reverse().find((l) => {
                if (ANY_DRINK_LINE_RE.test(l.name) || l.quantity <= subQty || l.modifiers.length === 0) return false
                const candMods = extractTurnExplicitModifiersForItem(modClause, l.name, this.findMenuItem(l.name))
                return (
                  candMods.length > 0 &&
                  candMods.every((cm) => l.modifiers.some((lm) => normalizeKoreText(lm.name) === normalizeKoreText(cm)))
                )
              })
            : undefined
        const anchorLine = plainAnchor || preModdedAnchor
        if (anchorLine && subQty >= 1 && subQty < anchorLine.quantity) {
          const anchorMenuItem = this.findMenuItem(anchorLine.name)
          const validMods = extractTurnExplicitModifiersForItem(modClause, anchorLine.name, anchorMenuItem)
          if (validMods.length > 0) {
            const remQty = anchorLine.quantity - subQty
            const isNarrowingExistingMod = Boolean(preModdedAnchor && anchorLine.lineId === preModdedAnchor.lineId)
            const keepQtyOnAnchor = isNarrowingExistingMod ? subQty : remQty
            const newLineQty = isNarrowingExistingMod ? remQty : subQty
            const newLineMods = isNarrowingExistingMod
              ? anchorLine.modifiers
                  .map((m) => m.name)
                  .filter((mn) => !validMods.some((vm) => normalizeKoreText(vm) === normalizeKoreText(mn)))
              : validMods
            const updOut = applyKoreTool(
              this.order,
              this.menu,
              'update_item',
              { line_id: anchorLine.lineId, quantity: keepQtyOnAnchor },
              this.buildToolOpts(customerText)
            )
            if ((updOut.result as Record<string, unknown>).ok === true) {
              const addOut = applyKoreTool(
                updOut.state,
                this.menu,
                'add_item',
                { item_name: anchorLine.name, quantity: newLineQty, modifiers: newLineMods, notes: anchorLine.notes || '' },
                {
                  ...this.buildToolOpts(newLineMods.length > 0 ? `${anchorLine.name} ${modClause}` : anchorLine.name),
                  ...(anchorLine.subOrder ? { subOrder: anchorLine.subOrder } : {}),
                }
              )
              if ((addOut.result as Record<string, unknown>).ok === true) {
                this.order = addOut.state
                this.hadCorrectionOrEditInSession = true
                toolsExecuted.push(`split_mod(${anchorLine.lineId}:${keepQtyOnAnchor}+${newLineQty}[${validMods.join(',')}])`)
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

    // ─── FAST-PATH #2c: Café tamaño único, reemplazo sin duplicación y cremas/azúcares acotados (#10 + v1.6.44 ff580c36) ───
    const isSingleCoffeeLineName = (name: string): boolean => {
      const n = normalizeKoreText(name)
      return /\b(?:coffee|cafe(?:\s+de\s+olla)?)\b/.test(n) && !/^olla\s+cafe\b/.test(n)
    }
    const existingCoffeeLine = [...this.order.lines].reverse().find((l) => isSingleCoffeeLineName(l.name))
    const targetPendingCoffeeLine =
      this.pending?.kind === 'coffee_condiments' && this.pending.lineId
        ? this.order.lines.find((l) => l.lineId === this.pending?.lineId)
        : undefined
    const targetCoffeeLine =
      targetPendingCoffeeLine ||
      [...this.order.lines].reverse().find((l) => /^coffee$/i.test(l.name.trim())) ||
      existingCoffeeLine
    const mentionsNewCoffeeWord =
      /\b(?:otr[oa]\s+cafe|another\s+coffee|one\s+more\s+coffee|mas\s+cafe|more\s+coffee|(?:\d+|dos|tres|cuatro|cinco|two|three|four|five)\s+cafes?|(?:\d+|dos|tres|cuatro|cinco|two|three|four|five)\s+coffees?)\b/i.test(
        norm
      )
    const coffeeWordPresent = /\b(?:coffees?|caf[eé]s?)\b/i.test(norm)
    const coffeeAskedExplicitSize = /\b(?:large|larger|bigger|medium|med|small|smaller|grande|mediano|mediana|chico|chica)\b/i.test(norm)
    const coffeeExplicitOlla = /\b(?:de\s+(?:la\s+)?olla|olla|cinnamon|canela)\b/i.test(norm)
    const coffeeExplicitReg = /\b(?:regular|normal|americano|black|negro)\b/i.test(norm)
    const coffeeCondimentCountCue =
      /\b(?:\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:cremas?|creamers?|creams?|liquid\s+creamers?|az[uú]car(?:es)?|sugars?|splendas?|sobres?|packets?)\b/i.test(
        norm
      )
    const hasNonCoffeeFoodInTurn = /\b(?:tacos?|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?|platos?|plates?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pineapples?|limonadas?|lemonades?|iced\s+teas?|t[eé]\s+helado|champurrados?|cocas?|cokes?|sprites?|fantas?|pepsis?|jarritos?|dr\s*peppers?|sodas?|bebidas?|drinks?|aguas?|waters?|flan|cheesecakes?|huevos?|eggs?|chilaquiles|tamal(?:es)?|frijol(?:es)?|beans?|arroz|rice|guac(?:amole)?|tortillas?)\b/i.test(
      norm
    )
    const hasCoffeeReplaceCue = /\b(?:pero|instead|en\s+vez|actually|mejor|make\s+it|switch|change|cambia|cambiar)\b/i.test(norm)
    // v1.7.0 (§D.1): Café 50/50 ("mitad café de olla/canela y mitad regular") -> Café de olla ($3.79) + notes="Mitad Regular" (0 preguntas extra)
    if (
      !this.pending &&
      !/\b(?:gal[oó]n(?:es)?|gallons?|caj(?:a|ita)s?|box(?:es)?|96\s*oz|(?:una|dos|1|2)\s+ollas?\s+de)\b/i.test(customerText) &&
      !hasNonCoffeeFoodInTurn &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      extractHalfCoffeeMix(customerText)
    ) {
      const qHalfMatch = /\b(\d+|dos|tres|cuatro|cinco|two|three|four|five)\s+(?:caf[eé]s?|coffees?)\b/i.exec(norm)
      const qHalf = qHalfMatch ? Math.max(1, NUMBER_WORD_MAP[qHalfMatch[1].toLowerCase()] ?? (Number.parseInt(qHalfMatch[1], 10) || 1)) : 1
      const outHalf =
        hasCoffeeReplaceCue && existingCoffeeLine
          ? applyKoreTool(
              this.order,
              this.menu,
              'update_item',
              { line_id: existingCoffeeLine.lineId, item_name: 'Café de olla', quantity: qHalf, notes: 'Mitad Regular' },
              this.buildToolOpts(customerText)
            )
          : applyKoreTool(
              this.order,
              this.menu,
              'add_item',
              { item_name: 'Café de olla', quantity: qHalf, notes: 'Mitad Regular' },
              this.buildToolOpts(customerText)
            )
      if (outHalf.result.ok) {
        this.order = outHalf.state
        this.pending = null
        const addedC = this.order.lines[this.order.lines.length - 1]
        if (addedC) {
          this.lastAddedLineId = addedC.lineId
          this.lastAddedAtMs = Date.now()
        }
        toolsExecuted.push(`add_item:half_coffee(${qHalf}x Café de olla [Mitad Regular])`)
        const reply =
          this.lang === 'en'
            ? `${this.nextAck('en')}, ${qHalf > 1 ? `${qHalf} coffees` : 'one coffee'} half Café de Olla and half regular. ${this.nextTailPrompt()}`
            : `${this.nextAck('es')}, ${qHalf > 1 ? `${qHalf} cafés` : 'un café'} mitad de la olla y mitad regular. ${this.nextTailPrompt()}`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }
    // v1.7.0 (§D.1, BR-07): Pedido directo de Café de olla ("un café de olla", opcionalmente con crema/Splenda) -> 0 ms SIN preguntar crema/azúcar!
    if (
      !this.pending &&
      coffeeWordPresent &&
      coffeeExplicitOlla &&
      !coffeeExplicitReg &&
      !hasBulkDrinkContainer(customerText) &&
      !hasNonCoffeeFoodInTurn &&
      !hasCoffeeReplaceCue &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      (!existingCoffeeLine || mentionsNewCoffeeWord)
    ) {
      const qtyOllaHit = /\b(\d+|dos|tres|cuatro|cinco|seis|two|three|four|five|six)\s+(?:(?:large|medium|small|grande|mediano|mediana|chico|chica)\s+)?caf[eé]s?\b/i.exec(norm)
      const qOlla = qtyOllaHit ? Math.max(1, NUMBER_WORD_MAP[qtyOllaHit[1].toLowerCase()] ?? (Number.parseInt(qtyOllaHit[1], 10) || 1)) : 1
      const inlineOllaMods: string[] = []
      const numPatOlla = '(\\d+|un[ao]?|dos|tres|cuatro|cinco|one|two|three|four|five)'
      const splendaOllaHit = new RegExp(`\\b${numPatOlla}\\s+(?:(?:sobres?|packets?)\\s+(?:de\\s+)?)?(?:az[uú]car(?:es)?\\s+)?splendas?\\b`, 'i').exec(norm)
      const bareSplendaOlla = !splendaOllaHit && /\bsplendas?\b/i.test(norm) && !/\b(?:sin|no|without)\s+(?:az[uú]car\s+)?splendas?\b/i.test(norm)
      const creamOllaHit = new RegExp(`\\b${numPatOlla}\\s+(?:liquid\\s+)?(?:cremas?|creamers?|creams?)\\b`, 'i').exec(norm)
      const bareCreamOlla = !creamOllaHit && /\b(?:con|with|y|and)\s+(?:liquid\s+)?(?:cremas?|creamers?|creams?)\b/i.test(norm) && !/\b(?:sin|no|without)\s+(?:cremas?|cream)/i.test(norm)
      const normWithoutSplenda = norm.replace(/\b(?:az[uú]car(?:es)?\s+)?splendas?\b/gi, ' ')
      const sugarOllaHit = new RegExp(`\\b${numPatOlla}\\s+(?:(?:sobres?|packets?)\\s+(?:de\\s+)?)?(?:az[uú]car(?:es)?|sugars?)\\b`, 'i').exec(normWithoutSplenda)
      const parseOllaN = (r?: string) => (r ? NUMBER_WORD_MAP[r.toLowerCase()] ?? (Number.parseInt(r, 10) || 1) : 0)
      const useLiqOlla = /\bliquid\s+creamers?|crema\s+l[ií]quida\b/i.test(norm)
      if (creamOllaHit || bareCreamOlla) {
        const cn = creamOllaHit ? parseOllaN(creamOllaHit[1]) : 1
        if (cn > 0 && cn <= 15) inlineOllaMods.push(`${cn}x ${useLiqOlla ? 'Liquid Creamer' : 'Coffee Mate'}`)
      }
      if (sugarOllaHit) {
        const sn = parseOllaN(sugarOllaHit[1])
        if (sn > 0 && sn <= 15) inlineOllaMods.push(`${sn}x Sugar in the Raw`)
      }
      if (splendaOllaHit || bareSplendaOlla) {
        const spn = splendaOllaHit ? parseOllaN(splendaOllaHit[1]) : 1
        if (spn > 0 && spn <= 15) inlineOllaMods.push(`${spn}x Splenda`)
      }
      const outOlla = applyKoreTool(
        this.order,
        this.menu,
        'add_item',
        { item_name: 'Café de olla', quantity: qOlla, ...(inlineOllaMods.length > 0 ? { modifiers: inlineOllaMods } : {}) },
        this.buildToolOpts(customerText)
      )
      if (outOlla.result.ok) {
        this.order = outOlla.state
        this.pending = null
        const addedO = this.order.lines[this.order.lines.length - 1]
        if (addedO) {
          this.lastAddedLineId = addedO.lineId
          this.lastAddedAtMs = Date.now()
        }
        toolsExecuted.push(`add_item:fast_cafe_de_olla(${qOlla}x Café de olla)`)
        const spokenO = formatKoreSpokenOrderReadback(
          { ...this.order, lines: addedO ? [addedO] : [] },
          { lang: this.lang, includeTotal: false }
        ).itemsReadback
        return this.finishTurn(`${this.nextAck(this.lang)}, ${spokenO}. ${this.nextTailPrompt()}`, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }
    // v1.7.1: Pedido directo de Café regular ("Un café regular con 2 Splenda y 2 cremas", "un café negro") -> 0 ms determinista!
    if (
      !this.pending &&
      coffeeWordPresent &&
      coffeeExplicitReg &&
      !coffeeExplicitOlla &&
      !hasBulkDrinkContainer(customerText) &&
      !hasNonCoffeeFoodInTurn &&
      !hasCoffeeReplaceCue &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      (!existingCoffeeLine || mentionsNewCoffeeWord)
    ) {
      const qtyRegHit = /\b(\d+|dos|tres|cuatro|cinco|seis|two|three|four|five|six)\s+(?:(?:large|medium|small|grande|mediano|mediana|chico|chica)\s+)?(?:caf[eé]s?|coffees?)\b/i.exec(norm)
      const qReg = qtyRegHit ? Math.max(1, NUMBER_WORD_MAP[qtyRegHit[1].toLowerCase()] ?? (Number.parseInt(qtyRegHit[1], 10) || 1)) : 1
      const inlineRegMods: string[] = []
      const numPatReg = '(\\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)'
      const splendaRegHit = new RegExp(`\\b${numPatReg}\\s+(?:(?:sobres?|packets?)\\s+(?:de\\s+)?)?(?:az[uú]car(?:es)?\\s+)?splendas?\\b`, 'i').exec(norm)
      const bareSplendaReg = !splendaRegHit && /\bsplendas?\b/i.test(norm) && !/\b(?:sin|no|without)\s+(?:az[uú]car\s+)?splendas?\b/i.test(norm)
      const creamRegHit = new RegExp(`\\b${numPatReg}\\s+(?:liquid\\s+)?(?:cremas?|creamers?|creams?)\\b`, 'i').exec(norm)
      const bareCreamReg = !creamRegHit && /\b(?:con|with|y|and)\s+(?:liquid\s+)?(?:cremas?|creamers?|creams?)\b/i.test(norm) && !/\b(?:sin|no|without)\s+(?:cremas?|cream)/i.test(norm)
      const normWithoutSplendaReg = norm.replace(/\b(?:az[uú]car(?:es)?\s+)?splendas?\b/gi, ' ')
      const sugarRegHit = new RegExp(`\\b${numPatReg}\\s+(?:(?:sobres?|packets?)\\s+(?:de\\s+)?)?(?:az[uú]car(?:es)?|sugars?)\\b`, 'i').exec(normWithoutSplendaReg)
      const parseRegN = (r?: string) => (r ? NUMBER_WORD_MAP[r.toLowerCase()] ?? (Number.parseInt(r, 10) || 1) : 0)
      const useLiqReg = /\bliquid\s+creamers?|crema\s+l[ií]quida\b/i.test(norm)
      if (creamRegHit || bareCreamReg) {
        const cn = creamRegHit ? parseRegN(creamRegHit[1]) : 1
        if (cn > 0 && cn <= 15) inlineRegMods.push(`${cn}x ${useLiqReg ? 'Liquid Creamer' : 'Coffee Mate'}`)
      }
      if (sugarRegHit) {
        const sn = parseRegN(sugarRegHit[1])
        if (sn > 0 && sn <= 15) inlineRegMods.push(`${sn}x Sugar in the Raw`)
      }
      if (splendaRegHit || bareSplendaReg) {
        const spn = splendaRegHit ? parseRegN(splendaRegHit[1]) : 1
        if (spn > 0 && spn <= 15) inlineRegMods.push(`${spn}x Splenda`)
      }
      const wantsBlackExplicit = /\b(?:negro|black|sin\s+nada|sin\s+crema)\b/i.test(norm)
      const outReg = applyKoreTool(
        this.order,
        this.menu,
        'add_item',
        { item_name: 'Coffee', quantity: qReg, ...(inlineRegMods.length > 0 ? { modifiers: inlineRegMods } : {}) },
        this.buildToolOpts(customerText)
      )
      if (outReg.result.ok) {
        this.order = outReg.state
        const addedR = this.order.lines[this.order.lines.length - 1]
        if (addedR) {
          this.lastAddedLineId = addedR.lineId
          this.lastAddedAtMs = Date.now()
        }
        toolsExecuted.push(`add_item:fast_coffee(${qReg}x Coffee)`)
        if (inlineRegMods.length > 0 || wantsBlackExplicit) {
          this.pending = null
          const spokenR = formatKoreSpokenOrderReadback(
            { ...this.order, lines: addedR ? [addedR] : [] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          return this.finishTurn(`${this.nextAck(this.lang)}, ${spokenR}. ${this.nextTailPrompt()}`, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
        this.pending = {
          kind: 'coffee_condiments',
          rawDishName: 'Coffee',
          quantity: qReg,
          lineId: addedR?.lineId,
          askedAtMs: Date.now(),
        }
        const askCond =
          this.lang === 'en'
            ? `${this.nextAck('en')}, regular coffee. How many creamers and sugars would you like?`
            : `${this.nextAck('es')}, café regular. ¿Cuántas cremas y sobres de azúcar va a querer?`
        return this.finishTurn(askCond, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }
    // v1.8.0 (134259 "Un café capuchino"): aclarar de inmediato variedades de cafetería que no manejamos (capuchino, latte, mocha, frappé, espresso, iced coffee, decaf)
    const specialtyCoffeeMatch =
      /\b(capuchinos?|cappuccinos?|lattes?|mochas?|frapp[eé]s?|frappuccinos?|espressos?|macchiatos?|americanos?|iced\s+coffees?|caf[eé]\s+(?:helado|fr[ií]o|descafeinado)|decaf)\b/i.exec(
        customerText
      )
    if (specialtyCoffeeMatch && !hasNonCoffeeFoodInTurn) {
      const rawSpec = specialtyCoffeeMatch[1].toLowerCase()
      const specLabelEs = /capuchino|cappuccino/.test(rawSpec) ? 'capuchino' : rawSpec
      const specLabelEn = /capuchino|cappuccino/.test(rawSpec) ? 'cappuccino' : rawSpec
      this.pending = {
        kind: 'coffee_type',
        rawDishName: 'Coffee',
        quantity: 1,
        askedAtMs: Date.now(),
      }
      toolsExecuted.push(`coffee:clarify_unavailable_specialty(${specLabelEs})`)
      const reply =
        this.lang === 'en'
          ? `Sorry, we don't carry ${specLabelEn}, only regular coffee or Café de Olla. Would you like either of those?`
          : `Disculpe, no manejamos ${specLabelEs}, solo café regular o café de la olla. ¿Le gustaría alguno de esos?`
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // v1.6.44 (ff580c36): "large coffee" sin tipo ni bulk -> aclarar tamaño único y preguntar Regular vs Café de Olla (0 ms, cero add silencioso)
    if (
      coffeeWordPresent &&
      !hasBulkDrinkContainer(customerText) &&
      !hasNonCoffeeFoodInTurn &&
      !coffeeCondimentCountCue &&
      !coffeeExplicitOlla &&
      !coffeeExplicitReg &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      ((coffeeAskedExplicitSize && (!existingCoffeeLine || mentionsNewCoffeeWord)) ||
        (Boolean(existingCoffeeLine) && mentionsNewCoffeeWord) ||
        (!existingCoffeeLine && /\b(?:\d+|un|una|dos|tres|cuatro|cinco|seis|a|an|one|two|three|four|five|six)\s+(?:caf[eé]s?|coffees?)\b/i.test(norm)))
    ) {
      const qtyWordMatch = /\b(\d+|dos|tres|cuatro|cinco|seis|two|three|four|five|six)\s+(?:(?:large|medium|small|grande|mediano|mediana|chico|chica)\s+)?(?:caf[eé]s?|coffees?)\b/i.exec(norm)
      const qCoffee = qtyWordMatch ? Math.max(1, NUMBER_WORD_MAP[qtyWordMatch[1].toLowerCase()] ?? (Number.parseInt(qtyWordMatch[1], 10) || 1)) : 1
      this.pending = {
        kind: 'coffee_type',
        rawDishName: 'Coffee',
        quantity: qCoffee,
        askedAtMs: Date.now(),
      }
      toolsExecuted.push('coffee:clarify_single_size_type')
      const oneSizeNote = coffeeAskedExplicitSize
        ? this.lang === 'en'
          ? 'Our coffee comes in one size only. '
          : 'Nuestro café viene en un solo tamaño. '
        : ''
      const reply =
        this.lang === 'en'
          ? `${this.nextAck('en')}, ${oneSizeNote ? `${oneSizeNote.trim()} ` : ''}${mentionsNewCoffeeWord && qCoffee === 1 ? 'for your other coffee, would you like' : 'would you like'} regular coffee or Café de Olla?`
          : `${this.nextAck('es')}, ${oneSizeNote ? `${oneSizeNote.trim()} ` : ''}${mentionsNewCoffeeWord && qCoffee === 1 ? 'para el otro café, ' : ''}${qCoffee > 1 ? '¿los prefiere regulares o de la olla?' : '¿lo prefiere regular o de la olla?'}`
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }
    if (existingCoffeeLine && !mentionsNewCoffeeWord) {
      // v1.6.52 (18:11:54): "No coffee." / "Sin café" / "Take off the coffee" -> REMOVE del carrito, jamás "black coffee"!
      const wantsRemoveCoffee =
        !/\b(?:cream|crema|creamer|sugar|az[uú]car|splenda|ice|hielo)\b/i.test(norm) &&
        /^(?:(?:no|nope|nah|actually|mejor|sorry|perd[oó]n|wait|oy[ea])\s*,?\s*)*(?:(?:no|not)\s+(?:the\s+|el\s+|a\s+|un\s+|era\s+|dije\s+)?(?:coffee|caf[eé](?:\s+de\s+(?:la\s+)?olla)?)|sin\s+(?:el\s+)?(?:coffee|caf[eé](?:\s+de\s+(?:la\s+)?olla)?)|no\s+quiero\s+(?:el\s+)?(?:caf[eé]|coffee)|ya\s+no\s+(?:quiero\s+)?(?:el\s+)?(?:caf[eé]|coffee)|qu[ií]t(?:a|ale|ame|e|en)\s+(?:el\s+)?(?:caf[eé]|coffee)|(?:remove|cancel|drop|scratch|take\s+off|never\s+mind)\s+(?:the\s+|my\s+|that\s+)?(?:coffee|caf[eé](?:\s+de\s+(?:la\s+)?olla)?))(?:\s*,?\s*(?:please|por\s+favor|thanks|gracias))*[.!?]*$/i.test(
          norm
        )
      if (wantsRemoveCoffee) {
        const remOut = applyKoreTool(
          this.order,
          this.menu,
          'remove_item',
          { line_id: existingCoffeeLine.lineId },
          this.buildToolOpts(customerText)
        )
        if (remOut.result.ok) {
          this.order = remOut.state
          this.pending = null
          this.hadCorrectionOrEditInSession = true
          this.sessionErrorOrCorrectionCount += 1
          if (this.queuedCoffeeLineId === existingCoffeeLine.lineId) this.queuedCoffeeLineId = null
          toolsExecuted.push(`remove_item:no_coffee(${existingCoffeeLine.lineId})`)
          const reply =
            this.lang === 'en'
              ? `${this.nextAck('en')}, I removed the coffee. ${this.nextTailPrompt()}`
              : `${this.nextAck('es')}, quité el café. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
      const isBareAmbiguousCoffeeEcho =
        this.pending?.kind === 'coffee_condiments' &&
        /^(?:(?:el|un|a|the)\s+)?(?:caf[eé]|coffee)[.!?]*$/i.test(norm)
      if (isBareAmbiguousCoffeeEcho) {
        toolsExecuted.push('coffee_condiments:clarify_bare_coffee_echo')
        const reply =
          this.lang === 'en'
            ? 'Sorry, did you want to remove the coffee, or keep it black?'
            : (this.pending?.quantity || existingCoffeeLine.quantity) > 1
              ? 'Disculpe, ¿desea quitar los cafés o los quiere negros?'
              : 'Disculpe, ¿desea quitar el café o lo quiere negro?'
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const wantsPlainCoffeeFollowup =
        (this.pending?.kind === 'coffee_condiments' || coffeeWordPresent) &&
        !coffeeCondimentCountCue &&
        /^(?:(?:no|nada|solo|just|only|por\s+favor|please|gracias|thanks)[.,]?\s*)*(?:negro|black|plain|sin\s+nada|nada|solo|sin\s+crema(?:\s+(?:ni|y)\s+az[uú]car)?|no\s+cream(?:\s+(?:or|and)\s+sugar)?|as[ií]\s+solo|as[ií]\s+est[aá]\s+bien|(?:(?:el|un|the)\s+)?(?:pur[oa]\s+)(?:caf[eé](?:\s+de\s+(?:la\s+)?olla)?|coffee)|(?:(?:el|un|the)\s+)?(?:caf[eé](?:\s+de\s+(?:la\s+)?olla)?|coffee)\s+(?:only|solo|negro|black|plain)|solo\s+(?:el\s+)?(?:pur[oa]\s+)?caf[eé]|nom[aá]s\s+(?:el\s+)?caf[eé]|nada\s+m[aá]s\s+(?:el\s+)?caf[eé]|just\s+(?:the\s+)?coffee)(?:\s*,?\s*(?:solo|only|plain|negro|black|gracias|thanks|por\s+favor|please))*[.!?]*$/i.test(
          norm
        )
      if (wantsPlainCoffeeFollowup) {
        this.pending = null
        const isOllaCoffee = /\bolla\b/i.test((targetCoffeeLine || existingCoffeeLine).name) || /\b(?:az[uú]car|sugar)\b/i.test(norm)
        toolsExecuted.push('coffee_condiments:plain_fast')
        const reply = isOllaCoffee
          ? this.lang === 'en'
            ? `${this.nextAck('en')}, just as it comes. ${this.nextTailPrompt()}`
            : `${this.nextAck('es')}, así sin extras. ${this.nextTailPrompt()}`
          : this.lang === 'en'
            ? `${this.nextAck('en')}, black coffee. ${this.nextTailPrompt()}`
            : `${this.nextAck('es')}, café negro. ${this.nextTailPrompt()}`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }
    const coffeeAllCue = /\b(?:each|cada\s+uno|both|los\s+dos|las\s+dos|ambos|para\s+todos|for\s+all|en\s+todos|every\s+coffee)\b/i.test(norm)
    const isBareCoffeePair = /^(?:(?:solo|just|y|and|por\s+favor|please)\s*,?\s*)*(?:\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)\s*(?:y|and)\s*(?:\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)(?:\s*,?\s*(?:aparte|al\s+lado|on\s+the\s+side|side|por\s+favor|please|gracias|thanks))*[.!?]*$/i.test(
      norm
    )
    const hasAdditionalItemClause =
      !coffeeCondimentCountCue &&
      !isBareCoffeePair &&
      /\b(?:y\s+(?:un|una|dos|tres|\d+)|and\s+(?:a|an|two|three|\d+))\b/i.test(norm)
    // v1.7.0 (§D.1, #165 #59): un par numérico suelto ("cinco y cinco", "dos y dos") cuando NO estamos preguntando cremas/azúcar
    // JAMÁS debe caer al LLM para inventar "5x Regular Coffee" ni mutar un café viejo!
    if (
      isBareCoffeePair &&
      this.pending?.kind !== 'coffee_condiments' &&
      !/\b(?:cremas?|creamers?|creams?|az[uú]car(?:es)?|sugars?|splendas?|caf[eé]s?|coffees?)\b/i.test(norm)
    ) {
      toolsExecuted.push('guard:blocked_bare_number_pair_coffee_hijack')
      const reply =
        this.lang === 'en'
          ? 'Sorry, which items or meats did you want split like that?'
          : 'Disculpe, ¿para qué platillos o carnes me indicaba esa combinación?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }
    if (targetCoffeeLine && !mentionsNewCoffeeWord && !hasNonCoffeeFoodInTurn && !coffeeAllCue && !hasAdditionalItemClause) {
      const pairNumRe = /(\d+|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)/i
      const pairMatch = new RegExp(`\\b${pairNumRe.source}\\s*(?:y|and)\\s*${pairNumRe.source}\\b`, 'i').exec(norm)
      const explicitCreamMatch = new RegExp(`\\b${pairNumRe.source}\\s+(?:liquid\\s+)?(?:cremas?|creamers?|creams?)\\b`, 'i').exec(norm)
      const bareCreamRequest = !explicitCreamMatch && /\b(?:con|with|y|and)\s+(?:liquid\s+)?(?:cremas?|creamers?|creams?)\b/i.test(norm) && !/\b(?:sin|no|without)\s+(?:cremas?|cream)/i.test(norm)
      const explicitSplendaMatch = new RegExp(`\\b${pairNumRe.source}\\s+(?:(?:sobres?|packets?)\\s+(?:de\\s+)?)?(?:az[uú]car(?:es)?\\s+)?splendas?\\b`, 'i').exec(norm)
      const bareSplendaRequest = !explicitSplendaMatch && /\bsplendas?\b/i.test(norm) && !/\b(?:sin|no|without)\s+(?:az[uú]car\s+)?splendas?\b/i.test(norm)
      const normNoSplendaSugar = norm.replace(/\b(?:az[uú]car(?:es)?\s+splendas?|splenda\s+sugars?)\b/gi, ' ')
      const explicitSugarMatch = new RegExp(`\\b${pairNumRe.source}\\s+(?:(?:sobres?|packets?)\\s+(?:de\\s+)?)?(?:az[uú]car(?:es)?|sugars?)\\b`, 'i').exec(normNoSplendaSugar)
      const parseNum = (raw?: string): number => (raw ? NUMBER_WORD_MAP[raw.toLowerCase()] ?? Number.parseInt(raw, 10) : 0)
      const hasAnyExplicitCondimentNoun = Boolean(explicitCreamMatch || bareCreamRequest || explicitSugarMatch || explicitSplendaMatch || bareSplendaRequest)
      const cNum = explicitCreamMatch ? parseNum(explicitCreamMatch[1]) : bareCreamRequest ? 1 : pairMatch && this.pending?.kind === 'coffee_condiments' && !hasAnyExplicitCondimentNoun ? parseNum(pairMatch[1]) : 0
      const sNum = explicitSugarMatch ? parseNum(explicitSugarMatch[1]) : pairMatch && this.pending?.kind === 'coffee_condiments' && !hasAnyExplicitCondimentNoun ? parseNum(pairMatch[2]) : 0
      const spNum = explicitSplendaMatch ? parseNum(explicitSplendaMatch[1]) : bareSplendaRequest ? 1 : 0
      const isValidCoffeeCondCount =
        ((cNum > 0 && cNum <= 15) || (sNum > 0 && sNum <= 15) || (spNum > 0 && spNum <= 15)) &&
        (hasAnyExplicitCondimentNoun || (cNum > 0 && sNum > 0 && Boolean(pairMatch)))
      if (isValidCoffeeCondCount && (hasAnyExplicitCondimentNoun || this.pending?.kind === 'coffee_condiments')) {
        const useLiquid = /\bliquid\s+creamers?|crema\s+l[ií]quida\b/i.test(norm)
        const creamModName = useLiquid ? 'Liquid Creamer' : 'Coffee Mate'
        const addMods: string[] = []
        if (cNum > 0) addMods.push(`${cNum}x ${creamModName}`)
        if (sNum > 0) addMods.push(`${sNum}x Sugar in the Raw`)
        if (spNum > 0) addMods.push(`${spNum}x Splenda`)
        const onTheSide = /\b(?:al\s+lado|aparte|on\s+the\s+side|side)\b/i.test(norm)
        const out = applyKoreTool(
          this.order,
          this.menu,
          'update_item',
          {
            line_id: targetCoffeeLine.lineId,
            add_modifiers: addMods,
            ...(onTheSide ? { notes: 'Cremas y endulzantes aparte' } : {}),
          },
          this.buildToolOpts(customerText)
        )
        if (out.result.ok) {
          this.order = out.state
          this.pending = null
          toolsExecuted.push(`update_item(${targetCoffeeLine.lineId}:${cNum}c/${sNum}s/${spNum}sp)`)
          const ack = this.nextAck(this.lang)
          const multiCoffees = this.order.lines.filter((l) => isSingleCoffeeLineName(l.name)).length > 1
          const coffeeTargetLabelEn = /\bolla\b/i.test(targetCoffeeLine.name) ? 'your Café de Olla' : multiCoffees ? 'your regular coffee' : 'your coffee'
          const coffeeTargetLabelEs = /\bolla\b/i.test(targetCoffeeLine.name) ? 'su café de la olla' : multiCoffees ? 'su café regular' : 'su café'
          const partsEn = [cNum > 0 ? `${cNum} ${cNum === 1 ? 'creamer' : 'creamers'}` : '', sNum > 0 ? `${sNum} ${sNum === 1 ? 'sugar' : 'sugars'}` : '', spNum > 0 ? `${spNum} Splenda` : ''].filter(Boolean).join(' and ')
          const partsEs = [cNum > 0 ? `${cNum} ${cNum === 1 ? 'crema' : 'cremas'}` : '', sNum > 0 ? `${sNum} ${sNum === 1 ? 'azúcar' : 'azúcares'}` : '', spNum > 0 ? `${spNum} Splenda` : ''].filter(Boolean).join(' y ')
          const reply =
            this.lang === 'en'
              ? `${ack}, ${partsEn}${onTheSide ? ' on the side' : ''} for ${coffeeTargetLabelEn}. ${this.nextTailPrompt()}`
              : `${ack}, ${partsEs}${onTheSide ? ' aparte' : ''} para ${coffeeTargetLabelEs}. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
      // v1.6.44: `coffee_type` significa que Kore preguntó el tipo para un café NUEVO (ej. "otro café") -> dejar pasar a `pending-resolver` A3 (`add_item`).
      // `update_item` de reemplazo solo corre cuando NO hay `coffee_type` pendiente o cuando estamos en `coffee_condiments`.
      const allowCoffeeTypeSwap =
        this.pending?.kind === 'coffee_condiments' ||
        (!this.pending &&
          (coffeeWordPresent ||
            (hasCoffeeReplaceCue && targetCoffeeLine.lineId === this.lastAddedLineId)))
      if (allowCoffeeTypeSwap && !coffeeCondimentCountCue) {
        const wantsOlla = coffeeExplicitOlla && !/\bregular\b/i.test(norm)
        const wantsRegularCoffee =
          !coffeeExplicitOlla &&
          (/^(?:(?:un|el|si|sí|yes|no|actually|mejor|pero|ok|okay|por\s+favor|please)\s*,?\s*)*regular(?:\s+coffee|\s+please|\s+por\s+favor)?$/i.test(norm) ||
            (hasCoffeeReplaceCue && /\bregular\b/i.test(norm)))
        if (wantsOlla || wantsRegularCoffee) {
          const targetCoffee = wantsOlla ? 'Café de olla' : 'Coffee'
          const out = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            { line_id: targetCoffeeLine.lineId, item_name: targetCoffee },
            this.buildToolOpts(customerText)
          )
          if (out.result.ok) {
            this.order = out.state
            this.pending = {
              kind: 'coffee_condiments',
              rawDishName: targetCoffee,
              quantity: targetCoffeeLine.quantity,
              lineId: targetCoffeeLine.lineId,
              askedAtMs: Date.now(),
            }
            toolsExecuted.push(`update_item(${targetCoffeeLine.lineId}:${targetCoffee})`)
            const sizeCaveatEn = coffeeAskedExplicitSize ? 'our coffee comes in one size only, so I switched that to ' : ''
            const sizeCaveatEs = coffeeAskedExplicitSize ? 'nuestro café viene en un solo tamaño, así que se lo cambié a ' : ''
            const reply =
              this.lang === 'en'
                ? `${this.nextAck('en')}, ${sizeCaveatEn}${wantsOlla ? 'Café de Olla' : 'regular coffee'}. How many creamers and sugars would you like?`
                : `${this.nextAck('es')}, ${sizeCaveatEs}${wantsOlla ? 'café de la olla' : 'café regular'}. ¿Cuántas cremas y sobres de azúcar va a querer?`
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
    const isChampToGoTurn =
      !looksMultiItemTurn &&
      /\bchampurrados?\b/i.test(customerText) &&
      /\b(?:to[\s-]?go(?:\s+box)?|para\s+llevar)\b/i.test(customerText) &&
      !/\b(?:cu[aá]nt[oa]s?|vasos?|cups?|rinde|serves?|price|precio|how\s+much|cu[aá]nto\s+(?:cuesta|vale|es))\b/i.test(customerText)
    const isChampToGoAvailQuestion =
      isChampToGoTurn && /\b(?:tienen|tiene|tienes|hay|manejan|venden|do\s+you\s+have|have\s+(?:the|that))\b/i.test(customerText)
    if (isChampToGoAvailQuestion) {
      const hasEsCue = /\b(?:tienen|tiene|tienes|hay|manejan|venden|el|la|un|una|por\s+favor)\b/i.test(customerText)
      if (hasEsCue && !this.langLocked) {
        this.lang = 'es'
        this.langLocked = true
      }
      const oosChamp = this.checkOutOfStockViolation('Champurrado To-Go Box (96oz)')
      if (oosChamp) {
        const lbl = this.lang === 'en' ? oosChamp.labelEn : oosChamp.labelEs
        const reply =
          this.lang === 'en'
            ? `I'm sorry, we are currently out of ${lbl}. Would you like another drink?`
            : `Disculpe, por el momento se nos agotó ${lbl}. ¿Le gustaría otra bebida?`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const out = applyKoreTool(
        this.order,
        this.menu,
        'add_item',
        { item_name: 'Champurrado To-Go Box (96oz)', quantity: 1 },
        this.buildToolOpts(customerText)
      )
      if (out.result.ok) {
        this.order = out.state
        this.pending = null
        toolsExecuted.push('add_item:fast(1x Champurrado To-Go Box (96oz))')
        const reply =
          this.lang === 'en'
            ? 'Got it, one champurrado to-go box with six cups. Anything else?'
            : 'Muy bien, una caja de champurrado para llevar con seis vasos. ¿Algo más?'
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }
    // v1.7.0 (§D.4): Gallon Agua Fresca ($14.59) con sabor requerido ('Horchata / Rice water', 'Jamaica / Hibiscus', 'Piña / Pineapple', 'Tamarindo')
    if (
      !looksMultiItemTurn &&
      !this.pending &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      /\b(?:gal[oó]n(?:es)?|gallons?)\b/i.test(customerText) &&
      !/\b(?:champurrados?|caf[eé])\b/i.test(customerText) &&
      /\b(?:horchatas?|jamaicas?|hibiscus|pi[ñn]as?|pineapples?|tamarindos?|tamarinds?|aguas?\s+frescas?)\b/i.test(customerText)
    ) {
      const galQtyHit = /\b(\d+|un[ao]?|dos|tres|cuatro|cinco|one|two|three|four|five)\s+(?:gal[oó]n(?:es)?|gallons?)\b/i.exec(norm)
      const galQtyRaw = galQtyHit ? galQtyHit[1].toLowerCase() : ''
      const galQty = galQtyRaw ? Math.max(1, NUMBER_WORD_MAP[galQtyRaw] ?? (Number.parseInt(galQtyRaw, 10) || 1)) : 1
      const galFlavorMod = /\bhorchatas?\b/i.test(norm)
        ? 'Horchata / Rice water'
        : /\b(?:jamaicas?|hibiscus)\b/i.test(norm)
          ? 'Jamaica / Hibiscus'
          : /\b(?:pinas?|pineapples?)\b/i.test(norm)
            ? 'Piña / Pineapple'
            : /\b(?:tamarindos?|tamarinds?)\b/i.test(norm)
              ? 'Tamarindo'
              : null
      if (galFlavorMod) {
        const galOut = applyKoreTool(
          this.order,
          this.menu,
          'add_item',
          { item_name: 'Gallon Agua Fresca', quantity: galQty, modifiers: [galFlavorMod] },
          this.buildToolOpts(customerText)
        )
        if (galOut.result.ok) {
          this.order = galOut.state
          const addedGal = this.order.lines[this.order.lines.length - 1]
          if (addedGal) {
            this.lastAddedLineId = addedGal.lineId
            this.lastAddedAtMs = Date.now()
          }
          toolsExecuted.push(`add_item:gallon_agua_fresca(${galQty}x ${galFlavorMod})`)
          const spokenGal = formatKoreSpokenOrderReadback(
            { ...this.order, lines: addedGal ? [addedGal] : [] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          return this.finishTurn(`${this.nextAck(this.lang)}, ${spokenGal}. ${this.nextTailPrompt()}`, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      } else {
        const reply =
          this.lang === 'en'
            ? 'Sure! For your gallon of agua fresca ($14.59), would you like horchata, jamaica, pineapple, or tamarind?'
            : '¡Claro! Para su galón de agua fresca, ¿lo prefiere de horchata, jamaica, piña o tamarindo?'
        toolsExecuted.push('clarify:gallon_agua_fresca_flavor')
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }
    if (
      !looksMultiItemTurn &&
      (hasBulkDrinkContainer(customerText) || isChampToGoTurn) &&
      /\b(?:champurrados?|caf[eé]\s+de\s+olla)\b/i.test(customerText) &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      !/\b(?:cu[aá]nt[oa]s?|vasos?|cups?|rinde|serves?|nadie|nobody|no\s+one|no\s+pidi[oó]|no\s+ped[ií]|c[oó]mo\s+(?:cu[aá]nt|es|viene)|de\s+qu[eé]\s+tama[ñn]o|alcanza\s+para|para\s+cu[aá]nt|trae\s+|viene\s+con|does\s+it|how\s+big|what\s+size)\b/i.test(customerText)
    ) {
      const isChamp = /\bchampurrados?\b/i.test(customerText)
      // Fix v1.5.9 (C12/C16): extraer cantidad real en pedidos bulk ("dos cajas de café de olla" / "dos ollas de café de olla" -> qty=2, nunca 1!)
      const bulkQtyMatch =
        /\b(\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:gal[oó]n(?:es)?|gallons?|caj(?:a|ita)s?|box(?:es)?|containers?|contenedor(?:es)?|ollas?|termo|jug)\b/i.exec(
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
      const existingBulk = [...this.order.lines]
        .reverse()
        .find((l) =>
          isChamp
            ? /champurrado\s+to-go\s+box|2x\s+ollas?\s+champurrado/i.test(l.name.trim())
            : /olla\s+caf[eé]\s+de\s+olla/i.test(l.name.trim())
        )
      const isBulkReplaceCue =
        Boolean(existingBulk) &&
        !/\b(?:otr[ao]s?|m[aá]s|tambi[eé]n|adem[aá]s|also|plus|another)\b/i.test(customerText) &&
        /\b(?:no|mejor|en\s+vez|instead|c[aá]mbi\w*|quise\s+decir|era|solo|solamente|nom[aá]s|no\s+m[aá]s|nada\s+m[aá]s|quiere|son)\b/i.test(
          customerText
        )
      const isReplacementCue =
        Boolean(existingCup) &&
        /\b(?:no|mejor|en\s+vez|instead|c[aá]mbi\w*|quise\s+decir|era|un\s+gal[oó]n|una\s+caja|un\s+container|un\s+contenedor|una\s+olla|gal[oó]n)\b/i.test(
          customerText
        )
      const replaceTarget = isBulkReplaceCue && existingBulk ? existingBulk : isReplacementCue && existingCup ? existingCup : null
      const out = replaceTarget
        ? applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            { line_id: replaceTarget.lineId, item_name: targetSku, quantity: lineQty },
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
        if (replaceTarget) {
          this.hadCorrectionOrEditInSession = true
          this.sessionErrorOrCorrectionCount += 1
        }
        toolsExecuted.push(`${replaceTarget ? 'update_item' : 'add_item'}(${lineQty}x ${targetSku})`)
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

    // ─── FAST-PATH #2c2 (v1.6.52, 22:19:33): "I did not say taco" / "no taco" -> quitar Taco del carrito (nunca re-agregar!) ───
    if (
      !looksMultiItemTurn &&
      this.order.lines.some((l) => /^taco\b/i.test(l.name.trim()) && !/^taco\s+plate\b/i.test(l.name.trim())) &&
      /^(?:(?:no|nope|nah|hey|wait|sorry|perd[oó]n|disculpe)\s*,?\s*)*(?:i\s+(?:did\s+not|didn'?t)\s+(?:say|ask\s+for|order)\s+(?:a\s+|any\s+)?tacos?|no\s+tacos?|sin\s+tacos?|no\s+ped[ií]\s+(?:un\s+)?tacos?|no\s+dije\s+tacos?|yo\s+no\s+ped[ií]\s+(?:un\s+)?tacos?)(?:\s*,?\s*(?:please|por\s+favor))?[.!?]*$/i.test(
        customerText.trim()
      )
    ) {
      const targetTaco = [...this.order.lines]
        .reverse()
        .find((l) => /^taco\b/i.test(l.name.trim()) && !/^taco\s+plate\b/i.test(l.name.trim()))
      if (targetTaco) {
        const remOut = applyKoreTool(
          this.order,
          this.menu,
          'remove_item',
          { line_id: targetTaco.lineId },
          this.buildToolOpts(customerText)
        )
        if (remOut.result.ok) {
          this.order = remOut.state
          this.pending = null
          this.hadCorrectionOrEditInSession = true
          this.sessionErrorOrCorrectionCount += 1
          toolsExecuted.push(`remove_item:no_taco(${targetTaco.lineId})`)
          const reply =
            this.lang === 'en'
              ? `Sorry about that, I removed the taco. ${this.nextTailPrompt()}`
              : `Disculpe, quité el taco. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
    }

    // ─── FAST-PATH #2d-bis (v1.6.21, #66924f0c): Seguimiento "the big size" / "the 96 oz" sobre Champurrado vaso único ───
    if (
      !this.pending &&
      !looksMultiItemTurn &&
      this.order.lines.length > 0 &&
      !/\b(?:otr[oa]s?|m[aá]s|tambi[eé]n|adem[aá]s|also|plus|another|y\s+(?:un[ao]?|1))\b/i.test(customerText) &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      /^(?:(?:um|uh|ah|oh|eh|mm|no|mejor|actually|instead|i\s+mean|make\s+it|want|like|por\s+favor|please)\s*,?\s*)*(?:the\s+|a\s+|la\s+|el\s+|una?\s+)?(?:big(?:\s+size|\s+one)?|bigger(?:\s+size|\s+one)?|large(?:\s+size|\s+one)?|largest|tama[ñn]o\s+grande|la\s+grande|el\s+grande|m[aá]s\s+grande|96\s*(?:oz|onzas?|ounces?)|to[\s-]*go\s+box|caja|olla|gal[oó]n|gallon)(?:\s*,?\s*(?:the\s+|a\s+)?(?:96\s*(?:oz|onzas?|ounces?)|big(?:\s+size|\s+one)?|box|to[\s-]*go\s+box|grande|please|por\s+favor))*[.!?]*$/i.test(
        customerText.trim()
      )
    ) {
      const hasChampBox = this.order.lines.some((l) => /champurrado\s+to-go\s+box|2x\s+ollas?\s+champurrado/i.test(l.name.trim()))
      const lastDrink = [...this.order.lines].reverse().find((l) => ANY_DRINK_LINE_RE.test(l.name) || /champurrado/i.test(l.name))
      if (!hasChampBox && lastDrink && /^champurrado$/i.test(lastDrink.name.trim()) && lastDrink.quantity === 1) {
        const oosBox = this.checkOutOfStockViolation('Champurrado To-Go Box (96oz)')
        if (oosBox) {
          const lbl = this.lang === 'en' ? oosBox.labelEn : oosBox.labelEs
          const reply =
            this.lang === 'en'
              ? `I'm so sorry, we are currently out of ${lbl} today. Would you like to keep the single cup?`
              : `Disculpe, por el momento se nos agotó ${lbl}. ¿Desea conservar el vaso individual?`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
        const out = applyKoreTool(
          this.order,
          this.menu,
          'update_item',
          { line_id: lastDrink.lineId, item_name: 'Champurrado To-Go Box (96oz)', quantity: 1 },
          this.buildToolOpts(customerText)
        )
        if (out.result.ok) {
          this.order = out.state
          this.pending = null
          this.hadCorrectionOrEditInSession = true
          this.sessionErrorOrCorrectionCount += 1
          toolsExecuted.push(`update_item:champ_cup_to_box(${lastDrink.lineId})`)
          const ack = this.nextAck(this.lang)
          const desc =
            this.lang === 'en'
              ? 'one champurrado to-go box with six cups'
              : 'una caja de champurrado para llevar con seis vasos'
          const reply = `${ack}, ${desc}. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
    }

    // ─── FAST-PATH #2d-ter (v1.6.52, 22:28:17): bajar Champurrado To-Go Box / Olla Café de olla -> vaso individual si cliente corrige "just one champurrado" / "not a box" ───
    if (!this.pending && !looksMultiItemTurn && this.order.lines.length > 0 && !CUSTOMER_QUESTION_RE.test(customerText)) {
      const bulkLine = [...this.order.lines]
        .reverse()
        .find((l) => /champurrado\s+to-go\s+box|olla\s+caf[eé]\s+de\s+olla/i.test(l.name.trim()))
      const saysJustOneCup =
        Boolean(bulkLine) &&
        !/\b(?:box|caja|ollas?|gallons?|gal[oó]n(?:es)?|96|six\s+cups|seis\s+vasos)\b/i.test(
          customerText.replace(/\b(?:not|no)\s+(?:a\s+|the\s+|la\s+|una\s+)?(?:box|caja|olla|gallon|gal[oó]n)\b/gi, ' ')
        ) &&
        /\b(?:(?:not|no)\s+(?:a\s+|the\s+|la\s+|una\s+)?(?:box|caja|olla|gallon|gal[oó]n)|just\s+(?:one|1)(?:\s+(?:cup|champurrado|coffee|caf[eé]))?|only\s+(?:one|1)(?:\s+(?:cup|champurrado|coffee|caf[eé]))?|solo\s+(?:un[oa]?|1)(?:\s+(?:vaso|champurrado|caf[eé]))?|nom[aá]s\s+(?:un[oa]?|1)(?:\s+(?:vaso|champurrado|caf[eé]))?|single\s+(?:cup|champurrado)|un\s+vaso\s+nada\s+m[aá]s|vaso\s+individual)\b/i.test(
          customerText
        )
      if (bulkLine && saysJustOneCup) {
        const isChampBulk = /champurrado/i.test(bulkLine.name)
        const singleSku = isChampBulk ? 'Champurrado' : 'Café de olla'
        const out = applyKoreTool(
          this.order,
          this.menu,
          'update_item',
          { line_id: bulkLine.lineId, item_name: singleSku, quantity: 1 },
          this.buildToolOpts(customerText)
        )
        if (out.result.ok) {
          this.order = out.state
          this.pending = null
          this.hadCorrectionOrEditInSession = true
          this.sessionErrorOrCorrectionCount += 1
          toolsExecuted.push(`update_item:bulk_to_single(${bulkLine.lineId}:${singleSku})`)
          const ack = this.nextAck(this.lang)
          const reply = isChampBulk
            ? this.lang === 'en'
              ? `${ack}, changed that to one regular champurrado cup. ${this.nextTailPrompt()}`
              : `${ack}, lo cambié a un vaso individual de champurrado. ${this.nextTailPrompt()}`
            : this.lang === 'en'
              ? `${ack}, changed that to one regular Café de Olla cup. ${this.nextTailPrompt()}`
              : `${ack}, lo cambié a un vaso individual de café de olla. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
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

    // ─── FAST-PATH #2e2: Corrección inmediata de cantidad (#1049: "1x Taco Buche" -> "No, van a ser cuatro... cuatro tacos de [buche]") o de familia (#30 + v1.6.39 P1-1 #580) ───
    if (!this.pending && this.order.lines.length > 0) {
      const fastQtyFix = tryUpdateRecentQuantityFastImpl(this.getFastPathsCtx(), customerText, norm, toolsExecuted)
      if (fastQtyFix) {
        return this.finishTurn(fastQtyFix.reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const fastDishSwap = trySwapRecentDishFamilyFastImpl(this.getFastPathsCtx(), customerText, norm, toolsExecuted)
      if (fastDishSwap) {
        this.syncSessionMeatTierFromOrder()
        return this.finishTurn(fastDishSwap.reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      // v1.7.6 (11:21 AM 2ab352c4): Corrección compuesta de cantidad + nuevo platillo en la misma frase
      // ("No, no, solamente quiero un burrito. Y me da dos sopes." / "No, I only want one burrito, and two sopes"):
      // ajusta la cantidad de la línea existente en 0 ms (evitando que el LLM sume un 3.er burrito) y procesa o deja pendiente el 2.º platillo.
      const compoundCapMatch =
        /^[¿¡.,!?\s]*(?:(?:no(?:\s*,?\s*no)*|perd[oó]n|disculp[ae]|sorry|actually)\s*[,!?.…\s]+)*(?:solamente|solo|nom[aá]s|no\s+m[aá]s|only|just|eran|son|make\s+(?:it|that))(?:\s+(?:quiero|dame|deme|me\s+das?|era[n]?|son|i\s+want|i\s+wanted))?\s+(un[ao]?|one|dos|two|tres|three|cuatro|four|\d+)\s+(tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?)(?:\s+de\s+(?:carne\s+asada|asada|al\s+pastor|pastor|pollo|carnitas|cabeza|lengua|buche|chorizo))?\s*(?:[.,;!?]+\s*(?:y|e|and)\s+|[,;]+\s*|\s+(?:y|e|and)\s+)(.+)$/i.exec(
          customerText.trim()
        )
      if (compoundCapMatch) {
        const capTok = compoundCapMatch[1].toLowerCase()
        const capQty = /^(?:un|una|uno|one|1)$/.test(capTok) ? 1 : NUMBER_WORD_MAP[capTok] ?? Number.parseInt(capTok, 10)
        const capFamNorm = normalizeKoreText(compoundCapMatch[2]).replace(/s$/, '')
        const rightClause = compoundCapMatch[3].trim()
        const activeSub = this.activeSubOrder ?? 1
        const capTarget = [...this.order.lines]
          .reverse()
          .find((l) => (l.subOrder ?? 1) === activeSub && normalizeKoreText(l.name).includes(capFamNorm))
        const bareTrailingDishMatch =
          /^(?:(?:me\s+(?:da|das|puede\s+dar|puedes\s+dar)|dame|deme|ponme|quiero|quisiera|agrega|give\s+me|can\s+i\s+(?:get|have)|i\s+want)\s+)?(un[ao]?|one|dos|two|tres|three|cuatro|four|cinco|five|seis|six|\d+)\s+(tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?)[.!?]*$/i.exec(
            rightClause
          )
        if (capTarget && Number.isFinite(capQty) && capQty >= 1 && capTarget.quantity !== capQty && bareTrailingDishMatch) {
          const trailQtyTok = bareTrailingDishMatch[1].toLowerCase()
          const trailQty = /^(?:un|una|uno|one|1)$/.test(trailQtyTok)
            ? 1
            : NUMBER_WORD_MAP[trailQtyTok] ?? Number.parseInt(trailQtyTok, 10)
          const trailFamNorm = normalizeKoreText(bareTrailingDishMatch[2]).replace(/s$/, '')
          const canonicalTrailDish =
            trailFamNorm === 'sope' ? 'Sope'
              : trailFamNorm === 'taco' ? 'Taco'
                : trailFamNorm === 'burrito' ? 'Burrito'
                  : trailFamNorm === 'quesadilla' ? 'Quesadilla'
                    : trailFamNorm === 'mulita' ? 'Mulita'
                      : trailFamNorm === 'torta' ? 'Torta'
                        : trailFamNorm === 'nacho' ? 'Super Nachos'
                          : trailFamNorm === 'plato' ? 'Plato'
                            : null
          if (canonicalTrailDish && extractCanonicalMeats(rightClause).length === 0) {
            const updOut = applyKoreTool(
              this.order,
              this.menu,
              'update_item',
              { line_id: capTarget.lineId, quantity: capQty },
              this.buildToolOpts(customerText)
            )
            if (updOut.result.ok) {
              this.order = updOut.state
              this.hadCorrectionOrEditInSession = true
              this.pending = {
                kind: 'meat',
                rawDishName: canonicalTrailDish,
                quantity: Math.max(1, trailQty || 1),
                askedAtMs: Date.now(),
              }
              toolsExecuted.push(`update_item(${capTarget.lineId}:qty=${capQty})`, `pending:meat(${trailQty}x ${canonicalTrailDish})`)
              const updatedLine = this.order.lines.find((l) => l.lineId === capTarget.lineId) || capTarget
              const capSpoken = formatKoreSpokenOrderReadback(
                { ...this.order, lines: [updatedLine] },
                { lang: this.lang, includeTotal: false }
              ).itemsReadback
              const trailPluralEs =
                trailQty > 1 ? `sus ${trailQty} ${trailFamNorm === 'nacho' ? 'nachos' : `${trailFamNorm}s`}` : `su ${trailFamNorm}`
              const trailPluralEn =
                trailQty > 1 ? `your ${trailQty} ${trailFamNorm === 'nacho' ? 'nachos' : `${trailFamNorm}s`}` : `your ${trailFamNorm}`
              const reply =
                this.lang === 'en'
                  ? `Got it, just ${capSpoken}. What meat would you like for ${trailPluralEn}?`
                  : `Perfecto, solamente ${capSpoken}. ¿De qué carne le gustaría ${trailPluralEs}?`
              return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
            }
          }
        }
      }
    }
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
        // v1.6.54 (#2 09:15 AM) + v1.6.55 (#5 12:12 PM): si llega carne suelta igual a la última línea (incl. "De asada también, por favor."),
        // JAMÁS responder confirmación fantasma ni ignorarla preguntando por bebida — confirmar/preguntar qué otro platillo quiere!
        if (
          lastMeats.length === 1 &&
          turnMeatsBare.length === 1 &&
          turnMeatsBare[0] === lastMeats[0] &&
          /^(?:(?:y|and|si|yes|de|con|of|tambien|also)\s+)*(?:carne\s+asada|al\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)(?:\s+(?:tambien|also|por\s+favor|please))*[.!?]*$/i.test(norm)
        ) {
          const meatLabel = lastMeats[0] === 'Pastor' ? 'al pastor' : lastMeats[0].toLowerCase()
          const meatLabelEn = lastMeats[0] === 'Pollo' ? 'chicken' : lastMeats[0] === 'Pastor' ? 'al pastor' : lastMeats[0].toLowerCase()
          const hasAdditiveMeatWord = /\b(?:tambien|also)\b/i.test(norm)
          this.pending = {
            kind: 'dish_for_meat',
            rawDishName: lastMeats[0],
            meat: lastMeats[0],
            quantity: 1,
            askedAtMs: Date.now(),
          }
          toolsExecuted.push(`guard:bare_meat_clarify_dish(${lastMeats[0]})`)
          const dishSpoken = this.lang === 'en' ? localizeDishNameEn(lastLine.name) : lastLine.name.toLowerCase()
          const meatPrepEs = meatLabel === 'al pastor' ? 'al pastor' : `de ${meatLabel}`
          const reply =
            this.lang === 'en'
              ? hasAdditiveMeatWord
                ? `What other dish would you like with ${meatLabelEn} — tacos, a burrito, mulita, or quesadilla?`
                : `Did you want another ${dishSpoken}, or a different item with ${meatLabelEn}?`
              : hasAdditiveMeatWord
                ? `¿Qué otro platillo le gustaría ${meatPrepEs}: tacos, burrito, mulita o quesadilla?`
                : `¿Quería otro ${dishSpoken}, o qué platillo le gustaría ${meatPrepEs}?`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
        // Fix v1.6.14 (#1215): si la última línea es Side Order Carne SIN carne aún en notes/modifiers,
        // una carne suelta ("de pollo", "asada") completa ESA orden en 0 ms en vez de preguntar qué platillo!
        const lastIsSideCarneWithoutMeat =
          normalizeKoreText(lastLine.name) === 'side order carne' &&
          extractCanonicalMeats(lastLine.notes || '').length === 0 &&
          extractCanonicalMeats(lastLine.modifiers.map((m) => m.name).join(' ')).length === 0
        if (
          lastIsSideCarneWithoutMeat &&
          turnMeatsBare.length === 1 &&
          /^(?:(?:no|si|sí|yes|de|con|of|a|an|un|una)\s*,?\s*)*(?:carne\s+asada|al\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|steak)[.!?]*$/i.test(
            norm
          )
        ) {
          const bareMeat = turnMeatsBare[0]
          const meatSpokenEs = bareMeat === 'Pastor' ? 'al pastor' : bareMeat.toLowerCase()
          const meatSpokenEn =
            bareMeat === 'Pollo' ? 'chicken' : bareMeat === 'Pastor' ? 'al pastor' : bareMeat.toLowerCase()
          const out = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            { line_id: lastLine.lineId, notes: appendNoteUnique(lastLine.notes, bareMeat) },
            this.buildToolOpts(customerText)
          )
          if (out.result.ok) {
            this.order = out.state
            this.lastAddedAtMs = Date.now()
            toolsExecuted.push(`update_item(${lastLine.lineId}:Side Order Carne[${bareMeat}])`)
            const ack = this.nextAck(this.lang)
            const reply =
              this.lang === 'en'
                ? `${ack}, ${meatSpokenEn} for your side of meat. ${this.nextTailPrompt()}`
                : `${ack}, su orden de carne de ${meatSpokenEs}. ${this.nextTailPrompt()}`
            return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
        }
        // v1.7.6 (11:44 AM cb08c112): Elipsis aditiva explícita con conjunción + cantidad/pronombre + carne
        // ("Y uno de pastor" tras 3x Super Mulita Asada, "Y dos de pollo" tras 2x Taco Asada, "And one al pastor"):
        // hereda en 0 ms la familia y el tier (Super / Meat Only / Regular) de la línea recién agregada sin preguntar de nuevo!
        const additivePronounMeatMatch =
          /^\s*(?:y|e|and|tambi[eé]n|tambien|also|plus)\s+(?:(?:me\s+(?:da|das)|dame|quiero|give\s+me)\s+)?(\d+|un|una|uno|otro|otra|one|another|dos|two|tres|three|cuatro|four|cinco|five|seis|six)\s+(?:m[aá]s\s+|more\s+)?(?:(?:de|al|con|with|of)\s+)?(?:carne\s+asada|al\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|steak)(?:\s+(?:por\s+favor|please|tambi[eé]n|tambien|also|too))?[.!?]*$/i.exec(
            norm
          )
        if (
          lastDishFam &&
          lastMeats.length === 1 &&
          turnMeatsBare.length === 1 &&
          additivePronounMeatMatch
        ) {
          const addMeat = turnMeatsBare[0]
          const rawAddTok = additivePronounMeatMatch[1].toLowerCase()
          const addQty = /^(?:un|una|uno|otro|otra|one|another|1)$/.test(rawAddTok)
            ? 1
            : NUMBER_WORD_MAP[rawAddTok] ?? (Number.parseInt(rawAddTok, 10) || 1)
          const inheritedIsSuper = /\bsuper\b/i.test(lastLine.name)
          const inheritedIsMeatOnly = /\bmeat\s+only\b/i.test(lastLine.name)
          const candidateSku =
            inheritedIsMeatOnly && lastDishFam === 'Burrito'
              ? `${inheritedIsSuper ? 'Meat Only Super Burrito' : 'Meat Only Burrito'} ${addMeat}`
              : `${inheritedIsSuper ? `Super ${lastDishFam}` : lastDishFam} ${addMeat}`
          const addOut = applyKoreTool(
            this.order,
            this.menu,
            'add_item',
            { item_name: candidateSku, quantity: addQty },
            this.buildToolOpts(`${candidateSku} ${customerText}`)
          )
          if (addOut.result.ok) {
            this.order = addOut.state
            const addedLine = this.order.lines[this.order.lines.length - 1]
            if (addedLine) {
              this.lastAddedLineId = addedLine.lineId
              this.lastAddedAtMs = Date.now()
              this.lastTurnAddedLineIds = new Set([addedLine.lineId])
              this.lastTurnAddedAtMs = this.lastAddedAtMs
            }
            toolsExecuted.push(`add_item(${addQty}x ${candidateSku})`)
            const spoken = addedLine
              ? formatKoreSpokenOrderReadback(
                  { ...this.order, lines: [addedLine] },
                  { lang: this.lang, includeTotal: false }
                ).itemsReadback
              : candidateSku
            const ack = addedLine ? this.ackForLines([addedLine], this.lang) : this.nextAck(this.lang)
            return this.finishTurn(
              `${ack}, ${spoken}. ${this.nextTailPrompt()}`,
              toolsExecuted,
              false,
              undefined,
              true,
              t0,
              customerAskedOunces,
              askedTotal
            )
          }
        }

        // Guardia Orden #222 (v1.5.2): carne distinta suelta ("carnitas", "al pastor") SIN palabra de cambio/reemplazo
        // JAMÁS debe sobrescribir la carne de la última línea confirmada -> preguntar qué platillo quiere de esa carne en 0 ms!
        const bareMeatWithQtyAfterItem =
          /^\s*(?:(\d+|un|una|uno|one|dos|two|tres|three|cuatro|four|cinco|five|seis|six|siete|seven|ocho|eight|nueve|nine|diez|ten|doce|twelve)\s+)?(?:(?:de|con|of|a|an)\s+)?(?:carne\s+asada|al\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|steak)[.!?]*$/i.exec(
            norm
          )
        if (
          turnMeatsBare.length === 1 &&
          (lastMeats.length !== 1 || turnMeatsBare[0] !== lastMeats[0]) &&
          bareMeatWithQtyAfterItem
        ) {
          const bareMeat = turnMeatsBare[0]
          const rawLeadQty = (bareMeatWithQtyAfterItem[1] || '').toLowerCase()
          const parsedBareQty = rawLeadQty ? NUMBER_WORD_MAP[rawLeadQty] ?? (Number.parseInt(rawLeadQty, 10) || 1) : 1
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
            quantity: Math.max(1, parsedBareQty),
            askedAtMs: Date.now(),
          }
          toolsExecuted.push(`guard:bare_meat_no_overwrite(${bareMeat})`)
          const prevDishHintEs =
            lastDishFam === 'Mulita' ? 'mulitas, tacos, burrito o quesadilla'
              : lastDishFam === 'Torta' ? 'torta, tacos, burrito o quesadilla'
                : lastDishFam === 'Quesadilla' ? 'quesadilla, tacos, sope o burrito'
                  : 'tacos, sope, burrito o quesadilla'
          const prevDishHintEn =
            lastDishFam === 'Mulita' ? 'mulitas, tacos, a burrito, or quesadilla'
              : lastDishFam === 'Torta' ? 'a torta, tacos, burrito, or quesadilla'
                : lastDishFam === 'Quesadilla' ? 'a quesadilla, tacos, sope, or burrito'
                  : 'tacos, a sope, burrito, or quesadilla'
          const reply =
            this.lang === 'en'
              ? `What would you like with ${meatSpoken} — ${prevDishHintEn}?`
              : `¿Qué platillo le gustaría de ${meatSpoken}: ${prevDishHintEs}?`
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

    // ─── FAST-PATH #2e3b (v1.6.4, Fix sesión real 5b41ec84): si hay Beans pagado ($2.49) y el cliente aclara "the free ones" / "los gratis" / "de cortesía" -> cambiar a Frijol de la Olla (Cortesía) ($0.00) en 0 ms! ───
    if (!this.pending && this.order.lines.length > 0 && !CUSTOMER_QUESTION_RE.test(customerText)) {
      const targetPaidBeans = [...this.order.lines]
        .reverse()
        .find((l) => /^beans$/i.test(l.name.trim()) && l.basePriceCents > 0)
      const isFreeBeanClarify =
        /\b(?:free|gratis|cortes[ií]a|complimentary)\b/i.test(norm) &&
        !/\b(?:refried|refrit[oa]s?|tacos?|burritos?|tortas?|sopes?|quesadillas?|mulitas?|nachos?|platos?|horchatas?|cocas?|cokes?|sprites?|fantas?|caf[eé]s?|coffees?|champurrados?)\b/i.test(norm)
      if (targetPaidBeans && isFreeBeanClarify) {
        const prevOrder = this.order
        const outRm = applyKoreTool(
          this.order,
          this.menu,
          'remove_item',
          { line_id: targetPaidBeans.lineId },
          this.buildToolOpts(customerText)
        )
        if (outRm.result.ok) {
          const addOpts: KoreToolOptions = {
            ...this.buildToolOpts('Frijol de la Olla (Cortesía)'),
            ...(targetPaidBeans.subOrder ? { subOrder: targetPaidBeans.subOrder } : {}),
          }
          const outAdd = applyKoreTool(
            outRm.state,
            this.menu,
            'add_item',
            { item_name: 'courtesy:item:frijol_de_la_olla', quantity: targetPaidBeans.quantity },
            addOpts
          )
          if (outAdd.result.ok) {
            this.order = outAdd.state
            this.hadCorrectionOrEditInSession = true
            this.lastAddedAtMs = Date.now()
            const newLineId = (outAdd.result as { line_id?: string }).line_id || 'L?'
            toolsExecuted.push(`replace_paid_beans_with_courtesy(${targetPaidBeans.lineId}->${newLineId})`)
            const ack = this.nextAck(this.lang)
            const reply =
              this.lang === 'en'
                ? `${ack}, switched that to the complimentary cup of whole pot beans. ${this.nextTailPrompt()}`
                : `${ack}, se lo cambié al vasito de frijol de la olla de cortesía. ${this.nextTailPrompt()}`
            return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
          this.order = prevOrder
        }
      }
    }

    // ─── FAST-PATH #2e3c (v1.6.7, Fix simulación 9776acb4): si ya hay Cebolla Asada (Cortesía) en carrito y el cliente aclara "I don't want the onion, I just want the jalapeños" / "sin jalapeños" / "separen el jalapeño" -> actualizar nota en 0 ms! ───
    if (!this.pending && this.order.lines.length > 0 && !CUSTOMER_QUESTION_RE.test(customerText)) {
      const targetCebolla = [...this.order.lines]
        .reverse()
        .find((l) => l.itemGuid === 'courtesy:item:cebolla_asada' || /^cebolla\s+asada\s*\(cortes[ií]a\)$/i.test(l.name.trim()))
      const hasOtherDishInTurn =
        /\b(?:tacos?|burritos?|tortas?|sopes?|quesadillas?|mulitas?|nachos?|platos?|horchatas?|jamaicas?|cocas?|cokes?|sprites?|fantas?|caf[eé]s?|coffees?|champurrados?|flan|cheesecake)\b/i.test(
          norm
        )
      if (targetCebolla && !hasOtherDishInTurn) {
        const splitNote = detectCebollaJalapenoSplitNote(customerText, { standalone: true })
        if (splitNote) {
          const updatedLines = this.order.lines.map((l) =>
            l.lineId === targetCebolla.lineId ? { ...l, notes: splitNote } : l
          )
          this.order = { ...this.order, lines: updatedLines, version: (this.order.version || 0) + 1 }
          this.hadCorrectionOrEditInSession = true
          this.lastAddedAtMs = Date.now()
          toolsExecuted.push(`update_item:cebolla_split(${targetCebolla.lineId}:${splitNote})`)
          const ack = this.nextAck(this.lang)
          const spoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: [{ ...targetCebolla, notes: splitNote }] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const reply =
            this.lang === 'en'
              ? `${ack}, updated that to ${spoken}. ${this.nextTailPrompt()}`
              : `${ack}, lo actualicé a ${spoken}. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
    }

    // ─── FAST-PATH #2f (v1.6.11 + v1.7.0 §D.2): Partir línea existente qty >= 2 ("One asada, one cheese.") SIN secuestrar turnos aditivos ("And 4 pastor, 2 chicken")! ───
    const startsWithAdditiveLeadFor2f =
      /^[¿¡.,!?\s]*(?:(?:s[ií]|si|yes|yeah|ok|okay)\s*[,!?.]*\s*)?(?:y|e|and|plus|also|tambi[eé]n|adem[aá]s)\b/i.test(
        customerText.trim()
      ) || ADDITIVE_QTY_CUE_RE.test(norm)
    if (
      !this.pending &&
      !startsWithAdditiveLeadFor2f &&
      this.order.lines.length > 0 &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      !ANY_DRINK_LINE_RE.test(norm)
    ) {
      const hasOtherUnrelatedWords = /\b(?:flans?|cheesecakes?|nachos?|tortas?|burritos?|taco\s+plates?|platos?|sin\s+(?!carne\b)|no\s+(?!meat\b|carne\b)|without\s+(?!meat\b)|extra|guac|crema|salsa|dorad[oa]|aparte|side|dame|deme|ponme|quiero|me\s+da|can\s+i|let\s+me|give\s+me)\b/i.test(
        norm
      )
      if (!hasOtherUnrelatedWords) {
        const splitSegs = customerText
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[.!?¿¡]+/g, ' ')
          .split(/\b(?:y|e|and|then)\b|[,;]+/i)
          .map((s) => normalizeKoreText(s))
          .filter(Boolean)
        if (splitSegs.length >= 2) {
          const curSub = this.activeSubOrder ?? 1
          const candidateLine = [...this.order.lines]
            .reverse()
            .find(
              (l) =>
                getEffectiveLineSubOrder(l) === curSub &&
                l.quantity >= 2 &&
                /^(?:super\s+)?(?:mulita|quesadilla|sope|taco)\b/i.test(l.name.trim())
            )
          // v1.6.51 (#1100 69ac92a2): NO partir una línea anterior solo porque `sumQty === candidateLine.quantity`
          // cuando ya se agregó otro platillo después (`L4: Burrito Asada` tras `L3: 4x Taco Asada`) o repiten el platillo
          // ("dos tacos de asada y dos de buche") sin palabra explícita de cambio/división (preserva `d5166671` "One asada, one cheese.").
          const hasExplicitSplitCue =
            /\b(?:actually|instead|change|switch|split|make\s+(?:them|those|it)|half\s+and\s+half|mitad\s+y\s+mitad|en\s+vez|en\s+lugar|mejor|cambi\w*|hazl[oa]s?|ponl[oa]s?|de\s+es[oa]s?|de\s+los|de\s+las|es[oa]s\s+mism[oa]s|part[ei]\w*)\b/i.test(
              norm
            )
          const isStaleSplitTarget = Boolean(
            candidateLine && this.lastAddedLineId && candidateLine.lineId !== this.lastAddedLineId
          )
          const namesDishAgainWithoutCue =
            !hasExplicitSplitCue && /\b(?:tacos?|mulitas?|quesadillas?|sopes?)\b/i.test(norm)
          if (candidateLine && (hasExplicitSplitCue || (!isStaleSplitTarget && !namesDishAgainWithoutCue))) {
            const isSuperLine = /^super\s+/i.test(candidateLine.name.trim())
            const familyMatch = /^(?:super\s+)?(mulita|quesadilla|sope|taco)\b/i.exec(candidateLine.name.trim())
            const baseFamily = familyMatch ? familyMatch[1].charAt(0).toUpperCase() + familyMatch[1].slice(1).toLowerCase() : ''
            const cheeseBaseSku =
              baseFamily === 'Mulita'
                ? 'Mulita Queso'
                : baseFamily === 'Quesadilla'
                  ? 'Quesadilla Queso'
                  : baseFamily === 'Sope'
                    ? 'Sope Queso'
                    : null
            const parts: Array<{ sku: string; qty: number; isMeatless: boolean }> = []
            let okParse = Boolean(baseFamily)
            for (const seg of splitSegs) {
              const cleanedSeg = seg
                .replace(/\b(?:mulitas?|quesadillas?|sopes?|tacos?|please|por\s+favor)\b/gi, ' ')
                .replace(/\s{2,}/g, ' ')
                .trim()
              const segMeats = extractCanonicalMeats(cleanedSeg)
              const segCheese =
                segMeats.length === 0 &&
                /\b(?:no\s+meat|without\s+meat|sin\s+carne|meatless|solo\s+queso|puro\s+queso|plain\s+cheese|only\s+cheese|just\s+cheese|cheese\s+only|queso|cheese)\b/i.test(
                  cleanedSeg
                )
              const segQtyMatch =
                /\b(\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)\b/i.exec(
                  cleanedSeg
                )
              const segQtyTok = segQtyMatch ? segQtyMatch[1].toLowerCase() : ''
              const segQty = segQtyTok ? NUMBER_WORD_MAP[segQtyTok] ?? Number.parseInt(segQtyTok, 10) : 1
              if (!Number.isFinite(segQty) || segQty < 1 || segQty > 99) {
                okParse = false
                break
              }
              if (segCheese && cheeseBaseSku) {
                const sku = isSuperLine && this.itemHasSuperCounterpart(cheeseBaseSku) ? `Super ${cheeseBaseSku}` : cheeseBaseSku
                parts.push({ sku, qty: segQty, isMeatless: true })
              } else if (segMeats.length === 1) {
                const meatBaseSku = `${baseFamily} ${segMeats[0]}`
                const sku = isSuperLine && this.itemHasSuperCounterpart(meatBaseSku) ? `Super ${meatBaseSku}` : meatBaseSku
                if (!this.findMenuItem(sku)) {
                  okParse = false
                  break
                }
                parts.push({ sku, qty: segQty, isMeatless: false })
              } else {
                okParse = false
                break
              }
            }
            const mergedMap = new Map<string, { sku: string; qty: number; isMeatless: boolean }>()
            for (const pt of parts) {
              const prev = mergedMap.get(pt.sku)
              if (prev) prev.qty += pt.qty
              else mergedMap.set(pt.sku, { ...pt })
            }
            const mergedParts = Array.from(mergedMap.values())
            const sumQty = mergedParts.reduce((a, p) => a + p.qty, 0)
            const candidateExistingMeats = extractCanonicalMeats(candidateLine.name)
            const includesExistingMeat =
              hasExplicitSplitCue ||
              candidateExistingMeats.length === 0 ||
              mergedParts.some((mp) =>
                candidateExistingMeats.some((em) => normalizeKoreText(mp.sku).includes(normalizeKoreText(em)))
              )
            if (okParse && includesExistingMeat && mergedParts.length >= 2 && sumQty === candidateLine.quantity) {
              const orderBeforeSplit = this.order
              const inheritedMods = candidateLine.modifiers.map((m) => m.name)
              const first = mergedParts[0]
              const updOut = applyKoreTool(
                this.order,
                this.menu,
                'update_item',
                { line_id: candidateLine.lineId, quantity: first.qty, replace_item_name: first.sku },
                this.buildToolOpts(`${first.sku} ${isSuperLine ? 'super' : 'regular'}`)
              )
              if (updOut.result.ok) {
                this.order = updOut.state
                let allSplitOk = true
                const resultingIds = [candidateLine.lineId]
                for (let k = 1; k < mergedParts.length; k++) {
                  const pt = mergedParts[k]
                  const addOut = applyKoreTool(
                    this.order,
                    this.menu,
                    'add_item',
                    {
                      item_name: pt.sku,
                      quantity: pt.qty,
                      ...(inheritedMods.length > 0 ? { modifiers: inheritedMods } : {}),
                      ...(candidateLine.notes ? { notes: candidateLine.notes } : {}),
                    },
                    this.buildToolOpts(`${pt.sku} ${isSuperLine ? 'super' : 'regular'}`)
                  )
                  if (addOut.result.ok) {
                    this.order = addOut.state
                    const addedL = this.order.lines[this.order.lines.length - 1]
                    if (addedL) resultingIds.push(addedL.lineId)
                  } else {
                    allSplitOk = false
                    break
                  }
                }
                if (allSplitOk) {
                  this.hadCorrectionOrEditInSession = true
                  this.lastAddedLineId = resultingIds[resultingIds.length - 1]
                  this.lastAddedAtMs = Date.now()
                  this.syncSessionMeatTierFromOrder()
                  toolsExecuted.push(`split_line:fast(${candidateLine.lineId}->${mergedParts.map((p) => `${p.qty}x ${p.sku}`).join('+')})`)
                  const resultLines = this.order.lines.filter((l) => resultingIds.includes(l.lineId))
                  const spoken = formatKoreSpokenOrderReadback(
                    { ...this.order, lines: resultLines },
                    { lang: this.lang, includeTotal: false }
                  ).itemsReadback
                  const reply = `${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}`
                  return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
                }
              }
              this.order = orderBeforeSplit
            }
          }
        }
      }
    }

    // ─── FAST-PATH #2e4 (v1.5.5 + v1.6.37 #1a6412f3): 1 o más carnes sueltas sin platillo ("De lengua." / "uno de lengua y uno de cabeza") -> dish_for_meat en 0 ms ───
    if (!this.pending && !this.order.lines.some((l) => !ANY_DRINK_LINE_RE.test(l.name)) && !EXTRA_DISH_ONLY_RE.test(customerText)) {
      const bareMeatEmpty = extractCanonicalMeats(norm)
      if (bareMeatEmpty.length >= 2) {
        const segRe =
          /\b(\d+|un|una|uno|one|dos|two|tres|three|cuatro|four|cinco|five)?\s*(?:de\s+|of\s+)?(carne\s+asada|al\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|steak)\b/gi
        const multiBare: Array<{ meat: string; qty: number }> = []
        let sm: RegExpExecArray | null
        while ((sm = segRe.exec(norm)) !== null) {
          const qRaw = (sm[1] || '').toLowerCase()
          const qVal = qRaw ? NUMBER_WORD_MAP[qRaw] ?? (Number.parseInt(qRaw, 10) || 1) : 1
          const meatKey = normalizeKoreText(sm[2])
          const canonical = CANONICAL_MEAT_LABEL[meatKey]
          if (canonical) multiBare.push({ meat: canonical, qty: Math.max(1, qVal) })
        }
        const strippedResidue = norm
          .replace(segRe, ' ')
          .replace(/\b(?:me\s+da[sn]?|dame|quiero|can\s+i\s+(?:get|have)|let\s+me\s+get|i'?ll\s+take|y|e|and|por\s+favor|please)\b/gi, ' ')
          .replace(/[^a-z0-9]+/gi, '')
          .trim()
        if (multiBare.length >= 2 && strippedResidue.length === 0) {
          const totalBareQty = multiBare.reduce((s, e) => s + e.qty, 0)
          const meatListEs = multiBare.map((e) => (e.meat === 'Pastor' ? 'al pastor' : `de ${e.meat.toLowerCase()}`)).join(' y ')
          const meatListEn = multiBare.map((e) => (e.meat === 'Pollo' ? 'chicken' : e.meat.toLowerCase())).join(' and ')
          // v1.6.55 (#7 12:15 PM): si la respuesta inmediata anterior de Kore explicó UN solo platillo con Regular/Super
          // (ej. "La mulita regular... mientras que la super mulita..."), preservar ese platillo en `pending='tier'`
          // con `partialSelectedMeats` para que "regulares" agregue directo las mulitas sin perder el contexto!
          const prevKoreText = normalizeKoreText([...this.history].reverse().find((h) => h.role === 'kore')?.text || '')
          const recentTierFamilies: Array<{ re: RegExp; canonical: 'Mulita' | 'Quesadilla' | 'Burrito'; pluralEs: string; pluralEn: string; pronEs: string }> = [
            { re: /\bmulitas?\b/, canonical: 'Mulita', pluralEs: 'mulitas', pluralEn: 'mulitas', pronEs: 'las' },
            { re: /\bquesadillas?\b/, canonical: 'Quesadilla', pluralEs: 'quesadillas', pluralEn: 'quesadillas', pronEs: 'las' },
            { re: /\bburritos?\b/, canonical: 'Burrito', pluralEs: 'burritos', pluralEn: 'burritos', pronEs: 'los' },
          ]
          const matchedTierFams = recentTierFamilies.filter((f) => f.re.test(prevKoreText))
          const hasOtherDishInPrev = /\b(?:tacos?|sopes?|tortas?|nachos?|platos?)\b/.test(prevKoreText)
          const prevWasTierExplanation = /\b(?:regular|super|gustaria\s+ordenar|would\s+you\s+like\s+to\s+order)\b/.test(prevKoreText)
          if (matchedTierFams.length === 1 && !hasOtherDishInPrev && prevWasTierExplanation) {
            const fam = matchedTierFams[0]
            this.pending = {
              kind: 'tier',
              rawDishName: fam.canonical,
              partialSelectedMeats: multiBare,
              quantity: totalBareQty,
              tierAskCount: 1,
              askedAtMs: Date.now(),
            }
            toolsExecuted.push(`guard:bare_multi_meat_recent_dish_tier(${fam.canonical}:${multiBare.map((e) => `${e.qty}x${e.meat}`).join('+')})`)
            const reply =
              this.lang === 'en'
                ? `Would you like your ${fam.pluralEn} with ${meatListEn} regular or super?`
                : `¿Sus ${fam.pluralEs} ${meatListEs} ${fam.pronEs} prefiere regulares o super?`
            return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
          this.pending = {
            kind: 'dish_for_meat',
            rawDishName: multiBare.map((e) => e.meat).join(' y '),
            meat: multiBare[0].meat,
            partialSelectedMeats: multiBare,
            quantity: totalBareQty,
            askedAtMs: Date.now(),
          }
          toolsExecuted.push(`guard:bare_multi_meat_empty_cart(${multiBare.map((e) => `${e.qty}x${e.meat}`).join('+')})`)
          const reply =
            this.lang === 'en'
              ? `What dish would you like with ${meatListEn} — tacos, burritos, mulitas, quesadillas, or sopes?`
              : `¿Qué platillo le gustaría ${meatListEs}: tacos, burritos, mulitas, quesadillas o sopes?`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
      const bareSingleMeatEmptyMatch =
        /^\s*(?:(?:por\s+favor|please|la|el|me\s+da|dame|quiero)\s+)*(?:(\d+|un|una|uno|one|dos|two|tres|three|cuatro|four|cinco|five|seis|six|siete|seven|ocho|eight|nueve|nine|diez|ten|doce|twelve)\s+)?(?:(?:de|con|of|a|an|la|el)\s+)?(?:carne\s+asada|al\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|steak)(?:\s+(?:por\s+favor|please))*[.!?]*$/i.exec(
          norm
        )
      if (bareMeatEmpty.length === 1 && bareSingleMeatEmptyMatch) {
        const bareMeat = bareMeatEmpty[0]
        const rawEmptyQty = (bareSingleMeatEmptyMatch[1] || '').toLowerCase()
        const parsedEmptyQty = rawEmptyQty ? NUMBER_WORD_MAP[rawEmptyQty] ?? (Number.parseInt(rawEmptyQty, 10) || 1) : 1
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
        const prevKoreTextSingle = normalizeKoreText([...this.history].reverse().find((h) => h.role === 'kore')?.text || '')
        const singleTierFamilies: Array<{ re: RegExp; canonical: 'Mulita' | 'Quesadilla' | 'Burrito'; singEs: string; pluralEs: string; singEn: string; pluralEn: string; pronSingEs: string; pronPluralEs: string }> = [
          { re: /\bmulitas?\b/, canonical: 'Mulita', singEs: 'mulita', pluralEs: 'mulitas', singEn: 'mulita', pluralEn: 'mulitas', pronSingEs: 'la', pronPluralEs: 'las' },
          { re: /\bquesadillas?\b/, canonical: 'Quesadilla', singEs: 'quesadilla', pluralEs: 'quesadillas', singEn: 'quesadilla', pluralEn: 'quesadillas', pronSingEs: 'la', pronPluralEs: 'las' },
          { re: /\bburritos?\b/, canonical: 'Burrito', singEs: 'burrito', pluralEs: 'burritos', singEn: 'burrito', pluralEn: 'burritos', pronSingEs: 'lo', pronPluralEs: 'los' },
        ]
        const matchedSingleFams = singleTierFamilies.filter((f) => f.re.test(prevKoreTextSingle))
        const hasOtherDishSingle = /\b(?:tacos?|sopes?|tortas?|nachos?|platos?)\b/.test(prevKoreTextSingle)
        const prevWasSingleTierExpl = /\b(?:regular|super|gustaria\s+ordenar|would\s+you\s+like\s+to\s+order)\b/.test(prevKoreTextSingle)
        if (matchedSingleFams.length === 1 && !hasOtherDishSingle && prevWasSingleTierExpl) {
          const fam = matchedSingleFams[0]
          const qtyClean = Math.max(1, parsedEmptyQty)
          this.pending = {
            kind: 'tier',
            rawDishName: `${fam.canonical} ${bareMeat}`,
            meat: bareMeat,
            quantity: qtyClean,
            tierAskCount: 1,
            askedAtMs: Date.now(),
          }
          toolsExecuted.push(`guard:bare_meat_recent_dish_tier(${qtyClean}x${fam.canonical}:${bareMeat})`)
          const nounEs = qtyClean === 1 ? `su ${fam.singEs}` : `sus ${qtyClean} ${fam.pluralEs}`
          const pronEs = qtyClean === 1 ? fam.pronSingEs : fam.pronPluralEs
          const meatPrepEs = bareMeat === 'Pastor' ? 'al pastor' : `de ${meatSpoken}`
          const nounEn = qtyClean === 1 ? `your ${fam.singEn}` : `your ${qtyClean} ${fam.pluralEn}`
          const reply =
            this.lang === 'en'
              ? `Would you like ${nounEn} with ${meatSpoken} regular or super?`
              : `¿${nounEs.charAt(0).toUpperCase() + nounEs.slice(1)} ${meatPrepEs} ${pronEs} prefiere ${qtyClean === 1 ? 'regular o super' : 'regulares o super'}?`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
        this.pending = {
          kind: 'dish_for_meat',
          rawDishName: bareMeat,
          meat: bareMeat,
          quantity: Math.max(1, parsedEmptyQty),
          askedAtMs: Date.now(),
        }
        toolsExecuted.push(`guard:bare_meat_empty_cart(${bareMeat})`)
        const reply =
          this.lang === 'en'
            ? `What would you like with ${meatSpoken} — tacos, a burrito, mulita, quesadilla, or sope?`
            : `¿Qué platillo le gustaría de ${meatSpoken}: tacos, burrito, mulita, quesadilla o sope?`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }

    // ─── FAST-PATH #2g (v1.6.1, bug 514af61e): Seguimiento escueto de tortilla ("de harina" / "de maíz" / "flour" / "corn") en 0 ms ───
    if (
      !this.pending &&
      this.order.lines.length > 0 &&
      !EXTRA_ITEM_IN_REPLY_RE.test(customerText) &&
      /^(?:(?:en|con|de|in|with|por\s+favor|please|si|sí|yes|uh|um|ah|eh)\s*,?\s*)*(?:(?:en|con|de)\s+)?(?:tortillas?\s+de\s+)?(?:harina|flour|flower|ma[ií]z|corn)(?:\s*,?\s*(?:por\s+favor|please))?[.!?]*$/i.test(
        customerText.trim()
      )
    ) {
      const subLines = this.order.lines.filter((l) => getEffectiveLineSubOrder(l) === this.activeSubOrder)
      const scopeLines = subLines.length > 0 ? subLines : this.order.lines
      const unsatisfiedTortillaLines = scopeLines.filter(
        (l) => this.itemHasTortillaChoiceGroup(l.name) && !this.lineHasTortillaChoiceSatisfied(l)
      )
      const wantsFlour = /\b(?:harina|flour|flower)\b/i.test(norm)
      const wantsCorn = /\b(?:maiz|mais|corn)\b/i.test(norm)
      if (unsatisfiedTortillaLines.length === 1 && wantsFlour !== wantsCorn) {
        const targetPlate = unsatisfiedTortillaLines[0]
        const tortMod = wantsFlour ? 'Flour Tortilla' : 'Corn Tortilla'
        const out = applyKoreTool(
          this.order,
          this.menu,
          'update_item',
          { line_id: targetPlate.lineId, add_modifiers: [tortMod] },
          this.buildToolOpts(customerText)
        )
        if (out.result.ok) {
          this.order = out.state
          toolsExecuted.push(`update_item:fast_tortilla(${targetPlate.lineId}:${tortMod})`)
          const updatedLine = this.order.lines.find((l) => l.lineId === targetPlate.lineId)
          const spoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: updatedLine ? [updatedLine] : [] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const reply = `${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      } else if (unsatisfiedTortillaLines.length === 0) {
        const lastFoodLine = [...scopeLines].reverse().find((l) => !ANY_DRINK_LINE_RE.test(l.name))
        if (
          lastFoodLine &&
          (/\bburrito\b/i.test(lastFoodLine.name) ||
            /\bsope\b/i.test(lastFoodLine.name) ||
            (/^taco\b/i.test(lastFoodLine.name.trim()) && !/^taco\s+plate\b/i.test(lastFoodLine.name.trim())))
        ) {
          toolsExecuted.push(
            /\bburrito\b/i.test(lastFoodLine.name)
              ? wantsCorn && !wantsFlour
                ? 'fast:burrito_corn_unavailable'
                : 'fast:burrito_flour_already_included'
              : 'fast:corn_only_tortilla_info'
          )
          const reply = this.buildNonTortillaGroupReply(lastFoodLine.name, customerText)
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

    // ─── FAST-PATH #2f1b (v1.7.0 §D.2, #163 #27): Split parcial de modificadores ("in one of them no tomato", "uno de los burritos sin arroz") clonando SKU y tier exactos (2x Super -> 1x Super + 1x Super [mod]) ───
    if (
      !this.pending &&
      this.order.lines.length > 0 &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      !/\b(?:remove|cancel|delete|drop|take\s+off|quita\w*|saca\w*|borra\w*|elimina\w*)\b/i.test(
        norm.replace(/\b(?:take\s+off|quita(?:le|r)?|hold)\s+(?:the\s+|el\s+|la\s+|los\s+)?(?:tomato(?:es)?|tomates?|onions?|cebollas?|cilantro|cheese|queso|sour\s+cream|crema|guacamole|guac|aguacate|rice|arroz|beans?|frijol(?:es)?|lettuce|lechuga|mayo|mayonesa|salsa|sauce)\b/gi, ' ')
      ) &&
      /\b(?:(?:in|on|for)\s+(?:one|1)\s+of\s+(?:them|those|the\s+[a-z]+)|(?:one|1)\s+of\s+(?:them|those|the\s+[a-z]+)\s+(?:with|without|no|sin|con|light|easy|hold|make)|(?:en\s+)?un[ao]\s+de\s+(?:ellos|ellas|(?:los|las)\s+[a-záéíóúñ]+)|solo\s+un[ao]\s+(?:sin|con|no))\b/i.test(
        customerText
      )
    ) {
      const curSubSplit = this.activeSubOrder ?? 1
      const splitFamCheck: ReadonlyArray<[RegExp, RegExp]> = [
        [/\bburritos?\b/i, /\bburrito\b/i],
        [/\btortas?\b/i, /\btorta\b/i],
        [/\bquesadillas?\b/i, /\bquesadilla\b/i],
        [/\bmulitas?\b/i, /\bmulita\b/i],
        [/\bsopes?\b/i, /\bsope\b/i],
        [/\bnachos?\b/i, /\bnachos\b/i],
        [/\btacos?\b/i, /^taco\b/i],
      ]
      const matchedFamPair = splitFamCheck.find(([cueRe]) => cueRe.test(norm))
      const candidateSplitLines = [...this.order.lines]
        .reverse()
        .filter(
          (l) =>
            getEffectiveLineSubOrder(l) === curSubSplit &&
            l.quantity >= 2 &&
            !ANY_DRINK_LINE_RE.test(l.name) &&
            (!matchedFamPair || matchedFamPair[1].test(l.name))
        )
      const parentLine = candidateSplitLines[0]
      if (parentLine) {
        const parentMenuItem = this.findMenuItem(parentLine.name)
        const newSplitMods = extractTurnExplicitModifiersForItem(customerText, parentLine.name, parentMenuItem)
        const wantsLightRiceSplit =
          /\b(?:(?:un\s+)?(?:poquit[oa]|poc[oa])|menos|(?:light|easy)(?:\s+on(?:\s+the)?)?|less)\s+(?:de\s+)?(?:arroz|rice)\b/i.test(customerText) &&
          !/\b(?:sin|no|without)\s+(?:arroz|rice)\b/i.test(customerText)
        const wantsLightBeansSplit =
          /\b(?:(?:un\s+)?(?:poquit[oa]s?|poc[oa]s?)|menos|(?:light|easy)(?:\s+on(?:\s+the)?)?|less)\s+(?:de\s+)?(?:frijol(?:es)?|beans?)\b/i.test(customerText) &&
          !/\b(?:sin|no|without)\s+(?:frijol(?:es)?|beans?)\b/i.test(customerText)
        let splitExtraNote = ''
        if (wantsLightRiceSplit) splitExtraNote = appendNoteUnique(splitExtraNote, 'Poco arroz')
        if (wantsLightBeansSplit) splitExtraNote = appendNoteUnique(splitExtraNote, 'Pocos frijoles')
        if (newSplitMods.length > 0 || splitExtraNote) {
          const inheritedParentMods = parentLine.modifiers.map((m) => m.name)
          const mergedChildMods = mergeModifiersUnique(inheritedParentMods, newSplitMods)
          const mergedChildNotes = mergeLineNotesPreservingClauses(parentLine.notes || '', splitExtraNote).mergedNotes
          const parentTierHint = /^super\s+/i.test(parentLine.name) ? 'super' : 'regular'
          const decOut = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            { line_id: parentLine.lineId, quantity: parentLine.quantity - 1 },
            this.buildToolOpts(`${parentLine.name} ${parentTierHint}`)
          )
          if (decOut.result.ok) {
            const addChildOut = applyKoreTool(
              decOut.state,
              this.menu,
              'add_item',
              {
                item_name: parentLine.name,
                quantity: 1,
                modifiers: mergedChildMods,
                notes: mergedChildNotes,
              },
              this.buildToolOpts(`${parentLine.name} ${parentTierHint} ${customerText}`)
            )
            if (addChildOut.result.ok) {
              this.order = addChildOut.state
              this.hadCorrectionOrEditInSession = true
              const childLine = this.order.lines[this.order.lines.length - 1]
              const remParent = this.order.lines.find((l) => l.lineId === parentLine.lineId)
              if (childLine) {
                this.lastAddedLineId = childLine.lineId
                this.lastAddedAtMs = Date.now()
              }
              toolsExecuted.push(`split_item:partial_one_of_them(${parentLine.lineId}:${parentLine.quantity}->${parentLine.quantity - 1}+1x ${parentLine.name})`)
              const spokenSplit = formatKoreSpokenOrderReadback(
                { ...this.order, lines: [remParent, childLine].filter(Boolean) as KoreOrderState['lines'] },
                { lang: this.lang, includeTotal: false }
              ).itemsReadback
              const ack = this.nextAck(this.lang)
              return this.finishTurn(
                `${ack}, ${spokenSplit}. ${this.nextTailPrompt()}`,
                toolsExecuted,
                false,
                undefined,
                true,
                t0,
                customerAskedOunces,
                askedTotal
              )
            }
          }
        }
      }
    }

    // ─── FAST-PATH #2f1b2 (v1.7.3, WAV 0a5d905d): "one asada taco on the side like on a separate plate by itself" -> parte 2x -> 1x + 1x [En otro plato] (preserva total 4 tacos, cero 5.º taco extra!) ───
    if (
      !this.pending &&
      this.order.lines.length > 0 &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      /\b(?:(?:on|in)\s+(?:a\s+|the\s+|its\s+own\s+)?(?:separate|another|different)\s+plate|by\s+itself|en\s+otro\s+plato|en\s+un\s+plato\s+(?:aparte|separado)|aparte\s+en\s+(?:un|otro)\s+plato)\b/i.test(
        norm
      ) &&
      /\b(?:one|1|un|uno|una)\b/i.test(norm) &&
      !/\b(?:more|also|another|extra|plus|add|agregar|adem[aá]s|tambi[eé]n|m[aá]s|otro\s+m[aá]s|two|three|four|five|\d{2,}|[2-9])\b/i.test(
        norm.replace(/\banother\s+plate\b/gi, ' ')
      )
    ) {
      const curSubSep = this.activeSubOrder ?? 1
      const reqMeatsSep = extractCanonicalMeats(customerText)
      const wantsTacoSep = /\btacos?\b/i.test(norm)
      const matchingSepLines = [...this.order.lines]
        .reverse()
        .filter((l) => {
          if (getEffectiveLineSubOrder(l) !== curSubSep) return false
          if (ANY_DRINK_LINE_RE.test(l.name) || /^taco\s+plate\b/i.test(l.name)) return false
          if (wantsTacoSep && !/^taco\b/i.test(l.name)) return false
          if (reqMeatsSep.length > 0) {
            const ln = normalizeKoreText(l.name)
            return reqMeatsSep.some((m) => ln.includes(normalizeKoreText(m)))
          }
          return true
        })
      const parentSepLine =
        matchingSepLines.find((l) => l.quantity >= 2 && !/en\s+otro\s+plato/i.test(l.notes || '')) ||
        matchingSepLines.find((l) => l.quantity >= 1 && !/en\s+otro\s+plato/i.test(l.notes || ''))
      if (parentSepLine) {
        const isLooseTacoSep = /^taco\b/i.test(parentSepLine.name) && !/^taco\s+plate\b/i.test(parentSepLine.name)
        const totalTacosBefore = this.order.lines
          .filter((l) => /^taco\b/i.test(l.name) && !/^taco\s+plate\b/i.test(l.name))
          .reduce((acc, l) => acc + l.quantity, 0)
        if (parentSepLine.quantity >= 2) {
          const decOut = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            { line_id: parentSepLine.lineId, quantity: parentSepLine.quantity - 1 },
            this.buildToolOpts(parentSepLine.name)
          )
          if (decOut.result.ok) {
            const addOut = applyKoreTool(
              decOut.state,
              this.menu,
              'add_item',
              {
                item_name: parentSepLine.name,
                quantity: 1,
                modifiers: parentSepLine.modifiers.map((m) => m.name),
                notes: appendNoteUnique(parentSepLine.notes, 'En otro plato'),
              },
              this.buildToolOpts(parentSepLine.name)
            )
            if (addOut.result.ok) {
              this.order = addOut.state
              this.hadCorrectionOrEditInSession = true
              const childLine = this.order.lines[this.order.lines.length - 1]
              if (childLine) {
                this.lastAddedLineId = childLine.lineId
                this.lastAddedAtMs = Date.now()
              }
              toolsExecuted.push(`split_item:separate_plate(${parentSepLine.lineId}:${parentSepLine.quantity}->${parentSepLine.quantity - 1}+1x ${parentSepLine.name})`)
              const spokenOne = formatKoreSpokenOrderReadback(
                { ...this.order, lines: childLine ? [childLine] : [] },
                { lang: this.lang, includeTotal: false }
              ).itemsReadback
              const totalSuffix = isLooseTacoSep
                ? this.lang === 'en'
                  ? ` (${totalTacosBefore} tacos total)`
                  : ` (${totalTacosBefore} tacos en total)`
                : ''
              const ack = this.nextAck(this.lang)
              return this.finishTurn(
                `${ack}, ${spokenOne}${totalSuffix}. ${this.nextTailPrompt()}`,
                toolsExecuted,
                false,
                undefined,
                true,
                t0,
                customerAskedOunces,
                askedTotal
              )
            }
          }
        } else {
          const updOut = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            { line_id: parentSepLine.lineId, notes: appendNoteUnique(parentSepLine.notes, 'En otro plato') },
            this.buildToolOpts(parentSepLine.name)
          )
          if (updOut.result.ok) {
            this.order = updOut.state
            this.hadCorrectionOrEditInSession = true
            toolsExecuted.push(`update_item:separate_plate(${parentSepLine.lineId})`)
            const spokenOne = formatKoreSpokenOrderReadback(
              { ...this.order, lines: [this.order.lines.find((l) => l.lineId === parentSepLine.lineId) || parentSepLine] },
              { lang: this.lang, includeTotal: false }
            ).itemsReadback
            const totalSuffix = isLooseTacoSep
              ? this.lang === 'en'
                ? ` (${totalTacosBefore} tacos total)`
                : ` (${totalTacosBefore} tacos en total)`
              : ''
            const ack = this.nextAck(this.lang)
            return this.finishTurn(
              `${ack}, ${spokenOne}${totalSuffix}. ${this.nextTailPrompt()}`,
              toolsExecuted,
              false,
              undefined,
              true,
              t0,
              customerAskedOunces,
              askedTotal
            )
          }
        }
      }
    }

    // ─── FAST-PATH #2f1c (v1.7.0 §D.2): Decremento unitario ("Remove one burrito", "Quítame un taco") -> 2 -> 1 (jamás 2 -> 0!) ───
    if (
      !this.pending &&
      this.order.lines.length > 0 &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      !/\b(?:instead|en\s+vez|en\s+lugar|c[aá]mbi\w*|change|switch|add|agrega|dame|ponme)\b/i.test(norm)
    ) {
      const decMatch =
        /^(?:(?:oh|ah|uh|um|actually|sorry|perd[oó]n|disculp[ae]|mejor|please|por\s+favor)[,.\s]*)*(?:(?:can|could)\s+you\s+)?(?:remove|take\s+off|drop|delete|qu[ií]ta(?:me|le)?|quita|s[aá]ca(?:me)?|b[oó]rra(?:me)?|elimina(?:me)?)\s+(?:just\s+|solo\s+|solamente\s+)?(?:one|1|un|una|uno)(?:\s+(?:of\s+(?:the|those|my)|de\s+(?:los|las|mis)))?\s+([a-záéíóúñ]+(?:\s+[a-záéíóúñ]+){0,3}?)(?:\s*,?\s*(?:off|from\s+my\s+order|de\s+la\s+orden|please|por\s+favor|thanks|gracias))*[.!?]*$/i.exec(
          customerText.trim()
        )
      if (decMatch) {
        const targetPhraseNorm = normalizeKoreText(decMatch[1])
        const targetMeatsDec = extractCanonicalMeats(targetPhraseNorm)
        const curSubDec = this.activeSubOrder ?? 1
        const decCandidates = [...this.order.lines]
          .reverse()
          .filter((l) => {
            if (getEffectiveLineSubOrder(l) !== curSubDec) return false
            const ln = normalizeKoreText(l.name)
            if (targetMeatsDec.length > 0 && !targetMeatsDec.some((m) => ln.includes(normalizeKoreText(m)))) return false
            const nounTokens = targetPhraseNorm
              .split(/\s+/)
              .filter((w) => w.length >= 4 && !/^(?:carne|asada|pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo|steak|beef|super|regular|medium|large|mediana|grande)$/.test(w))
              .map((w) => w.replace(/s$/, ''))
            return nounTokens.length === 0 || nounTokens.some((nt) => ln.includes(nt))
          })
        const decLine = decCandidates[0]
        if (decLine) {
          if (decLine.quantity >= 2) {
            const nextDecQty = decLine.quantity - 1
            const updDec = applyKoreTool(
              this.order,
              this.menu,
              'update_item',
              { line_id: decLine.lineId, quantity: nextDecQty },
              this.buildToolOpts(customerText)
            )
            if (updDec.result.ok) {
              this.order = updDec.state
              this.hadCorrectionOrEditInSession = true
              toolsExecuted.push(`update_item:decrement_one(${decLine.lineId}:${decLine.quantity}->${nextDecQty})`)
              const updatedDecLine = this.order.lines.find((l) => l.lineId === decLine.lineId)
              const spokenRem = formatKoreSpokenOrderReadback(
                { ...this.order, lines: updatedDecLine ? [updatedDecLine] : [] },
                { lang: this.lang, includeTotal: false }
              ).itemsReadback
              const reply =
                this.lang === 'en'
                  ? `${this.nextAck('en')}, I took one off, leaving ${spokenRem}. ${this.nextTailPrompt()}`
                  : `${this.nextAck('es')}, quité uno y queda ${spokenRem}. ${this.nextTailPrompt()}`
              return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
            }
          } else {
            const remDec = applyKoreTool(
              this.order,
              this.menu,
              'remove_item',
              { line_id: decLine.lineId },
              this.buildToolOpts(customerText)
            )
            if (remDec.result.ok) {
              this.order = remDec.state
              this.hadCorrectionOrEditInSession = true
              toolsExecuted.push(`remove_item:decrement_last(${decLine.lineId})`)
              const spokenRemoved = this.lang === 'en' ? localizeDishNameEn(decLine.name) : decLine.name.toLowerCase()
              const reply =
                this.lang === 'en'
                  ? `${this.nextAck('en')}, I removed the ${spokenRemoved}. ${this.nextTailPrompt()}`
                  : `${this.nextAck('es')}, quité ${spokenRemoved}. ${this.nextTailPrompt()}`
              return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
            }
          }
        }
      }
    }

    // ─── FAST-PATH #2f1d (v1.7.0 §D.2): Reemplazo en sitio ("Cámbialo a una mulita de pollo", "Change that to a chicken mulita") con replaceLineId si requiere tier ───
    if (
      !this.pending &&
      this.order.lines.length > 0 &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      !/\b(?:y\s+(?:un|una|dos|tres|\d+)|and\s+(?:a|an|two|three|\d+))\b/i.test(norm)
    ) {
      const swapItemMatch =
        /^(?:(?:no|oh|ah|perd[oó]n|disculp[ae]|mejor|actually|sorry|wait)[,.\s]*)*(?:c[aá]mbi(?:amelo|amela|alo|ala|ame|a|ar)(?:\s+(?:eso|ese|esa|el\s+[a-záéíóúñ]+|la\s+[a-záéíóúñ]+))?\s+(?:a|por)|(?:(?:can|could)\s+you\s+)?(?:change|switch|swap)\s+(?:that|it|the\s+[a-z]+|my\s+[a-z]+)\s+(?:to|for|into))\s+(.+?)(?:\s*,?\s*(?:por\s+favor|please|gracias|thanks))?[.!?]*$/i.exec(
          customerText.trim()
        )
      if (swapItemMatch) {
        const rhsRaw = swapItemMatch[1].trim()
        const rhsNorm = normalizeKoreText(rhsRaw)
        const swapDishes: ReadonlyArray<{ re: RegExp; canonical: string; family?: 'burrito' | 'quesadilla' | 'mulita' }> = [
          { re: /\btacos?\b/i, canonical: 'Taco' },
          { re: /\btortas?\b/i, canonical: 'Torta' },
          { re: /\bsopes?\b/i, canonical: 'Sope' },
          { re: /\bburritos?\b/i, canonical: 'Burrito', family: 'burrito' },
          { re: /\bquesadillas?\b/i, canonical: 'Quesadilla', family: 'quesadilla' },
          { re: /\bmulitas?\b/i, canonical: 'Mulita', family: 'mulita' },
          { re: /\bnachos?\b/i, canonical: 'Super Nachos' },
        ]
        const hitSwapDishes = swapDishes.filter((d) => d.re.test(rhsNorm))
        if (hitSwapDishes.length === 1 && !ANY_DRINK_LINE_RE.test(rhsNorm)) {
          const swDish = hitSwapDishes[0]
          const swMeats = findUnavailableMeatsInText(rhsRaw).length === 0 ? extractCanonicalMeats(rhsRaw) : []
          const curSubSw = this.activeSubOrder ?? 1
          const replaceTargetLine =
            (this.lastAddedLineId
              ? this.order.lines.find((l) => l.lineId === this.lastAddedLineId && getEffectiveLineSubOrder(l) === curSubSw && !ANY_DRINK_LINE_RE.test(l.name))
              : undefined) || this.findTargetModifiableFoodLine()
          if (replaceTargetLine && swMeats.length <= 1) {
            const swQtyHit = /\b(\d+|un[ao]?|dos|tres|cuatro|cinco|seis|one|two|three|four|five|six)\b/i.exec(rhsNorm)
            const swQtyTok = swQtyHit ? swQtyHit[1].toLowerCase() : ''
            const swQty = swQtyTok ? Math.max(1, NUMBER_WORD_MAP[swQtyTok] ?? (Number.parseInt(swQtyTok, 10) || 1)) : 1
            const swHasSuper = /\b(?:super|supreme|suprem[ao]s?)\b/i.test(rhsNorm)
            const swHasReg = /\b(?:regular(?:es)?|normal(?:es)?|sencill[ao]s?)\b/i.test(rhsNorm)
            const swMods = extractExplicitModifiers(
              rhsNorm
                .replace(swDish.re, ' ')
                .replace(/\b(?:carne\s+asada|carne\s+de\s+res|de\s+res|al\s+pastor|adobada|asada|pastor|pollo|chicken|beef\s+head|cabeza|beef\s+tongue|tongue|lengua|buche|chorizo|carnitas|steak|beef|res|super|regular|normal|sencill[ao]|un|una|uno|dos|tres|cuatro|cinco|seis|a|an|one|two|three|four|five|six|de|of|with|con|\d+)\b/gi, ' ')
            )
            if (!swMods.remaining) {
              if (swMeats.length === 0) {
                this.pending = {
                  kind: 'meat',
                  rawDishName: swHasSuper && swDish.family ? `Super ${swDish.canonical}` : swDish.canonical,
                  quantity: swQty,
                  ...(swHasSuper ? { tier: 'super' } : swHasReg ? { tier: 'regular' } : {}),
                  replaceLineId: replaceTargetLine.lineId,
                  modifiers: swMods.mods,
                  askedAtMs: Date.now(),
                }
                toolsExecuted.push(`clarify:replace_item_meat(${replaceTargetLine.lineId}->${swDish.canonical})`)
                const reply =
                  this.lang === 'en'
                    ? `Sure, which meat would you like for your ${swDish.canonical.toLowerCase()}?`
                    : `Claro, ¿de qué carne prefiere ${isSpanishFeminineDish(swDish.canonical) ? 'su' : 'su'} ${swDish.canonical.toLowerCase()}?`
                return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
              }
              const swMeat = swMeats[0]
              const baseSwName = `${swDish.canonical} ${swMeat}`
              const inheritedSwTier = swDish.family ? this.sessionMeatTierByFamily.get(swDish.family) : undefined
              const chosenSwTier: 'super' | 'regular' | null = swHasSuper
                ? 'super'
                : swHasReg
                  ? 'regular'
                  : inheritedSwTier ?? null
              if (swDish.family && !chosenSwTier && !this.autoDefaultRegular && this.itemHasSuperCounterpart(baseSwName)) {
                this.pending = {
                  kind: 'tier',
                  rawDishName: baseSwName,
                  quantity: swQty,
                  meat: swMeat,
                  replaceLineId: replaceTargetLine.lineId,
                  modifiers: swMods.mods,
                  tierAskCount: 1,
                  askedAtMs: Date.now(),
                }
                toolsExecuted.push(`clarify:replace_item_tier(${replaceTargetLine.lineId}->${baseSwName})`)
                return this.finishTurn(
                  formatRegularOrSuperQuestion(baseSwName, swQty, this.lang),
                  toolsExecuted,
                  false,
                  undefined,
                  true,
                  t0,
                  customerAskedOunces,
                  askedTotal
                )
              }
              const finalSwName = swDish.family && chosenSwTier === 'super' ? `Super ${baseSwName}` : baseSwName
              const finalSwMods =
                swDish.canonical === 'Super Nachos' && !swMods.mods.some((m) => /queso\s+on\s+the\s+(?:chips|side)/i.test(m))
                  ? [...swMods.mods, 'Queso on the chips']
                  : swMods.mods
              const updSw = applyKoreTool(
                this.order,
                this.menu,
                'update_item',
                {
                  line_id: replaceTargetLine.lineId,
                  item_name: finalSwName,
                  quantity: swQty,
                  modifiers: finalSwMods,
                  notes: '',
                },
                this.buildToolOpts(`${finalSwName} ${chosenSwTier || ''}`.trim())
              )
              if (updSw.result.ok) {
                this.order = updSw.state
                this.hadCorrectionOrEditInSession = true
                if (swDish.family) this.recordTierPreferenceIfMeat(finalSwName)
                this.lastAddedLineId = replaceTargetLine.lineId
                this.lastAddedAtMs = Date.now()
                toolsExecuted.push(`update_item:fast_replace(${replaceTargetLine.lineId}->${swQty}x ${finalSwName})`)
                const updSwLine = this.order.lines.find((l) => l.lineId === replaceTargetLine.lineId)
                const spokenSw = formatKoreSpokenOrderReadback(
                  { ...this.order, lines: updSwLine ? [updSwLine] : [] },
                  { lang: this.lang, includeTotal: false }
                ).itemsReadback
                return this.finishTurn(
                  `${this.nextAck(this.lang)}, ${spokenSw}. ${this.nextTailPrompt()}`,
                  toolsExecuted,
                  false,
                  undefined,
                  true,
                  t0,
                  customerAskedOunces,
                  askedTotal
                )
              }
            }
          }
        }
      }
    }

    // ─── FAST-PATH #2f2 (v1.6.49, #7 85dbe584): Cambio atómico de tamaño en bebida fría ("Can you make that a large?", "hazla grande") ───
    if (!this.pending && this.order.lines.length > 0 && !CUSTOMER_QUESTION_RE.test(customerText.replace(/\b(?:can|could|would)\s+you\s+make\b/i, 'make').replace(/\?+$/, ''))) {
      const hasAdditiveOrSplit = /\b(?:otr[ao]s?|tambi[eé]n|adem[aá]s|m[aá]s|extra|another|also|plus|more|both|one\s+of|una\s+de|uno\s+de|dos\s+y\s+dos|y\s+(?:un|una|\d+)|and\s+(?:a|an|one|\d+))\b/i.test(
        customerText
      )
      const swapEn = !hasAdditiveOrSplit
        ? /^(?:(?:ok|okay|oh|uh|um|actually|sorry|wait|hey|please)[,.\s]*)*(?:(?:can|could|would)\s+(?:you|we|i)\s+)?(?:make|change|switch|turn|bump|upgrade|downgrade|get)\s+(?:that|it|the\s+(?:drink|agua|horchata|jamaica|tamarindo|pi[nñ]a|pineapple|coca|coke|sprite|fanta|lemonade|limonada|tea|iced\s+tea|soda)|my\s+(?:drink|agua|horchata|jamaica|tamarindo|pi[nñ]a|pineapple|coca|coke|sprite|fanta|lemonade|limonada|tea|iced\s+tea|soda))(?:\s+one|\s+drink)?\s+(?:to\s+|into\s+|in\s+)?(?:a\s+)?(large|lg|big|medium|med)(?:\s+size|\s+one)?(?:\s*,?\s*(?:please|thanks))?[.!?]*$/i.exec(
            customerText.trim()
          )
        : null
      const swapEs = !hasAdditiveOrSplit && !swapEn
        ? /^(?:(?:ok|okay|oh|eh|ah|perd[oó]n|disculp[ae]|espera|por\s+favor)[,.\s]*)*(?:me\s+(?:la|lo)\s+)?(?:(?:puedes|puede)\s+)?(?:hacer|haz(?:mela|melo|me|la|lo)?|h[aá]z(?:mela|melo|me)?|c[aá]mbi(?:amela|amelo|ala|alo|a|ar)|pon(?:mela|melo|la|lo)|mejor)\s*(?:(?:la|el)\s+)?(horchata|jamaica|tamarindo|pi[nñ]a|coca|sprite|fanta|limonada|bebida|agua|refresco|soda)?\s*(?:a\s+|en\s+|de\s+tama[ñn]o\s+)?(grande|mediana|mediano)(?:\s+(?:la|el)\s+(horchata|jamaica|tamarindo|pi[nñ]a|coca|sprite|fanta|limonada|bebida|agua|refresco|soda))?(?:\s*,?\s*(?:por\s+favor|gracias))?[.!?]*$/i.exec(
            customerText.trim()
          )
        : null
      if (swapEn || swapEs) {
        const rawSizeWord = (swapEn ? swapEn[1] : swapEs![2]).toLowerCase()
        const targetSizeEn: 'Large' | 'Medium' = /^(?:large|lg|big|grande)$/.test(rawSizeWord) ? 'Large' : 'Medium'
        const rawFlavorHint = normalizeKoreText(
          swapEn
            ? (customerText.match(/\b(?:horchata|jamaica|tamarindo|pi[nñ]a|pineapple|coca|coke|sprite|fanta|lemonade|limonada|iced\s+tea|tea)\b/i)?.[0] || '')
            : swapEs![1] || swapEs![3] || ''
        )
        const flavorAlias =
          rawFlavorHint === 'pineapple'
            ? 'pina'
            : rawFlavorHint === 'coke' || rawFlavorHint === 'coca'
              ? 'coke'
              : rawFlavorHint === 'limonada'
                ? 'lemonade'
                : rawFlavorHint === 'tea'
                  ? 'iced tea'
                  : rawFlavorHint
        const sizedCandidates = [...this.order.lines].reverse().filter(
          (l) =>
            COLD_DRINK_LINE_RE.test(l.name) &&
            !/\b(?:gallon|gal[oó]n|box|olla|champurrado|coffee|caf[eé]|mexican\s+coke|jarritos?|water)\b/i.test(l.name)
        )
        const targetDrink =
          flavorAlias && !['drink', 'agua', 'bebida', 'refresco', 'soda'].includes(flavorAlias)
            ? sizedCandidates.find((l) => normalizeKoreText(stripDrinkSizeWords(l.name)).includes(flavorAlias))
            : sizedCandidates[0]
        if (targetDrink) {
          const baseDrink = stripDrinkSizeWords(targetDrink.name)
          const nextName = `${targetSizeEn} ${baseDrink}`
          const alreadySameSize = normalizeKoreText(targetDrink.name) === normalizeKoreText(nextName)
          const updOut = alreadySameSize
            ? { result: { ok: true }, state: this.order }
            : applyKoreTool(
                this.order,
                this.menu,
                'update_item',
                { line_id: targetDrink.lineId, item_name: nextName, quantity: targetDrink.quantity, notes: targetDrink.notes || '' },
                this.buildToolOpts(customerText)
              )
          if (updOut.result.ok) {
            this.order = updOut.state
            this.hadCorrectionOrEditInSession = true
            toolsExecuted.push(`update_item:fast_drink_size(${targetDrink.lineId}:${targetDrink.name}->${nextName})`)
            const updatedLine = this.order.lines.find((l) => l.lineId === targetDrink.lineId)
            const spoken = formatKoreSpokenOrderReadback(
              { ...this.order, lines: updatedLine ? [updatedLine] : [] },
              { lang: this.lang, includeTotal: false }
            ).itemsReadback
            const ack = this.nextAck(this.lang)
            return this.finishTurn(
              `${ack}, ${spoken}. ${this.nextTailPrompt()}`,
              toolsExecuted,
              false,
              undefined,
              true,
              t0,
              customerAskedOunces,
              askedTotal
            )
          }
        }
      }
    }

    // ─── FAST-PATH #2g (Orden #222): Upgrade 0 ms de último Burrito -> "Meat Only [Super] Burrito" ("No rice. Can I make it all meat?") ───
    if (
      !this.pending &&
      this.order.lines.length > 0 &&
      (MEAT_ONLY_BURRITO_CUE_RE.test(customerText) || NO_RICE_NO_BEANS_BURRITO_CUE_RE.test(customerText)) &&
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

    // ─── FAST-PATH #2f2a (v1.7.0 §D.3): +3oz (+$1.99) frijoles/arroz ADENTRO de quesadilla/mulita/burrito ("add beans inside", "con extra arroz adentro") vs $2.49 side ───
    if (
      !this.pending &&
      this.order.lines.length > 0 &&
      !EXTRA_DISH_ONLY_RE.test(customerText) &&
      !ANY_DRINK_LINE_RE.test(norm) &&
      !/\b(?:sin|no|without|poco|poquito|light|easy|menos|less|orden(?:es)?\s+de|side\s+of|aparte|on\s+the\s+side)\b/i.test(norm) &&
      /^(?:(?:y|and|con|with|add|agrega(?:le)?|pon(?:le|me)?|put|extra|mas|more|por\s+favor|please)\s*,?\s*)*(?:frijol(?:es)?|beans?|arroz|rice)(?:\s+(?:adentro|inside))?(?:\s+(?:en\s+(?:la|el)\s+(?:quesadilla|mulita|burrito|torta)|(?:in|inside|on)\s+(?:the|my)\s+(?:quesadilla|mulita|burrito|torta)))?(?:\s*,?\s*(?:adentro|inside|por\s+favor|please|gracias|thanks))*[.!?]*$/i.test(
        customerText.trim()
      ) &&
      (/\b(?:adentro|inside)\b/i.test(norm) ||
        /\b(?:extra|mas|more)\s+(?:frijol(?:es)?|beans?|arroz|rice)\b/i.test(norm))
    ) {
      const targetEntreeFast3oz = this.findTargetModifiableFoodLine()
      if (targetEntreeFast3oz && /\b(?:quesadilla|mulita|burrito|torta)\b/i.test(targetEntreeFast3oz.name)) {
        const wantsBeansFast3oz = /\b(?:frijol(?:es)?|beans?)\b/i.test(norm)
        const modLabel3oz = wantsBeansFast3oz ? 'Beans (3oz)' : 'Rice (3oz)'
        const modGuid3oz = wantsBeansFast3oz ? 'instore:mod:add_beans_3oz' : 'instore:mod:add_rice_3oz'
        if (!targetEntreeFast3oz.modifiers.some((m) => m.guid === modGuid3oz)) {
          this.order = {
            ...this.order,
            lines: this.order.lines.map((l) => {
              if (l.lineId !== targetEntreeFast3oz.lineId) return l
              const nextMods = [
                ...l.modifiers,
                {
                  guid: modGuid3oz,
                  name: modLabel3oz,
                  groupGuid: 'instore:group:inside_addons',
                  groupName: 'Add Ons',
                  quantity: 1,
                  price: 1.99,
                  priceCents: 199,
                },
              ]
              const nextUnitCents = l.unitPriceCents + 199
              const nextTotalCents = nextUnitCents * l.quantity
              return {
                ...l,
                modifiers: nextMods,
                unitPriceCents: nextUnitCents,
                unitPrice: nextUnitCents / 100,
                lineTotalCents: nextTotalCents,
                lineTotal: nextTotalCents / 100,
              }
            }),
            version: (this.order.version || 0) + 1,
          }
          this.hadCorrectionOrEditInSession = true
          toolsExecuted.push(`update_item:fast_inside_3oz_199(${targetEntreeFast3oz.lineId}:${modLabel3oz})`)
          const ingSpoken =
            this.lang === 'en'
              ? wantsBeansFast3oz ? 'beans inside' : 'rice inside'
              : wantsBeansFast3oz ? 'frijoles adentro' : 'arroz adentro'
          return this.finishTurn(
            `${this.nextAck(this.lang)}, ${ingSpoken}. ${this.nextTailPrompt()}`,
            toolsExecuted,
            false,
            undefined,
            true,
            t0,
            customerAskedOunces,
            askedTotal
          )
        }
      }
    }

    // ─── FAST-PATH #2f2 (v1.6.38 #243): "poco arroz" / "light rice" / "pocos frijoles" sobre último platillo con arroz/frijol (limpiando [No Rice]/[No Beans]) ───
    if (
      !this.pending &&
      this.order.lines.length > 0 &&
      !EXTRA_DISH_ONLY_RE.test(customerText) &&
      !ANY_DRINK_LINE_RE.test(norm) &&
      /^(?:(?:y|and|con|with|por\s+favor|please|en\s+el\s+burrito|on\s+the\s+burrito|en\s+el\s+plato|on\s+the\s+plate)\s*,?\s*)*(?:(?:poco|poquito|menos|(?:light|easy)(?:\s+on(?:\s+the)?)?|less)\s+(?:de\s+)?(?:arroz|rice)|(?:pocos?|poquitos?|menos|(?:light|easy)(?:\s+on(?:\s+the)?)?|less)\s+(?:de\s+)?(?:frijol(?:es)?|beans?))(?:\s*,?\s*(?:en\s+el\s+burrito|on\s+the\s+burrito|por\s+favor|please|gracias|thanks))*[.!?]*$/i.test(
        customerText.trim()
      )
    ) {
      const targetRiceBeanLine = [...this.order.lines]
        .reverse()
        .find((l) => /\b(?:burrito|plato|taco\s+plate|huevos)\b/i.test(l.name))
      if (targetRiceBeanLine) {
        const isLightRiceTurn = /\b(?:arroz|rice)\b/i.test(norm)
        const noteToSet = isLightRiceTurn ? 'Poco arroz' : 'Pocos frijoles'
        const modToClear = isLightRiceTurn ? 'No Rice' : 'No Beans'
        const hasContradictoryNoMod = targetRiceBeanLine.modifiers.some(
          (m) => normalizeKoreText(m.name) === normalizeKoreText(modToClear)
        )
        const out = applyKoreTool(
          this.order,
          this.menu,
          'update_item',
          {
            line_id: targetRiceBeanLine.lineId,
            notes: appendNoteUnique(targetRiceBeanLine.notes, noteToSet),
            ...(hasContradictoryNoMod ? { remove_modifiers: [modToClear] } : {}),
          },
          this.buildToolOpts(customerText)
        )
        if (out.result.ok) {
          this.order = out.state
          toolsExecuted.push(`update_item:fast_light_portion(${targetRiceBeanLine.lineId}:${noteToSet})`)
          const ack = this.nextAck(this.lang)
          const spokenNote =
            this.lang === 'en'
              ? isLightRiceTurn
                ? 'light rice'
                : 'light beans'
              : noteToSet.toLowerCase()
          const reply = `${ack}, ${spokenNote}. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
    }

    // ─── FAST-PATH #3: Resolver aclaración pendiente en 0 ms (si no trae ítems extra ni modificadores complejos) ───
    if (this.pending) {
      const pendingProbeText = stripPendingTrailingAudioCheck(customerText)
      const pendingProbeAskedTotal =
        pendingProbeText !== customerText.trim() ? customerAskedOrderTotal(pendingProbeText) : askedTotal
      // v1.7.1 (C1 & C2): Rechazo explícito del ítem pendiente + cambio a un nuevo ítem ("Mejor ya no, solo dame una Coca mediana")
      // -> descartar pending sin auto_regular y resolver el nuevo ítem determinísticamente en 0 ms!
      const rejectAndPivotMatch =
        /^[¿¡.,!?\s]*(?:(?:no(?:\s*,?\s*no)*|nah|nope)\s*[,!?.…\s]+)*(?:mejor\s+(?:ya\s+)?no|ya\s+no|olv[ií]dal[oa]|never\s*mind|forget\s+(?:it|that)|cancel\s+that|actually\s+no)\s*[,!?.…\s]+(?:(?:solo|solamente|nom[aá]s|no\s+m[aá]s|mejor|just|only|instead)\s*[,!?.…\s]+)*(.+)$/i.exec(
          pendingProbeText
        )
      if (rejectAndPivotMatch && EXTRA_ITEM_IN_REPLY_RE.test(rejectAndPivotMatch[1])) {
        const pivotRest = rejectAndPivotMatch[1].trim()
        const pivotNorm = normalizeKoreText(pivotRest)
        const rejectedKind = this.pending.kind
        this.pending = null
        toolsExecuted.push(`pending:rejected_and_switched(${rejectedKind})`)
        const pivotMixed = tryMixedDrinkFastImpl(this.getFastPathsCtx(), pivotRest, pivotNorm, toolsExecuted)
        if (pivotMixed) {
          return this.finishTurn(pivotMixed.reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, pendingProbeAskedTotal)
        }
        const pivotSingle = this.tryFastPathSingleItem(pivotRest, pivotNorm, toolsExecuted)
        if (pivotSingle) {
          return this.finishTurn(pivotSingle.reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, pendingProbeAskedTotal, pivotSingle.clipKey)
        }
      }
    }
    if (this.pending) {
      // v1.6.39 (P1-1, #567): recortar sufijos de chequeo de audio ("Beef. Hello?", "Asada. ¿Me escuchas?") antes de resolver pending!
      const pendingCustomerText = stripPendingTrailingAudioCheck(customerText)
      const pendingNorm = pendingCustomerText !== customerText.trim() ? normalizeKoreText(pendingCustomerText) : norm
      const pendingAskedTotal =
        pendingCustomerText !== customerText.trim() ? customerAskedOrderTotal(pendingCustomerText) : askedTotal
      // v1.6.38 (P1-3, #1509): si pending.kind === 'drink_size' recibe una carne suelta ("asada.", "de asada") del platillo acompañante,
      // JAMÁS mapear "asada" -> "mediana": completar el platillo en cola (ej. Taco -> Taco Asada) y volver a preguntar tamaño de bebida.
      if (
        this.pending.kind === 'drink_size' &&
        !/\b(?:grandes?|large|lg|32\s*oz|mediana?s?|medium|med|22\s*oz|regular|normal|chica?s?|pequen[ao]s?|small)\b/i.test(pendingNorm) &&
        /^\s*(?:(?:de|al|con|of|with)\s+)?(?:carne\s+asada|asada|steak|beef|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)[.!?]*\s*$/i.test(
          pendingNorm
        )
      ) {
        const trailingMeats = extractCanonicalMeats(pendingNorm)
        const activeDrinkPending = { ...this.pending, askedAtMs: Date.now() }
        if (trailingMeats.length === 1 && this.queuedFoodItem && !this.queuedFoodItem.meat) {
          const qf = this.queuedFoodItem
          const resolvedSku = `${qf.tier === 'super' ? 'Super ' : ''}${qf.rawDishName} ${trailingMeats[0]}`.replace(/\s+/g, ' ').trim()
          const addCompanion = applyKoreTool(
            this.order,
            this.menu,
            'add_item',
            { item_name: resolvedSku, quantity: qf.quantity || 1 },
            this.buildToolOpts(`${resolvedSku} ${qf.tier || 'regular'}`)
          )
          if (addCompanion.result.ok) {
            this.order = addCompanion.state
            this.queuedFoodItem = null
            this.pending = activeDrinkPending
            toolsExecuted.push(`add_item:rescued_drink_pending_meat(${qf.quantity || 1}x ${resolvedSku})`)
            const addedCompLine = this.order.lines[this.order.lines.length - 1]
            const spokenComp = formatKoreSpokenOrderReadback(
              { ...this.order, lines: addedCompLine ? [addedCompLine] : [] },
              { lang: this.lang, includeTotal: false }
            ).itemsReadback
            const drinkAsk = formatDrinkSizeQuestion(activeDrinkPending.rawDishName, activeDrinkPending.quantity || 1, this.lang)
            const reply = `${this.nextAck(this.lang)}, ${spokenComp}. ${drinkAsk}`
            return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
        }
        this.pending = activeDrinkPending
        toolsExecuted.push(`clarify:drink_size_blocked_meat_token(${activeDrinkPending.rawDishName})`)
        const reaskDrink = formatDrinkSizeQuestion(activeDrinkPending.rawDishName, activeDrinkPending.quantity || 1, this.lang)
        return this.finishTurn(reaskDrink, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      // v1.6.40 (A5b, #208): Resolución determinista 0 ms de "Aparte, los dos" / "las dos aparte" / "both on the side" / "ambas"
      // y re-pregunta determinista sin adivinar color ante "Aparte." / "On the side." suelto!
      if (
        this.pending.kind === 'salsa_color' &&
        !EXTRA_ITEM_IN_REPLY_RE.test(pendingCustomerText) &&
        !CUSTOMER_QUESTION_RE.test(pendingCustomerText)
      ) {
        const salsaPendingSnap = this.pending
        const normNoSalsaClause = pendingNorm
          .replace(/\b(?:sin|no|without|ningun[oa]|none|neither|no\s+quiero)\s+(?:la\s+|any\s+)?salsas?\b/gi, ' ')
          .replace(/\b(?:con|with)?\s*(?:salsas?\s+)?(?:verdes?|roj[oa]s?|green|red)(?:\s+salsas?|\s+sauces?)?\b/gi, ' ')
          .replace(/\b(?:de\s+)?(?:las\s+dos|los\s+dos|ambas|ambos|both|mitad\s+y\s+mitad)\b/gi, ' ')
          .replace(
            /\b(?:salsas?|sauces?|extra|aparte|on\s+the\s+side|on\s+side|al\s+lado|a\s+un\s+lado|por\s+separado|separad[oa]s?|adentro|dentro|inside|por\s+favor|please|gracias|thanks|thank\s+you|si|s[ií]|yes|yeah|claro|sure|ok|okay|un\s+poco|poquit[ao]s?|mas|m[aá]s|more|y|and|o|or)\b/gi,
            ' '
          )
          .trim()
        const salsaHasExtraNonSalsaMod =
          MODIFIER_IN_REPLY_RE.test(normNoSalsaClause) ||
          /\b(?:pero|but|queso|cheese|crema|guac\w*|aguacate|cebolla|cilantro|frijol\w*|arroz|tomate|lechuga|mayo|doble|double)\b/i.test(
            normNoSalsaClause
          )
        if (!salsaHasExtraNonSalsaMod) {
          const mentionsSideNow =
            /\b(?:aparte|on\s+the\s+side|on\s+side|al\s+lado|a\s+un\s+lado|por\s+separado|separad[oa]s?)\b/i.test(pendingNorm)
          const rememberedSide = /\b(?:on\s+the\s+side|aparte)\b/i.test(String(salsaPendingSnap.notes || ''))
          const wantsOnTheSide = mentionsSideNow || rememberedSide
          const wantsNone =
            /\b(?:sin\s+salsas?|no\s+salsas?|ningun[oa]|neither|none|nada|nothing|no\s+quiero\s+salsas?)\b/i.test(pendingNorm)
          const wantsGreen = !wantsNone && /\b(?:verdes?|green)\b/i.test(pendingNorm)
          const wantsRed = !wantsNone && /\b(?:roj[oa]s?|red)\b/i.test(pendingNorm)
          const wantsBoth =
            !wantsNone &&
            (/\b(?:las\s+dos|los\s+dos|de\s+las\s+dos|de\s+los\s+dos|ambas|ambos|both|mitad\s+y\s+mitad)\b/i.test(pendingNorm) ||
              (wantsGreen && wantsRed))
          if (mentionsSideNow && !wantsNone && !wantsGreen && !wantsRed && !wantsBoth) {
            this.pending = { ...salsaPendingSnap, notes: 'On the side', askedAtMs: Date.now() }
            toolsExecuted.push('clarify:salsa_color_on_side_reask')
            const reaskOnSide =
              this.lang === 'en'
                ? 'Sure, on the side. Would you like green salsa, red salsa, or both?'
                : 'Claro, aparte. ¿La prefiere salsa verde, salsa roja, o las dos?'
            return this.finishTurn(reaskOnSide, toolsExecuted, false, undefined, true, t0, customerAskedOunces, pendingAskedTotal)
          }
          if (wantsBoth || (wantsOnTheSide && (wantsGreen || wantsRed))) {
            const modSpecs = wantsBoth
              ? wantsOnTheSide
                ? ['Salsa Verde aparte', 'Salsa Roja aparte']
                : ['Salsa Verde', 'Salsa Roja']
              : wantsGreen
                ? ['Salsa Verde aparte']
                : ['Salsa Roja aparte']
            const canonicalTurnText = wantsBoth
              ? `${pendingCustomerText} salsa verde y salsa roja${wantsOnTheSide ? ' aparte' : ''}`
              : `${pendingCustomerText} ${wantsGreen ? 'salsa verde' : 'salsa roja'} aparte`
            const linesNeedingSalsa = this.order.lines.filter((l) => l.needsSalsaChoice)
            const fallbackLine =
              (salsaPendingSnap.lineId ? this.order.lines.find((l) => l.lineId === salsaPendingSnap.lineId) : undefined) ||
              [...this.order.lines].reverse().find((l) => !ANY_DRINK_LINE_RE.test(l.name))
            const isExplicitStandaloneExtra =
              linesNeedingSalsa.length === 0 &&
              !salsaPendingSnap.lineId &&
              /^salsa(?:\s+extra)?$/i.test(String(salsaPendingSnap.rawDishName || '').trim()) &&
              wantsOnTheSide
            const targetLines = isExplicitStandaloneExtra ? [] : linesNeedingSalsa.length > 0 ? linesNeedingSalsa : fallbackLine ? [fallbackLine] : []
            let resolvedCount = 0
            for (const tLine of targetLines) {
              const out = applyKoreTool(this.order, this.menu, 'update_item', { line_id: tLine.lineId, add_modifiers: modSpecs }, this.buildToolOpts(canonicalTurnText))
              if (out.result.ok) {
                this.order = out.state
                resolvedCount++
                toolsExecuted.push(`update_item(${tLine.lineId}:${modSpecs.join('+')})`)
              }
            }
            if (resolvedCount === 0) {
              const courtesySkus = wantsBoth ? ['Salsa Verde (Cortesía)', 'Salsa Roja (Cortesía)'] : wantsGreen ? ['Salsa Verde (Cortesía)'] : ['Salsa Roja (Cortesía)']
              const qty = Math.max(1, salsaPendingSnap.quantity || 1)
              let staged = this.order
              let addedAll = true
              for (const cSku of courtesySkus) {
                const addOut = applyKoreTool(staged, this.menu, 'add_item', { item_name: cSku, quantity: qty, notes: 'EXTRA' }, this.buildToolOpts(canonicalTurnText))
                if (!addOut.result.ok) { addedAll = false; break }
                staged = addOut.state
              }
              if (addedAll) {
                this.order = staged
                resolvedCount = courtesySkus.length
                toolsExecuted.push(`extra:added_salsa(${courtesySkus.join('+')})`)
              }
            }
            if (resolvedCount > 0) {
              const shouldAutoConfirm = Boolean(salsaPendingSnap.confirmAfterResolve)
              this.pending = null
              if (shouldAutoConfirm && this.order.lines.every((l) => !l.needsSalsaChoice)) {
                if (this.canAdvanceSubOrder()) {
                  const adv = this.advanceSubOrderAndReply(pendingAskedTotal, toolsExecuted)
                  return this.finishTurn(adv.reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, pendingAskedTotal)
                }
                const conf = applyKoreTool(this.order, this.menu, 'confirm_order', {}, this.buildToolOpts(canonicalTurnText))
                this.order = conf.state
                const cRes = conf.result as Record<string, unknown>
                toolsExecuted.push(`confirm_order:${cRes.ok === true ? 'ok' : String(cRes.error_code || 'err')}`)
                if (cRes.ok === true && this.order.status === 'confirmed') {
                  return this.finishTurn(this.buildConsolidatedConfirmScript(pendingAskedTotal), toolsExecuted, true, 'order_confirmed', true, t0, customerAskedOunces, pendingAskedTotal)
                }
              }
              const ack = this.nextAck(this.lang)
              const salsaLabel = wantsBoth
                ? this.lang === 'en' ? (wantsOnTheSide ? 'green and red salsa on the side' : 'green and red salsa') : (wantsOnTheSide ? 'salsa verde y salsa roja aparte' : 'salsa verde y salsa roja')
                : wantsGreen
                  ? (this.lang === 'en' ? 'green salsa on the side' : 'salsa verde aparte')
                  : (this.lang === 'en' ? 'red salsa on the side' : 'salsa roja aparte')
              return this.finishTurn(`${ack}, ${salsaLabel}. ${this.nextTailPrompt()}`, toolsExecuted, false, undefined, true, t0, customerAskedOunces, pendingAskedTotal)
            }
          }
        }
      }
      const pendingReplaceLineId =
        this.pending?.kind === 'drink_size' && this.pending.replaceLineId
          ? this.pending.replaceLineId
          : null
      const resolvedFast = this.tryResolvePendingFast(pendingCustomerText, pendingNorm, toolsExecuted, pendingAskedTotal)
      if (resolvedFast) {
        const keepOldDrinkCueFast = /\b(?:keep|also|too|both|conserva\w*|deja(?:la|lo)?|tambi[eé]n|adem[aá]s)\b/i.test(customerText)
        if (
          pendingReplaceLineId &&
          !keepOldDrinkCueFast &&
          !this.pending &&
          toolsExecuted.some((t) => t.startsWith('add_item(')) &&
          this.order.lines.some((l) => l.lineId === pendingReplaceLineId)
        ) {
          const remOld = applyKoreTool(
            this.order,
            this.menu,
            'remove_item',
            { line_id: pendingReplaceLineId },
            this.buildToolOpts(customerText)
          )
          if (remOld.result.ok) {
            this.order = remOld.state
            this.hadCorrectionOrEditInSession = true
            toolsExecuted.push(`remove_item:switch_pending_replace(${pendingReplaceLineId})`)
          }
        }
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
              { ...this.buildToolOpts(customerText), ...(superFood.subOrder ? { subOrder: superFood.subOrder } : {}) }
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

    // ─── FAST-PATH #3c (v1.6.15, #dfe17c46): Repetir toda la orden en 0 ms sin omitir líneas ───
    const askedRepeatOrder =
      /\b(?:repeat\s+(?:my|the)\s+order(?:\s+back(?:\s+to\s+me)?)?|read\s+(?:my|the)\s+order\s+back|what\s+(?:do\s+i\s+have|is\s+on\s+my\s+order|did\s+i\s+order)(?:\s+so\s+far)?|me\s+(?:puede\s+|puedes\s+|podr[ií]a\s+)?repetir\s+(?:la|mi)\s+orden|me\s+repite\s+(?:la|mi)\s+orden|qu[eé]\s+(?:llevo|tengo|ped[ií])(?:\s+(?:en\s+mi\s+orden|hasta\s+ahora))?)\b/i.test(
        customerText.trim()
      )
    if (askedRepeatOrder && !this.pending && this.order.lines.length > 0) {
      const rb = formatKoreSpokenOrderReadback(this.order, {
        lang: this.lang,
        taxRatePct: this.taxRatePct,
        includeTotal: askedTotal,
        applyTacoTuesday: true,
        now: this.getSessionNow(),
      })
      toolsExecuted.push('fast_path:repeat_order')
      const reply =
        this.lang === 'en'
          ? `You have ${rb.itemsReadback}. ${askedTotal ? '' : 'Anything else?'}`.replace(/\s+/g, ' ').trim()
          : `Lleva ${rb.itemsReadback}. ${askedTotal ? '' : '¿Algo más?'}`.replace(/\s+/g, ' ').trim()
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #3d (v1.6.17, #a10f2696): número suelto sin pending jamás clona líneas en el LLM ───
    const priorKoreForBareNum = [...this.history].reverse().find((h) => h.role === 'kore')?.text || ''
    const bareNumMatch = BARE_NUMBER_ONLY_RE.exec(customerText.trim())
    const priorAskedQuantity =
      /(?:cu[aá]nt[oa]s?|how\s+many|ordenes|orders|cremas?|az[uú]car|creamers?|sugars?|personas?|people|qu[eé]\s+tama[ñn]o|what\s+size)/i.test(
        priorKoreForBareNum
      )
    // v1.6.39 (P0-2 #585): cantidad suelta 2..12 con carrito vacío ("tres", "dos", "four") -> preguntar platillo en 0 ms
    // JAMÁS frasear "¿Qué le gustaría ordenar de tres?" (gemini-3.8-flash-tts lo pronuncia como "de postre") y guardar pending.kind='dish'.
    if (
      bareNumMatch &&
      !this.pending &&
      this.order.lines.length === 0 &&
      this.order.sessionKind !== 'driver_pickup'
    ) {
      const rawEmptyNum = bareNumMatch[1]
      const parsedEmptyNum = NUMBER_WORD_MAP[rawEmptyNum.toLowerCase()] ?? Number.parseInt(rawEmptyNum, 10)
      if (Number.isFinite(parsedEmptyNum) && parsedEmptyNum >= 2 && parsedEmptyNum <= 12) {
        if (!this.langLocked) {
          if (/^(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)$/i.test(rawEmptyNum)) {
            this.lang = 'en'
          } else if (/^(?:dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce)$/i.test(rawEmptyNum)) {
            this.lang = 'es'
          }
        }
        const qtyDisplay =
          this.lang === 'en'
            ? ['', '', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'][parsedEmptyNum] || rawEmptyNum.toLowerCase()
            : ['', '', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce'][parsedEmptyNum] || rawEmptyNum.toLowerCase()
        this.pending = {
          kind: 'dish',
          rawDishName: '',
          quantity: parsedEmptyNum,
          askedAtMs: Date.now(),
        }
        toolsExecuted.push(`clarify:bare_qty_needs_dish(${parsedEmptyNum})`)
        const reply =
          this.lang === 'en'
            ? `Sure, ${qtyDisplay} of which item would you like: tacos, burritos, quesadillas, or mulitas?`
            : `Claro, ¿${qtyDisplay} de qué platillo le gustaría: tacos, burritos, quesadillas o mulitas?`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }
    if (bareNumMatch && !this.pending && this.order.lines.length > 0 && !priorAskedQuantity) {
      const rawNum = bareNumMatch[1]
      const parsedBareNum = NUMBER_WORD_MAP[rawNum.toLowerCase()] ?? Number.parseInt(rawNum, 10)
      if (
        this.order.lines.length === 1 &&
        this.order.lines[0].quantity === 1 &&
        Number.isFinite(parsedBareNum) &&
        parsedBareNum >= 2 &&
        parsedBareNum <= 20 &&
        (/(?:por\s+favor|please)/i.test(customerText) || /\b(?:box|olla|caja|champurrado|gal[oó]n)\b/i.test(this.order.lines[0].name))
      ) {
        const soleLine = this.order.lines[0]
        const updQty = applyKoreTool(
          this.order,
          this.menu,
          'update_item',
          { line_id: soleLine.lineId, quantity: parsedBareNum },
          this.buildToolOpts(customerText)
        )
        if (updQty.result.ok) {
          this.order = updQty.state
          this.hadCorrectionOrEditInSession = true
          toolsExecuted.push(`update_item:bare_num_sole_line(${soleLine.lineId}:1->${parsedBareNum})`)
          const updLine = this.order.lines.find((l) => l.lineId === soleLine.lineId)
          const spoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: updLine ? [updLine] : this.order.lines },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          return this.finishTurn(
            `${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}`,
            toolsExecuted,
            false,
            undefined,
            true,
            t0,
            customerAskedOunces,
            askedTotal
          )
        }
      }
      const lastAddedFoodLine = this.lastAddedLineId
        ? this.order.lines.find((l) => l.lineId === this.lastAddedLineId)
        : undefined
      if (
        lastAddedFoodLine &&
        !ANY_DRINK_LINE_RE.test(lastAddedFoodLine.name) &&
        lastAddedFoodLine.quantity === 1 &&
        Number.isFinite(parsedBareNum) &&
        parsedBareNum >= 2 &&
        parsedBareNum <= 12 &&
        Date.now() - this.lastAddedAtMs <= 20_000
      ) {
        const updRecent = applyKoreTool(
          this.order,
          this.menu,
          'update_item',
          { line_id: lastAddedFoodLine.lineId, quantity: parsedBareNum },
          this.buildToolOpts(customerText)
        )
        if (updRecent.result.ok) {
          this.order = updRecent.state
          this.hadCorrectionOrEditInSession = true
          this.lastAddedAtMs = Date.now()
          toolsExecuted.push(`update_item:bare_num_last_line(${lastAddedFoodLine.lineId}:1->${parsedBareNum})`)
          const updLine = this.order.lines.find((l) => l.lineId === lastAddedFoodLine.lineId)
          const spokenUpd = formatKoreSpokenOrderReadback(
            { ...this.order, lines: updLine ? [updLine] : this.order.lines },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          return this.finishTurn(
            `${this.nextAck(this.lang)}, ${spokenUpd}. ${this.nextTailPrompt()}`,
            toolsExecuted,
            false,
            undefined,
            true,
            t0,
            customerAskedOunces,
            askedTotal
          )
        }
      }
      const existingSameQtyLine =
        Number.isFinite(parsedBareNum) && parsedBareNum >= 1 && lastAddedFoodLine && lastAddedFoodLine.quantity === parsedBareNum
          ? lastAddedFoodLine
          : undefined
      if (existingSameQtyLine) {
        toolsExecuted.push(`guard:bare_number_matches_existing_qty(${existingSameQtyLine.lineId}:${parsedBareNum})`)
        const spokenSame = formatKoreSpokenOrderReadback(
          { ...this.order, lines: [existingSameQtyLine] },
          { lang: this.lang, includeTotal: false }
        ).itemsReadback
        const reply =
          this.lang === 'en'
            ? `Right, I already have ${spokenSame} on your order. ${this.nextTailPrompt()}`
            : `Sí, ya tenemos ${spokenSame} en su orden. ${this.nextTailPrompt()}`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      toolsExecuted.push(`guard:bare_number_needs_item(${rawNum})`)
      const reply =
        this.lang === 'en'
          ? `Sorry, ${rawNum} of which item would you like?`
          : `Disculpe, ¿${rawNum} de qué platillo le gustaría?`
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── OPCIÓN 2 (CERO BLOQUEO): si había pending.kind === 'tier' y el cliente cierra o cambia a otro platillo (incluso misma familia con otra carne o "otro"/"let me have one") sin decir Super -> auto-Regular ───
    let autoResolvedRegularPrefix = ''
    let autoResolvedRegularName = ''
    if (this.pending?.kind === 'tier') {
      // Fix Orden #816 (v1.5.5): "Regular" cortado al desmutear ("...lar") puede transcribirse como "flan" aislado (sin artículo "un flan"/"a flan").
      // Jamás auto-agregar un Flan fantasma ($4.79) ante una palabra suelta "flan"/"plan"/"blan" justo tras "¿Regular o Super?" -> re-confirmar tier en 0 ms!
      if (/^(?:flan|plan|blan|lar|ular|reg)[.!?]*$/i.test(norm)) {
        this.pending = { ...this.pending, askedAtMs: Date.now() }
        this.hadConfusionOrRepeatInSession = true
        this.sessionErrorOrCorrectionCount += 1
        this.lastFailedTurnAtMs = Date.now()
        toolsExecuted.push(`guard:tier_mishear_reask(${norm})`)
        const reply =
          this.lang === 'en'
            ? (this.pending.quantity || 1) > 1
              ? "Sorry, I didn't catch that — would you like those Regular or Super?"
              : "Sorry, I didn't catch that — would you like that Regular or Super?"
            : `Disculpe, no le escuché bien — ${formatRegularOrSuperQuestion(this.pending.rawDishName, this.pending.quantity || 1, 'es')}`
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
      const hasAdditiveConnector = /\b(?:y|and|also|tambi[eé]n|adem[aá]s|plus)\b/i.test(norm)
      // v1.6.26 (#05286c8b): si reformula la misma familia/carne con nueva cantidad o modificadores ("Can I get two steak burritos with just meat and guacamole?"),
      // liberar pending sin auto-agregar el 1x Regular viejo para evitar duplicar (1 regular + N super).
      const hasExplicitAnotherCue = /\b(?:otro|otra|another|also|tambi[eé]n|adem[aá]s)\b/i.test(norm)
      const hasExplicitCorrectionCue =
        /\b(?:no\s*,\s*|mejor|en\s+vez|en\s+lugar|perd[oó]n|digo|cambia|cambiar|change|instead|actually|make\s+it|sorry|i\s+mean|actually)\b/i.test(customerText)
      const isSameDishTierReformulation =
        hasExplicitCorrectionCue &&
        mentionsSamePendingFamily &&
        !mentionsDifferentMeat &&
        !hasExplicitAnotherCue &&
        /\b(?:dos|tres|cuatro|cinco|two|three|four|five|[2-9]|meat\s+only|just\s+meat|pura\s+carne|sin\s+\w+|no\s+\w+|with\s+\w+|con\s+\w+)\b/i.test(norm)
      const isPendingDishCorrection =
        isSameDishTierReformulation ||
        (hasExplicitCorrectionCue &&
          switchedToNewItem &&
          !mentionsSamePendingFamily &&
          !explicitNewItemCue &&
          !hasAdditiveConnector &&
          !ANY_DRINK_LINE_RE.test(norm) &&
          (pendingMeats.length === 0 || turnMeats.length === 0 || turnMeats.some((m) => pendingMeats.includes(m))))
      const pendingTierAskCount = this.pending.tierAskCount ?? 1
      const isMixedTwoMeatSingleBurrito =
        /burrito/i.test(this.pending.rawDishName) &&
        turnMeats.length === 2 &&
        (/\b(?:mixt[oa]|mixed|half|mitad)\b/i.test(customerText) ||
          (!/\b(?:dos|two|2)\s+burritos?\b/i.test(norm) &&
            !/\bun[ao]?\s+de\s+\w+\s+y\s+un[ao]?\s+de\s+\w+\b/i.test(norm) &&
            !/\b(?:un|a)\s+burrito\s+de\s+\w+\s+y\s+(?:un|a)\s+burrito\s+de\s+\w+\b/i.test(norm)))
      if (isMixedTwoMeatSingleBurrito) {
        const primaryMeat = pendingMeats[0] || turnMeats[0]
        const secondaryMeat = turnMeats.find((m) => m !== primaryMeat)
        if (secondaryMeat) {
          const halfMod = `Half ${secondaryMeat}`
          const curMods = Array.isArray(this.pending.modifiers) ? this.pending.modifiers : []
          if (!curMods.some((m) => m.toLowerCase() === halfMod.toLowerCase())) {
            this.pending = {
              ...this.pending,
              rawDishName: pendingMeats.length === 0 ? `Burrito ${primaryMeat}` : this.pending.rawDishName,
              meat: primaryMeat,
              modifiers: [...curMods, halfMod],
            }
            toolsExecuted.push(`pending:tier_preserved_half(${halfMod})`)
          }
        }
      }
      const isTierAskLoopCapped =
        pendingTierAskCount >= 2 &&
        !mentionsTierChoice &&
        !isPendingDishCorrection &&
        !DONE_PHRASE_RE.test(customerText) &&
        !switchedToNewItem &&
        !EXPLICIT_CANCEL_EXTRA_RE.test(customerText) &&
        !/\b(?:precio|cu[aá]nto|price|how\s+much|lleva|ingredientes?|ingredients?|cambia|change|quita|remove)\b/i.test(norm)
      if (!mentionsTierChoice && isPendingDishCorrection) {
        toolsExecuted.push(`pending:tier_replaced_by_correction(${this.pending.rawDishName})`)
        this.pending = null
      } else if (isTierAskLoopCapped) {
        const autoRes = this.autoResolvePendingTierAsRegular(toolsExecuted)
        if (autoRes) {
          const addedLine = this.order.lines[this.order.lines.length - 1]
          const spoken = addedLine
            ? formatKoreSpokenOrderReadback(
                { ...this.order, lines: [addedLine] },
                { lang: this.lang, includeTotal: false }
              ).itemsReadback
            : autoRes.addedName
          toolsExecuted.push('pending:tier_loop_capped_auto_regular')
          const reply = `${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      } else if (!mentionsTierChoice && (DONE_PHRASE_RE.test(customerText) || switchedToNewItem)) {
        const autoRes = this.autoResolvePendingTierAsRegular(toolsExecuted)
        if (autoRes) {
          autoResolvedRegularName = normalizeKoreText(autoRes.addedName)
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

    // ─── FAST-PATH #4a (#1351 + v1.6.9 impulso bebida/postre): "No." / "No, gracias." tras oferta de bebida/postre NO cierra la orden! ───
    const lastKoreEntry = [...this.history].reverse().find((h) => h.role === 'kore')
    const lastAskedForBoth = Boolean(
      lastKoreEntry &&
        /(?:¿?\s*alguna\s+bebida\s+o\s+postre(?:\s+para\s+acompa[ñn]ar\s+su\s+orden)?\s*\?|any\s+drink\s+or\s+dessert(?:\s+with\s+your\s+order)?\s*\?)\s*$/i.test(
          lastKoreEntry.text.trim()
        )
    )
    const lastAskedForDrink = Boolean(
      lastKoreEntry &&
        /(?:¿?\s*algo\s+de\s+tomar\s*\?|¿?\s*alguna\s+bebida(?:\s+o\s+postre)?(?:\s+para\s+acompa[ñn]ar\s+su\s+orden)?\s*\?|anything\s+to\s+drink\s*\?|any\s+drink(?:\s+or\s+dessert)?(?:\s+with\s+your\s+order)?\s*\?)\s*$/i.test(
          lastKoreEntry.text.trim()
        )
    )
    const lastAskedForDessert = Boolean(
      lastKoreEntry &&
        /(?:¿?\s*alg[uú]n\s+postre(?:\s+para\s+acompa[ñn]ar\s+su\s+orden)?\s*\?|any\s+dessert(?:\s+with\s+your\s+order)?\s*\?)\s*$/i.test(
          lastKoreEntry.text.trim()
        )
    )
    const lastAskedForCloseCondiments = Boolean(
      lastKoreEntry &&
        /(?:ya\s+lleva\s+sus\s+condimentos,\s*¿?gusta\s+algo\s+extra\s*\?|already\s+comes\s+with\s+condiments[^?]*need\s+anything\s+extra\s*\?)\s*$/i.test(
          lastKoreEntry.text.trim()
        )
    )
    const lastAskedClosingFollowup = Boolean(
      lastKoreEntry &&
        /(?:¿?\s*algo\s+m[aá]s(?:\s+para\s+su\s+orden|\s+que\s+le\s+(?:gustar[ií]a\s+ordenar|pueda\s+servir))?\s*\?|¿?\s*qu[eé]\s+m[aá]s\s+le\s+(?:pongo|gustar[ií]a\s+ordenar|puedo\s+servir)\s*\?|¿?\s*algo\s+de\s+tomar\s*\?|¿?\s*alguna\s+bebida(?:\s+o\s+postre)?(?:\s+para\s+acompa[ñn]ar\s+su\s+orden)?\s*\?|¿?\s*alg[uú]n\s+postre(?:\s+para\s+acompa[ñn]ar\s+su\s+orden)?\s*\?|ya\s+lleva\s+sus\s+condimentos,\s*¿?gusta\s+algo\s+extra\s*\?|anything\s+else(?:\s+for\s+you|\s+for\s+your\s+order|\s+i\s+can\s+get\s+for\s+you)?\s*\?|what\s+else(?:\s+can\s+i\s+get|\s+would\s+you\s+like)?(?:\s+for\s+you|\s+to\s+order)?\s*\?|anything\s+to\s+drink\s*\?|any\s+drink(?:\s+or\s+dessert)?(?:\s+with\s+your\s+order)?\s*\?|any\s+dessert(?:\s+with\s+your\s+order)?\s*\?|already\s+comes\s+with\s+condiments[^?]*need\s+anything\s+extra\s*\?)\s*$/i.test(
          lastKoreEntry.text.trim()
        )
    )
    const isBareUpsellYes = /^(?:s[ií]|si|yes|yeah|yep|claro|sure|por\s+favor|please|ok|okay)[.!?\s]*$/i.test(customerText.trim())
    // #e6907d58: una exclusión sobre un platillo existente nunca debe crear otro platillo.
    const noCreamOnDish = /^(?:no|without|sin)\s+(?:sour\s+cream|crema)(?:\s+(?:in|on|from|en|del?|de\s+la)\s+(?:(?:the|el|la)\s+)?(.+?))?(?:\s*,?\s*(?:please|por\s+favor|thanks|gracias))?[.!?]*$/i.exec(customerText.trim())
    if (!this.pending && noCreamOnDish && this.order.lines.length > 0) {
      const cleanedDishRaw = (noCreamOnDish[1] || '').replace(/\s*,?\s*(?:please|por\s+favor|thanks|gracias)[.!?]*$/i, '').trim()
      const namedDish = normalizeKoreText(cleanedDishRaw)
      const candidates = this.order.lines.filter((line) =>
        /\b(?:burrito|quesadilla|mulita|torta|sope|taco)\b/i.test(line.name) &&
        (!namedDish || normalizeKoreText(line.name).includes(namedDish))
      )
      if (candidates.length === 1 && candidates[0].quantity === 1) {
        const target = candidates[0]
        const out = applyKoreTool(this.order, this.menu, 'update_item',
          { line_id: target.lineId, add_modifiers: ['No Sour Cream'] }, this.buildToolOpts(customerText))
        if (out.result.ok && out.state.lines.some((line) => line.lineId === target.lineId &&
          line.modifiers.some((mod) => normalizeKoreText(mod.name) === 'no sour cream'))) {
          this.order = out.state
          this.hadCorrectionOrEditInSession = true
          toolsExecuted.push(`update_item:no_sour_cream(${target.lineId})`)
          const reply = this.lang === 'en'
            ? `Got it, no sour cream on the ${target.name}. ${this.nextTailPrompt()}`
            : `Anotado, sin crema en ${target.name}. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
      if (candidates.length === 1 && candidates[0].quantity > 1) {
        const qty = candidates[0].quantity
        toolsExecuted.push('guard:no_sour_cream_needs_qty_scope')
        const reply = this.lang === 'en'
          ? `No sour cream on all ${qty}, or just one?`
          : `¿Sin crema en los ${qty} o solo en uno?`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      toolsExecuted.push('guard:no_sour_cream_needs_target')
      const reply = this.lang === 'en' ? 'Which item should have no sour cream?' : '¿En cuál platillo no desea crema?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }
    // #aab9e019/#de809d71/#bb121d57 (v1.6.15): registrar extras aparte antes de afirmar que se anotaron.
    // Regla confirmada por Carlos (2026-12-24): "frijoles extra" -> Frijol de la Olla (Cortesía) ($0.00).
    // Orden pagada explícita ("side of beans", "orden de frijoles", "refried beans") -> Beans ($2.49).
    const lastAskedWhichExtra = Boolean(lastKoreEntry && /(?:what extra would you like|qu[eé] extra le gustar[ií]a)\s*\?$/i.test(lastKoreEntry.text.trim()))
    const lastAskedSalsaColor = Boolean(lastKoreEntry && /(?:salsa verde o roja|green or red salsa)\s*\?$/i.test(lastKoreEntry.text.trim()))
    const isClosingExtraCtx = lastAskedForCloseCondiments || lastAskedWhichExtra || lastAskedSalsaColor
    if (!this.pending && this.order.lines.length > 0) {
      const stripExtraFillers = (s: string) =>
        s
          .replace(/\b(?:(?:on|to)\s+the\s+side|aparte|al\s+lado|por\s+favor|please|thanks|gracias|extra|more|mas|some|another|maybe|baby|tal\s+vez|quiz[aá]s?|si|yes|me\s+das?|me\s+puede\s+dar|dame|deme|ponme|pongame|quiero|quisiera|agregame|agrega|regalame|nomas|no\s+mas|nada\s+mas|only|just|give\s+me|let\s+me\s+(?:get|have)|can\s+i\s+(?:get|have))\b/g, ' ')
          .replace(/\b(?:un|una|unos|unas|little|small|pequen[ao]s?|chiquit[ao]s?)\b/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      const parseLeadingExtraQty = (rawPart: string): { qty: number; rest: string } => {
        const wordMap: Record<string, number> = {
          un: 1, una: 1, uno: 1, one: 1, a: 1, an: 1,
          dos: 2, two: 2, tres: 3, three: 3, cuatro: 4, four: 4,
          cinco: 5, five: 5, seis: 6, six: 6, siete: 7, seven: 7,
          ocho: 8, eight: 8, nueve: 9, nine: 9, diez: 10, ten: 10,
          once: 11, eleven: 11, doce: 12, twelve: 12,
        }
        const cleanedLead = rawPart
          .replace(/^(?:(?:si|yes|y|and|pero|but|por\s+favor|please|me\s+das?|me\s+puede\s+dar|dame|deme|ponme|pongame|quiero|quisiera|agregame|agrega|regalame|nomas|only|just|give\s+me|let\s+me\s+(?:get|have)|can\s+i\s+(?:get|have)|maybe|tal\s+vez|extra|some|uh|um)\s+)+/i, '')
          .trim()
        const m = /^(\d{1,2}|un[ao]?|one|dos|two|tres|three|cuatro|four|cinco|five|seis|six|siete|seven|ocho|eight|nueve|nine|diez|ten|once|eleven|doce|twelve)\b\s*(.*)$/i.exec(cleanedLead)
        if (!m) return { qty: 1, rest: rawPart }
        const num = /^\d+$/.test(m[1]) ? Number(m[1]) : (wordMap[m[1].toLowerCase()] ?? 1)
        const qty = Number.isFinite(num) && num >= 1 ? Math.min(50, num) : 1
        return { qty, rest: m[2] || '' }
      }
      const rawExtraBase = norm
        .replace(/^(?:(?:y|and|con|with|si|yes)\s+)+/, '')
        .replace(/\s+(?:por favor|please|thanks|gracias)$/, '')
        .trim()
      // v1.6.45 (132453): verificar negaciones ANTES de stripExtraFillers (jamás borrar "no" y convertir "No salsa." en "Green or red salsa?"!)
      // Anclado estrictamente para no tragar frases compuestas como "No salsa and a large horchata" o "Sin salsa y sin cebolla".
      const hasSalsaColorInBase = /\b(?:verde|green|roja|rojo|red|ambas|both|las\s+dos|los\s+dos)\b/i.test(rawExtraBase)
      const hasOtherClauseInNeg =
        /\b(?:and|y|pero|but|also|tambien|plus|solo|only|just|nomas|dame|quiero|need|want|give)\b/i.test(
          rawExtraBase
        )
      const NEG_SCOPE_TAIL_SRC =
        '(?:\\s+(?:at\\s+all|either|on\\s+(?:it|them|that|those|the\\s+(?:tacos?|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?|plate|plato|order|orden))|en\\s+(?:el|la|los|las)\\s+(?:tacos?|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?|plato|orden)|for\\s+(?:me|us|it|them)))*[.!?]*$'
      const isNegatedSalsaOnly =
        !hasSalsaColorInBase &&
        !hasOtherClauseInNeg &&
        new RegExp(
          `^(?:(?:ok|okay|uh|um|no|nah|not)[,\\s]+)*(?:no|sin|without|nada\\s+de|neither|ningun[ao]?)\\s+(?:salsas?|sauces?|hot\\s+sauce)${NEG_SCOPE_TAIL_SRC}`,
          'i'
        ).test(rawExtraBase)
      if (isNegatedSalsaOnly) {
        const targetSavory =
          [...this.order.lines].reverse().find((l) => !ANY_DRINK_LINE_RE.test(l.name)) ||
          this.order.lines[this.order.lines.length - 1]
        if (targetSavory) {
          const noSalsaOut = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            { line_id: targetSavory.lineId, add_modifiers: ['Sin Salsa'] },
            this.buildToolOpts(customerText)
          )
          if (noSalsaOut.result.ok) this.order = noSalsaOut.state
        }
        toolsExecuted.push('extra:no_salsa_0ms')
        const reply =
          this.lang === 'en'
            ? `${this.nextAck('en')}, no salsa. ${this.nextTailPrompt()}`
            : `${this.nextAck('es')}, sin salsa. ${this.nextTailPrompt()}`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const isNegatedChilesOnly =
        !hasOtherClauseInNeg &&
        new RegExp(
          `^(?:(?:ok|okay|uh|um|no|nah|not)[,\\s]+)*(?:no|sin|without|nada\\s+de|neither|ningun[ao]?)\\s+(?:chiles?|jalapenos?)${NEG_SCOPE_TAIL_SRC}`,
          'i'
        ).test(rawExtraBase)
      if (isNegatedChilesOnly) {
        const existingChileCourtesy = [...this.order.lines]
          .reverse()
          .find((l) => /^pickled\s+jalape/i.test(l.name) || l.itemGuid === 'courtesy:item:jalapenos')
        if (existingChileCourtesy) {
          const remCh = applyKoreTool(this.order, this.menu, 'remove_item', { line_id: existingChileCourtesy.lineId }, this.buildToolOpts(customerText))
          if (remCh.result.ok) this.order = remCh.state
        } else {
          const targetSavoryChiles = this.findTargetModifiableFoodLine()
          if (targetSavoryChiles) {
            const noChOut = applyKoreTool(
              this.order,
              this.menu,
              'update_item',
              { line_id: targetSavoryChiles.lineId, add_modifiers: ['No Jalapeños'] },
              this.buildToolOpts(customerText)
            )
            if (noChOut.result.ok) {
              this.order = noChOut.state
            } else {
              const noteChOut = applyKoreTool(
                this.order,
                this.menu,
                'update_item',
                {
                  line_id: targetSavoryChiles.lineId,
                  notes: mergeLineNotesPreservingClauses(targetSavoryChiles.notes, 'Sin jalapeños').mergedNotes,
                },
                this.buildToolOpts(customerText)
              )
              if (noteChOut.result.ok) this.order = noteChOut.state
            }
          }
        }
        toolsExecuted.push('extra:no_chiles_0ms')
        const reply =
          this.lang === 'en'
            ? `${this.nextAck('en')}, no jalapeños. ${this.nextTailPrompt()}`
            : `${this.nextAck('es')}, sin jalapeños. ${this.nextTailPrompt()}`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      // v1.7.0 (§D.3, #165 #63): "No beans." / "Sin frijoles." JAMÁS debe invertir polaridad ni agregar Frijol de la Olla!
      const isNegatedBeansOnly =
        !hasOtherClauseInNeg &&
        new RegExp(
          `^(?:(?:ok|okay|uh|um|no|nah|not)[,\\s]+)*(?:no|sin|without|nada\\s+de)\\s+(?:frijol(?:es|itos)?|beans?)${NEG_SCOPE_TAIL_SRC}`,
          'i'
        ).test(rawExtraBase)
      if (isNegatedBeansOnly) {
        const standaloneBeansLine = [...this.order.lines]
          .reverse()
          .find((l) => /^beans$/i.test(l.name.trim()) || /^frijol\s+de\s+la\s+olla/i.test(l.name.trim()) || l.itemGuid === 'courtesy:item:frijol_de_la_olla')
        if (standaloneBeansLine && standaloneBeansLine.lineId === this.order.lines[this.order.lines.length - 1]?.lineId) {
          const remB = applyKoreTool(this.order, this.menu, 'remove_item', { line_id: standaloneBeansLine.lineId }, this.buildToolOpts(customerText))
          if (remB.result.ok) {
            this.order = remB.state
            toolsExecuted.push(`remove_item:no_beans_0ms(${standaloneBeansLine.lineId})`)
          }
        } else {
          const targetBeanFood = this.findTargetModifiableFoodLine()
          if (targetBeanFood) {
            const noBeansOut = applyKoreTool(
              this.order,
              this.menu,
              'update_item',
              { line_id: targetBeanFood.lineId, add_modifiers: ['No Beans'] },
              this.buildToolOpts(customerText)
            )
            if (noBeansOut.result.ok) {
              this.order = noBeansOut.state
            } else {
              const noteBeansOut = applyKoreTool(
                this.order,
                this.menu,
                'update_item',
                {
                  line_id: targetBeanFood.lineId,
                  notes: mergeLineNotesPreservingClauses(targetBeanFood.notes, 'Sin frijoles').mergedNotes,
                },
                this.buildToolOpts(customerText)
              )
              if (noteBeansOut.result.ok) this.order = noteBeansOut.state
            }
          }
          toolsExecuted.push('extra:no_beans_0ms')
        }
        const reply =
          this.lang === 'en'
            ? `${this.nextAck('en')}, no beans. ${this.nextTailPrompt()}`
            : `${this.nextAck('es')}, sin frijoles. ${this.nextTailPrompt()}`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      // v1.6.45 (131646): "Regular" / "Super" aislado sin `pending` NO debe ir al LLM ni duplicar un burrito/quesadilla/mulita ya en carrito!
      const bareTierOnly = /^(?:(?:si|yes|yeah|ok|okay|no|thanks|gracias|mejor|make\s+it|the)\s*,?\s*)*(?:(?:una|un|uno|one)\s+(?:de\s+)?|(?:la|el)\s+)?(regular|super)(?:\s+one)?(?:\s*,?\s*(?:please|por\s+favor))?[.!?]*$/i.exec(norm)
      if (bareTierOnly) {
        const lastTierLine = [...this.order.lines].reverse().find((l) => /\b(?:burrito|quesadilla|mulita)\b/i.test(l.name) && !this.isMeatlessMenuItem(l.name))
        if (lastTierLine) {
          const wantedSuper = bareTierOnly[1].toLowerCase() === 'super'
          const isAlreadySuper = /^super\s+/i.test(lastTierLine.name.trim())
          if (wantedSuper === isAlreadySuper) {
            toolsExecuted.push(`guard:bare_tier_no_dup(${lastTierLine.lineId})`)
            const spokenKeep =
              this.lang === 'en'
                ? localizeDishNameEn(lastTierLine.name)
                : lastTierLine.name.toLowerCase()
            const reply =
              this.lang === 'en'
                ? `${this.nextAck('en')}, keeping your ${isAlreadySuper ? '' : 'regular '}${spokenKeep} as is. ${this.nextTailPrompt()}`
                : `${this.nextAck('es')}, su ${spokenKeep}${isAlreadySuper ? '' : ' regular'} se queda así. ${this.nextTailPrompt()}`
            return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
          const upgradedName = wantedSuper ? `Super ${lastTierLine.name}` : lastTierLine.name.replace(/^Super\s+/i, '')
          const upOut = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            { line_id: lastTierLine.lineId, item_name: upgradedName },
            this.buildToolOpts(customerText)
          )
          if (upOut.result.ok) {
            this.order = upOut.state
            this.syncSessionMeatTierFromOrder()
            this.recordTierPreferenceIfMeat(upgradedName)
            toolsExecuted.push(`update_item:bare_tier(${lastTierLine.lineId}:${upgradedName})`)
            const spokenUp = formatKoreSpokenOrderReadback(
              { ...this.order, lines: [this.order.lines.find((l) => l.lineId === lastTierLine.lineId) || lastTierLine] },
              { lang: this.lang, includeTotal: false }
            ).itemsReadback
            const reply = `${this.nextAck(this.lang)}, ${spokenUp}. ${this.nextTailPrompt()}`
            return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
          }
        }
      }
      const bareSalsa = /^(?:salsa|sauce)$/.test(stripExtraFillers(rawExtraBase))
      if (bareSalsa) {
        toolsExecuted.push('extra:ask_salsa_color')
        const reply = this.lang === 'en' ? 'Green or red salsa?' : '¿Salsa verde o roja?'
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      // v1.6.32 (#994): "chiles" / "jalapeños" suelto SIEMPRE va aparte — jamás preguntar "¿en su platillo?" ni mutar tacos!
      const bareChiles = /^(?:chiles?|jalapenos?)$/.test(stripExtraFillers(rawExtraBase))
      if (bareChiles) {
        toolsExecuted.push('extra:ask_chiles_type')
        const reply =
          this.lang === 'en'
            ? 'Grilled jalapeños with grilled onions, or pickled jalapeños?'
            : '¿Chiles asados con cebolla o en vinagre?'
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      // v1.6.23 (#15f2b780) + v1.7.1 (c8fea8fb): detectar cierre al inicio ("Es todo, pero ponme...") o al final ("... y es todo")
      let extraNormText = customerText.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      let hasTrailingClose = false
      const leadingCloseRe = /^(?:(?:si|no|ok|okay)\s*[,;.]?\s*)*(?:ya\s+es\s+todo|es\s+todo|eso\s+es\s+todo|seria\s+todo|nada\s+mas|that'?s\s+(?:it|all)|that\s+is\s+(?:it|all)|nothing\s+else|all\s+set)\s*[,;.]?\s*(?:pero|y|solo|solamente|nomas|and|but|just|only)\s+/i
      if (leadingCloseRe.test(extraNormText.trim())) {
        const strippedLeadClose = extraNormText.trim().replace(leadingCloseRe, '').trim()
        if (strippedLeadClose.length >= 3) {
          hasTrailingClose = true
          extraNormText = strippedLeadClose
        }
      }
      const trailingCloseRe = /(?:[,;]?\s*(?:\by\s+|\band\s+)?(?:ya\s+es\s+todo|es\s+todo|eso\s+es\s+todo|seria\s+todo|nada\s+mas|that'?s\s+(?:it|all)|that\s+is\s+(?:it|all)|nothing\s+else|all\s+set)(?:\s*,?\s*(?:gracias|thanks|thank\s+you|por\s+favor|please))?[.!?]*)$/i
      if (trailingCloseRe.test(extraNormText.trim())) {
        const strippedClose = extraNormText.trim().replace(trailingCloseRe, '').trim()
        if (strippedClose.length >= 3) {
          hasTrailingClose = true
          extraNormText = strippedClose
        }
      }
      // Proteger frases compuestas atómicas antes de dividir por "y" / "and" / ","
      const rawParts = extraNormText
        .replace(/\bcebolla\s+y\s+cilantro\b/g, 'cebolla__cilantro')
        .replace(/\bonions?\s+and\s+cilantro\b/g, 'onions__cilantro')
        .replace(/\bsalsa\s+verde\s+y\s+roja\b/g, 'ambas__salsas')
        .replace(/\bgreen\s+and\s+red\s+salsas?\b/g, 'ambas__salsas')
        .replace(/\b(?:las|los|de\s+las|de\s+los)\s+dos\b/g, 'ambas__salsas')
        .split(/\s*(?:,|\by\b|\band\b|&)\s*/i)
        .map((part) => part.replace(/[^a-z0-9_\s]/g, ' ').replace(/\s+/g, ' ').trim())
        .filter((part) => Boolean(part) && !/^(?:no|si|yes|por\s+favor|please|thanks|gracias|nomas)$/.test(part))
      type ExtraSpec = { itemName: string; spokenEs: string; spokenEn: string; notes: string; quantity: number }
      const parseExtraPart = (rawPart: string): ExtraSpec[] | null => {
        if (/\b(?:no|not|sin|without|nada\s+de|quitar|quita(?:le|me)?|hold|ningun[ao]?)\b/i.test(rawPart)) {
          return null
        }
        const { qty, rest } = parseLeadingExtraQty(rawPart)
        const rawRest = (rest || rawPart)
          .replace(/^(?:(?:(?:little|small)\s+)?(?:frasquitos?|vasitos?|pomitos?|cuartitos?|poquitos?|botecitos?|bolsitas?|bolsas?|paquetitos?|cups?|containers?|sides?|bags?|packets?)(?:\s+(?:pequen[ao]s?|chiquit[ao]s?|chicos?))?\s+(?:de\s+|of\s+)?)/i, '')
          .trim()
        const hadCourtesyCupWord = /\b(?:frasquitos?|vasitos?|pomitos?|cuartitos?|poquitos?|botecitos?|frijolitos?|(?:little|small)\s+(?:cups?|sides?|containers?)|containers?\s+pequen[ao]s?|cups?)\b/i.test(
          rest || rawPart
        )
        const cleaned = stripExtraFillers(rawRest)
        if (!cleaned) return null
        if (cleaned === 'ambas__salsas' || /^(?:ambas|both)(?:\s+salsas?|\s+sauces?)?$/.test(cleaned)) {
          return [
            { itemName: 'Salsa Verde (Cortesía)', spokenEs: qty > 1 ? `${qty} salsas verdes` : 'salsa verde', spokenEn: qty > 1 ? `${qty} green salsas` : 'green salsa', notes: 'EXTRA', quantity: qty },
            { itemName: 'Salsa Roja (Cortesía)', spokenEs: qty > 1 ? `${qty} salsas rojas` : 'salsa roja', spokenEn: qty > 1 ? `${qty} red salsas` : 'red salsa', notes: 'EXTRA', quantity: qty },
          ]
        }
        const salsaHit = /^(?:salsas?\s+)?(verdes?|rojas?|green|red)(?:\s+salsas?|\s+sauces?)?$/.exec(cleaned)
        if (salsaHit) {
          const isGreen = /^verd|^green/.test(salsaHit[1])
          return [
            {
              itemName: isGreen ? 'Salsa Verde (Cortesía)' : 'Salsa Roja (Cortesía)',
              spokenEs: qty > 1 ? (isGreen ? `${qty} salsas verdes` : `${qty} salsas rojas`) : (isGreen ? 'salsa verde' : 'salsa roja'),
              spokenEn: qty > 1 ? (isGreen ? `${qty} green salsas` : `${qty} red salsas`) : (isGreen ? 'green salsa' : 'red salsa'),
              notes: 'EXTRA',
              quantity: qty,
            },
          ]
        }
        if (cleaned === 'cebolla__cilantro' || cleaned === 'onions__cilantro' || /^(?:verdura|cilantro\s+y\s+cebolla|cilantro\s+cebolla|cebolla\s+cilantro)$/.test(cleaned)) {
          return [{ itemName: 'Onions & Cilantro (Cortesía)', spokenEs: 'cebolla y cilantro', spokenEn: 'onions and cilantro', notes: 'EXTRA', quantity: qty }]
        }
        // v1.6.23 (#4a389b22 / S14): cilantro o cebolla solos -> Onions & Cilantro (Cortesía) con nota clara
        if (/^cilantro$/.test(cleaned)) {
          return [{ itemName: 'Onions & Cilantro (Cortesía)', spokenEs: 'cilantro', spokenEn: 'cilantro', notes: 'EXTRA | Solo cilantro', quantity: qty }]
        }
        if (/^(?:cebollas?|onions?)$/.test(cleaned)) {
          return [{ itemName: 'Onions & Cilantro (Cortesía)', spokenEs: 'cebolla', spokenEn: 'onions', notes: 'EXTRA | Solo cebolla', quantity: qty }]
        }
        if (/^(?:limon(?:es)?|limes?|lemons?)$/.test(cleaned) || (isClosingExtraCtx && /^(?:limits?|lines?)$/.test(cleaned))) {
          return [{ itemName: 'Limes (Cortesía)', spokenEs: 'limones', spokenEn: qty > 1 ? `${qty} limes` : 'limes', notes: 'EXTRA', quantity: qty }]
        }
        if (/^(?:pickled\s+jalapenos?|jalapenos?\s+en\s+vinagre|chiles?\s+en\s+vinagre|hot\s+carrots?|pickled\s+carrots?|zanahorias?\s+en\s+vinagre)$/.test(cleaned)) {
          return [{ itemName: 'Pickled Jalapeños (Cortesía)', spokenEs: 'jalapeños en vinagre', spokenEn: 'pickled jalapeños', notes: 'EXTRA', quantity: qty }]
        }
        if (/^(?:solo|only|just)\s+(?:grilled\s+jalapenos?|jalapenos?\s+(?:asados?|dorados?|en\s+grill)|chiles?\s+(?:dorados?|toreados?|asados?))$/.test(cleaned)) {
          return [{ itemName: 'Cebolla Asada (Cortesía)', spokenEs: 'jalapeños asados', spokenEn: 'grilled jalapeños', notes: 'EXTRA | Solo jalapeños asados (sin cebolla)', quantity: qty }]
        }
        if (/^(?:solo|only|just)\s+(?:cebolla\s+asada|grilled\s+onions?)$/.test(cleaned)) {
          return [{ itemName: 'Cebolla Asada (Cortesía)', spokenEs: 'cebolla asada', spokenEn: 'grilled onions', notes: 'EXTRA | Solo cebolla asada (sin jalapeños)', quantity: qty }]
        }
        if (/^(?:chile(?:s)?\s+y\s+cebolla\s+asada|cebolla\s+asada\s+(?:y|con)\s+chiles?|chiles?\s+con\s+cebolla(?:\s+asada)?|cebolla\s+y\s+chiles?|grilled\s+jalapenos?|jalapenos?\s+(?:asados?|dorados?|en\s+grill)|chiles?\s+(?:dorados?|toreados?|asados?|serranos?|verdes?))$/.test(cleaned)) {
          return [{ itemName: 'Cebolla Asada (Cortesía)', spokenEs: qty > 1 ? `${qty} vasitos de chiles y cebolla asada` : 'chiles asados con cebolla asada', spokenEn: qty > 1 ? `${qty} cups of grilled jalapeños and onions` : 'grilled jalapeños and grilled onions', notes: isClosingExtraCtx ? 'EXTRA' : 'Cortesía', quantity: qty }]
        }
        if (/^(?:cebolla\s+asada|cebollas?\s+asadas?|grilled\s+onions?)$/.test(cleaned)) {
          return [{ itemName: 'Cebolla Asada (Cortesía)', spokenEs: 'cebolla asada', spokenEn: 'grilled onions', notes: 'EXTRA', quantity: qty }]
        }
        if (!hadCourtesyCupWord && /^(?:side\s+of\s+beans?|orden\s+de\s+frijoles?|refried\s+beans?|frijoles?\s+refritos?)$/.test(cleaned)) {
          return [{ itemName: 'Beans', spokenEs: qty > 1 ? `${qty} órdenes de frijoles` : 'orden de frijoles', spokenEn: qty > 1 ? `${qty} sides of beans` : 'side of beans', notes: 'EXTRA', quantity: qty }]
        }
        if (/^(?:(?:inside|side)\s+(?:the|de|of)\s+(?:frijol(?:es|itos)?|beans?)|(?:inside)\s+(?:frijol(?:es|itos)?|beans?)|frijol(?:es|itos)?(?:\s+de\s+(?:la\s+)?olla)?|beans?(?:\s+from\s+the\s+pot)?)$/.test(cleaned)) {
          return [{ itemName: 'Frijol de la Olla (Cortesía)', spokenEs: qty > 1 ? `${qty} vasitos de frijoles de la olla` : 'frijoles de la olla', spokenEn: qty > 1 ? `${qty} cups of whole beans` : 'whole beans', notes: isClosingExtraCtx ? 'EXTRA' : 'Cortesía', quantity: qty }]
        }
        return null
      }
      const parsedExtras: ExtraSpec[] = []
      let allMatched = rawParts.length > 0
      for (const p of rawParts) {
        const hit = parseExtraPart(p)
        if (!hit) {
          allMatched = false
          break
        }
        parsedExtras.push(...hit)
      }
      if (allMatched && parsedExtras.length > 0) {
        const condimentPriority = (itemName: string): number => {
          if (/^cebolla\s+asada/i.test(itemName)) return 1
          if (/^frijol\s+de\s+la\s+olla|^beans$/i.test(itemName)) return 2
          if (/^onions|^limes|^pickled/i.test(itemName)) return 3
          if (/^salsa/i.test(itemName)) return 4
          return 5
        }
        parsedExtras.sort((a, b) => condimentPriority(a.itemName) - condimentPriority(b.itemName))
        let staged = this.order
        const recordedNames: string[] = []
        const recordedSpoken: string[] = []
        const customerRequestedExtraWord = /\b(?:extra|more|m[aá]s)\b/i.test(rawExtraBase)
        for (const spec of parsedExtras) {
          const effectiveNotes = /\|/.test(spec.notes)
            ? spec.notes
            : isClosingExtraCtx || customerRequestedExtraWord || spec.itemName === 'Beans'
              ? 'EXTRA'
              : 'Cortesía'
          const out = applyKoreTool(staged, this.menu, 'add_item',
            { item_name: spec.itemName, quantity: spec.quantity, notes: effectiveNotes }, this.buildToolOpts(customerText))
          if (!out.result.ok || out.state.lines.length <= staged.lines.length) break
          staged = out.state
          recordedNames.push(`${spec.quantity}x ${spec.itemName}`)
          recordedSpoken.push(this.lang === 'en' ? spec.spokenEn : spec.spokenEs)
        }
        if (recordedNames.length === parsedExtras.length) {
          this.order = staged
          toolsExecuted.push(`extra:added(${recordedNames.join('+')})`)
          if (hasTrailingClose) {
            const closingOffer = this.getMissingClosingDrinkDessertOffer(customerText)
            if (closingOffer) {
              toolsExecuted.push('closing:offer_drink_or_dessert')
              return this.finishTurn(closingOffer.reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal, closingOffer.clipKey)
            }
            const conf = applyKoreTool(this.order, this.menu, 'confirm_order', {}, this.buildToolOpts(customerText))
            if ((conf.result as Record<string, unknown>).ok === true && conf.state.status === 'confirmed') {
              this.order = conf.state
              toolsExecuted.push('confirm_order:ok(after_trailing_extra)')
              return this.finishTurn(
                this.buildConsolidatedConfirmScript(askedTotal),
                toolsExecuted,
                true,
                'order_confirmed',
                true,
                t0,
                customerAskedOunces,
                askedTotal
              )
            }
          }
          const joined =
            recordedSpoken.length === 1
              ? recordedSpoken[0]
              : `${recordedSpoken.slice(0, -1).join(', ')} ${this.lang === 'en' ? 'and' : 'y'} ${recordedSpoken[recordedSpoken.length - 1]}`
          const reply = this.lang === 'en'
            ? `Got it, ${joined} on the side. ${this.nextTailPrompt()}`
            : `Anotado, ${joined} aparte. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
        toolsExecuted.push('extra:failed_no_ack')
        const reply = this.lang === 'en' ? 'I could not add that extra. Which extra would you like?' : 'No pude agregar ese extra. ¿Cuál extra desea?'
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }
    // Opción A (v1.6.13): tras "Ya lleva sus condimentos, ¿gusta algo extra?":
    // "Sí" -> pregunta ultra-corta (~1.5 s); "No" -> CIERRE INMEDIATO a ventanilla (sin bucle)!
    if (lastAskedForCloseCondiments && !this.pending && this.order.lines.length > 0) {
      if (isBareUpsellYes) {
        const reply =
          this.lang === 'en'
            ? 'Sure, what extra would you like?'
            : 'Claro, ¿qué extra le gustaría?'
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const isDanglingSelfRepairAtClose =
        /^(?:no|nope|nah|nel)\b/i.test(norm) &&
        !DONE_PHRASE_RE.test(customerText) &&
        !THANKS_ONLY_RE.test(customerText) &&
        /\b(?:a|an|un|una|unos|unas|el|la|los|las|uh+|um+|eh+|ah+|mm+|hmm+|este|wait|esper[ae]|hold\s+on|actually|mejor|quiero|quisiera|dame|deme|me\s+das?|can\s+i(?:\s+(?:get|have))?|let\s+me(?:\s+get)?|i\s+want|i'?d\s+like|give\s+me|add|agrega(?:r)?|falta|falt[oó]|also|tambi[eé]n)\s*[,…—–-]*$/i.test(
          customerText.trim().replace(/[.!?]+$/, '')
        ) &&
        !/^(?:(?:ah+|eh+|oh+|uh+|um+|mm+|hmm+|bueno|pues)[.,\s]+)?(?:no|nope|nah|nel)(?:[.,\s]+(?:no|nope|nah|nel|ya\s+no))*$/i.test(
          customerText.trim().replace(/[.!?]+$/, '')
        )
      const isItemRejectionAtClose =
        /^(?:no|nope|nah|nel)\b/i.test(norm) &&
        /\b(?:not\s+(?:a|an|the|that|those|\w+)|no\s+(?:ped[ií]|dije|quiero\s+es[oa]|era[sn]?)|i\s+(?:said|meant|wanted|ordered|didn'?t\s+say)|dije|quise\s+decir|era[sn]?\s+(?:un|una|dos|tres)|wrong|equivocad)\b/i.test(
          customerText
        )
      if (isDanglingSelfRepairAtClose && !EXTRA_DISH_ONLY_RE.test(customerText) && !ANY_DRINK_LINE_RE.test(norm)) {
        toolsExecuted.push('hold:self_repair_open_close_condiments')
        const reply =
          this.lang === 'en'
            ? "Go ahead, I'm listening — what would you like to add or change?"
            : 'Sí, dígame, aquí le escucho — ¿qué le gustaría agregar o cambiar?'
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      const closeCondWords = norm.split(/\s+/).filter(Boolean)
      const isGarbledNoAtCloseCond =
        !isDanglingSelfRepairAtClose &&
        !isItemRejectionAtClose &&
        /^(?:no|nope|nah|nel)\b/i.test(norm) &&
        closeCondWords.length <= 6 &&
        !EXTRA_DISH_ONLY_RE.test(customerText) &&
        !/\b(?:salsa|verde|roja|green|red|limon(?:es)?|limes?|lemons?|limits?|lines?|cebolla|onions?|cilantro|jalapenos?|chiles?|frijol(?:es)?|beans?|crema|guac|aguacate|queso|cheese|arroz|rice|tortilla|chips?|agua|water|horchata|jamaica|tamarindo|pina|coke|coca|sprite|fanta|lemonade|champurrado|cafe|coffee|flan|cheesecake|cancel|quitar|remove|cambia|change|instead|not|wait|actually|mejor|dije|said|meant)\b/i.test(
          norm
        )
      if (
        !isDanglingSelfRepairAtClose &&
        !isItemRejectionAtClose &&
        (BARE_NO_DRINK_REPLY_RE.test(customerText) ||
          DONE_PHRASE_RE.test(customerText) ||
          THANKS_ONLY_RE.test(customerText) ||
          isGarbledNoAtCloseCond)
      ) {
        const opts = this.buildToolOpts(customerText)
        const conf = applyKoreTool(this.order, this.menu, 'confirm_order', {}, opts)
        if ((conf.result as Record<string, unknown>).ok === true && conf.state.status === 'confirmed') {
          this.order = conf.state
          toolsExecuted.push('confirm_order:ok(after_close_condiments_no)')
          return this.finishTurn(
            this.buildConsolidatedConfirmScript(askedTotal),
            toolsExecuted,
            true,
            'order_confirmed',
            true,
            t0,
            customerAskedOunces,
            askedTotal
          )
        }
      }
    }
    const hasSelfRepairOrRejectionOnDrinkNo =
      /^(?:no|nope|nah|nel)\b/i.test(norm) &&
      (/\b(?:not\s+(?:a|an|the|that|those|\w+)|no\s+(?:ped[ií]|dije|quiero\s+es[oa]|era[sn]?)|i\s+(?:said|meant|wanted|ordered|didn'?t\s+say)|dije|quise\s+decir|era[sn]?\s+(?:un|una|dos|tres)|wrong|equivocad|wait|esper[ae]|actually|mejor)\b/i.test(
        customerText
      ) ||
        (/\b(?:a|an|un|una|unos|unas|el|la|los|las|uh+|um+|eh+|este|can\s+i|dame|deme|quiero)\s*[,…—–-]*$/i.test(
          customerText.trim().replace(/[.!?]+$/, '')
        ) &&
          !/^(?:(?:ah+|eh+|oh+|uh+|um+|mm+|hmm+|bueno|pues)[.,\s]+)?(?:no|nope|nah|nel)(?:[.,\s]+(?:no|nope|nah|nel|ya\s+no))*$/i.test(
            customerText.trim().replace(/[.!?]+$/, '')
          )))
    if (
      (lastAskedForDrink || lastAskedForDessert) &&
      !this.pending &&
      this.order.lines.length > 0 &&
      hasSelfRepairOrRejectionOnDrinkNo &&
      !EXTRA_DISH_ONLY_RE.test(customerText) &&
      !ANY_DRINK_LINE_RE.test(norm)
    ) {
      toolsExecuted.push('hold:self_repair_or_item_rejection_after_drink_prompt')
      const isTruncatedRejection = /\b(?:not\b|no\s+(?:ped[ií]|dije|era)|dije|said|meant|wrong)\b/i.test(customerText)
      const reply = isTruncatedRejection
        ? this.lang === 'en'
          ? 'Sorry about that — what would you like me to change on your order?'
          : 'Disculpe — ¿qué platillo le gustaría corregir en su orden?'
        : this.lang === 'en'
          ? "Go ahead, I'm listening — what would you like to add?"
          : 'Sí, dígame, aquí le escucho — ¿qué le gustaría agregar?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }
    if (
      (lastAskedForDrink || lastAskedForDessert) &&
      !this.pending &&
      this.order.lines.length > 0 &&
      !DONE_PHRASE_RE.test(customerText) &&
      !hasSelfRepairOrRejectionOnDrinkNo &&
      BARE_NO_DRINK_REPLY_RE.test(customerText)
    ) {
      const reply =
        this.lang === 'en'
          ? 'No problem, anything else for your order?'
          : 'Muy bien, ¿algo más para su orden?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }
    if (lastAskedForBoth && !this.pending && this.order.lines.length > 0 && isBareUpsellYes) {
      const reply =
        this.lang === 'en'
          ? 'Sure, what drink or dessert would you like? We have flan or cheesecake.'
          : 'Claro, ¿qué bebida o postre le gustaría? De postre tenemos flan o cheesecake.'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }
    if (
      lastAskedForDessert &&
      !this.pending &&
      this.order.lines.length > 0 &&
      /^(?:s[ií]|si|yes|yeah|yep|claro|sure|por\s+favor|please|ok|okay|uno|una|one)[.!?\s]*$/i.test(customerText.trim())
    ) {
      const hasFlan = !this.checkOutOfStockViolation('Flan')
      const hasCheese = !this.checkOutOfStockViolation('Cheesecake')
      const reply =
        hasFlan && hasCheese
          ? this.lang === 'en'
            ? 'Sure, we have flan or cheesecake. Which would you like?'
            : 'Claro, tenemos flan o cheesecake. ¿Cuál le gustaría?'
          : hasFlan
            ? this.lang === 'en'
              ? 'Sure, would you like a flan?'
              : 'Claro, ¿le gustaría un flan?'
            : this.lang === 'en'
              ? 'Sure, would you like a cheesecake?'
              : 'Claro, ¿le gustaría un cheesecake?'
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
          const anySuper = famLines.every((l) => /\bsuper\b/i.test(l.name))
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

    if (this.splitOrdersRequested && hasConfirmableOrder && !this.pending && CANCEL_SPLIT_ORDER_2_RE.test(norm)) {
      const dropFrom = /tercera|third|orden\s*#?\s*3|order\s*#?\s*3/i.test(norm)
        ? 3
        : /cuarta|fourth|orden\s*#?\s*4|order\s*#?\s*4/i.test(norm)
          ? 4
          : 2
      const keptLines = this.order.lines.filter((l) => getEffectiveLineSubOrder(l) < dropFrom)
      const droppedCount = this.order.lines.length - keptLines.length
      const remainingExpected = dropFrom >= 3 ? clampSubOrderNum(dropFrom - 1, 1) : 1
      this.expectedSubOrders = remainingExpected
      this.activeSubOrder = remainingExpected
      this.order = {
        ...this.order,
        lines: keptLines,
        version: (this.order.version || 0) + 1,
      }
      this.syncOrderSubOrderState({ resetTurnTrackers: true })
      toolsExecuted.push(`split_order:cancelled_from_${dropFrom}(dropped=${droppedCount})`)
      if (this.order.lines.length > 0 || (this.order.sessionKind === 'driver_pickup' && (this.order.driverPickup?.orders.length || 0) > 0)) {
        const opts = this.buildToolOpts(customerText)
        const conf = applyKoreTool(this.order, this.menu, 'confirm_order', {}, opts)
        if ((conf.result as Record<string, unknown>).ok === true && conf.state.status === 'confirmed') {
          this.order = conf.state
          return this.finishTurn(this.buildConsolidatedConfirmScript(askedTotal), toolsExecuted, true, 'order_confirmed', true, t0, customerAskedOunces, askedTotal)
        }
      }
    }

    // v1.6.33 (#1001): en sesiones en inglés, "no veces" / "no ves" es mishear clásico de "No, that's it." -> cerrar en 0 ms!
    const isEnNoThatsItMishear =
      this.lang === 'en' &&
      hasConfirmableOrder &&
      !this.pending &&
      /^(?:no\s+veces|no\s+ves|no\s+beces|no\s+dese)[.,!?]*$/i.test(norm)

    // v1.6.33 (#1001): si tras "need anything extra?" llega 1 sola palabra ajena al menú (ej. "pizza" por "beans"),
    // JAMÁS dejarla pasar al LLM para decir "We don't serve pizza here" — pedir aclaración breve de extras en 0 ms!
    if (
      lastAskedForCloseCondiments &&
      !this.pending &&
      hasConfirmableOrder &&
      !DONE_PHRASE_RE.test(customerText) &&
      !BARE_NO_DRINK_REPLY_RE.test(customerText) &&
      !THANKS_ONLY_RE.test(customerText) &&
      !EXTRA_DISH_ONLY_RE.test(customerText) &&
      norm.split(/\s+/).filter(Boolean).length === 1 &&
      /^(?:pizza|pizzas|banana|bananas|quarters|burger|burgers|fries|wings|sushi|pasta|hotdog|salad|salads)$/i.test(norm)
    ) {
      toolsExecuted.push(`guard:close_condiments_non_menu_mishear(${norm})`)
      const reply =
        this.lang === 'en'
          ? "Sorry, I didn't quite catch that — did you want extra salsa, beans, or limes on the side?"
          : 'Disculpe, no alcancé a escuchar bien — ¿desea salsa, frijoles o algún extra aparte?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    if ((DONE_PHRASE_RE.test(customerText) || isClosingThanks || isTotalConfirmClose || isClippedEsTodo || isEnNoThatsItMishear) && hasConfirmableOrder && !this.pending) {
      // Fix v1.5.9/v1.6.0 (S3): jamás cerrar la sesión mientras falten sub-órdenes (activeSubOrder < expectedSubOrders)!
      if (this.canAdvanceSubOrder()) {
        const advanced = this.advanceSubOrderAndReply(askedTotal, toolsExecuted)
        return this.finishTurn(advanced.reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
      // v1.6.56 (regla del dueño): ofrecer bebida y/o postre al final si no han pedido alguno de ellos (máx. 1 vez).
      const closingOffer = this.getMissingClosingDrinkDessertOffer(customerText)
      if (closingOffer) {
        toolsExecuted.push('closing:offer_drink_or_dessert')
        return this.finishTurn(
          closingOffer.reply,
          toolsExecuted,
          false,
          undefined,
          true,
          t0,
          customerAskedOunces,
          askedTotal,
          closingOffer.clipKey
        )
      }
      // v1.6.43 (regla del dueño): CERO oferta proactiva de condimentos extras al cerrar — cerrar en 1 paso directo.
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

    // ─── FAST-PATH #5c (v1.5.0 + v1.6.38 #2): Breakfast Burrito genérico sin proteína (NUNCA en preguntas de ingredientes) ───
    if (
      !this.pending &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      ptNow.breakfastOpen &&
      !looksMultiItemTurn &&
      /\b(?:breakfast\s+burritos?|burritos?\s+de\s+(?:desayuno|huevo))\b/i.test(customerText) &&
      !/\b(?:chorizo|jamon|ham|asada|steak|salchicha|sausage|wiener|mexicana|queso|cheese|machaca|papa|potato)\b/i.test(norm)
    ) {
      const bQty = extractExplicitQuantityNearDish(customerText)
      const isChangeToBreakfast =
        /\b(?:change|switch|replace|instead|make\s+it|actually|c[aá]mbi\w*|en\s+vez|en\s+lugar|mejor)\b/i.test(customerText) &&
        this.order.lines.length > 0
      const replaceTarget = isChangeToBreakfast
        ? [...this.order.lines].reverse().find((l) => /\bburrito\b/i.test(l.name)) ||
          (this.order.lines.length === 1 ? this.order.lines[0] : undefined)
        : undefined
      this.pending = {
        kind: 'breakfast_burrito',
        rawDishName: 'Breakfast Burrito',
        quantity: bQty,
        ...(replaceTarget ? { lineId: replaceTarget.lineId } : {}),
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

    // ─── FAST-PATH #5d (v1.5.0 + #751): Top 15 productos no-menú reales (dedup corto si ya se dijo en el turno previo) ───
    if (!this.pending && !looksMultiItemTurn) {
      const isDeclineOrDone =
        /\b(?:never\s*mind|no\s+thanks|no\s+gracias|mejor\s+no|forget\s+it|olv[ií]dalo)\b/i.test(customerText) ||
        DONE_PHRASE_RE.test(customerText)
      const isBareSingleWordAtCloseCond =
        lastAskedForCloseCondiments &&
        norm.split(/\s+/).filter(Boolean).length === 1 &&
        !/\b(?:quiero|dame|tienen|want|have|get|give)\b/i.test(customerText)
      const hasSaladDishInCart = this.order.lines.some((l) => /\b(?:plato|plate|torta|huevo|breakfast)\b/i.test(l.name))
      const unavailReply =
        isDeclineOrDone || isBareSingleWordAtCloseCond
          ? null
          : matchUnavailableNonMenuFast(customerText, this.lang, this.menu, { hasSaladDishInCart })
      if (unavailReply) {
        const prevKoreText = [...this.history].reverse().find((h) => h.role === 'kore')?.text || ''
        const isRepeatedIcedTeaRefusal =
          /regular\s+iced\s+tea|iced\s+tea\s+regular/i.test(unavailReply) &&
          /regular\s+iced\s+tea|iced\s+tea\s+regular/i.test(prevKoreText)
        const finalUnavail = isRepeatedIcedTeaRefusal
          ? this.lang === 'en'
            ? 'Just regular Iced Tea — anything else?'
            : 'Solo Iced Tea regular. ¿Algo más?'
          : unavailReply
        toolsExecuted.push('fast:unavailable_non_menu')
        return this.finishTurn(finalUnavail, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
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

    // ─── FAST-PATH #5e (v1.6.18, #3cc5bbc9 / #634fcd2c): "tacos de cabeza, una sola tortilla" / "con una tortilla" = 1 tortilla por taco (sin cobrar Tortilla de Maiz $1.59) ───
    const singleTortillaCueRe = /,?\s*(?:con\s+una(?:\s+sola)?\s+tortilla|una\s+sola\s+tortilla|1\s+sola\s+tortilla|solo\s+una\s+tortilla|with\s+(?:one|a\s+single)\s+tortilla|single\s+tortilla(?:\s+only)?|one\s+tortilla\s+only)\b/i
    if (
      !this.pending &&
      !looksMultiItemTurn &&
      /\btacos?\b/i.test(customerText) &&
      singleTortillaCueRe.test(customerText) &&
      !/\b(?:orden\s+de|paquete|docena|pack|dozen)\b/i.test(customerText)
    ) {
      const strippedText = customerText.replace(singleTortillaCueRe, ' ').replace(/\s+,/g, ',').replace(/\s+/g, ' ').trim()
      const strippedNorm = normalizeKoreText(strippedText)
      const singleFast = this.tryFastPathSingleItem(strippedText, strippedNorm, toolsExecuted, autoResolvedRegularPrefix)
      if (singleFast && this.order.lines.length > 0) {
        const lastIdx = this.order.lines.length - 1
        const lastLine = this.order.lines[lastIdx]
        if (/\btaco\b/i.test(lastLine.name)) {
          const nextNotes = appendNoteUnique(lastLine.notes, 'Una sola tortilla (sencilla)')
          const updatedLines = [...this.order.lines]
          updatedLines[lastIdx] = { ...lastLine, notes: nextNotes }
          this.order = { ...this.order, lines: updatedLines }
          toolsExecuted.push('note:single_tortilla_no_extra_sku')
          const reply =
            this.lang === 'en'
              ? `Got it, ${lastLine.quantity} ${lastLine.name.toLowerCase()}, single tortilla. ${this.nextTailPrompt()}`
              : `Muy bien, ${lastLine.quantity} ${lastLine.quantity === 1 ? 'taco' : 'tacos'} ${lastLine.name.replace(/^Taco\s+/i, 'de ').toLowerCase()}, con una sola tortilla. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
    }

    // ─── FAST-PATH #5f (v1.6.20, #537b7a48): carnes mixtas en Taco Plate ("dos de asada y uno de pollo" -> 3 tacos exactos) ───
    const priorKoreForPlate = [...this.history].reverse().find((h) => h.role === 'kore')?.text || ''
    const isTacoPlateMeatCtx =
      (this.pending?.kind === 'meat' && /\btaco\s*plate\b/i.test(this.pending.rawDishName || '')) ||
      (!this.pending && /\btaco\s*plate\b/i.test(priorKoreForPlate))
    if (isTacoPlateMeatCtx) {
      const parseMixedTacoPlateMods = (text: string): string[] | null => {
        const numWords: Record<string, number> = { un: 1, una: 1, uno: 1, one: 1, dos: 2, two: 2, tres: 3, three: 3 }
        // v1.8.1 (Fix 151946 "Dos de cabeza, uno pastor."): `normalizeKoreText` elimina comas, así que no exigir coma ni "y" antes del 2.º grupo!
        const meatRe = /\b(\d+|un[ao]?|dos|tres|one|two|three)\s+(?:tacos?\s+)?(?:de\s+|al\s+|of\s+)?(carne\s+asada|asada|steak|al\s+pastor|pastor|adobada|pollo|chicken|cabeza|lengua|tongue|buche|chorizo|carnitas)\b/gi
        const counts = new Map<string, number>()
        let total = 0
        let m: RegExpExecArray | null
        const clean = normalizeKoreText(text)
        while ((m = meatRe.exec(clean)) !== null) {
          const q = numWords[m[1]] ?? Number.parseInt(m[1], 10)
          const label = CANONICAL_MEAT_LABEL[normalizeKoreText(m[2])]
          if (!label || !Number.isFinite(q) || q < 1 || q > 3) return null
          counts.set(label, (counts.get(label) || 0) + q)
          total += q
        }
        if (total !== 3 || counts.size < 2) return null
        return [...counts.entries()].map(([lbl, q]) => `${q}x Taco ${lbl}`)
      }
      const mixedMods = parseMixedTacoPlateMods(customerText)
      if (mixedMods) {
        const qtyPlate = this.pending?.kind === 'meat' ? this.pending.quantity || 1 : 1
        const out = applyKoreTool(
          this.order,
          this.menu,
          'add_item',
          { item_name: 'Taco Plate', quantity: qtyPlate, modifiers: mixedMods, notes: this.pending?.notes || '' },
          this.buildToolOpts(`Taco Plate ${customerText}`)
        )
        if (out.result.ok) {
          this.order = out.state
          this.pending = null
          toolsExecuted.push(`add_item:mixed_taco_plate(${mixedMods.join(',')})`)
          const addedLine = this.order.lines[this.order.lines.length - 1]
          const spoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: addedLine ? [addedLine] : [] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const reply = `${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
    }

    // ─── FAST-PATH #5g (v1.6.21, #547): cortesías de agua/hielo/botellita en Drive-Thru ($0.00, distintas a Bottled Water $1.19 USD!) ───
    if (!this.pending && !looksMultiItemTurn && !CUSTOMER_QUESTION_RE.test(customerText) && !/\b(?:remove|take\s+off|no\s+bottled|quit(?:a|ar|e)|sin)\b/i.test(customerText)) {
      const isCourtesyBottle = /\b(?:(?:complimentary|free|courtesy)\s+(?:small\s+|mini\s+)?(?:water\s+bottle|bottled\s+water|botellita(?:\s+de\s+agua)?)|(?:botellita|botella|bottle)s?\s+(?:de\s+)?(?:agua|water)\s+(?:de\s+cortes[ií]a|gratis|free|complimentary)|botellitas?\s+(?:de\s+)?agua)\b/i.test(customerText)
      const isIceAndWaterCup = /\b(?:(?:cup|vaso|vasito)s?\s+(?:of|with|de|con)\s+(?:ice\s+water|water\s+and\s+ice|ice\s+and\s+water|agua\s+con\s+hielo|hielo\s+y\s+agua|agua\s+y\s+hielo))\b/i.test(customerText)
      const isWaterCup = /\b(?:(?:cup|vaso|vasito)s?\s+(?:of|de)\s+(?:water|agua)|water\s+cups?|agua\s+de\s+cortes[ií]a|fountain\s+cup|foam\s+cup|complimentary\s+(?:fountain\s+|foam\s+)?cup)\b/i.test(customerText)
      const isIceCup = /\b(?:(?:cup|vaso|vasito)s?\s+(?:of|with|de|con)\s+(?:ice|hielo)|ice\s+cups?)\b/i.test(customerText)
      if (isCourtesyBottle || isIceAndWaterCup || isWaterCup || isIceCup) {
        const wQty = extractExplicitQuantityNearDish(customerText)
        const targetItem = isCourtesyBottle
          ? 'Courtesy Water Bottle (Cortesía)'
          : isIceCup && !isIceAndWaterCup
            ? 'Ice Cup (Cortesía)'
            : 'Water Cup (Cortesía)'
        const wNotes = isIceAndWaterCup ? 'Con hielo y agua' : ''
        const out = applyKoreTool(
          this.order,
          this.menu,
          'add_item',
          { item_name: targetItem, quantity: wQty, ...(wNotes ? { notes: wNotes } : {}) },
          this.buildToolOpts(customerText)
        )
        if (out.result.ok) {
          this.order = out.state
          toolsExecuted.push(`add_item:courtesy_water(${wQty}x ${targetItem})`)
          const spoken = isCourtesyBottle
            ? this.lang === 'en'
              ? `${wQty} complimentary ${wQty === 1 ? 'water bottle' : 'water bottles'}`
              : `${wQty} ${wQty === 1 ? 'botellita de agua de cortesía' : 'botellitas de agua de cortesía'}`
            : isIceAndWaterCup
              ? this.lang === 'en'
                ? `${wQty} ${wQty === 1 ? 'cup' : 'cups'} of ice water`
                : `${wQty} ${wQty === 1 ? 'vaso' : 'vasos'} de agua con hielo`
              : isIceCup
                ? this.lang === 'en'
                  ? `${wQty} ${wQty === 1 ? 'cup' : 'cups'} of ice`
                  : `${wQty} ${wQty === 1 ? 'vaso' : 'vasos'} con hielo`
                : this.lang === 'en'
                  ? `${wQty} ${wQty === 1 ? 'cup' : 'cups'} of water`
                  : `${wQty} ${wQty === 1 ? 'vaso' : 'vasos'} de agua`
          const reply = `${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
    }

    // ─── FAST-PATH #5h (v1.6.38 #213): "una quesadilla regular" / "a regular quesadilla" sin carne -> Quesadilla Queso ($5.49) sin heredar carne previa ───
    if (
      !this.pending &&
      !looksMultiItemTurn &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      extractCanonicalMeats(customerText).length === 0 &&
      !/\b(?:mism[ao]|igual(?:es)?|same|change|c[aá]mbi\w*|instead|en\s+vez|remove|quit(?:a|ar|e)|cancel)\b/i.test(customerText) &&
      /^(?:(?:y|and|also|tambi[eé]n|quiero|quisiera|dame|deme|me\s+da[sn]?|can\s+i\s+(?:get|have)|let\s+me\s+get|i(?:'ll|'d)\s+(?:take|have|like)|i\s+want|give\s+me)\s*,?\s*)*(?:(\d+|un|una|uno|a|an|one|dos|two|tres|three|cuatro|four)\s+)?(?:(regular(?:es)?|plain|normal(?:es)?|sencill[oa]s?)\s+quesadillas?|quesadillas?\s+(regular(?:es)?|plain|normal(?:es)?|sencill[oa]s?))(?:\s*,?\s*(?:por\s+favor|please|gracias|thanks))*[.!?]*$/i.test(
        customerText.trim()
      )
    ) {
      const qQty = extractExplicitQuantityNearDish(customerText, 'Quesadilla')
      const out = applyKoreTool(
        this.order,
        this.menu,
        'add_item',
        { item_name: 'Quesadilla Queso', quantity: qQty },
        this.buildToolOpts('Quesadilla Queso regular')
      )
      if (out.result.ok) {
        this.order = out.state
        toolsExecuted.push(`add_item:plain_regular_quesadilla(${qQty}x Quesadilla Queso)`)
        const addedLine = this.order.lines[this.order.lines.length - 1]
        const spoken = formatKoreSpokenOrderReadback(
          { ...this.order, lines: addedLine ? [addedLine] : [] },
          { lang: this.lang, includeTotal: false }
        ).itemsReadback
        const reply = `${this.nextAck(this.lang)}, ${spoken}. ${this.nextTailPrompt()}`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }

    // ─── FAST-PATH #6: 1-Ítem Simple Determinista (0–2 ms — tacos, tortas, burritos sin carne, solo queso, bebidas, super/regular) ───
    // v1.6.50: no interceptar la respuesta a "¿qué desea cambiar / en su lugar?" cuando el carrito tiene ítems (cede a switch_followup_rescue / reemplazo).
    const prevKoreBeforeFastSingle = [...this.history].reverse().find((h) => h.role === 'kore')?.text || ''
    const awaitingSwitchOrReplaceReply =
      this.order.lines.length > 0 &&
      /(?:what\s+did\s+you\s+(?:actually\s+)?want(?:\s+instead)?|what\s+would\s+you\s+like\s+(?:instead|to\s+(?:switch|change)\s+(?:it|that|your\s+drink)\s+to)|qu[eé]\s+(?:era\s+lo\s+que|le\s+gustar[ií]a|le\s+pongo)\s+en\s+su\s+lugar|por\s+qu[eé]\s+(?:bebida|la|lo)\s+(?:desea|quiere)\s+cambiar|a\s+qu[eé]\s+(?:bebida|la|lo)\s+cambiamos)\s*\?$/i.test(
        prevKoreBeforeFastSingle.trim()
      )
    // v1.6.57 (a596feb6): proteger contra duplicar ítems ya en carrito durante recaps o ecos post-remove_item
    if (!this.pending && this.order.lines.length > 0 && !CUSTOMER_QUESTION_RE.test(customerText) && !awaitingSwitchOrReplaceReply) {
      const hasAnyRemoveOrEditCue =
        /\b(?:no|sin|without|quit[ae]|remov|remove|borr|cancel|cambi|change|switch|haz|make|en\s+vez|instead|solamente|solo|only|just)\b/i.test(
          norm
        )
      const hasQtyWordOrDigit =
        /\b(?:\d+|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten|pair|couple|par|half|mitad)\b/i.test(
          norm
        )
      const hasOrderVerb =
        /\b(?:dame|deme|quiero|quisiera|ponme|ponga|agrega|agr[eé]game|necesito|give\s+me|can\s+i|could\s+i|i\s+want|i'll\s+have|i'd\s+like|let\s+me\s+get|add)\b/i.test(
          customerText
        )
      const matchCartLineByMention = (segNorm: string): KoreOrderState['lines'][number] | null => {
        const cleanedSeg = segNorm
          .replace(/^(?:(?:s[ií]|yes|yeah|aja|okay|ok)\s+)+/i, '')
          .replace(/^(?:es[ea]|esos|esas|el|la|los|las|those|these|that|the)\s+/i, '')
          .replace(/\s+(?:y|and)\s*$/i, '')
          .trim()
        if (cleanedSeg.length < 4) return null
        const segWords = cleanedSeg
          .split(/\s+/)
          .filter((w) => w.length >= 3 && !/^(?:con|with|del|las|los|una|uno|para|por|the|and)$/.test(w))
        if (segWords.length === 0) return null
        let best: KoreOrderState['lines'][number] | null = null
        let bestScore = 0
        for (const l of this.order.lines) {
          const ln = normalizeKoreText(l.name)
          const matchesAll = segWords.every((w) => ln.includes(w) || ln.includes(w.replace(/s$/, '')))
          if (matchesAll && segWords.length > bestScore) {
            best = l
            bestScore = segWords.length
          }
        }
        return best
      }
      const startsDemonstrativeRecap =
        /^(?:(?:s[ií]|si|yes|yeah|eh|uh)\s*[,!.?]*\s*)*(?:es[ea]|esos|esas|el|la|los|las|those|these|that)\b/i.test(
          customerText.trim()
        )
      const isTrailingConnectorRecap = /\b(?:y|and)\s*[.,!?…]*$/i.test(customerText.trim())
      if (
        !ADDITIVE_QTY_CUE_RE.test(customerText) &&
        !hasAnyRemoveOrEditCue &&
        !hasOrderVerb &&
        (startsDemonstrativeRecap || isTrailingConnectorRecap)
      ) {
        const rawSegments = customerText
          .replace(/\b(?:y|and)\s*[.,!?…]*$/i, '')
          .split(/\s*(?:,|;|\by\b|\band\b)\s*/i)
          .map((s) => normalizeKoreText(s))
          .filter(Boolean)
        const matchedLines = rawSegments.map((s) => matchCartLineByMention(s))
        if (rawSegments.length >= 2 && matchedLines.every(Boolean)) {
          this.lastRecapReadbackAtMs = Date.now()
          const rb = formatKoreSpokenOrderReadback(this.order, { lang: this.lang, includeTotal: false })
          toolsExecuted.push('guard:recap_already_in_cart')
          const reply =
            this.lang === 'en'
              ? `Yes, I have ${rb.itemsReadback}. Would you like to add anything else, or is that everything?`
              : `Sí, ya tengo anotado: ${rb.itemsReadback}. ¿Desea agregar algo más o sería todo?`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
      const nowRecapMs = Date.now()
      const withinPostRemoveEchoWindow =
        this.lastRemovedItemAtMs > 0 && nowRecapMs - this.lastRemovedItemAtMs <= 8_000
      const withinPostRecapEchoWindow =
        this.lastRecapReadbackAtMs > 0 && nowRecapMs - this.lastRecapReadbackAtMs <= 25_000
      const startsYesEcho = /^(?:s[ií]|si|yes|yeah|aj[aá]|aja)\b/i.test(customerText.trim())
      if (
        !ADDITIVE_QTY_CUE_RE.test(customerText) &&
        !hasAnyRemoveOrEditCue &&
        !hasQtyWordOrDigit &&
        !hasOrderVerb &&
        !looksMultiItemTurn &&
        (withinPostRemoveEchoWindow || (withinPostRecapEchoWindow && startsYesEcho))
      ) {
        const echoedLine = matchCartLineByMention(norm)
        if (echoedLine) {
          toolsExecuted.push(`guard:confirm_possible_dup_recap(${echoedLine.name})`)
          const spokenOne = formatKoreSpokenOrderReadback(
            { ...this.order, lines: [echoedLine] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const reply =
            this.lang === 'en'
              ? `I already have ${spokenOne} on your order — would you like another one, or is that everything?`
              : `Ya tengo ${spokenOne} en su orden — ¿desea agregar otro igual o sería todo?`
          return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
        }
      }
    }

    if (!this.pending && !looksMultiItemTurn && !awaitingSwitchOrReplaceReply) {
      const mixedDrinkFast = tryMixedDrinkFastImpl(this.getFastPathsCtx(), customerText, norm, toolsExecuted)
      if (mixedDrinkFast) {
        return this.finishTurn(mixedDrinkFast.reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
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

    // ─── CEREBRO LLM ESTRUCTURADO MULTIMODAL (v1.8.0: reutiliza precomputedHeliumOutcome con 0 llamadas extra si ya escuchó el WAV) ───
    const llmResult = await this.runStructuredLlmBrain(
      customerText,
      askedTotal,
      toolsExecuted,
      autoResolvedRegularPrefix,
      autoResolvedRegularName,
      precomputedHeliumOutcome
    )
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
    return computeProjectedTotalWithExtraItemImpl(this.getFastPathsCtx(), item, quantity)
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
    return tryAnswerTotalOrPendingPriceFastImpl(this.getFastPathsCtx(), customerText, norm, askedTotal, toolsExecuted)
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
    return tryResolvePendingFastImpl(this.getPendingResolverCtx(), customerText, norm, toolsExecuted, askedTotal)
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
    autoResolvedRegularPrefix = ''
  ): { reply: string; clipKey?: string } | null {
    return tryFastPathSingleItemImpl(this.getFastPathsCtx(), customerText, norm, toolsExecuted, autoResolvedRegularPrefix)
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
  /**
   * v1.6.58 (4fcae733): Si ya existe un `pending.kind === 'tier'` para la misma familia y carne (ej. `4x Mulita Asada`
   * mientras el cliente hace una pregunta lateral `"¿Me da lechuga aparte?"` o agrega `"no arroz"`), conserva su
   * `quantity` (>1), `modifiers` y `notes` aunque el LLM omita `quantity` en `add_item` o `parsed.clarify`.
   */
  private mergeMatchingPendingTier(
    prior: PendingClarification | null,
    rawItem: string,
    rawQtyArg: number,
    rescuedQty: number,
    turnMods: string[],
    turnNotes: string,
    customerText: string
  ): { quantity: number; modifiers: string[]; notes: string; tierAskCount: number } {
    if (!prior || prior.kind !== 'tier') {
      return { quantity: rescuedQty, modifiers: turnMods, notes: turnNotes, tierAskCount: 1 }
    }
    const priorFam = getTierFamily(prior.rawDishName)
    const nextFam = getTierFamily(rawItem)
    const priorMeats = extractCanonicalMeats(prior.rawDishName)
    const nextMeats = extractCanonicalMeats(rawItem)
    const sameMeat =
      nextMeats.length === 0 ||
      priorMeats.length === 0 ||
      nextMeats.every((m) => priorMeats.includes(m))
    if (!priorFam || priorFam !== nextFam || !sameMeat) {
      return { quantity: rescuedQty, modifiers: turnMods, notes: turnNotes, tierAskCount: 1 }
    }
    const explicitSingleInTurn =
      /\b(?:solo\s+un[ao]?|solamente\s+un[ao]?|nom[aá]s\s+un[ao]?|just\s+one|only\s+one|make\s+it\s+one)\b/i.test(
        customerText
      )
    const quantity =
      rawQtyArg > 1
        ? rawQtyArg
        : rescuedQty > 1
          ? rescuedQty
          : explicitSingleInTurn
            ? 1
            : Math.max(1, prior.quantity || 1)
    return {
      quantity,
      modifiers: mergeModifiersUnique(prior.modifiers || [], turnMods),
      notes: appendNoteUnique(prior.notes || '', turnNotes),
      tierAskCount: (prior.tierAskCount ?? 1) + 1,
    }
  }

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

      case 'line_not_found':
        this.pending = null
        return this.lang === 'en'
          ? 'That item is already off your order. Anything else?'
          : 'Ese artículo ya no está en su orden. ¿Algo más?'

      case 'empty_order':
      case 'order_empty':
        this.pending = null
        return this.lang === 'en'
          ? "Sorry, I don't have any items on your order yet — what would you like to order?"
          : 'Disculpe, aún no tengo platillos anotados — ¿qué le gustaría ordenar?'

      case 'clarify_regular_or_super':
      case 'clarify_tier': {
        // Candado Opción 2: JAMÁS preguntar Regular o Super en platillos sin carne o sin contraparte Super (o si autoDefaultRegular=true)
        if (this.autoDefaultRegular || this.isMeatlessMenuItem(rawItem) || !this.itemHasSuperCounterpart(rawItem)) {
          this.pending = null
          return this.lang === 'en'
            ? 'Could you confirm which exact item you would like?'
            : '¿Me podría confirmar qué platillo exacto le gustaría?'
        }
        const mergedTier = this.mergeMatchingPendingTier(
          this.pending,
          rawItem,
          rawQtyArg,
          rescuedPendingQty,
          rescuedPendingMods,
          typeof args.notes === 'string' ? args.notes : '',
          customerText
        )
        this.pending = {
          kind: 'tier',
          rawDishName: rawItem,
          quantity: mergedTier.quantity,
          modifiers: mergedTier.modifiers,
          notes: mergedTier.notes,
          tierAskCount: mergedTier.tierAskCount,
          askedAtMs: Date.now(),
        }
        return formatRegularOrSuperQuestion(rawItem, mergedTier.quantity, this.lang)
      }

      case 'clarify_drink_size': {
        const cleanDrinkName = stripDrinkSizeWords(rawItem)
        const drinkQty = Number(args.quantity ?? 1)
        this.pending = {
          kind: 'drink_size',
          rawDishName: cleanDrinkName,
          quantity: drinkQty,
          modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
          notes: typeof args.notes === 'string' ? args.notes : '',
          askedAtMs: Date.now(),
        }
        const askedSmall = /\b(?:peque[ñn][ao]s?|chic[ao]s?|small|sm)\b/i.test(customerText)
        return formatDrinkSizeQuestion(cleanDrinkName, drinkQty, this.lang, askedSmall)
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
        if (
          msgLower.includes('salsa') &&
          !/\b(?:sin|no|without|ninguna|none)\s+(?:la\s+|any\s+)?salsas?\b/i.test(customerText) &&
          !/\b(?:sin|no|without)\s+salsa\b/i.test(msgLower)
        ) {
          this.pending = {
            kind: 'salsa_color',
            rawDishName: rawItem || 'Orden',
            quantity: 1,
            askedAtMs: Date.now(),
          }
          return this.lang === 'en' ? 'Green or red salsa?' : '¿Salsa verde o salsa roja?'
        }
        if (msgLower.includes('huevos modifiers')) {
          this.pending = {
            kind: 'egg_style',
            rawDishName: rawItem || 'Huevos Rancheros',
            quantity: Number(args.quantity ?? 1),
            modifiers: rescuedPendingMods,
            notes: typeof args.notes === 'string' ? args.notes : '',
            askedAtMs: Date.now(),
          }
          return this.lang === 'en'
            ? 'How would you like your eggs: scrambled, over easy, medium well, well done, or no yolk?'
            : '¿Cómo prefiere sus huevos: revueltos, over easy, término medio, bien cocidos o sin yema?'
        }
        if (msgLower.includes('tortilla') || msgLower.includes('corn') || msgLower.includes('flour')) {
          const tortillaReply = this.resolveTortillaErrorReply(rawItem, args, customerText)
          if (tortillaReply) return tortillaReply
        }
        if (msgLower.includes('taco plate') || msgLower.includes('3 tacos')) {
          this.pending = {
            kind: 'meat',
            rawDishName: 'Taco Plate',
            quantity: Number(args.quantity ?? 1),
            modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
            notes: typeof args.notes === 'string' ? args.notes : '',
            askedAtMs: Date.now(),
          }
          return this.lang === 'en'
            ? 'The Taco Plate includes 3 tacos with rice and beans. Should all 3 be the same meat, or mixed?'
            : 'El Taco Plate incluye 3 tacos con arroz y frijoles. ¿Los 3 de la misma carne o combinados?'
        }
        // v1.7.3 (0a5d905d): jamás caer al fallback genérico "Sure, which meat would you like?" con rawDishName=''
        // cuando confirm_order falló por incomplete_order_items sobre un carrito cuyos tacos ya tienen carne!
        if (this.order.lines.length > 0 && !rawItem) {
          return this.lang === 'en'
            ? "Sorry, I didn't catch that. Would you like to add anything else, or is that everything?"
            : 'Disculpe, no alcancé a entenderle. ¿Desea agregar algo más o sería todo?'
        }
        return this.lang === 'en'
          ? 'Could you clarify what else you would like to add to your order?'
          : '¿Me podría aclarar qué más le gustaría agregar a su orden?'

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
      case 'clarify_tortilla': {
        const tortillaReply = this.resolveTortillaErrorReply(rawItem, args, customerText)
        if (tortillaReply) return tortillaReply
        break
      }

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
      const oneMeatMatch = /selected 1 meat \(([^)]+)\)/i.exec(errMessage || '')
      if (oneMeatMatch) {
        const chosen = oneMeatMatch[1].trim()
        return this.lang === 'en'
          ? `The Taco Plate includes 3 tacos with rice and beans. All 3 ${chosen}, or mix the other 2?`
          : `El Taco Plate incluye 3 tacos con arroz y frijoles. ¿Los 3 de ${chosen} o los combina?`
      }
      return this.lang === 'en'
        ? 'The Taco Plate includes 3 tacos with rice and beans. Which meats would you like for your 3 tacos?'
        : 'El Taco Plate incluye 3 tacos con arroz y frijoles. ¿De qué carne le gustaría sus 3 tacos?'
    }
    if (
      code !== 'invalid_modifiers' &&
      lowMsg.includes('salsa') &&
      !/\b(?:sin|no|without|ninguna|none)\s+(?:la\s+|any\s+)?salsas?\b/i.test(customerText) &&
      !/\b(?:sin|no|without)\s+salsa\b|is\s+not\s+on\s+line/i.test(lowMsg)
    ) {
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
      if (!this.autoDefaultRegular && !this.isMeatlessMenuItem(rawItem) && this.itemHasSuperCounterpart(rawItem)) {
        const mergedFallbackTier = this.mergeMatchingPendingTier(
          this.pending,
          rawItem,
          rawQtyArg,
          rescuedPendingQty,
          rescuedPendingMods,
          typeof args.notes === 'string' ? args.notes : '',
          customerText
        )
        this.pending = {
          kind: 'tier',
          rawDishName: rawItem,
          quantity: mergedFallbackTier.quantity,
          modifiers: mergedFallbackTier.modifiers,
          notes: mergedFallbackTier.notes,
          tierAskCount: mergedFallbackTier.tierAskCount,
          askedAtMs: Date.now(),
        }
        return formatRegularOrSuperQuestion(rawItem, mergedFallbackTier.quantity, this.lang)
      }
    }
    if (
      (lowMsg.includes('mediana') || lowMsg.includes('medium') || lowMsg.includes('size')) &&
      ANY_DRINK_LINE_RE.test(rawItem) &&
      !/\b(?:burrito|taco|quesadilla|mulita|torta|sope|nacho|plate|plato)\b/i.test(rawItem)
    ) {
      const cleanDrinkName = stripDrinkSizeWords(rawItem)
      const drinkQty = Number(args.quantity ?? 1)
      this.pending = {
        kind: 'drink_size',
        rawDishName: cleanDrinkName,
        quantity: drinkQty,
        modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
        notes: typeof args.notes === 'string' ? args.notes : '',
        askedAtMs: Date.now(),
      }
      return formatDrinkSizeQuestion(cleanDrinkName, drinkQty, this.lang)
    }
    if (lowMsg.includes('huevos modifiers')) {
      this.pending = {
        kind: 'egg_style',
        rawDishName: rawItem || 'Huevos Rancheros',
        quantity: Number(args.quantity ?? 1),
        modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
        notes: typeof args.notes === 'string' ? args.notes : '',
        askedAtMs: Date.now(),
      }
      return this.lang === 'en'
        ? 'How would you like your eggs: scrambled, over easy, medium well, well done, or no yolk?'
        : '¿Cómo prefiere sus huevos: revueltos, over easy, término medio, bien cocidos o sin yema?'
    }
    if (lowMsg.includes('tortilla') || lowMsg.includes('flour') || lowMsg.includes('harina')) {
      const tortillaReply = this.resolveTortillaErrorReply(rawItem, args, customerText, errMessage)
      if (tortillaReply) return tortillaReply
    }
    const lowMsgNoHalfMeat = lowMsg.replace(/half\s+meat(?:\s*\(50\/50\))?/gi, ' ')
    if (lowMsgNoHalfMeat.includes('meat') || lowMsgNoHalfMeat.includes('carne')) {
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

    const targetDrinkName =
      rawItem ||
      (typeof args.line_id === 'string'
        ? this.order.lines.find((l) => l.lineId === args.line_id)?.name || ''
        : '')
    if (/\b(?:coffee|caf[eé](?:\s+de\s+olla)?)\b/i.test(targetDrinkName)) {
      const isOllaTgt = /\bolla\b/i.test(targetDrinkName)
      return isOllaTgt
        ? this.lang === 'en'
          ? 'Would you like your Café de Olla as is, or with creamer?'
          : '¿Lo quiere así solo o con crema?'
        : this.lang === 'en'
          ? 'Would you like it black, or with creamer and sugar?'
          : '¿Lo quiere negro o con crema y azúcar?'
    }
    if (targetDrinkName && ANY_DRINK_LINE_RE.test(targetDrinkName)) {
      return this.lang === 'en'
        ? 'Could you clarify the size or flavor for that drink?'
        : '¿Me podría aclarar el tamaño o sabor de esa bebida?'
    }
    return this.lang === 'en'
      ? 'Could you clarify which exact item or meat you would like for that?'
      : '¿Me podría aclarar exactamente de qué carne o qué platillo le gustaría?'
  }

  private async invokeMultimodalBrainLlm(
    customerText: string,
    hideUnverifiedPreliminaryText: boolean
  ): Promise<{ parsed: LlmBrainJson; lastErrMsg: string }> {
    const turnWavB64 =
      this.currentTurnPcm16 && this.currentTurnPcm16.length >= 2_560
        ? wrapPcm16MonoToWav(normalizeRescueSpanPcm16(this.currentTurnPcm16).pcm, 16_000).toString('base64')
        : null
    const pureAudioMode = Boolean(turnWavB64 && hideUnverifiedPreliminaryText)

    const showSubOrderTags = this.expectedSubOrders >= 2 || this.order.lines.some((l) => (l.subOrder ?? 1) >= 2)
    const cartSummary =
      this.order.lines.length > 0
        ? this.order.lines
            .map(
              (l) =>
                `[${l.lineId}]${showSubOrderTags ? `[ORDEN ${getEffectiveLineSubOrder(l)}]` : ''} ${l.quantity}x ${l.name}${l.modifiers.length ? ` (${l.modifiers.map((m) => m.name).join(', ')})` : ''}${l.notes ? ` [${l.notes}]` : ''}`
            )
            .join('; ')
        : '(vacío)'

    const oosText = this.outOfStock.length
      ? `AGOTADOS HOY (86'd — PROHIBIDO AGREGAR): ${this.outOfStock.map((o) => `${o.labelEs} / ${o.labelEn}`).join(', ')}`
      : 'Todos los productos disponibles.'

    const historySource = pureAudioMode ? this.history.slice(0, -1) : this.history
    const recentTurns = historySource
      .slice(-8)
      .map((h) => `${h.role === 'customer' ? 'Cliente' : 'Kora'}: ${h.text}`)
      .join('\n')

    const pendingNote = this.pending
      ? `ACLARACIÓN PENDIENTE ACTIVA: El cliente YA pidió "${this.pending.rawDishName}" (cantidad: ${this.pending.quantity}${this.pending.meat ? `, carne: ${this.pending.meat}` : ''}${this.pending.partialSelectedMeats?.length ? `, carnes ya elegidas: ${this.pending.partialSelectedMeats.map((m) => `${m.qty}x ${m.meat}`).join(', ')}` : ''}${this.pending.modifiers?.length ? `, mods previos: ${this.pending.modifiers.join(', ')}` : ''}) y solo le faltaba aclarar "${this.pending.kind}". Si el cliente responde ahora a esa aclaración (ej. "Super, sin crema y con tortilla dorada" o "No super, regular, y una horchata grande"), USA EL PLATILLO Y CARNE YA PEDIDOS ("${this.pending.rawDishName}") sin volver a preguntar la carne, e incluye TODOS los modificadores en modifiers[] y cualquier producto adicional en actions[]! Si el cliente PIDE CAMBIAR el platillo pendiente por otro SIN decir carne (ej. "cambiar por una quesadilla"), actualiza clarify.kind="meat" y clarify.rawDishName con el NUEVO platillo!`
      : 'Sin aclaración pendiente.'

    const ptClock = getPacificTimeContext(this.getSessionNow())
    const ebtNote =
      this.store?.acceptsEbt === false
        ? 'Esta sucursal NO acepta EBT/CalFresh.'
        : 'EBT/CalFresh se acepta ÚNICAMENTE adentro en el mostrador del comedor (NO en la ventanilla del Drive-Thru).'

    const staticSystemPrompt = this.getOrBuildStaticSystemPrompt()

    const infoSnippet = pureAudioMode ? '' : this.buildStoreInfoAndHoursSnippet(customerText, ptClock)
    const kbSnippet = pureAudioMode ? '' : this.buildMatchedKnowledgeSnippet(customerText)
    const dynamicTurnPrompt = [
      `IDIOMA ACTUAL DEL CLIENTE: "${this.lang}" (${this.lang === 'en' ? 'INGLÉS' : 'ESPAÑOL'})${this.langLocked ? ' — BLOQUEADO, responde SIEMPRE en este idioma salvo que pida explícitamente cambiar.' : ''}`,
      `HORA ACTUAL EN CALIFORNIA: ${ptClock.localTimeLabel}. DESAYUNOS: ${ptClock.breakfastOpen ? 'DISPONIBLES (hasta las 2:00 PM PT)' : 'CERRADOS por hoy (solo hasta 2:00 PM PT; ofrece menú regular; Café/Champurrado todo el día)'}. ${ebtNote}`,
      `13. ${oosText}`,
      this.sessionMeatTierByFamily.size > 0
        ? `TIER CON CARNE YA DEFINIDO EN ESTE AUTO: ${Array.from(this.sessionMeatTierByFamily.entries()).map(([f, t]) => `${f}=${t}`).join(', ')}`
        : '',
      infoSnippet || '',
      kbSnippet ? `BASE DE CONOCIMIENTO RELEVANTE A ESTA PREGUNTA:\n${kbSnippet}` : '',
      showSubOrderTags ? `SUB-ÓRDENES ACTIVAS: tomando ORDEN ${this.activeSubOrder} de ${this.expectedSubOrders} (el sistema etiqueta line.subOrder automáticamente — NO pongas [Orden 1]/[Orden 2] en notes!).` : '',
      `CARRITO ACTUAL: ${cartSummary}`,
      pendingNote,
      pureAudioMode && this.currentTurnCoalescedPrefix
        ? `FRAGMENTO PREVIO DE ESTA MISMA FRASE (DICHOS ANTES DEL AUDIO ADJUNTO — COMBÍNALOS, NO LO DESCARTES): "${this.currentTurnCoalescedPrefix}"`
        : '',
      pureAudioMode && this.pending?.kind === 'meat'
        ? `ATENCIÓN FONÉTICA (CARNE PENDIENTE): Las 8 carnes oficiales son Asada (Carne Asada, en acento inglés suena "kahr-nee uh-sah-duh" / "more asada"), Pastor (Al Pastor), Pollo (Chicken), Cabeza, Lengua, Buche, Chorizo y Carnitas; distingue con cuidado las vocales reales del audio (ej. "-a-sa-da" vs "-pas-tor").`
        : '',
      `HISTORIAL PREVIO:\n${recentTurns || '(inicio de conversación)'}`,
      pureAudioMode
        ? `AUDIO REAL DEL CLIENTE ADJUNTO (ÚLTIMO TURNO EN VIVO — FUENTE DE VERDAD ÚNICA): Escucha directamente el clip de audio WAV adjunto del cliente en el Drive-Thru con todo el contexto humano (tono, intención, autocorrecciones y respuesta a la última pregunta de Kora). Primero escribe en heard_customer_text las palabras exactas que dice el cliente en este audio (o "[NO_SPEECH]" si solo hay motor/viento sin voz humana, o "[UNINTELLIGIBLE]" si es totalmente ininteligible), detecta lang ("es" o "en"), y enseguida genera actions[] y reply obedeciendo 100% a lo que escuchaste en el audio.`
        : turnWavB64
          ? `AUDIO REAL DEL CLIENTE ADJUNTO + TRANSCRIPCIÓN VERIFICADA:\n${customerText}`
          : `ÚLTIMO TURNO DEL CLIENTE (escribe este mismo texto en heard_customer_text):\n${customerText}`,
    ]
      .filter((line) => line !== '')
      .join('\n')

    const serviceTierEnv = (process.env.KORE_LLM_SERVICE_TIER || 'priority').trim().toLowerCase()
    const usePriorityTier = serviceTierEnv !== 'standard'
    const llmContents = turnWavB64
      ? [dynamicTurnPrompt, { inlineData: { mimeType: 'audio/wav', data: turnWavB64 } }]
      : dynamicTurnPrompt

    let parsed: LlmBrainJson = {}
    let lastErrMsg = ''
    let omitThinkingOnRetry = false
    for (let attempt = 0; attempt < 2; attempt++) {
      const activeBrainModel = attempt === 0 ? 'gemini-helium' : 'gemini-3.5-flash-lite'
      try {
        const response = await this.ai.models.generateContent({
          model: activeBrainModel,
          contents: llmContents,
          config: {
            systemInstruction: staticSystemPrompt,
            responseMimeType: 'application/json',
            responseSchema: LLM_BRAIN_RESPONSE_SCHEMA,
            temperature: 0.1,
            maxOutputTokens: 600,
            ...(!omitThinkingOnRetry ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } } : {}),
            ...(usePriorityTier && attempt === 0 ? { serviceTier: 'priority' as never } : {}),
            abortSignal: AbortSignal.timeout(attempt === 0 ? 6_800 : 5_200),
          },
        })
        const usage = (response as { usageMetadata?: { promptTokenCount?: number; cachedContentTokenCount?: number; thoughtsTokenCount?: number } }).usageMetadata
        if (usage) {
          this.params.onLog?.(
            `[Brain ${activeBrainModel}${turnWavB64 ? '+WAV' : ''}] LLM usage prompt=${usage.promptTokenCount ?? 0} cached=${usage.cachedContentTokenCount ?? 0} thoughts=${usage.thoughtsTokenCount ?? 0}${usePriorityTier ? ' tier=priority' : ''}`
          )
        }
        parsed = JSON.parse(response.text || '{}') as LlmBrainJson
        lastErrMsg = ''
        break
      } catch (e: unknown) {
        const err = e as { message?: string; name?: string; cause?: { code?: string; message?: string } }
        const causeDetail = err?.cause ? ` (${err.cause.code || err.cause.message || String(err.cause)})` : ''
        lastErrMsg = `${err?.name ? `${err.name}: ` : ''}${err?.message || String(e)}${causeDetail}`
        const isThinkingConfigUnsupported =
          !omitThinkingOnRetry &&
          /\b(?:thinking(?:Config|Level|_level|_config)?|MINIMAL)\b/i.test(lastErrMsg) &&
          /\b(?:400|INVALID_ARGUMENT|unsupported|not\s+supported|unknown)\b/i.test(lastErrMsg)
        if (isThinkingConfigUnsupported && attempt === 0) {
          omitThinkingOnRetry = true
          this.params.onLog?.(`[Brain] thinkingConfig rejected (${lastErrMsg}) -> retrying fallback without thinkingConfig`)
          continue
        }
        const isPermanentAuthError = /\b(?:401|403|API_KEY_INVALID|PERMISSION_DENIED)\b/i.test(lastErrMsg)
        if (!isPermanentAuthError && attempt === 0) {
          this.params.onLog?.(`[Brain] Attempt 1 (${activeBrainModel}) error: ${lastErrMsg} -> falling back to gemini-3.5-flash-lite`)
          continue
        }
        break
      }
    }
    return { parsed, lastErrMsg }
  }

  private async runStructuredLlmBrain(
    customerText: string,
    askedTotal: boolean,
    toolsExecuted: string[],
    autoResolvedRegularPrefix = '',
    autoResolvedRegularName = '',
    precomputedOutcome: { parsed: LlmBrainJson; lastErrMsg: string } | null = null
  ): Promise<{
    reply: string
    shouldClose: boolean
    closeReason?: 'order_confirmed' | 'customer_cancelled'
    clipKey?: string
    shouldHandoffToCashier?: boolean
    handoffReason?: string
  }> {
    const { parsed, lastErrMsg } =
      precomputedOutcome ?? (await this.invokeMultimodalBrainLlm(customerText, false))
    if (lastErrMsg) {
      this.params.onLog?.(`[Brain] LLM error/timeout: ${lastErrMsg}`)
      this.consecutiveFailureTurns += 1
      if (this.consecutiveFailureTurns >= 2) {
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
      const turnLooksSpanish =
        /[¿¡ñáéíóú]|\b(?:quiero|quieres|quisiera|me\s+da|me\s+das|dame|deme|ponme|por\s+favor|gracias|buenas|buenos|hola|frijol(?:es)?|cebolla|sin|con|pero|todo|eso|harina|ma[ií]z|un|una|dos|tres|cuatro|cinco|seis)\b/i.test(
          customerText
        ) &&
        !/\b(?:can\s+i|could\s+i|i\s+want|i'?d\s+like|give\s+me|let\s+me|please|thank\s+you|hello|hi|would\s+you)\b/i.test(
          customerText
        )
      if (!(this.lang === 'es' && parsed.lang === 'en' && turnLooksSpanish)) {
        this.lang = parsed.lang
      }
    }

    const opts = this.buildToolOpts(customerText)
    // Desenrollar add_items en add_item individuales para que 1 ítem con aclaración (ej. "1 jamaica") JAMÁS descarte los válidos ("5 horchatas medianas", #23!)
    const priorKoreReply = [...this.history].reverse().find((h) => h.role === 'kore')?.text || ''
    const awaitingClosingExtra = /(?:gusta\s+algo\s+extra|need\s+anything\s+extra|qu[eé]\s+extra\s+le\s+gustar[ií]a|what\s+extra\s+would\s+you\s+like|salsa\s+verde\s+o\s+roja|green\s+or\s+red\s+salsa)\s*\?$/i.test(priorKoreReply.trim())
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
    // v1.7.1 (A3 #879): Bloquear mutaciones accidentales del carrito cuando el cliente hizo una pregunta pura de ingredientes/receta/diferencia sin ningún verbo de orden o edición ("¿El regular trae crema?")
    const isPureRecipeOrDifferenceInquiry =
      !this.pending &&
      (/[?¿]/.test(customerText) || /^(?:does|do|is|are|what|which|qu[eé]\s+(?:lleva|trae|tiene|incluye)|cu[aá]l\s+es\s+la\s+diferencia)\b/i.test(customerText.trim())) &&
      /\b(?:trae[sn]?|lleva[sn]?|tiene[sn]?|viene[sn]?\s+con|incluye[sn]?|diferencia|difference|comes?\s+with|have|has|include[sd]?|what'?s\s+(?:in|on))\b/i.test(customerText) &&
      !/\b(?:dame|deme|ponme|p[oó]ngame|quiero|quisiera|me\s+(?:da|das|puede[sn]?\s+(?:dar|poner|cambiar|quitar|agregar)|regala[sn]?)|agrega\w*|c[aá]mbia\w*|cambiar|qu[ií]ta\w*|quitar|borra\w*|elimina\w*|haz(?:lo|la|me)?|mejor|en\s+vez|instead|switch|change|update|make\s+(?:it|that|mine)|add|remove|take\s+off|hold|(?:can|could|may)\s+(?:i|we|you)\s+(?:get|have|do|make|add|change)|let\s+me\s+(?:get|have)|give\s+me|i(?:'ll|'d|\s+want|\s+need))\b/i.test(
        customerText
      )
    if (isPureRecipeOrDifferenceInquiry && flatActions.some((a) => a.tool === 'add_item' || a.tool === 'update_item' || a.tool === 'remove_item' || a.tool === 'cancel_order')) {
      for (let i = flatActions.length - 1; i >= 0; i--) {
        if (flatActions[i].tool === 'add_item' || flatActions[i].tool === 'update_item' || flatActions[i].tool === 'remove_item' || flatActions[i].tool === 'cancel_order') {
          flatActions.splice(i, 1)
        }
      }
      toolsExecuted.push('guard:blocked_cart_mutation_on_pure_question')
    }
    // v1.7.5 (Fix #9a — 145517 "Voy a agarrar una orden de super nachos de asada y de pollo."):
    // Cuando el cliente pide explícitamente UN solo platillo ("una orden de super nachos...", "una quesadilla...", "un burrito...")
    // con dos carnes ("de asada y de pollo") sin cuantificador dual/plural y el LLM emite 2 add_item separados de qty=1,
    // fusionarlos determinísticamente en 1 solo platillo mixto con Half <Carne2>.
    if (
      flatActions.length === 2 &&
      flatActions[0].tool === 'add_item' &&
      flatActions[1].tool === 'add_item'
    ) {
      const a0 = (flatActions[0].args || {}) as Record<string, unknown>
      const a1 = (flatActions[1].args || {}) as Record<string, unknown>
      const q0 = Number(a0.quantity ?? 1) || 1
      const q1 = Number(a1.quantity ?? 1) || 1
      const n0 = String(a0.item_name || '').trim()
      const n1 = String(a1.item_name || '').trim()
      const detectMixableFamily = (nm: string): string | null => {
        const low = normalizeKoreText(nm)
        if (/\bnachos?\b/.test(low)) return 'nachos'
        if (/^super\s+quesadilla\b/.test(low)) return 'super_quesadilla'
        if (/^quesadilla\b/.test(low)) return 'quesadilla'
        if (/^super\s+burrito\b/.test(low)) return 'super_burrito'
        if (/^burrito\b/.test(low)) return 'burrito'
        if (/^super\s+mulita\b/.test(low)) return 'super_mulita'
        if (/^mulita\b/.test(low)) return 'mulita'
        if (/^torta\b/.test(low) && !/\bcubana\b/.test(low)) return 'torta'
        if (/^sope\b/.test(low)) return 'sope'
        return null
      }
      const fam0 = detectMixableFamily(n0)
      const fam1 = detectMixableFamily(n1)
      const meats0 = extractCanonicalMeats(n0)
      const meats1 = extractCanonicalMeats(n1)
      const mods0 = Array.isArray(a0.modifiers) ? a0.modifiers.map(String) : []
      const mods1 = Array.isArray(a1.modifiers) ? a1.modifiers.map(String) : []
      const alreadyHasHalf = [...mods0, ...mods1].some((m) => /^half\s+/i.test(m.trim()))
      const hasSingularDishLeadIn =
        /\b(?:una\s+orden\s+de|un|una|1|one(?:\s+order\s+of)?|an?\s+(?:order\s+of\s+)?)\s+(?:super\s+|supreme\s+)?(?:nachos?|quesadilla|burrito|mulita|torta|sope)\b/i.test(
          customerText
        )
      const hasDualOrPluralOrderCue =
        /\b(?:dos|two|2|ambos|ambas|both|cada|each|separad[oa]s?|separate|entero|entera|whole|cambia\w*|change|quita\w*|remove|cancel\w*)\b|\b(?:y|e|and|plus)\s+(?:un[oa]?|otr[ao]|one|another|an?)\s+(?:de\s+|al\s+|con\s+|of\s+|with\s+)?(?:(?:carne\s+)?asada|steak|al\s+pastor|pastor|adobada|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?)\b|(?:un[oa]?|otra?)\s+(?:orden\s+)?de\s+[a-záéíóúñ\s]{2,20}?\s+y\s+(?:otra?|un[oa])\s+(?:orden\s+)?de|(?:one|an?)\s+[a-z\s]{2,20}?\s+and\s+(?:another|one)\b/i.test(
          customerText
        )
      const dishNounMentions = (customerText.match(/\b(?:nachos?|quesadillas?|burritos?|mulitas?|tortas?|sopes?)\b/gi) || []).length
      if (
        q0 === 1 &&
        q1 === 1 &&
        fam0 &&
        fam0 === fam1 &&
        meats0.length === 1 &&
        meats1.length === 1 &&
        meats0[0] !== meats1[0] &&
        !alreadyHasHalf &&
        hasSingularDishLeadIn &&
        !hasDualOrPluralOrderCue &&
        dishNounMentions === 1
      ) {
        a0.modifiers = mergeModifiersUnique(a0.modifiers, ['Half ' + meats1[0]])
        a0.notes = appendNoteUnique(
          typeof a0.notes === 'string' ? a0.notes : '',
          'MITAD ' + meats0[0].toUpperCase() + ' / MITAD ' + meats1[0].toUpperCase()
        )
        flatActions.splice(1, 1)
        toolsExecuted.push('guard:merged_singular_mixed_meat(' + meats0[0] + '+' + meats1[0] + ')')
      }
    } else if (flatActions.length === 1 && flatActions[0].tool === 'add_item') {
      // v1.7.5 (145517): Si el LLM emitió 1 solo add_item ("Super Nachos Asada", "Super Nachos" o "Super Nachos Asada y Pollo") en "una orden de super nachos de asada y de pollo"
      const a0 = (flatActions[0].args || {}) as Record<string, unknown>
      const q0 = Number(a0.quantity ?? 1) || 1
      const n0 = String(a0.item_name || '').trim()
      const low0 = normalizeKoreText(n0)
      const canonicalSingleMixBase =
        /\bnachos?\b/.test(low0)
          ? 'Super Nachos'
          : /^super\s+quesadilla\b/.test(low0)
            ? 'Super Quesadilla'
            : /^quesadilla\b/.test(low0)
              ? 'Quesadilla'
              : /^super\s+burrito\b/.test(low0)
                ? 'Super Burrito'
                : /^burrito\b/.test(low0)
                  ? 'Burrito'
                  : /^super\s+mulita\b/.test(low0)
                    ? 'Super Mulita'
                    : /^mulita\b/.test(low0)
                      ? 'Mulita'
                      : /^torta\b/.test(low0) && !/\bcubana\b/.test(low0)
                        ? 'Torta'
                        : /^sope\b/.test(low0)
                          ? 'Sope'
                          : null
      const turnMeats = extractCanonicalMeats(customerText)
      const itemMeats = extractCanonicalMeats(n0)
      const hasSingularDishLeadIn =
        /\b(?:una\s+orden\s+de|un|una|1|one(?:\s+order\s+of)?|an?\s+(?:order\s+of\s+)?)\s+(?:super\s+|supreme\s+)?(?:nachos?|quesadilla|burrito|mulita|torta|sope)\b/i.test(
          customerText
        )
      const hasDualOrPluralOrderCue =
        /\b(?:dos|two|2|ambos|ambas|both|cada|each|separad[oa]s?|separate|entero|entera|whole|cambia\w*|change|quita\w*|remove|cancel\w*)\b|\b(?:y|e|and|plus)\s+(?:un[oa]?|otr[ao]|one|another|an?)\s+(?:de\s+|al\s+|con\s+|of\s+|with\s+)?(?:(?:carne\s+)?asada|steak|al\s+pastor|pastor|adobada|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?)\b|(?:un[oa]?|otra?)\s+(?:orden\s+)?de\s+[a-záéíóúñ\s]{2,20}?\s+y\s+(?:otra?|un[oa])\s+(?:orden\s+)?de|(?:one|an?)\s+[a-z\s]{2,20}?\s+and\s+(?:another|one)\b/i.test(
          customerText
        )
      const dishNounMentions = (customerText.match(/\b(?:nachos?|quesadillas?|burritos?|mulitas?|tortas?|sopes?|tacos?|platos?)\b/gi) || []).length
      if (
        q0 === 1 &&
        canonicalSingleMixBase &&
        turnMeats.length === 2 &&
        turnMeats[0] !== turnMeats[1] &&
        hasSingularDishLeadIn &&
        !hasDualOrPluralOrderCue &&
        dishNounMentions === 1
      ) {
        const primaryMeat = itemMeats.length === 1 && turnMeats.includes(itemMeats[0]) ? itemMeats[0] : turnMeats[0]
        const secondMeat = primaryMeat === turnMeats[0] ? turnMeats[1] : turnMeats[0]
        a0.item_name = `${canonicalSingleMixBase} ${primaryMeat}`
        const cleanedMods = (Array.isArray(a0.modifiers) ? a0.modifiers.map(String) : []).filter(
          (m) => !new RegExp(`^half\\s+${normalizeKoreText(primaryMeat)}$`, 'i').test(normalizeKoreText(m))
        )
        a0.modifiers = mergeModifiersUnique(cleanedMods, ['Half ' + secondMeat])
        a0.notes = appendNoteUnique(
          typeof a0.notes === 'string' ? a0.notes : '',
          'MITAD ' + primaryMeat.toUpperCase() + ' / MITAD ' + secondMeat.toUpperCase()
        )
        toolsExecuted.push('guard:enriched_singular_mixed_meat(' + primaryMeat + '+' + secondMeat + ')')
      }
    } else if (
      flatActions.length === 0 &&
      !isPureRecipeOrDifferenceInquiry &&
      !CUSTOMER_QUESTION_RE.test(customerText) &&
      !this.pending
    ) {
      // v1.7.5 (145517): Si el LLM dudó y devolvió actions=[] ante un pedido singular mixto claro ("una orden de super nachos de asada y de pollo"),
      // inyectar determinísticamente el add_item mixto para jamás responder "Claro, ¿de qué carne le gustaría?" cuando ya dijeron las 2 carnes!
      const lowTurn = normalizeKoreText(customerText)
      const turnMeats = extractCanonicalMeats(customerText)
      const hasSingularDishLeadIn =
        /\b(?:una\s+orden\s+de|un|una|1|one(?:\s+order\s+of)?|an?\s+(?:order\s+of\s+)?)\s+(?:super\s+|supreme\s+)?(?:nachos?|quesadilla|burrito|mulita|torta|sope)\b/i.test(
          customerText
        )
      const hasExplicitMixedHalfCue = /\b(?:mitad|half|50\s*\/\s*50|mixt[oa]|mixed|half\s+and\s+half)\b/i.test(customerText)
      const hasDualOrPluralOrderCue =
        /\b(?:dos|two|2|ambos|ambas|both|cada|each|separad[oa]s?|separate|entero|entera|whole|cambia\w*|change|quita\w*|remove|cancel\w*)\b|\b(?:y|e|and|plus)\s+(?:un[oa]?|otr[ao]|one|another|an?)\s+(?:de\s+|al\s+|con\s+|of\s+|with\s+)?(?:(?:carne\s+)?asada|steak|al\s+pastor|pastor|adobada|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?)\b|(?:un[oa]?|otra?)\s+(?:orden\s+)?de\s+[a-záéíóúñ\s]{2,20}?\s+y\s+(?:otra?|un[oa])\s+(?:orden\s+)?de|(?:one|an?)\s+[a-z\s]{2,20}?\s+and\s+(?:another|one)\b/i.test(
          customerText
        )
      const dishNounMentions = (customerText.match(/\b(?:nachos?|quesadillas?|burritos?|mulitas?|tortas?|sopes?|tacos?|platos?)\b/gi) || []).length
      const inferredBase =
        /\bnachos?\b/.test(lowTurn)
          ? 'Super Nachos'
          : /\b(?:super|supreme)\s+quesadilla\b/.test(lowTurn)
            ? 'Super Quesadilla'
            : /\bquesadilla\b/.test(lowTurn)
              ? 'Quesadilla'
              : /\b(?:super|supreme)\s+burrito\b/.test(lowTurn)
                ? 'Super Burrito'
                : /\bburrito\b/.test(lowTurn)
                  ? 'Burrito'
                  : /\b(?:super|supreme)\s+mulita\b/.test(lowTurn)
                    ? 'Super Mulita'
                    : /\bmulita\b/.test(lowTurn)
                      ? 'Mulita'
                      : /\btorta\b/.test(lowTurn) && !/\bcubana\b/.test(lowTurn)
                        ? 'Torta'
                        : /\bsope\b/.test(lowTurn)
                          ? 'Sope'
                          : null
      if (
        inferredBase &&
        (hasExplicitMixedHalfCue || inferredBase === 'Super Nachos') &&
        turnMeats.length === 2 &&
        turnMeats[0] !== turnMeats[1] &&
        hasSingularDishLeadIn &&
        !hasDualOrPluralOrderCue &&
        dishNounMentions === 1 &&
        findUnavailableMeatsInText(customerText).length === 0
      ) {
        parsed.clarify = undefined
        flatActions.push({
          tool: 'add_item',
          args: {
            item_name: `${inferredBase} ${turnMeats[0]}`,
            quantity: 1,
            modifiers: ['Half ' + turnMeats[1]],
            notes: 'MITAD ' + turnMeats[0].toUpperCase() + ' / MITAD ' + turnMeats[1].toUpperCase(),
          },
        })
        toolsExecuted.push('guard:rescued_empty_actions_singular_mixed_meat(' + turnMeats[0] + '+' + turnMeats[1] + ')')
      }
    }
    const hasAddActionInBatch = flatActions.some((a) => a.tool === 'add_item')

    // Guardia swap explícito ("Never mind the horchata, give me jamaica instead" / "en vez de la horchata dame jamaica"):
    // Si el LLM emitió add_item pero olvidó remove_item de la línea explícitamente descartada, inyectar remove_item!
    const hasRemoveInBatch = flatActions.some((a) => a.tool === 'remove_item')
    const EXTRA_DRINK_CHECK_RE = /\b(?:cola|diet\s+cola|coke\s+zero|zero\s+sugar|pepsi)\b/i
    const isDrinkNameStr = (raw: string): boolean => {
      const s = normalizeKoreText(String(raw || '').trim())
      return Boolean(s) && (ANY_DRINK_LINE_RE.test(s) || EXTRA_DRINK_CHECK_RE.test(s))
    }
    const isDrinkLineObj = (l: { name: string; category?: string | null }): boolean =>
      /drink|bev/i.test(String(l.category || '')) || isDrinkNameStr(l.name)
    let deferredSwitchReplaceLineId: string | null = null
    const priorCustomerTurnsForComplaint = this.history
      .filter((h) => h.role === 'customer')
      .slice(-2, -1)
      .map((h) => h.text || '')
      .join(' ')
      .trim()
    const priorKoreAskedReplacementOrSwitch =
      /(?:what\s+did\s+you\s+(?:actually\s+)?want(?:\s+instead)?|what\s+would\s+you\s+like\s+(?:instead|to\s+(?:switch|change)\s+(?:it|that|your\s+drink)\s+to)|qu[eé]\s+(?:era\s+lo\s+que|le\s+gustar[ií]a|le\s+pongo)\s+en\s+su\s+lugar|por\s+qu[eé]\s+(?:bebida|la|lo)\s+(?:desea|quiere)\s+cambiar|a\s+qu[eé]\s+(?:bebida|la|lo)\s+cambiamos)\s*\?$/i.test(
        priorKoreReply.trim()
      )
    const priorCustomerHasComplaintOrSwitch =
      /\b(?:not\s+what\s+i\s+(?:asked|ordered|wanted)|didn'?t\s+(?:ask|order|want)|wrong\s+(?:item|drink|order)|that'?s\s+wrong|eso\s+no\s+(?:es\s+lo\s+que\s+)?ped[ií]|no\s+ped[ií]\s+eso|no\s*,?\s*era\s+eso|se\s+equivoc[oó]|switch|change|swap|replace|different\s+(?:drink|item)|something\s+else|c[aá]mbi\w*|reemplaz\w*|otra\s+(?:bebida|cosa))\b/i.test(
        priorCustomerTurnsForComplaint
      ) || /(?:^|[,.!?]\s*)no,?\s*not\s+that[.!?]*$/i.test(priorCustomerTurnsForComplaint)
    const priorAskedSwitchDrink =
      /(?:what\s+would\s+you\s+like\s+to\s+(?:switch|change)\s+(?:it|that|your\s+drink)\s+to|por\s+qu[eé]\s+bebida\s+(?:la|lo)\s+(?:desea|quiere)\s+cambiar|a\s+qu[eé]\s+bebida\s+(?:la|lo)\s+cambiamos)\s*\?$/i.test(
        priorKoreReply.trim()
      )
    const hadRecentComplaintOrSwitchCue =
      priorKoreAskedReplacementOrSwitch && (!priorCustomerTurnsForComplaint || priorCustomerHasComplaintOrSwitch)

    if (hasAddActionInBatch && !hasRemoveInBatch && this.order.lines.length > 0) {
      const swapDiscardMatch =
        /\b(?:never\s*mind[,\s]+(?:(?:the|my|an?)[,\s]+)?|forget[,\s]+(?:(?:the|my|an?)[,\s]+)?|cancel[,\s]+(?:(?:the|my|an?)[,\s]+)?|remove[,\s]+(?:(?:the|my|an?|one|1)[,\s]+)?|replace[,\s]+(?:(?:the|my|an?|one|1)[,\s]+)?|instead\s+of[,\s]+(?:(?:the|my|an?|one)[,\s]+)?|in\s+place\s+of[,\s]+(?:(?:the|my|an?|one)[,\s]+)?|swap[,\s]+(?:(?:the|my|an?)[,\s]+)?|switch[,\s]+(?:(?:the|my|an?)[,\s]+)?|olvida(?:te)?\s+(?:de\s+)?(?:(?:el|la|los|las|mi)[,\s]+)?|qu[ií]ta(?:me)?[,\s]+(?:(?:el|la|los|las|un[ao]?|mi|1)[,\s]+)?|elimina(?:me)?[,\s]+(?:(?:el|la|los|las|un[ao]?|mi|1)[,\s]+)?|borra(?:me)?[,\s]+(?:(?:el|la|los|las|un[ao]?|mi|1)[,\s]+)?|c[aá]mbi(?:a|ar|o|e|alo|ala|ame|amos|amelo|amela)?[,\s]+(?:(?:el|la|los|las|un|una|mi)[,\s]+)?|en\s+vez\s+de[,\s]+(?:(?:el|la|los|las|un|una|mi)[,\s]+)?|en\s+lugar\s+de[,\s]+(?:(?:el|la|los|las|un|una|mi)[,\s]+)?)([a-záéíóúñ]+(?:\s+[a-záéíóúñ]+){0,2})/i.exec(
          customerText
        )
      let injectedSwapRemove = false
      if (swapDiscardMatch) {
        const SWAP_GENERIC_STOPWORDS = new Set([
          'medium', 'large', 'super', 'regular', 'only',
          'meat', 'order', 'side', 'salsa', 'food', 'item', 'drink', 'dish', 'plate',
          'plato', 'orden', 'comida', 'bebida', 'carne', 'agua', 'fresca',
        ])
        const DISCARD_FILLER_TOKENS = new Set([
          'the', 'a', 'an', 'my', 'one', 'el', 'la', 'los', 'las', 'un', 'una', 'uno', 'mi',
          'de', 'con', 'in', 'place', 'of', 'instead', 'vez', 'lugar', 'for', 'to',
          'please', 'por', 'favor', 'give', 'me', 'dame', 'ponme', 'quiero', 'and', 'y',
        ])
        const VARIANT_DISCRIMINATOR_RE =
          /^(?:zero|diet|dieta|light|asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana|queso|vegetariano|veggie|jamon|salchicha)$/i
        const tokenMatches = (a: string, b: string): boolean =>
          a === b ||
          (a.length >= 5 && a.endsWith('s') && a.slice(0, -1) === b) ||
          (b.length >= 5 && b.endsWith('s') && b.slice(0, -1) === a)
        const discardNorm = normalizeKoreText(swapDiscardMatch[1].replace(/[.,!?]+$/g, '').trim())
        const discardTokens = discardNorm
          .split(/\s+/)
          .filter((w) => w.length >= 2 && !DISCARD_FILLER_TOKENS.has(w) && !SWAP_GENERIC_STOPWORDS.has(w))
        const addedNamesNorm = flatActions
          .filter((a) => a.tool === 'add_item')
          .map((a) => normalizeKoreText(String(a.args?.item_name || a.args?.name || '')))
        const scoredCandidates: Array<{ line: KoreOrderState['lines'][number]; matchedCount: number; extraLineCount: number }> = []
        if (discardTokens.length > 0) {
          for (const l of this.order.lines) {
            const ln = normalizeKoreText(l.name)
            if (addedNamesNorm.some((an) => an === ln)) continue
            const baseNorm = normalizeKoreText(stripDrinkSizeWords(l.name))
            const kws = baseNorm.split(/\s+/).filter((w) => w.length >= 4 && !SWAP_GENERIC_STOPWORDS.has(w))
            const matchedKws = kws.filter((kw) => discardTokens.some((dt) => tokenMatches(dt, kw)))
            if (matchedKws.length === 0) continue
            const extraLineCount = kws.length - matchedKws.length
            const unmatchedDiscardTokens = discardTokens.filter(
              (dt) => !kws.some((kw) => tokenMatches(dt, kw))
            )
            if (
              unmatchedDiscardTokens.length > 0 &&
              (extraLineCount > 0 || unmatchedDiscardTokens.some((w) => VARIANT_DISCRIMINATOR_RE.test(w)))
            ) {
              continue
            }
            scoredCandidates.push({ line: l, matchedCount: matchedKws.length, extraLineCount })
          }
          scoredCandidates.sort((a, b) => b.matchedCount - a.matchedCount || a.extraLineCount - b.extraLineCount)
        }
        const bestCandidate = scoredCandidates[0]
        const secondCandidate = scoredCandidates[1]
        const isAmbiguousTie =
          Boolean(secondCandidate) &&
          secondCandidate.matchedCount === bestCandidate.matchedCount &&
          secondCandidate.extraLineCount === bestCandidate.extraLineCount
        if (bestCandidate && !isAmbiguousTie) {
          const alreadyUpdatedByLlm = flatActions.some(
            (a) => a.tool === 'update_item' && String(a.args?.line_id || '') === bestCandidate.line.lineId
          )
          if (!alreadyUpdatedByLlm) {
            const swapPrefix = swapDiscardMatch[0].slice(0, swapDiscardMatch[0].length - swapDiscardMatch[1].length)
            const hasSingularSwapQty = /\b(?:one|1|un[ao]?)\b/i.test(swapPrefix)
            const partialQtyArg = bestCandidate.line.quantity > 1 && hasSingularSwapQty ? { quantity: 1 } : {}
            flatActions.unshift({ tool: 'remove_item', args: { line_id: bestCandidate.line.lineId, ...partialQtyArg } })
            toolsExecuted.push(`remove_item:swap_rescue(${bestCandidate.line.lineId}${partialQtyArg.quantity ? ':1' : ''})`)
            injectedSwapRemove = true
          }
        }
      }
      // v1.6.50 (00af7a23): "Can I switch my drink?" -> "Sure, what would you like to switch it to?" -> "Oh, the tamarindo have to be large."
      // Solo actúa si hay EXACTAMENTE 1 bebida distinta en el carrito (cero adivinanzas si hay 2+ bebidas).
      if (!injectedSwapRemove && (priorAskedSwitchDrink || priorKoreAskedReplacementOrSwitch)) {
        const addedDrinkIndices: number[] = []
        flatActions.forEach((a, idx) => {
          if (a.tool === 'add_item' && isDrinkNameStr(String(a.args?.item_name || a.args?.name || ''))) {
            addedDrinkIndices.push(idx)
          }
        })
        const hasFoodAddInBatch = flatActions.some((a) => {
          const nm = String(a.args?.item_name || a.args?.name || '').trim()
          return a.tool === 'add_item' && Boolean(nm) && !isDrinkNameStr(nm)
        })
        if (addedDrinkIndices.length === 1 && !hasFoodAddInBatch) {
          const addedIdx = addedDrinkIndices[0]
          const addedDrinkRaw = String(flatActions[addedIdx].args?.item_name || flatActions[addedIdx].args?.name || '').trim()
          const addedBase = normalizeKoreText(stripDrinkSizeWords(addedDrinkRaw))
          const candidateDrinks = this.order.lines.filter(
            (l) => isDrinkLineObj(l) && normalizeKoreText(stripDrinkSizeWords(l.name)) !== addedBase
          )
          const allowNonSwitchReplaceCandidate =
            priorAskedSwitchDrink ||
            (candidateDrinks.length === 1 &&
              this.lastAddedLineId === candidateDrinks[0].lineId &&
              this.lastAddedAtMs > 0 &&
              Date.now() - this.lastAddedAtMs <= 30_000)
          if (candidateDrinks.length === 0) {
            if (priorAskedSwitchDrink && /^(?:Medium|Large)\s+/i.test(addedDrinkRaw) && COLD_DRINK_LINE_RE.test(addedDrinkRaw)) {
              const sameBaseDiffSize = this.order.lines.filter(
                (l) =>
                  /^(?:Medium|Large)\s+/i.test(l.name.trim()) &&
                  COLD_DRINK_LINE_RE.test(l.name) &&
                  normalizeKoreText(stripDrinkSizeWords(l.name)) === addedBase &&
                  normalizeKoreText(l.name) !== normalizeKoreText(addedDrinkRaw)
              )
              if (sameBaseDiffSize.length === 1 && sameBaseDiffSize[0].quantity === 1) {
                flatActions[addedIdx] = {
                  tool: 'update_item',
                  args: {
                    line_id: sameBaseDiffSize[0].lineId,
                    item_name: addedDrinkRaw,
                    quantity: sameBaseDiffSize[0].quantity,
                    notes: sameBaseDiffSize[0].notes || '',
                  },
                }
                toolsExecuted.push(`guard:switch_followup_size_update(${sameBaseDiffSize[0].lineId}->${addedDrinkRaw})`)
              }
            }
          } else if (candidateDrinks.length === 1 && candidateDrinks[0].quantity === 1 && allowNonSwitchReplaceCandidate) {
            const hasExplicitSizeInAdd =
              /^(?:medium|large|mediana?|grande|med|lg)\b|\b(?:medium|large|mediana?|grande|22\s*oz|32\s*oz)\b/i.test(addedDrinkRaw)
            const isFixedSizeDrink =
              /\b(?:champurrado|caf[eé]|coffee|olla|bottled\s+water|water\s+cup|ice\s+cup|courtesy\s+water|jarritos?|mexican\s+coke|boing|snapple)\b/i.test(
                addedBase
              )
            const addDrinkNeedsSize = !hasExplicitSizeInAdd && !isFixedSizeDrink && COLD_DRINK_LINE_RE.test(addedBase)
            if (addDrinkNeedsSize) {
              deferredSwitchReplaceLineId = candidateDrinks[0].lineId
              toolsExecuted.push(`switch_followup_deferred(${candidateDrinks[0].lineId})`)
            } else {
              flatActions.unshift({ tool: 'remove_item', args: { line_id: candidateDrinks[0].lineId } })
              toolsExecuted.push(`remove_item:switch_followup_rescue(${candidateDrinks[0].lineId})`)
            }
          }
        }
      }
    }

    // Guardia #21 (v1.6.50 #826): leer args.item_name || args.name, ignorar item_name vacío y permitir reemplazar tras queja/switch reciente
    const hasAddedFood = flatActions.some((a) => {
      const nm = String(a.args?.item_name || a.args?.name || '').trim()
      return a.tool === 'add_item' && Boolean(nm) && !isDrinkNameStr(nm)
    })
    const hasAddedDrink = flatActions.some((a) => {
      const nm = String(a.args?.item_name || a.args?.name || '').trim()
      return a.tool === 'add_item' && isDrinkNameStr(nm)
    })
    const explicitCancelVerbInTurn = /\b(?:qu[ií]t\w*|elimina|eliminar|borra|borrar|cancela|cancel|remove|c[aá]mbi(?:a|ar|o|e|alo|ala|ame|amos|amelo|amela)|swap|switch|replace|reemplaz(?:a|ar)|sin\s+el|en\s+vez\s+de|en\s+lugar\s+de|instead\s+of|in\s+place\s+of|never\s*mind|not\s+what\s+i\s+(?:asked|ordered|wanted)|didn'?t\s+(?:ask|order)|wrong\s+(?:item|drink|order)|equivoc\w*)\b/i.test(
      customerText
    )
    if (hasAddActionInBatch) {
      for (let i = flatActions.length - 1; i >= 0; i--) {
        const act = flatActions[i]
        if (act.tool !== 'remove_item') continue
        const targetId = String(act.args?.line_id || '')
        const remLine = this.order.lines.find((l) => l.lineId === targetId)
        if (!remLine) continue
        const remIsDrink = isDrinkLineObj(remLine)
        const isCrossCategory = (remIsDrink && hasAddedFood && !hasAddedDrink) || (!remIsDrink && hasAddedDrink && !hasAddedFood)
        if (!isCrossCategory) continue
        const remKeywords = normalizeKoreText(remLine.name)
          .split(/\s+/)
          .filter((w) => w.length >= 4 && !['medium', 'large', 'super', 'regular'].includes(w))
        const customerNamedRemoved = remKeywords.some((kw) => normalizeKoreText(customerText).includes(kw))
        if (!customerNamedRemoved && !explicitCancelVerbInTurn && !hadRecentComplaintOrSwitchCue) {
          flatActions.splice(i, 1)
          toolsExecuted.push(`remove_item:blocked_cross_cat(${targetId})`)
        }
      }
    }

    // Guardia Orden #201 (v1.6.50): solo eximir blocked_no_cue tras queja/switch si ADEMÁS hay add_item en el turno
    const hasRemoveOrOverrideCue =
      explicitCancelVerbInTurn ||
      (hasAddActionInBatch && hadRecentComplaintOrSwitchCue) ||
      /\b(?:no|sin|mejor|solo|solamente|nada\s+m[aá]s|nadie|nobody|no\s+one|ningun[oa]|no\s+pidi[oó]|no\s+ped[ií]|only|just|instead|in\s+place\s+of|c[aá]mbi(?:a|ar|o|e|alo|ala|ame|amos|amelo|amela)|change|swap|switch|replace|reemplaz(?:a|ar)|make\s+it|make\s+all|make\s+them|menos|less|actually|entonces|iguales|total|still|sigue(?:n)?\s+siendo|todav[ií]a\s+(?:son|es)|same\s+(?:amount|count)|too\s+many|wrong\s+count|mismo\s+n[uú]mero|scratch|take\s+off|drop|forget|skip|dije|meant)\b/i.test(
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
    // v1.6.51 (P1 #1080 ec10e772): "En otro plato, uno de asada y uno de buche" / truncado "plato uno de asada y uno de buche"
    // tras tacos sueltos NO es una recapitulación — es un plato adicional separado; jamás descartar sus add_item!
    const isSeparatePlateAddTurn =
      /\b(?:en\s+otro\s+plato|otro\s+plato|en\s+otra\s+bolsa|separate\s+(?:plate|bag)|plato\s+separado)\b/i.test(
        customerText
      ) ||
      (/^\s*platos?\b(?!\s+(?:de|con|of|with)\b)/i.test(customerText) &&
        this.order.lines.some((l) => /^taco\b/i.test(l.name) && !/^taco\s+plate\b/i.test(l.name)))
    const hasAdditiveOrderingVerbInTurn =
      /\b(?:dame|deme|ponme|agrega|agregar|add|give\s+me|can\s+i\s+(?:also\s+)?get|let\s+me\s+(?:also\s+)?get|plus|adem[aá]s)\b/i.test(
        customerText
      )
    const allAddsAlreadyInCart =
      this.order.lines.length >= 2 &&
      addActionsNow.length >= 2 &&
      !ADDITIVE_QTY_CUE_RE.test(customerText) &&
      !hasAdditiveOrderingVerbInTurn &&
      !isSeparatePlateAddTurn &&
      addActionsNow.every((a) => {
        const nm = normalizeKoreText(String(a.args?.item_name || a.args?.name || ''))
        const actMods = Array.isArray(a.args?.modifiers) ? a.args.modifiers.map(String) : []
        const fpA = lineModNoteFingerprint(actMods, a.args?.notes)
        return (
          nm &&
          this.order.lines.some(
            (l) =>
              normalizeKoreText(l.name) === nm &&
              lineModNoteFingerprint(l.modifiers, l.notes) === fpA
          )
        )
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
          const nm = normalizeKoreText(String(act.args?.item_name || act.args?.name || ''))
          const actMods = Array.isArray(act.args?.modifiers) ? act.args.modifiers.map(String) : []
          const fpAct = lineModNoteFingerprint(actMods, act.args?.notes)
          const matchingLines = this.order.lines.filter(
            (l) =>
              normalizeKoreText(l.name) === nm &&
              (hasExplicitRecapIntro || lineModNoteFingerprint(l.modifiers, l.notes) === fpAct)
          )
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
    const prevNameByLine = new Map(this.order.lines.map((l) => [l.lineId, l.name]))
    const prevNotesByLine = new Map(this.order.lines.map((l) => [l.lineId, l.notes || '']))
    const prevModSigByLine = new Map(this.order.lines.map((l) => [l.lineId, lineModNoteFingerprint(l.modifiers, '')]))
    const prevModCountsByLine = new Map(this.order.lines.map((l) => [l.lineId, l.modifiers.reduce((s, m) => s + m.quantity, 0)]))
    const prevLastAddedLineIdBeforeTurn = this.lastAddedLineId
    const prevLastAddedAtMsBeforeTurn = this.lastAddedAtMs
    const upgradedLineIdsInTurn = new Set<string>()
    const normTurnForGuards = normalizeKoreText(customerText)

    const orderBeforeTurn = this.order
    const prevHadCorrectionOrEditInSession = this.hadCorrectionOrEditInSession
    const removedDrinkLineIdsInTurn: string[] = []
    let shouldClose = false
    let closeReason: 'order_confirmed' | 'customer_cancelled' | undefined
    let guardOverrideReply: string | null = null
    let confirmedReadbackReply: string | null = null
    let hadSuccessfulMutation = false
    let hadRemoveSuccess = false
    let hadNonRemoveSuccess = false
    let hadToolFailure = false
    let hadNonClarifyFailure = false
    let pendingCreatedInTurn = false
    let firstFailedToolReply: string | null = null
    const priorMeatPending = (this.pending?.kind === 'meat' || this.pending?.kind === 'dish_for_meat') ? { ...this.pending } : null
    const priorTierPending = this.pending?.kind === 'tier' ? { ...this.pending } : null
    const priorDrinkSizePending = this.pending?.kind === 'drink_size' ? { ...this.pending } : null
    const priorSalsaPending = this.pending?.kind === 'salsa_color' ? { ...this.pending } : null
    const turnHasExplicitSalsaColorOrNeg =
      /\b(?:verde|green|roj[oa]|red|ambas|ambos|both|las\s+dos|los\s+dos|sin\s+salsa|no\s+salsa|ningun[oa]|neither|none|nada)\b/i.test(
        normTurnForGuards
      )
    let fulfilledPriorMeatInTurn = false

    // Guardia v1.6.8 (#676): si el LLM emite update_item con modificador/extra sobre una línea existente Y TAMBIÉN add_item duplicado del mismo platillo
    // en el mismo turno (sin señal explícita de agregar otro platillo), descartar el add_item duplicado para no brincar de 9 -> 12 tacos + doble guacamole.
    const explicitNewDishInTurn =
      /\b(?:y\s+(?:otr[oa]s?|\d+|un|una|dos|tres|cuatro)|otr[oa]s?\s+\d+|otra\s+orden|another|also|plus|adem[aá]s)\b/i.test(
        normTurnForGuards
      )
    if (!explicitNewDishInTurn) {
      const updTargets = flatActions
        .filter((a) => a.tool === 'update_item' && Array.isArray(a.args?.add_modifiers) && a.args.add_modifiers.length > 0)
        .map((a) => {
          const lid = String(a.args?.line_id || '')
          const line = this.order.lines.find((l) => l.lineId === lid)
          return line
            ? {
                line,
                addModsNorm: (a.args!.add_modifiers as unknown[]).map((m) => normalizeKoreText(String(m))),
              }
            : null
        })
        .filter(Boolean) as Array<{ line: KoreOrderState['lines'][number]; addModsNorm: string[] }>
      if (updTargets.length > 0) {
        for (let i = flatActions.length - 1; i >= 0; i--) {
          const act = flatActions[i]
          if (act.tool !== 'add_item') continue
          const addNameNorm = normalizeKoreText(String(act.args?.item_name || act.args?.name || ''))
          const addQty = Number(act.args?.quantity ?? 1)
          const addModsNorm = Array.isArray(act.args?.modifiers)
            ? (act.args.modifiers as unknown[]).map((m) => normalizeKoreText(String(m)))
            : []
          const isDupWithUpdate = updTargets.some((t) => {
            if (normalizeKoreText(t.line.name) !== addNameNorm) return false
            const sharesMod = addModsNorm.some((am) =>
              t.addModsNorm.some((um) => um === am || um.includes(am) || am.includes(um))
            )
            return sharesMod || addQty === t.line.quantity
          })
          if (isDupWithUpdate) {
            flatActions.splice(i, 1)
            toolsExecuted.push(`add_item:blocked_dup_with_update(${addNameNorm})`)
          }
        }
      }
    }

    const modifierOnlyTurn = this.order.lines.length > 0 && isModifierOnlyTurn(customerText)
    const turnIceNote = extractIceNote(customerText)
    const totalColdDrinkAddActions = flatActions.filter(
      (a) => a.tool === 'add_item' && COLD_DRINK_LINE_RE.test(String(a.args?.item_name || a.args?.name || ''))
    ).length
    const turnAskedSingleBulkChamp =
      hasBulkDrinkContainer(customerText) && /\bchampurrados?\b/i.test(customerText) && !MULTI_BULK_RE.test(customerText)
    const turnAskedSingleBulkCafeOlla =
      hasBulkDrinkContainer(customerText) && /\bcaf[eé]\s+de\s+olla\b/i.test(customerText) && !MULTI_BULK_RE.test(customerText)

    // v1.6.21 (#66924f0c): si el LLM intenta agregar Champurrado To-Go Box (96oz) mientras existe un vaso único de Champurrado
    // y el cliente pidió "the big size" / "96 oz" / upgrade sin señal aditiva ("also"/"otro"), reemplazar atómicamente L<n> en vez de duplicar $4.09 + $27.89.
    const champUpgradeCue =
      /(?:\b(?:big(?:\s+size|\s+one)?|bigger|large(?:\s+size|\s+one)?|tama[ñn]o\s+grande|la\s+grande|m[aá]s\s+grande|96\s*(?:oz|onzas?|ounces?)|to[\s-]*go\s+box|gal[oó]n|gallon|olla|caja|upgrade|instead|mejor|en\s+vez|c[aá]mbi\w*)\b)/i.test(
        customerText
      ) && !/\b(?:otr[oa]s?|tambi[eé]n|adem[aá]s|also|plus|another|y\s+(?:un[ao]?|1))\b/i.test(customerText)
    if (champUpgradeCue) {
      const singleChampCup = [...this.order.lines].reverse().find((l) => /^champurrado$/i.test(l.name.trim()) && l.quantity === 1)
      const boxAddIdx = singleChampCup
        ? flatActions.findIndex(
            (a) =>
              a.tool === 'add_item' &&
              /champurrado\s+to-go\s+box/i.test(String(a.args?.item_name || a.args?.name || '')) &&
              Number(a.args?.quantity ?? 1) === 1
          )
        : -1
      if (singleChampCup && boxAddIdx >= 0) {
        flatActions[boxAddIdx] = {
          tool: 'update_item',
          args: { line_id: singleChampCup.lineId, item_name: 'Champurrado To-Go Box (96oz)', quantity: 1 },
        }
        // Eliminar cualquier otro update_item redundante sobre esa misma línea de vaso en el mismo turno
        for (let i = flatActions.length - 1; i >= 0; i--) {
          if (i !== boxAddIdx && flatActions[i].tool === 'update_item' && String(flatActions[i].args?.line_id || '') === singleChampCup.lineId) {
            flatActions.splice(i, 1)
          }
        }
        toolsExecuted.push(`update_item:rewrote_champ_box_upgrade(${singleChampCup.lineId})`)
      }
    }

    // v1.6.49 (#7 85dbe584): si el LLM emite add_item para cambiar tamaño de una bebida fría ya existente ("make that a large" -> update_item + add_item),
    // reescribir atómicamente a update_item sobre la misma línea (cero Medium + Large duplicadas).
    const drinkSizeSwapCue =
      /(?:\b(?:make\s+(?:that|it|the\s+\w+)\s+(?:a\s+|into\s+a\s+)?(?:large|lg|big|medium|med)|change\s+.*\s+(?:to|into)\s+(?:a\s+)?(?:large|lg|medium|med)|switch\s+.*\s+to\s+(?:a\s+)?(?:large|lg|medium|med)|upgrade\s+.*(?:large|grande)|downgrade\s+.*(?:medium|mediana|mediano)|haz(?:mela|melo|la|lo)\s+(?:a\s+)?(?:grande|mediana|mediano)|c[aá]mbia\w*\s+.*\s+a\s+(?:grande|mediana|mediano)|mejor\s+(?:grande|mediana|mediano)|pon(?:mela|melo|la|lo)\s+(?:grande|mediana|mediano))\b)/i.test(
        customerText
      ) &&
      !/\b(?:otr[ao]s?|tambi[eé]n|adem[aá]s|m[aá]s|extra|another|also|plus|more|both|one\s+of|una\s+de|uno\s+de|dos\s+y\s+dos|y\s+(?:un|una|\d+)|and\s+(?:a|an|one|\d+))\b/i.test(
        customerText
      )
    if (drinkSizeSwapCue && this.order.lines.length > 0) {
      for (let i = flatActions.length - 1; i >= 0; i--) {
        const act = flatActions[i]
        if (act.tool !== 'add_item') continue
        const addName = String(act.args?.item_name || act.args?.name || '').trim()
        if (!/^(?:Medium|Large)\s+/i.test(addName) || !COLD_DRINK_LINE_RE.test(addName)) continue
        const addBaseNorm = normalizeKoreText(stripDrinkSizeWords(addName))
        const existingSameDrink = [...this.order.lines].reverse().find(
          (l) =>
            /^(?:Medium|Large)\s+/i.test(l.name.trim()) &&
            COLD_DRINK_LINE_RE.test(l.name) &&
            normalizeKoreText(stripDrinkSizeWords(l.name)) === addBaseNorm &&
            normalizeKoreText(l.name) !== normalizeKoreText(addName)
        )
        if (!existingSameDrink) continue
        flatActions[i] = {
          tool: 'update_item',
          args: {
            line_id: existingSameDrink.lineId,
            item_name: addName,
            quantity: existingSameDrink.quantity,
            notes: existingSameDrink.notes || '',
          },
        }
        for (let j = flatActions.length - 1; j >= 0; j--) {
          if (j !== i && flatActions[j].tool === 'update_item' && String(flatActions[j].args?.line_id || '') === existingSameDrink.lineId) {
            flatActions.splice(j, 1)
            if (j < i) i -= 1
          }
        }
        toolsExecuted.push(`guard:rewrote_dup_drink_size_add(${existingSameDrink.lineId}->${addName})`)
      }
    }

    // v1.6.51 (P0 #1072 / 7bb3502f): si el cliente pide agregar otra carne ("No, that's okay, but can I get two al pastor?",
    // "y dos de pastor", "also add two asada") sin palabra de cambio, JAMÁS permitir que el LLM dispare update_item
    // sobre una línea de carne distinta (no-op silencioso + mentira "Got it, 2 al pastor tacos"): convertir a add_item.
    const isAdditiveNewItemTurn =
      /\b(?:(?:but|pero|y|and|also|tambi[eé]n)\s+(?:can|could|may)\s+i\s+(?:also\s+)?(?:get|have)|(?:can|could)\s+i\s+also\s+(?:get|have)|i(?:'ll|\s+would)\s+also\s+(?:like|have|get)|also\s+(?:get|give\s+me|add)|adem[aá]s|tambi[eé]n\s+(?:quiero|me\s+da(?:s)?|ponme|agrega)|y\s+(?:aparte|otr[oa]s?|unas?|unos?|me\s+da(?:s)?|quiero|ponme|agrega))\b/i.test(
        customerText
      ) &&
      !/\b(?:change|switch|swap|replace|instead|make\s+(?:it|that|them)|actually|never\s*mind|cambi\w*|reemplaz\w*|en\s+vez|en\s+lugar|mejor|qu[ií]ta\w*|ponl[oa]\s+de)\b/i.test(
        customerText
      )
    if (isAdditiveNewItemTurn && !this.pending && this.order.lines.length > 0) {
      const turnMeatsAdditive = extractCanonicalMeats(customerText)
      if (turnMeatsAdditive.length === 1) {
        const wantedMeat = turnMeatsAdditive[0]
        const wantedMeatNorm = normalizeKoreText(wantedMeat)
        for (let i = 0; i < flatActions.length; i++) {
          const act = flatActions[i]
          if (act.tool !== 'update_item') continue
          const updLineId = String(act.args?.line_id || '')
          const existingLineObj = this.order.lines.find((l) => l.lineId === updLineId)
          if (!existingLineObj || /^side\s+order\s+carne$/i.test(existingLineObj.name)) continue
          const existingMeats = extractCanonicalMeats(existingLineObj.name)
          if (existingMeats.length !== 1 || existingMeats[0] === wantedMeat) continue
          const explicitItemArg = String(act.args?.item_name || act.args?.replace_item_name || '').trim()
          let targetAddName = ''
          if (
            explicitItemArg &&
            extractCanonicalMeats(explicitItemArg).includes(wantedMeat) &&
            this.findMenuItem(explicitItemArg)
          ) {
            targetAddName = explicitItemArg
          } else {
            const baseNoTier = existingLineObj.name
              .replace(/^Super\s+/i, '')
              .replace(new RegExp(`\\s+${existingMeats[0]}\\s*$`, 'i'), '')
              .trim()
            const superPrefix = /\bsuper\b/i.test(customerText) ? 'Super ' : ''
            const candidate = `${superPrefix}${baseNoTier} ${wantedMeat}`.trim()
            if (this.findMenuItem(candidate)) {
              targetAddName = candidate
            }
          }
          if (!targetAddName) continue
          const numMatch = new RegExp(
            `\\b(\\d+|un[oa]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)\\s+(?:(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?)\\s+)?(?:(?:de|al)\\s+)?(?:al\\s+)?(?:carne\\s+)?${wantedMeatNorm === 'pollo' ? '(?:pollo|chicken)' : wantedMeatNorm === 'asada' ? '(?:asada|steak|beef)' : wantedMeatNorm}\\b`,
            'i'
          ).exec(normTurnForGuards)
          const parsedTurnQty = numMatch
            ? NUMBER_WORD_MAP[numMatch[1].toLowerCase()] ?? Number.parseInt(numMatch[1], 10)
            : 0
          const rawActQty = Number(act.args?.quantity)
          const derivedQty = Math.max(
            1,
            Number.isFinite(parsedTurnQty) && parsedTurnQty >= 1
              ? parsedTurnQty
              : Number.isFinite(rawActQty) && rawActQty >= 1
                ? Math.trunc(rawActQty)
                : 1
          )
          const carryMods = Array.isArray(act.args?.add_modifiers)
            ? act.args.add_modifiers.map(String)
            : Array.isArray(act.args?.modifiers)
              ? act.args.modifiers.map(String)
              : []
          flatActions[i] = {
            tool: 'add_item',
            args: {
              item_name: targetAddName,
              quantity: derivedQty,
              modifiers: carryMods,
            },
          }
          toolsExecuted.push(`guard:additive_update_to_add(${existingLineObj.lineId}->${derivedQty}x ${targetAddName})`)
        }
      }
    }

    // v1.6.44 (ff580c36): impedir que el LLM rocíe cremas/azúcares a TODOS los cafés salvo que pidan "each/both/all/cada uno".
    const coffeeAllCueLlm = /\b(?:each|cada\s+uno|both|los\s+dos|las\s+dos|ambos|para\s+todos|for\s+all|en\s+todos|every\s+coffee)\b/i.test(normTurnForGuards)
    if (!coffeeAllCueLlm) {
      const coffeeCondUpdIndices: number[] = []
      for (let i = 0; i < flatActions.length; i++) {
        const a = flatActions[i]
        if (a.tool !== 'update_item') continue
        const lid = String(a.args?.line_id || '')
        const lineObj = this.order.lines.find((l) => l.lineId === lid)
        if (!lineObj) continue
        const lineNorm = normalizeKoreText(lineObj.name)
        if (!/\b(?:coffee|cafe(?:\s+de\s+olla)?)\b/.test(lineNorm) || /^olla\s+cafe\b/.test(lineNorm)) continue
        const mods = Array.isArray(a.args?.add_modifiers) ? a.args.add_modifiers.map(String) : []
        if (mods.length > 0 && mods.every((m) => /\b(?:coffee\s+mate|liquid\s+creamer|sugar|splenda|crema|azucar)\b/.test(normalizeKoreText(m)))) {
          coffeeCondUpdIndices.push(i)
        }
      }
      if (coffeeCondUpdIndices.length >= 2) {
        const preferredLineId =
          (this.pending?.kind === 'coffee_condiments' && this.pending.lineId) ||
          [...this.order.lines].reverse().find((l) => /^coffee$/i.test(l.name.trim()))?.lineId ||
          [...this.order.lines].reverse().find((l) => /\b(?:coffee|cafe(?:\s+de\s+olla)?)\b/.test(normalizeKoreText(l.name)))?.lineId
        const keepIdx =
          coffeeCondUpdIndices.find((idx) => String(flatActions[idx].args?.line_id || '') === preferredLineId) ??
          coffeeCondUpdIndices[coffeeCondUpdIndices.length - 1]
        for (let i = coffeeCondUpdIndices.length - 1; i >= 0; i--) {
          if (coffeeCondUpdIndices[i] !== keepIdx) {
            flatActions.splice(coffeeCondUpdIndices[i], 1)
          }
        }
        toolsExecuted.push('update_item:blocked_multi_coffee_spray')
      }
    }

    for (const rawAct of flatActions) {
      let toolName = rawAct.tool
      const rawArgs = (rawAct.args || {}) as Record<string, unknown>
      const args: Record<string, unknown> = { ...rawArgs }
      let actionOpts: KoreToolOptions = opts

      if (toolName === 'clear_order') {
        const customerExplicitlyAskedRestart =
          /\b(?:empiez\w*|empezar(?:\s+de\s+nuevo|\s+otra\s+vez)?|desde\s+el\s+principio|borra\s+todo|cancela\s+eso\s+y|start\s+over|from\s+the\s+beginning|scratch\s+(?:all\s+)?that|clear\s+(?:it|everything))\b/i.test(
            customerText
          ) || /\bno\s*,\s*no\s*,\s*no\b/i.test(customerText)
        if (!customerExplicitlyAskedRestart) {
          toolsExecuted.push('clear_order:blocked_unrequested')
          continue
        }
        this.order = { ...this.order, lines: [], status: 'building' }
        this.pending = null
        this.sessionMeatTierByFamily.clear()
        this.hadCorrectionOrEditInSession = true
        hadRemoveSuccess = true
        hadSuccessfulMutation = true
        toolsExecuted.push('clear_order:ok')
        continue
      }

      // #9a16c222: una transcripción ambigua no puede cancelar el carrito por decisión del LLM.
      if (toolName === 'cancel_order' && shouldBlockUnconfirmedCancelOrder(
        customerText, String(args.reason || ''), priorKoreReply
      )) {
        toolsExecuted.push('cancel_order:blocked_unconfirmed')
        hadToolFailure = true
        hadNonClarifyFailure = true
        guardOverrideReply = this.lang === 'en'
          ? 'Did you mean that is all, or do you want to cancel the entire order?'
          : '¿Eso es todo o desea cancelar toda la orden?'
        continue
      }
      if (toolName === 'confirm_order' && awaitingClosingExtra &&
        !DONE_PHRASE_RE.test(customerText) && !BARE_NO_DRINK_REPLY_RE.test(customerText) && !THANKS_ONLY_RE.test(customerText) &&
        !/^(?:no|nope|nah|nel)\b/i.test(normTurnForGuards)) {
        toolsExecuted.push('confirm_order:blocked_extra_request')
        if (!guardOverrideReply) {
          guardOverrideReply = this.lang === 'en'
            ? 'Would you like to add any extras, or is your order all set?'
            : '¿Desea agregar algún extra, o así está bien su orden?'
        }
        continue
      }
      // Un extra solicitado tras la pregunta de condimentos no puede crear otro platillo ni pegarse al último sin ubicación explícita.
      if (awaitingClosingExtra && isModifierOnlyTurn(customerText) &&
        ((toolName === 'add_item' && /\b(?:burrito|quesadilla|mulita|torta|sope|taco|nachos?|plate)\b/i.test(String(args.item_name || args.name || ''))) ||
          (toolName === 'update_item' && !/\b(?:inside|adentro|en\s+(?:el|la)\s+(?:burrito|taco|sope|platillo))\b/i.test(customerText)))) {
        toolsExecuted.push(`${toolName}:blocked_extra_misroute`)
        hadToolFailure = true
        hadNonClarifyFailure = true
        const alreadySaidSide = /(?:on|to)\s+the\s+side|aparte|al\s+lado/i.test(customerText)
        guardOverrideReply = this.lang === 'en'
          ? alreadySaidSide
            ? 'I have not added that extra yet. Which extra would you like on the side?'
            : 'I have not added that extra yet. Would you like it on the side?'
          : alreadySaidSide
            ? 'Todavía no agregué ese extra. ¿Qué extra desea aparte?'
            : 'Todavía no agregué ese extra. ¿Lo desea aparte?'
        continue
      }

      // Si el turno SOLO trae modificadores ("onions and cilantro inside", "avocado.", "y cebolla asada") y el LLM emitió add_item, convertir a update_item sobre la línea salada más reciente
      // Fix v1.6.36 (#1082 "on the side rice"): JAMÁS secuestrar un add_item cuando el SKU ya es un Side independiente (Rice, Beans, Side Order Carne, Chips, Guacamole, Sour Cream) o pidió orden/side aparte!
      // Fix v1.6.46 (8854603c): JAMÁS convertir múltiples add_item de cortesías/condimentos aparte ("cebolla asada, salsa picante, frijolitos") en N veces el mismo modificador `rescuedMods` (antes borraba Salsa Roja y Beans y ponía 3x Cebolla Asada!).
      const rawAddSkuNorm = normalizeKoreText(String(args.item_name || args.name || ''))
      const hasInsideDishCue =
        /\b(?:inside|adentro|por\s+dentro|en\s+el\s+(?:burrito|taco|sope|plato|quesadilla|mulita|torta)|en\s+los\s+(?:tacos|burritos|sopes|nachos)|on\s+the\s+(?:burrito|taco|sope|plate|nachos)|on\s+top)\b/i.test(
          customerText
        )
      const isCourtesyCondimentSku =
        /^(?:salsa\s+(?:verde|roja)|cebolla\s+asada|frijol\s+de\s+la\s+olla|pickled\s+jalapenos?|jalapenos?|limes?|limon(?:es)?|onions?\s*(?:&|and)\s*cilantro|courtesy:item:)/i.test(
          rawAddSkuNorm
        )
      const isStandaloneSideAdd =
        (/^(?:rice|beans|side\s+order\s+(?:beans\/rice|carne)|chips|guacamole|sour\s+cream|frijol\s+de\s+la\s+olla)/i.test(
          rawAddSkuNorm
        ) &&
          /\b(?:rice|arroz|beans?|frijol(?:es|itos)?|chips?|totopos?|side\s+of|on\s+the\s+side\s+(?:rice|beans)|orden\s+de|condimentos?)\b/i.test(
            customerText
          )) ||
        (isCourtesyCondimentSku && !hasInsideDishCue && (flatActions.length >= 2 || /\b(?:aparte|on\s+the\s+side|condimentos?|frijol(?:es|itos)?|vasitos?|frasquitos?|extra)\b/i.test(customerText)))
      if (toolName === 'add_item' && modifierOnlyTurn && !isStandaloneSideAdd && !isAdditiveNewItemTurn && this.order.lines.length > 0) {
        const targetLine =
          this.findTargetModifiableFoodLine() ||
          [...this.order.lines].reverse().find((l) => !ANY_DRINK_LINE_RE.test(l.name)) ||
          this.order.lines[this.order.lines.length - 1]
        const rescuedMods = extractTurnExplicitModifiersForItem(customerText, targetLine.name, this.findMenuItem(targetLine.name))
        const mergedAddMods = mergeModifiersUnique(args.modifiers, rescuedMods)
        const placementNote =
          /\b(?:inside|adentro)\b/i.test(customerText)
            ? 'Inside'
            : /\b(?:on\s+the\s+side|aparte|al\s+lado|a\s+un\s+lado|por\s+separado)\b/i.test(customerText)
              ? 'On the side'
              : ''
        toolName = 'update_item'
        args.line_id = targetLine.lineId
        delete args.item_name
        delete args.quantity
        delete args.modifiers
        if (mergedAddMods.length > 0) args.add_modifiers = mergedAddMods
        if (placementNote && !args.notes && (placementNote !== 'Inside' || mergedAddMods.length > 0)) args.notes = placementNote
      } else if (
        toolName === 'update_item' &&
        modifierOnlyTurn &&
        this.order.lines.length > 0 &&
        !this.order.lines.some((l) => l.lineId === String(args.line_id || ''))
      ) {
        const targetLine =
          this.findTargetModifiableFoodLine() ||
          [...this.order.lines].reverse().find((l) => !ANY_DRINK_LINE_RE.test(l.name)) ||
          this.order.lines[this.order.lines.length - 1]
        const placementNote =
          /\b(?:inside|adentro)\b/i.test(customerText)
            ? 'Inside'
            : /\b(?:on\s+the\s+side|aparte|al\s+lado|a\s+un\s+lado|por\s+separado)\b/i.test(customerText)
              ? 'On the side'
              : ''
        args.line_id = targetLine.lineId
        const hasAnyModArg = (Array.isArray(args.add_modifiers) && args.add_modifiers.length > 0) || (Array.isArray(args.modifiers) && args.modifiers.length > 0)
        // v1.6.28 (#b79b361d): jamás estampar "On the side" huérfano sobre tacos cuando piden arroz/frijol aparte
        if (placementNote && !args.notes && (hasAnyModArg || (placementNote !== 'Inside' && placementNote !== 'On the side'))) {
          args.notes = placementNote
        }
        toolsExecuted.push(`update_item:rescued_target_line(${targetLine.lineId})`)
      }

      // v1.6.26 (#060b3d5f): "en ese plato no..." / "en el segundo plato" / "on that plate" jamás puede agregar un plato nuevo.
      if (
        toolName === 'add_item' &&
        this.order.lines.length > 0 &&
        /\b(?:en\s+es[ea]\s+(?:platillo|plato|burrito|taco|torta|sope|quesadilla|mulita)|en\s+el\s+(?:primer|segundo|tercer)\s+(?:platillo|plato|burrito|taco|torta|sope|quesadilla|mulita)|on\s+that\s+(?:plate|one|burrito|taco|torta|sope|quesadilla|mulita)|on\s+the\s+(?:first|second|third)\s+(?:plate|one|burrito|taco|torta|sope|quesadilla|mulita))\b/i.test(customerText) &&
        !/\b(?:otro|otra|another|agrega|agregar|add|also|tambi[eé]n|plus|adem[aá]s)\b/i.test(customerText)
      ) {
        toolsExecuted.push('add_item:blocked_existing_item_ref')
        hadToolFailure = true
        hadNonClarifyFailure = true
        if (!guardOverrideReply) {
          guardOverrideReply =
            this.lang === 'en'
              ? "Sorry, I didn't catch what change you wanted on that item — could you repeat it please?"
              : 'Disculpe, no alcancé a escuchar qué cambio desea en ese plato — ¿me lo repite por favor?'
        }
        continue
      }

      // P0-3 (#85): si había pending.kind === 'salsa_color' y el turno NO contiene verde/roja/ambas/sin salsa (ej. "extra", "salsa"),
      // bloquear cualquier Salsa Roja / Salsa Verde inventada por el LLM y re-preguntar determinísticamente!
      if (priorSalsaPending && !turnHasExplicitSalsaColorOrNeg) {
        const isInventedSalsaAdd =
          toolName === 'add_item' && /\bsalsa\s+(?:roja|verde)\b|^20\s*oz\.?\s+salsa$/i.test(String(args.item_name || args.name || '').trim())
        const checkInventedSalsaMod = (list: unknown): boolean =>
          Array.isArray(list) && list.some((m) => /\bsalsa\s+(?:roja|verde)\b/i.test(String(m)))
        if (isInventedSalsaAdd || checkInventedSalsaMod(args.modifiers) || checkInventedSalsaMod(args.add_modifiers)) {
          this.pending = { ...priorSalsaPending, askedAtMs: Date.now() }
          pendingCreatedInTurn = true
          hadToolFailure = true
          toolsExecuted.push('guard:blocked_invented_salsa_color')
          if (!guardOverrideReply) {
            guardOverrideReply =
              this.lang === 'en'
                ? 'Would you like green salsa or red salsa?'
                : '¿La prefiere salsa verde o salsa roja?'
          }
          if (isInventedSalsaAdd) continue
          if (Array.isArray(args.modifiers)) {
            args.modifiers = args.modifiers.filter((m) => !/\bsalsa\s+(?:roja|verde)\b/i.test(String(m)))
          }
          if (Array.isArray(args.add_modifiers)) {
            args.add_modifiers = args.add_modifiers.filter((m) => !/\bsalsa\s+(?:roja|verde)\b/i.test(String(m)))
            if ((args.add_modifiers as unknown[]).length === 0 && toolName === 'update_item' && !args.item_name && !args.replace_item_name && !args.quantity && !args.notes) {
              continue
            }
          }
        }
        if (toolName === 'confirm_order') {
          this.pending = { ...priorSalsaPending, confirmAfterResolve: true, askedAtMs: Date.now() }
          pendingCreatedInTurn = true
          toolsExecuted.push('confirm_order:blocked_unresolved_salsa_color')
          if (!guardOverrideReply) {
            guardOverrideReply =
              this.lang === 'en'
                ? 'Would you like green salsa or red salsa?'
                : '¿La prefiere salsa verde o salsa roja?'
          }
          continue
        }
      }

      // Fix #863: JAMÁS cerrar/confirmar en silencio si quedó un pending activo de carne ("dos mulitas"), tier o bebida (salvo rechazo explícito).
      const explicitRejectPendingOnClose =
        /\b(?:olvida|olvidalo|quital[ao]s?|sin\s+(?:el|la|los|las)\s+(?:mulitas?|tacos?|burritos?|quesadillas?|tortas?|sopes?|nachos?|platos?|vampiros?|bebidas?|aguas?|horchatas?|jamaicas?|tamarindos?|pi[nñ]as?|refrescos?|sodas?|cocas?|sprites?|fantas?|caf[eé]s?|champurrados?|flanes?|cheesecakes?|postres?)|cancel|never\s*mind|skip|leave\s+(?:it|them)\s+off|no\s+(?:la|lo|las|los)\s+quiero|mejor\s+no|no\s+(?:muchas\s+)?gracias|no\s+thank(?:s|\s+you))\b/i.test(
          normTurnForGuards
        )
      if (
        toolName === 'confirm_order' &&
        !explicitRejectPendingOnClose &&
        (priorMeatPending || priorTierPending || priorDrinkSizePending)
      ) {
        if (priorMeatPending) {
          this.pending = { ...priorMeatPending, confirmAfterResolve: true, askedAtMs: Date.now() }
          pendingCreatedInTurn = true
          toolsExecuted.push('confirm_order:blocked_unresolved_meat')
          if (!guardOverrideReply) {
            const pQty = Math.max(1, priorMeatPending.quantity || 1)
            const pRaw = (priorMeatPending.rawDishName || 'platillo').trim()
            const pLow = pRaw.toLowerCase()
            const pPlural = pQty > 1 ? (/s$/i.test(pLow) ? pLow : `${pLow}s`) : pLow
            const qtyWordEs = pQty === 2 ? 'dos' : pQty === 3 ? 'tres' : pQty === 4 ? 'cuatro' : String(pQty)
            guardOverrideReply =
              priorMeatPending.kind === 'dish_for_meat'
                ? this.lang === 'en'
                  ? `Before I close your order, which item would you like with ${pLow}: tacos, burrito, quesadilla, mulita, or sope?`
                  : `Antes de cerrar, ¿qué platillo le gustaría de ${pLow}: tacos, burrito, quesadilla, mulita o sope?`
                : this.lang === 'en'
                  ? `Before I close your order, which meat would you like for your ${pQty > 1 ? `${pQty} ${pPlural}` : pLow}?`
                  : `Antes de cerrar, ¿de qué carne le gustaría ${pQty > 1 ? `sus ${qtyWordEs} ${pPlural}` : `su ${pLow}`}?`
          }
          continue
        }
        if (priorTierPending) {
          this.pending = { ...priorTierPending, confirmAfterResolve: true, askedAtMs: Date.now() }
          pendingCreatedInTurn = true
          toolsExecuted.push('confirm_order:blocked_unresolved_tier')
          if (!guardOverrideReply) {
            const q = formatRegularOrSuperQuestion(priorTierPending.rawDishName, priorTierPending.quantity, this.lang)
            guardOverrideReply =
              this.lang === 'en'
                ? `Before I close your order, ${q.charAt(0).toLowerCase()}${q.slice(1)}`
                : q.replace(/^¿/, 'Antes de cerrar, ¿')
          }
          continue
        }
        if (priorDrinkSizePending) {
          this.pending = { ...priorDrinkSizePending, confirmAfterResolve: true, askedAtMs: Date.now() }
          pendingCreatedInTurn = true
          toolsExecuted.push('confirm_order:blocked_unresolved_drink_size')
          if (!guardOverrideReply) {
            if (priorDrinkSizePending.lineId) {
              const isFemD = isSpanishFeminineDrink(priorDrinkSizePending.rawDishName)
              guardOverrideReply =
                this.lang === 'en'
                  ? `Before I close your order, would you like to add another ${priorDrinkSizePending.rawDishName} or change it to just one?`
                  : `Antes de cerrar, ¿quiere agregar ${isFemD ? 'otra' : 'otro'} ${priorDrinkSizePending.rawDishName} aparte o dejarlo en ${isFemD ? 'una sola' : 'uno solo'}?`
            } else {
              const q = formatDrinkSizeQuestion(priorDrinkSizePending.rawDishName, priorDrinkSizePending.quantity, this.lang)
              guardOverrideReply =
                this.lang === 'en'
                  ? `Before I close your order, ${q.charAt(0).toLowerCase()}${q.slice(1)}`
                  : q.replace(/^¿/, 'Antes de cerrar, ¿')
            }
          }
          continue
        }
      }

      // Frenar confirm_order si una acción anterior de este mismo turno falló o disparó una guardia
      if (toolName === 'confirm_order' && (hadToolFailure || guardOverrideReply)) {
        toolsExecuted.push('confirm_order:blocked_by_prior_error')
        continue
      }

      // Normalización defensiva de register_driver_pickup v1.4.5 (rescatar nombres sueltos "Fiona"/"a Fiona" y turnos previos del historial — 01:47 AM!)
      if (toolName === 'register_driver_pickup') {
        const driverSignalRe =
          /\b(?:doordash|door\s*dash|uber\s*eats?|grubhub|grub\s*hub|postmates|caviar|delivery|pick\s*up|pickup|recog(?:er|iendo)|repartidor|driver|orden\s+(?:de\s+)?(?:app|entrega|delivery|para)|order\s+for)\b/i
        const hasRealDriverSignal =
          this.order.sessionKind === 'driver_pickup' ||
          driverSignalRe.test(customerText) ||
          this.history.some((h) => h.role === 'customer' && driverSignalRe.test(h.text))
        if (this.order.lines.length > 0 && !hasRealDriverSignal) {
          toolsExecuted.push('register_driver_pickup:blocked_food_order_no_signal')
          continue
        }
        const sanitizeDriverOrderEntry = (o: Record<string, unknown>): Record<string, string> | null => {
          const rawN0 = String(o.customer_name || o.customerName || '').trim()
          const rawN = rawN0 ? restoreLeadingAnOrMyDriverName(rawN0, customerText) : ''
          const rawC = String(o.order_code || o.orderCode || '').trim()
          const validN = rawN && !isInvalidDriverPickupCustomerName(rawN) ? rawN : ''
          const validC = rawC && /\d/.test(rawC) && rawC.length >= 3 ? rawC.toUpperCase() : ''
          if (!validN && !validC) return null
          return {
            ...(validN ? { customer_name: validN } : {}),
            ...(validC ? { order_code: validC } : {}),
          }
        }
        const existingOrders = Array.isArray(args.orders)
          ? (args.orders as Record<string, unknown>[])
              .filter(Boolean)
              .map(sanitizeDriverOrderEntry)
              .filter((x): x is Record<string, string> => x !== null)
          : []
        // v1.6.52 (22:21:11 / 344b5416): limpiar args.orders sucios cuando sanitizeDriverOrderEntry rechaza todas las entradas (ej. "Sí")
        args.orders = []
        if (existingOrders.length > 0) {
          args.orders = existingOrders
        } else {
          const singleSanitized = sanitizeDriverOrderEntry({
            customer_name: args.customer_name,
            order_code: args.order_code,
          })
          delete args.customer_name
          delete args.order_code
          if (singleSanitized) {
            args.orders = [singleSanitized]
          } else {
            const filterRescued = (list: Array<{ customer_name?: string; order_code?: string }>) =>
              list
                .map((entry) => sanitizeDriverOrderEntry(entry as unknown as Record<string, unknown>))
                .filter((x): x is Record<string, string> => x !== null)
            let rescuedDrivers = filterRescued(extractDriverOrdersFromText(customerText, true))
            if (rescuedDrivers.length === 0) {
              const priorCustTurns = this.history
                .slice(0, -1)
                .filter((h) => h.role === 'customer')
                .slice(-5)
                .reverse()
              for (const h of priorCustTurns) {
                const hits = filterRescued(extractDriverOrdersFromText(h.text, true))
                if (hits.length > 0) {
                  rescuedDrivers = hits
                  break
                }
              }
            }
            if (rescuedDrivers.length === 0) {
              const priorKoreTurns = this.history
                .filter((h) => h.role === 'kore')
                .slice(-3)
                .reverse()
              for (const h of priorKoreTurns) {
                const km = /^(?:Got\s+it|Entendido|Perfect|Muy\s+bien|Claro|Anotado),\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+(?:\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ.]+)?)\./i.exec(
                  h.text.trim()
                )
                if (km && !isInvalidDriverPickupCustomerName(km[1].trim())) {
                  rescuedDrivers = [{ customer_name: km[1].trim() }]
                  break
                }
              }
            }
            if (rescuedDrivers.length > 0) {
              args.orders = rescuedDrivers
              toolsExecuted.push(`register_driver_pickup:rescued(${rescuedDrivers.map((d) => d.customer_name || d.order_code).join('+')})`)
            }
          }
        }
        if (!Array.isArray(args.orders) || args.orders.length === 0) {
          toolsExecuted.push('register_driver_pickup:missing_customer_name')
          guardOverrideReply =
            this.lang === 'en'
              ? 'Sure! What is the customer name on the pickup order?'
              : '¡Claro! ¿A nombre de quién está la orden para recoger?'
          continue
        }
        if (
          (!args.platform || /^other$/i.test(String(args.platform))) &&
          /\b(?:online|mobile|en\s+l[ií]nea|por\s+internet|website|p[aá]gina\s+web|app)\b/i.test(customerText)
        ) {
          args.platform = 'Tacos Gavilan'
        }
        if (
          Array.isArray(args.orders) &&
          args.orders.length > 0 &&
          args.confirm_pickup === undefined &&
          this.order.lines.length === 0 &&
          !flatActions.some((a) => a.tool === 'add_item') &&
          !/\b(?:otra\s+orden|another\s+order|second\s+order|segunda\s+orden|dos\s+órdenes|two\s+orders|also\s+order|tambi[eé]n\s+quiero|for\s+myself|para\s+m[ií])\b/i.test(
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
          if (
            autoResolvedRegularName &&
            normalizeKoreText(itemNameStr) === autoResolvedRegularName &&
            !/\b(?:otr[oa]s?|another|second|segund[oa]|dos|two|tres|three|\d+)\b/i.test(normTurnForGuards)
          ) {
            toolsExecuted.push(`add_item:blocked_dup_auto_regular(${itemNameStr})`)
            continue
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
          // v1.6.42 (#816): JAMÁS cobrar docena de tortillas (Dz. Tortillas Maiz/Harina $4.49) si el cliente NO dijo docena/dozen/dz/12/doce!
          if (
            /^dz\.?\s+tortillas?\b/i.test(itemNameStr.trim()) &&
            !/\b(?:docenas?|dozens?|dz|12|doce)\b/i.test(normTurnForGuards)
          ) {
            const wantsFlour = /\b(?:harina|flour)\b/i.test(normTurnForGuards)
            const wantsCorn = /\b(?:maiz|corn)\b/i.test(normTurnForGuards)
            if (wantsFlour && !wantsCorn) {
              itemNameStr = 'Orden Harina'
              args.item_name = 'Orden Harina'
              toolsExecuted.push('guard:dz_tortillas_to_orden_harina')
            } else if (wantsCorn && !wantsFlour) {
              itemNameStr = 'Tortilla de Maiz'
              args.item_name = 'Tortilla de Maiz'
              toolsExecuted.push('guard:dz_tortillas_to_tortilla_maiz')
            } else {
              this.pending = {
                kind: 'tortilla',
                rawDishName: 'Orden de Tortillas',
                quantity: Math.max(1, Number(args.quantity) || 1),
                askedAtMs: Date.now(),
              }
              toolsExecuted.push('guard:blocked_dz_tortillas_no_dozen')
              guardOverrideReply =
                this.lang === 'en'
                  ? 'Corn or flour tortillas for your order?'
                  : '¿Las prefiere de maíz o de harina?'
              continue
            }
          }
          // v1.7.0 (§D.4, #163 #30): "torta de huevo (con queso)" -> Torta de Huevo (+ Jack Cheese +$1.99), jamás Torta Huevos con Asada ni Torta Asada!
          if (
            /\btortas?\s+(?:de\s+)?huevos?\b|\begg\s+(?:and\s+cheese\s+)?tortas?\b/i.test(customerText) &&
            !/\b(?:asada|carne\s+asada|steak|beef|jam[oó]n|ham|chorizo|salchicha|sausage|pastor|pollo|chicken)\b/i.test(customerText) &&
            /^torta\b/i.test(itemNameStr.trim())
          ) {
            itemNameStr = 'Torta de Huevo'
            args.item_name = 'Torta de Huevo'
            if (
              /\b(?:con|with|y|and|add|extra)\s+(?:jack\s+)?(?:queso|cheese)|egg\s+and\s+cheese\b/i.test(customerText) &&
              !/\b(?:sin|no|without)\s+(?:queso|cheese)\b/i.test(customerText)
            ) {
              args.modifiers = mergeModifiersUnique(args.modifiers, ['Jack Cheese'])
              actionOpts = this.buildToolOpts(`${customerText} extra jack cheese`)
            }
            toolsExecuted.push('guard:egg_torta_exact_sku')
          }
          // v1.7.0 (§D.3): +3oz ($1.99) frijoles/arroz ADENTRO de quesadilla/mulita/burrito vs $2.49 side independiente!
          if (
            /^(?:beans|rice)$/i.test(itemNameStr.trim()) &&
            /\b(?:adentro|inside)\b/i.test(normTurnForGuards) &&
            !/\b(?:orden(?:es)?\s+de|side\s+of|aparte|on\s+the\s+side)\b/i.test(normTurnForGuards)
          ) {
            const targetEntree3oz = this.findTargetModifiableFoodLine()
            if (targetEntree3oz && /\b(?:quesadilla|mulita|burrito|torta)\b/i.test(targetEntree3oz.name)) {
              const isBeans3oz = /^beans$/i.test(itemNameStr.trim())
              const mod3ozLabel = isBeans3oz ? 'Beans (3oz)' : 'Rice (3oz)'
              const mod3ozGuid = isBeans3oz ? 'instore:mod:add_beans_3oz' : 'instore:mod:add_rice_3oz'
              this.order = {
                ...this.order,
                lines: this.order.lines.map((l) => {
                  if (l.lineId !== targetEntree3oz.lineId) return l
                  if (l.modifiers.some((m) => m.guid === mod3ozGuid)) return l
                  const nextMods = [
                    ...l.modifiers,
                    {
                      guid: mod3ozGuid,
                      name: mod3ozLabel,
                      groupGuid: 'instore:group:inside_addons',
                      groupName: 'Add Ons',
                      quantity: 1,
                      price: 1.99,
                      priceCents: 199,
                    },
                  ]
                  const nextUnitCents = l.unitPriceCents + 199
                  const nextTotalCents = nextUnitCents * l.quantity
                  return {
                    ...l,
                    modifiers: nextMods,
                    unitPriceCents: nextUnitCents,
                    unitPrice: nextUnitCents / 100,
                    lineTotalCents: nextTotalCents,
                    lineTotal: nextTotalCents / 100,
                  }
                }),
                version: (this.order.version || 0) + 1,
              }
              upgradedLineIdsInTurn.add(targetEntree3oz.lineId)
              hadSuccessfulMutation = true
              hadNonRemoveSuccess = true
              toolsExecuted.push(`guard:side_to_inside_3oz_199(${targetEntree3oz.lineId}:${mod3ozLabel})`)
              continue
            }
          }
          // v1.6.42 (#816) + v1.6.46 + v1.7.0 (§D.4): JAMÁS cobrar Beans ($2.49) cuando piden frasquitos/vasitos/pomitos/cuartitos/poquito/frijolitos/little cup de cortesía
          if (
            /^beans$/i.test(itemNameStr.trim()) &&
            /\b(?:frasquitos?|vasitos?|pomitos?|cuartitos?|poquitos?|botecitos?|cups?|little\s+(?:cup|side|container)|small\s+(?:cup|container)|container\s+pequen[ao]|cortes[ií]a|gratis|free|complimentary|frijolitos?|condimentos?)\b/i.test(normTurnForGuards) &&
            !/\b(?:orden(?:es)?\s+de|side\s+of\s+(?:refried\s+)?beans|refried|refrit[oa]s?)\b/i.test(normTurnForGuards)
          ) {
            itemNameStr = 'courtesy:item:frijol_de_la_olla'
            args.item_name = 'courtesy:item:frijol_de_la_olla'
            toolsExecuted.push('guard:frasquitos_beans_to_courtesy')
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
          // v1.6.38 (P1-4, #213): "una quesadilla regular" / "a regular quesadilla" sin carne propia JAMÁS hereda carne de un platillo anterior (ej. Mulita Asada -> Quesadilla Queso $5.49)!
          if (
            /^quesadilla\s+(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas)$/i.test(itemNameStr.trim()) &&
            priorMeatPending?.rawDishName?.toLowerCase().includes('quesadilla') !== true &&
            !/\b(?:mism[ao]|igual(?:es)?|same)\b/i.test(customerText)
          ) {
            const quesadillaClauses = customerText
              .split(/\b(?:y|e|and|plus|tambi[eé]n|also|luego|then)\b|[,;]+/i)
              .map((c) => c.trim())
              .filter((c) => /\bquesadillas?\b/i.test(c))
            const qClause = quesadillaClauses.length > 0 ? quesadillaClauses.join(' ') : customerText
            if (
              /\bquesadillas?\b/i.test(qClause) &&
              /\b(?:regular(?:es)?|plain|normal(?:es)?|sencill[oa]s?)\b/i.test(qClause) &&
              extractCanonicalMeats(qClause).length === 0
            ) {
              itemNameStr = 'Quesadilla Queso'
              args.item_name = 'Quesadilla Queso'
              toolsExecuted.push('guard:quesadilla_regular_no_inherited_meat(Quesadilla Queso)')
            }
          }
          // v1.6.38 (P1-4, #243): "poco arroz" / "light rice" en add_item -> nota "Poco arroz" y limpiar [No Rice] contradictorio
          if (
            /\b(?:poco|poquito|menos|light|easy|less)\s+(?:de\s+)?(?:arroz|rice)\b/i.test(customerText) &&
            !/\b(?:sin|no|without|nada\s+de)\s+(?:arroz|rice)\b/i.test(customerText) &&
            /\b(?:burrito|plato|taco\s+plate|huevos)\b/i.test(itemNameStr)
          ) {
            args.notes = appendNoteUnique(args.notes, 'Poco arroz')
            if (Array.isArray(args.modifiers)) {
              args.modifiers = args.modifiers.filter((m) => !/^no\s+rice$/i.test(normalizeKoreText(String(m))))
            }
          }
          // v1.7.5 (Fix #9c — 155433): Tortas, Quesadillas, Mulitas, Sopes, Super Nachos y Tacos sueltos JAMÁS llevan arroz en su receta
          if (
            /\b(?:torta|quesadilla|mulita|sope|nachos)\b/i.test(itemNameStr) ||
            (/\btacos?\b/i.test(itemNameStr) && !/\b(?:plate|plato)\b/i.test(itemNameStr))
          ) {
            if (typeof args.notes === 'string' && /\b(?:arroz|rice)\b/i.test(args.notes)) {
              const cleanedNotes = args.notes
                .split(/\s*(?:[;|—]|,(?!\s*\d))\s*/)
                .map((seg) => {
                  const s = seg.trim()
                  if (/^(?:con\s+|with\s+)?(?:poco|poquito|menos|light|easy|less)\s+(?:de\s+)?(?:arroz|rice)\s+(?:y|and)\s+(?:pocos?\s+|light\s+)?(?:frijol(?:es)?|beans?)$/i.test(s)) {
                    return /beans?/i.test(s) ? 'Light beans' : 'Pocos frijoles'
                  }
                  return s
                    .replace(/\b(?:con\s+|with\s+)?(?:poco|poquito|menos|mucho|extra|sin|no|light|easy|less|without)?\s*(?:de\s+)?(?:arroz|rice)\b/gi, ' ')
                    .replace(/^(?:y|and|con|with)\b|\b(?:y|and|con|with)$/gi, ' ')
                    .replace(/\s{2,}/g, ' ')
                    .trim()
                })
                .filter((seg) => seg.length >= 3 && !/\b(?:arroz|rice)\b/i.test(seg))
                .join('; ')
                .trim()
              if (cleanedNotes !== args.notes.trim()) {
                args.notes = cleanedNotes
                toolsExecuted.push('guard:stripped_rice_note_on_riceless_add')
              }
            }
            if (Array.isArray(args.modifiers)) {
              args.modifiers = args.modifiers.filter(
                (m) => !/^(?:no|light|easy|extra|sin|poco)\s+(?:rice|arroz)$/i.test(normalizeKoreText(String(m)))
              )
            }
          }
          if (isSuperNachosName(itemNameStr)) {
            const nachoClause =
              totalAddItemActions === 1 ? customerText : extractScopedItemClause(customerText, itemNameStr) || customerText
            const parsedNachoAdd = parseDishPlacementFromText(nachoClause, 'nachos', null, false)
            const curMods = Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
            const hasQuesoChoice = curMods.some((m) => /queso\s+on\s+the\s+(?:chips|side)/i.test(m))
            if (parsedNachoAdd.specified) {
              const quesoMod = resolveNachosQuesoModifier(parsedNachoAdd.onSide, parsedNachoAdd.onTopOrInside)
              args.modifiers = Array.isArray(args.modifiers)
                ? args.modifiers.filter((m) => !/^queso\s+on\s+the\s+(?:chips|side)$/i.test(normalizeKoreText(String(m))))
                : []
              args.modifiers = mergeModifiersUnique(args.modifiers, [quesoMod])
              const protectedNacho = new Set([...parsedNachoAdd.onSide, ...parsedNachoAdd.onTopOrInside])
              args.modifiers = (args.modifiers as string[]).filter((m) => {
                const mn = normalizeKoreText(String(m))
                if (mn === 'no cheese' && protectedNacho.has('cheese') && !parsedNachoAdd.excluded.includes('cheese')) return false
                if (mn === 'no sour cream' && protectedNacho.has('sour_cream') && !parsedNachoAdd.excluded.includes('sour_cream')) return false
                if (mn === 'no guacamole' && protectedNacho.has('guacamole') && !parsedNachoAdd.excluded.includes('guacamole')) return false
                return true
              })
              const builtN = buildPlacementNotes(parsedNachoAdd.onSide, parsedNachoAdd.onTopOrInside, 'nachos')
              if (builtN.sideNote || builtN.insideNote) {
                args.notes = mergePlacementIntoNotes(
                  typeof args.notes === 'string' ? args.notes : undefined,
                  builtN.sideNote,
                  builtN.insideNote
                )
              }
            } else if (!hasQuesoChoice) {
              args.modifiers = mergeModifiersUnique(args.modifiers, ['Queso on the chips'])
            }
          }
          const addBurritoKind = detectBurritoPlacementKind(itemNameStr)
          if (addBurritoKind) {
            const burritoClause =
              totalAddItemActions === 1 ? customerText : extractScopedItemClause(customerText, itemNameStr) || customerText
            const parsedBurritoAdd = parseDishPlacementFromText(burritoClause, addBurritoKind, null, false)
            if (parsedBurritoAdd.specified && (parsedBurritoAdd.onSide.length > 0 || parsedBurritoAdd.onTopOrInside.length > 0)) {
              const protectedBurr = new Set([...parsedBurritoAdd.onSide, ...parsedBurritoAdd.onTopOrInside])
              if (Array.isArray(args.modifiers)) {
                args.modifiers = args.modifiers.filter((m) => {
                  const mn = normalizeKoreText(String(m))
                  if (mn === 'no rice' && protectedBurr.has('rice') && !parsedBurritoAdd.excluded.includes('rice')) return false
                  if (mn === 'no beans' && protectedBurr.has('beans') && !parsedBurritoAdd.excluded.includes('beans')) return false
                  if (mn === 'no cheese' && protectedBurr.has('cheese') && !parsedBurritoAdd.excluded.includes('cheese')) return false
                  if (mn === 'no sour cream' && protectedBurr.has('sour_cream') && !parsedBurritoAdd.excluded.includes('sour_cream')) return false
                  if (mn === 'no guacamole' && protectedBurr.has('guacamole') && !parsedBurritoAdd.excluded.includes('guacamole')) return false
                  return true
                })
              }
              const builtB = buildPlacementNotes(parsedBurritoAdd.onSide, parsedBurritoAdd.onTopOrInside, addBurritoKind)
              if (builtB.sideNote || builtB.insideNote) {
                args.notes = mergePlacementIntoNotes(
                  typeof args.notes === 'string' ? args.notes : undefined,
                  builtB.sideNote,
                  builtB.insideNote
                )
              }
            }
          }
          // Preservar nota de hielo en bebidas frías por cláusula local (Orden #714 + v1.6.37 SH-1 multi-ítem)
          if (COLD_DRINK_LINE_RE.test(itemNameStr)) {
            const drinkScopedClause =
              totalAddItemActions === 1 ? customerText : extractScopedItemClause(customerText, itemNameStr)
            const scopedIceNote =
              (drinkScopedClause ? extractIceNote(drinkScopedClause) : null) ||
              (totalColdDrinkAddActions === 1 ? turnIceNote : null)
            if (scopedIceNote) {
              args.notes = appendNoteUnique(args.notes, scopedIceNote)
            }
          }
          // Notas operativas reales de #6 LA Central (En un plato / En otro plato 13x, Tacos plain 23x, Split-Order 31x)
          if (
            !ANY_DRINK_LINE_RE.test(itemNameStr) &&
            (/\b(?:en\s+otro\s+plato|en\s+otra\s+bolsa|separate\s+(?:plate|bag))\b/i.test(customerText) ||
              isSeparatePlateAddTurn)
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
            /\b(?:plain|(?:(?:solo|solamente|pur[oa]|nom[aá]s|no\s+m[aá]s|nada\s+m[aá]s)\s+(?:con\s+)?|(?<!\b(?:uno|una|dos|tres|cuatro|cinco|\d+|otro|otra|un\s+poco|con|tacos?|burritos?|tortas?|sopes?|mulitas?|quesadillas?)\s+)m[aá]s\s+con\s+)(?:(?:la|the)\s+)?(?:carne|meat)|just\s+(?:meat|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas))\b/i.test(
              customerText
            )
          ) {
            args.notes = appendNoteUnique(args.notes, 'Solo carne (plain)')
          }
          // v1.8.1 (Fix 152158 "most spiciest hot sauce inside the quesadilla"): Salsa Roja es oficialmente la salsa más picosa de Tacos Gavilan
          if (
            !ANY_DRINK_LINE_RE.test(itemNameStr) &&
            (/\b(?:(?:most\s+)?spiciest|hottest)\s+(?:hot\s+)?(?:sauce|salsa)\b|\b(?:salsa|chile)\s+m[aá]s\s+(?:picos[oa]|picante|brav[oa])\b/i.test(
              customerText
            )) &&
            !(Array.isArray(args.modifiers) && args.modifiers.some((m) => /salsa\s+(?:roja|verde)/i.test(String(m))))
          ) {
            args.modifiers = mergeModifiersUnique(args.modifiers, ['Salsa Roja'])
          }
          // v1.8.1 (Fix 152158 "add your most spiciest hot sauce inside the quesadilla"): preservar colocación Inside/Adentro
          if (
            /\b(?:quesadilla|burrito|mulita|torta)\b/i.test(itemNameStr) &&
            /\b(?:inside(?:\s+the\s+[a-z]+)?|adentro|por\s+dentro)\b/i.test(customerText) &&
            !/\b(?:on\s+the\s+side|aparte|al\s+lado)\b/i.test(customerText) &&
            Array.isArray(args.modifiers) &&
            args.modifiers.some((m) => /\b(?:salsa|jalape[nñ]|onion|cebolla|cilantro)\b/i.test(String(m)))
          ) {
            const cleanPrior = typeof args.notes === 'string'
              ? args.notes
                  .replace(/\b(?:hot\s+sauce|salsa|picante)\s+(?:inside|adentro)\b/gi, '')
                  .replace(/\b(?:most\s+)?spiciest\s*(?:\(\s*\))?\s*(?:inside)?\b/gi, '')
                  .replace(/\(\s*\)/g, '')
                  .trim()
              : ''
            args.notes = appendNoteUnique(cleanPrior, this.lang === 'en' ? 'Inside' : 'Adentro')
          }
          // v1.6.0: line.subOrder se estampa automáticamente dentro de toolAddItem desde state.activeSubOrder (cero [Orden N] en notes).
        }
        // Guardia Orden #672 + v1.6.51 (#1080 ec10e772): "cinco tacos de cabeza en un plato", "en otro plato tres tacos más"
        // o ASR truncado "plato uno de asada y uno de buche" tras tacos sueltos = tacos sueltos empacados, JAMÁS Taco Plate ni Plato <Carne>!
        const rawPreTp = String(args.item_name || args.name || '').trim()
        const isPlateComboCandidate =
          /^(?:taco\s+plate|plato\s+(?:de\s+)?(?:asada|pollo|pastor|buche|cabeza|lengua|carnitas|chorizo|milanesa|jam[oó]n))$/i.test(
            rawPreTp
          )
        const cartHasLooseTacos = this.order.lines.some(
          (l) => /^taco\b/i.test(l.name) && !/^taco\s+plate\b/i.test(l.name)
        )
        const isTruncatedLeadingPlatePackaging =
          cartHasLooseTacos &&
          /^\s*platos?\b(?!\s+(?:de|con|of|with)\b)/i.test(customerText) &&
          extractCanonicalMeats(customerText).length >= 1
        const isPackagingPlateTurn =
          /\b(?:en\s+(?:un|el|otro|un\s+solo|el\s+mismo)\s+plato|en\s+platos?\s+separados?|puestos?\s+en\s+(?:un|otro)\s+plato|on\s+(?:a|one|the\s+same|a\s+separate)\s+plate)\b/i.test(
            customerText
          ) || isTruncatedLeadingPlatePackaging
        const explicitlyAskedTacoPlate =
          /\b(?:taco\s+plate|plato\s+de\s+(?:tres\s+|3\s+)?(?:tacos?|asada|pollo|pastor|buche|cabeza|lengua|carnitas|chorizo|milanesa|jam[oó]n)|con\s+arroz\s+y\s+frijol|with\s+rice\s+and\s+beans|combo)\b/i.test(
            customerText
          )
        if (isPlateComboCandidate && isPackagingPlateTurn && !explicitlyAskedTacoPlate) {
          const modsArr = Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
          const skuMeats = /^taco\s+plate$/i.test(rawPreTp) ? [] : extractCanonicalMeats(rawPreTp)
          const detectedMeats =
            skuMeats.length === 1 ? skuMeats : extractCanonicalMeats(`${customerText} ${modsArr.join(' ')}`)
          const customerAskedTortilla = /\b(?:ma[ií]z|corn|harina|flour|mitad\s+y\s+mitad|half)\b/i.test(customerText)
          const cleanModsForLooseTaco = (rawMods: string[]) =>
            rawMods.filter(
              (m) =>
                !/\btaco\b/i.test(m) &&
                (customerAskedTortilla || !/\b(?:corn|flour)\s+tortillas?\b|\bhalf\s+flour\/corn\b|\bno\s+tortillas?\b/i.test(m))
            )
          const extractScopedMeatQty = (meatLabel: string): number => {
            const mn = normalizeKoreText(meatLabel)
            const mp =
              mn === 'pollo'
                ? '(?:pollo|chicken)'
                : mn === 'asada'
                  ? '(?:carne\\s+asada|asada|steak|beef)'
                  : mn === 'pastor'
                    ? '(?:al\\s+pastor|pastor)'
                    : mn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            const sm = new RegExp(
              `\\b(\\d+|un[oa]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)\\s+(?:tacos?\\s+)?(?:(?:de|al)\\s+)?${mp}\\b`,
              'i'
            ).exec(normTurnForGuards)
            if (!sm) return 0
            const q = NUMBER_WORD_MAP[sm[1].toLowerCase()] ?? Number.parseInt(sm[1], 10)
            return Number.isFinite(q) && q >= 1 ? q : 0
          }
          const packNote =
            /\b(?:en\s+otro\s+plato|separate\s+plate)\b/i.test(customerText) || isTruncatedLeadingPlatePackaging
              ? 'En otro plato'
              : 'En un plato'
          if (detectedMeats.length === 1) {
            const targetMeat = detectedMeats[0]
            args.item_name = `Taco ${targetMeat}`
            const scopedQty = extractScopedMeatQty(targetMeat)
            const rescuedTacoQty = scopedQty >= 1 ? scopedQty : extractExplicitQuantityNearDish(customerText, 'Taco')
            args.quantity = Math.max(1, rescuedTacoQty >= 1 ? rescuedTacoQty : Number(args.quantity) || 1)
            args.modifiers = cleanModsForLooseTaco(modsArr)
            args.notes = appendNoteUnique(args.notes, packNote)
            toolsExecuted.push(`guard:packaging_plate_to_taco(${args.quantity}x ${args.item_name})`)
          } else if (detectedMeats.length >= 2 && /^taco\s+plate$/i.test(rawPreTp)) {
            const firstMeat = detectedMeats[0]
            const firstQty = Math.max(1, extractScopedMeatQty(firstMeat) || 1)
            args.item_name = `Taco ${firstMeat}`
            args.quantity = firstQty
            args.modifiers = cleanModsForLooseTaco(modsArr)
            args.notes = appendNoteUnique(args.notes, packNote)
            toolsExecuted.push(`guard:packaging_plate_to_taco(${firstQty}x ${args.item_name})`)
            for (const extraMeat of detectedMeats.slice(1)) {
              const extraQty = Math.max(1, extractScopedMeatQty(extraMeat) || 1)
              const extraRes = applyKoreTool(
                this.order,
                this.menu,
                'add_item',
                { item_name: `Taco ${extraMeat}`, quantity: extraQty, modifiers: [], notes: packNote },
                actionOpts
              )
              if ((extraRes.result as Record<string, unknown>).ok === true) {
                this.order = extraRes.state
                hadSuccessfulMutation = true
                hadNonRemoveSuccess = true
                toolsExecuted.push(`guard:packaging_plate_to_taco(${extraQty}x Taco ${extraMeat})`)
              }
            }
          }
        }
        normalizeTacoPlateItemArgs(args, customerText)

        // Bloquear alucinación o duplicado de café si ya existe café en carrito (#10 + v1.6.44 ff580c36)
        const rawItemPreNorm = normalizeKoreText(String(args.item_name || args.name || ''))
        const rawItemPre = String(args.item_name || args.name || '')
        const existingCoffeePre = [...this.order.lines]
          .reverse()
          .find((l) => {
            const ln = normalizeKoreText(l.name)
            return /\b(?:coffee|cafe)\b/.test(ln) && !/^olla\s+cafe\b/.test(ln)
          })
        const coffeeAdditiveTurn = /\b(?:otro|otra|another|mas|more|second|segund[ao]|also|tambien|(?:\d+|dos|tres|cuatro|cinco|two|three|four|five)\s+(?:cafes?|coffees?))\b/i.test(
          normTurnForGuards
        )
        const coffeeReplaceTurn =
          /\b(?:caf[eé]s?|coffees?|de\s+(?:la\s+)?olla)\b/i.test(normTurnForGuards) &&
          /\b(?:pero|instead|en\s+vez|actually|mejor|make\s+it|switch|change|cambia|cambiar)\b/i.test(normTurnForGuards)
        if (existingCoffeePre && /\b(?:coffee|cafe)\b/.test(rawItemPreNorm) && !/^olla\s+cafe\b/.test(rawItemPreNorm)) {
          if (!/\b(?:cafe|coffee)\b/.test(normTurnForGuards) && !coffeeAdditiveTurn) {
            toolsExecuted.push('add_item:blocked_dup_coffee')
            continue
          }
          if (coffeeReplaceTurn && !coffeeAdditiveTurn) {
            toolName = 'update_item'
            args.line_id = (this.pending?.kind === 'coffee_condiments' && this.pending.lineId) || existingCoffeePre.lineId
            args.item_name = rawItemPre
            delete args.quantity
            delete args.name
            toolsExecuted.push(`add_item:rewrote_coffee_replace(${args.line_id}:${rawItemPre})`)
          }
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
          (MEAT_ONLY_BURRITO_CUE_RE.test(customerText) || NO_RICE_NO_BEANS_BURRITO_CUE_RE.test(customerText)) &&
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
        const scopedFoodClause =
          totalAddItemActions === 1 ? customerText : extractScopedItemClause(customerText, curItemForRescue)
        const rescuedFromNotes =
          typeof args.notes === 'string' && args.notes.trim()
            ? extractTurnExplicitModifiersForItem(args.notes, curItemForRescue, curMenuForRescue)
            : []
        const rescuedFromTurn = scopedFoodClause
          ? extractTurnExplicitModifiersForItem(scopedFoodClause, curItemForRescue, curMenuForRescue)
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
        // Rescate multi-ítem "con todo" / "with everything" acotado a la cláusula del platillo (Opción 1 + v1.6.37 SH-1)
        const conTodoScopeText = scopedFoodClause || (totalAddItemActions === 1 ? customerText : '')
        const itemHasConTodoOrOnionsOnly =
          Array.isArray(args.modifiers) &&
          args.modifiers.some((m) => /\b(?:onions?\s*(?:&|and)\s*cilantro|con\s+todo|cebolla\s+y\s+cilantro)\b/i.test(String(m))) &&
          !args.modifiers.some((m) => /\b(?:salsa\s+verde|salsa\s+roja|sin\s+salsa|no\s+salsa)\b/i.test(String(m)))
        if (
          !/\bnachos?\b/i.test(curItemForRescue) &&
          !ANY_DRINK_LINE_RE.test(curItemForRescue) &&
          !/^(?:flan|cheesecake|guacamole|chips|rice|beans|side\s+order)/i.test(normalizeKoreText(curItemForRescue)) &&
          !/\b(?:aparte|on\s+the\s+side|al\s+lado)\b/i.test(conTodoScopeText || customerText) &&
          (/\b(?:con\s+todo|with\s+everything|everything\s+on\s+it|all\s+the\s+way|todo\s+incluido)\b/i.test(conTodoScopeText) ||
            (/\b(?:con\s+todo|with\s+everything|everything\s+on\s+it|all\s+the\s+way|todo\s+incluido)\b/i.test(customerText) &&
              itemHasConTodoOrOnionsOnly)) &&
          !/\b(?:salsa\s+verde|salsa\s+roja|green\s+(?:salsa|sauce)|red\s+(?:salsa|sauce)|sin\s+salsa|no\s+salsa)\b/i.test(
            conTodoScopeText || customerText
          )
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

        // Inferir tier Regular/Super cuando el cliente enumera receta (#605/#609/#724), es sin carne, o excluye crema/guac (Opción A v1.6.56)
        const rawItem = String(args.item_name || args.name || '')
        const modsNow = Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
        const inferred = inferBurritoTierFromRecipe(rawItem, modsNow, customerText, prevTierAskCount)
        const exclSuper = !inferred.tier && inferSuperFromExcludedSuperOnlyMod(rawItem, modsNow, customerText)
        const effectiveTier = inferred.tier || (exclSuper ? 'super' : null)
        const llmRequestedTierClarify = parsed.clarify?.kind === 'tier'
        if (effectiveTier) {
          if (inferred.extraMods.length > 0) {
            args.modifiers = mergeModifiersUnique(args.modifiers, inferred.extraMods)
          }
          if (effectiveTier === 'super' && !/\bsuper\b/i.test(rawItem)) {
            args.item_name = `Super ${rawItem}`
          }
          actionOpts = this.buildToolOpts(`${customerText} ${effectiveTier}`)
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
        const priorAnchoredMeats = priorMeatPending ? extractCanonicalMeats(`${priorMeatPending.meat || ''} ${priorMeatPending.rawDishName || ''}`) : []
        if (priorMeatPending && priorMeatPending.kind === 'meat' && priorAnchoredMeats.length === 0 && extractCanonicalMeats(finalItem).length > 0 && !this.isMeatlessMenuItem(finalItem)) {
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
            hadNonClarifyFailure = true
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
        // v1.6.54 (#10 10:12 AM): jamás inventar Torta/Burrito/Taco cuando el cliente solo dijo una carne suelta ("asada") sin platillo ni pending!
        const turnIsBareMeatOnlyForAdd =
          /^(?:(?:si|yes|yeah|de|con|of|a|an|un|una)\s+)?(?:carne\s+asada|al\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|steak)[.!?]*$/i.test(normTurnForGuards)
        if (turnIsBareMeatOnlyForAdd && !priorMeatPending && !priorTierPending && extractCanonicalMeats(finalItem).length > 0 && !this.isMeatlessMenuItem(finalItem)) {
          const bMeat = extractCanonicalMeats(finalItem)[0]
          this.pending = { kind: 'dish_for_meat', rawDishName: bMeat, meat: bMeat, quantity: 1, askedAtMs: Date.now() }
          pendingCreatedInTurn = true
          hadToolFailure = true
          hadNonClarifyFailure = true
          toolsExecuted.push(`guard:blocked_invented_dish_for_bare_meat(${finalItem})`)
          if (!guardOverrideReply) {
            guardOverrideReply = this.lang === 'en'
              ? `What dish would you like with ${bMeat.toLowerCase()} — tacos, a burrito, torta, or quesadilla?`
              : `¿Qué platillo le gustaría de ${bMeat.toLowerCase()}: tacos, burrito, torta o quesadilla?`
          }
          continue
        }
        // Guardia v1.6.8 (#580/#606): JAMÁS agregar Flan/Cheesecake si el cliente no mencionó postre/flan/cheesecake/plan en este turno
        // (ni respondió afirmativamente justo después de que Kora ofreciera postres).
        const finalItemNormForDessert = normalizeKoreText(finalItem)
        const isDessertSku =
          /\b(?:flan|cheesecake)\b/i.test(finalItemNormForDessert)
        if (isDessertSku) {
          const prevKoreText = [...this.history].reverse().find((h) => h.role === 'kore')?.text || ''
          const koreOfferedDessert = /\b(?:flan|cheesecake|postres?|desserts?)\b/i.test(prevKoreText)
          const affReply = /^(?:s[ií]|si|yes|yeah|yep|ok|okay|claro|por\s+favor|please|dale|uno|una|one|ese|esa|that\s+one)[.!?\s]*$/i.test(customerText.trim())
          const strictPendingOpen = this.pending?.kind === 'tier' || this.pending?.kind === 'drink_size'
          const dessertCueInTurn = strictPendingOpen
            ? /\b(?:un[ao]?|dos|tres|\d+|a|an|one|two|three)\s+(?:flans?|flanes|cheesecake|cheese\s*cakes?|pay\s+de\s+queso|pie\s+de\s+queso)\b/i.test(customerText)
            : /\b(?:flans?|flanes|plan(?:es)?|cheesecake|cheese\s*cakes?|pay\s+de\s+queso|pie\s+de\s+queso|postres?|desserts?|dulce)\b/i.test(customerText)
          if (!dessertCueInTurn && (strictPendingOpen || !(koreOfferedDessert && affReply))) {
            hadToolFailure = true
            hadNonClarifyFailure = true
            toolsExecuted.push(`guard:blocked_hallucinated_dessert(${finalItem})`)
            if (!guardOverrideReply) {
              guardOverrideReply =
                this.lang === 'en'
                  ? "Sorry, I didn't catch that — could you repeat what you'd like to order?"
                  : 'Disculpe, no le escuché bien — ¿me repite qué le gustaría ordenar?'
            }
            continue
          }
        }
        const finalMenuItem = this.findMenuItem(finalItem)
        let mods = stripRedundantCheeseModifier(finalItem, rawMods, customerText, finalMenuItem)
        // v1.7.2 (a890d95d): enriquecer opciones de preparación oficiales $0.00 (ej. "Sope Dorado", "Tortilla Dorada")
        // cuando el LLM las omitió en un turno de 1 solo platillo y el menú real de la sucursal sí soporta esa opción.
        if (totalAddItemActions === 1 && finalMenuItem) {
          const validPrepOpts = new Set<string>()
          for (const g of finalMenuItem.modifierGroups) {
            for (const o of g.options) {
              if (/^(?:sope\s+dorado|tortilla\s+dorada|pan\s+dorado|carne\s+dorada|tortilla\s+no\s+grasa|carne\s+no\s+grasa|partido\s+en\s+dos|partido\s+4)$/i.test(o.name.trim())) {
                validPrepOpts.add(normalizeKoreText(o.name))
              }
            }
          }
          if (validPrepOpts.size > 0) {
            const extractedPreps = extractTurnExplicitModifiersForItem(customerText, finalItem, finalMenuItem).filter((m) =>
              validPrepOpts.has(normalizeKoreText(m))
            )
            if (extractedPreps.length > 0) {
              const beforeLen = mods.length
              mods = mergeModifiersUnique(mods, extractedPreps)
              if (mods.length > beforeLen) {
                toolsExecuted.push(`enrich:prep_mods(${extractedPreps.join('+')})`)
              }
            }
          }
        }
        const isSideOrderCarneAdd = normalizeKoreText(finalItem) === 'side order carne'
        if (isSideOrderCarneAdd) {
          const splitMeat = splitSideOrderMeatModifiers(mods)
          mods = splitMeat.remaining
          const inferredSideMeat = splitMeat.meat || extractSideOrderCarneMeat(String(args.notes || '')) || extractSideOrderCarneMeat(customerText)
          if (inferredSideMeat && extractCanonicalMeats(String(args.notes || '')).length === 0) {
            args.notes = appendNoteUnique(typeof args.notes === 'string' ? args.notes : undefined, inferredSideMeat)
          }
        }
        if (Array.isArray(args.modifiers)) args.modifiers = mods
        const guardMsg = this.guardItemArgs(finalItem, qty, mods)
        if (guardMsg) {
          if (!guardOverrideReply) guardOverrideReply = guardMsg
          hadToolFailure = true
          if (!this.pending) hadNonClarifyFailure = true
          if (this.pending) pendingCreatedInTurn = true
          continue
        }

        // Corrección inmediata o reafirmación de cantidad en turnos multi-ítem (#1401: 2->3 Champurrado; 08:16 AM: 4->4 Super Burrito Asada!)
        const isAdditiveMultiTurn =
          /^(?:y|and|plus|tambi[eé]n|also)\s+/i.test(normTurnForGuards) || ADDITIVE_QTY_CUE_RE.test(normTurnForGuards)
        // v1.6.45 (131646): "Sí, los tacos vienen plain" / "son solos" actualiza línea existente en vez de triplicar tacos!
        const isPlainDescriptorTurn =
          /\b(?:vienen?|son|est[aá]n|are|make\s+(?:them|those)|keep\s+(?:them|those))\s+(?:plain|solos?|sin\s+(?:nada|condimentos|salsa))\b/i.test(
            normTurnForGuards
          )
        const matchingPlainLine =
          isPlainDescriptorTurn && !isAdditiveMultiTurn
            ? [...this.order.lines].reverse().find((l) => normalizeKoreText(l.name) === normalizeKoreText(finalItem))
            : undefined
        if (matchingPlainLine) {
          toolName = 'update_item'
          args.line_id = matchingPlainLine.lineId
          args.notes = appendNoteUnique(matchingPlainLine.notes, 'Solo carne (plain)')
          delete args.item_name
          delete args.name
          delete args.quantity
          delete args.modifiers
          upgradedLineIdsInTurn.add(matchingPlainLine.lineId)
          toolsExecuted.push(`add_item:rewrote_plain_to_update(${matchingPlainLine.lineId})`)
        } else {
        const prevLastAddedLine = prevLastAddedLineIdBeforeTurn
          ? this.order.lines.find((l) => l.lineId === prevLastAddedLineIdBeforeTurn)
          : undefined
        const statedQtyNearDish = extractExplicitQuantityNearDish(customerText, finalItem)
        const isSameQtyReaffirm =
          Boolean(prevLastAddedLine) &&
          (qty === prevLastAddedLine!.quantity ||
            (qty < prevLastAddedLine!.quantity && statedQtyNearDish === prevLastAddedLine!.quantity))
        const sideMeatMissingOnPrev =
          prevLastAddedLine &&
          normalizeKoreText(prevLastAddedLine.name) === 'side order carne' &&
          extractCanonicalMeats(prevLastAddedLine.notes || '').length === 0
        const sideMeatForPrev = sideMeatMissingOnPrev
          ? extractSideOrderCarneMeat(String(args.notes || '')) || extractSideOrderCarneMeat(customerText)
          : null
        if (
          prevLastAddedLine &&
          Date.now() - prevLastAddedAtMsBeforeTurn <= 30_000 &&
          !upgradedLineIdsInTurn.has(prevLastAddedLine.lineId) &&
          normalizeKoreText(prevLastAddedLine.name) === normalizeKoreText(finalItem) &&
          sideMeatMissingOnPrev &&
          sideMeatForPrev &&
          !isAdditiveMultiTurn
        ) {
          toolName = 'update_item'
          args.line_id = prevLastAddedLine.lineId
          args.notes = appendNoteUnique(prevLastAddedLine.notes, sideMeatForPrev)
          delete args.item_name
          delete args.name
          delete args.modifiers
          upgradedLineIdsInTurn.add(prevLastAddedLine.lineId)
          toolsExecuted.push(`add_item:attach_side_carne_meat(${prevLastAddedLine.lineId}:${sideMeatForPrev})`)
        } else if (
          prevLastAddedLine &&
          Date.now() - prevLastAddedAtMsBeforeTurn <= 30_000 &&
          !upgradedLineIdsInTurn.has(prevLastAddedLine.lineId) &&
          !isAdditiveMultiTurn &&
          qty === 1 &&
          prevLastAddedLine.quantity === 1 &&
          normalizeKoreText(prevLastAddedLine.name).replace(/^super\s+/, '') === normalizeKoreText(finalItem).replace(/^super\s+/, '') &&
          /^super\s+/i.test(prevLastAddedLine.name) !== /^super\s+/i.test(finalItem) &&
          /^(?:(?:una|un|uno|one)\s+(?:de\s+)?|(?:la|el|the)\s+)?(regular|super)(?:\s+one)?[.!?]*$/i.test(normTurnForGuards)
        ) {
          toolName = 'update_item'
          args.line_id = prevLastAddedLine.lineId
          args.replace_item_name = finalItem
          delete args.item_name
          delete args.name
          upgradedLineIdsInTurn.add(prevLastAddedLine.lineId)
          toolsExecuted.push(`add_item:tier_replace_prev(${prevLastAddedLine.lineId}->${finalItem})`)
        } else if (
          prevLastAddedLine &&
          totalAddItemActions === 1 &&
          Date.now() - prevLastAddedAtMsBeforeTurn <= 4_500 &&
          !upgradedLineIdsInTurn.has(prevLastAddedLine.lineId) &&
          normalizeKoreText(prevLastAddedLine.name) === normalizeKoreText(finalItem) &&
          lineModNoteFingerprint(mods, args.notes) === lineModNoteFingerprint(prevLastAddedLine.modifiers, prevLastAddedLine.notes) &&
          (qty >= prevLastAddedLine.quantity || isSameQtyReaffirm) &&
          !isAdditiveMultiTurn &&
          !isSeparatePlateAddTurn
        ) {
          if (isSameQtyReaffirm) {
            // Fix v1.6.11 (872b83cf "luchador"): exigir mención del platillo/carne o reafirmación real antes de fingir éxito sobre ruido!
            const finalTokens = normalizeKoreText(finalItem)
              .split(/\s+/)
              .filter((w) => w.length >= 4 && !/^(?:super|regular|medium|large|meat|only)$/.test(w))
            const turnMentionsDishOrMeat =
              finalTokens.some((tok) => normTurnForGuards.includes(tok.slice(0, Math.max(4, tok.length - 1)))) ||
              extractCanonicalMeats(customerText).length > 0 ||
              /\b(?:s[ií]|si|yes|yeah|yep|mism[oa]|igual|exacto|correct[oa]?|same|that\s+one|as[ií]\s+est[aá]|ese|esa)\b/i.test(
                normTurnForGuards
              )
            if (!turnMentionsDishOrMeat) {
              const itemAlreadyInCartNow = this.order.lines.some(
                (l) => normalizeKoreText(l.name) === normalizeKoreText(finalItem)
              )
              const turnHasCloseOrConfirm =
                DONE_PHRASE_RE.test(customerText) ||
                RECAP_DONE_CUE_RE.test(customerText) ||
                BARE_NO_DRINK_REPLY_RE.test(customerText) ||
                THANKS_ONLY_RE.test(customerText) ||
                flatActions.some((a) => a.tool === 'confirm_order') ||
                (COLD_DRINK_LINE_RE.test(finalItem) &&
                  /\b(?:mediana?s?|medium|med|22\s*oz|grandes?|large|lg|32\s*oz|regular|normal)\b/i.test(normTurnForGuards))
              if (itemAlreadyInCartNow && turnHasCloseOrConfirm) {
                upgradedLineIdsInTurn.add(prevLastAddedLine.lineId)
                toolsExecuted.push(`guard:benign_phantom_dedup_noop(${finalItem})`)
                continue
              }
              hadToolFailure = true
              hadNonClarifyFailure = true
              toolsExecuted.push(`guard:blocked_phantom_dedup(${finalItem})`)
              if (!guardOverrideReply) {
                guardOverrideReply =
                  this.lang === 'en'
                    ? "Sorry, I didn't catch that — could you repeat what you'd like to order?"
                    : 'Disculpe, no le entendí bien — ¿me repite qué le gustaría ordenar?'
              }
              continue
            }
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
          (MEAT_ONLY_BURRITO_CUE_RE.test(customerText) || NO_RICE_NO_BEANS_BURRITO_CUE_RE.test(customerText)) &&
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
        // Switch determinista Super <-> Regular en update_item (v1.6.50 #879: "¿Me puede cambiar el super burrito de pollo y ser regular?")
        // Exige cantidad === 1 (o "all/both/todos/ambos"), ignora preguntas de verificación ("me agarró"), y limpia remove_modifiers no pedidos.
        const isVerifyQuestionTurn =
          /\b(?:me\s+(?:agarr[oó]|anot[oó]|puso|agreg[oó])|did\s+you\s+(?:get|put|add))\b/i.test(customerText) &&
          !/\b(?:cambi\w*|haz\w*|make|change|switch|turn|convert\w*)\b/i.test(customerText)
        const hasExplicitTargetSkuArg = Boolean(
          args.item_name || args.replace_item_name || args.new_item_name || args.variant
        )
        const canTierSwitchQty =
          Boolean(existingLine) &&
          (existingLine!.quantity === 1 || /\b(?:all|both|todos?|todas?|ambos?|las\s+dos|los\s+dos)\b/i.test(customerText))
        if (
          existingLine &&
          !isVerifyQuestionTurn &&
          !hasExplicitTargetSkuArg &&
          canTierSwitchQty &&
          /^(?:super\s+)?(?:burrito|quesadilla|mulita)\b/i.test(existingLine.name) &&
          !this.isMeatlessMenuItem(existingLine.name)
        ) {
          const explicitTierTargets: string[] = []
          const targetTierRe =
            /(?:(?:^|[,.!?]\s*)(?:(?:una|un|uno)\s+(?:de\s+)?|la|el|mejor|en|a)\s+|(?:y\s+ser|hacerl[oa]|hazl[oa]|ponl[oa]|make\s+(?:it|that)|change\s+(?:it|that)\s+to|switch\s+(?:it|that)\s+to|c[aá]mbial[oa]\s+a|a|en|to|into|ser)\s+)(?:a\s+|an\s+|el\s+|la\s+)?(regular|normal|sencill[ao]|super|supreme)\b(?!\s+(?:burritos?|quesadillas?|mulitas?)\b)/gi
          let tm: RegExpExecArray | null
          while ((tm = targetTierRe.exec(customerText)) !== null) {
            explicitTierTargets.push(tm[1].toLowerCase())
          }
          let targetTierRaw = explicitTierTargets.length > 0 ? explicitTierTargets[explicitTierTargets.length - 1] : ''
          if (!targetTierRaw) {
            const fallbackTierMatch =
              /\b(?:cambi\w*|haz\w*|make|change|switch|turn|convert\w*)[^.?!]{1,50}?\b(regular|normal|sencill[ao]|super|supreme)\b(?!\s+(?:burritos?|quesadillas?|mulitas?)\b)/i.exec(
                customerText
              )
            if (fallbackTierMatch) targetTierRaw = fallbackTierMatch[1].toLowerCase()
          }
          const wantsRegSwitch = /^(?:regular|normal|sencill[ao])$/.test(targetTierRaw)
          const wantsSuperSwitch = /^(?:super|supreme)$/.test(targetTierRaw)
          if (wantsRegSwitch && /^super\s+/i.test(existingLine.name)) {
            const regTarget = existingLine.name.replace(/^Super\s+/i, '').trim()
            if (this.findMenuItem(regTarget)) {
              args.replace_item_name = regTarget
              delete args.item_name
              upgradedLineIdsInTurn.add(existingLine.lineId)
              if (Array.isArray(args.remove_modifiers)) {
                const superOnlyExtraRe = /^burrito\b/i.test(regTarget)
                  ? /^(?:no\s+)?(?:jack\s+cheese|guacamole|sour\s+cream)$/i
                  : /^(?:no\s+)?(?:guacamole|sour\s+cream)$/i
                const filteredRem = args.remove_modifiers.filter((rm) => {
                  const rmNorm = normalizeKoreText(String(rm)).replace(/^\d+\s*x\s+/, '').trim()
                  if (superOnlyExtraRe.test(rmNorm)) return false
                  return isNegativeModifierGroundedInCustomerTurn(/^(?:no|sin|without)\s+/.test(rmNorm) ? rmNorm : `no ${rmNorm}`, customerText)
                })
                if (filteredRem.length === 0) {
                  delete args.remove_modifiers
                } else {
                  args.remove_modifiers = filteredRem
                }
              }
              actionOpts = this.buildToolOpts(`${customerText} regular`)
              toolsExecuted.push(`update_item:downgrade_regular(${existingLine.lineId}->${regTarget})`)
            }
          } else if (wantsSuperSwitch && !/^super\s+/i.test(existingLine.name)) {
            const superTarget = `Super ${existingLine.name.trim()}`
            if (this.findMenuItem(superTarget)) {
              args.replace_item_name = superTarget
              delete args.item_name
              upgradedLineIdsInTurn.add(existingLine.lineId)
              actionOpts = this.buildToolOpts(`${customerText} super`)
              toolsExecuted.push(`update_item:upgrade_super(${existingLine.lineId}->${superTarget})`)
            }
          }
        }
        // v1.6.56 (#685): separar por cláusula "inside" vs "on the side" ("cilantro and onions inside. green sauce on the side")
        const hasGreenSideClause =
          /\b(?:green\s+(?:salsa|sauce)|salsa\s+verde)\b[^.!?;]{0,20}\b(?:on\s+the\s+side|aparte)\b/i.test(customerText)
        const hasRedSideClause =
          /\b(?:red\s+(?:salsa|sauce)|salsa\s+roja)\b[^.!?;]{0,20}\b(?:on\s+the\s+side|aparte)\b/i.test(customerText)
        if (hasGreenSideClause || hasRedSideClause) {
          const salsaNote = hasGreenSideClause && hasRedSideClause
            ? 'Salsa Verde y Roja aparte'
            : hasGreenSideClause
              ? 'Salsa Verde aparte'
              : 'Salsa Roja aparte'
          const curNotesStr = typeof args.notes === 'string' ? args.notes : existingLine?.notes || ''
          args.notes = appendNoteUnique(
            curNotesStr.replace(/\b(?:inside|adentro)\b/gi, '').replace(/^[,;&\s—-]+|[,;&\s—-]+$/g, '').trim(),
            salsaNote
          )
          toolsExecuted.push(`guard:separated_salsa_on_side(${salsaNote})`)
        } else if (
          existingLine &&
          /\b(?:adentro|inside)\b/i.test(customerText) &&
          existingLine.notes &&
          /\baparte\b/i.test(existingLine.notes) &&
          args.notes === undefined
        ) {
          args.notes = existingLine.notes.replace(/\bsalsa\s+(?:roja|verde)\s+aparte\b/gi, '').replace(/\s*;\s*/g, '; ').trim()
        }
        if (existingLine && typeof args.notes === 'string' && args.notes.trim() && existingLine.notes) {
          const mergedNoteRes = mergeLineNotesPreservingClauses(existingLine.notes, args.notes)
          args.notes = mergedNoteRes.mergedNotes
          if (mergedNoteRes.removeConflictingModifiers.length > 0) {
            const conflictingOnLine = existingLine.modifiers
              .map((m) => m.name)
              .filter((mn) =>
                mergedNoteRes.removeConflictingModifiers.some((cm) => normalizeKoreText(cm) === normalizeKoreText(mn))
              )
            if (conflictingOnLine.length > 0) {
              args.remove_modifiers = mergeModifiersUnique(args.remove_modifiers, conflictingOnLine)
            }
          }
        } else if (existingLine && existingLine.modifiers.length > 0) {
          const checkConflictRes = mergeLineNotesPreservingClauses('', customerText)
          if (checkConflictRes.removeConflictingModifiers.length > 0) {
            const conflictingOnLine = existingLine.modifiers
              .map((m) => m.name)
              .filter((mn) =>
                checkConflictRes.removeConflictingModifiers.some((cm) => normalizeKoreText(cm) === normalizeKoreText(mn))
              )
            if (conflictingOnLine.length > 0) {
              args.remove_modifiers = mergeModifiersUnique(args.remove_modifiers, conflictingOnLine)
            }
          }
        }
        const targetCheckName = String(args.item_name || args.replace_item_name || '') || existingLine?.name || ''
        const targetMenuItem = this.findMenuItem(targetCheckName)

        // Convertir args.modifiers -> args.add_modifiers en update_item para JAMÁS borrar modificadores previos (ej. No Beans + Jack Cheese)
        const explicitReplaceAllMods =
          args.replace === true ||
          /\b(?:en\s+vez\s+de|instead\s+of|sin\s+nada|clear\s+all|qu[ií]tale\s+todo)\b/i.test(customerText)
        if (Array.isArray(args.modifiers) && !explicitReplaceAllMods) {
          if (args.modifiers.length > 0) {
            args.add_modifiers = mergeModifiersUnique(args.add_modifiers, args.modifiers.map(String))
          }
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
        // v1.8.3 (Fix 4:24 PM bb7416ec + flexible placement): en Super Nachos y Burritos (Regular/Super),
        // respetar cualquier combinación de ingredientes aparte/adentro sin convertir "aparte" en No <Ingrediente> ni borrar notas previas.
        const updPlacementKind = isSuperNachosName(targetCheckName)
          ? 'nachos'
          : detectBurritoPlacementKind(targetCheckName)
        if (updPlacementKind) {
          const updClause =
            totalUpdateItemActions === 1 || modifierOnlyTurn
              ? customerText
              : extractScopedItemClause(customerText, targetCheckName) || customerText
          const parsedUpdPlace = parseDishPlacementFromText(updClause, updPlacementKind, null, false)
          if (parsedUpdPlace.specified && (parsedUpdPlace.onSide.length > 0 || parsedUpdPlace.onTopOrInside.length > 0)) {
            const existingP = parseExistingPlacementFromNotes(existingLine?.notes, existingLine?.modifiers || [], updPlacementKind)
            const nextSide = new Set<PlacementIngredient>(existingP.onSide)
            const nextTop = new Set<PlacementIngredient>(existingP.onTopOrInside)
            for (const it of parsedUpdPlace.onSide) {
              nextSide.add(it)
              nextTop.delete(it)
            }
            for (const it of parsedUpdPlace.onTopOrInside) {
              nextSide.delete(it)
              nextTop.add(it)
            }
            for (const ex of parsedUpdPlace.excluded) {
              nextSide.delete(ex)
              nextTop.delete(ex)
            }
            const protectedUpd = new Set<PlacementIngredient>([...nextSide, ...nextTop])
            const stripNoFromList = (list: unknown) =>
              Array.isArray(list)
                ? list.filter((m) => {
                    const mn = normalizeKoreText(String(m))
                    if (mn === 'no cheese' && protectedUpd.has('cheese') && !parsedUpdPlace.excluded.includes('cheese')) return false
                    if (mn === 'no sour cream' && protectedUpd.has('sour_cream') && !parsedUpdPlace.excluded.includes('sour_cream')) return false
                    if (mn === 'no guacamole' && protectedUpd.has('guacamole') && !parsedUpdPlace.excluded.includes('guacamole')) return false
                    if (mn === 'no rice' && protectedUpd.has('rice') && !parsedUpdPlace.excluded.includes('rice')) return false
                    if (mn === 'no beans' && protectedUpd.has('beans') && !parsedUpdPlace.excluded.includes('beans')) return false
                    return true
                  })
                : list
            if (Array.isArray(args.add_modifiers)) args.add_modifiers = stripNoFromList(args.add_modifiers)
            if (Array.isArray(args.modifiers)) args.modifiers = stripNoFromList(args.modifiers)
            const existingLineModNorms = new Set((existingLine?.modifiers || []).map((m) => normalizeKoreText(m.name)))
            const remNoClear: string[] = []
            if (protectedUpd.has('cheese') && !parsedUpdPlace.excluded.includes('cheese') && existingLineModNorms.has('no cheese')) remNoClear.push('No Cheese')
            if (protectedUpd.has('sour_cream') && !parsedUpdPlace.excluded.includes('sour_cream') && existingLineModNorms.has('no sour cream')) remNoClear.push('No Sour Cream')
            if (protectedUpd.has('guacamole') && !parsedUpdPlace.excluded.includes('guacamole') && existingLineModNorms.has('no guacamole')) remNoClear.push('No Guacamole')
            if (protectedUpd.has('rice') && !parsedUpdPlace.excluded.includes('rice') && existingLineModNorms.has('no rice')) remNoClear.push('No Rice')
            if (protectedUpd.has('beans') && !parsedUpdPlace.excluded.includes('beans') && existingLineModNorms.has('no beans')) remNoClear.push('No Beans')
            if (remNoClear.length) args.remove_modifiers = mergeModifiersUnique(args.remove_modifiers, remNoClear)

            if (updPlacementKind === 'nachos') {
              const qMod = resolveNachosQuesoModifier([...nextSide], [...nextTop])
              const qOpposite = qMod === 'Queso on the side' ? 'Queso on the chips' : 'Queso on the side'
              if (Array.isArray(args.add_modifiers)) {
                args.add_modifiers = args.add_modifiers.filter((m) => normalizeKoreText(String(m)) !== normalizeKoreText(qOpposite))
              }
              if (Array.isArray(args.modifiers)) {
                args.modifiers = args.modifiers.filter((m) => normalizeKoreText(String(m)) !== normalizeKoreText(qOpposite))
              }
              args.add_modifiers = mergeModifiersUnique(args.add_modifiers, [qMod])
              if (existingLineModNorms.has(normalizeKoreText(qOpposite))) {
                args.remove_modifiers = mergeModifiersUnique(args.remove_modifiers, [qOpposite])
              }
              if (qMod === 'Queso on the chips' && parsedUpdPlace.onTopOrInside.includes('cheese')) {
                toolsExecuted.push('guard:forced_nacho_queso_on_chips')
              }
            }

            const builtUpd = buildPlacementNotes([...nextSide], [...nextTop], updPlacementKind)
            const baseNotesForMerge = typeof args.notes === 'string' && args.notes.trim() ? args.notes : existingLine?.notes
            const mergedUpdNotes = mergePlacementIntoNotes(baseNotesForMerge, builtUpd.sideNote, builtUpd.insideNote)
            if (mergedUpdNotes) args.notes = mergedUpdNotes
          }
        }
        // v1.8.1 (Fix 152158 "Could you add your most spiciest hot sauce inside the quesadilla?"): Salsa Roja = la más picosa + nota Inside/Adentro
        if (
          !ANY_DRINK_LINE_RE.test(targetCheckName) &&
          (/\b(?:(?:most\s+)?spiciest|hottest)\s+(?:hot\s+)?(?:sauce|salsa)\b|\b(?:salsa|chile)\s+m[aá]s\s+(?:picos[oa]|picante|brav[oa])\b/i.test(
            customerText
          )) &&
          !(Array.isArray(args.add_modifiers) && args.add_modifiers.some((m) => /salsa\s+(?:roja|verde)/i.test(String(m))))
        ) {
          args.add_modifiers = mergeModifiersUnique(args.add_modifiers, ['Salsa Roja'])
        }
        if (
          /\b(?:quesadilla|burrito|mulita|torta)\b/i.test(targetCheckName) &&
          /\b(?:inside(?:\s+the\s+[a-z]+)?|adentro|por\s+dentro)\b/i.test(customerText) &&
          !/\b(?:on\s+the\s+side|aparte|al\s+lado)\b/i.test(customerText) &&
          Array.isArray(args.add_modifiers) &&
          args.add_modifiers.some((m) => /\b(?:salsa|jalape[nñ]|onion|cebolla|cilantro)\b/i.test(String(m)))
        ) {
          const cleanPrior = typeof args.notes === 'string'
            ? args.notes
                .replace(/\b(?:hot\s+sauce|salsa|picante)\s+(?:inside|adentro)\b/gi, '')
                .replace(/\b(?:most\s+)?spiciest\s*(?:\(\s*\))?\s*(?:inside)?\b/gi, '')
                .replace(/\(\s*\)/g, '')
                .trim()
            : (existingLine?.notes || '')
          args.notes = appendNoteUnique(cleanPrior, this.lang === 'en' ? 'Inside' : 'Adentro')
        }
        // v1.8.1 (Fix 152721 "for the tacos, can I have it plain?"): si piden tacos plain en update_item, limpiar modificadores erróneos de verdura
        if (
          /^taco\b/i.test(targetCheckName.trim()) &&
          !/^taco\s+plate\b/i.test(targetCheckName.trim()) &&
          /\bplain\b/i.test(customerText) &&
          !/\b(?:con|with)\s+(?:cilantro|cebolla|onion)/i.test(customerText)
        ) {
          if (Array.isArray(args.add_modifiers)) {
            args.add_modifiers = args.add_modifiers.filter((m) => !/^con\s+(?:cilantro|cebolla)|^onions?\s+and\s+cilantro/i.test(String(m).trim()))
          }
          args.notes = 'Plain'
        }

        // v1.6.38 (P1-4, #243): si el cliente pide "poco arroz" / "light rice" en update_item, fijar nota "Poco arroz" y quitar [No Rice] contradictorio
        const updWantsLightRice =
          (/\b(?:poco|poquito|menos|light|easy|less)\s+(?:de\s+)?(?:arroz|rice)\b/i.test(customerText) ||
            (typeof args.notes === 'string' && /\b(?:poco|poquito|menos|light|easy|less)\s+(?:de\s+)?(?:arroz|rice)\b/i.test(args.notes))) &&
          !/\b(?:sin|no|without|nada\s+de)\s+(?:arroz|rice)\b/i.test(customerText)
        if (updWantsLightRice && /\b(?:burrito|plato|taco\s+plate|huevos)\b/i.test(targetCheckName)) {
          args.notes = appendNoteUnique(args.notes || existingLine?.notes, 'Poco arroz')
          if (Array.isArray(args.add_modifiers)) {
            args.add_modifiers = args.add_modifiers.filter((m) => !/^no\s+rice$/i.test(normalizeKoreText(String(m))))
          }
          if (Array.isArray(args.modifiers)) {
            args.modifiers = args.modifiers.filter((m) => !/^no\s+rice$/i.test(normalizeKoreText(String(m))))
          }
          if (existingLine?.modifiers.some((m) => /^no\s+rice$/i.test(normalizeKoreText(m.name)))) {
            args.remove_modifiers = mergeModifiersUnique(args.remove_modifiers, ['No Rice'])
          }
        } else if (
          /\b(?:torta|quesadilla|mulita|sope|nachos)\b/i.test(targetCheckName) ||
          (/\btacos?\b/i.test(targetCheckName) && !/\b(?:plate|plato)\b/i.test(targetCheckName))
        ) {
          // v1.7.5 (Fix #9c — 155433): bloquear/limpiar cualquier nota o modificador de arroz sobre Torta Cubana / platillos sin arroz
          if (typeof args.notes === 'string' && /\b(?:arroz|rice)\b/i.test(args.notes)) {
            const cleanedUpdNotes = args.notes
              .split(/\s*(?:[;|—]|,(?!\s*\d))\s*/)
              .map((seg) => {
                const s = seg.trim()
                if (/^(?:con\s+|with\s+)?(?:poco|poquito|menos|light|easy|less)\s+(?:de\s+)?(?:arroz|rice)\s+(?:y|and)\s+(?:pocos?\s+|light\s+)?(?:frijol(?:es)?|beans?)$/i.test(s)) {
                  return /beans?/i.test(s) ? 'Light beans' : 'Pocos frijoles'
                }
                return s
                  .replace(/\b(?:con\s+|with\s+)?(?:poco|poquito|menos|mucho|extra|sin|no|light|easy|less|without)?\s*(?:de\s+)?(?:arroz|rice)\b/gi, ' ')
                  .replace(/^(?:y|and|con|with)\b|\b(?:y|and|con|with)$/gi, ' ')
                  .replace(/\s{2,}/g, ' ')
                  .trim()
              })
              .filter((seg) => seg.length >= 3 && !/\b(?:arroz|rice)\b/i.test(seg))
              .join('; ')
              .trim()
            if (cleanedUpdNotes !== args.notes.trim()) {
              args.notes = cleanedUpdNotes || (existingLine?.notes ?? '')
              toolsExecuted.push('guard:stripped_rice_note_on_riceless_update')
            }
          }
          if (Array.isArray(args.add_modifiers)) {
            args.add_modifiers = args.add_modifiers.filter(
              (m) => !/^(?:no|light|easy|extra|sin|poco)\s+(?:rice|arroz)$/i.test(normalizeKoreText(String(m)))
            )
          }
          if (Array.isArray(args.modifiers)) {
            args.modifiers = args.modifiers.filter(
              (m) => !/^(?:no|light|easy|extra|sin|poco)\s+(?:rice|arroz)$/i.test(normalizeKoreText(String(m)))
            )
          }
          if (Array.isArray(args.remove_modifiers)) {
            args.remove_modifiers = args.remove_modifiers.filter(
              (m) => !/^(?:rice|arroz|no\s+rice|sin\s+arroz)$/i.test(normalizeKoreText(String(m)))
            )
          }
          const hasAnyRemainingUpdateField =
            Boolean(args.item_name && normalizeKoreText(String(args.item_name)) !== normalizeKoreText(existingLine?.name || '')) ||
            (args.quantity !== undefined && Number(args.quantity) !== existingLine?.quantity) ||
            (Array.isArray(args.add_modifiers) && args.add_modifiers.length > 0) ||
            (Array.isArray(args.remove_modifiers) && args.remove_modifiers.length > 0) ||
            (Array.isArray(args.modifiers) && args.modifiers.length > 0) ||
            (typeof args.notes === 'string' && args.notes.trim() !== (existingLine?.notes || '').trim())
          if (!hasAnyRemainingUpdateField) {
            toolsExecuted.push('guard:skipped_noop_riceless_update')
            continue
          }
        }
        // v1.6.38 (P1-4, #282): limpiar de remove_modifiers cualquier ingrediente base NO mencionado por el cliente que toolUpdateItem convertiría en No <Ingredient>
        if (Array.isArray(args.remove_modifiers) && existingLine) {
          args.remove_modifiers = args.remove_modifiers.filter((rm) => {
            const rmNorm = normalizeKoreText(String(rm)).replace(/^\d+\s*x\s+/, '').trim()
            if (/^no\s+rice$/i.test(rmNorm) && updWantsLightRice) return true
            const alreadyOnTargetLine = existingLine.modifiers.some((em) => {
              const emNorm = normalizeKoreText(em.name)
              return emNorm === rmNorm || emNorm.includes(rmNorm) || rmNorm.includes(emNorm)
            })
            if (alreadyOnTargetLine) return true
            const asNegCheck = /^(?:no|sin|without)\s+/.test(rmNorm) ? rmNorm : `no ${rmNorm}`
            const grounded = isNegativeModifierGroundedInCustomerTurn(asNegCheck, customerText)
            if (!grounded) {
              toolsExecuted.push(`guard:stripped_unrequested_remove_mod(${String(rm)})`)
            }
            return grounded
          })
        }
        if (Array.isArray(args.modifiers) && explicitReplaceAllMods) {
          const prevLineNegNorms = new Set(
            (existingLine?.modifiers || []).map((m) => normalizeKoreText(m.name).replace(/^\d+\s*x\s+/, '').trim())
          )
          args.modifiers = (args.modifiers as unknown[])
            .flatMap((m) => splitCompoundNegativeModifierIfNeeded(String(m)))
            .filter((m) => {
              const mNorm = normalizeKoreText(m).replace(/^\d+\s*x\s+/, '').trim()
              if (prevLineNegNorms.has(mNorm)) return true
              const grounded = isNegativeModifierGroundedInCustomerTurn(m, customerText)
              if (!grounded) {
                toolsExecuted.push(`guard:stripped_unrequested_neg_mod(${m})`)
              }
              return grounded
            })
        }

        if (Array.isArray(args.add_modifiers)) {
          let cleanedAdd = stripRedundantCheeseModifier(
            targetCheckName,
            args.add_modifiers.flatMap((m) => splitCompoundNegativeModifierIfNeeded(String(m))),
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
              // v1.6.38 (P1-4, #282): JAMÁS agregar un modificador No <Ingredient> nuevo que no estaba en la línea ni fue pedido en customerText
              if (/^(?:no|sin|without)\s+/i.test(mk) && !existingAllKeys.has(mk)) {
                if (!isNegativeModifierGroundedInCustomerTurn(m, customerText)) {
                  toolsExecuted.push(`guard:stripped_unrequested_neg_mod(${m})`)
                  return false
                }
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
        if (normalizeKoreText(targetCheckName) === 'side order carne') {
          let sideMeatUpd: string | null = null
          if (Array.isArray(args.add_modifiers) && args.add_modifiers.length > 0) {
            const split = splitSideOrderMeatModifiers(args.add_modifiers.map(String))
            args.add_modifiers = split.remaining
            sideMeatUpd = split.meat
          }
          if (Array.isArray(args.modifiers) && args.modifiers.length > 0) {
            const split = splitSideOrderMeatModifiers(args.modifiers.map(String))
            args.modifiers = split.remaining
            if (!sideMeatUpd) sideMeatUpd = split.meat
          }
          if (!sideMeatUpd && existingLine && extractCanonicalMeats(existingLine.notes || '').length === 0) {
            sideMeatUpd = extractSideOrderCarneMeat(customerText)
          }
          if (sideMeatUpd) {
            args.notes = appendNoteUnique(typeof args.notes === 'string' ? args.notes : existingLine?.notes, sideMeatUpd)
          }
        }
        if (turnIceNote && COLD_DRINK_LINE_RE.test(targetCheckName)) {
          args.notes = appendNoteUnique(args.notes || existingLine?.notes, turnIceNote)
        }
        // v1.6.57 (a596feb6): JAMÁS estampar "Sin hielo"/"Poco hielo"/"No ice" en un platillo de comida (ej. Super Nachos Cabeza)
        const ICE_MOD_RE = /\b(?:sin|no|without|poco|poquito|light|easy|little|less|extra|con|with)\s+(?:de\s+)?(?:hielo|ice)\b/i
        const isTargetFoodNotDrink =
          Boolean(existingLine) && !isDrinkLineObj(existingLine!) && !COLD_DRINK_LINE_RE.test(targetCheckName)
        if (isTargetFoodNotDrink) {
          let strippedIceFromFood: string | null = null
          if (typeof args.notes === 'string' && ICE_MOD_RE.test(args.notes)) {
            strippedIceFromFood = extractIceNote(args.notes) || extractIceNote(customerText) || 'Sin hielo'
            const cleanedNotes = args.notes
              .replace(/\b(?:sin|no|without|poco|poquito|light|easy|little|less|extra|con|with)\s+(?:de\s+)?(?:hielo|ice)\b/gi, ' ')
              .replace(/\s*[;,&—-]+\s*$/g, '')
              .replace(/^\s*[;,&—-]+\s*/g, '')
              .replace(/\s{2,}/g, ' ')
              .trim()
            if (cleanedNotes) args.notes = cleanedNotes
            else delete args.notes
          }
          if (Array.isArray(args.add_modifiers)) {
            const keptMods = args.add_modifiers.filter((m) => {
              if (ICE_MOD_RE.test(String(m))) {
                strippedIceFromFood = strippedIceFromFood || extractIceNote(String(m)) || 'Sin hielo'
                return false
              }
              return true
            })
            if (keptMods.length > 0) args.add_modifiers = keptMods
            else delete args.add_modifiers
          }
          if (strippedIceFromFood) {
            toolsExecuted.push(`guard:blocked_ice_on_food(${existingLine!.name})`)
            const coldDrinkInCart = [...this.order.lines].reverse().find((l) => COLD_DRINK_LINE_RE.test(l.name))
            const hasOtherFoodMutation = Boolean(
              args.item_name ||
                args.replace_item_name ||
                args.notes ||
                (Array.isArray(args.add_modifiers) && args.add_modifiers.length > 0) ||
                (Array.isArray(args.remove_modifiers) && args.remove_modifiers.length > 0) ||
                (typeof args.quantity === 'number' && args.quantity !== existingLine!.quantity)
            )
            if (priorDrinkSizePending) {
              this.pending = {
                ...priorDrinkSizePending,
                notes: appendNoteUnique(priorDrinkSizePending.notes, strippedIceFromFood),
                askedAtMs: Date.now(),
              }
              pendingCreatedInTurn = true
              const iceSpoken =
                this.lang === 'en'
                  ? strippedIceFromFood === 'Sin hielo'
                    ? 'no ice'
                    : strippedIceFromFood.toLowerCase()
                  : strippedIceFromFood.toLowerCase()
              guardOverrideReply = `${this.nextAck(this.lang)}, ${iceSpoken}. ${formatDrinkSizeQuestion(stripDrinkSizeWords(priorDrinkSizePending.rawDishName), priorDrinkSizePending.quantity || 1, this.lang)}`
              if (!hasOtherFoodMutation) continue
            } else if (coldDrinkInCart && !hasOtherFoodMutation) {
              args.line_id = coldDrinkInCart.lineId
              args.notes = appendNoteUnique(coldDrinkInCart.notes, strippedIceFromFood)
              toolsExecuted.push(`guard:redirected_ice_to_drink(${coldDrinkInCart.lineId})`)
            } else if (!hasOtherFoodMutation) {
              continue
            }
          }
        }
        const guardMsg = this.guardItemArgs(targetCheckName, qty, [], lineId || undefined)
        if (guardMsg) {
          if (!guardOverrideReply) guardOverrideReply = guardMsg
          hadToolFailure = true
          if (!this.pending) hadNonClarifyFailure = true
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
        if (this.autoDefaultRegular || this.isMeatlessMenuItem(rawAttemptItem) || !this.itemHasSuperCounterpart(rawAttemptItem)) {
          outcome = applyKoreTool(this.order, this.menu, toolName, args, this.buildToolOpts(`${customerText} regular`))
          resObj = outcome.result as Record<string, unknown>
          errCode = String(resObj.error_code || resObj.error || '')
          errMsg = String(resObj.message || '')
        }
      }

      // v1.6.22 (#382e37e8): si add_item falla por Huevos Modifiers o Tortillas pero el cliente YA dijo estilo/tortilla en este turno o historial, auto-reintentar 1x.
      if (resObj.ok !== true && toolName === 'add_item' && errCode === 'modifier_rules') {
        const msgLowRetry = errMsg.toLowerCase()
        if (msgLowRetry.includes('huevos modifiers') || msgLowRetry.includes('tortilla')) {
          const histText = [
            customerText,
            ...(this.pending?.modifiers || []),
            ...this.history.filter((h) => h.role === 'customer').slice(-6).map((h) => h.text),
          ].join(' ')
          const hNorm = normalizeKoreText(histText)
          const extraRetryMods: string[] = []
          if (/\b(?:sin\s+yemas?|no\s+yolks?|solo\s+claras?|puras?\s+claras?|egg\s+whites?)\b/i.test(hNorm)) extraRetryMods.push('No Yolk')
          else if (/\b(?:over\s+easy|tiernit[oa]s?|tiern[oa]s?|yema\s+suave|bland[oa]s?)\b/i.test(hNorm)) extraRetryMods.push('Over Easy')
          else if (/\b(?:revuelt[oa]s?|scrambled)\b/i.test(hNorm)) extraRetryMods.push('Scrambled')
          else if (/\b(?:sunny\s+side\s+up|estrellad[oa]s?|sin\s+voltear)\b/i.test(hNorm)) extraRetryMods.push('Sunny Side Up')
          else if (/\b(?:medium\s+well|termino\s+medio|medio\s+cocid[oa]s?)\b/i.test(hNorm)) extraRetryMods.push('Medium Well')
          else if (/\b(?:well\s+done|over\s+hard|bien\s+cocid[oa]s?|bien\s+cocinad[oa]s?|bien\s+hech[oa]s?)\b/i.test(hNorm)) extraRetryMods.push('Well Done')
          if (/\b(?:sin\s+tortillas?|no\s+tortillas?)\b/i.test(hNorm)) extraRetryMods.push('No Tortillas')
          else if (/\b(?:mitad\s+y\s+mitad|half\s+flour\/corn|half\s+and\s+half)\b/i.test(hNorm)) extraRetryMods.push('Half Flour/Corn')
          else if (/\b(?:maiz|mais|corn)\b/i.test(hNorm) && !/\b(?:harina|flour)\b/i.test(hNorm)) extraRetryMods.push('Corn Tortilla')
          else if (/\b(?:harina|flour)\b/i.test(hNorm) && !/\b(?:maiz|mais|corn)\b/i.test(hNorm)) extraRetryMods.push('Flour Tortilla')
          const curMods = Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
          const mergedRetry = mergeModifiersUnique(curMods, extraRetryMods)
          if (mergedRetry.length > curMods.length) {
            args.modifiers = mergedRetry
            outcome = applyKoreTool(this.order, this.menu, toolName, args, actionOpts)
            resObj = outcome.result as Record<string, unknown>
            errCode = String(resObj.error_code || resObj.error || '')
            errMsg = String(resObj.message || '')
            if (resObj.ok === true) {
              toolsExecuted.push(`add_item:auto_filled_egg_tortilla(${extraRetryMods.join('+')})`)
            }
          }
        }
      }

      if (typeof args.notes === 'string' && /^\s*(?:or|and|y|o|ni)\s+(?:cream|crema|cheese|queso|salsa|tomate|cebolla|cilantro)\s*$/i.test(args.notes)) {
        toolsExecuted.push('guard:dropped_orphan_note')
        delete args.notes
      }

      this.order = outcome.state
      toolsExecuted.push(`${toolName}:${resObj.ok === true ? 'ok' : errCode || 'err'}`)

      if (resObj.ok !== true) {
        hadToolFailure = true
        // v1.6.25 (#1ddd434c): aclaraciones normales (tamaño, carne, Regular/Super, tortilla, salsa) NO son error/confusión.
        if (!/^(?:clarify_|missing_)/i.test(errCode)) {
          hadNonClarifyFailure = true
        }
        const rawItem = String(resObj.item || args.item_name || args.name || '')
        if (Array.isArray(resObj.resolved_modifiers)) {
          args.modifiers = (resObj.resolved_modifiers as unknown[]).map(String)
        }
        if (typeof resObj.resolved_notes === 'string' && resObj.resolved_notes.trim()) {
          args.notes = appendNoteUnique(args.notes, resObj.resolved_notes)
        }
        if (!firstFailedToolReply) {
          firstFailedToolReply = this.buildSafeReplyFromToolError(errCode, errMsg, rawItem, args, customerText)
          if (this.pending) {
            pendingCreatedInTurn = true
            if (toolName === 'confirm_order' && this.pending.kind === 'salsa_color') {
              this.pending.confirmAfterResolve = true
            }
            if (deferredSwitchReplaceLineId && this.pending.kind === 'drink_size') {
              this.pending.replaceLineId = deferredSwitchReplaceLineId
              deferredSwitchReplaceLineId = null
            }
          }
        }
      } else if (toolName === 'confirm_order') {
        // v1.6.29 (#57372bcc): JAMÁS confirmar/cerrar toda la orden cuando el cliente está haciendo una pregunta ("¿No le están poniendo qué, perdón?").
        const isQuestionNotClosing =
          /[¿?]/.test(customerText) &&
          /\b(?:qu[eé]|perd[oó]n|cu[aá]l|c[oó]mo|d[oó]nde|por\s+qu[eé]|lleva|trae|pone[sn]?|poniendo|aguacate|queso|crema|frijol(?:es)?|what|how|why|does|doesn'?t|is\s+it|come\s+with|excuse\s+me|sorry)\b/i.test(
            customerText
          ) &&
          !DONE_PHRASE_RE.test(customerText)
        if (isQuestionNotClosing) {
          this.order = { ...this.order, status: 'building' }
          toolsExecuted.push('confirm_order:blocked_question')
          continue
        }
        // v1.6.56 (#19 21:52:41Z): "A bottle of water" mal escuchado como "About all of it." jamás debe cerrar en falso!
        if (/\b(?:about\s+all(?:\s+of\s+it)?|bottle(?:\s+of)?\s+water|botella\s+de\s+agua)\b/i.test(normTurnForGuards) && !DONE_PHRASE_RE.test(customerText)) {
          this.order = { ...this.order, status: 'building' }
          toolsExecuted.push('confirm_order:blocked_ambiguous_about_all')
          if (!guardOverrideReply) {
            guardOverrideReply =
              this.lang === 'en'
                ? 'Sorry, did you mean a bottle of water, or is that everything?'
                : 'Disculpe, ¿se refiere a una botella de agua, o sería todo?'
          }
          continue
        }
        if (this.canAdvanceSubOrder()) {
          const advanced = this.advanceSubOrderAndReply(askedTotal, toolsExecuted)
          hadNonRemoveSuccess = true
          hadSuccessfulMutation = true
          confirmedReadbackReply = advanced.reply
        } else {
          const closingOfferLlm = this.getMissingClosingDrinkDessertOffer(customerText, { ignoreConfirmedStatus: true })
          if (closingOfferLlm) {
            this.order = { ...this.order, status: 'building' }
            toolsExecuted.push('closing:offer_drink_or_dessert')
            guardOverrideReply = closingOfferLlm.reply
            continue
          }
          // v1.6.43 (regla del dueño): CERO oferta proactiva de condimentos extras al confirmar — cerrar directo.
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
        this.lastRemovedItemAtMs = Date.now()
        const removedPrevLine = orderBeforeTurn.lines.find((l) => l.lineId === String(args.line_id || ''))
        if (removedPrevLine && isDrinkLineObj(removedPrevLine)) {
          removedDrinkLineIdsInTurn.push(removedPrevLine.lineId)
        }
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
              const updFp = lineModNoteFingerprint(updLine.modifiers, updLine.notes)
              const dupLines = this.order.lines.filter(
                (l) =>
                  l.lineId !== updLine.lineId &&
                  getEffectiveLineSubOrder(l) === getEffectiveLineSubOrder(updLine) &&
                  normalizeKoreText(l.name) === updNameNorm &&
                  lineModNoteFingerprint(l.modifiers, l.notes) === updFp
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
          this.awaitingDriverPickupInfo = false
          shouldClose = true
          closeReason = 'order_confirmed'
          const dp = this.order.driverPickup
          const names = dp.orders.map((o) => o.customerName).join(', ')
          const isOnlinePlat = /^(?:tacos\s+gavilan|other|online)$/i.test(String(dp.platform || ''))
          confirmedReadbackReply =
            this.lang === 'en'
              ? isOnlinePlat
                ? `Got it, online order for ${names}. Please pull forward to the window!`
                : `Got it, ${dp.platform} pickup for ${names}. Please pull forward to the window!`
              : isOnlinePlat
                ? `Perfecto, pedido en línea para ${names}. ¡Pase a la ventanilla por favor!`
                : `Perfecto, pedido de ${dp.platform} para ${names}. ¡Pase a la ventanilla por favor!`
        }
        // No borrar un `this.pending` recién creado por otra acción fallida/guardia en este mismo turno,
        // NI borrar un `priorMeatPending` (ej. Super Nachos esperando carne, Orden #627) si el turno solo agregó una bebida/otro ítem!
        if (!pendingCreatedInTurn) {
          const addedFulfilledPriorMeat = (() => {
            if (!priorMeatPending) return true
            if (/\b(?:olvida|olvidalo|never\s*mind|cancel|no\s+quiero\s+(?:el|la|los|las))\b/i.test(normTurnForGuards)) {
              return true
            }
            if (fulfilledPriorMeatInTurn) return true
            const pendDishNorm = normalizeKoreText(priorMeatPending.rawDishName)
            const dishKeyMatch = /\b(nachos?|taco\s*plates?|tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|platos?)\b/i.exec(pendDishNorm)
            const pendMeatsOnly = !dishKeyMatch ? extractCanonicalMeats(pendDishNorm) : []
            const keyToken = dishKeyMatch ? dishKeyMatch[1].replace(/s$/, '') : pendDishNorm
            const matchesLine = this.order.lines.some((l) => {
              const lineNorm = normalizeKoreText(l.name)
              const matchesDishOrMeat = dishKeyMatch
                ? lineNorm.includes(keyToken)
                : pendMeatsOnly.length > 0
                  ? pendMeatsOnly.some((mt) => lineNorm.includes(normalizeKoreText(mt)))
                  : lineNorm.includes(keyToken)
              if (!matchesDishOrMeat) return false
              const prevQ = prevQtyByLine.get(l.lineId) ?? 0
              return (
                !prevLineIds.has(l.lineId) ||
                upgradedLineIdsInTurn.has(l.lineId) ||
                l.quantity > prevQ ||
                resObj.quantity_corrected_in_place === true
              )
            })
            if (matchesLine) fulfilledPriorMeatInTurn = true
            return matchesLine
          })()
          const addedFulfilledPriorTier = (() => {
            if (!priorTierPending) return true
            if (/\b(?:olvida|olvidalo|never\s*mind|cancel|no\s+quiero\s+(?:el|la|los|las)|mejor\s+no)\b/i.test(normTurnForGuards)) {
              return true
            }
            const tierFam = getTierFamily(priorTierPending.rawDishName)
            if (!tierFam) return true
            const tierMeats = extractCanonicalMeats(priorTierPending.rawDishName)
            return this.order.lines.some((l) => {
              if (getTierFamily(l.name) !== tierFam) return false
              if (tierMeats.length > 0) {
                const lineNorm = normalizeKoreText(l.name)
                if (!tierMeats.every((mt) => lineNorm.includes(normalizeKoreText(mt)))) return false
              }
              const prevQ = prevQtyByLine.get(l.lineId) ?? 0
              return !prevLineIds.has(l.lineId) || upgradedLineIdsInTurn.has(l.lineId) || l.quantity > prevQ
            })
          })()
          if (priorMeatPending && !addedFulfilledPriorMeat) {
            this.pending = { ...priorMeatPending, askedAtMs: Date.now() }
          } else if (priorTierPending && !addedFulfilledPriorTier) {
            this.pending = { ...priorTierPending, askedAtMs: Date.now() }
          } else {
            this.pending = null
          }
        }
      }
    }

    // ROLLBACK ATÓMICO (Orden #764): si remove_item tuvo éxito pero el add_item sustituto falló, restaurar carrito intacto!
    if (hadRemoveSuccess && hadToolFailure && !hadNonRemoveSuccess) {
      this.order = orderBeforeTurn
      this.hadCorrectionOrEditInSession = prevHadCorrectionOrEditInSession
      hadSuccessfulMutation = false
      if (this.pending?.kind === 'drink_size' && !this.pending.replaceLineId) {
        if (deferredSwitchReplaceLineId) {
          this.pending.replaceLineId = deferredSwitchReplaceLineId
          deferredSwitchReplaceLineId = null
        } else if (removedDrinkLineIdsInTurn.length === 1) {
          this.pending.replaceLineId = removedDrinkLineIdsInTurn[0]
        }
      }
      toolsExecuted.push('rollback_atomic_replace')
    } else if (hadRemoveSuccess && !hadToolFailure) {
      hadSuccessfulMutation = true
    }

    const newlyAddedLines = this.order.lines.filter((l) => !prevLineIds.has(l.lineId))
    const keepOldDrinkCueLlm = /\b(?:keep|also|too|both|conserva\w*|deja(?:la|lo)?|tambi[eé]n|adem[aá]s)\b/i.test(customerText)
    if (
      priorDrinkSizePending?.replaceLineId &&
      !keepOldDrinkCueLlm &&
      !this.pending &&
      !hadToolFailure &&
      newlyAddedLines.some((l) => isDrinkLineObj(l)) &&
      this.order.lines.some((l) => l.lineId === priorDrinkSizePending.replaceLineId)
    ) {
      const remOld = applyKoreTool(
        this.order,
        this.menu,
        'remove_item',
        { line_id: priorDrinkSizePending.replaceLineId },
        opts
      )
      if ((remOld.result as Record<string, unknown>).ok === true) {
        this.order = remOld.state
        this.hadCorrectionOrEditInSession = true
        toolsExecuted.push(`remove_item:switch_pending_replace(${priorDrinkSizePending.replaceLineId})`)
      }
    }

    // v1.6.56 (#3 21:07Z / #5 21:20Z): Si el carrito tenía qty>=2 ("2x Torta Asada" / "2x Burrito Asada") y el cliente pidió
    // modificar SOLO UNO ("in one of them no tomato", "one of them with no rice"), JAMÁS permitir que update_item reduzca qty a 1
    // perdiendo el producto sin modificar — restaurar el remanente original determinísticamente!
    const isPartialOneOfThemCue =
      /\b(?:(?:in|on|for)\s+(?:one|1)\s+of\s+(?:them|those|the\s+\w+)|(?:one|1)\s+of\s+(?:them|those|the\s+\w+)\s+(?:with|without|no|sin|con)|(?:en\s+)?un[ao]\s+de\s+(?:ellos|ellas|(?:los|las)\s+\w+)|solo\s+un[ao]\s+(?:sin|con|no))\b/i.test(
        normTurnForGuards
      )
    const hasExplicitRemovalQtyCue =
      /\b(?:remove|cancel|delete|drop|take\s+off|only|just|solo|solamente|quita\w*|saca\w*|cancela\w*|borra\w*|elimina\w*)\b/i.test(
        normTurnForGuards.replace(/\b(?:solo\s+un[ao]\s+(?:sin|con|no)|(?:take\s+off|quita(?:le|r)?)\s+(?:the\s+|el\s+|la\s+)?(?:tomato|tomate|onion|cebolla|cilantro|cheese|queso|cream|crema|rice|arroz|beans?|frijol))\b/gi, ' ')
      )
    if (isPartialOneOfThemCue && !hasExplicitRemovalQtyCue) {
      const turnExplicitlyAskedRegularInSplit = /\b(?:regular(?:es)?|normal(?:es)?|sencill[ao]s?)\b/i.test(normTurnForGuards)
      for (const prevLine of orderBeforeTurn.lines) {
        if (prevLine.quantity < 2) continue
        const curLine = this.order.lines.find((l) => l.lineId === prevLine.lineId)
        if (!curLine || curLine.quantity >= prevLine.quantity) continue
        const droppedQty = prevLine.quantity - curLine.quantity
        const prevNormName = normalizeKoreText(prevLine.name)
        const prevStripSuper = prevNormName.replace(/^super\s+/, '')
        // v1.7.0 (#163 #27): si el LLM agregó la mitad dividida como Regular olvidando el tier Super del padre, restaurar el SKU Super exacto!
        if (/^super\s+/i.test(prevLine.name) && !turnExplicitlyAskedRegularInSplit) {
          const downgradedChild = this.order.lines.find(
            (l) => !prevLineIds.has(l.lineId) && normalizeKoreText(l.name) === prevStripSuper
          )
          if (downgradedChild) {
            const upSuperRes = applyKoreTool(
              this.order,
              this.menu,
              'update_item',
              { line_id: downgradedChild.lineId, item_name: prevLine.name },
              this.buildToolOpts(`${prevLine.name} super`)
            )
            if (upSuperRes.result.ok) {
              this.order = upSuperRes.state
              toolsExecuted.push(`guard:restored_partial_split_super_tier(${downgradedChild.lineId}->${prevLine.name})`)
            }
          }
        }
        const hasReplacementLine = this.order.lines.some(
          (l) => !prevLineIds.has(l.lineId) && normalizeKoreText(l.name) === prevNormName
        )
        if (hasReplacementLine) continue
        const restoreRes = applyKoreTool(
          this.order,
          this.menu,
          'add_item',
          {
            item_name: prevLine.name,
            quantity: droppedQty,
            modifiers: prevLine.modifiers.map((m) => m.name),
            notes: prevLine.notes || '',
          },
          opts
        )
        if ((restoreRes.result as Record<string, unknown>).ok === true) {
          this.order = restoreRes.state
          toolsExecuted.push(`guard:restored_partial_split_remainder(${droppedQty}x ${prevLine.name})`)
        }
      }
    }

    // GUARDIA DE INTEGRIDAD POST-ACCIÓN v1.4.4 (Cero confirmaciones fantasma de modificadores — #8/#9/#10/#34/#36):
    // Si el cliente pidió un modificador en un turno de ajuste y NINGUNA línea cambió de modificadores (actions=[] o update_item no-op),
    // aplicar el modificador deterministamente antes de confirmar oralmente!
    const anyLineGainedModifier = this.order.lines.some((l) => {
      const prevCount = prevModCountsByLine.get(l.lineId) ?? 0
      const curCount = l.modifiers.reduce((s, m) => s + m.quantity, 0)
      return curCount > prevCount
    })
    let postGuardUpdatedLineId: string | null = null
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
        this.findTargetModifiableFoodLine() ||
        [...this.order.lines].reverse().find((l) => !ANY_DRINK_LINE_RE.test(l.name)) ||
        this.order.lines[this.order.lines.length - 1]
      const postGuardCustMeats = extractCanonicalMeats(customerText)
      const postGuardLineMeats = targetFoodLine ? extractCanonicalMeats(targetFoodLine.name) : []
      const hasPostGuardChangeCue = /\b(?:cambi\w*|change|switch|instead|en\s+vez|en\s+lugar|mejor|actually|dije|no\s+dije)\b/i.test(normalizeKoreText(customerText))
      const postGuardMeatMismatch =
        postGuardCustMeats.length > 0 &&
        postGuardLineMeats.length > 0 &&
        !postGuardCustMeats.some((m) => postGuardLineMeats.includes(m)) &&
        !hasPostGuardChangeCue
      if (targetFoodLine && !postGuardMeatMismatch) {
        const missingMods = extractTurnExplicitModifiersForItem(
          customerText,
          targetFoodLine.name,
          this.findMenuItem(targetFoodLine.name)
        ).filter((m) => {
          const mk = normalizeKoreText(m).replace(/\bdouble\s+carne\b/, 'double meat')
          if (/^meat\s+only\b/i.test(targetFoodLine.name) && /^no\s+(?:rice|beans|arroz|frijol(?:es)?)$/i.test(mk)) {
            return false
          }
          if (mk === 'no cheese' && !/^super\b/i.test(targetFoodLine.name) && !/\b(?:quesadilla|mulita|nachos?|huevos?|eggs?|cheese|queso|tortas?|sopes?|vegetariano|veggie|platos?|plates?)\b/i.test(targetFoodLine.name)) {
            return false
          }
          if (
            /^(?:poco\s+arroz|light\s+rice|easy\s+rice|no\s+rice|sin\s+arroz)$/i.test(mk) &&
            !/\b(?:burrito|plato|taco\s+plate|huevos?|eggs?)\b/i.test(targetFoodLine.name)
          ) {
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
            postGuardUpdatedLineId = targetFoodLine.lineId
            toolsExecuted.push(`update_item:post_guard(${targetFoodLine.lineId}:${missingMods.join('+')})`)
          }
        }
      }
    }

    // Cero preguntas fantasma tras `add_item:ok` o `update_item:post_guard` (`7:23:38` "¿cebolla y cilantro y salsa?" / `#676` "¿de qué carne?"):
    // si `newlyAddedLines.length > 0 || postGuardUpdatedLineId` y `!hadToolFailure`, JAMÁS aceptar `parsed.clarify` inventados por el LLM!
    let swappedPendingDishInTurn = false
    const isPendingMeatDishSwap =
      Boolean(
        (this.pending?.kind === 'meat' || this.pending?.kind === 'tier') &&
          parsed.clarify?.kind === 'meat' &&
          parsed.clarify.rawDishName &&
          normalizeKoreText(String(parsed.clarify.rawDishName)) !== normalizeKoreText(this.pending.rawDishName || '')
      )
    const gainedCourtesyExtraInTurn = this.order.lines.some(
      (l) => /\(cortes[ií]a\)/i.test(l.name) && (!prevLineIds.has(l.lineId) || (prevQtyByLine.get(l.lineId) ?? 0) < l.quantity)
    )
    // v1.6.52 (22:48:06): permitir clarify drink_size cuando otra bebida distinta (ej. Café de olla) se agregó en el mismo turno
    const clarifyDrinkNorm =
      parsed.clarify?.kind === 'drink_size' && parsed.clarify.rawDishName
        ? normalizeKoreText(String(parsed.clarify.rawDishName))
        : ''
    const isDistinctPendingDrinkSize = Boolean(
      clarifyDrinkNorm &&
        normalizeKoreText(customerText).includes(clarifyDrinkNorm) &&
        !newlyAddedLines.some((l) => normalizeKoreText(l.name).includes(clarifyDrinkNorm))
    )
    if (
      parsed.clarify &&
      parsed.clarify.kind &&
      (!this.pending || isPendingMeatDishSwap) &&
      !hadToolFailure &&
      (newlyAddedLines.length === 0 || isDistinctPendingDrinkSize) &&
      !postGuardUpdatedLineId &&
      !(gainedCourtesyExtraInTurn && parsed.clarify.kind === 'meat')
    ) {
      const clarifyKind = parsed.clarify.kind
      const clarifyItem = String(parsed.clarify.rawDishName || '')
      if (isPendingMeatDishSwap) swappedPendingDishInTurn = true

      // Candado Opción 2: jamás crear pending 'tier' sobre platillos sin carne o sin contraparte Super
      const blockMeatlessTier =
        clarifyKind === 'tier' &&
        (this.isMeatlessMenuItem(clarifyItem) || !this.itemHasSuperCounterpart(clarifyItem))

      if (!blockMeatlessTier) {
        const rawClarifyQty = Number(parsed.clarify.quantity ?? 1)
        const baseRescuedClarifyQty =
          rawClarifyQty > 1 ? rawClarifyQty : extractExplicitQuantityNearDish(customerText, clarifyItem)
        const baseRescuedClarifyMods = mergeModifiersUnique(
          parsed.clarify.modifiers,
          extractTurnExplicitModifiersForItem(customerText, clarifyItem, this.findMenuItem(clarifyItem))
        )
        const mergedClarifyTier =
          clarifyKind === 'tier'
            ? this.mergeMatchingPendingTier(
                priorTierPending,
                clarifyItem,
                rawClarifyQty,
                baseRescuedClarifyQty,
                baseRescuedClarifyMods,
                '',
                customerText
              )
            : null
        const rescuedClarifyQty = mergedClarifyTier ? mergedClarifyTier.quantity : baseRescuedClarifyQty
        const rescuedClarifyMods = mergedClarifyTier ? mergedClarifyTier.modifiers : baseRescuedClarifyMods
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
        let clarifyReplaceLineId: string | undefined =
          clarifyKind === 'drink_size' && deferredSwitchReplaceLineId ? deferredSwitchReplaceLineId : undefined
        if (
          clarifyKind === 'drink_size' &&
          !clarifyReplaceLineId &&
          !hasRemoveInBatch &&
          (priorAskedSwitchDrink || hadRecentComplaintOrSwitchCue)
        ) {
          const clarifyBase = normalizeKoreText(stripDrinkSizeWords(clarifyItem))
          const candidateDrinks = this.order.lines.filter(
            (l) => isDrinkLineObj(l) && normalizeKoreText(stripDrinkSizeWords(l.name)) !== clarifyBase
          )
          const allowReplace =
            candidateDrinks.length === 1 &&
            candidateDrinks[0].quantity === 1 &&
            (priorAskedSwitchDrink ||
              (this.lastAddedLineId === candidateDrinks[0].lineId &&
                this.lastAddedAtMs > 0 &&
                Date.now() - this.lastAddedAtMs <= 30_000))
          if (allowReplace) {
            clarifyReplaceLineId = candidateDrinks[0].lineId
            toolsExecuted.push(`switch_followup_deferred(${clarifyReplaceLineId})`)
          }
        }
        this.pending = {
          kind: clarifyKind,
          rawDishName: clarifyKind === 'drink_size' ? stripDrinkSizeWords(clarifyItem) : clarifyItem,
          quantity: rescuedClarifyQty,
          ...(clarifyKind === 'drink_size' && clarifyReplaceLineId ? { replaceLineId: clarifyReplaceLineId } : {}),
          meat: parsed.clarify.meat,
          drinkSize: inferredDrinkSize,
          tier: normalizedClarifyTier,
          modifiers: rescuedClarifyMods,
          ...(mergedClarifyTier?.notes ? { notes: mergedClarifyTier.notes } : {}),
          tierAskCount: clarifyKind === 'tier' ? (mergedClarifyTier ? mergedClarifyTier.tierAskCount : prevTierAskCount + 1) : undefined,
          askedAtMs: Date.now(),
        }
        if (clarifyKind === 'drink_size' && deferredSwitchReplaceLineId) {
          deferredSwitchReplaceLineId = null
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
    } else if (
      !this.pending &&
      !hadToolFailure &&
      newlyAddedLines.length === 0 &&
      /(?:qu[eé]\s+platillo|which\s+dish|what\s+dish)/i.test(String(parsed.reply || '')) &&
      extractCanonicalMeats(String(parsed.reply || '')).length === 1
    ) {
      const anchoredMeat = extractCanonicalMeats(String(parsed.reply || ''))[0]
      this.pending = {
        kind: 'dish_for_meat',
        rawDishName: anchoredMeat,
        meat: anchoredMeat,
        quantity: 1,
        askedAtMs: Date.now(),
      }
      toolsExecuted.push(`pending:inferred_dish_for_meat_from_reply(${anchoredMeat})`)
    } else if (
      !this.pending &&
      !hadToolFailure &&
      newlyAddedLines.length === 0 &&
      /(?:de\s+qu[eé]\s+carne|qu[eé]\s+carne|which\s+meat|what\s+meat|what\s+kind\s+of\s+meat)/i.test(String(parsed.reply || ''))
    ) {
      // Fix #863: si el LLM preguntó "¿de qué carne le gustaría sus dos mulitas?" con tools=[] y olvidó parsed.clarify,
      // inferir pending='meat' para no perder el platillo si el cliente responde "es todo" o solo la carne.
      const replyProbe = String(parsed.reply || '')
      const dishMap: Array<[RegExp, string]> = [
        [/\btaco\s*plates?\b/i, 'Taco Plate'],
        [/\b(?:super\s+)?nachos?\b/i, 'Super Nachos'],
        [/\bmulitas?\b/i, 'Mulita'],
        [/\bquesadillas?\b/i, 'Quesadilla'],
        [/\bburritos?\b/i, 'Burrito'],
        [/\btortas?\b/i, 'Torta'],
        [/\bsopes?\b/i, 'Sope'],
        [/\bplatos?\b/i, 'Plato'],
        [/\btacos?\b/i, 'Taco'],
      ]
      const hit = dishMap.find(([re]) => re.test(replyProbe)) || dishMap.find(([re]) => re.test(customerText))
      if (hit) {
        const qtyMatch = /\b(?:sus|your|tu|mi)\s+(un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|two|three|four|five|six|seven|eight|\d+)\b/i.exec(replyProbe)
        const inferredQty = qtyMatch
          ? (NUMBER_WORD_MAP[normalizeKoreText(qtyMatch[1])] ?? Number(qtyMatch[1])) || 1
          : extractExplicitQuantityNearDish(customerText, hit[1])
        this.pending = {
          kind: 'meat',
          rawDishName: hit[1],
          quantity: Math.max(1, inferredQty),
          askedAtMs: Date.now(),
        }
        toolsExecuted.push(`pending:inferred_meat_from_reply(${Math.max(1, inferredQty)}x ${hit[1]})`)
      }
    } else if (
      !this.pending &&
      !hadToolFailure &&
      newlyAddedLines.length === 0 &&
      /(?:regular\s+(?:o|or)\s+s[uú]per|s[uú]per\s+(?:o|or)\s+regular)\s*\?\s*$/i.test(String(parsed.reply || '').trim())
    ) {
      // v1.7.5 (145517): si el LLM preguntó "¿Regular o Super?" con actions=[] y olvidó parsed.clarify, inferir pending='tier' (incluyendo carne mixta Half <Carne2>)
      const replyProbe = String(parsed.reply || '')
      const tierDishes: Array<[RegExp, string]> = [
        [/\bmulitas?\b/i, 'Mulita'],
        [/\bquesadillas?\b/i, 'Quesadilla'],
        [/\bburritos?\b/i, 'Burrito'],
      ]
      const hitTierDish = tierDishes.find(([re]) => re.test(customerText)) || tierDishes.find(([re]) => re.test(replyProbe))
      const turnMeats = extractCanonicalMeats(customerText)
      if (hitTierDish && turnMeats.length >= 1) {
        const inferredQty = Math.max(1, extractExplicitQuantityNearDish(customerText, hitTierDish[1]))
        const primaryMeat = turnMeats[0]
        const singleDishMention = (customerText.match(/\b(?:quesadillas?|burritos?|mulitas?)\b/gi) || []).length <= 1
        const explicitHalfTierCue = /\b(?:mitad|half|50\s*\/\s*50|mixt[oa]|mixed|half\s+and\s+half)\b/i.test(customerText)
        const dualSeparateTierCue =
          /\b(?:dos|two|2|ambos|ambas|both|cada|each|separad[oa]s?|separate|entero|entera|whole)\b|\b(?:y|e|and|plus)\s+(?:un[oa]?|otr[oa]|one|another|an?)\s+(?:de\s+|al\s+|con\s+|of\s+|with\s+)?(?:(?:carne\s+)?asada|steak|al\s+pastor|pastor|adobada|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?)\b/i.test(
            customerText
          )
        const secondMeat =
          turnMeats.length === 2 && inferredQty === 1 && singleDishMention && explicitHalfTierCue && !dualSeparateTierCue
            ? turnMeats[1]
            : null
        this.pending = {
          kind: 'tier',
          rawDishName: `${hitTierDish[1]} ${primaryMeat}`,
          meat: primaryMeat,
          quantity: inferredQty,
          modifiers: secondMeat ? [`Half ${secondMeat}`] : [],
          notes: secondMeat ? `MITAD ${primaryMeat.toUpperCase()} / MITAD ${secondMeat.toUpperCase()}` : '',
          tierAskCount: 1,
          askedAtMs: Date.now(),
        }
        toolsExecuted.push(
          `pending:inferred_tier_from_reply(${inferredQty}x ${hitTierDish[1]} ${primaryMeat}${secondMeat ? '+' + secondMeat : ''})`
        )
      }
    }
    if (
      this.pending?.kind === 'tier' &&
      (this.pending.quantity || 1) === 1 &&
      !(this.pending.modifiers || []).some((m) => /^Half\s+/i.test(String(m).trim()))
    ) {
      const turnMeatsForHalf = extractCanonicalMeats(customerText)
      const singleTierDishMention = (customerText.match(/\b(?:quesadillas?|burritos?|mulitas?)\b/gi) || []).length === 1
      const explicitHalfCue = /\b(?:mitad|half|50\s*\/\s*50|mixt[oa]|mixed|half\s+and\s+half)\b/i.test(customerText)
      const dualSeparateCue =
        /\b(?:dos|two|2|ambos|ambas|both|cada|each|separad[oa]s?|separate|entero|entera|whole)\b|\b(?:y|e|and|plus)\s+(?:un[oa]?|otr[oa]|one|another|an?)\s+(?:de\s+|al\s+|con\s+|of\s+|with\s+)?(?:(?:carne\s+)?asada|steak|al\s+pastor|pastor|adobada|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?)\b/i.test(
          customerText
        )
      if (turnMeatsForHalf.length === 2 && singleTierDishMention && explicitHalfCue && !dualSeparateCue) {
        const m1 = turnMeatsForHalf[0]
        const m2 = turnMeatsForHalf[1]
        if (normalizeKoreText(this.pending.rawDishName || '').includes(normalizeKoreText(m1))) {
          this.pending.modifiers = mergeModifiersUnique(this.pending.modifiers || [], [`Half ${m2}`])
          this.pending.notes = appendNoteUnique(this.pending.notes || '', `MITAD ${m1.toUpperCase()} / MITAD ${m2.toUpperCase()}`)
        }
      }
    }

    const customerAskedQuestion = CUSTOMER_QUESTION_RE.test(customerText)

    // Si se agregó un Coffee / Café de olla sin cremas ni azúcar (y no pidió negro/plain), preguntar (o encolar si otra bebida tomó pending='drink_size', #22:48:06)!
    // v1.7.0 (§D.1, BR-07): Café de olla ya viene endulzado con piloncillo y canela — SOLO preguntar crema/azúcar en Coffee regular!
    const plainCoffeeCandidate =
      !shouldClose && !hadToolFailure && !customerAskedQuestion
        ? newlyAddedLines.find(
            (l) =>
              /^coffee$/i.test(l.name.trim()) &&
              l.modifiers.length === 0 &&
              !/\b(?:negro|black|plain|sin\s+nada|sin\s+crema|sin\s+az[uú]car|no\s+cream|no\s+sugar)\b/i.test(normTurnForGuards)
          )
        : undefined
    const addedPlainCoffee = !this.pending ? plainCoffeeCandidate : undefined
    if (addedPlainCoffee) {
      this.pending = {
        kind: 'coffee_condiments',
        rawDishName: addedPlainCoffee.name,
        quantity: addedPlainCoffee.quantity,
        lineId: addedPlainCoffee.lineId,
        askedAtMs: Date.now(),
      }
    } else if (plainCoffeeCandidate && this.pending) {
      this.queuedCoffeeLineId = plainCoffeeCandidate.lineId
      toolsExecuted.push(`pending:queued_coffee(${plainCoffeeCandidate.lineId})`)
    }

    const readbackLines = this.order.lines.filter(
      (l) =>
        !prevLineIds.has(l.lineId) ||
        upgradedLineIdsInTurn.has(l.lineId) ||
        (prevQtyByLine.has(l.lineId) && prevQtyByLine.get(l.lineId) !== l.quantity) ||
        (prevNameByLine.has(l.lineId) && prevNameByLine.get(l.lineId) !== l.name) ||
        (prevNotesByLine.has(l.lineId) && prevNotesByLine.get(l.lineId) !== (l.notes || '')) ||
        (prevModSigByLine.has(l.lineId) && prevModSigByLine.get(l.lineId) !== lineModNoteFingerprint(l.modifiers, ''))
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
    if (!reply && postGuardUpdatedLineId && !guardOverrideReply && !shouldClose && !this.pending) {
      const updLine = this.order.lines.find((l) => l.lineId === postGuardUpdatedLineId)
      if (updLine) {
        const spokenUpd = formatKoreSpokenOrderReadback(
          { ...this.order, lines: [updLine] },
          { lang: this.lang, includeTotal: false }
        ).itemsReadback
        reply =
          this.lang === 'en'
            ? `Got it, I updated that to ${spokenUpd}. ${this.nextTailPrompt()}`
            : `Anotado, lo actualicé a ${spokenUpd}. ${this.nextTailPrompt()}`
      }
    }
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
                ? /\bolla\b/i.test(addedPlainCoffee.name)
                  ? this.lang === 'en'
                    ? (addedPlainCoffee.quantity > 1 ? 'Would you like your Cafés de Olla as is, or with creamer?' : 'Would you like your Café de Olla as is, or with creamer?')
                    : (addedPlainCoffee.quantity > 1 ? '¿Los quiere así solos o con crema?' : '¿Lo quiere así solo o con crema?')
                  : this.lang === 'en'
                    ? (addedPlainCoffee.quantity > 1 ? 'Would you like them black, or with creamer and sugar?' : 'Would you like it black, or with creamer and sugar?')
                    : (addedPlainCoffee.quantity > 1 ? '¿Los quiere negros o con crema y azúcar?' : '¿Lo quiere negro o con crema y azúcar?')
                : this.nextTailPrompt()
        const asksCondimentsInTurn = /\b(?:todos?\s+los?\s+condimentos?|condimentos?|all\s+the\s+condiments?|condiments?)\b/i.test(customerText)
        const condimentsNote = asksCondimentsInTurn
          ? this.lang === 'en'
            ? ' and all condiments on the side'
            : ' y todos los condimentos aparte'
          : ''
        const runningTotalNote = (() => {
          if (readbackLines.length !== 1) return ''
          const addedLine = readbackLines[0]
          if (/\(cortes[ií]a\)/i.test(addedLine.name)) return ''
          const normAddedName = normalizeKoreText(addedLine.name)
          const totalForSku = this.order.lines
            .filter((l) => normalizeKoreText(l.name) === normAddedName)
            .reduce((acc, l) => acc + Math.max(1, l.quantity || 1), 0)
          if (totalForSku > addedLine.quantity && totalForSku >= 2) {
            return this.lang === 'en' ? ` (${totalForSku} total)` : ` (ya van ${totalForSku} en total)`
          }
          return ''
        })()
        const ackStr = !autoResolvedRegularPrefix ? this.ackForLines(readbackLines, this.lang) : this.nextAck(this.lang)
        reply = `${ackStr}, ${combinedSpoken}${runningTotalNote}${condimentsNote}. ${tailPrompt}`
      } else {
        if (autoResolvedRegularPrefix && rawLlmReply && !new RegExp(autoResolvedRegularPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(rawLlmReply)) {
          reply = `${this.nextAck(this.lang)}, ${autoResolvedRegularPrefix}. ${rawLlmReply}`
        } else {
          reply = rawLlmReply
        }
      }
    }

    // v1.6.19 (#58ef79f5) + v1.6.36 (#1157): si quedó pending === 'tier' y NO se agregó ningún platillo en este turno,
    // jamás pre-confirmar "Claro, una mulita/burrito..." antes de preguntar "¿Regular o Super?".
    if (
      this.pending?.kind === 'tier' &&
      !hadSuccessfulMutation &&
      readbackLines.length === 0 &&
      /^(?:claro|muy\s+bien|perfecto|anotado|con\s+gusto|listo|got\s+it|perfect|sure(?:\s+thing)?|sounds\s+good|noted)\b[^?]+[.!]\s*(?:¿|would\s+you\s+like\b)/i.test(
        reply.trim()
      ) &&
      /regular\s+(?:o|or)\s+super\s*\?\s*$/i.test(reply.trim())
    ) {
      toolsExecuted.push('guard:stripped_premature_tier_ack')
      reply = formatRegularOrSuperQuestion(this.pending.rawDishName || '', this.pending.quantity || 1, this.lang)
    } else if (
      this.pending?.kind === 'tier' &&
      /\b(?:anotado|perfecto|listo|con\s+gusto|got\s+it|noted|sounds\s+good)\b[^?.!]{0,60}\b(?:regular|super)\b/i.test(reply) &&
      /(?:¿?\s*lo\s+prefiere\s+regular\s+o\s+super\s*\?|would\s+you\s+like\s+(?:that|those)\s+regular\s+or\s+super\s*\?)\s*$/i.test(reply.trim())
    ) {
      toolsExecuted.push('guard:stripped_contradictory_tier_ack')
      reply = formatRegularOrSuperQuestion(this.pending.rawDishName || '', this.pending.quantity || 1, this.lang)
    }

    // Guardia anti-mentira v1.6.11 (d5166671): JAMÁS permitir que el LLM confirme "one cheese mulita" u otro cambio si order.lines NO cambió o NO tiene queso!
    if (!shouldClose && !hadToolFailure && this.order.lines.length > 0 && !customerAskedQuestion) {
      const linesSig = (lines: KoreOrderState['lines']) =>
        lines
          .map((l) => `${l.lineId}:${l.name}:${l.quantity}:${l.modifiers.map((m) => `${m.quantity}x${m.name}`).join(',')}:${l.notes || ''}`)
          .join('|')
      const cartUnchanged = linesSig(orderBeforeTurn.lines) === linesSig(this.order.lines)
      if (awaitingClosingExtra && isModifierOnlyTurn(customerText) && cartUnchanged &&
        /\b(?:got\s+it|added|noted|anotad[oa]s?|agregad[oa]s?|apuntad[oa]s?)\b/i.test(reply)) {
        toolsExecuted.push('guard:extra_ack_without_cart_change')
        reply = this.lang === 'en'
          ? 'I have not added that extra yet. Could you repeat it?'
          : 'Aún no agregué ese extra. ¿Me lo repite, por favor?'
      }
      // #a10f2696: jamás afirmar "agregué un frijol" si ninguna línea/modificador de frijol subió en este turno.
      const beanCount = (lines: KoreOrderState['lines']) =>
        lines.reduce((acc, l) => {
          const lineHit = /\b(?:frijol|beans?)\b/i.test(l.name) ? l.quantity : 0
          const modHit = l.modifiers.reduce((mAcc, m) => mAcc + (/\b(?:frijol|beans?)\b/i.test(m.name) && !/^no\b/i.test(m.name) ? m.quantity : 0), 0)
          return acc + lineHit + modHit
        }, 0)
      const waterCourtesyCount = (lines: KoreOrderState['lines']) =>
        lines.reduce((acc, l) => acc + (/^courtesy:item:(?:water_cup|ice_cup|water_bottle)$/.test(l.itemGuid) ? l.quantity : 0), 0)
      if (
        /\b(?:got\s+it|sounds\s+good|noted|added|anotad[oa]|agregad[oa]|perfecto|claro|muy\s+bien)\b[^.?!]{0,35}\b(?:cup\s+of\s+(?:ice\s+)?water|water\s+cup|ice\s+cup|vaso\s+(?:de\s+agua|con\s+hielo)|botellita\s+de\s+agua)\b/i.test(reply) &&
        waterCourtesyCount(this.order.lines) <= waterCourtesyCount(orderBeforeTurn.lines)
      ) {
        toolsExecuted.push('guard:water_ack_without_cart_change')
        reply = this.lang === 'en'
          ? 'I have not added the complimentary water cup yet — would you like a cup of water, ice, or a complimentary water bottle?'
          : 'Aún no agregué el agua de cortesía — ¿desea un vaso de agua, hielo o una botellita de cortesía?'
      }
      if (
        /\b(?:agregu[eé]|anot[eé]|a[ñn]ad[ií]|added|included|noted)\b[^.?!]{0,40}\b(?:frijol(?:es)?|beans?)\b/i.test(reply) &&
        beanCount(this.order.lines) <= beanCount(orderBeforeTurn.lines)
      ) {
        toolsExecuted.push('guard:bean_ack_without_cart_change')
        reply = this.lang === 'en'
          ? 'I have not added the beans yet. Would you like free whole beans or a side of beans?'
          : 'Aún no agregué los frijoles. ¿Los prefiere de la olla de cortesía o una orden de frijoles?'
      }
      const claimsCheeseDishMatch =
        /\b(?:cheese|queso)\s+(mulita|quesadilla|sope)s?\b|\b(mulita|quesadilla|sope)s?\s+(?:de\s+)?(?:cheese|queso)\b/i.exec(reply)
      const claimsCheeseMissingInCart =
        Boolean(claimsCheeseDishMatch) &&
        !this.order.lines.some((l) => {
          const dish = (claimsCheeseDishMatch?.[1] || claimsCheeseDishMatch?.[2] || '').toLowerCase()
          return dish && l.name.toLowerCase().includes(dish) && /\bqueso\b/i.test(l.name)
        })
      const claimsSideCarneMeatMatch =
        /(?:orden\s+de\s+carne\s+(?:de\s+|con\s+)|side\s+(?:order\s+)?(?:of\s+)?(?:carne\s+)?(?:de\s+)?)(carne\s+asada|al\s+pastor|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/i.exec(
          reply
        )
      const claimedSideMeatKey = claimsSideCarneMeatMatch ? normalizeKoreText(claimsSideCarneMeatMatch[1]) : ''
      const claimedSideMeatLabel = claimedSideMeatKey ? CANONICAL_MEAT_LABEL[claimedSideMeatKey] || null : null
      const claimsSideCarneMissingMeatInCart =
        Boolean(claimedSideMeatLabel) &&
        this.order.lines.some((l) => normalizeKoreText(l.name) === 'side order carne') &&
        !this.order.lines.some((l) => {
          if (normalizeKoreText(l.name) !== 'side order carne') return false
          const combined = `${l.notes || ''} ${l.modifiers.map((m) => m.name).join(' ')}`
          return extractCanonicalMeats(combined).includes(claimedSideMeatLabel!)
        })
      const isNoCheeseOnNonCheeseLine =
        /\b(?:no|sin|without)\s+(?:jack\s+)?(?:cheese|queso)\b/i.test(customerText) &&
        this.order.lines.every((l) => !/^super\b/i.test(l.name) && !/\b(?:quesadilla|mulita|nachos?|huevos?|eggs?|cheese|queso|tortas?|sopes?|vegetariano|veggie|platos?|plates?)\b/i.test(l.name) && !l.modifiers.some((m) => /\b(?:cheese|queso)\b/i.test(m.name) && !/^no\b/i.test(m.name)))
      const claimsPhantomUpdate =
        cartUnchanged &&
        totalUpdateItemActions > 0 &&
        !isNoCheeseOnNonCheeseLine &&
        /\b(?:got\s+it|updated|changed|switched|anotado|actualic[eé]|cambi[eé]|perfect[o]?|muy\s+bien)\b/i.test(reply) &&
        /\b(?:cheese|queso|no\s+meat|sin\s+carne|split|half|mitad|one\s+\w+\s*,?\s*one\s+\w+|una\s+\w+\s+y\s+una\s+\w+)\b/i.test(
          customerText
        )
      const claimsBothSuperMismatch =
        /\b(?:both|ambos|los\s+dos)\s+(?:super|supreme)\b/i.test(reply) &&
        ['burrito', 'quesadilla', 'mulita'].some((fam) => {
          const famLines = this.order.lines.filter((l) => l.name.toLowerCase().includes(fam))
          const hasSuper = famLines.some((l) => /\bsuper\b/i.test(l.name))
          const hasRegular = famLines.some((l) => !/\bsuper\b/i.test(l.name))
          return hasSuper && hasRegular
        })
      const claimsTortaEggCheeseMismatch =
        /\btorta\s+(?:de\s+)?huevos?\s+con\s+queso\b|\begg\s+(?:and|&|\+)\s+cheese\s+torta\b/i.test(reply) &&
        this.order.lines.some((l) => /\btorta\b/i.test(l.name) && /\b(?:asada|pastor|pollo|jamon|salchicha|chorizo)\b/i.test(l.name)) &&
        !this.order.lines.some((l) => /\btorta\b/i.test(l.name) && /\bhuevo|egg\b/i.test(l.name) && !/\basada|pastor|pollo|jamon|salchicha|chorizo\b/i.test(l.name))
      const claimsOnionInsideConflict =
        /\b(?:la\s+)?cebolla\s+(?:va\s+)?adentro\b|\bonions?\s+inside\b/i.test(reply) &&
        this.order.lines.some((l) => {
          const hasNoOnion = l.modifiers.some((m) => /^no\s+onions?$/i.test(m.name.trim()))
          const hasSideOnion = /\b(?:cebolla\s+aparte|onions?\s+on\s+the\s+side)\b/i.test(l.notes || '')
          return hasNoOnion || hasSideOnion
        })
      // v1.6.23 (B3) + v1.6.25 (#032beb6c, #02dc0240): guardia universal anti-mentira evaluando la cláusula declarativa aunque termine con "¿Algo más?" / "¿Alguna bebida?"
      const declarativeOnly = reply
        .replace(/[,;:\s—–-]+(?:¿[^?]*|anything\s+else|any\s+drinks?|what\s+else|is\s+that\s+(?:it|all|everything)|would\s+you\s+like\b[^?]*)\?\s*$/gi, '')
        .split(/(?<=[.!?])\s+/)
        .filter((seg) => seg.trim() && !/\?\s*$/.test(seg.trim()))
        .join(' ')
        .trim()
      const hasAffirmClaim =
        Boolean(declarativeOnly) &&
        /\b(?:got\s+it|noted|added|updated|changed|switched|removed|took\s+off|anotad[oa]|agregu[eé]|agregad[oa]|apuntad[oa]|actualic[eé]|cambi[eé]|cambio|quit[eé]|quito|perfecto|claro|muy\s+bien|con\s+gusto|sounds\s+good)\b/i.test(declarativeOnly)
      const isNegativeDisclaimer =
        /\b(?:a[uú]n\s+no|todav[ií]a\s+no|haven'?t|have\s+not|could\s+not|no\s+pude|no\s+vendemos|don'?t\s+sell|de\s+por\s+s[ií]\s+no\s+lleva|doesn'?t\s+come\s+with|ya\s+lleva)\b/i.test(declarativeOnly)
      const cartTextJoined = (lines: KoreOrderState['lines']) =>
        normalizeKoreText(
          lines
            .map((l) => `${l.quantity}x ${l.name} ${l.modifiers.map((m) => m.name).join(' ')} ${l.notes || ''}`)
            .join(' | ')
        )
      const totalCartPieces = (lines: KoreOrderState['lines']) => lines.reduce((acc, l) => acc + l.quantity, 0)
      const beforeCartText = cartTextJoined(orderBeforeTurn.lines)
      const afterCartText = cartTextJoined(this.order.lines)
      const traitSpecs: Array<{ label: string; claimRe: RegExp; stateRe: RegExp; excludeRe?: RegExp }> = [
        { label: 'lemon_lime', claimRe: /\b(?:lemon|lime|lim[oó]n(?:es)?)\b/i, stateRe: /\b(?:limes?|lemons?|limon(?:es)?)\b/i },
        { label: 'no_sour_cream', claimRe: /\b(?:no|sin|without)\s+(?:sour\s*cream|crema)\b/i, stateRe: /\bno\s+(?:sour\s*cream|crema)\b|\bsin\s+crema\b/i },
        { label: 'no_rice', claimRe: /\b(?:no|sin|without)\s+(?:rice|arroz)\b/i, stateRe: /\bno\s+(?:rice|arroz)\b|\bmeat\s+only\b/i },
        { label: 'no_beans', claimRe: /\b(?:no|sin|without)\s+(?:beans?|frijol(?:es)?)\b/i, stateRe: /\bno\s+(?:beans?|frijol(?:es)?)\b|\bmeat\s+only\b/i },
        { label: 'no_cilantro', claimRe: /\b(?:no|sin|without)\s+cilantro\b/i, stateRe: /\bno\s+cilantro\b|\bsin\s+cilantro\b/i },
        { label: 'no_onion', claimRe: /\b(?:no|sin|without)\s+(?:onions?|cebollas?)\b/i, stateRe: /\bno\s+(?:onions?|cebolla)\b|\bsin\s+cebolla\b/i },
        { label: 'no_guac', claimRe: /\b(?:no|sin|without)\s+(?:guacamole|guac|aguacate)\b/i, stateRe: /\bno\s+(?:guacamole|guac)\b|\bsin\s+(?:guacamole|aguacate)\b/i },
        { label: 'guacamole_added', claimRe: /\b(?:guacamole|guac|aguacate)\b[^.?!]{0,20}\b(?:added|agregad[oa]|on\s+both|en\s+ambos)\b|\b(?:added|agregu[eé]|anot[eé])\b[^.?!]{0,25}\b(?:guacamole|guac|aguacate)\b/i, stateRe: /\b(?:guacamole|guac|aguacate)\b/i, excludeRe: /\b(?:no|sin|without)\s+(?:guacamole|guac|aguacate)\b/i },
        { label: 'light_cream', claimRe: /\b(?:poca\s+crema|light\s+(?:sour\s*)?cream)\b/i, stateRe: /\b(?:poca\s+crema|light\s+(?:sour\s*)?cream)\b/i },
        { label: 'well_done_crispy', claimRe: /\b(?:bien\s+doradit[oa]|extra\s+crispy|sin\s+grasa|no\s+grease)\b/i, stateRe: /\b(?:dorad[oa]|crispy|well\s*done|sin\s+grasa|no\s+grease)\b/i },
        { label: 'diet_drink', claimRe: /\b(?:diet\s+coke|coca\s+de\s+dieta|dieta)\b/i, stateRe: /\bdiet\b|\bdieta\b/i },
        { label: 'no_tomato', claimRe: /\b(?:no|sin|without)\s+(?:tomato(?:es)?|tomate|jitomate)\b/i, stateRe: /\bno\s+(?:tomato|tomate|jitomate)|\bsin\s+(?:tomato|tomate|jitomate)/i },
        { label: 'no_lettuce', claimRe: /\b(?:no|sin|without)\s+(?:(?:tomato(?:es)?|tomate|jitomate)\s+(?:ni|y|and|,)\s+)?(?:lettuce|lechuga)\b/i, stateRe: /\bno\s+(?:lettuce|lechuga)|\bsin\s+(?:lettuce|lechuga)/i },
        { label: 'no_ice', claimRe: /\b(?:no|sin|without)\s+(?:ice|hielo)\b/i, stateRe: /\bno\s+ice\b|\bsin\s+hielo\b/i },
        { label: 'light_ice', claimRe: /\b(?:light|easy|poco|poquito|menos)\s+(?:de\s+)?(?:ice|hielo)\b/i, stateRe: /\b(?:poco|light|easy)\s+hielo\b|\blight\s+ice\b|\b\[ph\]\b/i },
        { label: 'with_lettuce', claimRe: /\b(?:con|with|added|agregu[eé]|anot[eé])\s+(?:la\s+)?(?:lechuga|lettuce)\b|\b(?:lechuga|lettuce)\s+(?:aparte|on\s+the\s+side)\b/i, stateRe: /\b(?:lechuga|lettuce)\b/i, excludeRe: /\b(?:no|sin|without)\s+(?:lechuga|lettuce)\b/i },
        { label: 'extra_cream', claimRe: /\b(?:extra|doble|double)\s+(?:sour\s*cream|crema)\b/i, stateRe: /\b(?:sour\s*cream|crema)\b/i, excludeRe: /\b(?:no|sin|without)\s+(?:sour\s*cream|crema)\b/i },
        { label: 'guac_on_side', claimRe: /\b(?:guacamole|guac|aguacate)\s+(?:aparte|al\s+lado|on\s+the\s+side)\b/i, stateRe: /\b(?:guacamole|guac|aguacate)\b[^|]*\b(?:aparte|side)\b/i },
        { label: 'plain_meat_only', claimRe: /\b(?:solo\s+carne|pura\s+carne|meat\s+only|plain)\b/i, stateRe: /\b(?:solo\s+carne|plain|meat\s+only)\b/i },
        { label: 'cilantro_y_cebolla', claimRe: /\b(?:cilantro\s*(?:,|y|and|&)\s*(?:cebollas?|onions?)|(?:cebollas?|onions?)\s*(?:,|y|and|&)\s*cilantro)\b/i, stateRe: /\bonions?\s*(?:&|and)\s*cilantro\b|\bcilantro\b.*\bcebolla\b|\bcebolla\b.*\bcilantro\b/i },
        { label: 'side_onion_or_cilantro', claimRe: /\b(?:onions?|cebollas?|cilantro)\b[^.?!]{0,20}\b(?:on\s+the\s+side|aparte|al\s+lado)\b|\b(?:agregu[eé]|anot[eé]|added)\b[^.?!]{0,25}\b(?:onions?|cebollas?|cilantro)\b/i, stateRe: /\bonions?\s+&?\s*cilantro\b|\bcebolla\b|\bcilantro\b/i },
        { label: 'super_burrito', claimRe: /\bsuper\s+burritos?\b|\bburrito\s+super\b/i, stateRe: /\bsuper\s+burrito\b/i, excludeRe: /\b(?:instead\s+of|en\s+vez\s+de|not\s+a|no\s+es)\s+(?:a\s+|un\s+)?super\s+burrito\b/i },
        { label: 'salsa_verde', claimRe: /\b(?:salsa\s+verde|green\s+salsa)\b/i, stateRe: /\bsalsa\s+verde\b|\bgreen\s+salsa\b/i },
        { label: 'salsa_roja', claimRe: /\b(?:salsa\s+roja|red\s+salsa)\b/i, stateRe: /\bsalsa\s+roja\b|\bred\s+salsa\b/i },
        { label: 'salsa_added', claimRe: /\b(?:agreg(?:amos|u[eé]|o)|le\s+agrego|anot(?:amos|[eé]|o)|added|putting)\b[^.?!]{0,40}\b(?:las\s+salsas?|salsa\s+picante|hot\s+sauce)\b/i, stateRe: /\bsalsa\b|\bsauce\b/i, excludeRe: /\b(?:sin|no|without)\s+salsa\b/i },
        { label: 'frijol_added', claimRe: /\b(?:agreg(?:amos|u[eé]|o)|le\s+agrego|anot(?:amos|[eé]|o)|added|putting)\b[^.?!]{0,45}\b(?:frijol(?:es|itos)?|beans?)\b/i, stateRe: /\bfrijol|\bbeans?\b/i, excludeRe: /\b(?:sin|no|without)\s+(?:frijol|beans?)\b/i },
        { label: 'cebolla_asada_added', claimRe: /\b(?:agreg(?:amos|u[eé]|o)|le\s+agrego|anot(?:amos|[eé]|o)|added|putting)\b[^.?!]{0,40}\b(?:cebolla\s+asada|grilled\s+onions?)\b/i, stateRe: /\bcebolla\s+asada\b|\bgrilled\s+onions?\b/i, excludeRe: /\b(?:sin|no|without)\s+(?:cebolla\s+asada|grilled\s+onions?)\b/i },
        { label: 'jalapeno', claimRe: /\b(?:jalape[ñn]os?)\b/i, stateRe: /\bjalapeno/i },
        { label: 'side_of_rice', claimRe: /\b(?:side\s+(?:order\s+)?of\s+rice|orden\s+de\s+arroz)\b/i, stateRe: /\b(?:rice|arroz)\b/i },
        { label: 'jack_cheese_added', claimRe: /\b(?:with|con)\s+(?:extra\s+)?(?:jack\s+cheese|monterey\s+jack|queso\s+jack)\b|\b(?:added|agregu[eé]|agregamos|le\s+agreg\w*|le\s+puse)\b[^.?!]{0,25}\b(?:jack\s+cheese|monterey\s+jack|queso\s+jack)\b/i, stateRe: /\b(?:jack\s+cheese|monterey\s+jack|queso\s+jack)\b/i, excludeRe: /\b(?:no|sin|without)\s+(?:jack\s+)?(?:cheese|queso)\b/i },
        { label: 'cheese_added', claimRe: /\b(?:agreg(?:amos|u[eé]|o)|le\s+(?:agreg|pon|pus)\w*|anot(?:amos|[eé]|o)|added|putting)\b[^.?!]{0,25}\b(?:queso|cheese)\b/i, stateRe: /\b(?:jack\s+cheese|monterey\s+jack|queso|cheese|super\s+burrito|quesadilla|mulita|nachos)\b/i, excludeRe: /\b(?:no|sin|without)\s+(?:jack\s+)?(?:cheese|queso)\b/i },
      ]
      let universalTraitMissing: string | null = null
      const pendingNotesNormForAntiLie = normalizeKoreText(this.pending?.notes || '')
      if (hasAffirmClaim && !isNegativeDisclaimer) {
        for (const tr of traitSpecs) {
          if (
            tr.claimRe.test(declarativeOnly) &&
            (!tr.excludeRe || !tr.excludeRe.test(declarativeOnly)) &&
            !tr.stateRe.test(afterCartText) &&
            !tr.stateRe.test(beforeCartText) &&
            !(tr.label === 'no_ice' && tr.stateRe.test(pendingNotesNormForAntiLie))
          ) {
            universalTraitMissing = tr.label
            break
          }
        }
        if (
          !universalTraitMissing &&
          /\b(?:quit[eé]|quito|removed|took\s+off)\b[^.?!]{0,25}\b(?:taco|burrito|quesadilla|mulita|torta|sope|drink|coke|horchata)\b/i.test(declarativeOnly) &&
          totalCartPieces(this.order.lines) >= totalCartPieces(orderBeforeTurn.lines)
        ) {
          universalTraitMissing = 'remove_item_noop'
        }
        // v1.6.51 (P0 #1072 / 7bb3502f): impedir confirmar un platillo con carne ("Got it, 2 al pastor tacos") si NO existe en el carrito
        if (
          !universalTraitMissing &&
          !/\b(?:quit[eé]|quito|removed|took\s+off|instead\s+of|en\s+vez\s+de|no\s+tenemos|no\s+manejamos|ya\s+ten[ií]a)\b/i.test(
            declarativeOnly
          )
        ) {
          const claimedMeatDishRe =
            /\b(?:(tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?)\s+(?:(?:regular(?:es)?|super|supreme)\s+)?(?:de|al)\s+(?:la\s+)?(asada|carne\s+asada|pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo|milanesa|cubana|jam[oó]n|salchicha)|(asada|carne\s+asada|al\s+pastor|pastor|chicken|pollo|carnitas|cabeza|lengua|buche|chorizo|milanesa|cubana|ham|jam[oó]n|sausage|salchicha)\s+(tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?))\b/gi
          let cm: RegExpExecArray | null
          while ((cm = claimedMeatDishRe.exec(declarativeOnly)) !== null) {
            const rawDish = (cm[1] || cm[4] || '').toLowerCase().replace(/s$/, '')
            const rawMeat = (cm[2] || cm[3] || '').toLowerCase()
            const meatsFound = extractCanonicalMeats(rawMeat)
            if (!rawDish || meatsFound.length !== 1) continue
            const targetMeatNorm = normalizeKoreText(meatsFound[0])
            const existsInCart = this.order.lines.some((l) => {
              const ln = normalizeKoreText(l.name)
              if (rawDish === 'taco' && /^taco\s+plate\b/.test(ln)) return false
              return ln.includes(rawDish) && ln.includes(targetMeatNorm)
            })
            if (!existsInCart) {
              universalTraitMissing = `missing_claimed_item(${meatsFound[0]}_${rawDish})`
              break
            }
          }
        }
        // v1.6.52 (23:27:21): verificar que si Kora dice "with jack cheese/cheese on your <meat> burrito", esa línea EXACTA tenga queso!
        if (!universalTraitMissing) {
          const cheeseOnDishRe =
            /\b(?:(?:with|con)|(?:agreg(?:amos|u[eé]|o)|le\s+(?:agreg|pon|pus)\w*|added))\s+(?:extra\s+)?(?:jack\s+cheese|monterey\s+jack|queso\s+jack|cheese|queso)\b[^.?!]{0,45}\b(?:(?:on|en|a)\s+(?:your|the|su|el|la)|al)\s+(?:(?:regular|super)\s+)?(?:(asada|carne\s+asada|pastor|al\s+pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo)\s+)?(burrito|taco|sope|mulita|torta)(?:\s+(?:regular|super))?(?:\s+(?:de|al)\s+(asada|carne\s+asada|pastor|al\s+pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo))?\b/i
          const chm = cheeseOnDishRe.exec(declarativeOnly)
          if (chm && !/\b(?:no|sin|without)\s+(?:jack\s+)?(?:cheese|queso)\b/i.test(chm[0])) {
            const rawM = chm[1] || chm[3] || ''
            const cMeat = rawM ? extractCanonicalMeats(rawM)[0] : ''
            const cDish = chm[2].toLowerCase()
            const targetLine = this.order.lines.find((l) => {
              const ln = normalizeKoreText(l.name)
              if (!ln.includes(cDish)) return false
              if (cMeat && !ln.includes(normalizeKoreText(cMeat))) return false
              return true
            })
            if (targetLine) {
              const tName = normalizeKoreText(targetLine.name)
              const lineHasCheese =
                /\bsuper\b|\bqueso\b|\bcheese\b/.test(tName) ||
                targetLine.modifiers.some((m) => /\b(?:jack\s+cheese|monterey\s+jack|cheese|queso)\b/i.test(m.name) && !/\bno\s+/i.test(m.name))
              if (!lineHasCheese) {
                universalTraitMissing = `missing_cheese_on_line(${targetLine.lineId})`
              }
            }
          }
        }
      }
      const hasTierChangeClaimVerb =
        /\b(?:cambi(?:ad[oa]|e|é|o|ó|amos)|correg(?:id[oa]|í|imos)|actualiz(?:ad[oa]|é|amos)|pas(?:ad[oa]|é|amos)|changed|updated|switched|fixed|downgraded|upgraded)\b/i.test(
          declarativeOnly
        )
      let claimsTierMismatch = false
      if (hasTierChangeClaimVerb && !isNegativeDisclaimer) {
        const claimedTierMatch =
          /\b(regular|normal|super|supreme)\s+(burritos?|quesadillas?|mulitas?)\b|\b(burritos?|quesadillas?|mulitas?)\s+(regular(?:es)?|normal(?:es)?|super|supreme)\b|\b(?:a|to|into)\s+(?:un[ao]?\s+|a\s+)?(regular|normal|super|supreme)\b/i.exec(
            declarativeOnly
          )
        if (claimedTierMatch) {
          const claimedTierRaw = (claimedTierMatch[1] || claimedTierMatch[4] || claimedTierMatch[5] || '').toLowerCase()
          const claimedIsSuper = claimedTierRaw === 'super' || claimedTierRaw === 'supreme'
          const claimedFamRaw = (claimedTierMatch[2] || claimedTierMatch[3] || '').toLowerCase().replace(/s$/, '')
          const claimedMeats = extractCanonicalMeats(declarativeOnly)
          const matchingLines = this.order.lines.filter((l) => {
            const ln = normalizeKoreText(l.name)
            const famOk = claimedFamRaw ? ln.includes(claimedFamRaw) : /\b(?:burrito|quesadilla|mulita)\b/.test(ln)
            if (!famOk || this.isMeatlessMenuItem(l.name)) return false
            if (claimedMeats.length > 0) {
              return claimedMeats.some((m) => ln.includes(normalizeKoreText(m)))
            }
            return true
          })
          if (matchingLines.length > 0 && !matchingLines.some((l) => /\bsuper\b/i.test(l.name) === claimedIsSuper)) {
            claimsTierMismatch = true
          }
        }
      }
      const contradictoryPolarity = detectContradictoryModifierPolarity(reply)
      if (contradictoryPolarity) {
        toolsExecuted.push(`guard:contradictory_polarity(${contradictoryPolarity.en})`)
        this.sessionErrorOrCorrectionCount += 1
        this.lastFailedTurnAtMs = Date.now()
        const polPron = /\b(?:crema|cebolla|lechuga|mayonesa|salsa)\b/i.test(contradictoryPolarity.es) ? 'la' : 'lo'
        reply =
          this.lang === 'en'
            ? `Just to confirm — do you want no ${contradictoryPolarity.en}, or ${contradictoryPolarity.en} on the side?`
            : `Para confirmar, ¿${polPron} prefiere sin ${contradictoryPolarity.es} o con ${contradictoryPolarity.es} aparte?`
      } else if (
        claimsCheeseMissingInCart ||
        claimsSideCarneMissingMeatInCart ||
        claimsPhantomUpdate ||
        claimsTierMismatch ||
        claimsBothSuperMismatch ||
        claimsTortaEggCheeseMismatch ||
        claimsOnionInsideConflict ||
        Boolean(universalTraitMissing)
      ) {
        const honestSpoken = formatKoreSpokenOrderReadback(this.order, { lang: this.lang, includeTotal: false }).itemsReadback
        const antiLieTag = claimsTierMismatch ? 'tier_mismatch' : universalTraitMissing || ''
        toolsExecuted.push(`guard:anti_lie_cart_readback${antiLieTag ? `(${antiLieTag})` : ''}`)
        this.sessionErrorOrCorrectionCount += 1
        this.lastFailedTurnAtMs = Date.now()
        reply =
          this.lang === 'en'
            ? `Wait — right now I still have ${honestSpoken}. Could you tell me that change again so I make sure it's saved?`
            : `Espere — en este momento todavía tengo ${honestSpoken}. ¿Me repite ese cambio para asegurarme de anotarlo?`
      }
    }
    // v1.6.23 (B1 / S15 #94c6f9b7): jamás rechazar "meat and cheese tacos" como "We don't sell cheese tacos"
    if (
      /\b(?:don'?t\s+sell\s+cheese\s+tacos?|no\s+(?:vendemos|tenemos|manejamos)\s+tacos?\s+de\s+queso)\b/i.test(reply) &&
      /\b(?:meat|carne|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/i.test(customerText) &&
      /\b(?:cheese|queso)\b/i.test(customerText) &&
      /\btacos?\b/i.test(customerText)
    ) {
      toolsExecuted.push('guard:rewrite_meat_and_cheese_taco_reject')
      const meats = extractCanonicalMeats(customerText)
      if (meats.length === 0) {
        this.pending = {
          kind: 'meat',
          rawDishName: 'Taco',
          quantity: extractExplicitQuantityNearDish(customerText, 'Taco'),
          modifiers: ['Jack Cheese'],
          askedAtMs: Date.now(),
        }
        reply =
          this.lang === 'en'
            ? 'We can add cheese to any meat taco! Which meat would you like?'
            : '¡Sí podemos agregarle queso a cualquier taco de carne! ¿De qué carne los prefiere?'
      } else {
        reply =
          this.lang === 'en'
            ? `Sure, we can make ${meats[0]} tacos with cheese. How many would you like?`
            : `Claro, sí hacemos tacos de ${meats[0]} con queso. ¿Cuántos le gustaría?`
      }
    }

    // Cero lista de 11 carnes salvo que el cliente pregunte qué carnes hay (Orden #1012: 8 s -> clip RAM amable `ask_meat_es`):
    if (
      this.pending?.kind === 'meat' &&
      !/taco\s*plate/i.test(this.pending.rawDishName || '') &&
      !/\b(?:taco\s*plate|incluye\s+3\s+tacos|includes\s+3\s+tacos|arroz\s+y\s+frijol|rice\s+and\s+beans)\b/i.test(reply) &&
      !swappedPendingDishInTurn &&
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
    const isBareDigitParrotNoMutation =
      !hadSuccessfulMutation &&
      flatActions.length === 0 &&
      this.order.sessionKind !== 'driver_pickup' &&
      !this.awaitingDriverPickupInfo &&
      /^\s*\d{1,5}[.!?,\s]*$/.test(customerText) &&
      /\b\d{1,5}\b/.test(reply)
    const acForNoise = this.currentTurnAcoustics
    const isTurn1FaintOrLowSnrNoAction =
      this.order.lines.length === 0 &&
      flatActions.length === 0 &&
      !BENIGN_NON_CONFUSION_TURN_RE.test(customerText) &&
      Boolean(
        acForNoise &&
          Number.isFinite(acForNoise.speechPeakDbFs) &&
          acForNoise.speechPeakDbFs < -16 &&
          ((Number.isFinite(acForNoise.speechP90DbFs) && acForNoise.speechP90DbFs < -35) ||
            (Number.isFinite(acForNoise.snrHp85Db) && acForNoise.snrHp85Db < 14))
      )
    // Cero sermones de 10 s por ruido ASR (`7:25:55` "8 pulgadas" y `14:09` "dog" -> "hot dog"), SIN aplastar productos reales no-menú (Elote/Fajita/Tripa)!
    if (
      !hadSuccessfulMutation &&
      !this.pending &&
      !customerAskedQuestion &&
      !shouldClose &&
      !RECAP_TURN_INTRO_RE.test(customerText) &&
      !toolsExecuted.some((t) => t.startsWith('guard:anti_lie_cart_readback')) &&
      (isStraySingleWordNoise ||
        isBareDigitParrotNoMutation ||
        (!/\b(?:no\s+manejamos|no\s+vendemos|no\s+tenemos|don'?t\s+(?:carry|serve|have|sell))\b/i.test(reply) &&
          (isTurn1FaintOrLowSnrNoAction ||
            (flatActions.length === 0 &&
              (reply.length > 95 ||
                NOISE_SERMON_REPLY_RE.test(reply) ||
                /\b(?:no\s+le\s+entend[ií]|no\s+le\s+escuch[eé]|didn'?t\s+(?:catch|hear|understand))\b/i.test(reply))) ||
            (hadToolFailure && /\b(?:pulgadas?|inches?|cent[ií]metros?)\b/i.test(customerText)))))
    ) {
      this.hadConfusionOrRepeatInSession = true
      this.sessionErrorOrCorrectionCount += 1
      this.lastFailedTurnAtMs = Date.now()
      reply = this.lang === 'en' ? REPEAT_NOISE_REPLY_EN : REPEAT_NOISE_REPLY_ES
    }
    if (hadNonClarifyFailure || findUnavailableMeatsInText(customerText).length > 0) {
      this.hadConfusionOrRepeatInSession = true
      this.sessionErrorOrCorrectionCount += 1
      this.lastFailedTurnAtMs = Date.now()
    }

    // Seguimiento de confusión consecutiva para auto-handoff seguro a cajera (>= 3 turnos fallidos reales sin recuperación).
    // Jamás incrementar en saludos, esperas, cortesías, fragmentos cortos ni charlas sanas con acompañantes ("Hey Carlos, do you want a burrito?" 13:37).
    const isBenignOrShortNoise =
      BENIGN_NON_CONFUSION_TURN_RE.test(customerText) ||
      isStraySingleWordNoise ||
      (!awaitingClosingExtra &&
        normTurnWords.length <= 2 &&
        normTurnWords.join(' ').length <= 12 &&
        !EXTRA_DISH_ONLY_RE.test(customerText))
    const replySignalsConfusion =
      reply === REPEAT_NOISE_REPLY_ES ||
      reply === REPEAT_NOISE_REPLY_EN ||
      /\b(?:no\s+le\s+escuch|no\s+logro\s+escucharle|acercarse.*pantalla|no\s+entend|me\s+(?:lo\s+)?repite|didn'?t\s+(?:catch|understand)|trouble\s+hearing\s+you|closer\s+to\s+the\s+screen|could\s+you\s+repeat|sorry.*missed)\b/i.test(reply)
    const isUnrecoveredConfusion =
      !isBenignOrShortNoise &&
      ((!hadSuccessfulMutation && hadToolFailure && !this.pending && !guardOverrideReply) ||
        (!hadSuccessfulMutation && flatActions.length === 0 && !this.pending && !customerAskedQuestion && !shouldClose && replySignalsConfusion))
    if (hadSuccessfulMutation || this.pending || shouldClose) {
      this.consecutiveFailureTurns = 0
    } else if (isUnrecoveredConfusion) {
      this.consecutiveFailureTurns += 1
      if (this.consecutiveFailureTurns >= 2) {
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
      reply = reply.replace(/\baparte\b/gi, 'adentro')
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
    // v1.6.29 (#f3e64ac4): Retener bebida sin tamaño mencionada junto a pending 'tier'/'meat' ("un burrito de Gavilán y una jamaica")
    // y encadenar pregunta de tamaño en vez de olvidar la bebida y preguntar "¿de qué sabor?"!
    const lastCustEntry = [...this.history].reverse().find((h) => h.role === 'customer')
    const lastCustText = lastCustEntry?.text || ''
    const SIZE_DRINK_MENTION_RE =
      /\b(?:(jamaica|hibiscus)|(horchata)|(tamarindo|tamarind)|(pi[ñn]a|pineapple)|(coca(?:\s*cola)?|coke)|(sprite)|(fanta)|(lemonade|limonada)|(iced\s+tea|tea))\b/i
    const hasExplicitDrinkSizeInLastCust = /\b(?:mediana?s?|medium|med|grandes?|large|lg|chica?s?|small|sm|22\s*oz|32\s*oz)\b/i.test(lastCustText)
    // v1.6.38 (P1-3, #1509): Preservar cláusulas de comida acompañantes ("...y un taco de asada" / "...y un taco") cuando clarify_drink_size toma pending!
    const addedFoodLineInTurn = newlyAddedInTurn.some((l) => !ANY_DRINK_LINE_RE.test(l.name))
    if (
      !shouldCloseSession &&
      this.pending &&
      (this.pending.kind === 'drink_size' || this.pending.kind === 'drink_flavor') &&
      !addedFoodLineInTurn &&
      lastCustText &&
      EXTRA_DISH_ONLY_RE.test(lastCustText)
    ) {
      const foodClauses = lastCustText
        .split(/\b(?:y|e|and|plus|tambi[eé]n|also|con|with)\b|[,;]+/i)
        .map((c) => c.trim())
        .filter(
          (c) =>
            Boolean(c) &&
            EXTRA_DISH_ONLY_RE.test(c) &&
            !ANY_DRINK_LINE_RE.test(c) &&
            !/\b(?:horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|aguas?\s+frescas?|cocas?|cokes?|sprites?|fantas?|lemonades?|limonadas?|iced\s*teas?)\b/i.test(
              c
            )
        )
      if (foodClauses.length > 0) {
        const fc = foodClauses[0]
        const fcNorm = normalizeKoreText(fc)
        const fcDish =
          /\btacos?\b/.test(fcNorm) && !/\bplate\b/.test(fcNorm)
            ? 'Taco'
            : /\bsopes?\b/.test(fcNorm)
              ? 'Sope'
              : /\btortas?\b/.test(fcNorm)
                ? 'Torta'
                : /\bburritos?\b/.test(fcNorm)
                  ? 'Burrito'
                  : /\bquesadillas?\b/.test(fcNorm)
                    ? 'Quesadilla'
                    : /\bmulitas?\b/.test(fcNorm)
                      ? 'Mulita'
                      : null
        if (fcDish) {
          const fcQty = extractExplicitQuantityNearDish(fc, fcDish)
          const fcMeats = extractCanonicalMeats(fc)
          const fcSuper = /\b(?:super|supreme|suprem[ao])\b/i.test(fc)
          const fcReg = /\b(?:regular(?:es)?|normal(?:es)?|sencill[oa]s?|plain)\b/i.test(fc)
          const needsTier = fcDish === 'Burrito' || fcDish === 'Quesadilla' || fcDish === 'Mulita'
          if (fcMeats.length === 1 && (!needsTier || fcSuper || fcReg)) {
            const targetFoodSku = `${needsTier && fcSuper ? 'Super ' : ''}${fcDish} ${fcMeats[0]}`.trim()
            const alreadyHasSameFood = this.order.lines.some((l) => normalizeKoreText(l.name) === normalizeKoreText(targetFoodSku))
            if (!alreadyHasSameFood) {
              const outComp = applyKoreTool(
                this.order,
                this.menu,
                'add_item',
                { item_name: targetFoodSku, quantity: fcQty },
                this.buildToolOpts(`${targetFoodSku} ${fcSuper ? 'super' : 'regular'}`)
              )
              if (outComp.result.ok) {
                this.order = outComp.state
                const compLine = this.order.lines[this.order.lines.length - 1]
                if (compLine) {
                  this.lastAddedLineId = compLine.lineId
                  this.lastAddedAtMs = Date.now()
                }
                const compSpoken = formatKoreSpokenOrderReadback(
                  { ...this.order, lines: compLine ? [compLine] : [] },
                  { lang: this.lang, includeTotal: false }
                ).itemsReadback
                rawReply = `${this.nextAck(this.lang)}, ${compSpoken}. ${rawReply}`.trim()
                clipKey = undefined
                toolsExecuted.push(`add_item:preserved_companion_on_drink_size(${fcQty}x ${targetFoodSku})`)
              }
            }
          } else {
            this.queuedFoodItem = {
              rawDishName: fcDish,
              quantity: fcQty,
              ...(fcMeats[0] ? { meat: fcMeats[0] } : {}),
              ...(fcSuper ? { tier: 'super' } : fcReg ? { tier: 'regular' } : {}),
            }
            toolsExecuted.push(`pending:queued_food(${fcQty}x ${fcDish}${fcMeats[0] ? ' ' + fcMeats[0] : ''})`)
          }
        }
      }
    } else if (this.queuedFoodItem && !this.pending) {
      const qf = this.queuedFoodItem
      this.queuedFoodItem = null
      const wasClosingBeforeQueuedFood = shouldCloseSession
      shouldCloseSession = false
      closeReason = undefined
      this.order = { ...this.order, status: 'building' }
      const addedPrefixOnClose =
        wasClosingBeforeQueuedFood && newlyAddedInTurn.length > 0
          ? `${this.nextAck(this.lang)}, ${formatKoreSpokenOrderReadback({ ...this.order, lines: newlyAddedInTurn }, { lang: this.lang, includeTotal: false }).itemsReadback}.`
          : rawReply
              .replace(/(?:¿\s*alguna\s+bebida(?:\s+o\s+postre)?\s*\?|¿\s*algo\s+m[aá]s(?:\s+para\s+su\s+orden)?\s*\?|¿\s*qu[eé]\s+m[aá]s\s+le\s+pongo\s*\?|any\s+drink(?:\s+or\s+dessert)?\s*\?|anything\s+else(?:\s+for\s+(?:you|your\s+order))?\s*\?|what\s+else\s*\?)\s*$/i, '')
              .trim()
      if (!qf.meat) {
        this.pending = {
          kind: 'meat',
          rawDishName: qf.tier === 'super' ? `Super ${qf.rawDishName}` : qf.rawDishName,
          quantity: qf.quantity,
          tier: qf.tier,
          askedAtMs: Date.now(),
        }
        const askMeat =
          this.lang === 'en'
            ? `And which meat would you like for your ${qf.rawDishName.toLowerCase()}?`
            : `¿Y de qué carne le gustaría su ${qf.rawDishName.toLowerCase()}?`
        rawReply = addedPrefixOnClose ? `${addedPrefixOnClose} ${askMeat}`.replace(/\s+/g, ' ').trim() : askMeat
        clipKey = undefined
        toolsExecuted.push(`pending:chained_queued_food_meat(${qf.rawDishName})`)
      } else {
        const baseWithM = `${qf.rawDishName} ${qf.meat}`
        this.pending = {
          kind: 'tier',
          rawDishName: baseWithM,
          quantity: qf.quantity,
          meat: qf.meat,
          tierAskCount: 1,
          askedAtMs: Date.now(),
        }
        const askTier = formatRegularOrSuperQuestion(baseWithM, qf.quantity, this.lang)
        rawReply = addedPrefixOnClose ? `${addedPrefixOnClose} ${askTier}`.replace(/\s+/g, ' ').trim() : askTier
        clipKey = undefined
        toolsExecuted.push(`pending:chained_queued_food_tier(${baseWithM})`)
      }
    }

    if (shouldCloseSession) {
      this.queuedDrink = null
      this.queuedCoffeeLineId = null
      this.queuedFoodItem = null
    } else if (this.pending && (this.pending.kind === 'tier' || this.pending.kind === 'meat') && lastCustText) {
      const dm = lastCustText.match(SIZE_DRINK_MENTION_RE)
      if (dm && !hasExplicitDrinkSizeInLastCust) {
        const canonicalDrink = dm[1]
          ? 'Jamaica'
          : dm[2]
            ? 'Horchata'
            : dm[3]
              ? 'Tamarindo'
              : dm[4]
                ? 'Piña'
                : dm[5]
                  ? 'Coke'
                  : dm[6]
                    ? 'Sprite'
                    : dm[7]
                      ? 'Fanta'
                      : dm[8]
                        ? 'Lemonade'
                        : 'Iced Tea'
        const alreadyInCart = this.order.lines.some((l) => normalizeKoreText(l.name).includes(normalizeKoreText(canonicalDrink)))
        if (!alreadyInCart) {
          this.queuedDrink = { rawName: canonicalDrink, quantity: 1 }
          toolsExecuted.push(`pending:queued_drink(${canonicalDrink})`)
        }
      }
    } else if (this.queuedDrink && !this.pending) {
      const qd = this.queuedDrink
      this.queuedDrink = null
      const alreadyInCart = this.order.lines.some((l) => normalizeKoreText(l.name).includes(normalizeKoreText(qd.rawName)))
      if (!alreadyInCart && this.order.lines.length > 0) {
        this.pending = {
          kind: 'drink_size',
          rawDishName: qd.rawName,
          quantity: qd.quantity,
          askedAtMs: Date.now(),
        }
        const drinkAsk =
          this.lang === 'en'
            ? `And would you like your ${qd.rawName} Medium or Large?`
            : `¿Y ${qd.quantity > 1 ? 'sus' : 'su'} ${qd.rawName} ${formatDrinkSizeQuestion(qd.rawName, qd.quantity, 'es').replace(/^¿/, '')}`
        rawReply = rawReply
          .replace(/(?:¿\s*alguna\s+bebida(?:\s+o\s+postre)?\s*\?|¿\s*algo\s+m[aá]s(?:\s+para\s+su\s+orden)?\s*\?|¿\s*qu[eé]\s+m[aá]s\s+le\s+pongo\s*\?|any\s+drink(?:\s+or\s+dessert)?\s*\?|anything\s+else(?:\s+for\s+(?:you|your\s+order))?\s*\?|what\s+else\s*\?)\s*$/i, '')
          .trim()
        rawReply = rawReply ? `${rawReply} ${drinkAsk}` : drinkAsk
        clipKey = undefined
        toolsExecuted.push(`pending:chained_queued_drink(${qd.rawName})`)
      }
    }

    // v1.6.30 + v1.8.3 (Fix 4:24 PM bb7416ec): Si en este turno se agregó un Super Nachos nuevo, buscar colocación en
    // el turno actual O en los últimos 3 turnos del cliente que mencionen "nacho" (para no perder "queso adentro, crema y
    // guacamole aparte" dicho antes de aclarar la carne y jamás re-preguntar!).
    if (!shouldCloseSession && newlyAddedInTurn.length > 0) {
      const nachosLine = [...newlyAddedInTurn].reverse().find((l) => /^super\s+nachos\b/i.test(l.name.trim()))
      if (nachosLine) {
        let inlineNp = parseNachosPlacementFromText(lastCustText, this.sessionNachosPlacement, false)
        let placementSourceText = lastCustText
        if (!inlineNp.specified) {
          const priorNachoTurns = this.history
            .slice(0, -1)
            .filter((h) => h.role === 'customer' && /\bnachos?\b/i.test(h.text))
            .slice(-3)
            .reverse()
          for (const prevN of priorNachoTurns) {
            const candidateNp = parseNachosPlacementFromText(prevN.text, this.sessionNachosPlacement, false)
            if (candidateNp.specified) {
              inlineNp = candidateNp
              placementSourceText = prevN.text
              break
            }
          }
        }
        if (inlineNp.specified) {
          const inlineTop = inlineNp.onTopOrInside || []
          const quesoMod = resolveNachosQuesoModifier(inlineNp.onSide, inlineTop)
          const builtInline = buildPlacementNotes(inlineNp.onSide, inlineTop, 'nachos')
          const mergedInlineNotes = mergePlacementIntoNotes(nachosLine.notes, builtInline.sideNote, builtInline.insideNote)
          const upd = applyKoreTool(
            this.order,
            this.menu,
            'update_item',
            {
              line_id: nachosLine.lineId,
              add_modifiers: [quesoMod],
              ...(mergedInlineNotes ? { notes: mergedInlineNotes } : {}),
            },
            this.buildToolOpts(placementSourceText)
          )
          if (upd.result.ok) this.order = upd.state
          this.sessionNachosPlacement = { allOnSide: inlineNp.allOnSide, onSide: [...inlineNp.onSide] }
          toolsExecuted.push(`nachos_placement:inline(${inlineNp.onSide.length ? inlineNp.onSide.join('+') : 'on_top'})`)
          if (inlineNp.onSide.length > 0 && !/aparte|on\s+the\s+side/i.test(rawReply)) {
            const sideSpoken = formatPlacementItemsSpoken(inlineNp.onSide, this.lang)
            const tailRe = /(?:¿\s*alguna\s+bebida(?:\s+o\s+postre)?\s*\?|¿\s*algo\s+m[aá]s(?:\s+para\s+su\s+orden)?\s*\?|¿\s*qu[eé]\s+m[aá]s\s+le\s+pongo\s*\?|any\s+drink(?:\s+or\s+dessert)?\s*\?|anything\s+else(?:\s+for\s+(?:you|your\s+order))?\s*\?|what\s+else\s*\?)\s*$/i
            const baseBody = rawReply.replace(tailRe, '').replace(/[.!]\s*$/, '').trim()
            rawReply =
              this.lang === 'en'
                ? `${baseBody} with ${sideSpoken} on the side. ${this.nextTailPrompt()}`
                : `${baseBody} con ${sideSpoken} aparte. ${this.nextTailPrompt()}`
            clipKey = undefined
          }
        } else if (!this.pending) {
          const askNp = formatNachosPlacementQuestion(this.lang, this.sessionNachosPlacement)
          this.pending = {
            kind: 'nachos_placement',
            lineId: nachosLine.lineId,
            rawDishName: nachosLine.name,
            quantity: nachosLine.quantity,
            askedAtMs: Date.now(),
          }
          rawReply = rawReply
            .replace(/(?:¿\s*alguna\s+bebida(?:\s+o\s+postre)?\s*\?|¿\s*algo\s+m[aá]s(?:\s+para\s+su\s+orden)?\s*\?|¿\s*qu[eé]\s+m[aá]s\s+le\s+pongo\s*\?|any\s+drink(?:\s+or\s+dessert)?\s*\?|anything\s+else(?:\s+for\s+(?:you|your\s+order))?\s*\?|what\s+else\s*\?)\s*$/i, '')
            .trim()
          rawReply = rawReply ? `${rawReply} ${askNp}` : askNp
          clipKey = undefined
          toolsExecuted.push(
            this.sessionNachosPlacement ? 'pending:nachos_placement_followup' : 'pending:nachos_placement_1st'
          )
        }
      }
    }

    // v1.8.3 (Fix 4:21 PM b647ba66): jamás permitir que el LLM afirme que un burrito regular o super lleva cebolla/cilantro/salsa adentro!
    if (
      /\bburritos?\b/i.test(rawReply) &&
      /(?:lleva|trae|incluye|comes?\s+with)\s+[^.]{0,80}(?:cebolla,\s*cilantro\s+y\s+salsa|onions?,\s*cilantro,?\s+and\s+salsa)/i.test(
        rawReply
      ) &&
      !/aparte|on\s+the\s+side/i.test(rawReply)
    ) {
      rawReply =
        this.lang === 'en'
          ? 'Our regular burrito comes with your choice of meat, rice, and beans inside — no onion, cilantro, or salsa unless you ask; they come on the side for free. The super adds Monterey Jack cheese, sour cream, and guacamole.'
          : 'El burrito regular lleva solo carne, arroz y frijoles adentro; no lleva cebolla, cilantro ni salsa adentro a menos que usted lo pida, pero van gratis aparte. El super agrega queso Monterey Jack, crema y guacamole.'
      if (this.pending?.kind === 'tier') {
        rawReply +=
          this.lang === 'en'
            ? (this.pending.quantity || 1) > 1
              ? ' Would you like those Regular or Super?'
              : ' Would you like it Regular or Super?'
            : ` ${formatRegularOrSuperQuestion(this.pending.rawDishName, this.pending.quantity || 1, 'es')}`
      }
      clipKey = undefined
      toolsExecuted.push('guard:fixed_burrito_no_salsa_onion_inside_claim')
    }

    // v1.8.1 (Fix 151946 "deme la orden que lleva tres taquitos" -> Kora explicó Taco Plate y preguntó carne sin setear `pending`):
    // Si el LLM preguntó de qué carne sin haber mutado el carrito ni creado `this.pending`, hidratar `this.pending = { kind: 'meat' }`!
    if (
      !this.pending &&
      this.order.lines.every((l) => this.turnStartLineIds.has(l.lineId)) &&
      /(?:de\s+qu[eé]\s+carne|qu[eé]\s+carnes?|which\s+meats?|what\s+(?:kind\s+of\s+)?meats?)\b/i.test(rawReply)
    ) {
      let inferredDish = ''
      if (/\btaco\s*plate\b|\bplato\s+de\s+(?:tres|3)\s+tacos\b|\b(?:tres|3)\s+tacos\s+con\s+arroz\s+y\s+frijoles\b/i.test(`${rawReply} ${lastCustText}`)) {
        inferredDish = 'Taco Plate'
      } else if (/\bsuper\s+burrito\b/i.test(`${rawReply} ${lastCustText}`)) {
        inferredDish = 'Super Burrito'
      } else if (/\bsuper\s+quesadilla\b/i.test(`${rawReply} ${lastCustText}`)) {
        inferredDish = 'Super Quesadilla'
      } else if (/\bsuper\s+mulita\b/i.test(`${rawReply} ${lastCustText}`)) {
        inferredDish = 'Super Mulita'
      } else if (/\bsuper\s+nachos?\b/i.test(`${rawReply} ${lastCustText}`)) {
        inferredDish = 'Super Nachos'
      }
      if (inferredDish) {
        this.pending = {
          kind: 'meat',
          rawDishName: inferredDish,
          quantity: 1,
          askedAtMs: Date.now(),
        }
        toolsExecuted.push(`guard:auto_hydrated_pending_meat(${inferredDish})`)
      }
    }

    // v1.6.45 (131646): bloquear pregunta fantasma Regular/Super cuando NO hay `pending`, ya existe burrito/quesadilla/mulita en carrito
    // y el turno NO mencionó ningún burrito/quesadilla/mulita nuevo (evita duplicar L4 Burrito Pollo -> L5 Burrito Pollo).
    if (
      !this.pending &&
      /(?:regular\s+or\s+super|regular\s+o\s+super)/i.test(rawReply) &&
      this.order.lines.some((l) => /\b(?:burrito|quesadilla|mulita)\b/i.test(l.name)) &&
      !/\b(?:burritos?|quesadillas?|mulitas?|burros?|otro|otra|another|more|mas)\b/i.test(
        normalizeKoreText(lastCustText)
      )
    ) {
      rawReply =
        this.lang === 'en'
          ? "Sorry, I didn't quite catch that — was that everything?"
          : 'Disculpe, no alcancé a escuchar bien — ¿sería todo?'
      clipKey = undefined
      toolsExecuted.push('guard:blocked_phantom_tier_reask')
    }

    // v1.6.30 (#85cf53c6): si quedó pending='tier' sobre un platillo (ej. Mulita Pollo) y la respuesta mencionó otro plato antes
    // (ej. "1 torta de asada. ¿La prefiere Regular o Super?"), nombrar explícitamente el platillo pendiente para no confundir.
    if (this.pending?.kind === 'tier' && this.pending.rawDishName) {
      const pNameNorm = normalizeKoreText(this.pending.rawDishName)
      const baseDishWord = pNameNorm.split(/\s+/)[0] || ''
      const replyNorm = normalizeKoreText(rawReply)
      const halfModRaw = (this.pending.modifiers || [])
        .map((m) => /^Half\s+(.+)$/i.exec(String(m).trim())?.[1]?.trim() || '')
        .find(Boolean)
      const missingHalfMeatInTierAsk =
        Boolean(halfModRaw) &&
        !replyNorm.includes(normalizeKoreText(halfModRaw!)) &&
        /(?:¿[^?]*?\bprefiere\s+regular\s+o\s+s[uú]per\s*\?|would\s+you\s+like\s+[^?]*?\bregular\s+or\s+super\s*\?)\s*$/i.test(
          rawReply
        )
      if (
        (baseDishWord &&
          !replyNorm.includes(baseDishWord) &&
          /(?:¿\s*(?:la|lo|las|los)\s+prefiere\s+regular\s+o\s+super\s*\?|would\s+you\s+like\s+(?:that|it|those)\s+regular\s+or\s+super\s*\?)/i.test(
            rawReply
          )) ||
        missingHalfMeatInTierAsk
      ) {
        const isPluralTier = (this.pending.quantity || 1) > 1
        let pretty = this.pending.rawDishName
          .replace(/^burritos?\s+/i, isPluralTier ? 'burritos de ' : 'burrito de ')
          .replace(/^quesadillas?\s+/i, isPluralTier ? 'quesadillas de ' : 'quesadilla de ')
          .replace(/^mulitas?\s+/i, isPluralTier ? 'mulitas de ' : 'mulita de ')
          .replace(/^tortas?\s+/i, isPluralTier ? 'tortas de ' : 'torta de ')
          .replace(/^(burrito|quesadilla|mulita|torta)$/i, (w) =>
            isPluralTier ? w.toLowerCase() + 's' : w.toLowerCase()
          )
          .toLowerCase()
        let enDishPretty = localizeDishNameEn(this.pending.rawDishName)
        if (halfModRaw) {
          const halfEs = halfModRaw.toLowerCase()
          const halfEn = /^pollo$/i.test(halfModRaw) ? 'chicken' : halfModRaw.toLowerCase()
          if (/\s+de\s+/.test(pretty)) {
            pretty = pretty.replace(/\s+de\s+(.+)$/, ' mitad $1 y mitad ' + halfEs)
          } else {
            pretty = pretty + ' mitad ' + halfEs
          }
          const enParts = enDishPretty.trim().split(/\s+/)
          if (enParts.length >= 2) {
            const enBaseDish = enParts[enParts.length - 1]
            const enMeat1 = enParts.slice(0, -1).join(' ')
            enDishPretty = 'half ' + enMeat1 + ' and half ' + halfEn + ' ' + enBaseDish
          }
        }
        const isFem = isSpanishFeminineDish(this.pending.rawDishName)
        const tierPron = isPluralTier ? (isFem ? 'las' : 'los') : isFem ? 'la' : 'lo'
        const namedAsk =
          this.lang === 'en'
            ? 'Would you like your ' + enDishPretty + ' Regular or Super?'
            : '¿' + (isPluralTier ? 'Sus ' : 'Su ') + pretty + ' ' + tierPron + ' prefiere Regular o Super?'
        rawReply = rawReply.replace(
          missingHalfMeatInTierAsk
            ? /(?:¿[^?]*?\bprefiere\s+regular\s+o\s+s[uú]per\s*\?|would\s+you\s+like\s+[^?]*?\bregular\s+or\s+super\s*\?)\s*$/i
            : /(?:¿\s*(?:la|lo|las|los)\s+prefiere\s+regular\s+o\s+super\s*\?|would\s+you\s+like\s+(?:that|it|those)\s+regular\s+or\s+super\s*\?)/i,
          namedAsk
        )
        clipKey = undefined
        toolsExecuted.push('guard:named_pending_tier_dish')
      }
    }

    // v1.6.46 (8854603c / lane1_20261229_135733_120s.wav): bloquear eco absurdo tipo "Disculpe, no manejamos linternas."
    // Cuando el cliente dice "Buenas tardes" suavemente y ASR oye 1 palabra rara no alimentaria, JAMÁS repetirla:
    // asumir error de micrófono/ASR y pedir con cortesía acercarse a la pantalla (clip RAM repeat_pull_screen_es/en 1.00x).
    const offMenuEchoMatch =
      !handoff?.shouldHandoffToCashier &&
      !toolsExecuted.some((t) => /unavailable_meat|non_menu_fast|free_tacos/i.test(t))
        ? /(?:(?:en\s+tacos\s+gavilan\s+)?no\s+(?:manejamos|vendemos|tenemos|hay|contamos\s+con)|we\s+(?:don'?t|do\s+not)\s+(?:carry|serve|sell|have|offer))\s+([^.,;!?]+)/i.exec(
            rawReply
          )
        : null
    if (offMenuEchoMatch) {
      const lastCustNormForEcho = normalizeKoreText(lastCustText)
      const lastCustWordsForEcho = lastCustNormForEcho.split(/\s+/).filter(Boolean)
      const echoedNorm = normalizeKoreText(offMenuEchoMatch[1] || '')
      const isLegitPhrase = /\b(?:problema|problem|cargo|costo|desayuno|breakfast|orden|order|pedido|cambio|change|dinero|cash|hora|servicio|sistema|linea|line)\b/i.test(
        echoedNorm
      )
      const isCustomerQuestion =
        /\?/.test(lastCustText) ||
        /\b(?:tienen|tienes|manejan|venden|hay|do\s+you\s+(?:have|sell|serve|carry)|can\s+i\s+(?:get|have)|quiero|dame|me\s+das?|i\s+want|give\s+me)\b/i.test(
          lastCustNormForEcho
        )
      const KNOWN_UNAVAILABLE_FOOD_RE =
        /\b(?:tripas?|fajitas?|menudo|pozole|mole|tamal(?:es)?|chilaquil(?:es)?|birria|pupusas?|ceviche|mariscos?|camaron(?:es)?|pescado|fish|shrimp|pizzas?|burgers?|hamburguesas?|fries|papas(?:\s+fritas)?|wings?|alitas?|sushi|pasta|hot\s*dogs?|salads?|ensaladas?|cakes?|pasteles?|donuts?|donas?|pies?|ice\s*cream|helados?|nieves?|lattes?|cappuccinos?|espresso|mocha|matcha|boba|beer|cerveza|alcohol|wine|vino|margarita|michelada|bacon|tocino|turkey|pavo|tofu|breakfast|desayuno|huevos?|eggs?|enchiladas?|flautas?|taquitos?|chimichangas?|churros?|elotes?|esquites?|atole|caldo|sopa|pepsi|dr\s*pepper|mountain\s+dew|root\s+beer|7\s*up|squirt|fresca|sidral|boing|jarritos?|sangria|gatorade|red\s*bull|monster|sparkling|mineral|free|gratis|cheese\s+taco|frijol(?:es)?|alambre|gringa|volcan|vampiro|pambazo|huarache|tlacoyo|gordita|memela|tlayuda|agua|tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|asada|pastor|pollo|carnitas|cabeza|lengua|buche|chorizo|pollo\s+asado|california|salsa|chile|jalapeno|cebolla|cilantro|limon|lime|guacamole|crema|queso|cheese|arroz|rice|beans|horchata|jamaica|tamarindo|pina|champurrado|cafe|coffee|flan|cheesecake|coca|coke|sprite|fanta|lemonade|limonada|tea)\b/i
      if (
        !isLegitPhrase &&
        !isCustomerQuestion &&
        lastCustWordsForEcho.length >= 1 &&
        lastCustWordsForEcho.length <= 3 &&
        !KNOWN_UNAVAILABLE_FOOD_RE.test(lastCustNormForEcho) &&
        !KNOWN_UNAVAILABLE_FOOD_RE.test(echoedNorm)
      ) {
        if (this.canAskPullCloserForTurn()) {
          rawReply = this.lang === 'en' ? PULL_CLOSER_SCREEN_EN : PULL_CLOSER_SCREEN_ES
          clipKey = this.lang === 'en' ? 'repeat_pull_screen_en' : 'repeat_pull_screen_es'
        } else {
          rawReply = this.lang === 'en' ? REPEAT_NOISE_REPLY_EN : REPEAT_NOISE_REPLY_ES
          clipKey = undefined
        }
        toolsExecuted.push(`guard:blocked_absurd_offmenu_echo(${echoedNorm.slice(0, 32)})`)
      }
    }

    // v1.6.49 (#8 epoch=17): en martes laboral (Taco Tuesday PT), jamás citar $2.29 como precio actual de los 9 tacos regulares.
    if (
      getPacificTimeContext(this.getSessionNow()).isTacoTuesday &&
      /\btacos?\b/i.test(rawReply) &&
      !/\b(?:taco\s+plate|plato\s+de\s+(?:3|tres)\s+tacos|party\s+tray|charola)\b/i.test(rawReply) &&
      /\$2\.29\b/.test(rawReply)
    ) {
      let replacedPrice = false
      rawReply = rawReply.replace(/\$2\.29\b/g, (match, offset: number, full: string) => {
        const before = full.slice(Math.max(0, offset - 30), offset)
        if (/(?:regular(?:ly|mente)?|reg\.?|normal(?:ly|mente)?|usually|precio\s+(?:normal|regular)|from|desde)\s*[:\-]?\s*(?:is|es|de|was|era)?\s*$/i.test(before)) {
          return match
        }
        replacedPrice = true
        return '$1.99'
      })
      if (replacedPrice) {
        clipKey = undefined
        toolsExecuted.push('guard:taco_tuesday_price_fix')
      }
    }

    // Contract DB-1 (v1.7.0): compuerta acústica pura universal para repeat_pull_screen_* (speechP90DbFs < -36 && snrHp85Db < 11 && speechPeakDbFs < -22, máx. 1x/auto).
    const isPullCloserAttempt =
      !handoff?.shouldHandoffToCashier &&
      (clipKey === 'repeat_pull_screen_es' ||
        clipKey === 'repeat_pull_screen_en' ||
        rawReply === PULL_CLOSER_SCREEN_ES ||
        rawReply === PULL_CLOSER_SCREEN_EN ||
        /acercarse\s+un\s+poco(?:\s+m[aá]s)?\s+a\s+la\s+pantalla|pull\s+a\s+little\s+closer\s+to\s+the\s+screen/i.test(
          rawReply
        ))
    if (isPullCloserAttempt) {
      if (this.canAskPullCloserForTurn()) {
        this.askedPullCloserInCar = true
      } else {
        rawReply = this.lang === 'en' ? REPEAT_NOISE_REPLY_EN : REPEAT_NOISE_REPLY_ES
        clipKey = undefined
        toolsExecuted.push('acoustics:suppressed_pull_closer_db1')
      }
    }

    // v1.7.5 (Fix #6 — 141602): Si un turno previo mutó el carrito pero su TTS fue diferido porque el cliente siguió hablando,
    // verbalizar también esas líneas diferidas en esta respuesta para cero adiciones silenciosas.
    if (this.deferredUnspokenLineIds.size > 0 && rawReply.trim().length > 0 && !handoff?.shouldHandoffToCashier) {
      if (shouldCloseSession) {
        this.deferredUnspokenLineIds.clear()
      } else {
        const deferredLines = this.order.lines.filter(
          (l) => this.deferredUnspokenLineIds.has(l.lineId) && !newlyAddedInTurn.some((n) => n.lineId === l.lineId)
        )
        this.deferredUnspokenLineIds.clear()
        if (deferredLines.length > 0) {
          const deferredSpoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: deferredLines },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const normRawReply = normalizeKoreText(rawReply)
          const normDeferred = normalizeKoreText(deferredSpoken)
          if (deferredSpoken && (!normDeferred || !normRawReply.includes(normDeferred))) {
            const leadAckMatch =
              /^(Claro(?:\s+que\s+s[ií])?|Muy\s+bien|Perfecto|Anotado|Con\s+gusto|Got\s+it|Sure(?:\s+thing)?|Sounds\s+good|Perfect|Noted)\s*,\s*([\s\S]+)$/i.exec(
                rawReply.trim()
              )
            if (leadAckMatch) {
              const ackHead = leadAckMatch[1]
              const restBody = leadAckMatch[2].trim()
              const startsWithQuestion = /^(?:¿|would\b|which\b|what\b|medium\b|large\b|regular\b|corn\b|green\b|how\b)/i.test(restBody)
              rawReply = startsWithQuestion
                ? ackHead + ', ' + deferredSpoken + '. ' + restBody
                : ackHead + ', ' + deferredSpoken + ' ' + (this.lang === 'en' ? 'and ' : 'y ') + restBody
            } else {
              rawReply = this.nextAck(this.lang) + ', ' + deferredSpoken + '. ' + rawReply.trim()
            }
            clipKey = undefined
            toolsExecuted.push('guard:prepended_deferred_unspoken_lines')
          }
        }
      }
    }

    // v1.6.52 (22:48:06): si había un café en cola esperando que terminara drink_size/tier, preguntar ahora crema/azúcar!
    if (
      !this.pending &&
      this.queuedCoffeeLineId &&
      !handoff?.shouldHandoffToCashier &&
      this.order.status !== 'confirmed' &&
      this.order.status !== 'cancelled' &&
      !/\b(?:confirmed|pull\s+forward\s+to\s+the\s+window|pase\s+a\s+la\s+ventanilla)\b/i.test(rawReply)
    ) {
      const qCoffeeLine = this.order.lines.find((l) => l.lineId === this.queuedCoffeeLineId)
      this.queuedCoffeeLineId = null
      if (qCoffeeLine && qCoffeeLine.modifiers.length === 0) {
        const isOllaQ = /\bolla\b/i.test(qCoffeeLine.name)
        const coffeeAsk = isOllaQ
          ? this.lang === 'en'
            ? (qCoffeeLine.quantity > 1 ? 'And for your Cafés de Olla, would you like them as is or with creamer?' : 'And for your Café de Olla, would you like it as is or with creamer?')
            : (qCoffeeLine.quantity > 1 ? '¿Y sus cafés de la olla los quiere así solos o con crema?' : '¿Y su café de la olla lo quiere así solo o con crema?')
          : this.lang === 'en'
            ? (qCoffeeLine.quantity > 1 ? 'And for your coffees, would you like them black or with creamer and sugar?' : 'And for your coffee, would you like it black or with creamer and sugar?')
            : (qCoffeeLine.quantity > 1 ? '¿Y sus cafés los quiere negros o con crema y azúcar?' : '¿Y su café lo quiere negro o con crema y azúcar?')
        this.pending = {
          kind: 'coffee_condiments',
          rawDishName: qCoffeeLine.name,
          quantity: qCoffeeLine.quantity,
          lineId: qCoffeeLine.lineId,
          askedAtMs: Date.now(),
        }
        rawReply = rawReply
          .replace(/(?:¿\s*alguna\s+bebida(?:\s+o\s+postre)?\s*\?|¿\s*algo\s+m[aá]s(?:\s+para\s+su\s+orden)?\s*\?|¿\s*qu[eé]\s+m[aá]s\s+le\s+pongo\s*\?|any\s+drink(?:\s+or\s+dessert)?\s*\?|anything\s+else(?:\s+for\s+(?:you|your\s+order))?\s*\?|what\s+else\s*\?)\s*$/i, '')
          .trim()
        rawReply = rawReply ? `${rawReply} ${coffeeAsk}` : coffeeAsk
        clipKey = undefined
        toolsExecuted.push(`pending:chained_queued_coffee(${qCoffeeLine.lineId})`)
      }
    }

    // v1.7.6 (11:05 AM 6629250c & 11:47 AM df3ebcc9):
    // 1) Bloquear eco de nombre propio alucinado ("Got it, Gabriel. Anything else?") cuando no es pickup y el carrito no cambió.
    // 2) Romper bucle de 3ra pregunta consecutiva idéntica "¿Cuántos <X> le gustaría?" -> handoff cálido a cajera.
    const hadAnyCartOrPickupMutation = toolsExecuted.some(
      (t) =>
        /^(?:add_item|add_items|update_item|remove_item|confirm_order|cancel_order|register_driver_pickup)[:(]/i.test(t) &&
        !/:err|:clarify|:missing|:blocked/i.test(t)
    )
    if (
      !handoff?.shouldHandoffToCashier &&
      this.order.sessionKind !== 'driver_pickup' &&
      !hadAnyCartOrPickupMutation &&
      /^(?:got\s+it|all\s+set|sounds\s+good|sure(?:\s+thing)?|perfect|okay|muy\s+bien|perfecto|claro|anotado|con\s+gusto)\s*,\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]{2,15}[.!]\s*(?:anything\s+else[^?]*|what\s+else[^?]*|¿\s*algo\s+m[aá]s[^?]*)\?\s*$/i.test(
        rawReply.trim()
      )
    ) {
      rawReply =
        this.order.lines.length > 0
          ? this.lang === 'en'
            ? 'Will that complete your order, or would you like to add something else?'
            : '¿Sería todo por hoy, o le gustaría agregar algo más?'
          : this.lang === 'en'
            ? REPEAT_NOISE_REPLY_EN
            : REPEAT_NOISE_REPLY_ES
      clipKey = undefined
      toolsExecuted.push('guard:blocked_hallucinated_proper_name_parrot')
    }
    if (
      !handoff?.shouldHandoffToCashier &&
      /(?:¿\s*cu[aá]nt[oa]s?\s+[^?]+\?\s*$|how\s+many\s+[^?]+\?\s*$)/i.test(rawReply.trim())
    ) {
      const prevKoreTurns = this.history.filter((h) => h.role === 'kore').slice(-2)
      if (
        prevKoreTurns.length === 2 &&
        prevKoreTurns.every((h) => /(?:¿\s*cu[aá]nt[oa]s?\s+[^?]+\?\s*$|how\s+many\s+[^?]+\?\s*$)/i.test(h.text.trim()))
      ) {
        handoff = { shouldHandoffToCashier: true, handoffReason: 'repeated_quantity_loop' }
        rawReply =
          this.lang === 'en'
            ? 'One moment please, let me have my teammate assist you right away.'
            : 'Permítame un momento por favor, enseguida le atiende mi compañera.'
        clipKey = undefined
        toolsExecuted.push('guard:broke_3x_how_many_loop_handoff')
      }
    }

    const cleanReply = sanitizeKoreSpokenReply(rawReply, this.lang, {
      customerAskedOunces,
      customerAskedTotal,
      ackIndex: this.ackCounter++,
      now: this.getSessionNow(),
    })

    // Fix v1.6.0 (#1162/#1165): si la propia respuesta de Kora (LLM sin herramienta) avanza a la siguiente sub-orden,
    // sincronizar expectedSubOrders/activeSubOrder al instante (sin contaminar notes).
    const syncedSplit = syncSplitOrderFromReply(
      {
        expectedSubOrders: this.expectedSubOrders,
        activeSubOrder: this.activeSubOrder,
        splitOrdersRequested: this.splitOrdersRequested,
        activeSplitOrderIndex: this.activeSplitOrderIndex,
      },
      cleanReply
    )
    if (syncedSplit.activeSubOrder !== this.activeSubOrder || syncedSplit.expectedSubOrders !== this.expectedSubOrders) {
      this.expectedSubOrders = syncedSplit.expectedSubOrders
      this.activeSubOrder = syncedSplit.activeSubOrder
      this.syncOrderSubOrderState({ resetTurnTrackers: true })
    }

    if (
      toolsExecuted.some(
        (t) =>
          /^remove_item[:(]/i.test(t) &&
          !/blocked_|dedupe_|unify_all|switch_pending_replace/i.test(t)
      )
    ) {
      this.lastRemovedItemAtMs = Date.now()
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
    const candidateClipKey = clipKey ?? matchPrewarmedClipKey(cleanReply)
    const resolvedClipKey =
      (candidateClipKey === 'repeat_pull_screen_es' || candidateClipKey === 'repeat_pull_screen_en') &&
      !toolsExecuted.includes('acoustics:allowed_pull_closer') &&
      !this.askedPullCloserInCar
        ? undefined
        : candidateClipKey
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

  private getPendingResolverCtx(): PendingResolverCtx {
    const self = this
    return {
      get order() { return self.order },
      set order(v) { self.order = v },
      get menu() { return self.menu },
      get taxRatePct() { return self.taxRatePct },
      get lang() { return self.lang },
      get pending() { return self.pending },
      set pending(v) { self.pending = v },
      get sessionMeatTierByFamily() { return self.sessionMeatTierByFamily },
      get lastAddedLineId() { return self.lastAddedLineId },
      set lastAddedLineId(v) { self.lastAddedLineId = v },
      get lastAddedAtMs() { return self.lastAddedAtMs },
      set lastAddedAtMs(v) { self.lastAddedAtMs = v },
      get activeSplitOrderIndex() { return self.activeSplitOrderIndex },
      get activeSubOrder() { return self.activeSubOrder },
      get autoDefaultRegular() { return self.autoDefaultRegular },
      get offeredClosingUpsell() { return self.offeredClosingUpsell },
      get hadCorrectionOrEditInSession() { return self.hadCorrectionOrEditInSession },
      set hadCorrectionOrEditInSession(v) { self.hadCorrectionOrEditInSession = Boolean(v) },
      canAdvanceSubOrder: () => self.canAdvanceSubOrder(),
      advanceSubOrderAndReply: (a, te) => self.advanceSubOrderAndReply(a, te),
      getSessionNow: () => self.getSessionNow(),
      buildToolOpts: (t) => self.buildToolOpts(t),
      guardItemArgs: (rawItem, qty, modifiers, lineId) => self.guardItemArgs(rawItem, qty, modifiers, lineId),
      itemHasSuperCounterpart: (n) => self.itemHasSuperCounterpart(n),
      itemHasTortillaChoiceGroup: (n) => self.itemHasTortillaChoiceGroup(n),
      recordTierPreferenceIfMeat: (n) => self.recordTierPreferenceIfMeat(n),
      buildConsolidatedConfirmScript: (a) => self.buildConsolidatedConfirmScript(a),
      getMissingClosingDrinkDessertOffer: (t) => self.getMissingClosingDrinkDessertOffer(t),
      nextAck: (l) => self.nextAck(l),
      ackForLines: (lines, l) => self.ackForLines(lines, l),
      nextTailPrompt: () => self.nextTailPrompt(),
    }
  }

  private getFastPathsCtx(): FastPathsCtx {
    const self = this
    return {
      get order() { return self.order },
      set order(v) { self.order = v },
      get menu() { return self.menu },
      get taxRatePct() { return self.taxRatePct },
      get lang() { return self.lang },
      get pending() { return self.pending },
      set pending(v) { self.pending = v },
      get sessionMeatTierByFamily() { return self.sessionMeatTierByFamily },
      get lastAddedLineId() { return self.lastAddedLineId },
      set lastAddedLineId(v) { self.lastAddedLineId = v },
      get lastAddedAtMs() { return self.lastAddedAtMs },
      set lastAddedAtMs(v) { self.lastAddedAtMs = v },
      get lastTurnAddedLineIds() { return self.lastTurnAddedLineIds },
      set lastTurnAddedLineIds(v) { self.lastTurnAddedLineIds = v },
      get lastTurnAddedAtMs() { return self.lastTurnAddedAtMs },
      set lastTurnAddedAtMs(v) { self.lastTurnAddedAtMs = v },
      get lastFailedTurnAtMs() { return self.lastFailedTurnAtMs },
      get recentPresenceReassuranceAtMs() { return self.recentPresenceReassuranceAtMs },
      get activeSplitOrderIndex() { return self.activeSplitOrderIndex },
      get activeSubOrder() { return self.activeSubOrder },
      get autoDefaultRegular() { return self.autoDefaultRegular },
      get hadCorrectionOrEditInSession() { return self.hadCorrectionOrEditInSession },
      set hadCorrectionOrEditInSession(v) { self.hadCorrectionOrEditInSession = v },
      get offeredChampurradoBoxLineId() { return self.offeredChampurradoBoxLineId },
      set offeredChampurradoBoxLineId(v) { self.offeredChampurradoBoxLineId = v ?? null },
      getSessionNow: () => self.getSessionNow(),
      findMenuItem: (n) => self.findMenuItem(n),
      buildToolOpts: (t) => self.buildToolOpts(t),
      guardItemArgs: (rawItem, qty, modifiers, lineId) => self.guardItemArgs(rawItem, qty, modifiers, lineId),
      itemHasSuperCounterpart: (n) => self.itemHasSuperCounterpart(n),
      recordTierPreferenceIfMeat: (n) => self.recordTierPreferenceIfMeat(n),
      nextAck: (l) => self.nextAck(l),
      ackForLines: (lines, l) => self.ackForLines(lines, l),
      nextTailPrompt: () => self.nextTailPrompt(),
    }
  }
}
