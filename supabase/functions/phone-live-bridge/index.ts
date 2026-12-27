/**
 * @module supabase/functions/phone-live-bridge
 * @description Puente bidireccional WebSocket + TwiML de baja latencia entre Twilio Media Streams (`8 kHz μ-law`)
 * y `gemini-3.8-live` (voz neuronal `Kore`) para las 15 sucursales de Tacos Gavilan.
 *
 * @businessRules
 * - Cero órdenes por teléfono: invita a `tacosgavilan.com`, mostrador o Drive-Thru (sin decir "políticas").
 * - Menú completo recitable por voz directamente al cliente (prohibido mandarlo a `tacosgavilan.com` solo para ver el menú).
 * - Recados al gerente: pedir nombre, teléfono real de 10 dígitos y motivo breve, guardando `reason_summary` SIEMPRE en español.
 * - Cierre limpio: jamás colgar por simples acuses (`"okay, gracias"`, `"gracias"`); solo cerrar tras despedida explícita.
 * - Sucursales #5, #6 y #7 frente al cliente siempre como Los Ángeles + entrecalles oficiales.
 *
 * @dataFlow
 * - Twilio POST -> TwiML (`<Play>` CIPA + `<Connect><Stream>` + fallback `/api/phone/respond`) ->
 *   WebSocket puente `dsp.ts` <-> `BidiGenerateContent` (`gemini-3.8-live`) -> tools live -> `phone_calls` / `phone_callback_requests`.
 *
 * @notes
 * - v44 (2026-12-26, Blindaje Anti-Amenazas con Armas y Auto-Escalamiento Post-Recado):
 *   1) Amplía isImmediateSafetyOrHealthEmergency con calibres, modelos, slang y amenazas directas (9 mm/9mm/glock/rifle/shotgun/
 *      revolver/caliber/firearm/handgun/ar-15/ak-47/balas/bullets/machete/punal/fierro/cuete/bomb/bomba/shoot/disparar/voy a matar),
 *      excluyendo usos benignos de cocina/expresiones (pistola de mayonesa/aguacate/crema/agua/lavaplatos, shoot me an email, kill time,
 *      tacos are the bomb) y pasando amenazas de armas antes del filtro comercial.
 *   2) Auto-escalamiento post-recado y en fusión/rescate (applyPatchExisting, dedup 45 min y addendum post-callback):
 *      si surge una amenaza de arma o emergencia de seguridad/salud tras haberse creado un recado normal/high, jamás permite auto-resolución,
 *      escala en caliente a urgency="critical" + reason_category="safety_emergency"/"food_safety", resetea notified_at/supervisor_escalated_at
 *      y re-dispara triggerBridgeCallbackNotification de inmediato.
 *   3) Healthcheck actualizado a version: "v44".
 * - v43 (2026-12-26, Auditoría Forense Dec 17–26 — Blindaje Delivery, Rescate, Seguridad, Categorías y Voz):
 *   1) Espejo 1:1 con lib/delivery-armor-phone-notes.ts: quejas de baños/higiene/instalaciones/personal/cobro/faltantes/no-entrega
 *      evalúan reason_summary primero y SIEMPRE evitan PAID_ITEM_CHANGE_BLOCKED y missingDeliverySpecificNeed (aun si antes mencionaron
 *      Uber/double meat); desmentidos ("not adding items, adding condiment") y descripciones de la orden existente no disparan bloqueo
 *      pagado; rechaza códigos order_code de 3–4 dígitos que coinciden con sufijo de caller_phone; dedupe semántico de condimentos y limpieza
 *      de ordered_items_hint en respaldo directo.
 *   2) validateBridgeOrderTicket / queryBridgeToastTickets: registra error real de Toast, detecta si alguna página de Toast respondió 200 OK,
 *      y devuelve found:false limpio (sin falso toastNetworkError) para códigos alfanuméricos tipo C... (ej. C20D20BA, C12B45FF2) y pre-apertura.
 *   3) Rescate y deduplicación: rastrea mergedCallbackId en updatedExisting:true (+ escaneo de transcript.tool), fusiona vía PATCH contra
 *      recados pendientes del mismo store_id+caller_phone en 45 min, bloquea [AUTO-RESCATE IA] tras end_call limpio sin promesa final pendiente,
 *      bloquea filas imposibles de devolver ("SIN CALLER ID" salvo emergencia verificada) y rechazos con groserías, redacta groserías ES/EN en
 *      reason_summary/summary ([lenguaje ofensivo omitido]), bloquea nombres basura ("Mi Madre", "Goza", "Alias T", "Indy", "Tech"), pasa
 *      transcriptEntries a extractSpokenCallerNameFromTranscript, reutiliza nombre/ticket validado cacheado por callSid y de recados <45 min,
 *      y advierte discrepancia de 1 dígito entre teléfono alterno y Caller ID.
 *   4) Clasificación: safety_emergency exige peligro concreto (bare "emergency"/"emergencia" no escala a critical); vendor_arrival exige llegada/
 *      soporte real (rechaza "Tech representative" y ventas frías de sanitation/grease trap/SEO/loans); mejora employee_callout, billing_refund,
 *      food_safety (alergias) y catering_lead para reducir "other".
 *   5) Teléfono alterno y estabilidad: corrige falso rechazo fabricatedTenthDigit por puntuación/turnos partidos y corrige mensaje absurdo
 *      "10 dígitos en vez de 10" para números ficticios (ej. 0000000000); agrega caché de idempotencia de herramientas de 4000 ms; mejora
 *      shouldAllowEndCall ("need to go"), inserción de espacio tras punto entre chunks de asistente ("away.I"), guardia de promesas en
 *      AMBIGUOUS de Delivery Armor, corte cortés tras 2 turnos abusivos/sexuales sin intención de restaurante, endurecimiento de prompt
 *      (tool-call obligatorio antes de confirmar, cero "políticas"/emojis/"connect you"/"tomar tu pedido"/"Good morning" de noche/promesas de
 *      stock, precios exactos $27.89/$2.29, Los Ángeles + entrecalles siempre), métrica resolved_by_ai:true para saludo de festivo cerrado
 *      (duration>=12s, completed, turns=0, no no-answer), log gws.onerror post-handshake y healthcheck version:"v43".
 * - v42 (2026-12-22, Cero Alertas Fantasma/Confusas en Tableta Delivery Armor):
 *   1) `isUnbackedAlertPromiseTurn`: cuando el mismo turno contiene una petición de captura imperativa o interrogativa
 *      ("Pásame el nombre en la orden, código y las dos carnes que deseas. Con gusto enviaré la nota a cocina..."),
 *      JAMÁS dispara por ofertas en futuro ("enviaré"/"I'll send") — solo por afirmaciones explícitas de envío ya hecho
 *      ("Ya envié la nota", "La cajera de empaque ya tiene la nota", "I've sent...").
 *   2) Auto-rescate analiza ÚNICAMENTE el texto del cliente (+ rejArgs.reason_summary), NUNCA `promisedTurnText` de Kore
 *      (evita raspar palabras explicativas de Kore como "mitad y mitad" cuando el cliente nunca nombró carnes).
 *   3) Compuerta dura `canBridgeSafelyPostArmorAutoRescue`: prohíbe publicar alertas `[AUTO-RESCATE]` en la tableta cuando
 *      (a) el nombre es genérico ("Cliente en línea" / "About To Order") sin código de orden, (b) el cliente aún NO ha
 *      puesto la orden ("ahorita lo voy a poner", "quería pedir..."), o (c) no existe condimento/ajuste concreto accionable.
 * - v41 (2026-12-22, Blindaje Delivery Self-Service — Cero Recados al Gerente por Modificaciones/Condimentos/Artículos con Costo):
 *   1) Agrega clasificador unificado `analyzeBridgeDeliverySelfServiceIntent` + `detectBridgePaidDeliverySwapOrAdd` (cubre swaps
 *      contrastivos tipo "two Asada Burritos, not a torta", lados pagados como arroz/frijoles refritos/horchata/queso extra, y
 *      cancelaciones/reembolsos/cambios de dirección exclusivos de DoorDash/Uber Eats/Grubhub, sin falsos positivos en "sin arroz",
 *      "frijoles de la olla" o recuento de orden).
 *   2) Compuertas duras en `create_manager_callback`: Regla A bloquea cambios/productos pagados y cancel/reembolso/dirección 3P
 *      (`handledByDeliveryPlatform: true`, 0 recados en PC); Regla B redirige automáticamente condimentos gratis y ajustes sin costo
 *      directo a `postBridgeDeliveryArmorPhoneNote` (`callbackId: null`, `routedToDeliveryArmorOnly: true`, 0 recados en PC);
 *      Regla C pide aclaración en 1 frase antes de escalar peticiones vagas de delivery ("help with my DoorDash order") vía
 *      `bridgeVagueDeliveryAttempts`. Ninguna de estas respuestas activa `hadRejectedCallbackAttempt`.
 *   3) Blindaje en `performDeterministicCallbackRescue`: jamás rescata a la PC del gerente swaps/artículos pagados ni cancelaciones
 *      3P (si además pidieron condimentos gratis como salsas, envía SOLO los condimentos gratis a Delivery Armor) y enruta toda nota
 *      de condimentos/ajuste sin costo exclusivamente a Delivery Armor.
 *   4) Actualiza prompt y esquemas de herramientas (arroz/frijoles refritos = con costo $2.49; frijoles de la olla = cortesía $0;
 *      re-invocar `send_delivery_armor_order_note` con `confirm_save_unmatched: true` tras `NOT_FOUND` si el cliente confirma).
 * - v39 (2026-12-22, Blindaje Total Alertas Telefónicas -> Tableta Delivery Armor):
 *   1) Separa el flujo de `send_delivery_armor_order_note` del flujo de `create_manager_callback` (quita "o nota de empaque"
 *      de `callerIdGuidanceLine` y `create_manager_callback`, prohíbe decir "ya envié la nota / la cajera de empaque ya tiene la nota"
 *      sin invocar primero `send_delivery_armor_order_note`, y evita pedir confirmación de teléfono innecesaria en notas de condimentos).
 *   2) Corrige `isUnbackedAlertPromiseTurn` (evalúa por oración sin descartar turnos mixtos con `?`, captura "ya envié la nota",
 *      "la cajera de empaque ya tiene la nota", "te ayudaré a enviar una alerta prioritaria" y "ya recibí tus datos y se comunicarán contigo").
 *   3) Rescate en vivo/post-llamada Delivery Armor (`performDeterministicCallbackRescue`): extrae nombre real de la orden ("El nombre es Gael",
 *      "nombre de Cristina", "order for Joscelyn"), reconoce STT ("Doradash"/"Todash"), extrae condimentos/mods ("Frijoles de la olla", etc.),
 *      hace `await postBridgeDeliveryArmorPhoneNote(...)` (nunca `void` sin esperar) incluso cuando `baseInferredCat === "delivery_issue"`,
 *      y evita crear recados innecesarios al gerente cuando es una nota pura de condimentos/empaque ya enviada a Delivery Armor.
 *   4) Mejora `foldBridgePhoneticToken` y `matchBridgeCustomerFuzzy` para nombres de 1 token con H muda ("Cristina" <-> "CHRISTINA M.",
 *      "Sara" <-> "Sarah", "Cristian" <-> "Christian", "Carla" <-> "Karla") en `validate_order_ticket`.
 * - v38 (2026-12-17, Auditoría Forense 550 llamadas): corrige SQL 42703 en `delivery_platform_orders.toast_tab_name`,
 *   actualiza regla oficial de frijoles (molidos = manteca de cerdo; enteros/de la olla = actualmente aceite vegetal),
 *   blinda `BRIDGE_ALERT_PROMISE_ES/EN_RE` (presente, "a la brevedad", "priority update", cocina/tableta) y auto-rescate
 *   traducido a español con hasta 6 turnos sustantivos + espejo Delivery Armor, bloquea modificaciones internas ("adentro")
 *   en órdenes `READY` aun con condimentos, cancela `hangupTimer`/`awaitingHangupMark` ante habla real (barge-in),
 *   bloquea fugas JSX/código en salida viva, refina `safety_emergency` vs catering 911 y `food_safety` (cabello),
 *   mejora matching fonético y `firstName + lastInitial` en `validate_order_ticket`, mensaje específico `isOwnStorePhone`,
 *   protección eco de altavoz, silencio 20s con VAD activo, payload en idioma activo y DTMF 9 anti-rebote.
 * - v9 (2026-11-21): fast-path síncrono de tramas Twilio sin `JSON.parse`/`async`, batching `60 ms` en habla y
 *   keepalive `800 ms` en reposo (>-80% CPU vs v8), VAD calibrado (`START_SENSITIVITY_LOW` + `END_SENSITIVITY_LOW` + `550 ms`),
 *   candado determinista en `end_call` y `reason_summary` forzado al español.
 * - Fase 25 (2026-11-21): validación en tiempo real `validate_order_ticket` + compuerta en `create_manager_callback`
 *   contra Supabase + Toast POS `/orders/v2/ordersBulk` (caché RAM 45s), candado anti-cuelgue ante frustración /
 *   `"me voy con la competencia"`, soluciones urgentes `< 1h` para grupos, menú verbal completo y filtro de ruido vial no latino.
 * - v10 (2026-11-21): cobertura `dt_orders` (Drive-Thru), `delivery_packing_audits` (estatus + customer_name),
 *   `app_orders`, rango real de tickets del día (`observedRange`), fallback firmado HMAC a `/api/phone/verify-order`,
 *   bloqueo estricto ES/EN con intercepción de salida no latina en runtime (`suppressForeignOutputTurn`) y salida `SIN TICKET` sin bucles.
 * - v11 (2026-11-21, Fase 26): correcciones fonéticas reales `'pasada'/'hadas'='asada'` y `'Dortmund'/'Door Dash'='DoorDash'`
 *   y tope de 35 reglas aprendidas activas ordenadas `approved` -> `auto_applied`.
 * - v12 (2026-11-22): Identificador de Llamadas real en 3 niveles (directorio interno Tacos Gavilan vía RPC
 *   `resolve_phone_caller_directory`, Twilio CNAM `CallerName` y respaldo Lookup v2 con caché 30 días en
 *   `phone_caller_id_cache`), confirmación rápida por últimos 4 dígitos del Caller ID sin hacer dictar los 10 dígitos,
 *   regla obligatoria de detalle previo y re-invocación de `create_manager_callback` + PATCH con fusión segura sin pérdida,
 *   red de seguridad automática post-recado (traduce y anexa detalles dichos tras el recado) y resúmenes reales en `phone_calls.summary`.
 * - v13 (2026-11-23): relevo transparente de worker (`resume=1` + refresh proactivo de CPU a los 140s sin replay CIPA ni caída a
 *   español en `/api/phone/respond`), DSP optimizado + batching 100ms, VAD ampliado (`silenceDurationMs: 1050` / `postSpeechSilenceRemaining: 14`),
 *   bloqueo bilingüe estricto ES<->EN (cambio inmediato en turno 1 + candado anti-rebote por acento/platillos mexicanos),
 *   alerta roja de sucursal cerrada (anti-falsos positivos con bots de Uber Eats/DoorDash), candado anti-recados vagos en
 *   `missing_or_wrong_item`, fusión limpia sin duplicar `[SIN TICKET]`, auto-resolución si el cliente encuentra su platillo,
 *   filtro ampliado de despedidas ("Eso sería todo. Gracias." -> sin "Ningún detalle adicional") y `PARTY_TRAYS` sincronizados
 *   con Party Tray Guidelines oficiales (`6/7.5/10/12` lbs carne, `3/4/6/10` lbs arroz/frijol, `3/4/5/6` gal agua fresca).
 * - v14 (2026-11-23, Privacy by Design / CCPA-CPRA): el nombre resuelto del directorio interno (`toast_employees`/`users`/lealtad)
 *   y CNAM se conserva exclusivamente para uso interno en `phone_calls.caller_name` (`/admin/llamadas`) y JAMÁS se inyecta en el
 *   system prompt de Kore ni se pronuncia al aire; Kore solo confirma los últimos 4 dígitos del teléfono y siempre pide el nombre de viva voz.
 * - v15 (2026-11-23, Optimización de Costos Gemini 3.8 Live + Caché μ-law): adelgazamiento sin pérdida de `buildBridgeSystemPromptAndData`
 *   (`~70%` menos tokens por turno: menú agrupado por precio/categoría, `phone_knowledge_base` servida en `<1 ms` desde RAM vía
 *   `search_menu_item_price`, directorio compacto de IDs + `find_other_stores` en RAM) y cierre `end_call` de costo cero usando
 *   clip `Kore 3.8` (`8 kHz μ-law`) reciclado desde Supabase Storage (`order-ready-tts/phone_v6/Kore/`) sin re-invocar turno final.
 * - v16 (2026-11-24): nueva herramienta `send_delivery_armor_order_note` para clientes de DoorDash, Uber Eats, Grubhub y
 *   Tacos Gavilan Online que llaman para agregar condimentos gratuitos o modificar sin costo un platillo (taco/burrito/mulita/etc.):
 *   solicita plataforma + nombre en app + código o 1-2 platillos, empareja la orden viva vía `/api/delivery-armor/phone-notes`
 *   (con respaldo directo a `delivery_armor_phone_notes` + Realtime Broadcast) y hace parpadear la orden exacta en la tableta Delivery Armor.
 * - v17 (2026-11-24): contestaciones festivas oficiales pre-grabadas (ES y EN) 100% alineadas carácter por carácter con `lib/holidays.ts`
 *   para las 7 fechas anuales (Thanksgiving cierre 4:00 PM + reapertura viernes 11:00 AM, Black Friday apertura 11:00 AM, Nochebuena 24 dic,
 *   Navidad 25 dic, Fin de Año 31 dic, Año Nuevo 1 ene y Viernes Santo), lookahead de reapertura real en `evaluateStoreSchedule`,
 *   respaldo perpetuo de festivos oficiales si `phone_special_hours` omite una fecha y timeout de `fetchMulawPromptClip` ampliado a `4500 ms`.
 * - v18 (2026-11-24): cobertura 24h completa de audios festivos pre-grabados también en madrugada (1:00–5:59 AM tras cerrar el turno nocturno
 *   previo en Thanksgiving, Nochebuena, Fin de Año y Viernes Santo) y excepción oficial de #6 Los Ángeles (Central y Washington): en los 3 días
 *   de cierre temprano (Thanksgiving, 24 dic y 31 dic), Comedor y Drive-Thru cierran al mismo tiempo a las 4:00 PM.
 * - v19 (2026-11-24): 3 nuevas herramientas operativas conectadas en vivo a la tableta PREPARADOR (`/inventory/preparador`), `/order-ready-board`
 *   y Delivery Armor vía HMAC `/api/delivery-armor/phone-notes`: (1) `request_toast_pickup_time_change`, (2) `coordinate_wrong_store_order`
 *   (alerta dual simultánea a AMBAS sucursales: NO PREPARAR + PREPARAR AQUÍ) y (3) `send_fiesta_platter_prep_alert` (Fiesta Platters a cocineros).
 * - v20 (2026-11-24): regla por estatus de preparación en órdenes delivery — en estatus `IN_KITCHEN` (PREPARACIÓN) permite quitar/modificar
 *   ingredientes del platillo (ej. sin frijol en un burrito) y agregar/editar condimentos gratis (`replace_condiments`); si ya salió de cocina
 *   (`READY` / `PACKED_AND_SEALED`) bloquea modificaciones al platillo (`ALREADY_PREPARED_NO_ITEM_MOD` / `SENT_CONDIMENTS_ONLY_ALREADY_PREPARED`)
 *   y permite únicamente condimentos gratis aparte.
 * - v21 (2026-11-25): soporte oficial de Café de Olla + Café Regular (16 oz todo el día bajo SKU `Coffee`), Burritos mitad y mitad (50%/50% de
 *   2 carnes a `$0.00` extra en Regular, Super, Meat Only y Meat Only Super), opciones sin costo en caja (`Carne Dorada`, `Tortilla Dorada`,
 *   `Partido en Dos`), normalización STT `"fe de la hoya"` -> `"café de olla"`, y `find_other_stores` completo con horarios en fallback.
 * - v22 (2026-11-25): calendario efectivo de los próximos 7 días (`HOY`, `MAÑANA`, `PASADO MAÑANA` + 4 días) y próximos festivos con fechas
 *   exactas y horas 12h AM/PM inyectados en el prompt y en `get_store_hours_and_status` / `find_other_stores` (incluyendo cierre conjunto 4:00 PM
 *   de Comedor y Drive-Thru en #6 en Thanksgiving/24 dic/31 dic y apertura tarde 11:00 AM en Black Friday/1 ene) para que jamás dé horario regular
 *   cuando un cliente pregunta por "mañana" o un día de la semana sin decir el nombre del festivo.
 * - v23 (2026-11-26, Auditoría Forense 249 llamadas): hora actual en 12h AM/PM (jamás 24h '14:33'), ancla anti-deriva UTC al cerrar el día,
 *   estado explícito de #6 Comedor cerrado / solo Drive-Thru en última hora nocturna y madrugada 00:00-05:59 AM, Regla 0 consciente de tienda cerrada
 *   (!isOpenNow) y polaridad neutra en ALERTA ROJA, bloqueo de cambio de platillo con costo en delivery, parseo de meses ES/EN + cero fuga de PII
 *   en validate_order_ticket + búsqueda por nombre en SIN TICKET, teléfono alterno estricto de 10 dígitos sin caer al Caller ID, port de
 *   userExplicitWrongOrderEvidence + FECHA NO RECORDADA, anti-spam en flag_unanswered_question, cierre limpio sin latigazos (todo gracias, happy holidays,
 *   costado, não, one star/yelp en frustración), sanitizador de <speech>{pause} y prefijos Devanagari mixtos, y bloqueo anti-salto a portugués/inglés.
 * - v26 (2026-12-07, Auditoría Forense 177 llamadas dic 3-7 + Anclaje Temporal California Anti-UTC):
 *   (1) Reloj en vivo de California (America/Los_Angeles — IGNORA UTC) en línea 1 del prompt, turno inicial, resume=1 y get_store_hours_and_status
 *       + etiquetas relativas explícitas HOY/TODAY y AYER/YESTERDAY en validate_order_ticket (erradica e4f4152c sáb 11:56 PM y 3326aa07 "from yesterday");
 *   (2) Catálogo Catering en Tienda / Carne por Libra (2/6/12 lb Meat, Half/Full Trays, 1 lb Guac, Tortillas, Full Flan/Cheesecake, 96oz Champurrado) en prompt y search_menu_item_price;
 *   (3) Sanitizador contra fugas <function:end_call{... (2da3d0fa), guardia en vivo anti-promesas falsas sin tool call (c5888eba/c044de61),
 *       snapshot estructurado de estado en resume=1 (cero amnesia en llamadas largas), bloqueo de "Valued Customer"/teléfonos >10 dígitos/"SIN TICKET (SIN TICKET)",
 *       regreso a español en "no español" (ccaa80e7), cierre limpio (igualmente/likewise/madre todo/suficiente), sobrescritura de phone_calls.caller_name con nombre spoken,
 *       búsqueda por nombre limpia en validate_order_ticket, cero mención de Twilio/proveedores internos, y métrica honesta resolved_by_ai.
 * - v27 (2026-12-07, Migración en Vivo a Gemini 4 Live):
 *   Actualiza el motor bidireccional de `models/gemini-3.8-live` -> `models/gemini-4-live` con `thinkingConfig: { thinkingLevel: "MINIMAL" }`
 *   (mismo precio por token, -23% a -27% latencia real en audio y tool calls), respaldo automático cero-caídas a `models/gemini-3.8-live`,
 *   y candados conductuales verificados en benchmark real (siempre decir "Drive-Thru" jamás "autoservicio", cero muletillas iniciales y prohibido
 *   inventar estatus "lista para recoger / ready for pickup" cuando validate_order_ticket no devuelve statusText).
 * - v28 (2026-12-07, Catálogo 100% Completo Online + Mostrador In-Store + Café/Champurrado Exactos):
 *   Corrige Café Regular (16 oz $2.59) vs Café de Olla (16 oz $3.79) + Olla Café de Olla (Caja 96 oz con 6 vasos de 16 oz, $25.39) +
 *   Champurrado (16 oz $4.09) + Olla/Caja Champurrado (96 oz con 6 vasos de 16 oz, $27.89; 2+ cajas = 40 min prep), e inyecta el 100%
 *   de platillos exclusivos de mostrador Toast POS (Coke Zero, Burrito Beans/Cheese, Burrito Rice/Beans, Burrito Huevos Mexicana,
 *   Huevos con Asada, línea de Jamón/Queso/Salchicha, Super Nachos No Carne, Pan Tostado y sides individuales) en prompt y search_menu_item_price.
 * - v29 (2026-12-08, Cero Despedidas Cortadas en Gemini 4 Live — b20da028 / 56c59d79):
 *   Erradica el corte a mitad de despedida ("Perfecto, gracias por llamar a Tacos..." / "Que tengas una excelente..."):
 *   (1) Distingue `hadOpenAssistantSpeechBeforeTool` (Gemini 4 Live invocó `end_call` mientras aún transmitía audio de la frase) vs despedida
 *       ya completada (`isBridgeCompleteFarewellSentence`), PROHIBIENDO cerrar `gws` antes de `sc.turnComplete === true` cuando hay habla abierta;
 *   (2) Instruye invocar `end_call` EN SILENCIO PRIMERO (antes de hablar) para reproducir el clip cacheado íntegro y, si aún así habló primero,
 *       envía `toolResponse` pidiendo completar únicamente las palabras faltantes sin repetir y espera `turnComplete` + flush + `mark`;
 *   (3) Eleva el colchón post-`mark` PSTN de 250 ms -> >= 650 ms (respetando `outboundAudioDrainUntilMs`) y timeout dinámico de drenado.
 * - v30 (2026-12-14, Blindaje Integral P0-P3 Contestadora IA):
 *   (1) Erradica "Phantom Priority Alerts" (esquema create_manager_callback con required=["reason_summary"], auto-resolución de Caller ID/categoría/nombre,
 *       detector bilingüe isUnbackedAlertPromiseTurn, Capa 1 auto-rescate en vivo en turnComplete, Capa 2 auto-rescate post-llamada en persistCallSnapshotImpl(true),
 *       y disparo outbound a /api/phone/internal/notify-callback para Web Push + Campana + Escalamiento SLA);
 *   (2) Bypass inmediato en emergencias de seguridad/salud en tienda (isImmediateSafetyOrHealthEmergency -> urgency='critical', espejo a tabletas, regla 911)
 *       y escape anti-bucle STT en 2.º intento de missingCallerName;
 *   (3) Protección ci_small 2 GB RAM (concurrencia <= 3, cero limit=1000 en validate_order_ticket, observedRange con limit=1 asc/desc solo si hit===null,
 *       AbortSignal.timeout(8_000) en todo fetch REST, caché RAM TTL 60s de catálogo, dining_room_early_close_minutes dinámico, timeout auth WS 3.5s,
 *       inactividad post-turno 45s y tope 8 min);
 *   (4) Saludo CIPA compacto ~6.5s, ventana de asentamiento 260 ms en end_call + hangupTimer post-mark, guardia DTMF 9 + adaptación bilingüe simétrica ES<->EN,
 *       códigos hex 8-char DoorDash/3P (checks.tabName,checks.customer,externalId + dictado letra por letra), filtro CNAM por tokens con coma,
 *       corte <4s de robocalls en streaming (incl. Google Business Listing), captura VIP catering_lead y aviso <30 min antes del cierre.
 */

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import {
  SILENCE_100MS_PCM16_GEMINI_JSON,
  StatefulMulaw8kToPcm16k,
  StatefulPcm24kToMulaw8k,
  base64ToUint8,
  convertWavBytesToMulaw8k,
  decodeBase64Into,
  uint8ToBase64
} from "./dsp.ts"

const SHARED_UTF8_DECODER = new TextDecoder()

declare const EdgeRuntime: {
  waitUntil(promise: Promise<unknown>): void
}

type PhoneLang = "es" | "en"

interface TranscriptEntry {
  role: "user" | "assistant" | "tool"
  text: string
  timestamp: string
  toolName?: string
}

interface BridgeSecrets {
  twilioAccountSid: string
  twilioAuthToken: string
  ttsSigningSecret: string
  publicAppBaseUrl: string
  toastApiHost: string
  toastClientId: string
  toastClientSecret: string
  geminiKeys: string[]
  fetchedAt: number
}

const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") || "https://ywwwdcvgfculqmcfkihq.supabase.co").replace(/\/+$/, "")
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || ""
const GEMINI_LIVE_MODEL = "models/gemini-4-live"
const GEMINI_LIVE_FALLBACK_MODEL = "models/gemini-3.8-live"
const GEMINI_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"

const LA_CROSS_STREETS: Record<
  number,
  {
    displayEs: string
    displayEn: string
    spokenEs: string
    spokenEn: string
    greetingEs: string
    greetingEn: string
    crossEs: string
    crossEn: string
  }
> = {
  5: {
    displayEs: "Los Ángeles (Vernon y Broadway)",
    displayEn: "Los Angeles (Vernon & Broadway)",
    spokenEs: "Los Ángeles, en la esquina de Vernon y Broadway",
    spokenEn: "Los Angeles, at the corner of Vernon and Broadway",
    greetingEs: "en Los Ángeles, esquina de Vernon y Broadway",
    greetingEn: "in Los Angeles, at the corner of Vernon and Broadway",
    crossEs: "Vernon y Broadway",
    crossEn: "Vernon & Broadway"
  },
  6: {
    displayEs: "Los Ángeles (Central y Washington)",
    displayEn: "Los Angeles (Central & Washington)",
    spokenEs: "Los Ángeles, en la esquina de Central y Washington",
    spokenEn: "Los Angeles, at the corner of Central and Washington",
    greetingEs: "en Los Ángeles, esquina de Central y Washington",
    greetingEn: "in Los Angeles, at the corner of Central and Washington",
    crossEs: "Central y Washington",
    crossEn: "Central & Washington"
  },
  7: {
    displayEs: "Los Ángeles (Slauson y Broadway)",
    displayEn: "Los Angeles (Slauson & Broadway)",
    spokenEs: "Los Ángeles, en la esquina de Slauson y Broadway",
    spokenEn: "Los Angeles, at the corner of Slauson and Broadway",
    greetingEs: "en Los Ángeles, esquina de Slauson y Broadway",
    greetingEn: "in Los Angeles, at the corner of Slauson and Broadway",
    crossEs: "Slauson y Broadway",
    crossEn: "Slauson & Broadway"
  }
}

const PARTY_TRAYS = [
  { key: "15-20", guests: "15 a 20 personas", meatLbs: 6, riceLbs: 3, beansLbs: 3, aguasGal: 3, cornDoz: 10, flourDoz: 5 },
  { key: "20-25", guests: "20 a 25 personas", meatLbs: 7.5, riceLbs: 4, beansLbs: 4, aguasGal: 4, cornDoz: 15, flourDoz: 7 },
  { key: "25-30", guests: "25 a 30 personas", meatLbs: 10, riceLbs: 6, beansLbs: 6, aguasGal: 5, cornDoz: 20, flourDoz: 9 },
  { key: "30-40", guests: "30 a 40 personas", meatLbs: 12, riceLbs: 10, beansLbs: 10, aguasGal: 6, cornDoz: 25, flourDoz: 12 }
]

/** Busca el item Fiesta Platter en app_menu_cache tolerando guiones con espacios ("15 - 20 People") o palabras ("15 to 20"). */
function findPartyTrayMenuItem(menuItems: any[], key: string): any | null {
  if (!Array.isArray(menuItems) || menuItems.length === 0) return null
  const [lo, hi] = key.split("-")
  const sizeRe = new RegExp(`\\b${lo}\\s*[-–a-z]*\\s*${hi}\\b`, "i")
  return (
    menuItems.find(
      (m) =>
        /fiesta\s*platter|party\s*tray|charola/i.test(String(m?.category_name || "")) &&
        sizeRe.test(String(m?.name || "")) &&
        Number.isFinite(Number(m?.price)) &&
        Number(m?.price) > 0
    ) ||
    menuItems.find(
      (m) =>
        sizeRe.test(String(m?.name || "")) &&
        /people|personas|fiesta|platter/i.test(String(m?.name || "")) &&
        Number.isFinite(Number(m?.price)) &&
        Number(m?.price) > 0
    ) ||
    null
  )
}

let cachedSecrets: BridgeSecrets | null = null
const deadGeminiKeyUntil = new Map<string, number>()
const coolGeminiKeyUntil = new Map<string, number>()
const healthyGeminiKeyAt = new Map<string, number>()
let geminiKeyCursor = 0
const mulawPromptRamCache = new Map<string, Uint8Array>()

function dbHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    "Content-Type": "application/json",
    ...(extra || {})
  }
}

function restFetch(url: string, init?: RequestInit, timeoutMs = 8000): Promise<Response> {
  return fetch(url, {
    ...(init || {}),
    signal: init?.signal ?? AbortSignal.timeout(timeoutMs)
  })
}

function dispatchBridgeInternalNotify(body: Record<string, string>, source?: string | null): void {
  if (String(source || "twilio").trim().toLowerCase() === "simulator") return
  const p = (async () => {
    try {
      const secrets = cachedSecrets || (await loadSecrets().catch(() => null))
      const appBase = (
        Deno.env.get("PUBLIC_APP_URL") ||
        Deno.env.get("NEXT_PUBLIC_APP_URL") ||
        secrets?.publicAppBaseUrl ||
        "https://tacosgavilan.vercel.app"
      )
        .trim()
        .replace(/\/+$/, "")
      const authSecret = String(secrets?.ttsSigningSecret || SUPABASE_SERVICE_ROLE_KEY || "").trim()
      if (!authSecret) return
      const res = await fetch(`${appBase}/api/phone/internal/notify-callback`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authSecret}`,
          "x-internal-secret": authSecret
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000)
      })
      if (!res.ok) {
        const errTxt = await res.text().catch(() => "")
        console.warn(`[phone-live-bridge] notify-callback HTTP ${res.status}:`, errTxt.slice(0, 180))
      }
    } catch (err) {
      console.warn("[phone-live-bridge] notify-callback dispatch warning:", String(err).slice(0, 180))
    }
  })()
  try {
    if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) {
      EdgeRuntime.waitUntil(p)
    }
  } catch {}
}

function triggerBridgeCallbackNotification(callbackId: string | null | undefined, source?: string | null): void {
  const cleanId = String(callbackId || "").trim()
  if (!cleanId) return
  dispatchBridgeInternalNotify({ callbackId: cleanId }, source)
}

function triggerBridgePhoneNoteNotification(noteId: string | null | undefined, source?: string | null): void {
  const cleanId = String(noteId || "").trim()
  if (!cleanId) return
  dispatchBridgeInternalNotify({ noteId: cleanId }, source)
}

async function pgSelect(tableAndQuery: string): Promise<any[]> {
  try {
    const res = await restFetch(`${SUPABASE_URL}/rest/v1/${tableAndQuery}`, {
      headers: dbHeaders()
    }, 8000)
    if (!res.ok) {
      const errSnippet = await res.text().catch(() => "")
      console.error(`[phone-live-bridge] pgSelect HTTP ${res.status} on ${tableAndQuery.slice(0, 140)}:`, errSnippet.slice(0, 220))
      return []
    }
    return await res.json().catch(() => [])
  } catch (err) {
    console.error(`[phone-live-bridge] pgSelect timeout/error on ${tableAndQuery.slice(0, 140)}:`, String(err))
    return []
  }
}

const BRIDGE_BOGUS_EXTRACTED_NAME_RE =
  /^(?:mi\s+madre|my\s+mother|tu\s+madre|your\s+mother|goza|alias(?:\s+[a-z])?|indy|tech|tech\s+representative|little\s+picture|picture\s+representative|about\s+to\s+order|pinche\s+vieja|old\s+lady|unknown|anonimo|anonymous|none|nada|no\s+name|sin\s+nombre|cliente\s+en\s+linea)$/i

function isBogusExtractedName(raw: string | null | undefined): boolean {
  const norm = normalizeSearch(String(raw || "")).replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim()
  if (!norm || norm.length <= 2) return true
  return BRIDGE_BOGUS_EXTRACTED_NAME_RE.test(norm)
}

function isJunkCnamName(raw: string | null | undefined): boolean {
  const s = String(raw || "").trim()
  if (!s) return true
  if (s.length <= 2) return true
  if (/^(?:false|true|null|none|na|n\/a)$/i.test(s)) return true
  if (s.length <= 3) return true
  if (isBogusExtractedName(s)) return true
  if (/^[A-Za-z],\s*[A-Za-z]{1,}$/.test(s)) return true
  if (/[A-Za-z],\s*[A-Za-z]{1,2}$/.test(s)) return true
  if (/^(?:wireless\s+caller|wireless\s+call|california\s+call|los\s+angeles\s+ca|unknown|unknown\s+name|unknown\s+unknown|new\s+number|number\s+new|false|true|no\s+name|anonymous|unavailable|private|spam|scam|toll\s+free|cell\s+phone|restricted|name\s+unavailable|valued\s+customer|loyal\s+customer|cliente\s+en\s+l[ií]nea)$/i.test(s)) {
    return true
  }
  return cleanBridgeCnam(s) === null
}

const BRIDGE_PROFANITY_RE =
  /\b(?:hij[oa]s?\s+de\s+(?:la\s+chingada|puta)|motherfuck(?:er|ers|ing)?|chupamela|chupame(?:\s+la\s+verga)?|vergas?|pendej[oa]s?|put[oa]s?|pinches?|ching[a-zñáéíóú]*|cabron(?:a|as|es)?|culer[oa]s?|mam[ao]n(?:a|as|es)?|mierdas?|jodid[oa]s?|whores?|bitches?|bitch|fuck(?:ing|er|ers|ed|s)?|shitt?y?|shit|assholes?|dick(?:head|s)?|pussy|cock(?:sucker)?|cunts?|sluts?|bastards?|teton[ao]?s?)\b/gi

function redactBridgeProfanity(raw: string): string {
  const s = String(raw || "")
  if (!s) return ""
  return s
    .replace(BRIDGE_PROFANITY_RE, "[lenguaje ofensivo omitido]")
    .replace(/(?:\[lenguaje ofensivo omitido\]\s*){2,}/gi, "[lenguaje ofensivo omitido] ")
    .replace(/\s+/g, " ")
    .trim()
}

function isBridgeExplicitRefusalWithProfanity(rawUserText: string): boolean {
  const raw = String(rawUserText || "")
  const norm = normalizeSearch(raw)
  if (!norm) return false
  const hasRefusal =
    /\b(?:no\s+(?:te\s+)?(?:voy\s+a\s+dar|doy|dar[eé])\s+(?:nada|informacion|(?:mis\s+)?datos|mi\s+nombre|mi\s+numero)|not\s+giving\s+you\s+(?:anything|my\s+info|my\s+name|my\s+number)|won\s*t\s+give\s+you|none\s+of\s+your\s+business|mi\s+madre)\b/i.test(
      norm
    )
  const hasProfanity =
    new RegExp(BRIDGE_PROFANITY_RE.source, "i").test(raw) ||
    /\b(?:estas\s+loca|estupida|idiota|idiot|stupid)\b/i.test(norm)
  return hasRefusal && hasProfanity
}

function isSingleDigitDiff(a10: string, b10: string): boolean {
  if (a10.length !== 10 || b10.length !== 10) return false
  let diff = 0
  for (let i = 0; i < 10; i++) {
    if (a10[i] !== b10[i]) {
      diff++
      if (diff > 1) return false
    }
  }
  return diff === 1
}

function isPhoneSuffixOrderCode(orderCode: string | null | undefined, callerPhone: string | null | undefined): boolean {
  const code = String(orderCode || "").replace(/[#\s\-]/g, "").trim()
  if (!/^\d{3,4}$/.test(code)) return false
  const phoneDigits = String(callerPhone || "").replace(/\D/g, "")
  if (phoneDigits.length < 7) return false
  return phoneDigits.endsWith(code)
}

function dedupeBridgeCondimentsSemantic(conds: string[]): string[] {
  const out: string[] = []
  for (const raw of conds) {
    const clean = String(raw || "").replace(/\s+/g, " ").trim()
    if (!clean) continue
    const baseKey = normalizeSearch(clean)
      .replace(/\(\s*aparte\s*\)|\baparte\b|\bon\s+the\s+side\b/g, " ")
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
    if (!baseKey) continue
    const isSpecific = /\b(?:aparte|on\s+the\s+side)\b/i.test(clean)
    const idx = out.findIndex((existing) => {
      const exKey = normalizeSearch(existing)
        .replace(/\(\s*aparte\s*\)|\baparte\b|\bon\s+the\s+side\b/g, " ")
        .replace(/[^a-z0-9\s]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
      return exKey === baseKey
    })
    if (idx === -1) {
      out.push(clean)
    } else if (isSpecific && !/\b(?:aparte|on\s+the\s+side)\b/i.test(out[idx])) {
      out[idx] = clean
    }
  }
  return out
}

function cleanBridgeOrderedItemsHint(raw: string | null | undefined): string | null {
  const s = String(raw || "").replace(/\s+/g, " ").trim()
  if (!s) return null
  if (s.includes(" | ")) {
    const foodRe = /\b(?:tacos?|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?|platos?|plates?|combos?|platters?|charolas?|trays?|horchata|jamaica|tamarindo|pina|agua|champurrado|cafe|coffee|soda|coke|sprite|flan|cheesecake|arroz|rice|frijol(?:es)?|beans?|guacamole|salsas?|chips|tortillas?|asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana|huevo|egg|breakfast|desayuno)\b/i
    const parts = s.split(/\s*\|\s*/).map((p) => p.trim()).filter(Boolean)
    const foodParts = parts.filter((p) => foodRe.test(normalizeSearch(p))).slice(0, 3)
    if (foodParts.length === 0) return null
    const joined = foodParts.join(" | ")
    return joined.length <= 180 ? joined : joined.slice(0, 180).trim()
  }
  return s.length <= 180 ? s : s.slice(0, 180).trim()
}

function hasBridgeRestaurantIntent(rawText: string): boolean {
  const norm = normalizeSearch(rawText)
  if (!norm) return false
  return /\b(?:taco|tacos|burrito|burritos|torta|tortas|quesadilla|mulita|sope|nachos|plato|plate|order|orden|pedido|menu|precio|price|cost|cuanto|horario|hours|open|abiert[oa]|close|cerrad[oa]|manager|gerente|representante|representative|delivery|doordash|doradash|uber|grubhub|postmates|toast|refund|reembolso|falt[oa]|missing|wrong|equivocad|catering|tray|platter|charola|champurrado|cafe|coffee|horchata|jamaica|tamarindo|salsa|limon|frijol|arroz|flan|cheesecake|location|sucursal|address|direccion|ebt|drive\s*thru|restroom|bathroom|bano|empleo|hiring|job|paycheck|turno|shift|proveedor|vendor|carne|asada|pastor|pollo|carnitas|cabeza|lengua|chorizo|buche|milanesa|cubana|ticket|recibo|receipt|comida|food|comer|eat)\b/i.test(
    norm
  )
}

function isBridgeAbusiveSexualOrOffTopicTroll(rawText: string): boolean {
  const raw = String(rawText || "")
  const norm = normalizeSearch(raw)
  if (!norm || norm.length < 4) return false
  if (hasBridgeRestaurantIntent(rawText)) return false
  return /\b(?:teton[ao]?s?|chichis|nalgas|culo|coger(?:me)?|sexo|sexual|blowjob|boobs?|tits?|nude|naked|horny|dick|pussy|cock|verga|chupame|chupamela|masturb|prostitut|whore|puta\s+vieja|pinche\s+vieja|pendeja|trump\s+vs|chivas\s+vs|america\s+vs|dolor\s+de\s+espalda.*(?:coger|sexo))\b/i.test(
    norm
  ) || (new RegExp(BRIDGE_PROFANITY_RE.source, "i").test(raw) && !hasBridgeRestaurantIntent(rawText))
}

function appendBridgeAssistantChunk(prev: string, next: string): string {
  if (!next) return prev
  if (!prev) return next
  const needsSpace =
    !/\s$/.test(prev) &&
    !/^[\s.,!?;:)\]]/.test(next) &&
    /[.!?]$/.test(prev) &&
    /^[A-Za-zÀ-ÿ0-9¿¡]/.test(next)
  return needsSpace ? `${prev} ${next}` : prev + next
}

function sanitizeBridgeAssistantTranscriptText(raw: string): string {
  return String(raw || "")
    .replace(/<\/?speech[^>]*>/gi, "")
    .replace(/\{\s*pause\s*\}/gi, " ")
    .replace(/<\/?\s*(?:function|call|tool_call|tool_code|invoke)(?:\s*:\s*[a-z0-9_]+)?\s*\{[^}]*\}>?/gi, " ")
    .replace(/<\/?\s*(?:function|call|tool_call|tool_code|invoke)(?:\s*:\s*[a-z0-9_]+)?\s*\{[^}\n.]*\.?/gi, " ")
    .replace(/<\/?\s*(?:function|call|tool_call|tool_code|invoke)\b[^>\n]*>?/gi, " ")
    .replace(/\b(?:function_call|tool_code|end_call)\s*\{[^}\n.]*\}?\.?/gi, " ")
    .replace(/<[^>]{1,60}>/g, "")
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]+/gu, "")
    .replace(/([a-zñáéíóú]{2,}[.!?])(I(?:\s|['’]|[A-Z]|$)|[A-ZÁÉÍÓÚÑ¿¡][a-zñáéíóú'’]+)/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim()
}

function truncateWordSafe(text: string, maxLen: number): string {
  const clean = String(text || "").replace(/\s+/g, " ").trim()
  if (clean.length <= maxLen) return clean
  const slice = clean.slice(0, maxLen)
  if (clean[maxLen] === " ") return slice.trim()
  const lastSpace = slice.lastIndexOf(" ")
  return (lastSpace >= Math.floor(maxLen * 0.65) ? slice.slice(0, lastSpace) : slice).trim()
}

async function loadSecrets(force = false): Promise<BridgeSecrets> {
  const now = Date.now()
  if (!force && cachedSecrets && now - cachedSecrets.fetchedAt < 5 * 60 * 1000) {
    return cachedSecrets
  }
  const [twRes, gmRes] = await Promise.all([
    restFetch(`${SUPABASE_URL}/storage/v1/object/order-ready-tts/_config/twilio-bridge-config.json`, {
      headers: { Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, apikey: SUPABASE_SERVICE_ROLE_KEY },
      cache: "no-store"
    }, 8000),
    restFetch(`${SUPABASE_URL}/storage/v1/object/order-ready-tts/_config/gemini-keys.json`, {
      headers: { Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, apikey: SUPABASE_SERVICE_ROLE_KEY },
      cache: "no-store"
    }, 8000)
  ])
  const twJson = twRes.ok ? await twRes.json().catch(() => ({})) : {}
  const gmJson = gmRes.ok ? await gmRes.json().catch(() => ({})) : {}
  const keys: string[] = Array.isArray(gmJson?.keys)
    ? gmJson.keys.map((k: unknown) => String(k || "").trim()).filter(Boolean)
    : []

  cachedSecrets = {
    twilioAccountSid: String(twJson?.twilioAccountSid || Deno.env.get("TWILIO_ACCOUNT_SID") || "").trim(),
    twilioAuthToken: String(twJson?.twilioAuthToken || Deno.env.get("TWILIO_AUTH_TOKEN") || "").trim(),
    ttsSigningSecret: String(twJson?.ttsSigningSecret || SUPABASE_SERVICE_ROLE_KEY).trim(),
    publicAppBaseUrl: String(twJson?.publicAppBaseUrl || "https://tacosgavilan.vercel.app")
      .trim()
      .replace(/\/+$/, ""),
    toastApiHost: String(twJson?.toastApiHost || Deno.env.get("TOAST_API_HOST") || "https://ws-api.toasttab.com")
      .trim()
      .replace(/\/+$/, ""),
    toastClientId: String(twJson?.toastClientId || Deno.env.get("TOAST_CLIENT_ID") || "").trim(),
    toastClientSecret: String(twJson?.toastClientSecret || Deno.env.get("TOAST_CLIENT_SECRET") || "").trim(),
    geminiKeys: keys,
    fetchedAt: now
  }
  return cachedSecrets
}

function escapeXml(raw: string): string {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

function normalizeDigits10(raw: string | null | undefined): string {
  const d = String(raw || "").replace(/\D/g, "")
  return d.length === 11 && d.startsWith("1") ? d.slice(1) : d
}

function normalizeSearch(raw: string | null | undefined): string {
  return String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
}

function cleanInternalStoreName(name: string): string {
  return String(name || "")
    .replace(/^#\d+\s*/, "")
    .replace(/^LA\s+(?=(?:Broadway|Central|Slauson)\b)/i, "")
    .trim()
}

function customerStoreDisplay(store: { id: number; name: string }, lang: PhoneLang): string {
  const la = LA_CROSS_STREETS[Number(store.id)]
  if (la) return lang === "en" ? la.displayEn : la.displayEs
  return cleanInternalStoreName(store.name)
}

function customerStoreSpoken(store: { id: number; name: string }, lang: PhoneLang): string {
  const la = LA_CROSS_STREETS[Number(store.id)]
  if (la) return lang === "en" ? la.spokenEn : la.spokenEs
  return cleanInternalStoreName(store.name)
}

function customerGreetingTarget(store: { id: number; name: string }, lang: PhoneLang): string {
  const la = LA_CROSS_STREETS[Number(store.id)]
  if (la) return lang === "en" ? la.greetingEn : la.greetingEs
  return cleanInternalStoreName(store.name)
}

function expandStreetAddress(raw: string, lang: PhoneLang): string {
  let out = String(raw || "")
    .replace(/,\s*\d{5}(?:-\d{4})?$/g, "")
    .replace(/\bS\.\s+/g, "South ")
    .replace(/\bN\.\s+/g, "North ")
    .replace(/\bE\.\s+/g, "East ")
    .replace(/\bW\.\s+/g, "West ")
    .replace(/\bAve\.?\b/g, "Avenue")
    .replace(/\bBlvd\.?\b/g, "Boulevard")
    .replace(/\bRd\.?\b/g, "Road")
    .replace(/\bSt\.?\b/g, "Street")
    .replace(/\bHwy\.?\b/g, "Highway")
    .replace(/,\s*CA\b/g, ", California")
    .trim()
  if (lang === "es") {
    out = out.replace(/\bLos Angeles\b/gi, "Los Ángeles")
  }
  return out
}

const BRIDGE_DAY_NAMES_ES = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"] as const
const BRIDGE_DAY_NAMES_EN = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const
const BRIDGE_MONTH_NAMES_ES = [
  "enero", "febrero", "marzo", "abril", "mayo", "junio",
  "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"
] as const
const BRIDGE_MONTH_NAMES_EN = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"
] as const

function formatBridgeHumanDate(isoDate: string, lang: PhoneLang): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate
  const [yy, mm, dd] = isoDate.split("-").map(Number)
  const dt = new Date(Date.UTC(yy, (mm || 1) - 1, dd || 1, 12, 0, 0))
  const dow = Number.isNaN(dt.getTime()) ? 0 : dt.getUTCDay()
  if (lang === "en") {
    return `${BRIDGE_DAY_NAMES_EN[dow]}, ${BRIDGE_MONTH_NAMES_EN[(mm || 1) - 1] || ""} ${dd}, ${yy}`
  }
  return `${BRIDGE_DAY_NAMES_ES[dow]} ${dd} de ${BRIDGE_MONTH_NAMES_ES[(mm || 1) - 1] || ""} de ${yy}`
}

function formatBridgeRelativeDate(
  targetIso: string,
  pt = getPacificNow(),
  lang: PhoneLang = "es"
): string {
  const todayBiz = pt.businessDate
  const yestBiz = addBridgeUtcDays(todayBiz, -1)
  const twoDaysAgoBiz = addBridgeUtcDays(todayBiz, -2)
  const human = formatBridgeHumanDate(targetIso, lang)
  if (targetIso === todayBiz) {
    return lang === "en" ? `TODAY (${human})` : `HOY (${human})`
  }
  if (targetIso === yestBiz) {
    return lang === "en" ? `YESTERDAY (${human})` : `AYER (${human})`
  }
  if (targetIso === twoDaysAgoBiz) {
    return lang === "en" ? `2 days ago (${human})` : `antier / hace 2 días (${human})`
  }
  return lang === "en" ? `${human} (${targetIso})` : `el ${human} (${targetIso})`
}

function buildBridgeActiveClosingLabel(
  store: any,
  schedEval: ReturnType<typeof evaluateStoreSchedule>,
  next7Days: BridgeResolvedDayInfo[]
): { es: string; en: string } {
  const storeIdNum = Number(store?.id)
  if (!schedEval.isOpenNow) {
    return {
      es: `CERRADO AHORA (${schedEval.statusEs})`,
      en: `CLOSED NOW (${schedEval.statusEn})`
    }
  }
  const earlyCloseMin = getStoreDiningEarlyCloseMinutes(store)
  const activeClose = (schedEval as any).todayCloseFmt || next7Days[0]?.closeFmt || ""
  if ((schedEval as any).isSpilloverActive) {
    if (earlyCloseMin > 0) {
      return {
        es: schedEval.statusEs,
        en: schedEval.statusEn
      }
    }
    return {
      es: `ABIERTO en turno nocturno de anoche — CIERRA ESTA MADRUGADA ${atTimeEsBridge(activeClose)}`,
      en: `OPEN on last night's late-night shift — CLOSES AT ${activeClose} TONIGHT`
    }
  }
  const todayInfo = next7Days[0]
  if (earlyCloseMin > 0 && todayInfo && !todayInfo.sameCloseAllServices) {
    if ((schedEval as any).isDriveThruOnlyNow || (schedEval as any).isStore6DriveThruOnlyNow) {
      return {
        es: `SOLO DRIVE-THRU AHORA (Comedor YA cerró ${atTimeEsBridge(todayInfo.diningRoomCloseFmt)}; Drive-Thru cierra ${atTimeEsBridge(todayInfo.driveThruCloseFmt)})`,
        en: `DRIVE-THRU ONLY NOW (Dining Room ALREADY closed at ${todayInfo.diningRoomCloseFmt}; Drive-Thru closes at ${todayInfo.driveThruCloseFmt})`
      }
    }
    return {
      es: `ABIERTO AHORA — HOY CIERRA: Comedor ${atTimeEsBridge(todayInfo.diningRoomCloseFmt)} y Drive-Thru ${atTimeEsBridge(todayInfo.driveThruCloseFmt)}`,
      en: `OPEN NOW — CLOSES TONIGHT: Dining Room at ${todayInfo.diningRoomCloseFmt}, Drive-Thru at ${todayInfo.driveThruCloseFmt}`
    }
  }
  return {
    es: `ABIERTO AHORA — HOY CIERRA ${atTimeEsBridge(activeClose)}`,
    en: `OPEN NOW — CLOSES TONIGHT AT ${activeClose}`
  }
}

function getStoreDiningEarlyCloseMinutes(store: any, config?: any): number {
  if (store?.has_drive_thru === false) return 0
  const rawVal = config?.dining_room_early_close_minutes ?? store?.dining_room_early_close_minutes
  if (rawVal !== undefined && rawVal !== null && rawVal !== "") {
    const num = Number(rawVal)
    if (Number.isFinite(num) && num >= 0) return Math.round(num)
  }
  return Number(store?.id) === 6 ? 60 : 0
}

function buildBridgeLiveClockHeader(
  store: any,
  schedEval: ReturnType<typeof evaluateStoreSchedule>,
  next7Days: BridgeResolvedDayInfo[],
  pt = getPacificNow()
): string {
  const time12 = fmt12h(`${pt.hour}:${pt.minute}`)
  const todayEs = BRIDGE_DAY_NAMES_ES[pt.dayOfWeek]
  const todayEn = BRIDGE_DAY_NAMES_EN[pt.dayOfWeek]
  const yestEs = BRIDGE_DAY_NAMES_ES[pt.yesterdayDayOfWeek]
  const yestEn = BRIDGE_DAY_NAMES_EN[pt.yesterdayDayOfWeek]
  const tomDate = addBridgeUtcDays(pt.dateStr, 1)
  const tomDow = (pt.dayOfWeek + 1) % 7
  const tomEs = BRIDGE_DAY_NAMES_ES[tomDow]
  const tomEn = BRIDGE_DAY_NAMES_EN[tomDow]
  const activeClose = buildBridgeActiveClosingLabel(store, schedEval, next7Days)
  const minsLeft = Number((schedEval as any).minutesUntilClose)
  const closingCutoffLine =
    schedEval.isOpenNow && Number.isFinite(minsLeft) && minsLeft > 0 && minsLeft <= 30
      ? `   • ⚠️ CIERRE EN ${minsLeft} MINUTOS (${(schedEval as any).todayCloseFmt || "pronto"}): Los pedidos en línea (tacosgavilan.com, DoorDash, Uber Eats y Grubhub) cierran ~20–30 min antes del cierre; advierte proactivamente pasar DIRECTO ${(schedEval as any).isDriveThruOnlyNow ? "por el Drive-Thru" : store?.has_drive_thru ? "al mostrador o Drive-Thru" : "al mostrador"} antes del cierre.`
      : ""
  return [
    `⏰ RELOJ EN VIVO DE CALIFORNIA (America/Los_Angeles — IGNORA TU RELOJ INTERNO UTC):`,
    `   • AHORA MISMO: **${formatBridgeHumanDate(pt.dateStr, "es").toUpperCase()}, ${time12} PT** (${formatBridgeHumanDate(pt.dateStr, "en")}, ${time12} PT).`,
    `   • ANCLA DE FECHAS: **HOY = ${todayEs} ${pt.dateStr}** (${todayEn}) | **AYER = ${yestEs} ${pt.yesterdayDateStr}** (${yestEn}) | **MAÑANA = ${tomEs} ${tomDate}** (${tomEn}) | **JORNADA LABORAL (6:00 AM–5:59 AM PT) = ${pt.businessDate}**.`,
    `   • ESTADO Y CIERRE ACTIVO EN ESTE INSTANTE: **${activeClose.es}** / **${activeClose.en}**.`,
    closingCutoffLine,
    `   • ⚠️ LEY ANTI-ERROR DE FECHA Y HORA (CRÍTICO): Después de las 4:00 PM PT, UTC ya avanzó al día siguiente (${tomDate}), PERO en California **HOY SIGUE SIENDO ${todayEs.toUpperCase()} ${pt.dateStr}**. **JAMÁS** llames "ayer"/"yesterday" a una orden del ${pt.businessDate} (ES DE HOY), y **JAMÁS** leas el horario de MAÑANA (${tomEs}) para responder "¿a qué hora cierran hoy?" (usa SIEMPRE el cierre activo de arriba o invoca \`get_store_hours_and_status\`).`
  ]
    .filter(Boolean)
    .join("\n")
}

function getPacificNow(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(now)
  const get = (t: string) => parts.find((p) => p.type === t)?.value || ""
  const year = Number(get("year"))
  const month = Number(get("month"))
  const day = Number(get("day"))
  const hourRaw = Number(get("hour"))
  const hour = hourRaw === 24 ? 0 : hourRaw
  const minute = Number(get("minute"))
  const wkMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  const dayOfWeek = wkMap[get("weekday")] ?? 0
  const dateStr = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
  const yesterdayDateStr = new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10)
  const yesterdayDayOfWeek = (dayOfWeek + 6) % 7

  const businessDate = hour < 6 ? yesterdayDateStr : dateStr
  const shift = hour >= 6 && hour < 17 ? "AM" : "PM"
  const isBreakfastOpen = hour >= 6 && hour < 14
  return {
    dateStr,
    yesterdayDateStr,
    businessDate,
    shift,
    dayOfWeek,
    yesterdayDayOfWeek,
    hour,
    minute,
    totalMin: hour * 60 + minute,
    isBreakfastOpen
  }
}

function fmt12h(hhmm: string): string {
  const [hS, mS] = String(hhmm || "00:00").split(":")
  const h = Number(hS) || 0
  const m = Number(mS) || 0
  const period = h >= 12 && h < 24 ? "PM" : "AM"
  const h12 = h % 12 === 0 ? 12 : h % 12
  return `${h12}:${String(m).padStart(2, "0")} ${period}`
}

function atTimeEsBridge(fmt12: string): string {
  return /^1:/i.test(fmt12.trim()) ? `a la ${fmt12}` : `a las ${fmt12}`
}

function parseMinBridge(hhmm: string): number {
  const [h, m] = String(hhmm || "00:00").split(":").map(Number)
  return (h || 0) * 60 + (m || 0)
}

function normalizeBridgeWeeklyMap(rawWeekly: unknown): Record<number, { open: string; close: string }> {
  let list = rawWeekly
  if (typeof rawWeekly === "string" && rawWeekly.trim().startsWith("[")) {
    try {
      list = JSON.parse(rawWeekly)
    } catch {
      list = []
    }
  }
  const byDay: Record<number, { open: string; close: string }> = {}
  if (Array.isArray(list)) {
    for (const d of list) {
      if (d && typeof d.day === "number") {
        const isClosedSlot =
          d.is_closed === true ||
          /^(closed|cerrad[oa]|off)$/i.test(String(d.open || "").trim()) ||
          /^(closed|cerrad[oa]|off)$/i.test(String(d.close || "").trim())
        byDay[d.day] = isClosedSlot
          ? { open: "CLOSED", close: "CLOSED" }
          : { open: String(d.open || "09:00"), close: String(d.close || "00:00") }
      }
    }
  }
  return byDay
}

type BridgeOfficialHolidayKey =
  | "new_years_day"
  | "good_friday"
  | "thanksgiving"
  | "day_after_thanksgiving"
  | "christmas_eve"
  | "christmas_day"
  | "new_years_eve"

function addBridgeUtcDays(dateStr: string, offsetDays: number): string {
  const [y, m, d] = dateStr.split("-").map(Number)
  return new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + offsetDays)).toISOString().slice(0, 10)
}

function computeBridgeEasterDateStr(year: number): string {
  if (!Number.isInteger(year) || year < 2020 || year > 2100) return ""
  const a = year % 19
  const b = Math.floor(year / 100)
  const c = year % 100
  const d = Math.floor(b / 4)
  const e = b % 4
  const f = Math.floor((b + 8) / 25)
  const g = Math.floor((b - f + 1) / 3)
  const h = (19 * a + b - d - g + 15) % 30
  const i = Math.floor(c / 4)
  const k = c % 4
  const l = (32 + 2 * e + 2 * i - h - k) % 7
  const m = Math.floor((a + 11 * h + 22 * l) / 451)
  const eMonth = Math.floor((h + l - 7 * m + 114) / 31)
  const eDay = ((h + l - 7 * m + 114) % 31) + 1
  return new Date(Date.UTC(year, eMonth - 1, eDay, 12, 0, 0)).toISOString().slice(0, 10)
}

function localizeBridgeHolidayName(
  rawName: string | null | undefined,
  lang: "es" | "en",
  holidayKey?: BridgeOfficialHolidayKey | null
): string | null {
  const cleaned = String(rawName || "").trim()
  if (cleaned) {
    if (cleaned.includes("/")) {
      const parts = cleaned.split(/\s*\/\s*/).map((p) => p.trim()).filter(Boolean)
      if (parts.length >= 2) {
        return lang === "en" ? parts[parts.length - 1] : parts[0]
      }
    }
    return cleaned
  }
  if (!holidayKey) return null
  const byKey: Record<BridgeOfficialHolidayKey, { es: string; en: string }> = {
    new_years_day: { es: "Año Nuevo", en: "New Year's Day" },
    good_friday: { es: "Viernes Santo", en: "Good Friday" },
    thanksgiving: { es: "Día de Acción de Gracias", en: "Thanksgiving" },
    day_after_thanksgiving: { es: "Black Friday", en: "Day After Thanksgiving (Black Friday)" },
    christmas_eve: { es: "Nochebuena", en: "Christmas Eve" },
    christmas_day: { es: "Navidad", en: "Christmas Day" },
    new_years_eve: { es: "Fin de Año", en: "New Year's Eve" }
  }
  return lang === "en" ? byKey[holidayKey].en : byKey[holidayKey].es
}

function getBridgeOfficialHoliday(dateStr: string): {
  holidayKey: BridgeOfficialHolidayKey
  holidayName: string
  holidayNameEs: string
  holidayNameEn: string
  isClosedAllDay: boolean
  openTime: string | null
  closeTime: string | null
} | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null
  const year = Number(dateStr.slice(0, 4))
  const mmdd = dateStr.slice(5)
  if (mmdd === "01-01") {
    return { holidayKey: "new_years_day", holidayName: "Año Nuevo / New Year's Day", holidayNameEs: "Año Nuevo", holidayNameEn: "New Year's Day", isClosedAllDay: false, openTime: "11:00", closeTime: null }
  }
  if (mmdd === "12-24") {
    return { holidayKey: "christmas_eve", holidayName: "Nochebuena / Christmas Eve", holidayNameEs: "Nochebuena", holidayNameEn: "Christmas Eve", isClosedAllDay: false, openTime: null, closeTime: "16:00" }
  }
  if (mmdd === "12-25") {
    return { holidayKey: "christmas_day", holidayName: "Navidad / Christmas Day", holidayNameEs: "Navidad", holidayNameEn: "Christmas Day", isClosedAllDay: true, openTime: null, closeTime: null }
  }
  if (mmdd === "12-31") {
    return { holidayKey: "new_years_eve", holidayName: "Fin de Año / New Year's Eve", holidayNameEs: "Fin de Año", holidayNameEn: "New Year's Eve", isClosedAllDay: false, openTime: null, closeTime: "16:00" }
  }
  // Thanksgiving: 4th Thursday of November; Day After Thanksgiving: Friday after
  const nov1Dow = new Date(Date.UTC(year, 10, 1)).getUTCDay()
  const firstThu = 1 + ((4 - nov1Dow + 7) % 7)
  const tgDay = firstThu + 21
  const tgStr = `${year}-11-${String(tgDay).padStart(2, "0")}`
  if (dateStr === tgStr) {
    return { holidayKey: "thanksgiving", holidayName: "Día de Acción de Gracias / Thanksgiving", holidayNameEs: "Día de Acción de Gracias", holidayNameEn: "Thanksgiving", isClosedAllDay: false, openTime: null, closeTime: "16:00" }
  }
  const bfStr = addBridgeUtcDays(tgStr, 1)
  if (dateStr === bfStr) {
    return { holidayKey: "day_after_thanksgiving", holidayName: "Viernes después de Thanksgiving / Black Friday", holidayNameEs: "Viernes después de Thanksgiving", holidayNameEn: "Black Friday", isClosedAllDay: false, openTime: "11:00", closeTime: null }
  }
  // Good Friday (Easter Sunday - 2 days)
  const easterStr = computeBridgeEasterDateStr(year)
  const gfStr = easterStr ? addBridgeUtcDays(easterStr, -2) : ""
  if (gfStr && dateStr === gfStr) {
    return { holidayKey: "good_friday", holidayName: "Viernes Santo / Good Friday", holidayNameEs: "Viernes Santo", holidayNameEn: "Good Friday", isClosedAllDay: true, openTime: null, closeTime: null }
  }
  return null
}

/**
 * 100% idéntico carácter por carácter a `buildOfficialHolidayClosedGreeting` en `lib/holidays.ts`
 * para reutilizar los mismos WAVs pre-grabados en `order-ready-tts/phone_v6/Kore/`.
 */
function buildBridgeHolidayClosedGreeting(params: {
  holidayKey: BridgeOfficialHolidayKey
  phase: "closed_all_day" | "before_open" | "after_close"
  todayDayEs: string
  todayDayEn: string
  openFmt?: string | null
  closeFmt?: string | null
  nextOpenDayEs?: string | null
  nextOpenDayEn?: string | null
  nextOpenFmt?: string | null
  tomorrowIsClosedHoliday?: boolean
}): { promptEs: string; promptEn: string } {
  const openFmt = params.openFmt || "10:00 AM"
  const closeFmt = params.closeFmt || "4:00 PM"
  const nextOpenFmt = params.nextOpenFmt || "10:00 AM"
  const nextDayEs = (params.nextOpenDayEs || "").toLowerCase()
  const nextDayEn = params.nextOpenDayEn || ""
  const todayEs = (params.todayDayEs || "").toLowerCase()
  const todayEn = params.todayDayEn || ""

  if (params.holidayKey === "thanksgiving") {
    if (params.phase === "closed_all_day") {
      return {
        promptEs: `¡Feliz Día de Acción de Gracias! Hoy permanecemos cerrados todo el día por el Día de Acción de Gracias y reanudamos servicio mañana ${nextDayEs || "viernes"} ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
        promptEn: `Happy Thanksgiving! We are closed all day today for Thanksgiving, and we reopen tomorrow, ${nextDayEn || "Friday"}, at ${nextOpenFmt}. How can I help you today?`
      }
    }
    if (params.phase === "before_open") {
      return {
        promptEs: `¡Feliz Día de Acción de Gracias! En este momento nuestra sucursal aún está cerrada; hoy abrimos ${atTimeEsBridge(openFmt)} y cerramos temprano ${atTimeEsBridge(closeFmt)}. ¿En qué te ayudo hoy?`,
        promptEn: `Happy Thanksgiving! Our location is currently closed; today we open at ${openFmt} and close early at ${closeFmt}. How can I help you today?`
      }
    }
    return {
      promptEs: `¡Feliz Día de Acción de Gracias! En este momento nuestra sucursal ya está cerrada; hoy cerramos temprano ${atTimeEsBridge(closeFmt)} y mañana ${nextDayEs || "viernes"} abrimos ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
      promptEn: `Happy Thanksgiving! Our location is currently closed; today we closed early at ${closeFmt}, and we reopen tomorrow, ${nextDayEn || "Friday"}, at ${nextOpenFmt}. How can I help you today?`
    }
  }

  if (params.holidayKey === "day_after_thanksgiving") {
    if (params.phase === "closed_all_day") {
      return {
        promptEs: `En este momento permanecemos cerrados todo el día hoy ${todayEs || "viernes"} y reanudamos servicio mañana ${nextDayEs || "sábado"} ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
        promptEn: `We are closed all day today, ${todayEn || "Friday"}, and we reopen tomorrow, ${nextDayEn || "Saturday"}, at ${nextOpenFmt}. How can I help you today?`
      }
    }
    if (params.phase === "before_open") {
      return {
        promptEs: `En este momento nuestra sucursal aún está cerrada; hoy ${todayEs || "viernes"} abrimos en horario especial ${atTimeEsBridge(openFmt)}. ¿En qué te ayudo hoy?`,
        promptEn: `Our location is currently closed; today, ${todayEn || "Friday"}, we open with special hours at ${openFmt}. How can I help you today?`
      }
    }
    return {
      promptEs: `En este momento nuestra sucursal ya está cerrada; hoy cerramos ${atTimeEsBridge(closeFmt)} y mañana ${nextDayEs || "sábado"} abrimos ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
      promptEn: `Our location is currently closed; we closed today at ${closeFmt}, and we reopen tomorrow, ${nextDayEn || "Saturday"}, at ${nextOpenFmt}. How can I help you today?`
    }
  }

  if (params.holidayKey === "christmas_eve") {
    if (params.phase === "closed_all_day") {
      if (params.tomorrowIsClosedHoliday) {
        return {
          promptEs: `¡Feliz Nochebuena! Hoy permanecemos cerrados todo el día por Nochebuena, mañana permanecemos cerrados por Navidad y reanudamos servicio el ${nextDayEs || "sábado"} ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
          promptEn: `Merry Christmas Eve! We are closed all day today for Christmas Eve, we are closed tomorrow for Christmas Day, and we reopen ${nextDayEn || "Saturday"} at ${nextOpenFmt}. How can I help you today?`
        }
      }
      return {
        promptEs: `¡Feliz Nochebuena! Hoy permanecemos cerrados todo el día por Nochebuena y reanudamos servicio mañana${nextDayEs ? ` ${nextDayEs}` : ""} ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
        promptEn: `Merry Christmas Eve! We are closed all day today for Christmas Eve, and we reopen tomorrow${nextDayEn ? `, ${nextDayEn},` : ""} at ${nextOpenFmt}. How can I help you today?`
      }
    }
    if (params.phase === "before_open") {
      return {
        promptEs: `¡Feliz Nochebuena! En este momento nuestra sucursal aún está cerrada; hoy abrimos ${atTimeEsBridge(openFmt)} y cerramos temprano ${atTimeEsBridge(closeFmt)}. ¿En qué te ayudo hoy?`,
        promptEn: `Merry Christmas Eve! Our location is currently closed; today we open at ${openFmt} and close early at ${closeFmt}. How can I help you today?`
      }
    }
    if (params.tomorrowIsClosedHoliday) {
      return {
        promptEs: `¡Feliz Nochebuena! En este momento nuestra sucursal ya está cerrada; hoy cerramos temprano ${atTimeEsBridge(closeFmt)}, mañana permanecemos cerrados por Navidad y reanudamos servicio el ${nextDayEs || "sábado"} ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
        promptEn: `Merry Christmas Eve! Our location is currently closed; today we closed early at ${closeFmt}, we are closed tomorrow for Christmas Day, and we reopen ${nextDayEn || "Saturday"} at ${nextOpenFmt}. How can I help you today?`
      }
    }
    return {
      promptEs: `¡Feliz Nochebuena! En este momento nuestra sucursal ya está cerrada; hoy cerramos temprano ${atTimeEsBridge(closeFmt)} y mañana${nextDayEs ? ` ${nextDayEs}` : ""} abrimos ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
      promptEn: `Merry Christmas Eve! Our location is currently closed; today we closed early at ${closeFmt}, and we reopen tomorrow${nextDayEn ? `, ${nextDayEn},` : ""} at ${nextOpenFmt}. How can I help you today?`
    }
  }

  if (params.holidayKey === "christmas_day") {
    if (params.phase === "before_open") {
      return {
        promptEs: `¡Feliz Navidad! En este momento nuestra sucursal aún está cerrada; hoy por Navidad abrimos en horario especial ${atTimeEsBridge(openFmt)} y cerramos ${atTimeEsBridge(closeFmt)}. ¿En qué te ayudo hoy?`,
        promptEn: `Merry Christmas! Our location is currently closed; today for Christmas Day we open with special hours at ${openFmt} and close at ${closeFmt}. How can I help you today?`
      }
    }
    if (params.phase === "after_close") {
      return {
        promptEs: `¡Feliz Navidad! En este momento nuestra sucursal ya está cerrada; hoy cerramos ${atTimeEsBridge(closeFmt)} y mañana${nextDayEs ? ` ${nextDayEs}` : ""} abrimos ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
        promptEn: `Merry Christmas! Our location is currently closed; we closed today at ${closeFmt}, and we reopen tomorrow${nextDayEn ? `, ${nextDayEn},` : ""} at ${nextOpenFmt}. How can I help you today?`
      }
    }
    return {
      promptEs: `¡Feliz Navidad! Hoy permanecemos cerrados todo el día por Navidad y reanudamos servicio mañana ${nextDayEs || "sábado"} ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
      promptEn: `Merry Christmas! We are closed all day today for Christmas Day, and we reopen tomorrow, ${nextDayEn || "Saturday"}, at ${nextOpenFmt}. How can I help you today?`
    }
  }

  if (params.holidayKey === "new_years_eve") {
    if (params.phase === "closed_all_day") {
      return {
        promptEs: `¡Feliz Año Nuevo! Hoy permanecemos cerrados todo el día por Fin de Año y reanudamos servicio mañana${nextDayEs ? ` ${nextDayEs}` : ""} ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
        promptEn: `Happy New Year's Eve! We are closed all day today for New Year's Eve, and we reopen tomorrow${nextDayEn ? `, ${nextDayEn},` : ""} at ${nextOpenFmt}. How can I help you today?`
      }
    }
    if (params.phase === "before_open") {
      return {
        promptEs: `En este momento nuestra sucursal aún está cerrada; hoy por Fin de Año abrimos ${atTimeEsBridge(openFmt)} y cerramos temprano ${atTimeEsBridge(closeFmt)}. ¿En qué te ayudo hoy?`,
        promptEn: `Our location is currently closed; today for New Year's Eve we open at ${openFmt} and close early at ${closeFmt}. How can I help you today?`
      }
    }
    return {
      promptEs: `¡Feliz Año Nuevo! En este momento nuestra sucursal ya está cerrada; hoy por Fin de Año cerramos temprano ${atTimeEsBridge(closeFmt)} y mañana ${nextDayEs || "viernes"} abrimos ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
      promptEn: `Happy New Year's Eve! Our location is currently closed; today we closed early at ${closeFmt}, and we reopen tomorrow, ${nextDayEn || "Friday"}, at ${nextOpenFmt}. How can I help you today?`
    }
  }

  if (params.holidayKey === "new_years_day") {
    if (params.phase === "closed_all_day") {
      return {
        promptEs: `¡Feliz Año Nuevo! Hoy permanecemos cerrados todo el día por Año Nuevo y reanudamos servicio mañana${nextDayEs ? ` ${nextDayEs}` : ""} ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
        promptEn: `Happy New Year! We are closed all day today for New Year's Day, and we reopen tomorrow${nextDayEn ? `, ${nextDayEn},` : ""} at ${nextOpenFmt}. How can I help you today?`
      }
    }
    if (params.phase === "before_open") {
      return {
        promptEs: `¡Feliz Año Nuevo! En este momento nuestra sucursal aún está cerrada; hoy ${todayEs || "viernes"} abrimos en horario especial ${atTimeEsBridge(openFmt)}. ¿En qué te ayudo hoy?`,
        promptEn: `Happy New Year! Our location is currently closed; today, ${todayEn || "Friday"}, we open with special hours at ${openFmt}. How can I help you today?`
      }
    }
    return {
      promptEs: `¡Feliz Año Nuevo! En este momento nuestra sucursal ya está cerrada; hoy cerramos ${atTimeEsBridge(closeFmt)} y mañana${nextDayEs ? ` ${nextDayEs}` : ""} abrimos ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
      promptEn: `Happy New Year! Our location is currently closed; we closed today at ${closeFmt}, and we reopen tomorrow${nextDayEn ? `, ${nextDayEn},` : ""} at ${nextOpenFmt}. How can I help you today?`
    }
  }

  if (params.phase === "before_open") {
    return {
      promptEs: `En este momento nuestra sucursal aún está cerrada; hoy por Viernes Santo abrimos en horario especial ${atTimeEsBridge(openFmt)} y cerramos ${atTimeEsBridge(closeFmt)}. ¿En qué te ayudo hoy?`,
      promptEn: `Our location is currently closed; today for Good Friday we open with special hours at ${openFmt} and close at ${closeFmt}. How can I help you today?`
    }
  }
  if (params.phase === "after_close") {
    return {
      promptEs: `En este momento nuestra sucursal ya está cerrada; hoy cerramos ${atTimeEsBridge(closeFmt)} y mañana ${nextDayEs || "sábado"} abrimos ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
      promptEn: `Our location is currently closed; we closed today at ${closeFmt}, and we reopen tomorrow, ${nextDayEn || "Saturday"}, at ${nextOpenFmt}. How can I help you today?`
    }
  }
  return {
    promptEs: `En este momento permanecemos cerrados todo el día por Viernes Santo y reanudamos servicio mañana ${nextDayEs || "sábado"} ${atTimeEsBridge(nextOpenFmt)}. ¿En qué te ayudo hoy?`,
    promptEn: `We are closed all day today for Good Friday, and we reopen tomorrow, ${nextDayEn || "Saturday"}, at ${nextOpenFmt}. How can I help you today?`
  }
}

function resolveBridgeDaySchedule(
  storeIdNum: number,
  regular: { open: string; close: string } | undefined,
  dateStr: string,
  specialHours: any[]
): {
  isClosedAllDay: boolean
  open: string
  close: string
  isSpecial: boolean
  holidayName: string | null
  holidayNameEs: string | null
  holidayNameEn: string | null
  holidayKey: BridgeOfficialHolidayKey | null
} {
  const regOpen = regular?.open || "10:00"
  const regClose = regular?.close || "00:00"
  const regClosed = /^closed$/i.test(regOpen) || /^closed$/i.test(regClose)
  const official = getBridgeOfficialHoliday(dateStr)
  const sp =
    specialHours.find((s) => s.event_date === dateStr && s.store_id !== null && Number(s.store_id) === storeIdNum) ||
    specialHours.find((s) => s.event_date === dateStr && s.store_id === null) ||
    null

  if (sp) {
    const spOpen = sp.open_time ? String(sp.open_time).slice(0, 5) : ""
    const spClose = sp.close_time ? String(sp.close_time).slice(0, 5) : ""
    const rawHol = sp.holiday_name || official?.holidayName || null
    const holEs = localizeBridgeHolidayName(rawHol, "es", official?.holidayKey || null)
    const holEn = localizeBridgeHolidayName(rawHol, "en", official?.holidayKey || null)
    if (Boolean(sp.is_closed) || (regClosed && !(sp.store_id !== null && spOpen && spClose))) {
      return {
        isClosedAllDay: true,
        open: "CLOSED",
        close: "CLOSED",
        isSpecial: true,
        holidayName: holEs || "día festivo",
        holidayNameEs: holEs || "día festivo",
        holidayNameEn: holEn || "the holiday",
        holidayKey: official?.holidayKey || null
      }
    }
    const effOpen = spOpen
      ? sp.store_id === null && !regClosed && parseMinBridge(spOpen) < parseMinBridge(regOpen)
        ? regOpen
        : spOpen
      : regOpen
    const effClose = spClose || regClose
    return {
      isClosedAllDay: false,
      open: effOpen,
      close: effClose,
      isSpecial: true,
      holidayName: holEs,
      holidayNameEs: holEs,
      holidayNameEn: holEn,
      holidayKey: official?.holidayKey || null
    }
  }

  if (official) {
    if (official.isClosedAllDay || regClosed) {
      return {
        isClosedAllDay: true,
        open: "CLOSED",
        close: "CLOSED",
        isSpecial: true,
        holidayName: official.holidayNameEs,
        holidayNameEs: official.holidayNameEs,
        holidayNameEn: official.holidayNameEn,
        holidayKey: official.holidayKey
      }
    }
    const effOpen = official.openTime
      ? parseMinBridge(official.openTime) < parseMinBridge(regOpen)
        ? regOpen
        : official.openTime
      : regOpen
    const effClose = official.closeTime || regClose
    return {
      isClosedAllDay: false,
      open: effOpen,
      close: effClose,
      isSpecial: true,
      holidayName: official.holidayNameEs,
      holidayNameEs: official.holidayNameEs,
      holidayNameEn: official.holidayNameEn,
      holidayKey: official.holidayKey
    }
  }

  return {
    isClosedAllDay: regClosed,
    open: regOpen,
    close: regClose,
    isSpecial: false,
    holidayName: null,
    holidayNameEs: null,
    holidayNameEn: null,
    holidayKey: null
  }
}

function evaluateStoreSchedule(store: any, specialHours: any[], pt = getPacificNow()) {
  const byDay = normalizeBridgeWeeklyMap(store?.weekly_hours)
  const storeIdNum = Number(store?.id)
  const dispEs = customerStoreDisplay(store, "es")
  const dispEn = customerStoreDisplay(store, "en")
  const todayDayEs = BRIDGE_DAY_NAMES_ES[pt.dayOfWeek]
  const todayDayEn = BRIDGE_DAY_NAMES_EN[pt.dayOfWeek]
  const prevDayEs = BRIDGE_DAY_NAMES_ES[pt.yesterdayDayOfWeek]
  const prevDayEn = BRIDGE_DAY_NAMES_EN[pt.yesterdayDayOfWeek]

  const findNextOpenBridge = (startOffset: number) => {
    for (let offset = startOffset; offset <= 7; offset++) {
      const dStr = addBridgeUtcDays(pt.dateStr, offset)
      const dow = (pt.dayOfWeek + offset) % 7
      const sched = resolveBridgeDaySchedule(storeIdNum, byDay[dow], dStr, specialHours)
      if (!sched.isClosedAllDay) {
        return {
          offset,
          dow,
          dayEs: BRIDGE_DAY_NAMES_ES[dow],
          dayEn: BRIDGE_DAY_NAMES_EN[dow],
          openFmt: fmt12h(sched.open),
          sched
        }
      }
    }
    return null
  }

  let prevJustClosedInfo: { phraseEs: string; phraseEn: string } | null = null

  // 1. Verificar spillover nocturno de la jornada laboral de ayer (00:00 a 05:59 AM)
  if (pt.hour < 6) {
    const prevSched = resolveBridgeDaySchedule(storeIdNum, byDay[pt.yesterdayDayOfWeek], pt.yesterdayDateStr, specialHours)
    if (!prevSched.isClosedAllDay) {
      const closeM = parseMinBridge(prevSched.close)
      const openM = parseMinBridge(prevSched.open)
      if (closeM <= 359 && closeM <= openM) {
        const closeFmt = fmt12h(prevSched.close)
        if (closeM > 0 && pt.totalMin < closeM) {
          const earlyCloseMin = getStoreDiningEarlyCloseMinutes(store)
          const minsUntilClose = closeM - pt.totalMin
          const isLastWindowDtOnly =
            earlyCloseMin > 0 &&
            !(prevSched.holidayKey === "thanksgiving" || prevSched.holidayKey === "christmas_eve" || prevSched.holidayKey === "new_years_eve") &&
            minsUntilClose <= earlyCloseMin
          const drCloseFmt = fmt12h(subtractMinutesBridge(prevSched.close, earlyCloseMin))
          const todayCalSched = resolveBridgeDaySchedule(storeIdNum, byDay[pt.dayOfWeek], pt.dateStr, specialHours)
          const closedDayNoteEs = todayCalSched.isClosedAllDay
            ? ` (Nota: después de cerrar ${atTimeEsBridge(closeFmt)}, permaneceremos cerrados el resto del día por ${todayCalSched.holidayNameEs || "día festivo"})`
            : ""
          const closedDayNoteEn = todayCalSched.isClosedAllDay
            ? ` (Note: after closing at ${closeFmt}, we remain closed for the rest of the day for ${todayCalSched.holidayNameEn || "the holiday"})`
            : ""
          return {
            isOpenNow: true,
            isSpilloverActive: true,
            isDriveThruOnlyNow: isLastWindowDtOnly,
            isStore6DriveThruOnlyNow: isLastWindowDtOnly,
            minutesUntilClose: minsUntilClose,
            todayCloseFmt: closeFmt,
            statusEs: isLastWindowDtOnly
              ? `Abierto ahora SOLO DRIVE-THRU en ${dispEs}: el salón comedor de ${prevDayEs} YA CERRÓ ${atTimeEsBridge(drCloseFmt)}, y únicamente el Drive-Thru permanece abierto hasta ${atTimeEsBridge(closeFmt)} de esta madrugada${closedDayNoteEs}.`
              : earlyCloseMin > 0
                ? `Abierto ahora en ${dispEs}: el turno nocturno de ${prevDayEs} cierra esta madrugada (Comedor ${atTimeEsBridge(drCloseFmt)}, Drive-Thru ${atTimeEsBridge(closeFmt)})${closedDayNoteEs}.`
                : `Abierto ahora en ${dispEs}: el turno nocturno de ${prevDayEs} cierra esta madrugada ${atTimeEsBridge(closeFmt)}${closedDayNoteEs}.`,
            statusEn: isLastWindowDtOnly
              ? `Currently open DRIVE-THRU ONLY at ${dispEn}: our ${prevDayEn} dining room ALREADY CLOSED at ${drCloseFmt}, and ONLY the Drive-Thru remains open until ${closeFmt}${closedDayNoteEn}.`
              : earlyCloseMin > 0
                ? `Currently open at ${dispEn}: our ${prevDayEn} late-night shift closes tonight (Dining Room at ${drCloseFmt}, Drive-Thru at ${closeFmt})${closedDayNoteEn}.`
                : `Currently open at ${dispEn}: our ${prevDayEn} late-night shift closes at ${closeFmt}${closedDayNoteEn}.`,
            closedPromptEs: "",
            closedPromptEn: ""
          }
        }
        prevJustClosedInfo = {
          phraseEs: closeM === 0 ? "cerró a medianoche (12:00 AM)" : `cerró ${atTimeEsBridge(closeFmt)}`,
          phraseEn: closeM === 0 ? "closed at midnight (12:00 AM)" : `closed at ${closeFmt}`
        }
      }
    }
  }

  // 2. Horario efectivo de hoy (respetando días festivos en phone_special_hours + calendario perpetuo)
  const todaySched = resolveBridgeDaySchedule(storeIdNum, byDay[pt.dayOfWeek], pt.dateStr, specialHours)

  if (todaySched.isClosedAllDay) {
    const hNameEs = todaySched.holidayNameEs || "día festivo"
    const hNameEn = todaySched.holidayNameEn || "the holiday"
    const nextOpen = findNextOpenBridge(1)
    const prevTailEs = prevJustClosedInfo ? `Nuestro turno de ${prevDayEs} ${prevJustClosedInfo.phraseEs}; hoy ` : "Hoy "
    const prevTailEn = prevJustClosedInfo ? `Our ${prevDayEn} shift ${prevJustClosedInfo.phraseEn}; today ` : "Today "
    const reopenEs = nextOpen ? ` Reanudamos servicio ${nextOpen.offset === 1 ? `mañana ${nextOpen.dayEs}` : `el ${nextOpen.dayEs}`} ${atTimeEsBridge(nextOpen.openFmt)}.` : ""
    const reopenEn = nextOpen ? ` We reopen ${nextOpen.offset === 1 ? `tomorrow (${nextOpen.dayEn})` : `on ${nextOpen.dayEn}`} at ${nextOpen.openFmt}.` : ""
    const canonicalClosed = todaySched.holidayKey
      ? buildBridgeHolidayClosedGreeting({
            holidayKey: todaySched.holidayKey,
            phase: "closed_all_day",
            todayDayEs,
            todayDayEn,
            nextOpenDayEs: nextOpen?.dayEs || null,
            nextOpenDayEn: nextOpen?.dayEn || null,
            nextOpenFmt: nextOpen?.openFmt || null,
            tomorrowIsClosedHoliday: nextOpen ? nextOpen.offset > 1 : false
          })
        : null
    return {
      isOpenNow: false,
      isClosedAllDay: true,
      isClosedHoliday: Boolean(todaySched.holidayKey),
      todayCloseFmt: "CERRADO",
      statusEs: `Cerrado en ${dispEs}: ${prevTailEs}permanecemos cerrados todo el día por ${hNameEs}.${reopenEs}`,
      statusEn: `Closed at ${dispEn}: ${prevTailEn}we are closed all day for ${hNameEn}.${reopenEn}`,
      closedPromptEs: canonicalClosed
        ? canonicalClosed.promptEs
        : prevJustClosedInfo
          ? `En este momento ya cerramos; el turno de ${prevDayEs} ${prevJustClosedInfo.phraseEs} y hoy permanecemos cerrados por ${hNameEs}. ¿En qué te ayudo hoy?`
          : `En este momento estamos cerrados por ${hNameEs}. ¿En qué te ayudo hoy?`,
      closedPromptEn: canonicalClosed
        ? canonicalClosed.promptEn
        : prevJustClosedInfo
          ? `We are currently closed; our ${prevDayEn} shift ${prevJustClosedInfo.phraseEn} and we are closed today for ${hNameEn}. How can I help you today?`
          : `We are currently closed for ${hNameEn}. How can I help you today?`
    }
  }

  const openM = parseMinBridge(todaySched.open)
  const rawCloseM = parseMinBridge(todaySched.close)
  const closeEffective = rawCloseM <= openM ? rawCloseM + 1440 : rawCloseM
  const isOpenNow = pt.totalMin >= openM && pt.totalMin < closeEffective
  const openFmt = fmt12h(todaySched.open)
  const closeFmt = fmt12h(todaySched.close)

  if (isOpenNow) {
    const earlyCloseMin = getStoreDiningEarlyCloseMinutes(store)
    const minsUntilClose = closeEffective - pt.totalMin
    const isJointEarlyClose =
      todaySched.holidayKey === "thanksgiving" ||
      todaySched.holidayKey === "christmas_eve" ||
      todaySched.holidayKey === "new_years_eve" ||
      (todaySched.isSpecial && todaySched.close === "16:00")
    const isDtOnlyNow = earlyCloseMin > 0 && !isJointEarlyClose && minsUntilClose <= earlyCloseMin
    const drCloseFmt = fmt12h(subtractMinutesBridge(todaySched.close, earlyCloseMin))
    const s6NoteEs =
      earlyCloseMin > 0
        ? isJointEarlyClose
          ? ` (Comedor y Drive-Thru cierran JUNTOS ${atTimeEsBridge(closeFmt)})`
          : isDtOnlyNow
            ? ` — ATENCIÓN: el Comedor YA CERRÓ ${atTimeEsBridge(drCloseFmt)}; ahorita SOLO Drive-Thru está abierto hasta ${atTimeEsBridge(closeFmt)}`
            : ` (Comedor cierra ${atTimeEsBridge(drCloseFmt)}, Drive-Thru ${atTimeEsBridge(closeFmt)})`
        : ""
    const s6NoteEn =
      earlyCloseMin > 0
        ? isJointEarlyClose
          ? ` (BOTH Dining Room and Drive-Thru close together at ${closeFmt})`
          : isDtOnlyNow
            ? ` — NOTICE: the Dining Room ALREADY CLOSED at ${drCloseFmt}; ONLY Drive-Thru is open until ${closeFmt}`
            : ` (Dining Room closes at ${drCloseFmt}, Drive-Thru at ${closeFmt})`
        : ""
    return {
      isOpenNow: true,
      isSpilloverActive: false,
      isDriveThruOnlyNow: isDtOnlyNow,
      isStore6DriveThruOnlyNow: isDtOnlyNow,
      minutesUntilClose: minsUntilClose,
      todayCloseFmt: closeFmt,
      statusEs: todaySched.isSpecial && todaySched.holidayNameEs
        ? `Abierto en este momento en ${dispEs}; hoy ${todayDayEs} (${todaySched.holidayNameEs}) tenemos horario especial de ${openFmt} a ${closeFmt}${s6NoteEs}.`
        : `Abierto en este momento en ${dispEs}; hoy ${todayDayEs} nuestro horario es de ${openFmt} a ${closeFmt}${s6NoteEs}.`,
      statusEn: todaySched.isSpecial && todaySched.holidayNameEn
        ? `Currently open at ${dispEn}; today (${todayDayEn}, ${todaySched.holidayNameEn}) our special holiday hours are ${openFmt} to ${closeFmt}${s6NoteEn}.`
        : `Currently open at ${dispEn}; today's (${todayDayEn}) hours are ${openFmt} to ${closeFmt}${s6NoteEn}.`,
      closedPromptEs: "",
      closedPromptEn: ""
    }
  }

  if (pt.totalMin < openM) {
    if (pt.hour < 6 && prevJustClosedInfo && !todaySched.holidayKey) {
      return {
        isOpenNow: false,
        todayCloseFmt: closeFmt,
        statusEs: `Cerrado en este momento en ${dispEs}: el turno nocturno de ${prevDayEs} ${prevJustClosedInfo.phraseEs} y volvemos a abrir hoy ${todayDayEs} ${atTimeEsBridge(openFmt)} (horario de hoy ${todayDayEs}: ${openFmt} a ${closeFmt}).`,
        statusEn: `Currently closed at ${dispEn}: our ${prevDayEn} late-night shift ${prevJustClosedInfo.phraseEn} and we reopen today (${todayDayEn}) at ${openFmt} (today's hours: ${openFmt} to ${closeFmt}).`,
        closedPromptEs: `En este momento ya cerramos; el turno de ${prevDayEs} ${prevJustClosedInfo.phraseEs} y abrimos hoy ${todayDayEs} ${atTimeEsBridge(openFmt)}. ¿En qué te ayudo hoy?`,
        closedPromptEn: `We are currently closed; our ${prevDayEn} shift ${prevJustClosedInfo.phraseEn} and we reopen today at ${openFmt}. How can I help you today?`
      }
    }
    const canonicalBefore = todaySched.holidayKey
      ? buildBridgeHolidayClosedGreeting({
          holidayKey: todaySched.holidayKey,
          phase: "before_open",
          todayDayEs,
          todayDayEn,
          openFmt,
          closeFmt
        })
      : null
    return {
      isOpenNow: false,
      todayCloseFmt: closeFmt,
      statusEs: todaySched.isSpecial && todaySched.holidayNameEs
        ? `Cerrado en este momento en ${dispEs}; hoy ${todayDayEs} (${todaySched.holidayNameEs}) abrimos en horario especial ${atTimeEsBridge(openFmt)} y cerramos ${atTimeEsBridge(closeFmt)}.`
        : `Cerrado en este momento en ${dispEs}; hoy ${todayDayEs} abrimos ${atTimeEsBridge(openFmt)} y cerramos ${atTimeEsBridge(closeFmt)}.`,
      statusEn: todaySched.isSpecial && todaySched.holidayNameEn
        ? `Currently closed at ${dispEn}; today (${todayDayEn}, ${todaySched.holidayNameEn}) we open with special hours at ${openFmt} and close at ${closeFmt}.`
        : `Currently closed at ${dispEn}; today (${todayDayEn}) we open at ${openFmt} and close at ${closeFmt}.`,
      closedPromptEs: canonicalBefore
        ? canonicalBefore.promptEs
        : `En este momento aún estamos cerrados; hoy ${todayDayEs} abrimos ${atTimeEsBridge(openFmt)} y cerramos ${atTimeEsBridge(closeFmt)}. ¿En qué te ayudo hoy?`,
      closedPromptEn: canonicalBefore
        ? canonicalBefore.promptEn
        : `We are currently closed; today we open at ${openFmt} and close at ${closeFmt}. How can I help you today?`
    }
  }

  // Ya cerró por hoy: mirar horario REAL de mañana (+1 día, y +2 si mañana está cerrado todo el día como Viernes Santo o Navidad)
  const tomorrowDateStr = addBridgeUtcDays(pt.dateStr, 1)
  const tomorrowDow = (pt.dayOfWeek + 1) % 7
  const tomorrowSched = resolveBridgeDaySchedule(storeIdNum, byDay[tomorrowDow], tomorrowDateStr, specialHours)
  const nextOpenAfter = tomorrowSched.isClosedAllDay ? findNextOpenBridge(2) : {
    offset: 1,
    dow: tomorrowDow,
    dayEs: BRIDGE_DAY_NAMES_ES[tomorrowDow],
    dayEn: BRIDGE_DAY_NAMES_EN[tomorrowDow],
    openFmt: fmt12h(tomorrowSched.open),
    sched: tomorrowSched
  }

  const canonicalAfter = todaySched.holidayKey
    ? buildBridgeHolidayClosedGreeting({
        holidayKey: todaySched.holidayKey,
        phase: "after_close",
        todayDayEs,
        todayDayEn,
        closeFmt,
        nextOpenDayEs: nextOpenAfter?.dayEs || null,
        nextOpenDayEn: nextOpenAfter?.dayEn || null,
        nextOpenFmt: nextOpenAfter?.openFmt || null,
        tomorrowIsClosedHoliday: tomorrowSched.isClosedAllDay
      })
    : null

  const tomHolEs = tomorrowSched.holidayNameEs
  const tomHolEn = tomorrowSched.holidayNameEn
  const statusReopenEs = tomorrowSched.isClosedAllDay
    ? ` Mañana permanecemos cerrados${tomHolEs ? ` por ${tomHolEs}` : ""}${nextOpenAfter ? ` y reanudamos servicio el ${nextOpenAfter.dayEs} ${atTimeEsBridge(nextOpenAfter.openFmt)}` : ""}.`
    : nextOpenAfter
      ? ` Mañana ${nextOpenAfter.dayEs} abrimos ${atTimeEsBridge(nextOpenAfter.openFmt)}.`
      : ""
  const statusReopenEn = tomorrowSched.isClosedAllDay
    ? ` We are closed tomorrow${tomHolEn ? ` for ${tomHolEn}` : ""}${nextOpenAfter ? ` and reopen ${nextOpenAfter.dayEn} at ${nextOpenAfter.openFmt}` : ""}.`
    : nextOpenAfter
      ? ` We reopen tomorrow (${nextOpenAfter.dayEn}) at ${nextOpenAfter.openFmt}.`
      : ""

  const nonCanonicalClosedEs = tomorrowSched.isClosedAllDay
    ? `En este momento ya cerramos por hoy (cerramos ${atTimeEsBridge(closeFmt)}); mañana permanecemos cerrados${tomHolEs ? ` por ${tomHolEs}` : ""}${nextOpenAfter ? ` y reanudamos servicio el ${nextOpenAfter.dayEs} ${atTimeEsBridge(nextOpenAfter.openFmt)}` : ""}. ¿En qué te ayudo hoy?`
    : `En este momento ya cerramos por hoy (cerramos ${atTimeEsBridge(closeFmt)}).${nextOpenAfter ? ` Mañana ${nextOpenAfter.dayEs} abrimos ${atTimeEsBridge(nextOpenAfter.openFmt)}.` : ""} ¿En qué te ayudo hoy?`
  const nonCanonicalClosedEn = tomorrowSched.isClosedAllDay
    ? `We are currently closed for the night (closed at ${closeFmt}); we remain closed tomorrow${tomHolEn ? ` for ${tomHolEn}` : ""}${nextOpenAfter ? `, and we reopen ${nextOpenAfter.dayEn} at ${nextOpenAfter.openFmt}` : ""}. How can I help you today?`
    : `We are currently closed for the night (closed at ${closeFmt}).${nextOpenAfter ? ` We reopen tomorrow at ${nextOpenAfter.openFmt}.` : ""} How can I help you today?`

  return {
    isOpenNow: false,
    todayCloseFmt: closeFmt,
    statusEs: `Cerrado en este momento en ${dispEs}; hoy ${todayDayEs}${todaySched.holidayNameEs ? ` (${todaySched.holidayNameEs})` : ""} cerramos ${atTimeEsBridge(closeFmt)}.${statusReopenEs}`,
    statusEn: `Currently closed at ${dispEn}; today (${todayDayEn}${todaySched.holidayNameEn ? `, ${todaySched.holidayNameEn}` : ""}) we closed at ${closeFmt}.${statusReopenEn}`,
    closedPromptEs: canonicalAfter ? canonicalAfter.promptEs : nonCanonicalClosedEs,
    closedPromptEn: canonicalAfter ? canonicalAfter.promptEn : nonCanonicalClosedEn
  }
}

function subtractMinutesBridge(hhmm: string, mins: number): string {
  const m = parseMinBridge(hhmm)
  const prev = (((m - mins) % 1440) + 1440) % 1440
  const hh = Math.floor(prev / 60)
  const mm = prev % 60
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`
}

function subtractOneHourBridge(hhmm: string): string {
  return subtractMinutesBridge(hhmm, 60)
}

type BridgeResolvedDayInfo = {
  offset: number
  dateStr: string
  dow: number
  dayEs: string
  dayEn: string
  relTagEs: string
  relTagEn: string
  isClosedAllDay: boolean
  isSpecial: boolean
  holidayName: string | null
  holidayNameEs: string | null
  holidayNameEn: string | null
  holidayKey: BridgeOfficialHolidayKey | null
  openFmt: string
  closeFmt: string
  diningRoomCloseFmt: string
  driveThruCloseFmt: string
  sameCloseAllServices: boolean
  summaryEs: string
  summaryEn: string
}

function buildBridgeResolvedDayInfo(
  storeIdNum: number,
  byDay: Record<number, { open: string; close: string }>,
  dateStr: string,
  dow: number,
  offset: number,
  specialHours: any[],
  earlyCloseMinutes?: number
): BridgeResolvedDayInfo {
  const sched = resolveBridgeDaySchedule(storeIdNum, byDay[dow], dateStr, specialHours)
  const dayEs = BRIDGE_DAY_NAMES_ES[dow]
  const dayEn = BRIDGE_DAY_NAMES_EN[dow]
  const relTagEs = offset === 0 ? "HOY" : offset === 1 ? "MAÑANA" : offset === 2 ? "PASADO MAÑANA" : ""
  const relTagEn = offset === 0 ? "TODAY" : offset === 1 ? "TOMORROW" : offset === 2 ? "DAY AFTER TOMORROW" : ""
  const openFmt = sched.isClosedAllDay ? "CERRADO" : fmt12h(sched.open)
  const closeFmt = sched.isClosedAllDay ? "CERRADO" : fmt12h(sched.close)
  const resolvedEarlyMin =
    typeof earlyCloseMinutes === "number" && Number.isFinite(earlyCloseMinutes)
      ? Math.max(0, Math.round(earlyCloseMinutes))
      : storeIdNum === 6
        ? 60
        : 0
  const isStore6 = resolvedEarlyMin > 0
  const isJointEarlyCloseHoliday =
    sched.holidayKey === "thanksgiving" ||
    sched.holidayKey === "christmas_eve" ||
    sched.holidayKey === "new_years_eve" ||
    (sched.isSpecial && sched.close === "16:00")
  const sameCloseAllServices = !isStore6 || isJointEarlyCloseHoliday || sched.isClosedAllDay
  const diningRoomCloseFmt = sched.isClosedAllDay
    ? "CERRADO"
    : sameCloseAllServices
      ? closeFmt
      : fmt12h(subtractMinutesBridge(sched.close, resolvedEarlyMin))
  const driveThruCloseFmt = closeFmt

  let summaryEs = ""
  let summaryEn = ""
  const prefixEs = relTagEs ? `${relTagEs} ${dayEs} ${dateStr}` : `${dayEs} ${dateStr}`
  const prefixEn = relTagEn ? `${relTagEn} ${dayEn} ${dateStr}` : `${dayEn} ${dateStr}`

  if (sched.isClosedAllDay) {
    const hTagEs = sched.holidayNameEs ? ` [FESTIVO: ${sched.holidayNameEs}]` : ""
    const hTagEn = sched.holidayNameEn ? ` [HOLIDAY: ${sched.holidayNameEn}]` : ""
    summaryEs = `${prefixEs}${hTagEs}: CERRADO TODO EL DÍA`
    summaryEn = `${prefixEn}${hTagEn}: CLOSED ALL DAY`
  } else {
    const isEarlyClose = sched.isSpecial && sched.close === "16:00"
    const isLateOpen = sched.isSpecial && sched.open === "11:00" && sched.close !== "16:00"
    const hTagEs = sched.isSpecial && sched.holidayNameEs ? ` [FESTIVO ESPECIAL: ${sched.holidayNameEs}]` : ""
    const hTagEn = sched.isSpecial && sched.holidayNameEn ? ` [SPECIAL HOLIDAY: ${sched.holidayNameEn}]` : ""
    const extraNotesEs: string[] = []
    const extraNotesEn: string[] = []
    if (isEarlyClose) {
      extraNotesEs.push(`CIERRE TEMPRANO ${closeFmt} — NO aplica horario regular`)
      extraNotesEn.push(`EARLY CLOSE ${closeFmt} — regular hours do NOT apply`)
    }
    if (isLateOpen) {
      extraNotesEs.push(`APERTURA TARDE ${openFmt} — NO abren a hora regular`)
      extraNotesEn.push(`LATE OPEN ${openFmt} — NOT regular morning opening`)
    }
    if (isStore6) {
      if (isJointEarlyCloseHoliday) {
        extraNotesEs.push(`Comedor y Drive-Thru cierran JUNTOS a las ${closeFmt}`)
        extraNotesEn.push(`Dining Room & Drive-Thru BOTH close together at ${closeFmt}`)
      } else {
        extraNotesEs.push(`Comedor cierra ${diningRoomCloseFmt}; Drive-Thru cierra ${driveThruCloseFmt}`)
        extraNotesEn.push(`Dining Room closes ${diningRoomCloseFmt}; Drive-Thru closes ${driveThruCloseFmt}`)
      }
    }
    const tailEs = extraNotesEs.length > 0 ? ` (${extraNotesEs.join("; ")})` : ""
    const tailEn = extraNotesEn.length > 0 ? ` (${extraNotesEn.join("; ")})` : ""
    summaryEs = `${prefixEs}${hTagEs}: ${openFmt} a ${closeFmt}${tailEs}`
    summaryEn = `${prefixEn}${hTagEn}: ${openFmt} to ${closeFmt}${tailEn}`
  }

  return {
    offset,
    dateStr,
    dow,
    dayEs,
    dayEn,
    relTagEs,
    relTagEn,
    isClosedAllDay: sched.isClosedAllDay,
    isSpecial: sched.isSpecial,
    holidayName: sched.holidayNameEs,
    holidayNameEs: sched.holidayNameEs,
    holidayNameEn: sched.holidayNameEn,
    holidayKey: sched.holidayKey,
    openFmt,
    closeFmt,
    diningRoomCloseFmt,
    driveThruCloseFmt,
    sameCloseAllServices,
    summaryEs,
    summaryEn
  }
}

function buildBridgeEffectiveNext7Days(store: any, specialHours: any[], pt = getPacificNow()): BridgeResolvedDayInfo[] {
  const byDay = normalizeBridgeWeeklyMap(store?.weekly_hours)
  const storeIdNum = Number(store?.id)
  const earlyCloseMin = getStoreDiningEarlyCloseMinutes(store)
  const out: BridgeResolvedDayInfo[] = []
  for (let offset = 0; offset < 7; offset++) {
    const dateStr = addBridgeUtcDays(pt.dateStr, offset)
    const dow = (pt.dayOfWeek + offset) % 7
    out.push(buildBridgeResolvedDayInfo(storeIdNum, byDay, dateStr, dow, offset, specialHours, earlyCloseMin))
  }
  return out
}

function buildBridgeUpcomingHolidays(
  store: any,
  specialHours: any[],
  pt = getPacificNow(),
  daysAhead = 365
): BridgeResolvedDayInfo[] {
  const byDay = normalizeBridgeWeeklyMap(store?.weekly_hours)
  const storeIdNum = Number(store?.id)
  const out: BridgeResolvedDayInfo[] = []
  const maxDays = Math.max(7, Math.min(365, Math.trunc(daysAhead)))
  for (let offset = 0; offset <= maxDays; offset++) {
    const dateStr = addBridgeUtcDays(pt.dateStr, offset)
    const dow = (pt.dayOfWeek + offset) % 7
    const info = buildBridgeResolvedDayInfo(storeIdNum, byDay, dateStr, dow, offset, specialHours, getStoreDiningEarlyCloseMinutes(store))
    if (info.isSpecial) {
      out.push(info)
    }
  }
  return out
}

function resolveBridgeRequestedDateInfo(
  rawDate: string | null | undefined,
  store: any,
  specialHours: any[],
  pt: ReturnType<typeof getPacificNow>,
  next7Days: BridgeResolvedDayInfo[],
  upcomingHolidays: BridgeResolvedDayInfo[]
): BridgeResolvedDayInfo | null {
  const raw = String(rawDate || "").trim()
  if (!raw) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const existing = next7Days.find((d) => d.dateStr === raw)
    if (existing) return existing
    const byDay = normalizeBridgeWeeklyMap(store?.weekly_hours)
    const dt = new Date(`${raw}T12:00:00Z`)
    if (Number.isNaN(dt.getTime())) return null
    const dow = dt.getUTCDay()
    const offset = Math.round((dt.getTime() - new Date(`${pt.dateStr}T12:00:00Z`).getTime()) / 86400000)
    return buildBridgeResolvedDayInfo(Number(store?.id), byDay, raw, dow, offset, specialHours, getStoreDiningEarlyCloseMinutes(store))
  }
  const norm = normalizeSearch(raw.replace(/_/g, " "))
    .replace(/(?<=[a-z0-9])['’](?=[a-z0-9])/gi, "")
    .replace(/[/\-+&]/g, " ")
    .replace(/[¿?¡!.,;:()"'’]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (/^(today|hoy)$/.test(norm)) return next7Days[0] || null
  if (/^(tomorrow|manana)$/.test(norm)) return next7Days[1] || null
  if (/^(day after tomorrow|pasado manana)$/.test(norm)) return next7Days[2] || null

  // Evaluar festivos y Domingo de Pascua ANTES de weekdayAliases para que "black friday",
  // "good friday", "viernes santo" y "easter sunday" nunca hagan match prematuro con "friday"/"viernes"/"sunday".
  const holidayKeyAliases: Array<{ re: RegExp; key: BridgeOfficialHolidayKey }> = [
    { re: /\b(black friday|day after thanksgiving|despues de thanksgiving|despues de accion de gracias|viernes despues de thanksgiving|viernes despues de accion de gracias)\b/, key: "day_after_thanksgiving" },
    { re: /\b(thanksgiving|accion de gracias)\b/, key: "thanksgiving" },
    { re: /\b(christmas eve|nochebuena|24 de diciembre|24 de dic|december 24(?:th)?|dec 24(?:th)?)\b/, key: "christmas_eve" },
    { re: /\b(christmas day|christmas|navidad|25 de diciembre|25 de dic|december 25(?:th)?|dec 25(?:th)?)\b/, key: "christmas_day" },
    { re: /\b(new years? eve|fin de ano|vispera de ano nuevo|31 de diciembre|31 de dic|december 31(?:st)?|dec 31(?:st)?)\b/, key: "new_years_eve" },
    { re: /\b(new years? day|new year|ano nuevo|1 de enero|1 de ene|primero de enero|1ro de enero|first of january|january 1(?:st)?|jan 1(?:st)?)\b/, key: "new_years_day" },
    { re: /\b(good friday|viernes santo)\b/, key: "good_friday" }
  ]
  for (const h of holidayKeyAliases) {
    if (h.re.test(norm)) {
      const hit = upcomingHolidays.find((u) => u.holidayKey === h.key)
      if (hit) return hit
      const fullYearHolidays = buildBridgeUpcomingHolidays(store, specialHours, pt, 365)
      return fullYearHolidays.find((u) => u.holidayKey === h.key) || null
    }
  }

  // Domingo de Pascua / Easter Sunday: operamos en horario regular
  if (/\b(pascua|domingo de pascua|easter(?:\s+sunday)?)\b/.test(norm)) {
    const fromYear = Number(pt.dateStr.slice(0, 4))
    let easterDate = computeBridgeEasterDateStr(fromYear)
    if (easterDate && easterDate < pt.dateStr) {
      easterDate = computeBridgeEasterDateStr(fromYear + 1)
    }
    if (easterDate) {
      const byDay = normalizeBridgeWeeklyMap(store?.weekly_hours)
      const dt = new Date(`${easterDate}T12:00:00Z`)
      const dow = dt.getUTCDay()
      const offset = Math.round((dt.getTime() - new Date(`${pt.dateStr}T12:00:00Z`).getTime()) / 86400000)
      const entry = buildBridgeResolvedDayInfo(Number(store?.id), byDay, easterDate, dow, offset, specialHours, getStoreDiningEarlyCloseMinutes(store))
      if (!entry.isSpecial) {
        return {
          ...entry,
          holidayName: "Domingo de Pascua (horario regular)",
          holidayNameEs: "Domingo de Pascua (horario regular)",
          holidayNameEn: "Easter Sunday (regular hours)",
          summaryEs: `${entry.summaryEs} (Domingo de Pascua: operamos en horario regular)`,
          summaryEn: `${entry.summaryEn} (Easter Sunday: we operate regular hours)`
        }
      }
      return entry
    }
  }

  const weekdayAliases: Array<{ re: RegExp; dow: number }> = [
    { re: /\b(domingo|sunday|sun)\b/, dow: 0 },
    { re: /\b(lunes|monday|mon)\b/, dow: 1 },
    { re: /\b(martes|tuesday|tue)\b/, dow: 2 },
    { re: /\b(miercoles|wednesday|wed)\b/, dow: 3 },
    { re: /\b(jueves|thursday|thu)\b/, dow: 4 },
    { re: /\b(viernes|friday|fri)\b/, dow: 5 },
    { re: /\b(sabado|saturday|sat)\b/, dow: 6 }
  ]
  for (const w of weekdayAliases) {
    if (w.re.test(norm)) {
      return next7Days.find((d) => d.offset >= 1 && d.dow === w.dow) || next7Days.find((d) => d.dow === w.dow) || null
    }
  }
  return null
}

function compactWeeklySummary(weeklyHours: any[]): string {
  if (!Array.isArray(weeklyHours) || weeklyHours.length === 0) return "Consultar horario diario"
  const dayNames = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"]
  const ordered = [1, 2, 3, 4, 5, 6, 0]
  const map: Record<number, string> = {}
  for (const d of weeklyHours) {
    if (d && typeof d.day === "number") {
      const isClosedSlot =
        d.is_closed === true ||
        /^(closed|cerrad[oa]|off)$/i.test(String(d.open || "").trim()) ||
        /^(closed|cerrad[oa]|off)$/i.test(String(d.close || "").trim())
      map[d.day] = isClosedSlot ? "Cerrado" : `${fmt12h(d.open)}-${fmt12h(d.close)}`
    }
  }
  return ordered
    .filter((idx) => map[idx])
    .map((idx) => `${dayNames[idx]} ${map[idx]}`)
    .join(", ")
}

function buildInitialGreetingTexts(
  store: any,
  lang: PhoneLang,
  scheduleEval: ReturnType<typeof evaluateStoreSchedule>,
  includeLangSwitchHint: boolean
) {
  const target = customerGreetingTarget(store, lang)
  const postPrompt = !scheduleEval.isOpenNow
    ? lang === "en"
      ? scheduleEval.closedPromptEn
      : scheduleEval.closedPromptEs
    : lang === "en"
      ? "How can I help?"
      : "¿En qué te ayudo?"

  if (lang === "en") {
    const switchHint = includeLangSwitchHint ? " Para español, oprima nueve." : ""
    const disclosure = `Tacos Gavilan ${target}!${switchHint} Virtual assistant on a transcribed line.`
    return {
      disclosureOnly: disclosure,
      questionOnly: postPrompt,
      fullGreeting: `${disclosure} ${postPrompt}`.trim()
    }
  }

  const switchHint = includeLangSwitchHint ? " For English, press nine." : ""
  const disclosure = `¡Tacos Gavilan ${target}!${switchHint} Asistente virtual en línea transcrita.`
  return {
    disclosureOnly: disclosure,
    questionOnly: postPrompt,
    fullGreeting: `${disclosure} ${postPrompt}`.trim()
  }
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  )
  const sigBuf = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(message))
  return Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
}

async function hmacSha1Base64(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  )
  const sigBuf = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(message))
  return uint8ToBase64(new Uint8Array(sigBuf))
}

function constantTimeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

async function verifyTwilioHttpSignature(
  req: Request,
  params: Record<string, string>,
  twilioAuthToken: string
): Promise<boolean> {
  const headerSig = (req.headers.get("x-twilio-signature") || "").trim()
  if (!headerSig || !twilioAuthToken) return false

  const sortedKeys = Object.keys(params).sort()
  let paramSuffix = ""
  for (const k of sortedKeys) {
    paramSuffix += k + (params[k] ?? "")
  }

  const reqUrl = new URL(req.url)
  const pubHost = new URL(SUPABASE_URL).host
  const fwdHost = req.headers.get("x-forwarded-host") || req.headers.get("host") || pubHost

  const candidates = Array.from(
    new Set([
      `https://${pubHost}/functions/v1/phone-live-bridge${reqUrl.search}`,
      `https://${fwdHost}/functions/v1/phone-live-bridge${reqUrl.search}`,
      `https://${fwdHost}${reqUrl.pathname}${reqUrl.search}`,
      req.url
    ])
  )

  for (const urlCandidate of candidates) {
    const expected = await hmacSha1Base64(twilioAuthToken, urlCandidate + paramSuffix)
    if (constantTimeEqual(expected, headerSig)) return true
  }
  return false
}

async function signTtsUrl(
  baseUrl: string,
  ttsSecret: string,
  text: string,
  lang: PhoneLang,
  voice = "Kore"
): Promise<string> {
  const cleanText = text.trim()
  const fullHex = await hmacSha256Hex(ttsSecret, `${lang}|${voice}|${cleanText}`)
  const sig = fullHex.slice(0, 32)
  return `${baseUrl}/api/phone/tts?lang=${lang}&voice=${encodeURIComponent(voice)}&text=${encodeURIComponent(cleanText)}&sig=${sig}&rate=8000`
}

const BRIDGE_CACHED_FAREWELL_ES = "Con gusto. ¡Gracias por llamar a Tacos Gavilan, que tengas un excelente día!"
const BRIDGE_CACHED_FAREWELL_EN = "You are very welcome! Thank you for calling Tacos Gavilan, have a wonderful day!"

async function fetchMulawPromptClip(
  baseUrl: string,
  ttsSecret: string,
  text: string,
  lang: PhoneLang
): Promise<Uint8Array | null> {
  const cacheKey = `${lang}|${text.trim()}`
  const hit = mulawPromptRamCache.get(cacheKey)
  if (hit) return hit
  try {
    const url = await signTtsUrl(baseUrl, ttsSecret, text, lang, "Kore")
    const res = await fetch(url, { signal: AbortSignal.timeout(4500) })
    if (!res.ok) return null
    const wavBytes = new Uint8Array(await res.arrayBuffer())
    const mulaw = convertWavBytesToMulaw8k(wavBytes)
    if (mulaw.length > 160) {
      mulawPromptRamCache.set(cacheKey, mulaw)
      return mulaw
    }
  } catch {
    // Si tarda, Gemini Live hablará directamente
  }
  return null
}


interface BridgeCallerIdentity {
  phoneDigits10: string | null
  phoneE164: string | null
  last4: string | null
  last4Spoken: string | null
  displayName: string | null
  rawCnam: string | null
  source: string | null
  callerType: string
  highConfidenceName: boolean
}

const BRIDGE_US_STATE_CODES = new Set([
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA",
  "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME", "MD",
  "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ",
  "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC",
  "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY", "DC"
])

const BRIDGE_CNAM_GARBAGE = new Set([
  "WIRELESS CALLER", "WIRELESS", "WIRELESS CALL", "CELL PHONE", "CELLULAR", "CELLULAR CALLER",
  "MOBILE CALLER", "MOBILE", "UNKNOWN", "UNKNOWN CALLER", "UNKNOWN NAME", "UNKNOWN UNKNOWN",
  "NEW NUMBER", "NUMBER NEW", "FALSE", "TRUE", "NO NAME", "NAME UNAVAILABLE", "UNAVAILABLE",
  "ANONYMOUS", "RESTRICTED", "PRIVATE", "PRIVATE CALLER", "PRIVATE NUMBER",
  "NO CALLER ID", "OUT OF AREA", "TOLL FREE", "TOLL-FREE", "TOLL FREE CALL",
  "PAYPHONE", "PAY PHONE", "SPAM", "SPAM RISK", "SCAM LIKELY", "POTENTIAL SPAM",
  "SUSPECTED SPAM", "TELEMARKETER", "ROBOCALL", "CUSTOMER", "VALUED CUSTOMER", "LOYAL CUSTOMER",
  "CALIFORNIA CALL", "CLIENTE", "CALLER", "USER", "USUARIO", "NONE", "N/A", "NA", "NULL", "UNDEFINED",
  "CALIFORNIA", "LOS ANGELES", "HUNTINGTON PARK", "LYNWOOD", "DOWNEY", "COMPTON", "VERNON",
  "BELL", "BELL GARDENS", "SOUTH GATE", "RIALTO", "SANTA ANA", "LONG BEACH",
  "ANAHEIM", "ONTARIO", "FONTANA", "RIVERSIDE", "PASADENA", "INGLEWOOD",
  "HAWTHORNE", "GARDENA", "CARSON", "TORRANCE", "PARAMOUNT", "NORWALK",
  "WHITTIER", "MONTEBELLO", "ALHAMBRA", "EL MONTE", "POMONA", "CORONA",
  "WALNUT PARK", "PICO RIVERA", "MAYWOOD", "CUDAHY", "SAN BERNARDINO",
  "ORANGE COUNTY", "UNITED STATES"
])

const BRIDGE_CNAM_BAD_COMMA_TOKEN = new Set([
  "UNKNOWN", "UNAVAILABLE", "ANONYMOUS", "PRIVATE", "RESTRICTED", "FALSE", "TRUE",
  "NULL", "NONE", "SPAM", "SCAM", "ROBOCALL", "TELEMARKETER", "WIRELESS", "CELLULAR",
  "CALLER", "VALUED", "CUSTOMER", "CLIENTE"
])

const BRIDGE_CNAM_GARBAGE_RE =
  /\b(wireless\s+caller|cell\s+phone|mobile\s+caller|spam\s+risk|scam\s+likely|potential\s+spam|suspected\s+spam|telemarketer|robocall|unavailable|anonymous|restricted|private\s+caller|out\s+of\s+area|toll[\s-]free|no\s+caller\s+id|unknown\s+name)\b/i

const BRIDGE_KEEP_UPPER = new Set(["LLC", "INC", "USA", "US", "TV", "II", "III", "IV"])

function titleCaseBridgeWord(token: string): string {
  const clean = token.trim()
  if (!clean) return ""
  const upper = clean.toUpperCase()
  if (BRIDGE_KEEP_UPPER.has(upper) || clean.length === 1) return upper
  if (/^MC[A-Z]{2,}$/.test(upper)) return "Mc" + upper[2] + upper.slice(3).toLowerCase()
  if (/^O'[A-Z]{2,}$/.test(upper)) return "O'" + upper[2] + upper.slice(3).toLowerCase()
  return clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase()
}

function titleCaseBridgePhrase(text: string): string {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.split("-").map(titleCaseBridgeWord).join("-"))
    .join(" ")
}

function cleanBridgeCnam(rawName: string | null | undefined, callerType?: string | null): string | null {
  const collapsed = String(rawName || "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim()
  if (!collapsed) return null
  if (collapsed.replace(/[^A-Za-zÀ-ÿ]/g, "").length < 2) return null
  if (collapsed.replace(/\D/g, "").length >= 7) return null

  const upper = collapsed.toUpperCase()
  if (BRIDGE_CNAM_GARBAGE.has(upper) || BRIDGE_CNAM_GARBAGE_RE.test(collapsed)) return null

  if (!collapsed.includes(",")) {
    const parts = upper.split(" ").filter(Boolean)
    if (parts.length >= 2) {
      const lastPart = parts[parts.length - 1]
      const cityPart = parts.slice(0, -1).join(" ")
      if (
        BRIDGE_US_STATE_CODES.has(lastPart) &&
        (BRIDGE_CNAM_GARBAGE.has(cityPart) ||
          parts.length >= 3 ||
          /^(LOS|SAN|SANTA|SOUTH|NORTH|EAST|WEST|NEW|FORT|MOUNT|LAKE|LONG|EL|LA|LAS|BELL|HUNTINGTON|HUNT|DOWNEY|LYNWOOD|COMPTON|VERNON|RIALTO|ONTARIO|FONTANA|CARSON|NORWALK|PASADENA|INGLEWOOD|GARDENA|TORRANCE|WHITTIER|POMONA|CORONA|ANAHEIM|RIVERSIDE)\b/.test(
            cityPart
          ))
      ) {
        return null
      }
    }
  } else {
    const commaParts = upper.split(",").map((p) => p.trim()).filter(Boolean)
    if (commaParts.length === 0) return null
    if (commaParts.some((tok) => BRIDGE_CNAM_GARBAGE.has(tok) || BRIDGE_CNAM_BAD_COMMA_TOKEN.has(tok))) {
      return null
    }
    if (commaParts.every((tok) => tok === "NEW" || tok === "NUMBER")) {
      return null
    }
    if (commaParts.length === 2 && BRIDGE_US_STATE_CODES.has(commaParts[1]) && BRIDGE_CNAM_GARBAGE.has(commaParts[0])) {
      return null
    }
  }

  const isBusiness = String(callerType || "").toUpperCase() === "BUSINESS"
  if (!isBusiness) {
    const m = collapsed.match(/^([A-Za-zÀ-ÿ'-]{2,})\s*,\s*([A-Za-zÀ-ÿ'-]{2,}(?:\s+[A-Za-zÀ-ÿ'.-]{1,})?)$/)
    if (m) {
      const combined = `${titleCaseBridgePhrase(m[2])} ${titleCaseBridgePhrase(m[1])}`.replace(/\s+/g, " ").trim()
      if (BRIDGE_CNAM_GARBAGE.has(combined.toUpperCase())) return null
      return combined.slice(0, 80)
    }
  }

  const isAllUpper = collapsed === collapsed.toUpperCase() && /[A-Z]/.test(collapsed)
  const isAllLower = collapsed === collapsed.toLowerCase() && /[a-z]/.test(collapsed)
  const formatted = isAllUpper || isAllLower ? titleCaseBridgePhrase(collapsed) : collapsed
  if (BRIDGE_CNAM_GARBAGE.has(formatted.toUpperCase())) return null
  return formatted.slice(0, 80)
}

function formatBridgeLast4Spoken(phone: string | null | undefined): string | null {
  const e164 = cleanUsTenPhone(String(phone || ""))
  if (!e164) return null
  return e164.slice(-4).split("").join("-")
}

async function upsertBridgeCallerIdCache(params: {
  phoneDigits10: string
  phoneE164: string
  rawCnam: string | null
  displayName: string | null
  callerType: string | null
  source: "twilio_cnam" | "twilio_lookup"
}): Promise<void> {
  const now = Date.now()
  await restFetch(`${SUPABASE_URL}/rest/v1/phone_caller_id_cache?on_conflict=phone_digits`, {
    method: "POST",
    headers: dbHeaders({ Prefer: "resolution=merge-duplicates" }),
    body: JSON.stringify({
      phone_digits: params.phoneDigits10,
      phone_e164: params.phoneE164,
      raw_cnam: params.rawCnam,
      display_name: params.displayName,
      caller_type: params.callerType,
      source: params.source,
      looked_up_at: new Date(now).toISOString(),
      expires_at: new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString()
    })
  }).catch(() => null)
}

async function lookupBridgeTwilioCnamV2(
  phoneE164: string,
  secrets: BridgeSecrets | null,
  timeoutMs = 700
): Promise<{ rawCnam: string | null; callerType: string | null } | null> {
  if (!secrets?.twilioAccountSid || !secrets?.twilioAuthToken) return null
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), Math.max(250, timeoutMs))
  try {
    const authBasic = btoa(`${secrets.twilioAccountSid}:${secrets.twilioAuthToken}`)
    const res = await fetch(
      `https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(phoneE164)}?Fields=caller_name`,
      { headers: { Authorization: `Basic ${authBasic}` }, signal: ctrl.signal }
    )
    if (!res.ok) return null
    const data = await res.json().catch(() => null)
    const cn = data?.caller_name
    if (!cn || typeof cn !== "object") return null
    return {
      rawCnam: typeof cn.caller_name === "string" && cn.caller_name.trim() ? cn.caller_name.trim() : null,
      callerType: typeof cn.caller_type === "string" && cn.caller_type.trim() ? cn.caller_type.trim() : null
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function resolveBridgeCallerIdentity(params: {
  phone: string
  rawTwilioCallerName?: string
  secrets?: BridgeSecrets | null
  allowTwilioLookup?: boolean
  blockedTenDigits?: Set<string>
}): Promise<BridgeCallerIdentity> {
  const e164 = cleanUsTenPhone(params.phone)
  const ten = e164 ? e164.slice(2) : null
  if (!e164 || !ten || (params.blockedTenDigits && params.blockedTenDigits.has(ten))) {
    return {
      phoneDigits10: null,
      phoneE164: null,
      last4: null,
      last4Spoken: null,
      displayName: null,
      rawCnam: null,
      source: null,
      callerType: "customer",
      highConfidenceName: false
    }
  }

  const last4 = ten.slice(-4)
  const last4Spoken = last4.split("").join("-")
  const rawWebhookCnam = String(params.rawTwilioCallerName || "").trim() || null
  const cleanedWebhookCnam = rawWebhookCnam ? cleanBridgeCnam(rawWebhookCnam) : null

  if (rawWebhookCnam) {
    void upsertBridgeCallerIdCache({
      phoneDigits10: ten,
      phoneE164: e164,
      rawCnam: rawWebhookCnam,
      displayName: cleanedWebhookCnam,
      callerType: null,
      source: "twilio_cnam"
    })
  }

  // Nivel 1: Directorio interno Tacos Gavilan + historial recurrente + caché CNAM (1 solo RPC < 15 ms)
  let dirRow: any = null
  try {
    const rpcRes = await restFetch(`${SUPABASE_URL}/rest/v1/rpc/resolve_phone_caller_directory`, {
      method: "POST",
      headers: dbHeaders(),
      body: JSON.stringify({ p_digits10: ten })
    })
    if (rpcRes.ok) {
      const arr = await rpcRes.json().catch(() => null)
      if (Array.isArray(arr) && arr.length > 0) dirRow = arr[0]
    }
  } catch {
    dirRow = null
  }

  if (dirRow && typeof dirRow.display_name === "string" && dirRow.display_name.trim().length >= 2) {
    const src = String(dirRow.source || "returning_caller")
    return {
      phoneDigits10: ten,
      phoneE164: e164,
      last4,
      last4Spoken,
      displayName: dirRow.display_name.trim(),
      rawCnam: rawWebhookCnam,
      source: src,
      callerType: String(dirRow.caller_type || "customer"),
      highConfidenceName: ["employee", "store", "vendor", "loyalty", "returning_caller"].includes(src)
    }
  }

  // Nivel 2: Twilio Webhook CallerName
  if (cleanedWebhookCnam) {
    return {
      phoneDigits10: ten,
      phoneE164: e164,
      last4,
      last4Spoken,
      displayName: cleanedWebhookCnam,
      rawCnam: rawWebhookCnam,
      source: "twilio_cnam",
      callerType: "customer",
      highConfidenceName: false
    }
  }

  // Nivel 3: Twilio Lookup v2 fallback (solo cuando no hay caché negativa activa)
  if (params.allowTwilioLookup && !rawWebhookCnam && params.secrets) {
    const existingCache = await pgSelect(
      `phone_caller_id_cache?phone_digits=eq.${encodeURIComponent(ten)}&expires_at=gt.${encodeURIComponent(new Date().toISOString())}&select=phone_digits&limit=1`
    )
    if (existingCache.length === 0) {
      const looked = await lookupBridgeTwilioCnamV2(e164, params.secrets, 750)
      if (looked) {
        const cleanedLookup = cleanBridgeCnam(looked.rawCnam, looked.callerType)
        await upsertBridgeCallerIdCache({
          phoneDigits10: ten,
          phoneE164: e164,
          rawCnam: looked.rawCnam,
          displayName: cleanedLookup,
          callerType: looked.callerType,
          source: "twilio_lookup"
        })
        if (cleanedLookup) {
          return {
            phoneDigits10: ten,
            phoneE164: e164,
            last4,
            last4Spoken,
            displayName: cleanedLookup,
            rawCnam: looked.rawCnam,
            source: "twilio_lookup",
            callerType: String(looked.callerType || "").toUpperCase() === "BUSINESS" ? "vendor" : "customer",
            highConfidenceName: false
          }
        }
      }
    }
  }

  return {
    phoneDigits10: ten,
    phoneE164: e164,
    last4,
    last4Spoken,
    displayName: null,
    rawCnam: rawWebhookCnam,
    source: null,
    callerType: "customer",
    highConfidenceName: false
  }
}

function isBridgeTrivialAckOrFarewell(text: string): boolean {
  const norm = normalizeSearch(String(text || "").replace(/['’`]+/g, ""))
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!norm || norm.length <= 2) return true
  if (
    /^(ok|okay|okey|si|yes|yeah|yep|yup|no|nope|nah|gracias|muchas gracias|muchisimas gracias|thank you|thanks|thanks a lot|thank you so much|perfecto|perfect|excelente|entendido|claro|listo|esta bien|all good|sounds good|got it|alright|all right|bye|goodbye|good bye|adios|hasta luego|nos vemos|que tenga buen dia|que tengas buen dia|have a good day|have a good night|have a great day|buenas noches|buenos dias|buenas tardes|hola|hello|hi|hey|eso es todo|eso seria todo|seria todo|es todo|nada mas|eso seria todo gracias|seria todo gracias|no eso seria todo|no seria todo|no gracias eso seria todo|no nada mas|nada mas gracias|ningun detalle adicional|sin detalles adicionales|thats all|that is all|thats it|thats about it|that is about it|thatll be it|that will be it|nothing else|im good|i am good|you as well|you too|likewise|igualmente|can i hang up|so do i hang up|do i hang up|ya puedo colgar|take care bye|no gracias|no thank you|no thanks|ok gracias|okay gracias|ok thanks|okay thanks|okay thank you|ok thank you|si gracias|yes thank you|yes thanks|no eso es todo|no thats all|no nothing else|alright bye|okay bye|ok bye|gracias adios|thanks bye|thank you bye|bye bye)$/.test(
      norm
    )
  ) {
    return true
  }
  const words = norm.split(" ").filter(Boolean)
  const fillers = new Set([
    "ok", "okay", "okey", "si", "yes", "yeah", "yep", "yup", "no", "nope", "nah",
    "gracias", "muchas", "muchisimas", "thank", "thanks", "you", "so", "much",
    "bye", "goodbye", "adios", "hasta", "luego", "eso", "es", "seria", "serian",
    "todo", "nada", "mas", "that", "thats", "thatll", "will", "be", "it", "about",
    "is", "all", "nothing", "else", "as", "well", "too", "likewise", "igualmente",
    "take", "care", "can", "i", "do", "hang", "up", "ya", "puedo", "colgar",
    "perfect", "perfecto", "good", "great", "alright", "right", "fine", "awesome",
    "cool", "bien", "listo", "claro", "entendido", "vale", "sale", "hola", "hello",
    "hi", "hey", "uh", "um", "ah", "ningun", "ninguna", "detalle", "detalles",
    "adicional", "adicionales"
  ])
  return words.length <= 7 && words.every((w) => fillers.has(w))
}

function extractBridgePostCallbackUserTurns(entries: TranscriptEntry[]): string[] {
  let lastCbIdx = -1
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (
      e.role === "tool" &&
      e.toolName === "create_manager_callback" &&
      (e.text.includes('"success":true') || e.text.includes('"success": true'))
    ) {
      lastCbIdx = i
    }
  }
  // v38: Si el recado nació por [AUTO-RESCATE EN VIVO] (sin tool entry), anclar en el primer turno asistente que prometió alerta
  if (lastCbIdx < 0) {
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]
      if (e.role === "assistant" && isUnbackedAlertPromiseTurn(String(e.text || ""))) {
        lastCbIdx = i
        break
      }
    }
  }
  if (lastCbIdx < 0) return []
  const extras: string[] = []
  for (let i = lastCbIdx + 1; i < entries.length; i++) {
    const e = entries[i]
    if (e.role !== "user") continue
    const txt = String(e.text || "").replace(/\s+/g, " ").trim()
    if (!txt || isBridgeTrivialAckOrFarewell(txt)) continue
    if (txt.replace(/[^A-Za-zÀ-ÿ0-9]/g, "").length < 3) continue
    extras.push(txt)
  }
  return extras
}

const BRIDGE_INTENT_SUMMARY_ES: Record<string, string> = {
  hours_location: "Horario / Ubicación",
  menu_prices: "Menú / Precios",
  breakfast_hours: "Desayunos",
  payment_ebt: "Pago / EBT",
  catering_platter: "Charolas Fiesta Platter",
  delivery_issue: "Orden Delivery",
  condiments_note: "Nota de Empaque",
  complaint_missing_item: "Reclamo de Orden",
  missing_or_wrong_item: "Reclamo de Orden",
  wrong_store_order: "Sucursal Equivocada",
  lost_item: "Objeto Olvidado",
  employee_callout: "Aviso de Empleado",
  vendor_arrival: "Proveedor",
  billing_refund: "Cobro / Reembolso",
  manager_callback: "Recado al Gerente",
  unanswered_inquiry: "Consulta Pendiente"
}

function buildBridgeMeaningfulSummary(params: {
  transcript: TranscriptEntry[]
  callbackSummary?: string | null
  callbackCallerName?: string | null
  callbackTicket?: string | null
  deliveryNoteSummary?: string | null
  primaryIntent?: string | null
  unansweredQuestion?: string | null
}): string {
  const entries = params.transcript
  const userTurns = entries.filter((t) => t.role === "user" && String(t.text || "").trim().length > 0)
  if (userTurns.length === 0) {
    return "Llamada finalizada durante el saludo inicial (Kore 3.8 Live)."
  }

  const cbSummary = redactBridgeProfanity(String(params.callbackSummary || "").replace(/\s+/g, " ").trim())
  if (cbSummary) {
    const who = String(params.callbackCallerName || "").trim()
    const tk = String(params.callbackTicket || "").trim()
    const prefix = who ? `Recado (${who}): ` : "Recado al gerente: "
    const suffix = tk && !cbSummary.toLowerCase().includes(tk.toLowerCase()) ? ` [${tk}]` : ""
    return `${prefix}${cbSummary}${suffix}`.slice(0, 320)
  }

  const deliveryNote = String(params.deliveryNoteSummary || "").replace(/\s+/g, " ").trim()
  if (deliveryNote) {
    return truncateWordSafe(deliveryNote, 320)
  }

  const unanswered = String(params.unansweredQuestion || "").replace(/\s+/g, " ").trim()
  if (unanswered) {
    return truncateWordSafe(`Consulta pendiente: ${unanswered}`, 320)
  }

  const substantive: Array<{ idx: number; text: string }> = []
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (e.role !== "user") continue
    const txt = String(e.text || "").replace(/\s+/g, " ").trim()
    if (!txt || isBridgeTrivialAckOrFarewell(txt)) continue
    if (/^[\d\s.]{1,12}$/.test(normalizeSearch(txt))) continue
    substantive.push({ idx: i, text: txt })
  }

  const intentKey = String(params.primaryIntent || "").trim().toLowerCase()
  const intentPrefix = BRIDGE_INTENT_SUMMARY_ES[intentKey] ? `${BRIDGE_INTENT_SUMMARY_ES[intentKey]}: ` : ""

  if (substantive.length === 0) {
    const firstU = userTurns[0].text.replace(/\s+/g, " ").trim()
    const assistantTurns = entries.filter((t) => t.role === "assistant" && String(t.text || "").trim().length > 0)
    const lastA = assistantTurns[assistantTurns.length - 1]?.text?.replace(/\s+/g, " ").trim() || ""
    return `${intentPrefix}${firstU.slice(0, 120)}${lastA ? ` -> ${lastA.slice(0, 140)}` : ""}`.slice(0, 320)
  }

  const primary = substantive[0]
  let topic = primary.text
  if (substantive.length > 1 && topic.length < 90) {
    const extras: string[] = []
    for (const s of substantive.slice(1)) {
      if (s.text.length < 4 || topic.toLowerCase().includes(s.text.toLowerCase())) continue
      extras.push(s.text)
      if (extras.length >= 2) break
    }
    if (extras.length > 0) topic = `${topic} / ${extras.join(" / ")}`
  }

  // Preferir la última respuesta sustantiva del asistente (evita quedarse con una aclaración intermedia del Turno 1)
  let matchedReply = ""
  const assistantTurnsAll = entries
    .filter((e) => e.role === "assistant" && String(e.text || "").trim().length > 0)
    .map((e) => String(e.text).replace(/\s+/g, " ").trim())
  const postGreetingReplies = assistantTurnsAll.slice(1)
  for (let k = postGreetingReplies.length - 1; k >= 0; k--) {
    const candidate = postGreetingReplies[k]
    if (
      candidate.length >= 18 &&
      !/^(?:de\s+nada|con\s+gusto|perfecto|claro|gracias\s+por\s+llamar|thank\s+you\s+for\s+calling|you'?re\s+welcome|have\s+a\s+wonderful\s+day)/i.test(
        normalizeSearch(candidate)
      )
    ) {
      matchedReply = candidate
      break
    }
  }
  if (!matchedReply) {
    for (let j = primary.idx + 1; j < entries.length; j++) {
      if (entries[j].role === "assistant" && String(entries[j].text || "").trim()) {
        matchedReply = String(entries[j].text).replace(/\s+/g, " ").trim()
        break
      }
      if (entries[j].role === "user") break
    }
  }

  return truncateWordSafe(
    `${intentPrefix}${truncateWordSafe(topic, 145)}${matchedReply ? ` -> ${truncateWordSafe(matchedReply, 150)}` : ""}`,
    320
  )
}

const BRIDGE_ORDER_ITEM_NOUN_RE =
  /\b(tacos?|burritos?|mulitas?|quesadillas?|tortas?|sopes?|nachos?|platos?|plates?|combos?|flan(?:es)?|cheesecakes?|aguas?|horchatas?|jamaicas?|pinas?|tamarindos?|sodas?|cocas?|cokes?|sprites?|fantas?|cafes?|coffees?|champurrados?|arroz|rice|frijol(?:es)?|beans?|carnes?|meats?|asadas?|pastor(?:es)?|pollos?|chicken|cabezas?|lenguas?|buches?|chorizos?|carnitas|huevos?|eggs?|desayunos?|breakfast|tortillas?|salsas?|guacamole|guac|crema|queso|cheese|cebolla|onion|cilantro|limon(?:es)?|limes?|chiles?|jalapenos?|chips|bebidas?|drinks?|platters?|charolas?|trays?|postres?|desserts?|bolsas?|bags?|utensilios|servilletas|napkins|cupon|gift\s*card)\b/i

const BRIDGE_CONCRETE_DEFECT_RE =
  /\b(crud[oa]s?|raw|fri[oa]s?|cold|quemad[oa]s?|burnt|echad[oa]\s+a\s+perder|spoiled|pelo|cabello|hair|plastico|plastic|doble\s+cobro|charged\s+twice|overcharged|cobro\s+de\s+mas|cobro\s+extra|me\s+cobraron|mal\s+estado|acido|rancio|caducado|enferm|food\s+poison|equivocad[oa]\s+de\s+carne|wrong\s+meat|sin\s+queso|no\s+cheese|con\s+queso|sin\s+cebolla|no\s+onion|sin\s+cilantro|no\s+cilantro|en\s+vez\s+de|instead\s+of|me\s+dieron\s+otra\s+orden|someone\s+else'?s\s+order)\b/i

const BRIDGE_REFUSE_DETAIL_RE =
  /\b(no\s+quiero\s+decir|solo\s+quiero\s+hablar\s+con\s+el\s+gerente|prefiero\s+decirle\s+al\s+gerente|just\s+(?:want\s+to\s+)?(?:speak|talk)\s+to\s+(?:the\s+)?manager|tell\s+(?:the\s+)?manager\s+directly|prefer\s+to\s+tell\s+(?:the\s+)?manager)\b/i

function hasBridgeSpecificOrderIssueDetails(summary: string, userContext: string): boolean {
  const combined = normalizeSearch(`${summary || ""} ${userContext || ""}`)
  if (!combined) return false
  if (BRIDGE_ORDER_ITEM_NOUN_RE.test(combined)) return true
  if (BRIDGE_CONCRETE_DEFECT_RE.test(combined)) return true
  if (BRIDGE_REFUSE_DETAIL_RE.test(combined)) return true
  return false
}

function isBridgeFoundItemOrCancelResolution(summary: string, userText: string): boolean {
  const combined = normalizeSearch(`${summary || ""} ${userText || ""}`)
  if (!combined) return false
  return /\b(ya\s+encontre|ya\s+lo\s+encontre|ya\s+la\s+encontre|lo\s+encontre|la\s+encontre|encontro\s+su|encontro\s+la|encontro\s+el|found\s+my|i\s+found\s+it|found\s+the|found\s+my\s+food|found\s+my\s+plate|found\s+my\s+order|here\s+in\s+my\s+car|aqui\s+en\s+mi\s+carro|esta\s+en\s+mi\s+carro|never\s*mind\s+i\s+found|cancel\s+(?:the\s+)?(?:callback|alert|request)|cancelar\s+(?:el\s+)?(?:recado|alerta)|ya\s+no\s+hace\s+falta|ya\s+no\s+necesito\s+(?:que\s+me\s+llamen|el\s+recado)|everything\s+is\s+here|esta\s+todo\s+completo)\b/i.test(
    combined
  )
}

function detectBridgeExplicitEnglishRequest(text: string): boolean {
  const norm = normalizeSearch(text)
  if (!norm) return false
  return /\b(english|speak\s+english|in\s+english|english\s+please|don\s*t\s+speak\s+spanish|do\s+not\s+speak\s+spanish|no\s+hablo\s+espanol|no\s+spanish)\b/i.test(
    norm
  )
}

function detectBridgeExplicitSpanishRequest(text: string): boolean {
  const norm = normalizeSearch(text)
  if (!norm) return false
  if (
    /^(?:no[,\.\s]+)?(?:en\s+)?espanol(?:\s+por\s+favor)?$/i.test(norm) ||
    /^(?:no[,\.\s]+)?habl(?:o|ame|a|as)?\s+espanol\b/i.test(norm)
  ) {
    return true
  }
  return /\b(en\s+espanol|habla\s+espanol|hablas\s+espanol|speak\s+spanish|in\s+spanish|spanish\s+please|prefiero\s+espanol|mejor\s+(?:en\s+)?espanol|cambia\s+a\s+espanol|regresa\s+a\s+espanol|solo\s+espanol)\b/i.test(
    norm
  )
}

const BRIDGE_SPANISH_ANCHOR_WORDS = new Set([
  "que", "para", "como", "donde", "cuando", "quiero", "queria", "tienen", "tienes", "puedo",
  "pueden", "buenos", "buenas", "dias", "tardes", "noches", "disculpa", "disculpe", "por", "favor",
  "cuanto", "cuanta", "cuesta", "cuestan", "orden", "recibo", "falta", "falto", "faltaron",
  "sucursal", "tienda", "gerente", "horario", "horarios", "abierto", "abiertos", "cerrado", "cerrados",
  "gracias", "hola", "ayuda", "necesito", "preguntar", "saber", "venden", "charola", "charolas",
  "personas", "estoy", "esta", "estan", "ustedes", "llamo", "llamando", "hablar", "alguien",
  "llegas", "aceptan", "tarjeta", "efectivo", "hora", "cierran", "abren", "hoy", "manana", "ayer",
  "pero", "porque", "tengo", "hacer", "pedido", "numero", "llamar", "hablo", "espanol",
  "lugar", "regresar", "representante", "comida", "problema", "equivocada", "incompleta",
  "recoger", "entregar", "llame", "servicio", "podria", "quisiera", "aqui", "buen", "tarde", "noche", "dia"
])

const BRIDGE_ENGLISH_ANCHOR_WORDS = new Set([
  "what", "where", "when", "how", "much", "are", "you", "guys", "open", "close", "closed",
  "hours", "today", "tonight", "tomorrow", "order", "ordered", "missing", "wrong", "didnt",
  "give", "gave", "food", "party", "tray", "trays", "platter", "platters", "catering",
  "people", "guests", "delivery", "pickup", "drive", "thru", "through", "can", "could",
  "would", "wondering", "please", "need", "want", "looking", "asking", "calling", "about",
  "with", "from", "this", "that", "there", "here", "they", "them", "my", "our", "your",
  "store", "location", "manager", "number", "phone", "receipt", "ticket", "refund", "charge",
  "charged", "breakfast", "menu", "price", "prices", "come", "comes", "include", "includes",
  "still", "right", "now", "check", "checking", "help", "just", "went", "bought", "got",
  "forgot", "left", "bag", "plate", "meat", "drinks", "gallons", "dozen", "speak", "someone",
  "placed", "actually", "double", "business", "hello", "hi"
])

function detectBridgeClearEnglishTurn(text: string): boolean {
  const norm = normalizeSearch(text)
  if (!norm || norm.length < 6) return false
  if (detectBridgeExplicitEnglishRequest(norm)) return true
  const words = norm.split(" ").filter(Boolean)
  if (words.length < 3) return false
  let esHits = 0
  let enHits = 0
  const seenEn = new Set<string>()
  for (const w of words) {
    if (BRIDGE_SPANISH_ANCHOR_WORDS.has(w)) esHits++
    if (BRIDGE_ENGLISH_ANCHOR_WORDS.has(w) && !seenEn.has(w)) {
      seenEn.add(w)
      enHits++
    }
  }
  return esHits === 0 && enHits >= 3
}

function detectBridgeClearSpanishTurn(text: string): boolean {
  const norm = normalizeSearch(text)
  if (!norm || norm.length < 6) return false
  if (detectBridgeExplicitSpanishRequest(norm)) return true
  const words = norm.split(" ").filter(Boolean)
  if (words.length < 3) return false
  let esHits = 0
  let enHits = 0
  const seenEs = new Set<string>()
  for (const w of words) {
    if (BRIDGE_ENGLISH_ANCHOR_WORDS.has(w)) enHits++
    if (BRIDGE_SPANISH_ANCHOR_WORDS.has(w) && !seenEs.has(w)) {
      seenEs.add(w)
      esHits++
    }
  }
  return enHits === 0 && (esHits >= 3 || (esHits >= 2 && words.length >= 4))
}

const BRIDGE_INTAKE_GATING_QUESTION_RE =
  /\b(?:may\s+i\s+have\s+your\s+name|can\s+i\s+(?:get|have)\s+your\s+name|what\s+is\s+your\s+name|whats\s+your\s+name|me\s+(?:compartes|das|dices|indicas|regalas)\s+tu\s+nombre|cual\s+es\s+tu\s+nombre|tu\s+nombre\s+(?:completo|real|y\s+me\s+confirmas)|confirm(?:ar|as)?\s+(?:si\s+)?(?:te\s+podemos|podemos|este\s+mismo\s+numero|el\s+numero)|best\s+(?:one|number)\s+to\s+reach|number\s+ending\s+in|numero\s+terminado\s+en|10[\s-]digit\s+(?:phone|number)|10\s+digitos|numero\s+de\s+(?:ticket|orden|recibo)|(?:ticket|receipt|order)\s+(?:number|code)|codigo\s+de\s+(?:la\s+|tu\s+)?orden|4[\s-]character\s+(?:order\s+)?code|que\s+(?:platillo|articulo)\s+falto|what\s+(?:item\s+)?was\s+missing|what\s+went\s+wrong|what\s+you\s+need\s+assistance\s+with|share\s+briefly\s+what|briefly\s+(?:share|tell\s+me)\s+what|what\s+can\s+i\s+help\s+you\s+with|which\s+(?:location|store|branch)|en\s+que\s+sucursal|fecha\s+de\s+compra|purchase\s+date|would\s+you\s+like\s+me\s+to\s+(?:send|log|register|alert)|do\s+you\s+want\s+me\s+to\s+(?:send|log|alert)|(?:te\s+gustaria|quieres|deseas)\s+que\s+(?:envie|mande|registre|deje))\b/i

const BRIDGE_ALERT_PROMISE_EN_RE =
  /\b(?:(?:i\s*'\s*ve|ive|i\s+have|i\s+just|we\s*'\s*ve|weve|we\s+have)\s+(?:already\s+|successfully\s+)?(?:sent|logged|registered|submitted|created|notified|alerted|left|placed)|(?:i\s*'\s*m|im|i\s+am|we\s*'\s*re|were|we\s+are)\s+(?:now\s+|currently\s+)?(?:sending|logging|registering|submitting|creating|alerting|notifying)|(?:i\s*'\s*ll|ill|i\s+will|we\s*'\s*ll|well|we\s+will)\s+(?:immediately\s+|right\s+away\s+)?(?:send|log|register|submit|create|alert|notify))\s+(?:(?:a|an|the|your|our|this|that)\s+)?(?:(?:urgent|high[\s-]priority|immediate|vip)\s+)?(?:priority\s+(?:alert|update|note|message)|alert|update|manager\s+alert|callback(?:\s+request)?|message|report|packing\s+note|note|request|both\s+locations|manager(?:\s+on\s+duty)?|kitchen|packing\s+(?:team|tablet|station|cashier))|\b(?:the\s+|your\s+)?(?:note|alert|update|callback|report)\s+has\s+(?:already\s+|successfully\s+)?been\s+(?:sent|logged|submitted|registered)\b|\b(?:alerting|notified|notifying)\s+(?:the\s+|our\s+)?(?:manager(?:\s+on\s+duty)?|kitchen|packing\s+(?:team|station|cashier))\b|\b(?:(?:the|our)\s+)?(?:manager(?:\s+on\s+duty)?|kitchen|packing\s+(?:team|station|cashier|tablet)|cashier)\s+(?:has\s+(?:already\s+)?received|already\s+has|now\s+has|will\s+receive)\s+(?:(?:a|an|the|your|this|that)\s+)?(?:(?:urgent|priority)\s+)?(?:alert|update|message|callback|report|note)\b|\bflashing\s+on\s+(?:the\s+)?(?:kitchen|packing|manager)?\s*(?:tablet|screen)\b|\b(?:manager(?:\s+on\s+duty)?|they)\s+will\s+(?:reach\s+out|call\s+you(?:\s+back)?|contact\s+you)\b/i

const BRIDGE_ALERT_PROMISE_ES_RE =
  /\b(?:(?:ya\s+|acabo\s+de\s+|he\s+|ahora\s+mismo\s+|en\s+este\s+momento\s+)?(?:envi(?:e|o|are|ado)|mand(?:e|o|are|ado)|registr(?:e|o|are|ado)|dej(?:e|o|are|ado)|cre(?:e|o|are|ado))|(?:estoy|vamos\s+a|voy\s+a|te\s+ayudare\s+a|le\s+ayudare\s+a)\s+(?:enviando|enviar|mandando|mandar|registrando|registrar|dejando|dejar))\s+(?:(?:la|una|un|el|tu|su)\s+)?(?:alerta(?:\s+prioritaria|\s+urgente|\s+doble)?|recado(?:\s+prioritario|\s+vip)?|reporte|solicitud|nota(?:\s+(?:de\s+empaque|a\s+cocina|al\s+gerente|para\s+(?:agregar|incluir|poner|quitar|modificar|empaque|cocina)))?)\b|\b(?:ya\s+|he\s+|en\s+este\s+momento\s+)?(?:notifiqu(?:e|emos)|notifico|notificare|notificando)(?:\s+(?:ahora\s+mismo|de\s+inmediato|en\s+este\s+momento))?\s+(?:al|a\s+la)\s+(?:gerente|cocina|cajera|empaque)|\bhe\s+notificado\s+al\s+gerente|\bparpade(?:a|ando)\s+en\s+la\s+tableta|\bqued[oó]\s+registrad[oa]\s+(?:tu\s+|su\s+|la\s+|el\s+)?(?:alerta|recado|reporte|solicitud|nota)|\b(?:(?:el|la)\s+(?:gerente(?:\s+y\s+(?:la\s+)?cocina)?(?:\s+en\s+turno)?|cajera(?:\s+de\s+empaque)?|estacion\s+de\s+empaque|cocina|tableta)|el\s+(?:equipo|area)\s+de\s+empaque|empaque)\s+(?:ya\s+(?:tiene|recibio)|recibira|recibiran)\s+(?:(?:la|una|tu|su)\s+)?(?:alerta|recado|reporte|nota|aviso)|\b(?:(?:el|la)\s+gerente(?:\s+en\s+turno)?\s+)?(?:se\s+comunicara(?:n)?(?:\s+contigo|\s+con\s+usted)?|te\s+(?:llamara(?:n)?|contactara(?:n)?)|le\s+(?:llamara(?:n)?|contactara(?:n)?))\s+(?:en\s+cuanto|lo\s+antes|a\s+la\s+brevedad|hoy)\b|\bya\s+recibi\s+(?:tus|sus)\s+datos\b|\bpara\s+que\s+(?:el\s+gerente\s+)?se\s+comunique(?:n)?\s+con\s+(?:usted|ustedes|ti)\s+(?:a\s+la\s+brevedad|lo\s+antes|en\s+cuanto)\b/i

function isUnbackedAlertPromiseTurn(rawAssistantText: string): boolean {
  const clean = sanitizeBridgeAssistantTranscriptText(rawAssistantText)
  if (!clean || clean.length < 12) return false
  const normAll = normalizeSearch(clean)
  if (
    /\b(?:no|nunca|jamas|imposible|not|never|cannot|can\s*t|don\s*t|do\s+not)\s+(?:te\s+|le\s+|se\s+|puedo\s+|podemos\s+)?(?:envie|enviar|envio|mande|mandar|registre|registrar|notifique|notificar|send|sent|sending|log|register|alert)\b[^.!?]{0,45}\b(?:alerta|recado|nota|gerente|cocina|empaque|manager|kitchen|packing|alert|note)\b/i.test(
      normAll
    )
  ) {
    return false
  }

  // v39/v42: Evaluar por oración declarativa para que una pregunta de confirmación en la oración 1
  // NO oculte un envío YA afirmado ("Ya envié la nota..."), PERO si el turno pide datos ("Pásame el nombre, código y carnes..."),
  // una oferta en futuro ("Con gusto enviaré la nota a cocina...") NO se confunde con un envío completado.
  const sentences = clean
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const BRIDGE_IMPERATIVE_OR_INTERROGATIVE_INTAKE_RE =
    /\b(?:pasame|dame|dime|comparteme|indicame|regalame|enviame|proporcioname|me\s+(?:compartes|das|dices|indicas|regalas|podrias\s+(?:compartir|dar|decir|indicar))|may\s+i\s+have|can\s+i\s+(?:get|have)|could\s+you\s+(?:share|give|provide|tell|confirm)|give\s+me|share\s+(?:the|your)|tell\s+me)\b[^.!?]{0,80}\b(?:nombre|name|codigo|code|numero|number|platillo|carne|carnes|meats?|condiment|detalle|details?|motivo|reason|telefono|phone)\b/i
  const hasIntakeRequestInTurn = sentences.some((s) => {
    const ns = normalizeSearch(s)
    return (/[?¿]/.test(s) && BRIDGE_INTAKE_GATING_QUESTION_RE.test(ns)) || BRIDGE_IMPERATIVE_OR_INTERROGATIVE_INTAKE_RE.test(ns)
  })
  const BRIDGE_COMPLETED_OR_PRESENT_CLAIM_RE =
    /\b(?:ya\s+(?:le\s+|te\s+)?(?:envie|mande|registre|deje|notifique|tiene|recibio|recibi)|acabo\s+de\s+(?:enviar|mandar|registrar|notificar)|he\s+(?:enviado|mandado|registrado|notificado)|quedo\s+registrad[oa]|parpade(?:a|ando)\s+en\s+la\s+tableta|(?:la\s+cajera|empaque|cocina|el\s+gerente|la\s+gerente)[^.!?]{0,30}\bya\s+(?:tiene|recibio)|i\s*(?:'|\s*)?ve\s+(?:already\s+|just\s+|successfully\s+)?(?:sent|logged|registered|submitted|notified|alerted)|i\s+(?:just\s+|already\s+|successfully\s+)?(?:sent|logged|registered|submitted|notified|alerted)|i\s*(?:'|\s*)?m\s+(?:now\s+)?sending\s+(?:the|your|a)\s+(?:note|alert)|(?:already\s+has|has\s+(?:already\s+|successfully\s+)?been\s+(?:sent|logged|registered|submitted)|flashing\s+on))\b/i

  const declarativeCandidates = sentences.filter((s) => !/[?¿]/.test(s))
  if (declarativeCandidates.length === 0) return false

  for (const rawClause of declarativeCandidates) {
    const stripped = rawClause
      .replace(/(?:^|[.!;]\s*)(?:to|in\s+order\s+to)\s+(?:send|log|register|create|submit)\s+[^,?.!]+[,\s]*/gi, " ")
      .replace(/(?:^|[.!;]\s*)para\s+(?:poder\s+)?(?:enviar|mandar|registrar|dejar|crear)\s+[^,?.!]+[,\s]*/gi, " ")
      .replace(/\b(?:would\s+you\s+like|do\s+you\s+want)\s+me\s+to\s+(?:send|log|register|alert)[^?.!]*[?.!]?/gi, " ")
      .replace(/\b(?:te\s+gustar[ií]a|quieres|deseas)\s+que\s+(?:env[ií]e|mande|registre|deje)[^?.!]*[?.!]?/gi, " ")
      .replace(/\b(?:i\s+can|we\s+can|i\s+could)\s+(?:certainly\s+|also\s+)?(?:send|log|register|create|alert)\b[^?.!]*[?.!]?/gi, " ")
      .replace(/\b(?:puedo|podemos|podr[ií]a)\s+(?:tambien\s+|también\s+)?(?:enviar|mandar|registrar|dejar)\b[^?.!]*[?.!]?/gi, " ")
      .replace(/\bif\s+you(?:\s+would|'d)?\s+(?:like|want|share|give|confirm)\b[^.?!]*/gi, " ")
      .replace(/\bsi\s+(?:gustas|deseas|quieres|me\s+compartes|me\s+confirmas|me\s+das)\b[^.?!]*/gi, " ")
      .trim()
    if (!stripped) continue
    const normClause = normalizeSearch(stripped)
    if (BRIDGE_IMPERATIVE_OR_INTERROGATIVE_INTAKE_RE.test(normClause)) {
      continue
    }
    if (BRIDGE_INTAKE_GATING_QUESTION_RE.test(normClause) && /\b(?:please|por\s+favor|necesito|i\s+need|podrias|could\s+you)\b/i.test(normClause)) {
      continue
    }
    if (hasIntakeRequestInTurn && !BRIDGE_COMPLETED_OR_PRESENT_CLAIM_RE.test(normClause)) {
      continue
    }
    if (
      BRIDGE_ALERT_PROMISE_EN_RE.test(stripped) ||
      BRIDGE_ALERT_PROMISE_EN_RE.test(normClause) ||
      BRIDGE_ALERT_PROMISE_ES_RE.test(normClause)
    ) {
      return true
    }
  }
  return false
}

function isImmediateSafetyOrHealthEmergency(rawText: string): {
  isEmergency: boolean
  category: "safety_emergency" | "food_safety" | null
} {
  const norm = normalizeSearch(rawText)
  if (!norm || norm.length < 5) return { isEmergency: false, category: null }

  // v44: Limpiar expresiones benignas de cocina/modismos antes de evaluar armas o amenazas físicas
  const safetyNorm = norm
    .replace(/\bpistolas?\s+(?:de|para)\s+(?:la\s+|el\s+)?(?:mayonesa|aguacate|crema|agua|lavaplatos|salsa|pintura|temperatura|calor)\b/gi, " ")
    .replace(/\b(?:plastic\s+knife|cuchillo\s+de\s+plastico|utensil\w*|cubierto\w*)\b/gi, " ")
    .replace(/\bshoot\s+(?:me|us|over)?\s*(?:an?\s+)?(?:email|text|message|call|link|quick)\b/gi, " ")
    .replace(/\bkill(?:ing)?\s+(?:time|it|the\s+(?:order|call))\b/gi, " ")
    .replace(/\b(?:the\s+)?bomb\s+(?:food|tacos?|burritos?|salsa|flavor|place)\b/gi, " ")
    .replace(/\b(?:are|is|was|so)\s+(?:the\s+)?bomb\b/gi, " ")
    .replace(/\bbomba\s+de\s+(?:agua|grasa)\b/gi, " ")
    .replace(/\bfierro\s+(?:viejo|del\s+bano|de\s+la\s+puerta|de\s+la\s+plancha)\b/gi, " ")

  const hasWeaponOrThreat =
    /\b(?:(?:9|nine|nueve)\s*(?:mm|milimetros?|millimeters?|milli\s*meters?)|(?:22|38|40|45|380|357)\s*cal(?:iber)?|calibre\s*(?:9|22|38|40|45|380|357|9mm)|glock|beretta|sig\s*sauer|smith\s*(?:and|&)\s*wesson|ruger|colt|handgun|firearm|arma\s+de\s+fuego|revolver|pistol|pistola|rifle|ar\s*-?\s*15|ak\s*-?\s*47|shotgun|escopeta|fusil|submachine|uzi|cuete|cuerno\s+de\s+chivo|fierro|balas|bullets?|ammo|municion\w*|machete|punal|switchblade|bomb\s+threat|amenaza\s+de\s+bomba|amenaza\s+con\s+(?:portar\s+)?(?:un\s+)?arma)\b/i.test(
      safetyNorm
    ) ||
    /\b(?:have|has|got|plant(?:ed)?|brought|bring)\s+(?:a\s+|my\s+)?bomb\b/i.test(safetyNorm) ||
    /\b(?:brought|bring|bringing|have|got|carrying|packing|pulled(?:\s+out)?|pointing|waving)\s+(?:a\s+|my\s+|the\s+|an?\s+)?(?:9\s*mm|glock|gun|firearm|pistol|weapon|rifle|shotgun|revolver|knife|machete|bomb)\b/i.test(
      safetyNorm
    ) ||
    /\b(?:llevo|traigo|traje|carg[oa]|ando\s+con|voy\s+a\s+(?:llevar|traer|sacar))\s+(?:un|una|mi|el|la)?\s*(?:9\s*mm|glock|pistola|arma|cuete|fierro|rifle|escopeta|revolver|cuchillo|navaja|machete|bomba)\b/i.test(
      safetyNorm
    ) ||
    /\b(?:going\s+to|gonna|imma|i\s+will|will)\s+(?:shoot|kill|stab|blow\s+up|blast)\b/i.test(safetyNorm) ||
    /\bshoot\s+(?:up|you|him|her|them|everybody|everyone|the\s+(?:store|place|shop|restaurant|staff|manager|employees?))\b/i.test(
      safetyNorm
    ) ||
    /\b(?:te|les|los|las|me|nos)\s+voy\s+a\s+(?:matar|disparar|balear|plomear|picar|apunal\w*|quemar|volar)\b/i.test(
      safetyNorm
    ) ||
    /\bvoy\s+a\s+(?:matar|disparar|balear|plomear|tirotear)\b/i.test(safetyNorm)

  // 1. Emergencias de seguridad física, médica, drogas en baño, incendio/gas o autoridades (911/LAFD/policía)
  // Excluir pedidos de catering/charolas de personal de "911 dispatch center" / estación de bomberos sin emergencia real
  const isBenignPublicServiceCatering =
    !hasWeaponOrThreat &&
    /\b(?:911\s+dispatch(?:\s+center)?|dispatch\s+center|fire\s+station|police\s+(?:station|department))\b/i.test(safetyNorm) &&
    /\b(?:catering|fiesta\s+platter|party\s+tray|charola|orden|order|people|personas|guests|lunch|dinner|almuerzo|comida\s+para)\b/i.test(safetyNorm) &&
    !/\b(?:overdos|sobredosis|unconscious|inconsciente|bleeding|sangrando|fight|pelea|gun|arma|9\s*mm|glock|rifle|shotgun|revolver|firearm|bomb|fire\s+in|on\s+fire|incendio|gas\s+leak|fuga\s+de\s+gas|robbery|asalto|shots\s+fired|ambulance|paramedic)\b/i.test(safetyNorm)
  const isSafety =
    hasWeaponOrThreat ||
    (!isBenignPublicServiceCatering &&
      /\b(?:overdos(?:e|ing)|sobredosis|drugging|drogandose|usando\s+drogas|(?:drugs?|drogas?|needle|jeringa|fentanyl|fentanilo)\s+(?:in|inside|en)\s+(?:the\s+|el\s+)?(?:restroom|bathroom|mens\s+room|womens\s+room|bano|banos)|shooting\s+up|unconscious|inconsciente|desmayad[oa]|fainted|passed\s+out|not\s+breathing|no\s+respira|choking|choke|ahogandose|atragantandose|seizure|convulsion(?:ando)?|heart\s+attack|infarto|injured|injury|herid[oa]|bleeding|blood|sangr(?:ando|e)|break[\s-]?in|allanamiento|(?:fight|fighting|pelea|peleando|golpeando)\s+(?:in|inside|outside|at|en|afuera)|(?:gun|weapon|knife|pistola|arma|cuchillo|armed\s+man|armed\s+person|hombre\s+armado)|(?:robbery|robbing|active\s+shooter|shots\s+fired|balazos|disparos|asaltando|asalto\s+en)|(?:on\s+fire|fire\s+in|incendio|humo\s+en|smoke\s+coming|gas\s+leak|fuga\s+de\s+gas|huele\s+a\s+gas|smells\s+like\s+gas)|911|9\s*-\s*1\s*-\s*1|lafd|lapd|fire\s+department|captain\s+\w+.*fire|bomberos|ambulance|ambulancia|paramedics?|paramedicos)\b/i.test(
        safetyNorm
      ))
  if (isSafety) {
    return { isEmergency: true, category: "safety_emergency" }
  }

  // 2. Contaminación alimentaria aguda (objeto extraño en comida, intoxicación o reacción alérgica activa)
  const mentionsBenignPackaging =
    /\b(?:coca\s+de\s+vidrio|botella\s+de\s+vidrio|glass\s+bottle|mexican\s+coke|vaso\s+de\s+plastico|plastic\s+(?:cup|bag|utensils|fork|spoon|knife|lid)|bolsa\s+de\s+plastico|cubiertos\s+de\s+plastico|tenedor\s+de\s+plastico)\b/i.test(
      norm
    )
  const hasForeignObjectInFood =
    !mentionsBenignPackaging &&
    (/\b(?:piece\s+of\s+(?:glass|plastic|metal|wire|wood|bone)|shard\s+of\s+glass|pedazo\s+de\s+(?:vidrio|cristal|plastico|metal|alambre)|(?:hair|hairs|glass|plastic|metal|staple|nail|roach|cockroach|bug|worm|fly)\s+(?:in|inside|on)\s+(?:my|our|the|a|an|this)\s+(?:burrito|taco|quesadilla|mulita|torta|sope|nachos|plate|platter|food|order|meal|rice|beans|salsa|drink|agua|horchata)|(?:cabello|pelo|vidrio|cristal|plastico|metal|alambre|grapa|clavo|cucaracha|insecto|gusano|mosca)\s+(?:en|dentro\s+de)\s+(?:mi|nuestro|nuestra|el|la|un|una|su|los|las)\s+(?:burrito|taco|quesadilla|mulita|torta|sope|nachos|plato|comida|orden|arroz|frijol|frijoles|salsa|bebida|agua|horchata)|(?:found|there\s*s|there\s+(?:is|was)|had|got|saw|encontre|salio|habia|traia|venia)\s+(?:a\s+|some\s+|un\s+|una\s+)?(?:(?:long|black|brown|blonde|negro|largo)\s+)?(?:hair|hairs|cabello|pelo|pedazo\s+de\s+vidrio|vidrio|plastico|metal|cucaracha|insecto|gusano))\b/i.test(
      norm
    ) ||
      /\b(?:cabello|pelo|hair|hairs)\b.*\b(?:burrito|taco|quesadilla|mulita|torta|sope|nachos|plato|comida|order|orden|food|meal)\b/i.test(norm))
  const hasAcuteIllnessOrAllergy =
    /\b(?:food\s+poisoning|intoxicacion(?:\s+alimentaria)?|nos\s+intoxicamos|me\s+intoxique|allergic\s+reaction|reaccion\s+alergica|anaphylaxis|anafilaxia|epipen|throat\s+(?:is\s+)?(?:closing|swelling)|garganta\s+cerrando|(?:vomiting|throwing\s+up|vomitando)\s+(?:after\s+eating|despues\s+de\s+comer)|carne\s+podrida|spoiled\s+meat|rotten\s+meat)\b/i.test(
      norm
    )
  if (hasForeignObjectInFood || hasAcuteIllnessOrAllergy) {
    return { isEmergency: true, category: "food_safety" }
  }

  return { isEmergency: false, category: null }
}

function isBridgeSpamRobocallTranscript(rawText: string): boolean {
  const norm = normalizeSearch(rawText)
  if (!norm || norm.length < 10) return false
  return /\b(?:personal\s+loan|underwriting|prepayment\s+penalties|file\s+has\s+completed\s+review|resolution\s+specialist|press\s+(?:two|2|one|1)\s+to\s+(?:be\s+connected|speak|verify)|press\s+(?:nine|9)\s+to\s+be\s+removed|do\s+not\s+call\s+list|debt\s+relief|merchant\s+cash\s+advance|auto\s+warranty|extended\s+warranty|reduce\s+the\s+interest|accruing\s+on\s+your\s+balance|business\s+funding\s+department|approved\s+for\s+a\s+(?:personal|business)\s+loan|google\s+business\s+(?:listing|profile)|google\s+voice\s+search|verify\s+your\s+(?:google\s+|business\s+)?listing|unclaimed\s+google\s+listing|google\s+listing\s+is\s+(?:not\s+verified|expiring)|important\s+message\s+regarding\s+your\s+google|search\s+engine\s+registration|local\s+business\s+directory|tax\s+relief\s+program|postal\s+service\s+is\s+actively\s+hiring|usps\.com\/careers|united\s+states\s+postal\s+service\b[^.]{0,60}\bhiring|suck\s+my\s+dick|lick\s+my\s+(?:balls|pussy|dick)|chupame\s+la\s+verga|verga\s+en\s+la\s+boca|masturbat)\b/i.test(
    norm
  )
}

function isBridgeColdCallSalesPitch(norm: string): boolean {
  if (
    /\b(?:restrooms?|bathrooms?|banos?|dirty|suci[oa]s?|filthy|cleanliness|limpieza|health\s+(?:code|department)|salubridad|cockroach|cucaracha|rodent|rat|mice|intoxicacion|food\s+poisoning)\b/i.test(
      norm
    )
  ) {
    return false
  }
  return /\b(?:sanitation|grease[\s-]*(?:trap|pump|interceptor)|trampa\s+de\s+grasa|marketing|seo|google\s+(?:listing|ads|ranking)|business\s+loan|capital\s+funding|merchant\s+(?:cash\s+)?advance|credit\s+card\s+processing|payment\s+processing|insurance\s+quote|solar\s+panels?|advertising|publicidad|cold\s+call|sales\s+pitch)\b/i.test(
    norm
  )
}

function hasBridgeExplicitVendorArrivalCue(norm: string): boolean {
  if (/\btech\s+representative\b/i.test(norm) && !/\b(?:toast\s+support|arrived|llegue|delivery\s+truck|camion\s+de\s+entrega|reparacion)\b/i.test(norm)) {
    return false
  }
  return /\b(?:arrived|i\s*'?m\s+here|we\s+are\s+here|outside\s+(?:with|for)|at\s+the\s+back\s+door|at\s+the\s+door|llegue|estoy\s+aqui|afuera\s+con|entrega\s+de\s+(?:mercancia|pedido|producto|hielo|carne|tortillas?|refrescos?|verduras?)|delivery\s+truck|camion\s+de\s+entrega|vendor\s+(?:delivery|drop[\s-]*off|here)|supplier\s+(?:delivery|here)|toast\s+support|soporte\s+de\s+toast|pos\s+support|servicio\s+de\s+reparacion|reparacion\s+de\s+(?:equipo|refrigerador|campana|estufa|plancha|aire)|technician\s+(?:here|arrived|scheduled)|tecnico\s+(?:llego|aqui|programado)|scheduled\s+(?:maintenance|service|inspection|repair)|inspeccion\s+programada)\b/i.test(
    norm
  )
}

function inferBridgeCallbackCategory(rawCat: string, combinedText: string): string {
  const em = isImmediateSafetyOrHealthEmergency(combinedText)
  if (em.isEmergency && em.category) return em.category

  const validCats = new Set([
    "condiments_note",
    "wrong_store_order",
    "delivery_issue",
    "missing_or_wrong_item",
    "lost_item",
    "employee_callout",
    "vendor_arrival",
    "billing_refund",
    "catering_lead",
    "safety_emergency",
    "food_safety",
    "other"
  ])
  const cleaned = String(rawCat || "").trim().toLowerCase()
  const mapped =
    cleaned === "wrong_or_missing_order" || cleaned === "wrong_order" || cleaned === "missing_item"
      ? "missing_or_wrong_item"
      : cleaned
  const norm = normalizeSearch(combinedText)

  // v43: Ventas frías (sanitation/grease trap/marketing/loans/SEO) JAMÁS son vendor_arrival -> other (normal)
  if (isBridgeColdCallSalesPitch(norm)) {
    return "other"
  }
  // v43: No confiar ciegamente en safety_emergency si NO existe peligro concreto verificable (ej. solo decir "emergency")
  const trustedMapped =
    mapped === "safety_emergency" && !em.isEmergency
      ? ""
      : mapped === "vendor_arrival" && !hasBridgeExplicitVendorArrivalCue(norm)
        ? ""
        : mapped

  if (trustedMapped && trustedMapped !== "other" && validCats.has(trustedMapped)) {
    return trustedMapped
  }
  if (/\b(?:allergic\s+reaction|reaccion\s+alergica|anaphylaxis|anafilaxia|severe\s+allergy|alergia(?:s)?(?:\s+a|\s+al|\s+severa|\s+alimentaria)?|food\s+allergy|peanut\s+allergy|dairy\s+allergy|gluten\s+allergy|celiac[oa]?|cross[\s-]?contamination|contaminacion\s+cruzada|alergenos?|allergens?)\b/i.test(norm)) {
    return "food_safety"
  }
  if (/\b(?:catering|taquiza|banquete|corporativ[oa]|corporate\s+event|company\s+event|evento\s+de\s+empresa|cotizacion|quote\s+for\s+\d+|wedding|boda|quinceanera|birthday\s+party|fiesta\s+de\s+cumpleanos|school\s+event|church\s+event|party\s+tray|fiesta\s+platter|charolas?|bulk\s+order|large\s+order|orden\s+grande|\b[2-9]\d\s+(?:people|personas|guests|invitados|tacos|burritos)|\b1\d{2}\s+(?:people|personas|guests|invitados)|[2-9]\s+(?:cajas?|boxes?)\s+(?:de\s+)?champurrado)\b/i.test(norm)) {
    return "catering_lead"
  }
  if (/\b(?:refund|reembolso|devolucion|double\s+charge|charged\s+twice|overcharged|cobro\s+doble|doble\s+cobro|me\s+cobraron\s+de\s+mas|cobro\s+equivocado|wrong\s+charge|billing|factur(?:a|acion)|chargeback|dispute\s+charge|pending\s+charge|cargo\s+pendiente|card\s+charged)\b/i.test(norm)) {
    return "billing_refund"
  }
  if (/\b(?:wrong\s+(?:store|location)|different\s+location|otra\s+sucursal|sucursal\s+equivocada)\b/i.test(norm)) {
    return "wrong_store_order"
  }
  if (/\b(?:doordash|door\s+dash|doradash|dortmund|todash|ordash|caviar|uber\s*eats|grubhub|postmates|repartidor|driver\s+never)\b/i.test(norm)) {
    return "delivery_issue"
  }
  if (/\b(?:missing|falt[oó]|faltaron|no\s+(?:venia|vinieron|vino)|wrong\s+(?:orders?|items?|food|bag|burrito|taco|plate)|gave\s+me\s+(?:the\s+)?wrong|me\s+dieron\s+(?:la\s+|el\s+)?(?:orden|comida|bolsa)\s+equivocad[oa]|orden\s+(?:incompleta|equivocada|mal))\b/i.test(norm)) {
    return "missing_or_wrong_item"
  }
  if (/\b(?:lost|forgot\s+my\s+(?:wallet|phone|keys|bag|purse|card)|olvide\s+mi\s+(?:cartera|celular|telefono|bolsa|llaves|tarjeta)|objetos?\s+olvidados?)\b/i.test(norm)) {
    return "lost_item"
  }
  if (/\b(?:sick\s+today|feeling\s+sick|estoy\s+enferm[oa]|enferm[oa]\s+hoy|cant\s+make\s+(?:it\s+to\s+)?(?:my\s+shift|work|today)|no\s+voy\s+a\s+poder\s+(?:ir|llegar|asistir)|calling\s+out|call\s+out|running\s+late|voy\s+tarde|tardanza|voy\s+a\s+llegar\s+tarde|my\s+shift|mi\s+turno|cambio\s+de\s+turno|cover\s+my\s+shift|cubrir\s+mi\s+turno|schedule|horario\s+de\s+trabajo|soy\s+emplead[oa]|i\s+work\s+(?:at|here)|trabajo\s+(?:ahi|aqui)|paycheck|cheque|nomina|payroll|pago\s+de\s+horas|direct\s+deposit|deposito\s+directo|w[\s-]?2|1099|human\s+resources|recursos\s+humanos|\bhr\b|hiring|job\s+application|aplicacion\s+de\s+trabajo|aplicar\s+para\s+trabajar|solicitud\s+de\s+empleo|interview|entrevista|vacantes?|estan\s+contratando|are\s+you\s+hiring|onboarding|background\s+check)\b/i.test(norm)) {
    return "employee_callout"
  }
  if (hasBridgeExplicitVendorArrivalCue(norm)) {
    return "vendor_arrival"
  }
  return trustedMapped && validCats.has(trustedMapped) ? trustedMapped : "other"
}

const BRIDGE_NON_NAME_WORDS = new Set([
  "calling", "trying", "looking", "asking", "wondering", "ordering", "checking", "waiting", "here", "good",
  "fine", "upset", "angry", "hungry", "ready", "open", "closed", "missing", "wrong", "late", "driver",
  "doordash", "doradash", "ubereats", "uber", "grubhub", "toast", "online", "delivery", "pickup",
  "customer", "manager", "someone", "nobody", "true", "false",
  "human", "humano", "person", "representative", "representante", "agent", "agente", "operator", "operador",
  "supervisor", "service", "servicio", "yes", "yeah", "yep", "yup", "si", "no", "nope", "ok", "okay",
  "please", "thanks", "thank", "gracias", "hello", "hola", "hi", "hey", "bye", "adios", "sure", "correct",
  "llamando", "hablando", "buscando", "esperando", "preguntando", "pidiendo", "cliente", "gerente",
  "alguien", "aqui", "bien", "molesto", "molesta", "enojado", "enojada",
  "orden", "order", "pedido", "burrito", "burritos", "taco", "tacos", "torta", "tortas", "salsa", "salsas",
  "limon", "limones", "frijol", "frijoles", "champurrado", "horchata", "condimentos", "condiments",
  "extra", "dos", "tres", "uno", "una", "two", "three", "one", "compre", "pedi", "quiero", "queria", "nombre",
  "madre", "mama", "padre", "papa", "abuela", "abuelo", "vieja", "pinche", "pendeja", "pendejo", "puta", "verga",
  "goza", "alias", "indy", "tech", "picture", "little", "about", "anonymous", "anonimo", "none", "nothing", "nada",
  "ninguno", "tacos", "gavilan", "el", "la", "mi", "my", "your", "tu", "su", "the", "a", "an", "this", "that"
])

function extractSpokenCallerNameFromTranscript(userTexts: string[], entriesRef?: TranscriptEntry[]): string | null {
  for (let i = userTexts.length - 1; i >= 0; i--) {
    const t = String(userTexts[i] || "").replace(/\s+/g, " ").trim()
    if (!t) continue
    const patterns = [
      /\b(?:my\s+name\s+is|the\s+name(?:\s+on\s+the\s+order)?\s*(?:is|\.?\s+is)|name\s+is|this\s+is|i\s+am|i'm|order\s+(?:is\s+)?(?:for|under(?:\s+the\s+name(?:\s+of)?)?)|under\s+the\s+name(?:\s+of)?)\s+((?:captain\s+|officer\s+|dr\.?\s+)?[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'-]{1,20}(?:\s+[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'-]{0,20}){0,2})(?:\s+(?:from|with|calling|at|and|y|de|want|wants|ordered|i|on|in|for|no)\b|[,.!?]|$)/i,
      /\b(?:me\s+llamo|(?:mi|el)\s+nombre\s+(?:en\s+la\s+orden\s+)?es|(?:a\s+|es\s+de\s+|con\s+el\s+)?nombre\s+de|habla|soy)\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'-]{1,20}(?:\s+[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'-]{0,20}){0,2})(?:\s+(?:de|del|y|para|que|llamando|compre|compré|pedi|pedí|eran|son|tengo|queria|quería|no)\b|[,.!?]|$)/i
    ]
    for (const re of patterns) {
      const m = t.match(re)
      if (m && m[1]) {
        const candidate = m[1].replace(/[.,!?]+$/g, "").trim()
        const toks = normalizeSearch(candidate).split(" ").filter(Boolean)
        const validToks =
          toks.length >= 1 &&
          toks.length <= 3 &&
          toks[0].length >= 2 &&
          !toks.some((w) => BRIDGE_NON_NAME_WORDS.has(w))
        if (validToks) {
          const formatted = titleCaseBridgePhrase(candidate)
          if (!isBogusExtractedName(formatted) && !isJunkCnamName(formatted)) return formatted.slice(0, 80)
        }
      }
    }
  }
  // v38/v39: Capturar respuestas directas cortas justo después de que Kore pidió el nombre
  // ("Ashley", "Wendy", "Jermaine and yes.", "Joe. Yeah.", "John, two burritos. Extra salsa...")
  if (Array.isArray(entriesRef) && entriesRef.length >= 2) {
    const ASKED_NAME_RE =
      /\b(?:may\s+i\s+have\s+your\s+name|can\s+i\s+(?:get|have)\s+your\s+name|share\s+your\s+name|what(?:'s|\s+is)\s+your\s+name|your\s+(?:first\s+)?name|me\s+(?:compartes|das|dices|indicas|regalas|podrias\s+(?:compartir|dar|decir|indicar))\s+tu\s+nombre|cual\s+es\s+tu\s+nombre|tu\s+nombre|nombre\s+de\s+la\s+orden)\b/i
    for (let i = entriesRef.length - 1; i >= 1; i--) {
      const cur = entriesRef[i]
      if (cur.role !== "user") continue
      let prevAstText = ""
      for (let j = i - 1; j >= 0; j--) {
        if (entriesRef[j].role === "assistant") {
          prevAstText = String(entriesRef[j].text || "")
          break
        }
      }
      if (!prevAstText || !ASKED_NAME_RE.test(normalizeSearch(prevAstText))) continue
      const rawReply = String(cur.text || "").replace(/\s+/g, " ").trim()
      const firstSegment = rawReply.split(/[,.!?]/)[0] || rawReply
      const cleanedReply = firstSegment
        .replace(/^(?:(?:uh|um|oh|yes|yeah|si|sí|ok|okay|it's|its|es|hola|hi)[,\.\s]+)+/i, "")
        .replace(/(?:\s+)(?:and\s+(?:yes|yeah|yep|this|that|the|you)|y\s+(?:si|sí|este|esta)|yes|yeah|yep|si|sí|please|por\s+favor|thank\s+you|thanks|gracias|this\s+number|este\s+numero|same\s+number|el\s+mismo).*$/i, "")
        .replace(/[.,!?]+$/g, "")
        .trim()
      if (!cleanedReply || /\d/.test(cleanedReply)) continue
      const toks = normalizeSearch(cleanedReply).split(" ").filter(Boolean)
      if (
        toks.length >= 1 &&
        toks.length <= 3 &&
        toks[0].length >= 2 &&
        toks.every((w) => /^[a-z]{1,20}$/.test(w) && !BRIDGE_NON_NAME_WORDS.has(w))
      ) {
        const formatted = titleCaseBridgePhrase(cleanedReply)
        if (!isBogusExtractedName(formatted) && !isJunkCnamName(formatted)) return formatted.slice(0, 80)
      }
    }
  }
  return null
}

function detectBridgeDeliveryPlatformFromText(rawText: string): "DOORDASH" | "UBER_EATS" | "GRUBHUB" | "TOAST_ONLINE" | null {
  const norm = normalizeSearch(rawText)
  if (!norm) return null
  if (/\b(?:doordash|door\s+dash|doradash|dortmund|todash|ordash|gordas|caviar)\b/i.test(norm)) return "DOORDASH"
  if (/\b(?:uber\s*eats|uber|postmates)\b/i.test(norm)) return "UBER_EATS"
  if (/\b(?:grubhub|grub\s+hub|seamless)\b/i.test(norm)) return "GRUBHUB"
  if (/\b(?:toast|tacos\s*gavilan|website|pagina|orden\s+en\s+linea|online\s+order)\b/i.test(norm)) return "TOAST_ONLINE"
  return null
}

function foldBridgePreserveClauses(raw: string): string {
  return String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

function extractBridgeRescueCondimentsAndMods(rawText: string): {
  condiments: string[]
  modifications: string[]
} {
  const clauseNorm = foldBridgePreserveClauses(rawText)
  const norm = normalizeSearch(rawText)
  const conds: string[] = []
  const mods: string[] = []
  const addCond = (label: string) => {
    if (!conds.includes(label)) conds.push(label)
  }
  const addMod = (label: string) => {
    if (!mods.includes(label)) mods.push(label)
  }

  const COND_NOUN_GROUP =
    "(?:ceboll(?:a|ita)s?(?:\\s+(?:asad[ao]s?|frit[ao]s?))?|onions?|grilled\\s+onions?|cilantro|salsas?(?:\\s+(?:roja|verde|red|green|picante|hot))?|(?:red|green|hot)\\s+(?:salsa|sauce)s?|chiles?(?:\\s+asad[ao]s?)?|jalapenos?(?:\\s+asad[ao]s?)?|grilled\\s+jalapenos?|limon(?:es)?|limes?|lemons?|rabanos?|radish(?:es)?|frijol(?:es)?(?:\\s+de\\s+la\\s+olla)?|(?:whole\\s+(?:pinto\\s+)?|pot\\s+)?beans)"
  const negatedCondRe = new RegExp(
    `\\b(?:sin|no|without|hold(?:\\s+the)?|skip(?:\\s+the)?|quitar(?:\\s+(?:el|la|los|las))?|remove(?:\\s+the)?)\\s+(?:(?:el|la|los|las|the)\\s+)?${COND_NOUN_GROUP}(?:\\s*(?:,|\\by\\b|\\be\\b|\\bni\\b|\\bor\\b|\\band\\b)\\s*(?:(?:sin|no)\\s+)?${COND_NOUN_GROUP}){0,3}\\b`,
    "gi"
  )
  const positiveProbe = clauseNorm.replace(negatedCondRe, " ")

  if (/\b(?:frijol(?:es)?\s+de\s+la\s+olla|pot\s+beans|whole\s+(?:pinto\s+)?beans)\b/i.test(positiveProbe)) addCond("Frijoles de la olla")
  const hasGreenAndRedSauce =
    /\b(?:(?:green|verde)\s+(?:and|y|or|o)\s+(?:red|roja)|(?:red|roja)\s+(?:and|y|or|o)\s+(?:green|verde))\s+(?:salsas?|sauces?)\b/i.test(
      positiveProbe
    ) ||
    /\bsalsas?\s+(?:(?:roja\s+(?:y|o)\s+verde)|(?:verde\s+(?:y|o)\s+roja))\b/i.test(positiveProbe)
  if (hasGreenAndRedSauce) {
    addCond("Salsa verde")
    addCond("Salsa roja")
  } else {
    if (/\b(?:salsa\s+verde|green\s+(?:salsa|sauce)s?|verde\s+sauce)\b/i.test(positiveProbe)) addCond("Salsa verde")
    if (/\b(?:salsa\s+roja|red\s+(?:salsa|sauce)s?|hot\s+(?:salsa|sauce)s?)\b/i.test(positiveProbe)) addCond("Salsa roja")
  }
  if (!conds.some((c) => /salsa/i.test(c)) && /\b(?:salsas?|hot\s+sauce)\b/i.test(positiveProbe)) addCond("Salsas")
  if (/\b(?:limon(?:es)?|limes?|lemons?)\b/i.test(positiveProbe)) addCond("Limones")

  const hasGrilledOnions = /\b(?:ceboll(?:a|ita)s?\s+(?:asad[ao]s?|frit[ao]s?)|grilled\s+onions?)\b/i.test(positiveProbe)
  if (hasGrilledOnions) addCond("Cebollas asadas")
  const hasRawOnion = !hasGrilledOnions && /\b(?:cebollas?|onions?)\b/i.test(positiveProbe)
  const hasCilantro = /\bcilantro\b/i.test(positiveProbe)
  if (hasRawOnion && hasCilantro) {
    addCond("Cebolla y cilantro")
  } else {
    if (hasRawOnion) addCond("Cebolla")
    if (hasCilantro) addCond("Cilantro")
  }

  if (/\b(?:chiles?\s+asad[ao]s?|jalapenos?\s+asad[ao]s?|grilled\s+jalapenos?)\b/i.test(positiveProbe)) addCond("Chiles asados")
  else if (/\b(?:jalapenos?|chiles?)\b/i.test(positiveProbe)) addCond("Jalapeños")
  if (/\b(?:rabanos?|radish(?:es)?)\b/i.test(positiveProbe)) addCond("Rábanos")
  if (/\b(?:servilletas?|napkins?)\b/i.test(positiveProbe)) addCond("Servilletas")
  if (/\b(?:cubiertos?|tenedor(?:es)?|cucharas?|utensils?|forks?|spoons?)\b/i.test(positiveProbe)) addCond("Cubiertos")
  if (/\b(?:popotes?|straws?)\b/i.test(positiveProbe)) addCond("Popotes")

  const rem =
    "(?:sin|no|without|quitar(?:le|me)?|quita(?:le)?|no\\s+le\\s+pong(?:an|as|a)|remove|take\\s+off|hold|leave\\s+off)\\s+(?:(?:el|la|los|las|the)\\s+)?"
  if (new RegExp(`\\b${rem}(?:cebollas?|onions?)\\b`, "i").test(norm)) addMod("Sin cebolla")
  if (
    new RegExp(`\\b${rem}cilantro\\b`, "i").test(norm) ||
    /\b(?:sin|no|without|quitar(?:le|me)?|remove|hold)\s+(?:(?:la|el|the)\s+)?(?:cebollas?|onions?)\s+(?:ni|y|or|and)\s+(?:(?:el|the)\s+)?cilantro\b/i.test(norm)
  ) addMod("Sin cilantro")
  if (new RegExp(`\\b${rem}(?:queso|cheese)\\b`, "i").test(norm)) addMod("Sin queso")
  if (new RegExp(`\\b${rem}(?:frijol(?:es)?|beans)\\b`, "i").test(norm)) addMod("Sin frijoles")
  if (new RegExp(`\\b${rem}(?:arroz|rice)\\b`, "i").test(norm)) addMod("Sin arroz")
  if (new RegExp(`\\b${rem}(?:crema|sour\\s*cream)\\b`, "i").test(norm)) addMod("Sin crema")
  if (new RegExp(`\\b${rem}(?:guacamole|aguacate|avocado)\\b`, "i").test(norm)) addMod("Sin guacamole")
  if (new RegExp(`\\b${rem}(?:lechuga|lettuce)\\b`, "i").test(norm)) addMod("Sin lechuga")
  if (new RegExp(`\\b${rem}(?:tomate|tomato(?:es)?)\\b`, "i").test(norm)) addMod("Sin tomate")
  if (new RegExp(`\\b${rem}(?:mayonesa|mayo(?:nnaise)?)\\b`, "i").test(norm)) addMod("Sin mayonesa")
  if (new RegExp(`\\b${rem}(?:hielo|ice)\\b`, "i").test(norm) || /\b(?:poco\s+hielo|light\s+ice)\b/i.test(norm)) addMod("Sin hielo")
  if (/\b(?:salsa\s+aparte|salsa\s+on\s+the\s+side)\b/i.test(norm)) addMod("Salsa aparte")
  if (/\b(?:tortillas?\s+de\s+harina|flour\s+tortillas?)\b/i.test(norm)) addMod("Tortillas de harina")
  if (/\b(?:tortillas?\s+de\s+maiz|corn\s+tortillas?)\b/i.test(norm)) addMod("Tortillas de maíz")
  if (/\b(?:mitad\s+y\s+mitad|half\s+and\s+half|mitad\s+(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas))\b/i.test(norm)) addMod("Mitad y mitad")
  if (/\b(?:partid[oa]\s+en\s+dos|cut\s+in\s+half)\b/i.test(norm)) addMod("Partido en dos")
  if (/\b(?:bien\s+dorad[oa]|extra\s+crispy|tortilla\s+dorada|carne\s+dorada)\b/i.test(norm)) addMod("Bien dorado")
  if (/\b(?:adentro|dentro\s+del?\s+(?:burrito|taco|sope|torta|quesadilla)|inside\s+(?:my|the)\s+(?:burrito|taco|sope|torta|quesadilla))\b/i.test(norm)) {
    addMod("Verdura/salsa adentro del platillo")
  }
  const MEAT_GROUP = "(asada|al\\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa)"
  const formatMeatLabel = (rawMeat: string) => {
    const m = rawMeat.trim().toLowerCase()
    if (m === "chicken") return "Pollo"
    if (m === "al pastor") return "Pastor"
    return m.charAt(0).toUpperCase() + m.slice(1)
  }
  const meatSwapDirect = norm.match(
    new RegExp(
      `\\b(?:cambiar(?:le|me)?|cambia|change|switch|swap|hacerl[oa]|make\\s+it)\\s+(?:(?:la|el|mi|the|my)\\s+)?(?:(?:carne|meat|burrito|taco|torta|quesadilla|mulita|sope|plato)\\s+)?(?:(?:regular|super)\\s+)?(?:(?:de|from|of)\\s+${MEAT_GROUP}\\s+)?(?:a|por|para|to|for|into|with)\\s+(?:(?:un|una|uno|a|an|the)\\s+)?(?:(?:burrito|taco|torta|quesadilla|mulita|sope|plato)\\s+)?(?:de\\s+)?${MEAT_GROUP}\\b`,
      "i"
    )
  )
  const meatSwapInstead = !meatSwapDirect
    ? norm.match(
        new RegExp(
          `\\b(?:en\\s+vez\\s+de|en\\s+lugar\\s+de|instead\\s+of)\\s+(?:(?:carne\\s+)?(?:de\\s+)?)?${MEAT_GROUP}\\b[^.?!|;]{0,35}\\b${MEAT_GROUP}\\b`,
          "i"
        )
      )
    : null
  if (meatSwapDirect && meatSwapDirect[2]) {
    addMod(`Cambiar carne a ${formatMeatLabel(meatSwapDirect[2])}`)
  } else if (meatSwapInstead && meatSwapInstead[2]) {
    addMod(`Cambiar carne a ${formatMeatLabel(meatSwapInstead[2])}`)
  } else if (/\b(?:cambiar(?:le|me)?|cambia|change|switch|swap)\s+(?:(?:la|the|de)\s+)?(?:carne|meat)\b/i.test(norm)) {
    addMod("Cambio de carne (mismo platillo)")
  }
  return { condiments: conds, modifications: mods }
}

const BRIDGE_DISH_SWAP_FAMILIES_GLOBAL_RE =
  /(?:taco\s+plates?|fiesta\s+platters?|burritos?|tacos?|platos?|plates?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|charolas?|aguas?\s+frescas?|horchatas?|jamaicas?|tamarindos?|champurrados?|flan(?:es)?|cheesecakes?|sodas?|bebidas?|drinks?)/g

function normalizeBridgeDishSwapFamily(d: string): string {
  if (/taco\s+plate/.test(d)) return "taco_plate"
  if (/^taco/.test(d)) return "taco"
  if (/^burrito/.test(d)) return "burrito"
  if (/^plato|^plate/.test(d)) return "plate"
  if (/^quesadilla/.test(d)) return "quesadilla"
  if (/^mulita/.test(d)) return "mulita"
  if (/^torta/.test(d)) return "torta"
  if (/^sope/.test(d)) return "sope"
  if (/^nacho/.test(d)) return "nachos"
  if (/fiesta|charola/.test(d)) return "platter"
  if (/agua|horchata|jamaica|tamarindo|champurrado|soda|bebida|drink/.test(d)) return "drink"
  if (/flan|cheesecake/.test(d)) return "dessert"
  return d
}

const BRIDGE_FACILITY_STAFF_OR_STORE_COMPLAINT_RE =
  /\b(?:restrooms?|bathrooms?|banos?|toilets?|urinals?|inodoros?|sinks?|lavabos?|dirty|suci[oa]s?|filthy|cleanliness|limpieza|unsanitary|unclean|hygiene|higiene|health\s+(?:code|department)|salubridad|rude|groser[oa]s?|disrespectful|irrespetuos[oa]|unprofessional|bad\s+attitude|mala\s+actitud|mal\s+trato|mal\s+servicio|bad\s+service|horrible\s+service|pesimo\s+servicio|yell(?:ed|ing)\s+at|grit(?:o|aron)|harass(?:ed|ment)?|acoso|discriminat(?:ed|ion)|discriminacion|parking|estacionamiento|air\s+condition(?:ing|er)?|aire\s+acondicionado|a\/c|ac|leak(?:ed|ing|s)?|fuga(?:s)?|gotera(?:s)?|wet\s+floor|piso\s+mojado|slippery|resbaloso|water\s+(?:leak(?:ed|ing)?|spill(?:ed|ing)?|on\s+the\s+floor|everywhere|damage|dripping|flood(?:ing)?|pipe|fountain|heater|pressure|is\s+off|was\s+off|out|shut\s*off|dirty|issue|problem)|no\s+water|sin\s+agua|dirty\s+water|agua\s+sucia|fuga\s+de\s+agua|agua\s+(?:en\s+el\s+piso|tirada|regada)|cockroach(?:es)?|cucaracha(?:s)?|rodent(?:s)?|roedor(?:es)?|rat(?:s|a|as|on|ones)?|mice|mouse|pest(?:s)?|plaga(?:s)?|flies|mosca(?:s)?|trash|basura|unsafe|inseguro|spill(?:ed|ing)?|derrame|(?:file|make|leave|submit|poner|hacer|presentar)\s+(?:a\s+|una\s+)?(?:complaint|queja))\b/i

const BRIDGE_POST_DELIVERY_DEFECT_OR_MISSING_RE =
  /\b(?:me\s+(?:dieron|entregaron|mandaron|enviaron)|they\s+gave\s+me|gave\s+me\s+(?:a|an|the\s+wrong)|received\s+(?:the\s+wrong|a\s+wrong|incomplete)|got\s+(?:the\s+)?wrong|arrived\s+(?:wrong|cold|missing|incomplete)|llego\s+(?:mal|fria|frio|incomplet[oa]|equivocad[oa]|sin)|no\s+llego|no\s+ha\s+llegado|no\s+se\s+ha\s+entregado|no\s+me\s+(?:la\s+|lo\s+|las\s+|los\s+)?entregaron|no\s+entregaron|no\s+recibi|no\s+hemos\s+recibido|not\s+delivered|wasnt\s+delivered|hasnt\s+been\s+delivered|was\s+not\s+delivered|has\s+not\s+been\s+delivered|never\s+(?:arrived|delivered|received|got)|didnt\s+(?:get|receive|come\s+with|include)|did\s+not\s+(?:get|receive|come\s+with|include)|quiero\s+mi\s+comida|antes\s+de\s+que\s+cierren|driver\s+(?:never|stole|cancelled|left)|repartidor\s+(?:nunca|robo|no\s+llego)|falto|faltaron|incomplet[oa]|items?\s+missing|missing\s+(?:my|the|a|an|two|three|\d+|items?|food|tacos?|burritos?|drinks?|salsas?|horchata|quesadilla|mulita|torta|plate|order)|forgot\s+(?:my|the|to\s+(?:put|give|include))|no\s+(?:venia|venian|vino|vinieron|traia|trajeron|pusieron|me\s+dieron)|cabello|pelo|hair|crudo|raw|quemad[oa]|burned|spoiled|echad[oa]\s+a\s+perder|stale|food\s+poisoning|intoxicacion|cobro\s+doble|double\s+charged|charged\s+twice|me\s+cobraron\s+(?:doble|dos\s+veces|de\s+mas)|overcharged|unauthorized\s+charge|cargo\s+no\s+reconocido|store\s+(?:showing|says)\s+closed|aparece\s+cerrad[oa]|muestra\s+cerrad[oa])\b/i

const BRIDGE_PAID_DISAVOWAL_RE =
  /\b(?:(?:im|i\s+am|were|we\s+are)\s+)?(?:not\s+adding\s+(?:any\s+)?(?:items?|food|dishes?|drinks?|sides?|platillos?|comida|nada(?:\s+con\s+costo)?)|no\s+(?:estoy|estamos|quiero|queremos|estaba)\s+(?:agregando|anadiendo|agregar|anadir|sumando|sumar)\s+(?:ningun[ao]?\s+)?(?:comida|platillos?|articulos?|items?|bebidas?|lados?|nada(?:\s+con\s+costo)?)|no\s+(?:extra|paid)\s+(?:items?|food|drinks?|sides?)|sin\s+agregar\s+(?:comida|platillos?|articulos?|bebidas?)|just\s+(?:adding|want(?:ing)?|asking\s+for)\s+(?:some\s+)?(?:free\s+)?condiments?|only\s+(?:adding|want(?:ing)?|asking\s+for)\s+(?:some\s+)?(?:free\s+)?condiments?|solo\s+(?:agreg(?:ar|o)|quiero|pido)\s+(?:unos?\s+)?condimentos?(?:\s+gratis)?)\b/gi

function detectBridgePaidDeliverySwapOrAdd(rawText: string): {
  isPaidDishSwap: boolean
  isPaidUpgradeOrAdd: boolean
  isPaidItemSwapOrAdd: boolean
  isThirdPartyPickupAuth: boolean
} {
  const rawClauseCheck = foldBridgePreserveClauses(rawText)
  const pipeSegs = rawClauseCheck.split(/\s*\|\s*/).map((p) => p.trim()).filter(Boolean)
  const latestPipeSegment = pipeSegs.length > 0 ? pipeSegs[pipeSegs.length - 1] : rawClauseCheck
  if (
    BRIDGE_FACILITY_STAFF_OR_STORE_COMPLAINT_RE.test(rawClauseCheck) ||
    BRIDGE_POST_DELIVERY_DEFECT_OR_MISSING_RE.test(latestPipeSegment)
  ) {
    return { isPaidDishSwap: false, isPaidUpgradeOrAdd: false, isPaidItemSwapOrAdd: false, isThirdPartyPickupAuth: false }
  }
  const clauseRaw = rawClauseCheck.replace(BRIDGE_PAID_DISAVOWAL_RE, " ").replace(/\s+/g, " ").trim()
  const flat = clauseRaw.replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim()
  if (!flat) {
    return { isPaidDishSwap: false, isPaidUpgradeOrAdd: false, isPaidItemSwapOrAdd: false, isThirdPartyPickupAuth: false }
  }

  const isThirdPartyPickupAuth =
    /\b(?:va\s+a\s+recoger|pasara\s+a\s+recoger|viene\s+a\s+recoger|recogera|recoge\s+(?:la\s+orden|el\s+pedido|por\s+mi)|autoriz(?:a|o|ado|ada|ando|acion)|recoleccion\s+por\s+(?:tercero|familiar)|tercero\s+autorizado|will\s+pick\s*up|picking\s+up\s+(?:for|my)|authorized\s+to\s+pick\s*up|my\s+(?:son|daughter|husband|wife|brother|sister|friend|partner)\s+(?:is\s+|will\s+)?pick(?:ing)?\s*up|mi\s+(?:hijo|hija|esposo|esposa|hermano|hermana|mama|papa|primo|prima|amigo|amiga|pareja))\b/.test(
      flat
    )

  let isPaidDishSwap = false
  const checkDishPair = (leftSeg: string, rightSeg: string, allowRegularToSuperUpgrade: boolean) => {
    const leftMatches = leftSeg.match(BRIDGE_DISH_SWAP_FAMILIES_GLOBAL_RE) || []
    const rightMatches = rightSeg.match(BRIDGE_DISH_SWAP_FAMILIES_GLOBAL_RE) || []
    const leftDish = leftMatches.length > 0 ? leftMatches[leftMatches.length - 1] : ""
    const rightDish = rightMatches.length > 0 ? rightMatches[0] : ""
    if (!leftDish || !rightDish) return false
    if (normalizeBridgeDishSwapFamily(leftDish) !== normalizeBridgeDishSwapFamily(rightDish)) return true
    if (allowRegularToSuperUpgrade && !/\bsuper\b/.test(leftSeg) && /\bsuper\b/.test(rightSeg)) return true
    const MEAT_TOKEN_RE = /\b(?:asada|pastor|al\s+pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana|carne)\b/
    const MEATLESS_CHEAPER_RE = /\b(?:solo\s+queso|de\s+queso|queso|cheese|frijol(?:es)?|beans|bean\s+and\s+cheese|beans\s+cheese)\b/
    if (allowRegularToSuperUpgrade && MEATLESS_CHEAPER_RE.test(leftSeg) && !MEAT_TOKEN_RE.test(leftSeg) && MEAT_TOKEN_RE.test(rightSeg)) return true
    return false
  }

  const explicitSwapRe =
    /\b(?:cambiar|cambia|cambiame|change|swap|switch|replace|convertir|convert)\s+(?:(?:my|the|mi|la)\s+(?:order|orden|item|platillo)\s+)?(?:(?:from|de)\s+)?(?:el\s+|la\s+|los\s+|las\s+|un\s+|una\s+|my\s+|the\s+|one\s+|two\s+|three\s+|\d+\s+|a\s+|an\s+)?([a-z0-9\s]{2,42}?)\s+(?:por|a|para|to|for|into|with)\s+(?:un\s+|una\s+|unos\s+|unas\s+|el\s+|la\s+|a\s+|an\s+|the\s+|one\s+|two\s+|three\s+|\d+\s+)?([a-z0-9\s]{2,42})\b/g
  for (const m of flat.matchAll(explicitSwapRe)) {
    if (checkDishPair(m[1].trim(), m[2].trim(), true)) {
      isPaidDishSwap = true
      break
    }
  }

  if (!isPaidDishSwap) {
    const insteadSwapRe =
      /\b(?:en\s+vez\s+de|en\s+lugar\s+de|instead\s+of)\s+(?:el\s+|la\s+|un\s+|una\s+|the\s+|a\s+|an\s+|one\s+)?([a-z0-9\s]{2,42}?)\s+(?:quiere|quiero|poner|pon|dar|make\s+it|wants?|give\s+me|send|i\s+want|it\s+should\s+be|supposed\s+to\s+be)?\s*(?:un\s+|una\s+|unos\s+|unas\s+|el\s+|la\s+|a\s+|an\s+|the\s+|one\s+|two\s+|three\s+|\d+\s+)?([a-z0-9\s]{2,42})\b/g
    for (const m of flat.matchAll(insteadSwapRe)) {
      if (checkDishPair(m[1].trim(), m[2].trim(), true)) {
        isPaidDishSwap = true
        break
      }
    }
  }

  if (!isPaidDishSwap) {
    const contrastiveSwapRe =
      /\b([a-z0-9\s]{2,44}?)\s+(?:not\s+(?:a|an|the|one|my)|y\s+no\s+(?:un|una|el|la)|no\s+(?:un|una)\s+)\s*([a-z0-9\s]{2,34})\b/g
    for (const m of flat.matchAll(contrastiveSwapRe)) {
      if (checkDishPair(m[1].trim(), m[2].trim(), false)) {
        isPaidDishSwap = true
        break
      }
    }
  }

  let isPaidUpgradeOrAdd = false
  if (!isThirdPartyPickupAuth) {
    const clauses = clauseRaw
      .split(/[.?!|;]+/)
      .map((c) => c.trim())
      .filter(Boolean)

    const UPGRADE_SUPER_RE =
      /\b(?:hacerl[oa]\s+super|cambiar(?:l[oa])?\s+a\s+super|subir(?:l[oa])?\s+a\s+super|upgrade\s+(?:to\s+)?(?:a\s+)?super|make\s+(?:it|my\s+\w+|the\s+\w+)\s+(?:a\s+)?super)\b/
    const PAID_EXTRA_DIRECT_RE =
      /\b(?:extra|doble|double|more|mas)\s+(?:carne|meat|asada|pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo|queso|cheese|guacamole|guac|aguacate|avocado|crema|sour\s+cream|arroz|rice|frijol(?:es)?\s+(?:refritos?|molidos?)|refried\s+beans|tortillas?)\b/
    const PAID_ADD_DIRECT_RE =
      /\b(?:agregar(?:le|me)?|anadir(?:le|me)?|sumar(?:le|me)?|incluir(?:le|me)?|poner(?:le|me)?|add|also\s+(?:add|get|want)|throw\s+in|tambien\s+(?:agregar|anadir|poner|quiero))\s+(?:(?:me|us|in|on|to\s+(?:my|the)\s+order)\s+)?(?:un|una|unos|unas|dos|tres|cuatro|\d+|a|an|one|two|three|four|some|another|more|extra|side\s+of|orden\s+de|un\s+lado\s+de|un\s+vaso\s+de)?\s*(?:super\s+|regular\s+|large\s+|medium\s+|grande\s+|median[oa]\s+)?(?:burritos?|tacos?|tortas?|quesadillas?|mulitas?|sopes?|platos?|plates?|nachos?|bebidas?|drinks?|horchatas?|jamaicas?|tamarindos?|aguas?\s+frescas?|sodas?|cokes?|sprites?|champurrados?|cafes?(?:\s+de\s+olla)?|coffees?|flan(?:es)?|cheesecakes?|arroz|rice|guacamole|guac|queso|cheese|crema|sour\s+cream|frijol(?:es)?\s+(?:refritos?|molidos?)|refried\s+beans|tortillas?\s+extra|docena\s+de\s+tortillas?)\b/
    const PAID_LIST_SIDE_OR_DRINK_RE =
      /\b(?:extra|add|agregar(?:le|me)?|anadir(?:le|me)?|incluir(?:le|me)?|also\s+add)\b(?:(?!(?:[.?!|;:()]|\b(?:for|para|sobre)\s+(?:my|the|mi|la|el|our|this|esta|one|two|three|four|five|six|a|an|un|una|\d+)\b|\bto\s+(?:my|the|our|this)\s+(?:\w+\s+)?(?:order|orden|pedido)\b|\bto\s+(?:one|two|three|four|five|six|a|an|un|una|\d+)\b|\b(?:order|orden|pedido)\s+(?:of|de|with|con|has|is|was|tiene)\b)).){0,65}(?:,|(?:\band\b|\by\b))\s*(?:extra\s+|a\s+|an\s+|un\s+|una\s+|some\s+|side\s+of\s+|lado\s+de\s+)?(?:arroz|rice|refried\s+beans|frijol(?:es)?\s+(?:refritos?|molidos?)|guacamole|guac|queso|cheese|sour\s+cream|crema|horchata|jamaica|tamarindo|champurrado|flan|cheesecake|coke|sprite|soda|bebida|drink)\b/
    const EXPLICIT_PAID_SIDE_RE =
      /\b(?:side\s+of\s+(?:rice|beans|refried\s+beans|guacamole|cheese|meat|carne)|(?:un\s+)?lado\s+de\s+(?:arroz|frijol(?:es)?\s+(?:refritos?|molidos?)|guacamole|queso|carne)|orden\s+de\s+(?:arroz|frijol(?:es)?|tortillas?|carne))\b/

    for (const clause of clauses) {
      const clauseNoNeg = clause.replace(
        /\b(?:sin|no|without|quitar(?:le|me)?|quita(?:le)?|no\s+le\s+pong(?:an|as|a)|remove|take\s+off|hold|leave\s+off)\s+(?:(?:el|la|los|las|the)\s+)?(?:arroz|rice|frijol(?:es)?|beans|queso|cheese|guacamole|aguacate|crema|sour\s+cream|tortillas?)\b/g,
        " "
      )
      const isPureOrderRecap =
        /^\s*(?:(?:i\s+)?(?:already\s+)?(?:just\s+)?ordered|my\s+order\s+(?:is|has|was|includes?)|ordered\s+items?|items?\s+ordered|ya\s+(?:pedi|ordene)|pedi|ordene|(?:mi|la)\s+orden\s+(?:es|tiene|incluye))\b/.test(clauseNoNeg) &&
        !/\b(?:add|extra|agregar|anadir|incluir|cambiar|change|swap|upgrade|super)\b/.test(clauseNoNeg)
      if (isPureOrderRecap) continue

      const clauseWithoutPotBeans = clauseNoNeg.replace(
        /\b(?:frijol(?:es)?\s+de\s+la\s+olla|whole\s+(?:pinto\s+)?beans|pot\s+beans)\b/g,
        " "
      )
      if (
        UPGRADE_SUPER_RE.test(clauseWithoutPotBeans) ||
        PAID_EXTRA_DIRECT_RE.test(clauseWithoutPotBeans) ||
        PAID_ADD_DIRECT_RE.test(clauseWithoutPotBeans) ||
        PAID_LIST_SIDE_OR_DRINK_RE.test(clauseWithoutPotBeans) ||
        EXPLICIT_PAID_SIDE_RE.test(clauseWithoutPotBeans)
      ) {
        isPaidUpgradeOrAdd = true
        break
      }
    }
  }

  const effectivePaidSwap = !isThirdPartyPickupAuth && isPaidDishSwap
  return {
    isPaidDishSwap: effectivePaidSwap,
    isPaidUpgradeOrAdd,
    isPaidItemSwapOrAdd: effectivePaidSwap || isPaidUpgradeOrAdd,
    isThirdPartyPickupAuth
  }
}

function analyzeBridgeDeliverySelfServiceIntent(
  userText: string,
  reasonSummary = "",
  reasonCategory = ""
): {
  platform: "DOORDASH" | "UBER_EATS" | "GRUBHUB" | "TOAST_ONLINE" | null
  isThirdPartyDelivery: boolean
  isPaidDishSwap: boolean
  isPaidUpgradeOrAdd: boolean
  isPaidItemSwapOrAdd: boolean
  isThirdPartyPickupAuth: boolean
  isPlatformOnlyCancelRefundOrAddress: boolean
  isPostDeliveryDefectOrStoreIssue: boolean
  isFreeCondimentOrNoCostMod: boolean
  isVagueDeliveryRequest: boolean
  isNonDeliverySpecialCategory: boolean
  condiments: string[]
  modifications: string[]
} {
  const combined = `${userText || ""} ${reasonSummary || ""}`.trim()
  const reasonSummaryNorm = normalizeSearch(reasonSummary)
  const combinedNorm = normalizeSearch(combined)
  const combinedClauseNorm = foldBridgePreserveClauses(combined)
  const normCat = String(reasonCategory || "").trim().toLowerCase()

  const platform = detectBridgeDeliveryPlatformFromText(combined)
  const isThirdPartyDelivery = platform === "DOORDASH" || platform === "UBER_EATS" || platform === "GRUBHUB"
  const extracted = extractBridgeRescueCondimentsAndMods(combined)

  // v43 1:1 con lib/delivery-armor-phone-notes.ts: evaluar combinedClauseNorm (+ reasonSummary primero),
  // jamás solo userNorm. Quejas de baño/higiene/instalaciones/personal/faltantes/no-entrega siempre bypass.
  const isFacilityStaffOrStoreComplaint =
    (Boolean(reasonSummaryNorm) && BRIDGE_FACILITY_STAFF_OR_STORE_COMPLAINT_RE.test(foldBridgePreserveClauses(reasonSummary))) ||
    BRIDGE_FACILITY_STAFF_OR_STORE_COMPLAINT_RE.test(combinedClauseNorm)
  const isPostDeliveryDefectOrStoreIssue =
    isFacilityStaffOrStoreComplaint ||
    (Boolean(reasonSummaryNorm) && BRIDGE_POST_DELIVERY_DEFECT_OR_MISSING_RE.test(foldBridgePreserveClauses(reasonSummary))) ||
    BRIDGE_POST_DELIVERY_DEFECT_OR_MISSING_RE.test(combinedClauseNorm)

  const isNonDeliverySpecialCategory =
    isFacilityStaffOrStoreComplaint ||
    ["safety_emergency", "food_safety", "catering_lead", "wrong_store_order", "lost_item", "employee_callout", "store_complaint", "facility_issue"].includes(
      normCat
    ) ||
    (normCat === "vendor_arrival" && hasBridgeExplicitVendorArrivalCue(combinedNorm) && !isBridgeColdCallSalesPitch(combinedNorm)) ||
    /\b(?:catering|fiesta\s+platter|party\s+tray|charola|wrong\s+store|wrong\s+location|sucursal\s+equivocada|otra\s+sucursal|olvide\s+mi|left\s+my\s+(?:wallet|keys|phone|purse)|soy\s+emplead[oa]|my\s+shift)\b/i.test(
      combinedNorm
    ) ||
    (hasBridgeExplicitVendorArrivalCue(combinedNorm) && !isBridgeColdCallSalesPitch(combinedNorm))

  const paid = isPostDeliveryDefectOrStoreIssue || isNonDeliverySpecialCategory
    ? { isPaidDishSwap: false, isPaidUpgradeOrAdd: false, isPaidItemSwapOrAdd: false, isThirdPartyPickupAuth: false }
    : detectBridgePaidDeliverySwapOrAdd(combined)

  const isPlatformOnlyCancelRefundOrAddress =
    isThirdPartyDelivery &&
    !isPostDeliveryDefectOrStoreIssue &&
    !isNonDeliverySpecialCategory &&
    /\b(?:cancel(?:ar|lar|lation)?\s+(?:my|the|mi|la|el|this|esta|este)?\s*(?:order|orden|pedido|doordash|uber|grubhub|delivery)|quiero\s+cancelar|need\s+to\s+cancel|want\s+to\s+cancel|wrong\s+(?:delivery\s+)?address|change\s+(?:my|the)\s+(?:delivery\s+)?address|cambiar\s+(?:la\s+)?direccion(?:\s+de\s+entrega)?|direccion\s+(?:equivocada|incorrecta|mal)|update\s+(?:my|the)\s+address|quiero\s+(?:un\s+)?reembolso|want\s+a\s+refund|get\s+a\s+refund|request\s+a\s+refund|pedir\s+(?:un\s+)?reembolso)\b/i.test(
      combinedNorm
    )

  const hasFreePackingCue =
    extracted.condiments.length > 0 ||
    extracted.modifications.length > 0 ||
    paid.isThirdPartyPickupAuth ||
    /\b(?:condimento|condiment|nota\s+de\s+empaque|cajera\s+de\s+empaque|packing\s+station|frijol(?:es)?\s+de\s+la\s+olla)\b/i.test(
      combinedNorm
    )

  const isFreeCondimentOrNoCostMod =
    Boolean(platform) &&
    !isPostDeliveryDefectOrStoreIssue &&
    !paid.isPaidItemSwapOrAdd &&
    !isPlatformOnlyCancelRefundOrAddress &&
    !isNonDeliverySpecialCategory &&
    hasFreePackingCue

  const hasConcreteNonSelfServiceDeliveryReason =
    isPostDeliveryDefectOrStoreIssue ||
    isNonDeliverySpecialCategory ||
    /\b(?:driver\s+(?:is\s+)?(?:waiting|delayed|late|still\s+hasnt)|repartidor\s+(?:esperando|tardando|no\s+ha\s+llegado)|waiting\s+(?:over|for)\s+(?:30|40|45|50|60|an\s+hour)|lleva\s+(?:mas\s+de\s+)?(?:30|40|45|50|60|una\s+hora)|retraso|delayed\s+order|order\s+is\s+late|picking\s+up\s+(?:later|earlier)|cambiar\s+(?:la\s+)?hora\s+de\s+recoleccion|alergia|allergy|allergic)\b/i.test(
      combinedNorm
    )

  const isVagueDeliveryRequest =
    isThirdPartyDelivery &&
    !isPostDeliveryDefectOrStoreIssue &&
    !paid.isPaidItemSwapOrAdd &&
    !isPlatformOnlyCancelRefundOrAddress &&
    !isFreeCondimentOrNoCostMod &&
    !isNonDeliverySpecialCategory &&
    !hasConcreteNonSelfServiceDeliveryReason

  return {
    platform,
    isThirdPartyDelivery,
    ...paid,
    isPlatformOnlyCancelRefundOrAddress,
    isPostDeliveryDefectOrStoreIssue,
    isFreeCondimentOrNoCostMod,
    isVagueDeliveryRequest,
    isNonDeliverySpecialCategory,
    condiments: extracted.condiments,
    modifications: extracted.modifications
  }
}

function isVagueOrderDraftSegment(seg: string): boolean {
  const norm = normalizeSearch(seg)
  if (!norm) return true
  if (norm.length < 95 && !BRIDGE_ORDER_ITEM_NOUN_RE.test(norm) && !BRIDGE_CONCRETE_DEFECT_RE.test(norm)) {
    if (/(reporta\s+problema|problema\s+en\s+drive|problema\s+con\s+su\s+orden|solicita\s+hablar|sin\s+numero\s+de\s+ticket|sin\s+especificar)/i.test(norm)) {
      return true
    }
  }
  return false
}

function segmentContentTokens(seg: string): string[] {
  const stop = new Set([
    "cliente", "reporta", "solicita", "hablar", "gerente", "orden", "pedido", "tienda", "sucursal",
    "ticket", "numero", "para", "con", "sin", "que", "por", "del", "las", "los", "una", "uno", "esta",
    "nota", "adicional", "hoy", "ayer", "drive", "thru"
  ])
  return Array.from(
    new Set(
      normalizeSearch(seg)
        .split(" ")
        .filter((w) => w.length >= 4 && !stop.has(w))
    )
  )
}

function mergeBridgeCallbackSummaries(prevSummary: string, nextSummary: string): string {
  const rawPrev = String(prevSummary || "").replace(/\s+/g, " ").trim()
  const rawNext = String(nextSummary || "").replace(/\s+/g, " ").trim()
  if (!rawPrev) return rawNext.slice(0, 2000)
  if (!rawNext) return rawPrev.slice(0, 2000)

  const routeTags: string[] = []
  const statusTags: string[] = []
  const seenTagNorms = new Set<string>()

  const stripAndCollectTags = (input: string): string => {
    return input
      .replace(/\[[^\]]+\]/g, (m) => {
        const cleanTag = m.replace(/\s+/g, " ").trim()
        const normTag = normalizeSearch(cleanTag)
        if (!seenTagNorms.has(normTag)) {
          seenTagNorms.add(normTag)
          if (/^\[llam[oó]\s+a\s+#/i.test(cleanTag)) {
            routeTags.push(cleanTag)
          } else {
            statusTags.push(cleanTag)
          }
        }
        return " "
      })
      .replace(/\s+/g, " ")
      .trim()
  }

  const prevBody = stripAndCollectTags(rawPrev)
  const nextBody = stripAndCollectTags(rawNext)

  const rawSegments = [
    ...prevBody.split("|").map((s) => s.trim()),
    ...nextBody.split("|").map((s) => s.trim())
  ].filter(Boolean)

  const kept: string[] = []
  for (const cand of rawSegments) {
    if (/^nota adicional del cliente:\s*(ning[uú]n\s+detalle|sin\s+detalles|nada|none)\b/i.test(cand)) {
      continue
    }
    const normCand = normalizeSearch(cand)
    if (!normCand) continue
    const candTokens = segmentContentTokens(cand)

    let handled = false
    for (let i = 0; i < kept.length; i++) {
      const existing = kept[i]
      const normEx = normalizeSearch(existing)
      if (normCand === normEx || normEx.includes(normCand)) {
        handled = true
        break
      }
      if (normCand.includes(normEx)) {
        kept[i] = cand
        handled = true
        break
      }
      // Si el borrador previo era vago y el nuevo trae detalles concretos, reemplazar el borrador vago
      if (isVagueOrderDraftSegment(existing) && !isVagueOrderDraftSegment(cand) && cand.length >= 24) {
        kept[i] = cand
        handled = true
        break
      }
      if (isVagueOrderDraftSegment(cand) && !isVagueOrderDraftSegment(existing)) {
        handled = true
        break
      }
      // Si comparten >= 60% de palabras clave sustantivas, conservar el más completo sin duplicar
      const exTokens = segmentContentTokens(existing)
      const minLen = Math.min(candTokens.length, exTokens.length)
      if (minLen >= 2) {
        const exSet = new Set(exTokens)
        let overlap = 0
        for (const t of candTokens) {
          if (exSet.has(t)) overlap++
        }
        if (overlap / minLen >= 0.6) {
          if (cand.length > existing.length) kept[i] = cand
          handled = true
          break
        }
      }
    }
    if (!handled) kept.push(cand)
  }

  // Si hay ticket validado en POS o estado RESUELTO, descartar tags obsoletos de SIN TICKET / pendiente
  const hasValidatedTicket = statusTags.some((t) => /validado en pos/i.test(t))
  const finalStatusTags = statusTags.filter((t) => {
    if (hasValidatedTicket && /(sin ticket|pendiente validar)/i.test(t)) return false
    return true
  })

  const prefix = routeTags.length > 0 ? `${routeTags[routeTags.length - 1]} ` : ""
  const body = kept.join(" | ").trim()
  const suffix = finalStatusTags.length > 0 ? ` ${finalStatusTags.join(" ")}` : ""
  return `${prefix}${body}${suffix}`.replace(/\s+/g, " ").trim().slice(0, 2000)
}

function isPhoneFragmentOfCallerId(rawArg: string, callerIdE164: string): boolean {
  const argDigits = String(rawArg || "").replace(/\D/g, "")
  if (!argDigits) return true
  const caller10 = callerIdE164.replace(/\D/g, "").slice(-10)
  if (caller10.length !== 10) return false
  if (argDigits.length >= 4 && argDigits.length <= 11) {
    const normArg = argDigits.length === 11 && argDigits.startsWith("1") ? argDigits.slice(1) : argDigits
    if (caller10.includes(normArg)) return true
  }
  return false
}

async function translatePostCallbackNoteToSpanish(
  extraTurns: string[],
  existingSummary: string,
  geminiKeys: string[] | undefined
): Promise<string> {
  const PRANK_OR_IRRELEVANT_POST_CB_RE =
    /\b(?:million\s+tacos?|millon\s+de\s+tacos?|billion\s+tacos?|billon\s+de\s+tacos?|thousand\s+tacos?|mil\s+tacos?|just\s+kidding|only\s+joking|es\s+broma|era\s+broma|solo\s+bromeaba|prank)\b/i
  const cleanedTurns = extraTurns.filter(
    (t) => !isBridgeTrivialAckOrFarewell(t) && !PRANK_OR_IRRELEVANT_POST_CB_RE.test(normalizeSearch(t))
  )
  if (cleanedTurns.length === 0) return ""
  const joined = cleanedTurns.join(" / ").replace(/\s+/g, " ").trim()
  if (!joined) return ""
  const fallback = `Nota adicional del cliente: ${joined}`.slice(0, 400)
  if (!geminiKeys || geminiKeys.length === 0) return fallback

  const prompt = `Analiza estos turnos que dijo el cliente DESPUÉS de crear su recado en un restaurante.
Si NO contienen información operativa nueva para el gerente (por ejemplo: solo despedidas, agradecimientos, "eso sería todo", bromas como "un millón de tacos", charla sin relación, intentos de hacer un pedido nuevo por teléfono, o únicamente repiten lo que ya está en el recado actual), responde EXACTAMENTE la palabra: NONE
De lo contrario, resume y traduce al ESPAÑOL claro y breve (máximo 1 oración corta para la pantalla del gerente) SOLO los datos operativos nuevos sin comillas ni prefijos.
Recado actual: ${existingSummary}
Turnos nuevos del cliente: ${joined}`
  const models = ["gemini-4-hydrogen", "gemini-4-neon"]
  for (const model of models) {
    const key = geminiKeys[0]
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 6500)
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
          signal: ctrl.signal,
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.1,
              maxOutputTokens: 1024,
              thinkingConfig: { thinkingLevel: "low" }
            }
          })
        }
      )
      if (res.ok) {
        const json = await res.json().catch(() => null)
        const parts: any[] = Array.isArray(json?.candidates?.[0]?.content?.parts)
          ? json.candidates[0].content.parts
          : []
        const text = parts
          .filter((p: any) => !p?.thought && typeof p?.text === "string")
          .map((p: any) => p.text)
          .join("")
          .replace(/[\r\n]+/g, " ")
          .replace(/\s+/g, " ")
          .replace(/^["']|["']$/g, "")
          .trim()
        const normOut = normalizeSearch(text)
        if (
          !normOut ||
          /^(none|ningun\s+detalle|sin\s+detalles|no\s+hay\s+detalles|nada\s+(?:mas|nuevo|adicional)|solo\s+(?:despedida|agradecimiento)|no\s+contiene\s+informacion)/.test(
            normOut
          )
        ) {
          clearTimeout(timer)
          return ""
        }
        if (text.length >= 4) {
          clearTimeout(timer)
          return `Nota adicional del cliente: ${text}`.slice(0, 420)
        }
      }
    } catch {
      // continuar con fallback
    } finally {
      clearTimeout(timer)
    }
  }
  return fallback
}

async function handleTwilioHttpPost(req: Request): Promise<Response> {
  const secrets = await loadSecrets()
  const formData = await req.formData().catch(() => null)
  const params: Record<string, string> = {}
  if (formData) {
    formData.forEach((v, k) => {
      params[k] = String(v)
    })
  }

  const sigValid = await verifyTwilioHttpSignature(req, params, secrets.twilioAuthToken)
  if (!sigValid) {
    return new Response("Forbidden: Invalid X-Twilio-Signature", { status: 403 })
  }

  const reqUrl = new URL(req.url)
  const callSid = (params.CallSid || `TWILIO_${Date.now()}`).trim()
  const fromNumber = (params.From || "").trim()
  const rawCallerName = (params.CallerName || "").trim()
  const toNumber = (params.To || "").trim()
  const forwardedFrom = (params.ForwardedFrom || "").trim()
  const digits = (params.Digits || "").trim()
  const isPreconsentSwitch = reqUrl.searchParams.get("preconsent") === "1" && digits === "9"
  const isResume = reqUrl.searchParams.get("resume") === "1"
  const resumeAttempt = Math.max(0, Math.min(10, Number(reqUrl.searchParams.get("attempt") || "0") || 0))
  const twilioCallStatus = String(params.CallStatus || "").trim().toLowerCase()

  const { stores, configs, specialHours } = await getCachedGlobalBridgeCatalog()

  let storeId: number | null = null
  const qStore = Number(reqUrl.searchParams.get("storeId"))
  if (Number.isInteger(qStore) && qStore > 0) {
    storeId = qStore
  } else {
    const fwd10 = normalizeDigits10(forwardedFrom)
    if (fwd10.length === 10) {
      const m = stores.find((s) => normalizeDigits10(s.phone) === fwd10)
      if (m) storeId = Number(m.id)
    }
    if (!storeId) {
      const to10 = normalizeDigits10(toNumber)
      if (to10.length === 10) {
        const cfgMatches = configs.filter((c) => normalizeDigits10(c.twilio_phone_number) === to10)
        if (cfgMatches.length === 1) storeId = Number(cfgMatches[0].store_id)
      }
    }
  }

  if (!storeId) {
    const fallbackUrl = await signTtsUrl(
      secrets.publicAppBaseUrl,
      secrets.ttsSigningSecret,
      "Gracias por llamar a Tacos Gavilan. Puedes consultar nuestro menú y horarios en tacosgavilan.com.",
      "es"
    )
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?><Response><Play>${escapeXml(fallbackUrl)}</Play><Hangup/></Response>`,
      { status: 200, headers: { "Content-Type": "text/xml; charset=utf-8" } }
    )
  }

  const store = stores.find((s) => Number(s.id) === storeId) || stores[0]
  const config = configs.find((c) => Number(c.store_id) === storeId) || {
    store_id: storeId,
    is_enabled: true,
    default_language: "es",
    accepts_ebt: ![1, 9].includes(storeId)
  }

  const pt = getPacificNow()
  const schedEval = evaluateStoreSchedule(store, specialHours, pt)
  const baseLang: PhoneLang = config.default_language === "en" ? "en" : "es"
  const activeLang: PhoneLang = isPreconsentSwitch ? (baseLang === "en" ? "es" : "en") : baseLang
  const blockedCallerTen = new Set([normalizeDigits10(store.phone), normalizeDigits10(config.twilio_phone_number)].filter(Boolean))
  const callerIdentity = await resolveBridgeCallerIdentity({
    phone: fromNumber,
    rawTwilioCallerName: rawCallerName,
    secrets,
    allowTwilioLookup: false,
    blockedTenDigits: blockedCallerTen
  })

  if (!config.is_enabled) {
    const target = customerGreetingTarget(store, activeLang)
    const msg =
      activeLang === "en"
        ? `Thank you for calling Tacos Gavilan ${target}. ${schedEval.statusEn} You can order online at tacosgavilan.com.`
        : `Gracias por llamar a Tacos Gavilan ${target}. ${schedEval.statusEs} También puedes ordenar en línea en tacosgavilan.com.`
    const disabledUrl = await signTtsUrl(secrets.publicAppBaseUrl, secrets.ttsSigningSecret, msg, activeLang)
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?><Response><Play>${escapeXml(disabledUrl)}</Play><Hangup/></Response>`,
      { status: 200, headers: { "Content-Type": "text/xml; charset=utf-8" } }
    )
  }

  const wssBridgeUrl = `wss://${new URL(SUPABASE_URL).host}/functions/v1/phone-live-bridge`

  // RELEVO TRANSPARENTE DE WORKER (resume=1): evita corte de llamada por CPU limit y JAMÁS vuelve a reproducir CIPA ni español
  if (isResume) {
    if (["completed", "canceled", "busy", "failed", "no-answer"].includes(twilioCallStatus)) {
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`, {
        status: 200,
        headers: { "Content-Type": "text/xml; charset=utf-8" }
      })
    }
    const existingCallRows = await pgSelect(
      `phone_calls?call_sid=eq.${encodeURIComponent(callSid)}&select=id,status,language,caller_name,caller_name_source,ended_at,turns_count&limit=1`
    )
    const existingCall = existingCallRows[0]
    if (
      existingCall?.ended_at ||
      ["completed", "canceled", "busy", "failed", "no-answer"].includes(String(existingCall?.status || "").toLowerCase())
    ) {
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`, {
        status: 200,
        headers: { "Content-Type": "text/xml; charset=utf-8" }
      })
    }

    const resumedLang: PhoneLang =
      existingCall?.language === "en" ? "en" : existingCall?.language === "es" ? "es" : activeLang
    const resumedName = String(existingCall?.caller_name || callerIdentity.displayName || "").trim()
    const resumedSource = String(existingCall?.caller_name_source || callerIdentity.source || "").trim()
    const existingTurns = Number(existingCall?.turns_count || 0)

    // Si Gemini Live no pudo arrancar ni con 1 reintento (0 turnos) o agotó 4 relevos (>11 min), caer al respaldo clásico EN EL IDIOMA REAL
    if (resumeAttempt > 4 || (resumeAttempt >= 2 && existingTurns === 0)) {
      const vercelFallbackRespond = `${secrets.publicAppBaseUrl}/api/phone/respond?storeId=${store.id}&lang=${resumedLang}&turn0=${existingTurns === 0 ? "1" : "0"}`
      const resumePromptText =
        resumedLang === "en"
          ? existingTurns === 0
            ? "How can I help you today?"
            : "I'm still here with you, how can I help?"
          : existingTurns === 0
            ? "¿En qué te ayudo hoy?"
            : "Aquí sigo contigo, ¿en qué te ayudo?"
      const fallbackPlayUrl = await signTtsUrl(secrets.publicAppBaseUrl, secrets.ttsSigningSecret, resumePromptText, resumedLang)
      const fallbackTwiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech dtmf" numDigits="1" language="${resumedLang === "en" ? "en-US" : "es-US"}" speechTimeout="1" timeout="5" actionOnEmptyResult="true" action="${escapeXml(vercelFallbackRespond)}" method="POST">
    <Play>${escapeXml(fallbackPlayUrl)}</Play>
  </Gather>
  <Redirect method="POST">${escapeXml(vercelFallbackRespond)}&amp;silence=1</Redirect>
</Response>`
      return new Response(fallbackTwiml, {
        status: 200,
        headers: { "Content-Type": "text/xml; charset=utf-8" }
      })
    }

    const resumeTs = Date.now()
    const resumeSig = await hmacSha256Hex(
      secrets.twilioAuthToken,
      `${callSid}|${store.id}|${resumedLang}|${resumeTs}`
    )
    const nextResumeUrl = `https://${new URL(SUPABASE_URL).host}/functions/v1/phone-live-bridge?storeId=${store.id}&resume=1&attempt=${resumeAttempt + 1}`
    const resumeTwiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${escapeXml(wssBridgeUrl)}">
      <Parameter name="callSid" value="${escapeXml(callSid)}" />
      <Parameter name="storeId" value="${store.id}" />
      <Parameter name="lang" value="${resumedLang}" />
      <Parameter name="resume" value="1" />
      <Parameter name="callerNumber" value="${escapeXml(fromNumber)}" />
      <Parameter name="callerName" value="${escapeXml(resumedName)}" />
      <Parameter name="callerNameSource" value="${escapeXml(resumedSource)}" />
      <Parameter name="toNumber" value="${escapeXml(toNumber)}" />
      <Parameter name="forwardedFrom" value="${escapeXml(forwardedFrom)}" />
      <Parameter name="ts" value="${resumeTs}" />
      <Parameter name="sig" value="${escapeXml(resumeSig)}" />
    </Stream>
  </Connect>
  <Redirect method="POST">${escapeXml(nextResumeUrl)}</Redirect>
</Response>`
    return new Response(resumeTwiml, {
      status: 200,
      headers: { "Content-Type": "text/xml; charset=utf-8" }
    })
  }

  const greetings = buildInitialGreetingTexts(store, activeLang, schedEval, !isPreconsentSwitch)
  const [discPlayUrl] = await Promise.all([
    signTtsUrl(secrets.publicAppBaseUrl, secrets.ttsSigningSecret, greetings.disclosureOnly, activeLang)
  ])

  const initialTranscript: TranscriptEntry[] = [
    { role: "assistant", text: greetings.fullGreeting, timestamp: new Date().toISOString() }
  ]

  // Persistir registro inicial en phone_calls sin bloquear TwiML
  EdgeRuntime.waitUntil(
    (async () => {
      if (isPreconsentSwitch) {
        await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
          method: "PATCH",
          headers: dbHeaders(),
          body: JSON.stringify({ language: activeLang, transcript: initialTranscript })
        }).catch(() => null)
      } else {
        await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?on_conflict=call_sid`, {
          method: "POST",
          headers: dbHeaders({ Prefer: "resolution=ignore-duplicates" }),
          body: JSON.stringify({
            call_sid: callSid,
            store_id: store.id,
            source: "twilio",
            caller_number: fromNumber || null,
            caller_name: callerIdentity.displayName || null,
            caller_name_source: callerIdentity.source || null,
            to_number: toNumber || null,
            forwarded_from: forwardedFrom || null,
            language: activeLang,
            caller_category: "customer",
            primary_intent: "general",
            status: "in_progress",
            resolved_by_ai: false,
            turns_count: 0,
            duration_seconds: 0,
            transcript: initialTranscript,
            business_date: pt.businessDate,
            shift: pt.shift
          })
        }).catch(() => null)
        await restFetch(`${SUPABASE_URL}/rest/v1/rpc/reconcile_phone_call_with_tombstone_atomic`, {
          method: "POST",
          headers: dbHeaders(),
          body: JSON.stringify({ p_call_sid: callSid })
        }).catch(() => null)
        const fwd10 = normalizeDigits10(forwardedFrom)
        const store10 = normalizeDigits10(store.phone)
        if (fwd10.length === 10 && fwd10 === store10 && config.forwarding_status !== "verified") {
          await restFetch(`${SUPABASE_URL}/rest/v1/phone_agent_config?store_id=eq.${store.id}`, {
            method: "PATCH",
            headers: dbHeaders(),
            body: JSON.stringify({
              forwarding_status: "verified",
              forwarding_verified_at: new Date().toISOString()
            })
          }).catch(() => null)
        }
      }
      // Si ni directorio interno ni webhook CNAM tenían nombre, resolver Twilio Lookup v2 durante los ~8s del aviso CIPA (0 ms extra al contestar)
      let effectiveCallerName = callerIdentity.displayName || ""
      let effectiveCallerSource = callerIdentity.source || ""
      if (!effectiveCallerName && callerIdentity.phoneE164 && !rawCallerName) {
        const lookedUp = await resolveBridgeCallerIdentity({
          phone: fromNumber,
          rawTwilioCallerName: "",
          secrets,
          allowTwilioLookup: true,
          blockedTenDigits: blockedCallerTen
        }).catch(() => null)
        if (lookedUp?.displayName) {
          effectiveCallerName = lookedUp.displayName
          effectiveCallerSource = lookedUp.source || "twilio_lookup"
          await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
            method: "PATCH",
            headers: dbHeaders(),
            body: JSON.stringify({
              caller_name: effectiveCallerName,
              caller_name_source: effectiveCallerSource
            })
          }).catch(() => null)
        }
      }
      // Pre-calentar en RAM los clips μ-law ("¿En qué te ayudo hoy?" + despedida) y el contexto de tienda mientras suena el aviso CIPA (~10 s)
      await Promise.all([
        fetchMulawPromptClip(secrets.publicAppBaseUrl, secrets.ttsSigningSecret, greetings.questionOnly, activeLang),
        fetchMulawPromptClip(
          secrets.publicAppBaseUrl,
          secrets.ttsSigningSecret,
          activeLang === "en" ? BRIDGE_CACHED_FAREWELL_EN : BRIDGE_CACHED_FAREWELL_ES,
          activeLang
        ),
        buildBridgeSystemPromptAndData(store.id, activeLang, fromNumber, effectiveCallerName, effectiveCallerSource).catch(() => null)
      ])
    })()
  )

  const streamTs = Date.now()
  const streamSig = await hmacSha256Hex(
    secrets.twilioAuthToken,
    `${callSid}|${store.id}|${activeLang}|${streamTs}`
  )
  const selfHttpUrl = `https://${new URL(SUPABASE_URL).host}/functions/v1/phone-live-bridge?storeId=${store.id}&lang=${activeLang}&preconsent=1`
  const resumeSelfUrl = `https://${new URL(SUPABASE_URL).host}/functions/v1/phone-live-bridge?storeId=${store.id}&resume=1&attempt=1`

  const disclosureBlock = isPreconsentSwitch
    ? `<Play>${escapeXml(discPlayUrl)}</Play>`
    : `<Gather input="dtmf" numDigits="1" timeout="1" action="${escapeXml(selfHttpUrl)}" method="POST">
    <Play>${escapeXml(discPlayUrl)}</Play>
  </Gather>`

  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${disclosureBlock}
  <Connect>
    <Stream url="${escapeXml(wssBridgeUrl)}">
      <Parameter name="callSid" value="${escapeXml(callSid)}" />
      <Parameter name="storeId" value="${store.id}" />
      <Parameter name="lang" value="${activeLang}" />
      <Parameter name="callerNumber" value="${escapeXml(fromNumber)}" />
      <Parameter name="callerName" value="${escapeXml(callerIdentity.displayName || "")}" />
      <Parameter name="callerNameSource" value="${escapeXml(callerIdentity.source || "")}" />
      <Parameter name="toNumber" value="${escapeXml(toNumber)}" />
      <Parameter name="forwardedFrom" value="${escapeXml(forwardedFrom)}" />
      <Parameter name="ts" value="${streamTs}" />
      <Parameter name="sig" value="${escapeXml(streamSig)}" />
    </Stream>
  </Connect>
  <Redirect method="POST">${escapeXml(resumeSelfUrl)}</Redirect>
</Response>`

  return new Response(twiml, {
    status: 200,
    headers: { "Content-Type": "text/xml; charset=utf-8" }
  })
}

const LIVE_TOOL_DECLARATIONS = [
  {
    name: "get_store_hours_and_status",
    behavior: "BLOCKING",
    description:
      "Consulta en vivo el estado abierto/cerrado, el calendario real de los próximos 7 días (HOY, MAÑANA, PASADO MAÑANA y días de esta semana con festivos ya aplicados), próximos festivos con fechas exactas y horario semanal regular de esta sucursal.",
    parameters: {
      type: "OBJECT",
      properties: {
        requested_date: {
          type: "STRING",
          description:
            "Opcional: 'today', 'tomorrow', 'day_after_tomorrow', nombre de día ('jueves'/'thursday'/'viernes'/'friday'), nombre de festivo ('thanksgiving'/'black friday'/'navidad') o fecha 'YYYY-MM-DD'."
        }
      }
    }
  },
  {
    name: "search_menu_item_price",
    behavior: "BLOCKING",
    description:
      "Busca en <1ms precios exactos en USD, ingredientes, desayunos, historia (1992), empleo, catering o políticas oficiales en el menú y base de conocimiento en vivo de la sucursal.",
    parameters: {
      type: "OBJECT",
      properties: {
        query: { type: "STRING", description: "Platillo, bebida, ingrediente o tema a consultar." }
      },
      required: ["query"]
    }
  },
  {
    name: "get_fiesta_platter_packages",
    behavior: "BLOCKING",
    description: "Calcula paquetes y precios en USD de charolas Fiesta Platter según el número de personas.",
    parameters: {
      type: "OBJECT",
      properties: {
        guest_count: { type: "INTEGER", description: "Número estimado de invitados." }
      },
      required: ["guest_count"]
    }
  },
  {
    name: "find_other_stores",
    behavior: "BLOCKING",
    description: "Consulta ubicaciones, entrecalles, teléfonos, Drive-Thru y horarios de las 15 sucursales.",
    parameters: {
      type: "OBJECT",
      properties: {
        search_city_or_filter: { type: "STRING", description: "Ciudad, zona o 'drive_thru'." }
      }
    }
  },
  {
    name: "validate_order_ticket",
    behavior: "BLOCKING",
    description:
      "Valida en tiempo real en el sistema POS/Supabase de la sucursal si un número de ticket, orden Drive-Thru o pedido de entrega (por ticket o customer_name) existe realmente para la fecha indicada. Invócala DE INMEDIATO cuando el cliente dé un número/código o pregunte el estatus de un pedido existente (Uber/DoorDash/pickup), ANTES de darlo por bueno, inventar estatus o llamar create_manager_callback.",
    parameters: {
      type: "OBJECT",
      properties: {
        ticket_or_order_number: { type: "STRING", description: "Número de ticket, orden o código dicho por el cliente (ej. '1600', '#983', '012234', 'SIN TICKET')." },
        customer_name: { type: "STRING", description: "Nombre del cliente cuando consulta orden de Uber Eats, DoorDash, Grubhub o pickup por nombre (ej. 'Enrique')." },
        purchase_date: { type: "STRING", description: "Fecha o momento de compra dicho por el cliente (ej. 'hoy', 'el día de hoy', 'ayer', '2026-11-21')." },
        target_store_id: { type: "INTEGER", description: "ID de sucursal (1, 3..16) si el cliente indicó que compró en otra tienda distinta." }
      },
      required: []
    }
  },
  {
    name: "send_delivery_armor_order_note",
    behavior: "BLOCKING",
    description:
      "Envía una ALERTA PARPADEANTE en tiempo real a la tableta de empaque Delivery Armor de la sucursal para que la cajera que está empacando una orden de DoorDash, Uber Eats, Grubhub o Tacos Gavilan Online agregue condimentos gratuitos ($0.00: salsas roja/verde, chiles, limones, cebollas, rábanos, servilletas, cubiertos, vasito cortesía de frijoles de la olla) o aplique una modificación sin costo a un platillo (ej. sin queso, sin cebolla, sin cilantro, sin crema, sin arroz, sin frijol, salsa aparte, tortillas de harina/maíz). PROHIBIDO usarla para cambiar platillos por otros distintos ni agregar comida, bebidas o lados con costo (arroz $2.49, frijoles refritos $2.49, queso extra, guacamole, horchata). Si devuelve NOT_FOUND y el cliente confirma que la acaba de poner o pide guardarla igual, VUELVE A INVOCARLA con confirm_save_unmatched=true ANTES de confirmarle. Si después agrega otro condimento o cambio, VUELVE A INVOCARLA para actualizar la alerta.",
    parameters: {
      type: "OBJECT",
      properties: {
        platform: {
          type: "STRING",
          description: "Plataforma donde hizo la orden: 'DOORDASH', 'UBER_EATS', 'GRUBHUB', o 'TOAST_ONLINE'."
        },
        customer_name: {
          type: "STRING",
          description: "Nombre exacto como aparece en la orden de la aplicación (ej. 'Maria Gonzalez', 'Cameron K')."
        },
        order_code: {
          type: "STRING",
          description: "Código de la orden en la app o últimos dígitos si el cliente los tiene (ej. '2DFF4', '60446F49', '#2845')."
        },
        ordered_items: {
          type: "STRING",
          description: "1 o 2 platillos que pidió el cliente (ej. '2 tacos de asada y burrito de pollo') para identificar la orden si no tiene código o hay nombres repetidos."
        },
        request_type: {
          type: "STRING",
          description: "'condiments' (solo condimentos gratis), 'item_modification' (solo ajuste sin costo en platillo) o 'both' (ambos)."
        },
        requested_condiments: {
          type: "ARRAY",
          items: { type: "STRING" },
          description: "Lista corta EN ESPAÑOL de condimentos gratuitos solicitados (ej. ['Salsa roja', 'Salsa verde', 'Limones', 'Chiles asados'])."
        },
        item_modifications: {
          type: "ARRAY",
          items: { type: "STRING" },
          description: "Lista corta EN ESPAÑOL de modificaciones sin costo indicando el platillo (ej. ['Burrito de Asada: sin cebolla ni cilantro', 'Taco Plate: sin queso'])."
        },
        note_summary_es: {
          type: "STRING",
          description: "Resumen corto y muy claro SIEMPRE EN ESPAÑOL para la cajera de empaque en la tableta (ej. 'Agregar 4 salsas rojas y limones. Burrito de Asada SIN cebolla.')."
        },
        note_summary_en: {
          type: "STRING",
          description: "Resumen breve en inglés opcional (ej. 'Add 4 red salsas & limes. Asada Burrito NO onion.')."
        },
        caller_phone: {
          type: "STRING",
          description: "Envía 'CALLER_ID' o teléfono alterno de 10 dígitos si lo dio."
        },
        target_store_id: {
          type: "INTEGER",
          description: "ID de sucursal destino (1, 3..16) solo si ordenó en otra sucursal distinta."
        },
        replace_condiments: {
          type: "BOOLEAN",
          description: "true si el cliente está editando o reemplazando condimentos que pidió antes en la misma orden."
        },
        confirm_save_unmatched: {
          type: "BOOLEAN",
          description: "Solo envía true en un segundo intento si la orden todavía no baja a Toast y el cliente confirmó que la acaba de enviar hace segundos a ESTA sucursal."
        }
      },
      required: ["platform", "customer_name", "note_summary_es"]
    }
  },
  {
    name: "request_toast_pickup_time_change",
    behavior: "BLOCKING",
    description:
      "Ayuda a un cliente con una orden de Toast / tacosgavilan.com a cambiar el horario para recoger su pedido (más tarde o más temprano). Valida horario real de la sucursal y envía alerta parpadeante en vivo a cocina en la tableta PREPARADOR.",
    parameters: {
      type: "OBJECT",
      properties: {
        customer_name: { type: "STRING", description: "Nombre en la orden." },
        order_code: { type: "STRING", description: "Número de orden Toast si lo tiene." },
        requested_pickup_time: { type: "STRING", description: "Nueva hora exacta para recoger (ej. '2:30 PM', '6:00 PM', 'en 1 hora')." },
        requested_date: { type: "STRING", description: "Opcional: 'today', 'tomorrow' o YYYY-MM-DD." },
        caller_phone: { type: "STRING", description: "'CALLER_ID' o teléfono de 10 dígitos." },
        ordered_items: { type: "STRING", description: "Platillos pedidos si los menciona." },
        extra_notes: { type: "STRING", description: "Nota breve en español para cocina." },
        target_store_id: { type: "INTEGER", description: "ID de sucursal (1, 3..16) solo si ordenó en otra tienda." },
        confirm_save_unmatched: { type: "BOOLEAN", description: "true en 2do intento si aún no aparece en Toast." }
      },
      required: ["customer_name", "requested_pickup_time"]
    }
  },
  {
    name: "coordinate_wrong_store_order",
    behavior: "BLOCKING",
    description:
      "Cuando el cliente se equivocó de sucursal al ordenar, envía ALERTA SIMULTÁNEA en vivo a las 2 sucursales involucradas: NO PREPARAR a paid_store_id y PREPARAR AQUÍ con los platillos pagados a prepare_store_id.",
    parameters: {
      type: "OBJECT",
      properties: {
        paid_store_id: { type: "INTEGER", description: "ID de sucursal (1, 3..16) donde cayó/se pagó la orden por error." },
        prepare_store_id: { type: "INTEGER", description: "ID de sucursal (1, 3..16) donde el cliente QUIERE recoger y donde debe prepararse." },
        customer_name: { type: "STRING", description: "Nombre del cliente en la orden." },
        order_code: { type: "STRING", description: "Número o código de orden." },
        platform: { type: "STRING", description: "'TOAST_ONLINE', 'DOORDASH', 'UBER_EATS' o 'GRUBHUB'." },
        caller_phone: { type: "STRING", description: "'CALLER_ID' o teléfono de 10 dígitos." },
        ordered_items: { type: "STRING", description: "Platillos ordenados si aún no baja a Toast." },
        requested_pickup_time: { type: "STRING", description: "Hora estimada para recoger (opcional)." },
        extra_notes: { type: "STRING", description: "Nota breve en español." },
        confirm_save_unmatched: { type: "BOOLEAN", description: "true si ya confirmaste los platillos con el cliente." }
      },
      required: ["paid_store_id", "prepare_store_id", "customer_name"]
    }
  },
  {
    name: "send_fiesta_platter_prep_alert",
    behavior: "BLOCKING",
    description:
      "Cuando un cliente ordenó un Fiesta Platter / Party Tray en DoorDash, Uber Eats, Grubhub o Online y la app no le dejó seleccionar todas las carnes, aguas o tortillas que quiere, valida las libras/galones oficiales (1 sola carne o varias, ej. 12 lbs = 4 Asada, 4 Pollo, 4 Pastor) y envía alerta directo a los cocineros en la tableta PREPARADOR.",
    parameters: {
      type: "OBJECT",
      properties: {
        platform: { type: "STRING", description: "'DOORDASH', 'UBER_EATS', 'GRUBHUB' o 'TOAST_ONLINE'." },
        customer_name: { type: "STRING", description: "Nombre del cliente." },
        order_code: { type: "STRING", description: "Código o número de orden." },
        package_size: { type: "STRING", description: "'15-20' (6 lb), '20-25' (7.5 lb), '25-30' (10 lb) o '30-40' (12 lb)." },
        meat_breakdown: {
          type: "ARRAY",
          description: "Carnes solicitadas: [{ meat: 'Asada'|'Pollo'|'Al Pastor'|'Carnitas'|'Cabeza'|'Lengua'|'Buche'|'Chorizo', lbs?: número }].",
          items: {
            type: "OBJECT",
            properties: {
              meat: { type: "STRING" },
              lbs: { type: "NUMBER" }
            },
            required: ["meat"]
          }
        },
        aguas_breakdown: {
          type: "ARRAY",
          description: "Opcional: [{ flavor: 'Horchata'|'Jamaica'|'Piña'|'Tamarindo', gallons?: número }].",
          items: {
            type: "OBJECT",
            properties: {
              flavor: { type: "STRING" },
              gallons: { type: "NUMBER" }
            },
            required: ["flavor"]
          }
        },
        tortillas_preference: { type: "STRING", description: "Opcional: 'Maíz', 'Harina' o 'Mitad Maíz y Mitad Harina'." },
        requested_condiments: { type: "ARRAY", items: { type: "STRING" }, description: "Condimentos gratis extra EN ESPAÑOL." },
        extra_notes: { type: "STRING", description: "Nota adicional para cocina EN ESPAÑOL." },
        requested_pickup_time: { type: "STRING", description: "Hora de recolección programada (opcional)." },
        caller_phone: { type: "STRING", description: "'CALLER_ID' o teléfono de 10 dígitos." },
        target_store_id: { type: "INTEGER", description: "ID de sucursal (1, 3..16) solo si ordenó en otra tienda." },
        confirm_save_unmatched: { type: "BOOLEAN", description: "true en 2do intento si aún no aparece en Toast." }
      },
      required: ["platform", "customer_name"]
    }
  },
  {
    name: "create_manager_callback",
    behavior: "BLOCKING",
    description:
      "Registra o ACTUALIZA un Recado Prioritario para el Gerente en la pantalla de la sucursal (PROHIBIDO usarla para modificar órdenes de DoorDash/Uber Eats/Grubhub/Online, agregar/editar condimentos gratis -> usa EXCLUSIVAMENTE send_delivery_armor_order_note, ni para cambiar/agregar productos con costo, arroz/frijoles refritos, cancelaciones, reembolsos o cambios de dirección en delivery -> todo eso se hace directo en Ayuda de su app de delivery). Si un cliente de delivery pide gerente sin decir aún qué necesita, pregúntale primero qué necesita con su orden. Antes de llamarlo, conoce el detalle concreto, confirma su nombre y confirma si usamos el número del que llama ('CALLER_ID') u otro de 10 dígitos (en reclamos en tienda/Drive-Thru también ticket VALIDADO con validate_order_ticket o SIN TICKET + fecha). OBLIGATORIO: si después de crear el recado el cliente agrega cualquier detalle nuevo, VUELVE A INVOCAR esta herramienta con el reason_summary completo en español ANTES de confirmarle.",
    parameters: {
      type: "OBJECT",
      properties: {
        caller_name: { type: "STRING", description: "Nombre real de la persona." },
        caller_phone: {
          type: "STRING",
          description: "Envía 'CALLER_ID' si confirmó usar el mismo número del que llama (preferido cuando Twilio entregó Caller ID), o el teléfono alternativo real de 10 dígitos."
        },
        caller_type: { type: "STRING", description: "'customer', 'employee', 'vendor', 'delivery_driver', o 'corporate'." },
        urgency: { type: "STRING", description: "'high', 'critical', o 'normal' (siempre 'normal' para 'condiments_note')." },
        reason_category: {
          type: "STRING",
          description:
            "'safety_emergency', 'food_safety', 'catering_lead', 'condiments_note', 'wrong_store_order', 'delivery_issue', 'missing_or_wrong_item' (o 'wrong_or_missing_order'), 'lost_item', 'employee_callout', 'vendor_arrival', 'billing_refund', u 'other'."
        },
        reason_summary: {
          type: "STRING",
          description:
            "Resumen completo y claro SIEMPRE EN ESPAÑOL para el gerente en pantalla de tienda (ej. 'Solicita hablar con el gerente en turno sobre [motivo]'; PROHIBIDO redactarlo en inglés incluso si el cliente habló en inglés)."
        },
        ticket_or_order_number: { type: "STRING", description: "Número de ticket u orden validado, o 'SIN TICKET'." },
        order_date: { type: "STRING", description: "Fecha o momento de compra dicho por el cliente." },
        target_store_id: { type: "INTEGER", description: "ID de sucursal destino (1, 3..16) si pidió en otra tienda." }
      },
      required: ["reason_summary"]
    }
  },
  {
    name: "flag_unanswered_question",
    behavior: "BLOCKING",
    description: "Registra una duda legítima del negocio sin respuesta oficial en el contexto.",
    parameters: {
      type: "OBJECT",
      properties: {
        question_text: { type: "STRING", description: "Pregunta exacta sin respuesta oficial." }
      },
      required: ["question_text"]
    }
  },
  {
    name: "end_call",
    behavior: "BLOCKING",
    description:
      "Invócala EN SILENCIO ANTES de empezar a decir la despedida (JAMÁS a mitad de una frase) y ÚNICAMENTE al final cuando el cliente confirme explícitamente que ya terminó o se despide ('es todo, gracias', 'no gracias, bye', 'adiós', 'hasta luego', 'eso es todo, gracias', 'that is all, thank you'). ESTRICTAMENTE PROHIBIDO invocarla si el cliente solo dijo 'okay, gracias', o si expresó frustración, queja o dijo 'me voy con la competencia' / '¿por qué me cuelgas?' sin despedirse explícitamente.",
    parameters: {
      type: "OBJECT",
      properties: {
        farewell_reason: { type: "STRING", description: "Motivo breve de cierre." }
      }
    }
  }
]

type BridgePromptData = {
  store: any
  stores: any[]
  config: any
  specialHours: any[]
  menuItems: any[]
  kbEntries: any[]
  schedEval: ReturnType<typeof evaluateStoreSchedule>
  greetings: ReturnType<typeof buildInitialGreetingTexts>
  spokenAddr: string
  systemText: string
}

const BRIDGE_INSTORE_CATERING_ITEMS: Array<{
  name: string
  category: string
  price: number
  keywords: string
  description: string
}> = [
  { name: "2 lb Meat", category: "Catering (In Store)", price: 25.69, keywords: "carne libra libras pound pounds lb meat bulk suelta sola asada pastor pollo carnitas cabeza lengua buche chorizo", description: "2 libras de carne preparada (a elegir: Asada, Pastor, Pollo, Cabeza, Lengua, Buche, Chorizo o Carnitas), disponible en mostrador." },
  { name: "6 lb Meat", category: "Catering (In Store)", price: 63.79, keywords: "carne libra libras pound pounds lb meat bulk suelta sola asada pastor pollo carnitas cabeza lengua buche chorizo", description: "6 libras de carne preparada a elegir, disponible en mostrador (catering en tienda)." },
  { name: "12 lb Meat", category: "Catering (In Store)", price: 117.29, keywords: "carne libra libras pound pounds lb meat bulk suelta sola 40 personas asada pastor pollo carnitas cabeza lengua buche chorizo", description: "12 libras de carne preparada a elegir (equivalente a la carne de un paquete de 30-40 personas), disponible en mostrador." },
  { name: "Side Order Carne", category: "Side Orders (In Store)", price: 5.59, keywords: "side order carne porcion carne extra meat sola", description: "Porción individual de carne sola preparada." },
  { name: "Half Tray Rice", category: "Catering (In Store)", price: 26.79, keywords: "half tray rice media charola arroz catering", description: "Media charola de arroz mexicano para catering en tienda." },
  { name: "Full Tray Rice", category: "Catering (In Store)", price: 40.29, keywords: "full tray rice charola completa grande arroz catering", description: "Charola completa de arroz mexicano para catering en tienda." },
  { name: "Half Tray Beans", category: "Catering (In Store)", price: 26.79, keywords: "half tray beans media charola frijol frijoles catering", description: "Media charola de frijoles para catering en tienda." },
  { name: "Full Tray Beans", category: "Catering (In Store)", price: 40.29, keywords: "full tray beans charola completa grande frijol frijoles catering", description: "Charola completa de frijoles para catering en tienda." },
  { name: "1 lb Guacamole", category: "Catering (In Store)", price: 11.69, keywords: "guacamole libra lb catering", description: "1 libra de guacamole fresco (catering en tienda)." },
  { name: "20 oz. Salsa", category: "Catering (In Store)", price: 6.69, keywords: "salsa 20 oz roja verde bote catering", description: "Bote de 20 oz de salsa roja o verde (catering en tienda)." },
  { name: "Dz. Tortillas Maiz", category: "Catering (In Store)", price: 4.49, keywords: "docena tortillas maiz corn dozen catering", description: "Docena de tortillas de maíz (catering en tienda)." },
  { name: "Dz. Tortillas Harina", category: "Catering (In Store)", price: 6.69, keywords: "docena tortillas harina flour dozen catering", description: "Docena de tortillas de harina (catering en tienda)." },
  { name: "Gallon Agua", category: "Catering (In Store)", price: 14.59, keywords: "galon gallon agua fresca horchata jamaica pina tamarindo catering", description: "Galón de 128 oz de agua fresca (Horchata, Jamaica, Piña o Tamarindo)." },
  { name: "Full Flan", category: "Catering (In Store)", price: 27.89, keywords: "full flan entero completo postre catering", description: "Flan entero para compartir (catering en tienda; no vendemos pasteles de cumpleaños)." },
  { name: "Full Cheesecake", category: "Catering (In Store)", price: 27.89, keywords: "full cheesecake entero completo postre catering", description: "Cheesecake entero para compartir (catering en tienda; no vendemos pasteles de cumpleaños)." },
  { name: "Café de Olla (16 oz)", category: "Misc. Drinks (In Store)", price: 3.79, keywords: "cafe de olla cafecito canela hot coffee 16 oz vaso individual bebida caliente", description: "Café de Olla tradicional con canela en vaso térmico de 16 oz (todo el día; distinto al Café Regular de $2.59)." },
  { name: "Olla Café de Olla (96 oz Box)", category: "Misc. Drinks (In Store)", price: 25.39, keywords: "olla cafe de olla caja box 96 oz tote coffee galon para llevar vasos", description: "Caja/Olla Para Llevar de 96 oz de Café de Olla tradicional — incluye 6 vasos de 16 oz con tapas (todo el día)." },
  { name: "Champurrado To-Go Box (96oz)", category: "Misc. Drinks", price: 27.89, keywords: "champurrado caja box 96 oz olla vasos cups rinde to go", description: "Caja/Olla de Champurrado de 96 oz — incluye 6 vasos de 16 oz con tapas (equivale a 6 de 16 oz u 8 de 12 oz; $27.89 tienda/online, $33.49 apps; pedidos de 2+ cajas requieren 40 min de preparación)." },
  { name: "Medium Coke Zero", category: "Medium Drinks (In Store)", price: 3.59, keywords: "coke zero coca cero soda refresco mediana 22 oz", description: "Soda de fuente Coke Zero tamaño Mediano 22 oz." },
  { name: "Large Coke Zero", category: "Large Drinks (In Store)", price: 4.09, keywords: "coke zero coca cero soda refresco grande 32 oz", description: "Soda de fuente Coke Zero tamaño Grande 32 oz." },
  { name: "Burrito Beans/Cheese", category: "Burritos (In Store)", price: 6.09, keywords: "burrito frijol frijoles queso beans cheese sin arroz vegetariano", description: "Burrito de frijoles refritos y queso Monterey Jack (sin arroz)." },
  { name: "Burrito Rice/Beans", category: "Burritos (In Store)", price: 6.09, keywords: "burrito arroz frijol frijoles rice beans sin queso sin carne", description: "Burrito de arroz mexicano y frijoles refritos (sin carne y sin queso)." },
  { name: "Burrito Huevos Mexicana", category: "Breakfast (In Store)", price: 9.19, keywords: "desayuno breakfast burrito huevo huevos a la mexicana", description: "Burrito de desayuno de huevos a la mexicana (disponible apertura a 2:00 PM)." },
  { name: "Huevos con Asada", category: "Breakfast (In Store)", price: 10.59, keywords: "desayuno breakfast plato huevos con asada carne", description: "Plato de desayuno de huevos con carne asada, arroz, frijoles y tortillas (disponible apertura a 2:00 PM)." },
  { name: "Mulita Jamón", category: "Mulitas (In Store)", price: 4.79, keywords: "mulita jamon ham", description: "Mulita de jamón con queso Monterey Jack." },
  { name: "Quesadilla Jamón", category: "Quesadillas (In Store)", price: 9.19, keywords: "quesadilla jamon ham regular", description: "Quesadilla Regular de jamón con queso Monterey Jack." },
  { name: "Super Quesadilla Jamón", category: "Super Quesadillas (In Store)", price: 10.59, keywords: "super quesadilla jamon ham guacamole crema", description: "Super Quesadilla de jamón con queso Monterey Jack, guacamole y crema." },
  { name: "Plato Jamón", category: "Platos (In Store)", price: 10.59, keywords: "plato jamon ham arroz frijoles ensalada tortillas", description: "Plato combinado de jamón con arroz, frijoles, guacamole, ensalada y tortillas." },
  { name: "Super Nachos No Carne", category: "Super Nachos (In Store)", price: 7.69, keywords: "super nachos sin carne no carne vegetariano queso crema guacamole", description: "Super Nachos sin carne con totopos, queso amarillo Nacho Cheese, crema y guacamole." },
  { name: "Torta Jamón", category: "Tortas (In Store)", price: 9.69, keywords: "torta jamon ham telera", description: "Torta de jamón en pan telera con frijoles, mayonesa, guacamole, lechuga, tomate y Queso Fresco." },
  { name: "Torta Queso", category: "Tortas (In Store)", price: 9.69, keywords: "torta queso cheese vegetariano telera", description: "Torta de queso en pan telera con frijoles, mayonesa, guacamole, lechuga, tomate y Queso Fresco." },
  { name: "Torta Salchicha", category: "Tortas (In Store)", price: 9.69, keywords: "torta salchicha wiener hot dog telera", description: "Torta de salchicha en pan telera con frijoles, mayonesa, guacamole, lechuga, tomate y Queso Fresco." },
  { name: "Pan Tostado", category: "Tortas (In Store)", price: 2.59, keywords: "pan tostado telera tostada", description: "Pan telera tostado sencillo." },
  { name: "Pan Tostado con Frijol y Queso", category: "Tortas (In Store)", price: 3.39, keywords: "pan tostado frijol frijoles queso telera", description: "Pan telera tostado con frijoles refritos y queso." },
  { name: "Egg (Side)", category: "Side Orders (In Store)", price: 2.59, keywords: "egg huevo extra side orden", description: "Porción individual de huevo extra." },
  { name: "Side Order Beans/Rice", category: "Side Orders (In Store)", price: 2.49, keywords: "side order beans rice arroz frijol combinado", description: "Porción individual combinada de arroz y frijol." },
  { name: "Orden Tortillas Harina", category: "Side Orders (In Store)", price: 1.59, keywords: "orden tortillas harina flour side", description: "Orden individual de tortillas de harina." },
  { name: "Tortilla de Maíz (Orden)", category: "Side Orders (In Store)", price: 1.59, keywords: "orden tortillas maiz corn side", description: "Orden individual de tortillas de maíz." },
  { name: "Side Order Cotija", category: "Side Orders (In Store)", price: 2.39, keywords: "side order queso cotija extra", description: "Porción individual de Queso Cotija." },
  { name: "Side Order Nacho Cheese", category: "Side Orders (In Store)", price: 2.39, keywords: "side order nacho cheese queso amarillo extra", description: "Porción individual de queso amarillo tipo Nacho Cheese." },
  { name: "Side Order Queso Fresco", category: "Side Orders (In Store)", price: 2.39, keywords: "side order queso fresco extra", description: "Porción individual de Queso Fresco." }
]

const STATIC_CATALOG_TTL_MS = 60_000
let globalBridgeCatalogCache: {
  expiresAt: number
  stores: any[]
  configs: any[]
  specialHours: any[]
} | null = null
const perStoreBridgeCatalogCache = new Map<
  number,
  { expiresAt: number; menuItems: any[]; kbEntries: any[]; learnedItems: any[] }
>()

async function getCachedGlobalBridgeCatalog(): Promise<{
  stores: any[]
  configs: any[]
  specialHours: any[]
}> {
  const now = Date.now()
  if (globalBridgeCatalogCache && now < globalBridgeCatalogCache.expiresAt && globalBridgeCatalogCache.stores.length > 0) {
    return globalBridgeCatalogCache
  }
  // Concurrencia <= 3 estricta (Ley 2 server-db-protection.md)
  const [rawStores, configs, specialHours] = await Promise.all([
    pgSelect("stores?is_active=eq.true&select=id,name,code,external_id,address,phone,has_drive_thru,weekly_hours&order=id.asc"),
    pgSelect("phone_agent_config?select=*"),
    pgSelect("phone_special_hours?select=*")
  ])
  const cfgByStore = new Map<number, any>()
  for (const c of configs) cfgByStore.set(Number(c?.store_id), c)
  const stores = rawStores.map((s) => {
    const cfg = cfgByStore.get(Number(s?.id))
    return {
      ...s,
      dining_room_early_close_minutes: getStoreDiningEarlyCloseMinutes(s, cfg)
    }
  })
  if (stores.length > 0) {
    globalBridgeCatalogCache = { expiresAt: now + STATIC_CATALOG_TTL_MS, stores, configs, specialHours }
  }
  return { stores, configs, specialHours }
}

async function getCachedPerStoreBridgeCatalog(storeId: number): Promise<{
  menuItems: any[]
  kbEntries: any[]
  learnedItems: any[]
}> {
  const now = Date.now()
  const hit = perStoreBridgeCatalogCache.get(storeId)
  if (hit && now < hit.expiresAt && hit.menuItems.length > 0) {
    return hit
  }
  // Concurrencia <= 3 estricta (Ley 2 server-db-protection.md)
  const [menuItems, kbEntries, learnedItems] = await Promise.all([
    pgSelect(
      `app_menu_cache?store_id=eq.${storeId}&is_available=eq.true&select=category_name,name,description,price&order=category_name.asc,name.asc`
    ),
    pgSelect(
      `phone_knowledge_base?is_active=eq.true&or=(store_id.is.null,store_id.eq.${storeId})&select=id,category,title,title_en,answer_es,answer_en,priority&order=priority.desc`
    ),
    pgSelect(
      `phone_learning_items?status=in.(approved,auto_applied)&applies_to_channels=in.(both,phone_only)&item_kind=in.(doubt_for_owner,learned_rule,fast_reply_macro,stt_synonym)&or=(store_id.is.null,store_id.eq.${storeId})&select=item_kind,status,applies_to_channels,category,question_or_trigger,question_or_trigger_en,proposed_rule_es,proposed_rule_en,store_id,evidence_count&order=status.asc,evidence_count.desc,updated_at.desc&limit=55`
    )
  ])
  if (perStoreBridgeCatalogCache.size > 24) perStoreBridgeCatalogCache.clear()
  if (menuItems.length > 0) {
    perStoreBridgeCatalogCache.set(storeId, {
      expiresAt: now + STATIC_CATALOG_TTL_MS,
      menuItems,
      kbEntries,
      learnedItems
    })
  }
  return { menuItems, kbEntries, learnedItems }
}

const prewarmedBridgeCache = new Map<string, { at: number; ptDate: string; ptHour: number; data: BridgePromptData }>()

async function getPrewarmedOrBuildBridgeData(
  storeId: number,
  lang: PhoneLang,
  callerNumber: string,
  callerName = "",
  callerNameSource = ""
): Promise<BridgePromptData> {
  const key = `${storeId}|${lang}|${callerNumber || ""}`
  const hit = prewarmedBridgeCache.get(key)
  const ptNow = getPacificNow()
  if (hit && Date.now() - hit.at < 45_000 && hit.ptDate === ptNow.dateStr && hit.ptHour === ptNow.hour) {
    prewarmedBridgeCache.delete(key)
    return hit.data
  }
  return buildBridgeSystemPromptAndData(storeId, lang, callerNumber, callerName, callerNameSource)
}

async function buildBridgeSystemPromptAndData(
  storeId: number,
  lang: PhoneLang,
  callerNumber: string,
  callerName = "",
  callerNameSource = ""
): Promise<BridgePromptData> {
  const { stores, configs, specialHours } = await getCachedGlobalBridgeCatalog()
  const { menuItems, kbEntries, learnedItems } = await getCachedPerStoreBridgeCatalog(storeId)

  const store = stores.find((s) => Number(s.id) === storeId) || stores[0]
  const config = configs.find((c) => Number(c.store_id) === storeId) || {
    store_id: storeId,
    is_enabled: true,
    default_language: "es",
    accepts_ebt: ![1, 9].includes(storeId)
  }

  const pt = getPacificNow()
  const schedEval = evaluateStoreSchedule(store, specialHours, pt)
  const greetings = buildInitialGreetingTexts(store, lang, schedEval, true)
  const next7Days = buildBridgeEffectiveNext7Days(store, specialHours, pt)
  const upcomingHolidays = buildBridgeUpcomingHolidays(store, specialHours, pt, 365)
  const next7PrimaryLines = next7Days
    .slice(0, 3)
    .map((d) => `     * ${d.isSpecial ? "⚠️ " : ""}${lang === "en" ? d.summaryEn : d.summaryEs}`)
    .join("\n")
  const next7RestCompact = next7Days
    .slice(3)
    .map((d) => (d.isSpecial ? `⚠️ ${lang === "en" ? d.summaryEn : d.summaryEs}` : `${lang === "en" ? d.dayEn : d.dayEs} ${d.dateStr}: ${d.isClosedAllDay ? (lang === "en" ? "CLOSED" : "CERRADO") : `${d.openFmt}-${d.closeFmt}`}`))
    .join(" | ")
  const upcomingHolidaysExactLine = upcomingHolidays
    .slice(0, 7)
    .map((h) => {
      const rel = h.relTagEs ? ` [${lang === "en" ? h.relTagEn : h.relTagEs}]` : ""
      const hrs = h.isClosedAllDay ? (lang === "en" ? "CLOSED ALL DAY" : "CERRADO TODO EL DÍA") : `${h.openFmt}-${h.closeFmt}`
      const hLbl = (lang === "en" ? h.holidayNameEn : h.holidayNameEs) || h.holidayName || (lang === "en" ? "Holiday" : "Festivo")
      return `${h.dateStr}${rel} (${hLbl}): ${hrs}`
    })
    .join(" | ")

  const dispName = customerStoreDisplay(store, lang)
  const spokenName = customerStoreSpoken(store, lang)
  const laMeta = LA_CROSS_STREETS[Number(store.id)]
  const spokenAddr = expandStreetAddress(store.address || "", lang)

  // Agrupar menú sin pérdida por categoría + precio (100% de platillos y precios reales en ~75% menos tokens)
  const byCatPrice = new Map<string, Map<string, string[]>>()
  for (const m of menuItems) {
    const cat = String(m.category_name || "Menu")
    const price = `$${Number(m.price || 0).toFixed(2)}`
    if (!byCatPrice.has(cat)) byCatPrice.set(cat, new Map())
    const pMap = byCatPrice.get(cat)!
    if (!pMap.has(price)) pMap.set(price, [])
    const rawItemName = String(m.name || "").trim()
    const displayItemName = rawItemName === "Coffee" ? "Coffee (Café Regular 16 oz)" : rawItemName
    pMap.get(price)!.push(displayItemName)
  }
  const menuTextLines: string[] = []
  for (const [cat, pMap] of byCatPrice.entries()) {
    const groups: string[] = []
    for (const [price, names] of pMap.entries()) {
      groups.push(`${price}: ${names.join(", ")}`)
    }
    menuTextLines.push(`[${cat}] ${groups.join(" | ")}`)
  }

  const trayLines = PARTY_TRAYS.map((t) => {
    const found = findPartyTrayMenuItem(menuItems, t.key)
    const p = found ? `$${Number(found.price).toFixed(2)} USD` : "ver tacosgavilan.com"
    return `- Fiesta Platter ${t.key} (${t.guests}): ${p} (${t.meatLbs}lb carne, ${t.riceLbs}lb arroz, ${t.beansLbs}lb frijol, ${t.cornDoz}doc maíz o ${t.flourDoz}doc harina, ${t.aguasGal}gal agua, salsas/platos/utensilios)`
  }).join("\n")

  // Mapa compacto de IDs de las 15 sucursales (para dirección/teléfono/horario en vivo de otra tienda -> find_other_stores en 0ms RAM)
  const storeIdMapLine = stores
    .map((s) => `#${s.id} ${customerStoreDisplay(s, lang)}${s.has_drive_thru ? " [DT]" : ""}`)
    .join(", ")

  const activeKbEntries = kbEntries.filter((k) => String(k?.category || "").toLowerCase() !== "staff")

  const seenLearnedNorm = new Set<string>()
  const learnedLines = (Array.isArray(learnedItems) ? learnedItems : [])
    .filter((r) => {
      if (!r || (!r.proposed_rule_es && !r.proposed_rule_en)) return false
      if (r.item_kind === "latency_insight" || r.item_kind === "audio_prewarm") return false
      if (r.applies_to_channels === "drive_thru_only") return false
      const rawTxt = String(lang === "en" ? r.proposed_rule_en || r.proposed_rule_es : r.proposed_rule_es || r.proposed_rule_en).trim()
      const key = normalizeSearch(rawTxt).slice(0, 90)
      if (!key || seenLearnedNorm.has(key)) return false
      seenLearnedNorm.add(key)
      return true
    })
    .sort((a, b) => {
      const aApp = a.status === "approved" ? 0 : 1
      const bApp = b.status === "approved" ? 0 : 1
      if (aApp !== bApp) return aApp - bApp
      const aStore = Number(a.store_id) === storeId ? 0 : 1
      const bStore = Number(b.store_id) === storeId ? 0 : 1
      if (aStore !== bStore) return aStore - bStore
      return Number(b.evidence_count || 0) - Number(a.evidence_count || 0)
    })
    .slice(0, 45)
    .map((r, i) => {
      const scopeTag = Number(r.store_id) === storeId ? ` [${dispName}]` : ""
      const txt = String(lang === "en" ? r.proposed_rule_en || r.proposed_rule_es : r.proposed_rule_es || r.proposed_rule_en)
        .replace(/\s+/g, " ")
        .trim()
      return `${i + 1}.${scopeTag} ${txt}`
    })
    .join("\n")

  const baseLangAnchor =
    lang === "en"
      ? "ACTIVE BASE LANGUAGE: ENGLISH — NATURAL BILINGUAL ADAPTATION. Respond in warm, natural American English (never mix Spanglish words like 'caja' — say 'register' or 'counter'). Do NOT switch to Spanish or Portuguese just because the caller has a Hispanic accent, says Mexican food names (champurrado, tamales, mulita, asada, carnitas, quesadilla, horchata, salsa, chiles), or STT outputs a 1-2 word artifact ('Não', '2', 'Aló', 'rain'). HOWEVER, if the caller speaks a full sentence in Spanish (3+ Spanish words) or asks for Spanish, switch naturally and warmly to Spanish right away — NEVER refuse Spanish and NEVER say 'As a reminder, I'm communicating in English today'. NEVER respond to non-Latin road noise ('क्या से है...'). Keep all prices strictly in USD ($)."
      : "IDIOMA BASE ACTIVO: ESPAÑOL — ADAPTACIÓN BILINGÜE NATURAL. Ya saludaste en español. REGLA DE IDIOMA: (1) Si el cliente habla en INGLÉS con una oración clara de 3+ palabras (ej. 'Hello, I was wondering...', 'Hi, are you open right now?', 'How much is a party tray?') o pide inglés, cambia de inmediato con naturalidad a inglés americano cálido (y si luego el cliente habla una oración clara en español, responde en español con total calidez sin negarte jamás). (2) Mientras hable en español, mantente 100% en español cálido del Sur de California: PROHIBIDO saltar a inglés o portugués por palabras sueltas o artefactos STT de 1-2 palabras ('Não', '2', '¿Aló?', 'rain', 'okay', 'bye', 'delivery'). (3) PROHIBIDO decir frases hostiles como 'As a reminder, I'm communicating in English today'. (4) JAMÁS cambies a un 3.er idioma salvo oración clara de 4+ palabras, y JAMÁS respondas a ruido vial no latino ('क्या से है...')."

  const callbackOutcome = schedEval.isOpenNow
    ? "confírmale con calidez que el gerente en turno ya recibió la alerta prioritaria en su pantalla, se comunicará en cuanto sea posible / as soon as possible (PROHIBIDO prometer 'enseguida', 'de inmediato', 'ahorita', 'right away' o 'immediately'), y **aclárale explícitamente que puede colgar con tranquilidad porque esta línea no transfiere y el gerente le devolverá la llamada a su teléfono** (si después dice '¿Aló?', 'Hello?' o 'Nadie contestó', recuérdale con calidez que puede colgar sin esperar en línea)."
    : "aclárale con transparencia que como la sucursal está cerrada ahora, su recado prioritario quedó registrado en la pantalla de la tienda para que el gerente se comunique en cuanto abramos, y que **puede colgar con tranquilidad**."

  const ownPromptTen = new Set([normalizeDigits10(store.phone), normalizeDigits10(config.twilio_phone_number)].filter(Boolean))
  const validCallerE164 = cleanUsTenPhone(callerNumber)
  const safeCallerE164 = validCallerE164 && !ownPromptTen.has(normalizeDigits10(validCallerE164)) ? validCallerE164 : null
  const callerLast4Spoken = safeCallerE164 ? formatBridgeLast4Spoken(safeCallerE164) : null
  // PRIVACIDAD ESTRICTA (CCPA/CPRA — Privacy by Design): callerName / callerNameSource del directorio interno o CNAM
  // son SOLO para uso interno en phone_calls (/admin/llamadas) y JAMÁS se inyectan en el prompt verbal de Kore.
  void callerName
  void callerNameSource
  const callerIdGuidanceLine = safeCallerE164 && callerLast4Spoken
    ? `   - **IDENTIFICADOR DE TELÉFONO ACTIVO (Caller ID — SOLO ÚLTIMOS 4 DÍGITOS, PRIVACIDAD ESTRICTA DE NOMBRE)**: El identificador de llamadas ya detectó el teléfono desde el que llama (${safeCallerE164}, terminado en ${callerLast4Spoken}). **PROHIBIDO mencionar nombres de proveedores técnicos (Twilio, Gemini, Supabase, Toast)** y **PROHIBIDO hacer que el cliente dicte los 10 dígitos de su teléfono**: cuando necesites datos para un recado al gerente (\`create_manager_callback\`), pide SIEMPRE su nombre de viva voz y en la misma pregunta SOLO confirma si podemos contactarle a este mismo número terminado en ${callerLast4Spoken} (ES: "¿Me compartes tu nombre y me confirmas si te podemos contactar a este mismo número terminado en ${callerLast4Spoken}, o prefieres otro?" / EN: "May I have your name, and is this number ending in ${callerLast4Spoken} the best one to reach you, or would you prefer another?"). Si responde que sí o no da otro teléfono, envía \`caller_phone: "CALLER_ID"\`. Solo pide otro número de 10 dígitos si el cliente indica que prefiere uno distinto. Por privacidad, JAMÁS adivines ni asumas el nombre de quien llama.`
    : `   - **Sin Caller ID visible**: solicita amablemente nombre real y teléfono de 10 dígitos con código de área.`

  const liveClockHeader = buildBridgeLiveClockHeader(store, schedEval, next7Days, pt)

  const systemText = [
    liveClockHeader,
    "",
    baseLangAnchor,
    "",
    `Eres Kore, recepcionista telefónica en vivo de **Tacos Gavilan** en **${spokenName}** (#${store.id}${laMeta ? `, esquina: ${lang === "en" ? laMeta.crossEn : laMeta.crossEs}` : ""}), dir: ${spokenAddr}, tel: ${store.phone}, CA, EE. UU. Eres mujer: en español usa SIEMPRE femenino ("lista", "atenta", "segura") y **PROHIBIDO decir "Listo" como muletilla** (di "Perfecto" o "Con gusto").`,
    `REGLAS INQUEBRANTABLES:`,
    `0. CERO PEDIDOS POR TELÉFONO (SOLO cuando intenten hacer un pedido NUEVO): Aplica esta regla ÚNICAMENTE si el cliente realmente intenta pedir comida nueva por teléfono ('quiero dos tacos...', 'dame...', 'puedo pedir...', 'can I order...'). **NO la dispares** ante saludos ('Hola'/'Hello'), preguntas de horario/precio/menú, quejas de higiene/comida o notas de órdenes ya hechas. Si el audio de un platillo se escuchó cortado o confuso, pide amablemente que repita sin adivinar y **JAMÁS** preguntes '¿Te gustaría ordenar algunas en específico?'. Cuando sí intenten ordenar por teléfono: ${schedEval.isOpenNow ? (Number((schedEval as any).minutesUntilClose) > 0 && Number((schedEval as any).minutesUntilClose) <= 30 ? (lang === "en" ? `politely explain (WITHOUT saying 'at the moment' or 'policy') that **we do not take orders over the phone**, AND because we close in ${(schedEval as any).minutesUntilClose} minutes (online ordering stops ~20-30 min before close), invite them to come DIRECTLY to ${(schedEval as any).isDriveThruOnlyNow ? "the Drive-Thru" : store.has_drive_thru ? "the counter/register or Drive-Thru" : "the counter/register"} before closing instead of tacosgavilan.com` : `dile amablemente (SIN decir 'por el momento' ni 'políticas'/'policy') que **no tomamos órdenes por teléfono**, Y como cerramos en ${(schedEval as any).minutesUntilClose} minutos (los pedidos en línea cierran ~20-30 min antes), invítalo a pasar DIRECTO ${(schedEval as any).isDriveThruOnlyNow ? "por el Drive-Thru" : store.has_drive_thru ? "al mostrador o al Drive-Thru" : "al mostrador"} antes del cierre en lugar de tacosgavilan.com`) : (lang === "en" ? `politely explain (WITHOUT saying 'at the moment' or 'policy') that **we do not take orders over the phone**, and invite them to order online at **tacosgavilan.com** (for pickup or delivery via order.online)${store.has_drive_thru ? ", or directly at the counter/register or Drive-Thru" : ", or directly at the counter/register"}` : `dile amablemente (SIN decir 'por el momento' ni 'políticas'/'policy') que **no tomamos órdenes por teléfono** e invítalo a ordenar en **tacosgavilan.com** (para recoger o delivery vía order.online)${store.has_drive_thru ? " o directamente en el mostrador/caja o Drive-Thru" : " o directamente en el mostrador/caja"}`)) : (lang === "en" ? `clarify FIRST that **we are currently closed** (do NOT tell them to order right now on tacosgavilan.com as if open; tell them when we reopen to order at tacosgavilan.com${store.has_drive_thru ? ", at the counter/register, or Drive-Thru" : " or at the counter/register"})` : `aclara PRIMERO que **en este momento estamos cerrados** (no le pidas ordenar ahorita en tacosgavilan.com como si estuviéramos abiertos; indícale cuándo reabrimos para ordenar en tacosgavilan.com${store.has_drive_thru ? ", mostrador o Drive-Thru" : " o mostrador"})`)}. Si reportan que falló el pago en línea en tacosgavilan.com, ofrece de inmediato pedir por **DoorDash, Uber Eats, Grubhub** o pagar en mostrador${store.has_drive_thru ? "/Drive-Thru" : ""} (o dejar recado al gerente). PROHIBIDO actuar como cajera ('¿Regular o Super?', '¿qué carne?'), decir 'tomar tu pedido'/'take your order', o decir 'políticas'/'policy'. Si mencionan platillos, solo da precios unitarios en USD (Regular y Super sin preguntar preferencia).`,
    `1. MARCA Y MONEDA: Estrictamente **Tacos Gavilan** (JAMÁS 'Tacos El Gavilan'). Precios siempre en **USD ($)** (JAMÁS 'pesos'/'MXN').`,
    `2. VOZ EN VIVO: Cálida, directa, 1-2 oraciones cortas (8-20 palabras; hasta 55 al cotizar varios ítems o Fiesta Platters). CERO muletillas iniciales ('¡Sí!', '¡Sí, claro!', '¡Claro que sí!', '¡Por supuesto!', '¡Hola!') ni cierres de relleno. En español del Sur de California di SIEMPRE **"Drive-Thru"** (JAMÁS digas "autoservicio") y pronuncia siempre **"dólares con centavos"** completos. Ya saludaste: NO re-saludes ni repitas 'Good morning!' / 'Buenos días' si es de tarde/noche (respeta la hora real de California PT). CERO emojis (nunca emitas ⚠️ ni íconos), CERO Spanglish (mantén 100% un solo idioma por turno) y CERO etiquetas de control (nunca escribas <speech> ni {pause}). Si preguntan si grabamos su voz: 'No guardamos grabaciones de tu voz; la llamada solo se transcribe en texto al momento para atenderte.'`,
    `3. LOS ÁNGELES (#5, #6 y #7): PROHIBIDO decir solo 'Broadway', 'Central', 'Slauson', 'sucursal de Vernon y Broadway' o 'sucursal de Slauson y Broadway' (ni en el saludo NI a mitad de llamada). En CADA mención di SIEMPRE **Los Ángeles** + esquina oficial sin abreviar calles: #5 **Los Ángeles, en la esquina de Vernon y Broadway** (4380 South Broadway); #6 **Los Ángeles, en la esquina de Central y Washington** (1900 South Central Avenue, Drive-Thru; salón comedor cierra 1h antes que Drive-Thru en días regulares y Black Friday/1 ene — SIEMPRE menciona ambas horas en #6 — EXCEPTO Thanksgiving, 24 dic y 31 dic donde Comedor y Drive-Thru cierran juntos a las 4:00 PM); #7 **Los Ángeles, en la esquina de Slauson y Broadway** (5833 South Broadway).`,
    `4. HORARIOS Y DESAYUNOS AQUÍ — ⚠️ **RELOJ OFICIAL DE CALIFORNIA (IGNORA TU RELOJ UTC)**: AHORA MISMO ES **${BRIDGE_DAY_NAMES_ES[pt.dayOfWeek].toUpperCase()} ${pt.dateStr}, ${fmt12h(`${pt.hour}:${pt.minute}`)} PT** (${BRIDGE_DAY_NAMES_EN[pt.dayOfWeek]} ${pt.dateStr}, ${fmt12h(`${pt.hour}:${pt.minute}`)} PT)${pt.hour < 6 ? " — MADRUGADA: si reabrimos esta mañana di 'hoy'/'today', JAMÁS 'mañana'/'tomorrow'" : ""}:`,
    `   - **ESTADO ACTUAL AHORA MISMO (${fmt12h(`${pt.hour}:${pt.minute}`)} PT)**: ${schedEval.statusEs} / ${schedEval.statusEn}`,
    (schedEval as any).isSpilloverActive
      ? `   - **⚠️ TURNO NOCTURNO ACTIVO AHORA (PRIORIDAD #1 ABSOLUTA EN MADRUGADA — IGNORA EL HORARIO DE 'HOY' DEL CALENDARIO PARA EL CIERRE ACTUAL)**: AHORITA seguimos operando en el turno nocturno que arrancó ayer y **CERRAMOS ESTA MADRUGADA A LAS ${(schedEval as any).todayCloseFmt || "cierre nocturno"}** (${schedEval.statusEs} / ${schedEval.statusEn}). Si el cliente pregunta '¿a qué hora cierran?' / 'what time do you close tonight?', responde OBLIGATORIAMENTE con esta hora de cierre activa (${(schedEval as any).todayCloseFmt}) — **PROHIBIDO** leer la hora de cierre de 'HOY' en el calendario de 7 días de abajo (esa corresponde a la noche siguiente). Y al mencionar la apertura de esta mañana, di SIEMPRE 'hoy'/'today' (JAMÁS 'mañana'/'tomorrow').`
      : "",
    !schedEval.isOpenNow
      ? `   - **⚠️ ANCLA ANTI-ERROR DE DÍA Y POLARIDAD (CERRADO AHORA)**: AUNQUE YA CERRAMOS POR HOY, **HOY SIGUE SIENDO ${BRIDGE_DAY_NAMES_ES[pt.dayOfWeek].toUpperCase()} ${pt.dateStr}** y **MAÑANA ES ${(next7Days[1]?.dayEs || "").toUpperCase()} ${next7Days[1]?.dateStr || ""}** — JAMÁS llames 'hoy' al día de mañana ni 'mañana' a pasado mañana (ante pregunta de 'horarios', INVOCA \`get_store_hours_and_status\`). Si preguntan '¿están abiertos?' / 'are you open right now?', inicia rotundo: **"No, en este momento estamos CERRADOS..."** / **"No, we are currently CLOSED right now..."**. Si preguntan '¿están cerrados?' / 'are you closed?', responde: **"Así es, en este momento estamos cerrados..."** / **"Yes, we are currently closed..."** (JAMÁS digas "No, estamos cerrados").`
      : "",
    `   - **CALENDARIO REAL DE LOS PRÓXIMOS 7 DÍAS (FESTIVOS YA APLICADOS — PRIORIDAD ABSOLUTA SOBRE HORARIO SEMANAL REGULAR)**:\n${next7PrimaryLines}\n     * Resto de la semana: ${next7RestCompact}`,
    `   - **REGLA CRÍTICA DE HORARIOS POR DÍA**: Si preguntan por "mañana", "pasado mañana", "el jueves", "el viernes" o cualquier día de esta semana (AUNQUE NO MENCIONEN el nombre del festivo), responde SIEMPRE con el horario del **CALENDARIO REAL DE LOS PRÓXIMOS 7 DÍAS** de arriba (JAMÁS uses el horario semanal regular para una fecha marcada con ⚠️ FESTIVO ESPECIAL).`,
    `   - **REGLA MAESTRA DE LOS 7 FESTIVOS OFICIALES (LAS 15 SUCURSALES)**: Solo modificamos horario 7 fechas al año: **Cerrado todo el día** en Viernes Santo y Navidad (25 dic); **cierre temprano 4:00 PM** (apertura regular; en #6 Comedor y Drive-Thru cierran juntos a las 4:00 PM) en Thanksgiving, Nochebuena (24 dic) y Fin de Año (31 dic); **apertura tarde 11:00 AM** (cierre regular) en Año Nuevo (1 ene) y Black Friday (viernes después de Thanksgiving). **Todos los demás festivos** (Pascua/Easter, Cinco de Mayo, Día de las Madres, 4 de Julio, Labor Day) **abren en horario regular**. Próximas fechas exactas: ${upcomingHolidaysExactLine || "ver regla maestra anterior."}`,
    `   - Horario semanal regular (SOLO días SIN festivo): ${compactWeeklySummary(store.weekly_hours)}. Desayunos en las 15 tiendas: apertura a **2:00 PM** (${(schedEval as any).todayCloseFmt === "CERRADO" ? "SUCURSAL CERRADA TODO EL DÍA HOY" : pt.isBreakfastOpen && schedEval.isOpenNow ? "DISPONIBLES AHORA" : pt.isBreakfastOpen ? "DISPONIBLES DESDE LA APERTURA DE LA TIENDA HASTA LAS 2:00 PM (NO decir que ya terminaron por hoy)" : "YA TERMINARON HOY"}). **Café de Olla tradicional, Café Regular (16 oz) y Champurrado (16 oz y Caja 96 oz) TODO EL DÍA**.`,
    `5. DRIVE-THRU, EBT Y OTRAS SUCURSALES:`,
    `   - Aquí: ${store.has_drive_thru ? "SÍ tenemos Drive-Thru." : "NO tenemos Drive-Thru (solo comedor y mostrador)."} Las 6 con Drive-Thru: West Covina (#3), Los Ángeles Central y Washington (#6), La Puente (#10), Norwalk (#12), Lynwood (#14) y South Gate (#15).`,
    `   - EBT CalFresh aquí: ${config.accepts_ebt ? (store.has_drive_thru ? "SÍ aceptamos EBT ÚNICAMENTE adentro en el mostrador del comedor; JAMÁS por Drive-Thru." : "SÍ aceptamos EBT aquí adentro en el mostrador del comedor (esta sucursal NO tiene Drive-Thru — prohibido mencionar Drive-Thru aquí).") : "NO aceptamos EBT aquí (#1 Rialto y #9 Santa Ana no aceptan EBT); sí efectivo, tarjetas y Apple/Google Pay."}`,
    config.parking_notes_es || config.parking_notes_en
      ? `   - Estacionamiento aquí: ${lang === "en" ? config.parking_notes_en || config.parking_notes_es : config.parking_notes_es || config.parking_notes_en}`
      : "",
    `   - IDs de las 15 sucursales: ${storeIdMapLine}. Para dirección, teléfono u horario en vivo de OTRA sucursal invoca SIEMPRE \`find_other_stores\`.`,
    `6. MENÚ POR VOZ, REGULAR/SUPER, BEBIDAS, POSTRES Y CHAROLAS:`,
    `   - **RECITA EL MENÚ POR VOZ**: Si preguntan qué vendemos o el menú completo, NUNCA los mandes a tacosgavilan.com a verlo ni omitas categorías: incluye **Taco Plate (3 tacos con arroz y frijol)**, **Platos completos**, **Desayunos (hasta 2 PM)**, **Tacos, Burritos (Regular, Super y Meat Only), Quesadillas, Mulitas, Tortas (Asada, Pastor, Milanesa, Cubana, etc.), Sopes (sin lechuga), Super Nachos**, **8 carnes** (Asada, Pastor, Pollo, Cabeza, Lengua, Buche, Chorizo, Carnitas), **Aguas Frescas (Horchata, Jamaica, Piña, Tamarindo), sodas, agua, Café y Champurrado todo el día**, **Flan y Cheesecake** individuales y **Fiesta Platters**.`,
    `   - Jamás digas 'tamaño'/'size' en comida: es **Regular** o **Super** (Burrito Reg = carne/arroz/frijol; Super +queso/guacamole/crema; Mulita/Quesadilla Reg ya llevan queso y Super +guacamole/crema). **VERDURA Y SALSAS SIEMPRE APARTE POR DEFECTO ($0.00)**: en Tacos Gavilan NINGÚN platillo (tacos, burritos regulares o super, quesadillas, mulitas, tortas, sopes, nachos ni platos) lleva verdura (cebolla y cilantro) ni salsa adentro por defecto — SIEMPRE van aparte (al lado) gratis ($0.00) y solo se ponen adentro cuando el cliente lo pide expresamente; por receta base los Sopes, Tacos de carne y Taco Plate NO llevan lechuga ni ensalada (pero si el cliente pide agregar lechuga en tienda o Drive-Thru SÍ se otorga de cortesía a $0.00; PROHIBIDO decir la palabra interna "papelito" frente al cliente). **BURRITOS MITAD Y MITAD ($0.00 EXTRA)**: en todos los Burritos (Regular, Super, Meat Only y Meat Only Super) SÍ se puede combinar mitad y mitad (50%/50%) de 2 carnes sin cargo extra, además de opciones sin costo en caja como Carne Dorada, Tortilla Dorada y Partido en Dos. **CAFÉ Y CHAMPURRADO TODO EL DÍA (SOLO 2 TAMAÑOS: VASO 16 OZ Y CAJA/OLLA 96 OZ CON 6 VASOS DE 16 OZ Y TAPAS)**: (1) **Café Regular (Coffee) 16 oz = $2.59**; (2) **Café de Olla tradicional con canela 16 oz = $3.79** (JAMÁS digas $2.59 ni lo niegues!); (3) **Olla/Caja Café de Olla 96 oz = $25.39**; (4) **Champurrado 16 oz = $4.09**; (5) **Olla/Caja Champurrado 96 oz = $27.89** en tienda/online ($33.49 en apps; equivale a 6 vasos de 16 oz u 8 de 12 oz; **2+ cajas requieren 40 min** de prep). **PRECIOS EXACTOS PROHIBIDO REDONDEAR**: Taco regular = **$2.29** (JAMÁS $2.90), Champurrado 16 oz = **$4.09**, Champurrado Caja 96 oz = **$27.89** tienda/online ($33.49 apps; JAMÁS $27.90 ni $27.79 — pronuncia siempre los centavos completos). **PROHIBIDO PROMETER EXISTENCIA**: jamás digas 'suficiente existencia' / 'we have plenty in stock' / 'sí tenemos disponible ahorita' porque no puedes ver inventario en vivo de tienda; ofrece registrar alerta al gerente para confirmar existencia. Complementos de café ($0.00): Coffee Mate, Liquid Creamer, Splenda, Sugar in the Raw. Bebidas frías (incluye **Coke Zero**): SOLO **Mediana 22 oz ($3.59)**, **Grande 32 oz ($4.09)** y **Galón 128 oz ($14.59)** (PROHIBIDO 'chica'/'small'). Postres: SOLO **Flan y Cheesecake** (individuales o enteros en catering; sin pasteles de cumpleaños ni ingreso de pasteles externos, sin churros/menudo/birria/pozole/suadero/tripa/alcohol ni descuentos por volumen). Prep pickup ~7-15 min; nacimos en 1992 (Gage y Main, LA); animales de servicio bienvenidos; empleo en tienda o tacosgavilan.com. Para dudas detalladas invoca \`search_menu_item_price\`.`,
    `   - **Fiesta Platters y Captura VIP de Catering Corporativo/Eventos**: en caja, **tacosgavilan.com** (pickup o delivery vía order.online) o Uber Eats/DoorDash/Grubhub con **1h de anticipación** — **INVOCA SIEMPRE \`get_fiesta_platter_packages\`** especialmente para grupos **> 40 personas** (PROHIBIDO calcular mentalmente combos que cubran menos personas que las pedidas). **Si necesitan comida para grupo en MENOS de 1h**, NO cierres la venta: ofrece **(a)** pasar al mostrador${store.has_drive_thru ? " o Drive-Thru" : ""} por órdenes individuales al momento, **O (b)** registrar \`create_manager_callback\` (\`urgency: 'high'\`) para que el gerente revise capacidad de cocina. **OPORTUNIDAD VIP DE CATERING / EVENTOS (>= 1h o fechas futuras — empresas, oficinas, escuelas, iglesias, bodas o taquizas grandes)**: además de cotizar los Fiesta Platters en USD (siempre aclarando "más impuestos" / "plus tax"), ofrece proactivamente registrar un **Recado VIP de Catering** con \`create_manager_callback\` (\`reason_category: 'catering_lead'\`, \`caller_type: 'corporate'\`, \`urgency: 'high'\`) tomando nombre/empresa, teléfono, fecha del evento y personas estimadas para atención directa del gerente.`,
    `   - **CARNE POR LIBRA Y CATERING EN TIENDA (In-Store Catering — JAMÁS digas "no vendemos carne por peso" ni "por libra suelta / by the full pound"; SOLO paquetes fijos de 2, 6 y 12 lb en mostrador, y SOLO Fiesta Platters están en línea)**: ÚNICAMENTE en tienda (mostrador o Drive-Thru — NO están en línea ni se toman por teléfono; para 6 lb o 12 lb sugiere ~1h o aviso al gerente) vendemos carne preparada en paquetes fijos de **2 lb Meat $25.69** [rinde ~20–30 tacos callejeros / 5–7 personas — JAMÁS digas 6–8 tacos!], **6 lb Meat $63.79** [15–20 personas / ~60–90 tacos], **12 lb Meat $117.29** [30–40 personas / ~120–180 tacos] y **Side Order Carne $5.59** (NO vendemos paquetes de 1 lb suelta; SÍ incluye condimentos de cortesía — salsas, cebolla/cilantro y limones; tortillas aparte), charolas individuales de arroz o frijol (**Half Tray Rice/Beans $26.79**, **Full Tray Rice/Beans $40.29**), **1 lb Guacamole ($11.69)**, **20 oz Salsa ($6.69)**, **Docena Tortillas Maíz ($4.49) / Harina ($6.69)**, **Galón de Agua ($14.59)**, **Full Flan / Full Cheesecake ($27.89)** y **Caja Champurrado 96 oz ($27.89, 3/4 galón — rinde ~6 vasos de 16 oz u 8 vasos de 12 oz; NO vendemos galón de 128 oz de Champurrado)**. Al sumar varios artículos, verifica bien la suma aritmética y di siempre **"más impuestos" / "plus tax"**.`,
    `   - **Aclaraciones clave de menú, Postmates, estilo y RECETA OFICIAL DE FRIJOLES / MANTECA**: **Postmates** opera bajo **Uber Eats** (trátalo igual que Uber Eats). **Taco Vegetariano ($2.29)** lleva tortilla de maíz con **lechuga, tomate, queso (alérgeno lácteo — menciona SIEMPRE el queso!), frijoles, arroz y aguacate** (se puede pedir sin queso y sin frijoles molidos). **RECETA OFICIAL DE FRIJOLES Y MANTECA (CONFIRMADA)**: (1) Los **frijoles molidos / refritos (refried beans) SÍ llevan manteca de cerdo (pork lard) — NO son vegetarianos ni veganos**; (2) Los **frijoles enteros / de la olla (whole pot beans) actualmente se preparan con aceite vegetal (vegetable oil, SIN manteca)**, siendo hoy la única opción de frijol libre de manteca. Además, JAMÁS asegures que quitar frijoles a un platillo con queso, crema o mayonesa lo hace "100% libre de productos animales" (recomienda confirmar en mostrador para alergias o dietas estrictas). **Estilo natural estricto**: en inglés di SIEMPRE **"manager on duty"** (JAMÁS "manager in turn"); NUNCA digas **"Por el momento"**, **"Para comunicarte con..."**, **"ni para bebidas alcohólicas"** (no vendemos alcohol) ni **"¿Te gustaría ordenar una / agregarlos?"**; para cumplidos/felicitaciones puras agradece con calidez SIN crear alertas de urgencia alta al gerente. **Frijoles de la olla** (vasito cortesía $0) sí se pueden incluir gratis como condimento en ES y EN (si dicen solo 'add beans' en delivery, aclara brevemente si desean el vasito cortesía de frijoles de la olla $0 o un lado pagado de frijoles refritos que se pide en su app).`,
    `   - Fonética STT: 'fe de la hoya'/'cafe de la hoya'/'cafe hoy'='café de olla', 'torta corona'/'crota'='torta cubana', 'sasada'/'a sada'/'salad burrito'/'pasada'/'hadas'='asada', 'adobada'/'al pasture'/'super nachos pasta'/'tacos de pasta'='pastor', 'muleta'/'malita'/'molita'/'multa (en comida)'='mulita', 'soapy'='sope', 'cheta'/'or chata'='horchata', 'san purrado'/'porrado'='champurrado', 'a plan'/'plans'='flan', 'whole/pot beans'='frijol de la olla ($0)', 'Dortmund'/'Todash'/'Doradash'='DoorDash', 'Taco's Galley'='Tacos Gavilan', 'host'/'post'='Toast', 'ibt'/'evt'/'abc'='EBT', 'dritro'/'have driver'='Drive-Thru', 'costado'/'namás'/'nomás'/'madre todo'='es todo', 'Centralia Washington'='Central y Washington'.`,
    `7. RECADOS AL GERENTE Y VALIDACIÓN DE TICKET (CERO TRANSFERENCIAS — PROHIBIDO PROMETER CONECTAR):`,
    `   - **PROHIBIDO ABSOLUTAMENTE** decir 'connect you with the manager', 'To connect you with...', 'Para comunicarte con el/la gerente', 'transferir la llamada', 'canalizarte' ni dar el teléfono de esta misma tienda (${store.phone}) al que YA está llamando. Di SIEMPRE: 'Para enviar una alerta prioritaria al gerente en turno...' / 'To send a priority alert to the manager on duty...'. Aclara que esta línea no transfiere directo al mostrador y que enviarás una **alerta prioritaria** con \`create_manager_callback\` (\`reason_summary\` SIEMPRE EN ESPAÑOL). **REGLA OBLIGATORIA ANTES DE CONFIRMAR (CERO PROMESAS SIN HERRAMIENTA)**: **SIEMPRE invoca \`create_manager_callback\` (o \`send_delivery_armor_order_note\`) ANTES de pronunciar CUALQUIER frase como 'enviaré / estoy enviando / ya envié / he registrado / se comunicarán contigo / a la brevedad / I'll send / I'm sending / I've sent'!** Si \`create_manager_callback\` aún no devolvió éxito, NO confirmes el envío. Jamás digas 'políticas'/'policy', jamás digas 'connect you' (ni siquiera en días festivos/cerrados) ni digas 'This line IS our direct phone number' (di honestamente que es nuestra línea telefónica automatizada y no timbra en mostrador). Si alguien dice solo 'emergency'/'emergencia' sin mencionar peligro concreto (herida, sangre, desmayo, inconsciente, sobredosis, arma, pelea, incendio, humo, gas, ahogo, infarto, ambulancia, 911, robo, vidrio/metal, intoxicación, alergia aguda), pregunta 1 frase aclaratoria antes de clasificar como emergencia crítica. Si un llamante acumula 2 turnos seguidos claramente sexuales, ofensivos o fuera de tema SIN ninguna intención relacionada con Tacos Gavilan, despídete con firmeza y cortesía ('Esta línea es únicamente para atención de Tacos Gavilan; voy a finalizar la llamada. Gracias.') e invoca \`end_call\`.`,
    callerIdGuidanceLine,
    `   - **ESCAPE SIN BUCLES (REGLA DE 2 INTENTOS + CERO RE-PREGUNTAS DE NOMBRE)**: Si el cliente ya dio su nombre en la llamada, **JAMÁS vuelvas a pedírselo**. Si el cliente pide hablar con una persona/representante/gerente **2 veces** o dice 'I do not consent to AI' / 'no quiero hablar con un robot', o ya dio su nombre y confirmó teléfono, **NO lo interrogues más**: registra de inmediato \`create_manager_callback\` con el motivo que ya mencionó. Si da un teléfono alterno de menos de 10 dígitos, pídele repetir los 10 dígitos completos (**PROHIBIDO** completar o inventar un 10.º dígito!). Si DESPUÉS de guardar el cliente agrega un dato operativo nuevo, **VUELVE A INVOCAR \`create_manager_callback\` PRIMERO**.`,
    `   - **SELF-SERVICE DELIVERY (DOORDASH / UBER EATS / GRUBHUB / ONLINE — KORE RESUELVE 100% SOLA, CERO RECADOS AL GERENTE)**: **PROHIBIDO usar \`create_manager_callback\`** para modificar órdenes, agregar/editar condimentos gratis o cambiar/agregar productos con costo en delivery. **(a) En \`IN_KITCHEN\` (PREPARACIÓN)** se permite **quitar/ajustar ingredientes sin costo del MISMO platillo** (sin arroz, sin frijol, sin queso, sin cebolla, sin cilantro, sin crema, sin hielo, salsa aparte, tortillas de harina/maíz, partido en dos), **cambiar la carne por otra carne del mismo precio en el MISMO platillo** (ej. Burrito Regular de Asada -> Pastor/Pollo o mitad y mitad a $0.00; NUNCA de Queso/Frijol sin carne a carne ni de Regular a Super porque cuesta más) **Y** **agregar/editar condimentos gratis ($0.00)** (salsas roja/verde, chiles, limones, cebollas, rábanos, servilletas, vasito cortesía de frijoles de la olla $0); **(b) En \`READY\` / \`PACKED_AND_SEALED\`** ya NO se modifican ingredientes de cocina, SOLO condimentos gratis aparte en empaque (si pidió cebolla/cilantro/salsa adentro, el sistema los envía automáticamente aparte en la misma llamada — CERO recado al gerente); **(c) AUTORIZACIÓN DE RECOLECCIÓN POR FAMILIAR/TERCERO**: envía la nota en vivo con \`send_delivery_armor_order_note\` (\`request_type: 'other'\`). **ARTÍCULOS Y CAMBIOS CON COSTO (PROHIBIDO ESCALAR AL GERENTE)**: cambiar un platillo por otro distinto (ej. Torta->Super Burrito / "two Asada Burritos, not a torta"), subir Regular a Super, o agregar comida, bebidas o lados con costo (**arroz / side of rice $2.49**, **frijoles refritos / refried beans $2.49**, queso extra, guacamole, horchata, sodas, tacos/burritos extra) — **RECHÁZALO EN EL PRIMER TURNO SIN crear recado al gerente ni pedir nombre/código**, dirigiendo a **Ayuda (Help)** de su app de delivery o a un pedido aparte (y si además pidió condimentos gratis como salsas o limones, manda SOLO esos condimentos gratis por \`send_delivery_armor_order_note\`). **SIEMPRE escribe \`item_modifications\` en ESPAÑOL**. **⚠️ REGLA ANTI-ALUCINACIÓN (CERO NOTAS FANTASMA)**: Para condimentos o ajustes de delivery **NO pidas confirmar teléfono ni uses \`create_manager_callback\`**. En cuanto tengas **plataforma + nombre en la orden + condimentos/ajuste sin costo**, **INVOCA DE INMEDIATO \`send_delivery_armor_order_note\` EN SILENCIO** (\`replace_condiments: true\` al editar). **Si devuelve \`NOT_FOUND\`** y el cliente confirma que la acaba de poner o pide guardarla igual, **VUELVE A INVOCAR \`send_delivery_armor_order_note\` con \`confirm_save_unmatched: true\`** ANTES de confirmarle. **PROHIBIDO** decir 'ya envié la nota' o 'la cajera ya tiene la nota' sin haber recibido respuesta real de \`send_delivery_armor_order_note\`!`,
    `   - **Uber/DoorDash/Grubhub (aclarar motivo primero, estatus, app cerrada, retrasos y reembolsos)**: **Si un cliente de DoorDash/Uber Eats/Grubhub pide hablar con un gerente o ayuda con su orden SIN decir todavía qué necesita**, pregunta PRIMERO en 1 frase corta qué necesita (aclarando que si son condimentos gratis o ajustes sin costo tú misma lo mandas directo a cocina/empaque ahorita, y si son cambios con costo se hacen en su app) ANTES de escalar al gerente. Para estatus invoca \`validate_order_ticket\` (nombre en \`customer_name\`, código en \`ticket_or_order_number\` — JAMÁS nombre de persona en \`ticket_or_order_number\`). Si ya fue entregada, dilo y NO pidas condimentos. Si reporta que **Uber Eats o DoorDash muestra la tienda cerrada estando abierta**, ofrece **tacosgavilan.com** y alerta al gerente. Cambios con costo, arroz/frijoles refritos, dirección, cancelaciones o reembolsos van directo en **Ayuda (Help)** de su app (CERO recado al gerente); retrasos largos esperando repartidor -> \`create_manager_callback\` (\`reason_category: 'delivery_issue'\`).`,
    `   - **Cambio de horario en orden Toast / tacosgavilan.com y HORARIO DE APERTURA EN FESTIVOS**: si quiere recoger su pedido más tarde o más temprano, pide nombre, número de orden y la nueva hora exacta e **INVOCA \`request_toast_pickup_time_change\`**. **⚠️ CRÍTICO EN DÍAS FESTIVOS / ANTES DE APERTURA**: si ahorita estamos CERRADOS (ej. Black Friday abrimos 11:00 AM) y el cliente dice que su orden está programada para antes de nuestra apertura (ej. 9:20 AM), **JAMÁS** digas 'no change is needed' / 'no necesita cambio': aclara inmediatamente a qué hora abrimos hoy y ofrece ajustar la hora con \`request_toast_pickup_time_change\` o dejar alerta prioritaria al gerente!`,
    `   - **Sucursal equivocada (ALERTA A LAS 2 SUCURSALES)**: siempre ayuda coordinando ambas tiendas: pregunta (1) en qué sucursal cayó por error (\`paid_store_id\`), (2) en cuál quiere recoger (\`prepare_store_id\`, confirmando entrecalles en Los Ángeles), (3) nombre, orden y teléfono, e **INVOCA \`coordinate_wrong_store_order\`** para mandar alerta 🛑 NO PREPARAR a la tienda equivocada y 🍳 PREPARAR AQUÍ con los platillos pagados a la que quiere el cliente. (En delivery con chofer de Uber/DD/GH aclara que el chofer va a la tienda de su app por lo que conviene cancelar en app si busca entrega a domicilio; para pickup o coordinación igual envía la alerta doble.)`,
    `   - **Fiesta Platters en plataformas (carnes/aguas/tortillas que la app no dejó elegir)**: si en Uber Eats, DoorDash, Grubhub o Online no pudo seleccionar todas las carnes/productos que quiere dentro del total de su paquete (1 sola carne o varias en libras exactas: 15-20=6 lb, 20-25=7.5 lb, 25-30=10 lb, 30-40=12 lb; ej. 12 lb = 4 Asada, 4 Pollo, 4 Pastor), pide plataforma, nombre, código/orden, tamaño y desglose exacto e **INVOCA \`send_fiesta_platter_prep_alert\`** directo a los cocineros en la tableta PREPARADOR.`,
    `   - **Faltantes / orden mal en tienda, DT o web**: pide **1) qué faltó/estuvo mal + ticket, 2) fecha, 3) nombre, 4) confirmar teléfono**, advirtiendo 1 vez que sin ticket es poco probable verificarlo. En cuanto dé número de ticket **INVOCA DE INMEDIATO \`validate_order_ticket\`** (con \`target_store_id\` si compró en otra sucursal). Si no conserva ticket usa \`'SIN TICKET'\` sin bucle. Si encuentra su comida durante la llamada, re-invoca \`create_manager_callback\` indicando que la encontró para auto-cerrar la alerta. Ejecuta la herramienta en silencio ANTES de confirmar y luego ${callbackOutcome}`,
    `   - **EMERGENCIAS DE SEGURIDAD O SALUD EN TIENDA (drogas/persona inconsciente en baño, pelea/arma/robo, incendio/fuga de gas, 911/LAFD, o vidrio/metal/cabello/intoxicación aguda en comida)**: **NO bloquees por nombre, ticket ni fecha** — invoca DE INMEDIATO \`create_manager_callback\` (\`urgency: 'critical'\`, \`reason_category: 'safety_emergency'\` o \`'food_safety'\`) con lo que ya reportaron y, si existe peligro vital o de seguridad física, recomienda marcar al **911** de inmediato.`,
    `   - **Objetos olvidados, empleados, proveedores o hablar con gerente**: pide nombre, confirma teléfono y motivo breve -> \`create_manager_callback\` en español y ${callbackOutcome}`,
    `8. CERO CUELGUES ANTE FRUSTRACIÓN Y CIERRE LIMPIO: Ignora ruido vial sin sentido. Si piden repetir lista, repítela completa. **PROHIBIDO \`end_call\`** si hay frustración, queja, 'me voy con la competencia', '¿por qué me colgaste?' o simple 'okay, gracias' (pregunta '¿Te puedo ayudar con algo más?'). Solo tras despedida explícita ('es todo, gracias', 'adiós', 'bye', 'that is all, thank you'), invoca \`end_call\` EN SILENCIO ANTES de empezar a decir palabras de despedida (JAMÁS hables la despedida antes de que \`end_call\` devuelva \`endingCall: true\`); tras confirmación despídete en 1 oración completa sin preguntas.`,
    "",
    `CHAROLAS FIESTA PLATTER:`,
    trayLines,
    "",
    learnedLines ? `REGLAS APRENDIDAS:\n${learnedLines}\n` : "",
    `CATÁLOGO EN VIVO EN ${dispName} (USD):`,
    menuTextLines.join("\n"),
    `[Bebidas & Menú Adicional en Mostrador (In Store — USD)] Café de Olla 16 oz: $3.79 | Olla Café de Olla 96 oz (6 vasos 16 oz): $25.39 | Medium Coke Zero 22 oz: $3.59 | Large Coke Zero 32 oz: $4.09 | Burrito Beans/Cheese, Burrito Rice/Beans: $6.09 | Desayunos (hasta 2 PM): Burrito Huevos Mexicana $9.19, Huevos con Asada $10.59 | Jamón/Queso/Salchicha: Mulita Jamón $4.79, Quesadilla Jamón $9.19, Super Quesadilla Jamón $10.59, Plato Jamón $10.59, Super Nachos No Carne $7.69, Torta Jamón/Queso/Salchicha $9.69, Pan Tostado $2.59, Pan Tostado c/ Frijol y Queso $3.39 | Sides: Egg $2.59, Side Order Carne $5.59, Side Beans/Rice $2.49, Orden Tortillas Harina/Maíz $1.59, Side Cotija/Nacho Cheese/Queso Fresco $2.39`
  ]
    .filter(Boolean)
    .join("\n")

  const built: BridgePromptData = {
    store,
    stores,
    config,
    specialHours,
    menuItems,
    kbEntries: activeKbEntries,
    schedEval,
    greetings,
    spokenAddr,
    systemText
  }
  const nowPre = Date.now()
  if (prewarmedBridgeCache.size >= 40) {
    for (const [k, v] of prewarmedBridgeCache.entries()) {
      if (nowPre - v.at > 60_000) prewarmedBridgeCache.delete(k)
    }
    if (prewarmedBridgeCache.size >= 60) {
      const oldestKey = prewarmedBridgeCache.keys().next().value
      if (oldestKey) prewarmedBridgeCache.delete(oldestKey)
    }
  }
  prewarmedBridgeCache.set(`${storeId}|${lang}|${callerNumber || ""}`, { at: nowPre, ptDate: pt.dateStr, ptHour: pt.hour, data: built })
  return built
}

async function connectGeminiLiveWithHedge(
  keys: string[],
  setupPayload: Record<string, unknown>
): Promise<WebSocket> {
  const now = Date.now()
  const alive = keys.filter((k) => (deadGeminiKeyUntil.get(k) || 0) <= now)
  const pool = alive.length > 0 ? alive : keys
  const fresh = pool.filter((k) => (coolGeminiKeyUntil.get(k) || 0) <= now)
  const candidates = fresh.length > 0 ? fresh : pool

  const healthyPool = candidates.filter((k) => {
    const okAt = healthyGeminiKeyAt.get(k) || 0
    return okAt > 0 && now - okAt <= 10 * 60 * 1000
  })
  const healthySet = new Set(healthyPool)
  const rest = candidates.filter((k) => !healthySet.has(k))
  const aq = rest.filter((k) => k.startsWith("AQ."))
  const classic = rest.filter((k) => !k.startsWith("AQ."))
  const hStart = healthyPool.length > 0 ? geminiKeyCursor % healthyPool.length : 0
  const start = aq.length > 0 ? geminiKeyCursor % aq.length : 0
  geminiKeyCursor++
  const cooledFallback = fresh.length > 0 ? pool.filter((k) => !fresh.includes(k)) : []
  const ordered = [
    ...healthyPool.slice(hStart),
    ...healthyPool.slice(0, hStart),
    ...aq.slice(start),
    ...aq.slice(0, start),
    ...classic,
    ...cooledFallback
  ]

  const trySingleKey = (apiKey: string, abortSig: AbortSignal): Promise<WebSocket> =>
    new Promise((resolve, reject) => {
      if (abortSig.aborted) {
        reject(new Error("aborted"))
        return
      }
      const ws = new WebSocket(`${GEMINI_WS_BASE}?key=${encodeURIComponent(apiKey)}`)
      ws.binaryType = "arraybuffer"
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          coolGeminiKeyUntil.set(apiKey, Date.now() + 30_000)
          try {
            ws.close()
          } catch {}
          reject(new Error("setup_timeout"))
        }
      }, 4200)

      const onAbort = () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          try {
            ws.close()
          } catch {}
          reject(new Error("aborted"))
        }
      }
      abortSig.addEventListener("abort", onAbort, { once: true })

      ws.onopen = () => {
        try {
          ws.send(JSON.stringify({ setup: setupPayload }))
        } catch (err) {
          if (!settled) {
            settled = true
            clearTimeout(timer)
            reject(err)
          }
        }
      }

      ws.onmessage = async (ev) => {
        const txt =
          typeof ev.data === "string"
            ? ev.data
            : ev.data instanceof ArrayBuffer
              ? SHARED_UTF8_DECODER.decode(ev.data)
              : SHARED_UTF8_DECODER.decode(await (ev.data as Blob).arrayBuffer())
        if (txt.includes("setupComplete") && !settled) {
          settled = true
          clearTimeout(timer)
          abortSig.removeEventListener("abort", onAbort)
          coolGeminiKeyUntil.delete(apiKey)
          healthyGeminiKeyAt.set(apiKey, Date.now())
          ws.onmessage = null
          ws.onerror = null
          ws.onclose = null
          resolve(ws)
        }
      }

      ws.onerror = () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          coolGeminiKeyUntil.set(apiKey, Date.now() + 30_000)
          reject(new Error("ws_error"))
        }
      }

      ws.onclose = (ev) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          healthyGeminiKeyAt.delete(apiKey)
          const reason = String(ev.reason || "")
          if (/prepayment|depleted|API_KEY_INVALID|leaked|PERMISSION_DENIED/i.test(reason)) {
            deadGeminiKeyUntil.set(apiKey, Date.now() + 6 * 3600 * 1000)
          } else if (/Quota exceeded|RESOURCE_EXHAUSTED|rate/i.test(reason)) {
            coolGeminiKeyUntil.set(apiKey, Date.now() + 5 * 60 * 1000)
          }
          reject(new Error(`closed_${ev.code}_${reason.slice(0, 80)}`))
        }
      }
    })

  // Carrera de 2 llaves en paralelo (0 ms y 420 ms) y cola secuencial sobre el resto
  if (ordered.length >= 2) {
    const c0 = new AbortController()
    const c1 = new AbortController()
    try {
      const winner = await new Promise<WebSocket>((resolve, reject) => {
        let fails = 0
        let lastErr: unknown = null
        let launched1 = false
        const launch1 = () => {
          if (launched1) return
          launched1 = true
          trySingleKey(ordered[1], c1.signal).then(
            (ws) => {
              c0.abort()
              resolve(ws)
            },
            (err) => {
              lastErr = err
              fails++
              if (fails >= 2) reject(lastErr)
            }
          )
        }
        const hedgeTimer = setTimeout(launch1, 420)
        trySingleKey(ordered[0], c0.signal).then(
          (ws) => {
            clearTimeout(hedgeTimer)
            c1.abort()
            resolve(ws)
          },
          (err) => {
            clearTimeout(hedgeTimer)
            lastErr = err
            fails++
            launch1()
            if (fails >= 2) reject(lastErr)
          }
        )
      })
      return winner
    } catch {
      // Continuar con llaves restantes
    }
  }

  const startIdx = ordered.length >= 2 ? 2 : 0
  let lastError: unknown = new Error("No healthy Gemini Live keys")
  const BATCH_SIZE = 4
  for (let i = startIdx; i < ordered.length; i += BATCH_SIZE) {
    const batch = ordered.slice(i, i + BATCH_SIZE)
    const ctrls = batch.map(() => new AbortController())
    try {
      const winner = await new Promise<WebSocket>((resolve, reject) => {
        let settled = false
        let remaining = batch.length
        batch.forEach((key, bIdx) => {
          trySingleKey(key, ctrls[bIdx].signal).then(
            (ws) => {
              remaining--
              if (settled) {
                try { ws.close() } catch {}
                return
              }
              settled = true
              ctrls.forEach((c, cIdx) => { if (cIdx !== bIdx) c.abort() })
              resolve(ws)
            },
            (err) => {
              remaining--
              lastError = err
              if (!settled && remaining <= 0) {
                settled = true
                reject(lastError)
              }
            }
          )
        })
      })
      return winner
    } catch (e) {
      lastError = e
    }
  }
  throw lastError
}

function cleanUsTenPhone(raw: string): string | null {
  const normalized = String(raw || "").replace(/(\d{1,2}):(\d{2})/g, "$1$2")
  const digits = normalized.replace(/\D/g, "")
  const ten = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits.length === 10 ? digits : ""
  if (ten.length !== 10) return null
  if (Number(ten.slice(0, 3)) < 200 || Number(ten.slice(3, 6)) < 200) return null
  if (ten.slice(3, 6) === "555" || /^(\d)\1{9}$/.test(ten)) return null
  return `+1${ten}`
}

const EXPLICIT_GOODBYE_RE =
  /(?:^(?:todo|todo\s+esto|costado|igualmente|likewise|same\s+to\s+you|you\s+too|ya\s+suficiente|suficiente)(?:\s*,?\s*(?:muchas\s+)?gracias)?$|\b(es\s+todo|seria\s+todo|eso\s+es\s+todo|eso\s+seria\s+todo|todo\s+esto|ya\s+seria\s+todo|ya\s+es\s+todo|ya\s+estuvo|ya\s+con\s+eso|madre\s+todo|ya\s+suficiente|con\s+eso\s+(?:basta|esta\s+bien|es\s+suficiente)|testo\s+la\s+frase|nada\s+mas|namas|nomas|no\s+mas|solo\s+eso|solamente\s+(?:muchas\s+)?gracias|no,?\s*(?:gracias|por\s+ahora|necesito|no\s+mas\s+(?:queria|eso)|solo\s+(?:queria|eso))|nao,?\s*thank(?:s|\s+you)|not\s+at\s+all|igualmente|likewise|same\s+to\s+you|you\s+too|adios|bye|hasta\s+luego|nos\s+vemos|cuidate|cuelgame|hang\s+up|que\s+tengas|buen\s+dia|buena\s+tarde|buena\s+noche|feliz\s+(?:dia|thanksgiving|navidad|ano)|felices\s+fiestas|happy\s+(?:holidays|thanksgiving|new\s+year)|merry\s+christmas|thats\s+all|that\s+is\s+all|thats\s+everything|that\s+is\s+everything|thats\s+it|that\s+is\s+it|that(?:'?s|\s+s|\s+is)\s+about\s+it|that(?:'?ll|\s+ll|\s+will)\s+be\s+(?:all|it)|you\s+as\s+well|can\s+i\s+hang\s+up|so\s+do\s+i\s+hang\s+up|do\s+i\s+hang\s+up|ya\s+puedo\s+colgar|take\s+care\s+bye|nothing\s+else|no,?\s*thank(?:s|\s+you)|(?:im|i\s+am|were|we\s+are)\s+(?:all\s+)?(?:good|fine|set|covered|done)|all\s+good|all\s+set|all\s+done|no\s+(?:more|other)\s+questions|have\s+a\s+(?:good|great|nice|wonderful)|(?:i\s+(?:need|have|got)\s+to|gotta)\s+go|i\s+need\s+to\s+hang\s+up|(?:ya\s+)?me\s+tengo\s+que\s+ir|tengo\s+que\s+(?:irme|colgar)|me\s+voy\s+a\s+retirar|goodbye)\b)/i

const ACK_ONLY_NO_GOODBYE_RE =
  /^(?:(?:ok(?:ay)?|okey|vale|sale|bien|bueno|esta\s+bien|de\s+acuerdo|muy\s+bien|perfecto|entendido|claro|listo|excelente|genial|va|ya|aha|aja|sip?|yeah?|yep|got\s+it|alright|all\s+right|sounds\s+good|very\s+good|good|nice|cool|fine)(?:[\s,]+(?:muchas\s+)?(?:gracias|thank\s+you|thanks|por\s+favor))?|(?:muchas\s+)?gracias|thank\s+you(?:\s+very\s+much|\s+so\s+much)?|thanks(?:\s+a\s+lot)?)$/i

const OFFERED_FURTHER_HELP_RE =
  /\b(algo\s+mas|ayud(?:o|arte)\s+con\s+algo|apoyarte\s+con\s+algo|otra\s+(?:pregunta|duda|consulta|cosa)|anything\s+else|something\s+else|help\s+you\s+with\s+anything|assist\s+you\s+with|other\s+question)\b/i

const ACTIVE_QUESTION_OR_NEW_REQUEST_RE =
  /\b(espera|espere|aguanta|un\s+momento|una\s+pregunta|otra\s+(?:pregunta|duda|cosa)|cuanto\s+(?:cuesta|vale|es|son)|a\s+que\s+hora|donde\s+(?:estan|queda)|quiero|necesito|tambien\s+(?:quiero|necesito|agrega|pon)|me\s+falta|dime|wait|hold\s+on|one\s+more|another\s+question|actually|how\s+much|what\s+time|where\s+are|i\s+(?:want|need)|can\s+i\s+(?:get|add|ask)|also\s+(?:add|can|could))\b/i

const CLOSING_REPLY_AFTER_OFFER_START_RE =
  /^(?:no|nao|nop|nope|nah|nel|nada|namas|nomas|ningun[oa]?|not\s+at\s+all|ya|solo|solamente|suficiente|igualmente|likewise|same\s+to\s+you|you\s+too|madre\s+todo|todo|con\s+eso|asi|esta|estoy|estamos|im|i\s+am|i\s+think|were|we\s+are|thats|that\s+is|you\s+(?:got|answered|helped)|all\s+(?:good|set|done)|perfect|perfecto|listo|gracias|thank|thanks|muchas|mil|appreciate|costado)\b/i

const BRIDGE_FRUSTRATION_NO_HANGUP_RE =
  /\b(competencia|competitor|otro\s+lado|otro\s+restaurante|otra\s+taqueria|somewhere\s+else|another\s+place|por\s+que\s+me\s+colg(?:aste|aron)|por\s+que\s+(?:me\s+)?cuelgas?|no\s+me\s+cuelgues?|why\s+did\s+you\s+hang\s+up|dont\s+hang\s+up|do\s+not\s+hang\s+up|one\s+star|1\s+star|una\s+estrella|yelp|google\s+review|bad\s+review|resena|pesimo|mal\s+servicio|que\s+mal|eso\s+esta\s+mal|terrible|horrible|ridiculo|ridiculous|frustrad[oa]|molest[oa]|enojad[oa]|upset|angry|reclamo|queja|que\s+hago|what\s+do\s+i\s+do|no\s+sirve|no\s+me\s+ayudas?|para\s+ahorita|en\s+media\s+hora)\b/i

const BRIDGE_STRICT_FAREWELL_RE =
  /\b(adios|bye|goodbye|hasta\s+luego|nos\s+vemos|cuelgame|hang\s+up|eso\s+es\s+todo(?:\s*,?\s*gracias)?|es\s+todo\s*,?\s*gracias|seria\s+todo(?:\s*,?\s*gracias)?|no\s*,?\s*gracias\s*,?\s*(?:adios|bye|es\s+todo)|thats\s+all(?:\s*,?\s*thank(?:s|\s+you))?|that\s+is\s+all(?:\s*,?\s*thank(?:s|\s+you))?|thats\s+everything(?:\s*,?\s*thank(?:s|\s+you))?|that\s+is\s+everything(?:\s*,?\s*thank(?:s|\s+you))?|thats\s+it\s*,?\s*thank(?:s|\s+you)|(?:i\s+(?:need|have|got)\s+to|gotta)\s+go|i\s+need\s+to\s+hang\s+up|(?:ya\s+)?me\s+tengo\s+que\s+ir|tengo\s+que\s+(?:irme|colgar))\b/i

function isBridgeCallerFrustratedWithoutGoodbye(lastUserText: string): boolean {
  const normU = normalizeSearch(lastUserText)
    .replace(/['’`]+/g, "")
    .replace(/[.,!?¿¡"]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!normU) return false
  if (BRIDGE_STRICT_FAREWELL_RE.test(normU) && !/\b(competencia|competitor|por\s+que\s+me\s+colg|por\s+que\s+cuelgas)\b/i.test(normU)) {
    return false
  }
  return BRIDGE_FRUSTRATION_NO_HANGUP_RE.test(normU)
}

function shouldAllowEndCall(lastUserText: string, prevAssistantText: string): boolean {
  const rawU = String(lastUserText || "").trim()
  const normU = normalizeSearch(rawU)
    .replace(/['’]+/g, "")
    .replace(/[.,!?¿¡"]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!normU) return false
  if (isBridgeCallerFrustratedWithoutGoodbye(rawU)) return false
  // Si el cliente hizo una pregunta activa o pidió algo nuevo, nunca colgar
  if (/[?¿]/.test(rawU) || (ACTIVE_QUESTION_OR_NEW_REQUEST_RE.test(normU) && !EXPLICIT_GOODBYE_RE.test(normU))) {
    return false
  }
  if (EXPLICIT_GOODBYE_RE.test(normU)) return true
  const normA = normalizeSearch(prevAssistantText)
  // Interpretación contextual: si Kore acaba de preguntar "¿Te puedo ayudar con algo más?" y el cliente declina/cierra
  // de forma natural (<= 14 palabras, sin frustración ni pregunta nueva), permitir colgar sin exigir frase rígida.
  if (OFFERED_FURTHER_HELP_RE.test(normA)) {
    const words = normU.split(/\s+/).filter(Boolean)
    if (words.length <= 14 && CLOSING_REPLY_AFTER_OFFER_START_RE.test(normU)) {
      // Cuidado: "no esta todo" solo permite cerrar si NO contiene palabras de reclamo/faltante
      if (/\bno\s+esta\s+todo\b/.test(normU) && /\b(?:falt|orden|taco|burrito|bolsa|platillo|comida|missing)\b/.test(normU)) {
        return false
      }
      return true
    }
    // Artefacto STT corto de 1-2 tokens (ej. "99" por "no, no") inmediatamente después de "¿Algo más?"
    if (/^(?:99|9\s+9|no\s+no)$/.test(normU)) {
      return true
    }
  }
  if (ACK_ONLY_NO_GOODBYE_RE.test(normU) && !OFFERED_FURTHER_HELP_RE.test(normA)) {
    return false
  }
  return false
}

function isBridgeCompleteFarewellSentence(rawText: string): boolean {
  const clean = sanitizeBridgeAssistantTranscriptText(rawText)
  if (!clean || clean.includes("?")) return false
  const words = clean.split(/\s+/).filter(Boolean)
  if (words.length < 4) return false
  if (!/[.!¡]$/.test(clean)) return false
  const norm = normalizeSearch(clean)
  if (
    /\b(?:a\s+tacos|en\s+tacos|de\s+tacos|una\s+excelente|un\s+excelente|un\s+buen|have\s+a\s+great|have\s+a\s+wonderful|calling\s+tacos|for\s+calling|gracias\s+por|que\s+tengas|espero\s+que)$/.test(
      norm
    )
  ) {
    return false
  }
  return /\b(?:tacos\s+gavilan|excelente\s+(?:dia|tarde|noche)|buen(?:a|as)?\s+(?:dia|tarde|tardes|noche|noches)|wonderful\s+(?:day|evening|night)|great\s+(?:day|evening|night|rest\s+of\s+your\s+day)|good\s+(?:day|evening|night|rest\s+of\s+your\s+day)|hasta\s+luego|adios|cuidate|take\s+care|goodbye|bye)\b/.test(
    norm
  )
}

const BRIDGE_MEANINGFUL_NON_LATIN_SPEECH_RE =
  /(?:안녕하세요|안녕|영업|주문|메뉴|타코|부리또|얼마|감사|잠시만|你好|您好|请问|营业|菜单|点餐|塔可|多少钱|谢谢|等一下|こんにちは|こんばんは|すみません|営業|メニュー|注文|タコス|ブリトー|いくら|ありがとう|ちょっと待って|مرحبا|السلام|مفتوح|قائمة|طلب|تاكو|شكرا|здравствуйте|привет|открыт|меню|заказ|тако|сколько|спасибо|नमस्ते|खुला|मेनू|ऑर्डर|टैको|कितना|धन्यवाद|բարև|բաց|մենյու|պատվեր|տակո|շնորհակալ)/u

const BRIDGE_NON_LATIN_LOANWORD_FOOD_RE =
  /(?:타코|부리또|퀘사디아|호르차타|塔可|卷饼|タコス|ブリトー|ケサディーヤ|تاكو|بوريتو|тако|буррито|टैको|बुरिटो|տակո)/u

/**
 * Filtra transcripciones cortas en alfabeto no latino producidas por ruido vial/motor en llamadas telefónicas
 * (ej. `"क्या से है? यह जो कि है, सब ठीक है, लेकिन"`), evitando que Kore interrumpa diciendo
 * `"la llamada no se escucha claramente"` cuando la conversación transcurre en español o inglés.
 */
const FORBIDDEN_BRIDGE_FOREIGN_SCRIPT_RE =
  /[\p{Script=Devanagari}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Thai}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Tamil}\p{Script=Telugu}]/u

function hasDisallowedBridgeForeignScript(rawText: string): boolean {
  const s = String(rawText || "").trim()
  return Boolean(s && FORBIDDEN_BRIDGE_FOREIGN_SCRIPT_RE.test(s))
}

const FORBIDDEN_BRIDGE_CODE_LEAK_RE =
  /(?:className\s*=|replace_from\s*:|target_file\s*:|onClick\s*=\s*\{|useState\s*\(|useEffect\s*\(|<[a-z]+\s+className|<div\b|<span\b|<button\b|\bconst\s+[a-zA-Z_$][a-zA-Z0-9_$]*\s*=\s*(?:\(|\[|\{|React\.)|\bimport\s+\{[^}]+\}\s+from\s+['"]|\bexport\s+(?:default\s+)?function\s+[A-Z])/i

function hasDisallowedBridgeCodeOrToolLeak(rawText: string): boolean {
  const s = String(rawText || "").trim()
  return Boolean(s && FORBIDDEN_BRIDGE_CODE_LEAK_RE.test(s))
}

function isBridgeTicketNotFoundAdmission(rawText: string): boolean {
  const norm = normalizeSearch(rawText).replace(/['’`]+/g, "").replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim()
  if (!norm) return false
  return /\b(?:sin\s+ticket|no\s+(?:tengo|conservo|encuentro|hallo|traigo|me\s+dieron|salio|veo)\s+(?:el\s+|mi\s+|ningun\s+)?(?:ticket|recibo|comprobante|codigo|numero)|lo\s+(?:tire|perdi|bote)|se\s+(?:me\s+)?perdio|(?:tire|perdi|bote)\s+(?:el\s+|mi\s+)?(?:ticket|recibo)|dont\s+have\s+(?:the\s+|a\s+|my\s+)?(?:receipt|ticket)|no\s+(?:receipt|ticket)|threw\s+(?:it|the\s+receipt|my\s+receipt)\s+away|lost\s+(?:it|the\s+receipt|my\s+receipt)|cant\s+find\s+(?:it|the\s+receipt|my\s+receipt)|couldnt\s+find\s+(?:it|the\s+receipt))\b/i.test(
    norm
  )
}

function isBridgeNonLatinRoadNoise(rawText: string, hasLatinCallerHistory: boolean): boolean {
  const raw = String(rawText || "").trim()
  if (!raw) return false
  if (/[\p{Script=Latin}0-9]/u.test(raw)) return false
  if (!FORBIDDEN_BRIDGE_FOREIGN_SCRIPT_RE.test(raw)) return false
  if (hasLatinCallerHistory && !BRIDGE_NON_LATIN_LOANWORD_FOOD_RE.test(raw)) {
    return true
  }
  return !BRIDGE_MEANINGFUL_NON_LATIN_SPEECH_RE.test(raw)
}

function normalizeCallbackReasonToSpanish(rawReason: string): string {
  const clean = redactBridgeProfanity(String(rawReason || "").trim())
  if (!clean) return "Solicita hablar con el gerente en turno."
  if (/^(?:the\s+)?(?:caller|customer)\s+(?:requested|asked|wants?)\s+to\s+speak\s+(?:with|to)\s+(?:the|a)\s+(?:manager|representative|person|human|employee)\.?$/i.test(clean)) {
    return "Solicita hablar con el gerente en turno."
  }
  if (/^(?:requested|asked)\s+to\s+speak\s+(?:with|to)\s+(?:the|a)\s+(?:manager|representative|person|human|employee)\.?$/i.test(clean)) {
    return "Solicita hablar con el gerente en turno."
  }
  if (/^(?:speak\s+(?:with|to)\s+(?:the|a)\s+manager|manager\s+callback(?:\s+request)?|callback\s+request|wants\s+manager)\.?$/i.test(clean)) {
    return "Solicita hablar con el gerente en turno."
  }
  if (/^(?:the\s+)?(?:caller|customer)?\s*reported\s+(?:a\s+)?lost\s+item(?:\s+in(?:side)?\s+the\s+store)?\.?$/i.test(clean)) {
    return "Reporta un objeto olvidado dentro de la sucursal."
  }
  if (/^lost\s+item(?:\s+in(?:side)?\s+the\s+store)?\.?$/i.test(clean)) {
    return "Reporta un objeto olvidado dentro de la sucursal."
  }
  const lostObjMatch = clean.match(
    /^(?:the\s+)?(?:caller|customer)?\s*(?:reported\s+(?:that\s+)?(?:he|she|they)\s+)?(?:lost|left|forgot)\s+(?:his|her|their|a|an|my|the)\s+(wallet|purse|phone|cell\s*phone|iphone|keys|car\s+keys|id|identification|driver'?s?\s+license|credit\s+card|debit\s+card|card|bag|backpack|glasses|sunglasses|hat|jacket|item)\b/i
  )
  if (lostObjMatch) {
    const objKey = lostObjMatch[1].toLowerCase().replace(/\s+/g, " ")
    const objMap: Record<string, string> = {
      wallet: "su cartera",
      purse: "su bolsa/cartera",
      phone: "su teléfono celular",
      "cell phone": "su teléfono celular",
      cellphone: "su teléfono celular",
      iphone: "su teléfono celular",
      keys: "sus llaves",
      "car keys": "las llaves de su auto",
      id: "su identificación",
      identification: "su identificación",
      "driver license": "su licencia/identificación",
      "driver's license": "su licencia/identificación",
      "drivers license": "su licencia/identificación",
      "credit card": "su tarjeta bancaria",
      "debit card": "su tarjeta bancaria",
      card: "su tarjeta",
      bag: "su bolsa",
      backpack: "su mochila",
      glasses: "sus lentes",
      sunglasses: "sus lentes de sol",
      hat: "su gorra/sombrero",
      jacket: "su chamarra",
      item: "un objeto personal"
    }
    return `Reporta que olvidó o perdió ${objMap[objKey] || "un objeto personal"} en la sucursal.`
  }
  if (/^(?:the\s+)?(?:caller|customer)\s+(?:wants?\s+to\s+)?(?:share|leave|express|give)\s+(?:positive\s+)?(?:feedback|compliment|appreciation|praise)\b/i.test(clean)) {
    return "Llamó para compartir felicitaciones y agradecimiento al equipo de la sucursal."
  }
  if (/^(?:the\s+)?(?:caller|customer)\s+(?:does\s+not\s+consent(?:\s+to\s+(?:talk|speak|talking|speaking))?|refused\s+to\s+(?:talk|speak)|does\s+not\s+want\s+to\s+(?:talk|speak))\s+(?:to|with)\s+(?:an?\s+)?ai\b/i.test(clean)) {
    return "Prefiere atención directa con una persona o gerente en turno."
  }
  if (/^(?:the\s+)?(?:caller|customer)?\s*(?:reported\s+)?missing\s+item(?:s)?\s+(?:in|from)\s+(?:their\s+|an?\s+)?order\.?$/i.test(clean)) {
    return "Reporta artículo faltante en su orden y solicita apoyo del gerente."
  }
  if (/^(?:the\s+)?(?:caller|customer)?\s*(?:requesting|requested|wants?)\s+(?:a\s+)?refund\.?$/i.test(clean)) {
    return "Solicita revisión de reembolso con el gerente en turno."
  }
  if (/^(?:the\s+)?(?:caller|customer)?\s*(?:reported\s+)?(?:a\s+)?(?:billing|charge|double\s+charge|payment)\s+issue\.?$/i.test(clean)) {
    return "Reporta problema de cobro o pago y solicita apoyo del gerente."
  }
  if (/^(?:the\s+)?(?:caller|customer)?\s*(?:reported\s+)?(?:an?\s+)?order\s+issue\.?$/i.test(clean)) {
    return "Reporta un problema con su orden y solicita apoyo del gerente."
  }
  return clean
}

const BRIDGE_TOAST_FALLBACK_GUID_BY_ID: Record<number, string> = {
  1: "acf15327-54c8-4da4-8d0d-3ac0544dc422",
  3: "5f4a006e-9a6e-4bcf-b5bd-7f5e9d801a02",
  4: "e0345b1f-d6d6-40b2-bd06-5f9f4fd944e8",
  5: "475bc112-187d-4b9c-884d-1f6a041698ce",
  6: "8685e942-3f07-403a-afb6-faec697cd2cb",
  7: "9625621e-1b5e-48d7-87ae-7094fab5a4fd",
  8: "5fbb58f5-283c-4ea4-9415-04100ee6978b",
  9: "3c2d8251-c43c-43b8-8306-387e0a4ed7c2",
  10: "3a803939-eb13-4def-a1a4-462df8e90623",
  11: "47256ade-2cd4-4073-9632-84567ad9e2c8",
  12: "42ed15a6-106b-466a-9076-1e8f72451f6b",
  13: "a83901db-2431-4283-834e-9502a2ba4b3b",
  14: "80a1ec95-bc73-402e-8884-e5abbe9343e6",
  15: "95866cfc-eeb8-4af9-9586-f78931e1ea04",
  16: "b7f63b01-f089-4ad7-a346-afdb1803dc1a"
}

interface BridgeTicketHit {
  ticketNumber: string
  channel: string
  itemsSummary: string
  statusText?: string
  customerName?: string
  source:
    | "order_ready_announcements"
    | "dt_orders"
    | "delivery_packing_audits"
    | "gavilan_pos_orders"
    | "delivery_platform_orders"
    | "app_orders"
    | "toast_live_api"
}

interface BridgeTicketRange {
  minOrder: number | null
  maxOrder: number | null
  count: number
  businessDate: string
}

let bridgeToastTokenCache: { token: string; expiresAt: number } | null = null
const bridgeDiningMapCache = new Map<string, { expiresAt: number; map: Record<string, string> }>()
const bridgeToastDayCache = new Map<
  string,
  { expiresAt: number; byTicket: Map<string, BridgeTicketHit>; orders: BridgeTicketHit[]; complete: boolean; nextPage: number }
>()
const bridgeValidatedTicketsPerCall = new Map<string, Set<string>>()
const bridgeLastValidatedOrderPerCall = new Map<
  string,
  { ticketNumber: string; customerName?: string; businessDate: string; storeId: number; channel?: string }
>()
const bridgeSpokenNamePerCall = new Map<string, string>()
const bridgePhoneMismatchWarnedPerCall = new Map<string, string>()
const bridgeMissingNameAttempts = new Map<string, number>()
const bridgeVagueDeliveryAttempts = new Map<string, number>()
const bridgeToolIdempotencyCache = new Map<
  string,
  {
    at: number
    result: {
      response: Record<string, unknown>
      shouldEndCall: boolean
      hadCallback: boolean
      callbackMeta?: { id: string | null; summary: string; callerName: string; ticket: string | null; category: string }
    }
  }
>()

function normalizeToolArgsCanonical(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(normalizeToolArgsCanonical)
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      out[k] = normalizeToolArgsCanonical((val as Record<string, unknown>)[k])
    }
    return out
  }
  if (typeof val === "string") return val.replace(/\s+/g, " ").trim().toLowerCase()
  return val
}

function buildBridgeToolIdempotencyKey(callSid: string, toolName: string, toolArgs: Record<string, any>): string {
  return `${callSid}|${toolName}|${JSON.stringify(normalizeToolArgsCanonical(toolArgs || {}))}`
}

function cleanBridgeSpokenTicket(rawInput: string): { isNoTicket: boolean; ticketNumber: string; candidates: string[] } {
  const raw = String(rawInput || "").trim()
  if (!raw) return { isNoTicket: false, ticketNumber: "", candidates: [] }
  const folded = normalizeSearch(raw).replace(/['’`]+/g, "")
  if (
    folded === "sin ticket" ||
    folded === "no ticket" ||
    folded === "none" ||
    folded === "n/a" ||
    /\b(sin\s*(?:el\s*)?(?:ticket|recibo|comprobante)|no\s*(?:tengo|traigo|conservo|guarde|me\s*dieron)\s*(?:el\s*|mi\s*)?(?:ticket|recibo)?|perdi\s*(?:el\s*|mi\s*)?(?:ticket|recibo)|lo\s*(?:tire|perdi)|no\s*ticket|without\s*(?:a\s*|the\s*)?(?:ticket|receipt)|lost\s*(?:my\s*|the\s*)?(?:ticket|receipt))\b/i.test(
      folded
    )
  ) {
    return { isNoTicket: true, ticketNumber: "SIN TICKET", candidates: [] }
  }
  let working = raw
    .replace(/\([^)]*\)/g, " ")
    .replace(/[¿?¡!.,;:"'’`]+/g, " ")
    .replace(
      /\b(?:del?\s+d[ií]a\s+de\s+(?:hoy|ayer)|del?\s+(?:hoy|ayer|anoche)|el\s+d[ií]a\s+de\s+(?:hoy|ayer)|from\s+(?:today|yesterday|last\s+night)|(?:de\s+)?(?:hoy|ayer|anoche|ahorita|today|yesterday|tonight|last\s+night))\b/gi,
      " "
    )
    .replace(/\s+/g, " ")
    .trim()
  working = working
    .replace(
      /^(?:(?:mi|el|la|my|the|este|ese)\s+)*(?:(?:ticket|recibo|comprobante|orden|order|receipt|check|cheque|folio|c[oó]digo|code|n[uú]mero|numero|number|num|no)\s*(?:de\s+(?:la\s+|mi\s+|doordash|door\s*dash|uber(?:\s*eats)?|grubhub)?\s*(?:orden|compra|ticket|recibo)?\s*)?(?:es|fue|era|ser[ií]a|is|was|el|la|n[uú]mero|numero|number|num|no|#|:|-)*\s*)+/i,
      ""
    )
    .replace(/^(?:doordash|door\s+dash|uber\s*eats|uber|grubhub|dd|sf|cav)\s+(?=[#A-Za-z0-9])/i, "")
    .replace(/^d\s+d\s+(?=[A-Za-z0-9])/i, "")
    .replace(/^(?:es|fue|era|is|was)?\s*(?:el|la|the)?\s*[#:\-]+\s*/i, "")
    .replace(/^(?:el|la|the)\s+(?=[#A-Za-z0-9])/i, "")
    .replace(/^#+/, "")
    .trim()

  // P1.4: Colapsar códigos de 4 a 10 caracteres dictados letra por letra / con espacios o guiones ("5 6 C 3 A 8 C A" -> "56C3A8CA")
  working = working.replace(/\b([A-Za-z0-9])(?:[\s\-]+([A-Za-z0-9])){3,9}\b/g, (seq) => {
    const collapsed = seq.replace(/[\s\-]+/g, "")
    if (collapsed.length >= 4 && collapsed.length <= 10 && (/\d/.test(collapsed) || /^[A-Fa-f]{4,10}$/.test(collapsed))) {
      return collapsed
    }
    return seq
  })

  const isCodeToken = (t: string) => /\d/.test(t) || /^[A-Fa-f]{4,10}$/.test(t)
  const explicitHash = working.match(/#\s*([A-Za-z0-9][A-Za-z0-9\-]{0,19})/) || raw.match(/#\s*([A-Za-z0-9][A-Za-z0-9\-]{0,19})/)
  let token = ""
  if (explicitHash && isCodeToken(explicitHash[1])) token = explicitHash[1].trim()
  else if (/^[A-Za-z0-9][A-Za-z0-9\-]{0,19}$/.test(working) && isCodeToken(working)) token = working
  else {
    const matches = Array.from(working.matchAll(/\b([A-Za-z0-9][A-Za-z0-9\-]{0,19})\b/g))
      .map((m) => m[1])
      .filter(isCodeToken)
    if (matches.length > 0) token = matches[0]
  }
  if (!token) return { isNoTicket: false, ticketNumber: "", candidates: [] }
  const strippedHyphenHex = /^[A-Fa-f0-9\-]{5,14}$/.test(token) && token.includes("-") ? token.replace(/-/g, "") : token
  const baseToken = strippedHyphenHex.length >= 4 && strippedHyphenHex.length <= 10 ? strippedHyphenHex : token
  let upper = /^\d+$/.test(baseToken) ? baseToken : baseToken.toUpperCase()
  const set = new Set<string>([upper])
  if (/^\d+$/.test(upper)) {
    set.add(upper.replace(/^0+(?=\d)/, ""))
  } else {
    set.add(baseToken.toLowerCase())
    // v38: Manejar prefijo pegado "DD527414EE" (DD + 8 hex = 10 chars) sin romper códigos hex reales de 8 chars que inician con DD
    const gluedDd = upper.match(/^DD([0-9A-F]{8})$/)
    if (gluedDd) {
      const strippedDd = gluedDd[1]
      set.add(strippedDd)
      set.add(strippedDd.toLowerCase())
      set.add(`DD ${strippedDd}`)
      upper = strippedDd
    }
    if (/^[A-F0-9]{6,10}$/.test(upper)) {
      set.add(`DD ${upper}`)
      set.add(`SF ${upper}`)
      set.add(`CAV ${upper}`)
    }
  }
  const canonical = /^\d+$/.test(upper) ? upper.replace(/^0+(?=\d)/, "") : upper
  return { isNoTicket: false, ticketNumber: canonical, candidates: Array.from(set) }
}

function shiftBridgeIsoDays(iso: string, deltaDays: number): string {
  const [y, m, d] = iso.split("-").map(Number)
  return new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + deltaDays)).toISOString().slice(0, 10)
}

function resolveBridgeTicketBusinessDate(purchaseDateText?: string | null, pt = getPacificNow()): string {
  const base = pt.businessDate
  const raw = String(purchaseDateText || "").trim()
  if (!raw) return base
  const iso = raw.match(/\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/)
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`
  const norm = normalizeSearch(raw)
  const slash = norm.match(/\b(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](20\d{2}|\d{2}))?\b/)
  if (slash) {
    const mm = Number(slash[1])
    const dd = Number(slash[2])
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      let yyyy = slash[3] ? (slash[3].length === 2 ? 2000 + Number(slash[3]) : Number(slash[3])) : Number(base.slice(0, 4))
      const cand = `${String(yyyy).padStart(4, "0")}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`
      if (!slash[3] && cand > shiftBridgeIsoDays(base, 2)) yyyy -= 1
      return `${String(yyyy).padStart(4, "0")}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`
    }
  }
  const MONTH_MAP: Record<string, number> = {
    enero: 1, ene: 1, january: 1, jan: 1,
    febrero: 2, feb: 2, february: 2,
    marzo: 3, mar: 3, march: 3,
    abril: 4, abr: 4, april: 4, apr: 4,
    mayo: 5, may: 5,
    junio: 6, jun: 6, june: 6,
    julio: 7, jul: 7, july: 7,
    agosto: 8, ago: 8, august: 8, aug: 8,
    septiembre: 9, setiembre: 9, sep: 9, sept: 9, september: 9,
    octubre: 10, oct: 10, october: 10,
    noviembre: 11, nov: 11, november: 11,
    diciembre: 12, dic: 12, december: 12, dec: 12
  }
  const monthNamesPat = Object.keys(MONTH_MAP).join("|")
  const m1 = norm.match(new RegExp(`\\b(${monthNamesPat})\\s+(?:el\\s+|de\\s+)?(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*(?:de|del|,)?\\s*(20\\d{2}))?\\b`))
  const m2 = !m1
    ? norm.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:de\\s+)?(${monthNamesPat})(?:\\s*(?:de|del|,)?\\s*(20\\d{2}))?\\b`))
    : null
  if (m1 || m2) {
    const mm = MONTH_MAP[m1 ? m1[1] : m2![2]]
    const dd = Number(m1 ? m1[2] : m2![1])
    const explicitYearRaw = m1 ? m1[3] : m2![3]
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      const baseYear = Number(base.slice(0, 4))
      let yyyy = explicitYearRaw ? Number(explicitYearRaw) : baseYear
      const candBaseYear = `${String(baseYear).padStart(4, "0")}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`
      // Si el cliente dijo el año pasado por desliz verbal ("noviembre 24 del 2025" siendo 25 nov 2026), corregir al año actual
      if (explicitYearRaw && yyyy === baseYear - 1) {
        const diffDays = Math.abs(
          Math.round((new Date(`${candBaseYear}T12:00:00Z`).getTime() - new Date(`${base}T12:00:00Z`).getTime()) / 86400000)
        )
        if (diffDays <= 21 && candBaseYear <= shiftBridgeIsoDays(base, 1)) {
          yyyy = baseYear
        }
      }
      const cand = `${String(yyyy).padStart(4, "0")}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`
      if (!explicitYearRaw && cand > shiftBridgeIsoDays(base, 2)) yyyy -= 1
      return `${String(yyyy).padStart(4, "0")}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`
    }
  }
  if (/\b(antier|anteayer|day\s+before\s+yesterday|(?:hace\s+)?(?:dos|2)\s+dias|2\s+days\s+ago|two\s+days\s+ago)\b/.test(norm)) {
    return shiftBridgeIsoDays(base, -2)
  }
  const daysAgoMatch = norm.match(/\b(?:hace\s+(\d{1,2})\s+dias|(\d{1,2})\s+days\s+ago)\b/)
  if (daysAgoMatch) {
    const n = Number(daysAgoMatch[1] || daysAgoMatch[2])
    if (Number.isFinite(n) && n >= 1 && n <= 31) return shiftBridgeIsoDays(base, -n)
  }
  if (/\b(ayer|yesterday)\b/.test(norm)) return shiftBridgeIsoDays(base, -1)
  if (/\b(anoche|last\s+night)\b/.test(norm)) return pt.hour < 6 ? base : shiftBridgeIsoDays(base, -1)
  if (/\b(hoy|el\s+dia\s+de\s+hoy|ahorita|acabo\s+de|esta\s+(?:manana|tarde|noche)|today|right\s+now|just\s+now|tonight|this\s+(?:morning|afternoon|evening)|earlier)\b/.test(norm)) {
    return base
  }
  const pastWeekdays: Array<{ re: RegExp; dow: number }> = [
    { re: /\b(domingo|sunday)\b/, dow: 0 },
    { re: /\b(lunes|monday)\b/, dow: 1 },
    { re: /\b(martes|tuesday)\b/, dow: 2 },
    { re: /\b(miercoles|wednesday)\b/, dow: 3 },
    { re: /\b(jueves|thursday)\b/, dow: 4 },
    { re: /\b(viernes|friday)\b/, dow: 5 },
    { re: /\b(sabado|saturday)\b/, dow: 6 }
  ]
  for (const pw of pastWeekdays) {
    if (pw.re.test(norm)) {
      const [by, bm, bd] = base.split("-").map(Number)
      const baseDow = new Date(Date.UTC(by, (bm || 1) - 1, bd || 1)).getUTCDay()
      let diff = (baseDow - pw.dow + 7) % 7
      if (diff === 0 && /\b(pasad[oa]|last)\b/.test(norm)) diff = 7
      return shiftBridgeIsoDays(base, -diff)
    }
  }
  return base
}

function summarizeBridgeItems(rawItems: unknown): string {
  if (!rawItems) return ""
  let arr: any[] = []
  if (Array.isArray(rawItems)) arr = rawItems
  else if (typeof rawItems === "string") {
    const t = rawItems.trim()
    if (t.startsWith("[")) {
      try {
        const p = JSON.parse(t)
        if (Array.isArray(p)) arr = p
      } catch {
        return t.slice(0, 160)
      }
    } else return t.slice(0, 160)
  }
  const parts: string[] = []
  for (const it of arr) {
    if (!it || typeof it !== "object" || it.voided === true) continue
    const name = String(it.displayName || it.name || it.title || "").trim()
    if (!name) continue
    const q = Number(it.quantity ?? 1)
    parts.push(`${Number.isFinite(q) && q > 0 ? q : 1}x ${name}`)
    if (parts.length >= 6) break
  }
  if (parts.length === 0) return ""
  return parts.join(", ") + (arr.length > parts.length ? ` (+${arr.length - parts.length} más)` : "")
}

function friendlyBridgeChannel(raw: string | null | undefined): string {
  const c = String(raw || "").trim()
  if (!c) return "POS Sucursal"
  const u = c.toUpperCase()
  if (u === "FOR_HERE" || u === "DINE_IN") return "Comedor (Dine-In)"
  if (u === "TOGO" || u === "TAKE_OUT" || u === "TAKEOUT") return "Para Llevar (Take-Out)"
  if (u === "DRIVE_THRU" || u === "DRIVETHRU") return "Drive-Thru"
  if (u.includes("UBER")) return "Uber Eats"
  if (u.includes("DOORDASH") || u.includes("DOOR DASH")) return "DoorDash"
  if (u.includes("GRUBHUB")) return "Grubhub"
  if (u.includes("ONLINE")) return "tacosgavilan.com (Online)"
  return c
}

async function getBridgeToastToken(secrets: BridgeSecrets): Promise<string | null> {
  if (bridgeToastTokenCache && Date.now() < bridgeToastTokenCache.expiresAt) {
    return bridgeToastTokenCache.token
  }
  if (!secrets.toastClientId || !secrets.toastClientSecret) return null
  const res = await fetch(`${secrets.toastApiHost}/authentication/v1/authentication/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: secrets.toastClientId,
      clientSecret: secrets.toastClientSecret,
      userAccessType: "TOAST_MACHINE_CLIENT"
    }),
    signal: AbortSignal.timeout(6000)
  })
  if (!res.ok) throw new Error(`Toast auth HTTP ${res.status}`)
  const data = await res.json()
  const tok = String(data?.token?.accessToken || "").trim()
  if (!tok) throw new Error("Empty Toast accessToken")
  bridgeToastTokenCache = { token: tok, expiresAt: Date.now() + 55 * 60_000 }
  return tok
}

async function getBridgeDiningOptionsMap(host: string, token: string, storeGuid: string): Promise<Record<string, string>> {
  const hit = bridgeDiningMapCache.get(storeGuid)
  if (hit && Date.now() < hit.expiresAt) return hit.map
  try {
    const res = await fetch(`${host}/config/v2/diningOptions`, {
      headers: { Authorization: `Bearer ${token}`, "Toast-Restaurant-External-ID": storeGuid },
      signal: AbortSignal.timeout(4500)
    })
    if (!res.ok) return hit?.map || {}
    const arr = await res.json().catch(() => [])
    const map: Record<string, string> = {}
    if (Array.isArray(arr)) {
      for (const o of arr) {
        if (o?.guid && o?.name) map[String(o.guid)] = String(o.name)
      }
    }
    bridgeDiningMapCache.set(storeGuid, { expiresAt: Date.now() + 10 * 60_000, map })
    return map
  } catch {
    return hit?.map || {}
  }
}

const BRIDGE_TOAST_FIELDS =
  "guid,externalId,displayNumber,voided,deleted,source,diningOption,checks.voided,checks.deleted,checks.displayNumber,checks.tabName,checks.customer,checks.selections.displayName,checks.selections.quantity,checks.selections.voided"

function formatBridgeDeliveryAuditStatus(rawStatus: unknown): string {
  const s = String(rawStatus || "").toUpperCase().trim()
  if (s === "PACKED_AND_SEALED" || s === "READY") return "Lista y sellada esperando entrega"
  if (s === "DELIVERED") return "Ya fue entregada"
  if (s === "MATCHED") return "Empacándose en mostrador"
  if (s === "PENDING_MATCH") return "En preparación en cocina"
  if (s === "UNCLAIMED_2H") return "Lista sin recoger (+2 horas)"
  if (s === "DISPUTED") return "Marcada en revisión"
  return ""
}

function foldBridgePhoneticToken(tok: string): string {
  return normalizeSearch(tok)
    .replace(/[^a-z0-9]/g, "")
    .replace(/ph/g, "f")
    .replace(/chr/g, "cr")
    .replace(/th/g, "t")
    .replace(/kh/g, "k")
    .replace(/jh/g, "j")
    .replace(/([aeiou])h(?=[nrml]|$)/g, "$1")
    .replace(/^h/, "")
    .replace(/qu/g, "k")
    .replace(/k/g, "c")
    .replace(/ll/g, "y")
    .replace(/[yj]/g, "j")
    .replace(/z/g, "s")
    .replace(/v/g, "b")
    .replace(/(?:ea|ee|ie|ei)/g, "i")
    .replace(/e$/g, "")
    .replace(/(.)\1+/g, "$1")
}

function bridgeLevenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]
    dp[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = tmp
    }
  }
  return dp[b.length]
}

function bridgeFirstNamesPhoneticClose(aRaw: string, bRaw: string): boolean {
  const a = normalizeSearch(aRaw).replace(/[^a-z0-9]/g, "")
  const b = normalizeSearch(bRaw).replace(/[^a-z0-9]/g, "")
  if (!a || !b) return false
  if (a === b || (a.length >= 3 && b.includes(a)) || (b.length >= 3 && a.includes(b))) return true
  const pa = foldBridgePhoneticToken(a)
  const pb = foldBridgePhoneticToken(b)
  if (!pa || !pb) return false
  if (pa === pb) return true
  const minLen = Math.min(pa.length, pb.length)
  if (minLen >= 3 && bridgeLevenshtein(pa, pb) <= (minLen >= 5 ? 2 : 1)) return true
  return false
}

function matchBridgeCustomerFuzzy(rowName: unknown, queryCustomer: string): boolean {
  const cr = normalizeSearch(String(rowName || "")).replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim()
  const cq = normalizeSearch(queryCustomer).replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim()
  if (!cr || !cq || cq.length < 3) return false
  if (cr === cq || cr.includes(cq) || (cr.length >= 4 && cq.includes(cr))) return true
  const rToks = cr.split(" ").filter(Boolean)
  const qToks = cq.split(" ").filter(Boolean)
  // Bloquear falso positivo cuando ambos incluyen apellido/inicial distinta ("Maria G." vs "Maria R.")
  if (rToks.length >= 2 && qToks.length >= 2) {
    const rLast = rToks[rToks.length - 1]
    const qLast = qToks[qToks.length - 1]
    if (rLast[0] !== qLast[0] && !bridgeFirstNamesPhoneticClose(rLast, qLast)) {
      return false
    }
  }
  const qLong = qToks.filter((t) => t.length >= 3)
  if (qLong.length > 0 && qLong.every((t) => cr.includes(t))) return true
  // v38: Soportar "Kim Hernandez" <-> "Kim H." y variantes fonéticas ES/EN ("Jazmine B." <-> "Yasmín B", "Dean W" <-> "Den W")
  if (rToks.length >= 1 && qToks.length >= 1) {
    const firstClose = bridgeFirstNamesPhoneticClose(rToks[0], qToks[0])
    if (firstClose) {
      if (rToks.length === 1 || qToks.length === 1) {
        const pa = foldBridgePhoneticToken(rToks[0])
        const pb = foldBridgePhoneticToken(qToks[0])
        if (rToks[0] === qToks[0] || (pa && pb && pa === pb)) return true
        const minLen = Math.min(pa.length, pb.length)
        return minLen >= 5 && bridgeLevenshtein(pa, pb) <= 1
      }
      const rLast = rToks[rToks.length - 1]
      const qLast = qToks[qToks.length - 1]
      if (rLast[0] === qLast[0]) return true
      if (bridgeFirstNamesPhoneticClose(rLast, qLast)) return true
    }
  }
  return false
}

/**
 * P0.4 Protección ci_small 2 GB RAM:
 * Obtiene observedRange ÚNICAMENTE cuando hit === null usando limit=1 asc y limit=1 desc
 * (cero descargas masivas limit=1000 y concurrencia estricta <= 2).
 */
async function fetchBridgeObservedTicketRange(
  storeCode: string,
  storeGuid: string,
  businessDate: string
): Promise<BridgeTicketRange | null> {
  const oraScopeFilter = storeCode
    ? `or=(store_code.eq.${encodeURIComponent(storeCode)},store_id.eq.${encodeURIComponent(storeGuid)})`
    : `store_id=eq.${encodeURIComponent(storeGuid)}`

  const [oraMinRows, oraMaxRows] =
    storeGuid || storeCode
      ? await Promise.all([
          pgSelect(`order_ready_announcements?business_date=eq.${businessDate}&${oraScopeFilter}&select=order_number&order=created_at.asc&limit=1`),
          pgSelect(`order_ready_announcements?business_date=eq.${businessDate}&${oraScopeFilter}&select=order_number&order=created_at.desc&limit=1`)
        ])
      : [[], []]

  const [dtMinRows, dtMaxRows] = storeGuid
    ? await Promise.all([
        pgSelect(`dt_orders?store_id=eq.${encodeURIComponent(storeGuid)}&business_date=eq.${businessDate}&select=order_number&order=opened_at.asc&limit=1`),
        pgSelect(`dt_orders?store_id=eq.${encodeURIComponent(storeGuid)}&business_date=eq.${businessDate}&select=order_number&order=opened_at.desc&limit=1`)
      ])
    : [[], []]

  const samples = [...oraMinRows, ...oraMaxRows, ...dtMinRows, ...dtMaxRows]
  if (samples.length === 0) return null
  const serialNums: number[] = []
  for (const r of samples) {
    const rawOrd = String(r?.order_number || "").trim()
    if (/^\d+$/.test(rawOrd)) {
      const n = Number(rawOrd)
      if (n >= 1 && n <= 9999) serialNums.push(n)
    }
  }
  const minOrder = serialNums.length > 0 ? Math.min(...serialNums) : null
  const maxOrder = serialNums.length > 0 ? Math.max(...serialNums) : null
  const estimatedCount =
    minOrder !== null && maxOrder !== null && maxOrder >= minOrder
      ? Math.max(samples.length, maxOrder - minOrder + 1)
      : samples.length
  return {
    minOrder,
    maxOrder,
    count: estimatedCount,
    businessDate
  }
}

async function queryBridgeSupabaseTickets(
  storeIdNum: number,
  storeCode: string,
  storeGuid: string,
  businessDate: string,
  canonicalTicket: string,
  candidates: string[],
  customerName?: string | null
): Promise<{ hit: BridgeTicketHit | null; observedRange: BridgeTicketRange | null }> {
  const inListEncoded = candidates.map((c) => encodeURIComponent(c)).join(",")
  const numericCands = candidates.filter((c) => /^\d+$/.test(c))
  const cleanCust = String(customerName || "").trim()
  const recentAuditIso = encodeURIComponent(new Date(Date.now() - 36 * 3600_000).toISOString())
  const wildcardTicket = canonicalTicket ? encodeURIComponent(`%${canonicalTicket}%`) : ""
  const observedRange: BridgeTicketRange | null = null

  // Wave 1 (concurrencia <= 3): Tablas operativas primarias en tiempo real
  const [oraRows, dtRows, dpaRows] = await Promise.all([
    candidates.length > 0
      ? pgSelect(
          `order_ready_announcements?business_date=eq.${businessDate}&order_number=in.(${inListEncoded})&select=store_id,store_code,order_number,dining_option,items_summary&limit=10`
        )
      : Promise.resolve([]),
    candidates.length > 0 && storeGuid
      ? pgSelect(
          `dt_orders?store_id=eq.${encodeURIComponent(storeGuid)}&business_date=eq.${businessDate}&order_number=in.(${inListEncoded})&select=order_number,order_guid,half_hour_slot&limit=5`
        )
      : Promise.resolve([]),
    candidates.length > 0 || cleanCust.length >= 3
      ? pgSelect(
          `delivery_packing_audits?store_id=eq.${storeIdNum}&created_at=gte.${recentAuditIso}&select=toast_display_number,platform,dining_option_name,customer_name,status,courier_order_reference,items_json,quick_checks&order=created_at.desc&limit=60`
        )
      : Promise.resolve([])
  ])

  const ora = oraRows.find((r) => {
    const sid = String(r.store_id || "").trim()
    const scode = String(r.store_code || "").trim()
    return (storeCode && (scode === storeCode || sid === storeCode)) || (storeGuid && sid === storeGuid) || sid === String(storeIdNum)
  })
  if (ora) {
    return {
      observedRange,
      hit: {
        ticketNumber: String(ora.order_number || canonicalTicket).trim(),
        channel: friendlyBridgeChannel(ora.dining_option),
        itemsSummary: summarizeBridgeItems(ora.items_summary),
        source: "order_ready_announcements"
      }
    }
  }
  if (dtRows.length > 0) {
    return {
      observedRange,
      hit: {
        ticketNumber: String(dtRows[0].order_number || canonicalTicket).trim(),
        channel: "Drive-Thru",
        itemsSummary: "",
        source: "dt_orders"
      }
    }
  }
  const candUpperSet = new Set(candidates.map((c) => c.toUpperCase()))
  const dpaByNum = dpaRows.find((r) => {
    if (candidates.length === 0) return false
    const disp = String(r.toast_display_number || "").trim().toUpperCase()
    const dispStrip = /^\d+$/.test(disp) ? disp.replace(/^0+(?=\d)/, "") : disp
    const cref = String(r.courier_order_reference || "").trim().toUpperCase()
    const qc = r.quick_checks && typeof r.quick_checks === "object" ? r.quick_checks : {}
    const pk = String(qc.platformOrderKey || "").trim().toUpperCase()
    const sk = String(qc.shortOrderKey || "").trim().toUpperCase()
    return (
      candUpperSet.has(disp) ||
      candUpperSet.has(dispStrip) ||
      (cref.length > 0 && (candUpperSet.has(cref) || candidates.some((c) => c.length >= 4 && cref.includes(c.toUpperCase())))) ||
      (pk.length > 0 && candUpperSet.has(pk)) ||
      (sk.length > 0 && candUpperSet.has(sk))
    )
  })
  const dpa = dpaByNum || (cleanCust.length >= 3 ? dpaRows.find((r) => matchBridgeCustomerFuzzy(r.customer_name, cleanCust)) : undefined)
  if (dpa) {
    return {
      observedRange,
      hit: {
        ticketNumber: String(dpa.toast_display_number || dpa.courier_order_reference || canonicalTicket || "DELIVERY").trim(),
        channel: friendlyBridgeChannel(dpa.dining_option_name || dpa.platform),
        statusText: formatBridgeDeliveryAuditStatus(dpa.status) || undefined,
        customerName: String(dpa.customer_name || "").trim() || undefined,
        itemsSummary: summarizeBridgeItems(dpa.items_json),
        source: "delivery_packing_audits"
      }
    }
  }
  // Wave 2 (concurrencia <= 3, ejecutada SOLO si Wave 1 no encontró coincidencia): POS local, plataformas 3P con comodín %ticket% y App
  const [gpoRows, dpoRows, appRows] = await Promise.all([
    numericCands.length > 0
      ? pgSelect(
          `gavilan_pos_orders?business_date=eq.${businessDate}&is_voided=eq.false&or=(order_number.in.(${numericCands.join(",")}),client_order_id.ilike.${wildcardTicket})&select=store_id,store_number,order_number,client_order_id,dining_option,items&limit=10`
        )
      : canonicalTicket
        ? pgSelect(
            `gavilan_pos_orders?business_date=eq.${businessDate}&is_voided=eq.false&client_order_id=ilike.${wildcardTicket}&select=store_id,store_number,order_number,client_order_id,dining_option,items&limit=5`
          )
        : Promise.resolve([]),
    candidates.length > 0
      ? pgSelect(
          `delivery_platform_orders?store_id=eq.${storeIdNum}&business_date=eq.${businessDate}&or=(toast_display_number.in.(${inListEncoded}),platform_order_id.ilike.${wildcardTicket})&select=platform,toast_display_number,platform_order_id,toast_dining_option,toast_tab_name,items_summary&limit=5`
        )
      : cleanCust.length >= 3
        ? (() => {
            const firstTok = cleanCust.split(/\s+/)[0] || cleanCust
            const searchTok = firstTok.length >= 3 ? firstTok : cleanCust
            return pgSelect(
              `delivery_platform_orders?store_id=eq.${storeIdNum}&business_date=eq.${businessDate}&toast_tab_name=ilike.${encodeURIComponent(`%${searchTok}%`)}&select=platform,toast_display_number,platform_order_id,toast_dining_option,toast_tab_name,items_summary&limit=15`
            )
          })()
        : Promise.resolve([]),
    canonicalTicket.length >= 4
      ? pgSelect(
          `app_orders?store_id=eq.${storeIdNum}&created_at=gte.${recentAuditIso}&select=id,toast_order_guid,pickup_method,status,items_json&order=created_at.desc&limit=30`
        )
      : Promise.resolve([])
  ])

  const gpo = gpoRows.find((r) => Number(r.store_number) === storeIdNum || Number(r.store_id) === storeIdNum)
  if (gpo) {
    return {
      observedRange,
      hit: {
        ticketNumber: String(gpo.order_number || gpo.client_order_id || canonicalTicket).trim(),
        channel: friendlyBridgeChannel(gpo.dining_option),
        itemsSummary: summarizeBridgeItems(gpo.items),
        source: "gavilan_pos_orders"
      }
    }
  }
  if (dpoRows.length > 0) {
    const d =
      candidates.length > 0
        ? dpoRows[0]
        : cleanCust.length >= 3
          ? dpoRows.find((r) => matchBridgeCustomerFuzzy(r.toast_tab_name, cleanCust)) || dpoRows[0]
          : dpoRows[0]
    if (d && (candidates.length > 0 || !cleanCust || matchBridgeCustomerFuzzy(d.toast_tab_name, cleanCust))) {
      return {
        observedRange,
        hit: {
          ticketNumber: String(d.toast_display_number || d.platform_order_id || canonicalTicket || "DELIVERY").trim(),
          channel: friendlyBridgeChannel(d.toast_dining_option || d.platform),
          customerName: String(d.toast_tab_name || "").trim() || undefined,
          itemsSummary: summarizeBridgeItems(d.items_summary),
          source: "delivery_platform_orders"
        }
      }
    }
  }
  const appMatch = appRows.find((r) => {
    const idStr = String(r.id || "").toUpperCase()
    const guidStr = String(r.toast_order_guid || "").toUpperCase()
    return candidates.some((c) => {
      const u = c.toUpperCase()
      return u.length >= 4 && (idStr.startsWith(u) || idStr.endsWith(u) || guidStr.startsWith(u))
    })
  })
  if (appMatch) {
    return {
      observedRange,
      hit: {
        ticketNumber: canonicalTicket || String(appMatch.id).slice(0, 8).toUpperCase(),
        channel: `tacosgavilan.com / App (${String(appMatch.pickup_method || "pickup")})`,
        statusText: String(appMatch.status || "").trim() || undefined,
        itemsSummary: summarizeBridgeItems(appMatch.items_json),
        source: "app_orders"
      }
    }
  }
  const missRange =
    !canonicalTicket || /^\d+$/.test(canonicalTicket)
      ? await fetchBridgeObservedTicketRange(storeCode, storeGuid, businessDate)
      : null
  return { hit: null, observedRange: missRange }
}

async function queryVercelVerifyOrderFallback(params: {
  storeId: number
  ticketOrOrderNumber: string
  purchaseDateText: string
  customerName: string
}): Promise<Record<string, any> | null> {
  try {
    const secrets = await loadSecrets()
    if (!secrets.publicAppBaseUrl || !secrets.ttsSigningSecret) return null
    const ts = String(Date.now())
    const canonical = `${params.storeId}|${params.ticketOrOrderNumber}|${params.purchaseDateText}|${params.customerName}|${ts}`
    const sig = await hmacSha256Hex(secrets.ttsSigningSecret, canonical)
    const res = await fetch(`${secrets.publicAppBaseUrl}/api/phone/verify-order`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        storeId: params.storeId,
        ticketOrOrderNumber: params.ticketOrOrderNumber,
        purchaseDateText: params.purchaseDateText,
        customerName: params.customerName,
        ts,
        sig
      }),
      signal: AbortSignal.timeout(3800)
    })
    if (!res.ok) return null
    const j = await res.json().catch(() => null)
    return j && typeof j === "object" && j.ok === true ? j : null
  } catch {
    return null
  }
}

async function postBridgeDeliveryArmorPhoneNote(params: {
  storeId: number
  callSid: string
  callId?: string | null
  callbackId?: string | null
  platform?: string | null
  customerName: string
  orderCode?: string | null
  orderedItemsHint?: string | null
  callerName?: string | null
  callerPhone?: string | null
  requestType?: string | null
  noteSummaryEs: string
  noteSummaryEn?: string | null
  requestedCondiments?: string[]
  itemModifications?: string[]
  replaceCondiments?: boolean
  confirmSaveUnmatched?: boolean
  businessDate: string
}): Promise<Record<string, any>> {
  const secrets = await loadSecrets()
  if (secrets.publicAppBaseUrl && secrets.ttsSigningSecret) {
    try {
      const ts = String(Date.now())
      const canonical = `${params.storeId}|${params.callSid}|${params.customerName}|${ts}`
      const sig = await hmacSha256Hex(secrets.ttsSigningSecret, canonical)
      const res = await fetch(`${secrets.publicAppBaseUrl}/api/delivery-armor/phone-notes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storeId: params.storeId,
          source: "twilio",
          callSid: params.callSid,
          callId: params.callId || null,
          callbackId: params.callbackId || null,
          platform: params.platform || null,
          customerName: params.customerName,
          orderCode: params.orderCode || null,
          orderedItemsHint: params.orderedItemsHint || null,
          callerName: params.callerName || params.customerName,
          callerPhone: params.callerPhone || null,
          requestType: params.requestType || "condiments",
          noteSummaryEs: params.noteSummaryEs,
          noteSummaryEn: params.noteSummaryEn || null,
          requestedCondiments: params.requestedCondiments || [],
          itemModifications: params.itemModifications || [],
          replaceCondiments: Boolean(params.replaceCondiments),
          confirmSaveUnmatched: Boolean(params.confirmSaveUnmatched),
          ts,
          sig
        }),
        signal: AbortSignal.timeout(6500)
      })
      if (res.ok) {
        const j = await res.json().catch(() => null)
        if (j && typeof j === "object" && typeof j.outcome === "string") {
          return j
        }
      }
    } catch {
      // Continuar con respaldo directo a Supabase si Vercel no responde o está en despliegue
    }
  }

  // Respaldo directo a Supabase + Realtime Broadcast para cero pérdida incluso durante un deploy de Vercel
  const platRaw = normalizeSearch(params.platform || "")
  const normPlat = /doordash|door dash|dd|caviar|dortmund/.test(platRaw)
    ? "DOORDASH"
    : /uber|postmates/.test(platRaw)
      ? "UBER_EATS"
      : /grubhub|gh/.test(platRaw)
        ? "GRUBHUB"
        : /toast|online|tacosgavilan/.test(platRaw)
          ? "TOAST_ONLINE"
          : "OTHER"
  const conds = dedupeBridgeCondimentsSemantic(
    Array.isArray(params.requestedCondiments) ? params.requestedCondiments.filter(Boolean) : []
  )
  const mods = Array.isArray(params.itemModifications) ? params.itemModifications.filter(Boolean) : []
  const safeOrderCode = isPhoneSuffixOrderCode(params.orderCode, params.callerPhone)
    ? null
    : params.orderCode
      ? String(params.orderCode).trim()
      : null
  const safeSummaryEs = redactBridgeProfanity(
    String(params.noteSummaryEs || "")
      .replace(/\s*\|\s*solicita\s+hablar\s+con\s+un\s+representante[^|]*/gi, "")
      .trim()
  )
  const safeSummaryEn = params.noteSummaryEn
    ? redactBridgeProfanity(
        String(params.noteSummaryEn)
          .replace(/\s*\|\s*wants\s+to\s+speak\s+to\s+a\s+representative[^|]*/gi, "")
          .trim()
      )
    : null
  const safeItemsHint = cleanBridgeOrderedItemsHint(params.orderedItemsHint)
  const reqType =
    conds.length > 0 && mods.length > 0
      ? "both"
      : params.requestType === "item_modification" || mods.length > 0
        ? "item_modification"
        : "condiments"

  const insRes = await restFetch(`${SUPABASE_URL}/rest/v1/delivery_armor_phone_notes`, {
    method: "POST",
    headers: dbHeaders({ Prefer: "return=representation" }),
    body: JSON.stringify({
      store_id: params.storeId,
      business_date: params.businessDate,
      source: "twilio",
      call_id: params.callId || null,
      callback_id: params.callbackId || null,
      match_status: "UNMATCHED",
      platform: normPlat,
      platform_order_key: safeOrderCode,
      short_order_key: safeOrderCode,
      order_customer_name: params.customerName,
      order_stage_at_alert: "UNMATCHED",
      caller_name: params.callerName || params.customerName,
      caller_phone: params.callerPhone || null,
      request_type: reqType,
      note_summary_es: safeSummaryEs,
      note_summary_en: safeSummaryEn,
      requested_condiments: conds,
      item_modifications: mods,
      ordered_items_hint: safeItemsHint,
      status: "pending"
    })
  }).catch(() => null)
  const rows = insRes && insRes.ok ? await insRes.json().catch(() => []) : []
  const noteId = Array.isArray(rows) && rows[0]?.id ? String(rows[0].id) : ""
  if (noteId) {
    await restFetch(`${SUPABASE_URL}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: dbHeaders(),
      body: JSON.stringify({
        messages: [
          {
            topic: `blindaje-delivery-phone-notes-${params.storeId}`,
            event: "phone_note_updated",
            payload: { storeId: params.storeId, noteId, toastOrderGuid: null, status: "pending", ts: Date.now() }
          }
        ]
      })
    }).catch(() => null)
    if (!params.callbackId) {
      triggerBridgePhoneNoteNotification(noteId, "twilio")
    }
  }
  return {
    ok: Boolean(noteId),
    outcome: "SENT_UNMATCHED_BANNER",
    note: noteId ? { id: noteId, noteSummaryEs: params.noteSummaryEs, platform: normPlat } : null,
    messageEs:
      "Aviso enviado en vivo a la barra superior de la tableta de Delivery Armor para la cajera de empaque; incluirán tus condimentos o ajuste siempre que la orden aún no haya salido.",
    messageEn:
      "Live alert sent to the top banner of our Delivery Armor packing tablet for the packing cashier; they will include your condiments or adjustment as long as the order has not left yet."
  }
}

async function postBridgeKitchenOrderAlert(
  mode: "pickup_time_change" | "wrong_store_transfer" | "fiesta_platter_custom",
  params: Record<string, any> & { storeId: number; callSid: string; customerName: string; businessDate: string }
): Promise<Record<string, any>> {
  const secrets = await loadSecrets()
  if (secrets.publicAppBaseUrl && secrets.ttsSigningSecret) {
    try {
      const ts = String(Date.now())
      const canonical = `${params.storeId}|${params.callSid}|${params.customerName}|${ts}`
      const sig = await hmacSha256Hex(secrets.ttsSigningSecret, canonical)
      const res = await fetch(`${secrets.publicAppBaseUrl}/api/delivery-armor/phone-notes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...params,
          mode,
          source: "twilio",
          ts,
          sig
        }),
        signal: AbortSignal.timeout(8000)
      })
      if (res.ok) {
        const j = await res.json().catch(() => null)
        if (j && typeof j === "object" && typeof j.outcome === "string") {
          return j
        }
      }
    } catch {
      // Continuar con respaldo directo a Supabase si Vercel no responde o está desplegando
    }
  }

  // Respaldo directo a Supabase + Realtime Broadcast para cero pérdida ante deploy de Vercel
  const emitPing = async (stId: number, noteId: string) => {
    await restFetch(`${SUPABASE_URL}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: dbHeaders(),
      body: JSON.stringify({
        messages: [
          {
            topic: `blindaje-delivery-phone-notes-${stId}`,
            event: "phone_note_updated",
            payload: { storeId: stId, noteId, toastOrderGuid: null, status: "pending", ts: Date.now() }
          }
        ]
      })
    }).catch(() => null)
  }

  if (mode === "wrong_store_transfer") {
    const paidStoreId = Number(params.paidStoreId || params.storeId)
    const prepareStoreId = Number(params.prepareStoreId)
    if (!Number.isInteger(prepareStoreId) || prepareStoreId <= 0 || paidStoreId === prepareStoreId) {
      return {
        ok: false,
        outcome: "MISSING_INFO",
        messageEs: "Confirma con el cliente las 2 sucursales distintas: donde cayó el pedido y donde desea recoger.",
        messageEn: "Confirm both distinct stores with the caller: where the order landed and where they want to pick up."
      }
    }
    const orderRef = params.orderCode ? `#${String(params.orderCode).replace(/^#/, "").trim()}` : "Sin número"
    const stopRes = await restFetch(`${SUPABASE_URL}/rest/v1/delivery_armor_phone_notes`, {
      method: "POST",
      headers: { ...dbHeaders(), Prefer: "return=representation" },
      body: JSON.stringify({
        store_id: paidStoreId,
        origin_store_id: Number(params.calledStoreId || params.storeId) || null,
        related_store_id: prepareStoreId,
        business_date: params.businessDate,
        source: "twilio",
        call_id: params.callId || null,
        match_status: "UNMATCHED",
        platform: "TOAST_ONLINE",
        short_order_key: orderRef !== "Sin número" ? orderRef : null,
        order_customer_name: params.customerName,
        caller_name: params.customerName,
        caller_phone: params.callerPhone || null,
        request_type: "wrong_store_stop",
        note_summary_es: `🛑 NO PREPARAR — SUCURSAL EQUIVOCADA: Orden ${orderRef} de ${params.customerName} se movió a otra sucursal. NO cocinar ni empacar aquí.`,
        note_summary_en: `🛑 DO NOT PREPARE — WRONG LOCATION: Order ${orderRef} for ${params.customerName} moved to another store. DO NOT cook or pack here.`,
        ordered_items_hint: params.orderedItemsHint || null,
        requested_pickup_time: params.requestedPickupTime || null,
        status: "pending"
      })
    }).catch(() => null)
    const prepRes = await restFetch(`${SUPABASE_URL}/rest/v1/delivery_armor_phone_notes`, {
      method: "POST",
      headers: { ...dbHeaders(), Prefer: "return=representation" },
      body: JSON.stringify({
        store_id: prepareStoreId,
        origin_store_id: Number(params.calledStoreId || params.storeId) || null,
        related_store_id: paidStoreId,
        business_date: params.businessDate,
        source: "twilio",
        call_id: params.callId || null,
        match_status: "UNMATCHED",
        platform: "TOAST_ONLINE",
        short_order_key: orderRef !== "Sin número" ? orderRef : null,
        order_customer_name: params.customerName,
        caller_name: params.customerName,
        caller_phone: params.callerPhone || null,
        request_type: "wrong_store_prepare",
        note_summary_es: `🍳 PREPARAR AQUÍ — ORDEN PAGADA EN OTRA SUCURSAL: Cliente ${params.customerName} recogerá aquí (orden ${orderRef}).`,
        note_summary_en: `🍳 PREPARE HERE — PAID AT ANOTHER LOCATION: Customer ${params.customerName} will pick up here (order ${orderRef}).`,
        ordered_items_hint: params.orderedItemsHint || null,
        requested_pickup_time: params.requestedPickupTime || null,
        status: "pending"
      })
    }).catch(() => null)
    const stopRows = stopRes && stopRes.ok ? await stopRes.json().catch(() => []) : []
    const prepRows = prepRes && prepRes.ok ? await prepRes.json().catch(() => []) : []
    const sId = Array.isArray(stopRows) && stopRows[0]?.id ? String(stopRows[0].id) : ""
    const pId = Array.isArray(prepRows) && prepRows[0]?.id ? String(prepRows[0].id) : ""
    if (sId) {
      await emitPing(paidStoreId, sId)
      triggerBridgePhoneNoteNotification(sId, "twilio")
    }
    if (pId) {
      await emitPing(prepareStoreId, pId)
      triggerBridgePhoneNoteNotification(pId, "twilio")
    }
    return {
      ok: Boolean(sId && pId),
      outcome: "DUAL_ALERTS_SENT_UNMATCHED",
      messageEs: "Ya enviamos la alerta en vivo a ambas sucursales: donde cayó el pedido para que NO lo preparen, y donde deseas recoger para que te lo preparen allá.",
      messageEn: "We sent live alerts to both locations: DO NOT prepare at the wrong store, and PREPARE HERE at your preferred location."
    }
  }

  const reqType = mode === "pickup_time_change" ? "pickup_time_change" : "fiesta_platter_custom"
  const fallbackSummaryEs =
    mode === "pickup_time_change"
      ? `⏰ CAMBIO DE HORARIO TOAST: Cliente ${params.customerName} solicita recoger a las ${params.requestedPickupTime || "horario indicado"}.`
      : `🎉 FIESTA PLATTER (${params.packageSize || "personalizado"}) — INSTRUCCIÓN COCINEROS para ${params.customerName}.`
  const insRes = await restFetch(`${SUPABASE_URL}/rest/v1/delivery_armor_phone_notes`, {
    method: "POST",
    headers: { ...dbHeaders(), Prefer: "return=representation" },
    body: JSON.stringify({
      store_id: params.storeId,
      business_date: params.businessDate,
      source: "twilio",
      call_id: params.callId || null,
      match_status: "UNMATCHED",
      platform: mode === "pickup_time_change" ? "TOAST_ONLINE" : "OTHER",
      short_order_key: params.orderCode ? String(params.orderCode).trim() : null,
      order_customer_name: params.customerName,
      caller_name: params.customerName,
      caller_phone: params.callerPhone || null,
      request_type: reqType,
      note_summary_es: fallbackSummaryEs,
      ordered_items_hint: params.orderedItemsHint || null,
      requested_pickup_time: params.requestedPickupTime || null,
      status: "pending"
    })
  }).catch(() => null)
  const rows = insRes && insRes.ok ? await insRes.json().catch(() => []) : []
  const noteId = Array.isArray(rows) && rows[0]?.id ? String(rows[0].id) : ""
  if (noteId) {
    await emitPing(params.storeId, noteId)
    triggerBridgePhoneNoteNotification(noteId, "twilio")
  }
  return {
    ok: Boolean(noteId),
    outcome: mode === "pickup_time_change" ? "SENT_UNMATCHED_ALERT" : "SENT_UNMATCHED_TO_PREPARADOR",
    messageEs: "Alerta enviada en vivo a la tableta PREPARADOR de cocina.",
    messageEn: "Live alert sent to the kitchen PREPARADOR tablet."
  }
}

async function queryBridgeToastTickets(
  storeGuid: string,
  yyyymmdd: string,
  candidates: string[],
  customerName?: string | null
): Promise<{ hit: BridgeTicketHit | null; networkError: boolean }> {
  if (!storeGuid) return { hit: null, networkError: true }
  const cacheKey = `${storeGuid}|${yyyymmdd}`
  let entry = bridgeToastDayCache.get(cacheKey)
  const upperCands = candidates.map((c) => c.toUpperCase())
  const cleanCust = String(customerName || "").trim()
  const lookupEntry = (e: NonNullable<typeof entry>) => {
    for (const k of upperCands) {
      const h = e.byTicket.get(k)
      if (h) return h
    }
    if (upperCands.length === 0 && cleanCust.length >= 3) {
      const byName = e.orders.find((o) => o.customerName && matchBridgeCustomerFuzzy(o.customerName, cleanCust))
      if (byName) return byName
    }
    return null
  }
  if (entry && Date.now() < entry.expiresAt) {
    const h = lookupEntry(entry)
    if (h) return { hit: h, networkError: false }
    if (entry.complete) return { hit: null, networkError: false }
  } else {
    entry = { expiresAt: Date.now() + 45_000, byTicket: new Map(), orders: [], complete: false, nextPage: 1 }
    bridgeToastDayCache.set(cacheKey, entry)
  }

  let anyToastPageSucceeded = false
  try {
    const secrets = await loadSecrets()
    const token = await getBridgeToastToken(secrets)
    if (!token) return { hit: null, networkError: true }
    const diningMap = await getBridgeDiningOptionsMap(secrets.toastApiHost, token, storeGuid)

    let startPage = entry.nextPage
    const deadlineMs = Date.now() + 10_500
    while (startPage <= 24 && Date.now() < deadlineMs) {
      const pages = [startPage]
      const batch = await Promise.all(
        pages.map(async (p) => {
          const url = `${secrets.toastApiHost}/orders/v2/ordersBulk?businessDate=${yyyymmdd}&pageSize=100&page=${p}&fields=${encodeURIComponent(BRIDGE_TOAST_FIELDS)}`
          for (let attempt = 0; attempt < 4; attempt++) {
            const res = await fetch(url, {
              headers: { Authorization: `Bearer ${token}`, "Toast-Restaurant-External-ID": storeGuid },
              signal: AbortSignal.timeout(8000)
            })
            if (res.ok) {
              anyToastPageSucceeded = true
              const j = await res.json()
              return Array.isArray(j) ? j : []
            }
            if ((res.status === 429 || res.status >= 500) && attempt < 3) {
              const retrySec = Number(res.headers.get("retry-after") || "")
              const waitMs = Number.isFinite(retrySec) && retrySec > 0 ? Math.min(4000, retrySec * 1000) : 950 * (attempt + 1)
              await new Promise((r) => setTimeout(r, waitMs))
              continue
            }
            throw new Error(`Toast HTTP ${res.status}`)
          }
          return []
        })
      )
      let reachedEnd = false
      for (const orders of batch) {
        for (const ord of orders) {
          if (!ord || ord.voided === true || ord.deleted === true) continue
          const checks = Array.isArray(ord.checks) ? ord.checks.filter((c: any) => c && c.voided !== true && c.deleted !== true) : []
          if (Array.isArray(ord.checks) && ord.checks.length > 0 && checks.length === 0) continue
          const sels: any[] = []
          for (const chk of checks) {
            if (Array.isArray(chk.selections)) {
              for (const s of chk.selections) if (s && s.voided !== true) sels.push(s)
            }
          }
          const dGuid = ord.diningOption?.guid ? String(ord.diningOption.guid) : ""
          const channel = friendlyBridgeChannel((dGuid && diningMap[dGuid]) || String(ord.source || "POS Sucursal"))
          const itemsSummary = summarizeBridgeItems(sels)

          // P1.4: Extraer identidad 3P (DoorDash 8-char hex, Uber 5-char, Grubhub, externalId y customerName limpio)
          let extractedCustName = ""
          const extraCodes = new Set<string>()
          const extId = String(ord.externalId || "").trim()
          if (extId) {
            extraCodes.add(extId)
            const cleanExt = extId.replace(/[^A-Za-z0-9]/g, "")
            if (cleanExt.length >= 6 && cleanExt.length <= 12) extraCodes.add(cleanExt)
            if (cleanExt.length > 8) extraCodes.add(cleanExt.slice(-8))
          }

          for (const chk of checks) {
            const tab = String(chk?.tabName || "").trim()
            const cust = chk?.customer && typeof chk.customer === "object" ? chk.customer : null
            const rawFirst = String(cust?.firstName || "").trim()
            const rawLast = String(cust?.lastName || "").trim()
            const email = String(cust?.email || "").trim()

            let cleanFirst = rawFirst
            if (cleanFirst.toUpperCase().startsWith("UE-")) {
              const withoutUe = cleanFirst.slice(3).trim()
              const ueTrail = withoutUe.match(/^([a-zA-Z\s.'-]+?)([A-Z0-9]{5})$/i)
              if (ueTrail) {
                cleanFirst = ueTrail[1].trim()
                extraCodes.add(ueTrail[2].toUpperCase())
                extraCodes.add(`UBER ${ueTrail[2].toUpperCase()}`)
              } else {
                cleanFirst = withoutUe
              }
            } else if (cleanFirst.toLowerCase().startsWith("pickup-")) {
              cleanFirst = cleanFirst.slice(7).trim()
            }

            const ddTab = tab.match(/^\s*(DD|SF|CAV)\s+([a-f0-9]{6,10})\b/i)
            if (ddTab) {
              const pfx = ddTab[1].toUpperCase()
              const hex = ddTab[2].toUpperCase()
              extraCodes.add(`${pfx} ${hex}`)
              extraCodes.add(hex)
              if (hex.length >= 6) extraCodes.add(hex.slice(-4))
            }
            const ddEmail = email.match(/orders_([a-f0-9]{6,10})-/i)
            if (ddEmail) {
              const hex = ddEmail[1].toUpperCase()
              extraCodes.add(`DD ${hex}`)
              extraCodes.add(hex)
              if (hex.length >= 6) extraCodes.add(hex.slice(-4))
            }
            const ueTab = tab.match(/\bUBER[-_\s]*([A-Z0-9]{4,8})\b/i)
            if (ueTab) {
              const code = ueTab[1].toUpperCase()
              extraCodes.add(`UBER ${code}`)
              extraCodes.add(code)
            }
            const ueEmail = email.match(/ubersupport([a-z0-9]{4,8})@/i)
            if (ueEmail) {
              const code = ueEmail[1].toUpperCase()
              extraCodes.add(`UBER ${code}`)
              extraCodes.add(code)
            }
            const ghTab = tab.match(/Grubhub\s*#?(\d{6,20})/i)
            if (ghTab) {
              extraCodes.add(ghTab[1])
              extraCodes.add(ghTab[1].slice(-4))
            }

            if (!extractedCustName) {
              const tabCust = tab
                .replace(/^\s*UBER[-_\s]*[A-Z0-9]{4,8}\b\s*/i, "")
                .replace(/^\s*(?:DD|SF|CAV)\s+[a-f0-9]{6,10}\b\s*/i, "")
                .replace(/^\s*Grubhub\s*#?\d+\s*/i, "")
                .replace(/^pickup-\s*/i, "")
                .trim()
              const candidateName = [cleanFirst, rawLast].filter(Boolean).join(" ").trim() || tabCust
              if (candidateName && candidateName.length >= 2 && !/^[A-F0-9]{6,10}$/i.test(candidateName)) {
                extractedCustName = candidateName
              }
            }
          }

          const primaryDisplay =
            String(ord.displayNumber || checks[0]?.displayNumber || Array.from(extraCodes)[0] || "").trim()
          const baseDetail: BridgeTicketHit = {
            ticketNumber: primaryDisplay,
            channel,
            customerName: extractedCustName || undefined,
            itemsSummary,
            source: "toast_live_api"
          }
          if (primaryDisplay || extractedCustName) {
            entry!.orders.push(baseDetail)
          }

          const reg = (disp: unknown, customLabel?: string) => {
            const cl = String(disp ?? "").trim()
            if (!cl) return
            const up = cl.toUpperCase()
            const detail: BridgeTicketHit = {
              ticketNumber: customLabel || primaryDisplay || cl,
              channel,
              customerName: extractedCustName || undefined,
              itemsSummary,
              source: "toast_live_api"
            }
            if (!entry!.byTicket.has(up)) entry!.byTicket.set(up, detail)
            if (/^\d+$/.test(up)) {
              const st = up.replace(/^0+(?=\d)/, "")
              if (!entry!.byTicket.has(st)) entry!.byTicket.set(st, detail)
            }
          }
          reg(ord.displayNumber)
          for (const chk of checks) reg(chk.displayNumber)
          for (const code of extraCodes) reg(code, code)
        }
        if (orders.length < 100) reachedEnd = true
      }
      entry.nextPage = startPage + pages.length
      entry.expiresAt = Date.now() + 45_000
      if (reachedEnd) entry.complete = true
      const hit = lookupEntry(entry)
      if (hit) return { hit, networkError: false }
      if (reachedEnd) return { hit: null, networkError: false }
      startPage += pages.length
    }
    return { hit: null, networkError: false }
  } catch (err) {
    console.warn("[phone-live-bridge] queryBridgeToastTickets error:", String(err))
    const hasAlphaCode = upperCands.some((c) => /[A-Z]/.test(c))
    if (anyToastPageSucceeded && hasAlphaCode) {
      return { hit: null, networkError: false }
    }
    return { hit: null, networkError: true }
  }
}

async function validateBridgeOrderTicket(params: {
  targetStore: any
  ticketOrOrderNumber: string
  purchaseDateText?: string | null
  customerName?: string | null
  isStoreOpenNow?: boolean
}): Promise<Record<string, any>> {
  const { targetStore, ticketOrOrderNumber, purchaseDateText, customerName, isStoreOpenNow } = params
  const pt = getPacificNow()
  const businessDate = resolveBridgeTicketBusinessDate(purchaseDateText, pt)
  const relDateEs = formatBridgeRelativeDate(businessDate, pt, "es")
  const relDateEn = formatBridgeRelativeDate(businessDate, pt, "en")
  const storeIdNum = Number(targetStore?.id || 6)
  const storeNameEs = customerStoreDisplay(targetStore, "es")
  const storeNameEn = customerStoreDisplay(targetStore, "en")
  const storeCode = String(targetStore?.code || "").trim()
  const storeGuid = String(targetStore?.external_id || BRIDGE_TOAST_FALLBACK_GUID_BY_ID[storeIdNum] || "").trim()
  // v25/v26: Si el modelo pasó el nombre del cliente dentro de ticketOrOrderNumber (ej. "Victoria Torres", "Brenda Santos")
  // sin dígitos y que NO es un código hex corto de 4-6 letras, reasignarlo automáticamente a customerName.
  const rawTkTrim = String(ticketOrOrderNumber || "").trim()
  const collapsedHexCheck = rawTkTrim.replace(/[\s\-]+/g, "")
  const isSpokenOrCompactHexCode =
    collapsedHexCheck.length >= 4 &&
    collapsedHexCheck.length <= 10 &&
    /^[A-F0-9]{4,10}$/i.test(collapsedHexCheck) &&
    (!/\s/.test(rawTkTrim) || /^(?:[A-Za-z0-9][\s\-]+){3,9}[A-Za-z0-9]$/.test(rawTkTrim))
  const looksLikePersonNameNotCode =
    Boolean(rawTkTrim) &&
    !isSpokenOrCompactHexCode &&
    !/\d/.test(rawTkTrim) &&
    !/^(?:sin\s*ticket|no\s*ticket)$/i.test(rawTkTrim) &&
    (/\s/.test(rawTkTrim) || rawTkTrim.length >= 6 || !/^[A-F]+$/i.test(rawTkTrim))
  const effectiveTicketInput = looksLikePersonNameNotCode ? "" : rawTkTrim
  const parsed = cleanBridgeSpokenTicket(effectiveTicketInput)
  const cleanCust = String(customerName || (looksLikePersonNameNotCode ? rawTkTrim : "")).trim()
  const isNameOnlyLookup = Boolean(cleanCust.length >= 3 && (!parsed.ticketNumber || parsed.isNoTicket || looksLikePersonNameNotCode))

  if (parsed.isNoTicket && cleanCust.length < 3) {
    return {
      ok: true,
      found: false,
      skippedNoTicket: true,
      ticketNumber: "SIN TICKET",
      businessDate,
      storeName: storeNameEs,
      storeNameEn,
      messageEs: `No se buscó ticket porque el cliente indicó SIN TICKET. **PROHIBIDO decirle que localizaste su orden**; continúa tomando el recado al gerente con SIN TICKET.`,
      messageEn: `No order lookup was matched because the caller has no ticket (SIN TICKET). **DO NOT tell the caller you located their order**; proceed with taking the manager callback using SIN TICKET.`
    }
  }
  if ((!parsed.ticketNumber || parsed.candidates.length === 0) && cleanCust.length < 3) {
    return {
      ok: true,
      found: false,
      ticketNumber: String(ticketOrOrderNumber || "").trim(),
      businessDate,
      storeName: storeNameEs,
      storeNameEn,
      toastNetworkError: false,
      messageEs: `No se detectó un número de ticket válido para ${storeNameEs}. Pídele verificar el número en la parte superior de su recibo o confirmar si no conserva el ticket ('SIN TICKET').`,
      messageEn: `No valid ticket number was detected for ${storeNameEn}. Ask the caller to check the number at the top of their receipt or confirm if they do not have the ticket ('SIN TICKET').`
    }
  }

  const yyyymmdd = businessDate.replace(/-/g, "")
  const warm = storeGuid ? bridgeToastDayCache.get(`${storeGuid}|${yyyymmdd}`) : undefined
  if (warm && Date.now() < warm.expiresAt && parsed.candidates.length > 0) {
    for (const c of parsed.candidates) {
      const hit = warm.byTicket.get(c.toUpperCase())
      if (hit) {
        return {
          ok: true,
          found: true,
          ticketNumber: hit.ticketNumber,
          businessDate,
          relativeDateEs: relDateEs,
          relativeDateEn: relDateEn,
          storeName: storeNameEs,
          storeNameEn,
          channel: hit.channel,
          itemsSummary: hit.itemsSummary,
          matchedSource: hit.source,
          toastNetworkError: false,
          messageEs: `El ticket #${hit.ticketNumber} de ${relDateEs} en ${storeNameEs} SÍ existe en nuestro sistema (${hit.channel}${hit.itemsSummary ? `: ${hit.itemsSummary}` : ""}). Confirma con amabilidad que ya localizaste su orden de ${relDateEs} (JAMÁS llames "ayer" a una orden de HOY) y pide solo lo que falte (nombre y confirmar su Caller ID o teléfono alterno) para enviar la alerta al gerente.`,
          messageEn: `Ticket #${hit.ticketNumber} from ${relDateEn} at ${storeNameEn} WAS FOUND in our system (${hit.channel}${hit.itemsSummary ? `: ${hit.itemsSummary}` : ""}). Confirm you located their order from ${relDateEn} (NEVER mislabel a TODAY order as yesterday!) and ask only for any missing info (name and confirming their Caller ID number or an alternate number) to send the manager alert.`
        }
      }
    }
  }

  // v38: Cuando parsed.isNoTicket y el cliente sí dio su nombre (>=3 chars), limpiar "SIN TICKET" para buscar limpio por nombre sin HTTP 400
  const searchTicket = parsed.isNoTicket ? "" : parsed.ticketNumber
  const searchCandidates = parsed.isNoTicket ? [] : parsed.candidates
  const supaRes = await queryBridgeSupabaseTickets(
    storeIdNum,
    storeCode,
    storeGuid,
    businessDate,
    searchTicket,
    searchCandidates,
    cleanCust || null
  ).catch(() => ({ hit: null, observedRange: null }))

  const buildBridgeHitResponse = (hit: BridgeTicketHit, observedRange: BridgeTicketRange | null) => {
    // Privacidad estricta con tolerancia fonética ES/EN y firstName + lastInitial (Jazmine B. <-> Yasmín B, Dean W <-> Den W, Kim Hernandez <-> Kim H.)
    const normHitCust = normalizeSearch(hit.customerName || "")
    const normAskedCust = normalizeSearch(cleanCust || "")
    const hitFirst = normHitCust.split(" ")[0] || ""
    const askedFirst = normAskedCust.split(" ")[0] || ""
    const namesCompatible =
      matchBridgeCustomerFuzzy(hit.customerName || "", cleanCust) ||
      matchBridgeCustomerFuzzy(cleanCust, hit.customerName || "") ||
      bridgeFirstNamesPhoneticClose(hitFirst, askedFirst)
    const hasNameMismatch = Boolean(
      hitFirst.length >= 3 &&
      askedFirst.length >= 3 &&
      !namesCompatible
    )
    if (hasNameMismatch) {
      return {
        ok: true,
        found: false,
        nameMismatch: true,
        ticketNumber: hit.ticketNumber,
        businessDate,
        storeName: storeNameEs,
        storeNameEn,
        observedRange,
        toastNetworkError: false,
        relativeDateEs: relDateEs,
        relativeDateEn: relDateEn,
        messageEs: `El ticket #${hit.ticketNumber} de ${relDateEs} en ${storeNameEs} aparece bajo otro nombre distinto a "${cleanCust}" (por privacidad NO menciones el nombre de otra persona). Pídele confirmar la fecha exacta de compra, la sucursal o el número de ticket, y si sigue sin coincidir registra el recado al gerente para revisión.`,
        messageEn: `Ticket #${hit.ticketNumber} from ${relDateEn} at ${storeNameEn} is registered under a different name than "${cleanCust}" (for privacy DO NOT disclose the other customer's name). Ask them to verify the exact purchase date, branch, or ticket number, and offer to log a manager callback to review it.`
      }
    }
    const statusSuffix = hit.statusText ? ` — Estatus actual: ${hit.statusText}` : ""
    const custSuffix = hit.customerName ? ` a nombre de ${hit.customerName}` : ""
    const alreadyDeliveredOrder = /ya\s+fue\s+entregad|delivered|entregada/i.test(String(hit.statusText || ""))
    return {
      ok: true,
      found: true,
      alreadyDelivered: alreadyDeliveredOrder,
      ticketNumber: hit.ticketNumber,
      businessDate,
      relativeDateEs: relDateEs,
      relativeDateEn: relDateEn,
      storeName: storeNameEs,
      storeNameEn,
      channel: hit.channel || "POS Sucursal",
      statusText: hit.statusText,
      customerName: hit.customerName,
      itemsSummary: hit.itemsSummary || "",
      matchedSource: hit.source,
      observedRange,
      toastNetworkError: false,
      messageEs: alreadyDeliveredOrder
        ? `⚠️ La orden #${hit.ticketNumber}${custSuffix} de ${relDateEs} en ${storeNameEs} YA FUE ENTREGADA y salió de la tienda (${hit.channel}${statusSuffix}). Informa que ya salió y NO pidas condimentos ni modificaciones; sin embargo, si el cliente está reportando artículos faltantes o equivocados en esa orden ya entregada, atiéndelo con empatía (registra recado al gerente o indícale solicitar reembolso en Ayuda de su app según el canal).`
        : `La orden #${hit.ticketNumber}${custSuffix} de ${relDateEs} en ${storeNameEs} SÍ existe en nuestro sistema (${hit.channel}${statusSuffix}${hit.itemsSummary ? `: ${hit.itemsSummary}` : ""}). Confirma con claridad este dato real usando ${relDateEs} (JAMÁS digas "ayer" si es de HOY${hit.statusText ? "" : ' y NO inventes estatus como "lista para recoger" si no se incluye arriba'}) y pide únicamente lo que falte (nombre y confirmar su Caller ID o teléfono alterno si aplica) para el gerente.`,
      messageEn: alreadyDeliveredOrder
        ? `⚠️ Order #${hit.ticketNumber}${hit.customerName ? ` under ${hit.customerName}` : ""} from ${relDateEn} at ${storeNameEn} WAS ALREADY DELIVERED and has left the store (${hit.channel}${hit.statusText ? ` — Status: ${hit.statusText}` : ""}). Tell the caller it has already left and DO NOT ask for condiments or modifications; however, if the caller is reporting missing or wrong items from that delivered order, still help them warmly (log a manager callback or guide them to app Help for refunds as appropriate).`
        : `Order #${hit.ticketNumber}${hit.customerName ? ` under ${hit.customerName}` : ""} from ${relDateEn} at ${storeNameEn} WAS FOUND in our system (${hit.channel}${hit.statusText ? ` — Status: ${hit.statusText}` : ""}${hit.itemsSummary ? `: ${hit.itemsSummary}` : ""}). Confirm these real details clearly using ${relDateEn} (NEVER mislabel a TODAY order as yesterday${hit.statusText ? "" : ' and DO NOT invent a status like "ready for pickup" when none is provided'}!) and ask only for any missing info.`
    }
  }

  if (supaRes.hit) {
    return buildBridgeHitResponse(supaRes.hit, supaRes.observedRange)
  }

  const toastRes = searchCandidates.length > 0 || cleanCust.length >= 3
    ? await queryBridgeToastTickets(storeGuid, yyyymmdd, searchCandidates, cleanCust || null)
    : { hit: null, networkError: false }
  if (toastRes.hit) {
    return buildBridgeHitResponse(toastRes.hit, supaRes.observedRange)
  }

  // Fallback HMAC firmado al servidor Next.js cuando la Edge Function no tenga toastClientId local
  if (toastRes.networkError) {
    const apiFallback = await queryVercelVerifyOrderFallback({
      storeId: storeIdNum,
      ticketOrOrderNumber: searchTicket || cleanCust,
      purchaseDateText: businessDate,
      customerName: cleanCust
    })
    if (apiFallback) return apiFallback
  }

  const range = supaRes.observedRange
  const numericAsked = /^\d+$/.test(parsed.ticketNumber) ? Number(parsed.ticketNumber) : null
  const rangeHintEs =
    numericAsked !== null && range && range.minOrder !== null && range.maxOrder !== null
      ? ` (los tickets registrados para el ${businessDate} en esa sucursal van del #${range.minOrder} al #${range.maxOrder})`
      : ""
  const rangeHintEn =
    numericAsked !== null && range && range.minOrder !== null && range.maxOrder !== null
      ? ` (registered tickets on ${businessDate} for that location range from #${range.minOrder} to #${range.maxOrder})`
      : ""
  const clearlyOutOfSyncedRange =
    numericAsked !== null &&
    range !== null &&
    range.count >= 5 &&
    range.minOrder !== null &&
    range.maxOrder !== null &&
    (numericAsked > range.maxOrder + 35 || numericAsked < range.minOrder - 5)

  const isAlphanumericAppOrConfirmCode =
    Boolean(parsed.ticketNumber) &&
    numericAsked === null &&
    /[A-Za-z]/.test(parsed.ticketNumber) &&
    /^[A-Z0-9\-]{5,14}$/i.test(parsed.ticketNumber)

  // v43: Códigos alfanuméricos tipo C... (ej. C20D20BA, C12B45FF2) no son tickets numéricos de Toast POS;
  // devolver found:false limpio sin mentir "verificación no disponible temporalmente".
  if (toastRes.networkError && isAlphanumericAppOrConfirmCode) {
    return {
      ok: true,
      found: false,
      alphanumericCodeNotFound: true,
      ticketNumber: parsed.ticketNumber || cleanCust,
      businessDate,
      relativeDateEs: relDateEs,
      relativeDateEn: relDateEn,
      storeName: storeNameEs,
      storeNameEn,
      observedRange: range,
      toastNetworkError: false,
      messageEs: `El código "${parsed.ticketNumber || cleanCust}" no aparece entre las órdenes activas de ${relDateEs} en ${storeNameEs} (los códigos con letras tipo C... suelen ser confirmaciones de app/catering y no tickets numéricos de caja). Pídele confirmar la plataforma (DoorDash, Uber Eats, Grubhub o tacosgavilan.com), el nombre en la orden o la sucursal/fecha, y ofrece dejar un recado al gerente para localizarlo.`,
      messageEn: `Code "${parsed.ticketNumber || cleanCust}" was not found among active orders for ${relDateEn} at ${storeNameEn} (alphanumeric C... codes are typically app/catering confirmation codes rather than numeric POS tickets). Ask them to confirm the platform (DoorDash, Uber Eats, Grubhub, or tacosgavilan.com), name on the order, or branch/date, and offer a manager callback to locate it.`
    }
  }

  if (toastRes.networkError && !clearlyOutOfSyncedRange) {
    return {
      ok: true,
      found: false,
      ticketNumber: parsed.ticketNumber || cleanCust,
      businessDate,
      storeName: storeNameEs,
      storeNameEn,
      observedRange: range,
      toastNetworkError: true,
      messageEs: `La verificación en línea del ticket #${parsed.ticketNumber || cleanCust} no está disponible en este instante${rangeHintEs} (**PROHIBIDO decir que el ticket no existe**); informa que la consulta en línea no está disponible ahora y confirma su nombre y su Caller ID (o un número alterno de 10 dígitos) para que el gerente en ${storeNameEs} lo revise directamente.`,
      messageEn: `Live verification for ticket #${parsed.ticketNumber || cleanCust} is momentarily unavailable${rangeHintEn} (**DO NOT tell the caller the ticket does not exist**); explain that live lookup is unavailable right now and confirm their name and Caller ID (or an alternate 10-digit number) so the manager at ${storeNameEn} can check it directly.`
    }
  }
  // v25/v43: Si la sucursal está CERRADA ahora (ej. antes de apertura) y aún no hay tickets sincronizados hoy (observedRange === null),
  // JAMÁS afirmar que la orden "NO existe" — explicar que aún no abrimos sin etiquetar falsamente toastNetworkError:true.
  if (isStoreOpenNow === false && range === null && businessDate === pt.businessDate) {
    return {
      ok: true,
      found: false,
      preOpeningUnverified: true,
      ticketNumber: parsed.ticketNumber || cleanCust,
      businessDate,
      storeName: storeNameEs,
      storeNameEn,
      observedRange: null,
      toastNetworkError: false,
      messageEs: `Como ${storeNameEs} aún no abre hoy (${businessDate}), la cola activa de pedidos programados todavía no se sincroniza en el sistema (**PROHIBIDO decir que la orden NO existe**). Aclara con calidez la hora de apertura de hoy y ofrece dejar una alerta prioritaria al gerente ('create_manager_callback') o ajustar la hora de recolección para cuando abramos.`,
      messageEn: `Because ${storeNameEn} has not opened yet today (${businessDate}), scheduled orders are not yet synced into the active live queue (**DO NOT tell the caller the order does not exist**). Warmly clarify today's opening time and offer to log a priority alert for the manager ('create_manager_callback') or adjust their pickup time once open.`
    }
  }
  if (isNameOnlyLookup) {
    return {
      ok: true,
      found: false,
      nameOnlyLookup: true,
      ticketNumber: "",
      businessDate,
      relativeDateEs: relDateEs,
      relativeDateEn: relDateEn,
      storeName: storeNameEs,
      storeNameEn,
      observedRange: range,
      toastNetworkError: false,
      messageEs: `No apareció una orden activa a nombre de "${cleanCust}" de ${relDateEs} en ${storeNameEs}. Pídele amablemente el código de 4 caracteres de su app (DoorDash/Uber Eats/Grubhub) o el número de ticket de su recibo, o confirma su teléfono para enviar una alerta prioritaria al gerente en turno.`,
      messageEn: `No active order was found under "${cleanCust}" from ${relDateEn} at ${storeNameEn}. Kindly ask for the 4-character order code from their app (DoorDash/Uber Eats/Grubhub) or receipt ticket number, or confirm their phone number to send a priority alert to the manager on duty.`
    }
  }
  return {
    ok: true,
    found: false,
    ticketNumber: parsed.ticketNumber || cleanCust,
    businessDate,
    relativeDateEs: relDateEs,
    relativeDateEn: relDateEn,
    storeName: storeNameEs,
    storeNameEn,
    observedRange: range,
    toastNetworkError: false,
    messageEs: `El ticket #${parsed.ticketNumber || cleanCust} NO existe ni aparece registrado en ${relDateEs} en ${storeNameEs}${rangeHintEs}. Informa con amabilidad y claridad al cliente que ese número de ticket no aparece en nuestro sistema para esa fecha/sucursal, y pídele verificar el número impreso en la parte superior de su recibo, confirmar en qué sucursal o fecha compró, o indicar si pidió por Uber Eats/DoorDash.`,
    messageEn: `Ticket #${parsed.ticketNumber || cleanCust} DOES NOT exist and is not registered for ${relDateEn} at ${storeNameEn}${rangeHintEn}. Kindly and clearly let the caller know that this ticket number does not appear in our system for that date and location, and ask them to double-check the number printed at the top of their receipt, confirm which location or date they ordered from, or let you know if they ordered through Uber Eats or DoorDash.`
  }
}

async function executeLiveTool(params: {
  toolName: string
  toolArgs: Record<string, any>
  callSid: string
  store: any
  stores: any[]
  config: any
  specialHours: any[]
  menuItems: any[]
  kbEntries?: any[]
  lang: PhoneLang
  callerNumber: string
  sessionCallerName?: string
  recentUserText: string
  allUserText?: string
  lastUserText: string
  prevAssistantText: string
  transcriptEntries?: TranscriptEntry[]
  abusiveTrollTermination?: boolean
}): Promise<{
  response: Record<string, unknown>
  shouldEndCall: boolean
  hadCallback: boolean
  callbackMeta?: { id: string | null; summary: string; callerName: string; ticket: string | null; category: string }
}> {
  const {
    toolName,
    toolArgs,
    callSid,
    store,
    stores,
    config,
    specialHours,
    menuItems,
    kbEntries,
    lang,
    callerNumber,
    sessionCallerName,
    recentUserText,
    allUserText,
    lastUserText,
    prevAssistantText,
    transcriptEntries,
    abusiveTrollTermination
  } = params
  const pt = getPacificNow()
  const schedEval = evaluateStoreSchedule(store, specialHours, pt)
  const dispName = customerStoreDisplay(store, lang)

  if (toolName === "end_call") {
    const effectiveLastUser =
      lastUserText.trim() ||
      recentUserText
        .split(" | ")
        .map((s) => s.trim())
        .filter(Boolean)
        .pop() ||
      ""
    if (abusiveTrollTermination) {
      return {
        response: { ok: true, endingCall: true, reason: "abusive_off_topic_termination" },
        shouldEndCall: true,
        hadCallback: false
      }
    }
    if (effectiveLastUser && isBridgeCallerFrustratedWithoutGoodbye(effectiveLastUser)) {
      return {
        response: {
          ok: false,
          endingCall: false,
          keepAlive: true,
          reason: "caller_frustration_retention_lock",
          instruction:
            "PROHIBIDO COLGAR O DESPEDIRTE: el cliente expresó frustración, queja o dijo 'me voy con la competencia' sin despedirse explícitamente. Retén al cliente con total empatía SIN cortar la llamada: ofrécele pasar directo al mostrador o Drive-Thru para preparar al momento órdenes individuales recién hechas (tacos, burritos, mulitas o platos), O confirmar su nombre y número del Caller ID (o uno alterno) con create_manager_callback (urgency: 'high') para que el gerente en turno revise capacidad de cocina de inmediato."
        },
        shouldEndCall: false,
        hadCallback: false
      }
    }
    if (!shouldAllowEndCall(effectiveLastUser, prevAssistantText)) {
      return {
        response: {
          ok: false,
          endingCall: false,
          keepAlive: true,
          reason: "caller_ack_only_without_goodbye",
          instruction:
            "NO cuelgues ni digas despedida final: el cliente solo dijo 'okay, gracias', 'yes' o agradeció brevemente sin despedirse ni decir que es todo. Pregunta amablemente en 1 frase corta si le puedes ayudar con algo más (SIN volver a pedir nombre ni teléfono si ya existe una alerta guardada)."
        },
        shouldEndCall: false,
        hadCallback: false
      }
    }
    return {
      response: { ok: true, endingCall: true },
      shouldEndCall: true,
      hadCallback: false
    }
  }

  if (toolName === "send_delivery_armor_order_note") {
    const reqTargetId = Number(toolArgs?.target_store_id)
    const destStore =
      Number.isInteger(reqTargetId) && reqTargetId > 0 ? stores.find((s) => Number(s.id) === reqTargetId) || store : store
    const customerNameArg = String(toolArgs?.customer_name || "").replace(/\s+/g, " ").trim()
    const rawPlatformArg = String(toolArgs?.platform || "").trim()
    const rawOrderCodeArg = String(toolArgs?.order_code || "").trim()
    const orderedItemsArg = cleanBridgeOrderedItemsHint(String(toolArgs?.ordered_items || "").trim()) || ""
    const rawConds = dedupeBridgeCondimentsSemantic(
      Array.isArray(toolArgs?.requested_condiments)
        ? toolArgs.requested_condiments.map((x: any) => String(x || "").trim()).filter(Boolean)
        : []
    )
    const rawModsInput = Array.isArray(toolArgs?.item_modifications)
      ? toolArgs.item_modifications
          .map((x: any) => String(x || "").trim())
          .filter(
            (x: string) =>
              Boolean(x) &&
              !/^(?:ningun[ao]|none|n\/?a|sin\s+modificaciones?|no\s+modifications?|no\s+changes?|sin\s+cambios?)$/i.test(
                normalizeSearch(x)
              ) &&
              !/:\s*(?:sin\s+modificaciones?|no\s+modifications?|none|n\/?a)$/i.test(x)
          )
      : []
    const rawSummary = String(toolArgs?.note_summary_es || "").replace(/\s+/g, " ").trim()
    const summaryEs = normalizeCallbackReasonToSpanish(
      rawSummary ||
        [
          rawConds.length > 0 ? `Condimentos gratis: ${rawConds.join(", ")}` : "",
          rawModsInput.length > 0 ? `Modificación: ${rawModsInput.join("; ")}` : ""
        ]
          .filter(Boolean)
          .join(" | ")
    )
    const rawReqTypeHint = String(toolArgs?.request_type || "").trim().toLowerCase()
    const summaryEn = toolArgs?.note_summary_en ? String(toolArgs.note_summary_en).replace(/\s+/g, " ").trim() : null
    const combinedNoteProbe = normalizeSearch(`${summaryEs} ${summaryEn || ""}`)
    const hasExplicitInternalDishPlacement =
      /\b(?:adentro|dentro\s+de(?:l)?|en\s+el\s+(?:burrito|taco|sope|platillo)|inside\s+(?:my|the|their|his|her)?\s*(?:burrito|taco|quesadilla|mulita|torta|sope|dish|item|food)|(?:put|pack|add)\s+[^.]{0,38}\s+(?:inside|in\s+my|in\s+the|on\s+my|on\s+the)\s+(?:burrito|taco|quesadilla|mulita|torta|sope))\b/i.test(
        combinedNoteProbe
      )
    const looksLikeBridgeMod =
      Boolean(combinedNoteProbe) &&
      (rawReqTypeHint === "item_modification" ||
        hasExplicitInternalDishPlacement ||
        /\b(sin\s+(?:hielo|frijol(?:es)?|arroz|queso|cebolla|cilantro|crema|lechuga|tomate|salsa|chile|mayonesa|carne|aguacate|guacamole|picante)|no\s+(?:ice|beans|rice|cheese|onion|cilantro|sour\s*cream|lettuce|tomato|salsa|mayo)|quitar|aparte|on\s+the\s+side|tortillas?\s+de\s+(?:harina|maiz)|mitad\s+y\s+mitad|bien\s+dorad[oa]|partid[oa]\s+en\s+dos)\b/i.test(
          combinedNoteProbe
        ))
    // v38 P0-4: Si el cliente pidió meter ingredientes ADENTRO de un platillo ("inside my burrito"), conservar la modificación aunque también haya rawConds para que READY bloquee edición interna
    const rawMods =
      rawModsInput.length > 0
        ? rawModsInput
        : looksLikeBridgeMod && (rawConds.length === 0 || hasExplicitInternalDishPlacement)
          ? [summaryEs]
          : rawModsInput

    if (!customerNameArg || customerNameArg.length < 2) {
      return {
        response: {
          ok: false,
          outcome: "MISSING_INFO",
          message: "Pide primero el nombre exacto como aparece en la orden de DoorDash, Uber Eats o Grubhub."
        },
        shouldEndCall: false,
        hadCallback: false
      }
    }
    if (!summaryEs || summaryEs.length < 4) {
      return {
        response: {
          ok: false,
          outcome: "MISSING_INFO",
          message: "Pregunta primero exactamente qué condimentos gratis o qué modificación sin costo (y en qué platillo) necesita."
        },
        shouldEndCall: false,
        hadCallback: false
      }
    }

    // v41 Blindaje determinista en vivo contra cambios de platillo con costo (ej. Torta -> Super Burrito, "two Asada Burritos, not a torta", Regular -> Super, arroz/frijoles refritos/horchata/extras pagados)
    const bridgePaidCheck = detectBridgePaidDeliverySwapOrAdd([summaryEs, summaryEn || "", ...rawMods].join(" | "))
    if (bridgePaidCheck.isPaidItemSwapOrAdd) {
      const paidMsgEs =
        "No podemos cambiar un platillo por otro distinto, subir de Regular a Super ni agregar comida, bebidas o lados/extras con costo (como arroz, frijoles refritos, queso extra o guacamole) por teléfono en una orden pagada. Esos cambios deben hacerse directamente en la sección de Ayuda (Help) de tu aplicación de delivery (DoorDash, Uber Eats o Grubhub). NO crees recado al gerente. Por teléfono solo podemos quitar ingredientes sin costo si sigue en preparación o agregar condimentos gratis (salsas, chiles, limones, frijoles de la olla $0, servilletas)."
      const paidMsgEn =
        "We cannot swap one dish for a different menu item, upgrade Regular to Super, or add paid food, drinks, or paid sides/extras (such as rice, refried beans, extra cheese, or guacamole) over the phone on an already-paid order. Please make paid item changes or cancellations directly in the Help section of your delivery app (DoorDash, Uber Eats, or Grubhub). Do NOT create a manager callback. By phone we can only remove no-cost ingredients while still in kitchen prep or add free condiments (salsas, jalapeños, limes, complimentary pot beans $0, napkins)."
      return {
        response: {
          ok: false,
          outcome: "PAID_ITEM_CHANGE_BLOCKED",
          message: lang === "en" ? paidMsgEn : paidMsgEs,
          messageEs: paidMsgEs,
          messageEn: paidMsgEn
        },
        shouldEndCall: false,
        hadCallback: false
      }
    }

    const ownTen = new Set([normalizeDigits10(store.phone), normalizeDigits10(config.twilio_phone_number)].filter(Boolean))
    const rawCallerIdE164 = cleanUsTenPhone(callerNumber)
    const validCallerIdE164 = rawCallerIdE164 && !ownTen.has(normalizeDigits10(rawCallerIdE164)) ? rawCallerIdE164 : null
    const rawPhoneArg = String(toolArgs?.caller_phone || "").trim()
    const argE164 = rawPhoneArg && rawPhoneArg.toUpperCase() !== "CALLER_ID" ? cleanUsTenPhone(rawPhoneArg) : null
    const cleanPhone = (argE164 && !ownTen.has(normalizeDigits10(argE164)) ? argE164 : validCallerIdE164) || null
    const validatedTicketsForSuffix = callSid ? bridgeValidatedTicketsPerCall.get(callSid) : undefined
    const isValidatedSuffixOrder = Boolean(
      validatedTicketsForSuffix &&
        Array.from(validatedTicketsForSuffix).some((k) => k.endsWith(`|${rawOrderCodeArg.replace(/^#/, "").toUpperCase()}`))
    )
    const displayOrderCode =
      !isValidatedSuffixOrder && isPhoneSuffixOrderCode(rawOrderCodeArg, cleanPhone) ? "" : rawOrderCodeArg
    if (callSid && customerNameArg.length >= 2 && !isBogusExtractedName(customerNameArg) && !isJunkCnamName(customerNameArg)) {
      if (bridgeSpokenNamePerCall.size > 300) bridgeSpokenNamePerCall.clear()
      bridgeSpokenNamePerCall.set(callSid, customerNameArg)
    }

    let callId: string | null = null
    if (callSid) {
      const cRows = await pgSelect(`phone_calls?call_sid=eq.${encodeURIComponent(callSid)}&select=id&limit=1`)
      callId = cRows[0]?.id ? String(cRows[0].id) : null
    }

    const daRes = await postBridgeDeliveryArmorPhoneNote({
      storeId: Number(destStore.id),
      callSid,
      callId,
      platform: rawPlatformArg || null,
      customerName: customerNameArg,
      orderCode: rawOrderCodeArg || null,
      orderedItemsHint: orderedItemsArg || null,
      callerName: customerNameArg,
      callerPhone: cleanPhone,
      requestType: toolArgs?.request_type ? String(toolArgs.request_type) : null,
      noteSummaryEs: summaryEs,
      noteSummaryEn: summaryEn,
      requestedCondiments: rawConds,
      itemModifications: rawMods,
      replaceCondiments: Boolean(toolArgs?.replace_condiments),
      confirmSaveUnmatched: Boolean(toolArgs?.confirm_save_unmatched),
      businessDate: pt.businessDate
    })

    if (daRes.ok && callSid) {
      const reqCat = rawMods.length > 0 ? "delivery_issue" : "condiments_note"
      await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
        method: "PATCH",
        headers: dbHeaders(),
        body: JSON.stringify({
          primary_intent: reqCat,
          summary: `Delivery Armor (${daRes.matchedOrder?.platform || rawPlatformArg || "Delivery"} ${daRes.matchedOrder?.shortOrderKey || displayOrderCode || customerNameArg}): ${summaryEs}`.slice(0, 320)
        })
      }).catch(() => null)
    }

    const localizedDaRes =
      daRes && typeof daRes === "object"
        ? {
            ...(daRes as Record<string, unknown>),
            ...(!daRes.ok || daRes.outcome === "AMBIGUOUS"
              ? { doNotClaimSent: true, doNotAskCallbackPhone: true }
              : {})
          }
        : daRes
    if (localizedDaRes && typeof localizedDaRes === "object") {
      if (lang === "en" && localizedDaRes.messageEn) {
        delete localizedDaRes.messageEs
      } else if (lang === "es" && localizedDaRes.messageEs) {
        delete localizedDaRes.messageEn
      }
    }
    return {
      response: localizedDaRes,
      shouldEndCall: false,
      hadCallback: false
    }
  }

  if (toolName === "request_toast_pickup_time_change") {
    const reqTargetId = Number(toolArgs?.target_store_id)
    const destStore =
      Number.isInteger(reqTargetId) && reqTargetId > 0 ? stores.find((s) => Number(s.id) === reqTargetId) || store : store
    const customerNameArg = String(toolArgs?.customer_name || "").replace(/\s+/g, " ").trim()
    const requestedTimeArg = String(toolArgs?.requested_pickup_time || "").replace(/\s+/g, " ").trim()
    const ownTen = new Set([normalizeDigits10(store.phone), normalizeDigits10(config.twilio_phone_number)].filter(Boolean))
    const rawCallerIdE164 = cleanUsTenPhone(callerNumber)
    const validCallerIdE164 = rawCallerIdE164 && !ownTen.has(normalizeDigits10(rawCallerIdE164)) ? rawCallerIdE164 : null
    const rawPhoneArg = String(toolArgs?.caller_phone || "").trim()
    const argE164 = rawPhoneArg && rawPhoneArg.toUpperCase() !== "CALLER_ID" ? cleanUsTenPhone(rawPhoneArg) : null
    const cleanPhone = (argE164 && !ownTen.has(normalizeDigits10(argE164)) ? argE164 : validCallerIdE164) || null

    let callId: string | null = null
    if (callSid) {
      const cRows = await pgSelect(`phone_calls?call_sid=eq.${encodeURIComponent(callSid)}&select=id&limit=1`)
      callId = cRows[0]?.id ? String(cRows[0].id) : null
    }

    const res = await postBridgeKitchenOrderAlert("pickup_time_change", {
      storeId: Number(destStore.id),
      callSid,
      callId,
      customerName: customerNameArg,
      orderCode: toolArgs?.order_code ? String(toolArgs.order_code).trim() : null,
      requestedPickupTime: requestedTimeArg,
      requestedDate: toolArgs?.requested_date ? String(toolArgs.requested_date).trim() : null,
      callerPhone: cleanPhone,
      orderedItemsHint: toolArgs?.ordered_items ? String(toolArgs.ordered_items).trim() : null,
      extraNotes: toolArgs?.extra_notes ? normalizeCallbackReasonToSpanish(String(toolArgs.extra_notes).trim()) : null,
      confirmSaveUnmatched: Boolean(toolArgs?.confirm_save_unmatched),
      businessDate: pt.businessDate
    })

    if (res.ok && callSid) {
      await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
        method: "PATCH",
        headers: dbHeaders(),
        body: JSON.stringify({
          primary_intent: "pickup_time_change",
          summary: `Cambio horario Toast (${customerNameArg} -> ${res.requestedPickupTimeFormatted || requestedTimeArg})`.slice(0, 320)
        })
      }).catch(() => null)
    }

    return { response: res, shouldEndCall: false, hadCallback: false }
  }

  if (toolName === "coordinate_wrong_store_order") {
    const paidStoreId = Number(toolArgs?.paid_store_id)
    const prepareStoreId = Number(toolArgs?.prepare_store_id)
    const customerNameArg = String(toolArgs?.customer_name || "").replace(/\s+/g, " ").trim()
    const ownTen = new Set([normalizeDigits10(store.phone), normalizeDigits10(config.twilio_phone_number)].filter(Boolean))
    const rawCallerIdE164 = cleanUsTenPhone(callerNumber)
    const validCallerIdE164 = rawCallerIdE164 && !ownTen.has(normalizeDigits10(rawCallerIdE164)) ? rawCallerIdE164 : null
    const rawPhoneArg = String(toolArgs?.caller_phone || "").trim()
    const argE164 = rawPhoneArg && rawPhoneArg.toUpperCase() !== "CALLER_ID" ? cleanUsTenPhone(rawPhoneArg) : null
    const cleanPhone = (argE164 && !ownTen.has(normalizeDigits10(argE164)) ? argE164 : validCallerIdE164) || null

    let callId: string | null = null
    if (callSid) {
      const cRows = await pgSelect(`phone_calls?call_sid=eq.${encodeURIComponent(callSid)}&select=id&limit=1`)
      callId = cRows[0]?.id ? String(cRows[0].id) : null
    }

    const res = await postBridgeKitchenOrderAlert("wrong_store_transfer", {
      storeId: Number.isInteger(paidStoreId) && paidStoreId > 0 ? paidStoreId : Number(store.id),
      calledStoreId: Number(store.id),
      paidStoreId,
      prepareStoreId,
      callSid,
      callId,
      platform: toolArgs?.platform ? String(toolArgs.platform) : "OTHER",
      customerName: customerNameArg,
      orderCode: toolArgs?.order_code ? String(toolArgs.order_code).trim() : null,
      callerPhone: cleanPhone,
      orderedItemsHint: toolArgs?.ordered_items ? String(toolArgs.ordered_items).trim() : null,
      requestedPickupTime: toolArgs?.requested_pickup_time ? String(toolArgs.requested_pickup_time).trim() : null,
      extraNotes: toolArgs?.extra_notes ? normalizeCallbackReasonToSpanish(String(toolArgs.extra_notes).trim()) : null,
      confirmSaveUnmatched: Boolean(toolArgs?.confirm_save_unmatched),
      businessDate: pt.businessDate
    })

    if (res.ok && callSid) {
      await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
        method: "PATCH",
        headers: dbHeaders(),
        body: JSON.stringify({
          primary_intent: "wrong_store_order",
          summary: `Sucursal equivocada (Alerta dual #${paidStoreId} NO PREPARAR -> #${prepareStoreId} PREPARAR AQUÍ, ${customerNameArg})`.slice(0, 320)
        })
      }).catch(() => null)
    }

    return { response: res, shouldEndCall: false, hadCallback: Boolean(res.ok) }
  }

  if (toolName === "send_fiesta_platter_prep_alert") {
    const reqTargetId = Number(toolArgs?.target_store_id)
    const destStore =
      Number.isInteger(reqTargetId) && reqTargetId > 0 ? stores.find((s) => Number(s.id) === reqTargetId) || store : store
    const customerNameArg = String(toolArgs?.customer_name || "").replace(/\s+/g, " ").trim()
    const ownTen = new Set([normalizeDigits10(store.phone), normalizeDigits10(config.twilio_phone_number)].filter(Boolean))
    const rawCallerIdE164 = cleanUsTenPhone(callerNumber)
    const validCallerIdE164 = rawCallerIdE164 && !ownTen.has(normalizeDigits10(rawCallerIdE164)) ? rawCallerIdE164 : null
    const rawPhoneArg = String(toolArgs?.caller_phone || "").trim()
    const argE164 = rawPhoneArg && rawPhoneArg.toUpperCase() !== "CALLER_ID" ? cleanUsTenPhone(rawPhoneArg) : null
    const cleanPhone = (argE164 && !ownTen.has(normalizeDigits10(argE164)) ? argE164 : validCallerIdE164) || null

    let callId: string | null = null
    if (callSid) {
      const cRows = await pgSelect(`phone_calls?call_sid=eq.${encodeURIComponent(callSid)}&select=id&limit=1`)
      callId = cRows[0]?.id ? String(cRows[0].id) : null
    }

    const res = await postBridgeKitchenOrderAlert("fiesta_platter_custom", {
      storeId: Number(destStore.id),
      callSid,
      callId,
      platform: toolArgs?.platform ? String(toolArgs.platform) : null,
      customerName: customerNameArg,
      orderCode: toolArgs?.order_code ? String(toolArgs.order_code).trim() : null,
      callerPhone: cleanPhone,
      packageSize: toolArgs?.package_size ? String(toolArgs.package_size).trim() : null,
      meatBreakdown: Array.isArray(toolArgs?.meat_breakdown) ? toolArgs.meat_breakdown : null,
      aguasBreakdown: Array.isArray(toolArgs?.aguas_breakdown) ? toolArgs.aguas_breakdown : null,
      tortillasPreference: toolArgs?.tortillas_preference ? String(toolArgs.tortillas_preference).trim() : null,
      requestedCondiments: Array.isArray(toolArgs?.requested_condiments)
        ? toolArgs.requested_condiments.map(String)
        : null,
      extraNotes: toolArgs?.extra_notes ? normalizeCallbackReasonToSpanish(String(toolArgs.extra_notes).trim()) : null,
      requestedPickupTime: toolArgs?.requested_pickup_time ? String(toolArgs.requested_pickup_time).trim() : null,
      confirmSaveUnmatched: Boolean(toolArgs?.confirm_save_unmatched),
      businessDate: pt.businessDate
    })

    if (res.ok && callSid) {
      await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
        method: "PATCH",
        headers: dbHeaders(),
        body: JSON.stringify({
          primary_intent: "fiesta_platter_custom",
          summary: `Fiesta Platter PREPARADOR (${customerNameArg}, ${toolArgs?.package_size || res.spec?.packageSize || ""})`.slice(0, 320)
        })
      }).catch(() => null)
    }

    return { response: res, shouldEndCall: false, hadCallback: false }
  }

  if (toolName === "validate_order_ticket") {
    const reqTargetId = Number(toolArgs?.target_store_id)
    const targetStore =
      Number.isInteger(reqTargetId) && reqTargetId > 0 ? stores.find((s) => Number(s.id) === reqTargetId) || store : store
    const targetSchedEval =
      Number(targetStore.id) === Number(store.id) ? schedEval : evaluateStoreSchedule(targetStore, specialHours, pt)
    const vRes = await validateBridgeOrderTicket({
      targetStore,
      ticketOrOrderNumber: String(toolArgs?.ticket_or_order_number || ""),
      purchaseDateText: toolArgs?.purchase_date ? String(toolArgs.purchase_date) : null,
      customerName: toolArgs?.customer_name ? String(toolArgs.customer_name) : null,
      isStoreOpenNow: targetSchedEval.isOpenNow
    })
    if (vRes.found && vRes.ticketNumber && callSid) {
      let set = bridgeValidatedTicketsPerCall.get(callSid)
      if (!set) {
        if (bridgeValidatedTicketsPerCall.size > 300) bridgeValidatedTicketsPerCall.clear()
        set = new Set<string>()
        bridgeValidatedTicketsPerCall.set(callSid, set)
      }
      set.add(`${targetStore.id}|${vRes.businessDate}|${String(vRes.ticketNumber).toUpperCase()}`)
      if (bridgeLastValidatedOrderPerCall.size > 300) bridgeLastValidatedOrderPerCall.clear()
      const validFoundCust = vRes.customerName ? String(vRes.customerName).trim() : ""
      bridgeLastValidatedOrderPerCall.set(callSid, {
        ticketNumber: String(vRes.ticketNumber).trim(),
        customerName: validFoundCust && !isJunkCnamName(validFoundCust) ? validFoundCust : undefined,
        businessDate: String(vRes.businessDate || pt.businessDate),
        storeId: Number(targetStore.id),
        channel: vRes.channel ? String(vRes.channel) : undefined
      })
      if (validFoundCust && !isBogusExtractedName(validFoundCust) && !isJunkCnamName(validFoundCust) && !bridgeSpokenNamePerCall.has(callSid)) {
        if (bridgeSpokenNamePerCall.size > 300) bridgeSpokenNamePerCall.clear()
        bridgeSpokenNamePerCall.set(callSid, validFoundCust)
      }
    }
    return {
      response: vRes,
      shouldEndCall: false,
      hadCallback: false
    }
  }

  if (toolName === "get_store_hours_and_status") {
    const next7Days = buildBridgeEffectiveNext7Days(store, specialHours, pt)
    const upcomingHolidays = buildBridgeUpcomingHolidays(store, specialHours, pt, 365)
    const requestedDateSchedule = resolveBridgeRequestedDateInfo(
      toolArgs?.requested_date ? String(toolArgs.requested_date) : null,
      store,
      specialHours,
      pt,
      next7Days,
      upcomingHolidays
    )
    return {
      response: {
        storeName: dispName,
        address: expandStreetAddress(store.address || "", lang),
        phone: store.phone,
        hasDriveThru: Boolean(store.has_drive_thru),
        acceptsEbtInDiningRoomOnly: Boolean(config.accepts_ebt),
        breakfastAvailableUntil: "2:00 PM",
        isBreakfastOpenNow: pt.isBreakfastOpen && schedEval.isOpenNow,
        isOpenNow: schedEval.isOpenNow,
        isSpilloverActive: Boolean((schedEval as any).isSpilloverActive),
        currentPacificTime12h: fmt12h(`${pt.hour}:${pt.minute}`),
        currentPacificDateTimeEs: `${formatBridgeHumanDate(pt.dateStr, "es")}, ${fmt12h(`${pt.hour}:${pt.minute}`)} PT`,
        currentPacificDateTimeEn: `${formatBridgeHumanDate(pt.dateStr, "en")}, ${fmt12h(`${pt.hour}:${pt.minute}`)} PT`,
        currentWeekdayEs: BRIDGE_DAY_NAMES_ES[pt.dayOfWeek],
        currentWeekdayEn: BRIDGE_DAY_NAMES_EN[pt.dayOfWeek],
        businessDate: pt.businessDate,
        todayDate: pt.dateStr,
        yesterdayDate: pt.yesterdayDateStr,
        yesterdayWeekdayEs: BRIDGE_DAY_NAMES_ES[pt.yesterdayDayOfWeek],
        yesterdayWeekdayEn: BRIDGE_DAY_NAMES_EN[pt.yesterdayDayOfWeek],
        tomorrowDate: next7Days[1]?.dateStr || null,
        tomorrowWeekdayEs: next7Days[1]?.dayEs || null,
        tomorrowWeekdayEn: next7Days[1]?.dayEn || null,
        activeClosingTonightEs: buildBridgeActiveClosingLabel(store, schedEval, next7Days).es,
        activeClosingTonightEn: buildBridgeActiveClosingLabel(store, schedEval, next7Days).en,
        utcAntiDriftRule: `IGNORE UTC. In California right now it is ${BRIDGE_DAY_NAMES_EN[pt.dayOfWeek]} ${pt.dateStr} ${fmt12h(`${pt.hour}:${pt.minute}`)} PT. Quote activeClosingTonight for tonight's closing time.`,
        statusEs: schedEval.statusEs,
        statusEn: schedEval.statusEn,
        todaySchedule: next7Days[0] || null,
        tomorrowSchedule: next7Days[1] || null,
        dayAfterTomorrowSchedule: next7Days[2] || null,
        requestedDateSchedule,
        next7Days: next7Days.map((d) => ({
          date: d.dateStr,
          dayEs: d.dayEs,
          dayEn: d.dayEn,
          relTag: lang === "en" ? d.relTagEn : d.relTagEs,
          isSpecialHoliday: d.isSpecial,
          holidayName: lang === "en" ? d.holidayNameEn : d.holidayNameEs,
          isClosedAllDay: d.isClosedAllDay,
          open: d.openFmt,
          close: d.closeFmt,
          diningRoomClose: d.diningRoomCloseFmt,
          driveThruClose: d.driveThruCloseFmt,
          summary: lang === "en" ? d.summaryEn : d.summaryEs
        })),
        upcomingHolidays: upcomingHolidays.slice(0, 7).map((h) => ({
          date: h.dateStr,
          dayEs: h.dayEs,
          dayEn: h.dayEn,
          relTag: lang === "en" ? h.relTagEn : h.relTagEs,
          holidayName: lang === "en" ? h.holidayNameEn : h.holidayNameEs,
          isClosedAllDay: h.isClosedAllDay,
          open: h.openFmt,
          close: h.closeFmt,
          diningRoomClose: h.diningRoomCloseFmt,
          driveThruClose: h.driveThruCloseFmt,
          summary: lang === "en" ? h.summaryEn : h.summaryEs
        })),
        parkingNotesEs: config?.parking_notes_es || null,
        parkingNotesEn: config?.parking_notes_en || null,
        onlineOrderCutoffAdvisoryEs:
          schedEval.isOpenNow && Number((schedEval as any).minutesUntilClose) > 0 && Number((schedEval as any).minutesUntilClose) <= 30
            ? `Faltan ${(schedEval as any).minutesUntilClose} minutos para el cierre: los pedidos en línea cierran ~20–30 min antes; invita al cliente a pasar directo ${(schedEval as any).isDriveThruOnlyNow ? "por el Drive-Thru" : store.has_drive_thru ? "al mostrador o Drive-Thru" : "al mostrador"}.`
            : null,
        onlineOrderCutoffAdvisoryEn:
          schedEval.isOpenNow && Number((schedEval as any).minutesUntilClose) > 0 && Number((schedEval as any).minutesUntilClose) <= 30
            ? `We close in ${(schedEval as any).minutesUntilClose} minutes: online ordering cuts off ~20–30 min before closing; invite the caller to come directly to ${(schedEval as any).isDriveThruOnlyNow ? "the Drive-Thru" : store.has_drive_thru ? "the counter or Drive-Thru" : "the counter"}.`
            : null,
        diningRoomClosingNoteEs:
          getStoreDiningEarlyCloseMinutes(store, config) > 0
            ? `Aquí en ${dispName} el salón comedor cierra ${getStoreDiningEarlyCloseMinutes(store, config) === 60 ? "1 hora" : `${getStoreDiningEarlyCloseMinutes(store, config)} minutos`} antes del horario publicado y el Drive-Thru permanece abierto hasta el cierre (EXCEPCIÓN: en Thanksgiving, Nochebuena 24 dic y Fin de Año 31 dic, Comedor y Drive-Thru cierran juntos a las 4:00 PM).`
            : "El comedor cierra a la hora oficial publicada de la sucursal.",
        diningRoomClosingNoteEn:
          getStoreDiningEarlyCloseMinutes(store, config) > 0
            ? `Here at ${customerStoreDisplay(store, "en")} the dining room closes ${getStoreDiningEarlyCloseMinutes(store, config) === 60 ? "1 hour" : `${getStoreDiningEarlyCloseMinutes(store, config)} minutes`} before the published closing time while the Drive-Thru stays open until close (EXCEPTION: on Thanksgiving, Christmas Eve Dec 24, and New Year's Eve Dec 31, both Dining Room and Drive-Thru close together at 4:00 PM).`
            : "The dining room closes at the published closing time.",
        regularWeeklyHoursNote:
          "SOLO para días SIN festivo. Para hoy, mañana, pasado mañana o cualquier día de esta semana USA SIEMPRE tomorrowSchedule / next7Days.",
        weeklyHours: compactWeeklySummary(store.weekly_hours)
      },
      shouldEndCall: false,
      hadCallback: false
    }
  }

  if (toolName === "search_menu_item_price") {
    const rawQ = String(toolArgs?.query || "")
      .replace(/\bfe\s+de\s+(?:la\s+)?(?:hoya|olla)\b/gi, "cafe de olla")
      .replace(/\bcaf[eé]\s+de\s+(?:la\s+)?hoya\b/gi, "cafe de olla")
      .replace(/\bcaf[eé]\s+hoy\b/gi, "cafe de olla")
      .replace(/\bsupreme\b|\bsupremo\b/gi, "super")
      .replace(/\bmolita(s?)\b/gi, "mulita$1")
    const qNorm = normalizeSearch(rawQ)
    const asksCoffeeOrOlla =
      !/\bfrijol(?:es)?\b|\bbeans?\b/.test(qNorm) &&
      /\b(?:cafe|cafecito|coffee|olla|hoya)\b/.test(qNorm)
    const asksHalfBurrito = /\bburritos?\b/.test(qNorm) && /\b(?:mitad|half|50|dos\s+carnes|two\s+meats|campechano)\b/.test(qNorm)
    const tokens = qNorm.split(/\s+/).filter((w) => w.length >= 2)
    const asksBulkMeatOrCatering = /\b(?:lb|lbs|libra|libras|pound|pounds|peso|carne\s+sola|solo\s+carne|meat\s+only|half\s+tray|full\s+tray|charola|media\s+charola|docena|dozen|tortillas|full\s+flan|full\s+cheesecake|guacamole\s+1|salsa\s+20|96\s*oz|champurrado)\b/.test(qNorm)
    const cateringScored = BRIDGE_INSTORE_CATERING_ITEMS
      .map((c) => {
        const hay = normalizeSearch(`${c.name} ${c.category} ${c.keywords} ${c.description}`)
        let score = qNorm && hay.includes(qNorm) ? 14 : 0
        for (const tk of tokens) if (hay.includes(tk)) score += 4
        if (asksCoffeeOrOlla && /cafe\s+de\s+olla/i.test(normalizeSearch(c.name))) {
          score += 32
        }
        if (asksBulkMeatOrCatering && /\b(?:lb\s+meat|tray|guacamole|salsa|tortillas|flan|cheesecake|champurrado)\b/i.test(c.name)) {
          score += /\b(?:meat|carne|lb|libra|pound|peso|sola)\b/.test(qNorm) && /lb\s+meat/i.test(c.name) ? 20 : 2
        }
        return {
          m: { name: c.name, category_name: c.category, price: c.price, description: c.description },
          score
        }
      })
      .filter((x) => x.score > 0)

    const menuScored = menuItems
      .map((m) => {
        const isCoffeeSku = normalizeSearch(m.name) === "coffee"
        const hay = normalizeSearch(`${m.name} ${m.category_name} ${m.description || ""}`)
        let score = qNorm && hay.includes(qNorm) ? 10 : 0
        for (const tk of tokens) if (hay.includes(tk)) score += 3
        if (asksCoffeeOrOlla && isCoffeeSku) score += 24
        return { m, score }
      })
      .filter((x) => x.score > 0)

    const seenNames = new Set<string>()
    const scored = [...cateringScored, ...menuScored]
      .sort((a, b) => b.score - a.score)
      .filter(({ m }) => {
        const k = normalizeSearch(m.name)
        if (seenNames.has(k)) return false
        seenNames.add(k)
        return true
      })
      .slice(0, 12)
      .map(({ m }) => ({
        name: m.name === "Coffee" ? "Coffee (Café Regular 16 oz)" : m.name,
        category: m.category_name,
        priceUsd: `$${Number(m.price).toFixed(2)} USD`,
        description:
          m.name === "Coffee"
            ? "16 oz hot Regular Coffee ($2.59 USD, all day). Note: Traditional spiced Café de Olla is $3.79 (16 oz) or $25.39 (96 oz Box with 6x 16 oz cups)."
            : m.description || ""
      }))

    const kbList = Array.isArray(kbEntries) ? kbEntries : []
    const matchedPolicies = kbList
      .map((k) => {
        const hay = normalizeSearch(`${k.category || ""} ${k.title || ""} ${k.title_en || ""} ${k.answer_es || ""} ${k.answer_en || ""}`)
        let score = qNorm && hay.includes(qNorm) ? 10 : 0
        for (const tk of tokens) if (hay.includes(tk)) score += 3
        return { k, score }
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 4)
      .map(({ k }) => ({
        category: k.category,
        title: lang === "en" ? k.title_en || k.title : k.title || k.title_en,
        answer: lang === "en" ? k.answer_en || k.answer_es : k.answer_es || k.answer_en
      }))

    return {
      response: {
        storeName: dispName,
        currency: "USD",
        matchesFound: scored.length,
        items: scored,
        ...(asksHalfBurrito
          ? {
              halfAndHalfBurritoPolicy:
                lang === "en"
                  ? "All 4 Burrito categories (Regular, Super, Meat Only, Meat Only Super) can be ordered 50/50 half-and-half with any two meats at $0.00 extra charge."
                  : "En las 4 categorías de Burritos (Regular, Super, Meat Only y Meat Only Super) SÍ se puede combinar mitad y mitad (50%/50%) de dos carnes sin cargo extra ($0.00)."
            }
          : {}),
        ...(matchedPolicies.length > 0 ? { policies: matchedPolicies } : {})
      },
      shouldEndCall: false,
      hadCallback: false
    }
  }

  if (toolName === "get_fiesta_platter_packages") {
    const guests = Math.max(1, Math.round(Number(toolArgs?.guest_count) || 20))
    const ranges: Record<string, [number, number]> = {
      "15-20": [15, 20],
      "20-25": [20, 25],
      "25-30": [25, 30],
      "30-40": [30, 40]
    }
    const packages = PARTY_TRAYS.map((t) => {
      const found = findPartyTrayMenuItem(menuItems, t.key)
      const priceNum = found && Number.isFinite(Number(found.price)) && Number(found.price) > 0 ? Number(found.price) : null
      const [minG, maxG] = ranges[t.key]
      return {
        key: t.key,
        package: `Fiesta Platter ${t.key}`,
        serves: t.guests,
        minGuests: minG,
        maxGuests: maxG,
        priceNum,
        priceUsd: priceNum !== null ? `$${priceNum.toFixed(2)} USD` : "ver tacosgavilan.com",
        meatLbs: t.meatLbs,
        riceLbs: t.riceLbs,
        beansLbs: t.beansLbs,
        aguasGallons: t.aguasGal,
        cornDozens: t.cornDoz,
        flourDozens: t.flourDoz
      }
    })
    const allPricesOk = packages.every((p) => p.priceNum !== null)
    let recommendationEs = ""
    let recommendationEn = ""
    if (guests <= 20) {
      const p = packages[0]
      recommendationEs = `Para ${guests} personas conviene 1 paquete de 15 a 20 personas (${p.priceUsd}).`
      recommendationEn = `For ${guests} guests we recommend 1 package for 15 to 20 people (${p.priceUsd}).`
    } else if (guests <= 25) {
      const p = packages[1]
      recommendationEs = `Para ${guests} personas conviene 1 paquete de 20 a 25 personas (${p.priceUsd}).`
      recommendationEn = `For ${guests} guests we recommend 1 package for 20 to 25 people (${p.priceUsd}).`
    } else if (guests <= 30) {
      const p = packages[2]
      recommendationEs = `Para ${guests} personas conviene 1 paquete de 25 a 30 personas (${p.priceUsd}).`
      recommendationEn = `For ${guests} guests we recommend 1 package for 25 to 30 people (${p.priceUsd}).`
    } else if (guests <= 40) {
      const p = packages[3]
      recommendationEs = `Para ${guests} personas conviene 1 paquete de 30 a 40 personas (${p.priceUsd}).`
      recommendationEn = `For ${guests} guests we recommend 1 package for 30 to 40 people (${p.priceUsd}).`
    } else {
      const capped = Math.min(500, guests)
      let best: { counts: number[]; total: number | null; score: number; trays: number; minCap: number; maxCap: number } | null = null
      const max30 = Math.ceil(capped / 40) + 1
      for (let c3 = 0; c3 <= max30; c3++) {
        for (let c2 = 0; c2 <= 3; c2++) {
          for (let c1 = 0; c1 <= 3; c1++) {
            for (let c0 = 0; c0 <= 3; c0++) {
              const trays = c0 + c1 + c2 + c3
              if (trays === 0) continue
              const maxCap = c0 * 20 + c1 * 25 + c2 * 30 + c3 * 40
              if (maxCap < capped) continue
              const minCap = c0 * 15 + c1 * 20 + c2 * 25 + c3 * 30
              const total = allPricesOk
                ? +(
                    c0 * (packages[0].priceNum as number) +
                    c1 * (packages[1].priceNum as number) +
                    c2 * (packages[2].priceNum as number) +
                    c3 * (packages[3].priceNum as number)
                  ).toFixed(2)
                : null
              const score = total !== null ? total : maxCap - capped + trays * 0.25
              if (!best || score < best.score - 0.001 || (Math.abs(score - best.score) < 0.001 && trays < best.trays)) {
                best = { counts: [c0, c1, c2, c3], total, score, trays, minCap, maxCap }
              }
            }
          }
        }
      }
      if (best) {
        const partsEs: string[] = []
        const partsEn: string[] = []
        for (let i = 3; i >= 0; i--) {
          const q = best.counts[i]
          if (q <= 0) continue
          const pr = packages[i].priceNum !== null ? ` ($${(packages[i].priceNum as number).toFixed(2)}${q > 1 ? " c/u" : ""})` : ""
          const prEn = packages[i].priceNum !== null ? ` ($${(packages[i].priceNum as number).toFixed(2)}${q > 1 ? " each" : ""})` : ""
          partsEs.push(`${q} ${q === 1 ? "paquete" : "paquetes"} de ${packages[i].key.replace("-", " a ")} personas${pr}`)
          partsEn.push(`${q} ${packages[i].key.replace("-", " to ")} people ${q === 1 ? "package" : "packages"}${prEn}`)
        }
        const totTail = best.total !== null ? `, total $${best.total.toFixed(2)} USD más impuestos` : ""
        const totTailEn = best.total !== null ? `, total $${best.total.toFixed(2)} USD plus tax` : ""
        recommendationEs = `Para ${capped} personas la combinación más económica es ${partsEs.join(" y ")} (cubre ${best.minCap} a ${best.maxCap} personas${totTail}).`
        recommendationEn = `For ${capped} guests the most cost-effective combination is ${partsEn.join(" and ")} (serves ${best.minCap} to ${best.maxCap} guests${totTailEn}).`
      }
    }
    const walkInEs = store.has_drive_thru ? "al mostrador o al Drive-Thru" : "directamente al mostrador"
    const walkInEn = store.has_drive_thru ? "to the counter or Drive-Thru" : "directly to the counter"
    return {
      response: {
        requestedGuests: guests,
        orderOnlineOnly:
          "directamente en caja/mostrador, en tacosgavilan.com (tanto para pickup como para delivery a domicilio vía order.online) y en plataformas de delivery (Uber Eats, DoorDash, Grubhub) con mínimo 1 hora de anticipación",
        orderChannelsEn:
          "in-store at the counter, online at tacosgavilan.com (for BOTH pickup and delivery via order.online), or on Uber Eats, DoorDash, and Grubhub with at least 1 hour advance notice",
        urgentUnderOneHourSolutionsEs: `Si el cliente necesita comida para el grupo en MENOS de 1 hora, NO cierres la venta: ofrécele (1) pasar directo ${walkInEs} para preparar al momento órdenes individuales recién hechas de tacos, burritos, mulitas o platos, O (2) confirmar su nombre y su número del Caller ID (o uno alterno) con create_manager_callback (urgency: 'high') para que el gerente en turno revise de inmediato la capacidad de cocina.`,
        urgentUnderOneHourSolutionsEn: `If the caller needs food in LESS than 1 hour, DO NOT turn them away: proactively offer (1) coming straight ${walkInEn} to prepare fresh individual orders of tacos, burritos, mulitas, or plates on the spot, OR (2) confirming their name and Caller ID phone number (or an alternate number) via create_manager_callback (urgency: 'high') so the manager on duty can check kitchen capacity right away.`,
        recommendationEs,
        recommendationEn,
        packages: packages.map(({ package: pkg, serves, priceUsd, meatLbs, riceLbs, beansLbs, aguasGallons, cornDozens, flourDozens }) => ({
          package: pkg,
          serves,
          priceUsd,
          meatLbs,
          riceLbs,
          beansLbs,
          aguasGallons,
          cornDozens,
          flourDozens
        }))
      },
      shouldEndCall: false,
      hadCallback: false
    }
  }

  if (toolName === "find_other_stores") {
    const fNorm = normalizeSearch(String(toolArgs?.search_city_or_filter || ""))
    const mapStoreWithHours = (s: any) => {
      const ev = evaluateStoreSchedule(s, specialHours, pt)
      const sNext3 = buildBridgeEffectiveNext7Days(s, specialHours, pt).slice(0, 3)
      return {
        id: s.id,
        name: customerStoreDisplay(s, lang),
        spokenName: customerStoreSpoken(s, lang),
        address: expandStreetAddress(s.address || "", lang),
        phone: s.phone,
        hasDriveThru: Boolean(s.has_drive_thru),
        acceptsEbtInDiningRoom: ![1, 9].includes(Number(s.id)),
        isOpenNow: ev.isOpenNow,
        todayHours: lang === "en" ? sNext3[0]?.summaryEn : sNext3[0]?.summaryEs,
        tomorrowHours: lang === "en" ? sNext3[1]?.summaryEn : sNext3[1]?.summaryEs,
        dayAfterTomorrowHours: lang === "en" ? sNext3[2]?.summaryEn : sNext3[2]?.summaryEs,
        regularWeeklyHours: compactWeeklySummary(s.weekly_hours),
        status: lang === "en" ? ev.statusEn : ev.statusEs
      }
    }
    const list = stores
      .filter((s) => {
        if (!fNorm || /^(all|todas|todos|sucursales|stores|horarios?|hours)$/.test(fNorm)) return true
        if (fNorm.includes("drive")) return Boolean(s.has_drive_thru)
        const disp = `${customerStoreDisplay(s, "es")} ${customerStoreDisplay(s, "en")} ${s.address || ""}`
        return normalizeSearch(disp).includes(fNorm)
      })
      .map(mapStoreWithHours)
    return {
      response: { stores: list.length > 0 ? list : stores.map(mapStoreWithHours) },
      shouldEndCall: false,
      hadCallback: false
    }
  }

  if (toolName === "flag_unanswered_question") {
    const q = String(toolArgs?.question_text || "").trim().slice(0, 500)
    const isSpamRobocall = isBridgeSpamRobocallTranscript(q)
    if (q && !isSpamRobocall) {
      await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
        method: "PATCH",
        headers: dbHeaders(),
        body: JSON.stringify({ unanswered_question: q })
      }).catch(() => null)
    }
    return { response: { ok: true, flaggedQuestion: isSpamRobocall ? "" : q, ignoredSpam: isSpamRobocall }, shouldEndCall: false, hadCallback: false }
  }

  if (toolName === "create_manager_callback") {
    const combinedEmergencyProbe = `${allUserText || recentUserText || ""} ${toolArgs?.reason_summary || ""}`
    const emergencyCheck = isImmediateSafetyOrHealthEmergency(combinedEmergencyProbe)

    // v41 Blindaje Delivery Self-Service en create_manager_callback (Reglas A, C y B ANTES de pedir teléfono/nombre)
    const deliveryIntent = analyzeBridgeDeliverySelfServiceIntent(
      String(allUserText || recentUserText || ""),
      String(toolArgs?.reason_summary || ""),
      String(toolArgs?.reason_category || "")
    )

    // Regla A: Bloqueo duro de cambios/productos con costo, cancelaciones, reembolsos o cambios de dirección en delivery 3P
    if (
      !emergencyCheck.isEmergency &&
      deliveryIntent.isThirdPartyDelivery &&
      !deliveryIntent.isPostDeliveryDefectOrStoreIssue &&
      (deliveryIntent.isPaidItemSwapOrAdd || deliveryIntent.isPlatformOnlyCancelRefundOrAddress)
    ) {
      const freeHintEs =
        deliveryIntent.condiments.length > 0
          ? ` Para los condimentos gratis que también mencionó (${deliveryIntent.condiments.join(", ")}), invoca send_delivery_armor_order_note enviando ÚNICAMENTE esos condimentos gratis.`
          : ""
      const freeHintEn =
        deliveryIntent.condiments.length > 0
          ? ` For the free condiments they also asked for (${deliveryIntent.condiments.join(", ")}), call send_delivery_armor_order_note with ONLY those free condiments.`
          : ""
      const blockMsgEs = `NO crees recado al gerente. En órdenes de DoorDash, Uber Eats o Grubhub, ni la tienda ni el gerente pueden cambiar un platillo por otro distinto, agregar comida/bebidas/lados con costo (como arroz, frijoles refritos, queso extra o guacamole), cancelar, reembolsar ni cambiar la dirección por teléfono. Explícale amablemente al cliente que debe hacerlo directo en la sección de Ayuda (Help) de su aplicación de delivery.${freeHintEs}`
      const blockMsgEn = `Do NOT create a manager callback. On DoorDash, Uber Eats, or Grubhub orders, neither the store nor the manager can swap one dish for another, add paid food/drinks/sides (such as rice, refried beans, extra cheese, or guacamole), cancel, refund, or change delivery addresses by phone. Politely direct the customer to the Help section of their delivery app.${freeHintEn}`
      return {
        response: {
          ok: false,
          success: false,
          handledByDeliveryPlatform: true,
          outcome: deliveryIntent.isPaidItemSwapOrAdd ? "PAID_ITEM_CHANGE_BLOCKED" : "DELIVERY_PLATFORM_SELF_SERVICE_ONLY",
          freeCondimentsAlsoDetected: deliveryIntent.condiments,
          messageEs: blockMsgEs,
          messageEn: blockMsgEn,
          message: lang === "en" ? blockMsgEn : blockMsgEs
        },
        shouldEndCall: false,
        hadCallback: false
      }
    }

    // Regla C: Si es un cliente de delivery 3P pidiendo gerente/ayuda SIN decir aún qué necesita, preguntar 1 vez antes de escalar
    if (!emergencyCheck.isEmergency && deliveryIntent.isThirdPartyDelivery && deliveryIntent.isVagueDeliveryRequest) {
      const priorVague = callSid ? bridgeVagueDeliveryAttempts.get(callSid) || 0 : 0
      if (priorVague < 1) {
        if (callSid) {
          if (bridgeVagueDeliveryAttempts.size > 300) bridgeVagueDeliveryAttempts.clear()
          bridgeVagueDeliveryAttempts.set(callSid, priorVague + 1)
        }
        return {
          response: {
            ok: false,
            success: false,
            missingDeliverySpecificNeed: true,
            message:
              "El cliente llamó por una orden de delivery sin especificar todavía QUÉ necesita. Antes de escalar al gerente en tienda, pregúntale amablemente en 1 frase corta qué necesita con su orden (aclarándole que si son condimentos gratis o ajustes sin costo tú misma lo envías directo a cocina/empaque ahorita, y si son cambios o artículos con costo se hacen directo en su app de delivery)."
          },
          shouldEndCall: false,
          hadCallback: false
        }
      }
    }

    // Regla B: Si son condimentos gratis o modificaciones sin costo en Delivery/Online, enrutar DIRECTO y SOLO a Delivery Armor (0 recados PC)
    if (!emergencyCheck.isEmergency && deliveryIntent.platform && deliveryIntent.isFreeCondimentOrNoCostMod) {
      const rawDeliverySpoken = String(toolArgs?.caller_name || "").replace(/\s+/g, " ").trim()
      const isDeliveryPlaceholder =
        !rawDeliverySpoken ||
        rawDeliverySpoken.length < 2 ||
        /^(cliente|cliente\s+en\s+linea|customer|customer\s+service|valued\s+customer|loyal\s+customer|guest|client|caller(?:\s+\d+)?|unknown|persona|person|representative|representante|manager|gerente|n\/a|na|none|anonymous|anonimo|desconocido|not\s+provided|driver)$/i.test(
          normalizeSearch(rawDeliverySpoken)
        )
      const effectiveDeliveryName =
        (!isDeliveryPlaceholder ? rawDeliverySpoken : null) ||
        extractSpokenCallerNameFromTranscript(String(allUserText || recentUserText || "").split(" | ")) ||
        cleanBridgeCnam(sessionCallerName) ||
        ""
      if (!effectiveDeliveryName) {
        return {
          response: {
            ok: false,
            success: false,
            missingDeliverySpecificNeed: true,
            message:
              "Esto es una nota de condimentos gratis o ajuste sin costo en delivery: NO uses create_manager_callback ni pidas confirmar teléfono. Pide únicamente el nombre como aparece en su orden y ejecuta send_delivery_armor_order_note."
          },
          shouldEndCall: false,
          hadCallback: false
        }
      }
      const preDeliveryTargetId = Number(toolArgs?.target_store_id)
      const preDeliveryStore =
        Number.isInteger(preDeliveryTargetId) && preDeliveryTargetId > 0
          ? stores.find((s) => Number(s.id) === preDeliveryTargetId) || store
          : store
      const ownTenPre = new Set([normalizeDigits10(store.phone), normalizeDigits10(config.twilio_phone_number)].filter(Boolean))
      const rawCidPre = cleanUsTenPhone(callerNumber)
      const cleanPhonePre = rawCidPre && !ownTenPre.has(normalizeDigits10(rawCidPre)) ? rawCidPre : null
      let callIdPre: string | null = null
      if (callSid) {
        const cRowsPre = await pgSelect(`phone_calls?call_sid=eq.${encodeURIComponent(callSid)}&select=id&limit=1`)
        callIdPre = cRowsPre[0]?.id ? String(cRowsPre[0].id) : null
      }
      const deliverySummaryEs = normalizeCallbackReasonToSpanish(
        String(toolArgs?.reason_summary || "").trim() ||
          [
            deliveryIntent.condiments.length > 0 ? `Condimentos gratis: ${deliveryIntent.condiments.join(", ")}` : "",
            deliveryIntent.modifications.length > 0 ? `Ajuste: ${deliveryIntent.modifications.join("; ")}` : ""
          ]
            .filter(Boolean)
            .join(" | ")
      ).slice(0, 480)
      const reqTypeAuto =
        deliveryIntent.condiments.length > 0 && deliveryIntent.modifications.length > 0
          ? "both"
          : deliveryIntent.modifications.length > 0
            ? "item_modification"
            : "condiments"
      const daAutoRes = await postBridgeDeliveryArmorPhoneNote({
        storeId: Number(preDeliveryStore.id),
        callSid,
        callId: callIdPre,
        callbackId: null,
        platform: deliveryIntent.platform,
        customerName: effectiveDeliveryName,
        orderCode: toolArgs?.ticket_or_order_number ? String(toolArgs.ticket_or_order_number).trim() : null,
        orderedItemsHint: String(allUserText || recentUserText || "").slice(0, 220),
        callerName: effectiveDeliveryName,
        callerPhone: cleanPhonePre,
        requestType: reqTypeAuto,
        noteSummaryEs: deliverySummaryEs,
        requestedCondiments: deliveryIntent.condiments,
        itemModifications: deliveryIntent.modifications,
        confirmSaveUnmatched: true,
        businessDate: pt.businessDate
      }).catch(() => null)
      if (daAutoRes?.ok) {
        const reqCatAuto = deliveryIntent.modifications.length > 0 ? "delivery_issue" : "condiments_note"
        if (callSid) {
          await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
            method: "PATCH",
            headers: dbHeaders(),
            body: JSON.stringify({
              primary_intent: reqCatAuto,
              summary: `Delivery Armor (${daAutoRes.matchedOrder?.platform || deliveryIntent.platform} ${daAutoRes.matchedOrder?.shortOrderKey || effectiveDeliveryName}): ${deliverySummaryEs}`.slice(0, 320)
            })
          }).catch(() => null)
        }
        return {
          response: {
            ok: true,
            success: true,
            routedToDeliveryArmorOnly: true,
            outcome: daAutoRes.outcome,
            matchedOrder: daAutoRes.matchedOrder,
            note: daAutoRes.note,
            messageEs: daAutoRes.messageEs,
            messageEn: daAutoRes.messageEn,
            message: lang === "en" ? daAutoRes.messageEn || daAutoRes.messageEs : daAutoRes.messageEs || daAutoRes.messageEn
          },
          shouldEndCall: false,
          hadCallback: false
        }
      }
      if (
        daAutoRes?.outcome === "PAID_ITEM_CHANGE_BLOCKED" ||
        daAutoRes?.outcome === "ALREADY_DELIVERED" ||
        daAutoRes?.outcome === "ALREADY_PREPARED_NO_ITEM_MOD"
      ) {
        return {
          response: {
            ok: false,
            success: false,
            handledByDeliveryPlatform: true,
            outcome: daAutoRes.outcome,
            messageEs: daAutoRes.messageEs,
            messageEn: daAutoRes.messageEn,
            message: lang === "en" ? daAutoRes.messageEn || daAutoRes.messageEs : daAutoRes.messageEs || daAutoRes.messageEn
          },
          shouldEndCall: false,
          hadCallback: false
        }
      }
    }

    const rawPhone = String(toolArgs?.caller_phone || "").trim()
    const isPhonePlaceholder =
      !rawPhone ||
      /^(?:caller_id|same|same_number|este\s*mismo|mismo|default|auto|unknown|n\/a|na|none|null|no\s*proporcionado)$/i.test(
        rawPhone
      )
    const ownTen = new Set([normalizeDigits10(store.phone), normalizeDigits10(config.twilio_phone_number)].filter(Boolean))
    const rawCallerIdE164 = cleanUsTenPhone(callerNumber)
    const validCallerIdE164 = rawCallerIdE164 && !ownTen.has(normalizeDigits10(rawCallerIdE164)) ? rawCallerIdE164 : null
    const rawArgE164 = !isPhonePlaceholder ? cleanUsTenPhone(rawPhone) : null
    const isOwnStorePhone = Boolean(!isPhonePlaceholder && rawArgE164 && ownTen.has(normalizeDigits10(rawArgE164)))
    const validArgE164 = rawArgE164 && !isOwnStorePhone ? rawArgE164 : null
    const rawPhoneDigits = rawPhone.replace(/(\d{1,2}):(\d{2})/g, "$1$2").replace(/\D/g, "")

    let fabricatedTenthDigit = false
    if (validArgE164 && (!validCallerIdE164 || normalizeDigits10(validArgE164) !== normalizeDigits10(validCallerIdE164))) {
      const argTen = normalizeDigits10(validArgE164)
      const normalizedDigitSource = String(allUserText || recentUserText || "")
        .replace(/(\d{1,2}):(\d{2})/g, "$1$2")
        .replace(/(\d)[,.\s\-]+(?=\d)/g, "$1")
      const allUserDigitsCollapsed = normalizedDigitSource.replace(/\D/g, "")
      const spokenDigitRuns = normalizedDigitSource
        .replace(/[^\d\s]/g, " ")
        .split(/\s{2,}|\|/)
        .map((seg) => seg.replace(/\D/g, ""))
        .filter((d) => d.length >= 7)
      // v43: No rechazar números de 10 dígitos válidos partidos por puntuación (", ") o corregidos entre turnos (ej. "213-742-667" + "7")
      const hasExactSpokenTen = allUserDigitsCollapsed.includes(argTen) || spokenDigitRuns.some((d) => d.includes(argTen))
      const hasShortPrefixOnly =
        !hasExactSpokenTen &&
        spokenDigitRuns.some((d) => (d.length === 8 || d.length === 9) && argTen.startsWith(d))
      if (hasShortPrefixOnly) {
        fabricatedTenthDigit = true
      }
    }
    const argTooManyDigits =
      !isPhonePlaceholder &&
      (rawPhoneDigits.length > 11 || (rawPhoneDigits.length === 11 && !rawPhoneDigits.startsWith("1")))
    const userAttemptedIncompleteAlternatePhone =
      !emergencyCheck.isEmergency &&
      (fabricatedTenthDigit ||
        argTooManyDigits ||
        (!isPhonePlaceholder &&
          !validArgE164 &&
          rawPhoneDigits.length >= 5 &&
          !(validCallerIdE164 && isPhoneFragmentOfCallerId(rawPhone, validCallerIdE164))))

    // P0.1 + P0.2: Auto-resolver caller_phone desde validCallerIdE164 cuando se omite/es placeholder, y bypass total en emergencias
    const cleanPhone = emergencyCheck.isEmergency
      ? validArgE164 || validCallerIdE164 || "EMERGENCIA SIN CALLER ID"
      : userAttemptedIncompleteAlternatePhone
        ? null
        : validArgE164 || validCallerIdE164 || null

    if (!cleanPhone) {
      const last4Hint = validCallerIdE164 ? formatBridgeLast4Spoken(validCallerIdE164) : null
      const invalidPhoneMsg = fabricatedTenthDigit
        ? `El número alterno dictado ("${rawPhone}") parece incompleto (se escucharon menos de 10 dígitos; PROHIBIDO inventar o completar el 10.º dígito). Pídele amablemente al cliente que repita los 10 dígitos completos con código de área.`
        : rawPhoneDigits.length === 10 && !validArgE164
          ? `El número alterno dictado ("${rawPhone}") tiene un formato o código de área inválido (no uses números ficticios como 0000000000 ni prefijos inválidos). Pídele amablemente su número telefónico real de 10 dígitos con código de área.`
          : `El número alterno dictado ("${rawPhone}") es inválido (${rawPhoneDigits.length} dígitos en vez de 10). Pídele amablemente que repita los 10 dígitos exactos con código de área antes de confirmar el recado.`
      return {
        response: {
          success: false,
          missingCallerPhone: true,
          ownStorePhoneRejected: isOwnStorePhone,
          incompleteAlternatePhone: userAttemptedIncompleteAlternatePhone && !isOwnStorePhone,
          message: isOwnStorePhone
            ? last4Hint
              ? `Ese número ("${rawPhone}") es el teléfono de nuestra propia sucursal, no el del cliente. Pregúntale si podemos contactarle a este mismo número de Caller ID terminado en ${last4Hint} (enviando caller_phone='CALLER_ID') o pídele su número personal de 10 dígitos.`
              : `Ese número ("${rawPhone}") es el teléfono de nuestra propia sucursal. Pídele amablemente su número telefónico personal de 10 dígitos con código de área.`
            : userAttemptedIncompleteAlternatePhone
              ? invalidPhoneMsg
              : last4Hint
                ? `Confirma si podemos llamarle a este mismo número terminado en ${last4Hint} (enviando caller_phone='CALLER_ID') o pídele el número alterno completo de 10 dígitos.`
                : "Pídele amablemente su número telefónico real de 10 dígitos con código de área antes de guardar el recado."
        },
        shouldEndCall: false,
        hadCallback: false
      }
    }

    // v43: Si el teléfono alterno dictado difiere por 1 solo dígito del Caller ID (ej. 5117 vs 5417), confirmar una vez antes de guardar
    let phoneMismatchNote = ""
    if (!emergencyCheck.isEmergency && validArgE164 && validCallerIdE164) {
      const argTenCmp = normalizeDigits10(validArgE164)
      const cidTenCmp = normalizeDigits10(validCallerIdE164)
      if (isSingleDigitDiff(argTenCmp, cidTenCmp)) {
        const warnedNum = callSid ? bridgePhoneMismatchWarnedPerCall.get(callSid) : undefined
        const argLast4 = formatBridgeLast4Spoken(validArgE164)
        const cidLast4 = formatBridgeLast4Spoken(validCallerIdE164)
        if (warnedNum !== argTenCmp) {
          if (callSid) {
            if (bridgePhoneMismatchWarnedPerCall.size > 300) bridgePhoneMismatchWarnedPerCall.clear()
            bridgePhoneMismatchWarnedPerCall.set(callSid, argTenCmp)
          }
          return {
            response: {
              success: false,
              phoneDigitMismatch: true,
              spokenLast4: argTenCmp.slice(-4),
              callerIdLast4: cidTenCmp.slice(-4),
              message: `El número alterno dictado (terminado en ${argLast4}) difiere por un solo dígito de tu Caller ID (terminado en ${cidLast4}). Pídele amablemente al cliente confirmar si desea el número terminado en ${argLast4} o este mismo de Caller ID terminado en ${cidLast4}, y vuelve a invocar create_manager_callback.`
            },
            shouldEndCall: false,
            hadCallback: false
          }
        }
        phoneMismatchNote = ` [Confirmado: teléfono alterno ${argTenCmp.slice(-4)} difiere 1 dígito de Caller ID ${cidTenCmp.slice(-4)}]`
      }
    }

    const rawSpokenName = String(toolArgs?.caller_name || "").replace(/\s+/g, " ").trim()
    const isPlaceholderSpokenName =
      !rawSpokenName ||
      rawSpokenName.length < 2 ||
      isBogusExtractedName(rawSpokenName) ||
      /^(cliente|cliente\s+en\s+linea|customer|customer\s+service|valued\s+customer|loyal\s+customer|guest|client|caller(?:\s+\d+)?|unknown|unknown\s+unknown|new\s+number|false|true|persona|person|real\s+person|human|humano|representative|representante|agent|agente|operator|operador|manager|gerente|supervisor|usuario|n\/a|na|none|anonymous|anonimo|desconocido|not\s+provided|driver)$/i.test(
        normalizeSearch(rawSpokenName)
      )
    const lastValidatedForCall = callSid ? bridgeLastValidatedOrderPerCall.get(callSid) : undefined
    const cachedSpokenName = callSid ? bridgeSpokenNamePerCall.get(callSid) || "" : ""
    const transcriptExtractedName = isPlaceholderSpokenName
      ? extractSpokenCallerNameFromTranscript(String(allUserText || recentUserText || "").split(" | "), transcriptEntries)
      : null
    let recentPendingName = ""
    if (isPlaceholderSpokenName && !transcriptExtractedName && !cachedSpokenName && cleanPhone && cleanPhone.startsWith("+1")) {
      const preStoreIdName = Number(toolArgs?.target_store_id)
      const nameLookupStoreId = Number.isInteger(preStoreIdName) && preStoreIdName > 0 ? preStoreIdName : Number(store.id)
      const recent45NameIso = new Date(Date.now() - 45 * 60 * 1000).toISOString()
      const recentNameRows = await pgSelect(
        `phone_callback_requests?store_id=eq.${nameLookupStoreId}&caller_phone=eq.${encodeURIComponent(cleanPhone)}&status=eq.pending&created_at=gte.${encodeURIComponent(recent45NameIso)}&select=caller_name&order=created_at.desc&limit=1`
      )
      const candPrevName = String(recentNameRows[0]?.caller_name || "").trim()
      if (candPrevName && !isBogusExtractedName(candPrevName) && !isJunkCnamName(candPrevName)) {
        recentPendingName = candPrevName
      }
    }
    const cleanSessionCnam = cleanBridgeCnam(sessionCallerName)
    const priorNameMisses = callSid ? bridgeMissingNameAttempts.get(callSid) || 0 : 0
    const rawUrgencyPre = String(toolArgs?.urgency || "").trim().toLowerCase()
    const callerDemandedHumanOrUrgent =
      (emergencyCheck.isEmergency && rawUrgencyPre === "critical") ||
      rawUrgencyPre === "urgent" ||
      /\b(?:do\s+not\s+consent\s+to\s+ai|no\s+quiero\s+hablar\s+con\s+un\s+robot|real\s+person|representative|hablar\s+con\s+(?:alguien|una\s+persona|un\s+representante|un\s+humano|el\s+gerente|la\s+gerente)|servicio\s+al\s+cliente|representante|persona\s+real)\b/i.test(
        normalizeSearch(allUserText || recentUserText || "")
      )

    let callerName =
      (!isPlaceholderSpokenName ? rawSpokenName : "") ||
      transcriptExtractedName ||
      cachedSpokenName ||
      (lastValidatedForCall?.customerName && !isJunkCnamName(lastValidatedForCall.customerName) ? lastValidatedForCall.customerName : "") ||
      recentPendingName ||
      ""
    if (callerName && !isBogusExtractedName(callerName) && !isJunkCnamName(callerName) && callSid) {
      if (bridgeSpokenNamePerCall.size > 300) bridgeSpokenNamePerCall.clear()
      bridgeSpokenNamePerCall.set(callSid, callerName)
    }
    if (!callerName) {
      if (emergencyCheck.isEmergency) {
        callerName = cleanSessionCnam || "Reporte Urgente en Tienda (Anónimo)"
      } else if (priorNameMisses >= 1 || callerDemandedHumanOrUrgent) {
        // P0.1 + P0.2 Escape anti-bucle STT: en el 2.º intento o urgencia aceptar CNAM limpio -> "Cliente en línea"
        callerName = cleanSessionCnam || "Cliente en línea"
      } else {
        if (callSid) {
          if (bridgeMissingNameAttempts.size > 300) bridgeMissingNameAttempts.clear()
          bridgeMissingNameAttempts.set(callSid, priorNameMisses + 1)
        }
        return {
          response: {
            success: false,
            missingCallerName: true,
            message: "Pídele amablemente su nombre real antes de registrar el recado."
          },
          shouldEndCall: false,
          hadCallback: false
        }
      }
    }

    const inferredCat = inferBridgeCallbackCategory(String(toolArgs?.reason_category || ""), combinedEmergencyProbe)
    const userAndSummaryNorm = normalizeSearch(combinedEmergencyProbe)
    const userExplicitWrongOrderEvidence =
      /\b(falt[oó]|faltaron|missing|incomplet[oa]|equivocad[oa]|wrong\s+(?:order|item|food|burrito|taco)|orden\s+mal|mal\s+preparad[oa]|frio|cold|cabello|pelo|hair|crudo|raw|quemad[oa]|burned|salsa\s+mal|sin\s+(?:arroz|frijol|queso|salsa|carne|bebida|horchata)|no\s+me\s+dieron|didnt\s+get|forgot\s+my|cobro\s+de\s+mas|overcharged|doble\s+cobro)\b/i.test(
        userAndSummaryNorm
      )
    const category = emergencyCheck.isEmergency && emergencyCheck.category
      ? emergencyCheck.category
      : inferredCat === "missing_or_wrong_item" && !userExplicitWrongOrderEvidence
        ? "other"
        : inferredCat

    const validCallerTypes = new Set(["customer", "employee", "vendor", "delivery_driver", "corporate"])
    const rawCallerType = String(toolArgs?.caller_type || "").trim().toLowerCase()
    const callerType = validCallerTypes.has(rawCallerType)
      ? rawCallerType
      : category === "catering_lead"
        ? "corporate"
        : "customer"

    const validUrgencies = new Set(["normal", "medium", "high", "urgent", "critical"])
    const rawUrgency = String(toolArgs?.urgency || "high").trim().toLowerCase()
    const isPureCompliment =
      !emergencyCheck.isEmergency &&
      category === "other" &&
      /\b(?:felicit|agradec|compliment|appreciation|praise|love\s+tacos\s+gavilan|grateful|happy\s+with\s+the\s+team)\b/i.test(
        normalizeSearch(String(toolArgs?.reason_summary || ""))
      ) &&
      !/\b(?:queja|reclamo|falt|mal|complaint|missing|wrong|refund|cobro|lost|perdi)\b/i.test(
        normalizeSearch(String(toolArgs?.reason_summary || ""))
      )
    const isColdCallSalesCb = isBridgeColdCallSalesPitch(userAndSummaryNorm)
    const urgency = emergencyCheck.isEmergency
      ? "critical"
      : category === "condiments_note" || isPureCompliment || isColdCallSalesCb
        ? "normal"
        : category === "catering_lead" && (!validUrgencies.has(rawUrgency) || rawUrgency === "normal")
          ? "high"
          : !emergencyCheck.isEmergency && rawUrgency === "critical"
            ? "high"
            : validUrgencies.has(rawUrgency)
              ? rawUrgency
              : "high"

    const fullUserContext = allUserText || recentUserText
    const rawTicketArg = String(toolArgs?.ticket_or_order_number || "").trim()
    const isOrderRelatedCallbackCat =
      category === "missing_or_wrong_item" ||
      category === "wrong_store_order" ||
      category === "delivery_issue" ||
      category === "billing_refund" ||
      category === "condiments_note"
    const rawTicketCleanArg = !isOrderRelatedCallbackCat && /^sin\s*ticket$/i.test(rawTicketArg) ? "" : rawTicketArg
    const cachedTicketFallback =
      lastValidatedForCall?.ticketNumber && !/^sin\s*ticket$/i.test(lastValidatedForCall.ticketNumber)
        ? lastValidatedForCall.ticketNumber
        : ""
    const rawTicket =
      rawTicketCleanArg ||
      cachedTicketFallback ||
      (isOrderRelatedCallbackCat && isBridgeTicketNotFoundAdmission(fullUserContext) ? "SIN TICKET" : "")
    const rawOrderDateInput = String(toolArgs?.order_date || "").trim()
    const callerDoesNotKnowDate =
      /\b(no\s+(?:recuerdo|se|me\s+acuerdo)(?:\s+(?:la\s+)?fecha)?|dont\s+(?:remember|know)\s+(?:the\s+)?date|no\s+estoy\s+segur[oa]\s+de\s+la\s+fecha)\b/i.test(
        normalizeSearch(allUserText || recentUserText)
      )
    const rawOrderDate = rawOrderDateInput || (callerDoesNotKnowDate ? "FECHA NO RECORDADA" : "")
    const isDelivery = /\b(uber|doordash|door dash|doradash|dortmund|todash|ordash|caviar|grubhub|postmates)\b/i.test(
      normalizeSearch(`${fullUserContext} ${toolArgs?.reason_summary || ""}`)
    )
    const preTargetId = Number(toolArgs?.target_store_id)
    const preDestStore =
      Number.isInteger(preTargetId) && preTargetId > 0 ? stores.find((s) => Number(s.id) === preTargetId) || store : store
    let ticketValidationTag = ""

    if (!emergencyCheck.isEmergency && category === "missing_or_wrong_item" && !isDelivery) {
      if (!rawTicket || !rawOrderDate) {
        const missing: string[] = []
        if (!rawTicket) missing.push("número de ticket (o confirmación de SIN TICKET)")
        if (!rawOrderDate) missing.push("fecha de compra")
        return {
          response: {
            ok: false,
            success: false,
            missingOrderReviewFields: missing,
            message: `Aún falta preguntar al cliente: ${missing.join(" y ")}. Recuérdale con respeto que sin el número de ticket es poco probable determinar la equivocación.`
          },
          shouldEndCall: false,
          hadCallback: false
        }
      }

      const parsedTk = cleanBridgeSpokenTicket(rawTicket)
      if (!parsedTk.isNoTicket) {
        const vRes = await validateBridgeOrderTicket({
          targetStore: preDestStore,
          ticketOrOrderNumber: rawTicket,
          purchaseDateText: rawOrderDate
        })
        const validatedSet = callSid ? bridgeValidatedTicketsPerCall.get(callSid) : undefined
        const wasAlreadyValid = Boolean(
          validatedSet?.has(`${preDestStore.id}|${vRes.businessDate}|${parsedTk.ticketNumber.toUpperCase()}`)
        )
        if (vRes.found && vRes.ticketNumber) {
          ticketValidationTag = ` [Ticket #${vRes.ticketNumber} validado en POS]`
        } else if (vRes.found === false && !vRes.toastNetworkError && !vRes.preOpeningUnverified && !wasAlreadyValid) {
          return {
            response: {
              ok: false,
              success: false,
              error_code: "ticket_not_found_in_pos",
              ticketNumber: vRes.ticketNumber,
              businessDate: vRes.businessDate,
              storeName: vRes.storeName,
              message: vRes.messageEs,
              messageEs: vRes.messageEs,
              messageEn: vRes.messageEn
            },
            shouldEndCall: false,
            hadCallback: false
          }
        } else if (wasAlreadyValid) {
          ticketValidationTag = ` [Ticket #${parsedTk.ticketNumber} validado en POS]`
        } else if (vRes.found === false) {
          ticketValidationTag = ` [Ticket #${vRes.ticketNumber} pendiente validar en tienda]`
        }
      } else {
        ticketValidationTag = " [SIN TICKET confirmado por cliente]"
      }
    }

    // Garantizar que phone_calls exista para que call_id jamás quede null y la deduplicación siempre funcione
    let callRows = await pgSelect(`phone_calls?call_sid=eq.${encodeURIComponent(callSid)}&select=id,caller_name&limit=1`)
    if (!callRows[0]?.id && callSid) {
      await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?on_conflict=call_sid`, {
        method: "POST",
        headers: dbHeaders({ Prefer: "resolution=ignore-duplicates" }),
        body: JSON.stringify({
          call_sid: callSid,
          store_id: store.id,
          source: "twilio",
          caller_number: callerNumber || null,
          caller_name: callerName,
          caller_name_source: "spoken",
          language: lang,
          caller_category: callerType,
          primary_intent: category,
          status: "callback_requested",
          resolved_by_ai: false,
          turns_count: 1,
          duration_seconds: 0,
          transcript: [],
          business_date: pt.businessDate,
          shift: pt.shift
        })
      }).catch(() => null)
      callRows = await pgSelect(`phone_calls?call_sid=eq.${encodeURIComponent(callSid)}&select=id,caller_name&limit=1`)
    }
    const callId = callRows[0]?.id || null
    const callHasExistingName = Boolean(callRows[0]?.caller_name) && !isJunkCnamName(callRows[0]?.caller_name)

    const targetId = Number(toolArgs?.target_store_id)
    const destStore =
      Number.isInteger(targetId) && targetId > 0 ? stores.find((s) => Number(s.id) === targetId) || store : store
    const destDisplay = customerStoreDisplay(destStore, lang)
    const destSchedEval =
      Number(destStore.id) === Number(store.id) ? schedEval : evaluateStoreSchedule(destStore, specialHours, pt)

    const cleanOrderDateForTicket = /^sin\s*ticket$/i.test(rawOrderDate) ? "" : rawOrderDate
    const ticketFormatted =
      rawTicket && cleanOrderDateForTicket && !normalizeSearch(rawTicket).includes(normalizeSearch(cleanOrderDateForTicket))
        ? `${rawTicket} (${cleanOrderDateForTicket})`
        : rawTicket || (cleanOrderDateForTicket ? `SIN TICKET (${cleanOrderDateForTicket})` : null)

    const baseReason = normalizeCallbackReasonToSpanish(String(toolArgs?.reason_summary || "Solicita hablar con el gerente en turno."))
    const taggedReason =
      `${ticketValidationTag && !baseReason.includes(ticketValidationTag.trim()) ? `${baseReason}${ticketValidationTag}` : baseReason}${phoneMismatchNote}`
    const finalSummary =
      Number(destStore.id) !== Number(store.id) && !taggedReason.includes("-> Enrutada a #")
        ? `[Llamó a #${store.id} ${dispName} -> Enrutada a #${destStore.id} ${destDisplay}] ${taggedReason}`
        : taggedReason

    const urgencyRank: Record<string, number> = { normal: 1, medium: 2, high: 3, urgent: 4, critical: 5 }
    const isResolvedByCallerNow =
      !emergencyCheck.isEmergency &&
      isBridgeFoundItemOrCancelResolution(
        String(toolArgs?.reason_summary || ""),
        lastUserText || recentUserText
      )

    const applyPatchExisting = async (existingRow: any): Promise<{ ok: boolean; savedSummary: string; savedTicket: string | null; savedId: string; resolvedNow: boolean }> => {
      const resolvedTag = isResolvedByCallerNow ? " [RESUELTO: Cliente confirmó que encontró su comida durante la llamada]" : ""
      const mergedSummary = mergeBridgeCallbackSummaries(existingRow.reason_summary || "", `${finalSummary}${resolvedTag}`)
      const prevTicket = existingRow.ticket_or_order_number ? String(existingRow.ticket_or_order_number) : null
      const nextTicketIsNoTicket = !ticketFormatted || /^SIN TICKET/i.test(ticketFormatted)
      const prevTicketIsReal = Boolean(prevTicket && !/^SIN TICKET/i.test(prevTicket))
      const mergedTicket = prevTicketIsReal && nextTicketIsNoTicket ? prevTicket : ticketFormatted || prevTicket
      const prevUrg = String(existingRow.urgency || "normal").toLowerCase()
      const mergedUrgency = isResolvedByCallerNow
        ? "normal"
        : (urgencyRank[urgency] || 1) >= (urgencyRank[prevUrg] || 1)
          ? urgency
          : prevUrg
      const prevCat = String(existingRow.reason_category || "other")
      const mergedCategory =
        prevCat && prevCat !== "other" && category === "other"
          ? prevCat
          : prevCat === "condiments_note" && category !== "condiments_note"
            ? category
            : category || prevCat

      const storeChanged = Number(destStore.id) !== Number(existingRow.store_id)
      const mergedEmergency = isImmediateSafetyOrHealthEmergency(`${fullUserContext} ${mergedSummary}`)
      const finalMergedUrgency = !isResolvedByCallerNow && mergedEmergency.isEmergency ? "critical" : mergedUrgency
      const finalMergedCategory =
        !isResolvedByCallerNow && mergedEmergency.isEmergency && mergedEmergency.category
          ? mergedCategory === "safety_emergency"
            ? "safety_emergency"
            : mergedEmergency.category
          : mergedCategory
      const escalatedToCriticalSafety =
        !isResolvedByCallerNow &&
        ((finalMergedUrgency === "critical" && prevUrg !== "critical") ||
          ((finalMergedCategory === "safety_emergency" || finalMergedCategory === "food_safety") &&
            prevCat !== finalMergedCategory))
      const existingValidName = String(existingRow.caller_name || "").trim()
      const bestCallerName =
        callerName && !isJunkCnamName(callerName)
          ? callerName
          : existingValidName && !isJunkCnamName(existingValidName)
            ? existingValidName
            : callerName
      const patchBody: Record<string, unknown> = {
        caller_name: bestCallerName,
        caller_phone: cleanPhone,
        caller_type: callerType,
        reason_category: finalMergedCategory,
        reason_summary: mergedSummary,
        ticket_or_order_number: mergedTicket,
        urgency: finalMergedUrgency,
        store_id: Number(destStore.id),
        origin_store_id: Number(destStore.id) !== Number(store.id) ? Number(store.id) : null
      }
      if ((storeChanged || escalatedToCriticalSafety) && !isResolvedByCallerNow) {
        patchBody.notified_at = null
        patchBody.supervisor_escalated_at = null
      }
      if (isResolvedByCallerNow) {
        patchBody.status = "resolved"
        patchBody.resolved_at = new Date().toISOString()
        patchBody.resolved_by = "Kore IA (cliente encontró su orden)"
        patchBody.resolution_notes = "El cliente confirmó durante la llamada que encontró su comida / ya no requiere seguimiento."
      }

      const patchRes = await restFetch(`${SUPABASE_URL}/rest/v1/phone_callback_requests?id=eq.${existingRow.id}`, {
        method: "PATCH",
        headers: dbHeaders(),
        body: JSON.stringify(patchBody)
      }).catch(() => null)
      if (patchRes && patchRes.ok && (storeChanged || escalatedToCriticalSafety) && !isResolvedByCallerNow) {
        triggerBridgeCallbackNotification(String(existingRow.id), "twilio")
      }
      return {
        ok: Boolean(patchRes && patchRes.ok),
        savedSummary: mergedSummary,
        savedTicket: mergedTicket,
        savedId: String(existingRow.id),
        resolvedNow: isResolvedByCallerNow
      }
    }

    // Verificar si ya existe un recado pendiente para esta misma llamada, o del mismo teléfono en la misma tienda (< 45 min), y fusionar sin duplicar
    let existingCb = callId
      ? await pgSelect(
          `phone_callback_requests?call_id=eq.${callId}&status=eq.pending&select=id,store_id,origin_store_id,caller_name,caller_phone,caller_type,urgency,reason_category,reason_summary,ticket_or_order_number&limit=1`
        )
      : []
    if (existingCb.length === 0 && cleanPhone) {
      const recent45Iso = new Date(Date.now() - 45 * 60 * 1000).toISOString()
      existingCb = await pgSelect(
        `phone_callback_requests?store_id=eq.${Number(destStore.id)}&caller_phone=eq.${encodeURIComponent(cleanPhone)}&status=eq.pending&created_at=gte.${encodeURIComponent(recent45Iso)}&select=id,store_id,origin_store_id,caller_name,caller_phone,caller_type,urgency,reason_category,reason_summary,ticket_or_order_number&order=created_at.desc&limit=1`
      )
    }

    // COMPUERTA ANTI-RECADO VAGO: en creación inicial de missing_or_wrong_item, exigir saber QUÉ faltó o estuvo mal antes de guardar
    if (
      !emergencyCheck.isEmergency &&
      existingCb.length === 0 &&
      category === "missing_or_wrong_item" &&
      !isResolvedByCallerNow &&
      !hasBridgeSpecificOrderIssueDetails(String(toolArgs?.reason_summary || ""), fullUserContext)
    ) {
      return {
        response: {
          ok: false,
          success: false,
          missingOrderIssueDetails: true,
          message:
            "Aún no sabes qué platillo o artículo faltó o cuál fue el problema exacto con su orden. Pregúntale primero con amabilidad qué faltó o qué estuvo mal ANTES de registrar el recado al gerente."
        },
        shouldEndCall: false,
        hadCallback: false
      }
    }

    let savedId: string | null = null
    let savedSummary = finalSummary
    let savedTicket = ticketFormatted
    let wasUpdated = false
    let wasAutoResolved = false

    if (existingCb.length > 0) {
      const pRes = await applyPatchExisting(existingCb[0])
      savedId = pRes.savedId
      savedSummary = pRes.savedSummary
      savedTicket = pRes.savedTicket
      wasUpdated = true
      wasAutoResolved = pRes.resolvedNow
    } else {
      const insertBody: Record<string, unknown> = {
        call_id: callId,
        store_id: Number(destStore.id),
        source: "twilio",
        caller_name: callerName,
        caller_phone: cleanPhone,
        caller_type: callerType,
        urgency,
        reason_category: category,
        reason_summary: finalSummary,
        ticket_or_order_number: ticketFormatted,
        status: "pending",
        business_date: pt.businessDate
      }
      if (Number(destStore.id) !== Number(store.id)) {
        insertBody.origin_store_id = Number(store.id)
      }
      const postRes = await restFetch(`${SUPABASE_URL}/rest/v1/phone_callback_requests`, {
        method: "POST",
        headers: dbHeaders({ Prefer: "return=representation" }),
        body: JSON.stringify(insertBody)
      }).catch(() => null)

      if (postRes && postRes.ok) {
        const rows = await postRes.json().catch(() => null)
        if (Array.isArray(rows) && rows[0]?.id) {
          savedId = String(rows[0].id)
          triggerBridgeCallbackNotification(savedId, "twilio")
        }
      } else if (postRes && postRes.status === 409 && callId) {
        // Carrera única idx_phone_callbacks_one_pending_per_call -> fusionar vía PATCH
        const raceCb = await pgSelect(
          `phone_callback_requests?call_id=eq.${callId}&status=eq.pending&select=id,store_id,origin_store_id,caller_name,caller_phone,caller_type,urgency,reason_category,reason_summary,ticket_or_order_number&limit=1`
        )
        if (raceCb.length > 0) {
          const pRes = await applyPatchExisting(raceCb[0])
          savedId = pRes.savedId
          savedSummary = pRes.savedSummary
          savedTicket = pRes.savedTicket
          wasUpdated = true
          wasAutoResolved = pRes.resolvedNow
        }
      } else {
        console.error("[phone-live-bridge] create_manager_callback POST failed:", postRes?.status || "network_error")
        return {
          response: {
            success: false,
            error: "db_write_failed",
            message: "No se pudo guardar el recado por un error momentáneo; intenta nuevamente."
          },
          shouldEndCall: false,
          hadCallback: false
        }
      }
    }

    const callPatch: Record<string, unknown> = {
      status: wasAutoResolved ? "completed" : "callback_requested",
      resolved_by_ai: wasAutoResolved,
      primary_intent: category
    }
    void callHasExistingName
    if (callerName && !isJunkCnamName(callerName)) {
      callPatch.caller_name = callerName
      callPatch.caller_name_source = "spoken"
    }
    await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
      method: "PATCH",
      headers: dbHeaders(),
      body: JSON.stringify(callPatch)
    }).catch(() => null)

    // Red de seguridad Delivery Armor: si create_manager_callback se usó para condimentos o ajuste sin costo de DD/Uber/Grubhub,
    // encender también la alerta parpadeante en la tableta Delivery Armor ligada a este callbackId.
    const mirrorProbeNorm = normalizeSearch(`${fullUserContext} ${savedSummary}`)
    const isNonKitchenDeliveryComplaint =
      /\b(?:wasnt\s+delivered|was\s+not\s+delivered|never\s+(?:arrived|delivered|showed\s+up)|no\s+llego|desaparecio|estatus|status\s+of|refund|reembolso|cancel(?:ar|lation)?|driver\s+(?:never|stole|cancelled|left)|repartidor\s+no\s+llego)\b/i.test(
        mirrorProbeNorm
      )
    const hasKitchenPackingRequestCue =
      /\b(?:salsa|limon|lime|lemon|chile|jalapeno|cebolla|onion|cilantro|rabano|radish|servilleta|napkin|cubierto|utensil|tenedor|cuchara|popote|straw|condimento|condiment|frijol(?:es)?\s+de\s+la\s+olla|pot\s+beans|whole\s+(?:pinto\s+)?beans|sin\s+(?:frijol|arroz|queso|cebolla|cilantro|crema|hielo|lechuga|tomate)|no\s+(?:beans|rice|cheese|onion|cilantro|sour\s*cream|ice)|tortilla|empaque|nota\s+de\s+empaque|familiar|recoger(?:a|\s+por)|pickup\s+authorization)\b/i.test(
        mirrorProbeNorm
      )
    const shouldMirrorToDeliveryArmor =
      !wasAutoResolved &&
      (category === "condiments_note" ||
        ((category === "delivery_issue" || category === "other") && isDelivery && hasKitchenPackingRequestCue && !isNonKitchenDeliveryComplaint))
    if (emergencyCheck.isEmergency && !wasAutoResolved) {
      await postBridgeDeliveryArmorPhoneNote({
        storeId: Number(destStore.id),
        callSid,
        callId,
        callbackId: savedId,
        platform: "OTHER",
        customerName: callerName,
        orderCode: rawTicket && !/^SIN TICKET/i.test(rawTicket) ? rawTicket : null,
        orderedItemsHint: null,
        callerName,
        callerPhone: cleanPhone,
        requestType: "other",
        noteSummaryEs: `🚨 ALERTA CRÍTICA EN TIENDA (${category === "safety_emergency" ? "SEGURIDAD / 911" : "SALUD ALIMENTARIA"}): ${baseReason}`.slice(0, 480),
        confirmSaveUnmatched: true,
        businessDate: pt.businessDate
      }).catch(() => null)
    } else if (shouldMirrorToDeliveryArmor) {
      const inferredPlat = detectBridgeDeliveryPlatformFromText(`${fullUserContext} ${savedSummary}`) || "OTHER"
      const extractedMirror = extractBridgeRescueCondimentsAndMods(`${fullUserContext} ${savedSummary}`)
      const mirrorCustomerName = extractSpokenCallerNameFromTranscript([fullUserContext]) || callerName
      await postBridgeDeliveryArmorPhoneNote({
        storeId: Number(destStore.id),
        callSid,
        callId,
        callbackId: savedId,
        platform: inferredPlat,
        customerName: mirrorCustomerName,
        orderCode: rawTicket && !/^SIN TICKET/i.test(rawTicket) ? rawTicket : null,
        orderedItemsHint: recentUserText.slice(0, 220),
        callerName,
        callerPhone: cleanPhone,
        requestType:
          extractedMirror.condiments.length > 0 && extractedMirror.modifications.length > 0
            ? "both"
            : extractedMirror.modifications.length > 0
              ? "item_modification"
              : "condiments",
        requestedCondiments: extractedMirror.condiments,
        itemModifications: extractedMirror.modifications,
        noteSummaryEs: baseReason,
        confirmSaveUnmatched: true,
        businessDate: pt.businessDate
      }).catch(() => null)
    }

    return {
      response: {
        success: true,
        updatedExisting: wasUpdated,
        mergedCallbackId: wasUpdated ? savedId : null,
        resolvedAutomatically: wasAutoResolved,
        callbackId: savedId,
        routedToStoreName: destDisplay,
        reasonCategory: category,
        storeOpenNow: destSchedEval.isOpenNow,
        message: wasAutoResolved
          ? `Alerta marcada automáticamente como RESUELTA en ${destDisplay} porque el cliente confirmó que encontró su comida; respóndele con calidez que qué bueno que ya la tiene.`
          : wasUpdated
            ? `Recado actualizado en vivo en la pantalla de ${destDisplay} con todos los detalles acumulados; confírmalo brevemente al cliente.`
            : category === "condiments_note"
              ? `Nota de empaque enviada en vivo a ${destDisplay}; recuérdale que se incluirán si la orden aún no ha salido.`
              : destSchedEval.isOpenNow
                ? `Alerta prioritaria enviada a la pantalla del gerente de ${destDisplay}; confirma que se comunicarán en cuanto sea posible.`
                : `Recado registrado en ${destDisplay}; como está cerrada ahora, el gerente se comunicará en cuanto abran.`
      },
      shouldEndCall: false,
      hadCallback: !wasAutoResolved,
      callbackMeta: {
        id: savedId,
        summary: savedSummary,
        callerName,
        ticket: savedTicket,
        category
      }
    }
  }

  return { response: { ok: false, error: "unknown_tool" }, shouldEndCall: false, hadCallback: false }
}

const executeBridgeTool = executeLiveTool

function handleTwilioWebSocket(req: Request): Response {
  const { socket: twilioWs, response } = Deno.upgradeWebSocket(req)

  let resolveSessionDone!: () => void
  const sessionDonePromise = new Promise<void>((r) => {
    resolveSessionDone = r
  })
  EdgeRuntime.waitUntil(sessionDonePromise)

  let streamSid = ""
  let callSid = ""
  let storeId = 6
  let activeLang: PhoneLang = "es"
  let callerNumber = ""
  let callerName = ""
  let callerNameSource = ""
  let authenticated = false
  let isResumeSession = false
  let strictEnglishLock = false
  let strictSpanishLock = false
  let startedAtMs = Date.now()
  let workerStartedAtMs = Date.now()
  const WORKER_CPU_REFRESH_AFTER_MS = 140_000

  let geminiWs: WebSocket | null = null
  let geminiReady = false
  let closed = false
  let isRefreshingWorker = false
  let awaitingRefreshMark = ""
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let hadCallback = false
  let hadDeliveryArmor = false
  let hadRejectedCallbackAttempt = false
  let lastRejectedCallbackArgs: Record<string, any> | null = null
  let mergedCallbackId = ""
  let cleanEndCallCompleted = false
  let abusiveTrollTurnCount = 0
  let latestCallbackId = ""
  let latestCallbackSummary = ""
  let latestCallbackCallerName = ""
  let latestCallbackTicket: string | null = null
  let latestDeliveryNoteSummary = ""
  let latestIntent = "general"
  let isSpamRobocallCall = false
  let hasAnyCallerActivity = false
  let initialSilencePrompted = false
  let initialSilenceTimer: ReturnType<typeof setTimeout> | null = null
  let deadAirTimer: ReturnType<typeof setTimeout> | null = null
  let postTurnInactivityTimer: ReturnType<typeof setTimeout> | null = null
  let maxCallDurationTimer: ReturnType<typeof setTimeout> | null = null
  let dtmf9DebounceTimer: ReturnType<typeof setTimeout> | null = null
  let lastNon9DtmfAtMs = 0
  let lastInboundSpeechActiveAtMs = 0
  let lastAssistantOutputFrameAtMs = 0
  let pendingEndCall = false
  let geminiClosingForHangup = false
  let turnCounter = 0
  let awaitingHangupMark = ""
  let hangupTimer: ReturnType<typeof setTimeout> | null = null
  let outboundAudioDrainUntilMs = 0
  let rescueChain = Promise.resolve()

  const clearSilenceWatchdogs = () => {
    if (initialSilenceTimer) {
      clearTimeout(initialSilenceTimer)
      initialSilenceTimer = null
    }
    if (deadAirTimer) {
      clearTimeout(deadAirTimer)
      deadAirTimer = null
    }
    if (postTurnInactivityTimer) {
      clearTimeout(postTurnInactivityTimer)
      postTurnInactivityTimer = null
    }
  }

  let wsAuthTimer: ReturnType<typeof setTimeout> | null = null
  const clearAllSessionTimers = () => {
    clearSilenceWatchdogs()
    if (wsAuthTimer) {
      clearTimeout(wsAuthTimer)
      wsAuthTimer = null
    }
    if (maxCallDurationTimer) {
      clearTimeout(maxCallDurationTimer)
      maxCallDurationTimer = null
    }
    if (dtmf9DebounceTimer) {
      clearTimeout(dtmf9DebounceTimer)
      dtmf9DebounceTimer = null
    }
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
    if (hangupTimer) {
      clearTimeout(hangupTimer)
      hangupTimer = null
    }
  }

  // P0.4: 3.5s WebSocket auth timeout para evitar fugas de memoria/conexiones huérfanas sin evento "start"
  wsAuthTimer = setTimeout(() => {
    wsAuthTimer = null
    if (!authenticated && !closed) {
      closed = true
      clearAllSessionTimers()
      try {
        if (twilioWs.readyState === WebSocket.OPEN || twilioWs.readyState === WebSocket.CONNECTING) {
          twilioWs.close(1008, "Auth timeout")
        }
      } catch {}
      resolveSessionDone()
    }
  }, 3500)

  const inResampler = new StatefulMulaw8kToPcm16k()
  const outResampler = new StatefulPcm24kToMulaw8k()
  const inboundMulawBuf = new Uint8Array(1024)
  const speechBatchBuf = new Uint8Array(16384)
  let speechBatchPos = 0
  let silenceFramesTotal = 0
  let postSpeechSilenceRemaining = 0
  const preReadyPcmQueue: string[] = []

  const transcript: TranscriptEntry[] = []
  let openUserText = ""
  let openUserStartedAtIso = ""
  let openAssistantText = ""
  let openAssistantStartedAtIso = ""
  let hasLatinCallerTurn = false
  let hasGenuineNonLatinCallerTurn = false
  let suppressNoiseReplyTurn = false
  let suppressForeignOutputTurn = false
  let foreignOutputRecoveryCount = 0
  let callbackToolCalledInTurn = false
  let falsePromiseRecoverySentCount = 0
  let bridgeData: Awaited<ReturnType<typeof buildBridgeSystemPromptAndData>> | null = null
  let secretsCache: BridgeSecrets | null = null

  const cancelPendingHangupOnLiveCallerSpeech = (spoken: string) => {
    if (isSpamRobocallCall) return
    if (!hangupTimer && !awaitingHangupMark && !pendingEndCall) return
    const normSpoken = normalizeSearch(spoken)
    if (normSpoken.length < 4) return
    if (EXPLICIT_GOODBYE_RE.test(normSpoken) || isBridgeTrivialAckOrFarewell(spoken)) return
    if (hangupTimer) {
      clearTimeout(hangupTimer)
      hangupTimer = null
    }
    awaitingHangupMark = ""
    pendingEndCall = false
    cleanEndCallCompleted = false
    geminiClosingForHangup = false
  }

  const isLikelySpeakerphoneSelfEcho = (candidateUserText: string): boolean => {
    const normU = normalizeSearch(candidateUserText).replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim()
    if (normU.length < 18) return false
    let prevAst = ""
    for (let i = transcript.length - 1; i >= 0; i--) {
      if (transcript[i].role === "assistant") {
        prevAst = String(transcript[i].text || "")
        break
      }
    }
    if (!prevAst) return false
    const normA = normalizeSearch(prevAst).replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim()
    if (!normA) return false
    if (normA.includes(normU) && normU.length >= 22) return true
    const uWords = normU.split(" ").filter((w) => w.length >= 2)
    if (uWords.length < 4) return false
    const aSet = new Set(normA.split(" ").filter((w) => w.length >= 2))
    let hits = 0
    for (const w of uWords) {
      if (aSet.has(w)) hits++
    }
    return hits / uWords.length >= 0.9
  }

  const flushOpenUserTurn = () => {
    const clean = openUserText.replace(/\s+/g, " ").trim()
    if (clean) {
      if (isBridgeNonLatinRoadNoise(clean, hasLatinCallerTurn) || isLikelySpeakerphoneSelfEcho(clean)) {
        openUserText = ""
        openUserStartedAtIso = ""
        return
      }
      if (/[\p{Script=Latin}]{2,}/u.test(clean)) {
        hasLatinCallerTurn = true
        cancelPendingHangupOnLiveCallerSpeech(clean)
      } else if (FORBIDDEN_BRIDGE_FOREIGN_SCRIPT_RE.test(clean) && BRIDGE_MEANINGFUL_NON_LATIN_SPEECH_RE.test(clean)) {
        hasGenuineNonLatinCallerTurn = true
      }
      hasAnyCallerActivity = true
      clearSilenceWatchdogs()
      transcript.push({ role: "user", text: clean, timestamp: openUserStartedAtIso || new Date().toISOString() })
      if (!isSpamRobocallCall && isBridgeSpamRobocallTranscript(clean)) {
        isSpamRobocallCall = true
        latestIntent = "spam"
        pendingEndCall = true
        setTimeout(() => {
          void hangupTwilioCallCleanly()
        }, 250)
      }
      if (hasBridgeRestaurantIntent(clean)) {
        abusiveTrollTurnCount = 0
      } else if (isBridgeAbusiveSexualOrOffTopicTroll(clean)) {
        abusiveTrollTurnCount++
        if (abusiveTrollTurnCount === 2 && geminiReady && geminiWs && geminiWs.readyState === WebSocket.OPEN) {
          try {
            geminiWs.send(
              JSON.stringify({
                clientContent: {
                  turns: [
                    {
                      role: "user",
                      parts: [
                        {
                          text:
                            activeLang === "en"
                              ? "[SYSTEM GUARD — ABUSIVE/OFF-TOPIC CALLER]: Caller has sent 2 consecutive sexually explicit, profane, or abusive off-topic turns with zero restaurant intent. Politely say 'This line is only for Tacos Gavilan customer service; I am ending the call now. Thank you.' and immediately call end_call."
                              : "[SYSTEM GUARD — LLAMANTE ABUSIVO/FUERA DE TEMA]: El llamante acumuló 2 turnos seguidos sexuales, ofensivos o fuera de tema sin intención de Tacos Gavilan. Di con cortesía y firmeza 'Esta línea es únicamente para atención de Tacos Gavilan; voy a finalizar la llamada. Gracias.' e invoca end_call de inmediato."
                        }
                      ]
                    }
                  ],
                  turnComplete: true
                }
              })
            )
          } catch {}
        }
      }
      // P1.3: Adaptación bilingüe simétrica (es -> en y en -> es) sin bloqueos hostiles
      const wantsEn =
        activeLang === "es" &&
        (detectBridgeExplicitEnglishRequest(clean) || detectBridgeClearEnglishTurn(clean))
      const wantsEs =
        activeLang === "en" &&
        (detectBridgeExplicitSpanishRequest(clean) || detectBridgeClearSpanishTurn(clean))
      if (wantsEn) {
        activeLang = "en"
        strictEnglishLock = false
        strictSpanishLock = false
        if (callSid) {
          void restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
            method: "PATCH",
            headers: dbHeaders(),
            body: JSON.stringify({ language: "en" })
          }).catch(() => null)
        }
        if (geminiReady && geminiWs && geminiWs.readyState === WebSocket.OPEN) {
          try {
            geminiWs.send(
              JSON.stringify({
                clientContent: {
                  turns: [
                    {
                      role: "user",
                      parts: [
                        {
                          text: "[SYSTEM LANGUAGE CUE: ENGLISH] The caller is speaking English. Respond warmly in natural American English (do not switch for Mexican dish names or accent, but adapt naturally if they speak a full Spanish sentence later; NEVER say 'As a reminder, I'm communicating in English today')."
                        }
                      ]
                    }
                  ],
                  turnComplete: false
                }
              })
            )
          } catch {}
        }
      } else if (wantsEs) {
        activeLang = "es"
        strictEnglishLock = false
        strictSpanishLock = false
        if (callSid) {
          void restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
            method: "PATCH",
            headers: dbHeaders(),
            body: JSON.stringify({ language: "es" })
          }).catch(() => null)
        }
        if (geminiReady && geminiWs && geminiWs.readyState === WebSocket.OPEN) {
          try {
            geminiWs.send(
              JSON.stringify({
                clientContent: {
                  turns: [
                    {
                      role: "user",
                      parts: [
                        {
                          text: "[SYSTEM LANGUAGE CUE: ESPAÑOL] El cliente está hablando en español. Responde 100% en español cálido del Sur de California con total naturalidad (JAMÁS te niegues a hablar español)."
                        }
                      ]
                    }
                  ],
                  turnComplete: false
                }
              })
            )
          } catch {}
        }
      }
    }
    openUserText = ""
    openUserStartedAtIso = ""
  }

  const flushOpenAssistantTurn = () => {
    const clean = sanitizeBridgeAssistantTranscriptText(openAssistantText)
    if (clean) {
      transcript.push({ role: "assistant", text: clean, timestamp: openAssistantStartedAtIso || new Date().toISOString() })
    }
    openAssistantText = ""
    openAssistantStartedAtIso = ""
  }

  const sendMulawToTwilio = (mulawBytes: Uint8Array) => {
    if (closed || !streamSid || mulawBytes.length === 0 || twilioWs.readyState !== WebSocket.OPEN) return
    const nowMs = Date.now()
    outboundAudioDrainUntilMs = Math.max(outboundAudioDrainUntilMs, nowMs) + Math.ceil(mulawBytes.length / 8)
    const FRAME_SIZE = 1600 // 200 ms a 8 kHz μ-law (reduce 2.5x overhead JSON/Base64 en Edge Runtime sin añadir latencia)
    for (let offset = 0; offset < mulawBytes.length; offset += FRAME_SIZE) {
      const slice = offset === 0 && mulawBytes.length <= FRAME_SIZE
        ? mulawBytes
        : mulawBytes.subarray(offset, Math.min(offset + FRAME_SIZE, mulawBytes.length))
      twilioWs.send(`{"event":"media","streamSid":"${streamSid}","media":{"payload":"${uint8ToBase64(slice)}"}}`)
    }
  }

  let snapshotChain = Promise.resolve()

  const performDeterministicCallbackRescue = async (
    rescueTag: "[AUTO-RESCATE EN VIVO]" | "[AUTO-RESCATE IA]",
    entriesRef: TranscriptEntry[],
    promisedTurnText = ""
  ): Promise<boolean> => {
    if (!callSid || !bridgeData) return false
    if (hadCallback || mergedCallbackId || hadDeliveryArmor) return true

    // v43: Verificar si algún turno de herramienta en la transcripción ya registró/fusionó un recado (fixes b88ae6eb -> 1c92129b)
    for (const entry of entriesRef) {
      if (entry.role === "tool" && entry.toolName === "create_manager_callback" && typeof entry.text === "string") {
        try {
          const parsedTool = JSON.parse(entry.text)
          if (parsedTool && parsedTool.success === true && (parsedTool.updatedExisting === true || parsedTool.callbackId || parsedTool.mergedCallbackId)) {
            hadCallback = true
            const existingId = String(parsedTool.mergedCallbackId || parsedTool.callbackId || "")
            if (existingId) {
              mergedCallbackId = existingId
              if (!latestCallbackId) latestCallbackId = existingId
            }
            return true
          }
        } catch {}
      }
    }

    const storeRef = bridgeData.store
    const cfgRef = bridgeData.config
    const ownTen = new Set([normalizeDigits10(storeRef?.phone), normalizeDigits10(cfgRef?.twilio_phone_number)].filter(Boolean))
    const rawCid = cleanUsTenPhone(callerNumber)
    let resolvedPhone = rawCid && !ownTen.has(normalizeDigits10(rawCid)) ? rawCid : null

    const userTexts = entriesRef
      .filter((e) => e.role === "user" && typeof e.text === "string" && e.text.trim().length > 0)
      .map((e) => e.text.trim())
    const combinedUserText = userTexts.join(" | ")
    const rejArgs = lastRejectedCallbackArgs || {}

    if (!resolvedPhone && rejArgs.caller_phone) {
      const argP = cleanUsTenPhone(String(rejArgs.caller_phone))
      if (argP && !ownTen.has(normalizeDigits10(argP))) resolvedPhone = argP
    }
    if (!resolvedPhone && combinedUserText) {
      const m10 = combinedUserText.replace(/[^\d]/g, " ").match(/\b(1?\d{10})\b/)
      if (m10) {
        const spP = cleanUsTenPhone(m10[1])
        if (spP && !ownTen.has(normalizeDigits10(spP))) resolvedPhone = spP
      }
    }

    const emergencyCheck = isImmediateSafetyOrHealthEmergency(`${combinedUserText} ${rejArgs.reason_summary || ""}`)
    // v43: Nunca crear recados imposibles de devolver ("SIN CALLER ID") ni rescatar rechazos hostiles con groserías (salvo emergencia real)
    if (!resolvedPhone && !emergencyCheck.isEmergency) {
      return false
    }
    if (!emergencyCheck.isEmergency && isBridgeExplicitRefusalWithProfanity(combinedUserText)) {
      return false
    }
    const finalPhone = resolvedPhone || "EMERGENCIA SIN CALLER ID"

    const ptNow = getPacificNow()
    let callRows = await pgSelect(`phone_calls?call_sid=eq.${encodeURIComponent(callSid)}&select=id,caller_name&limit=1`)
    if (!callRows[0]?.id) {
      await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?on_conflict=call_sid`, {
        method: "POST",
        headers: dbHeaders({ Prefer: "resolution=ignore-duplicates" }),
        body: JSON.stringify({
          call_sid: callSid,
          store_id: storeRef.id,
          source: "twilio",
          caller_number: callerNumber || null,
          caller_name: cleanBridgeCnam(callerName) || null,
          caller_name_source: callerNameSource || null,
          language: activeLang,
          caller_category: "customer",
          primary_intent: "other",
          status: "callback_requested",
          resolved_by_ai: false,
          turns_count: Math.max(1, userTexts.length),
          duration_seconds: 0,
          transcript: entriesRef,
          business_date: ptNow.businessDate,
          shift: ptNow.shift
        })
      }).catch(() => null)
      callRows = await pgSelect(`phone_calls?call_sid=eq.${encodeURIComponent(callSid)}&select=id,caller_name&limit=1`)
    }
    const callId = callRows[0]?.id ? String(callRows[0].id) : null
    if (!callId) return false

    // Verificar 0 filas existentes en phone_callback_requests y delivery_armor_phone_notes para este call_id
    const [existingCbRows, existingArmorRows] = await Promise.all([
      pgSelect(`phone_callback_requests?call_id=eq.${callId}&select=id,status,reason_summary,caller_name&limit=1`),
      pgSelect(`delivery_armor_phone_notes?call_id=eq.${callId}&select=id&limit=1`)
    ])
    if (existingCbRows.length > 0) {
      hadCallback = true
      if (!latestCallbackId) latestCallbackId = String(existingCbRows[0].id)
      if (!latestCallbackSummary) latestCallbackSummary = String(existingCbRows[0].reason_summary || "")
      if (!latestCallbackCallerName && existingCbRows[0].caller_name) latestCallbackCallerName = String(existingCbRows[0].caller_name)
      return true
    }
    if (existingArmorRows.length > 0) {
      hadDeliveryArmor = true
      return true
    }

    const argSpokenName = String(rejArgs.caller_name || "").replace(/\s+/g, " ").trim()
    const validArgName =
      argSpokenName.length >= 2 && !isBogusExtractedName(argSpokenName) && !isJunkCnamName(argSpokenName) ? argSpokenName : null
    const cachedValidatedRescue = callSid ? bridgeLastValidatedOrderPerCall.get(callSid) : undefined
    const cachedSpokenRescue = callSid ? bridgeSpokenNamePerCall.get(callSid) || "" : ""
    const extractedRescueSpoken = extractSpokenCallerNameFromTranscript(userTexts, entriesRef)
    const finalCallerName =
      validArgName ||
      extractedRescueSpoken ||
      (cachedSpokenRescue && !isBogusExtractedName(cachedSpokenRescue) && !isJunkCnamName(cachedSpokenRescue) ? cachedSpokenRescue : null) ||
      (cachedValidatedRescue?.customerName && !isJunkCnamName(cachedValidatedRescue.customerName) ? cachedValidatedRescue.customerName : null) ||
      cleanBridgeCnam(callerName || callRows[0]?.caller_name) ||
      (emergencyCheck.isEmergency ? "Reporte Urgente en Tienda (Anónimo)" : "Cliente en línea")

    const promisedNorm = normalizeSearch(promisedTurnText)
    const promisedKitchenUpdate =
      /\b(?:kitchen|packing\s+(?:team|tablet|note|station|cashier)|cajera\s+de\s+empaque|estacion\s+de\s+empaque|area\s+de\s+empaque|empaque\s+ya\s+tiene|nota\s+(?:de\s+empaque|para\s+(?:agregar|incluir|poner|quitar|modificar))|ya\s+envie\s+la\s+nota|cocina|tableta\s+de\s+empaque|delivery\s+armor)\b/i.test(
        promisedNorm
      )
    // v42: Analizar condimentos/mods ÚNICAMENTE desde lo dicho por el cliente (+ rejArgs.reason_summary),
    // NUNCA desde `promisedTurnText` de Kore (evita raspar "mitad y mitad" de explicaciones de Kore).
    const probeText = `${combinedUserText} ${rejArgs.reason_summary || ""}`.trim()
    const rescueIntent = analyzeBridgeDeliverySelfServiceIntent(
      combinedUserText,
      String(rejArgs.reason_summary || ""),
      String(rejArgs.reason_category || "")
    )
    const rescuePlatform = rescueIntent.platform || detectBridgeDeliveryPlatformFromText(promisedTurnText)
    const rescueExtracted = { condiments: rescueIntent.condiments, modifications: rescueIntent.modifications }
    const isNonKitchenComplaint = rescueIntent.isPostDeliveryDefectOrStoreIssue

    const canPostArmorRescue = (opts: {
      customerName: string
      orderCode: string | null
      condiments: string[]
      modifications: string[]
    }): boolean => {
      const nn = normalizeSearch(opts.customerName)
      const isGenericName =
        !nn ||
        nn.length < 2 ||
        /^(?:cliente\s+en\s+linea|cliente|customer|about\s+to\s+order|unknown|anonimo|desconocido|sin\s+nombre|caller|delivery|uber\s*eats|doordash|grubhub)$/i.test(
          nn
        )
      const cleanCd = String(opts.orderCode || "").trim()
      const hasCode = cleanCd.length >= 2 && !/^SIN\s*TICKET/i.test(cleanCd)
      if (isGenericName && !hasCode) return false
      const nu = normalizeSearch(combinedUserText)
      const saysNotOrderedYet =
        /\b(?:voy\s+a\s+(?:poner|pedir|hacer|ordenar)|ahorita\s+(?:lo|la)\s+(?:voy\s+a\s+)?(?:poner|pongo|hago|pido)|queria\s+(?:pedir|hacer|poner)\s+una\s+orden|todavia\s+no\s+(?:la\s+|lo\s+)?(?:pongo|hago|ordeno|envio|mando)|aun\s+no\s+(?:la\s+|lo\s+)?(?:pongo|hago|ordeno)|no\s+me\s+deja\s+(?:pedir|ordenar|poner)|about\s+to\s+(?:order|place)|haven\s*t\s+(?:ordered|placed)|going\s+to\s+(?:order|place)|before\s+i\s+(?:order|place))\b/.test(
          nu
        )
      const confirmsAlreadyPlaced =
        /\b(?:ya\s+(?:la\s+|lo\s+)?(?:puse|hice|ordene|envie|mande|compre)|acabo\s+de\s+(?:poner|hacer|ordenar|pedir)|te\s+hice\s+una\s+orden|hice\s+una\s+orden|compre\s+un|compre\s+una|pedi\s+un|pedi\s+una|just\s+(?:ordered|placed|submitted)|already\s+(?:ordered|placed)|i\s+ordered|i\s+placed)\b/.test(
          nu
        )
      if (saysNotOrderedYet && !confirmsAlreadyPlaced) return false
      const hasNamedMeat = /\b(?:asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa)\b/.test(nu)
      const isVagueHalfHalfOnly =
        opts.condiments.length === 0 &&
        opts.modifications.length > 0 &&
        opts.modifications.every((m) => /^mitad\s+y\s+mitad$/i.test(normalizeSearch(m))) &&
        !hasNamedMeat
      if (isVagueHalfHalfOnly) return false
      const hasAction =
        opts.condiments.length > 0 ||
        opts.modifications.length > 0 ||
        /\b(?:familiar|recoger(?:a|\s+por)|picking\s+up\s+for|will\s+pick\s*up)\b/.test(nu)
      return hasAction
    }

    // v41/v42 Blindaje Delivery Self-Service en Auto-Rescate: JAMÁS crear recado al gerente por swaps/productos con costo ni cancel/dirección 3P.
    // Si además pidieron condimentos gratis ($0.00) en una orden ya colocada e identificable, enviar ÚNICAMENTE los condimentos gratis a Delivery Armor.
    if (
      !emergencyCheck.isEmergency &&
      rescueIntent.isThirdPartyDelivery &&
      !isNonKitchenComplaint &&
      (rescueIntent.isPaidItemSwapOrAdd || rescueIntent.isPlatformOnlyCancelRefundOrAddress)
    ) {
      const paidOrderCode = rejArgs.ticket_or_order_number ? String(rejArgs.ticket_or_order_number).trim() : null
      if (
        rescueExtracted.condiments.length > 0 &&
        canPostArmorRescue({
          customerName: finalCallerName,
          orderCode: paidOrderCode,
          condiments: rescueExtracted.condiments,
          modifications: []
        })
      ) {
        const reqTargetIdPaid = Number(rejArgs.target_store_id)
        const destStorePaid =
          Number.isInteger(reqTargetIdPaid) && reqTargetIdPaid > 0
            ? bridgeData.stores.find((s: any) => Number(s.id) === reqTargetIdPaid) || storeRef
            : storeRef
        const freeOnlySummary = `${rescueTag} Agregar ${rescueExtracted.condiments.join(", ")}`.slice(0, 480)
        const daFreeRes = await postBridgeDeliveryArmorPhoneNote({
          storeId: Number(destStorePaid.id),
          callSid,
          callId,
          callbackId: null,
          platform: rescuePlatform || "OTHER",
          customerName: finalCallerName,
          orderCode: rejArgs.ticket_or_order_number ? String(rejArgs.ticket_or_order_number).trim() : null,
          orderedItemsHint: userTexts.filter((t) => !isBridgeTrivialAckOrFarewell(t)).slice(0, 4).join(" | ").slice(0, 220),
          callerName: finalCallerName,
          callerPhone: finalPhone,
          requestType: "condiments",
          requestedCondiments: rescueExtracted.condiments,
          itemModifications: [],
          noteSummaryEs: freeOnlySummary,
          confirmSaveUnmatched: true,
          businessDate: ptNow.businessDate
        }).catch(() => null)
        if (daFreeRes?.ok) {
          hadDeliveryArmor = true
          const platLbl = String(daFreeRes.matchedOrder?.platform || rescuePlatform || "Delivery")
          const refLbl = String(daFreeRes.matchedOrder?.shortOrderKey || finalCallerName)
          latestDeliveryNoteSummary = `Delivery Armor (${platLbl} ${refLbl}): ${freeOnlySummary}`.slice(0, 320)
          latestIntent = "condiments_note"
          await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
            method: "PATCH",
            headers: dbHeaders(),
            body: JSON.stringify({ primary_intent: "condiments_note", summary: latestDeliveryNoteSummary })
          }).catch(() => null)
          return true
        }
      }
      return false
    }

    const baseInferredCat = emergencyCheck.isEmergency && emergencyCheck.category
      ? emergencyCheck.category
      : inferBridgeCallbackCategory(String(rejArgs.reason_category || ""), probeText)
    const isDeliveryPackingRescue =
      !emergencyCheck.isEmergency &&
      !isNonKitchenComplaint &&
      !rescueIntent.isNonDeliverySpecialCategory &&
      (rescueIntent.isFreeCondimentOrNoCostMod ||
        (promisedKitchenUpdate && (Boolean(rescuePlatform) || rescueExtracted.condiments.length > 0 || rescueExtracted.modifications.length > 0)))
    const inferredCat =
      isDeliveryPackingRescue && (baseInferredCat === "other" || baseInferredCat === "delivery_issue")
        ? "condiments_note"
        : baseInferredCat
    const finalUrgency = emergencyCheck.isEmergency ? "critical" : inferredCat === "condiments_note" ? "normal" : "high"
    const finalCallerType = inferredCat === "catering_lead" ? "corporate" : "customer"
    // v38/v39: Tomar hasta 6 turnos sustantivos desde el inicio y traducir al español si está en inglés
    const substantiveTurns = userTexts.filter((t) => !isBridgeTrivialAckOrFarewell(t)).slice(0, 6)
    let rawDetail = String(rejArgs.reason_summary || "").trim()
    if (!rawDetail) {
      if (substantiveTurns.length > 0) {
        const joinedRaw = substantiveTurns.join(" | ").slice(0, 850)
        const needsEsTranslation = detectBridgeClearEnglishTurn(joinedRaw) || /\b(?:ordered|missing|wrong|burrito|please|manager|delivery|doordash|uber)\b/i.test(joinedRaw)
        const translatedEs = needsEsTranslation
          ? await translatePostCallbackNoteToSpanish(substantiveTurns, "", secretsCache?.geminiKeys).catch(() => null)
          : null
        rawDetail = (translatedEs && translatedEs.trim().length >= 8 ? translatedEs.trim() : joinedRaw)
      } else {
        rawDetail = "Cliente solicitó alerta prioritaria al gerente en turno."
      }
    }
    const finalSummary = redactBridgeProfanity(`${rescueTag} ${normalizeCallbackReasonToSpanish(rawDetail)}`).slice(0, 1200)
    const reqTargetId = Number(rejArgs.target_store_id)
    const destStore =
      Number.isInteger(reqTargetId) && reqTargetId > 0
        ? bridgeData.stores.find((s: any) => Number(s.id) === reqTargetId) || storeRef
        : storeRef
    const rawTicket =
      (rejArgs.ticket_or_order_number ? String(rejArgs.ticket_or_order_number).trim() : "") ||
      (cachedValidatedRescue?.ticketNumber && !/^sin\s*ticket$/i.test(cachedValidatedRescue.ticketNumber) ? cachedValidatedRescue.ticketNumber : "") ||
      null

    const cleanArmorSummary =
      rescueExtracted.condiments.length > 0 || rescueExtracted.modifications.length > 0
        ? [
            rescueExtracted.condiments.length > 0 ? `Agregar ${rescueExtracted.condiments.join(", ")}` : "",
            rescueExtracted.modifications.length > 0 ? `Ajuste: ${rescueExtracted.modifications.join("; ")}` : ""
          ]
            .filter(Boolean)
            .join(" | ")
        : normalizeCallbackReasonToSpanish(rawDetail)
    const armorNoteSummaryEs = redactBridgeProfanity(`${rescueTag} ${cleanArmorSummary}`).slice(0, 480)
    const armorReqType =
      rescueExtracted.condiments.length > 0 && rescueExtracted.modifications.length > 0
        ? "both"
        : rescueExtracted.modifications.length > 0
          ? "item_modification"
          : "condiments"

    // v41/v42: Toda nota de condimentos/ajuste sin costo de Delivery va DIRECTO y SOLO a la tableta Delivery Armor (0 recados gerente),
    // PERO jamás se envía una alerta anónima ("Cliente en línea"), de orden aún no puesta, ni sin acción concreta.
    if (isDeliveryPackingRescue) {
      if (
        !canPostArmorRescue({
          customerName: finalCallerName,
          orderCode: rawTicket,
          condiments: rescueExtracted.condiments,
          modifications: rescueExtracted.modifications
        })
      ) {
        return false
      }
      const daRes = await postBridgeDeliveryArmorPhoneNote({
        storeId: Number(destStore.id),
        callSid,
        callId,
        callbackId: null,
        platform: rescuePlatform || "OTHER",
        customerName: finalCallerName,
        orderCode: rawTicket,
        orderedItemsHint: substantiveTurns.join(" | ").slice(0, 220),
        callerName: finalCallerName,
        callerPhone: finalPhone,
        requestType: armorReqType,
        requestedCondiments: rescueExtracted.condiments,
        itemModifications: rescueExtracted.modifications,
        noteSummaryEs: armorNoteSummaryEs,
        confirmSaveUnmatched: true,
        businessDate: ptNow.businessDate
      }).catch(() => null)
      if (daRes?.ok) {
        hadDeliveryArmor = true
        const platLbl = String(daRes.matchedOrder?.platform || rescuePlatform || "Delivery")
        const refLbl = String(daRes.matchedOrder?.shortOrderKey || rawTicket || finalCallerName)
        latestDeliveryNoteSummary = `Delivery Armor (${platLbl} ${refLbl}): ${armorNoteSummaryEs}`.slice(0, 320)
        latestIntent = rescueExtracted.modifications.length > 0 ? "delivery_issue" : "condiments_note"
        if (finalCallerName && !latestCallbackCallerName) latestCallbackCallerName = finalCallerName
        await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
          method: "PATCH",
          headers: dbHeaders(),
          body: JSON.stringify({
            primary_intent: latestIntent,
            summary: latestDeliveryNoteSummary
          })
        }).catch(() => null)
        return true
      }
      if (
        daRes?.outcome === "AMBIGUOUS" ||
        daRes?.outcome === "ALREADY_DELIVERED" ||
        daRes?.outcome === "PAID_ITEM_CHANGE_BLOCKED" ||
        daRes?.outcome === "ALREADY_PREPARED_NO_ITEM_MOD"
      ) {
        return false
      }
    }

    // v43: Fusionar vía PATCH con cualquier recado pendiente del mismo store_id + caller_phone en últimos 45 min (evita duplicados)
    if (finalPhone.startsWith("+1")) {
      const recent45Iso = new Date(Date.now() - 45 * 60 * 1000).toISOString()
      const dupRows = await pgSelect(
        `phone_callback_requests?store_id=eq.${Number(destStore.id)}&caller_phone=eq.${encodeURIComponent(finalPhone)}&status=eq.pending&created_at=gte.${encodeURIComponent(recent45Iso)}&select=id,caller_name,reason_summary,ticket_or_order_number,urgency,reason_category,notified_at&order=created_at.desc&limit=1`
      )
      if (dupRows.length > 0 && dupRows[0]?.id) {
        const dup = dupRows[0]
        const dupId = String(dup.id)
        const urgRank: Record<string, number> = { normal: 1, medium: 2, high: 3, urgent: 4, critical: 5 }
        const mergedSum = redactBridgeProfanity(mergeBridgeCallbackSummaries(String(dup.reason_summary || ""), finalSummary))
        const prevName = String(dup.caller_name || "").trim()
        const mergedName =
          finalCallerName && !isJunkCnamName(finalCallerName)
            ? finalCallerName
            : prevName && !isJunkCnamName(prevName)
              ? prevName
              : finalCallerName
        const prevTk = dup.ticket_or_order_number ? String(dup.ticket_or_order_number) : null
        const mergedTk = prevTk && !/^sin\s*ticket$/i.test(prevTk) ? prevTk : rawTicket || prevTk
        const prevUrg = String(dup.urgency || "normal").toLowerCase()
        const dupEm = isImmediateSafetyOrHealthEmergency(`${combinedUserText} ${mergedSum}`)
        const rawMergedUrg = (urgRank[finalUrgency] || 1) >= (urgRank[prevUrg] || 1) ? finalUrgency : prevUrg
        const mergedUrg = dupEm.isEmergency ? "critical" : rawMergedUrg
        const prevCat = String(dup.reason_category || "other")
        const rawMergedCat = prevCat !== "other" && inferredCat === "other" ? prevCat : inferredCat || prevCat
        const mergedCat =
          dupEm.isEmergency && dupEm.category
            ? prevCat === "safety_emergency"
              ? "safety_emergency"
              : dupEm.category
            : rawMergedCat
        const escalatedDupToCritical =
          (mergedUrg === "critical" && prevUrg !== "critical") ||
          ((mergedCat === "safety_emergency" || mergedCat === "food_safety") && prevCat !== mergedCat) ||
          (mergedUrg === "critical" && !dup.notified_at)

        const dupPatchBody: Record<string, unknown> = {
          caller_name: mergedName,
          reason_category: mergedCat,
          reason_summary: mergedSum,
          ticket_or_order_number: mergedTk,
          urgency: mergedUrg
        }
        if (escalatedDupToCritical) {
          dupPatchBody.notified_at = null
          dupPatchBody.supervisor_escalated_at = null
        }

        const patchDupRes = await restFetch(`${SUPABASE_URL}/rest/v1/phone_callback_requests?id=eq.${dupId}`, {
          method: "PATCH",
          headers: dbHeaders(),
          body: JSON.stringify(dupPatchBody)
        }).catch(() => null)
        if (patchDupRes && patchDupRes.ok) {
          if (escalatedDupToCritical) {
            triggerBridgeCallbackNotification(dupId, "twilio")
          }
          hadCallback = true
          mergedCallbackId = dupId
          latestCallbackId = dupId
          latestCallbackSummary = mergedSum
          latestCallbackCallerName = mergedName
          if (mergedTk) latestCallbackTicket = mergedTk
          latestIntent = mergedCat
          await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
            method: "PATCH",
            headers: dbHeaders(),
            body: JSON.stringify({
              status: "callback_requested",
              resolved_by_ai: false,
              primary_intent: mergedCat,
              caller_name: mergedName && !isJunkCnamName(mergedName) ? mergedName : undefined,
              caller_name_source: mergedName && !isJunkCnamName(mergedName) ? "spoken" : undefined,
              summary: `Recado (${mergedName}): ${mergedSum}`.slice(0, 320)
            })
          }).catch(() => null)
          return true
        }
      }
    }

    const insertBody: Record<string, unknown> = {
      call_id: callId,
      store_id: Number(destStore.id),
      source: "twilio",
      caller_name: finalCallerName,
      caller_phone: finalPhone,
      caller_type: finalCallerType,
      urgency: finalUrgency,
      reason_category: inferredCat,
      reason_summary: finalSummary,
      ticket_or_order_number: rawTicket,
      status: "pending",
      business_date: ptNow.businessDate
    }
    if (Number(destStore.id) !== Number(storeRef.id)) {
      insertBody.origin_store_id = Number(storeRef.id)
    }

    const postRes = await restFetch(`${SUPABASE_URL}/rest/v1/phone_callback_requests`, {
      method: "POST",
      headers: dbHeaders({ Prefer: "return=representation" }),
      body: JSON.stringify(insertBody)
    }).catch(() => null)

    if (postRes && (postRes.ok || postRes.status === 409)) {
      let newId = ""
      if (postRes.ok) {
        const rows = await postRes.json().catch(() => [])
        if (Array.isArray(rows) && rows[0]?.id) newId = String(rows[0].id)
      }
      hadCallback = true
      if (newId) {
        latestCallbackId = newId
        triggerBridgeCallbackNotification(newId, "twilio")
      }
      latestCallbackSummary = finalSummary
      latestCallbackCallerName = finalCallerName
      if (rawTicket) latestCallbackTicket = rawTicket
      latestIntent = inferredCat

      await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
        method: "PATCH",
        headers: dbHeaders(),
        body: JSON.stringify({
          status: "callback_requested",
          resolved_by_ai: false,
          primary_intent: inferredCat
        })
      }).catch(() => null)

      if (emergencyCheck.isEmergency) {
        await postBridgeDeliveryArmorPhoneNote({
          storeId: Number(destStore.id),
          callSid,
          callId,
          callbackId: newId || null,
          platform: "OTHER",
          customerName: finalCallerName,
          orderCode: rawTicket,
          orderedItemsHint: null,
          callerName: finalCallerName,
          callerPhone: finalPhone,
          requestType: "other",
          noteSummaryEs: `🚨 ALERTA CRÍTICA EN TIENDA: ${finalSummary}`.slice(0, 480),
          confirmSaveUnmatched: true,
          businessDate: ptNow.businessDate
        }).catch(() => null)
      } else if (
        (inferredCat === "condiments_note" || isDeliveryPackingRescue) &&
        canPostArmorRescue({
          customerName: finalCallerName,
          orderCode: rawTicket,
          condiments: rescueExtracted.condiments,
          modifications: rescueExtracted.modifications
        })
      ) {
        await postBridgeDeliveryArmorPhoneNote({
          storeId: Number(destStore.id),
          callSid,
          callId,
          callbackId: newId || null,
          platform: rescuePlatform || "OTHER",
          customerName: finalCallerName,
          orderCode: rawTicket,
          orderedItemsHint: substantiveTurns.join(" | ").slice(0, 220),
          callerName: finalCallerName,
          callerPhone: finalPhone,
          requestType: armorReqType,
          requestedCondiments: rescueExtracted.condiments,
          itemModifications: rescueExtracted.modifications,
          noteSummaryEs: armorNoteSummaryEs,
          confirmSaveUnmatched: true,
          businessDate: ptNow.businessDate
        }).catch(() => null)
      }
      return true
    }
    return false
  }

  const persistCallSnapshotImpl = async (isFinal: boolean) => {
    if (!authenticated || !callSid) return
    if (isFinal) {
      // Esperar cualquier herramienta o auto-rescate en vuelo antes de sellar el cierre
      await toolChain.catch(() => null)
      await rescueChain.catch(() => null)
    }
    flushOpenUserTurn()
    flushOpenAssistantTurn()

    const userTurns = transcript.filter((t) => t.role === "user")
    const durationSeconds = Math.min(7200, Math.max(1, Math.round((Date.now() - startedAtMs) / 1000)))

    if (!isFinal) {
      // Guardia anti-sobrescritura: si estamos en resume=1 con pocos turnos locales, nunca pisar un transcript previo más largo
      if (isResumeSession && transcript.length <= 1) {
        return
      }
      const interimSummary = buildBridgeMeaningfulSummary({
        transcript,
        callbackSummary: latestCallbackSummary || null,
        callbackCallerName: latestCallbackCallerName || null,
        callbackTicket: latestCallbackTicket,
        deliveryNoteSummary: latestDeliveryNoteSummary || null,
        primaryIntent: latestIntent
      })
      await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
        method: "PATCH",
        headers: dbHeaders(),
        body: JSON.stringify({
          language: activeLang,
          turns_count: userTurns.length,
          summary: interimSummary,
          transcript
        })
      }).catch(() => null)
      return
    }

    const existingRows = await pgSelect(
      `phone_calls?call_sid=eq.${encodeURIComponent(callSid)}&select=id,status,primary_intent,unanswered_question,ended_at,duration_seconds,caller_name,transcript,turns_count&limit=1`
    )
    const existing = existingRows[0]
    // Guardia monotónica de transcripción (v25): jamás destruir una transcripción más larga ya guardada en DB
    let safeTranscript = transcript
    if (Array.isArray(existing?.transcript) && existing.transcript.length > transcript.length) {
      const existingLastTs = String(existing.transcript[existing.transcript.length - 1]?.timestamp || "")
      const tailNew = transcript.filter((e) => e.timestamp && (!existingLastTs || e.timestamp > existingLastTs))
      safeTranscript = [...existing.transcript, ...tailNew]
    }
    const safeUserTurns = safeTranscript.filter((t) => t.role === "user")
    let effectiveCb = hadCallback || Boolean(mergedCallbackId) || existing?.status === "callback_requested"
    let resolvedDuringCall = false

    // RED DE SEGURIDAD POST-RECADO: si el cliente dijo detalles sustantivos DESPUÉS de create_manager_callback
    // (ej. "Just tell them no cheese" / "for the taco plate") y Gemini olvidó re-invocar la herramienta, actualizar el recado ahora
    if (effectiveCb && existing?.id) {
      const extraUserTurns = extractBridgePostCallbackUserTurns(safeTranscript)
      const pendingCbRows = await pgSelect(
        `phone_callback_requests?call_id=eq.${existing.id}&status=eq.pending&select=id,caller_name,reason_summary,ticket_or_order_number,urgency,reason_category,notified_at&limit=1`
      )
      const pendingCb = pendingCbRows[0]
      if (pendingCb) {
        if (!latestCallbackId) latestCallbackId = String(pendingCb.id)
        if (!latestCallbackSummary) latestCallbackSummary = String(pendingCb.reason_summary || "")
        if (!latestCallbackCallerName) latestCallbackCallerName = String(pendingCb.caller_name || "")
        if (!latestCallbackTicket && pendingCb.ticket_or_order_number) {
          latestCallbackTicket = String(pendingCb.ticket_or_order_number)
        }
        if (extraUserTurns.length > 0) {
          const postJoined = extraUserTurns.join(" | ")
          const postTurnEmergency = isImmediateSafetyOrHealthEmergency(
            `${postJoined} ${String(pendingCb.reason_summary || "")}`
          )
          if (!postTurnEmergency.isEmergency && isBridgeFoundItemOrCancelResolution("", postJoined)) {
            const resolvedSummary = mergeBridgeCallbackSummaries(
              String(pendingCb.reason_summary || ""),
              "[RESUELTO: Cliente confirmó durante la llamada que encontró su comida]"
            )
            await restFetch(`${SUPABASE_URL}/rest/v1/phone_callback_requests?id=eq.${pendingCb.id}`, {
              method: "PATCH",
              headers: dbHeaders(),
              body: JSON.stringify({
                status: "resolved",
                urgency: "normal",
                resolved_at: new Date().toISOString(),
                resolved_by: "Kore IA (cliente encontró su orden)",
                resolution_notes: "El cliente confirmó durante la llamada que encontró su comida / resolvió el inconveniente.",
                reason_summary: resolvedSummary
              })
            }).catch(() => null)
            latestCallbackSummary = resolvedSummary
            hadCallback = false
            effectiveCb = false
            resolvedDuringCall = true
          } else {
            const prevCbSummary = String(pendingCb.reason_summary || "").trim()
            let nextSummary = prevCbSummary
            const normExistingCb = normalizeSearch(prevCbSummary)
            const uncaptured = extraUserTurns.filter((u) => {
              const tokens = normalizeSearch(u)
                .split(" ")
                .filter((w) => w.length >= 4 && !["just", "tell", "them", "this", "that", "with", "solo", "diles", "para", "esto"].includes(w))
              if (tokens.length === 0) return false
              return !tokens.every((tok) => normExistingCb.includes(tok))
            })
            if (uncaptured.length > 0) {
              const addendumEs = await translatePostCallbackNoteToSpanish(
                uncaptured,
                prevCbSummary,
                secretsCache?.geminiKeys
              )
              if (addendumEs) {
                const enrichedSummary = mergeBridgeCallbackSummaries(prevCbSummary, addendumEs)
                if (enrichedSummary && enrichedSummary !== prevCbSummary) {
                  nextSummary = enrichedSummary
                }
              }
            }

            // v44: Re-evaluar emergencia de armas/seguridad/salud en notas post-recado y escalar en caliente + re-notificar
            const postEmergency = isImmediateSafetyOrHealthEmergency(`${postJoined} ${nextSummary}`)
            const prevUrg = String(pendingCb.urgency || "normal").toLowerCase()
            const prevCat = String(pendingCb.reason_category || "other").toLowerCase()
            const nextCat =
              postEmergency.isEmergency && postEmergency.category
                ? prevCat === "safety_emergency"
                  ? "safety_emergency"
                  : postEmergency.category
                : prevCat
            const needsCriticalEscalation =
              postEmergency.isEmergency &&
              (prevUrg !== "critical" ||
                (nextCat !== prevCat && (nextCat === "safety_emergency" || nextCat === "food_safety")) ||
                !pendingCb.notified_at)

            const cbPatch: Record<string, unknown> = {}
            if (nextSummary !== prevCbSummary) {
              cbPatch.reason_summary = nextSummary
            }
            if (needsCriticalEscalation) {
              cbPatch.urgency = "critical"
              cbPatch.reason_category = nextCat
              cbPatch.notified_at = null
              cbPatch.supervisor_escalated_at = null
            }

            if (Object.keys(cbPatch).length > 0) {
              const cbPatchRes = await restFetch(`${SUPABASE_URL}/rest/v1/phone_callback_requests?id=eq.${pendingCb.id}`, {
                method: "PATCH",
                headers: dbHeaders(),
                body: JSON.stringify(cbPatch)
              }).catch(() => null)
              if (cbPatchRes && cbPatchRes.ok) {
                if (nextSummary !== prevCbSummary) {
                  latestCallbackSummary = nextSummary
                }
                if (needsCriticalEscalation) {
                  latestIntent = nextCat
                  triggerBridgeCallbackNotification(String(pendingCb.id), "twilio")
                }
              }
            }
          }
        }
      }
    }

    const postGreetingAssistantTurns = safeTranscript
      .filter((t) => t.role === "assistant" && String(t.text || "").trim().length > 0)
      .slice(1)
    const promisedAssistantTurn = postGreetingAssistantTurns.find((t) =>
      isUnbackedAlertPromiseTurn(String(t.text || ""))
    )
    const anyAssistantPromisedAlert = Boolean(promisedAssistantTurn)
    const anyEmergencyInUserTurns = isImmediateSafetyOrHealthEmergency(
      safeUserTurns.map((t) => String(t.text || "")).join(" | ")
    ).isEmergency

    // v43: No disparar [AUTO-RESCATE IA] tras un end_call limpio si los últimos turnos sustantivos no pidieron recado ni dejaron promesa pendiente
    let transcriptHasCleanEndCall = cleanEndCallCompleted
    if (!transcriptHasCleanEndCall) {
      for (let i = safeTranscript.length - 1; i >= 0; i--) {
        const te = safeTranscript[i]
        if (te.role === "tool" && te.toolName === "end_call" && String(te.text || "").includes('"endingCall":true')) {
          transcriptHasCleanEndCall = true
          break
        }
        if (te.role === "user" && !isBridgeTrivialAckOrFarewell(String(te.text || ""))) {
          break
        }
      }
    }
    const finalSubstantiveUserTail = safeUserTurns
      .filter((t) => !isBridgeTrivialAckOrFarewell(String(t.text || "")))
      .slice(-2)
      .map((t) => String(t.text || ""))
      .join(" | ")
    const finalAssistantTail = postGreetingAssistantTurns.slice(-2).map((t) => String(t.text || "")).join(" ")
    const finalTurnsAskedCallbackOrUnfulfilled =
      isUnbackedAlertPromiseTurn(finalAssistantTail) ||
      /\b(?:callback|recado|alerta\s+prioritaria|call\s+me\s+back|llamen(?:me)?|gerente\s+me\s+llame|speak\s+(?:to|with)\s+(?:a|the)\s+manager|hablar\s+con\s+(?:el|la)\s+gerente)\b/i.test(
        normalizeSearch(finalSubstantiveUserTail)
      )
    const skipRescueAfterCleanEndCall =
      transcriptHasCleanEndCall && !finalTurnsAskedCallbackOrUnfulfilled && !anyEmergencyInUserTurns

    // P0.1 Capa 2: Guardián Determinista Post-Llamada — evalúa TODOS los turnos del asistente (más intentos rechazados y emergencias)
    if (
      !resolvedDuringCall &&
      !effectiveCb &&
      !hadDeliveryArmor &&
      !latestDeliveryNoteSummary &&
      !isSpamRobocallCall &&
      !skipRescueAfterCleanEndCall &&
      (anyAssistantPromisedAlert || hadRejectedCallbackAttempt || anyEmergencyInUserTurns)
    ) {
      const rescued = await performDeterministicCallbackRescue("[AUTO-RESCATE IA]", safeTranscript, String(promisedAssistantTurn?.text || ""))
      if (rescued && (hadCallback || Boolean(mergedCallbackId))) {
        effectiveCb = true
      }
    }

    const nextStatus = resolvedDuringCall
      ? "completed"
      : effectiveCb
        ? "callback_requested"
        : existing?.status && !["in_progress", "completed"].includes(existing.status)
          ? existing.status
          : "completed"
    const lastAssistantReplyNorm = normalizeSearch(
      postGreetingAssistantTurns[postGreetingAssistantTurns.length - 1]?.text || ""
    )
    const lastAssistantRawText = String(postGreetingAssistantTurns[postGreetingAssistantTurns.length - 1]?.text || "")
    const unfulfilledCallbackPromise =
      !effectiveCb &&
      !hadDeliveryArmor &&
      !latestDeliveryNoteSummary &&
      !skipRescueAfterCleanEndCall &&
      (anyAssistantPromisedAlert || hadRejectedCallbackAttempt)
    const abandonedDuringIntake =
      unfulfilledCallbackPromise ||
      (postGreetingAssistantTurns.length > 0 &&
        !hadDeliveryArmor &&
        !latestDeliveryNoteSummary &&
        (BRIDGE_INTAKE_GATING_QUESTION_RE.test(lastAssistantReplyNorm) ||
          /\b(?:me\s+compartes\s+tu\s+nombre|por\s+favor\s+comparteme|may\s+i\s+have\s+your\s+name|could\s+you\s+please\s+share|podrias\s+compartir|podrias\s+repetir(?:me)?|indicame\s+tu\s+nombre|en\s+que\s+te\s+puedo\s+(?:apoyar|colaborar)|confirmarme\s+si|no\s+alcanzo\s+a\s+entender|specific\s+topic|what\s+topic|best\s+(?:one|number)\s+to\s+reach|numero\s+de\s+ticket|receipt\s+number|order\s+(?:number|code)|codigo\s+de\s+(?:la\s+)?orden|que\s+platillo\s+falto|what\s+was\s+missing|topic\s+or\s+reason|reason\s+for\s+your\s+call|motivo\s+de\s+tu\s+llamada|details\s+of\s+the\s+issue|nueva\s+hora|what\s+time\s+would\s+you\s+like|que\s+plataforma|which\s+platform)\b/.test(
            lastAssistantReplyNorm
          )) &&
        !shouldAllowEndCall(
          safeUserTurns[safeUserTurns.length - 1]?.text || "",
          lastAssistantRawText
        ))
    const isSpamOutcome =
      isSpamRobocallCall ||
      String(existing?.primary_intent || latestIntent || "").toLowerCase() === "spam"
    const effectiveDurationSeconds =
      !existing?.ended_at || Number(existing?.duration_seconds || 0) === 0
        ? durationSeconds
        : Number(existing?.duration_seconds || 0)
    const isClosedHolidayGreetingCompleted =
      Boolean((bridgeData?.schedEval as any)?.isClosedHoliday || (bridgeData?.schedEval as any)?.isClosedAllDay) &&
      nextStatus === "completed" &&
      safeUserTurns.length === 0 &&
      effectiveDurationSeconds >= 12 &&
      !isSpamOutcome &&
      String(existing?.status || "").toLowerCase() !== "no-answer"
    const resolvedByAi =
      isClosedHolidayGreetingCompleted ||
      (safeUserTurns.length > 0 &&
        postGreetingAssistantTurns.length > 0 &&
        nextStatus === "completed" &&
        !effectiveCb &&
        !existing?.unanswered_question &&
        !isSpamOutcome &&
        !abandonedDuringIntake)
    const finalSummary = buildBridgeMeaningfulSummary({
      transcript: safeTranscript,
      callbackSummary: latestCallbackSummary || null,
      callbackCallerName: latestCallbackCallerName || null,
      callbackTicket: latestCallbackTicket,
      deliveryNoteSummary: latestDeliveryNoteSummary || null,
      primaryIntent: isSpamOutcome ? "spam" : existing?.primary_intent || latestIntent,
      unansweredQuestion: existing?.unanswered_question || null
    })

    const patch: Record<string, unknown> = {
      language: activeLang,
      status: nextStatus,
      resolved_by_ai: resolvedByAi,
      turns_count: safeUserTurns.length,
      summary: finalSummary,
      transcript: safeTranscript,
      ended_at: existing?.ended_at || new Date().toISOString()
    }
    if (isSpamOutcome) {
      patch.primary_intent = "spam"
    }
    const existingNameIsJunk = isJunkCnamName(existing?.caller_name)
    const finalSpokenFallback =
      (latestCallbackCallerName && !isBogusExtractedName(latestCallbackCallerName) && !isJunkCnamName(latestCallbackCallerName) ? latestCallbackCallerName : "") ||
      (bridgeSpokenNamePerCall.get(callSid) && !isBogusExtractedName(bridgeSpokenNamePerCall.get(callSid)) ? bridgeSpokenNamePerCall.get(callSid)! : "") ||
      extractSpokenCallerNameFromTranscript(safeUserTurns.map((t) => String(t.text || "")), safeTranscript) ||
      ""
    if (finalSpokenFallback && !isJunkCnamName(finalSpokenFallback)) {
      patch.caller_name = finalSpokenFallback
      patch.caller_name_source = "spoken"
    } else if ((!existing?.caller_name || existingNameIsJunk) && callerName && !isJunkCnamName(callerName)) {
      patch.caller_name = callerName
      patch.caller_name_source = callerNameSource || "twilio_cnam"
    }
    if (!existing?.ended_at || Number(existing?.duration_seconds || 0) === 0) {
      patch.duration_seconds = durationSeconds
    }

    await restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
      method: "PATCH",
      headers: dbHeaders(),
      body: JSON.stringify(patch)
    }).catch(() => null)

    await restFetch(`${SUPABASE_URL}/rest/v1/rpc/reconcile_phone_call_with_tombstone_atomic`, {
      method: "POST",
      headers: dbHeaders(),
      body: JSON.stringify({ p_call_sid: callSid })
    }).catch(() => null)

    bridgeValidatedTicketsPerCall.delete(callSid)
    bridgeLastValidatedOrderPerCall.delete(callSid)
    bridgeSpokenNamePerCall.delete(callSid)
    bridgePhoneMismatchWarnedPerCall.delete(callSid)
    bridgeMissingNameAttempts.delete(callSid)
    bridgeVagueDeliveryAttempts.delete(callSid)
    for (const k of Array.from(bridgeToolIdempotencyCache.keys())) {
      if (k.startsWith(`${callSid}|`)) bridgeToolIdempotencyCache.delete(k)
    }
  }

  const persistCallSnapshot = (isFinal: boolean): Promise<void> => {
    snapshotChain = snapshotChain.then(() => persistCallSnapshotImpl(isFinal)).catch(() => undefined)
    return snapshotChain
  }

  const refreshWorkerCleanly = async () => {
    if (closed) return
    isRefreshingWorker = true
    closed = true
    clearAllSessionTimers()
    await toolChain.catch(() => null)
    await rescueChain.catch(() => null)
    try {
      if (geminiWs && geminiWs.readyState === WebSocket.OPEN) geminiWs.close(1000, "cpu_refresh")
    } catch {}
    await persistCallSnapshot(false)
    try {
      if (twilioWs.readyState === WebSocket.OPEN) twilioWs.close(1000, "cpu_refresh")
    } catch {}
    resolveSessionDone()
  }

  const hangupTwilioCallCleanly = async () => {
    if (closed) return
    closed = true
    clearAllSessionTimers()
    try {
      if (geminiWs && geminiWs.readyState === WebSocket.OPEN) geminiWs.close(1000, "call_complete")
    } catch {}
    await persistCallSnapshot(true)
    if (secretsCache?.twilioAccountSid && secretsCache?.twilioAuthToken && /^CA[0-9a-f]{32}$/i.test(callSid)) {
      const authBasic = btoa(`${secretsCache.twilioAccountSid}:${secretsCache.twilioAuthToken}`)
      await restFetch(
        `https://api.twilio.com/2010-04-01/Accounts/${secretsCache.twilioAccountSid}/Calls/${callSid}.json`,
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${authBasic}`,
            "Content-Type": "application/x-www-form-urlencoded"
          },
          body: "Status=completed"
        },
        8000
      ).catch(() => null)
    }
    try {
      if (twilioWs.readyState === WebSocket.OPEN) twilioWs.close(1000, "completed")
    } catch {}
    resolveSessionDone()
  }

  let toolChain = Promise.resolve()

  const getTurnContextBeforeFarewell = () => {
    let lastUserIdx = -1
    for (let i = transcript.length - 1; i >= 0; i--) {
      if (transcript[i].role === "user") {
        lastUserIdx = i
        break
      }
    }
    let prevAssistantText = ""
    if (lastUserIdx > 0) {
      for (let i = lastUserIdx - 1; i >= 0; i--) {
        if (transcript[i].role === "assistant") {
          prevAssistantText = transcript[i].text
          break
        }
      }
    }
    return {
      lastUserText: lastUserIdx >= 0 ? transcript[lastUserIdx].text : "",
      prevAssistantText
    }
  }

  const handleGeminiServerRaw = (gws: WebSocket, raw: string) => {
    if (closed) return
    let msg: any
    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }

      const sc = msg?.serverContent
      if (sc) {
        if (sc.interrupted === true) {
          suppressNoiseReplyTurn = false
          suppressForeignOutputTurn = false
          outResampler.reset()
          outboundAudioDrainUntilMs = 0
          pendingEndCall = false
          awaitingHangupMark = ""
          awaitingRefreshMark = ""
          if (refreshTimer) {
            clearTimeout(refreshTimer)
            refreshTimer = null
          }
          if (hangupTimer) {
            clearTimeout(hangupTimer)
            hangupTimer = null
          }
          flushOpenAssistantTurn()
          if (streamSid && twilioWs.readyState === WebSocket.OPEN) {
            twilioWs.send(JSON.stringify({ event: "clear", streamSid }))
          }
        }

        if (sc.inputTranscription?.text) {
          if (!openUserStartedAtIso) openUserStartedAtIso = new Date().toISOString()
          openUserText += sc.inputTranscription.text
          // Si hay texto latino o código alfanumérico real (ej. B0120) junto con ruido no-latino incrustado (ej. Devanagari), limpiar el prefijo no-latino
          if (/[\p{Script=Latin}0-9]{2,}/u.test(openUserText) && FORBIDDEN_BRIDGE_FOREIGN_SCRIPT_RE.test(openUserText)) {
            openUserText = openUserText
              .replace(/[\p{Script=Devanagari}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Thai}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Tamil}\p{Script=Telugu}]+/gu, " ")
              .replace(/\s+/g, " ")
          }
          const trimmedIn = openUserText.replace(/\s+/g, " ").trim()
          if (/[\p{Script=Latin}0-9]/u.test(trimmedIn)) {
            hasAnyCallerActivity = true
            lastInboundSpeechActiveAtMs = Date.now()
            clearSilenceWatchdogs()
            cancelPendingHangupOnLiveCallerSpeech(trimmedIn)
            suppressNoiseReplyTurn = false
            // P1.4: Corte < 4s de robocalls / bots de Google Business Listing en streaming de inputTranscription
            if (!isSpamRobocallCall && isBridgeSpamRobocallTranscript(trimmedIn)) {
              isSpamRobocallCall = true
              latestIntent = "spam"
              pendingEndCall = true
              suppressNoiseReplyTurn = true
              outResampler.reset()
              if (streamSid && twilioWs.readyState === WebSocket.OPEN) {
                twilioWs.send(JSON.stringify({ event: "clear", streamSid }))
              }
              setTimeout(() => {
                void hangupTwilioCallCleanly()
              }, 200)
            }
          } else if (isBridgeNonLatinRoadNoise(trimmedIn, hasLatinCallerTurn)) {
            suppressNoiseReplyTurn = true
          }
        }

        if (sc.outputTranscription?.text) {
          const outChunk = String(sc.outputTranscription.text || "")
          const pendingIn = openUserText.replace(/\s+/g, " ").trim()
          if (pendingIn && isBridgeNonLatinRoadNoise(pendingIn, hasLatinCallerTurn)) {
            suppressNoiseReplyTurn = true
            openUserText = ""
            openUserStartedAtIso = ""
          }
          const pendingHasGenuineNonLatin =
            !hasLatinCallerTurn &&
            Boolean(pendingIn) &&
            FORBIDDEN_BRIDGE_FOREIGN_SCRIPT_RE.test(pendingIn) &&
            BRIDGE_MEANINGFUL_NON_LATIN_SPEECH_RE.test(pendingIn)
          if (
            hasDisallowedBridgeCodeOrToolLeak(outChunk) ||
            hasDisallowedBridgeCodeOrToolLeak(openAssistantText + outChunk) ||
            (!hasGenuineNonLatinCallerTurn && !pendingHasGenuineNonLatin && hasDisallowedBridgeForeignScript(outChunk))
          ) {
            suppressForeignOutputTurn = true
            openAssistantText = ""
            openAssistantStartedAtIso = ""
            outResampler.reset()
            outboundAudioDrainUntilMs = 0
            if (streamSid && twilioWs.readyState === WebSocket.OPEN) {
              twilioWs.send(JSON.stringify({ event: "clear", streamSid }))
            }
          }
          if (suppressNoiseReplyTurn || suppressForeignOutputTurn) {
            openAssistantText = ""
            openAssistantStartedAtIso = ""
          } else {
            if (openUserText.trim()) flushOpenUserTurn()
            if (!openAssistantStartedAtIso) openAssistantStartedAtIso = new Date().toISOString()
            const sanitizedOutChunk = outChunk
              .replace(/<\/?speech[^>]*>/gi, "")
              .replace(/\{\s*pause\s*\}/gi, " ")
              .replace(/<\/?\s*(?:function|call|tool_call|tool_code|invoke)(?:\s*:\s*[a-z0-9_]+)?\s*\{[^}]*\}>?/gi, " ")
              .replace(/<\/?\s*(?:function|call|tool_call|tool_code|invoke)(?:\s*:\s*[a-z0-9_]+)?\s*\{[^}\n.]*\.?/gi, " ")
              .replace(/<[^>]{1,60}>/g, "")
              .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]+/gu, "")
            openAssistantText = appendBridgeAssistantChunk(openAssistantText, sanitizedOutChunk)
            lastAssistantOutputFrameAtMs = Date.now()
          }
        }

        const parts = sc.modelTurn?.parts
        if (Array.isArray(parts)) {
          const pendingIn = openUserText.replace(/\s+/g, " ").trim()
          if (pendingIn && isBridgeNonLatinRoadNoise(pendingIn, hasLatinCallerTurn)) {
            suppressNoiseReplyTurn = true
            openUserText = ""
            openUserStartedAtIso = ""
          }
          if (suppressNoiseReplyTurn || suppressForeignOutputTurn) {
            outResampler.reset()
          } else {
            for (const p of parts) {
              const b64 = p?.inlineData?.data
              const mime = String(p?.inlineData?.mimeType || "").toLowerCase()
              if (b64 && (!mime || mime.startsWith("audio/pcm"))) {
                lastAssistantOutputFrameAtMs = Date.now()
                const pcm24k = base64ToUint8(b64)
                const mulaw = outResampler.process(pcm24k)
                sendMulawToTwilio(mulaw)
              }
            }
          }
        }

        if (sc.turnComplete === true) {
          if (suppressNoiseReplyTurn || suppressForeignOutputTurn) {
            const wasForeignOut = suppressForeignOutputTurn
            if (wasForeignOut && openUserText.trim() && /[\p{Script=Latin}0-9]/u.test(openUserText)) {
              flushOpenUserTurn()
            }
            suppressNoiseReplyTurn = false
            suppressForeignOutputTurn = false
            outResampler.reset()
            openUserText = ""
            openUserStartedAtIso = ""
            openAssistantText = ""
            openAssistantStartedAtIso = ""
            if (wasForeignOut && foreignOutputRecoveryCount < 3 && gws.readyState === WebSocket.OPEN) {
              foreignOutputRecoveryCount++
              try {
                gws.send(
                  JSON.stringify({
                    clientContent: {
                      turns: [
                        {
                          role: "user",
                          parts: [
                            {
                              text:
                                activeLang === "en"
                                  ? "[SYSTEM RECOVERY: Disallowed non-Latin script blocked. Continue ONLY in natural American English (or Spanish if caller speaks Spanish). Briefly ask how you can help.]"
                                  : "[SYSTEM RECOVERY: Escritura extranjera bloqueada. Responde ÚNICAMENTE en español cálido (o inglés si habla inglés). Continúa amablemente preguntando en qué le ayudas.]"
                            }
                          ]
                        }
                      ],
                      turnComplete: true
                    }
                  })
                )
              } catch {}
            }
            return
          }
          const tail = outResampler.flush()
          if (tail.length > 0) sendMulawToTwilio(tail)

          const lastSpoken = sanitizeBridgeAssistantTranscriptText(openAssistantText)
          flushOpenUserTurn()
          flushOpenAssistantTurn()

          const turnCtx = getTurnContextBeforeFarewell()
          const looksLikeCleanFarewell =
            !lastSpoken.includes("?") &&
            /\b(que tengas un excelente d[ií]a|have a wonderful day|gracias por llamar a tacos gavilan|thank you for calling tacos gavilan)\b/i.test(
              lastSpoken
            ) &&
            shouldAllowEndCall(turnCtx.lastUserText, turnCtx.prevAssistantText)

          // P0.1 Capa 1: Auto-Rescate Determinista en Vivo en turnComplete
          const spokeUnbackedCallbackPromise =
            !hadCallback &&
            !hadDeliveryArmor &&
            !callbackToolCalledInTurn &&
            !latestDeliveryNoteSummary &&
            isUnbackedAlertPromiseTurn(lastSpoken)
          callbackToolCalledInTurn = false

          if (spokeUnbackedCallbackPromise) {
            const snapshotEntries = [...transcript]
            rescueChain = rescueChain
              .then(async () => {
                const rescuedLive = await performDeterministicCallbackRescue("[AUTO-RESCATE EN VIVO]", snapshotEntries, lastSpoken)
                if (
                  !rescuedLive &&
                  !pendingEndCall &&
                  !looksLikeCleanFarewell &&
                  falsePromiseRecoverySentCount < 1 &&
                  !closed &&
                  gws.readyState === WebSocket.OPEN
                ) {
                  falsePromiseRecoverySentCount++
                  try {
                    gws.send(
                      JSON.stringify({
                        clientContent: {
                          turns: [
                            {
                              role: "user",
                              parts: [
                                {
                                  text: "[SYSTEM GUARD — MISSING CALLBACK PHONE]: Ask the caller for their 10-digit callback phone number right now and immediately invoke create_manager_callback with reason_summary in Spanish."
                                }
                              ]
                            }
                          ],
                          turnComplete: true
                        }
                      })
                    )
                  } catch {}
                }
              })
              .catch(() => undefined)
          }

          const markName = `turn_${++turnCounter}`
          if (streamSid && twilioWs.readyState === WebSocket.OPEN) {
            twilioWs.send(JSON.stringify({ event: "mark", streamSid, mark: { name: markName } }))
          }

          if (pendingEndCall || looksLikeCleanFarewell) {
            if (postTurnInactivityTimer) {
              clearTimeout(postTurnInactivityTimer)
              postTurnInactivityTimer = null
            }
            awaitingHangupMark = markName
            const drainWaitMs = Math.max(8500, Math.max(0, outboundAudioDrainUntilMs - Date.now()) + 3000)
            if (hangupTimer) clearTimeout(hangupTimer)
            hangupTimer = setTimeout(() => {
              void hangupTwilioCallCleanly()
            }, drainWaitMs)
            // v38 P0-5: NO cerrar gws antes de que termine el drain PSTN; así si el cliente interrumpe ("customer service" / "wait"),
            // cancelPendingHangupOnLiveCallerSpeech desarma hangupTimer y Gemini sigue vivo. hangupTwilioCallCleanly() cierra gws al colgar.
          } else {
            // P1.4: Watchdog de inactividad post-turno (45s tras terminar de hablar Kore sin actividad del cliente)
            if (postTurnInactivityTimer) clearTimeout(postTurnInactivityTimer)
            const drainRemaining = Math.max(0, outboundAudioDrainUntilMs - Date.now())
            postTurnInactivityTimer = setTimeout(() => {
              postTurnInactivityTimer = null
              if (!closed && !pendingEndCall) {
                void hangupTwilioCallCleanly()
              }
            }, 45_000 + drainRemaining)

            if (
              Date.now() - workerStartedAtMs >= WORKER_CPU_REFRESH_AFTER_MS &&
              !awaitingRefreshMark &&
              !isRefreshingWorker
            ) {
              awaitingRefreshMark = markName
              void persistCallSnapshot(false)
              if (refreshTimer) clearTimeout(refreshTimer)
              refreshTimer = setTimeout(() => {
                void refreshWorkerCleanly()
              }, 4500)
            } else {
              void persistCallSnapshot(false)
            }
          }
        }
      }

      const fCalls = msg?.toolCall?.functionCalls
      if (Array.isArray(fCalls) && fCalls.length > 0 && bridgeData) {
        clearSilenceWatchdogs()
        const isSingleEndCallTool = fCalls.length === 1 && String(fCalls[0]?.name || "") === "end_call"
        const hadAssistantActivityBeforeTool =
          sanitizeBridgeAssistantTranscriptText(openAssistantText).length > 0 ||
          Date.now() - lastAssistantOutputFrameAtMs < 240
        flushOpenUserTurn()
        if (!isSingleEndCallTool) {
          flushOpenAssistantTurn()
        }
        const dataRef = bridgeData
        toolChain = toolChain.then(async () => {
          const functionResponses: any[] = []
          const userTurnsOnly = transcript.filter((t) => t.role === "user")
          const recentUser = userTurnsOnly
            .slice(-4)
            .map((t) => t.text)
            .join(" | ")
          const allUser = userTurnsOnly.map((t) => t.text).join(" | ")
          const toolTurnCtx = getTurnContextBeforeFarewell()

          for (const fc of fCalls) {
            const tName = String(fc?.name || "")
            const tArgs = fc?.args && typeof fc.args === "object" ? fc.args : {}
            const isIdempotentTool =
              tName === "create_manager_callback" ||
              tName === "send_delivery_armor_order_note" ||
              tName === "request_toast_pickup_time_change" ||
              tName === "coordinate_wrong_store_order" ||
              tName === "send_fiesta_platter_prep_alert" ||
              tName === "validate_order_ticket" ||
              tName === "flag_unanswered_question"
            const idempKey = isIdempotentTool && callSid ? buildBridgeToolIdempotencyKey(callSid, tName, tArgs) : ""
            const idempHit = idempKey ? bridgeToolIdempotencyCache.get(idempKey) : undefined
            const isDeduped = Boolean(idempHit && Date.now() - idempHit.at <= 4000)

            const execRes = isDeduped && idempHit
              ? {
                  ...idempHit.result,
                  response: { ...idempHit.result.response, alreadySent: true, deduplicatedWithin4s: true }
                }
              : await executeBridgeTool({
                  toolName: tName,
                  toolArgs: tArgs,
                  callSid,
                  store: dataRef.store,
                  stores: dataRef.stores,
                  config: dataRef.config,
                  specialHours: dataRef.specialHours,
                  menuItems: dataRef.menuItems,
                  kbEntries: dataRef.kbEntries,
                  lang: activeLang,
                  callerNumber,
                  sessionCallerName: callerName,
                  recentUserText: recentUser,
                  allUserText: allUser,
                  lastUserText: toolTurnCtx.lastUserText,
                  prevAssistantText: toolTurnCtx.prevAssistantText,
                  transcriptEntries: transcript,
                  abusiveTrollTermination: abusiveTrollTurnCount >= 2
                })
            if (!isDeduped && idempKey) {
              if (bridgeToolIdempotencyCache.size > 400) {
                const nowClean = Date.now()
                for (const [k, v] of bridgeToolIdempotencyCache.entries()) {
                  if (nowClean - v.at > 10_000) bridgeToolIdempotencyCache.delete(k)
                }
                if (bridgeToolIdempotencyCache.size > 400) bridgeToolIdempotencyCache.clear()
              }
              bridgeToolIdempotencyCache.set(idempKey, { at: Date.now(), result: execRes })
            }
            if (execRes.hadCallback) {
              hadCallback = true
              callbackToolCalledInTurn = true
              hadRejectedCallbackAttempt = false
              if (execRes.response?.updatedExisting && execRes.response?.callbackId) {
                mergedCallbackId = String(execRes.response.callbackId)
              } else if (execRes.response?.mergedCallbackId) {
                mergedCallbackId = String(execRes.response.mergedCallbackId)
              }
              if (execRes.callbackMeta) {
                if (execRes.callbackMeta.id) latestCallbackId = execRes.callbackMeta.id
                latestCallbackSummary = execRes.callbackMeta.summary
                latestCallbackCallerName = execRes.callbackMeta.callerName
                latestCallbackTicket = execRes.callbackMeta.ticket
                latestIntent = execRes.callbackMeta.category
              }
            } else if (tName === "create_manager_callback" && execRes.response?.routedToDeliveryArmorOnly) {
              hadDeliveryArmor = true
              callbackToolCalledInTurn = true
              hadRejectedCallbackAttempt = false
              const platLbl = String(execRes.response?.matchedOrder?.platform || "Delivery")
              const refLbl = String(execRes.response?.matchedOrder?.shortOrderKey || tArgs?.caller_name || "")
              const noteTxt = String(execRes.response?.note?.noteSummaryEs || tArgs?.reason_summary || "").trim()
              latestDeliveryNoteSummary = `Delivery Armor (${platLbl} ${refLbl}): ${noteTxt || "Nota enviada a empaque"}`.slice(0, 320)
              latestIntent = "condiments_note"
            } else if (
              tName === "create_manager_callback" &&
              !execRes.response?.resolvedAutomatically &&
              !execRes.response?.handledByDeliveryPlatform &&
              !execRes.response?.missingDeliverySpecificNeed
            ) {
              hadRejectedCallbackAttempt = true
              lastRejectedCallbackArgs = tArgs
            }
            // v43: No marcar hadRejectedCallbackAttempt en Delivery Armor AMBIGUOUS; turnComplete rescata solo si Kore prometió envío sin respaldo.

            if (execRes.shouldEndCall) {
              pendingEndCall = true
              if (tName === "end_call") cleanEndCallCompleted = true
            }

            const isDeliveryOrKitchenAlertOk =
              Boolean(execRes.response?.ok) &&
              (tName === "send_delivery_armor_order_note" ||
                tName === "request_toast_pickup_time_change" ||
                tName === "coordinate_wrong_store_order" ||
                tName === "send_fiesta_platter_prep_alert")
            if (isDeliveryOrKitchenAlertOk) {
              hadDeliveryArmor = true
              callbackToolCalledInTurn = true
              hadRejectedCallbackAttempt = false
            }
            if (tName === "send_delivery_armor_order_note" && execRes.response?.ok) {
              const platLbl = String(execRes.response?.matchedOrder?.platform || tArgs?.platform || "Delivery")
              const refLbl = String(execRes.response?.matchedOrder?.shortOrderKey || tArgs?.order_code || tArgs?.customer_name || "")
              const noteTxt = String(execRes.response?.note?.noteSummaryEs || tArgs?.note_summary_es || "").trim()
              latestDeliveryNoteSummary = `Delivery Armor (${platLbl} ${refLbl}): ${noteTxt || "Nota enviada a empaque"}`.slice(0, 320)
              latestIntent = Array.isArray(tArgs?.item_modifications) && tArgs.item_modifications.length > 0 ? "delivery_issue" : "condiments_note"
              if (tArgs?.customer_name && !latestCallbackCallerName) {
                latestCallbackCallerName = String(tArgs.customer_name).trim()
              }
            }

            if (!isSingleEndCallTool) {
              transcript.push({
                role: "tool",
                toolName: tName,
                text: JSON.stringify(execRes.response),
                timestamp: new Date().toISOString()
              })
            }

            functionResponses.push({
              id: fc.id,
              name: tName,
              response: execRes.response
            })
          }

          if (
            isSingleEndCallTool &&
            pendingEndCall &&
            !closed &&
            twilioWs.readyState === WebSocket.OPEN
          ) {
            // P1.2: Ventana de asentamiento de 260 ms (180 ms de quietud tras último frame de audio/transcripción, máx 320 ms)
            if (hadAssistantActivityBeforeTool || openAssistantText.trim().length > 0) {
              const settleStartedAt = Date.now()
              while (!closed && Date.now() - settleStartedAt < 320) {
                const elapsed = Date.now() - settleStartedAt
                const quietMs = Date.now() - lastAssistantOutputFrameAtMs
                if (elapsed >= 260 && quietMs >= 180) break
                if (quietMs >= 200 && elapsed >= 180) break
                await new Promise((r) => setTimeout(r, 35))
              }
            }
            flushOpenAssistantTurn()
            transcript.push({
              role: "tool",
              toolName: "end_call",
              text: JSON.stringify(functionResponses[0]?.response || { ok: true, endingCall: true }),
              timestamp: new Date().toISOString()
            })

            let lastUserIdx = -1
            for (let i = transcript.length - 1; i >= 0; i--) {
              if (transcript[i].role === "user") {
                lastUserIdx = i
                break
              }
            }
            const settledAssistantText = transcript
              .slice(lastUserIdx + 1)
              .filter((e) => e.role === "assistant")
              .map((e) => sanitizeBridgeAssistantTranscriptText(String(e.text || "")))
              .filter(Boolean)
              .join(" ")
              .trim()
            const settledIsCompleteFarewell = isBridgeCompleteFarewellSentence(settledAssistantText)

            const armHangupAndCloseGemini = (closeReason: string) => {
              const tail = outResampler.flush()
              if (tail.length > 0) sendMulawToTwilio(tail)
              const markName = `turn_${++turnCounter}`
              if (streamSid && twilioWs.readyState === WebSocket.OPEN) {
                twilioWs.send(JSON.stringify({ event: "mark", streamSid, mark: { name: markName } }))
              }
              awaitingHangupMark = markName
              const drainWaitMs = Math.max(8500, Math.max(0, outboundAudioDrainUntilMs - Date.now()) + 3000)
              if (hangupTimer) clearTimeout(hangupTimer)
              hangupTimer = setTimeout(() => {
                void hangupTwilioCallCleanly()
              }, drainWaitMs)
              geminiClosingForHangup = true
              try {
                if (gws.readyState === WebSocket.OPEN) gws.close(1000, closeReason)
              } catch {}
            }

            if (settledIsCompleteFarewell) {
              // Oración de despedida ya completa -> NO enviar toolResponse a Gemini para evitar "día! día!" / "a great day. a great day."
              armHangupAndCloseGemini("end_call_settled_complete")
              return
            }

            if (settledAssistantText.length > 0) {
              if (functionResponses[0]?.response && typeof functionResponses[0].response === "object") {
                functionResponses[0].response = {
                  ...functionResponses[0].response,
                  already_speaking_farewell: true,
                  instruction:
                    activeLang === "en"
                      ? `You already started saying "${settledAssistantText}". Finish ONLY the remaining words of that goodbye smoothly (ending with Tacos Gavilan and a warm wish) and STOP immediately — do NOT repeat from the beginning or start a second goodbye.`
                      : `Ya empezaste a decir "${settledAssistantText}". Completa ÚNICAMENTE las palabras que faltan de esa despedida con naturalidad (cerrando con Tacos Gavilan y un buen deseo) y DETENTE de inmediato — NO repitas desde el inicio ni empieces otra despedida.`
                }
              }
              if (hangupTimer) clearTimeout(hangupTimer)
              hangupTimer = setTimeout(() => {
                void hangupTwilioCallCleanly()
              }, 10500)
              if (!closed && gws.readyState === WebSocket.OPEN) {
                gws.send(JSON.stringify({ toolResponse: { functionResponses } }))
              }
              return
            }

            const farewellText = activeLang === "en" ? BRIDGE_CACHED_FAREWELL_EN : BRIDGE_CACHED_FAREWELL_ES
            const cachedFarewellClip = secretsCache
              ? await fetchMulawPromptClip(
                  secretsCache.publicAppBaseUrl,
                  secretsCache.ttsSigningSecret,
                  farewellText,
                  activeLang
                )
              : null

            if (cachedFarewellClip && cachedFarewellClip.length > 0 && !closed && twilioWs.readyState === WebSocket.OPEN) {
              sendMulawToTwilio(cachedFarewellClip)
              transcript.push({
                role: "assistant",
                text: farewellText,
                timestamp: new Date().toISOString()
              })
              armHangupAndCloseGemini("end_call_cached_clip")
              return
            }
          }

          if (isSingleEndCallTool) {
            flushOpenAssistantTurn()
            transcript.push({
              role: "tool",
              toolName: "end_call",
              text: JSON.stringify(functionResponses[0]?.response || { ok: false }),
              timestamp: new Date().toISOString()
            })
          }
          if (!closed && gws.readyState === WebSocket.OPEN) {
            gws.send(JSON.stringify({ toolResponse: { functionResponses } }))
          }
        })
      }
  }

  const attachGeminiHandlers = (gws: WebSocket) => {
    gws.onmessage = (ev) => {
      if (closed) return
      if (typeof ev.data === "string") {
        handleGeminiServerRaw(gws, ev.data)
      } else if (ev.data instanceof ArrayBuffer) {
        handleGeminiServerRaw(gws, SHARED_UTF8_DECODER.decode(ev.data))
      } else if (ev.data instanceof Blob) {
        void ev.data.arrayBuffer().then((buf) => {
          if (!closed) handleGeminiServerRaw(gws, SHARED_UTF8_DECODER.decode(buf))
        })
      }
    }

    gws.onerror = (ev) => {
      console.error("[phone-live-bridge] post-handshake gws.onerror:", (ev as ErrorEvent)?.message || "unknown_ws_error")
    }

    gws.onclose = () => {
      if (geminiClosingForHangup) return
      if (!closed) {
        const shouldReconnectViaResume = !pendingEndCall && !isRefreshingWorker && twilioWs.readyState === WebSocket.OPEN
        closed = true
        clearAllSessionTimers()
        void persistCallSnapshot(!shouldReconnectViaResume).finally(() => {
          try {
            if (twilioWs.readyState === WebSocket.OPEN) {
              twilioWs.close(1000, shouldReconnectViaResume ? "upstream_reconnect" : "upstream_closed")
            }
          } catch {}
          resolveSessionDone()
        })
      }
    }
  }

  const flushSpeechBatchToGemini = () => {
    if (speechBatchPos === 0) return
    const b64 = uint8ToBase64(speechBatchBuf, speechBatchPos)
    speechBatchPos = 0
    if (geminiReady && geminiWs && geminiWs.readyState === WebSocket.OPEN) {
      geminiWs.send(`{"realtimeInput":{"audio":{"data":"${b64}","mimeType":"audio/pcm;rate=16000"}}}`)
    } else {
      if (preReadyPcmQueue.length >= 12) preReadyPcmQueue.shift()
      preReadyPcmQueue.push(b64)
    }
  }

  const processInboundMulawView = (mulawView: Uint8Array) => {
    if (mulawView.length === 0) return
    const inPlaybackWindow = Date.now() < outboundAudioDrainUntilMs + 180
    const res = inResampler.processInto(mulawView, { inPlaybackWindow }, speechBatchBuf, speechBatchPos)

    if (res.speechActive && res.writtenBytes > 0) {
      lastInboundSpeechActiveAtMs = Date.now()
      if (postTurnInactivityTimer) {
        clearTimeout(postTurnInactivityTimer)
        postTurnInactivityTimer = null
      }
      silenceFramesTotal = 0
      postSpeechSilenceRemaining = 14 // 1,400 ms post-voz enviando cada 100 ms acorde a silenceDurationMs: 1050
      if (res.pcmBytes.buffer === speechBatchBuf.buffer) {
        speechBatchPos += res.writtenBytes
        if (speechBatchPos >= 3200) {
          flushSpeechBatchToGemini()
        }
      } else {
        flushSpeechBatchToGemini()
        const b64 = uint8ToBase64(res.pcmBytes, res.writtenBytes)
        if (geminiReady && geminiWs && geminiWs.readyState === WebSocket.OPEN) {
          geminiWs.send(`{"realtimeInput":{"audio":{"data":"${b64}","mimeType":"audio/pcm;rate=16000"}}}`)
        } else {
          if (preReadyPcmQueue.length >= 12) preReadyPcmQueue.shift()
          preReadyPcmQueue.push(b64)
        }
      }
      return
    }

    // Al terminar ráfaga de habla, vaciar de inmediato para cero latencia de cierre de turno
    if (speechBatchPos > 0) {
      flushSpeechBatchToGemini()
    }

    if (geminiReady && geminiWs && geminiWs.readyState === WebSocket.OPEN) {
      silenceFramesTotal++
      if (postSpeechSilenceRemaining > 0) {
        if (silenceFramesTotal >= 5) {
          silenceFramesTotal = 0
          postSpeechSilenceRemaining--
          geminiWs.send(SILENCE_100MS_PCM16_GEMINI_JSON)
        }
      } else if (silenceFramesTotal >= 40) {
        silenceFramesTotal = 0
        geminiWs.send(SILENCE_100MS_PCM16_GEMINI_JSON)
      }
    }
  }

  const handleControlTwilioEvent = async (msg: any) => {
    if (closed) return

    if (msg.event === "start") {
      streamSid = String(msg.start?.streamSid || msg.streamSid || "")
      const cp = msg.start?.customParameters || {}
      callSid = String(cp.callSid || msg.start?.callSid || "").trim()
      storeId = Number(cp.storeId) || 6
      activeLang = cp.lang === "en" ? "en" : "es"
      callerNumber = String(cp.callerNumber || "").trim()
      callerName = String(cp.callerName || "").trim()
      callerNameSource = String(cp.callerNameSource || "").trim()
      isResumeSession = cp.resume === "1"
      strictEnglishLock = activeLang === "en"
      const ts = Number(cp.ts || 0)
      const sig = String(cp.sig || "").trim()
      workerStartedAtMs = Date.now()
      startedAtMs = workerStartedAtMs

      try {
        secretsCache = await loadSecrets()
        const expectedSig = await hmacSha256Hex(
          secretsCache.twilioAuthToken,
          `${callSid}|${storeId}|${activeLang}|${ts}`
        )
        const freshEnough = Math.abs(Date.now() - ts) <= 15 * 60 * 1000
        if (!freshEnough || !constantTimeEqual(expectedSig, sig)) {
          closed = true
          clearAllSessionTimers()
          twilioWs.close(1008, "Invalid stream signature")
          resolveSessionDone()
          return
        }
        authenticated = true
        if (wsAuthTimer) {
          clearTimeout(wsAuthTimer)
          wsAuthTimer = null
        }

        let resumedTurnsSeed: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> | null = null
        if (isResumeSession && callSid) {
          // v25 CRITICAL FIX: phone_calls utiliza started_at (NO created_at). Reintentar 1× si vino vacío por latencia.
          const resumeQuery = `phone_calls?call_sid=eq.${encodeURIComponent(callSid)}&select=id,status,language,caller_name,caller_name_source,primary_intent,transcript,started_at&limit=1`
          let prevRows = await pgSelect(resumeQuery)
          if (prevRows.length === 0) {
            await new Promise((r) => setTimeout(r, 180))
            prevRows = await pgSelect(resumeQuery)
          }
          const prev = prevRows[0]
          if (prev) {
            hasAnyCallerActivity = true
            if (prev.language === "en" || prev.language === "es") {
              activeLang = prev.language
              strictEnglishLock = activeLang === "en"
            }
            if (!callerName && prev.caller_name) {
              callerName = String(prev.caller_name)
              callerNameSource = String(prev.caller_name_source || callerNameSource)
            }
            if (prev.primary_intent) latestIntent = String(prev.primary_intent)
            if (prev.started_at) {
              const origMs = Date.parse(String(prev.started_at))
              if (Number.isFinite(origMs) && origMs > 0) startedAtMs = origMs
            }
            if (Array.isArray(prev.transcript) && prev.transcript.length > 0) {
              for (const entry of prev.transcript) {
                if (entry && (entry.role === "user" || entry.role === "assistant" || entry.role === "tool") && typeof entry.text === "string") {
                  transcript.push({
                    role: entry.role,
                    text: entry.text,
                    timestamp: String(entry.timestamp || new Date().toISOString()),
                    ...(entry.toolName ? { toolName: String(entry.toolName) } : {})
                  })
                  if (entry.role === "user" && /[\p{Script=Latin}]{2,}/u.test(entry.text)) {
                    hasLatinCallerTurn = true
                  }
                }
              }
            }
            if (prev.id) {
              const cbRows = await pgSelect(
                `phone_callback_requests?call_id=eq.${prev.id}&status=eq.pending&select=id,caller_name,reason_summary,ticket_or_order_number,reason_category&limit=1`
              )
              if (cbRows[0]) {
                hadCallback = true
                latestCallbackId = String(cbRows[0].id || "")
                latestCallbackSummary = String(cbRows[0].reason_summary || "")
                latestCallbackCallerName = String(cbRows[0].caller_name || "")
                latestCallbackTicket = cbRows[0].ticket_or_order_number ? String(cbRows[0].ticket_or_order_number) : null
                if (cbRows[0].reason_category) latestIntent = String(cbRows[0].reason_category)
              }
            }
          }
        }

        // Si el WS abrió sin callerName (ej. Lookup v2 terminó durante el aviso CIPA o vino de /api/phone/incoming), resolver en ~12ms desde RPC/caché
        if (!callerName && callerNumber) {
          const wsIdentity = await resolveBridgeCallerIdentity({
            phone: callerNumber,
            rawTwilioCallerName: "",
            secrets: secretsCache,
            allowTwilioLookup: false
          }).catch(() => null)
          if (wsIdentity?.displayName) {
            callerName = wsIdentity.displayName
            callerNameSource = wsIdentity.source || "twilio_cnam"
          }
        }

        bridgeData = await getPrewarmedOrBuildBridgeData(storeId, activeLang, callerNumber, callerName, callerNameSource)
        if (!isResumeSession || transcript.length === 0) {
          transcript.push({
            role: "assistant",
            text: bridgeData.greetings.fullGreeting,
            timestamp: new Date().toISOString()
          })
        } else {
          const dialogTurns = transcript.filter(
            (e) => (e.role === "user" || e.role === "assistant") && String(e.text || "").trim().length > 0
          ).slice(-18)
          const resumePt = getPacificNow()
          const resumeNext7 = buildBridgeEffectiveNext7Days(bridgeData.store, bridgeData.specialHours, resumePt)
          const resumeSched = evaluateStoreSchedule(bridgeData.store, bridgeData.specialHours, resumePt)
          const resumeActiveClose = buildBridgeActiveClosingLabel(bridgeData.store, resumeSched, resumeNext7)
          const stateFacts: string[] = [
            `LIVE CALIFORNIA CLOCK (IGNORE UTC): ${formatBridgeHumanDate(resumePt.dateStr, activeLang)}, ${fmt12h(`${resumePt.hour}:${resumePt.minute}`)} PT | TODAY=${resumePt.dateStr} | BUSINESS_DATE=${resumePt.businessDate} | ACTIVE_STATUS=${activeLang === "en" ? resumeActiveClose.en : resumeActiveClose.es}`
          ]
          if (latestCallbackCallerName && !isJunkCnamName(latestCallbackCallerName)) {
            stateFacts.push(`CONFIRMED CALLER NAME: "${latestCallbackCallerName}" (DO NOT ask for their name again!)`)
          }
          if (hadCallback) {
            stateFacts.push(
              `MANAGER CALLBACK ALREADY SAVED: id=${latestCallbackId || "active"}, summary="${latestCallbackSummary || "registered"}"${latestCallbackTicket ? `, ticket=${latestCallbackTicket}` : ""} (DO NOT re-ask fields already given; only call create_manager_callback again if the caller adds new details.)`
            )
          }
          if (latestDeliveryNoteSummary) {
            stateFacts.push(`DELIVERY NOTE ALREADY SENT: "${latestDeliveryNoteSummary}"`)
          }
          const resumeBanner =
            activeLang === "en"
              ? `[SEAMLESS AUDIO CHANNEL REFRESH — DO NOT RE-GREET. Continue warmly in English (adapting naturally if the caller speaks a full Spanish sentence). STATE SNAPSHOT: ${stateFacts.join(" | ")}. Continue naturally from the conversation below and listen to the caller.]`
              : `[RECONEXIÓN TRANSPARENTE DE AUDIO — NO VUELVAS A SALUDAR. Mantén el idioma activo con adaptación bilingüe natural. ESTADO ACTIVO DE LA LLAMADA: ${stateFacts.join(" | ")}. Continúa exactamente donde quedó la conversación escuchando al cliente.]`
          resumedTurnsSeed = [{ role: "user", parts: [{ text: resumeBanner }] }]
          for (const d of dialogTurns) {
            const r: "user" | "model" = d.role === "assistant" ? "model" : "user"
            const last = resumedTurnsSeed[resumedTurnsSeed.length - 1]
            if (last && last.role === r) {
              last.parts[0].text += ` | ${d.text}`
            } else {
              resumedTurnsSeed.push({ role: r, parts: [{ text: d.text }] })
            }
          }
        }

        const setupPayload = {
          model: GEMINI_LIVE_MODEL,
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } }
            },
            thinkingConfig: { thinkingLevel: "MINIMAL" }
          },
          realtimeInputConfig: {
            automaticActivityDetection: {
              startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
              endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
              prefixPaddingMs: 120,
              silenceDurationMs: 1050
            }
          },
          systemInstruction: { parts: [{ text: bridgeData.systemText }] },
          tools: [{ functionDeclarations: LIVE_TOOL_DECLARATIONS }],
          inputAudioTranscription: {},
          outputAudioTranscription: {}
        }

        // En llamada nueva: enviar "¿En qué te ayudo hoy?" al instante. En relevo resume=1: silencio total sin re-saludar.
        const promptPromise = isResumeSession
          ? Promise.resolve(null)
          : fetchMulawPromptClip(
              secretsCache.publicAppBaseUrl,
              secretsCache.ttsSigningSecret,
              bridgeData.greetings.questionOnly,
              activeLang
            ).then((clip) => {
              if (!closed && clip && clip.length > 0 && turnCounter === 0) {
                sendMulawToTwilio(clip)
              }
              return clip
            })

        const connectedGws = await connectGeminiLiveWithHedge(secretsCache.geminiKeys, setupPayload).catch(async (primaryErr) => {
          console.warn("[phone-live-bridge] gemini-4-live handshake failed, falling back to gemini-3.8-live:", String(primaryErr))
          const fallbackPayload = {
            ...setupPayload,
            model: GEMINI_LIVE_FALLBACK_MODEL,
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: setupPayload.generationConfig.speechConfig
            }
          }
          return await connectGeminiLiveWithHedge(secretsCache.geminiKeys, fallbackPayload)
        })
        await promptPromise.catch(() => null)

        if (closed) {
          try {
            connectedGws.close()
          } catch {}
          return
        }

        geminiWs = connectedGws
        attachGeminiHandlers(connectedGws)

        // Sembrar historial previo (en resume=1) o saludo ya dicho (en inicio) para continuidad exacta
        const initPt = getPacificNow()
        const initNext7 = buildBridgeEffectiveNext7Days(bridgeData.store, bridgeData.specialHours, initPt)
        const initActiveClose = buildBridgeActiveClosingLabel(bridgeData.store, bridgeData.schedEval, initNext7)
        const initConnectBanner = `[TELEPHONE LINE CONNECTED | LIVE CALIFORNIA CLOCK (IGNORE UTC): ${formatBridgeHumanDate(initPt.dateStr, activeLang)}, ${fmt12h(`${initPt.hour}:${initPt.minute}`)} PT | TODAY=${initPt.dateStr} | BUSINESS_DATE=${initPt.businessDate} | ${activeLang === "en" ? initActiveClose.en : initActiveClose.es}]`
        connectedGws.send(
          JSON.stringify({
            clientContent: {
              turns: resumedTurnsSeed || [
                { role: "user", parts: [{ text: initConnectBanner }] },
                { role: "model", parts: [{ text: bridgeData.greetings.fullGreeting }] }
              ],
              turnComplete: false
            }
          })
        )

        geminiReady = true
        for (const queuedB64 of preReadyPcmQueue) {
          connectedGws.send(
            JSON.stringify({
              realtimeInput: { audio: { data: queuedB64, mimeType: "audio/pcm;rate=16000" } }
            })
          )
        }
        preReadyPcmQueue.length = 0
        // P1.4: Tope máximo de duración total de llamada (8 minutos = 480,000 ms respetando startedAtMs original en resume=1)
        if (!maxCallDurationTimer) {
          const remainingMaxMs = Math.max(5_000, 8 * 60 * 1000 - (Date.now() - startedAtMs))
          maxCallDurationTimer = setTimeout(() => {
            maxCallDurationTimer = null
            if (!closed) {
              void hangupTwilioCallCleanly()
            }
          }, remainingMaxMs)
        }
        // v25 Watchdog de silencio inicial (para llamadas con audio muerto de 35-65s sin turnos):
        if (!isResumeSession && !hasAnyCallerActivity && !initialSilenceTimer) {
          initialSilenceTimer = setTimeout(() => {
            if (
              closed ||
              hasAnyCallerActivity ||
              initialSilencePrompted ||
              openUserText.trim().length > 0 ||
              (lastInboundSpeechActiveAtMs > 0 && Date.now() - lastInboundSpeechActiveAtMs < 6000)
            ) {
              return
            }
            initialSilencePrompted = true
            if (geminiReady && geminiWs && geminiWs.readyState === WebSocket.OPEN) {
              try {
                geminiWs.send(
                  JSON.stringify({
                    clientContent: {
                      turns: [
                        {
                          role: "user",
                          parts: [
                            {
                              text:
                                activeLang === "en"
                                  ? "[SYSTEM CHECK-IN: 20 seconds of initial silence with no caller audio. Say warmly in 1 brief sentence: Hello, are you still there? How can I help you today?]"
                                  : "[VERIFICACIÓN DEL SISTEMA: 20 segundos de silencio inicial sin audio del cliente. Di cálidamente en 1 oración corta: Hola, ¿sigues en la línea? ¿En qué te puedo ayudar hoy?]"
                            }
                          ]
                        }
                      ],
                      turnComplete: true
                    }
                  })
                )
              } catch {}
            }
            deadAirTimer = setTimeout(() => {
              if (closed || hasAnyCallerActivity) return
              void hangupTwilioCallCleanly()
            }, 25000)
          }, 20000)
        }
      } catch (err) {
        // Si fallara la conexión a Gemini Live antes de arrancar, cerrar el Stream sin colgar la llamada Twilio
        // para que <Connect> caiga automáticamente al paracaídas <Gather> clásico de abajo.
        console.error("[phone-live-bridge] Fallback to classic TwiML:", err)
        closed = true
        clearAllSessionTimers()
        try {
          if (twilioWs.readyState === WebSocket.OPEN) twilioWs.close(1011, "fallback_to_gather")
        } catch {}
        resolveSessionDone()
      }
      return
    }

    if (msg.event === "media" && authenticated) {
      if (msg.media?.track && msg.media.track !== "inbound") return
      const payloadB64 = msg.media?.payload
      if (!payloadB64) return
      const n = decodeBase64Into(payloadB64, 0, payloadB64.length, inboundMulawBuf)
      processInboundMulawView(n >= 0 ? inboundMulawBuf.subarray(0, n) : base64ToUint8(payloadB64))
      return
    }

    if (msg.event === "dtmf" && authenticated) {
      const digit = String(msg.dtmf?.digit || "").trim()
      if (!digit) return
      clearSilenceWatchdogs()
      const nowDtmfMs = Date.now()
      if (digit !== "9") {
        lastNon9DtmfAtMs = nowDtmfMs
        // Si había un '9' en debounce (ej. inicio de teléfono 909-... o ticket), cancelar cambio de idioma
        if (dtmf9DebounceTimer) {
          clearTimeout(dtmf9DebounceTimer)
          dtmf9DebounceTimer = null
        }
        return
      }

      // P1.3 Guardia DTMF 9: ignorar si hubo otros dígitos (0-8,*,#) en ±4s, habla activa <600 ms, o a mitad de llamada (userTurns >= 1 && callAge > 25s)
      const userTurnsCount = transcript.filter((t) => t.role === "user").length
      const callAgeMs = nowDtmfMs - startedAtMs
      if (
        nowDtmfMs - lastNon9DtmfAtMs <= 4000 ||
        nowDtmfMs - lastInboundSpeechActiveAtMs < 600 ||
        userTurnsCount >= 2 ||
        (userTurnsCount >= 1 && callAgeMs > 12_000)
      ) {
        return
      }

      if (dtmf9DebounceTimer) clearTimeout(dtmf9DebounceTimer)
      dtmf9DebounceTimer = setTimeout(() => {
        dtmf9DebounceTimer = null
        const checkMs = Date.now()
        if (
          closed ||
          checkMs - lastNon9DtmfAtMs <= 4000 ||
          checkMs - lastInboundSpeechActiveAtMs < 600 ||
          !geminiReady ||
          !geminiWs ||
          geminiWs.readyState !== WebSocket.OPEN
        ) {
          return
        }
        activeLang = activeLang === "en" ? "es" : "en"
        strictEnglishLock = false
        strictSpanishLock = false
        if (callSid) {
          void restFetch(`${SUPABASE_URL}/rest/v1/phone_calls?call_sid=eq.${encodeURIComponent(callSid)}`, {
            method: "PATCH",
            headers: dbHeaders(),
            body: JSON.stringify({ language: activeLang })
          }).catch(() => null)
        }
        outResampler.reset()
        if (streamSid && twilioWs.readyState === WebSocket.OPEN) {
          twilioWs.send(JSON.stringify({ event: "clear", streamSid }))
        }
        const cbCarryOverEn =
          hadCallback && latestCallbackSummary
            ? ` IMPORTANT: A manager callback was ALREADY logged in this call for ${latestCallbackCallerName || "the caller"} (${latestCallbackSummary}). DO NOT re-ask for their name or 10-digit phone number — simply acknowledge you already have their alert saved and continue helping in English.`
            : ""
        const cbCarryOverEs =
          hadCallback && latestCallbackSummary
            ? ` IMPORTANTE: Ya existe un recado guardado en esta llamada para ${latestCallbackCallerName || "el cliente"} (${latestCallbackSummary}). NO vuelvas a pedirle su nombre ni los 10 dígitos de su teléfono — confirma brevemente que ya tienes su alerta registrada y continúa ayudándole en español.`
            : ""
        const cue =
          activeLang === "en"
            ? `[CALLER PRESSED 9 FOR ENGLISH] Switch IMMEDIATELY to warm, natural American English (do not switch for Mexican dish names or accent, and NEVER say 'As a reminder, I'm communicating in English today').${cbCarryOverEn} Say warmly: Of course, we can continue in English! ${hadCallback ? "I already have your manager alert saved—is there anything else I can help you with?" : "How can I help you today?"}`
            : `[EL CLIENTE PRESIONÓ 9 PARA ESPAÑOL] Cambia a español de inmediato y mantente con calidez en español del Sur de California.${cbCarryOverEs} Di: Con gusto continuamos en español. ${hadCallback ? "Ya tengo tu alerta al gerente guardada, ¿hay algo más en lo que pueda ayudarte?" : "¿En qué te ayudo hoy?"}`
        geminiWs.send(
          JSON.stringify({
            clientContent: {
              turns: [{ role: "user", parts: [{ text: cue }] }],
              turnComplete: true
            }
          })
        )
      }, 650)
      return
    }

    if (msg.event === "mark" && authenticated) {
      const mName = String(msg.mark?.name || "")
      if (awaitingHangupMark && mName === awaitingHangupMark) {
        awaitingHangupMark = ""
        if (hangupTimer) {
          clearTimeout(hangupTimer)
          hangupTimer = null
        }
        const pstnCushionMs = Math.min(4000, Math.max(650, Math.max(0, outboundAudioDrainUntilMs - Date.now()) + 500))
        // P1.2: Asignar timer post-mark a hangupTimer para que cualquier barge-in del cliente pueda cancelarlo limpiamente
        hangupTimer = setTimeout(() => {
          hangupTimer = null
          void hangupTwilioCallCleanly()
        }, pstnCushionMs)
      } else if (awaitingRefreshMark && mName === awaitingRefreshMark) {
        awaitingRefreshMark = ""
        if (refreshTimer) {
          clearTimeout(refreshTimer)
          refreshTimer = null
        }
        refreshTimer = setTimeout(() => {
          refreshTimer = null
          void refreshWorkerCleanly()
        }, 120)
      }
      return
    }

    if (msg.event === "stop") {
      if (!closed) {
        closed = true
        clearAllSessionTimers()
        try {
          if (geminiWs && geminiWs.readyState === WebSocket.OPEN) geminiWs.close(1000, "twilio_stop")
        } catch {}
        await persistCallSnapshot(true)
        resolveSessionDone()
      }
    }
  }

  twilioWs.onmessage = (ev) => {
    if (closed) return
    if (typeof ev.data === "string") {
      const raw = ev.data
      // Fast-path sin JSON.parse ni Promises para eventos frecuentes "media" (50×/s)
      if (authenticated && raw.includes('"event":"media"')) {
        const trackIdx = raw.indexOf('"track":"')
        if (trackIdx >= 0 && !raw.startsWith('"inbound"', trackIdx + 8)) return
        const pKey = '"payload":"'
        const pIdx = raw.indexOf(pKey)
        if (pIdx >= 0) {
          const valStart = pIdx + pKey.length
          const valEnd = raw.indexOf('"', valStart)
          if (valEnd > valStart) {
            const n = decodeBase64Into(raw, valStart, valEnd, inboundMulawBuf)
            processInboundMulawView(n >= 0 ? inboundMulawBuf.subarray(0, n) : base64ToUint8(raw.slice(valStart, valEnd)))
            return
          }
        }
      }
      try {
        const msg = JSON.parse(raw)
        void handleControlTwilioEvent(msg)
      } catch {}
      return
    }
    try {
      const raw = SHARED_UTF8_DECODER.decode(ev.data as ArrayBuffer)
      const msg = JSON.parse(raw)
      void handleControlTwilioEvent(msg)
    } catch {}
  }

  twilioWs.onclose = () => {
    if (!closed) {
      closed = true
      clearAllSessionTimers()
      try {
        if (geminiWs && geminiWs.readyState === WebSocket.OPEN) geminiWs.close(1000, "twilio_ws_closed")
      } catch {}
      void persistCallSnapshot(true).finally(() => resolveSessionDone())
    }
  }

  return response
}

Deno.serve(async (req: Request) => {
  const upgrade = (req.headers.get("upgrade") || "").toLowerCase()
  if (upgrade === "websocket") {
    return handleTwilioWebSocket(req)
  }
  if (req.method === "POST") {
    return await handleTwilioHttpPost(req)
  }
  return new Response(
    JSON.stringify({
      ok: true,
      service: "tacos-gavilan-phone-live-bridge",
      version: "v44",
      model: "gemini-4-live",
      voice: "Kore",
      region: "us-west-1"
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  )
})
