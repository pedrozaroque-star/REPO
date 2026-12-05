# 🔍 Auditoría Integral de ToastWeb (`pos.toasttab.com`) — Tacos Gavilan (15 Sucursales)

> **Rol:** `toastweb-inspector` (Inspección 100% Solo Lectura / *Read-Only ToastWeb Audit*)  
> **Empresa:** **Tacos Gavilan** (15 sucursales activas en el Sur de California, EE. UU. — Moneda: `USD`)  
> **Fecha de Auditoría:** 3 de diciembre de 2026 (`America/Los_Angeles`)  
> **Día Laboral Operativo (*Business Day*):** `06:00 AM` a `05:59 AM` del día siguiente (Turno PM inicia `05:00 PM`)  
> **Política de Seguridad Aplicada:** **100% Solo Lectura (*Strict Read-Only*)** — cero clics en *Save / Publish / Submit / Delete / Void / Toggle*, cero elusión de límites de navegador/sandbox, cero exposición de secretos, tarjetas, cuentas bancarias o datos fiscales.

---

## 0. Estado del Acceso en Vivo a ToastWeb y Etiquetas de Proveniencia

### 0.1 ✅ ACCESO EN VIVO COMPLETADO (`2026-12-03 20:57–21:18 PST` — 100% Solo Lectura en las 15/15 Sucursales)

> **Estado:** 🟢 **`AUDITORÍA EN VIVO COMPLETADA (15/15 SUCURSALES)`** (*Live Authenticated ToastWeb Tab Inspected Strictly Read-Only via `chrome-devtools-mcp`*)

Se tomó control directo en **modo 100% solo lectura (*Read-Only*)** de la pestaña autenticada de **ToastWeb** de Carlos (`www.toasttab.com`, versión requerida `2.122`, Account Manager `Victoria Vecchiarelli`) y se recorrieron las **15 de 15 sucursales** sin realizar ningún clic de guardado, publicación ni modificación (devolviendo la pestaña intacta a `#5 LA Broadway` al finalizar).

#### 🚨 Hallazgos Críticos en Vivo (Desconocidos Antes de Entrar a ToastWeb)

1. **BOMBA CONTRACTUAL — 6 Fechas de Renovación Distintas (NO Todas Vencen el `15 nov 2027`):**
   - 🚨 **`#4 Azusa`** renueva el **`6 de diciembre de 2026`** (**¡EN 3 DÍAS!** — `contractLength: 12` meses, `financed: false`) y además paga **`Toast Retail $25.00/mes`** sin usarlo.
   - 🚨 **`#10 La Puente` (Drive-Thru)** renueva el **`3 de enero de 2027`** (**¡EN 30 DÍAS!**).
   - ⚠️ **`#1 Rialto`** renueva el **`18 de abril de 2027`** y **`#16 Downey`** el **`29 de septiembre de 2027`**.
   - **`Nov 15, 2027`** aplica solo a 5 tiendas Drive-Thru (`#3 West Covina`, `#6 LA Central`, `#12 Norwalk`, `#14 Lynwood`, `#15 South Gate`).
   - **`Nov 29, 2027`** aplica a 6 tiendas (`#5 LA Broadway`, `#7 Slauson`, `#8 Hollywood`, `#9 Santa Ana`, `#11 Huntington Park`, `#13 Bell`).
2. **Factura SaaS Real Exacta al Centavo (15/15 Tiendas — Noviembre 2026 Pagado):**
   - **Total Mensual Exacto:** **`$9,571.50 / mes`** = **`$114,858.00 / año`** *(cargo automático ACH)* — superior a la estimación anterior de `$9,142/mes`.
3. **Censo Exacto de Flota Licenciada (`100` Dispositivos Exactos — NO 120):**
   - **`68` Cajas POS** (`14" Toast Flex`, `fw 3.0.55`, Toast POS `2.122.1`) + **`22` Pantallas KDS** (`14" Toast Flex` / `22" Elo V3`) + **`6` Kioskos** (`15" Elo V4`, `fw 6.5.112-toast`: `3` en `#6 LA Central` a `$90/mes` + `3` en `#8 Hollywood` a `$100/mes` = **`$570/mes = $6,840/año`**) + **`4` Handhelds** (`Toast Go 2`: `#6 LA Central`, `#12 Norwalk`, `#14 Lynwood`, `#15 South Gate` = **`$180/mes = $2,160/año`**).
4. **Fugas Inmediatas de Facturación en ToastWeb (`~$300–$450/mes` reclamables hoy mismo):**
   - `#4 Azusa`: **`Toast Retail $25/mes`** innecesario.
   - `#1 Rialto` y `#16 Downey`: **`Email Marketing $50/mes`** c/u (`$100/mes`).
   - Tarifas desparejas sin descuento corporativo: `#1 Rialto` (Gift `$50`, Online `$75`, Loyalty `$50`), `#9 Santa Ana` (`+$47.50/mes`: Online `$75`, Loyalty `$45`), `#8 Hollywood` (Kioskos `$100` vs `$90` en Central), `#5 LA Broadway` (`KDS 1` `$35` vs `$22.50`), y **14 tiendas pagan `$90/mes` por 3PD mientras `#11 Huntington Park` paga `$75/mes` (`+$210/mes` de diferencia)**.
5. **Toast Capital Confirmado en `$0.00`:** `/restaurants/admin/capital` muestra *"WELCOME OFFER — Get 30% off your first loan"* (nunca se ha tomado préstamo MCA; `financed: false` confirmado en GraphQL `SubscriptionsQuery`).
6. **Integraciones Reales Instaladas (`/integrations/my-integrations`):** `Uber Eats`, `DoorDash`, `DoorDash Online Ordering`, `Grubhub`, **`7shifts`** *(agregado Mar 2024)* y **`Cohesion`** *(legacy Feb 2021)*.
7. **Base Real de Clientes CRM (`/crm`):** **`59,986` clientes totales** (`12,112` suscriptores email, **`0` SMS**, `952` *Big Spenders* `$50+`, `811` nuevos/30d, **`22,942` clientes inactivos `30+ días`**).
8. **Banderas Reales de Caja POS (`/FoH/homepage`):** `isMenuItemSearchEnabled: true`, `sendChecksAfterPaymentOnly: false`, `autoSwitchUser: false`, `fastCash: true`, `SEND + HOLD: true`, `STAY: false`, **`SPECIAL_REQUEST: true` + `showSpecialRequestPriceEntry: true`** *(cajeros sí usan precio manual en peticiones especiales)*, `manualEntryForScaleEnabled: true`, `seatNumberBehavior: OPTIONAL`.
9. **Arquitectura Real de Cocina y Hardware (`Kitchen Overview` + `Device Hub`):**
   - **Todas las tiendas usan `Two-level fulfillment: Single-level`, `Expo printing mode: Offline printing only`, `Course pacing: OFF`, `0` Item Routing Rules.**
   - **`#6 LA Central`**: `LOCAL HUB = Central Kiosk 1 (15" Elo V4, .77)`, `AUTO-FIRE = KDS 2 (14" Toast Flex, .11)` (1 Expediter + 7 Prep Stations: `Drive Thru: KDS 2`, `Drinks: KDS 2`, `Dine In: KDS 1` enviadas a Expo; `Central Online Drinks` siempre imprime en `Central P-174` Epson L90 `.174`).
   - **`#14 Lynwood`**: `LOCAL HUB = Quick Order - 1c2825 (.41)`, `AUTO-FIRE = LW - 3 (.9)`, `0` Expediter Devices (`Dine In: KDS 1` tiene 2 pantallas físicas `KDS 1 .6` y `KDS 2 .7`; `Lynwood Online Printer` imprime en `P-168` Epson L90 `.168`; `P-173` TP200 en `.31`).
   - **Kioskos (`#8 Hollywood` `/kiosk-v2/home`)**: `Show order number: ON`, `Show descriptions: OFF`, `Cash: OFF`, `Gift card: OFF`, `Tipping: OFF`, `Show No receipt: ON`, `Ask phone/guest info: OFF`, `Upsell items` disponible, mesero virtual `Kiosk Kiosk`.
   - **Takeout & Delivery (`/takeout-delivery/homepage`)**: *Quote Time Strategy* = `Order Price`, base **`5 min`**, reglas de tiempo extra por monto (`+55 min`, `+1h 25m`), proveedor `DoorDash Drive`.

#### Matriz Completa Verificada en Vivo (15/15 Sucursales — `2026-12-03`)

| # | Sucursal | Restaurant ID | Factura Nov 2026 (`USD`) | **Renovación Contrato** | POS | KDS | Kiosk | Handheld | Extras / Hallazgos |
| :-: | :--- | :---: | :---: | :---: | :-: | :-: | :-: | :-: | :--- |
| **#4** | Azusa | — | `$533.50` | **`Dec 6, 2026`** 🚨 | 3 | 1 | 0 | 0 | **`Toast Retail $25/mo`**, `financed: false` |
| **#10** | La Puente *(DT)* | `613830` | `$684.00` | **`Jan 3, 2027`** 🚨 | 7 | 2 | 0 | 0 | 2 KDS (`KDS 2` + `Expediter`) |
| **#1** | Rialto | `732390` | `$533.50` | **`Apr 18, 2027`** ⚠️ | 3 | 1 | 0 | 0 | **`Email Mktg $50/mo`** + sin desc. Gift/Online/Loyalty |
| **#16** | Downey | `614070` | `$558.50` | **`Sep 29, 2027`** | 3 | 1 | 0 | 0 | **`Email Mktg $50/mo`** |
| **#3** | West Covina *(DT)* | `612680` | `$684.00` | `Nov 15, 2027` | 7 | 2 | 0 | 0 | 2 KDS |
| **#6** | LA Central *(DT)* | `614050` | `$1,004.00` | `Nov 15, 2027` | 7 | 2 | **3** | 1 | 3 Kiosks `$90/mo` + Handheld `$50/mo` |
| **#12** | Norwalk *(DT)* | `612620` | `$693.50` | `Nov 15, 2027` | 6 | 2 | 0 | 1 | Handheld `$50/mo` |
| **#14** | Lynwood *(DT)* | `614310` | `$738.00` | `Nov 15, 2027` | 7 | 2 | 0 | 1 | Handheld `$40/mo`, 2 KDS |
| **#15** | South Gate *(DT)* | `614250` | `$724.00` | `Nov 15, 2027` | 7 | 2 | 0 | 1 | Handheld `$40/mo`, 2 KDS |
| **#5** | LA Broadway | `614010` | `$543.50` | `Nov 29, 2027` | 3 | 2 | 0 | 0 | `KDS 1` sin descuento (`$35/mo`) |
| **#7** | Slauson | `614230` | `$508.50` | `Nov 29, 2027` | 3 | 1 | 0 | 0 | Estándar |
| **#8** | Hollywood | `614180` | `$808.50` | `Nov 29, 2027` | 3 | 1 | **3** | 0 | 3 Kiosks a `$100/mo` c/u sin descuento |
| **#9** | Santa Ana | `614240` | `$556.00` | `Nov 29, 2027` | 3 | 1 | 0 | 0 | Sobreprecio Online `$75` + Loyalty `$45` |
| **#11** | Huntington Park | `614270` | `$493.50` | `Nov 29, 2027` | 3 | 1 | 0 | 0 | Única tienda con 3PD a `$75/mo` |
| **#13** | Bell | `614120` | `$508.50` | `Nov 29, 2027` | 3 | 1 | 0 | 0 | Estándar |
| **TOTAL** | **15 / 15 Tiendas** | — | **`$9,571.50/mes`** (`$114,858/año`) | **6 fechas distintas** | **68** | **22** | **6** | **4** | **`100` dispositivos licenciados exactos** |

*(Nota: Únicamente la pantalla legacy `/restaurants/admin/kitchen/setup` solicitó paso adicional WebAuthn/MFA; el 100% del resto del portal SPA moderno fue auditado en vivo sin MFA.)*

### 0.2 Leyenda de Proveniencia (*Provenance Tags*)
- `[VERIFICADO TOASTWEB TACOS GAVILAN]` — Evidencia directa de la cuenta ToastWeb de Tacos Gavilan (capturas reales de ToastWeb, auditoría ToastWeb `2026-12-03`, Device Hub `C-1` LA Central, y auditoría ejecutiva de suscripciones/hardware).
- `[VERIFICADO CÓDIGO / PRODUCCIÓN TEG]` — Evidencia operativa comprobada en producción desde `lib/toast-api.ts`, `lib/toast-accounting.ts`, `lib/order-ready-sync.ts`, `lib/drive-thru-api.ts`, `lib/toast-labor.ts`, `lib/ronos-attendance-policy.ts` y `docs/STORE_BRANCH_AND_TAX_MATRIX_2026-10-09.md`.
- `[REFERENCIA OFICIAL TOASTWEB]` — Rutas de navegación, configuraciones, códigos de permiso y comportamiento oficial documentado en Toast Central (`central.toasttab.com`).
- `[PENDIENTE VERIFICACIÓN PESTAÑA EN VIVO]` — Valores exactos por pantalla que se validarán en 5 minutos si Carlos abre ToastWeb dentro del panel de navegador de Antigravity (ver Checklist en Sección 11).

---

## 1. Navegación de ToastWeb, Arquitectura Multi-Sucursal y Suscripciones Pagadas

### 1.1 Menú Lateral Real de Tacos Gavilan en ToastWeb `[VERIFICADO TOASTWEB TACOS GAVILAN]`
Extraído directamente de las capturas reales de la cuenta ToastWeb de Tacos Gavilan (`proof_1_in_store_menu.png` a `toast_dd_online_ordering_locations.png`, vista en sucursal `Norwalk — Tacos Gavilan (Rosecrans/Studebaker)`):

| Bloque en Sidebar ToastWeb | Módulos Visibles en la Cuenta de Tacos Gavilan | Propósito / Relevancia para Gavilan POS |
| :--- | :--- | :--- |
| **Barra Superior (*Top Bar*)** | Selector Multi-Tienda (`Norwalk — Tacos Gavilan (Rosecrans/Studebaker)`), Búsqueda Global, **Publicar Cambios en la Nube (*Cloud Publish*)**, Carrito de Tienda Toast, Perfil, Lista de Tareas, Campana de Notificaciones, Ayuda (`?`), **`Toast IQ`** (asistente IA de Toast) | En ToastWeb todo cambio exige doble paso (*Save* + *Publish*) sin *diff* visual claro. Gavilan POS ya supera esto con *Git-Style Smart Publish*. |
| **Inicio y Análisis** | `Home`, `Toast IQ`, `Inbox`, `Reports`, `Discover products` | Centraliza KPIs ejecutivos y reportes (que TEG System ya reemplaza con `/dashboard`, `/ventas`, `/admin/pnl`, `/contabilidad`). |
| **Operación Principal** | `Team`, `Finance` *(con indicador rojo)*, `Payroll`, **`Menus`**, **`Takeout & delivery`**, `Catering & events`, `Guests`, `Advertising`, `Marketing`, **`Front of house`**, **`Kitchen`**, `xtraCHEF`, `Waitlist & Reservations` *(badge naranja)*, `Retail`, `Scheduling`, `Websites`, `Manager Log` | Muestra todos los módulos presentes en la navegación empresarial de ToastWeb (algunos incluidos/activos y otros promocionados vía *upsell* como `xtraCHEF`, `Payroll`, `SMS Marketing`, `Waitlist`). |
| **Inferior / Expansión** | **`Integrations`**, `Shop`, **`+ VIEW MORE`** *(donde viven `POS`, `Payments`, `Toast account`, `Subscriptions`, `Device Hub`, `My account`)* | Acceso a `My Integrations` (DoorDash, Uber Eats, Grubhub, API Access), facturación y monitoreo de terminales (`Device Hub`). |

**Nomenclatura Interna Observada en ToastWeb (`15 locations`):**
En el selector multi-tienda de ToastWeb (`proof_5_in_store_15_locations_dropdown.png`), las tiendas usan nombres descriptivos con intersecciones/autopistas como `Tacos Gavilan (10 FWY/Azusa) - West Covina`, `Tacos Gavilan (17th/Grand) - Santa Ana`, `Tacos Gavilan (605 FWY/Valley) - La Puente`, `Tacos Gavilan (Azusa/Arrow) - Azusa`, `Tacos Gavilan (Baseline/Riverside) - Rialto` y `Tacos Gavilan (Rosecrans/Studebaker) - Norwalk`.
> **Regla Crítica de Marca para Clientes (`lib/customer-store-names.ts`):** De cara al cliente (recibos, App, Web, TV Comedor, Contestadora IA), las 3 sucursales de Los Ángeles JAMÁS se muestran solo como `"LA Broadway"`, `"LA Central"` o `"Slauson"`, sino siempre como: `#5 Los Ángeles (Vernon y Broadway)`, `#6 Los Ángeles (Central y Washington)` y `#7 Los Ángeles (Slauson y Broadway)`.

### 1.2 Desglose Real de Suscripciones, Contrato y Costo Total de Toast (`15 Sucursales`) `[VERIFICADO TOASTWEB TACOS GAVILAN]`
Datos verificados en `Toast Account → Subscriptions` (Lynwood `#14`, Restaurant ID `614310`, Account Manager: `Victoria Vecchiarelli`, contrato vigente hasta **`15 de noviembre de 2027`**) y en `Informe_Ejecutivo_Gavilan_POS_Tacos_Gavilan.pdf` (redacción limpia sin datos bancarios/tarjetas/EIN):

| Concepto / Módulo de Toast | Costo Mensual por Tienda (`USD`) | Descuento / Lista | Costo Estimado Cadena (`15 Tiendas / Año`) | Estado Real en Tacos Gavilan |
| :--- | :--- | :--- | :--- | :--- |
| **Licencias de Pantalla Caja (`POS`) / Portátiles** | `~$40 – $80 / pantalla` | Tarifa recurrente perpetua | Incluido en Bloque Software | Activo en cajas principales y Drive-Thru (`Toast Flex 14"` / `Elo V4`) |
| **Licencias de Pantalla Cocina (`KDS`)** | `~$23 / pantalla` | Por pantalla KDS | Incluido en Bloque Software | Activo (mitigado parcialmente en parrilla con *HDMI Splitters*) |
| **Licencias de Kiosco de Auto-Pedido (`Kiosk`)** | `~$90 / kiosco` | Ej. 3 kioscos = `~$270/mes` en 1 tienda | Incluido en Bloque Software | Activo en sucursales con kiosco (ej. Hollywood `#8`, LA Broadway `#5`) |
| **Paquete de Integración 3PD (*Delivery Integration*)** | `~$90 / tienda` | Uber Eats + DoorDash + Grubhub | **`~$16,200 / año`** | Activo 15/15 solo por inyectar pedidos 3PD al KDS |
| **Enterprise Data Management** | `~$83 / tienda` | Multi-store management | **`~$14,940 / año`** | Activo para gestión centralizada de menús en 15 tiendas |
| **Toast Online Ordering (`order.toasttab.com`)** | **`$50.00 / tienda`** | `33.33%` desc. sobre `$75/mo` | **`$9,000 / año`** | `enabled: true` en 15/15, pero **subutilizado** (tráfico actual en `order.online`) |
| **Gift Cards (Físicas + e-Gift Cards)** | **`$45.00 / tienda`** | `10%` desc. sobre `$50/mo` | **`$8,100 / año`** | Activo 15/15 (Grupo compartido `Restaurant Set ID: 100000005949008214`) |
| **Toast API Access (`Standard API Access`)** | **`$25.00 / tienda`** | Solo lectura (`:read`) | **`$4,500 / año`** | Activo (`TOAST_MACHINE_CLIENT`, bloqueado con `403/10010` en escritura!) |
| **Toast Loyalty Program (`Tacos Gavilan Loyalty Rewards`)** | **`$22.50 / tienda`** | `55%` desc. sobre `$50/mo` | **`$4,050 / año`** | Activo 15/15 (`51,695` miembros; `$9,283/mes` canjeados) |
| **Subtotal Bloque A — Software Toast** | **`~$400 – $1,000 / tienda`** *(prom. `~$600/mes`)* | — | **`~$110,000 / año`** (`~$9,100/mes`) | Rentas mensuales perpetuas eliminables con Gavilan POS |
| **Subtotal Bloque B — Sobreprecio Toast Payments** | Retención diaria sobre `~$43M/año` tarjetas | `~1.90%–2.30%` efectivo vs Durbin débito `0.05% + $0.22` | **`~$335,000 / año`** *(vs `~$180K` en Interchange++ directo)* | Mayor fuga financiera oculta fuera de la factura mensual |
| **GASTO TOTAL ANUAL ESTIMADO EN TOAST** | — | — | **`~$445,000 USD / año`** | **Ahorro proyectado con Gavilan POS: `~$260,000/año` (`+$1.3M` en 5 años)** |

---

## 2. Cocina / KDS y Análisis Profundo: Arquitectura Drive-Thru de 2 Pantallas KDS (*Drive-Thru 2-KDS Setup*)

### 2.1 Las 6 Sucursales con Drive-Thru en Tacos Gavilan `[VERIFICADO CÓDIGO / PRODUCCIÓN TEG]`
Según `app/drive-thru/page.tsx` y `lib/drive-thru-api.ts`, exactamente **6 de las 15 sucursales** operan carril Drive-Thru (todas monitoreadas con métricas estilo *HME ZOOM Nitro*):
1. **#3 West Covina** (`5f4a006e-9a6e-4bcf-b5bd-7f5e9d801a02`)
2. **#6 LA Central** *(Cliente: Los Ángeles — Central y Washington)* (`8685e942-3f07-403a-afb6-faec697cd2cb`) — mayor volumen de la cadena (`$18K–$28K+/día` verificados)
3. **#10 La Puente** (`3a803939-eb13-4def-a1a4-462df8e90623`)
4. **#12 Norwalk** (`42ed15a6-106b-466a-9076-1e8f72451f6b`)
5. **#14 Lynwood** *(Tienda Piloto)* (`80a1ec95-bc73-402e-8884-e5abbe9343e6`)
6. **#15 South Gate** (`95866cfc-eeb8-4af9-9586-f78931e1ea04`)

### 2.2 Cómo Funciona el Esquema Drive-Thru 2-KDS en ToastWeb y Dispositivos KDS `[REFERENCIA OFICIAL TOASTWEB]`
Toast no tiene un "módulo Drive-Thru nativo con cola de vehículos", sino que implementa Drive-Thru de 2 pantallas combinando **Prep Stations + Expediter (Two-Level Fulfillment) + Filtros de Dining Option**:

1. **Rutas de Configuración en ToastWeb:**
   - **Estaciones de Preparación (*Prep Stations*):** `Kitchen → Kitchen stations → Prep stations` (creación de estaciones ej. `Grill / Parrilla`, `Line / Linea`, `Drive-Thru Prep`, `Drinks / Bebidas`).
   - **Asignación de Menú a Estación:** `Menus → Bulk management → Advanced properties` (activar columna *Prep Stations* vía *Show/Hide*) para rutear cada platillo/modificador a su estación.
   - **Reglas de Expediter y Cumplimiento en 2 Niveles (*Two-Level Fulfillment*):** `Kitchen → Printers, tickets, & KDS devices → Kitchen and ticket setup → Expediter settings`:
     - **`Two-Level Fulfillment` = `Two levels`**: El pedido se cumple primero en Nivel 1 (Cocina / Prep) y luego en Nivel 2 (Expediter / Ventanilla).
     - **`Sequenced Expediter Fulfillment`**: Opcionalmente exige que Nivel 1 marque los ítems listos antes de permitir cierre final en Nivel 2.
     - **Indicadores visuales:** En la Pantalla 2 (*Expediter*), los ítems ya marcados listos en la Pantalla 1 (*Prep*) muestran un **indicador de cumplimiento parcial (punto amarillo / tachado o verde)** hasta que todos los ítems de la orden están listos para embolsar y entregar al automóvil.
   - **Vista Consolidada `All Day Display` (`All-Day View`):** `Kitchen → Printers, tickets, & KDS devices → Kitchen → Ticket Screens → All Day Display`:
     - Opción 1: *Grouped by item only* (ej. `18x Taco Asada`, `6x Burrito Pastor` — máxima velocidad en parrilla).
     - Opción 2: *Grouped by item and sub-grouped by modifiers* (desglosa ej. `12x Taco Asada Con Todo`, `6x Taco Asada Solo Carne`).
     - También se puede alternar en vivo desde la barra superior del KDS (*All Day View*).
   - **Temporizadores y Umbrales de Color (*Timers & Color Thresholds*):**
     - `Kitchen → Printers, tickets, & KDS devices → Kitchen and ticket setup` (*Dining Behavior Colors* y *Ticket Heading Colors*).
     - Dos modos de cronómetro: **Count-Up** (desde `0:00` hacia arriba) o **Countdown** (cuenta regresiva desde el tiempo de preparación del ítem más lento).
     - **Semáforo estándar Toast KDS:** Gris/Blanco (nuevo) → **Amarillo** (alerta/acercándose a límite) → **Rojo** (atrasado/vencido) → **Verde** (completado/cumplido).
     - **Umbrales SOS reales de Tacos Gavilan (`lib/drive-thru-api.ts`):** `Verde ≤ 210s (3:30)` | `Amarillo 211–300s (3:31–5:00)` | `Rojo > 300s (>5:00)` (y en carril ventana rápido de Wave 2: `<90s` verde, `90–180s` ámbar, `>180s` rojo).
   - **Configuración en los 2 Dispositivos KDS (`Device Setup`, requiere permiso `7.4` y `1.3 Kitchen Display System Mode`):**
     - **Pantalla KDS Cocina / Prep (`Prep Screen`):** Rol = *Kitchen Display / Prep Screen*, filtrada a las estaciones asignadas (`Parrilla`, `Línea`, o filtro por `Dining Option: Drive-Thru`), orden cronológico estricto **FIFO** (tickets más viejos primero).
     - **Pantalla KDS Ventanilla / Expediter (`Expo Screen`):** Rol = *Kitchen Display / Expo Screen* → estilo *Expediter*, agrega todas las estaciones en una sola vista de orden completa para embolsar, verificar bebidas y entregar en ventanilla.
   - **Espejeo HDMI y Botonera Física (*Bump Bar*) `[VERIFICADO TOASTWEB TACOS GAVILAN + REFERENCIA OFICIAL]`:**
     - En las cocinas de Tacos Gavilan **no se usa papel en parrilla**: el KDS principal duplica la señal por **HDMI Splitters** hacia monitores secundarios de parrilla/línea (`Informe_Ejecutivo_Gavilan_POS_Tacos_Gavilan.pdf`, p. 4 y 6).
     - Toast soporta la botonera física **KRS Bump Bar** (USB alámbrica o inalámbrica) en *New KDS View* con *local sync* activo, seleccionando orientación horizontal o vertical al conectarla.
     - En mostrador/ventanilla solo se imprime el recibo del cliente y el ticket de bolsa para engrapar.

### 2.3 Fallas Reales y Limitaciones Críticas de Toast KDS Detectadas en Producción de Tacos Gavilan `[VERIFICADO CÓDIGO / PRODUCCIÓN TEG]`
Estas son lecciones reales de producción documentadas en `lib/order-ready-sync.ts`, `lib/drive-thru-api.ts` y Basecamp (`INVESTIGACION_REWARDS_TOAST_DOORDASH_APP_V2.md`) que **Gavilan POS/KDS DEBE resolver y superar**:
1. **Cero cola vehicular nativa en Toast KDS:** Toast trata Drive-Thru como un *Takeout* más; no gestiona de forma nativa descripción de vehículo (`SUV Blanca`, `Pickup Roja`), estado *En Ventanilla* vs *Estacionado / Pull Forward* (sacar un carro lento de la fila sin perder el ticket), ni progreso granular `3/4 listos` sincronizado entre Pantalla 2 (Cocina DT) y Pantalla 1 (Ventanilla DT).
2. **Toast NO dispara Webhook al hacer Bump en KDS:** Verificado en LA Central `#1361`; Toast cambia `selections[].fulfillmentStatus` (`SENT → READY`), obligando a nuestro tablero Order Ready a hacer *polling* cada 3.5s sobre `ordersBulk`. En Gavilan POS el evento es nativo e instantáneo.
3. **Inversión de orden FIFO en Kioskos/Segundas Cajas (`openedDate` vs `sentDate`):** En Toast, un cliente puede abrir una orden en kiosko 4 minutos antes de pagar; ordenar por `openedDate` rompía la secuencia real de cocina. La verdad FIFO es siempre `min(sel.sentDate || sel.createdDate)`.
4. **Bug recurrente de Tickets Invisibles en KDS (`Toast Delivery Services`):** Documentado en Basecamp (`Jun 2025 – Sep 2026` en Broadway, Central, Downey y Rialto): al activar un nuevo *Dining Option* como `Toast Delivery Services`, los pedidos imprimen en caja pero **NO aparecen en el KDS** hasta que alguien va físicamente al dispositivo KDS y marca esa opción en el filtro de pantalla.
5. **Re-aparición de "tickets fantasma" (LAN local vs Toast Cloud):** Cuando la sincronización LAN→Cloud de Toast se atrasa o hay desfase de reloj (*clock skew* ~9s en Huntington Park), una orden ya marcada `READY` puede rebotar temporalmente.
6. **Exclusión de Bebidas/Postres y Gift Cards:** En Toast, las recargas/ventas de Gift Cards (`TOAST_CARD_SELL`, `TOAST_CARD_RELOAD`) y pedidos de solo bebida/postre no deben saturar el monitor de parrilla.

> **Ventaja Competitiva para Gavilan POS (`DT_WINDOW` + `DT_PREP`):** Mientras Toast cobra `~$23/mes` por cada KDS y carece de flujo vehicular, nuestra arquitectura **Drive-Thru 2-KDS** separa explícitamente **`DT_WINDOW` (KDS 1 — Cola de Autos, Pago en Ventanilla, Pull-Forward, SOS timer, progreso `X/Y listos`)** y **`DT_PREP` (KDS 2 — Cocina/Empaque DT con bump ítem-por-ítem + `ALL DAY` en vivo)** sin cerrar prematuramente el ticket de ventanilla cuando cocina termina de empacar! *(Nota: al cruzar con `docs/toast-teardown-api-audit.md` de `@toast-api-auditor`, validar los nombres exactos de `/config/v2/prepStations` de `#6 LA Central` y `#14 Lynwood`.)*

---

## 3. Configuración de Dispositivos, Toast Guardian (MDM), Kiosco, Auto-Logout, Modo Offline (SAF) y CFD

### 3.1 Inventario Real de Terminales y Firmware en Tacos Gavilan `[VERIFICADO TOASTWEB TACOS GAVILAN]`
- **Terminales POS verificadas en ToastWeb Device Hub (`GAVILAN_POS_CONTEXTO_Y_CHAT_2026-10-15.txt`):**
  - Terminal `C-1` en **LA Central (#6)** inspeccionada en `Toast → Device Hub → LA Central → C-1 → View and manage`: **`Toast Flex 14"`**, **Android 12L**, **Firmware `3.0.55`**, familia `TT200 / TT201 / TT203 / TT204 / TK200 / TK300` (SoC **Rockchip RK3399**).
  - También presentes en la cadena: terminales **`Elo V4`** y **Toast Self-Ordering Kiosks** (ej. Hollywood `#8`, LA Broadway `#5`).
  - **Sin Google Mobile Services (GMS):** Las tabletas Toast corren un Android AOSP propietario con **arranque bloqueado (*Locked Bootloader*)**.
- **Red de Tienda:** Enrutadores **Cisco Meraki** administrados desde la nube de Toast (se reemplazan con router propio de `~$180 USD` al migrar).

### 3.2 Toast Guardian (MDM), Device Hub y Self-Managed Devices `[VERIFICADO TOASTWEB TACOS GAVILAN + REFERENCIA OFICIAL]`
- **Toast Guardian:** Aplicación de sistema privilegiada (*Device Owner / System MDM*) instalada en la raíz de todo hardware Toast para cumplimiento PCI-DSS:
  - Bloquea e incluso desinstala aplicaciones de terceros no autorizadas.
  - Fuerza versiones mínimas de Toast POS y actualiza firmware/APKs de forma silenciosa (*Silent OTA*).
  - Aplica **Lock Task Mode** (modo kiosco estricto) y oculta controles del sistema operativo.
  - Reporta telemetría en vivo hacia **Device Hub** (estado online/offline, número de serie, dirección IP local, versión de app/firmware, alertas activas y suscripciones vinculadas).
- **Self-Managed Devices (SMD):** Modalidad oficial de Toast que habilita *Developer Options* e instalación de APKs propios en equipos elegibles (`Toast Flex 14"`, `Flex 22"`, `Flex 3`, `Elo V3/V4`, `Toast Go 2`), **PERO**:
  1. Se aplica **a toda una sucursal completa** (no por dispositivo individual).
  2. **Toast Guardian permanece activo** y la documentación de Toast prohíbe explícitamente modificar su software/firmware administrado.
  3. El *Modo Seguro (Safe Mode)* es solo diagnóstico temporal y no libera Android puro.
  4. **Decisión Estratégica Verificada (`Informe_Ejecutivo_Gavilan_POS`):** Desarrollar **Gavilan Guardian** (`DevicePolicyManager` Device Owner en APK `v1.2.0`) sobre tabletas Android 14 abiertas industriales (como nuestra **`YF_031B` Rockchip RK3576S** o Elo Open/SUNMI `~$550–$700`), logrando **control total 100% propio** (barra de estado bloqueada, Watchdog auto-recuperación, OTA silencioso con SHA-256, telemetría de RAM/red/USB y PIN de 5 toques sin candados de terceros).

### 3.3 Auto-Logout, Kiosco, Modo Offline (*Store-and-Forward*) y CFD `[REFERENCIA OFICIAL TOASTWEB]`
| Capacidad | Ruta / Configuración en ToastWeb y Dispositivo | Comportamiento Clave que Gavilan POS Debe Igualar o Superar |
| :--- | :--- | :--- |
| **Screen Timeout (Inactividad)** | Dispositivo POS: `Device Setup → Screen Timeout` (también auditable en `Device Hub`) | Cierra sesión regresando a la pantalla de PIN tras `N` segundos/minutos de inactividad (mínimo permitido: **`5 segundos`**). |
| **Auto Switch User / UI Options** | ToastWeb: `Front of house → Order screen setup → UI options` *(Permiso `6.6`)* | Permite cerrar sesión automáticamente justo después de **Enviar a cocina**, **Retener orden** o **Cobrar**, enmascarar PIN (`*`), habilitar tarjetas magnéticas de login y banner personalizado. |
| **Kiosco de Auto-Pedido** | ToastWeb: `Kiosk` / `Menus (Channel Visibility: Kiosk)` + `Lock Task Mode` | Resetea el carrito y cierra sesión de cliente tras inactividad para proteger privacidad. En Tacos Gavilan (Hollywood `#8`), el Kiosco genera **`59%–63%` de adopción de Loyalty** vs `0%–4%` en cajas tradicionales. |
| **Modo Offline (*Offline Mode* + *Store-and-Forward*)** | Activación automática tras **`~40 segundos`** sin conexión a internet o Toast Cloud | Muestra banner amarillo; sigue tomando órdenes, imprimiendo tickets LAN y cobrando efectivo o tarjeta en cola encriptada local (*Store-and-Forward* con *background card processing*). **Riesgo conocido:** las tarjetas almacenadas offline pueden rechazarse (*decline*) al reconectar, asumiendo el riesgo el restaurante — por ello Gavilan POS añade tope configurable de monto offline + respaldo celular 5G + batería LiFePO4 + sincronización LAN P2P. |
| **Customer Facing Display (CFD)** | Pantalla secundaria orientada al cliente (anclada al Toast Flex) | Muestra en tiempo real artículos escaneados/marcados, modificadores, impuestos CDTFA, pantalla de propina, firma digital, opción de recibo (impreso/SMS/email) y **solicitud de teléfono para Rewards**. |

---

## 4. Impresoras, Enrutamiento de Estaciones y Cajones de Dinero

### 4.1 Hardware Real Confirmado en Tacos Gavilan `[VERIFICADO TOASTWEB TACOS GAVILAN + CÓDIGO TEG]`
- **Impresoras Térmicas de Recibos:** **`Toast TP200`** y **`Epson TM-T88`** (papel térmico de `3 1/8"` / `80 mm`, Ethernet LAN puerto universal **`TCP :9100`**, lenguaje estándar **ESC/POS**, sin candados de Toast Guardian — **100% reutilizables**).
- **Impresoras de Etiquetas Adhesivas (*Sticky Labels*):** **`Epson TM-L90`** (para etiquetas de bolsa/bebidas/órdenes de entrega). En `lib/gavilan-pos/escpos-builder.ts` ya existen los perfiles `TP200_80MM`, `EPSON_L90_LABEL` y `DRAWER_ONLY` (IPs de laboratorio de ejemplo `192.168.192.172:9100` y `192.168.192.168:9100`).
- **Cajones de Dinero (*Cash Drawers*):** Cajones metálicos estándar conectados por cable **RJ12** al puerto DK de la impresora térmica (`TP200` / `Epson`), disparados con comando ESC/POS `ESC p 0` (Pin 2) y `ESC p 1` (Pin 5) — **100% reutilizables**.

### 4.2 Configuración en ToastWeb y Trampas Técnicas Conocidas `[REFERENCIA OFICIAL TOASTWEB]`
- **Ruta ToastWeb:** `Finance → Settings → Printers & cash drawers` (y ruteo en `Kitchen → Kitchen stations → Prep stations`).
- **Direccionamiento de Red:** Toast TP200 admite asignación por **Número de Serie** (DHCP automático en router Meraki) o **IP Estática** (verificada mediante hoja de prueba al encender presionando *Feed*).
- **Trampa Crítica en `Epson TM-L90` / `TM-L100`:** Si una impresora de etiquetas fue comprada fuera de Toast, trae activado de fábrica el **"Taken Sensor"** (sensor de etiqueta retirada), lo cual **congela toda la cola de impresión** esperando que alguien despegue manualmente cada etiqueta. Debe desactivarse en la secuencia de arranque con el botón *Feed*.
- **Regla Operativa de Impresión de Tacos Gavilan:**
  - **Cocina / Parrilla:** `0` impresoras de papel (100% KDS + HDMI Splitters).
  - **Mostrador / Ventanilla Drive-Thru:** Imprime únicamente (1) **Recibo del Cliente** (con código QR de encuesta de satisfacción y saldo EBT `FoodBalance` si aplica) y (2) **Ticket de Bolsa / Etiqueta** para engrapar o pegar en la bolsa de entrega.

---

## 5. Menús, Modificadores, Pre-Modificadores, Precios, Stock (86), Impuestos, Dining Options y Revenue Centers

### 5.1 Arquitectura Real de los 10 Menús de Tacos Gavilan en ToastWeb `[VERIFICADO TOASTWEB TACOS GAVILAN]`
Extraído directamente de las capturas reales de `Menu manager` (`proof_1` a `proof_5`, vista `Full menu | Items | Modifiers | Price levels` para `All Locations`):

| # | Menú en ToastWeb | Visibilidad `POS` | `Kiosk / Order & Pay` | `Toast Online / Local` | `Online Ordering by DoorDash` (`order.online`) | `DoorDash` Marketplace | `Uber Eats` | Notas y Precios Verificados |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| 1 | **`In Store Menu`** *(GUID `d11b3145-...`)* | ✅ ON | ❌ OFF | ❌ OFF | ✅ **15 tiendas** | 0 tiendas | 0 tiendas | Menú principal de tienda (`Taco $2.29`). **17+ grupos visibles:** *Tacos, Mulitas, Sopes, Burritos, Pura Carne Burritos, Tortas, Quesadillas, Platos, Desayunos, Combos, Super Mulitas, Super Burritos, Super PC Burritos, Super Quesadillas, Super Nachos, Side Orders, Desserts* (todos sufijo `(In Store)`). |
| 2 | **`In Store Drinks`** *(GUID `04c72d87-...`)* | ✅ ON | ❌ OFF | ❌ OFF | ✅ **15 tiendas** | 0 tiendas | 0 tiendas | 3 grupos: *Md. Fountain Drinks (In Store)*, *Lg. Fountain Drinks (In Store)*, *Misc. Drinks (In Store)*. |
| 3 | **`Breakfast`** *(GUID `24b2ee53-...`)* | ✅ ON | ❌ OFF | ❌ OFF | ✅ **15 tiendas** | ✅ **15 tiendas** | ✅ **15 tiendas** | Grupo *Breakfast* compartido entre tienda y apps 3P. |
| 4 | **`Kiosk Menu`** | *(Kiosk)* | *(ON en tiendas Kiosk)* | — | — | — | — | Menú optimizado con fotos para Kioscos de autoservicio. |
| 5 | **`Kiosk Menu (Taco Tuesday)`** | *(Kiosk)* | *(ON martes)* | — | — | — | — | Menú programado de promoción **Taco Tuesday** para Kioscos. |
| 6 | **`Desayunos (Toast)`** | — | — | *(Toast Online)* | — | — | — | Variante de desayunos para canal Toast Online. |
| 7 | **`Online Menu`** *(GUID `0b5528f1-...`)* | — | — | ✅ ON (`TOAST_ONLINE_ORDERING`) | — | — | — | Menú de precios tienda (`$2.29`) que alimenta `order.toasttab.com`. |
| 8 | **`Online Drinks`** | — | — | ✅ ON | — | — | — | Bebidas para `order.toasttab.com`. |
| 9 | **`3rd Party Menu`** *(GUID `79c9bad0-...`)* | ✅ ON | ❌ OFF | ❌ OFF | 0 tiendas | ✅ **15 tiendas** | ✅ **15 tiendas** | Menú con **sobreprecio (`Taco $2.69`, +17.5%)** para compensar comisiones del 21–24%. Grupos: *Tacos, Taco Plate, Burritos, Super Burritos, Meat Only Burritos, Meat Only Super Burritos, Quesadillas, Super Quesadillas, Mulitas...* |
| 10 | **`Fiesta Platters`** | *(POS / Catering)* | — | — | — | — | — | Charolas Fiesta (*Party Trays*: 15–20, 20–25, 25–30, 30–40 personas). |

> **Observación de Diseño:** Toast obliga a mantener **10 menús duplicados** (`In Store Menu`, `Kiosk Menu`, `Kiosk Menu Taco Tuesday`, `Online Menu`, `3rd Party Menu`, etc.) para lograr precios diferenciados por canal y horarios. En **Gavilan POS**, un solo catálogo maestro con **Niveles de Precio por Canal (*Channel Price Books*: In-Store / Kiosk / 3PD / Taco Tuesday)** elimina la duplicación y los desajustes entre menús!

### 5.2 Pre-Modificadores y Control de Stock / 86 `[REFERENCIA OFICIAL TOASTWEB]`
- **Pre-Modificadores (*Pre-Modifiers*):**
  - Ruta ToastWeb: `Menus → Settings → Pre modifiers`.
  - Prefijos/sufijos estándar en operación de taquería: **`NO` (`SIN`)**, **`EXTRA`**, **`LIGHT` (`POCO`)**, **`SUB` (`CAMBIAR`)**, **`ON SIDE` (`APARTE`)**, **`ADD` (`AGREGAR`)**.
  - Se agrupan en *Pre-Modifier Groups* y se vinculan a *Modifier Groups* (ej. verduras, salsas, cremas, queso, cebolla/cilantro).
  - **Limitación conocida de Toast:** Los Pre-Modificadores funcionan en caja POS e imprimen/despliegan en KDS, pero **NO son soportados en Toast Online Ordering** (lo que obliga a crear modificadores planos duplicados para web).
- **Artículos Agotados (`86`) y Conteo Regresivo (*Item Countdown*):**
  - **86 rápido desde Caja POS:** Mantener presionado el botón del platillo/modificador → *Inventory* → *Out of stock* → *Save* (requiere permiso `5.2 Inventory & Quantity` o `4.5 Edit Full Menu`).
  - **Stock numérico en ToastWeb:** `Menus → Bulk management → Advanced properties → Inventory` → ingresar cantidad disponible → *Publish*. Al disparar tickets a cocina, el contador baja automáticamente hasta marcar `86` en POS, Kiosk y apps conectadas.

### 5.3 Tasas de Impuesto CDTFA, Dining Options y Revenue Centers `[VERIFICADO CÓDIGO / PRODUCCIÓN TEG + REFERENCIA OFICIAL]`
- **Tasas CDTFA de California vigentes por Sucursal (`docs/STORE_BRANCH_AND_TAX_MATRIX_2026-10-09.md`, 15 tiendas):**
  - `7.75%`: `#1 Rialto`
  - `9.25%`: `#9 Santa Ana`
  - `10.25%`: `#3 West Covina`, `#5 LA Broadway`, `#6 LA Central`, `#7 Slauson`, `#8 Hollywood`, `#13 Bell`
  - `10.75%`: `#10 La Puente`
  - `11.00%`: `#11 Huntington Park`, `#12 Norwalk`, `#16 Downey`
  - `11.25%`: `#4 Azusa`, `#14 Lynwood`, `#15 South Gate`
  - **Regla EBT CalFresh RMP (Comida Caliente en California):** **`0.00%` Sales Tax** obligatorio sobre montos cobrados con EBT (`~$2M USD/año` en la cadena), soportando **pagos divididos (*Split Tender*)** donde la porción EBT está exenta de impuesto y el saldo restante en efectivo/tarjeta aplica impuesto proporcional.
- **Todas las `Dining Options` reales manejadas en Toast por Tacos Gavilan (`lib/toast-accounting.ts`):**
  - Ruta ToastWeb: `Kitchen → Dining options → Dining options` (comportamientos: `DINE_IN`, `TAKE_OUT`, `CURBSIDE`, `DELIVERY`).
  - **16 canales reales mapeados en contabilidad diaria:** `For Here`, `To Go`, `Phone`, `Curbside`, `Drive-Thru`, `Kiosk Dine In`, `Kiosk Take Out`, `Toast Online`, `Online Ordering Takeout`, `Toast Delivery Services` *(cuenta 53060)*, `Uber Eats Delivery`, `Uber Eats Takeout`, `DoorDash Delivery`, `DoorDash Takeout` *(incluye `order.online`)*, `Grubhub Delivery`, `Grubhub Takeout`.
  - **Regla Inquebrantable Toast:** Los GUIDs de *Dining Options* cambian en cada una de las 15 instancias de tienda; jamás se hardcodean.
- **Revenue Centers:** Ruta ToastWeb `Front of house → Service areas & tables → Revenue centers`. Segmentan ventas por área física, mesa o terminal específica (ej. *Front Counter*, *Drive-Thru*, *Kiosk*, *Online/3PD*).

---

## 6. Pagos, Propinas, Descuentos, Cortesías, Motivos de Cancelación/No-Sale, Cajones y Cierre del Día (X/Z)

### 6.1 Pagos, Propinas e Impuestos Marketplace `[VERIFICADO CÓDIGO / PRODUCCIÓN TEG]`
Según `lib/toast-accounting.ts` (reemplazo productivo de *Cohesion*, `$450/mes` ahorrados) y `lib/toast-api.ts`:
- **Formas de Pago Activas en Toast:**
  - `CASH` (Efectivo)
  - `CREDIT` (Visa, Mastercard, Amex, Discover, Apple Pay, Google Pay — con desglose de `originalProcessingFee` y deducciones `mcaRepaymentAmount` contra cuenta `12100`)
  - `OTHER` / *Alternate Payment Types*: **`EBT`** (CalFresh RMP), **`Uber Eats`**, **`DoorDash`**, **`Grubhub`** (y cuentas especiales como futuras integraciones propias)
  - `GIFTCARD` (Activación/recarga = ingreso diferido `deferred`; redención = pasivo aplicado)
- **Estados de Pago Excluidos Obligatoriamente (`INVALID_PAYMENT_STATUSES`):** `DENIED`, `FAILED`, `VOIDED`, `OPEN`, `CANCELLED`, `PROCESSING_VOID`, `ERROR`, `REVERSED`.
- **Propinas (`Tips`):** Las propinas de tarjeta (`tipAmount` en pagos `CREDIT`) se contabilizan como `Tips/Grat Payable` (cuenta `12100`) y en Toast Online actualmente solo 2 tiendas (`LA Broadway #5` y `Norwalk #12`) tienen `ccTip: true` mientras 13 tienen `ccTip: false`.
- **Impuestos Marketplace:** Separación contable estricta entre `Sales Tax` recaudado por Tacos Gavilan, `Marketplace Facilitator Tax` (retenido/remitido por DoorDash/Grubhub) y `Tax Paid by Uber`.

### 6.2 Descuentos, Cortesías (*Comps*), Motivos de Void y No-Sale `[VERIFICADO CÓDIGO / PRODUCCIÓN TEG + REFERENCIA OFICIAL]`
- **Auditoría de Descuentos en Tacos Gavilan (`/admin/auditoria-descuentos`, tabla `sales_discounts_log`):**
  - Registra `discount_name`, `discount_amount`, `approver_name` (gerente autorizador), `server_name` (cajero) y `order_id`.
  - Incluye descuentos de cortesía/gerencia (*Comps*), descuentos de empleados, promociones y el mayor rubro recurrente: **`Cash Reward` (Toast Loyalty — `2,005` canjes / `$9,283.04/mes`)**.
- **Motivos de Cancelación (*Void Reasons*) — `[REFERENCIA OFICIAL TOASTWEB]`:**
  - Ruta ToastWeb: `Finance → Related → Settings → Void reasons`.
  - Al tener al menos un motivo activo, el POS obliga al cajero/gerente (permiso `3.31 Void/Refund Payments – Same Day`) a seleccionar el motivo y registrar si hubo **Merma / Desperdicio (*Waste / Made?*)**.
- **Motivos de Apertura Sin Venta (*No-Sale Reasons*) — `[REFERENCIA OFICIAL TOASTWEB]`:**
  - Ruta ToastWeb: `Finance → Related → Settings → No sale reasons` (ej. *Cambio / Make Change*, *Conteo de Caja / Count Cash*, *Retiro a Caja Fuerte / Safe Drop*). Dispara apertura RJ12 con registro auditable de usuario/gerente.

### 6.3 Ciclo de Vida del Cajón de Efectivo, Shift Review y Close Out Day (Reportes X / Z) `[VERIFICADO CÓDIGO / PRODUCCIÓN TEG + REFERENCIA OFICIAL]`
- **Movimientos de Efectivo en Toast (`cashmgmt/v1/entries` y `deposits` en `lib/toast-accounting.ts`):**
  - **`PAY_OUT` (*Paid Out*):** Salida de efectivo de caja para compras menores/proveedores, ligada a `payoutReasons` (default contable: `COGS-Materials and Supplies`) + comentario obligatorio.
  - **`CASH_IN` / `PAID_IN` / `PAY_IN`:** Ingreso de fondo o reposición de cambio al cajón.
  - **`CASH_OUT`:** Retiro de efectivo / sangría hacia caja fuerte (*Safe Drop*).
  - **`TIP_OUT`:** Pago de propinas en efectivo al cierre del turno.
  - **`Deposits` (`cashmgmt/v1/deposits`):** Depósito bancario / de bóveda registrado al final del día.
- **Shift Review vs. Close Out Day (Reportes X y Z):**
  - **Shift Review (Corte X / Revisión de Turno):** Ejecutado por cada cajero al final de su turno para declarar propinas, cuadrar efectivo esperado (*Expected Cash* / arqueo ciego) y cerrar su gaveta antes de salir.
  - **Close Out Day (Corte Z / Cierre del Día):** Ejecutado por gerencia (o automáticamente por Toast al cambio de día laboral — en Tacos Gavilan configurado a las **`05:59 AM` → `06:00 AM PT`**, en lugar del default 4:00 AM ET) para capturar lotes de tarjetas, cerrar cheques pendientes, fichar salida automática a empleados olvidados e imprimir el **Z Report** en la impresora de recibos.
  - **Regla Contable Step 11 (Órdenes Abiertas / Desbalanceadas):** Si al cerrar el día queda una orden sin cerrar o con `paymentStatus !== 'CLOSED'` (ej. incidente real Huntington Park `#419`), el importe no cobrado se contabiliza en cuenta `12049 (Deposit Sales Collected & Open Orders)` y reduce el *Expected Cash* para mantener el cuadre contable al centavo mientras se alerta a gerencia.
  - **Reembolsos de Fechas Cruzadas (*Cross-Date Refunds*):** Un reembolso ejecutado hoy sobre un *Party Tray* pagado días atrás se deduce de las ventas netas del día del reembolso (`/orders/v2/payments?refundBusinessDate`).

---

## 7. Personal (*Labor*), Puestos (*Jobs*), Permisos, Reloj Checador y Leyes de Descansos de California

### 7.1 Puestos, Permisos Numéricos y Reloj Checador en Toast `[VERIFICADO CÓDIGO / PRODUCCIÓN TEG + REFERENCIA OFICIAL]`
- **Estructura en ToastWeb (`Team → Settings → Jobs`):** Cada empleado puede tener múltiples puestos (`jobReferences`) con tarifas salariales por puesto (`wageOverrides`) y asignación multi-tienda (`store_ids` sincronizados en `toast_employees` y `toast_jobs`).
- **Códigos Clave de Permisos Toast (`Permission Reference Numbers`):**
  - `1.3` — *Kitchen Display System Mode* (cambiar dispositivo a modo KDS)
  - `3.31` — *Void/Refund Payments – Same Day* (anular/reembolsar pagos del mismo día)
  - `4.1` — *Sales Reports* (acceso a reportes financieros de ventas)
  - `4.2` — *Menu Reports* (acceso a PMIX y lista de artículos 86)
  - `4.5` — *Edit Full Menu* (editar menús, precios e inventario masivo)
  - `5.2` — *Inventory & Quantity* (actualizar stock/86 en POS y ToastWeb)
  - `6.6` — *Restaurant Operations Setup* (UI Options, auto-logout, pantalla de login)
  - `7.4` — *Device Setup* (configuración de rol KDS/POS/Expediter en la terminal física)
- **Auto-Clockout Nocturno de Toast (Trampa Operativa Real):** Toast ejecuta un cierre automático de ponchadas abiertas entre **`05:50 AM` y `06:05 AM PT`** al finalizar el día laboral; si un empleado olvidó checar salida, Toast genera una salida artificial en ese horario (ya mitigada en nuestro cruce contra RONOS).

### 7.2 Cumplimiento de Leyes de Comida y Descanso de California (`California Labor Code § 512`) `[VERIFICADO CÓDIGO / PRODUCCIÓN TEG + REFERENCIA OFICIAL]`
En California, las multas por incumplimiento de descanso (*Meal/Rest Break Premium Pay*) cuestan **1 hora adicional de salario** por violación. Así opera hoy en Tacos Gavilan (Toast Time & Attendance + **RONOS / Cingular HR** + Manual `NHP TEG SPANISH.pdf` en `lib/ronos-attendance-policy.ts`):
1. **Primer Descanso de Comida (*Meal Break*, No Pagado — `30 minutos` ininterrumpidos):**
   - Obligatorio en turnos **> 5.0 horas**; debe iniciar **antes de terminar la 5.ª hora** (`≤ 4h 59m`).
   - **Renuncia (*Meal Waiver*):** Solo válida por acuerdo mutuo si el turno es entre **5.0 y 6.0 horas**.
   - **Segundo Descanso de Comida:** Obligatorio en turnos **> 10.0 horas** (renunciable si el turno ≤ 12h y no se renunció al primero).
   - **Política Interna Tacos Gavilan (`NHP`):** Tiempo oficial autorizado = `30 min`; se alerta `MEAL_PENALTY_SHORT` (`< 30.0 min`), `MEAL_PENALTY_LATE` (`> 5.0h`), `MEAL_PENALTY_MISSED` (turno `> 6.0h` sin lunch) y `LONG_LUNCH` (`> 30.0 min` — regla oficial estricta de `30 min` exactos).
2. **Descansos Pagados (*Rest Breaks* — `10 minutos`):**
   - Obligatorios a razón de `10 min` por cada **4 horas** (o fracción mayor a 3.5h); un turno de 8 horas requiere **dos descansos pagados de 10 minutos** (`breaks[].paid = true` en Toast).
3. **Puntualidad y Auditoría Doble Toast ↔ RONOS (`lib/ronos-attendance-policy.ts`):**
   - Margen estricto de entrada: **`±3 minutos`** (`≤ -4 min` Entrada Temprana No Autorizada, `≥ +4 min` Tardanza), con exención inteligente por llamado gerencial (*callback/rush*).
   - **Brecha actual de Toast:** Hoy los empleados de Tacos Gavilan tienen que **checar en dos sistemas** (Toast POS para operar caja/labor + reloj biométrico/foto RONOS para nómina Cingular HR), generando discrepancias (`REPAIR_RONOS_PUNCH`). **Gavilan POS** unifica el reloj checador con foto en cámara frontal + bloqueo preventivo de 5.ª hora directo en caja + sincronización nativa con RONOS/Planificador!

---

## 8. Pedidos Online, Inyección Directa 3PD (Uber Eats / DoorDash / Grubhub), Lealtad, Gift Cards y Reportes

### 8.1 Pedidos Online y Delivery Propio vs. Plataformas 3PD `[VERIFICADO TOASTWEB TACOS GAVILAN]`
- **Realidad Financiera 3PD (últimos 30 días en producción, `delivery_platform_orders`):**
  - **Uber Eats Delivery:** `17,749` órdenes | `$497,226.93` subtotal | `-$103,681.35` comisión (**`~20.85%`**).
  - **DoorDash Delivery:** `17,653` órdenes | `$460,867.55` subtotal | `-$109,325.08` comisión (**`~23.83%`**).
  - **Grubhub:** `1,202` órdenes | `$36,629.34` subtotal | `-$8,523.41` comisiones/fees (**`~23.27%`**).
  - **Total fugado en comisiones 3P:** **`~$219,000+ USD / mes`** (**`>$2.6 Millones USD / año`**).
- **DoorDash Online Ordering / Storefront (`order.online`):**
  - Integrado en ToastWeb bajo `Home → My Integrations → DoorDash Online Ordering` (`toast_dd_online_ordering_locations.png`, **`15 location(s) selected`** con permisos *Read menu, Read stock, Read order, Read digital schedule, Read restaurant config, Void placed orders/payments/items, Write order information*).
  - Genera `~$12,515/semana` (`91%` Pickup, `9%` Delivery) usando el menú de precio de tienda (`In Store Menu`, `$2.29`), con `0%` comisión Marketplace, pero **`0.0%` de integración con Toast Loyalty**.
- **Toast Online Ordering & Toast Delivery Services (TDS) — Homologado `15/15` el `2026-12-03`:**
  - `enabled: true` y `scheduling: true` en las **15/15 tiendas** (`order.toasttab.com/online/<slug>`). Sin cargo de `$0.99` al cliente (eliminado por Toast en 2023).
  - **TDS estandarizado 15/15** únicamente con **`DoorDash Drive`** (prohibido *Uber Direct*), mínimo de orden **`$15.00 USD`** (`Approval Mode = RULES`, rechazo automático `<$15`), `cash: false`, `ccSameDay: true`, `ccFuture: true`, tarifas al cliente **`$5.99`** (`≥0 mi`) + **`$1.75`** (`>6 mi`).
  - **Antecedente crítico de seguridad (Basecamp 2025):** Toast Online sufrió ataques de spam/contracargos (*chargebacks*) en 2025; cualquier retorno masivo a Checkout propio debe incluir protección **3DS / AVS / CVV + límites anti-abuso**.
- **Inyección Directa 3PD al KDS y Throttling `[REFERENCIA OFICIAL TOASTWEB]`:**
  - Ruta ToastWeb: `Takeout & delivery → Ordering setup → Online Ordering` / `Availability → Online ordering`.
  - Exige designar un **Auto-Firing Device** (terminal POS fija conectada por **Ethernet** y siempre encendida: `Setup → Device Setup → Order Auto Firing`). Si esa terminal se apaga, las órdenes 3P se atascan en *Orders Hub* sin llegar a cocina.
  - Soporta **Snooze/Pause** por canal (Uber/DD/GH) y **Throttling** (limitar/espaciar órdenes ASAP durante picos).
  - **Quick Win gratuito sin activar hoy en ToastWeb:** `Takeout & delivery → Configure QR Code on third-party app printed receipts (BETA)` para imprimir cupones de conversión directa en bolsas de Uber/DoorDash.

### 8.2 Programa de Lealtad (`Toast Loyalty`) y Tarjetas de Regalo (`Gift Cards`) `[VERIFICADO TOASTWEB TACOS GAVILAN]`
- **`Tacos Gavilan Loyalty Rewards`** (`Restaurant Set ID: 100000005949008214`, compartido en **15/15 sucursales**):
  - **`51,695` miembros activos** (`+45/día`), **`2,005` canjes/mes** (`$9,283/mes`, `~$111K/año`), retención a 30 días del **`33%` vs `17%`** en no-miembros (ROI bruto **`16.1x`**).
  - Regla: **`1 punto = $1 USD`**, canje al llegar a **`50 puntos = $3.00 USD`** (`6% cashback` = `$0.06/pt`, tope observado `$30.00`).
  - Bonos activos: **`Sign-up bonus = 25 pts ($1.50)`** + **`2x puntos` en Toast Online Takeout**. Apagados actualmente: *Birthday treat* y *Day & time bonus*. Alertas de fraude (`>3` acumulaciones/día) hacia `Erick@tacosgavilan.com`.
  - **Lock-in de Toast:** Toast **bloquea la API de Loyalty (`/loyalty/v1/accounts` → `HTTP 404`)** a clientes propios; solo la abre a socios enterprise. Al migrar a Gavilan POS, se deberá exportar la base de `51,695` teléfonos/saldos de Toast Loyalty e importarlos a `gavilan_pos_loyalty_accounts` para no perder ni un solo cliente recurrente!
- **Gift Cards:** Grupo compartido 15/15 tiendas (físicas + e-Gift Cards). Al migrar a Gavilan POS, se debe exportar el reporte de *Gift Card Liability / Balances* activos en Toast para honrar el 100% de saldos vigentes de clientes.

### 8.3 Paneles de Reportes en ToastWeb (`Reports`) vs. Ecosistema TEG `[REFERENCIA OFICIAL TOASTWEB + PRODUCCIÓN TEG]`
| Reporte en ToastWeb (`Reports → ...`) | Qué Muestra en ToastWeb | Reemplazo Actual en TEG System |
| :--- | :--- | :--- |
| **Weekly Overview / Sales Summary** (`Reports → Sales → Sales summary`, filtro `Source`) | Ventas netas, brutas, impuestos, propinas, descuentos, desglose por canal/3P y horas | ✅ Superado en `/dashboard`, `/ventas`, `/ventas/reportes`, `/tv` |
| **Product Mix (PMIX)** (`Reports → Menus → Product mix`) | Ranking y cantidades vendidas por ítem, grupo y modificador | ✅ Superado en `/admin/food-cost` + `pmix_daily_cache` + recetas teóricas |
| **Cash Activity / Close Out Day / Z Report** | Entradas/salidas de gaveta, paid-outs, depósitos, expected cash | ✅ Superado en `/contabilidad` (Cohesion replacement) + `/caja-fuerte` |
| **Discounts / Voids / Comps** | Cortesías, anulaciones, aprobadores y cajeros | ✅ Superado en `/admin/auditoria-descuentos` (`sales_discounts_log`) |
| **Labor Summary / Time Entries / Breaks** | Horas regulares, OT/DT, costo laboral %, descansos perdidos | ✅ Superado en `/horarios`, `/descansos`, `/admin/ronos` |
| **Kitchen / Speed of Service / KDS Metrics** | Tiempos promedio de cumplimiento por estación | ✅ Superado en `/drive-thru` (HME ZOOM Nitro style) + futuro Gavilan KDS |

---

## 9. Catálogo de Evidencia Visual (Capturas Reales de ToastWeb de Tacos Gavilan)

Todas las capturas auténticas de la instancia ToastWeb de Tacos Gavilan fueron verificadas visualmente y copiadas al directorio de evidencia de este inspector (`C:\Users\pedro\.gemini\antigravity\brain\1ffcbd1e-7f25-4e2c-ada7-85626a54f824\toastweb_proofs\`):

- `Screenshot: C:\Users\pedro\.gemini\antigravity\brain\1ffcbd1e-7f25-4e2c-ada7-85626a54f824\toastweb_proofs\proof_1_in_store_menu.png | ToastWeb sidebar completo y In Store Menu (17 grupos)`
- `Screenshot: C:\Users\pedro\.gemini\antigravity\brain\1ffcbd1e-7f25-4e2c-ada7-85626a54f824\toastweb_proofs\proof_2_in_store_drinks.png | ToastWeb In Store Drinks y lista de 10 menús`
- `Screenshot: C:\Users\pedro\.gemini\antigravity\brain\1ffcbd1e-7f25-4e2c-ada7-85626a54f824\toastweb_proofs\proof_3_breakfast.png | ToastWeb Breakfast compartido POS, Storefront, DoorDash y Uber`
- `Screenshot: C:\Users\pedro\.gemini\antigravity\brain\1ffcbd1e-7f25-4e2c-ada7-85626a54f824\toastweb_proofs\proof_4_3rd_party_menu.png | ToastWeb 3rd Party Menu activo en DoorDash y Uber`
- `Screenshot: C:\Users\pedro\.gemini\antigravity\brain\1ffcbd1e-7f25-4e2c-ada7-85626a54f824\toastweb_proofs\proof_5_in_store_15_locations_dropdown.png | Selector multi-tienda de 15 sucursales en ToastWeb`
- `Screenshot: C:\Users\pedro\.gemini\antigravity\brain\1ffcbd1e-7f25-4e2c-ada7-85626a54f824\toastweb_proofs\toast_dd_online_ordering_locations.png | Integración DoorDash Online Ordering y permisos ToastWeb`

---

## 10. Cruces Directos para `@toast-gap-architect` y `@toast-api-auditor`

1. **Cruce con `@toast-api-auditor` (`docs/toast-teardown-api-audit.md`):**
   - Cuando finalice el sondeo de solo lectura en vivo sobre `#14 Lynwood` y `#6 LA Central`, cruzar en el blueprint maestro los valores exactos devueltos por `/config/v2/prepStations` (estaciones reales de KDS Drive-Thru), `/config/v2/printers`, `/config/v2/voidReasons`, `/config/v2/noSaleReasons`, `/config/v2/payoutReasons`, `/config/v2/discounts`, `/config/v2/taxRates` y `/menus/v2/menus` (grupos de pre-modificadores reales).
2. **Prioridades Críticas que Debe Absorber `@toast-gap-architect` en el Blueprint "Superar a Toast":**
   - **Drive-Thru 2-KDS Real (`DT_WINDOW` + `DT_PREP`):** Superar el modelo genérico de Expediter de Toast con cola de vehículos, *Pull Forward*, progreso ítem-por-ítem en vivo y `ALL DAY` agrupado por carne/platillo.
   - **Migración Cero-Pérdida de Activos de Toast:** Plan obligatorio para exportar los **`51,695` miembros de Toast Loyalty** y los **saldos abiertos de Gift Cards** antes de desconectar cualquier tienda (contrato Toast actual vence **`Nov 15, 2027`** — revisar cláusulas de salida anticipada / piloto por tienda).
   - **Fin de la Doble Ponchada + Escudo California AB 1228 / §512:** Reloj checador con foto + alertas preventivas de 5.ª hora directo en caja POS integradas a RONOS.
   - **Precios por Canal sin 10 Menús Duplicados:** Reemplazar los 10 menús clonados de Toast por un catálogo único con *Price Books* por canal y horario (*Taco Tuesday*, *Breakfast*, *3PD*).
   - **Zero Silent KDS Drops:** Evitar para siempre el bug de Toast donde un canal nuevo (*Toast Delivery Services* / *Uber* / *DoorDash*) imprime recibo pero queda invisible en el KDS — en Gavilan KDS todo canal activo se enruta por defecto con alerta visual si alguna estación queda sin filtro.

---

## 11. Checklist de Verificación en Vivo (5 Minutos — Solo Lectura) `[PENDIENTE VERIFICACIÓN PESTAÑA EN VIVO]`

Cuando Carlos abra su sesión de ToastWeb dentro del navegador integrado de Antigravity (100% solo lectura, cero ediciones), los únicos puntos pendientes de confirmación visual directa en pantallas internas de ToastWeb son:
1. **`Kitchen → Kitchen and ticket setup` (`#6 LA Central` y `#14 Lynwood`):** Confirmar si *Two-Level Fulfillment* y *Sequenced Expediter Fulfillment* están actualmente en `ON` o `OFF`, y los minutos exactos de umbrales amarillo/rojo configurados en el KDS físico.
2. **`Device Hub` (`#6 LA Central` y `#14 Lynwood`):** Inventario exacto de cantidad de `Toast Flex`, `Elo`, `Kiosks`, `KDS`, `CFD`, `TP200` y `TM-L90` activos por tienda + estado exacto de `Screen Timeout` y `Auto-Firing Device`.
3. **`Front of house → Order screen setup → UI options`:** Confirmar si *Auto Switch User* está activo después de enviar/cobrar y si la caja exige PIN por transacción.
4. **`Finance → Settings → Void reasons / No sale reasons`:** Capturar la lista exacta visible en UI (complementando lo que `@toast-api-auditor` ya extraerá vía API).
5. **`Toast account → Subscriptions` (en 1 tienda con Kiosco como `#8 Hollywood` y 1 con Drive-Thru como `#6 LA Central`):** Confirmar el desglose exacto línea por línea de licencias de hardware/software por tienda (censurando método de pago/cuenta bancaria).
