/**
 * @module lib/minipc-health-sentinel
 * @description Guardián predictivo y monitor de salud 24/7 para la Mini PC de Audio Drive-Thru
 * (LA Central y futuras sucursales con `device_role = 'drivethru_audio_pc'`).
 * Detecta caídas inmediatas de conexión/luz/internet (cruzando con la PC de Oficina de la misma sucursal),
 * reinicios inesperados o boot-loops, sobrecalentamiento del Intel N100 y SSD NVMe, tendencias predictivas
 * de calentamiento o fuga de RAM ANTES de que caiga el sistema, desconexión de hardware crítico
 * (Behringer UFO202-BK, cable USB-Serial FTDI COM3), cierres de Microsoft Edge Dual-Lane, bloqueos del
 * grabador Shadow en horas pico y degradación de señal Wi-Fi / latencia.
 *
 * @businessRules
 * - Marca oficial exclusiva: **Tacos Gavilan** (nombres de sucursal limpios sin `#`, ej. `LA Central`).
 * - Día laboral: `06:00 AM` a `05:59 AM` del día siguiente (`America/Los_Angeles`, soporte dinámico PST/PDT).
 * - Horario Drive-Thru LA Central: abre `08:00 AM`; cierra `02:00 AM` (Dom–Mié), `03:00 AM` (Jue), `04:00 AM` (Vie–Sáb).
 * - Ventanas de tráfico medidas en producción (`dt_kore_sim_sessions`):
 *   * `SUPER_PEAK`: `17:00 – 01:59 PT` (`32–47 carros/h`, pico máximo `47 carros/h` a las `6:00 PM`).
 *   * `LUNCH_AFTERNOON`: `11:00 – 16:59 PT` (`19–30 carros/h`).
 *   * `MORNING_LATE`: `08:00 – 10:59 PT` y trasnoche `02:00 – 03:59 PT` (Jue–Sáb).
 *   * `CLOSED_DEAD_HOURS`: tienda cerrada (`04:00 – 07:59 PT` y post-cierre Dom–Mié).
 * - Intervalo real de heartbeat del agente Windows (`teg-agent.ps1`): `180s` en operación / `300s` en horas muertas (`04:15–06:59 AM PT`).
 *   Considera también `last_frame_at` de sesiones activas de "Ver Pantalla Aquí" (`remote_fleet_screen_sessions`) para evitar falsas alarmas.
 * - Cooldown Anti-Spam + Auto-Recuperación (`All Clear`):
 *   * Cualquier falla nueva, cambio de severidad o nuevo código de incidente alerta **de inmediato (0 min)**.
 *   * Mismo incidente sostenido: `CRITICAL` cada `30 min` en pico / `60 min` fuera de pico; `WARNING` cada `180 min`.
 *   * Al volver a `HEALTHY`, envía automáticamente notificación `✅ MINI PC RECUPERADA (ALL CLEAR)` con duración del incidente.
 * - Canales de alerta: Correo institucional (`noreply@tacosgavilan.com` -> `carlos@tacosgavilan.com`),
 *   Notificación Push Nativa en celular/PC (`sendWebPushToUsers`, `user_id = 47`) y Campana Global SM TEG (`public.notifications`).
 *
 * @dataFlow
 * - Mini PC (`TEG-Remote-Agent` cada 180s + `TEG-MiniPC-Thermal-Hourly` cada 15 min en pico / 60 min valle)
 *   -> `POST /api/remote-control/agent/heartbeat` -> `public.remote_fleet_devices.telemetry` (`driveThruHealth`).
 * - Vercel Cron (`/api/cron/monitor-minipc-health`, cada ~10 min en horas pico y ~30 min en valle)
 *   -> `runMiniPcHealthCheck()` -> lee 2 filas de `remote_fleet_devices` + estado en `integrations` (`minipc_health_sentinel`)
 *   + última sesión en `dt_kore_sim_sessions` -> evalúa 13 escenarios (incluyendo diagnóstico informativo no disruptivo
 *   de saturación/clipping cuadrado de captura `peakL/peakR >= 0.88` en `dt-shadow`) -> despacha Email + Push + Campana si corresponde.
 *
 * @notes
 * - Protección de servidores (`server-db-protection.md`): proyección estricta de columnas escalares, cero `SELECT *`,
 *   cero escrituras masivas, concurrencia acotada, `AbortSignal.timeout`, reutilización de `supabaseAdmin`.
 * - [2026-12-15] Añadido diagnóstico informativo seguro `AUDIO_CAPTURE_CLIPPING_WARNING` (`peakL >= 0.88` / `peakR >= 0.88`
 *   RMS de bloque 250ms > límite senoidal `0.707`, onda cuadrada por boost digital `+30 dB` en Windows `USB Audio CODEC`),
 *   100% compatible con telemetría existente y sin disparar auto-remediaciones destructivas ni reinicios a ciegas.
 * - [2026-12-23] Integración de horarios y festivos vía `evaluateStoreSleepWakeStatus` (`lib/store-hours-schedule.ts`):
 *   en cierres por festivo (`isHoliday && !isOpenNow`, ej. Nochebuena/Fin de Año >= 16:00 PT, Navidad todo el día,
 *   Año Nuevo < 11:00 PT) suprime falsas alarmas `MINIPC_OFFLINE_CRITICAL`, `MINIPC_HEARTBEAT_DELAYED`,
 *   `EDGE_CLOSED_CRITICAL`, `EDGE_SINGLE_WINDOW_WARNING`, `SHADOW_RECORDER_DOWN`, `SHADOW_NO_AUDIO_IN_PEAK` y
 *   `THERMAL_TELEMETRY_STALE`, manteniendo activas las alertas de hardware/CPU/SSD/RAM/disco/audio si la PC sigue en línea.
 */

import { supabaseAdmin } from '@/lib/supabase'
import { sendSystemEmail } from '@/lib/system-mailer'
import { sendWebPushToUsers } from '@/lib/web-push'
import { formatStoreDisplayName } from '@/lib/store-display'
import {
  evaluateStoreSleepWakeStatus,
  type SpecialHourOverrideRow,
  type StoreSleepWakeEvaluation,
} from '@/lib/store-hours-schedule'

export type MiniPcHealthSeverity = 'HEALTHY' | 'WARNING' | 'CRITICAL'
export type TrafficWindowKind = 'SUPER_PEAK' | 'LUNCH_AFTERNOON' | 'MORNING_LATE' | 'CLOSED_DEAD_HOURS'

export interface DriveThruHealthSnapshot {
  measuredAt?: string | null
  cpuPackageC?: number | null
  cpuCoreMaxC?: number | null
  cpuDistTjMaxC?: number | null
  cpuPowerW?: number | null
  cpuClockMhz?: number | null
  gpuPowerW?: number | null
  ssdCompositeC?: number | null
  ssdCtrlC?: number | null
  edgeProcs?: number | null
  edgeWindows?: number | null
  shadowRecorderRunning?: boolean | null
  shadowUploaderRunning?: boolean | null
  shadowScheduledToday?: boolean | null
  shadowPendingWavs?: number | null
  shadowLastStatusAgeSec?: number | null
  peakL?: number | null
  peakR?: number | null
  shadowPeakL?: number | null
  shadowPeakR?: number | null
  rmsL?: number | null
  rmsR?: number | null
  shadowRmsL?: number | null
  shadowRmsR?: number | null
  captureVolumePct?: number | null
  captureGainDb?: number | null
  ufo202Ok?: boolean | null
  com3Ok?: boolean | null
  pingMs?: number | null
  wifiSignalPct?: number | null
  thermalEventsLast2h?: number | null
}

export interface MiniPcDeviceRow {
  id: string
  store_code: string
  device_role: string
  display_name: string
  last_heartbeat_at: string | null
  last_ip: string | null
  agent_version: string | null
  telemetry: Record<string, any> | null
}

export interface TrendSample {
  ts: string
  cpuC: number | null
  ssdC: number | null
  ssdCtrlC: number | null
  ramPct: number | null
  diskFreeGb: number | null
  cpuLoadPct: number | null
  pingMs: number | null
}

export interface MiniPcIncident {
  code: string
  severity: 'WARNING' | 'CRITICAL'
  category:
    | 'connectivity'
    | 'reboot'
    | 'thermal_cpu'
    | 'thermal_ssd'
    | 'memory'
    | 'cpu_load'
    | 'disk'
    | 'audio_hardware'
    | 'serial_hardware'
    | 'browser'
    | 'shadow_recorder'
    | 'network'
    | 'telemetry_stale'
  title: string
  detail: string
  recommendedAction: string
  predictive?: boolean
}

export interface PersistedDeviceSentinelState {
  lastStatus: MiniPcHealthSeverity
  activeCodes: string[]
  incidentStartedAt: string | null
  lastAlertSentAt: string | null
  lastAlertSeverity: MiniPcHealthSeverity | null
  lastUptimeSec: number | null
  recentRebootTimestamps: string[]
  trendSamples: TrendSample[]
  lastCheckedAt: string | null
}

export interface PersistedMiniPcSentinelRoot {
  version: number
  updatedAt: string
  paused?: boolean
  pausedAt?: string | null
  pausedReason?: string | null
  devices: Record<string, PersistedDeviceSentinelState>
}

export interface TrafficWindowInfo {
  window: TrafficWindowKind
  labelEs: string
  expectedCarsPerHour: string
  isDriveThruOpen: boolean
  isAgentDeadHours: boolean
  laHour: number
  laMinute: number
  laDayOfWeek: number // 0=Sun..6=Sat
  businessDateLa: string
  laClockLabel: string
}

export interface MiniPcEvaluationResult {
  deviceId: string
  storeCode: string
  storeCleanName: string
  displayName: string
  status: MiniPcHealthSeverity
  trafficWindow: TrafficWindowInfo
  incidents: MiniPcIncident[]
  crossStoreDiagnosis: 'STORE_WIDE_OUTAGE' | 'MINIPC_ISOLATED_FAILURE' | 'PEER_UNKNOWN' | 'ONLINE'
  metrics: {
    heartbeatAgeMin: number | null
    peerOfficeHeartbeatAgeMin: number | null
    uptimeHours: number | null
    cpuPct: number | null
    ramUsedPct: number | null
    diskFreeGb: number | null
    volumePct: number | null
    isMuted: boolean | null
    audioDevice: string | null
    browserRunning: boolean | null
    activeWindowTitle: string | null
    cpuPackageC: number | null
    cpuCoreMaxC: number | null
    cpuDistTjMaxC: number | null
    cpuPowerW: number | null
    cpuClockMhz: number | null
    gpuPowerW: number | null
    ssdCompositeC: number | null
    ssdCtrlC: number | null
    edgeWindows: number | null
    ufo202Ok: boolean | null
    com3Ok: boolean | null
    pingMs: number | null
    wifiSignalPct: number | null
    shadowRecorderRunning: boolean | null
    shadowUploaderRunning: boolean | null
    shadowPendingWavs: number | null
    shadowPeakL: number | null
    shadowPeakR: number | null
    shadowRmsL: number | null
    shadowRmsR: number | null
    captureVolumePct: number | null
    captureGainDb: number | null
    thermalAgeMin: number | null
    lastDriveThruAudioAgeMin: number | null
    cpuTempDeltaPerHr: number | null
    ssdTempDeltaPerHr: number | null
    ramDelta3hPct: number | null
    diskDaysRemaining: number | null
  }
  nextState: PersistedDeviceSentinelState
  dispatchDecision: {
    shouldNotify: boolean
    isRecovery: boolean
    reason: string
  }
}

export interface RunMiniPcHealthCheckOptions {
  dryRun?: boolean
  forceAlert?: boolean
  skipNotify?: boolean
  deviceId?: string | null
}

export interface RunMiniPcHealthCheckReport {
  checkedAt: string
  trafficWindow: TrafficWindowInfo
  dryRun: boolean
  paused?: boolean
  pausedAt?: string | null
  pausedReason?: string | null
  overallStatus: MiniPcHealthSeverity
  devicesChecked: number
  results: Array<{
    evaluation: MiniPcEvaluationResult
    notifications: {
      emailSent: boolean
      pushSent: number
      bellInserted: boolean
      error?: string
    }
  }>
}

const SENTINEL_SERVICE_NAME = 'minipc_health_sentinel'
const ALERT_EMAIL_TO = 'carlos@tacosgavilan.com'
const ALERT_USER_IDS = [47] // Roque / Carlos (2 suscripciones Web Push activas + Campana SM TEG)
const CONTROL_REMOTO_URL = 'https://tacosgavilan.vercel.app/admin/control-remoto'
const MAX_TREND_SAMPLES = 24

/**
 * Umbral físico de recorte cuadrado severo en bloques de 250 ms (`dt-shadow` `PeakRms`).
 * Una onda senoidal pura a 0 dBFS tiene RMS = 1/sqrt(2) ≈ 0.7071; valores >= 0.88 implican
 * onda cuadrada recortada (>75% de muestras planas), destruyendo formantes vocálicos en ASR.
 */
export const AUDIO_CLIPPING_PEAK_RMS_THRESHOLD = 0.88

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function boolOrNull(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v
  if (v === 1 || v === '1' || v === 'true') return true
  if (v === 0 || v === '0' || v === 'false') return false
  return null
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Obtiene hora local exacta de Los Ángeles (PST/PDT automático) y clasifica la ventana
 * operativa real del Drive-Thru de LA Central.
 */
export function classifyTrafficWindow(now: Date = new Date()): TrafficWindowInfo {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now)

  const get = (type: string) => parts.find((p) => p.type === type)?.value || ''
  const year = Number(get('year'))
  const month = Number(get('month'))
  const day = Number(get('day'))
  let hour = Number(get('hour'))
  if (hour === 24) hour = 0
  const minute = Number(get('minute'))
  const wkMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  const dow = wkMap[get('weekday')] ?? 0

  // Día laboral Tacos Gavilan: 06:00 AM -> 05:59 AM del día siguiente
  const utcRef = new Date(Date.UTC(year, month - 1, day, 12, 0, 0))
  if (hour < 6) {
    utcRef.setUTCDate(utcRef.getUTCDate() - 1)
  }
  const businessDow = utcRef.getUTCDay()
  const businessDateLa = utcRef.toISOString().slice(0, 10)

  // Horario oficial Drive-Thru LA Central: abre 8:00 AM; cierra Dom-Mié 02:00 AM, Jue 03:00 AM, Vie-Sáb 04:00 AM
  const closeHour = businessDow === 5 || businessDow === 6 ? 4 : businessDow === 4 ? 3 : 2
  const isDriveThruOpen = hour >= 8 || hour < closeHour

  // Horas muertas del agente Windows (donde heartbeat pasa de 180s a 300s): 04:15 AM – 06:59 AM PT
  const isAgentDeadHours = (hour === 4 && minute >= 15) || hour === 5 || hour === 6

  let window: TrafficWindowKind
  let labelEs: string
  let expectedCarsPerHour: string

  if (hour >= 17 || hour <= 1) {
    window = 'SUPER_PEAK'
    labelEs = 'SÚPER PICO NOCTURNO (Cena + Trasnoche)'
    expectedCarsPerHour = '32–47 carros/h'
  } else if (hour >= 11 && hour <= 16) {
    window = 'LUNCH_AFTERNOON'
    labelEs = 'HORA PICO ALMUERZO / TARDE'
    expectedCarsPerHour = '19–30 carros/h'
  } else if (isDriveThruOpen) {
    window = 'MORNING_LATE'
    labelEs = hour >= 8 ? 'ARRANQUE MATUTINO' : 'TRASNOCHE ABIERTO'
    expectedCarsPerHour = '11–18 carros/h'
  } else {
    window = 'CLOSED_DEAD_HOURS'
    labelEs = 'DRIVE-THRU CERRADO (Madrugada)'
    expectedCarsPerHour = '0 carros/h'
  }

  const ampm = hour >= 12 ? 'PM' : 'AM'
  const h12 = hour % 12 === 0 ? 12 : hour % 12
  const laClockLabel = `${h12}:${String(minute).padStart(2, '0')} ${ampm} PT`

  return {
    window,
    labelEs,
    expectedCarsPerHour,
    isDriveThruOpen,
    isAgentDeadHours,
    laHour: hour,
    laMinute: minute,
    laDayOfWeek: dow,
    businessDateLa,
    laClockLabel,
  }
}

/**
 * Calcula cambio por hora o delta sobre una ventana de tiempo válida (evita 0/0 y NaN).
 */
export function computeSampleDelta(
  samples: TrendSample[],
  nowMs: number,
  extractor: (s: TrendSample) => number | null,
  minAgeMin: number,
  maxAgeMin: number
): { delta: number; perHour: number; elapsedMin: number; baselineValue: number } | null {
  const validCurrent = samples.length > 0 ? extractor(samples[samples.length - 1]) : null
  if (validCurrent === null) return null

  let chosen: { val: number; ageMin: number } | null = null
  for (let i = samples.length - 2; i >= 0; i--) {
    const val = extractor(samples[i])
    if (val === null) continue
    const tMs = Date.parse(samples[i].ts)
    if (!Number.isFinite(tMs)) continue
    const ageMin = (nowMs - tMs) / 60_000
    if (ageMin >= minAgeMin && ageMin <= maxAgeMin) {
      chosen = { val, ageMin }
      // Preferir el punto más antiguo dentro de la ventana para evitar ruido de 1 muestra
    }
  }
  if (!chosen || chosen.ageMin <= 0) return null
  const delta = validCurrent - chosen.val
  const perHour = (delta / chosen.ageMin) * 60
  return {
    delta: round1(delta),
    perHour: round1(perHour),
    elapsedMin: round1(chosen.ageMin),
    baselineValue: chosen.val,
  }
}

/**
 * Decide si corresponde enviar notificación (anti-spam inteligente + alerta inmediata ante nuevos fallos + All Clear).
 */
export function decideAlertDispatch(params: {
  prevState: PersistedDeviceSentinelState
  newStatus: MiniPcHealthSeverity
  newCodes: string[]
  trafficWindow: TrafficWindowInfo
  nowMs: number
  forceAlert?: boolean
}): { shouldNotify: boolean; isRecovery: boolean; reason: string } {
  const { prevState, newStatus, newCodes, trafficWindow, nowMs, forceAlert } = params

  if (forceAlert) {
    return { shouldNotify: true, isRecovery: false, reason: 'forceAlert solicitado manualmente' }
  }

  const prevWasUnhealthy = prevState.lastStatus === 'WARNING' || prevState.lastStatus === 'CRITICAL'

  // 1) Auto-Recuperación (All Clear)
  if (newStatus === 'HEALTHY') {
    if (prevWasUnhealthy) {
      return {
        shouldNotify: true,
        isRecovery: true,
        reason: `Recuperación automática (${prevState.lastStatus} -> HEALTHY)`,
      }
    }
    return { shouldNotify: false, isRecovery: false, reason: 'Sistema óptimo (sin cambios)' }
  }

  // 2) Nueva entrada en incidente o escalación (HEALTHY -> WARNING/CRITICAL o WARNING -> CRITICAL)
  if (prevState.lastStatus === 'HEALTHY') {
    return {
      shouldNotify: true,
      isRecovery: false,
      reason: `Nuevo incidente detectado (HEALTHY -> ${newStatus})`,
    }
  }
  if (prevState.lastStatus === 'WARNING' && newStatus === 'CRITICAL') {
    return {
      shouldNotify: true,
      isRecovery: false,
      reason: 'Escalación inmediata de severidad (WARNING -> CRITICAL)',
    }
  }

  // 3) Apareció un código de falla NUEVO distinto a los ya reportados
  const prevSet = new Set(prevState.activeCodes || [])
  const hasNewCode = newCodes.some((c) => !prevSet.has(c))
  if (hasNewCode) {
    return {
      shouldNotify: true,
      isRecovery: false,
      reason: 'Nuevo escenario de falla detectado mientras había incidente previo',
    }
  }

  // 4) Recordatorio por cooldown si el mismo problema persiste
  const lastAlertMs = prevState.lastAlertSentAt ? Date.parse(prevState.lastAlertSentAt) : NaN
  if (!Number.isFinite(lastAlertMs)) {
    return { shouldNotify: true, isRecovery: false, reason: 'Sin alerta previa registrada para este incidente' }
  }
  const elapsedMin = (nowMs - lastAlertMs) / 60_000
  const isPeak = trafficWindow.window === 'SUPER_PEAK' || trafficWindow.window === 'LUNCH_AFTERNOON'
  const cooldownMin = newStatus === 'CRITICAL' ? (isPeak ? 30 : 60) : 180

  if (elapsedMin >= cooldownMin) {
    return {
      shouldNotify: true,
      isRecovery: false,
      reason: `Recordatorio de incidente persistente (${Math.round(elapsedMin)}m >= ${cooldownMin}m cooldown)`,
    }
  }

  return {
    shouldNotify: false,
    isRecovery: false,
    reason: `En cooldown anti-spam (${Math.round(elapsedMin)}m / ${cooldownMin}m)`,
  }
}

export function createEmptyDeviceState(): PersistedDeviceSentinelState {
  return {
    lastStatus: 'HEALTHY',
    activeCodes: [],
    incidentStartedAt: null,
    lastAlertSentAt: null,
    lastAlertSeverity: null,
    lastUptimeSec: null,
    recentRebootTimestamps: [],
    trendSamples: [],
    lastCheckedAt: null,
  }
}

/**
 * Evalúa los 12 escenarios reactivos y predictivos de una Mini PC Drive-Thru (función pura 100% testeable).
 */
export function evaluateMiniPcHealth(params: {
  device: MiniPcDeviceRow
  peerOfficePc: MiniPcDeviceRow | null
  activeScreenLastFrameAt: string | null
  lastDriveThruAudioAt: string | null
  prevState: PersistedDeviceSentinelState
  now?: Date
  forceAlert?: boolean
  storeSchedule?: StoreSleepWakeEvaluation | null
}): MiniPcEvaluationResult {
  const now = params.now || new Date()
  const nowMs = now.getTime()
  const nowIso = now.toISOString()
  const tw = classifyTrafficWindow(now)
  const storeSchedule = params.storeSchedule ?? null
  const isHolidayClosed = Boolean(
    storeSchedule && (storeSchedule.isClosedAllDayHoliday || (storeSchedule.isHoliday && !storeSchedule.isOpenNow))
  )
  if (storeSchedule && !storeSchedule.isOpenNow) {
    tw.isDriveThruOpen = false
    if (isHolidayClosed) {
      tw.window = 'CLOSED_DEAD_HOURS'
      tw.expectedCarsPerHour = '0 carros/h'
      tw.labelEs = `Cerrado por festivo (${storeSchedule.holidayNameEs || 'Día festivo'})`
    }
  }
  const dev = params.device
  const tel = (dev.telemetry || {}) as Record<string, any>
  const dt = ((tel.driveThruHealth || {}) as DriveThruHealthSnapshot) || {}

  const storeCleanName = formatStoreDisplayName(dev.store_code) || dev.store_code

  // Calcular último latido efectivo (considerando sesión activa de "Ver Pantalla Aquí" para evitar falsas alarmas)
  const hbMs = dev.last_heartbeat_at ? Date.parse(dev.last_heartbeat_at) : NaN
  const screenMs = params.activeScreenLastFrameAt ? Date.parse(params.activeScreenLastFrameAt) : NaN
  const effectiveSeenMs =
    Number.isFinite(hbMs) && Number.isFinite(screenMs)
      ? Math.max(hbMs, screenMs)
      : Number.isFinite(hbMs)
        ? hbMs
        : Number.isFinite(screenMs)
          ? screenMs
          : NaN
  const heartbeatAgeMin = Number.isFinite(effectiveSeenMs) ? round1(Math.max(0, (nowMs - effectiveSeenMs) / 60_000)) : null

  const peerHbMs = params.peerOfficePc?.last_heartbeat_at ? Date.parse(params.peerOfficePc.last_heartbeat_at) : NaN
  const peerOfficeHeartbeatAgeMin = Number.isFinite(peerHbMs) ? round1(Math.max(0, (nowMs - peerHbMs) / 60_000)) : null

  const thermalMs = dt.measuredAt ? Date.parse(dt.measuredAt) : NaN
  const thermalAgeMin = Number.isFinite(thermalMs) ? round1(Math.max(0, (nowMs - thermalMs) / 60_000)) : null

  const lastAudioMs = params.lastDriveThruAudioAt ? Date.parse(params.lastDriveThruAudioAt) : NaN
  const lastDriveThruAudioAgeMin = Number.isFinite(lastAudioMs)
    ? round1(Math.max(0, (nowMs - lastAudioMs) / 60_000))
    : null

  const uptimeSec = numOrNull(tel.uptimeSec)
  const uptimeHours = uptimeSec !== null ? round1(uptimeSec / 3600) : null
  const cpuPct = numOrNull(tel.cpuPct)
  const ramUsedPct = numOrNull(tel.ramUsedPct)
  const diskFreeGb = numOrNull(tel.diskFreeGb)
  const volumePct = numOrNull(tel.volumePct)
  const isMuted = boolOrNull(tel.isMuted)
  const audioDevice = typeof tel.audioDevice === 'string' ? tel.audioDevice : null
  const browserRunning = boolOrNull(tel.browserRunning)
  const activeWindowTitle = typeof tel.activeWindowTitle === 'string' ? tel.activeWindowTitle : null

  const cpuPackageC = numOrNull(dt.cpuPackageC)
  const cpuCoreMaxC = numOrNull(dt.cpuCoreMaxC)
  const cpuDistTjMaxC = numOrNull(dt.cpuDistTjMaxC)
  const cpuPowerW = numOrNull(dt.cpuPowerW)
  const cpuClockMhz = numOrNull(dt.cpuClockMhz)
  const gpuPowerW = numOrNull(dt.gpuPowerW)
  const ssdCompositeC = numOrNull(dt.ssdCompositeC)
  const ssdCtrlC = numOrNull(dt.ssdCtrlC)
  const edgeProcs = numOrNull(dt.edgeProcs)
  const edgeWindows = numOrNull(dt.edgeWindows)
  const ufo202Ok = boolOrNull(dt.ufo202Ok)
  const com3Ok = boolOrNull(dt.com3Ok)
  const pingMs = numOrNull(dt.pingMs)
  const wifiSignalPct = numOrNull(dt.wifiSignalPct)
  const shadowRecorderRunning = boolOrNull(dt.shadowRecorderRunning)
  const shadowUploaderRunning = boolOrNull(dt.shadowUploaderRunning)
  const shadowScheduledToday = boolOrNull(dt.shadowScheduledToday)
  const shadowPendingWavs = numOrNull(dt.shadowPendingWavs)
  const thermalEventsLast2h = numOrNull(dt.thermalEventsLast2h)

  // Compatibilidad 100% con telemetría existente y status.json de dt-shadow (driveThruHealth / dtShadow / shadowStatus / root)
  const dtShadowObj =
    tel.dtShadow && typeof tel.dtShadow === 'object'
      ? (tel.dtShadow as Record<string, any>)
      : tel.shadowStatus && typeof tel.shadowStatus === 'object'
        ? (tel.shadowStatus as Record<string, any>)
        : {}
  const shadowLastStatusAgeSec =
    numOrNull(dt.shadowLastStatusAgeSec) ?? numOrNull(dtShadowObj.ageSec)
  const shadowPeakL =
    numOrNull(dt.peakL) ??
    numOrNull(dt.shadowPeakL) ??
    numOrNull(dtShadowObj.peakL) ??
    numOrNull(tel.peakL)
  const shadowPeakR =
    numOrNull(dt.peakR) ??
    numOrNull(dt.shadowPeakR) ??
    numOrNull(dtShadowObj.peakR) ??
    numOrNull(tel.peakR)
  const shadowRmsL =
    numOrNull(dt.rmsL) ??
    numOrNull(dt.shadowRmsL) ??
    numOrNull(dtShadowObj.rmsL) ??
    numOrNull(tel.rmsL)
  const shadowRmsR =
    numOrNull(dt.rmsR) ??
    numOrNull(dt.shadowRmsR) ??
    numOrNull(dtShadowObj.rmsR) ??
    numOrNull(tel.rmsR)
  const captureVolumePct =
    numOrNull(dt.captureVolumePct) ?? numOrNull(tel.captureVolumePct)
  const captureGainDb =
    numOrNull(dt.captureGainDb) ?? numOrNull(tel.captureGainDb)

  const incidents: MiniPcIncident[] = []

  // --- ESCENARIO 1: Conectividad / Caída + Diagnóstico Cruzado contra PC Oficina ---
  const warnHbMin = tw.isAgentDeadHours ? 12 : 6
  const critHbMin = tw.isAgentDeadHours ? 18 : 10
  let crossStoreDiagnosis: MiniPcEvaluationResult['crossStoreDiagnosis'] = 'ONLINE'
  const isOffline = heartbeatAgeMin === null || heartbeatAgeMin >= warnHbMin

  if (isOffline) {
    const peerIsAlsoDown = peerOfficeHeartbeatAgeMin !== null && peerOfficeHeartbeatAgeMin >= warnHbMin
    const peerIsOnline = peerOfficeHeartbeatAgeMin !== null && peerOfficeHeartbeatAgeMin < warnHbMin
    crossStoreDiagnosis = peerIsAlsoDown
      ? 'STORE_WIDE_OUTAGE'
      : peerIsOnline
        ? 'MINIPC_ISOLATED_FAILURE'
        : 'PEER_UNKNOWN'

    const isCrit = heartbeatAgeMin === null || heartbeatAgeMin >= critHbMin
    const diagLabel =
      crossStoreDiagnosis === 'STORE_WIDE_OUTAGE'
        ? `⚡ CORTE GENERAL DE INTERNET O ENERGÍA EN ${storeCleanName.toUpperCase()} (la PC de Oficina también lleva ${peerOfficeHeartbeatAgeMin} min sin señal)`
        : crossStoreDiagnosis === 'MINIPC_ISOLATED_FAILURE'
          ? `💻 FALLA AISLADA EN LA MINI PC DRIVE-THRU (la PC de Oficina SÍ está en línea hace ${peerOfficeHeartbeatAgeMin} min — el internet de la tienda funciona)`
          : 'Sin referencia reciente de la PC de Oficina para cruce'

    if (!isHolidayClosed) {
      incidents.push({
        code: isCrit ? 'MINIPC_OFFLINE_CRITICAL' : 'MINIPC_HEARTBEAT_DELAYED',
        severity: isCrit ? 'CRITICAL' : 'WARNING',
        category: 'connectivity',
        title: isCrit
          ? `Mini PC CAÍDA / Sin conexión (${heartbeatAgeMin !== null ? `${heartbeatAgeMin} min` : 'nunca vista'})`
          : `Latido de Mini PC demorado (${heartbeatAgeMin} min sin reportar)`,
        detail: `${diagLabel}. Ventana actual: ${tw.labelEs} (${tw.expectedCarsPerHour}).`,
        recommendedAction:
          crossStoreDiagnosis === 'STORE_WIDE_OUTAGE'
            ? 'Verificar módem/router Spectrum/AT&T o energía eléctrica en la sucursal.'
            : 'Revisar en Action1 si responde; si no responde, pedir al gerente verificar corriente USB-C/luz LED de la Mini PC MeLE Quieter 4C y su Wi-Fi.',
        predictive: !isCrit,
      })
    }
  }

  // --- ESCENARIO 2: Reinicio Inesperado y Detección de Crash Loop ---
  const prevReboots = (params.prevState.recentRebootTimestamps || []).filter((iso) => {
    const ms = Date.parse(iso)
    return Number.isFinite(ms) && nowMs - ms <= 6 * 3600_000
  })
  const updatedReboots = [...prevReboots]
  if (
    !isOffline &&
    uptimeSec !== null &&
    params.prevState.lastUptimeSec !== null &&
    uptimeSec + 120 < params.prevState.lastUptimeSec
  ) {
    updatedReboots.push(nowIso)
    const isCrashLoop = updatedReboots.length >= 2
    incidents.push({
      code: isCrashLoop ? 'MINIPC_CRASH_LOOP' : 'MINIPC_UNEXPECTED_REBOOT',
      severity: isCrashLoop ? 'CRITICAL' : 'WARNING',
      category: 'reboot',
      title: isCrashLoop
        ? `Bucle de reinicios detectado (${updatedReboots.length} reinicios en 6h)`
        : `Reinicio inesperado detectado (uptime bajó a ${uptimeHours} h)`,
      detail: `El tiempo encendido cayó de ${round1(params.prevState.lastUptimeSec / 3600)} h a ${uptimeHours} h. Posible micro-corte de luz, sobrecalentamiento o crash de Windows.`,
      recommendedAction:
        'Revisar Visor de Eventos (Event ID 41/6008), verificar que el eliminador USB-C de la Mini PC esté firme y confirmar que las 2 ventanas de Kore abrieron 50/50.',
    })
  }

  // Actualizar ring buffer de tendencias (solo si la Mini PC reportó en línea)
  const nextSamples: TrendSample[] = [...(params.prevState.trendSamples || [])]
  if (!isOffline) {
    const lastSample = nextSamples[nextSamples.length - 1]
    const lastSampleMs = lastSample ? Date.parse(lastSample.ts) : 0
    // Agregar muestra si pasaron >= 5 min desde la última o es la primera
    if (!lastSample || nowMs - lastSampleMs >= 5 * 60_000) {
      nextSamples.push({
        ts: nowIso,
        cpuC: cpuPackageC,
        ssdC: ssdCompositeC,
        ssdCtrlC,
        ramPct: ramUsedPct,
        diskFreeGb,
        cpuLoadPct: cpuPct,
        pingMs,
      })
      while (nextSamples.length > MAX_TREND_SAMPLES) {
        nextSamples.shift()
      }
    }
  }

  const cpuTrend = computeSampleDelta(nextSamples, nowMs, (s) => s.cpuC, 20, 90)
  const ssdTrend = computeSampleDelta(nextSamples, nowMs, (s) => s.ssdC, 20, 90)
  const ssdCtrlTrend = computeSampleDelta(nextSamples, nowMs, (s) => s.ssdCtrlC, 20, 90)
  const ramTrend = computeSampleDelta(nextSamples, nowMs, (s) => s.ramPct, 45, 240)
  const diskTrend = computeSampleDelta(nextSamples, nowMs, (s) => s.diskFreeGb, 120, 720)

  let diskDaysRemaining: number | null = null
  if (diskTrend && diskTrend.perHour < -0.05 && diskFreeGb !== null && diskFreeGb > 0) {
    const gbPerDay = Math.abs(diskTrend.perHour) * 24
    if (gbPerDay > 0) {
      diskDaysRemaining = round1(diskFreeGb / gbPerDay)
    }
  }

  // Solo evaluar sensores locales si la Mini PC NO está completamente offline (para no duplicar ruido cuando ya está caída)
  if (!isOffline) {
    // --- ESCENARIO 3: Temperatura CPU Intel N100 (Reactivo + Predictivo) ---
    const effCpuC = cpuCoreMaxC !== null && cpuPackageC !== null ? Math.max(cpuCoreMaxC, cpuPackageC) : cpuPackageC ?? cpuCoreMaxC
    if ((effCpuC !== null && effCpuC >= 85) || (thermalEventsLast2h !== null && thermalEventsLast2h > 0)) {
      incidents.push({
        code: 'CPU_THERMAL_CRITICAL',
        severity: 'CRITICAL',
        category: 'thermal_cpu',
        title: `Sobrecalentamiento CRÍTICO del Intel N100 (${effCpuC ?? '?'} °C)`,
        detail: `CPU Package=${cpuPackageC ?? '?'} °C, Core Max=${cpuCoreMaxC ?? '?'} °C (margen TjMax=${cpuDistTjMaxC ?? '?'} °C, potencia=${cpuPowerW ?? '?'} W, eventos térmicos 2h=${thermalEventsLast2h ?? 0}).`,
        recommendedAction:
          'Ventilar inmediatamente la Mini PC (retirar objetos encima o ponerla vertical) y revisar qué proceso está disparando el CPU en Control Remoto.',
      })
    } else if (
      (effCpuC !== null && effCpuC >= 76) ||
      (cpuDistTjMaxC !== null && cpuDistTjMaxC <= 28) ||
      (cpuTrend !== null && cpuTrend.delta >= 6 && effCpuC !== null && effCpuC >= 68)
    ) {
      const isTrend = !(effCpuC !== null && effCpuC >= 76)
      incidents.push({
        code: isTrend ? 'CPU_THERMAL_RISING_TREND' : 'CPU_THERMAL_WARNING',
        severity: 'WARNING',
        category: 'thermal_cpu',
        title: isTrend
          ? `Tendencia térmica en ascenso del Intel N100 (+${cpuTrend?.delta} °C en ${cpuTrend?.elapsedMin} min → ${effCpuC} °C)`
          : `Temperatura elevada del Intel N100 (${effCpuC} °C)`,
        detail: `CPU en ${effCpuC} °C (margen TjMax=${cpuDistTjMaxC ?? '?'} °C, ritmo ${cpuTrend ? `${cpuTrend.perHour >= 0 ? '+' : ''}${cpuTrend.perHour} °C/h` : 'N/A'}, potencia=${cpuPowerW ?? '?'} W).`,
        recommendedAction:
          'Verificar flujo de aire alrededor de la MeLE Quieter 4C y confirmar que GPU/Edge siga en 0% antes de la hora pico.',
        predictive: true,
      })
    }

    // --- ESCENARIO 4: Temperatura SSD NVMe (Compuesta + Controlador) ---
    if ((ssdCompositeC !== null && ssdCompositeC >= 78) || (ssdCtrlC !== null && ssdCtrlC >= 82)) {
      incidents.push({
        code: 'SSD_THERMAL_CRITICAL',
        severity: 'CRITICAL',
        category: 'thermal_ssd',
        title: `SSD NVMe al límite térmico (Comp=${ssdCompositeC ?? '?'} °C / Ctrl=${ssdCtrlC ?? '?'} °C)`,
        detail: 'El SSD BIWIN 512G está rozando su límite crítico de 84–86 °C; riesgo inminente de congelamiento de Windows o corrupción de grabación.',
        recommendedAction: 'Mejorar ventilación física de la Mini PC de inmediato (alejar de calor del rack HME).',
      })
    } else if (
      (ssdCompositeC !== null && ssdCompositeC >= 70) ||
      (ssdCtrlC !== null && ssdCtrlC >= 76) ||
      (ssdTrend !== null && ssdTrend.delta >= 6 && ssdCompositeC !== null && ssdCompositeC >= 64) ||
      (ssdCtrlTrend !== null && ssdCtrlTrend.delta >= 7 && ssdCtrlC !== null && ssdCtrlC >= 70)
    ) {
      incidents.push({
        code: 'SSD_THERMAL_WARNING',
        severity: 'WARNING',
        category: 'thermal_ssd',
        title: `SSD NVMe calentándose (Comp=${ssdCompositeC ?? '?'} °C / Ctrl=${ssdCtrlC ?? '?'} °C)`,
        detail: `Margen restante bajo aviso de 84 °C reducido${ssdTrend ? ` (ritmo ${ssdTrend.perHour >= 0 ? '+' : ''}${ssdTrend.perHour} °C/h)` : ''}.`,
        recommendedAction: 'Colocar la Mini PC de lado o con espacio libre alrededor para bajar 5–8 °C el chasis.',
        predictive: true,
      })
    }

    // --- ESCENARIO 5: Memoria RAM / Fuga Predictiva + CPU Sostenido ---
    if (ramUsedPct !== null && ramUsedPct >= 90) {
      incidents.push({
        code: 'RAM_CRITICAL',
        severity: 'CRITICAL',
        category: 'memory',
        title: `Memoria RAM crítica (${ramUsedPct}% usada)`,
        detail: 'Riesgo inminente de cierre forzado (OOM) de Edge o congelamiento del audio de Kore Drive-Thru.',
        recommendedAction: 'Reiniciar limpiamente Microsoft Edge desde Control Remoto o programar reinicio controlado.',
      })
    } else if (
      (ramUsedPct !== null && ramUsedPct >= 80) ||
      (ramTrend !== null && ramTrend.delta >= 12 && ramUsedPct !== null && ramUsedPct >= 68)
    ) {
      const isLeak = !(ramUsedPct !== null && ramUsedPct >= 80)
      incidents.push({
        code: isLeak ? 'RAM_LEAK_PREDICTED' : 'RAM_HIGH_WARNING',
        severity: 'WARNING',
        category: 'memory',
        title: isLeak
          ? `Posible fuga de RAM detectada (+${ramTrend?.delta}% en ${ramTrend?.elapsedMin} min → ${ramUsedPct}%)`
          : `Uso elevado de RAM (${ramUsedPct}%)`,
        detail: `Tendencia ascendente de memoria que podría saturar los 15.7 GB si continúa.`,
        recommendedAction: 'Revisar pestañas de Edge o reiniciar Edge en una pausa sin carros.',
        predictive: true,
      })
    }

    const prevSampleCpu = nextSamples.length >= 2 ? nextSamples[nextSamples.length - 2].cpuLoadPct : null
    if (cpuPct !== null && cpuPct >= 92 && (prevSampleCpu === null || prevSampleCpu >= 80)) {
      incidents.push({
        code: 'CPU_SATURATED_CRITICAL',
        severity: 'CRITICAL',
        category: 'cpu_load',
        title: `CPU Intel N100 saturado sostenidamente (${cpuPct}%)`,
        detail: 'Carga sostenida muy alta; riesgo de cortes en el audio de Kore y sobrecalentamiento rápido.',
        recommendedAction: 'Inspeccionar procesos activos por Control Remoto / PowerShell y verificar si algún proceso se colgó.',
      })
    } else if (cpuPct !== null && cpuPct >= 75 && prevSampleCpu !== null && prevSampleCpu >= 70) {
      incidents.push({
        code: 'CPU_LOAD_HIGH_WARNING',
        severity: 'WARNING',
        category: 'cpu_load',
        title: `Carga sostenida de CPU elevada (${cpuPct}%)`,
        detail: `Dos mediciones consecutivas >= 70% (${prevSampleCpu}% -> ${cpuPct}%).`,
        recommendedAction: 'Revisar consumo de Edge, Windows Defender o procesos en segundo plano.',
        predictive: true,
      })
    }

    // --- ESCENARIO 6: Espacio en Disco SSD (Reactivo + Proyección de Llenado) ---
    if (diskFreeGb !== null && diskFreeGb < 15) {
      incidents.push({
        code: 'DISK_CRITICAL_LOW',
        severity: 'CRITICAL',
        category: 'disk',
        title: `Disco SSD casi lleno (solo ${diskFreeGb} GB libres)`,
        detail: 'Riesgo inminente de detener las grabaciones WAV y desestabilizar Windows 11.',
        recommendedAction: 'Depurar audios antiguos ya subidos en C:\\ProgramData\\TEG-RemoteAgent\\dt-shadow\\archive.',
      })
    } else if (
      (diskFreeGb !== null && diskFreeGb < 40) ||
      (diskDaysRemaining !== null && diskDaysRemaining < 5)
    ) {
      incidents.push({
        code: 'DISK_FILL_PREDICTED',
        severity: 'WARNING',
        category: 'disk',
        title: `Espacio en disco bajando (${diskFreeGb} GB libres${diskDaysRemaining ? ` · ~${diskDaysRemaining} días restantes` : ''})`,
        detail: 'Proyección preventiva de espacio en C: antes de alcanzar zona crítica.',
        recommendedAction: 'Limpiar archivos temporales o grabaciones locales antiguas ya respaldadas en Supabase.',
        predictive: true,
      })
    }

    // --- ESCENARIO 7: Behringer UFO202-BK + 52Pi USB Isolator + Volumen/Mute ---
    const audioMissingUsb = audioDevice !== null && !/usb/i.test(audioDevice)
    if (ufo202Ok === false || audioMissingUsb) {
      incidents.push({
        code: 'UFO202_DISCONNECTED',
        severity: 'CRITICAL',
        category: 'audio_hardware',
        title: 'Behringer UFO202-BK desconectado o no es dispositivo de audio activo',
        detail: `ufo202Ok=${String(ufo202Ok)}, audioDevice="${audioDevice || 'NINGUNO'}". Los dos postes del Drive-Thru (J7 y J16) quedan sin audio.`,
        recommendedAction: 'Verificar físicamente el cable USB del 52Pi Isolator + Behringer UFO202-BK conectado a la Mini PC.',
      })
    } else if (isMuted === true || (volumePct !== null && volumePct < 80)) {
      incidents.push({
        code: 'AUDIO_MUTED_OR_LOW',
        severity: tw.isDriveThruOpen ? 'CRITICAL' : 'WARNING',
        category: 'audio_hardware',
        title: isMuted
          ? 'Audio de la Mini PC SILENCIADO (Mute = ON)'
          : `Volumen de salida bajo (${volumePct}% — esperado >= 80%)`,
        detail: `El volumen del Behringer UFO202-BK se alteró (vol=${volumePct}%, mute=${String(isMuted)}).`,
        recommendedAction: 'Enviar comando "Quitar Mute / Volumen 100%" desde /admin/control-remoto.',
      })
    }

    // --- ESCENARIO 7B: Diagnóstico Informativo Seguro — Saturación Severa / Clipping Cuadrado de Captura ---
    // NOTA DE SEGURIDAD: 100% informativo (cero auto-remediación destructiva, no mata ni reinicia Edge/dt-shadow).
    const isShadowPeakFresh = shadowLastStatusAgeSec === null || shadowLastStatusAgeSec <= 1800
    const clipL = isShadowPeakFresh && shadowPeakL !== null && shadowPeakL >= AUDIO_CLIPPING_PEAK_RMS_THRESHOLD
    const clipR = isShadowPeakFresh && shadowPeakR !== null && shadowPeakR >= AUDIO_CLIPPING_PEAK_RMS_THRESHOLD
    if (clipL || clipR) {
      const clippedLanes =
        clipL && clipR
          ? 'Carril 1 (peakL) y Carril 2 (peakR)'
          : clipL
            ? 'Carril 1 (peakL)'
            : 'Carril 2 (peakR)'
      const maxPeak = Math.max(
        clipL && shadowPeakL !== null ? shadowPeakL : 0,
        clipR && shadowPeakR !== null ? shadowPeakR : 0
      )
      const captureGainNote =
        captureGainDb !== null || captureVolumePct !== null
          ? ` (captura Windows=${captureVolumePct !== null ? `${captureVolumePct}%` : 'N/A'}${captureGainDb !== null ? ` / ${captureGainDb >= 0 ? '+' : ''}${captureGainDb} dB` : ''})`
          : ''
      incidents.push({
        code: 'AUDIO_CAPTURE_CLIPPING_WARNING',
        severity: 'WARNING',
        category: 'audio_hardware',
        title: `Saturación severa de captura de audio (${clippedLanes}: peakRMS=${maxPeak.toFixed(3)} >= ${AUDIO_CLIPPING_PEAK_RMS_THRESHOLD} — clipping cuadrado)`,
        detail: `dt-shadow reporta peakL=${shadowPeakL !== null ? shadowPeakL.toFixed(4) : 'N/A'}, peakR=${shadowPeakR !== null ? shadowPeakR.toFixed(4) : 'N/A'} (rmsL=${shadowRmsL !== null ? shadowRmsL.toFixed(4) : 'N/A'}, rmsR=${shadowRmsR !== null ? shadowRmsR.toFixed(4) : 'N/A'})${captureGainNote}. Un RMS de bloque de 250 ms >= ${AUDIO_CLIPPING_PEAK_RMS_THRESHOLD} (por encima del máximo senoidal 0.7071) indica onda cuadrada con recorte digital severo en Microphone (USB Audio CODEC), degradando formantes vocálicos para Gemini Live. Diagnóstico informativo seguro (sin auto-remediación ni reinicio de procesos).`,
        recommendedAction:
          'Calibrar ganancia escalonada manualmente en pausa sin fila: bajar Microphone (USB Audio CODEC) en Windows 11 a +5.0..+6.0 dB (~73%–75%) y subir HME EOS|HD BS6200 Line Out a 12–13 (sin reiniciar Edge ni detener procesos en vivo).',
        predictive: true,
      })
    }

    // --- ESCENARIO 8: Cable USB-Serial FTDI (COM3 Relés HME J1) ---
    if (com3Ok === false) {
      incidents.push({
        code: 'COM3_SERIAL_DISCONNECTED',
        severity: 'CRITICAL',
        category: 'serial_hardware',
        title: 'Cable USB-Serial FTDI (COM3 — Relés HME) desconectado',
        detail: 'Windows ya no detecta el puerto COM3. Se pierde la detección física de llegada de carros (DSR) y headset.',
        recommendedAction: 'Revisar conexión física del cable FTDI USB-Serial entre la Mini PC y los relés J1 del HME.',
      })
    }

    // --- ESCENARIO 9: Microsoft Edge Dual-Lane ---
    if (tw.isDriveThruOpen) {
      if (browserRunning === false || edgeWindows === 0 || edgeProcs === 0) {
        incidents.push({
          code: 'EDGE_CLOSED_CRITICAL',
          severity: 'CRITICAL',
          category: 'browser',
          title: 'Microsoft Edge cerrado en horario de Drive-Thru',
          detail: `browserRunning=${String(browserRunning)}, edgeProcs=${edgeProcs ?? 'N/A'}, edgeWindows=${edgeWindows ?? 'N/A'}. Las ventanas de Kore Drive-Thru están cerradas.`,
          recommendedAction: 'Ejecutar TEG-DriveThru-AutoEdge desde Control Remoto o verificar si Edge crasheó.',
        })
      } else if (edgeWindows === 1) {
        incidents.push({
          code: 'EDGE_SINGLE_WINDOW_WARNING',
          severity: 'WARNING',
          category: 'browser',
          title: 'Solo 1 ventana de Edge abierta (falta 1 carril)',
          detail: 'Se esperan 2 ventanas acopladas 50/50 (Carril 1 J7 + Carril 2 J16).',
          recommendedAction: 'Verificar en Action1 o relanzar TEG-DriveThru-AutoEdge con -Force.',
          predictive: true,
        })
      }
    }

    // --- ESCENARIO 10: Grabador Shadow & Flujo de Audios Reales en Hora Pico ---
    // Solo alertar cuando DT_SHADOW_INGEST_ENABLED=true (si Shadow está pausado intencionalmente para ahorro de Gemini, evitar falsas alarmas)
    const isShadowEnabledByEnv = String(process.env.DT_SHADOW_INGEST_ENABLED || '').trim().toLowerCase() === 'true'
    const isShadowActiveWindow = tw.isDriveThruOpen && !(tw.laHour === 8 && tw.laMinute < 15)
    if (isShadowEnabledByEnv && shadowScheduledToday === true && isShadowActiveWindow) {
      if (shadowRecorderRunning === false || shadowUploaderRunning === false) {
        incidents.push({
          code: 'SHADOW_RECORDER_DOWN',
          severity: 'CRITICAL',
          category: 'shadow_recorder',
          title: 'Grabador Shadow Drive-Thru detenido en horario programado',
          detail: `RECORDER=${String(shadowRecorderRunning)}, UPLOADER=${String(shadowUploaderRunning)} durante ${tw.labelEs}.`,
          recommendedAction: 'Relanzar C:\\ProgramData\\TEG-RemoteAgent\\dt-shadow\\start-dt-shadow-shift.ps1 vía Control Remoto.',
        })
      } else if (shadowPendingWavs !== null && shadowPendingWavs >= 15) {
        incidents.push({
          code: 'SHADOW_UPLOAD_BACKLOG',
          severity: 'WARNING',
          category: 'shadow_recorder',
          title: `Cola de audios sin subir acumulada (${shadowPendingWavs} WAVs pendientes)`,
          detail: 'El uploader está rezagado subiendo clips a Supabase (posible degradación de Wi-Fi o token).',
          recommendedAction: 'Revisar C:\\ProgramData\\TEG-RemoteAgent\\dt-shadow\\uploader.log vía Control Remoto.',
          predictive: true,
        })
      } else if (
        tw.window === 'SUPER_PEAK' &&
        lastDriveThruAudioAgeMin !== null &&
        lastDriveThruAudioAgeMin >= 45
      ) {
        incidents.push({
          code: 'SHADOW_NO_AUDIO_IN_PEAK',
          severity: 'WARNING',
          category: 'shadow_recorder',
          title: `Sin clips nuevos de Drive-Thru hace ${lastDriveThruAudioAgeMin} min en SÚPER PICO`,
          detail: `En ${tw.labelEs} normalmente entran ${tw.expectedCarsPerHour}, pero no hay clips nuevos en los últimos ${lastDriveThruAudioAgeMin} min.`,
          recommendedAction: 'Confirmar si el cable de audio HME -> UFO202 o el switch LINE/PHONO fue movido.',
          predictive: true,
        })
      }
    }

    // --- ESCENARIO 11: Degradación de Red / Wi-Fi ---
    if (pingMs !== null && pingMs < 0) {
      incidents.push({
        code: 'WIFI_PING_FAILED',
        severity: 'WARNING',
        category: 'network',
        title: 'Fallo de ping a 8.8.8.8 detectado en la Mini PC',
        detail: 'La Mini PC reportó fallo de ping ICMP (posible pérdida de paquetes intermitente en Wi-Fi).',
        recommendedAction: 'Monitorear estabilidad Wi-Fi de LA Central; considerar cable Ethernet directo si persiste.',
        predictive: true,
      })
    } else if ((pingMs !== null && pingMs >= 120) || (wifiSignalPct !== null && wifiSignalPct < 50)) {
      incidents.push({
        code: 'WIFI_DEGRADED_WARNING',
        severity: 'WARNING',
        category: 'network',
        title: `Red Wi-Fi degradada (ping=${pingMs ?? '?'} ms · señal=${wifiSignalPct ?? '?'}%)`,
        detail: 'Alta latencia o señal débil que puede causar cortes de voz en vivo con Kore Drive-Thru.',
        recommendedAction: 'Revisar ubicación de la antena/Mini PC o conectar por cable Ethernet.',
        predictive: true,
      })
    }

    // --- ESCENARIO 12: Telemetría Térmica / Hardware Obsoleta (El propio monitor dejó de reportar) ---
    const maxThermalStaleMin = tw.window === 'SUPER_PEAK' || tw.window === 'LUNCH_AFTERNOON' ? 40 : 85
    if (!isHolidayClosed && (thermalAgeMin === null || thermalAgeMin > maxThermalStaleMin)) {
      incidents.push({
        code: 'THERMAL_TELEMETRY_STALE',
        severity: 'WARNING',
        category: 'telemetry_stale',
        title:
          thermalAgeMin === null
            ? 'Sin lecturas de sensores térmicos (LibreHardwareMonitor) recibidas aún'
            : `Lecturas térmicas retrasadas (última hace ${thermalAgeMin} min)`,
        detail: `La tarea TEG-MiniPC-Thermal-Hourly no ha actualizado driveThruHealth en los últimos ${maxThermalStaleMin} min.`,
        recommendedAction: 'Verificar el estado de la tarea TEG-MiniPC-Thermal-Hourly y servicio PawnIO en la Mini PC.',
        predictive: true,
      })
    }
  }

  const hasCritical = incidents.some((i) => i.severity === 'CRITICAL')
  const hasWarning = incidents.some((i) => i.severity === 'WARNING')
  const status: MiniPcHealthSeverity = hasCritical ? 'CRITICAL' : hasWarning ? 'WARNING' : 'HEALTHY'
  const activeCodes = incidents.map((i) => i.code).sort()

  const dispatchDecision = decideAlertDispatch({
    prevState: params.prevState,
    newStatus: status,
    newCodes: activeCodes,
    trafficWindow: tw,
    nowMs,
    forceAlert: params.forceAlert,
  })

  const nextState: PersistedDeviceSentinelState = {
    lastStatus: status,
    activeCodes,
    incidentStartedAt:
      status === 'HEALTHY'
        ? null
        : params.prevState.incidentStartedAt || nowIso,
    lastAlertSentAt: dispatchDecision.shouldNotify ? nowIso : params.prevState.lastAlertSentAt,
    lastAlertSeverity: dispatchDecision.shouldNotify ? status : params.prevState.lastAlertSeverity,
    lastUptimeSec: !isOffline && uptimeSec !== null ? uptimeSec : params.prevState.lastUptimeSec,
    recentRebootTimestamps: updatedReboots,
    trendSamples: nextSamples,
    lastCheckedAt: nowIso,
  }

  return {
    deviceId: dev.id,
    storeCode: dev.store_code,
    storeCleanName,
    displayName: dev.display_name,
    status,
    trafficWindow: tw,
    incidents,
    crossStoreDiagnosis,
    metrics: {
      heartbeatAgeMin,
      peerOfficeHeartbeatAgeMin,
      uptimeHours,
      cpuPct,
      ramUsedPct,
      diskFreeGb,
      volumePct,
      isMuted,
      audioDevice,
      browserRunning,
      activeWindowTitle,
      cpuPackageC,
      cpuCoreMaxC,
      cpuDistTjMaxC,
      cpuPowerW,
      cpuClockMhz,
      gpuPowerW,
      ssdCompositeC,
      ssdCtrlC,
      edgeWindows,
      ufo202Ok,
      com3Ok,
      pingMs,
      wifiSignalPct,
      shadowRecorderRunning,
      shadowUploaderRunning,
      shadowPendingWavs,
      shadowPeakL,
      shadowPeakR,
      shadowRmsL,
      shadowRmsR,
      captureVolumePct,
      captureGainDb,
      thermalAgeMin,
      lastDriveThruAudioAgeMin,
      cpuTempDeltaPerHr: cpuTrend?.perHour ?? null,
      ssdTempDeltaPerHr: ssdTrend?.perHour ?? null,
      ramDelta3hPct: ramTrend?.delta ?? null,
      diskDaysRemaining,
    },
    nextState,
    dispatchDecision,
  }
}

async function loadSentinelRootState(): Promise<PersistedMiniPcSentinelRoot> {
  try {
    const { data } = await supabaseAdmin
      .from('integrations')
      .select('access_token')
      .eq('service_name', SENTINEL_SERVICE_NAME)
      .maybeSingle()

    if (data?.access_token) {
      const parsed = JSON.parse(data.access_token)
      if (parsed && typeof parsed === 'object' && parsed.devices && typeof parsed.devices === 'object') {
        return parsed as PersistedMiniPcSentinelRoot
      }
    }
  } catch (err) {
    console.warn('⚠️ [MiniPcSentinel] Error cargando estado persistido:', err)
  }
  return { version: 1, updatedAt: new Date().toISOString(), devices: {} }
}

async function saveSentinelRootState(root: PersistedMiniPcSentinelRoot): Promise<void> {
  const nowIso = new Date().toISOString()
  root.updatedAt = nowIso
  const serialized = JSON.stringify(root)
  const farFutureIso = new Date(Date.now() + 3650 * 24 * 60 * 60 * 1000).toISOString()

  const { data: existing, error: selErr } = await supabaseAdmin
    .from('integrations')
    .select('id')
    .eq('service_name', SENTINEL_SERVICE_NAME)
    .maybeSingle()

  if (selErr) {
    throw new Error(`[MiniPcSentinel] Error leyendo estado previo en integrations: ${selErr.message}`)
  }

  if (existing?.id) {
    const { error: updErr } = await supabaseAdmin
      .from('integrations')
      .update({
        access_token: serialized,
        expires_at: farFutureIso,
        updated_at: nowIso,
      })
      .eq('id', existing.id)
    if (updErr) {
      throw new Error(`[MiniPcSentinel] Error actualizando estado en integrations: ${updErr.message}`)
    }
  } else {
    const { error: insErr } = await supabaseAdmin.from('integrations').insert({
      service_name: SENTINEL_SERVICE_NAME,
      access_token: serialized,
      refresh_token: 'minipc_sentinel_state',
      token_type: 'sentinel_state',
      expires_at: farFutureIso,
      updated_at: nowIso,
    })
    if (insErr) {
      throw new Error(`[MiniPcSentinel] Error insertando estado en integrations: ${insErr.message}`)
    }
  }
}

function buildMiniPcAlertEmail(
  ev: MiniPcEvaluationResult,
  prevIncidentStartedAt: string | null,
  action1Url: string | null
): { subject: string; html: string; pushTitle: string; pushBody: string } {
  const isRecovery = ev.dispatchDecision.isRecovery
  const isCrit = ev.status === 'CRITICAL'
  const storeName = ev.storeCleanName

  let durationLabel = ''
  if (isRecovery && prevIncidentStartedAt) {
    const mins = Math.max(1, Math.round((Date.now() - Date.parse(prevIncidentStartedAt)) / 60_000))
    durationLabel = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins} min`
  }

  const subject = isRecovery
    ? `✅ [RECUPERADA] Mini PC Drive-Thru ${storeName} volvió a estado ÓPTIMO — Tacos Gavilan`
    : isCrit
      ? `🚨 [CRÍTICO] Mini PC Drive-Thru ${storeName}: ${ev.incidents[0]?.title || 'Falla crítica'} — Tacos Gavilan`
      : `⚠️ [ALERTA PREDICTIVA] Mini PC Drive-Thru ${storeName}: ${ev.incidents[0]?.title || 'Riesgo detectado'} — Tacos Gavilan`

  const pushTitle = isRecovery
    ? `✅ Mini PC ${storeName} Recuperada`
    : isCrit
      ? `🚨 CRÍTICO Mini PC ${storeName}`
      : `⚠️ Predictivo Mini PC ${storeName}`

  const pushBody = isRecovery
    ? `Todas las métricas volvieron a estado óptimo${durationLabel ? ` (duración: ${durationLabel})` : ''}. CPU ${ev.metrics.cpuPackageC ?? '?'}°C · SSD ${ev.metrics.ssdCompositeC ?? '?'}°C.`
    : `${ev.incidents.map((i) => i.title).slice(0, 2).join(' | ')} (${ev.trafficWindow.laClockLabel})`

  const badgeBg = isRecovery ? '#10b981' : isCrit ? '#dc2626' : '#d97706'
  const badgeText = isRecovery
    ? 'RECUPERADA / ALL CLEAR'
    : isCrit
      ? 'CRÍTICO — ACCIÓN INMEDIATA'
      : 'ALERTA PREDICTIVA — ANTES DE CAÍDA'

  const m = ev.metrics
  const incidentsHtml = ev.incidents
    .map(
      (inc) => `
      <div style="border-left:4px solid ${inc.severity === 'CRITICAL' ? '#dc2626' : '#d97706'};background:${inc.severity === 'CRITICAL' ? '#fef2f2' : '#fffbeb'};padding:12px 14px;border-radius:6px;margin-bottom:10px;">
        <div style="font-weight:700;color:#0f172a;font-size:14px;">
          ${inc.severity === 'CRITICAL' ? '🚨' : '⚠️'} ${escapeHtml(inc.title)}
          ${inc.predictive ? '<span style="background:#fef3c7;color:#92400e;font-size:11px;padding:2px 6px;border-radius:4px;margin-left:6px;">PREDICTIVA</span>' : ''}
        </div>
        <div style="color:#334155;font-size:13px;margin-top:4px;">${escapeHtml(inc.detail)}</div>
        <div style="color:#0f172a;font-size:12px;margin-top:6px;"><strong>Acción sugerida:</strong> ${escapeHtml(inc.recommendedAction)}</div>
      </div>`
    )
    .join('')

  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
    <div style="background:#ffffff;border-bottom:3px solid ${badgeBg};padding:18px 22px;">
      <div style="font-size:12px;color:#64748b;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;">Tacos Gavilan — Centinela Mini PC Drive-Thru</div>
      <div style="font-size:20px;font-weight:700;color:#0f172a;margin-top:4px;">${escapeHtml(ev.displayName)}</div>
      <div style="margin-top:8px;">
        <span style="display:inline-block;background:${badgeBg};color:#ffffff;font-weight:700;font-size:12px;padding:4px 10px;border-radius:6px;">${badgeText}</span>
        <span style="display:inline-block;background:#f1f5f9;color:#334155;font-weight:600;font-size:12px;padding:4px 10px;border-radius:6px;margin-left:6px;">${escapeHtml(ev.trafficWindow.labelEs)} · ${escapeHtml(ev.trafficWindow.expectedCarsPerHour)}</span>
      </div>
    </div>

    <div style="padding:18px 22px;">
      ${
        isRecovery
          ? `<div style="background:#ecfdf5;border:1px solid #a7f3d0;color:#065f46;padding:14px;border-radius:8px;margin-bottom:14px;font-size:14px;">
              <strong>✅ Sistema Recuperado:</strong> La Mini PC de <strong>${escapeHtml(storeName)}</strong> regresó a estado <strong>ÓPTIMO</strong> con 0 alertas activas${durationLabel ? ` (duración del incidente: <strong>${escapeHtml(durationLabel)}</strong>)` : ''}.
            </div>`
          : incidentsHtml
      }

      <div style="font-size:13px;font-weight:700;color:#0f172a;margin:14px 0 8px 0;">Telemetría Real de la Mini PC (${escapeHtml(ev.trafficWindow.laClockLabel)})</div>
      <table style="width:100%;border-collapse:collapse;font-size:13px;color:#1e293b;">
        <tr>
          <td style="padding:7px 10px;border:1px solid #e2e8f0;background:#f8fafc;"><strong>Último latido</strong></td>
          <td style="padding:7px 10px;border:1px solid #e2e8f0;">${m.heartbeatAgeMin !== null ? `hace ${m.heartbeatAgeMin} min` : 'N/A'} (PC Oficina: ${m.peerOfficeHeartbeatAgeMin !== null ? `hace ${m.peerOfficeHeartbeatAgeMin} min` : 'N/A'})</td>
        </tr>
        <tr>
          <td style="padding:7px 10px;border:1px solid #e2e8f0;background:#f8fafc;"><strong>CPU Intel N100</strong></td>
          <td style="padding:7px 10px;border:1px solid #e2e8f0;"><strong>${m.cpuPackageC ?? 'N/A'} °C</strong> (máx ${m.cpuCoreMaxC ?? 'N/A'} °C · margen TjMax ${m.cpuDistTjMaxC ?? 'N/A'} °C · ${m.cpuPowerW ?? 'N/A'} W · carga ${m.cpuPct ?? 'N/A'}%)</td>
        </tr>
        <tr>
          <td style="padding:7px 10px;border:1px solid #e2e8f0;background:#f8fafc;"><strong>SSD NVMe</strong></td>
          <td style="padding:7px 10px;border:1px solid #e2e8f0;">Compuesta <strong>${m.ssdCompositeC ?? 'N/A'} °C</strong> · Controlador <strong>${m.ssdCtrlC ?? 'N/A'} °C</strong> · Libre: ${m.diskFreeGb ?? 'N/A'} GB</td>
        </tr>
        <tr>
          <td style="padding:7px 10px;border:1px solid #e2e8f0;background:#f8fafc;"><strong>RAM / Uptime / Red</strong></td>
          <td style="padding:7px 10px;border:1px solid #e2e8f0;">RAM ${m.ramUsedPct ?? 'N/A'}% · Encendida ${m.uptimeHours ?? 'N/A'} h · Ping ${m.pingMs ?? 'N/A'} ms · Wi-Fi ${m.wifiSignalPct ?? 'N/A'}%</td>
        </tr>
        <tr>
          <td style="padding:7px 10px;border:1px solid #e2e8f0;background:#f8fafc;"><strong>Hardware Drive-Thru</strong></td>
          <td style="padding:7px 10px;border:1px solid #e2e8f0;">UFO202: <strong>${m.ufo202Ok === true ? 'OK' : m.ufo202Ok === false ? 'CAÍDO' : 'N/A'}</strong> · COM3 FTDI: <strong>${m.com3Ok === true ? 'OK' : m.com3Ok === false ? 'CAÍDO' : 'N/A'}</strong> · Vol: ${m.volumePct ?? 'N/A'}% · Edge: <strong>${m.edgeWindows !== null ? `${m.edgeWindows} ventanas` : m.browserRunning === true ? 'Activo' : m.browserRunning === false ? 'CERRADO' : 'N/A'}</strong></td>
        </tr>
        <tr>
          <td style="padding:7px 10px;border:1px solid #e2e8f0;background:#f8fafc;"><strong>Grabador Shadow</strong></td>
          <td style="padding:7px 10px;border:1px solid #e2e8f0;">Recorder: ${m.shadowRecorderRunning === true ? 'ON' : m.shadowRecorderRunning === false ? 'OFF' : 'N/A'} · Uploader: ${m.shadowUploaderRunning === true ? 'ON' : m.shadowUploaderRunning === false ? 'OFF' : 'N/A'} · Pendientes: ${m.shadowPendingWavs ?? 'N/A'}${m.shadowPeakL !== null || m.shadowPeakR !== null ? ` · Peak250ms: L=${m.shadowPeakL !== null ? m.shadowPeakL.toFixed(3) : 'N/A'} / R=${m.shadowPeakR !== null ? m.shadowPeakR.toFixed(3) : 'N/A'}` : ''}</td>
        </tr>
      </table>

      <div style="margin-top:18px;text-align:center;">
        <a href="${CONTROL_REMOTO_URL}" style="display:inline-block;background:#dc2626;color:#ffffff;text-decoration:none;font-weight:700;padding:10px 18px;border-radius:8px;font-size:13px;">Abrir Control Remoto SM TEG</a>
        ${
          action1Url
            ? `<a href="${escapeHtml(action1Url)}" style="display:inline-block;background:#ffffff;color:#0f172a;border:1px solid #cbd5e1;text-decoration:none;font-weight:700;padding:10px 16px;border-radius:8px;font-size:13px;margin-left:8px;">Abrir Action1</a>`
            : ''
        }
      </div>
    </div>

    <div style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:10px 22px;font-size:11px;color:#64748b;">
      Motivo del envío: ${escapeHtml(ev.dispatchDecision.reason)} · SM TEG Tacos Gavilan (Monitoreo Predictivo Automático).
    </div>
  </div>`

  return { subject, html, pushTitle, pushBody }
}

/**
 * Pausa o reactiva el Centinela Predictivo de la Mini PC en `public.integrations` (`minipc_health_sentinel`).
 * Al reactivar (`paused = false`), reinicia incidentes y cooldowns previos para arrancar limpio sin falsas alarmas.
 */
export async function setMiniPcSentinelPaused(
  paused: boolean,
  reason?: string | null
): Promise<{ paused: boolean; pausedAt: string | null; pausedReason: string | null }> {
  const nowIso = new Date().toISOString()
  const root = await loadSentinelRootState()
  root.paused = paused
  root.pausedAt = paused ? nowIso : null
  root.pausedReason = paused ? (reason || 'Pausado manualmente por administrador').slice(0, 300) : null

  if (!paused) {
    for (const devId of Object.keys(root.devices || {})) {
      root.devices[devId] = {
        ...createEmptyDeviceState(),
        lastCheckedAt: nowIso,
      }
    }
  }

  await saveSentinelRootState(root)
  return {
    paused: Boolean(root.paused),
    pausedAt: root.pausedAt ?? null,
    pausedReason: root.pausedReason ?? null,
  }
}

/**
 * Ejecuta el chequeo completo en producción contra Supabase (`remote_fleet_devices` + `integrations` + `dt_kore_sim_sessions`).
 */
export async function runMiniPcHealthCheck(
  options: RunMiniPcHealthCheckOptions = {}
): Promise<RunMiniPcHealthCheckReport> {
  const now = new Date()
  const nowIso = now.toISOString()
  const dryRun = Boolean(options.dryRun)
  const forceAlert = Boolean(options.forceAlert)
  const skipNotify = Boolean(options.skipNotify)

  // 0) Cargar estado persistido primero: si el centinela está en pausa, salir de inmediato sin consultas ni alertas
  const rootState = await loadSentinelRootState()
  if (rootState.paused === true && !forceAlert) {
    return {
      checkedAt: nowIso,
      trafficWindow: classifyTrafficWindow(now),
      dryRun,
      paused: true,
      pausedAt: rootState.pausedAt ?? null,
      pausedReason: rootState.pausedReason ?? null,
      overallStatus: 'HEALTHY',
      devicesChecked: 0,
      results: [],
    }
  }

  // 1) Leer solo columnas escalares + telemetry de Mini PCs Drive-Thru y PCs Oficina de esas mismas tiendas
  let q = supabaseAdmin
    .from('remote_fleet_devices')
    .select('id, store_code, device_role, display_name, last_heartbeat_at, last_ip, agent_version, telemetry')
    .eq('device_type', 'windows_pc')
    .eq('device_role', 'drivethru_audio_pc')
    .limit(20)

  if (options.deviceId) {
    q = q.eq('id', options.deviceId)
  }

  const { data: miniPcs, error: miniErr } = await q
  if (miniErr) throw new Error(`Error leyendo Mini PCs Drive-Thru: ${miniErr.message}`)

  const targetMiniPcs = (miniPcs || []) as MiniPcDeviceRow[]
  const storeCodes = Array.from(new Set(targetMiniPcs.map((d) => d.store_code).filter(Boolean)))

  // 2) Leer PCs de oficina hermanas para diagnóstico cruzado (corte de tienda vs falla aislada)
  const peerByStore = new Map<string, MiniPcDeviceRow>()
  if (storeCodes.length > 0) {
    const { data: peers } = await supabaseAdmin
      .from('remote_fleet_devices')
      .select('id, store_code, device_role, display_name, last_heartbeat_at, last_ip, agent_version, telemetry')
      .eq('device_type', 'windows_pc')
      .eq('device_role', 'office_speaker_pc')
      .in('store_code', storeCodes)
      .limit(20)
    for (const p of (peers || []) as MiniPcDeviceRow[]) {
      peerByStore.set(p.store_code, p)
    }
  }

  // 3) Sesiones activas de pantalla remota (evita falsas alarmas si Carlos está usando "Ver Pantalla Aquí")
  const activeScreenByDevice = new Map<string, string>()
  if (targetMiniPcs.length > 0) {
    const cutoffScreenIso = new Date(now.getTime() - 15 * 60_000).toISOString()
    const { data: screens } = await supabaseAdmin
      .from('remote_fleet_screen_sessions')
      .select('device_id, last_frame_at')
      .in(
        'device_id',
        targetMiniPcs.map((d) => d.id)
      )
      .eq('status', 'active')
      .gte('last_frame_at', cutoffScreenIso)
      .limit(20)
    for (const s of (screens || []) as Array<{ device_id: string; last_frame_at: string | null }>) {
      if (s.last_frame_at) {
        const prev = activeScreenByDevice.get(s.device_id)
        if (!prev || s.last_frame_at > prev) {
          activeScreenByDevice.set(s.device_id, s.last_frame_at)
        }
      }
    }
  }

  // 4) Última sesión de audio Drive-Thru recibida (O(1) con ORDER BY started_at DESC LIMIT 1)
  let lastDriveThruAudioAt: string | null = null
  try {
    const { data: lastAudio } = await supabaseAdmin
      .from('dt_kore_sim_sessions')
      .select('started_at')
      .order('started_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    lastDriveThruAudioAt = lastAudio?.started_at || null
  } catch {
    lastDriveThruAudioAt = null
  }

  // 5) URL de Action1 global (para botón directo en el correo)
  let action1Url: string | null = null
  try {
    const { data: settingsRow } = await supabaseAdmin
      .from('remote_fleet_settings')
      .select('action1_org_url')
      .eq('id', 'global')
      .maybeSingle()
    action1Url = settingsRow?.action1_org_url || null
  } catch {
    action1Url = null
  }

  // 5b) Horarios de sucursal y festivos (consultas escalares secuenciales para suprimir falsas alarmas en cierres festivos)
  interface StoreScheduleRow {
    id: number
    code: string | null
    name: string | null
    weekly_hours: unknown
    opening_time: string | null
    closing_time: string | null
  }
  const normalizeStoreKey = (v: string | null | undefined): string =>
    String(v || '').replace(/[^a-z0-9]/gi, '').toUpperCase()
  const storeByKey = new Map<string, StoreScheduleRow>()
  let specialHoursRows: SpecialHourOverrideRow[] = []

  if (targetMiniPcs.length > 0) {
    try {
      const { data: storeRows, error: storeErr } = await supabaseAdmin
        .from('stores')
        .select('id, code, name, weekly_hours, opening_time, closing_time')
        .limit(30)
      if (storeErr) {
        console.warn('[minipc-health-sentinel] WARN leyendo stores para horarios festivos:', storeErr.message)
      } else {
        for (const s of (storeRows || []) as StoreScheduleRow[]) {
          const kc = normalizeStoreKey(s.code)
          const kn = normalizeStoreKey(s.name)
          if (kc) storeByKey.set(kc, s)
          if (kn && !storeByKey.has(kn)) storeByKey.set(kn, s)
        }
      }
    } catch (err: any) {
      console.warn('[minipc-health-sentinel] WARN error inesperado leyendo stores:', err?.message || err)
    }

    try {
      const cutoffDateIso = new Date(now.getTime() - 2 * 86_400_000).toISOString().slice(0, 10)
      const { data: spRows, error: spErr } = await supabaseAdmin
        .from('phone_special_hours')
        .select('store_id, event_date, holiday_name, is_closed, open_time, close_time')
        .gte('event_date', cutoffDateIso)
        .order('event_date', { ascending: true })
        .limit(80)
      if (spErr) {
        console.warn('[minipc-health-sentinel] WARN leyendo phone_special_hours:', spErr.message)
      } else if (Array.isArray(spRows)) {
        specialHoursRows = spRows as SpecialHourOverrideRow[]
      }
    } catch (err: any) {
      console.warn('[minipc-health-sentinel] WARN error inesperado leyendo phone_special_hours:', err?.message || err)
    }
  }

  // 6) Evaluar cada Mini PC contra su estado previo persistido (ya cargado en paso 0)
  const results: RunMiniPcHealthCheckReport['results'] = []
  let overallStatus: MiniPcHealthSeverity = 'HEALTHY'

  for (const dev of targetMiniPcs) {
    const prevState = rootState.devices[dev.id] || createEmptyDeviceState()
    const matchedStore =
      storeByKey.get(normalizeStoreKey(dev.store_code)) ||
      storeByKey.get(normalizeStoreKey(formatStoreDisplayName(dev.store_code))) ||
      null
    const storeSchedule = matchedStore
      ? evaluateStoreSleepWakeStatus({
          storeId: matchedStore.id,
          weeklyHours: matchedStore.weekly_hours,
          openingTime: matchedStore.opening_time,
          closingTime: matchedStore.closing_time,
          specialHours: specialHoursRows.filter((r) => r.store_id === null || r.store_id === matchedStore.id),
          now,
        })
      : null
    const evaluation = evaluateMiniPcHealth({
      device: dev,
      peerOfficePc: peerByStore.get(dev.store_code) || null,
      activeScreenLastFrameAt: activeScreenByDevice.get(dev.id) || null,
      lastDriveThruAudioAt,
      prevState,
      now,
      forceAlert,
      storeSchedule,
    })

    if (evaluation.status === 'CRITICAL') {
      overallStatus = 'CRITICAL'
    } else if (evaluation.status === 'WARNING' && overallStatus !== 'CRITICAL') {
      overallStatus = 'WARNING'
    }

    const notifications = {
      emailSent: false,
      pushSent: 0,
      bellInserted: false,
      error: undefined as string | undefined,
    }

    if (evaluation.dispatchDecision.shouldNotify && !dryRun && !skipNotify) {
      const msg = buildMiniPcAlertEmail(evaluation, prevState.incidentStartedAt, action1Url)
      const errors: string[] = []

      // Canal 1: Correo institucional (noreply@tacosgavilan.com -> carlos@tacosgavilan.com)
      try {
        await sendSystemEmail({
          fromName: 'Centinela Mini PC Drive-Thru',
          to: ALERT_EMAIL_TO,
          subject: msg.subject,
          html: msg.html,
        })
        notifications.emailSent = true
      } catch (err: any) {
        errors.push(`email:${err?.message || 'error'}`)
      }

      // Canal 2: Web Push nativo al celular/PC de Carlos (user_id = 47)
      try {
        const pushRes = await sendWebPushToUsers({
          userIds: ALERT_USER_IDS,
          payload: {
            title: msg.pushTitle,
            body: msg.pushBody,
            url: '/admin/control-remoto',
            tag: `teg-minipc-${dev.store_code.toLowerCase()}`,
          },
        })
        notifications.pushSent = pushRes.sent
      } catch (err: any) {
        errors.push(`push:${err?.message || 'error'}`)
      }

      // Canal 3: Campana Global con sonido en SM TEG (public.notifications)
      try {
        const { error: bellErr } = await supabaseAdmin.from('notifications').insert({
          user_id: String(ALERT_USER_IDS[0]),
          type: evaluation.dispatchDecision.isRecovery ? 'minipc_recovery' : 'minipc_health_alert',
          title: msg.pushTitle,
          message: msg.pushBody,
          link: '/admin/control-remoto',
          reference_type: 'remote_fleet_device',
          reference_id: dev.id,
          is_read: false,
          read: false,
        })
        if (!bellErr) {
          notifications.bellInserted = true
        } else {
          errors.push(`bell:${bellErr.message}`)
        }
      } catch (err: any) {
        errors.push(`bell:${err?.message || 'error'}`)
      }

      if (errors.length > 0) {
        notifications.error = errors.join(' ; ')
      }
    }

    rootState.devices[dev.id] = evaluation.nextState
    results.push({ evaluation, notifications })
  }

  if (!dryRun && targetMiniPcs.length > 0) {
    await saveSentinelRootState(rootState)
  }

  return {
    checkedAt: nowIso,
    trafficWindow: classifyTrafficWindow(now),
    dryRun,
    overallStatus,
    devicesChecked: targetMiniPcs.length,
    results,
  }
}
