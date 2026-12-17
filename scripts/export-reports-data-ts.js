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
        task.audit = '<strong>✓ Completado, Cron #48 Diario Asada Supervisores, Recuperación Financiera &amp; Paridad 271W (Diciembre 2026).</strong> Nuevo <strong>Cron #48 diario Lun–Sáb 9:28 AM PT</strong> de consumo de Carne Asada en bolsas de 10 lb para supervisores (<code>10698dee</code>, <code>/api/cron/daily-asada-supervisors-digest</code>) + reporte ejecutivo exacto de recuperación financiera para Dirección; paridad 100% transversal de <strong>Papelito <code>271W</code></strong> (<code>4103d37a</code>), calibración <strong>Carne Asada 50.5%</strong> y endurecimiento TVF/QBO (<code>5ed16d67</code> + <code>20261207220649</code>), recalibración 5 carnes nuevos cortes (<code>19dbcc64</code>), descontinuación Tripa (<code>cdecc720</code>), 99.999% recetas Toast, correos a 4 videos Basecamp (<code>b49c3bfd</code>), política centralizada (<code>96db5189</code>), Orden Diaria manual y Traslados.';
    } else if (t.num === 6) {
        task.audit = '<strong>✓ Completado, Champurrado Maestro Live (FIFO 6h / T3 / Webhook 4 Canales), Bodega Claro T1/T2, Auto-Lock PIN y Anti-Scroll (Diciembre 2026).</strong> Tabletas Preparador, Bodega y Order Ready actualizadas (<code>de1ed0da</code>..<code>26c6f7c5</code> + 14-Dic): nuevo <strong>Champurrado Maestro Live</strong> 100% visual en bolsas enteras (<code>1|2|3</code>) con vida útil FIFO <code>6h</code>, elasticidad climática 90d, rush intradía, sincronía <code>1:1</code> con <code>T3</code>, badge vivo en Tableta 1, deducción Toast 4 canales en <code>order-ready/webhook</code>, Orden Diaria multi-pack y 3 migraciones (<code>20261214211150</code>/<code>214307</code>/<code>221836</code> + tabla #228 <code>champurrado_live_state</code>); además de <strong>Tableta Trasera / Bodega</strong> diseño claro nativo SM TEG (<code>T1 = Frijoles de la Olla</code>, <code>T2 = Frijoles Molidos</code>, <code>T3 = Champurrado</code>), auto-lock <em>fullscreen</em> con PIN de gerente, anti-scroll Insumos y JWT 24h.';
    } else if (t.num === 7) {
        task.audit = '<strong>✓ Completado, Métricas en Vivo + Fix Crash Android v2.1.2/vc9 (Diciembre 2026).</strong> App Clientes V2 (<code>com.tacosgavilan.mobile</code> v2.1.2): nuevo <strong>Dashboard de Métricas App Clientes</strong> en <code>/app</code> + Google Play Vitals + telemetría aislada Web vs. Nativa (<code>ba5a2553</code>, <code>66511caf</code>), reparación del <em>crash</em> Fabric WebView en Android y remediación UX (<code>b8e3e5e</code>, <code>e0ea0c61</code>), Fiesta Platters directo a Toast Online, Toast Delivery 15/15 (<code>DoorDash Drive</code>, mín. $15.00), foto Olla de Café 96 oz publicada 15/15 y estudio Rewards.';
    } else if (t.num === 8) {
        task.audit = '<strong>✓ Completado con Alertas SMS Twilio, Web Push Móvil/PC &amp; Webhooks Blindados (Diciembre 2026).</strong> Basecamp 1:1 Standalone potenciado con <strong>Alertas SMS Twilio Toll-Free</strong> (<code>91bdb81b</code> + migración <code>20261210202157</code>, Campana Global y CTIA <code>/sms-alerts</code>), <strong>Web Push Móvil/PC VAPID/PWA</strong> (<code>fd81e7f5</code> + migración <code>20261210210340</code>, <code>public/sw-push.js</code>), corrección de tipos elegibles de webhook Basecamp 3 + <em>fan-out</em> completo de Push a creador/asignados/comentaristas de To-Dos (14-Dic) y banner oficial de activación en <code>/order-ready-board</code> y <code>/planificador</code>.';
    } else if (t.num === 9) {
        task.audit = '<strong>✓ Completado, Homologado y Con Nieve Perpetua de Diciembre (Diciembre 2026).</strong> Selector bilingüe de sucursal para Fiesta Platters directo a Toast Online (<code>edbf54a</code>/<code>1ea624a</code>), efecto invernal de nieve automático y perpetuo cada diciembre (<code>f1ff4ab</code>/<code>a20536f8</code>), horarios oficiales 15 sucursales + 6 Drive-Thru sincronizados en 3 repositorios y <strong>Toast Web 15/15 Full Publish</strong> (5 festivos oficiales).';
    } else if (t.num === 21) {
        task.audit = '<strong>✓ Completado, Expandido a Lynwood, Reportes Cumplimiento &amp; Teclado PIN Sin Popup (Diciembre 2026).</strong> <strong>Blindaje Delivery</strong> instalado en Lynwood con bloqueo estricto de sucursal por sesión de manager, módulo integrado de <strong>Reportes de Cumplimiento vs. Plataformas</strong> (migración <code>20261209230538</code> + correo a Javier Pastor), tarjetas izquierdas limpias con resumen compacto de artículos/bebidas en panel derecho (<code>e61c2c2a</code>) y pantalla PIN RONOS sin <code>&lt;form&gt;</code>/<code>password</code> (cero popups de Chrome/Safari); más Order Ready y Preparador auto-lock con PIN de gerente.';
    } else if (t.num === 22) {
        task.audit = '<strong>✓ Completado — Descansos Fullscreen Radar Rush, Actividades Brand &amp; Planificador OAuth/SMTP (Diciembre 2026).</strong> Rediseño <strong>Brand Tacos Gavilan Pantalla Completa</strong> en <code>/descansos</code> (<code>lib/descansos-rush-ui.ts</code>, cambio automático 5 PM, Radar de Rush en vivo y fix <em>tooltip</em> Toast) y actualización del <strong>Tablero de Posiciones de Actividades</strong> con paleta oficial BRAND Tacos Gavilan (<code>a13aa99f</code>, <code>AsignacionDiariaTab.tsx</code>); más Planificador rol <code>planificador</code> + OAuth <code>gmail.send</code> (<code>41961d35</code>), sync Toast 15 tiendas (<code>7989b058</code>), Wage Auditor SMTP 335 correos (<code>11c4716c</code>) y Actividades 15 tiendas (<code>9ba5118a</code>).';
    } else if (t.num === 25) {
        task.audit = '<strong>✓ Completado y Endurecido en 2 Rondas (Diciembre 2026).</strong> Módulo <code>/admin/crear-bills</code> (La Bodega + Viele &amp; Sons / Wholesail 15 sucursales, <code>9b544fec</code>) sometido a auditoría profunda de 2 rondas en enjambre (10 archivos): coincidencia exacta de clientes, transparencia real de <code>syncSource</code> (<code>WHOLESAIL</code> / <code>CLEARNINE_FALLBACK</code> / <code>DISCONNECTED</code> + respaldo <code>QBO</code>), resolución de facturas pendientes y fix de falso positivo <code>401</code>.';
    } else if (t.num === 26) {
        task.title = '26. Kore DT Caja HME #6 Central (4600Hz/84e22ed2), Control Remoto #47, Asada #48 & 228 RLS';
        task.audit = '<strong>✓ Completado y Operando en Vivo en #6 LA Central (Diciembre 2026).</strong> <strong>Kore Drive-Thru</strong> con <strong>caja conmutadora de relevadores HME instalada y verificada en vivo en Torre 1</strong>, manual fotográfico de 9 láminas HD, blindaje forense en <strong>36 archivos</strong> (<code>84e22ed2</code>) y calibración post-instalación <code>e3d4f8de</code> (guardia fonética <code>DoorDash</code>/<code>tortas</code>, DSP <code>4600 Hz</code>, reloj CA, sobres de sal y anti-3er idioma falso), además de Tablero Fullscreen Cajera Realtime, <code>8.5×</code> AGC y Cron térmico #46; <strong>Control Remoto PCs</strong> con acceso temporal auto-revocable para managers + <strong>Cron #47</strong> seguimiento cada 2 días (<code>739e872e</code>); <strong>Food Cost Cron #48</strong> Carne Asada Lun–Sáb 9:28 AM (<code>10698dee</code>); <strong>Kore Teléfono v37</strong>; <strong>Champurrado Maestro Live</strong> (tabla #228); <strong>228/228 RLS</strong>, <strong>31 migraciones Dic</strong> y <strong>48 crons</strong>.';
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
