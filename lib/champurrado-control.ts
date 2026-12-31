/**
 * @module lib/champurrado-control
 * @description Motor físico-matemático puro e isomórfico (cliente y servidor) de Control Predictivo v2:
 *   Cola FIFO de Vida Útil Máxima de `6 Horas` (`360 min`), Elasticidad Climática Empírica Real (90 días LA),
 *   Rush Intradía Bayesiano (`r = +0.402` sin bloqueo de `$500`), Tope Anti-Caducidad de `6 Horas`,
 *   Arranque Matutino (`>= 1 Bolsa`) y Freno Anti-Merma Nocturno para las 15 sucursales de Tacos Gavilan
 *   (`/inventory/preparador/bodega` y `/inventory/preparador`).
 *
 * @businessRules
 * - **Receta Física Oficial en Cocina (`Proporción 1:1`, CERO Medias Bolsas)**:
 *   Las bolsas de La Bodega vienen selladas de `1 Galón` (`SKU 037W, 128 fl oz`): **JAMÁS se preparan medios**.
 *   Las únicas preparaciones válidas son **`1`, `2` o `3` Bolsas enteras** (`+ 1, 2 o 3 Galones de Agua`),
 *   rindiendo una **banda aproximada real de `20 a 22 vasos` de `16 oz`** (incluyendo consumo de empleados).
 * - **Vida Útil Máxima de `6 Horas` (`360 min`) y Continuidad `0 Minutos` sin Producto**:
 *   Cada preparación dura máximo `6 horas`. Cuando faltan `<= 30 min` para cumplir `6 horas` (`5h 30m..5h 59m`,
 *   `freshnessState = 'EXPIRING_SOON'`), dispara alerta anticipada para hervir tanda fresca y tener relevo listo
 *   exactamente a las `6h 00m`. Si cumple `6 horas` con líquido restante (`freshnessState = 'EXPIRED_6H'`),
 *   dispara alerta urgente `URGENT_RED` para tirar la olla vieja (`DISCARD_EXPIRED_POT`) y hacer nueva.
 * - **Tope Anti-Caducidad de `6 Horas`**:
 *   Jamás recomienda `3 Bolsas` si la demanda proyectada en las próximas `6 horas` (acotada al cierre) es `< 2.65 Bolsas`;
 *   jamás recomienda `2 Bolsas` si la demanda de `6 horas` es `< 1.65 Bolsas`.
 * - **Elasticidad Climática Empírica (90 Días Reales Open-Meteo LA)**:
 *   `>= 78°F -> 0.72`, `67..77°F -> 0.85`, `58..66°F -> 1.00`, `50..57°F -> 1.24`, `< 50°F -> 1.38`;
 *   lluvia ligera `+0.17`, lluvia moderada/tormenta (`WMO 63/65/81/82/95` o `Heavy Rain`) `+0.48`, tope `1.65`.
 *   Cuando `weatherBoost >= 1.10`, el factor general de tienda se ancla en `>= 1.0` para que una baja de comedor
 *   bajo lluvia jamás cancele el incremento real de Champurrado.
 * - **Rush Intradía Real de Champurrado (Ley Bayesiana `r = +0.402`, Cero Freno `$500`)**:
 *   Compara las ventas reales de hoy en los bloques recientes (`60–90 min` de `todayActualBuckets`) contra la curva
 *   esperada y aplica `rushFactor = clamp(1.0 + 0.38 * (ratio - 1.0), 0.78, 1.55)` (`isRushBoosted` si `>= 1.14`).
 *
 * @dataFlow
 * - `meat_consumption_history` (`get_meat_history_avg` + `todayActualBuckets`) + `get_seasonal_avg_gallons`
 *   + `public.champurrado_live_state` (cola FIFO 6h) + `BeanCookingTimerTFS4` (`T3`) + `stores.weekly_hours`
 *   -> `evaluateChampurradoVisualDirective()` -> Directiva visual cero-decimales + disparador de voz `Kore`.
 *
 * @notes
 * - Cero dependencias de servidor o Node.js (`fs`, `crypto`, `supabaseAdmin`) para ejecución segura en componentes
 *   `'use client'`, rutas API y simulaciones deterministas con `tsx`.
 * - Blindado contra `NaN`, `Infinity`, divisiones por cero (`0/0`) y cruces de medianoche / `06:00 AM PT`.
 * - FIX 2026-12-21 (Control Anti-Merma Nocturno):
 *   1) Ponderación incondicional por frecuencia (`samples / historyDayCount`) eliminando inflación +60%..+129% en bloques nocturnos con ceros omitidos.
 *   2) Compensación térmica nocturna (`+8°F` desde las 8:00 PM PT) + anti-doble-conteo invierno seco + tope efectivo en cierre (`<= 1.35x`, `1.55x` lluvia).
 *   3) `computeMaxBy6hNet` y `chooseNormalBatchBags` restan siempre el inventario útil en olla (`currentBags`) y ajustan `maxFit` (`+0.15`).
 *   4) Freno duro nocturno calibrado a `75 min` (`>= leadTime + 35`), déficit mínimo neto `0.55 Bolsa` (~11 vasos) y `LOW` acotado (`<= 0.65` cierre / `<= 0.75` regular).
 *   5) Prioridades B1/B2 (`EXPIRED_6H` / `EXPIRING_SOON`) respetan cierre anti-merma (tirar olla vencida sin pedir hervir nueva si aplica freno).
 *   6) Cero desgaste pasivo fantasma cuando el webhook POS está vivo o en cierre, y `computeChampurradoIntradayRushFactor` incluye bloques recientes en `0`.
 * - FIX 2026-12-29 (Auditoría Slauson / Festivos P0+P1):
 *   1) P0.1b: `safeStoreGrowth = Math.max(1.0, rawGrowth)` evita caídas post-festivas de tacos (ej. 12/26 `0.832`) y elimina el salto `+125%` de `58°F -> 57°F`.
 *   2) P0.2: `chooseClosingBatchBags` autoriza hasta `2 Bolsas` en `isClosingWindow` solo cuando hay rush real (`isRushBoosted && demand90m >= 1.15`) y déficit/demanda `>= 1.65B`.
 *   3) P0.3b: `isMorningFirstPotPending` permanece activo en `AUTO_INIT` sin producción ni ventas durante `minutesSinceOpen ∈ [0, 60]` (sin silenciar `MORNING_OPEN` en `01/01 11:00 AM`), respetando calibraciones humanas reales.
 *   4) P0.4: Rampa lineal nocturna `19:00–21:00 PT` (`0°F -> +8°F`) + interpolación térmica suave en `computeChampurradoWeatherBoost`, eliminando el escalón `-19.4%/-32.9%` de las `8:00 PM PT`.
 *   5) P1.6/P1.7/P1.8b: soporte opcional `baselinePresetSec`, `lastSyncedSlotIdx`/`openShiftMin` (nunca asume bloques atrasados del cron como `0`), y validación post-descarte de `hasUrgentBulkShortfall` en `EXPIRED_6H`.
 *   6) Eficiencia diurna (menos viajes a estufa, `>4h` antes del cierre): en `chooseNormalBatchBags`, si `!isClosingWindow && !isNearClosingApproach && sumBaseHistBags > 0`, eleva `desired` a `3` cuando `netDemand6h >= 3.00` o a `2` cuando `netDemand6h >= 2.00`, siempre acotado por `maxFit` (olla física) y `maxBy6hNet` (`6h` FIFO).
 *   7) FIX `96 oz` Bulk Alert (`isPrepAmber`): un pedido grande `96 oz` / `192 oz` ya descontado por webhook conserva la franja visual con botón `OK`, pero NO fuerza `PREP_AMBER` ni alarma sonora mientras la olla siga sobrada (solo dispara alarma cuando `hasUrgentBulkShortfall`, nivel `LOW`/`EMPTY` o `runway` corto).
 * - [2026-12-30] Soporte `2 OLLAS` Drive-Thru (`potCapacityBags = 6.0`): `computeTwoPotVisualSplit()` reparte
 *   honestamente `pot1Bags`/`pot2Bags` (`0..3B` cada olla) con reloj FIFO independiente por olla y `boilingTargetPot: 1 | 2`.
 */

import {
  evaluateStoreSleepWakeStatus,
  normalizeHhMmTime,
  parseHhMmToMinutes,
  type SpecialHourOverrideRow,
} from '@/lib/store-hours-schedule'

// ============================================================================
// 1. CONSTANTES FÍSICAS Y OPERATIVAS CANÓNICAS
// ============================================================================

/** Banda física real medida en sucursal por 1 Bolsa Mix (037W) + 1 Galón de Agua (incluyendo margen de empleados). */
export const CHAMPURRADO_APPROX_CUPS_RANGE = { min: 20, max: 22 } as const

/** Descuento conservador por vaso cobrado de 16 oz (~20 vasos cobrados/bolsa) para no quedarse cortos por consumo interno. */
export const BAGS_PER_16OZ_CUP_CONSERVATIVE = 0.05

/** Descuento por Caja To-Go 96 oz / Olla Champurrado (38.40 oz Mix / 128 oz = 0.30 Bolsa). */
export const BAGS_PER_96OZ_BOX = 0.30

/** Descuento por Paquete Doble 192 oz (2x Ollas / 2-Pack 192 oz = 76.80 oz Mix / 128 oz = 0.60 Bolsa). */
export const BAGS_PER_192OZ_2PACK = 0.60

/** Unidad canónica en `meat_consumption_history.raw_lbs` por cada 1.00 Bolsa de Champurrado Mix (20 × 0.40 = 8.0). */
export const RAW_LBS_PER_BAG = 8.0

/** Capacidad máxima estándar por preparación en olla comercial (3 Bolsas Mix + 3 Galones de Agua). */
export const DEFAULT_POT_CAPACITY_BAGS = 3.0

/** Base inicial matutina al abrir cada sucursal: inicia en `0.0` (olla vacía hasta terminar la primera cocción o calibrar). */
export const DEFAULT_OPENING_BASE_BAGS = 0.0

/** Tiempo total real de reabasto (`~6m` preparación + `15m` hervor `T3` + `4m` traslado a línea + `5m` margen = `30 min`). */
export const CHAMPURRADO_LEAD_TIME_MIN = 30

/** Vida útil máxima sanitaria y de calidad por preparación de Champurrado (6 horas = 360 minutos). */
export const CHAMPURRADO_MAX_SHELF_LIFE_MIN = 360

/** Ventana previa al vencimiento de 6h (`5h 30m` -> restan `<= 30 min`) para hervir relevo con 0 min de desabasto. */
export const CHAMPURRADO_EXPIRING_SOON_THRESHOLD_MIN = 30

/** Topes empíricos de demanda proyectada en 6 horas para autorizar recomendar 2 o 3 Bolsas sin merma por caducidad. */
export const CHAMPURRADO_MIN_6H_DEMAND_FOR_2_BAGS = 1.65
export const CHAMPURRADO_MIN_6H_DEMAND_FOR_3_BAGS = 2.65

/** Opciones enteras exclusivas de preparación física en cocina (`1:1` Bolsas selladas de 1 Gal + Galones de Agua; jamás medios). */
export const CHAMPURRADO_BAG_OPTIONS = [1, 2, 3] as const

/** Ventana de aviso preventivo Ámbar antes de alcanzar el punto exacto de reorden (minutos). */
export const CHAMPURRADO_PRE_ALERT_WINDOW_MIN = 15

/** Ventana nocturna antes del cierre de la sucursal donde activa el controlador Anti-Merma (180 min = 3 horas). */
export const CHAMPURRADO_CLOSING_WINDOW_MIN = 180

/** Freno final antes del cierre donde abrir 1 bolsa entera sellada de 1 galón se desperdiciaría (75 min). */
export const CHAMPURRADO_HARD_CLOSE_BRAKE_MIN = 75

/** Déficit neto mínimo hacia el cierre para justificar abrir 1 última bolsa entera en la ventana nocturna (0.55 Bolsa ≈ 11 vasos). */
export const CHAMPURRADO_CLOSING_MIN_DEFICIT_BAGS = 0.55

/** Rampa térmica nocturna suave en California (19:00 PT = 0°F -> 21:00 PT = +8°F) para evitar escalones bruscos cada noche. */
const CHAMPURRADO_NIGHT_RAMP_START_SHIFT_MIN = 19 * 60
const CHAMPURRADO_NIGHT_RAMP_END_SHIFT_MIN = 21 * 60
const CHAMPURRADO_NIGHT_TEMP_OFFSET_F = 8

/** Talón mínimo no servible con cucharón en el fondo de la olla (~2 vasos = 0.10 Bolsa). */
const POT_UNUSABLE_HEEL_BAGS = 0.10

/** GUIDs oficiales de productos de Champurrado en Toast POS verificados en producción. */
export const TOAST_CHAMPURRADO_SKU_GUIDS = {
  CUP_16OZ: new Set(['8a0a076c-0efd-4954-8b38-1465e260e63d']),
  BOX_96OZ: new Set([
    '80783f40-711c-4f9c-be2f-bc03fb4d1b84', // Olla Champurrado (In-Store)
    '2940b485-65c8-4918-908b-9d55763dfc55', // Champurrado To-Go Box (96oz) 3PD
    '229246cd-8a4d-44d6-bfd2-7147f0a87e6c', // Champurrado To-Go Box (96oz) Online
  ]),
  PACK_192OZ: new Set([
    'ccaed53c-52cd-4db8-b78e-44fcb193f746', // 2x Ollas Champurrado (192oz · 40 Min Prep)
    '54c5c877-51a8-4a86-b01c-236c2df0901f', // Champurrado To-Go Box 2-Pack (192oz · 40 Min Prep)
  ]),
} as const

// ============================================================================
// 2. TIPOS EXPORTADOS DEL MOTOR Y ESTADO EN BASE DE DATOS
// ============================================================================

export type ChampurradoBagBatchOption = (typeof CHAMPURRADO_BAG_OPTIONS)[number]
export type ChampurradoRecommendedBags = 0 | ChampurradoBagBatchOption

export type ChampurradoPotLevel =
  | 'FULL'
  | 'THREE_QUARTERS'
  | 'HALF'
  | 'LOW'
  | 'ALMOST_EMPTY'
  | 'EMPTY'

/** Los 5 botones físicos inferiores de calibración rápida con guante (`LLENA | ¾ OLLA | MEDIA OLLA | POCA | ¡SE ACABÓ!`). */
export type ChampurradoCalibratableLevel =
  | 'FULL'
  | 'THREE_QUARTERS'
  | 'HALF'
  | 'LOW'
  | 'EMPTY'

export type ChampurradoVisualMode =
  | 'SAFE_GREEN'
  | 'PREP_AMBER'
  | 'URGENT_RED'
  | 'BOILING_BLUE'
  | 'CLOSING_LAST_BAG'

export type ChampurradoFreshnessState =
  | 'FRESH'
  | 'EXPIRING_SOON'
  | 'EXPIRED_6H'
  | 'EMPTY_NO_BATCH'

export type ChampurradoAlertReason =
  | 'NONE'
  | 'MORNING_OPEN'
  | 'LOW_LEVEL'
  | 'RUSH_OR_COLD'
  | 'BULK_ORDER'
  | 'EXPIRING_6H'
  | 'EXPIRED_6H'
  | 'CLOSING_LAST'

export type ChampurradoSelectionKind = 'NONE' | 'CUP_16OZ' | 'BOX_96OZ' | 'PACK_192OZ'

/** Representación escalar de una fila de `public.champurrado_live_state` (incluyendo cola FIFO de 2 lotes de 6h). */
export interface ChampurradoLiveStateRow {
  store_id?: number | string
  business_date?: string
  pot_capacity_bags?: number | string | null
  current_bags?: number | string | null
  calibrated_at?: string | null
  calibrated_by?: string | null
  cooking_bags?: number | string | null
  cooking_started_at?: string | null
  cooking_ends_at?: string | null
  last_completed_cooking_at?: string | null
  produced_bags_today?: number | string | null
  sold_bags_today?: number | string | null
  last_bulk_alert_at?: string | null
  last_bulk_boxes?: number | string | null
  last_bulk_order_label?: string | null
  last_bulk_acknowledged_at?: string | null
  last_deducted_order_guids?: string[] | null
  active_batch_prepared_at?: string | null
  active_batch_expires_at?: string | null
  active_batch_remaining_bags?: number | string | null
  queued_batch_prepared_at?: string | null
  queued_batch_expires_at?: string | null
  queued_batch_bags?: number | string | null
  discarded_expired_bags_today?: number | string | null
  updated_at?: string | null
}

export interface ChampurradoHistoryBucketInput {
  interval_start: string
  meat_type?: string | null
  avg_lbs?: number | string | null
  raw_lbs?: number | string | null
  /** Cantidad de días con ventas en los últimos 90d (`get_meat_history_avg.samples`) para des-inflar bloques lentos nocturnos. */
  samples?: number | string | null
}

export interface ChampurradoT3SnapshotInput {
  state: 'IDLE' | 'RUNNING' | 'ALARMING'
  remainingSeconds?: number | null
  overtimeSeconds?: number | null
  targetSeconds?: number | null
  cookingBags?: number | null
}

export interface ChampurradoStoreScheduleInput {
  storeId?: number | string
  weeklyHours?: unknown
  openingTime?: string | null
  closingTime?: string | null
  specialHours?: SpecialHourOverrideRow[]
  /** Override opcional si la pantalla ya evaluó `evaluateStoreSleepWakeStatus` en el mismo ciclo. */
  todayOpen?: string | null
  todayClose?: string | null
  isOpenNow?: boolean | null
}

export interface EvaluateChampurradoDirectiveParams {
  liveState?: ChampurradoLiveStateRow | null
  historyBuckets?: ChampurradoHistoryBucketInput[] | null
  /** Bloques reales vendidos HOY (`meat_consumption_history` del día activo) para detectar Rush Intradía desde las 6:00 AM. */
  todayActualBuckets?: ChampurradoHistoryBucketInput[] | null
  /** Total de días reales de este día de la semana en los últimos 3 meses (ej. max `samples` de Bodega = 12–13) para ponderar bloques nocturnos con ceros omitidos. */
  historyDayCount?: number | null
  /** Factor compuesto de `/api/preparador/intelligence` (`growth_factor`, default `1.0`). */
  growthFactor?: number | null
  /** Pronóstico estacional de 5 años por semana ISO en Bolsas (`get_seasonal_avg_gallons`). */
  seasonalDailyBags?: number | null
  /** Temperatura ambiente (°F) para elasticidad térmica empírica de Champurrado. */
  tempF?: number | null
  /** Código WMO Open-Meteo, booleano de lluvia o condición climática (`'Rain'`, `'Heavy Rain'`, etc.). */
  weatherCodeOrRain?: boolean | number | string | null
  /** Estado vivo segundo a segundo del canal `T3` (`BeanCookingTimerTFS4`). */
  t3TimerSnapshot?: ChampurradoT3SnapshotInput | null
  /** Segundos configurados para `T3 CHAMPURRADO` en la sucursal (default `900` = `15:00`). */
  timerPresetSec?: number | null
  /** Opcional (P1.6): segundos base fijos (ej. preset de 1 Bolsa) para calcular `leadTimeMin` sin oscilar al cambiar `1/2/3` manualmente. */
  baselinePresetSec?: number | null
  /** Opcional (P1.7): índice `0..47` del último bloque de 30 min confirmado como sincronizado por el cron. */
  lastSyncedSlotIdx?: number | null
  /** Capacidad máxima de la olla en Bolsas (default `liveState.pot_capacity_bags` o `3.0`). */
  potCapacityBags?: number | null
  /** Horario semanal y festivos de la sucursal para reglas de Apertura y Cierre Anti-Merma. */
  storeSchedule?: ChampurradoStoreScheduleInput | null
  /** Reloj de evaluación (default `Date.now()`, inyectable en pruebas deterministas). */
  now?: Date | number
}

/**
 * Directiva 100% libre de decimales textuales lista para renderizar el SVG de la Gran Olla,
 * el estado de frescura de 6 horas, las Bolsas enteras de Mix (`1, 2 o 3`) + Galones de Agua (`1:1`),
 * los 5 botones táctiles con guante y las alertas activas con voz `Kore`.
 */
export interface ChampurradoVisualDirective {
  potLevel: ChampurradoPotLevel
  /** Cuál de los 5 botones físicos inferiores (`LLENA | ¾ OLLA | MEDIA OLLA | POCA | ¡SE ACABÓ!`) resaltar como activo. */
  activeCalibrationButton: ChampurradoCalibratableLevel
  /** Entero `0..100` EXCLUSIVO para la altura CSS/SVG del líquido dentro del dibujo de la olla (nunca mostrar como texto `%`). */
  potFillPercentVisual: number
  /** Estado de frescura sanitaria sobre el ciclo máximo de `6 horas` (`360 min`). */
  freshnessState: ChampurradoFreshnessState
  /** Minutos enteros restantes (`0..360`) antes de que la tanda activa cumpla `6 horas`. */
  freshnessRemainingMin: number
  isBoiling: boolean
  boilingBags: ChampurradoBagBatchOption
  remainingSec: number
  visualMode: ChampurradoVisualMode
  recommendedBags: ChampurradoRecommendedBags
  /** Opciones bloqueadas en el selector `[ 1 | 2 | 3 ]` (ej. `[2, 3]` en ventana de cierre anti-merma). */
  lockedBagOptions: ChampurradoBagBatchOption[]
  /** Entero `0, 1, 2...` de cajas grandes (`96 oz` eq.) sin confirmar para mostrar `📦 Pedido grande (X Cajas)`. */
  unackedBulkBoxes: number
  /** Etiqueta opcional de la orden con pedido grande (ej. `'#142'`). */
  unackedBulkOrderLabel: string | null
  /** `true` cuando corresponde a la primera tanda matutina de apertura (`☀️ APERTURA · PRIMERA OLLA`). */
  isMorningOpeningBatch: boolean
  /** `true` cuando el clima frío (`< 58°F`) o la lluvia activa incrementa la preparación (`❄️ CLIMA FRÍO · SUBE PREPARACIÓN`). */
  isColdWeatherBoosted: boolean
  /** `true` cuando el rush real de tickets de Champurrado hoy supera el histórico (`⚡ RUSH ACTIVO · SUBE PREPARACIÓN`). */
  isRushBoosted: boolean
  /** Motivo canónico de la alerta actual para elegir frase de voz `Kore` y badge de pestaña. */
  alertReason: ChampurradoAlertReason
  /** `true` siempre que el cocinero deba actuar ahora (preparar tanda o tirar olla de 6h) mientras `#3` NO esté hirviendo. */
  shouldTriggerAlert: boolean
  /** `true` durante las últimas 3 horas previas al cierre efectivo de la sucursal. */
  isClosingWindow: boolean
  /** `true` cuando ya alcanza hasta cerrar o en los últimos `<= 55 min` antes de cerrar (`NO PREPARAR MÁS`). */
  isHardCloseBrake: boolean
  /** Capacidad total configurada en bolsas (`3` = 1 Olla estándar, `6` = 2 Ollas Drive-Thru). */
  potCapacityBags?: number
  /** `true` cuando la tienda opera en modo `2 OLLAS` (`potCapacityBags >= 5.5`). */
  isTwoPots?: boolean
  /** Bolsas estimadas en Olla 1 (serving / lote más antiguo, `0..3B`). */
  pot1Bags?: number
  /** Bolsas estimadas en Olla 2 (reserva / lote más reciente, `0..3B`). */
  pot2Bags?: number
  pot1Level?: ChampurradoPotLevel
  pot2Level?: ChampurradoPotLevel
  pot1PctVisual?: number
  pot2PctVisual?: number
  pot1FreshnessState?: ChampurradoFreshnessState
  pot1FreshnessRemainingMin?: number
  pot2FreshnessState?: ChampurradoFreshnessState
  pot2FreshnessRemainingMin?: number
  /** Olla destino de la estufa al hervir (`1` si Olla 1 está vacía/baja, `2` al rellenar Olla 2). */
  boilingTargetPot?: 1 | 2
}

export interface TwoPotVisualSplit {
  potCapacityBags: number
  isTwoPots: boolean
  pot1Bags: number
  pot2Bags: number
  pot1Level: ChampurradoPotLevel
  pot2Level: ChampurradoPotLevel
  pot1PctVisual: number
  pot2PctVisual: number
  pot1FreshnessState: ChampurradoFreshnessState
  pot1FreshnessRemainingMin: number
  pot2FreshnessState: ChampurradoFreshnessState
  pot2FreshnessRemainingMin: number
  boilingTargetPot: 1 | 2
}

export interface ToastChampurradoSelectionInput {
  name?: string | null
  guid?: string | null
  quantity?: number | null
  isModifier?: boolean | null
  voided?: boolean | null
  deleted?: boolean | null
}

export interface ToastChampurradoClassification {
  kind: ChampurradoSelectionKind
  quantity: number
  /** Bolsas de Champurrado Mix a descontar (`0`, `0.05 * qty`, `0.30 * qty`, `0.60 * qty`, etc.). */
  bags: number
  /** Equivalente entero en Cajas/Ollas de `96 oz` (`0` para vasos, `1 * qty` para `96 oz`, `2 * qty` para `192 oz`). */
  bulkBoxes96OzEq: number
  /** Vasos individuales de `16 oz` (`1 * qty` solo en vasos individuales; `0` en cajas). */
  cups16Oz: number
}

export interface OrderChampurradoConsumptionSummary {
  hasChampurrado: boolean
  totalBags: number
  cups16Oz: number
  bulkBoxes96OzEq: number
  isBulkOrder: boolean
}

// ============================================================================
// 3. FUNCIONES PURAS DE CONVERSIÓN, CLIMA EMPÍRICO Y DETECCIÓN TOAST
// ============================================================================

function normalizeCleanText(raw: string | null | undefined): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

function clampNum(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min
  return Math.min(max, Math.max(min, val))
}

/** Normaliza cualquier cantidad de tanda a bolsas enteras válidas (`1`, `2` o `3`; jamás medios). */
export function snapToValidBagOption(rawBags: number | string | null | undefined): ChampurradoBagBatchOption {
  const n = Number(rawBags)
  if (!Number.isFinite(n) || n <= 1.5) return 1
  if (n <= 2.5) return 2
  return 3
}

export function calibrationLevelToFraction(level: ChampurradoCalibratableLevel | string): number {
  const norm = String(level || '').trim().toUpperCase()
  if (norm === 'FULL') return 1.0
  if (norm === 'THREE_QUARTERS') return 0.75
  if (norm === 'HALF') return 0.5
  if (norm === 'LOW') return 0.25
  if (norm === 'EMPTY') return 0.0
  return 0.5
}

/**
 * Convierte `raw_lbs` / `avg_lbs` de `meat_consumption_history` a **Bolsas de Champurrado Mix** (`raw_lbs / 8.0`).
 * Protegido contra `null`, `undefined`, negativos, `NaN` e `Infinity`. Jamás divide entre `20`.
 */
export function bagsFromHistoricalRawLbs(rawLbs: number | string | null | undefined): number {
  const num = Number(rawLbs)
  if (!Number.isFinite(num) || num <= 0) return 0
  return Math.max(0, num / RAW_LBS_PER_BAG)
}

type RainSeverity = 'NONE' | 'LIGHT' | 'HEAVY'

function classifyRainSeverity(weatherCodeOrRain?: boolean | number | string | null): RainSeverity {
  if (weatherCodeOrRain === null || weatherCodeOrRain === undefined) return 'NONE'
  if (typeof weatherCodeOrRain === 'boolean') return weatherCodeOrRain ? 'LIGHT' : 'NONE'
  if (typeof weatherCodeOrRain === 'number') {
    if (!Number.isFinite(weatherCodeOrRain)) return 'NONE'
    const code = Math.round(weatherCodeOrRain)
    // Lluvia moderada/intensa, lluvia helada, chubascos fuertes o tormenta eléctrica (WMO 63/65/66/67/73/75/81/82/86/95-99)
    if (
      code === 63 ||
      code === 65 ||
      code === 66 ||
      code === 67 ||
      code === 73 ||
      code === 75 ||
      code === 81 ||
      code === 82 ||
      code === 86 ||
      (code >= 95 && code <= 99)
    ) {
      return 'HEAVY'
    }
    if (
      (code >= 51 && code <= 67) ||
      (code >= 71 && code <= 77) ||
      (code >= 80 && code <= 86)
    ) {
      return 'LIGHT'
    }
    return 'NONE'
  }
  if (typeof weatherCodeOrRain === 'string') {
    const norm = normalizeCleanText(weatherCodeOrRain)
    if (!norm) return 'NONE'
    if (
      /\b(heavy\s*rain|moderate\s*rain|violent|thunder|thunderstorm|storm|tormenta|lluvia\s*fuerte|lluvia\s*intensa|aguacero|downpour|freezing\s*rain)\b/.test(
        norm
      )
    ) {
      return 'HEAVY'
    }
    if (
      /\b(rain|drizzle|shower|showers|snow|sleet|freezing|lluvia|llovizna|nieve)\b/.test(norm)
    ) {
      return 'LIGHT'
    }
  }
  return 'NONE'
}

/**
 * Elasticidad climática empírica calibrada sobre 90 días reales en Los Ángeles (`#74` Open-Meteo LA):
 * - `< 50°F` -> `1.38`
 * - `50..57°F` (`< 58°F`) -> `1.24`
 * - `58..66°F` (`< 67°F`) -> `1.00`
 * - `67..77°F` (`< 78°F`) -> `0.85`
 * - `>= 78°F` -> `0.72`
 * - Lluvia ligera -> `+0.17` | Lluvia moderada/fuerte/tormenta (`WMO 63/65/81/82/95` o `Heavy Rain`) -> `+0.48`
 * - Acotado a `[0.70, 1.65]`.
 */
export function computeChampurradoWeatherBoost(
  tempF?: number | null,
  weatherCodeOrRain?: boolean | number | string | null
): number {
  let base = 1.0
  if (typeof tempF === 'number' && Number.isFinite(tempF)) {
    // Interpolación lineal continua entre mesetas empíricas de 90 días LA (sin saltos bruscos de 1°F)
    if (tempF <= 48) {
      base = 1.38
    } else if (tempF < 52) {
      base = 1.38 + ((tempF - 48) / 4) * (1.24 - 1.38)
    } else if (tempF <= 56) {
      base = 1.24
    } else if (tempF < 60) {
      base = 1.24 + ((tempF - 56) / 4) * (1.00 - 1.24)
    } else if (tempF <= 65) {
      base = 1.00
    } else if (tempF < 69) {
      base = 1.00 + ((tempF - 65) / 4) * (0.85 - 1.00)
    } else if (tempF <= 76) {
      base = 0.85
    } else if (tempF < 80) {
      base = 0.85 + ((tempF - 76) / 4) * (0.72 - 0.85)
    } else {
      base = 0.72
    }
  }

  const severity = classifyRainSeverity(weatherCodeOrRain)
  const rainAdd = severity === 'HEAVY' ? 0.48 : severity === 'LIGHT' ? 0.17 : 0
  const combined = clampNum(base + rainAdd, 0.70, 1.65)
  return Math.round(combined * 100) / 100
}

/**
 * Clasifica con precisión un platillo o selección de Toast POS para descontar Bolsas de Champurrado
 * y detectar Cajas/Ollas grandes (`96 oz` y `192 oz`), excluyendo falsos positivos como `"Cafe de olla"`.
 */
export function classifyToastChampurradoSelection(
  input: ToastChampurradoSelectionInput | null | undefined
): ToastChampurradoClassification {
  const empty: ToastChampurradoClassification = {
    kind: 'NONE',
    quantity: 0,
    bags: 0,
    bulkBoxes96OzEq: 0,
    cups16Oz: 0,
  }
  if (!input || input.voided === true || input.deleted === true) {
    return empty
  }

  const rawQty = input.quantity === undefined || input.quantity === null ? 1 : Number(input.quantity)
  if (!Number.isFinite(rawQty) || rawQty <= 0) {
    return empty
  }
  const qty = rawQty

  const cleanGuid = String(input.guid || '')
    .trim()
    .toLowerCase()
  const normName = normalizeCleanText(input.name)

  if (normName && /^(no|sin|without)\s+champurrado\b/.test(normName)) {
    return empty
  }

  if (cleanGuid) {
    if (TOAST_CHAMPURRADO_SKU_GUIDS.PACK_192OZ.has(cleanGuid)) {
      return {
        kind: 'PACK_192OZ',
        quantity: qty,
        bags: Math.round(BAGS_PER_192OZ_2PACK * qty * 1000) / 1000,
        bulkBoxes96OzEq: Math.round(2 * qty),
        cups16Oz: 0,
      }
    }
    if (TOAST_CHAMPURRADO_SKU_GUIDS.BOX_96OZ.has(cleanGuid)) {
      return {
        kind: 'BOX_96OZ',
        quantity: qty,
        bags: Math.round(BAGS_PER_96OZ_BOX * qty * 1000) / 1000,
        bulkBoxes96OzEq: Math.round(1 * qty),
        cups16Oz: 0,
      }
    }
    if (TOAST_CHAMPURRADO_SKU_GUIDS.CUP_16OZ.has(cleanGuid)) {
      return {
        kind: 'CUP_16OZ',
        quantity: qty,
        bags: Math.round(BAGS_PER_16OZ_CUP_CONSERVATIVE * qty * 1000) / 1000,
        bulkBoxes96OzEq: 0,
        cups16Oz: Math.round(1 * qty),
      }
    }
  }

  if (!normName || !/\bchampurrado\b/.test(normName)) {
    return empty
  }
  if (/\b(salsa|gift\s*card|descuento|discount)\b/.test(normName)) {
    return empty
  }

  if (/\b288\s*oz\b|\b3[\s-]*pack\b|^3x?\s*ollas?\b|\b3\s+ollas?\b/.test(normName)) {
    return {
      kind: 'PACK_192OZ',
      quantity: qty,
      bags: Math.round(BAGS_PER_96OZ_BOX * 3 * qty * 1000) / 1000,
      bulkBoxes96OzEq: Math.round(3 * qty),
      cups16Oz: 0,
    }
  }

  if (/\b192\s*oz\b|\b2[\s-]*pack\b|^2x?\s*ollas?\b|\b2\s+ollas?\b/.test(normName)) {
    return {
      kind: 'PACK_192OZ',
      quantity: qty,
      bags: Math.round(BAGS_PER_192OZ_2PACK * qty * 1000) / 1000,
      bulkBoxes96OzEq: Math.round(2 * qty),
      cups16Oz: 0,
    }
  }

  if (/\b96\s*oz\b|to[\s-]*go\s*box|\bbox\b|\btote\b|\bcaja\b|\bcontenedor\b|\bollas?\b/.test(normName)) {
    return {
      kind: 'BOX_96OZ',
      quantity: qty,
      bags: Math.round(BAGS_PER_96OZ_BOX * qty * 1000) / 1000,
      bulkBoxes96OzEq: Math.round(1 * qty),
      cups16Oz: 0,
    }
  }

  if (input.isModifier === true && /\b(caliente|tapa|lid|cup|vaso|extra|poco|light)\b/.test(normName)) {
    return empty
  }

  return {
    kind: 'CUP_16OZ',
    quantity: qty,
    bags: Math.round(BAGS_PER_16OZ_CUP_CONSERVATIVE * qty * 1000) / 1000,
    bulkBoxes96OzEq: 0,
    cups16Oz: Math.round(1 * qty),
  }
}

/**
 * Resume el consumo total de Champurrado de una orden completa de Toast POS (`order.checks[].selections[]`)
 * o de un arreglo `items_summary` (`[{ name, quantity, modifiers }]`), listo para `POS_SALE_DEDUCT`.
 */
export function summarizeOrderChampurradoConsumption(orderOrItems: any): OrderChampurradoConsumptionSummary {
  const zero: OrderChampurradoConsumptionSummary = {
    hasChampurrado: false,
    totalBags: 0,
    cups16Oz: 0,
    bulkBoxes96OzEq: 0,
    isBulkOrder: false,
  }
  if (!orderOrItems) return zero

  let totalBags = 0
  let cups16Oz = 0
  let bulkBoxes96OzEq = 0

  const accumulate = (res: ToastChampurradoClassification) => {
    if (res.kind === 'NONE' || res.bags <= 0) return
    totalBags += res.bags
    cups16Oz += res.cups16Oz
    bulkBoxes96OzEq += res.bulkBoxes96OzEq
  }

  let itemsList: any[] | null = null
  if (typeof orderOrItems === 'string') {
    try {
      const parsed = JSON.parse(orderOrItems)
      if (Array.isArray(parsed)) itemsList = parsed
    } catch {
      return zero
    }
  } else if (Array.isArray(orderOrItems)) {
    itemsList = orderOrItems
  }

  if (itemsList) {
    for (const item of itemsList) {
      if (!item || item.voided || item.deleted) continue
      const parentRes = classifyToastChampurradoSelection({
        name: item.displayName ?? item.name,
        guid: item.item?.guid ?? item.guid,
        quantity: item.quantity ?? item.qty ?? 1,
        isModifier: false,
      })
      accumulate(parentRes)

      if (parentRes.kind === 'NONE' && Array.isArray(item.modifiers)) {
        const parentQty = Number(item.quantity ?? item.qty ?? 1) || 1
        for (const mod of item.modifiers) {
          if (!mod) continue
          if (typeof mod === 'string') {
            accumulate(
              classifyToastChampurradoSelection({
                name: mod,
                quantity: parentQty,
                isModifier: true,
              })
            )
          } else if (typeof mod === 'object' && !mod.voided && !mod.deleted) {
            accumulate(
              classifyToastChampurradoSelection({
                name: mod.displayName ?? mod.name,
                guid: mod.item?.guid ?? mod.guid,
                quantity: mod.quantity ?? mod.qty ?? 1,
                isModifier: true,
              })
            )
          }
        }
      }
    }
  } else if (typeof orderOrItems === 'object') {
    if (orderOrItems.voided || orderOrItems.deleted) return zero
    const checks = Array.isArray(orderOrItems.checks)
      ? orderOrItems.checks
      : Array.isArray(orderOrItems.selections)
        ? [{ selections: orderOrItems.selections }]
        : []

    for (const chk of checks) {
      if (!chk || chk.voided || chk.deleted) continue
      for (const sel of chk.selections || []) {
        if (!sel || sel.voided || sel.deleted) continue
        const parentRes = classifyToastChampurradoSelection({
          name: sel.displayName ?? sel.name,
          guid: sel.item?.guid ?? sel.guid,
          quantity: sel.quantity ?? sel.qty ?? 1,
          isModifier: false,
        })
        accumulate(parentRes)

        if (parentRes.kind === 'NONE' && Array.isArray(sel.modifiers)) {
          for (const mod of sel.modifiers) {
            if (!mod || mod.voided || mod.deleted) continue
            accumulate(
              classifyToastChampurradoSelection({
                name: mod.displayName ?? mod.name,
                guid: mod.item?.guid ?? mod.guid,
                quantity: mod.quantity ?? mod.qty ?? 1,
                isModifier: true,
              })
            )
          }
        }
      }
    }
  }

  const roundedBags = Math.round(totalBags * 1000) / 1000
  return {
    hasChampurrado: roundedBags > 0,
    totalBags: roundedBags,
    cups16Oz,
    bulkBoxes96OzEq,
    isBulkOrder: bulkBoxes96OzEq >= 1,
  }
}

// ============================================================================
// 4. GEOMETRÍA TEMPORAL CALIFORNIA (`06:00 AM -> 05:59 AM PT`), RUSH Y FIFO 6H
// ============================================================================

interface PacificBusinessClock {
  /** Minutos continuos en el eje del día laboral `[360 .. 1799]` (`06:00 AM = 360`, `12:00 AM = 1440`, `05:59 AM = 1799`). */
  shiftMinutes: number
  /** Minutos civiles del día `[0 .. 1439]`. */
  civilMinutes: number
}

function getPacificBusinessClock(nowDate: Date): PacificBusinessClock {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(nowDate)

  const rawH = Number(parts.find((p) => p.type === 'hour')?.value ?? '12') % 24
  const rawM = Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
  const civilMinutes = rawH * 60 + rawM
  const shiftMinutes = rawH < 6 ? (rawH + 24) * 60 + rawM : civilMinutes
  return { shiftMinutes, civilMinutes }
}

function parseIntervalToSlotIdx(intervalStart: string | null | undefined): number {
  if (!intervalStart) return -1
  const parts = String(intervalStart).split(':')
  if (parts.length < 2) return -1
  const hh = Number(parts[0])
  const mm = Number(parts[1])
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh < 0 || hh > 23) return -1
  const shiftH = hh < 6 ? hh + 24 : hh
  const slotOffset = mm >= 30 ? 1 : 0
  const idx = (shiftH - 6) * 2 + slotOffset
  return idx >= 0 && idx < 48 ? idx : -1
}

function extractBucketLbs(row: ChampurradoHistoryBucketInput): number {
  const candidate = row.raw_lbs !== undefined && row.raw_lbs !== null ? row.raw_lbs : row.avg_lbs
  const num = Number(candidate)
  return Number.isFinite(num) && num > 0 ? num : 0
}

/**
 * Resuelve el denominador real de días (`N_dow`, típicamente 12–13 en 90 días) para corregir el sesgo de ceros omitidos
 * de `get_meat_history_avg` (que solo promedia días con ventas > 0, inflando bloques nocturnos lentos +60% a +129%).
 */
function resolveHistorySampleDenom(
  historyBuckets: ChampurradoHistoryBucketInput[] | null | undefined,
  historyDayCount?: number | null
): number {
  if (!Array.isArray(historyBuckets) || historyBuckets.length === 0) return 0
  let maxBucketSamples = 0
  for (const row of historyBuckets) {
    if (!row || (row.meat_type && String(row.meat_type).toUpperCase() !== 'CHAMPURRADO')) continue
    if (row.raw_lbs !== undefined && row.raw_lbs !== null) continue
    const s = Number(row.samples)
    if (Number.isFinite(s) && s > maxBucketSamples) maxBucketSamples = s
  }
  const explicitDays = Number(historyDayCount)
  if (Number.isFinite(explicitDays) && explicitDays >= 4) {
    return Math.max(explicitDays, maxBucketSamples)
  }
  return maxBucketSamples >= 4 ? maxBucketSamples : 0
}

function extractUnconditionalBucketBags(
  row: ChampurradoHistoryBucketInput,
  sampleDenom: number
): number {
  const baseBags = bagsFromHistoricalRawLbs(extractBucketLbs(row))
  if (baseBags <= 0) return 0
  if (sampleDenom > 0 && (row.raw_lbs === undefined || row.raw_lbs === null)) {
    const s = Number(row.samples)
    if (Number.isFinite(s) && s > 0) {
      return baseBags * clampNum(s / sampleDenom, 0, 1)
    }
  }
  return baseBags
}

function buildScaled48BucketBags(
  historyBuckets: ChampurradoHistoryBucketInput[] | null | undefined,
  effectiveMultiplier: number,
  sampleDenom = 0
): Float64Array {
  const arr = new Float64Array(48)
  if (!Array.isArray(historyBuckets) || historyBuckets.length === 0) {
    return arr
  }

  for (const row of historyBuckets) {
    if (!row || !row.interval_start) continue
    if (row.meat_type && String(row.meat_type).toUpperCase() !== 'CHAMPURRADO') continue
    const idx = parseIntervalToSlotIdx(row.interval_start)
    if (idx >= 0) {
      arr[idx] += extractUnconditionalBucketBags(row, sampleDenom) * effectiveMultiplier
    }
  }
  return arr
}

/**
 * Calcula el factor Bayesiano de Rush Intradía de Champurrado (`r = +0.402` medido sobre 3,760 pares reales `#74`)
 * comparando los bloques recientes sincronizados de HOY (`últimos 60–90 min`, sin bloqueo de `$500`)
 * contra los mismos bloques de la curva esperada — incluyendo bloques cerrados recientes en `0` ventas
 * para que un pico de cena jamás se quede pegado hacia el cierre:
 *   `rushFactor = clamp(1.0 + 0.38 * (ratio - 1.0), 0.78, 1.55)`
 */
export function computeChampurradoIntradayRushFactor(params: {
  todayActualBuckets: ChampurradoHistoryBucketInput[] | null | undefined
  expectedPreRushBuckets48: Float64Array
  nowShiftMin: number
  /** Opcional: índice `0..47` del último bloque confirmado como sincronizado por el cron. */
  lastSyncedSlotIdx?: number | null
  /** Opcional: minuto de apertura en eje laboral (`360..1799`) para no arrastrar bloques cerrados previos a la apertura. */
  openShiftMin?: number | null
}): { rushFactor: number; isRushBoosted: boolean } {
  const { todayActualBuckets, expectedPreRushBuckets48, nowShiftMin } = params
  if (!Array.isArray(todayActualBuckets) || todayActualBuckets.length === 0) {
    return { rushFactor: 1.0, isRushBoosted: false }
  }

  const currentIdx = clampNum(Math.floor((nowShiftMin - 360) / 30), 0, 47)
  const openSlotIdx =
    typeof params.openShiftMin === 'number' && Number.isFinite(params.openShiftMin)
      ? clampNum(Math.floor((params.openShiftMin - 360) / 30), 0, 47)
      : 0
  // Ventana reciente de 90 min: [currentIdx - 3 .. currentIdx] (acotada a la apertura de la sucursal)
  const windowStartIdx = Math.max(openSlotIdx, currentIdx - 3)
  const syncAliveFloorIdx = Math.max(openSlotIdx, currentIdx - 6)

  const actualByIdx = new Float64Array(48)
  let latestSyncedRecentIdx = -1
  let latestAnyRecent3hIdx = -1

  for (const row of todayActualBuckets) {
    if (!row || !row.interval_start) continue
    if (row.meat_type && String(row.meat_type).toUpperCase() !== 'CHAMPURRADO') continue
    const idx = parseIntervalToSlotIdx(row.interval_start)
    if (idx < syncAliveFloorIdx || idx > currentIdx) continue
    const bags = bagsFromHistoricalRawLbs(extractBucketLbs(row))
    if (bags > 0) {
      if (idx > latestAnyRecent3hIdx) latestAnyRecent3hIdx = idx
      if (idx >= windowStartIdx) {
        actualByIdx[idx] += bags
        if (idx > latestSyncedRecentIdx) latestSyncedRecentIdx = idx
      }
    }
  }

  // Si no hubo ninguna venta sincronizada en las últimas 3 horas, no distorsionar la curva
  if (latestAnyRecent3hIdx < 0) {
    return { rushFactor: 1.0, isRushBoosted: false }
  }

  // P1.7: Nunca asumir que el bloque inmediato anterior (`currentIdx - 1`) tiene `0` ventas si el cron
  // (`sync-meat-history`: 30 min normal, 60 min en 01:00–03:59 PT) todavía puede estar atrasado.
  const isLateNightThrottle = nowShiftMin >= 25 * 60 && nowShiftMin < 28 * 60
  const guaranteedLagSlots = isLateNightThrottle ? 3 : 2
  const hasExplicitSyncSlot =
    typeof params.lastSyncedSlotIdx === 'number' && Number.isFinite(params.lastSyncedSlotIdx)
  const guaranteedSyncedIdx = hasExplicitSyncSlot
    ? clampNum(Math.floor(params.lastSyncedSlotIdx as number), 0, currentIdx)
    : Math.max(-1, currentIdx - guaranteedLagSlots)

  let evalEndIdx: number
  if (latestSyncedRecentIdx >= 0) {
    evalEndIdx = Math.max(latestSyncedRecentIdx, guaranteedSyncedIdx)
  } else if (guaranteedSyncedIdx >= windowStartIdx) {
    evalEndIdx = guaranteedSyncedIdx
  } else {
    // Última venta fue hace >90 min pero el bloque más reciente confirmado aún no llega: mantener neutral
    return { rushFactor: 1.0, isRushBoosted: false }
  }

  const evalFromIdx = Math.max(windowStartIdx, evalEndIdx - 2)
  let actualRecentBags = 0
  let expectedRecentBags = 0

  for (let idx = evalFromIdx; idx <= evalEndIdx; idx++) {
    actualRecentBags += actualByIdx[idx]
    const slotExpected = expectedPreRushBuckets48[idx] || 0
    if (idx === currentIdx) {
      const elapsedInSlot = clampNum(nowShiftMin - (360 + idx * 30), 5, 30)
      expectedRecentBags += slotExpected * (elapsedInSlot / 30)
    } else {
      expectedRecentBags += slotExpected
    }
  }

  // Si no hubo ventas en 90 min y tampoco se esperaba demanda relevante (< 0.25 Bolsa), mantener neutral 1.0
  if (latestSyncedRecentIdx < 0 && expectedRecentBags < 0.25) {
    return { rushFactor: 1.0, isRushBoosted: false }
  }

  // Piso de seguridad de 0.15 Bolsas (~3 vasos) para evitar explosión 0/0 en aperturas de las 6:00 AM
  const denom = Math.max(0.15, expectedRecentBags)
  const ratio = actualRecentBags / denom
  const rushFactor = Math.round(clampNum(1.0 + 0.38 * (ratio - 1.0), 0.78, 1.55) * 1000) / 1000
  return {
    rushFactor,
    isRushBoosted: rushFactor >= 1.14,
  }
}

function integrateDemandBagsWindow(
  buckets48: Float64Array,
  fromShiftMin: number,
  toShiftMin: number
): number {
  const start = clampNum(fromShiftMin, 360, 1800)
  const end = clampNum(toShiftMin, start, 1800)
  if (end <= start) return 0

  let total = 0
  let cursor = start
  while (cursor < end) {
    const idx = Math.floor((cursor - 360) / 30)
    if (idx < 0 || idx >= 48) break
    const bucketEnd = 360 + (idx + 1) * 30
    const stepEnd = Math.min(end, bucketEnd)
    const dt = stepEnd - cursor
    const bucketBags = buckets48[idx] || 0
    total += bucketBags * (dt / 30)
    cursor = stepEnd
  }
  return total
}

/**
 * Integra el Runway no lineal hacia adelante respetando la cola FIFO de 6 horas:
 * si el lote activo caduca antes de agotarse por ventas, su remanente cae a `0` en `activeExpiresInMin`
 * y solo continúa el lote fresco en cola (`queuedBags`) + la olla en hervor (`boilingBags`).
 */
function computeNonLinearRunwayMinutes(params: {
  buckets48: Float64Array
  nowShiftMin: number
  usableActiveBags: number
  activeExpiresInMin: number | null
  queuedBags: number
  isBoiling: boolean
  boilingBags: number
  boilingReadyInMin: number
  potCapacityBags: number
}): { runwayMinutes: number; totalRemainingDayDemand: number } {
  const {
    buckets48,
    nowShiftMin,
    usableActiveBags,
    activeExpiresInMin,
    queuedBags,
    isBoiling,
    boilingBags,
    boilingReadyInMin,
    potCapacityBags,
  } = params

  const start = clampNum(nowShiftMin, 360, 1800)
  const totalRemainingDayDemand = integrateDemandBagsWindow(buckets48, start, 1800)

  let activeStock = Math.max(0, usableActiveBags)
  let freshQueueStock = Math.max(0, queuedBags)
  let expiryHandled = activeExpiresInMin === null || activeStock <= 0
  const expiryShiftMin =
    activeExpiresInMin !== null ? start + Math.max(0, activeExpiresInMin) : 1800

  let wipInjected = !isBoiling || boilingBags <= 0
  const wipArrivalMin = start + Math.max(0, boilingReadyInMin)

  if (!expiryHandled && expiryShiftMin <= start + 1e-6) {
    activeStock = 0
    expiryHandled = true
  }

  if (totalRemainingDayDemand <= 1e-6) {
    if (activeStock > 0 && activeExpiresInMin !== null && freshQueueStock <= 0 && !isBoiling) {
      return { runwayMinutes: Math.min(360, Math.max(0, activeExpiresInMin)), totalRemainingDayDemand: 0 }
    }
    return { runwayMinutes: 360, totalRemainingDayDemand: 0 }
  }

  let cursor = start
  let elapsed = 0

  while (cursor < 1800) {
    if (!expiryHandled && cursor >= expiryShiftMin - 1e-6) {
      // El lote viejo cumplió 6h: su remanente ya no es vendible; entra únicamente la cola fresca
      activeStock = 0
      expiryHandled = true
      if (freshQueueStock <= 1e-6 && wipInjected) {
        return { runwayMinutes: Math.max(0, elapsed), totalRemainingDayDemand }
      }
    }

    if (!wipInjected && cursor >= wipArrivalMin - 1e-6) {
      freshQueueStock = Math.min(potCapacityBags, freshQueueStock + boilingBags)
      wipInjected = true
    }

    const idx = Math.floor((cursor - 360) / 30)
    if (idx < 0 || idx >= 48) break
    const bucketEnd = 360 + (idx + 1) * 30
    let nextBoundary = bucketEnd
    if (!expiryHandled && expiryShiftMin < nextBoundary) nextBoundary = expiryShiftMin
    if (!wipInjected && wipArrivalMin < nextBoundary) nextBoundary = wipArrivalMin

    const dt = Math.max(0, nextBoundary - cursor)
    if (dt <= 1e-6) {
      cursor = nextBoundary
      continue
    }

    const ratePerMin = (buckets48[idx] || 0) / 30
    const needed = ratePerMin * dt
    const totalAvailable = activeStock + freshQueueStock

    if (ratePerMin > 1e-7 && totalAvailable <= needed) {
      const partialMin = totalAvailable / ratePerMin
      return {
        runwayMinutes: Math.max(0, elapsed + partialMin),
        totalRemainingDayDemand,
      }
    }

    // Drenado FIFO: primero `activeStock`, después `freshQueueStock`
    if (needed <= activeStock) {
      activeStock -= needed
    } else {
      const spill = needed - activeStock
      activeStock = 0
      expiryHandled = true
      freshQueueStock = Math.max(0, freshQueueStock - spill)
    }

    elapsed += dt
    cursor = nextBoundary
  }

  return { runwayMinutes: Math.min(360, elapsed), totalRemainingDayDemand }
}

function resolveStoreShiftBoundariesMinutes(
  scheduleInput: ChampurradoStoreScheduleInput | null | undefined,
  nowDate: Date,
  clock: PacificBusinessClock
): {
  isClosedAllDay: boolean
  minutesToOpen: number | null
  minutesSinceOpen: number | null
  minutesToClose: number | null
  openShiftMin: number | null
  closeShiftMin: number | null
} {
  if (!scheduleInput) {
    return {
      isClosedAllDay: false,
      minutesToOpen: null,
      minutesSinceOpen: null,
      minutesToClose: null,
      openShiftMin: null,
      closeShiftMin: null,
    }
  }

  let openStr = normalizeHhMmTime(scheduleInput.todayOpen)
  let closeStr = normalizeHhMmTime(scheduleInput.todayClose)
  let isClosedAllDay = false

  if (!openStr || !closeStr) {
    const ev = evaluateStoreSleepWakeStatus({
      storeId: scheduleInput.storeId ?? 0,
      weeklyHours: scheduleInput.weeklyHours,
      openingTime: scheduleInput.openingTime,
      closingTime: scheduleInput.closingTime,
      specialHours: scheduleInput.specialHours,
      now: nowDate,
    })
    if (ev.todayOpen === 'CLOSED' || ev.todayClose === 'CLOSED') {
      isClosedAllDay = true
    } else {
      openStr = normalizeHhMmTime(ev.todayOpen)
      closeStr = normalizeHhMmTime(ev.todayClose)
    }
  }

  if (isClosedAllDay || !openStr || !closeStr) {
    return {
      isClosedAllDay,
      minutesToOpen: null,
      minutesSinceOpen: null,
      minutesToClose: null,
      openShiftMin: null,
      closeShiftMin: null,
    }
  }

  const openCivil = parseHhMmToMinutes(openStr)
  const closeCivil = parseHhMmToMinutes(closeStr)

  const openShiftMin = openCivil < 360 ? openCivil + 1440 : openCivil
  let closeShiftMin = closeCivil <= openCivil ? closeCivil + 1440 : closeCivil
  if (closeShiftMin <= openShiftMin) {
    closeShiftMin += 1440
  }

  const nowShift = clock.shiftMinutes
  if (nowShift < openShiftMin) {
    return {
      isClosedAllDay: false,
      minutesToOpen: openShiftMin - nowShift,
      minutesSinceOpen: null,
      minutesToClose: Math.max(0, closeShiftMin - nowShift),
      openShiftMin,
      closeShiftMin,
    }
  }

  if (nowShift < closeShiftMin) {
    return {
      isClosedAllDay: false,
      minutesToOpen: 0,
      minutesSinceOpen: nowShift - openShiftMin,
      minutesToClose: closeShiftMin - nowShift,
      openShiftMin,
      closeShiftMin,
    }
  }

  return {
    isClosedAllDay: false,
    minutesToOpen: null,
    minutesSinceOpen: nowShift - openShiftMin,
    minutesToClose: 0,
    openShiftMin,
    closeShiftMin,
  }
}

function classifyPotLevelVisual(
  currentBags: number,
  potCapacityBags: number,
  calibratedBy?: string | null
): {
  potLevel: ChampurradoPotLevel
  activeCalibrationButton: ChampurradoCalibratableLevel
  potFillPercentVisual: number
} {
  const cap = Math.max(1, potCapacityBags)
  const safeBags = clampNum(currentBags, 0, cap)
  const ratio = safeBags / cap

  if (safeBags <= 0.02 || (ratio <= 0.03 && String(calibratedBy || '').toUpperCase().includes('EMPTY'))) {
    return {
      potLevel: 'EMPTY',
      activeCalibrationButton: 'EMPTY',
      potFillPercentVisual: 0,
    }
  }
  if (ratio <= 0.16) {
    return {
      potLevel: 'ALMOST_EMPTY',
      activeCalibrationButton: 'LOW',
      potFillPercentVisual: Math.max(8, Math.round(ratio * 100)),
    }
  }
  if (ratio <= 0.37) {
    return {
      potLevel: 'LOW',
      activeCalibrationButton: 'LOW',
      potFillPercentVisual: Math.round(ratio * 100),
    }
  }
  if (ratio <= 0.62) {
    return {
      potLevel: 'HALF',
      activeCalibrationButton: 'HALF',
      potFillPercentVisual: Math.round(ratio * 100),
    }
  }
  if (ratio <= 0.86) {
    return {
      potLevel: 'THREE_QUARTERS',
      activeCalibrationButton: 'THREE_QUARTERS',
      potFillPercentVisual: Math.round(ratio * 100),
    }
  }
  return {
    potLevel: 'FULL',
    activeCalibrationButton: 'FULL',
    potFillPercentVisual: Math.min(100, Math.round(ratio * 100)),
  }
}

/**
 * Evalúa el estado de frescura de `6 horas` (`360 min`) de la cola FIFO en olla.
 */
function evaluatePotFreshness6h(params: {
  live: ChampurradoLiveStateRow | null
  currentBags: number
  isPreOpeningColdStart: boolean
  nowMs: number
}): {
  freshnessState: ChampurradoFreshnessState
  freshnessRemainingMin: number
  activeBatchBags: number
  queuedBatchBags: number
} {
  const { live, currentBags, isPreOpeningColdStart, nowMs } = params

  if (isPreOpeningColdStart || currentBags <= 0.05) {
    return {
      freshnessState: 'EMPTY_NO_BATCH',
      freshnessRemainingMin: 0,
      activeBatchBags: 0,
      queuedBatchBags: 0,
    }
  }

  if (!live) {
    return {
      freshnessState: 'FRESH',
      freshnessRemainingMin: CHAMPURRADO_MAX_SHELF_LIFE_MIN,
      activeBatchBags: currentBags,
      queuedBatchBags: 0,
    }
  }

  const rawQueued = Number(live.queued_batch_bags)
  const queuedBatchBags = Number.isFinite(rawQueued) && rawQueued > 0 ? Math.min(currentBags, rawQueued) : 0
  const rawActive = Number(live.active_batch_remaining_bags)
  const activeBatchBags =
    Number.isFinite(rawActive) && (live.active_batch_remaining_bags !== null && live.active_batch_remaining_bags !== undefined)
      ? Math.max(0, Math.min(currentBags, rawActive))
      : Math.max(0, currentBags - queuedBatchBags)

  // Determinar timestamp de expiración del lote activo en servicio (o del lote en cola si active === 0)
  let expiresAtMs = NaN
  if (activeBatchBags > 0.02 || queuedBatchBags <= 0.02) {
    if (live.active_batch_expires_at) {
      expiresAtMs = Date.parse(live.active_batch_expires_at)
    } else if (live.active_batch_prepared_at) {
      const prepMs = Date.parse(live.active_batch_prepared_at)
      if (Number.isFinite(prepMs)) expiresAtMs = prepMs + CHAMPURRADO_MAX_SHELF_LIFE_MIN * 60_000
    }
  } else if (queuedBatchBags > 0.02) {
    if (live.queued_batch_expires_at) {
      expiresAtMs = Date.parse(live.queued_batch_expires_at)
    } else if (live.queued_batch_prepared_at) {
      const prepMs = Date.parse(live.queued_batch_prepared_at)
      if (Number.isFinite(prepMs)) expiresAtMs = prepMs + CHAMPURRADO_MAX_SHELF_LIFE_MIN * 60_000
    }
  }

  // Fallback para filas legacy sin columnas FIFO explícitas
  if (!Number.isFinite(expiresAtMs)) {
    const fallbackAnchor = live.last_completed_cooking_at || live.calibrated_at
    if (fallbackAnchor) {
      const parsed = Date.parse(fallbackAnchor)
      if (Number.isFinite(parsed)) {
        expiresAtMs = parsed + CHAMPURRADO_MAX_SHELF_LIFE_MIN * 60_000
      }
    }
  }

  if (!Number.isFinite(expiresAtMs)) {
    return {
      freshnessState: 'FRESH',
      freshnessRemainingMin: CHAMPURRADO_MAX_SHELF_LIFE_MIN,
      activeBatchBags: activeBatchBags > 0 ? activeBatchBags : currentBags,
      queuedBatchBags,
    }
  }

  const diffMs = expiresAtMs - nowMs
  if (diffMs <= 0) {
    return {
      freshnessState: 'EXPIRED_6H',
      freshnessRemainingMin: 0,
      activeBatchBags: activeBatchBags > 0 ? activeBatchBags : currentBags,
      queuedBatchBags,
    }
  }

  const remainingMin = Math.min(
    CHAMPURRADO_MAX_SHELF_LIFE_MIN,
    Math.max(1, Math.ceil(diffMs / 60_000))
  )
  const freshnessState: ChampurradoFreshnessState =
    remainingMin <= CHAMPURRADO_EXPIRING_SOON_THRESHOLD_MIN ? 'EXPIRING_SOON' : 'FRESH'

  return {
    freshnessState,
    freshnessRemainingMin: remainingMin,
    activeBatchBags: activeBatchBags > 0 ? activeBatchBags : currentBags,
    queuedBatchBags,
  }
}

/**
 * Reparte honestamente el nivel total y la frescura FIFO de 6h entre Olla 1 (servicio / lote más antiguo)
 * y Olla 2 (reserva / lote más reciente) para tiendas Drive-Thru en modo `2 OLLAS` (`potCapacityBags >= 5.5`).
 * Jamás inventa líquido fantasma ni supera la capacidad física de cada olla (`3B`).
 */
export function computeTwoPotVisualSplit(params: {
  potCapacityBags: number
  currentBags: number
  activeBatchBags: number
  queuedBatchBags: number
  freshnessState: ChampurradoFreshnessState
  freshnessRemainingMin: number
  isPreOpeningColdStart: boolean
  live: ChampurradoLiveStateRow | null
  nowMs: number
  calibratedBy?: string | null
}): TwoPotVisualSplit {
  const cap = clampNum(Number(params.potCapacityBags) || DEFAULT_POT_CAPACITY_BAGS, 1.0, 6.0)
  const isTwoPots = cap >= 5.5
  const safeCurrent = clampNum(Number(params.currentBags) || 0, 0, cap)
  const safeActive = Math.max(0, Number(params.activeBatchBags) || 0)
  const safeQueued = Math.max(0, Number(params.queuedBatchBags) || 0)
  const calTag = params.isPreOpeningColdStart ? 'EMPTY' : params.calibratedBy

  if (!isTwoPots) {
    const p1 = classifyPotLevelVisual(safeCurrent, cap, calTag)
    const isEmpty = params.isPreOpeningColdStart || safeCurrent <= 0.02
    return {
      potCapacityBags: cap,
      isTwoPots: false,
      pot1Bags: safeCurrent,
      pot2Bags: 0,
      pot1Level: p1.potLevel,
      pot2Level: 'EMPTY',
      pot1PctVisual: p1.potFillPercentVisual,
      pot2PctVisual: 0,
      pot1FreshnessState: isEmpty ? 'EMPTY_NO_BATCH' : params.freshnessState,
      pot1FreshnessRemainingMin: isEmpty ? 0 : params.freshnessRemainingMin,
      pot2FreshnessState: 'EMPTY_NO_BATCH',
      pot2FreshnessRemainingMin: 0,
      boilingTargetPot: 1,
    }
  }

  const perPotCap = Math.max(1, cap / 2)
  let pot1Bags = 0
  let pot2Bags = 0

  if (!params.isPreOpeningColdStart && safeCurrent > 0.001) {
    if (safeQueued > 0.02) {
      pot1Bags = Math.min(perPotCap, Math.max(0, Math.min(safeCurrent, safeActive)))
      pot2Bags = Math.min(perPotCap, Math.max(0, safeCurrent - pot1Bags))
    } else {
      pot1Bags = Math.min(perPotCap, safeCurrent)
      pot2Bags = Math.min(perPotCap, Math.max(0, safeCurrent - perPotCap))
    }
  }

  const p1 = classifyPotLevelVisual(pot1Bags, perPotCap, pot1Bags <= 0.02 ? 'EMPTY' : calTag)
  const p2 = classifyPotLevelVisual(pot2Bags, perPotCap, pot2Bags <= 0.02 ? 'EMPTY' : calTag)

  const pot1Empty = pot1Bags <= 0.02
  const pot2Empty = pot2Bags <= 0.02

  const pot1FreshnessState: ChampurradoFreshnessState = pot1Empty
    ? 'EMPTY_NO_BATCH'
    : params.freshnessState
  const pot1FreshnessRemainingMin = pot1Empty ? 0 : params.freshnessRemainingMin

  let pot2FreshnessState: ChampurradoFreshnessState = 'EMPTY_NO_BATCH'
  let pot2FreshnessRemainingMin = 0

  if (!pot2Empty) {
    if (safeQueued > 0.02 && params.live) {
      let qExpMs = NaN
      if (params.live.queued_batch_expires_at) {
        qExpMs = Date.parse(params.live.queued_batch_expires_at)
      } else if (params.live.queued_batch_prepared_at) {
        const prepMs = Date.parse(params.live.queued_batch_prepared_at)
        if (Number.isFinite(prepMs)) qExpMs = prepMs + CHAMPURRADO_MAX_SHELF_LIFE_MIN * 60_000
      }

      if (Number.isFinite(qExpMs)) {
        const diffMs = qExpMs - params.nowMs
        if (diffMs <= 0) {
          pot2FreshnessState = 'EXPIRED_6H'
          pot2FreshnessRemainingMin = 0
        } else {
          const rem = Math.min(
            CHAMPURRADO_MAX_SHELF_LIFE_MIN,
            Math.max(1, Math.ceil(diffMs / 60_000))
          )
          pot2FreshnessState =
            rem <= CHAMPURRADO_EXPIRING_SOON_THRESHOLD_MIN ? 'EXPIRING_SOON' : 'FRESH'
          pot2FreshnessRemainingMin = rem
        }
      } else {
        pot2FreshnessState = params.freshnessState
        pot2FreshnessRemainingMin = params.freshnessRemainingMin
      }
    } else {
      pot2FreshnessState = params.freshnessState
      pot2FreshnessRemainingMin = params.freshnessRemainingMin
    }
  }

  const boilingTargetPot: 1 | 2 = pot1Bags <= 0.15 ? 1 : 2

  return {
    potCapacityBags: cap,
    isTwoPots: true,
    pot1Bags: Math.round(pot1Bags * 1000) / 1000,
    pot2Bags: Math.round(pot2Bags * 1000) / 1000,
    pot1Level: p1.potLevel,
    pot2Level: p2.potLevel,
    pot1PctVisual: p1.potFillPercentVisual,
    pot2PctVisual: p2.potFillPercentVisual,
    pot1FreshnessState,
    pot1FreshnessRemainingMin,
    pot2FreshnessState,
    pot2FreshnessRemainingMin,
    boilingTargetPot,
  }
}

// ============================================================================
// 5. EVALUADOR PRINCIPAL DE DIRECTIVA VISUAL V2 (CERO DECIMALES, FIFO 6H, RUSH Y CLIMA)
// ============================================================================

export function evaluateChampurradoVisualDirective(
  params: EvaluateChampurradoDirectiveParams = {}
): ChampurradoVisualDirective {
  const nowMs =
    params.now instanceof Date
      ? params.now.getTime()
      : typeof params.now === 'number' && Number.isFinite(params.now)
        ? params.now
        : Date.now()
  const nowDate = new Date(Number.isFinite(nowMs) ? nowMs : Date.now())
  const clock = getPacificBusinessClock(nowDate)

  const live = params.liveState ?? null
  const potCapacityBags = clampNum(
    Number(params.potCapacityBags ?? live?.pot_capacity_bags ?? DEFAULT_POT_CAPACITY_BAGS) ||
      DEFAULT_POT_CAPACITY_BAGS,
    1.0,
    6.0
  )

  const rawPresetSec = Number(
    params.baselinePresetSec ?? params.timerPresetSec ?? params.t3TimerSnapshot?.targetSeconds ?? 900
  )
  const safePresetSec = Number.isFinite(rawPresetSec) && rawPresetSec >= 60 ? rawPresetSec : 900
  const t3Minutes = Math.round(safePresetSec / 60)
  const leadTimeMin = Math.max(20, t3Minutes + 15)

  // 1. Resolver estado de hervor activo (`T3 RUNNING` / `ALARMING`) -> solo 1, 2 o 3 Bolsas
  let isBoiling = false
  let remainingSec = 0
  let boilingBags: ChampurradoBagBatchOption = 1

  const snap = params.t3TimerSnapshot
  if (snap) {
    if (snap.state === 'RUNNING' || snap.state === 'ALARMING') {
      isBoiling = true
      remainingSec =
        snap.state === 'RUNNING'
          ? Math.max(0, Math.round(Number(snap.remainingSeconds) || 0))
          : 0
      const candidateBags = Number(snap.cookingBags ?? live?.cooking_bags)
      boilingBags =
        Number.isFinite(candidateBags) && candidateBags > 0
          ? snapToValidBagOption(candidateBags)
          : 1
    }
  } else if (live) {
    const dbCookingBags = Number(live.cooking_bags)
    if (Number.isFinite(dbCookingBags) && dbCookingBags > 0) {
      const startedMs = live.cooking_started_at ? Date.parse(live.cooking_started_at) : nowMs
      const endsMs = live.cooking_ends_at ? Date.parse(live.cooking_ends_at) : nowMs + safePresetSec * 1000
      const ageMs = Number.isFinite(startedMs) ? nowMs - startedMs : 0
      if (ageMs < 6 * 60 * 60 * 1000) {
        isBoiling = true
        remainingSec = Number.isFinite(endsMs) ? Math.max(0, Math.ceil((endsMs - nowMs) / 1000)) : 0
        boilingBags = snapToValidBagOption(dbCookingBags)
      }
    }
  }

  // 2. Resolver límites de apertura y cierre de la sucursal en America/Los_Angeles (antes de escalar curva nocturna)
  const boundaries = resolveStoreShiftBoundariesMinutes(params.storeSchedule, nowDate, clock)
  const minutesToOpen = boundaries.minutesToOpen
  const minutesSinceOpen = boundaries.minutesSinceOpen
  const minutesToClose = boundaries.minutesToClose
  const openShiftMin = boundaries.openShiftMin
  const closeShiftMin = boundaries.closeShiftMin

  const isClosingWindow =
    !boundaries.isClosedAllDay &&
    minutesToClose !== null &&
    minutesToClose > 0 &&
    minutesToClose <= CHAMPURRADO_CLOSING_WINDOW_MIN
  const isNearClosingApproach =
    !boundaries.isClosedAllDay &&
    minutesToClose !== null &&
    minutesToClose > 0 &&
    minutesToClose <= 240
  // P0.4: Rampa lineal nocturna suave 19:00–21:00 PT (0°F -> +8°F) para erradicar el escalón de las 8:00 PM PT.
  const nightOffsetFrac = clampNum(
    (clock.shiftMinutes - CHAMPURRADO_NIGHT_RAMP_START_SHIFT_MIN) /
      (CHAMPURRADO_NIGHT_RAMP_END_SHIFT_MIN - CHAMPURRADO_NIGHT_RAMP_START_SHIFT_MIN),
    0,
    1
  )
  const nightTempOffsetF = nightOffsetFrac * CHAMPURRADO_NIGHT_TEMP_OFFSET_F

  // 3. Curva horaria base (des-inflada por frecuencia real `samples/N_dow`) + Ancla estacional DOW + Clima nocturno suave + Rush Bayesiano
  const rawBuckets = params.historyBuckets ?? []
  const sampleDenom = resolveHistorySampleDenom(rawBuckets, params.historyDayCount)
  let sumBaseHistBags = 0
  for (const b of rawBuckets) {
    if (!b || (b.meat_type && String(b.meat_type).toUpperCase() !== 'CHAMPURRADO')) continue
    sumBaseHistBags += extractUnconditionalBucketBags(b, sampleDenom)
  }

  const seasonalDaily = Number(params.seasonalDailyBags)
  const seasonalAnchor =
    Number.isFinite(seasonalDaily) && seasonalDaily > 0 && sumBaseHistBags > 0.5
      ? clampNum(seasonalDaily / sumBaseHistBags, 0.70, 1.40)
      : 1.0

  const hasFiniteTemp = typeof params.tempF === 'number' && Number.isFinite(params.tempF)
  const rainSeverity = classifyRainSeverity(params.weatherCodeOrRain)
  const hasRain = rainSeverity !== 'NONE'
  const effectiveTempF = hasFiniteTemp
    ? (params.tempF as number) + nightTempOffsetF
    : null
  const weatherBoost = computeChampurradoWeatherBoost(effectiveTempF, params.weatherCodeOrRain)
  const isColdWeatherBoosted =
    weatherBoost >= 1.10 ||
    (hasRain && (!hasFiniteTemp || (params.tempF as number) < 78))

  const rawGrowth =
    Number.isFinite(Number(params.growthFactor)) && Number(params.growthFactor) > 0
      ? Number(params.growthFactor)
      : 1.0
  // P0.1b: Las bajas generales del comedor de tacos (ej. 12/26 `0.832`, días cortos o lluvia `wf=0.96`)
  // jamás deben recortar la proyección caliente de Champurrado por debajo de `1.0` (el calor real sí escala
  // hacia abajo vía `weatherBoost = 0.85 / 0.72`), eliminando además el salto de +125% en `58°F -> 57°F`.
  const safeStoreGrowth = Math.max(1.0, rawGrowth)

  // Evitar doble conteo entre estacionalidad invernal seca (`seasonalAnchor > 1.05`) y frío seco (`weatherBoost > 1.05`).
  // En lluvia real (`hasRain`), ambos factores sí pueden apilarse para proteger contra picos fuertes de tormenta.
  const combinedSeasonalWeather =
    !hasRain && seasonalAnchor > 1.05 && weatherBoost > 1.05
      ? Math.min(seasonalAnchor * weatherBoost, Math.max(seasonalAnchor, weatherBoost) * 1.12)
      : seasonalAnchor * weatherBoost

  const preRushMultiplier = clampNum(safeStoreGrowth * combinedSeasonalWeather, 0.55, 2.00)
  const preRushBuckets48 = buildScaled48BucketBags(rawBuckets, preRushMultiplier, sampleDenom)

  const { rushFactor, isRushBoosted } = computeChampurradoIntradayRushFactor({
    todayActualBuckets: params.todayActualBuckets,
    expectedPreRushBuckets48: preRushBuckets48,
    nowShiftMin: clock.shiftMinutes,
    lastSyncedSlotIdx: params.lastSyncedSlotIdx,
    openShiftMin,
  })

  // En las últimas 3 horas antes de cerrar, acotar el multiplicador efectivo para no arrastrar picos de cena al cierre
  const maxEffectiveMult = isClosingWindow ? (hasRain ? 1.55 : 1.35) : 2.35
  const effectiveMultiplier = clampNum(preRushMultiplier * rushFactor, 0.55, maxEffectiveMult)
  const buckets48 = buildScaled48BucketBags(rawBuckets, effectiveMultiplier, sampleDenom)
  const sumScaledDayBags = sumBaseHistBags * effectiveMultiplier

  // 4. Nivel efectivo actual en olla + evaluación FIFO de frescura de 6 horas
  const producedToday = Number(live?.produced_bags_today ?? 0) || 0
  const soldTodayRaw = Number(live?.sold_bags_today ?? 0) || 0
  const calibratedByUpper = String(live?.calibrated_by || 'AUTO_INIT').trim().toUpperCase()
  const isAutoInitState =
    !live || calibratedByUpper === 'AUTO_INIT' || calibratedByUpper === 'VIRTUAL_DEFAULT'

  const isPreOpeningColdStart =
    !boundaries.isClosedAllDay &&
    minutesToOpen !== null &&
    minutesToOpen > 0 &&
    minutesToOpen <= leadTimeMin + CHAMPURRADO_PRE_ALERT_WINDOW_MIN &&
    producedToday <= 0 &&
    (isAutoInitState || Number(live?.current_bags ?? 0) <= 0.05)

  // P0.3b: Si la tienda acaba de abrir (`minutesSinceOpen ∈ [0, 60]`) y nadie ha cocido, vendido ni calibrado
  // físicamente la olla (`AUTO_INIT`), no silenciar `MORNING_OPEN` por un `current_bags = 1.0` fantasma.
  const isUnverifiedMorningAutoInit =
    !boundaries.isClosedAllDay &&
    producedToday <= 0 &&
    soldTodayRaw <= 0 &&
    isAutoInitState &&
    minutesSinceOpen !== null &&
    minutesSinceOpen >= 0 &&
    minutesSinceOpen <= 60

  let currentBags = isPreOpeningColdStart || isUnverifiedMorningAutoInit
    ? 0
    : live &&
        live.current_bags !== null &&
        live.current_bags !== undefined &&
        Number.isFinite(Number(live.current_bags))
      ? clampNum(Number(live.current_bags), 0, potCapacityBags)
      : clampNum(DEFAULT_OPENING_BASE_BAGS, 0, potCapacityBags)

  if (live && !isPreOpeningColdStart) {
    const tCal = live.calibrated_at ? Date.parse(live.calibrated_at) : NaN
    const tComp = live.last_completed_cooking_at ? Date.parse(live.last_completed_cooking_at) : NaN
    const tUpd = live.updated_at ? Date.parse(live.updated_at) : NaN
    const latestTouchMs = Math.max(
      Number.isFinite(tCal) ? tCal : 0,
      Number.isFinite(tComp) ? tComp : 0,
      Number.isFinite(tUpd) ? tUpd : 0
    )
    const soldToday = Number(live.sold_bags_today ?? 0) || 0
    const staleMs = latestTouchMs > 0 ? nowMs - latestTouchMs : 0
    if (staleMs > 0 && currentBags > 0) {
      if (isClosingWindow || soldToday > 0) {
        // Si el webhook POS ya registró ventas hoy o estamos en cierre nocturno, NO vaciar la olla con la curva
        // durante pausas normales sin clientes; aplicar únicamente mínima evaporación térmica tras > 60 min.
        if (staleMs > 60 * 60 * 1000) {
          const evapMinutes = Math.min(240, staleMs / 60_000 - 60)
          const thermalEvap = Math.min(0.04, (evapMinutes / 60) * 0.01)
          currentBags = Math.max(0, currentBags - thermalEvap)
        }
      } else if (staleMs > 45 * 60 * 1000) {
        // Fallback suave solo si aún no ha entrado ninguna venta POS hoy y lleva > 45 min sin tocar
        const passiveMinutes = Math.min(180, staleMs / 60_000 - 45)
        if (passiveMinutes > 0) {
          const fromShift = Math.max(360, clock.shiftMinutes - passiveMinutes)
          const passiveCurveDraw = integrateDemandBagsWindow(buckets48, fromShift, clock.shiftMinutes) * 0.5
          const thermalEvap = (passiveMinutes / 60) * 0.01
          currentBags = Math.max(0, currentBags - passiveCurveDraw - thermalEvap)
        }
      }
    }
  }

  const { potLevel, activeCalibrationButton, potFillPercentVisual } = classifyPotLevelVisual(
    currentBags,
    potCapacityBags,
    isPreOpeningColdStart || isUnverifiedMorningAutoInit ? 'EMPTY' : live?.calibrated_by
  )

  const {
    freshnessState,
    freshnessRemainingMin,
    activeBatchBags,
    queuedBatchBags,
  } = evaluatePotFreshness6h({
    live,
    currentBags,
    isPreOpeningColdStart: isPreOpeningColdStart || isUnverifiedMorningAutoInit,
    nowMs,
  })

  const twoPotMeta = computeTwoPotVisualSplit({
    potCapacityBags,
    currentBags,
    activeBatchBags,
    queuedBatchBags,
    freshnessState,
    freshnessRemainingMin,
    isPreOpeningColdStart: isPreOpeningColdStart || isUnverifiedMorningAutoInit,
    live,
    nowMs,
    calibratedBy: live?.calibrated_by,
  })

  const withTwoPotMeta = (base: ChampurradoVisualDirective): ChampurradoVisualDirective => ({
    ...base,
    ...twoPotMeta,
  })

  // 5. Evaluar aviso pendiente de pedido grande (`Caja 96 oz` / `Pack 192 oz`)
  let unackedBulkBoxes = 0
  let unackedBulkOrderLabel: string | null = null
  if (live && Number(live.last_bulk_boxes) >= 1 && live.last_bulk_alert_at) {
    const alertMs = Date.parse(live.last_bulk_alert_at)
    const ackMs = live.last_bulk_acknowledged_at ? Date.parse(live.last_bulk_acknowledged_at) : NaN
    const isUnacked = !Number.isFinite(ackMs) || (Number.isFinite(alertMs) && ackMs < alertMs)
    const isRecent = Number.isFinite(alertMs) && nowMs - alertMs <= 90 * 60 * 1000
    if (isUnacked && isRecent) {
      unackedBulkBoxes = Math.max(1, Math.round(Number(live.last_bulk_boxes)))
      unackedBulkOrderLabel = live.last_bulk_order_label ? String(live.last_bulk_order_label) : null
    }
  }

  // 6. Integrar demanda futura (30m, 60m, 90m, 6 HORAS acotadas al cierre) y Runway no lineal con vencimiento 6h
  const nowShiftMin = clock.shiftMinutes
  const demand30m = integrateDemandBagsWindow(buckets48, nowShiftMin, nowShiftMin + 30)
  const demand60m = integrateDemandBagsWindow(buckets48, nowShiftMin, nowShiftMin + 60)
  const demand90m = integrateDemandBagsWindow(buckets48, nowShiftMin, nowShiftMin + 90)

  const sixHourHorizonEnd =
    closeShiftMin !== null
      ? Math.min(closeShiftMin, nowShiftMin + CHAMPURRADO_MAX_SHELF_LIFE_MIN)
      : Math.min(1800, nowShiftMin + CHAMPURRADO_MAX_SHELF_LIFE_MIN)
  const bulkFloorDemand = unackedBulkBoxes > 0 ? unackedBulkBoxes * BAGS_PER_96OZ_BOX : 0
  const hasUrgentBulkShortfall = unackedBulkBoxes > 0 && currentBags < bulkFloorDemand + 0.05
  const demand6h = integrateDemandBagsWindow(buckets48, nowShiftMin, sixHourHorizonEnd) + bulkFloorDemand
  const remainingCurveToClose =
    closeShiftMin !== null ? integrateDemandBagsWindow(buckets48, nowShiftMin, closeShiftMin) : demand6h
  const hardBrakeCutoff = Math.max(CHAMPURRADO_HARD_CLOSE_BRAKE_MIN, leadTimeMin + 35)

  // Tope Anti-Caducidad de 6 Horas NETO (resta lo que ya está caliente y servible en olla para evitar sobre-preparación nocturna):
  // Jamás recomendar 3 Bolsas si demanda NETA de 6h < 2.65 Bolsas; jamás recomendar 2 Bolsas si demanda NETA de 6h < 1.65 Bolsas.
  const computeMaxBy6hNet = (survivingCurrentBags: number): ChampurradoBagBatchOption => {
    if (sumBaseHistBags <= 0) return 3
    const usableExisting = Math.max(0, survivingCurrentBags - POT_UNUSABLE_HEEL_BAGS)
    const netDemand6h = Math.max(0, demand6h - usableExisting)
    if (netDemand6h >= CHAMPURRADO_MIN_6H_DEMAND_FOR_3_BAGS) return 3
    if (netDemand6h >= CHAMPURRADO_MIN_6H_DEMAND_FOR_2_BAGS) return 2
    return 1
  }

  const usableActiveBags =
    freshnessState === 'EXPIRED_6H'
      ? 0
      : queuedBatchBags > 0
        ? activeBatchBags
        : Math.max(0, activeBatchBags - POT_UNUSABLE_HEEL_BAGS)
  const usableQueuedBags =
    queuedBatchBags > 0 ? Math.max(0, queuedBatchBags - POT_UNUSABLE_HEEL_BAGS) : 0

  const boilingReadyInMin = isBoiling ? remainingSec / 60 + 4 : 0
  const { runwayMinutes } = computeNonLinearRunwayMinutes({
    buckets48,
    nowShiftMin,
    usableActiveBags,
    activeExpiresInMin: freshnessState === 'EMPTY_NO_BATCH' ? null : freshnessRemainingMin,
    queuedBags: usableQueuedBags,
    isBoiling,
    boilingBags,
    boilingReadyInMin,
    potCapacityBags,
  })

  const baseLockedByCapacity: ChampurradoBagBatchOption[] = []
  if (potCapacityBags < 2) baseLockedByCapacity.push(2)
  if (potCapacityBags < 3) baseLockedByCapacity.push(3)

  // En ventana de cierre el sistema recomienda automáticamente solo 1 Bolsa (o NO PREPARAR MÁS),
  // pero mantiene 1/2/3 Bolsas siempre libres para preparación manual (salvo límite físico de olla).
  const closingLockedOptions: ChampurradoBagBatchOption[] = [...baseLockedByCapacity]

  const maxPotWholeBags = clampNum(Math.floor(potCapacityBags), 1, 3) as ChampurradoBagBatchOption

  const chooseMorningOpeningBags = (): ChampurradoBagBatchOption => {
    const openAnchor = openShiftMin ?? nowShiftMin
    const open90mDemand = integrateDemandBagsWindow(buckets48, openAnchor, openAnchor + 90)
    const open6hEnd =
      closeShiftMin !== null
        ? Math.min(closeShiftMin, openAnchor + CHAMPURRADO_MAX_SHELF_LIFE_MIN)
        : Math.min(1800, openAnchor + CHAMPURRADO_MAX_SHELF_LIFE_MIN)
    const open6hDemand = integrateDemandBagsWindow(buckets48, openAnchor, open6hEnd)
    const open6hCap: ChampurradoBagBatchOption =
      sumBaseHistBags <= 0
        ? 3
        : open6hDemand >= CHAMPURRADO_MIN_6H_DEMAND_FOR_3_BAGS
          ? 3
          : open6hDemand >= CHAMPURRADO_MIN_6H_DEMAND_FOR_2_BAGS
            ? 2
            : 1

    const isExtremeCold = hasFiniteTemp && (params.tempF as number) < 50
    const isColdOrRainOpen =
      (hasFiniteTemp && (params.tempF as number) < 58) || hasRain || weatherBoost >= 1.20

    let desired: ChampurradoBagBatchOption = 1
    if ((isExtremeCold && (open90mDemand >= 1.30 || sumScaledDayBags >= 4.0)) || open90mDemand >= 2.25) {
      desired = 3
    } else if (isColdOrRainOpen || (isColdWeatherBoosted && open90mDemand >= 0.85) || open90mDemand >= 1.15) {
      desired = 2
    }
    return Math.min(desired, maxPotWholeBags, open6hCap) as ChampurradoBagBatchOption
  }

  const chooseNormalBatchBags = (replacingExpiredOrExpiringPot = false): ChampurradoBagBatchOption => {
    const survivingCurrent = replacingExpiredOrExpiringPot ? queuedBatchBags : currentBags
    const projectedAtReady = Math.max(
      0,
      survivingCurrent - integrateDemandBagsWindow(buckets48, nowShiftMin, nowShiftMin + leadTimeMin)
    )
    const headroom = Math.max(1, potCapacityBags - projectedAtReady)
    const maxFit = clampNum(Math.floor(headroom + 0.15), 1, maxPotWholeBags) as ChampurradoBagBatchOption
    const maxBy6hNet = computeMaxBy6hNet(survivingCurrent)

    // En la aproximación al cierre (<= 4 horas antes de cerrar), exigir demanda real de 90 min sin que el frío baje el umbral a 0.70
    const allowWeatherLowThreshold = !isNearClosingApproach

    const usableExisting = Math.max(0, survivingCurrent - POT_UNUSABLE_HEEL_BAGS)
    const netDemand6h = Math.max(0, demand6h - usableExisting)

    let desired: ChampurradoBagBatchOption = 1
    if (
      demand90m >= 2.25 ||
      demand60m >= 1.60 ||
      (unackedBulkBoxes >= 2 && demand60m >= 0.90) ||
      (allowWeatherLowThreshold && (isColdWeatherBoosted || isRushBoosted) && demand90m >= 1.85)
    ) {
      desired = 3
    } else if (
      demand90m >= 1.15 ||
      demand60m >= 0.85 ||
      unackedBulkBoxes >= 1 ||
      (allowWeatherLowThreshold &&
        (isColdWeatherBoosted || isRushBoosted) &&
        (demand90m >= 0.70 || sumBaseHistBags === 0))
    ) {
      desired = 2
    }

    // Eficiencia diurna (menos viajes a la estufa, >4h antes del cierre): elevar tanda cuando la demanda neta de 6h
    // lo respalda (2B si >= 2.00B, 3B si >= 3.00B), siempre acotado por olla física (`maxFit`) y caducidad `6h` (`maxBy6hNet`).
    // En cierre y aproximación al cierre (<=4h), gobiernan exclusivamente demanda, rush y clima.
    if (!isClosingWindow && !isNearClosingApproach && sumBaseHistBags > 0) {
      if (netDemand6h >= 3.00) {
        desired = 3
      } else if (netDemand6h >= 2.00 && desired < 2) {
        desired = 2
      }
    }
    return Math.min(desired, maxFit, maxBy6hNet) as ChampurradoBagBatchOption
  }

  // P0.2: En ventana de cierre (`<= 180 min`), mantener `1 Bolsa` en noches tranquilas, pero permitir `2 Bolsas`
  // cuando exista rush intradía real (`isRushBoosted && demand90m >= 1.15`) y demanda neta al cierre `>= 1.65B`
  // (ej. cierres tempranos de 4:00 PM en Nochebuena `12/24` y Fin de Año `12/31`).
  const chooseClosingBatchBags = (
    survivingCurrentBags: number,
    netDemandToClose: number
  ): ChampurradoBagBatchOption => {
    if (
      maxPotWholeBags >= 2 &&
      isRushBoosted &&
      demand90m >= 1.15 &&
      netDemandToClose >= CHAMPURRADO_MIN_6H_DEMAND_FOR_2_BAGS &&
      computeMaxBy6hNet(survivingCurrentBags) >= 2
    ) {
      const projectedAtReady = Math.max(
        0,
        survivingCurrentBags - integrateDemandBagsWindow(buckets48, nowShiftMin, nowShiftMin + leadTimeMin)
      )
      const headroom = Math.max(1, potCapacityBags - projectedAtReady)
      const maxFit = clampNum(Math.floor(headroom + 0.15), 1, maxPotWholeBags)
      if (maxFit >= 2) return 2
    }
    return 1
  }

  const isMorningFirstPotPending =
    isPreOpeningColdStart ||
    isUnverifiedMorningAutoInit ||
    (producedToday <= 0 &&
      currentBags <= 0.05 &&
      minutesSinceOpen !== null &&
      minutesSinceOpen >= 0 &&
      minutesSinceOpen <= 60)

  // ==========================================================================
  // PRIORIDAD A: Si `#3` ya está HIRVIENDO en estufa (`BOILING_BLUE` — Escena 4)
  // ==========================================================================
  if (isBoiling) {
    return withTwoPotMeta({
      potLevel,
      activeCalibrationButton,
      potFillPercentVisual,
      freshnessState,
      freshnessRemainingMin,
      isBoiling: true,
      boilingBags,
      remainingSec,
      visualMode: 'BOILING_BLUE',
      recommendedBags: boilingBags,
      lockedBagOptions: isClosingWindow ? closingLockedOptions : baseLockedByCapacity,
      unackedBulkBoxes,
      unackedBulkOrderLabel,
      isMorningOpeningBatch: producedToday <= 0 && minutesToOpen !== null && minutesToOpen > 0,
      isColdWeatherBoosted,
      isRushBoosted,
      alertReason: freshnessState === 'EXPIRED_6H' ? 'EXPIRED_6H' : 'NONE',
      shouldTriggerAlert: false,
      isClosingWindow,
      isHardCloseBrake: false,
    })
  }

  // Si la sucursal está cerrada todo el día o ya cerró su turno hoy
  if (boundaries.isClosedAllDay || (minutesToClose !== null && minutesToClose <= 0)) {
    return withTwoPotMeta({
      potLevel,
      activeCalibrationButton,
      potFillPercentVisual,
      freshnessState,
      freshnessRemainingMin,
      isBoiling: false,
      boilingBags: 1,
      remainingSec: 0,
      visualMode: 'SAFE_GREEN',
      recommendedBags: 0,
      lockedBagOptions: closingLockedOptions,
      unackedBulkBoxes: 0,
      unackedBulkOrderLabel: null,
      isMorningOpeningBatch: false,
      isColdWeatherBoosted,
      isRushBoosted,
      alertReason: 'NONE',
      shouldTriggerAlert: false,
      isClosingWindow: false,
      isHardCloseBrake: true,
    })
  }

  // ==========================================================================
  // PRIORIDAD B1: OLLA VENCIDA DE 6 HORAS (`EXPIRED_6H` -> TIRAR; NO HERVIR SI YA APLICA FRENO DE CIERRE)
  // ==========================================================================
  if (freshnessState === 'EXPIRED_6H' && currentBags > 0.05) {
    // P1.8b: Evaluar déficit de pedido grande **después** de tirar la olla vencida (solo queda `queuedBatchBags`).
    const hasPostDiscardBulkShortfall =
      unackedBulkBoxes > 0 && queuedBatchBags < bulkFloorDemand + 0.05
    const postDiscardNeededToClose =
      Math.max(remainingCurveToClose, bulkFloorDemand) + POT_UNUSABLE_HEEL_BAGS - queuedBatchBags
    const blockNewBoilForClosing =
      isClosingWindow &&
      minutesToClose !== null &&
      ((minutesToClose <= hardBrakeCutoff && !hasPostDiscardBulkShortfall) ||
        (sumBaseHistBags > 0 && postDiscardNeededToClose < CHAMPURRADO_CLOSING_MIN_DEFICIT_BAGS))

    if (blockNewBoilForClosing) {
      return withTwoPotMeta({
        potLevel,
        activeCalibrationButton,
        potFillPercentVisual,
        freshnessState: 'EXPIRED_6H',
        freshnessRemainingMin: 0,
        isBoiling: false,
        boilingBags: 1,
        remainingSec: 0,
        visualMode: 'URGENT_RED',
        recommendedBags: 0,
        lockedBagOptions: closingLockedOptions,
        unackedBulkBoxes,
        unackedBulkOrderLabel,
        isMorningOpeningBatch: false,
        isColdWeatherBoosted,
        isRushBoosted,
        alertReason: 'EXPIRED_6H',
        shouldTriggerAlert: true,
        isClosingWindow: true,
        isHardCloseBrake: true,
      })
    }

    const replacementBags: ChampurradoBagBatchOption = isClosingWindow
      ? chooseClosingBatchBags(queuedBatchBags, postDiscardNeededToClose)
      : chooseNormalBatchBags(true)
    return withTwoPotMeta({
      potLevel,
      activeCalibrationButton,
      potFillPercentVisual,
      freshnessState: 'EXPIRED_6H',
      freshnessRemainingMin: 0,
      isBoiling: false,
      boilingBags: replacementBags,
      remainingSec: 0,
      visualMode: 'URGENT_RED',
      recommendedBags: replacementBags,
      lockedBagOptions: isClosingWindow ? closingLockedOptions : baseLockedByCapacity,
      unackedBulkBoxes,
      unackedBulkOrderLabel,
      isMorningOpeningBatch: false,
      isColdWeatherBoosted,
      isRushBoosted,
      alertReason: 'EXPIRED_6H',
      shouldTriggerAlert: true,
      isClosingWindow,
      isHardCloseBrake: false,
    })
  }

  // ==========================================================================
  // PRIORIDAD B2: GATILLO ANTICIPADO DE 6 HORAS (`5h 30m..5h 59m` -> `EXPIRING_SOON`)
  //               Salva la continuidad al 100% con 0 minutos sin producto (respetando cierre anti-merma)
  // ==========================================================================
  const expiresBeforeStoreCloses =
    minutesToClose === null || minutesToClose > freshnessRemainingMin + 15
  if (
    freshnessState === 'EXPIRING_SOON' &&
    currentBags > 0.05 &&
    queuedBatchBags < 0.5 &&
    expiresBeforeStoreCloses
  ) {
    if (isClosingWindow && closeShiftMin !== null) {
      const demandAfterExpiryToClose =
        integrateDemandBagsWindow(buckets48, nowShiftMin + freshnessRemainingMin, closeShiftMin) +
        POT_UNUSABLE_HEEL_BAGS
      const skipRenewalForClosing =
        (minutesToClose !== null && minutesToClose <= hardBrakeCutoff && !hasUrgentBulkShortfall) ||
        (sumBaseHistBags > 0 && Math.max(demandAfterExpiryToClose, bulkFloorDemand) < CHAMPURRADO_CLOSING_MIN_DEFICIT_BAGS)

      if (skipRenewalForClosing) {
        return withTwoPotMeta({
          potLevel,
          activeCalibrationButton,
          potFillPercentVisual,
          freshnessState,
          freshnessRemainingMin,
          isBoiling: false,
          boilingBags: 1,
          remainingSec: 0,
          visualMode: 'SAFE_GREEN',
          recommendedBags: 0,
          lockedBagOptions: closingLockedOptions,
          unackedBulkBoxes,
          unackedBulkOrderLabel,
          isMorningOpeningBatch: false,
          isColdWeatherBoosted,
          isRushBoosted,
          alertReason: 'NONE',
          shouldTriggerAlert: false,
          isClosingWindow: true,
          isHardCloseBrake: true,
        })
      }
      const expiringNetNeed =
        Math.max(demandAfterExpiryToClose, bulkFloorDemand) - queuedBatchBags
      const expiringClosingBags = chooseClosingBatchBags(queuedBatchBags, expiringNetNeed)
      return withTwoPotMeta({
        potLevel,
        activeCalibrationButton,
        potFillPercentVisual,
        freshnessState: 'EXPIRING_SOON',
        freshnessRemainingMin,
        isBoiling: false,
        boilingBags: expiringClosingBags,
        remainingSec: 0,
        visualMode: 'CLOSING_LAST_BAG',
        recommendedBags: expiringClosingBags,
        lockedBagOptions: closingLockedOptions,
        unackedBulkBoxes,
        unackedBulkOrderLabel,
        isMorningOpeningBatch: false,
        isColdWeatherBoosted,
        isRushBoosted,
        alertReason: 'EXPIRING_6H',
        shouldTriggerAlert: true,
        isClosingWindow: true,
        isHardCloseBrake: false,
      })
    }

    const renewalBags = chooseNormalBatchBags(true)
    return withTwoPotMeta({
      potLevel,
      activeCalibrationButton,
      potFillPercentVisual,
      freshnessState: 'EXPIRING_SOON',
      freshnessRemainingMin,
      isBoiling: false,
      boilingBags: renewalBags,
      remainingSec: 0,
      visualMode: potLevel === 'EMPTY' || potLevel === 'ALMOST_EMPTY' ? 'URGENT_RED' : 'PREP_AMBER',
      recommendedBags: renewalBags,
      lockedBagOptions: baseLockedByCapacity,
      unackedBulkBoxes,
      unackedBulkOrderLabel,
      isMorningOpeningBatch: false,
      isColdWeatherBoosted,
      isRushBoosted,
      alertReason: 'EXPIRING_6H',
      shouldTriggerAlert: true,
      isClosingWindow: false,
      isHardCloseBrake: false,
    })
  }

  // ==========================================================================
  // PRIORIDAD C: Ventana Nocturna Anti-Merma (`CLOSING_LAST_BAG`, últimas 3h antes de cerrar)
  // ==========================================================================
  if (isClosingWindow && minutesToClose !== null && closeShiftMin !== null) {
    const totalNeededToClose = Math.max(remainingCurveToClose, bulkFloorDemand) + POT_UNUSABLE_HEEL_BAGS
    const netDeficitToClose = Math.max(0, totalNeededToClose - currentBags)
    // Si todavía hay champurrado caliente en olla (> 0.12B), exigir déficit neto >= 0.55B (~11 vasos) para no abrir bolsa innecesaria.
    // Si la olla ya se quedó prácticamente vacía (<= 0.12B) y aún faltan > 75 min para cerrar, basta >= 0.40B (~8 vasos) para no quedar 1.5h sin producto.
    const effectiveClosingMinDeficit =
      currentBags <= 0.12 ? 0.40 : CHAMPURRADO_CLOSING_MIN_DEFICIT_BAGS

    if (
      (minutesToClose <= hardBrakeCutoff && !hasUrgentBulkShortfall) ||
      netDeficitToClose < effectiveClosingMinDeficit
    ) {
      return withTwoPotMeta({
        potLevel,
        activeCalibrationButton,
        potFillPercentVisual,
        freshnessState,
        freshnessRemainingMin,
        isBoiling: false,
        boilingBags: 1,
        remainingSec: 0,
        visualMode: 'SAFE_GREEN',
        recommendedBags: 0,
        lockedBagOptions: closingLockedOptions,
        unackedBulkBoxes,
        unackedBulkOrderLabel,
        isMorningOpeningBatch: false,
        isColdWeatherBoosted,
        isRushBoosted,
        alertReason: 'NONE',
        shouldTriggerAlert: false,
        isClosingWindow: true,
        isHardCloseBrake: true,
      })
    }

    const shouldPrepLastBagNow =
      hasUrgentBulkShortfall ||
      potLevel === 'EMPTY' ||
      potLevel === 'ALMOST_EMPTY' ||
      (potLevel === 'LOW' && currentBags <= 0.65) ||
      runwayMinutes <= leadTimeMin + CHAMPURRADO_PRE_ALERT_WINDOW_MIN

    if (shouldPrepLastBagNow) {
      const closingBags = chooseClosingBatchBags(currentBags, netDeficitToClose)
      return withTwoPotMeta({
        potLevel,
        activeCalibrationButton,
        potFillPercentVisual,
        freshnessState,
        freshnessRemainingMin,
        isBoiling: false,
        boilingBags: closingBags,
        remainingSec: 0,
        visualMode: 'CLOSING_LAST_BAG',
        recommendedBags: closingBags,
        lockedBagOptions: closingLockedOptions,
        unackedBulkBoxes,
        unackedBulkOrderLabel,
        isMorningOpeningBatch: false,
        isColdWeatherBoosted,
        isRushBoosted,
        alertReason: unackedBulkBoxes > 0 ? 'BULK_ORDER' : 'CLOSING_LAST',
        shouldTriggerAlert: true,
        isClosingWindow: true,
        isHardCloseBrake: false,
      })
    }

    return withTwoPotMeta({
      potLevel,
      activeCalibrationButton,
      potFillPercentVisual,
      freshnessState,
      freshnessRemainingMin,
      isBoiling: false,
      boilingBags: 1,
      remainingSec: 0,
      visualMode: 'SAFE_GREEN',
      recommendedBags: 0,
      lockedBagOptions: closingLockedOptions,
      unackedBulkBoxes,
      unackedBulkOrderLabel,
      isMorningOpeningBatch: false,
      isColdWeatherBoosted,
      isRushBoosted,
      alertReason: 'NONE',
      shouldTriggerAlert: false,
      isClosingWindow: true,
      isHardCloseBrake: false,
    })
  }

  // ==========================================================================
  // PRIORIDAD D: Arranque Matutino al Abrir (`>= 1 Bolsa`, escalando con clima frío y tope 6h)
  // ==========================================================================
  if (isMorningFirstPotPending) {
    const openBatch = chooseMorningOpeningBags()
    const isUrgentOpen = minutesToOpen === null || minutesToOpen <= leadTimeMin
    return withTwoPotMeta({
      potLevel,
      activeCalibrationButton,
      potFillPercentVisual,
      freshnessState,
      freshnessRemainingMin,
      isBoiling: false,
      boilingBags: openBatch,
      remainingSec: 0,
      visualMode: isUrgentOpen ? 'URGENT_RED' : 'PREP_AMBER',
      recommendedBags: openBatch,
      lockedBagOptions: baseLockedByCapacity,
      unackedBulkBoxes,
      unackedBulkOrderLabel,
      isMorningOpeningBatch: true,
      isColdWeatherBoosted,
      isRushBoosted,
      alertReason: 'MORNING_OPEN',
      shouldTriggerAlert: true,
      isClosingWindow: false,
      isHardCloseBrake: false,
    })
  }

  // ==========================================================================
  // PRIORIDAD E: Operación Regular y Horas Pico (Nivel + Rush + Clima + Pedidos Grandes)
  // ==========================================================================
  if (isNearClosingApproach && sumBaseHistBags > 0 && closeShiftMin !== null) {
    const netNeededUntilClose =
      Math.max(remainingCurveToClose, bulkFloorDemand) + POT_UNUSABLE_HEEL_BAGS - currentBags
    if (
      !hasUrgentBulkShortfall &&
      potLevel !== 'EMPTY' &&
      potLevel !== 'ALMOST_EMPTY' &&
      netNeededUntilClose < CHAMPURRADO_CLOSING_MIN_DEFICIT_BAGS
    ) {
      return withTwoPotMeta({
        potLevel,
        activeCalibrationButton,
        potFillPercentVisual,
        freshnessState,
        freshnessRemainingMin,
        isBoiling: false,
        boilingBags: 1,
        remainingSec: 0,
        visualMode: 'SAFE_GREEN',
        recommendedBags: 0,
        lockedBagOptions: baseLockedByCapacity,
        unackedBulkBoxes,
        unackedBulkOrderLabel,
        isMorningOpeningBatch: false,
        isColdWeatherBoosted,
        isRushBoosted,
        alertReason: 'NONE',
        shouldTriggerAlert: false,
        isClosingWindow: false,
        isHardCloseBrake: false,
      })
    }
  }

  const hasMeaningfulUpcomingDemand = demand90m >= 0.15 || demand30m >= 0.05 || sumBaseHistBags === 0
  const normalBatch = chooseNormalBatchBags(false)

  const resolveActiveReason = (): ChampurradoAlertReason => {
    if (unackedBulkBoxes >= 1) return 'BULK_ORDER'
    if (
      (isRushBoosted || isColdWeatherBoosted) &&
      potLevel !== 'EMPTY' &&
      potLevel !== 'ALMOST_EMPTY' &&
      potLevel !== 'LOW'
    ) {
      return 'RUSH_OR_COLD'
    }
    return 'LOW_LEVEL'
  }

  const isUrgentRed =
    potLevel === 'EMPTY' ||
    potLevel === 'ALMOST_EMPTY' ||
    (unackedBulkBoxes >= 1 && currentBags < unackedBulkBoxes * BAGS_PER_96OZ_BOX + 0.25) ||
    (hasMeaningfulUpcomingDemand && sumBaseHistBags > 0 && runwayMinutes <= leadTimeMin)

  if (isUrgentRed) {
    return withTwoPotMeta({
      potLevel,
      activeCalibrationButton,
      potFillPercentVisual,
      freshnessState,
      freshnessRemainingMin,
      isBoiling: false,
      boilingBags: normalBatch,
      remainingSec: 0,
      visualMode: 'URGENT_RED',
      recommendedBags: normalBatch,
      lockedBagOptions: baseLockedByCapacity,
      unackedBulkBoxes,
      unackedBulkOrderLabel,
      isMorningOpeningBatch: false,
      isColdWeatherBoosted,
      isRushBoosted,
      alertReason: resolveActiveReason(),
      shouldTriggerAlert: true,
      isClosingWindow: false,
      isHardCloseBrake: false,
    })
  }

  const isPrepAmber =
    (potLevel === 'LOW' && (sumBaseHistBags === 0 || currentBags <= 0.75)) ||
    hasUrgentBulkShortfall ||
    (hasMeaningfulUpcomingDemand &&
      sumBaseHistBags > 0 &&
      runwayMinutes <= leadTimeMin + CHAMPURRADO_PRE_ALERT_WINDOW_MIN)

  if (isPrepAmber) {
    return withTwoPotMeta({
      potLevel,
      activeCalibrationButton,
      potFillPercentVisual,
      freshnessState,
      freshnessRemainingMin,
      isBoiling: false,
      boilingBags: normalBatch,
      remainingSec: 0,
      visualMode: 'PREP_AMBER',
      recommendedBags: normalBatch,
      lockedBagOptions: baseLockedByCapacity,
      unackedBulkBoxes,
      unackedBulkOrderLabel,
      isMorningOpeningBatch: false,
      isColdWeatherBoosted,
      isRushBoosted,
      alertReason: resolveActiveReason(),
      shouldTriggerAlert: true,
      isClosingWindow: false,
      isHardCloseBrake: false,
    })
  }

  return withTwoPotMeta({
    potLevel,
    activeCalibrationButton,
    potFillPercentVisual,
    freshnessState,
    freshnessRemainingMin,
    isBoiling: false,
    boilingBags: 1,
    remainingSec: 0,
    visualMode: 'SAFE_GREEN',
    recommendedBags: 0,
    lockedBagOptions: baseLockedByCapacity,
    unackedBulkBoxes,
    unackedBulkOrderLabel,
    isMorningOpeningBatch: false,
    isColdWeatherBoosted,
    isRushBoosted,
    alertReason: 'NONE',
    shouldTriggerAlert: false,
    isClosingWindow: false,
    isHardCloseBrake: false,
  })
}
