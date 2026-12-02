/**
 * @module lib/inventory/tvf-status-thresholds
 * @description Configuración centralizada y evaluador puro (sin dependencias de servidor) de los márgenes
 *   porcentuales de estado (`En Regla` / `Ahorro a Favor` / `Atención` / `Exceso Crítico` /
 *   `Consumo Negativo / Revisar Factura` / `Sin Conteo`) para el módulo
 *   "Platillos Vendidos y Consumo Teórico vs. Físico Real" (`/admin/food-cost/teorico-vs-fisico`).
 *
 * @businessRules
 *   - Calibración operativa acordada con Dirección (Carlos, 2026-12-02) ajustada a la realidad física de
 *     conteos por bolsas/paquetes enteros en tienda:
 *     * **En Regla (`ok`)**: variación dentro de **`±¾` de bolsa/unidad (`|diffUnits| <= 0.75`)** O dentro de
 *       `±1.0%` (`Math.abs(roundedPct) <= okTolerancePct`) para consolidados multi-tienda / multi-día.
 *     * **Ahorro a Favor (`saving`)**: ahorro físico mayor a `¾` de bolsa (`diffUnits < -0.75`) y `diffPct < -1.0%`.
 *     * **Atención (`warning`, exceso leve/moderado)**: exceso físico mayor a `¾` de bolsa (`diffUnits > +0.75`)
 *       con variación entre `+1.1%` y `+5.0%`.
 *     * **Exceso Crítico (`critical`, exceso fuerte)**: exceso físico mayor a `¾` de bolsa (`diffUnits > +0.75`)
 *       con variación `> +5.0%` (o consumo físico `> 0.75` sin venta TOAST).
 *     * **Consumo Negativo / Revisar Factura (`negative_consumption`)**: ambos conteos físicos existen,
 *       pero `Inicial + Bodega ± Traslados − Cierre < 0` (indica factura faltante de QBO, traslado sin
 *       registrar o error de captura — separado estrictamente de `Sin Conteo`).
 *     * **Sin Conteo (`unmeasured`)**: falta al menos un conteo físico humano en el periodo o sin base TOAST.
 *   - El redondeo a 1 decimal (`Math.round(diffPct * 10) / 10`) antes de comparar garantiza 100% de
 *     coherencia visual entre el porcentaje que ve el usuario (ej. `+1.0%` vs `+1.1%`) y la etiqueta asignada.
 *
 * @dataFlow
 *   Compartido entre `lib/inventory/executive-theoretical-vs-physical.ts` (backend),
 *   `app/admin/food-cost/teorico-vs-fisico/page.tsx` y `components/food-cost/ExecutiveDishesAndStoresPanels.tsx` (frontend).
 *
 * @notes
 *   - [2026-12-02] Agregado margen estable físico de `±0.75` (`±¾` de bolsa/unidad, `okToleranceUnits`) para
 *     evitar falsas advertencias de exceso/ahorro causadas por redondeo de conteo de bolsas enteras al cierre.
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
  /** Margen simétrico en unidades físicas (bolsas/paquetes) para considerar "En Regla" (0.75 => ±¾ de bolsa). */
  okToleranceUnits: number
  /** Margen simétrico en % para considerar un producto o sucursal "En Regla" (ej. 1.0 => -1.0% a +1.0%). */
  okTolerancePct: number
  /** Umbral de exceso en % a partir del cual pasa de "Atención" a "Exceso Crítico" (ej. 5.0 => > +5.0%). */
  criticalExcessPct: number
}

/**
 * Fuente única de verdad de los márgenes activos del reporte Teórico vs. Físico.
 * Para ajustar en futuras calibraciones, modificar únicamente estos parámetros.
 */
export const TVF_STATUS_THRESHOLDS: TvfStatusThresholds = {
  okToleranceUnits: 0.75,
  okTolerancePct: 1.0,
  criticalExcessPct: 5.0,
}

/**
 * Evalúa el estado operativo combinando la banda física estable (`±¾` de bolsa/unidad cuando `diffUnits`
 * está presente) y los umbrales porcentuales (`okTolerancePct`, `criticalExcessPct`), separando
 * explícitamente anomalías de consumo negativo (`negative_consumption`) de la falta de conteos (`unmeasured`).
 */
export function evaluateTvfStatusByPct(
  params: {
    hasMeasuredSpan: boolean
    diffPct: number | null
    /** Diferencia en unidades físicas (bolsas/paquetes: `físico - teórico`). Si `|diffUnits| <= 0.75`, es `'ok'`. */
    diffUnits?: number | null
    /** Si está medido y tanto teórico como físico son ~0 (`<= 0.05`), marcar `'ok'` en vez de `'unmeasured'`. */
    isZeroExactMatch?: boolean
    /** Verdadero cuando ambos conteos existen pero `Ini + Bodega ± Traslados - Cierre < -0.01`. */
    isNegativeConsumption?: boolean
  },
  thresholds: TvfStatusThresholds = TVF_STATUS_THRESHOLDS
): VarianceHealthStatus {
  if (params.isNegativeConsumption) return 'negative_consumption'
  if (!params.hasMeasuredSpan) return 'unmeasured'

  const unitTol =
    typeof thresholds.okToleranceUnits === 'number' && Number.isFinite(thresholds.okToleranceUnits)
      ? thresholds.okToleranceUnits
      : TVF_STATUS_THRESHOLDS.okToleranceUnits
  const hasFiniteDiffUnits =
    typeof params.diffUnits === 'number' && Number.isFinite(params.diffUnits)

  if (hasFiniteDiffUnits && Math.abs(params.diffUnits!) <= unitTol + 1e-6) {
    return 'ok'
  }

  if (params.diffPct === null || !Number.isFinite(params.diffPct)) {
    if (params.isZeroExactMatch) return 'ok'
    if (hasFiniteDiffUnits && Math.abs(params.diffUnits!) > unitTol + 1e-6) {
      return params.diffUnits! < 0 ? 'saving' : 'critical'
    }
    return 'unmeasured'
  }

  const roundedPct = Math.round(params.diffPct * 10) / 10
  if (Math.abs(roundedPct) <= thresholds.okTolerancePct) return 'ok'
  if (roundedPct < -thresholds.okTolerancePct) return 'saving'
  if (roundedPct > thresholds.criticalExcessPct) return 'critical'
  return 'warning'
}
