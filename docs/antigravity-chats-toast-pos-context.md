<!--
@module docs/antigravity-chats-toast-pos-context
@description Dossier histórico maestro consolidado a partir de TODOS los chats de Antigravity (activos, Bóveda Local y respaldo histórico OneDrive) y documentos del repositorio para contextualizar integralmente el reemplazo de Toast POS por Gavilan POS en las 15 sucursales de Tacos Gavilan.
@businessRules
- 100% READ-ONLY durante la minería histórica; cero secretos, llaves API, contraseñas, PINs, EIN, cuentas bancarias ni datos personales (PII) de clientes o empleados.
- Marca oficial estricta: Tacos Gavilan (moneda exclusiva USD; nombres oficiales con entrecalles para clientes en LA #5/#6/#7; sin pasteles de cumpleaños, únicamente Flan y Cheesecake individuales).
- Día laboral oficial (`America/Los_Angeles`): 06:00 AM a 05:59 AM del día siguiente; turno PM inicia a las 5:00 PM.
- Proyectos externos a Tacos Gavilan detectados en el historial de chats (Spicy Candy POS, MotoCruz, SIGA) fueron estrictamente excluidos para evitar contaminación de contexto.
@dataFlow
- `C:\Users\pedro\.gemini\antigravity\brain\*` (110 chats activos) + `C:\Users\pedro\Antigravity_Boveda_Local\INDICE_BOVEDA.json` (695 subagentes + 238 temporales) + `OneDrive\RESPALDO_VIVO_LAPTOP\Antigravity_FullState\brain` (307 chats padre adicionales) + `docs/` (56 documentos) -> `docs/antigravity-chats-toast-pos-context.md`.
@notes
- Compilado el 2026-12-03 (PT) por el agente `chat-historian` bajo el mandato explícito de Carlos: "Revisa todos los chats DE ANTIGRAVITY para tu mayor contexto de TODO."
- Cada hecho crítico cita procedencia exacta (ID de chat, fecha y/o archivo `docs/`).
-->

# Dossier Histórico Maestro de Chats Antigravity — Contexto Total para Reemplazar y Superar a Toast POS (Tacos Gavilan)

**Empresa:** Tacos Gavilan (15 sucursales activas en California, EE. UU. + La Bodega Central)  
**Moneda Exclusiva:** Dólares estadounidenses (`USD` / `$`)  
**Zona Horaria y Día Laboral (*Business Day*):** `America/Los_Angeles` — `06:00 AM` a `05:59 AM` del día siguiente (`closeoutHour: 6`); turno PM inicia a las `5:00 PM`.  
**Fecha de Compilación:** `2026-12-03` (hora del Pacífico)  
**Propósito:** Proveer al equipo de ingeniería y arquitectura de **Gavilan POS** el mapa completo de todas las decisiones de negocio, negociaciones, dolores de producción con Toast POS, reglas fiscales/legales, integraciones críticas, infraestructura física y restricciones del ecosistema extraídos de todo el historial de conversaciones de Antigravity.

---

## 0. Alcance Exacto de la Minería Histórica y Mapa de Fuentes

Para garantizar contexto exhaustivo sin huecos ciegos, se indexaron y analizaron sistemáticamente **cuatro repositorios completos** de historial y documentación (*100% solo lectura*):

| Repositorio Auditado | Volumen Indexado | Hallazgos y Cobertura |
| :--- | :---: | :--- |
| **1. Chats Activos de Antigravity** (`C:\Users\pedro\.gemini\antigravity\brain\*`) | **`110`** directorios (`106` con `transcript.jsonl`, `56` con artefactos `.md`) | Historial completo operativo de 2026 (junio–diciembre 2026): Toast, Gavilan POS, KDS, Drive-Thru, Kore IA, 3PD, App Móvil, Contabilidad, Inventario, RONOS, Redes y Hardware. |
| **2. Bóveda Local de Antigravity** (`C:\Users\pedro\Antigravity_Boveda_Local\INDICE_BOVEDA.json`) | **`695`** subagentes archivados + **`238`** carpetas temporales (`220` dirs) + **`165`** chats padre exclusivos de Bóveda | Incluye especificaciones de subagentes (`preparador_human_ux_spec.md`, `phone_agent_audit.md`) y trazabilidad de sesiones movidas por el tope local de 20 GB (`README_BOVEDA.md`). |
| **3. Respaldo Histórico OneDrive** (`OneDrive\RESPALDO_VIVO_LAPTOP\Antigravity_FullState\brain`) | **`1,212`** carpetas totales (**`307`** chats padre adicionales fuera de `brain/` activo) | Recuperó contexto histórico temprano de febrero–septiembre 2026, destacando el chat maestro de Food Cost / QuickBooks / Party Trays (`b01f2e0c`, `master_food_cost_context.md`). |
| **4. Documentación del Repositorio** (`c:\Users\pedro\Desktop\teg-modernizado\docs\`) | **`56`** documentos `.md` / `.txt` (de `353` archivos totales en `docs/`) | Auditorías Toast Web/API en vivo, matriz fiscal CDTFA 15 sucursales, investigación Rewards/3PD/App V2, contexto fundacional de Gavilan POS y guías de publicación móvil. |

> **Filtro Estricto de Aislamiento de Proyectos:** Durante el índice se identificaron y **excluyeron deliberadamente** conversaciones de otros proyectos no pertenecientes a Tacos Gavilan — específicamente *Spicy Candy POS* (`55598c30`, `4c16a67e`), *MotoCruz* (`929ccd87`) y *SIGA Excel* (`abdd5f32`) — para garantizar 100% pureza operativa.

### Mapa de los Chats Clave de Tacos Gavilan Citados en Este Dossier

| Chat ID (corto) | Ventana Temporal | Dominio Principal |
| :--- | :--- | :--- |
| `5d8a6225` | `2026-10-14` – `2026-10-20` | **Origen de Gavilan POS**: mandato de independencia de Toast, hardware *Flex 14"*, arquitectura anti-apagones y estudio PMIX de `13.48M` unidades de ergonomía de caja. |
| `2285665a` | `2026-12-03` | **Swarm Gavilan POS vs Toast**: auditoría ToastWeb/API en vivo, despliegue `YF_031B` + `Gavilan Guardian v1.2.1`, blueprint maestro y esta compilación histórica. |
| `c481f7aa` | `2026-10-23` – `2026-11-16` | **Integración 3PD y API Toast**: caso DoorDash `#774836182` (doble menú Norwalk `#12`), bloqueos `403/10010` de Toast API y estrategia de comisiones. |
| `54464954` | `2026-10-08` – `2026-12-03` | **App Móvil (`com.tacosgavilan.mobile`), Rewards (`51,695`) y TDS**: publicación Google Play/Apple, estandarización TDS en DoorDash Drive, bloqueo Loyalty `404`. |
| `22851749` | `2026-10-12` – `2026-12-03` | **Conciliar Delivery y Comisiones `$2.63M/año`**: extensión Chrome, sincronización S2S, contracargos Uber/DoorDash/Grubhub y reglas fiscales AB 147. |
| `fd22dc1f` | `2026-10-06` – `2026-11-30` | **Blindaje Delivery y Fallas Toast**: doble foto con PIN RONOS, cheque zombi Rialto `#353`, orden `FUTURE` LA Central `#304`, caída silenciosa de *Dining Options*. |
| `42703b83` | `2026-11-17` | **Bug Taco Tuesday en Toast**: fallo de separadores `$0.00` con Auto-Apply y limitación de Kioskos Toast. |
| `7e6e4086` | `2026-11-18` | **Rigidez de Party Trays en Toast**: bloqueo `min:2 / max:2 / allowsDuplicates:false` en `Fiesta Meat Choice`. |
| `0eb7cfa1` | `2026-10-01` | **Ceguera de Precios KDS 3PD y Bloqueo Permisos**: extras pagados invisibles en KDS y candado `4.5 Edit Full Menu`. |
| `0ed1a0c3` / `2569b4a7` | `2026-11-26` – `2026-12-03` | **Apagón Black Friday y Cierres Fantasma Uber Eats**: webhook 14 días de DoorDash, *watchdog* Uber Eats Lynwood y 7 festivos perpetuos. |
| `43319138` | `2026-09-23` – `2026-09-30` | **Actualización Grubhub 29 sep**: centinela `grubhub-audit-sentinel.ts` y corrección de `unlinkedRefunds`. |
| `cc2737df` / `f59a6005` | `2026-07-29` – `2026-08-23` | **Auditoría Descuentos y Reembolsos Cruzados**: purga de descuentos fantasma (`963+260`), stacking Lynwood `#940`, reembolso cruzado Bell `$747.78`. |
| `538fc46d` / `ea592e3c` | `2026-06-25` – `2026-12-03` | **Drive-Thru 6 Tiendas, HME EOS\|HD / ZOOM y Kore IA**: cableado `J7` LA Central `#6`, Edge Audio Kit, umbrales SOS y bloqueo `orders:write` en Toast. |
| `2f5c94c5` / `b88e649d` | `2026-11-01` – `2026-12-03` | **Contestadora Telefónica IA (`phone-live-bridge v25`)**: Twilio Business Profile aprobado, CA Penal Code §632, Spectrum vs AT&T, regla de entrecalles LA. |
| `12aa8dd1` | `2026-10-01` – `2026-10-28` | **Order Ready TV / Comedor**: `2,000` WAVs bilingües `Kore`, auditoría fonética, `-99.77%` reducción Realtime y bug FIFO de Kioskos Toast. |
| `3ca1503c` / `d3b88371` / `696cb9e8` / `1183fde9` / `dc8d50e3` | `2026-08` – `2026-12-03` | **Contabilidad, QBO, Cohesion (`166/166`), Caja Fuerte, 8 Holding LLCs y Crear Bills**: mapa GL completo, Bodega + Viele & Sons / Wholesail / ClearNine. |
| `e3075bb9` / `a3924ef4` / `b7821ed8` | `2026-09` – `2026-12-02` | **Preparador (Prep Line) y Tickets Fantasma KDS**: 5 carnes de parrilla, Cocina Trasera, Slauson `#147`, desfase reloj HP ~9s, falla `usage-sync.ts`. |
| `8ca2ff5d` / `44100834` / `377a59e9` / `b01f2e0c` / `63353dd2` / `0881a7ea` | `2026-02` – `2026-12-02` | **Food Cost, Carne Asada `009W`, Orden Diaria Zero-Trust, P&L vs R365, Radar de Precios y Postmortem Supabase `2026-11-24`**. |
| `abc9e2a6` / `36defa37` / `fa0f8539` / `52ae7a77` / `2a67761e` | `2026-03` – `2026-12-02` | **Labor, RONOS, SimplifyHR OS (Cingular HR), Planificador / Descansos AI (`V31`), 7shifts / In-N-Out y Leyes de California**. |
| `0ea3c1ba` / `3ca678ec` / `4e6ab9bd` / `ce4a874a` / `2cc111a6` | `2026-09` – `2026-12-02` | **Hardware y Flota**: compra `40× Tab S10 FE`, `/admin/control-remoto`, `/admin/dispositivos`, TVs `85" Q7F`, redes ISP (GeoLinks/One Ring/Spectrum) y Acceso Sin Llaves / ADT. |

---

## 1. Historia de Toast POS, Contratos, Facturación Real y Catálogo de Fallas en Producción

### 1.1 Mandato Fundacional de Independencia (`5d8a6225`, `2026-10-14..20` & `docs/GAVILAN_POS_CONTEXTO_Y_CHAT_2026-10-15.txt`)
- **Directriz ejecutiva de Carlos (`5d8a6225`, `2026-10-14`):** *"Mi nuevo proyecto es crear Gavilan POS y no depender ya nunca de toast."*
- **Pilares de diseño fijados desde el Día 1:**
  1. **Cocina 100% sin papel (*Paperless Kitchen*):** Cero impresoras térmicas de cocina; pantallas KDS Android con divisores HDMI (*HDMI Splitters*) para replicación visual en parrilla.
  2. **Resiliencia anti-apagones (*Anti-Blackout*):** Terminales POS/KDS respaldadas por batería/UPS LiFePO4 + respaldo celular 5G automático (*5G Failover*) para nunca detener cobros ni EBT.
  3. **Estética limpia nativa SM TEG (*Clean Light Mode*):** Prohibido el diseño oscuro genérico "tipo IA" en cajas y tableros; máxima legibilidad bajo luz intensa de mostrador y ventanilla Drive-Thru.
- **Estudio legal y técnico sobre reutilizar tabletas Toast (`docs/GAVILAN_POS_CONTEXTO_Y_CHAT_2026-10-15.txt`):**
  - Se inspeccionó en vivo la terminal `C-1` de **LA Central (#6)** vía *Toast Device Hub*: **`Toast Flex 14"`** (`Android 12L`, firmware `3.0.55`, familia `TT200–TK300`, SoC *Rockchip RK3399*, sin *Google Mobile Services / GMS* y con gestor de arranque bloqueado / *Locked Bootloader*).
  - Aunque Toast ofrece el programa *Self-Managed Devices (SMD)* (habilita *Developer Options* e instalación de APKs por sucursal completa), **`Toast Guardian`** permanece bloqueado en raíz y las cláusulas del *Toast Merchant Agreement* (`§§2.1, 2.2, 4.1, 4.10`) junto con `17 U.S.C. §1201` (DMCA) prohíben evadir su MDM (*Mobile Device Management* / administración móvil).
  - **Decisión cerrada:** Desplegar **Gavilan POS** sobre hardware Android abierto propio (`YF_031B` / tablets industriales + `Gavilan Guardian` MDM) y **reutilizar al 100%** las impresoras térmicas estándar (`Toast TP200`, `Epson TM-T88`, `Epson TM-L90` vía `TCP :9100`), cajones metálicos `RJ12`, monitores HDMI y cableado Ethernet Cat6.

### 1.2 Perfil Financiero Real, Facturación ToastWeb y Bomba de Renovaciones (`docs/toast-teardown-web-audit.md`, `docs/gavilan-pos-vs-toast-master-blueprint.md`, `2285665a`, `2026-12-03`)
- **Escala de la cadena (15 tiendas):**
  - Ventas Netas 2025: **`$66.39M USD`** -> Proyección anualizada 2026: **`~$71.09M USD`** (`~$77.91M` recaudado bruto, **`3.66M` órdenes/año**; récord de un solo día el `2025-10-31` Halloween con **`13,531` órdenes** y **`$273,617`** en ventas netas).
  - Mezcla real de medios de pago: **~54.5% Tarjetas** (`~$43.2M/año`; `59%` *NFC/Tap*, `40%` chip *EMV*, `91%` Visa/Mastercard, `60–70%` débito regulado Durbin), **~27.2% Efectivo** (`~$21.2M/año`), **~18.2% Plataformas 3PD** (`~$12.92M/año`), y **~3.7% EBT CalFresh RMP** en las 13 sucursales del Condado de Los Ángeles (`~$1.98M/año`).
- **Factura mensual exacta de Toast SaaS (Noviembre 2026, `15/15` tiendas, débito automático ACH):**
  - **`$9,571.50/mes` = `$114,858.00/año`** cubriendo exactamente **`100` dispositivos licenciados**:
    - **`68`** terminales POS (`Toast Flex 14"`)
    - **`22`** pantallas KDS (`Flex 14"` / `Elo 22" V3`)
    - **`6`** Kioskos de autoservicio (`3` en `#6 LA Central` a `$90/mes` + `3` en `#8 Hollywood` a `$100/mes` = **`$6,840/año`**)
    - **`4`** terminales portátiles `Toast Go 2` (`$180/mes` = **`$2,160/año`**)
- **Bomba Contractual — 6 Fechas Escalonadas de Renovación (Account Manager Toast: `Victoria Vecchiarelli`):**
  1. **`#4 Azusa` — `6 de diciembre de 2026`** *(¡URGENTE! Renueva en días y además factura `$25/mes` de `Toast Retail` sin uso)*.
  2. **`#10 La Puente` — `3 de enero de 2027`** *(ventana inmediata de 30 días)*.
  3. **`#1 Rialto` — `18 de abril de 2027`**.
  4. **`#16 Downey` — `29 de septiembre de 2027`**.
  5. **5 tiendas Drive-Thru (`#3 West Covina`, `#6 LA Central`, `#12 Norwalk`, `#14 Lynwood`, `#15 South Gate`) — `15 de noviembre de 2027`**.
  6. **6 tiendas restantes (`#5 LA Broadway`, `#7 Slauson`, `#8 Hollywood`, `#9 Santa Ana`, `#11 Huntington Park`, `#13 Bell`) — `29 de noviembre de 2027`**.
  - **Fugas inmediatas de facturación detectadas (`~$300–$450/mes`):** `Toast Retail` sin usar en Azusa (`$25/mes`), `Email Marketing` duplicado/no usado en Rialto y Downey (`$50/mes × 2`), tarifas desiguales de integración 3PD (`$90` vs `$75` en Huntington Park) y módulos Online/Loyalty/Gift sin descuento homologado en Rialto y Santa Ana.
- **Tasa Efectiva Real de Procesamiento de Tarjetas (`accounting_sales_packets`, 250 días-tienda nov–dic 2026):**
  - Tasa efectiva real promedio: **`1.8212%`** (rango desde **`1.674%`** en `#1 Rialto` hasta **`2.073%`** en `#8 Hollywood`) — significativamente menor al mito de `2.49%` debido al altísimo volumen de débito regulado Durbin (`60–70%`).
  - Migrar a un procesador **True Interchange++** ahorra **`15–30 bps`** (**`$65K–$130K/año`**). Sumado al ahorro SaaS (`$114.9K/año`), el reemplazo genera **`$175K–$295K/año` de ahorro bruto directo** (`$80K–$220K/año` neto tras CAPEX/OPEX), pero **el premio estratégico 10× mayor** es recapturar entre 15% y 25% de los **`$2.63M/año`** fugados en comisiones 3PD (**`+$350K–$650K+/año`**) mediante lealtad nativa, app propia y menú unificado.
- **Toast Capital (Préstamo MCA):** Verificado en **`$0.00`** saldo activo (`financed: false` en GraphQL de ToastWeb el `2026-12-03`). El campo `mcaRepaymentAmount` existía como mapeo heredado en contabilidad (`3ca1503c`), y los `$230.87` observados en deducciones de tarjeta nov–dic correspondieron exclusivamente a cobros de envío `Toast Delivery Services` (`$8.99` / `$10.74`).

### 1.3 Bloqueos Deliberados de la API de Toast (*Walled Garden*) (`c481f7aa`, `54464954`, `docs/toast-teardown-api-audit.md`)
- Tacos Gavilan paga `$25/mes/tienda` (**`$4,500/año`**) por acceso API (`TOAST_MACHINE_CLIENT`), pero Toast solo concede **13 permisos (*scopes*) de solo lectura** (`:read`).
- **Bloqueos duros confirmados en producción:**
  - `POST /orders/v2/prices` (cotización exacta), `POST /orders/v2/orders` (creación de órdenes desde App propia o Voz IA `Kore`), `GET /menus/v3/menus` -> todos bloqueados con **`HTTP 403 / code 10010`** (*You are not permitted to access this resource*).
  - `GET /loyalty/v1/accounts` -> **`HTTP 404`** (restringido exclusivamente a socios empresariales certificados de Toast; mantiene secuestrados a los `51,695` miembros de Rewards).
  - **Sin *webhooks* de *KDS bump*:** Toast no notifica en tiempo real cuándo la cocina marca una orden como lista, obligando a sondeos continuos (*polling*) desde Order Ready TV y Preparador.
  - **Candado contractual de Delivery:** Toast prohíbe operar simultáneamente *Toast Delivery Services (TDS)* y una integración externa de despacho por API.

### 1.4 Catálogo Forense de los 14 Incidentes y Dolores Reales de Toast en Producción

| # | Incidente / Falla Real de Toast POS | Procedencia (Chat / Fecha) | Causa Raíz en Toast y Requisito Obligatorio para Gavilan POS |
| :-: | :--- | :--- | :--- |
| **1** | **Ataques masivos de *spam* y contracargos en Toast Online (2025)** | Basecamp vía `docs/INVESTIGACION_REWARDS_TOAST_DOORDASH_APP_V2.md` (`May–Jul 2025`) | ~20 pedidos fraudulentos/no reclamados por día + ola de *chargebacks* obligaron a abandonar Toast Online y mover tráfico a `order.online`. **Gavilan POS** exige verificación OTP/3DS y bloqueo antifraude en pedidos web/app. |
| **2** | **Tickets de `Toast Delivery Services` invisibles en KDS** | `54464954` & `docs/INVESTIGACION_REWARDS...` (`Jun 2025–Sep 2026`, Broadway, Central, Downey, Rialto) | Órdenes TDS imprimían en caja pero **nunca aparecían en KDS** hasta habilitar manualmente el filtro físico en cada pantalla KDS. **Gavilan POS** debe gobernar filtros KDS de forma centralizada desde la nube, jamás por palomita manual en tienda. |
| **3** | **Bug `Taco Tuesday` con Separadores `$0.00` y Kioskos sin Auto-Apply** | `42703b83` (`2026-11-17`) | Al carecer Toast de agrupación por platos, los 5 ítems ficticios `------- Taco Separator 1..5-------` rompieron el descuento automático `13.1%` (`LEAST_EXPENSIVE`): Toast ignoró `isDiscountable: false`, descontó el separador `$0.00` y congeló el descuento en los tacos reales. Además, los **Kioskos Toast NO soportan Auto-Apply**, obligando a duplicar un `Kiosk Menu (Taco Tuesday)` a `$1.99`. **Gavilan POS** incluye agrupación nativa `Plato 1 / Plato 2` y motor unificado de promociones por horario/canal. |
| **4** | **Rigidez de Party Trays (`Fiesta Meat Choice`)** | `7e6e4086` (`2026-11-18`) | `minSelections: 2, maxSelections: 2, allowsDuplicates: false` impidió pedir 100% Asada o dividir 6 lb en 3 carnes (`2 Asada + 2 Pastor + 2 Pollo`); cajeras debían marcar una segunda carne falsa y escribir `"Todo Asada"`. **Gavilan POS** soporta selección de carnes por libras exactas y duplicados ilimitados. |
| **5** | **KDS oculta precios de extras 3PD + Bloqueo de permisos `4.5`** | `0eb7cfa1` (`2026-10-01`) | Extras pagados (`Jack Cheese`, `Double Meat`) lucían idénticos a condimentos gratis en KDS, causando omisiones y quejas 3PD; además el rol `Owner: All Locations` dejó a Carlos bloqueado en modo solo lectura gris (exigía `4.5 Edit Full Menu`). **Gavilan POS** resalta visualmente los *Paid Add-Ons* en KDS con distintivo de color. |
| **6** | **Apagón de Black Friday en 15 tiendas por apagado manual ToastWeb** | `0ed1a0c3` (`2026-11-26/27`) | Apagar manualmente `ONLINE_ORDERING` + `PARTNER_CHANNEL` en Thanksgiving disparó un **webhook de desactivación indefinida de 14 días en DoorDash**, provocando caída en la apertura del Black Friday pese a los horarios festivos preprogramados. **Gavilan POS** exige calendario maestro de feriados con reapertura automática verificada. |
| **7** | **Ticket Fantasma Slauson `#147` (Desync LAN↔Cloud) + Reloj HP** | `e3075bb9` (`2026-12-02`) | Comanda tocada dos veces en KDS (comprobado en cámara), pero Toast Cloud la dejó eternamente `IN_PROGRESS` por desincronización LAN↔Nube (igual que el desfase de reloj de ~9 s en Huntington Park). **Gavilan POS** usa NTP estricto + confirmación idempotente con cola local reconciliada. |
| **8** | **Cheque Zombi Abierto Rialto `#353` (`$5.99` por 5 días)** | `fd22dc1f` (`2026-11-30`) | Una orden TDS anulada dejó el cargo de `$5.99` (`Delivery Service`) abierto e impagable durante 5 días; ni ToastWeb ni la API permiten cerrar/anular cheques de días anteriores. **Gavilan POS** debe prohibir saldos huérfanos al anular y habilitar cierre administrativo auditado en fechas previas. |
| **9** | **Orden `FUTURE` de Grubhub clavada en fila viva (LA Central `#304`)** | `fd22dc1f` (`2026-11-30`) | Pedido hecho a las `12:32 PM` para las `4:16 PM` guardó `openedDate = 4:16 PM` en el futuro, anclándolo al tope de las pantallas operativas durante horas. **Gavilan POS** separa estrictamente `Órdenes Programadas` (*Scheduled Hold*) con liberación automática por *Prep Time* antes de la hora prometida. |
| **10** | **Venta de `12 lb Meat` sin modificador de carne (Santa Ana `#411`)** | `0ea3c1ba` (`2026-12-02`) | Toast permitió cobrar `12 lb Meat` (`192 oz`) sin seleccionar ninguna proteína (anotada en papel aparte), corrompiendo el Food Cost y consumo de carnes. **Gavilan POS** bloquea envío a cocina/cobro si falta cualquier modificador requerido (`minSelections >= 1`). |
| **11** | **Descuentos Fantasma Duplicados en API (`963 + 260` filas purgadas)** | `cc2737df` (`2026-07-29..08-23`) | Al cambiar un descuento en caja POS, Toast conservaba el descuento anterior sobrescrito dentro de `check.appliedDiscounts` (contaminando 351K registros), mientras sí permitió apilar doble descuento legítimo (`#940 Lynwood`: Empleado + Cash Reward). **Gavilan POS** guarda únicamente los descuentos efectivos finales con bandera `is_active` e historial inmutable separado. |
| **12** | **Caídas silenciosas de *Dining Options*, GUID `TOGO` y Bug FIFO de Kioskos** | `fd22dc1f`, `12aa8dd1`, `e3075bb9` (`2026-10..12`) | LA Central mapeó `Toast Online` a una opción no estándar reportando `$0.00`; el GUID de Drive-Thru de LA Central (`c877cda2-6b07-4317-a6b8-793640565f40`) llegaba etiquetado como `TOGO`; el Kiosko usa `openedDate` (inicio de toque) en vez de `sentDate` (pago), rompiendo el orden FIFO en cocina; y bebidas/postres sin *bump* en KDS de parrilla saturaban la consulta FIFO. **Gavilan POS** estandariza un `enum` global único de canales para las 15 tiendas y ordena FIFO por `fired_to_kds_at`. |
| **13** | **Reembolsos de fecha cruzada, tope de 100 en `ordersBulk` y `usage-sync.ts`** | `f59a6005`, `3ca1503c`, `b7821ed8` (`2026-08..11`) | Un Party Tray de Bell (`$747.78`) reembolsado 11 días después rompió el cuadre hasta implementar `getCrossDateRefunds` (`/orders/v2/payments?refundBusinessDate=`); `ordersBulk` truncaba silenciosamente a 100 órdenes (Slauson tuvo 414); cheques `OPEN/VOIDED` inflaban tarjetas; y caídas de Toast corrompían `pmix_data` en `usage-sync.ts`. |
| **14** | **Inflación de catálogo (5×) y fricción masiva en caja (`13.48M` unidades)** | `5d8a6225/propuesta_pantalla_caja_gavilan_pos.md` (`2026-10-16`) | El análisis PMIX real de 1 año reveló que por las carencias de Toast las cajeras desperdician cientos de miles de toques: **`490,084×/año`** tocando separadores falsos, **`42,476×/año`** tecleando `"To Go"`/`"Aqui"`, **`40,906×/año`** marcando `$0 Empleado`/`Policia`, **`21,383×/año`** tecleando códigos de hielo, **`11,494×/año`** tecleando números de auto, **`6,802×/año`** usando `Open Item` (`85%` en Drive-Thru), **`2,482×/año`** tecleando `"Borrar"` y **`600×/año`** marcando `$0.01 Test Item`. |

---

## 2. Plataformas 3PD, Pedidos Propios, App Móvil, Rewards (`51,695`) y Gift Cards

### 2.1 La Batalla de `$2.63M/año` en Comisiones 3PD (`docs/INVESTIGACION_REWARDS_TOAST_DOORDASH_APP_V2.md`, `22851749`, `2026-12-03`)
Radiografía real de 30 días en producción (`delivery_platform_orders`):

| Canal / Plataforma | Órdenes (30d) | Subtotal Ventas | Comisiones / Fees | Tasa Efectiva |
| :--- | :---: | :---: | :---: | :---: |
| **Uber Eats Delivery** | `17,749` | `$497,226.93` | `-$103,681.35` | **`20.85%`** |
| **DoorDash Delivery** | `17,653` | `$460,867.55` | `-$109,325.08` – `-$109.8K` | **`23.83%`** |
| **Grubhub** | `1,202` | `$36,629.34` | `-$8,523.41` | **`23.27%`** |
| **DoorDash Takeout / `order.online`** | `2,037` | `$75,300+` | *(solo procesamiento)* | **`4.63%`** |
| **Uber Eats Pickup** | `732` | `$22,000+` | *(comisión reducida)* | **`6.61%`** |
| **Fuga Total 3PD Marketplace** | **`36,604+`** | **`~$994.7K/mes`** | **`~$219,000+/mes`** | **`>$2.63M/año`** |

### 2.2 Canal Propio (`order.online` vs Toast Online), Web y Política de Doble Menú
- **DoorDash Storefront (`order.online`, `business_id: 137616`):** Produce **`$12,514.68/semana`** (`311` órdenes, ticket promedio **`$40.24`**, **`91%` Pickup / `9%` Delivery**), con `0%` comisión de marketplace, pero **`0.0%` de integración con Toast Loyalty**.
- **Web Pública (`tacosgavilan.com`):** Migrada desde WP Engine a Vercel (`0c4103af`, `52e55ef7`), registrando `$108,702` en `2,430` órdenes directas rastreadas en `/nueva-web`.
- **Política Inquebrantable de Doble Menú (`c481f7aa`, Caso DoorDash `#774836182`, oct–nov 2026; directriz ejecutiva `12 mar 2026`):**
  - **`In Store Menu` (`Taco $2.29`):** Mostrador, Drive-Thru, Kioskos, Toast Online y `order.online` (`STOREFRONT_Toast Storefront Menu-allday`, `0%` sobreprecio). Se resolvió el desajuste de precios en `#12 Norwalk` (`Store ID 1327857`).
  - **`3rd Party Menu` (`Taco $2.69`, `+17.5% / +18%`):** Exclusivamente para Marketplaces (`DoorDash`, `Uber Eats`, `Grubhub`) para absorber comisiones del `21%–24%`.
  - **Ventaja Gavilan POS:** Un solo catálogo maestro con **Listas de Precio por Canal (*Channel Price Books*)** elimina los **10 menús duplicados** que Toast obliga a mantener manualmente (`docs/toast-teardown-web-audit.md`).
- **Homologación de Toast Delivery Services (`TDS`, `2026-12-03`, `54464954` & `INVESTIGACION_REWARDS...`):**
  - Estandarizado `15/15` sucursales estrictamente a **`DoorDash Drive` ÚNICAMENTE** (se migraron 10 tiendas que tenían activado `Uber Direct` sin autorización y se habilitaron 4 tiendas faltantes).
  - Reglas activas: mínimo de orden **`$15.00`** (`REJECT`), tarifa al cliente **`$5.99`** + **`$1.75` después de 6 millas** (acuerdo `Victoria Vecchiarelli` 6 oct 2026; Toast cobra `$6.99–$8.99` y TEG absorbe `$1–$3`; se corrigió el cobro duplicado `$1.75 @ 0 mi` en `#7 Slauson`).

### 2.3 Integraciones Operativas 3PD: Grubhub, Uber Watchdog, Blindaje y Conciliación
- **Actualización Grubhub (`43319138`, `23–30 sep 2026`):** Contacto `Maryann Cafagna` desplegó inyección de ítems/modificadores/promos en Toast el `29 sep 2026`. Se construyó `lib/grubhub-audit-sentinel.ts`, detectando antes del arranque un bug de `unlinkedRefunds` omitidos y certificando `$0.00` de deriva financiera.
- **Cierres Fantasma en Uber Eats y 7 Feriados Perpetuos (`2569b4a7`, `0ed1a0c3`, `2026-11..12`):** `#14 Lynwood` sufrió cierres recurrentes de 2 días ("Cerrado todo el día") en Uber Eats (`24 oct–3 dic`); soporte de Uber culpó a Toast sin pruebas y la auditoría forense demostró inocencia de Toast. Solución implementada: cron `ubereats-holiday-watchdog` + sincronización perpetua de los **7 feriados oficiales** en DoorDash, Uber Eats, Grubhub, Google Business Profile y Apple Business Connect.
- **Blindaje Delivery (`fd22dc1f`, oct–nov 2026):** Protocolo de **doble evidencia fotográfica** (comida abierta verificada + bolsa sellada con número de orden y PIN RONOS del empleado) piloteado en `#7 Slauson` y `#6 LA Central` para combatir robos de repartidores y contracargos injustos (ej. contracargo Uber de `$240.99` + `$55.43` de comisión auto-rechazado como `ORDER_TAG_DISPUTE_DENIED`; trazabilidad completa del caso `650DD`).
- **Conciliar Delivery (`22851749`, oct–dic 2026):** Al negar las 3 plataformas acceso API oficial para una cadena de 15 tiendas, se desarrolló la extensión corporativa de Chrome (`TacosGavilan_Sync_PC` sobre la cuenta AP) + sincronización servidor-a-servidor (*S2S*: Grubhub con auto-refresh, DoorDash con `Set-Cookie`, Uber con alerta de expiración cada 11–14 días). **Implicación para Gavilan POS:** El reemplazo de Toast requiere conectar un agregador oficial (*Deliverect / Otter / Checkmate* o webhooks directos certificados de DoorDash/Uber/Grubhub) para mantener inyección 3PD en KDS y conciliación automática.

### 2.4 App Móvil Propia (`com.tacosgavilan.mobile`), Rewards (`51,695` Miembros) y Gift Cards
- **App Móvil (`54464954`, `docs/GUIA_PUBLICACION_APP_STORE_GOOGLE_PLAY_V2.md`):**
  - Construida en **Expo SDK 58** (`v2.1.0`, `EAS @roquepv/tacos-gavilan-app`, `vc6` en revisión Google Play con `targetSdkVersion 36`; Apple `Enrollment ID: 2QFMAMHT59`).
  - Autenticación por correo OTP en vivo + WebView cosmético único sobre `order.online` (`storefront-item-focus.ts`).
  - Estado de APIs DoorDash: **`POST /drive/v2/quotes` (DoorDash Drive) activo con `HTTP 200`**, mientras el endpoint `order_session` de DoorDash Storefront continúa en `HTTP 403` pendiente de escalación con `Maddie Olson`.
- **Toast Rewards y CRM (`INVESTIGACION_REWARDS...`, `docs/toast-teardown-web-audit.md`):**
  - **`51,695` miembros activos** compartidos en las 15 sucursales bajo `Restaurant Set ID: 100000005949008214` (base CRM total: **`59,986` clientes**, de los cuales **`22,942`** llevan 30+ días inactivos — mina de oro para campañas push/SMS).
  - Mecánica exacta: **`1 punto por $1 USD`**, **`50 puntos = $3.00 USD`** (`6% cashback` / `$0.06` por punto), **`+25 puntos`** de bono de registro, **`2×` puntos** en Toast Online Takeout.
  - Rendimiento comprobado: **`2,005` canjes / `$9,283.04/mes` (`~$111K/año`)**, **`33% vs 17%`** retención a 30 días (**`16.1×` ROI**). En `#8 Hollywood`, el **Kiosko logra `59%–63%` de captura de Rewards** frente a solo **`0%–4%`** en cajas atendidas por cajeros — prueba definitiva de que **Gavilan POS debe solicitar el teléfono de Rewards en el CFD (*Customer Facing Display* / pantalla al cliente) en cada cobro**.
  - **Puente Fase 1 y Migración Obligatoria:** Los endpoints web públicos de Toast (`rewardsSignup`, `rewardsLookup`, `findcard`) responden `HTTP 200` sin Cloudflare para integrar consulta/registro en App `v2.2.0` mientras sigue Toast. Sin embargo, **antes de apagar Toast POS**, es obligatorio exportar e importar el 100% de los `51,695` saldos de puntos y el pasivo vivo de **Gift Cards (`GL 20500 Deferred Sales`)** hacia `gavilan_pos_loyalty_accounts` y `gavilan_pos_gift_cards` sin perder un solo centavo de los clientes.

---

## 3. Drive-Thru (6 Tiendas), Voz IA `Kore`, HME ZOOM Nitro y Order Ready TV

### 3.1 Operación Real del Drive-Thru y Arquitectura 2-KDS (`ea592e3c`, `538fc46d`, `docs/toast-teardown-api-audit.md`)
- **6 Sucursales Drive-Thru Activas** (auto-detectadas vía `autoDetectDTStores()`):
  - **`#3 West Covina`**, **`#6 LA Central`**, **`#10 La Puente`**, **`#12 Norwalk`**, **`#14 Lynwood`** *(piloto)* y **`#15 South Gate`**.
- **Umbrales Oficiales de Velocidad de Servicio (*SOS / Speed of Service*, `ea592e3c`, `2026-06-25`):**
  - **Verde (Óptimo):** `<= 210 segundos` (`3:30 min`)
  - **Amarillo (Alerta):** `211 – 300 segundos` (`3:31 – 5:00 min`)
  - **Rojo (Crítico):** `> 300 segundos` (`> 5:00 min`)
- **Flujo Real 2-KDS verificado en producción (`docs/toast-teardown-api-audit.md`):**
  - `263–288` platillos del `In Store Menu` están ruteados simultáneamente a **`Dine In: KDS 1`** y **`Drive Thru: KDS 2`**, mientras las aguas frescas y bebidas van a **`Drinks: KDS 2`** con `includeWithExpediter: true` en las 6 tiendas DT.
  - **Defecto crítico de Toast en Drive-Thru:** En órdenes reales de `#6 LA Central`, la orden pasa **`2.5 a 7.5 min`** abierta antes de enviarse a cocina (`createdDate`), se cobra en ventanilla `20–90 s` después y KDS 2 hace *bump* `1.5–2.5 min` después. Toast no tiene canal nativo `DRIVE_THRU` (lo simula como `DINE_IN`), no tiene cola visual de vehículos, no registra descripción de auto ni soporta *Pull-Forward* (estacionar auto para destrabar la fila). **Gavilan POS** debe disparar platillos en vivo (*Live Fire* / envío inmediato al confirmar cada ítem o al cerrar la toma en bocina), llevar cola de autos por carriles y botón de *Estacionar Auto*.

### 3.2 Hardware Físico HME y `Kore Drive-Thru` (`538fc46d`, `2026-11-19..12-03`)
- **Hardware físico verificado en `#6 LA Central`:**
  - Estación base de intercomunicación **`HME EOS | HD`** (`BS6000` / `BS6200`, manual `400G733F`, IP local `192.168.1.96`) + temporizador **`HME ZOOM` (`TSP50`)**.
  - Interfaz de audio analógico en conector **`J7` (Carril 1)**: **Pin 1 (`Line Out` -> bocina de techo)** y **Pin 3 (`Line In` -> inyección al carril)**, reutilizando el lazo magnético existente enterrado en el asfalto (*asphalt car loop detector*).
- **Edge Audio Kit (Hardware de Borde):** Carlos ya adquirió **5 de 6 componentes** (`MeLE Quieter 4C N100` Mini PC, conectores RCA `MOBOREST`, aislador galvánico USB `52Pi ADUM3160` contra zumbido de tierra); únicamente resta la interfaz USB de audio (`Behringer UCA202` / `UCA222`).
- **Motor `Kore Drive-Thru` (`gemini-3.8-live`):** Detección de actividad de voz (*VAD*) a **`320 ms`**, modo copiloto de 3 vías (cliente + IA + cajero escuchando/tomando control), lectura verbal de modificadores y atención a repartidores 3PD. **Dependencia clave con Gavilan POS:** Al bloquear Toast `orders:write`, `Kore Drive-Thru` espera a **Gavilan POS** para inyectar órdenes por voz directo al KDS 2 en **`< 1 segundo`**.

### 3.3 Contestadora Telefónica IA (`2f5c94c5`, `b88e649d`, nov–dic 2026)
- Arquitectura en producción: Supabase Edge Function **`phone-live-bridge v25`** + **Twilio** (Perfil de Cumplimiento Empresarial aprobado para superar el tope de 2 llamadas simultáneas) + aviso legal obligatorio de grabación de llamadas (**California Penal Code §632**).
- **Topología telefónica de las 15 tiendas:** 5 sucursales operan en **Spectrum Business Voice** (*Charter Fiberlink*: `#1 Rialto`, `#7 Slauson`, `#8 Hollywood`, `#14 Lynwood`, `#16 Downey`) y las otras 10 en celulares corporativos **AT&T Android**.
- **Regla Inquebrantable de Nombres frente al Cliente (`lib/customer-store-names.ts`):** Jamás decir solo `"Broadway"`, `"Central"` o `"Slauson"` en voz IA, recibos, web, app ni encuestas. Siempre usar:
  1. **`#5`:** `Los Ángeles (Vernon y Broadway)` / `Los Angeles (Vernon & Broadway)`
  2. **`#6`:** `Los Ángeles (Central y Washington)` / `Los Angeles (Central & Washington)` *(con Drive-Thru)*
  3. **`#7`:** `Los Ángeles (Slauson y Broadway)` / `Los Angeles (Slauson & Broadway)`

### 3.4 Tablero de Comedor `Order Ready TV` (`12aa8dd1`, oct 2026)
- **`2,000` archivos WAV neuronales bilingües pre-generados** con la voz femenina **`Kore`**, sin timbre *ding-dong* (`"Order #141 is ready, orden #141 ya está."`).
- Se auditó fonéticamente el 100% de los 2,000 audios en español y `numberToSpanishWords()` corrigió 15 números con filtración de pronunciación en inglés.
- Optimización de **Supabase Realtime Broadcast** redujo en **`-99.77%`** la tormenta de mensajes.
- **Salto de velocidad en Gavilan POS:** Al presionar *bump* en la estación Expedidora (`ALL_EXPO`), Gavilan POS escribe directamente en `order_ready_announcements` anunciando la orden en **`< 300 ms`** (eliminando el retardo de `3.5 s` de sondeo contra Toast).

---

## 4. Contabilidad, Impuestos CDTFA, EBT CalFresh RMP y QuickBooks Online

### 4.1 Matriz Fiscal Oficial CDTFA — 15 Sucursales (Vigente `1 oct 2026` — Medida ER del Condado de LA)
Verificada al 100% entre `docs/STORE_BRANCH_AND_TAX_MATRIX_2026-10-09.md`, `54464954` y `/config/v2/taxRates` en vivo (`docs/toast-teardown-api-audit.md`):

| Tasa CDTFA | Sucursales Aplicables | Condado | EBT CalFresh RMP |
| :---: | :--- | :--- | :---: |
| **`7.75%`** | `#1 Rialto` *(desglosada en 4 sub-tasas CA)* | San Bernardino | **NO** (`$0.00` en DB) |
| **`9.25%`** | `#9 Santa Ana` | Orange County | **NO** (`$0.00` en DB) |
| **`10.25%`** | `#3 West Covina`, `#5 LA Broadway`, `#6 LA Central`, `#7 Slauson`, `#8 Hollywood`, `#13 Bell` | Los Ángeles | **SÍ** (Activo diario) |
| **`10.75%`** | `#10 La Puente` | Los Ángeles | **SÍ** (Activo diario) |
| **`11.00%`** | `#11 Huntington Park`, `#12 Norwalk`, `#16 Downey` | Los Ángeles | **SÍ** (Activo diario) |
| **`11.25%`** | `#4 Azusa`, `#14 Lynwood`, `#15 South Gate` | Los Ángeles | **SÍ** (Activo diario) |

> **Alerta de Código Detectada (`docs/toast-teardown-api-audit.md`):** `app/api/gavilan-pos/overview/route.ts` contenía tasas temporales hardcodeadas (`8.75%` Rialto / `10.25%` Lynwood); Gavilan POS DEBE leer las tasas oficiales desde tabla por sucursal en DB. Adicionalmente, **CDTFA Reg. 1589** (`0881a7ea`) rige compras: empaques de comida para llevar son `0%` exentos, mientras químicos de limpieza son `100%` gravables.

### 4.2 Regla Fiscal AB 147 (*Marketplace Facilitator Tax*) (`22851749`, `3ca1503c`, `43319138`)
- **Uber Eats:** Actúa como *Marketplace Facilitator* — retiene y remite el impuesto de ventas de California **directamente al CDTFA** (`GL 12050`, `tax_paid_to_merchant = $0.00`).
- **DoorDash y Grubhub:** Transfieren el *Sales Tax* cobrado a Tacos Gavilan (`MERCHANT_TAX_REMIT` / `GL 24001`), y **Tacos Gavilan lo declara y remite al CDTFA**. Gavilan POS debe preservar estrictamente esta separación en sus pólizas diarias.

### 4.3 Reglas Legales y Técnicas de EBT CalFresh RMP (`5d8a6225`, `2f5c94c5`, `2285665a`, `docs/toast-teardown-api-audit.md`)
- **Impacto real en ingresos:** **`~$1.98M USD/año`** (`1.3%` a `5.2%` de las ventas netas) concentrados exclusivamente en las **13 tiendas del Condado de Los Ángeles**. `#1 Rialto` y `#9 Santa Ana` marcan `$0.00` — Gavilan POS requiere bandera configurable **`accepts_ebt: boolean`** por sucursal.
- **Mandatos legales innegociables (`CDTFA Reg. 1603`, `Rev & Tax Code §6373` y `USDA FNS`):**
  1. **Exención fiscal `0.00%` exacta:** Tanto en pago 100% EBT Food Stamps como en **pago dividido (*Split Tender* / `SPLIT_EBT_MIXED`)**, donde la fracción pagada con EBT paga `0.00%` de impuesto y el saldo restante (efectivo o tarjeta) calcula impuesto proporcional exacto.
  2. **Prohibido propinas y recargos** sobre pagos EBT.
  3. **Recibo obligatorio:** Debe imprimir el saldo restante exacto **`Remaining EBT Food Balance`** devuelto por el procesador.
  4. **PROHIBIDO modo offline (*Store-and-Forward*) para EBT:** La regulación federal **USDA FNS** prohíbe transacciones EBT sin autorización en línea. Esto vuelve obligatorio el respaldo celular **5G failover (`Peplink BR1 Mini 5G`) + UPS LiFePO4** en las 13 tiendas de LA County.
  5. **Procesador y Pinpad obligatorios:** **Stripe Terminal y Square NO soportan EBT RMP**. Gavilan POS requiere terminales semi-integradas certificadas (**`PAX A35`** o **`Ingenico Lane 3000`**) sobre un procesador *True Interchange++* que preserve los **IDs USDA FNS de 7 dígitos** actuales de cada tienda mediante hoja VAR (*VAR Sheet* con `MCC 5812/5814 RMP Override`).

### 4.4 QuickBooks Online, Paridad Cohesion (`166/166`), Caja Fuerte, 8 LLCs y Crear Bills
- **Reemplazo de Cohesion (`3ca1503c`, `$450/mes = $5,400/año` ahorrados):** El módulo `/contabilidad` (`accounting_sales_packets` + `lib/toast-accounting.ts`) alcanzó **`166/166` (`100.00%`)** de paridad al centavo contra Cohesion. Gavilan POS debe alimentar el **exacto mismo esquema de cuentas GL** para mantener publicación automática cero-fricción hacia QuickBooks Online:
  - **Ingresos:** `40050` (Mostrador / DT / Online / TDS), `40060` (Uber Eats), `40062` (DoorDash), `40063` (Grubhub).
  - **Pasivos y Cuentas por Cobrar:** `24001` (*Sales Tax Payable*), `20500` (*Gift Card Deferred Sales*), **`12049`** (*Deposit Sales Collected & Open Orders* — crítico para **Party Trays pre-pagados de fecha cruzada** `paidBusinessDate !== businessDate`, validado en Azusa `$414.08` y West Covina `$412.21`, así como cheques abiertos al cierre), `12050–12054` (*Accounts Receivable 3PD*), `12100` (*Tips Payable / Other Deductions*, respetando excepciones de cuenta por sucursal), `13200` (*Undeposited Funds* `[TIENDA]-COH`).
  - **Gastos / Bancos / Clases QBO:** `51030` (*Merchant & Delivery Fees*), `51050` (*Cash Over/Short*), mapeo bancario (`10005 Paramount`, `10008 Santa Fe`, `10010 Vernon`) y el nombre histórico de clase en QBO **`Souht Gate`** *(typo heredado que NO debe romperse al sincronizar con QBO)*.
- **Regla de Estados Inválidos de Pago (`lib/toast-accounting.ts`):** Excluir siempre `DENIED`, `FAILED`, `VOIDED`, `OPEN`, `CANCELLED`, `PROCESSING_VOID`, `ERROR`, `REVERSED`.
- **Caja Fuerte y Arqueos (`dc8d50e3`):**
  - Fondo fijo estándar por gaveta: **`$250.00 USD`** (*starting bank*).
  - Pedidos de cambio a Bank of America (*BOA Change Orders*): billetes de `$1` en **paquetes de 100 (`$100/paquete`)**, rollos estándar (`Quarters $10`, `Dimes $5`, `Nickels $2`, `Pennies $0.50`) más control separado de efectivo de uniformes.
  - En Toast actual hubo **0 registros de `CASH_OUT` (retiros a caja fuerte)** ni depósitos (`docs/toast-teardown-api-audit.md`); Gavilan POS integra retiros a caja fuerte (*Safe Drops*) directos hacia el módulo de Caja Fuerte.
- **Contabilidad Externa (`d3b88371`):** Reemplazo completo de QuickBooks para 8 empresas tenedoras (*holding LLCs*) usando mutación atómica SQL `fn_ext_acct_mutate_transaction_atomic` (`537` sesiones de conciliación).
- **Crear Bills (`696cb9e8`, `1183fde9`):** Facturación automática para **La Bodega (`Vendor #116`, `Net 30`, cuenta `50010`)** y **Viele & Sons (`227/227` paridad 100%, `Net 60`, 3 facturas semanales: Refrescos + Papel + Químicos `50xxxxx` vía Wholesail + escáner de marcas de agua ClearNine)**.

---

## 5. Inventario, Food Cost, Bodega Central, Preparador y Protección de Servidores

### 5.1 Preparador en Vivo (*Prep Line / Cooking Pace*) (`e3075bb9`, `a3924ef4`, `b7821ed8`)
- Alimentado por `meat_consumption_history` (**~2.07M filas** en bloques de 30 minutos), usando proyección SQL *ISODOW* móvil de 3 meses + **Acelerador Intraday** (`[0.60 – 1.60]` comparando ventas reales del día vs proyección) + multiplicadores por lluvia severa y feriados.
- **Regla de Carnes de Parrilla (Cero Trompos — 100% Parrilla):**
  - **Proyectadas en libras crudas (5 carnes):** **`ASADA`**, **`PASTOR`**, **`POLLO`**, **`CABEZA`**, **`LENGUA`**.
  - **Cocinadas al momento bajo demanda (NO proyectadas en carrusel de parrilla):** **`BUCHE`**, **`CHORIZO`**, **`CARNITAS`** *(Carnitas sí se rastrea en cron para demanda de Bodega Central)*.
- **Cocina Trasera (*Back Kitchen*):** 3 temporizadores dedicados (ej. `Frijoles Molidos 12:00`, `Frijoles de la Olla 11:00`), ventana activa de 30 minutos y pantalla completa nativa arreglada para Chrome Android (`onClick` en lugar de `onPointerDown`).
- **Ventaja directa con Gavilan POS:** Cada orden enviada al KDS actualiza `meat_consumption_history` en **tiempo real (0 s de retraso)**, eliminando el ciclo de 3 minutos contra Toast y los cortes de `usage-sync.ts`.

### 5.2 Food Cost, Economía Real de la Carne Asada y Orden Diaria *Zero-Trust* (`8ca2ff5d`, `44100834`, `377a59e9`, `b01f2e0c`, `63353dd2`)
- **Reglas Financieras de Food Cost (`b01f2e0c/master_food_cost_context.md`, `63353dd2`):**
  - Separación estricta entre **Alimentos (`type: 'food', 'raw', 'cooked'`)** y **Empaques/Desechables (`1.8%`, `cogs_dine_in / delivery / takeout`)**.
  - Umbral saludable corporativo: **`< 33.5%`**; alerta roja global **`> 35.0%`**.
  - **Prime Cost puro:** `Food Cost % + Labor %` (se eliminó un `+12%` artificial de beneficios).
  - **"La Máquina del Tiempo" (`inventory_price_history`):** Todo reporte histórico recalcula costos usando el precio vigente en esa fecha exacta, nunca el precio de hoy.
- **Economía Real de la Carne Asada (`009W`, QBO `209`, bolsa de 10 lb):**
  - Costo compra Bodega Central (`PurchaseCost`): **`$50.00`** (`$5.00/lb` cruda) -> Precio venta interna a sucursal (`UnitPrice`): **`$60.00`** (`$6.00/lb` cruda) -> Con rendimiento cocido de **`61.5%`** equivale a **`$9.76/lb` cocida**.
  - Costo real de carne por platillo: **1 Taco (`1.5 oz`) = `$0.91`**, **Burrito (`6 oz`) = `$3.66`**, **Meat Only (`12 oz`) = `$7.32`**.
- **Balance de Masas y Orden Diaria *Zero-Trust* (`44100834`, `8ca2ff5d`):**
  - Fórmula maestra: `Sobrante Ayer + Llegadas Bodega - Sobrante Hoy = Consumo Físico` contrastado contra ventas POS (`131,599` tickets de Lynwood auditados en 22 semanas; **`316` recetas / `909` líneas**).
  - Columna cyan de **`Sobrante Teórico`**, principio **"Físico Manda"** para carnes, sistema progresivo de **Strikes 1-2-3** ante varianzas anómalas, deducción de *Catering Boxes* (`231880`) fuera del COGS ordinario y captura obligatoria de sobrantes de **Flan y Cheesecake** antes de generar el *Estimate* en QuickBooks.
- **Party Trays (Recetas Virtuales) y Modificadores *Half Meat* (`b01f2e0c`, `2f5c94c5`):**
  - 4 tamaños sin receta estática (generados dinámicamente en `/api/inventory/food-cost` con fallback automático por precio para 3PD):
    - `15–20 personas` (`$201.99`, `6 lb` carne) | `20–25` (`$245.79`, `7.5 lb`) | `25–30` (`$301.69`, `10 lb`) | `30–40` (`$373.89`, `12 lb`).
    - Carnes: Asada / Pollo / Pastor; Aguas: Horchata / Jamaica / Piña / Tamarindo; aviso mínimo `1 hora`.
  - Modificador **`Half Meat`** (ej. Burrito Asada + `Half Pastor`): resta `-50%` de carne base e inyecta `+50%` de carne sustituta.
- **Derrota de Restaurant365 y Proveedores (`63353dd2`, `0881a7ea`, `cd97748a`, `549d4207`):**
  - Se evitó un gasto de **`$54,000–$90,000/año`** en Restaurant365 construyendo nativamente `/admin/pnl` (estado de resultados comparativo 15 sucursales con interruptor de **eliminación de margen de La Bodega**) y `/admin/food-cost/varianza` (*Actual vs. Theoretical / AvT*).
  - **Radar de Precios agnóstico al proveedor:** `89` SKUs de **Viele & Sons** (entregas martes; `4,499` facturas Sage 100 auditadas), arquitectura abierta para **Sysco**, **US Foods** y **Restaurant Depot**.

### 5.3 Postmortem Crítico de Supabase `2026-11-24` y Leyes de Protección para Gavilan POS (`8ca2ff5d`, `b7821ed8`, `.agents/rules/server-db-protection.md`)
- **Incidente real (`2026-11-24`, `18:30–18:44 PST`, 14 min de caída total):** Sobre Supabase `ci_small` (`2 GB RAM`, DB `3.42 GB`) en hora pico (`1,818 reqs/min`), una lectura `limit=1000` de `930` filas de `pmix_daily_cache` (`~202.5 MB` JSONB TOAST) sin `statement_timeout` en `service_role` + `3×` reintentos provocó `Cloudflare 522/524/521`, 4/6 servicios `UNHEALTHY` y reinicio OOM (*Out-Of-Memory* / falta de memoria).
- **Leyes de arquitectura obligatorias para Gavilan POS desde Día 1:**
  1. **Cero `SELECT *`** en tablas pesadas/JSONB; `pmix_daily_cache` solo por lotes secuenciales `<= 15` filas (`readPmixDailyCacheChunked`).
  2. Mantener `service_role` en `30s statement_timeout`; jamás acumular reintentos sobre `522/524/57014`.
  3. **Tablas normalizadas para órdenes POS** (encabezado + líneas escalares, sin blobs gigantes de 200 KB) y cero `DELETE + INSERT` fuera de transacción.
  4. Todo *polling* cliente en POS/KDS/TVs debe respetar `document.visibilityState`, `AbortController`, *backoff* cuando Supabase Realtime esté `SUBSCRIBED` y modo bajo consumo `>= 60s` en madrugada (`04:15–06:59 AM PT`). Con estas reglas la base opera hoy a **`1.68M` peticiones/día** con **`18 ms`** promedio y cero derrames temporales (*temp spills*).

---

## 6. Nómina, RONOS, SimplifyHR OS, Planificador y Cumplimiento Laboral California

### 6.1 El Problema de la Doble Ponchada y Arquitectura de Nómina (`abc9e2a6`, `36defa37`, `fa0f8539`, `52ae7a77`, `2a67761e`)
- **Doble registro actual:** Los `~480–580` empleados de las 15 sucursales + La Bodega (`ronosCompanyId: 28`, múltiples entidades legales EOR bajo **Cingular HR**) deben ponchar hoy **dos veces**: en **Toast POS** (alimenta Labor %, descansos y `/planificador`) y en **RONOS** (reloj con foto en AWS S3 que alimenta nómina real), generando desfases constantes (`REPAIR_RONOS_PUNCH`).
- **Auto-Clockout Artificial de Toast:** Toast cierra automáticamente ponchadas abiertas entre `05:50 AM` y `06:05 AM PT`, generando horas falsas si un empleado olvidó checar salida.
- **SimplifyHR OS (`prod.simplifyhros.com`, AWS Cognito):** Fuente financiera de verdad para salarios y costos de nómina:
  - *Markup* exacto de impuestos/carga laboral: **`26.00%`** personal por hora y **`24.50%`** Gerentes Generales asalariados (redondeo `.toFixed(2)`), con desglose de **CA Paid Sick Leave (§246)** en recibo de nómina.
  - Cron semanal de sábados (`audit-employee-wages`) concilia salarios SimplifyHR vs Toast (redujo discrepancias de `58 -> 30` en su primer ciclo, con alertas parpadeantes en `/planificador`). *Nota operativa:* `job_title` en SimplifyHR suele quedarse congelado al título de contratación (`10/15` tiendas aparecen con `0` Shift Leads en SimplifyHR), por lo que el rol operativo vive en TEG/POS.

### 6.2 Cumplimiento Laboral Estricto de California (`Labor Code §512 / §226.7`, `IWC Wage Order 5`, `AB 1228`)
- **Salario mínimo Fast Food California (`AB 1228`):** **`$20.00/hora`** base vigente.
- **Brecha Legal Crítica Detectada en Toast (`docs/toast-teardown-api-audit.md`):** En `/config/v2/breakTypes`, tanto `LUNCH` (`30 min` sin goce) como `BREAK` (`10 min` pagados) están configurados en producción con **`enforceMinimumTime: false`**, **`trackMissedBreaks: false`** y **`trackBreakAcknowledgement: false`** — exposición directa a penalidades de 1 hora salarial por día (`§226.7`) y demandas colectivas *PAGA*.
- **Brecha de Control Interno en Caja (`docs/toast-teardown-api-audit.md`):** En un solo día se detectaron **`56` aperturas `NO_SALE`** en `#6 LA Central` y **`23`** en `#14 Lynwood`, **100% sin PIN de gerente (`approverOrShiftReviewSubject: null`)** y anulaciones de platillos con `voidReason: null`.
- **Requisitos Innegociables del Reloj Checador Nativo de Gavilan POS:**
  1. **Un solo checador con foto frontal** sincronizado nativamente con RONOS/Planificador (eliminando la doble ponchada).
  2. **Bloqueo físico de duración mínima (*Minimum Break Lock*):** Impedir marcar regreso de comida antes de `30 minutos` cumplidos (salvo anulación con PIN de gerente + firma de atestación), y alerta proactiva en pantalla antes de la **5.ª hora (`<= 4h 59m`)** para turnos `> 5h` (con captura digital de *Meal Waiver* para turnos de `5.0–6.0 h` y segundo lunch para turnos `> 10.0 h`).
  3. **Descansos pagados:** `10 min` por cada `4 horas` (o fracción `> 3.5 h`; `2` descansos en turno de `8 h`).
  4. **Política de Confidencialidad Operativa (`abc9e2a6`, `2026-11-22`):** Toda pantalla, correo y alerta dirigida al personal o gerentes DEBE mostrar siempre las reglas exactas **`10 minutos` (Break)** y **`30 minutos` (Lunch)**; jamás exponer al personal las tolerancias administrativas internas del backend.
  5. **Puntualidad estricta (`lib/ronos-attendance-policy.ts`):** Ventana de **`±3 minutos`** a la entrada (con exención inteligente por llamado gerencial / *rush*).
- **Evolución de Horarios — 7shifts e In-N-Out (`52ae7a77`, `a3924ef4`, `2a67761e`):** Aunque `7shifts` sigue listado en *My Integrations* de Toast (desde marzo 2024), fue superado por TEG **`/planificador` + `Intelligence v3.1/v4`** (`1.2%` de error en fines de semana frente a promedios planos de 7shifts) y **`Descansos AI Motor V31 Universal`** (`85.0%` de aceptación gerencial en `#7 Slauson`). Asimismo, se descartó el modelo In-N-Out puro `<30 h/sem` (`86.7%` del personal TEG promedia `41.03 h/sem`) en favor del esquema propio **`Gavilan Flex`**.

---

## 7. Hardware Real de Tienda, Control Remoto, `Gavilan Guardian` MDM y Redes ISP

### 7.1 Hardware Piloto POS/KDS y Flota Recién Adquirida
| Activo / Hardware | Especificación Real Verificada | Cantidad / Estado | Rol en Ecosistema Gavilan POS |
| :--- | :--- | :---: | :--- |
| **`YF_031B` (Terminal Piloto POS/KDS)** (`2285665a`) | Android 14 (`SDK 34`), `Rockchip RK3576S`, **sin batería interna**, `1920×1080 @ 160 dpi`, `2× USB`, **`HDMI IN` (no OUT)** | En laboratorio / piloto | Terminal POS/KDS validada con `GavilanPOS-KDS-Guardian-v1.2.1.apk`. Debido a que el puerto HDMI es entrada (`IN`), la pantalla al cliente (*CFD*) opera vía **Network CFD** (tableta secundaria en red local). |
| **`Gavilan Guardian v1.2.1` (MDM Propio)** (`2285665a`) | APK nativo Android con **`Device Owner ACTIVO`**, *Lock Task Mode*, barra de estado bloqueada, **Wireless ADB ON** por defecto, PIN gerencial de 5 toques (bloqueo `30 s` tras 5 fallos), auto-recuperación WebView (*Watchdog*), OTA con verificación SHA-256, escáner LAN con guardas anti-SSRF | Productivo en `YF_031B` | Reemplazo directo y 100% soberano de `Toast Guardian` + `Toast Device Hub`. |
| **`Samsung Galaxy Tab S10 FE 10.9"` (`SM-X520`)** (`0ea3c1ba`, `e3075bb9`, `2fa36be7`) | IP68 resistente al agua/grasa, `8 GB RAM / 128 GB`, límite de carga **`80%`** para longevidad + **`45× Compulocks Apex`** (`B0D2P2XCCY`) + monturas VESA **`VIVO`** | **`40×` adquiridas** (`$23,216.48` Amazon nov 2026) | Tabletas de Preparador, Blindaje Delivery, KDS auxiliares y operación de piso. *(También en flota previa: `MESWAO MES-B3 15.6"` Helio G99 `$399.98` y `KT1028`)*. |
| **Periféricos Heredados Reutilizables (`100%`)** (`docs/toast-teardown-web-audit.md`, `lib/gavilan-pos/escpos-builder.ts`) | **`Toast TP200`** (`80 mm`, Ethernet `TCP :9100`), **`Epson TM-T88`**, **`Epson TM-L90`** (etiquetas *linerless* `VZFF05`), cajones metálicos **`RJ12`** (disparo dual `ESC p 0` Pin 2 + `ESC p 1` Pin 5), cables Cat6 y monitores HDMI | Impresoras `P-168..P-180` (`192.168.192.168–175`); `5–6` cajones en tiendas grandes | **Ahorro masivo de CAPEX:** Todo periférico ESC/POS `:9100` y RJ12 se conserva intacto. **⚠️ TRAMPA CRÍTICA EN `Epson TM-L90`:** Si se compra fuera de Toast trae activo de fábrica el **`Taken Sensor`** (sensor de etiqueta retirada), que **congela toda la cola de impresión** esperando despegue manual — desactivarlo obligatoriamente en arranque con el botón *Feed*. |
| **Hardware Propietario Toast (A Sustituir Progresivamente)** (`docs/toast-teardown-web-audit.md`) | `68` `Toast Flex 14"` (`RK3399`), `22` KDS (`Flex 14"`/`Elo 22" V3`), `6` Kioskos (`Elo I-Series 4 15.6"` `ESY15i`), `4` `Toast Go 2`, routers `Cisco Meraki` administrados por Toast | `100` licencias activas (`$9,571.50/mes`) | Sustituir escalonadamente siguiendo las 6 fechas de renovación contractual (empezando por `#4 Azusa` y `#10 La Puente`). |

### 7.2 Control Remoto de Flota, PCs de Oficina y Pantallas de Menú Digital
- **PCs de Oficina (`15/15` Windows 11, ej. `Lenovo Intel N100 32 GB / 932 GB`):** Ejecutan Order Ready Board y administración local (`3ca678ec`, `4e6ab9bd`, `ce4a874a`).
- **`/admin/control-remoto`:** Combina **`Action1`** (gratuito hasta `200` PCs) + **`TEG Store Agent v1.4.0`** (visor nativo doble monitor sobre Supabase Realtime Broadcast + escáner LAN + política Chrome Autoplay para audio `Kore`).
- **`/admin/dispositivos`:** Inventario vivo de **`109` dispositivos registrados** con cierre de sesión forzado y bloqueo criptográfico instantáneo.
- **TVs de Menú Digital (`Samsung 85" Q7F` / `QN85Q7FAAFXZA`):** El Smart Hub Tizen resultó lento/inestable -> decisión tomada: alimentar TVs con Mini PC externo corriendo **`tv-signage v2.0.0`** sincronizado con precios en vivo.

### 7.3 Auditoría Real de Redes ISP, Caídas de Internet, Energía y Seguridad Física (`2cc111a6`, `e3075bb9`, `5d8a6225`, `2a67761e`)
- **Vulnerabilidades críticas detectadas en tiendas reales:**
  - **`#14 Lynwood` (`2026-03-15`):** Caída total del proveedor **GeoLinks** dejó sin servicio simultáneamente a **RONOS y cobros EBT**.
  - **`#11 Huntington Park`:** **GeoLinks `10/10 Mbps`** (`$85/mes` + `$25/mes` desperdiciados en subred `/29` sobre `Zyxel NSG50`), además de desfase de reloj de ~9 s.
  - **`#10 La Puente`:** **One Ring Networks (`$155/mes`)** entregando únicamente **`5.24–5.83 Mbps`** de descarga detrás de `Zyxel NSG50` + `Cisco Meraki` de Toast compartidos por 12 dispositivos.
  - **`#16 Downey` y `#15 South Gate`:** Bloques `/29` de Spectrum por auditar/depurar.
- **Arquitectura Obligatoria de Red y Energía para Gavilan POS (Cero Caídas de Cobro/EBT):**
  1. **Router propio de sucursal (`~$180 USD`)** reemplazando el Cisco Meraki de Toast, aislando la VLAN de POS/Impresoras (`192.168.192.x`) y una red **`5 GHz` dedicada `TEG-TABLETS`**.
  2. **Respaldo Celular 5G con Conmutación `< 1 s`:** **`Peplink BR1 Mini 5G`** — imprescindible en las 13 sucursales de LA County para cumplir el veto federal USDA FNS contra EBT offline.
  3. **Batería de Respaldo LiFePO4:** **`EcoFlow DELTA 2` (`1,024 Wh`, conmutación EPS `< 10 ms`)** respaldando router, modem 5G, switch LAN, impresoras y cajas `YF_031B` (que no tienen batería interna).
- **Seguridad Física / Entregas 3 AM (*Dark Drops*):** Estudio activo de reemplazo de **ADT (`$74,500 / 5 años`, QBO `51010`)** por acceso electrónico sin llaves (*Keyless Access*) para entregas nocturnas de La Bodega Central (`2cc111a6`).

---

## 8. Matriz Ejecutiva de Dependencias y "Checklist de Corte Limpio" (Para Apagar Toast POS en las 15 Tiendas)

Ninguna sucursal debe desconectar Toast POS hasta certificar el 100% de los **12 criterios innegociables** que conectan todo el ecosistema de Tacos Gavilan:

| # | Dependencia del Ecosistema | Riesgo si se Omite | Criterio Obligatorio de Aceptación en Gavilan POS |
| :-: | :--- | :--- | :--- |
| **1** | **Calendario Contractual de Renovación** | Auto-renovación forzosa en `#4 Azusa` (`6 dic 2026`) y `#10 La Puente` (`3 ene 2027`) | Enviar aviso escrito de no-renovación / negociación a `Victoria Vecchiarelli` antes de cada fecha límite y cancelar cobros fantasma (`Toast Retail`, `Email Marketing`). |
| **2** | **Procesador *True Interchange++* + EBT CalFresh RMP** | Pérdida inmediata de `~$1.98M/año` en 13 tiendas de LA County o multas CDTFA/USDA | Certificar `PAX A35` / `Ingenico Lane 3000` con IDs USDA FNS de 7 dígitos, `0.00%` tax en EBT total y `SPLIT_EBT_MIXED`, saldo `Food Balance` en recibo y `Peplink BR1 Mini 5G` activo. |
| **3** | **Matriz Fiscal CDTFA + Regla AB 147** | Multas de auditoría estatal CDTFA y descuadre de `GL 24001` / `12050` | Leer tasas oficiales (`7.75%–11.25%`) desde DB (eliminar hardcodes de `overview/route.ts`) y separar impuesto retenido por Uber (`GL 12050`) vs DoorDash/Grubhub (`GL 24001`). |
| **4** | **Puente Contable QBO (Paridad `166/166`)** | Romper cierre diario automático `/contabilidad` y volver a captura manual | Poblar `accounting_sales_packets` con idénticas cuentas GL (`40050–40063`, `12049` pre-pagados, `20500` Gift Cards, `12100`, `13200`, `51050`), clase `Souht Gate` y `Safe Drops` a Caja Fuerte (`$250` fondo). |
| **5** | **Integración 3PD (DoorDash / Uber / Grubhub)** | Caída del `18.2%` de ventas (`$12.92M/año`) o regreso a tecleo manual | Conectar agregador oficial o API directa de las 3 plataformas hacia KDS Gavilan POS respetando `3rd Party Menu` (`+18%`), precios visibles en *Add-Ons* y `Scheduled Hold` para órdenes `FUTURE`. |
| **6** | **Migración de `51,695` Rewards + Gift Cards** | Pérdida de confianza de clientes y pasivo legal `GL 20500` no honrado | Exportar e importar 100% de saldos a `gavilan_pos_loyalty_accounts` / `gavilan_pos_gift_cards` con solicitud automática de teléfono en el **Network CFD** (objetivo `>55%` captura como en Kioskos). |
| **7** | **Drive-Thru 2-KDS + `Kore` Voz IA** | Cuellos de botella `>300 s` en las 6 tiendas DT (`#3, #6, #10, #12, #14, #15`) | Confirmar ruteo `KDS 1` + `KDS 2` + `Drinks KDS 2` (Expediter), cola visual de vehículos, botón *Pull-Forward* e inyección directa `<1 s` desde `Kore Drive-Thru` (`HME J7` + `UCA202`). |
| **8** | **Alimentación Real-Time a Preparador, Food Cost y Orden Diaria** | Ceguera en parrilla (5 carnes) y pérdida de control *Zero-Trust* | Escribir directo a `meat_consumption_history` (`0 s` latencia) y PMIX diario normalizado; exigir modificadores obligatorios (`minSelections >= 1`, adiós incidente `#411` Santa Ana) y Party Trays con libras flexibles. |
| **9** | **Reloj Checador Unificado + Leyes California (`§512/§226.7`)** | Multas PAGA de 1h salarial y continuación de la doble ponchada Toast/RONOS | Foto frontal en caja sincronizada con RONOS/Planificador, bloqueo mínimo `30 min` lunch / alerta `<5.ª h`, *Meal Waiver* digital `5–6 h`, PIN gerencial obligatorio en `NO_SALE`/anulaciones y cero auto-clockout artificial. |
| **10** | **Order Ready TV + Ergonomía de Caja (13.48M unidades)** | Largas filas y errores de empaque en mostrador | Disparo directo `<300 ms` a `order_ready_announcements` (`2,000` WAVs `Kore`), agrupación nativa `Plato 1 / Plato 2` (eliminando `490K` separadores/año), FIFO por `fired_to_kds_at` y motor único de `Taco Tuesday` (caja + kiosko). |
| **11** | **Hardware, Impresoras y `Gavilan Guardian`** | Colas congeladas o terminales sin soporte remoto | Desactivar `Taken Sensor` en toda `Epson TM-L90`, confirmar `TP200` + `RJ12` Pin 2+5 vía `TCP :9100`, desplegar `Gavilan Guardian v1.2.1+` (`Device Owner`), `EcoFlow DELTA 2` y actualizar ISPs débiles (`#10 La Puente`, `#11 Huntington Park`). |
| **12** | **Protección de Servidores Supabase (`ci_small` `2 GB RAM`)** | Caída general de las 15 sucursales en hora pico (`12:00–21:00 PT`) | Cero `SELECT *`, tablas POS escalares indexadas (`CONCURRENTLY`), transacciones atómicas, *backoff* en Realtime y cumplimiento estricto de `.agents/rules/server-db-protection.md`. |
