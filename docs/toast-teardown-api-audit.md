<!--
@module docs/toast-teardown-api-audit
@description Auditoría técnica exhaustiva (100% READ-ONLY / solo lectura) de la API oficial de Toast POS
en producción contra las 15 sucursales de Tacos Gavilan, con inmersión profunda en Lynwood (#14),
LA Central (#6 — Drive-Thru) y Rialto (#1 — No Drive-Thru). Documenta alcances OAuth reales,
arquitectura Drive-Thru 2-KDS, ruteo de estaciones de preparación, menús/modificadores/pre-modificadores,
descuentos/anulaciones/efectivo/turnos y esquemas JSON reales de órdenes y tiempos de cocina.
@businessRules
- 100% READ-ONLY: únicamente llamadas HTTP GET a Toast API (aparte del login OAuth estándar) y lectura explícita de columnas escalares en Supabase (`ywwwdcvgfculqmcfkihq`).
- Cero secretos, tokens, llaves ni datos personales (PII) de empleados o clientes.
- Marca oficial: Tacos Gavilan (moneda exclusiva USD; nombres oficiales con entrecalles para clientes en LA #5/#6/#7).
- Día laboral oficial (`America/Los_Angeles`): 06:00 AM a 05:59 AM (`closeoutHour: 6` verificado en las 15 tiendas).
@dataFlow
- `probe-toast-readonly.ts` -> Supabase `public.stores` (15 tiendas) + Toast API (`ws-api.toasttab.com`) -> `docs/toast-teardown-api-audit.md` -> insumo directo para `@toast-gap-architect`, `@kds-terminal` y `@coordinator`.
@notes
- Ejecutado el 2026-12-03 (PT) contra producción real con `dns.setDefaultResultOrder('ipv4first')`, ejecución secuencial, `AbortSignal.timeout(20000)` y 0 mutaciones.
-->

# Auditoría Profunda de la API Real de Toast POS — Tacos Gavilan (100% Read-Only)

**Empresa:** Tacos Gavilan  
**Moneda:** USD (`$`)  
**Zona Horaria Operativa:** `America/Los_Angeles` (Día laboral / *Business Date*: `06:00 AM` a `05:59 AM`, confirmado en Toast `closeoutHour: 6` en las 15 sucursales)  
**Fecha de Ejecución en Producción:** 2026-12-03 (hora del Pacífico)  
**Script de Sondeo (*Probe Script* — solo lectura):** `C:\Users\pedro\.gemini\antigravity\brain\2285665a-cb6b-42a6-992a-6e1de62d7690\scratch\probe-toast-readonly.ts`  
**Base de Datos Consultada:** Supabase `teg-tacos-gavilan` (`ywwwdcvgfculqmcfkihq`, proyección explícita de columnas escalares únicamente, cero `SELECT *`)  
**Host Toast API:** `https://ws-api.toasttab.com` (únicamente `POST /authentication/v1/authentication/login` + `GET` en todos los recursos)

---

## 1. Resumen Ejecutivo y Permisos Reales del Cliente OAuth (*JWT Scopes*)

Al decodificar únicamente los metadatos no secretos del *JWT* (*JSON Web Token* / token de acceso) emitido por `https://toast-pos.toasttab.auth0.com/` para el cliente máquina (`TOAST_MACHINE_CLIENT`, audiencia `https://toast-services-api/`), se verificaron los **13 permisos (*scopes*) exactos de solo lectura** concedidos a Tacos Gavilan:

| Scope OAuth Concedido | API / Dominio Toast que Desbloquea | Estado en Producción |
| :--- | :--- | :--- |
| `restaurants:read` | `/partners/v1/restaurants` y `/restaurants/v1/restaurants/{guid}` | **ACTIVO (HTTP 200)** |
| `config:read` | `/config/v2/*` (diningOptions, printers, taxRates, discounts, voidReasons, noSaleReasons, payoutReasons, preModifierGroups, breakTypes, cashDrawers, etc.) | **ACTIVO (HTTP 200)** |
| `kitchen:read` | `/kitchen/v1/published/prepStations` y `/kitchen/v1/export/itemFulfillments` | **ACTIVO (HTTP 200 / 204)** |
| `menus:read` | `/menus/v2/menus` (arquitectura completa de menús, modificadores, pre-modificadores y ruteo KDS) | **ACTIVO (HTTP 200)** — *Nota: `/menus/v3/menus` responde HTTP 403 (`code: 10010`)* |
| `orders:read` | `/orders/v2/ordersBulk`, `/orders/v2/orders/{guid}`, `/orders/v2/payments` | **ACTIVO (HTTP 200)** |
| `cashmgmt:read` | `/cashmgmt/v1/entries`, `/cashmgmt/v1/deposits` | **ACTIVO (HTTP 200)** |
| `labor:read` | `/labor/v1/jobs`, `/labor/v1/timeEntries` | **ACTIVO (HTTP 200)** |
| `labor.employees:read` | `/labor/v1/employees` *(no consultado en esta auditoría para mantener cero PII)* | **CONCEDIDO (no sondeado)** |
| `stock:read` | `/stock/v1/inventory` (control de agotados / *86*) | **ACTIVO (HTTP 200, 0 registros rastreados)** |
| `packaging:read` | `/packaging/v1/published/packagingConfig` (preferencias de utensilios/empaque) | **ACTIVO (HTTP 200, `enabled: false`)** |
| `digital_schedule:read` | `/ordermgmt-config/v1/published/orderingSchedule` (horarios digitales y feriados 2026–2027) | **ACTIVO (HTTP 200)** |
| `delivery_info.address:read` | Dirección y coordenadas en `order.deliveryInfo` | **ACTIVO (redactado como PII)** |
| `guest.pi:read` | Datos de cliente en `check.customer` *(redactado estrictamente como PII)* | **CONCEDIDO (redactado)** |

### Scopes Faltantes / Bloqueados en Toast (Barreras de Plataforma)
- **Escritura bloqueada (`HTTP 403 / code 10010`)**: Sin `orders:write`, sin `orders.prices:read`, sin `menus.v3` (`/menus/v3/menus` devuelve `403`), sin `stock:write`, sin API pública de Loyalty (51,695 miembros atrapados en Toast) ni Gift Cards ni webhooks de *KDS bump* (marcado de comanda lista).
- **Conclusión estratégica**: Toast entrega visibilidad contable/estructural en lectura, pero mantiene un **candado cerrado** (*walled garden*) sobre cotización, creación de órdenes, KDS en vivo y lealtad — justificando plenamente el reemplazo integral con **Gavilan POS + KDS + Guardian**.

### Top 7 Hallazgos Críticos de Producción Real
1. **Arquitectura Real Drive-Thru 2-KDS Confirmada en las 15 Tiendas**: Exactamente **6 sucursales tienen Drive-Thru activo** (`#3 West Covina`, `#6 LA Central`, `#10 La Puente`, `#12 Norwalk`, `#14 Lynwood`, `#15 South Gate`). En el menú real (`menus/v2`), **`288` platillos** están etiquetados simultáneamente con **DOS Prep Stations** (`Dine In: KDS 1` + `Drive Thru: KDS 2`), mientras que las bebidas van a `Drinks: KDS 2` (incluida en *Expediter* en las 6 tiendas DT).
2. **Huella Digital de Dispositivos (*Hardware Fingerprinting*) en Órdenes Reales**: En `ordersBulk`, `createdDevice.id` vs `lastModifiedDevice.id` demuestra que en LA Central #6 operan **2 terminales POS de Drive-Thru distintas** (`24303c971973bca7` y `e1db59f7b85220fb`) que envían hacia **KDS 2 (`b25a440a17af1bd`)**, separada físicamente de **KDS 1 (`a343c6384c67497c`)** para mostrador y 3PD.
3. **Cronología Real del Drive-Thru (Envío a Cocina Antes de Cobrar + Cuello de Botella de Toast)**: En órdenes reales de LA Central #6 (`#686`, `#688`, `#745`), la comanda se abre al ordenar (`openedDate`), permanece **2.5 a 7.5 minutos abierta sin enviar** antes de dispararse a KDS (`createdDate`), luego se cobra en ventanilla **20 a 90 segundos después** (`paidDate`) y finalmente KDS 2 hace *bump* **1.5 a 2.5 minutos después** (`selection.modifiedDate`, `fulfillmentStatus: "READY"`). Toast **carece** de enum `DRIVE_THRU` (hackeado como `behavior: "DINE_IN"`), carece de cola de autos, descripción de vehículo y *Pull-Forward* (estacionar auto).
4. **Hack de 5 Platillos Falsos `------- Taco Separator-------`**: Porque Toast KDS no agrupa por platos (`Plato 1 / Plato 2`), Tacos Gavilan creó 5 artículos ficticios en `Tacos (In Store)` con `kitchenName: "-------"` y `":)"` solo para separar órdenes en pantalla.
5. **Pre-Modificadores Reales en Español**: Los 2 grupos reales activos en Toast son **`No/Poco/Sep/Solo`** (`No`, `Poco`, `Separado`, `Solo`) y **`Con/Extra/Poco`** (`Extra`, `Poco`, `Con`), todos en `displayMode: "PREFIX"` y `$0`, pero solo conectados a **6 de 241 grupos de modificadores** (2.5%) — obligando a mantener cientos de opciones estáticas duplicadas (`No Queso`, `Poco Queso`, `Poco Carne`).
6. **Brecha Legal Crítica en Descansos de California (`/config/v2/breakTypes`)**: Tanto `LUNCH` (30 min sin goce) como `BREAK` (10 min pagados) están configurados con **`trackMissedBreaks: false`**, **`enforceMinimumTime: false`** y **`trackBreakAcknowledgement: false`** en Lynwood #14 y LA Central #6 — cero protección contra penalidades de 1 hora bajo California Labor Code §226.7/§512.
7. **Brecha de Control de Efectivo y Anulaciones**: En 1 solo día en LA Central #6 hubo **56 aperturas `NO_SALE`** y en Lynwood #14 **23 `NO_SALE`**, **100% con `approverOrShiftReviewSubject: null`** (sin PIN de gerente), **0 retiros a caja fuerte (`CASH_OUT`/drops)**, **0 depósitos** y anulaciones reales de artículos (`#745 Medium Piña`) con `voidReason: null`. Además, **`/stock/v1/inventory` tiene 0 artículos rastreados** (el módulo 86 de Toast no se usa).

---

## 2. Matriz Maestra de las 15 Sucursales (Supabase `public.stores` + Toast API en Vivo)

Consulta verificada contra `public.stores` (`id, name, code, external_id, phone, is_active`) cruzada con `GET /partners/v1/restaurants`, `GET /restaurants/v1/restaurants/{guid}`, `GET /config/v2/diningOptions`, `GET /kitchen/v1/published/prepStations`, `GET /config/v2/taxRates` y `GET /config/v2/printers`:

| # | Nombre Interno (`public.stores`) | Nombre Oficial Cliente (*Customer-Facing*) | Código | Toast Restaurant GUID | Drive-Thru Activo | Tasa CDTFA Viva (`isDefault`) | Cierre Día (`closeoutHour`) | Prep Time TO / Del | Prep Stations | Impresoras | Dining Options |
| :-: | :--- | :--- | :---: | :--- | :---: | :---: | :---: | :---: | :-: | :-: | :-: |
| **1** | **Rialto** | Rialto | `RIALTO` | `acf15327-54c8-4da4-8d0d-3ac0544dc422` | No *(Temp)* | **7.75%** | 6:00 AM | 5m / 50m | 9 | 8 | 24 |
| **3** | **West Covina** | West Covina | `WCOVINA` | `5f4a006e-9a6e-4bcf-b5bd-7f5e9d801a02` | **SÍ** | **10.25%** | 6:00 AM | 5m / 35m | 6 | 7 | 18 |
| **4** | **Azusa** | Azusa | `AZUSA` | `e0345b1f-d6d6-40b2-bd06-5f9f4fd944e8` | No *(Temp)* | **11.25%** | 6:00 AM | 5m / 50m | 6 | 5 | 18 |
| **5** | **LA Broadway** | **Los Ángeles (Vernon y Broadway)** | `LABROADWY` | `475bc112-187d-4b9c-884d-1f6a041698ce` | No *(Temp)* | **10.25%** | 6:00 AM | 5m / 35m | 6 | 5 | 19 |
| **6** | **LA Central** | **Los Ángeles (Central y Washington)** | `LACENTRAL` | `8685e942-3f07-403a-afb6-faec697cd2cb` | **SÍ** | **10.25%** | 6:00 AM | 5m / 35m | 7 | **10** | 20 |
| **7** | **Slauson** | **Los Ángeles (Slauson y Broadway)** | `SLAUSON` | `9625621e-1b5e-48d7-87ae-7094fab5a4fd` | No *(Temp)* | **10.25%** | 6:00 AM | 5m / 35m | 6 | 5 | 18 |
| **8** | **Hollywood** | Hollywood | `HOLLYWOOD` | `5fbb58f5-283c-4ea4-9415-04100ee6978b` | No *(Temp)* | **10.25%** | 6:00 AM | 5m / 35m | 6 | 8 *(3 Kiosks)* | 18 |
| **9** | **Santa Ana** | Santa Ana | `SANTAANA` | `3c2d8251-c43c-43b8-8306-387e0a4ed7c2` | No *(Temp)* | **9.25%** | 6:00 AM | 5m / 35m | 6 | 5 | 18 |
| **10** | **La Puente** | La Puente | `LAPUENTE` | `3a803939-eb13-4def-a1a4-462df8e90623` | **SÍ** | **10.75%** | 6:00 AM | 5m / 35m | 6 | 7 | 18 |
| **11** | **Huntington Park** | Huntington Park | `HPARK` | `47256ade-2cd4-4073-9632-84567ad9e2c8` | No *(Temp)* | **11.00%** | 6:00 AM | 5m / 35m | 6 | 5 | 18 |
| **12** | **Norwalk** | Norwalk | `NORWALK` | `42ed15a6-106b-466a-9076-1e8f72451f6b` | **SÍ** | **11.00%** | 6:00 AM | 5m / 50m | 7 | 7 | 19 |
| **13** | **Bell** | Bell | `BELL` | `a83901db-2431-4283-834e-9502a2ba4b3b` | No *(Temp)* | **10.25%** | 6:00 AM | 5m / 35m | 6 | 5 | 18 |
| **14** | **Lynwood** *(Piloto)* | Lynwood | `LYNWOOD` | `80a1ec95-bc73-402e-8884-e5abbe9343e6` | **SÍ** | **11.25%** | 6:00 AM | 5m / 35m | 6 | 7 | 19 |
| **15** | **South Gate** | South Gate | `SOUTHGATE` | `95866cfc-eeb8-4af9-9586-f78931e1ea04` | **SÍ** | **11.25%** | 6:00 AM | 5m / 35m | 6 | 7 | 18 |
| **16** | **Downey** | Downey | `DOWNEY` | `b7f63b01-f089-4ad7-a346-afdb1803dc1a` | No *(Temp)* | **11.00%** | 6:00 AM | 5m / 35m | 6 | 5 | 20 |

> **Validación Fiscal CDTFA 100% Coincidente**: Todas las tasas en vivo de Toast `/config/v2/taxRates` coinciden exactamente con `docs/STORE_BRANCH_AND_TAX_MATRIX_2026-10-09.md`. En `#1 Rialto`, el `7.75%` está desglosado en 4 sub-tasas (`CA STATE 6.00%` + `CA COUNTY 0.25%` + `CA SPECIAL 0.50%` + `CA SPECIAL 1.00%`). **Alerta de código**: `app/api/gavilan-pos/overview/route.ts` actualmente tiene tasas hardcodeadas incorrectas (`8.75%` Rialto / `10.25%` Lynwood) y debe migrar a esta tabla oficial.

---

## 3. Matriz Completa de Endpoints Toast API Sondeados (39 Endpoints Read-Only)

Todos los endpoints se ejecutaron de forma secuencial (`concurrency = 1`, `AbortSignal.timeout(20000)`, `GET` exclusivo) contra **#14 Lynwood**, **#6 LA Central** y **#1 Rialto**:

| Endpoint Toast API (`GET`) | #14 Lynwood (HTTP / Conteo) | #6 LA Central (HTTP / Conteo) | #1 Rialto (HTTP / Conteo) | Notas Técnicas y Esquema |
| :--- | :---: | :---: | :---: | :--- |
| `/partners/v1/restaurants` | `200` (15 global) | `200` (15 global) | `200` (15 global) | Lista maestra de las 15 ubicaciones del grupo (`managementGroupGuid: b07c23a4...`) |
| `/config/v2/restaurants/{guid}` | `404` | `404` | `404` | **Ruta no válida** en Toast — usar `/restaurants/v1/restaurants/{guid}` |
| `/restaurants/v1/restaurants/{guid}` | `200` (8 bloques) | `200` (8 bloques) | `200` (8 bloques) | `general`, `urls`, `location`, `schedules`, `delivery`, `onlineOrdering`, `prepTimes`, `guid` |
| `/config/v2/diningOptions` | `200` (19) | `200` (20) | `200` (24) | Modalidades de servicio + `behavior` + flags `curbside`/`driveThru` |
| `/config/v2/prepStations` | `404` | `404` | `404` | **Movido por Toast** a Kitchen API v1 (`/kitchen/v1/published/prepStations`) |
| `/kitchen/v1/published/prepStations` | `200` (6) | `200` (7) | `200` (9) | **Fuente real de KDS y ruteo**: `printingMode`, `expoRouting`, `includeWithExpediter`, `kitchenPrinter` |
| `/kitchen/v1/export/itemFulfillments` | `204` | `204` | `204` | Autenticado OK (`kitchen:read`), sin archivo de exportación listo para ventana de 2h |
| `/packaging-config/v1/published/packagingConfig` | `404` | `404` | `404` | Prefijo correcto es `/packaging/v1/...` |
| `/packaging/v1/published/packagingConfig` | `200` (3 campos) | `200` (3 campos) | `200` (3 campos) | `{"enabled": false, "items": [], "guestMessage": null}` |
| `/ordermgmt-config/v1/published/orderingSchedule` | `200` (6 campos) | `200` (6 campos) | `200` (6 campos) | Horarios digitales `TAKE_OUT`, feriados 2022–2027, `scheduledOrderMaxDays: 14` |
| `/config/v2/printers` | `200` (7) | `200` (10) | `200` (8) | Solo expone `guid`, `entityType`, `name` (Toast oculta IP/MAC/modelo vía API) |
| `/config/v2/revenueCenters` | `200` (3) | `200` (6) | `200` (6) | Centros de ingreso (`Drive Thru`, `Dining Room`, `Online Orders`, `Kiosks`) |
| `/config/v2/salesCategories` | `200` (16) | `200` (16) | `200` (18) | Categorías contables de producto (`Tacos`, `Burritos`, `Cold Drinks`, etc.) |
| `/config/v2/taxRates` | `200` (4) | `200` (4) | `200` (8) | Tasa local `PERCENT` (`isDefault: true`) + 3 tasas `EXTERNAL` Marketplace Facilitator |
| `/config/v2/discounts` | `200` (20) | `200` (21) | `200` (28) | Catálogo completo de descuentos (`PERCENT`, `FIXED`, `OPEN_FIXED`, `BOGO`) |
| `/config/v2/serviceCharges` | `200` (2) | `200` (2) | `200` (3) | Tarifas de delivery (`$5.99`, `$1.75 >6 mi`) y auto-gratitud en Rialto |
| `/config/v2/voidReasons` | `200` (6) | `200` (6) | `200` (10) | Motivos de anulación (*Void Reasons*) |
| `/config/v2/noSaleReasons` | `200` (1) | `200` (1) | `200` (4) | Motivos de apertura de cajón sin venta (*No Sale*) |
| `/config/v2/payoutReasons` | `200` (1) | `200` (1) | `200` (8) | Motivos de salida de efectivo (*Paid Out*) |
| `/config/v2/alternatePaymentTypes` | `200` (6) | `200` (6) | `200` (9) | `DoorDash`, `Uber Eats`, `GrubHub`, `PostMates`, `EBT`, `Toast Cash` |
| `/config/v2/cashDrawers` | `200` (5) | `200` (5) | `200` (6) | Relación 1:1 `CashDrawer` -> `Printer` (disparo RJ12 vía impresora térmica) |
| `/config/v2/tables` | `200` (0) | `200` (0) | `200` (0) | 0 mesas (operación 100% servicio rápido / *QSR*) |
| `/config/v2/serviceAreas` | `200` (0) | `200` (0) | `200` (3) | 0 en #14/#6; 3 plantillas heredadas sin usar en #1 (`Patio`, `Bar`, `Dining Room`) |
| `/config/v2/preModifierGroups` | `200` (3) | `200` (3) | `200` (3) | `No/Poco/Sep/Solo`, `Con/Extra/Poco`, `Default Empty` |
| `/config/v2/breakTypes` | `200` (2) | `200` (2) | `200` (4) | `LUNCH` (30m unpaid) y `BREAK` (10m paid) — todos sin `enforceMinimumTime` |
| `/config/v2/tipWithholding` | `200` (0/empty) | `200` (0/empty) | `200` (obj) | Retención de propinas deshabilitada (`enabled: false, percentage: 0`) |
| `/config/v2/menus` | `200` (10) | `200` (10) | `200` (10) | Lista ligera de los 10 menús activos |
| `/config/v2/menuGroups` | `200` (237) | `200` (238) | `200` (237) | Incluye subgrupos e ítems archivados/duplicados por canal |
| `/config/v2/menuItems` | `200` (1000 cap) | `200` (1000 cap) | `200` (1000 cap) | Paginado; esquema más ligero que `/menus/v2/menus` |
| `/config/v2/modifierGroups` | `404` | `404` | `404` | **Nombre real en Config v2** es `/config/v2/menuOptionGroups` |
| `/config/v2/menuOptionGroups` | `200` (300) | `200` (300) | `200` (300) | Grupos de modificadores con `minSelections`, `maxSelections`, `options[]` |
| `/menus/v2/menus` | `200` (7 llaves raíz) | `200` (7 llaves raíz) | `200` (7 llaves raíz) | **Árbol completo publicado**: 10 menús, 905 ítems, 241 modGroups, 872 modOptions, `prepStations[]`, `preModifierGroupReferences` |
| `/menus/v3/menus` | **`403`** (`10010`) | **`403`** (`10010`) | **`403`** (`10010`) | Bloqueado por Toast (`You are not permitted to access this resource`) |
| `/stock/v1/inventory` | `200` (0) | `200` (0) | `200` (0) | Vacío — no se utiliza control de inventario/86 nativo de Toast |
| `/cashmgmt/v1/entries` *(hoy / ayer)* | `200` (16 / 29) | `200` (26 / 61) | `200` (18 / 13) | Eventos `NO_SALE`, `CLOSE_OUT_SHORTAGE`, `CLOSE_OUT_OVERAGE`, `CLOSE_OUT_EXACT` |
| `/cashmgmt/v1/deposits` *(hoy / ayer)* | `200` (0 / 0) | `200` (0 / 0) | `200` (0 / 0) | 0 depósitos registrados en Toast Cash Management |
| `/labor/v1/jobs` | `200` (10) | `200` (10) | `200` (10) | Catálogo de 10 puestos operativos (sin PII de empleados) |
| `/orders/v2/ordersBulk` *(muestra 2h)* | `200` (60) | `200` (60) | `200` (60) | Esquema completo nativo sin filtro `fields` (41 llaves en orden, 42 en selección, 34 en pago) |

---

## 4. Arquitectura Real de Cocina y Drive-Thru 2-KDS (`/kitchen/v1/published/prepStations`)

### 4.1 Mapa Completo de Estaciones de Preparación (*Prep Stations*) en las 15 Tiendas

Toast define cada estación de preparación con el siguiente esquema exacto (`entityType: "PrepStation"`):

```json
{
  "guid": "56acc716-081c-4b70-8288-26938755518d",
  "entityType": "PrepStation",
  "name": "Drive Thru: KDS 2",
  "printingMode": "OFFLINE_ONLY",
  "includeWithExpediter": true,
  "expoRouting": "SEND_TO_EXPO",
  "connectedPrepStations": [],
  "kitchenPrinter": null
}
```

#### Patrón Estándar en toda la Cadena (4 Estaciones KDS Base + Impresora Online)
1. **`Dine In: KDS 1`** (`printingMode: OFFLINE_ONLY`, `expoRouting: SEND_TO_EXPO`, `includeWithExpediter: true` en las 15 tiendas): Pantalla KDS principal de comedor/mostrador y comida de plataformas. Solo imprime en papel si la tableta KDS queda desconectada (`OFFLINE_ONLY`).
2. **`Drive Thru: KDS 2`** (`printingMode: OFFLINE_ONLY`, `expoRouting: SEND_TO_EXPO`):
   - **Tiendas Drive-Thru (`#6 LA Central`, `#10 La Puente`, `#12 Norwalk`, `#14 Lynwood`, `#15 South Gate`)**: **`includeWithExpediter: true`** (integrada al flujo de pantalla Expedidora/Ventanilla). *Excepción observada: `#3 West Covina` tiene `includeWithExpediter: false` en `Drive Thru: KDS 2` y `true` en `Drinks: KDS 2`.*
   - **Las 9 tiendas sin Drive-Thru**: heredan el objeto por MLM (*Multi-Location Management*), pero con **`includeWithExpediter: false`**.
3. **`Drinks: KDS 2`** (en algunas tiendas renombrada localmente como `Drinks: KDS 2 (Norwalk)`, `Drinks: KDS 2 (Azusa)`, etc.):
   - En las **6 tiendas Drive-Thru**, `Drinks: KDS 2` tiene **`includeWithExpediter: true`** — clave para que el expedidor/ventanilla de Drive-Thru vea cuándo están listas las aguas frescas/bebidas junto con la comida.
   - En **#6 LA Central**, además de KDS tiene vinculada impresora física `Central P-174` (`2adc9bfe`) para respaldo/etiquetas.
4. **`Line Orders: KDS 3 3`** (`printingMode: OFFLINE_ONLY`, `expoRouting: SEND_TO_EXPO`, `includeWithExpediter: false`): Estación KDS dedicada a pedidos de línea/digitales.
5. **`No KDS`** (`printingMode: OFFLINE_ONLY`, `includeWithExpediter: false`): 35 artículos que nunca deben saturar pantallas de cocina (refrescos embotellados, botanas, postres de mostrador, misceláneos).
6. **Impresoras Térmicas Directas de Pedidos Online / Bebidas** (`printingMode: ON`, sin pasar por KDS):
   - `#14 Lynwood`: **`Lynwood Online Printer`** (`expoRouting: SKIP_EXPO`, `printer: Lynwood P-168`) — **54 artículos** ruteados directo a papel.
   - `#6 LA Central`: **`Central Online Drinks`** (`printingMode: ON`, `expoRouting: SKIP_EXPO`, `printer: Central P-174`) + **`CENTRAL ONLINE DRINKS`** (`OFFLINE_ONLY`, `SKIP_EXPO`, `printer: Central P-175`) — **27 + 27 artículos**.
   - Otras tiendas: `#5 LA Broadway` (`P-173`), `#11 Huntington Park` (`P-177`), `#15 South Gate` (`P-180`), `#16 Downey` (`Online Printer`), `#7 Slauson` (`Online Orders`), `#12 Norwalk` (`Online Drinks` + `Norwalk Online Orders`).

### 4.2 Cómo Funciona Realmente el Ruteo Drive-Thru 2-KDS en Toast (Evidencia de Menús + Órdenes)

Al cruzar `menus/v2/menus` (`item.prepStations[]`) contra `/kitchen/v1/published/prepStations` en **#14 Lynwood** y **#6 LA Central**, los números son idénticos para comida:

| Estación de Preparación (`PrepStation`) | #14 Lynwood (Ítems Ruteados) | #6 LA Central (Ítems Ruteados) | Comportamiento Real |
| :--- | :-: | :-: | :--- |
| **`Dine In: KDS 1`** | **741** | **741** | Toda comida de mostrador, Kiosko, Online y 3PD |
| **`Drive Thru: KDS 2`** | **263** | **263** | Comida del `In Store Menu` — **ruteada en paralelo** junto con `Dine In: KDS 1` |
| **`Drinks: KDS 2`** | **114** | **114** | Bebidas/aguas frescas (incluidas en Expediter en tiendas DT) |
| **Impresora Online/Bebidas** | **54** (`Lynwood Online Printer`) | **27 + 27** (`Central Online Drinks` x2) | Etiquetas/tickets físicos inmediatos (`SKIP_EXPO`, `printingMode: ON`) |
| **`No KDS`** | **35** | **35** | Artículos sin cocina |
| **Ítems con Doble Estación (`prepStations.length > 1`)** | **288** | **288** | Platillos del menú en tienda etiquetados con `[Dine In: KDS 1, Drive Thru: KDS 2]` |

**Mecánica exacta descubierta**:
1. Como un mismo `Taco Asada` o `Mulita Pastor` puede venderse tanto en mostrador como en Drive-Thru, Toast asigna **ambas estaciones** (`Dine In: KDS 1` + `Drive Thru: KDS 2`) al ítem, y luego cada monitor KDS físico aplica **filtrado por Dining Option / Revenue Center** (`For Here`/`To Go`/`3PD` -> KDS 1; `Drive Thru` -> KDS 2).
2. **Prueba empírica en `ordersBulk` (`createdDevice.id` vs `lastModifiedDevice.id`)**:
   - **#14 Lynwood**: Órdenes `For Here` / `To Go` / `Uber Eats` son marcadas `READY` por el dispositivo **`e31d5d4f0785879e` (KDS 1)**; órdenes `Drive Thru` (`#433`, `revenueCenter: Drive Thru`, creada en caja DT `695bb595c3708982`) son marcadas `READY` por **`548a84fb9b593da9` (KDS 2)**.
   - **#6 LA Central**: Órdenes `For Here` / `To Go` / `Uber Eats` son marcadas `READY` por **`a343c6384c67497c` (KDS 1)**; órdenes `Drive Thru` son creadas por **dos cajas DT distintas (`24303c971973bca7` y `e1db59f7b85220fb`)** y ambas son marcadas `READY` por **`b25a440a17af1bd` (KDS 2)**.
3. **Volumen Real de Drive-Thru (muestra en vivo de 2 horas, 60 órdenes por tienda)**:
   - **#14 Lynwood**: **25 de 60 órdenes (41.7%)** son `Drive Thru` (vs 14 `For Here`, 13 `To Go`, 4 `Uber Eats`, 4 `DoorDash`).
   - **#6 LA Central**: ~44% `Drive Thru` en horas pico de cena.

### 4.3 Cronología Real Milisegundo a Milisegundo en Drive-Thru vs Mostrador

Comparación de órdenes reales de producción del 2026-12-03:

| Orden (Tienda) | Canal | `openedDate` (Abre Orden) | `createdDate` (Envía a KDS) | `paidDate` / `closedDate` (Cobro) | `selection.modifiedDate` (KDS `READY`) | Análisis Operativo |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **#745** (#6 Central) | **Drive Thru** | `01:13:26` | `01:15:54` (`+2m28s`) | `01:16:30` (`+36s`, Visa Contactless) | `01:17:38` (`+1m44s` post-KDS) | **Envía a KDS ANTES de cobrar**; `duration: 184s`; 1 bebida anulada sin motivo |
| **#686** (#6 Central) | **Drive Thru** | `00:28:44` | `00:36:15` (`+7m31s`) | `00:36:34` (`+19s`, Visa Contactless) | `00:37:56` (`+1m41s` post-KDS) | Auto retenido **7.5 min** en caja antes de disparar a KDS (`duration: 470s`) |
| **#688** (#6 Central) | **Drive Thru** | `00:32:55` | `00:39:28` (`+6m33s`) | `00:40:58` (`+1m30s`, Contactless) | `00:41:56` (`+2m28s` post-KDS) | Disparo anticipado a KDS **90s antes de pago** (`duration: 483s`) |
| **#433** (#14 Lynwood) | **Drive Thru** | `01:01:03` | `01:01:13` (`+10s`) | `01:01:31` (`+18s`, Contactless) | `01:04:15` (`+3m02s` post-KDS) | Flujo rápido: envío a los 10s, cobro a los 28s, KDS 2 bump a los 3m |
| **#700** (#6 Central) | **For Here** | `00:41:09` | `00:41:50` (`+41s`) | `00:41:52` (`+2s`, Cash) | `00:47:12` (`+5m22s` post-KDS) | Mostrador cobra **1–2s después** de crear; cocina tarda 5m22s |
| **#382** (#14 Lynwood) | **Uber Eats** | `00:13:10` | `00:13:11` (`+0s`) | `00:13:11` (`+0s`, API) | Comida `00:22:46` (`READY`); Bebida `00:13:12` (`SENT`) | **División real**: comida se bumpea en KDS 1 (+9m35s); bebida se queda en `SENT` porque imprime directo en `P-168` |

> **Falla Estructural de Toast que Gavilan KDS Supera**: En Toast no existe separación nativa entre *Pantalla 1 Ventanilla / Cola de Autos (`DT_WINDOW`)* y *Pantalla 2 Cocina Drive-Thru (`DT_PREP`)* con estado de vehículo, avance por etapas (`IN_CAR_QUEUE` -> `AT_PAY_WINDOW` -> `PULLED_FORWARD` -> `READY_FOR_WINDOW` -> `COMPLETED`) ni progreso por artículo (`3/4 listos`). Además, `Drive Thru` está hackeado en `/config/v2/diningOptions` con `driveThru: false, behavior: "DINE_IN"`.

---

## 5. Impresoras Térmicas y Cajones RJ12 (`/config/v2/printers` + `/config/v2/cashDrawers`)

- **Convención Estándar de IP LAN en Toda la Cadena**: Las impresoras siguen el último octeto de su IP estática local (`P-168`, `P-169`, `P-170`, `P-171`, `P-172`, `P-173`, `P-174`, `P-175`, `P-176`, `P-177`, `P-178`, `P-179`, `P-180`).
- **Hardware Identificado en Nombres de Toast**:
  - `Receipt - TP200...` (impresoras térmicas **Toast TP200**, 80mm ESC/POS TCP `:9100`, observadas en `#1 Rialto`).
  - `Receipt - VZFF05...` (prefijo serial Epson **TM-L90 / TM-m30** de etiquetas/recibos, observado en 12 de las 15 tiendas).
  - `#8 Hollywood`: 3 impresoras dedicadas de autoservicio (`Kiosk Printer Left`, `Kiosk Printer Middle`, `Kiosk Printer Right`).
  - `#6 LA Central` (**10 impresoras**, la mayor densidad de la cadena): `Central P-169` a `P-175` (7 impresoras de cajas/online) + 3 impresoras de kiosko/cocina (`Central K Printer 1`, `Central K Printer 2`, `Central K 3`).
- **Vinculación Física Cajón de Efectivo -> Impresora (RJ12)**:
  - Toast modela cada `CashDrawer` exclusivamente como un puntero 1:1 a su `Printer` (`{"guid": "...", "entityType": "CashDrawer", "printer": {"guid": "...", "entityType": "Printer"}}`):
    - **#14 Lynwood (5 cajones)**: conectados a `P-169`, `P-170`, `P-171`, `P-172`, `P-173` (dejando `P-168` para Online Printer y `P-174` sin cajón).
    - **#6 LA Central (5 cajones)**: conectados a `P-169`, `Printer 170`, `P-171`, `P-172`, `P-173` (dejando `P-174` y `P-175` para bebidas/online y `K 1/2/3` para kioskos).
    - **#1 Rialto (6 cajones)**.
- **Limitación de la API de Toast**: `/config/v2/printers` solo retorna `{ guid, entityType, name }` — oculta IP, MAC, puerto, modelo y ancho de papel. Gavilan POS ya supera esto al administrar IP TCP `:9100`, USB directo y prueba RJ12 por estación.

---

## 6. Configuración Operativa, Fiscal y Financiera (`/config/v2/*` y `/restaurants/v1/*`)

### 6.1 Modalidades de Servicio (`diningOptions` — 19 en #14, 20 en #6, 24 en #1)
Lista real verificada en #6 LA Central (y #14 Lynwood):
- **En tienda / Drive-Thru**: `For Here` (`DINE_IN`), `To Go` (`behavior: null`!), **`Drive Thru`** (`behavior: "DINE_IN"`, `driveThru: false`!), `Phone` (`null`), `Curbside Pickup` (`TAKE_OUT`, `curbside: true`).
- **Kioskos**: `Kiosk Dine In` (`DINE_IN`), `Kiosk Take Out` (`null`), `Kiosk To Go` (`null`).
- **Online Propio**: `Toast Online` (`TAKE_OUT`), `Online Ordering - Takeout` (`TAKE_OUT`), `Online Ordering - Delivery` (`DELIVERY`), `Toast Delivery Services` (`DELIVERY`), `E-Gift Cards` (`null`).
- **Delivery Terceros (3PD)**: `Uber Eats - Delivery` (`DELIVERY`), `Uber Eats Takeout` (`TAKE_OUT`), `DoorDash - Delivery` (`DELIVERY`), `DoorDash - Takeout` (`TAKE_OUT`), `Grubhub - Delivery` (`DELIVERY`), `Grubhub - Takeout` (`TAKE_OUT`), `PostMates` (`null`).

> **Regla Crítica Confirmada**: En Toast, `To Go`, `Kiosk Take Out`, `Kiosk To Go` y `Phone` tienen `behavior: null`, y `Drive Thru` tiene `behavior: "DINE_IN"`. Por eso cualquier integración DEBE mapear por nombre resuelto dinámicamente vía `getDiningOptionsMap` y jamás depender únicamente de `behavior`.

### 6.2 Centros de Ingreso (`revenueCenters`), Categorías (`salesCategories`) y Pagos Alternos (`alternatePaymentTypes`)
- **Revenue Centers**:
  - `#14 Lynwood (3)`: `Drive Thru`, `Dining Room`, `Online Orders`.
  - `#6 LA Central (6)`: `Drive Thru` (**duplicado con 2 GUIDs distintos**: uno sin descripción y otro `"Drive Thru RC"`), `Dining Room`, `Kiosks`, `Online Orders`, `Online Ordering`.
- **Sales Categories (16 canónicas)**: `Tacos`, `Burritos`, `Quesadillas`, `Mulitas`, `Sopes`, `Tortas`, `Nachos`, `Platos`, `Desayunos`, `Sides`, `Fries`, `Cold Drinks`, `Hot Drinks`, `Desserts`, `Catering`, `Food`.
- **Alternate Payment Types (6 canónicas)**: `DoorDash`, `Uber Eats`, `GrubHub`, `PostMates`, **`EBT`** *(CalFresh RMP — exento de impuestos `taxExempt: true`)*, `Toast Cash`.

### 6.3 Catálogo Completo de Descuentos (`/config/v2/discounts`) y Cargos de Servicio (`/config/v2/serviceCharges`)
Descuentos reales activos en **#14 Lynwood (20 totales; 16 activos, 4 inactivos)** y **#6 LA Central (+1 extra: `Police For Here`)**:

| Nombre del Descuento | Tipo (`type`) | Nivel (`selectionType`) | Valor | `nonExclusive` | Activo | Uso Operativo Real |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **`Taco Tuesday`** | `PERCENT` | `ITEM` | **13.1%** | `false` | **Sí** | Convierte taco `$2.29` -> `$1.99` |
| **`Manager Comp.`** (x2) | `PERCENT` | `ITEM` y `CHECK` | **100%** | `false` | **Sí** | Cortesía gerencial por platillo o cuenta completa |
| **`Waste`** | `PERCENT` | `ITEM` | **100%** | `false` | **Sí** | Registro de merma/desperdicio de cocina |
| **`Employee Discount`** | `PERCENT` | `CHECK` | **50%** | `false` | **Sí** | Descuento de personal en turno |
| **`First Responder Discount`** | `PERCENT` | `CHECK` | **50%** | `false` | **Sí** | Policía / bomberos / paramédicos |
| **`Police For Here`** *(solo #6 LA Central)* | `PERCENT` | `CHECK` | **100%** | `false` | **Sí** | Cortesía local policía en comedor (#6 Central) |
| **`Senior Discount`** | `PERCENT` | `ITEM` | **15%** | `false` | **Sí** | Adultos mayores (requiere `approver` en orden real `#700`) |
| **`25% Off - Catering`** | `PERCENT` | `CHECK` | **25%** | `false` | **Sí** | Descuento para pedidos Party Tray / catering |
| **`Buy One Get One`** / **`Buy Two Get One`** | `PERCENT` | `ITEM` | **100%** | `false` | **Sí** | Promociones 2x1 / 3x2 |
| **`LOYALTYGROUP`** | `BOGO` | `ITEM` | **100%** | `false` | **Sí** | Promoción lealtad con 1 `promoCode` |
| **`Fixed Cashback`** | `FIXED` | `CHECK` | **$5.00** | **`true`** | **Sí** | Acumulable (`nonExclusive: true`) |
| **`Rewards Card`** | `OPEN_FIXED` | `CHECK` | Variable | **`true`** | **Sí** | Canje de puntos Toast Loyalty |
| **`Free Large Drink`** | `FIXED` | `ITEM` | **$3.59** | `false` | **Sí** | Bebida grande gratis (recompensa) |
| **`Free Flan/Cheesecake Slice`** | `FIXED` | `ITEM` | **$4.29** | `false` | **Sí** | Postre individual gratis (únicos 2 postres de la marca) |
| **`GrubHub Open Discount`** | `OPEN_FIXED` | `CHECK` | Variable | `false` | **Sí** | Ajuste abierto para promos Grubhub |
| *Inactivos (4)* | Varios | Varios | — | `false` | No | `15% OFF Father's Day`, `25% Employee`, `50% Off Beverage`, `Candy` |

- **Service Charges (`/config/v2/serviceCharges`)**:
  - `Delivery Service`: `$5.99` (`FIXED`, `delivery: true`, `taxable: false`, `destination: "RESTAURANT"`).
  - `Delivery Fee > 6 Miles`: `$1.75` (`FIXED`, `delivery: true`, `minDeliveryDistance: 6`, `taxable: false`).
  - *(Solo `#1 Rialto`)*: `Large Party/Auto Grat` (`20%`, `gratuity: true`, `PRE_DISCOUNT`).

### 6.4 Motivos de Anulación (*Void*), Sin Venta (*No Sale*), Pagos de Caja (*Payout*) y Descansos (*BreakTypes*)
- **Void Reasons (6 canónicos en #14/#6)**: `Training`, `Cancelled Order`, `Out of Stock`, `Refund`, `Declined / No $`, `Testing` *(+4 heredados en #1 Rialto: `Customer Changed Mind`, `Testing/Training`, `86ed`, `Server Error`)*.
- **No Sale Reasons (1 canónico en #14/#6)**: `Change Made` *(+3 en #1 Rialto: `Making Change - Drawer`, `Count Drawer`, `Making Change - Customer`)*.
- **Payout Reasons (1 canónico en #14/#6)**: `COGS-Materials and Supplies` *(+7 en #1 Rialto: `Food`, `Beverage`, `Supplies`, `Knives`, `Windows`, `Misc`, `Entertainment`)*.
- **Break Types (`/config/v2/breakTypes`) — HALLAZGO CRÍTICO DE CUMPLIMIENTO CALIFORNIA**:
  ```json
  [
    { "name": "LUNCH", "duration": 30, "paid": false, "active": true, "trackMissedBreaks": false, "trackBreakAcknowledgement": false, "enforceMinimumTime": false },
    { "name": "BREAK", "duration": 10, "paid": true,  "active": true, "trackMissedBreaks": false, "trackBreakAcknowledgement": false, "enforceMinimumTime": false }
  ]
  ```
  Las 3 banderas de cumplimiento laboral de California están **apagadas (`false`)** en producción. Gavilan POS puede bloquear regreso anticipado (`< 30 min`), alertar a la hora 4:30 antes de la 5.ª hora y capturar firma digital de descargo (*meal waiver*).

### 6.5 Horarios Digitales, Pedidos Programados y Empaque (`/restaurants/v1/*`, `/ordermgmt-config/v1/*`, `/packaging/v1/*`)
- **Delivery/Online**: `delivery.enabled: true`, mínimo `$15.00 USD`, `onlineOrdering.scheduling: true`, `specialRequests: true` (`"No substitutes. Additions may be charged extra."`), pago online solo tarjeta (`cash: false`, `ccTip: true`).
- **Ordering Schedule**: Acepta pedidos programados hasta **14 días adelante** (`acceptScheduledOrders: true, scheduledOrderMaxDays: 14, lastOrderConfiguration: "UNTIL_PREPTIME_CUTOFF"`), con horarios nocturnos cruzando medianoche (ej. Lynwood L-Mi `10:00–01:00`, J `10:00–02:00`, V-S `10:00–03:00`) y feriados configurados hasta 2027 (`Viernes Santo` cerrado, `Nochebuena 12/24` cierre `16:00`, `Navidad 12/25` cerrado, `Fin de Año 12/31` cierre `16:00`, `Año Nuevo 01/01` apertura `11:00`).
- **Packaging Preferences (`/packaging/v1/published/packagingConfig`)**: `enabled: false` en toda la cadena.

---

## 7. Arquitectura Real de Menús, Modificadores, Pre-Modificadores y `kitchenName` (`/menus/v2/menus`)

### 7.1 Estructura Global (Idéntica vía MLM en #14 Lynwood y #6 LA Central)
- **Totales**: **`10` menús**, **`105` grupos de menú**, **`905` ítems**, **`241` grupos de modificadores**, **`872` opciones de modificador**, **`2` grupos de pre-modificadores activos** (de 3 en config).
- **Calorías**: **`0` de 905 ítems** tienen calorías pobladas (`itemsWithCalories: 0`).
- **Impuestos**: **`100%` (`905 / 905`)** son `taxInclusion: "TAX_NOT_INCLUDED"` (impuesto se suma sobre el precio base).
- **Estrategia de Precios**: **`837`** ítems usan `MENU_SPECIFIC_PRICE` (para mantener precios distintos entre mostrador `$2.29`, Taco Tuesday `$1.99`, Online y 3PD `$2.69`) y **`68`** usan `BASE_PRICE`.
- **Los 10 Menús Reales y su Visibilidad / Disponibilidad**:

| # | Nombre del Menú | Ítems | Grupos | `visibility` (Canales) | Disponibilidad (`availability`) |
| :-: | :--- | :-: | :-: | :--- | :--- |
| 1 | **`In Store Menu`** | 205 | 20 | `POS`, `ORDERING_PARTNERS` | Siempre disponible |
| 2 | **`In Store Drinks`** | 31 | 3 | `POS`, `ORDERING_PARTNERS` | Siempre disponible |
| 3 | **`Breakfast`** | 14 | 1 | `POS`, `ORDERING_PARTNERS` | L–D `07:00–14:00` |
| 4 | **`Kiosk Menu`** | 159 | 20 | `POS`, `KIOSK` | L, Mi, J, V, S, D `00:00–00:00` |
| 5 | **`Kiosk Menu (Taco Tuesday)`** | 160 | 19 | `POS`, `KIOSK` | **Solo Martes (`TUESDAY`)** |
| 6 | **`Desayunos (Toast)`** | 14 | 1 | `POS`, `TOAST_ONLINE_ORDERING` | L–D `07:00–14:00` |
| 7 | **`Online Menu`** | 133 | 17 | `TOAST_ONLINE_ORDERING` | Siempre disponible |
| 8 | **`Online Drinks`** | 27 | 3 | `POS`, `TOAST_ONLINE_ORDERING` | Siempre disponible |
| 9 | **`3rd Party Menu`** | 158 | 20 | `POS`, `ORDERING_PARTNERS` | Siempre disponible |
| 10 | **`Fiesta Platters`** | 4 | 1 | `[]` (oculto / uso interno) | Siempre disponible |

> **Desperdicio Estructural de Toast**: Porque Toast no ofrece listas de precios por canal sobre un catálogo único sin módulos costosos, Tacos Gavilan tuvo que duplicar el mismo menú **10 veces (905 SKUs para ~140 productos reales)**, generando mantenimiento manual propenso a errores entre Kiosko, Martes de Tacos, Online y 3PD.

### 7.2 Abreviaturas Reales de Cocina (`kitchenName`) para Taqueros
En `In Store Menu`, cada producto define un `kitchenName` ultracorto optimizado para lectura instantánea en parrilla/KDS:
- **Tacos**: `Taco Asada` -> **`A`**, `Taco Pastor` -> **`PAS`**, `Taco Chorizo` -> **`CHO`**, `Taco Pollo` -> **`PO`**, `Taco Cabeza` -> **`CAB`**, `Taco Lengua` -> **`LEN`**, `Taco Carnitas` -> **`CAR`**, `Taco Buche` -> **`BU`**.
- **Mulitas**: `Mulita Pastor` -> **`MUL PAS`**, `Mulita Chorizo` -> **`MUL CHO`**.
- **Separadores artificiales** (hack para agrupar platos en Toast KDS): `------- Taco Separator-------` a `5` (`kitchenName: "-------"` y `":)"`), además de un artículo residual `Test Item` publicado en producción.

### 7.3 Pre-Modificadores Reales (`preModifierGroupReferences`) y Taxonomía de Modificadores
Toast tiene exactamente **2 grupos activos de pre-modificadores** (`displayMode: "PREFIX"`, `fixedPrice: 0`, `multiplicationFactor: null`):
1. **`No/Poco/Sep/Solo`** (`guid: 0964c4bc-8da1-4203-a557-ab5cf0c58464`, `refId: 242`):
   - **`No`** | **`Poco`** | **`Separado`** | **`Solo`**
2. **`Con/Extra/Poco`** (`guid: 5a06f755-01d9-4836-87b2-4cd43af146da`, `refId: 552`):
   - **`Extra`** | **`Poco`** | **`Con`**
3. *(Placeholder vacío)*: `Default Empty` (`0e14cbb5-0b01-4bab-9734-70a27eaac19c`).

**Taxonomía real de modificadores de Tacos Gavilan** (`isMultiSelect: true`, `minSelections: 0`, `maxSelections: null`, `pricingStrategy: NONE`):
- **`Taco Condiments (In Store)` (4)**: `Con cebolla ($0)`, `Salsa Roja ($0)`, `Salsa Verde ($0)`, `Preparados ($0)`
- **`Taco Extras (In Store)` (9)**: `Extra Guacamole ($0.99)`, `Crema 1.5 oz ($0.99)`, `Jack Cheese ($0.69)`, `Carne Dorada ($0)`, etc.
- **`Taco Mods (In Store)` (8)**: `Tortilla A Mano ($0)`, `Tortilla No Grasa ($0)`, `Carne No Grasa ($0)`, `Carne Picada ($0)`, etc.
- **`Half Meat` (8)** *(crítico en operación real)*: `Half Asada ($0)`, `Half Pastor ($0)`, `Half Lengua ($0)`, `Half Chorizo ($0)`, etc. (mitad y mitad de carne).
- **`Mulita Condiments / Extras / Mods`**: `No Queso ($0)`, `Poco Queso ($0)`, `Poco Carne ($0)`, `Partido en Dos ($0)`, `Tortilla Dorada ($0)`, `Extra Frijol 1.5 oz ($0.99)`.

---

## 8. Stock 86 (`/stock/v1/inventory`), Efectivo (`/cashmgmt/v1/*`) y Roles (`/labor/v1/jobs`)

### 8.1 Stock / 86 (`/stock/v1/inventory`)
- **HTTP 200** con arreglo vacío `[]` en #14 Lynwood, #6 LA Central y #1 Rialto.
- **Implicación**: El esquema oficial de Toast (`{ guid, multiLocationId, status: "IN_STOCK" | "OUT_OF_STOCK" | "QUANTITY", quantity, versionId }`) **no está en uso**; el personal simplemente anula con `VoidReason: Out of Stock` después de cobrar o avisa verbalmente. Gavilan POS con panel rápido `86 / AGOTADO` sincronizado entre cajas y KDS llena un vacío operativo real.

### 8.2 Ciclo de Vida de Cajones de Efectivo (`/cashmgmt/v1/entries` y `/deposits`)
Conteo real de eventos en producción (ayer = `20261202` completo, hoy = `20261203` parcial hasta las 6:30 PM PT):

| Tienda | Hoy (`entries`) | Ayer (`entries`) | `deposits` (hoy/ayer) | Hallazgo de Control Interno |
| :--- | :--- | :--- | :---: | :--- |
| **#14 Lynwood** | `NO_SALE: 13`, `CLOSE_OUT_SHORTAGE: 3` | `NO_SALE: 23`, `CLOSE_OUT_SHORTAGE: 6` | `0` / `0` | **23 No-Sales/día sin aprobador**; 6 cortes cortos |
| **#6 LA Central** | `NO_SALE: 26` | **`NO_SALE: 56`**, `CLOSE_OUT_SHORTAGE: 4`, `CLOSE_OUT_OVERAGE: 1` | `0` / `0` | **56 No-Sales/día sin PIN de gerente** (`approver: null`) |
| **#1 Rialto** | `NO_SALE: 15`, `CLOSE_OUT_EXACT: 3` | `NO_SALE: 8`, `CLOSE_OUT_SHORTAGE: 3`, `CLOSE_OUT_EXACT: 2` | `0` / `0` | Mayor disciplina en cierres exactos |

Esquema exacto de `CashEntry` en Toast (sin PII):
```json
{
  "guid": "db937312-4faa-4d6b-a809-5d28534fd647",
  "entityType": "CashEntry",
  "date": "2026-12-04T00:18:31.678+0000",
  "type": "CLOSE_OUT_SHORTAGE",
  "reason": "Close out balance is short",
  "amount": -0.88,
  "cashDrawer": { "guid": "4e7db207-8d39-44a5-bbe9-65b7e940f025", "entityType": "CashDrawer" },
  "noSaleReason": null,
  "payoutReason": null,
  "approverOrShiftReviewSubject": null,
  "undoes": null,
  "employee1": { "guid": "de7e2160-...", "entityType": "RestaurantUser" },
  "creatorOrShiftReviewSubject": { "guid": "5f8fb048-...", "entityType": "User" }
}
```
> **Oportunidad de Control Anti-Merma**: Toast no exige PIN gerencial para `NO_SALE` en Tacos Gavilan y tampoco registra `STARTING_BALANCE`, `CASH_OUT` (retiros a caja fuerte / *Safe Drops*) ni `PAY_OUT` / `deposits` (todo `0`). Gavilan POS puede exigir PIN gerencial auditado en `NO_SALE`, controlar retiros a caja fuerte con alerta de exceso de efectivo en cajón y generar Corte X / Z automático.

### 8.3 Arquitectura de Puestos (`/labor/v1/jobs` — Cero PII)
10 puestos reales observados (`tipped: false` en todos):
- **Por Hora (`HOURLY`)**: `Cashier`, `Prep`, `Cook` *(en Rialto)*, `Shift Leader`, `Asst Manager`, `Delivery Service Driver` *(y un puesto personalizado `Willian Supervisor` en Lynwood/Central)*.
- **Salario (`SALARY`)**: `Manager`, `Super User`, `Accounting`, `KDS (internal)` *(puesto ficticio requerido por Toast solo para iniciar sesión en monitores KDS!)*.
- **Limitación**: `/labor/v1/jobs` no expone la matriz granular de permisos (`permissions[]`); los permisos de Toast viven exclusivamente en ToastWeb.

---

## 9. Disección Completa de Esquemas JSON de Órdenes (`/orders/v2/ordersBulk`)

### 9.1 Inventario Completo de Campos Observados en Producción
- **`Order` (41 campos)**: `appliedPackagingInfo`, `approvalStatus`, `businessDate`, `calculatedGuestCount`, `channelGuid`, `checks`, `closedDate`, `createdByClientName`, `createdDate`, `createdDevice`, `createdInTestMode`, `curbsidePickupInfo`, `deleted`, `deletedDate`, `deliveryInfo`, `diningOption`, `displayNumber`, `duration`, `entityType`, `estimatedFulfillmentDate`, `excessFood`, `externalId`, `guid`, `lastModifiedDevice`, `modifiedDate`, `numberOfGuests`, `openedDate`, `paidDate`, `pricingFeatures`, `promisedDate`, `requiredPrepTime`, `restaurantService`, `revenueCenter`, `server`, `serviceArea`, `source`, `table`, `thirdPartyProviderInfo`, `voidBusinessDate`, `voidDate`, `voided`.
- **`Check` (34 campos)**: `amount`, `appliedDiscounts`, `appliedLoyaltyInfo`, `appliedServiceCharges`, `closedDate`, `createdByClientName`, `createdDate`, `createdDevice`, `customer`, `deleted`, `deletedDate`, `displayNumber`, `duration`, `entityType`, `externalId`, `guid`, `lastModifiedDevice`, `modifiedDate`, `openedBy`, `openedDate`, `paidDate`, `paymentStatus`, `payments`, `refundDetails`, `selections`, `splitOrigin`, `tabName`, `taxAmount`, `taxExempt`, `taxExemptionAccount`, `totalAmount`, `voidBusinessDate`, `voidDate`, `voided`.
- **`Selection` y `Modifier` (42 campos — estructura recursiva idéntica)**: `appliedDiscounts`, `appliedTaxes`, `createdByClientName`, `createdDate`, `deferred`, `diningOption`, `displayName`, `entityType`, `externalId`, `fulfillment`, `fulfillmentStatus` (`SENT` | `READY`), `giftCardSelectionInfo`, `guestCountWeight`, `guid`, `item`, `itemGroup`, `modifiedDate`, `modifiers`, `optionGroup`, `optionGroupPricingMode`, `plu`, `preDiscountPrice`, `preModifier`, `premodifierPlu`, `price`, `quantity`, `receiptLinePrice`, `refundDetails`, `salesCategory`, `salesCategoryPlu`, `seatNumber`, `selectionType`, `splitOrigin`, `storedValueTransactionId`, `tax`, `taxInclusion`, `toastGiftCard`, `unitOfMeasure`, `voidBusinessDate`, `voidDate`, `voidReason`, `voided`.
- **`Payment` (34 campos)**: `amount`, `amountTendered`, `cardEntryMode` (`CONTACTLESS`, `EMV_CHIP`, etc.), `cardProcessorType`, `cardType` (`VISA`, `MASTERCARD`, etc.), `cashDrawer`, `checkGuid`, `createdByClientName`, `createdDevice`, `entityType`, `externalId`, `first6Digits`, `guid`, `houseAccount`, `isProcessedOffline`, `last4Digits`, `lastModifiedDevice`, `mcaRepaymentAmount`, `networkTransactionIdentifier`, `orderGuid`, `originalProcessingFee`, `otherPayment`, `paidBusinessDate`, `paidDate`, `paymentMethodId`, `paymentStatus` (`AUTHORIZED` | `CAPTURED`), `refund`, `refundStatus` (`NONE` | `PARTIAL` | `FULL`), `server`, `surchargeAmount`, `tenderTransactionGuid`, `tipAmount`, `type` (`CASH` | `CREDIT` | `OTHER`), `voidInfo`.
- **`AppliedDiscount` (17 campos)**: `appliedDiscountReason`, `appliedPromoCode`, `approver`, `comboItems`, `discount`, `discountAmount`, `discountPercent`, `discountPlu`, `discountType`, `entityType`, `externalId`, `guid`, `loyaltyDetails`, `name`, `nonTaxDiscountAmount`, `processingState`, `triggers`.

### 9.2 Plantillas Reales Sanitizadas (4 Casos Canónicos de Producción)

#### A. Orden Drive-Thru con Anulación de Artículo y Visa Contactless (`#745`, #6 LA Central)
```json
{
  "displayNumber": "745",
  "source": "In Store",
  "approvalStatus": "APPROVED",
  "diningOption": { "guid": "c877cda2-...", "_resolvedName": "Drive Thru" },
  "openedDate": "2026-12-04T01:13:26.074+0000",
  "createdDate": "2026-12-04T01:15:54.185+0000",
  "paidDate": "2026-12-04T01:16:30.552+0000",
  "closedDate": "2026-12-04T01:16:30.552+0000",
  "modifiedDate": "2026-12-04T01:17:38.333+0000",
  "duration": 184,
  "createdDevice": { "id": "e1db59f7b85220fb" },
  "lastModifiedDevice": { "id": "b25a440a17af1bd" },
  "checks": [{
    "amount": 10.59, "taxAmount": 1.09, "totalAmount": 11.68, "taxExempt": false, "paymentStatus": "CLOSED",
    "payments": [{ "type": "CREDIT", "cardType": "VISA", "cardEntryMode": "CONTACTLESS", "amount": 11.68, "tipAmount": 0, "isProcessedOffline": false, "paymentStatus": "AUTHORIZED", "refundStatus": "NONE" }],
    "selections": [
      { "quantity": 1, "displayName": "Medium Piña", "price": 3.59, "voided": true, "voidReason": null, "fulfillmentStatus": "READY" },
      { "quantity": 1, "displayName": "Plato Asada", "price": 10.59, "tax": 1.09, "taxInclusion": "NOT_INCLUDED", "fulfillmentStatus": "READY", "createdDate": "2026-12-04T01:15:54.135+0000", "modifiedDate": "2026-12-04T01:17:38.281+0000",
        "modifiers": [{ "displayName": "Flour Tortilla", "price": 0, "preModifier": null, "fulfillmentStatus": "READY" }] }
    ]
  }]
}
```

#### B. Orden 3PD Uber Eats con Impuesto `EXTERNAL` Marketplace Facilitator y División KDS/Impresora (`#382`, #14 Lynwood)
```json
{
  "displayNumber": "382",
  "source": "API",
  "diningOption": { "_resolvedName": "Uber Eats - Delivery" },
  "thirdPartyProviderInfo": { "guid": "dcdeac2f-...", "entityType": "ThirdPartyProviderInfo" },
  "deliveryInfo": { "city": "LYNWOOD", "state": "CA", "deliveryState": "PENDING", "address1": "[REDACTED_PII]" },
  "checks": [{
    "tabName": "UBER2D8D3 [CLIENTE]",
    "amount": 48.27, "taxAmount": 4.95, "totalAmount": 53.22,
    "payments": [{ "type": "OTHER", "otherPayment": { "_resolvedName": "Uber Eats" }, "amount": 53.22, "paymentStatus": "CAPTURED" }],
    "selections": [
      { "quantity": 2, "displayName": "Champurrado", "price": 9.78, "fulfillmentStatus": "SENT",
        "appliedTaxes": [{ "type": "EXTERNAL", "facilitatorCollectAndRemitTax": true, "name": "Marketplace Facilitator Taxes Paid", "taxAmount": 1.00 }] },
      { "quantity": 2, "displayName": "Taco Carnitas", "price": 5.38, "fulfillmentStatus": "READY",
        "modifiers": [{ "displayName": "Onion & Cilantro" }, { "displayName": "Limes" }, { "displayName": "Salsa Roja" }] }
    ]
  }]
}
```

#### C. Transacción EBT CalFresh RMP Exenta de Impuestos (`#687`, #6 LA Central)
```json
{
  "displayNumber": "687",
  "diningOption": { "_resolvedName": "To Go" },
  "checks": [{
    "amount": 31.75, "taxAmount": 0, "totalAmount": 31.75, "taxExempt": true,
    "payments": [{ "type": "OTHER", "otherPayment": { "_resolvedName": "EBT" }, "amount": 31.75, "paymentStatus": "CAPTURED" }]
  }]
}
```

#### D. Descuento por Artículo Aprobado por Gerente (`#700`, #6 LA Central — `Senior Discount 15%`)
- `preDiscountPrice: 9.19` -> `appliedDiscounts[0]: { name: "Senior Discount", discountType: "PERCENT", discountPercent: 15, discountAmount: 1.38, nonTaxDiscountAmount: 1.38, approver: { entityType: "RestaurantUser" } }` -> `price: 7.81` -> `tax: 0.80` (`$7.81 × 10.25%`, impuesto calculado sobre neto post-descuento).

---

## 10. Matriz de Capacidades Toast API vs Brechas — Qué Replicar y Qué Superar en Gavilan POS / KDS

| Dominio | Qué Hace Toast Hoy (Evidencia API Real) | Brecha / Dolor de Toast | Cómo Gavilan POS / KDS lo Iguala y Supera |
| :--- | :--- | :--- | :--- |
| **Drive-Thru 2-KDS** | `Drive Thru: KDS 2` + `Drinks: KDS 2` (`includeWithExpediter: true`); 288 ítems con doble estación; cobro en ventanilla tras envío | Sin enum `DRIVE_THRU` (hack `DINE_IN`), sin cola de autos ni *Pull-Forward*, sin progreso por ítem (`3/4 listos`), retenciones de hasta 7.5 min | **2 pantallas dedicadas reales**: `DT_WINDOW` (cola de autos, vehículo, SOS `<90s/90-180s/>180s`, *Pull-Forward*, progreso en vivo) + `DT_PREP` (`ITEM_READY`, *ALL DAY* en vivo, `LISTO PARA VENTANILLA`) |
| **Agrupación de Platos** | Hack de 5 ítems falsos `------- Taco Separator-------` | Sin soporte nativo de platos/bolsas en KDS | Platos nativos (`P1 / P2 / P3`) en caja, KDS y ticket ESC/POS |
| **Pre-Modificadores** | 2 grupos en español (`No/Poco/Sep/Solo` y `Con/Extra/Poco`), `PREFIX`, pero solo en 6/241 grupos y rotos en Online | Duplicación masiva de modificadores estáticos (`No Queso`, `Poco Carne`) | Chips universales de 1 toque (`NO/SIN`, `POCO`, `EXTRA`, `SEPARADO`, `SOLO`, `CON`, `CAMBIAR`) en TODOS los modificadores + alerta roja en KDS + negrita/invertido ESC/POS |
| **Abreviaturas Cocina** | `kitchenName` ultracorto (`A`, `PAS`, `CHO`, `PO`, `CAB`, `LEN`, `CAR`, `BU`, `MUL PAS`) + `Half Meat` | Solo gestionable duplicando 10 menús | Soportar `kitchenName` compacto en KDS/ESC/POS y modificador `Mitad y Mitad` (`Half Meat`) sobre **1 solo catálogo maestro** con tarifas por canal (In-Store / Martes / Online / 3PD) |
| **Stock / 86** | `/stock/v1/inventory` devuelve `0` ítems | Nadie lo usa; se anula tarde con `Out of Stock` | Panel rápido `86 / AGOTADO` con bloqueo visual instantáneo en todas las cajas y kioskos |
| **Efectivo y Anulaciones** | 23–56 `NO_SALE`/día con `approver: null`; 0 safe drops/depósitos; voids sin motivo (`#745`) | Cero freno contra merma o aperturas no autorizadas | PIN gerencial obligatorio auditado para `NO_SALE` / `VOID` / `COMP`, motivos obligatorios reales (`Change Made`, `Cancelled Order`, `Out of Stock`, `Declined / No $`), *Safe Drops* y Corte X/Z |
| **Impresión / Failover** | `printingMode: OFFLINE_ONLY` en KDS; `ON` + `SKIP_EXPO` en bebidas online; IPs `.168–.180`; RJ12 1:1 | Sin visibilidad API de IP/modelo/estado de papel | Auto-respaldo térmico ESC/POS TCP `:9100` / USB + etiqueta adhesiva Epson TM-L90 + pulso RJ12 + telemetría de salud en Gavilan Guardian |
| **Leyes Laborales CA** | `LUNCH 30m` / `BREAK 10m` con `enforceMinimumTime: false` y `trackMissedBreaks: false` | Riesgo directo de penalidades CA Labor Code §226.7/§512 y doble poncheo Toast+RONOS | Bloqueo mínimo real de 30 min en POS, alerta de 5.ª hora y descargo digital integrado al expediente TEG |
| **Impuestos y EBT** | 15 tasas CDTFA (`7.75%–11.25%`), `EBT` (`taxExempt: true`), 3PD `EXTERNAL` Facilitator Tax | Errores manuales al crear tiendas o canales nuevos | Tabla CDTFA exacta por sucursal + exención automática EBT CalFresh RMP + separación contable de Marketplace Facilitator Taxes |
