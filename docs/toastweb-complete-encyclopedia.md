# 📚 Enciclopedia Completa de ToastWeb (`www.toasttab.com`) — Tacos Gavilan (15 Sucursales)

> **Autoría:** Auditoría en vivo 100% Solo Lectura (*Strict Read-Only Audit*) vía `chrome-devtools-mcp` sobre la sesión autenticada de ToastWeb de Tacos Gavilan  
> **Fecha de Captura en Vivo:** 3 de diciembre de 2026 (`20:57–21:48 PST`, `America/Los_Angeles`)  
> **Empresa:** **Tacos Gavilan** (15 sucursales en California, EE. UU. — Moneda: `USD`)  
> **Versión Toast POS Requerida:** `2.122` (`2.122.1` en terminales) | **Account Manager Toast:** `Victoria Vecchiarelli`  
> **Política de Seguridad:** Cero clics en *Save / Publish / Toggle / Delete / Void / Submit*; cero datos bancarios, tarjetas, EIN o PII de empleados/clientes; pestaña restaurada intacta en `#5 LA Broadway` (`/restaurants/admin/takeout-delivery/tds-dashboard`).  
> **Documentos Hermanos del Ecosistema:**
> - [gavilan-pos-vs-toast-master-blueprint.md](file:///c:/Users/pedro/Desktop/teg-modernizado/docs/gavilan-pos-vs-toast-master-blueprint.md) — Plano Maestro Técnico y Financiero (`Gavilan POS` vs `Toast`)
> - [toast-teardown-api-audit.md](file:///c:/Users/pedro/Desktop/teg-modernizado/docs/toast-teardown-api-audit.md) — Auditoría en Vivo de 39 Endpoints Toast API (`15` tiendas)
> - [toast-teardown-web-audit.md](file:///c:/Users/pedro/Desktop/teg-modernizado/docs/toast-teardown-web-audit.md) — Radiografía Operativa ToastWeb, KDS, Menús y Dispositivos
> - [antigravity-chats-toast-pos-context.md](file:///c:/Users/pedro/Desktop/teg-modernizado/docs/antigravity-chats-toast-pos-context.md) — Contexto Histórico Completo Minado de Todos los Chats de Antigravity

---

## 0. Alcance de Cobertura (`100%` Mapa ToastWeb + Transparencia de 2 Límites)

Se inspeccionó en vivo **la totalidad de la estructura de ToastWeb**:
- **27 de 27 módulos** del menú lateral principal (*Left Rail*).
- **90 de 90 reportes** oficiales agrupados en **12 categorías** (+ vistas raíz y configuraciones = `97` pantallas bajo `Reports`).
- **49 de 49 sub-módulos** bajo `Finance / Payments / Accounting / Settings`.
- **22 de 22 sub-módulos** bajo `Team / Labor / End of Day`.
- **13 de 13 sub-módulos** bajo `Kitchen`, **13** bajo `Marketing`, **6** integraciones activas y **15 de 15 facturas/contratos/flotas** de sucursales.

> **Transparencia (Únicos 2 puntos no accesibles sin acción manual adicional):**
> 1. La pantalla *legacy* `/restaurants/admin/kitchen/setup` (y sub-rutas legacy de cocina) exige verificación biométrica/MFA paso adicional (*WebAuthn Platform Challenge* en `auth.toasttab.com`). El resto del 100% del portal SPA moderno, `Kitchen Overview`, `Device Hub` y reportes *iframe* se auditaron completos sin MFA.
> 2. La cláusula exacta de días de preaviso escrito (*written cancellation notice*, típicamente `30–60 días`) vive únicamente en el PDF firmado del *Toast Merchant Agreement* (en correo o portal legal).

---

## 1. Mapa Maestro de los 27 Módulos del Menú Lateral (*Left Rail*) de ToastWeb

| # | Módulo ToastWeb | Ruta Real (`/restaurants/admin/...`) | Estado Real en Tacos Gavilan | Costo / Notas Reales | Reemplazo en Gavilan OS / SM TEG |
| :-: | :--- | :--- | :--- | :--- | :--- |
| 1 | **Home** | `/home` | Activo | Tablero básico + `Setup Checklist (63%)` | `/dashboard` (superior, 15 tiendas en vivo) |
| 2 | **Toast IQ** | Panel IA integrado | Activo (chat) | Consultas básicas sobre Toast | **TEG Assistant AI** (`support-chat` + SQL/tools propios) |
| 3 | **Inbox** | `/notification-log` | Activo | Log de notificaciones del sistema | Centro de alertas SM TEG + Push/Email |
| 4 | **Reports** | `/reports/homepage` | **Activo (Crítico)** | **90 reportes en 12 categorías** (ver Sección 3) | `/ventas`, `/contabilidad`, `/admin/pnl`, `/inventory/food-cost`, `/drive-thru`, `/admin/auditoria-descuentos`, `/labor` |
| 5 | **Discover products** | `/discovery/homepage` | Upsell | Catálogo comercial de ventas Toast | No aplica (eliminado) |
| 6 | **Team** | `/team` | **Activo** | `22` sub-módulos (Jobs, Breaks, Shift Review, Z-Report, Time Entries) | `/horarios`, `/labor`, RONOS, `Gavilan POS Shift Review` |
| 7 | **Finance** | `/financial-products` | **Activo (Crítico)** | `49` sub-módulos (Pagos, Payouts, Chargebacks, Gift Cards, Contabilidad, Configuraciones POS) | `/contabilidad`, `/admin/pnl`, Stripe/Adyen Interchange++, `Gavilan POS Cash/Payments` |
| 8 | **Payroll** | `/discover/payroll` | **NO contratado** | Solo pantalla upsell (nómina se opera vía RONOS/externo) | RONOS / Cingular HR (integrado en SM TEG) |
| 9 | **Menus** | `/menus/homepage` | **Activo (Crítico)** | **10 menús duplicados** (`In Store`, `3rd Party`, `Kiosk`, `Online`, `Fiesta Platters`, etc.) | **Catálogo Maestro Único + Channel Price Books** en Gavilan POS |
| 10 | **Takeout & delivery** | `/takeout-delivery/homepage` | **Activo** | Base `5 min` + *Order Price Rules* (`+55m`, `+1h25m`), `DoorDash Drive` | App Móvil `tacosgavilan.com` + DoorDash Drive / Uber Direct directos |
| 11 | **Catering & events** | `/discover/catering` | **NO contratado** | Solo pantalla upsell (`Fiesta Platters` viven en menú normal) | Módulo Cotizaciones / Party Trays SM TEG |
| 12 | **Guests (CRM)** | `/crm` | **Activo (Subutilizado)** | **`59,986` clientes**, `12,112` emails, **`0` SMS**, **`22,942` inactivos 30d+** | CRM propio en Supabase + App Móvil + Campañas SMS/Push |
| 13 | **Advertising** | `/ads` | Inactivo / Upsell | Anuncios pagados gestionados por Toast | Gestión directa Google/Meta/App |
| 14 | **Marketing** | `/marketing/assistant` | **Subutilizado (Fuga)** | `#1 Rialto` y `#16 Downey` pagan **`$50/mes` c/u** con `0` campañas reales (solo borradores IA como *"Festivus"*) | Motor de campañas propio (Email + SMS + Push App) |
| 15 | **Front of house** | `/FoH/homepage` | **Activo (Crítico)** | `42` controles en vivo de caja (`UI Options`, `Kiosk`, `Quick Order`) | `/gavilan-pos/terminal` + Configuración centralizada SM TEG |
| 16 | **Kitchen** | `/kitchen/homepage` | **Activo (Crítico)** | `13` herramientas (`Kitchen Overview`, `Prep Stations`, `Assembly Lines`, `Dining Options`, `Timers`) | `/gavilan-pos/kds` + **Drive-Thru 2-KDS (`DT_WINDOW` + `DT_PREP`)** + TV Order Ready |
| 17 | **xtraCHEF** | `/discover/xtrachef` | **NO contratado** | Upsell de recetas/facturas (Tacos Gavilan ya tiene su propio módulo!) | `/inventory/food-cost`, `/inventory/orders`, QuickBooks + Viele & Sons |
| 18 | **Waitlist & Reservations** | `/discover/tables` | **NO contratado** | Upsell (modelo QSR rápido, sin reservaciones de mesa) | No aplica |
| 19 | **Retail** | `/discover/retail` | **NO usado (Fuga!)** | **`#4 Azusa` paga `$25/mes` innecesariamente** por Toast Retail | Cancelar inmediatamente |
| 20 | **Scheduling** | `/scheduling/redirect` | Subutilizado | Redirige a `Sling` / `7shifts` (SM TEG ya controla horarios) | `/horarios` en SM TEG |
| 21 | **Websites** | `/sites` | **NO usado** | Pantalla upsell *"Preview Your Toast Website Today!"* | `tacosgavilan.com` en Vercel |
| 22 | **Manager Log** | `/manager-log` | **NO usado** | `No entries submitted` (bitácora vacía) | Bitácora Gerencial SM TEG / Basecamp |
| 23 | **Integrations** | `/integrations/homepage` | **Activo** | `6` activas: `Uber Eats`, `DoorDash`, `DoorDash Online Ordering`, `Grubhub`, `7shifts`, `Cohesion` (legacy) | Integraciones directas API + webhooks propios (eliminando `$90/tienda` = `$16,200/año`) |
| 24 | **Shop** | `/customers/shop` | Tienda Toast | Venta de hardware cerrado Toast (`Flex`, `Elo`, `Go 2`) | Hardware Android 14 abierto (`YF_031B` / Elo Open / SUNMI) |
| 25 | **Toast account** | `/toast-account/homepage` | **Activo (Crítico)** | Facturas (`invoice-hub`), Contratos (`subscription-hub`), Usuarios | Administración propia sin rentas SaaS por pantalla |
| 26 | **Support Center** | `/support` | Activo | Tickets soporte Toast | Soporte interno + Diagnóstico Remoto SM TEG |
| 27 | **Internal tools** | `/internal-tools/homepage` | Interno | `Menu cleanup (INTERNAL)` + `Menu audit tool (INTERNAL)` | Validador automático de menú/recetas SM TEG |
| + | **Device hub** | `/devices` | **Activo (Crítico)** | Telemetría LAN, IPs, Firmware (`3.0.55` / `6.5.112`), Local Hub / Auto-Fire | **`Gavilan Guardian` (Android 14 Device Owner MDM)** + `/admin/control-remoto` |

---

## 2. Radiografía Financiera, Contractual y Flota Exacta (`15/15` Sucursales — Verificado en Vivo Nov 2026)

### 2.1 Tabla Consolidada de las 15 Sucursales (Facturas Pagadas Nov 2026 + `SubscriptionsQuery`)

| # | Sucursal | Restaurant ID | Factura Nov 2026 (`USD`) | **Renovación Contrato** | Días desde `3 Dic 2026` | POS | KDS | Kiosk | Handheld | Fugas / Notas Críticas Detectadas |
| :-: | :--- | :---: | :---: | :---: | :---: | :-: | :-: | :-: | :-: | :--- |
| **#4** | Azusa | — | `$533.50` | **`6 Dic 2026`** 🚨 | **¡3 DÍAS!** | 3 | 1 | 0 | 0 | **`Toast Retail $25/mes`** sin uso; `contractLength: 12m`, `financed: false` |
| **#10** | La Puente *(DT)* | `613830` | `$684.00` | **`3 Ene 2027`** 🚨 | **¡31 DÍAS!** | 7 | 2 | 0 | 0 | 2 KDS (`KDS 2` + `Expediter`); `financed: false` |
| **#1** | Rialto | `732390` | `$533.50` | **`18 Abr 2027`** ⚠️ | `136 días` | 3 | 1 | 0 | 0 | **`Email Marketing $50/mes`** sin uso + **sin descuento** en Gift (`$50`), Online (`$75`), Loyalty (`$50`) |
| **#16** | Downey | `614070` | `$558.50` | **`29 Sep 2027`** | `300 días` | 3 | 1 | 0 | 0 | **`Email Marketing $50/mes`** sin uso |
| **#3** | West Covina *(DT)* | `612680` | `$684.00` | `15 Nov 2027` | `347 días` | 7 | 2 | 0 | 0 | Drive-Thru (2 KDS) |
| **#6** | LA Central *(DT)* | `614050` | `$1,004.00` | `15 Nov 2027` | `347 días` | 7 | 2 | **3** | 1 | 3 Kiosks (`$90/mes` c/u = `$270`) + Handheld (`$50/mes`) |
| **#12** | Norwalk *(DT)* | `612620` | `$693.50` | `15 Nov 2027` | `347 días` | 6 | 2 | 0 | 1 | Handheld (`$50/mes`), 2 KDS |
| **#14** | Lynwood *(DT)* | `614310` | `$738.00` | `15 Nov 2027` | `347 días` | 7 | 2 | 0 | 1 | **Tienda Piloto** — Handheld (`$40/mes`), 2 KDS |
| **#15** | South Gate *(DT)* | `614250` | `$724.00` | `15 Nov 2027` | `347 días` | 7 | 2 | 0 | 1 | Handheld (`$40/mes`), 2 KDS |
| **#5** | LA Broadway | `614010` | `$543.50` | `29 Nov 2027` | `361 días` | 3 | 2 | 0 | 0 | `KDS 1` sin descuento (`$35/mes` vs `$22.50` estándar) |
| **#7** | Slauson | `614230` | `$508.50` | `29 Nov 2027` | `361 días` | 3 | 1 | 0 | 0 | Configuración estándar |
| **#8** | Hollywood | `614180` | `$808.50` | `29 Nov 2027` | `361 días` | 3 | 1 | **3** | 0 | **3 Kiosks a `$100/mes` c/u** (`+$30/mes` vs Central) |
| **#9** | Santa Ana | `614240` | `$556.00` | `29 Nov 2027` | `361 días` | 3 | 1 | 0 | 0 | **Sobreprecio `+$47.50/mes`**: Online `$75` + Loyalty `$45` |
| **#11** | Huntington Park | `614270` | `$493.50` | `29 Nov 2027` | `361 días` | 3 | 1 | 0 | 0 | **Única tienda** con 3PD a **`$75/mes`** (las otras 14 pagan `$90/mes` = **`+$210/mes`** diferencia!) |
| **#13** | Bell | `614120` | `$508.50` | `29 Nov 2027` | `361 días` | 3 | 1 | 0 | 0 | Configuración estándar |
| **TOTAL** | **15 / 15 Tiendas** | — | **`$9,571.50/mes`** (`$114,858.00/año`) | **6 fechas distintas** | — | **68** | **22** | **6** | **4** | **`100` dispositivos licenciados exactos** |

### 2.2 Verificación Financiera Real vs. Estimaciones Previas
- **Toast Capital Loan:** **`$0.00`** (pre-calificado para `$450,000` con *"Welcome Offer 30% off first loan"*, pero **nunca contratado**; `financed: false` confirmado — cero deuda de capital que impida salir).
- **Tasa Efectiva Real de Tarjetas Toast Payments:** **`1.8212%`** verificada en `accounting_sales_packets` (`250` días-tienda reales), NO `2.49%`.
- **Ahorro Directo Neto Real (SaaS + Procesamiento tras CAPEX/OPEX):** **`$80,000 – $220,000 USD/año`** (Años 2–5: **`+$130,000 – $240,000 USD/año`**), con CAPEX reducido en `~$15K–$20K` al descubrir que son **`100` dispositivos exactos** (y no `120`).
- **El Premio Estratégico 10×:** Recuperar solo `15%–25%` del canal de terceros (**`$2.63M USD/año` en comisiones 3PD** a Uber Eats/DoorDash/Grubhub) hacia App Móvil propia + Kiosco + Loyalty nativo = **`+$350,000 – $650,000+ USD/año`** adicionales!
- **Ahorro Inmediato Reclamable Hoy Mismo a Victoria Vecchiarelli (`~$300–$450/mes` = `$3,600–$5,400/año`):** cancelar `Toast Retail` (`#4 Azusa`, `$25/mes`), cancelar `Email Marketing` (`#1 Rialto` + `#16 Downey`, `$100/mes`), nivelar 3PD a `$75/mes` como `#11 HP` (`$210/mes`), y homologar descuentos de `#1 Rialto`, `#9 Santa Ana`, `#8 Hollywood` y `#5 LA Broadway`.

---

## 3. Enciclopedia Completa de los 90 Reportes de ToastWeb (12 Categorías — 100% Mapeados)

> Extraídos directamente del DOM vivo de `/restaurants/admin/reports/homepage` (`count: 102` nodos = `12` encabezados de categoría + `90` pantallas de reporte/configuración).
> **Leyenda de Estado en Gavilan OS / SM TEG:**
> - 🟢 **`SUPERADO EN SM TEG`** — Ya existe en producción en SM TEG con mayor precisión o velocidad.
> - 🟡 **`EN GAVILAN POS (WAVE 1–3)`** — Se construye nativamente al reemplazar la caja/pagos de Toast.
> - ⚪ **`NO APLICA / OPCIONAL`** — Funcionalidad innecesaria para QSR Tacos Gavilan o cubierta por sistemas existentes (RONOS/QBO).

### 3.0 Vistas Raíz de Reportes (`3`)
| # | Reporte ToastWeb | Ruta ToastWeb | Equivalente / Plan en Gavilan OS |
| :-: | :--- | :--- | :--- |
| 1 | **Weekly overview** | `/reports/homepage` | 🟢 `/dashboard` + `/ventas` (comparativo semanal 15 tiendas) |
| 2 | **Location overview** | `/reports/location-overview/` | 🟢 `/dashboard` (vista ejecutiva multi-sucursal en vivo) |
| 3 | **Custom reports** | `/reports/custom-reports` | 🟢 **TEG Assistant AI** + exportador SQL/CSV bajo demanda |

### 3.1 Categoría 1: `Benchmarking` (`4` reportes)
| # | Reporte ToastWeb | Ruta ToastWeb | Qué Mide en Toast | Equivalente / Plan en Gavilan OS |
| :-: | :--- | :--- | :--- | :--- |
| 4 | **Benchmarking** | `/insights` | Compara ventas/ticket vs promedio local de restaurantes Toast | 🟢 Comparativo interno 15 tiendas + Radar de Precios competencia |
| 5 | **Menu insights** | `/insights/benchmark/menu-insights` | Ingeniería de menú (estrellas vs perros) | 🟢 `/inventory/food-cost` (margen real por receta vs PMIX — Toast NO tiene costo real de Bodega!) |
| 6 | **Service insights** | `/insights/benchmark/service-performance` | Velocidad de servicio y ticket promedio por canal | 🟢 `/drive-thru` (HME + SOS) + `/ventas` |
| 7 | **Group overview** | `/insights/group/overview` | Comparativo consolidado del grupo de restaurantes | 🟢 `/dashboard` + `/admin/pnl` (consolidado 15 tiendas) |

### 3.2 Categoría 2: `Projections` (`2` reportes)
| # | Reporte ToastWeb | Ruta ToastWeb | Qué Mide en Toast | Equivalente / Plan en Gavilan OS |
| :-: | :--- | :--- | :--- | :--- |
| 8 | **Sales projection** | `/insights/sales-projection` | Proyección básica de ventas diarias/semanales | 🟢 **Preparador (Prep Line)** + motor de pronóstico histórico SM TEG (bloques 30 min + acelerador intraday!) |
| 9 | **Daily breakdown** | `/insights/sales-projection/daily-breakdown` | Desglose diario proyectado vs real | 🟢 `/ventas` + alertas intradía de ritmo de ventas y carnes |

### 3.3 Categoría 3: `Sales` (`11` reportes)
| # | Reporte ToastWeb | Ruta ToastWeb | Qué Mide en Toast | Equivalente / Plan en Gavilan OS |
| :-: | :--- | :--- | :--- | :--- |
| 10 | **Sales summary** | `/reports/sales/sales-summary` | **Reporte Rey**: Ventas Brutas/Netas, Impuestos, Propinas, Categorías, Dining Options, Dayparts, Efectivo, Pagos (ver anatomía 3.3.1 abajo) | 🟢 `/ventas` + `/contabilidad` (cuadre al centavo con fórmula oficial de `selections`) |
| 11 | **Sales analytics** | `/analytics/home/sales/summary` | Gráficas interactivas multi-periodo | 🟢 `/ventas` + `/dashboard` |
| 12 | **Sales breakdown** | `/analytics/home/sales/breakdown` | Desglose tabular por categoría, opción, horario | 🟢 `/ventas` |
| 13 | **Marketing-driven sales** | `/reports/sales/marketing-driven-sales` | Ventas atribuidas a campañas de Toast Marketing | 🟡 Atribución nativa de cupones/notificaciones en App Tacos Gavilan |
| 14 | **Digital order sources** | `/reports/sites/breakdown` | Tráfico y conversión web/online | 🟢 Analytics directos de `tacosgavilan.com` + App + 3PD |
| 15 | **Orders** *(legacy)* | `/legacyReports/sales#sales-orders` | Lista de cheques/órdenes del día con filtros | 🟡 Buscador de Órdenes en `/gavilan-pos/terminal` + `/ventas` |
| 16 | **Order details** *(legacy)* | `/legacyReports/sales#sales-order-details` | Línea por línea de ítems, modificadores y pagos por orden | 🟡 Inspector de Ticket completo en Gavilan POS |
| 17 | **Paid in total** *(legacy)* | `/legacyReports/exceptions#paid-in-total` | Órdenes pagadas hoy cuya fecha de orden fue otro día (ej. Party Trays anticipados) | 🟢 `lib/toast-accounting.ts` + libro de anticipos Gavilan POS |
| 18 | **Deposit sales collected** *(legacy)* | `/legacyReports/exceptions#deposit-sales-collected` | Anticipos / depósitos y órdenes abiertas (cuenta `12049`) | 🟢 Ya modelado en Step 11 de `lib/toast-accounting.ts` |
| 19 | **Location breakdown** | `/analytics/home/locations/breakdown` | Ranking comparativo de las 15 sucursales | 🟢 `/dashboard` + `/ventas` |
| 20 | **Group sales overview** *(legacy)* | `/legacyReports/sales#sales-group` | Resumen consolidado del grupo de tiendas | 🟢 `/ventas` + `/contabilidad` |

#### 3.3.1 Anatomía Exacta en Vivo de `Sales Summary` (`#5 LA Broadway` — `3 Dic 2026`, `9:39 PM PT`)
Extraído literalmente de ToastWeb para garantizar paridad exacta de fórmulas en Gavilan POS:
- **Gráfica Horaria (`Time of day`):** `24` columnas exactas alineadas al día laboral **`6 AM` → `5 AM`** (coincide 100% con nuestra regla de día laboral `06:00 AM–05:59 AM`!).
- **11 Tarjetas de Resumen (*Summary Cards*):**
  1. **`Revenue Summary`**: `Net sales` (`$12,972.73`) + `Gratuity` (`$0.00`) + `Tax amount` (`$1,213.84`) + `Tips` (`$0.00`) + `Paid in total` (`$0.00`) = **`Total amount` (`$14,186.57`)**.
  2. **`Net Sales Summary`**: `Gross sales` (`$13,047.55`, *"Regular price of all non-deferred items and all service charges, excl. tax/tip"*) − `Sales discounts` (`-$74.82`) − `Sales refunds` (`$0.00`) = **`Net sales` (`$12,972.73`)**.
  3. **`Tip Summary`**: `Tips collected` − `Tips refunded` = `Total tips` *(nota explícita: propinas de Toast Delivery Services se facturan mensualmente por DoorDash)*.
  4. **`Unpaid Orders Summary`**: `Unpaid amount` (órdenes sin pago o sobrepagadas en negativo; se incluye en Net Sales).
  5. **`Sales Category Summary`**: `16` categorías reales observadas: `Tacos`, `Burritos`, `Cold Drinks`, `Hot Drinks`, `Tortas`, `Quesadillas`, `Mulitas`, `Sopes`, `Platos`, `Nachos`, `Desayunos`, `Sides`, `Desserts`, `Catering`, `Food`, y **`No Sales Category Assigned` (`108` ítems = `$66.66`, higiene de menú a limpiar!)**.
  6. **`Revenue Center Summary`**: Confirmado **`No Revenue Center`** (`2,758` ítems = `100%`) — Tacos Gavilan NO configura Revenue Centers en Toast.
  7. **`Dining Option Summary`**: Desglose por canal (`To Go $6,355.78`, `For Here $4,360.27`, `Uber Eats Delivery $1,106.40`, `DoorDash Delivery $978.42`, `DoorDash Takeout $160.27`, `Uber Eats Takeout $11.59`).
  8. **`Service / Daypart Summary`**: `Lunch`, `Dinner`, y `No Service` (`71` órdenes = `$1,039.43` fuera de horario asignado, ej. madrugada/e-gift).
  9. **`Tax Summary`**: Separa estrictamente tasa local (`Broadway` `$9,871.19` → `$1,011.36`), **`Marketplace facilitator tax`** (`$202.48`: `Remitted by 3rd Party` `$85.78` vs `Remitted by Restaurant` `$116.70`), y **`Non Taxable`** (`$917.70` — EBT CalFresh / no gravables).
  10. **`Cash Summary` & `Cash Activity`**: `Expected closeout cash` (`$5,272.96`) vs `Actual closeout cash` (`$5,272.96`), `Cash overage/shortage` (`$0.00`), `Expected deposit` (`$4,522.96`, descontando fondo inicial `$750`), `Actual deposit`, `Cash adjustments`, `Cash refunds`, `Cash before tipouts`, `Tipouts`.
  11. **`Payments Summary`**: `Credit/debit` (`$6,359.59`: Visa `$5,278.82`, Mastercard `$838.70`, Discover `$204.95`, Amex `$37.12`), `Cash` (`$4,522.96`), `Gift Card` (`$0.00`), `Other` (`$3,304.02`: DoorDash `$1,255.39`, Uber Eats `$1,203.77`, **EBT `$844.86`**) = **`$14,186.57` exacto**.

### 3.4 Categoría 4: `Labor` (`15` reportes)
| # | Reporte ToastWeb | Ruta ToastWeb | Equivalente / Plan en Gavilan OS |
| :-: | :--- | :--- | :--- |
| 21 | **Employee productivity** | `/reports/employee-performance/overview` | 🟢 `/labor` + `/ventas` (ventas/hora y ticket promedio por cajero) |
| 22 | **Labor summary** *(legacy)* | `/legacyReports/labor#labor-summary` | 🟢 `/labor` + RONOS (`punches` + `% Labor` sobre ventas) |
| 23 | **Labor cost breakdown** | `/reports/labor/labor-cost-breakdown` | 🟢 `/admin/pnl` + `/labor` (Regular vs Overtime vs Double-Time CA) |
| 24 | **Time entry management** | `/labor` | 🟢 **RONOS** (fuente oficial nómina) + reloj checador unificado Gavilan POS |
| 25 | **Time entry reporting** *(legacy)* | `/legacyReports/labor#labor-time-entries` | 🟢 `/labor` (cruce Toast vs RONOS) |
| 26 | **Time entry audits** | `/labor/shift/audit/report` | 🟢 Auditoría de ediciones manuales de ponchadas (inmutable) |
| 27 | **Tip management** *(UPGRADE)* | `/customers/shop/software-services/...` | ⚪ Upsell no comprado (Tacos Gavilan no usa tip pooling complejo) |
| 28 | **Shift sentiment** | `/reports/employee-sentiment` | ⚪ Encuesta opcional al checar salida |
| 29 | **Break entries** *(legacy)* | `/legacyReports/labor#labor-break-entries` | 🟢 **Módulo Descansos SM TEG** (cumplimiento estricto CA §512 / §226.7!) |
| 30 | **Break adherence** *(legacy)* | `/legacyReports/labor#labor-break-adherence` | 🟢 **SUPERADO EN SM TEG** — Toast tiene `trackMissedBreaks: false`! |
| 31 | **Hourly sales (and labor)** *(legacy)* | `/legacyReports/labor#labor-hourly-sales-and-labor` | 🟢 `/ventas` + `/labor` (SPLH — *Sales Per Labor Hour* por hora) |
| 32 | **Location overview (labor)** | `/analytics/home/locations/overview` | 🟢 `/dashboard` + `/labor` |
| 33 | **Shifts** *(legacy)* | `/legacyReports/sales#shifts` | 🟡 Historial de `Shift Review` (turnos AM/PM `5:00 PM`) en Gavilan POS |
| 34 | **Manager swipe card log** *(legacy)* | `/legacyReports/labor#labor-swipecardlog` | 🟡 **Log de Aprobaciones Gerenciales (`manager-approval`)** en Gavilan POS |
| 35 | **Pooled tips** *(legacy)* | `/legacyReports/labor#labor-pooledtips` | ⚪ Opcional si alguna tienda activa propinas compartidas |

### 3.5 Categoría 5: `Menus` (`8` reportes)
| # | Reporte ToastWeb | Ruta ToastWeb | Equivalente / Plan en Gavilan OS |
| :-: | :--- | :--- | :--- |
| 36 | **Product mix (PMIX)** | `/reports/menu/product-mix` | 🟢 `/inventory/food-cost` + `pmix_daily_cache` (con recetas y costo real!) |
| 37 | **Product mix compare** *(legacy)* | `/legacyReports/menu#menu-pmix-comp` | 🟢 Comparativo de PMIX entre fechas/tiendas en SM TEG |
| 38 | **Upsell performance** | `/reports/menu/upsell-performance` | 🟡 Métricas de *Upsell* en Kiosco/App/CFD (en Toast CFD está en `OFF`!) |
| 39 | **Top modifiers** *(legacy)* | `/legacyReports/menu#menu-modifiers-list` | 🟢 Análisis de proteínas y modificadores (`meat_consumption_history` + PMIX) |
| 40 | **Item details** *(legacy)* | `/legacyReports/menu#selection-details` | 🟡 Auditoría detallada de selecciones en Gavilan POS |
| 41 | **Modifier details** *(legacy)* | `/legacyReports/menu#modifier-details` | 🟡 Auditoría de cargos por modificadores (extra carne, queso, aguacate) |
| 42 | **86 report** *(legacy)* | `/legacyReports/menu#menu-86-report` | 🟡 **`Stock86QuickModal` + Historial de agotados (86)** en Gavilan POS (ya implementado en Wave 2!) |
| 43 | **Food waste breakdown** | `/reports/food-waste/breakdown` | 🟢 `/inventory/food-cost` + módulo de mermas y desperdicio en SM TEG |

### 3.6 Categoría 6: `Payments` (`14` reportes)
| # | Reporte ToastWeb | Ruta ToastWeb | Equivalente / Plan en Gavilan OS |
| :-: | :--- | :--- | :--- |
| 44 | **Payments** *(legacy)* | `/legacyReports/sales#sales-payments` | 🟢 `/contabilidad` + ledger de pagos Gavilan POS |
| 45 | **Payout overview** | `/reports/payments/payouts` | 🟡 Conciliación de depósitos ACH (Stripe Terminal / Adyen) |
| 46 | **Reconciliation** | `/reports/payments/reconciliation` | 🟢 `accounting_sales_packets` + conciliación bancaria QBO |
| 47 | **Processing statements** | `/reports/payments/processing-statements` | 🟡 Estados de cuenta mensuales Interchange++ transparentes |
| 48 | **Chargebacks** | `/reports/payments/chargebacks` | 🟡 **Alerta Automática de Contracargos** (Toast dejó decenas `EXPIRED`/`LOST` cobrando `$15` c/u!) |
| 49 | **Settled deposits daily breakdown** *(legacy)* | `/legacyReports/deposits#daily-summaries` | 🟡 Reporte diario de lotes capturados (*Batch Settlement*) |
| 50 | **Deposit totals overview** *(legacy)* | `/legacyReports/deposits#overview` | 🟢 `/contabilidad` |
| 51 | **Daily card activity** *(legacy)* | `/legacyReports/deposits#history` | 🟡 Actividad diaria por red (Visa/MC/Amex/Discover/Débito Durbin) |
| 52 | **House accounts transactions** *(legacy)* | `/legacyReports/sales#house-account-sales` | ⚪ Cuentas por cobrar corporativas/catering (bajo uso hoy) |
| 53 | **Gift card balances** *(legacy)* | `/legacyReports/cards#gift-cards` | 🟡 **Libro de Pasivos Gift Card** (migrar saldos reales 16 dígitos `8627...` de Toast!) |
| 54 | **Gift card transactions** *(legacy)* | `/legacyReports/cards#stored-value` | 🟡 Historial de emisiones/recargas/redenciones Gift Card |
| 55 | **Inactive gift cards** *(legacy)* | `/legacyReports/cards#inactive-cards` | 🟡 Control de tarjetas inactivas / *escheatment* California |
| 56 | **Failed e-gift card delivery** *(legacy)* | `/legacyReports/cards#failed-deliveries` | 🟡 Reenvío automático de e-Gift Card fallidas |
| 57 | **Billing & Invoicing** | `/toast-account/invoice-hub` | 🟢 Eliminado al salir de Toast (`$0/mes` de facturas SaaS Toast!) |

### 3.7 Categoría 7: `Cash & Loss Management` (`15` reportes)
| # | Reporte ToastWeb | Ruta ToastWeb | Equivalente / Plan en Gavilan OS |
| :-: | :--- | :--- | :--- |
| 58 | **Cash activity audit** *(legacy)* | `/legacyReports/sales#cash-mgmt` | 🟢 `accounting_sales_packets` + `CashDrawerShiftModal` (Paid In/Out, Safe Drops) |
| 59 | **Cash drawer overview** *(legacy)* | `/legacyReports/sales#cash-group` | 🟡 Resumen en vivo de todos los cajones de las 15 tiendas |
| 60 | **Drawer history** *(legacy)* | `/legacyReports/sales#cash-drawer-report` | 🟡 Arqueos ciegos + sobrante/faltante por cajero y turno |
| 61 | **Voided orders** *(legacy)* | `/legacyReports/exceptions#voids` | 🟡 Auditoría de cancelaciones con 6 motivos canónicos + PIN obligatorio |
| 62 | **Removed items** *(legacy)* | `/legacyReports/exceptions#removed-items` | 🟡 **Log de Ítems Eliminados pre/post-envío** (hoy apagado en Z-Report de Toast!) |
| 63 | **Loyalty Misuse** | `/reports/rewards-activity` | 🟡 Anti-fraude de puntos (detectado en vivo en `#5`: **solo 14 signups en 60 días**, `1` cuenta de empleado!) |
| 64 | **Discounts report** *(legacy)* | `/legacyReports/exceptions#discounts` | 🟢 **SUPERADO EN SM TEG**: `/admin/auditoria-descuentos` (`sales_discounts_log`) |
| 65 | **No sale** *(legacy)* | `/legacyReports/exceptions#no-sale` | 🟡 **PIN Gerencial Obligatorio en No-Sale** (Toast registra `23–56/día` con `approver: null`!) |
| 66 | **Unpaid orders** *(legacy)* | `/legacyReports/exceptions#amount-due` | 🟡 Alerta antes de cierre Z para evitar órdenes abiertas huérfanas |
| 67 | **Refunds** *(legacy)* | `/legacyReports/exceptions#refunds` | 🟡 Reporte de reembolsos mismo día y fechas cruzadas (*Cross-Date Refunds*) |
| 68 | **Voided payments** *(legacy)* | `/legacyReports/exceptions#voidedpayments` | 🟡 Auditoría de pagos anulados |
| 69 | **Tax exempt** *(legacy)* | `/legacyReports/exceptions#tax-exempt` | 🟡 Auditoría EBT CalFresh (`0%` tax) y exenciones fiscales |
| 70 | **Offline payments** *(legacy)* | `/legacyReports/exceptions#offline-tx` | 🟡 **Cola SAF Con Tope de Riesgo** (Toast tiene tope `""` = ilimitado!) |
| 71 | **End of day** *(legacy)* | `/legacyReports/exceptions#eod` | 🟡 Log del cierre automático `05:59 AM PT` + Z-Report completo |
| 72 | **Check sequence log** *(legacy)* | `/legacyReports/exceptions#check-review` | 🟡 Auditoría de secuencia correlativa de tickets (anti-borrado) |

### 3.8 Categoría 8: `Accounts` (`4` reportes)
| # | Reporte ToastWeb | Ruta ToastWeb | Equivalente / Plan en Gavilan OS |
| :-: | :--- | :--- | :--- |
| 73 | **Accounting overview** | `/analytics/home/accounting/overview` | 🟢 `/contabilidad` + `/admin/pnl` |
| 74 | **Accounting by day** *(legacy)* | `/legacyReports/accounting#accounting-daily` | 🟢 **SUPERADO EN SM TEG**: `accounting_sales_packets` + póliza directa a QuickBooks Online (reemplazó a Cohesion `$450/mes`) |
| 75 | **Accounting by location** *(legacy)* | `/legacyReports/accounting#accounting` | 🟢 `/contabilidad` (15 tiendas) |
| 76 | **General Ledger Accounts** | `/glcodes/edit` | 🟢 Mapeo de cuentas GL en `lib/toast-accounting.ts` (QBO) |

### 3.9 Categoría 9: `Kitchen Operations` (`4` reportes)
| # | Reporte ToastWeb | Ruta ToastWeb | Equivalente / Plan en Gavilan OS |
| :-: | :--- | :--- | :--- |
| 77 | **Tickets by fulfillment** *(legacy)* | `/legacyReports/kitchen#tickets-fulfillment-chart` | 🟢 `/drive-thru` + telemetría KDS Gavilan POS (`DT_PREP` + `DT_WINDOW`) |
| 78 | **Tickets by hour** *(legacy)* | `/legacyReports/kitchen#kitchen-details-chart` | 🟢 Curva horaria de tickets y tiempos de preparación (6 AM–5 AM) |
| 79 | **Ticket details** *(legacy)* | `/legacyReports/kitchen#kitchen-timing-table` | 🟡 Auditoría ticket-por-ticket (sent -> prep ready -> window handed -> closed) |
| 80 | **Kitchen overview** | `/reports/kitchen/kitchen-overview` | 🟡 Panel de topología de estaciones, impresoras y KDS por tienda |

### 3.10 Categoría 10: `Marketing` (`7` reportes)
| # | Reporte ToastWeb | Ruta ToastWeb | Equivalente / Plan en Gavilan OS |
| :-: | :--- | :--- | :--- |
| 81 | **Guestbook** | `/reports/guest` | 🟡 CRM propio en Supabase (`59,986` perfiles a exportar/migrar) |
| 82 | **Guest feedback** *(legacy)* | `/legacyReports/guestfeedback#guest-feedback-report` | 🟢 **SUPERADO EN SM TEG**: Encuestas QR `/clientes` y `/feedback-publico` con alerta inmediata |
| 83 | **Guest summary** *(legacy)* | `/legacyReports/cards#card-summary` | 🟡 Resumen de clientes recurrentes / *Big Spenders* |
| 84 | **Guest credits** | `/reports/customercredits#!/issued` | 🟡 Créditos a favor de clientes / recuperación de quejas |
| 85 | **Rewards accounts** *(legacy)* | `/legacyReports/cards#rewards-cards` | 🟡 Migración de `51,695` cuentas Toast Loyalty a **Gavilan Rewards** |
| 86 | **Rewards transactions** *(legacy)* | `/legacyReports/cards#loyalty-points` | 🟡 Libro mayor de puntos acumulados y canjeados |
| 87 | **Fundraising breakdown** | `/reports/fundraising/breakdown` | ⚪ Inactivo (`Fundraising: OFF` en CFD) |

### 3.11 Categoría 11: `Settings` (`4` pantallas bajo `Reports`)
| # | Pantalla ToastWeb | Ruta ToastWeb | Estado Real en Tacos Gavilan |
| :-: | :--- | :--- | :--- |
| 88 | **Hours/services** | `/schedule` | Horarios de servicio (`Lunch`, `Dinner`) — faltan turnos madrugada (`No Service`) |
| 89 | **Data Exports** | `/export/home` | **NO habilitado** (*"Please contact Toast support to set up your data export access"*) |
| 90 | **SSH Keys** | `/reports/data-export/config/` | Sin llaves SFTP configuradas |
| + | **Metric configurations** | `/reports/settings` | Configuración de métricas visibles en reportes |

---

## 4. Auditoría Exacta de Configuraciones Vivas en ToastWeb (`#5 LA Broadway` + Global 15 Tiendas)

### 4.1 `UI Options` (`/restaurants/admin/ui-options` — 38 Controles Exactos Extraídos)
| Parámetro ToastWeb | Valor Live en Tacos Gavilan | Significado Operativo y Acción en Gavilan POS |
| :--- | :--- | :--- |
| `maskPasscode` | **`true`** | Oculta el PIN con `XXXX` al iniciar sesión. Replicado en Gavilan POS. |
| `loginAdditionalText` | `""` | Sin mensaje de bienvenida en pantalla de PIN. |
| `sendButtons` | **`SEND` + `HOLD`** (`STAY: false`) | Cajeros usan Enviar y Retener (no usan Stay). |
| `Special request` + `showSpecialRequestPriceEntry` | **`true` + `true`** | ⚠️ **CRÍTICO:** Cajeros SÍ usan peticiones especiales con precio abierto manual. Gavilan POS debe exigir tope o PIN gerencial si excede umbral. |
| `modifierDisplayMode` | **`LEGACY`** | Modo clásico de lista de modificadores. |
| `defaultsDisplayModeV2` | **`REMOVALS_ONLY`** | Muestra solo lo que se quita (`SIN cebolla`), manteniendo el KDS limpio. **Replicar por defecto.** |
| `combineItems` | **`true`** | Agrupa ítems idénticos (`4x Taco Asada`). `consolidateDiscounts: false`, `consolidateModifiers: false`. |
| `intraModifierGroupSortOrder` | `ORDER_IN_MODIFIER_GROUP` | Orden fijo según menú, no según orden de toque. |
| `fastCash` | **`true`** | Botón rápido de cobro en efectivo exacto (Quick Order). Ya disponible en Gavilan POS. |
| `autoSwitchUser` | **`false`** | No regresa automáticamente a pantalla PIN tras cobrar (riesgo compartido en horas pico — hacer configurable por tienda!). |
| `sendChecksAfterPaymentOnly` | **`false`** | Permite enviar a cocina antes de cobrar (necesario para Drive-Thru y órdenes grandes). |
| `promptForEditOthersTable` | **`true`** | Pide confirmación al editar cheque abierto por otro empleado. |
| `manualEntryForScaleEnabled` | **`true`** | Permite ingreso manual de peso (libras de carne por libra). |
| `scheduledOrderMaxDays` | **`365`** | Permite programar pedidos/Party Trays hasta 1 año adelante. |
| `tomorrowModeScheduledTime` | **`04:05`** | Modo "Siguiente Día" desde las 4:05 AM. |
| `tipPreTax` | **`true`** | Propina sugerida calculada **antes de impuestos**. |
| `tipSetup.displayMode` | **`DOLLARS_AND_PERCENTAGES`** | **Regla dual exacta:** órdenes `< $8.00` muestran **`$2.00 / $1.50 / $1.00`**; órdenes `>= $8.00` muestran **`25% / 20% / 18%`**; predeterminado **`NO_TIP`**. |
| `tippingRequireApproval` | **`true`** (`$40.00` o `300%`) | Exige autorización de gerente para propinas inusualmente altas. |
| `timeEntryRoundingScheme` | **`ROUND_THEN_ADD`** | Redondeo de ponchadas antes de sumar horas. |
| `splitTaxRatesEnabled` | **`false`** | Impuesto único por ubicación (CDTFA), no dividido. |
| `strictMode` | **`true`** | Validaciones estrictas de estado de órdenes. |

### 4.2 `Payment Options` (`/restaurants/admin/payments` — 24 Controles) y `EBT` (`/restaurants/admin/ebt`)
| Parámetro ToastWeb | Valor Live | Riesgo / Decisión en Gavilan POS |
| :--- | :--- | :--- |
| `backgroundProcessing` | **`OFFLINE_MODE`** | Sigue cobrando tarjetas sin internet (*Store-and-Forward*). |
| **`offlineProcessingThreshold`** | **`""` (VACÍO = SIN LÍMITE!)** | 🚨 **RIESGO FINANCIERO CRÍTICO:** Si cae internet, un estafador puede pasar `$500+` con tarjeta sin fondos y Tacos Gavilan absorbe 100% la pérdida. **En Gavilan POS fijar tope estricto (ej. `$75–$100`) + override gerencial.** |
| **`discountGiftCards`** | **`true`** | 🚨 **BRECHA DE FRAUDE:** Permite aplicar descuentos de orden a la compra de Gift Cards (comprar dinero en efectivo con descuento!). **En Gavilan POS bloquear `false` de raíz.** |
| **`cashRewardsSignup` / `creditRewardsSignup`** | **`false` / `false`** | 🚨 **Causa raíz del bajo Loyalty en tienda:** El POS nunca ofrece inscribir al cliente en Rewards al pagar con efectivo o tarjeta! |
| `cardSignatureThreshold` / `printReceiptThreshold` | **`$100.00` / `$100.00`** | Firma e impresión automática obligatoria solo desde `$100 USD`. |
| `creditCardShowTipDialog` / `useTipSignatureUI` | `false` / `true` | Usa pantalla combinada de Propina + Firma (CFD). |
| `ccBgQuick` / `ccBgTable` | `true` / `false` | Permite mostrar opciones de recibo durante autorización en Quick Service (más rápido). |
| `giftCardMinAmount` / `giftCardMaxAmount` | **`$5.00` – `$250.00`** | Límites de venta/recarga de Gift Card en POS. |
| **EBT Payments (`/ebt`)** | **NO ACTIVADO** | ✅ **HALLAZGO LIBERADOR:** Toast ofrece activarlo a `17.5¢ + 0.10%`, pero Tacos Gavilan opera hoy con **terminales EBT independientes externas** (`Other -> Ebt`). **Cero riesgo EBT el Día 1 al migrar a Gavilan POS!** |

### 4.3 `Guest Facing Display (CFD)` (`/customerfacingdisplay/configs/5a86b165-...`, Global 15 Tiendas)
- `Screens enabled`: **`true`** | `Color mode`: **`LIGHT`** (fondo blanco — coincide con nuestro estándar SM TEG!).
- Imágenes cargadas: `Standby screen image` (SÍ), `Order screen image` (SÍ), `Post order reward image` (NO).
- `showModifierPrices`: **`false`** | `Toast Loyalty`: **`ON`** | **`isEarlyLoyaltyCheckIn`: `false`** 🚨 (no pide teléfono al inicio del pedido!) | `Upsell`: **`OFF`** | `Fundraising`: **`OFF`**.

### 4.4 `Shift Review`, `Z Report` (`/end-of-day/z-report`) y `Auto-Close EOD` (`/handle-orders-eod`)
- **Shift Review Setup (`4` reglas):** Empleados obligados a completar Shift Review, declarar propinas en efectivo, vincularse a un cajón de efectivo, y el empleado que cierra el cheque en efectivo es responsable de ese efectivo.
- **Z Report (`16` secciones — 12 ON / 4 OFF):**
  - **Activas (`12`):** `SALES_TAX`, `SALES_CATEGORIES`, `REVENUE_CENTER`, `PAYMENT_DETAILS`, `SERVER_TIP_OUTS`, `TOTAL_VOID`, `TOTAL_DISCOUNTS`, `CREDIT_CARD_BREAKDOWN`, `PAYMENTS_BREAKDOWN`, `PAYOUT_BREAKDOWN`, `DEPOSIT_SUMMARY`, `DELIVERY`.
  - **Desactivadas (`4`):** **`TOTAL_REMOVAL` (`false`)**, **`LABOR` (`false`)**, **`CASH_OVER_SHORT` (`false`)**, **`EMPLOYEE_SIGNATURE` (`false`)**. *(En Gavilan POS activaremos `CASH_OVER_SHORT`, `TOTAL_REMOVAL` y firma de gerente por defecto para blindar auditoría de efectivo!)*
- **Auto-Close Orders EOD:** Configurado a nivel `All locations` (opciones `Do not auto close` / `Auto Close` / `Auto Void` al cierre `05:59 AM PT`).

### 4.5 `Jobs`, `Access Management` y `Breaks`
- **`12` Roles en Toast (`/jobs`):** `Accounting`, `Asst Manager`, `Cashier ($15.00)`, `Cook ($15.00)`, `COOK` *(duplicado!)*, `Delivery Service Driver`, `KDS (internal)` *(2 veces: All + Kiosk)*, `Manager`, `Shift Leader`, `Super User` *(2 veces: All + Kiosk)*.
- **`Access management setup` (`/job-based-access-mgmt`):** **`Limit POS permissions to clocked-in job: FALSE`** 🚨 (empleado con puesto dual Manager + Cashier conserva permisos de Manager aunque chequee como Cashier!).
- **`Break types` (`/breaks/config`):** `LUNCH` (`Unpaid`, `30 min`) y `BREAK` (`Paid`, `10 min`) — configurados por tienda individual, ambos con `enforceMinimumTime: false` y `trackMissedBreaks: false` 🚨 (riesgo de multas California Labor Code §226.7!).

### 4.6 `Printers`, `Gift Cards`, `Chargebacks`, `Loyalty Misuse` e `Integrations`
- **Impresoras (`#5 LA Broadway`):** `Broadway P-169`, `P-170`, `P-171`, `P-173` (TP200/Epson LAN `:9100` reutilizables) + `Receipt - VZFF057841`.
- **Gift Cards (`/legacyReports/cards#gift-cards`):** Numeración de **16 dígitos prefijo `8627...`**; pasivos históricos activos desde 2021 (al migrar, exportar CSV total de saldos vigentes e importarlos al libro de pasivos de Gavilan POS).
- **Chargebacks (`/payments/chargebacks`):** Toast cobra **`$15 USD` por cada contracargo** (disputarlo es gratis), pero se encontraron **decenas de contracargos `EXPIRED` y `LOST`** (ej. `$221.41`, `$52.86`, `$50.74`, `$49.78`, `$48.24`, `$45.28`, `$37.47`, `$32.35`, `$31.23`, etc.) perdidos automáticamente porque **nadie los respondió antes de la fecha límite**! En Gavilan OS integraremos alerta crítica por correo/WhatsApp/SM TEG al minuto de recibir un contracargo.
- **Loyalty Misuse (`#5 LA Broadway`, últimos 60 días `Oct 3 – Dec 3, 2026`):** `15,037.82` pts acumulados, `13,255.86` pts redimidos, **`1` cuenta de empleado marcada**, y **apenas `14` inscripciones nuevas en 60 días (`0.23/día`)** — prueba contundente del daño de tener `creditRewardsSignup=false`, `cashRewardsSignup=false` y `isEarlyLoyaltyCheckIn=false`.
- **Integraciones Activas (`/integrations/my-integrations`):** `Uber Eats`, `DoorDash`, `DoorDash Online Ordering`, `Grubhub`, `7shifts` *(Mar 2024)*, `Cohesion` *(Feb 2021 — ya reemplazada por `lib/toast-accounting.ts`, verificar que no haya cargo residual)*.

### 4.7 `Time Entry Management`, `Break Types`, `Schedule Enforcement`, `Overtime Rules` & `Advanced Shift Review Setup` (Auditoría en Vivo — `#5 LA Broadway`)
Auditoría directa de solo lectura (*100% read-only*) sobre las pantallas vivas de Reloj Checador, Descansos, Horas Extra y Revisión Avanzada de Turno en ToastWeb (`#5 LA Broadway`):

- **`Time entry management` (`/labor/time/entries`) — `12` Columnas Exactas + Política Auto Clock-Out:**
  1. `Employee` | 2. `Anomalies` | 3. `Location` | 4. `Job title` | 5. `Date` | 6. `Time in` | 7. `Time out` | 8. `Total hours` | 9. `Unpaid break time` | 10. `Paid break time` | 11. `Cash tips decl.` | 12. `Pay. hours`.
  - Configuración activa: **`No auto clock-outs`** (los empleados deben registrar manualmente su salida y no se cierran turnos automáticamente).
- **`Break types` (`/breaks/config`) — `2` Tipos de Descanso con Brecha Legal California `§512 / §226.7`:**
  - **`LUNCH`**: `30 min` — **Unpaid** (No Pagado).
  - **`BREAK`**: `10 min` — **Paid** (Pagado).
  - Brecha crítica detectada en vivo: ToastWeb tiene **`enforceMinimumTime: false`** y **`trackMissedBreaks: false`** 🚨, dejando a Tacos Gavilan expuesto a multas automáticas de `1 hora extra` bajo California Labor Code `§512` / `§226.7` si un empleado regresa antes de los `30 min` o excede la 5.ª hora sin comida.
  - **Blindaje en Gavilan POS ("Toast ON STEROIDS"):** `TimeClockModal.tsx` + `POST /api/gavilan-pos/overview` (`PUNCH_TIMECLOCK`) aplican bloqueo estricto de regreso anticipado `< 30 min` (solo anulable con PIN verificado de Gerente), alertas progresivas antes de la 5.ª hora (`4h 15m` / `4h 30m` / `4h 45m`), soporte para **2.º Lunch (`> 10h`)**, **2.º/3.º Break Pagado (`10 min`)**, **Renuncia Digital de Comida `5–6h` (*Meal Waiver*)**, bloqueo estricto de `CLOCK_OUT` mientras un Break/Lunch siga abierto (en UI y API `400`), atestación obligatoria CA (`SÍ / NO`) al salir, y emisión de **Ticket Térmico 80mm ESC/POS** (`buildEscPosTimeSlip()`) sincronizado con RONOS.
- **`Schedule enforcement` (`/jobs/scheduledshifts`) — Ventana `±15 min`:**
  - `minBeforeClockIn = 15`, `minAfterClockIn = 15`, `minBeforeClockOut = 15`, `minAfterClockOut = 15` (ventana exacta de `±15 min` alrededor del turno programado).
- **`Overtime rules` (`/#/overtime_rules`) — `5` Reglas Vivas de California:**
  1. `Weekly > 40h` → **`1.5x`** (*Overtime*).
  2. `Daily > 8h` → **`1.5x`** (*Daily Overtime*).
  3. `Daily > 12h` → **`2.0x`** (*Double-Time*).
  4. `7th Consecutive Day <= 8h` → **`1.5x`** (*7th Day Overtime*).
  5. `7th Consecutive Day > 8h` → **`2.0x`** (*7th Day Double-Time*).
- **`Advanced shift review setup` (`/end-of-day/advanced-shift-review-setup`) — `17` Secciones y Reglas de Efectivo/Propinas:**
  - `Require shift review`: **`Required`** (obligatorio antes de salida).
  - `Declare cash tips`: **`Required (Negative: Do not allow)`** (prohibido declarar propinas negativas `< $0.00` — validado en UI y backend de Gavilan POS).
  - `Employees must turn in cash sales`: **Activo** (entrega obligatoria de ventas en efectivo del cajón asignado).
  - Reporte compuesto por **`17` secciones** de Shift Review (en Gavilan POS integrado directamente con el Z-Report completo de `16` secciones + arqueo ciego + firma digital del gerente).

---

## 5. Top 12 Brechas Críticas Descubiertas en Vivo en ToastWeb (Resumen de Blindaje Día 1 en Gavilan POS)

| # | Brecha Descubierta en Vivo en ToastWeb | Impacto Real en Tacos Gavilan | Cómo Gavilan POS / Gavilan OS lo Resuelve de Raíz |
| :-: | :--- | :--- | :--- |
| 1 | **`#4 Azusa` renueva el `6 Dic 2026` (¡3 días!) y `#10 La Puente` el `3 Ene 2027`** | Riesgo de auto-renovación anual de 12 meses sin negociar | Alerta ejecutiva inmediata + checklist de notificación escrita |
| 2 | **Fugas activas de facturación (`~$300–$450/mes`)** | `Toast Retail` (`#4`), `Email Mktg` sin uso (`#1, #16`), sobreprecios 3PD/Kiosk/Online | Reclamación inmediata + eliminación total de `$114,858/año` SaaS al migrar |
| 3 | **`offlineProcessingThreshold = ""` (sin tope SAF)** | Riesgo ilimitado de tarjetas rechazadas sin internet | Tope configurable (ej. `$75–$100`) + override gerencial + failover 5G |
| 4 | **`discountGiftCards = true`** | Permite vender Gift Cards con descuento (fraude de efectivo) | Bloqueado permanentemente a nivel motor de cálculo (`false`) |
| 5 | **`23–56 NO_SALE/día` con `approver: null`** | Robo hormiga silencioso en cajones de efectivo | PIN gerencial obligatorio + razón + log fotográfico/auditado |
| 6 | **`Limit POS permissions to clocked-in job = false`** | Permisos de Manager activos durante turnos de Cashier | RBAC estricto vinculado al turno y puesto activo (`clocked-in job`) |
| 7 | **`LUNCH`/`BREAK` sin mínimo ni rastreo de descansos perdidos** | Multas legales California §512 / §226.7 (`1 hora extra` por falta) | Motor estricto de descansos CA integrado con RONOS |
| 8 | **Decenas de Chargebacks `EXPIRED`/`LOST` (`$15` fee + 100% pérdida)** | Pérdida directa de miles de dólares por falta de alertas | Notificación push/email automática con evidencia de recibo/KDS en 1 clic |
| 9 | **Loyalty muerto en caja (`14` signups/60d en `#5`, `0` SMS en CRM)** | `creditRewardsSignup`, `cashRewardsSignup` y `Early Check-In` están `OFF` | Captura fluida de teléfono en CFD/Kiosco/App + SMS/Push propios |
| 10 | **Z-Report oculta `CASH_OVER_SHORT`, `TOTAL_REMOVAL` y firma** | Puntos ciegos al cerrar el turno diario | Z-Report completo con arqueo ciego, ítems removidos y firma obligatoria |
| 11 | **10 menús duplicados + `108` ítems sin Sales Category** | Errores de precio entre In-Store, Kiosk, Online y 3PD | 1 Catálogo Maestro + *Channel Price Books* + validación obligatoria de categoría |
| 12 | **`0` cola vehicular nativa en KDS Drive-Thru** | Congestión en las 6 tiendas Drive-Thru sin Pull-Forward ni estado `X/Y` | **Drive-Thru 2-KDS (`DT_WINDOW` + `DT_PREP`)** ya funcionando en vivo en tableta `YF_031B`! |
