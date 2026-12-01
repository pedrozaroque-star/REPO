/**
 * @module lib/inventory/tvf-status-thresholds
 * @description Configuración centralizada y evaluador puro (sin dependencias de servidor) de los márgenes
 *   porcentuales de estado (`En Regla` / `Ahorro a Favor` / `Atención` / `Exceso Crítico` /
 *   `Consumo Negativo / Revisar Factura` / `Sin Conteo`) para el módulo
 *   "Platillos Vendidos y Consumo Teórico vs. Físico Real" (`/admin/food-cost/teorico-vs-fisico`).
 *
 * @businessRules
 *   - Calibración inicial acordada con Dirección (Carlos, 2026-11-30) para observar la variación real pura
 *     sin pisos ocultos en dólares e ir ajustando el margen conforme avancen los días de análisis:
 *     * **En Regla (`ok`)**: `-1.0% <= diffPct <= +1.0%` (`Math.abs(roundedPct) <= okTolerancePct`).
 *     * **Ahorro a Favor (`saving`)**: `diffPct < -1.0%` (`<= -1.1%` redondeado a 1 decimal).
 *     * **Atención (`warning`, exceso leve/moderado)**: `+1.1%` hasta `+5.0%`.
 *     * **Exceso Crítico (`critical`, exceso fuerte)**: `> +5.0%` (`>= +5.1%` redondeado a 1 decimal).
 *     * **Consumo Negativo / Revisar Factura (`negative_consumption`)**: ambos conteos físicos existen,
 *       pero `Inicial + Bodega ± Traslados − Cierre < 0` (indica factura faltante de QBO, traslado sin
 *       registrar o error de captura — separado estrictamente de `Sin Conteo`).
 *     * **Sin Conteo (`unmeasured`)**: falta al menos un conteo físico humano en el periodo o sin base POS.
 *   - El redondeo a 1 decimal (`Math.round(diffPct * 10) / 10`) antes de comparar garantiza 100% de
 *     coherencia visual entre el porcentaje que ve el usuario (ej. `+1.0%` vs `+1.1%`) y la etiqueta asignada.
 *
 * @dataFlow
 *   Compartido entre `lib/inventory/executive-theoretical-vs-physical.ts` (backend),
 *   `app/admin/food-cost/teorico-vs-fisico/page.tsx` y `components/food-cost/ExecutiveDishesAndStoresPanels.tsx` (frontend).
 *
 * @notes
 *   - Mantener este archivo 100% puro (solo tipos y funciones matemáticas, cero imports de Supabase/Node)
 *     para que pueda importarse de forma segura desde componentes `'use client'` de Next.js.
 */

export type VarianceHealthStatus =
  | 'ok'
  | 'warning'
  | 'critical'
  | 'saving'
  | 'negative_consumption'
  | 'unmeasured'

export interface TvfStatusThresholds {
  /** Margen simétrico en % para considerar un producto o sucursal "En Regla" (ej. 1.0 => -1.0% a +1.0%). */
  okTolerancePct: number
  /** Umbral de exceso en % a partir del cual pasa de "Atención" a "Exceso Crítico" (ej. 5.0 => > +5.0%). */
  criticalExcessPct: number
}

/**
 * Fuente única de verdad de los márgenes activos del reporte Teórico vs. Físico.
 * Para ajustar en futuras calibraciones, modificar únicamente estos dos números.
 */
export const TVF_STATUS_THRESHOLDS: TvfStatusThresholds = {
  okTolerancePct: 1.0,
  criticalExcessPct: 5.0,
}

/**
 * Evalúa el estado operativo exclusivamente a partir de la variación porcentual (`diffPct`),
 * separando explícitamente anomalías de consumo negativo (`negative_consumption`) de la falta real
 * de conteos físicos (`unmeasured`).
 */
export function evaluateTvfStatusByPct(
  params: {
    hasMeasuredSpan: boolean
    diffPct: number | null
    /** Si está medido y tanto teórico como físico son ~0 (`<= 0.05`), marcar `'ok'` en vez de `'unmeasured'`. */
    isZeroExactMatch?: boolean
    /** Verdadero cuando ambos conteos existen pero `Ini + Bodega ± Traslados - Cierre < -0.01`. */
    isNegativeConsumption?: boolean
  },
  thresholds: TvfStatusThresholds = TVF_STATUS_THRESHOLDS
): VarianceHealthStatus {
  if (params.isNegativeConsumption) return 'negative_consumption'
  if (!params.hasMeasuredSpan) return 'unmeasured'
  if (params.diffPct === null || !Number.isFinite(params.diffPct)) {
    return params.isZeroExactMatch ? 'ok' : 'unmeasured'
  }
  const roundedPct = Math.round(params.diffPct * 10) / 10
  if (Math.abs(roundedPct) <= thresholds.okTolerancePct) return 'ok'
  if (roundedPct < -thresholds.okTolerancePct) return 'saving'
  if (roundedPct > thresholds.criticalExcessPct) return 'critical'
  return 'warning'
}
