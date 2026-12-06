# 📖 REGLAS DE DOCUMENTACIÓN DEL PROYECTO

## 🔒 REGLA OBLIGATORIA: Documentación de Módulos
Cada archivo `.ts` o `.tsx` que funcione como módulo (página, API route, librería, componente principal) DEBE tener un bloque de documentación JSDoc al inicio del archivo que incluya:

1. **@module** — Nombre del módulo
2. **@description** — Qué hace el módulo (en español para contexto de negocio, inglés para términos técnicos)
3. **@businessRules** — Reglas de negocio relevantes
4. **@dataFlow** — Dependencias y flujo de datos
5. **@notes** — Gotchas, bugs arreglados, o decisiones de diseño importantes

### 🚨 LECTURA OBLIGATORIA AL INICIAR UNA TAREA:
Antes de modificar, analizar o trabajar con cualquier módulo del sistema, **el agente DEBE leer la descripción completa y las reglas de negocio documentadas al inicio del archivo** para contextualizarse correctamente y evitar romper lógica existente.

### Cuándo documentar:
- ✅ Al **crear** un módulo nuevo
- ✅ Al **editar** un módulo existente que NO tenga documentación
- ✅ Al arreglar un **bug crítico** (documentar el fix en @notes)
- ❌ NO es necesario para archivos triviales (configs, types simples, etc.)

---

## 🔬 REGLA OBLIGATORIA: Protocolo de Auditoría y Revisión Exhaustiva Línea por Línea
**Queda estrictamente prohibido realizar revisiones panorámicas, superficiales, resumidas o asumir que el código funciona solo porque compila.** Cuando el usuario o una tarea solicite analizar, auditar, revisar o verificar cualquier módulo o archivo:

1. **Lectura Completa y Línea por Línea (Sin Omitir Nada)**:
   - El agente DEBE leer el archivo **completo**, función por función, validando cada condicional, operador ternario, llamada asíncrona, desestructuración y acceso a propiedades.
2. **Uso de Subagentes Especializados en Paralelo**:
   - En módulos grandes o que superen varios cientos de líneas, el agente DEBE delegar la auditoría a múltiples subagentes especializados en paralelo, dividiendo los archivos o rangos de líneas para garantizar máxima profundidad y cobertura sin atajos.
3. **Validación de Cruces Relacionales y Coherencia de Datos**:
   - Comparar exhaustivamente constantes estáticas (ej. listas de estaciones, arrays de opciones, catálogos) contra los valores renderizados en UI y los esquemas/consultas de base de datos.
   - Validar casos borde en tiempo de ejecución: valores `null`/`undefined`, coerción falsy (ej. `0` o `""`), diferencias por mayúsculas/minúsculas o tildes (ej. `"Miércoles"` vs `"Miercoles"`), desajustes de zona horaria (`America/Los_Angeles`) y saltos de medianoche / 6:00 AM.
4. **Verificación de Seguridad y Transacciones**:
   - Auditar la autenticación/autorización en el backend (no confiar en query params de cliente), sanitizar entradas a endpoints y asegurar que operaciones múltiples de DB no provoquen pérdida de datos ante fallos.
5. **Simulaciones del Sistema y Pruebas Automatizadas Obligatorias (Mandatory Runtime Simulations)**:
   - **En CADA revisión profunda, análisis o auditoría de un módulo**, el agente TIENE LA OBLIGACIÓN de crear y ejecutar scripts de prueba/simulación en tiempo real (vía `tsx` / `node`).
   - El script de simulación DEBE probar activamente los flujos completos con datos reales del negocio:
     * Comportamiento en horas límite (ej. 5:59 AM vs 6:00 AM, 4:59 PM vs 5:00 PM).
     * Manipulación de zonas horarias (`America/Los_Angeles`) y cambios de medianoche.
     * Cruces de cadenas de texto con y sin acentos (`Miércoles` vs `Miercoles`, `Sábado` vs `Sabado`), mayúsculas y minúsculas.
     * Operaciones matemáticas (prevención de divisiones por cero `0/0`, `NaN`, `Infinity`).
     * Integridad de listas y catálogos estáticos contra la base de datos.
   - Ninguna revisión se considerará finalizada ni aprobada sin la salida exitosa en terminal de dicha simulación.
6. **Cero Mocks y Cero Pruebas a Medias**:
   - Todo análisis debe ser real, ejecutado contra la lógica del sistema, identificando los números de línea exactos del problema y su impacto operativo concreto.
7. **Disciplina de Edición Quirúrgica y Parches Atómicos en Archivos Grandes (+1,500 líneas)**:
   - **Separación Estricta entre Auditoría y Edición**: La lectura exhaustiva línea por línea en archivos grandes (`page.tsx`, `lib/i18n.tsx`, `lib/chat-tools.ts`, etc.) se delega a subagentes en la fase de auditoría. Una vez auditado, queda **PROHIBIDO** releer miles de líneas seguidas en la conversación principal (*context window* / ventana de contexto).
   - **Búsquedas Quirúrgicas de Anclas**: Para ubicar puntos de edición y saltos de línea (`LF` vs `CRLF`), usar búsquedas puntuales en terminal (`Select-String` / `node -e` en Windows; `grep -n` / `node -e` en Linux/Remote Agents) y lecturas acotadas (`read_file` de 30–80 líneas alrededor del cambio).
   - **Prohibición de Bloques `edit_file` Masivos**: NUNCA enviar reemplazos gigantes (`>120` líneas) en una sola llamada de `edit_file`, ya que provocan cortes de transmisión (*stream interrupted* / *stream timeout*) y colisiones con la recarga en caliente de Next.js en Windows (*HMR*: `user-mapped section open`).
   - **Parches Atómicos Autoverificados para Lotes Grandes**: Cuando deban aplicarse múltiples correcciones (`8+` cambios) sobre un archivo grande (`>1,500` líneas):
     1. Crear un script temporal de Node en `<Artifact Directory Path>/scratch/` con una función validadora `rep(from, to, expected = 1)` que compruebe en memoria el conteo exacto de cada fragmento objetivo (abortando con `throw new Error(...)` sin tocar el disco si alguno no coincide).
     2. Escribir el resultado en **una sola operación atómica** (`fs.writeFileSync`), evitando archivos a medias y bloqueos de *HMR*.
     3. Ejecutar en seguida `npm run typecheck` (`npx next typegen && npx tsc --noEmit`) y la simulación real (`npx tsx`) para certificar cero regresiones.

---

## 🛑 REGLA OBLIGATORIA: Protocolo de Columnas Generadas (PostgreSQL Generated Columns) y Pruebas Reales de Mutación en DB

### 1. Prohibición de Columnas Calculadas en Payloads de Mutación (`INSERT` / `UPDATE`)
- **Regla Estricta**: NUNCA incluir columnas autocalculadas o generadas por PostgreSQL (`GENERATED ALWAYS AS`, triggers, o defaults dinámicos) en los objetos de `INSERT` o `UPDATE` de Supabase/SQL.
- **Ejemplos en el sistema**:
  * `supervisor_mileage_trips.mileage_value` (`distance_miles * rate_per_mile`)
  * `supervisor_mileage_trips.total_reimbursement` (`mileage_value + parking_amount + tolls_amount`)
  * O cualquier columna derivada similar en tablas de ventas, inventario o nómina.
- **Principio Operativo**: El backend solo debe enviar los valores atómicos de entrada (`distance_miles`, `rate_per_mile`, `quantity`, etc.). PostgreSQL se encarga de calcular y asignar las columnas generadas automáticamente. Enviar cualquier valor explícito (incluso si coincide con el cálculo) provocará un error fatal `PostgresError 428C9: cannot insert a non-DEFAULT value into column`.

### 2. Pruebas Obligatorias de Inserción y Mutación Real en Base de Datos (Live DB Mutation Smoke Tests)
- En **CADA auditoría, refactorización, creación de endpoints o corrección de módulos** que realice operaciones de escritura en base de datos (`POST`, `PUT`, `DELETE`):
  1. **Queda estrictamente prohibido asumir que la mutación funciona solo porque TypeScript compila (`npx tsc`)**.
  2. El agente TIENE LA OBLIGACIÓN de crear y ejecutar un script de prueba real en tiempo real (vía `tsx`) que inserte un registro de prueba en la tabla de Supabase, verifique la respuesta y lo limpie (`delete`) inmediatamente.
  3. Esto garantiza que no existan discrepancias invisibles de esquema, restricciones de llaves foráneas (`foreign keys`), violaciones de columnas generadas (`428C9`), tipos incompatibles o fallos de triggers.

---

## 🤖 REGLA OBLIGATORIA: Sincronización de Conocimiento del Asistente (TEG Assistant Sync)
Cada vez que se cree, modifique, elimine o actualice una característica, lógica de negocio, endpoint de API, o tabla de base de datos en el sistema, **el desarrollador/agente DEBE de inmediato actualizar el prompt del asistente** en `app/api/support-chat/route.ts` y sus herramientas de chat en `lib/chat-tools.ts`. Esto garantiza que el TEG Assistant AI aprenda de cada actualización del sistema y mantenga un dominio preciso del 100% del ecosistema en tiempo real.

### 📌 REGLA ESTRICTA DE COMMITS: Solo por Solicitud Explícita del Usuario
- **PROHIBICIÓN DE AUTO-COMMITS**: Queda **TERMINANTEMENTE PROHIBIDO** que cualquier agente o subagente ejecute `git commit` o `git push` de forma automática o por iniciativa propia.
- **SOLO BAJO INSTRUCCIÓN DIRECTA**: El agente **ÚNICAMENTE** debe hacer commit y push cuando Carlos (el usuario) lo solicite o autorice expresamente en la conversación (ej. *"commit"*, *"haz commit"*, *"sube esto"*).
- Al finalizar un desarrollo, corrección o análisis, el agente debe reportar el resultado, validar que TypeScript no tenga errores (`npx tsc --noEmit`) y **esperar la indicación del usuario**.
- **Cuando el usuario ordene el commit**:
  1. Correr `npx tsc --noEmit` para garantizar cero errores antes de hacer el commit.
  2. Si se agregaron/modificaron features o endpoints, actualizar el prompt y herramientas del Asistente IA (`app/api/support-chat/route.ts` y `lib/chat-tools.ts`).
  3. **PROHIBIDO**: En chats de desarrollo, NO tocar reportes ni horas (`scripts/*_full_data.json` o `lib/reports-data.ts`). Dicha labor está estrictamente asignada al Chat de Pendientes.

### 📌 REGLA OBLIGATORIA: Nombre Oficial de la Marca y Moneda
- El nombre oficial de la empresa y marca es estrictamente **Tacos Gavilan** (NUNCA "Tacos El Gavilan"). Todos los correos electrónicos, comunicaciones corporativas, títulos, documentación, prompts de IA y respuestas deben usar exclusivamente **Tacos Gavilan**.
- Operamos exclusivamente en California, EE. UU.: **todos los precios son en dólares y centavos estadounidenses (`USD`)** (jamás usar `"pesos"` ni `"MXN"`). No vendemos pasteles de cumpleaños (como postre solo ofrecemos `Flan` y `Cheesecake` individuales).
- **Tripa descontinuada permanentemente**: La **Tripa** ya NO existe en Tacos Gavilan (solo fueron pruebas breves históricas). Sus 13 ítems en `toast_menu_items` permanecen `active = false, recipe_na = true` (0 recetas) y `DPK COOKED TRIPAS` (SKU `04100010`) en `inventory_items` es solo registro histórico; NUNCA inferirla como proteína activa ni reportarla como receta faltante.

### 📌 REGLA OBLIGATORIA GLOBAL: Sucursales de Los Ángeles (#5, #6 y #7) — Clientes vs. Uso Interno (`lib/customer-store-names.ts`)
- **Uso Interno Operativo / Administrativo** (`public.stores.name`, paneles gerenciales, inventarios, horarios, contabilidad): se mantienen los nombres cortos internos `#5 LA Broadway` (`Broadway`), `#6 LA Central` (`Central`) y `#7 Slauson`.
- **Uso de Cara al Cliente (*Customer-Facing*: Contestadora IA / Voz `Kore`, Web Pública `tacosgavilan.com`, App Móvil, Cotizaciones, Encuestas QR `/clientes` y `/feedback-publico`, DoorDash Storefront, Recibos de Cliente, Modo TV Comedor, Correos/SMS a Clientes)**:
  * **PROHIBIDO** llamar a las sucursales #5, #6 o #7 únicamente `"Broadway"`, `"Central"`, `"Slauson"`, `"LA Broadway"`, `"LA Central"` o `"LA Slauson"` frente al cliente.
  * **SIEMPRE** deben nombrarse como **Los Ángeles** (`Los Angeles` en inglés) especificando sus **entrecalles (esquinas)** oficiales usando `lib/customer-store-names.ts`:
    1. **#5 (`LA Broadway` interno, `4380 S. Broadway`)**: **`Los Ángeles (Vernon y Broadway)`** / **`Los Angeles (Vernon & Broadway)`** *(hablado: `"Los Ángeles, en la esquina de Vernon y Broadway"` / `"Los Angeles, at the corner of Vernon and Broadway"`)*.
    2. **#6 (`LA Central` interno, `1900 S. Central Ave.`, con Drive-Thru)**: **`Los Ángeles (Central y Washington)`** / **`Los Angeles (Central & Washington)`** *(hablado: `"Los Ángeles, en la esquina de Central y Washington"` / `"Los Angeles, at the corner of Central and Washington"`)*.
    3. **#7 (`Slauson` interno, `5833 S. Broadway`)**: **`Los Ángeles (Slauson y Broadway)`** / **`Los Angeles (Slauson & Broadway)`** *(hablado: `"Los Ángeles, en la esquina de Slauson y Broadway"` / `"Los Angeles, at the corner of Slauson and Broadway"`)*.

---

## 🛑 REGLA OBLIGATORIA: AISLAMIENTO EXCLUSIVO DE REPORTES Y HORAS AL CHAT DE PENDIENTES
> [!CAUTION]
> **PROHIBICIÓN ESTRICTA PARA CHATS DE DESARROLLO / OTRAS CONVERSACIONES:**
> Queda **TERMINANTEMENTE PROHIBIDO** que cualquier conversación, subagente o chat enfocado en tareas de desarrollo específicas (ej. Viele & Sons, RONOS, Radar de Precios, Descansos, Toast, Inventario, Contabilidad, etc.) realice actualizaciones de horas o reportes.
> 
> En dichos chats de desarrollo está **ESTRICTAMENTE PROHIBIDO**:
> 1. Modificar, editar o crear `scripts/*_full_data.json` (ej. `scripts/september_full_data.json`).
> 2. Modificar o editar `lib/reports-data.ts`.
> 3. Ejecutar scripts de reportes como `node scripts/export-reports-data-ts.js`.
> 4. Generar archivos HTML (`pendientes_*.html`) o compilar PDFs de horas.
> 5. Escanear transcripciones de otros chats para conciliar horas.
> 
> **Motivo**: Carlos trabaja en múltiples tareas simultáneas y el auto-registro en cada chat consume tiempo innecesario y ralentiza el flujo de trabajo. En los chats de desarrollo, el agente DEBE concentrarse al 100% en la funcionalidad técnica solicitada y terminarla sin tocar los módulos de reportes.

---

## 📊 REGLA OBLIGATORIA: Gestión Centralizada de Horas (EXCLUSIVA del Chat de Pendientes)
**La actualización, conciliación y registro de horas y actividades mensuales se ejecuta ÚNICA Y EXCLUSIVAMENTE en el Chat Dedicado de Pendientes y Reportes** (`Conversation ID: 72f704bf-fc24-425d-8dbd-e2a211289a28` o conversación oficial de control de pendientes):

1. **Fuente Oficial Única**:
   - El módulo nativo TSX (`app/admin/reporte-actividades/page.tsx` y `lib/reports-data.ts`) es la fuente oficial ejecutiva de horas trabajadas y actividades.
   - Queda estrictamente prohibido generar archivos HTML (`pendientes_*.html`) o compilar PDFs (`Reporte_*.pdf`). Todo se gestiona en el componente nativo TSX.

2. **Protocolo de Conciliación Centralizada (Solo en el Chat de Pendientes)**:
   - Cuando el usuario solicite en el Chat de Pendientes actualizar reportes u horas, el agente de este chat es el ÚNICO autorizado para realizar el escaneo multi-chat cruzando:
     a) Transcripciones de todos los chats activos (`C:\Users\pedro\.gemini\antigravity\brain\*\.system_generated\logs\transcript.jsonl`) para capturar solicitudes, análisis, tech packs y correos.
     b) `git log` del mes/día para detectar commits de todos los branches y conversaciones.
     c) Base de datos de Supabase (`schedules` table para los turnos de Carlos como General Manager en Lynwood #14, `user_id: 25`).
     d) Archivos de entregables generados fuera de git (Tech Packs, RFQs, correos, análisis de datos).

3. **Fusión Acumulativa No Destructiva (Non-Destructive Cumulative Merge)**:
   - Al actualizar en el Chat de Pendientes, NUNCA sobreescribir sesiones existentes del mismo día:
     * **Horarios (Time Slots)**: Se concatenan todas las sesiones separadas por ` & ` (ej. `6:09 AM - 8:30 AM & 11:30 AM - 1:45 PM & 4:30 PM - 5:30 PM & 7:15 PM - 9:30 PM`).
     * **Horas Totales**: Se suman aritméticamente las horas de cada bloque (`hours = sum(session_hours)`).
     * **Viñetas de Descripción**: Se anexan con `<br>• ` todas las actividades sin perder registros anteriores.
     * **Badges**: Se unen sin duplicados.

4. **Propagación a Producción**:
   - Tras actualizar `scripts/[mes]_full_data.json`, el agente del Chat de Pendientes ejecuta `node scripts/export-reports-data-ts.js` para compilar `lib/reports-data.ts`, verifica TypeScript (`npx tsc --noEmit`) y realiza commit/push cuando sea solicitado por el usuario.

5. **Versionado Automático SemVer y Registro en Changelog (`lib/version.ts`)**:
   - En cada ciclo de consolidación de actividades o previo a cada commit/push autorizado por el usuario, el agente del Chat de Pendientes TIENE LA OBLIGACIÓN AUTOMÁTICA de:
     * Auditar los commits y desarrollos completados desde el último hito.
     * Incrementar la versión SemVer en `lib/version.ts` (`v[MAJOR].[MINOR].[PATCH]`) según la magnitud del cambio:
       - **MINOR** (`v2.X.0`): Nuevos módulos funcionales completos (ej. Viele & Sons, Salud del Sistema).
       - **PATCH** (`v2.X.X`): Mejoras, puentes, calibraciones y correcciones operativas.
     * Agregar el nuevo bloque estructurado en `VERSION_HISTORY` con títulos y viñetas descriptivas en español e inglés.
     * Sincronizar la versión en el prompt del Asistente IA (`app/api/support-chat/route.ts`).
   - Esto garantiza que el número de versión y el modal visual de Changelog se mantengan permanentemente actualizados en tiempo real sin requerir recordatorios del usuario.

---




## 🏗️ ARQUITECTURA DEL SISTEMA — Tacos Gavilan (TEG)

### Inventario y Costos
- **La Bodega** es el almacén central de Tacos Gavilan. Compra al proveedor externo y revende a los restaurantes.
- Los items tienen `is_bodega`: `true` = WAREHOUSE (bodega), `false` = RESTAURANT
- QuickBooks sync usa `PurchaseCost` (costo real del proveedor) para todos los items
- Las recetas usan `inventory_items.purchase_unit_cost` dividido entre `quantity_per_unit` para obtener el costo por unidad
- Los ingredientes tienen `type`: `'food'`, `'raw'`, `'cooked'` (todos son food cost), `'cogs_dine_in'`, `'cogs_delivery'`, `'cogs_takeout'` (son packaging/supplies)

### Food Cost Pipeline
```
QuickBooks → sync-quickbooks (prices) → inventory_items
Toast API → pmix (product mix) → pmix_daily_cache
Recipes + PMIX + Prices → /api/inventory/food-cost → food_cost_daily_cache
Cron sync-food-cost → pre-calcula cache mensual
```

### Party Trays (Recetas Virtuales)
- Los Party Trays no tienen receta en DB — se generan dinámicamente en `/api/inventory/food-cost`
- Se parsean los modificadores del nombre (e.g., "30-40 People (Asada, Pollo, Maiz)")
- Tamaños: 15-20, 20-25, 25-30, 30-40 personas con cantidades escaladas
- Incluyen: carnes, aguas, arroz, frijol, salsas, tortillas, desechables

### Tiendas
- 15 sucursales activas
- Cada tienda tiene un UUID en `stores` table y un Toast External ID
- El día laboral empieza a las 6:00 AM y termina a las 5:59 AM del siguiente día
- El turno PM inicia a las 5:00 PM

### Preparador (Prep Line / Cooking Pace)
- El módulo proyecta **libras crudas** que el taquero debe poner en la parrilla por bloques de 30 minutos
- Solo se proyectan carnes de **PARRILLA** que requieren anticipación: `ASADA, PASTOR, POLLO, CABEZA, LENGUA`
- **Buche, Chorizo y Carnitas se cocinan AL MOMENTO** bajo demanda — NO necesitan proyección de pace
- CARNITAS se rastrea en el CRON para datos de bodega, pero se filtra del carousel de la tablet de parrilla
- El acelerador intraday compara ventas reales de hoy vs proyección histórica para ajustar el pace en tiempo real
- Los datos REAL (verde) vienen de `meat_consumption_history` y se refrescan cada 3 minutos

---

## 🧭 FILOSOFÍA DE TRABAJO E IDIOMA OBLIGATORIO
- Analizar a fondo y con calma; prohibido dar respuestas rápidas, soluciones a medias, modos prueba o *mocks* (simulaciones falsas) — todo 100% real y terminado.
- Responder siempre en **español**, dejando los tecnicismos en **inglés con su traducción al español**.
- Si un patrón del sistema ya funciona bien, replicarlo para nuevas necesidades sin inventar arquitecturas paralelas.
- Documentarse siempre de los archivos `.md` del proyecto antes de modificar módulos.

## 🍞 PROTOCOLO TOAST API (CRÍTICO)
1. **Mapeo de Dining Options**: NUNCA hardcodear GUIDs ni esperar strings fijos (`'Uber Eats'`, etc.); usar siempre `getDiningOptionsMap` para traducir `GUID -> Nombre` antes de procesar ventas.
2. **Cálculo Exacto de Ventas**: Uber/DoorDash y canales deben cuadrar al centavo usando la misma fórmula de Net Sales sobre `selections`: `Sum(Item.Price) - Sum(Item.Discounts) - Sum(Item.Refunds) - Sum(UnlinkedRefunds)`. Prohibido sumar totales de cabecera.
3. **Caché y Reparación**: `lib/toast-api.ts` usa `sales_daily_cache` y `punches`. Para reparar un día, borrar explícitamente `.delete().eq('business_date', date)` antes de llamar a `fetchToastData`.
4. **Automatización Crons**: Mantener siempre en `vercel.json` los dos cron jobs críticos: `/api/cron/sync-sales` (Ventas) y `/api/cron/sync-labor` (Horarios/Punches).

## 🌐 PROTOCOLO i18n (BILINGÜE OBLIGATORIO)
- Todo módulo, componente o página nueva DEBE soportar **Español (`es`)** e **Inglés (`en`)** usando `useLanguage()` de `lib/i18n.tsx`.
- Agregar TODAS las claves en ambos diccionarios (`es` y `en`) ANTES de usar `t('modulo.clave')`; prohibido dejar strings visibles hardcodeados en JSX.
- Mantener intactos los valores persistidos en DB (ej. `'Apertura'`, `'Diario'`, `'REGULAR'`) y traducir únicamente el *label* (etiqueta visual) con `t()`.

## ⏳ LOADER OFICIAL OBLIGATORIO (`SurpriseLoader`)
- **Regla Permanente**: Ver `.agents/rules/mandatory-surprise-loader.md` (`always_on`).
- TODO módulo, página, pestaña, tabla, modal de datos, `app/loading.tsx`, `ProtectedRoute` y `<Suspense>` DEBE usar `<SurpriseLoader />` (Logo ↔ `"¡Ya está!"`, 100% CSS GPU 60fps; props `size`, `message`, `subMessage`, `fullScreen`, `overlay`). Prohibido spinners genéricos o `"Cargando..."` para datos; `Loader2` pequeño solo dentro de botones.

## 🛡️ PROTECCIÓN DE SERVIDORES (SUPABASE `ci_small` 2 GB RAM + VERCEL)
- **Reglas Completas Obligatorias**: Ver `.agents/rules/server-db-protection.md` (`always_on`) y `.agents/rules/api-cron-db-guardrails.md` (`glob`).
- **Leyes Inquebrantables** (lección de caída total `2026-11-24`, `18:30–18:44 PST` por lectura `limit=1000` de `pmix_daily_cache` ~202.5 MB JSONB + reintentos sobre `service_role`):
  - Cero `SELECT *` en tablas grandes/JSONB; `pmix_daily_cache` solo vía `readPmixDailyCacheChunked` (`<= 15` filas).
  - Cero `Promise.all` sin tope (`concurrency <= 2–3`), cero escrituras masivas en `GET`, obligatorio `maxDays`, `AbortSignal.timeout`, `maxDuration`, `dynamic='force-dynamic'`, cero retry-piling en `522/524/57014`, y crons escalonados (`>= 3–5 min`).

## ☁️ OPERACIÓN EN NUBE / REMOTE AGENTS (SIN PC)
- **Supabase MCP Exclusivo**: Ejecutar operaciones de base de datos vía MCP de Supabase apuntando **ÚNICAMENTE** al proyecto **`teg-tacos-gavilan` (`project_id: ywwwdcvgfculqmcfkihq`, `us-west-1`)**. Queda terminantemente prohibido tocar otros proyectos de la cuenta (`MotoCruz` `cjuaolbneuyzvhdtqtiw` o `candy` `zwevlqbnqdynfkryewcq`).
- **Vercel & GitHub**: Proyecto Vercel `tacosgavilan` (`prj_ZqezfSQCqko7rz64nQOsJS7Oqavp`, `teamId: team_gizPjG5JHpw8Bd580QMnSELN`) enlazado a `pedrozaroque-star/REPO` (`main`). Seguir siempre el *runbook* `.agents/skills/remote-cloud-ops/SKILL.md` y validar con `npm run preflight:cloud` antes de cualquier commit autorizado.

