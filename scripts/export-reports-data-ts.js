const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Evaluate the base data from build-authentic-accurate-reports.js (without writing HTML or launching Puppeteer)
const rawBuildScript = fs.readFileSync('scripts/build-authentic-accurate-reports.js', 'utf-8');
const buildScript = rawBuildScript.split('// WRITE REPORTS')[0];

// Create a sandbox execution to obtain all variables
const moduleObj = { exports: {} };
const context = {
    require,
    console,
    process,
    fs,
    path,
    __dirname,
    Buffer,
    setTimeout,
    clearTimeout,
    module: moduleObj,
    exports: moduleObj.exports
};
vm.createContext(context);

vm.runInContext(`
${buildScript}

// October, November & December 2026 data ingestion
const octoberData = JSON.parse(fs.readFileSync('scripts/october_full_data.json', 'utf-8'));
const novemberData = JSON.parse(fs.readFileSync('scripts/november_full_data.json', 'utf-8'));
const decemberData = JSON.parse(fs.readFileSync('scripts/december_full_data.json', 'utf-8'));

// Build October Tasks (Progression from September)
const octoberTasks = septemberTasks.map(t => {
    const task = { ...t };
    if (t.num === 1) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.audit = '<strong>✓ Completado y Optimizado en Producción (Octubre 2026).</strong> Captura ultrarrápida de sobrantes con interfaz optimista (Optimistic UI) y auto-guardado en segundo plano, cálculo automatizado de pedidos y sincronización continua con QuickBooks.';
    } else if (t.num === 2) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.audit = '<strong>✓ Completado y Resuelto (Octubre 2026).</strong> Desbloqueo operativo de sucursales en Viele & Sons (Sage 100), corrección de regla de tasa 0 en sodas, sondeo de verificación de 40s y transición a estado superseded.';
    } else if (t.num === 7) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.audit = '<strong>✓ Completado y Desplegado en Producción (Octubre 2026).</strong> Paridad contable 1:1 en Payouts, Cash In-Out, propinas de plataformas (GrubHub/Uber/DoorDash) y Summary Receipts, integración directa de depósitos de Toast Cash Management, estatus efectivos granulares en calendario y bloqueo automático ante depósitos pendientes.';
    } else if (t.num === 18) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.audit = '<strong>✓ Completado y Calibrado (Octubre 2026).</strong> Auditoría forense de recorridos de supervisores y recalibración de la matriz oficial de distancias reales de manejo por carretera entre las 15 sucursales.';
    } else if (t.num === 21) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.title = '21. Order Ready Board, Preparador KDS & Blindaje Delivery';
        task.audit = '<strong>✓ Completado y Lanzado (Octubre 2026).</strong> Sistema de llamado de órdenes listas con voz neuronal Gemini TTS (Inglés + Español obligatorio) con cuádruple redundancia de audio, filtro de bebidas/postres en tableta de Preparador con ventana de 90 min, y nuevo módulo Blindaje Delivery (/blindaje-delivery) con PIN RONOS, mesa de empaque y entrega verificada a repartidores.';
    } else if (t.num === 24) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.title = '24. Registro de Proveedores y Mantenimiento';
        task.audit = '<strong>✓ Completado e Integrado (Octubre 2026).</strong> Módulo integral de bitácora para técnicos externos con captura obligatoria de fotos antes/después, firma digital de gerentes y semáforo preventivo de estatus.';
    } else if (t.num === 25) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.title = '25. Módulo Crear Bills en QuickBooks (/admin/crear-bills)';
        task.audit = '<strong>✓ Completado y Operativo (Octubre 2026).</strong> Herramienta financiera para transformar facturas de bodega central en Bills oficiales de QuickBooks Online con ordenamiento dinámico y validación de costos.';
    } else if (t.num === 26) {
        task.status = 'progreso';
        task.statusLabel = 'En Progreso';
        task.title = '26. App Móvil de Clientes (/app) & tacosgavilan.com';
        task.audit = '<strong>⚡ En Progreso Activo (Fase de Producción - Octubre 2026).</strong> Unificación de las 38 páginas de tacosgavilan.com, tarjetas de sucursales ordenadas por ventas con intersecciones Toast API y horarios 2026, réplica estática 1:1 de WP Engine en Vercel lista para cambio de DNS, y splash 3D a 60 FPS en App Clientes.';
    }
    return task;
});

const novemberTasks = octoberTasks.map(t => {
    const task = { ...t };
    if (t.num === 1) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.audit = '<strong>✓ Completado y Consolidado (Noviembre 2026).</strong> Control Diario de Sobrantes en modo <code>shadow_blind</code> en las 15 sucursales, puente Toast POS + Salsa Bar vs. La Bodega calibrado al 99.86% (<code>UnitPrice</code>), Reporte Ejecutivo Teórico vs. Físico, Food Cost Shield 5-Capas y Resumen Semanal Bilingüe ES/EN automático todos los lunes 10:00 AM a 4 Supervisores + Dirección.';
    } else if (t.num === 2) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.audit = '<strong>✓ Completado y Expandido (Noviembre 2026).</strong> Mapeo 100% de 92/92 SKUs activos de Viele &amp; Sons en <code>inventory_items</code> + <code>supplier_item_mappings</code> con cascada automática de precios, separación estricta Food Cost vs. Empaque/COGS, reglas por canal (incluyendo Burritos Partido en Dos en papel WAX) y Hoja de Conteo Imprimible actualizada.';
    } else if (t.num === 6) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.audit = '<strong>✓ Completado y Modernizado (Noviembre 2026).</strong> Arquitectura modular de tabletas Preparador y Bodega (<code>components/preparador/*</code> + <code>lib/kitchen-touch.ts</code>), Escudo Triple Anti-Toque Fantasma, tirador retráctil anclado para 10.9"–1920px y adquisición de flota comercial de 15 tabletas Samsung Galaxy Tab S10 FE para cocina.';
    } else if (t.num === 7) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.title = '7. App de Tacos Gavilan (Imitar King Taco)';
        task.audit = '<strong>✓ Completado y Certificado en 4 Oleadas (Noviembre 2026).</strong> App Móvil de Clientes Tacos Gavilan V2 (<code>com.tacosgavilan.mobile</code>) remediada y certificada en 4 oleadas (1,436+ aserciones PASS): migración <code>harden_mobile_app_grants_and_email_auth</code> en vivo, 20 rutas <code>/api/mobile/*</code> blindadas (0 <code>ILIKE</code>, refresh JWT, favoritos nube, protección staff TEG), paridad legal 1:1 en <code>/app/privacy|terms|support|delete-account</code> (Email OTP + SMS), limpieza V1 (~6,000 líneas) y paquete <code>public/app/</code> Expo SDK 58.';
    } else if (t.num === 8) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.audit = '<strong>✓ Completado — Corte Standalone 1:1 (Noviembre 2026).</strong> Independencia total de Basecamp 3 con 100% de media rescatada en Supabase Storage (14,915 tareas y 34,547 comentarios), rediseño completo UX/UI Web y Móvil (17 archivos), motor tipográfico unificado, selector nativo de suscriptores 1-clic, botones Replicar siempre visibles y fixes de teclado/<code>@mentions</code> en iOS.';
    } else if (t.num === 9) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.title = '9. Página Web Oficial de Tacos Gavilan (tacosgavilan.com)';
        task.audit = '<strong>✓ Completado y en Producción en Vercel (Noviembre 2026).</strong> Dominio transferido a Vercel (renovado a 2028 con SPF/DMARC) y WP Engine cancelado; 38 páginas en vivo, accesibilidad legal WCAG 2.2 AA California 2026 con voz neuronal Kore, banner perpetuo bilingüe de 7 festivos oficiales, Schema.org JSON-LD en 15 sucursales y formulario V4 anti-spam Turnstile.';
    } else if (t.num === 10) {
        task.status = 'progreso';
        task.statusLabel = 'En Progreso';
        task.audit = '<strong>⚡ En Progreso Activo (Noviembre 2026).</strong> Consumo de insumos del Salsa Bar integrado dentro del puente Food Cost Teórico vs. Físico (Toast POS + Salsa Bar vs. La Bodega al 99.86%) y mapeo de vasos/condimentos en Viele &amp; Sons; continúa calibración fina de merma por comensal.';
    } else if (t.num === 11) {
        task.status = 'progreso';
        task.statusLabel = 'En Progreso';
        task.audit = '<strong>⚡ En Progreso Activo (Noviembre 2026).</strong> Auditoría de las 15 sucursales en Apple Business Connect con corrección de 15/15 URLs oficiales y actualización de horarios regulares y festivos (incluyendo HP/Downey y Thanksgiving); pendiente sesión fotográfica dedicada para Slauson.';
    } else if (t.num === 12) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.audit = '<strong>✓ Completado y en Producción (Noviembre 2026).</strong> Portal público móvil sin contraseña (<code>/mantenimiento/registro</code>) con detección automática por código QR (<code>?store=</code>) o GPS Haversine, fotos obligatorias antes/después, Diagnóstico Visual IA y Escaneo de Factura (<code>gemini-3.8-flash</code>), firma táctil del encargado en turno (o Protocolo CCTV) y stickers QR enviados a producción con ON Graphics.';
    } else if (t.num === 14) {
        task.status = 'progreso';
        task.statusLabel = 'En Progreso';
        task.audit = '<strong>⚡ En Progreso Activo (Noviembre 2026).</strong> Rediseño integral del Módulo de Entrenamiento SOP (<code>/training</code> y <code>/training/portal</code>) con pestaña ADMIN Revisión Directa, 9 videos <code>.mp4</code> reales corregidos cuadro por cuadro, voces neurales Orus ES/EN, quizzes y procesador automático listo para cargar el resto de videos de cocina.';
    } else if (t.num === 16) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.audit = '<strong>✓ Completado y Certificado 1:1 en Producción (Noviembre 2026).</strong> Reemplazo definitivo de Cohesion ($450/mes ahorrados) con paridad certificada línea por línea en 166/166 paquetes de ventas diarias al centavo, órdenes pre-pagadas (cuenta puente 12049), reembolsos de fechas cruzadas, depósitos Toast Cash Management (HTTP 422), cron Centinela 6:30 AM con ventana rodante de 7 días, Centro de Configuración Cohesion (9 pestañas) y Contabilidad Externa (8 empresas QBO V3 cada 15 min + 537 sesiones conciliadas).';
    } else if (t.num === 21) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.audit = '<strong>✓ Completado y Expandido a 15 Sucursales (Noviembre 2026).</strong> Order Ready con Playback ACK y triple blindaje anti-duplicación, Preparador modular con Escudo Triple Anti-Toque Fantasma, Blindaje Delivery operativo en las 15 sucursales con tableta física registrada en LA Central (#6), alertas parpadeantes en vivo desde Contestadora IA (<code>delivery_armor_phone_notes</code>) y tipografía ampliada de condimentos.';
    } else if (t.num === 22) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.audit = '<strong>✓ Completado y Evolucionado a Motor V31 Universal (Noviembre 2026).</strong> Motor inteligente V30/V31 con Rol Piso y rebalanceo automático de ausencias (Escenarios 1 y 2), Planificador con renderizado instantáneo en Realtime, calibración confidencial estricta de cumplimiento laboral CA y notificaciones institucionales vía <code>noreply@tacosgavilan.com</code>.';
    } else if (t.num === 26) {
        task.status = 'completado';
        task.statusLabel = 'Completado';
        task.title = '26. Kore IA Omnicanal (Telefonía & Drive-Thru), Control Remoto PCs, Salud v2 & Seguridad 217 RLS';
        task.audit = '<strong>✓ Completado y en Producción (Noviembre 2026).</strong> Contestadora IA Kore 3.8 Live (<code>v24</code> / Deploy <code>v26</code>, -56% costo y herramientas de cocina en vivo) + Kore Drive-Thru Fase 29 (lectura hablada obligatoria de modificadores), nuevo Centro de Control Remoto PCs v1.1.0 con visor nativo de pantalla en vivo (<code>/admin/control-remoto</code>), Salud del Sistema Centinela v2 (<code>/admin/salud-sistema</code>), Conciliación Delivery (Cron 3 lotes + 45/45 festivo) y Seguridad Defense-in-Depth (217/217 tablas RLS, 55 migraciones y 43 crons sin colisiones).';
    } else if (t.num === 27) {
        task.status = 'progreso';
        task.statusLabel = 'En Progreso';
        task.audit = '<strong>⚡ En Progreso Activo (Noviembre 2026).</strong> Identidad visual oficial Gmail-safe de RONOS desplegada en producción, nuevo cron semanal automático de auditoría Salarios Simplify HR vs. Toast POS (53/53 PASS), integración de PIN RONOS en Blindaje Delivery y Planificador Instant-Realtime; pendientes cierres documentales y conciliación final de agencia.';
    }
    return task;
});

const decemberTasks = novemberTasks.map(t => {
    const task = { ...t };
    if (t.num === 1) {
        task.audit = '<strong>✓ Completado, Recalibrado y Blindado (Diciembre 2026).</strong> Recalibración integral de las 5 carnes por nuevos cortes (<code>20261205031500_recalibrate_5_meats_new_cuts_dec2026.sql</code> — 14 archivos en código, recetas, Training SOP y chat-tools), alineación de correos de lunes y alertas a los 4 videos de Basecamp sin báscula y CCs cero duplicados (<code>b49c3bfd</code>), política centralizada de correos Food Cost (<code>96db5189</code>), remediación 5-oleadas (<code>c28b7c69</code>), rediseño TVF precios sucursal (<code>99440bd7</code>), Orden Diaria 100% manual y Traslados.';
    } else if (t.num === 6) {
        task.audit = '<strong>✓ Completado, Blindado Fullscreen y Anti-Scroll Insumos (Diciembre 2026).</strong> Tabletas Preparador, Bodega y Order Ready actualizadas (<code>de1ed0da</code>, <code>b124597a</code>, <code>987e32ea</code>, <code>f76117d2</code> y <code>285eb8a5</code>): blindaje total anti-selección al hacer <em>scroll</em> en Insumos con botón Enviar a Bodega en <code>onClick</code> nativo, PWA <code>display: "fullscreen"</code>, bloqueo popup Chrome Translate, protección anti-salida por roce Android, tipografía industrial legible a 2 metros, ventana 30 min, 3 cronómetros y JWT 24h.';
    } else if (t.num === 7) {
        task.audit = '<strong>✓ Completado, En Revisión de Tiendas y Fiesta Platters en Vivo (Diciembre 2026).</strong> App Clientes V2 (<code>com.tacosgavilan.mobile</code> v2.1.0, Expo SDK 58): Fiesta Platters redirigidos directo a Toast Online con wrapper de marca y seguridad WebView (<code>0e2b115</code>/<code>2ebb6f0</code>/<code>68a8cb3e</code>/<code>89e79801</code>), compilado <code>vc6</code> en revisión Google Play, Apple Developer (<code>2QFMAMHT59</code>), Toast Delivery Services 15/15 (<code>DoorDash Drive</code>, mín. $15.00), política Bulk Prep Ollas en <code>/api/mobile/order/quote</code> e investigación Rewards (<code>51,695</code> miembros Toast Loyalty).';
    } else if (t.num === 8) {
        task.audit = '<strong>✓ Completado y Refinado (Diciembre 2026).</strong> Basecamp 1:1 Standalone 100% independiente con ordenamiento predeterminado de To-Dos del más nuevo al más viejo (<code>created_at DESC</code>, <code>f0dc7aec</code>), video inline 720p, rediseño Web/Móvil iOS y selector de suscriptores 1-clic.';
    } else if (t.num === 9) {
        task.audit = '<strong>✓ Completado, Homologado y Con Nieve Perpetua de Diciembre (Diciembre 2026).</strong> Selector bilingüe de sucursal para Fiesta Platters directo a Toast Online (<code>edbf54a</code>/<code>1ea624a</code>), efecto invernal de nieve automático y perpetuo cada diciembre (<code>f1ff4ab</code>/<code>a20536f8</code>), horarios oficiales 15 sucursales + 6 Drive-Thru sincronizados en 3 repositorios y <strong>Toast Web 15/15 Full Publish</strong> (5 festivos oficiales).';
    } else if (t.num === 22) {
        task.audit = '<strong>✓ Completado y Reforzado en Producción (Diciembre 2026).</strong> Reparación integral de sincronización de empleados Toast en Planificador (auth, paginación y reconciliación 15 tiendas — <code>7989b058</code>), blindaje <code>lib/employee-wage-auditor.ts</code> contra falsos positivos de correos compartidos + re-verificación SMTP 335 correos (<code>11c4716c</code>), Descansos IA (<code>19ecc4d3</code>) y Actividades 15 tiendas (<code>9ba5118a</code>).';
    } else if (t.num === 25) {
        task.audit = '<strong>✓ Completado y Endurecido en 2 Rondas (Diciembre 2026).</strong> Módulo <code>/admin/crear-bills</code> (La Bodega + Viele &amp; Sons / Wholesail 15 sucursales, <code>9b544fec</code>) sometido a auditoría profunda de 2 rondas en enjambre (10 archivos): coincidencia exacta de clientes, transparencia real de <code>syncSource</code> (<code>WHOLESAIL</code> / <code>CLEARNINE_FALLBACK</code> / <code>DISCONNECTED</code> + respaldo <code>QBO</code>), resolución de facturas pendientes y fix de falso positivo <code>401</code>.';
    } else if (t.num === 26) {
        task.title = '26. Gavilán POS/KDS+APK, SurpriseLoader 60fps, Inspecciones/MilesIQ, Uber #44 & 223 RLS';
        task.audit = '<strong>✓ Completado y Blindado en Producción (Diciembre 2026).</strong> Ecosistema <strong>Gavilán POS / Terminal / KDS / CFD / Kiosk / Z-Report</strong> + App Nativa Android 14 <strong>Guardian v1.3.5</strong> (<code>android-pos-shell/</code>, <code>20261204223624</code>, alerta Ollas 40 min en Blindaje Delivery, Enciclopedia Toast); rediseño <strong>SurpriseLoader 60fps GPU</strong> transparente en 133 archivos (<code>b6699b20</code>); <strong>Inspecciones</strong> (39 preguntas, rotación fotos 9 áreas, blindaje <code>idempotency_key</code> <code>66b35be5</code>, recuperación Azusa #3605) y <strong>MilesIQ</strong> (check-ins pasivos blindados <code>8bd395c3</code>, PDF RRHH); <strong>Cron #44 Watchdog Uber Eats</strong>; cero <em>temp spills</em> Delivery (<code>43debb20</code>); <strong>223/223 tablas RLS</strong>, <strong>19 migraciones Dic</strong> y <strong>44 crons</strong>.';
    }
    return task;
});

const octCompleted = octoberTasks.filter(t => t.status === 'completado').length;
const octInProgress = octoberTasks.filter(t => t.status === 'progreso').length;
const octPending = octoberTasks.filter(t => t.status === 'pendiente').length;

const novCompleted = novemberTasks.filter(t => t.status === 'completado').length;
const novInProgress = novemberTasks.filter(t => t.status === 'progreso').length;
const novPending = novemberTasks.filter(t => t.status === 'pendiente').length;

const decCompleted = decemberTasks.filter(t => t.status === 'completado').length;
const decInProgress = decemberTasks.filter(t => t.status === 'progreso').length;
const decPending = decemberTasks.filter(t => t.status === 'pendiente').length;

extractedData = {
    decemberConfig: {
        id: 'diciembre',
        monthName: 'Diciembre',
        monthYear: 'Diciembre 2026',
        totalHours: decemberData.totalHours,
        totalTasks: decemberTasks.length,
        completedTasks: decCompleted,
        inProgressTasks: decInProgress,
        pendingTasks: decPending,
        rows: decemberData.rows,
        effortSummary: decemberData.effort || [],
        parallelActivities: (decemberData.parallelActivities || []).map(p => ({
            title: p.title,
            hours: p.hours,
            desc: p.descEs || p.desc
        })),
        tasks: decemberTasks
    },
    novemberConfig: {
        id: 'noviembre',
        monthName: 'Noviembre',
        monthYear: 'Noviembre 2026',
        totalHours: novemberData.totalHours,
        totalTasks: novemberTasks.length,
        completedTasks: novCompleted,
        inProgressTasks: novInProgress,
        pendingTasks: novPending,
        rows: novemberData.rows,
        effortSummary: novemberData.effort || [],
        parallelActivities: (novemberData.parallelActivities || []).map(p => ({
            title: p.title,
            hours: p.hours,
            desc: p.descEs || p.desc
        })),
        tasks: novemberTasks
    },
    octoberConfig: {
        id: 'octubre',
        monthName: 'Octubre',
        monthYear: 'Octubre 2026',
        totalHours: octoberData.totalHours,
        totalTasks: octoberTasks.length,
        completedTasks: octCompleted,
        inProgressTasks: octInProgress,
        pendingTasks: octPending,
        rows: octoberData.rows,
        effortSummary: octoberData.effort || [],
        parallelActivities: (octoberData.parallelActivities || []).map(p => ({
            title: p.title,
            hours: p.hours,
            desc: p.descEs || p.desc
        })),
        tasks: octoberTasks
    },
    septemberConfig: {
        id: 'septiembre',
        monthName: septemberConfig.monthName,
        monthYear: septemberConfig.monthYear,
        totalHours: septemberConfig.totalHours,
        totalTasks: septemberConfig.totalTasks,
        completedTasks: septemberConfig.completedTasks,
        inProgressTasks: septemberConfig.inProgressTasks,
        pendingTasks: septemberConfig.pendingTasks,
        rows: septemberConfig.rows,
        effortSummary: septemberData.effort || [],
        parallelActivities: septemberConfig.parallelActivities || [],
        tasks: septemberTasks
    },
    augustConfig: {
        id: 'agosto',
        monthName: augustConfig.monthName,
        monthYear: augustConfig.monthYear,
        totalHours: augustConfig.totalHours,
        totalTasks: augustConfig.totalTasks,
        completedTasks: augustConfig.completedTasks,
        inProgressTasks: augustConfig.inProgressTasks,
        pendingTasks: augustConfig.pendingTasks,
        rows: augustConfig.rows,
        effortSummary: augustConfig.effortSummary,
        parallelActivities: augustConfig.parallelActivities,
        tasks: augustTasks
    },
    julyConfig: {
        id: 'julio',
        monthName: julyConfig.monthName,
        monthYear: julyConfig.monthYear,
        totalHours: julyConfig.totalHours,
        totalTasks: julyConfig.totalTasks,
        completedTasks: julyConfig.completedTasks,
        inProgressTasks: julyConfig.inProgressTasks,
        pendingTasks: julyConfig.pendingTasks,
        rows: julyConfig.rows,
        effortSummary: julyConfig.effortSummary,
        parallelActivities: julyConfig.parallelActivities,
        tasks: julyTasks
    },
    juneConfig: {
        id: 'junio',
        monthName: juneConfig.monthName,
        monthYear: juneConfig.monthYear,
        totalHours: juneConfig.totalHours,
        totalTasks: juneConfig.totalTasks,
        completedTasks: juneConfig.completedTasks,
        inProgressTasks: juneConfig.inProgressTasks,
        pendingTasks: juneConfig.pendingTasks,
        rows: juneConfig.rows,
        effortSummary: juneConfig.effortSummary,
        parallelActivities: juneConfig.parallelActivities,
        tasks: juneTasks
    }
};
`, context);

const data = context.extractedData;
const shiftsMap = JSON.parse(fs.readFileSync('scripts/carlos_planner_shifts_by_date.json', 'utf-8'));

const tsContent = `/**
 * @module reports-data
 * @description Master typed data repository for all monthly activity, development roadmaps, and audited tasks (SM TEG).
 * @businessRules
 * - Provides 100% authentic, historical data for October, September, August, July, and June 2026.
 * - Single source of truth for the native Next.js / React / TSX reports dashboard at /admin/reporte-actividades.
 * - Tracks 27 canonical system tasks with month-by-month audit status progression.
 */

export interface AuditedTask {
    num: number;
    title: string;
    category: string;
    badgeDept: string;
    badgePriority: string;
    status: 'completado' | 'progreso' | 'pendiente';
    statusLabel: string;
    audit: string;
    steps: string[];
    auditJune?: string;
    auditJuly?: string;
    auditAugust?: string;
    auditSeptember?: string;
    auditOctober?: string;
}

export interface DailyReportRow {
    date: string;
    time: string;
    hours: number;
    badges: string[];
    descEs: string;
    descEn: string;
}

export interface ParallelActivity {
    title: string;
    hours: number;
    desc: string;
}

export interface ModuleEffort {
    module?: string;
    name?: string;
    hours: number;
    percent?: number;
}

export interface MonthlyReportData {
    id: 'diciembre' | 'noviembre' | 'octubre' | 'septiembre' | 'agosto' | 'julio' | 'junio';
    monthName: string;
    monthYear: string;
    totalHours: number;
    totalTasks: number;
    completedTasks: number;
    inProgressTasks: number;
    pendingTasks: number;
    rows: DailyReportRow[];
    effortSummary: ModuleEffort[];
    parallelActivities: ParallelActivity[];
    tasks: AuditedTask[];
}

export interface PlannerShift {
    start: string;
    end: string;
    hours: number;
    label?: string;
    store?: string;
    rawStart?: string;
    rawEnd?: string;
}

export const PLANNER_SHIFTS_MAP: Record<string, PlannerShift> = ${JSON.stringify(shiftsMap, null, 4)};

export const MONTHLY_REPORTS: Record<'diciembre' | 'noviembre' | 'octubre' | 'septiembre' | 'agosto' | 'julio' | 'junio', MonthlyReportData> = {
    diciembre: ${JSON.stringify(data.decemberConfig, null, 4)},
    noviembre: ${JSON.stringify(data.novemberConfig, null, 4)},
    octubre: ${JSON.stringify(data.octoberConfig, null, 4)},
    septiembre: ${JSON.stringify(data.septemberConfig, null, 4)},
    agosto: ${JSON.stringify(data.augustConfig, null, 4)},
    julio: ${JSON.stringify(data.julyConfig, null, 4)},
    junio: ${JSON.stringify(data.juneConfig, null, 4)}
};
`;

fs.writeFileSync('lib/reports-data.ts', tsContent, 'utf-8');
console.log('✅ lib/reports-data.ts generated successfully with December, November & October data and shifts!');
