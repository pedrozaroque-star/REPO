/**
 * @module chat-tools
 * @description Operational tools executor for TEG Assistant AI. It acts as the interface between Google Gemini's function calling loops and Tacos Gavilan's backend database and analytical engines.
 * @businessRules
 * - Incorporates rules from the 6 AM PST business day boundary.
 * - Actividades preserva asignaciones de managers: conteo exacto/revisión MD5 de contenido de filas estable, fail-closed ante lecturas incompletas (Asignación, Checklist, Reportes y publicación), clonación semanal protegida por revisión optimista del destino, fusión no destructiva de overrides.stores y protección contra reemplazos vacíos accidentales en position_activities.
 * - Adheres to California compliance guidelines by wrapping the AI breaks scheduler.
 * - Performs theoretical cost analysis matching QuickBooks purchase prices.
 * - Para Orden Diaria (/inventory/orders), las 15 sucursales activas operan en modo `'auto_order_visible'` (Orden Automática Visible + Validación Física Opcional): el motor `dual-engine-v2` (32 SKU por recetas deterministas de tickets Toast POS + 19 SKU por Balance de Masas Histórico Causal `historical-mass-balance.ts`) y la Ley Telescópica de Conservación de Masa ($\hat{C}_T = C_A + \sum O_d - \sum U_d$ con ventana de hasta 7 días para cierres dominicales y huecos entre semana, más conciliación real contra Invoices despachadas por La Bodega en QuickBooks Online `qb_invoice_number`) pre-calculan desde el segundo 1 tanto el sobrante del sistema como la cantidad a pedir a QuickBooks (`Pedir = MAX(0, PAR_mañana - Sobrante_efectivo)` con reglas de redondeo de empaque y `0` para `TRACK_ONLY` `Flan` y `Cheesecake`). Regla de Oro "Físico Manda": no se obliga validación bloqueante; si el asistente o manager captura su sobrante físico en cualquier producto, ese conteo físico manda al 100% de inmediato, y los productos no editados quedan respaldados automáticamente por el cálculo del sistema (`AUTO_CYCLE_V2`) sin sobrescribir jamás un conteo físico humano ni introducir deriva circular en el balance de masas histórico. También siguen disponibles bajo selector administrativo los modos `assisted_2tier`, `shadow_blind` y `off`.
 * - Sin ventas/recetas completas o con unidades incompatibles, el sobrante teórico se informa como no certificado; nunca se fuerza a igualar el físico.
 * - El backtest revisado usa PAR de semana exacta y pedidos enviados/recibidos, reporta faltantes y excluye papelito dominical no medido. Sus ventanas ya exploradas no certifican autonomía; merma estimada no equivale a merma registrada.
 * - Un snapshot solo es fuente certificable si sus GUID y selecciones coinciden con Toast vigente; el fin de semana se concilia viernes→domingo y las carnes en bolsas cerradas no se equiparan a onzas servidas.
 * - Lynwood usa dos lecturas Toast estables para el shadow: compara snapshots cuando existen, y señala expresamente cuando solo hay fuente en vivo. Slauson conserva solo conteo físico hasta versionar empaques. Empleado es sticker de descuento y Test Item es prueba del POS: ninguno aporta consumo; el platillo real sí.
 * - Las cantidades extremas de pedidos históricos no alimentan el sobrante automático ni sus métricas de precisión.
 * - Salsa roja/verde de salsabar es de uso libre; el domingo se descarta Papelito Para Torta sobrante y el cero capturado significa cero utilizable. Ninguno certifica consumo Toast exacto.
 * - Bolsa Apadte/Aparte es una instrucción de empaque del platillo, no otra receta; Super Mulita consume 1.15 oz de aguacate y 0.75 oz de crema. Sin esos complementos se vende como Mulita regular.
 * - Torta Milanesa usa 2 piezas y Plato Milanesa 4 piezas; Milaneza llega en bolsa de 20 piezas.
 * - Torta Jamón usa tres rebanadas de 1.4 oz cada una de Jamon Pack de 2 lb.
 * - Plato Asada incluye 2 oz de aguacate por receta y ~0.15 oz de cotija; no necesita un modificador de extra.
 * - Platos, Taco Plate y desayunos llevan ~0.15 oz de cotija; los desayunos usan plato de tres compartimientos con arroz, frijol y papelito. El aguacate de otros platos depende de su receta.
 * - Torta Cubana usa una milanesa, 1.4 oz jamón y 0.8 oz salchicha, además de su base de torta; porciones estándar del Sistema de Monitoreo verificadas en tickets históricos.
 * - Huevos Rancheros usa 4 oz de salsa ranchera en EL4OZ (For Here sin tapa; los demás canales usan EL4LID). Las notas Toast comparten GUID y se distinguen por texto para no colapsar excepciones.
 * - Frijol D/L/O es una cortesía de un vasito de 4 oz; aunque una selección registrada consume 4 oz, el frijol entero libre del salsabar no queda totalmente registrado en tickets.
 * - Super Burrito Vegetariano usa dos papelitos preparados (271W Papelito Para Torta); Burrito Vegetariano regular, Platos (10), Desayunos en Plato (6), Tortas (19) y Taco Vegetariano usan 1 pieza; Burrito Huevos de desayuno y Taco Plate NO llevan papelito (Taco Plate = 0 piezas base, suma +1 únicamente por cada sub-taco elegido como Taco Vegetariano; modificador Con Lechuga (In Store) suma +0.5 pza).
 * - Desayunos y vegetarianos usan recetas por GUID y conversiones oz/lb/pza, sin duplicar papelito. No Rice/Beans/Cheese/Sour Cream/Guacamole/Mayo eliminan el ingrediente identificado; extras o notas sin cantidad permanecen no certificados.
 * - Porciones oficiales del Sistema de Monitoreo: aguacate 2.3 oz en Super Burrito/Super Quesadilla/Torta/Nachos, 1.15 oz en Super Mulita; crema 1.5 oz en Super Burrito/Super Quesadilla/Nachos y 0.75 oz en Super Mulita/Sope; la Torta NO lleva crema y sí 0.6 oz de mayonesa. Cotija ~0.15 oz en Platos/Taco Plate/desayunos; sope 0.3–0.4 oz, registrado provisionalmente a 0.35 oz sin calibrar contra un cierre. Jack es Queso Rayado de bolsa 2 lb: 2.1 oz en Super Burrito, 0.6 oz en taco solicitado (también Taco Plate). Estas medidas no certifican por sí solas paridad con conteos físicos ni activan pedidos automáticos.
 * - Los modificadores Toast No Aguacate/No Guacamole y No Crema eliminan la porción base en platillos genéricos; el sufijo (In Store) también se reconoce en recetas específicas. Los extras sin porción confirmada no se suman arbitrariamente.
 * - Meat Only Super Burrito usa receta específica (2 cucharas 6 fl oz de carne = 7.6–9.4 oz calibradas en báscula según proteína, ej. 7.6 oz Asada, más queso, aguacate y crema, sin arroz/frijol); Sope/Torta Queso y Quesadilla Jamón también descuentan sus ingredientes guardados. Exclusiones parciales/ambiguas bloquean certificación.
 * - Calibración Real de Cucharas en Báscula Digital (2026-12-04 — nuevos cortes de carne; `lib/inventory/scoop-weights.ts`): cuchara 1.5 fl oz (Taco/Mulita/Super Mulita/Sope) y cuchara 6 fl oz (Burrito/Super Burrito/Torta/Quesadilla/Plato/Super Nachos/Side Order Carne): Asada 1.0/3.8 oz (50.5%), Pollo 1.0/4.0 oz (66.25%), Pastor 1.1/4.5 oz (60.0%), Cabeza 1.3/4.7 oz (100%), Lengua 1.2/4.4 oz (90.0%), Carnitas 1.0/4.2 oz (70.0%), Buche 1.1/4.3 oz (71.67%), Chorizo 1.1/4.4 oz (55.0%; Desayunos 4.0 oz crudo); Arroz 4.6 oz (6 fl oz); Frijol Molido 5.0 oz (4 fl oz) / 2.5 oz media cuchara en Tortas y Sopes / 10.0 oz (2 cucharas) + 6.0 oz queso en Burrito Beans & Cheese / 10.0 oz + 4.6 oz arroz en Burrito Bean & Rice.
 * - Super Quesadilla Jamón y Plato Jamón usan sus recetas completas, incluida la porción de 5.6 oz de Jamon Pack por pieza; Plato Jamón exige elección registrada de tortilla maíz/harina.
 * - "Fiesta Platters" de Uber/plataformas Delivery es siempre el tamaño pequeño 15-20 personas, validado en el Sistema de Monitoreo; otros canales sin tamaño/precio explícito permanecen ambiguos.
 * - En tacos/platos/burritos un Half reparte la porción entre carne base y elegida. Solo Extra/Doble Carne duplica carne; Extra Salsa/Guacamole y otros extras no cárnicos no la aumentan. Notas de empaque o Cebollas Asadas no cambian proteína; sustituciones no resueltas se advierten.
 * - Side Order Nacho Cheese consume 4 oz de queso y empaque según receta visible, convertido con caja física de 440 oz; no agrega chips, crema ni aguacate. Papelito vendido individualmente descuenta piezas sin dividir entre 60.
 * - Un Plato o desayuno con Half Flour/Corn lleva 4 tortillas de maíz y 1 de harina; las alternativas completas son 8 maíz o 2 harina.
 * - No Cheese y Jack Cheese simultáneos en un mismo taco son ambiguos: no afirmar consumo de Jack sin aclarar qué queso se sirvió.
 * - Las exclusiones Toast de Aguacate, Crema y Mayo se aplican también cuando una nota libre comienza con No y continúa con texto; las adiciones escritas sin porción confirmada no se inventan.
 * - En Actividades (/actividades), la activación operativa en correos y calendarios está cerrada por defecto exclusivamente a Slauson (#7); shift_leader tiene permiso de lectura y completado de Checklist pero no de edición de asignaciones ni publicación de horarios; cada actividad pertenece a una sola categoría efectiva en Checklist/Reportes con identidad compuesta (store_id, checklist_date, shift_type, activity_id).
 * - Bebidas Medium/Large For Here y To Go de caja entregan vaso ELDP22 (22 oz) o ELDP32 (32 oz), pero el cliente puede elegir soda Coca-Cola, agua fresca o mezcla. El botón no identifica líquido ni volumen servido. En Drive Thru, TakeOut de plataformas, Delivery y Party Trays sí se identifica sabor y tamaño de la bebida preparada; Viele & Sons continúa manual.
 * - Torta Salchicha consume 2.3 oz de Salchicha Bag por receta (bolsa de 1 lb) y 0.6 oz de mayonesa medida.
 * - Cada Gallon Agua/Agua Fresca vendido consume un Galón Vacío; su caja en catálogo contiene 48 piezas, así que el consumo teórico por venta es 1/48 caja.
 * - Entrega Blindada nunca autoriza una bolsa por nombre: usa cuatro controles rápidos, bolsas coincidentes y verificación nativa por plataforma; los PIN de RONOS no se exponen en respuestas.
 * - Al explicar consumo teórico de tortillas o sopes vendidos por docena, quantity_per_unit ya expresa piezas por paquete; no se divide otra vez entre 12.
 * - Seguridad Orden Diaria (2026-10-01): escrituras de PAR, sobrantes y borradores requieren sesión y perfil de tienda incluso en desarrollo; un fallo DB de sobrante no equivale a captura. QuickBooks no debe crear otro Estimate si falla la lectura o actualización de uno existente, ni enviar artículos positivos sin mapeo QB. La idempotencia/concurrencia del primer envío y el reemplazo transaccional de borradores aún requieren cierre antes de activar autonomía.
 * - Sitio Web Oficial Tacos Gavilan (tacosgavilan-web): Toast es el procesador transaccional exclusivo (order.online/business/-137616); Slauson Store ID es estrictamente 23989119 (sin colisión con LA Broadway 260769); West Covina canónico 725035; formulario de contacto persiste a customer_feedback con source='website_contact' y mapeo a las 15 tiendas activas. Centro de mando integral en /nueva-web (Diseño & Simulador responsive, Buzón & Leads de Supabase, Dominio & Vercel DNS en vivo, Historia / Origen / Futuro, y Biblioteca de Recursos de marca con 199.9 MB de respaldo de producción) servido por /api/web-preview.
 * - Tacos Gavilan App (/app, v2.1.0): Laboratorio protegido detrás de login TEG (/app, /app/v1, /app/v2, /ordenar) con rutas legales públicas (/app/privacy|terms|support|delete-account, /app/index.html, /clientes, /api/mobile/*); paridad operativa V1 (`/app/v1`, bundle Expo en `public/app/`) y V2 (`components/CustomerAppV2Pro.tsx` modularizado en `components/customer-app-v2/*` con menú en vivo `/api/mobile/menu`, modificadores, bolsa `/api/mobile/cart`, autocompletado `/api/mobile/address/autocomplete`, cotización `/api/mobile/order/quote`, rastreo `/api/mobile/order/status`, Google Maps + GPS Haversine en memoria, 23 platillos incluyendo `taco-buche` y Demo #12 aislado); 15 sucursales (IDs 1, 3..16), Email & SMS OTP 6 dígitos (TTL 10 min en app_mobile_otp_challenges, O(1) lookup, bloqueo 5 intentos), Camino 1 DoorDash Storefront (/api/mobile/doordash/checkout-session), y respaldo order.online Pickup/Delivery dentro de WebView endurecido.
 * - Gavilan POS Cashier Register (/gavilan-pos -> Caja POS, /api/gavilan-pos/register-catalog, /api/gavilan-pos/manager-approval): Diseñado sobre 13.48M unidades reales de pmix_daily_cache (349 días × 15 tiendas), con orden fijo y codificación por color de proteínas por memoria muscular (Asada rojo, Pastor naranja, Pollo ámbar, Cabeza vino, Lengua morado, Carnitas cobre, Buche turquesa, Chorizo carmesí, Vegetariano/Queso esmeralda, Bebidas Large 32oz azul rey / Medium 22oz azul cielo), Estación de Bebidas Drive-Thru & Mostrador (groupBeveragesByFlavor + findCounterpartBeverageSize: 3 secciones operativas Aguas Frescas -> Sodas -> Calientes/Botella, tarjetas pareadas por sabor con botones MED 22oz y LARGE 32oz lado a lado, barra de filtro por tamaño y cambio de tamaño en 1 toque ⇄ L 32oz / M 22oz en el ticket), Riel de Categorías en 2 Columnas Cero-Scroll (224px), Matriz Rápida Proteína × Familia, Franja de Complementos y Bebidas Frecuentes de 1 Toque, 414 modificadores activos en gavilan_pos_register_modifiers organizados en 5 Cubetas Semánticas Conversacionales (NO rojo coral, EXTRA verde esmeralda, PREP azul pizarra, HALF morado, NOTE índigo), validación de grupos obligatorios, encabezados interactivos de Plato/Bolsa (+ Agregando aquí) y botón × para quitar modificadores individuales en 1 toque, buscador instantáneo + teclado numérico de cantidad personalizada (×#), autorización con PIN de gerente (scrypt + salt en gavilan_pos_manager_pins y bitácora gavilan_pos_discount_approvals) para Empleado (50%), Policía (50%/100%) y Void Order, Franja de Cobro Rápido en 1 Toque (Fast Cash con denominaciones inteligentes smartCashDenominations, banner de Cambio a Entregar, Tarjeta y EBT 0% Tax), y Motor Universal de Pago Dividido y Multi-Tender en 4 Modos (BY_AMOUNT por monto libre/multi-método, BY_EQUAL partes iguales ÷2..÷6 con ajuste del centavo impar, BY_PLATE por Plato/Bolsa, y BY_ITEM por artículos individuales P1..P4) con exención parcial de impuestos EBT conforme a CDTFA Reg. 1603 / R&TC §6373 (0% tax en tramos EBT_FOOD, Sales Tax solo sobre el remanente no-EBT) y conteo multi-swipe de tarjetas (cardSwipeCount).
 * - Suite Multimodal Gemini 3.8 & Interactions API (`lib/gemini-interactions.ts`, 2026-11-20): TEG Assistant opera sobre `gemini-3.8-flash` aceptando imágenes/PDFs adjuntos y dictado inteligente `gemini-3.5-transcribe` (`/api/support-chat/transcribe`), complementado por el escáner estructurado de recibos/facturas (`/api/ai/scan-receipt` en `/miles` y `/mantenimiento`) y diagnóstico visual de equipos (`/api/mantenimiento/ai-diagnose`).
 * - Order Ready Board y Preparador KDS (/order-ready-board, /inventory/preparador, lib/order-ready-sync.ts, lib/order-ready-auto-timer.ts): items_summary usa la propiedad canónica quantity (aceptando qty heredado), consolida platillos con mismos modificadores ordenados sin alterar nombres visuales, descarta quantity <= 0, separa lecturas de BD (syncToast=false en eventos Realtime con debounce de 500ms y reconexiones) del polling unificado sin auto-colisión a Toast cada 5s (syncToast=true con cola pendingToastSyncRef y buffer clock-skew +2m en endDate) protegido por lease distribuido PostgreSQL de 3.5s (order_ready_sync_leases), canales Realtime aislados por tienda (order-ready-realtime:{storeCode}), recordatorio automático desactivado por defecto en las 15 sucursales (DEFAULT_REMINDER_DELAY_MS=0 en teg_order_ready_reminder_sec_v2, editable solo por Admin), hidratación automática de webhooks sin selections desde Toast API, reconciliación puntual de órdenes huérfanas >25 min (hasta 95 min vía GET /orders/v2/orders/{guid} con cooldown de 30s) y escudo anti-falso-recall ante webhooks tardíos previos al bump de KDS (getLatestToastOrderSnapshotMs <= ready_at). Incluye el Modo Manos Libres con Timer Inteligente Adaptativo por platillo y fila FIFO (order_ready_settings id='auto_call_timer_config': 165s rápido, 255s medio, 330s complejo incluyendo Chorizo/Buche/Milanesa/Cubana/Platos/Tortas/Nachos/10+ unidades, +20s por orden adelante hasta 540s) con respaldo táctil manual, la Telemetría de Bocina AI y Tabletas de Cocina (/api/order-ready/telemetry, tablas order_ready_device_status y order_ready_voice_playbacks, RPC get_order_ready_telemetry_summary), el Triple Blindaje Anti-Duplicación en Tableta y Bocina (triggerGestureSafeTap + client_called_at clock-skew reconciliation + localStorage cross-tab speaker lock), el Blindaje de Sesión Staff por Pestaña 24/7 (teg_tab_staff_token en sessionStorage inmune a logins de empleados en /mis-horarios, prioridad Bearer en getOrderReadyAccess, confirmación verde verificada post-entrega en handleCallOrderImpulse con auto-refresh 401, exención de IdleTimer en pantallas operativas y auto-recuperación ante ChunkLoadError), y el Motor Táctil Multi-Toque 15.6" para MESWAO B3 (Web Audio tick sintetizado + vibración háptica 0ms, tarjetas gigantes adaptativas para 1-4 órdenes, cuadrícula compacta de 3-4 columnas con desbloqueo automático de scroll pan-y desde 5+ órdenes, watchdog anti-congelamiento de 6.5s/8.5s con AbortController en Fullscreen, radar 40px con changedTouches sin reflows, overscroll-y-contain y desacople multi-puntero con TabletTouchBooster).
 * - Conciliar Delivery y Pólizas QuickBooks (/admin/conciliar-delivery, /api/delivery-reconciliation, /api/delivery-reconciliation/quickbooks-journal): concilia Toast POS vs Uber Eats, DoorDash y Grubhub orden por orden y por corte semanal usando fuente única de verdad contable (`computePayoutAccountingAmounts`), rastrea recuperaciones en cortes posteriores diferenciando abiertas, verificadas y pérdidas cerradas (`ACCEPTED_LOSS`/`REJECTED`), excluye ajustes `$0.00`, mantiene `CONCILIATED_NEXT_PAYOUT` en tránsito fuera de `4. Listos`, y automatiza Settlement Journal Entries en QuickBooks Online (100XX Banco, 62145/62146/62147 Fees, 12050/12053/12054 Receivables, 40061/40062/40063 Refunds/Error Charges + línea 5 Cuenta 24001 para Sales Tax en reembolsos DoorDash/Grubhub) con estado explícito `PUBLISH_FAILED`.
 * - Contabilidad Externa ERP (/admin/contabilidad-externa, /api/external-accounting, /api/external-accounting/reports, /api/cron/sync-external-accounting): ERP contable 100% puro enfocado en las 8 empresas de Raquel en external_accounting_companies (6 ACTIVE_QBO con sync bidireccional cada 15 min y 2 RETIRED_FROM_QBO_LOCAL_ACTIVE — Chicken Taco Catering LLC y Elveze LLC — con lectura/escritura completa local y qbo_sync_enabled=false), sin publicidad comercial ni add-ons de Intuit, acceso global exclusivo validado por ID y email con expiración estricta JWT (ignoreExpiration: false) para Raquel (45), Roberto (46) y Roque (47), aislamiento Zero-Trust service_role en las 24 tablas external_accounting_*, RPCs y Storage, OAuth QBO con HMAC-SHA256 + nonce cookie y lock distribuido fn_acquire_ext_acct_token_refresh_lock, updates QBO con sparse: true y worker FOR UPDATE SKIP LOCKED (fn_claim_ext_acct_outbox_batch), cobertura ACID PostgreSQL total, protección de transacciones Reconciled (permitiendo reclasificar cuenta de gasto/ingreso pero bloqueando monto/banco/fecha/VOID/DELETE) y conciliación 1:1 para Bancos y Tarjetas de Crédito (PayDownCreditCard, Expense, CreditCardCredit y reversión de cargos/intereses al reabrir/eliminar), paginación determinista fetchAllTableRows sin tope de 1,000 filas, subida directa firmada hasta 15 MB hacia Supabase Storage (create_attachment_upload_url + finalize_attachment_upload con validación MIME/SHA-256), sanitización HTML allowlist (lib/external-accounting-html-sanitize.ts), guardas AbortController contra condiciones de carrera al cambiar de empresa, y motor de reportes CPA con paridad $0.00 en Accrual y Cash Basis sobre balance_sheet, trial_balance, pnl y kpi_scorecard más controles comparePeriod, only1099, hideZeroRows y showCents (.xlsx / .pdf).
 * - Auditoría Semanal Automática de Correos de Empleados Activos (/api/cron/audit-employee-emails, lib/employee-email-auditor.ts, scripts/run-weekly-email-audit.ts): ejecutada todos los sábados por la tarde hora LA California (0 22 * * 6 UTC = 2:00 PM PST / 3:00 PM PDT, con pre-escaneo local puerto 25 a la 1:30 PM), sincroniza las 15 sucursales desde Toast POS (syncToastEmployees), audita todos los correos activos (placeholders @example.com, typos de dominio, reglas de proveedor, Microsoft GetCredentialType, SMTP RCPT TO puerto 25 y caché persistente en integrations employee_email_audit_state) y notifica automáticamente desde el Sistema de Monitoreo (noreply@tacosgavilan.com) a cada Store Manager involucrado (CC Supervisor) más resumen ejecutivo interno.
 * - Temporizador Digital Cooper TFS4 de Cocción de Frijoles (/inventory/preparador/bodega, components/BeanCookingTimerTFS4.tsx, lib/bean-timer.ts, /api/preparador/bean-timer): reemplaza el temporizador físico Cooper-Atkins TFS4 en la Tableta 2 de Cocina Trasera con 4 canales por color (T1 Azul, T2 Verde, T3 Amarillo, T4 Rojo), botón rojo superior de paro de alarma y únicamente 2 botones preconfigurados y bloqueados (Frijoles de la Olla = 11:00 min / 660s y Frijoles Enteros = 12:00 min / 720s en bean_timer_presets, editables solo por admin), registrando cada tanda, turno AM/PM (corte 5:00 PM) y segundos de sobrecocción (overtime_seconds) en bean_cooking_logs bajo la regla 6:00 AM America/Los_Angeles.
 * - Simulador Kore Drive-Thru, Servicio Nativo Windows TEG-KoreNative v1.8.5 (Cerebro Multimodal de Audio Directo `gemini-helium`) y Centinela Mini PC (/drive-thru pestaña "Kore IA", services/kore-native/, lib/drive-thru-kore-order.ts, lib/drive-thru-kore.ts, lib/drive-thru-kore-fast-match.ts, lib/drive-thru-kore-fast-clips.ts, lib/drive-thru-kore-learning.ts, lib/kore-live-broadcast.ts, lib/minipc-health-sentinel.ts, /api/drive-thru/kore/{session,sessions,shadow-ingest,fast-clips,driver-lookup,learning}): toma de orden por voz tanto en web (Gemini Live API gemini-4-live) como en el servicio nativo Windows 11 sin Edge TEG-KoreNative v1.8.3 (con Cerebro Multimodal de Audio Directo `gemini-helium` escuchando el `audio/wav` real del micrófono en 1 llamada sin sesgo del transcriptor preliminar + fallback automático a `gemini-3.5-flash-lite` + 100% de las reglas deterministas de la auditoría maestra de 1,262 WAVs; incluye guardias de carrito v1.6.15: bloqueo cancel_order ambiguo, No Sour Cream en línea existente, frijoles extra -> Frijol de la Olla (Cortesía) $0.00, extras compuestos aparte con nombres naturales, repeat_order 0 ms, nombres compuestos de repartidor, Indiana -> mediana en drink_size, frases de cierre ampliadas, coalesce 1550 ms, nudge pre-turno bilingüe y TTS verbatim estricto; v1.6.16 añade BargeInDetector adaptativo off|shadow|live con cancelación de eco y frase "Disculpe, ¿me dijo algo?", rescate Dual-ear post-Kore 600ms/flatGain 3.5x y fast-path+RAM clip para champurrado to-go; v1.6.17 bloquea número suelto sin platillo, agrega cortesías frijol/salsa a media orden con guardia anti-mentira de frijol, cierra "Solamente, eso está bien." en 0 ms y amplía bóveda SSD a 15,000 clips; v1.6.18 exime cierres conocidos en Dual-ear, rescata "inside the frijoles"/"un side de frijoles" a Frijol de la Olla (Cortesía) sin nota "Inside" huérfana, rescata "vana" -> Torta Cubana y evita cobrar tortilla extra en tacos con "una sola tortilla"; v1.6.19 cierra directo con "Así está bien"/"No, está bien así"/"that'll do", bloquea falsos pickup delivery en órdenes de comida sin señal real, corrige Mulita->Burrito pendiente sin auto-agregar, amplía guardia anti-mentira en update_item, localiza "EXTRA"->"aparte" y bloquea saltos ES->EN del LLM; v1.6.20 deduplica add_item vs auto_regular, permite "Oh, gracias." tras condimentos, soporta carnes mixtas en Taco Plate, corrige regex plural en fulfilledPriorMeatInTurn, rescata chuflados->champurrados / large peanut->large piña / with like cheese->jack cheese y amplía candado ES->EN; v1.6.21 aplica política oficial de agua/hielo Drive-Thru vs Dining Room — en Drive-Thru cortesía $0.00 vaso con agua/hielo/agua+hielo y botellita chica distinta a Bottled Water $1.19; en Dining Room solo botellita de cortesía —, guardia anti-mentira de agua, line_not_found honesto, Dual-ear 3 bloques post-unmute / 4 bloques >=0.030 RMS, coma en "Está bien, así." + guardOverrideReply, reemplazo atómico Champurrado->"the big size" To-Go Box, aclaración sin Spanglish "una mediana y una chica" y "beans to the side" cortesía; v1.6.22 añade pending egg_style sin bucle en Huevos Rancheros + auto-retry, "Dos, por favor." en línea única, reemplazo de burrito al cambiar a Breakfast Burrito, Hello con resumen + anti-repetición, guardia contra modifiers:[] vacío en update_item y "solo eso" en carrito vacío en idioma activo; v1.6.23 agrega tacos de carne+queso permitidos con Jack Cheese, Meat Only simétrico ("no arroz, no frijol" vs "only meat and rice"), guardia universal anti-lie por diff real de carrito, cantidades reales/cierre final/cilantro en extras, driver_pickup multi-orden con nombres compuestos, DONE_PHRASE_RE + "No. Thank you." tras Opción A, compuerta anti-flan en pending tier/drink_size, polaridad opuesta, bloqueo autoConf tras error <60s, anti-eco de greeting_v2, handoff "live person", anti-alucinación de clima y preservación de notas Solo cilantro/Solo cebolla; v1.6.24 añade rotación anti-repetición de últimos 3 acuses/colas, eco acumulado "ya van N en total", género/número estricto, limpieza "mediana. ¿Mediana o grande?", Opción A inteligente (omite 1 ítem <$12 y cubre confirm_order LLM), readback desde 6+ piezas o >=$25, idioma sticky >=5 palabras no-menú, sanitizador ES/EN pre-TTS, espera silenciosa 4s en pausas de respiración y koreOutputGain 0.85 en #6 con bargeInMode shadow; v1.6.25 añade fast-sendoff directo para tacos regulares (1..15 piezas) + 0..2 bebidas individuales sin repetir la orden, fix ANTI_LIE ante preguntas finales + traits cilantro_y_cebolla/super_burrito, corte de bucle pending tier >=2 -> Regular + Half <Meat> en burritos mixtos, "Ah, no." en BARE_NO_DRINK_REPLY_RE, fast-path AI_IDENTITY_QUESTION_RE, limpieza "con ni salsa" -> "sin salsa,", bloqueo de reversión confirmed->abandoned por comentarios AI, micro-acuse RAM 1,600 ms cancelable y script solo-lectura reconcile-kore-toast.ts; espera cancelable de 2 s antes de la bienvenida con oído abierto, aclaraciones clarify_/missing_ sin marcar confusión, "no cream"->No Sour Cream, "And a large/medium" en pausa silenciosa, "Nada." en cierre y limpieza "con crema y ni crema"; v1.6.26 colapsa tartamudeos tipo "dos órdenes de dos platos" y "Can I Can I", bloquea add_item en referencias "en ese plato" o "on that plate", evita duplicar 1x Regular en reformulación de pending tier, agrega guacamole_added a ANTI_LIE, generaliza limpieza ni ingrediente y acepta "Es todo. Es todo."; v1.6.27 omite readback redundante en órdenes de 1 línea recién leídas textualmente, acepta "No, no, ya no. Gracias." tras Opción A y sube MICRO_ACK_DELAY_MS a 1,600 ms; v1.6.28 amplía HUMAN_CASHIER_REQUEST_RE con representative/somebody/manager/gerente/alguien, agrega fast-path no cheese or cream en tacos regulares, limpia notas huérfanas, baja auto-handoff consecutivo de 3 a 2 y transfiere ante frustración no-no-no, cierra con "No quiero condimentos.", corrige género "la prefiere" en recordatorios, baja espera pending bajo ruido a 10s+4s y refuerza Regular/Super en Dual-ear; v1.6.29 mantiene 1.16x con style prompt cálido, PRE_VERIFY_FLASH_BYTES=11_520, endpointing adaptativo 650/950/1450/1550 ms, systemInstruction 100% estático para caché implícita Gemini + telemetría turnTotalMs, fast-path 0 ms ingredientes, bloqueo confirm_order en preguntas, spanishFraming ampliado, cola queuedDrink y tope qty en exclusiones $0.00 de update_item; v1.6.30 añade Oído Guiado por Estado contextual-ear.ts para todo el menú, Super Nachos inteligente nachos-placement.ts con memoria del 2.º+ pedido, fix microAckLang #893, traducción light guacamole/crema/queso/cut in half y nombre explícito en pending tier #85cf53c6) (C# .NET 8 WASAPI WdlResampling + COM3 fail-safe <15ms en ambos carriles + gemini-transcribe-live-1 vocabulario cerrado <=100 + cerebro determinista/JSON gemini-3.5-flash-lite + voz KoreVoiceSynth por carril + espejo KoreTabletSync compatible con KoreCashierFullscreenBoard, modos --shadow-only/--live/--replay), con voz Kore, menú real de app_menu_cache, Taco Tuesday ($1.99 USD en los 9 tacos regulares martes 6:00 AM–miércoles 5:59 AM PT) aplicado en motor/API/simulador/tableros (`discountCents`/`promoApplied`), sub-órdenes deterministas `ORDEN 1..4` (`subOrder`/`expectedSubOrders`/`activeSubOrder`, `groupOrderLinesBySubOrder`) con agrupación visual y totales por ticket en tableta de caja, modo ágil (`<=3` líneas limpias, nudges `18s+16s`), blindaje defensa-con-defensa en `orderConfirmedAwaitingDeparture`, `HolidayGate` con `phone_special_hours` + `lib/holidays.ts` y conciencia festiva en el Centinela Mini PC, tasa fecha-consciente `#13 Bell` (`10.25%` hasta `2026-12-31`, `11.25%` desde `2027-01-01` PT), lectura hablada del total con impuesto estimado spoken_total_es/spoken_total_en únicamente cuando el cliente lo solicita, sin mencionar onzas (16/22/32 oz) salvo pregunta explícita, alertas visuales en tableta de cajera, Centinela Mini PC 13 escenarios y doble motor de Aprendizaje Continuo Bidireccional persistido en dt_kore_sim_sessions y consultable mediante get_kore_drivethru_simulations y check_system_health.
 * - Registro Global de Dispositivos Conectados (/admin/dispositivos, public.system_devices, public.device_access_logs, RPC get_device_telemetry_summary): inventario de hardware/SO/navegador/IP/ubicación/confianza, estado de bloqueo (`is_blocked`) y revocación criptográfica (`force_logout_after` vía POST /api/admin/devices/revoke con protección automática de /clientes, /evaluacion/kiosk, /tv y PCs Watchdog), y bitácora cronológica de sesiones e inicios de sesión bajo corte 6:00 AM America/Los_Angeles (AM/PM 5:00 PM) para Tacos Gavilan; consultable en solo lectura exclusivamente por administradores activos mediante query_connected_devices (sin SELECT *, límite <= 25 filas y rango acotado 1..90 días).
 * @dataFlow
 * - Gemini Tool Calls -> executeTool() -> Database Select/Upsert / Local Forecasting Engine / AI Breaks Engine -> Formatted Markdown String Response.
 * @notes Combines multi-year lookups and weather APIs dynamically to generate instant predictive insights inside the support chat. La recuperación histórica de tickets Toast 2026 se archiva localmente y comprimida por defecto, sin PII; los snapshots no representan por sí solos consumo real ni autorizan pedidos automáticos.
 *   Party Tray guidance: selected water flavor consumes the listed gallons plus one Galón Vacío each; absent water flavor in Party Trays and Gallon Agua/Agua Fresca uses same-store history (eight matching weekdays, then 28 recent days, then equal split); 20 oz salsa without color uses 10 oz Roja + 10 oz Verde, and with explicit color uses 20 oz of that color. 20 oz salsa also consumes RC478, 709DO, and currently ELTSBALA pending channel-specific bag validation; official Party Tray Guidelines unified across kitchen, recipes, website, AI Phone Receptionist, and POS (15-20: 6 lb meat, 3 lb rice/beans, 3 gal agua, 10/5 dz corn/flour [2/5 pk]; 20-25: 7.5 lb meat, 4 lb rice/beans, 4 gal agua, 15/7 dz [3/7 pk]; 25-30: 10 lb meat, 6 lb rice/beans, 5 gal agua, 20/9 dz [4/9 pk]; 30-40: 12 lb meat, 10 lb rice/beans, 6 gal agua, 25/12 dz [5/12 pk], using 358_9604BT 8-in flour tortillas); corn/flour split 50/50 when both are selected; 60 tortillas consume one RC478 + 709DO pair; Party Tray jalapeños are bulk; every tray uses three food-pan/lid pairs sized 1/3 (15-20), 1/2 (20-30), or full (30-40), 12PR cups, one EL1CS2G to group white cutlery, and DX900GE napkin packs of 250 each. Ticket packaging reads preserved Toast channel metadata (dining option, source and delivery service) rather than guessing from API labels.
 * - [2026-12-02] P&L (`queryPnlConsolidatedTool`) y `storePerformanceAudit`: paginación `.range()` / keyset determinista (cero truncamiento a 1,000 filas y cero `SELECT *` en `store_operating_expenses`/`shared_brand_expenses`), salario mínimo CA `$20.00/hr`, guarda de cobertura de días en `food_cost_daily_cache` para Comida y Empaques (nunca dividir `N` días entre `M > N`), y Modo Corporativo Diferenciado (Decisión #4: carnes `~0.833×` / resto Bodega `0.90×` / empaque externo `1.00×`).
 * - [2026-12-14] Paridad 100% en herramientas consumidoras de Food Cost: (1) `query_menu_recipes` separa estrictamente `foodCost` puro (`food/raw/cooked`) de `packagingCost` por los 4 canales (`cogs_dine_in/takeout/drive_thru/delivery`, sin sumar los 4 canales juntos), agrupa por `guid` y soporta recetas virtuales de Party Trays (`buildPartyTrayVirtualIngredients`); (2) `query_food_cost` y `resolveStoreByName` soportan nombres de cara al cliente (`Los Ángeles (Central y Washington)`, `#6 LA Central`, etc.), `resolveCachedFoodCostDollars` y `validateDateRangeWithinMaxDays(<= 366d)`; (3) `query_pnl_consolidated` abre por defecto en `bodega_mode = 'store'` (paridad 1:1 con `/admin/pnl`) mostrando referencia simultánea del costo Corporativo/Bodega.
 * - [2026-12-15] Blindaje `server-db-protection.md` en `execute_custom_sql` (`LIMIT <= 200` obligatorio + envoltura SQL `LIMIT 200`, `AbortSignal.timeout(8_000)`, cero reintentos ante timeouts/522/524/57014, y bloqueo de `SELECT *` / columnas TOAST JSONB pesadas sin filtro en `pmix_daily_cache`, `dt_orders`, `dt_halfhour_stats`, `punches`, `meat_consumption_history`, `delivery_platform_orders`, `sales_daily_cache`, `phone_calls`, etc.) + telemetría del Centinela Mini PC Drive-Thru integrada en `check_system_health`.
 */

import { supabaseAdmin } from '@/lib/supabase'
import { calculateIngredientCost, type InventoryCostData } from '@/lib/inventory/recipe-calculations'
import {
  buildPartyTrayVirtualIngredients,
  isPartyTrayMenuItem,
  PARTY_TRAY_KNOWN_TOAST_GUIDS,
  type PartyTraySize,
} from '@/lib/inventory/party-tray-guidelines'
import { readPmixDailyCacheChunked } from '@/lib/inventory/pmix-cache-reader'
import { computeExecutiveTheoreticalVsPhysicalReport } from '@/lib/inventory/executive-theoretical-vs-physical'
import {
  loadTvfUserAccessFromDb,
  resolveRequestedTvfStoreParam,
} from '@/lib/inventory/tvf-access-scope'
import { getProteinScoopSpec, calcProteinPortionMetrics } from '@/lib/inventory/scoop-weights'
import { validateDateRangeWithinMaxDays } from '@/lib/inventory/food-cost-sales-resolver'
import { generateSmartForecast } from '@/lib/intelligence'
import {
  scheduleBreaksWithDemand,
  resolveShiftRoleTitle,
  resolveShiftIsLeader,
  resolveShiftStationSummary,
} from '@/lib/breaks-engine'
import { getRonosStoreAudit, getRonosChainWideAudit, RONOS_STORES_MAP } from '@/lib/ronos-api'
import { enrichStoreAuditWithNhpPolicy } from '@/lib/ronos-nhp-audit'
import { calculateCingularPayrollReport } from '@/lib/payroll-calculator'
import { calculateTicketPackaging, type ToastTicketSelection } from '@/lib/inventory/ticket-packaging'
import { getCaliforniaBusinessDate, getCaliforniaDate, getBusinessDayStartMs } from '@/lib/business-date'
import { getOfficialStoreHolidaySchedule, getUpcomingOfficialStoreHolidays } from '@/lib/holidays'
import { resolveCustomerStoreMeta } from '@/lib/customer-store-names'
import { normalizeRemoteStoreCode } from '@/lib/remote-control'
import { formatStoreDisplayName } from '@/lib/store-display'
import {
  DEVICE_ONLINE_WINDOW_MS,
  computeSessionDurationSeconds,
  formatDeviceDisplayTitle,
  formatSessionDuration,
  isTrackedDeviceOnline,
} from '@/lib/device-telemetry'
import {
  getBusinessDateLA,
  addDaysIso,
  diffCalendarDays,
  FOOD_COST_HEALTHY_MAX_PCT,
  FOOD_COST_WARNING_MAX_PCT,
  isInvalidFoodCostCacheRow,
  isValidIsoDate,
  resolveCachedFoodCostDollars,
} from '@/lib/inventory/food-cost-sales-resolver'

const clean = (name: string) => (name || '').replace(/^Tacos Gavilan\s+/i, '').trim()
const fmt$ = (n: number) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

// ── Gemini Function Declarations ──
export const TOOL_DECLARATIONS = [
  {
    name: 'compare_sales_periods',
    description: 'Compare sales, order count, and differences between two time periods (e.g. last week vs two weeks ago, this month vs last month, or custom date ranges) across all stores or for a specific store. Returns exact store-by-store differences ($ and %) and chain totals calculated directly from the database.',
    parameters: {
      type: 'OBJECT',
      properties: {
        period1_start: { type: 'STRING', description: 'Period 1 (Current / Most recent) start date YYYY-MM-DD' },
        period1_end: { type: 'STRING', description: 'Period 1 end date YYYY-MM-DD' },
        period2_start: { type: 'STRING', description: 'Period 2 (Previous / Baseline) start date YYYY-MM-DD' },
        period2_end: { type: 'STRING', description: 'Period 2 end date YYYY-MM-DD' },
        period1_label: { type: 'STRING', description: 'Optional human label for Period 1 (e.g. "Semana Pasada", "Agosto 2026")' },
        period2_label: { type: 'STRING', description: 'Optional human label for Period 2 (e.g. "Semana Antepasada", "Julio 2026")' },
        store_name: { type: 'STRING', description: 'Optional store name filter (e.g. "Lynwood"). Omit to compare all stores in the chain.' }
      },
      required: ['period1_start', 'period1_end', 'period2_start', 'period2_end']
    }
  },
  {
    name: 'query_sales',
    description: 'Query net sales, order count, labor cost, Uber/DoorDash sales from sales_daily_cache. Use for any sales/revenue/labor question.',
    parameters: {
      type: 'OBJECT',
      properties: {
        start_date: { type: 'STRING', description: 'Start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'End date YYYY-MM-DD' },
        store_name: { type: 'STRING', description: 'Optional store name filter (partial match)' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_food_cost',
    description: 'Query separated Food Cost ($ and %), Packaging / Disposables Cost ($ and %), and Carne Asada theoretical raw lbs, 10 lb bags, and $ USD cost from food_cost_daily_cache across any date range (paginated beyond 1,000 rows).',
    parameters: {
      type: 'OBJECT',
      properties: {
        start_date: { type: 'STRING', description: 'Start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'End date YYYY-MM-DD' },
        store_name: { type: 'STRING', description: 'Optional store name filter' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_labor',
    description: 'Query labor punches: hours worked, overtime, employee attendance from punches table.',
    parameters: {
      type: 'OBJECT',
      properties: {
        start_date: { type: 'STRING', description: 'Start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'End date YYYY-MM-DD' },
        employee_name: { type: 'STRING', description: 'Optional employee name filter' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_inspections',
    description: 'Query supervisor inspections: scores (8 sections incl. equipment_score), status, correction_status (action_required/corrected/verified/none), findings counts, observations, and inspector breakdown (max 366 days).',
    parameters: {
      type: 'OBJECT',
      properties: {
        start_date: { type: 'STRING', description: 'Start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'End date YYYY-MM-DD' },
        store_name: { type: 'STRING', description: 'Optional store filter' },
        supervisor_name: { type: 'STRING', description: 'Optional supervisor / inspector name filter' },
        correction_status: { type: 'STRING', description: 'Optional filter: none, action_required, corrected, or verified' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_discounts',
    description: 'Query Tacos Gavilan discount audit via server SQL RPCs (sales_discounts_log joined with sales_daily_cache): total USD/count, % of Net Sales, variance vs Toast cache, by discount type, by store, top cashiers, severity-tiered double discounts (HIGH/MEDIUM/LOW), and optional 15-day C.O.R.E. Risk Radar.',
    parameters: {
      type: 'OBJECT',
      properties: {
        start_date: { type: 'STRING', description: 'Start business date YYYY-MM-DD (6 AM PT rule)' },
        end_date: { type: 'STRING', description: 'End business date YYYY-MM-DD (max 95 days range)' },
        store_name: { type: 'STRING', description: 'Optional store filter (clean name, "#14 Lynwood", LA intersection, or Toast GUID)' },
        discount_name: { type: 'STRING', description: 'Optional focus filter: "all", "senior", "employee", "first_responder", or exact Toast discount name' },
        include_radar: { type: 'BOOLEAN', description: 'If true, include 15-day C.O.R.E. Risk Radar ending on end_date' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_schedules',
    description: 'Query employee schedules and shifts for a week. Shows who works when, days off.',
    parameters: {
      type: 'OBJECT',
      properties: {
        start_date: { type: 'STRING', description: 'Week start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'Week end date YYYY-MM-DD' },
        employee_name: { type: 'STRING', description: 'Optional employee name filter' },
        store_name: { type: 'STRING', description: 'Optional store name filter (e.g. "Lynwood", "Azusa")' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_employees',
    description: 'Query employee roster: names, roles, stores, job titles from users and toast_employees.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Optional store name filter' },
        role: { type: 'STRING', description: 'Optional role filter (manager, supervisor, cashier, etc.)' }
      }
    }
  },
  {
    name: 'query_inventory',
    description: 'Query inventory items, recipes, menu items, costs. Items include purchase_unit_cost, quantity_per_unit (bag/box size auto-synced from QB Description), order_unit_description, unit_measure, and yield_percent.',
    parameters: {
      type: 'OBJECT',
      properties: {
        category: { type: 'STRING', description: 'Optional category filter (meat, produce, dairy, etc.)' },
        item_name: { type: 'STRING', description: 'Optional item name search' }
      }
    }
  },
  {
    name: 'query_ticket_packaging',
    description: 'Audit raw Toast tickets for all currently configured packaging rules by store and business date: tacos, Taco Plates, sopes, mulitas, quesadillas, tortas, burritos, nachos, platos, desayunos and desserts. Outer bags remain intentionally excluded until capacity rules exist.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Store name (partial match)' },
        business_date: { type: 'STRING', description: 'Business date YYYY-MM-DD' }
      },
      required: ['store_name', 'business_date']
    }
  },
  {
    name: 'query_feedback',
    description: 'Query customer feedback/Google reviews and internal employee feedback.',
    parameters: {
      type: 'OBJECT',
      properties: {
        start_date: { type: 'STRING', description: 'Start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'End date YYYY-MM-DD' },
        source: { type: 'STRING', description: 'Filter: google, internal, or all' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_stores',
    description: 'Get list of all stores with details.',
    parameters: { type: 'OBJECT', properties: {} }
  },
  {
    name: 'query_menu_recipes',
    description: 'Query Toast menu items (prices, names) and recipe ingredient details. Use for menu prices, combos, recipe ingredients.',
    parameters: {
      type: 'OBJECT',
      properties: {
        item_name: { type: 'STRING', description: 'Menu item or recipe name to search (partial match)' },
        group_name: { type: 'STRING', description: 'Menu group/category filter (e.g. Tacos, Burritos, Combos)' }
      }
    }
  },
  {
    name: 'query_checklists',
    description: 'Query assistant and manager checklists: completion counts, scores, dates, status.',
    parameters: {
      type: 'OBJECT',
      properties: {
        start_date: { type: 'STRING', description: 'Start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'End date YYYY-MM-DD' },
        store_name: { type: 'STRING', description: 'Optional store filter' },
        type: { type: 'STRING', description: 'Filter: assistant, manager, or all' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_violations_budgets',
    description: 'Query punch violations (overtime, missed breaks), weekly budgets, staff evaluations, and inspection comments.',
    parameters: {
      type: 'OBJECT',
      properties: {
        start_date: { type: 'STRING', description: 'Start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'End date YYYY-MM-DD' },
        data_type: { type: 'STRING', description: 'What to query: violations, budgets, evaluations, inspection_comments, or all' },
        store_name: { type: 'STRING', description: 'Optional store filter' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_product_mix',
    description: 'Query product mix (pmix) sales breakdown by menu item, and meat consumption history. Use for questions about which items sold most, meat usage.',
    parameters: {
      type: 'OBJECT',
      properties: {
        start_date: { type: 'STRING', description: 'Start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'End date YYYY-MM-DD' },
        store_name: { type: 'STRING', description: 'Optional store filter' },
        data_type: { type: 'STRING', description: 'pmix, meat, or all' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_forecast',
    description: 'Generate a detailed hourly sales and labor projection using Intelligence v3.2: clean eight-week exponential ticket baseline (excluding short/major holidays), volume-weighted average check, chain same-week YoY seasonal index blended 65/35 with prior-year YoY traffic, weekday-normalized holiday/eve lift ratios, deduplicated Event Intelligence, confidence range, and a normalized 6 AM–5:59 AM curve.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Store name filter (e.g. Lynwood, Huntington Park, South Gate)' },
        target_date: { type: 'STRING', description: 'Date YYYY-MM-DD' }
      },
      required: ['store_name', 'target_date']
    }
  },
  {
    name: 'calculate_breaks',
    description: 'Simulate and calculate California-compliant meal and rest breaks for all shifts of a store on a specific date, ensuring lunch and rests are outside peak hours and correctly spaced.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Store name filter' },
        target_date: { type: 'STRING', description: 'Date YYYY-MM-DD' }
      },
      required: ['store_name', 'target_date']
    }
  },
  {
    name: 'analyze_performance',
    description: 'Perform a deep operational real-time audit comparing actual vs target KPIs (Food Cost%, Labor Cost%, under/overstaffing deviations, punch violations) for a store and date range.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Store name filter' },
        start_date: { type: 'STRING', description: 'Start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'End date YYYY-MM-DD' }
      },
      required: ['store_name', 'start_date', 'end_date']
    }
  },
  {
    name: 'query_safe_counts',
    description: 'Query vault cash counts and safe history from safe_counts table. Includes bills, coins, drawer counts, and grand totals.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Optional store name filter' },
        start_date: { type: 'STRING', description: 'Start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'End date YYYY-MM-DD' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_prep_pace',
    description: 'Query meat preparation requests and cooking pace from preparador_requests and meat_consumption_history.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Optional store name filter' },
        start_date: { type: 'STRING', description: 'Start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'End date YYYY-MM-DD' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_inventory_orders',
    description: 'Query store inventory orders, statuses (draft/sent/received), QB Estimate numbers, reconciled QB Invoice numbers, and order line details from inventory_orders and inventory_order_lines.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Optional store name filter' },
        start_date: { type: 'STRING', description: 'Start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'End date YYYY-MM-DD' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_inventory_pilot_status',
    description: 'Query the Daily Warehouse Order automation status across all 15 Tacos Gavilan stores (active mode per store: auto_order_visible, assisted_2tier, shadow_blind, or off) and accuracy comparison sessions by business date.',
    parameters: {
      type: 'OBJECT',
      properties: {
        business_date: { type: 'STRING', description: 'Optional business date YYYY-MM-DD' },
        days_back: { type: 'NUMBER', description: 'Days to review when no exact date is supplied (default 7)' }
      }
    }
  },
  {
    name: 'execute_custom_sql',
    description: 'Run read-only PostgreSQL SELECT/WITH queries (aggregates, joins, filtered scalar lookups) with mandatory server-protection guardrails: LIMIT <= 200 max, 8s timeout, and zero SELECT * or unfiltered heavy JSONB/TOAST scans on large tables (pmix_daily_cache, dt_orders, dt_halfhour_stats, punches, meat_consumption_history, delivery_platform_orders, sales_daily_cache, phone_calls). Always project explicit scalar columns, filter by business_date/store_id, and include LIMIT <= 200.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query_text: { type: 'STRING', description: 'Read-only PostgreSQL SELECT/WITH query with explicit scalar columns and LIMIT <= 200 (e.g. SELECT id, name, code, has_drive_thru FROM stores WHERE is_active = true LIMIT 20)' }
      },
      required: ['query_text']
    }
  },
  {
    name: 'query_uniforms_stock',
    description: 'Query uniform inventory stock levels across all stores or a specific store.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Optional store name filter' }
      }
    }
  },
  {
    name: 'query_executive_uniforms_dashboard',
    description: 'Generate an executive summary of uniform operations: total inventory value, recent sales revenue, and missing cash from safe reconciliations.',
    parameters: {
      type: 'OBJECT',
      properties: {
        start_date: { type: 'STRING', description: 'Start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'End date YYYY-MM-DD' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_supervisor_mileage',
    description: 'Query supervisor mileage tracking logs (MilesIQ), total miles, rates, reimbursement dollar amounts, and HR submission statuses.',
    parameters: {
      type: 'OBJECT',
      properties: {
        start_date: { type: 'STRING', description: 'Start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'End date YYYY-MM-DD' },
        supervisor_name: { type: 'STRING', description: 'Optional supervisor name filter' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_supplier_prices',
    description: 'Query supplier items, prices, mappings, and price change history from suppliers, supplier_item_mappings, and supplier_price_history. Use for vendor cost questions, Viele & Sons SKUs, price inflation audits, or COGS packaging prices.',
    parameters: {
      type: 'OBJECT',
      properties: {
        supplier_name: { type: 'STRING', description: 'Optional supplier name filter (e.g. "Viele & Sons", "Sysco")' },
        sku: { type: 'STRING', description: 'Optional SKU filter (e.g. "BCLCO", "EP9PR", "ELDP22")' },
        search_text: { type: 'STRING', description: 'Optional keyword to search in descriptions or item names' }
      }
    }
  },
  {
    name: 'query_ronos_labor_audit',
    description: 'Query live labor compliance, NHP attendance policy (±3m punctuality vs Planner, authorized coverage call-in exemptions, Toast POS vs RONOS punch-repair discrepancies, 30m meal / 5th hour violations, salaried manager exemptions), broken timecards, overtime, and punch clock photos from RONOS API (Cingular HR) for any store or chain-wide.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Store name filter (e.g. "Lynwood", "Central", "Slauson", "Bodega", or "all" / "chain")' },
        week_id: { type: 'NUMBER', description: 'Optional work week ID' }
      }
    }
  },
  {
    name: 'calculate_cingular_payroll',
    description: 'Calculate and audit Cingular HR payroll across the 5 real evidence statuses (reconciled, estimated, requires_investigation, insufficient_data, error). Chain calculations use limited concurrency and explicitly report failed stores as partial results. Administrative supervisor amounts are included only when the exact Simplify HR paystub and native IDs are verified; pending relationships never add money, hours, rates, or markup.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Store name (e.g. "West Covina", "Lynwood", "Central", "Slauson", or "all" / "chain")' },
        week_ids: { type: 'ARRAY', items: { type: 'NUMBER' }, description: 'Array of 1 or 2 week IDs (e.g. [154246, 154247] for biweekly)' },
        is_biweekly: { type: 'BOOLEAN', description: 'Whether to calculate for biweekly period (2 weeks) or single week' }
      }
    }
  },
  {
    name: 'query_user_chat_history',
    description: 'Query past user conversations and questions asked in TEG Assistant. Use when the user asks "qué te pregunté ayer?", "recuerdas la consulta de...", or wants to search their past conversation topics.',
    parameters: {
      type: 'OBJECT',
      properties: {
        user_email: { type: 'STRING', description: 'User email to filter by' },
        search_query: { type: 'STRING', description: 'Optional text keyword to search in titles or messages' }
      }
    }
  },
  {
    name: 'query_accounting_packets',
    description: 'Query daily sales journal entries (accounting packets). Shows packet status, net sales, and journal totals by store and date.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Optional store name filter (e.g. "Azusa", "Lynwood")' },
        business_date: { type: 'STRING', description: 'Optional specific date YYYY-MM-DD' },
        status: { type: 'STRING', description: 'Optional status filter: pending, ready, reviewed, published, rejected' },
        days_back: { type: 'NUMBER', description: 'Number of days back to query (default 7)' },
      },
      required: []
    }
  },
  {
    name: 'query_viele_procurement',
    description: 'Query Viele & Sons procurement catalog (89 SKUs with photos & prices), per-store PAR levels, weekly order status, or recent Sage 100 PO orders with dual-invoice separation (sodas vs general supplies).',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Store name (e.g. "Lynwood", "South Gate", "Central")' },
        query_type: { type: 'STRING', description: 'Type of query: "catalog", "pars", or "orders"' },
        category: { type: 'STRING', description: 'Optional category filter for orders or catalog: "sodas" (Bag-in-Box syrups) or "general" (paper, packaging, supplies)' },
        search: { type: 'STRING', description: 'Optional search keyword for item code or description' },
        limit: { type: 'NUMBER', description: 'Optional result limit (default 20)' }
      }
    }
  },
  {
    name: 'check_system_health',
    description: 'Check live system health for Supabase (database latency, storage vs 8GB spend cap, active connections), Vercel (frontend status, latency), and the Drive-Thru Audio Mini PC Sentinel (CPU/SSD thermal °C, RAM, Uptime, Behringer UFO202-BK, Sabrent FTDI COM3, Dual-Lane Edge 50/50, dt-shadow recorder and peakL/peakR >= 0.88 square-wave audio capture clipping diagnostics). Can send an alert/report email via the Monitoring System if send_email is true.',
    parameters: {
      type: 'OBJECT',
      properties: {
        send_email: { type: 'BOOLEAN', description: 'Whether to send an immediate health summary email via the Monitoring System (default false)' }
      }
    }
  },
  {
    name: 'query_pnl_consolidated',
    description: 'Query Comparative Store-by-Store Profit & Loss (P&L) and Consolidated Chain EBITDA with differentiated Bodega markup elimination toggle (store vs corporate mode: ~0.833x on meats [50/60], 0.90x on other Bodega food, 1.00x on external Packaging — never discounting external packaging). Includes day-coverage projection guards on food_cost_daily_cache and $20.00/hr CA Fast Food min-wage fallback. Shows Net Sales, Food Cost, Direct Labor, Prime Cost (Food + Direct Labor), Packaging & Disposables, Payroll Taxes & Benefits (12% est.), Operating Expenses, Shared Marketing, and EBITDA.',
    parameters: {
      type: 'OBJECT',
      properties: {
        start_date: { type: 'STRING', description: 'Start date YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'End date YYYY-MM-DD' },
        bodega_mode: { type: 'STRING', description: 'Mode: "store" (shows store transfer cost as billed by Bodega, default — matches /admin/pnl UI) or "corporate" (eliminates differentiated internal Bodega markup: ~0.833x meats / 0.90x other Bodega food / 1.00x external packaging)' },
        store_name: { type: 'STRING', description: 'Optional store name filter (e.g. "Lynwood", "Central"). Omit for chain-wide P&L.' }
      },
      required: ['start_date', 'end_date']
    }
  },
  {
    name: 'query_portion_control_alerts',
    description: 'Query Carne Asada ($60/10lb bag Store, $50/10lb Bodega) and 8-meat physical vs POS theoretical portion control alerts, 24h mandatory manager SLA overdue alerts, progressive employee Strikes (Strike 1 Warning + Scale, Strike 2 Suspension, Strike 3 Mandatory Expulsion / Termination), pending mandatory expulsions, AM vs PM shift attribution, and 5:00 PM shift handover bag counts.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Optional store name filter (e.g. "Lynwood", "Slauson", "Santa Ana"). Omit for all 15 stores.' },
        meat_key: { type: 'STRING', description: 'Optional meat filter: "asada", "pastor", "pollo", "cabeza", "lengua", "carnitas", "buche", "chorizo".' },
        employee_name: { type: 'STRING', description: 'Optional employee name filter to look up their progressive portion Strikes (180d) and expulsion status.' },
        only_expulsions: { type: 'BOOLEAN', description: 'Optional: set true to filter specifically for Strike 3 mandatory expulsions / terminations.' },
        status: { type: 'STRING', description: 'Optional status filter: "active" (open/acknowledged/coached/verified, default), "overdue", "all", or "resolved".' },
        start_date: { type: 'STRING', description: 'Optional start date YYYY-MM-DD (defaults to 30 days ago LA business date).' },
        end_date: { type: 'STRING', description: 'Optional end date YYYY-MM-DD (defaults to today LA business date).' }
      }
    }
  },
  {
    name: 'query_executive_theoretical_vs_physical',
    description: 'Query the Executive Dishes Sold & Theoretical vs. Actual Physical Consumption report (/admin/food-cost/teorico-vs-fisico): reconciles all 10 Toast POS menu families sold (Tacos, Burritos, Quesadillas, Mulitas, Sopes, Tortas, Plates/Breakfast/Nachos, Party Trays/Lbs, Sides/Extras, Aguas/Drinks/Desserts) against recipe theoretical spend and real physical leftover usage (Opening Leftover + QBO Warehouse Deliveries ± Transfers − Post-Closing Leftover) in both Store USD and Bodega USD across all 8 meats and daily kitchen items.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_id: { type: 'STRING', description: 'Store ID (1..16), store name (e.g. "Lynwood", "Santa Ana"), or "all" for all 15 stores (default "all").' },
        start_date: { type: 'STRING', description: 'Start business date YYYY-MM-DD (capped at <= 35 days for "all" stores or <= 65 days for a single store; defaults to 1 closed business day — same as end_date).' },
        end_date: { type: 'STRING', description: 'End business date YYYY-MM-DD (defaults to yesterday LA closed business date).' }
      }
    }
  },
  {
    name: 'query_upcoming_events',
    description: 'Query upcoming sports games (SoFi Stadium, Dodger Stadium, Crypto.com, BMO), concerts (Hollywood Bowl, The Forum), festivals, Hispanic cultural events, holidays, and their distance-adjusted sales impact for Tacos Gavilan stores from the event_intelligence database.',
    parameters: {
      type: 'OBJECT',
      properties: {
        target_date: { type: 'STRING', description: 'Optional specific date YYYY-MM-DD. If omitted, queries all upcoming events in the next 14 days.' },
        store_name: { type: 'STRING', description: 'Optional store name to calculate distance-adjusted impact for that specific location.' }
      }
    }
  },
  {
    name: 'query_store_transfers',
    description: 'Consultar el registro de Traslados de Mercancía entre Sucursales (/inventory/transfers, public.inventory_store_transfers): vales multi-producto, folios TR-*, pendientes por confirmar, confirmados, rechazados, quién transportó y balance contable inter-sucursal en USD (Precio Tienda).',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Nombre o número opcional de la sucursal (ej. "Lynwood", "Santa Ana", "14")' },
        status: { type: 'STRING', description: 'Filtro opcional de estado: "pending", "confirmed", "rejected" o "all" (por defecto "all")' },
        start_date: { type: 'STRING', description: 'Fecha inicial YYYY-MM-DD (por defecto últimos 30 días)' },
        end_date: { type: 'STRING', description: 'Fecha final YYYY-MM-DD (por defecto hoy)' }
      }
    }
  },
  {
    name: 'query_viele_orders',
    description: 'Consultar órdenes de compra, números de confirmación Sage 100 (Wxxxxxx), facturas gemelas (sodas e insumos generales), cantidades, totales y estado de conciliación. No afirmar que una orden está confirmada si su status es reconciliation_required.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Nombre o fragmento del nombre de la sucursal (ej: "Lynwood", "Hollywood", "Central", "Downey")' },
        start_date: { type: 'STRING', description: 'Fecha de orden inicial YYYY-MM-DD' },
        end_date: { type: 'STRING', description: 'Fecha de orden final YYYY-MM-DD' },
        order_number: { type: 'STRING', description: 'Número de orden de compra oficial de Sage 100 (ej: "W149964")' }
      }
    }
  },
  {
    name: 'query_grubhub_audit',
    description: 'Ejecutar auditoría de integración Grubhub en tiempo real: escanea las 15 tiendas contra Toast API, reporta órdenes Grubhub, Net Sales, descuentos promocionales, impuestos marketplace, y valida la Ecuación Contable (Net + Tax = Payments). Útil para verificar la actualización de precios/descuentos automáticos de Grubhub.',
    parameters: {
      type: 'OBJECT',
      properties: {
        business_date: { type: 'STRING', description: 'Fecha de negocio a auditar en formato YYYY-MM-DD (ej: "2026-09-29"). Si se omite, audita el día de negocio cerrado más reciente.' }
      }
    }
  },
  {
    name: 'query_quickbooks_bills',
    description: 'EXCLUSIVO ADMIN: Consultar facturas (Invoices) de La Bodega Central o Viele & Sons (Wholesail/ClearNine) y su estado de Bills en QuickBooks Online (/admin/crear-bills). Muestra facturas pendientes de bill o ya registradas, montos, sucursales, splits GL, conexión Wholesail vs ClearNine y números de bill creados.',
    parameters: {
      type: 'OBJECT',
      properties: {
        provider: { type: 'STRING', description: 'Proveedor a consultar: "warehouse" (La Bodega Central) o "viele" (Viele & Sons / Wholesail). Por defecto "warehouse".' },
        store_name: { type: 'STRING', description: 'Nombre opcional de la sucursal (ej: "Azusa", "LA Broadway", "Lynwood", "South Gate")' },
        status: { type: 'STRING', description: 'Filtro de estado: "pending" (pendientes de bill), "created" (con bill ya creado), o "all" (todas)' },
        start_date: { type: 'STRING', description: 'Fecha inicial opcional en formato YYYY-MM-DD (por defecto últimos 45 días LA; rango máximo 366 días).' },
        end_date: { type: 'STRING', description: 'Fecha final opcional en formato YYYY-MM-DD (por defecto hoy LA).' },
        limit: { type: 'NUMBER', description: 'Límite de resultados a consultar (por defecto 30, máximo 100)' }
      }
    }
  },
  {
    name: 'query_order_ready_board',
    description: 'Consulta el estado en vivo del Order Ready Board (órdenes listas y en preparación, canales For Here / To Go) y la auditoría en tiempo real de uso de tabletas de cocina y bocinas AI (Playback ACK, Mute, en línea) para una o todas las sucursales.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_code: { type: 'STRING', description: 'Código de la sucursal (ej: "LYNWOOD", "SLAUSON", "LACENTRAL", "WCOVINA"). Si se omite, devuelve el resumen de las 15 sucursales.' },
        minutes: { type: 'NUMBER', description: 'Ventana de tiempo en minutos hacia atrás para órdenes activas en pantalla (por defecto 45 min).' },
        range: { type: 'STRING', description: 'Ventana de auditoría de uso de tabletas y bocinas AI: "today" (hoy desde 6:00 AM PT, por defecto), "7d" (últimos 7 días) o "live" (solo órdenes recientes).' }
      }
    }
  },
  {
    name: 'query_maintenance_logs',
    description: 'Query external contractor and equipment maintenance service records, repairs, hood cleanings, grease trap pumpings, and pest control visits across Tacos Gavilan stores.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Optional store name filter (e.g. "Lynwood", "Slauson")' },
        category: { type: 'STRING', description: 'Optional category (hood_cleaning, refrigeration, grease_trap, pest_control, cooking_equipment, plumbing, electrical, power_washing, general)' },
        status: { type: 'STRING', description: 'Optional status filter (completed, pending_parts, follow_up_needed)' },
        limit: { type: 'NUMBER', description: 'Max number of logs to return (default 10)' }
      }
    }
  },
  {
    name: 'query_mobile_orders',
    description: 'Consultar órdenes históricas en public.app_orders y el estado de Tacos Gavilan App (com.tacosgavilan.mobile: paridad funcional entre V1 /app/v1 y V2 modularizada en components/customer-app-v2/* con /api/mobile/menu, bolsa, quote, autocompletado, rastreo, Google Maps, Email/SMS OTP, Camino 1 /api/mobile/doordash/checkout-session y respaldo order.online en las 15 sucursales).',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Nombre o fragmento de la sucursal (ej: "Lynwood", "Slauson", "Central")' },
        channel: { type: 'STRING', description: 'Filtro por canal: "PICKUP", "DELIVERY", o "ALL"' },
        kitchen_status: { type: 'STRING', description: 'Filtro por estado de cocina: "HOLDING", "FIRED", "PREPARING", "READY", "COMPLETED", "CANCELLED"' },
        payment_status: { type: 'STRING', description: 'Filtro por estado de pago: "PENDING_PAYMENT", "AUTHORIZED", "PAID", "PAYMENT_FAILED", "REFUNDED"' },
        limit: { type: 'NUMBER', description: 'Límite de órdenes a consultar (por defecto 20)' }
      }
    }
  },
  {
    name: 'query_delivery_handoffs',
    description: 'Consultar el resumen operativo de Entrega Blindada sin exponer PINs: pendientes, listas y liberadas, plataforma, verificación y excepciones.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_id: { type: 'NUMBER', description: 'ID numérico opcional de sucursal.' },
        status: { type: 'STRING', description: 'PENDING_MATCH, PACKED_AND_SEALED, DELIVERED o ALL.' },
        limit: { type: 'NUMBER', description: 'Máximo 50 registros; por defecto 20.' }
      }
    }
  },
  {
    name: 'query_training_academy',
    description: 'Consultar los módulos de entrenamiento SOP en 4 días (videos reales con voz masculina Orus y gramajes en oz) y el progreso/códigos temporales de 4 días (TG-XXXX) de los nuevos empleados inscritos en la Academia de Entrenamiento Tacos Gavilan.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Filtro opcional de sucursal.' },
        position_code: { type: 'STRING', description: 'Filtro opcional de estación (ej. BURRITOS, CARNES, TACOS, TORTAS/QUESADILLAS).' }
      }
    }
  },
  {
    name: 'query_delivery_reconciliation',
    description: 'Consultar la conciliación financiera bidireccional orden por orden (Toast POS ↔ Plataformas: Pagadas y Cuadradas, Pagadas de Menos, En Toast y NO en Plataforma en tiendas sincronizadas, En Plataforma y NO en Toast con candidato único Toast #NNN, y en tránsito CONCILIATED_NEXT_PAYOUT), cortes bancarios (payouts con importes contables reales computePayoutAccountingAmounts paridad Tab 4a/4b y desglose de órdenes incluidas por póliza QBO), impuestos (Sales Tax entregado por DoorDash/Grubhub vs retenido por Uber Eats) y disputas/reembolsos entre Toast POS y DoorDash, Uber Eats y Grubhub (/admin/conciliar-delivery). Excluye eventos $0.00 sin pérdida real y reporta por separado el importe original disputado, lo recuperado VERIFICADO (crédito en settlement posterior), pérdidas cerradas no recuperadas (ACCEPTED_LOSS/REJECTED) y el saldo pendiente real.',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_id: { type: 'NUMBER', description: 'ID numérico opcional de sucursal (1-16).' },
        platform: { type: 'STRING', description: 'DOORDASH, UBER_EATS, GRUBHUB o ALL.' },
        status: { type: 'STRING', description: 'MATCHED, AMOUNT_MISMATCH, TAX_MISMATCH, REFUNDED_OR_DISPUTED, MISSING_IN_PLATFORM, MISSING_IN_TOAST o ALL.' },
        limit: { type: 'NUMBER', description: 'Máximo 50 registros; por defecto 20.' }
      }
    }
  },
  {
    name: 'query_phone_agent_status',
    description: 'Consultar el estado de la Contestadora IA Multi-Sucursal (15 tiendas) en /admin/llamadas: configuración por tienda (Spectrum Business fijo vs Celular Android AT&T), reglas de la Base de Conocimiento Editable (phone_knowledge_base), llamadas recientes atendidas por la IA (phone_calls) y recados prioritarios pendientes para gerentes (phone_callback_requests).',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Filtro opcional de sucursal.' }
      }
    }
  },
  {
    name: 'query_bean_cooking_logs',
    description: 'Consultar los tiempos oficiales bloqueados (bean_timer_presets: Frijoles de la Olla = 11:00 min y Frijoles Enteros = 12:00 min), canales T1–T4 activos en cocción o alarma y el historial de tandas cocinadas y segundos de sobrecocción (overtime_seconds) en bean_cooking_logs del Temporizador Digital Cooper TFS4 en Tableta 2 de Cocina Trasera (/inventory/preparador/bodega).',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_name: { type: 'STRING', description: 'Filtro opcional de sucursal (ej. "Lynwood", "Slauson", "Central").' },
        business_date: { type: 'STRING', description: 'Fecha laboral YYYY-MM-DD (regla 6:00 AM America/Los_Angeles). Si se omite, consulta la fecha laboral actual.' },
        status: { type: 'STRING', description: 'Filtro opcional de estado: RUNNING, ALARMING, COMPLETED, CANCELLED o ALL.' },
        limit: { type: 'NUMBER', description: 'Máximo de registros históricos (por defecto 30, máx 100).' }
      }
    }
  },
  {
    name: 'get_kore_drivethru_simulations',
    description: 'Consultar en solo lectura el historial de simulaciones de voz de Kore Drive-Thru (/drive-thru pestaña "Kore IA", dt_kore_sim_sessions: Gemini Live gemini-4-live con respaldo gemini-3.8-live, voz Kore, estado analyzed_at, intervenciones de cajera por headset A1 / COM3 CTS order_json.cashierIntervention, ruteo Ventana 1 comida vs Ventana 2 repartidores driver_pickup, total hablado bajo solicitud del cliente spoken_total_es/spoken_total_en, alertas de Coffee > 7 condimentos y Empaque separado) y su Aprendizaje Continuo Bidireccional en Tiempo Real vía after() + cron nocturno 3×/día (29 5,8,11 * * * UTC) con Llamadas (dt_kore_learning_items <-> phone_learning_items <-> phone_knowledge_base) en las 6 sucursales con Drive-Thru (#3 West Covina, #6 LA Central, #10 La Puente, #12 Norwalk, #14 Lynwood y #15 South Gate).',
    parameters: {
      type: 'OBJECT',
      properties: {
        store_id: { type: 'NUMBER', description: 'ID numérico opcional de la sucursal (stores.id, ej. 14 para Lynwood, 6 para LA Central).' },
        store_name: { type: 'STRING', description: 'Nombre opcional de la sucursal (ej. "Lynwood", "West Covina", "Central").' },
        outcome: { type: 'STRING', description: 'Filtro opcional de resultado: confirmed, cancelled o abandoned.' },
        limit: { type: 'NUMBER', description: 'Máximo de simulaciones recientes a devolver (por defecto 20, máx 50).' }
      }
    }
  },
  {
    name: 'query_connected_devices',
    description: 'EXCLUSIVO ADMIN. Consultar en solo lectura el Registro Global de Dispositivos Conectados (/admin/dispositivos) de Tacos Gavilan: resumen agregado (total, en línea en últimos 10 min, activos hoy, sesiones, logins, usuarios únicos, confianza, dispositivos bloqueados y desgloses por categoría/SO/superficie vía get_device_telemetry_summary), listado acotado de dispositivos físicos registrados (incluyendo estado de bloqueo is_blocked y última revocación force_logout_after) y bitácora reciente de ingresos/sesiones en horario California (corte 6:00 AM, turno AM/PM 5:00 PM).',
    parameters: {
      type: 'OBJECT',
      properties: {
        only_online: { type: 'BOOLEAN', description: 'Si es true, devuelve solo dispositivos actualmente en línea (activos en los últimos 10 minutos).' },
        store_code: { type: 'STRING', description: 'Código o nombre opcional de sucursal (ej. "LYNWOOD", "AZUSA", "HPARK", "BODEGA", "Lynwood", "Huntington Park", o "UNASSIGNED").' },
        user_search: { type: 'STRING', description: 'Búsqueda opcional por nombre o correo de usuario o etiqueta personalizada del dispositivo.' },
        days: { type: 'NUMBER', description: 'Ventana de días para métricas y bitácora de accesos recientes (1 a 90, por defecto 30).' },
        limit: { type: 'NUMBER', description: 'Máximo de dispositivos a listar (1 a 25, por defecto 15).' }
      }
    }
  }
]

// ── Tool Executor ──
export async function executeTool(name: string, rawArgs: any, viewerUser?: any): Promise<string> {
  try {
    if (viewerUser?.role === 'planificador' || viewerUser?.role === 'employee') {
      return 'Access denied for this role.'
    }
    const args: any = { ...(rawArgs || {}) }
    if (args.date_from && !args.start_date) args.start_date = args.date_from
    if (args.date_to && !args.end_date) args.end_date = args.date_to
    if ((args.sql_query || args.query) && !args.query_text) args.query_text = args.sql_query || args.query

    const toolsRequiringDateRange = new Set([
      'query_sales',
      'query_food_cost',
      'query_labor',
      'query_violations_budgets',
      'query_product_mix',
      'analyze_performance',
      'query_pnl_consolidated',
      'query_portion_control_alerts',
    ])
    if (toolsRequiringDateRange.has(name)) {
      const todayStr = getBusinessDateLA()
      const thirtyDaysAgoStr = addDaysIso(todayStr, -30)
      if (!args.start_date) args.start_date = thirtyDaysAgoStr
      if (!args.end_date) args.end_date = todayStr
    }

    switch (name) {
      case 'query_maintenance_logs': return await queryMaintenanceLogs(args)
      case 'query_store_transfers': return await queryStoreTransfersTool(args)
      case 'query_viele_orders': return await queryVieleOrders(args)
      case 'query_pnl_consolidated': return await queryPnlConsolidatedTool(args)
      case 'query_portion_control_alerts': return await queryPortionControlAlertsTool(args)
      case 'query_executive_theoretical_vs_physical': return await queryExecutiveTheoreticalVsPhysicalTool(args, viewerUser)
      case 'check_system_health': return await checkSystemHealthTool(args)
      case 'calculate_cingular_payroll': return await calculateCingularPayrollTool(args)
      case 'query_ronos_labor_audit': return await queryRonosLaborAudit(args)
      case 'query_supplier_prices': return await querySupplierPrices(args)
      case 'query_supervisor_mileage': return await querySupervisorMileage(args)
      case 'query_sales': return await querySales(args)
      case 'compare_sales_periods': return await compareSalesPeriods(args)
      case 'query_food_cost': return await queryFoodCost(args)
      case 'query_labor': return await queryLabor(args)
      case 'query_inspections': return await queryInspections(args)
      case 'query_discounts': return await queryDiscounts(args)
      case 'query_schedules': return await querySchedules(args)
      case 'query_employees': return await queryEmployees(args)
      case 'query_inventory': return await queryInventory(args)
      case 'query_ticket_packaging': return await queryTicketPackaging(args)
      case 'query_feedback': return await queryFeedback(args)
      case 'query_stores': return await queryStores()
      case 'query_menu_recipes': return await queryMenuRecipes(args)
      case 'query_checklists': return await queryChecklists(args)
      case 'query_violations_budgets': return await queryViolationsBudgets(args)
      case 'query_product_mix': return await queryProductMix(args)
      case 'query_forecast': return await queryForecast(args)
      case 'query_upcoming_events': return await queryUpcomingEvents(args)
      case 'calculate_breaks': return await calculateBreaks(args)
      case 'analyze_performance': return await analyzePerformance(args)
      case 'query_safe_counts': return await querySafeCounts(args)
      case 'query_prep_pace': return await queryPrepPace(args)
      case 'query_inventory_orders': return await queryInventoryOrders(args)
      case 'query_inventory_pilot_status': return await queryInventoryPilotStatus(args)
      case 'execute_custom_sql': return await executeCustomSql(args, viewerUser)
      case 'query_uniforms_stock': return await queryUniformsStock(args)
      case 'query_executive_uniforms_dashboard': return await queryExecutiveUniformsDashboard(args)
      case 'query_user_chat_history': return await queryUserChatHistory(args)
      case 'query_accounting_packets': return await queryAccountingPackets(args)
      case 'query_viele_procurement': return await queryVieleProcurement(args)
      case 'query_grubhub_audit': return await queryGrubhubAudit(args)
      case 'query_order_ready_board': return await queryOrderReadyBoardTool(args)
      case 'query_quickbooks_bills': return await queryQuickbooksBillsTool(args, viewerUser)
      case 'query_mobile_orders': return await queryMobileOrdersTool(args)
      case 'query_delivery_handoffs': return await queryDeliveryHandoffs(args)
      case 'query_delivery_reconciliation': return await queryDeliveryReconciliationTool(args)
      case 'query_training_academy': return await queryTrainingAcademyTool(args)
      case 'query_phone_agent_status': return await queryPhoneAgentStatusTool(args, viewerUser)
      case 'query_bean_cooking_logs': return await queryBeanCookingLogsTool(args)
      case 'get_kore_drivethru_simulations': return await getKoreDrivethruSimulationsTool(args, viewerUser)
      case 'query_connected_devices': return await queryConnectedDevicesTool(args, viewerUser)
      default: return `Tool "${name}" not found.`
    }
  } catch (e: any) {
    return `Error executing ${name}: ${e.message}`
  }
}

async function queryDeliveryHandoffs(args: any): Promise<string> {
  const limit = Math.min(50, Math.max(1, Number(args?.limit) || 20))
  let query = supabaseAdmin
    .from('delivery_packing_audits')
    .select('store_id, toast_display_number, platform, customer_name, status, quick_checks, confirmed_bag_count, risk_level, evidence_policy, courier_verification_method, live_pickup_confirmed, packer_ronos_name, handed_by_ronos_name, packed_at, handed_at')
    .order('created_at', { ascending: false })
    .limit(limit)

  if (Number(args?.store_id) > 0) query = query.eq('store_id', Number(args.store_id))
  if (args?.status && args.status !== 'ALL') query = query.eq('status', String(args.status))

  const { data, error } = await query
  if (error) throw error
  const rows = data || []
  const counts = rows.reduce((acc: Record<string, number>, row: any) => {
    acc[row.status] = (acc[row.status] || 0) + 1
    return acc
  }, {})
  const detail = rows.map((row: any) =>
    `- Tienda ${row.store_id} | #${row.toast_display_number} | ${row.platform} | ${row.status} | bolsas ${row.confirmed_bag_count || 1} | verificación ${row.courier_verification_method || 'pendiente'} | recogida en vivo ${row.live_pickup_confirmed ? 'sí' : 'no'}`
  )
  return `Entrega Blindada: ${rows.length} registro(s). ${Object.entries(counts).map(([status, count]) => `${status}: ${count}`).join(' | ') || 'Sin actividad'}\n${detail.join('\n')}`
}

async function queryDeliveryReconciliationTool(args: any): Promise<string> {
  const limit = Math.min(50, Math.max(1, Number(args?.limit) || 20))
  let query = supabaseAdmin
    .from('delivery_platform_orders')
    .select('store_id, platform, business_date, platform_order_id, payout_reference_id, payout_date, transaction_type, toast_display_number, toast_net_sales, toast_tax, toast_expected_gross, platform_subtotal, platform_tax_paid_to_merchant, platform_gross_receivable, commission_fee, delivery_fee, processing_fee, error_charge, adjustment_amount, net_payout, gross_diff, reconciliation_status, is_disputed, dispute_status, dispute_amount, dispute_notes, raw_payload')
    .order('business_date', { ascending: false })
    .limit(limit)

  if (Number(args?.store_id) > 0) query = query.eq('store_id', Number(args.store_id))
  if (args?.platform && args.platform !== 'ALL') query = query.eq('platform', String(args.platform))
  if (args?.status && args.status !== 'ALL') query = query.eq('reconciliation_status', String(args.status))

  let payoutQuery = supabaseAdmin
    .from('delivery_platform_payouts')
    .select('store_id, platform, payout_reference_id, period_start, period_end, payout_date, orders_count, subtotal_sales, tax_collected, tax_remitted_by_platform, tax_paid_to_merchant, platform_gross_receivable, commission_fees, delivery_fees, processing_fees, marketing_fees, error_charges, adjustments_amount, net_payout_amount, toast_matched_orders_count, toast_expected_gross, gross_variance, raw_payload')
    .order('period_end', { ascending: false })
    .limit(15)

  if (Number(args?.store_id) > 0) payoutQuery = payoutQuery.eq('store_id', Number(args.store_id))
  if (args?.platform && args.platform !== 'ALL') payoutQuery = payoutQuery.eq('platform', String(args.platform))

  const [{ data, error }, { data: payoutsData }] = await Promise.all([query, payoutQuery])
  if (error) throw error
  const rows = data || []
  const payouts = payoutsData || []

  // Disputas y cortes: misma fuente contable que Tab 4a/4b y clasificacion de perdidas cerradas / $0.00
  const {
    computePayoutAccountingAmounts,
    evaluateDisputeRecovery,
    buildRecoverySettlementIndex,
    getOrderRecoveryPayoutRefs,
    isClosedUnrecoveredDisputeStatus,
    isZeroImpactDisputeOrder,
  } = await import('./delivery-reconciliation')

  const payoutLines = payouts.map((p: any) => {
    const acct = computePayoutAccountingAmounts(p)
    return `- Corte #${p.payout_reference_id} (${p.period_start} → ${p.period_end}) | Tienda #${p.store_id} | ${p.platform} | (+) Bruto Contable: $${acct.receivableCredit.toFixed(2)} | (-) Comisiones: $${acct.totalFees.toFixed(2)} | (±) Errores/Reemb: $${acct.rawErrAdj.toFixed(2)} | (=) Depósito Neto: $${acct.netPayout.toFixed(2)} | Toast Auditado: $${Number(p.toast_expected_gross || 0).toFixed(2)} (${p.toast_matched_orders_count || 0} órd.)`
  })

  const recoveryRefs = Array.from(new Set(rows.flatMap((r: any) => getOrderRecoveryPayoutRefs(r))))
  let recoveryPayouts: any[] = []
  if (recoveryRefs.length > 0) {
    const { data: recData, error: recErr } = await supabaseAdmin
      .from('delivery_platform_payouts')
      .select('store_id, platform, payout_reference_id, payout_date, period_start, period_end, raw_payload')
      .in('payout_reference_id', recoveryRefs.slice(0, 200))
    if (recErr) throw recErr
    recoveryPayouts = recData || []
  }
  const recoveryCtx = { settlementPayouts: buildRecoverySettlementIndex(recoveryPayouts) }
  const lines = rows.map((r: any) => {
    const base = `- ${r.business_date} | Tienda #${r.store_id} | ${r.platform} | Orden #${r.platform_order_id} (Toast #${r.toast_display_number || '-'} • Corte #${r.payout_reference_id || '-'}) | Toast Esperado: $${Number(r.toast_expected_gross || 0).toFixed(2)} | Plat Bruto: $${Number(r.platform_gross_receivable || 0).toFixed(2)} | Neto Pagado: $${Number(r.net_payout || 0).toFixed(2)} | Diff: $${Number(r.gross_diff || 0).toFixed(2)} | ${r.reconciliation_status}`
    if (isZeroImpactDisputeOrder(r)) return base
    const ev = evaluateDisputeRecovery(r, recoveryCtx)
    if (!ev.isDisputed) return base
    const credits = ev.recoveryCredits
      .map((c: any) => `${c.verified ? '✅' : '⏳'} #${c.payout_reference_id} $${Number(c.amount || 0).toFixed(2)}`)
      .join(', ')
    const isClosedLoss = isClosedUnrecoveredDisputeStatus(r.dispute_status)
    const statusDesc = isClosedLoss ? `CERRADA_NO_RECUPERADA (${r.dispute_status})` : r.dispute_status
    return `${base} | Disputa ${statusDesc}: original ${ev.originalAmountVerified ? `$${ev.originalDeductionAbs.toFixed(2)}` : 'no comprobado'} • recuperado verificado $${ev.verifiedRecoveredAmount.toFixed(2)} • ${isClosedLoss ? 'pérdida aceptada' : 'pendiente'} $${ev.unrecoveredAmount.toFixed(2)} (${ev.recoveryClassification})${credits ? ` • créditos: ${credits}` : ''}`
  })
  return `Conciliación Delivery (/admin/conciliar-delivery):\n### Cortes Semanales (${payouts.length}):\n${payoutLines.join('\n') || 'Sin cortes'}\n\n### Órdenes (${rows.length}):\n${lines.join('\n') || 'Sin órdenes'}`
}

// ── Store map helper (shared) ──
function normText(s: string): string {
  return (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
}

async function getStoreMaps() {
  const { data: stores } = await supabaseAdmin.from('stores').select('id, name, code, external_id')
  const idToName: Record<string, string> = {}
  const nameToId: Record<string, string> = {}
  const nameToExtId: Record<string, string> = {}
  ;(stores || []).forEach(s => {
    const n = clean(s.name)
    idToName[s.id] = n
    idToName[String(s.id)] = n
    if (s.external_id) {
      idToName[s.external_id] = n
      nameToExtId[n.toLowerCase()] = String(s.external_id)
      nameToExtId[normText(n)] = String(s.external_id)
    }
    nameToId[n.toLowerCase()] = String(s.id)
    nameToId[normText(n)] = String(s.id)
  })
  return { idToName, nameToId, nameToExtId, stores: stores || [] }
}

async function resolveStoreByName(storeName: string): Promise<{ id: number; idStr: string; externalId: string; name: string } | null> {
  if (!storeName) return null
  const { stores } = await getStoreMaps()
  const rawTrim = String(storeName).trim()
  if (!rawTrim || rawTrim.toLowerCase() === 'all') return null

  const toResult = (m: any) => ({
    id: Number(m.id),
    idStr: String(m.id),
    externalId: String(m.external_id || m.id),
    name: clean(m.name),
  })

  // 1) Exact external_id, exact numeric ID, or leading "#<id>" (e.g. "#6 LA Central", "#14 Lynwood", "6")
  const rawLower = rawTrim.toLowerCase()
  const byExactIdOrGuid = stores.find(
    (s: any) =>
      String(s.id) === rawTrim ||
      (s.external_id && String(s.external_id).toLowerCase() === rawLower) ||
      (s.code && String(s.code).toLowerCase() === rawLower)
  )
  if (byExactIdOrGuid) return toResult(byExactIdOrGuid)

  const hashNumMatch = rawTrim.match(/^#\s*(\d{1,2})\b/)
  if (hashNumMatch) {
    const byHashId = stores.find((s: any) => Number(s.id) === Number(hashNumMatch[1]))
    if (byHashId) return toResult(byHashId)
  }

  // 2) Customer-facing Los Angeles intersection names (lib/customer-store-names.ts)
  const q = normText(rawTrim)
  if (q.includes('slauson')) {
    const slauson = stores.find((s: any) => Number(s.id) === 7 || normText(clean(s.name)).includes('slauson'))
    if (slauson) return toResult(slauson)
  }
  if (q.includes('central') || q.includes('washington')) {
    const central = stores.find((s: any) => Number(s.id) === 6 || normText(clean(s.name)).includes('central'))
    if (central) return toResult(central)
  }
  if (q.includes('vernon') || q.includes('broadway')) {
    const broadway = stores.find((s: any) => Number(s.id) === 5 || normText(clean(s.name)).includes('broadway'))
    if (broadway) return toResult(broadway)
  }

  // 3) Normalized name / bidirectional match (sorted by longest store name first)
  const qStripped = q
    .replace(/^#?\d+\s+/, '')
    .replace(/^tacos\s+(?:el\s+)?gavilan\s+/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  const sortedStores = [...stores].sort((a: any, b: any) => clean(b.name).length - clean(a.name).length)
  const matched = sortedStores.find((s: any) => {
    const sNorm = normText(clean(s.name)).replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim()
    const cNorm = s.code ? normText(s.code) : ''
    if (!sNorm) return false
    return (
      sNorm.includes(qStripped) ||
      (sNorm.length >= 4 && qStripped.includes(sNorm)) ||
      (cNorm && cNorm === qStripped)
    )
  })
  if (!matched) return null
  return toResult(matched)
}

async function getStoreExtIdsByName(storeName: string): Promise<string[]> {
  const { stores } = await getStoreMaps()
  const sn = normText(storeName)
  return stores
    .filter(s => normText(clean(s.name)).includes(sn) || (s.code && normText(s.code).includes(sn)))
    .map(s => String(s.external_id || s.id))
}

// ── Maintenance Logs Tool ──
async function queryMaintenanceLogs(args: any): Promise<string> {
  const { store_name, category, status, limit = 10 } = args || {}
  try {
    let query = supabaseAdmin
      .from('maintenance_service_logs')
      .select('*')
      .order('service_date', { ascending: false })
      .limit(limit)

    if (category) query = query.eq('category', category)
    if (status) query = query.eq('status', status)

    const { data: logs, error } = await query
    if (error) return `Error consultando bitácora de mantenimiento: ${error.message}`
    if (!logs || logs.length === 0) return 'No se encontraron registros de mantenimiento en la bitácora.'

    const { idToName } = await getStoreMaps()

    let filtered = logs
    if (store_name) {
      const q = normText(store_name)
      filtered = logs.filter(l => {
        const name = normText(idToName[l.store_id] || '')
        return name.includes(q)
      })
    }

    if (filtered.length === 0) return `No se encontraron registros de mantenimiento para "${store_name}".`

    const lines = filtered.map(l => {
      const stName = idToName[l.store_id] || `Tienda ${l.store_id}`
      const costStr = l.cost_estimate ? ` • $${Number(l.cost_estimate).toFixed(2)} USD` : ''
      return `- **${l.service_date}** | **${stName}** | **${l.company_name}** (${l.technician_name}) | Categ: ${l.category} | Equipo: ${l.area_equipment} | ${l.work_description} [Status: ${l.status}] | Validó: ${l.manager_name}${costStr}`
    })

    return `### Bitácora de Mantenimiento y Proveedores (${filtered.length} registros):\n${lines.join('\n')}`
  } catch (err: any) {
    return `Error ejecutando consulta de mantenimiento: ${err.message}`
  }
}

async function getStoreIdsByName(storeName: string): Promise<number[]> {
  const { stores } = await getStoreMaps()
  const sn = normText(storeName)
  return stores
    .filter(s => normText(clean(s.name)).includes(sn) || (s.code && normText(s.code).includes(sn)))
    .map(s => Number(s.id))
}

// ── 1. Sales ──
async function querySales(args: any): Promise<string> {
  const pageSize = 1000
  let allRows: any[] = []
  for (let offset = 0; offset < 10000; offset += pageSize) {
    let query = supabaseAdmin
      .from('sales_daily_cache')
      .select('business_date, store_name, net_sales, order_count, labor_cost, uber_sales, doordash_sales, grubhub_sales')
      .gte('business_date', args.start_date)
      .lte('business_date', args.end_date)
      .order('business_date', { ascending: true })
      .order('id', { ascending: true })
      .range(offset, offset + pageSize - 1)

    if (args.store_name) {
      query = query.ilike('store_name', `%${args.store_name}%`)
    }

    const { data, error } = await query
    if (error) return `Error: ${error.message}`
    if (!data || data.length === 0) break
    allRows = allRows.concat(data)
    if (data.length < pageSize) break
  }

  const data = allRows
  if (!data.length) return `No sales data found for ${args.start_date} to ${args.end_date}.`

  // Aggregate by store
  const byStore: Record<string, { sales: number; orders: number; labor: number; uber: number; dd: number; gh: number }> = {}
  let total = 0, orders = 0, labor = 0, uber = 0, dd = 0, gh = 0
  data.forEach(r => {
    const s = Number(r.net_sales) || 0, o = Number(r.order_count) || 0
    const l = Number(r.labor_cost) || 0, u = Number(r.uber_sales) || 0, d = Number(r.doordash_sales) || 0, g = Number(r.grubhub_sales) || 0
    total += s; orders += o; labor += l; uber += u; dd += d; gh += g
    const name = clean(r.store_name)
    if (!byStore[name]) byStore[name] = { sales: 0, orders: 0, labor: 0, uber: 0, dd: 0, gh: 0 }
    byStore[name].sales += s; byStore[name].orders += o; byStore[name].labor += l
    byStore[name].uber += u; byStore[name].dd += d; byStore[name].gh += g
  })

  const storeLines = Object.entries(byStore).sort((a, b) => b[1].sales - a[1].sales)
    .map(([n, v]) => `${n}: ${fmt$(v.sales)} | Orders: ${v.orders} | Labor: ${fmt$(v.labor)} (${v.sales > 0 ? ((v.labor/v.sales)*100).toFixed(1) : 0}%) | Uber: ${fmt$(v.uber)} | DD: ${fmt$(v.dd)} | GH: ${fmt$(v.gh)}`)

  // Aggregate by date (daily breakdown for day-of-week analysis)
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const byDate: Record<string, { sales: number; orders: number; labor: number }> = {}
  // Also aggregate by Monday-Sunday business week per store for multi-week queries
  const byWeekAndStore: Record<string, Record<string, number>> = {}
  const weekTotals: Record<string, number> = {}

  const getMondayStr = (dtStr: string): string => {
    const [y, m, d] = dtStr.split('-').map(Number)
    const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0))
    const dow = dt.getUTCDay()
    const diff = dow === 0 ? -6 : 1 - dow
    dt.setUTCDate(dt.getUTCDate() + diff)
    return dt.toISOString().slice(0, 10)
  }

  data.forEach(r => {
    const dt = r.business_date
    const s = Number(r.net_sales) || 0
    if (!byDate[dt]) byDate[dt] = { sales: 0, orders: 0, labor: 0 }
    byDate[dt].sales += s
    byDate[dt].orders += Number(r.order_count) || 0
    byDate[dt].labor += Number(r.labor_cost) || 0

    const mon = getMondayStr(dt)
    const stName = clean(r.store_name)
    if (!byWeekAndStore[mon]) byWeekAndStore[mon] = {}
    byWeekAndStore[mon][stName] = (byWeekAndStore[mon][stName] || 0) + s
    weekTotals[mon] = (weekTotals[mon] || 0) + s
  })

  const sortedWeeks = Object.keys(byWeekAndStore).sort()
  let weeklyMatrixSection = ''
  if (sortedWeeks.length >= 2) {
    const latestWeek = sortedWeeks[sortedWeeks.length - 1]
    const allStores = Object.keys(byStore).sort((a, b) => {
      const latestDiff = (byWeekAndStore[latestWeek]?.[b] || 0) - (byWeekAndStore[latestWeek]?.[a] || 0)
      return latestDiff !== 0 ? latestDiff : (byStore[b].sales - byStore[a].sales)
    })
    const weekHeaders = sortedWeeks.map(w => {
      const [y, m, d] = w.split('-').map(Number)
      const sun = new Date(Date.UTC(y, m - 1, d + 6, 12, 0, 0)).toISOString().slice(0, 10)
      return `${w}..${sun.slice(5)}`
    })
    const matrixHeader = `| Tienda | ${weekHeaders.join(' | ')} | Total Periodo |`
    const matrixSep = `| :--- | ${weekHeaders.map(() => '---:').join(' | ')} | ---: |`
    const matrixRows = allStores.map(st => {
      const cells = sortedWeeks.map(w => fmt$(byWeekAndStore[w]?.[st] || 0))
      return `| ${st} | ${cells.join(' | ')} | ${fmt$(byStore[st].sales)} |`
    })
    const totalRowCells = sortedWeeks.map(w => fmt$(weekTotals[w] || 0))
    matrixRows.push(`| **TOTAL CADENA** | ${totalRowCells.map(c => `**${c}**`).join(' | ')} | **${fmt$(total)}** |`)
    weeklyMatrixSection = `\n\nWeekly Sales Matrix by Store (${sortedWeeks.length} weeks, sorted high-to-low by most recent week ${latestWeek}):\n${matrixHeader}\n${matrixSep}\n${matrixRows.join('\n')}`
  }

  const sortedDates = Object.entries(byDate).sort()
  // If > 45 days, show weekly matrix + most recent 30 daily lines to keep context crisp
  const dailySlice = sortedDates.length > 45 ? sortedDates.slice(-30) : sortedDates
  const dailyLines = dailySlice.map(([dt, v]) => {
    const [y, m, d] = dt.split('-').map(Number)
    const dayName = dayNames[new Date(y, m - 1, d).getDay()]
    return `${dt} (${dayName}): ${fmt$(v.sales)} | ${v.orders} orders | Labor: ${fmt$(v.labor)}`
  })

  return `Sales ${args.start_date} to ${args.end_date}:\nTotal: ${fmt$(total)} | Orders: ${orders} | Labor: ${fmt$(labor)} (${total > 0 ? ((labor/total)*100).toFixed(1) : 0}%) | Uber: ${fmt$(uber)} | DD: ${fmt$(dd)} | GH: ${fmt$(gh)}\n\nBy Store:\n${storeLines.join('\n')}${weeklyMatrixSection}\n\nDaily Breakdown${sortedDates.length > 45 ? ' (Last 30 days)' : ''}:\n${dailyLines.join('\n')}`
}

// ── 1.1 Compare Sales Periods (Exact Real Data & Percentages) ──
async function compareSalesPeriods(args: any): Promise<string> {
  const p1Start = args.period1_start
  const p1End = args.period1_end
  const p2Start = args.period2_start
  const p2End = args.period2_end
  const p1Label = args.period1_label || `${p1Start} al ${p1End}`
  const p2Label = args.period2_label || `${p2Start} al ${p2End}`
  const storeName = args.store_name?.trim()

  // Query Period 1
  let q1 = supabaseAdmin
    .from('sales_daily_cache')
    .select('store_name, net_sales, order_count, labor_cost')
    .gte('business_date', p1Start)
    .lte('business_date', p1End)
  if (storeName) q1 = q1.ilike('store_name', `%${storeName}%`)

  // Query Period 2
  let q2 = supabaseAdmin
    .from('sales_daily_cache')
    .select('store_name, net_sales, order_count, labor_cost')
    .gte('business_date', p2Start)
    .lte('business_date', p2End)
  if (storeName) q2 = q2.ilike('store_name', `%${storeName}%`)

  const [{ data: d1, error: e1 }, { data: d2, error: e2 }] = await Promise.all([
    q1.limit(5000),
    q2.limit(5000)
  ])

  if (e1) return `Error al consultar Periodo 1: ${e1.message}`
  if (e2) return `Error al consultar Periodo 2: ${e2.message}`

  if ((!d1 || d1.length === 0) && (!d2 || d2.length === 0)) {
    return `No se encontraron datos de ventas en el sistema para ninguno de los dos periodos (${p1Start} a ${p1End} ni ${p2Start} a ${p2End}).`
  }

  // Aggregate by store
  const storesData: Record<string, { p1Sales: number; p1Orders: number; p1Labor: number; p2Sales: number; p2Orders: number; p2Labor: number }> = {}

  ;(d1 || []).forEach(r => {
    const sName = clean(r.store_name)
    if (!storesData[sName]) storesData[sName] = { p1Sales: 0, p1Orders: 0, p1Labor: 0, p2Sales: 0, p2Orders: 0, p2Labor: 0 }
    storesData[sName].p1Sales += Number(r.net_sales) || 0
    storesData[sName].p1Orders += Number(r.order_count) || 0
    storesData[sName].p1Labor += Number(r.labor_cost) || 0
  })

  ;(d2 || []).forEach(r => {
    const sName = clean(r.store_name)
    if (!storesData[sName]) storesData[sName] = { p1Sales: 0, p1Orders: 0, p1Labor: 0, p2Sales: 0, p2Orders: 0, p2Labor: 0 }
    storesData[sName].p2Sales += Number(r.net_sales) || 0
    storesData[sName].p2Orders += Number(r.order_count) || 0
    storesData[sName].p2Labor += Number(r.labor_cost) || 0
  })

  let totP1Sales = 0, totP1Orders = 0, totP1Labor = 0
  let totP2Sales = 0, totP2Orders = 0, totP2Labor = 0

  const rows = Object.entries(storesData)
    .sort((a, b) => b[1].p1Sales - a[1].p1Sales)
    .map(([sName, d]) => {
      totP1Sales += d.p1Sales
      totP1Orders += d.p1Orders
      totP1Labor += d.p1Labor
      totP2Sales += d.p2Sales
      totP2Orders += d.p2Orders
      totP2Labor += d.p2Labor

      const diff = d.p1Sales - d.p2Sales
      const pct = d.p2Sales > 0 ? ((diff / d.p2Sales) * 100).toFixed(2) : (d.p1Sales > 0 ? '+100.00' : '0.00')
      const diffSign = diff >= 0 ? '+' : ''
      const pctSign = Number(pct) >= 0 ? '+' : ''

      return `| ${sName} | ${fmt$(d.p1Sales)} | ${fmt$(d.p2Sales)} | ${diffSign}${fmt$(diff)} | ${pctSign}${pct}% |`
    })

  const totDiff = totP1Sales - totP2Sales
  const totPct = totP2Sales > 0 ? ((totDiff / totP2Sales) * 100).toFixed(2) : (totP1Sales > 0 ? '+100.00' : '0.00')
  const totDiffSign = totDiff >= 0 ? '+' : ''
  const totPctSign = Number(totPct) >= 0 ? '+' : ''

  let out = `COMPARATIVA DE VENTAS REALES DEL SISTEMA:\n`
  out += `Periodo 1 (${p1Label}): ${p1Start} al ${p1End} (Total: ${fmt$(totP1Sales)} en ${totP1Orders} órdenes)\n`
  out += `Periodo 2 (${p2Label}): ${p2Start} al ${p2End} (Total: ${fmt$(totP2Sales)} en ${totP2Orders} órdenes)\n\n`
  out += `| Sucursal | ${p1Label} | ${p2Label} | Diferencia ($) | Crecimiento (%) |\n`
  out += `| :--- | :--- | :--- | :--- | :--- |\n`
  out += rows.join('\n')
  out += `\n| **TOTAL CADENA** | **${fmt$(totP1Sales)}** | **${fmt$(totP2Sales)}** | **${totDiffSign}${fmt$(totDiff)}** | **${totPctSign}${totPct}%** |\n`

  return out
}

// ── 2. Food Cost ──
// Toast recipes can include both restaurant and Bodega-origin inventory items. The
// is_bodega flag identifies procurement origin; it does not exclude direct sale consumption.
// Variable flavor, protein allocation, and channel-specific packaging rules are stored
// separately in recipe_automation_rules so a tool distinguishes fixed recipes from calculated consumption.
// Canonical recipe channels: for_here, to_go, drive_thru, delivery.
// Chorizo is restaurant-cooked from 8 oz pouches -> 4.4 oz cooked (55.0% calibrated yield on 321W & Bodega 018W; breakfast eggs stay 4.0 oz raw -> ~2.2 oz cooked).
// Toast protein rules (lib/inventory/scoop-weights.ts): parse active protein names, resolve per-protein calibrated scale weights (1.5 fl oz scoop = 1.0–1.3 oz; 6 fl oz scoop = 3.8–4.7 oz), split multi-protein portions 50/50 using each protein's own calibrated oz, add a full calibrated portion for Extra/Doble Carne, and add +0.3 oz (doradaDeltaOz) for Taco Carne Dorada; never infer discontinued Tripa.
// Sope Queso includes one sope base, frijol, crema, queso fresco, and cotija.
async function queryFoodCost(args: any): Promise<string> {
  const startDate = String(args?.start_date || getBusinessDateLA()).trim()
  const endDate = String(args?.end_date || startDate).trim()
  const rangeCheck = validateDateRangeWithinMaxDays(startDate, endDate, 366)
  if (!rangeCheck.ok) {
    return `Invalid date range for Food Cost (${startDate}..${endDate}): ${rangeCheck.error}`
  }

  const rawStoreFilter = typeof args?.store_name === 'string' ? args.store_name.trim() : ''
  let matchedStore: { id: number; idStr: string; externalId: string; name: string } | null = null
  if (rawStoreFilter && rawStoreFilter.toLowerCase() !== 'all') {
    matchedStore = await resolveStoreByName(rawStoreFilter)
    if (!matchedStore) {
      const { stores } = await getStoreMaps()
      return `Store matching "${rawStoreFilter}" not found. Available stores: ${stores.map((s: any) => clean(s.name)).join(', ')}`
    }
  }

  const PAGE_SIZE = 1000
  const MAX_PAGES = 15
  const rawRows: any[] = []

  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * PAGE_SIZE
    let query = supabaseAdmin
      .from('food_cost_daily_cache')
      .select('id, business_date, store_id, store_name, food_cost, total_cost, packaging_cost, meat_cost, asada_raw_lbs, asada_cost, net_sales, cost_percentage, packaging_percentage')
      .gte('business_date', startDate)
      .lte('business_date', endDate)
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1)

    if (matchedStore) {
      query = query.eq('store_id', matchedStore.externalId)
    }

    const { data, error } = await query
    if (error) return `Error: ${error.message}`
    if (!data || data.length === 0) break
    rawRows.push(...data)
    if (data.length < PAGE_SIZE) break
  }

  if (!rawRows.length) return `No food cost data for ${startDate} to ${endDate}${matchedStore ? ` (${matchedStore.name})` : ''}.`

  const fcBadge = (pctVal: number) =>
    pctVal <= FOOD_COST_HEALTHY_MAX_PCT ? '🟢' : pctVal <= FOOD_COST_WARNING_MAX_PCT ? '🟡' : '🔴'

  const byStore: Record<string, { food: number; pkg: number; asadaLbs: number; asadaCost: number; sales: number }> = {}
  const byDate: Record<string, { food: number; pkg: number; asadaLbs: number; sales: number }> = {}
  let totalFood = 0, totalPkg = 0, totalAsadaLbs = 0, totalAsadaCost = 0, totalSales = 0, skippedInvalid = 0

  for (const r of rawRows) {
    const food = resolveCachedFoodCostDollars(r)
    const pkg = Number(r.packaging_cost) || 0
    const sales = Number(r.net_sales) || 0
    if (isInvalidFoodCostCacheRow(food, sales) || food <= 0 || sales <= 0) {
      skippedInvalid++
      continue
    }
    const asadaLbs = Number(r.asada_raw_lbs) || 0
    const asadaCost = Number(r.asada_cost) || (asadaLbs * 6.0)

    totalFood += food
    totalPkg += pkg
    totalAsadaLbs += asadaLbs
    totalAsadaCost += asadaCost
    totalSales += sales

    const name = clean(r.store_name) || 'Unknown'
    if (!byStore[name]) byStore[name] = { food: 0, pkg: 0, asadaLbs: 0, asadaCost: 0, sales: 0 }
    byStore[name].food += food
    byStore[name].pkg += pkg
    byStore[name].asadaLbs += asadaLbs
    byStore[name].asadaCost += asadaCost
    byStore[name].sales += sales

    const dt = r.business_date
    if (!byDate[dt]) byDate[dt] = { food: 0, pkg: 0, asadaLbs: 0, sales: 0 }
    byDate[dt].food += food
    byDate[dt].pkg += pkg
    byDate[dt].asadaLbs += asadaLbs
    byDate[dt].sales += sales
  }

  if (totalSales <= 0 && totalFood <= 0) {
    return `No valid food cost rows found for ${args.start_date} to ${args.end_date}.`
  }

  const foodPctNum = totalSales > 0 ? (totalFood / totalSales) * 100 : 0
  const pkgPctNum = totalSales > 0 ? (totalPkg / totalSales) * 100 : 0
  const asadaBags = totalAsadaLbs / 10

  const lines = Object.entries(byStore)
    .sort((a, b) => b[1].food - a[1].food)
    .map(([n, v]) => {
      const fPct = v.sales > 0 ? (v.food / v.sales) * 100 : 0
      const pPct = v.sales > 0 ? (v.pkg / v.sales) * 100 : 0
      const asadaSegment = v.asadaLbs > 0 ? ` | Asada: ${v.asadaLbs.toFixed(1)} lb (${fmt$(v.asadaCost)})` : ''
      return `${fcBadge(fPct)} ${n}: Food ${fmt$(v.food)} (${fPct.toFixed(1)}%) | Packaging ${fmt$(v.pkg)} (${pPct.toFixed(1)}%) / Sales ${fmt$(v.sales)}${asadaSegment}`
    })

  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const dailyLines = Object.entries(byDate).sort().map(([dt, v]) => {
    const [y, m, d] = dt.split('-').map(Number)
    const dayName = dayNames[new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).getUTCDay()]
    const fPct = v.sales > 0 ? (v.food / v.sales) * 100 : 0
    const pPct = v.sales > 0 ? (v.pkg / v.sales) * 100 : 0
    return `${dt} (${dayName}): ${fcBadge(fPct)} Food ${fmt$(v.food)} (${fPct.toFixed(1)}%) | Pkg ${fmt$(v.pkg)} (${pPct.toFixed(1)}%) / Sales ${fmt$(v.sales)}`
  })

  const skippedNote = skippedInvalid > 0 ? `\n(Filtered ${skippedInvalid} incomplete cache rows with missing sales/cost)` : ''
  const asadaSummary = totalAsadaLbs > 0
    ? ` | Carne Asada: ${totalAsadaLbs.toFixed(1)} lb (${asadaBags.toFixed(1)} bags @ $60 = ${fmt$(totalAsadaCost)})`
    : ''

  return `Food Cost ${args.start_date} to ${args.end_date} (Thresholds: <=32% 🟢 | 32.1-35% 🟡 | >35% 🔴):\nSales: ${fmt$(totalSales)} | Pure Food Cost: ${fmt$(totalFood)} (${fcBadge(foodPctNum)} ${foodPctNum.toFixed(1)}%) | Packaging: ${fmt$(totalPkg)} (${pkgPctNum.toFixed(1)}%)${asadaSummary}${skippedNote}\n\nBy Store:\n${lines.join('\n')}\n\nDaily Breakdown:\n${dailyLines.join('\n')}`
}

// ── 3. Labor ──
async function queryLabor(args: any): Promise<string> {
  let query = supabaseAdmin
    .from('punches')
    .select('store_id, employee_toast_guid, job_toast_guid, business_date, clock_in, clock_out, regular_hours, overtime_hours, tips, hourly_wage')
    .gte('business_date', args.start_date)
    .lte('business_date', args.end_date)

  if (args.store_name) {
    const extIds = await getStoreExtIdsByName(args.store_name)
    if (extIds.length) query = query.in('store_id', extIds)
  }

  const { data, error } = await query.limit(3000)
  if (error) return `Error: ${error.message}`
  if (!data?.length) return `No punch data for ${args.start_date} to ${args.end_date}.`

  const guids = Array.from(new Set(data.map((p: any) => p.employee_toast_guid).filter(Boolean)))
  const [{ idToName }, { data: empByToast }, { data: empByV2 }] = await Promise.all([
    getStoreMaps(),
    guids.length
      ? supabaseAdmin.from('toast_employees').select('toast_guid, v2_toast_guid, first_name, last_name, chosen_name').in('toast_guid', guids)
      : Promise.resolve({ data: [] as any[] }),
    guids.length
      ? supabaseAdmin.from('toast_employees').select('toast_guid, v2_toast_guid, first_name, last_name, chosen_name').in('v2_toast_guid', guids)
      : Promise.resolve({ data: [] as any[] })
  ])
  const empMap: Record<string, string> = {}
  ;[...(empByToast || []), ...(empByV2 || [])].forEach((e: any) => {
    const fullName = `${e.first_name || ''} ${e.last_name || ''}`.trim() || e.chosen_name || '?'
    if (e.toast_guid) empMap[e.toast_guid] = fullName
    if (e.v2_toast_guid) empMap[e.v2_toast_guid] = fullName
  })

  let filtered = data
  if (args.employee_name) {
    const empSearch = normText(args.employee_name)
    filtered = data.filter(p => normText(empMap[p.employee_toast_guid] || '').includes(empSearch))
  }

  if (!filtered.length) return `No punch data matching "${args.employee_name || ''}" for ${args.start_date} to ${args.end_date}.`

  const byEmp: Record<string, { hours: number; reg: number; ot: number; punches: number; store: string }> = {}
  let totalH = 0, totalOTShifts = 0, totalOTHours = 0
  filtered.forEach(p => {
    const reg = Number(p.regular_hours) || 0
    const ot = Number(p.overtime_hours) || 0
    const h = reg + ot
    totalH += h
    totalOTHours += ot
    if (ot > 0) totalOTShifts++
    const name = empMap[p.employee_toast_guid] || p.employee_toast_guid || '?'
    if (!byEmp[name]) byEmp[name] = { hours: 0, reg: 0, ot: 0, punches: 0, store: idToName[p.store_id] || '' }
    byEmp[name].hours += h
    byEmp[name].reg += reg
    byEmp[name].ot += ot
    byEmp[name].punches++
  })

  const uniq = Object.keys(byEmp).length
  const top = Object.entries(byEmp).sort((a, b) => b[1].hours - a[1].hours).slice(0, 25)
    .map(([n, v]) => `${n} [${v.store}]: ${v.hours.toFixed(2)}h (${v.reg.toFixed(2)}h reg${v.ot > 0 ? `, ${v.ot.toFixed(2)}h OT` : ''}) in ${v.punches} shifts`)

  return `Labor ${args.start_date} to ${args.end_date}:\nTotal: ${totalH.toFixed(1)}h (OT: ${totalOTHours.toFixed(1)}h across ${totalOTShifts} shifts) | ${filtered.length} punches | ${uniq} employees\n\nTop employees:\n${top.join('\n')}`
}

// ── 4. Inspections ──
async function queryInspections(args: any): Promise<string> {
  const startDate = String(args.start_date || '').trim()
  const endDate = String(args.end_date || '').trim()
  const rangeCheck = validateDateRangeWithinMaxDays(startDate, endDate, 366)
  if (!rangeCheck.ok) {
    return `Rango de fechas inválido para inspecciones (${startDate}..${endDate}). ${rangeCheck.error || ''} (Máximo: 366 días).`
  }

  const { idToName } = await getStoreMaps()

  let query = supabaseAdmin
    .from('supervisor_inspections')
    .select(
      'id, store_id, inspector_id, supervisor_name, overall_score, equipment_score, inspection_date, shift, estatus_admin, correction_status, findings_count, failed_items_count, partial_items_count, photos_count, observaciones, corrected_at'
    )
    .gte('inspection_date', startDate)
    .lte('inspection_date', endDate)
    .order('inspection_date', { ascending: false })
    .order('id', { ascending: false })

  if (args.store_name) {
    const storeIds = await getStoreIdsByName(args.store_name)
    if (!storeIds.length) return `No se encontró ninguna sucursal que coincida con "${args.store_name}".`
    query = query.in('store_id', storeIds)
  }

  const validCorrectionStatuses = new Set(['none', 'action_required', 'corrected', 'verified'])
  if (args.correction_status) {
    const cs = String(args.correction_status).toLowerCase().trim()
    if (validCorrectionStatuses.has(cs)) {
      query = query.eq('correction_status', cs)
    }
  }

  const { data, error } = await query.limit(500)
  if (error) return `Error: ${error.message}`
  if (!data?.length) return `No inspections for ${startDate} to ${endDate}.`

  // Cargar SOLO los usuarios referenciados por estas inspecciones (sin volcar toda la tabla users)
  const inspectorIds = Array.from(
    new Set(data.map(i => i.inspector_id).filter((id): id is number | string => id !== null && id !== undefined))
  ).slice(0, 150)

  const userMap: Record<string, string> = {}
  if (inspectorIds.length > 0) {
    const { data: users } = await supabaseAdmin
      .from('users')
      .select('id, full_name')
      .in('id', inspectorIds)
    ;(users || []).forEach(u => {
      userMap[String(u.id)] = u.full_name || '?'
    })
  }

  let rows = data.map(i => ({
    ...i,
    storeDisplay: formatStoreDisplayName(idToName[i.store_id] || '') || idToName[i.store_id] || '?',
    inspectorDisplay: userMap[String(i.inspector_id)] || i.supervisor_name || '?',
  }))

  if (args.supervisor_name) {
    const targetSup = normText(String(args.supervisor_name))
    rows = rows.filter(
      r => normText(r.inspectorDisplay).includes(targetSup) || normText(r.supervisor_name || '').includes(targetSup)
    )
    if (!rows.length) {
      return `No inspections found for supervisor "${args.supervisor_name}" between ${startDate} and ${endDate}.`
    }
  }

  const scored = rows.filter(r => typeof r.overall_score === 'number' && Number.isFinite(r.overall_score))
  const avg = scored.length > 0 ? Math.round(scored.reduce((s, r) => s + Number(r.overall_score), 0) / scored.length) : null
  const below87 = scored.filter(r => Number(r.overall_score) < 87).length
  const pending = rows.filter(r => !r.estatus_admin || r.estatus_admin === 'pendiente').length
  const approved = rows.filter(r => ['aprobado', 'cerrado'].includes(r.estatus_admin || '')).length
  const actionRequired = rows.filter(r => r.correction_status === 'action_required').length
  const correctedPending = rows.filter(r => r.correction_status === 'corrected').length
  const verified = rows.filter(r => r.correction_status === 'verified').length
  const totalFindings = rows.reduce((s, r) => s + (Number(r.findings_count) || 0), 0)
  const totalFailed = rows.reduce((s, r) => s + (Number(r.failed_items_count) || 0), 0)
  const totalPartial = rows.reduce((s, r) => s + (Number(r.partial_items_count) || 0), 0)

  const bySup: Record<string, { count: number; scoreSum: number; scoredCount: number; findings: number }> = {}
  rows.forEach(r => {
    const n = r.inspectorDisplay
    if (!bySup[n]) bySup[n] = { count: 0, scoreSum: 0, scoredCount: 0, findings: 0 }
    bySup[n].count++
    if (typeof r.overall_score === 'number' && Number.isFinite(r.overall_score)) {
      bySup[n].scoreSum += r.overall_score
      bySup[n].scoredCount++
    }
    bySup[n].findings += Number(r.findings_count) || 0
  })
  const supLines = Object.entries(bySup)
    .sort((a, b) => b[1].count - a[1].count)
    .map(([n, v]) => {
      const supAvg = v.scoredCount > 0 ? `${Math.round(v.scoreSum / v.scoredCount)}%` : 'N/A'
      return `- ${n}: ${v.count} inspections (avg ${supAvg}, findings: ${v.findings})`
    })

  const openCorrections = rows
    .filter(r => r.correction_status === 'action_required' || r.correction_status === 'corrected' || (Number(r.findings_count) || 0) > 0)
    .slice(0, 12)
    .map(r => {
      const obs = (r.observaciones || '').trim().slice(0, 100)
      return `- [${r.inspection_date} ${r.shift || ''}] ${r.storeDisplay} (${r.inspectorDisplay}): ${r.overall_score ?? 'N/A'}% | corr=${r.correction_status || 'none'} | findings=${r.findings_count || 0} (fail:${r.failed_items_count || 0}, partial:${r.partial_items_count || 0})${obs ? ` | obs: "${obs}"` : ''}`
    })

  const header =
    `Inspections ${startDate} to ${endDate}:\n` +
    `Total: ${rows.length} | Avg Score: ${avg !== null ? `${avg}%` : 'N/A'} | Below 87%: ${below87} | Pending: ${pending} | Approved: ${approved}\n` +
    `Findings: ${totalFindings} (Failed: ${totalFailed}, Partial: ${totalPartial}) | Corrections -> Action Required: ${actionRequired}, Corrected (Pending Verify): ${correctedPending}, Verified: ${verified}`

  return (
    `${header}\n\nBy Inspector:\n${supLines.join('\n')}` +
    (openCorrections.length ? `\n\nRecent Findings / Corrections:\n${openCorrections.join('\n')}` : '')
  )
}

// ── 5. Discounts (SQL RPCs: summary + double-discount detector + optional 15-day radar) ──
async function queryDiscounts(args: any): Promise<string> {
  const startDate = String(args?.start_date || getBusinessDateLA()).trim()
  const endDate = String(args?.end_date || startDate).trim()
  const rangeCheck = validateDateRangeWithinMaxDays(startDate, endDate, 95)
  if (!rangeCheck.ok) {
    return `Invalid date range for Discounts Audit (${startDate}..${endDate}): ${rangeCheck.error}`
  }

  const rawStoreFilter = typeof args?.store_name === 'string' ? args.store_name.trim() : ''
  let storeIds: string[] | null = null
  let scopeLabel = 'All Tacos Gavilan Stores'
  if (rawStoreFilter && rawStoreFilter.toLowerCase() !== 'all') {
    const matchedStore = await resolveStoreByName(rawStoreFilter)
    if (!matchedStore) {
      const { stores } = await getStoreMaps()
      const cleanList = stores.map((s: any) => formatStoreDisplayName(clean(s.name))).sort().join(', ')
      return `Store matching "${rawStoreFilter}" not found. Available stores: ${cleanList}`
    }
    storeIds = [matchedStore.externalId]
    scopeLabel = formatStoreDisplayName(matchedStore.name)
  }

  const rawFocus = typeof args?.discount_name === 'string' ? args.discount_name.trim() : ''
  const focus = rawFocus || 'all'
  const includeRadar = args?.include_radar === true

  // Concurrency cap = 2 (server-db-protection.md)
  const [summaryRes, doubleRes] = await Promise.all([
    supabaseAdmin.rpc('get_discount_audit_summary', {
      p_start: startDate,
      p_end: endDate,
      p_store_ids: storeIds,
      p_focus: focus,
      p_search: null,
    }),
    supabaseAdmin.rpc('get_discount_double_tickets', {
      p_start: startDate,
      p_end: endDate,
      p_store_ids: storeIds,
      p_focus: focus,
      p_search: null,
      p_limit: 15,
      p_offset: 0,
    }),
  ])

  if (summaryRes.error) {
    return `Error querying discount summary RPC: ${summaryRes.error.message}`
  }
  if (doubleRes.error) {
    return `Error querying double-discount RPC: ${doubleRes.error.message}`
  }

  const summary = (summaryRes.data || {}) as any
  const kpis = summary.kpis || {}
  const totalCount = Number(kpis.totalCount || 0)
  const totalAmount = Number(kpis.totalAmount || 0)
  const focusCount = Number(kpis.focusCount || 0)
  const focusAmount = Number(kpis.focusAmount || 0)
  const otherCount = Number(kpis.otherCount || 0)
  const otherAmount = Number(kpis.otherAmount || 0)
  const avgDiscount = Number(kpis.avgDiscount || 0)
  const distinctTickets = Number(kpis.distinctTickets || 0)
  const netSales = kpis.netSales != null ? Number(kpis.netSales) : null
  const cacheTotal = kpis.cacheDiscountsTotal != null ? Number(kpis.cacheDiscountsTotal) : null
  const pctOfNetSales = kpis.pctOfNetSales != null ? Number(kpis.pctOfNetSales) : null
  const varianceVsCache = kpis.varianceVsCache != null ? Number(kpis.varianceVsCache) : null

  const out: string[] = [
    `Discounts Audit (${scopeLabel}) — ${startDate} to ${endDate} (Focus: ${focus}):`,
    `Total: ${totalCount} applications (${distinctTickets} unique tickets) = ${fmt$(totalAmount)} USD (Avg: ${fmt$(avgDiscount)}/app)`,
  ]
  if (focus.toLowerCase() !== 'all') {
    out.push(`Focus "${focus}": ${focusCount}x = ${fmt$(focusAmount)} | Other: ${otherCount}x = ${fmt$(otherAmount)}`)
  }
  if (netSales != null && pctOfNetSales != null) {
    const cacheNote =
      cacheTotal != null && varianceVsCache != null
        ? ` | Toast cache: ${fmt$(cacheTotal)} (variance: ${varianceVsCache >= 0 ? '+' : ''}${fmt$(varianceVsCache)})`
        : ''
    out.push(`% of Net Sales: ${pctOfNetSales.toFixed(2)}% (Net Sales: ${fmt$(netSales)}${cacheNote})`)
  }

  const byReason: any[] = Array.isArray(summary.byReason) ? summary.byReason : []
  if (byReason.length > 0) {
    out.push(
      `\nBy Type (top ${Math.min(15, byReason.length)}):`,
      ...byReason.slice(0, 15).map((r: any) => `- ${r.name}: ${r.count}x = ${fmt$(Number(r.amount || 0))} (avg ${fmt$(Number(r.avgAmount || 0))}, ${Number(r.pctShare || 0).toFixed(1)}%)`)
    )
  } else {
    out.push('\nNo discount records matched this filter.')
  }

  const byStore: any[] = Array.isArray(summary.byStore) ? summary.byStore : []
  if (!storeIds && byStore.length > 0) {
    out.push(
      `\nBy Store (top ${Math.min(15, byStore.length)}):`,
      ...byStore.slice(0, 15).map((s: any) => {
        const sName = formatStoreDisplayName(clean(s.storeName || s.storeId))
        const pct = s.pctOfNetSales != null ? ` | ${Number(s.pctOfNetSales).toFixed(2)}% Net` : ''
        return `- ${sName}: ${s.count}x = ${fmt$(Number(s.amount || 0))}${pct}`
      })
    )
  }

  const byCashier: any[] = Array.isArray(summary.byCashier) ? summary.byCashier : []
  if (byCashier.length > 0) {
    out.push(
      `\nTop Cashiers (top ${Math.min(10, byCashier.length)}):`,
      ...byCashier.slice(0, 10).map((c: any) => {
        const cStores = Array.isArray(c.stores) ? c.stores.map((st: string) => formatStoreDisplayName(clean(st))).join(', ') : ''
        const amt = focus.toLowerCase() === 'all' ? Number(c.totalAmount || 0) : Number(c.focusAmount || 0)
        const cnt = focus.toLowerCase() === 'all' ? Number(c.totalCount || 0) : Number(c.focusCount || 0)
        return `- ${c.name} (${cStores}): ${cnt}x = ${fmt$(amt)}${c.topDiscount ? ` [Top: ${c.topDiscount}]` : ''}`
      })
    )
  }

  const dblData = (doubleRes.data || {}) as any
  const dblTotal = Number(dblData.totalCount || 0)
  const dblTickets: any[] = Array.isArray(dblData.tickets) ? dblData.tickets : []
  out.push(`\nDouble Discounts (2+ distinct types on same check): ${dblTotal} ticket(s) detected`)
  if (dblTickets.length > 0) {
    out.push(
      ...dblTickets.slice(0, 10).map((tk: any) => {
        const stName = formatStoreDisplayName(clean(tk.storeName || tk.storeId))
        const discList = Array.isArray(tk.discounts)
          ? tk.discounts.map((d: any) => `${d.name} ${fmt$(Number(d.amount || 0))}`).join(' + ')
          : ''
        const warn = tk.sameAmountWarning ? ' [EQUAL_AMT_VERIFY_RECEIPT]' : ''
        return `- [${tk.severity || 'LOW'} | ${tk.verificationStatus || 'LEGACY_AUDIT'}] ${stName} ${tk.businessDate} Check #${tk.checkId || 'N/A'} (${tk.cashier}): ${discList} = ${fmt$(Number(tk.totalAmount || 0))}${warn}`
      })
    )
  }

  if (includeRadar) {
    const radarRes = await supabaseAdmin.rpc('get_discount_risk_radar', {
      p_end_date: endDate,
      p_days: 15,
      p_store_ids: storeIds,
      p_min_risk: 30,
      p_limit: 10,
    })
    if (radarRes.error) {
      out.push(`\n15-Day Risk Radar error: ${radarRes.error.message}`)
    } else {
      const radar = (radarRes.data || {}) as any
      const entries: any[] = Array.isArray(radar.entries) ? radar.entries : []
      out.push(`\n15-Day C.O.R.E. Risk Radar (${radar.startDate || ''} to ${radar.endDate || endDate}): ${entries.length} flagged profile(s)`)
      entries.forEach((e: any) => {
        const stName = formatStoreDisplayName(clean(e.highestStore || ''))
        const ba = e.breakdownAmounts || {}
        out.push(
          `- [${e.riskLevel} score=${e.riskScore}] ${e.cashier} (${stName}): ${e.totalCount}x = ${fmt$(Number(e.totalAmount || 0))} (FR: ${fmt$(Number(ba.firstResponder || 0))}, Emp: ${fmt$(Number(ba.employee || 0))}, Senior: ${fmt$(Number(ba.senior || 0))}, Comp: ${fmt$(Number(ba.compManual || 0))})`
        )
      })
    }
  }

  return out.join('\n')
}

// ── 6. Schedules ──
async function querySchedules(args: any): Promise<string> {
  const { idToName } = await getStoreMaps()
  const { data: users } = await supabaseAdmin.from('users').select('id, full_name, role, position_type, store_id').eq('is_active', true)
  const userMap: Record<string, { name: string; role: string; store: string }> = {};
  (users || []).forEach(u => {
    userMap[String(u.id)] = { name: u.full_name || '?', role: `${u.role || ''}${u.position_type ? ` (${u.position_type})` : ''}`, store: idToName[u.store_id] || '' }
  })

  const query = supabaseAdmin.from('schedules')
    .select('id, user_id, store_id, date, start_time, end_time, shift_label, source')
    .gte('date', args.start_date)
    .lte('date', args.end_date)
    .order('date', { ascending: true })
    .order('id', { ascending: true })
    .limit(1000)

  const { data, error } = await query
  if (error) return `Error: ${error.message}`
  if (!data?.length) return `No schedules for ${args.start_date} to ${args.end_date}.`

  const byUser: Record<string, { name: string; role: string; store: string; days: Record<string, string> }> = {}

  data.forEach((s: any) => {
    const uid = String(s.user_id)
    const u = userMap[uid]
    if (!byUser[uid]) {
      byUser[uid] = { name: u?.name || uid.slice(0, 8), role: u?.role || '', store: u?.store || idToName[s.store_id] || '', days: {} }
    }
    const isAbsence = s.shift_label === 'Enfermedad' || s.shift_label === 'Vacaciones' || s.shift_label === 'Permiso';
    const srcTag = s.source === 'ronos' ? ' (RONOS)' : s.source === 'planner' ? ' (Planificador)' : '';
    const time = isAbsence
      ? `[${s.shift_label}${srcTag}]`
      : (s.start_time && s.end_time && (s.start_time !== '00:00:00' || s.end_time !== '00:00:00')
        ? `${s.start_time.slice(0, 5)}-${s.end_time.slice(0, 5)}${srcTag}`
        : `${s.shift_label || 'ON'}${srcTag}`);
    byUser[uid].days[s.date] = time
  })

  if (args.employee_name) {
    const filter = args.employee_name.toLowerCase()
    Object.keys(byUser).forEach(k => { if (!byUser[k].name.toLowerCase().includes(filter)) delete byUser[k] })
  }

  if (args.store_name) {
    const storeFilter = args.store_name.toLowerCase()
    Object.keys(byUser).forEach(k => { if (!byUser[k].store.toLowerCase().includes(storeFilter)) delete byUser[k] })
  }

  const lines = Object.values(byUser).sort((a, b) => a.name.localeCompare(b.name))
    .map(u => {
      const dayStr = Object.entries(u.days).sort().map(([d, t]) => `${d}: ${t}`).join(' | ')
      return `${u.name} (${u.role}) [${u.store}]: ${dayStr}`
    })

  return `Schedules ${args.start_date} to ${args.end_date}:\n${Object.keys(byUser).length} employees\n\n${lines.join('\n')}`
}

// ── 7. Employees ──
async function queryEmployees(args: any): Promise<string> {
  const { idToName } = await getStoreMaps()

  let query = supabaseAdmin.from('users').select('id, full_name, role, email, store_id, position_type, is_active')
  if (args.role) query = query.ilike('role', `%${args.role}%`)

  const { data, error } = await query.limit(500)
  if (error) return `Error: ${error.message}`
  if (!data?.length) return 'No employees found.'

  let filtered = data
  if (args.store_name) {
    const sn = args.store_name.toLowerCase()
    filtered = data.filter(u => (idToName[u.store_id] || '').toLowerCase().includes(sn))
  }

  const byRole: Record<string, number> = {}
  filtered.forEach(u => { byRole[u.role || 'none'] = (byRole[u.role || 'none'] || 0) + 1 })

  const lines = filtered.map(u => `${u.full_name || '?'} | ${u.role || '?'} | ${u.position_type || ''} | ${idToName[u.store_id] || '?'} | ${u.is_active ? 'Active' : 'Inactive'}`)

  const roleSummary = Object.entries(byRole).sort((a, b) => b[1] - a[1]).map(([r, c]) => `${r}: ${c}`).join(', ')

  return `Employees (${filtered.length} total):\nBy Role: ${roleSummary}\n\n${lines.join('\n')}`
}

// ── 8. Inventory ──
async function queryInventory(args: any): Promise<string> {
  let query = supabaseAdmin.from('inventory_items').select('id, name, category_id, unit_type, purchase_unit_cost, yield_percent, unit_measure')
  if (args.category) query = query.ilike('category', `%${args.category}%`)
  if (args.item_name) query = query.ilike('name', `%${args.item_name}%`)

  const { data, error } = await query.order('name').limit(200)
  if (error) return `Error: ${error.message}`
  if (!data?.length) return 'No inventory items found.'

  const byCat: Record<string, number> = {}
  data.forEach(i => { byCat[i.category_id || 'none'] = (byCat[i.category_id || 'none'] || 0) + 1 })

  const lines = data.map(i => `${i.name} | ${i.unit_type || '?'} | ${fmt$(Number(i.purchase_unit_cost) || 0)}/${i.unit_measure || 'u'} | yield: ${i.yield_percent || 100}%`)

  return `Inventory (${data.length} items):\nBy Category: ${Object.entries(byCat).map(([c, n]) => `${c}: ${n}`).join(', ')}\n\n${lines.join('\n')}`
}

// ── Ticket-aware packaging audit (all approved menu rules) ──
// Platform TakeOut and Toast Online retain their sales channel but use Delivery packaging.
async function queryTicketPackaging(args: { store_name: string; business_date: string }): Promise<string> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(args.business_date || '')) return 'business_date must use YYYY-MM-DD.'
  const { data: stores, error: storeError } = await supabaseAdmin
    .from('stores').select('id, name').ilike('name', `%${args.store_name}%`).limit(2)
  if (storeError) return `Error: ${storeError.message}`
  if (!stores?.length) return `No store matches "${args.store_name}".`
  if (stores.length > 1) return `More than one store matches "${args.store_name}": ${stores.map(store => store.name).join(', ')}.`
  const store = stores[0]
  const { data: snapshots, error } = await supabaseAdmin
    .from('toast_ticket_consumption_snapshots')
    .select('id, toast_order_guid, dining_option_name, channel_metadata, selections')
    .eq('store_id', store.id)
    .eq('business_date', args.business_date)
    .order('id', { ascending: true })
    .limit(1000)
  if (error) return `Error: ${error.message}`
  if (!snapshots?.length) return `No Toast ticket snapshots for ${clean(store.name)} on ${args.business_date}. Sync /api/inventory/sync-ticket-consumption first.`

  const totals = new Map<string, number>()
  let tacoTickets = 0
  let tacos = 0
  let unresolved = 0
  for (const snapshot of snapshots) {
    const result = calculateTicketPackaging({
      diningOptionName: snapshot.dining_option_name,
      diningOptionBehavior: snapshot.channel_metadata?.diningOption?.behavior,
      source: typeof snapshot.channel_metadata?.source === 'string' ? snapshot.channel_metadata.source : null,
      deliveryService: typeof snapshot.channel_metadata?.deliveryService === 'string' ? snapshot.channel_metadata.deliveryService : null,
      selections: Array.isArray(snapshot.selections) ? snapshot.selections as ToastTicketSelection[] : [],
    })
    if (result.recognizedSelections === 0) continue
    tacoTickets++
    tacos += result.tacoCount
    unresolved += result.unclassifiedTacoCount
    for (const line of result.lines) totals.set(line.key, (totals.get(line.key) || 0) + line.quantity)
  }
  const label: Record<string, string> = {
    plate_9in: 'Plato de 9 pulgadas',
    taco_cover: 'Cover Para Taco',
    salsa_roja_pack: 'Salsa Roja 1.5 oz',
    salsa_verde_pack: 'Salsa Verde 1.5 oz',
    mixta_bag: 'Bolsa de Mixta 1 oz',
    lime_bag: 'Bolsa de Limones',
    jalapeno_2oz_bag: 'Bolsa de Jalapeño 2 oz',
    '983BLKB': 'Plato Taco Plate (983BLKB)',
    '983LID': 'Tapa Taco Plate (983LID)',
    UP918PR: 'Contenedor 1 Sope (UP918PR)',
    '981BLKB': 'Contenedor Nachos/2 Sopes (981BLKB)',
    '981LID': 'Tapa Nachos/2 Sopes (981LID)',
    EL1254: 'Papel Wax Torta (EL1254)',
    WRHEFOBL: 'Tenedor Negro Envuelto (Delivery)',
    WRHESPBL: 'Cuchara Negra Envuelta (Delivery)',
    HEFO: 'Tenedor Blanco (Comedor/ToGo)',
    HESP: 'Cuchara Blanca (Comedor/ToGo)',
    EL1CS2G: 'Bolsa Cubiertos Delivery (EL1CS2G)',
    RC478: 'Contenedor Redondo Aluminio (RC478)',
    '709DO': 'Tapa Domo Plástico Transparente (709DO)',
    cup_8oz_paper: 'Vaso Papel 8 oz (Arroz/Frijol/Side Carne)',
    lid_8oz_flat: 'Tapa Plana 8 oz',
    cup_4oz: 'Vasito 4 oz (Frijol D/L/O, Guacamole)',
    lid_4oz: 'Tapa Vasito 4 oz',
    half_pan: 'Half Pan Aluminio (6 lb Carne)',
    half_pan_lid: 'Tapa Half Pan',
    full_pan: 'Full Pan Aluminio (12 lb Carne)',
    full_pan_lid: 'Tapa Full Pan',
    ELTSBALA: 'Bolsa Camiseta Chica (ToGo/DriveThru)',
    ELMES2G: 'Bolsa Exterior Mediana Delivery',
    ELLAS2G: 'Bolsa Exterior Grande Delivery',
    bolsa_agua_uber: 'Bolsa Agua Uber',
    ELDP22: 'Vaso Medium 22 oz (ELDP22)',
    ELDP32: 'Vaso Large 32 oz (ELDP32)'
  }
  const lines = Array.from(totals.entries()).map(([key, quantity]) => `- ${label[key] || key}: ${quantity}`)
  lines.push('Regla de canal: TakeOut de plataformas y Toast Online usan perfil Delivery; To Go de caja y Drive Thru usan perfil To Go.')
  lines.push('Salsa de 20 oz: la receta virtual cuenta RC478 + 709DO y 20 oz de salsa (10 roja + 10 verde si no hay color). Ese envase se calcula fuera de esta vista de empaque por ticket; la bolsa por canal aún no está certificada.')
  return `Empaque por ticket — ${clean(store.name)}, ${args.business_date}\nTickets con productos configurados: ${tacoTickets}; tacos equivalentes: ${tacos}\n${lines.join('\n') || '- Sin consumo'}\n${unresolved ? `Aviso: ${unresolved} taco(s) no tenían carne identificable, por lo que no se asignó color de salsa.\n` : ''}`
}

// ── 9. Feedback ──
async function queryFeedback(args: any): Promise<string> {
  const { idToName } = await getStoreMaps()
  const parts: string[] = []

  // Customer feedback / Google reviews / Website contact & newsletter leads
  if (!args.source || args.source !== 'internal') {
    let q = supabaseAdmin.from('customer_feedback')
      .select('id, store_id, customer_name, customer_email, rating, service_rating, food_quality_rating, cleanliness_rating, recommend_rating, nps_score, complaint_type, comments, source, submission_date, admin_review_status, created_at')
      .order('submission_date', { ascending: false })
      .order('created_at', { ascending: false })

    if (args.start_date) q = q.gte('submission_date', args.start_date)
    if (args.end_date) q = q.lte('submission_date', args.end_date)
    if (args.source && args.source !== 'all') q = q.eq('source', args.source)

    const { data } = await q.limit(50)

    if (data?.length) {
      const getEffRating = (r: any) => r.rating ?? r.service_rating ?? r.food_quality_rating ?? r.recommend_rating ?? null
      const rated = data.filter(r => getEffRating(r) != null)
      const avg = rated.length ? (rated.reduce((s, r) => s + (Number(getEffRating(r)) || 0), 0) / rated.length).toFixed(1) : 'N/A'
      const lines = data.slice(0, 20).map(r => {
        const storeName = idToName[r.store_id] || `Store #${r.store_id || '?'}`
        const effR = getEffRating(r)
        const ratingBadge = effR != null ? `★${effR}` : (r.complaint_type || 'lead')
        return `[${r.submission_date}] ${clean(storeName)} | ${r.customer_name || 'Guest'} (${r.source || 'web'}) [${ratingBadge}]: ${(r.comments || '').slice(0, 120)}`
      })
      parts.push(`Customer Feedback & Web Leads (${data.length}): Avg Rating ${avg}★\n${lines.join('\n')}`)
    }
  }

  // Internal feedback
  if (!args.source || args.source !== 'google') {
    let q = supabaseAdmin.from('system_feedback')
      .select('*')
      .order('created_at', { ascending: false })
    if (args.start_date) q = q.gte('created_at', args.start_date)
    if (args.end_date) q = q.lte('created_at', args.end_date)

    const { data } = await q.limit(30)

    if (data?.length) {
      parts.push(`Internal Feedback (${data.length}): ${data.map((f: any) => `[${f.category || f.type || '?'}] ${(f.message || f.comments || f.content || '').slice(0, 80)}`).join('\n')}`)
    }
  }

  return parts.length ? parts.join('\n\n') : `No feedback for ${args.start_date || 'all'} to ${args.end_date || 'now'}.`
}

// ── 10. Stores ──
async function queryStores(): Promise<string> {
  const todayLA = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
  const todayDowStr = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short' }).format(new Date())
  const dowIdxMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  const todayDow = dowIdxMap[todayDowStr] ?? 0
  const officialToday = getOfficialStoreHolidaySchedule(todayLA)

  const [storesRes, specialTodayRes, cfgRes] = await Promise.all([
    supabaseAdmin
      .from('stores')
      .select('id, name, code, external_id, address, city, state, zip_code, phone, is_active, has_drive_thru, opening_time, closing_time, weekly_hours, supervisor_name')
      .eq('is_active', true)
      .order('id', { ascending: true }),
    supabaseAdmin
      .from('phone_special_hours')
      .select('store_id, event_date, holiday_name, is_closed, open_time, close_time')
      .eq('event_date', todayLA)
      .limit(30),
    supabaseAdmin
      .from('phone_agent_config')
      .select('store_id, dining_room_early_close_minutes')
      .limit(30)
  ])
  if (storesRes.error) return `Error: ${storesRes.error.message}`
  const data = storesRes.data || []
  if (!data.length) return 'No active stores found.'

  const specialRows = specialTodayRes.data || []
  const earlyCloseByStore = new Map<number, number>()
  for (const c of cfgRes.data || []) {
    if (c?.store_id != null && typeof c.dining_room_early_close_minutes === 'number') {
      earlyCloseByStore.set(Number(c.store_id), Math.max(0, Math.round(c.dining_room_early_close_minutes)))
    }
  }

  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const formatWeekly = (wh: any): string => {
    if (!Array.isArray(wh) || wh.length === 0) return ''
    return [...wh]
      .sort((a, b) => Number(a?.day ?? 0) - Number(b?.day ?? 0))
      .map((d: any) => `${dayNames[Number(d?.day)] ?? d?.day}:${d?.is_closed ? 'CLOSED' : `${d?.open || '-'}-${d?.close || '-'}`}`)
      .join(', ')
  }

  const resolveTodayEffective = (s: any): string => {
    const sid = Number(s.id)
    const whArr = Array.isArray(s.weekly_hours) ? s.weekly_hours : []
    const regSlot = whArr.find((d: any) => Number(d?.day) === todayDow)
    const regClosed = Boolean(regSlot?.is_closed) || /^closed$/i.test(String(regSlot?.open || '')) || /^closed$/i.test(String(regSlot?.close || ''))
    const regOpen = regSlot?.open ? String(regSlot.open).slice(0, 5) : (s.opening_time ? String(s.opening_time).slice(0, 5) : '09:00')
    const regClose = regSlot?.close ? String(regSlot.close).slice(0, 5) : (s.closing_time ? String(s.closing_time).slice(0, 5) : '00:00')

    const sp =
      specialRows.find((r: any) => r.store_id != null && Number(r.store_id) === sid) ||
      specialRows.find((r: any) => r.store_id == null) ||
      null

    let isClosed = regClosed
    let effOpen = regOpen
    let effClose = regClose
    let holidayTag = ''

    if (sp) {
      isClosed = Boolean(sp.is_closed)
      effOpen = sp.open_time ? String(sp.open_time).slice(0, 5) : regOpen
      effClose = sp.close_time ? String(sp.close_time).slice(0, 5) : regClose
      holidayTag = sp.holiday_name || officialToday?.holiday_name_es || 'Horario especial'
    } else if (officialToday) {
      isClosed = officialToday.is_closed || regClosed
      effOpen = officialToday.open_time || regOpen
      effClose = officialToday.close_time || regClose
      holidayTag = officialToday.holiday_name_es
    }

    if (isClosed) {
      return `CLOSED ALL DAY${holidayTag ? ` (${holidayTag})` : ''}`
    }
    const earlyMin = earlyCloseByStore.has(sid) ? earlyCloseByStore.get(sid)! : sid === 6 ? 60 : 0
    const isJointEarlyClose = Boolean(holidayTag) && effClose === '16:00'
    const drNote =
      earlyMin > 0
        ? isJointEarlyClose
          ? ' [Comedor y Drive-Thru cierran juntos 4:00 PM]'
          : ` [Comedor cierra ${earlyMin === 60 ? '1h' : `${earlyMin}m`} antes que Drive-Thru]`
        : ''
    return `${effOpen}-${effClose}${holidayTag ? ` (${holidayTag})` : ''}${drNote}`
  }

  const lines = data.map((s: any) => {
    const weeklyStr = formatWeekly(s.weekly_hours)
    const todayStr = resolveTodayEffective(s)
    return `${clean(s.name)} (Code: ${s.code || '-'}) | ID: ${s.id} | External: ${s.external_id || '-'} | Active: ${s.is_active} | Drive-Thru: ${s.has_drive_thru} | Today (${todayLA}): ${todayStr} | Weekly: ${weeklyStr || `${s.opening_time || '-'}-${s.closing_time || '-'}`} | Supervisor: ${s.supervisor_name || '-'} | ${s.address || ''}, ${s.city || ''}, ${s.state || ''} ${s.zip_code || ''}`
  })
  return `Active Stores (${data.length}) — Effective Date ${todayLA}:\n${lines.join('\n')}`
}

// ── 11. Menu & Recipes ──
async function queryMenuRecipes(args: any): Promise<string> {
  const parts: string[] = []

  let menuItems: any[] = []
  const searchTerm = args.item_name || ''

  if (searchTerm) {
    // STEP 1: Search REAL menu items first (not modifiers)
    const { data: mainItems } = await supabaseAdmin.from('toast_menu_items')
      .select('guid, name, price, group_name, is_modifier, recipe_na')
      .eq('active', true)
      .eq('is_modifier', false)
      .ilike('name', `%${searchTerm}%`)
      .order('name').limit(50)

    // STEP 2: Also search by group_name for broader matches
    const { data: groupItems } = await supabaseAdmin.from('toast_menu_items')
      .select('guid, name, price, group_name, is_modifier, recipe_na')
      .eq('active', true)
      .eq('is_modifier', false)
      .ilike('group_name', `%${searchTerm}%`)
      .order('name').limit(50)

    // STEP 2B: Match canonical Party Tray / Fiesta Platter / Charola queries ("15-20 People", "Party Tray", etc.)
    const normSearch = searchTerm.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    const rangeMatch = normSearch.match(/\b(15\s*-\s*20|20\s*-\s*25|25\s*-\s*30|30\s*-\s*40)\b/)
    const isPartyTrayQuery =
      Boolean(rangeMatch) || /\b(?:party\s*trays?|fiesta\s*platters?|charolas?|banquetes?|catering)\b/.test(normSearch)
    let partyTrayItems: any[] = []
    if (isPartyTrayQuery) {
      const targetSize = rangeMatch ? (rangeMatch[1].replace(/\s+/g, '') as PartyTraySize) : null
      const matchingGuids = Object.entries(PARTY_TRAY_KNOWN_TOAST_GUIDS)
        .filter(([, sz]) => !targetSize || sz === targetSize)
        .map(([g]) => g)
      if (matchingGuids.length > 0) {
        const { data: ptRows } = await supabaseAdmin
          .from('toast_menu_items')
          .select('guid, name, price, group_name, is_modifier, recipe_na')
          .eq('active', true)
          .in('guid', matchingGuids)
          .order('price')
        partyTrayItems = ptRows || []
      }
    }

    // Merge unique results
    const seen = new Set<string>()
    const merged: any[] = []
    for (const item of [...(mainItems || []), ...(groupItems || []), ...partyTrayItems]) {
      if (!seen.has(item.guid)) { seen.add(item.guid); merged.push(item) }
    }
    menuItems = merged

    // STEP 3: If no real items, try modifiers too
    if (menuItems.length === 0) {
      const { data: allItems } = await supabaseAdmin.from('toast_menu_items')
        .select('guid, name, price, group_name, is_modifier, recipe_na')
        .eq('active', true)
        .ilike('name', `%${searchTerm}%`)
        .order('name').limit(50)
      menuItems = allItems || []
    }
  } else if (args.group_name) {
    const { data } = await supabaseAdmin.from('toast_menu_items')
      .select('guid, name, price, group_name, is_modifier, recipe_na')
      .eq('active', true)
      .ilike('group_name', `%${args.group_name}%`)
      .order('name').limit(100)
    menuItems = data || []
  } else {
    const { data } = await supabaseAdmin.from('toast_menu_items')
      .select('guid, name, price, group_name, is_modifier, recipe_na')
      .eq('active', true).eq('is_modifier', false).order('group_name').limit(200)
    menuItems = data || []
  }

  if (!menuItems.length) return `No menu items found for "${searchTerm || args.group_name || 'all'}".`

  // Show found items
  const mainDishes = menuItems.filter(m => !m.is_modifier)
  const modifiers = menuItems.filter(m => m.is_modifier)

  if (mainDishes.length) {
    const lines = mainDishes.map(m => `${m.name}: ${fmt$(Number(m.price) || 0)} [${m.group_name || '?'}]`)
    parts.push(`Menu Items (${mainDishes.length}):\n${lines.join('\n')}`)
  }
  if (modifiers.length) {
    const lines = modifiers.map(m => `${m.name}: ${fmt$(Number(m.price) || 0)} [${m.group_name || '?'}]`)
    parts.push(`Add-ons/Modifiers (${modifiers.length}):\n${lines.join('\n')}`)
  }

  // RECIPE DETAILS — look up ingredients by GUID, strictly separating pure Food Cost from 4-channel Packaging (cogs_*)
  const guids = menuItems.map(m => m.guid).filter(Boolean)
  if (guids.length > 0) {
    const hasVirtualPartyTray = menuItems.some(
      (m) => !m.recipe_na && !m.is_modifier && isPartyTrayMenuItem(String(m.name || ''), String(m.guid || ''))
    )
    const { data: recipes, error: recErr } = await supabaseAdmin.from('recipes')
      .select('toast_menu_item_guid, inventory_item_id, quantity, unit, type')
      .in('toast_menu_item_guid', guids)

    if (recErr) {
      parts.push(`Recipe lookup error: ${recErr.message}`)
    } else if ((recipes && recipes.length > 0) || hasVirtualPartyTray) {
      let invItems: any[] = []
      if (hasVirtualPartyTray) {
        const { data: allInv } = await supabaseAdmin
          .from('inventory_items')
          .select('id, sku, name, purchase_unit_cost, unit_type, unit_measure, yield_percent, quantity_per_unit')
          .order('id', { ascending: true })
          .limit(2000)
        invItems = allInv || []
      } else {
        const invIds = [...new Set((recipes || []).map(r => r.inventory_item_id).filter(Boolean))]
        if (invIds.length > 0) {
          const { data: subsetInv } = await supabaseAdmin
            .from('inventory_items')
            .select('id, name, sku, purchase_unit_cost, unit_type, unit_measure, yield_percent, quantity_per_unit')
            .in('id', invIds)
          invItems = subsetInv || []
        }
      }

      const invMap: Record<string, { name: string; data: InventoryCostData }> = {}
      invItems.forEach((i: any) => {
        invMap[i.id] = {
          name: i.name,
          data: {
            purchase_unit_cost: Number(i.purchase_unit_cost) || 0,
            quantity_per_unit: Number(i.quantity_per_unit) || 1,
            unit_measure: i.unit_measure || '',
            unit_type: i.unit_type || '',
            yield_percent: Number(i.yield_percent) || 100,
          },
        }
      })

      const dbRecipesByGuid = new Map<string, any[]>()
      for (const r of recipes || []) {
        const g = String(r.toast_menu_item_guid || '')
        if (!g) continue
        if (!dbRecipesByGuid.has(g)) dbRecipesByGuid.set(g, [])
        dbRecipesByGuid.get(g)!.push(r)
      }

      const channelShortLabel: Record<string, string> = {
        cogs_dine_in: 'FH',
        cogs_takeout: 'ToGo',
        cogs_drive_thru: 'DT',
        cogs_delivery: 'Del',
      }

      const recipeOutput: string[] = []
      for (const m of menuItems) {
        if (!m.guid || m.recipe_na) continue
        const isPartyTray = !m.is_modifier && isPartyTrayMenuItem(String(m.name || ''), String(m.guid))
        let rowsForItem = dbRecipesByGuid.get(m.guid) || []
        if (isPartyTray) {
          const groupLower = String(m.group_name || '').toLowerCase()
          const isDel = /3rd\s*party|delivery|uber|door|grub/.test(groupLower)
          const virtualParty = buildPartyTrayVirtualIngredients({
            itemName: String(m.name || ''),
            unitPrice: Number(m.price) || 0,
            toastGuid: String(m.guid),
            isDeliveryChannel: isDel,
            modifierTexts: searchTerm ? [searchTerm] : undefined,
            inventoryItems: invItems as any,
          })
          rowsForItem = virtualParty.ingredients
        }
        if (!rowsForItem.length) continue

        const price = Number(m.price) || 0
        let foodCost = 0
        let cogsDineIn = 0
        let cogsTakeout = 0
        let cogsDriveThru = 0
        let cogsDelivery = 0
        let hasExplicitDt = false

        const foodLines: string[] = []
        const pkgGrouped = new Map<string, { name: string; unit: string; unitPriceStr: string; channels: string[]; maxCost: number }>()

        for (const r of rowsForItem) {
          const rType = String(r.type || 'cooked').trim().toLowerCase() || 'cooked'
          const inv = invMap[r.inventory_item_id]
          if (!inv) {
            if (!rType.startsWith('cogs_')) {
              foodLines.push(`  [Food] ?: ${r.quantity} ${r.unit} (ingredient not found)`)
            }
            continue
          }
          const cost = calculateIngredientCost(Number(r.quantity) || 0, String(r.unit || 'pza'), inv.data, rType)
          const costPerUnit = (inv.data.purchase_unit_cost || 0) / (inv.data.quantity_per_unit || 1)

          if (!rType.startsWith('cogs_')) {
            foodCost += cost
            foodLines.push(
              `  [Food] ${inv.name}: ${r.quantity} ${r.unit} × ${fmt$(costPerUnit)}/${inv.data.unit_measure || 'u'} = ${fmt$(cost)}${(inv.data.yield_percent || 100) < 100 ? ` (yield ${inv.data.yield_percent}%)` : ''}`
            )
          } else {
            if (rType === 'cogs_dine_in') cogsDineIn += cost
            else if (rType === 'cogs_takeout') cogsTakeout += cost
            else if (rType === 'cogs_drive_thru') {
              cogsDriveThru += cost
              hasExplicitDt = true
            } else if (rType === 'cogs_delivery') cogsDelivery += cost

            const pKey = `${r.inventory_item_id}::${r.unit}`
            const existing = pkgGrouped.get(pKey) || {
              name: inv.name,
              unit: String(r.unit || 'pza'),
              unitPriceStr: `${fmt$(costPerUnit)}/${inv.data.unit_measure || 'u'}`,
              channels: [],
              maxCost: 0,
            }
            existing.channels.push(`${channelShortLabel[rType] || rType}:${r.quantity} (${fmt$(cost)})`)
            if (cost > existing.maxCost) existing.maxCost = cost
            pkgGrouped.set(pKey, existing)
          }
        }

        // Canonical Drive-Thru -> Takeout fallback & Party Tray full-kit parity (matches lib/inventory/costs.ts & /api/inventory/costs)
        if (!hasExplicitDt && cogsTakeout > 0) {
          cogsDriveThru = cogsTakeout
        }
        if (isPartyTray) {
          cogsDineIn = cogsTakeout
          cogsDriveThru = cogsTakeout
          cogsDelivery = cogsTakeout
        }
        const refPkgCost = Math.max(cogsDineIn, cogsTakeout, cogsDriveThru, cogsDelivery)
        const foodPctStr = price > 0 && foodCost > 0 ? `${((foodCost / price) * 100).toFixed(2)}%` : 'N/A'
        const pkgPctStr = price > 0 && refPkgCost > 0 ? `${((refPkgCost / price) * 100).toFixed(2)}%` : '0.00%'
        const netMarginStr =
          price > 0 && foodCost > 0 ? `${(((price - foodCost - refPkgCost) / price) * 100).toFixed(1)}%` : '?'

        const pkgLines = Array.from(pkgGrouped.values()).map(
          (p) => `  [Packaging] ${p.name} (${p.unitPriceStr}): ${p.channels.join(' | ')}`
        )
        const allLines = [...foodLines, ...pkgLines]

        recipeOutput.push(
          `📦 ${m.name} [${m.group_name || '?'}]${isPartyTray ? ' (Virtual Party Tray)' : ''} — Price: ${fmt$(price)} | Pure Food Cost: ${fmt$(foodCost)} (${foodPctStr}) | Packaging by Channel (FH ${fmt$(cogsDineIn)} / ToGo ${fmt$(cogsTakeout)} / DT ${fmt$(cogsDriveThru)} / Del ${fmt$(cogsDelivery)} · max ${pkgPctStr}) | Net Margin (post-COGS): ${netMarginStr}\n${allLines.join('\n')}`
        )
      }

      if (recipeOutput.length > 0) {
        parts.push(`\nRecipe Breakdown (Pure Food Cost separated from 4-Channel Packaging):\n${recipeOutput.join('\n\n')}`)
      } else {
        parts.push(`No recipes configured for these items in the system.`)
      }
    } else {
      parts.push(`No recipes configured for these items in the system.`)
    }
  }

  return parts.join('\n\n')
}

// ── 12. Checklists ──
async function queryChecklists(args: any): Promise<string> {
  const { idToName } = await getStoreMaps()
  const parts: string[] = []

  // Assistant checklists
  if (!args.type || args.type !== 'manager') {
    let q = supabaseAdmin.from('assistant_checklists')
      .select('id, store_id, checklist_type, checklist_date, shift, score, user_name, estatus_manager, estatus_admin, estatus_supervisor')
      .gte('checklist_date', args.start_date).lte('checklist_date', args.end_date)
      .order('checklist_date', { ascending: false })
    const { data } = await q.limit(200)

    if (data?.length) {
      let filtered = data
      if (args.store_name) {
        const sn = args.store_name.toLowerCase()
        filtered = data.filter(c => (idToName[c.store_id] || '').toLowerCase().includes(sn))
      }
      const avgScore = filtered.length > 0 ? Math.round(filtered.reduce((s, c) => s + (Number(c.score) || 0), 0) / filtered.length) : 0
      const byStore: Record<string, number> = {}
      filtered.forEach(c => { const n = idToName[c.store_id] || '?'; byStore[n] = (byStore[n] || 0) + 1 })
      const storeLines = Object.entries(byStore).sort((a, b) => b[1] - a[1]).map(([n, c]) => `${n}: ${c}`)
      parts.push(`Assistant Checklists (${filtered.length}): Avg Score: ${avgScore}%\nBy Store: ${storeLines.join(' | ')}\nRecent: ${filtered.slice(0, 10).map(c => `${c.checklist_date} ${idToName[c.store_id] || '?'} ${c.user_name || '?'} (${c.shift || '?'}) Score:${c.score}%`).join('\n')}`)
    }
  }

  // Manager checklists
  if (!args.type || args.type !== 'assistant') {
    let q = supabaseAdmin.from('manager_checklists')
      .select('id, store_id, manager_name, checklist_date, shift, score, estatus_admin, estatus_supervisor')
      .gte('checklist_date', args.start_date).lte('checklist_date', args.end_date)
      .order('checklist_date', { ascending: false })
    const { data } = await q.limit(200)

    if (data?.length) {
      let filtered = data
      if (args.store_name) {
        const sn = args.store_name.toLowerCase()
        filtered = data.filter(c => (idToName[c.store_id] || '').toLowerCase().includes(sn))
      }
      const avgScore = filtered.length > 0 ? Math.round(filtered.reduce((s, c) => s + (Number(c.score) || 0), 0) / filtered.length) : 0
      parts.push(`Manager Checklists (${filtered.length}): Avg Score: ${avgScore}%\nRecent: ${filtered.slice(0, 10).map(c => `${c.checklist_date} ${idToName[c.store_id] || '?'} ${c.manager_name || '?'} (${c.shift || '?'}) Score:${c.score}%`).join('\n')}`)
    }
  }

  return parts.length ? parts.join('\n\n') : `No checklists for ${args.start_date} to ${args.end_date}.`
}

// ── 13. Violations, Budgets, Evaluations, Inspection Comments ──
async function queryViolationsBudgets(args: any): Promise<string> {
  const { idToName } = await getStoreMaps()
  const parts: string[] = []
  const dt = args.data_type || 'all'

  // Punch violations
  if (dt === 'all' || dt === 'violations') {
    let vQuery = supabaseAdmin.from('punch_violations')
      .select('id, store_id, employee_toast_guid, business_date, violation_type, in_time, out_time, actual_minutes, allowed_minutes, status')
      .gte('business_date', args.start_date).lte('business_date', args.end_date)
      .order('business_date', { ascending: false })

    if (args.store_name) {
      const extIds = await getStoreExtIdsByName(args.store_name)
      if (extIds.length) vQuery = vQuery.in('store_id', extIds)
    }

    const { data } = await vQuery.limit(1000)
    const vGuids = Array.from(new Set((data || []).map((v: any) => v.employee_toast_guid).filter(Boolean)))
    const [{ data: empByToast }, { data: empByV2 }] = await Promise.all([
      vGuids.length
        ? supabaseAdmin.from('toast_employees').select('toast_guid, v2_toast_guid, first_name, last_name, chosen_name').in('toast_guid', vGuids)
        : Promise.resolve({ data: [] as any[] }),
      vGuids.length
        ? supabaseAdmin.from('toast_employees').select('toast_guid, v2_toast_guid, first_name, last_name, chosen_name').in('v2_toast_guid', vGuids)
        : Promise.resolve({ data: [] as any[] })
    ])

    const empMap: Record<string, string> = {}
    ;[...(empByToast || []), ...(empByV2 || [])].forEach((e: any) => {
      const fullName = `${e.first_name || ''} ${e.last_name || ''}`.trim() || e.chosen_name || '?'
      if (e.toast_guid) empMap[e.toast_guid] = fullName
      if (e.v2_toast_guid) empMap[e.v2_toast_guid] = fullName
    })

    if (data?.length) {
      let filtered = data
      if (args.store_name) {
        const sn = normText(args.store_name)
        filtered = data.filter(v => normText(idToName[v.store_id] || '').includes(sn))
      }
      const byType: Record<string, number> = {}
      const byEmp: Record<string, { total: number; types: Record<string, number>; store: string; dates: string[] }> = {}
      filtered.forEach(v => {
        const vt = v.violation_type || '?'
        byType[vt] = (byType[vt] || 0) + 1
        const empName = empMap[v.employee_toast_guid] || v.employee_toast_guid || '?'
        const stName = idToName[v.store_id] || '?'
        if (!byEmp[empName]) byEmp[empName] = { total: 0, types: {}, store: stName, dates: [] }
        byEmp[empName].total++
        byEmp[empName].types[vt] = (byEmp[empName].types[vt] || 0) + 1
        if (byEmp[empName].dates.length < 25) {
          byEmp[empName].dates.push(`${v.business_date} (${vt}${v.actual_minutes ? `: ${Number(v.actual_minutes).toFixed(0)}m` : ''})`)
        }
      })
      const typeLines = Object.entries(byType).sort((a, b) => b[1] - a[1]).map(([t, c]) => `${t}: ${c}`)
      const empLines = Object.entries(byEmp).sort((a, b) => b[1].total - a[1].total).slice(0, 25).map(([name, info]) => {
        const tBreakdown = Object.entries(info.types).map(([k, c]) => `${k}:${c}`).join(', ')
        return `- ${name} [${info.store}]: ${info.total} violations (${tBreakdown}) | Recent: ${info.dates.slice(0, 8).join(', ')}`
      })
      parts.push(`Punch Violations (${filtered.length}):\nBy Type: ${typeLines.join(' | ')}\nBy Employee:\n${empLines.join('\n')}`)
    }
  }

  // Weekly budgets
  if (dt === 'all' || dt === 'budgets') {
    const { data } = await supabaseAdmin.from('weekly_budgets')
      .select('store_id, week_start, sales_projections, labor_target')
      .gte('week_start', args.start_date).lte('week_start', args.end_date)
      .order('week_start', { ascending: false }).limit(100)
    if (data?.length) {
      const lines = data.map(b => `${idToName[b.store_id] || '?'} (${b.week_start}): Target Sales: ${JSON.stringify(b.sales_projections)} | Labor Target: ${b.labor_target || '?'}%`)
      parts.push(`Weekly Budgets (${data.length}):\n${lines.join('\n')}`)
    }
  }

  // Staff evaluations
  if (dt === 'all' || dt === 'evaluations') {
    const { data } = await supabaseAdmin.from('staff_evaluations')
      .select('id, store_id, evaluation_date, evaluator_name, evaluated_name, evaluated_role, desempeno_general, fortalezas, areas_mejora')
      .gte('evaluation_date', args.start_date).lte('evaluation_date', args.end_date)
      .order('evaluation_date', { ascending: false }).limit(50)
    if (data?.length) {
      let filtered = data
      if (args.store_name) {
        const sn = normText(args.store_name)
        filtered = data.filter(e => normText(idToName[e.store_id] || '').includes(sn))
      }
      const lines = filtered.map(e => `${e.evaluation_date} ${idToName[e.store_id] || '?'}: ${e.evaluated_name} (${e.evaluated_role || '?'}) by ${e.evaluator_name} — Rating: ${e.desempeno_general || '?'}/5 | Strengths: ${(e.fortalezas || '').slice(0, 80)} | Improve: ${(e.areas_mejora || '').slice(0, 80)}`)
      parts.push(`Staff Evaluations (${filtered.length}):\n${lines.join('\n')}`)
    }
  }

  // Inspection comments + real supervisor inspection findings/observations (LA 6:00 AM business-day window)
  if (dt === 'all' || dt === 'inspection_comments') {
    const startIso = String(args.start_date || '').trim()
    const endIso = String(args.end_date || '').trim()
    const windowStartIso = isValidIsoDate(startIso)
      ? new Date(getBusinessDayStartMs(`${startIso}T20:00:00Z`)).toISOString()
      : `${startIso}T14:00:00.000Z`
    const windowEndIso = isValidIsoDate(endIso)
      ? new Date(getBusinessDayStartMs(`${addDaysIso(endIso, 1)}T20:00:00Z`)).toISOString()
      : `${endIso}T23:59:59.999Z`

    const { data: commentsData } = await supabaseAdmin
      .from('inspection_comments')
      .select('id, inspection_id, user_name, user_role, content, created_at')
      .gte('created_at', windowStartIso)
      .lt('created_at', windowEndIso)
      .order('created_at', { ascending: false })
      .limit(50)

    if (commentsData?.length) {
      const lines = commentsData.map(
        c => `[${c.created_at?.slice(0, 10)}] ${c.user_name} (${c.user_role}): ${(c.content || '').slice(0, 120)}`
      )
      parts.push(`Inspection Comments (${commentsData.length}):\n${lines.join('\n')}`)
    }

    let inspQuery = supabaseAdmin
      .from('supervisor_inspections')
      .select('id, store_id, supervisor_name, inspection_date, overall_score, findings_count, failed_items_count, partial_items_count, correction_status, observaciones')
      .gte('inspection_date', startIso)
      .lte('inspection_date', endIso)
      .order('inspection_date', { ascending: false })
      .limit(50)

    if (args.store_name) {
      const storeIds = await getStoreIdsByName(args.store_name)
      if (storeIds.length) inspQuery = inspQuery.in('store_id', storeIds)
    }

    const { data: inspRows } = await inspQuery
    const notable = (inspRows || []).filter(
      r => (Number(r.findings_count) || 0) > 0 || (r.observaciones && r.observaciones.trim().length > 0) || r.correction_status === 'action_required' || r.correction_status === 'corrected'
    )
    if (notable.length > 0) {
      const findingLines = notable.slice(0, 25).map(r => {
        const st = formatStoreDisplayName(idToName[r.store_id] || '') || idToName[r.store_id] || '?'
        const obs = (r.observaciones || '').trim().slice(0, 120)
        return `[${r.inspection_date}] ${st} (${r.supervisor_name || '?'}) — ${r.overall_score ?? 'N/A'}% | findings=${r.findings_count || 0} | corr=${r.correction_status || 'none'}${obs ? ` | "${obs}"` : ''}`
      })
      parts.push(`Supervisor Inspection Findings & Observations (${notable.length}):\n${findingLines.join('\n')}`)
    }
  }

  return parts.length ? parts.join('\n\n') : `No data for ${args.start_date} to ${args.end_date}.`
}

// ── 14. Product Mix & Meat Consumption ──
async function queryProductMix(args: any): Promise<string> {
  const parts: string[] = []
  const dt = args.data_type || 'all'
  const startDate = String(args.start_date || '').trim()
  const endDate = String(args.end_date || '').trim()

  // Validar rango defensivo para proteger Supabase ci_small contra lecturas masivas de PMIX JSONB (~218 KB/fila)
  const maxAllowedDays = args.store_name ? 31 : 7
  const rangeCheck = validateDateRangeWithinMaxDays(startDate, endDate, maxAllowedDays)
  if (!rangeCheck.ok) {
    return `Rango inválido o demasiado amplio para consulta de Product Mix (${startDate}..${endDate}). ${rangeCheck.error || ''} (Máximo: ${maxAllowedDays} días${args.store_name ? '' : ' para las 15 tiendas juntas; especifica store_name para consultar hasta 31 días'}).`
  }

  // Resolver tienda explícitamente si fue solicitada (nunca caer silenciosamente a las 15 tiendas por typo)
  let matchExtIds: string[] | undefined = undefined
  let matchNumericIds: number[] | undefined = undefined
  if (args.store_name) {
    const resolvedExt = await getStoreExtIdsByName(args.store_name)
    const resolvedIds = await getStoreIdsByName(args.store_name)
    if (resolvedExt.length === 0 && resolvedIds.length === 0) {
      return `No se encontró ninguna sucursal que coincida con "${args.store_name}".`
    }
    matchExtIds = resolvedExt
    matchNumericIds = resolvedIds
  }

  // PMIX (product mix) — streaming por lotes seguros (<= 10 filas/lote = ~2.2 MB) evitando picos de RAM
  if (dt === 'all' || dt === 'pmix') {
    const itemTotals: Record<string, { qty: number; sales: number }> = {}
    const pmixRes = await readPmixDailyCacheChunked(supabaseAdmin, {
      storeGuids: matchExtIds,
      startDate,
      endDate,
      includeUpdatedAt: false,
      chunkRows: 10,
      maxRows: 120,
      onChunk: (chunk) => {
        for (const row of chunk) {
          const items = Array.isArray(row.items) ? row.items : []
          for (const item of items) {
            const name = item?.name || item?.menuItem || '?'
            if (!itemTotals[name]) itemTotals[name] = { qty: 0, sales: 0 }
            itemTotals[name].qty += Number(item?.quantity ?? item?.qty ?? 0)
            // ProductMixItem persiste ventas netas en `net_sales` (snake_case)
            itemTotals[name].sales += Number(item?.net_sales ?? item?.sales ?? item?.netSales ?? item?.amount ?? 0)
          }
        }
      },
    })

    if (pmixRes.totalRowsRead > 0) {
      const topItems = Object.entries(itemTotals)
        .sort((a, b) => b[1].sales - a[1].sales || b[1].qty - a[1].qty)
        .slice(0, 30)
        .map(([name, v]) => `${name}: ${v.qty} sold = ${fmt$(v.sales)}`)
      parts.push(
        `Product Mix ${startDate} to ${endDate} (${pmixRes.totalRowsRead} day-store records${pmixRes.truncated ? ', capped at 120 records' : ''}):\nTop Items:\n${topItems.join('\n')}`
      )
    }
  }

  // Meat consumption — usa RPC agregada SQL (evita truncamiento silencioso de .limit(500) sobre 360 MB)
  if (dt === 'all' || dt === 'meat') {
    const { data: rpcMeatRows, error: rpcMeatErr } = await supabaseAdmin.rpc(
      'get_meat_consumption_totals_by_type',
      {
        p_start_date: startDate,
        p_end_date: endDate,
        p_store_ids: matchNumericIds && matchNumericIds.length > 0 ? matchNumericIds : null,
      }
    )

    if (!rpcMeatErr && Array.isArray(rpcMeatRows) && rpcMeatRows.length > 0) {
      const meatLines = rpcMeatRows.map(
        (r: any) => `${r.meat_type || '?'}: ${Number(r.total_raw_lbs || 0).toFixed(1)} lbs`
      )
      parts.push(`Meat Consumption ${startDate} to ${endDate}:\n${meatLines.join('\n')}`)
    } else if (rpcMeatErr) {
      console.warn('[ChatTools] get_meat_consumption_totals_by_type error:', rpcMeatErr.message)
    }
  }

  return parts.length ? parts.join('\n\n') : `No product mix or meat data for ${startDate} to ${endDate}.`
}

// ── 15. Forecast ──
async function queryForecast(args: any): Promise<string> {
  const matchedStore = await resolveStoreByName(args.store_name || '')
  if (!matchedStore) {
    const { stores } = await getStoreMaps()
    return `Store matching "${args.store_name}" not found. Available stores: ${stores.map(s => clean(s.name)).join(', ')}`
  }
  
  const storeId = matchedStore.idStr
  const storeName = matchedStore.name
  const targetDate = args.target_date
  
  try {
    const forecast = await generateSmartForecast(storeId, targetDate)
    
    const trafficGrowth = forecast.ticket_growth_factor ?? forecast.growth_factor_applied ?? 1.0
    const trafficPercent = ((trafficGrowth - 1.0) * 100).toFixed(1)
    const trafficSign = Number(trafficPercent) >= 0 ? '+' : ''

    const lines = [
      `🔮 **Smart Forecast Projection (Intelligence v3.2) for ${storeName} on ${targetDate}**`,
      `================================================================`,
      `*   **Metodología:** ${forecast.methodology || 'ticket-based'}`,
      forecast.base_tickets ? `*   **Clientes Base Esperados (Tickets):** ${Math.round(forecast.base_tickets).toLocaleString()}` : `*   **Base Historical Sales:** ${fmt$(forecast.base_sales || 0)}`,
      forecast.avg_check_used ? `*   **Ticket Promedio Actual (Avg Check):** ${fmt$(forecast.avg_check_used)}` : '',
      Math.abs(Number(trafficPercent)) >= 0.1 ? `*   **Crecimiento de Tráfico Aplicado:** ${trafficSign}${trafficPercent}%` : '*   **Base reciente:** el nivel de tráfico ya está incorporado; no se duplica tendencia.',
      forecast.holiday_multiplier ? `*   **Multiplicador de Evento/Día Especial:** ${forecast.holiday_multiplier.toFixed(3)}x` : '',
      `*   **Ajuste de Clima:** ${forecast.weather_adjustment ? `⚠️ Factor ${forecast.weather_factor ?? 0.95}` : '✅ Clima Normal (1.0x)'}`,
      `*   **Ventas Netas Proyectadas:** **${fmt$(forecast.total_sales || 0)}**`,
      forecast.confidence_low != null && forecast.confidence_high != null
        ? `*   **Rango Operativo:** ${fmt$(forecast.confidence_low)} – ${fmt$(forecast.confidence_high)} (${forecast.sample_size || 0} comparables)`
        : '',
      ``,
      `| Hour | Projected Sales | Projected Tickets | Required Cooks | Required Cashiers | Reasoning |`,
      `| :--- | :-------------- | :---------------- | :------------- | :---------------- | :-------- |`
    ].filter(Boolean)
    
    const sortedHours = [...(forecast.hours || [])].sort((a, b) => a.hour - b.hour)
    const maxSales = forecast.hours?.reduce((m, hr) => hr.projected_sales > m ? hr.projected_sales : m, 0) || 1
    
    sortedHours.forEach(h => {
      const displayHour = h.hour >= 24 ? `${h.hour - 24}:00 (Next Day)` : `${h.hour}:00`
      const isPeak = h.projected_sales > 0 && h.projected_sales >= (maxSales * 0.85)
      
      const salesText = isPeak ? `🔥 **${fmt$(h.projected_sales)}**` : fmt$(h.projected_sales)
      
      lines.push(
        `| ${displayHour} | ${salesText} | ${h.projected_tickets.toFixed(0)} | ${h.required_kitchen} | ${h.required_foh} | ${h.reasoning} |`
      )
    })
    
    return lines.join('\n')
  } catch (error: any) {
    return `Error generating forecast: ${error.message}`
  }
}

// ── 15.1 Upcoming Events (Event Intelligence) ──
async function queryUpcomingEvents(args: any): Promise<string> {
  try {
    const todayPST = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
    let query = supabaseAdmin
      .from('event_intelligence')
      .select('event_date, event_name, event_type, event_scope, venue_name, impact_multiplier, description')
      .order('event_date', { ascending: true })

    if (args.target_date) {
      query = query.eq('event_date', args.target_date)
    } else {
      query = query.gte('event_date', todayPST).limit(20)
    }

    const { data: events, error } = await query
    if (error) return `Error al consultar eventos: ${error.message}`

    const officialHolidays = args.target_date
      ? (() => {
          const hit = getOfficialStoreHolidaySchedule(String(args.target_date))
          return hit ? [hit] : []
        })()
      : getUpcomingOfficialStoreHolidays(todayPST, 365)

    const lines: string[] = []
    if (events && events.length > 0) {
      lines.push(
        `🎉 **Eventos Detectados por Event Intelligence (${events.length})**`,
        `================================================================`
      )
      for (const ev of events) {
        const scopeBadge = ev.event_scope === 'national' ? '🇺🇸 Nacional' : ev.venue_name ? `📍 ${ev.venue_name}` : '🏙️ Regional'
        const impactEmoji = ev.impact_multiplier > 1.05 ? '🔥 Boost Alto' : ev.impact_multiplier > 1.0 ? '📈 Boost Leve' : ev.impact_multiplier < 0.8 ? '📉 Caída Fuerte' : ev.impact_multiplier < 0.95 ? '⚠️ Baja' : '⚖️ Neutral'
        lines.push(
          `• **${ev.event_date}** — **${ev.event_name}** (${scopeBadge})`,
          `  - Tipo: ${ev.event_type} | Impacto Base: **${ev.impact_multiplier}x** (${impactEmoji})`,
          `  - ${ev.description || 'Sin descripción'}`
        )
      }
    } else {
      lines.push(`📅 No hay eventos especiales registrados en Event Intelligence ${args.target_date ? `para el ${args.target_date}` : 'para los próximos días'}.`)
    }

    if (officialHolidays.length > 0) {
      lines.push(
        '',
        `🗓️ **Festivos Oficiales de Tacos Gavilan con Horario Especial (${officialHolidays.length})**`,
        `================================================================`
      )
      for (const h of officialHolidays) {
        const schedLabel = h.is_closed
          ? 'CERRADO TODO EL DÍA (15 sucursales)'
          : h.close_time
            ? `Apertura regular → Cierre temprano ${h.close_time} (#6 LA Central: Comedor y Drive-Thru cierran juntos 4:00 PM)`
            : h.open_time
              ? `Apertura tarde ${h.open_time} → Cierre regular`
              : 'Horario regular'
        lines.push(`• **${h.event_date}** — **${h.holiday_name_es}**: ${schedLabel}`)
      }
    }

    return lines.join('\n')
  } catch (e: any) {
    return `Error consultando eventos: ${e.message}`
  }
}

// ── 16. Calculate Breaks ──
async function calculateBreaks(args: any): Promise<string> {
  const matchedStore = await resolveStoreByName(args.store_name || '')
  if (!matchedStore) {
    const { stores } = await getStoreMaps()
    return `Store matching "${args.store_name}" not found. Available stores: ${stores.map(s => clean(s.name)).join(', ')}`
  }
  
  const storeId = matchedStore.idStr
  const storeExtId = matchedStore.externalId
  const storeName = matchedStore.name
  const targetDate = args.target_date
  
  try {
    const { data: dbShifts, error: shiftErr } = await supabaseAdmin
      .from('shifts')
      .select('*')
      .in('store_id', [storeExtId, storeId])
      .eq('shift_date', targetDate)
      
    if (shiftErr) return `Database error fetching shifts: ${shiftErr.message}`
    if (!dbShifts?.length) return `No scheduled shifts found for ${storeName} on ${targetDate}. Breaks can only be calculated for scheduled days.`
    
    const shiftEmpIds = [...new Set(dbShifts.map(s => s.employee_id).filter(Boolean))]
    const [{ data: employees }, { data: jobs }, { data: stationRows }] = await Promise.all([
      shiftEmpIds.length > 0
        ? supabaseAdmin.from('toast_employees').select('*').in('id', shiftEmpIds)
        : Promise.resolve({ data: [] as any[] }),
      supabaseAdmin.from('toast_jobs').select('*'),
      supabaseAdmin
        .from('station_assignments')
        .select('employee_id, assignment_date, main_station, sub_position, station_group')
        .eq('store_id', storeExtId)
        .eq('assignment_date', targetDate),
    ])
    
    const forecast = await generateSmartForecast(storeId, targetDate)
    const hours = forecast.hours || []
    
    const presentShifts = dbShifts.filter(s => s.employee_id !== null && s.is_callback !== true)
    
    const shiftsForAi = presentShifts.map(s => {
      const emp = (employees || []).find(e => String(e.id) === String(s.employee_id) || (e.toast_guid && e.toast_guid === s.employee_toast_guid))
      const extTitle = resolveShiftRoleTitle(s, emp, jobs || []) || (emp ? 'cook' : '')
      const employeeName = emp ? `${emp.first_name || ''} ${emp.last_name || ''}`.replace(/\s+/g, ' ').trim() : 'Unknown Staff'
      const isLeader = resolveShiftIsLeader(extTitle)
      const stationName = resolveShiftStationSummary(s, stationRows || [])
      
      return {
        ...s,
        is_leader: isLeader,
        job_title: extTitle,
        employee_name: employeeName,
        station_name: stationName,
      }
    })
    
    const { data: prefData } = await supabaseAdmin
      .from('break_manual_overrides')
      .select('*')
      .in('store_id', [storeExtId, storeId])
      .order('created_at', { ascending: false })
      .limit(3000)
      
    const learnedPrefs = prefData || []
    
    const calculatedShifts = scheduleBreaksWithDemand(shiftsForAi as any, hours, learnedPrefs)
    
    const lines = [
      `📅 **California-Compliant AI Breaks Schedule for ${storeName} on ${targetDate}**`,
      `========================================================================`,
      `🤖 *Processed by TEG AI Breaks Engine V31 Universal (Entry/Exit Order, ~2h Rest Cadence, Full-Row Learning, Temp Role Support & Pending Rebalance)*`,
      ``,
      `| Employee | Position | Shift Hours | Scheduled Lunches & Breaks |`,
      `| :--- | :--- | :--- | :--- |`
    ]
    
    calculatedShifts.forEach((s: any) => {
      const formatTime = (iso: string) => {
        try {
          const d = new Date(iso)
          return d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Los_Angeles' })
        } catch {
          return iso
        }
      }
      
      const startDisplay = formatTime(s.start_time)
      const endDisplay = formatTime(s.end_time)
      
      const breakTextList = (s.breaks_schedule || []).map((b: any) => {
        const typeLabel = b.type === 'meal_30' ? '🍔 Meal (30m)' : '☕ Break (10m)'
        return `**${typeLabel}:** ${formatTime(b.start_time)} - ${formatTime(b.end_time)}`
      })
      
      const breakSummary = breakTextList.length > 0 ? breakTextList.join('<br>') : '*None required (Short shift)*'
      
      lines.push(
        `| **${s.employee_name}** | ${s.job_title} | ${startDisplay} - ${endDisplay} | ${breakSummary} |`
      )
    })
    
    return lines.join('\n')
  } catch (error: any) {
    return `Error simulating breaks schedule: ${error.message}`
  }
}

// ── 17. Analyze Performance ──
async function analyzePerformance(args: any): Promise<string> {
  const matchedStore = await resolveStoreByName(args.store_name || '')
  if (!matchedStore) {
    const { stores } = await getStoreMaps()
    return `Store matching "${args.store_name}" not found. Available stores: ${stores.map(s => clean(s.name)).join(', ')}`
  }
  
  const storeExtId = matchedStore.externalId
  const storeName = matchedStore.name
  const { start_date, end_date } = args
  
  try {
    const AUDIT_PAGE_SIZE = 1000
    const AUDIT_MAX_PAGES = 15

    const salesData: any[] = []
    for (let page = 0; page < AUDIT_MAX_PAGES; page++) {
      const from = page * AUDIT_PAGE_SIZE
      const { data: batch, error } = await supabaseAdmin
        .from('sales_daily_cache')
        .select('id, business_date, net_sales, labor_cost, order_count')
        .eq('store_id', storeExtId)
        .gte('business_date', start_date)
        .lte('business_date', end_date)
        .order('business_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + AUDIT_PAGE_SIZE - 1)
      if (error) throw error
      if (!batch || batch.length === 0) break
      salesData.push(...batch)
      if (batch.length < AUDIT_PAGE_SIZE) break
    }

    const foodData: any[] = []
    for (let page = 0; page < AUDIT_MAX_PAGES; page++) {
      const from = page * AUDIT_PAGE_SIZE
      const { data: batch, error } = await supabaseAdmin
        .from('food_cost_daily_cache')
        .select('id, business_date, food_cost, total_cost, packaging_cost, asada_raw_lbs, asada_cost, net_sales, cost_percentage')
        .eq('store_id', storeExtId)
        .gte('business_date', start_date)
        .lte('business_date', end_date)
        .order('business_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + AUDIT_PAGE_SIZE - 1)
      if (error) throw error
      if (!batch || batch.length === 0) break
      foodData.push(...batch)
      if (batch.length < AUDIT_PAGE_SIZE) break
    }

    const violations: any[] = []
    for (let page = 0; page < AUDIT_MAX_PAGES; page++) {
      const from = page * AUDIT_PAGE_SIZE
      const { data: batch, error } = await supabaseAdmin
        .from('punch_violations')
        .select('id, violation_type, business_date')
        .eq('store_id', storeExtId)
        .gte('business_date', start_date)
        .lte('business_date', end_date)
        .order('id', { ascending: true })
        .range(from, from + AUDIT_PAGE_SIZE - 1)
      if (error) throw error
      if (!batch || batch.length === 0) break
      violations.push(...batch)
      if (batch.length < AUDIT_PAGE_SIZE) break
    }

    if (!salesData.length) {
      return `No actual sales data found for ${storeName} from ${start_date} to ${end_date} to perform audit.`
    }

    let totalSales = 0
    let totalLabor = 0
    let totalOrders = 0
    const daysWithSales = salesData.length

    salesData.forEach(d => {
      totalSales += Number(d.net_sales) || 0
      totalLabor += Number(d.labor_cost) || 0
      totalOrders += Number(d.order_count) || 0
    })

    let totalFoodCost = 0
    let totalPkgCost = 0
    let totalAsadaLbs = 0
    let totalAsadaCost = 0
    let fcSalesSum = 0
    let pkgSalesSum = 0
    foodData.forEach(f => {
      const fc = resolveCachedFoodCostDollars(f)
      const fs = Number(f.net_sales) || 0
      if (isInvalidFoodCostCacheRow(fc, fs) || fc <= 0 || fs <= 0) return
      totalFoodCost += fc
      const pkg = Math.max(0, Number(f.packaging_cost) || 0)
      if (pkg >= fs * 0.005) {
        totalPkgCost += pkg
        pkgSalesSum += fs
      }
      totalAsadaLbs += Number(f.asada_raw_lbs) || 0
      totalAsadaCost += Number(f.asada_cost) || ((Number(f.asada_raw_lbs) || 0) * 6.0)
      fcSalesSum += fs
    })

    const fcDenom = fcSalesSum > 0 ? fcSalesSum : totalSales
    const pkgDenom = pkgSalesSum > 0 ? pkgSalesSum : fcDenom
    const actualLaborPct = totalSales > 0 ? (totalLabor / totalSales) * 100 : 0
    const actualFoodPct = fcDenom > 0 && totalFoodCost > 0 ? (totalFoodCost / fcDenom) * 100 : 0
    const actualPkgPct = pkgDenom > 0 && totalPkgCost > 0 ? (totalPkgCost / pkgDenom) * 100 : 0
    const primeCostPct = actualLaborPct + actualFoodPct

    const laborTarget = 21.5
    const foodTarget = FOOD_COST_HEALTHY_MAX_PCT
    const primeTarget = 55.0

    const laborStatus = actualLaborPct <= laborTarget ? '🟢 HEALTHY (Cumple Meta)' : actualLaborPct <= 23.0 ? '🟡 WARNING (Elevado)' : '🔴 CRITICAL (Sobrepresupuesto)'
    const foodStatus = actualFoodPct > 0 ? (actualFoodPct <= foodTarget ? '🟢 HEALTHY (Cumple Meta)' : actualFoodPct <= FOOD_COST_WARNING_MAX_PCT ? '🟡 WARNING (Elevado)' : '🔴 CRITICAL (Alto Desperdicio/Precios)') : '⚪ N/A (Sin datos de recetas)'
    const primeStatus = primeCostPct > 0 ? (primeCostPct <= primeTarget ? '🟢 HEALTHY' : '🔴 CRITICAL (Fuera de Meta Global <=55%)') : '⚪ N/A'

    const lines = [
      `📊 **Operational Performance Deep Audit for ${storeName}**`,
      `📅 **Period:** ${start_date} to ${end_date} (${daysWithSales} days)`,
      `========================================================================`,
      `### 💰 Financial KPI scorecard`,
      `*   **Net Sales Total:** **${fmt$(totalSales)}** (Avg: ${fmt$(totalSales / daysWithSales)}/day)`,
      `*   **Total Orders:** **${totalOrders}** (ATV: ${fmt$(totalSales / (totalOrders || 1))})`,
      `*   **Labor Cost:** **${fmt$(totalLabor)}** | **${actualLaborPct.toFixed(1)}%** (Meta: <=21.5%) -> **${laborStatus}**`,
      `*   **Food Cost (Pure Food):** ${totalFoodCost > 0 ? `**${fmt$(totalFoodCost)}** | **${actualFoodPct.toFixed(1)}%**` : '*N/A*'} (Meta: <=32.0%, Crítico >35.0%) -> **${foodStatus}**`,
      `*   **Packaging & Disposables:** ${totalPkgCost > 0 ? `**${fmt$(totalPkgCost)}** | **${actualPkgPct.toFixed(1)}%**` : '*$0.00*'}`,
      ...(totalAsadaLbs > 0 ? [`*   **Carne Asada Theoretical:** **${totalAsadaLbs.toFixed(1)} lb** (${(totalAsadaLbs / 10).toFixed(1)} bags @ $60 = **${fmt$(totalAsadaCost)}**)`] : []),
      `*   **Prime Cost (Direct Labor + Pure Food):** ${primeCostPct > 0 ? `**${primeCostPct.toFixed(1)}%**` : '*N/A*'} (Meta: <=55.0%) -> **${primeStatus}**`,
      ``,
      `### ⚖️ Labor Compliance & Violations`,
      `*   **Total Punch Violations:** **${violations?.length || 0}** cases detected.`
    ]
    
    if (violations?.length) {
      const byType: Record<string, number> = {}
      violations.forEach(v => {
        byType[v.violation_type] = (byType[v.violation_type] || 0) + 1
      })
      Object.entries(byType).forEach(([type, count]) => {
        lines.push(`    *   ⚠️ **${type}:** ${count} cases`)
      })
    } else {
      lines.push(`    *   ✅ No California labor compliance violations detected during this period. Excellent shift discipline!`)
    }
    
    lines.push(
      ``,
      `### 🧠 Actionable Recommendations & Operations Intelligence`,
      `1.  **Labor Cost Optimization:**`
    )
    
    if (actualLaborPct > laborTarget) {
      const excessLaborAmt = totalLabor - (totalSales * (laborTarget / 100))
      lines.push(
        `    *   ⚠️ **Deviation:** Labor is **${(actualLaborPct - laborTarget).toFixed(1)}%** over target, representing an excess expenditure of **${fmt$(excessLaborAmt)}**.`
        + `\n    *   💡 **Action:** Review scheduled shifts against the smart hourly forecast using ` + '`query_forecast`.'
        + ` Consider dynamic mid-day cuts if actual sales do not track the forecast by 2 PM.`
      )
    } else {
      lines.push(`    *   ✅ **Excellent Roster Efficiency!** Labor is tracking at **${actualLaborPct.toFixed(1)}%**, which is below our 21.5% target ceiling. Maintain this scheduling pattern.`)
    }
    
    lines.push(`2.  **Food Cost and Margins:**`)
    if (actualFoodPct > foodTarget) {
      lines.push(
        `    *   ⚠️ **Theoretical Food Cost is ${actualFoodPct.toFixed(1)}%** (Meta: 32%).`
        + `\n    *   💡 **Action:** Check recipe margins and yield percentages of high-volume items (Combos, Tacos de Asada) using ` + '`query_menu_recipes`.'
        + ` Ensure prep amounts are strictly controlled using the production Prep tool to avoid organic waste.`
      )
    } else if (actualFoodPct > 0) {
      lines.push(`    *   ✅ **Food Cost under control:** Theoretical usage is at **${actualFoodPct.toFixed(1)}%**, showing perfect portion control and recipe accuracy.`)
    } else {
      lines.push(`    *   ℹ️ No recipe cost logs were parsed for this date range in Supabase cache. Run monthly sync.`)
    }
    
    return lines.join('\n')
  } catch (error: any) {
    return `Error running performance audit: ${error.message}`
  }
}

// ── 18. Execute Custom SQL (with Auto-Healing Store Join Sanitizer) ──
function sanitizeSqlStoreJoins(sql: string): string {
  let out = sql
  // If joining `stores` (with or without alias), rewrite `t.store_id = s.id` or `s.id = t.store_id`
  // so that BOTH Toast external_id (TEXT UUID) and numeric stores.id (BIGINT) match without type errors!
  const touchesStores = /\bstores\b/i.test(out)
  if (touchesStores) {
    out = out.replace(
      /(\b[a-zA-Z0-9_]+)\.store_id\s*=\s*(\b[a-zA-Z0-9_]+)\.id\b/gi,
      '($1.store_id::text = $2.external_id::text OR $1.store_id::text = $2.id::text)'
    )
    out = out.replace(
      /(\b[a-zA-Z0-9_]+)\.id\s*=\s*(\b[a-zA-Z0-9_]+)\.store_id\b/gi,
      '($1.external_id::text = $2.store_id::text OR $1.id::text = $2.store_id::text)'
    )
  }
  return out
}

const BLOCKED_SQL_TABLES_OR_IDENTIFIERS_RE =
  /\b(external_accounting_[a-z0-9_]*|integrations|bc_oauth_tokens|gavilan_pos_manager_pins|phone_call_status_tombstones|app_mobile_otp_challenges|users|pg_shadow|pg_authid|information_schema|pg_catalog)\b/i

const BLOCKED_SQL_SENSITIVE_COLS_RE =
  /\b(password|password_hash|google_refresh_token|refresh_token|access_token|pin_hash)\b/i

const BLOCKED_SQL_MUTATION_RE =
  /\b(insert|update|delete|drop|alter|truncate|grant|revoke|create|copy|execute|call|do)\b/i

const BLOCKED_SQL_DANGEROUS_FUNCS_RE =
  /\b(query_to_xml|query_to_xmlschema|query_to_xml_and_xmlschema|table_to_xml|table_to_xmlschema|table_to_xml_and_xmlschema|cursor_to_xml|schema_to_xml|database_to_xml|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|dblink|dblink_exec|dblink_connect|lo_import|lo_export)\b/i

const HEAVY_SQL_TABLES_RE =
  /\b(pmix_daily_cache|punches|meat_consumption_history|order_ready_announcements|dt_orders|delivery_platform_orders|sales_discounts_log|external_accounting_transactions|bc_todos|bc_attachment_cache|bc_comments|sales_daily_cache|inventory_counts|shifts|phone_calls|accounting_sales_packets|activity_logs|dt_halfhour_stats|toast_ticket_consumption_snapshots)\b/i

const HEAVY_SQL_TOAST_COLS_RE =
  /\b(raw_payload|raw_data|hourly_data|transcript)\b/i

export const EXECUTE_SQL_MAX_LIMIT = 200
export const EXECUTE_SQL_TIMEOUT_MS = 8_000

/**
 * Audita y normaliza cualquier consulta SQL de `execute_custom_sql` cumpliendo `server-db-protection.md` Ley 5:
 * - Solo lectura `SELECT`/`WITH`, sin mutaciones ni tablas restringidas.
 * - Bloqueo estricto de `LIMIT > 200` (o `FETCH FIRST > 200`) y envoltura garantizada `LIMIT 200`.
 * - Bloqueo de `SELECT *` / `alias.*` y columnas TOAST/JSONB sin filtro ni límite estrecho en tablas pesadas.
 */
export function auditCustomSqlGuardrails(
  rawQueryText: string,
  viewerRoleRaw: string = 'admin'
): { ok: true; cleanSql: string; boundedSql: string } | { ok: false; blockMessage: string } {
  const viewerRole = String(viewerRoleRaw || '').trim().toLowerCase()
  if (viewerRole !== 'admin' && viewerRole !== 'supervisor') {
    return {
      ok: false,
      blockMessage:
        'Access Denied (INTERNAL ONLY): execute_custom_sql is strictly restricted to admin and supervisor roles. Use the dedicated structured tools (query_sales, query_schedules, query_employees, query_inventory, etc.) instead.',
    }
  }

  let sqlQuery = String(rawQueryText || '').trim()
  if (!sqlQuery) {
    return { ok: false, blockMessage: 'Error: query_text parameter is required.' }
  }
  if (sqlQuery.endsWith(';')) {
    sqlQuery = sqlQuery.slice(0, -1).trim()
  }

  const normalizedForAudit = sqlQuery
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ')
    .replace(/["`]/g, '')
    .trim()

  if (
    !/^(select|with)\b/i.test(normalizedForAudit) ||
    sqlQuery.includes(';') ||
    sqlQuery.includes('\\') ||
    /\bu&\s*["']/i.test(sqlQuery) ||
    /\buescape\b/i.test(normalizedForAudit) ||
    BLOCKED_SQL_MUTATION_RE.test(normalizedForAudit) ||
    BLOCKED_SQL_DANGEROUS_FUNCS_RE.test(normalizedForAudit)
  ) {
    return {
      ok: false,
      blockMessage:
        'Security Policy Block (INTERNAL ONLY): Only single read-only SELECT / WITH queries without dynamic XML/escape functions are allowed in execute_custom_sql.',
    }
  }

  if (
    BLOCKED_SQL_TABLES_OR_IDENTIFIERS_RE.test(normalizedForAudit) ||
    BLOCKED_SQL_SENSITIVE_COLS_RE.test(normalizedForAudit)
  ) {
    return {
      ok: false,
      blockMessage:
        'Security Policy Block (INTERNAL ONLY): Direct SQL access to restricted accounting, credential, integration, OTP, or users tables is prohibited. Use dedicated authorized tools (e.g. query_employees, query_stores) when appropriate.',
    }
  }

  if (
    viewerRole !== 'admin' &&
    /\b(system_devices|device_access_logs|get_device_telemetry_summary)\b/i.test(normalizedForAudit)
  ) {
    return {
      ok: false,
      blockMessage:
        'Acceso denegado: El registro de Dispositivos Conectados y la bitácora de accesos son exclusivos para administradores de Tacos Gavilan.',
    }
  }

  // Enforce LIMIT <= 200 across every LIMIT / FETCH FIRST clause (server-db-protection.md Law 5)
  const limitMatches = Array.from(normalizedForAudit.matchAll(/\blimit\s+(\d+)\b/gi))
  for (const m of limitMatches) {
    const lim = parseInt(m[1], 10)
    if (Number.isFinite(lim) && lim > EXECUTE_SQL_MAX_LIMIT) {
      return {
        ok: false,
        blockMessage: `Performance Shield Block (INTERNAL ONLY): LIMIT ${lim} exceeds maximum allowed LIMIT ${EXECUTE_SQL_MAX_LIMIT} in execute_custom_sql (server-db-protection.md). Reduce LIMIT to <= ${EXECUTE_SQL_MAX_LIMIT} or aggregate in SQL (COUNT, SUM, AVG, GROUP BY).`,
      }
    }
  }
  const fetchMatches = Array.from(normalizedForAudit.matchAll(/\bfetch\s+(?:first|next)\s+(\d+)\s+rows?\b/gi))
  for (const m of fetchMatches) {
    const lim = parseInt(m[1], 10)
    if (Number.isFinite(lim) && lim > EXECUTE_SQL_MAX_LIMIT) {
      return {
        ok: false,
        blockMessage: `Performance Shield Block (INTERNAL ONLY): FETCH ${lim} ROWS exceeds maximum allowed LIMIT ${EXECUTE_SQL_MAX_LIMIT} in execute_custom_sql.`,
      }
    }
  }

  // Detect SELECT * or alias.* without falsely matching COUNT(*) or arithmetic a * b
  const hasSelectStar =
    /\bselect\s+(?:distinct\s+)?\*/i.test(normalizedForAudit) ||
    /\bselect\b[\s\S]*?(?:,\s*|\s)[a-z0-9_]+\.\*/i.test(normalizedForAudit)
  const hasWhereFilter = /\bwhere\b/i.test(normalizedForAudit)
  const hasTightToastLimit = /\blimit\s+([1-9]|1[0-5])\b/i.test(normalizedForAudit)

  // Blindaje RAM Supabase ci_small: bloquear escaneos masivos JSONB directos sobre pmix_daily_cache (411 MB TOAST)
  if (/\bpmix_daily_cache\b/i.test(normalizedForAudit)) {
    const touchesHeavyItems =
      hasSelectStar ||
      /\bitems\b/i.test(normalizedForAudit) ||
      /\bjsonb_array_elements\b/i.test(normalizedForAudit)
    if (touchesHeavyItems && (!hasWhereFilter || !hasTightToastLimit)) {
      return {
        ok: false,
        blockMessage:
          'Performance Shield Block (INTERNAL ONLY): Direct unbounded SQL scans over pmix_daily_cache.items (~218 KB JSONB/row) are blocked to protect database RAM. Use the dedicated chunked tool `query_product_mix` instead, or restrict your SQL query to metadata columns (store_id, business_date, updated_at) or WHERE + LIMIT <= 15.',
      }
    }
  }

  // Blindaje general para todas las tablas pesadas (>30-413 MB): cero SELECT *, cero TOAST blobs sin filtro, y filtro/límite obligatorio
  const heavyMatch = normalizedForAudit.match(HEAVY_SQL_TABLES_RE)
  if (heavyMatch) {
    const heavyTable = heavyMatch[1]
    if (hasSelectStar) {
      return {
        ok: false,
        blockMessage: `Performance Shield Block (INTERNAL ONLY): SELECT * on heavy table "${heavyTable}" is blocked to protect Supabase RAM (2 GB). Project explicit scalar columns and include a WHERE filter + LIMIT <= ${EXECUTE_SQL_MAX_LIMIT}.`,
      }
    }
    if (HEAVY_SQL_TOAST_COLS_RE.test(normalizedForAudit) && (!hasWhereFilter || !hasTightToastLimit)) {
      return {
        ok: false,
        blockMessage: `Performance Shield Block (INTERNAL ONLY): Reading heavy JSONB/TOAST columns (raw_payload, raw_data, hourly_data, transcript) on "${heavyTable}" requires an explicit WHERE filter and LIMIT <= 15.`,
      }
    }
    const hasSqlAggregate = /\b(count|sum|avg|min|max)\s*\(/i.test(normalizedForAudit)
    const hasExplicitLimit = limitMatches.length > 0 || fetchMatches.length > 0
    if (!hasWhereFilter && !hasSqlAggregate && !hasExplicitLimit) {
      return {
        ok: false,
        blockMessage: `Performance Shield Block (INTERNAL ONLY): Unbounded unfiltered scan on heavy table "${heavyTable}" is blocked. Add a WHERE date/store filter and LIMIT <= ${EXECUTE_SQL_MAX_LIMIT}.`,
      }
    }
  }

  const cleanSql = sanitizeSqlStoreJoins(sqlQuery)
  const boundedSql = `SELECT * FROM (${cleanSql}) AS _teg_lim LIMIT ${EXECUTE_SQL_MAX_LIMIT}`
  return { ok: true, cleanSql, boundedSql }
}

async function executeCustomSql(args: any, viewerUser?: any): Promise<string> {
  const audit = auditCustomSqlGuardrails(args?.query_text, viewerUser?.role)
  if (!audit.ok) {
    return audit.blockMessage
  }

  const { cleanSql, boundedSql } = audit

  try {
    let { data, error } = await supabaseAdmin
      .rpc('execute_sql', { query_text: boundedSql })
      .abortSignal(AbortSignal.timeout(EXECUTE_SQL_TIMEOUT_MS))

    // Auto-heal retry ONLY for column type mismatches — NEVER retry on timeout / 57014 / 522 / 524 / 521 (Law 4)
    const rawErrMsg = error?.message || data?.error || ''
    const isTimeoutOrGatewayErr = /timeout|abort|57014|522|524|521|canceling statement/i.test(rawErrMsg)
    if (
      !isTimeoutOrGatewayErr &&
      rawErrMsg &&
      /operator does not exist:\s*(text|bigint|uuid|integer|varchar)\s*=\s*(text|bigint|uuid|integer|varchar)/i.test(rawErrMsg)
    ) {
      const healedClean = cleanSql.replace(
        /(\b[a-zA-Z0-9_]+\.[a-zA-Z0-9_]+)\s*=\s*(\b[a-zA-Z0-9_]+\.[a-zA-Z0-9_]+)/g,
        '$1::text = $2::text'
      )
      if (healedClean !== cleanSql) {
        const healedBounded = `SELECT * FROM (${healedClean}) AS _teg_lim LIMIT ${EXECUTE_SQL_MAX_LIMIT}`
        const retryRes = await supabaseAdmin
          .rpc('execute_sql', { query_text: healedBounded })
          .abortSignal(AbortSignal.timeout(EXECUTE_SQL_TIMEOUT_MS))
        data = retryRes.data
        error = retryRes.error
      }
    }

    if (error) {
      return `SQL Execution Error (INTERNAL ONLY - DO NOT SHOW TO USER, FIX YOUR QUERY AND RETRY): ${error.message}\nDetail: ${error.details || ''}\nHint: Remember that sales_daily_cache and food_cost_daily_cache ALREADY have store_name (TEXT) directly on the table (no JOIN to stores needed), and their store_id is TEXT (stores.external_id), not BIGINT.`
    }

    if (!data) return 'No result returned.'
    if (data.error) {
      return `SQL Engine Error (INTERNAL ONLY - DO NOT SHOW TO USER, FIX YOUR QUERY AND RETRY): ${data.error}\nHint: Remember that sales_daily_cache and food_cost_daily_cache ALREADY have store_name (TEXT) directly on the table (no JOIN to stores needed), and in Toast tables (sales_daily_cache, food_cost_daily_cache, punches, punch_violations, shifts, pmix_daily_cache) store_id is TEXT matching stores.external_id. In punch_violations and punches, employee is employee_toast_guid matching toast_employees.toast_guid.`
    }

    if (Array.isArray(data)) {
      if (data.length === 0) return 'Query executed successfully. 0 rows returned.'
      
      // Convert JSON array to Markdown table (acotado a 100 filas para evitar saturación de memoria/contexto)
      const MAX_SQL_RENDER_ROWS = 100
      const slicedRows = data.slice(0, MAX_SQL_RENDER_ROWS)
      const headers = Object.keys(slicedRows[0])
      const headerRow = `| ${headers.join(' | ')} |`
      const separatorRow = `| ${headers.map(() => '---').join(' | ')} |`
      const dataRows = slicedRows.map(row => {
        return `| ${headers.map(h => {
          const val = row[h]
          if (val === null || val === undefined) return 'NULL'
          if (typeof val === 'object') {
            const s = JSON.stringify(val)
            return s.length > 300 ? `${s.slice(0, 300)}…` : s
          }
          return String(val)
        }).join(' | ')} |`
      })
      const truncNote = data.length > MAX_SQL_RENDER_ROWS ? ` *(showing first ${MAX_SQL_RENDER_ROWS} of ${data.length} rows)*` : ''
      return `${headerRow}\n${separatorRow}\n${dataRows.join('\n')}\n\n*Total rows: ${data.length}*${truncNote}`
    }

    return JSON.stringify(data, null, 2)
  } catch (e: any) {
    return `Exception running SQL: ${e.message}`
  }
}

// ── 19. Safe Counts (Caja Fuerte) ──
async function querySafeCounts(args: any): Promise<string> {
  const { idToName } = await getStoreMaps()
  let query = supabaseAdmin
    .from('safe_counts')
    .select('id, store_id, business_date, grand_total, bills_total, coins_total, loose_change, drawers_total, uniforms_amount, notes, counted_at, created_at')
    .gte('business_date', args.start_date)
    .lte('business_date', args.end_date)
    .order('counted_at', { ascending: false })
    .order('created_at', { ascending: false })

  if (args.store_name) {
    const storeIds = await getStoreIdsByName(args.store_name)
    if (storeIds.length) query = query.in('store_id', storeIds)
  }

  const { data, error } = await query.limit(500)
  if (error) return `Error: ${error.message}`
  if (!data?.length) return `No safe counts found from ${args.start_date} to ${args.end_date}.`

  const { fetchUniformsSafeBalance } = await import('@/app/inventory/uniforms/actions')
  const uniqueStoreIds = Array.from(new Set(data.map((r: any) => Number(r.store_id)).filter((n: number) => !isNaN(n))))
  const balanceEntries = await Promise.all(
    uniqueStoreIds.map(async (sId) => {
      try {
        return [sId, await fetchUniformsSafeBalance(sId)] as const
      } catch {
        return [sId, null] as const
      }
    })
  )
  const balanceMap = new Map(balanceEntries)

  let grand = 0
  const lines = data.map(r => {
    const bal = balanceMap.get(Number(r.store_id))
    const isLatest = Boolean(bal && String(bal.lastSafeCountId) === String(r.id))
    const addedUniforms = isLatest ? (bal?.accumulatedSalesSinceCount || 0) : 0
    const liveUniforms = isLatest ? (bal?.totalInSafe ?? (Number(r.uniforms_amount) || 0)) : (Number(r.uniforms_amount) || 0)
    const liveTotal = (Number(r.grand_total) || 0) + addedUniforms
    grand += liveTotal
    const storeName = idToName[r.store_id] || `Store #${r.store_id}`
    const uniformsLabel = addedUniforms > 0
      ? `${fmt$(liveUniforms)} [Base: ${fmt$(Number(r.uniforms_amount) || 0)} + Ventas Uniformes: ${fmt$(addedUniforms)}]`
      : fmt$(liveUniforms)
    return `${r.business_date} | ${storeName} | Total: ${fmt$(liveTotal)} (Bills: ${fmt$(Number(r.bills_total) || 0)}, Coins: ${fmt$((Number(r.coins_total) || 0) + (Number(r.loose_change) || 0))}, Drawers: ${fmt$(Number(r.drawers_total) || 0)}, Uniforms: ${uniformsLabel}) | Notes: ${r.notes || 'None'}`
  })

  return `--- Safe Counts ---\nTotal records: ${data.length}\nGrand total sum: ${fmt$(grand)}\n\n${lines.join('\n')}`
}

// ── 23. Uniforms ──
async function queryUniformsStock(args: any): Promise<string> {
  const { idToName } = await getStoreMaps()
  
  // 1. Fetch pricing
  const { data: pricingData, error: pricingErr } = await supabaseAdmin
    .from('uniforms_pricing')
    .select('*')
    
  if (pricingErr) return `Error fetching pricing: ${pricingErr.message}`
  
  const pricingMap: Record<string, any> = {}
  pricingData?.forEach(p => {
    pricingMap[p.item_category] = p
  })
  
  let query = supabaseAdmin
    .from('uniforms_inventory_stock')
    .select('*')
    
  if (args.store_name) {
    const storeIds = await getStoreIdsByName(args.store_name)
    if (storeIds.length) query = query.in('store_id', storeIds)
  }

  const { data, error } = await query
  if (error) return `Error: ${error.message}`
  if (!data?.length) return 'No uniform stock data found.'

  const byStore: Record<string, any[]> = {}
  data.forEach((r: any) => {
    const storeName = idToName[r.store_id] || `Store ${r.store_id}`
    if (!byStore[storeName]) byStore[storeName] = []
    byStore[storeName].push({
      ...r,
      pricing: pricingMap[r.item_category]
    })
  })

  let output = `Uniforms Stock:\n`
  for (const [store, stock] of Object.entries(byStore)) {
    let totalItems = 0
    let totalValue = 0
    output += `\n🏪 **${store}**\n`
    stock.sort((a, b) => (a.item_category || '').localeCompare(b.item_category || ''))
      .forEach(s => {
        const p = s.pricing
        const qty = s.quantity_on_hand || 0
        totalItems += qty
        
        const price = p ? Number(p.sale_price) || 0 : 0
        totalValue += qty * price
        
        const itemName = p ? (p.display_name_en || p.item_category) : s.item_category
        output += `- ${qty}x ${itemName} (Size: ${s.size}) @ ${fmt$(price)}\n`
      })
    output += `> Total: ${totalItems} items, Value: ${fmt$(totalValue)}\n`
  }
  
  return output
}

async function queryExecutiveUniformsDashboard(args: any): Promise<string> {
  const { data: pricingData } = await supabaseAdmin.from('uniforms_pricing').select('*')
  const pricingMap = new Map((pricingData || []).map((p: any) => [p.item_category, Number(p.sale_price) || 0]))

  let query = supabaseAdmin
    .from('uniforms_transactions')
    .select('*')
    .gte('business_date', args.start_date)
    .lte('business_date', args.end_date)
    
  let matchedStoreIds: number[] = []
  if (args.store_name) {
    matchedStoreIds = await getStoreIdsByName(args.store_name)
    if (matchedStoreIds.length) query = query.in('store_id', matchedStoreIds)
  }

  const { data: tx, error: txError } = await query
  if (txError) return `Error fetching transactions: ${txError.message}`
  
  let totalSales = 0
  let totalFree = 0
  let itemsSold = 0
  let itemsFree = 0
  
  ;(tx || []).forEach(t => {
    const amount = Number(t.total_amount) || 0
    const isVoided = (t.reason || '').includes('[ANULADO')
    if (isVoided) return

    if (t.transaction_type === 'employee_sale' || t.transaction_type === 'customer_sale') {
      totalSales += amount
      itemsSold += Math.abs(Number(t.quantity)) || 0
    } else if (t.transaction_type === 'new_hire_package' || t.transaction_type === 'manager_free') {
      const unitVal = pricingMap.get(t.item_category) || 0
      const qty = Math.abs(Number(t.quantity)) || 0
      totalFree += qty * unitVal
      itemsFree += qty
    }
  })

  let safeSummary = ''
  if (matchedStoreIds.length === 1) {
    try {
      const { fetchUniformsSafeBalance } = await import('@/app/inventory/uniforms/actions')
      const bal = await fetchUniformsSafeBalance(Number(matchedStoreIds[0]))
      safeSummary = `\n🔒 **Dinero de Uniformes en Caja Fuerte (Acumulado Actual)**: ${fmt$(bal.totalInSafe)} (Conteo Base Caja Fuerte: ${fmt$(bal.lastSafeCountAmount)} + Ventas Sumadas Desde Conteo: ${fmt$(bal.accumulatedSalesSinceCount)} | Ventas Hoy: ${fmt$(bal.todaySalesAmount)})\n`
    } catch {
      // ignore
    }
  }
  
  const scopeHeader = args.store_name ? ` para **${args.store_name}**` : ''
  return `Uniforms Executive Dashboard${scopeHeader} (${args.start_date} to ${args.end_date}):\n\n` +
         `💰 **Sales Revenue (Period)**: ${fmt$(totalSales)} (${itemsSold} items sold)\n` +
         `👕 **Free Uniforms Value**: ${fmt$(totalFree)} (${itemsFree} items given)` +
         safeSummary +
         `\nTo investigate cash discrepancies, compare this with the Safe Counts report for the same period.`
}

// ── 20. Prep Pace (Preparador) ──
async function queryPrepPace(args: any): Promise<string> {
  const { idToName } = await getStoreMaps()
  let query = supabaseAdmin
    .from('preparador_requests')
    .select('id, store_id, sender_name, items, status, created_at')
    .gte('created_at', args.start_date + 'T00:00:00')
    .lte('created_at', args.end_date + 'T23:59:59')
    .order('created_at', { ascending: false })

  if (args.store_name) {
    const storeIds = await getStoreIdsByName(args.store_name)
    if (storeIds.length) query = query.in('store_id', storeIds)
  }

  const { data, error } = await query.limit(200)
  if (error) return `Error: ${error.message}`

  const lines: string[] = []
  if (data?.length) {
    data.forEach(r => {
      const storeName = idToName[r.store_id] || `Store #${r.store_id}`
      const dateStr = r.created_at ? r.created_at.slice(0, 16).replace('T', ' ') : '?'
      const itemsList = typeof r.items === 'object' && r.items ? JSON.stringify(r.items) : String(r.items)
      lines.push(`[${dateStr}] ${storeName} | Sender: ${r.sender_name || '?'} | Status: ${r.status} | Items: ${itemsList.slice(0, 200)}`)
    })
  }

  // Also query meat consumption
  let meatQuery = supabaseAdmin
    .from('meat_consumption_history')
    .select('store_id, business_date, meat_type, raw_lbs')
    .gte('business_date', args.start_date)
    .lte('business_date', args.end_date)
    .order('business_date', { ascending: false })

  if (args.store_name) {
    const storeIds = await getStoreIdsByName(args.store_name)
    if (storeIds.length) meatQuery = meatQuery.in('store_id', storeIds)
  }

  const { data: meatData } = await meatQuery.limit(500)
  const meatLines: string[] = []
  if (meatData?.length) {
    meatData.forEach(r => {
      const storeName = idToName[r.store_id] || `Store #${r.store_id}`
      meatLines.push(`${r.business_date} | ${storeName} | ${r.meat_type}: ${Number(r.raw_lbs).toFixed(1)} lbs`)
    })
  }

  const parts: string[] = []
  if (lines.length) parts.push(`Prep Requests (Cooking Pace):\n${lines.join('\n')}`)
  if (meatLines.length) parts.push(`Meat Consumption Logs:\n${meatLines.join('\n')}`)

  return parts.length ? parts.join('\n\n') : `No prep pace or meat data found from ${args.start_date} to ${args.end_date}.`
}

// ── 21. Inventory Orders ──
async function queryInventoryOrders(args: any): Promise<string> {
  const { idToName } = await getStoreMaps()
  let query = supabaseAdmin
    .from('inventory_orders')
    .select('id, store_id, order_date, week_start_date, status, created_by, qb_estimate_number, qb_invoice_number, order_type')
    .gte('order_date', args.start_date)
    .lte('order_date', args.end_date)
    .order('order_date', { ascending: false })

  if (args.store_name) {
    const storeIds = await getStoreIdsByName(args.store_name)
    if (storeIds.length) query = query.in('store_id', storeIds)
  }

  const { data, error } = await query.limit(200)
  if (error) return `Error: ${error.message}`
  if (!data?.length) return `No inventory orders found from ${args.start_date} to ${args.end_date}.`

  // Let's get order lines for the recent orders to show details
  const orderIds = data.map(o => o.id).slice(0, 5) // details for top 5 orders
  let lineDetails = ''
  if (orderIds.length) {
    const { data: lines } = await supabaseAdmin
      .from('inventory_order_lines')
      .select('order_id, inventory_item_id, calculated_qty, adjusted_qty, final_qty')
      .in('order_id', orderIds)
      
    const itemIds = [...new Set(lines?.map(l => l.inventory_item_id) || [])]
    const { data: items } = await supabaseAdmin.from('inventory_items').select('id, name').in('id', itemIds)
    const itemMap: Record<string, string> = {}
    items?.forEach(i => { itemMap[i.id] = i.name })

    const orderLinesMap: Record<string, string[]> = {}
    lines?.forEach(l => {
      const effectiveQty = Number(l.final_qty ?? l.adjusted_qty ?? l.calculated_qty ?? 0)
      if (!Number.isFinite(effectiveQty) || effectiveQty <= 0) return
      if (!orderLinesMap[l.order_id]) orderLinesMap[l.order_id] = []
      const name = itemMap[l.inventory_item_id] || l.inventory_item_id
      orderLinesMap[l.order_id].push(`  - ${name}: final=${effectiveQty} (calc=${l.calculated_qty}, adj=${l.adjusted_qty})`)
    })

    lineDetails = '\n\nRecent Order Details:\n' + data.slice(0, 5).map(o => {
      const storeName = idToName[o.store_id] || `Store #${o.store_id}`
      const typeLabel = o.order_type === 'uniforms' ? 'Uniforms' : o.order_type === 'liquids' ? 'Liquids' : 'Daily'
      const orderLines = orderLinesMap[o.id] || []
      const qbInvoiceLabel = (o as any).qb_invoice_number ? ` | Invoice #${(o as any).qb_invoice_number}` : ''
      return `📦 Order ${o.order_date} (${typeLabel}) - ${storeName} [${o.status || 'Pending'}] (QB Estimate: ${o.qb_estimate_number || 'N/A'}${qbInvoiceLabel})\n${orderLines.join('\n')}`
    }).join('\n')
  }

  const summary = data.map(o => {
    const storeName = idToName[o.store_id] || `Store #${o.store_id}`
    const typeLabel = o.order_type === 'uniforms' ? 'Uniforms' : o.order_type === 'liquids' ? 'Liquids' : 'Daily'
    const qbInvoiceLabel = (o as any).qb_invoice_number ? ` | Invoice: #${(o as any).qb_invoice_number}` : ''
    return `${o.order_date} | ${storeName} | Type: ${typeLabel} | Status: ${o.status || 'Pending'} | QB Estimate: ${o.qb_estimate_number || 'N/A'}${qbInvoiceLabel} | Created By: ${o.created_by || 'System'}`
  }).join('\n')

  return `Inventory Orders:\n${summary}${lineDetails}`
}

async function queryInventoryPilotStatus(args: { business_date?: string; days_back?: number }): Promise<string> {
  const daysBack = Math.max(1, Math.min(60, Number(args.days_back) || 7))
  const endDate = args.business_date || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
  const start = new Date(`${endDate}T12:00:00Z`)
  start.setUTCDate(start.getUTCDate() - (daysBack - 1))
  const startDate = args.business_date ? endDate : start.toISOString().slice(0, 10)

  const [{ data: activeStores }, { data, error }] = await Promise.all([
    supabaseAdmin
      .from('stores')
      .select('id, name, inventory_automation_mode')
      .not('external_id', 'is', null)
      .order('id', { ascending: true }),
    supabaseAdmin
      .from('inventory_automation_pilot_sessions')
      .select('business_date, status, model_version, completed_by_name, completed_at, stores(name, inventory_automation_mode), inventory_automation_pilot_lines(within_tolerance, variance, physical_leftover, automatic_leftover)')
      .gte('business_date', startDate)
      .lte('business_date', endDate)
      .order('business_date', { ascending: false }),
  ])

  const storeModeSummary = (activeStores || [])
    .map((s: any) => `${clean(s.name)}: ${s.inventory_automation_mode || 'shadow_blind'}`)
    .join(' | ')

  if (error) {
    if (error.code === '42P01' || /does not exist|schema cache/i.test(error.message)) {
      return `Estado de Automatización de Orden Diaria (${activeStores?.length || 15} sucursales):\n${storeModeSummary}`
    }
    return `No se pudo consultar sesiones comparativas: ${error.message}\nSucursales activas: ${storeModeSummary}`
  }

  const rows = (data || []).map((session: any) => {
    const lines = session.inventory_automation_pilot_lines || []
    const comparable = lines.filter((line: any) => line.within_tolerance !== null)
    const accurate = comparable.filter((line: any) => line.within_tolerance === true).length
    const accuracy = comparable.length ? ((accurate / comparable.length) * 100).toFixed(1) : 'N/A'
    const storeObj = Array.isArray(session.stores) ? session.stores[0] : session.stores
    const storeName = storeObj?.name || 'Sucursal'
    const activeMode = storeObj?.inventory_automation_mode || 'shadow_blind'
    return `${storeName} (modo activo: ${activeMode}) · ${session.business_date}: ${session.status === 'revealed' ? 'Comparativa cerrada' : 'En captura'} [${session.model_version || 'dual-engine-v2'}] | ${lines.length} artículos | Precisión dentro de tolerancia: ${accuracy}% | Cerró: ${session.completed_by_name || '—'}`
  })

  const sessionsSection = rows.length
    ? `\n\nSesiones comparativas registradas (${startDate} a ${endDate}):\n${rows.join('\n')}`
    : `\n\nNo hay sesiones comparativas cerradas entre ${startDate} y ${endDate}.`

  return `🤖 Control de Sobrantes en Orden Diaria a Bodega (${activeStores?.length || 15} Sucursales Activas)\nModo activo por sucursal: ${storeModeSummary}${sessionsSection}\n\nRegla operativa vigente (shadow_blind · Conteo Ciego 51 SKU): La orden automática está desactivada para los empleados. Cada sucursal debe capturar físicamente todos sus sobrantes (bolsas/cajas cerradas) a ciegas con candado 🔒; al cerrar los 51 conteos, el sistema guarda automáticamente la medición exacta de los sobrantes capturados contra el cálculo del sistema antes de permitir enviar el pedido oficial (PAR - Sobrante Físico) a QuickBooks.`
}

async function querySupervisorMileage(args: { start_date: string; end_date: string; supervisor_name?: string }): Promise<string> {
  let query = supabaseAdmin
    .from('supervisor_mileage_trips')
    .select('*')
    .gte('trip_date', args.start_date)
    .lte('trip_date', args.end_date)
    .order('trip_date', { ascending: false })

  if (args.supervisor_name) {
    query = query.ilike('supervisor_name', `%${args.supervisor_name}%`)
  }

  const { data, error } = await query.limit(100)
  if (error) return `Error querying supervisor mileage: ${error.message}`
  if (!data?.length) return `No supervisor mileage trips found from ${args.start_date} to ${args.end_date}.`

  const totalMiles = data.reduce((s, r) => s + (Number(r.distance_miles) || 0), 0)
  const totalAmount = data.reduce((s, r) => {
    const m = Number(r.distance_miles) || 0
    const rate = Number(r.rate_per_mile) || 0.76
    const p = Number(r.parking_amount) || 0
    const t = Number(r.tolls_amount) || 0
    return s + (m * rate) + p + t
  }, 0)

  const summary = data.map(r => {
    const m = Number(r.distance_miles) || 0
    const rate = Number(r.rate_per_mile) || 0.76
    const tot = (m * rate) + (Number(r.parking_amount) || 0) + (Number(r.tolls_amount) || 0)
    return `${r.trip_date} | ${r.supervisor_name} | ${r.origin_name} -> ${r.destination_name} | ${m.toFixed(2)} mi @ $${rate.toFixed(3)} | $${tot.toFixed(2)} USD | Status: ${r.status}`
  }).join('\n')

  return `🚗 Supervisor Mileage Summary (MilesIQ):\nTotal Trips: ${data.length}\nTotal Miles: ${totalMiles.toFixed(2)} mi\nTotal Reimbursement: $${totalAmount.toFixed(2)} USD\n\nDetail:\n${summary}`
}

async function querySupplierPrices(args: { supplier_name?: string; sku?: string; search_text?: string }): Promise<string> {
  let query = supabaseAdmin
    .from('supplier_item_mappings')
    .select(`
      id,
      supplier_sku,
      supplier_description,
      pack_quantity,
      pack_unit,
      base_unit,
      suppliers (name, supplier_code),
      inventory_items (id, name, sku, purchase_unit_cost, quantity_per_unit, unit_measure)
    `)

  if (args.sku) {
    query = query.ilike('supplier_sku', `%${args.sku}%`)
  }
  if (args.search_text) {
    query = query.or(`supplier_description.ilike.%${args.search_text}%,supplier_sku.ilike.%${args.search_text}%`)
  }

  const { data, error } = await query.limit(50)
  if (error) return `Error querying supplier prices: ${error.message}`
  if (!data?.length) return `No supplier item mappings found for criteria (SKU: ${args.sku || 'any'}, Search: ${args.search_text || 'any'}).`

  let filtered = data
  if (args.supplier_name) {
    const sName = args.supplier_name.toLowerCase()
    filtered = filtered.filter((r: any) => (r.suppliers?.name || '').toLowerCase().includes(sName))
  }

  const summary = filtered.map((r: any) => {
    const item = r.inventory_items
    const cost = item ? Number(item.purchase_unit_cost) || 0 : 0
    const pack = r.pack_quantity || 1
    const unitCost = Number((cost / pack).toFixed(4))
    const supName = r.suppliers?.name || 'Viele & Sons'
    return `| **${r.supplier_sku}** | ${r.supplier_description} | ${pack} ${r.pack_unit} | ${item?.name || 'N/A'} | $${cost.toFixed(2)}/case ($${unitCost.toFixed(4)}/unit) | ${supName} |`
  }).join('\n')

  return `📊 **Supplier Item Catalog & Prices (Radar de Precios):**\nTotal Matches: ${filtered.length}\n\n| SKU | Description | Pack | Master Item | Price / Unit Cost | Supplier |\n|---|---|---|---|---|---|\n${summary}`
}

async function queryRonosLaborAudit(args: any): Promise<string> {
  const storeInput = (args.store_name || '').toLowerCase().trim()

  if (storeInput === 'all' || storeInput === 'chain' || storeInput === 'todas') {
    const chainAudit = await getRonosChainWideAudit()
    const storeRows = chainAudit.stores.map(st => {
      return `| ${st.storeName} | ${st.activeEmployees} | ${st.totalHours}h | ${st.overtimeHours}h | ${st.mealPenalties} multas | $${st.penaltyCostUsd} | ${st.complianceScore}% |`
    }).join('\n')

    return `🛡️ **Auditoría Corporativa RONOS (15 Tiendas + Bodega):**
- **Tiendas Auditadas**: ${chainAudit.totalStores}
- **Personal Activo**: ${chainAudit.totalActiveEmployees} colaboradores
- **Horas Totales**: ${chainAudit.totalChainHours} hrs (OT/DT: ${chainAudit.totalOvertimeHours} hrs)
- **Meal Penalties Totales**: ${chainAudit.totalMealPenalties} violaciones de 5ta hora
- **Fuga Financiera por Penalizaciones**: $${chainAudit.totalPenaltyCostUsd} USD
- **Costo Horas Extras**: $${chainAudit.totalOvertimeCostUsd} USD

| Sucursal | Activos | Horas | OT | Meal Penalties | Fuga ($ USD) | Cumplimiento |
|---|---|---|---|---|---|---|
${storeRows}`
  }

  // Find store by name
  let targetCompanyId = 34 // Default: Lynwood
  const matched = RONOS_STORES_MAP.find(st =>
    st.tegName.toLowerCase().includes(storeInput) ||
    st.tegCode.toLowerCase().includes(storeInput) ||
    st.ronosName.toLowerCase().includes(storeInput)
  )
  if (matched) {
    targetCompanyId = matched.ronosCompanyId
  }

  const audit = await getRonosStoreAudit(targetCompanyId, args.week_id)
  let nhpSummaryLine = ''
  let enrichedEmployees: any[] = audit.employees

  try {
    const { enrichedAudit } = await enrichStoreAuditWithNhpPolicy(audit)
    enrichedEmployees = enrichedAudit.employees
    const s = enrichedAudit.nhpAuditSummary
    if (s) {
      nhpSummaryLine = `\n- **Auditoría NHP & Planificador/Toast**: ${s.totalViolations} alertas (${s.punctualityViolations} puntualidad ±3m, ${s.repairViolations} reparar Toast vs RONOS, ${s.mealViolations} comidas, ${s.noShowCount} no-show, ${s.authorizedEarlyCallIns} coberturas gerenciales exentas, ${s.exemptSalariedCount} asalariados exentos)`
    }
  } catch {}

  const topViolators = enrichedEmployees
    .filter(e => !e.isSalaried && ((e.totalViolationsCount || 0) > 0 || (e.mealPenaltyCount || 0) > 0 || e.brokenHours || (e.nhpSummary?.totalActiveViolationsCount || 0) > 0))
    .slice(0, 10)
    .map(e => {
      const issues = []
      if (e.mealPenaltyCount > 0) issues.push(`${e.mealPenaltyCount} Meal Penalty (5ta hora)`)
      if (e.brokenHours) issues.push(`Ponchada Incompleta`)
      if ((e.nhpSummary?.punctualityViolationsCount || 0) > 0) issues.push(`${e.nhpSummary.punctualityViolationsCount} Puntualidad ±3m`)
      if ((e.nhpSummary?.repairViolationsCount || 0) > 0) issues.push(`${e.nhpSummary.repairViolationsCount} Reparar Toast vs RONOS`)
      return `- **${e.fullName}** (PIN: ${e.pin}): ${e.totalWeeklyHours} hrs (${e.overtimeHours}h OT) ➔ ${issues.join(', ')} | Fuga: ${e.totalEstimatedPenaltyCostUsd}`
    }).join('\n')

  return `⏱️ **Auditoría Laboral RONOS — ${audit.storeName}:**
- **Semana**: #${audit.weekId} (${audit.startDate.substring(0, 10)} al ${audit.endDate.substring(0, 10)})
- **Colaboradores**: ${audit.activeEmployeesCount} activos de ${audit.totalEmployees} registrados
- **Horas Totales**: ${audit.totalChainHours}h (Regulares: ${audit.totalRegularHours}h | Overtime: ${audit.totalOvertimeHours}h)
- **Meal Penalties (Violaciones 5ta hora)**: ${audit.totalMealPenaltiesCount} multas (${audit.totalEstimatedPenaltyCostUsd} USD)
- **Tarjetas Incompletas (Broken)**: ${audit.totalBrokenTimecardsCount}
- **Índice de Cumplimiento Legal**: ${audit.complianceScorePercent}%${nhpSummaryLine}

${topViolators ? `🚨 **Colaboradores con Alertas de Nómina:**\n${topViolators}` : '✅ *No se detectaron penalizaciones ni anomalías en esta sucursal.*'}`
}

/** RONOS: consulta de lectura; distingue proyección, recibos aprobados y factura. */
async function calculateCingularPayrollTool(args: any): Promise<string> {
  const requested = String(args.store_name || '').toLowerCase().trim()
  const isBiWeekly = args.is_biweekly !== false
  const weekIds = Array.isArray(args.week_ids) ? args.week_ids.map(Number) : []
  if (weekIds.length !== (isBiWeekly ? 2 : 1) || weekIds.some((id: number)=>!Number.isSafeInteger(id)||id<=0) || new Set(weekIds).size!==weekIds.length) {
    return 'Selecciona el período de RONOS: se requiere una semana o dos semanas de la misma quincena. Esta consulta no sincroniza fuentes ni modifica pagos.'
  }
  const {data:reference,error} = await supabaseAdmin.from('ronos_work_weeks').select('company_id, start_date, end_date').in('week_id',weekIds)
  if(error || reference?.length!==weekIds.length || new Set(reference.map(w=>w.company_id)).size!==1) return 'No se pudo verificar el período solicitado. No hay un total certificado.'
  const chain = ['', 'all', 'chain', 'todas', 'cadena'].includes(requested)
  const stores = chain ? RONOS_STORES_MAP : RONOS_STORES_MAP.filter(st=>
    [st.tegName,st.tegCode,st.ronosName].some(n=>n.toLowerCase().includes(requested)))
  if(!stores.length || (!chain && stores.length!==1)) return 'La tienda no es inequívoca. Indica su nombre completo.'
  const reports: Awaited<ReturnType<typeof calculateCingularPayrollReport>>[]=[]
  const failures:string[]=[]
  for(const store of stores) {
    try {
      const {data:weeks,error:weekError}=await supabaseAdmin.from('ronos_work_weeks').select('week_id')
        .eq('company_id',store.ronosCompanyId).in('start_date',reference.map(w=>w.start_date))
      if(weekError || weeks?.length!==weekIds.length) throw new Error('Período incompleto')
      reports.push(await calculateCingularPayrollReport(store.ronosCompanyId,weeks.map(w=>w.week_id),isBiWeekly,'consolidated'))
    } catch { failures.push(store.tegName) }
  }
  if(!reports.length) return 'No fue posible calcular las tiendas solicitadas. No debe presentarse un cero como resultado.'
  const money=(n:unknown)=>typeof n==='number'&&Number.isFinite(n)?fmt$(n):'No disponible'
  const rows=reports.map(r=>`| ${r.storeName} | ${money(r.calculationCoverageComplete ? r.totalInvoicedAmount : null)} | ${money(r.totalApprovedGrossPay)} | ${money(r.invoiceReconciliation?.officialBilledAmount)} | ${money(r.isPartial ? null : r.invoiceReconciliation?.billingVariance)} |`).join('\n')
  return `**Comparación de nómina RONOS — ${reports[0].periodStartDate} a ${reports[0].periodEndDate}**
Consulta de lectura. El recálculo usa conceptos y tarifas de recibos aprobados; los cargos de agencia son una proyección independiente. La estimación por reloj se conserva separada. La factura no ajusta el cálculo.

| Tienda | Facturación recalculada | Bruto aprobado Simplify | Factura documental | Cálculo menos factura |
|---|---:|---:|---:|---:|
${rows}

${failures.length ? 'Cobertura parcial. No disponibles: '+failures.join(', ')+'.' : 'Tiendas consultadas: '+reports.length+'.'}
${reports.map(r=>r.storeName+': '+(r.dataWarnings||[]).join(' ')).join('\n')}
Una diferencia negativa indica factura mayor al cálculo; no prueba un cobro indebido sin validar conceptos, período, población y contrato. Sin exportaciones CSV.`
}

// ── 26. Query User Chat History ──
async function queryUserChatHistory(args: any): Promise<string> {
  let query = supabaseAdmin
    .from('assistant_conversations')
    .select('id, title, user_email, user_name, created_at, updated_at')
    .order('updated_at', { ascending: false })
    .limit(20)

  if (args.user_email) {
    query = query.ilike('user_email', `%${args.user_email}%`)
  }
  if (args.search_query) {
    query = query.ilike('title', `%${args.search_query}%`)
  }

  const { data, error } = await query
  if (error) return `Error al consultar historial: ${error.message}`
  if (!data || data.length === 0) return 'No se encontraron conversaciones previas guardadas para este usuario.'

  const lines = data.map((c, i) => {
    const d = new Date(c.updated_at).toLocaleDateString('es-MX', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    return `${i + 1}. **${c.title}** (${d})`
  })

  return `CONSULTAS ANTERIORES GUARDADAS DEL USUARIO:\n${lines.join('\n')}\n\nPuedes consultar o retomar cualquiera de estas conversaciones directamente desde el panel de Historial del asistente.`
}

// ── 27. Query Accounting Packets ──
async function queryAccountingPackets(args: any) {
  let query = supabaseAdmin
    .from('accounting_sales_packets')
    .select('*, stores!inner(name)')
    .order('business_date', { ascending: false })
    .order('store_id')
    .limit(50)

  if (args.status) query = query.eq('status', args.status)
  if (args.business_date) query = query.eq('business_date', args.business_date)
  if (args.store_name) query = query.ilike('stores.name', `%${args.store_name}%`)
  
  if (!args.business_date) {
    const daysBack = args.days_back || 7
    const startDate = new Date()
    startDate.setDate(startDate.getDate() - daysBack)
    query = query.gte('business_date', startDate.toISOString().split('T')[0])
  }

  const { data, error } = await query
  if (error) return `Error: ${error.message}`
  if (!data || data.length === 0) return 'No accounting packets found for the specified criteria.'

  let result = `### Accounting Packets (${data.length} found)\n\n`
  result += '| Store | Date | Status | Net Sales | Deposit | Over/(Short) | QB Published |\n'
  result += '|-------|------|--------|-----------|---------|--------------|-------------|\n'
  
  for (const p of data) {
    const storeName = (p.stores as any)?.name?.replace(/Tacos Gavilan\s*/i, '') || ''
    const depSource = (p.qb_sync_response as any)?.manual_cash_deposit ? ' (Manual)' : (p.qb_sync_response as any)?.deposit_source === 'toast' ? ' (Toast)' : ''
    result += `| ${storeName} | ${p.business_date} | ${p.status} | ${fmt$(p.net_sales)} | ${fmt$(p.cash_deposit)}${depSource} | ${fmt$(p.cash_over_short)} | ${p.qb_journal_entry_id ? '✅' : '—'} |\n`
  }

  // Summary
  const published = data.filter(p => p.status === 'published').length
  const ready = data.filter(p => p.status === 'ready').length
  const pending = data.filter(p => p.status === 'pending').length
  const totalSales = data.reduce((sum, p) => sum + (Number(p.net_sales) || 0), 0)
  result += `\n**Summary**: ${published} published, ${ready} ready, ${pending} pending. Total Net Sales: ${fmt$(totalSales)}`
  
  return result
}

// ── 28. Query Viele & Sons Procurement ──
async function queryVieleProcurement(args: any): Promise<string> {
  const queryType = (args.query_type || 'catalog').toLowerCase()
  const search = args.search ? String(args.search).trim() : ''
  const limit = Number(args.limit) || 20

  if (queryType === 'orders') {
    let q = supabaseAdmin
      .from('viele_orders')
      .select('*, stores(name)')
      .order('order_date', { ascending: false })
      .limit(limit)

    if (args.store_name) {
      const { data: stores } = await supabaseAdmin.from('stores').select('id, name')
      const matchedStore = (stores || []).find(s => s.name.toLowerCase().includes(args.store_name.toLowerCase()))
      if (matchedStore) {
        q = q.eq('store_id', matchedStore.id)
      }
    }

    if (args.category) {
      q = q.eq('order_category', args.category.toLowerCase().trim())
    }

    const { data: orders, error } = await q
    if (error) return `Error al consultar órdenes de Viele & Sons: ${error.message}`
    if (!orders || orders.length === 0) return 'No se encontraron órdenes de Viele & Sons registradas con esos criterios.'

    let res = `📦 **Órdenes de Viele & Sons (${orders.length} encontradas):**\n\n`
    res += '| Tienda | Orden / Factura | Tipo Factura | Fecha | Entrega | Cajas | Total | Estado |\n'
    res += '|--------|-----------------|--------------|-------|---------|-------|-------|--------|\n'
    for (const o of orders) {
      const storeName = clean((o.stores as any)?.name || 'Tienda')
      const statusEmoji = o.status === 'submitted' ? '✅ Enviada' : o.status === 'simulated' ? '🧪 Simulada' : '⏳ ' + o.status
      const catLabel = o.order_category === 'sodas' ? '🥤 Sodas' : '📦 Insumos'
      const linked = o.linked_order_number ? ` *(🔗 ${o.linked_order_number})*` : ''
      res += `| ${storeName} | **${o.order_number || o.customer_po_no || 'N/A'}**${linked} | ${catLabel} | ${o.order_date} | ${o.ship_date || '—'} | ${o.total_cases} | ${fmt$(Number(o.total_amount) || 0)} | ${statusEmoji} |\n`
    }
    return res
  }

  if (queryType === 'pars') {
    let targetStoreId: number | null = null
    let targetStoreName = 'Cadena'
    if (args.store_name) {
      const { data: stores } = await supabaseAdmin.from('stores').select('id, name')
      const matchedStore = (stores || []).find(s => s.name.toLowerCase().includes(args.store_name.toLowerCase()))
      if (matchedStore) {
        targetStoreId = matchedStore.id
        targetStoreName = clean(matchedStore.name)
      }
    }

    let q = supabaseAdmin
      .from('viele_store_pars')
      .select('*, viele_items(*), stores(name)')
      .order('item_code', { ascending: true })
      .limit(limit)

    if (targetStoreId) {
      q = q.eq('store_id', targetStoreId)
    }

    const { data: pars, error } = await q
    if (error) return `Error al consultar PARs de Viele: ${error.message}`
    if (!pars || pars.length === 0) return `No se encontraron niveles PAR de Viele & Sons para ${targetStoreName}.`

    let res = `🎯 **Niveles PAR de Viele & Sons — ${targetStoreName} (${pars.length} items):**\n\n`
    res += '| Código | Producto | Unidad | PAR |\n'
    res += '|--------|----------|--------|-----|\n'
    for (const p of pars) {
      const itm = (p.viele_items as any) || {}
      res += `| \`${p.item_code}\` | ${itm.description || '—'} | ${itm.uom || 'CS'} | **${p.par_quantity}** |\n`
    }
    return res
  }

  // Default: Catalog query
  let q = supabaseAdmin
    .from('viele_items')
    .select('*')
    .eq('is_active', true)
    .order('sort_order', { ascending: true })
    .limit(limit)

  if (search) {
    q = q.or(`item_code.ilike.%${search}%,description.ilike.%${search}%,category.ilike.%${search}%`)
  }

  const { data: items, error } = await q
  if (error) return `Error al consultar catálogo de Viele: ${error.message}`
  if (!items || items.length === 0) return `No se encontraron productos en el catálogo de Viele & Sons con la búsqueda "${search}".`

  let res = `📋 **Catálogo Viele & Sons (${items.length} productos):**\n\n`
  res += '| Código | Descripción | Categoría | UOM | Precio |\n'
  res += '|--------|-------------|-----------|-----|--------|\n'
  for (const it of items) {
    res += `| \`${it.item_code}\` | ${it.description} | ${it.category || 'General'} | ${it.uom} | ${fmt$(Number(it.unit_price) || 0)} |\n`
  }
  return res
}

/**
 * Centinela de Salud del Sistema (Supabase & Vercel)
 */
async function checkSystemHealthTool(args: any): Promise<string> {
  try {
    const { runSystemHealthCheck, sendHealthAlertEmail } = await import('@/lib/system-health-sentinel')
    const report = await runSystemHealthCheck()
    let emailStatus = ''

    if (args?.send_email) {
      const sent = await sendHealthAlertEmail(report, true)
      emailStatus = sent
        ? '\n\n📧 **Reporte de salud enviado exitosamente por el Sistema de Monitoreo**'
        : '\n\n⚠️ No se pudo enviar el correo de alerta (verificar credenciales SMTP).'
    }

    const badge = report.overallStatus === 'HEALTHY'
      ? '🟢 **ÓPTIMO / HEALTHY**'
      : report.overallStatus === 'WARNING'
        ? '🟡 **ADVERTENCIA / WARNING**'
        : '🔴 **EMERGENCIA / CRITICAL**'

    let msg = `### 🛡️ Estado de Salud del Sistema — Supabase & Vercel\n\n`
    const sizeMode = report.storage.isExactDbSize ? 'medición real PostgreSQL' : 'estimación'
    msg += `* **Estado General:** ${badge}\n`
    msg += `* **Almacenamiento Supabase (${sizeMode}):** **${report.storage.estimatedTotalGb} GB** ocupados de **${report.storage.maxDiskGb} GB** (${report.storage.usagePercent}% de uso)\n`
    msg += `* **Espacio Libre:** **${report.storage.headroomGb} GB** restantes antes del límite de Spend Cap (8.0 GB)\n`
    msg += `* **Umbral Preventivo:** 6.0 GB (75%) | **Umbral Crítico:** 7.2 GB (90%)\n`
    msg += `* **Latencia Supabase (DB Ping):** ${report.databaseLatencyMs} ms\n`
    if (report.databaseMetrics) {
      const dm = report.databaseMetrics
      msg += `* **Conexiones PostgreSQL:** ${dm.totalConnections} / ${dm.maxConnections} (${dm.connectionUsagePct}%) | Activas: ${dm.activeQueries} | Lentas (>15s): ${dm.longRunningQueries15s} | Lock waits: ${dm.lockWaits} | Deadlocks: ${dm.deadlocks ?? 0}\n`
      msg += `* **Cache Hit Ratio (RAM):** ${dm.cacheHitRatioPct}% | **Uptime PostgreSQL:** ${dm.uptimeHours} h${dm.restartedSinceLastCheck ? ' ⚠️ *(Reinicio detectado)*' : ''}\n`
    }
    if (report.storageBuckets) {
      const sb = report.storageBuckets
      const topBucket = sb.buckets[0]
      msg += `* **Supabase Storage (Archivos/Fotos):** **${sb.totalGb} GB** / ${sb.maxStorageGb} GB (${sb.usagePercent}%, ${sb.totalFiles.toLocaleString()} archivos${topBucket ? `; mayor: \`${topBucket.bucketId}\` ${topBucket.sizeGb} GB` : ''})\n`
    }
    if (report.topTables && report.topTables.length > 0) {
      const top3 = report.topTables.slice(0, 3).map((t) => `\`${t.tableName}\` (${t.totalMb} MB)`).join(', ')
      msg += `* **Top Tablas por Peso:** ${top3}\n`
    }
    msg += `* **Vercel Producción:** ${report.vercelProduction.isHealthy ? '200 OK' : 'ERROR'} (Latencia: ${report.vercelProduction.latencyMs} ms)\n`
    if (report.publicWebsite) {
      msg += `* **Sitio Público (\`tacosgavilan.com\`):** ${report.publicWebsite.isHealthy ? `${report.publicWebsite.status} OK` : 'ERROR'} (${report.publicWebsite.latencyMs} ms)\n`
    }
    msg += `* **Sincronización Toast:** ${report.toastSync.activeStoresToday} / ${report.toastSync.expectedActiveStores ?? 15} sucursales hoy${report.toastSync.staleMinutes !== null && report.toastSync.staleMinutes !== undefined ? ` (actualizado hace ${report.toastSync.staleMinutes} min)` : ''}\n\n`

    if (report.alerts.length > 0) {
      msg += `⚠️ **Alertas detectadas:**\n`
      for (const a of report.alerts) {
        msg += `- ${a}\n`
      }
      msg += '\n'
    }

    if (report.recommendedAction) {
      msg += `> 🛠️ **Acción Requerida:** ${report.recommendedAction}\n`
    } else {
      msg += `> ✅ **Diagnóstico:** Los servidores cuentan con suficiente holgura de memoria, CPU y almacenamiento. No se requiere comprar recursos ni ejecutar acciones en este momento.\n`
    }

    try {
      const { runMiniPcHealthCheck } = await import('@/lib/minipc-health-sentinel')
      const miniReport = await runMiniPcHealthCheck({ dryRun: true, skipNotify: true })
      if (miniReport.devicesChecked > 0) {
        msg += `\n### 🖥️ Centinela Mini PC Audio Drive-Thru (${miniReport.trafficWindow.laClockLabel} — ${miniReport.trafficWindow.labelEs})\n`
        for (const item of miniReport.results) {
          const ev = item.evaluation
          const m = ev.metrics
          const stIcon = ev.status === 'HEALTHY' ? '🟢' : ev.status === 'WARNING' ? '🟡' : '🔴'
          const peakTxt =
            m.shadowPeakL !== null || m.shadowPeakR !== null
              ? ` | Peak250ms L=${m.shadowPeakL !== null ? m.shadowPeakL.toFixed(3) : 'N/A'} R=${m.shadowPeakR !== null ? m.shadowPeakR.toFixed(3) : 'N/A'}`
              : ''
          msg += `* **${ev.displayName} (${ev.storeCleanName}):** ${stIcon} **${ev.status}** | Latido: ${m.heartbeatAgeMin !== null ? `hace ${m.heartbeatAgeMin}m` : 'N/A'} | CPU ${m.cpuPackageC ?? '?'}°C (${m.cpuPct ?? '?'}%) | SSD ${m.ssdCompositeC ?? '?'}°C | RAM ${m.ramUsedPct ?? '?'}% | Uptime ${m.uptimeHours ?? '?'}h | UFO202=${m.ufo202Ok ?? 'N/A'} | COM3=${m.com3Ok ?? 'N/A'} | Edge=${m.edgeWindows ?? (m.browserRunning ? 'ON' : 'OFF')}${peakTxt}\n`
          for (const inc of ev.incidents) {
            msg += `  - ${inc.severity === 'CRITICAL' ? '🚨' : '⚠️'} ` + '`' + inc.code + '`' + `: ${inc.title}\n`
          }
        }
      }
    } catch {}

    msg += emailStatus
    return msg
  } catch (err: any) {
    return `Error ejecutando diagnóstico de salud: ${err.message}`
  }
}

/**
 * P&L Multi-Sucursal Comparativo & Consolidado con Eliminación de Margen Bodega
 */
async function queryPnlConsolidatedTool(args: any): Promise<string> {
  try {
    const startDate = String(args.start_date || '').trim()
    const endDate = String(args.end_date || startDate).trim()
    const rawMode = String(args.bodega_mode || 'store').toLowerCase().trim()
    const bodegaMode = (rawMode === 'corporate' || rawMode === 'bodega') ? 'corporate' : 'store'
    const storeFilter = args.store_name?.trim()?.toLowerCase()

    const MAX_PNL_DAYS = 366
    const MAX_PUNCHES_DETAIL_DAYS = 65
    const CA_FAST_FOOD_MIN_WAGE = 20.0
    const MEAT_BODEGA_COST_RATIO = 1 / 1.2 // 50/60 ≈ 0.8333 (aligned with variance-avt & TVF)
    const OTHER_BODEGA_FOOD_RATIO = 0.90
    const EXTERNAL_PACKAGING_RATIO = 1.0
    const EMPIRICAL_MEAT_SHARE_OF_FOOD = 0.635
    const FALLBACK_BLENDED_CORP_RATIO =
      EMPIRICAL_MEAT_SHARE_OF_FOOD * MEAT_BODEGA_COST_RATIO +
      (1 - EMPIRICAL_MEAT_SHARE_OF_FOOD) * OTHER_BODEGA_FOOD_RATIO
    const BENCHMARK_FOOD_COST_PCT = 0.315
    const BENCHMARK_PACKAGING_PCT = 0.0175
    const MIN_VALID_PACKAGING_PCT = 0.005

    const computeDiffCorpFood = (rowFood: number, rowMeat: number, fallbackShare: number): number => {
      if (!Number.isFinite(rowFood) || rowFood <= 0) return 0
      if (Number.isFinite(rowMeat) && rowMeat > 0) {
        const meatPart = Math.min(rowFood, rowMeat)
        const otherPart = Math.max(0, rowFood - meatPart)
        return meatPart * MEAT_BODEGA_COST_RATIO + otherPart * OTHER_BODEGA_FOOD_RATIO
      }
      const safeShare = Math.min(1, Math.max(0, Number.isFinite(fallbackShare) ? fallbackShare : EMPIRICAL_MEAT_SHARE_OF_FOOD))
      return rowFood * (safeShare * MEAT_BODEGA_COST_RATIO + (1 - safeShare) * OTHER_BODEGA_FOOD_RATIO)
    }

    const rangeCheck = validateDateRangeWithinMaxDays(startDate, endDate, MAX_PNL_DAYS)
    if (!rangeCheck.ok) {
      return `Rango de fechas inválido para P&L (${startDate}..${endDate}): ${rangeCheck.error}`
    }
    const days = rangeCheck.days

    // 1. Fetch active stores
    const { data: stores, error: storesErr } = await supabaseAdmin
      .from('stores')
      .select('id, name, external_id')
      .eq('is_active', true)
      .order('id')
    if (storesErr) throw storesErr
    if (!stores || stores.length === 0) return 'No se encontraron sucursales activas en el sistema.'

    const PAGE_SIZE = 1000
    const MAX_CACHE_PAGES = 15
    const MAX_PUNCH_PAGES = 25

    // 2. Keyset-paginate sales_daily_cache (zero OFFSET)
    const salesData: any[] = []
    let lastSalesId: string | number | null = null
    for (let page = 0; page < MAX_CACHE_PAGES; page++) {
      let sQuery = supabaseAdmin
        .from('sales_daily_cache')
        .select('id, store_id, store_name, net_sales, labor_cost, business_date')
        .gte('business_date', startDate)
        .lte('business_date', endDate)
        .order('id', { ascending: true })
        .limit(PAGE_SIZE)
      if (lastSalesId !== null) sQuery = sQuery.gt('id', lastSalesId)
      const { data: batch, error } = await sQuery
      if (error) throw error
      if (!batch || batch.length === 0) break
      salesData.push(...batch)
      lastSalesId = batch[batch.length - 1].id
      if (batch.length < PAGE_SIZE) break
    }

    // 3. Keyset-paginate punches on PK toast_id ONLY for <= 65d windows (uses sales_daily_cache.labor_cost on longer ranges)
    const punchData: any[] = []
    if (days <= MAX_PUNCHES_DETAIL_DAYS) {
      let lastToastId: string | null = null
      for (let page = 0; page < MAX_PUNCH_PAGES; page++) {
        let pQuery = supabaseAdmin
          .from('punches')
          .select('toast_id, store_id, regular_hours, overtime_hours, hourly_wage, business_date')
          .gte('business_date', startDate)
          .lte('business_date', endDate)
          .order('toast_id', { ascending: true })
          .limit(PAGE_SIZE)
        if (lastToastId !== null) pQuery = pQuery.gt('toast_id', lastToastId)
        const { data: batch, error } = await pQuery
        if (error) throw error
        if (!batch || batch.length === 0) break
        punchData.push(...batch)
        lastToastId = String(batch[batch.length - 1].toast_id)
        if (batch.length < PAGE_SIZE) break
      }
    }

    // 4. Keyset-paginate food_cost_daily_cache (food_cost, meat_cost & packaging_cost)
    const foodCostData: any[] = []
    let lastFcId: string | number | null = null
    for (let page = 0; page < MAX_CACHE_PAGES; page++) {
      let fcQuery = supabaseAdmin
        .from('food_cost_daily_cache')
        .select('id, store_id, store_name, food_cost, total_cost, packaging_cost, meat_cost, asada_cost, net_sales, business_date')
        .gte('business_date', startDate)
        .lte('business_date', endDate)
        .order('id', { ascending: true })
        .limit(PAGE_SIZE)
      if (lastFcId !== null) fcQuery = fcQuery.gt('id', lastFcId)
      const { data: batch, error } = await fcQuery
      if (error) throw error
      if (!batch || batch.length === 0) break
      foodCostData.push(...batch)
      lastFcId = batch[batch.length - 1].id
      if (batch.length < PAGE_SIZE) break
    }

    // 5. Fetch store operating expenses & overlapping shared brand expenses (explicit scalar columns — zero SELECT *)
    const { data: opExData, error: opExErr } = await supabaseAdmin
      .from('store_operating_expenses')
      .select(
        'id, store_id, store_name, month_year, rent_monthly, cam_charges, utilities_monthly, repairs_maintenance_monthly, supplies_misc_monthly, insurance_monthly'
      )
    if (opExErr) throw opExErr

    const { data: sharedExpenses, error: sharedErr } = await supabaseAdmin
      .from('shared_brand_expenses')
      .select('id, expense_name, category, amount, period_start, period_end, allocation_method, notes')
      .lte('period_start', endDate)
      .gte('period_end', startDate)
    if (sharedErr) throw sharedErr

    // Monthly proration ratio (matching /api/pnl/consolidated)
    const monthRatio = days / 30.416

    interface StorePnl {
      storeId: string
      storeName: string
      netSales: number
      cachedLaborCost: number
      punchWages: number
      foodCost: number
      rawFoodStore: number
      rawFoodCorp: number
      packagingCost: number
      operatingExpenses: number
      sharedExpenses: number
      salesDaysCount: number
      foodCoveredDays: number
      pkgCoveredDays: number
      foodPartial: boolean
      foodEstimated: boolean
      pkgPartial: boolean
      pkgEstimated: boolean
      laborEstimated: boolean
      salesByDate: Map<string, { net: number; cachedLabor: number }>
      punchByDate: Map<string, number>
      fcByDate: Map<string, { foodStore: number; meatStore: number; pkg: number; rowSales: number }>
    }

    const map = new Map<string, StorePnl>()
    const extOrNameMap = new Map<string, StorePnl>()
    stores.forEach(s => {
      const sId = String(s.id)
      const entry: StorePnl = {
        storeId: sId,
        storeName: clean(s.name),
        netSales: 0,
        cachedLaborCost: 0,
        punchWages: 0,
        foodCost: 0,
        rawFoodStore: 0,
        rawFoodCorp: 0,
        packagingCost: 0,
        operatingExpenses: 0,
        sharedExpenses: 0,
        salesDaysCount: 0,
        foodCoveredDays: 0,
        pkgCoveredDays: 0,
        foodPartial: false,
        foodEstimated: false,
        pkgPartial: false,
        pkgEstimated: false,
        laborEstimated: false,
        salesByDate: new Map(),
        punchByDate: new Map(),
        fcByDate: new Map(),
      }
      map.set(sId, entry)
      extOrNameMap.set(sId, entry)
      if (s.external_id) extOrNameMap.set(String(s.external_id), entry)
      extOrNameMap.set(normText(clean(s.name)), entry)
    })

    const findTarget = (storeIdVal: any, storeNameVal?: any): StorePnl | undefined => {
      if (storeIdVal != null && extOrNameMap.has(String(storeIdVal))) return extOrNameMap.get(String(storeIdVal))
      if (storeNameVal && extOrNameMap.has(normText(clean(String(storeNameVal))))) return extOrNameMap.get(normText(clean(String(storeNameVal))))
      return undefined
    }

    salesData.forEach(r => {
      const target = findTarget(r.store_id, r.store_name)
      if (target) {
        const net = Number(r.net_sales) || 0
        const cLabor = Number(r.labor_cost) || 0
        target.netSales += net
        target.cachedLaborCost += cLabor
        const bDate = String(r.business_date || '').slice(0, 10)
        if (bDate) {
          const prev = target.salesByDate.get(bDate) || { net: 0, cachedLabor: 0 }
          prev.net += net
          prev.cachedLabor += cLabor
          target.salesByDate.set(bDate, prev)
        }
      }
    })

    punchData.forEach(p => {
      const target = findTarget(p.store_id)
      if (target) {
        const reg = Number(p.regular_hours) || 0
        const ot = Number(p.overtime_hours) || 0
        const wage = Number(p.hourly_wage) > 0 ? Number(p.hourly_wage) : CA_FAST_FOOD_MIN_WAGE
        const w = (reg * wage) + (ot * wage * 1.5)
        target.punchWages += w
        const bDate = String(p.business_date || '').slice(0, 10) || '__nodate__'
        target.punchByDate.set(bDate, (target.punchByDate.get(bDate) || 0) + w)
      }
    })

    foodCostData.forEach(r => {
      const rowFood = resolveCachedFoodCostDollars(r)
      const rowPkg = Math.max(0, Number(r.packaging_cost) || 0)
      const rowMeat = Math.max(0, Number(r.meat_cost) || 0)
      const rowSales = Number(r.net_sales) || 0
      if (isInvalidFoodCostCacheRow(rowFood, rowSales)) return
      const target = findTarget(r.store_id, r.store_name)
      const bDate = String(r.business_date || '').slice(0, 10)
      if (target && bDate) {
        const prev = target.fcByDate.get(bDate) || { foodStore: 0, meatStore: 0, pkg: 0, rowSales: 0 }
        prev.foodStore += rowFood
        prev.meatStore += rowMeat
        prev.pkg += rowPkg
        prev.rowSales = Math.max(prev.rowSales, rowSales)
        target.fcByDate.set(bDate, prev)
      }
    })

    // Deduplicate store_operating_expenses: prefer targetMonth (YYYY-MM), else DEFAULT
    const targetMonth = startDate.slice(0, 7)
    const bestOpExByStore = new Map<string, any>()
    ;(opExData || []).forEach((o: any) => {
      const target = findTarget(o.store_id, o.store_name)
      if (!target) return
      const existing = bestOpExByStore.get(target.storeId)
      if (
        o.month_year === targetMonth ||
        (o.month_year === 'DEFAULT' && existing?.month_year !== targetMonth) ||
        !existing
      ) {
        bestOpExByStore.set(target.storeId, o)
      }
    })

    bestOpExByStore.forEach((o, sId) => {
      const target = map.get(sId)
      if (!target) return
      const monthlySum = (Number(o.rent_monthly) || 0) +
        (Number(o.cam_charges) || 0) +
        (Number(o.utilities_monthly) || 0) +
        (Number(o.repairs_maintenance_monthly) || 0) +
        (Number(o.supplies_misc_monthly) || 0) +
        (Number(o.insurance_monthly) || 0)
      target.operatingExpenses = monthlySum * monthRatio
    })

    // Prorate shared_brand_expenses by exact overlapping UTC calendar days
    const totalChainSales = Array.from(map.values()).reduce((sum, s) => sum + s.netSales, 0)
    const storeCount = map.size

    ;(sharedExpenses || []).forEach((exp: any) => {
      const amount = Number(exp.amount) || 0
      let proratedAmount = amount * monthRatio
      const expStartStr = String(exp.period_start || '').slice(0, 10)
      const expEndStr = String(exp.period_end || '').slice(0, 10)
      if (isValidIsoDate(expStartStr) && isValidIsoDate(expEndStr) && expStartStr <= expEndStr) {
        const maxStartStr = startDate > expStartStr ? startDate : expStartStr
        const minEndStr = endDate < expEndStr ? endDate : expEndStr
        const overlapDays = minEndStr >= maxStartStr ? diffCalendarDays(maxStartStr, minEndStr) + 1 : 0
        const expTotalDays = Math.max(1, diffCalendarDays(expStartStr, expEndStr) + 1)
        proratedAmount = amount * (overlapDays > 0 ? overlapDays / expTotalDays : 0)
      }
      map.forEach(store => {
        const storeShare = (exp.allocation_method === 'even_split' || totalChainSales === 0)
          ? proratedAmount / Math.max(1, storeCount)
          : proratedAmount * (store.netSales / totalChainSales)
        store.sharedExpenses += storeShare
      })
    })

    // Finalize Food Cost & Packaging with day-coverage guard + Differentiated Corporate Mode (Decision #4)
    map.forEach(store => {
      const positiveSalesDates = new Map<string, number>()
      store.salesByDate.forEach((dVal, bDate) => {
        if (dVal.net > 0) positiveSalesDates.set(bDate, dVal.net)
      })
      store.salesDaysCount = positiveSalesDates.size

      let obsMeat = 0
      let obsFoodOnMeat = 0
      store.fcByDate.forEach(entry => {
        if (entry.meatStore > 0 && entry.foodStore > 0) {
          obsMeat += Math.min(entry.foodStore, entry.meatStore)
          obsFoodOnMeat += entry.foodStore
        }
      })
      const fallbackShare = obsFoodOnMeat > 0 ? obsMeat / obsFoodOnMeat : EMPIRICAL_MEAT_SHARE_OF_FOOD

      let fcMatchedDays = 0, fcMatchedSales = 0, fcMatchedStore = 0, fcMatchedCorp = 0
      let fcAllStore = 0, fcAllCorp = 0, fcAllSales = 0
      let pkgMatchedDays = 0, pkgMatchedSales = 0, pkgMatchedUsd = 0
      let pkgAllUsd = 0, pkgAllSales = 0

      store.fcByDate.forEach((entry, bDate) => {
        if (entry.foodStore > 0) {
          const corpFood = computeDiffCorpFood(entry.foodStore, entry.meatStore, fallbackShare)
          fcAllStore += entry.foodStore
          fcAllCorp += corpFood
          fcAllSales += entry.rowSales
          if (positiveSalesDates.has(bDate)) {
            fcMatchedDays += 1
            fcMatchedSales += positiveSalesDates.get(bDate)!
            fcMatchedStore += entry.foodStore
            fcMatchedCorp += corpFood
          }
        }
        if (entry.pkg > 0) {
          const refSales = positiveSalesDates.get(bDate) ?? entry.rowSales
          if (refSales > 0 && entry.pkg >= refSales * MIN_VALID_PACKAGING_PCT) {
            pkgAllUsd += entry.pkg
            pkgAllSales += entry.rowSales
            if (positiveSalesDates.has(bDate)) {
              pkgMatchedDays += 1
              pkgMatchedSales += positiveSalesDates.get(bDate)!
              pkgMatchedUsd += entry.pkg
            }
          }
        }
      })

      if (store.netSales > 0) {
        if (store.salesDaysCount > 0 && fcMatchedDays >= store.salesDaysCount) {
          store.rawFoodStore = fcMatchedStore
          store.rawFoodCorp = fcMatchedCorp
          store.foodCoveredDays = store.salesDaysCount
        } else if (fcMatchedDays > 0 && fcMatchedSales > 0) {
          const uncovered = Math.max(0, store.netSales - fcMatchedSales)
          store.rawFoodStore = fcMatchedStore + (fcMatchedStore / fcMatchedSales) * uncovered
          store.rawFoodCorp = fcMatchedCorp + (fcMatchedCorp / fcMatchedSales) * uncovered
          store.foodCoveredDays = fcMatchedDays
          store.foodPartial = true
          store.foodEstimated = true
        } else if (fcAllStore > 0 && fcAllSales > 0) {
          store.rawFoodStore = (fcAllStore / fcAllSales) * store.netSales
          store.rawFoodCorp = (fcAllCorp / fcAllSales) * store.netSales
          store.foodCoveredDays = 0
          store.foodPartial = true
          store.foodEstimated = true
        } else {
          store.rawFoodStore = store.netSales * BENCHMARK_FOOD_COST_PCT
          store.rawFoodCorp = computeDiffCorpFood(store.rawFoodStore, 0, fallbackShare)
          store.foodCoveredDays = 0
          store.foodPartial = true
          store.foodEstimated = true
        }

        store.foodCost = bodegaMode === 'corporate' ? store.rawFoodCorp : store.rawFoodStore

        if (store.salesDaysCount > 0 && pkgMatchedDays >= store.salesDaysCount) {
          store.packagingCost = pkgMatchedUsd * EXTERNAL_PACKAGING_RATIO
          store.pkgCoveredDays = store.salesDaysCount
        } else if (pkgMatchedDays > 0 && pkgMatchedSales > 0) {
          const uncoveredPkg = Math.max(0, store.netSales - pkgMatchedSales)
          store.packagingCost = (pkgMatchedUsd + (pkgMatchedUsd / pkgMatchedSales) * uncoveredPkg) * EXTERNAL_PACKAGING_RATIO
          store.pkgCoveredDays = pkgMatchedDays
          store.pkgPartial = true
          store.pkgEstimated = true
        } else if (pkgAllUsd > 0 && pkgAllSales > 0) {
          store.packagingCost = (pkgAllUsd / pkgAllSales) * store.netSales * EXTERNAL_PACKAGING_RATIO
          store.pkgCoveredDays = 0
          store.pkgPartial = true
          store.pkgEstimated = true
        } else {
          store.packagingCost = store.netSales * BENCHMARK_PACKAGING_PCT * EXTERNAL_PACKAGING_RATIO
          store.pkgCoveredDays = 0
          store.pkgPartial = true
          store.pkgEstimated = true
        }
      }

      // Resolve labor: exact punches + per-day cached fallback on <= 65d, cached labor on > 65d, else 26% benchmark
      if (days <= MAX_PUNCHES_DETAIL_DAYS && store.punchByDate.size > 0) {
        let combinedLabor = 0
        const coveredPunchDates = new Set<string>()
        store.punchByDate.forEach((w, bDate) => {
          combinedLabor += w
          if (w > 0) coveredPunchDates.add(bDate)
        })
        store.salesByDate.forEach((dVal, bDate) => {
          if (!coveredPunchDates.has(bDate) && dVal.cachedLabor > 0) {
            combinedLabor += dVal.cachedLabor
          }
        })
        store.punchWages = combinedLabor
      } else if (store.cachedLaborCost > 0) {
        store.punchWages = store.cachedLaborCost
      }

      if (store.punchWages === 0 && store.netSales > 0) {
        store.punchWages = store.netSales * 0.26
        store.laborEstimated = true
      }
    })

    let filteredList = Array.from(map.values())
    if (storeFilter) {
      const sfNorm = normText(storeFilter)
      filteredList = filteredList.filter(s => normText(s.storeName).includes(sfNorm))
    }

    const safePct = (part: number, whole: number) => whole > 0 ? ((part / whole) * 100).toFixed(1) : '0.0'

    let totSales = 0, totFood = 0, totPkg = 0, totLabor = 0, totBenefits = 0, totOpEx = 0, totShared = 0
    let totRawFoodStore = 0, totRawFoodCorp = 0
    let anyFoodEst = false, anyPkgEst = false, anyLaborEst = false
    let anyFoodPartial = false, anyPkgPartial = false
    filteredList.forEach(s => {
      const directLabor = s.punchWages > 0 ? s.punchWages : s.cachedLaborCost
      const benefits = directLabor * 0.12
      totSales += s.netSales
      totFood += s.foodCost
      totRawFoodStore += s.rawFoodStore
      totRawFoodCorp += s.rawFoodCorp
      totPkg += s.packagingCost
      totLabor += directLabor
      totBenefits += benefits
      totOpEx += s.operatingExpenses
      totShared += s.sharedExpenses
      if (s.foodEstimated) anyFoodEst = true
      if (s.foodPartial) anyFoodPartial = true
      if (s.pkgEstimated) anyPkgEst = true
      if (s.pkgPartial) anyPkgPartial = true
      if (s.laborEstimated) anyLaborEst = true
    })

    const effectiveCorpRatio = totRawFoodStore > 0 ? (totRawFoodCorp / totRawFoodStore) : FALLBACK_BLENDED_CORP_RATIO
    const storesWithSales = filteredList.filter(s => s.netSales > 0)
    const maxSalesDays = storesWithSales.length > 0 ? Math.max(...storesWithSales.map(s => s.salesDaysCount)) : days
    const minFoodCovered = storesWithSales.length > 0 ? Math.min(...storesWithSales.map(s => s.foodCoveredDays)) : 0
    const minPkgCovered = storesWithSales.length > 0 ? Math.min(...storesWithSales.map(s => s.pkgCoveredDays)) : 0

    // Prime Cost = Pure Food Cost + Direct Labor (100% parity with /ventas & /admin/pnl)
    const totPrime = totFood + totLabor
    const totEbitda = totSales - totPrime - totPkg - totBenefits - totOpEx - totShared

    const modeLabel = bodegaMode === 'corporate'
      ? `🏢 **Modo Corporativo Diferenciado (Carnes ~0.833× / Resto Bodega 0.90× / Empaque Externo 1.00× — ratio efectivo ${effectiveCorpRatio.toFixed(3)}×; Ref. Modo Tienda: ${fmt$(totRawFoodStore)} / ${safePct(totRawFoodStore, totSales)}%)**`
      : `🏪 **Modo Tienda — Paridad /admin/pnl (Costo Facturado por Bodega a Sucursal; Ref. Modo Corporativo s/markup Bodega: ${fmt$(totRawFoodCorp)} / ${safePct(totRawFoodCorp, totSales)}%, ratio ${effectiveCorpRatio.toFixed(3)}×)**`

    let out = `### 📊 Estado de Resultados P&L — Tacos Gavilan\n`
    out += `* **Periodo:** ${startDate} al ${endDate} (${days} días)\n`
    out += `* **Perspectiva:** ${modeLabel}\n`
    out += `* **Regla Prime Cost:** Comida Pura + Salarios Directos (Empaques y Cargas Patronales 12% est. desglosados por separado)\n`
    if (anyFoodPartial || anyPkgPartial) {
      out += `* ⚠️ **Cobertura Parcial de Caché:** Comida ${minFoodCovered}/${maxSalesDays} días, Empaques ${minPkgCovered}/${maxSalesDays} días (días faltantes proyectados con la tasa real observada de los días cubiertos para evitar distorsiones).\n`
    }
    out += `\n`
    out += '| Sucursal | Ventas Netas | Comida Pura | Labor Directo | Prime Cost | Empaques | Cargas 12% | Gastos Op. + Mkt | EBITDA | Margen % |\n'
    out += '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n'

    filteredList.forEach(s => {
      const directLabor = s.punchWages > 0 ? s.punchWages : s.cachedLaborCost
      const benefits = directLabor * 0.12
      const prime = s.foodCost + directLabor
      const opex = s.operatingExpenses + s.sharedExpenses
      const ebitda = s.netSales - prime - s.packagingCost - benefits - opex
      const pct = safePct(ebitda, s.netSales)
      const emoji = Number(pct) >= 20 ? '🟢' : Number(pct) >= 15 ? '🟡' : '🔴'
      const fEst = s.foodEstimated ? ' [Est.]' : ''
      const pEst = s.pkgEstimated ? ' [Est.]' : ''
      const lEst = s.laborEstimated ? ' [Est.]' : ''
      out += `| ${s.storeName} | ${fmt$(s.netSales)} | ${fmt$(s.foodCost)} (${safePct(s.foodCost, s.netSales)}%)${fEst} | ${fmt$(directLabor)} (${safePct(directLabor, s.netSales)}%)${lEst} | ${fmt$(prime)} (${safePct(prime, s.netSales)}%) | ${fmt$(s.packagingCost)} (${safePct(s.packagingCost, s.netSales)}%)${pEst} | ${fmt$(benefits)} | ${fmt$(opex)} | ${fmt$(ebitda)} | ${emoji} ${pct}% |\n`
    })

    if (!storeFilter || filteredList.length > 1) {
      const totPct = safePct(totEbitda, totSales)
      const fEst = anyFoodEst ? ' [Est.]' : ''
      const pEst = anyPkgEst ? ' [Est.]' : ''
      const lEst = anyLaborEst ? ' [Est.]' : ''
      out += `| **TOTAL CADENA** | **${fmt$(totSales)}** | **${fmt$(totFood)} (${safePct(totFood, totSales)}%)${fEst}** | **${fmt$(totLabor)} (${safePct(totLabor, totSales)}%)${lEst}** | **${fmt$(totPrime)} (${safePct(totPrime, totSales)}%)** | **${fmt$(totPkg)} (${safePct(totPkg, totSales)}%)${pEst}** | **${fmt$(totBenefits)}** | **${fmt$(totOpEx + totShared)}** | **${fmt$(totEbitda)}** | **${totPct}%** |\n`
    }

    return out
  } catch (err: any) {
    return `Error consultando P&L consolidado: ${err.message}`
  }
}

/**
 * Control de Porciones de Carnes (Carne Asada $60/10lb & 8 Carnes), Atribución AM/PM y Escalera de Mando
 */
async function queryPortionControlAlertsTool(args: any): Promise<string> {
  try {
    const startDate = args.start_date || addDaysIso(getBusinessDateLA(), -30)
    const endDate = args.end_date || getBusinessDateLA()
    const statusFilter = (args.status || 'active').toLowerCase().trim()
    const meatFilter = args.meat_key?.toLowerCase()?.trim()
    const storeFilter = args.store_name?.trim()

    const employeeFilter = args.employee_name?.trim()
    const onlyExpulsions = Boolean(args.only_expulsions)

    let alertQuery = supabaseAdmin
      .from('portion_control_alerts')
      .select('*')
      .gte('period_end', startDate)
      .lte('period_start', endDate)
      .order('dollar_loss_store', { ascending: false })
      .limit(200)

    if (statusFilter === 'active') {
      alertQuery = alertQuery.in('status', ['open', 'acknowledged', 'coached', 'verified'])
    } else if (statusFilter === 'overdue') {
      alertQuery = alertQuery.eq('is_overdue', true)
    } else if (statusFilter === 'resolved') {
      alertQuery = alertQuery.eq('status', 'resolved')
    }
    if (meatFilter) {
      alertQuery = alertQuery.eq('meat_key', meatFilter)
    }
    if (storeFilter) {
      alertQuery = alertQuery.ilike('store_name', `%${storeFilter}%`)
    }

    let strikesQuery = supabaseAdmin
      .from('portion_disciplinary_actions')
      .select('*')
      .gte('created_at', new Date(Date.now() - 180 * 86_400_000).toISOString())
      .order('created_at', { ascending: false })
      .limit(150)

    if (storeFilter) {
      strikesQuery = strikesQuery.ilike('store_name', `%${storeFilter}%`)
    }
    if (meatFilter) {
      strikesQuery = strikesQuery.eq('meat_key', meatFilter)
    }
    if (employeeFilter) {
      strikesQuery = strikesQuery.ilike('employee_name', `%${employeeFilter}%`)
    }
    if (onlyExpulsions) {
      strikesQuery = strikesQuery.eq('disciplinary_stage', 'strike_3_expulsion')
    }

    const [{ data: alerts, error: alertErr }, { data: strikesData }] = await Promise.all([
      alertQuery,
      strikesQuery,
    ])
    if (alertErr) {
      return `Error consultando alertas de porciones: ${alertErr.message}`
    }

    let handoverQuery = supabaseAdmin
      .from('meat_shift_handover_counts')
      .select('store_id, business_date, meat_key, sealed_bags, open_cooked_lbs, counted_by_name, notes')
      .gte('business_date', startDate)
      .lte('business_date', endDate)
      .order('business_date', { ascending: false })
      .limit(50)

    if (meatFilter) handoverQuery = handoverQuery.eq('meat_key', meatFilter)
    const { data: handovers } = await handoverQuery

    const list = alerts || []
    let asadaLossStore = 0
    let asadaExcessLbs = 0
    let totalLossStore = 0
    let totalLossBodega = 0
    let criticalCount = 0

    for (const a of list) {
      const lossStore = Number(a.dollar_loss_store) || 0
      const lossBod = Number(a.dollar_loss_bodega) || 0
      const varLbs = Number(a.variance_lbs) || 0
      if (lossStore > 0) totalLossStore += lossStore
      if (lossBod > 0) totalLossBodega += lossBod
      if (a.severity === 'critical') criticalCount++
      if (a.meat_key === 'asada' && varLbs > 0) {
        asadaExcessLbs += varLbs
        asadaLossStore += lossStore
      }
    }

    const stepLabel = (st: string) => {
      switch (st) {
        case 'open': return 'Paso 1/4: 🔴 Alerta Emitida (Pendiente Enterado Gerente)'
        case 'acknowledged': return 'Paso 2/4: 🟡 Enterado Gerente (Pendiente Coaching AM/PM)'
        case 'coached': return 'Paso 3/4: 🔵 Coaching Registrado (Pendiente Validación Supervisor)'
        case 'verified': return 'Paso 4/4: 🟢 Validado por Supervisor'
        case 'resolved': return '✅ Resuelta / Cerrada'
        default: return st
      }
    }

    const formatStaff = (arr: any) => {
      if (!Array.isArray(arr) || arr.length === 0) return 'Sin registro'
      return arr.slice(0, 4).map((s: any) => `${s.name || 'Staff'} (${s.role || s.station || 'Cocina'})`).join(', ')
    }

    const strikes = strikesData || []
    const overdueAlertsCount = list.filter(
      (a: any) => Boolean(a.is_overdue) || (!a.disciplinary_action_id && a.status !== 'verified' && a.status !== 'resolved' && a.due_at && new Date(a.due_at).getTime() < Date.now())
    ).length
    const pendingExpulsions = strikes.filter((s: any) => s.expulsion_status === 'pending_mandatory_expulsion')

    let out = `### 🥩 Control de Porciones, SLA 24h & Strikes Disciplinarios (${startDate} a ${endDate})\n`
    out += `* **Filtro estado:** ${statusFilter.toUpperCase()} | **Alertas encontradas:** **${list.length}** (Críticas: **${criticalCount}** | Vencidas >24h SLA: **${overdueAlertsCount}**)\n`
    out += `* **Strikes Disciplinarios (últimos 180d):** **${strikes.length}** registrados | **Expulsiones Obligatorias Pendientes:** **${pendingExpulsions.length}**\n`
    out += `* **Impacto Carne Asada ($60/bolsa 10 lb Tienda | $50 Bodega):** **+${asadaExcessLbs.toFixed(1)} lb** (+${(asadaExcessLbs / 10).toFixed(1)} bolsas) = **${fmt$(asadaLossStore)}** pérdida tienda\n`
    out += `* **Pérdida Total 8 Carnes:** **${fmt$(totalLossStore)}** costo Tienda (**${fmt$(totalLossBodega)}** costo real Bodega)\n\n`

    if (list.length === 0) {
      out += `✅ No hay alertas de sobre-porcionado con estatus "${statusFilter}" en este rango.\n`
    } else {
      for (const a of list.slice(0, 25)) {
        const sevEmoji = a.severity === 'critical' ? '🔴 CRÍTICA' : '🟡 ALERTA'
        const slaTag = a.is_overdue ? ' | ⏰ VENCIDA >24H (ESCALADA)' : a.disciplinary_action_id ? ' | ✅ Strike Vinculado' : ''
        const spec = getProteinScoopSpec(a.meat_key || a.meat_name)
        const theoLbs = Number(a.theoretical_lbs || 0)
        const actLbs = Number(a.actual_lbs || 0)
        const yieldRatio = spec.yieldPct / 100
        const metrics =
          theoLbs > 0 && actLbs > 0
            ? calcProteinPortionMetrics({
                proteinOrId: spec.key,
                physCookedOz: actLbs * yieldRatio * 16,
                theoCookedOz: theoLbs * yieldRatio * 16,
              })
            : null
        const excessOz = Number(a.excess_oz_per_taco) || metrics?.excessOzPerTaco || 0
        const actualTacoOz = metrics ? metrics.actualAvgOzPerTaco : spec.tacoOz + excessOz
        const burritoSummary =
          metrics && metrics.actualAvgOzPerBurrito > 0
            ? ` · ${metrics.actualAvgOzPerBurrito.toFixed(2)} oz/burrito (meta ${spec.burritoOz.toFixed(2)} oz)`
            : ''
        out += `- **${sevEmoji} | ${clean(a.store_name)} — ${a.meat_name || spec.displayNameEs}** (${a.period_start} → ${a.period_end}, ${a.span_days || 1}d)${slaTag}\n`
        out += `  • Teórico POS: **${theoLbs.toFixed(1)} lb** vs Físico Real: **${actLbs.toFixed(1)} lb** → Exceso: **+${Number(a.variance_lbs || 0).toFixed(1)} lb** (+${Number(a.variance_bags || 0).toFixed(1)} bolsas | +${Number(a.variance_pct || 0).toFixed(1)}%${excessOz > 0 ? ` | +${excessOz.toFixed(2)} oz/taco → ${actualTacoOz.toFixed(2)} oz real (meta ${spec.tacoOz.toFixed(2)} oz)${burritoSummary}` : ''})\n`
        out += `  • Pérdida Financiera: **${fmt$(Number(a.dollar_loss_store) || 0)}** Tienda | **${fmt$(Number(a.dollar_loss_bodega) || 0)}** Bodega\n`
        out += `  • Turno Dominante: **${a.dominant_shift || 'BOTH'}** (AM Teórico ${Number(a.am_theo_lbs || 0).toFixed(1)} lb${a.am_actual_lbs != null ? ` / Real ${Number(a.am_actual_lbs).toFixed(1)} lb` : ''} | PM Teórico ${Number(a.pm_theo_lbs || 0).toFixed(1)} lb${a.pm_actual_lbs != null ? ` / Real ${Number(a.pm_actual_lbs).toFixed(1)} lb` : ''})\n`
        out += `  • Equipo AM (06:00–16:59): ${formatStaff(a.am_staff)} | Equipo PM (17:00–05:59): ${formatStaff(a.pm_staff)}\n`
        out += `  • Escalera de Mando: **${stepLabel(a.status)}**${a.coaching_staff_names ? ` | Strike/Corrección: ${a.coaching_staff_names} (${a.coaching_shift || ''}) — "${a.corrective_action_notes || ''}"` : ''}\n`
      }
    }

    if (strikes.length > 0) {
      out += `\n### ⚖️ Registro Inmutable de Strikes y Expulsiones (180 Días — ${strikes.length})\n`
      for (const s of strikes.slice(0, 25)) {
        const strikeSpec = getProteinScoopSpec(s.meat_key || s.meat_name)
        const stg =
          s.disciplinary_stage === 'strike_3_expulsion'
            ? `🚨 STRIKE #${s.offense_number} (EXPULSIÓN OBLIGATORIA — ${s.expulsion_status})`
            : s.disciplinary_stage === 'strike_2_final_suspension'
              ? `⚠️ STRIKE #2 (Acta Final + Suspensión)`
              : `📌 STRIKE #1 (Amonestación + Báscula)`
        out += `- **${stg}** | #${s.store_id} ${clean(s.store_name)} | **${clean(s.employee_name)}** (${s.employee_role}, Turno ${s.shift}) | ${s.meat_name} (+${Number(s.excess_bags || 0).toFixed(1)} bolsas / ${fmt$(Number(s.dollar_loss_store) || 0)}) | Báscula: 5 Tacos=${Number(s.sampled_tacos_avg_oz || 0).toFixed(2)} oz (meta ${strikeSpec.tacoOz.toFixed(2)} oz), 3 Burritos=${Number(s.sampled_burritos_avg_oz || 0).toFixed(2)} oz (meta ${strikeSpec.burritoOz.toFixed(2)} oz) | Emitió: ${s.issued_by_name || '-'}${s.supervisor_verified_by ? ` | Validó: ${s.supervisor_verified_by}` : ''}\n`
      }
    }

    if (handovers && handovers.length > 0) {
      out += `\n### 🕔 Cortes Físicos de Cambio de Turno 5:00 PM Recientes (${handovers.length})\n`
      for (const h of handovers.slice(0, 10)) {
        out += `- ${h.business_date} | Tienda #${h.store_id} | ${String(h.meat_key).toUpperCase()}: **${h.sealed_bags} bolsas selladas** + **${Number(h.open_cooked_lbs || 0).toFixed(1)} lb abiertas** — Capturó: ${h.counted_by_name || '-'}\n`
      }
    }

    const { data: missingMods } = await supabaseAdmin
      .from('missing_meat_modifier_alerts')
      .select('business_date, store_id, shift, orders_count, items_count, cashier_names, live_email_sent_at')
      .gte('business_date', startDate)
      .lte('business_date', endDate)
      .order('business_date', { ascending: false })
      .limit(15)

    if (missingMods && missingMods.length > 0) {
      out += `\n### 🧾 Órdenes sin Tipo de Carne en Caja (Side Order Carne / 2-6-12 lb Meat)\n`
      for (const m of missingMods) {
        out += `- ${m.business_date} | Tienda #${m.store_id} (Turno ${m.shift}): **${m.orders_count} órdenes** (${m.items_count} uds) | Cajera(s): ${(m.cashier_names || []).join(', ') || '-'} | Correo enviado: ${m.live_email_sent_at ? 'Sí' : 'Vista previa'}\n`
      }
    }

    return out
  } catch (err: any) {
    return `Error en query_portion_control_alerts: ${err.message}`
  }
}

async function queryExecutiveTheoreticalVsPhysicalTool(args: any, viewerUser?: any): Promise<string> {
  try {
    // Fail-closed: exigir usuario autenticado para aplicar aislamiento RBAC por cadena/zona/tienda
    if (!viewerUser || (!viewerUser.id && !viewerUser.sub && !viewerUser.email)) {
      return 'Acceso denegado: Se requiere una sesión de usuario autenticada para consultar el Reporte Teórico vs. Físico.'
    }

    const todayLA = getBusinessDateLA()
    const rawClosedYesterday = addDaysIso(todayLA, -1)
    const defaultEnd =
      new Date(`${rawClosedYesterday}T12:00:00Z`).getUTCDay() === 6
        ? addDaysIso(rawClosedYesterday, -1)
        : rawClosedYesterday
    const defaultStart = defaultEnd

    let rawStoreId = String(args?.store_id || args?.store_name || 'all').trim() || 'all'
    const { access, activeStores } = await loadTvfUserAccessFromDb(supabaseAdmin, viewerUser)
    if (!access.authorized) {
      return access.error
    }
    const storeCheck = resolveRequestedTvfStoreParam({
      rawStoreId,
      accessScope: access.accessScope,
      allowedStoreIds: access.allowedStoreIds,
      activeStores,
    })
    if (!storeCheck.ok) {
      return storeCheck.error
    }
    rawStoreId = storeCheck.resolvedRawStoreId
    const allowedStoreIds = access.allowedStoreIds
    const includeChainBenchmark = access.accessScope !== 'store'

    let endDate = String(args?.end_date || defaultEnd).trim()
    let startDate = String(args?.start_date || endDate).trim()
    if (!isValidIsoDate(endDate)) endDate = defaultEnd
    if (!isValidIsoDate(startDate)) startDate = defaultStart
    if (endDate > todayLA) endDate = todayLA
    if (startDate > endDate) startDate = endDate

    const isAllStores = rawStoreId.toLowerCase() === 'all'
    const maxDays = isAllStores ? 35 : 65
    const requestedDays = diffCalendarDays(startDate, endDate) + 1
    if (requestedDays > maxDays) {
      startDate = addDaysIso(endDate, -(maxDays - 1))
    }

    const rep = await computeExecutiveTheoreticalVsPhysicalReport({
      rawStoreId,
      startDate,
      endDate,
      reconcileQb: true,
      includeChainBenchmark,
      allowedStoreIds,
    })

    const k = rep.kpis
    const m = rep.meta
    const measuredProducts = rep.productRows.filter((p) => p.hasMeasuredSpan)
    const negativeOnlyProducts = rep.productRows.filter((p) => p.status === 'negative_consumption')
    const totalNegativeStoreCells = rep.productRows.reduce((a, p) => a + (p.negativeStoresCount || 0), 0)
    const th = m.statusThresholds
    let out = `### 📊 Reporte Ejecutivo: Platillos Vendidos y Teórico vs. Físico Real — ${m.storeName} (${m.startDate} → ${m.endDate}, ${m.windowDays}d)\n`
    if (m.isSpanDifferentFromWindow && m.effectiveSpanStart && m.effectiveSpanEnd) {
      out += `- **Tramo Físico Real Medido**: **${m.effectiveSpanStart} → ${m.effectiveSpanEnd}** (ventas base tramo medido: **${fmt$(k.matchedSpanSalesUsd)}** vs ventana filtro ${fmt$(m.netSalesUsd)})\n`
    } else if (k.matchedSpanSalesUsd > 0) {
      out += `- **Ventas Base Tramo Medido**: **${fmt$(k.matchedSpanSalesUsd)}**\n`
    }
    if (th) {
      const maxTolUsd = th.okToleranceMaxCostUsd ?? 16
      out += `- **Márgenes de estatus activos**: En Regla ±${th.okToleranceUnits} u (tienda individual, ≤ $${maxTolUsd}) o ±${th.okTolerancePct.toFixed(1)}% · Ahorro a Favor < -${th.okTolerancePct.toFixed(1)}% · Atención > +${th.okTolerancePct.toFixed(1)}% a +${th.criticalExcessPct.toFixed(1)}% · Exceso Crítico > +${th.criticalExcessPct.toFixed(1)}%\n`
    }
    out += `- **Venta Neta POS (ventana filtro)**: **${fmt$(m.netSalesUsd)}** (${m.orderCount.toLocaleString('en-US')} órdenes · **${k.totalFoodUnitsSold.toLocaleString('en-US')}** uds comida servidas)\n`
    out += `- **Cobertura Física Auditada**: **${m.measuredStoresCount}/${m.totalActiveStoresCount}** sucursales con conteos válidos · **${measuredProducts.length}/${rep.productRows.length}** insumos medidos${totalNegativeStoreCells > 0 ? ` · ⚠️ **${totalNegativeStoreCells}** celda(s) con consumo negativo (${negativeOnlyProducts.length} insumo(s) solo negativos, ${fmt$(k.excludedNegativeTheoUsd || 0)} teórico excluido)` : ''}\n`
    out += `- **Gasto Teórico Recetas (Insumos Medidos)**: **${fmt$(k.theoCostStoreUsd)}** Store (${k.theoPctOfSales.toFixed(1)}% s/venta) | **${fmt$(k.theoCostBodegaUsd)}** Bodega (${k.theoPctOfSalesBodega.toFixed(1)}% s/venta)\n`
    out += `- **Gasto Físico Real Cocina**: **${fmt$(k.physicalCostStoreUsd)}** Store (${k.physicalPctOfSales.toFixed(1)}% s/venta) | **${fmt$(k.physicalCostBodegaUsd)}** Bodega (${k.physicalPctOfSalesBodega.toFixed(1)}% s/venta)\n`
    out += `- **Diferencia Físico − Teórico**: **${k.varianceCostStoreUsd >= 0 ? '+' : '-'}${fmt$(Math.abs(k.varianceCostStoreUsd))}** Store (**${k.varianceCostBodegaUsd >= 0 ? '+' : '-'}${fmt$(Math.abs(k.varianceCostBodegaUsd))}** Bodega, ${k.variancePctOfSales >= 0 ? '+' : ''}${k.variancePctOfSales.toFixed(2)}% s/venta) · Eficiencia: **${k.overallEfficiencyPct !== null ? `${k.overallEfficiencyPct.toFixed(1)}%` : 'N/A'}** Store / **${k.overallEfficiencyPctBodega !== null ? `${k.overallEfficiencyPctBodega.toFixed(1)}%` : 'N/A'}** Bodega\n`
    out += `- **Balance 8 Carnes**: Teórico **${k.meatsSummary.theoBags.toFixed(1)} bolsas** (${Math.round(k.meatsSummary.theoRawLbs).toLocaleString('en-US')} lb) vs Físico **${k.meatsSummary.physicalBags.toFixed(1)} bolsas** (${Math.round(k.meatsSummary.physicalRawLbs).toLocaleString('en-US')} lb) → Dif: **${k.meatsSummary.diffBags >= 0 ? '+' : ''}${k.meatsSummary.diffBags.toFixed(1)} bolsas** (${k.meatsSummary.diffCostStoreUsd >= 0 ? '+' : '-'}${fmt$(Math.abs(k.meatsSummary.diffCostStoreUsd))} Store · ${k.meatsSummary.equivTacos15Oz >= 0 ? '+' : ''}${Math.round(k.meatsSummary.equivTacos15Oz).toLocaleString('en-US')} tacos eq. calibrados)\n`

    if (m.warnings && m.warnings.length > 0) {
      out += `\n#### ⚠️ Advertencias de Calidad de Datos\n`
      for (const w of m.warnings) {
        out += `- ${w}\n`
      }
    }

    out += `\n#### 🌮 Platillos Vendidos por Familia POS\n`
    for (const fam of rep.dishFamilies) {
      if (fam.ordersSold <= 0 && fam.exactUnitsServed <= 0) continue
      out += `- **${fam.familyKey}**: ${fam.ordersSold.toLocaleString('en-US')} órdenes / **${fam.exactUnitsServed.toLocaleString('en-US')} uds** · ${fmt$(fam.netSalesUsd)} (${fam.shareOfSalesPct.toFixed(1)}%)${fam.meatRawLbs > 0 ? ` · ${fam.meatRawLbs.toFixed(1)} lb carne cruda` : ''}\n`
    }

    const topExcess = [...measuredProducts]
      .sort((a, b) => b.diffCostStoreUsd - a.diffCostStoreUsd)
      .slice(0, 10)
    if (topExcess.length > 0) {
      out += `\n#### 🔍 Top Insumos por Variación en Dólares (Físico − Teórico)\n`
      for (const p of topExcess) {
        const sign = p.diffCostStoreUsd >= 0 ? '+' : '-'
        let portionNote = ''
        if (p.realAvgOzPerTaco !== null) {
          const spec = getProteinScoopSpec(p.proteinKey || p.sku || p.name)
          const burritoPart =
            p.realAvgOzPerBurrito !== null
              ? ` · ${p.realAvgOzPerBurrito.toFixed(2)} oz/burrito (meta ${spec.burritoOz.toFixed(2)} oz)`
              : ''
          portionNote = ` · Porción real ${spec.displayNameEs}: ${p.realAvgOzPerTaco.toFixed(2)} oz/taco (meta ${spec.tacoOz.toFixed(2)} oz)${burritoPart}`
        }
        out += `- **${p.name}** (${p.sku}, ${p.unitLabelEs}): Teórico **${p.theoUnits.toFixed(1)}** vs Físico **${p.physicalUnits.toFixed(1)}** (Ini ${p.openingUnits} + Bod ${p.arrivedUnits}${Math.abs(p.transferNetUnits) > 0.01 ? ` ${p.transferNetUnits > 0 ? '+' : ''}${p.transferNetUnits}` : ''} − Fin ${p.closingUnits}) → Dif **${p.diffUnits >= 0 ? '+' : ''}${p.diffUnits.toFixed(1)}** (**${sign}${fmt$(Math.abs(p.diffCostStoreUsd))}** Store / ${p.diffPct !== null ? `${p.diffPct >= 0 ? '+' : ''}${p.diffPct.toFixed(1)}%` : 'N/A'})${portionNote}\n`
      }
    }

    if (rep.storeRows && rep.storeRows.length > 1) {
      const rankedStores = [...rep.storeRows].sort((a, b) => {
        const aHas = a.allMeasuredItemsCount > 0 ? 1 : 0
        const bHas = b.allMeasuredItemsCount > 0 ? 1 : 0
        if (aHas !== bHas) return bHas - aHas
        return b.allDiffCostStoreUsd - a.allDiffCostStoreUsd
      })
      out += `\n#### 🏢 Ranking de Sucursales (Mayor Variación / Fuga Store USD Primero)\n`
      for (const st of rankedStores.slice(0, 15)) {
        const stSign = st.allDiffCostStoreUsd >= 0 ? '+' : '-'
        const negBadge = (st.negativeItemsCount || 0) > 0 ? ` | ⚠️ ${st.negativeItemsCount} neg.` : ''
        out += `- **${st.storeName}**: Ventas ${fmt$(st.netSalesUsd)} (Tramo ${fmt$(st.matchedSpanSalesUsd)}) | Carnes Dif **${st.meatsDiffBags >= 0 ? '+' : ''}${st.meatsDiffBags.toFixed(1)} bolsas** (${st.meatsDiffCostStoreUsd >= 0 ? '+' : '-'}${fmt$(Math.abs(st.meatsDiffCostStoreUsd))}) | Total Dif **${stSign}${fmt$(Math.abs(st.allDiffCostStoreUsd))}** | FC ${st.theoPctOfSales !== null ? `${st.theoPctOfSales.toFixed(1)}%→${st.physicalPctOfSales?.toFixed(1) ?? 'N/A'}%` : 'N/A'} | Efic: ${st.allEfficiencyPct !== null ? `${st.allEfficiencyPct.toFixed(1)}%` : 'Sin conteo'}${negBadge}\n`
      }
    }

    return out
  } catch (err: any) {
    return `Error en query_executive_theoretical_vs_physical: ${err?.message || String(err)}`
  }
}

// ── 23. Viele & Sons Procurement Orders ──
async function queryVieleOrders(args: any): Promise<string> {
  try {
    let query = supabaseAdmin
      .from('viele_orders')
      .select(`
        id,
        store_id,
        order_number,
        order_category,
        linked_order_number,
        order_date,
        ship_date,
        status,
        total_cases,
        subtotal_amount,
        tax_amount,
        total_amount,
        buyer_name,
        customer_po_no,
        stores (id, name, code),
        viele_order_items (item_code, description, order_quantity, unit_price, extended_amount)
      `)
      .order('order_date', { ascending: false });

    if (args.order_number) {
      query = query.eq('order_number', args.order_number.trim().toUpperCase());
    }
    if (args.start_date) {
      query = query.gte('order_date', args.start_date);
    }
    if (args.end_date) {
      query = query.lte('order_date', args.end_date);
    }
    if (args.store_name) {
      const storeIds = await getStoreIdsByName(args.store_name);
      if (storeIds.length > 0) {
        query = query.in('store_id', storeIds);
      }
    }

    const { data: orders, error } = await query.limit(20);
    if (error) return `Error consultando órdenes de Viele & Sons: ${error.message}`;
    if (!orders || orders.length === 0) {
      return `No se encontraron órdenes de compra de Viele & Sons para los criterios indicados.`;
    }

    const lines: string[] = [];
    lines.push(`### 📦 Órdenes de Compra Viele & Sons (${orders.length} encontradas)\n`);
    for (const o of orders) {
      const storeName = clean((o.stores as any)?.name || `Tienda #${o.store_id}`);
      const categoryIcon = o.order_category === 'sodas' ? '🥤 Sodas' : '📦 Insumos Generales';
      lines.push(`• **Orden ${o.order_number}** (${categoryIcon}) — **${storeName}**`);
      lines.push(`  * Fecha de Pedido: ${o.order_date} | Fecha de Entrega: ${o.ship_date}`);
      lines.push(`  * Estado: ${o.status === 'confirmed' ? '✅ Confirmada' : o.status === 'cancelled' ? '❌ Cancelada' : '📝 Borrador'}`);
      lines.push(`  * Total: ${fmt$(Number(o.total_amount) || 0)} (Subtotal: ${fmt$(Number(o.subtotal_amount) || 0)} + Tax: ${fmt$(Number(o.tax_amount) || 0)}) | Cajas: ${o.total_cases}`);
      if (o.linked_order_number) {
        lines.push(`  * Orden Gemela Enlazada: ${o.linked_order_number}`);
      }
      lines.push(`  * Comprador: ${o.buyer_name || 'AFV'} | PO: ${o.customer_po_no || 'AFV'}`);
      const items = (o.viele_order_items as any[]) || [];
      if (items.length > 0 && items.length <= 8) {
        lines.push(`  * Partidas (${items.length}):`);
        for (const it of items) {
          lines.push(`    - ${it.item_code}: ${it.description} — ${it.order_quantity} cjs @ ${fmt$(Number(it.unit_price) || 0)} = ${fmt$(Number(it.extended_amount) || 0)}`);
        }
      } else if (items.length > 8) {
        lines.push(`  * Partidas: ${items.length} productos incluidos en esta factura.`);
      }
      lines.push('');
    }

    return lines.join('\n');
  } catch (err: any) {
    return `Error consultando órdenes de Viele & Sons: ${err.message}`;
  }
}

// ── Grubhub Audit Tool ──
async function queryGrubhubAudit(args: { business_date?: string }): Promise<string> {
  try {
    const { executeGrubhubAudit } = await import('@/lib/grubhub-audit-sentinel')

    let targetDate = args.business_date
    if (!targetDate) {
      const now = new Date()
      const laNow = new Date(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }))
      if (laNow.getHours() < 6) laNow.setDate(laNow.getDate() - 1)
      const yesterday = new Date(laNow)
      yesterday.setDate(yesterday.getDate() - 1)
      targetDate = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`
    }

    const report = await executeGrubhubAudit(targetDate)
    if (!report) return 'Error: La auditoría no retornó resultados.'

    const lines: string[] = []
    lines.push(`## 🛡️ Auditoría Grubhub — ${report.businessDateFormatted}`)
    lines.push('')
    lines.push(`| Métrica | Valor |`)
    lines.push(`|---------|-------|`)
    lines.push(`| Tiendas escaneadas | ${report.totalStoresScanned} |`)
    lines.push(`| Tiendas con Grubhub | ${report.storesWithGrubhub} |`)
    lines.push(`| Órdenes Grubhub | ${report.totalOrders} |`)
    lines.push(`| Net Sales | ${fmt$(report.totalNetSales)} |`)
    lines.push(`| Descuentos | ${fmt$(report.totalDiscounts)} |`)
    lines.push(`| Impuestos Marketplace | ${fmt$(report.totalTax)} |`)
    lines.push(`| Pagos | ${fmt$(report.totalPayments)} |`)
    lines.push(`| Drift contable | ${fmt$(report.totalDrift)} |`)
    lines.push(`| Ecuación balanceada | ${report.isBalanced ? '✅ Sí' : '❌ NO'} |`)
    lines.push(`| Órdenes con descuentos | ${report.ordersWithDiscountsCount} |`)
    lines.push(`| Cache DB coincide | ${report.dbCacheMatch ? '✅ Sí' : '❌ NO'} |`)
    lines.push('')

    if (report.storeSummaries.length > 0) {
      lines.push('### Detalle por Tienda')
      lines.push('')
      lines.push('| Tienda | Órdenes | Net Sales | Tax | Pagos | Drift | Bal |')
      lines.push('|--------|---------|-----------|-----|-------|-------|-----|')
      for (const s of report.storeSummaries) {
        lines.push(`| ${clean(s.storeName)} | ${s.ordersCount} | ${fmt$(s.netSales)} | ${fmt$(s.tax)} | ${fmt$(s.payments)} | ${fmt$(s.drift)} | ${s.balanced ? '✅' : '❌'} |`)
      }
    }

    return lines.join('\n')
  } catch (err: any) {
    return `Error ejecutando auditoría Grubhub: ${err.message}`
  }
}

async function queryOrderReadyBoardTool(args: { store_code?: string; minutes?: number; range?: string }): Promise<string> {
  const minutes = args.minutes || 45
  const cutoff = new Date(Date.now() - minutes * 60 * 1000).toISOString()
  const auditRange = String(args.range || 'today').toLowerCase() === '7d' ? '7d' : 'today'
  const showLiveOnly = String(args.range || '').toLowerCase() === 'live'
  const endDate = getCaliforniaBusinessDate()
  const startDateObj = new Date(`${endDate}T12:00:00Z`)
  startDateObj.setUTCDate(startDateObj.getUTCDate() - (auditRange === '7d' ? 6 : 0))
  const startDate = startDateObj.toISOString().slice(0, 10)

  let q = supabaseAdmin
    .from('order_ready_announcements')
    .select('*')
    .gte('created_at', cutoff)
    .in('dining_option', ['FOR_HERE', 'TOGO'])
    .order('created_at', { ascending: false })

  if (args.store_code) {
    q = q.eq('store_code', args.store_code.toUpperCase())
  }

  const [ordersRes, rpcRes] = await Promise.all([
    q,
    showLiveOnly
      ? Promise.resolve({ data: null, error: null })
      : supabaseAdmin.rpc('get_order_ready_telemetry_summary', {
          p_start_date: startDate,
          p_end_date: endDate,
          p_store_codes: args.store_code ? [args.store_code.toUpperCase()] : null
        })
  ])

  if (ordersRes.error) return `Error consultando Order Ready Board: ${ordersRes.error.message}`
  const orders = (ordersRes.data || []).filter(
    (o: any) => o.order_number !== 'CAFE' && o.order_number !== 'CHAMPURRADO' && o.order_number !== 'ORDEN_PENDIENTE'
  )

  const ready = orders.filter((o: any) => o.status === 'READY')
  const inProgress = orders.filter((o: any) => o.status === 'IN_PROGRESS')

  let out = `📢 **Order Ready Board Status (Últimos ${minutes} min)**:
• **Total órdenes activas (Comedor / Para Llevar)**: ${orders.length}
• **Listas / Entregadas recientes (READY)**: ${ready.length} (${ready.slice(0, 10).map((r: any) => `#${r.order_number} [${r.dining_option}]`).join(', ') || 'Ninguna'})
• **En Preparación (IN_PROGRESS)**: ${inProgress.length} (${inProgress.slice(0, 10).map((p: any) => `#${p.order_number} [${p.dining_option}]`).join(', ') || 'Ninguna'}${inProgress.length > 10 ? ` ...y ${inProgress.length - 10} más` : ''})`

  const telemetryRows = (rpcRes?.data || []) as any[]
  if (!showLiveOnly && telemetryRows.length > 0) {
    const nowMs = Date.now()
    const totalOrd = telemetryRows.reduce((s, r) => s + Number(r.total_orders || 0), 0)
    const totalCalled = telemetryRows.reduce((s, r) => s + Number(r.tablet_called_orders || 0), 0)
    const totalAck = telemetryRows.reduce((s, r) => s + Number(r.total_playback_events || 0), 0)
    const chainPct = totalOrd > 0 ? ((100 * totalCalled) / totalOrd).toFixed(1) : '0.0'

    out += `\n\n🎙️ **Auditoría de Tabletas de Cocina & Bocinas AI (${startDate}${startDate !== endDate ? ` → ${endDate}` : ''})**:\n`
    out += `• **Uso Global de Tableta**: ${totalCalled.toLocaleString('en-US')} / ${totalOrd.toLocaleString('en-US')} órdenes (**${chainPct}%**) | **Locuciones ACK confirmadas**: ${totalAck.toLocaleString('en-US')}\n\n`
    out += `| Tienda | Tableta Cocina | Bocina AI (/order-ready-board) | Uso Tableta | Voz Emitida (ACK) |\n`
    out += `|--------|----------------|--------------------------------|-------------|-------------------|\n`
    for (const r of telemetryRows) {
      const prepOnline = r.prep_last_heartbeat_at && nowMs - Date.parse(r.prep_last_heartbeat_at) <= 150_000
      const spkOnline = r.speaker_last_heartbeat_at && nowMs - Date.parse(r.speaker_last_heartbeat_at) <= 150_000
      const spkMuted = Boolean(r.speaker_is_muted) || Number(r.speaker_voice_volume ?? 1) <= 0
      const spkStatus = !spkOnline
        ? '⚪ Cerrada / Sin señal'
        : spkMuted
          ? '🔇 EN MUTE (Silenciada)'
          : !r.speaker_audio_unlocked
            ? '🟡 Audio bloqueado'
            : `🟢 Activa (${r.speaker_voice_id || 'Kore'})`
      const pct = Number(r.pct_tablet_called ?? 0).toFixed(1)
      out += `| ${r.store_code} | ${prepOnline ? '🟢 En línea' : '⚪ Sin latido'} | ${spkStatus} | ${r.tablet_called_orders}/${r.total_orders} (${pct}%) | ${r.total_playback_events} ACK${Number(r.unheard_calls_since_active || 0) > 0 ? ` (⚠️ ${r.unheard_calls_since_active} sin sonar)` : ''} |\n`
    }
  }

  return out
}

// ── 37. Query QuickBooks Bills ──
async function queryQuickbooksBillsTool(
  args: {
    provider?: string;
    store_name?: string;
    status?: string;
    start_date?: string;
    end_date?: string;
    startDate?: string;
    endDate?: string;
    limit?: number;
  },
  viewerUser?: any
): Promise<string> {
  const viewerRole = String(viewerUser?.role || '').trim().toLowerCase();
  if (viewerRole !== 'admin' && viewerRole !== 'administrador') {
    return JSON.stringify({
      error: 'PERMISSION_DENIED',
      message_es: 'Acceso denegado: Solo los administradores autorizados de Tacos Gavilan (rol admin) tienen permiso para consultar facturas y Bills de QuickBooks Online (/admin/crear-bills).',
      message_en: 'Access denied: Only authorized Tacos Gavilan administrators (admin role) have permission to query QuickBooks Online invoices and Bills (/admin/crear-bills).'
    });
  }

  const isIsoCalDate = (v: string): boolean => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const [y, m, d] = v.split('-').map(Number);
    const utc = new Date(Date.UTC(y, m - 1, d));
    return utc.getUTCFullYear() === y && utc.getUTCMonth() === m - 1 && utc.getUTCDate() === d;
  };
  const diffDays = (a: string, b: string): number => {
    const [ay, am, ad] = a.split('-').map(Number);
    const [by, bm, bd] = b.split('-').map(Number);
    return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
  };

  const todayLA = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());

  const rawStart = String(args?.start_date || args?.startDate || '').trim();
  const rawEnd = String(args?.end_date || args?.endDate || '').trim();
  if (rawStart && !isIsoCalDate(rawStart)) {
    return 'Fecha inicial inválida (usa YYYY-MM-DD real) / Invalid start_date (use valid YYYY-MM-DD).';
  }
  if (rawEnd && !isIsoCalDate(rawEnd)) {
    return 'Fecha final inválida (usa YYYY-MM-DD real) / Invalid end_date (use valid YYYY-MM-DD).';
  }

  const anchorEnd = rawEnd && rawEnd < todayLA ? rawEnd : todayLA;
  const startDate = rawStart || addDaysIso(anchorEnd, -45);
  const endDate = rawEnd || undefined;

  if (endDate && startDate > endDate) {
    return 'start_date no puede ser posterior a end_date / start_date cannot be after end_date.';
  }
  const spanDays = endDate ? diffDays(startDate, endDate) : diffDays(startDate, todayLA);
  if (spanDays > 366) {
    return 'El rango de fechas no puede exceder 366 días / Date range cannot exceed 366 days.';
  }

  const rawStatus = String(args?.status || 'all').trim().toLowerCase();
  const safeStatus: 'all' | 'pending' | 'created' =
    rawStatus === 'pending' || rawStatus === 'created' ? rawStatus : 'all';
  const parsedLimit = Number(args?.limit);
  const safeLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(Math.round(parsedLimit), 100) : 20;

  if (String(args.provider || '').toLowerCase().includes('viele') || String(args.provider || '').toLowerCase().includes('wholesail')) {
    try {
      const { fetchVieleWholesailInvoicesWithBillStatus, STORE_QB_MAPPINGS } = await import('@/lib/viele-wholesail-bills');
      let targetStoreId = 'all';
      if (args.store_name) {
        const q = args.store_name.toLowerCase().trim();
        for (const m of Object.values(STORE_QB_MAPPINGS)) {
          if (m.storeName.toLowerCase().includes(q) || m.qbCustomerName.toLowerCase().includes(q)) {
            targetStoreId = m.storeId;
            break;
          }
        }
      }
      const { records, storeStatuses } = await fetchVieleWholesailInvoicesWithBillStatus({
        storeId: targetStoreId,
        status: safeStatus,
        startDate,
        endDate,
        refresh: false
      });
      const wholesailDirectStores = storeStatuses.filter(s => s.wholesailConnected).length;
      const clearNineFallbackStores = storeStatuses.filter(s => !s.wholesailConnected && s.clearNineConnected).length;
      if (!records || records.length === 0) {
        return `No se encontraron facturas de Viele & Sons (Wholesail/ClearNine) del ${startDate}${endDate ? ` al ${endDate}` : ` al ${todayLA}`}${args.store_name ? ` para ${args.store_name}` : ''}. (wholesailDirectStores: ${wholesailDirectStores}/15, clearNineFallbackStores: ${clearNineFallbackStores}/15)`;
      }
      const pendingCount = records.filter(r => !r.hasBill).length;
      const createdCount = records.filter(r => r.hasBill).length;
      const totalPendingAmt = Number(records.filter(r => !r.hasBill).reduce((acc, r) => acc + r.totalAmount, 0).toFixed(2));
      let out = `🧾 **QuickBooks Bills - Viele & Sons (Wholesail / ClearNine)**\n`;
      out += `• **Rango consultado**: ${startDate} a ${endDate || todayLA}\n`;
      out += `• **Conexión 15 Sucursales**: Wholesail Directo (\`wholesailDirectStores\`): ${wholesailDirectStores}/15 | Respaldo ClearNine (\`clearNineFallbackStores\`): ${clearNineFallbackStores}/15\n`;
      out += `• **Total Facturas auditadas**: ${records.length}\n`;
      out += `• **Pendientes de Bill**: ${pendingCount} ($${totalPendingAmt.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})\n`;
      out += `• **Bills Creados en QBO (Vendor #1)**: ${createdCount}\n\n`;
      out += `| Factura # | Fecha | Vencimiento (Net 60) | Sucursal | Categoría / Split GL | Monto | Estado |\n`;
      out += `|-----------|-------|----------------------|----------|----------------------|-------|--------|\n`;
      records.slice(0, safeLimit).forEach(r => {
        const st = r.hasBill ? `🟢 CREADO (ID: ${r.bill?.billId})` : '🟡 PENDIENTE';
        const gl = r.expenseSplits.map(s => `${s.accountName.split(' ')[0]} ($${s.amount.toFixed(2)})`).join(' + ');
        out += `| #${r.docNumber} | ${r.txnDate} | ${r.dueDate} | ${r.storeName} | ${r.category} [${gl}] | $${r.totalAmount.toFixed(2)} | ${st} |\n`;
      });
      return out;
    } catch (e: any) {
      return `Error consultando bills de Viele & Sons en QuickBooks: ${e.message}`;
    }
  }
  try {
    const { getWarehouseInvoicesWithBills, STORE_QB_MAPPINGS } = await import('@/lib/quickbooks-bills');
    let targetStoreId: string | undefined = undefined;
    if (args.store_name) {
      const q = args.store_name.toLowerCase().trim();
      for (const m of Object.values(STORE_QB_MAPPINGS)) {
        if (m.storeName.toLowerCase().includes(q) || m.qbCustomerName.toLowerCase().includes(q)) {
          targetStoreId = m.storeId;
          break;
        }
      }
    }
    const warehouseLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(Math.round(parsedLimit), 100) : 30;
    const records = await getWarehouseInvoicesWithBills({
      storeId: targetStoreId,
      startDate,
      endDate,
      limit: warehouseLimit
    });
    if (!records || records.length === 0) {
      return `No se encontraron facturas de Bodega en QuickBooks (${startDate} a ${endDate || todayLA})${args.store_name ? ` para ${args.store_name}` : ''}.`;
    }
    let filtered = records;
    if (safeStatus === 'pending') filtered = records.filter(r => !r.hasBill);
    else if (safeStatus === 'created') filtered = records.filter(r => r.hasBill);

    const pendingCount = records.filter(r => !r.hasBill).length;
    const createdCount = records.filter(r => r.hasBill).length;
    const totalPendingAmt = Number(records.filter(r => !r.hasBill).reduce((acc, r) => acc + r.totalAmount, 0).toFixed(2));
    let out = `🧾 **QuickBooks Bills - Facturas de Bodega a Tiendas**\n`;
    out += `• **Rango consultado**: ${startDate} a ${endDate || todayLA}\n`;
    out += `• **Total Facturas auditadas**: ${records.length}\n`;
    out += `• **Pendientes de Bill**: ${pendingCount} ($${totalPendingAmt.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})\n`;
    out += `• **Bills Creados en QBO**: ${createdCount}\n\n`;
    out += `| Factura # | Fecha | Sucursal | Monto | Estado | Bill QBO |\n`;
    out += `|-----------|-------|----------|-------|--------|----------|\n`;
    filtered.slice(0, 20).forEach(r => {
      const st = r.hasBill ? '🟢 CREADO' : '🟡 PENDIENTE';
      const billInfo = r.bill ? `#${r.bill.docNumber} (ID: ${r.bill.billId})` : '—';
      out += `| #${r.docNumber} | ${r.txnDate} | ${r.storeName} | $${r.totalAmount.toFixed(2)} | ${st} | ${billInfo} |\n`;
    });
    if (filtered.length > 20) {
      out += "\n*...mostrando 20 de " + filtered.length + " facturas. Accede a /admin/crear-bills para ver todas y crear bills en lote.*\n";
    }
    return out;
  } catch (e: any) {
    return `Error consultando bills de QuickBooks: ${e.message}`;
  }
}

/**
 * Consulta órdenes de clientes de la app móvil (Tacos Gavilan App) en public.app_orders.
 */
async function queryMobileOrdersTool(args: any): Promise<string> {
  try {
    const { idToName } = await getStoreMaps();
    let query = supabaseAdmin
      .from('app_orders')
      .select('id, store_id, toast_order_guid, total_amount, net_amount, tax_amount, pickup_method, curbside_stall, status, payment_status, created_at, items_json')
      .order('created_at', { ascending: false })
      .limit(args.limit || 20);

    if (args.store_name) {
      const cleanTarget = clean(args.store_name).toLowerCase();
      let targetId: any = null;
      for (const [id, name] of Object.entries(idToName)) {
        if (name.toLowerCase().includes(cleanTarget)) {
          targetId = id;
          break;
        }
      }
      if (targetId) {
        query = query.eq('store_id', targetId);
      }
    }

    if (args.kitchen_status) {
      query = query.eq('status', args.kitchen_status.toUpperCase());
    }

    if (args.payment_status) {
      query = query.eq('payment_status', args.payment_status.toUpperCase());
    }

    const { data: rawOrders, error } = await query;
    if (error) throw error;
    if (!rawOrders || rawOrders.length === 0) {
      return `No se encontraron órdenes en public.app_orders con los filtros especificados${args.store_name ? ` para ${args.store_name}` : ''}.\n\nℹ️ **Estado Real de Tacos Gavilan App (\`com.tacosgavilan.mobile\`)**: Tanto **Versión 1** (\`/app/v1\` y el binario nativo Expo) como **Versión 2** (\`/app/v2\`, modularizada en \`components/customer-app-v2/*\`) operan con paridad en tiempo real: 15 sucursales en \`/api/mobile/stores\`, menú en vivo con precios Toast POS (\`/api/mobile/menu\`), bolsa (\`/api/mobile/cart\`), autocompletado (\`/api/mobile/address/autocomplete\`), cotización (\`/api/mobile/order/quote\`), rastreo (\`/api/mobile/order/status\`), Email/SMS OTP (TTL 10 min en \`app_mobile_otp_challenges\`), Camino 1 DoorDash Storefront (\`/api/mobile/doordash/checkout-session\`) y respaldo oficial **\`order.online\`** Pickup/Delivery (con \`Menu2\` en espera \`ENABLE_NATIVE_MENU2_TAB = false\`).`;
    }

    let orders = rawOrders;
    if (args.channel && args.channel !== 'ALL') {
      const targetChannel = args.channel.toUpperCase();
      orders = orders.filter((o: any) => {
        const orderChan = (o.items_json?.channel || (o.pickup_method === 'delivery' || (o.pickup_method === 'in_store' && o.curbside_stall === 'DOORDASH_DELIVERY') ? 'DELIVERY' : 'PICKUP')).toUpperCase();
        return orderChan === targetChannel;
      });
    }

    if (orders.length === 0) {
      return `No se encontraron órdenes móviles para el canal ${args.channel}.`;
    }

    let out = `📱 **Órdenes Móviles de Clientes (Tacos Gavilan App — \`com.tacosgavilan.mobile\`)**\n`;
    out += `• **Total órdenes encontradas**: ${orders.length}\n`;
    out += `• **Flujo Activo de Pedidos**: Paridad V1 / V2 sobre \`/api/mobile/*\` + Camino 1 \`/api/mobile/doordash/checkout-session\` (opt-in pendiente de \`DPSD-5935\`) + respaldo \`order.online\` Pickup/Delivery; \`Menu2\` preservado en espera\n\n`;
    out += `| Orden # | Sucursal | Canal / Método | Total | Cocina | Pago | Toast GUID | Cajón / Delivery |\n`;
    out += `|---------|----------|----------------|-------|--------|------|------------|------------------|\n`;

    orders.forEach((o: any) => {
      const storeName = idToName[o.store_id] || `Tienda ${o.store_id}`;
      const isDelivery = o.items_json?.channel === 'DELIVERY' || o.pickup_method === 'delivery' || o.curbside_stall === 'DOORDASH_DELIVERY';
      const channelStr = isDelivery ? '🚗 DELIVERY' : `🛍️ PICKUP (${o.pickup_method || 'mostrador'})`;
      const kitchenBadge = o.status === 'READY' ? '🟢 READY' : o.status === 'FIRED' ? '🔥 FIRED' : o.status === 'HOLDING' ? '⏳ HOLDING' : o.status;
      const payBadge = o.payment_status === 'PAID' ? '💳 PAID' : '🟡 PENDING';
      const toastGuid = o.toast_order_guid ? `\`${o.toast_order_guid.slice(0, 8)}...\`` : '—';
      const stallOrDelivery = isDelivery 
        ? (o.items_json?.deliveryLogistics?.deliveryStatus || o.items_json?.deliveryLogistics?.delivery_status || 'DoorDash')
        : (o.curbside_stall ? `Cajón: ${o.curbside_stall}` : 'Mostrador');
      const orderNum = o.items_json?.orderNumber || o.id.slice(0, 8).toUpperCase();
      
      out += `| #${orderNum} | ${storeName} | ${channelStr} | $${Number(o.total_amount || 0).toFixed(2)} | ${kitchenBadge} | ${payBadge} | ${toastGuid} | ${stallOrDelivery} |\n`;
    });

    return out;
  } catch (e: any) {
    return `Error consultando órdenes móviles: ${e.message}`;
  }
}

/**
 * Consulta la Academia de Entrenamiento SOP de 4 Días (videos con voz masculina Orus y aprendices inscritos con código TG-XXXX).
 */
async function queryTrainingAcademyTool(args: any): Promise<string> {
  try {
    const [{ data: modules }, { data: enrollments }] = await Promise.all([
      supabaseAdmin.from('training_sop_modules').select('slug, title_es, position_key, duration_seconds').eq('is_active', true),
      supabaseAdmin.from('training_enrollments').select('*').order('created_at', { ascending: false }).limit(30),
    ]);

    let filteredEnrollments = enrollments || [];
    if (args?.store_name) {
      const q = normText(args.store_name);
      filteredEnrollments = filteredEnrollments.filter((e: any) => normText(e.store_name || '').includes(q));
    }
    if (args?.position_code) {
      const p = normText(args.position_code);
      filteredEnrollments = filteredEnrollments.filter((e: any) => normText(e.position_key || '').includes(p));
    }

    let out = `🎓 **Academia de Entrenamiento SOP en 4 Días — Tacos Gavilan (/training)**\n`;
    out += `• **Módulos de Video SOP con Voz Masculina Neural (Orus)**: ${(modules || []).length}\n`;
    out += `• **Aprendices Inscritos (Pases Temporales 4 Días)**: ${filteredEnrollments.length}\n\n`;

    if (filteredEnrollments.length > 0) {
      out += `| Aprendiz | Sucursal | Estación | Código 4 Días | Día Actual | Estatus / Folio |\n`;
      out += `|----------|----------|----------|---------------|------------|-----------------|\n`;
      filteredEnrollments.forEach((e: any) => {
        out += `| ${e.employee_name} | ${e.store_name} | ${e.position_key} | \`${e.access_code}\` | Día ${e.current_day}/4 | ${e.certificate_folio || e.status} |\n`;
      });
    }
    return out;
  } catch (e: any) {
    return `Error consultando la Academia de Entrenamiento: ${e.message}`;
  }
}

/**
 * Consulta la Contestadora IA Multi-Sucursal (/admin/llamadas): estado de las 15 sucursales, Base de Conocimiento Editable, festivos dinámicos, llamadas reales vs simulador y recados prioritarios.
 */
async function queryPhoneAgentStatusTool(args: any, viewerUser?: any): Promise<string> {
  try {
    // RBAC estricto fail-closed: exige sesión administrativa autenticada con verificación de identidad y sucursales activas
    if (!viewerUser || (!viewerUser.id && !viewerUser.email)) {
      return 'Acceso denegado: Se requiere sesión administrativa autenticada para consultar la Contestadora IA.';
    }

    const { data: activeStoresData, error: stErr } = await supabaseAdmin
      .from('stores')
      .select('id, code, name, is_active')
      .order('id', { ascending: true });
    if (stErr) throw stErr;
    const activeStores = (activeStoresData || []).filter((s: any) => s.is_active !== false);
    const activeIdSet = new Set(activeStores.map((s: any) => Number(s.id)));
    const storeNameById = new Map<number, string>();
    for (const s of activeStoresData || []) {
      const cleanLabel = String(s.name || '')
        .replace(/^Tacos\s+(?:El\s+)?Gavil[aá]n\s*[-—]?\s*/i, '')
        .replace(/^LA\s+(Broadway|Central)\b/i, '$1')
        .trim();
      storeNameById.set(Number(s.id), cleanLabel || `#${s.id}`);
    }

    const normalizeScopeToken = (raw: unknown): string =>
      String(raw ?? '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/^tacos\s+(?:el\s+)?gavilan\s*[-—]?\s*/i, '')
        .replace(/[^a-z0-9]/g, '');

    let scopedAllowedIds: number[] | null = null;
    const GLOBAL_ADMIN_ROLES = new Set(['admin', 'administrador', 'supervisor', 'regional_manager']);
    const KORE_SIM_ALLOWED_ROLES = new Set([
      'admin',
      'administrador',
      'supervisor',
      'regional_manager',
      'manager',
      'general_manager',
      'gerente',
    ]);
    const STORE_SCOPED_ROLES = new Set(['manager', 'general_manager', 'gerente', 'asistente', 'assistant']);
    const numericId = Number(viewerUser.id);
    let userRow: any = null;
    if (Number.isFinite(numericId) && numericId > 0) {
      const { data, error } = await supabaseAdmin
        .from('users')
        .select('id, email, role, store_id, store_scope, is_active')
        .eq('id', numericId)
        .maybeSingle();
      if (error) throw error;
      userRow = data;
      if (
        userRow &&
        viewerUser.email &&
        userRow.email &&
        String(userRow.email).trim().toLowerCase() !== String(viewerUser.email).trim().toLowerCase()
      ) {
        return 'Acceso denegado: La sesión autenticada no coincide con el registro administrativo.';
      }
    }
    if (!userRow && viewerUser.email) {
      const safeEmail = String(viewerUser.email).trim().replace(/[\\%_]/g, '\\$&');
      const { data, error } = await supabaseAdmin
        .from('users')
        .select('id, email, role, store_id, store_scope, is_active')
        .ilike('email', safeEmail)
        .maybeSingle();
      if (error) throw error;
      userRow = data;
    }
    if (!userRow || userRow.is_active === false) {
      return 'Acceso denegado: Usuario inactivo o sin padrón administrativo para consultar la Contestadora IA.';
    }
    const liveRole = String(userRow.role || '').trim().toLowerCase();
    if (!GLOBAL_ADMIN_ROLES.has(liveRole)) {
      if (!STORE_SCOPED_ROLES.has(liveRole)) {
        return `Acceso denegado: El rol '${liveRole}' no tiene autorización para consultar llamadas o recados de la Contestadora IA.`;
      }
      const allowedSet = new Set<number>();
      const assignedNum = Number(userRow.store_id);
      if (Number.isFinite(assignedNum) && activeIdSet.has(assignedNum)) allowedSet.add(assignedNum);
      if (Array.isArray(userRow.store_scope)) {
        const scopeNormSet = new Set(userRow.store_scope.map(normalizeScopeToken).filter(Boolean));
        for (const rawItem of userRow.store_scope) {
          const n = Number(rawItem);
          if (Number.isFinite(n) && activeIdSet.has(n)) allowedSet.add(n);
          const meta = resolveCustomerStoreMeta(String(rawItem ?? ''));
          if (meta && activeIdSet.has(meta.id)) allowedSet.add(meta.id);
        }
        for (const s of activeStores) {
          if (
            scopeNormSet.has(normalizeScopeToken(s.code)) ||
            scopeNormSet.has(normalizeScopeToken(s.name)) ||
            scopeNormSet.has(normalizeScopeToken(String(s.id)))
          ) {
            allowedSet.add(Number(s.id));
          }
        }
      }
      if (allowedSet.size === 0) {
        return 'Acceso denegado: Tu cuenta no tiene ninguna sucursal activa asignada.';
      }
      scopedAllowedIds = Array.from(allowedSet);
    }

    const todayIso = getCaliforniaDate();
    const baseScopeQuery = (q: any) => (scopedAllowedIds ? q.in('store_id', scopedAllowedIds) : q);

    // 1. Resolver primero configuraciones y filtro de sucursal explícito para ejecutar conteos exactos en DB sin truncar por límite global
    const configsRes = await baseScopeQuery(
      supabaseAdmin
        .from('phone_agent_config')
        .select('store_id, is_enabled, routing_mode, carrier_type, twilio_phone_number, forwarding_status, voice_id, default_language, accepts_ebt, has_physical_delivery_armor_tablet, dining_room_early_close_minutes, stores(id, name, phone)')
        .order('store_id')
    );
    if (configsRes.error) throw configsRes.error;
    const configs = configsRes.data || [];

    let rows = configs;
    let effectiveStoreIds: number[] | null = scopedAllowedIds;
    const hasExplicitStoreFilter = Boolean(args?.store_name && String(args.store_name).trim());
    if (hasExplicitStoreFilter) {
      const q = normText(args.store_name);
      const canonicalMeta = resolveCustomerStoreMeta(String(args.store_name));
      rows = rows.filter((r: any) => {
        if (canonicalMeta && Number(r.store_id) === canonicalMeta.id) return true;
        const cleanLabel = String(r.stores?.name || '')
          .replace(/^Tacos Gavilan\s*[-—]?\s*/i, '')
          .replace(/^LA\s+(Broadway|Central)\b/i, '$1')
          .trim();
        const storeMeta = resolveCustomerStoreMeta({ id: Number(r.store_id), name: r.stores?.name });
        const customerEs = storeMeta ? normText(storeMeta.displayEs) : '';
        const customerEn = storeMeta ? normText(storeMeta.displayEn) : '';
        return (
          normText(r.stores?.name || '').includes(q) ||
          normText(cleanLabel).includes(q) ||
          (customerEs && customerEs.includes(q)) ||
          (customerEn && customerEn.includes(q))
        );
      });
      const matchedArr = rows.map((r: any) => Number(r.store_id)).filter((id: number) => Number.isFinite(id));
      if (matchedArr.length === 0) {
        return `No se encontró ninguna sucursal autorizada que coincida con "${String(args.store_name).trim()}".`;
      }
      effectiveStoreIds = matchedArr;
    }

    const matchedStoreIds = effectiveStoreIds ? new Set(effectiveStoreIds) : null;
    const applyEffectiveScope = (q: any) => (effectiveStoreIds ? q.in('store_id', effectiveStoreIds) : q);

    const [
      kbRes,
      specialHoursRes,
      realCallsTotalRes,
      realCallsWithTurnsRes,
      realResolvedCallsRes,
      simCallsTotalRes,
      criticalCbsRes,
      managerCbsRes,
      condimentCbsRes,
      exactManagerPendingRes,
      exactManagerCriticalRes,
      exactCondimentsPendingRes,
    ] = await Promise.all([
      supabaseAdmin.from('phone_knowledge_base').select('id, title, category, store_id, is_active').eq('is_active', true),
      supabaseAdmin
        .from('phone_special_hours')
        .select('event_date, holiday_name, is_closed, open_time, close_time, store_id')
        .gte('event_date', todayIso)
        .order('event_date')
        .limit(200),
      applyEffectiveScope(
        supabaseAdmin
          .from('phone_calls')
          .select('id', { count: 'exact', head: true })
          .eq('source', 'twilio')
          .not('call_sid', 'like', 'SIM%')
      ),
      applyEffectiveScope(
        supabaseAdmin
          .from('phone_calls')
          .select('id', { count: 'exact', head: true })
          .eq('source', 'twilio')
          .not('call_sid', 'like', 'SIM%')
          .gt('turns_count', 0)
      ),
      applyEffectiveScope(
        supabaseAdmin
          .from('phone_calls')
          .select('id', { count: 'exact', head: true })
          .eq('source', 'twilio')
          .not('call_sid', 'like', 'SIM%')
          .gt('turns_count', 0)
          .eq('resolved_by_ai', true)
      ),
      applyEffectiveScope(
        supabaseAdmin
          .from('phone_calls')
          .select('id', { count: 'exact', head: true })
          .eq('source', 'simulator')
      ),
      applyEffectiveScope(
        supabaseAdmin
          .from('phone_callback_requests')
          .select('*, stores!phone_callback_requests_store_id_fkey(name)')
          .eq('status', 'pending')
          .eq('source', 'twilio')
          .neq('reason_category', 'condiments_note')
          .in('urgency', ['critical', 'urgent'])
          .order('created_at', { ascending: false })
          .limit(250)
      ),
      applyEffectiveScope(
        supabaseAdmin
          .from('phone_callback_requests')
          .select('*, stores!phone_callback_requests_store_id_fkey(name)')
          .eq('status', 'pending')
          .eq('source', 'twilio')
          .neq('reason_category', 'condiments_note')
          .not('urgency', 'in', '("critical","urgent")')
          .order('created_at', { ascending: false })
          .limit(150)
      ),
      applyEffectiveScope(
        supabaseAdmin
          .from('phone_callback_requests')
          .select('*, stores!phone_callback_requests_store_id_fkey(name)')
          .eq('status', 'pending')
          .eq('source', 'twilio')
          .eq('reason_category', 'condiments_note')
          .order('created_at', { ascending: false })
          .limit(100)
      ),
      applyEffectiveScope(
        supabaseAdmin
          .from('phone_callback_requests')
          .select('id', { count: 'exact', head: true })
          .eq('status', 'pending')
          .eq('source', 'twilio')
          .neq('reason_category', 'condiments_note')
      ),
      applyEffectiveScope(
        supabaseAdmin
          .from('phone_callback_requests')
          .select('id', { count: 'exact', head: true })
          .eq('status', 'pending')
          .eq('source', 'twilio')
          .neq('reason_category', 'condiments_note')
          .in('urgency', ['critical', 'urgent'])
      ),
      applyEffectiveScope(
        supabaseAdmin
          .from('phone_callback_requests')
          .select('id', { count: 'exact', head: true })
          .eq('status', 'pending')
          .eq('source', 'twilio')
          .eq('reason_category', 'condiments_note')
      ),
    ]);

    const queryErrors = [
      kbRes.error,
      specialHoursRes.error,
      realCallsTotalRes.error,
      realCallsWithTurnsRes.error,
      realResolvedCallsRes.error,
      simCallsTotalRes.error,
      criticalCbsRes.error,
      managerCbsRes.error,
      condimentCbsRes.error,
      exactManagerPendingRes.error,
      exactManagerCriticalRes.error,
      exactCondimentsPendingRes.error,
    ].filter(Boolean);
    if (queryErrors.length > 0) {
      throw queryErrors[0];
    }

    const kb = kbRes.data || [];
    const specialHours = specialHoursRes.data || [];
    const managerCallbacks = [...(criticalCbsRes.data || []), ...(managerCbsRes.data || [])].filter(
      (cb: any) => cb.source !== 'simulator'
    );
    const condimentNotes = (condimentCbsRes.data || []).filter((cb: any) => cb.source !== 'simulator');

    const realCallsCountOut = realCallsTotalRes.count ?? 0;
    const realCallsWithTurnsOut = realCallsWithTurnsRes.count ?? 0;
    const realResolvedOut = realResolvedCallsRes.count ?? 0;
    const simCallsCountOut = simCallsTotalRes.count ?? 0;

    const realStatsSummary =
      realCallsWithTurnsOut > 0
        ? `${((realResolvedOut / realCallsWithTurnsOut) * 100).toFixed(1)}% resueltas por la IA en ${realCallsWithTurnsOut} llamadas con conversación`
        : 'Sin llamadas reales con conversación aún';

    const filteredKb = matchedStoreIds
      ? (kb || []).filter((r: any) => r.store_id == null || matchedStoreIds.has(Number(r.store_id)))
      : kb || [];

    // Merge upcoming dynamic calendar holidays (365d) + manual DB overrides with clean :ALL vs :store_id deduplication
    const dynamicHolidays = getUpcomingOfficialStoreHolidays(todayIso, 365);
    const mergedHolidayMap = new Map<string, any>();
    for (const dh of dynamicHolidays) {
      mergedHolidayMap.set(`${dh.event_date}:ALL`, {
        event_date: dh.event_date,
        holiday_name: dh.holiday_name,
        is_closed: dh.is_closed,
        open_time: dh.open_time,
        close_time: dh.close_time,
        store_id: null,
      });
    }
    const isSingleStoreScope = Boolean(matchedStoreIds && matchedStoreIds.size === 1);
    for (const sh of specialHours || []) {
      if (matchedStoreIds && sh.store_id != null && !matchedStoreIds.has(Number(sh.store_id))) continue;
      if (isSingleStoreScope && sh.store_id != null) {
        // Override específico de esta sucursal reemplaza la regla global :ALL para la misma fecha
        mergedHolidayMap.delete(`${sh.event_date}:ALL`);
      }
      const key = `${sh.event_date}:${sh.store_id ?? 'ALL'}`;
      mergedHolidayMap.set(key, sh);
    }
    const mergedHolidays = Array.from(mergedHolidayMap.values()).sort((a, b) =>
      String(a.event_date).localeCompare(String(b.event_date))
    );

    const safeCell = (val: unknown) =>
      String(val ?? '')
        .replace(/\|/g, '\\|')
        .replace(/[\r\n]+/g, ' ')
        .trim();

    const formatCallbackStoreLabel = (cb: any) => {
      const cleanStore = String(cb.stores?.name || storeNameById.get(Number(cb.store_id)) || cb.store_id)
        .replace(/^Tacos\s+(?:El\s+)?Gavil[aá]n\s*[-—]?\s*/i, '')
        .replace(/^LA\s+(Broadway|Central)\b/i, '$1')
        .trim();
      if (cb.origin_store_id && Number(cb.origin_store_id) !== Number(cb.store_id)) {
        const originLabel = storeNameById.get(Number(cb.origin_store_id)) || `#${cb.origin_store_id}`;
        return `${cleanStore} (↪️ desde ${originLabel})`;
      }
      return cleanStore;
    };

    const activeStoresCount = rows.filter((r: any) => Boolean(r.is_enabled)).length;
    const verifiedForwardingCount = rows.filter((r: any) => r.forwarding_status === 'verified').length;
    const spectrumCount = rows.filter((r: any) => r.carrier_type === 'spectrum_landline').length;
    const attCount = rows.filter((r: any) => r.carrier_type !== 'spectrum_landline').length;
    const urgentOrCriticalShown = managerCallbacks.filter(
      (cb: any) => cb.urgency === 'critical' || cb.urgency === 'urgent'
    ).length;

    const totalManagerPending = Math.max(managerCallbacks.length, exactManagerPendingRes.count ?? 0);
    const totalManagerCritical = Math.max(urgentOrCriticalShown, exactManagerCriticalRes.count ?? 0);
    const totalCondimentsPending = Math.max(condimentNotes.length, exactCondimentsPendingRes.count ?? 0);

    let out = `📞 **Contestadora IA Multi-Sucursal (15 Tiendas) — Tacos Gavilan (/admin/llamadas)**\n`;
    out += `• **Voz y Operación**: Voz femenina Kore de respuesta rápida para llamadas telefónicas y simulador web\n`;
    out += `• **Sucursales Consultadas**: ${rows.length} (${activeStoresCount} activas, ${verifiedForwardingCount} desvíos verificados | ${spectrumCount} Spectrum Business fijo, ${attCount} celular Android AT&T; compatible con piloto de 1 número o líneas dedicadas)\n`;
    out += `• **Reglas Activas en Base de Conocimiento**: ${filteredKb.length}\n`;
    const earlyDiningStores = rows
      .filter((r: any) => Number(r.dining_room_early_close_minutes || 0) > 0)
      .map((r: any) => `#${r.store_id} ${storeNameById.get(Number(r.store_id)) || ''} (-${Number(r.dining_room_early_close_minutes)} min comedor vs Drive-Thru, excepto cierre conjunto 4:00 PM en Thanksgiving/24 dic/31 dic)`.trim());
    if (earlyDiningStores.length > 0) {
      out += `• **Cierre Anticipado de Comedor (\`dining_room_early_close_minutes\`)**: ${earlyDiningStores.join('; ')}\n`;
    }
    out += `• **Próximos Horarios Festivos / Especiales (365 días)**: ${mergedHolidays.length}\n`;
    out += `• **Llamadas Reales (Twilio)**: ${realCallsCountOut} (${realStatsSummary}) | **Pruebas en Simulador**: ${simCallsCountOut}\n`;
    const truncatedNote =
      totalManagerPending > managerCallbacks.length
        ? ` [⚠️ Lista truncada: mostrando ${managerCallbacks.length} de ${totalManagerPending} totales; críticos mostrados ${urgentOrCriticalShown} de ${totalManagerCritical}]`
        : '';
    out += `• **Recados Reales Pendientes de Gerente**: ${totalManagerPending} (${totalManagerCritical} urgentes/críticos)${truncatedNote}\n`;
    out += `• **Notas de Empaque / Condimentos Pendientes**: ${totalCondimentsPending}\n\n`;

    if (mergedHolidays.length > 0) {
      out += `**Próximos Horarios Festivos / Especiales:**\n`;
      mergedHolidays.slice(0, 10).forEach((sh: any) => {
        const hrs = sh.is_closed
          ? 'CERRADO TODO EL DÍA'
          : sh.open_time && sh.close_time
            ? `${sh.open_time} - ${sh.close_time}`
            : sh.close_time
              ? `Apertura regular → Cierre temprano ${sh.close_time}`
              : sh.open_time
                ? `Apertura tarde ${sh.open_time} → Cierre regular`
                : 'Horario regular de la sucursal';
        const scopeTag =
          sh.store_id != null
            ? ` [Solo ${storeNameById.get(Number(sh.store_id)) || `Sucursal #${sh.store_id}`}]`
            : ' [Todas las sucursales]';
        out += `• ${sh.event_date} (${sh.holiday_name})${scopeTag}: ${hrs}\n`;
      });
      out += `\n`;
    }

    if (managerCallbacks.length > 0) {
      out += `**Recados Prioritarios Pendientes para Gerentes:**\n`;
      out += `| Sucursal | Categoría / Urgencia | Persona | Teléfono | Ticket / Orden | Motivo |\n`;
      out += `|----------|----------------------|---------|----------|----------------|--------|\n`;
      managerCallbacks.forEach((cb: any) => {
        const tag = `${cb.reason_category || cb.caller_type || 'customer'} / ${String(cb.urgency || 'high').toUpperCase()}`;
        out += `| ${safeCell(formatCallbackStoreLabel(cb))} | ${safeCell(tag)} | ${safeCell(cb.caller_name)} | ${safeCell(cb.caller_phone)} | ${safeCell(cb.ticket_or_order_number || '—')} | ${safeCell(cb.reason_summary)} |\n`;
      });
      out += `\n`;
    }

    if (condimentNotes.length > 0) {
      out += `**Notas de Empaque / Condimentos Pendientes (Mostrador/Cocina):**\n`;
      out += `| Sucursal | Persona | Teléfono | Orden | Condimentos Solicitados |\n`;
      out += `|----------|---------|----------|-------|-------------------------|\n`;
      condimentNotes.forEach((cb: any) => {
        out += `| ${safeCell(formatCallbackStoreLabel(cb))} | ${safeCell(cb.caller_name)} | ${safeCell(cb.caller_phone)} | ${safeCell(cb.ticket_or_order_number || '—')} | ${safeCell(cb.reason_summary)} |\n`;
      });
    }
    return out;
  } catch (e: any) {
    return `Error consultando Contestadora IA: ${e.message}`;
  }
}

async function queryBeanCookingLogsTool(args: any): Promise<string> {
  try {
    const {
      resolveBeanBusinessContext,
      formatPresetDurationCompact,
      formatOvertimeLabel,
      evaluateChannelLiveSnapshot,
      dbLogRowToActiveSession,
      isValidBeanChannelId,
      sanitizeBeanPresetMap,
    } = await import('@/lib/bean-timer');

    const now = new Date();
    const { businessDate: currentBizDate, shiftPeriod: currentShift } = resolveBeanBusinessContext(now);
    const targetDate =
      typeof args?.business_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.business_date.trim())
        ? args.business_date.trim()
        : currentBizDate;
    const limit = Math.min(100, Math.max(1, Number(args?.limit) || 30));

    const [{ idToName }, { data: presetRows }, storeIdsFilter] = await Promise.all([
      getStoreMaps(),
      supabaseAdmin
        .from('bean_timer_presets')
        .select('product_key, label_es, label_en, duration_seconds, is_active, updated_by, updated_at')
        .eq('is_active', true),
      args?.store_name ? getStoreIdsByName(String(args.store_name)) : Promise.resolve<number[]>([]),
    ]);

    const rawPresetMap: Record<string, unknown> = {};
    for (const row of presetRows || []) {
      if (row?.product_key) {
        rawPresetMap[String(row.product_key)] = row.duration_seconds;
      }
    }
    const presets = sanitizeBeanPresetMap(rawPresetMap);

    if (args?.store_name && storeIdsFilter.length === 0) {
      return `No se encontró ninguna sucursal que coincida con "${args.store_name}".`;
    }

    // 1. Canales activos en este instante (independiente de cambio de 6:00 AM)
    let activeQuery = supabaseAdmin
      .from('bean_cooking_logs')
      .select('id, store_id, business_date, shift_period, channel_id, product_key, target_seconds, started_at, expected_end_at, alarm_triggered_at, status, started_by')
      .in('status', ['RUNNING', 'ALARMING'])
      .order('started_at', { ascending: true });
    if (storeIdsFilter.length > 0) activeQuery = activeQuery.in('store_id', storeIdsFilter);

    // 2. Bitácora histórica de la fecha laboral solicitada
    let logQuery = supabaseAdmin
      .from('bean_cooking_logs')
      .select('id, store_id, business_date, shift_period, channel_id, product_key, target_seconds, started_at, expected_end_at, completed_at, overtime_seconds, status, started_by, completed_by')
      .eq('business_date', targetDate)
      .order('started_at', { ascending: false })
      .limit(limit);
    if (storeIdsFilter.length > 0) logQuery = logQuery.in('store_id', storeIdsFilter);
    if (args?.status && String(args.status).toUpperCase() !== 'ALL') {
      logQuery = logQuery.eq('status', String(args.status).toUpperCase());
    }

    const [{ data: activeRows, error: activeErr }, { data: logRows, error: logErr }] = await Promise.all([
      activeQuery,
      logQuery,
    ]);
    if (activeErr) return `Error consultando canales activos de frijoles: ${activeErr.message}`;
    if (logErr) return `Error consultando bitácora de cocción de frijoles: ${logErr.message}`;

    const active = activeRows || [];
    const logs = logRows || [];

    const completed = logs.filter((r: any) => r.status === 'COMPLETED');
    const molidosCount = completed.filter((r: any) => r.product_key === 'FRIJOLES_MOLIDOS').length;
    const ollaCount = completed.filter((r: any) => r.product_key === 'FRIJOLES_OLLA').length;
    const champCount = completed.filter((r: any) => r.product_key === 'CHAMPURRADO').length;
    const onTimeCount = completed.filter((r: any) => Number(r.overtime_seconds || 0) <= 15).length;
    const onTimePct = completed.length > 0 ? ((onTimeCount / completed.length) * 100).toFixed(1) : '100.0';
    const formatTimerProductLabel = (k: string) =>
      k === 'FRIJOLES_MOLIDOS'
        ? 'Frijoles Molidos'
        : k === 'FRIJOLES_OLLA'
          ? 'Frijoles de la Olla'
          : k === 'CHAMPURRADO'
            ? 'Champurrado'
            : 'Frijoles Enteros';

    let out = `⏲️ **3 Cronómetros de Bodega — Frijoles Molidos, Frijoles de la Olla y Champurrado (/inventory/preparador/bodega)**\n`;
    out += `• **Fecha Laboral Consultada**: ${targetDate} (Actual en CA: ${currentBizDate} • Turno ${currentShift})\n`;
    out += `• **Tiempos Base Oficiales** (cada manager puede ajustarlos por sucursal desde su PC): Frijoles Molidos = **${formatPresetDurationCompact(presets.FRIJOLES_MOLIDOS)}** (${presets.FRIJOLES_MOLIDOS}s) | Frijoles de la Olla = **${formatPresetDurationCompact(presets.FRIJOLES_OLLA)}** (${presets.FRIJOLES_OLLA}s) | Champurrado = **${formatPresetDurationCompact(presets.CHAMPURRADO)}** (${presets.CHAMPURRADO}s)\n`;
    out += `• **Cronómetros Activos Ahora (T1–T3)**: ${active.length}\n`;
    out += `• **Tandas Completadas (${targetDate})**: ${completed.length} (Molidos: ${molidosCount} | Olla: ${ollaCount} | Champurrado: ${champCount} | Apagadas puntuales ≤15s: ${onTimePct}%)\n\n`;

    if (active.length > 0) {
      out += `### 🔥 Cronómetros en Cocción / Alarma en Vivo:\n`;
      const nowMs = Date.now();
      active.forEach((row: any) => {
        const stName = idToName[row.store_id] || `Tienda #${row.store_id}`;
        const label = formatTimerProductLabel(String(row.product_key || ''));
        const chId = isValidBeanChannelId(row.channel_id) ? row.channel_id : 'T1';
        const session = dbLogRowToActiveSession(row, nowMs);
        const snap = evaluateChannelLiveSnapshot(chId, session, nowMs);
        const stateText =
          snap.state === 'ALARMING'
            ? `🚨 ¡LISTO! APAGAR LUMBRE (${formatOvertimeLabel(snap.overtimeSeconds)})`
            : `⏳ Restan ${snap.minutesPart}:${snap.secondsPart}`;
        out += `- **${stName}** | **${row.channel_id}** | ${label} | ${stateText}\n`;
      });
      out += `\n`;
    }

    if (logs.length > 0) {
      out += `### 📋 Bitácora de Tandas (${logs.length} mostradas):\n`;
      logs.forEach((r: any) => {
        const stName = idToName[r.store_id] || `Tienda #${r.store_id}`;
        const label = formatTimerProductLabel(String(r.product_key || ''));
        const startStr = r.started_at
          ? new Date(r.started_at).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit' })
          : '-';
        const stopStr = r.completed_at
          ? new Date(r.completed_at).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit' })
          : 'En curso';
        const overtimeSec = Math.max(0, Number(r.overtime_seconds || 0));
        const overtimeNote =
          r.status === 'COMPLETED'
            ? overtimeSec > 0
              ? `Sobrecocción ${formatOvertimeLabel(overtimeSec)}`
              : 'A tiempo (+00:00)'
            : r.status;
        out += `- **${stName}** (${r.shift_period}) | **${r.channel_id}** | ${label} | ${startStr} → ${stopStr} | ${overtimeNote}\n`;
      });
    } else {
      out += `Sin tandas registradas para ${targetDate}${args?.store_name ? ` en ${args.store_name}` : ''}.\n`;
    }

    return out;
  } catch (e: any) {
    return `Error consultando Temporizador Digital TFS4: ${e.message}`;
  }
}





/**
 * Consulta en solo lectura las simulaciones recientes de Kore Drive-Thru (`dt_kore_sim_sessions`),
 * aplicando RBAC fail-closed sobre `public.users` (`is_active`, paridad de `email` y `KORE_SIM_ALLOWED_ROLES`).
 */
async function getKoreDrivethruSimulationsTool(args: any, viewerUser?: any): Promise<string> {
  try {
    if (!viewerUser || (!viewerUser.id && !viewerUser.email)) {
      return 'Acceso denegado: Se requiere sesión administrativa autenticada para consultar simulaciones de Kore Drive-Thru.';
    }

    const limit = Math.min(50, Math.max(1, Math.trunc(Number(args?.limit) || 20)));
    const { data: storesData, error: stErr } = await supabaseAdmin
      .from('stores')
      .select('id, code, name, has_drive_thru, is_active')
      .eq('is_active', true)
      .order('id', { ascending: true });
    if (stErr) return `Error consultando sucursales Drive-Thru: ${stErr.message}`;

    const activeStores = storesData || [];
    const activeIdSet = new Set(activeStores.map((s: any) => Number(s.id)));
    const dtStores = activeStores.filter((s: any) => s.has_drive_thru === true);
    const storeMap = new Map<number, string>();
    for (const s of activeStores) {
      const cleanName = String(s.name || '').replace(/^Tacos\s+(?:El\s+)?Gavil[aá]n\s*[-–—:]?\s*/i, '').trim();
      storeMap.set(Number(s.id), cleanName || `Tienda #${s.id}`);
    }

    const normTok = (v: unknown) =>
      String(v ?? '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/^tacos\s+(?:el\s+)?gavilan\s*[-–—:]?\s*/i, '')
        .replace(/[^a-z0-9]/g, '');

    const GLOBAL_ADMIN_ROLES = new Set(['admin', 'administrador', 'supervisor', 'regional_manager']);
    const KORE_SIM_ALLOWED_ROLES = new Set([
      'admin',
      'administrador',
      'supervisor',
      'regional_manager',
      'manager',
      'general_manager',
      'gerente',
    ]);
    const numericId = Number(viewerUser.id);
    let userRow: any = null;
    if (Number.isFinite(numericId) && numericId > 0) {
      const { data, error } = await supabaseAdmin
        .from('users')
        .select('id, email, role, store_id, store_scope, is_active')
        .eq('id', numericId)
        .maybeSingle();
      if (error) return `Error verificando usuario administrativo: ${error.message}`;
      userRow = data;
      if (
        userRow &&
        viewerUser.email &&
        userRow.email &&
        String(userRow.email).trim().toLowerCase() !== String(viewerUser.email).trim().toLowerCase()
      ) {
        return 'Acceso denegado: La sesión autenticada no coincide con el registro administrativo.';
      }
    }
    if (!userRow && viewerUser.email) {
      const safeEmail = String(viewerUser.email).trim().replace(/[\\%_]/g, '\\$&');
      const { data, error } = await supabaseAdmin
        .from('users')
        .select('id, email, role, store_id, store_scope, is_active')
        .ilike('email', safeEmail)
        .maybeSingle();
      if (error) return `Error verificando correo administrativo: ${error.message}`;
      userRow = data;
    }
    if (!userRow || userRow.is_active === false) {
      return 'Acceso denegado: Usuario inactivo o sin padrón administrativo para consultar Kore Drive-Thru.';
    }
    const liveRole = String(userRow.role || '').trim().toLowerCase();
    if (!KORE_SIM_ALLOWED_ROLES.has(liveRole)) {
      return `Acceso denegado: El rol '${liveRole}' no tiene autorización para consultar simulaciones de Kore Drive-Thru.`;
    }

    let allowedIds: number[] | null = null;
    if (!GLOBAL_ADMIN_ROLES.has(liveRole)) {
      const allowedSet = new Set<number>();
      const assignedNum = Number(userRow.store_id);
      if (Number.isFinite(assignedNum) && activeIdSet.has(assignedNum)) allowedSet.add(assignedNum);
      if (Array.isArray(userRow.store_scope)) {
        const scopeNormSet = new Set(userRow.store_scope.map(normTok).filter(Boolean));
        for (const rawItem of userRow.store_scope) {
          const n = Number(rawItem);
          if (Number.isFinite(n) && activeIdSet.has(n)) allowedSet.add(n);
          const meta = resolveCustomerStoreMeta(String(rawItem ?? ''));
          if (meta && activeIdSet.has(meta.id)) allowedSet.add(meta.id);
        }
        for (const s of activeStores) {
          if (
            scopeNormSet.has(normTok(s.code)) ||
            scopeNormSet.has(normTok(s.name)) ||
            scopeNormSet.has(normTok(String(s.id)))
          ) {
            allowedSet.add(Number(s.id));
          }
        }
      }
      if (allowedSet.size === 0) {
        return 'Acceso denegado: tu cuenta no tiene ninguna sucursal activa asignada.';
      }
      allowedIds = Array.from(allowedSet);
    }

    let filterStoreId: number | null =
      args?.store_id !== undefined && args?.store_id !== null && Number.isInteger(Number(args.store_id))
        ? Number(args.store_id)
        : null;
    if (!filterStoreId && args?.store_name) {
      const q = normTok(args.store_name);
      const meta = resolveCustomerStoreMeta(String(args.store_name));
      if (meta && activeIdSet.has(meta.id)) {
        filterStoreId = meta.id;
      } else {
        const hit = activeStores.find(
          (s: any) => normTok(s.name).includes(q) || normTok(s.code) === q || String(s.id) === q
        );
        if (hit) filterStoreId = Number(hit.id);
      }
    }
    if (filterStoreId && allowedIds && !allowedIds.includes(filterStoreId)) {
      return `Acceso denegado: tu cuenta no tiene permisos sobre la sucursal #${filterStoreId}.`;
    }

    let query = supabaseAdmin
      .from('dt_kore_sim_sessions')
      .select('id, store_id, started_at, ended_at, duration_sec, lang, subtotal_cents, tax_cents, total_cents, tax_rate_pct, item_count, outcome, session_kind, order_json, avg_latency_ms, barge_in_count, model, analyzed_at, created_by_name, created_at')
      .order('created_at', { ascending: false })
      .limit(limit);

    if (filterStoreId) query = query.eq('store_id', filterStoreId);
    else if (allowedIds) query = query.in('store_id', allowedIds);

    const rawOutcome = String(args?.outcome || '').trim().toLowerCase();
    if (['confirmed', 'cancelled', 'abandoned'].includes(rawOutcome)) {
      query = query.eq('outcome', rawOutcome);
    }

    let learnQuery = supabaseAdmin
      .from('dt_kore_learning_items')
      .select('id, store_id, item_kind, status, applies_to_channels, synced_kb_id, source_phone_call_id, question_or_trigger, proposed_rule_es')
      .order('created_at', { ascending: false })
      .limit(40);
    if (filterStoreId) learnQuery = learnQuery.or(`store_id.is.null,store_id.eq.${filterStoreId}`);
    else if (allowedIds) learnQuery = learnQuery.or(`store_id.is.null,store_id.in.(${allowedIds.join(',')})`);

    const [{ data: rows, error }, { data: learnRows }] = await Promise.all([query, learnQuery]);
    if (error) return `Error consultando dt_kore_sim_sessions: ${error.message}`;

    const fmtUsd = (cents: unknown) => {
      const c = Number.isFinite(Number(cents)) ? Math.round(Number(cents)) : 0;
      return `$${(c / 100).toFixed(2)}`;
    };

    const list = rows || [];
    const lItems = learnRows || [];
    const pendingDoubts = lItems.filter((x: any) => x.status === 'needs_owner_input');
    const activeRules = lItems.filter((x: any) => (x.status === 'approved' || x.status === 'auto_applied') && x.item_kind !== 'latency_insight');
    const syncedToPhone = activeRules.filter((x: any) => Boolean(x.synced_kb_id) && x.applies_to_channels !== 'drive_thru_only');
    const confirmedCount = list.filter((r: any) => r.outcome === 'confirmed').length;
    const cancelledCount = list.filter((r: any) => r.outcome === 'cancelled').length;
    const abandonedCount = list.filter((r: any) => r.outcome === 'abandoned').length;
    const analyzedCount = list.filter((r: any) => Boolean(r.analyzed_at)).length;
    const cashierCount = list.filter((r: any) => Boolean(r.order_json?.cashierIntervention?.triggered)).length;

    let out = `🎙️ **Simulador Kore Drive-Thru + Aprendizaje Continuo Bidireccional en Tiempo Real (/drive-thru ↔ /admin/llamadas)**\n`;
    out += `• **Sucursales con Drive-Thru (${dtStores.length})**: ${dtStores.map((s: any) => `#${s.id} ${storeMap.get(Number(s.id))}`).join(', ')}\n`;
    out += `• **Simulaciones mostradas**: ${list.length} (Confirmadas: ${confirmedCount} | Canceladas: ${cancelledCount} | Abandonadas: ${abandonedCount} | Intervención Cajera A1: **${cashierCount}** | Analizadas: **${analyzedCount}/${list.length}**)\n`;
    out += `• **Aprendizaje Continuo (\`after()\` post-sesión inmediato + cron 29 5,8,11 * * * UTC)**: Reglas activas = **${activeRules.length}** | Sincronizadas con Llamadas (\`phone_knowledge_base\`) = **${syncedToPhone.length}** | Dudas pendientes = **${pendingDoubts.length}**\n`;
    out += `• **Modo**: 100% Simulación (Gemini Live \`gemini-4-live\`, voz \`Kore\`; no se envía a Toast POS)\n\n`;

    if (pendingDoubts.length > 0) {
      out += `### ❓ Dudas Pendientes de Definir Criterio (${pendingDoubts.length}):\n`;
      for (const d of pendingDoubts.slice(0, 5)) {
        out += `- ${d.question_or_trigger}\n`;
      }
      out += `\n`;
    }

    if (list.length === 0) {
      out += `No hay simulaciones registradas${filterStoreId ? ` para #${filterStoreId} ${storeMap.get(filterStoreId) || ''}` : ''}.\n`;
      return out;
    }

    for (const r of list) {
      const stLabel = `#${r.store_id} ${storeMap.get(Number(r.store_id)) || ''}`.trim();
      const when = r.created_at
        ? new Date(r.created_at).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
        : '-';
      const kindBadge = r.session_kind === 'driver_pickup' ? '🚗 Repartidor' : '🌮 Cliente';
      const latLabel = r.avg_latency_ms ? ` | Latencia ${r.avg_latency_ms}ms` : '';
      out += `- **${stLabel}** | ${when} | ${kindBadge} | \`${r.outcome}\` | ${r.lang?.toUpperCase() || 'ES'} | ${r.duration_sec || 0}s | ${r.item_count || 0} pzas${latLabel} | Subtotal ${fmtUsd(r.subtotal_cents)} + Tax est. ${fmtUsd(r.tax_cents)} = **${fmtUsd(r.total_cents)}** | Por: ${r.created_by_name || '-'}\n`;
    }
    return out;
  } catch (e: any) {
    return `Error consultando simulaciones Kore Drive-Thru: ${e.message}`;
  }
}

async function queryStoreTransfersTool(args: any): Promise<string> {
  try {
    const supabase = supabaseAdmin
    const todayStr = getBusinessDateLA()
    const startDate = String(args?.start_date || addDaysIso(todayStr, -30)).trim()
    const endDate = String(args?.end_date || todayStr).trim()
    const statusFilter = String(args?.status || 'all').trim().toLowerCase()
    const storeFilterRaw = String(args?.store_name || '').trim().toLowerCase()

    const { data: storesData } = await supabase
      .from('stores')
      .select('id, name')
      .order('id', { ascending: true })
    const storeMap = new Map<number, string>()
    let filterStoreId: number | null = null
    for (const st of storesData || []) {
      const id = Number(st.id)
      const name = String(st.name || `#${id}`)
      storeMap.set(id, name)
      if (storeFilterRaw && !filterStoreId) {
        if (String(id) === storeFilterRaw || name.toLowerCase().includes(storeFilterRaw)) {
          filterStoreId = id
        }
      }
    }

    let q = supabase
      .from('inventory_store_transfers')
      .select(
        'id, transfer_group_id, folio_code, transfer_date, from_store_id, to_store_id, inventory_item_id, quantity, unit_cost_usd, reason, carrier_name, status, notes, created_by_name, confirmed_by_name, item:inventory_items!inventory_store_transfers_inventory_item_id_fkey(name, sku)'
      )
      .gte('transfer_date', startDate)
      .lte('transfer_date', endDate)
      .order('transfer_date', { ascending: false })
      .order('id', { ascending: false })
      .limit(200)

    if (filterStoreId) {
      q = q.or(`from_store_id.eq.${filterStoreId},to_store_id.eq.${filterStoreId}`)
    }
    if (statusFilter === 'pending' || statusFilter === 'confirmed' || statusFilter === 'rejected') {
      q = q.eq('status', statusFilter)
    }

    const { data: rows, error } = await q
    if (error) return `Error consultando traslados entre sucursales: ${error.message}`

    const list = rows || []
    if (list.length === 0) {
      return `⇄ **Traslados de Mercancía (${startDate} a ${endDate})**: No hay traslados registrados${filterStoreId ? ` para #${filterStoreId} ${storeMap.get(filterStoreId) || ''}` : ''}${statusFilter !== 'all' ? ` con estado ${statusFilter}` : ''}.`
    }

    let pendingCount = 0
    let confirmedUsd = 0
    const pairUsd = new Map<string, number>()
    const groupLines = new Map<string, any[]>()

    for (const r of list) {
      const gid = String(r.transfer_group_id || r.id)
      const arr = groupLines.get(gid) || []
      arr.push(r)
      groupLines.set(gid, arr)
      const lineUsd = Number(r.quantity || 0) * Number(r.unit_cost_usd || 0)
      if (r.status === 'pending') pendingCount += 1
      if (r.status === 'confirmed') {
        confirmedUsd += lineUsd
        const pk = `#${r.from_store_id} ${storeMap.get(Number(r.from_store_id)) || ''} → #${r.to_store_id} ${storeMap.get(Number(r.to_store_id)) || ''}`
        pairUsd.set(pk, (pairUsd.get(pk) || 0) + lineUsd)
      }
    }

    let out = `⇄ **Traslados de Mercancía entre Sucursales (${startDate} a ${endDate}) — /inventory/transfers**\n`
    out += `• **Vales**: ${groupLines.size} | **Líneas**: ${list.length} | **Pendientes**: ${pendingCount} | **Valor Confirmado (USD Tienda)**: $${confirmedUsd.toFixed(2)}\n`

    if (pairUsd.size > 0) {
      out += `\n### 💰 Balance Confirmado por Ruta (Origen → Destino):\n`
      for (const [route, usd] of Array.from(pairUsd.entries()).sort((a, b) => b[1] - a[1]).slice(0, 10)) {
        out += `- ${route}: **$${usd.toFixed(2)} USD**\n`
      }
    }

    out += `\n### 📋 Vales Recientes:\n`
    for (const [, vRows] of Array.from(groupLines.entries()).slice(0, 15)) {
      const f = vRows[0]
      const fromName = `#${f.from_store_id} ${storeMap.get(Number(f.from_store_id)) || ''}`.trim()
      const toName = `#${f.to_store_id} ${storeMap.get(Number(f.to_store_id)) || ''}`.trim()
      const vTotal = vRows.reduce((s: number, r: any) => s + Number(r.quantity || 0) * Number(r.unit_cost_usd || 0), 0)
      const itemsSummary = vRows
        .map((r: any) => {
          const itObj = Array.isArray(r.item) ? r.item[0] : r.item
          return `${r.quantity}× ${itObj?.name || r.inventory_item_id}`
        })
        .join(', ')
      out += `- **${f.folio_code || f.id.slice(0, 8)}** (${f.transfer_date}) | ${fromName} → ${toName} | **${f.status.toUpperCase()}** | $${vTotal.toFixed(2)} | ${itemsSummary}${f.carrier_name ? ` | Chofer: ${f.carrier_name}` : ''}\n`
    }
    return out
  } catch (e: any) {
    return `Error consultando traslados de mercancía: ${e.message}`
  }
}

async function queryConnectedDevicesTool(args: any, viewerUser?: any): Promise<string> {
  if (viewerUser?.role !== 'admin') {
    return 'Acceso denegado: Solo los administradores autorizados de Tacos Gavilan tienen permiso para consultar el Registro de Dispositivos Conectados y la bitácora de accesos.'
  }

  try {
    const parseBoundedInt = (raw: unknown, fallback: number, min: number, max: number): number => {
      if (raw === null || raw === undefined || typeof raw === 'boolean') return fallback
      if (typeof raw === 'string' && raw.trim() === '') return fallback
      const n = Number(raw)
      if (!Number.isFinite(n)) return fallback
      return Math.max(min, Math.min(max, Math.round(n)))
    }
    const days = parseBoundedInt(args?.days, 30, 1, 90)
    const limit = parseBoundedInt(args?.limit, 15, 1, 25)
    const onlyOnline = Boolean(args?.only_online)

    const rawStore = typeof args?.store_code === 'string' ? args.store_code.trim() : ''
    const storeCode = rawStore
      ? rawStore.toUpperCase() === 'UNASSIGNED'
        ? 'UNASSIGNED'
        : normalizeRemoteStoreCode(rawStore) ||
          rawStore.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32)
      : null

    const rawSearch = typeof args?.user_search === 'string' ? args.user_search : ''
    const userSearch = rawSearch
      .replace(/[,()*%\\'"]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)

    const nowMs = Date.now()
    const todayBDate = getBusinessDateLA()
    const cutoffBDate = addDaysIso(todayBDate, -(days - 1))
    const onlineCutoffIso = new Date(nowMs - DEVICE_ONLINE_WINDOW_MS).toISOString()

    const fmtPT = (iso: string | null | undefined): string => {
      if (!iso) return 'N/A'
      const ms = Date.parse(iso)
      if (!Number.isFinite(ms)) return 'N/A'
      return new Intl.DateTimeFormat('es-US', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      }).format(new Date(ms))
    }

    const cleanStore = (name: string | null | undefined, code: string | null | undefined): string => {
      const candidate = (name || code || '').trim()
      if (!candidate || candidate.toUpperCase() === 'UNASSIGNED') return 'Sin Sucursal'
      return formatStoreDisplayName(candidate) || candidate
    }

    // 1. Aggregated summary via SQL RPC (no bulk streaming into Node RAM)
    const { data: summaryRaw, error: rpcErr } = await supabaseAdmin.rpc('get_device_telemetry_summary', {
      p_days: days,
      p_online_minutes: 10,
    })
    if (rpcErr) return `Error consultando resumen de dispositivos: ${rpcErr.message}`
    const summary = (summaryRaw || {}) as Record<string, any>

    // 2. Bounded explicit-column query on system_devices (LIMIT <= 25, ZERO SELECT *)
    let devQuery = supabaseAdmin
      .from('system_devices')
      .select(
        'id, device_uid, custom_label, trust_status, is_blocked, force_logout_after, device_category, surface_type, app_mode, device_brand, device_model, os_name, os_version, browser_name, browser_version, screen_resolution, last_ip, geo_city, geo_region, last_user_email, last_user_name, last_user_role, last_store_code, last_store_name, last_path, last_seen_at, last_login_at, total_sessions, total_logins'
      )
      .order('last_seen_at', { ascending: false })
      .limit(limit)

    if (onlyOnline) devQuery = devQuery.gte('last_seen_at', onlineCutoffIso)
    if (storeCode === 'UNASSIGNED') devQuery = devQuery.is('last_store_code', null)
    else if (storeCode) devQuery = devQuery.eq('last_store_code', storeCode)
    if (userSearch) {
      devQuery = devQuery.or(
        `last_user_name.ilike.%${userSearch}%,last_user_email.ilike.%${userSearch}%,custom_label.ilike.%${userSearch}%`
      )
    }

    const { data: devicesRows, error: devErr } = await devQuery
    if (devErr) return `Error consultando listado de dispositivos: ${devErr.message}`
    const devices = devicesRows || []

    // 3. Bounded explicit-column query on recent device_access_logs (LIMIT <= 15, ZERO SELECT *)
    let logQuery = supabaseAdmin
      .from('device_access_logs')
      .select(
        'id, event_type, connected_at, last_active_at, business_date, shift_period, user_email, user_name, user_role, store_code, store_name, surface_type, entry_path, last_path, pages_visited, ip_address, geo_city, geo_region, device_brand, device_model, os_name, browser_name'
      )
      .gte('business_date', cutoffBDate)
      .order('connected_at', { ascending: false })
      .limit(Math.min(limit, 15))

    if (onlyOnline) logQuery = logQuery.gte('last_active_at', onlineCutoffIso)
    if (storeCode === 'UNASSIGNED') logQuery = logQuery.is('store_code', null)
    else if (storeCode) logQuery = logQuery.eq('store_code', storeCode)
    if (userSearch) {
      logQuery = logQuery.or(`user_name.ilike.%${userSearch}%,user_email.ilike.%${userSearch}%`)
    }

    const { data: logsRows, error: logErr } = await logQuery
    if (logErr) return `Error consultando bitácora de accesos: ${logErr.message}`
    const logs = logsRows || []

    let out = `💻 **Registro Global de Dispositivos Conectados — Tacos Gavilan (Últimos ${days} días, Día Laboral PT: ${summary.business_date || todayBDate})**\n`
    out += `• **En Línea Ahora (≤10 min)**: ${summary.online_now ?? 0} | **Activos Hoy**: ${summary.active_today ?? 0} | **Total Registrados**: ${summary.total_devices ?? 0}\n`
    out += `• **Sesiones (${days}d)**: ${summary.sessions_period ?? 0} (Hoy: ${summary.sessions_today ?? 0}) | **Inicios de Sesión (${days}d)**: ${summary.logins_period ?? 0} (Hoy: ${summary.logins_today ?? 0}) | **Usuarios Únicos**: ${summary.unique_users_period ?? 0} (Hoy: ${summary.unique_users_today ?? 0})\n`
    out += `• **Confianza y Seguridad**: Confiables ${summary.trusted_devices ?? 0} · Sin verificar ${summary.unverified_devices ?? 0} · Marcados ${summary.flagged_devices ?? 0} · Bloqueados ${summary.blocked_devices ?? 0}\n`

    const activeFilters = [
      onlyOnline ? 'solo en línea' : null,
      storeCode ? `sucursal=${storeCode}` : null,
      userSearch ? `usuario="${userSearch}"` : null,
    ].filter(Boolean)
    if (activeFilters.length > 0) {
      out += `• **Filtros aplicados**: ${activeFilters.join(' | ')}\n`
    }

    if (Array.isArray(summary.by_category) && summary.by_category.length > 0) {
      const catText = summary.by_category.map((x: any) => `${x.key}: ${x.count}`).join(', ')
      out += `• **Por Categoría**: ${catText}\n`
    }
    if (Array.isArray(summary.by_surface) && summary.by_surface.length > 0) {
      const surfText = summary.by_surface.map((x: any) => `${x.key}: ${x.count}`).join(', ')
      out += `• **Por Superficie**: ${surfText}\n`
    }

    out += `\n### 🖥️ Dispositivos Detectados (${devices.length})\n`
    if (devices.length === 0) {
      out += `No se encontraron dispositivos con los filtros solicitados.\n`
    } else {
      out += `| Dispositivo | Estado | Confianza | Bloqueo / Revocación | Usuario | Sucursal / Ruta | Sistema | IP / Ubicación | Última Actividad (PT) | Sesiones / Logins |\n`
      out += `|---|---|---|---|---|---|---|---|---|---|\n`
      for (const d of devices) {
        const title = formatDeviceDisplayTitle(d)
        const online = isTrackedDeviceOnline(d.last_seen_at, nowMs) ? '🟢 En línea' : '⚪ Desconectado'
        const securityParts: string[] = []
        if (d.is_blocked) securityParts.push('🚫 Bloqueado')
        else if (d.force_logout_after && (!d.last_login_at || Date.parse(d.last_login_at) < Date.parse(d.force_logout_after))) {
          securityParts.push(`🔒 Revocación pendiente (${fmtPT(d.force_logout_after)})`)
        }
        const securityTxt = securityParts.length > 0 ? securityParts.join(' · ') : 'Sin restricciones'
        const userTxt = d.last_user_name || d.last_user_email || 'Sin usuario'
        const roleTxt = d.last_user_role ? ` (${d.last_user_role})` : ''
        const storeTxt = cleanStore(d.last_store_name, d.last_store_code)
        const sysTxt = [d.os_name, d.os_version].filter(Boolean).join(' ') + (d.browser_name ? ` · ${d.browser_name}` : '')
        const geoTxt = [d.last_ip || 'N/A', [d.geo_city, d.geo_region].filter(Boolean).join(', ')].filter(Boolean).join(' · ')
        out += `| ${title} (${d.device_category}) | ${online} | ${d.trust_status} | ${securityTxt} | ${userTxt}${roleTxt} | ${storeTxt} (${d.last_path || '/'}) | ${sysTxt || 'N/A'} | ${geoTxt} | ${fmtPT(d.last_seen_at)} | ${d.total_sessions ?? 0} / ${d.total_logins ?? 0} |\n`
      }
    }

    out += `\n### 📋 Bitácora Reciente de Accesos (${logs.length})\n`
    if (logs.length === 0) {
      out += `Sin registros de acceso en los últimos ${days} días con los filtros aplicados.\n`
    } else {
      out += `| Fecha y Hora (PT) | Día / Turno | Evento | Duración | Usuario | Dispositivo | Sucursal / Rutas | IP / Ciudad |\n`
      out += `|---|---|---|---|---|---|---|---|\n`
      for (const l of logs) {
        const dur = formatSessionDuration(computeSessionDurationSeconds(l.connected_at, l.last_active_at))
        const devLabel = formatDeviceDisplayTitle(l)
        const userTxt = l.user_name || l.user_email || 'Invitado'
        const storeTxt = cleanStore(l.store_name, l.store_code)
        const pathTxt = l.entry_path && l.last_path && l.entry_path !== l.last_path
          ? `${l.entry_path} → ${l.last_path} (${l.pages_visited ?? 1}p)`
          : `${l.last_path || l.entry_path || '/'} (${l.pages_visited ?? 1}p)`
        const locTxt = [l.ip_address || 'N/A', [l.geo_city, l.geo_region].filter(Boolean).join(', ')].filter(Boolean).join(' · ')
        out += `| ${fmtPT(l.connected_at)} | ${l.business_date} ${l.shift_period} | ${l.event_type} | ${dur} | ${userTxt} | ${devLabel} | ${storeTxt} · ${pathTxt} | ${locTxt} |\n`
      }
    }

    return out
  } catch (e: any) {
    return `Error consultando dispositivos conectados: ${e.message}`
  }
}

