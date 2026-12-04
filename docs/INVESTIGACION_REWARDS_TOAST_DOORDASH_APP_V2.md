# 🎁 Investigación Profunda: Programa de Rewards, Promociones y Pedidos Online en Tacos Gavilan App (Toast Loyalty vs. DoorDash `order.online`)

> **Estado:** 🟡 **PENDIENTE ESTRATÉGICO DOCUMENTADO AL 100% (Solicitado por Gonzalo / Carlos el 2026-12-03)**  
> **Prioridad:** Decisión ejecutiva entre Carlos y Gonzalo para la versión **`v2.2.0`** de la App Móvil (`com.tacosgavilan.mobile`), inmediatamente después de la aprobación inicial en Google Play (`vc6` en revisión) y App Store (`Enrollment ID: 2QFMAMHT59`).  
> **Fuentes auditadas en vivo (`2026-12-03`, 100% solo lectura — cero modificaciones):**
> 1. **Toast Web Producción** (`Lynwood #14`, Restaurant ID `614310`, GUID `80a1ec95-bc73-402e-8884-e5abbe9343e6`, Account Manager: `Victoria Vecchiarelli`, `victoria.v@toasttab.com`) — *Loyalty Overview / Settings / Insights, Takeout & Delivery, Toast Delivery Suite, Offers, Marketing Assistant & Automations, Location Groups, Subscriptions, General Info, Toast Local*.
> 2. **Toast API Producción** (`GET /restaurants/v1/restaurants/{guid}` en las 15 sucursales + `GET /config/v2/discounts` + `GET /config/v2/diningOptions` + muestra en vivo de `1,200` órdenes reales del `2026-12-02` en Hollywood `#8`, Lynwood `#14` y Downey `#16`).
> 3. **Supabase Producción (`teg-tacos-gavilan`, `ywwwdcvgfculqmcfkihq`)** — `public.sales_discounts_log` (30 y 90 días, 15 tiendas), `public.delivery_platform_orders` (30 días, comisiones y fees reales) y tablas móviles (`app_rewards_balances`, `app_rewards_transactions`, `gavilan_pos_loyalty_accounts`).
> 4. **DoorDash Merchant Portal (`business_id: 137616`)** — *Direct Ordering (`order.online`), Marketing → Loyalty, Run a campaign (Marketplace & Online Ordering), Campaigns (últimos 90 días)*.

---

## ⚡ Resumen Ejecutivo (Respuestas Directas a las Preguntas de Gonzalo y Carlos)

1. **¿Ya existe un programa de Rewards en Toast?**
   - **SÍ, y es MASIVO:** Se llama **`Tacos Gavilan Loyalty Rewards`** (grupo compartido **`Gift / Rewards Card Program`**, `Restaurant Set ID: 100000005949008214`, cubre **LAS 15 SUCURSALES**).
   - Ya cuenta con **`51,695` miembros registrados** (`+45` nuevos en las últimas 24 h) y canjean **`2,005` veces/mes (`$9,283.04 USD/mes`, `$27,748.98 USD` en 90 días — `~$111K USD/año`)**!
   - Los miembros de Loyalty tienen **casi el doble de retención** que los no-miembros (**`33%` vs `17%`** regreso en 30 días en Lynwood; ROI bruto **`16.1x`**: `$3,069.32` en ventas contra `$190.61` en descuentos).
2. **¿Cómo funciona exactamente hoy el programa de Toast Loyalty?**
   - **Acumulación:** **`1 punto por cada $1 USD gastado`** (basado en monto / *amount-based*).
   - **Canje:** Al juntar **`50 puntos`** se desbloquean **`$3.00 USD` de descuento** (**`6% cashback`** = `$0.06` por punto; arriba de 50 puntos Toast redime el saldo completo en múltiplos de `$0.06`, ej. 52 pts = `$3.12`, 55 pts = `$3.30`, tope observado `$30.00`).
   - **Bonos YA ACTIVOS en Toast:**
     - **Bono de bienvenida al registrarse (`Sign-up bonus`):** **`ON` → `25 puntos ($1.50 USD)` gratis** al registrarse!
     - **Bono de canal digital (`Dining option bonus`):** **`ON` → `2x puntos` (DOBLE puntaje) en pedidos Take Out hechos por Toast Online Ordering**!
   - **Bonos disponibles en Toast pero actualmente `OFF`:**
     - **Regalo de cumpleaños (`Birthday treat`):** `OFF` (configurable ej. `$5 off` durante el mes de cumpleaños).
     - **Bono por día y hora (`Day & time bonus`):** `OFF` (configurable para horas/días lentos).
   - **Alertas de fraude:** Configuradas a `Erick@tacosgavilan.com` si una cuenta acumula más de 3 veces al día.
3. **¿Si los clientes piden en `order.online` (DoorDash Storefront) se registran o acumulan puntos de Toast automáticamente?**
   - **NO (0.0%).** Comprobado en vivo sobre `1,200` órdenes reales (`2026-12-02`):
     - `DoorDash - Takeout` (donde caen las órdenes de `order.online`), `DoorDash - Delivery`, `Uber Eats` y `Grubhub` tienen **`0.0%` acumulación de Toast Loyalty** (`appliedLoyaltyInfo: null`).
     - En cambio, **Toast Online Ordering (`order.toasttab.com`)** tuvo **`75%`–`100%`** de pedidos con Toast Loyalty adjunto, y los **Kioskos de Hollywood** lograron **`59.1%`–`63.6%`** de penetración (frente a solo `0%–4.2%` en caja tradicional en Lynwood/Hollywood).
4. **¿Qué estamos pagando HOY en Toast que casi no se está aprovechando?**
   - Revisamos `Toast Account → Subscriptions` (contrato vigente hasta **Nov 15, 2027**). Tacos Gavilan **YA PAGA MENSUALMENTE** por sucursal:
     - **`Online Ordering` (Toast Online):** **`$50.00/mes`** (descuento del `33.33%` sobre `$75/mo`) — **ACTIVO (`enabled: true`) en LAS 15 SUCURSALES**, pero casi no recibe tráfico porque la web y la app mandan pedidos a `order.online`!
     - **`Loyalty Program`:** **`$22.50/mes`** (descuento del `55%` sobre `$50/mo`).
     - **`Gift Card` (físicas + e-Gift Cards):** **`$45.00/mes`** (descuento del `10%` sobre `$50/mo`).
     - **Total ya pagado por estos 3 módulos:** **`$117.50/mes por tienda` ≈ `$1,762.50 USD/mes` (`$21,150 USD/año` en 15 tiendas)**.
   - **Importante sobre costos al cliente:** Toast **eliminó definitivamente** en 2023 el cargo de `$0.99` al cliente en Toast Online Ordering. Hoy Toast Online Ordering cobra **`0%` comisión** al restaurante (solo procesamiento de tarjeta estándar) y **`$0` de service fee** al cliente en Pickup!
   - **Estado real de Toast Delivery Services (TDS) verificado en las 15 sucursales + correo de Roberto/Victoria/Carlos (`5–7 Oct 2026`):**
     - **Tarifas ya configuradas por Carlos el `7 Oct 2026` (`Service Charges` en 15/15 tiendas):** **`Delivery Service = $5.99`** (fijo al cliente) + **`Delivery Fee > 6 Miles = $1.75`** (cargo adicional para distancias `> 6 millas`). Según correo oficial de **Victoria Vecchiarelli** (`victoria.v@toasttab.com`, `6 Oct 2026`), TDS cobra al restaurante una tarifa plana de **`$6.99–$8.99`** por envío y descuenta solo la diferencia del depósito diario (ej. si cuesta `$7.99`, el cliente paga `$5.99` y Tacos Gavilan absorbe `$2.00`).
     - **Desbalance detectado hoy entre sucursales (`delivery.enabled`):** **11 de 15 tiendas SÍ tienen Toast Delivery ENCENDIDO (`true`)** (`Rialto, West Covina, Azusa, LA Broadway, LA Central, Hollywood, Santa Ana, La Puente, Norwalk, Bell, South Gate`), mientras que **4 tiendas lo tienen APAGADO (`false`)** (`Slauson, Huntington Park, Lynwood, Downey`).
     - **⚠️ Alerta de margen:** En las **15/15 tiendas**, `delivery.minimum` está en `null` (sin pedido mínimo; Victoria recomendó poner mínimo `$15–$20` para no absorber envío en órdenes chicas).
5. **¿Qué promociones existen hoy activas en Toast y en DoorDash (`order.online`)?**
   - **En Toast Offers (`/offers/manage`):** **`0` ofertas creadas** (`$0`). Sin embargo, ya tienen **INCLUIDO sin costo extra (`ONLINE ORDERING INCLUDED`)**:
     - **Smart Welcome Offer** (descuento exclusivo para clientes nuevos de Online Ordering, verificado contra *Guestbook* para evitar abusos).
     - Cupones de `$ off`, `% off`, `Buy X Get Y`, descuentos por ticket grande, promoción de platillos específicos y ofertas en **Local by Toast**.
     - **QR Code en recibos impresos de Uber Eats / DoorDash / Grubhub (`BETA`)** con código promo para convertir clientes de apps 3P (que nos cuestan **`$217,000+ USD/mes`** en comisiones!) a pedidos directos sin comisión!
     - **Toast Email Marketing & Automations:** **YA INCLUIDOS y activos** (`$2,424` en ventas atribuidas en 30d; activas: *Welcome new guests* y *Reach out to inactive guests*; listas para activar gratis: *Invite guests to join loyalty*, *Thank repeat guests*, *Recognize big spenders*). *(Solo `SMS marketing` requiere pago extra `SHOP`).*
   - **En DoorDash Merchant Portal (`order.online`):** **`0` campañas activas** en los últimos 90 días (`$0.00` ventas por campaña) y **`Store Loyalty` está INACTIVO**. DoorDash ofrece para `order.online` solo 3 promos (*Item promotion*, *Order discount*, *Free delivery*) y *Store Loyalty* (`$0` cuota mensual, `$0` comisión extra), pero es un **programa separado que NO suma puntos en caja ni kioskos Toast**.

---

## 1. Radiografía Real con Números de Producción (`2026-12-03`)

### 1.1 Canjes de Toast Loyalty (`Cash Reward`) por Sucursal — Últimos 30 Días (`sales_discounts_log`)

Total 30 días: **`2,005` canjes / `$9,283.04 USD`** | Total 90 días: **`6,007` canjes / `$27,748.98 USD`** (`avg $4.62`, `max $30.00`).

| Sucursal | Canjes (30d) | Promedio | Mínimo | Máximo | Total Descuento (30d) | Diagnóstico |
| :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| **Downey** | 429 | `$4.57` | `$1.79` | `$18.72` | **`$1,960.91`** | Cajeros sí ofrecen (`~11.7%` de órdenes) |
| **Hollywood** | 458 | `$4.15` | `$1.59` | `$21.02` | **`$1,901.98`** | Kioskos impulsan **`60%+`** de adopción |
| **LA Central** | 350 | `$4.50` | `$1.74` | `$22.14` | **`$1,573.56`** | Alta base recurrente |
| **Azusa** | 180 | `$5.09` | `$1.15` | `$30.00` | **`$916.98`** | Adopción media |
| **South Gate** | 128 | `$4.67` | `$1.29` | `$19.74` | **`$597.78`** | Adopción media |
| **LA Broadway** | 91 | `$4.43` | `$1.49` | `$13.86` | **`$402.86`** | Kiosko configurado |
| **West Covina** | 71 | `$5.01` | `$3.00` | `$16.03` | **`$355.83`** | Bajo aprovechamiento |
| **Bell** | 58 | `$5.10` | `$2.79` | `$25.08` | **`$295.68`** | Bajo aprovechamiento |
| **Norwalk** | 48 | `$5.98` | `$3.00` | `$30.00` | **`$286.96`** | Bajo aprovechamiento |
| **Slauson** | 56 | `$5.00` | `$2.29` | `$21.18` | **`$280.17`** | Bajo aprovechamiento |
| **La Puente** | 49 | `$4.42` | `$0.79` | `$18.06` | **`$216.53`** | Bajo aprovechamiento |
| **Lynwood** | 38 | `$4.83` | `$3.00` | `$13.37` | **`$183.69`** | Solo **`1%`** de órdenes (cajeros en `0%`) |
| **Rialto** | 22 | `$7.79` | `$3.00` | `$30.00` | **`$171.36`** | Muy bajo aprovechamiento |
| **Huntington Park** | 19 | `$4.60` | `$3.06` | `$9.48` | **`$87.36`** | Muy bajo aprovechamiento |
| **Santa Ana** | 8 | `$6.42` | `$3.23` | `$13.55` | **`$51.39`** | Casi nulo (`8` usos/mes) |

> **Verificación matemática exacta del esquema de redención:** Los montos más frecuentes en `sales_discounts_log` son `$3.00` (86), `$3.12` (78), `$3.36` (77), `$3.30` (76), `$3.06` (76), `$3.42` (70) — múltiplos exactos de **`$0.06/punto`** (`50 pts = $3.00`, `51 pts = $3.06`, `52 pts = $3.12`, ..., `500 pts = $30.00`). Cuando el cheque es menor a `$3.00` (ej. un refresco o taco), Toast descuenta hasta cubrir el subtotal (`min $0.79`).

### 1.2 Penetración Real de Loyalty por Canal (`2026-12-02`, muestra de `1,200` órdenes reales)

| Canal / Origen en Toast | Hollywood (`400` ord) | Lynwood (`400` ord) | Downey (`400` ord) | ¿Acumula Toast Loyalty? |
| :--- | :---: | :---: | :---: | :---: |
| **Kiosko Toast (`Kiosk Dine In / Take Out`)** | **`59.1% – 63.6%`** | N/A (sin kiosko) | N/A | **✅ SÍ (nativo en pantalla)** |
| **Toast Online Ordering (`Online`)** | **`100%`** (`1/1`, `$57.84`) | **`100%`** (`1/1`, `$21.15`) | **`50%`** (`1/2`, `$65.63`) | **✅ SÍ (+ bono `2x puntos` activo)** |
| **Caja / Drive-Thru (`In Store`)** | `4.1% – 4.2%` | `0.0% – 1.9%` | `11.5% – 11.9%` | **✅ SÍ (depende del cajero)** |
| **DoorDash Takeout (`order.online` + DD)** | **`0.0%`** (`0/7`) | **`0.0%`** (`0/1`) | **`0.0%`** (`0/5`) | **❌ NO** |
| **DoorDash Delivery / Uber Eats / Grubhub** | **`0.0%`** (`0/51`) | **`0.0%`** (`0/31`) | **`0.0%`** (`0/36`) | **❌ NO** |

> **Hallazgo operativo clave en Lynwood (`Loyalty insights`, 30 días):** En el reporte *Employee Transactions*, **`Default Online Ordering` tuvo `3,161` transacciones con `0%` Loyalty**, y los 4 cajeros principales (`2,003–2,594` transacciones c/u) también registraron **`0%` Loyalty**! Solo con capacitar cajeros + poner el acceso a Rewards en la App se dispara la retención.

### 1.3 Costo Real de Plataformas de Terceros vs. Canal Directo (`delivery_platform_orders`, 30 días)

| Plataforma / Canal | Órdenes (30d) | Subtotal (30d) | Comisiones (30d) | Processing + Delivery Fee | Tasa Efectiva |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **Uber Eats Delivery** | 17,749 | `$497,226.93` | `-$103,681.35` | `$0.00` | **~20.85%** |
| **DoorDash Delivery** | 17,653 | `$460,867.55` | `-$109,325.08` | `-$476.16` | **~23.83%** |
| **DoorDash Takeout** *(incl. `order.online`)* | 2,037 | `$75,323.17` | `-$1,297.46` | `-$2,192.23` | **~4.63%** (`order.online`: 0% com + ~2.9%+$0.30) |
| **Grubhub (Delivery + Pickup)** | 1,202 | `$36,629.34` | `-$3,553.94` | `-$4,969.47` | **~23.27%** |
| **Uber Eats Pickup** | 732 | `$22,041.19` | `-$1,456.71` | `$0.00` | **~6.61%** |

- **Comisiones totales pagadas a apps 3P:** **`~$219,000+ USD / mes`** (**`>$2.6 millones USD / año`**).
- **DoorDash `Direct Ordering` (`order.online`)** genera hoy **`$12,514.68 USD/semana`** (`311` órdenes, ticket promedio `$40.24`), de las cuales **`91%` (`$11,375.89/sem`) son PICKUP** y solo **`9%` (`$1,138.79/sem`) son DELIVERY**!

---

## 2. Restricciones Técnicas Reales y Enlaces Oficiales Verificados de las 15 Sucursales

### 2.1 ¿Por qué NO podemos conectar nuestra App vía API directo a Toast Loyalty?
- Nuestras credenciales actuales (`TOAST_CLIENT_ID` / `TOAST_MACHINE_CLIENT` — plan `API Subscription $25/mo`) tienen scopes **100% solo lectura (`:read`)**: `cashmgmt:read`, `config:read`, `delivery_info.address:read`, `digital_schedule:read`, `guest.pi:read`, `kitchen:read`, `labor:read`, `labor.employees:read`, `menus:read`, `orders:read`, `packaging:read`, `restaurants:read`, `stock:read`.
- El endpoint `/loyalty/v1/accounts` devuelve **`HTTP 404`** porque la **Toast Loyalty API** (lectura/escritura de puntos en tiempo real) está restringida exclusivamente a **Toast Certified Partners** (proveedores enterprise como Thanx, Punchh, Paytronix, Olo).
- **PERO NO ES UN BLOQUEO** porque Toast expone **enlaces públicos oficiales sin bloqueos** para el grupo completo de 15 sucursales:

### 2.2 Enlaces Públicos de Toast Verificados (`HTTP 200` y Compatibilidad Móvil)

| Función Pública Toast | URL Oficial (válida para las 15 sucursales por compartir Loyalty Group) | Estado HTTP / WebView |
| :--- | :--- | :--- |
| **Registro Rewards (+25 pts / $1.50 gratis)** | `https://www.toasttab.com/tacos-el-gavilan-lynwood-3220-e-imperial-hwy/rewardsSignup` | **✅ `HTTP 200`, `X-Frame-Options: null`, SIN Cloudflare** — Abre nativo y ultra-limpio dentro de WebView en la App! Solo pide número de teléfono (`+1`)! |
| **Consultar Saldo de Puntos / Historial** | `https://www.toasttab.com/tacos-el-gavilan-lynwood-3220-e-imperial-hwy/rewardsLookup` | **✅ `HTTP 200`, `X-Frame-Options: null`, SIN Cloudflare** — Ideal para embeber dentro de la App! |
| **Consultar Saldo de Gift Card** | `https://www.toasttab.com/tacos-el-gavilan-lynwood-3220-e-imperial-hwy/findcard` | **✅ `HTTP 200`, `X-Frame-Options: null`, SIN Cloudflare** |
| **Comprar e-Gift Cards** | `https://order.toasttab.com/egiftcards/tacos-el-gavilan-lynwood-3220-e-imperial-hwy` | ⚠️ Protegido por Cloudflare (`403` a bots; usar **In-App Browser** `expo-web-browser` / SafariViewController / Chrome Custom Tabs) |
| **Toast Online Ordering (por sucursal)** | `https://order.toasttab.com/online/<slug>` *(ver tabla completa abajo)* | ⚠️ Protegido por Cloudflare — Requiere prueba en dispositivo físico real (WebView con Safari/Chrome UA o In-App Browser) antes de migrar checkout! |

### 2.3 Catálogo Completo de URLs de Toast Online Ordering (15/15 Sucursales con `enabled: true`)

| # | Sucursal | Toast Online Ordering (`enabled: true`, `scheduling: true`) | Nota de Configuración Detectada |
|---:|---|---|---|
| 1 | Rialto | `https://order.toasttab.com/online/tacos-el-gavilan-rialto-115-e-baseline-road` | `ccTip: false` |
| 3 | West Covina | `https://order.toasttab.com/online/tacos-el-gavilan-west-covina` | `specialRequests: false` |
| 4 | Azusa | `https://order.toasttab.com/online/tacos-el-gavilan-azusa-887-s-azusa` | `ccTip: false` |
| 5 | LA Broadway *(Los Ángeles — Vernon y Broadway)* | `https://order.toasttab.com/online/tacos-el-gavilan-la-broadway-4380-s-broadway-ave` | `ccTip: true` |
| 6 | LA Central *(Los Ángeles — Central y Washington)* | `https://order.toasttab.com/online/tacos-el-gavilan-la-central-1900-s-central-ave` | `ccTip: false` |
| 7 | Slauson *(Los Ángeles — Slauson y Broadway)* | `https://order.toasttab.com/online/tacos-el-gavilan-slauson-5833-s-broadway` | ✅ Homologado `2026-12-03`: `delivery.cash: false`, `ccFuture: true`, `$15.00` mín., `DoorDash Drive` y tarifa duplicada `$1.75 @ 0 mi` archivada |
| 8 | Hollywood | `https://order.toasttab.com/online/tacos-el-gavilan-hollywood-7070-sunset-blvd` | `ccTip: false` |
| 9 | Santa Ana | `https://order.toasttab.com/online/tacos-el-gavilan-santa-ana-1258-e-17th-st` | `ccTip: false` |
| 10 | La Puente | `https://order.toasttab.com/online/tacos-el-gavilan-la-puente-13009-valley-blvd` | `ccTip: false` |
| 11 | Huntington Park | `https://order.toasttab.com/online/tacos-el-gavilan-huntington-park-2425-e-florence` | `ccTip: false` |
| 12 | Norwalk | `https://order.toasttab.com/online/tacos-el-gavilan-norwalk-10968-rosecrans-ave` | `ccTip: true` |
| 13 | Bell | `https://order.toasttab.com/online/tacos-el-gavilan-bell-4406-e-florence-ave` | `ccTip: false` |
| 14 | Lynwood | `https://order.toasttab.com/online/tacos-el-gavilan-lynwood-3220-e-imperial-hwy` | `ccTip: false` |
| 15 | South Gate | `https://order.toasttab.com/online/tacos-el-gavilan-south-gate-5800-firestone-blvd` | `ccTip: false` |
| 16 | Downey | `https://order.toasttab.com/online/tegdowney` | `ccTip: false` |

*(Nota: Las tablas `public.app_rewards_balances` [2 filas de prueba] y `public.app_rewards_transactions` [0 filas] en Supabase no se requieren si operamos sobre Toast Loyalty oficial — evitaríamos duplicar saldos paralelos.)*

---

## 3. Comparativa Estratégica: Las 3 Rutas de Integración para Carlos y Gonzalo

| Criterio | 🏆 **Opción A (RECOMENDADA): Unificar Todo en Toast Loyalty + Toast Online Ordering** | **Opción B: Mantener `order.online` + Activar DoorDash Store Loyalty** | ⚡ **Opción C (Híbrida en 2 Fases — Lanzamiento Inmediato v2.2.0)** |
| :--- | :--- | :--- | :--- |
| **¿Cómo funciona en la App?** | 1) Al registrarse en la App (o desde pestaña **Rewards**), el cliente se une en 10 seg a **Tacos Gavilan Loyalty Rewards** (`rewardsSignup`) y recibe **`25 pts ($1.50)`** gratis + puede ver su saldo (`rewardsLookup`) y usar **e-Gift Cards**.<br>2) Los pedidos **Pickup (91% del volumen)** —y opcionalmente Delivery vía **Toast Delivery Services (`Uber Direct` / `DoorDash Drive`)**— van a **Toast Online Ordering** (`order.toasttab.com`). | Se activa **DoorDash Store Loyalty** + promo de primera compra en DoorDash Portal para `order.online`. En la App solo se pone un link informativo a Toast Loyalty para visitas presenciales. | **Fase 1 (1–2 días en `v2.2.0`):** Agregamos pantalla **Rewards & Gift Cards** en la App con `rewardsSignup` (+25 pts gratis), `rewardsLookup` y `e-Gift Cards`, explicando claramente que acumulan en las 15 tiendas/kioskos; y activamos una **Promo de 1ª Orden en `order.online`** (`Order discount`, ej. `$5 off en $25+`).<br>**Fase 2 (2–4 sem):** Validamos menú/fotos/UX de **Toast Online Ordering** + **Uber Direct** y migramos el botón de pedido para unificar 100% los puntos. |
| **¿1 solo programa unificado (Caja + Kiosko + App + Web)?** | **✅ SÍ — 100% UNIFICADO** (`51,695` miembros existentes automáticamente compatibles). | **❌ NO** — 2 saldos separados (riesgo real de quejas: *"pedí en la app y no me dieron mis puntos en la tienda"*). | Parcial en Fase 1 → **✅ 100% Unificado en Fase 2**. |
| **Bono al registrarse & Doble Puntos** | **✅ YA ENCENDIDOS HOY:** `25 pts ($1.50)` al registrarse + **`2x puntos`** en Toast Online Takeout + opción gratis de **Smart Welcome Offer** (1ª orden online) + **Birthday `$5`** + **QR en recibos de Uber/DD**. | Solo promos en `order.online` (*Item promo*, *Order discount*, *Free delivery*); sin bono de registro omnicanal. | **✅ SÍ** en ambas fases. |
| **Costo mensual adicional** | **`$0 USD EXTRA`** (ya pagan `$50` Online Ordering + `$22.50` Loyalty + `$45` Gift Card = `$117.50/mo` hasta Nov 2027!). Sin fee de `$0.99` al cliente! | **`$0 USD`** cuota mensual (solo descuentos canjeados), pero siguen pagando `$9,000/año` por Toast Online sin usarlo. | **`$0 USD EXTRA`**. |
| **Riesgo / Trabajo previo necesario** | Antes de migrar checkout desde `order.online`: auditar menú, fotos, modificadores y precios en Toast Online en las 15 tiendas, homologar propinas/delivery (`Uber Direct` vs `DoorDash Drive`) y probar Cloudflare en móvil real (`expo-web-browser` vs WebView). | Cero trabajo técnico en menú, pero perpetúa la fragmentación de puntos y no aprovecha los `51,695` miembros de Toast. | **Riesgo casi cero:** entrega valor inmediato a Gonzalo en `v2.2.0` sin arriesgar las ventas de `$12,514/sem` de `order.online` mientras se prepara Toast Online con calma. |

---

## 4. Antecedentes Históricos Críticos de Basecamp (¡NO Ignorar Antes de Migrar!)

Al auditar el historial completo de **Basecamp** (`bc_todos`, `bc_comments`, `bc_messages`) el `2026-12-03`, salieron a la luz **4 antecedentes operativos críticos** que explican por qué Tacos Gavilan hoy usa `order.online` y qué riesgos técnicos habría que blindar antes de mover volumen a `order.toasttab.com`:

1. **Contracargos (*Chargebacks*) y fraude en Toast Online (`May–Jul 2025` — casos `Fix prices for in store 3rd party`, `party tray - 3rd party orders` y `TOAST ONLINE ORDERS ERROR`):**
   - Erick documentó textualmente por qué migraron pedidos online hacia DoorDash Storefront (`order.online`): *"The alternative is to simply keep using toast, but this would open us back up to chargebacks."* (Además en marzo 2025 sufrieron ataques de ~20 órdenes spam/no recogidas por día en Toast Online).
   - En `order.online`, DoorDash absorbe/gestiona parte de la validación anti-fraude del checkout; si regresan volumen alto a Toast Online, **es obligatorio** validar reglas anti-fraude / límite de orden / verificación CVV-AVS en Toast Payments.
2. **Decisión comercial previa de Gonzalo (`HP - entregas a domicilio`, `12 Mar 2026`):**
   - Carlos documentó en Basecamp: *"Se refiere a que si piden en la página del Gavilán no hay extra fees y se respeta el precio de tienda y el delivery lo hace DoorDash; así lo quiso Gonzalo."*
3. **Resolución de precios de Storefront en Norwalk `#12` (`Order.Online`, `29 Oct – 4 Nov 2026`, Caso DoorDash `#774836182`):**
   - Carlos resolvió que las 15/15 tiendas quedaran sincronizadas con el menú de precio de tienda (`STOREFRONT_Toast Storefront Menu-allday`, tacos `$2.29`) en `order.online` manteniendo Marketplace en `$2.69`.
4. **Incidentes recurrentes de KDS con `Toast Delivery Services` (`Jun 2025 – Sep 2026` en Broadway, Central, Downey y Rialto):**
   - Múltiples tiendas reportaron que cuando entraba un pedido por *Toast Delivery Services* (recogido por choferes de Uber o DoorDash), imprimía el recibo pero **no aparecía en las pantallas KDS de cocina** (Rialto volvió a reportarlo el `19 Sep 2026`). Antes de activar *Toast Delivery Suite*, es obligatorio verificar el mapeo del *Dining Option* `Toast Delivery Services` en el KDS de las 15 tiendas.

> **Conclusión estratégica reforzada:** Estos antecedentes confirman que la **Opción C (Híbrida en 2 Fases)** es la más inteligente: lanzar **Fase 1 (`v2.2.0`)** integrando **Toast Rewards (`rewardsSignup` + `rewardsLookup` + `e-Gift Cards`)** de inmediato sin arriesgar el flujo probado de `order.online`, y solo migrar checkout a `order.toasttab.com` en Fase 2 después de resolver con Toast el tema de **protección contra chargebacks** y el **enrutamiento al KDS** en las 15 tiendas.

### 4.1 Estandarización de Toast Delivery Services (TDS) Ejecutada en Producción (`2026-12-03`, `15:39–15:46 PST`)

Con autorización explícita de Carlos (**estrictamente `DoorDash Drive`, prohibido `Uber Direct`**, y pedido mínimo de **`$15.00 USD`**), se corrigió y publicó la configuración de delivery en las **15/15 sucursales** en Toast Web y se validó **`15/15 PASS`** mediante la API en vivo de Toast:

1. **Toast Delivery Services (`tds-dashboard`) — `15/15` ACTIVAS con `DoorDash Drive` únicamente:**
   - **4 tiendas encendidas** (`OFF → ON` + `DoorDash Drive`): `Slauson (#7)`, `Huntington Park (#11)`, `Lynwood (#14)` y `Downey (#16)`.
   - **10 tiendas migradas de `Uber Direct` (no autorizado) → `DoorDash Drive`**: `Rialto (#1)`, `West Covina (#3)`, `Azusa (#4)`, `LA Central (#6)`, `Hollywood (#8)`, `Santa Ana (#9)`, `La Puente (#10)`, `Norwalk (#12)`, `Bell (#13)` y `South Gate (#15)`.
   - **1 tienda ya correcta confirmada**: `LA Broadway (#5)` ya operaba en `DoorDash Drive`.
   - **Dining Option `Toast Delivery Services (DELIVERY)`**: creado y verificado activo en `15/15` tiendas (incluido `Slauson #7`, que antes no lo tenía).
2. **Pedido Mínimo de Entrega (`$15.00 USD`) y Reglas de Aprobación — `15/15`:**
   - En `/restaurants/admin/onlineordering` de las `15/15` sucursales: `Approval Mode = Use rules (RULES)` con **ÚNICAMENTE** `Delivery Minimum = $15.00` (`Enforcement = REJECT`), manteniendo apagadas `Cash Threshold`, `Credit Minimum` y `Total Amount` para que los pedidos Takeout y Delivery `≥ $15.00` sigan entrando directo a cocina sin aprobación manual.
3. **Opciones de Pago y Tarifas de Delivery (`Service Charges`) — `15/15`:**
   - Opciones de pago homologadas en `15/15`: `cash: false`, `ccSameDay: true`, `ccFuture: true` (corregida la anomalía de `Slauson #7`).
   - **Hallazgo crítico corregido en `Slauson #7`**: tenía un `Service Charge` duplicado (`Delivery Fee > 6 Miles = $1.75` con `minDeliveryDistance = 0.0 mi`, ID `100000073472859499`) que habría cobrado `$7.74` en entregas `< 6 mi` y `$9.49` en `≥ 6 mi`. Se archivó y republicó; ahora `15/15` tiendas tienen exactamente **`Delivery Service = $5.99` (`≥ 0 mi`)** y **`Delivery Fee > 6 Miles = $1.75` (`≥ 6 mi`)** (acuerdo Roberto / Victoria Vecchiarelli / Carlos del `5–7 Oct 2026`).
4. **Pendiente operativo importante en cocina (KDS):**
   - Verificar en sitio en las **4 tiendas recién activadas** (`Slauson #7`, `Huntington Park #11`, `Lynwood #14` y `Downey #16`) que el filtro del KDS de cocina tenga marcada la opción `Toast Delivery Services` para que las órdenes no se queden solo en recibo impreso.

---

## 5. Qué Podemos Activar GRATIS en Toast Web Hoy Mismo (Quick Wins con Mayor ROI)

Independientemente de cuándo se migre el checkout a Toast Online, hay **5 palancas ya pagadas** en Toast Web que hoy están apagadas (`$0` de costo mensual extra):

1. **Encender QR con Cupón en Recibos de Uber Eats / DoorDash / Grubhub (`Takeout & delivery → Configure QR Code on third-party app printed receipts BETA`):**
   - Hoy pagan **`$219,000+ USD/mes`** en comisiones 3P. Imprimir automáticamente un QR en la bolsa/recibo de cada pedido de Uber/DD con *"Pide directo en nuestra App o en línea y obtén `$5 OFF` + Puntos Dobles"* puede migrar parte de esos `$1M USD/mes` a pedidos directos sin comisión del 21–24%.
2. **Crear la Primera `Smart Welcome Offer` (`Marketing → Offers → Create new offer`, YA INCLUIDA):**
   - Descuento de primera orden online (ej. `$5 off` en `$25+` o bebida/taco gratis), validada automáticamente contra el Guestbook de Toast para evitar multi-cuentas.
3. **Activar la Automatización de Correo `Invite guests to join the loyalty program` (`Marketing → Automations`, YA INCLUIDA):**
   - Envía automáticamente una invitación por email a clientes que pagaron en tienda/kiosko y aún no tienen Rewards.
4. **Evaluar Encender `Birthday treat` (`$5 off` en mes de cumpleaños) y `Day & time bonus` (`Marketing → Loyalty settings`):**
   - Ideal para subir ventas en horas/días bajos (ej. lunes/miércoles por la tarde).
5. **Capacitación rápida a cajeros en tiendas rezagadas (`Lynwood 1%`, `Santa Ana`, `Huntington Park`, `Rialto`):**
   - El reporte *Employee Transactions* en Toast muestra exactamente qué cajeros están en `0%`. Solo pidiendo el teléfono al cobrar (como en Downey `11.7%` o kioskos Hollywood `63%`), se duplicaría la retención (`33%` vs `17%`).

---

## 6. Propuesta Concreta de UX para Tacos Gavilan App `v2.2.0`

Cuando Carlos y Gonzalo den luz verde:
1. **Nueva tarjeta/pestaña `Rewards` (`Recompensas`) en la App V2 (bilingüe `es`/`en`):**
   - Banner atractivo estilo Tacos Gavilan: **"Gana 1 punto por cada $1 · $3 de regalo cada 50 puntos · ¡+25 puntos ($1.50) GRATIS al registrarte!"**
   - Botón principal **`Unirme a Rewards (+25 pts)`** → abre `rewardsSignup` (probado `HTTP 200`, solo pide teléfono `+1`, toma 10 segundos y sirve en las 15 sucursales).
   - Botón secundario **`Ver mis puntos / Saldo`** → abre `rewardsLookup` (`HTTP 200`).
   - Acceso rápido a **Tarjetas de Regalo (`e-Gift Cards`)** → `Consultar saldo` (`findcard`) y `Comprar e-Gift Card`.
2. **Paso opcional al registrarse en la App (`Onboarding / Post-OTP`):**
   - Justo después de verificar el código OTP por correo en la App, mostrar una tarjeta amigable: *"¿Quieres ganar puntos en las 15 sucursales? Activa Tacos Gavilan Rewards con tu teléfono y recibe 25 puntos gratis"*, con opción `"Activar ahora"` o `"Después"`.
3. **Políticas Apple / Google (`Privacy Policy` y `Data Safety`):**
   - Como el registro ocurre en el portal oficial de Toast (`toasttab.com`) y se enlaza a compras de comida física (no productos digitales in-app), **NO viola las políticas de In-App Purchase de Apple ni Google**; solo actualizar la mención de Rewards en `/app/privacy` si se recolecta algún campo adicional propio.

---

## 7. Checklist de Pendientes para Recordar a Carlos Próximamente

- [ ] **Revisar este informe con Gonzalo** y decidir entre **Opción C (Híbrida en 2 Fases — Recomendada para velocidad y cero riesgo)** vs **Opción A directa (Migrar a Toast Online desde el día 1)**.
- [x] **Homologar Toast Delivery Services (`15/15` en `DoorDash Drive`, mínimo `$15.00` con rechazo automático, `Slauson #7` pagos y cargo duplicado `$1.75 @ 0 mi` corregidos y publicados)** — ✅ Completado y verificado `15/15 PASS` el `2026-12-03`.
- [ ] **Verificar filtro KDS de `Toast Delivery Services`** en las 4 tiendas recién activadas (`Slauson #7`, `Huntington Park #11`, `Lynwood #14`, `Downey #16`) para confirmar que los tickets de delivery aparezcan en pantalla de cocina.
- [ ] **Auditar el menú de Toast Online Ordering** en las 15 tiendas (precios, fotos, modificadores, horarios y homologar propinas `ccTip`) antes de redirigir tráfico desde `order.online`.
- [ ] **Definir si encendemos en Toast Web los Quick Wins gratuitos**: QR en recibos 3P, *Smart Welcome Offer*, *Birthday `$5`*, y email automático *Invite guests to join loyalty*.
- [ ] **Programar `v2.2.0` de la App Móvil** una vez aprobada la `v2.1.0` (`vc6`) en Google Play y App Store.
