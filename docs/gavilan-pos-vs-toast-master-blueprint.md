<!--
@module docs/gavilan-pos-vs-toast-master-blueprint
@description Blueprint Maestro de Ingeniería y Negocio ("Matar a Toast y Superarlo") para el ecosistema
Gavilan POS, Gavilan KDS (incluyendo arquitectura Drive-Thru 2-KDS) y Gavilan Guardian (MDM Android 14)
en las 15 sucursales de Tacos Gavilan. Integra la auditoría línea por línea de nuestro stack actual
(Next.js + Supabase + APK Android 14), la auditoría de ToastWeb (docs/toast-teardown-web-audit.md) y
el sondeo en vivo 100% solo lectura de 39 endpoints de la API de producción de Toast (docs/toast-teardown-api-audit.md).
@businessRules
- Marca oficial estricta: Tacos Gavilan (jamás "Tacos El Gavilan"); moneda exclusiva USD ($); sin pasteles de cumpleaños (solo Flan y Cheesecake individuales).
- Nomenclatura pública de sucursales de Los Ángeles (lib/customer-store-names.ts): #5 Los Ángeles (Vernon y Broadway), #6 Los Ángeles (Central y Washington), #7 Los Ángeles (Slauson y Broadway).
- Día laboral operativo (Business Day): 06:00 AM a 05:59 AM del día siguiente en America/Los_Angeles (closeoutHour: 6 confirmado en 15/15 tiendas Toast); turno PM inicia 05:00 PM.
- Regla fiscal CDTFA California: tasas municipales vigentes por sucursal (7.75% a 11.25%); EBT CalFresh RMP exento al 0.00% Sales Tax (incluyendo pago dividido / Split Tender CDTFA Reg. 1603).
- Protección de servidores Supabase (ci_small 2 GB RAM) y Vercel: cero SELECT * en tablas pesadas/JSONB, cero escrituras en GET, polling pausado en background y migración a Realtime + endpoints ligeros antes de escalar a 15 tiendas.
- Seguridad y Privacidad: cero secretos, tokens, PII de empleados/clientes ni datos fiscales privados (EIN) en archivos versionados en Git.
@dataFlow
- Insumos: Auditoría de código local (app/gavilan-pos/**, components/gavilan-pos/**, app/api/gavilan-pos/**, lib/gavilan-pos/**, android-pos-shell/**) + esquema real de Supabase (teg-tacos-gavilan / ywwwdcvgfculqmcfkihq) + docs/toast-teardown-web-audit.md + docs/toast-teardown-api-audit.md -> Blueprint definitivo y checklists ejecutables para @kds-terminal y @android-selector.
@notes
- Elaborado por toast-gap-architect el 2026-12-03 (PT). Solo documentación arquitectónica y plan maestro; cero ediciones de código de aplicación, Android, git o reportes de horas.
-->

# Blueprint Maestro de Ingeniería y Negocio: Gavilan POS + KDS + Guardian vs. Toast POS

**Organización:** Tacos Gavilan (15 sucursales activas en el Sur de California, EE. UU.)  
**Autor:** Arquitecto Principal de POS / KDS / Guardian (`toast-gap-architect`)  
**Fecha:** 3 de diciembre de 2026 (`America/Los_Angeles`)  
**Fuentes Auditadas (100% Evidencia Real, Cero Suposiciones):**
1. **Stack Propio Gavilan POS / KDS / Guardian:** Auditoría completa del código fuente (`app/gavilan-pos/**`, `components/gavilan-pos/**`, `app/api/gavilan-pos/**`, `lib/gavilan-pos/**`, `android-pos-shell/**`, `components/RemoteDeviceBridge.tsx`, `app/api/remote-control/web-bridge/route.ts`) y esquema en vivo de **36 tablas relacionadas en Supabase** (`teg-tacos-gavilan`, proyecto `ywwwdcvgfculqmcfkihq`).
2. **Auditoría de ToastWeb:** [`docs/toast-teardown-web-audit.md`](file:///c:/Users/pedro/Desktop/teg-modernizado/docs/toast-teardown-web-audit.md) (suscripciones reales, contrato vigente hasta el `15 de noviembre de 2027`, capturas de los 10 menús, inventario de `Device Hub`, `51,695` miembros de Loyalty y flujo de 2 niveles KDS).
3. **Auditoría en Vivo de la API de Toast (39 Endpoints Read-Only):** [`docs/toast-teardown-api-audit.md`](file:///c:/Users/pedro/Desktop/teg-modernizado/docs/toast-teardown-api-audit.md) (sondeo real contra las 15 tiendas e inmersión profunda en `#14 Lynwood`, `#6 LA Central` y `#1 Rialto`).
4. **Auditoría Financiera y de Infraestructura en Producción (`/boost` DeepInvestigator — Ola 2.5):** Verificación empírica sobre **`250` días-tienda reales** en `accounting_sales_packets` (`2026-11-16` a `2026-12-02`), especificación OpenAPI de Supabase (`defaults` de prototipo) y auditoría de los **`44` crons** de `vercel.json` + dependencias de Toast en `92+` archivos del repositorio.

---

## 0. Resumen Ejecutivo y Veredicto Estratégico

### 0.1 Por Qué Reemplazar a Toast (La Tesis Financiera y Operativa 100% Honesta)
Tacos Gavilan procesa aproximadamente **`$71.09M USD/año` en Ventas Netas (*Net Sales*)** (`~$77.91M` recaudación bruta, `~3.66M` órdenes/año, `~$43.2M` en tarjetas y `~$1.98M` en EBT CalFresh RMP — concentrado en las **13 sucursales del Condado de Los Ángeles** con `$1.8K–$8.1K` por ventana de 17 días, mientras que **`#1 Rialto` y `#9 Santa Ana` registran `$0.00` EBT** en `accounting_sales_packets`) a través de **15 sucursales** (6 con carril Drive-Thru: `#3 West Covina`, `#6 LA Central`, `#10 La Puente`, `#12 Norwalk`, `#14 Lynwood`, `#15 South Gate`).

**Corrección Financiera Crítica (Auditoría Real de 250 Días-Tienda en `accounting_sales_packets`, `Nov 16 – Dic 2, 2026`):**
- La tasa efectiva **REAL** que Tacos Gavilan paga hoy en *Toast Payments* es exactamente **`1.8212%`** (`$35,058.29 / $1,924,960.75`, rango desde **`1.674%`** en `#1 Rialto` hasta **`2.073%`** en `#8 Hollywood`) — **NO `2.49%`** como estimaba el simulador inicial!
- Confirmado **`$0.00` en deducciones de Toast Capital (MCA)** en nov–dic 2026 (la diferencia exacta de `$230.87` corresponde únicamente a cargos de *Toast Delivery Services* de `$8.99` / `$10.74`).
- **Qué significa esto para la decisión ejecutiva de Carlos y Gonzalo:**
  1. **Ahorro Directo Real contra Toast (`15 tiendas`):** Eliminando SaaS Toast (**`$110K–$165K/año`**) + negociando *True Interchange++* `15–30 bps` por debajo del `1.8212%` real (**`$65K–$130K/año`**) = **`$175K–$295K/año` ahorro bruto directo**. Descontando la amortización a 4 años del CAPEX real (`$109K–$135K`) y el nuevo OPEX (`$28K–$61K/año`, incluyendo *Store Edge Hubs*, SIMs 5G, gateway P2PE y Supabase `Large` 8 GB + PITR), el **ahorro neto directo es de `$80K–$220K/año`** (Año 1 ≈ *punto de equilibrio / break-even* tras pagar el hardware; Años 2–5 **`+$130K–$240K/año`** de flujo libre).
  2. **EL VERDADERO PREMIO ESTRATÉGICO 10×:** El gran multiplicador de utilidad NO es solo exprimir `20 bps` a las tarjetas — es **derrumbar los muros `HTTP 404` (Loyalty) y `HTTP 403` (`orders:write`) de Toast** para recuperar entre el **15% y 25% de los `$2.63M USD/año` (`$219K+/mes`)** que hoy se fugan en comisiones de Uber Eats, DoorDash y Grubhub (**`+$350,000` a `+$650,000+ USD/año`** adicionales directos a utilidad neta), mientras unificamos toda la operación con TEG Intelligence!

Los **5 cuellos de botella estructurales** de Toast verificados en vivo son:
1. **Renta perpetua de software (`$110K–$165K USD/año`):** Licencias por cada caja, pantalla KDS (`~$23/mes`), kiosco (`~$90/mes`), integración 3PD (`~$16,200/año`), Enterprise Data (`~$14,940/año`), Online Ordering (`$9,000/año` casi sin tráfico), Gift Cards (`$8,100/año`), Loyalty (`$4,050/año`) y API Access (`$4,500/año` estrictamente solo lectura, bloqueando escritura con `HTTP 403 / code 10010`).
2. **Cautiverio en procesamiento de tarjetas (`1.8212%` efectivo real vs. `1.52%–1.67%` en *True Interchange++*):** Aunque Tacos Gavilan ya negoció una tasa de volumen competitiva en Toast, sigue atado a un solo procesador sin poder bajar esos últimos `15–30 bps` (`$65K–$130K/año`) ni unificar EBT Chip California en un solo PIN Pad.
3. **Jardín cerrado (*Walled Garden*) en hardware y APIs:** Terminales `Toast Flex 14"` (`Rockchip RK3399`, Android 12L, bootloader bloqueado sin GMS) vigiladas por *Toast Guardian*; API de Loyalty bloqueada (`HTTP 404`) atrapando a **`51,695` clientes frecuentes** (`$9,283/mes` en canjes); cero webhooks cuando cocina hace *bump* en KDS; y bloqueo total de inyección de órdenes desde nuestra App Móvil o Voz IA `Kore`.
4. **Brechas graves de control interno y cumplimiento legal detectadas en vivo en Toast:**
   - **Efectivo sin control:** En 1 solo día hubo **`56` aperturas `NO_SALE` en `#6 LA Central`** y **`23` en `#14 Lynwood`**, **100% con `approver: null`** (sin PIN de gerente), `0` retiros a caja fuerte (*Safe Drops*) y `0` depósitos registrados en Toast Cash Management.
   - **Bomba legal laboral en California (`Labor Code §512 / §226.7`):** En `/config/v2/breakTypes`, tanto `LUNCH` (30 min) como `BREAK` (10 min) tienen **`enforceMinimumTime: false`**, **`trackMissedBreaks: false`** y **`trackBreakAcknowledgement: false`** — exposición directa a penalidades de 1 hora por turno y demandas *PAGA*, además de obligar a los empleados a checar dos veces (Toast + RONOS).
   - **Caos de 10 menús clonados y Drive-Thru improvisado:** `905` SKUs duplicados para ~140 platillos reales, `0` artículos rastreados en `/stock/v1/inventory` (módulo 86 abandonado), 5 artículos ficticios `------- Taco Separator-------` para fingir agrupación por platos, y Drive-Thru hackeado como `behavior: "DINE_IN", driveThru: false` sin cola de autos ni *Pull-Forward*.
5. **Desconexión total de la inteligencia operativa de TEG System:** Toast jamás podrá mostrar en tiempo real el ritmo de parrilla (`Preparador`), el costo teórico de comida al instante (`Food Cost %`), ni alimentar directo el tablero de `Order Ready TV` en `<300 ms`.

### 0.2 Veredicto Honesto de Ingeniería (Estado Actual vs. Listo para Apagar Toast)
- **Qué YA tenemos funcionando y probado en hardware real (`YF_031B` Android 14, `1920x1080`):**
  - **Caja Registradora POS (`CashierRegister.tsx` + `/gavilan-pos/terminal`):** Ergonomía QSR superior a Toast basada en **13.48 millones de unidades reales** de PMIX (orden fijo de proteínas por memoria muscular, 19 familias visibles sin scroll, tarjetas emparejadas `M/L` de bebidas, pago dividido universal en 4 modalidades con regla fiscal CDTFA EBT 0% Tax, motor binario ESC/POS para `Toast TP200`, `Epson TM-L90` y cajón `RJ12 Pin 2 + Pin 5`).
  - **KDS Independiente (`/gavilan-pos/kds`) y Arquitectura Drive-Thru 2-KDS (Ola 2):** Pantalla limpia 100% Modo Claro SM TEG sin emojis, estaciones dedicadas (`ALL_EXPO`, `PARRILLA`, `LINEA`, `TORTILLAS`, `BEBIDAS`, `DT_WINDOW`, `DT_PREP`), Bump Bar físico USB y Screen Wake Lock.
  - **Gavilan Guardian APK `v1.2.0` (`android-pos-shell`):** Empaquetado nativo Android 14 con `DevicePolicyManager` (*Device Owner*), supresión real de barra de estado/notificaciones (`setStatusBarDisabled`), PIN gerencial de 5 toques (`1994` configurable), Watchdog anti-caídas, instalador OTA silencioso con SHA-256, `playKdsChime()` nativo, impresión TCP `:9100` / USB directa desde la tableta y selector 2×2 POS / KDS / Drive-Thru 1 / Drive-Thru 2.
- **Qué falta cerrar ANTES de apagar Toast en `#14 Lynwood` (Piloto Paralelo) y en las 15 sucursales:**
  1. **Verificación final en tableta física `YF_031B` de la Ola 2.5 (`#34` + `#35` Guardian `v1.2.1`)** y limpieza obligatoria de los **`defaults` peligrosos de prototipo en Supabase** (ver Sección 3.6: `giftcard_balance_usd DEFAULT 25`, `manager_pin_used DEFAULT '1425'`, `drive_thru_lane DEFAULT 'LANE_1'`, `station_code DEFAULT 'TACO_LINE'`, columnas duplicadas y FNS sintéticos en `overview/route.ts`).
  2. **Integrar lector EMV semi-integrado real** (PAX A35 + Datacap NETePay / Dejavoo SPIN / Adyen — alcance PCI SAQ P2PE) reemplazando el `authCode` sintético actual.
  3. **Desplegar Store Edge Hub (`~$300/tienda` Mini-PC Linux sin ventilador + SQLite WAL + LAN WebSocket `<3 ms` + spooler TCP `:9100`)** para operación 100% autónoma sin internet y evitar sumar `+1,440 req/min` directo a Supabase desde 120 terminales.
  4. **Construir Enrutador Dual `stores.pos_engine` (`'TOAST' | 'GAVILAN_POS' | 'HYBRID'`)** cubriendo los **`32` de `44` crons (`72.7%`) y `92+` archivos** dependientes de Toast para migrar tienda por tienda sin romper reportes, contabilidad ni Food Cost.
  5. **Ejecutar migración cero-pérdida de `51,695` cuentas de Toast Loyalty + pasivo abierto de Gift Cards**, homologar APIs directas de Uber Eats / DoorDash / Grubhub y escalar Supabase a **`Large` (`8 GB RAM` + PITR)** antes del rollout de las 15 tiendas.

---

## 1. Auditoría Completa de Nuestro Stack Actual (Código + Android + Supabase)

### 1.1 Mapa de Componentes del Ecosistema Gavilan POS / KDS / Guardian

| Capa | Archivos Auditados | Estado Real (`2026-12-03`) | Capacidades Verificadas |
| :--- | :--- | :--- | :--- |
| **Cabina Administrativa POS** | [`app/gavilan-pos/page.tsx`](file:///c:/Users/pedro/Desktop/teg-modernizado/app/gavilan-pos/page.tsx) (5,909 líneas) | Prototipo rico (11 vistas) | Centro de comando, Estudio de Menú 3-en-1, Git-Style Diff Publisher, simuladores CFD/Drive-Thru/KDS/ESC-POS, calculadora Interchange++, laboratorio Bodega Central. *(Contiene emojis heredados y estado mixto simulado/DB).* |
| **Terminal Caja Física** | [`app/gavilan-pos/terminal/page.tsx`](file:///c:/Users/pedro/Desktop/teg-modernizado/app/gavilan-pos/terminal/page.tsx) + [`CashDrawerShiftModal.tsx`](file:///c:/Users/pedro/Desktop/teg-modernizado/components/gavilan-pos/CashDrawerShiftModal.tsx) + [`Stock86QuickModal.tsx`](file:///c:/Users/pedro/Desktop/teg-modernizado/components/gavilan-pos/Stock86QuickModal.tsx) | **Productivo Piloto — Ola 2 Completada (`#28`)** | Pantalla completa chromeless, 100% Light Mode SM TEG, `CashierRegister` con 6 Pre-Modificadores españoles, Drive-Thru `Enviar a Cocina (Cobrar en Ventanilla)`, `Hold & Fire`, `RUSH`, panel rápido `86`, modal `Turno / Caja` (Corte X, Safe Drop, Paid Out, No-Sale con PIN + RJ12), Pago Dividido 4 modos, Outbox Offline, Wake Lock, TCP `:9100` / USB / LAN Scan y telemetría Guardian. |
| **Motor de Caja QSR y Drive-Thru KDS** | [`components/gavilan-pos/CashierRegister.tsx`](file:///c:/Users/pedro/Desktop/teg-modernizado/components/gavilan-pos/CashierRegister.tsx) + [`lib/gavilan-pos/register-layout.ts`](file:///c:/Users/pedro/Desktop/teg-modernizado/lib/gavilan-pos/register-layout.ts) + [`lib/gavilan-pos/kds-drivethru.ts`](file:///c:/Users/pedro/Desktop/teg-modernizado/lib/gavilan-pos/kds-drivethru.ts) | **Productivo Piloto — Ola 2 Completada (`#28`)** | 19 familias ordenadas por 13.48M unidades PMIX, matriz fija Proteína × Familia, tarjetas emparejadas `M/L` con swap 1-toque, 6 Pre-Modificadores (`NO/EXTRA/POCO/SEPARADO/SOLO/CAMBIAR`), grupos obligatorios validados, Platos/Bolsas nativos, Fast Cash, matriz CDTFA 15/15 (`7.75%–11.25%`) y helpers Drive-Thru 2-KDS + Corte X sin división por cero. |
| **Terminal KDS Dedicada** | [`app/gavilan-pos/kds/page.tsx`](file:///c:/Users/pedro/Desktop/teg-modernizado/app/gavilan-pos/kds/page.tsx) | **Productivo Piloto — Ola 2 Completada (`#28`)** | Cabecera 44px Light Mode, 7 estaciones (`ALL_EXPO/PARRILLA/LINEA/TORTILLAS/BEBIDAS` + **`DT_WINDOW`** cola de autos/Pull-Forward + **`DT_PREP`** bump por ítem), `ALL DAY` colapsable, `RUSH`, chime nativo/Web Audio, Bump Bar USB (`1-9, R, A, P`), Wake Lock, polling ligero `?view=kds&store=<n>` (5s / 60s madrugada). |
| **Motor Hardware ESC/POS** | [`lib/gavilan-pos/escpos-builder.ts`](file:///c:/Users/pedro/Desktop/teg-modernizado/lib/gavilan-pos/escpos-builder.ts) | **Producción Lista (Ola 2 actualizada)** | Generación binaria ESC/POS pura (`TP200_80MM` 42 cols, `EPSON_L90_LABEL` 32 cols, `DRAWER_ONLY` Pin 2 + Pin 5), banner `RUSH` invertido, sanitización ASCII, `formatCustomerStoreName` para LA #5/#6/#7, puente `GuardianStatusInfo` / `playKdsChime` / `installOtaApk`. |
| **APIs Backend POS** | [`app/api/gavilan-pos/overview/route.ts`](file:///c:/Users/pedro/Desktop/teg-modernizado/app/api/gavilan-pos/overview/route.ts), [`register-catalog/route.ts`](file:///c:/Users/pedro/Desktop/teg-modernizado/app/api/gavilan-pos/register-catalog/route.ts), [`manager-approval/route.ts`](file:///c:/Users/pedro/Desktop/teg-modernizado/app/api/gavilan-pos/manager-approval/route.ts), [`lib/gavilan-pos/manager-pin.ts`](file:///c:/Users/pedro/Desktop/teg-modernizado/lib/gavilan-pos/manager-pin.ts) | **Blindado en Ola 2 (`#28`, pendiente QA `@verifier`)** | `force-dynamic` + `maxDuration=30`, `0` `SELECT *`, seeding retirado de `GET` (solo `?seed=1` admin), `?view=kds&store=<n>`, tasas CDTFA 15/15 reales, acciones `TOGGLE_KDS_ITEM_READY`, `MARK_DT_PREP_READY`, `SET_DT_STAGE`, `SET_ORDER_RUSH`, `FIRE_HELD_ORDER`, PIN `scrypt` sin fallback `'1425'`, `NO_SALE`/`CASH_DRAWER`/`TOGGLE_86` auditados. |
| **Shell Nativo Android 14 / Guardian** | `android-pos-shell/` (`MainActivity.kt`, `HardwareBridge.kt`, `TerminalPrefs.kt`, `GuardianManager.kt`, `BootReceiver.kt`, `OtaInstallReceiver.kt`) | **`v1.2.0` compilada y probada (3.14 MB)** | `DevicePolicyManager` Device Owner, `setStatusBarDisabled`, `LOCK_TASK_FEATURE_NONE`, Wireless ADB seguro (`allowAdbDebugging=true`), PIN 5 toques, Watchdog anti-crash, OTA silencioso SHA-256, `playKdsChime()`, selector 2×2 POS / KDS / DT 1 / DT 2, TCP `:9100` y USB Host nativos. |
| **Control Remoto de Flota** | [`components/RemoteDeviceBridge.tsx`](file:///c:/Users/pedro/Desktop/teg-modernizado/components/RemoteDeviceBridge.tsx) + [`app/api/remote-control/web-bridge/route.ts`](file:///c:/Users/pedro/Desktop/teg-modernizado/app/api/remote-control/web-bridge/route.ts) | **Activo (requiere llave por estación)** | Auto-registro de `pos_terminal` y `kds_display` en `remote_fleet_devices` (43 equipos totales en cadena), Realtime Broadcast para comandos remotos (`reload`, `clear_cache`, `navigate_url`, `show_banner`, `test_sound`). |

### 1.2 Inventario Real del Esquema en Supabase (`teg-tacos-gavilan`, `ywwwdcvgfculqmcfkihq`)

Verificado directamente contra la especificación OpenAPI de PostgREST y conteos `HEAD exact` (cero `SELECT *` en tablas grandes):

| Tabla en Supabase | Columnas | Filas Actuales | Rol en Gavilan POS / KDS | Observación Arquitectónica |
| :--- | :---: | :---: | :--- | :--- |
| `gavilan_pos_orders` | 42 | 10 | Libro mayor de órdenes POS/KDS/Drive-Thru | Ya incluye `client_order_id`, `items (jsonb)`, `kds_status`, `drive_thru_lane`, `vehicle_type`, `vehicle_color`, `drive_thru_stage`, `sos_speaker_sec`, `sos_window_sec`, `split_ebt_amount`, `is_voided`, `void_reason`, `is_waste`, `loyalty_phone`. **Falta:** índice compuesto `(store_number, business_date, kds_status)` y columnas formales `payment_intent_id` / `tip_amount` / `cash_drawer_id` para producción. |
| `gavilan_pos_menu_items` | 10 | 121 | Sobreescrituras de menú (86, estación, markup) | Solo almacena 121 ítems base; **falta** `stock_qty` (countdown numérico), `kitchen_name` (`A`, `PAS`, `MUL PAS`) y precios por canal (*Channel Price Books*). |
| `gavilan_pos_register_modifiers` | 18 | 414 | Modificadores y notas reales sembrados de PMIX | Excelente base empírica (349 días × 15 tiendas). **Falta:** tabla o catálogo formal de pre-modificadores en español (`NO/POCO/EXTRA/SEPARADO/SOLO/CON/CAMBIAR`). |
| `gavilan_pos_store_configs` | 12 | 15 | Config por tienda (impresoras, quote, UPS, SAF) | PK es `store_number` (sin `id`). Contiene fila fantasma `store_number = 2` de una semilla vieja; **falta** columna `tax_rate_pct` autoritativa CDTFA y `has_drive_thru`. |
| `gavilan_pos_manager_pins` | 13 | **0** | PINs hasheados (`scrypt` + salt) de gerentes | **ALERTA:** Actualmente vacía (`0` filas); requiere flujo de alta inicial para gerentes de `#14 Lynwood` antes del piloto. |
| `gavilan_pos_discount_approvals` | 11 | 0 | Auditoría de descuentos y voids autorizados | Restricción actual `CHECK (discount_type IN ('EMPLEADO', 'POLICIA', 'VOID_ORDER'))` — **ampliar** para `MANAGER_COMP`, `WASTE`, `SENIOR`, `CATERING_25`, `NO_SALE`, `PAID_OUT`, `REFUND`. |
| `gavilan_pos_cash_events` | 12 | 3 | Bitácora de gaveta (`STARTING_BANK`, `CASH_DROP`, `PAY_OUT`, `NO_SALE`) | Lista para operar Shift Review / Corte X; eliminar seeds automáticos desde `GET`. |
| `gavilan_pos_cash_closeouts` | 10 | 0 | Cortes Z / Arqueos ciegos diarios | Agregar `shift_type` (`AM`/`PM`/`Z_CLOSE`), `terminal_id`, `card_total`, `ebt_total`, `discounts_total`, `voids_total`, `tips_total`. |
| `gavilan_pos_timeclock_entries` | 22 | 3 | Reloj checador POS y cumplimiento California | Tiene columnas duplicadas heredadas (`employee_pin`/`passcode`, `ca_break_attestation`/`california_attestation_signed`) — limpiar en migración futura y enlazar con `employees` / RONOS. |
| `gavilan_pos_loyalty_accounts` | 11 | 3 | Cuentas de Rewards y Gift Cards propias | Tiene columna duplicada (`gift_card_balance` vs `giftcard_balance_usd`). Debe recibir la importación de **`51,695` miembros** de Toast Loyalty antes del cutover. |
| `remote_fleet_devices` (+ `commands`, `screen_sessions`, `settings`) | 28 | 43 | MDM y telemetría de flota (`15` prep, `15` office PC, `5` delivery, `6` TVs, `1` POS, `1` KDS) | Ya registra nuestra tableta real `YF_031B (Android 14)` en Lynwood. **Fix requerido:** incluir `station_id`/`kds_station` en `device_key` para soportar múltiples POS y KDS por tienda. |
| **Tablas TEG Nativas Listas para Fusión** | — | Activas | `order_ready_announcements`, `dt_orders`, `dt_halfhour_stats`, `dt_kore_sim_sessions`, `meat_consumption_history`, `food_cost_daily_cache`, `punches`, `punch_violations`, `delivery_platform_orders` | **Nuestra mayor ventaja competitiva sobre Toast:** toda la inteligencia de cocina, Drive-Thru, Food Cost, TV de Orden Lista y Descansos ya existe en la misma base de datos! |

### 1.3 Los 6 Defectos Críticos Detectados en Nuestro Propio Código (Auditoría Pre-Ola 2 y Estado de Remediación)

1. **Bomba Fiscal CDTFA (`overview/route.ts:522` y `terminal/page.tsx:89-105`) — `[CORREGIDO EN OLA 2 #28]`:**
   - En la línea base anterior el backend hardcodeaba `10.25%` general / `8.75%` Rialto y `terminal/page.tsx` usaba `10.5%` Lynwood / `9.5%` LA. En producción real (verificado 100% contra Toast `/config/v2/taxRates` y `STORE_BRANCH_AND_TAX_MATRIX_2026-10-09.md`), Lynwood, South Gate y Azusa son **`11.25%`**, Downey/Norwalk/Huntington Park **`11.00%`**, La Puente **`10.75%`** y Rialto **`7.75%`**. Sub-cobrar 0.75%–1.00% sobre ventas gravables en California habría generado un pasivo de **`~$400,000+ USD/año`** en una auditoría del CDTFA. **Ya corregido en Ola 2 (`lib/gavilan-pos/kds-drivethru.ts` + `overview/route.ts` + `terminal/page.tsx`).**
2. **Violación de Protección de Servidores en `GET /api/gavilan-pos/overview` — `[CORREGIDO EN OLA 2 #28]`:**
   - La versión base ejecutaba `UPSERT`/`INSERT` de semillas (`SEED-1042..1046`, cash events, timeclock, store configs) dentro del handler `GET` que el KDS sondea cada 5 segundos, usaba `.select('*')` en 7 tablas y carecía de `dynamic = 'force-dynamic'` / `maxDuration`. **Ya remediado en Ola 2 (`0` `SELECT *`, `force-dynamic`, `maxDuration=30`, seeding solo `?seed=1` admin y ruta ligera `?view=kds&store=<n>`).**
3. **Colisión Multi-Terminal en `remote_fleet_devices` (`web-bridge/route.ts:105`) — `[PENDIENTE OLA 3]`:**
   - `buildDeviceKey(storeCode, 'android_tablet', deviceRole)` genera la misma llave para *Caja 1*, *Caja 2* y *Drive-Thru POS* (o para *KDS Cocina*, *DT_WINDOW* y *DT_PREP*). Cada tableta física necesita identidad única `(storeCode, deviceRole, stationId)` + huella de hardware (`androidIdHash`).
4. **PIN Fallback `'1425'` y `authCode` Sintético — `[PIN FALLBACK CORREGIDO EN OLA 2 #28 | EMV PENDIENTE OLA 3]`:**
   - El fallback `'1425'` en `overview/route.ts` ya fue eliminado en Ola 2; sigue pendiente poblar PINs reales de gerentes en `gavilan_pos_manager_pins` (hoy `0` filas) y reemplazar el `authCode` sintético de `terminal/page.tsx:528` por un lector EMV semi-integrado real antes de cobrar dinero real.
5. **Bump Global en KDS v1.1.0 sin Separación Nivel 1 / Nivel 2 ni Puente TV — `[2-LEVEL DT CORREGIDO EN OLA 2 #28 | PUENTE TV PENDIENTE OLA 3]`:**
   - En Ola 2 ya se separó `TOGGLE_KDS_ITEM_READY` + `MARK_DT_PREP_READY` (`drive_thru_stage = 'READY_FOR_WINDOW'` manteniendo `kds_status = 'IN_PREP'`) del cierre final en `DT_WINDOW`. Queda para Ola 3 conectar el bump de `ALL_EXPO` (`FOR_HERE`/`TO_GO`) directo a `order_ready_announcements` para disparar TV + Voz en `<300 ms`.
6. **Falso Sync LAN en `BroadcastChannel` (`app/gavilan-pos/kds/page.tsx:598`) — `[PENDIENTE OLA 3]`:**
   - `BroadcastChannel('gavilan_pos_lan_v1')` solo comunica pestañas **en el mismo dispositivo**. Para operar entre tabletas físicas si cae internet + 5G, se requiere el micro-servidor HTTP/WebSocket LAN (`:8765`) en Guardian `v1.3.0` o Mini-PC Nodo de Tienda.

---

## 2. Matriz Maestra Completa: Toast Actual vs. Gavilan POS Actual vs. Estado Objetivo Superior

### 2.1 Resumen Comparativo de los 13 Módulos Operativos

| # | Módulo Operativo | Cómo Funciona Hoy en Toast (Evidencia Real API + ToastWeb) | Estado Actual Gavilan POS (`v1.2.0` / Ola 2) | Estado Objetivo Superior ("Matar y Superar a Toast") |
| :-: | :--- | :--- | :--- | :--- |
| **1** | **Caja Registradora POS (*Cashier POS*)** | `Toast Flex 14"` (Android 12L), 10 menús duplicados, botones planos sin color por proteína, 5 ítems falsos `---Taco Separator---`, Auto Switch User (`6.6`), Screen Timeout (`>=5s`). | **Muy Fuerte:** `CashierRegister.tsx` optimizado con 13.48M uds PMIX, 19 familias sin scroll, color fijo por proteína, Bebidas `M/L` emparejadas, Platos/Bolsas nativos, Fast Cash + Split Tender 4 modos. | Añadir **Auto-Switch/PIN por turno**, recuperación rápida de órdenes abiertas/recientes (`Order Recall`), reimpresión de recibo en 1 toque, pantalla de propina rápida, búsqueda por teléfono Loyalty y cobro EMV real. |
| **2** | **Drive-Thru 2-KDS (*Dual-Screen Drive-Thru*)** | Activo en 6 tiendas (`#3, #6, #10, #12, #14, #15`). `Drive Thru: KDS 2` + `Drinks: KDS 2` (`includeWithExpediter: true`), 288 ítems con doble estación. Hackeado como `behavior: DINE_IN`, sin cola de autos, sin vehículo, sin *Pull-Forward*, retenciones de 2.5–7.5 min antes de disparar a KDS. | **En Construcción Activa (Ola 2):** Estaciones dedicadas `DT_WINDOW` (KDS 1 — cola de autos, vehículo, SOS `<90s/90-180s/>180s`, pago en ventanilla, *Pull-Forward*, progreso `3/4 listos`) y `DT_PREP` (KDS 2 — cocina DT, bump por ítem, `ALL DAY`, `LISTO PARA VENTANILLA`). | Añadir **Pre-Fire en vivo desde altavoz** (aparece en `DT_PREP` mientras el cliente dicta), pantalla exterior **OCB 3,000 Nits** en LAN, telemetría directa a `dt_orders` / `dt_halfhour_stats` e inyección directa de **Voz IA Kore**. |
| **3** | **Cocina Prep / Expo KDS (*Kitchen KDS*)** | `Dine In: KDS 1` + `Line Orders: KDS 3 3` + `No KDS` (35 ítems) + HDMI Splitters. Fallas reales: 0 webhooks al hacer bump, bug FIFO `openedDate` vs `sentDate`, tickets invisibles al activar canales nuevos (`TDS`), órdenes fantasma por desfase LAN/Cloud. | **Fuerte (Ola 2):** `/gavilan-pos/kds` chromeless Light Mode, `ALL_EXPO/PARRILLA/LINEA/TORTILLAS/BEBIDAS`, Bump Bar USB (`1-9, R, A, P`), `ALL DAY`, `RUSH`, chime Web Audio + nativo Android, Wake Lock. | **True Two-Level Fulfillment** (bump por estación sin cerrar Expo), **puente automático <300ms** de Expo Bump -> `order_ready_announcements` (TV + Voz Comedor), **Cero Silent KDS Drops** (alerta automática si un canal no tiene estación), y modo `kitchenName` compacto (`A, PAS, CHO, LEN`). |
| **4** | **Menú, Modificadores, Pre-Modificadores y 86** | 10 menús clonados (`905` SKUs), `241` modGroups, `872` modOptions, 2 grupos de pre-modificadores en español (`No/Poco/Sep/Solo` y `Con/Extra/Poco`) solo en 6/241 grupos y **rotos en Online**, `0` ítems en `/stock/v1/inventory` (86 sin usar), Save vs Publish a ciegas. | **Fuerte (Ola 2):** Catálogo vivo (`toast_menu_items` + `414` modificadores reales PMIX), grupos obligatorios validados, Git-Style Diff Publisher, Pre-Modificadores de 1 toque y panel rápido `86 / AGOTADO` en Ola 2. | **1 Solo Catálogo Maestro con *Channel Price Books*** (In-Store `$2.29`, Taco Tuesday `$1.99`, Online, 3PD `$2.69`, Kiosk) + horarios automáticos (`Breakfast 07:00–14:00`, `Taco Tuesday`), pre-modificadores universales en TODOS los canales, **Item Countdown** numérico sincronizado en <1s a cajas/kioskos/apps. |
| **5** | **Descuentos, Cortesías (*Comps*) y Anulaciones (*Voids*)** | 20–21 descuentos (`Taco Tuesday 13.1%`, `Manager Comp`, `Waste`, `Employee 50%`, `First Responder 50%`, `Police For Here 100%`, `Senior 15%`, `25% Catering`, `BOGO`, `Cashback $5`, `Rewards`), 6 motivos de Void — **pero permitió void con `voidReason: null` en `#745`**. | **Parcial -> Mejorando en Ola 2:** PIN `scrypt` para `EMPLEADO` (50%), `POLICIA` (50%/100%) y `VOID_ORDER`, tabla `gavilan_pos_discount_approvals`. Faltan los demás descuentos canónicos y motivos obligatorios en UI. | Catálogo completo de los **16 descuentos activos** con reglas de exclusividad (`nonExclusive`), **motivo obligatorio** en todo Void/Comp (`Cancelled Order`, `Out of Stock`, `Declined/No $`, `Refund`, `Training`, `Testing`), distinción automática `Merma (Waste)` conectada a Food Cost, y alimentación directa a `/admin/auditoria-descuentos`. |
| **6** | **Efectivo (*Cash Mgmt*), Caja Fuerte y Cortes X/Z** | 5 cajones RJ12 por tienda (`P-169..P-173`). **Falla crítica real:** 23–56 `NO_SALE`/día con **`approver: null`**, 0 safe drops, 0 depósitos, cortes cortos frecuentes (`CLOSE_OUT_SHORTAGE`). | **En Construcción (Ola 2):** Tablas `gavilan_pos_cash_events` y `gavilan_pos_cash_closeouts`, modal de turno (`Starting Bank`, `Safe Drop`, `Paid Out`, `No Sale` con PIN + RJ12, Corte X). | **PIN obligatorio en 100% de `NO_SALE`**, alerta automática de *"Exceso de efectivo en cajón (`>$500`) — realizar Safe Drop"*, **Arqueo Ciego (*Blind Count*)** por cajero/turno, cierre automático **Corte Z a las 6:00 AM PT** generando póliza directa en `/contabilidad` (QuickBooks) y vínculo con `/caja-fuerte`. |
| **7** | **Pagos, EMV, Propinas, EBT RMP y Offline SAF** | Toast Payments cautivo (**`1.8212%` tasa efectiva real auditada**, rango `1.674%` Rialto a `2.073%` Hollywood; `$0` Toast Capital MCA), `OTHER: EBT` en 13 tiendas LA County (`$0` EBT en Rialto/Santa Ana), 3PD `OTHER`, SAF tras ~40s. | **Matemática Lista / Lector Pendiente:** Split Tender 4 modos + CDTFA Reg. 1603 EBT 0% Tax perfecto; falta integrar SDK físico de lector EMV (hoy `authCode` sintético). | **True Interchange++** (`15–30 bps` debajo de `1.8212%`) vía **PAX A35 (Datacap NETePay / Bluefin P2PE)** o **Dejavoo P3 SPIN / Adyen**, soporte **EBT Chip EMV California** o conservación de lectores EBT independientes, **Cross-Date Refunds** y tope SAF Offline (`$75`). |
| **8** | **Impresión Térmica, Etiquetas y Cajones RJ12** | `Toast TP200`, `Epson TM-T88`, `Epson TM-L90/L100` (`VZFF05`), IPs fijas `.168–.180`, 1:1 RJ12 `CashDrawer -> Printer`, `OFFLINE_ONLY` en KDS y `ON/SKIP_EXPO` en bebidas online. API Toast oculta IP/modelo. | **Superior en Control:** `escpos-builder.ts` + `HardwareBridge.kt` imprimen directo TCP `:9100` y USB desde Android 14 (incluso cargando desde Vercel Cloud), perfil `TP200_80MM` + `EPSON_L90_LABEL` + `DRAWER_ONLY` (Pin 2 + Pin 5) + escáner LAN `:9100`. | Añadir **Failover automático de impresora** (si `P-172` no responde, redirige a `P-171` con aviso), monitoreo de papel/tapa abierta vía comando ESC/POS `DLE EOT`, auto-impresión de respaldo en papel si el KDS pierde latido `>20s` (paridad `OFFLINE_ONLY`), y QR dinámico de encuesta + Rewards en recibos. |
| **9** | **Reloj Checador (*Timeclock*) y Leyes CA** | Doble poncheo (Toast + RONOS), auto-clockout artificial `05:50–06:05 AM`, y **bomba legal**: `enforceMinimumTime: false`, `trackMissedBreaks: false`, `trackBreakAcknowledgement: false`. | **Base DB Lista / UI en Caja Pendiente:** Tabla `gavilan_pos_timeclock_entries` + motores maduros en TEG (`lib/break-violations-policy.ts`, `lib/ronos-attendance-policy.ts`, `/descansos`, `/admin/ronos`). | **Reloj Checador Unificado con Foto en Caja POS** (1 sola ponchada sincronizada a RONOS + Planificador): alerta de 5.ª hora a las `4h 15m / 4h 30m`, **bloqueo preventivo de caja a las `4h 45m`**, candado duro de 30m exactos en Lunch, firma digital *CA Meal Attestation* al salir y cero multas `§226.7`. |
| **10** | **3PD (Uber/DoorDash/Grubhub) y Online Propio** | Toast cobra `~$16,200/año` por inyección 3PD + `$9,000/año` Online Ordering; depende de un `Auto-Firing Device` frágil; `order.online` da `0%` Loyalty; `$219K/mes` se van en comisiones 3P. | **Planeado / Tablas de Conciliación Maduras:** `delivery_platform_orders`, `delivery_platform_store_mappings` y `/admin/blindaje-delivery` ya en producción; webhooks directos POS aún por certificar. | Certificación directa **Enterprise In-House POS (`$0/mes`)** con Uber Eats, DoorDash (Marketplace + Drive) y Grubhub (con puente temporal Deliverect/Otter si hay espera), **Auto-Firing Cloud + LAN** (sin depender de 1 tableta), QR de conversión en bolsas 3P y checkout directo de App Tacos Gavilan con 3DS2 anti-chargebacks. |
| **11** | **CFD (Pantalla Cliente) y Order Ready TV** | CFD pegado al Toast Flex; Kioscos Hollywood logran **`59–63%`** adopción de Loyalty vs `0–4%` en cajas; Order Ready TV obliga a polling cada 3.5s a Toast API. | **TV en Producción / CFD en Prototipo:** `/order-ready-board` + voz neuronal + `order_ready_announcements` ya operan en tiendas; CFD simulado en `app/gavilan-pos/page.tsx`. | **Pantalla Cliente secundaria dedicada (`/gavilan-pos/cfd`)** vía USB/HDMI o tableta 10" mostrando carrito en vivo, ahorro EBT 0% Tax, **solicitud rápida de teléfono para Rewards (`+25 pts`)** y propina/recibo digital; y **Order Ready TV alimentado directo por Gavilan KDS (<300ms)**. |
| **12** | **MDM Device Owner (Gavilan Guardian vs. Toast Guardian)** | *Toast Guardian* bloquea apps, oculta barra de estado, hace OTA silencioso y reporta a *Device Hub*, pero encierra el equipo y bloquea innovación propia. | **¡PARIDAD ALCANZADA EN `v1.2.0`!** `GuardianManager.kt`: Device Owner real, `setStatusBarDisabled`, `LOCK_TASK_FEATURE_NONE`, restricciones seguras sin matar Wireless ADB, PIN 5 toques, Watchdog anti-crash, OTA silencioso SHA-256, telemetría rica y `playKdsChime()`. | **Guardian `v1.3.0`:** Heartbeat nativo directo desde Android hacia `/admin/control-remoto` con ID único por estación (`caja_1`, `dt_window`, `dt_prep`), captura de pantalla remota segura para soporte, servidor LAN P2P embebido (`:8765`) y gestión centralizada de despliegue OTA por grupos de sucursales. |
| **13** | **Multi-Store Sync y Reportes Ejecutivos** | Toast *MLM* + *Enterprise Data* (`$14,940/año`) + Toast Reports desconectados de QuickBooks, inventario real y Food Cost. | **TEG System Ya Supera a Toast:** `/dashboard`, `/ventas`, `/contabilidad` (reemplazo de Cohesion `$450/mes`), `/admin/food-cost`, `/inventory/preparador`, `/drive-thru`, `/admin/control-remoto`. | **Fuente Única de Verdad (*Single Source of Truth*):** al apagar Toast, las tablas `gavilan_pos_orders` alimentan por *rollup* directo a `sales_daily_cache`, `pmix_daily_cache`, `food_cost_daily_cache`, `meat_consumption_history`, `dt_orders` y pólizas QuickBooks — **eliminando los 40 crons de sincronización contra Toast API**. |

---

## 3. Lo Que Carlos Aún No Ha Pensado (Trampas Ocultas de Toast y Ventajas Asesinas de Gavilan POS)

Esta sección documenta los riesgos financieros, legales y arquitectónicos que suelen descarrilar proyectos de POS propio — junto con las **ventajas competitivas que Toast jamás podrá igualar** por ser una plataforma genérica cerrada.

### 3.1 Estrategia de Pagos EMV Semi-Integrados y Blindaje PCI-DSS (Cómo Cobrar `$43.2M/año` Sin Riesgo)

**Principio de Oro (Alcance PCI-DSS Mínimo — `SAQ P2PE` / `SAQ B-IP`):**  
La tableta Android (`YF_031B`), Next.js y Supabase **JAMÁS** deben ver, transmitir ni guardar números de tarjeta (*PAN*), banda magnética ni PIN. El POS únicamente envía un comando de monto (`$32.89 USD`, `SALE`, `invoice: ORD-1042`) al **PIN Pad certificado PCI PTS / EMV** sobre la red LAN local (o API nube), el lector encripta el chip/NFC punto a punto (*P2PE / DUKPT*) hacia el procesador, y devuelve únicamente el resultado seguro (`APPROVED`, `authCode`, `cardBrand`, `last4`, `entryMode`, `token`).

| Opción de Terminal / Procesador | Hardware Recomendado | Costo Estimado sobre `$43.2M/año` (~2.03M txns) | Soporte EBT CalFresh RMP (Chip CA) | Tiempo de Integración | Veredicto Estratégico para Tacos Gavilan |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **1. PAX `A35` + Datacap `NETePay` / Bluefin P2PE (Fiserv / Worldpay / Payroc)** | `PAX A35` (`~$240–$290`) conectado por Ethernet/USB (`90` unidades para 15 tiendas) | **True Interchange++** (`1.52%–1.67%` efectivo = **`15–30 bps` por debajo del `1.8212%` real de Toast** -> **ahorro directo `$65K–$130K/año`** sobre `$43.2M`) | **SÍ (Nativo Chip EMV CA `AID A0000000044542` + saldo `FoodBalance` en recibo)** | 3–5 semanas (certificación semi-integrada vía Datacap dsiEMVAndroid / REST) | **GANADOR DEFINITIVO A ESCALA (15 TIENDAS):** Mayor ahorro bancario real, permite elegir/cambiar adquirente libremente, alcance PCI `SAQ P2PE` y unifica Visa/Apple Pay + EBT en 1 solo PIN Pad (o mantener lectores EBT independientes en las 13 tiendas LA County durante el piloto!). |
| **2. Dejavoo (`QD2` / `P1` / `P3`) + `iPOSpays` / `SPIN` REST** | `Dejavoo P1/P3` (`~$260–$350`) Ethernet/Wi-Fi | **True Interchange++** (`~1.55%–1.70%` efectivo -> **ahorro directo `$52K–$117K/año`** vs `1.8212%` real) | **SÍ (EBT Food & Cash soportado vía procesador Fiserv/TSYS/Elavon)** | 1–2 semanas (API REST JSON limpia `TPN + AuthKey`, ideal para Web/Android!) | **MEJOR ALTERNATIVA RÁPIDA DE PILOTO CON TRUE IC++:** Integración REST rapidísima desde nuestro backend/Android sin SDK C++ pesado, manteniendo libertad bancaria total. |
| **3. Adyen (`S1F2` / `AMS1` / `V400c` + Terminal API)** | `Adyen AMS1` / `S1F2` (`~$300–$450`) | **True Interchange++** (`~1.58%–1.72%` efectivo -> **ahorro directo `$43K–$104K/año`** vs `1.8212%` real) | **Limitado / Requiere adquirente EBT separado** (se conservan lectores EBT independientes actuales) | 2–3 semanas (Terminal API REST/Local HTTPS excelente + Offline SAF nativo) | **OPCIÓN ENTERPRISE SI CRECEN A 30+ TIENDAS:** Mejor estabilidad global, unificación POS + App Móvil + Web 3DS2 bajo 1 sola plataforma y gestión de flota de terminales de primer nivel. |
| **4. Stripe Terminal (`S700` / `WisePOS E`)** | `Stripe S700` (`$349`) o `WisePOS E` (`$249`) | Lista `2.7% + $0.05` (**`+$380K/año` MÁS CARO QUE EL `1.8212%` REAL DE TOAST!** Solo viable con contrato **Stripe Custom IC++** negociado `<=1.67%`) | **NO nativo** (se conservan lectores EBT independientes actuales) | 1 semana (SDK más rápido del mercado) | **ADVERTENCIA FINANCIERA:** Excelente para pruebas de laboratorio en 48h, pero **PROHIBIDO** usar tarifa lista `2.7% + $0.05` en producción — destruiría el negocio frente al `1.8212%` real de Toast! |

> **Ventaja Operativa Inmediata Confirmada en Nuestras Tiendas:** En `accounting_sales_packets` (`250` días-tienda), **13 de 15 sucursales (Condado de Los Ángeles)** procesan EBT (`$1.8K–$8.1K` por 17 días), mientras **`#1 Rialto` y `#9 Santa Ana` tienen `$0.00` EBT**. Como los lectores **EBT CalFresh RMP** actuales ya son **independientes de Toast**, podemos iniciar el piloto en `#14 Lynwood` manteniendo los lectores EBT existentes (`0` riesgo sobre permisos `USDA FNS` reales — eliminando los números FNS sintéticos `04829...` de `overview/route.ts`!), mientras Gavilan POS aplica `0.00% Sales Tax` (CDTFA Reg. 1603) y en paralelo migramos tarjetas Visa/MC/Apple Pay a **Dejavoo SPIN / PAX A35 Datacap True Interchange++**.

---

### 3.2 Escudo Legal de California (`AB 1228` + `Labor Code §512 / §226.7`) Directo en la Caja POS

Con **`AB 1228`** (salario mínimo Fast Food de `$20+/hr` en California), cada violación de descanso o almuerzo (*Meal/Rest Break Penalty*) cuesta **`$20+` directos en prima penal + exposición a demandas colectivas PAGA** donde los abogados reclaman retrospectivamente miles de turnos por sucursal.

Hoy nuestra auditoría en vivo de Toast `/config/v2/breakTypes` descubrió que **`enforceMinimumTime`**, **`trackMissedBreaks`** y **`trackBreakAcknowledgement`** están en **`false`**. **Gavilan POS convierte el riesgo en blindaje automático:**
1. **Un Solo Reloj Checador con Foto (Adiós Doble Ponchada Toast + RONOS):** El colaborador checa entrada/break/lunch/salida directo en la tableta POS con foto automática en cámara frontal (anti *buddy-punching*), sincronizando al instante con RONOS y `/descansos`.
2. **Semáforo Preventivo de 5.ª Hora en Tiempo Real:**
   - **4h 15m trabajadas:** Banner ámbar en la barra superior de la caja (`"María G. — 45 min para límite legal de Lunch"`).
   - **4h 30m trabajadas:** Alerta sonora + notificación push al gerente de turno en `/admin/control-remoto` y tableta de piso.
   - **4h 45m trabajadas (Auto-Lockout Configurado):** La sesión de esa cajera se bloquea automáticamente al cerrar la orden en curso, exigiendo relevo o autorización gerencial con motivo auditado antes de cruzar la hora `5:00`.
3. **Candado Duro de 30 Minutos Exactos en Lunch:** El POS **impide físicamente** registrar regreso de Lunch antes de `30m 00s` (eliminando `MEAL_PENALTY_SHORT` de 28–29 minutos que hoy generan multas automáticas).
4. **Firma Digital de Atestación en Pantalla (*California Meal & Rest Break Attestation*):** Al hacer `Clock Out`, el empleado confirma con 1 toque si recibió todos sus descansos de 10m y su almuerzo de 30m ininterrumpidos (guardando timestamp, foto, IP y turno en Supabase como evidencia legal irrefutable).

---

### 3.3 Arquitectura Store Edge Hub (`~$300/tienda`) + Resiliencia Anti-Apagón + Enrutador Dual `32/44` Crons

Una taquería de alto volumen como `#6 LA Central` o `#14 Lynwood` no puede detenerse ni 60 segundos si cae Comcast/Spectrum o hay un apagón en la cuadra — ni tampoco puede enviar `+1,440 req/min` (120 terminales × 12 req/min) directo contra Supabase `ci_small` (2 GB RAM). Por eso la arquitectura objetivo incorpora un **Store Edge Hub** dedicado por sucursal:

```
[Capa 1: Energía y Red por Tienda]
  EcoFlow LiFePO4 UPS (1024Wh, 6-8h) + Router Peplink BR1 Mini 5G Dual-WAN (<1s Failover)
                │
                ▼ (Opera 100% IGUAL con o sin Internet — Cero dependencia de la nube en hora pico)
[Capa 2: Store Edge Hub — Mini-PC Linux Sin Ventilador (~$300/tienda) en 192.168.192.10]
  ┌──────────────────────────────────────────────────────────────────────────────────┐
  │  SQLite WAL (Libro Local)  +  WebSocket LAN (<3 ms POS ↔ KDS)  +  Spooler :9100  │
  │  Paper Failover Automático (si KDS pierde latido >15s -> imprime ticket cocina)  │
  └──────────────────────────────────────────────────────────────────────────────────┘
     ▲                                        │                              │
     │ LAN Ethernet 1Gbps                     ▼                              ▼
  Caja POS 1..6 + PAX A35          KDS Cocina + DT_WINDOW/DT_PREP     TP200 / Epson L90 + RJ12
                │
                ▼ (Sincronización Asíncrona en Lotes + Realtime — 95% menos carga en Supabase)
[Capa 3: Nube TEG — Supabase Large (8 GB RAM + PITR) + Vercel + Enrutador Dual pos_engine]
  POST /api/gavilan-pos/overview (idempotente por client_order_id -> 0 duplicados)
```

#### A. Por Qué el **Store Edge Hub** (`~$300/tienda`) Es Innegociable Antes de Escalar a 15 Tiendas
1. **Latencia LAN `<3 ms` Real entre Dispositivos:** Como detectamos en nuestra auditoría, `BroadcastChannel` solo comunica pestañas dentro de una misma tableta. Con el *Store Edge Hub* (Mini-PC Linux fanless industrial + **SQLite WAL** + WebSocket LAN), las 6 cajas y 2–3 KDS de cada tienda se sincronizan en `<3 ms` aunque se corte físicamente la fibra y el 5G.
2. **Spooler TCP `:9100` y Failover Automático a Papel:** Si una impresora `TP200` o `TM-L90` se queda sin papel o un KDS pierde red `>15s`, el *Edge Hub* reintenta/redirige a la impresora de respaldo sin congelar la caja registradora.
3. **Protección Real de Supabase (de `ci_small` 2 GB -> `Large` 8 GB RAM + PITR):** Sin Edge Hub, `120` terminales haciendo polling cada 5s agregan **`+1,440 req/min`** encima de los `1,800 req/min` actuales. Con el *Edge Hub* haciendo sincronización consolidada + Supabase **`Large` (`8 GB RAM` + *Point-in-Time Recovery / PITR*)**, garantizamos resiliencia financiera 24/7 y recuperación ante cualquier error humano al segundo.

#### B. Enrutador Dual de Fuente de Datos (`stores.pos_engine`) para **`32` de `44` Crons (`72.7%`)** y **`92+` Archivos**
La auditoría de `vercel.json` y el código fuente confirmó que **`32` de los `44` cron jobs activos (`72.7%`)** y **`92+` archivos** del repositorio leen hoy directamente de Toast API (`sync-sales`, `sync-labor`, `sync-pmix`, `sync-food-cost`, `sync-drive-thru`, `sync-violations`, `order-ready-sync`, `preparador`, `contabilidad`, etc.).
- **Solución obligatoria antes de migrar la tienda #1 (`#14 Lynwood`):** Agregar columna `stores.pos_engine TEXT NOT NULL DEFAULT 'TOAST' CHECK (pos_engine IN ('TOAST', 'GAVILAN_POS', 'HYBRID'))` y crear un **Adaptador Unificado de Ingesta** (`lib/pos-data-router.ts`):
  - Si `pos_engine = 'TOAST'`: los crons siguen leyendo Toast API sin cambio.
  - Si `pos_engine = 'HYBRID'` (Piloto Paralelo 14 días en Lynwood): guarda métricas de ambos motores en paralelo y ejecuta conciliación diaria automática al centavo (`diff === $0.00`).
  - Si `pos_engine = 'GAVILAN_POS'`: el cron lee directo de `gavilan_pos_orders` / `gavilan_pos_timeclock_entries` / `gavilan_pos_cash_events` y alimenta las mismas tablas canónicas (`sales_daily_cache`, `pmix_daily_cache`, `food_cost_daily_cache`, `dt_orders`, `meat_consumption_history`, `punches`, `order_ready_announcements`), permitiendo **migrar 1 tienda a la vez con riesgo cero para las otras 14**.

#### C. Limpieza Obligatoria de `DEFAULTS` de Prototipo en Supabase (Antes del Piloto `#14 Lynwood`)
La auditoría de esquema vivo detectó **6 bombas silenciosas heredadas del prototipo inicial** que DEBEN limpiarse vía migración SQL controlada antes de procesar ventas reales:
1. **`gavilan_pos_loyalty_accounts.giftcard_balance_usd DEFAULT 25`:** ¡CRÍTICO! Regalaría **`$25.00 USD` automáticos** a cada cuenta de lealtad insertada sin saldo explícito! Cambiar a `DEFAULT 0` y eliminar columna duplicada `gift_card_balance`.
2. **`gavilan_pos_cash_events.manager_pin_used DEFAULT '1425'`:** Eliminar default hardcodeado a nivel PostgreSQL (`DROP DEFAULT`, permitir `NULL` solo en eventos sin PIN o exigir `approver_name` verificado).
3. **`gavilan_pos_orders.drive_thru_lane DEFAULT 'LANE_1'`:** Tipo `text` con prefijo `'LANE_1'` choca con código que espera entero (`1`/`2`); estandarizar a entero o normalizar estrictamente en ambos extremos.
4. **`gavilan_pos_orders.station_code DEFAULT 'TACO_LINE'`:** No existe estación `'TACO_LINE'` en producción (las canónicas son `'PARRILLA' | 'LINEA' | 'TORTILLAS' | 'BEBIDAS' | 'NONE'`); actualizar a `DEFAULT 'PARRILLA'`.
5. **Columnas duplicadas en `gavilan_pos_timeclock_entries`:** Consolidar `employee_pin`/`passcode` y `ca_break_attestation`/`california_attestation_signed` eliminando texto plano de PINs (usar solo hash `scrypt`).
6. **Números FNS sintéticos en `app/api/gavilan-pos/overview/route.ts:523`:** Eliminar la fórmula ficticia `04829${10 + storeNumber}` y leer únicamente el número USDA FNS real configurado por tienda (o `null` en `#1 Rialto` y `#9 Santa Ana` donde EBT es `$0.00`).

---

### 3.4 Ventajas Asesinas Imposibles en Toast (Fusión Nativa con TEG System)

Toast es un software externo que nunca conocerá tus recetas calibradas, tus precios de QuickBooks ni tu parrilla. Al controlar el POS y el KDS dentro de **TEG System**, desbloqueamos 5 superpoderes exclusivos:

1. **Ritmo de Parrilla en Vivo (`Preparador` sin Retraso de 20 Minutos):** Cada vez que Caja o Drive-Thru cobra un Taco de Asada, Mulita de Pastor o Burrito de Pollo, las libras crudas calibradas (`ASADA, PASTOR, POLLO, CABEZA, LENGUA`) actualizan al segundo el gráfico REAL en `/inventory/preparador`, calibrando el acelerador intraday en tiempo real sin esperar el cron de Toast API.
2. **Food Cost % y Alerta de Porciones por Turno en Tiempo Real:** Cada ticket cerrado calcula instantáneamente su costo teórico de comida + empaque por canal (`cogs_dine_in / cogs_takeout / cogs_delivery`) usando precios reales de QuickBooks (`inventory_items.purchase_unit_cost`), alertando mermas o porciones excesivas el mismo día y no una semana después.
3. **Drive-Thru Inteligente + Voz IA `Kore` sin Bloqueos `403`:** Nuestro agente de voz IA `Kore` (`dt_kore_sim_sessions`) hoy no puede inyectar pedidos a Toast por el error `HTTP 403 / code 10010` (`orders:write` bloqueado). En Gavilan POS, `Kore` inyecta directo en `gavilan_pos_orders` -> aparece en `DT_PREP` y `DT_WINDOW` en `<250 ms` con el nombre del vehículo y carril, registrando SLA exacto en `dt_halfhour_stats`!
4. **Order Ready TV + Voz Neuronal Instantánea (`<300 ms`):** Al hacer *Bump* en `ALL_EXPO` sobre una orden `FOR_HERE` o `TO_GO`, el backend actualiza `order_ready_announcements` en la misma transacción. Se elimina para siempre el polling cada 3.5 segundos a Toast, las órdenes fantasma de Slauson y el retraso de 5–12 segundos al anunciar el número.
5. **Escudo Contra Robo Interno y Merma en Tiempo Real:** Cero `NO_SALE` sin PIN gerencial (eliminando las 56 aperturas diarias sin supervisar de LA Central), cero `Void` sin motivo ni clasificación `Merma`, alertas automáticas de descuentos anómalos y cuadre contable 1:1 directo hacia QuickBooks (`/contabilidad`).

---

### 3.5 Trampas Ocultas de la Migración (Que Casi Nadie Prevé a Tiempo)

| Trampa Oculta | Impacto Real en Tacos Gavilan | Plan de Mitigación Obligatorio |
| :--- | :--- | :--- |
| **1. `51,695` Miembros de Toast Loyalty + Pasivo de Gift Cards** | Los clientes frecuentes canjean `$9,283/mes` (`~$111K/año`) y tienen el doble de retención (`33%` vs `17%`). En California, los saldos de Gift Cards **no expiran** y es ilegal perderlos. | Antes de apagar Toast: (a) Exportar CSV oficial de Toast Loyalty (teléfono + saldo de puntos) y Gift Card Liability desde ToastWeb; (b) Importar atómicamente a `gavilan_pos_loyalty_accounts` preservando la misma regla (`1 pt = $1`, `50 pts = $3`, `+25 pts` registro); (c) Activar prompt de teléfono en **CFD** y App Móvil para lograr `60%+` de adopción en las 15 tiendas. |
| **2. Contrato Toast Vigente hasta `Nov 15, 2027`** | Si se deja pasar la ventana de notificación de no-renovación (usualmente 60–90 días antes = **Agosto 2027**), Toast puede auto-renovar 1–2 años adicionales. | Revisar copia firmada del contrato con `Victoria Vecchiarelli`: (a) Ejecutar piloto paralelo en `#14 Lynwood` sin incumplir contrato; (b) Comparar penalidad de salida anticipada vs ahorro neto directo de **`~$11K–$20K USD/mes`** (en Años 2–5, tras amortizar hardware); (c) Agendar aviso formal por escrito `120` días antes del vencimiento como red de seguridad. |
| **3. Saturación de Supabase `ci_small` (2 GB RAM) al Escalar a 15 Tiendas** | `15 tiendas × 8 pantallas = 120 terminales`. Si hacen polling cada 5s directo a la nube = **`+1,440 req/min`** encima de los `1,800 req/min` actuales -> riesgo de caída OOM como el incidente del `2026-11-24`. | (a) Desplegar **Store Edge Hub** (`~$300/tienda`, SQLite WAL + LAN WebSocket `<3 ms`) para eliminar el polling KDS a la nube; (b) Mantener ruta ligera `?view=kds&store=<n>` + **Supabase Realtime Broadcast** + índice `(store_number, business_date, kds_status)`; (c) Escalar a **Supabase `Large` (`8 GB RAM` + PITR)** antes del rollout de las 15 tiendas. |
| **4. Reutilización de Hardware Toast (`Flex 14"` vs. Periféricos)** | Las tabletas `Toast Flex 14"` (`RK3399`) tienen bootloader bloqueado y *Toast Guardian* no permite borrar su sistema. En cambio, las impresoras `TP200` / `Epson TM-L90` y cajones `RJ12` **NO tienen candado** (`TCP :9100` estándar). | **No perder tiempo intentando hackear Toast Flex.** Presupuestar tabletas industriales abiertas Android 14 (`YF_031B` / Elo / SUNMI) y **reutilizar el 100%** de impresoras `TP200`, `Epson TM-L90` (verificando desactivar el *Taken Sensor* en unidades no-Toast!) y cajones `RJ12` existentes. |
| **5. Contracargos (*Chargebacks*) en Online Ordering Propio** | Documentado en Basecamp (`May–Jul 2025`): Toast Online sufrió ataques de fraude/spam (`~20` órdenes/día). | Todo checkout propio de la App/Web Tacos Gavilan debe usar **Stripe Radar / Adyen RevenueProtect + 3DS2 + AVS/CVV estricto + límite de monto sin verificación telefonica (`>$100`)**. |
| **6. Impuestos Marketplace Facilitator (`EXTERNAL`) y Reembolsos Cross-Date** | DoorDash y Grubhub retienen y remiten impuestos por ley de California; Party Trays cobrados días antes pueden reembolsarse hoy. | Mantener en `gavilan_pos_orders` bandera explícita `tax_remitted_by_facilitator` y tabla/evento `gavilan_pos_refunds` indexado por `refund_business_date` para que `/contabilidad` siga cuadrando al centavo con QuickBooks y declaraciones CDTFA. |

---

### 3.6 Modelo Financiero TCO y ROI — 15 Sucursales (100% Auditado con Tasa Real `1.8212%`)

Calibrado con datos reales verificados de **`250` días-tienda en producción** (`accounting_sales_packets`, `2026-11-16` a `2026-12-02`):
- **Tasa efectiva REAL de tarjetas en Toast Payments:** **`1.8212%`** (`$35,058.29 / $1,924,960.75`, desde **`1.674%`** en `#1 Rialto` hasta **`2.073%`** en `#8 Hollywood` — corrigiendo la estimación histórica de `2.49%`).
- **Deducciones Toast Capital (MCA):** **`$0.00`** confirmados (`$230.87` diferencia = tarifas exactas de *Toast Delivery Services* `$8.99` / `$10.74`).
- **Volumen anualizado de referencia (15 tiendas):** `$71.09M` Net Sales, **`~$43.2M` volumen de tarjetas**, **`~$2.63M/año` (`$219K+/mes`) en comisiones 3PD** (Uber Eats / DoorDash / Grubhub).

#### A. Costo Directo Eliminable en Toast POS (15 Sucursales / Año)
| Rubro Toast | Cálculo Auditado (Rango Conservador — Alto) | Ahorro Bruto Anual (`USD`) |
| :--- | :--- | ---: |
| **Software Toast SaaS Eliminable (15 tiendas)** | Licencias POS, KDS, Kiosks, 3PD (`$16.2K`), Enterprise Data (`$14.9K`), Online (`$9K`), Gift Cards (`$8.1K`), API (`$4.5K`), Loyalty (`$4.05K`) | **`$110,000 – $165,000`** |
| **Procesamiento Tarjetas: Toast `1.8212%` Real vs. *True Interchange++*** | Mejora realista de **`15 a 30 bps`** (`0.15%–0.30%`) sobre `$43.2M` (`1.52%–1.67%` efectivo IC++ vs `1.8212%` actual) | **`$65,000 – $130,000`** |
| **TOTAL AHORRO BRUTO DIRECTO CONTRA TOAST** | | **`$175,000 – $295,000 / año`** |

#### B. Inversión Inicial de Hardware Abierto (CAPEX Único — 15 Sucursales, Amortizado a 4 Años)
| Equipo Abierto (100% Propiedad de Tacos Gavilan) | Cantidad (15 Tiendas) | Costo Unitario Est. | Inversión Total (`USD`) |
| :--- | :---: | :---: | ---: |
| Tabletas Industriales Android 14 sin batería (`YF_031B` / 14"–15" POS & KDS) | `120` *(~6 cajas + 2 KDS/tienda)* | `$375 – $475` | `$45,000 – $57,000` |
| Lectores EMV / NFC / EBT Semi-Integrados (`PAX A35` P2PE) | `90` *(~6 cajas/tienda)* | `$260 – $300` | `$23,400 – $27,000` |
| **Store Edge Hub** (Mini-PC Linux fanless + SQLite WAL + LAN WS) | `15` *(1 por tienda)* | `$300 – $350` | `$4,500 – $5,250` |
| Routers Comerciales Dual-WAN 5G (`Peplink BR1 Mini` — reemplaza Meraki) | `15` | `$450 – $500` | `$6,750 – $7,500` |
| Baterías Anti-Apagón LiFePO4 (`EcoFlow DELTA 2` / UPS) | `15` | `$550 – $650` | `$8,250 – $9,750` |
| Monitores KDS 21.5" / Splitters HDMI Activos EDID / Bump Bars USB + Soportes / Cableado | Lote 15 tiendas | `$1,400 – $1,900 / tienda` | `$21,000 – $28,500` |
| Impresoras Térmicas `TP200` / Etiquetas `Epson TM-L90` / Cajones `RJ12` | **Reutilizadas 100%** | `$0` | **`$0`** |
| **INVERSIÓN TOTAL INICIAL (CAPEX 15 TIENDAS)** | *(Amortización 4 años: `$27,250 – $33,750 / año`)* | | **`$109,000 – $135,000 USD`** |

#### C. Nuevo Costo Operativo Recurrente de Gavilan POS (OPEX Anual — 15 Sucursales)
| Rubro OPEX Nuevo | Detalle Técnico | Costo Anual (`USD`) |
| :--- | :--- | ---: |
| **Supabase `Large` (`8 GB RAM` + PITR) + Vercel Pro + Backups** | Capacidad real para 15 tiendas + 120 terminales + recuperación al segundo | `$6,000 – $12,000` |
| **Gateway Semi-Integrado P2PE (Datacap / Bluefin / Dejavoo)** | Cuotas de licencia/encriptación P2PE por lector (`90` lectores) | `$8,000 – $18,000` |
| **Redundancia Celular 5G Failover (`15` SIMs Peplink)** | `15 × $35–$50/mes × 12` | `$6,300 – $9,000` |
| **Mantenimiento, Garantías, Refacciones Hardware y SMS/Email** | Repuestos tabletas/cables/lectores (`8–12%` parque) + mensajería | `$7,700 – $22,000` |
| **TOTAL OPEX RECURRENTE ANUAL** | | **`$28,000 – $61,000 / año`** |

#### D. Veredicto CFO: Flujo de Caja Real y El Premio Estratégico 10×
| Escenario / Horizonte | Flujo Neto Directo (Solo vs. Toast) | Con Premio Estratégico 10× (+15% a 25% Conversión 3PD) |
| :--- | :---: | :---: |
| **Año 1 (pagando 100% CAPEX en efectivo)** | **~Break-Even (`-$10K` a `+$130K`)** | **`+$340,000` a `+$780,000 USD`** |
| **Años 2 a 5 (Flujo Libre Recurrente / Año)** | **`+$130,000` a `+$240,000 / año`** *(Neto amortizado: `$80K–$220K/año`)* | **`+$480,000` a `+$890,000 / año`** |
| **Acumulado Neto a 5 Años (descontando CAPEX completo)** | **`+$510,000` a `+$1,090,000 USD`** | **`+$2,260,000` a `+$4,340,000 USD`** |

> **Conclusión Ejecutiva Imbatible:** Incluso con la tasa real auditada de Toast (`1.8212%`), **Gavilan POS se paga solo en el Año 1 y genera `$130K–$240K/año` de flujo libre a partir del Año 2**. Pero el motivo estratégico decisivo para Carlos y Gonzalo es **recuperar `+$350K–$650K+/año`** de los `$2.63M/año` pagados a Uber/DoorDash/Grubhub mediante App propia + `51,695` clientes de Loyalty sin candados `404`/`403`, sumado a blindaje legal `AB 1228`, control de efectivo (`56 NO_SALE/día`) e inteligencia viva de parrilla/Food Cost.

---

## 4. Checklists Ejecutables por Olas y Asignaciones Directas de Ingeniería

### 4.1 Checklist de Ejecución — Olas 2 y 2.5 (`@kds-terminal`: Web POS / Drive-Thru 2-KDS / API) y Siguientes Delta Ola 3
*(Especificación entregada en #24/#29; Ola 2 completada en `#28`/`#31` y blindaje crítico SEV-0/SEV-1 de Ola 2.5 en curso en `#34` antes del despliegue físico en `YF_031B`)*

- [x] **Blindaje de Servidor en `app/api/gavilan-pos/overview/route.ts` (y `register-catalog` / `manager-approval`):**
  - `force-dynamic` + `maxDuration = 30`, `0` `SELECT *` (incluyendo mutaciones), seeding retirado de `GET` (solo admin `?seed=1`) y ruta ligera `?view=kds&store=<n>`.
- [x] **Corrección Fiscal CDTFA 15/15 Sucursales:**
  - Matriz oficial (`7.75%–11.25%`) verificada contra Toast `/config/v2/taxRates` en `lib/gavilan-pos/kds-drivethru.ts`, `overview/route.ts` y `terminal/page.tsx`.
- [x] **Arquitectura Real Drive-Thru 2-KDS (`/gavilan-pos/kds` + `overview/route.ts`):**
  - Estaciones **`DT_WINDOW`** y **`DT_PREP`**, panel **`ALL DAY`**, `RUSH`, chime nativo/Web Audio, Bump Bar USB (`1-9, R, A, P`), abreviaturas `kitchenName` (`A, PAS, CHO, PO, CAB, LEN, CAR, BU`) y visibilidad comida + bebidas.
- [x] **Cashier POS Pro (`/gavilan-pos/terminal` + `CashierRegister.tsx` + `CashDrawerShiftModal.tsx` + `Stock86QuickModal.tsx`):**
  - 7 Pre-Modificadores reales en español (`NO/SIN`, `POCO`, `EXTRA`, `SEPARADO`, `SOLO`, `CON`, `CAMBIAR`), motivos canónicos de Void/Paid-Out, Drive-Thru `Enviar a Cocina`, `Hold & Fire`, `RUSH`, panel `86`, modal `Turno / Caja` (Corte X + `NO_SALE` con PIN + RJ12), telemetría Guardian, `0` emojis y paridad `es`/`en`.
- [ ] **Blindaje Crítico SEV-0/SEV-1 en Ejecución — Ola 2.5 (`#34`):**
  - Normalizar `'DRIVE-THRU' -> 'DRIVE_THRU'` con `/[\s-]+/g` en cliente y servidor; retornar `HTTP 401` real en `?view=kds` cuando expire sesión (banner explícito en KDS); exigir staff autenticado en `manager-approval VERIFY`; preservar `originalIndex` + `item.id` en `TOGGLE_KDS_ITEM_READY`; limpiar `PULLED_FORWARD` completados en `DT_PREP`; permitir elegir `Efectivo` (RJ12) o `Tarjeta` en `DT_WINDOW`; aislar bumps de cocina vs Drive-Thru; cablear `CashDrawerShiftModal` + `Stock86QuickModal` + props en `terminal/page.tsx`; soportar `stationId` en `RemoteDeviceBridge`/`web-bridge`; y evitar falso SAF en errores HTTP `4xx/5xx`.
- [ ] **Pendientes Web/API para Ola 3 (Pre-Piloto `#14 Lynwood`):**
  - Migración SQL de limpieza de `defaults` peligrosos de prototipo (`giftcard_balance_usd DEFAULT 0`, eliminar `DEFAULT '1425'`, `LANE_1`, `TACO_LINE`, columnas duplicadas y FNS sintéticos) + ampliar `CHECK` de `gavilan_pos_discount_approvals` para los 16 descuentos activos.
  - Enrutador dual `stores.pos_engine` (`'TOAST' | 'GAVILAN_POS' | 'HYBRID'`) cubriendo los **`32/44` crons** y `92+` archivos dependientes de Toast.
  - Puente directo `ALL_EXPO` Bump -> `order_ready_announcements` (TV + Voz Comedor `<300 ms`) + índice compuesto `(store_number, business_date, kds_status)` + Realtime Broadcast.
  - Reloj Checador en caja POS con cámara frontal, candado duro de 30m en Lunch, alerta/bloqueo de 5.ª hora CA y sincronización a RONOS.

### 4.2 Checklist de Gavilan Guardian (`@android-selector`: `v1.2.0` -> `v1.2.1` Ola 2.5 + Hoja de Ruta `v1.3.0`)

- **Verificado Completado en `GavilanPOS-KDS-Guardian-v1.2.0.apk` (`3.14 MB`, 5/5 pruebas unitarias aprobadas):**
  - [x] `GuardianManager.kt` Device Owner real (`setStatusBarDisabled`, `LOCK_TASK_FEATURE_NONE`, `setKeyguardDisabled`, `setUninstallBlocked`, restricciones seguras sin `DISALLOW_DEBUGGING_FEATURES` por defecto).
  - [x] Selector 2×2 nativo Modo Claro SM TEG (`CAJA POS`, `KDS COCINA / EXPO`, `DRIVE-THRU VENTANILLA KDS 1`, `DRIVE-THRU COCINA KDS 2`) + intent extras ADB para pruebas automatizadas.
  - [x] Gate de PIN gerencial de 5 toques (hash SHA-256 con sal) + botón `Desactivar Kiosko Temporal`, Watchdog anti-crash, `BootReceiver`, WakeLock, `installOtaApk` silencioso, `getGuardianStatus()` y `playKdsChime()`.
- **Blindaje Quirúrgico en Ejecución — Guardian `v1.2.1` (Ola 2.5 `#35`):**
  - [ ] Validación anti-SSRF RFC1918 estricta en `HardwareBridge.scanLanPrinters` (rechazar subredes públicas).
  - [ ] Ocultar pista visible de PIN por defecto en pantalla de cajero + bloqueo de 30 segundos tras 5 intentos fallidos.
  - [ ] Auto-recuperación en `WebViewClient.onRenderProcessGone` (recrear/recargar WebView automáticamente ante cierre por memoria).
- **Próxima Ola — Guardian `v1.3.0` (Pre-Piloto `#14 Lynwood`):**
  - [ ] Cliente LAN nativo hacia **Store Edge Hub** (`ws://192.168.192.10:8765`, failover `<3 ms` sin internet).
  - [ ] Sensor de estado de impresora ESC/POS (`DLE EOT`: sin papel / tapa abierta) con failover automático.
  - [ ] Puente nativo de pagos EMV semi-integrados (`PAX POSLink` / `Dejavoo SPIN` / `Datacap dsiEMVAndroid`).

### 4.3 Hoja de Ruta de Despliegue Real (De Hoy al Apagado Total de Toast)

| Fase | Horizonte | Entregables Clave y Criterios Medibles de Salida (*Exit Criteria*) |
| :--- | :---: | :--- |
| **Olas 2 y 2.5 (Actual — Laboratorio Bodega + Tableta `YF_031B`)** | **Hoy (`Dic 2026`)** | APK Guardian `v1.2.1` con Device Owner activo en `YF_031B` (`1920x1080`), Drive-Thru 2-KDS (`DT_WINDOW` + `DT_PREP`), Pre-Modificadores españoles, 86, Hold/Fire, Cash Drawer X-Report, blindajes SEV-0/SEV-1, pruebas físicas `TP200`/`L90`/`RJ12` y tasas CDTFA 15/15. |
| **Ola 3 (Núcleo Producción + Store Edge Hub + Pagos EMV + Dual Router)** | **Semanas 2–6** | Limpieza SQL de `defaults` de prototipo, **Store Edge Hub** (`~$300/tienda` Mini-PC Linux + SQLite WAL + LAN WS), enrutador dual `stores.pos_engine` (`32/44` crons), PIN Pad EMV (**PAX A35 Datacap P2PE** o **Dejavoo P3 SPIN True IC++**), Catálogo Maestro con *Channel Price Books*, puente Expo -> `Order Ready TV`, Reloj Checador CA con foto y PINs gerenciales en `#14 Lynwood`. |
| **Ola 4 (Piloto Paralelo en `#14 Lynwood` — 14 Días)** | **Semanas 7–9** | Operación `HYBRID` en `#14 Lynwood` con hardware abierto (reversión instantánea `<60s`), conciliación al centavo contra QuickBooks (`/contabilidad`), prueba física sin internet 30 min (0 duplicados, 0 tickets perdidos) y aprobación de cajeras/taqueros. |
| **Ola 5 (Integración 3PD + Migración Loyalty + Rollout 15 Tiendas)** | **Meses 3–6 (Previo a vencimiento Toast `Nov 15, 2027`)** | Exportación e importación de **`51,695` cuentas Toast Loyalty** + saldos de Gift Cards, certificación directa API Uber Eats / DoorDash / Grubhub (`$0/mes`, o Deliverect temporal), upgrade a **Supabase `Large` (`8 GB RAM` + PITR)**, despliegue por oleadas (3 tiendas/semana empezando por las 6 Drive-Thru) y aviso formal de salida de Toast. |

---

## 5. Criterios de Aceptación "Cero Riesgo" Antes de Apagar Toast en Cualquier Sucursal

Ninguna sucursal de Tacos Gavilan deberá desconectar Toast POS hasta cumplir **10 de 10** criterios verificados en piso:
1. **Cuadre Fiscal y Contable Exacto (`$0.00` varianza):** 7 días consecutivos cuadrando Net Sales, CDTFA Sales Tax por sucursal, EBT 0% Tax, Split Tender, propinas, descuentos, voids y depósitos en `/contabilidad` (QuickBooks).
2. **Pagos EMV Reales Certificados:** Lote diario de tarjetas y reembolsos (incluyendo *Cross-Date Refunds*) depositando correctamente en cuenta bancaria de Tacos Gavilan bajo contrato *True Interchange++*.
3. **Continuidad Offline Probada con Cable Desconectado:** Prueba física desconectando internet durante 30 minutos: cajas cobran efectivo/SAF, tickets aparecen en `KDS Cocina` y `DT_WINDOW` vía LAN P2P, recibos/etiquetas imprimen en `:9100`, y al reconectar sincronizan con **0 duplicados**.
4. **Drive-Thru 2-KDS bajo Hora Pico:** `#14 Lynwood` y `#6 LA Central` manteniendo SLA promedio `< 180s` (meta `< 120s`) con `DT_WINDOW` + `DT_PREP` + *Pull-Forward* sin perder un solo auto ni bebida.
5. **Orden Lista TV + Preparador + Food Cost en Vivo:** 100% de órdenes `FOR_HERE`/`TO_GO` anunciadas en `<500 ms` al hacer bump en Expo, y libras crudas de parrilla actualizadas en tiempo real.
6. **100% de Canales 3PD Activos:** Uber Eats, DoorDash (Marketplace + Storefront/Drive) y Grubhub entrando directo a KDS con menú y `86` sincronizados (cero tabletas extras en mostrador).
7. **Migración Intacta de Lealtad y Gift Cards:** Los `51,695` miembros de Rewards y saldos vigentes de Gift Cards canjeables por número telefónico en las 15 sucursales sin quejas de clientes.
8. **Escudo Legal California Activo:** Reloj checador con foto sincronizado a RONOS, candado de 30 min exactos en Lunch, alerta de 5.ª hora y atestación firmada al salir.
9. **Control Total de Efectivo:** `0` aperturas `NO_SALE` ni anulaciones `VOID` sin PIN gerencial auditado y motivo obligatorio.
10. **Gavilan Guardian en 100% de Dispositivos:** Todas las tabletas enroladas como *Device Owner* en `/admin/control-remoto` con barra de estado bloqueada, identidad única por estación, OTA SHA-256 probado y respaldo UPS + 5G verificado.

---

## 6. Adenda de Auditoría Directa en Vivo de ToastWeb (`2026-12-03 20:57–21:18 PST` — 15/15 Sucursales Verificadas)

Tras conectar `chrome-devtools-mcp` en modo **100% Solo Lectura** directamente sobre la sesión autenticada de ToastWeb de Carlos, se cerraron las incógnitas financieras, contractuales y de flota al centavo:

1. **Factura SaaS Real Exacta (15/15 Sucursales, Nov 2026 Pagado):** **`$9,571.50 / mes` = `$114,858.00 / año`** *(en lugar de la estimación previa de `$109,704/año`)*.
2. **Flota Licenciada Exacta (`100` Dispositivos — reduce CAPEX en `~$15K–$20K` vs 120 estimados):** **`68` POS (`14" Toast Flex`) + `22` KDS + `6` Kioskos (`3` LA Central + `3` Hollywood, `$6,840/año` en rentas) + `4` Handhelds (`Toast Go 2`, `$2,160/año`)**.
3. **🚨 ALERTA CONTRACTUAL URGENTE (6 Fechas de Renovación Distintas):**
   - **`#4 Azusa`** renueva el **`6 de diciembre de 2026` (¡EN 3 DÍAS!)** — `contractLength: 12` meses, `financed: false`, y paga **`Toast Retail $25/mes`** innecesario.
   - **`#10 La Puente` (Drive-Thru)** renueva el **`3 de enero de 2027` (¡EN 30 DÍAS!)**.
   - **`#1 Rialto`**: **`18 de abril de 2027`** (`+$50/mes` *Email Marketing* + tarifas sin descuento corporativo).
   - **`#16 Downey`**: **`29 de septiembre de 2027`** (`+$50/mes` *Email Marketing*).
   - **`Nov 15, 2027`**: `#3 West Covina`, `#6 LA Central`, `#12 Norwalk`, `#14 Lynwood`, `#15 South Gate`.
   - **`Nov 29, 2027`**: `#5 LA Broadway`, `#7 Slauson`, `#8 Hollywood`, `#9 Santa Ana`, `#11 Huntington Park`, `#13 Bell`.
   - *Implicación Estratégica:* **Azusa (`Dec 6, 2026`) y La Puente (`Jan 3, 2027`) deben gestionarse inmediatamente con `Victoria Vecchiarelli` (`victoria.v@toasttab.com`)** para solicitar coterminación/mes-a-mes o homologar sus fechas de vencimiento a noviembre 2027 y cancelar los cobros basura (`Toast Retail`, `Email Marketing`, sobreprecios de Santa Ana/Rialto/Hollywood/Broadway y 3PD `$90` vs `$75` en HP = **`~$300–$450/mes` de ahorro inmediato** desde ya).
4. **Confirmaciones Críticas en Vivo:**
   - **Toast Capital:** Confirmado **`$0.00`** (*Welcome Offer — 30% off your first loan*) y `financed: false`.
   - **Integraciones Activas (`/my-integrations`):** `Uber Eats`, `DoorDash`, `DoorDash Online Ordering`, `Grubhub`, **`7shifts`** (verificar uso vs RONOS) y **`Cohesion`** (legacy).
   - **CRM Real (`/crm`):** **`59,986` clientes totales** (`12,112` emails, `0` SMS, **`22,942` clientes inactivos `30+ días`**).
   - **Configuración Real POS / KDS / Kiosko:** *Special Request + Open Price Entry* ACTIVOS (`showSpecialRequestPriceEntry: true` — prioridad alta para agregar en Ola 3 de `CashierRegister`), `Fast Cash` ACTIVO, `SEND + HOLD` ACTIVOS, `Single-level fulfillment` + `Offline printing only` en todas las tiendas, `LOCAL HUB` en `Central Kiosk 1` / `Lynwood Quick Order - 1c2825`, `Order Price Quote Time` base `5 min` (`+55m`/`+1h25m`), y Kioskos con `Cash/Gift/Tip/Phone = OFF` + `Upsells`.
   - Detalle tienda por tienda documentado en [docs/toast-teardown-web-audit.md](file:///c:/Users/pedro/Desktop/teg-modernizado/docs/toast-teardown-web-audit.md).
