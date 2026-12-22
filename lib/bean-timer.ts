/**
 * @module lib/bean-timer
 * @description Motor determinístico de los 3 Cronómetros Dedicados de Cocina Trasera / Bodega
 *   (`/inventory/preparador/bodega`) para Tacos Gavilan (orden físico en cocina):
 *   1. `T1` -> `FRIJOLES_OLLA` (Frijoles de la Olla)
 *   2. `T2` -> `FRIJOLES_MOLIDOS` (Frijoles Molidos)
 *   3. `T3` -> `CHAMPURRADO` (Champurrado)
 *
 * @businessRules
 * - Exactamente 3 cronómetros fijos 1-a-1 (uno por producto) sin botones `+ H / M / S -` en la tableta de cocina.
 * - Cada gerente/manager puede editar los tiempos que determine para su sucursal desde la PC del Manager
 *   (`/order-ready-board`, `/inventory/preparador` o `/inventory/preparador/bodega` en escritorio), persistidos en
 *   `public.bean_timer_store_presets` (con respaldo global en `public.bean_timer_presets`) y sincronizados en
 *   `< 1s` vía Supabase Realtime hacia la tableta de Bodega.
 * - Día laboral Tacos Gavilan (`America/Los_Angeles`): inicia a las 6:00 AM y cierra a las 5:59:59 AM del día siguiente.
 *   Turno `AM`: 06:00:00 a 16:59:59 | Turno `PM`: 17:00:00 a 05:59:59.
 * - Al llegar a `00:00:00`, el cronómetro entra en `ALARMING`, dispara `/sounds/alarm.mp3` amplificado + voz femenina
 *   oficial `Kore` (`"Apagar Frijoles Molidos."` / `"Apagar Frijoles de la Olla."` / `"Apagar Champurrado."`),
 *   contabiliza `overtime_seconds` y registra el resultado exacto en `bean_cooking_logs`.
 *
 * @dataFlow
 * - `bean_timer_presets` + `bean_timer_store_presets` + `bean_cooking_logs` <-> `/api/preparador/bean-timer`
 *   <-> `BeanCookingTimerTFS4` (Tableta Bodega) & `KitchenTimersSettingsModal` (PC del Manager).
 *
 * @notes
 * - Mantiene compatibilidad de lectura histórica para registros legacy `FRIJOLES_ENTEROS` en `bean_cooking_logs`.
 * - Cálculos protegidos contra divisiones por cero (`0/0`), `NaN`, `Infinity` y deriva de `setInterval`.
 * - 2026-12-10: Intercambiada la posición física de frijoles (`T1 = FRIJOLES_OLLA`, `T2 = FRIJOLES_MOLIDOS`, `T3 = CHAMPURRADO`)
 *   para coincidir 1:1 con el orden físico de las ollas en cocina trasera; `dbLogRowToActiveSession` siempre mapea por `product_key`.
 * - 2026-12-21: Soporte de tiempos de cocción diferenciados por cantidad de bolsas de Champurrado
 *   (`CHAMPURRADO` = 1 Bolsa [15 min], `CHAMPURRADO_2` = 2 Bolsas [20 min], `CHAMPURRADO_3` = 3 Bolsas [25 min]),
 *   ajustables directamente desde la tableta en minutos enteros y persistidos por sucursal en `bean_timer_store_presets`.
 */

export const BEAN_TIMER_CHANNELS = ['T1', 'T2', 'T3'] as const
export type BeanTimerChannelId = (typeof BEAN_TIMER_CHANNELS)[number]

export const BEAN_PRODUCT_KEYS = ['FRIJOLES_OLLA', 'FRIJOLES_MOLIDOS', 'CHAMPURRADO'] as const
export type BeanProductKey = (typeof BEAN_PRODUCT_KEYS)[number]

/** Llaves persistidas en `bean_timer_presets` y `bean_timer_store_presets` (incluye 2 y 3 bolsas de Champurrado). */
export const BEAN_PRESET_KEYS = [
  'FRIJOLES_OLLA',
  'FRIJOLES_MOLIDOS',
  'CHAMPURRADO',
  'CHAMPURRADO_2',
  'CHAMPURRADO_3',
] as const
export type BeanPresetKey = (typeof BEAN_PRESET_KEYS)[number]
export type ChampurradoBagCountKey = 1 | 2 | 3

/** Incluye `FRIJOLES_ENTEROS` solo para lectura limpia de registros históricos antiguos en bitácora. */
export type BeanHistoryProductKey = BeanProductKey | 'FRIJOLES_ENTEROS'

export type BeanTimerLogStatus = 'RUNNING' | 'ALARMING' | 'COMPLETED' | 'CANCELLED'

/** Mapeo canónico 1-a-1 entre cada producto y su cronómetro dedicado (orden físico en cocina). */
export const PRODUCT_TO_CHANNEL: Record<BeanProductKey, BeanTimerChannelId> = {
  FRIJOLES_OLLA: 'T1',
  FRIJOLES_MOLIDOS: 'T2',
  CHAMPURRADO: 'T3',
}

export const CHANNEL_TO_PRODUCT: Record<BeanTimerChannelId, BeanProductKey> = {
  T1: 'FRIJOLES_OLLA',
  T2: 'FRIJOLES_MOLIDOS',
  T3: 'CHAMPURRADO',
}

export const DEFAULT_BEAN_TIMER_PRESETS: Record<BeanPresetKey, number> = {
  FRIJOLES_MOLIDOS: 12 * 60, // 12:00 min por defecto (editable por manager)
  FRIJOLES_OLLA: 11 * 60, // 11:00 min por defecto (editable por manager)
  CHAMPURRADO: 15 * 60, // 15:00 min por defecto — 1 Bolsa (+ 1 Gal Agua)
  CHAMPURRADO_2: 20 * 60, // 20:00 min por defecto — 2 Bolsas (+ 2 Gal Agua)
  CHAMPURRADO_3: 25 * 60, // 25:00 min por defecto — 3 Bolsas (+ 3 Gal Agua)
}

export const MIN_BEAN_PRESET_SECONDS = 10
export const MAX_BEAN_PRESET_SECONDS = 12 * 60 * 60 // 12 horas máx
export const MIN_CHAMPURRADO_TABLET_MINUTES = 5
export const MAX_CHAMPURRADO_TABLET_MINUTES = 90
export const MAX_ACTIVE_BEAN_TIMER_AGE_MS = 6 * 60 * 60 * 1000 // 6 horas máx de vigencia para sesiones activas

// Configuración acústica de alta potencia (misma alarma de Tableta 1 + voz oficial Kore amplificadas)
export const BEAN_TIMER_ALARM_SOUND_URL = '/sounds/alarm.mp3' as const
export const BEAN_TIMER_OFFICIAL_VOICE = 'Kore' as const
export const BEAN_TIMER_ALARM_BOOST_GAIN = 3.4
export const BEAN_TIMER_ALARM_DUCKED_GAIN = 0.22
export const BEAN_TIMER_KORE_VOICE_BOOST_GAIN = 2.8
export const BEAN_TIMER_STATIC_WAV_VERSION = '3' as const

export type BeanTimerPresetMap = Record<BeanPresetKey, number>

export interface ActiveBeanChannelSession {
  logId: string | null
  channelId: BeanTimerChannelId
  productKey: BeanProductKey
  targetSeconds: number
  startedAtMs: number
  expectedEndAtMs: number
  alarmTriggeredAtMs: number | null
  businessDate: string
  shiftPeriod: 'AM' | 'PM'
  startedBy?: string | null
}

export type BeanChannelsStateMap = Record<BeanTimerChannelId, ActiveBeanChannelSession | null>

export interface BeanChannelLiveSnapshot {
  channelId: BeanTimerChannelId
  productKey: BeanProductKey
  state: 'IDLE' | 'RUNNING' | 'ALARMING'
  session: ActiveBeanChannelSession | null
  remainingSeconds: number
  overtimeSeconds: number
  progressPct: number
  hoursPart: string
  minutesPart: string
  secondsPart: string
  formattedMain: string
  formattedOvertime: string | null
}

export interface BeanCookingHistoryEntry {
  id: string
  store_id: number
  business_date: string
  shift_period: 'AM' | 'PM'
  channel_id: string
  product_key: BeanHistoryProductKey
  target_seconds: number
  started_at: string
  expected_end_at: string
  alarm_triggered_at: string | null
  completed_at: string | null
  overtime_seconds: number
  status: BeanTimerLogStatus
  started_by: string | null
  completed_by: string | null
}

export interface ChannelColorSpec {
  id: BeanTimerChannelId
  productKey: BeanProductKey
  accentHex: string
  badgeBg: string
  badgeBorder: string
  badgeText: string
  ledIdle: string
  ledIdleLight: string
  ledRunning: string
  ledAlarm: string
  rowActiveBorder: string
  rowActiveBorderLight: string
  progressBar: string
  startBtnClass: string
}

export const COOPER_TFS4_CHANNEL_SPECS: Record<BeanTimerChannelId, ChannelColorSpec> = {
  T1: {
    id: 'T1',
    productKey: 'FRIJOLES_OLLA',
    accentHex: '#15803D',
    badgeBg: 'bg-emerald-600',
    badgeBorder: 'border-emerald-300',
    badgeText: 'text-white',
    ledIdle: 'bg-emerald-950 border-emerald-800/70',
    ledIdleLight: 'bg-emerald-100 border-emerald-400',
    ledRunning: 'bg-emerald-500 border-emerald-200 shadow-[0_0_12px_rgba(16,185,129,0.75)]',
    ledAlarm: 'bg-red-500 border-red-200 shadow-[0_0_18px_rgba(239,68,68,0.95)]',
    rowActiveBorder: 'border-emerald-500/80',
    rowActiveBorderLight: 'border-emerald-600',
    progressBar: 'bg-emerald-600',
    startBtnClass:
      'bg-emerald-600 hover:bg-emerald-700 border-emerald-500 border-b-emerald-800 text-white',
  },
  T2: {
    id: 'T2',
    productKey: 'FRIJOLES_MOLIDOS',
    accentHex: '#D97706',
    badgeBg: 'bg-amber-600',
    badgeBorder: 'border-amber-300',
    badgeText: 'text-white',
    ledIdle: 'bg-amber-950 border-amber-800/70',
    ledIdleLight: 'bg-amber-100 border-amber-400',
    ledRunning: 'bg-amber-500 border-amber-200 shadow-[0_0_12px_rgba(245,158,11,0.75)]',
    ledAlarm: 'bg-red-500 border-red-200 shadow-[0_0_18px_rgba(239,68,68,0.95)]',
    rowActiveBorder: 'border-amber-500/80',
    rowActiveBorderLight: 'border-amber-600',
    progressBar: 'bg-amber-500',
    startBtnClass:
      'bg-amber-600 hover:bg-amber-700 border-amber-500 border-b-amber-800 text-white',
  },
  T3: {
    id: 'T3',
    productKey: 'CHAMPURRADO',
    accentHex: '#2563EB',
    badgeBg: 'bg-blue-600',
    badgeBorder: 'border-blue-300',
    badgeText: 'text-white',
    ledIdle: 'bg-blue-950 border-blue-800/70',
    ledIdleLight: 'bg-blue-100 border-blue-400',
    ledRunning: 'bg-blue-500 border-blue-200 shadow-[0_0_12px_rgba(59,130,246,0.75)]',
    ledAlarm: 'bg-red-500 border-red-200 shadow-[0_0_18px_rgba(239,68,68,0.95)]',
    rowActiveBorder: 'border-blue-500/80',
    rowActiveBorderLight: 'border-blue-600',
    progressBar: 'bg-blue-600',
    startBtnClass:
      'bg-blue-600 hover:bg-blue-700 border-blue-500 border-b-blue-800 text-white',
  },
}

export function createEmptyBeanChannelsMap(): BeanChannelsStateMap {
  return {
    T1: null,
    T2: null,
    T3: null,
  }
}

export function isValidBeanChannelId(val: unknown): val is BeanTimerChannelId {
  return typeof val === 'string' && (BEAN_TIMER_CHANNELS as readonly string[]).includes(val)
}

export function isValidBeanProductKey(val: unknown): val is BeanProductKey {
  return typeof val === 'string' && (BEAN_PRODUCT_KEYS as readonly string[]).includes(val)
}

export function getChannelForProduct(productKey: BeanProductKey): BeanTimerChannelId {
  return PRODUCT_TO_CHANNEL[productKey]
}

export function getProductForChannel(channelId: BeanTimerChannelId): BeanProductKey {
  return CHANNEL_TO_PRODUCT[channelId]
}

/**
 * Sanitiza y valida segundos de cocción de un preset evitando `0`, negativos, `NaN` o `Infinity`.
 */
export function sanitizeBeanPresetSeconds(raw: unknown, fallbackSeconds: number): number {
  const num = Number(raw)
  if (!Number.isFinite(num)) return fallbackSeconds
  const rounded = Math.round(num)
  if (rounded < MIN_BEAN_PRESET_SECONDS || rounded > MAX_BEAN_PRESET_SECONDS) {
    return fallbackSeconds
  }
  return rounded
}

export function sanitizeBeanPresetMap(raw?: Partial<Record<string, unknown>> | null): BeanTimerPresetMap {
  const champ1 = sanitizeBeanPresetSeconds(
    raw?.CHAMPURRADO,
    DEFAULT_BEAN_TIMER_PRESETS.CHAMPURRADO
  )
  const champ2Fallback = Math.max(DEFAULT_BEAN_TIMER_PRESETS.CHAMPURRADO_2, champ1)
  const champ2 = sanitizeBeanPresetSeconds(raw?.CHAMPURRADO_2, champ2Fallback)
  const champ3Fallback = Math.max(DEFAULT_BEAN_TIMER_PRESETS.CHAMPURRADO_3, champ2)
  const champ3 = sanitizeBeanPresetSeconds(raw?.CHAMPURRADO_3, champ3Fallback)

  return {
    FRIJOLES_MOLIDOS: sanitizeBeanPresetSeconds(
      raw?.FRIJOLES_MOLIDOS ?? raw?.FRIJOLES_ENTEROS,
      DEFAULT_BEAN_TIMER_PRESETS.FRIJOLES_MOLIDOS
    ),
    FRIJOLES_OLLA: sanitizeBeanPresetSeconds(
      raw?.FRIJOLES_OLLA,
      DEFAULT_BEAN_TIMER_PRESETS.FRIJOLES_OLLA
    ),
    CHAMPURRADO: champ1,
    CHAMPURRADO_2: champ2,
    CHAMPURRADO_3: champ3,
  }
}

/** Normaliza cantidad de bolsas de Champurrado para cronómetro a `1 | 2 | 3`. */
export function normalizeChampurradoBagCount(raw: unknown): ChampurradoBagCountKey {
  const num = Math.round(Number(raw))
  if (num >= 3) return 3
  if (num === 2) return 2
  return 1
}

/** Devuelve la llave de preset (`CHAMPURRADO`, `CHAMPURRADO_2` o `CHAMPURRADO_3`) según cantidad de bolsas. */
export function getChampurradoPresetKeyForBags(bags: unknown): 'CHAMPURRADO' | 'CHAMPURRADO_2' | 'CHAMPURRADO_3' {
  const count = normalizeChampurradoBagCount(bags)
  if (count === 3) return 'CHAMPURRADO_3'
  if (count === 2) return 'CHAMPURRADO_2'
  return 'CHAMPURRADO'
}

/** Devuelve los segundos de cocción configurados para `1`, `2` o `3` bolsas de Champurrado. */
export function getChampurradoPresetSecondsForBags(
  presets: Partial<Record<string, unknown>> | null | undefined,
  bags: unknown
): number {
  const safe = sanitizeBeanPresetMap(presets)
  const key = getChampurradoPresetKeyForBags(bags)
  return safe[key]
}

/** Devuelve mapa limpio de minutos enteros `{ 1, 2, 3 }` para mostrar y editar en la tableta. */
export function getChampurradoBagMinutesMap(
  presets: Partial<Record<string, unknown>> | null | undefined
): Record<ChampurradoBagCountKey, number> {
  const safe = sanitizeBeanPresetMap(presets)
  return {
    1: Math.max(1, Math.round(safe.CHAMPURRADO / 60)),
    2: Math.max(1, Math.round(safe.CHAMPURRADO_2 / 60)),
    3: Math.max(1, Math.round(safe.CHAMPURRADO_3 / 60)),
  }
}

/**
 * Calcula `businessDate` (YYYY-MM-DD) y `shiftPeriod` ('AM' | 'PM') en `America/Los_Angeles`
 * respetando estrictamente la jornada laboral de Tacos Gavilan (6:00 AM -> 5:59:59 AM)
 * y el inicio del turno PM a las 5:00 PM (17:00), sin depender del huso horario local del servidor.
 */
export function resolveBeanBusinessContext(input: Date | number | string = Date.now()): {
  businessDate: string
  shiftPeriod: 'AM' | 'PM'
  laHour: number
  laMinute: number
} {
  const dateObj = input instanceof Date ? input : new Date(input)
  const validDate = Number.isFinite(dateObj.getTime()) ? dateObj : new Date()

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(validDate)

  const getPart = (type: string) => parts.find((p) => p.type === type)?.value || '00'
  const year = parseInt(getPart('year'), 10)
  const month = parseInt(getPart('month'), 10)
  let day = parseInt(getPart('day'), 10)
  let hour = parseInt(getPart('hour'), 10)
  const minute = parseInt(getPart('minute'), 10)
  if (hour === 24) hour = 0

  let targetYear = year
  let targetMonth = month

  if (hour < 6) {
    const prevUtc = new Date(Date.UTC(year, month - 1, day - 1, 12, 0, 0))
    targetYear = prevUtc.getUTCFullYear()
    targetMonth = prevUtc.getUTCMonth() + 1
    day = prevUtc.getUTCDate()
  }

  const businessDate = `${String(targetYear).padStart(4, '0')}-${String(targetMonth).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  const shiftPeriod: 'AM' | 'PM' = hour >= 6 && hour < 17 ? 'AM' : 'PM'

  return {
    businessDate,
    shiftPeriod,
    laHour: hour,
    laMinute: minute,
  }
}

export function splitSecondsToHmsParts(totalSeconds: number): {
  hoursPart: string
  minutesPart: string
  secondsPart: string
  formatted: string
} {
  const safe = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0
  const hours = Math.floor(safe / 3600)
  const minutes = Math.floor((safe % 3600) / 60)
  const seconds = safe % 60

  const hoursPart = String(hours).padStart(2, '0')
  const minutesPart = String(minutes).padStart(2, '0')
  const secondsPart = String(seconds).padStart(2, '0')

  return {
    hoursPart,
    minutesPart,
    secondsPart,
    formatted: `${hoursPart}:${minutesPart}:${secondsPart}`,
  }
}

export function formatPresetDurationCompact(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0
  const h = Math.floor(safe / 3600)
  const m = Math.floor((safe % 3600) / 60)
  const s = safe % 60
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function formatOvertimeLabel(overtimeSeconds: number): string {
  const safe = Number.isFinite(overtimeSeconds) ? Math.max(0, Math.floor(overtimeSeconds)) : 0
  return `+${formatPresetDurationCompact(safe)}`
}

export function evaluateChannelLiveSnapshot(
  channelId: BeanTimerChannelId,
  session: ActiveBeanChannelSession | null | undefined,
  nowMs: number = Date.now(),
  presetSecondsFallback?: number
): BeanChannelLiveSnapshot {
  const productKey = session?.productKey || CHANNEL_TO_PRODUCT[channelId]

  if (!session) {
    const idleParts = splitSecondsToHmsParts(presetSecondsFallback ?? DEFAULT_BEAN_TIMER_PRESETS[productKey])
    return {
      channelId,
      productKey,
      state: 'IDLE',
      session: null,
      remainingSeconds: presetSecondsFallback ?? DEFAULT_BEAN_TIMER_PRESETS[productKey],
      overtimeSeconds: 0,
      progressPct: 0,
      hoursPart: idleParts.hoursPart,
      minutesPart: idleParts.minutesPart,
      secondsPart: idleParts.secondsPart,
      formattedMain: idleParts.formatted,
      formattedOvertime: null,
    }
  }

  const safeTarget = Math.max(1, Number(session.targetSeconds) || 1)
  const diffMs = session.expectedEndAtMs - nowMs

  if (diffMs > 0) {
    const remainingSeconds = Math.min(safeTarget, Math.max(1, Math.ceil(diffMs / 1000)))
    const elapsed = Math.max(0, safeTarget - remainingSeconds)
    const progressPct = Math.min(100, Math.max(0, (elapsed / safeTarget) * 100))
    const parts = splitSecondsToHmsParts(remainingSeconds)

    return {
      channelId,
      productKey,
      state: 'RUNNING',
      session,
      remainingSeconds,
      overtimeSeconds: 0,
      progressPct,
      hoursPart: parts.hoursPart,
      minutesPart: parts.minutesPart,
      secondsPart: parts.secondsPart,
      formattedMain: parts.formatted,
      formattedOvertime: null,
    }
  }

  const overtimeMs = Math.max(0, nowMs - session.expectedEndAtMs)
  const overtimeSeconds = Math.floor(overtimeMs / 1000)

  return {
    channelId,
    productKey,
    state: 'ALARMING',
    session,
    remainingSeconds: 0,
    overtimeSeconds,
    progressPct: 100,
    hoursPart: '00',
    minutesPart: '00',
    secondsPart: '00',
    formattedMain: '00:00:00',
    formattedOvertime: formatOvertimeLabel(overtimeSeconds),
  }
}

/**
 * Cada producto tiene su cronómetro dedicado 1-a-1 (`FRIJOLES_OLLA -> T1`, `FRIJOLES_MOLIDOS -> T2`, `CHAMPURRADO -> T3`).
 * Devuelve ese canal si está libre (`IDLE`), o `null` si ese cronómetro ya está corriendo/sonando.
 */
export function pickTargetChannelForStart(
  channels: BeanChannelsStateMap,
  productOrChannel?: BeanProductKey | BeanTimerChannelId | null
): BeanTimerChannelId | null {
  if (productOrChannel && isValidBeanProductKey(productOrChannel)) {
    const ch = PRODUCT_TO_CHANNEL[productOrChannel]
    return channels[ch] ? null : ch
  }
  if (productOrChannel && isValidBeanChannelId(productOrChannel)) {
    return channels[productOrChannel] ? null : productOrChannel
  }
  for (const ch of BEAN_TIMER_CHANNELS) {
    if (!channels[ch]) return ch
  }
  return null
}

export function getAlarmingChannelsOrdered(
  channels: BeanChannelsStateMap,
  nowMs: number = Date.now()
): BeanChannelLiveSnapshot[] {
  const alarming: BeanChannelLiveSnapshot[] = []
  for (const ch of BEAN_TIMER_CHANNELS) {
    const snap = evaluateChannelLiveSnapshot(ch, channels[ch], nowMs)
    if (snap.state === 'ALARMING') {
      alarming.push(snap)
    }
  }
  alarming.sort((a, b) => {
    const endA = a.session?.expectedEndAtMs ?? 0
    const endB = b.session?.expectedEndAtMs ?? 0
    if (endA !== endB) return endA - endB
    return BEAN_TIMER_CHANNELS.indexOf(a.channelId) - BEAN_TIMER_CHANNELS.indexOf(b.channelId)
  })
  return alarming
}

export function dbLogRowToActiveSession(
  row: any,
  nowMs: number = Date.now()
): ActiveBeanChannelSession | null {
  if (!row || !isValidBeanProductKey(row.product_key)) {
    return null
  }
  const productKey: BeanProductKey = row.product_key
  // Derivar siempre el canal canónico desde `product_key` para mantener consistencia 1:1 tras el intercambio físico T1/T2
  const channelId: BeanTimerChannelId = PRODUCT_TO_CHANNEL[productKey]

  if (row.status !== 'RUNNING' && row.status !== 'ALARMING') {
    return null
  }
  const startedAtMs = new Date(row.started_at).getTime()
  const expectedEndAtMs = new Date(row.expected_end_at).getTime()
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(expectedEndAtMs)) {
    return null
  }
  if (nowMs - startedAtMs > MAX_ACTIVE_BEAN_TIMER_AGE_MS) {
    return null
  }
  const alarmTriggeredAtMs = row.alarm_triggered_at
    ? new Date(row.alarm_triggered_at).getTime()
    : null

  return {
    logId: String(row.id),
    channelId,
    productKey,
    targetSeconds: Math.max(1, Number(row.target_seconds) || DEFAULT_BEAN_TIMER_PRESETS[productKey]),
    startedAtMs,
    expectedEndAtMs,
    alarmTriggeredAtMs: Number.isFinite(alarmTriggeredAtMs) ? alarmTriggeredAtMs : null,
    businessDate: String(row.business_date || resolveBeanBusinessContext(startedAtMs).businessDate),
    shiftPeriod: row.shift_period === 'PM' ? 'PM' : 'AM',
    startedBy: row.started_by || null,
  }
}

export function getBeanTimerKorePhrase(
  productKey: BeanProductKey,
  lang: 'es' | 'en' = 'es'
): string {
  const safeLang: 'es' | 'en' = lang === 'en' ? 'en' : 'es'

  if (safeLang === 'en') {
    if (productKey === 'FRIJOLES_MOLIDOS') return 'Turn off Frijoles Molidos.'
    if (productKey === 'FRIJOLES_OLLA') return 'Turn off Frijoles de la Olla.'
    return 'Turn off Champurrado.'
  }

  if (productKey === 'FRIJOLES_MOLIDOS') return 'Apagar Frijoles Molidos.'
  if (productKey === 'FRIJOLES_OLLA') return 'Apagar Frijoles de la Olla.'
  return 'Apagar Champurrado.'
}

/**
 * Devuelve la ruta estática local pre-generada si existe (`olla-es.wav` / `olla-en.wav`);
 * para los demás productos devuelve `null` para usar directamente `/api/order-ready/announcement-tts?voice=Kore`
 * (que cachea permanentemente en Supabase Storage sin provocar 404).
 */
export function getBeanTimerStaticKoreWavUrl(
  productKey: BeanProductKey,
  lang: 'es' | 'en' = 'es'
): string | null {
  const safeLang: 'es' | 'en' = lang === 'en' ? 'en' : 'es'
  if (productKey === 'FRIJOLES_OLLA') {
    return `/audio/bean-timer/olla-${safeLang}.wav?v=${BEAN_TIMER_STATIC_WAV_VERSION}`
  }
  return null
}
