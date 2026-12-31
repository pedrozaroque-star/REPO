'use client'

/**
 * @module components/preparador/ChampurradoVisualControl
 * @description Interfaz 100% visual de Cocina Industrial ("El Dibujo es el Protagonista") para el
 *   control anticipado, vida útil máxima de `6 horas` (FIFO) y preparación de Champurrado en la Tableta
 *   Trasera (`/inventory/preparador/bodega`, Samsung Galaxy Tab S10 FE `1024×640` / `1152×720` `16:10`
 *   y `1920×1080` a ancho completo), sincronizada 1:1 con el Cronómetro `#3 Champurrado`.
 *
 * @businessRules
 * - **Cero Medias Bolsas (`1 | 2 | 3` Enteras Exclusivamente)**:
 *   Las bolsas de Champurrado Mix (`SKU 037W`) vienen selladas de `1 Galón` (`128 fl oz`), por lo que
 *   jamás se preparan medios: las opciones físicas son exclusivamente `1 BOLSA`, `2 BOLSAS` o `3 BOLSAS`
 *   con proporción `1:1` de Galones de Agua. Al abrir por la mañana siempre se arranca con al menos
 *   `1 Bolsa` (subiendo con clima frío/lluvia `❄️ CLIMA FRÍO · SUBE PREPARACIÓN` o rush real de tickets
 *   `⚡ RUSH ACTIVO · SUBE PREPARACIÓN`), y al cierre el freno anti-merma limita a `1 BOLSA + 1 GALÓN`
 *   (`Solo 1 bolsa para no tirar`, bloqueando `2` y `3`) o `NO PREPARAR MÁS` cuando ya alcanza hasta cerrar.
 * - **Vida Útil Máxima de `6 Horas` (Cola FIFO y Continuidad sin Desabasto)**:
 *   El pie del pedestal de `OLLA ACTUAL` informa en tiempo real la frescura física del lote en servicio
 *   (`🟢 FRESCA · 4H 20M`, `⏰ VENCE EN 25 MIN` a los `<= 30 min` previos a cumplir 6h para hervir relevo
 *   a tiempo, o `🚫 PASÓ DE 6H · TIRAR` al cumplir 6 horas habilitando el botón táctil de 1 toque
 *   `🗑️ YA TIRÉ LA OLLA VIEJA`).
 * - **Cero Decimales, Cero Porcentajes (`%`), Cero Tablas y Cero Palabra `"vasos"`**:
 *   Toda la matemática predictiva (`evaluateChampurradoVisualDirective`) corre internamente y se presenta
 *   con escala tipográfica de cartel de cocina (`clamp(...)`) legible a 3 metros de distancia y layout
 *   elástico (`flex-1 min-h-0`, `w-full`) que aprovecha el 100% del ancho sin recortar controles.
 * - Estética Día **Warm Ceramic** por defecto (`#F3EFE7` / `#FFFFFF` / `#FAF8F4` / `#D8D0C2` + labio `#BFB5A3`)
 *   con soporte limpio para Noche **Comal Graphite** (`dark:*`), 100% bilingüe ES/EN (`champurradoMaestro.*`)
 *   y `<SurpriseLoader size="sm" />` transparente durante cargas iniciales.
 *
 * @dataFlow
 * - `ChampurradoVisualDirective` (`@/lib/champurrado-control`) -> `ChampurradoMiniPrepCard` (cuadrícula 6 preparaciones)
 *   y `ChampurradoMasterPanel` (pestaña Champurrado) <-> `BeanCookingTimerTFS4` (Canal `T3`) & `/api/preparador/champurrado`.
 *
 * @notes
 * - Usa `useId()` en todos los `<linearGradient>` y `<clipPath>` SVG para evitar colisiones de IDs en DOM
 *   cuando coexisten múltiples bolsas, garrafas u ollas simultáneamente en Chrome Android / Safari iPad.
 * - FIX (2026-12-29, P1.8c): Calibración responsiva real a `1024×640` / `1152×720` (Samsung Galaxy Tab S10 FE):
 *   evita recorte horizontal de `3 BOLSAS`/`3 GALLONS` (`whitespace-nowrap` eliminado + escala `clamp`),
 *   habilita `overflow-y-auto` de seguridad ante banners simultáneos y corrige el pill `CIERRE · NO MÁS` en `SAFE_GREEN`.
 * - [2026-12-30] Modo `2 OLLAS` Drive-Thru (`ChampurradoDualPotSvg`): dibuja 2 ollas comerciales lado a lado
 *   (`OLLA 1` servicio / `OLLA 2` reserva) con niveles y relojes FIFO 6h independientes + botón táctil `2 Ollas`
 *   junto a `Tiempos` (exclusivo `hasDriveThru`, confirmación inline al bajar de 2 a 1 con Olla 2 con producto).
 */

import React, { useEffect, useId, useState } from 'react'
import {
  Ban,
  BellOff,
  BellRing,
  Check,
  Clock,
  Flame,
  Loader2,
  Lock,
  Moon,
  Package,
  Play,
  Snowflake,
  Sun,
  Trash2,
  Zap,
} from 'lucide-react'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'
import { useKitchenTapGuard } from '@/lib/kitchen-touch'
import {
  CHAMPURRADO_BAG_OPTIONS,
  type ChampurradoBagBatchOption,
  type ChampurradoCalibratableLevel,
  type ChampurradoFreshnessState,
  type ChampurradoPotLevel,
  type ChampurradoVisualDirective,
} from '@/lib/champurrado-control'

export type ChampurradoCalibrationTargetPot = 0 | 1 | 2

export interface ChampurradoMasterPanelProps {
  directive: ChampurradoVisualDirective
  selectedBags: ChampurradoBagBatchOption
  onSelectBags: (bags: ChampurradoBagBatchOption) => void
  onStartBoiling: (bags: ChampurradoBagBatchOption) => void | Promise<void>
  onCalibrateLevel: (
    level: ChampurradoCalibratableLevel,
    targetPot?: ChampurradoCalibrationTargetPot
  ) => void | Promise<void>
  /** Olla seleccionada opcionalmente de forma controlada (`1`=Olla 1, `2`=Olla 2, `0`=Ambas). */
  selectedPotTarget?: ChampurradoCalibrationTargetPot
  onDiscardExpiredPot?: () => void | Promise<void>
  onAckBulkOrder?: () => void | Promise<void>
  timerDurationMin?: number
  /** Minutos configurados por tienda para cada cantidad entera de bolsas (`1 | 2 | 3`). */
  bagTimerMinutes?: Record<ChampurradoBagBatchOption, number>
  /** Abre el modal sencillo de ajuste de tiempos `1 / 2 / 3 Bolsas` directo en la tableta. */
  onOpenAdjustTimes?: () => void
  /** `true` exclusivamente en sucursales con Drive-Thru (`stores.has_drive_thru === true`). */
  hasDriveThru?: boolean
  /** Activa o desactiva el modo persistente de `2 OLLAS` (`SET_POT_CAPACITY` 6 vs 3). */
  onToggleTwoPots?: (nextTwoPots: boolean) => void | Promise<void>
  /** Alarma sonora/visual activa de poner Champurrado en Cronómetro #3. */
  alarmActive?: boolean
  alarmUrgent?: boolean
  alarmSnoozed?: boolean
  alarmSnoozeRemainingMin?: number
  onSnoozeAlarm?: () => void
  onResumeAlarm?: () => void
  loading?: boolean
  mutating?: boolean
  className?: string
}

const GLOVE_LEVEL_BUTTONS: Array<{
  level: ChampurradoCalibratableLevel
  labelKey: string
}> = [
  { level: 'FULL', labelKey: 'champurradoMaestro.gloveBtnFull' },
  { level: 'THREE_QUARTERS', labelKey: 'champurradoMaestro.gloveBtnThreeQuarters' },
  { level: 'HALF', labelKey: 'champurradoMaestro.gloveBtnHalf' },
  { level: 'LOW', labelKey: 'champurradoMaestro.gloveBtnLow' },
  { level: 'EMPTY', labelKey: 'champurradoMaestro.gloveBtnEmpty' },
]

function formatIntegerCountdownMmSs(totalSec: number): string {
  const safe = Number.isFinite(totalSec) ? Math.max(0, Math.floor(totalSec)) : 0
  const mins = Math.floor(safe / 60)
  const secs = safe % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

function getPotBadgeKey(
  potLevel: ChampurradoPotLevel,
  isBoiling: boolean,
  isExpired6h: boolean
): string {
  if (isBoiling) return 'champurradoMaestro.badgeOnStove'
  if (isExpired6h) return 'champurradoMaestro.tabPillExpired6h'
  switch (potLevel) {
    case 'FULL':
      return 'champurradoMaestro.badgeFull'
    case 'THREE_QUARTERS':
      return 'champurradoMaestro.badgeThreeQuarters'
    case 'HALF':
      return 'champurradoMaestro.badgeHalf'
    case 'LOW':
      return 'champurradoMaestro.badgeLow'
    case 'ALMOST_EMPTY':
      return 'champurradoMaestro.badgeAlmostEmpty'
    case 'EMPTY':
      return 'champurradoMaestro.badgeEmpty'
  }
}

function getPotBadgePalette(
  potLevel: ChampurradoPotLevel,
  isBoiling: boolean,
  isExpired6h: boolean,
  isExpiringSoon: boolean
): { bg: string; border: string; text: string } {
  if (isBoiling) {
    return { bg: '#E8F0FE', border: '#2563EB', text: '#1E3A8A' }
  }
  if (isExpired6h || potLevel === 'EMPTY') {
    return { bg: '#FDECE8', border: '#C8371A', text: '#9A2711' }
  }
  if (isExpiringSoon || potLevel === 'LOW' || potLevel === 'ALMOST_EMPTY') {
    return { bg: '#FEF3C7', border: '#D97706', text: '#92400E' }
  }
  return { bg: '#E6F4EA', border: '#15803D', text: '#14532D' }
}

/**
 * Formatea en enteros estrictos (`0` decimales, `0` `%`) el chip de frescura de 6 horas bajo la Gran Olla.
 */
function formatFreshBucketText(
  remainingMinRaw: number,
  t: (key: string, params?: Record<string, string | number>) => string
): string {
  const safeMins = Math.max(1, Math.min(360, Math.round(Number(remainingMinRaw) || 360)))
  const hours = Math.floor(safeMins / 60)
  const mins = safeMins % 60
  if (hours >= 1 && mins >= 1) {
    return t('champurradoMaestro.freshPillHoursMins', { hours, mins })
  }
  if (hours >= 1) {
    return t('champurradoMaestro.freshPillHoursOnly', { hours })
  }
  return t('champurradoMaestro.freshPillMinsOnly', { mins })
}

/**
 * SVG A — Gran Olla Champurradera Comercial de Acero Inoxidable con asas laterales,
 * marcas grandes legibles (`LLENA`, `¾`, `MEDIA`, `POCA` sin solapar el badge central),
 * líquido chocolate caliente y flamas vivas + vapor cuando `directive.isBoiling === true`.
 */
function getCompactPotBadgeKey(
  potLevel: ChampurradoPotLevel,
  isBoiling: boolean,
  isExpired6h: boolean
): string {
  if (isBoiling) return 'champurradoMaestro.potStoveShort'
  if (isExpired6h) return 'champurradoMaestro.potExpiredShort'
  switch (potLevel) {
    case 'FULL':
      return 'champurradoMaestro.badgeFull'
    case 'THREE_QUARTERS':
      return 'champurradoMaestro.potBadgeThreeQShort'
    case 'HALF':
      return 'champurradoMaestro.potBadgeMediaShort'
    case 'LOW':
      return 'champurradoMaestro.potBadgePocaShort'
    case 'ALMOST_EMPTY':
      return 'champurradoMaestro.potBadgeAlmostShort'
    case 'EMPTY':
      return 'champurradoMaestro.potEmptyShort'
  }
}

function formatCompactPotFreshText(
  freshnessState: ChampurradoFreshnessState,
  remainingMinRaw: number,
  isBoiling: boolean,
  t: (key: string, params?: Record<string, string | number>) => string
): string {
  if (freshnessState === 'EXPIRED_6H') return t('champurradoMaestro.potExpiredShort')
  if (isBoiling) return t('champurradoMaestro.potStoveShort')
  if (freshnessState === 'EXPIRING_SOON') {
    const mins = Math.max(1, Math.min(360, Math.round(Number(remainingMinRaw) || 1)))
    return t('champurradoMaestro.potSoonShort', { mins })
  }
  if (freshnessState === 'FRESH') {
    const safeMins = Math.max(1, Math.min(360, Math.round(Number(remainingMinRaw) || 360)))
    const hours = Math.floor(safeMins / 60)
    const mins = safeMins % 60
    if (hours >= 1 && mins >= 1) return t('champurradoMaestro.potFreshHMShort', { hours, mins })
    if (hours >= 1) return t('champurradoMaestro.potFreshHShort', { hours })
    return t('champurradoMaestro.potFreshMShort', { mins })
  }
  return t('champurradoMaestro.potEmptyShort')
}

function DualPotsMiniIcon({ className = 'w-4 h-3.5 shrink-0' }: { className?: string }) {
  return (
    <svg viewBox="0 0 28 20" fill="none" xmlns="http://www.w3.org/2000/svg" className={className} aria-hidden="true">
      <rect x="2" y="5" width="10" height="12" rx="2" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="2" />
      <path d="M1 8H2M12 8H13" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <rect x="16" y="5" width="10" height="12" rx="2" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="2" />
      <path d="M15 8H16M26 8H27" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <rect x="3.5" y="10.5" width="7" height="5" rx="1" fill="#6E3D23" />
      <rect x="17.5" y="10.5" width="7" height="5" rx="1" fill="#6E3D23" />
    </svg>
  )
}

function SingleSteelPotSvg({
  potLevel,
  pctVisual,
  boiling,
  expired6h,
  expiringSoon,
  variant = 'hero',
  potNumberTag,
  className = '',
}: {
  potLevel: ChampurradoPotLevel
  pctVisual: number
  boiling: boolean
  expired6h: boolean
  expiringSoon: boolean
  variant?: 'hero' | 'dual' | 'mini'
  potNumberTag?: 1 | 2
  className?: string
}) {
  const { t } = useLanguage()
  const rawUid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const steelGradId = `champ-steel-${rawUid}`
  const liquidGradId = `champ-liquid-${rawUid}`
  const cavityClipId = `champ-clip-${rawUid}`

  const isMini = variant === 'mini'
  const isDual = variant === 'dual'

  const clampedVisualPct = Math.min(100, Math.max(0, Math.round(Number(pctVisual) || 0)))
  const cavTop = 46
  const cavBottom = 212
  const cavH = cavBottom - cavTop // 166
  const isVisuallyEmpty = potLevel === 'EMPTY' || clampedVisualPct <= 2
  const fillH = isVisuallyEmpty ? 0 : Math.max(18, Math.round((cavH * clampedVisualPct) / 100))
  const fillTop = cavBottom - fillH

  const badgeLabel = t(
    isDual
      ? getCompactPotBadgeKey(potLevel, boiling, expired6h)
      : getPotBadgeKey(potLevel, boiling, expired6h)
  )
  const badgeColors = getPotBadgePalette(potLevel, boiling, expired6h, expiringSoon)

  const width = isMini ? 78 : isDual ? 132 : 232
  const height = isMini ? 92 : isDual ? 156 : 274

  return (
    <svg
      width={width}
      height={height}
      viewBox="0 0 220 260"
      xmlns="http://www.w3.org/2000/svg"
      className={`select-none shrink-0 ${className}`}
      role="img"
      aria-label={potNumberTag ? `${t(potNumberTag === 1 ? 'champurradoMaestro.pot1Label' : 'champurradoMaestro.pot2Label')}: ${badgeLabel}` : badgeLabel}
    >
      <defs>
        <linearGradient id={steelGradId} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#D4CEC3" />
          <stop offset="22%" stopColor="#F5F2EC" />
          <stop offset="78%" stopColor="#E4DFD5" />
          <stop offset="100%" stopColor="#C4BCAE" />
        </linearGradient>
        <linearGradient id={liquidGradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#844A2B" />
          <stop offset="100%" stopColor="#582E17" />
        </linearGradient>
        <clipPath id={cavityClipId}>
          <rect x="38" y="46" width="144" height="166" rx="13" />
        </clipPath>
      </defs>

      {boiling && (
        <g stroke="#B5AA96" strokeWidth="3.8" strokeLinecap="round" fill="none" opacity="0.92">
          <path d="M78 32 C72 23, 84 15, 78 6" />
          <path d="M110 30 C104 20, 116 12, 110 3" />
          <path d="M142 32 C136 23, 148 15, 142 6" />
        </g>
      )}

      <path
        d="M35 78 L16 78 C11 78, 9 82, 9 88 L9 106 C9 112, 11 116, 16 116 L35 116"
        fill="none"
        stroke="#6E665A"
        strokeWidth="7"
        strokeLinecap="round"
      />
      <path
        d="M35 78 L16 78 C11 78, 9 82, 9 88 L9 106 C9 112, 11 116, 16 116 L35 116"
        fill="none"
        stroke="#DFD9CE"
        strokeWidth="3"
        strokeLinecap="round"
      />

      <path
        d="M185 78 L204 78 C209 78, 211 82, 211 88 L211 106 C211 112, 209 116, 204 116 L185 116"
        fill="none"
        stroke="#6E665A"
        strokeWidth="7"
        strokeLinecap="round"
      />
      <path
        d="M185 78 L204 78 C209 78, 211 82, 211 88 L211 106 C211 112, 209 116, 204 116 L185 116"
        fill="none"
        stroke="#DFD9CE"
        strokeWidth="3"
        strokeLinecap="round"
      />

      <rect
        x="33"
        y="42"
        width="154"
        height="175"
        rx="17"
        fill={`url(#${steelGradId})`}
        stroke="#6E665A"
        strokeWidth="2.8"
      />
      <rect
        x="39"
        y="213"
        width="142"
        height="9"
        rx="4"
        fill="#BFB7A8"
        stroke="#6E665A"
        strokeWidth="2.2"
      />

      <rect x="38" y="46" width="144" height="166" rx="13" fill="#EFEAE0" />

      <g clipPath={`url(#${cavityClipId})`}>
        {!isVisuallyEmpty && (
          <>
            <rect
              x="38"
              y={fillTop}
              width="144"
              height={fillH + 10}
              fill={`url(#${liquidGradId})`}
              style={{ transition: 'y 360ms ease-out, height 360ms ease-out' }}
            />
            <ellipse
              cx="110"
              cy={fillTop}
              rx="73"
              ry="6.5"
              fill="#9A5B39"
              stroke="#B57450"
              strokeWidth="1.2"
              style={{ transition: 'cy 360ms ease-out' }}
            />
            {boiling && (
              <g fill="#B97B56" opacity="0.82">
                <circle cx="76" cy={fillTop + 10} r="3.5" />
                <circle cx="106" cy={fillTop + 7} r="4.5" />
                <circle cx="138" cy={fillTop + 11} r="3.5" />
                <circle cx="122" cy={fillTop + 17} r="2.8" />
              </g>
            )}
          </>
        )}
        <rect x="45" y="50" width="9" height="156" rx="4.5" fill="#FFFFFF" opacity="0.2" />
      </g>

      <rect
        x="29"
        y="36"
        width="162"
        height="11"
        rx="5.5"
        fill={`url(#${steelGradId})`}
        stroke="#6E665A"
        strokeWidth="2.5"
      />

      {!isMini && (
        <g
          fontFamily="Segoe UI, -apple-system, Arial, sans-serif"
          fontSize={isDual ? '13.5' : '12.5'}
          fontWeight="900"
          fill="#4A453E"
          style={{
            paintOrder: 'stroke',
            stroke: 'rgba(255,250,242,0.92)',
            strokeWidth: '3.6px',
            strokeLinejoin: 'round',
          }}
        >
          {!isDual && (
            <text x="44" y="65">
              {t('champurradoMaestro.markFull')}
            </text>
          )}
          <line x1="158" y1="61" x2="174" y2="61" stroke="#EBE5D8" strokeWidth="3.6" strokeLinecap="round" />
          <line x1="158" y1="61" x2="174" y2="61" stroke="#6E665A" strokeWidth="2.2" strokeLinecap="round" />

          {!isDual && (
            <text x="44" y="94">
              {t('champurradoMaestro.markThreeQuarters')}
            </text>
          )}
          <line x1="158" y1="90" x2="174" y2="90" stroke="#EBE5D8" strokeWidth="3.6" strokeLinecap="round" />
          <line x1="158" y1="90" x2="174" y2="90" stroke="#6E665A" strokeWidth="2.2" strokeLinecap="round" />

          {!isDual && (
            <text x="44" y="164">
              {t('champurradoMaestro.markHalf')}
            </text>
          )}
          <line x1="158" y1="160" x2="174" y2="160" stroke="#EBE5D8" strokeWidth="3.6" strokeLinecap="round" />
          <line x1="158" y1="160" x2="174" y2="160" stroke="#6E665A" strokeWidth="2.2" strokeLinecap="round" />

          {!isDual && (
            <text x="44" y="194">
              {t('champurradoMaestro.markLow')}
            </text>
          )}
          <line x1="158" y1="190" x2="174" y2="190" stroke="#EBE5D8" strokeWidth="3.6" strokeLinecap="round" />
          <line x1="158" y1="190" x2="174" y2="190" stroke="#6E665A" strokeWidth="2.2" strokeLinecap="round" />
        </g>
      )}

      {!isMini && (
        <g>
          <rect
            x={isDual ? '46' : '43'}
            y={isDual ? '100' : '106'}
            width={isDual ? '128' : '134'}
            height={isDual ? '46' : '36'}
            rx="11"
            fill={badgeColors.bg}
            stroke={badgeColors.border}
            strokeWidth={isDual ? '3' : '2.4'}
          />
          <text
            x="110"
            y={isDual ? '130' : '130'}
            textAnchor="middle"
            fontFamily="Segoe UI, -apple-system, Arial, sans-serif"
            fontSize={isDual ? '20' : '15.5'}
            fontWeight="900"
            fill={badgeColors.text}
          >
            {badgeLabel}
          </text>
        </g>
      )}

      {isMini && potNumberTag && (
        <g>
          <circle cx="110" cy="128" r="34" fill="#FFFFFF" fillOpacity="0.92" stroke="#6E665A" strokeWidth="5" />
          <text
            x="110"
            y="144"
            textAnchor="middle"
            fontFamily="Segoe UI, -apple-system, Arial, sans-serif"
            fontSize="44"
            fontWeight="900"
            fill="#171614"
          >
            {potNumberTag}
          </text>
        </g>
      )}

      {boiling && (
        <g>
          <rect x="46" y="223" width="128" height="4" rx="2" fill="#4B5563" />
          <path
            d="M68 256 C58 248, 60 235, 71 227 C74 235, 81 238, 78 248 C76 254, 72 256, 68 256 Z"
            fill="#EA580C"
          />
          <path
            d="M70 255 C65 250, 66 241, 72 235 C74 241, 77 244, 75 250 Z"
            fill="#FACC15"
          />
          <path
            d="M108 258 C95 248, 98 232, 111 223 C115 233, 124 237, 120 249 C118 255, 113 258, 108 258 Z"
            fill="#EA580C"
          />
          <path
            d="M110 256 C103 249, 104 238, 111 231 C114 238, 118 242, 115 251 Z"
            fill="#FDE047"
          />
          <path
            d="M148 256 C138 248, 140 235, 151 227 C154 235, 161 238, 158 248 C156 254, 152 256, 148 256 Z"
            fill="#EA580C"
          />
          <path
            d="M150 255 C145 250, 146 241, 152 235 C154 241, 157 244, 155 250 Z"
            fill="#FACC15"
          />
        </g>
      )}
    </svg>
  )
}

/**
 * SVG A — Gran Olla Champurradera Comercial de Acero Inoxidable (modo estándar `1 OLLA`).
 */
export function ChampurradoPotSvg({
  directive,
  size = 'hero',
  className = '',
}: {
  directive: ChampurradoVisualDirective
  size?: 'hero' | 'mini'
  className?: string
}) {
  return (
    <SingleSteelPotSvg
      potLevel={directive.potLevel}
      pctVisual={directive.potFillPercentVisual}
      boiling={Boolean(directive.isBoiling)}
      expired6h={directive.freshnessState === 'EXPIRED_6H'}
      expiringSoon={directive.freshnessState === 'EXPIRING_SOON'}
      variant={size}
      className={className}
    />
  )
}

/**
 * SVG A2 — Par de Ollas Comerciales lado a lado para sucursales Drive-Thru en modo `2 OLLAS`:
 * `OLLA 1` (servicio / reloj FIFO más antiguo) y `OLLA 2` (reserva / reloj FIFO nuevo).
 */
export function ChampurradoDualPotSvg({
  directive,
  size = 'hero',
  selectedPotTarget,
  onSelectPot,
  className = '',
}: {
  directive: ChampurradoVisualDirective
  size?: 'hero' | 'mini'
  selectedPotTarget?: ChampurradoCalibrationTargetPot
  onSelectPot?: (pot: 1 | 2) => void
  className?: string
}) {
  const { t } = useLanguage()
  const isMini = size === 'mini'
  const boiling = Boolean(directive.isBoiling)
  const targetPot: 1 | 2 = directive.boilingTargetPot === 2 ? 2 : 1

  const p1Level: ChampurradoPotLevel = directive.pot1Level ?? directive.potLevel
  const p2Level: ChampurradoPotLevel = directive.pot2Level ?? 'EMPTY'
  const p1Pct = directive.pot1PctVisual ?? directive.potFillPercentVisual
  const p2Pct = directive.pot2PctVisual ?? 0
  const p1Fresh: ChampurradoFreshnessState = directive.pot1FreshnessState ?? directive.freshnessState
  const p1FreshMin = directive.pot1FreshnessRemainingMin ?? directive.freshnessRemainingMin
  const p2Fresh: ChampurradoFreshnessState = directive.pot2FreshnessState ?? 'EMPTY_NO_BATCH'
  const p2FreshMin = directive.pot2FreshnessRemainingMin ?? 0

  const p1Boiling = boiling && targetPot === 1
  const p2Boiling = boiling && targetPot === 2
  const p1Expired = p1Fresh === 'EXPIRED_6H'
  const p2Expired = p2Fresh === 'EXPIRED_6H'
  const p1Soon = p1Fresh === 'EXPIRING_SOON'
  const p2Soon = p2Fresh === 'EXPIRING_SOON'

  if (isMini) {
    return (
      <div className={`inline-flex items-end gap-0.5 shrink-0 ${className}`}>
        <SingleSteelPotSvg
          potLevel={p1Level}
          pctVisual={p1Pct}
          boiling={p1Boiling}
          expired6h={p1Expired}
          expiringSoon={p1Soon}
          variant="mini"
          potNumberTag={1}
          className="w-[48px] h-[57px] lg:w-[58px] lg:h-[69px] 2xl:w-[70px] 2xl:h-[83px]"
        />
        <SingleSteelPotSvg
          potLevel={p2Level}
          pctVisual={p2Pct}
          boiling={p2Boiling}
          expired6h={p2Expired}
          expiringSoon={p2Soon}
          variant="mini"
          potNumberTag={2}
          className="w-[48px] h-[57px] lg:w-[58px] lg:h-[69px] 2xl:w-[70px] 2xl:h-[83px]"
        />
      </div>
    )
  }

  const getChipTone = (fresh: ChampurradoFreshnessState, isPotBoiling: boolean) => {
    if (fresh === 'EXPIRED_6H') {
      return {
        chip: 'bg-[#FDECE8] border-[#E7B5AA] text-[#9A2711] dark:bg-[#3A1614] dark:border-[#7F1D1D] dark:text-[#FCA5A5]',
        dot: 'bg-[#C8371A]',
      }
    }
    if (isPotBoiling) {
      return {
        chip: 'bg-[#E8F0FE] border-[#93C5FD] text-[#1E3A8A] dark:bg-[#142442] dark:border-[#1D4ED8] dark:text-[#93C5FD]',
        dot: 'bg-[#2563EB] animate-pulse',
      }
    }
    if (fresh === 'EXPIRING_SOON') {
      return {
        chip: 'bg-[#FEF3C7] border-[#E5B84B] text-[#92400E] dark:bg-[#33230B] dark:border-[#6E4912] dark:text-[#FCD34D]',
        dot: 'bg-[#D97706]',
      }
    }
    if (fresh === 'FRESH') {
      return {
        chip: 'bg-[#E6F4EA] border-[#B7DFC2] text-[#14532D] dark:bg-[#122E1F] dark:border-[#1E4D33] dark:text-[#86EFAC]',
        dot: 'bg-[#15803D] dark:bg-[#22C55E]',
      }
    }
    return {
      chip: 'bg-[#F5F2EB] border-[#D8D0C2] text-[#5C574F] dark:bg-[#1C1F26] dark:border-[#343944] dark:text-[#9CA3AF]',
      dot: 'bg-[#9CA3AF]',
    }
  }

  const pots = [
    {
      num: 1 as const,
      label: t('champurradoMaestro.pot1Label'),
      level: p1Level,
      pct: p1Pct,
      boiling: p1Boiling,
      fresh: p1Fresh,
      freshMin: p1FreshMin,
      expired: p1Expired,
      soon: p1Soon,
    },
    {
      num: 2 as const,
      label: t('champurradoMaestro.pot2Label'),
      level: p2Level,
      pct: p2Pct,
      boiling: p2Boiling,
      fresh: p2Fresh,
      freshMin: p2FreshMin,
      expired: p2Expired,
      soon: p2Soon,
    },
  ]

  return (
    <div className={`w-full flex-1 min-h-0 flex flex-col justify-center gap-2 ${className}`}>
      <div className="w-full grid grid-cols-2 gap-1.5 lg:gap-2 items-center">
        {pots.map((pot) => {
          const tone = getChipTone(pot.fresh, pot.boiling)
          const footerLabel = formatCompactPotFreshText(pot.fresh, pot.freshMin, pot.boiling, t)
          const isSelected =
            selectedPotTarget === 0 || selectedPotTarget === pot.num
          const interactiveClass = onSelectPot
            ? `cursor-pointer touch-manipulation active:scale-[0.98] transition-all rounded-xl p-1 border-2 ${
                isSelected
                  ? 'border-[#2563EB] bg-[#EFF6FF] dark:bg-[#142442]/65 dark:border-[#3B82F6] shadow-xs'
                  : 'border-transparent hover:border-[#D8D0C2] hover:bg-[#FAF8F4] dark:hover:border-[#343944] dark:hover:bg-[#1B1E24]'
              }`
            : 'p-1'
          const inner = (
            <>
              <span
                style={{ fontSize: 'clamp(0.68rem, 0.9vw, 0.94rem)' }}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border font-black uppercase tracking-wide leading-none shrink-0 ${
                  onSelectPot && isSelected
                    ? 'bg-[#2563EB] border-[#1D4ED8] text-white'
                    : 'bg-[#F5F2EB] dark:bg-[#1C1F26] border-[#E5DED0] dark:border-[#2C3038] text-[#4A453E] dark:text-[#E5E7EB]'
                }`}
              >
                {onSelectPot && isSelected ? (
                  <Check className="w-3 h-3 stroke-[3] shrink-0" />
                ) : (
                  <span className={`w-2 h-2 rounded-full shrink-0 ${tone.dot}`} />
                )}
                <span>{pot.label}</span>
              </span>
              <div className="w-full aspect-[220/260] max-h-[195px] xl:max-h-[235px] 2xl:max-h-[290px] flex items-center justify-center">
                <SingleSteelPotSvg
                  potLevel={pot.level}
                  pctVisual={pot.pct}
                  boiling={pot.boiling}
                  expired6h={pot.expired}
                  expiringSoon={pot.soon}
                  variant="dual"
                  className="w-full h-full max-w-full max-h-full"
                />
              </div>
              <span
                style={{ fontSize: 'clamp(0.68rem, 0.86vw, 0.9rem)' }}
                className={`w-full px-1 py-1 rounded-lg border font-black uppercase tracking-tight text-center leading-none truncate shrink-0 ${tone.chip}`}
              >
                {footerLabel}
              </span>
            </>
          )
          return onSelectPot ? (
            <button
              key={pot.num}
              type="button"
              aria-pressed={isSelected}
              aria-label={t('champurradoMaestro.tapPotToSelectAria', { pot: pot.label })}
              onClick={() => onSelectPot(pot.num)}
              className={`min-w-0 flex flex-col items-center justify-center gap-1.5 ${interactiveClass}`}
            >
              {inner}
            </button>
          ) : (
            <div key={pot.num} className={`min-w-0 flex flex-col items-center justify-center gap-1.5 ${interactiveClass}`}>
              {inner}
            </div>
          )
        })}
      </div>
      <div aria-hidden="true" className="h-[3px] w-full rounded-full bg-[#D8D0C2] dark:bg-[#2C3038] shrink-0" />
    </div>
  )
}

/**
 * SVG B — Bolsa sellada de 1 Galón de Champurrado Mix (`MIX`).
 */
export function ChampurradoBagSvg({
  className = 'w-[64px] h-[86px]',
}: {
  className?: string
}) {
  const { t } = useLanguage()
  const markText = t('champurradoMaestro.svgBagMixLabel')

  return (
    <svg
      width={66}
      height={90}
      viewBox="0 0 60 82"
      xmlns="http://www.w3.org/2000/svg"
      className={`select-none shrink-0 ${className}`}
      aria-hidden="true"
    >
      <rect
        x="6"
        y="7"
        width="48"
        height="68"
        rx="8"
        fill="#6E3D23"
        stroke="#462514"
        strokeWidth="2.4"
      />
      <rect x="8" y="4" width="44" height="6" rx="2" fill="#522B17" stroke="#462514" strokeWidth="1.8" />
      <rect x="8" y="72" width="44" height="6" rx="2" fill="#522B17" stroke="#462514" strokeWidth="1.8" />
      <rect x="11" y="20" width="38" height="40" rx="5" fill="#FAF5EC" stroke="#D8C8B0" strokeWidth="1.5" />
      <rect x="11" y="20" width="38" height="10" rx="3" fill="#C8371A" />
      <text
        x="30"
        y="48"
        textAnchor="middle"
        fontFamily="Segoe UI, -apple-system, Arial, sans-serif"
        fontSize="13.5"
        fontWeight="900"
        fill="#462514"
      >
        {markText}
      </text>
    </svg>
  )
}

/**
 * SVG C — Garrafa / Galón azul entero de Agua (`1 Galón`).
 */
export function WaterGallonJugSvg({
  className = 'w-[64px] h-[86px]',
}: {
  className?: string
}) {
  const rawUid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const jugClipId = `water-jug-clip-${rawUid}`

  return (
    <svg
      width={66}
      height={90}
      viewBox="0 0 60 82"
      xmlns="http://www.w3.org/2000/svg"
      className={`select-none shrink-0 ${className}`}
      aria-hidden="true"
    >
      <defs>
        <clipPath id={jugClipId}>
          <path d="M18 16 L36 16 L42 25 L50 28 C53 30, 54 33, 54 37 L54 68 C54 73, 50 77, 45 77 L15 77 C10 77, 6 73, 6 68 L6 34 C6 28, 12 23, 18 16 Z" />
        </clipPath>
      </defs>

      <path
        d="M18 16 L36 16 L42 25 L50 28 C53 30, 54 33, 54 37 L54 68 C54 73, 50 77, 45 77 L15 77 C10 77, 6 73, 6 68 L6 34 C6 28, 12 23, 18 16 Z"
        fill="#E6F4FE"
      />

      <g clipPath={`url(#${jugClipId})`}>
        <rect x="5" y="27" width="50" height="52" fill="#3B82F6" />
        <ellipse cx="30" cy="27" rx="25" ry="3.5" fill="#60A5FA" />
      </g>

      <path
        d="M18 16 L36 16 L42 25 L50 28 C53 30, 54 33, 54 37 L54 68 C54 73, 50 77, 45 77 L15 77 C10 77, 6 73, 6 68 L6 34 C6 28, 12 23, 18 16 Z"
        fill="none"
        stroke="#1D4ED8"
        strokeWidth="2.3"
      />

      {/* Asa moldeada superior derecha */}
      <path
        d="M41 28 L47 30 C48.5 31, 49 33, 49 36 L49 43 C49 45, 47 46, 45 45 L41 43 Z"
        fill="#FFFFFF"
        stroke="#1D4ED8"
        strokeWidth="2"
      />

      <rect x="19" y="10" width="16" height="6" rx="1.5" fill="#93C5FD" stroke="#1D4ED8" strokeWidth="1.8" />
      <rect x="17" y="4" width="20" height="7" rx="2.5" fill="#1D4ED8" />

      <path
        d="M28 42 C28 42, 21 51, 21 56 C21 60, 24.1 63, 28 63 C31.9 63, 35 60, 35 56 C35 51, 28 42, 28 42 Z"
        fill="#FFFFFF"
        opacity="0.93"
      />
    </svg>
  )
}

/**
 * Tarjeta interactiva para la cuadrícula `6 PREPARACIONES` (Escena 1):
 * Mini-Olla SVG grande + nivel/frescura 6h con peso visual de cartel + pie `Ver olla y receta ↗`.
 */
export function ChampurradoMiniPrepCard({
  directive,
  onOpenMaster,
  className = '',
}: {
  directive: ChampurradoVisualDirective
  onOpenMaster: () => void
  className?: string
}) {
  const { t } = useLanguage()
  const { bindInstantTap } = useKitchenTapGuard()

  const mode = directive.visualMode
  const isExpired6h = directive.freshnessState === 'EXPIRED_6H'
  const isExpiringSoon = directive.freshnessState === 'EXPIRING_SOON'
  const levelLabel = t(getPotBadgeKey(directive.potLevel, directive.isBoiling, false))

  let pillText = t('champurradoMaestro.miniPillGood')
  let pillClass =
    'bg-[#E6F4EA] border-[#B7DFC2] text-[#14532D] dark:bg-[#122E1F] dark:border-[#1E4D33] dark:text-[#86EFAC]'
  let subText =
    directive.isHardCloseBrake || directive.isClosingWindow
      ? t('champurradoMaestro.doNotPrepMoreClosing')
      : directive.freshnessState === 'FRESH'
        ? formatFreshBucketText(directive.freshnessRemainingMin, t)
        : t('champurradoMaestro.miniSubDoNotPrep')
  let subClass = 'text-[#15803D] dark:text-[#86EFAC]'
  let accentHex = '#D97706'

  if (isExpired6h) {
    pillText = t('champurradoMaestro.tabPillExpired6h')
    pillClass =
      'bg-[#FDECE8] border-[#E7B5AA] text-[#9A2711] dark:bg-[#3A1614] dark:border-[#7F1D1D] dark:text-[#FCA5A5]'
    subText = t('champurradoMaestro.expired6hPotPill')
    subClass = 'text-[#C8371A] dark:text-[#FCA5A5]'
    accentHex = '#C8371A'
  } else if (mode === 'BOILING_BLUE') {
    pillText = t('champurradoMaestro.miniPillBoiling')
    pillClass =
      'bg-[#E8F0FE] border-[#93C5FD] text-[#1E3A8A] dark:bg-[#142442] dark:border-[#1D4ED8] dark:text-[#93C5FD]'
    subText = t('champurradoMaestro.miniSubBoilingInT3')
    subClass = 'text-[#1D4ED8] dark:text-[#93C5FD]'
    accentHex = '#2563EB'
  } else if (isExpiringSoon) {
    const mins = Math.max(1, Math.round(Number(directive.freshnessRemainingMin) || 1))
    pillText = t('champurradoMaestro.tabPillExpiring6h')
    pillClass =
      'bg-[#FEF3C7] border-[#E5B84B] text-[#92400E] dark:bg-[#33230B] dark:border-[#6E4912] dark:text-[#FCD34D]'
    subText = t('champurradoMaestro.expiringSoonPotPill', { mins })
    subClass = 'text-[#B45309] dark:text-[#FCD34D]'
    accentHex = '#D97706'
  } else if (mode === 'URGENT_RED') {
    pillText = t('champurradoMaestro.miniPillUrgent')
    pillClass =
      'bg-[#FDECE8] border-[#E7B5AA] text-[#9A2711] dark:bg-[#3A1614] dark:border-[#7F1D1D] dark:text-[#FCA5A5]'
    subText = t('champurradoMaestro.miniSubPrepNow')
    subClass = 'text-[#C8371A] dark:text-[#FCA5A5]'
    accentHex = '#C8371A'
  } else if (mode === 'CLOSING_LAST_BAG') {
    pillText = t('champurradoMaestro.tabPillClosingOne')
    pillClass =
      'bg-[#FEF3C7] border-[#E5B84B] text-[#92400E] dark:bg-[#33230B] dark:border-[#6E4912] dark:text-[#FCD34D]'
    subText = t('champurradoMaestro.miniSubPrepOne')
    subClass = 'text-[#B45309] dark:text-[#FCD34D]'
    accentHex = '#B45309'
  } else if (mode === 'PREP_AMBER') {
    pillText = t('champurradoMaestro.miniPillPrep')
    pillClass =
      'bg-[#FEF3C7] border-[#E5B84B] text-[#92400E] dark:bg-[#33230B] dark:border-[#6E4912] dark:text-[#FCD34D]'
    subText = t('champurradoMaestro.miniSubPrepNow')
    subClass = 'text-[#B45309] dark:text-[#FCD34D]'
    accentHex = '#D97706'
  }

  return (
    <button
      type="button"
      {...bindInstantTap('champurrado:open-master-tile', onOpenMaster)}
      style={{ borderLeftWidth: '5px', borderLeftColor: accentHex }}
      className={`rounded-2xl border border-b-[3px] p-3 lg:p-3.5 flex flex-col justify-between min-h-[100px] xl:min-h-[124px] text-left cursor-pointer select-none touch-manipulation active:translate-y-[1px] transition-colors bg-[#FFFDF9] hover:bg-[#FAF6EE] border-[#D8C39E] border-b-[#BFA477] text-[#171614] dark:bg-[#1B1D21] dark:hover:bg-[#22252B] dark:border-[#3A3224] dark:border-b-[#090A0C] dark:text-[#F5F2EB] ${className}`}
    >
      <div className="w-full flex items-center justify-between gap-1 min-w-0">
        <span
          style={{ fontSize: 'clamp(0.68rem, 1.02vw, 1rem)' }}
          className="flex-1 font-black uppercase tracking-tight text-[#92400E] dark:text-[#FCD34D] min-w-0 truncate"
        >
          {t('champurradoMaestro.miniTitle')}
        </span>
        <span
          className={`px-1.5 py-0.5 rounded-md border text-[10px] xl:text-xs font-black uppercase whitespace-nowrap shrink-0 ${pillClass}`}
        >
          ● {pillText}
        </span>
      </div>

      {directive.isTwoPots ? (
        <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-1 my-1 min-w-0 text-center">
          <ChampurradoDualPotSvg directive={directive} size="mini" />
          <div className="min-w-0 w-full">
            <div
              style={{ fontSize: 'clamp(0.95rem, 1.28vw, 1.55rem)' }}
              className="font-black uppercase leading-[1.05] tracking-tight whitespace-nowrap truncate"
            >
              {levelLabel}
            </div>
            <div
              style={{ fontSize: 'clamp(0.72rem, 0.92vw, 1.02rem)' }}
              className={`font-extrabold leading-tight mt-0.5 whitespace-nowrap truncate ${subClass}`}
            >
              {subText}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2 my-1 min-w-0">
          <ChampurradoPotSvg
            directive={directive}
            size="mini"
            className="w-[56px] h-[66px] lg:w-[66px] lg:h-[78px] 2xl:w-[86px] 2xl:h-[100px]"
          />
          <div className="min-w-0 flex-1">
            <div
              style={{ fontSize: 'clamp(1.08rem, 1.55vw, 1.85rem)' }}
              className="font-black uppercase leading-[1.06] tracking-tight break-words"
            >
              {levelLabel}
            </div>
            <div
              style={{ fontSize: 'clamp(0.82rem, 1.04vw, 1.15rem)' }}
              className={`font-extrabold leading-snug mt-0.5 ${subClass}`}
            >
              {subText}
            </div>
          </div>
        </div>
      )}

      <div className="w-full pt-1.5 border-t border-[#EAE2D3] dark:border-[#2C3038] flex items-center justify-between text-xs lg:text-sm font-black text-[#B45309] dark:text-[#FCD34D]">
        <span className="truncate">{t('champurradoMaestro.openRecipeHint')}</span>
        <span aria-hidden="true" className="text-base leading-none">
          ↗
        </span>
      </div>
    </button>
  )
}

/**
 * Panel Maestro Visual de Champurrado (Escala Cartel de Cocina + Vida Útil 6 Horas FIFO):
 * Gran Olla Comercial SVG con chip vivo de frescura 6h + Receta Ilustrada Entera (`1, 2 o 3 Bolsas + Galones 1:1`) +
 * Botón táctil 1-Toque para tirar olla vencida + Conexión 1-Toque con Cronómetro `#3` + 5 Botones con Guante.
 */
export function ChampurradoMasterPanel({
  directive,
  selectedBags,
  onSelectBags,
  onStartBoiling,
  onCalibrateLevel,
  selectedPotTarget: controlledPotTarget,
  onDiscardExpiredPot,
  onAckBulkOrder,
  timerDurationMin = 15,
  bagTimerMinutes,
  onOpenAdjustTimes,
  hasDriveThru = false,
  onToggleTwoPots,
  alarmActive = false,
  alarmUrgent = false,
  alarmSnoozed = false,
  alarmSnoozeRemainingMin = 0,
  onSnoozeAlarm,
  onResumeAlarm,
  loading = false,
  mutating = false,
  className = '',
}: ChampurradoMasterPanelProps) {
  const { t } = useLanguage()
  const { bindInstantTap } = useKitchenTapGuard()
  const [confirmingOnePot, setConfirmingOnePot] = useState(false)
  const [internalPotTarget, setInternalPotTarget] = useState<ChampurradoCalibrationTargetPot>(1)

  const isTwoPots = Boolean(directive.isTwoPots)
  const activePotTarget: ChampurradoCalibrationTargetPot =
    controlledPotTarget !== undefined ? controlledPotTarget : internalPotTarget

  useEffect(() => {
    if (!isTwoPots || !hasDriveThru) {
      setConfirmingOnePot(false)
      setInternalPotTarget(1)
    }
  }, [isTwoPots, hasDriveThru])

  const levelToCalibrationBtn = (lvl: ChampurradoPotLevel): ChampurradoCalibratableLevel => {
    if (lvl === 'FULL') return 'FULL'
    if (lvl === 'THREE_QUARTERS') return 'THREE_QUARTERS'
    if (lvl === 'HALF') return 'HALF'
    if (lvl === 'LOW' || lvl === 'ALMOST_EMPTY') return 'LOW'
    return 'EMPTY'
  }

  const p1BtnLevel = levelToCalibrationBtn(directive.pot1Level ?? directive.potLevel)
  const p2BtnLevel = levelToCalibrationBtn(directive.pot2Level ?? 'EMPTY')
  const highlightedCalibrationBtn: ChampurradoCalibratableLevel | null = isTwoPots
    ? activePotTarget === 1
      ? p1BtnLevel
      : activePotTarget === 2
        ? p2BtnLevel
        : p1BtnLevel === p2BtnLevel
          ? p1BtnLevel
          : null
    : directive.activeCalibrationButton

  if (loading) {
    return (
      <div className={`flex-1 min-h-[260px] flex items-center justify-center bg-transparent ${className}`}>
        <SurpriseLoader size="sm" />
      </div>
    )
  }

  const minutesByBags: Record<ChampurradoBagBatchOption, number> = {
    1: Math.max(1, Math.round(Number(bagTimerMinutes?.[1] ?? timerDurationMin) || 15)),
    2: Math.max(1, Math.round(Number(bagTimerMinutes?.[2]) || 20)),
    3: Math.max(1, Math.round(Number(bagTimerMinutes?.[3]) || 25)),
  }
  const safeTimerMin = minutesByBags[selectedBags] ?? Math.max(1, Math.round(Number(timerDurationMin) || 15))
  const mode = directive.visualMode
  const isBoiling = mode === 'BOILING_BLUE' || directive.isBoiling
  const isExpired6h = directive.freshnessState === 'EXPIRED_6H'
  const isExpired6hClosingBrake =
    isExpired6h && Boolean(directive.isHardCloseBrake) && directive.recommendedBags === 0
  const isExpiringSoon = directive.freshnessState === 'EXPIRING_SOON'
  const isSafeGreen = mode === 'SAFE_GREEN' && !isBoiling && !isExpired6h
  const isClosingLastBag = mode === 'CLOSING_LAST_BAG' && !isBoiling && !isExpired6h
  const isUrgentRed = (mode === 'URGENT_RED' || isExpired6h) && !isBoiling

  // Cantidad entera de bolsas/galones (1, 2 o 3 — jamás medios)
  const rawDisplayedBags = isBoiling ? directive.boilingBags : selectedBags
  const integerCount = Math.max(1, Math.min(3, Math.round(Number(rawDisplayedBags) || 1))) as ChampurradoBagBatchOption

  const bagQtyTitle =
    integerCount === 1
      ? t('champurradoMaestro.oneBag')
      : t('champurradoMaestro.nBags', { count: integerCount })

  const jugQtyTitle =
    integerCount === 1
      ? t('champurradoMaestro.oneGallon')
      : t('champurradoMaestro.nGallons', { count: integerCount })

  const bulkBoxesCount = Math.max(0, Math.round(Number(directive.unackedBulkBoxes) || 0))
  const showBoilAlarmBanner = Boolean(alarmActive && !isBoiling && !isExpired6hClosingBrake)
  const isAlarmVisualUrgent = Boolean(showBoilAlarmBanner && (alarmUrgent || isExpired6h))
  const alarmTargetBags =
    directive.recommendedBags !== 0 ? directive.recommendedBags : selectedBags
  const alarmBagsLabel =
    alarmTargetBags === 1
      ? t('champurradoMaestro.oneBag')
      : t('champurradoMaestro.nBags', { count: alarmTargetBags })
  const alarmBannerText = isExpired6h
    ? t('champurradoMaestro.alarmBannerExpired', { bags: alarmBagsLabel })
    : isAlarmVisualUrgent
      ? t('champurradoMaestro.alarmBannerUrgent', { bags: alarmBagsLabel })
      : t('champurradoMaestro.alarmBannerAmber', { bags: alarmBagsLabel })
  const hasStackedAlerts = bulkBoxesCount >= 1 || isExpired6h || showBoilAlarmBanner
  const bagItemSizeClass =
    integerCount === 3
      ? hasStackedAlerts
        ? 'max-w-[31%] w-auto h-auto max-h-[42px] xl:max-h-[62px] 2xl:max-h-[84px] min-w-0 !shrink'
        : 'max-w-[31%] w-auto h-auto max-h-[48px] lg:max-h-[58px] xl:max-h-[66px] 2xl:max-h-[86px] min-w-0 !shrink'
      : integerCount === 2
        ? hasStackedAlerts
          ? 'max-w-[47%] w-auto h-auto max-h-[48px] xl:max-h-[74px] 2xl:max-h-[96px] min-w-0 !shrink'
          : 'max-w-[47%] w-auto h-auto max-h-[60px] lg:max-h-[76px] xl:max-h-[84px] 2xl:max-h-[100px] min-w-0 !shrink'
        : hasStackedAlerts
          ? 'w-auto h-full max-h-[52px] xl:max-h-[82px] 2xl:max-h-[102px] min-w-0 !shrink'
          : 'w-auto h-full max-h-[66px] lg:max-h-[80px] xl:max-h-[88px] 2xl:max-h-[106px] min-w-0 !shrink'

  // Franja superior de aviso de Pedido Grande (96 oz / 192 oz) — 100% libre de decimales y sin medios
  const safeBoilingBagsInt = Math.max(1, Math.min(3, Math.round(Number(directive.boilingBags) || 1)))
  let bulkNoticeText = ''
  if (bulkBoxesCount >= 1) {
    if (isBoiling) {
      if (bulkBoxesCount === 1) {
        bulkNoticeText =
          safeBoilingBagsInt === 1
            ? t('champurradoMaestro.bulkSingleBoxBoilingOne')
            : t('champurradoMaestro.bulkSingleBoxBoilingMany', { bags: safeBoilingBagsInt })
      } else {
        bulkNoticeText =
          safeBoilingBagsInt === 1
            ? t('champurradoMaestro.bulkManyBoxesBoilingOne', { count: bulkBoxesCount })
            : t('champurradoMaestro.bulkManyBoxesBoilingMany', {
                count: bulkBoxesCount,
                bags: safeBoilingBagsInt,
              })
      }
    } else {
      bulkNoticeText =
        bulkBoxesCount === 1
          ? t('champurradoMaestro.bulkSingleBoxActionNeeded')
          : t('champurradoMaestro.bulkManyBoxesActionNeeded', { count: bulkBoxesCount })
    }
  }

  // Color lateral e indicadores del pedestal izquierdo (con chip vivo de frescura 6h)
  let stageAccentHex = '#15803D'
  let pedestalTopLabel = isTwoPots
    ? t('champurradoMaestro.pedestalTwoPots')
    : t('champurradoMaestro.pedestalCurrentPot')
  let pedestalTopClass = 'text-[#5C574F] dark:text-[#9CA3AF]'

  if (isBoiling && !isExpired6h) {
    stageAccentHex = '#2563EB'
    pedestalTopLabel = isTwoPots
      ? t('champurradoMaestro.pedestalTwoPotsStove')
      : t('champurradoMaestro.pedestalActiveStove')
    pedestalTopClass = 'text-[#1D4ED8] dark:text-[#93C5FD]'
  } else if (isUrgentRed || isExpired6h) {
    stageAccentHex = '#C8371A'
  } else if (isClosingLastBag) {
    stageAccentHex = '#B45309'
  } else if (mode === 'PREP_AMBER' || isExpiringSoon) {
    stageAccentHex = '#D97706'
  }

  const renderPotFreshnessFooterChip = () => {
    if (isExpired6h) {
      return (
        <span
          style={{ fontSize: 'clamp(0.74rem, 0.98vw, 0.98rem)' }}
          className="w-full px-2 py-1 rounded-lg border-[1.5px] bg-[#FDECE8] border-[#E7B5AA] text-[#9A2711] dark:bg-[#3A1614] dark:border-[#7F1D1D] dark:text-[#FCA5A5] font-black uppercase tracking-tight inline-flex items-center justify-center gap-1 text-center leading-tight shrink-0"
        >
          <Ban className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{t('champurradoMaestro.expired6hPotPill')}</span>
        </span>
      )
    }

    if (isExpiringSoon) {
      const mins = Math.max(1, Math.round(Number(directive.freshnessRemainingMin) || 1))
      return (
        <span
          style={{ fontSize: 'clamp(0.74rem, 0.98vw, 0.98rem)' }}
          className="w-full px-2 py-1 rounded-lg border-[1.5px] bg-[#FEF3C7] border-[#E5B84B] text-[#92400E] dark:bg-[#33230B] dark:border-[#6E4912] dark:text-[#FCD34D] font-black uppercase tracking-tight inline-flex items-center justify-center gap-1 text-center leading-tight shrink-0"
        >
          <Clock className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{t('champurradoMaestro.expiringSoonPotPill', { mins })}</span>
        </span>
      )
    }

    if (isBoiling) {
      return (
        <span
          style={{ fontSize: 'clamp(0.76rem, 1.02vw, 1rem)' }}
          className="w-full px-2 py-1 rounded-lg border bg-[#E8F0FE] border-[#93C5FD] text-[#1E3A8A] dark:bg-[#142442] dark:border-[#1D4ED8] dark:text-[#93C5FD] font-black uppercase tracking-tight inline-flex items-center justify-center gap-1.5 text-center leading-tight shrink-0"
        >
          <span className="w-2 h-2 rounded-full bg-[#C8371A] animate-pulse shrink-0" />
          <span className="truncate">{t('champurradoMaestro.pedestalBurnerOn')}</span>
        </span>
      )
    }

    if (directive.freshnessState === 'FRESH' && directive.potLevel !== 'EMPTY') {
      return (
        <span
          style={{ fontSize: 'clamp(0.74rem, 0.98vw, 0.98rem)' }}
          className="w-full px-2 py-1 rounded-lg border bg-[#E6F4EA] border-[#B7DFC2] text-[#14532D] dark:bg-[#122E1F] dark:border-[#1E4D33] dark:text-[#86EFAC] font-black uppercase tracking-tight inline-flex items-center justify-center gap-1.5 text-center leading-tight shrink-0"
        >
          <span className="w-2 h-2 rounded-full bg-[#15803D] dark:bg-[#22C55E] shrink-0" />
          <span className="truncate">{formatFreshBucketText(directive.freshnessRemainingMin, t)}</span>
        </span>
      )
    }

    return (
      <span
        style={{ fontSize: 'clamp(0.76rem, 1.02vw, 1rem)' }}
        className="w-full px-2 py-1 rounded-lg border bg-[#FDECE8] border-[#E7B5AA] text-[#9A2711] dark:bg-[#3A1614] dark:border-[#7F1D1D] dark:text-[#FCA5A5] font-black uppercase tracking-tight inline-flex items-center justify-center gap-1 text-center leading-tight shrink-0"
      >
        <span>▲</span>
        <span className="truncate">{t('champurradoMaestro.pedestalLevelEmpty')}</span>
      </span>
    )
  }

  // Título gigante y subtítulo en SAFE_GREEN (incluyendo freno final de cierre anti-merma)
  const isClosingNoMore = Boolean(directive.isHardCloseBrake || directive.isClosingWindow)
  const calmHeadline = isClosingNoMore
    ? t('champurradoMaestro.doNotPrepMoreClosing')
    : t('champurradoMaestro.doNotPrepYet')

  const calmSubtitle = isClosingNoMore
    ? t('champurradoMaestro.calmSubClosingBrake')
    : directive.potLevel === 'FULL'
      ? t('champurradoMaestro.calmSubFull')
      : directive.potLevel === 'THREE_QUARTERS'
        ? t('champurradoMaestro.calmSubThreeQuarters')
        : t('champurradoMaestro.calmSubHalf')

  const handlePressTwoPotsToggle = () => {
    if (!hasDriveThru || !onToggleTwoPots || mutating) return
    if (isTwoPots) {
      if ((directive.pot2Bags ?? 0) > 0.05) {
        setConfirmingOnePot(true)
        return
      }
      setConfirmingOnePot(false)
      void onToggleTwoPots(false)
    } else {
      setConfirmingOnePot(false)
      void onToggleTwoPots(true)
    }
  }

  const renderAdjustTimesButton = () => {
    const showTwoPotsBtn = Boolean(hasDriveThru && onToggleTwoPots)
    if (!onOpenAdjustTimes && !showTwoPotsBtn) return null
    return (
      <div className="ml-auto flex items-center gap-1.5 shrink-0">
        {showTwoPotsBtn && (
          <button
            type="button"
            disabled={mutating}
            aria-pressed={isTwoPots}
            aria-label={t('champurradoMaestro.twoPotsToggleAria')}
            {...bindInstantTap('champurrado:toggle-two-pots', handlePressTwoPotsToggle)}
            style={{ fontSize: 'clamp(0.72rem, 0.96vw, 0.92rem)' }}
            className={`px-2 lg:px-2.5 py-1 rounded-lg border-[1.5px] border-b-[3px] font-black uppercase tracking-wide inline-flex items-center gap-1.5 cursor-pointer active:translate-y-[1px] touch-manipulation shrink-0 disabled:opacity-50 ${
              isTwoPots
                ? 'bg-[#E8F0FE] hover:bg-[#DBEAFE] border-[#2563EB] border-b-[#1E3A8A] text-[#1E3A8A] dark:bg-[#142442] dark:hover:bg-[#1B315A] dark:border-[#3B82F6] dark:border-b-[#1E3A8A] dark:text-[#93C5FD]'
                : 'bg-white hover:bg-[#FAF8F4] border-[#D8D0C2] border-b-[#BFB5A3] text-[#171614] dark:bg-[#181A1F] dark:hover:bg-[#23272F] dark:border-[#343944] dark:border-b-[#090A0C] dark:text-[#F5F2EB]'
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                isTwoPots ? 'bg-[#15803D] dark:bg-[#22C55E]' : 'bg-[#B5AA96] dark:bg-[#6B7280]'
              }`}
            />
            <DualPotsMiniIcon />
            <span className="whitespace-nowrap">{t('champurradoMaestro.twoPotsToggleBtn')}</span>
          </button>
        )}
        {onOpenAdjustTimes && (
          <button
            type="button"
            aria-label={t('champurradoMaestro.adjustTimesAria')}
            {...bindInstantTap('champurrado:open-adjust-times', () => onOpenAdjustTimes())}
            style={{ fontSize: 'clamp(0.72rem, 0.96vw, 0.92rem)' }}
            className="px-2 lg:px-2.5 py-1 rounded-lg border-[1.5px] border-b-[3px] bg-white hover:bg-[#FAF8F4] border-[#D8D0C2] border-b-[#BFB5A3] text-[#171614] dark:bg-[#181A1F] dark:hover:bg-[#23272F] dark:border-[#343944] dark:border-b-[#090A0C] dark:text-[#F5F2EB] font-black uppercase tracking-wide inline-flex items-center gap-1 cursor-pointer active:translate-y-[1px] touch-manipulation shrink-0"
          >
            <Clock className="w-3.5 h-3.5 lg:w-4 lg:h-4 text-[#2563EB] dark:text-[#93C5FD] shrink-0" />
            <span className="whitespace-nowrap">{t('champurradoMaestro.adjustTimesBtn')}</span>
          </button>
        )}
      </div>
    )
  }

  const renderConfirmOnePotBar = () => {
    if (!confirmingOnePot || !isTwoPots || !onToggleTwoPots) return null
    return (
      <div className="rounded-xl border-[1.5px] border-[#D97706] bg-[#FEF3C7] dark:bg-[#33230B] dark:border-[#F59E0B] px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <span
          style={{ fontSize: 'clamp(0.76rem, 0.98vw, 0.96rem)' }}
          className="font-black text-[#92400E] dark:text-[#FCD34D] leading-tight"
        >
          {t('champurradoMaestro.confirmOnePotTitle')}
        </span>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={mutating}
            {...bindInstantTap('champurrado:confirm-one-pot-yes', () => {
              setConfirmingOnePot(false)
              void onToggleTwoPots(false)
            })}
            className="h-8 px-2.5 rounded-lg bg-[#D97706] hover:bg-[#B45309] text-white text-xs font-black uppercase cursor-pointer touch-manipulation disabled:opacity-50"
          >
            {t('champurradoMaestro.confirmOnePotYes')}
          </button>
          <button
            type="button"
            {...bindInstantTap('champurrado:confirm-one-pot-cancel', () => setConfirmingOnePot(false))}
            className="h-8 px-2.5 rounded-lg bg-white dark:bg-[#181A1F] border border-[#D8D0C2] dark:border-[#343944] text-[#171614] dark:text-[#F5F2EB] text-xs font-black uppercase cursor-pointer touch-manipulation"
          >
            {t('champurradoMaestro.confirmOnePotCancel')}
          </button>
        </div>
      </div>
    )
  }

  const renderBagQuantitySelector = () => (
    <div className="grid grid-cols-3 gap-1.5 rounded-xl p-1 border bg-[#E8E2D6] border-[#D8D0C2] dark:bg-[#111214] dark:border-[#2C3038] shrink-0 w-full">
      {CHAMPURRADO_BAG_OPTIONS.map((opt) => {
        const isLocked = directive.lockedBagOptions.includes(opt)
        const isSelected = selectedBags === opt
        const optLabel =
          opt === 1
            ? t('champurradoMaestro.oneBag')
            : t('champurradoMaestro.nBags', { count: opt })
        const optMin = minutesByBags[opt]

        let btnStyle = isSafeGreen
          ? 'bg-white text-[#171614] border border-[#D8D0C2] hover:bg-[#FAF8F4] dark:bg-[#181A1F] dark:text-[#F5F2EB] dark:border-[#343944] dark:hover:bg-[#23272F]'
          : 'text-[#5C574F] hover:text-[#171614] dark:text-[#9CA3AF] dark:hover:text-[#F5F2EB]'
        if (isLocked) {
          btnStyle = 'opacity-45 cursor-not-allowed text-[#787167] dark:text-[#6B7280]'
        } else if (isSelected) {
          btnStyle = isSafeGreen
            ? 'bg-[#E8F0FE] text-[#1E3A8A] border-2 border-[#2563EB] shadow-2xs dark:bg-[#142442] dark:text-[#93C5FD] dark:border-[#3B82F6]'
            : 'bg-[#FEF3C7] text-[#92400E] border-2 border-[#D97706] dark:bg-[#33230B] dark:text-[#FCD34D] dark:border-[#F59E0B]'
        }

        return (
          <button
            key={String(opt)}
            type="button"
            disabled={isLocked || mutating}
            title={isLocked ? t('champurradoMaestro.lockedOptionHint') : undefined}
            {...(!isLocked
              ? bindInstantTap(`champurrado:select-bags-${opt}`, () => onSelectBags(opt))
              : {})}
            className={`h-10 lg:h-11 2xl:h-[56px] rounded-lg font-black uppercase flex flex-col items-center justify-center gap-0.5 leading-none overflow-hidden select-none touch-manipulation cursor-pointer transition-colors px-1 ${btnStyle}`}
          >
            <span
              style={{ fontSize: 'clamp(0.7rem, 0.96vw, 1.05rem)' }}
              className="inline-flex items-center justify-center gap-1 whitespace-nowrap max-w-full truncate"
            >
              {isLocked && <Lock className="w-3 h-3 shrink-0" />}
              <span>
                {optLabel}
                {!isSafeGreen && isSelected ? ' ✓' : ''}
              </span>
            </span>
            <span
              style={{ fontSize: 'clamp(0.68rem, 0.86vw, 0.88rem)' }}
              className="font-extrabold opacity-80 tabular-nums whitespace-nowrap"
            >
              {t('champurradoMaestro.timesMinWord', { minutes: optMin })}
            </span>
          </button>
        )
      })}
    </div>
  )

  const renderIllustratedRecipeCard = (theme: 'amber' | 'blue' | 'terracotta') => {
    const borderClass =
      theme === 'blue'
        ? 'bg-[#F8FAFF] border-[#93C5FD] dark:bg-[#131C2E] dark:border-[#1D4ED8]'
        : theme === 'terracotta'
          ? 'bg-white border-[#E7B5AA] dark:bg-[#141619] dark:border-[#7F1D1D]'
          : 'bg-white border-[#E5B84B] dark:bg-[#141619] dark:border-[#6E4912]'

    return (
      <div
        className={`flex-1 min-h-[96px] rounded-2xl border-2 px-2 py-1.5 lg:px-2.5 lg:py-1.5 2xl:px-3 2xl:py-2 flex flex-col justify-center gap-1 overflow-hidden ${borderClass}`}
      >
        <div className="flex-1 min-h-0 grid grid-cols-[minmax(0,1fr)_28px_minmax(0,1fr)] xl:grid-cols-[minmax(0,1fr)_40px_minmax(0,1fr)] items-center gap-1">
          {/* Bolsas cafés de Champurrado (1, 2 o 3 enteras) */}
          <div className="h-full min-h-0 flex flex-col items-center justify-center gap-0.5 min-w-0">
            <div className="flex-1 min-h-[30px] max-h-[84px] 2xl:max-h-[108px] w-full flex items-center justify-center gap-1 min-w-0">
              {Array.from({ length: integerCount }).map((_, idx) => (
                <ChampurradoBagSvg key={`bag-${idx}`} className={bagItemSizeClass} />
              ))}
            </div>
            <div
              style={{ fontSize: 'clamp(0.95rem, 1.55vw, 2.35rem)' }}
              className="max-w-full text-center font-black uppercase tracking-tight leading-[1.05] text-[#582E17] dark:text-[#FDE68A] break-words"
            >
              {bagQtyTitle}
            </div>
            <div
              style={{ fontSize: 'clamp(0.68rem, 0.95vw, 1.15rem)' }}
              className="max-w-full text-center truncate font-black uppercase tracking-wide text-[#5C574F] dark:text-[#9CA3AF] leading-none"
            >
              {t('champurradoMaestro.ingredientChampurradoUpper')}
            </div>
          </div>

          {/* Signo + central grande */}
          <div className="w-7 h-7 lg:w-8 lg:h-8 xl:w-10 xl:h-10 2xl:w-11 2xl:h-11 rounded-full bg-[#E8E2D6] dark:bg-[#23272F] border border-[#D8D0C2] dark:border-[#343944] flex items-center justify-center text-lg lg:text-xl xl:text-2xl 2xl:text-3xl font-black text-[#171614] dark:text-[#F5F2EB] mb-3 mx-auto shrink-0">
            +
          </div>

          {/* Galones azules de Agua (1, 2 o 3 enteros) */}
          <div className="h-full min-h-0 flex flex-col items-center justify-center gap-0.5 min-w-0">
            <div className="flex-1 min-h-[30px] max-h-[84px] 2xl:max-h-[108px] w-full flex items-center justify-center gap-1 min-w-0">
              {Array.from({ length: integerCount }).map((_, idx) => (
                <WaterGallonJugSvg key={`jug-${idx}`} className={bagItemSizeClass} />
              ))}
            </div>
            <div
              style={{ fontSize: 'clamp(0.95rem, 1.55vw, 2.35rem)' }}
              className="max-w-full text-center font-black uppercase tracking-tight leading-[1.05] text-[#1E3A8A] dark:text-[#93C5FD] break-words"
            >
              {jugQtyTitle}
            </div>
            <div
              style={{ fontSize: 'clamp(0.68rem, 0.95vw, 1.15rem)' }}
              className="max-w-full text-center truncate font-black uppercase tracking-wide text-[#5C574F] dark:text-[#9CA3AF] leading-none"
            >
              {t('champurradoMaestro.ingredientWaterUpper')}
            </div>
          </div>
        </div>

        {isClosingLastBag && integerCount === 1 && directive.recommendedBags <= 1 && (
          <div
            style={{ fontSize: 'clamp(0.9rem, 1.22vw, 1.28rem)' }}
            className="text-center font-black text-[#92400E] dark:text-[#FCD34D] bg-[#FEF3C7] dark:bg-[#33230B] rounded-lg px-2.5 py-1 shrink-0 leading-tight"
          >
            {t('champurradoMaestro.closingOneBagNote')}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className={`w-full flex-1 min-h-0 flex flex-col gap-1.5 lg:gap-2 select-none overflow-y-auto overscroll-contain ${className}`}>
      {/* BANNER ALTO CONTRASTE: ALARMA DE PONER CHAMPURRADO + SILENCIAR 5 MIN */}
      {showBoilAlarmBanner && (
        alarmSnoozed ? (
          <div className="min-h-[34px] lg:min-h-[36px] px-2.5 py-1 rounded-xl bg-[#FEF3C7] dark:bg-[#33230B] border-[1.5px] border-[#D97706] text-[#92400E] dark:text-[#FCD34D] flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2 min-w-0 text-xs lg:text-sm font-black uppercase tracking-tight">
              <BellOff className="w-4 h-4 shrink-0" />
              <span className="truncate">
                {t('champurradoMaestro.alarmSnoozedNote', {
                  mins: Math.max(1, Math.round(alarmSnoozeRemainingMin || 1)),
                })}
              </span>
            </div>
            {onResumeAlarm && (
              <button
                type="button"
                {...bindInstantTap('champurrado:alarm-resume', () => onResumeAlarm())}
                className="h-7 lg:h-8 px-2.5 rounded-lg bg-[#D97706] hover:bg-[#B45309] text-white text-[11px] lg:text-xs font-black uppercase shrink-0 cursor-pointer touch-manipulation"
              >
                {t('champurradoMaestro.alarmResumeBtn')}
              </button>
            )}
          </div>
        ) : (
          <div
            className={`relative min-h-[34px] lg:min-h-[38px] px-2.5 py-1 rounded-xl border-2 text-white flex items-center justify-between gap-2 shrink-0 ${
              isAlarmVisualUrgent
                ? 'bg-[#DC2626] border-[#FCA5A5]'
                : 'bg-[#D97706] border-[#FDE68A]'
            }`}
          >
            <div
              aria-hidden="true"
              className={`pointer-events-none absolute -inset-[2px] rounded-xl border-[3px] ${
                isAlarmVisualUrgent
                  ? 'border-[#FEF08A] teg-champ-alarm-ring-urgent'
                  : 'border-white teg-champ-alarm-ring-amber'
              }`}
            />
            <div className="relative z-10 flex items-center gap-1.5 lg:gap-2 min-w-0 text-xs lg:text-sm 2xl:text-base font-black uppercase tracking-tight">
              <BellRing className="w-4 h-4 lg:w-5 lg:h-5 shrink-0" />
              <span className="truncate">{alarmBannerText}</span>
            </div>
            {onSnoozeAlarm && (
              <button
                type="button"
                {...bindInstantTap('champurrado:alarm-snooze', () => onSnoozeAlarm())}
                className={`relative z-10 h-7 lg:h-8 px-2.5 rounded-lg bg-white hover:bg-[#FAF8F4] text-[11px] lg:text-xs font-black uppercase whitespace-nowrap shrink-0 cursor-pointer touch-manipulation active:translate-y-[1px] ${
                  isAlarmVisualUrgent ? 'text-[#991B1B]' : 'text-[#92400E]'
                }`}
              >
                {t('champurradoMaestro.alarmSnoozeBtn')}
              </button>
            )}
          </div>
        )
      )}

      {/* FRANJA SUPERIOR DE PEDIDO GRANDE (96 OZ / 192 OZ — CERO DECIMALES) */}
      {bulkBoxesCount >= 1 && (
        <div className="min-h-[34px] lg:min-h-[36px] 2xl:min-h-[42px] px-2.5 py-0.5 rounded-xl bg-[#FDECE8] dark:bg-[#3A1210] border-[1.5px] border-[#C8371A] dark:border-[#EF4444] border-l-[5px] text-[#7F1D1D] dark:text-[#FECACA] flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0 text-sm lg:text-base 2xl:text-lg font-black">
            <Package className="w-4 h-4 lg:w-5 lg:h-5 text-[#C8371A] dark:text-[#FCA5A5] shrink-0" />
            <span className="truncate">{bulkNoticeText}</span>
          </div>
          {onAckBulkOrder && (
            <button
              type="button"
              {...bindInstantTap('champurrado:ack-bulk', () => {
                void onAckBulkOrder()
              })}
              className="h-8 lg:h-9 px-3 rounded-lg bg-white dark:bg-[#181A1F] border border-[#E7B5AA] dark:border-[#7F1D1D] border-b-2 border-b-[#D49587] text-[#9A2711] dark:text-[#FCA5A5] text-xs lg:text-sm font-black uppercase inline-flex items-center gap-1 shrink-0 cursor-pointer active:translate-y-[1px] touch-manipulation"
            >
              <Check className="w-3.5 h-3.5 stroke-[2.8]" />
              <span>{t('champurradoMaestro.bulkAckOkBtn')}</span>
            </button>
          )}
        </div>
      )}

      {/* ESCENARIO PRINCIPAL 100% FLUIDO CALIBRADO A SAMSUNG GALAXY TAB S10 FE (1024×640 / 1152×720) */}
      <div
        style={{ borderLeftWidth: '5px', borderLeftColor: stageAccentHex }}
        className={`relative w-full flex-1 min-h-[260px] rounded-2xl border border-b-[3px] p-2 lg:p-2.5 2xl:p-3 grid grid-cols-1 gap-2 lg:gap-2.5 2xl:gap-3.5 items-stretch bg-[#FAF8F4] border-[#D8D0C2] border-b-[#BFB5A3] dark:bg-[#1B1D21] dark:border-[#2C3038] dark:border-b-[#090A0C] ${
          isTwoPots
            ? 'sm:grid-cols-[clamp(206px,22.4vw,336px)_minmax(0,1fr)]'
            : 'sm:grid-cols-[clamp(132px,14.5vw,220px)_minmax(0,1fr)]'
        }`}
      >
        {showBoilAlarmBanner && !alarmSnoozed && (
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute -inset-[1px] rounded-2xl border-[3px] z-20 ${
              isAlarmVisualUrgent
                ? 'border-[#DC2626] teg-champ-alarm-ring-urgent'
                : 'border-[#D97706] teg-champ-alarm-ring-amber'
            }`}
          />
        )}
        {/* Pedestal Elástico de la Gran Olla SVG + Chip Vivo de Frescura 6 Horas */}
        <div className="min-h-0 rounded-xl border bg-white border-[#E5DED0] dark:bg-[#141619] dark:border-[#2C3038] px-2 py-2 flex flex-col items-center justify-between gap-1">
          <span
            style={{ fontSize: 'clamp(0.8rem, 1.08vw, 1.05rem)' }}
            className={`font-black uppercase tracking-wider shrink-0 text-center leading-tight ${pedestalTopClass}`}
          >
            {pedestalTopLabel}
          </span>
          {isTwoPots ? (
            <ChampurradoDualPotSvg
              directive={directive}
              size="hero"
              selectedPotTarget={activePotTarget}
              onSelectPot={(pot) => {
                setInternalPotTarget(pot)
              }}
            />
          ) : (
            <>
              <div className="flex-1 min-h-0 w-full flex items-center justify-center">
                <ChampurradoPotSvg
                  directive={directive}
                  size="hero"
                  className="h-full max-h-[215px] xl:max-h-[252px] 2xl:max-h-[308px] w-auto max-w-full"
                />
              </div>
              {renderPotFreshnessFooterChip()}
            </>
          )}
        </div>

        {/* Columna Derecha: Cartel de Cocina Legible a 3 Metros */}
        <div className="flex flex-col justify-between gap-1.5 lg:gap-2 min-w-0 min-h-0">
          {isSafeGreen ? (
            <>
              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                <span
                  style={{ fontSize: 'clamp(0.78rem, 1.05vw, 1.1rem)' }}
                  className={`px-2.5 py-1 rounded-lg border-[1.5px] font-black uppercase tracking-wide inline-flex items-center gap-1.5 ${
                    isClosingNoMore
                      ? 'bg-[#FEF3C7] border-[#E5B84B] text-[#92400E] dark:bg-[#33230B] dark:border-[#6E4912] dark:text-[#FCD34D]'
                      : 'bg-[#E6F4EA] border-[#B7DFC2] text-[#14532D] dark:bg-[#122E1F] dark:border-[#1E4D33] dark:text-[#86EFAC]'
                  }`}
                >
                  {isClosingNoMore ? (
                    <Moon className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <span className="w-2.5 h-2.5 rounded-full bg-[#15803D] dark:bg-[#22C55E]" />
                  )}
                  <span>
                    {isClosingNoMore
                      ? t('champurradoMaestro.stateClosingBrakePill')
                      : t('champurradoMaestro.stateEnough')}
                  </span>
                </span>
                {renderAdjustTimesButton()}
              </div>
              {renderConfirmOnePotBar()}

              <div className="flex-1 min-h-[84px] rounded-2xl border-2 bg-white border-[#B7DFC2] dark:bg-[#141619] dark:border-[#1E4D33] px-3 py-2 flex flex-col items-center justify-center text-center gap-1 overflow-hidden">
                <h3
                  style={{ fontSize: 'clamp(1.55rem, 2.85vw, 3.25rem)' }}
                  className="font-black uppercase tracking-tight leading-[1.04] text-[#14532D] dark:text-[#86EFAC]"
                >
                  {calmHeadline}
                </h3>
                <p
                  style={{ fontSize: 'clamp(0.92rem, 1.4vw, 1.52rem)' }}
                  className="font-extrabold leading-snug text-[#4A453E] dark:text-[#E5E7EB]"
                >
                  {calmSubtitle}
                </p>
              </div>

              <div className="rounded-xl border bg-white border-[#D8D0C2] dark:bg-[#141619] dark:border-[#2C3038] p-2 flex flex-col gap-1.5 shrink-0">
                <span
                  style={{ fontSize: 'clamp(0.76rem, 1.02vw, 0.98rem)' }}
                  className="font-black uppercase tracking-wide text-[#5C574F] dark:text-[#9CA3AF] leading-none"
                >
                  {t('champurradoMaestro.manualPrepLabel')}
                </span>
                {renderBagQuantitySelector()}
                <button
                  type="button"
                  disabled={mutating}
                  {...bindInstantTap('champurrado:manual-boil', () => {
                    void onStartBoiling(selectedBags)
                  })}
                  style={{ fontSize: isTwoPots ? 'clamp(0.61rem, 0.84vw, 1.02rem)' : 'clamp(0.84rem, 1.15vw, 1.18rem)' }}
                  className="h-10 lg:h-11 2xl:h-[52px] px-1.5 rounded-xl border border-[#3B82F6] border-b-[4px] border-b-[#172554] bg-[#2563EB] hover:bg-[#1D4ED8] text-white font-black uppercase flex items-center justify-center gap-1 cursor-pointer active:translate-y-[1px] touch-manipulation disabled:opacity-50"
                >
                  {mutating ? (
                    <Loader2 className="w-3.5 h-3.5 lg:w-4 lg:h-4 animate-spin shrink-0" />
                  ) : (
                    <Play className="w-3.5 h-3.5 lg:w-4 lg:h-4 fill-current shrink-0" />
                  )}
                  <span className="whitespace-nowrap">
                    {safeTimerMin === 15
                      ? t('champurradoMaestro.manualBoilBtn15')
                      : t('champurradoMaestro.manualBoilBtn', { minutes: safeTimerMin })}
                  </span>
                </button>
              </div>
            </>
          ) : isBoiling ? (
            <>
              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                <span
                  style={{ fontSize: 'clamp(0.88rem, 1.2vw, 1.15rem)' }}
                  className="px-3 py-1 rounded-lg border-[1.5px] bg-[#E8F0FE] border-[#93C5FD] text-[#1E3A8A] dark:bg-[#142442] dark:border-[#1D4ED8] dark:text-[#93C5FD] font-black uppercase tracking-wide inline-flex items-center gap-2"
                >
                  <span className="w-2.5 h-2.5 rounded-full bg-[#2563EB] animate-pulse" />
                  <span>{t('champurradoMaestro.stateBoilingOnStove')}</span>
                </span>
                {renderAdjustTimesButton()}
              </div>
              {renderConfirmOnePotBar()}

              {isExpired6h && (
                <div className="rounded-xl border-[1.5px] bg-[#FDECE8] border-[#C8371A] dark:bg-[#3A1614] dark:border-[#EF4444] px-2.5 py-1.5 flex items-center justify-between gap-2 shrink-0">
                  <span
                    style={{ fontSize: 'clamp(0.8rem, 1.08vw, 1.06rem)' }}
                    className="font-black uppercase text-[#9A2711] dark:text-[#FCA5A5] inline-flex items-center gap-1.5 min-w-0 truncate"
                  >
                    <Ban className="w-4 h-4 shrink-0" />
                    <span className="truncate">{t('champurradoMaestro.stateExpired6h')}</span>
                  </span>
                  {onDiscardExpiredPot && (
                    <button
                      type="button"
                      disabled={mutating}
                      {...bindInstantTap('champurrado:discard-expired-boiling', () => {
                        void onDiscardExpiredPot()
                      })}
                      style={{ fontSize: 'clamp(0.78rem, 1.02vw, 1rem)' }}
                      className="h-9 px-3 rounded-lg bg-white dark:bg-[#181A1F] border-2 border-[#C8371A] dark:border-[#EF4444] border-b-[3px] border-b-[#7F1D1D] text-[#9A2711] dark:text-[#FCA5A5] font-black uppercase inline-flex items-center gap-1.5 shrink-0 cursor-pointer active:translate-y-[1px] touch-manipulation disabled:opacity-50"
                    >
                      <Trash2 className="w-4 h-4 shrink-0" />
                      <span>{t('champurradoMaestro.discardExpiredBtn')}</span>
                    </button>
                  )}
                </div>
              )}

              {renderIllustratedRecipeCard('blue')}

              {directive.remainingSec > 0 ? (
                <div className="min-h-[52px] lg:min-h-[58px] 2xl:min-h-[66px] px-3.5 py-1.5 rounded-xl bg-[#1D4ED8] border border-[#3B82F6] border-b-[4px] border-b-[#172554] text-white flex flex-col items-center justify-center gap-0.5 shrink-0">
                  <div
                    style={{ fontSize: 'clamp(1.04rem, 1.5vw, 1.52rem)' }}
                    className="font-black uppercase tracking-tight tabular-nums flex items-center gap-2 leading-tight"
                  >
                    <Flame className="w-5 h-5 fill-current shrink-0" />
                    <span>
                      {t('champurradoMaestro.countdownInTimer3', {
                        time: formatIntegerCountdownMmSs(directive.remainingSec),
                      })}
                    </span>
                  </div>
                  <span className="text-xs lg:text-sm font-bold text-[#DBEAFE] leading-none">
                    {t('champurradoMaestro.autoCreditSub')}
                  </span>
                </div>
              ) : (
                <div className="min-h-[52px] lg:min-h-[58px] 2xl:min-h-[66px] px-3.5 py-1.5 rounded-xl bg-[#DC2626] border-2 border-white border-b-[4px] border-b-[#7F1D1D] text-white flex flex-col items-center justify-center gap-0.5 shrink-0 animate-pulse">
                  <div
                    style={{ fontSize: 'clamp(1.04rem, 1.5vw, 1.52rem)' }}
                    className="font-black uppercase tracking-tight flex items-center gap-2 leading-tight"
                  >
                    <BellRing className="w-5 h-5 shrink-0" />
                    <span>{t('champurradoMaestro.alarmReadyTurnOff')}</span>
                  </div>
                  <span className="text-xs lg:text-sm font-bold text-[#FEE2E2] leading-none">
                    {t('champurradoMaestro.autoCreditSub')}
                  </span>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                {isExpired6h ? (
                  <span
                    style={{ fontSize: 'clamp(0.84rem, 1.15vw, 1.12rem)' }}
                    className="px-3 py-1 rounded-lg border-[1.5px] bg-[#FDECE8] border-[#C8371A] text-[#9A2711] dark:bg-[#3A1614] dark:border-[#EF4444] dark:text-[#FCA5A5] font-black uppercase tracking-wide inline-flex items-center gap-1.5 leading-tight"
                  >
                    <Ban className="w-4 h-4 shrink-0" />
                    <span>
                      {isExpired6hClosingBrake
                        ? t('champurradoMaestro.stateExpired6hClosing')
                        : t('champurradoMaestro.stateExpired6h')}
                    </span>
                  </span>
                ) : isExpiringSoon ? (
                  <span
                    style={{ fontSize: 'clamp(0.84rem, 1.15vw, 1.12rem)' }}
                    className="px-3 py-1 rounded-lg border-[1.5px] bg-[#FEF3C7] border-[#E5B84B] text-[#92400E] dark:bg-[#33230B] dark:border-[#6E4912] dark:text-[#FCD34D] font-black uppercase tracking-wide inline-flex items-center gap-1.5 leading-tight"
                  >
                    <Clock className="w-4 h-4 shrink-0" />
                    <span>{t('champurradoMaestro.stateExpiring6h')}</span>
                  </span>
                ) : isClosingLastBag ? (
                  <span
                    style={{ fontSize: 'clamp(0.84rem, 1.15vw, 1.12rem)' }}
                    className="px-3 py-1 rounded-lg border-[1.5px] bg-[#FEF3C7] border-[#E5B84B] text-[#92400E] dark:bg-[#33230B] dark:border-[#6E4912] dark:text-[#FCD34D] font-black uppercase tracking-wide inline-flex items-center gap-1.5 leading-tight"
                  >
                    <Moon className="w-4 h-4 shrink-0" />
                    <span>{t('champurradoMaestro.stateLastBeforeClosing')}</span>
                  </span>
                ) : isUrgentRed ? (
                  <span
                    style={{ fontSize: 'clamp(0.84rem, 1.15vw, 1.12rem)' }}
                    className="px-3 py-1 rounded-lg border-[1.5px] bg-[#FDECE8] border-[#E7B5AA] text-[#9A2711] dark:bg-[#3A1614] dark:border-[#7F1D1D] dark:text-[#FCA5A5] font-black uppercase tracking-wide inline-flex items-center gap-1.5 leading-tight"
                  >
                    <Flame className="w-4 h-4 fill-current shrink-0" />
                    <span>
                      {directive.isMorningOpeningBatch
                        ? t('champurradoMaestro.statePrepOpening')
                        : directive.potLevel === 'EMPTY'
                          ? t('champurradoMaestro.stateUrgentEmpty')
                          : t('champurradoMaestro.statePrepNowPeak')}
                    </span>
                  </span>
                ) : (
                  <span
                    style={{ fontSize: 'clamp(0.84rem, 1.15vw, 1.12rem)' }}
                    className="px-3 py-1 rounded-lg border-[1.5px] bg-[#FEF3C7] border-[#E5B84B] text-[#92400E] dark:bg-[#33230B] dark:border-[#6E4912] dark:text-[#FCD34D] font-black uppercase tracking-wide inline-flex items-center gap-1.5 leading-tight"
                  >
                    {directive.isMorningOpeningBatch ? (
                      <Sun className="w-4 h-4 shrink-0" />
                    ) : (
                      <Flame className="w-4 h-4 fill-current shrink-0" />
                    )}
                    <span>
                      {directive.isMorningOpeningBatch
                        ? t('champurradoMaestro.morningOpeningPill')
                        : t('champurradoMaestro.statePrepNowPeak')}
                    </span>
                  </span>
                )}

                {directive.isColdWeatherBoosted && (
                  <span
                    style={{ fontSize: 'clamp(0.76rem, 1.02vw, 1.02rem)' }}
                    className="px-2.5 py-1 rounded-lg border-[1.5px] bg-[#E8F0FE] border-[#93C5FD] text-[#1E3A8A] dark:bg-[#142442] dark:border-[#1D4ED8] dark:text-[#93C5FD] font-black uppercase tracking-wide inline-flex items-center gap-1.5 leading-tight"
                  >
                    <Snowflake className="w-3.5 h-3.5 lg:w-4 lg:h-4 shrink-0" />
                    <span>{t('champurradoMaestro.coldWeatherBoostPill')}</span>
                  </span>
                )}

                {directive.isRushBoosted && !directive.isColdWeatherBoosted && (
                  <span
                    style={{ fontSize: 'clamp(0.76rem, 1.02vw, 1.02rem)' }}
                    className="px-2.5 py-1 rounded-lg border-[1.5px] bg-[#FDECE8] border-[#E7B5AA] text-[#9A2711] dark:bg-[#3A1614] dark:border-[#7F1D1D] dark:text-[#FCA5A5] font-black uppercase tracking-wide inline-flex items-center gap-1.5 leading-tight"
                  >
                    <Zap className="w-3.5 h-3.5 lg:w-4 lg:h-4 fill-current shrink-0" />
                    <span>{t('champurradoMaestro.rushActivePill')}</span>
                  </span>
                )}
                {renderAdjustTimesButton()}
              </div>
              {renderConfirmOnePotBar()}

              {isExpired6h && onDiscardExpiredPot && (
                <button
                  type="button"
                  disabled={mutating}
                  {...bindInstantTap('champurrado:discard-expired', () => {
                    void onDiscardExpiredPot()
                  })}
                  style={{ fontSize: 'clamp(0.84rem, 1.15vw, 1.22rem)' }}
                  className="h-9 lg:h-10 2xl:h-12 rounded-xl px-3 bg-white hover:bg-[#FFF7F5] dark:bg-[#181A1F] dark:hover:bg-[#261413] border-2 border-[#C8371A] dark:border-[#EF4444] border-b-[3px] border-b-[#7F1D1D] text-[#9A2711] dark:text-[#FCA5A5] font-black uppercase tracking-wide flex items-center justify-center gap-2 shrink-0 cursor-pointer active:translate-y-[1px] touch-manipulation disabled:opacity-50"
                >
                  {mutating ? (
                    <Loader2 className="w-4 h-4 lg:w-5 lg:h-5 animate-spin shrink-0" />
                  ) : (
                    <Trash2 className="w-4 h-4 lg:w-5 lg:h-5 shrink-0" />
                  )}
                  <span>{t('champurradoMaestro.discardExpiredBtn')}</span>
                </button>
              )}

              {isExpired6hClosingBrake ? (
                <div className="flex-1 min-h-0 rounded-2xl border-2 bg-white border-[#B7DFC2] dark:bg-[#141619] dark:border-[#1E4D33] px-3.5 py-2.5 flex flex-col items-center justify-center text-center gap-1.5">
                  <h3
                    style={{ fontSize: 'clamp(1.95rem, 3.1vw, 3.1rem)' }}
                    className="font-black uppercase tracking-tight leading-[1.02] text-[#14532D] dark:text-[#86EFAC]"
                  >
                    {t('champurradoMaestro.doNotPrepMoreClosing')}
                  </h3>
                  <p
                    style={{ fontSize: 'clamp(1.04rem, 1.55vw, 1.5rem)' }}
                    className="font-extrabold leading-snug text-[#4A453E] dark:text-[#E5E7EB]"
                  >
                    {t('champurradoMaestro.calmSubClosingBrake')}
                  </p>
                </div>
              ) : (
                <>
                  {renderIllustratedRecipeCard(isUrgentRed ? 'terracotta' : 'amber')}

                  {renderBagQuantitySelector()}

                  <button
                    type="button"
                    disabled={mutating}
                    {...bindInstantTap('champurrado:primary-boil', () => {
                      void onStartBoiling(selectedBags)
                    })}
                    style={{ fontSize: 'clamp(0.92rem, 1.35vw, 1.46rem)' }}
                    className={`relative h-11 lg:h-12 2xl:h-16 rounded-2xl px-3 text-white font-black uppercase tracking-wide flex items-center justify-center gap-2 shrink-0 cursor-pointer active:translate-y-[1px] touch-manipulation disabled:opacity-50 ${
                      isClosingLastBag
                        ? 'bg-[#D97706] hover:bg-[#B45309] border border-[#F59E0B] border-b-[4px] border-b-[#92400E]'
                        : 'bg-[#C8371A] hover:bg-[#A82D15] border border-[#E04F33] border-b-[4px] border-b-[#7F1D1D]'
                    }`}
                  >
                    {showBoilAlarmBanner && !alarmSnoozed && (
                      <span
                        aria-hidden="true"
                        className={`pointer-events-none absolute -inset-[3px] rounded-[18px] border-[3px] ${
                          isAlarmVisualUrgent
                            ? 'border-[#DC2626] teg-champ-alarm-ring-urgent'
                            : 'border-[#F59E0B] teg-champ-alarm-ring-amber'
                        }`}
                      />
                    )}
                    {mutating ? (
                      <Loader2 className="w-5 h-5 lg:w-6 lg:h-6 animate-spin shrink-0" />
                    ) : (
                      <Play className="w-5 h-5 lg:w-6 lg:h-6 fill-current shrink-0" />
                    )}
                    <span>
                      {safeTimerMin === 15
                        ? t('champurradoMaestro.boilActionBtn15')
                        : t('champurradoMaestro.boilActionBtn', { minutes: safeTimerMin })}
                    </span>
                  </button>
                </>
              )}
            </>
          )}
        </div>
      </div>

      {/* BARRA INFERIOR CON GUANTE: 5 BOTONES GRANDES Y LEGIBLES A 3 METROS */}
      <div className="flex flex-col gap-1 shrink-0">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <span
            style={{ fontSize: 'clamp(0.72rem, 1.02vw, 0.96rem)' }}
            className="font-black uppercase tracking-wider text-[#5C574F] dark:text-[#9CA3AF] leading-none truncate"
          >
            {isTwoPots
              ? activePotTarget === 1
                ? t('champurradoMaestro.gloveQuestionPot1')
                : activePotTarget === 2
                  ? t('champurradoMaestro.gloveQuestionPot2')
                  : t('champurradoMaestro.gloveQuestionBothPots')
              : t('champurradoMaestro.gloveQuestionTitle')}
          </span>
          {isTwoPots && (
            <div className="flex items-center gap-1 shrink-0">
              {(
                [
                  { target: 1 as const, label: t('champurradoMaestro.pot1Label') },
                  { target: 2 as const, label: t('champurradoMaestro.pot2Label') },
                  { target: 0 as const, label: t('champurradoMaestro.targetBothPotsLabel') },
                ] as const
              ).map((chip) => {
                const isChipActive = activePotTarget === chip.target
                return (
                  <button
                    key={chip.target}
                    type="button"
                    aria-pressed={isChipActive}
                    {...bindInstantTap(`champurrado:select-pot-${chip.target}`, () => {
                      setInternalPotTarget(chip.target)
                    })}
                    style={{ fontSize: 'clamp(0.66rem, 0.86vw, 0.88rem)' }}
                    className={`px-2 lg:px-2.5 py-1 rounded-lg border font-black uppercase tracking-wide leading-none cursor-pointer touch-manipulation active:translate-y-[1px] transition-colors ${
                      isChipActive
                        ? 'bg-[#2563EB] border-[#1D4ED8] text-white'
                        : 'bg-white hover:bg-[#FAF8F4] border-[#D8D0C2] text-[#4A453E] dark:bg-[#181A1F] dark:border-[#343944] dark:text-[#E5E7EB]'
                    }`}
                  >
                    {chip.label}
                  </button>
                )
              })}
            </div>
          )}
        </div>
        <div className="grid grid-cols-5 gap-1.5 lg:gap-2">
          {GLOVE_LEVEL_BUTTONS.map((btn) => {
            const isActive = highlightedCalibrationBtn === btn.level
            const isEmptyBtn = btn.level === 'EMPTY'

            let btnClass =
              'bg-white hover:bg-[#F7F4EE] border-[1.5px] border-[#D8D0C2] border-b-[3px] border-b-[#BFB5A3] text-[#171614] dark:bg-[#181A1F] dark:hover:bg-[#23272F] dark:border-[#2C3038] dark:border-b-[#090A0C] dark:text-[#F5F2EB]'

            if (isActive) {
              if (isEmptyBtn) {
                btnClass =
                  'bg-[#FDECE8] border-2 border-[#C8371A] border-b-[4px] border-b-[#7F1D1D] text-[#9A2711] dark:bg-[#3A1614] dark:border-[#EF4444] dark:border-b-[#7F1D1D] dark:text-[#FCA5A5]'
              } else if (btn.level === 'LOW') {
                btnClass =
                  'bg-[#FEF3C7] border-2 border-[#D97706] border-b-[4px] border-b-[#92400E] text-[#92400E] dark:bg-[#33230B] dark:border-[#F59E0B] dark:border-b-[#78350F] dark:text-[#FCD34D]'
              } else {
                btnClass =
                  'bg-[#E6F4EA] border-2 border-[#15803D] border-b-[4px] border-b-[#14532D] text-[#14532D] dark:bg-[#122E1F] dark:border-[#22C55E] dark:border-b-[#0B3B1D] dark:text-[#86EFAC]'
              }
            } else if (isEmptyBtn) {
              btnClass =
                'bg-[#FFF7F5] hover:bg-[#FDECE8] border-[1.5px] border-[#E7B5AA] border-b-[3px] border-b-[#C98A7D] text-[#9A2711] dark:bg-[#261413] dark:hover:bg-[#3A1614] dark:border-[#7F1D1D] dark:border-b-[#450A0A] dark:text-[#FCA5A5]'
            }

            return (
              <button
                key={btn.level}
                type="button"
                disabled={mutating}
                {...bindInstantTap(`champurrado:cal-${btn.level}`, () => {
                  void onCalibrateLevel(btn.level, isTwoPots ? activePotTarget : undefined)
                })}
                style={{ fontSize: 'clamp(0.76rem, 1.12vw, 1.22rem)' }}
                className={`h-10 lg:h-11 xl:h-12 2xl:h-[56px] rounded-xl px-1 font-black uppercase tracking-tight leading-[1.05] flex items-center justify-center text-center select-none touch-manipulation cursor-pointer active:translate-y-[1px] transition-colors disabled:opacity-50 ${btnClass}`}
              >
                {t(btn.labelKey)}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
