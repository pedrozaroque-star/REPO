# 🌮 PAQUETE OFICIAL DE SOLICITUD A TOAST PARTNER CONNECT
**Tacos Gavilan — Aplicación Móvil Oficial, Kore Drive-Thru Voice AI (6 Sucursales / 7 Carriles) & Integración Nativa Toast POS**  
*Fecha de actualización: 15 de Diciembre de 2026 | Zona Horaria: America/Los_Angeles*

---

## 📌 1. Resumen Ejecutivo (Para Carlos Velazquez y Dirección de Tacos Gavilan)

El equipo de ingeniería de **Tacos Gavilan** ha completado la arquitectura de producción y los contratos nativos de integración directa (*Toast Custom Integration Track*) con **Toast POS** para nuestras **15 sucursales activas** en el Sur de California (condados de Los Ángeles, Orange y San Bernardino).

Una sola activación oficial de permisos (`orders.orders:write` y `orders.prices:read`) sobre nuestras credenciales corporativas (`TOAST_MACHINE_CLIENT`) habilita **dos canales propios (*first-party*) de alta prioridad operativa**:

1. **Canal A — Aplicación Móvil Oficial & Pedidos Web (15 Sucursales · Órdenes Pre-Pagadas / *Prepaid Checks*)**:
   - Plataforma propia en iOS, Android y Web (`https://tacosgavilan.com`) para `Take Out`, `Curbside` y `Delivery`.
   - Carrito nativo protegido con *hashing* criptográfico SHA-256 (`cart_hash`), expiración de 10 minutos por cotización, validación estricta de contratos `Menus V3` y *transactional outbox* atómico en PostgreSQL.
2. **Canal B — Kore Drive-Thru Voice AI (6 Sucursales Drive-Thru / 7 Carriles Físicos `HME EOS|HD` · Cuenta Abierta por Cobrar en Ventanilla / *Unpaid Open Check · Pay-at-Window*)**:
   - Sistema propio de Inteligencia Artificial de Voz bilingüe (Español / Inglés / *Spanglish*) conectado directamente a las estaciones base físicas `HME EOS|HD BS6200` en nuestras **6 sucursales con Drive-Thru (7 carriles físicos en total)**: encabezadas por la sucursal de doble carril **Los Ángeles (Central y Washington)** (2 carriles) junto con **Lynwood** y 4 sucursales adicionales de 1 carril (además de atención telefónica propia en las 15 tiendas).
   - **Diferencia operativa crítica frente a App Móvil**: En el Drive-Thru físico, el cliente ordena en el poste exterior pero **paga presencialmente al llegar a la Ventanilla** (en efectivo `USD` o con tarjeta física EMV/NFC directamente en la terminal Toast POS de ventana). Por ello, Kore Drive-Thru requiere explícitamente **Inyección de Cuenta Abierta por Cobrar en Ventanilla (*Unpaid Open Check / Pay-at-Window Injection* bajo `Dining Option = Drive-Thru`)**, de modo que la comanda confirmada en la bocina exterior:
     * **Dispare de inmediato (*auto-fire*) en las pantallas KDS de Parrilla, Taquería, Cocina y Bebidas** sin esperar pago previo, permitiendo adelantar la cocción mientras el vehículo avanza en la fila.
     * **Aparezca simultáneamente como cuenta abierta (`Open Check`) en la terminal Toast POS de la cajera de Ventana** con impuestos exactos CDTFA e identificador de carril (`Lane 1` / `Lane 2`), lista para cobrarse con un solo toque o agregar un artículo de último segundo antes de cerrar el ticket.

### El Bloqueo Externo Actual (`HTTP 403 / Code 10010`)
Al invocar los endpoints oficiales de cotización (`/orders/v2/prices`) o inyección de pedidos (`/orders/v2/orders`), Toast responde actualmente con **`HTTP 403 / Error Code 10010`** (*"You are not permitted to access this resource"*). Esto ocurre porque nuestro `TOAST_MACHINE_CLIENT` actual solo posee permisos de lectura de reportes financieros, ventas y horarios/labor, careciendo aún de los *scopes* de cotización y escritura de órdenes en **Toast Partner Connect**.

---

## 📋 2. Scopes Requeridos en Toast Partner Connect

| Scope Oficial Toast | Tipo | Propósito Operativo en Tacos Gavilan (App Móvil 15 Tiendas + Kore Drive-Thru 6 Tiendas / 7 Carriles) |
| :--- | :--- | :--- |
| `orders.prices:read` | Lectura Financiera | **Cálculo Autoritativo CDTFA**: Calcular subtotal, impuestos exactos por jurisdicción municipal en California, propinas y cargos antes de cobrar en App Móvil o antes de confirmar el total hablado al conductor en el poste de Drive-Thru. |
| `orders.orders:write` | Escritura Operativa | **Inyección Directa a POS y KDS**: (1) Inyectar órdenes pre-pagadas de App Móvil/Web, y (2) Inyectar **Cuentas Abiertas por Cobrar en Ventanilla (*Unpaid Open Checks*)** desde **Kore Drive-Thru Voice AI** bajo `Dining Option = Drive-Thru` directo al KDS de Cocina/Parrilla y a la pantalla de cobro de Ventana. |
| `menus.menu:read` | Lectura de Catálogo | **Sincronización Menus V3**: Mantener sincronizados platillos, precios en `USD`, grupos de modificadores multinivel y disponibilidad (*86ing*) en las 15 sucursales. |
| `dining_options:read` | Lectura de Configuración | **Mapeo Dinámico de Canales (`GUID -> Nombre`)**: Resolver dinámicamente por sucursal los GUIDs de **`Drive-Thru`**, **`Take Out`**, **`Curbside`** y **`Delivery`** sin valores fijos (*hardcoded*). |
| `restaurants:read` | Lectura de Tiendas | **Descubrimiento Centralizado**: Validar estado operativo, configuración fiscal y horarios comerciales de las 15 sucursales activas. |
| `credit_cards.authorization:write` | Escritura Financiera *(Opcional en App Móvil)* | **Cobro Digital en App Móvil**: Tokenización y autorización de tarjetas bancarias si se utiliza la pasarela nativa de Toast en pedidos móviles pre-pagados *(no requerido para Drive-Thru Pay-at-Window, donde el cobro ocurre físicamente en la terminal Toast de ventana)*. |

---

## ❓ 3. Las 12 Preguntas Técnicas Clave para el Equipo de Toast

1. **Inyección de Cuenta Abierta en Drive-Thru (*Unpaid Open Check / Pay-at-Window* — Prioridad Crítica)**:  
   Para **Kore Drive-Thru Voice AI** (6 sucursales / 7 carriles), ¿cuál es la estructura exacta del payload en `POST /orders/v2/orders` bajo `Dining Option = Drive-Thru` (omitir el arreglo `payments` o estado específico de check abierto) para garantizar que la orden **se envíe y dispare automáticamente (*auto-fire*) en todas las estaciones KDS de Cocina/Parrilla** en el instante en que el auto confirma en el poste, quedando simultáneamente como **cuenta abierta por cobrar** en la terminal Toast POS de Ventana?
2. **Identificación de Carril en KDS y Modificación en Ventanilla (Doble Carril)**:  
   En nuestra sucursal de doble carril **Los Ángeles (Central y Washington)** (Carril 1 y Carril 2) y en las 5 sucursales Drive-Thru de 1 carril, ¿qué campo (`tabName` en el check, ej. `"DT Carril 1 - #042"`, `externalId` o `notes`) recomienda Toast para identificar visualmente el carril y orden del vehículo tanto en el KDS como en la terminal de Ventana, y cómo se comporta el check abierto si la cajera agrega o ajusta un producto en ventanilla antes de cobrar?
3. **Modalidad Contractual de Cobro en App Móvil (Pre-Pagado)**:  
   Para los pedidos pre-pagados de la App Móvil, ¿Toast autoriza procesar pagos con nuestra pasarela certificada (Stripe) cerrando el check bajo un *Other Payment Option* (`OTHER`), o requiere tokenización vía **Toast Credit Cards API**?
4. **Despacho de Delivery en App Móvil (TDS vs DoorDash Drive)**:  
   ¿Nuestra cuenta corporativa tiene habilitado **Toast Delivery Services (TDS)** vía API para despacho automático, o debemos enrutar entregas propias mediante nuestra integración directa con DoorDash Drive API?
5. **Mapeo Dinámico de `Dining Options` por Tienda**:  
   Dado que los GUIDs de `Dining Option` cambian por tienda en Toast, ¿confirmamos el uso de `/config/v2/diningOptions` por `Toast-Restaurant-External-ID` para resolver dinámicamente `Drive-Thru`, `Take Out`, `Curbside` y `Delivery` en las 15 ubicaciones?
6. **Enrutamiento Automático de Estaciones KDS y Parrilla**:  
   ¿Las órdenes inyectadas vía `POST /orders/v2/orders` (tanto *Open Checks* de Drive-Thru como *Prepaid Checks* de App Móvil) respetan automáticamente al 100% las reglas de enrutamiento por estación configuradas en Toast POS (`Taquería`, `Parrilla Asada/Pastor`, `Cocina`, `Bebidas`)?
7. **Webhooks de Agotamiento en Tiempo Real (*86ing / Stock Inventory*)**:  
   ¿Toast emite webhooks inmediatos cuando un ítem o modificador se marca como agotado (*86ed*) en el POS para que tanto la App Móvil como **Kore Drive-Thru Voice AI** dejen de ofrecerlo al instante?
8. **Políticas de Propinas en Pedidos Móviles (`tipAmount`)**:  
   ¿Cómo debe enviarse `tipAmount` en órdenes móviles pre-pagadas para integrarse limpiamente a las reglas laborales de cada restaurante?
9. **Cálculo Autoritativo y Redondeo de Impuestos CDTFA (`/orders/v2/prices`)**:  
   En California operamos en múltiples jurisdicciones fiscales municipales —ej. **Lynwood** (`11.25%`), **Los Ángeles (Central y Washington)** (`10.25%`), **Rialto** (`7.75%`)— y con reglas específicas para bebidas/modificadores. ¿Podemos invocar `/orders/v2/prices` en baja latencia (`< 400 ms`) al cierre del pedido en el poste de Drive-Thru para que Kore anuncie al conductor el total exacto al centavo (`USD`) que verá en Ventana?
10. **Tienda Sandbox de Certificación (*Toast Sandbox Restaurant*)**:  
    ¿Pueden asignarnos un restaurante **Sandbox** (espejo de menú de **Los Ángeles (Central y Washington)** o **Lynwood**) para certificar extremo a extremo tanto la inyección de *Unpaid Open Checks* (`Drive-Thru`) como *Prepaid Checks* (`Take Out / Delivery`) y anulaciones sin afectar tiendas en vivo?
11. **Límites de Tráfico (*Rate Limits* RPM/RPS) en Horas Pico**:  
    Considerando 15 sucursales en almuerzo y cena (App Móvil + 7 carriles activos de Drive-Thru cotizando `/orders/v2/prices` e inyectando `POST /orders/v2/orders`), ¿cuáles son los límites de peticiones por segundo/minuto asignados a nuestro `clientId`?
12. **Suscripción a Webhooks de Ciclo de Vida de Orden**:  
    ¿Cuál es el procedimiento para registrar nuestro endpoint seguro (`https://sistema.tacosgavilan.com/api/webhooks/toast`) a los eventos `ORDER_CREATED`, `ORDER_UPDATED`, `ORDER_FULFILLED` y `CHECK_CLOSED` (para conciliar automáticamente en nuestra telemetría de Drive-Thru cuándo se cobró y cerró en ventana cada orden tomada por Kore)?

---

## ✉️ 4. Plantilla de Correo Oficial para Enviar a Toast (English)

**Subject:** Custom Integration Scope Request (`orders:write` & `prices:read`) — Tacos Gavilan (15 Locations: Official Mobile App & First-Party Drive-Thru Voice AI)

**To:** [Toast Account Executive / Toast Partner Integrations & Custom Integrations Team]  
**From:** Carlos Velazquez, IT & Systems Manager — Tacos Gavilan (`carlos@tacosgavilan.com` | `(424) 319-5019`)  
**Client ID:** `[TOAST_CLIENT_ID]`  
**Restaurant Group:** **Tacos Gavilan** — 15 Active Locations across Southern California (Corporate HQ: 5182 Malabar Street, Vernon, CA 90058 | `https://tacosgavilan.com`)

Dear Toast Account Team and Partner Integrations Team,

I am writing on behalf of **Tacos Gavilan** (15 active Toast POS restaurant locations across Los Angeles, Orange, and San Bernardino counties) to initiate our **Toast Custom Integration Track** activation and enable order-pricing and order-injection scopes on our machine client credentials (`TOAST_MACHINE_CLIENT`).

Our internal engineering team has built and production-hardened two first-party ordering channels powered by a single unified Toast API integration:

1. **Tacos Gavilan Official Mobile & Web Ordering (15 Locations — Prepaid Orders)**:
   - First-party iOS, Android, and Web ordering (`Take Out`, `Curbside`, and `Delivery`) built on Toast Menus V3 contracts, cryptographic SHA-256 cart validation, and an atomic PostgreSQL transactional outbox.
2. **Kore Drive-Thru Voice AI (6 Drive-Thru Locations / 7 Physical HME Lanes — Unpaid Open Check / Pay-at-Window)**:
   - Our proprietary bilingual (Spanish / English) Drive-Thru Voice AI connected directly to our physical `HME EOS|HD` drive-thru base stations across all **6 Tacos Gavilan drive-thru restaurants (7 physical lanes total**, led by our dual-lane **Los Angeles (Central & Washington)** location and **Lynwood**, plus 4 additional single-lane drive-thrus).
   - **Critical Drive-Thru Workflow Requirement (*Unpaid Open Check / Pay-at-Window Injection*)**: Unlike prepaid mobile orders, our drive-thru guests place their order at the exterior speaker post and **pay in person at the Drive-Thru Window** (cash or physical EMV/NFC card on the window Toast terminal). Therefore, we specifically require **Unpaid Open Check Injection** (`POST /orders/v2/orders` under `Dining Option = Drive-Thru`, without pre-closing payment) that **immediately auto-fires prep tickets to our Grill & Kitchen KDS screens** while appearing simultaneously as an **open unpaid check on the Drive-Thru Window cashier's Toast POS terminal** (with lane/order identification in `tabName` and exact CDTFA tax from `/orders/v2/prices`) ready for instant window payment.

### Requested Scopes (`TOAST_MACHINE_CLIENT`)
Currently, our credentials return **`HTTP 403 / Error Code 10010`** (*"You are not permitted to access this resource"*) on `/orders/v2/prices` and `/orders/v2/orders`. We respectfully request enabling:
1. `orders.prices:read` — Low-latency authoritative CDTFA tax and check total calculation prior to mobile checkout and prior to verbal drive-thru total confirmation at the speaker post.
2. `orders.orders:write` — Direct injection of both **Unpaid Open Checks (`Dining Option = Drive-Thru`, KDS auto-fire + Pay-at-Window)** and **Prepaid Checks (`Take Out`, `Curbside`, `Delivery`)**.
3. `menus.menu:read` — Menus V3 catalog, modifier groups, and 86ing availability sync.
4. `dining_options:read` — Dynamic per-store GUID resolution for `Drive-Thru`, `Take Out`, `Curbside`, and `Delivery`.
5. `restaurants:read` — Multi-location configuration and operating hours discovery across all 15 stores.

### Key Technical Alignment Points for Onboarding & Sandbox
1. **Drive-Thru Unpaid Open Check Payload & KDS Auto-Fire**: Please confirm the exact `POST /orders/v2/orders` payload parameters (and any required POS/Kitchen Setup setting in Toast Web, such as firing unpaid API drive-thru checks directly to KDS) so that speaker-post orders fire immediately to Grill/Kitchen KDS stations and remain open on the Window POS terminal for cash/card tender.
2. **Lane Identification at Window POS (`tabName` / `externalId`)**: Recommended field to label dual-lane checks (e.g., `"DT Lane 1 - #042"` vs `"DT Lane 2 - #043"` at our **Los Angeles (Central & Washington)** dual-lane drive-thru) on both KDS tickets and the Window cashier screen.
3. **Mobile App Payment & Delivery Model**: Confirming approval to settle prepaid mobile orders via our certified Stripe gateway using a dedicated Toast `OTHER` payment type (or Toast Credit Cards API if required), alongside our DoorDash Drive / TDS delivery dispatch setup.
4. **Sandbox Environment & Webhooks**: Provisioning a Toast Sandbox test restaurant (cloned from **Los Angeles (Central & Washington)** or **Lynwood**) to complete end-to-end certification, plus registering `https://sistema.tacosgavilan.com/api/webhooks/toast` for real-time `ORDER_CREATED`, `ORDER_FULFILLED`, and `CHECK_CLOSED` lifecycle webhooks.

Please let us know the next steps, any Custom Integration agreement forms to sign, and your availability this week for a brief technical kickoff call.

Sincerely,

**Carlos Velazquez**  
IT & Systems Manager  
**Tacos Gavilan**  
5182 Malabar Street, Vernon, CA 90058  
Direct: `(424) 319-5019` | Email: `carlos@tacosgavilan.com`  
Web: `https://tacosgavilan.com`
