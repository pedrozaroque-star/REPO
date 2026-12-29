/**
 * @module version
 * @description Master system version and release configuration for SM TEG (Sistema de Management Tacos Gavilan).
 * @businessRules
 * - Semantic Versioning (SemVer): v[MAJOR].[MINOR].[PATCH].
 *   * MAJOR: Reescritura integral de plataforma o cambios estructurales incompatibles (v2.0.0).
 *   * MINOR: Módulos completos nuevos o expansiones clave (v2.6.0 Contabilidad, v2.7.0 Viele & Sons, v2.8.0 Salud del Sistema).
 *   * PATCH: Correcciones de bugs, optimización de caché, calibraciones y parches operativos (v2.6.1 - v2.6.3, v2.7.5).
 * - Sincronizado permanentemente con AppSidebar (desktop/mobile), Reporte de Actividades y Asistente IA.
 * @notes Fuente única de verdad para el versionado de la aplicación en UI, chatbots y documentación.
 */

export interface VersionMilestone {
    version: string;
    date: string;
    titleEs: string;
    titleEn: string;
    highlightsEs: string[];
    highlightsEn: string[];
}

export const SYSTEM_VERSION = {
    version: 'v2.56.0',
    versionNumber: '2.56.0',
    releaseMonthEs: 'Diciembre 2026',
    releaseMonthEn: 'December 2026',
    stage: 'Producción',
    stageEn: 'Production',
    year: '2026',
    labelEs: 'Diciembre 2026 • SM TEG v2.56.0',
    labelEn: 'December 2026 • SM TEG v2.56.0',
    brand: 'SM TEG',
    lastUpdated: '2026-12-29'
} as const;

export const VERSION_HISTORY: readonly VersionMilestone[] = [
    {
        version: 'v2.56.0',
        date: '29-Dic-2026',
        titleEs: 'TEG-KoreNative v1.6.38→v1.6.41 (Forensia 81 Carros, Drenaje 360ms, DSP Wideband 666.7Hz & Concordancia Español), Food Cost Consolidación Correo Único Carne Asada (50→48 Crons), Contabilidad Blindaje Concurrencia/Idempotencia QBO, Conciliar Delivery Fix Uber Eats Paginación, Planificador AM/PM & Ventas Pace Bar (194.4h)',
        titleEn: 'TEG-KoreNative v1.6.38→v1.6.41 (81-Car Forensics, 360ms Drain, Wideband 666.7Hz DSP & Spanish Agreement), Food Cost Single Daily Carne Asada Email Consolidation (50→48 Crons), Accounting Race/Idempotent QBO Shield, Delivery Reconciliation Uber Eats Pagination Fix, Planner AM/PM & Sales Pace Bar (194.4h)',
        highlightsEs: [
            'TEG-KoreNative v1.6.38→v1.6.41 (4 commits 54ae1b7d..902da49f): eliminación del Closing-Turn Cliff (39.1%→0.0%) sobre 81 autos reales (v1.6.38), drenaje acústico 360 ms + escudo anti-auto-eco + blindaje Turno 1 español (v1.6.39), DSP wideband Clean Ear con filtro notch 666.7/2000/3333 Hz y compuerta dBFS para acercarse a pantalla (v1.6.40), y concordancia estricta de género/número en español con fix clipKey (v1.6.41)',
            'Food Cost & Contabilidad (8f514ad2, 952858d8, efa597fc): guardia para puentes festivos y días cerrados con ventas $0 bloqueando envíos con medición cero, consolidación de todos los correos de Food Cost en el resumen diario de Carne Asada reduciendo crons de 50 a 48, y blindaje anti-sobreescritura concurrente + validación idempotente QBO en pólizas contables',
            'Conciliar Delivery, Planificador & Ventas (032c7909, f502ef2a): reconocimiento de cursores literales "None"/"null"/"undefined" en Uber Eats eliminando falsas alertas amarillas de paginación con margen de madrugada ampliado a 6 páginas, ordenamiento unificado por rol dominante AM/PM + guardia Drag & Drop en Planificador, y barra de progreso Heritage en tarjetas móviles de Ventas',
            'Consolidado Diciembre 2026 & Salud de Plataforma: Diciembre 2026 actualizado a 194.4h auditadas en 26 días activos (231/231 tablas públicas con RLS activo, 37 migraciones en Diciembre, 48 crons activos, Edge phone-live-bridge v44 ACTIVE)'
        ],
        highlightsEn: [
            'TEG-KoreNative v1.6.38→v1.6.41 (4 commits 54ae1b7d..902da49f): eliminated Closing-Turn Cliff (39.1%→0.0%) from 81 real cars (v1.6.38), added 360 ms acoustic drain + self-echo shield + Turn-1 Spanish holds (v1.6.39), wideband Clean Ear DSP with 666.7/2000/3333 Hz notch & dBFS pull-closer gating (v1.6.40), and strict Spanish gender/number agreement + clipKey repair (v1.6.41)',
            'Food Cost & Accounting (8f514ad2, 952858d8, efa597fc): holiday bridge & zero-sales day guards blocking zero-measured Asada digests, single daily Carne Asada email consolidation streamlining crons from 50 to 48, and concurrent overwrite protection + idempotent QuickBooks duplicate check on journal packets',
            'Delivery Reconciliation, Planner & Sales (032c7909, f502ef2a): recognized literal "None"/"null"/"undefined" Uber Eats end-of-pagination cursors eliminating false yellow alerts with 6-page overnight margin, unified AM/PM dominant-role sorting + Drag & Drop guard in Planner, and Heritage pace progress bar on mobile Sales store cards',
            'December 2026 Ledger & Platform Health: updated December 2026 to 194.4 audited hours across 26 active days (231/231 public RLS tables, 37 December migrations, 48 active crons, Edge phone-live-bridge v44 ACTIVE)'
        ]
    },
    {
        version: 'v2.55.0',
        date: '27-Dic-2026',
        titleEs: 'TEG-KoreNative v1.6.15→v1.6.37 (23 Commits: SoundHound II Audit, Turbo Agilidad WSOLA RAM Cache, Dual-Ear Voz Suave, 15k SSD Vault & Clips 1.00x), Kore Teléfono Edge v43→v44 LIVE (Detección Amenazas Armas & Auditoría Forense), Guardia Festivos Grubhub/DoorDash (b3df22d4), Gorrito Navideño Perpetuo Web & Letrero Pylon Azusa 12×6 ft (182.5h)',
        titleEn: 'TEG-KoreNative v1.6.15→v1.6.37 (23 Commits: SoundHound II Audit, Turbo Agility WSOLA RAM Cache, Soft-Voice Dual-Ear, 15k SSD Vault & Calm 1.00x Clips), Kore Phone Edge v43→v44 LIVE (Weapon Threat Detection & Forensic Audit), Grubhub/DoorDash Holiday Guard (b3df22d4), Perpetual Web Santa Hat & Azusa 12×6 ft Pylon Sign (182.5h)',
        highlightsEs: [
            'TEG-KoreNative v1.6.15→v1.6.37 (23 commits 18fbae10..800e26f5): cart guards, detector adaptativo barge-in en sombra, bóveda SSD 15k, política agua/hielo, humanización conversacional 24.1–24.5, turbo agilidad 650/950ms con caché estático de prompt + WSOLA RAM cache + 2-part TTS stitch, oído contextual de menú completo (#994/#1001), clips calmados 1.00x "Tómese su tiempo", frase cortés para acercarse a pantalla (#1082..#1175) y fixes estructurales de auditoría competitiva SoundHound AI vs. Kore II (800e26f5: modificadores por cláusula, Type.INTEGER, Nachos snapshot, reverse partial split y menú dinámico)',
            'Kore Contestadora Telefónica Edge v43→v44 ACTIVE (d0096aa8, 2969bd2a, 46deeed2): auditoría forense v43 (manejo AMBIGUOUS, eliminación de falsos bloqueos de instalaciones/condimentos, deduplicación 45m, endurecimiento de rescate y cron SLA) y despliegue v44 ACTIVE con detección de amenazas con armas, escalamiento post-recado y nota obligatoria para descartar alertas críticas',
            'Guardia Multi-Plataforma de Festivos Grubhub/DoorDash (b3df22d4), Gorrito Navideño Perpetuo de Diciembre en Web/Espejo (e3d54af, 18c1bcd, b4e6fd77, 67b81aeb) & Letrero Pylon Azusa 12×6 ft: sincronización diaria + horaria de festivos y vísperas para Grubhub y DoorDash, gorrito navideño automático en logo/botones rojos CTA/23 tarjetas de menú y diseño maestro vectorial 1:12 Fiesta Platters para imprenta (resguardado localmente)',
            'Consolidado Diciembre 2026 & Salud de Plataforma: Diciembre 2026 actualizado a 182.5h auditadas en 24 días activos (231/231 tablas públicas con RLS activo, 37 migraciones en Diciembre, 50 crons sin colisiones, Edge phone-live-bridge v44 ACTIVE)'
        ],
        highlightsEn: [
            'TEG-KoreNative v1.6.15→v1.6.37 (23 commits 18fbae10..800e26f5): cart guards, adaptive shadow barge-in detector, 15k SSD vault, water/ice policy, conversational humanization 24.1–24.5, 650/950ms turbo agility with static prompt cache + WSOLA RAM cache + 2-part TTS stitch, full-menu contextual ear (#994/#1001), calm 1.00x "Tómese su tiempo" patience clips, polite pull-closer-to-screen prompt (#1082..#1175) & SoundHound AI vs. Kore II structural audit fixes (800e26f5: clause-scoped multi-item mods, Type.INTEGER schema, Nachos snapshot, reverse partial split & dynamic menu)',
            'Kore AI Phone Agent Edge v43→v44 ACTIVE (d0096aa8, 2969bd2a, 46deeed2): shipped v43 forensic audit fixes (AMBIGUOUS handling, removed false facility/condiment blocks, 45m dedup, rescue hardening, SLA cron) & deployed v44 ACTIVE adding weapon threat detection, post-callback escalation & mandatory note to dismiss critical alerts',
            'Multi-Platform Grubhub/DoorDash Holiday Guard (b3df22d4), Perpetual December Plush Santa Hat on Web/Mirror (e3d54af, 18c1bcd, b4e6fd77, 67b81aeb) & Azusa 12×6 ft Pylon Sign: daily + hourly eve/holiday guard for Grubhub & DoorDash, automatic December Santa hat on logo/red CTAs/23 menu cards & print-ready 1:12 Fiesta Platters vector master artwork (kept local)',
            'December 2026 Ledger & Platform Health: updated December 2026 to 182.5 audited hours across 24 active days (231/231 public RLS tables, 37 December migrations, 50 collision-free crons, Edge phone-live-bridge v44 ACTIVE)'
        ]
    },
    {
        version: 'v2.54.0',
        date: '23-Dic-2026',
        titleEs: 'Motor Nativo Windows TEG-KoreNative v1.1→v1.6.14 (WASAPI/Dual-Ear/4,387 Audios/SSD Cache/Agotado DB/Alerta DT Delivery), Modelo Intelligence v3.2 + Sunday Anchor Crons #49/#50, Ventas Gavilan Heritage 1992, Orden Diaria Split Cockpit Dark Mode, Champurrado Timers 1/2/3 Bolsas, Teléfono Edge v42 LIVE & Homologación 7 Festivos en 3 Repos (164.9h)',
        titleEn: 'Native Windows TEG-KoreNative v1.1→v1.6.14 Engine (WASAPI/Dual-Ear/4,387 Audios/SSD Cache/DB Out-of-Stock/Delivery Tablet DT Alert), Intelligence v3.2 + Real Sunday Anchor Crons #49/#50, Sales Gavilan Heritage 1992, Daily Order Split Cockpit Dark Mode, Champurrado Editable 1/2/3-Bag Timers, Phone Edge v42 LIVE & 3-Repo 7-Holiday Hours Homologation (164.9h)',
        highlightsEs: [
            'Nuevo Motor Nativo Windows TEG-KoreNative v1.1→v1.6.14 (60+ commits 1f2baad1..838e65b4 + migración 20261219025922 dt_kore_out_of_stock): servicio nativo C# WASAPI/WdlResampler + 7 módulos acíclicos (a50c68b8), calibración sobre 4,387 audios HME + Toast POS, Dual-Ear ASR anti-alucinación, velocidad vocal WSOLA 1.16x, multi-sub-órdenes deterministas, 77+ reglas aprendidas + 19 políticas, botón Agotado persistente, Audio Vault WAV-only (0 Gemini), simulador web conectado al motor real, alerta animada Drive-Thru en tableta Blindaje Delivery (e86152c4) y caché SSD local menu-disk-cache.ts (v1.6.14)',
            'Modelo Intelligence v3.2 + Sunday Anchor Real & Crons #49/#50 (36c79fac + Sunday Anchor): índice estacional YoY, holiday lift, deduplicación de eventos y actualización desde 2026-12-21, nuevos crons diarios /api/cron/refresh-projections?batch=1|2&batches=2 con Sunday Anchor real (refresco domingo en la mañana, horizonte 15 días, maxDuration=180, reuseQueryCache=true y rechazo de filas $0 corruptas)',
            'Rediseño Ventas Gavilan Heritage 1992 (afbc4765..640ae7ee), Orden Diaria Split Cockpit Dark Mode (ee98bbeb) & Champurrado Timers 1/2/3 Bolsas + Anti-Merma Nocturno (e216dca4..1c4cf683 + 3 migraciones 20261222023712/031610/031651): barra móvil compacta con iOS bottom sheet en /ventas, Split Cockpit + Mobile Cooler Dark Mode en /inventory/orders, tiempos editables por lote y mediana estacional DOW en Champurrado, más Fiesta Platters calibrados (58cd76ee) y fix banner Push en Planificador (a94c5c06)',
            'Kore Contestadora Telefónica Edge v39→v42 LIVE (e017a911, 86e61771, ece0bf23), Homologación 7 Festivos en 3 Repositorios (106869fa, 65b1943, 8f9a409 + gavilan-app v2.1.3) & Consolidado Diciembre 2026: guardias delivery self-service y anti-confusión en tableta, sincronización 1:1 de horarios regulares y 7 festivos en web/app/sistema, y Diciembre 2026 consolidado en 164.9h en 21 días activos (231/231 RLS, 37 migraciones Dic, 50 crons, Edge v42)'
        ],
        highlightsEn: [
            'New Native Windows Engine TEG-KoreNative v1.1→v1.6.14 (60+ commits 1f2baad1..838e65b4 + migration 20261219025922 dt_kore_out_of_stock): C# WASAPI/WdlResampler native service + 7 acyclic modules (a50c68b8), calibrated on 4,387 HME audios + Toast POS, Dual-Ear anti-hallucination ASR, pitch-preserving WSOLA 1.16x voice, deterministic multi-sub-orders, 77+ learned rules & 19 owner policies, persistent Out-of-Stock toggle, WAV-only Audio Vault (0 Gemini cost), real-engine web simulator, animated Drive-Thru arrival alert on Delivery Armor tablet (e86152c4) & local SSD menu-disk-cache.ts (v1.6.14)',
            'Intelligence v3.2 Forecasting + Real Sunday Anchor & Crons #49/#50 (36c79fac + Sunday Anchor): seasonal YoY index, holiday lift, event dedup & rollout from 2026-12-21, new daily /api/cron/refresh-projections?batch=1|2&batches=2 crons aligned to real Sunday morning anchor (15-day horizon, maxDuration=180, reuseQueryCache=true & corrupt $0 guard)',
            'Sales Gavilan Heritage 1992 Redesign (afbc4765..640ae7ee), Daily Order Split Cockpit Dark Mode (ee98bbeb) & Champurrado Editable 1/2/3-Bag Timers + Overnight Anti-Waste (e216dca4..1c4cf683 + 3 migrations 20261222023712/031610/031651): single-row mobile filter bar with iOS bottom sheet in /ventas, Split Cockpit + Mobile Cooler Dark Mode in /inventory/orders, editable per-batch timers & seasonal DOW median in Champurrado, plus calibrated Fiesta Platters (58cd76ee) & Planner push banner fix (a94c5c06)',
            'Kore AI Phone Agent Edge v39→v42 LIVE (e017a911, 86e61771, ece0bf23), 3-Repo 7-Holiday Hours Homologation (106869fa, 65b1943, 8f9a409 + gavilan-app v2.1.3) & December 2026 Ledger: delivery self-service & anti-confusion tablet guardrails, 1:1 regular & 7-holiday sync across web/app/SM TEG, and December 2026 updated to 164.9h across 21 active days (231/231 RLS, 37 Dec migrations, 50 crons, Edge v42)'
        ]
    },
    {
        version: 'v2.53.0',
        date: '17-Dic-2026',
        titleEs: 'Actividades & Procedimientos Escalado a las 15 Sucursales (ALL + Tabletas 24/7 + Horarios por Cierre + 2 Migraciones), Kore Teléfono Edge v38 LIVE (Auditoría 550 Llamadas + Modal "Ver llamada" + Panel Nativo PC), Kore Drive-Thru 40k Tickets/Orden 489/Anti-Jugos y Basecamp Replicar Tarea Inteligente (115.6h)',
        titleEn: 'Activities & Procedures 15-Store Chain-Wide Scale (ALL + 24/7 Tablets + Closing Anchors + 2 Migrations), Kore AI Phone Edge v38 LIVE (550-Call Audit + "Ver llamada" Modal + Native PC Panel), Kore Drive-Thru 40k Tickets/Order 489/Anti-Juice & Basecamp Smart Replicar Tarea (115.6h)',
        highlightsEs: [
            'Actividades & Procedimientos Escalado a las 15 Sucursales ALL (de09a008 & 0c67b33e — 23 archivos + migraciones 20261217221216 y 20261217230606 + anclas de cierre): graduación del piloto Slauson a toda la cadena, anclaje de 9 tareas nocturnas al cierre real de cada sucursal y Temperaturas PM fija, blindaje 24/7 de tabletas (REPLICA IDENTITY FULL), RPC get_station_assignments_revisions_bundle para ci_small y envío de puestos/actividades por correo solo en tiendas configuradas',
            'Kore Contestadora Telefónica Edge v38 LIVE, Modal "Ver llamada" & Panel Nativo de Recados PC (96c5f5bf & 2b6c0448 — 16 archivos): nuevo modal PhoneCallTranscriptModal.tsx con SurpriseLoader y entrecalles Los Ángeles desde recados y notas Blindaje Delivery en PC, reorganización nativa SM TEG de PhoneCallbackAlertBanner.tsx, endurecimiento basado en auditoría de 550 llamadas reales (regla oficial de frijoles molidos con manteca vs. enteros con aceite vegetal) y despliegue en vivo de phone-live-bridge v38 ACTIVE',
            'Kore Drive-Thru 40k Tickets Toast, Fluidez 1 Paso, Candado Idioma Orden 489 & Anti-Jugos (2dd4e34e, 9b161cd7 & 5f34c93c): patrones reales de customización de 40,000 tickets históricos Toast, cierre fluido en 1 paso y readback natural en español; oídos bilingües neutros Turno 1 con candado estricto + cambios ilimitados a petición y gate de voz suave 0.0040; prohibición de jugos inexistentes con guardia ASR "Es todo" ↔ "Tres jugos" y fix de solapamiento de micrófono en nudge de 15s',
            'Basecamp Replicar Tarea Inteligente (05a8a505 — lib/basecamp-task-title.ts & ToolTodos.tsx) & Consolidado Diciembre 2026: auto-detección de tienda del manager (sin prefijo LA en Broadway/Central), selector de sucursal o texto libre para supervisores/admin, y Diciembre 2026 actualizado a 115.6h en 16 días activos (228/228 RLS, 33 migraciones Dic, 48 crons, Edge v38)'
        ],
        highlightsEn: [
            'Activities & Procedures 15-Store Chain-Wide Scale ALL (de09a008 & 0c67b33e — 23 files + migrations 20261217221216 & 20261217230606 + closing anchors): graduated Slauson pilot to all 15 branches, anchored 9 overnight tasks to each store closing hour + fixed PM temp check, 24/7 tablet hardening (REPLICA IDENTITY FULL), ci_small-safe get_station_assignments_revisions_bundle RPC & smart schedule email filter for configured stores only',
            'Kore AI Phone Agent Edge v38 LIVE, "Ver llamada" Transcript Modal & Native PC Callback Panel (96c5f5bf & 2b6c0448 — 16 files): added PhoneCallTranscriptModal.tsx with SurpriseLoader & LA cross-streets on Store PC callback/Delivery note alerts, reorganized PhoneCallbackAlertBanner.tsx into native SM TEG UI, hardened phone-live-bridge from a 550-call audit (verified refried beans lard vs. whole beans vegetable oil truth) & deployed phone-live-bridge v38 ACTIVE',
            'Kore Drive-Thru 40k Historical Toast Tickets, 1-Step Fluid Close, Order 489 Language Lock & Anti-Juice Shield (2dd4e34e, 9b161cd7 & 5f34c93c): mined real customization patterns from 40,000 Toast tickets, tuned HME listening with 1-step close & natural Spanish readback; shipped neutral Turn-1 bilingual ears, strict language lock with unlimited user-requested switches & 0.0040 soft-voice gate; forbade non-existent juices with "Es todo" ↔ "Tres jugos" ASR guard & fixed 15s idle nudge mic overlap',
            'Basecamp Smart Store Replicar Tarea (05a8a505 — lib/basecamp-task-title.ts & ToolTodos.tsx) & December 2026 Ledger: auto-rewrites duplicated task title to logged-in manager branch (stripping LA prefix on Broadway/Central), adds store picker/custom title for supervisors & admins, and updates December 2026 to 115.6h across 16 active days (228/228 RLS, 33 Dec migrations, 48 crons, Edge v38)'
        ]
    },
    {
        version: 'v2.52.0',
        date: '17-Dic-2026',
        titleEs: 'Kore Drive-Thru Caja Relevadores HME en Vivo #6 LA Central + Blindaje Forense 36 Archivos (84e22ed2) & Calibración 4600Hz/DoorDash (e3d4f8de), Control Remoto Acceso Auto-Revocable Managers + Cron #47 (739e872e), Cron #48 Diario Carne Asada Supervisores (10698dee) y Actividades Brand Tacos Gavilan (112.7h)',
        titleEn: 'Live Kore Drive-Thru HME Relay Box Commissioning at #6 LA Central + 36-File Forensic Hardening (84e22ed2) & 4600Hz/DoorDash Calibration (e3d4f8de), Remote Control Auto-Revoking Manager Access + Cron #47 (739e872e), Daily Carne Asada Supervisors Cron #48 (10698dee) & Tacos Gavilan Brand Activities Board (112.7h)',
        highlightsEs: [
            'Kore Drive-Thru Puesta en Marcha Física Caja Conmutadora HME #6 LA Central, Blindaje Forense 36 Archivos (84e22ed2) & Calibración en Vivo (e3d4f8de): armado, pruebas 12V/USB, re-instalación limpia en pared/J6 con manual fotográfico de 9 láminas HD y corrección física de canales L/R en Torre 1; endurecimiento integral de DSP, motor POS, tableta cajera 24/7, manual HME y 14 APIs para Supabase ci_small; guardia fonética DoorDash vs. tortas, filtro vocal 4600 Hz, saludo con reloj oficial de California, sobres de sal y escudo anti-tercer idioma falso',
            'Control Remoto PCs Acceso Temporal Auto-Revocable para Managers, Cron #47 de Seguimiento & Pausa del Centinela Mini PC (739e872e — 17 archivos): nueva vista guiada ManagerPcInstallView.tsx y endpoints /api/remote-control/manager-access con revocación automática al quedar enlazada la PC de sucursal, Cron #47 (/api/cron/remote-pc-install-followup cada 2 días), 3 capturas reales integradas y pausa controlada del centinela térmico Mini PC durante reinstalación',
            'Food Cost Nuevo Cron #48 Diario de Carne Asada para Supervisores (10698dee — Lun–Sáb 9:28 AM PT) & Auditoría Exacta de Recuperación Financiera: nuevo motor lib/inventory/daily-asada-supervisors-email.ts y endpoint /api/cron/daily-asada-supervisors-digest enviando el consumo del día anterior en bolsas de 10 lb a supervisores (omitiendo domingo), respaldado por reporte ejecutivo exacto de bolsas y dólares recuperados en las 15 sucursales',
            'Actividades Tablero de Posiciones Paleta BRAND Tacos Gavilan (a13aa99f) & Consolidado Diciembre 2026: renovación de AsignacionDiariaTab.tsx con la identidad oficial Tacos Gavilan y actualización de Diciembre 2026 a 112.7h auditadas en 16 días activos (228/228 RLS, 31 migraciones Dic, 48 crons sin colisiones, Edge phone-live-bridge v37)'
        ],
        highlightsEn: [
            'Kore Drive-Thru Live HME Relay Switcher Box Launch at #6 LA Central, 36-File Forensic Hardening (84e22ed2) & Post-Launch Calibration (e3d4f8de): assembled, bench-tested (12V/USB) & wall-mounted clean J6/Wago switcher with 9-plate photo-real manual and corrected Lane 1 L/R channels under live car traffic; hardened DSP, POS engine, 24/7 cashier board, HME manual & 14 APIs for Supabase ci_small; added DoorDash vs. tortas phonetic guard, 4600 Hz vocal DSP, California clock greeting, salt packets & anti-false 3rd-language shield',
            'Remote Control PCs Auto-Revoking Manager Install Access, Follow-Up Cron #47 & Mini PC Sentinel Pause (739e872e — 17 files): shipped guided ManagerPcInstallView.tsx and /api/remote-control/manager-access auto-revoking branch access once enrolled, new Cron #47 (/api/cron/remote-pc-install-followup every 2 days), 3 real guide screenshots & clean thermal sentinel pause during Central relocation',
            'Food Cost New Mon–Sat 9:28 AM Daily Carne Asada Supervisors Cron #48 (10698dee) & Exact Financial Recovery Executive Audit: built lib/inventory/daily-asada-supervisors-email.ts and /api/cron/daily-asada-supervisors-digest emailing previous-day 10 lb bag performance to supervisors (skipping Sundays), paired with exact 15-store historical loss & dollar-recovery executive reporting',
            'Activities Positions Board Official Tacos Gavilan BRAND Palette (a13aa99f) & December 2026 Ledger: restyled AsignacionDiariaTab.tsx to official brand colors and updated December 2026 to 112.7 audited hours across 16 active days (228/228 RLS, 31 Dec migrations, 48 collision-free crons, Edge phone-live-bridge v37)'
        ]
    },
    {
        version: 'v2.51.0',
        date: '14-Dic-2026',
        titleEs: 'Kore Drive-Thru en Vivo #6 LA Central (Tablero Fullscreen Cajera Realtime + 8.5x AGC Vocal + Anti-Katakana + Control Silenciar Kore + COM3 24/7 — 9 Commits) y Rediseño Descansos Brand Tacos Gavilan Pantalla Completa + Radar de Rush (95.4h)',
        titleEn: 'Live On-Site Kore Drive-Thru at #6 LA Central (Realtime Fullscreen Cashier Capture Board + 8.5x Adaptive Vocal AGC + Anti-Katakana + Silence Kore + 24/7 COM3 — 9 Commits) & Breaks Module Tacos Gavilan Brand Fullscreen + Live Rush Radar Redesign (95.4h)',
        highlightsEs: [
            'Kore Drive-Thru Calibración en Vivo en #6 LA Central (9 commits f1f44e20..129da2fb): nuevo Tablero Fullscreen de Captura de Cajera (KoreCashierFullscreenBoard.tsx + kore-live-broadcast.ts) en espejo silencioso puro vía Supabase Realtime con heartbeat y botón remoto Silenciar Kore; AGC vocal adaptativo 8.5x para conductores con voz baja, blindaje anti-katakana/cambio de idioma y total de orden a solicitud',
            'Kore Drive-Thru Hardware HME & Robustez Operativa: reconexión automática Web Serial COM3 con watchdog 24/7, override independiente de salida (?out=left|right|both), layout de ticket en vivo arriba con noise gate apagado por defecto, order tools en modo BLOCKING con memoria multi-turno, modificadores oficiales Toast (Tortilla No Grasa, 1 Tortilla), eliminación del tope de 50 piezas y blindaje anti-alucinación en sesiones largas',
            'Módulo Descansos Rediseño Brand Oficial Tacos Gavilan Opción B Pantalla Completa + Radar de Rush (lib/descansos-rush-ui.ts, app/descansos/page.tsx, ClientLayout.tsx): zoom dinámico AM/PM/24h con cambio automático a las 5:00 PM, curva horaria de presión de ventas y detección de Zona Rush, Radar de Rush en vivo, cobertura y cumplimiento 5ª hora CA, agrupación Líderes/Cajeros/Cocina, letras grandes 100% ancho y fix de z-index del tooltip de hora real ponchada en Toast',
            'Operación Nocturna & Consolidado Diciembre 2026: auditoría Gift Cards en ToastWeb, gestión de evidencias de seguro, revisión de 18 usuarios registrados en App Android V2, y Diciembre 2026 actualizado a 95.4h (13 días activos, 14-Dic en 13.9h, 228/228 RLS, 31 migraciones Dic, 46 crons, Edge v37)'
        ],
        highlightsEn: [
            'Live On-Site Kore Drive-Thru Calibration at #6 LA Central (9 commits f1f44e20..129da2fb): new Realtime Fullscreen Cashier Capture Board (KoreCashierFullscreenBoard.tsx + kore-live-broadcast.ts) locked to pure silent mirror with host presence heartbeat and remote Silence Kore control; 8.5x adaptive vocal AGC for soft-spoken drivers, anti-katakana language hijack protection & order total on request',
            'Kore Drive-Thru HME Hardware & Resilience: 24/7 Web Serial COM3 auto-connect watchdog, independent playback channel override (?out=left|right|both), live-ticket top kiosk layout with default noise gate OFF, BLOCKING order tools with multi-turn tier memory, official Toast prep modifiers (Tortilla No Grasa, 1 Tortilla), removed 50-piece cap & long-session anti-hallucination guards',
            'Breaks Module Official Tacos Gavilan Brand Fullscreen & Live Rush Radar Redesign (lib/descansos-rush-ui.ts, app/descansos/page.tsx, ClientLayout.tsx): dynamic AM/PM/24h shift zoom with 5:00 PM auto-switch, hourly sales pressure & Rush Zone detection, Live Rush Radar, Rush coverage & 5th-hour CA compliance, Leaders/Cashiers/Kitchen grouping, large 100%-width typography & fixed Toast real-punch audit tooltip z-index',
            'Evening Ops & December 2026 Ledger: live ToastWeb Gift Cards audit, insurance claim documentation, 18 registered Android V2 users verification, and December 2026 updated to 95.4h (13 active days, Dec 14 at 13.9h, 228/228 RLS, 31 Dec migrations, 46 crons, Edge v37)'
        ]
    },
    {
        version: 'v2.50.0',
        date: '14-Dic-2026',
        titleEs: 'Champurrado Maestro Live (Bolsas Enteras 1|2|3 + FIFO 6h + T3 + Webhook 4 Canales), Kore Drive-Thru DSP 110–3800Hz/AGC/COM3 + Paridad Phone Live Bridge v37, Centinela Térmico Predictivo Mini PC Cron #46 y Dispositivos Adopción PWA/Web Push + robots.ts (87.7h)',
        titleEn: 'Champurrado Maestro Live (Whole-Bag 1|2|3 + 6h FIFO + T3 + 4-Channel Webhook), Kore Drive-Thru 110–3800Hz Vocal DSP/AGC/COM3 + Phone Live Bridge v37 Parity, Predictive Mini PC Thermal Sentinel Cron #46 & Connected Devices PWA/Web Push Adoption + robots.ts (87.7h)',
        highlightsEs: [
            'Champurrado Maestro Live en Cocina Trasera, Tableta 1, Webhook 4 Canales & Orden Diaria Multi-Pack (9 archivos + 3 migraciones 20261214211150, 20261214214307, 20261214221836 + tabla #228 champurrado_live_state): control 100% visual sin decimales en bolsas enteras (1|2|3, proporción 1:1), vida útil estricta FIFO 6h con aviso anticipado y descarte, elasticidad climática real de 90 días, rush intradía sin freno de $500, sincronía 1:1 con Cronómetro T3, badge vivo "Champurrado hirviendo" en Tableta 1, deducción POS en vivo 4 canales y escalado 192oz/288oz en Orden Diaria',
            'Kore Drive-Thru Rondas 1–2 (DSP HME 110–3800 Hz, AGC Suave, COM3 Dual-Lane & Blindaje Anti-Fantasma — 8 archivos) & Paridad Phone Live Bridge v37 (87845589): filtro vocal Butterworth 110–3800 Hz + AGC exterior HME, BroadcastChannel para compartir COM3 entre carriles, scheduling NON_BLOCKING sin confirmaciones fantasma, bebidas calientes 16 oz directas, extras pagados, higiene de prompt usted/femenino y paridad de 45 reglas activas con v37',
            'Centinela Térmico Predictivo Mini PC Drive-Thru Cron #46 (commit fda7ed06 + LibreHardwareMonitor): telemetría térmica remota vía remote_fleet_commands en #6 LA Central y nuevo cron predictivo adaptativo /api/cron/monitor-minipc-health (lib/minipc-health-sentinel.ts), elevando la plataforma a 46 crons sin colisiones',
            'Dispositivos Tablero Vivo de Adopción PWA/Web Push, Filtro Anti-Bot + app/robots.ts, Rol Planificador & Bloqueo Admin 403 (12 archivos): adopción móvil PWA y Web Push por usuario/rol en /admin/dispositivos, filtro de crawlers/headless + robots.txt bloqueando /login y rutas internas, device_uid determinista en OTP móvil, acceso planificador en ventas/live-sync, guardia 403 en verifyAdminAuth y Diciembre 2026 consolidado en 87.7h (13 días, 31 migraciones, 228/228 RLS, 46 crons, Edge v37)'
        ],
        highlightsEn: [
            'Champurrado Maestro Live across Back-Kitchen, Front Tablet, 4-Channel Toast Webhook & Multi-Pack Daily Order (9 files + 3 migrations 20261214211150, 20261214214307, 20261214221836 + table #228 champurrado_live_state): 100% visual zero-decimal whole-bag control (1|2|3, 1:1 ratio), strict 6h FIFO shelf-life with early refresh & discard, 90-day weather elasticity, intraday rush without $500 floor, 1:1 T3 timer sync, live "Champurrado boiling" badge on Front Tablet, 4-channel live Toast POS deduction & 192oz/288oz multi-pack Daily Order scaling',
            'Kore Drive-Thru Rounds 1–2 (HME 110–3800 Hz Vocal DSP, Soft AGC, COM3 Dual-Lane & Anti-Phantom State Machine — 8 files) & Phone Live Bridge v37 Parity (87845589): Butterworth 110–3800 Hz vocal filter + soft outdoor AGC, BroadcastChannel COM3 dual-lane sharing, non-blocking anti-phantom dispatch locks, direct 16 oz hot drinks & paid add-ons, strict polite Spanish prompt hygiene & 45-rule parity with v37',
            'Predictive Mini PC Drive-Thru Thermal Sentinel Cron #46 (commit fda7ed06 + LibreHardwareMonitor): remote thermal monitoring via remote_fleet_commands at #6 LA Central and new adaptive predictive cron /api/cron/monitor-minipc-health (lib/minipc-health-sentinel.ts), scaling to 46 collision-free crons',
            'Connected Devices Live PWA/Web Push Adoption Dashboard, Anti-Bot Telemetry + app/robots.ts, Planificador Sales Access & Admin 403 Guard (12 files): per-user/role PWA & Web Push adoption view in /admin/dispositivos, crawler/headless telemetry filter + robots.txt blocking /login & internal routes, deterministic fallback device_uid in mobile OTP, planificador access in sales/live-sync, 403 guard in verifyAdminAuth, and December 2026 updated to 87.7h (13 days, 31 migrations, 228/228 RLS, 46 crons, Edge v37)'
        ]
    },
    {
        version: 'v2.49.0',
        date: '14-Dic-2026',
        titleEs: 'Kore Drive-Thru en Vivo #6 LA Central (Gemini 4 + HME Shadow-Ingest + Filtro 3 Capas + Mini PC Fanless ?kiosk=1), Contestadora Teléfono P0–P3 360 + Web Push a Managers (Edge v36), Basecamp Fix Webhooks/Push, Banner Push en Order Ready & Planificador y Food Cost Paridad 271W (83.9h)',
        titleEn: 'Live Kore Drive-Thru at #6 LA Central (Gemini 4 + HME Shadow-Ingest + 3-Layer Filter + Fanless Mini PC ?kiosk=1), AI Phone Agent P0–P3 360 + Manager Web Push (Edge v36), Basecamp Webhook/Push Fix, Order Ready & Planner Push Banner & Food Cost 271W Parity (83.9h)',
        highlightsEs: [
            'Kore Drive-Thru en Vivo en #6 LA Central + Upgrade Gemini 4 + Pipeline Pasivo HME Shadow-Ingest + Filtro 3 Capas (commits 30696e6d..58954d95 y 4103d37a): separación estéreo Dual-Lane J7/J16 en producción, receta oficial Tacos Gavilan, captura/transcripción pasiva HME con precios Toast POS en vivo, autodisparo vehicular J1 DSR, escudo anti-reglas sin curar, filtro de acompañantes en 3 capas, destilación HME y paridad 100% cross-module de Papelito 271W en Food Cost y Orden Diaria',
            'Control Remoto Windows 1-Click & Optimización Térmica Mini PC Fanless (commits d8a172b1, ec5a4f59, 8b470217 y c3c0e8df): instalador fijado a tacosgavilan.vercel.app tolerante a espacios/Modern Standby/SIDs en español, eliminación del shader 60fps en SupportChatWidget y modo ?kiosk=1 + prefers-reduced-motion eliminando calor de GPU en Mini PCs sin ventilador',
            'Kore Contestadora Telefónica P0–P3 360 + Web Push a Managers + Edge Function v36 (commit f95c1bab + 15 archivos + migraciones 20261214084000 y 20261214164008): rescate de alertas fantasma, bypass de emergencias, saludo rápido ~6s, códigos 8-char, SLA KPIs RPC, alertas Web Push a gerentes por recados telefónicos y notas Blindaje Delivery, y despliegue live phone-live-bridge v36 ACTIVE',
            'Basecamp Fix Webhooks/Comentarios Web Push (5 archivos) & Banner Activación App/Push en /order-ready-board y /planificador (OrderReadyPushPromptBanner.tsx): limpieza de tipos elegibles Basecamp 3 (adiós HTTP 400), fan-out Push completo a creador/asignados/comentaristas, guía visual iPhone/Android PWA con protección de /sw-push.js en tablet-cache-cleaner, y Diciembre 2026 consolidado en 83.9h (13 días, 28 migraciones, 227/227 RLS, 44 crons)'
        ],
        highlightsEn: [
            'Live Kore Drive-Thru Pilot at #6 LA Central + Gemini 4 Upgrade + Passive HME Shadow-Ingest + 3-Layer Filter (commits 30696e6d..58954d95 & 4103d37a): production Dual-Lane J7/J16 stereo split, official Tacos Gavilan kitchen recipes, passive HME audio pipeline with live Toast POS pricing, J1 DSR vehicle auto-trigger, shield against uncurated rules, 3-layer companion filter, HME distillation & 100% cross-module 271W Papelito parity in Food Cost & Daily Order',
            'Remote Control Windows 1-Click Installer & Fanless Mini PC Thermal Tuning (commits d8a172b1, ec5a4f59, 8b470217 & c3c0e8df): locked origin to tacosgavilan.vercel.app hardened for username spaces/Modern Standby/Spanish SIDs, removed 60fps blur shader in SupportChatWidget, and added chromeless ?kiosk=1 + prefers-reduced-motion eliminating idle GPU heat on fanless Mini PCs',
            'Kore AI Phone Agent P0–P3 360 + Manager Web Push + Edge Function v36 (commit f95c1bab + 15 files + migrations 20261214084000 & 20261214164008): phantom-alert rescue, emergency bypass, ~6s greeting, 8-char codes, SLA KPIs RPC, real-time Manager Web Push on phone callbacks & Delivery Armor phone notes, and live phone-live-bridge v36 ACTIVE sync',
            'Basecamp Webhook/Comment Web Push Fix (5 files) & Staff PWA/Push Activation Banner on /order-ready-board & /planificador (OrderReadyPushPromptBanner.tsx): fixed Basecamp 3 eligible webhook types (eliminating HTTP 400), full creator/assignee/commenter Push fan-out, non-technical iPhone/Android PWA guide preserving /sw-push.js in tablet-cache-cleaner, and December 2026 updated to 83.9h (13 days, 28 migrations, 227/227 RLS, 44 crons)'
        ]
    },
    {
        version: 'v2.48.0',
        date: '10-Dic-2026',
        titleEs: 'Basecamp Alertas SMS Twilio Toll-Free + Web Push Móvil/PC (VAPID/PWA), Inspecciones Pregunta de Prioridades Operativas (Comentario Obligatorio Sin Foto) & Tableta Trasera / Bodega Diseño Claro + Orden Físico T1 Olla / T2 Molidos (69.5h)',
        titleEn: 'Basecamp Twilio Toll-Free SMS Alerts + Mobile/Desktop Web Push (VAPID/PWA), Supervisor Inspections Operational Priorities Question (Required Comment, No Photo) & Back-Kitchen Bodega Native Light Redesign + Physical T1 Whole / T2 Refried Timer Swap (69.5h)',
        highlightsEs: [
            'Basecamp Alertas SMS Twilio Toll-Free & Web Push Móvil/PC (commits 91bdb81b y fd81e7f5 — 31 archivos + migraciones 20261210202157 y 20261210210340): notificaciones instantáneas de casos, pedidos y message board vía SMS Twilio Toll-Free conectado a la Campana Global con cumplimiento CTIA (/sms-alerts) y notificaciones Push nativas en celular PWA y PC (public/sw-push.js, VAPID, /api/push/subscribe y auto-watcher Twilio)',
            'Inspecciones de Supervisor Pregunta de Prioridades Operativas (commit b838212f — 9 archivos + migración 20261210193318): nueva pregunta dedicada a Food Cost, porciones y cumplimiento de descansos/comidas con validación de comentario escrito obligatorio sin exigir fotografía en plantillas e inspecciones',
            'Tableta Trasera / Bodega Diseño Claro Nativo SM TEG & Orden Físico de Cronómetros (5 archivos — bodega/page.tsx, BeanCookingTimerTFS4.tsx, lib/bean-timer.ts, /api/preparador/bean-timer y KitchenTimersSettingsModal.tsx): migración completa de modo oscuro a tema claro homologado con la tableta frontal, intercambio físico de frijoles (T1 = Frijoles de la Olla, T2 = Frijoles Molidos, T3 = Champurrado) y filtrado de sesiones activas por product_key',
            'Infraestructura & Reporte Diciembre 2026: 227/227 tablas públicas con RLS activo (100%), 26 migraciones aplicadas en Diciembre, 44 crons sin colisiones, auditoría Action1 en PC de #1 Rialto, PDF operativo para Supervisores (Food Cost 25% y Labor) y 69.5 horas auditadas en 10 días activos'
        ],
        highlightsEn: [
            'Basecamp Twilio Toll-Free SMS Alerts & Mobile/Desktop Web Push (commits 91bdb81b & fd81e7f5 — 31 files + migrations 20261210202157 & 20261210210340): real-time Basecamp alerts for cases, orders & message board via Twilio Toll-Free SMS bridged to the Global Bell with CTIA compliance (/sms-alerts) plus native PWA Mobile & Desktop Web Push (public/sw-push.js, VAPID, /api/push/subscribe & Twilio auto-watcher)',
            'Supervisor Inspections Operational Priorities Question (commit b838212f — 9 files + migration 20261210193318): dedicated Food Cost, portioning & breaks/lunches question enforcing mandatory written comments without requiring a photo across templates & live inspections',
            'Back-Kitchen / Bodega Tablet Native Light Redesign & Physical Timer Swap (5 files — bodega/page.tsx, BeanCookingTimerTFS4.tsx, lib/bean-timer.ts, /api/preparador/bean-timer & KitchenTimersSettingsModal.tsx): replaced dark UI with native SM TEG light design matching the front tablet, swapped physical bean slots (T1 = Whole Beans, T2 = Refried Beans, T3 = Champurrado), and keyed active DB lookups by product_key',
            'Infrastructure & December 2026 Report: 227/227 public tables with RLS enabled (100%), 26 December migrations live, 44 collision-free crons, Action1 PC forensics for #1 Rialto, Supervisors Operational PDF (25% Food Cost & Labor targets), and 69.5 audited hours across 10 active days'
        ]
    },
    {
        version: 'v2.47.0',
        date: '10-Dic-2026',
        titleEs: 'Kore Drive-Thru Manual Ilustrado + Simulador 3D Genie 4 & Audio Dual-Lane Stereo Split (J7/J16), Gavilán POS/KDS/Kiosk Banner Amarillo Modo OFFLINE + Auto-Bloqueo 5 min & Blindaje Delivery PIN Sin Popups (65.6h)',
        titleEn: 'Kore Drive-Thru Illustrated Manual + Genie 4 3D Room Simulator & Dual-Lane Stereo Split (J7/J16), Gavilan POS/KDS/Kiosk Toast-Style Yellow OFFLINE Banner + 5-Min Auto-Lock & Delivery Armor Popup-Free PIN Pad (65.6h)',
        highlightsEs: [
            'Kore Drive-Thru Manual Interactivo de Instalación Física + Simulador 3D Genie 4 (/drive-thru/manual-instalacion y /api/drive-thru/kore/genie-world): guía visual bilingüe paso a paso con selector 2 Carriles Los Ángeles (Central y Washington) J7+J16 vs. 1 Carril, 6 láminas isométricas HD, lupas vectoriales SVG y recorrido 3D WebRTC en vivo con models/genie-4 protegido con RBAC, límite 3 sesiones/min y auto-cancelación DELETE',
            'Kore Drive-Thru Audio Dual-Lane Stereo Split (kore-audio.ts y KoreDriveThruSimulator.tsx): separación digital -∞ dB (L = Carril 1 HME J7 / R = Carril 2 HME J16) sobre una sola Behringer UFO202-BK, pestañas aisladas ?lane=1 / ?lane=2 en sessionStorage, medidores L/R en vivo, detección automática de degradación mono y tono de prueba de poste',
            'Gavilán POS/KDS/Kiosk Banner Amarillo Modo OFFLINE Estilo Toast + Auto-Bloqueo 5 min (OfflineModeBanner.tsx, terminal/kds/kiosk y TimeClockModal.tsx): alerta amarilla persistente de alto contraste durante cortes de internet con conteo de registros pendientes en localStorage y Store Edge Hub LAN, y ampliación del auto-bloqueo del cajero de 3 min a 5 min exactos de inactividad real',
            'Blindaje Delivery Tablet Limpieza Visual & Cero Popups de Contraseña (empaque/page.tsx): tarjetas izquierdas limpias (orden + Check #, detalle completo en el panel derecho) y reemplazo de <form>/<input type="password"> por indicador visual de 4 puntos + teclado físico para impedir que Chrome/Safari pidan guardar el PIN RONOS; Diciembre 2026 actualizado a 65.6h (9 días, 23 migraciones, 223/223 RLS, 44 crons)'
        ],
        highlightsEn: [
            'Kore Drive-Thru Interactive Physical Installation Manual + Genie 4 3D Room Simulator (/drive-thru/manual-instalacion & /api/drive-thru/kore/genie-world): bilingual step-by-step illustrated guide with 2-Lane Los Angeles (Central & Washington) J7+J16 vs. 1-Lane switcher, 6 HD isometric sheets, SVG pin loupes, and RBAC-guarded live WebRTC models/genie-4 3D simulator with 3/min rate limit & DELETE billing cutoff',
            'Kore Drive-Thru Dual-Lane Stereo Split Audio (kore-audio.ts & KoreDriveThruSimulator.tsx): -∞ dB digital isolation (L = Lane 1 HME J7 / R = Lane 2 HME J16) on a single Behringer UFO202-BK, isolated ?lane=1 / ?lane=2 browser tabs in sessionStorage, live L/R meters, automatic mono-fallback alerts & lane test tone',
            'Gavilan POS/KDS/Kiosk Toast-Style Yellow OFFLINE Banner + 5-Min Idle Auto-Lock (OfflineModeBanner.tsx, terminal/kds/kiosk & TimeClockModal.tsx): high-contrast persistent yellow alert during internet outages showing pending sync counts across localStorage & Store Edge Hub LAN, plus cashier idle auto-lock extended from 3 min to 5 full minutes of real inactivity',
            'Delivery Armor Tablet Left-Queue Cleanup & Popup-Free PIN Pad (empaque/page.tsx): streamlined left-column cards (order + Check #, full item/drink summary on the right panel) and replaced <form>/<input type="password"> with a 4-dot visual indicator + keyboard capture so Chrome/Safari never prompt to save RONOS PINs; December 2026 updated to 65.6h (9 days, 23 migrations, 223/223 RLS, 44 crons)'
        ]
    },
    {
        version: 'v2.46.0',
        date: '09-Dic-2026',
        titleEs: 'Blindaje Delivery Cumplimiento vs. Plataformas + Bloqueo Sucursal + Resumen Rápido, Gavilán POS Edge Hub Local + Guardian v1.3.9, Kore Gemini 4 Live v29 (Edge v34) Paridad 100%, App Clientes Métricas + Google Play Vitals + Fix Android v2.1.2, Inspecciones Calificación Inmediata, Preparador Auto-Lock PIN & Asada 50.5% (63.9h)',
        titleEn: 'Delivery Armor Platform Compliance Reports + Store Lock + Quick Summary, Gavilan POS Local Edge Hub + Guardian v1.3.9, Kore Gemini 4 Live v29 (Edge v34) 100% Parity, Customer App Metrics + Google Play Vitals + Android v2.1.2 Fix, Instant-Grade Inspections, Preparador Auto-Lock PIN & 50.5% Asada Yield (63.9h)',
        highlightsEs: [
            'Blindaje Delivery Nivel Cadena (15 archivos + migración 20261209230538_add_delivery_armor_compliance_report_rpc): bloqueo automático de selector de sucursal a la tienda de sesión del manager, nuevo módulo de Reportes de Cumplimiento vs. Plataformas de Delivery en /admin/blindaje-delivery, resumen rápido de artículos y bebidas en letras pequeñas en la tableta de empaque e instalación activa en Lynwood',
            'Gavilán POS Edge Hub Local + Ecosystem Bridge + Android Guardian v1.3.9 (commits e2cd2484, f4b2aa2f + 16 archivos + 2 migraciones 20261208225827/20261208235322): servidor local de respaldo offline services/gavilan-edge-hub (Mini PC Linux / Bodega Windows), descuentos oficiales 12m sin PIN auditados, Pura Carne alto contraste, toggle ES/EN, Party Trays 1-3 carnes, sincronización con sync-sales y APK Guardian v1.3.9',
            'Kore Gemini 4 Live v29 / Edge Function v34 & Preparador Auto-Lock PIN (commits 9355e9d0, 9eca433d y 26c6f7c5): paridad 100% Drive-Thru y Teléfono, despedidas sin corte en Gemini 4 Live, Carne por Libra y Catering en tienda, alta telefónica Twilio en Lynwood; y bloqueo fullscreen automático en tabletas táctiles de Preparador con salida exclusiva mediante PIN real de gerente',
            'App Clientes Métricas Reales Aisladas Web vs. Nativa + Google Play Vitals + Fix Crash Android v2.1.2 (commits ba5a2553, 66511caf, e0ea0c61, b8e3e5e + 5 archivos): panel de analítica en vivo en /app con conector Google Play Vitals, aislamiento estricto de telemetría web vs. app nativa, corrección del cierre en Android Fabric WebView (vc9/v2.1.2) y foto de Olla de Café 96 oz publicada 15/15 en Toast/DoorDash',
            'Inspecciones Calificación Inmediata (commit be6baf18 + 7 archivos), Food Cost Asada 50.5% (commit 5ed16d67 + migración 20261207220649), OAuth gmail.send Planificador (commit 41961d35) & Descontinuación Tripa (cdecc720): eliminación del flujo de evidencia de regreso del manager regresando a calificación inmediata con avisos intactos, calibración oficial de Carne Asada al 50.5%, preservación de token Gmail en SSO, y Diciembre 2026 consolidado en 63.9h (9 días, 23 migraciones, 223/223 RLS, 44 crons)'
        ],
        highlightsEn: [
            'Chain-Grade Delivery Armor (15 files + migration 20261209230538_add_delivery_armor_compliance_report_rpc): session-locked store selection for branch managers, built-in Delivery Platform Compliance Reports inside /admin/blindaje-delivery, compact item & drink quick summary on the packing tablet, and live Lynwood tablet deployment',
            'Gavilan POS Local Edge Hub + Ecosystem Bridge + Android Guardian v1.3.9 (commits e2cd2484, f4b2aa2f + 16 files + 2 migrations 20261208225827/20261208235322): local offline resilience server services/gavilan-edge-hub (Linux Mini PC / Windows), audited no-PIN 12m discounts, high-contrast Pura Carne, ES/EN toggle, 1-3 meat Party Trays, sync-sales bridge & Guardian v1.3.9 APK',
            'Kore Gemini 4 Live v29 / Edge Function v34 & Preparador Auto-Lock PIN (commits 9355e9d0, 9eca433d & 26c6f7c5): 100% Drive-Thru/Phone parity, zero-cutoff goodbyes on Gemini 4 Live, Meat by the Pound & In-Store Catering, Lynwood Twilio onboarding; plus automatic tablet fullscreen lock on Preparador with real manager PIN exit gate',
            'Customer App Isolated Native vs. Web Metrics + Google Play Vitals + Android v2.1.2 Crash Fix (commits ba5a2553, 66511caf, e0ea0c61, b8e3e5e + 5 files): live /app analytics dashboard with Google Play Vitals connector, strict web vs. native telemetry isolation, Android Fabric WebView crash fix (vc9/v2.1.2), and 15/15 96oz Coffee Olla menu photo rollout',
            'Instant-Grade Supervisor Inspections (commit be6baf18 + 7 files), 50.5% Carne Asada Yield Calibration (commit 5ed16d67 + migration 20261207220649), Planner OAuth gmail.send Fix (41961d35) & Permanent Tripa Discontinuation (cdecc720): removed manager return-evidence gate restoring instant grading with notifications intact, 50.5% Asada yield, SSO Gmail token preservation, and December 2026 at 63.9h (9 days, 23 migrations, 223/223 RLS, 44 crons)'
        ]
    },
    {
        version: 'v2.45.1',
        date: '04-Dic-2026',
        titleEs: 'Tableta Preparador Blindaje Anti-Scroll en Insumos (285eb8a5), Despliegue en Vivo Kore Edge Function v29 (La Puente & resolved_by_ai), ToastWeb LA Central Kioskos -> Impresora Adhesiva P-174 & Auditoría Forense Blindaje Delivery 9,127 Órdenes (44.7h)',
        titleEn: 'Preparador Anti-Scroll Supplies Shield (285eb8a5), Live Kore Edge Function v29 Deploy (La Puente & resolved_by_ai), ToastWeb LA Central Kiosk Drinks -> P-174 Sticky Printer & 9,127-Order Delivery Armor Forensic Audit (44.7h)',
        highlightsEs: [
            'Tableta Preparador Anti-Selección en Insumos (commit 285eb8a5 — 4 archivos): blindaje táctil completo en lib/kitchen-touch.ts y PreparadorOrdersAndSupplies.tsx para impedir selecciones o pedidos accidentales al deslizar el dedo (scroll), moviendo el botón Enviar a Bodega a onClick nativo',
            'Despliegue en Vivo Supabase Edge Function phone-live-bridge v29 (ACTIVE, verify_jwt: false): activación en producción del arreglo para preservar el nombre completo "La Puente" sin recortar el prefijo y la métrica exacta resolved_by_ai ante abandonos durante toma de recados',
            'Configuración en Vivo ToastWeb para #6 LA Central (publicado y verificado): comparación integral de 907 artículos contra Lynwood y asignación aislada de Central Online Drinks para que las bebidas de los 6 grupos de Kiosko impriman en la impresora adhesiva Central P-174 sin afectar KDS 1, KDS 2 (Drive-Thru) ni otras sucursales',
            'Auditoría Forense en Vivo de Disputas Delivery (Uber Eats Manager, DoorDash Merchant y Grubhub cruzados contra 9,127 órdenes de Blindaje Delivery): comparativa Antes vs. Después, diagnóstico de las 12 sucursales sin Blindaje y plan de enseñanza por cajera, cerrando Diciembre 2026 en 44.7h (4 días, 19 migraciones, 223/223 tablas RLS, 44 crons)'
        ],
        highlightsEn: [
            'Preparador Supplies Anti-Scroll Touch Shield (commit 285eb8a5 — 4 files): hardened lib/kitchen-touch.ts & PreparadorOrdersAndSupplies.tsx so finger scrolling never triggers accidental supply taps/orders, moving Send to Warehouse to native onClick',
            'Live Supabase Edge Function phone-live-bridge v29 Deployment (ACTIVE, verify_jwt: false): activated production fix preserving "La Puente" intact and accurate resolved_by_ai tracking on mid-intake hangups',
            'Live ToastWeb Configuration for #6 LA Central (published & verified): audited 907 items against Lynwood and routed all 6 Kiosk drink groups via Central Online Drinks to sticky printer Central P-174 without impacting KDS 1, KDS 2 (Drive-Thru), or any other branch',
            'Live Delivery Disputes Forensic Audit (Uber Eats Manager, DoorDash Merchant & Grubhub cross-checked against 9,127 Delivery Armor orders): Before vs. After verdict, 12 non-armored stores breakdown & cashier coaching plan, closing December 2026 at 44.7h (4 days, 19 migrations, 223/223 RLS tables, 44 crons)'
        ]
    },
    {
        version: 'v2.45.0',
        date: '04-Dic-2026',
        titleEs: 'Gavilán POS/KDS/CFD/Kiosk/Z-Report + App Android 14 Guardian v1.3.5 + Blindaje Ollas 40m, Recalibración 5 Carnes Nuevos Cortes (14 Archivos), SurpriseLoader 60fps GPU (133 Archivos), Preparador Fullscreen Blindado, Fiesta Platters Toast Online + Nieve Dic, Planificador/Wage Auditor & Inspecciones/MilesIQ (42.9h)',
        titleEn: 'Gavilan POS/KDS/CFD/Kiosk/Z-Report + Android 14 Guardian v1.3.5 + 40m Bulk Ollas Guard, 5-Meat New Cuts Recalibration (14 Files), 60fps GPU SurpriseLoader (133 Files), Hardened Preparador Fullscreen, Fiesta Platters Toast Online + Dec Snow, Planner/Wage Auditor & Inspections/MilesIQ Fixes (42.9h)',
        highlightsEs: [
            'Ecosistema Gavilán POS / Terminal / KDS / CFD / Kiosk / Z-Report + App Nativa Android 14 Guardian v1.3.5 + Blindaje Ollas Bulk Prep (87 archivos + migración 20261204223624): pantalla de PIN y selector Caja/Checador, KDS estilo Toast con continuación automática en columnas (1/2 -> 2/2), separadores/bolsas y pantalla verde Listas recientes, CFD, Kiosk, Reporte Z, motor ESC/POS, alerta Ollas 40 min en Blindaje Delivery y /api/mobile/order/quote, RemoteDeviceBridge, paquete nativo android-pos-shell/ y Enciclopedia Toast',
            'Recalibración Integral de las 5 Carnes por Nuevos Cortes Dic 2026 (14 archivos + migración 20261205031500) & Correos Food Cost a 4 Videos Basecamp (commit b49c3bfd): actualización sincronizada de scoop-weights, meat-dish-equivalence, daily-order-consumption-engine, recetas, Training SOP y chat-tools, más reportes de lunes y alertas alineados a los 4 videos oficiales de Basecamp sin mención a báscula y CCs cero duplicados',
            'SurpriseLoader 60fps GPU 100% Transparente (commit b6699b20 — 133 archivos + regla obligatoria) & Tableta Preparador Fullscreen Blindado + Tipografía Cocina (6 archivos): rediseño 100% CSS GPU-composited sin fondos blancos en toda la plataforma; PWA display fullscreen, bloqueo de popup Translate de Chrome, protección anti-salida por roce Android y tipografía industrial legible a 2 metros',
            'Fiesta Platters Directo a Toast Online + Efecto Nieve Perpetua de Diciembre (commits 68a8cb3e, 89e79801, a20536f8 en SM TEG; edbf54a, 1ea624a, f1ff4ab en tacosgavilan-web; 0e2b115, 2ebb6f0 en gavilan-app): selector bilingüe de sucursal directo a Toast Online con wrapper de marca y seguridad WebView, y efecto invernal automático perpetuo cada diciembre',
            'Planificador Toast Sync & Wage Auditor SMTP (commits 7989b058 y 11c4716c) + Blindaje Inspecciones & MilesIQ (commits 8bd395c3 y 66b35be5): reparación de auth/paginación en sincronización de empleados de 15 tiendas, prevención de falsos positivos por correos compartidos con re-verificación SMTP (335 correos), blindaje de idempotency_key contra colisiones entre tiendas, protección de check-ins pasivos MilesIQ y Diciembre 2026 consolidado en 42.9h (4 días, 19 migraciones, 223/223 tablas RLS, 44 crons)'
        ],
        highlightsEn: [
            'Gavilan POS / Terminal / KDS / CFD / Kiosk / Z-Report Ecosystem + Native Android 14 Guardian v1.3.5 + 40m Bulk Ollas Guard (87 files + migration 20261204223624): PIN login & Register/TimeClock selector, Toast-style KDS with automatic multi-column continuation (1/2 -> 2/2), bags/dividers & green Recently Fulfilled view, CFD, Kiosk, Z-Report, ESC/POS builder, 40m Bulk Ollas alarm in Blindaje Delivery & /api/mobile/order/quote, RemoteDeviceBridge, native android-pos-shell/ project, and Toast Encyclopedia docs',
            '5-Meat New Cuts Full Recalibration Dec 2026 (14 files + migration 20261205031500) & 4-Basecamp-Video Food Cost Emails (commit b49c3bfd): synchronized updates across scoop-weights, meat-dish-equivalence, daily-order-consumption-engine, recipes, Training SOP & chat-tools, plus Monday digest & portion alerts aligned to the 4 Basecamp videos (zero scale wording, zero duplicate CCs)',
            '60fps GPU Transparent SurpriseLoader Rollout (commit b6699b20 — 133 files + permanent rule) & Hardened Preparador Fullscreen + Kitchen Typography (6 files): 100% GPU-composited transparent loader across all modules; PWA fullscreen display, Chrome Translate popup suppression, Android edge-swipe protection, and industrial 2-meter kitchen typography',
            'Fiesta Platters Direct to Toast Online + Perpetual December Snow Effect (commits 68a8cb3e, 89e79801, a20536f8 in SM TEG; edbf54a, 1ea624a, f1ff4ab in tacosgavilan-web; 0e2b115, 2ebb6f0 in gavilan-app): bilingual store picker routing Fiesta Platters directly to Toast Online with brand wrapper & WebView guards, plus automatic perpetual December snowfall',
            'Planner Toast Sync & Wage Auditor SMTP Hardening (commits 7989b058 & 11c4716c) + Inspections & MilesIQ Reliability (commits 8bd395c3 & 66b35be5): fixed 15-store Toast employee sync auth & pagination, blocked shared-email false positives with live SMTP verification (335 emails), hardened inspection idempotency_key against cross-store collisions, fixed passive MilesIQ check-ins, and consolidated December 2026 at 42.9h (4 days, 19 migrations, 223/223 RLS tables, 44 crons)'
        ]
    },
    {
        version: 'v2.44.0',
        date: '03-Dic-2026',
        titleEs: 'Rediseño Integral Inspecciones Supervisor (39 Preguntas + Rotación Real Fotos 9 Áreas) & MilesIQ, Cron #44 Watchdog Uber Eats, Optimización DB/Auth/Delivery (0 Temp Spills), Homologación Global de Horarios 15 Tiendas (3 Repos), Política Correos Food Cost, Conciliar Delivery Chrome Bundle, Toast Delivery 15/15 & Estudio Rewards (29.0h)',
        titleEn: 'Supervisor Inspections (39 Original Questions + Real 9-Area Photo Rotation) & MilesIQ Overhaul, Cron #44 Uber Eats Watchdog, Zero-Spill DB/Auth/Delivery Tuning, Global 15-Store Official Hours Sync (3 Repos), Food Cost Email Policy, Delivery Chrome Bundle, 15/15 Toast Delivery & Rewards Research (29.0h)',
        highlightsEs: [
            'Inspecciones de Supervisor, Plantillas & MilesIQ (commits b4dd0c2f, e9d6a83d, b2146ac9, ccb0742b y 0871a33a + 6 migraciones Supabase): rediseño integral SM TEG y móvil real (360-390px) con flujo guiado de 3 pasos, restauración exacta de las 39 preguntas originales del supervisor con motor real de rotación de fotos obligatorias en las 9 áreas físicas (caché v6), check-ins persistentes con trazabilidad inspection_id, inserción atómica de viajes y tabla PDF de Despacho a RRHH sin recorte en 1440px',
            'Nuevo Cron #44 Watchdog Uber Eats (commit 9e560130 + migración 20261203201921) & Homologación Global de Horarios 15 Sucursales (tacosgavilan-web, gavilan-app, teg-modernizado + Toast Web 15/15 Full Publish): vigilancia horaria en :58 contra cierres no autorizados en Uber Eats con registro forense y auto-reparación; corrección unificada de las 6 sucursales con Drive-Thru, cierre de comedor LA Central, 5 festivos oficiales en Toast y sincronización total de web, apps, Kore y planificadores',
            'Salud del Sistema, Rendimiento DB/Auth & Conciliar Delivery (commits 43debb20 y fd93e4da + migración 20261203111500): 5 índices en línea y RPC get_delivery_orders_sync_summary eliminando temp spills en Delivery, circuit breakers anti-401 JWT, fix de carreras HTTP 500 en /inventory/orders, y extensión Chrome embebida en bundle para el instalador de Conciliar Delivery en Vercel con fix CORS',
            'Política Centralizada de Correos Food Cost (lib/inventory/food-cost-email-policy.ts + 8 archivos) & Kore Aprendizaje Continuo: exclusión estricta de raquel@, erick@ y eliseo@ (preservando a erik@ de LA Central) con copia obligatoria a roberto@, gonzalo@ y carlos@ en todos los reportes de Food Cost/Sobrantes/Porciones; limpieza de 10 propuestas ruido en Supabase, fix "La Puente" en phone-live-bridge y blindaje EBT/menú en lib/kore-shared-speech.ts',
            'Toast Delivery Services 15/15 (DoorDash Drive, mín. $15.00), App Clientes V2 vc6 en revisión Google Play, Investigación Estratégica Rewards (docs/INVESTIGACION_REWARDS_TOAST_DOORDASH_APP_V2.md — 51,695 miembros Toast Loyalty), Bóveda Local Antigravity (+7.51 GB libres) y Diciembre 2026 en 29.0h (3 días, 17 migraciones, 223/223 tablas RLS, 44 crons)'
        ],
        highlightsEn: [
            'Supervisor Inspections, Templates & MilesIQ (commits b4dd0c2f, e9d6a83d, b2146ac9, ccb0742b & 0871a33a + 6 Supabase migrations): full SM TEG & mobile (360-390px) redesign with 3-step guided flow, restored 39 original supervisor questions with real 9-area rotating photo engine (v6 client cache), persistent check-ins with inspection_id linkage, atomic trip inserts, and full 7-column HR PDF table at 1440px',
            'New Cron #44 Uber Eats Watchdog (commit 9e560130 + migration 20261203201921) & Global 15-Store Official Hours Sync (tacosgavilan-web, gavilan-app, teg-modernizado + Toast Web 15/15 Full Publish): hourly :58 detection & auto-repair for unauthorized Uber Eats closures; unified 6 Drive-Thru stores list, LA Central dining-room close rules, 5 official Toast holidays, and synchronized web, mobile apps, Kore & scheduling APIs',
            'System Health, DB/Auth Performance & Delivery Reconciliation (commits 43debb20 & fd93e4da + migration 20261203111500): 5 online indexes & get_delivery_orders_sync_summary RPC eliminating Delivery temp spills, anti-401 JWT circuit breakers, /inventory/orders 500 race fix, and embedded Chrome extension bundle for Vercel Delivery Reconciliation installer with CORS fix',
            'Centralized Food Cost Email Policy (lib/inventory/food-cost-email-policy.ts + 8 files) & Kore Continuous Learning Hardening: strict exclusion of raquel@, erick@ & eliseo@ (preserving LA Central manager erik@) with mandatory roberto@, gonzalo@ & carlos@ copies across all Food Cost/Leftover/Portion alerts; 10 noisy learning items dismissed live, "La Puente" store-name fix in phone-live-bridge, and EBT/menu guards in lib/kore-shared-speech.ts',
            '15/15 Toast Delivery Services standardization (DoorDash Drive, $15.00 min), Customer App V2 vc6 submitted to Google Play, Rewards Strategic Research (docs/INVESTIGACION_REWARDS_TOAST_DOORDASH_APP_V2.md — 51,695 Toast Loyalty members), Local Antigravity Vault (+7.51 GB reclaimed), and December 2026 at 29.0h (3 days, 17 migrations, 223/223 RLS tables, 44 crons)'
        ]
    },
    {
        version: 'v2.43.1',
        date: '02-Dic-2026',
        titleEs: 'App Clientes V2 Lista para Tiendas (Android .aab vc5 SDK 58, Google Maps, Checkout Rojo #DA291C, 16 Activos Tiendas, 1,012 PASS, Apple Developer & Google Play Org) + Estudio Acceso Sin Llaves & Auditoría ADT/Everon QBO (Diciembre 20.6h)',
        titleEn: 'Store-Ready Customer App V2 (Android .aab vc5 SDK 58, Google Maps, Red #DA291C Checkout Theme, 16 Store Assets, 1,012 PASS, Apple Developer & Google Play Org) + Keyless Access Study & ADT/Everon QBO Audit (December 20.6h)',
        highlightsEs: [
            'App Clientes Tacos Gavilan V2 (gavilan-app v2.1.0, Expo SDK 58 — Android .aab versionCode 5 compilado y firmado en EAS build a0ee2d84): configuración segura de Google Maps en EAS y Vercel sin secretos en Git, corrección de .easignore (assets/v2/ incluido y store-assets/ excluido) y compileSdkVersion 37 en app.json, soporte iframe Web en V2InteractiveMapModal.tsx y persistencia del tema corporativo rojo #DA291C en /checkout mediante MutationObserver pasivo preservando Apple Pay, Tarjeta, PayPal y Venmo',
            'Cumplimiento, Activos Oficiales y Guía de Publicación (scripts/test-toast-webview-hardening-compliance.ts — 1,012/1,012 PASS + docs/GUIA_PUBLICACION_APP_STORE_GOOGLE_PLAY_V2.md): 16 activos gráficos listos en store-assets/v2/ (7 capturas iPhone 6.9", 7 capturas Android 1080x1920, ícono 512x512 y feature graphic 1024x500), solicitud corporativa Apple Developer Program enviada (Enrollment ID 2QFMAMHT59) y cuenta Organización en Google Play Console creada con declaración Trader y dominio tacosgavilan.com verificado vía DNS TXT',
            'Estudio de Control de Acceso Sin Llaves (15 Sucursales + La Bodega) y Auditoría Financiera ADT/Everon en QuickBooks Online (cuenta 51010 Alarms and Security): análisis multi-agente TCO a 5 años (~350 usuarios) demostrando gasto actual de ~$1,241/mes (~$74,500 a 5 años) que permite autofinanciar la migración a acceso inteligente + alarma propia, con reporte ejecutivo despachado a dirección',
            'Consolidación nocturna de Diciembre 2026 en 20.6h (2 días activos: 01-Dic 9.0h + 02-Dic 11.6h, 9 migraciones aplicadas en Diciembre, 221/221 tablas públicas con RLS activo, 43 crons sin colisiones y 0 errores TypeScript en ambos repositorios)'
        ],
        highlightsEn: [
            'Tacos Gavilan Customer App V2 (gavilan-app v2.1.0, Expo SDK 58 — signed Android production .aab versionCode 5 via EAS build a0ee2d84): secure Google Maps setup across EAS & Vercel with zero hardcoded keys, .easignore & Android compileSdkVersion 37 fixes, Web iframe fallback in V2InteractiveMapModal.tsx, and persistent red #DA291C Checkout branding via passive MutationObserver preserving Apple Pay, Card, PayPal & Venmo',
            'Store Compliance, Official Listing Assets & Publishing Guide (scripts/test-toast-webview-hardening-compliance.ts — 1,012/1,012 PASS + docs/GUIA_PUBLICACION_APP_STORE_GOOGLE_PLAY_V2.md): 16 store-ready assets in store-assets/v2/ (7 iPhone 6.9" & 7 Android 1080x1920 screenshots, 512x512 icon, 1024x500 feature graphic), Apple Developer Organization enrollment submitted (2QFMAMHT59), and Google Play Console Organization account created with Trader status & DNS TXT verification of tacosgavilan.com',
            '16-Site Keyless Access Control Study (15 Branches + La Bodega) & QuickBooks ADT/Everon Audit (Account 51010 Alarms and Security): multi-agent 5-year TCO analysis (~350 users) uncovering ~$1,241/mo (~$74,500 over 5 years) in legacy alarm fees capable of self-funding smart keyless access + modern alarms, delivered via executive email to leadership',
            'December 2026 evening consolidation at 20.6h (2 active days: Dec 01 9.0h + Dec 02 11.6h, 9 December migrations applied, 221/221 public RLS tables, 43 collision-free crons, and 0 TypeScript errors across both repositories)'
        ]
    },
    {
        version: 'v2.43.0',
        date: '02-Dic-2026',
        titleEs: 'Dispositivos Force-Logout Criptográfico & Guardias Fail-Closed (159 Archivos), Food Cost 5-Oleadas + Rediseño Ejecutivo Precios Sucursal, Crear Bills QBO/Viele 2 Rondas (10 Archivos), Preparador Ventana 30m/Silencioso 15m+ & Basecamp To-Dos Más Nuevo→Viejo',
        titleEn: 'Cryptographic Force-Logout & Fail-Closed Guards (159 Files), 5-Wave Food Cost Remediation + Branch-Pricing Executive TVF Redesign, QuickBooks/Viele Bills 2-Round Hardening (10 Files), 30m Preparador Window & Newest-First Basecamp To-Dos',
        highlightsEs: [
            'Dispositivos Force-Logout Criptográfico & Bloqueo Permanente (commit 48e933a0 — 159 archivos + migraciones 20261202143632 y 20261202160547): revocación instantánea de sesiones desconocidas, bloqueo permanente de equipos desde /admin/dispositivos, etiquetas claras de acceso y guardias asíncronos fail-closed en todo el sistema',
            'Food Cost Remediación 5-Oleadas + Enfoque 100% Precios Sucursal & Rediseño Ejecutivo TVF (commits c28b7c69 y 99440bd7 + migración 20261202171747): remediación profunda Food Cost/COGS/P&L/Viele/móvil, banda estable ±3/4 de bolsa, acceso por tienda a Managers/Supervisores y presentación ejecutiva limpia enfocada en precios de sucursal',
            'Crear Bills QuickBooks & Viele/Wholesail 15 Sucursales (10 archivos — auditoría de 2 rondas en enjambre): resolución de facturas faltantes, coincidencia estricta de clientes, transparencia real de syncSource (WHOLESAIL / CLEARNINE_FALLBACK / DISCONNECTED + respaldo QBO), fix falso positivo 401 y actualización de chat-tools/i18n',
            'Tableta Preparador & Order Ready (commit 987e32ea) + Basecamp To-Dos (created_at DESC): ventana activa de 30 min, botón silencioso para quitar órdenes atrasadas (15m+), escudo anti-fantasma Toast Cloud y ordenamiento predeterminado de To-Dos del más nuevo al más viejo',
            'Consolidación de Diciembre 2026 en 18.0h (2 días activos, 9 migraciones aplicadas en Diciembre, 221/221 tablas públicas con RLS activo, 43 crons sin colisiones y 0 errores TypeScript)'
        ],
        highlightsEn: [
            'Cryptographic Force-Logout & Permanent Device Blocking (commit 48e933a0 — 159 files + migrations 20261202143632 & 20261202160547): instant cryptographic session revocation, permanent device blocking in /admin/dispositivos, clear access labels, and system-wide fail-closed async auth guards',
            '5-Wave Food Cost Remediation + 100% Branch-Pricing Focus & Executive TVF Redesign (commits c28b7c69 & 99440bd7 + migration 20261202171747): full Food Cost/COGS/P&L/Viele/mobile hardening, ±3/4 bag stable band, store-scoped Manager/Supervisor views, and calm executive branch-priced TVF UI',
            'QuickBooks Crear Bills & 15-Store Viele/Wholesail Hardening (10 files — 2-round swarm audit): resolved missing invoices, strict exact customer matching, explicit syncSource transparency (WHOLESAIL / CLEARNINE_FALLBACK / DISCONNECTED + QBO fallback), false-positive 401 fix, and chat-tools/i18n sync',
            'Preparador & Order Ready 30m Window (commit 987e32ea) + Newest-First Basecamp To-Dos (created_at DESC): 30-minute active order window, silent dismiss for overdue orders (15m+), Toast Cloud anti-ghost shield, and newest-first default To-Do ordering',
            'December 2026 consolidation at 18.0h (2 active days, 9 December migrations applied, 221/221 public RLS tables, 43 collision-free crons, and 0 TypeScript errors)'
        ]
    },
    {
        version: 'v2.42.0',
        date: '01-Dic-2026',
        titleEs: 'Calibración Real en Báscula de Cucharones (Scoop Weights) & Rendimientos por Bolsa en Todo el Sistema (34 Archivos), Estándar UI Nativo Claro SM TEG, Registro Verificado de La Bodega en Guardián Anti-Rebotes & Cierre Día 1 Diciembre (8.7h)',
        titleEn: 'Real Scale Scoop Weights & Bag Yields Calibration Across All Modules (34 Files), Native Light SM TEG UI Standard, Verified La Bodega Recipient Guard & Dec 1 Closure (8.7h)',
        highlightsEs: [
            'Calibración Real en Báscula de Pesos de Cucharones y Rendimientos por Bolsa (commit e214e22c — 34 archivos + migración Supabase 20261202035740): nueva fuente canónica lib/inventory/scoop-weights.ts propagada integralmente a meat-allocation, daily-order-consumption-engine, Teórico vs. Físico, meat-dish-equivalence, alertas/correos de porcionado, recetas /inventory/menu, catálogo SOP /training y herramientas IA',
            'Estándar Permanente de Diseño Nativo Claro SM TEG (.agents/rules/ui-design-native-teg.md) y Guardián Anti-Rebotes de Correo (lib/email-recipient-guard.ts): incorporación verificada de eduardo@tacosgavilan.com (La Bodega) para notificaciones y comunicados oficiales sin rebotes',
            'Despliegue Operativo de Campaña de Porcionado y Monitoreo de Carnes en Basecamp (videos oficiales de porcionado para gerentes activos y La Bodega) + cierre consolidado del Día 1 de Diciembre 2026 en 8.7h (221/221 tablas públicas con RLS activo, 6 migraciones en Diciembre, 43 crons sin colisiones y 0 errores TypeScript)'
        ],
        highlightsEn: [
            'Real Scale Scoop Weights & Bag Yields Calibration (commit e214e22c — 34 files + live Supabase migration 20261202035740): new canonical lib/inventory/scoop-weights.ts propagated across meat-allocation, daily-order-consumption-engine, Theoretical vs. Physical, meat-dish-equivalence, portion alerts/coaching emails, /inventory/menu recipes, /training SOP catalog, and AI tools',
            'Permanent Native Light SM TEG UI Standard (.agents/rules/ui-design-native-teg.md) & Anti-Bounce Email Recipient Guard (lib/email-recipient-guard.ts): added verified La Bodega mailbox eduardo@tacosgavilan.com for zero-bounce operational dispatches',
            'Operational Portioning & Meat Tracking Rollout in Basecamp (official portioning videos to active managers & La Bodega) + consolidated Dec 1, 2026 closure at 8.7h (221/221 public RLS tables, 6 December migrations, 43 collision-free crons, and 0 TypeScript errors)'
        ]
    },
    {
        version: 'v2.41.0',
        date: '01-Dic-2026',
        titleEs: 'Tabletas Cocina (Fullscreen Nativo, 3 Cronómetros por Tienda, Anti-Pestañas & Toast JWT 24h), Dispositivos Espejo 15/15 PCs/TVs/Tabletas (221/221 RLS), Food Cost Diseño Nativo Claro SM TEG, Descansos IA Preservación Manual por Rol & Actividades 15 Tiendas',
        titleEn: 'Kitchen Tablets (Native Fullscreen, 3 Store-Configurable Timers, Anti-Duplicate Tabs & 24h Toast JWT), Devices Live 15/15 PCs/TVs/Tablets Mirror (221/221 RLS), Native Light Food Cost UI, Role-Isolated AI Breaks & 15-Store Activities Filter',
        highlightsEs: [
            'Tabletas Preparador, Bodega & Order Ready + Fix Toast JWT 24h (commits b124597a y de1ed0da — 27 archivos + migración 20261201234301): auto-reintento HTTP 401 respetando expiración real 24h en Toast API, fullscreen nativo confiable, 3 cronómetros de cocina configurables por tienda (Frijoles Molidos, Frijoles de la Olla y Champurrado), escudo anti-pestañas duplicadas, feedback visual de voz ocupada, insumos scroll-safe y modo sueño por horario',
            'Dispositivos Espejo Completo 15/15 Sucursales (commit 227792c0 — 221/221 tablas públicas con RLS activo): reflejo en vivo de las 15/15 PCs Watchdog de oficina, TVs, tabletas Order Ready y Preparador en /admin/dispositivos, eliminación de títulos duplicados y guardias de auditoría Ronda 2',
            'Food Cost Diseño Nativo Claro SM TEG (5 archivos en app/admin/food-cost/* y components/food-cost/*): eliminación de bloques oscuros "tipo IA" en Carnes, Teórico vs. Físico, Varianza, paneles ejecutivos y modal de detalle adoptando el estándar visual claro de alta legibilidad SM TEG',
            'Descansos IA & Módulo Actividades (commits 19ecc4d3 y 9ba5118a): preservación de descansos ajustados manualmente por el manager ante ausencias con rebalanceo aislado por rol, y exclusión automática de perfiles corporativos, multi-tienda sin turno y cuentas virtuales POS en las 15 sucursales',
            'Actualización ejecutiva de Diciembre 2026 en 5.8h (5 migraciones aplicadas en Diciembre, 221/221 tablas RLS, 43 crons sin colisiones y 0 errores TypeScript)'
        ],
        highlightsEn: [
            'Kitchen Tablets (Preparador, Bodega & Order Ready) + 24h Toast JWT Auto-Retry (commits b124597a & de1ed0da — 27 files + migration 20261201234301): true 24h Toast JWT expiry with automatic HTTP 401 retry across KDS sync & webhooks, reliable native fullscreen, 3 store-configurable kitchen timers (Refried Beans, Whole Beans & Champurrado), duplicate-tab shield, busy voice feedback, scroll-safe supplies view, and schedule-based sleep mode',
            'Connected Devices Full 15/15 Store Mirror (commit 227792c0 — 221/221 public RLS tables): live mirroring of all 15/15 office Watchdog PCs, TVs, Order Ready & Preparador tablets inside /admin/dispositivos, duplicate title cleanup, and Round 2 audit guards',
            'Food Cost Native Light SM TEG Design (5 files across app/admin/food-cost/* & components/food-cost/*): eliminated dark "AI-style" blocks in Meats, Theoretical vs. Physical, Variance, executive panels, and product detail modal using the clean SM TEG native light standard',
            'AI Breaks & Activities Hardening (commits 19ecc4d3 & 9ba5118a): preserved manager manual break edits on absence events with role-isolated rebalancing, and excluded corporate profiles, off-shift multi-store staff, and virtual POS accounts across all 15 branches',
            'December 2026 executive update at 5.8h (5 December migrations applied, 221/221 public RLS tables, 43 collision-free crons, and 0 TypeScript errors)'
        ]
    },
    {
        version: 'v2.40.0',
        date: '01-Dic-2026',
        titleEs: 'Nuevo Módulo Dispositivos (/admin/dispositivos — 220/220 RLS), Control Remoto TEG Agent v1.4.0 (Doble Monitor & LAN), Traslados entre Sucursales + Orden Diaria 100% Manual, Planificador Modo Claro, Kore v25 (Deploy v28), Conciliar Delivery Auto-Instalador, TV Signage v2.0.0 & Cierre Noviembre (211.4h)',
        titleEn: 'New Devices Telemetry Module (/admin/dispositivos — 220/220 RLS), Remote Control TEG Agent v1.4.0 (Dual-Monitor & LAN), Inter-Store Transfers + 100% Manual Daily Order, Light-Mode Planner, Kore v25 (Deploy v28), Delivery Reconciliation Auto-Installer, TV Signage v2.0.0 & November Closure (211.4h)',
        highlightsEs: [
            'Nuevo Módulo Dispositivos (/admin/dispositivos + migración 20261201164631 — 220/220 tablas públicas con RLS activo): telemetría global de dispositivos conectados a SM TEG con acceso exclusivo admin, tablas RLS system_devices y device_access_logs, RPC get_device_telemetry_summary, APIs anti-spoofing, rastreador ci_small-safe y herramienta IA query_connected_devices',
            'Control Remoto TEG Agent v1.4.0 (commits a8bf2594, 4f107fee, e66ef1f8 y 76272c0a + migraciones): visor nativo doble monitor dentro de SM TEG, extracción automática de hardware (marca/modelo/SN/IP/MAC) y fotos verificadas de internet sin subida manual, descubrimiento LAN de equipos TEG y ordenamiento PC primero + TV Signage v2.0.0 (506dcc20)',
            'Traslados entre Sucursales (18a877d2), Orden Diaria 100% Captura Física Manual (migración 20261201163403), Recetas /inventory/menu con RPC Atómica & 8 Carnes (d84b28b2) y TVF 1D/±1% con Alertas Obligatorias de Carnes a Managers/Supervisores/Dirección (2aa1dfa0)',
            'Planificador Rediseño Modo Claro (8bd248df — 20 archivos con columna Hoy y alertas parpadeantes de correo/SimplifyHR), Telefonía Kore Live v25 / Deploy v28 + Blindaje Delivery Órdenes FUTURE y Cajas Catering 231880 (8d57cab8) + Conciliar Delivery Auto-Instalador 3 pasos para PC de Yasmín',
            'Optimización Supabase RLS/Índices (20261130215009: toast_employees 509ms→2.5ms y eliminación de 11.9 GB temp), Basecamp Video Inline 720p (67.44 MB→2.49 MB), Cierre Oficial de Noviembre 2026 (211.4h en 27 días, 60 migraciones, 22/27 Roadmap) y Apertura Diciembre 2026'
        ],
        highlightsEn: [
            'New Connected Devices Telemetry Module (/admin/dispositivos + migration 20261201164631 — 220/220 public RLS tables): admin-only global device access registry with strict service_role RLS (system_devices & device_access_logs), get_device_telemetry_summary RPC, anti-spoofing APIs, ci_small-safe tracker, and AI tool query_connected_devices',
            'Remote Control TEG Agent v1.4.0 (commits a8bf2594, 4f107fee, e66ef1f8 & 76272c0a + migrations): native dual-monitor screen viewer inside SM TEG, automatic hardware extraction (brand/model/SN/IP/MAC) & verified internet device photos, store LAN discovery, PC-first sorting, plus TV Signage v2.0.0 (506dcc20)',
            'Inter-Store Transfers (18a877d2), 100% Manual Daily Order Enforcement across all 15 stores (migration 20261201163403), /inventory/menu Atomic Recipe RPC & 8-Meat Modifiers (d84b28b2), and TVF 1D/±1% with Mandatory Daily/Weekly Manager & Leadership Meat Alerts (2aa1dfa0)',
            'Light-Mode Schedule Planner Redesign (8bd248df — 20 files with subtle Today highlight & blinking email/SimplifyHR alerts), Kore Live Phone v25 / Deploy v28 + Delivery Armor FUTURE Scheduled Orders & Catering Boxes 231880 (8d57cab8) + Delivery Reconciliation 3-Step Auto-Installer',
            'Supabase RLS/Index Optimization (20261130215009: toast_employees 509ms→2.5ms & 11.9 GB temp cleanup), Basecamp Inline 720p Video (67.44 MB→2.49 MB), Official November 2026 Closure (211.4h across 27 days, 60 migrations, 22/27 Roadmap) & December 2026 Opening'
        ]
    },
    {
        version: 'v2.39.0',
        date: '30-Nov-2026',
        titleEs: 'Remediación Integral App Clientes 4 Oleadas (1,436+ PASS, 20 APIs, Legal 1:1 & Expo SDK 58), COGS 4-Canales Wave 1/2 (Viele 92/92 & Burritos WAX), Control Remoto v1.1.0, Salud v2, Planificador Instant-Realtime, Basecamp iOS y Cierre Noviembre 2026 (201.9h / 22 de 27 Roadmap)',
        titleEn: 'Customer App 4-Wave Deep Remediation (1,436+ PASS, 20 APIs, 1:1 Legal & Expo SDK 58), 4-Channel COGS Wave 1/2 (Viele 92/92 & Burritos WAX), Remote Control v1.1.0, Health Sentinel v2, Instant-Realtime Planner, Basecamp iOS & November 2026 Closure (201.9h / 22 of 27 Roadmap)',
        highlightsEs: [
            'Remediación Integral App de Clientes Tacos Gavilan en 4 Oleadas (1,436+ aserciones PASS · migración Supabase 20261130181026): grants estrictos SELECT en las 8 tablas app_*, 20 rutas /api/mobile/* endurecidas (0 .ilike(), protección staff TEG con magiclink, refresh JWT y favoritos en la nube), paridad legal 1:1 en /app/privacy|terms|support|delete-account (Email OTP + SMS, 422 ES == 422 EN), corrección de 8 dishId rotos, limpieza de ~6,000 líneas V1 y paquete public/app/ Expo SDK 58',
            'Motor COGS 4-Canales Wave 1 + Wave 2 (commit f67d0e9d) & Ajuste Bebidas Frías Delivery: 92/92 SKUs activos de Viele & Sons con cascada de precios, regla Burritos Partido en Dos en papel WAX (1 comedor / 2 para llevar) y cobro exacto de bolsas de bebidas en Delivery (Orden de Líquidos)',
            'Control Remoto de Sucursales v1.1.0 (d8c4daed + fix mutex auto-actualización) y Salud del Sistema Centinela v2 (cba47687 + 3 migraciones): visor nativo de pantalla en vivo y control mouse/teclado embebido en /admin/control-remoto, RPCs SQL exactas Postgres/Storage, detección OOM, diseño Gmail-safe y cron cada 2h',
            'Planificador Instant-Realtime (57e94242), Basecamp Móvil iOS (bedeae9d, 092597b1, 52f447d7) y Blindaje Delivery LA Central #6 (36918fb5, 9c64a0bf, 8db7e571): renderizado inmediato sin cambiar semana, botones sobre teclado iOS y popover @mentions sin salto, cierre semántico Kore v24/v26 y tableta física activa en LA Central',
            'Cierre Integral de Noviembre 2026: 201.9h auditadas en 27 días activos (55 migraciones Supabase, 217/217 tablas públicas con RLS activo, 43 crons sin colisiones y Roadmap Canónico actualizado a 22/27 = 81% completadas)'
        ],
        highlightsEn: [
            'Customer App 4-Wave Deep Remediation (1,436+ assertions PASS · live Supabase migration 20261130181026): strict SELECT grants across all 8 app_* tables, all 20 /api/mobile/* routes hardened (0 .ilike(), magiclink TEG staff protection, auto JWT refresh & cloud favorites), 1:1 legal parity across /app/privacy|terms|support|delete-account (Email OTP + SMS, 422 ES == 422 EN), 8 broken dishId fixed, ~6,000 dead V1 lines removed, and clean Expo SDK 58 public/app/ export',
            '4-Channel COGS Engine Wave 1 + Wave 2 (commit f67d0e9d) & Delivery Cold-Drink Plastic Bag Alignment: 92/92 active Viele & Sons SKUs with price cascade, Burrito Partido en Dos WAX paper rule (1 Dine-In / 2 To-Go), and exact Orden de Líquidos drink bags on Delivery',
            'Remote Branch Control v1.1.0 (d8c4daed + self-update mutex release fix) & System Health Sentinel v2 (cba47687 + 3 migrations): native live screen viewer and mouse/keyboard control inside /admin/control-remoto, exact Postgres/Storage SQL RPCs, OOM restart detection, Gmail-safe reports, and 2-hour cron',
            'Instant-Realtime Schedule Planner (57e94242), Basecamp Mobile iOS Polish (bedeae9d, 092597b1, 52f447d7) & LA Central #6 Delivery Armor (36918fb5, 9c64a0bf, 8db7e571): instant shift rendering without week-switching, jump-free iOS keyboard/@mentions, Kore v24/v26 semantic end-call, and physical Delivery Armor tablet at LA Central',
            'Complete November 2026 Closure: 201.9 audited hours across 27 active days (55 Supabase migrations, 217/217 public RLS tables, 43 collision-free crons, and Canonical Roadmap updated to 22/27 = 81% completed)'
        ]
    },
    {
        version: 'v2.38.0',
        date: '27-Nov-2026',
        titleEs: 'Rediseño Completo UX/UI Web y Móvil de Basecamp (Motor Tipográfico Unificado + Suscriptores 1-Clic), Resumen Semanal Bilingüe ES/EN de Sobrantes (Lunes 10 AM — 4 Supervisores) y Nuevo Cron Perpetuo de Horarios Festivos (43 Crons)',
        titleEn: 'Complete Basecamp Web & Mobile UX/UI Redesign (Unified Rich-Text Typography + 1-Click Subscriber Picker), Bilingual ES/EN Weekly Leftovers Digest (Mon 10 AM — 4 Supervisors) & New Perpetual Holiday Hours Sync Cron (43 Crons)',
        highlightsEs: [
            'Rediseño Completo UX/UI Web y Móvil de Basecamp (17 archivos — verificado en iPhone 390×844, Android 360×800, iPad 768×1024 y Desktop 1440×900 claro/oscuro): nuevo motor tipográfico unificado en lib/basecamp-html.ts eliminando viñetas rotas y saltos excesivos, pulido integral de las 12 vistas y selector nativo de suscriptores en 1 clic con notificaciones Hey! y correo sin duplicados',
            'Resumen Semanal Bilingüe ES/EN de Sobrantes y Simplificación de Correos Food Cost (commits 40659671 y 5a040dfb + distribución oficial Lunes 10 AM a 4 Supervisores con CC Dirección): reporte ultraligero (11.2 KB) desglosado por Supervisor → Sucursal → Día, traducción EN/ES en alertas de Side Order Carne y desactivación de correos redundantes',
            'Nuevo Cron Perpetuo de Horarios Festivos (/api/cron/sync-holiday-hours + lib/holiday-platform-sync.ts — 43 crons activos en vercel.json): sincronización automática perpetua de los 7 días festivos oficiales en plataformas delivery y corrección de URLs en Apple Business Connect',
            'Consolidación ejecutiva de Noviembre 2026 en 188.3h (25 días laborados, 216/216 tablas públicas con RLS activo, 43 crons configurados y 0 errores de TypeScript)'
        ],
        highlightsEn: [
            'Complete Basecamp Web & Mobile UX/UI Redesign (17 files — verified across iPhone 390×844, Android 360×800, iPad 768×1024 & Desktop 1440×900 light/dark): new unified typography engine in lib/basecamp-html.ts fixing broken bullets and excessive gaps, full polish across all 12 views, and native 1-click subscriber picker with Hey! notifications and deduplicated emails',
            'Bilingual ES/EN Weekly Leftovers Executive Digest & Food Cost Email Simplification (commits 40659671 & 5a040dfb + official Mon 10 AM routing to 4 Supervisors & Leadership CC): ultra-light (11.2 KB) Supervisor → Store → Day breakdown, EN/ES Side Order missing-meat alerts, and redundant auto-email cleanup',
            'New Perpetual Holiday Hours Sync Cron (/api/cron/sync-holiday-hours + lib/holiday-platform-sync.ts — 43 active crons in vercel.json): perpetual automation of the 7 official holidays across delivery platforms plus Apple Business Connect 15-store URL fixes',
            'November 2026 executive consolidation at 188.3h (25 active days, 216/216 public RLS tables, 43 active crons, and 0 TypeScript errors)'
        ]
    },
    {
        version: 'v2.37.0',
        date: '26-Nov-2026',
        titleEs: 'Control Remoto Realtime Broadcast (-85–90% Cuotas / <500ms), RPC SQL Delivery & Índices Parciales bc_todos, Telefonía Kore Live v23 (Deploy v26) + Guardias Paid-Swap y Eliminación OOM 8GB en Builds de Vercel (Node 24.x)',
        titleEn: 'Realtime Broadcast Remote Control (-85–90% Quotas / <500ms), Delivery SQL RPC & bc_todos Partial Indexes, Kore Live Phone v23 (Deploy v26) + Paid-Swap Guards & Vercel 8GB Build OOM Fix (Node 24.x)',
        highlightsEs: [
            'Optimización de Cuotas y Velocidad en Control Remoto y Base de Datos (14 archivos + migraciones 20261127000649 y 20261127003101): despertar instantáneo vía Supabase Realtime Broadcast (< 500 ms con 85–90% menos invocaciones Vercel/Supabase), polling adaptativo 180s/300s con backoff 401/403, función RPC SQL get_delivery_orders_sync_summary, índices parciales en bc_todos y refinamientos 24/7 en BeanCookingTimerTFS4, tablet-cache-cleaner y NotificationBell',
            'Telefonía Kore Live v23 / Deploy v26 y Guardias Paid-Swap (commit b732d26d): auditoría forense de transcripciones en vivo, endurecimiento del piloto automático de aprendizaje y protección estricta contra cambios con costo en órdenes pagadas de Delivery Armor',
            'Eliminación Definitiva de OOM 8GB en Vercel Builds (commit 7fe92c31): ejecución secuencial de tsc --noEmit previo a next build, caché incremental tsbuildinfo y fijación de Node 24.x para builds rápidos y estables',
            'Verificación en vivo 45/45 del cierre festivo de Thanksgiving en DoorDash, Uber Eats y Grubhub (reapertura viernes 11:00 AM PT) y consolidación de Noviembre 2026 en 185.6h (216/216 RLS, 40 crons sin colisiones)'
        ],
        highlightsEn: [
            'Remote Control & Database Quota/Speed Optimization (14 files + migrations 20261127000649 & 20261127003101): instant Supabase Realtime Broadcast wake-up (< 500 ms with 85–90% fewer Vercel/Supabase invocations), adaptive 180s/300s polling with 401/403 backoff, SQL RPC get_delivery_orders_sync_summary, partial completed indexes on bc_todos, and 24/7 tablet refinements in BeanCookingTimerTFS4, tablet-cache-cleaner, and NotificationBell',
            'Kore Live Phone v23 / Deploy v26 & Paid-Swap Guards (commit b732d26d): forensic live transcript audit, hardened learning autopilot, and strict paid-swap guards on Delivery Armor orders',
            'Permanent Vercel 8GB Build OOM Fix (commit 7fe92c31): sequenced tsc --noEmit ahead of next build, incremental tsbuildinfo caching, and Node 24.x pinning for fast, reliable deployments',
            'Live 45/45 Thanksgiving closure verification across DoorDash, Uber Eats & Grubhub (Friday 11:00 AM PT reopening confirmed) and November 2026 consolidation at 185.6h (216/216 RLS, 40 collision-free crons)'
        ]
    },
    {
        version: 'v2.36.0',
        date: '26-Nov-2026',
        titleEs: 'Arquitectura Modular Preparador & Bodega (Escudo Triple Anti-Toque Fantasma + lib/kitchen-touch.ts), Candado Definitivo noreply@tacosgavilan.com, Banner Perpetuo Bilingüe 7 Festivos Oficiales + Schema.org 15 Tiendas y Sincronización Horarios HP & Downey',
        titleEn: 'Preparador & Bodega Modular Architecture (Triple Ghost-Tap Shield + lib/kitchen-touch.ts), Strict noreply@tacosgavilan.com Enforcement, Perpetual Bilingual 7-Official-Holiday Web Banner + 15-Store Schema.org & HP/Downey Hours Sync',
        highlightsEs: [
            'Rediseño y Modularización de Tabletas Preparador y Bodega (14 archivos — 5 nuevos componentes en components/preparador/* + lib/kitchen-touch.ts + 144 claves i18n): tirador retráctil anclado en el flujo flex sobre la línea divisoria para todas las resoluciones (1920px, MESWAO 15.6" y Samsung Galaxy Tab S10 FE 10.9") y Escudo Triple Anti-Toque Fantasma (disparo release-only + ventana de bloqueo 500–550 ms)',
            'Candado Estricto noreply@tacosgavilan.com (9 archivos): refuerzo transversal en lib/system-mailer.ts, alertas de porciones/modificadores de carne, auditoría de correos, publicación de horarios, comentarios de inspección y correos de autenticación móvil para garantizar 0 envíos desde cuentas personales',
            'Banner Perpetuo Bilingüe de 7 Festivos Oficiales + Schema.org JSON-LD en 15 Tiendas (commits 9c4b2cfc y a276ea59 + tacosgavilan-web 82f95bf y b4a3cc1): actualización de horarios de Huntington Park y Downey (Jueves 1:00 AM), datos estructurados openingHoursSpecification / specialOpeningHoursSpecification en tacosgavilan.com y /nueva-web con cache-busting verificado',
            'Auditoría de Horarios en Mapas/Plataformas (Google Business Profile, Apple Business Connect, Toast Web y Delivery), stickers corregidos de puerta enviados a imprenta para HP/Downey y consolidación ejecutiva de Noviembre 2026 (182.1h, 216/216 RLS, 40 crons sin colisiones)'
        ],
        highlightsEn: [
            'Preparador & Bodega Tablet Modular Overhaul (14 files — 5 new components under components/preparador/* + lib/kitchen-touch.ts + 144 i18n keys): flex-anchored seam toggle across all resolutions (1920px, MESWAO 15.6", Samsung Galaxy Tab S10 FE 10.9") and Triple Ghost-Tap Shield (release-only trigger + 500–550 ms call-suppression window)',
            'Strict noreply@tacosgavilan.com Sender Enforcement (9 files): hardened lib/system-mailer.ts, missing-meat/portion alerts, employee email auditor, schedule notifications, inspection comments, and mobile auth emails guaranteeing zero personal-account sends',
            'Perpetual Bilingual 7-Official-Holiday Web Banner & 15-Store Schema.org JSON-LD (commits 9c4b2cfc & a276ea59 + tacosgavilan-web 82f95bf & b4a3cc1): updated Huntington Park & Downey Thu 1:00 AM hours, published openingHoursSpecification & specialOpeningHoursSpecification across tacosgavilan.com and /nueva-web with verified cache-busting',
            'Maps & Platforms Hours Audit (Google Business Profile, Apple Business Connect, Toast Web & Delivery), corrected HP/Downey door stickers sent to print, and November 2026 executive consolidation (182.1h, 216/216 RLS, 40 collision-free crons)'
        ]
    },
    {
        version: 'v2.35.0',
        date: '25-Nov-2026',
        titleEs: 'Blindaje Integral de Protección de Servidores en 5 Módulos Críticos + vercel.json 0 Colisiones (40 Crons), TVF 5-Layer Shield & Paridad 6-Vías (a190d587), Telefonía Kore v22 Calendario Festivo 7 Días (040ca617) y Kore Drive-Thru Fase 29 (Lectura Hablada Obligatoria de Modificadores)',
        titleEn: 'Server Protection Hardening Across 5 Critical Modules + Zero-Collision vercel.json (40 Crons), TVF 5-Layer Shield & 6-Way Anchor Parity (a190d587), Kore Live Phone v22 7-Day Holiday Calendar (040ca617) & Kore Drive-Thru Phase 29 (Mandatory Spoken Modifier Readback)',
        highlightsEs: [
            'Blindaje de Protección de Servidores en 5 Módulos Críticos + vercel.json (19 archivos — 90/90 estáticas, 18/18 ejecución y 0 colisiones en 10,080 min semanales): límite de concurrencia (<= 3), paginación determinista MAX_PAGES, fragmentación .in(<=150), topes maxDays, caché single-flight, higiene de polling y escalonamiento de los 40 crons en Contabilidad Externa, Conciliación Delivery, Dashboard KPIs/Alertas, Descuentos/Toast y Preparador/Order Ready',
            'TVF 5-Layer Shield, Paridad 6-Vías y Calibración Confirmada de 10 Recetas de Cocina (commit a190d587): blindaje Supabase contra OOM/522, regla de Queso Fresco aparte y reglas permanentes de protección de servidores activas en producción',
            'Telefonía Kore Live v22 / Deploy v24 (commit 040ca617): inyección del calendario efectivo festivo de 7 días con horarios exactos de mañana y viernes (Thanksgiving/Black Friday) en phone-live-bridge, Kore Live y soporte',
            'Kore Drive-Thru Fase 29 (4 archivos): nuevo motor bilingüe formatKoreSpokenOrderReadback exigiendo repetir línea por línea todos los modificadores, condimentos, salsas, cortesías y preparaciones en cada confirmación (confirm_order y get_order) y supresión de fast-clips genéricos mudos',
            'Cierre Ejecutivo de Noviembre 2026 (176.4h consolidadas), 216/216 tablas públicas con RLS activo, 40 crons sin colisiones y selección/compra de flota de 15 tabletas comerciales Samsung Galaxy Tab S10 FE para cocina'
        ],
        highlightsEn: [
            'Server Protection Hardening Across 5 Critical Modules + Zero-Collision vercel.json (19 files — 90/90 static, 18/18 runtime & 0 collisions across 10,080 weekly minutes): enforced concurrency caps (<= 3), deterministic MAX_PAGES pagination, .in(<=150) chunking, maxDays limits, single-flight caching, polling hygiene, and 40-cron staggering across External Accounting, Delivery Reconciliation, Dashboard KPIs/Alerts, Discounts/Toast, and Preparador/Order Ready',
            'TVF 5-Layer Shield, 6-Way Anchor Parity & 10 Confirmed Kitchen Recipe Calibrations (commit a190d587): Supabase OOM/522 protection, separate Queso Fresco packing rule, and permanent server-protection guardrails live in production',
            'Kore Live Phone v22 / Deploy v24 (commit 040ca617): injected 7-day holiday-aware effective calendar with exact tomorrow/Friday hours (Thanksgiving/Black Friday) across phone-live-bridge, Kore Live, and support chat',
            'Kore Drive-Thru Phase 29 (4 files): new bilingual formatKoreSpokenOrderReadback engine enforcing full item-by-item readback of modifiers, condiments, salsas, freebies, and prep styles on every confirmation (confirm_order & get_order) while suppressing generic silent fast-clips',
            'November 2026 Executive Report Closure (176.4h consolidated), 216/216 public RLS tables, 40 collision-free crons, and 15-unit Samsung Galaxy Tab S10 FE commercial kitchen tablet fleet procurement'
        ]
    },
    {
        version: 'v2.34.0',
        date: '25-Nov-2026',
        titleEs: 'Food Cost Shield 5-Capas & Reporte Ejecutivo Teórico vs Físico, Nuevo Centro de Control Remoto (/admin/control-remoto), Telefonía Kore v22 & Drive-Thru Fase 28 (-56% Costo Live), Estándar Global A–Z Sucursales (698 Archivos), Blindaje Anti-Rebotes Correo, Actividades Kiosko 24/7, RONOS Visual y App V2',
        titleEn: '5-Layer Food Cost Shield & Executive Theoretical vs. Physical Report, New Remote Branch Control Center (/admin/control-remoto), Kore Live Phone v22 & Drive-Thru Phase 28 (-56% Live Cost), Chain-Wide A–Z Store Naming (698 Files), Anti-Bounce Email Guard, 24/7 Kiosk Activities, RONOS Visual Identity & App V2',
        highlightsEs: [
            'Food Cost Shield 5-Capas + Resiliencia de Servidores (commits 833b3177 y c23e7592) + Reporte Ejecutivo Teórico vs Físico (1296df1f) + Sobrantes shadow_blind y Calibración Empírica (19ad3863, 5da13048, e03d1e79): 10 índices estratégicos y timeouts service_role contra OOM/522, tablero ejecutivo de 10 familias de platillos y ~45 insumos en 15 sucursales, control diario de sobrantes post-cierre, alertas de modificadores de carne y traspasos entre tiendas',
            'Nuevo Centro de Control Remoto de Sucursales (/admin/control-remoto + migración 20261125002403): arquitectura híbrida (Action1 + SM TEG Watchdog + Android Web Bridge + TV Bridge) con 3 tablas RLS exclusivas, 15 PCs pre-registradas A–Z y colas de comandos con expiración automática',
            'Kore Voz Omnicanal (Telefonía Live v13–v22 + Drive-Thru Fases 26–28, commits 198aac4b, 78ef55c0, 86b02093 y 9017f83a): reducción -56% en costo Gemini Live con reciclaje SILENT de voz, alertas rojas parpadeantes en Delivery Armor y Preparador, saludos festivos 24h ES/EN, herramientas en vivo de cocina (cambio de horario Toast, alerta doble por sucursal equivocada y Fiesta Platters), Café de Olla y Burritos 50/50 (West Covina 8/8 PASS) y paridad bilingüe 100%',
            'Estandarización Global A–Z de Sucursales sin Prefijos # (698 archivos + Blindaje Delivery 15 tiendas + tacosgavilan-web/api/contact.js), Blindaje Centralizado Anti-Rebotes de Correo (lib/email-recipient-guard.ts — 21 reenvíos, 0 rebotes), Módulo Usuarios PC/Chrome (1-clic) y Auditoría Profunda de Ventas (1d84761a)',
            'Blindaje Actividades Kiosko 24/7 (31686169 + rescate 24/24 Slauson), Identidad Visual Oficial RONOS Gmail-Safe (fdbd18cf), Recuperación Order Ready 15 Tiendas (07f28c46), App V2 (Centro Legal In-App, Home limpio, Mapa/Near Me y fix Dynamic Island) y 216/216 tablas públicas con RLS activo (40 crons en vercel.json, 170.8h Noviembre 2026)'
        ],
        highlightsEn: [
            '5-Layer Food Cost Shield + Server Resilience (commits 833b3177 & c23e7592) + Executive Theoretical vs. Physical Report (1296df1f) + 15-Store shadow_blind Leftovers & Empirical Calibration (19ad3863, 5da13048, e03d1e79): 10 strategic DB indexes & service_role timeouts preventing OOM/522 outages, executive report across 10 dish families and ~45 food items, post-closing leftover tracking, missing-meat cashier alerts, and inter-store transfers',
            'New Remote Branch Control Center (/admin/control-remoto + migration 20261125002403): hybrid fleet control (Action1 + SM TEG Watchdog + Android Web Bridge + TV Bridge) backed by 3 service_role RLS tables, 15 pre-registered store PCs (A–Z), and expiring remote command queues',
            'Omnichannel Kore Voice (Live Phone v13–v22 + Drive-Thru Phases 26–28, commits 198aac4b, 78ef55c0, 86b02093 & 9017f83a): -56% Gemini Live cost optimization via SILENT voice cache recycling, flashing red Delivery Armor & Preparador alerts, 24h ES/EN holiday greetings, live kitchen alerts (Toast pickup time changes, dual-store wrong-branch alerts, Fiesta Platter breakdown), Café de Olla & 50/50 Burritos (West Covina 8/8 PASS), and 100% bilingual learning parity',
            'Chain-Wide A–Z Store Naming Standardization Without # Prefixes (698 files + 15-store Delivery Armor + tacosgavilan-web/api/contact.js), Centralized Anti-Bounce Email Guard (lib/email-recipient-guard.ts — 21 emails resent, 0 bounces), Users Desktop/Chrome Fix, and Deep Sales Audit (1d84761a)',
            '24/7 Kiosk Activities Hardening (31686169 + 24/24 Slauson restore), Official Gmail-Safe RONOS Visual Identity (fdbd18cf), 15-Store Order Ready Live Recovery (07f28c46), App V2 (In-App Legal Center, clean Home, Map/Near Me & Dynamic Island fix), and 216/216 public RLS tables (40 active crons, 170.8h November 2026)'
        ]
    },
    {
        version: 'v2.33.0',
        date: '21-Nov-2026',
        titleEs: 'Telefonía Kore Live v10 (Validador Tickets POS/Delivery HMAC & Retención Anti-Cuelgue), Kore Drive-Thru Fases 24–25 (Audio Full-Duplex & 12 Pruebas en Carro), Cron Semanal Salarios Simplify HR vs Toast POS, Proyecciones Estáticas Sync Ventas + Fechas Especiales y Fix Preparador KDS Rialto',
        titleEn: 'Kore Live Phone v10 (Live POS/Delivery Ticket Validator HMAC & Retention Lock), Kore Drive-Thru Phases 24–25 (Full-Duplex Audio & 12 Real Car Tests), Weekly Simplify HR vs Toast POS Wage Audit Cron, Static Manual Projection Locks Synced with Sales + Holiday Hours & Rialto Prep KDS Fix',
        highlightsEs: [
            'Telefonía Kore Live v10 (commit 4481e37e + Supabase Edge Function phone-live-bridge v10): nuevo validador en vivo de tickets POS/Delivery (lib/toast-ticket-validator.ts + endpoint firmado HMAC /api/phone/verify-order) respetando el día laboral 6:00 AM–5:59 AM PT, guardia estricta ES/EN en runtime contra escritura no latina, candado de retención anti-cuelgue ante frustración, opciones urgentes < 1h para grupos y menú verbal completo',
            'Kore IA Drive-Thru Fases 24–25 (certificado sobre 4 sesiones de audio y 12 pruebas reales en carro — 33/33 PASS): colchón de red adaptativo Full-Duplex (95 ms / 135 ms), cola acústica de 240 ms y escudo AEC de 650 ms; rastreo de platillos pendientes en órdenes compuestas, ajuste idempotente de complementos gratuitos de café, directivas silenciosas de idioma (turnComplete: false) sin burbujas vacías ni respuestas dobles y deduplicación de clips EBT',
            'Alerta Semanal Automática de Salarios Simplify HR vs Toast POS (commit b89e43be — /api/cron/audit-employee-wages, 37 crons activos en vercel.json): cruce semanal en vivo en las 15 sucursales (53/53 PASS) notificando discrepancias salariales a Gerentes y Supervisores antes de publicar horarios, junto con calibración interna de cumplimiento en descansos y comidas (tiempos oficiales exactos 10m/30m)',
            'Proyecciones Estáticas con Candado (🔒) Sincronizadas con Ventas + 7 Fechas Especiales (commit 9cdc2813): bloqueo estático manual vía /api/projections/override sincronizado en tiempo real con Planificador, /ventas y /ventas/reportes, calibración horaria de 7 días festivos y estudio financiero P&L marginal de Thanksgiving en las 15 tiendas',
            'Preparador KDS Rialto (commit a17b71dd) y Consolidación de 2 Semanas: prevención de cuelgue en pantalla completa mediante timeout de red, desbloqueo de cuadrícula y scroll para 5+ órdenes en #12 Rialto, auditoría integral de 2 semanas (206/206 RLS activos) y 141.9h consolidadas en Noviembre 2026'
        ],
        highlightsEn: [
            'Kore Live Phone v10 (commit 4481e37e + Supabase Edge Function phone-live-bridge v10): new live POS/Delivery ticket validator (lib/toast-ticket-validator.ts + HMAC-signed /api/phone/verify-order) respecting the 6:00 AM–5:59 AM PT business day, strict ES/EN runtime guard blocking non-Latin scripts, caller frustration retention lock, urgent < 1h group options, and full spoken menu recitation',
            'Kore AI Drive-Thru Phases 24–25 (certified across 4 audio sessions & 12 live car tests — 33/33 PASS): adaptive Full-Duplex jitter buffer (95 ms / 135 ms), 240 ms acoustic tail, and 650 ms AEC shield; compound-order unfulfilled item tracking, idempotent free coffee side clamping, silent language directives (turnComplete: false) eliminating empty bubbles/double replies, and EBT clip deduplication',
            'Weekly Automated Simplify HR vs Toast POS Wage Audit Cron (commit b89e43be — /api/cron/audit-employee-wages, 37 active crons in vercel.json): live weekly 15-store wage reconciliation (53/53 PASS) alerting Store Managers & Supervisors prior to weekly scheduling, paired with internal break/lunch compliance policy calibration (official exact 10m/30m durations)',
            'Static Manual Projection Locks (🔒) Synced with Sales + 7 Calibrated Holiday Dates (commit 9cdc2813): manual override locks persisted via /api/projections/override synced live across Planner, /ventas, and /ventas/reportes, special holiday operating hours across 7 dates, and a 15-store Thanksgiving marginal P&L study',
            'Rialto Prep KDS Fix (commit a17b71dd) & 2-Week Consolidation: prevented fullscreen socket hang via fetch timeout guard, unlocked 5+ order grid/scroll for #12 Rialto, completed full 2-week multi-chat audit (206/206 RLS tables), and consolidated 141.9h in November 2026'
        ]
    },
    {
        version: 'v2.32.0',
        date: '21-Nov-2026',
        titleEs: 'Blindaje Integral de Seguridad Defense-in-Depth (237 Archivos / 206 RLS), Basecamp Réplica 1:1 & Corte Standalone 100% Independiente, Web Accesibilidad WCAG 2.2 AA con Voz Kore + Ley CA 2026 v3.0, Kore Voice Fase 22 Multilingüe y SDK @google/genai@3.6.1',
        titleEn: 'Defense-in-Depth Security Hardening (237 Files / 206 RLS), Basecamp 1:1 Replica & 100% Standalone Cutover, WCAG 2.2 AA Web Accessibility with Kore Voice + CA 2026 Law v3.0, Omnichannel Kore Voice Phase 22 & @google/genai@3.6.1 SDK',
        highlightsEs: [
            'Blindaje Integral de Seguridad Defense-in-Depth (commit 664a0c16 — 237 archivos, tacosgavilan-web 2ec8ee7/15bd168 y migraciones 20261121192157 / 20261121192319): endurecimiento en vivo de 144+ APIs, Auth/OAuth, cabeceras HSTS/CSP, geolocalización first-party, GPC, 206/206 tablas públicas con RLS activo y revocación de EXECUTE anónimo en funciones trigger con 0 caídas',
            'Basecamp Réplica 1:1 (commits b6a5489f, e5cb5e6f, b03cc319 y 6fdee9b9) + Corte Definitivo Standalone Independiente: editor Basecamp 4 completo, replicación de tareas y anuncios, @mentions, boosts, correos automáticos, rescate del 100% de archivos/fotos/videos/avatares en Supabase Storage (14,915 tareas y 34,547 comentarios con 0 dependencia externa), rol Solo Basecamp y corrección Rules of Hooks en BasecampWorkspace',
            'Accesibilidad Web WCAG 2.2 AA con Voz Neuronal Kore y Declaración Legal California 2026 v3.0 (commits 93ce1d94 y e9f271f5 + tacosgavilan-web 5ec7cd6 y 0bac6b8): nuevo panel inteligente con lectura en voz alta Kore (/api/web-a11y/tts) y cumplimiento actualizado Unruh/ADA 2026 en todas las superficies de tacosgavilan.com',
            'Kore Voice Omnicanal Fase 22 (commit 5bd1b1dd: gate adaptativo anti-TV/ruido, espera de cliente, matemática exacta de add-ons POS, candado de cancelación y bloqueo multilingüe universal), actualización @google/genai@3.6.1 con escaneo IA de recibos/mantenimiento/voz y auditoría forense de 55 módulos, blindaje Preparador orden #228 La Puente y 137.8 horas consolidadas en Noviembre 2026'
        ],
        highlightsEn: [
            'Comprehensive Defense-in-Depth Security Hardening (commit 664a0c16 — 237 files, tacosgavilan-web 2ec8ee7/15bd168 & migrations 20261121192157 / 20261121192319): zero-downtime lockdown across 144+ APIs, Auth/OAuth, HSTS/CSP edge headers, first-party geo & GPC consent, 206/206 RLS-enabled public tables, and revocation of anonymous trigger EXECUTE privileges',
            'Basecamp Complete 1:1 Replica (commits b6a5489f, e5cb5e6f, b03cc319 & 6fdee9b9) + 100% Standalone Cutover: full Basecamp 4 rich-text composer, task/announcement replication, @mentions, boosts, automated To-Do emails, 100% media/avatar rescue into Supabase Storage (14,915 tasks & 34,547 comments with 0 external dependency), Basecamp-Only role, and BasecampWorkspace Rules-of-Hooks fix',
            'WCAG 2.2 AA Web Accessibility Suite with Kore Neural Voice & California 2026 Accessibility Statement v3.0 (commits 93ce1d94 & e9f271f5 + tacosgavilan-web 5ec7cd6 & 0bac6b8): upgraded smart-profile panel with Kore neural read-aloud player (/api/web-a11y/tts) and 2026 California Unruh/ADA compliance across tacosgavilan.com',
            'Omnichannel Kore Voice Phase 22 (commit 5bd1b1dd: adaptive anti-TV/noise gate, customer hold, exact POS add-on math, safe cancel lock & universal multilingual session lock), @google/genai@3.6.1 upgrade with AI receipt/maintenance/voice scanning & 55-module forensic audit, La Puente Preparador #228 fix, and 137.8 consolidated hours in November 2026'
        ]
    },
    {
        version: 'v2.31.0',
        date: '20-Nov-2026',
        titleEs: 'Nuevo Módulo Mobile OS (Home Screen iOS Full-Bleed, Widgets Vivos & Dock Editable), Telefonía en Vivo Kore 3.8 Live (Edge DSP v8 O(1)), Drive-Thru Auto-Headset A1 + 288/288 Fast-Clips, Retención Nocturna Supabase y Blindaje Paid Tier 1',
        titleEn: 'New Mobile OS Module (Full-Bleed iOS Home Screen, Live Widgets & Editable Dock), Live Kore 3.8 Telephony (Edge DSP v8 O(1)), Drive-Thru Auto-Headset A1 + 288/288 Fast-Clips, Nightly Supabase Retention & Paid Tier 1 Hardening',
        highlightsEs: [
            'Nuevo Módulo Mobile OS (/inicio en móvil y tableta <1024px, commit be50e988 y migración 20261120154500_user_ui_preferences.sql): pantalla de inicio full-bleed estilo iPhone con widgets operativos en vivo, carpetas 3×3 oficiales, Dock editable persistido en public.user_ui_preferences (203/203 tablas públicas con RLS activo) e interruptor en 1 toque para volver a la Versión Web',
            'Telefonía en Vivo Kore 3.8 Live sobre Twilio Media Streams + Supabase Edge Function phone-live-bridge v8 (commits 029854cd y 2beaf1e0): DSP PSTN μ-law con tabla 64 KB O(1), Base64 por tabla y ruta silencio 0-CPU muy debajo del límite de 2,000 ms, claridad post-medianoche (00:00–05:59 AM) y festivos parciales (Thanksgiving / Black Friday), cotización exacta Fiesta Platter DP y pool remoto Paid Tier 1',
            'Kore IA Drive-Thru (commit eedfc31b + actualización local lista): aprendizaje inmediato post-sesión vía Next.js after(), detección automática de línea de headset cajera A1 (botón de respaldo automático, silencio inmediato afuera y transcripción continua sin hardware adicional) y cuadruplicación de respuestas instantáneas a 288/288 audios Kore 3.8 ES/EN (144 situaciones reales minadas de 6,408 tickets detallados + 400k órdenes)',
            'Sustentabilidad Nocturna Supabase (commit f431dd85, Cron #41 /api/cron/retention-cleanup 4:45 AM PST con rollups no destructivos y purga TTS efímero >24h), RONOS Ronda 2 Gmail-Safe + pipeline escalonado 11:50→11:54→11:59 AM PT (commits a21d19dd y 1d99611c), migración Google Cloud Paid Tier 1 con 0 ms de caída, corrección NotificationBell/modales (reference_id) y 122.2 horas consolidadas en Noviembre 2026'
        ],
        highlightsEn: [
            'New Mobile OS Module (/inicio on phone & tablet <1024px, commit be50e988 & migration 20261120154500_user_ui_preferences.sql): full-bleed iPhone-style Home Screen with live operational widgets, 3×3 official folders, customizable Dock saved in public.user_ui_preferences (203/203 RLS-enabled public tables), and a 1-tap toggle back to Web view',
            'Live Kore 3.8 Telephony over Twilio Media Streams + Supabase Edge Function phone-live-bridge v8 (commits 029854cd & 2beaf1e0): 64 KB O(1) μ-law DSP table, table Base64, and 0-CPU silence path well below the 2,000 ms Edge cap, post-midnight (00:00–05:59 AM) & partial holiday clarity (Thanksgiving / Black Friday), exact Fiesta Platter DP quoting, and Paid Tier 1 key pool',
            'Kore AI Drive-Thru (commit eedfc31b + local build ready): real-time post-session learning via Next.js after(), automatic cashier headset A1 detection (auto-activated backup button, instant outside mute, and continuous transcription with $0 hardware), and 4x expansion to 288/288 ES/EN Kore 3.8 fast-clips (144 real scenarios mined from 6,408 detailed tickets + 400k orders)',
            'Nightly Supabase Sustainability (commit f431dd85, Cron #41 /api/cron/retention-cleanup 4:45 AM PST with non-destructive rollups & 24h ephemeral TTS pruning), RONOS Round-2 Gmail-Safe + staggered 11:50→11:54→11:59 AM PT cron pipeline (commits a21d19dd & 1d99611c), Google Cloud Paid Tier 1 compliance migration with 0 ms downtime, NotificationBell/modals reference_id fix, and 122.2 consolidated hours in November 2026'
        ]
    },
    {
        version: 'v2.30.0',
        date: '19-Nov-2026',
        titleEs: 'Kore IA Drive-Thru en Vivo (HME + 398k Tickets Fast-Clips), Aprendizaje Continuo Bidireccional Teléfono ↔ Drive-Thru (Twilio Producción + 13 API Keys), Optimización de Costos Vercel/Supabase, Dobles Turnos en Planificador y Auditoría Diaria NHP RONOS',
        titleEn: 'Live Kore AI Drive-Thru (HME + 398k-Order Fast-Clips), Bidirectional Phone ↔ Drive-Thru Continuous Learning (Twilio Production + 13 API Keys), Vercel/Supabase Cost Optimization, Planner Split Shifts & RONOS Daily NHP Audit',
        highlightsEs: [
            'Nuevo Kore IA Drive-Thru (/drive-thru, commit 4ab41dbf y migraciones 20261119090000 / 20261119193000 / 20261119201500): simulador de voz Gemini 3.8 Live con co-piloto de 3 vías para cajera, reglas operativas completas (Regular o Super, cruce de conductores Uber/DD/GH contra Blindaje Delivery a Ventana 2, EBT en comedor según ciudad, desayunos hasta las 2:00 PM y cambio inmediato ES↔EN) y respuestas pregrabadas instantáneas (<25 ms) minadas sobre 398,984 órdenes históricas con reproductor integrado ES/EN',
            'Contestadora Telefónica IA en Twilio Producción (LA Central #6, Trust Hub aprobado, commits d6e966a2..f87b3b7c): auditoría acústica de 59 clips WAV, aceleración multi-llave con 13 llaves Gemini en carrera paralela + caché RAM/streaming <=1.8s, revisión DT/Comedor en 4 campos, protocolo de condimentos/sucursal equivocada, cron diario de aprendizaje (/api/cron/learn-phone-agent) sincronizado bidireccionalmente con Drive-Thru (/api/cron/learn-kore-drive-thru)',
            'Optimización Integral de Costos Vercel y Supabase (commit b9224dee — 106 archivos): Edge CDN en useSystemUpdate (~42k llamadas diarias menos), eliminación de allOrders duplicado en 17M de respuestas mensuales de Order Ready, deduplicación de polling, ventanas de horas muertas en crons y 115 MB liberados sin impacto en operación en vivo',
            'Planificador de Horarios y Control de Ponchadas (commits 179b5fce y 4b2348fe): soporte completo de Dobles Turnos el Mismo Día (Split Shifts) en escritorio, móvil, impresión, .ics y sincronización; reparación de sync-violations en las 15 sucursales; motor de Auditoría Diaria NHP RONOS (/api/cron/sync-ronos-violations, 200/200 tablas RLS y 40 crons activos) y 114.9 horas consolidadas en Noviembre 2026'
        ],
        highlightsEn: [
            'New Kore AI Drive-Thru (/drive-thru, commit 4ab41dbf & migrations 20261119090000 / 20261119193000 / 20261119201500): Gemini 3.8 Live voice simulator with 3-way cashier headset co-pilot, full operational rules (Regular or Super, Uber/DD/GH Delivery Armor driver lookup to Window 2, city-validated EBT dine-in redirection, 2:00 PM breakfast cutoff, instant ES↔EN switching), and pre-recorded instant Kore 3.8 fast-clips (<25 ms) mined from 398,984 historical orders with built-in ES/EN player',
            'AI Phone Receptionist on Live Twilio Production (LA Central #6, approved Trust Hub, commits d6e966a2..f87b3b7c): 59-WAV acoustic audit, 13-key parallel Gemini acceleration + RAM/<=1.8s chunked streaming cache, 4-field DT/dine-in ticket review, delivery condiments/wrong-store protocol, and daily continuous learning cron (/api/cron/learn-phone-agent) bidirectionally synced with Drive-Thru (/api/cron/learn-kore-drive-thru)',
            'Full Vercel & Supabase Cost & Sustainability Optimization (commit b9224dee — 106 files): Edge CDN caching on useSystemUpdate (~42k fewer daily cold hits), stripped duplicate allOrders from 17M monthly Order Ready responses, polling deduplication, cron dead-hours gating, and 115 MB freed with zero live-operations impact',
            'Schedule Planner & Punch Compliance (commits 179b5fce & 4b2348fe): end-to-end Same-Day Split Shifts across desktop, mobile, print, .ics, and sync; 15-store sync-violations fix; RONOS Daily NHP Audit engine (/api/cron/sync-ronos-violations, 200/200 RLS tables & 40 active crons); and 114.9 consolidated hours in November 2026'
        ]
    },
    {
        version: 'v2.29.3',
        date: '18-Nov-2026',
        titleEs: 'Regla Global Los Ángeles + Entrecalles para Clientes, Contestadora IA Transaccional y Fail-Closed, y Sensibilidad Táctil MESWAO B3 en Preparador',
        titleEn: 'Global Los Angeles + Cross-Streets Customer Naming Rule, Transactional & Fail-Closed AI Receptionist, and MESWAO B3 Touch Sensitivity in Preparador',
        highlightsEs: [
            'Regla global para clientes (lib/customer-store-names.ts): las sucursales #5, #6 y #7 se muestran como Los Ángeles + entrecalles en encuestas QR, cotizaciones móviles, DoorDash Storefront, Contestadora IA y tacosgavilan.com, conservando los nombres internos en paneles administrativos',
            'Contestadora IA: reconciliación de tombstones segura ante StatusCallback simultáneos (migración 20261117170500), base de conocimiento sin pasteles de cumpleaños y solo en dólares (20261117185500), lectura de configuración fail-closed que nunca activa una tienda apagada y saludo oficial con voz Kore 3.8; más sensibilidad táctil MESWAO B3 15.6" en Preparador (commit 3779da11), Vista Previa Admin de alertas en Order Ready Board y 93.9 horas consolidadas en Noviembre 2026'
        ],
        highlightsEn: [
            'Global customer naming rule (lib/customer-store-names.ts): branches #5, #6 and #7 display as Los Angeles + cross-streets on QR surveys, mobile quotes, DoorDash Storefront, the AI receptionist and tacosgavilan.com, while admin panels keep internal names',
            'AI receptionist: tombstone reconciliation safe against simultaneous StatusCallbacks (migration 20261117170500), knowledge base with no birthday cakes and USD-only pricing (20261117185500), fail-closed config reads that never activate a disabled store, and official Kore 3.8 greeting; plus 15.6" MESWAO B3 touch sensitivity in Preparador (commit 3779da11), Admin Preview alerts on Order Ready Board, and 93.9 consolidated hours in November 2026'
        ]
    },
    {
        version: 'v2.29.2',
        date: '17-Nov-2026',
        titleEs: 'Contestadora IA Blindaje Pre-Twilio (Tombstones No-Clobber, Dedup Atómico y Recados Críticos sin Truncar) y Party Tray Guidelines como Fuente Oficial Única',
        titleEn: 'AI Receptionist Pre-Twilio Hardening (No-Clobber Tombstones, Atomic Dedup & Untruncated Critical Callbacks) and Party Tray Guidelines as Single Source of Truth',
        highlightsEs: [
            'Contestadora IA (/admin/llamadas, lib/phone-agent.ts y /api/phone/*): unicidad del número Twilio al cambiar routing_mode a direct_twilio, deduplicación atómica de recados con precios vivos, RPC upsert_phone_call_status_tombstone_atomic que nunca reemplaza duraciones válidas con NULL ni reabre llamadas terminadas, conservación del tombstone ante fallos de UPDATE para reintento y recados críticos nunca ocultos por los límites 200/100 (migraciones 20261117123000, 20261117143000 y 20261117160000)',
            'Party Tray Guidelines como fuente oficial única (lib/inventory/party-tray-guidelines.ts y migración 20261117151500): cantidades unificadas en recetas virtuales, costo teórico de empaques con precios vivos, Caja POS, Contestadora y sitio web público tacosgavilan.com; más soporte Toast POS del descuento Taco Tuesday verificado en vivo en las 15 sucursales y 88.6 horas consolidadas en Noviembre 2026'
        ],
        highlightsEn: [
            'AI Receptionist (/admin/llamadas, lib/phone-agent.ts & /api/phone/*): Twilio number uniqueness when switching routing_mode to direct_twilio, atomic callback dedup with live prices, upsert_phone_call_status_tombstone_atomic RPC that never overwrites valid durations with NULL nor reopens ended calls, tombstone retained on UPDATE failure for retry, and critical callbacks never hidden by 200/100 limits (migrations 20261117123000, 20261117143000 & 20261117160000)',
            'Party Tray Guidelines as single source of truth (lib/inventory/party-tray-guidelines.ts & migration 20261117151500): unified quantities across virtual recipes, live-priced theoretical packaging cost, POS register, AI receptionist, and the public tacosgavilan.com website; plus Toast POS Taco Tuesday discount support verified live across all 15 branches and 88.6 consolidated hours in November 2026'
        ]
    },
    {
        version: 'v2.29.1',
        date: '17-Nov-2026',
        titleEs: 'Orden Maestra de Producción Imprenta ON Graphics (575 Piezas / 6 Grupos / 15 Sucursales), Etiquetas Aguas Frescas Crathco 5"×2", Cartel Delivery Drivers 9.3"×12.5" y Calibración Negro Mate + LOS ANGELES en Horarios',
        titleEn: 'ON Graphics Master Print Production Order (575 Pieces / 6 Groups / 15 Branches), Crathco 5"×2" Aguas Frescas Labels, 9.3"×12.5" Delivery Drivers Sign & Matte Black + LOS ANGELES Door Hours Calibration',
        highlightsEs: [
            'Orden Maestra de Producción de Imprenta para las 15 Sucursales (575 piezas en 6 grupos / 18 productos en docs/orden-imprenta-oscar-neri/*): Excel Maestro (Orden_Impresion_OscarNeri_TacosGavilan_575pzas.xlsx), Orden Visual PDF 17"×11" de 2 páginas (Orden_Produccion_Visual_ON_Graphics_575pzas.pdf) y auditoría matemática píxel por píxel sobre los 32/32 artes maestros certificando 0% pérdida de resolución/DPI (0.00/255 en Clear Vinyl 600 DPI y preprensa JPG 4:4:4 PSNR ~47 dB)',
            'Nuevas Suites de Aguas Frescas Crathco 5"×2" a 600 DPI (Horchata, Jamaica, Piña y Tamarindo en docs/stickers-aguas-frescas/*, 135 piezas) y Cartel de Mostrador 9.3"×12.5" Delivery Drivers con zona segura perimetral para Sign Holder (docs/carteles-delivery-drivers/*), más calibración de negro mate sólido (#000000 / #0A0A0A) y actualización de los 15 stickers de puerta 18"×5.5" con LOS ANGELES + entrecalles y dominio oficial tacosgavilan.com, alcanzando 84.5 horas consolidadas en Noviembre 2026'
        ],
        highlightsEn: [
            '15-Store Master Print Production Order (575 pieces across 6 groups / 18 products in docs/orden-imprenta-oscar-neri/*): Master Excel (Orden_Impresion_OscarNeri_TacosGavilan_575pzas.xlsx), 2-page 17"×11" Visual Job Ticket PDF (Orden_Produccion_Visual_ON_Graphics_575pzas.pdf), and mathematical pixel-by-pixel verification across all 32/32 master artworks certifying 0% resolution/DPI loss (0.00/255 on 600 DPI Clear Vinyl and ~47 dB PSNR 4:4:4 prepress JPGs)',
            'New 600 DPI 5"×2" Crathco Aguas Frescas Waterproof Labels (Horchata, Jamaica, Piña, and Tamarindo in docs/stickers-aguas-frescas/*, 135 pieces) and 300 DPI 9.3"×12.5" Delivery Drivers Sign Holder Posters with perimeter safe zones (docs/carteles-delivery-drivers/*), plus pure matte black (#000000 / #0A0A0A) calibration and updated 18"×5.5" door stickers featuring LOS ANGELES + cross-streets and official tacosgavilan.com ordering domain, reaching 84.5 consolidated hours in November 2026'
        ]
    },
    {
        version: 'v2.29.0',
        date: '16-Nov-2026',
        titleEs: 'Remitente Institucional Sistema de Monitoreo (40+ Módulos) & Calibración Confidencial de Tolerancia en Descansos, Entrenamiento SOP Modo Admin + 9 Videos Corregidos, Descansos Motor V31 Universal, Order Ready Playback ACK + Triple Blindaje y Optimización Vercel (-86% Build CPU)',
        titleEn: 'Institutional Monitoring System Sender (40+ Modules) & Confidential Break Tolerance Calibration, SOP Training Admin Direct Review + 9 Videos Fixed, Breaks Engine V31 Universal, Order Ready Playback ACK + Triple Shield & Vercel Cost Optimization (-86% Build CPU)',
        highlightsEs: [
            'Remitente Institucional Sistema de Monitoreo (noreply@tacosgavilan.com en 40+ módulos y 36 crons, lib/system-mailer.ts) y Calibración Estricta Confidencial en Descansos y Comidas (lib/break-violations-policy.ts): estandarización integral sin exposición de cuentas personales en From:/CC: (copias ejecutivas en BCC y atribución de Manager únicamente en horarios del Planificador, validada con 20/20 correos reales de prueba) y ajuste confidencial de cumplimiento laboral notificando a empleado y Manager',
            'Rediseño Integral de Entrenamiento SOP (/training, /training/portal, lib/training-sop-catalog.ts, lib/training-video-analyzer.ts y scripts/process-training-videos.ts): nueva pestaña exclusiva ADMIN (Revisar Videos y Pasos sin seleccionar empleado), corrección cuadro por cuadro de los 9 videos .mp4 reales contra public.training_sop_modules (recetas, utensilios, tiempos y quizzes) con regeneración de voces neurales Orus ES/EN y procesador automatizado para futuros videos',
            'Descansos IA Motor V31 Universal (lib/breaks-engine.ts, commit 886bfaf4) y Order Ready Playback ACK + Auditoría de Mute + Triple Blindaje Anti-Duplicación (/order-ready-board, migración 20261116202438 y commit cc4d25d3): soporte de roles de piso y rebalanceo automático de descansos pendientes ante ausencias/plantilla incompleta (Escenarios 1 y 2); más nuevas tablas order_ready_device_status y order_ready_voice_playbacks (196/196 tablas con RLS activo), detección en vivo de Mute en las 15 sucursales y triple escudo anti-duplicación de toque y voz',
            'Contestadora IA Cero Desvíos Personales (commit f3ecb78d), Optimización de Costos en Vercel (-86% Build CPU en máquina Standard 4 vCPU, caché CDN HIT en /api/system/version y calibración de crons sin tocar Order Ready Live, commits c8bca1ba y 9dcdf927) y Stickers Transparentes 600 DPI de Nivel de Picor para Salsa Bar (3 opciones Salsa Verde Medium 2/4 y Salsa Roja Hot 3/4 en docs/letreros-salsa-bar/spicy-level/*), con 79.0 horas consolidadas en Noviembre 2026'
        ],
        highlightsEn: [
            'Institutional Monitoring System Sender (noreply@tacosgavilan.com across 40+ modules & 36 crons, lib/system-mailer.ts) & Confidential Break/Meal Tolerance Policy Calibration (lib/break-violations-policy.ts): system-wide sender standardization with zero personal From:/CC: exposure (executive copies in BCC and Store Manager attribution solely on Planner schedule dispatches, verified via 20/20 live test emails) plus confidential labor-compliance calibration notifying both employee and Store Manager',
            'SOP Training Overhaul (/training, /training/portal, lib/training-sop-catalog.ts, lib/training-video-analyzer.ts & scripts/process-training-videos.ts): dedicated ADMIN Direct Review tab (Review Videos & Steps without employee selection), frame-by-frame correction of all 9 real .mp4 SOP videos against public.training_sop_modules (portions, utensils, timestamps, and quizzes) with regenerated ES/EN Orus neural audio and an automated video ingestion pipeline',
            'AI Breaks Engine V31 Universal (lib/breaks-engine.ts, commit 886bfaf4) & Order Ready Playback ACK + Mute Audit + Triple Anti-Duplicate Shield (/order-ready-board, migration 20261116202438 & commit cc4d25d3): floor-role support and automatic pending-break rebalancing on understaffed/absent shifts (Scenarios 1 & 2); plus order_ready_device_status and order_ready_voice_playbacks tables (196/196 RLS-enabled public tables), live 15-store Mute detection, and triple anti-duplicate tap/voice protection',
            'AI Receptionist Zero Personal Manager Transfers (commit f3ecb78d), Vercel Cost Optimization (-86% Build CPU on Standard 4 vCPU builds, X-Vercel-Cache: HIT on /api/system/version, and tuned crons/intervals with zero lines touched on live Order Ready calling, commits c8bca1ba & 9dcdf927), and 600 DPI Transparent Spicy Level Salsa Bar Stickers (3 options for Salsa Verde Medium 2/4 & Salsa Roja Hot 3/4 in docs/letreros-salsa-bar/spicy-level/*), with 79.0 consolidated hours in November 2026'
        ]
    },
    {
        version: 'v2.28.0',
        date: '16-Nov-2026',
        titleEs: 'Contestadora Telefónica IA phone_v7 Baja Latencia (sfo1 + Flash-Lite-TTS), Conciliar Delivery Blindaje Cobertura Cloud, MilesIQ Sistema de Monitoreo, Planificador Impresión AM/PM y Suite Campaña 5, Salsa Bar & Stickers QR 5"×7"',
        titleEn: 'Low-Latency AI Phone Receptionist phone_v7 (sfo1 + Flash-Lite-TTS), Cloud Delivery Coverage Guardrail, MilesIQ Monitoring System Dispatch, Planner Print AM/PM & Campaign 5, Salsa Bar & 5"×7" QR Stickers Suite',
        highlightsEs: [
            'Contestadora Telefónica IA Multi-Sucursal phone_v7 (/admin/llamadas, lib/phone-agent.ts, lib/order-ready-tts.ts, lib/holidays.ts y /api/phone/*): optimización de respuesta rápida en vida real (preferredRegion = sfo1, prioridad gemini-3.8-flash-lite-tts #1 con filtro FIR antialiasing de 9 etapas a 8 kHz, segmentación de 24–88 caracteres, pre-síntesis dinámica &dyn=1 y deduplicación inflight sin bloqueo de Storage); piloto de 1 número con resolución vía ForwardedFrom, reproducción 0 ms post-CIPA, protección anti-buzón en <Dial> (>= 12s y !AnsweredBy machine/fax), actualización en vivo de phone_knowledge_base en Supabase y nuevo panel de conexión Twilio en Tab 3',
            'Conciliar Delivery Blindaje de Cobertura Cloud (/admin/conciliar-delivery y lib/delivery-reconciliation.ts), MilesIQ (/miles, /api/miles/*) y Planificador Impresión AM vs PM (/planificador/imprimir, commit b107d704): carga de llaves cifradas en Vercel con re-cifrado dual cloud/local en Supabase, endurecimiento de buildStorePlatformCoverageMatrix y delivery_sync_status, sincronización 0 errores en las 15 sucursales ($100,089.89 Uber Eats, $8,105.48 Grubhub y 4,715 órdenes DoorDash), despacho institucional desde el Sistema de Monitoreo + badge test_sent en MilesIQ, y clasificación AM vs PM por mayor traslape de horas respecto a las 5:00 PM',
            'Suite Oficial de Campaña 5, Salsa Bar y Calcomanías QR 5"×7" Lista para Imprenta (docs/carteles-campana-5/*, docs/letreros-salsa-bar/* y exports/*): reconstrucción en alta resolución de los 16 carteles de Campaña 5 (Champurrado y Los Tacos en Ventanas 2×3 ft y Mostrador Sign Holder con zona segura perimetral en los 4 lados), 4 propuestas transparentes 15"×4" a 600 DPI para Salsa Bar con Logo Puro 9×9, y suite limpia de calcomanías QR 5"×7" / 7"×5" para Experiencia del Cliente V2 (/clientes), Evaluación del Personal (STAFF Glossy) y Registro de Proveedores y Mantenimiento (/mantenimiento/registro), con 74.0 horas consolidadas en Noviembre 2026'
        ],
        highlightsEn: [
            'Multi-Store AI Phone Receptionist phone_v7 (/admin/llamadas, lib/phone-agent.ts, lib/order-ready-tts.ts, lib/holidays.ts & /api/phone/*): real-world low-latency telephony upgrades (preferredRegion = sfo1, primary gemini-3.8-flash-lite-tts with 9-tap 8 kHz FIR anti-aliasing filter, 24–88 char clause splitting, dynamic &dyn=1 pre-synthesis, and inflight deduplication decoupled from Storage uploads); 1-number pilot resolution via ForwardedFrom, 0ms post-CIPA playback, <Dial> voicemail guard (>= 12s and !AnsweredBy machine/fax), live Supabase phone_knowledge_base updates, and Tab 3 Twilio Connection & Webhook panel',
            'Delivery Reconciliation Cloud Coverage Guardrail (/admin/conciliar-delivery & lib/delivery-reconciliation.ts), MilesIQ (/miles, /api/miles/*) & Overlap-Hours Planner Print AM/PM (/planificador/imprimir, commit b107d704): provisioned Vercel encryption secrets with dual cloud/local session re-encryption in Supabase, hardened buildStorePlatformCoverageMatrix and delivery_sync_status, verified 0-error 15-store sync ($100,089.89 Uber Eats, $8,105.48 Grubhub, and 4,715 DoorDash orders), institutional Monitoring System dispatch + blue test_sent badge in MilesIQ, and fixed printable AM vs PM assignment by comparing hours worked before vs after 5:00 PM',
            'Official Print-Ready Campaign 5, Salsa Bar & 5"×7" QR Stickers Suite (docs/carteles-campana-5/*, docs/letreros-salsa-bar/* & exports/*): reconstructed all 16 high-resolution Campaign 5 posters (Champurrado & Los Tacos for 2×3 ft Windows and Counter Sign Holders with 4-sided perimeter safe zones), 4 transparent 15"×4" 600 DPI Salsa Bar options featuring the pure 9×9 circular mascot logo, and clean 5"×7" / 7"×5" QR stickers for Customer Experience V2 (/clientes), Glossy STAFF Evaluation, and Vendor/Maintenance Check-In (/mantenimiento/registro), with 74.0 consolidated hours in November 2026'
        ]
    },
    {
        version: 'v2.27.1',
        date: '13-Nov-2026',
        titleEs: 'Optimización Serverless Vercel (< 5 MB) en Conciliar Delivery & Support Chat + Blindaje outputFileTracingExcludes',
        titleEn: 'Vercel Serverless Bundle Optimization (< 5 MB) for Delivery Reconciliation & Support Chat + outputFileTracingExcludes Guardrail',
        highlightsEs: [
            'Eliminación del rastreo comodín (wildcard trace) en lib/delivery-reconciliation.ts al remover la lectura dinámica de process.env.CHROME_DEVTOOLS_PORT_FILE y agregar cortocircuito en process.env.VERCEL, reduciendo los bundles descomprimidos de /api/cron/sync-delivery-reconciliation, /api/delivery-reconciliation, /api/delivery-reconciliation/quickbooks-journal y /api/support-chat de 931.97 MB a menos de 5 MB (muy por debajo del límite de 250 MB de Vercel)',
            'Blindaje permanente outputFileTracingExcludes en next.config.ts para /api/** evitando que carpetas operativas o de impresión (exports/, docs/, ordenes/, scripts/, data/, reports/, backups/, screenshots/) puedan incluirse en Funciones Serverless de Vercel, manteniendo intactos /api/web-preview, /api/notifications/*, /api/viele/* y /api/admin/reports, con 70.6 horas consolidadas en Noviembre 2026'
        ],
        highlightsEn: [
            'Eliminated Next.js/Turbopack wildcard file tracing in lib/delivery-reconciliation.ts by removing dynamic process.env.CHROME_DEVTOOLS_PORT_FILE reads and adding process.env.VERCEL short-circuit guards, reducing uncompressed Serverless Function bundles for /api/cron/sync-delivery-reconciliation, /api/delivery-reconciliation, /api/delivery-reconciliation/quickbooks-journal, and /api/support-chat from 931.97 MB to under 5 MB (well below Vercel\'s 250 MB limit)',
            'Added permanent outputFileTracingExcludes guardrails in next.config.ts for /api/** preventing offline folders (exports/, docs/, ordenes/, scripts/, data/, reports/, backups/, screenshots/) from ever being bundled into Serverless Functions while preserving /api/web-preview, /api/notifications/*, /api/viele/*, and /api/admin/reports, with 70.6 consolidated hours in November 2026'
        ]
    },
    {
        version: 'v2.27.0',
        date: '13-Nov-2026',
        titleEs: 'Conciliar Delivery 100% Automatizado en 3 Lotes + Exportar XLSX, AppSidebar Contraído & UX Móvil en los 8 Módulos de BottomTabBar, Operación 24/7 con Remote Agents y Suite Oficial de Stickers Imprimibles para las 15 Sucursales',
        titleEn: '100% Automated 3-Batch Delivery Reconciliation + XLSX Export, Default-Collapsed AppSidebar & Mobile UX Across All 8 BottomTabBar Modules, 24/7 Remote Agents Operations & Official 15-Store Print-Ready Signage Suite',
        highlightsEs: [
            'Conciliar Delivery Automatización Total por Cron en 3 Lotes + Exportación XLSX (/admin/conciliar-delivery, /api/cron/sync-delivery-reconciliation, /api/delivery-reconciliation y lib/delivery-reconciliation.ts): extracción primaria Uber Eats vía /manager/api/getNetSalesByOrder (settlementUUID) con fusión REFUND + COMPLETED que elimina errores HTTP 429 y domingos incompletos; persistencia cifrada AES-256-GCM y autorrenovación de sesión Grubhub en la nube; exportación nativa Excel .xlsx de 3 pestañas (Resumen, Cortes Semanales y Ordenes Detalle); retiro de carga manual CSV + filtro de UNASSIGNED_STORE vacía; y división del cron en 3 lotes escalonados (batch=1..3 a las 15:05, 15:15 y 15:25 UTC en vercel.json)',
            'Rediseño de AppSidebar (Grupos Cerrados por Defecto) y Adaptación Móvil (< lg) de los 8 Módulos Anclados en BottomTabBar (components/AppSidebar.tsx, BottomTabBar.tsx, ClientLayout.tsx, SupportChatWidget.tsx y 32 vistas): escritorio 100% intacto; grupos laterales contraídos al iniciar con auto-apertura de ruta activa/búsqueda e iconos móviles ampliados; barra inferior con safe-area-inset-bottom sin traslapar el chat de soporte; y experiencia móvil nativa en /inicio, /planificador (Día/Semana/Presupuesto móvil + envío por Email .ics, WhatsApp/SMS, Share nativo y PDF), /inspecciones, /ventas, /checklists, /actividades y /mis-horarios',
            'Infraestructura Cloud 24/7 desde Teléfono con Google Antigravity Remote Agents (commit 6a2c6f2d, AGENTS.md, .agents/skills/remote-cloud-ops/SKILL.md, npm run preflight:cloud y GitHub Actions CI) + Ratificación Exclusiva Vía 1 DoorDash Storefront (DPSD-5935): operación móvil en antigravity.google.com enlazada al repositorio oficial en GitHub, Vercel MCP (tacosgavilan) y candado estricto Supabase MCP (ywwwdcvgfculqmcfkihq con 194/194 tablas RLS activas)',
            'Suite Oficial de Señalética e Impresión 1:1 para las 15 Sucursales (exports/door-stickers-2026/*, exports/customer-experience-sticker-5x7/*, docs/letreros-service-dogs/* y docs/letreros-holiday-hours/*): 15 stickers de horarios de puerta 18"×5.5" con logo vectorial blanco exacto TACOS / Gavilan (CENTRAL y BROADWAY limpios y horas sin :00 en 15 PDFs 1:1 + 15 PNGs 300 DPI + Master PDF de 16 páginas), stickers 5.5"×7.0" 600 DPI de Service Dogs / No Pets y Holiday Hours, logo circular puro de puerta 9"×9" 600 DPI, stickers QR 5"×7" y 7"×5" de Experiencia del Cliente (/clientes) y 70.3 horas consolidadas en Noviembre 2026'
        ],
        highlightsEn: [
            '100% Automated 3-Batch Delivery Reconciliation Cron + Native XLSX Export (/admin/conciliar-delivery, /api/cron/sync-delivery-reconciliation, /api/delivery-reconciliation & lib/delivery-reconciliation.ts): primary Uber Eats order extraction via /manager/api/getNetSalesByOrder (settlementUUID) with REFUND + COMPLETED row merging eliminating HTTP 429 rate limits and incomplete Sundays; AES-256-GCM encrypted Grubhub cloud token persistence & auto-renewal; native 3-sheet .xlsx export (Summary, Weekly Cutoffs, Order Details); removal of manual CSV upload + empty UNASSIGNED_STORE suppression; and 3 staggered cron batches (batch=1..3 at 15:05, 15:15, and 15:25 UTC in vercel.json)',
            'Default-Collapsed AppSidebar & Full Mobile UX (< lg) Across All 8 BottomTabBar Pinned Modules (components/AppSidebar.tsx, BottomTabBar.tsx, ClientLayout.tsx, SupportChatWidget.tsx & 32 views): desktop preserved 100% intact; sidebar groups start collapsed with active-route/search auto-expand and enlarged mobile icons; safe-area BottomTabBar with zero SupportChatWidget overlap; and tailored mobile layouts across /inicio, /planificador (mobile Day/Week/Budget views + .ics Email, WhatsApp/SMS, native Share & PDF print dispatch), /inspecciones, /ventas, /checklists, /actividades, and /mis-horarios',
            '24/7 Phone-First Cloud Operations via Google Antigravity Remote Agents (commit 6a2c6f2d, AGENTS.md, .agents/skills/remote-cloud-ops/SKILL.md, npm run preflight:cloud & GitHub Actions CI) + Path 1 DoorDash Storefront Exclusive Ratification (DPSD-5935): mobile PWA workflow on antigravity.google.com wired to official GitHub production repository, Vercel MCP (tacosgavilan), and strict Supabase MCP project lock (ywwwdcvgfculqmcfkihq with 194/194 RLS-enabled public tables)',
            'Official 15-Store Print-Ready Door & QR Signage Suite (exports/door-stickers-2026/*, exports/customer-experience-sticker-5x7/*, docs/letreros-service-dogs/* & docs/letreros-holiday-hours/*): 15 branch-specific 18"×5.5" Business Hours door stickers with exact vector white TACOS / Gavilan lockup (clean CENTRAL & BROADWAY names and colon-free hours across 15 1:1 PDFs + 15 300 DPI PNGs + 16-page Master PDF), 5.5"×7.0" 600 DPI Service Dogs / No Pets and Holiday Hours stickers, 9"×9" 600 DPI pure circular door logo, 5"×7" & 7"×5" Customer Experience QR stickers (/clientes), and 70.3 consolidated hours in November 2026'
        ]
    },
    {
        version: 'v2.26.0',
        date: '13-Nov-2026',
        titleEs: 'Contabilidad Externa Wave P0/P1 Zero-Trust (8 Empresas + Cron 15m), Tacos Gavilan App Paridad V1↔V2 + OTP HMAC, Temporizador Digital Frijoles Cooper TFS4, Conciliar Delivery Selector Semana/Día + Puente Variación Exacta y Contestadora IA phone_v6',
        titleEn: 'External Accounting Wave P0/P1 Zero-Trust (8 Companies + 15m Cron), Tacos Gavilan App V1↔V2 Parity + HMAC OTP, Cooper TFS4 Digital Bean Timer, Delivery Reconciliation Week/Day Selector + Exact Variance Bridge & AI Receptionist phone_v6',
        highlightsEs: [
            'Contabilidad Externa Certificación Integral Step 0 + Wave P0 + Wave P1 (/admin/contabilidad-externa, /api/cron/sync-external-accounting y lib/external-accounting-*): revocación Zero-Trust de acceso anon/authenticated en las 24 tablas external_accounting_*, RPCs y bucket external-accounting-attachments, JWT HS256 con expiración real y lista blanca de 3 usuarios, OAuth HMAC y tokens cifrados, nuevo cron cada 15 minutos en vercel.json, paginación determinista >1,000 filas, carga firmada directa de PDFs hasta 15 MB y paridad 1:1 con QuickBooks Online ($0.00 de variación en Accrual y Cash Basis en las 8 empresas, restaurando WELLS FARGO en Govegu LLC a $218,530.34)',
            'Tacos Gavilan App Paridad V1↔V2 y Blindaje de Seguridad (com.tacosgavilan.mobile, /app, components/customer-app-v2/*, gavilan-app commit 3fd12cc y 20261112160000_harden_mobile_otp_and_rls.sql): protección de borde en middleware.ts y <ProtectedRoute> en /app, /app/v1, /app/v2 y /ordenar manteniendo públicas las páginas legales y /api/mobile/*; tabla app_mobile_otp_challenges con hash HMAC-SHA256, bloqueo al 5.º intento y búsqueda O(1) sin cuentas fantasma; cierre RLS anon en stores, customer_feedback y app_users (/api/stores y /api/feedback); y modularización de Versión 2 en 16 componentes conectada en vivo a /api/mobile/menu, favoritos, Camino 1 DoorDash Storefront, respaldo order.online e iluminación de Slides 1–5',
            'Tableta 2 de Cocina Trasera — Temporizador Digital Multicanal Cooper TFS4 (/inventory/preparador/bodega, BeanCookingTimerTFS4 y lib/bean-timer.ts, commit 817956c8) & Orden Diaria ("🤖 Sobrante Teórico"): reemplazo digital 1:1 del reloj físico Cooper-Atkins TFS4 en las 15 sucursales con 4 canales por color (T1–T4), 2 botones oficiales bloqueados de 1 toque (Frijoles de la Olla = 11:00 min y Frijoles Enteros = 12:00 min), alarma amplificada 3.4x con sidechain ducking y voz femenina oficial Kore ("Apagar Frijoles de la Olla" / "Apagar Frijoles Enteros") y bitácora en bean_cooking_logs; más renombrado bilingüe a "🤖 Sobrante Teórico" en /inventory/orders',
            'Conciliar Delivery Selector Semana/Día + Puente Contable Exacto + Auditoría CPA Ronda 2 (/admin/conciliar-delivery, commits fa45b3b3, 7f519ac2 y 2dd6fe30) & Contestadora IA phone_v6 (/admin/llamadas y lib/phone-agent.ts): soporte de prefijo Caviar (CAV), columna lado a lado contra Toast POS, desglose varianceBreakdown a $0.00 (incluyendo cancelled_paid_by_platform e impuestos reales), cuenta dinámica 11510/11520/11530, recálculo server-side recomputeJournalTotals y selector unificado Semana/Día; más pre-caché phone_v6 (118+ audios Kore en 15 tiendas), diferenciación Regular vs Super Quesadilla/Burrito + Torta Cubana, comparador multi-sucursal buildCrossStoreHoursComparison y 64.9 horas consolidadas en Noviembre 2026'
        ],
        highlightsEn: [
            'External Accounting End-to-End Step 0 + Wave P0 + Wave P1 Certification (/admin/contabilidad-externa, /api/cron/sync-external-accounting & lib/external-accounting-*): Zero-Trust revocation of direct anon/authenticated access across all 24 external_accounting_* tables, RPCs, and external-accounting-attachments bucket, strict HS256 JWT expiration + 3-user whitelist, HMAC OAuth state and encrypted tokens, new 15-minute sync cron in vercel.json, >1,000-row deterministic pagination, signed direct PDF uploads up to 15 MB, and 1:1 QuickBooks Online parity ($0.00 variance in Accrual and Cash Basis across all 8 companies, restoring Govegu LLC WELLS FARGO to $218,530.34)',
            'Tacos Gavilan App V1↔V2 Parity & Security Hardening (com.tacosgavilan.mobile, /app, components/customer-app-v2/*, gavilan-app commit 3fd12cc & 20261112160000_harden_mobile_otp_and_rls.sql): HS256 JWT edge protection in middleware.ts and <ProtectedRoute> across /app, /app/v1, /app/v2, and /ordenar while keeping legal pages and /api/mobile/* public; app_mobile_otp_challenges with HMAC-SHA256 hashing, 5-attempt lockout, and O(1) lookup with zero ghost accounts; locked-down anon RLS on stores, customer_feedback, and app_users (/api/stores and /api/feedback); and 16-module Version 2 refactor wired live to /api/mobile/menu, favorites, DoorDash Storefront Path 1, order.online fallback, and brightened Slides 1–5',
            'Back-Kitchen Tablet 2 — Cooper TFS4 Multi-Channel Digital Bean Timer (/inventory/preparador/bodega, BeanCookingTimerTFS4 & lib/bean-timer.ts, commit 817956c8) & Daily Order ("🤖 Theoretical Leftover"): 1:1 digital replacement for the physical Cooper-Atkins TFS4 timer across all 15 branches with 4 color-coded channels (T1–T4), 2 locked 1-tap official presets (Frijoles de la Olla = 11:00 min & Frijoles Enteros = 12:00 min), 3.4x high-gain alarm interleaved via sidechain ducking with official female Kore voice ("Apagar Frijoles de la Olla" / "Apagar Frijoles Enteros"), and bean_cooking_logs tracking; plus bilingual rename to "🤖 Theoretical Leftover" in /inventory/orders',
            'Delivery Reconciliation Week/Day Selector + Exact Variance Bridge + Round-2 CPA Hardening (/admin/conciliar-delivery, commits fa45b3b3, 7f519ac2 & 2dd6fe30) & AI Phone Receptionist phone_v6 (/admin/llamadas & lib/phone-agent.ts): Caviar (CAV) prefix matching, side-by-side Toast POS comparison, $0.00 varianceBreakdown bridge (including cancelled_paid_by_platform and real tax totals), dynamic 11510/11520/11530 platform accounts, server-side recomputeJournalTotals, and unified Week/Day selector; plus phone_v6 prewarm (118+ Kore clips across 15 stores), Regular vs Super Quesadilla/Burrito + Torta Cubana differentiation, buildCrossStoreHoursComparison, and 64.9 hours consolidated in November 2026'
        ]
    },
    {
        version: 'v2.25.0',
        date: '11-Nov-2026',
        titleEs: 'Orden Diaria Automática en las 15 Tiendas (auto_order_visible + Facturas QBO + Balance de Masas), Contestadora IA Blindada (Menú/Horarios en Vivo + Festivos + RLS + Voz Kore), Motor Descansos V30 Universal, Timer Manos Libres Slauson y Dominio/DNS Vercel + Cron 364 Correos',
        titleEn: '15-Store Automated Daily Order (auto_order_visible + QBO Invoices + Mass Balance), Hardened AI Phone Receptionist (Live Menu/Hours + Holidays + RLS + Kore Voice), Breaks V30 Universal Engine, Slauson Hands-Free Auto-Timer & Vercel Domain/DNS + 364-Email Audit Cron',
        highlightsEs: [
            'Orden Diaria Automática en las 15 Sucursales (/inventory/orders, lib/inventory/qb-shipped-reconciliation.ts, historical-mass-balance.ts y par-ideal-engine.ts): activación del modo auto_order_visible en las 15 tiendas para los 51 SKU bajo la regla "Físico Manda" (cálculo visible desde el primer instante donde el conteo físico del manager/asistente manda al 100% y los insumos no editados se respaldan con AUTO_CYCLE_V2), conciliación en vivo de facturas enviadas por La Bodega en QuickBooks Online (qb_invoice_number), Balance de Masas Histórico Causal en 19 SKU de autoservicio/salsabar, PAR Ideal de 4 semanas, preservación de ajustes manuales en Orden de Uniformes (commit 77ca976d) y validación sobre 330,945 tickets reales de Toast POS (1 Oct – 10 Nov)',
            'Contestadora IA Multi-Sucursal Blindada (/admin/llamadas, lib/phone-agent.ts, lib/phone-agent-access.ts, lib/phone-speech-format.ts y lib/holidays.ts): conexión en vivo al menú y precios reales en app_menu_cache, horarios reales corregidos por tienda, streaming PCM en tiempo real, saludo legal de California con opción Tecla 9, simulador ampliado a 30 escenarios en 6 categorías, motor perpetuo de días festivos/cierres tempranos, fonética natural de calles en las 15 sucursales, estabilidad acústica femenina Kore y migración RLS estricta en las 5 tablas phone_* aislando pruebas del simulador (source = twilio)',
            'Motor IA de Descansos V30 Universal (/descansos y lib/breaks-engine.ts, commits 1e09aefb y 377d5b62) & Order Ready / Preparador (commits 615edd6a, a3231125 y 60898372): aprendizaje aislado por empleado exacto (role::emp:<uuid>), desempate por estación real desde station_assignments (CUBRIR DESCANSOS primero), duración inmune a cambio de horario DST y ocultamiento total de empleados ausentes en tableta/timeline; más exclusión de recargas de Gift Cards, orden FIFO 1:1 con Toast KDS y Piloto Manos Libres con Timer Inteligente Adaptativo de Voz en Slauson (#7)',
            'Dominio tacosgavilan.com en Vercel (SPF + DMARC), Auditoría Automática Sabatina de 364 Correos de Empleados (commit e44d8598), Conciliar Delivery Cookie S2S Uber (commit 4effd926) y Escudo Web Anti-Spam V4 (v=118): transferencia completa del dominio desde GoDaddy a Vercel (renovado a 2028) con registros SPF/DMARC verificados, verificación SMTP buzón por buzón con cron todos los sábados (/api/cron/audit-employee-emails), aislamiento de cookie S2S por sucursal en Uber Eats, respeto de plataforma filtrada al sincronizar, Escudo Anti-Spam V4 en tacosgavilan.com y 53.5 horas consolidadas en Noviembre 2026'
        ],
        highlightsEn: [
            '15-Store Automated Daily Order (/inventory/orders, lib/inventory/qb-shipped-reconciliation.ts, historical-mass-balance.ts & par-ideal-engine.ts): enabled auto_order_visible mode across all 15 branches and 51 SKUs under the "Physical Count Wins" rule (upfront system-calculated leftover and QB order where any manager/assistant physical count takes 100% immediate precedence while untouched lines are backed by AUTO_CYCLE_V2), live Bodega QuickBooks Online shipped invoice reconciliation (qb_invoice_number), Causal Historical Mass-Balance Engine for 19 self-serve/salsabar SKUs, 4-week Ideal PAR engine, Uniforms Order manual adjustment preservation (commit 77ca976d), and validation across 330,945 Toast POS tickets (Oct 1 – Nov 10)',
            'Hardened Multi-Store AI Phone Receptionist (/admin/llamadas, lib/phone-agent.ts, lib/phone-agent-access.ts, lib/phone-speech-format.ts & lib/holidays.ts): live menu and price integration via app_menu_cache, corrected store weekly hours, real-time PCM audio streaming, California-compliant disclosure greeting with Key 9 live transfer, 30 simulator scenarios across 6 categories, perpetual holiday/early-close announcements, natural spoken street addresses across all 15 branches, locked warm female Kore voice acoustics, and strict RLS across all 5 phone_* tables isolating simulator tests (source = twilio)',
            'Breaks AI Engine V30 Universal (/descansos & lib/breaks-engine.ts, commits 1e09aefb & 377d5b62) & Order Ready / Preparador (commits 615edd6a, a3231125 & 60898372): exact employee-scoped learning (role::emp:<uuid>), real station tie-ranking from station_assignments (CUBRIR DESCANSOS first), DST-safe wall-clock duration, and complete hiding of absent employee rows from tablet/timeline; plus Gift Card reload exclusion, 1:1 Toast KDS FIFO fire ordering, and Hands-Free Smart Adaptive Voice Auto-Timer pilot in Slauson (#7)',
            'tacosgavilan.com Domain Transfer to Vercel (SPF + DMARC), Automated Saturday 364-Employee Email Audit Cron (commit e44d8598), Delivery S2S Uber Cookie Isolation (commit 4effd926) & Website Anti-Spam V4 Shield (v=118): completed full registrar transfer from GoDaddy to Vercel (renewed through 2028) with verified SPF/DMARC records, live SMTP mailbox verification with an automated Saturday afternoon cron (/api/cron/audit-employee-emails), per-store Uber Eats S2S cookie isolation, active-platform sync scoping, Website Anti-Spam Shield V4 on tacosgavilan.com, and 53.5 hours consolidated in November 2026'
        ]
    },
    {
        version: 'v2.24.0',
        date: '07-Nov-2026',
        titleEs: 'Nuevo Módulo Contestadora IA Multi-Sucursal (/admin/llamadas + Voz Kore), Conciliar Delivery Cruce Bidireccional + DoorDash Storefront (SF) + Cortes Grubhub Fin de Mes, Contabilidad Externa Conciliación Bancaria 1:1 (537 Sesiones) y Contabilidad 166/166',
        titleEn: 'New 15-Store AI Phone Receptionist Module (/admin/llamadas + Kore Voice), Delivery Reconciliation Bidirectional Cross-Check + DoorDash Storefront (SF) + Grubhub Month-End Split, External Accounting 1:1 Bank Reconcile (537 Sessions) & 166/166 Accounting Parity',
        highlightsEs: [
            'Nuevo Módulo Contestadora IA Multi-Sucursal (/admin/llamadas, lib/phone-agent.ts, /api/phone/* y PhoneCallbackAlertBanner.tsx): recepcionista telefónica con Inteligencia Artificial y voz neuronal Kore pre-cacheada en Supabase Storage (order-ready-tts) para las 15 sucursales (4 con línea fija Spectrum Business y 11 con celular Android AT&T), con Base de Conocimiento Editable en tiempo real, simulador interactivo con audio en vivo, nombres limpios de sucursales (Broadway y Central sin prefijo LA, preservando La Puente) y banner de recados prioritarios en tiempo real en /order-ready-board',
            'Módulo Conciliar Delivery Plataformas (/admin/conciliar-delivery y lib/delivery-reconciliation.ts): barra de Cruce Bidireccional de Órdenes (Toast POS ↔ Plataformas) en 4 tarjetas claras, desglose auditable de todas las órdenes incluidas dentro de cada Póliza QBO, sincronización en 2 fases para las 15 tiendas en Uber Eats, soporte de cortes divididos por cierre/inicio de mes en Grubhub (resolveGrubhubDistributionPeriod), e integración de /api/v1/transactions de DoorDash + órdenes DoorDash Storefront (prefijo SF) verificado al centavo en Hollywood #8 (AEBC0934 y SF 9178E925)',
            'Contabilidad Externa (/admin/contabilidad-externa, Fases 6–8 y Suite Reconcile 1:1 QBO) y Contabilidad / Cohesion (166/166): certificación de Fases 6–8 (ERP contable puro para las 8 empresas de Raquel, 20 reportes CPA con exportación .xlsx/.pdf y cola durable STORAGE_CLEANUP) y nueva Suite de Conciliación Bancaria 1:1 QuickBooks Online con las 537 sesiones históricas migradas y captura en vivo de Pagos y Depósitos hasta diferencia $0.00; más certificación 166/166 en Contabilidad y activación de la regla 12049 para Party Trays prepagados en West Covina y las 15 tiendas',
            'Tableta del Preparador (/inventory/preparador), Order Ready Board (/order-ready-board), Orden Diaria (/inventory/orders) y App Móvil Clientes: motor táctil de 0ms para uso con guantes y mica protectora, 3 botones fijos con tipografía ampliada y voz Kore ("Café pendiente, ¡ya está!", "Champurrado pendiente, ¡ya está!" y "Orden pendiente, ¡ya está!"), numberToSpanishWords (#909) y reparación de la orden #175 en español (&v=11), blindaje contra micro-cortes de Wi-Fi en captura de sobrantes, conexión del Camino 1 en App Clientes, cierre de Octubre 2026 (242.2 hrs) y apertura de Noviembre 2026 (28.6 hrs)'
        ],
        highlightsEn: [
            'New Multi-Store AI Phone Receptionist Module (/admin/llamadas, lib/phone-agent.ts, /api/phone/* & PhoneCallbackAlertBanner.tsx): AI telephone receptionist powered by pre-cached Kore neural voice in Supabase Storage (order-ready-tts) across all 15 branches (4 Spectrum Business landline stores and 11 AT&T Android wireless stores), featuring a live Editable Knowledge Base, interactive live-audio simulator, clean spoken branch names (Broadway and Central without LA prefix while preserving La Puente), and real-time priority callback alerts on /order-ready-board',
            'Delivery Platforms Reconciliation Module (/admin/conciliar-delivery & lib/delivery-reconciliation.ts): 4-card Bidirectional Order Cross-Check bar (Toast POS ↔ Platforms), full auditable table of orders included inside each QBO Journal Entry, 2-phase sync across all 15 Uber Eats stores, official Grubhub month-end/new-month split settlement handling (resolveGrubhubDistributionPeriod), and DoorDash /api/v1/transactions + DoorDash Storefront (SF prefix) matching verified penny-exact on Hollywood #8 (AEBC0934 and SF 9178E925)',
            'External Accounting (/admin/contabilidad-externa, Phases 6–8 & 1:1 QBO Reconcile Suite) & Accounting / Cohesion (166/166): certified Phases 6–8 (pure accounting ERP across Raquel\'s 8 companies, 20 CPA reports with native .xlsx/.pdf export, and durable STORAGE_CLEANUP queue) and launched the 1:1 QuickBooks Online Bank Reconciliation Suite with 537 migrated historical sessions and live in-reconcile Payment/Deposit capture to $0.00 difference; plus 166/166 packet certification and account 12049 prepaid Party Tray rule across West Covina and all 15 stores',
            'Preparador Kitchen Tablet (/inventory/preparador), Order Ready Board (/order-ready-board), Daily Order (/inventory/orders) & Customer Mobile App: 0ms glove/screen-protector touch engine, 3 enlarged voice callout buttons with Kore voice ("Café pendiente, ¡ya está!", "Champurrado pendiente, ¡ya está!", and "Orden pendiente, ¡ya está!"), numberToSpanishWords (#909) and Spanish order #175 repair (&v=11), walk-in cooler Wi-Fi drop resilience on leftover capture, Path 1 Storefront connection in Customer App, October 2026 closeout (242.2 hrs), and November 2026 report launch (28.6 hrs)'
        ]
    },
    {
        version: 'v2.23.0',
        date: '30-Oct-2026',
        titleEs: 'Nuevo Módulo Conciliar Delivery Plataformas (45/45 Cortes + #650DD + Pólizas QB + Cron), Contabilidad Externa Paridad 1:1 QBO + Subcuentas L1-L4 + Barra Lateral tg, TRAINING por Puesto + Asada Base, Preparador Solo Órdenes y Order Ready Kore v=8',
        titleEn: 'New Delivery Platforms Reconciliation Module (45/45 Payouts + #650DD + QB Journals + Cron), External Accounting 1:1 QBO Parity + L1-L4 Sub-Accounts + tg Left Rail, Role-Based TRAINING + Asada Base, Preparador Orders-Only & Order Ready Kore v=8',
        highlightsEs: [
            'Nuevo Módulo Conciliar Delivery Plataformas (/admin/conciliar-delivery, /api/delivery-reconciliation, /api/delivery-reconciliation/quickbooks-journal, /api/cron/sync-delivery-reconciliation y lib/delivery-reconciliation.ts): ingeniería inversa y sincronización en vivo de las 15 sucursales en DoorDash, Uber Eats (con cambio automático de cookie selectedRestaurant y orgUUID por tienda) y Grubhub (ciclo Martes–Lunes); conciliación 45/45 de cortes semanales ($215,432.02) y pólizas JournalEntry en QuickBooks Online; rastreo automático entre periodos para disputas descontadas en una semana y reembolsadas en otra (caso real Norwalk orden #650DD por $240.99); Cron Job automático en vercel.json; y activación de DoorDash Reporting API (Build access granted) y Drive v2 Sandbox',
            'Contabilidad Externa (/admin/contabilidad-externa, lib/external-accounting-ledger.ts y app/api/external-accounting/reports/route.ts): paridad 1:1 en Libro Mayor (Accrual & Cash Basis) corrigiendo signos de pasivo/capital y Unapplied Cash Payment Income con 0 discrepancias contra Intuit QBO; jerarquía multinivel de 4 niveles de subcuentas (L1–L4); modales de ancho completo (96vw); 49 claves bilingües adicionales en lib/i18n.tsx; y reproducción 1:1 de la barra lateral izquierda dinámica de QBO (Firm View vs Client View) con emblema corporativo tg (Tacos Gavilan)',
            'Módulo TRAINING (/training y /training/portal) y Tableta Preparador (/inventory/preparador): certificación automática para personal con >= 2 semanas de antigüedad, modelo de certificación por Puesto Operativo completo, consolidación de videos por Categoría Maestra usando Carne Asada como base, muteo del audio original del video para escuchar solo al tutor IA Orus, autenticación RONOS (/api/training/ronos-auth), envío por correo (/api/training/send-email) y OfficialCertificateView.tsx; más botón superior "Solo Órdenes" y divisor lateral retráctil en la tableta del Preparador',
            'Order Ready Board (/order-ready-board, lib/order-ready-tts.ts y lib/order-ready-filter.ts) & Cancelación WP Engine (tacosgavilan.com): eliminación de encabezados C2PA/doble WAV, auditoría STT ciega en inglés, calibración de entonación amable y calmada en voz Kore 3.8 (regenerando #1–#488 y #604 en ES/EN con cache-buster &v=8), exclusión automática de órdenes de Gift Cards; más cancelación definitiva de WP Engine, blindaje anti-spam contra agencias (TriFide Labs) en api/contact.js y 220.5 horas consolidadas en Octubre 2026 (Desarrollador del Sistema & IT en La Bodega)'
        ],
        highlightsEn: [
            'New Delivery Platforms Reconciliation Module (/admin/conciliar-delivery, /api/delivery-reconciliation, /api/delivery-reconciliation/quickbooks-journal, /api/cron/sync-delivery-reconciliation & lib/delivery-reconciliation.ts): reverse-engineered and live-synced all 15 branches across DoorDash, Uber Eats (with automatic selectedRestaurant cookie switching and per-store orgUUID), and Grubhub (Tuesday–Monday payout cycle); 45/45 weekly payout ($215,432.02) and QuickBooks Online JournalEntry matching; automated cross-payout dispute recovery tracking (verified on Norwalk order #650DD for $240.99); automated Cron Job in vercel.json; and DoorDash Reporting API (Build access granted) + Drive v2 Sandbox activation',
            'External Accounting (/admin/contabilidad-externa, lib/external-accounting-ledger.ts & app/api/external-accounting/reports/route.ts): 1:1 General Ledger parity (Accrual & Cash Basis) fixing liability/equity sign conventions and Unapplied Cash Payment Income with 0 discrepancies against Intuit QBO; 4-level sub-account hierarchy (L1–L4); 96vw full-width modals; 49 new bilingual i18n keys; and 1:1 dynamic QBO left navigation sidebar (Firm View vs Client View) featuring the tg (Tacos Gavilan) brand emblem',
            'TRAINING Module (/training & /training/portal) & Preparador Kitchen Tablet (/inventory/preparador): automated certification for active staff with >= 2 weeks tenure, full Job Role certification model, Master Category video consolidation using Carne Asada as the universal base, raw video audio muting so only the Orus AI tutor plays, RONOS auth (/api/training/ronos-auth), email dispatch (/api/training/send-email), and OfficialCertificateView.tsx; plus "Orders Only" fullscreen toggle and retractable divider handle on the Preparador tablet',
            'Order Ready Board (/order-ready-board, lib/order-ready-tts.ts & lib/order-ready-filter.ts) & WP Engine Cancellation (tacosgavilan.com): stripped C2PA/double-WAV headers, blind STT English voice audit, calm counter-tone calibration on Kore 3.8 (regenerating #1–#488 and #604 in ES/EN with &v=8 cache-busting), automatic Gift Card-only order exclusion; plus definitive WP Engine cancellation, TriFide Labs anti-spam hardening in api/contact.js, and 220.5 hours consolidated for October 2026 (System Developer & IT at La Bodega)'
        ]
    },
    {
        version: 'v2.22.0',
        date: '27-Oct-2026',
        titleEs: 'Nuevo Módulo TRAINING (Academia SOP 4 Días + 9 Videos + Voz Orus), Contabilidad Externa Lists QBO + Drill-Down Universal PDF/XLS, App Clientes Brand Standards + Mapa In-App y Order Ready 5.ª Plantilla Editable',
        titleEn: 'New TRAINING Module (4-Day SOP Academy + 9 Videos + Orus Voice), External Accounting QBO Lists + Universal Drill-Down PDF/XLS, Customer App Brand Standards + In-App Map & Order Ready 5th Editable Template',
        highlightsEs: [
            'Nuevo Módulo TRAINING — Academia SOP de Entrenamiento en 4 Días (/training, /training/portal, /api/training/* y lib/training-sop-catalog.ts): academia operativa por estación de trabajo (Cocina, Salón/Servicio, Drive-Thru y Liderazgo) conectada con las tareas reales del módulo Actividades, con 9 videos reales (.mp4) en Supabase Storage (training-media) y narración neuronal masculina paso a paso (voz Orus vía gemini-3.8-flash-lite-tts en ES/EN), gramajes oficiales de receta de Tacos Gavilan (Asada 6 oz, Aguacate 2.3 oz, Crema 1.5 oz, Torta con 0.6 oz de mayonesa y cero crema), programa estructurado de 4 días (Día 1 Videos y Quiz, Día 2 Práctica Guiada 5 repeticiones, Día 3 Cronómetro Autónomo de Velocidad, Día 4 Examen Final >= 90% y Certificado Oficial con folio) y portal temporal sin login mediante PIN/QR',
            'Contabilidad Externa Multi-Empresa (/admin/contabilidad-externa, /api/external-accounting/reports y lib/external-accounting-qbo-sync.ts): integración de las tablas maestras de Lists de QuickBooks Online (Classes, Locations, Categories, Payment Methods, Terms, Products & Services y Chart of Accounts), conexión en bloque de las 7 empresas activas de Raquel (excluyendo Chicken Taco Catering cancelada) y Ecosistema Universal de Reportes Desglosados (Drill-Down Transaction Report) al dar clic en cualquier renglón o monto de P&L, Balance Sheet (con Beginning/Ending Balance acumulado), Trial Balance, A/R & A/P Aging, Expenses by Vendor, Sales by Customer, General Ledger y Journal con impresión PDF y exportación Excel (.xls)',
            'App Móvil Clientes (/app, /app/v1, /app/v2, CustomerAppV2Pro.tsx y ClientLayout.tsx): detección síncrona en el primer render de ?fullscreen=1 y ?test=1 sin redirecciones, logotipo vectorial oficial TACOS Gavilan y paleta Pantone (Red 485 #DA291C, Orange 021 #FE5000, Yellow 123 #FFC72C) según Gavilan Brand Standards (1).pdf, retiro del botón Skip en el onboarding, idioma Inglés (EN) por defecto en todas las apps de clientes y modal interactivo de Google Maps integrado 1:1 dentro de la aplicación',
            'Order Ready Board (/order-ready-board y /api/order-ready/settings): incorporación de la 5.ª plantilla de anuncio libre para comedor (Aviso Comedor / Dining Room Notice) y editor modal para personalizar y guardar cualquiera de las 5 plantillas regenerando en vivo su audio Kore (gemini-3.8-flash-lite-tts), más auditoría de salud en vivo de Supabase y 202.8 horas de desarrollo e ingeniería consolidadas (Desarrollador del Sistema & IT en La Bodega, 1 al 27 de Octubre 2026)'
        ],
        highlightsEn: [
            'New TRAINING Module — 4-Day SOP Training Academy (/training, /training/portal, /api/training/* & lib/training-sop-catalog.ts): station-based SOP training academy (Kitchen, Dining Room/Service, Drive-Thru, and Leadership) synced with live Actividades tasks, featuring 9 real preparation videos (.mp4) in Supabase Storage (training-media) with step-by-step male neural voiceovers (Orus voice via gemini-3.8-flash-lite-tts in ES/EN), official Tacos Gavilan recipe portions (6 oz Asada, 2.3 oz Avocado, 1.5 oz Sour Cream, Torta with 0.6 oz mayo and zero sour cream), structured 4-day progression (Day 1 Video & Quiz, Day 2 Guided 5-Rep Practice, Day 3 Solo Speed Timer, Day 4 >= 90% Final Exam & Official Certificate), and temporary PIN/QR trainee portal',
            'Multi-Company External Accounting (/admin/contabilidad-externa, /api/external-accounting/reports & lib/external-accounting-qbo-sync.ts): integrated QuickBooks Online master Lists tables (Classes, Locations, Categories, Payment Methods, Terms, Products & Services, and Chart of Accounts), batch-connected all 7 active Raquel companies (excluding cancelled Chicken Taco Catering), and built the Universal Interactive Drill-Down Transaction Report across P&L, Balance Sheet (with cumulative Beginning/Ending Balance), Trial Balance, A/R & A/P Aging, Expenses by Vendor, Sales by Customer, General Ledger, and Journal with 1-click PDF print and Excel (.xls) export',
            'Customer Mobile App (/app, /app/v1, /app/v2, CustomerAppV2Pro.tsx & ClientLayout.tsx): synchronous first-render ?fullscreen=1 and ?test=1 detection without redirects, official TACOS Gavilan integrated vector wordmark and Pantone palette (Red 485 #DA291C, Orange 021 #FE5000, Yellow 123 #FFC72C) per Gavilan Brand Standards (1).pdf, removal of onboarding Skip button, English (EN) as default language across all customer apps, and 1:1 in-app interactive Google Maps modal',
            'Order Ready Board (/order-ready-board & /api/order-ready/settings): added a 5th custom dining room announcement preset (Dining Room Notice) and an inline template editor to customize and save all 5 presets with live Kore (gemini-3.8-flash-lite-tts) audio synthesis, plus live Supabase health telemetry audit and 202.8 system development & engineering hours consolidated (System Developer & IT at La Bodega, October 1–27, 2026)'
        ]
    },
    {
        version: 'v2.21.0',
        date: '26-Oct-2026',
        titleEs: 'Blindaje Ciberseguridad Zero-Downtime (99 Páginas + 38 APIs + RLS), Actividades Cambiar Persona & SL Cocina/Servicio, Order Ready 8 Anuncios Kore + v=3, Mantenimiento CCTV + Raquel, Blindaje Delivery 4 Candados y Descansos V29',
        titleEn: 'Zero-Downtime Cybersecurity Shield (99 Pages + 38 APIs + RLS), Actividades Change Person & SL Kitchen/Service, Order Ready 8 Kore Announcements + v=3, Maintenance CCTV + Raquel, Delivery 4 Locks & Breaks V29',
        highlightsEs: [
            'Blindaje Integral de Ciberseguridad Zero-Downtime (middleware.ts, ClientLayout.tsx, ProtectedRoute.tsx, lib/auth-server.ts y migración 20261026_zero_downtime_security_shield.sql): eliminación del 100% de vistas previas sin sesión en modo incógnito en los 80 módulos internos y protección de 38 rutas de API sin interrumpir los 19 enlaces públicos, kioscos QR, Smart TVs ni las 5 tabletas operativas de las 15 sucursales',
            'Módulo ACTIVIDADES y Planificador (AsignacionDiariaTab.tsx, lib/actividades-resolution.ts, /api/notifications/publish-schedule y /api/schedule/calendar, commit 51480d29): transferencia inmediata y autoguardado de actividades al usar "Cambiar Persona" en el Tablero Operativo, separación limpia de SL Cocina vs SL Servicio y paridad 100% de actividades en el Tablero Fullscreen (incluyendo SL PM Temperaturas/Daily Check y UBER en Slauson #7)',
            'Order Ready Board (/order-ready-board y lib/order-ready-tts.ts, commit 8ce0b4dd): regeneración de los 8 anuncios al comedor con la misma voz neuronal femenina Kore (gemini-3.8-flash-lite-tts, languageCode: es-US) de las 4,000 órdenes, más reparación fonética de 19 audios de órdenes (#164 EN "one six four" y #168 ES "ciento sesenta y ocho") con cache-buster &v=3',
            'Módulo Mantenimiento y Proveedores (/mantenimiento/registro, /admin/mantenimiento, /api/mantenimiento y lib/maintenance-email.ts, commit bd784f24): selector dinámico de encargados en turno conectado en vivo al Planificador y Horarios (?shift_leaders=1 en Paso 7 y edición del Admin), protocolo de servicio nocturno sin firma con verificación por cámaras CCTV y correo automático a raquel@tacosgavilan.com al completar los 7 pasos',
            'Blindaje Delivery (4 candados definitivos con persistencia en localStorage teg_delivery_sticky_audits_v1_{storeId} protegida en lib/tablet-cache-cleaner.ts para que ninguna orden entregada vuelva a aparecer) y Motor IA de Descansos V29 (/descansos y lib/breaks-engine.ts, aplicando en vivo en Supabase 481 patrones aprendidos y 121 turnos activos del 27 Oct al 1 Nov en Slauson #7)',
            'App Móvil Clientes V2 Pro (CustomerAppV2Pro.tsx: corrección de capa Hero en Home, imagen oficial de tacosgavilan.com en Paso 5 e iluminación en portada 01/05), Viele & Sons (5 capas de resiliencia en la nube, commit 48f30353), Filtro Anti-Spam B2B y blindaje de endpoints en tacosgavilan.com, respaldo en vivo en OneDrive + Google Drive Cloud-Only (+10.69 GB libres) y 197.6 horas de desarrollo e ingeniería consolidadas (Desarrollador del Sistema & IT en La Bodega, 1 al 26 de Octubre 2026)'
        ],
        highlightsEn: [
            'Zero-Downtime Cybersecurity Shield (middleware.ts, ClientLayout.tsx, ProtectedRoute.tsx, lib/auth-server.ts & migration 20261026_zero_downtime_security_shield.sql): eliminated 100% of incognito unauthenticated previews across all 80 internal modules and hardened 38 API routes without interrupting any of the 19 public links, QR kiosks, Smart TVs, or the 5 store tablets across all 15 branches',
            'ACTIVIDADES Module & Planner (AsignacionDiariaTab.tsx, lib/actividades-resolution.ts, /api/notifications/publish-schedule & /api/schedule/calendar, commit 51480d29): instant activity transfer and auto-save when selecting "Change Person" on the Operational Board, clean separation of SL Kitchen vs SL Service, and 100% Fullscreen Board parity (including SL PM Temperatures/Daily Check and UBER at Slauson #7)',
            'Order Ready Board (/order-ready-board & lib/order-ready-tts.ts, commit 8ce0b4dd): regenerated all 8 dining room announcements with the exact same female neural Kore voice (gemini-3.8-flash-lite-tts, languageCode: es-US) used across the 4,000 order clips, plus phonetic repair of 19 order WAV files (#164 EN "one six four" and #168 ES "ciento sesenta y ocho") with &v=3 cache-busting',
            'Maintenance & Service Providers (/mantenimiento/registro, /admin/mantenimiento, /api/mantenimiento & lib/maintenance-email.ts, commit bd784f24): dynamic on-duty shift leader selector synced live with Planner and Schedules (?shift_leaders=1 in Step 7 and Admin Edit Modal), overnight unattended service CCTV verification notice, and automatic executive email dispatch to raquel@tacosgavilan.com upon completing all 7 steps',
            'Blindaje Delivery (4 permanent safeguards with localStorage sticky audit persistence teg_delivery_sticky_audits_v1_{storeId} whitelisted in lib/tablet-cache-cleaner.ts so delivered orders never reappear) and Breaks AI Engine V29 (/descansos & lib/breaks-engine.ts, applying 481 learned patterns and 121 active shifts for Oct 27 – Nov 1 live in Supabase at Slauson #7)',
            'Customer Mobile App V2 Pro (CustomerAppV2Pro.tsx: Home Hero background layer fix, official tacosgavilan.com Hero image on Step 5, and brightened Slide 1 01/05 cover), Viele & Sons (5-layer cloud connection hardening, commit 48f30353), B2B Spam Filter & endpoint hardening on tacosgavilan.com, live OneDrive Disaster Recovery + Google Drive Cloud-Only streaming (+10.69 GB freed), and 197.6 system development & engineering hours consolidated (System Developer & IT at La Bodega, October 1–26, 2026)'
        ]
    },
    {
        version: 'v2.20.0',
        date: '24-Oct-2026',
        titleEs: 'Contabilidad Externa Sync Bidireccional QBO V3 & Vista Previa Total, App Clientes V1/V2 OTP por Correo Real & Home Limpio, Web Ranking Mensual Automático & Mapa Tesla y Mantenimiento Directorio Real + GPS',
        titleEn: 'External Accounting Live Bidirectional QBO V3 Sync & Universal Preview, Customer App V1/V2 Live Email OTP & Clean Home, Web Monthly Sales Store Ranking & Tesla Map & Maintenance Live Vendor Directory + GPS',
        highlightsEs: [
            'Contabilidad Externa Multi-Empresa (/admin/contabilidad-externa, lib/external-accounting-qbo-sync.ts y /api/external-accounting): sincronización bidireccional en vivo con Intuit QuickBooks Online V3 (creación, edición y eliminación con SyncToken en las 8 compañías), rediseño institucional Cero Ruido con Registro Bancario de 2 líneas (QBO 2-Line Bank Register), captura rápida en línea, desglose Split, impresión PDF contable en ventana limpia y Modal de Vista Previa Oficial al dar clic en cualquier elemento de todas las pestañas con botones de Imprimir, Editar y Eliminar con doble confirmación',
            'App Móvil Clientes (/app, /app/v1, /app/v2, CustomerAppV2Pro.tsx, gavilan-app y lib/mobile-auth-email.ts): apertura directa en 1 toque de la sucursal seleccionada sobre order.online al pulsar Menu en V1 y V2, autenticación y registro real por Correo Electrónico con código OTP de 6 dígitos enviado en vivo vía Gmail/Supabase (/api/mobile/auth/send-otp, /api/mobile/auth/verify-otp y /api/mobile/user/profile), política estricta Cero Emojis, retiro de elementos ficticios (Fast-Pass QR), logo oficial con aro blanco idéntico a la web y rediseño limpio sin amontonamiento en Home de V2',
            'Sitio Web tacosgavilan.com (v112–v117): ordenamiento automático mensual de las 15 sucursales de mayor a menor venta conectado en vivo a Supabase (homologado con el módulo VENTAS), adaptación proporcional del mapa interactivo y fitBounds para pantallas de Tesla y cualquier dispositivo, geolocalización Find Me de 3 capas con tarjeta Obsidian & Gold, correo oficial support@tacosgavilan.com con envío real Gmail OAuth2 (/api/contact), pestañas en Gotham Ultra amarillo, Taco de Cabeza Opción 5 en 4K y leyenda "Auténtica Comida Mexicana / Authentic Mexican Food"',
            'Módulo Mantenimiento y Proveedores (/mantenimiento/registro, /admin/mantenimiento y /api/mantenimiento?directory=1): sugerencias rápidas en el Paso 2 alimentadas dinámicamente del historial real de empresas y técnicos que han dado servicio en las tiendas (autocompletando empresa, técnico, teléfono y categoría en 1 toque), tarjeta de bienvenida explicativa con el logo oficial de Tacos Gavilan y lema "¡Ya está!" sin duplicaciones, y selección híbrida en el Paso 1 (GPS automático + selector manual en respaldo mutuo)',
            'Módulo Contabilidad Cohesion (/contabilidad): apertura automática de la semana anterior completa (Lunes a Domingo) exclusivamente al entrar al módulo en día lunes (getDay() === 1 en horario de Los Ángeles), y consolidación de 187.7 horas de ingeniería (Desarrollador del Sistema & IT en La Bodega) (1 al 24 de Octubre 2026)'
        ],
        highlightsEn: [
            'Multi-Company External Accounting (/admin/contabilidad-externa, lib/external-accounting-qbo-sync.ts & /api/external-accounting): live bidirectional Intuit QuickBooks Online V3 synchronization (create, edit, and delete with SyncToken across all 8 companies), zero-noise institutional UI with QBO 2-Line Bank Register, Inline Quick-Add, Split Breakdown, dedicated clean-window PDF print engine, and Universal Click-to-Preview Modal across every tab with Print, Edit, and two-step confirmed Delete actions',
            'Customer Mobile App (/app, /app/v1, /app/v2, CustomerAppV2Pro.tsx, gavilan-app & lib/mobile-auth-email.ts): 1-tap direct order.online launch for the active store from the Menu tab in both V1 and V2, live 6-digit Email OTP sign-in and profile persistence via Gmail/Supabase (/api/mobile/auth/send-otp, /api/mobile/auth/verify-otp, and /api/mobile/user/profile), strict Zero-Emoji policy, removal of mock elements (Fast-Pass QR), unified white-ring website logo, and decluttered V2 Home screen layout',
            'tacosgavilan.com Website (v112–v117): automatic monthly ordering of all 15 branches from highest to lowest sales synced live with Supabase (matching the VENTAS module), proportional interactive map and fitBounds scaling for Tesla vehicle displays and all viewports, 3-tier Find Me geolocation with Obsidian & Gold store popup cards, live support@tacosgavilan.com Gmail OAuth2 dispatch (/api/contact), Gotham Ultra brand-yellow category tabs, 4K Cabeza Taco Option 5, and "Authentic Mexican Food / Auténtica Comida Mexicana" header tag',
            'Maintenance & Service Providers (/mantenimiento/registro, /admin/mantenimiento & /api/mantenimiento?directory=1): dynamic Step 2 quick-suggestion chips powered by real historical service companies and technicians per store (auto-filling company, technician, phone, and category in 1 tap), onboarding welcome banner with the official Tacos Gavilan logo and "¡Ya está!" motto without visual duplication, and Step 1 mutual-fallback hybrid GPS + manual branch selection',
            'Cohesion Accounting Module (/contabilidad): automatic full prior-week loading (Monday–Sunday) when opening the module on Mondays (getDay() === 1 in Los Angeles time), and 187.7 engineering hours (System Developer & IT at La Bodega) consolidated (October 1–24, 2026)'
        ]
    },
    {
        version: 'v2.19.0',
        date: '23-Oct-2026',
        titleEs: 'Contabilidad Externa (8 Empresas QBO), Crear Bills Viele & Sons (Wholesail + Cron 4PM), App Clientes V2 Pro & order.online, Erradicación Tormenta Realtime (-99.8%) y Basecamp (-30.5 GB) y Menú Web 4K',
        titleEn: 'External Accounting (8 QBO Companies), Viele & Sons Bills (Wholesail + 4PM Cron), Customer App V2 Pro & order.online, Realtime Storm Eradication (-99.8%), Basecamp (-30.5 GB) & 4K Web Menu',
        highlightsEs: [
            'Nuevo Módulo "Contabilidad Externa" (/admin/contabilidad-externa, /api/external-accounting y /api/external-accounting/reports): extracción histórica completa desde Intuit QuickBooks Online y sembrado en Supabase de las 8 compañías contables manejadas por Raquel Velasquez (Raquel Accounting, 7947 Downey Plaza LLC, Canasty Financial, LLC, Chicken Taco Catering LLC, Elveze LLC, Govegu LLC, Gutierrez Financial y TEG Holdings Inc) con catálogo de cuentas, terceros, transacciones y 12 reportes financieros oficiales, protegido con lista blanca estricta para Dirección Financiera y Sistema de Monitoreo',
            'Módulo Crear Bills — Nuevo Submódulo "Viele & Sons (Wholesail)" (/admin/crear-bills, lib/viele-wholesail-bills.ts, /api/quickbooks/viele-bills y /api/cron/sync-viele-bills): sincronización de las 15 sucursales desde Wholesail y ClearNine para capturar las 3 facturas semanales por tienda (1. Sodas BIB Wxxxxxx → 50001 Beverages, 2. Insumos Generales Wxxxxxx → 53050 Restaurant Supplies con split automático en 2 líneas para Cloro 3BLEA $12.01 hacia 51170 Janitorial Supplies, y 3. Químicos Imperial Chemical 50xxxxx → 51170 Janitorial Supplies), auditado contra 486 Bills históricos en QBO ($499,049.31), filtro de /FUEL y cron diario a las 4:00 PM Los Ángeles',
            'Order Ready Board, Basecamp y Supabase (commits 0dfc0358 y 17b01427): erradicación definitiva de la tormenta de 30.31 millones de mensajes Realtime mediante 5 capas de protección (items_summary canónico determinista, trigger anti-no-op JSONB, candado distribuido por tienda y canales aislados, reduciendo el tráfico en 99.77%) y liberación de 30.53 GB en Supabase Storage tras purgar 166,509 adjuntos duplicados de Basecamp y blindar lib/basecamp-api.ts',
            'App Móvil Clientes (/app, /app/v1, /app/v2 y gavilan-app): lanzamiento de la "Versión 2" (CustomerAppV2Pro.tsx) con 5 historias verticales, inicio de sesión multi-plataforma (Apple, Google, Facebook, SMS OTP y Correo), envoltura nativa de order.online para las 15 sucursales, modo TEST FULLSCREEN y homologación de los 15 nombres canónicos de tienda',
            'Sitio Web tacosgavilan.com: actualización de las 23 fotografías del menú en calidad 4K de estudio sobre fondo negro #000000 (incluyendo los 8 tacos alineados en tortilla completa y Taco de Lengua bicolor al vapor), Hero original completo sin recortes, logo oficial con círculo blanco al doble de tamaño y carrusel interactivo bidireccional infinito en iOS Safari',
            'Contabilidad (paso dedicado refundBusinessDate para reembolsos de fechas cruzadas en Rialto, commit 005bfc71), Motor Táctil Ultra-Sensible con sesión de 10 min en las 5 tabletas, Zoom Táctil (100%–250%) en Actividades, auto-scroll al módulo activo en AppSidebar y 173.6 horas de ingeniería (Desarrollador del Sistema & IT en La Bodega) consolidadas (1 al 23 de Octubre 2026)'
        ],
        highlightsEn: [
            'New "External Accounting" Module (/admin/contabilidad-externa, /api/external-accounting & /api/external-accounting/reports): complete historical extraction from Intuit QuickBooks Online and Supabase seeding across all 8 companies managed by Raquel Velasquez (Raquel Accounting, 7947 Downey Plaza LLC, Canasty Financial, LLC, Chicken Taco Catering LLC, Elveze LLC, Govegu LLC, Gutierrez Financial, and TEG Holdings Inc) including Chart of Accounts, entities, transactions, and 12 official financial reports per company, protected by a strict email whitelist for Executive Finance and Monitoring System',
            'Crear Bills Module — New "Viele & Sons (Wholesail)" Submodule (/admin/crear-bills, lib/viele-wholesail-bills.ts, /api/quickbooks/viele-bills & /api/cron/sync-viele-bills): 15-store synchronization across Wholesail and ClearNine capturing all 3 weekly invoices per branch (1. Sodas BIB Wxxxxxx → 50001 Beverages, 2. General Supplies Wxxxxxx → 53050 Restaurant Supplies with automatic 2-line split for Bleach 3BLEA $12.01 into 51170 Janitorial Supplies, and 3. Imperial Chemical 50xxxxx → 51170 Janitorial Supplies), audited against 486 historical QBO bills ($499,049.31), /FUEL exclusion, and daily 4:00 PM Los Angeles cron',
            'Order Ready Board, Basecamp & Supabase (commits 0dfc0358 & 17b01427): eradicated the 30.31M Realtime message storm via 5 protection layers (deterministic canonical items_summary, JSONB no-op trigger suppression, per-store distributed sync leases, and store-scoped channels, cutting traffic by 99.77%) and freed 30.53 GB in Supabase Storage by purging 166,509 duplicate Basecamp attachments and hardening lib/basecamp-api.ts',
            'Customer Mobile App (/app, /app/v1, /app/v2 & gavilan-app): launched "Version 2" (CustomerAppV2Pro.tsx) with 5 vertical stories, multi-platform sign-in (Apple, Google, Facebook, SMS OTP, and Email), native order.online wrapper across all 15 branches, TEST FULLSCREEN mode, and canonical 15-store naming alignment',
            'tacosgavilan.com Website: upgraded all 23 menu photos to 4K studio quality on pure black #000000 cards (including all 8 tacos aligned on full double tortillas and steamed two-tone Lengua Taco), uncropped original Hero banner, 2x white-ring official logo, and touch-draggable bidirectional infinite carousel on iOS Safari',
            'Accounting (dedicated refundBusinessDate cross-date refund sweep in Rialto, commit 005bfc71), Ultra-Responsive Touch Engine with 10-min timeout across all 5 tablets, Touch Zoom (100%–250%) in Actividades, AppSidebar active-item auto-scroll, and 173.6 engineering hours (System Developer & IT at La Bodega) consolidated (October 1–23, 2026)'
        ]
    },
    {
        version: 'v2.18.0',
        date: '20-Oct-2026',
        titleEs: 'Actividades 200 Nombres Cortos & Mapa Físico 15 Tiendas, Gavilan POS 13.48M Unidades (Bebidas M/L & Cero Emojis), Descansos IA V28, Blindaje Delivery Anti-Regresión, Order Ready <1s y Supabase 156 Tablas RLS',
        titleEn: 'Actividades 200 Short Names & 15-Store Physical Map, Gavilan POS 13.48M Units (M/L Drinks & Zero Emojis), Breaks AI V28, Delivery Shield Anti-Regression, Order Ready <1s & 156-Table Supabase RLS',
        highlightsEs: [
            'Módulo ACTIVIDADES (/actividades y AsignacionDiariaTab.tsx): formalización de las 200 actividades en Supabase (140 Catálogo + 60 Roles) con Nombres Cortos ejecutivos (2–5 palabras) y Descripciones Detalladas desplegables alineadas 100% con Orden Diaria y Orden de Líquidos, resolución de los 7 hallazgos de expansión a las 15 sucursales preservando el 100% de las asignaciones del mánager (5,543 filas verificadas), Tablero Operativo 100vw × 100dvh exclusivo para el mapa físico de estaciones (sin cuadros de Liderazgo ni Extra) y botón "☀️ Despertar Tableta" visible únicamente cuando las 5 tabletas están dormidas',
            'Gavilan POS (/gavilan-pos y CashierRegister.tsx): pantalla de caja basada en 13.48 millones de unidades vendidas (27,792 tickets + 5,235 días-tienda de PMIX en For Here, To Go y Drive-Thru), Estación de Bebidas reorganizada con selectores limpios "M" y "L" sin ruido visual, política Cero Emojis, jerarquía tipográfica anti-fatiga y motor universal de Pago Dividido y Múltiples Métodos de Pago (Split Payment / Multi-Tender con Efectivo, Tarjeta, Gift Card y EBT CalFresh RMP)',
            'Motor IA de Descansos V28 (/descansos y lib/breaks-engine.ts, commit af086eee): calibración sobre 773 turnos auditados y 477 patrones limpios de Jesús en Slauson #7 con escalera de relevos de almuerzo de 30 minutos (30-min lunch relay ladder), reserva de ventana final, precisión de cohorte de líderes y retiro del botón redundante "⚡ Recalcular IA"',
            'Blindaje Delivery (/admin/blindaje-delivery/empaque y lib/delivery-armor.ts): candado monótono definitivo que impide que una orden entregada (HANDED_OFF) regrese a estatus EMPACANDO, y protección anti-parpadeo ante paginación parcial de Toast API (/orders/v2/ordersBulk) para que las órdenes activas nunca desaparezcan de la pantalla',
            'Order Ready Board (/order-ready-board, /api/order-ready/call y lib/order-ready-tts.ts): aislamiento de canal por petición para evitar pérdida de locución nocturna en toques simultáneos (<1 segundo entre órdenes) y auditoría/reparación de los 4,000 archivos WAV Kore en Supabase Storage (regenerando los 15 clips corruptos)',
            'Seguridad Supabase Zero-Downtime en las 156 tablas (0 alertas 0013/0008 en Security Advisor), tarjetas inferiores de descarga CSV en TEG Assistant AI y 146.2 horas de ingeniería (Desarrollador del Sistema & IT en La Bodega) consolidadas (1 al 20 de Octubre 2026)'
        ],
        highlightsEn: [
            'ACTIVIDADES Module (/actividades & AsignacionDiariaTab.tsx): standardized all 200 Supabase activities (140 Catalog + 60 Roles) with 2–5 word executive Short Names and expandable Detailed Descriptions aligned 100% with Daily Order and Liquids Order catalogs, resolved all 7 15-store expansion findings while preserving 100% of manual manager assignments (5,543 verified rows), full-screen 100vw × 100dvh Operational Board rendering strictly the physical station map (no Leadership or Extra boxes), and "☀️ Wake Up Tablet" button shown only when the 5 store tablets are asleep',
            'Gavilan POS (/gavilan-pos & CashierRegister.tsx): cashier register screen engineered from 13.48 million units sold (27,792 tickets + 5,235 store-days of PMIX across For Here, To Go, and Drive-Thru), reorganized Drink Station with clean "M" and "L" selectors, strict Zero-Emoji Policy, anti-fatigue typography, and universal Split Payment & Multi-Tender engine (Cash, Card, Gift Card, and CalFresh RMP EBT)',
            'Breaks AI Engine V28 (/descansos & lib/breaks-engine.ts, commit af086eee): calibrated across 773 audited shifts and 477 clean manager patterns from Jesús at Slauson #7 featuring a 30-minute lunch relay ladder, tail-window reservation, leader cohort precision, and removal of the redundant "⚡ Recalculate AI" button',
            'Blindaje Delivery (/admin/blindaje-delivery/empaque & lib/delivery-armor.ts): strict monotonic state lock preventing delivered (HANDED_OFF) orders from ever regressing to PACKING, plus anti-flicker cache protection when Toast API bulk pagination (/orders/v2/ordersBulk) partially times out on Page 2+',
            'Order Ready Board (/order-ready-board, /api/order-ready/call & lib/order-ready-tts.ts): per-request broadcast isolation preventing late-night missed callouts on sub-second concurrent bumps (<1s apart) and forensic audit/repair of all 4,000 Kore WAV clips in Supabase Storage (regenerating all 15 corrupted clips)',
            '156-table Supabase Zero-Downtime RLS hardening (0 Security Advisor 0013/0008 warnings), bottom CSV download cards in TEG Assistant AI, and 146.2 engineering hours (System Developer & IT at La Bodega) consolidated (October 1–20, 2026)'
        ]
    },
    {
        version: 'v2.17.0',
        date: '19-Oct-2026',
        titleEs: 'Auto-Reconfiguración 24/7 en 5 Tabletas & Modal Despertar 3h, Estabilización Integral ACTIVIDADES (A01–A26), Voceo Café & Champurrado, Asistente IA Tablas 42 Semanas + CSV y Etiqueta Salsa 5oz Cilíndrica',
        titleEn: '5-Tablet 24/7 Auto-Reconfig & 3h Wake Modal, Full ACTIVIDADES Stabilization (A01–A26), Café & Champurrado Voice Callouts, TEG Assistant 42-Week Tables + CSV & 5oz Cylindrical Label',
        highlightsEs: [
            'Sistema de Reconfiguración Automática 24/7, Renovación Silenciosa de Sesión y Modal "☀️ Despertar Tableta" (tras 3 horas de inactividad) en las 5 tabletas operativas de tienda (Cocina Trasera/Bodega, Proyección de Carnes + Llamadas, Blindaje Delivery, Descansos y Actividades/Asignación Diaria + Order Ready Board) con lib/tablet-cache-cleaner.ts y /api/auth/refresh',
            'Estabilización Integral y Blindaje Transaccional del Módulo ACTIVIDADES (Hallazgos A01–A26 + 58/58 pruebas en vivo): endurecimiento de políticas RLS en station_assignments y checklist_completions, revocación de permisos EXECUTE a anon en RPCs SECURITY DEFINER, corte operativo multitienda de las 06:00 AM y resolución de conflictos 409 entre AM+PM vs AM/PM',
            'Preparador KDS y Order Ready Board (commit d6ce9138): botones táctiles "☕ Café" y "☕ Champurrado" en la tableta del Preparador con transmisión silenciosa en tiempo real hacia la PC del Manager y locuciones WAV neuronales ("Café pendiente ya está listo" y "Champurrado pendiente ya está listo")',
            'TEG Assistant AI (lib/chat-tools.ts, app/api/support-chat/route.ts y SupportChatWidget.tsx): corrección de uniones SQL en store_id (8/8 pruebas en vivo), renderizado completo sin truncamiento de tablas grandes de 5 y 42 semanas y botón garantizado "⬇️ Descargar CSV (Excel)"',
            'Módulo Sitio Web (/nueva-web): barra superior de filtros homologada 1:1 con VENTAS, paginación completa en Supabase sin límite de 1,000 filas y gestión de activación de DoorDash Storefront API (Business ID: 137616)',
            'Ingeniería de Etiqueta Botella de Salsa Picante 5 fl. oz. ("Versión Dueño" por desenrollado cilíndrico sin acento en "Gavilan" y texto de ingredientes negro puro #000000 para impresora Epson 3840 en Imprimir_Prueba_1a1_Tacos_Gavilan_5oz_Carta.pdf) y auditoría contable de Orden Abierta #512 vs Cohesion'
        ],
        highlightsEn: [
            '24/7 Automatic Daily Reconfiguration, Silent Session Renewal & 3-Hour Inactivity "☀️ Wake Up Tablet" Modal across all 5 store tablets (Back Kitchen/Bodega, Meat Projection + Callouts, Delivery Shield, Breaks, and Daily Activities/Assignments + Order Ready Board) via lib/tablet-cache-cleaner.ts and /api/auth/refresh',
            'Full Stabilization & Transactional Hardening of the ACTIVIDADES Module (Findings A01–A26 + 58/58 live tests passed): hardened RLS policies on station_assignments and checklist_completions, revoked anon EXECUTE on SECURITY DEFINER RPCs, unified multi-store 06:00 AM boundaries, and eliminated false-positive 409 Conflicts between AM+PM and single-shift revisions',
            'Prep Line KDS & Order Ready Board (commit d6ce9138): touch buttons for "☕ Café" and "☕ Champurrado" on the Prep Line tablet routed silently in real time to the Manager PC with neural WAV callouts ("Café pendiente ya está listo" and "Champurrado pendiente ya está listo")',
            'TEG Assistant AI (lib/chat-tools.ts, app/api/support-chat/route.ts & SupportChatWidget.tsx): fixed store_id SQL join types (8/8 live tests passed), full untruncated rendering for 5-week and 42-week store sales tables, and guaranteed "⬇️ Download CSV (Excel)" button',
            'Website Module (/nueva-web): filter bar aligned 1:1 with the VENTAS module, full uncapped Supabase pagination (>1,000 rows), and DoorDash Storefront API activation request (Business ID: 137616)',
            '5 fl. oz. Hot Sauce Bottle Label Engineering ("Owner\'s Choice" via cylindrical unwrapping, accent-free "Gavilan", and pure black #000000 ingredients text for Epson 3840 inkjet printing in Imprimir_Prueba_1a1_Tacos_Gavilan_5oz_Carta.pdf) and Open Order #512 Cohesion accounting audit'
        ]
    },
    {
        version: 'v2.16.0',
        date: '17-Oct-2026',
        titleEs: 'Motor IA Descansos V27 (48 Días Slauson), RONOS Ponchadas en Vivo & Nómina Limpia, Mantenimiento 8 Escenarios Sin Marcas, Menu 2 Carrito v3 + Storefront API, Blindaje Delivery #975 y Reorganización de 6 Categorías',
        titleEn: 'Breaks AI Engine V27 (48-Day Slauson Backtest), RONOS Live Punches & Clean Payroll, Brand-Free Maintenance 8 Scenarios, Menu 2 Cart v3 + Storefront API, Blindaje Delivery #975 & 6-Category Reorganization',
        highlightsEs: [
            'Motor IA de Descansos V27 (lib/breaks-engine.ts y /descansos): aprendizaje calibrado sobre movimientos manuales del mánager en Slauson #7 respetando horas pico, límites de turno, 5ª hora de California y segundo lunch en turnos extendidos (validado con 48 días reales de Septiembre y Octubre 2026 en Slauson + 379 simulaciones en las 15 sucursales)',
            'RONOS en Vivo y Conciliación de Nómina (/admin/ronos): sincronización en tiempo real de las ponchadas de hoy en las 16 ubicaciones (StoreAttendanceTab.tsx) y depuración de la pestaña Nómina (PayrollReconciliationTab.tsx y lib/payroll-reconciliation.ts) eliminando filas vacías (0.00h / "No disponible") y cuentas "Manager Default"',
            'Mantenimiento y Proveedores (/mantenimiento/registro y /admin/mantenimiento): eliminación total de marcas comerciales en sugerencias rápidas e integración de 8 mejoras técnicas y 8 escenarios operativos reales (La Bodega, garantías, seguimiento multi-visita, emergencias y firmas táctiles)',
            'App Móvil Clientes Menu 2 + DoorDash Storefront API (/app y gavilan-app): carrito v3 aislado por sucursal con identidad determinista lineId, validación de precios en servidor, límite de peticiones y contrato estricto order_session (15/15 pruebas runtime y 801/801 aserciones de cumplimiento)',
            'Blindaje Delivery (resolución de orden #975 Karla M con desfase UTC/programada, sesión de PIN de 2 minutos con botón nítido "Cerrar Sesión", audio de voz/campanita permanentemente activo, sincronización automática en tiempo real de PINs contra RONOS API para altas/bajas, auditoría forense de 450 cierres de septiembre, comunicado ejecutivo y Manual SOP de 1 sola página Manual_Procedimiento_Tableta_Blindaje_Delivery_Tacos_Gavilan.pdf)',
            'Reorganización intuitiva de las 6 categorías en /inicio y AppSidebar (Feedback Staff junto a Feedback Clientes y RONOS en Finanzas y Contabilidad), supresión de alertas en Dashboard por vacaciones/descanso (vacation / day_off), desglose Pickup vs Delivery de order.online en /nueva-web, orden cronológico created_at ASC en Basecamp y 129.4 horas de ingeniería (Desarrollador del Sistema & IT en La Bodega) (1 al 17 de Octubre 2026)'
        ],
        highlightsEn: [
            'Breaks AI Engine V27 (lib/breaks-engine.ts & /descansos): calibrated AI learning from Slauson #7 manager manual adjustments while enforcing peak-hour protection, shift boundaries, 5th-hour California meal compliance, and extended-shift 2nd lunches (verified across 48 real Slauson days in Sept–Oct 2026 + 379 simulation runs across all 15 stores)',
            'RONOS Live Attendance & Payroll Reconciliation (/admin/ronos): real-time today punch synchronization across all 16 locations (StoreAttendanceTab.tsx) and clean biweekly Payroll tab (PayrollReconciliationTab.tsx & lib/payroll-reconciliation.ts) filtering out empty 0.00h / "Unavailable" rows and "Manager Default" accounts',
            'Maintenance & Service Providers (/mantenimiento/registro & /admin/mantenimiento): 100% brand-free quick-suggestion chips plus 8 technical upgrades and 8 real-world store service scenarios (La Bodega support, warranty/emergency tracking, multi-visit follow-ups, and touch signatures)',
            'Customer Mobile App Menu 2 + DoorDash Storefront API (/app & gavilan-app): store-scoped cart v3 with deterministic lineId identity, server-side price validation, rate limiting, and strict order_session contract (15/15 runtime tests and 801/801 compliance assertions passed)',
            'Blindaje Delivery (resolved scheduled/midnight-UTC DoorDash Order #975 Karla M via createdDate, 2-minute PIN session timeout with crisp "Log Out / Cerrar Sesión" button, permanent always-on voice/bell audio, real-time RONOS API roster & PIN sync for new hires/terminations, 450-close September audit, executive briefing email, and 1-page SOP Manual Manual_Procedimiento_Tableta_Blindaje_Delivery_Tacos_Gavilan.pdf)',
            'Mental-model reorganization of all 6 categories in /inicio & AppSidebar (Feedback Staff next to Customer Feedback and RONOS under Finance & Accounting), Dashboard alert suppression for supervisors on vacation/day_off, order.online Pickup vs Delivery split in /nueva-web, chronological created_at ASC sorting in Basecamp, and 129.4 engineering hours (System Developer & IT at La Bodega) consolidated (October 1–17, 2026)'
        ]
    },
    {
        version: 'v2.15.0',
        date: '16-Oct-2026',
        titleEs: 'Centro de Mando /inicio & Selector Post-Login, App Clientes Menu 2 + Autocomplete, Web CCPA/CPRA 2026 & WCAG 2.2 AA, Botella Salsa 5oz Vectorial 1:1, Dashboard Deep-Linking y Wake Lock Tabletas',
        titleEn: 'Launchpad Hub /inicio & Post-Login Selector, Customer App Menu 2 + Autocomplete, Web CCPA/CPRA 2026 & WCAG 2.2 AA, 5oz Hot Sauce 1:1 Vector Proof, Dashboard Deep-Linking & Tablet Wake Lock',
        highlightsEs: [
            'Nuevo centro de mando categorizado (/inicio), expansión permanente de las 6 secciones de la barra lateral con colores diferenciados, selector ejecutivo post-login (INICIO vs Dashboard tras el Splash 3D) y estandarización de insignias "NEW" y "[ 🚧 Building ]"',
            'App Móvil Clientes (/app y gavilan-app): nuevo "Menu 2" nativo compactado (Horchata Medium/Large en 1 tarjeta, submenú unificado de Tacos con cambio dinámico de foto y modal en 2 pasos), autocompletado de direcciones de entrega en tiempo real (/api/mobile/address/autocomplete), Opción A preserva-bolsa e integración DoorDash Developer API',
            'Sitio Web tacosgavilan.com y módulo "Sitio Web" (/nueva-web): rediseño en Modo Claro SM TEG a ancho completo, simuladores de iPad/iPhone, cruce por ventana de tiempo entre clics web y órdenes Toast POS, blindaje legal CCPA/CPRA 2026, Consent Mode v2 estricto, señal GPC y 0 violaciones axe-core WCAG 2.2 AA en 12 contextos',
            'Ingeniería de Empaque Propio (Botella Salsa Picante 5 fl. oz.): ficha técnica de manufactura (6.65" × Ø 1.85", corona 24-414) y 3 propuestas 100% originales con vectores oficiales de Adobe Illustrator y Gotham Ultra en pliego PDF 100% vectorial a escala real 1:1 (Imprimir_Prueba_1a1_Tacos_Gavilan_5oz_Carta.pdf)',
            'Enlace profundo bidireccional entre el Dashboard Ejecutivo (/dashboard) y sus 6 módulos alimentadores, Wake Lock de doble capa (lib/use-wake-lock.ts + wake-lock.mp4) para Modo Tableta en Descansos y Asignación Diaria, Check # prominente en Blindaje Delivery, Basecamp 6 capas con fecha/hora de creación y 120.7 horas de ingeniería (Desarrollador del Sistema & IT en La Bodega) consolidadas (1 al 16 de Octubre 2026)'
        ],
        highlightsEn: [
            'New categorized Launchpad Hub (/inicio), all 6 AppSidebar sections expanded by default with differentiated color palettes, post-login destination selector (INICIO vs Executive Dashboard after 3D Splash), and standardized "NEW" and "[ 🚧 Building ]" status badges',
            'Customer Mobile App (/app & gavilan-app): compacted native "Menu 2" (single Horchata card with Medium/Large selector, unified Tacos submenu with dynamic protein photo switching and 2-step customizer modal), live Delivery Address Autocomplete (/api/mobile/address/autocomplete), Option A cart-preserving checkout, and DoorDash Developer API integration',
            'tacosgavilan.com & "Website" module (/nueva-web): full-width SM TEG Light Mode redesign, iPad/iPhone device simulators, Time-Window Order Matching with Toast POS orders, CCPA/CPRA 2026 legal compliance, strict Consent Mode v2 gating, GPC signal support, and 0 axe-core WCAG 2.2 AA violations across 12 contexts',
            'Proprietary Packaging Engineering (5 fl. oz. Hot Sauce Bottle): Manufacturing Tech Pack (6.65" × Ø 1.85", 24-414 finish) and 3 100% original label designs using official Adobe Illustrator SVG vectors and Gotham Ultra in a 100% pure-vector 1:1 US Letter print sheet (Imprimir_Prueba_1a1_Tacos_Gavilan_5oz_Carta.pdf)',
            'Bidirectional deep-linking between Executive Dashboard (/dashboard) and its 6 feeder modules, dual-layer Screen Wake Lock (lib/use-wake-lock.ts + wake-lock.mp4) for Tablet Mode in Breaks & Daily Assignment, prominent Check # badge in Blindaje Delivery, 6-layer Basecamp sync with creation timestamps, and 120.7 engineering hours (System Developer & IT at La Bodega) consolidated (October 1–16, 2026)'
        ]
    },
    {
        version: 'v2.14.0',
        date: '15-Oct-2026',
        titleEs: 'Gavilan POS Cloud & PDF Ejecutivo, Continuidad Entre Cajeras y 7 Blindajes en Delivery, Paridad 135 Pantallas Cohesion + Candado Toast, App Móvil GPS/Maps/WebView y Order Ready 6 Dígitos Offline',
        titleEn: 'Gavilan POS Cloud & Executive PDF, Cross-Cashier Delivery Continuity & 7 Safeguards, 135-Screen Cohesion Parity + Toast Lock, Mobile App GPS/Maps/WebView & 6-Digit Offline Order Ready',
        highlightsEs: [
            'Gavilan POS Cloud (/gavilan-pos y /api/gavilan-pos/overview) e Informe Ejecutivo en PDF (Informe_Ejecutivo_Gavilan_POS_Tacos_Gavilan.pdf): ecosistema en Modo Claro con 9 módulos estratégicos y análisis directivo de propiedad legal de hardware, costos reales de Toast, procesamiento de tarjetas y APIs directas 3PD',
            'Blindaje Delivery (/admin/blindaje-delivery/empaque): continuidad total entre cajeras en cambio de turno (Paso 1 -> Paso 2), 7 blindajes operativos en Slauson #7 (guardia de chofer presente, deshacer empaque, reabrir entrega), selección 100% manual de órdenes sin referencias QR y deselección al tocar espacio en blanco',
            'Contabilidad (/contabilidad): extracción y auditoría de las 135 pantallas de configuración de workflow de Cohesion (15 tiendas × 9 pestañas), resolución de Paid In negativo (-$0.99 en LA Broadway) y candado estricto de Depósito en Toast POS (HTTP 422 PENDING_TOAST_DEPOSIT)',
            'App Móvil Clientes (/app y gavilan-app): localizador GPS en primer plano para ordenar las 15 sucursales por cercanía, marcación en 1 toque y navegación Apple/Google Maps, WebView directo de Toast Online endurecido (800 aserciones en verde), eliminación de bucle de ruta raíz y 4 páginas legales públicas',
            'Order Ready Board & Preparador KDS: columna izquierda renombrada a "Entregadas / Delivered", soporte de folios offline de 6 dígitos (80001+), diseño ejecutivo sobrio con badges FOR HERE / TO GO, apertura instantánea de recibos Toast y consolidación de 112.1 horas de ingeniería (Desarrollador del Sistema & IT en La Bodega) (1 al 15 de Octubre 2026)'
        ],
        highlightsEn: [
            'Gavilan POS Cloud (/gavilan-pos & /api/gavilan-pos/overview) & Executive PDF Report (Informe_Ejecutivo_Gavilan_POS_Tacos_Gavilan.pdf): 9-module Light Mode POS ecosystem plus executive brief on legal hardware ownership, real Toast store costs, card processing, and direct 3PD APIs',
            'Blindaje Delivery (/admin/blindaje-delivery/empaque): seamless cross-cashier shift handover continuity (Step 1 -> Step 2), 7 operational safeguards at Slauson #7 (driver-present guard, undo packing, reopen delivery), manual-only order selection without QR references, and tap-outside blank-space deselection',
            'Accounting (/contabilidad): extracted and audited all 135 Cohesion workflow settings screens (15 stores × 9 tabs), resolved negative Paid In (-$0.99 in LA Broadway), and enforced strict Toast POS Deposit lock (HTTP 422 PENDING_TOAST_DEPOSIT)',
            'Customer Mobile App (/app & gavilan-app): foreground GPS locator sorting all 15 branches by proximity, 1-tap dialing and Apple/Google Maps routing, hardened Toast Online WebView (800-assertion compliance suite), root route collision fix, and 4 bilingual store-compliance pages',
            'Order Ready Board & Prep Line KDS: renamed left column to "Entregadas / Delivered", 6-digit offline Toast order number support (80001+), clean executive UI with FOR HERE / TO GO badges, instant Toast receipt cache, and 112.1 engineering hours (System Developer & IT at La Bodega) consolidated (October 1–15, 2026)'
        ]
    },
    {
        version: 'v2.13.0',
        date: '14-Oct-2026',
        titleEs: 'Blindaje Delivery KDS & 100% Bilingüe (/blindaje-delivery), 4,000 Audios Kore Pre-Generados, Sincronización Uniformes ↔ Caja Fuerte, Cron Contable 6:30 AM y Corte DNS en Vivo de tacosgavilan.com',
        titleEn: 'Blindaje Delivery KDS & 100% Bilingual (/blindaje-delivery), 4,000 Pre-Generated Kore Audios, Uniforms ↔ Safe Box Sync, 6:30 AM Accounting Cron & Live tacosgavilan.com DNS Cutover',
        highlightsEs: [
            'Módulo Blindaje Delivery (/admin/blindaje-delivery, /admin/blindaje-delivery/empaque y /tablet/blindaje-delivery) en Slauson y LA Central: semáforo KDS de 3 estados + auto-expiración a 2h (UNCLAIMED_2H), extracción automática de chofer en Uber Eats, alerta anti-colisión de nombres, locutor bilingüe al salir de KDS y traducción 100% ES/EN',
            'Banco completo de 4,000 archivos de voz bilingües pre-generados (#1 al #2000 EN/ES con voz oficial Kore en Supabase Storage), reproducción Web Audio API anti-bloqueo de autoplay y cuádruple redundancia con deduplicación exacta de toque en Order Ready Board (/order-ready-board)',
            'Sincronización bidireccional acumulativa en tiempo real entre Control de Uniformes (/inventory/uniforms) y Caja Fuerte (/caja-fuerte): cada venta de playera ($7), gorra ($1) o chamarra ($20) actualiza al instante el saldo de efectivo de uniformes en bóveda, con edición y anulación para Supervisores/Admins',
            'Paridad contable 1:1 en Contabilidad (/contabilidad): cron diario automatizado a las 6:30 AM y 7:30 AM PT (/api/cron/sync-accounting), cheques sobrepagados por descuento post-pago en crédito 12049, pagos de fechas cruzadas, Cash In-Out / Tip Out y propinas de plataformas en cierres dominicales',
            'Corte de DNS en vivo de tacosgavilan.com hacia Vercel Edge Network (76.76.21.21), redirección canónica 308, preservación en 4 capas del respaldo clásico de WordPress y Centro de Mando Web (/nueva-web) con 5 pestañas operativas',
            'Auditoría forense en MilesIQ con recalibración de la matriz oficial de distancias reales de manejo por carretera entre las 15 sucursales y actualización del Reporte Ejecutivo de Actividades (/admin/reporte-actividades)'
        ],
        highlightsEn: [
            'Blindaje Delivery module (/admin/blindaje-delivery, /admin/blindaje-delivery/empaque & /tablet/blindaje-delivery) at Slauson & LA Central: 3-state KDS traffic light + 2h auto-expiration (UNCLAIMED_2H), automatic Uber Eats driver name backfill, name collision guard, bilingual KDS bump voice callout, and 100% ES/EN translation',
            'Complete bank of 4,000 pre-generated bilingual voice files (#1 to #2000 EN/ES with official Kore voice in Supabase Storage), Web Audio API playback preventing browser autoplay blocks, and 4x redundancy with exact tap deduplication in Order Ready Board (/order-ready-board)',
            'Real-time cumulative bidirectional synchronization between Uniforms Control (/inventory/uniforms) and Safe Box (/caja-fuerte): every shirt ($7), cap ($1), or jacket ($20) sale immediately increments safe uniform cash balance, with Supervisor/Admin edit and void capabilities',
            '1:1 accounting parity in Accounting (/contabilidad): automated daily cron at 6:30 AM & 7:30 AM PT (/api/cron/sync-accounting), overpaid post-discount checks credited to 12049, cross-date payments, Cash In-Out / Tip Out, and 3rd-party delivery tips on Sunday closes',
            'Live DNS cutover of tacosgavilan.com to Vercel Edge Network (76.76.21.21), canonical 308 redirect, 4-layer preservation of classic WordPress backup, and 5-tab Website Command Center (/nueva-web)',
            'Forensic MilesIQ road distance matrix recalibration across all 15 stores and updated Executive Activity Report (/admin/reporte-actividades)'
        ]
    },
    {
        version: 'v2.12.0',
        date: '09-Oct-2026',
        titleEs: 'Lanzamiento de Order Ready Board con Voz Neuronal Gemini TTS, App Móvil Clientes (/app), Módulo Crear Bills (QBO), Registro de Mantenimiento y Auditoría de Octubre',
        titleEn: 'Order Ready Board Launch with Gemini Neural TTS, Customer Mobile App (/app), QuickBooks Bills Creator, Maintenance Log & October Audit',
        highlightsEs: [
            'Lanzamiento oficial del módulo Order Ready Board (/order-ready-board): integración con KDS expediter de Toast POS, locución bilingüe (Español/Inglés) con voz femenina natural Gemini TTS y el eslogan "¡Ya está!", rotación multi-llave anti-429 y visualizador TV a pantalla completa',
            'Despliegue de la Aplicación Móvil de Pedidos (/app & /ordenar) con splash animado 3D a 60 FPS acelerado por GPU, flujo de checkout Toast Local, tasas oficiales CDTFA (Octubre 2026) y reglas de entrega a domicilio',
            'Creación del módulo financiero Crear Bills (/admin/crear-bills) para transformar facturas de bodega central en Bills de QuickBooks Online con ordenamiento interactivo y validación de costos',
            'Módulo de Registro de Proveedores y Mantenimiento con bitácora para técnicos externos, captura obligatoria de evidencia fotográfica del antes y después, firma digital y semáforo preventivo',
            'Paridad contable Toast Cash Management en Cohesion (depósitos esperados, Paid In de cheques de nómina, cuenta 12049 y candado anti-duplicados en QBO)',
            'Optimización de producción y accesibilidad móvil para el sitio oficial tacosgavilan.com con 3 temas interactivos de Google Maps y previsualización en la barra lateral',
            'Integración del mes de Octubre 2026 (65.2 horas auditadas y turnos oficiales Lynwood #14) en el componente nativo TSX del Reporte de Actividades'
        ],
        highlightsEn: [
            'Official launch of Order Ready Board (/order-ready-board): Toast POS expediter KDS sync, natural female bilingual Gemini TTS voice with "¡Ya está!" signature slogan, round-robin multi-key pool, and full-screen TV display',
            'Rolled out Customer Mobile Ordering App (/app & /ordenar) with GPU-accelerated 60 FPS 3D perspective splash, Toast Local checkout flow, official CDTFA Oct 2026 tax rates, and delivery fee calculation',
            'Engineered Crear Bills module (/admin/crear-bills) to automatically turn central warehouse invoices into official QuickBooks Online vendor Bills with column sorting and cost verification',
            'Maintenance & Service Providers module featuring external technician work logs, mandatory before/after photo evidence, digital manager sign-off, and preventive maintenance status indicators',
            'Toast Cash Management accounting parity with Cohesion (expected deposits, payroll check Paid In logic, account 12049 routing, and QBO duplicate publishing protection)',
            'Production polish and mobile accessibility for official website tacosgavilan.com with 3 interactive Google Maps themes and AppSidebar live preview link',
            'Integrated October 2026 (65.2 audited engineering hours and Lynwood #14 manager shifts) into the native TSX Activity Reports dashboard'
        ]
    },
    {
        version: 'v2.11.0',
        date: '30-Sep-2026',
        titleEs: 'Piloto de Automatización de Pedidos IA, Calibración Viele & Sons 4 Páginas, Blindaje de Actividades (19 Fixes), Planificador Móvil y Drive-Thru TV',
        titleEn: 'AI Automated Ordering Pilot, Viele & Sons 4-Page Calibration, Activities Hardening (19 Fixes), Mobile Planner & Drive-Thru TV',
        highlightsEs: [
            'Arquitectura del motor de pedidos inteligentes por IA y Orden Diaria: deducción de empaques por canal (Dine-In, Takeout, Delivery), calibración de recetas de tortillas/aguas frescas y cruce PMIX vs tickets locales',
            'Calibración de hoja física Viele & Sons a 4 páginas exactas tamaño Carta, cron matutino de las 6:00 AM (/api/cron/viele-daily-setup), sincronización de 15 Order Guides, corrección visual DX900GE/MUFO y Manual Operativo en PDF',
            'Remediación integral de 19 hallazgos en el módulo de Actividades (aislamiento estricto por tienda, offset dinámico de apertura/cierre y restauración de asignaciones de estaciones en Slauson #1 y Lynwood #14)',
            'Rediseño móvil del Planificador de Horarios (1-tap para llamadas/WhatsApp y selección multi-día en ShiftModal), adaptación nativa del Preparador y Modo TV Leaderboard en Drive-Thru con buscador de tickets',
            'Resiliencia del reproductor Windows (.exe) de GAVILAN MIX y cierre mensual de Septiembre 2026 acumulando 195.00 horas de ingeniería y 154.00 horas de turnos gerenciales en Lynwood #14'
        ],
        highlightsEn: [
            'AI automated ordering and Daily Order engine architecture: channel packaging deduction rules (Dine-In, Takeout, Delivery), tortilla/agua fresca recipe calibration, and PMIX vs local ticket parity checks',
            'Viele & Sons physical count sheet calibrated to 4 exact Letter pages, 6:00 AM daily cron (/api/cron/viele-daily-setup), 15-store Order Guide sync, DX900GE/MUFO image swap fix, and official PDF Operational Manual',
            'Comprehensive 19-bug remediation in the Activities module (strict store_id isolation, dynamic opening/closing time offsets, and restored station assignments for Slauson #1 and Lynwood #14)',
            'Mobile UX redesign for Schedule Planner (1-tap Call/WhatsApp contact sheet and multi-day selection in ShiftModal), native mobile Prep Line adaptation, and Drive-Thru Fullscreen TV Leaderboard with ticket lookup',
            'Hardened GAVILAN MIX standalone Windows (.exe) player and closed September 2026 monthly reconciliation at 195.00 engineering hours and 154.00 managerial shift hours at Lynwood #14'
        ]
    },
    {
        version: 'v2.10.5',
        date: '21-Sep-2026',
        titleEs: 'Viele & Sons Paridad de Precios (0% Tax), Validación Cruzada Sage 100 y Auditoría RONOS Final',
        titleEn: 'Viele & Sons Price Parity (0% Tax), Sage 100 Cross-Validation & Final RONOS Audit',
        highlightsEs: [
            'Corrección de cálculo fiscal en Viele & Sons (taxAmount = 0, totalAmount = subtotalAmount) eliminando recargo erróneo del 9.5% sobre insumos alimenticios al mayoreo',
            'Validación cruzada automatizada post-checkout con Sage 100 (salesOrderDetail_dt) comparando códigos de ítems y cantidades para certificar paridad y evitar contaminación de carritos',
            'Corrección del error de build generateCingularSummaryCSV y auditoría profunda de prompts/respuestas en el cierre técnico de RONOS',
            'Reconciliación acumulada de 146.80 horas de ingeniería en el Reporte de Actividades TSX nativo y soporte de turnos gerenciales Lynwood #14'
        ],
        highlightsEn: [
            'Wholesale tax calculation fix in Viele & Sons (taxAmount = 0, totalAmount = subtotalAmount) eradicating erroneous 9.5% sales tax on tax-exempt food supplies',
            'Automated post-checkout cross-validation against Sage 100 (salesOrderDetail_dt) comparing item codes and quantities to certify parity and prevent cart contamination',
            'Resolved generateCingularSummaryCSV build error and conducted deep prompt/response audits for RONOS technical closure',
            'Cumulative engineering reconciliation reaching 146.80 hours in native TSX Activity Reports and Lynwood #14 managerial shift tracking'
        ]
    },
    {
        version: 'v2.10.4',
        date: '19-Sep-2026',
        titleEs: 'Reingeniería Modular de RONOS, Asignación Dinámica de Supervisores y Reconexión Descansos V3.1',
        titleEn: 'RONOS Modular Re-engineering, Dynamic Supervisor Allocation & Breaks V3.1 Reconnection',
        highlightsEs: [
            'Rediseño modular de RONOS dividiendo la página monolítica en componentes independientes (RonosHomeTab, StoreAttendanceTab, PayrollReconciliationTab, helpers.ts)',
            'Desvinculación de referencias fijas en lib/payroll-calculator.ts y migración al esquema relacional supervisor_payroll_assignments en Supabase',
            'Separación formal entre tienda operativa (operational_store_id) y tienda pagadora (payroll_store_id) en lib/supervisor-assignments.ts',
            'Localización i18n 100% bilingüe en lib/i18n.tsx para todas las métricas, tarjetas, modales y tablas de RONOS',
            'Corrección del bug de doble turno en helpers.ts (detectTodayAttendance) y eliminación de matching por nombre en asignaciones',
            'Reconexión y blindaje de Descansos Laborales (/descansos) con la curva horaria normalizada V3.1 y autenticación JWT'
        ],
        highlightsEn: [
            'Full modular redesign of RONOS breaking monolithic page into independent sub-components (RonosHomeTab, StoreAttendanceTab, PayrollReconciliationTab, helpers.ts)',
            'De-coupled hardcoded invoice references in lib/payroll-calculator.ts and migrated to dynamic supervisor_payroll_assignments relational schema in Supabase',
            'Formal separation between operational supervisory territory (operational_store_id) and paying entity (payroll_store_id) in lib/supervisor-assignments.ts',
            '100% bilingual i18n localization in lib/i18n.tsx across all RONOS metrics, cards, modals, and tables',
            'Resolved double shift attendance consolidation bug in helpers.ts and eliminated name-based matching in supervisor assignments',
            'Reconnected and hardened Labor Breaks (/descansos) with Forecast V3.1 normalized hourly curve and JWT authentication'
        ]
    },
    {
        version: 'v2.10.3',
        date: '17-Sep-2026',
        titleEs: 'Calibración de Atenuación de Eventos (Hollywood Bowl), Transparencia en Ventas y Sync Cron',
        titleEn: 'Event Distance-Decay Calibration (Hollywood Bowl), Sales UI Transparency & Sync Cron',
        highlightsEs: [
            'Calibración de decaimiento por distancia geográfica para eventos masivos (Hollywood Bowl / Concierto Andrea Bocelli), focalizando el impacto en sucursal #8 sin inflar tiendas lejanas',
            'Transparencia ejecutiva en /ventas con tooltips e insignias de eventos detallando nombre, recinto, distancia en millas y factor de impacto',
            'Robustecimiento del cron de sincronización de eventos (/api/cron/sync-events) con validación estricta de coordenadas y parseo de fechas',
            'Script de recálculo masivo scripts/refresh-v31-week.ts para actualizar y cachear proyecciones semanales V3.1 en Supabase con JWT',
            'Briefing técnico-metodológico para Roberto Velázquez sobre la arquitectura Forecast V3.1 (tickets × ticket promedio y lookback de 8 semanas)'
        ],
        highlightsEn: [
            'Geographical distance-decay calibration for massive venue events (Hollywood Bowl / Andrea Bocelli concert), isolating impact to store #8 Hollywood without inflating distant stores',
            'Executive transparency in /ventas rendering badges and tooltips detailing event name, venue, distance in miles, and impact multiplier',
            'Hardened local events synchronization cron (/api/cron/sync-events) with strict coordinate validation and robust date parsing',
            'Batch recalculation script scripts/refresh-v31-week.ts regenerating and caching authenticated V3.1 projections in Supabase',
            'Technical methodological briefing for Roberto Velázquez on Forecast V3.1 architecture (tickets × median ticket and 8-week lookback)'
        ]
    },
    {
        version: 'v2.10.2',
        date: '17-Sep-2026',
        titleEs: 'Motor de Proyecciones de Ventas V3.1 (Estadística Robusta, Normalización Horaria y Seguridad JWT)',
        titleEn: 'Sales Forecast Engine V3.1 (Robust Statistics, Hourly Normalization & JWT Security)',
        highlightsEs: [
            'Proyección basada en tráfico (tickets × ticket promedio) con base de 8 semanas, pesos de recencia y Winsorization anti-anomalías',
            'Curva horaria normalizada con suma idéntica al total diario, eliminando duplicación 12–5 AM e inflación de huecos',
            'Comparativos de feriados estrictamente anteriores sin fuga temporal y composición simétrica de eventos con atenuación por distancia',
            'Blindaje de API de proyecciones con JWT, validación estricta de parámetros, control de roles y cron de eventos locales',
            'Reducción del WAPE simulado en 900 tienda/día de 6.59% a 5.65% y del error consolidado diario de 4.95% a 3.05%'
        ],
        highlightsEn: [
            'Traffic-based forecast (tickets × average ticket) with 8-week baseline, recency weights, and Winsorization outlier clipping',
            'Strictly normalized hourly curve ensuring hourly sum matches daily total, eliminating 12–5 AM collision and gap inflation',
            'Retrospective holiday comparatives preventing future data leakage and symmetric event composition with continuous distance decay',
            'Secured forecast API with JWT session tokens, strict role enforcement, 31-day ceiling, and local events sync cron',
            'Reduced retrospective simulated WAPE across 900 store/days from 6.59% to 5.65% and consolidated daily error from 4.95% to 3.05%'
        ]
    },
    {
        version: 'v2.10.1',
        date: '17-Sep-2026',
        titleEs: 'Conciliación de Facturas PEO Cingular HR, Sincronizador Diario de Tarifas y Edición Navideña GAVILAN MIX',
        titleEn: 'Cingular HR PEO Invoice Reconciliation, Daily Pay Rate Sync & GAVILAN MIX Christmas Edition',
        highlightsEs: [
            'Motor de conciliación matemática 1:1 contra facturas reales de Cingular HR (TEGL-0025/26, TEGB-0018, TEGD-0008, TEGS-0039, TEGH-0009)',
            'Cron centinela diario (/api/cron/sync-daily-payroll) a las 11:59 AM para sincronización automática de tarifas desde Simplify HR hacia Supabase',
            'Soporte para finiquitos, cheques complementarios y tiempo libre remunerado (PTO Sick/Vacation) en el calculador de nómina',
            'Lanzador EXE autónomo de 1 clic para GAVILAN MIX con auto-limpieza de carpetas obsoletas y desanclado de reproductores antiguos de la barra de tareas',
            'Edición Navideña de pantallas de comedor: 300 videos festivos (1970-2026) con marco decorativo y esferas con logo Tacos Gavilan'
        ],
        highlightsEn: [
            '1:1 mathematical reconciliation engine against real Cingular HR PEO invoices (TEGL-0025/26, TEGB-0018, TEGD-0008, TEGS-0039, TEGH-0009)',
            'Daily 11:59 AM sentinel cron (/api/cron/sync-daily-payroll) for automated pay rate synchronization from Simplify HR into Supabase',
            'Payroll engine handling for final termination checks, supplemental payroll, and non-clocked paid time off (PTO Sick/Vacation)',
            'Standalone 1-click Windows EXE launcher for GAVILAN MIX featuring legacy folder auto-cleanup and taskbar player unpinning',
            'Christmas TV Edition: 300 curated holiday music videos (1970-2026) with festive borders and branded Tacos Gavilan holiday ornaments'
        ]
    },
    {
        version: 'v2.10.0',
        date: '14-Sep-2026',
        titleEs: 'P&L Ejecutivo Consolidado, Varianza AvT (Paridad R365) y Ecosistema GAVILAN MIX',
        titleEn: 'Consolidated Executive P&L, AvT Variance (R365 Parity) & GAVILAN MIX Ecosystem',
        highlightsEs: [
            'Nuevo módulo de Estado de Resultados (/admin/pnl) consolidado y por sucursal con Ventas, Food Cost, Labor, Comisiones y EBITDA',
            'Módulo de Varianza de Food Cost (/admin/food-cost/varianza) comparando costo teórico vs real en dólares con semáforos de tolerancia',
            'Ecosistema GAVILAN MIX con curación musical, censura inteligente de letras y automatización en pantalla secundaria para tiendas',
            'Simulaciones forenses de estrés y casos extremos para pedidos de insumos y bebidas en Viele & Sons'
        ],
        highlightsEn: [
            'New Consolidated Income Statement module (/admin/pnl) per store and chain-wide tracking Sales, Food Cost, Labor, and EBITDA',
            'Food Cost Variance module (/admin/food-cost/varianza) comparing theoretical vs actual usage in dollars with tolerance alerts',
            'GAVILAN MIX store TV ecosystem with automated lyrics censorship, parallel downloads, and secondary monitor playback',
            'Forensic stress simulations and edge-case validation between TEG app and live Viele & Sons portal'
        ]
    },
    {
        version: 'v2.9.2',
        date: '13-Sep-2026',
        titleEs: 'Corrección de Bugs Críticos en Módulo de Captura Viele & Sons',
        titleEn: 'Critical Bug Fixes in Viele & Sons Capture Module',
        highlightsEs: [
            'Eliminado bug de espejismo visual: items sin estado real en React se mostraban con pedido sugerido pero se perdían al enviar',
            'Sincronización de orderRows al restablecer orden oficial: previene desincronización catálogo vs estado',
            'Eliminado setCatalog duplicado en inicialización que causaba flash de catálogo sin filtrar',
            'Auditoría exhaustiva línea por línea con 5 subagentes especializados en paralelo'
        ],
        highlightsEn: [
            'Fixed phantom fallback bug: items without real React state showed suggested order but were silently lost on submit',
            'OrderRows sync on official order reset: prevents catalog vs state desynchronization',
            'Removed duplicate setCatalog in loadData that caused unfiltered catalog flash',
            'Exhaustive line-by-line audit with 5 specialized parallel subagents'
        ]
    },
    {
        version: 'v2.9.1',
        date: '13-Sep-2026',
        titleEs: 'Blindaje Transaccional Viele & Sons y Lectura Fiscal Sage 100',
        titleEn: 'Viele & Sons Transactional Hardening & Sage 100 Tax Integration',
        highlightsEs: [
            'Vaciado higiénico forzado del carrito vía fixupcheckoutdetail con cantidad cero en sesión activa',
            'Aislamiento estricto de artículos por lote (evita absorción de productos ajenos en checkout)',
            'Extracción fiscal en tiempo real de Sage 100 (salesOrder_doc) capturando taxes reales sobre químicos',
            'Aumento de tamaño de letra y optimización de legibilidad en Hoja de Conteo Imprimible'
        ],
        highlightsEn: [
            'Forced hygienic cart purge via fixupcheckoutdetail setting quantity to zero in active session',
            'Strict item batch isolation preventing residual cart items from entering checkout',
            'Real-time Sage 100 tax breakdown extraction (salesOrder_doc) capturing exact chemical sales tax',
            'Font size enhancement and improved readability on physical Print Sheet'
        ]
    },
    {
        version: 'v2.9.0',
        date: '11-Sep-2026',
        titleEs: 'Paridad Total Cohesion, Toast Accounting y Control de Pólizas',
        titleEn: 'Full Cohesion Parity, Toast Accounting & Policy Publishing Flow',
        highlightsEs: [
            'Resolución automática de nombres de cajeros en órdenes abiertas (Step 11) cruzando contra toast_employees',
            'Segregación contable de Gift Cards (cuenta pasivo 20500 diferida y redenciones debito)',
            'Deducción de comisiones bancarias reales de Toast POS y retenciones Toast Capital MCA',
            'Segregación contable de ventas de Drive Thru y cargos por servicio de entrega (51030)',
            'Flujo de publicación individual a QuickBooks dentro de cada póliza (/contabilidad/[packetId]) con auditoría previa'
        ],
        highlightsEn: [
            'Automated cashier resolution for open checks (Step 11) via toast_employees cross-table lookup',
            'Segregated Gift Card accounting (liability account 20500 deferred sales and debit redemptions)',
            'Deduction of real Toast POS bank processing fees and Toast Capital MCA repayments',
            'Segregated general ledger breakdown for Drive Thru sales and delivery service charges (51030)',
            'In-packet QuickBooks publishing workflow (/contabilidad/[packetId]) enforcing pre-sync audit'
        ]
    },
    {
        version: 'v2.8.1',
        date: '10-Sep-2026',
        titleEs: 'Blindaje de Caché Food Cost y Acotamiento de Pólizas',
        titleEn: 'Food Cost Cache Shielding & Week-Scoped Policies',
        highlightsEs: [
            'Blindaje de caché food_cost_daily_cache restringiendo el guardado a consultas consolidadas globales con >= 14 tiendas',
            'Migración del cron sync-food-cost-today a ejecución directa in-process para eliminar timeouts de Vercel',
            'Triangulación forense de cheques físicos Cingular Lynwood #14 contra logs detallados de RONOS y Simplify HR',
            'Optimización de /contabilidad para procesar exclusivamente la semana activa seleccionada en UI'
        ],
        highlightsEn: [
            'food_cost_daily_cache hardening restricting write-through strictly to consolidated runs with >= 14 stores',
            'Migrated sync-food-cost-today cron to direct in-process execution eliminating Vercel timeouts',
            'Forensic reconciliation of Cingular physical checks (Lynwood #14) against RONOS detailed CSVs and Simplify HR',
            'Optimized /contabilidad policy generation to strictly process the active selected week in UI'
        ]
    },
    {
        version: 'v2.8.0',
        date: '09-Sep-2026',
        titleEs: 'Centinela de Salud, Blindaje PMIX y Gobernanza del Sistema',
        titleEn: 'System Health Sentinel, PMIX Shielding & System Governance',
        highlightsEs: [
            'Centinela de Salud del Sistema (/admin/salud-sistema) con monitoreo de cuota Supabase (8GB cap) y alertas por correo',
            'Blindaje de caché PMIX write-through síncrono con salvaguarda defensiva de 120 días y seguridad Dual-Gate en cron jobs',
            'Calibración de facturación Cingular/Simplify HR (Hollywood, Bell, La Puente) y hoja de ruta ejecutiva R365',
            'Reglas estrictas de aislamiento de reportes y commits autorizados únicamente por el usuario'
        ],
        highlightsEn: [
            'System Health Sentinel (/admin/salud-sistema) with Supabase quota monitoring (8GB cap) and email alerting',
            'PMIX synchronous write-through cache hardening with 120-day defensive guard and Dual-Gate cron security',
            'Cingular/Simplify HR payroll calibration (Hollywood, Bell, La Puente) and R365 executive roadmap',
            'Strict reports isolation governance and explicit user-only commit authorizations'
        ]
    },
    {
        version: 'v2.7.5',
        date: '08-Sep-2026',
        titleEs: 'Sincronización de Ausencias RONOS y Puente Planificador-Horarios',
        titleEn: 'RONOS Absence Sync & Planner-to-Schedules Bridge',
        highlightsEs: [
            'Sincronización automatizada de ausencias aprobadas (Sick, PTO, Permisos) desde RONOS en ventana de 4 semanas',
            'Semáforos de cobertura visual (coversBlock = false) para turnos en descubierto',
            'Puente automatizado semanal entre el Planificador y los Horarios oficiales de supervisores'
        ],
        highlightsEn: [
            'Automated sync of approved absences (Sick, PTO, Leaves) from RONOS in 4-week window',
            'Visual coverage traffic lights (coversBlock = false) for uncovered shifts',
            'Automated weekly bridge between Planner and official supervisor schedules'
        ]
    },
    {
        version: 'v2.7.0',
        date: '06-07-Sep-2026',
        titleEs: 'Motor Integral de Compras Viele & Sons y Facturación Dual Sage 100',
        titleEn: 'Viele & Sons Procurement Engine & Sage 100 Dual Invoicing',
        highlightsEs: [
            'Módulo de Compras Viele & Sons (/admin/compras/viele) con catálogo de 89 insumos normalizados',
            'Checkout automatizado con partición estricta de 2 facturas independientes en Sage 100 (Sodas BIB vs Insumos Generales)',
            'Hoja de conteo físico imprimible en 2 páginas verticales (Letter Portrait)',
            'Edición dinámica de niveles PAR multi-tienda con guardado atómico y reordenamiento Drag & Drop',
            'Historial unificado multi-tienda (/admin/compras/viele/historial) con 2,614 órdenes y más de $4.01M auditables',
            'Restricción RBAC de seguridad para Stephany Torres (rol estricto planificador)'
        ],
        highlightsEn: [
            'Viele & Sons Procurement Module (/admin/compras/viele) with 89 standardized items',
            'Automated dual-invoice checkout in Sage 100 (Sodas BIB vs General Supplies)',
            'Printable physical inventory count sheet fitting exactly 2 vertical Letter pages',
            'Dynamic multi-store PAR level editor with atomic saving and Drag & Drop sorting',
            'Unified multi-store order history (/admin/compras/viele/historial) auditing 2,614 orders ($4.01M+)',
            'Strict RBAC security lock for Stephany Torres (planner-only role)'
        ]
    },
    {
        version: 'v2.6.3',
        date: '03-Sep-2026',
        titleEs: 'Centro de Configuración Contable y Bloqueador Step 11 Cohesion',
        titleEn: 'Accounting Configuration Center & Cohesion Step 11 Blocker',
        highlightsEs: [
            'Panel interactivo de configuración contable (/contabilidad/configuracion) para las 15 sucursales',
            'Validación estricta de órdenes abiertas/desbalanceadas (Step 11 de Cohesion) bloqueando envíos a QuickBooks (HTTP 422)',
            'Auditoría histórica de $32.7M USD en pólizas de diario contra QuickBooks Online',
            'Centinela de auditoría rodante de 7 días a las 6:15 AM PST para detección de reembolsos tardíos'
        ],
        highlightsEn: [
            'Interactive Accounting Configuration panel (/contabilidad/configuracion) for all 15 stores',
            'Strict open/unbalanced check validation (Cohesion Step 11) blocking QuickBooks publishing (HTTP 422)',
            'Historical audit of $32.7M USD in journal entries against QuickBooks Online',
            '6:15 AM PST 7-day rolling audit sentinel detecting late POS refunds'
        ]
    },
    {
        version: 'v2.6.2',
        date: '02-Sep-2026',
        titleEs: 'Grupo Sidebar Finanzas y Vinculación de Turnos Lynwood',
        titleEn: 'Finance Sidebar Group & Lynwood Schedule Integration',
        highlightsEs: [
            'Nuevo grupo \'Finanzas y Contabilidad\' en el sidebar para rol admin',
            'Acceso directo a Miles para Raquel Velázquez',
            'Vinculación dinámica de turnos reales de Lynwood #14 desde Supabase schedules'
        ],
        highlightsEn: [
            'New \'Finanzas y Contabilidad\' group in sidebar for admin role',
            'Direct shortcut to Miles for Raquel Velázquez',
            'Dynamic linking of real Lynwood #14 shifts from Supabase schedules'
        ]
    },
    {
        version: 'v2.6.1',
        date: '01-Sep-2026',
        titleEs: 'Génesis de Reemplazo Cohesion y Dashboard TSX Nativo',
        titleEn: 'Cohesion Replacement Genesis & Native TSX Dashboard',
        highlightsEs: [
            'Ingeniería inversa de Cohesion (ahorro de $450/mes) con mapeo de 17 cuentas contables',
            'Migración integral de Reporte de Actividades a componente TSX 100% nativo con diseño PRO',
            'Auditoría de 4 pestañas de RONOS con formato de ponchadas 12h'
        ],
        highlightsEn: [
            'Reverse engineering of Cohesion ($450/month savings) mapping 17 GL accounts',
            'Full migration of Activities Report to 100% native TSX component with PRO design',
            'Audit of 4 RONOS tabs with 12h punch formatting'
        ]
    }
] as const;
